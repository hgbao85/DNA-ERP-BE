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
  ReservationStatus,
  StockLedgerRefType,
  TransferStatus,
  Warehouse,
  WarehouseKind,
} from '../../generated/prisma/client';
import { Paginated } from '../../common/dto/paginated-response.dto';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { isCancelledOrder } from '../../common/utils/cancelled-order.util';
import { paginate } from '../../common/utils/paginate.util';
import { sortOrderBy } from '../../common/utils/sort-order-by.util';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { warehouseFamilyOf } from '../../common/utils/warehouse-family.util';
import { NotificationsService } from '../notifications/notifications.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { ConfirmWarehouseTransferDto } from './dto/confirm-warehouse-transfer.dto';
import { CreatePieceWarehouseTransferDto } from './dto/create-piece-warehouse-transfer.dto';
import { CreateWarehouseTransferDto } from './dto/create-warehouse-transfer.dto';
import { ListWarehouseTransfersQueryDto } from './dto/list-warehouse-transfers-query.dto';
import { PieceTransferPlanItemResponseDto } from './dto/piece-transfer-plan-item-response.dto';
import { WarehouseTransferDetailResponseDto } from './dto/warehouse-transfer-detail-response.dto';
import { WarehouseTransferItemResponseDto } from './dto/warehouse-transfer-item-response.dto';
import { WarehouseTransferPieceItemResponseDto } from './dto/warehouse-transfer-piece-item-response.dto';
import { WarehouseTransferResponseDto } from './dto/warehouse-transfer-response.dto';
import {
  isValidTransferRoute,
  PIECE_TRANSFER_LEAVES_FRAME,
  PIECE_TRANSFER_TO_PAINT,
  transferWarehouseShortCode,
} from './transfer-routes.constant';
import { RealtimeService } from '../../realtime/realtime.service';
import { WorkshopMovePart, WorkshopMoveService } from './workshop-move.service';
import { lenhDisplayCode } from '../../common/utils/lenh-code.util';
import { CUTTING_RECHECK_MESSAGE } from './cutting-recheck.util';
import { lockPisForIssue } from '../../common/utils/pi-workshop-lock.util';
import { WorkshopWarehouseResolver } from '../stock/workshop-warehouse.util';
import { MATERIAL_GROUP_SYSTEM_KEYS } from '../../common/constants/material-group-system-keys.constant';
import {
  assertSameIdempotentRequest,
  lockIdempotencyKey,
  normalizeIdempotencyKey,
} from '../../common/utils/idempotency.util';

const ACTOR_NAME_SELECT = { select: { firstName: true, lastName: true } };

const TRANSFER_INCLUDE = {
  fromWarehouse: true,
  toWarehouse: true,
  // material.spec (2026-09-15) - "Nhập nội bộ" (InternalTransferSections.tsx) cần cột Quy cách
  // giống màn "Nhập kho" (PurchaseProposalItemResponseDto.materialSpec), để Thủ kho đối chiếu đúng
  // quy cách khi nhận hàng chuyển kho, không chỉ tên. Dòng "ghi tự do" cũ (materialId null,
  // trước 09/09/2026) không có Material để join -> materialSpec null.
  items: { include: { material: { select: { spec: true, code: true } } } },
  // Phiếu chuyển hàng của lệnh đổi xưởng (10/11/2026): số lệnh để in ô "Lệnh sản xuất" / cột LSX.
  productionInvoice: {
    select: {
      code: true,
      items: { select: { lsxCode: true, workshopId: true }, orderBy: { id: 'asc' as const } },
    },
  },
  pieceItems: {
    include: {
      productionOrder: {
        include: {
          productionInvoiceItem: {
            select: {
              lsxCode: true,
              productionInvoice: { select: { code: true } },
              salesOrder: { select: { orderCode: true } },
            },
          },
          mfgProduct: { select: { factoryCode: true } },
        },
      },
      piece: true,
    },
  },
  // Tên người tạo/xác nhận/từ chối - trả sẵn thay vì để FE tự resolve qua GET /users (thủ kho
  // không có quyền USER:VIEW nên gọi /users sẽ 403 - cùng vấn đề đã vá ở StockLedgerService, xem
  // changelog 2026-09-12-lich-su-nhap-xuat-kho.md mục "Lịch sử kho gộp cả phiếu bị từ chối").
  createdBy: ACTOR_NAME_SELECT,
  confirmedBy: ACTOR_NAME_SELECT,
  rejectedBy: ACTOR_NAME_SELECT,
} satisfies Prisma.WarehouseTransferInclude;

/**
 * Rà soát 14/11 (lỗi thấp): transaction phiếu chuyển (tạo, chuyển mảnh, xác nhận, từ chối, huỷ, đổi nơi nhận) trước đây dùng mặc định
 * 5 giây - phiếu nhiều dòng (khoá + kiểm tồn + ghi sổ từng dòng, DB pooled ở xa) có thể hết giờ. Cùng mức createWorkshopMove.
 */
const TRANSFER_TX_OPTIONS = { timeout: 20_000 } as const;

type WarehouseTransferWithRefs = Prisma.WarehouseTransferGetPayload<{
  include: typeof TRANSFER_INCLUDE;
}>;

/**
 * Phiếu chuyển kho nội bộ - lớp workflow ngồi trên StockLedger (docs/dna-erp-db-schema.html
 * mục 1.8). State machine 1 chiều PENDING -> CONFIRMED|REJECTED. confirm() là nơi duy nhất ghi
 * StockLedger cho luồng transfer, qua StockLedgerService.postEntry() dùng chung.
 */
@Injectable()
export class WarehouseTransfersService {
  private readonly logger = new Logger(WarehouseTransfersService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly stockLedgerService: StockLedgerService,
    private readonly stockReservationsService: StockReservationsService,
    private readonly notifications: NotificationsService,
    private readonly realtime: RealtimeService,
    private readonly workshopMove: WorkshopMoveService,
  ) {}

  /** Phát realtime SAU KHI transaction đã commit (xem RealtimeService). */
  private publishTransferChanged(
    transferId: bigint,
    action: 'CREATED' | 'CONFIRMED' | 'REJECTED' | 'UPDATED',
    actorId: string | null,
  ): void {
    this.realtime.publishEntityChanged({
      entity: 'WAREHOUSE_TRANSFER',
      entityId: transferId,
      action,
      actorId,
    });
  }

  /**
   * 05/12 (E06): lệnh + tóm tắt hàng + kho đích cho câu tin phiếu chuyển. `piCode` truyền MÃ PI (tin tự đổi sang số LSX khi hiển thị);
   * phiếu không gắn lệnh thì bỏ trống. `summary` vd "8 PB mảnh không đan, 2 Bu lông".
   */
  private transferNoticeParams(transfer: WarehouseTransferWithRefs): {
    piCode?: string;
    summary: string;
    toWarehouseName: string;
  } {
    const piCode =
      transfer.productionInvoice?.code ??
      transfer.pieceItems.find((p) => p.productionOrder?.productionInvoiceItem?.productionInvoice)
        ?.productionOrder.productionInvoiceItem.productionInvoice?.code;
    const parts = new Map<string, number>();
    for (const p of transfer.pieceItems) {
      const name = p.piece?.name ?? 'mảnh';
      parts.set(name, (parts.get(name) ?? 0) + p.quantity);
    }
    for (const i of transfer.items) {
      parts.set(i.materialName, (parts.get(i.materialName) ?? 0) + Number(i.quantity));
    }
    return {
      ...(piCode ? { piCode } : {}),
      summary: [...parts].map(([name, qty]) => `${qty} ${name}`).join(', '),
      toWarehouseName: transfer.toWarehouse.name,
    };
  }

  /**
   * 05/12 (E27): lập phiếu mảnh mới cho cùng lệnh + mảnh thì đóng tin "phiếu bị từ chối" cũ của lệnh + mảnh đó.
   * Best-effort, ngoài transaction; lỗi chỉ ghi log.
   */
  private async resolveRejectedForReissue(
    pieceItems: { productionOrderId: bigint; pieceId: bigint }[],
  ): Promise<void> {
    try {
      if (pieceItems.length === 0) return;
      const old = await this.prisma.warehouseTransfer.findMany({
        where: {
          status: TransferStatus.REJECTED,
          pieceItems: {
            some: {
              OR: pieceItems.map((p) => ({
                productionOrderId: p.productionOrderId,
                pieceId: p.pieceId,
              })),
            },
          },
        },
        select: { id: true },
      });
      for (const t of old) {
        await this.notifications.resolve({
          entityType: 'WAREHOUSE_TRANSFER',
          entityId: t.id.toString(),
          types: ['WAREHOUSE_TRANSFER_REJECTED'],
        });
      }
    } catch (error) {
      this.logger.error(
        `Failed to resolve WAREHOUSE_TRANSFER_REJECTED khi lập lại phiếu: ${(error as Error).message}`,
      );
    }
  }

