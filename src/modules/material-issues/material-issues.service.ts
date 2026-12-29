import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  IssueSlipLineKind,
  MaterialIssueStatus,
  MfgRole,
  MfgStage,
  Prisma,
  ProductionOrder,
  StockLedgerRefType,
} from '../../generated/prisma/client';
import { warehouseNameOf } from '../../common/utils/warehouse-label.util';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import {
  DEFAULT_COUNTABLE_UNITS,
  isSteelBarMaterial,
  materialRoundsUp,
} from '../../common/utils/countable-unit.util';
import { fmtVnQty, issueCap, issueCapFromTotal } from '../../common/utils/count-qty.util';
import { draftSlipKey, loadDraftSlipQty } from '../../common/utils/issue-slip-draft.util';
import { Paginated } from '../../common/dto/paginated-response.dto';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import {
  assertItemPiHasActiveFloor,
  assertItemPiHasActiveFloorLocked,
  type FloorGateOptions,
} from '../../common/utils/floor-gate.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { isCancelledOrder } from '../../common/utils/cancelled-order.util';
import { paginate } from '../../common/utils/paginate.util';
import {
  loadSkuPriorityHoldback,
  SiblingOrder,
  skuHoldbackMessage,
} from '../stock/sku-priority.util';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { RealtimeEntity, RealtimeEntityAction } from '../../realtime/realtime.contract';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { WarehouseLike, WorkshopWarehouseResolver } from '../stock/workshop-warehouse.util';
import { CreateMaterialIssueDto } from './dto/create-material-issue.dto';
import { ListMaterialIssuesQueryDto } from './dto/list-material-issues-query.dto';
import { MaterialIssuePlanItemResponseDto } from './dto/material-issue-plan-item-response.dto';
import { MaterialIssueResponseDto } from './dto/material-issue-response.dto';
import { ReceiveMaterialIssueDto } from './dto/receive-material-issue.dto';

/** Rà soát 14/11 XK5: định mức × số lượng tính bằng số thực ra lẻ sát dưới (0,57 × 100 = 56,99999999999999) - làm tròn 4 số lẻ (Decimal(14,4)) trước khi so / hiển thị. */
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4 + 0;

/** Số còn lập phiếu trong kế hoạch: hàng đếm làm tròn lên PHẦN CÒN LẠI (base = trần − đã xuất) TRƯỚC, rồi mới trừ phiếu chờ ký (23/12/2026); số âm (vượt thật) giữ nguyên để không giấu bất thường. */
const planRemaining = (
  required: number,
  issued: number,
  pending: number,
  countable: boolean,
): number =>
  countable && round4(required - issued) > 0
    ? round4(issueCapFromTotal(required, issued, true) - pending)
    : round4(required - issued - pending);

const MATERIAL_ISSUE_INCLUDE = {
  productionOrder: {
    include: {
      productionInvoiceItem: {
        select: {
          salesOrder: { select: { orderCode: true } },
          productionInvoice: { select: { code: true } },
          productionInvoiceId: true,
        },
      },
    },
  },
  material: { include: { warehouse: true } },
} satisfies Prisma.MaterialIssueInclude;

export type MaterialIssueRow = Prisma.MaterialIssueGetPayload<{
  include: typeof MATERIAL_ISSUE_INCLUDE;
}>;

/** Kết quả prepareIssue() - đủ để ghi 1 lần xuất tiêu hao trong transaction của caller (Đợt 6, phiếu xuất XK). */
export interface PreparedMaterialIssue {
  order: ProductionOrder;
  materialBigId: bigint;
  warehouse: { id: bigint; code: string };
  dto: CreateMaterialIssueDto;
  /** Vật tư tính theo đơn vị đếm (22/12/2026): trần xuất = ceil(phần còn lại). Thiếu = false. */
  countable?: boolean;
}

/// Kho vật lý để trừ tồn/ghi ledger KHÔNG còn hardcode 1 code - đọc động từ Material.warehouseId
/// (2026-09-03, mirror CuttingProposalsService.approve(): mỗi vật tư xuất đúng theo kho đã khai
/// trên chính vật tư đó, cho phép nhiều kho vat-tu-tp-* cùng tồn tại thay vì 1 kho vat-tu-tp
/// gốc duy nhất như trước).
/// Kho ảo cố định (protected-warehouse-codes.constant.ts) - cùng điểm đến STEEL_ISSUE dùng ở
/// CuttingProposalsService.approve(), PRODUCTION_WAREHOUSE_CODE ở đó.
const PRODUCTION_WAREHOUSE_CODE = 'PRODUCTION';

/** P3: dòng đã RECEIVED (kho xuất là đã nhận) hoặc bị yêu cầu khác giành trước khi tổ bấm nhận. */
const ALREADY_RECEIVED_MESSAGE =
  'Vật tư hàn / sơn: kho xác nhận phiếu xuất có chữ ký người nhận là đã nhận, không cần xác nhận nữa';

