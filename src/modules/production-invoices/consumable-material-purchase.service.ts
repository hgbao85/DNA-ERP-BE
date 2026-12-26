import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  Prisma,
  PurchaseProposalSource,
  PurchaseProposalStatus,
  ReservationStatus,
  StockReservationRefType,
} from '../../generated/prisma/client';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import {
  DEFAULT_COUNTABLE_UNITS,
  isSteelBarMaterial,
  materialRoundsUp,
} from '../../common/utils/countable-unit.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { warehouseFamilyOf } from '../../common/utils/warehouse-family.util';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { loadBomOptionExclusions } from '../bom-revisions/bom-option.util';
import { cancelEmptiedDraftOrders } from '../purchase-proposals/supplier-order-cleanup.util';
import { recomputeProposalStatus } from '../purchase-proposals/purchase-proposal-status.util';
import { notifyPurchaseProposalCreated } from '../purchase-proposals/purchase-proposal-notify.util';
import { NotificationsService } from '../notifications/notifications.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { WorkshopWarehouseResolver } from '../stock/workshop-warehouse.util';
import { ConsumableMaterialPurchaseResultDto } from './dto/consumable-material-purchase-result.dto';
import {
  DemandOrder,
  NonSteelRecomputeOptions,
  NonSteelSourcePreview,
  accumulateConsumableRequired,
  loadConsumableDemandData,
  missingWarehousePreviewMessage,
  nonSteelBuyQty,
  nonSteelUsableQty,
  PreviewCellInput,
  PreviewContext,
  loadPreviewCells,
  previewCellKey,
  previewNewBuyQty,
  shortClosedFilter,
  toDemandOrder,
} from './non-steel-demand.util';
import {
  findOpenProposalForRecompute,
  lockLiveInvoiceForRecompute,
} from '../../common/utils/purchase-proposal-lock.util';
import {
  PurchaseRecomputeEvent,
  emitPurchaseRecomputeNotifications,
  eventFromPlan,
  isUnsignedStatus,
  lineBasisOf,
  planPurchaseRecompute,
  sortItemsById,
  toRecomputeItem,
  applyOtherUnsignedWrites,
  applySignedLowering,
} from '../../common/utils/purchase-recompute.util';
import { NOT_CANCELLED_ORDER } from '../../common/utils/cancelled-order.util';
import { PURCHASE_TX_OPTIONS } from './purchase-tx-options';

type MaterialWithWarehouse = Prisma.MaterialGetPayload<{ include: { warehouse: true } }>;

/** Vật tư tính theo đơn vị đếm (cùng luật với đơn đặt hàng, nhận hàng, xuất kho). */
const isCountableMaterial = (
  m: {
    unit: string;
    purchaseRoundUp: boolean | null;
    steelSubGroup: string | null;
    materialGroup?: { systemKey: string | null } | null;
  },
  units: readonly string[],
): boolean =>
  materialRoundsUp(
    {
      unit: m.unit,
      purchaseRoundUp: m.purchaseRoundUp,
      isSteelBar: isSteelBarMaterial({
        groupSystemKey: m.materialGroup?.systemKey,
        steelSubGroup: m.steelSubGroup,
      }),
    },
    units,
  );

/**
 * D6 (26/12/2026): vật tư "làm tròn khi mua" thì trừ hàng đang về TRƯỚC rồi mới làm tròn (ký 100, nhận 40,27: 59,73 - 59,73 = 0,
 * không phải 60 - 59,73 = 0,27 rồi duyệt đơn thành mua thừa 1). Hết thiếu (0) cũng vậy - 99,5 đã ký 100 không phải "nhu cầu
 * giảm". Nhu cầu thật dưới 0,001 vẫn mua 1 như cũ (countable-unit.util).
 */
const buysWholeAfterPending = (
  purchaseRoundUp: boolean | null | undefined,
  shortQty: number,
): boolean => purchaseRoundUp === true && !(shortQty > 0 && shortQty < 0.001);

/**
 * Tính nhu cầu mua "vật tư tiêu hao phẳng" cho 1 PI - gộp cả 3 nguồn định mức không có khái
 * niệm cắt: PieceMaterialItem (Dây/Đinh/Tán rút/Nút nhựa, theo TỪNG PIECE), ConsumableBom (Sơn,
 * phẳng theo cả lệnh, stage HAN/SON), BomAccessoryItem (Phụ kiện/Bao bì, phẳng theo cả lệnh).
 * TỰ ĐỘNG hoàn toàn - quyết định nghiệp vụ 2026-08-22: bỏ qua "Lệnh kiểm tra vật tư" thủ công
 * (MaterialInspectionRequest/InspectionKhoResult - có sẵn trong schema nhưng CHƯA TỪNG được cài
 * đặt ở tầng service/controller, xác nhận qua grep toàn repo) vì trước giờ không có gì tự tạo
 * PurchaseProposal cho 3 nguồn này cả - người mua hàng được gán (Material.buyerId) không bao
 * giờ thấy đề xuất nào dù SKU đã duyệt.
 *
 * Khác PieceMaterialYieldPurchaseService (đơn vị nguyên - số cây, làm tròn lên): buyQty ở đây là
 * Decimal (kg sơn, mét dây...) - KHÔNG làm tròn, giữ nguyên phân số.
 */
