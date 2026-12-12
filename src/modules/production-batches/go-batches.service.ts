import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  MfgStage,
  Prisma,
  ProductionBatchStatus,
  ProductionOrderFloorStage,
  ProductionOrderStatus,
} from '../../generated/prisma/client';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../common/constants/roles.constant';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import {
  assertItemPiHasActiveFloor,
  assertItemPiHasActiveFloorLocked,
} from '../../common/utils/floor-gate.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { isFamilyScope } from '../../common/utils/warehouse-family.util';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { personName } from '../floor/floor-entry-worker.util';
import { NotificationsService } from '../notifications/notifications.service';
import {
  GoBatchHistoryDto,
  GoBatchPlanOrderDto,
  GoBatchPlanPieceDto,
  ReportGoBatchDto,
} from './dto/go-batch.dto';
import { ProductionBatchResponseDto } from './dto/production-batch-response.dto';
import { ProductionBatchesService } from './production-batches.service';

/** Người thao tác (lấy từ JWT). */
export interface GoKeeperActor {
  roles: string[];
  warehouseScope: string | null;
}

/** Họ kho Gỗ (mã 'go-pa', kho phụ 'go-...'). */
export const GO_WAREHOUSE_FAMILY = 'go' as const;

const HISTORY_LIMIT = 20;

/** Admin hoặc thủ kho đang làm ở kho Gỗ. */
export function isGoKeeper(actor: GoKeeperActor): boolean {
  if (actor.roles.includes(DEFAULT_ROLES.ADMIN)) return true;
  return (
    actor.roles.includes(BUSINESS_ROLES.WAREHOUSE_STAFF) &&
    isFamilyScope(actor.warehouseScope, GO_WAREHOUSE_FAMILY)
  );
}

/**
 * Tổ gỗ (12/12/2026, anh Nhân trả lời 11-12/12): mảnh gỗ (BomPiece.needsGo - mặt bàn gỗ, chân gỗ, nệm...) do tổ gỗ ở xưởng Phú An
 * làm, không qua Phôi / Hàn / Sơn. THỦ KHO GỖ nhập số mảnh tổ gỗ làm xong theo từng lệnh + mảnh - mỗi lần nhập là 1 lô
 * ProductionBatch stage GO gửi KCS ngay (AWAITING_QC, không có bước "Lưu đợt" / "Chốt"). KCS chấm qua route chấm lô có sẵn
 * (QcReviewsService.reviewProductionBatch): đạt thì ghi mảnh vào kho Gỗ (ProductionBatchesService.postPieceOutputIfFinal), lỗi /
 * thiếu bị trừ khỏi số báo - tổ gỗ làm bù, thủ kho báo lại ở lô mới (cùng nghĩa với lỗi KCS Hàn / Sơn). Sau đó thủ kho Gỗ lập
 * phiếu chuyển mảnh sang kho Thành phẩm (WarehouseTransfersService.createPieceTransfer, nguồn = lô GO đã chấm).
 *
 * Trần báo: Σ số đã báo còn tính (chờ KCS + đạt) + lần này ≤ qtyPerUnit × SL lệnh, kiểm trong khoá production-batch-open của
 * (lệnh, mảnh, GO) - cùng khoá KCS chấm lô lấy (lockBatchKeysInTx), nên báo và chấm không chen nhau.
 * Mảnh gỗ thuê gia công ngoài: chưa làm (ngoài phạm vi đợt này).
 */
@Injectable()
export class GoBatchesService {
  private readonly logger = new Logger(GoBatchesService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly productionBatches: ProductionBatchesService,
    private readonly notifications: NotificationsService,
    private readonly realtime: RealtimeService,
  ) {}

