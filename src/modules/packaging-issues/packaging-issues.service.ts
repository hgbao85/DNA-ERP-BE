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
  AccessoryItemKind,
  IssueSlipLineKind,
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
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import {
  assertItemPiHasActiveFloor,
  assertItemPiHasActiveFloorLocked,
  type FloorGateOptions,
} from '../../common/utils/floor-gate.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { NOT_CANCELLED_ORDER } from '../../common/utils/cancelled-order.util';
import { warehouseFamilyOf } from '../../common/utils/warehouse-family.util';
import {
  loadSkuPriorityHoldback,
  SiblingOrder,
  skuHoldbackMessage,
} from '../stock/sku-priority.util';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { loadBomOptionExclusions, type BomChoice } from '../bom-revisions/bom-option.util';
import { NotificationsService } from '../notifications/notifications.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { RealtimeEntity, RealtimeEntityAction } from '../../realtime/realtime.contract';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { CreatePackagingIssueDto } from './dto/create-packaging-issue.dto';
import { PackagingIssuePlanItemResponseDto } from './dto/packaging-issue-plan-item-response.dto';
import { PackagingIssueResponseDto } from './dto/packaging-issue-response.dto';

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

const PACKAGING_ISSUE_INCLUDE = {
  productionOrder: {
    include: {
      productionInvoiceItem: {
        select: {
          salesOrder: { select: { orderCode: true } },
          warehouseCode: true,
          productionInvoiceId: true,
          productionInvoice: { select: { code: true } },
        },
      },
    },
  },
  material: true,
} satisfies Prisma.PackagingIssueInclude;

export type PackagingIssueRow = Prisma.PackagingIssueGetPayload<{
  include: typeof PACKAGING_ISSUE_INCLUDE;
}>;

/// Kho vật lý nguồn KHÔNG còn hardcode 1 code (2026-09-03) - đọc động từ Material.warehouseId,
/// mirror CuttingProposalsService.approve()/MaterialIssuesService, cho phép nhiều kho vat-tu-tp-*
/// cùng tồn tại thay vì 1 kho gốc duy nhất.
/// Kho vật lý đích MẶC ĐỊNH - khác PRODUCTION_WAREHOUSE_CODE (kho ảo) ở material-issues/
/// steel-issues: vật tư đóng gói đi thẳng tới kho thành phẩm thật, không qua kho ảo PRODUCTION.
/// Chỉ dùng khi PI item CHƯA có warehouseCode (chưa qua sendItemToBoss) - đích thật ưu tiên đọc
/// từ ProductionInvoiceItem.warehouseCode (kho QLSX chọn lúc duyệt, có thể là 1 kho thành phẩm
/// PHỤ dạng 'thanh-pham-{n}') - trước đây hard-code literal này bất kể QLSX chọn kho nào, khiến
/// hàng luôn "về" kho thành phẩm gốc dù QLSX đã chọn kho phụ khi gửi Sếp duyệt.
const PACKAGING_DEST_WAREHOUSE_CODE = 'thanh-pham';
/** K6 16/11: kho nguồn đã là chính kho thành phẩm của lệnh -> xuất = dùng hết, ghi sang kho ảo Sản xuất (như xuất tiêu hao). */
const PRODUCTION_WAREHOUSE_CODE = 'PRODUCTION';

/**
 * K6 16/11 - mã kho thật đang giữ vật tư đóng gói của 1 lệnh. Vật tư khai ở họ kho thành phẩm được MUA VỀ đúng kho thành phẩm
 * QLSX chọn cho lệnh (ConsumableMaterialPurchaseService ghi receiveWarehouseCode, giữ chỗ cũng ở đó), nên xuất cũng phải lấy từ
 * kho đó. Trước đây luôn lấy Material.warehouseId: lệnh ở "Kho thành phẩm 2" đọc tồn sai kho (thủ kho kho 2 còn bị chặn quyền),
 * lệnh ở kho thành phẩm gốc thì nguồn = đích -> lỗi "from == to" (đã gặp 07-08/10). Vật tư khai ở kho khác giữ nguyên.
 */
export function packagingSourceWarehouseCode(
  materialWarehouseCode: string,
  piWarehouseCode: string | null | undefined,
): string {
  return piWarehouseCode && warehouseFamilyOf(materialWarehouseCode) === 'thanh-pham'
    ? piWarehouseCode
    : materialWarehouseCode;
}