  /** Best-effort NGOÀI transaction - cùng lý do kỹ thuật đã ghi ở nhiều nơi khác (mục 15.2/16.2/
   *  17.2/19.2/22.2 changelog notification). */
  private async notifyTransferCreated(transfer: WarehouseTransferWithRefs): Promise<void> {
    try {
      const itemCount = transfer.items.length + transfer.pieceItems.length;
      await this.notifications.emit('WAREHOUSE_TRANSFER_CREATED', {
        entityId: transfer.id.toString(),
        actorId: transfer.createdById,
        params: {
          code: transfer.code,
          fromWarehouseName: transfer.fromWarehouse.name,
          itemCount,
          toWarehouseCode: transfer.toWarehouse.code,
          ...this.transferNoticeParams(transfer),
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to create WAREHOUSE_TRANSFER_CREATED notification (entity ${transfer.id}): ${(error as Error).message}`,
      );
    }
  }

  private async resolveTransferCreated(entityId: bigint): Promise<void> {
    try {
      await this.notifications.resolve({
        entityType: 'WAREHOUSE_TRANSFER',
        entityId: entityId.toString(),
        types: ['WAREHOUSE_TRANSFER_CREATED'],
      });
    } catch (error) {
      this.logger.error(
        `Failed to resolve WAREHOUSE_TRANSFER_CREATED (entity ${entityId}): ${(error as Error).message}`,
      );
    }
  }

  private async notifyTransferRejected(
    transfer: WarehouseTransferWithRefs,
    reason: string,
  ): Promise<void> {
    try {
      const itemCount = transfer.items.length + transfer.pieceItems.length;
      await this.notifications.emit('WAREHOUSE_TRANSFER_REJECTED', {
        entityId: transfer.id.toString(),
        params: {
          code: transfer.code,
          fromWarehouseName: transfer.fromWarehouse.name,
          itemCount,
          reason,
          createdById: transfer.createdById,
          ...this.transferNoticeParams(transfer),
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to create WAREHOUSE_TRANSFER_REJECTED notification (entity ${transfer.id}): ${(error as Error).message}`,
      );
    }
  }

  async create(
    dto: CreateWarehouseTransferDto,
    warehouseScope: string | null,
    userId: string,
    idempotencyKey?: string,
  ): Promise<WarehouseTransferResponseDto> {
    // Chống bấm trùng theo quy ước chung 20/11 (common/utils/idempotency.util.ts): cùng khoá + cùng nội dung -> trả lại phiếu
    // cũ, không báo / phát realtime lại; khác nội dung / người / loại phiếu -> 422; lần trước đang xử lý -> 409. Trước đây chỉ
    // tra theo khoá rồi trả phiếu cũ, không so nội dung và không khoá trong transaction.
    const idemKey = normalizeIdempotencyKey(idempotencyKey, false);
    const incoming = this.freeTransferFingerprint(dto, userId);
    if (idemKey) {
      const existing = await this.prisma.warehouseTransfer.findUnique({
        where: { idempotencyKey: idemKey },
        include: TRANSFER_INCLUDE,
      });
      if (existing) return this.replayTransfer(existing, incoming);
    }

    const fromWarehouseId = parseBigIntId(dto.fromWarehouseId);
    const toWarehouseId = parseBigIntId(dto.toWarehouseId);

    const [fromWarehouse, toWarehouse] = await Promise.all([
      this.findWarehouseOrThrow(fromWarehouseId),
      this.findWarehouseOrThrow(toWarehouseId),
    ]);

    // Kho ẢO (OPENING_BALANCE/SCRAP/PRODUCTION/SUPPLIER) không phải điểm nguồn/đích hợp lệ cho
    // "chuyển kho tự do" - đây là điểm đối ứng bút toán kép cho các nghiệp vụ CÓ audit riêng (mua
    // hàng, "Sửa nhanh tồn kho" bắt buộc note + optimistic lock, KCS phế liệu...), không phải kho
    // vật lý. Live-test 15/09/2026 xác nhận đây là lỗ hổng THẬT: gỡ isValidTransferRoute() (quyết
    // định nghiệp vụ ở trên) vô tình gỡ luôn tác dụng phụ của nó là chặn mọi code không match
    // warehouseFamilyOf() - vốn luôn null với code kho ảo. Test thực tế trên DB dev: OPENING_BALANCE
    // và PRODUCTION có DÒNG DƯƠNG cho nhiều vật tư (vd PRODUCTION giữ "vật tư đang tiêu hao SX" -
    // dương vì đã bị trừ khỏi kho thật, KHÔNG phải tồn thật) - "chuyển kho tự do" từ đó về kho thật
    // sẽ NHÂN BẢN vật tư không tồn tại vật lý; chiều ngược lại (gửi TỚI kho ảo) né được luôn note
    // bắt buộc + optimistic lock của adjustStock(). FE (ChuyenKhoTuDoPage.tsx) đã lọc isVirtual khỏi
    // dropdown nên không đi qua UI được, nhưng BE phải tự chặn (defense-in-depth) vì gọi thẳng API
    // vẫn lọt - piece-transfer (createPieceTransfer(), dùng isValidTransferRoute()) không cần thêm
    // chặn vì warehouseFamilyOf() vốn đã loại kho ảo.
    if (fromWarehouse.isVirtual || toWarehouse.isVirtual) {
      const badWarehouse = fromWarehouse.isVirtual ? fromWarehouse : toWarehouse;
      throw new BadRequestException(
        `"${badWarehouse.name}" là kho ảo (điểm đối ứng bút toán kép) - không dùng được cho chuyển kho tự do`,
      );
    }

    // Kho nguồn tạo phiếu - scope phải khớp fromWarehouse (kho đích chỉ tham gia lúc confirm()).
    this.assertWarehouseScope(warehouseScope, fromWarehouse.code, 'tạo phiếu chuyển kho từ');

    // Quyết định nghiệp vụ: bỏ ràng buộc chuỗi kho cố định cho vật tư tiêu hao (trước đây chỉ được
    // đi đúng 1 bước Phôi sơn hàn → Vật tư TP → Thành phẩm qua isValidTransferRoute()) - thủ kho
    // giờ chủ động chọn kho nguồn/đích bất kỳ. Chỉ còn chặn trường hợp vô nghĩa: nguồn == đích.
    // Luồng "mảnh"/piece-transfer (createPieceTransfer(), gắn PI/production order) KHÔNG đổi -
    // vẫn dùng isValidTransferRoute() vì đó là nghiệp vụ khác (WIP theo lô sản xuất đã qua KCS).
    if (fromWarehouseId === toWarehouseId) {
      throw new BadRequestException('Kho nguồn và kho đích không được trùng nhau');
    }

    // 2026-09-15 (quyết định nghiệp vụ): Phôi Sơn Hàn không nhận chuyển kho tự do từ chặng khác -
    // họ chỉ nhận vật tư qua mua hàng/nhập kho. Chặn cứng ở đây vì assertWarehouseScope() chỉ xét
    // kho NGUỒN, không có gì cản 1 request hợp lệ khác (vd vat-tu-tp gửi ngược) chọn phoi-son-han
    // làm đích qua thẳng API.
    // Đợt 7 (nghiệp vụ 07/11): ngoại lệ DUY NHẤT - kho Phôi chuyển sang kho Hàn CÙNG XƯỞNG (đá cắt mua về kho Phôi, Hàn
    // dùng một phần).
    const phoiToHanSameWorkshop =
      fromWarehouse.kind === WarehouseKind.PHOI &&
      toWarehouse.kind === WarehouseKind.HAN &&
      fromWarehouse.workshopId != null &&
      fromWarehouse.workshopId === toWarehouse.workshopId;
    if (warehouseFamilyOf(toWarehouse.code) === 'phoi-son-han' && !phoiToHanSameWorkshop) {
      throw new BadRequestException(
        `Không được chuyển kho tự do tới "${toWarehouse.name}" - kho Phôi Sơn Hàn chỉ nhận vật tư qua mua hàng/nhập kho`,
      );
    }
    // Test toàn hệ thống 19/11 (việc chia lại trong IT): chiều ngược lại - kho Phôi CHỈ được chuyển tự do sang kho Hàn cùng xưởng
    // (Đợt 7, nghiệp vụ 07/11). Trước đây chỉ màn ChuyenKhoTuDoPage lọc, gọi thẳng API thì kho Phôi gửi được sang Phụ kiện /
    // Thành phẩm.
    if (fromWarehouse.kind === WarehouseKind.PHOI && !phoiToHanSameWorkshop) {
      throw new BadRequestException(
        `Kho Phôi "${fromWarehouse.name}" chỉ được chuyển kho tự do sang kho Hàn cùng xưởng - không chuyển tới "${toWarehouse.name}"`,
      );
    }

    const planFormId = dto.planFormId ? parseBigIntId(dto.planFormId) : undefined;

    const created = await this.prisma.$transaction(async (tx) => {
      // Khoá chống trùng là câu ĐẦU transaction, trước mọi khoá nghiệp vụ (quy ước 20/11).
      if (idemKey) {
        const raced = await this.replayTransferInTx(tx, idemKey, incoming);
        if (raced) return { raced };
      }
      // Khoá advisory TRƯỚC khi đếm - live-test 15/09/2026 (2 request đồng thời) xác nhận
      // nextTransferCode() cũ (đếm ở NGOÀI transaction, không khoá gì) cho ra cùng 1 mã ở 4/5
      // request bắn cùng lúc, rớt 409 "Duplicate value" dù tồn kho thừa sức phục vụ cả 2 - lưới
      // chặn "unique constraint trên code" vẫn đúng (không bao giờ ghi trùng), nhưng biến 1 race vô
      // hại (2 thủ kho tạo phiếu cùng lúc) thành lỗi giả phải tự bấm lại. Khoá theo năm (cùng phạm
      // vi với prefix `CK-{year}-`) serialize đúng phần đếm+tạo, cùng idiom lockBusinessKey() đã
      // dùng ở createPieceTransfer() - tự nhả khi transaction này commit/rollback.
      const code = await this.nextTransferCode(tx, fromWarehouse);

      const lineItems: {
        materialId: bigint;
        materialName: string;
        unit: string;
        quantity: number;
        note?: string;
        spec: string;
      }[] = [];
      const shortages: string[] = [];

      // Gộp các dòng CÙNG materialId TRƯỚC khi tính khả dụng (2026-09-15, phát hiện qua live-test:
      // 1 request với 2 dòng cùng materialId, mỗi dòng xin 2000/2788 tồn thật - cả 2 dòng đều đọc
      // CÙNG 1 `available` (reservation của dòng 1 chỉ ghi vào WarehouseTransferReservation SAU khi
      // cả vòng lặp xong, xem createMany bên dưới), nên cả 2 CÙNG được so riêng rẽ với 2788 (bản cũ còn cắt bớt) →
      // tổng 4000 lọt qua, phiếu tạo ra "giữ chỗ" vượt tồn thật. postEntry() (StockLedgerService)
      // không tự chặn âm số dư khi confirm() ghi ledger sau này - nếu phiếu này được duyệt sẽ làm
      // âm tồn kho thật. Gộp theo materialId để mỗi vật tư chỉ bị trừ khả dụng ĐÚNG 1 lần cho dù
      // request có bao nhiêu dòng trùng.
      //
      // Gộp theo (vật tư, QUY CÁCH): nệm khác quy cách là các bucket tồn RIÊNG nên mỗi quy cách tự tính khả dụng
      // và giữ chỗ riêng (2026-10-23).
      const itemsByMaterial = new Map<
        string,
        {
          materialId: string;
          materialName: string;
          unit: string;
          quantity: number;
          note?: string;
          spec: string;
        }
      >();
      for (const item of dto.items) {
        const spec = item.spec?.trim() ?? '';
        const key = `${item.materialId}|${spec}`;
        const existing = itemsByMaterial.get(key);
        if (existing) {
          existing.quantity += item.quantity;
        } else {
          itemsByMaterial.set(key, { ...item, spec });
        }
      }

      // CK11 (rà soát 14/11): tên + đơn vị ghi lên phiếu lấy từ danh mục vật tư, không lấy số client gửi (phiếu in từng có thể
      // ghi "kg" trong khi sổ kho ghi theo đơn vị thật).
      const catalog = new Map(
        (
          await tx.material.findMany({
            where: {
              id: { in: [...itemsByMaterial.values()].map((i) => parseBigIntId(i.materialId)) },
            },
            select: { id: true, name: true, unit: true },
          })
        ).map((m) => [m.id.toString(), m]),
      );

      for (const item of itemsByMaterial.values()) {
        const materialId = parseBigIntId(item.materialId);
        const catalogMaterial = catalog.get(materialId.toString());
        if (!catalogMaterial) {
          throw new NotFoundException(`Không tìm thấy vật tư ${item.materialId}`);
        }
        // FOR UPDATE khoá TẤT CẢ dòng stock_quant liên quan (mọi bucket chiều dài) trong lúc tính
        // "tồn khả dụng" - chặn 2 phiếu tạo gần như đồng thời cùng đọc thấy 1 số dư rồi cùng đặt
        // cọc vượt quá tồn thật (oversell race mà unique constraint không bắt được, khác lớp race
        // của BomRevision.revNo).
        const locked = await tx.$queryRaw<{ qty: Prisma.Decimal; stockLengthMm: number }[]>`
          SELECT "qty", "stockLengthMm" FROM "stock_quant"
          WHERE "warehouseId" = ${fromWarehouseId} AND "materialId" = ${materialId}
            AND "spec" = ${item.spec}
          FOR UPDATE
        `;
        // Đính chính audit độc lập 09/09 (rà soát nốt nhánh fixbug-28-08): trước đây đọc `locked[0]`
        // (1 dòng BẤT KỲ Postgres trả về) làm "tồn hiện có" - nếu vật tư này có ≥2 bucket chiều dài
        // (đã có tồn ở bucket 0 lẫn 1 bucket sắt khác, vd do gán nhầm dùng chung materialId với
        // CuttingProposal), `locked[0]` có thể trả về bucket KHÁC bucket 0 mà getAvailableQty() bên
        // dưới đang tính (luôn ngầm định bucket 0 cho chuyển kho nội bộ) - tính sai available, có
        // thể tạo phiếu chuyển vượt quá tồn thật của ĐÚNG bucket sẽ bị trừ lúc confirm() (luôn ghi
        // stockLengthMm=0, xem bên dưới). Chuyển kho nội bộ CỐ Ý chưa hỗ trợ chọn cỡ cây - nếu vật
        // tư đã có bất kỳ bucket ≠ 0 với qty ≠ 0, chặn cứng thay vì âm thầm tính sai, gợi ý dùng
        // đúng luồng xuất sắt (Phôi) cho vật tư đó.
        const nonZeroBucket = locked.find((r) => r.stockLengthMm !== 0 && r.qty.toNumber() !== 0);
        if (nonZeroBucket) {
          throw new BadRequestException(
            `Vật tư ${materialId} đã có tồn kho phân theo cỡ cây (bucket ${nonZeroBucket.stockLengthMm}mm) - ` +
              `chuyển kho nội bộ chưa hỗ trợ chọn cỡ cây, dùng đúng luồng xuất sắt (Phôi) cho vật tư này`,
          );
        }
        const onHand = locked.reduce((sum, r) => sum + r.qty.toNumber(), 0);

        // Dùng ĐÚNG hàm dùng chung (H1 fix) - trước đây tự cộng riêng warehouseTransferReservation,
        // bỏ qua StockReservation (giữ chỗ cho phương án cắt sắt đã duyệt) - 2 nghiệp vụ giành
        // nhau cùng lô hàng mà không ai phát hiện. getAvailableQty() là hàm DUY NHẤT được phép
        // cộng cả 2 bảng (xem comment ở đầu hàm đó). Bucket 0 tường minh - chặn ở trên đã đảm bảo
        // mọi tồn còn lại của vật tư này đều ở bucket 0.
        const available = await this.stockReservationsService.getAvailableQty(
          tx,
          fromWarehouseId,
          materialId,
          onHand,
          0,
          undefined,
          item.spec,
        );
        // Test toàn hệ thống 19/11 (việc chia lại trong IT): xin vượt khả dụng thì BÁO, không âm thầm cắt bớt - trước đây phiếu
        // tạo ra ít hơn số đã nhập (FE chỉ đối chiếu được dòng đầu), thủ kho tưởng đã chuyển đủ.
        if (item.quantity > available) {
          shortages.push(
            `${catalogMaterial.name}${item.spec ? ` (${item.spec})` : ''}: xin ${item.quantity} ${catalogMaterial.unit}, chỉ còn khả dụng ${Math.max(0, available)}`,
          );
          continue;
        }
        if (item.quantity > 0) {
          lineItems.push({
            materialId,
            materialName: catalogMaterial.name,
            unit: catalogMaterial.unit,
            quantity: item.quantity,
            note: item.note,
            spec: item.spec,
          });
        }
      }

      if (shortages.length > 0) {
        throw new BadRequestException(
          `Không đủ tồn kho khả dụng ở "${fromWarehouse.name}" (đã trừ phần phiếu khác đang giữ) - chưa lập phiếu:\n${shortages.join('\n')}`,
        );
      }
      if (lineItems.length === 0) {
        throw new BadRequestException('Phiếu chuyển kho phải có ít nhất 1 dòng số lượng lớn hơn 0');
      }

      const transfer = await tx.warehouseTransfer.create({
        data: {
          code,
          fromWarehouseId,
          toWarehouseId,
          planFormId,
          note: dto.note,
          createdById: userId,
          idempotencyKey: idemKey,
          items: { create: lineItems },
        },
        include: TRANSFER_INCLUDE,
      });

      await tx.warehouseTransferReservation.createMany({
        data: lineItems.map((item) => ({
          transferId: transfer.id,
          warehouseId: fromWarehouseId,
          materialId: item.materialId,
          quantity: item.quantity,
          spec: item.spec,
        })),
      });

      return transfer;
    }, TRANSFER_TX_OPTIONS);
    if ('raced' in created) return created.raced;

    await this.notifyTransferCreated(created);
    this.publishTransferChanged(created.id, 'CREATED', created.createdById);
    return this.toResponseDto(created);
  }

  /**
   * Phiếu chuyển kho piece-only (mảnh/vật tư thành phẩm - mục 7 docs/review-2026-08-17-
   * sanxuat-stage-v16-va-chuyen-kho-manh.md) - tách khỏi create() (vật tư tiêu hao) theo quyết
   * định "không gộp" mục 7.5. Không dùng WarehouseTransferReservation (piece không có StockQuant
   * làm nguồn khả dụng) - trần theo GetPieceTransferPlan + tồn mảnh thật tại thời điểm tạo; vượt thì báo lỗi, không cắt bớt (19/11).
   */
  async createPieceTransfer(
    dto: CreatePieceWarehouseTransferDto,
    warehouseScope: string | null,
    userId: string,
    idempotencyKey?: string,
  ): Promise<WarehouseTransferResponseDto> {
    // Chống bấm trùng theo quy ước chung 20/11 - cùng cách create().
    const idemKey = normalizeIdempotencyKey(idempotencyKey, false);
    const incoming = this.pieceTransferFingerprint(dto, userId);
    if (idemKey) {
      const existing = await this.prisma.warehouseTransfer.findUnique({
        where: { idempotencyKey: idemKey },
        include: TRANSFER_INCLUDE,
      });
      if (existing) return this.replayTransfer(existing, incoming);
    }

    const fromWarehouseId = parseBigIntId(dto.fromWarehouseId);
    const toWarehouseId = parseBigIntId(dto.toWarehouseId);

    const [fromWarehouse, toWarehouse] = await Promise.all([
      this.findWarehouseOrThrow(fromWarehouseId),
      this.findWarehouseOrThrow(toWarehouseId),
    ]);

    this.assertWarehouseScope(warehouseScope, fromWarehouse.code, 'tạo phiếu chuyển kho từ');

    // Đợt 7: mảnh Phước An hàn xong -> kho Sơn Phú An (kho Hàn chuyển sang kho Sơn của XƯỞNG KHÁC, có phiếu ký). Trong cùng xưởng
    // không lập phiếu (user chốt 09/11) - nên Hàn -> Sơn cùng xưởng không phải 1 tuyến hợp lệ.
    const toPaint =
      fromWarehouse.kind === WarehouseKind.HAN &&
      toWarehouse.kind === WarehouseKind.SON &&
      fromWarehouse.workshopId !== toWarehouse.workshopId;
    if (!toPaint && !isValidTransferRoute(fromWarehouse.code, toWarehouse.code)) {
      throw new BadRequestException(
        `Không được chuyển mảnh từ "${fromWarehouse.name}" sang "${toWarehouse.name}" - mảnh không đan chuyển từ kho Phôi/Hàn/Sơn (mảnh gỗ: kho Gỗ) sang kho Thành phẩm của lệnh (mảnh cần đan lập phiếu xuất đan)`,
      );
    }

    const orderIds = [...new Set(dto.pieceItems.map((i) => i.productionOrderId))];
    if (!toPaint) {
      // Kho Thành phẩm của lệnh (nghiệp vụ 09/11): QLSX đã chọn kho cho từng SKU - phiếu phải về đúng kho đó.
      const items = await this.prisma.productionOrder.findMany({
        where: { id: { in: orderIds.map((id) => parseBigIntId(id)) } },
        select: {
          poNumber: true,
          productionInvoiceItem: { select: { warehouseCode: true } },
        },
      });
      const wrong = items.find(
        (o) =>
          o.productionInvoiceItem.warehouseCode &&
          o.productionInvoiceItem.warehouseCode !== toWarehouse.code,
      );
      if (wrong) {
        throw new BadRequestException(
          `SKU ${wrong.poNumber} giao về kho ${wrong.productionInvoiceItem.warehouseCode}, không phải "${toWarehouse.name}" - chọn đúng kho Thành phẩm của lệnh`,
        );
      }
    }

    // Piece không có StockQuant để FOR UPDATE - khoá advisory theo từng productionOrderId (sort
    // tăng dần trước khi khoá, tránh deadlock khi 2 request chạm nhiều order chung theo thứ tự
    // khác nhau) là cách duy nhất chặn 2 request đồng thời cùng đọc 1 suggestedQty rồi cùng tạo
    // phiếu vượt số mảnh thực đã qua KCS.
    const transfer = await this.prisma.$transaction(async (tx) => {
      // Khoá chống trùng là câu ĐẦU transaction, trước khoá theo lệnh (quy ước 20/11).
      if (idemKey) {
        const raced = await this.replayTransferInTx(tx, idemKey, incoming);
        if (raced) return { raced };
      }
      for (const orderId of [...orderIds].sort()) {
        await lockBusinessKey(tx, `piece-transfer:${orderId}`);
      }

      // Cùng khoá/dãy số với create() (CK-<mã kho giao>-NNN) - xem nextTransferCode().
      const code = await this.nextTransferCode(tx, fromWarehouse);

      const plan = await this.getPieceTransferPlan(orderIds, tx, toPaint ? 'TO_PAINT' : 'OUT');
      const planByKey = new Map(plan.map((p) => [`${p.productionOrderId}:${p.pieceId}`, p]));

      const rows: {
        productionOrderId: bigint;
        pieceId: bigint;
        quantity: number;
        note?: string;
      }[] = [];
      // Test toàn hệ thống 19/11 (việc chia lại trong IT): xin vượt số được chuyển thì BÁO, không âm thầm cắt bớt (cả 2 trần: số
      // đã qua KCS dưới đây và tồn mảnh thật ở kho gửi bên dưới).
      const shortages: string[] = [];
      const labelOf = (orderId: string, pieceId: string) => {
        const p = planByKey.get(`${orderId}:${pieceId}`);
        return p
          ? `${p.salesOrderCode ?? p.poNumber} · ${p.pieceCode} ${p.pieceName}`
          : `Lệnh ${orderId} · mảnh ${pieceId}`;
      };
      for (const item of dto.pieceItems) {
        const planItem = planByKey.get(`${item.productionOrderId}:${item.pieceId}`);
        const suggestedQty = planItem?.suggestedQty ?? 0;
        if (item.quantity > suggestedQty) {
          shortages.push(
            `${labelOf(item.productionOrderId, item.pieceId)}: xin ${item.quantity}, chỉ còn ${Math.max(0, suggestedQty)} mảnh đã qua KCS chưa chuyển`,
          );
          continue;
        }
        if (item.quantity > 0) {
          rows.push({
            productionOrderId: parseBigIntId(item.productionOrderId),
            pieceId: parseBigIntId(item.pieceId),
            quantity: item.quantity,
            note: item.note,
          });
        }
      }

      // Rà soát 14/11 "mảnh sang Sơn" (nhóm B 16/11): ngoài số đã qua KCS (kế hoạch trên), số chuyển không vượt tồn mảnh thật ở
      // kho gửi trừ phiếu chuyển mảnh chờ nhận khác - tồn mảnh ghi từ 09/11 (KCS công đoạn cuối ghi vào kho). Khoá dòng tồn theo
      // mảnh, thứ tự tăng dần.
      const stockLeft = new Map<string, number>();
      for (const pieceId of [...new Set(rows.map((r) => r.pieceId))].sort((a, b) =>
        a < b ? -1 : 1,
      )) {
        const quants = await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
          SELECT "qty" FROM "stock_quant"
          WHERE "warehouseId" = ${fromWarehouseId} AND "pieceId" = ${pieceId}
          FOR UPDATE
        `;
        const pending = await tx.warehouseTransferPieceItem.aggregate({
          where: {
            pieceId,
            transfer: { status: TransferStatus.PENDING, fromWarehouseId },
          },
          _sum: { quantity: true },
        });
        stockLeft.set(
          pieceId.toString(),
          quants.reduce((s, q) => s + q.qty.toNumber(), 0) - (pending._sum.quantity ?? 0),
        );
      }
      for (const r of rows) {
        const left = Math.max(0, Math.floor(stockLeft.get(r.pieceId.toString()) ?? 0));
        if (r.quantity > left) {
          shortages.push(
            `${labelOf(r.productionOrderId.toString(), r.pieceId.toString())}: xin ${r.quantity}, kho "${fromWarehouse.name}" chỉ còn ${left} mảnh (đã trừ phiếu chuyển chờ nhận khác)`,
          );
        }
        stockLeft.set(r.pieceId.toString(), left - r.quantity);
      }
      if (shortages.length > 0) {
        throw new BadRequestException(`Chưa lập phiếu chuyển mảnh:\n${shortages.join('\n')}`);
      }

      if (rows.length === 0) {
        throw new BadRequestException(
          `Không có mảnh nào đủ số lượng đã qua KCS và còn tồn ở "${fromWarehouse.name}" (trừ phần đã ở trong phiếu khác) để tạo phiếu chuyển kho`,
        );
      }

      return tx.warehouseTransfer.create({
        data: {
          code,
          fromWarehouseId,
          toWarehouseId,
          planFormId: dto.planFormId ? parseBigIntId(dto.planFormId) : undefined,
          note: dto.note,
          createdById: userId,
          idempotencyKey: idemKey,
          pieceItems: { create: rows },
        },
        include: TRANSFER_INCLUDE,
      });
    }, TRANSFER_TX_OPTIONS);
    if ('raced' in transfer) return transfer.raced;

    await this.resolveRejectedForReissue(
      transfer.pieceItems.map((p) => ({
        productionOrderId: p.productionOrderId,
        pieceId: p.pieceId,
      })),
    );
    await this.notifyTransferCreated(transfer);
    this.publishTransferChanged(transfer.id, 'CREATED', transfer.createdById);
    return this.toResponseDto(transfer);
  }

  /**
   * Kế hoạch chuyển kho cho mảnh theo 1 hoặc nhiều PO (không theo PI - mục 6 tài liệu trên, vì 1
   * PI có thể gồm nhiều PO tiến độ khác nhau). Mốc "sẵn sàng" tính theo ProductionBatch QC_DONE,
   * stage tuỳ loại mảnh: needsHan=true → SON nếu needsSon, không thì HAN; needsHan=false ("vật tư
   * thành phẩm", vd chân nhôm - cắt xong là hết, không hàn) → PHOI, Phôi tự báo sản lượng qua
   * cùng ProductionBatchesService.create() (thêm 21/08/2026 - xem role-permissions PHOI_STAFF).
   * "Đã chuyển" trừ CẢ phiếu PENDING lẫn CONFIRMED (không chỉ CONFIRMED như mô tả mục 7.2) để tránh
   * 2 phiếu PENDING cùng lúc cùng "double-book" quá số đã đạt - risk tương tự oversell vật tư
   * nhưng piece không có StockQuant để FOR UPDATE khoá, nên chặn ở tầng đọc kế hoạch thay vì khoá
   * dòng.
   *
   * Lịch sử needsHan=false: từ 2026-08-19 (SteelIssue gộp theo PI, mất pieceId) tới 2026-08-20
   * (fix Critical C2 - đổi throw làm hỏng cả batch thành BỎ QUA đúng mảnh lỗi), nhánh này hoàn
   * toàn không tính được "sẵn sàng" nên bị loại khỏi kế hoạch. 21/08/2026: xác nhận needsHan=false
   * LÀ nghiệp vụ thật (không phải lý thuyết) → khôi phục lại bằng nguồn dữ liệu MỚI (Phôi tự báo
   * qua ProductionBatch, KHÔNG dựa vào SteelIssue.pieceId đã mất) thay vì SUM SteelIssue.QC_PASSED
   * như thiết kế gốc 2026-08-17 (docs/review-2026-08-17-sanxuat-stage-v16-va-chuyen-kho-manh.md).
   */
  async getPieceTransferPlan(
    productionOrderIds: string[],
    client: PrismaServiceType | PrismaTx = this.prisma,
    /** 'OUT' (mặc định): chuyển ra kho Phụ kiện/Thành phẩm sau công đoạn cuối. 'TO_PAINT' (Đợt 7): mảnh cần sơn của xưởng không có
     *  kho Sơn (Phước An) - hàn xong (HAN QC_DONE) chuyển sang kho Sơn Phú An. */
    leg: 'OUT' | 'TO_PAINT' = 'OUT',
    /** V13 (đợt 2 E2E 05/12): mã kho của người xem. Có giá trị -> "Có thể chuyển" cắt theo tồn mảnh thật của kho đó (trừ phiếu
     *  chuyển mảnh chờ nhận từ kho đó) và bỏ dòng kho đó không giữ mảnh. null (Admin / Giám đốc) = giữ nguyên hành vi cũ. */
    warehouseScope: string | null = null,
  ): Promise<PieceTransferPlanItemResponseDto[]> {
    if (productionOrderIds.length === 0) {
      throw new BadRequestException('Phải truyền ít nhất 1 productionOrderId');
    }
    const orderBigIds = productionOrderIds.map((id) => parseBigIntId(id));
    const orders = await client.productionOrder.findMany({
      where: { id: { in: orderBigIds } },
      include: {
        mfgProduct: true,
        productionInvoiceItem: {
          select: { warehouseCode: true, salesOrder: { select: { orderCode: true } } },
        },
      },
    });
    if (orders.length !== orderBigIds.length) {
      throw new NotFoundException('Một hoặc nhiều productionOrderId không tồn tại');
    }
    const bomRevisionIds = [...new Set(orders.map((o) => o.bomRevisionId))];

    const [bomPieces, batches, transferredItems] = await Promise.all([
      client.bomPiece.findMany({
        where: { bomRevisionId: { in: bomRevisionIds } },
        include: { piece: true },
      }),
      client.productionBatch.findMany({
        where: {
          productionOrderId: { in: orderBigIds },
          status: ProductionBatchStatus.QC_DONE,
          stage: { in: [MfgStage.PHOI, MfgStage.HAN, MfgStage.SON, MfgStage.GO] },
        },
        select: { productionOrderId: true, pieceId: true, stage: true, reportedQty: true },
      }),
      client.warehouseTransferPieceItem.findMany({
        where: {
          productionOrderId: { in: orderBigIds },
          transfer: {
            status: { in: [TransferStatus.PENDING, TransferStatus.CONFIRMED] },
            ...(leg === 'TO_PAINT' ? PIECE_TRANSFER_TO_PAINT : PIECE_TRANSFER_LEAVES_FRAME),
          },
        },
        select: { productionOrderId: true, pieceId: true, quantity: true },
      }),
    ]);

    const bomPiecesByRevision = new Map<string, typeof bomPieces>();
    for (const bp of bomPieces) {
      const key = bp.bomRevisionId.toString();
      const arr = bomPiecesByRevision.get(key) ?? [];
      arr.push(bp);
      bomPiecesByRevision.set(key, arr);
    }

    const batchQtyByKey = new Map<string, number>();
    for (const b of batches) {
      const key = `${b.productionOrderId}:${b.pieceId}:${b.stage}`;
      batchQtyByKey.set(key, (batchQtyByKey.get(key) ?? 0) + b.reportedQty);
    }

    const transferredByKey = new Map<string, number>();
    for (const t of transferredItems) {
      const key = `${t.productionOrderId}:${t.pieceId}`;
      transferredByKey.set(key, (transferredByKey.get(key) ?? 0) + t.quantity);
    }

    // V13: tồn mảnh còn chuyển được của kho người xem = tồn stock_quant - mảnh nằm trong phiếu chuyển mảnh PENDING từ kho đó.
    let scopedLeft: Map<string, number> | null = null;
    /** Mảnh kho người xem đang giữ (còn chuyển được > 0) lúc bắt đầu - dòng mảnh khác bị bỏ. */
    const scopedHeld = new Set<string>();
    if (warehouseScope) {
      const scopedWarehouse = await client.warehouse.findUnique({
        where: { code: warehouseScope },
      });
      // Mã kho của tài khoản không còn -> không có mảnh nào thuộc kho đó (không làm vỡ màn bằng lỗi 400).
      if (!scopedWarehouse) return [];
      const planPieceIds = [...new Set(bomPieces.map((bp) => bp.pieceId))];
      const [quants, pendingFromHere] = await Promise.all([
        client.stockQuant.findMany({
          where: { warehouseId: scopedWarehouse.id, pieceId: { in: planPieceIds } },
          select: { pieceId: true, qty: true },
        }),
        client.warehouseTransferPieceItem.findMany({
          where: {
            pieceId: { in: planPieceIds },
            transfer: { status: TransferStatus.PENDING, fromWarehouseId: scopedWarehouse.id },
          },
          select: { pieceId: true, quantity: true },
        }),
      ]);
      scopedLeft = new Map();
      for (const q of quants) {
        const key = String(q.pieceId);
        scopedLeft.set(key, (scopedLeft.get(key) ?? 0) + q.qty.toNumber());
      }
      for (const p of pendingFromHere) {
        const key = String(p.pieceId);
        scopedLeft.set(key, (scopedLeft.get(key) ?? 0) - p.quantity);
      }
      for (const [key, left] of scopedLeft) if (Math.floor(left) > 0) scopedHeld.add(key);
    }

    const items: PieceTransferPlanItemResponseDto[] = [];
    for (const order of orders) {
      // Huỷ lệnh theo SKU (23/11/2026): mảnh của SKU đã huỷ giữ nguyên ở kho công đoạn (nghiệp vụ câu 6/7) - không đề xuất chuyển;
      // lập phiếu cho SKU này vì thế cũng bị chặn ở bước so số (suggestedQty 0).
      if (isCancelledOrder(order)) continue;
      const pieces = bomPiecesByRevision.get(order.bomRevisionId.toString()) ?? [];
      for (const bp of pieces) {
        // needsHan=false, needsSon=true là tổ hợp không hợp lệ về nghiệp vụ (Sơn phải sau Hàn) -
        // bỏ qua, xem bảng mục 7.1.
        if (!bp.needsHan && bp.needsSon) continue;
        // Mảnh gỗ (needsGo): tổ gỗ làm, KCS đạt vào kho Gỗ (lô GO, 12/12/2026) - chỉ có chặng ra kho Thành phẩm.
        if (bp.needsGo && leg === 'TO_PAINT') continue;
        // Chặng Hàn -> Sơn chỉ có ý nghĩa với mảnh cần CẢ hàn lẫn sơn.
        if (leg === 'TO_PAINT' && !(bp.needsHan && bp.needsSon)) continue;
        // Mảnh cần đan không chuyển kho - xuất đan thẳng từ kho giữ mảnh bằng phiếu XK (nghiệp vụ 09/11/2026).
        if (leg === 'OUT' && bp.isWoven) continue;

        // needsHan=false ("vật tư thành phẩm") → PHOI (Phôi tự báo cắt xong, không qua Hàn/Sơn).
        // needsHan=true → SON nếu needsSon, không thì HAN. Xem comment đầu hàm.
        const finalStage = bp.needsGo
          ? MfgStage.GO
          : leg === 'TO_PAINT'
            ? MfgStage.HAN
            : !bp.needsHan
              ? MfgStage.PHOI
              : bp.needsSon
                ? MfgStage.SON
                : MfgStage.HAN;
        const readyQty = batchQtyByKey.get(`${order.id}:${bp.pieceId}:${finalStage}`) ?? 0;
        const transferredQty = transferredByKey.get(`${order.id}:${bp.pieceId}`) ?? 0;
        let suggestedQty = Math.max(0, readyQty - transferredQty);
        if (scopedLeft) {
          const pieceKey = bp.pieceId.toString();
          // Thủ kho chỉ thấy dòng kho mình đang giữ mảnh.
          if (!scopedHeld.has(pieceKey)) continue;
          // Tồn mảnh không theo lệnh -> chia lần lượt cho các lệnh trong plan, không cộng trùng 1 tồn cho nhiều dòng.
          const heldHere = Math.max(0, Math.floor(scopedLeft.get(pieceKey) ?? 0));
          suggestedQty = Math.min(suggestedQty, heldHere);
          scopedLeft.set(pieceKey, heldHere - suggestedQty);
        }

        items.push(
          new PieceTransferPlanItemResponseDto({
            productionOrderId: order.id.toString(),
            poNumber: order.poNumber,
            salesOrderCode: order.productionInvoiceItem.salesOrder?.orderCode ?? null,
            productName: order.mfgProduct.name,
            pieceId: bp.pieceId.toString(),
            pieceCode: bp.piece.code,
            pieceName: bp.piece.name,
            label: bp.needsHan || bp.needsGo ? 'MANH' : 'VAT_TU_THANH_PHAM',
            readyQty,
            transferredQty,
            suggestedQty,
            finishedWarehouseCode: order.productionInvoiceItem.warehouseCode ?? null,
          }),
        );
      }
    }
    return items;
  }

  async findAll(
    query: ListWarehouseTransfersQueryDto,
    warehouseScope: string | null,
  ): Promise<Paginated<WarehouseTransferResponseDto>> {
    const scopedWarehouseId = warehouseScope
      ? (await this.prisma.warehouse.findUnique({ where: { code: warehouseScope } }))?.id
      : undefined;

    const where: Prisma.WarehouseTransferWhereInput = {
      status: query.status,
      toWarehouseId: query.toWarehouseId ? parseBigIntId(query.toWarehouseId) : undefined,
      // Nhân viên kho chỉ thấy phiếu chạm tới đúng kho của mình (gửi hoặc nhận) - null/tổng kho
      // (BOSS/ADMIN) thấy tất cả, không lọc gì thêm.
      OR: scopedWarehouseId
        ? [{ fromWarehouseId: scopedWarehouseId }, { toWarehouseId: scopedWarehouseId }]
        : undefined,
    };

    const result = await paginate(
      {
        findMany: (args) =>
          this.prisma.warehouseTransfer.findMany({ ...args, include: TRANSFER_INCLUDE }),
        count: (args) => this.prisma.warehouseTransfer.count(args),
      },
      query,
      where,
      sortOrderBy(query, ['id', 'code', 'createdAt'], { createdAt: query.sortOrder }),
    );

    return { data: result.data.map((r) => this.toResponseDto(r)), meta: result.meta };
  }

  async findOne(
    id: string,
    warehouseScope: string | null,
  ): Promise<WarehouseTransferDetailResponseDto> {
    const transfer = await this.findOneOrThrow(id);
    this.assertScopeTouchesTransfer(warehouseScope, transfer);
    return this.toDetailResponseDto(transfer);
  }

  async confirm(
    id: string,
    dto: ConfirmWarehouseTransferDto,
    userId: string,
    warehouseScope: string | null,
  ): Promise<WarehouseTransferResponseDto> {
    const transfer = await this.findOneOrThrow(id);
    if (transfer.status !== TransferStatus.PENDING) {
      throw new ConflictException(
        `Phiếu chuyển kho ${transfer.code} đang ở trạng thái ${transfer.status} - chỉ phiếu chờ nhận mới xác nhận được`,
      );
    }
    // Kho đích xác nhận.
    this.assertWarehouseScope(
      warehouseScope,
      transfer.toWarehouse.code,
      'xác nhận phiếu chuyển kho tới',
    );
    // v8 4.1/4.2: khoá cứng - không có ảnh phiếu đã ký thì không nhận được.
    const urls = [...new Set((dto.signedSlipUrls ?? []).map((u) => u.trim()).filter(Boolean))];
    if (urls.length === 0) {
      throw new BadRequestException('Cần ảnh phiếu chuyển kho đã có chữ ký');
    }
    const received = this.resolveReceived(transfer, dto);

    // Toàn bộ đọc-status -> ghi-ledger -> update-status nằm chung 1 transaction. updateMany guard
    // theo (id, status:PENDING) chạy TRƯỚC, cùng pattern SkusService.approve(): UPDATE khoá hàng
    // trong Postgres nên 2 request confirm/reject đồng thời cho cùng phiếu tự serialize - request
    // thua chỉ thấy count=0 và rollback toàn bộ (kể cả các postEntry đã chạy trong cùng tx), thay
    // vì trước đây status được ghi ở bước cuối không kèm điều kiện, khiến 2 request có thể cùng
    // "thắng" (Critical C1 - phiếu hiện REJECTED nhưng ledger đã ghi CONFIRMED).
    const confirmed = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.warehouseTransfer.updateMany({
        // Rà soát 18/12/2026: kèm kho đích đã đọc - kho gửi vừa "Đổi nơi nhận" thì lượt xác nhận này không còn khớp (count 0),
        // tránh hàng + giữ chỗ vào kho cũ trong khi phiếu ghi kho mới.
        where: {
          id: transfer.id,
          status: TransferStatus.PENDING,
          toWarehouseId: transfer.toWarehouseId,
        },
        data: {
          status: TransferStatus.CONFIRMED,
          confirmedAt: new Date(),
          confirmedById: userId,
          signedSlipUrls: urls,
        },
      });
      if (count === 0) {
        throw new ConflictException(
          `Phiếu chuyển kho ${id} đã được xử lý bởi 1 yêu cầu khác hoặc vừa đổi nơi nhận trong lúc xác nhận - tải lại phiếu`,
        );
      }

      // Rà soát 14/11 CK4 + mảnh sang Sơn (nhóm B 16/11, nghiệp vụ chốt): kho gửi phải còn đủ tồn thật cho số nhận - thiếu thì
      // chặn để kiểm tra, không cho nhận thiếu. Khoá stock_quant kho gửi trước khi ghi sổ.
      await this.assertSourceStockInTx(tx, transfer, received);

      // idempotencyKey theo (transferId, itemId) khiến việc gọi lại confirm() sau khi 1 item giữa
      // chừng lỗi trở nên an toàn - các item đã post thành công trả về đúng dòng cũ, không tạo
      // trùng bút toán (StockLedgerService.postEntry tự resolve-or-return theo key này).
      for (const item of transfer.items) {
        // materialId bắt buộc từ 09/09/2026 (DTO không còn cho tạo dòng "ghi tự do") - guard này
        // giờ chỉ còn là an toàn cho dữ liệu CŨ đã tạo trước ngày đó (cột DB vẫn nullable).
        if (!item.materialId) continue;
        // v8 4.7: tồn kho nhận chỉ cộng số THỰC NHẬN; phần thiếu ở lại kho giao (kho giao lập phiếu bù).
        const qty = received.items.get(item.id.toString()) ?? item.quantity.toNumber();
        if (qty < item.quantity.toNumber()) {
          await tx.warehouseTransferItem.update({
            where: { id: item.id },
            data: { quantity: qty, sentQty: item.quantity },
          });
        }
        if (qty <= 0) continue;
        await this.stockLedgerService.postEntry(
          {
            fromWarehouseId: transfer.fromWarehouseId,
            toWarehouseId: transfer.toWarehouseId,
            materialId: item.materialId,
            qty,
            refType: StockLedgerRefType.WAREHOUSE_TRANSFER,
            refId: transfer.id.toString(),
            createdById: userId,
            idempotencyKey: `warehouse-transfer:${transfer.id}:item:${item.id}`,
            // Lấy ĐÚNG bucket quy cách đã chọn lúc tạo phiếu ('' = không quy cách) - nệm.
            spec: item.spec,
            // Phiếu chuyển hàng của lệnh đổi xưởng: đúng chiều dài cây (sắt). Phiếu thường = 0.
            stockLengthMm: item.stockLengthMm,
          },
          tx,
        );
      }
      for (const pieceItem of transfer.pieceItems) {
        // Mảnh: quantity giảm về số thực nhận -> mọi chỗ đếm "đã chuyển" (kế hoạch chuyển, xuất đan, chuyền kiểm) tự theo
        // thực nhận, phần thiếu lại hiện ở kế hoạch để lập phiếu bù.
        const qty = received.pieceItems.get(pieceItem.id.toString()) ?? pieceItem.quantity;
        if (qty < pieceItem.quantity) {
          await tx.warehouseTransferPieceItem.update({
            where: { id: pieceItem.id },
            data: { quantity: qty, sentQty: pieceItem.quantity },
          });
        }
        if (qty <= 0) continue;
        await this.stockLedgerService.postEntry(
          {
            fromWarehouseId: transfer.fromWarehouseId,
            toWarehouseId: transfer.toWarehouseId,
            pieceId: pieceItem.pieceId,
            qty,
            refType: StockLedgerRefType.WAREHOUSE_TRANSFER,
            refId: transfer.id.toString(),
            createdById: userId,
            idempotencyKey: `warehouse-transfer:${transfer.id}:piece-item:${pieceItem.id}`,
          },
          tx,
        );
      }

      await tx.warehouseTransferReservation.updateMany({
        where: { transferId: transfer.id, status: ReservationStatus.ACTIVE },
        data: { status: ReservationStatus.RELEASED },
      });

      // Phiếu chuyển hàng của lệnh đổi xưởng (10/11/2026, IT dặn): giữ chỗ của lệnh chuyển theo sang kho mới, đúng số thực nhận
      // - số "Cần" ở Xuất sắt và sắt giữ cho lệnh vẫn khớp. Phần thiếu vẫn giữ ở kho cũ, kho cũ lập phiếu bù.
      if (transfer.productionInvoiceId) {
        await this.workshopMove.moveReservationsInTx(
          tx,
          {
            productionInvoiceId: transfer.productionInvoiceId,
            fromWarehouseId: transfer.fromWarehouseId,
            toWarehouseId: transfer.toWarehouseId,
          },
          transfer.items
            .filter((i) => i.materialId)
            .map((i) => ({
              materialId: i.materialId!,
              stockLengthMm: i.stockLengthMm,
              spec: i.spec,
              qty: received.items.get(i.id.toString()) ?? i.quantity.toNumber(),
            })),
        );
      }

      return tx.warehouseTransfer.findUniqueOrThrow({
        where: { id: transfer.id },
        include: TRANSFER_INCLUDE,
      });
    }, TRANSFER_TX_OPTIONS);

    await this.resolveTransferCreated(confirmed.id);
    // 05/12 (E27): kho đích nhận phiếu mới của cùng lệnh + mảnh -> đóng tin phiếu bị từ chối cũ.
    await this.resolveRejectedForReissue(
      confirmed.pieceItems.map((p) => ({
        productionOrderId: p.productionOrderId,
        pieceId: p.pieceId,
      })),
    );
    if (confirmed.productionInvoiceId) {
      await this.resolveWorkshopMoveIfDone(
        confirmed.productionInvoiceId,
        confirmed.fromWarehouseId,
      );
      // (c) nghiệp vụ 16/11 câu 1: hàng đã nhập kho đích mà lệnh đã đổi xưởng tiếp - nhắc thủ kho kho đích lập phiếu chuyển tiếp.
      await this.workshopMove.notifyMovesNeeded(
        confirmed.productionInvoiceId,
        confirmed.toWarehouseId,
      );
    }
    this.publishTransferChanged(confirmed.id, 'CONFIRMED', userId);
    return this.toResponseDto(confirmed);
  }

  async reject(
    id: string,
    rejectionReason: string,
    warehouseScope: string | null,
    userId: string,
  ): Promise<WarehouseTransferResponseDto> {
    const transfer = await this.findOneOrThrow(id);
    if (transfer.status !== TransferStatus.PENDING) {
      throw new ConflictException(
        `Phiếu chuyển kho ${id} đang ở trạng thái ${transfer.status} - chỉ PENDING mới từ chối được`,
      );
    }
    this.assertWarehouseScope(
      warehouseScope,
      transfer.toWarehouse.code,
      'từ chối phiếu chuyển kho tới',
    );

    // Cùng lý do với confirm(): updateMany guard theo (id, status:PENDING) trước, để 2 request
    // confirm/reject đồng thời cho cùng phiếu tự serialize thay vì cùng "thắng".
    const rejected = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.warehouseTransfer.updateMany({
        // Rà soát 18/12/2026: kèm kho đích đã đọc (cùng lý do confirm) - kho cũ không từ chối được phiếu vừa đổi nơi nhận.
        where: {
          id: transfer.id,
          status: TransferStatus.PENDING,
          toWarehouseId: transfer.toWarehouseId,
        },
        data: {
          status: TransferStatus.REJECTED,
          rejectionReason,
          rejectedAt: new Date(),
          rejectedById: userId,
        },
      });
      if (count === 0) {
        throw new ConflictException(
          `Phiếu chuyển kho ${id} đã được xử lý bởi 1 yêu cầu khác hoặc vừa đổi nơi nhận trong lúc từ chối - tải lại phiếu`,
        );
      }

      await tx.warehouseTransferReservation.updateMany({
        where: { transferId: transfer.id, status: ReservationStatus.ACTIVE },
        data: { status: ReservationStatus.RELEASED },
      });

      return tx.warehouseTransfer.findUniqueOrThrow({
        where: { id: transfer.id },
        include: TRANSFER_INCLUDE,
      });
    }, TRANSFER_TX_OPTIONS);

    await this.resolveTransferCreated(rejected.id);
    await this.notifyTransferRejected(rejected, rejectionReason);
    // CK12 (rà soát 14/11): phiếu chuyển hàng của LỆNH (đổi xưởng) bị kho nhận từ chối - hàng còn ở kho gửi; nhắc lại "Hàng cần
    // chuyển do đổi xưởng" cho kho gửi như khi kho gửi tự huỷ phiếu (trước đây chỉ báo người lập phiếu).
    if (rejected.productionInvoiceId) {
      await this.workshopMove.notifyMovesNeeded(
        rejected.productionInvoiceId,
        rejected.fromWarehouseId,
      );
    }
    this.publishTransferChanged(rejected.id, 'REJECTED', userId);
    return this.toResponseDto(rejected);
  }

  /**
   * (a) nghiệp vụ 16/11 câu 1: phiếu chuyển hàng của lệnh chưa nhận mà hàng chưa rời kho (hoặc xe quay về) - THỦ KHO KHO GỬI huỷ
   * phiếu. Hàng và giữ chỗ vẫn ở kho gửi, không ghi sổ gì. Lệnh đã sang xưởng khác thì "Hàng cần chuyển do đổi xưởng" hiện lại
   * để lập phiếu mới. Ghi như từ chối (status REJECTED, lý do ghi rõ "Kho gửi huỷ").
   */
  async cancelBySender(
    id: string,
    reason: string,
    warehouseScope: string | null,
    userId: string,
  ): Promise<WarehouseTransferResponseDto> {
    const transfer = await this.findOneOrThrow(id);
    this.assertPendingWorkshopMove(transfer);
    this.assertWarehouseScope(warehouseScope, transfer.fromWarehouse.code, 'huỷ phiếu chuyển từ');
    const rejectionReason = `Kho gửi huỷ phiếu: ${reason.trim()}`;
    const cancelled = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.warehouseTransfer.updateMany({
        where: { id: transfer.id, status: TransferStatus.PENDING },
        data: {
          status: TransferStatus.REJECTED,
          rejectionReason,
          rejectedAt: new Date(),
          rejectedById: userId,
        },
      });
      if (count === 0) {
        throw new ConflictException(
          `Phiếu chuyển kho ${transfer.code} vừa được xử lý ở nơi khác - tải lại trang`,
        );
      }
      await tx.warehouseTransferReservation.updateMany({
        where: { transferId: transfer.id, status: ReservationStatus.ACTIVE },
        data: { status: ReservationStatus.RELEASED },
      });
      return tx.warehouseTransfer.findUniqueOrThrow({
        where: { id: transfer.id },
        include: TRANSFER_INCLUDE,
      });
    }, TRANSFER_TX_OPTIONS);
    await this.resolveTransferCreated(cancelled.id);
    await this.workshopMove.notifyMovesNeeded(
      cancelled.productionInvoiceId!,
      cancelled.fromWarehouseId,
    );
    this.publishTransferChanged(cancelled.id, 'REJECTED', userId);
    return this.toResponseDto(cancelled);
  }

  /**
   * (b) nghiệp vụ 16/11 câu 1: hàng đang trên đường, chở thẳng tới xưởng mới - THỦ KHO KHO GỬI đổi nơi nhận của phiếu sang kho
   * cùng loại của xưởng hiện tại của lệnh. Chỉ khi kho đích không còn thuộc xưởng của lệnh; lệnh về lại đúng xưởng của kho
   * gửi thì phải huỷ phiếu (a). Phần sắt vẫn chờ KHSX "Đã kiểm" phương án cắt như lúc lập phiếu. Khoá dòng lệnh (chung với
   * đổi xưởng) rồi đọc xưởng hiện tại sau khoá.
   */
  async changeDestination(
    id: string,
    warehouseScope: string | null,
    userId: string,
  ): Promise<WarehouseTransferResponseDto> {
    const transfer = await this.findOneOrThrow(id);
    this.assertPendingWorkshopMove(transfer);
    this.assertWarehouseScope(
      warehouseScope,
      transfer.fromWarehouse.code,
      'đổi nơi nhận phiếu chuyển từ',
    );
    const piId = transfer.productionInvoiceId!;
    const updated = await this.prisma.$transaction(async (tx) => {
      const locked = (await lockPisForIssue(tx, [piId])).get(piId.toString());
      const workshopId = locked?.workshopId ?? null;
      if (workshopId == null || transfer.toWarehouse.workshopId === workshopId) {
        throw new BadRequestException(
          `Nơi nhận "${transfer.toWarehouse.name}" vẫn đúng xưởng của lệnh - không cần đổi`,
        );
      }
      const target = transfer.toWarehouse.kind
        ? await new WorkshopWarehouseResolver(tx).kindWarehouseOf(
            transfer.toWarehouse.kind,
            workshopId,
          )
        : null;
      if (!target) {
        throw new BadRequestException(
          `Xưởng hiện tại của lệnh chưa có kho cùng loại với "${transfer.toWarehouse.name}" - báo Admin`,
        );
      }
      if (target.id === transfer.fromWarehouseId) {
        throw new BadRequestException(
          `Lệnh đã về lại xưởng của "${transfer.fromWarehouse.name}" - hàng chưa rời kho / xe quay về thì huỷ phiếu`,
        );
      }
      const hasSteel = await tx.warehouseTransferItem.count({
        where: {
          transferId: transfer.id,
          material: { materialGroup: { systemKey: MATERIAL_GROUP_SYSTEM_KEYS.STEEL_BAR } },
        },
      });
      if (hasSteel > 0 && locked?.cuttingRecheckRequired) {
        throw new ConflictException(CUTTING_RECHECK_MESSAGE);
      }
      const targetRow = await tx.warehouse.findUniqueOrThrow({ where: { id: target.id } });
      const { count } = await tx.warehouseTransfer.updateMany({
        where: {
          id: transfer.id,
          status: TransferStatus.PENDING,
          toWarehouseId: transfer.toWarehouseId,
        },
        data: {
          toWarehouseId: target.id,
          note: [
            transfer.note,
            `Đổi nơi nhận từ ${transfer.toWarehouse.name} sang ${targetRow.name} (lệnh đổi xưởng)`,
          ]
            .filter(Boolean)
            .join(' · '),
        },
      });
      if (count === 0) {
        throw new ConflictException(
          `Phiếu chuyển kho ${transfer.code} vừa được xử lý ở nơi khác - tải lại trang`,
        );
      }
      return tx.warehouseTransfer.findUniqueOrThrow({
        where: { id: transfer.id },
        include: TRANSFER_INCLUDE,
      });
    }, TRANSFER_TX_OPTIONS);
    await this.resolveTransferCreated(updated.id);
    await this.notifyTransferCreated(updated);
    this.publishTransferChanged(updated.id, 'UPDATED', userId);
    return this.toResponseDto(updated);
  }

  /** Cảnh báo lúc đổi xưởng (nghiệp vụ 16/11): phiếu chuyển hàng của lệnh còn chờ nhận. */
  async findPendingWorkshopMoves(productionInvoiceId: string) {
    const rows = await this.prisma.warehouseTransfer.findMany({
      where: {
        productionInvoiceId: parseBigIntId(productionInvoiceId),
        status: TransferStatus.PENDING,
      },
      select: {
        id: true,
        code: true,
        createdAt: true,
        fromWarehouse: { select: { name: true } },
        toWarehouse: { select: { name: true } },
      },
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => ({
      id: r.id.toString(),
      code: r.code,
      createdAt: r.createdAt,
      fromWarehouseName: r.fromWarehouse.name,
      toWarehouseName: r.toWarehouse.name,
    }));
  }

  private assertPendingWorkshopMove(transfer: WarehouseTransferWithRefs): void {
    if (!transfer.productionInvoiceId) {
      throw new BadRequestException(
        `Phiếu ${transfer.code} không phải phiếu chuyển hàng của lệnh đổi xưởng`,
      );
    }
    if (transfer.status !== TransferStatus.PENDING) {
      throw new ConflictException(`Phiếu ${transfer.code} không còn chờ nhận`);
    }
  }

  /** Lập phiếu chuyển hàng của lệnh: tồn thật kho gửi − phiếu chuyển chờ nhận khác (mọi lệnh) phải đủ từng dòng. */
  private async assertWorkshopMoveStockInTx(
    tx: PrismaTx,
    fromWarehouse: Warehouse,
    lines: {
      materialId: string;
      materialName: string;
      stockLengthMm: number;
      spec: string;
      qty: number;
    }[],
  ): Promise<void> {
    const sorted = [...lines].sort((a, b) =>
      `${a.materialId.padStart(20, '0')}:${a.stockLengthMm}:${a.spec}` <
      `${b.materialId.padStart(20, '0')}:${b.stockLengthMm}:${b.spec}`
        ? -1
        : 1,
    );
    const short: string[] = [];
    for (const l of sorted) {
      const materialId = parseBigIntId(l.materialId);
      const rows = await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
        SELECT "qty" FROM "stock_quant"
        WHERE "warehouseId" = ${fromWarehouse.id} AND "materialId" = ${materialId}
          AND "stockLengthMm" = ${l.stockLengthMm} AND "spec" = ${l.spec}
        FOR UPDATE
      `;
      const onHand = rows.reduce((s, r) => s + r.qty.toNumber(), 0);
      const pending = await tx.warehouseTransferItem.aggregate({
        where: {
          materialId,
          stockLengthMm: l.stockLengthMm,
          spec: l.spec,
          transfer: { status: TransferStatus.PENDING, fromWarehouseId: fromWarehouse.id },
        },
        _sum: { quantity: true },
      });
      const free = onHand - (pending._sum.quantity?.toNumber() ?? 0);
      if (free + 1e-9 < l.qty) {
        short.push(
          `${l.materialName}${l.stockLengthMm ? ` (cây ${l.stockLengthMm}mm)` : ''}${l.spec ? ` (${l.spec})` : ''}: cần ${l.qty}, kho còn ${Math.max(0, Math.round(free * 1e4) / 1e4)}`,
        );
      }
    }
    if (short.length > 0) {
      throw new ConflictException(
        `Tồn thật ở "${fromWarehouse.name}" không đủ hàng đang giữ cho lệnh - kiểm tra lại tồn kho trước khi lập phiếu: ${short.join('; ')}`,
      );
    }
  }

  /**
   * Kho gửi còn đủ tồn thật cho số nhận từng dòng (vật tư theo chiều dài + quy cách, mảnh theo mảnh) - khoá FOR UPDATE các dòng
   * stock_quant theo thứ tự cố định rồi mới so. Thiếu thì 409 kèm số còn thật (nghiệp vụ 16/11: không cho nhận thiếu).
   */
  private async assertSourceStockInTx(
    tx: PrismaTx,
    transfer: WarehouseTransferWithRefs,
    received: { items: Map<string, number>; pieceItems: Map<string, number> },
  ): Promise<void> {
    const need = new Map<
      string,
      {
        materialId: bigint | null;
        pieceId: bigint | null;
        stockLengthMm: number;
        spec: string;
        qty: number;
        label: string;
      }
    >();
    const add = (
      key: string,
      row: {
        materialId: bigint | null;
        pieceId: bigint | null;
        stockLengthMm: number;
        spec: string;
        label: string;
      },
      qty: number,
    ) => {
      if (qty <= 0) return;
      const cur = need.get(key);
      if (cur) cur.qty += qty;
      else need.set(key, { ...row, qty });
    };
    for (const item of transfer.items) {
      if (!item.materialId) continue;
      add(
        `m:${String(item.materialId).padStart(20, '0')}:${item.stockLengthMm}:${item.spec}`,
        {
          materialId: item.materialId,
          pieceId: null,
          stockLengthMm: item.stockLengthMm,
          spec: item.spec,
          label: item.materialName ?? `vật tư ${item.materialId}`,
        },
        received.items.get(item.id.toString()) ?? item.quantity.toNumber(),
      );
    }
    for (const p of transfer.pieceItems) {
      add(
        `p:${String(p.pieceId).padStart(20, '0')}`,
        {
          materialId: null,
          pieceId: p.pieceId,
          stockLengthMm: 0,
          spec: '',
          label: p.piece?.name ?? `mảnh ${p.pieceId}`,
        },
        received.pieceItems.get(p.id.toString()) ?? p.quantity,
      );
    }
    for (const key of [...need.keys()].sort()) {
      const n = need.get(key)!;
      const rows = n.materialId
        ? await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
            SELECT "qty" FROM "stock_quant"
            WHERE "warehouseId" = ${transfer.fromWarehouseId} AND "materialId" = ${n.materialId}
              AND "stockLengthMm" = ${n.stockLengthMm} AND "spec" = ${n.spec}
            FOR UPDATE
          `
        : await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
            SELECT "qty" FROM "stock_quant"
            WHERE "warehouseId" = ${transfer.fromWarehouseId} AND "pieceId" = ${n.pieceId}
            FOR UPDATE
          `;
      const onHand = rows.reduce((s, r) => s + r.qty.toNumber(), 0);
      if (onHand + 1e-9 < n.qty) {
        throw new ConflictException(
          `Kho gửi "${transfer.fromWarehouse.name}" chỉ còn ${Math.max(0, Math.round(onHand * 1e4) / 1e4)} ${n.label}${n.stockLengthMm ? ` (cây ${n.stockLengthMm}mm)` : ''}${n.spec ? ` (${n.spec})` : ''}, phiếu ${transfer.code} ghi ${n.qty} - kiểm tra lại tồn kho gửi trước khi nhận, không nhận thiếu được`,
        );
      }
    }
  }

  /**
   * Vân tay chống trùng của phiếu chuyển (quy ước 20/11): loại phiếu + người tạo + 2 kho + SKU (planForm) + các dòng. KHÔNG so
   * ghi chú. Phiếu đã lưu: có dòng mảnh = chuyển mảnh, có lệnh = chuyển hàng của lệnh đổi xưởng, còn lại = chuyển tự do.
   */
  private storedTransferFingerprint(t: WarehouseTransferWithRefs) {
    const kind =
      t.pieceItems.length > 0 ? 'PIECE' : t.productionInvoiceId != null ? 'WORKSHOP_MOVE' : 'FREE';
    return {
      kind,
      createdById: t.createdById,
      fromWarehouseId: t.fromWarehouseId,
      toWarehouseId: t.toWarehouseId,
      planFormId: t.planFormId,
      lines:
        kind === 'PIECE'
          ? t.pieceItems.map((p) => `${p.productionOrderId}|${p.pieceId}|${Number(p.quantity)}`)
          : t.items.map(
              (i) =>
                `${i.materialId}|${i.spec?.trim() ?? ''}|${Number(i.quantity.toNumber().toFixed(4))}`,
            ),
    };
  }

  /** Vân tay lần gửi chuyển kho tự do: gộp dòng cùng (vật tư, quy cách) đúng như lúc ghi, bỏ dòng 0. */
  private freeTransferFingerprint(dto: CreateWarehouseTransferDto, userId: string) {
    const merged = new Map<string, number>();
    for (const it of dto.items) {
      const key = `${parseBigIntId(it.materialId)}|${it.spec?.trim() ?? ''}`;
      merged.set(key, (merged.get(key) ?? 0) + it.quantity);
    }
    return {
      kind: 'FREE',
      createdById: userId,
      fromWarehouseId: parseBigIntId(dto.fromWarehouseId),
      toWarehouseId: parseBigIntId(dto.toWarehouseId),
      planFormId: dto.planFormId ? parseBigIntId(dto.planFormId) : null,
      lines: [...merged]
        .filter(([, q]) => q > 0)
        .map(([key, q]) => `${key}|${Number(q.toFixed(4))}`),
    };
  }

  /** Vân tay lần gửi chuyển mảnh: mỗi dòng (lệnh, mảnh, số) như lúc ghi, bỏ dòng 0. */
  private pieceTransferFingerprint(dto: CreatePieceWarehouseTransferDto, userId: string) {
    return {
      kind: 'PIECE',
      createdById: userId,
      fromWarehouseId: parseBigIntId(dto.fromWarehouseId),
      toWarehouseId: parseBigIntId(dto.toWarehouseId),
      planFormId: dto.planFormId ? parseBigIntId(dto.planFormId) : null,
      lines: dto.pieceItems
        .filter((p) => p.quantity > 0)
        .map(
          (p) => `${parseBigIntId(p.productionOrderId)}|${parseBigIntId(p.pieceId)}|${p.quantity}`,
        ),
    };
  }

  /** Gửi lại cùng khoá: khác vân tay -> 422; giống -> trả đúng phiếu cũ, KHÔNG báo / phát realtime lại. */
  private replayTransfer(
    row: WarehouseTransferWithRefs,
    incoming: ReturnType<WarehouseTransfersService['freeTransferFingerprint']>,
  ): WarehouseTransferResponseDto {
    assertSameIdempotentRequest(this.storedTransferFingerprint(row), incoming);
    return this.toResponseDto(row);
  }

  /** Câu ĐẦU transaction: try-lock khoá chống trùng (đang xử lý -> 409) rồi đọc lại theo khoá. */
  private async replayTransferInTx(
    tx: PrismaTx,
    key: string,
    incoming: ReturnType<WarehouseTransfersService['freeTransferFingerprint']>,
  ): Promise<WarehouseTransferResponseDto | null> {
    await lockIdempotencyKey(tx, 'warehouse_transfers', key);
    const row = await tx.warehouseTransfer.findUnique({
      where: { idempotencyKey: key },
      include: TRANSFER_INCLUDE,
    });
    return row ? this.replayTransfer(row, incoming) : null;
  }

  private async findWarehouseOrThrow(id: bigint): Promise<Warehouse> {
    const warehouse = await this.prisma.warehouse.findUnique({ where: { id } });
    if (!warehouse) {
      throw new NotFoundException(`Không tìm thấy kho ${id}`);
    }
    return warehouse;
  }

  private async findOneOrThrow(id: string): Promise<WarehouseTransferWithRefs> {
    const bigId = parseBigIntId(id);
    const transfer = await this.prisma.warehouseTransfer.findUnique({
      where: { id: bigId },
      include: TRANSFER_INCLUDE,
    });
    if (!transfer) {
      throw new NotFoundException(`Không tìm thấy phiếu chuyển kho ${id}`);
    }
    return transfer;
  }

  /** null = tổng kho (BOSS/ADMIN), thấy mọi kho - không có gì để chặn. */
  private assertWarehouseScope(
    warehouseScope: string | null,
    requiredCode: string,
    actionLabel: string,
  ): void {
    if (warehouseScope && warehouseScope !== requiredCode) {
      throw new ForbiddenException(
        `Bạn bị giới hạn ở kho '${warehouseScope}', không được ${actionLabel} kho '${requiredCode}'`,
      );
    }
  }

  private assertScopeTouchesTransfer(
    warehouseScope: string | null,
    transfer: WarehouseTransferWithRefs,
  ): void {
    if (!warehouseScope) return;
    if (
      warehouseScope !== transfer.fromWarehouse.code &&
      warehouseScope !== transfer.toWarehouse.code
    ) {
      throw new ForbiddenException(
        `Bạn bị giới hạn ở kho '${warehouseScope}', không liên quan tới phiếu chuyển kho này`,
      );
    }
  }

  /**
   * Gọi bên trong transaction, SAU khi đã lockBusinessKey(tx, `warehouse-transfer-code:${year}`)
   * (xem create()) - khoá advisory serialize đúng phần đếm này giữa các request đồng thời, nên
   * nhận `tx` thay vì dùng `this.prisma` (client ngoài transaction sẽ không thấy tác dụng của
   * khoá). Trước 15/09/2026 đếm bằng `this.prisma` NGOÀI transaction, không khoá gì - vẫn đúng dữ
   * liệu nhờ unique constraint trên `code` chặn ghi trùng, nhưng request thua cuộc nhận thẳng lỗi
   * 409 thay vì tự chờ rồi lấy đúng số tiếp theo.
   */
  /** Hàng của lệnh đổi xưởng còn phải chuyển (theo kho của thủ kho; tổng kho thấy hết). */
  async getWorkshopMovePlans(warehouseScope: string | null) {
    return this.workshopMove.getPlans(this.prisma, { fromWarehouseCode: warehouseScope });
  }

  /**
   * Lập phiếu chuyển hàng của lệnh đổi xưởng (10/11/2026): mọi dòng đang giữ cho lệnh ở kho cũ (vật tư + chiều dài cây + quy
   * cách) thuộc 1 phần (sắt / vật tư khác), trừ phần đã nằm trên phiếu chờ nhận, sang kho cùng loại của xưởng mới. Phần sắt
   * chặn khi KHSX chưa kiểm lại phương án cắt; vật tư khác chuyển ngay (nghiệp vụ 10/11).
   */
  async createWorkshopMove(
    productionInvoiceId: string,
    fromWarehouseId: string,
    part: WorkshopMovePart,
    warehouseScope: string | null,
    userId: string,
    idempotencyKey?: string,
  ): Promise<WarehouseTransferResponseDto> {
    if (idempotencyKey) {
      const existing = await this.prisma.warehouseTransfer.findUnique({
        where: { idempotencyKey },
        include: TRANSFER_INCLUDE,
      });
      if (existing) return this.toResponseDto(existing);
    }
    const piId = parseBigIntId(productionInvoiceId);
    const fromWarehouse = await this.findWarehouseOrThrow(parseBigIntId(fromWarehouseId));
    this.assertWarehouseScope(warehouseScope, fromWarehouse.code, 'tạo phiếu chuyển kho từ');

    const transfer = await this.prisma.$transaction(
      async (tx) => {
        await lockBusinessKey(tx, `workshop-move:${piId}:${fromWarehouse.id}`);
        const [plan] = await this.workshopMove.getPlans(tx, {
          productionInvoiceId: piId,
          fromWarehouseCode: fromWarehouse.code,
          part,
        });
        if (!plan) {
          throw new BadRequestException(
            `Lệnh không còn ${part === 'STEEL' ? 'sắt' : 'vật tư'} giữ ở "${fromWarehouse.name}" cần chuyển sang xưởng mới (hoặc đã nằm trên phiếu chờ nhận)`,
          );
        }
        if (plan.recheckPending) throw new ConflictException(CUTTING_RECHECK_MESSAGE);
        // Rà soát 14/11 CK4 (nhóm B 16/11): số chuyển từng dòng = phần còn giữ cho lệnh ở kho gửi, nhưng giữ chỗ không bảo đảm
        // tồn thật (sửa tồn tay, dữ liệu cũ) - kho gửi phải còn đủ tồn thật sau khi trừ mọi phiếu chuyển đang chờ nhận khác.
        await this.assertWorkshopMoveStockInTx(tx, fromWarehouse, plan.lines);
        const code = await this.nextTransferCode(tx, fromWarehouse);
        return tx.warehouseTransfer.create({
          data: {
            code,
            fromWarehouseId: fromWarehouse.id,
            toWarehouseId: parseBigIntId(plan.toWarehouseId),
            productionInvoiceId: piId,
            note: `Chuyển ${part === 'STEEL' ? 'sắt' : 'vật tư'} của lệnh ${plan.lenhCode} (đổi xưởng) sang ${plan.toWarehouseName}`,
            createdById: userId,
            idempotencyKey,
            items: {
              create: plan.lines.map((l) => ({
                materialId: parseBigIntId(l.materialId),
                materialName: l.materialName,
                unit: l.unit,
                quantity: l.qty,
                spec: l.spec,
                stockLengthMm: l.stockLengthMm,
              })),
            },
          },
          include: TRANSFER_INCLUDE,
        });
      },
      { timeout: 20_000 },
    );
    await this.notifyTransferCreated(transfer);
    this.publishTransferChanged(transfer.id, 'CREATED', transfer.createdById);
    return this.toResponseDto(transfer);
  }

  /** Đã chuyển hết hàng của lệnh khỏi kho cũ -> tắt thông báo "cần chuyển hàng". */
  private async resolveWorkshopMoveIfDone(piId: bigint, fromWarehouseId: bigint): Promise<void> {
    try {
      const plans = await this.workshopMove.getPlans(this.prisma, { productionInvoiceId: piId });
      const reservedLeft = await this.prisma.stockReservation.count({
        where: {
          productionInvoiceId: piId,
          warehouseId: fromWarehouseId,
          status: ReservationStatus.ACTIVE,
        },
      });
      if (reservedLeft > 0 && plans.some((p) => p.fromWarehouseId === fromWarehouseId.toString()))
        return;
      await this.notifications.resolve({
        entityType: 'PRODUCTION_INVOICE',
        entityId: `${piId}:${fromWarehouseId}`,
        types: ['WORKSHOP_MOVE_NEEDED'],
      });
    } catch (error) {
      this.logger.error(
        `Không tắt được thông báo chuyển hàng đổi xưởng: ${(error as Error).message}`,
      );
    }
  }

  private async nextTransferCode(tx: PrismaTx, fromWarehouse: Warehouse): Promise<string> {
    // v8 4.8 (09/11/2026): CK-<mã kho giao>-NNN, đếm liên tục theo từng kho giao (không theo năm). Khoá theo mã kho giao rồi
    // mới đếm - 2 phiếu cùng kho giao tạo đồng thời không ra trùng số (sự cố 15/09/2026 với cách đếm cũ ngoài khoá).
    const workshop = fromWarehouse.workshopId
      ? await tx.workshop.findUnique({
          where: { id: fromWarehouse.workshopId },
          select: { code: true },
        })
      : null;
    const prefix = `CK-${transferWarehouseShortCode({ ...fromWarehouse, workshopCode: workshop?.code ?? null })}-`;
    await lockBusinessKey(tx, `warehouse-transfer-code:${prefix}`);
    // K6 16/11: số tiếp theo = số LỚN NHẤT đang có + 1, chỉ tính mã đúng dạng <prefix><chữ số>. Trước đây ĐẾM mọi mã bắt đầu
    // bằng prefix: kho có mã ngắn dạng tiền tố của kho khác (vd mã kho tự do "ABC" và "ABC-X" -> CK-ABC- và CK-ABC-X-) đếm lẫn
    // phiếu của nhau, ra số nhảy cóc hoặc trùng (code @unique -> lỗi tạo phiếu).
    const rows = await tx.warehouseTransfer.findMany({
      where: { code: { startsWith: prefix } },
      select: { code: true },
    });
    let max = 0;
    for (const { code } of rows) {
      const rest = code.slice(prefix.length);
      if (/^\d+$/.test(rest)) max = Math.max(max, Number(rest));
    }
    return `${prefix}${String(max + 1).padStart(3, '0')}`;
  }

  /**
   * Số thực nhận từng dòng (v8 4.7): không gửi dòng nào = nhận đủ. Không được nhận quá số gửi; nhận 0 cả phiếu thì dùng
   * "Từ chối" thay vì xác nhận.
   */
  private resolveReceived(
    transfer: WarehouseTransferWithRefs,
    dto: ConfirmWarehouseTransferDto,
  ): { items: Map<string, number>; pieceItems: Map<string, number> } {
    const items = new Map<string, number>();
    const pieceItems = new Map<string, number>();
    for (const r of dto.items ?? []) {
      const line = transfer.items.find((i) => i.id.toString() === r.id);
      if (!line) throw new BadRequestException(`Dòng ${r.id} không thuộc phiếu ${transfer.code}`);
      // CK10 (rà soát 14/11): dòng sắt theo cỡ cây đếm bằng CÂY - không nhận 9,5 cây.
      if (line.stockLengthMm > 0 && !Number.isInteger(r.receivedQty)) {
        throw new BadRequestException(`${line.materialName}: số cây thực nhận phải là số nguyên`);
      }
      if (r.receivedQty > line.quantity.toNumber()) {
        throw new BadRequestException(
          `${line.materialName}: thực nhận ${r.receivedQty} lớn hơn số gửi ${line.quantity.toNumber()}`,
        );
      }
      items.set(r.id, r.receivedQty);
    }
    for (const r of dto.pieceItems ?? []) {
      const line = transfer.pieceItems.find((i) => i.id.toString() === r.id);
      if (!line) throw new BadRequestException(`Dòng ${r.id} không thuộc phiếu ${transfer.code}`);
      if (!Number.isInteger(r.receivedQty)) {
        throw new BadRequestException(`${line.piece.name}: số mảnh thực nhận phải là số nguyên`);
      }
      if (r.receivedQty > line.quantity) {
        throw new BadRequestException(
          `${line.piece.name}: thực nhận ${r.receivedQty} lớn hơn số gửi ${line.quantity}`,
        );
      }
      pieceItems.set(r.id, r.receivedQty);
    }
    const total =
      transfer.items.reduce(
        (s, i) => s + (items.get(i.id.toString()) ?? i.quantity.toNumber()),
        0,
      ) +
      transfer.pieceItems.reduce((s, i) => s + (pieceItems.get(i.id.toString()) ?? i.quantity), 0);
    if (total <= 0) {
      throw new BadRequestException(
        'Không nhận được dòng nào - bấm "Từ chối" phiếu và ghi lý do thay vì xác nhận',
      );
    }
    return { items, pieceItems };
  }

  private toResponseDto(row: WarehouseTransferWithRefs): WarehouseTransferResponseDto {
    return new WarehouseTransferResponseDto({
      id: row.id.toString(),
      code: row.code,
      fromWarehouseId: row.fromWarehouseId.toString(),
      fromWarehouseCode: row.fromWarehouse.code,
      fromWarehouseName: row.fromWarehouse.name,
      toWarehouseId: row.toWarehouseId.toString(),
      toWarehouseCode: row.toWarehouse.code,
      toWarehouseName: row.toWarehouse.name,
      status: row.status,
      planFormId: row.planFormId?.toString() ?? null,
      rejectionReason: row.rejectionReason,
      note: row.note,
      createdAt: row.createdAt,
      confirmedAt: row.confirmedAt,
      rejectedAt: row.rejectedAt,
      createdById: row.createdById,
      confirmedById: row.confirmedById,
      rejectedById: row.rejectedById,
      createdByName: row.createdBy
        ? `${row.createdBy.firstName} ${row.createdBy.lastName}`.trim()
        : null,
      confirmedByName: row.confirmedBy
        ? `${row.confirmedBy.firstName} ${row.confirmedBy.lastName}`.trim()
        : null,
      rejectedByName: row.rejectedBy
        ? `${row.rejectedBy.firstName} ${row.rejectedBy.lastName}`.trim()
        : null,
      signedSlipUrls: row.signedSlipUrls,
      productionInvoiceId: row.productionInvoiceId?.toString() ?? null,
      lenhCode: row.productionInvoice
        ? lenhDisplayCode(row.productionInvoice, row.productionInvoice.items)
        : null,
      destinationOutdated: this.isDestinationOutdated(row),
    });
  }

  /** Phiếu chuyển hàng của lệnh đang chờ nhận mà kho đích không còn thuộc xưởng hiện tại của lệnh (lệnh đổi xưởng tiếp). */
  private isDestinationOutdated(row: WarehouseTransferWithRefs): boolean {
    if (row.status !== TransferStatus.PENDING || !row.productionInvoice) return false;
    const workshopId = row.productionInvoice.items.find((i) => i.workshopId != null)?.workshopId;
    return workshopId != null && row.toWarehouse.workshopId !== workshopId;
  }

  private toDetailResponseDto(row: WarehouseTransferWithRefs): WarehouseTransferDetailResponseDto {
    return new WarehouseTransferDetailResponseDto({
      ...this.toResponseDto(row),
      items: row.items.map(
        (item) =>
          new WarehouseTransferItemResponseDto({
            id: item.id.toString(),
            materialId: item.materialId?.toString() ?? null,
            materialCode: item.material?.code ?? null,
            materialName: item.materialName,
            // Nệm: quy cách đã chọn khi tạo phiếu thay cho Material.spec.
            materialSpec: item.spec || (item.material?.spec ?? null),
            // Dòng sắt có chiều dài cây (phiếu chuyển hàng đổi xưởng) đếm bằng cây - phiếu lập trước 11/11 còn lưu đơn vị gốc ('Mm').
            unit: item.stockLengthMm > 0 ? 'cây' : item.unit,
            quantity: item.quantity.toNumber(),
            sentQty: item.sentQty?.toNumber() ?? null,
            stockLengthMm: item.stockLengthMm,
            note: item.note,
          }),
      ),
      pieceItems: row.pieceItems.map(
        (item) =>
          new WarehouseTransferPieceItemResponseDto({
            id: item.id.toString(),
            productionOrderId: item.productionOrderId.toString(),
            poNumber: item.productionOrder.poNumber,
            salesOrderCode:
              item.productionOrder.productionInvoiceItem.salesOrder?.orderCode ?? null,
            pieceId: item.pieceId.toString(),
            pieceCode: item.piece.code,
            pieceName: item.piece.name,
            quantity: item.quantity,
            sentQty: item.sentQty,
            lenhCode:
              item.productionOrder.productionInvoiceItem.lsxCode?.trim() ||
              item.productionOrder.productionInvoiceItem.productionInvoice?.code ||
              null,
            sku: item.productionOrder.mfgProduct.factoryCode,
            note: item.note,
          }),
      ),
    });
  }
}