  /** Các lệnh đang chạy (đã duyệt, chưa xong / huỷ) có mảnh gỗ trong định mức - số cần / đã báo / KCS theo từng mảnh. */
  async getPlan(): Promise<GoBatchPlanOrderDto[]> {
    const woodPieces = await this.prisma.bomPiece.findMany({
      where: { needsGo: true },
      include: { piece: true },
      orderBy: { pieceId: 'asc' },
    });
    if (woodPieces.length === 0) return [];
    const piecesByRevision = new Map<string, typeof woodPieces>();
    for (const bp of woodPieces) {
      const key = bp.bomRevisionId.toString();
      piecesByRevision.set(key, [...(piecesByRevision.get(key) ?? []), bp]);
    }
    const orders = await this.prisma.productionOrder.findMany({
      where: {
        bomRevisionId: { in: [...new Set(woodPieces.map((bp) => bp.bomRevisionId))] },
        status: { in: [ProductionOrderStatus.RELEASED, ProductionOrderStatus.IN_PROGRESS] },
      },
      orderBy: { id: 'desc' },
      include: {
        mfgProduct: { select: { factoryCode: true, name: true } },
        productionInvoiceItem: {
          select: {
            productionInvoiceId: true,
            productionInvoice: { select: { code: true } },
            salesOrder: { select: { orderCode: true } },
          },
        },
      },
    });
    if (orders.length === 0) return [];
    const orderIds = orders.map((o) => o.id);
    const piIds = [
      ...new Set(
        orders
          .map((o) => o.productionInvoiceItem.productionInvoiceId)
          .filter((id): id is bigint => id != null),
      ),
    ];

    const [batches, activePis] = await Promise.all([
      this.prisma.productionBatch.findMany({
        where: { productionOrderId: { in: orderIds }, stage: MfgStage.GO },
        orderBy: { id: 'desc' },
        include: {
          piece: { select: { name: true } },
          reportedBy: { select: { firstName: true, lastName: true, username: true } },
          qcReviews: {
            orderBy: { id: 'desc' },
            take: 1,
            select: {
              failedQty: true,
              shortQty: true,
              reviewedAt: true,
              defectReason: { select: { label: true } },
            },
          },
        },
      }),
      // Cổng xưởng theo PI (floor-gate.util): chỉ cần 1 SKU của PI đang ACTIVE.
      piIds.length === 0
        ? Promise.resolve([] as { productionInvoiceItem: { productionInvoiceId: bigint | null } }[])
        : this.prisma.productionOrder.findMany({
            where: {
              floorStage: ProductionOrderFloorStage.ACTIVE,
              productionInvoiceItem: { productionInvoiceId: { in: piIds } },
            },
            select: { productionInvoiceItem: { select: { productionInvoiceId: true } } },
          }),
    ]);
    const activePiSet = new Set(
      activePis.map((o) => String(o.productionInvoiceItem.productionInvoiceId)),
    );

    return orders.map((order): GoBatchPlanOrderDto => {
      const mine = batches.filter((b) => b.productionOrderId === order.id);
      const pieces = (piecesByRevision.get(order.bomRevisionId.toString()) ?? []).map(
        (bp): GoBatchPlanPieceDto => {
          const rows = mine.filter((b) => b.pieceId === bp.pieceId);
          const sumOf = (status: ProductionBatchStatus) =>
            rows.filter((b) => b.status === status).reduce((s, b) => s + b.reportedQty, 0);
          const awaitingQcQty =
            sumOf(ProductionBatchStatus.AWAITING_QC) + sumOf(ProductionBatchStatus.OPEN);
          const passedQty = sumOf(ProductionBatchStatus.QC_DONE);
          const plannedQty = bp.qtyPerUnit * order.quantity;
          return {
            pieceId: bp.pieceId.toString(),
            pieceCode: bp.piece.code,
            pieceName: bp.piece.name,
            qtyPerUnit: bp.qtyPerUnit,
            plannedQty,
            reportedQty: awaitingQcQty + passedQty,
            awaitingQcQty,
            passedQty,
            failedQty: rows.reduce((s, b) => s + (b.qcReviews[0]?.failedQty ?? 0), 0),
            shortQty: rows.reduce((s, b) => s + (b.qcReviews[0]?.shortQty ?? 0), 0),
            remainingQty: Math.max(0, plannedQty - awaitingQcQty - passedQty),
          };
        },
      );
      const piId = order.productionInvoiceItem.productionInvoiceId;
      return {
        productionOrderId: order.id.toString(),
        productionInvoiceId: piId?.toString() ?? null,
        piCode: order.productionInvoiceItem.productionInvoice?.code ?? null,
        salesOrderCode: order.productionInvoiceItem.salesOrder?.orderCode ?? null,
        sku: order.mfgProduct.factoryCode,
        productName: order.mfgProduct.name,
        orderQty: order.quantity,
        floorStage: order.floorStage,
        canReport: piId != null && activePiSet.has(piId.toString()),
        pieces,
        history: mine.slice(0, HISTORY_LIMIT).map((b): GoBatchHistoryDto => ({
          id: b.id.toString(),
          pieceId: b.pieceId.toString(),
          pieceName: b.piece.name,
          status: b.status,
          qty: b.reportedQty,
          failedQty: b.qcReviews[0]?.failedQty ?? 0,
          shortQty: b.qcReviews[0]?.shortQty ?? 0,
          reportedAt: b.reportedAt.toISOString(),
          reportedByName: personName(b.reportedBy),
          reviewedAt: b.qcReviews[0]?.reviewedAt.toISOString() ?? null,
          defectReason: b.qcReviews[0]?.defectReason?.label ?? null,
        })),
      };
    });
  }