/**
 * Xuất vật tư đóng gói (2026-08-19, thay MOCK ở WarehouseXuatPage.tsx scope 'vat-tu-tp') - tem
 * nhãn, màng PE, túi zip... từ kho vat-tu-tp sang kho thanh-pham theo PO. Định mức nằm ở
 * BomAccessoryItem (kind=PACKAGING, theo bomRevisionId của PO) - "còn xuất được bao nhiêu" =
 * qtyPerUnit × order.quantity trừ SUM(PackagingIssue.issuedQty đã có), cùng idiom
 * MaterialIssuesService/SteelIssuesService/WeavingIssuesService.getIssuePlan().
 *
 * KHÁC MaterialIssue: không có state machine ISSUED->RECEIVED - cả kho nguồn (vat-tu-tp) lẫn kho
 * đích (thanh-pham) đều là thủ kho, WarehouseXuatPage không có màn "nhận hàng" riêng cho packaging
 * (khác KhoNhapDanPage/XacNhanVatTuPage) - ghi StockLedger ngay lúc tạo, giống MaterialIssue ghi
 * ngay khi xuất (vật tư đóng gói cũng chưa bị trừ tồn ở bước nào trước đó).
 */
export interface PreparedPackagingIssue {
  order: ProductionOrder;
  materialBigId: bigint;
  sourceWarehouse: { id: bigint; code: string };
  dto: CreatePackagingIssueDto;
  /** Vật tư tính theo đơn vị đếm (22/12/2026): trần xuất = ceil(phần còn lại). Thiếu = false. */
  countable?: boolean;
}

@Injectable()
export class PackagingIssuesService {
  private readonly logger = new Logger(PackagingIssuesService.name);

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