/**
 * Xuất vật tư tiêu hao Hàn/Sơn (M2, thay vat-tu-noi-bo.service.ts mock) - CO₂, dây hàn, bột sơn,
 * dung môi... KHÁC WIP (đoạn/khung): không qua KCS; từ 18/11/2026 kho xuất là đã nhận (ghi RECEIVED ngay lúc xuất). Định mức nằm ở
 * ConsumableBom (theo bomRevision của PO) - "còn xuất được bao nhiêu" = qtyPerUnit ×
 * order.quantity trừ SUM(MaterialIssue.issuedQty đã có), cùng idiom SteelIssuesService/
 * WeavingIssuesService.getIssuePlan().
 *
 * KHÁC steel_issue/weaving_issue: CÓ ghi StockLedger (ref_type=MATERIAL_ISSUE) - vật tư tiêu hao
 * chưa bị trừ tồn ở bước nào trước đó (khác sắt: CuttingProposal.approve() đã trừ tồn lúc duyệt
 * phương án cắt). postEntry() gọi TRONG CÙNG transaction đã khoá FOR UPDATE stock_quant + tạo
 * material_issue (đính chính audit độc lập 28/08, Nghiêm trọng - trước đây gọi NGOÀI transaction,
 * khoá nhả trước khi stock_quant kịp đổi nên 2 lệnh sản xuất khác nhau vẫn race được, xem
 * comment tại lệnh gọi trong create()). idempotencyKey riêng theo id bản ghi vẫn giữ - an toàn khi
 * gọi lại: nếu postEntry() lỡ lỗi giữa chừng (rollback cả transaction), retry create() với cùng
 * Idempotency-Key sẽ tìm lại đúng bản ghi rồi gọi lại postEntry() (tự resolve-or-return theo key
 * riêng của nó, ngoài transaction ở nhánh replay này - an toàn vì không còn quyết định tồn kho mới).
 */
@Injectable()
export class MaterialIssuesService {
  private readonly logger = new Logger(MaterialIssuesService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly stockLedgerService: StockLedgerService,
    private readonly stockReservationsService: StockReservationsService,
    private readonly notifications: NotificationsService,
    private readonly realtime: RealtimeService,
    // Danh sách đơn vị đếm (22/12/2026). @Optional để test cũ dựng service không có vẫn chạy (dùng danh sách mặc định).
    @Optional() private readonly countableUnits?: CountableUnitsService,
  ) {}

  private async countableList(): Promise<readonly string[]> {
    return this.countableUnits ? await this.countableUnits.list() : DEFAULT_COUNTABLE_UNITS;
  }

  /** Phát realtime SAU KHI transaction đã commit (xem RealtimeService). */
  private publishRealtime(
    entity: RealtimeEntity,
    entityId: bigint | string,
    action: RealtimeEntityAction,
    actorId: string | null,
  ): void {
    this.realtime.publishEntityChanged({ entity, entityId, action, actorId });
  }

  private async resolveMaterialIssueToTeam(entityId: bigint): Promise<void> {
    try {
      await this.notifications.resolve({
        entityType: 'MATERIAL_ISSUE',
        entityId: entityId.toString(),
        types: ['MATERIAL_ISSUE_TO_TEAM'],
      });
    } catch (error) {
      this.logger.error(
        `Failed to resolve MATERIAL_ISSUE_TO_TEAM (entity ${entityId}): ${(error as Error).message}`,
      );
    }
  }

  async create(
    productionOrderId: string,
    dto: CreateMaterialIssueDto,
    issuedById: string,
    warehouseScope: string | null,
    idempotencyKey?: string,
  ): Promise<MaterialIssueResponseDto> {
    this.assertConsumableStage(dto.stage);

    if (idempotencyKey) {
      const existing = await this.prisma.materialIssue.findUnique({
        where: { idempotencyKey },
        include: MATERIAL_ISSUE_INCLUDE,
      });
      if (existing) {
        await this.postLedgerEntry(existing, issuedById);
        return this.toResponseDto(existing);
      }
    }

    const prepared = await this.prepareIssue(productionOrderId, dto, warehouseScope);
    const created = await this.prisma.$transaction((tx) =>
      this.createInTx(tx, prepared, issuedById, idempotencyKey),
    );
    await this.afterCreate(created, issuedById);
    return this.toResponseDto(created);
  }

