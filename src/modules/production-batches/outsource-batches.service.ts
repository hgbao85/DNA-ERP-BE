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
  ReservationStatus,
  StockLedgerRefType,
  WarehouseKind,
} from '../../generated/prisma/client';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../common/constants/roles.constant';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import {
  assertItemPiHasActiveFloor,
  assertItemPiHasActiveFloorLocked,
} from '../../common/utils/floor-gate.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { lockPiForPlan } from '../../common/utils/pi-workshop-lock.util';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { personName } from '../floor/floor-entry-worker.util';
import { NotificationsService } from '../notifications/notifications.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { ReportGoBatchDto } from './dto/go-batch.dto';
import {
  OutsourceCloseResultDto,
  OutsourcePlanOrderDto,
  OutsourcePlanPieceDto,
} from './dto/outsource-batch.dto';
import { ProductionBatchResponseDto } from './dto/production-batch-response.dto';
import { ProductionBatchesService } from './production-batches.service';

/** Người thao tác (lấy từ JWT). */
export interface OutsourceActor {
  roles: string[];
  warehouseScope: string | null;
}

const HISTORY_LIMIT = 20;
const PRODUCTION_WAREHOUSE_CODE = 'PRODUCTION';

/**
 * Xưởng gia công ngoài - Phú Tài (14/12/2026, quản lý trả lời 10 câu file cau-hoi-nhan-phu-tai-2026-12-14.docx):
 *  - 4b: Phú Tài CHỈ nhập số khung hàn xong theo từng lệnh (không công nhân / máy / báo cắt trên phần mềm). Tài khoản Phú Tài =
 *    thủ kho (WAREHOUSE_STAFF) có kho đang làm là 1 kho của xưởng gia công ngoài (Kho Hàn / Phôi Phú Tài) - chỉ thấy lệnh xưởng đó.
 *  - 5a: KHÔNG qua KCS Phôi; mỗi lần nhập là 1 lô gửi KCS ngay (AWAITING_QC) - KCS của mình chấm 1 lần khi khung về (lô Hàn của
 *    lệnh Phú Tài vào hàng đợi KCS xưởng sơn Phú An - floor-queue-workshop.util). Đạt -> ghi mảnh vào Kho Hàn Phú Tài
 *    (postPieceOutputIfFinal), thủ kho lập phiếu chuyển sang Kho Sơn Phú An như Phước An (10a). Mảnh không hàn (vật tư thành phẩm)
 *    báo theo công đoạn Phôi.
 *  - 7b: hết lệnh thì xoá tồn sắt dư (`closeSteel`): sắt lệnh còn giữ ở kho Phôi Phú Tài ghi ra "Đang sản xuất" (đã dùng + hao hụt).
 * Trần báo giống tổ gỗ: Σ đã báo còn tính (chờ KCS + đạt) + lần này ≤ qtyPerUnit × SL lệnh, trong khoá production-batch-open.
 */
@Injectable()
export class OutsourceBatchesService {
  private readonly logger = new Logger(OutsourceBatchesService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly productionBatches: ProductionBatchesService,
    private readonly notifications: NotificationsService,
    private readonly realtime: RealtimeService,
    private readonly stockLedger: StockLedgerService,
    private readonly reservations: StockReservationsService,
  ) {}

  /**
   * Xưởng gia công ngoài người này được nhập: Admin = mọi xưởng (null); thủ kho có kho đang làm thuộc xưởng gia công ngoài = xưởng
   * đó; còn lại 403.
   */
  async workshopScopeOf(actor: OutsourceActor): Promise<bigint | null> {
    if (actor.roles.includes(DEFAULT_ROLES.ADMIN)) return null;
    if (actor.roles.includes(BUSINESS_ROLES.WAREHOUSE_STAFF) && actor.warehouseScope) {
      const wh = await this.prisma.warehouse.findUnique({
        where: { code: actor.warehouseScope },
        select: { workshop: { select: { id: true, isOutsourced: true } } },
      });
      if (wh?.workshop?.isOutsourced) return wh.workshop.id;
    }
    throw new ForbiddenException(
      'Chỉ tài khoản của xưởng gia công ngoài (kho đang làm là kho của xưởng đó) hoặc Admin được nhập khung',
    );
  }