  /** Vật tư này tính theo đơn vị đếm không (đọc đơn vị + ô làm tròn của vật tư). */
  private async isCountableMaterial(
    materialId: bigint,
    countableList: readonly string[],
  ): Promise<boolean> {
    const m = await this.prisma.material.findUnique({
      where: { id: materialId },
      select: {
        unit: true,
        purchaseRoundUp: true,
        steelSubGroup: true,
        materialGroup: { select: { systemKey: true } },
      },
    });
    if (!m) return false;
    return materialRoundsUp(
      {
        unit: m.unit,
        purchaseRoundUp: m.purchaseRoundUp,
        isSteelBar: isSteelBarMaterial({
          groupSystemKey: m.materialGroup?.systemKey,
          steelSubGroup: m.steelSubGroup,
        }),
      },
      countableList,
    );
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

  /** Best-effort NGOÀI transaction - cùng lý do kỹ thuật đã ghi ở nhiều nơi khác (mục 15.2/16.2/
   *  17.2/19.2/22.2 changelog notification). KHÔNG có `resolve()` cặp đôi - type này KHÔNG tự đóng
   *  (INFO thuần, không có bước "nhận hàng" - xem doc comment đầu class + mục 19.1/22 changelog). */
  private async notifyPackagingIssueCreated(
    issue: PackagingIssueRow,
    piCode: string,
  ): Promise<void> {
    try {
      await this.notifications.emit('PACKAGING_ISSUE_CREATED', {
        entityId: issue.id.toString(),
        params: {
          piCode,
          materialCode: issue.material.code,
          materialName: issue.material.name,
          qty: issue.issuedQty.toNumber(),
          unit: issue.material.unit,
          unitLabel: issue.material.unit,
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to create PACKAGING_ISSUE_CREATED notification (entity ${issue.id}): ${(error as Error).message}`,
      );
    }
  }

  async create(
    productionOrderId: string,
    dto: CreatePackagingIssueDto,
    issuedById: string,
    warehouseScope: string | null,
    idempotencyKey?: string,
  ): Promise<PackagingIssueResponseDto> {
    if (idempotencyKey) {
      const existing = await this.prisma.packagingIssue.findUnique({
        where: { idempotencyKey },
        include: PACKAGING_ISSUE_INCLUDE,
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

  /** Kiểm ngoài transaction (lệnh, QLSX đã "Bắt đầu", kho của vật tư, phạm vi thủ kho) - dùng chung cho phiếu XK
   *  (IssueSlipsService, 09/11/2026: xuất đóng gói đi phiếu có ảnh ký). */
  async prepareIssue(
    productionOrderId: string,
    dto: CreatePackagingIssueDto,
    warehouseScope: string | null,
    gate: FloorGateOptions = {},
  ): Promise<PreparedPackagingIssue> {
    const order = await this.findOrderOrThrow(productionOrderId);
    await assertItemPiHasActiveFloor(
      this.prisma,
      order.productionInvoiceItemId,
      'xuất vật tư đóng gói',
      gate,
    );
    const materialBigId = parseBigIntId(dto.materialId);
    const piItem = await this.prisma.productionInvoiceItem.findUniqueOrThrow({
      where: { id: order.productionInvoiceItemId },
      select: { warehouseCode: true },
    });
    const sourceWarehouse = await this.resolveSourceWarehouse(
      this.prisma,
      materialBigId,
      piItem.warehouseCode,
    );
    // Gate theo ĐÚNG instance kho vật lý của vật tư này (không chỉ cùng gia đình vat-tu-tp) - Thủ
    // kho của vat-tu-tp-2 không được xuất vật tư đang thật sự nằm ở kho vat-tu-tp gốc và ngược lại.
    await this.assertWarehouseScope(warehouseScope, sourceWarehouse.code);
    const countable = await this.isCountableMaterial(materialBigId, await this.countableList());
    return { order, materialBigId, sourceWarehouse, dto, countable };
  }

  /**
   * Tồn khả dụng lúc LẬP phiếu XK (13/11/2026, quy tắc RPK.2 "kiểm tồn cả lúc lập và lúc xác nhận"): trước đây chỉ kiểm lúc xác
   * nhận nên phiếu vẫn lập được khi kho = 0. Cùng cách tính với createInTx() (tồn trừ giữ chỗ của PI khác) nhưng không khoá.
   */
  async assertStockForSlip(
    tx: PrismaTx,
    p: PreparedPackagingIssue,
    /** Số cùng (kho, vật tư) đã nằm ở dòng trên của chính phiếu đang lập (rà soát 18/12 N3, 21/12/2026). */
    earlierOnSlip = 0,
  ): Promise<void> {
    // K1 16/11: chỉ đọc ô độ dài 0 / quy cách rỗng - cùng ô ghi sổ, xem createInTx().
    const [stockRow] = await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
      SELECT "qty" FROM "stock_quant"
      WHERE "warehouseId" = ${p.sourceWarehouse.id} AND "materialId" = ${p.materialBigId}
        AND "stockLengthMm" = 0 AND "spec" = ''
    `;
    const onHand = stockRow?.qty.toNumber() ?? 0;
    const piItem = await tx.productionInvoiceItem.findUniqueOrThrow({
      where: { id: p.order.productionInvoiceItemId },
      select: { productionInvoiceId: true },
    });
    const availableQty = await this.stockReservationsService.getAvailableQty(
      tx,
      p.sourceWarehouse.id,
      p.materialBigId,
      onHand,
      undefined,
      piItem.productionInvoiceId!,
    );
    // Hàng đếm: khả dụng lẻ vì giữ chỗ lệnh khác lẻ -> so ceil(khả dụng) VÀ tồn thật (22/12/2026).
    const left = p.countable
      ? Math.min(issueCap(round4(availableQty - earlierOnSlip), true), onHand - earlierOnSlip)
      : round4(availableQty - earlierOnSlip);
    if (p.dto.issuedQty > left) {
      throw new ConflictException(
        `Tồn kho khả dụng (${fmtVnQty(availableQty)}${earlierOnSlip > 0 ? `, đã có ${fmtVnQty(earlierOnSlip)} ở dòng trên của phiếu này` : ''}) không đủ xuất ${fmtVnQty(p.dto.issuedQty)} cho vật tư ${await this.materialLabel(tx, p.materialBigId)} - kiểm tra lại tồn kho thực tế trước khi lập phiếu`,
      );
    }
  }

  /** Rà soát 18/12/2026: khoá của (lệnh, vật tư) - cùng khoá createInTx() để lập phiếu và xác nhận phiếu đi tuần tự. */
  slipQuotaKey(p: PreparedPackagingIssue): string {
    return `packaging-issue:${p.order.id}:${p.materialBigId}`;
  }

  /**
   * Rà soát 18/12/2026: số còn xuất theo định mức lúc LẬP phiếu XK = MIN(định mức, đã qua Chuyền kiểm) - đã xuất (cùng cách tính
   * createInTx()). Người gọi giữ khoá `slipQuotaKey` và tự trừ phần đang nằm trên phiếu chờ ký.
   */
  async remainingQuotaInTx(tx: PrismaTx, p: PreparedPackagingIssue): Promise<number> {
    const { order, materialBigId } = p;
    const item = await this.resolveAccessoryItem(tx, order, materialBigId);
    const plannedQty = round4(item.qtyPerUnit.toNumber() * order.quantity);
    const issuedSoFar = round4(await this.sumIssued(tx, order.id, materialBigId));
    const checkedUnits = await this.resolveCheckedUnits(
      tx,
      order.bomRevisionId,
      order.productionInvoiceItemId,
    );
    const checkedCappedQty = round4(item.qtyPerUnit.toNumber() * checkedUnits);
    // Hàng đếm (22/12/2026): lấy min(định mức, Chuyền kiểm) - đã xuất rồi ceil MỘT lần.
    return issueCapFromTotal(
      Math.min(plannedQty, checkedCappedQty),
      issuedSoFar,
      p.countable ?? false,
    );
  }

  private async materialLabel(tx: PrismaTx, materialId: bigint): Promise<string> {
    const m = await tx.material.findUnique({ where: { id: materialId }, select: { code: true } });
    return m?.code ?? materialId.toString();
  }

  /** Ghi 1 lần xuất TRONG transaction của người gọi: khoá, định mức, Chuyền kiểm, tồn khả dụng, YC11, bút toán. */
  async createInTx(
    tx: PrismaTx,
    p: PreparedPackagingIssue,
    issuedById: string,
    idempotencyKey?: string,
    gate: FloorGateOptions = {},
  ): Promise<PackagingIssueRow> {
    const { order, materialBigId, sourceWarehouse, dto } = p;
    {
      // Khoá advisory (H3 fix, cùng lý do H2 ở MaterialIssuesService) - không có dòng có sẵn để
      // FOR UPDATE cho lần xuất đầu tiên của 1 khoá (order, material) - xem lockBusinessKey().
      await lockBusinessKey(tx, `packaging-issue:${order.id}:${materialBigId}`);
      await assertItemPiHasActiveFloorLocked(
        tx,
        order.productionInvoiceItemId,
        'xuất vật tư đóng gói',
        gate,
      );

      const item = await this.resolveAccessoryItem(tx, order, materialBigId);
      const plannedQty = round4(item.qtyPerUnit.toNumber() * order.quantity);
      const issuedSoFar = round4(await this.sumIssued(tx, order.id, materialBigId));
      const remaining = round4(plannedQty - issuedSoFar);
      const countable = p.countable ?? false;
      const cap = issueCapFromTotal(plannedQty, issuedSoFar, countable);
      if (dto.issuedQty > cap) {
        throw new BadRequestException(
          `Số lượng xuất (${fmtVnQty(dto.issuedQty)}) vượt quá số lượng còn có thể xuất cho vật tư ${dto.materialId} ` +
            `(định mức ${fmtVnQty(plannedQty)}, đã xuất ${fmtVnQty(issuedSoFar)}, còn ${fmtVnQty(cap)}` +
            (countable && cap !== remaining && cap > 0
              ? ` (phần còn lại theo định mức ${fmtVnQty(remaining)}, được xuất làm tròn lên)`
              : '') +
            ')',
        );
      }

      // 2026-09-04 (xác nhận nghiệp vụ với user): Chuyền kiểm là gate BẮT BUỘC trước Đóng gói cho
      // MỌI mảnh, kể cả mảnh không cần đan (needsHan/needsSon quyết định công đoạn Phôi/Hàn/Sơn
      // cuối cùng, không liên quan gì đến việc có phải qua Chuyền kiểm hay không) - trước đây
      // create() không hề đọc TransferCheckResult, thủ kho vat-tu-tp xuất được đóng gói dù chưa ai
      // chuyền kiểm. checkedUnits tính "đồng bộ" (Math.min qua mọi mảnh trong BOM, mirror cách
      // WarehouseTransfersService.getPieceTransferPlan() cap suggestedQty theo readyQty QC_DONE) -
      // 1 sản phẩm chỉ tính "đã chuyền kiểm" khi ĐỦ mọi mảnh của nó đã được kiểm.
      const checkedUnits = await this.resolveCheckedUnits(
        tx,
        order.bomRevisionId,
        order.productionInvoiceItemId,
      );
      const checkedCappedQty = round4(item.qtyPerUnit.toNumber() * checkedUnits);
      const remainingByCheck = issueCapFromTotal(checkedCappedQty, issuedSoFar, countable);
      if (dto.issuedQty > remainingByCheck) {
        throw new ConflictException(
          `Chỉ ${checkedUnits}/${order.quantity} sản phẩm đã qua Chuyền kiểm (đã xuất ${issuedSoFar}, ` +
            `còn được xuất theo Chuyền kiểm ${Math.max(0, remainingByCheck)}) - không thể xuất đóng gói cho ${dto.issuedQty} ` +
            `vượt quá số đã chuyền kiểm`,
        );
      }

      // Vấn đề #1 audit 26/08 (Nghiêm trọng) - cùng lý do MaterialIssuesService.create(): trước
      // đây chỉ check định mức BOM, không đối chiếu tồn kho vật lý. FOR UPDATE chặn cả race giữa
      // 2 lệnh SX khác nhau cùng xuất 1 vật tư; getAvailableQty() để không giành tồn với chuyển
      // kho nội bộ đang giữ chỗ vật tư này.
      // K1 (danh sách lỗi 16/11): ghi sổ luồng này luôn vào ô độ dài 0 / quy cách rỗng (postEntry mặc định), getAvailableQty
      // cũng tính ô đó - chỉ đọc đúng ô này. Trước đây không lọc, vật tư có nhiều ô thì lấy 1 dòng bất kỳ.
      const [stockRow] = await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
        SELECT "qty" FROM "stock_quant"
        WHERE "warehouseId" = ${sourceWarehouse.id} AND "materialId" = ${materialBigId}
          AND "stockLengthMm" = 0 AND "spec" = ''
        FOR UPDATE
      `;
      const onHand = stockRow?.qty.toNumber() ?? 0;
      // Chỉ trừ giữ chỗ của PI KHÁC (2026-10-27) - cùng lý do MaterialIssuesService.create(): phần
      // hàng đã giữ/mua cho CHÍNH PI này không được chặn xuất của nó nhưng phải chặn PI khác lấy mất.
      // Xem doc comment getAvailableQty().
      const piItem = await tx.productionInvoiceItem.findUniqueOrThrow({
        where: { id: order.productionInvoiceItemId },
        select: { productionInvoiceId: true },
      });
      const availableQty = await this.stockReservationsService.getAvailableQty(
        tx,
        sourceWarehouse.id,
        materialBigId,
        onHand,
        undefined,
        piItem.productionInvoiceId!,
      );
      // Hàng đếm: so ceil(khả dụng) VÀ tồn thật (22/12/2026).
      const availableCap = countable
        ? Math.min(issueCap(availableQty, true), onHand)
        : availableQty;
      if (dto.issuedQty > availableCap) {
        throw new ConflictException(
          `Tồn kho khả dụng (${fmtVnQty(availableQty)}) không đủ xuất ${fmtVnQty(dto.issuedQty)} cho vật tư ${await this.materialLabel(tx, materialBigId)} - kiểm tra lại tồn kho thực tế trước khi xuất`,
        );
      }
      // YC11: chừa phần SKU cần sớm hơn trong cùng lệnh gộp còn cần - xem sku-priority.util.ts.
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

      const issue = await tx.packagingIssue.create({
        data: {
          productionOrderId: order.id,
          materialId: materialBigId,
          issuedQty: dto.issuedQty,
          issuedById,
          idempotencyKey,
          note: dto.note,
        },
        include: PACKAGING_ISSUE_INCLUDE,
      });
      // ĐÍNH CHÍNH audit độc lập 28/08 (Nghiêm trọng): bút toán PHẢI nằm TRONG CÙNG transaction đã
      // khoá FOR UPDATE stock_quant ở trên - cùng lý do/cùng fix MaterialIssuesService.create():
      // gọi ngoài sau khi transaction đã commit làm khoá nhả trước khi stock_quant kịp đổi, 2 lệnh
      // sản xuất khác nhau chạy gần đồng thời vẫn race được dù đã pass check ở trên.
      await this.postLedgerEntry(issue, issuedById, tx);

      // Best-effort: "trả nợ" giữ chỗ mà ConsumableMaterialPurchaseService đã tạo lúc tính đề xuất
      // mua (2026-09-23, cùng lý do/cùng idiom MaterialIssuesService.create() - xem doc comment
      // StockReservationsService.drainPoolBestEffort()). Dùng lại idiom findUniqueOrThrow() của
      // assertItemPiHasActiveFloor()/assertItemPiHasActiveFloorLocked (floor-gate.util.ts).
      await this.stockReservationsService.drainPoolBestEffort(tx, {
        productionInvoiceId: piItem.productionInvoiceId!,
        materialId: materialBigId,
        qty: dto.issuedQty,
        warehouseId: sourceWarehouse.id,
      });

      return issue;
    }
  }

  /** Sau commit: thông báo + realtime. */
  async afterCreate(created: PackagingIssueRow, issuedById: string): Promise<void> {
    await this.notifyPackagingIssueCreated(
      created,
      created.productionOrder.productionInvoiceItem.productionInvoice?.code ?? '?',
    );
    this.publishRealtime('PACKAGING_ISSUE', created.id, 'CREATED', issuedById);
  }

  /** "Cần xuất bao nhiêu" theo (PO, vật tư), gộp nhiều PO 1 lần - WarehouseXuatPage cần liệt kê
   *  mọi PO đang hoạt động cùng lúc, cùng idiom WarehouseTransfersService.getPieceTransferPlan(). */
  async getBulkPlan(productionOrderIds: string[]): Promise<PackagingIssuePlanItemResponseDto[]> {
    if (productionOrderIds.length === 0) {
      throw new BadRequestException('Phải truyền ít nhất 1 productionOrderId');
    }
    const orderBigIds = productionOrderIds.map((id) => parseBigIntId(id));
    // Huỷ lệnh theo SKU (23/11/2026): SKU đã huỷ không còn "cần xuất" (ghi đã bị chặn) - bỏ khỏi kế hoạch.
    const orders = await this.prisma.productionOrder.findMany({
      where: { id: { in: orderBigIds }, ...NOT_CANCELLED_ORDER },
      include: {
        mfgProduct: true,
        productionInvoiceItem: {
          select: { salesOrder: { select: { orderCode: true } }, warehouseCode: true },
        },
      },
    });

    const bomRevisionIds = [...new Set(orders.map((o) => o.bomRevisionId))];
    const [accessoryItems, issues, bomPieces, checkedSums, excludedByOrder] = await Promise.all([
      this.prisma.bomAccessoryItem.findMany({
        where: { bomRevisionId: { in: bomRevisionIds }, kind: AccessoryItemKind.PACKAGING },
        include: { material: { include: { warehouse: true } } },
      }),
      this.prisma.packagingIssue.findMany({
        where: { productionOrderId: { in: orders.map((o) => o.id) } },
        select: { productionOrderId: true, materialId: true, issuedQty: true },
      }),
      this.prisma.bomPiece.findMany({ where: { bomRevisionId: { in: bomRevisionIds } } }),
      this.prisma.transferCheckResult.groupBy({
        by: ['productionInvoiceItemId', 'pieceId'],
        where: { productionInvoiceItemId: { in: orders.map((o) => o.productionInvoiceItemId) } },
        _sum: { checkedQty: true },
      }),
      loadBomOptionExclusions(this.prisma, orders),
    ]);

    const issuedByKey = new Map<string, number>();
    for (const i of issues) {
      const key = `${i.productionOrderId}:${i.materialId}`;
      issuedByKey.set(key, (issuedByKey.get(key) ?? 0) + i.issuedQty.toNumber());
    }

    // Chuyền kiểm cap, đồng bộ theo (productionInvoiceItemId, bomRevisionId) - mirror
    // resolveCheckedUnits() bản đơn, gộp cho nhiều order 1 lần cùng idiom hàm này.
    const bomPiecesByRevision = new Map<string, typeof bomPieces>();
    for (const bp of bomPieces) {
      const key = bp.bomRevisionId.toString();
      const arr = bomPiecesByRevision.get(key) ?? [];
      arr.push(bp);
      bomPiecesByRevision.set(key, arr);
    }
    const checkedByItemPiece = new Map<string, number>();
    for (const r of checkedSums) {
      checkedByItemPiece.set(`${r.productionInvoiceItemId}:${r.pieceId}`, r._sum.checkedQty ?? 0);
    }
    const checkedUnitsByOrder = new Map<string, number>();
    for (const order of orders) {
      const pieces = bomPiecesByRevision.get(order.bomRevisionId.toString()) ?? [];
      const units =
        pieces.length === 0
          ? 0
          : Math.min(
              ...pieces.map((bp) =>
                Math.floor(
                  (checkedByItemPiece.get(`${order.productionInvoiceItemId}:${bp.pieceId}`) ?? 0) /
                    bp.qtyPerUnit,
                ),
              ),
            );
      checkedUnitsByOrder.set(order.id.toString(), units);
    }

    const drafts = await loadDraftSlipQty(
      this.prisma,
      IssueSlipLineKind.PACKAGING,
      orders.map((o) => o.id),
    );
    const countableList = await this.countableList();
    const result: PackagingIssuePlanItemResponseDto[] = [];
    for (const order of orders) {
      const excluded = excludedByOrder.get(order.id.toString());
      const items = accessoryItems.filter(
        (a) =>
          a.bomRevisionId === order.bomRevisionId &&
          !excluded?.has(a.materialId.toString()) &&
          // Vật tư xuất dùng chung (28/12/2026) đi dòng "Dùng chung", không xuất theo lệnh.
          !a.material.sharedIssue,
      );
      const checkedUnits = checkedUnitsByOrder.get(order.id.toString()) ?? 0;
      for (const item of items) {
        const key = `${order.id}:${item.materialId}`;
        const countable = materialRoundsUp(
          {
            unit: item.material.unit,
            purchaseRoundUp: item.material.purchaseRoundUp,
            isSteelBar: false,
          },
          countableList,
        );
        const requiredQty = round4(item.qtyPerUnit.toNumber() * order.quantity);
        const issuedQty = round4(issuedByKey.get(key) ?? 0);
        const checkedCappedQty = round4(item.qtyPerUnit.toNumber() * checkedUnits);
        const pendingSlipQty = round4(drafts.get(draftSlipKey(order.id, item.materialId)) ?? 0);
        result.push(
          new PackagingIssuePlanItemResponseDto({
            productionOrderId: order.id.toString(),
            poNumber: order.poNumber,
            salesOrderCode: order.productionInvoiceItem.salesOrder?.orderCode ?? null,
            productName: order.mfgProduct.name,
            materialId: item.materialId.toString(),
            materialCode: item.material.code,
            materialName: item.material.name,
            materialUnit: item.material.unit,
            // K6 16/11: kho thật sẽ xuất (kho thành phẩm của lệnh với vật tư họ thành phẩm) - FE lọc theo mã này cho thủ kho.
            materialWarehouseCode: item.material.warehouse
              ? packagingSourceWarehouseCode(
                  item.material.warehouse.code,
                  order.productionInvoiceItem.warehouseCode,
                )
              : null,
            requiredQty,
            issuedQty,
            // Trần thật là MIN(định mức BOM, đã qua Chuyền kiểm) - "Kế hoạch" (requiredQty) vẫn
            // giữ nguyên tổng nhu cầu BOM để thủ kho biết đích cuối, nhưng "Còn lại" phải phản ánh
            // đúng số HIỆN được phép xuất ngay bây giờ (2026-09-04, cùng gate với create()).
            // Rà soát 18/12/2026: trừ cả phần đang trên phiếu chờ ký (còn LẬP phiếu được bao nhiêu).
            // Hàng đếm (22/12/2026): min rồi ceil MỘT lần.
            remainingToIssue: planRemaining(
              Math.min(requiredQty, checkedCappedQty),
              issuedQty,
              pendingSlipQty,
              countable,
            ),
            pendingSlipQty,
            countable,
          }),
        );
      }
    }
    return result;
  }

  private async postLedgerEntry(
    issue: PackagingIssueRow,
    createdById: string,
    tx?: PrismaTx,
  ): Promise<void> {
    const db = tx ?? this.prisma;
    // K6 16/11: cùng kho nguồn với lúc kiểm tồn (resolveSourceWarehouse) - không còn đọc thẳng Material.warehouseId.
    const piWarehouseCode = issue.productionOrder.productionInvoiceItem.warehouseCode;
    const source = await this.resolveSourceWarehouse(db, issue.materialId, piWarehouseCode);
    const destWarehouseCode = piWarehouseCode ?? PACKAGING_DEST_WAREHOUSE_CODE;
    let toWarehouse = await db.warehouse.findUniqueOrThrow({
      where: { code: destWarehouseCode },
    });
    if (toWarehouse.id === source.id) {
      toWarehouse = await db.warehouse.findUniqueOrThrow({
        where: { code: PRODUCTION_WAREHOUSE_CODE },
      });
    }
    await this.stockLedgerService.postEntry(
      {
        fromWarehouseId: source.id,
        toWarehouseId: toWarehouse.id,
        materialId: issue.materialId,
        qty: issue.issuedQty.toNumber(),
        refType: StockLedgerRefType.PACKAGING_ISSUE,
        refId: issue.id.toString(),
        createdById,
        idempotencyKey: `packaging-issue:${issue.id}`,
      },
      tx,
    );
  }

  /** Kho vật lý CỤ THỂ của vật tư này, đọc từ Material.warehouseId (mirror
   *  CuttingProposalsService.approve()) - 400 rõ ràng nếu Admin chưa cấu hình Kho cho vật tư đó. */
  private async findMaterialWarehouseOrThrow(
    id: bigint,
    client: PrismaServiceType | PrismaTx = this.prisma,
  ): Promise<{ id: bigint; code: string }> {
    const material = await client.material.findUnique({
      where: { id },
      select: { code: true, warehouseId: true, warehouse: { select: { id: true, code: true } } },
    });
    if (!material) {
      throw new NotFoundException(`Không tìm thấy vật tư ${id}`);
    }
    if (!material.warehouseId || !material.warehouse) {
      throw new BadRequestException(
        `Vật tư ${material.code} chưa được cấu hình Kho - vào Admin > Vật tư để gán Kho trước khi xuất`,
      );
    }
    return material.warehouse;
  }

  /** Kho thật để xuất vật tư đóng gói của lệnh - xem packagingSourceWarehouseCode(). */
  private async resolveSourceWarehouse(
    client: PrismaServiceType | PrismaTx,
    materialId: bigint,
    piWarehouseCode: string | null,
  ): Promise<{ id: bigint; code: string }> {
    const base = await this.findMaterialWarehouseOrThrow(materialId, client);
    const code = packagingSourceWarehouseCode(base.code, piWarehouseCode);
    if (code === base.code) return base;
    const real = await client.warehouse.findUnique({
      where: { code },
      select: { id: true, code: true },
    });
    if (!real) {
      throw new BadRequestException(
        `Kho thành phẩm "${code}" (QLSX đã chọn cho lệnh) không còn tồn tại - báo Admin kiểm tra lại`,
      );
    }
    return real;
  }

  /** null = tổng kho (BOSS/ADMIN) - không có gì để chặn, cùng idiom MaterialIssuesService/
   *  SteelIssuesService/WeavingIssuesService.assertWarehouseScope(). Khác null: phải khớp ĐÚNG kho
   *  vật lý cụ thể mà vật tư này đang nằm (expectedWarehouseCode, đọc từ Material.warehouseId). */
  private async assertWarehouseScope(
    warehouseScope: string | null,
    expectedWarehouseCode: string,
  ): Promise<void> {
    if (warehouseScope && warehouseScope !== expectedWarehouseCode) {
      throw new ForbiddenException(
        `Bạn bị giới hạn ở kho '${await warehouseNameOf(this.prisma, warehouseScope)}', không được xuất vật tư đóng gói từ kho '${await warehouseNameOf(this.prisma, expectedWarehouseCode)}'`,
      );
    }
  }

  private async resolveAccessoryItem(
    client: PrismaServiceType | PrismaTx,
    order: BomChoice & { id: bigint },
    materialId: bigint,
  ) {
    const { bomRevisionId } = order;
    // Bao bì không có quy cách riêng (chỉ nệm có) nên mỗi (bản định mức, vật tư) tối đa 1 dòng PACKAGING.
    const item = await client.bomAccessoryItem.findFirst({
      where: { bomRevisionId, materialId, kind: AccessoryItemKind.PACKAGING },
    });
    if (!item) {
      throw new NotFoundException(
        `Vật tư ${materialId} không thuộc định mức đóng gói (BomAccessoryItem kind=PACKAGING) của lệnh sản xuất này`,
      );
    }
    // Bao bì của bản kia (có nệm / không nệm, 26/12/2026) không thuộc lệnh này.
    if (typeof item.withCushion === 'boolean') {
      const excluded = (await loadBomOptionExclusions(client, [order])).get(order.id.toString());
      if (excluded?.has(materialId.toString())) {
        throw new BadRequestException(
          `Bao bì này chỉ dùng cho hàng ${item.withCushion ? 'có nệm' : 'không nệm'}, lệnh này chọn ${item.withCushion ? '"Không nệm"' : 'có nệm'} - xuất đúng thùng của lệnh`,
        );
      }
    }
    return item;
  }

  /**
   * Số sản phẩm đã qua Chuyền kiểm, ĐỒNG BỘ mọi mảnh trong BOM (1 sản phẩm chỉ tính "xong" khi đủ
   * mọi mảnh của nó đã được kiểm - mirror WarehouseTransfersService.getPieceTransferPlan() cap
   * suggestedQty theo readyQty QC_DONE). Áp dụng cho MỌI mảnh bất kể needsHan/needsSon/isWoven -
   * Chuyền kiểm là bước bắt buộc trước Đóng gói theo đúng quy trình thật (xác nhận với user
   * 2026-09-04), không phải chỉ mảnh phải đan mới cần.
   */
  private async resolveCheckedUnits(
    client: PrismaServiceType | PrismaTx,
    bomRevisionId: bigint,
    productionInvoiceItemId: bigint,
  ): Promise<number> {
    const [bomPieces, checkedSums] = await Promise.all([
      client.bomPiece.findMany({ where: { bomRevisionId } }),
      client.transferCheckResult.groupBy({
        by: ['pieceId'],
        where: { productionInvoiceItemId },
        _sum: { checkedQty: true },
      }),
    ]);
    if (bomPieces.length === 0) return 0;
    const checkedByPiece = new Map<string, number>(
      checkedSums.map((r) => [r.pieceId.toString(), r._sum.checkedQty ?? 0]),
    );
    return Math.min(
      ...bomPieces.map((bp) =>
        Math.floor((checkedByPiece.get(bp.pieceId.toString()) ?? 0) / bp.qtyPerUnit),
      ),
    );
  }

  /** Phần SKU khác trong cùng PI còn cần vật tư đóng gói này - định mức − đã xuất (YC11). */
  private async remainingForSibling(
    tx: PrismaTx,
    sib: SiblingOrder,
    materialId: bigint,
  ): Promise<number> {
    const [items, issued] = await Promise.all([
      tx.bomAccessoryItem.findMany({
        where: { bomRevisionId: sib.bomRevisionId, materialId, kind: AccessoryItemKind.PACKAGING },
        select: { qtyPerUnit: true, withCushion: true },
      }),
      this.sumIssued(tx, sib.id, materialId),
    ]);
    if (items.some((i) => typeof i.withCushion === 'boolean')) {
      const excluded = (await loadBomOptionExclusions(tx, [sib])).get(sib.id.toString());
      if (excluded?.has(materialId.toString())) return 0;
    }
    return items.reduce((s, i) => s + i.qtyPerUnit.toNumber(), 0) * sib.quantity - issued;
  }

  private async sumIssued(
    tx: PrismaTx,
    productionOrderId: bigint,
    materialId: bigint,
  ): Promise<number> {
    const result = await tx.packagingIssue.aggregate({
      where: { productionOrderId, materialId },
      _sum: { issuedQty: true },
    });
    return result._sum.issuedQty?.toNumber() ?? 0;
  }

  private async findOrderOrThrow(id: string): Promise<ProductionOrder> {
    const bigId = parseBigIntId(id);
    const order = await this.prisma.productionOrder.findUnique({ where: { id: bigId } });
    if (!order) {
      throw new NotFoundException(`Không tìm thấy lệnh xưởng ${id}`);
    }
    return order;
  }

  private toResponseDto(issue: PackagingIssueRow): PackagingIssueResponseDto {
    return new PackagingIssueResponseDto({
      id: issue.id.toString(),
      productionOrderId: issue.productionOrderId.toString(),
      poNumber: issue.productionOrder.poNumber,
      salesOrderCode: issue.productionOrder.productionInvoiceItem.salesOrder?.orderCode ?? null,
      materialId: issue.materialId.toString(),
      materialCode: issue.material.code,
      materialName: issue.material.name,
      issuedQty: issue.issuedQty.toNumber(),
      issuedAt: issue.issuedAt,
      issuedById: issue.issuedById,
      note: issue.note,
    });
  }
}