  /**
   * Phần kiểm tra TRƯỚC transaction của 1 lần xuất vật tư tiêu hao - tách riêng (Đợt 6, phiếu xuất XK nhiều dòng) để
   * IssueSlipsService kiểm từng dòng trước rồi ghi mọi dòng trong 1 transaction chung.
   */
  async prepareIssue(
    productionOrderId: string,
    dto: CreateMaterialIssueDto,
    warehouseScope: string | null,
    gate: FloorGateOptions = {},
  ): Promise<PreparedMaterialIssue> {
    this.assertConsumableStage(dto.stage);
    const order = await this.findOrderOrThrow(productionOrderId);
    await assertItemPiHasActiveFloor(
      this.prisma,
      order.productionInvoiceItemId,
      'xuất vật tư',
      gate,
    );
    const materialBigId = parseBigIntId(dto.materialId);
    // Đợt 7 (chia 9 kho): vật tư Hàn của lệnh xưởng Phước An xuất từ kho Hàn Phước An.
    const piItem = await this.prisma.productionInvoiceItem.findUniqueOrThrow({
      where: { id: order.productionInvoiceItemId },
      select: { productionInvoiceId: true },
    });
    const { countable, ...warehouse } = await this.findMaterialWarehouseOrThrow(
      materialBigId,
      piItem.productionInvoiceId,
      await this.countableList(),
    );
    // Gate theo ĐÚNG instance kho vật lý của vật tư này (không chỉ cùng gia đình vat-tu-tp) - Thủ
    // kho của vat-tu-tp-2 không được xuất vật tư đang thật sự nằm ở kho vat-tu-tp gốc và ngược lại.
    await this.assertWarehouseScope(warehouseScope, warehouse.code);
    return { order, materialBigId, warehouse, dto, countable };
  }

  /** Rà soát 18/12/2026: khoá của (lệnh, công đoạn, vật tư) - cùng khoá createInTx() để lập phiếu và xác nhận phiếu đi tuần tự. */
  slipQuotaKey(p: PreparedMaterialIssue): string {
    return `material-issue:${p.order.id}:${p.dto.stage}:${p.materialBigId}`;
  }

  /** Rà soát 18/12/2026: số còn xuất theo định mức lúc LẬP phiếu XK = định mức - đã xuất (cùng cách tính createInTx()). */
  async remainingQuotaInTx(tx: PrismaTx, p: PreparedMaterialIssue): Promise<number> {
    const plannedQty = await this.resolvePlannedQty(
      tx,
      p.order.bomRevisionId,
      p.dto.stage,
      p.materialBigId,
      p.order.quantity,
    );
    const issuedSoFar = await this.sumIssued(tx, p.order.id, p.dto.stage, p.materialBigId);
    // Hàng đếm (22/12/2026): xuất tới ceil(phần còn lại); trần này dùng cho cả lập phiếu XK (assertSlipQuotasInTx).
    return issueCapFromTotal(plannedQty, issuedSoFar, p.countable ?? false);
  }