  /** Thủ kho Gỗ báo `qty` mảnh gỗ làm xong - tạo 1 lô GO chờ KCS. Idempotency-Key: gửi lại cùng khoá trả lô đã tạo. */
  async report(
    productionOrderId: string,
    dto: ReportGoBatchDto,
    userId: string,
    actor: GoKeeperActor,
    idempotencyKey?: string,
  ): Promise<ProductionBatchResponseDto> {
    if (!isGoKeeper(actor)) {
      throw new ForbiddenException(
        'Chỉ thủ kho Gỗ (hoặc Admin) được báo mảnh gỗ tổ gỗ làm xong - nếu bạn phụ trách kho Gỗ, đổi kho đang làm sang kho Gỗ rồi thử lại',
      );
    }
    const orderId = parseBigIntId(productionOrderId);
    const pieceId = parseBigIntId(dto.pieceId);
    const replay = await this.replay(idempotencyKey, { orderId, pieceId, userId });
    if (replay) return replay;

    const order = await this.prisma.productionOrder.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        quantity: true,
        bomRevisionId: true,
        productionInvoiceItemId: true,
        productionInvoiceItem: { select: { productionInvoice: { select: { code: true } } } },
      },
    });
    if (!order) throw new NotFoundException(`Không tìm thấy lệnh xưởng ${productionOrderId}`);
    await assertItemPiHasActiveFloor(this.prisma, order.productionInvoiceItemId, 'báo mảnh gỗ');
    const bomPiece = await this.prisma.bomPiece.findUnique({
      where: { bomRevisionId_pieceId: { bomRevisionId: order.bomRevisionId, pieceId } },
      include: { piece: { select: { name: true } } },
    });
    if (!bomPiece || !bomPiece.needsGo) {
      throw new BadRequestException(
        'Mảnh này không phải mảnh gỗ trong định mức của lệnh - chọn lại mảnh hoặc báo Spec kiểm định mức',
      );
    }

    let created: { id: bigint };
    try {
      created = await this.prisma.$transaction(
        async (tx) => {
          // Cùng khoá với KCS chấm lô (ProductionBatchesService.lockBatchKeysInTx) - đọc số đã báo trong khoá.
          await lockBusinessKey(tx, `production-batch-open:${order.id}:${pieceId}:${MfgStage.GO}`);
          await assertItemPiHasActiveFloorLocked(tx, order.productionInvoiceItemId, 'báo mảnh gỗ');
          const agg = await tx.productionBatch.aggregate({
            where: { productionOrderId: order.id, pieceId, stage: MfgStage.GO },
            _sum: { reportedQty: true },
          });
          const required = bomPiece.qtyPerUnit * order.quantity;
          const reported = agg._sum.reportedQty ?? 0;
          const maxNow = Math.max(0, required - reported);
          if (dto.qty > maxNow) {
            throw new BadRequestException(
              `${bomPiece.piece.name}: lệnh cần ${required} mảnh, đã báo ${reported} (đã trừ mảnh KCS chấm lỗi / thiếu) - lần này báo được tối đa ${maxNow}, bạn nhập ${dto.qty}. Đếm lại số mảnh.`,
            );
          }
          return tx.productionBatch.create({
            data: {
              stage: MfgStage.GO,
              productionOrderId: order.id,
              pieceId,
              reportedQty: dto.qty,
              reportedById: userId,
              status: ProductionBatchStatus.AWAITING_QC,
              idempotencyKey: idempotencyKey || undefined,
            },
            select: { id: true },
          });
        },
        { timeout: 20_000 },
      );
    } catch (e) {
      // 2 request cùng khoá chạy song song: request sau vấp unique idempotencyKey -> trả lô của request trước.
      if (
        idempotencyKey &&
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        const raced = await this.replay(idempotencyKey, { orderId, pieceId, userId });
        if (raced) return raced;
      }
      throw e;
    }

    try {
      await this.notifications.emit('BATCH_TO_KCS', {
        entityId: created.id.toString(),
        params: {
          piCode: order.productionInvoiceItem.productionInvoice?.code ?? '?',
          stage: MfgStage.GO,
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to create BATCH_TO_KCS notification (GO batch ${created.id}): ${(error as Error).message}`,
      );
    }
    this.realtime.publishEntityChanged({
      entity: 'PRODUCTION_BATCH',
      entityId: created.id,
      action: 'CREATED',
      actorId: userId,
      parentId: order.id,
    });
    return this.productionBatches.findOne(created.id.toString());
  }

  /** Lô đã tạo với khoá này (null = chưa có). Khoá dùng cho lần báo khác (lệnh / mảnh / người khác) -> 409. */
  private async replay(
    idempotencyKey: string | undefined,
    expected: { orderId: bigint; pieceId: bigint; userId: string },
  ): Promise<ProductionBatchResponseDto | null> {
    if (!idempotencyKey) return null;
    const prev = await this.prisma.productionBatch.findUnique({
      where: { idempotencyKey },
      select: {
        id: true,
        stage: true,
        productionOrderId: true,
        pieceId: true,
        reportedById: true,
      },
    });
    if (!prev) return null;
    if (
      prev.stage !== MfgStage.GO ||
      prev.productionOrderId !== expected.orderId ||
      prev.pieceId !== expected.pieceId ||
      prev.reportedById !== expected.userId
    ) {
      throw new ConflictException(
        'Khoá gửi lại này đã dùng cho lần báo khác - tải lại trang rồi báo lại',
      );
    }
    return this.productionBatches.findOne(prev.id.toString());
  }
}