@Injectable()
export class ConsumableMaterialPurchaseService {
  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly stockReservationsService: StockReservationsService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly countableUnits?: CountableUnitsService,
  ) {}

  /** Danh sách đơn vị đếm (đọc 1 lần, NGOÀI transaction). */
  private async countableList(): Promise<readonly string[]> {
    return (await this.countableUnits?.list()) ?? DEFAULT_COUNTABLE_UNITS;
  }

  async computeAndUpsertProposals(
    productionInvoiceId: string,
    opts: NonSteelRecomputeOptions = {},
  ): Promise<ConsumableMaterialPurchaseResultDto[]> {
    const piBigId = parseBigIntId(productionInvoiceId);
    const pi = await this.prisma.productionInvoice.findUnique({ where: { id: piBigId } });
    if (!pi) {
      throw new NotFoundException(`Không tìm thấy lệnh sản xuất ${productionInvoiceId}`);
    }

    const orders = await this.prisma.productionOrder.findMany({
      where: { productionInvoiceItem: { productionInvoiceId: piBigId }, ...NOT_CANCELLED_ORDER },
      include: { productionInvoiceItem: { select: { warehouseCode: true } } },
    });
    if (orders.length === 0) {
      return [];
    }
    const bomRevisionIds = [...new Set(orders.map((o) => o.bomRevisionId))];

    const demandOrders = orders.map(toDemandOrder);
    const demandData = await loadConsumableDemandData(this.prisma, bomRevisionIds);

    // Loại dây/nệm đã tick trong định mức mà MỖI lệnh không chọn - dòng của chúng KHÔNG được tính
    // (nếu không, mảnh có 2 dòng dây sẽ mua cả 2 loại). Tính theo từng lệnh nên 2 lệnh cùng SKU khác
    // dây trong cùng 1 PI vẫn cộng đúng từng loại (xem bom-option.util.ts).
    const excludedByOrder = await loadBomOptionExclusions(this.prisma, orders);

    // Nhu cầu theo vật tư và theo (vật tư, quy cách), kho QLSX chọn: phần ĐỌC SỐ dùng chung với xem trước (non-steel-demand.util.ts).
    // Quy cách riêng theo SKU CHỈ có ở nệm (BomAccessoryItem.spec); tồn kho/hao hụt vẫn tính theo TỔNG vật tư, sau đó chia lại về
    // từng quy cách để ra các dòng mua riêng. Kho QLSX chọn dùng SAU khi biết kho mặc định của vật tư (materialById, xem dưới).
    const { requiredByMaterial, requiredBySpec, chosenWarehouseByMaterial } =
      accumulateConsumableRequired(demandOrders, demandData, excludedByOrder);
    const inScope = shortClosedFilter(opts);
    for (const key of [...requiredByMaterial.keys()]) {
      if (!inScope(key)) requiredByMaterial.delete(key);
    }
    if (requiredByMaterial.size === 0) {
      return [];
    }

    const materialIds = [...requiredByMaterial.keys()].map((id) => BigInt(id));
    const materialRows = await this.prisma.material.findMany({
      where: { id: { in: materialIds } },
      include: { warehouse: true, materialGroup: { select: { systemKey: true } } },
    });
    const units = await this.countableList();
    const materialById = new Map(materialRows.map((m) => [m.id.toString(), m]));
    for (const materialIdStr of requiredByMaterial.keys()) {
      const material = materialById.get(materialIdStr);
      if (!material?.warehouse) {
        throw new BadRequestException(
          `Vật tư ${material?.code ?? materialIdStr} chưa được cấu hình Kho - vào Admin > Vật tư để gán Kho trước khi tính đề xuất mua`,
        );
      }
    }

    const { realWarehouseByMaterial, receiveWarehouseByMaterial } =
      await this.resolveRealWarehouses(
        piBigId,
        requiredByMaterial,
        chosenWarehouseByMaterial,
        materialById,
      );

    // Gộp CẢ PI vào 1 PurchaseProposal duy nhất, bất kể vật tư thuộc kho nào - quyết định nghiệp
    // vụ 2026-08-24 ("Khác kho vẫn gộp chung luôn, Thống nhất là theo 1 PI"): trước đây mỗi vật tư
    // tự có 1 proposal riêng (find-or-create per-material), Boss duyệt xong 1 PI ra hàng chục dòng
    // rời rạc ở "Lệnh mua". warehouseCode cấp proposal giờ CHỈ mang tính hiển thị (lấy theo vật tư
    // đầu tiên, xem comment PurchaseProposalsService dòng ~424) - nguồn xác thực thật để nhập hàng
    // vẫn là PurchaseProposalItem.materialId -> Material.warehouseId (trừ vật tư có kho mặc định
    // đã thuộc họ thanh-pham thì bị receiveWarehouseCode ghi đè, xem receiveWarehouseByMaterial ở
    // trên), nên gộp khác kho là an toàn.
    //
    // Khoá stock_quant theo THỨ TỰ materialId tăng dần (không theo thứ tự Map) - 2 PI chạm cùng
    // vật tư theo thứ tự ngược nhau sẽ khoá chéo và deadlock, cùng idiom CuttingProposalsService.
    const orderedMaterialIds = [...materialIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const recomputeEvents: PurchaseRecomputeEvent[] = [];
    let createdProposal = false;
    const results = await this.prisma.$transaction(async (tx) => {
      // Khoá theo PI (KHÔNG theo sourceType) - từ 2026-08-25, cả 3 nguồn (sắt/PieceMaterialYield/tiêu hao) tìm-hoặc-tạo vào
      // ĐÚNG 1 PurchaseProposal chung cho cả PI (dùng CHUNG khoá "purchase-proposal-merge:<piId>" để 3 nguồn không cùng
      // miss-tìm rồi cùng tạo trùng), rồi khoá đề xuất tìm được bằng CÙNG khoá với bước Giám đốc ký đơn (rà soát 14/11
      // MH3). Lấy cả 2 khoá ở ĐẦU transaction, TRƯỚC khoá stock_quant / giữ chỗ bên dưới: luồng nhận hàng khoá đề xuất rồi
      // mới khoá stock_quant, lấy ngược thứ tự là khoá chéo.
      if (!(await lockLiveInvoiceForRecompute(tx, piBigId))) return [];
      let proposal = await findOpenProposalForRecompute(tx, piBigId);
      const computed: {
        materialId: bigint;
        materialIdStr: string;
        /** Quy cách riêng của dòng mua (chỉ nệm) - null = dùng Material.spec. */
        spec: string | null;
        required: number;
        actualStock: number;
        buyQty: number;
        /** `buyQty` trước khi làm tròn lên. */
        shortQty: number;
        appliedWastePct: number;
        warehouseCode: string;
        receiveWarehouseCode: string | null;
        /** Quy cách định mức không còn dùng, còn dòng mua mở: chỉ hạ về 0 và nhả giữ chỗ, không tạo dòng. */
        stale: boolean;
      }[] = [];
      /** Quy cách (nệm) của các dòng mua theo lệnh còn mở, theo vật tư. */
      const openSpecs = new Map<string, Set<string>>();
      for (const it of proposal?.items ?? []) {
        if (it.sharedPool || it.status === PurchaseProposalStatus.PURCHASED) continue;
        const key = it.materialId.toString();
        openSpecs.set(key, (openSpecs.get(key) ?? new Set()).add(it.spec?.trim() ?? ''));
      }
      // 26/12/2026: quy cách đã đủ tồn thì không còn dòng mua mở, chỉ còn giữ chỗ. Định mức bỏ quy cách đó (huỷ SKU) mà không xét
      // tới thì hàng đứng tên lệnh tới khi cả lệnh Kết thúc, lệnh khác phải mua thừa.
      const holds = await tx.stockReservation.findMany({
        where: {
          productionInvoiceId: piBigId,
          materialId: { in: orderedMaterialIds },
          status: ReservationStatus.ACTIVE,
          stockLengthMm: 0,
          refType: {
            in: [
              StockReservationRefType.CONSUMABLE_MATERIAL_PURCHASE,
              StockReservationRefType.PRODUCTION_INVOICE,
            ],
          },
        },
        select: { materialId: true, spec: true, quantity: true, consumedQty: true },
      });
      for (const h of holds) {
        if (h.quantity.toNumber() <= h.consumedQty.toNumber()) continue;
        const key = h.materialId.toString();
        openSpecs.set(key, (openSpecs.get(key) ?? new Set()).add(h.spec));
      }
      for (const materialId of orderedMaterialIds) {
        const materialIdStr = materialId.toString();
        const material = materialById.get(materialIdStr)!;
        const warehouseId = realWarehouseByMaterial.get(materialIdStr)!.id;
        // Tồn kho tách theo QUY CÁCH (2026-10-23, nệm): mỗi (vật tư, quy cách) là 1 bucket tồn + 1 dòng giữ chỗ + 1
        // dòng mua RIÊNG - tồn của quy cách này không che nhu cầu của quy cách kia. Vật tư không có quy cách riêng chỉ
        // có khoá '' nên ra đúng 1 bucket như trước. Sắp theo quy cách để khoá stock_quant luôn theo thứ tự cố định
        // (materialId rồi quy cách) - 2 PI chạm cùng vật tư không khoá chéo.
        const neededBySpec =
          requiredBySpec.get(materialIdStr) ??
          new Map([['', requiredByMaterial.get(materialIdStr)!]]);
        const staleSpecs = [...(openSpecs.get(materialIdStr) ?? [])].filter(
          (s) => !neededBySpec.has(s),
        );
        const specKeys = [...neededBySpec.keys(), ...staleSpecs].sort((a, b) =>
          a < b ? -1 : a > b ? 1 : 0,
        );
        for (const specKey of specKeys) {
          const required = neededBySpec.get(specKey) ?? 0;
          const locked = await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
            SELECT "qty" FROM "stock_quant"
            WHERE "warehouseId" = ${warehouseId} AND "materialId" = ${materialId}
              AND "spec" = ${specKey}
            FOR UPDATE
          `;
          // Đính chính audit độc lập 09/09 (rà soát nốt nhánh fixbug-28-08): `locked[0]` chỉ lấy 1
          // dòng BẤT KỲ Postgres trả về - nếu bucket này có ≥2 dòng stock_quant (nhiều bucket
          // stockLengthMm, vd gán nhầm dùng chung materialId với CuttingProposal), các dòng còn lại
          // bị ÂM THẦM BỎ QUA, tính thiếu tồn thực có -> đề xuất mua nhiều hơn cần thiết. Vật tư tiêu
          // hao phẳng vĩnh viễn chỉ nên có bucket 0, nhưng KHÔNG giả định chỉ có đúng 1 dòng - cộng
          // dồn mọi dòng trả về để đúng bất kể vi phạm giả định đó có xảy ra hay không.
          const actualStock = locked.reduce((sum, r) => sum + r.qty.toNumber(), 0);
          // Co giữ chỗ của CHÍNH PI (dòng của nguồn này + dòng "của cả lệnh" tạo khi hàng về) về phần đã tiêu TRƯỚC khi
          // tính available - SAU khoá stock_quant (cùng thứ tự khoá với luồng xuất). Rà soát 14/11 MH1: trước đây chỉ co
          // dòng của nguồn, hàng đã nhận nằm ở dòng "của cả lệnh" bị trừ như lệnh khác giữ -> mua lại phần đã nhận. Xem
          // StockReservationsService.releaseOwnHoldsForRecompute().
          const own = await this.stockReservationsService.releaseOwnHoldsForRecompute(tx, {
            refType: StockReservationRefType.CONSUMABLE_MATERIAL_PURCHASE,
            refId: piBigId.toString(),
            productionInvoiceId: piBigId,
            materialId,
            warehouseId,
            spec: specKey,
          });
          // 2026-09-23 (vá race "2 PI cùng tính đề xuất gần nhau, cùng thấy 1 tồn đủ, cả 2 cùng
          // buyQty=0 dù tồn thật chỉ đủ cho 1 PI"): buyQty/consumeQty giờ tính theo tồn KHẢ DỤNG
          // (onHand trừ phần PI/luồng khác đã giữ chỗ - CUTTING_PROPOSAL, chuyển kho nội bộ, hoặc
          // chính nguồn này của 1 PI khác), KHÔNG dùng thẳng actualStock (tồn vật lý) như trước.
          // actualStock vẫn giữ nguyên Ý NGHĨA "tồn vật lý thật" để hiển thị/audit - không đổi field
          // này sang "khả dụng" (cùng idiom CuttingProposalsService.approve()).
          const available = await this.stockReservationsService.getAvailableQty(
            tx,
            warehouseId,
            materialId,
            actualStock,
            undefined,
            undefined,
            specKey,
          );
          // Phần đã xuất cho PI này (ownConsumedQty) và hàng của PI còn ở kho Phôi/Hàn xưởng cũ sẽ chuyển sang (inTransitQty,
          // rà soát 14/11 CK2) đã đáp ứng 1 phần nhu cầu - chỉ còn giữ chỗ / mua cho phần còn lại (consumeQty, xem nonSteelBuyQty).
          // % hao hụt khi mua (Material.purchaseWastePercentage, vd bao bì rách/lỗi lúc vận chuyển).
          // 2026-11-04 (V3-3): đệm trên TOÀN BỘ nhu cầu rồi mới trừ tồn khả dụng, xem
          // purchaseBuyQtyWithWaste. KHÔNG đụng required/consumeQty/reserveOrAdjust (giữ chỗ tồn kho
          // tính theo nhu cầu THẬT). null/0 -> buyQty = nhu cầu − tồn như trước.
          // 2026-10-10: mặc định luồng này GIỮ thập phân (vd kg sơn/dây) - CHỈ ceil lên nguyên khi
          // Admin chủ động ép qua Material.purchaseRoundUp=true (vd Đinh/Vis/Nút - không mua được
          // số lẻ). Tri-state: null/false đều giữ thập phân, chỉ true mới ceil - xem schema.prisma.
          // Công thức nằm ở nonSteelBuyQty (dùng chung với đường xem trước của màn duyệt lệnh).
          const wastePct = material.purchaseWastePercentage?.toNumber() ?? 0;
          const { consumeQty, buyQty, shortQty } = nonSteelBuyQty({
            required,
            available,
            ownConsumedQty: own.ownConsumedQty,
            inTransitQty: own.inTransitQty,
            wastePct,
            purchaseRoundUp: material.purchaseRoundUp,
            defaultRoundUp: false,
            countable: isCountableMaterial(material, units),
          });
          computed.push({
            materialId,
            materialIdStr,
            spec: specKey || null,
            required,
            actualStock,
            buyQty,
            shortQty,
            appliedWastePct: wastePct,
            warehouseCode: realWarehouseByMaterial.get(materialIdStr)!.code,
            receiveWarehouseCode: receiveWarehouseByMaterial.get(materialIdStr) ?? null,
            stale: !neededBySpec.has(specKey),
          });
          // Giữ chỗ ĐÚNG phần tồn đã dùng để che phủ demand - PI khác tính sau sẽ thấy phần này qua
          // getAvailableQty(), không đọc trùng actualStock nữa (xem doc comment enum refType).
          // consumeQty=0 là hợp lệ (đưa giữ chỗ cũ về 0 nếu demand giảm xuống 0 giữa 2 lần tính lại).
          // Số giữ chỗ gồm cả phần dòng này đã tiêu (sàn) - reserveOrAdjust không cho xuống dưới sàn.
          if (opts.lowerOnly) continue;
          await this.stockReservationsService.reserveOrAdjust(tx, {
            warehouseId,
            materialId,
            qty: own.sourceConsumedQty + consumeQty,
            refType: StockReservationRefType.CONSUMABLE_MATERIAL_PURCHASE,
            refId: piBigId.toString(),
            productionInvoiceId: piBigId,
            spec: specKey,
          });
        }
      }

      // Đề xuất "còn mở" của PI đã tìm + khoá ở ĐẦU transaction (`proposal`, xem trên). Không lọc theo sourceType - proposal.
      // sourceType chỉ còn ý nghĩa "nguồn đầu tiên tạo ra nó", không mô tả đủ nội dung nếu đề xuất đã được gộp thêm từ nguồn
      // khác; không lọc NEW (2026-08-25: rollup rời NEW sớm hơn hẳn khi state machine chuyển xuống cấp item).
      if (!proposal) {
        if (opts.lowerOnly) return [];
        if (opts.shortClosedMaterialIds && computed.every((c) => c.buyQty === 0)) return [];
        createdProposal = true;
        proposal = await tx.purchaseProposal.create({
          data: {
            sourceType: PurchaseProposalSource.CONSUMABLE_AUTO_CALC,
            productionInvoiceId: piBigId,
            warehouseCode: computed[0].warehouseCode,
            items: {
              // Quy cách bỏ (chỉ cần nhả hàng) không có gì để mua - không tạo dòng số 0.
              create: computed
                .filter((c) => !c.stale)
                .map((c) => ({
                  materialId: c.materialId,
                  spec: c.spec,
                  buyQty: c.buyQty,
                  actualStock: c.actualStock,
                  appliedWastePct: c.appliedWastePct,
                  requiredQty: c.required,
                  receiveWarehouseCode: c.receiveWarehouseCode,
                  status: c.buyQty === 0 ? PurchaseProposalStatus.PURCHASED : undefined,
                  purchasedAt: c.buyQty === 0 ? new Date() : undefined,
                })),
            },
          },
          include: { items: true },
        });
      } else {
        // Gom MỌI dòng của cùng khoá (vật tư, quy cách) - dòng đã ký (PURCHASING), chưa ký, PURCHASED cùng tồn tại được
        // (vd dòng đã ký + dòng NEW cho phần thêm). `planPurchaseRecompute` quyết định ghi dòng nào (nghiệp vụ 07/11):
        // dòng ĐÃ ký giữ nguyên, dòng chưa ký bỏ orderQty khi nhu cầu giảm. Khoá theo (vật tư, quy cách): nệm khác quy cách
        // giữa các SKU là các dòng mua RIÊNG (2026-10-23).
        const itemKey = (materialId: bigint | string, spec: string | null) =>
          `${materialId}|${spec?.trim() ?? ''}`;
        const itemsByKey = new Map<string, (typeof proposal.items)[number][]>();
        for (const it of sortItemsById(proposal.items)) {
          const key = itemKey(it.materialId, it.spec);
          const list = itemsByKey.get(key);
          if (list) list.push(it);
          else itemsByKey.set(key, [it]);
        }
        const claimedItemIds = new Set<bigint>();
        const detachedOrderIds: (bigint | null | undefined)[] = []; // MUA5 19/11
        // Quy cách còn cần tính trước (được lấy lại dòng của quy cách bỏ), quy cách bỏ hạ sau cùng trên các dòng còn lại.
        const stale = computed.filter((c) => c.stale);
        for (const c of [...computed.filter((x) => !x.stale), ...stale]) {
          const own = itemsByKey.get(itemKey(c.materialIdStr, c.spec)) ?? [];
          let group = own.filter((it) => !claimedItemIds.has(it.id));
          if (group.length === 0 && !c.stale) {
            // Quy cách của dòng định mức vừa đổi (vd Admin sửa/nạp lại định mức): tái dùng dòng CHƯA ký của 1 quy cách bỏ, thay vì
            // để lại dòng cũ với số lượng lỗi thời. Quy cách cũ có nhiều dòng (24/12/2026) thì đổi hết, sót dòng nào là mua cả quy
            // cách cũ. Dòng ĐÃ ký vẫn là hàng quy cách cũ, không tính cho quy cách mới (25/12/2026: tính vào là mua thiếu).
            for (const s of stale) {
              if (s.materialId !== c.materialId) continue;
              group = (itemsByKey.get(itemKey(s.materialIdStr, s.spec)) ?? []).filter(
                (it) => !it.sharedPool && isUnsignedStatus(it.status) && !claimedItemIds.has(it.id),
              );
              if (group.length > 0) break;
            }
            if (group.length > 1) {
              await tx.purchaseProposalItem.updateMany({
                where: { id: { in: group.map((it) => it.id) } },
                data: { spec: c.spec },
              });
            }
          }
          if (group.length === 0 && c.stale) continue;
          for (const it of group) claimedItemIds.add(it.id);
          const material = materialById.get(c.materialIdStr)!;
          const wholeUnits = buysWholeAfterPending(material.purchaseRoundUp, c.shortQty);
          const plan = planPurchaseRecompute(
            group.map(toRecomputeItem),
            wholeUnits ? c.shortQty : c.buyQty,
            {
              ...opts,
              countable: isCountableMaterial(material, units),
              shortQty: c.shortQty,
              wholeUnits,
            },
          );
          await applySignedLowering(tx, plan.signedLower, {
            lines: group,
            computed: {
              actualStock: c.actualStock,
              appliedWastePct: c.appliedWastePct,
              requiredQty: c.required,
            },
          });
          detachedOrderIds.push(...(await applyOtherUnsignedWrites(tx, plan.otherUpdates, group)));
          if (plan.update) {
            const updateItemId = plan.update.itemId;
            const line = group.find((i) => i.id === updateItemId);
            if (plan.update.toPurchased) detachedOrderIds.push(line?.supplierOrderId);
            await tx.purchaseProposalItem.update({
              where: { id: plan.update.itemId },
              data: {
                spec: c.spec,
                buyQty: plan.update.buyQty,
                ...lineBasisOf(line, plan.update.buyQty, {
                  actualStock: c.actualStock,
                  appliedWastePct: c.appliedWastePct,
                  requiredQty: c.required,
                }),
                receiveWarehouseCode: c.receiveWarehouseCode,
                ...(plan.update.clearOrderQty ? { orderQty: null } : {}),
                // Đủ tồn: đóng dòng và rời khỏi đơn đặt hàng nháp nếu đang nằm trong đơn (13/11/2026).
                ...(plan.update.toPurchased
                  ? {
                      status: PurchaseProposalStatus.PURCHASED,
                      purchasedAt: new Date(),
                      supplierOrderId: null,
                    }
                  : {}),
              },
            });
          }
          if (plan.create) {
            await tx.purchaseProposalItem.create({
              data: {
                proposalId: proposal.id,
                materialId: c.materialId,
                spec: c.spec,
                buyQty: plan.create.buyQty,
                actualStock: c.actualStock,
                appliedWastePct: c.appliedWastePct,
                requiredQty: c.required,
                receiveWarehouseCode: c.receiveWarehouseCode,
                status: plan.create.toPurchased ? PurchaseProposalStatus.PURCHASED : undefined,
                purchasedAt: plan.create.toPurchased ? new Date() : undefined,
              },
            });
          }
          recomputeEvents.push({ ...eventFromPlan(c.materialId, plan), spec: c.spec });
        }
        await cancelEmptiedDraftOrders(tx, detachedOrderIds);
      }

      await recomputeProposalStatus(tx, proposal.id);
      proposal = await tx.purchaseProposal.findUniqueOrThrow({
        where: { id: proposal.id },
        include: { items: true },
      });

      return computed
        .filter((c) => !c.stale)
        .map(
          (c) =>
            new ConsumableMaterialPurchaseResultDto({
              materialId: c.materialIdStr,
              materialCode: materialById.get(c.materialIdStr)!.code,
              required: c.required,
              actualStock: c.actualStock,
              buyQty: c.buyQty,
              purchaseProposalId: proposal.id.toString(),
              purchaseProposalStatus: proposal.status,
            }),
        );
    }, PURCHASE_TX_OPTIONS);

    await emitPurchaseRecomputeNotifications(
      this.prisma,
      this.notifications,
      piBigId,
      recomputeEvents,
    );
    const proposalId = results[0]?.purchaseProposalId;
    if (proposalId && (createdProposal || !opts.shortClosedMaterialIds) && !opts.lowerOnly) {
      await notifyPurchaseProposalCreated(this.prisma, this.notifications, BigInt(proposalId));
    }

    return results;
  }

  /**
   * Kho thật + kho nhận của từng vật tư cho PI (tách ra từ computeAndUpsertProposals để đường xem trước dùng đúng cùng luật kho,
   * không đổi hành vi). Chỉ ĐỌC kho / vật tư, không khoá.
   */
  private async resolveRealWarehouses(
    piBigId: bigint,
    requiredByMaterial: Map<string, number>,
    chosenWarehouseByMaterial: Map<string, string>,
    materialById: Map<string, MaterialWithWarehouse>,
  ): Promise<{
    realWarehouseByMaterial: Map<string, { id: bigint; code: string }>;
    receiveWarehouseByMaterial: Map<string, string>;
  }> {
    // Kho nhận GHI ĐÈ (2026-09-04, xác nhận lại nghiệp vụ với user sau khi phát hiện qua test
    // sống): CHỈ áp dụng cho vật tư mà kho MẶC ĐỊNH của nó (Material.warehouseId) đã sẵn thuộc họ
    // "thanh-pham" (vd Bì zipper/Nhãn/Bao nylon - xem Admin > Vật tư, nhiều dòng gán sẵn "Kho
    // thành phẩm" gốc) - đổi sang ĐÚNG instance QLSX đã chọn cho PI này (vd "Kho thành phẩm 2")
    // thay vì luôn rơi về kho gốc cứng. KHÔNG áp dụng cho vật tư mặc định về vat-tu-tp/phoi-son-han
    // (vd Nút vặn/Dây/Đinh/Sắt) - nhóm này BẮT BUỘC phải nằm ở kho trung chuyển để bước Đóng gói
    // (PackagingIssuesService, do thủ kho vat-tu-tp thao tác) lấy ra kết hợp với mảnh - ghi đè
    // nhóm này sẽ khiến Đóng gói không tìm thấy vật tư (đã test sống, tồn kho khả dụng báo 0/thiếu
    // dù hàng đã về công ty, chỉ là về sai kho không ai lấy ra được).
    const receiveWarehouseByMaterial = new Map<string, string>();
    for (const [materialIdStr, chosenWarehouseCode] of chosenWarehouseByMaterial) {
      const material = materialById.get(materialIdStr);
      if (material?.warehouse && warehouseFamilyOf(material.warehouse.code) === 'thanh-pham') {
        receiveWarehouseByMaterial.set(materialIdStr, chosenWarehouseCode);
      }
    }
    // Đợt 7 (chia 9 kho): vật tư Hàn (dây hàn, CO2, tán rút...) của lệnh xưởng Phước An tồn/giữ chỗ/nhập ở kho Hàn Phước
    // An - kho thật khác kho mặc định thì cũng ghi vào receiveWarehouseCode.
    const realWarehouseByMaterial = new Map<string, { id: bigint; code: string }>();
    const resolver = new WorkshopWarehouseResolver(this.prisma);
    // 13/11/2026: vật tư đóng gói nhận về kho thành phẩm QLSX chọn (receiveWarehouseCode ở trên) thì tồn + giữ chỗ cũng
    // phải đọc ở ĐÚNG kho đó - trước đây vẫn đọc kho thành phẩm mặc định nên hàng dư đã về "Kho thành phẩm 2" không được
    // trừ ở lần tính sau (mua lặp).
    const chosenTpCodes = [...new Set(receiveWarehouseByMaterial.values())];
    const chosenTpByCode = new Map(
      (
        await this.prisma.warehouse.findMany({
          where: { code: { in: chosenTpCodes } },
          select: { id: true, code: true },
        })
      ).map((w) => [w.code, w]),
    );
    for (const materialIdStr of requiredByMaterial.keys()) {
      const material = materialById.get(materialIdStr)!;
      const chosenTp = chosenTpByCode.get(receiveWarehouseByMaterial.get(materialIdStr) ?? '');
      if (chosenTp) {
        realWarehouseByMaterial.set(materialIdStr, { id: chosenTp.id, code: chosenTp.code });
        continue;
      }
      const real = await resolver.resolveSupplyForPi(material.warehouse!, piBigId);
      realWarehouseByMaterial.set(materialIdStr, { id: real.id, code: real.code });
      if (real.id !== material.warehouse!.id && !receiveWarehouseByMaterial.has(materialIdStr)) {
        receiveWarehouseByMaterial.set(materialIdStr, real.code);
      }
    }
    return { realWarehouseByMaterial, receiveWarehouseByMaterial };
  }

  /**
   * XEM TRƯỚC (việc 1 gói màn Sếp), CHỈ ĐỌC: nếu `orders` (lệnh thật + lệnh ảo của dòng chờ Giám đốc duyệt) được tính thì dòng mua
   * của nguồn tiêu hao sẽ ra sao. Cùng hàm đọc số với computeAndUpsertProposals (accumulateConsumableRequired, resolveRealWarehouses,
   * nonSteelBuyQty, planPurchaseRecompute qua previewNewBuyQty) nhưng KHÔNG khoá (không lockBusinessKey, không FOR UPDATE, không
   * co / ghi giữ chỗ, không ghi bảng nào). `ctx` dồn giữ chỗ ảo giữa các nguồn (đường ghi: piece -> tiêu hao -> công thức).
   * Vật tư chưa gắn kho -> cả nguồn thành lỗi (đường ghi cũng ném cho cả nguồn), không ném ra ngoài.
   */
  async previewDemand(
    piBigId: bigint,
    orders: DemandOrder[],
    ctx: PreviewContext,
  ): Promise<NonSteelSourcePreview> {
    const out: NonSteelSourcePreview = { lines: [], errors: [] };
    if (orders.length === 0) return out;
    const bomRevisionIds = [...new Set(orders.map((o) => o.bomRevisionId))];
    const demandData = await loadConsumableDemandData(this.prisma, bomRevisionIds);
    const excludedByOrder = await loadBomOptionExclusions(this.prisma, orders);
    const { requiredByMaterial, requiredBySpec, chosenWarehouseByMaterial, orderIdsByMaterial } =
      accumulateConsumableRequired(orders, demandData, excludedByOrder);
    if (requiredByMaterial.size === 0) return out;

    const materialIds = [...requiredByMaterial.keys()].map((id) => BigInt(id));
    const materialRows = await this.prisma.material.findMany({
      where: { id: { in: materialIds } },
      include: { warehouse: true, materialGroup: { select: { systemKey: true } } },
    });
    const units = await this.countableList();
    const materialById = new Map(materialRows.map((m) => [m.id.toString(), m]));
    for (const materialIdStr of requiredByMaterial.keys()) {
      const material = materialById.get(materialIdStr);
      if (!material?.warehouse) {
        out.errors.push({
          source: 'TIEU_HAO',
          message: missingWarehousePreviewMessage(material?.code, 'TIEU_HAO'),
          orderIds: [...(orderIdsByMaterial.get(materialIdStr) ?? [])],
        });
      }
    }
    if (out.errors.length > 0) return out;

    const { realWarehouseByMaterial } = await this.resolveRealWarehouses(
      piBigId,
      requiredByMaterial,
      chosenWarehouseByMaterial,
      materialById,
    );
    const orderedMaterialIds = [...materialIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const entries: {
      materialId: bigint;
      specKey: string;
      required: number;
      cell: PreviewCellInput;
    }[] = [];
    for (const materialId of orderedMaterialIds) {
      const materialIdStr = materialId.toString();
      const warehouseId = realWarehouseByMaterial.get(materialIdStr)!.id;
      const specEntries = [
        ...(
          requiredBySpec.get(materialIdStr) ??
          new Map([['', requiredByMaterial.get(materialIdStr)!]])
        ).entries(),
      ].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      for (const [specKey, required] of specEntries) {
        entries.push({
          materialId,
          specKey,
          required,
          cell: { warehouseId, materialId, spec: specKey },
        });
      }
    }
    const states = await loadPreviewCells(
      { db: this.prisma, stockReservations: this.stockReservationsService },
      ctx,
      {
        refType: StockReservationRefType.CONSUMABLE_MATERIAL_PURCHASE,
        productionInvoiceId: piBigId,
        cells: entries.map((e) => e.cell),
        sumAllSpecs: false,
      },
    );
    for (const e of entries) {
      const state = states.get(previewCellKey(e.cell))!;
      const material = materialById.get(e.materialId.toString())!;
      const countable = isCountableMaterial(material, units);
      const { consumeQty, buyQty, shortQty } = nonSteelBuyQty({
        required: e.required,
        available: state.available,
        ownConsumedQty: state.ownConsumedQty,
        inTransitQty: state.inTransitQty,
        wastePct: material.purchaseWastePercentage?.toNumber() ?? 0,
        purchaseRoundUp: material.purchaseRoundUp,
        defaultRoundUp: false,
        countable,
      });
      ctx.hold(e.cell.warehouseId, e.materialId, e.specKey, consumeQty);
      out.lines.push({
        materialId: e.materialId,
        spec: e.specKey || null,
        source: 'TIEU_HAO',
        warehouseId: e.cell.warehouseId,
        needQty: e.required,
        availableQty: nonSteelUsableQty(state),
        buyQty: previewNewBuyQty(
          ctx,
          e.materialId,
          e.specKey,
          buysWholeAfterPending(material.purchaseRoundUp, shortQty) ? shortQty : buyQty,
          { countable, wholeUnits: buysWholeAfterPending(material.purchaseRoundUp, shortQty) },
        ),
        orderIds: [...(orderIdsByMaterial.get(e.materialId.toString()) ?? [])],
        note: null,
      });
    }
    return out;
  }
}