  /** Phần ghi TRONG transaction (caller mở transaction) - không gửi thông báo, xem afterCreate(). */
  async createInTx(
    tx: PrismaTx,
    p: PreparedMaterialIssue,
    issuedById: string,
    idempotencyKey?: string,
    gate: FloorGateOptions = {},
  ): Promise<MaterialIssueRow> {
    const { order, materialBigId, warehouse, dto } = p;
    // Khoá advisory theo (H2 fix) - resolvePlannedQty/sumIssued/create trước đây đọc-rồi-ghi
    // không transaction/lock: 2 request gần đồng thời cùng thấy 1 `remaining` rồi cùng xuất, tổng
    // ghi sổ vượt định mức. Không có dòng có sẵn để SELECT ... FOR UPDATE (lần xuất đầu tiên cho
    // 1 khoá (order, stage, material) chưa từng có dòng MaterialIssue nào) nên dùng
    // pg_advisory_xact_lock qua lockBusinessKey() - xem comment ở đó.
    {
      await lockBusinessKey(tx, `material-issue:${order.id}:${dto.stage}:${materialBigId}`);
      await assertItemPiHasActiveFloorLocked(
        tx,
        order.productionInvoiceItemId,
        'xuất vật tư',
        gate,
      );

      const plannedQty = await this.resolvePlannedQty(
        tx,
        order.bomRevisionId,
        dto.stage,
        materialBigId,
        order.quantity,
      );
      const issuedSoFar = await this.sumIssued(tx, order.id, dto.stage, materialBigId);
      const remaining = round4(plannedQty - issuedSoFar);
      const countable = p.countable ?? false;
      const cap = issueCapFromTotal(plannedQty, issuedSoFar, countable);
      if (dto.issuedQty > cap) {
        throw new BadRequestException(
          `Số lượng xuất (${fmtVnQty(dto.issuedQty)}) vượt quá số lượng còn có thể xuất cho vật tư ${dto.materialId} ` +
            `công đoạn ${dto.stage} (định mức ${fmtVnQty(plannedQty)}, đã xuất ${fmtVnQty(issuedSoFar)}, còn ${fmtVnQty(cap)}` +
            (countable && cap !== remaining && cap > 0
              ? ` (phần còn lại theo định mức ${fmtVnQty(remaining)}, được xuất làm tròn lên)`
              : '') +
            ')',
        );
      }

      // Vấn đề #1 audit 26/08 (Nghiêm trọng) - trước đây CHỈ check định mức BOM (plannedQty) ở
      // trên, không hề đối chiếu tồn kho vật lý - postEntry() bên dưới ghi ledger vô điều kiện
      // (dùng chung cho nhiều luồng CỐ Ý cho âm, vd kho ảo SUPPLIER, nên không sửa ở đó được).
      // FOR UPDATE khoá đúng dòng stock_quant, chặn cả race giữa 2 lệnh sản xuất KHÁC NHAU cùng
      // xuất 1 vật tư (advisory lock ở trên chỉ khoá theo order+stage+material, không chặn được ca
      // này) - cùng idiom SteelIssuesService.consumeReservationAndDeduct(). Dùng getAvailableQty()
      // (không tự trừ tay) để không giành tồn với chuyển kho nội bộ đang giữ chỗ vật tư này.
      // K1 (danh sách lỗi 16/11): ghi sổ luồng này luôn vào ô độ dài 0 / quy cách rỗng (postEntry mặc định), getAvailableQty
      // cũng tính ô đó - chỉ đọc đúng ô này. Trước đây không lọc, vật tư có nhiều ô thì lấy 1 dòng bất kỳ.
      const [stockRow] = await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
        SELECT "qty" FROM "stock_quant"
        WHERE "warehouseId" = ${warehouse.id} AND "materialId" = ${materialBigId}
          AND "stockLengthMm" = 0 AND "spec" = ''
        FOR UPDATE
      `;
      const onHand = stockRow?.qty.toNumber() ?? 0;
      // Chỉ trừ giữ chỗ của PI KHÁC (2026-10-27) - phần hàng đã giữ/mua cho CHÍNH PI này (kể cả
      // dòng PRODUCTION_INVOICE do creditPool() tạo khi hàng về) không được chặn xuất của nó,
      // nhưng phải chặn PI khác lấy mất. Xem doc comment getAvailableQty().
      const piItem = await tx.productionInvoiceItem.findUniqueOrThrow({
        where: { id: order.productionInvoiceItemId },
        select: { productionInvoiceId: true },
      });
      const availableQty = await this.stockReservationsService.getAvailableQty(
        tx,
        warehouse.id,
        materialBigId,
        onHand,
        undefined,
        piItem.productionInvoiceId!,
      );
      // Hàng đếm: khả dụng lẻ vì giữ chỗ lệnh khác lẻ -> so ceil(khả dụng) VÀ tồn thật (22/12/2026).
      const availableCap = countable
        ? Math.min(issueCap(availableQty, true), onHand)
        : availableQty;
      if (dto.issuedQty > availableCap) {
        throw new ConflictException(
          `Tồn kho khả dụng (${fmtVnQty(availableQty)}) không đủ xuất ${fmtVnQty(dto.issuedQty)} cho vật tư ${dto.materialId} - kiểm tra lại tồn kho thực tế trước khi xuất`,
        );
      }
      // YC11: chừa phần SKU cần sớm hơn trong cùng lệnh gộp còn cần (mọi công đoạn) - xem sku-priority.util.ts.
      const holdback = await loadSkuPriorityHoldback(tx, {
        orderId: order.id,
        productionInvoiceItemId: order.productionInvoiceItemId,
        productionInvoiceId: piItem.productionInvoiceId!,
        materialId: materialBigId,
        remainingOf: (sib) => this.remainingForSibling(tx, sib, materialBigId),
      });
      if (holdback.qty > 0 && dto.issuedQty > availableQty - holdback.qty) {
        throw new ConflictException(
          skuHoldbackMessage(
            holdback,
            availableQty,
            dto.issuedQty,
            holdback.materialCode ?? dto.materialId,
          ),
        );
      }

      // P3 (18/11/2026): kho xuất có chữ ký người nhận thì vật tư coi là đã nhận ngay - ghi RECEIVED, số nhận = số xuất, lúc nhận =
      // lúc xuất (cùng 1 Date), không có người nhận riêng (receivedById trống).
      const issuedAt = new Date();
      const issue = await tx.materialIssue.create({
        data: {
          stage: dto.stage,
          productionOrderId: order.id,
          materialId: materialBigId,
          issuedQty: dto.issuedQty,
          issuedById,
          issuedAt,
          status: MaterialIssueStatus.RECEIVED,
          receivedQty: dto.issuedQty,
          receivedAt: issuedAt,
          idempotencyKey,
        },
        include: MATERIAL_ISSUE_INCLUDE,
      });
      // ĐÍNH CHÍNH audit độc lập 28/08 (Nghiêm trọng): bút toán PHẢI nằm TRONG CÙNG transaction đã
      // khoá FOR UPDATE stock_quant ở trên, không phải gọi ngoài sau khi transaction đã commit -
      // trước đây khoá FOR UPDATE nhả ngay khi transaction này kết thúc, TRƯỚC KHI stock_quant kịp
      // đổi (chỉ đổi khi StockLedger insert xong, xem StockLedgerService trigger), nên 2 lệnh sản
      // xuất KHÁC NHAU chạy gần đồng thời vẫn có thể cùng đọc thấy tồn cũ (đã pass check ở trên)
      // rồi cả 2 cùng ghi ledger sau khi khoá đã nhả từ lâu -> tồn âm. Comment cũ biện minh "cùng
      // idiom WarehouseTransfersService.confirm()" đã lỗi thời - chính idiom đó đã được sửa để gọi
      // postEntry() TRONG tx từ lâu, chỉ MaterialIssuesService/PackagingIssuesService chưa đồng bộ.
      await this.postLedgerEntry(issue, issuedById, tx);

      // Best-effort: "trả nợ" giữ chỗ mà ConsumableMaterialPurchaseService đã tạo lúc tính đề xuất
      // mua (2026-09-23, xem doc comment StockReservationsService.drainPoolBestEffort() tại sao
      // KHÔNG chặn cứng như SteelIssuesService - trigger tạo giữ chỗ đó là best-effort, PI có thể
      // chưa từng có gì để rút). Không ảnh hưởng gate/ledger phía trên (đã ghi xong). Dùng lại
      // idiom findUniqueOrThrow() của assertItemPiHasActiveFloor()/assertItemPiHasActiveFloorLocked
      // (floor-gate.util.ts) - order chắc chắn còn productionInvoiceItem hợp lệ (đã qua 2 gate đó).
      await this.stockReservationsService.drainPoolBestEffort(tx, {
        productionInvoiceId: piItem.productionInvoiceId!,
        materialId: materialBigId,
        qty: dto.issuedQty,
        warehouseId: warehouse.id,
      });

      return issue;
    }
  }

  /** Sau khi transaction đã commit: realtime (best-effort). Không còn tin cho tổ Hàn / Sơn - kho xuất là đã nhận. */
  afterCreate(created: MaterialIssueRow, issuedById: string): Promise<void> {
    this.publishRealtime('MATERIAL_ISSUE', created.id, 'CREATED', issuedById);
    return Promise.resolve();
  }

  async receive(
    id: string,
    dto: ReceiveMaterialIssueDto,
    receivedById: string,
    callerMfgRole: string | null,
  ): Promise<MaterialIssueResponseDto> {
    const issue = await this.findOneOrThrow(id);
    if (issue.status !== MaterialIssueStatus.ISSUED) {
      throw new ConflictException(ALREADY_RECEIVED_MESSAGE);
    }
    this.assertMfgRoleMatchesStage(callerMfgRole, issue.stage);
    await assertItemPiHasActiveFloor(
      this.prisma,
      issue.productionOrder.productionInvoiceItemId,
      'xác nhận nhận vật tư',
      { skuGate: false }, // ký nhận phiếu ĐÃ xuất trước khi dừng - không chặn theo SKU (18/12/2026)
    );

    const issuedQty = issue.issuedQty.toNumber();
    const receivedQty = dto.receivedQty ?? issuedQty;
    if (receivedQty > issuedQty) {
      throw new BadRequestException(
        `Số lượng nhận (${receivedQty}) vượt quá số lượng đã xuất (${issuedQty}) của đợt ${id}`,
      );
    }

    // updateMany guard theo (id, status:ISSUED) - cùng idiom WarehouseTransfersService.confirm() -
    // 2 lượt xác nhận nhận gần như đồng thời (double-click, mạng chập chờn tự gửi lại) tự serialize
    // qua khoá hàng của UPDATE trong Postgres: request thua chỉ thấy count=0, không còn ghi đè âm
    // thầm receivedQty/receivedAt/receivedById của lượt đã "thắng" (Trung bình, audit 09/09/2026).
    // XK8 (rà soát 14/11): update (không phải updateMany) có điều kiện trạng thái - vẫn chặn 2 lượt cùng lúc, và extension
    // audit-log ghi được ai nhận / nhận bao nhiêu (updateMany không được ghi nhật ký).
    try {
      await this.prisma.materialIssue.update({
        where: { id: issue.id, status: MaterialIssueStatus.ISSUED },
        data: {
          status: MaterialIssueStatus.RECEIVED,
          receivedQty,
          receivedAt: new Date(),
          receivedById,
        },
      });
    } catch (e) {
      // Không còn dòng đúng trạng thái (P2025) = 1 yêu cầu khác vừa xử lý.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') {
        throw new ConflictException(ALREADY_RECEIVED_MESSAGE);
      }
      throw e;
    }

    const updated = await this.prisma.materialIssue.findUniqueOrThrow({
      where: { id: issue.id },
      include: MATERIAL_ISSUE_INCLUDE,
    });
    await this.resolveMaterialIssueToTeam(updated.id);
    this.publishRealtime('MATERIAL_ISSUE', updated.id, 'RECEIVED', receivedById);
    return this.toResponseDto(updated);
  }

  /** "Cần xuất bao nhiêu" theo (material, stage) - query trực tiếp, không có bảng cache riêng. */
  async getIssuePlan(
    productionOrderId: string,
    warehouseScope: string | null = null,
  ): Promise<MaterialIssuePlanItemResponseDto[]> {
    const order = await this.findOrderOrThrow(productionOrderId);
    // Huỷ lệnh theo SKU (23/11/2026): SKU đã huỷ không còn gì để xuất (ghi đã bị chặn).
    if (isCancelledOrder(order)) return [];

    const [consumableBoms, issues] = await Promise.all([
      this.prisma.consumableBom.findMany({
        where: {
          bomRevisionId: order.bomRevisionId,
          stage: { in: [MfgStage.HAN, MfgStage.SON] },
        },
        include: { material: { include: { warehouse: true } } },
      }),
      this.prisma.materialIssue.findMany({
        where: { productionOrderId: order.id },
        select: { stage: true, materialId: true, issuedQty: true },
      }),
    ]);

    const drafts = await loadDraftSlipQty(this.prisma, IssueSlipLineKind.CONSUMABLE, [order.id]);
    const issuedByKey = new Map<string, number>();
    for (const i of issues) {
      const key = `${i.stage}:${i.materialId}`;
      issuedByKey.set(key, (issuedByKey.get(key) ?? 0) + i.issuedQty.toNumber());
    }

    const countableList = await this.countableList();
    const visible = await this.issuableByScope(
      // Vật tư xuất dùng chung (28/12/2026) đi dòng "Dùng chung", không xuất theo lệnh.
      consumableBoms.filter((cb) => !cb.material.sharedIssue),
      order.productionInvoiceItemId,
      warehouseScope,
    );
    return visible.map((cb) => {
      const key = `${cb.stage}:${cb.materialId}`;
      const countable = materialRoundsUp(
        {
          unit: cb.material.unit,
          purchaseRoundUp: cb.material.purchaseRoundUp,
          isSteelBar: false,
        },
        countableList,
      );
      const requiredQty = round4(cb.qtyPerUnit.toNumber() * order.quantity);
      const issuedQty = round4(issuedByKey.get(key) ?? 0);
      const pendingSlipQty = round4(
        drafts.get(draftSlipKey(order.id, cb.materialId, cb.stage)) ?? 0,
      );
      return new MaterialIssuePlanItemResponseDto({
        stage: cb.stage,
        materialId: cb.materialId.toString(),
        materialCode: cb.material.code,
        materialName: cb.material.name,
        unit: cb.material.unit,
        requiredQty,
        issuedQty,
        // Rà soát 18/12/2026: trừ cả phần đang trên phiếu chờ ký. Hàng đếm: ceil (22/12/2026).
        remainingToIssue: planRemaining(requiredQty, issuedQty, pendingSlipQty, countable),
        pendingSlipQty,
        countable,
      });
    });
  }

  /**
   * T3-05 (26/12/2026): thủ kho bị gắn 1 kho chỉ thấy vật tư kho đó xuất được - cùng điều kiện lúc bấm xuất (kho thật theo xưởng
   * của lệnh trùng đúng kho được gắn). null = Admin / người không gắn kho, thấy hết.
   */
  private async issuableByScope<T extends { material: { warehouse: WarehouseLike | null } }>(
    rows: T[],
    productionInvoiceItemId: bigint,
    warehouseScope: string | null,
  ): Promise<T[]> {
    if (!warehouseScope || rows.length === 0) return rows;
    const { productionInvoiceId } = await this.prisma.productionInvoiceItem.findUniqueOrThrow({
      where: { id: productionInvoiceItemId },
      select: { productionInvoiceId: true },
    });
    const resolver = new WorkshopWarehouseResolver(this.prisma);
    const visible: T[] = [];
    for (const row of rows) {
      const base = row.material.warehouse;
      if (!base) continue;
      // Xưởng chưa có kho cùng loại thì bấm xuất cũng bị chặn -> không liệt kê.
      const real = await resolver.resolveIssueForPi(base, productionInvoiceId).catch(() => null);
      if (real?.code === warehouseScope) visible.push(row);
    }
    return visible;
  }

  /** Flat, KHÔNG cần productionOrderId - xem ListMaterialIssuesQueryDto tại sao endpoint này tồn
   *  tại riêng (permission tổ Hàn/Sơn không đủ để tự resolve productionOrderId). */
  async findAll(query: ListMaterialIssuesQueryDto): Promise<Paginated<MaterialIssueResponseDto>> {
    const where: Prisma.MaterialIssueWhereInput = {
      ...(query.stage ? { stage: query.stage } : {}),
      ...(query.status ? { status: query.status } : {}),
    };
    const result = await paginate(
      {
        findMany: (args) =>
          this.prisma.materialIssue.findMany({ ...args, include: MATERIAL_ISSUE_INCLUDE }),
        count: (args) => this.prisma.materialIssue.count(args),
      },
      query,
      where,
      { issuedAt: 'desc' as const },
    );
    return { data: result.data.map((r) => this.toResponseDto(r)), meta: result.meta };
  }

  async findAllForOrder(
    productionOrderId: string,
    query: PaginationQueryDto,
  ): Promise<Paginated<MaterialIssueResponseDto>> {
    const bigId = parseBigIntId(productionOrderId);
    const result = await paginate(
      {
        findMany: (args) =>
          this.prisma.materialIssue.findMany({ ...args, include: MATERIAL_ISSUE_INCLUDE }),
        count: (args) => this.prisma.materialIssue.count(args),
      },
      query,
      { productionOrderId: bigId },
      { issuedAt: 'desc' as const },
    );
    return { data: result.data.map((r) => this.toResponseDto(r)), meta: result.meta };
  }

  async findOne(id: string): Promise<MaterialIssueResponseDto> {
    return this.toResponseDto(await this.findOneOrThrow(id));
  }

  private async postLedgerEntry(
    issue: MaterialIssueRow,
    createdById: string,
    tx?: PrismaTx,
  ): Promise<void> {
    const db = tx ?? this.prisma;
    // fromWarehouseId đọc thẳng từ Material.warehouseId (đã include ở MATERIAL_ISSUE_INCLUDE) -
    // không còn tra theo literal code, mirror CuttingProposalsService.approve(). Chỉ chưa từng null
    // được ở đây vì create() đã chặn qua findMaterialWarehouseOrThrow() trước khi tạo bản ghi.
    if (!issue.material.warehouseId) {
      throw new BadRequestException(
        `Vật tư ${issue.material.code} chưa được cấu hình Kho - vào Admin > Vật tư để gán Kho trước khi ghi sổ`,
      );
    }
    const toWarehouse = await db.warehouse.findUniqueOrThrow({
      where: { code: PRODUCTION_WAREHOUSE_CODE },
    });
    // Đợt 7: trừ ở kho thật theo xưởng của lệnh, cùng kho prepareIssue() đã kiểm tồn.
    const fromWarehouse = await new WorkshopWarehouseResolver(db).resolveIssueForPi(
      issue.material.warehouse ?? { id: issue.material.warehouseId, code: '' },
      issue.productionOrder.productionInvoiceItem.productionInvoiceId,
    );
    await this.stockLedgerService.postEntry(
      {
        fromWarehouseId: fromWarehouse.id,
        toWarehouseId: toWarehouse.id,
        materialId: issue.materialId,
        qty: issue.issuedQty.toNumber(),
        refType: StockLedgerRefType.MATERIAL_ISSUE,
        refId: issue.id.toString(),
        createdById,
        idempotencyKey: `material-issue:${issue.id}`,
      },
      tx,
    );
  }

  /** null = tổng kho (BOSS/ADMIN) - không có gì để chặn, cùng idiom SteelIssuesService/
   *  WeavingIssuesService.assertWarehouseScope(). Khác null: phải khớp ĐÚNG kho vật lý cụ thể mà
   *  vật tư này đang nằm (expectedWarehouseCode, đọc từ Material.warehouseId) - không chỉ cùng gia
   *  đình vat-tu-tp, để Thủ kho của kho phụ không xuất nhầm vật tư đang thật sự ở kho khác. */
  private async assertWarehouseScope(
    warehouseScope: string | null,
    expectedWarehouseCode: string,
  ): Promise<void> {
    if (warehouseScope && warehouseScope !== expectedWarehouseCode) {
      throw new ForbiddenException(
        `Bạn bị giới hạn ở kho '${await warehouseNameOf(this.prisma, warehouseScope)}', không được xuất vật tư tiêu hao từ kho '${await warehouseNameOf(this.prisma, expectedWarehouseCode)}'`,
      );
    }
  }

  /** null = quản lý/tổng (PRODUCTION_MANAGER/BOSS/ADMIN) - không có gì để chặn, cùng idiom
   *  assertWarehouseScope() ở trên. Khác null: đúng tổ Hàn/Sơn mới xác nhận được đợt của công
   *  đoạn mình, HAN không xác nhận hộ SON và ngược lại. */
  private assertMfgRoleMatchesStage(mfgRole: string | null, stage: MfgStage): void {
    if (!mfgRole) return;
    const expected = stage === MfgStage.HAN ? MfgRole.HAN : MfgRole.SON;
    if (mfgRole !== expected) {
      throw new ForbiddenException(
        `Bạn có vai trò xưởng '${mfgRole}', không được xác nhận nhận vật tư của công đoạn ${stage}`,
      );
    }
  }

  private assertConsumableStage(stage: MfgStage): void {
    if (stage !== MfgStage.HAN && stage !== MfgStage.SON) {
      throw new BadRequestException(
        `Xuất vật tư tiêu hao chỉ áp dụng cho công đoạn HAN hoặc SON, nhận được '${stage}'`,
      );
    }
  }

  private async resolvePlannedQty(
    tx: PrismaTx,
    bomRevisionId: bigint,
    stage: MfgStage,
    materialId: bigint,
    orderQuantity: number,
  ): Promise<number> {
    const bom = await tx.consumableBom.findUnique({
      where: { bomRevisionId_stage_materialId: { bomRevisionId, stage, materialId } },
    });
    if (!bom) {
      throw new NotFoundException(
        `Vật tư ${materialId} không thuộc định mức tiêu hao (ConsumableBom) công đoạn ${stage} của lệnh sản xuất này`,
      );
    }
    return round4(bom.qtyPerUnit.toNumber() * orderQuantity);
  }

  /** Phần SKU khác trong cùng PI còn cần vật tư này - định mức tiêu hao mọi công đoạn − đã xuất mọi công đoạn (YC11). */
  private async remainingForSibling(
    tx: PrismaTx,
    sib: SiblingOrder,
    materialId: bigint,
  ): Promise<number> {
    const [boms, issued] = await Promise.all([
      tx.consumableBom.findMany({
        where: { bomRevisionId: sib.bomRevisionId, materialId },
        select: { qtyPerUnit: true },
      }),
      tx.materialIssue.aggregate({
        where: { productionOrderId: sib.id, materialId },
        _sum: { issuedQty: true },
      }),
    ]);
    const planned = boms.reduce((s, b) => s + b.qtyPerUnit.toNumber(), 0) * sib.quantity;
    return planned - (issued._sum.issuedQty?.toNumber() ?? 0);
  }

  private async sumIssued(
    tx: PrismaTx,
    productionOrderId: bigint,
    stage: MfgStage,
    materialId: bigint,
  ): Promise<number> {
    const result = await tx.materialIssue.aggregate({
      where: { productionOrderId, stage, materialId },
      _sum: { issuedQty: true },
    });
    return round4(result._sum.issuedQty?.toNumber() ?? 0);
  }

  private async findOrderOrThrow(id: string): Promise<ProductionOrder> {
    const bigId = parseBigIntId(id);
    const order = await this.prisma.productionOrder.findUnique({ where: { id: bigId } });
    if (!order) {
      throw new NotFoundException(`Không tìm thấy lệnh xưởng ${id}`);
    }
    return order;
  }

  /** Kho vật lý CỤ THỂ của vật tư này, đọc từ Material.warehouseId (mirror
   *  CuttingProposalsService.approve()) - 400 rõ ràng nếu Admin chưa cấu hình Kho cho vật tư đó,
   *  thay vì âm thầm rơi vào 1 kho mặc định sai. */
  private async findMaterialWarehouseOrThrow(
    id: bigint,
    productionInvoiceId: bigint | null,
    countableList: readonly string[],
  ): Promise<{ id: bigint; code: string; countable: boolean }> {
    const material = await this.prisma.material.findUnique({
      where: { id },
      select: {
        code: true,
        unit: true,
        purchaseRoundUp: true,
        steelSubGroup: true,
        materialGroup: { select: { systemKey: true } },
        warehouseId: true,
        warehouse: { select: { id: true, code: true, kind: true, workshopId: true } },
      },
    });
    if (!material) {
      throw new NotFoundException(`Không tìm thấy vật tư ${id}`);
    }
    if (!material.warehouseId || !material.warehouse) {
      throw new BadRequestException(
        `Vật tư ${material.code} chưa được cấu hình Kho - vào Admin > Vật tư để gán Kho trước khi xuất`,
      );
    }
    const real = await new WorkshopWarehouseResolver(this.prisma).resolveIssueForPi(
      material.warehouse,
      productionInvoiceId,
    );
    const countable = materialRoundsUp(
      {
        unit: material.unit,
        purchaseRoundUp: material.purchaseRoundUp,
        isSteelBar: isSteelBarMaterial({
          groupSystemKey: material.materialGroup?.systemKey,
          steelSubGroup: material.steelSubGroup,
        }),
      },
      countableList,
    );
    return { id: real.id, code: real.code, countable };
  }

  private async findOneOrThrow(id: string): Promise<MaterialIssueRow> {
    const bigId = parseBigIntId(id);
    const issue = await this.prisma.materialIssue.findUnique({
      where: { id: bigId },
      include: MATERIAL_ISSUE_INCLUDE,
    });
    if (!issue) {
      throw new NotFoundException(`Không tìm thấy phiếu xuất vật tư ${id}`);
    }
    return issue;
  }

  private toResponseDto(issue: MaterialIssueRow): MaterialIssueResponseDto {
    return new MaterialIssueResponseDto({
      id: issue.id.toString(),
      productionOrderId: issue.productionOrderId.toString(),
      poNumber: issue.productionOrder.poNumber,
      salesOrderCode: issue.productionOrder.productionInvoiceItem.salesOrder?.orderCode ?? null,
      stage: issue.stage,
      materialId: issue.materialId.toString(),
      materialCode: issue.material.code,
      materialName: issue.material.name,
      issuedQty: issue.issuedQty.toNumber(),
      status: issue.status,
      issuedAt: issue.issuedAt,
      issuedById: issue.issuedById,
      receivedQty: issue.receivedQty?.toNumber() ?? null,
      receivedAt: issue.receivedAt,
      receivedById: issue.receivedById,
    });
  }
}