  /** Lệnh đang chạy của xưởng gia công ngoài (trong phạm vi người xem) - cần / đã báo / KCS theo từng mảnh. */
  async getPlan(actor: OutsourceActor): Promise<OutsourcePlanOrderDto[]> {
    const scope = await this.workshopScopeOf(actor);
    const orders = await this.prisma.productionOrder.findMany({
      where: {
        status: { in: [ProductionOrderStatus.RELEASED, ProductionOrderStatus.IN_PROGRESS] },
        productionInvoiceItem: {
          cancelledAt: null,
          workshop: { isOutsourced: true, ...(scope != null ? { id: scope } : {}) },
        },
      },
      orderBy: { id: 'desc' },
      include: {
        mfgProduct: { select: { factoryCode: true, name: true } },
        productionInvoiceItem: {
          select: {
            productionInvoiceId: true,
            lsxCode: true,
            workshop: { select: { name: true } },
            productionInvoice: { select: { code: true } },
            salesOrder: { select: { orderCode: true } },
            stages: { where: { stageType: 'OUTSOURCE_FRAME' }, select: { deadline: true } },
          },
        },
      },
    });
    if (orders.length === 0) return [];
    const bomPieces = await this.prisma.bomPiece.findMany({
      where: {
        bomRevisionId: { in: [...new Set(orders.map((o) => o.bomRevisionId))] },
        needsGo: false,
      },
      include: { piece: true },
      orderBy: { pieceId: 'asc' },
    });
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
        where: {
          productionOrderId: { in: orderIds },
          stage: { in: [MfgStage.HAN, MfgStage.PHOI] },
        },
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

    return orders.map((order): OutsourcePlanOrderDto => {
      const mine = batches.filter((b) => b.productionOrderId === order.id);
      const pieces = bomPieces
        .filter((bp) => bp.bomRevisionId === order.bomRevisionId)
        .map((bp): OutsourcePlanPieceDto => {
          const stage = bp.needsHan ? MfgStage.HAN : MfgStage.PHOI;
          const rows = mine.filter((b) => b.pieceId === bp.pieceId && b.stage === stage);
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
            stage,
            qtyPerUnit: bp.qtyPerUnit,
            plannedQty,
            reportedQty: awaitingQcQty + passedQty,
            awaitingQcQty,
            passedQty,
            failedQty: rows.reduce((s, b) => s + (b.qcReviews[0]?.failedQty ?? 0), 0),
            shortQty: rows.reduce((s, b) => s + (b.qcReviews[0]?.shortQty ?? 0), 0),
            remainingQty: Math.max(0, plannedQty - awaitingQcQty - passedQty),
          };
        });
      const piId = order.productionInvoiceItem.productionInvoiceId;
      const due = order.productionInvoiceItem.stages[0]?.deadline ?? null;
      return {
        productionOrderId: order.id.toString(),
        productionInvoiceId: piId?.toString() ?? null,
        piCode: order.productionInvoiceItem.productionInvoice?.code ?? null,
        lsxCode: order.productionInvoiceItem.lsxCode ?? null,
        salesOrderCode: order.productionInvoiceItem.salesOrder?.orderCode ?? null,
        workshopName: order.productionInvoiceItem.workshop?.name ?? null,
        sku: order.mfgProduct.factoryCode,
        productName: order.mfgProduct.name,
        orderQty: order.quantity,
        floorStage: order.floorStage,
        canReport: piId != null && activePiSet.has(piId.toString()),
        dueDate: due ? due.toISOString().slice(0, 10) : null,
        pieces,
        history: mine.slice(0, HISTORY_LIMIT).map((b) => ({
          id: b.id.toString(),
          pieceId: b.pieceId.toString(),
          pieceName: b.piece.name,
          stage: b.stage,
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

  /** Nhập `qty` khung (mảnh) làm xong của 1 lệnh xưởng gia công ngoài - tạo 1 lô chờ KCS. Idempotency-Key như tổ gỗ. */
  async report(
    productionOrderId: string,
    dto: ReportGoBatchDto,
    userId: string,
    actor: OutsourceActor,
    idempotencyKey?: string,
  ): Promise<ProductionBatchResponseDto> {
    const scope = await this.workshopScopeOf(actor);
    const orderId = parseBigIntId(productionOrderId);
    const pieceId = parseBigIntId(dto.pieceId);
    const replay = await this.replay(idempotencyKey, { orderId, pieceId, userId });
    if (replay) return replay;

    const order = await this.prisma.productionOrder.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        quantity: true,
        status: true,
        bomRevisionId: true,
        productionInvoiceItemId: true,
        productionInvoiceItem: {
          select: {
            cancelledAt: true,
            workshopId: true,
            workshop: { select: { isOutsourced: true } },
            productionInvoice: { select: { code: true } },
          },
        },
      },
    });
    if (!order) throw new NotFoundException(`Không tìm thấy lệnh xưởng ${productionOrderId}`);
    if (!order.productionInvoiceItem.workshop?.isOutsourced) {
      throw new BadRequestException('Lệnh này không làm ở xưởng gia công ngoài');
    }
    if (scope != null && order.productionInvoiceItem.workshopId !== scope) {
      throw new ForbiddenException(
        'Lệnh này thuộc xưởng khác - bạn chỉ nhập được lệnh của xưởng mình',
      );
    }
    if (
      order.productionInvoiceItem.cancelledAt ||
      (order.status !== ProductionOrderStatus.RELEASED &&
        order.status !== ProductionOrderStatus.IN_PROGRESS)
    ) {
      throw new BadRequestException('Lệnh đã kết thúc hoặc đã huỷ - không nhập thêm được');
    }
    // Nhập khung Phú Tài MIỄN kiểm theo SKU (người dùng chốt 18/12/2026): hàng gia công đã làm xong, xe đã chở về - như nhập đan.
    await assertItemPiHasActiveFloor(this.prisma, order.productionInvoiceItemId, 'nhập khung', {
      skuGate: false,
    });
    const bomPiece = await this.prisma.bomPiece.findUnique({
      where: { bomRevisionId_pieceId: { bomRevisionId: order.bomRevisionId, pieceId } },
      include: { piece: { select: { name: true } } },
    });
    if (!bomPiece || bomPiece.needsGo) {
      throw new BadRequestException(
        'Mảnh này không có trong định mức khung của lệnh - chọn lại mảnh',
      );
    }
    const stage = bomPiece.needsHan ? MfgStage.HAN : MfgStage.PHOI;

    let created: { id: bigint };
    try {
      created = await this.prisma.$transaction(
        async (tx) => {
          // Cùng khoá với KCS chấm lô (ProductionBatchesService.lockBatchKeysInTx).
          await lockBusinessKey(tx, `production-batch-open:${order.id}:${pieceId}:${stage}`);
          await assertItemPiHasActiveFloorLocked(tx, order.productionInvoiceItemId, 'nhập khung', {
            skuGate: false,
          });
          const agg = await tx.productionBatch.aggregate({
            where: { productionOrderId: order.id, pieceId, stage },
            _sum: { reportedQty: true },
          });
          const required = bomPiece.qtyPerUnit * order.quantity;
          const reported = agg._sum.reportedQty ?? 0;
          const maxNow = Math.max(0, required - reported);
          if (dto.qty > maxNow) {
            throw new BadRequestException(
              `${bomPiece.piece.name}: lệnh cần ${required}, đã nhập ${reported} (đã trừ phần KCS chấm lỗi / thiếu) - lần này nhập được tối đa ${maxNow}, bạn nhập ${dto.qty}. Đếm lại.`,
            );
          }
          return tx.productionBatch.create({
            data: {
              stage,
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
        params: { piCode: order.productionInvoiceItem.productionInvoice?.code ?? '?', stage },
      });
    } catch (error) {
      this.logger.error(
        `Failed to create BATCH_TO_KCS notification (outsource batch ${created.id}): ${(error as Error).message}`,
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

  /**
   * Câu 7b: hết lệnh thì xoá tồn sắt dư - sắt lệnh còn giữ ở kho Phôi của xưởng gia công ngoài ghi ra "Đang sản xuất" (đã dùng +
   * hao hụt, Phú Tài không trả), nhả giữ chỗ. Chỉ Admin / KHSX. Chạy lại không ghi thêm (giữ chỗ đã rút hết).
   *
   * Thứ tự khoá (31/12/2026): dòng lệnh -> ô tồn -> giữ chỗ. Khoá dòng lệnh để phiếu xuất sắt của chính lệnh này ghi xong rồi mới đọc
   * xưởng và số còn giữ (đọc sớm thì trừ lố sang sắt lệnh khác, hoặc trừ ở xưởng cũ khi lệnh vừa đổi xưởng); khoá ô tồn rồi mới đọc
   * tồn để phiếu của lệnh khác không làm âm kho. Khoá HẾT ô tồn rồi mới rút giữ chỗ vì nhận hàng / nhận phiếu chuyển ghi tồn trước,
   * cộng giữ chỗ sau, mà mỗi lượt rút khoá giữ chỗ mọi chiều dài của loại sắt đó.
   */
  async closeSteel(
    productionInvoiceId: string,
    userId: string,
    roles: string[],
  ): Promise<OutsourceCloseResultDto> {
    if (
      !roles.includes(DEFAULT_ROLES.ADMIN) &&
      !roles.includes(BUSINESS_ROLES.PRODUCTION_PLANNER)
    ) {
      throw new ForbiddenException('Chỉ KHSX hoặc Admin được kết thúc lệnh xưởng gia công ngoài');
    }
    const piId = parseBigIntId(productionInvoiceId);
    const lines = await this.prisma.$transaction(
      async (tx) => {
        await lockPiForPlan(tx, piId);
        const item = await tx.productionInvoiceItem.findFirst({
          where: { productionInvoiceId: piId, workshopId: { not: null } },
          select: {
            workshopId: true,
            workshop: { select: { isOutsourced: true, name: true } },
            productionInvoice: { select: { code: true } },
          },
        });
        if (!item?.workshop?.isOutsourced || item.workshopId == null) {
          throw new BadRequestException('Lệnh này không làm ở xưởng gia công ngoài');
        }
        const workshopId = item.workshopId;
        const production = await tx.warehouse.findUniqueOrThrow({
          where: { code: PRODUCTION_WAREHOUSE_CODE },
          select: { id: true },
        });
        const held = await tx.stockReservation.findMany({
          where: {
            productionInvoiceId: piId,
            status: ReservationStatus.ACTIVE,
            warehouse: { kind: WarehouseKind.PHOI, workshopId },
          },
          select: {
            warehouseId: true,
            materialId: true,
            quantity: true,
            consumedQty: true,
            stockLengthMm: true,
            spec: true,
            material: { select: { code: true, name: true, sharedIssue: true } },
            warehouse: { select: { code: true } },
          },
        });
        const groups = new Map<
          string,
          {
            warehouseId: bigint;
            warehouseCode: string;
            materialId: bigint;
            materialCode: string;
            materialName: string;
            sharedIssue: boolean;
            stockLengthMm: number;
            spec: string;
            qty: number;
          }
        >();
        for (const r of held) {
          const left = r.quantity.toNumber() - r.consumedQty.toNumber();
          if (left <= 0) continue;
          const key = `${r.warehouseId}:${r.materialId}:${r.stockLengthMm}:${r.spec}`;
          const g = groups.get(key) ?? {
            warehouseId: r.warehouseId,
            warehouseCode: r.warehouse.code,
            materialId: r.materialId,
            materialCode: r.material.code,
            materialName: r.material.name,
            sharedIssue: r.material.sharedIssue,
            stockLengthMm: r.stockLengthMm,
            spec: r.spec,
            qty: 0,
          };
          g.qty += left;
          groups.set(key, g);
        }
        const out: OutsourceCloseResultDto['lines'] = [];
        // Theo vật tư như phiếu xuất (IssueSlipsService.sortKeyOf). Phiếu có 2 chiều dài cùng loại sắt thì xếp theo dòng nhập, vẫn có
        // thể ngược chiều với ở đây: Postgres huỷ một bên, số không sai.
        const ordered = [...groups.values()].sort(
          (a, b) =>
            Number(a.materialId - b.materialId) ||
            Number(a.warehouseId - b.warehouseId) ||
            a.stockLengthMm - b.stockLengthMm ||
            (a.spec < b.spec ? -1 : 1),
        );
        const onHandOf = new Map<(typeof ordered)[number], number>();
        for (const g of ordered) {
          if (g.sharedIssue) continue;
          const [quant] = await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
            SELECT "qty" FROM "stock_quant"
            WHERE "warehouseId" = ${g.warehouseId} AND "materialId" = ${g.materialId}
              AND "stockLengthMm" = ${g.stockLengthMm} AND "spec" = ${g.spec}
              AND "pieceId" IS NULL AND "segmentSpecId" IS NULL
            FOR UPDATE`;
          onHandOf.set(g, quant?.qty.toNumber() ?? 0);
        }
        for (const g of ordered) {
          // Vật tư xuất dùng chung (28/12/2026): thủ kho đã trừ kho theo phiếu "Dùng chung" - chỉ nhả giữ chỗ, ghi ra nữa là trừ 2 lần.
          if (g.sharedIssue) {
            await this.reservations.drainPoolBestEffort(tx, {
              productionInvoiceId: piId,
              materialId: g.materialId,
              qty: g.qty,
              spec: g.spec,
              warehouseId: g.warehouseId,
            });
            continue;
          }
          const qty = Math.min(g.qty, Math.max(0, onHandOf.get(g) ?? 0));
          if (qty > 0) {
            await this.stockLedger.postEntry(
              {
                fromWarehouseId: g.warehouseId,
                toWarehouseId: production.id,
                materialId: g.materialId,
                qty,
                refType: StockLedgerRefType.STEEL_ISSUE,
                refId: piId.toString(),
                note: `Kết thúc lệnh ${item.productionInvoice?.code ?? piId} ở ${item.workshop.name}: sắt đã dùng + hao hụt (gia công ngoài không trả sắt dư)`,
                createdById: userId,
                stockLengthMm: g.stockLengthMm,
                spec: g.spec || undefined,
              },
              tx,
            );
          }
          // Rút hết giữ chỗ của nhóm (kể cả phần kho thực không còn) - lệnh đã kết thúc ở xưởng gia công ngoài.
          await this.reservations.drainPoolBestEffort(tx, {
            productionInvoiceId: piId,
            materialId: g.materialId,
            qty: g.qty,
            spec: g.spec,
            warehouseId: g.warehouseId,
          });
          out.push({
            warehouseCode: g.warehouseCode,
            materialCode: g.materialCode,
            materialName: g.materialName,
            stockLengthMm: g.stockLengthMm,
            heldQty: g.qty,
            writtenOffQty: qty,
          });
        }
        await tx.auditLog.create({
          data: {
            id: crypto.randomUUID(),
            userId,
            action: 'UPDATE',
            tableName: 'production_invoices',
            recordId: piId.toString(),
            newValue: { outsourceClose: out } as unknown as Prisma.InputJsonValue,
            correlationId: `outsource-close:${piId}`,
          },
        });
        return out;
      },
      { timeout: 30_000 },
    );
    return { productionInvoiceId: piId.toString(), lines };
  }

  /** Lô đã tạo với khoá này (null = chưa có). Khoá dùng cho lần nhập khác -> 409. */
  private async replay(
    idempotencyKey: string | undefined,
    expected: { orderId: bigint; pieceId: bigint; userId: string },
  ): Promise<ProductionBatchResponseDto | null> {
    if (!idempotencyKey) return null;
    const prev = await this.prisma.productionBatch.findUnique({
      where: { idempotencyKey },
      select: { id: true, productionOrderId: true, pieceId: true, reportedById: true },
    });
    if (!prev) return null;
    if (
      prev.productionOrderId !== expected.orderId ||
      prev.pieceId !== expected.pieceId ||
      prev.reportedById !== expected.userId
    ) {
      throw new ConflictException(
        'Khoá gửi lại này đã dùng cho lần nhập khác - tải lại trang rồi nhập lại',
      );
    }
    return this.productionBatches.findOne(prev.id.toString());
  }
}
