/**
 * Phần "ĐỌC SỐ" dùng chung của 3 nguồn mua ngoài sắt (vật tư tiêu hao, vật tư thành phẩm theo mảnh / công thức, tồn chung).
 * Việc 1 gói màn Sếp (10/12/2026): màn duyệt lệnh của Giám đốc hiện "nếu duyệt thì phải mua thêm bao nhiêu" bằng ĐÚNG công thức
 * của đường ghi - nên phần tính nằm ở đây, đường ghi (ConsumableMaterialPurchaseService, PieceMaterialYieldPurchaseService,
 * MaterialYieldRecipePurchaseService) gọi sau khi khoá như cũ, đường xem trước gọi KHÔNG khoá. Không viết công thức thứ hai.
 *
 * Hàm thuần (không đọc DB) ở đầu file; phần đọc DB chỉ-đọc (không khoá, không ghi) ở cuối file.
 */
import {
  MfgStage,
  PurchaseProposalStatus,
  ReservationStatus,
  StockReservationRefType,
  SteelSubGroup,
} from '../../generated/prisma/client';
import {
  planPurchaseRecompute,
  sortItemsById,
  toRecomputeItem,
} from '../../common/utils/purchase-recompute.util';
import { purchaseBuyQtyWithWaste } from '../../common/utils/purchase-waste.util';
import { isTinyShortage, roundUpQty } from '../../common/utils/countable-unit.util';
import type { OwnGoodsSupply } from '../../common/utils/own-goods-supply.util';
import type { PrismaServiceType } from '../../prisma/prisma.service';
import { loadBomOptionExclusions } from '../bom-revisions/bom-option.util';
import {
  remainingSharedDemand,
  type SharedPieceLine,
} from '../material-yield-recipes/shared-pool.util';
import {
  StockReservationsService,
  isInTransitWarehouse,
} from '../stock/stock-reservations.service';

// ─── Kiểu dùng chung ────────────────────────────────────────────────────────

/**
 * 1 "lệnh SX" đầu vào của phép tính nhu cầu: ProductionOrder thật (đã duyệt) hoặc lệnh ẢO của dòng đang chờ Giám đốc duyệt
 * (xem trước; id ảo = −id dòng SKU để không đụng id lệnh thật). Cùng hình với ProductionOrder nên `loadBomOptionExclusions` dùng được.
 */
export interface DemandOrder {
  id: bigint;
  bomRevisionId: bigint;
  quantity: number;
  wireMaterialId: bigint | null;
  cushionMaterialId: bigint | null;
  /** Kho thành phẩm QLSX chọn cho dòng SKU (ProductionInvoiceItem.warehouseCode). */
  warehouseCode: string | null;
}

type Num = { toNumber(): number };

/** Nguồn mua ngoài sắt: TIEU_HAO = vật tư tiêu hao phẳng; VAT_TU_TP = vật tư thành phẩm (theo mảnh + công thức theo lệnh); TON_CHUNG = chốt / pat. */
export type NonSteelSource = 'TIEU_HAO' | 'VAT_TU_TP' | 'TON_CHUNG';

export const NON_STEEL_SOURCE_LABEL: Record<NonSteelSource, string> = {
  TIEU_HAO: 'vật tư tiêu hao',
  VAT_TU_TP: 'vật tư thành phẩm',
  TON_CHUNG: 'tồn chung (chốt, pat)',
};

/** 1 dòng "nếu duyệt thì dòng mua sẽ là" của xem trước (kể cả buyQty = 0 - người gọi lọc). */
export interface NonSteelPreviewLine {
  materialId: bigint;
  /** Quy cách riêng của dòng mua (chỉ nệm) - null = không có. */
  spec: string | null;
  source: NonSteelSource;
  warehouseId: bigint;
  /** Nhu cầu (chưa tính hao mua). */
  needQty: number;
  /** "Có thể dùng" = tồn khả dụng + phần lệnh đã xuất + hàng đang chuyển từ xưởng cũ (+ hàng đang về với tồn chung). */
  availableQty: number;
  buyQty: number;
  /** Id lệnh (thật hoặc ảo âm) góp nhu cầu vào dòng này. */
  orderIds: string[];
  /** Ghi chú hiển thị (vd dòng tồn chung: số là của cả xưởng); null = không. */
  note: string | null;
}

export interface NonSteelPreviewError {
  source: NonSteelSource;
  message: string;
  /** Id lệnh (thật hoặc ảo âm) liên quan - rỗng = cả nguồn. */
  orderIds: string[];
}

export interface NonSteelSourcePreview {
  lines: NonSteelPreviewLine[];
  errors: NonSteelPreviewError[];
}

/** Câu lỗi "vật tư chưa gắn kho" của đường xem trước (đường ghi ném BadRequest với câu riêng, giữ nguyên). */
export function missingWarehousePreviewMessage(
  materialLabel: string | null | undefined,
  source: NonSteelSource,
): string {
  return `Vật tư ${materialLabel ?? '(không rõ mã)'} chưa được cấu hình Kho - duyệt xong sẽ không tạo được dòng mua ${NON_STEEL_SOURCE_LABEL[source]} cho lệnh này`;
}

// ─── Tuỳ chọn của lượt tính lại ─────────────────────────────────────────────

export interface NonSteelRecomputeOptions {
  /** Huỷ lệnh theo SKU (23/11/2026): hạ buyQty dòng đã ký xuống nhu cầu mới, xem planSignedLowering. */
  lowerSignedOnDrop?: boolean;
  /**
   * Lượt có thể phải hạ dòng mua (huỷ SKU, nạp lại định mức, nút "Tạo lại dòng mua ngoài sắt"). Luồng công thức chỉ hạ nguyên liệu
   * hết nhu cầu ở các lượt này: vật tư ra không giữ chỗ theo lệnh nên lượt thường mà hạ thì 2 lệnh cùng trông vào một phần hàng.
   */
  dropUnneeded?: boolean;
  /**
   * "Đóng phần thiếu" (24/12/2026): chỉ tính lại các vật tư vừa đóng của lệnh (nhanh, không đổi dòng của vật tư khác); không tạo đề
   * xuất rỗng khi đã đủ hàng; đề xuất đang mở thì không báo lại "Đề xuất mua mới" (chỉ báo khi phải mở đề xuất mới).
   */
  shortClosedMaterialIds?: readonly bigint[];
  /**
   * "Thay phiếu" (25/12/2026): các dòng đã ký của đơn đang sửa, sắp về chờ duyệt. Số cần tính lại cả tăng lẫn giảm như dòng chưa ký, số
   * đã ký giữ ở orderQty; dòng đã ký ở đơn khác để nguyên.
   */
  reopenItemIds?: readonly bigint[];
  /**
   * Huỷ SKU khi mọi SKU còn lại đã Kết thúc (25/12/2026): chỉ hạ dòng mua về nhu cầu của các SKU còn lại. Không tạo / tăng dòng và
   * không giữ chỗ: lệnh đã xong, không còn lần Kết thúc nào để nhả. Tồn chung của xưởng do lượt huỷ tính riêng.
   */
  lowerOnly?: boolean;
}

/** Vật tư có thuộc lượt tính lại này không (lượt thường: mọi vật tư). */
export function shortClosedFilter(
  opts: NonSteelRecomputeOptions,
): (materialId: bigint | string) => boolean {
  if (opts.shortClosedMaterialIds === undefined) return () => true;
  const ids = new Set(opts.shortClosedMaterialIds.map(String));
  return (materialId) => ids.has(materialId.toString());
}

// ─── Công thức số mua (một chỗ duy nhất cho 3 nguồn) ────────────────────────

/**
 * consumeQty = phần tồn đem giữ chỗ; buyQty = số cần mua (L3b, V3-3 04/11/2026):
 *   buyQty = nhu cầu × (1 + % hao mua) − (tồn khả dụng + phần lệnh đã xuất + hàng đang chuyển từ xưởng cũ)
 * rồi làm tròn lên theo `Material.purchaseRoundUp`: `defaultRoundUp = false` (vật tư tiêu hao: chỉ true mới ceil) hoặc
 * `true` (vật tư thành phẩm: chỉ false mới giữ thập phân).
 * 23/12/2026: hàng đếm (`countable`) hoặc vật tư làm tròn lên mà chỉ còn thiếu phần lố < 0,001 (cần 2,0001, đã có 2) thì coi là đủ,
 * không đẻ dòng mua 0,0001 (duyệt đơn sẽ làm tròn thành mua thừa 1). Hàng cân đo giữ nguyên số.
 * shortQty (24/12/2026) = buyQty TRƯỚC khi làm tròn lên, để `planPurchaseRecompute({ wholeUnits })` trừ phần chờ về rồi mới làm tròn.
 */
export function nonSteelBuyQty(args: {
  required: number;
  available: number;
  ownConsumedQty: number;
  inTransitQty: number;
  wastePct: number;
  purchaseRoundUp: boolean | null | undefined;
  defaultRoundUp: boolean;
  /** Vật tư tính theo đơn vị đếm (materialRoundsUp) mà số mua của từng lệnh vẫn giữ lẻ - chỉ dùng để bỏ phần thiếu < 0,001. */
  countable?: boolean;
}): { consumeQty: number; buyQty: number; shortQty: number } {
  const consumeQty = Math.min(
    Math.max(0, args.required - args.ownConsumedQty - args.inTransitQty),
    args.available,
  );
  const covered = args.available + args.ownConsumedQty + args.inTransitQty;
  const buyQtyRaw = purchaseBuyQtyWithWaste(args.required, covered, args.wastePct);
  const roundUp = args.defaultRoundUp
    ? args.purchaseRoundUp !== false
    : args.purchaseRoundUp === true;
  if ((roundUp || args.countable === true) && isTinyShortage(buyQtyRaw, covered)) {
    return { consumeQty, buyQty: 0, shortQty: 0 };
  }
  return { consumeQty, buyQty: roundUp ? roundUpQty(buyQtyRaw) : buyQtyRaw, shortQty: buyQtyRaw };
}

/** Số cây / tấm 1 lệnh cần cho 1 vật tư, chưa trừ cây đã xuất. */
export interface BarNeed {
  /** Để làm nốt phần hàng còn thiếu. */
  bars: number;
  /** Cả đời lệnh: cây đã thành hàng + cây làm nốt. */
  lifetimeBars: number;
}

/** Bỏ sai số số thực trước khi làm tròn lên (0,1 × 3 ÷ 0,3 không thành 2 cây). */
const ceilBars = (n: number): number => Math.ceil(Math.round(n * 1e6) / 1e6);

/**
 * Cộng 1 loại hàng (mảnh / vật tư ra) vào số cây cần. `missing` = còn phải làm, `made` = lệnh đã làm ra từ vật tư này (kể cả đã rời
 * kho); cả 2 tính theo đơn vị cắt ra. Mỗi cây chỉ cắt 1 loại hàng: cây cắt dở (làm ra 95, 1 cây ra 10) còn cho nốt 5.
 */
export function addBarNeed(
  acc: BarNeed,
  goods: { missing: number; made: number; perBar: number },
): void {
  const { missing, made, perBar } = goods;
  const usedBars = ceilBars(made / perBar);
  const comingFromCutBars = usedBars * perBar - made;
  acc.bars += ceilBars(missing / perBar);
  acc.lifetimeBars += usedBars + ceilBars(Math.max(0, missing - comingFromCutBars) / perBar);
}

/**
 * Nhu cầu đưa vào `nonSteelBuyQty` khi lệnh đã làm một phần (24/12/2026). `nonSteelBuyQty` trừ MỌI cây đã xuất cho lệnh, trong khi
 * hàng làm ra từ cây đó đã trừ ở `bars` rồi - không cộng trả thì trừ 2 lần (cần 100, xuất 60, đạt 60 mà mua thêm 0 thay vì 40).
 * Cộng trả tối đa số cây đã thành hàng: cây đã xuất mà chưa làm thì vẫn phủ nhu cầu.
 */
export function neededWithOwnOutput(need: BarNeed, ownConsumedQty: number): number {
  return Math.min(need.lifetimeBars, need.bars + ownConsumedQty);
}

/** Lệnh còn thiếu hàng thì % hao tính trên TOÀN BỘ nhu cầu (luật 04/11/2026); đã làm đủ hàng thì không mua phần hao nữa. */
export function wastePctToBuy(need: BarNeed, wastePct: number): number {
  return need.bars > 0 ? wastePct : 0;
}

/**
 * 2 nguồn mua theo cây / tấm (theo mảnh, công thức theo lệnh) mua số NGUYÊN, trừ vật tư "giữ số lẻ khi mua" (purchaseRoundUp =
 * false). Cùng luật với `defaultRoundUp: true` của `nonSteelBuyQty`; truyền vào `wholeUnits` của `planPurchaseRecompute` /
 * `previewNewBuyQty`, kèm `shortQty` (phần thiếu chưa làm tròn).
 */
export function yieldBuysWholeUnits(purchaseRoundUp: boolean | null | undefined): boolean {
  return purchaseRoundUp !== false;
}

/** "Có thể dùng" hiển thị = phần trừ vào nhu cầu trong công thức trên. */
export function nonSteelUsableQty(args: {
  available: number;
  ownConsumedQty: number;
  inTransitQty: number;
}): number {
  return args.available + args.ownConsumedQty + args.inTransitQty;
}

// ─── Nguồn 1: vật tư tiêu hao phẳng (ConsumableMaterialPurchaseService) ─────

export interface ConsumableDemandData {
  bomPieces: { bomRevisionId: bigint; pieceId: bigint; qtyPerUnit: number }[];
  pieceMaterialItems: {
    bomRevisionId: bigint;
    pieceId: bigint;
    materialId: bigint;
    qtyPerPiece: Num;
  }[];
  consumableBoms: { bomRevisionId: bigint; materialId: bigint; qtyPerUnit: Num }[];
  accessoryItems: {
    bomRevisionId: bigint;
    materialId: bigint;
    qtyPerUnit: Num;
    spec: string | null;
  }[];
}

type ConsumableDb = Pick<
  PrismaServiceType,
  'bomPiece' | 'pieceMaterialItem' | 'consumableBom' | 'bomAccessoryItem'
>;

/** Đọc định mức của các bản định mức cho nguồn tiêu hao (đường ghi và xem trước dùng chung đúng 4 truy vấn này). */
export async function loadConsumableDemandData(
  db: ConsumableDb,
  bomRevisionIds: bigint[],
): Promise<ConsumableDemandData> {
  const [bomPieces, pieceMaterialItems, consumableBoms, accessoryItems] = await Promise.all([
    db.bomPiece.findMany({ where: { bomRevisionId: { in: bomRevisionIds } } }),
    db.pieceMaterialItem.findMany({
      where: {
        bomRevisionId: { in: bomRevisionIds },
        // Loại trừ "vật tư thành phẩm" (vd chân nhôm, 2026-10-02) - vật tư này KHÔNG mua trực
        // tiếp từ NCC, nó TỰ SẢN XUẤT trong nhà từ 1 nguyên liệu khác (MaterialYieldRecipe,
        // piecesPerBar). Nhu cầu mua nguyên liệu ĐẦU VÀO của nó (vd thanh nhôm) đã được tính
        // riêng ở MaterialYieldRecipePurchaseService - giữ dòng này ở đây sẽ tạo thêm 1 đề xuất
        // SAI "mua thẳng chân nhôm" (không NCC nào bán) chồng lên đề xuất đúng, kế toán kép.
        // 2026-10-05 (bug thật, test sống PI-2026-001): Dây/Đinh/Tán rút/Nút nhựa có
        // steelSubGroup = NULL (không thuộc nhóm Sắt). Prisma `not` dịch thành `<> 'X'` - với NULL
        // SQL ra UNKNOWN nên các dòng này bị LOẠI NHẦM, toàn bộ định mức theo piece biến mất khỏi
        // đề xuất mua. Phải nói rõ "NULL cũng được giữ".
        OR: [
          { material: { steelSubGroup: null } },
          { material: { steelSubGroup: { not: SteelSubGroup.FINISHED_COMPONENT } } },
        ],
      },
    }),
    db.consumableBom.findMany({
      where: {
        bomRevisionId: { in: bomRevisionIds },
        stage: { in: [MfgStage.HAN, MfgStage.SON] },
      },
    }),
    db.bomAccessoryItem.findMany({ where: { bomRevisionId: { in: bomRevisionIds } } }),
  ]);
  return { bomPieces, pieceMaterialItems, consumableBoms, accessoryItems };
}

export interface ConsumableRequired {
  requiredByMaterial: Map<string, number>;
  /** Nhu cầu theo (vật tư, quy cách): quy cách riêng chỉ có ở nệm; khoá '' = không có quy cách riêng. */
  requiredBySpec: Map<string, Map<string, number>>;
  /** Kho thành phẩm QLSX chọn theo vật tư (lệnh cuối cùng chạm vật tư thắng, như cũ). */
  chosenWarehouseByMaterial: Map<string, string>;
  /** Id lệnh góp nhu cầu theo vật tư (để xem trước chỉ ra SKU nào). */
  orderIdsByMaterial: Map<string, Set<string>>;
}

/**
 * Nhu cầu vật tư tiêu hao phẳng của các lệnh: Dây/Đinh/Tán rút/Nút nhựa (theo từng mảnh, nhân SL mảnh/SKU), Sơn (phẳng, HAN/SON),
 * Phụ kiện/Bao bì (phẳng). `excludedByOrder` = loại dây/nệm lệnh không chọn (bom-option.util). Thứ tự cộng giữ nguyên như đường
 * ghi cũ để số thực y hệt.
 */
export function accumulateConsumableRequired(
  orders: readonly DemandOrder[],
  data: ConsumableDemandData,
  excludedByOrder: Map<string, Set<string>>,
): ConsumableRequired {
  const pieceQtyByRevPiece = new Map<string, number>(
    data.bomPieces.map((bp) => [`${bp.bomRevisionId}:${bp.pieceId}`, bp.qtyPerUnit]),
  );
  const requiredByMaterial = new Map<string, number>();
  const requiredBySpec = new Map<string, Map<string, number>>();
  const chosenWarehouseByMaterial = new Map<string, string>();
  const orderIdsByMaterial = new Map<string, Set<string>>();

  const addRequired = (
    materialId: bigint,
    qty: number,
    order: DemandOrder,
    spec?: string | null,
  ) => {
    const key = materialId.toString();
    requiredByMaterial.set(key, (requiredByMaterial.get(key) ?? 0) + qty);
    const bySpec = requiredBySpec.get(key) ?? new Map<string, number>();
    const specKey = spec?.trim() ?? '';
    bySpec.set(specKey, (bySpec.get(specKey) ?? 0) + qty);
    requiredBySpec.set(key, bySpec);
    const ids = orderIdsByMaterial.get(key) ?? new Set<string>();
    ids.add(order.id.toString());
    orderIdsByMaterial.set(key, ids);
    if (order.warehouseCode) chosenWarehouseByMaterial.set(key, order.warehouseCode);
  };

  for (const order of orders) {
    const excluded = excludedByOrder.get(order.id.toString()) ?? new Set<string>();
    // Dây/Đinh/Tán rút/Nút nhựa - PHẢI nhân thêm BomPiece.qtyPerUnit (SL mảnh/SKU) vì định mức
    // này gắn theo TỪNG PIECE, khác ConsumableBom/BomAccessoryItem phẳng theo cả lệnh.
    for (const pmi of data.pieceMaterialItems) {
      if (pmi.bomRevisionId !== order.bomRevisionId) continue;
      if (excluded.has(pmi.materialId.toString())) continue;
      const pieceQty = pieceQtyByRevPiece.get(`${order.bomRevisionId}:${pmi.pieceId}`);
      if (!pieceQty) continue; // piece không thuộc BOM của order này - bỏ qua, không throw
      addRequired(pmi.materialId, pieceQty * order.quantity * pmi.qtyPerPiece.toNumber(), order);
    }
    // Sơn (ConsumableBom, HAN/SON) - phẳng, không qua piece.
    for (const cb of data.consumableBoms) {
      if (cb.bomRevisionId !== order.bomRevisionId) continue;
      addRequired(cb.materialId, cb.qtyPerUnit.toNumber() * order.quantity, order);
    }
    // Phụ kiện/Bao bì (BomAccessoryItem) - phẳng, không qua piece.
    for (const item of data.accessoryItems) {
      if (item.bomRevisionId !== order.bomRevisionId) continue;
      if (excluded.has(item.materialId.toString())) continue;
      addRequired(item.materialId, item.qtyPerUnit.toNumber() * order.quantity, order, item.spec);
    }
  }
  return { requiredByMaterial, requiredBySpec, chosenWarehouseByMaterial, orderIdsByMaterial };
}

// ─── Nguồn 2: vật tư thành phẩm theo mảnh (PieceMaterialYieldPurchaseService) ─

export interface PieceRevisionGroup {
  revisionId: bigint;
  pieceKey: string;
  required: number;
  orderIds: Set<string>;
}

/**
 * Gộp nhu cầu theo (bản định mức, mảnh) qua mọi lệnh (L7 danh sách lỗi 16/11, 18/11: mỗi (bản, mảnh) tra định mức của CHÍNH bản
 * đó). Kết quả sắp theo id bản tăng dần.
 */
export function groupPieceRequiredByRevision(
  orders: readonly DemandOrder[],
  bomPieces: readonly { bomRevisionId: bigint; pieceId: bigint; qtyPerUnit: number }[],
): PieceRevisionGroup[] {
  const requiredByRevisionPiece = new Map<string, PieceRevisionGroup>();
  for (const order of orders) {
    for (const bp of bomPieces) {
      if (bp.bomRevisionId !== order.bomRevisionId) continue;
      const pieceKey = bp.pieceId.toString();
      const key = `${bp.bomRevisionId}:${pieceKey}`;
      const cur = requiredByRevisionPiece.get(key) ?? {
        revisionId: bp.bomRevisionId,
        pieceKey,
        required: 0,
        orderIds: new Set<string>(),
      };
      cur.required += bp.qtyPerUnit * order.quantity;
      cur.orderIds.add(order.id.toString());
      requiredByRevisionPiece.set(key, cur);
    }
  }
  return [...requiredByRevisionPiece.values()].sort((a, b) =>
    a.revisionId < b.revisionId ? -1 : a.revisionId > b.revisionId ? 1 : 0,
  );
}

export interface PieceBarsNeeded extends BarNeed {
  requiredPieces: number;
  /** Mảnh đã có cho lệnh: đã rời kho + còn trong kho dùng được. */
  onHandPieces: number;
  piecesPerBar: number;
  orderIds: Set<string>;
}

/**
 * Số cây / tấm cần theo vật tư: mảnh còn trong kho (theo MẢNH) chia lần lượt cho từng nhóm (bản, mảnh) theo thứ tự id bản; phần còn
 * thiếu nhân qtyPerPiece rồi chia piecesPerBar, làm tròn lên. `groups` đã sắp theo id bản (groupPieceRequiredByRevision).
 * `supply` = ProductionBatchesService.getPieceSupply; định mức phải có cả các bản trong `supply.made` (SKU đã huỷ).
 */
export function accumulatePieceBarsNeeded(
  groups: readonly PieceRevisionGroup[],
  yieldsByRevisionPiece: Map<
    string,
    { materialId: bigint; qtyPerPiece: number | null; piecesPerBar: number }[]
  >,
  supply: { usable: Map<string, number>; taken: Map<string, number>; made: Map<string, number> },
): Map<string, PieceBarsNeeded> {
  const usableLeft = new Map(supply.usable);
  const barsNeededByMaterial = new Map<string, PieceBarsNeeded>();
  const counted = new Set<string>();
  for (const { revisionId, pieceKey, required, orderIds } of groups) {
    const key = `${revisionId}:${pieceKey}`;
    const yieldRows = yieldsByRevisionPiece.get(key);
    if (!yieldRows?.length) continue; // Piece chưa khai định mức nguyên liệu - bỏ qua, không chặn PI.
    counted.add(key);

    const notTaken = Math.max(0, required - (supply.taken.get(key) ?? 0));
    const fromStock = Math.min(usableLeft.get(pieceKey) ?? 0, notTaken);
    usableLeft.set(pieceKey, (usableLeft.get(pieceKey) ?? 0) - fromStock);
    const missing = notTaken - fromStock;
    // missing (mảnh còn thiếu) áp dụng ĐẦY ĐỦ cho TỪNG dòng Tự tính của piece này - 1 piece có
    // 2 material Tự tính (vd Pat vừa cần Tấm sắt la vừa cần Sắt phi) nghĩa là CẢ HAI đều cần đủ
    // số lượng đó, không chia đôi ra.
    for (const yieldRow of yieldRows) {
      const materialKey = yieldRow.materialId.toString();
      const acc = barsNeededByMaterial.get(materialKey) ?? {
        bars: 0,
        lifetimeBars: 0,
        requiredPieces: 0,
        onHandPieces: 0,
        piecesPerBar: yieldRow.piecesPerBar,
        orderIds: new Set<string>(),
      };
      // Quy ra số miếng vật tư thành phẩm cần cắt (qtyPerPiece: số miếng lắp vào 1 mảnh) - PHẢI nhân trước khi chia piecesPerBar.
      const perPiece = yieldRow.qtyPerPiece ?? 1;
      addBarNeed(acc, {
        missing: missing * perPiece,
        made: (supply.made.get(key) ?? 0) * perPiece,
        perBar: yieldRow.piecesPerBar,
      });
      acc.requiredPieces += required;
      acc.onHandPieces += required - missing;
      for (const id of orderIds) acc.orderIds.add(id);
      barsNeededByMaterial.set(materialKey, acc);
    }
  }
  // Mảnh lệnh đã làm cho SKU đã huỷ: cây của nó đã dùng hết, không phủ được SKU còn lại.
  for (const [key, made] of supply.made) {
    if (counted.has(key)) continue;
    for (const y of yieldsByRevisionPiece.get(key) ?? []) {
      const acc = barsNeededByMaterial.get(y.materialId.toString());
      if (acc) {
        addBarNeed(acc, { missing: 0, made: made * (y.qtyPerPiece ?? 1), perBar: y.piecesPerBar });
      }
    }
  }
  return barsNeededByMaterial;
}

// ─── Nguồn 3a: công thức theo lệnh (chân nhôm...) - MaterialYieldRecipePurchaseService ─

/**
 * Σ vật tư ra (theo định mức, includeInWeaving) của các lệnh, theo vật tư ra. CHÚ Ý: bản này cho đường XEM TRƯỚC (lệnh ảo chưa có
 * ProductionOrder); đường ghi vẫn đọc qua MaterialYieldRecipesService.requiredOutputByMaterial (file ngoài phạm vi việc 1) -
 * cùng một phép tính, đã ghi chú để đổi đường ghi sang hàm này khi được phép sửa file đó.
 */
export function recipeOwnRequiredOutput(
  orders: readonly { bomRevisionId: bigint; quantity: number }[],
  lines: readonly {
    bomRevisionId: bigint;
    pieceId: bigint;
    materialId: bigint;
    qtyPerPiece: Num;
  }[],
  bomPieces: readonly { bomRevisionId: bigint; pieceId: bigint; qtyPerUnit: number }[],
): Map<string, number> {
  const requiredByMaterial = new Map<string, number>();
  const qtyPerUnitByRevisionPiece = new Map(
    bomPieces.map((bp) => [`${bp.bomRevisionId}:${bp.pieceId}`, bp.qtyPerUnit]),
  );
  const ordersByRevision = new Map<string, { quantity: number }[]>();
  for (const o of orders) {
    const key = o.bomRevisionId.toString();
    const arr = ordersByRevision.get(key) ?? [];
    arr.push({ quantity: o.quantity });
    ordersByRevision.set(key, arr);
  }
  for (const line of lines) {
    const qtyPerUnit = qtyPerUnitByRevisionPiece.get(`${line.bomRevisionId}:${line.pieceId}`);
    if (qtyPerUnit == null) continue;
    const ordersForRevision = ordersByRevision.get(line.bomRevisionId.toString()) ?? [];
    const totalQtyPerUnit = qtyPerUnit * line.qtyPerPiece.toNumber();
    const required = ordersForRevision.reduce((s, o) => s + totalQtyPerUnit * o.quantity, 0);
    const key = line.materialId.toString();
    requiredByMaterial.set(key, (requiredByMaterial.get(key) ?? 0) + required);
  }
  return requiredByMaterial;
}

/**
 * Số nguyên liệu vào cần theo từng vật tư vào (đường ghi và xem trước dùng chung). `recipes` = MỌI công thức cắt từ các vật tư vào đó,
 * kể cả công thức chỉ SKU đã huỷ dùng: cây đã cắt cho nó không phủ được SKU còn lại.
 */
export function recipeInputNeeds(
  requiredOutput: ReadonlyMap<string, number>,
  recipes: readonly { outputMaterialId: bigint; inputMaterialId: bigint; piecesPerBar: number }[],
  supply: ReadonlyMap<string, OwnGoodsSupply>,
): Map<string, BarNeed> {
  const byInput = new Map<string, BarNeed>();
  for (const r of recipes) {
    const inputKey = r.inputMaterialId.toString();
    const outputKey = r.outputMaterialId.toString();
    const goods = supply.get(outputKey) ?? { usable: 0, taken: 0, made: 0 };
    const acc = byInput.get(inputKey) ?? { bars: 0, lifetimeBars: 0 };
    addBarNeed(acc, {
      missing: Math.max(0, (requiredOutput.get(outputKey) ?? 0) - goods.taken - goods.usable),
      made: goods.made,
      perBar: r.piecesPerBar,
    });
    byInput.set(inputKey, acc);
  }
  return byInput;
}

// ─── Nguồn 3b: tồn chung (chốt, pat) ────────────────────────────────────────

/**
 * Nhu cầu CÒN LẠI của các lệnh ảo (chờ duyệt, chưa báo mảnh nào nên "đã tính" = 0) theo vật tư ra đã bật tồn chung; dùng đúng
 * `remainingSharedDemand` của đường ghi.
 */
export function virtualSharedPoolRemainingByOutput(
  orders: readonly { bomRevisionId: bigint; quantity: number }[],
  lines: readonly {
    bomRevisionId: bigint;
    pieceId: bigint;
    materialId: bigint;
    qtyPerPiece: Num;
  }[],
  bomPieces: readonly { bomRevisionId: bigint; pieceId: bigint; qtyPerUnit: number }[],
): Map<string, number> {
  const bomPieceByKey = new Map(bomPieces.map((b) => [`${b.bomRevisionId}:${b.pieceId}`, b]));
  const linesByRevision = new Map<string, (typeof lines)[number][]>();
  for (const l of lines) {
    const key = l.bomRevisionId.toString();
    const arr = linesByRevision.get(key) ?? [];
    arr.push(l);
    linesByRevision.set(key, arr);
  }
  const out = new Map<string, number>();
  for (const o of orders) {
    const byMaterial = new Map<string, SharedPieceLine[]>();
    for (const l of linesByRevision.get(o.bomRevisionId.toString()) ?? []) {
      const bp = bomPieceByKey.get(`${l.bomRevisionId}:${l.pieceId}`);
      if (!bp) continue;
      const key = l.materialId.toString();
      const arr = byMaterial.get(key) ?? [];
      arr.push({
        qtyPerPiece: l.qtyPerPiece.toNumber(),
        piecesPlanned: bp.qtyPerUnit * o.quantity,
        piecesCounted: 0,
      });
      byMaterial.set(key, arr);
    }
    for (const [materialKey, pieceLines] of byMaterial) {
      const remaining = remainingSharedDemand(pieceLines);
      if (remaining <= 0) continue;
      out.set(materialKey, (out.get(materialKey) ?? 0) + remaining);
    }
  }
  return out;
}

// ─── Đọc DB CHỈ ĐỌC cho xem trước (không khoá, không ghi) ───────────────────

type ReservationDb = Pick<PrismaServiceType, 'stockReservation' | 'warehouse' | 'stockQuant'>;

/** Dòng mua hiện có của đề xuất còn mở của lệnh (để xem trước tính phần MUA MỚI bằng đúng `planPurchaseRecompute`). */
export interface PreviewExistingItem {
  id: bigint;
  materialId: bigint;
  spec: string | null;
  status: PurchaseProposalStatus;
  buyQty: Num;
  orderQty: Num | null;
  receivedQty: Num;
  supplierOrderId: bigint | null;
  sharedPool: boolean | null;
}

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/**
 * Trạng thái dồn qua các nguồn của MỘT lần xem trước. Đường ghi chạy lần lượt piece -> tiêu hao -> tồn chung -> công thức theo
 * lệnh và nguồn sau thấy giữ chỗ nguồn trước vừa ghi; xem trước chạy cùng thứ tự và cộng dồn "giữ chỗ ảo" ở đây:
 * `hold` = phần tồn nguồn trước đem giữ (consumeQty); `shrunkRows` = dòng giữ chỗ của chính lệnh mà đường ghi sẽ co về phần đã
 * tiêu (mỗi dòng chỉ co 1 lần dù nhiều nguồn cùng đọc).
 */
export class PreviewContext {
  private readonly holds: { warehouseId: bigint; materialId: bigint; spec: string; qty: number }[] =
    [];
  private readonly shrunkRows = new Map<
    string,
    { warehouseId: bigint; materialId: bigint; spec: string; outstanding: number }
  >();

  constructor(readonly existingItems: readonly PreviewExistingItem[]) {}

  hold(warehouseId: bigint, materialId: bigint, spec: string, qty: number): void {
    if (qty > 0) this.holds.push({ warehouseId, materialId, spec, qty });
  }

  /** Ghi nhận dòng giữ chỗ sẽ bị co; trả true nếu là lần đầu thấy dòng này. */
  markShrunk(
    rowId: string,
    row: { warehouseId: bigint; materialId: bigint; spec: string; outstanding: number },
  ): boolean {
    if (this.shrunkRows.has(rowId)) return false;
    this.shrunkRows.set(rowId, row);
    return true;
  }

  /** Giữ chỗ ảo − phần giữ sẽ được co, ở (kho, vật tư[, quy cách]); `spec` undefined = mọi quy cách. Cộng vào "đã giữ" trong DB. */
  reservedDelta(warehouseId: bigint, materialId: bigint, spec?: string): number {
    const match = (r: { warehouseId: bigint; materialId: bigint; spec: string }) =>
      r.warehouseId === warehouseId &&
      r.materialId === materialId &&
      (spec === undefined || r.spec === spec);
    let delta = 0;
    for (const h of this.holds) if (match(h)) delta += h.qty;
    for (const s of this.shrunkRows.values()) if (match(s)) delta -= s.outstanding;
    return delta;
  }
}

export interface PreviewCellInput {
  warehouseId: bigint;
  materialId: bigint;
  /** Quy cách ('' = không có). Nguồn piece / công thức luôn ''. */
  spec: string;
}

export interface PreviewCellState {
  onHand: number;
  /** Tồn khả dụng như đường ghi thấy SAU khi co giữ chỗ của chính lệnh và sau giữ chỗ ảo của các nguồn trước. */
  available: number;
  ownConsumedQty: number;
  inTransitQty: number;
}

export const previewCellKey = (c: PreviewCellInput): string =>
  `${c.warehouseId}:${c.materialId}:${c.spec}`;

/**
 * Đọc HÀNG LOẠT (vài câu truy vấn cho cả nguồn, không theo từng vật tư) tồn + giữ chỗ cho các ô `cells`, CHỈ ĐỌC - bản không
 * khoá của `releaseOwnHoldsForRecompute` + `getAvailableQty` (cùng cách phân loại dòng giữ chỗ của chính lệnh: ở kho đang tính thì co
 * về phần đã tiêu; ở kho Phôi / Hàn cùng loại của xưởng khác thì coi là "đang chuyển"). Đổi cách phân loại ở hàm gốc thì phải đổi ở
 * đây (test đối chiếu AC-1.2 giữ hai bên khớp).
 *  - `sumAllSpecs`: true = tồn cộng mọi quy cách của vật tư (piece / công thức); false = đúng quy cách của ô (tiêu hao).
 * Tồn giữ nguyên phần lẻ (như đường ghi): chỉ làm tròn 1 lần ở số mua cuối.
 */
export async function loadPreviewCells(
  deps: {
    db: ReservationDb;
    stockReservations: Pick<StockReservationsService, 'getReservedQtyMap'>;
  },
  ctx: PreviewContext,
  args: {
    refType: StockReservationRefType;
    productionInvoiceId: bigint;
    cells: PreviewCellInput[];
    sumAllSpecs: boolean;
  },
): Promise<Map<string, PreviewCellState>> {
  const out = new Map<string, PreviewCellState>();
  if (args.cells.length === 0) return out;
  const warehouseIds = [...new Set(args.cells.map((c) => c.warehouseId))];
  const materialIds = [...new Set(args.cells.map((c) => c.materialId))];
  const refId = args.productionInvoiceId.toString();

  const [quants, ownRows, reservedMap] = await Promise.all([
    deps.db.stockQuant.findMany({
      where: { warehouseId: { in: warehouseIds }, materialId: { in: materialIds } },
      select: { warehouseId: true, materialId: true, spec: true, qty: true },
    }),
    deps.db.stockReservation.findMany({
      where: {
        productionInvoiceId: args.productionInvoiceId,
        materialId: { in: materialIds },
        OR: [
          { refType: args.refType, refId },
          { refType: StockReservationRefType.PRODUCTION_INVOICE },
        ],
      },
      select: {
        id: true,
        refType: true,
        refId: true,
        warehouseId: true,
        materialId: true,
        spec: true,
        quantity: true,
        consumedQty: true,
        stockLengthMm: true,
        status: true,
      },
      orderBy: { id: 'asc' },
    }),
    deps.stockReservations.getReservedQtyMap(args.cells),
  ]);
  const warehouses = await deps.db.warehouse.findMany({
    where: { id: { in: [...new Set([...warehouseIds, ...ownRows.map((r) => r.warehouseId)])] } },
    select: { id: true, kind: true, workshopId: true },
  });
  const whById = new Map(warehouses.map((w) => [w.id.toString(), w]));

  for (const cell of args.cells) {
    const here = whById.get(cell.warehouseId.toString());
    const onHand = quants
      .filter(
        (q) =>
          q.warehouseId === cell.warehouseId &&
          q.materialId === cell.materialId &&
          (args.sumAllSpecs || q.spec === cell.spec),
      )
      .reduce((sum, q) => sum + q.qty.toNumber(), 0);

    let ownConsumedQty = 0;
    let inTransitQty = 0;
    for (const r of ownRows) {
      if (r.materialId !== cell.materialId || r.spec !== cell.spec) continue;
      const consumed = r.consumedQty.toNumber();
      const quantity = r.quantity.toNumber();
      ownConsumedQty += consumed;
      if (r.status === ReservationStatus.RELEASED) continue;
      const atHere = r.warehouseId === cell.warehouseId;
      if (!atHere && isInTransitWarehouse(here, whById.get(r.warehouseId.toString()))) {
        inTransitQty += Math.max(0, quantity - consumed);
        continue;
      }
      if (atHere && r.stockLengthMm === 0) {
        ctx.markShrunk(r.id.toString(), {
          warehouseId: r.warehouseId,
          materialId: r.materialId,
          spec: r.spec,
          outstanding: Math.max(0, quantity - consumed),
        });
      }
    }
    const reserved = StockReservationsService.reservedFor(
      reservedMap,
      cell.warehouseId,
      cell.materialId,
      cell.spec,
      0,
    );
    const reservedAfter = Math.max(
      0,
      reserved + ctx.reservedDelta(cell.warehouseId, cell.materialId, cell.spec),
    );
    out.set(previewCellKey(cell), {
      onHand,
      // Cùng cách làm tròn / kẹp 0 của getAvailableQty.
      available: Math.max(0, Math.round((onHand - reservedAfter) * 1e4) / 1e4 + 0),
      ownConsumedQty: round4(ownConsumedQty),
      inTransitQty: round4(inTransitQty),
    });
  }
  return out;
}

/**
 * Số MUA MỚI khi duyệt của (vật tư[, quy cách]) = kết quả của `planPurchaseRecompute` (đúng hàm đường ghi dùng) trên các dòng mua
 * hiện có của lệnh: dòng ĐÃ ký còn chờ về được trừ, chỉ tính phần vượt. Không có dòng nào thì bằng cả số cần mua.
 * `spec` undefined = khớp theo vật tư (piece / công thức); có giá trị ('' = không quy cách) = khớp theo (vật tư, quy cách) (tiêu hao).
 */
export function previewNewBuyQty(
  ctx: PreviewContext,
  materialId: bigint,
  spec: string | undefined,
  newBuyQty: number,
  opts: { countable?: boolean; wholeUnits?: boolean } = {},
): number {
  const group = sortItemsById(
    ctx.existingItems.filter(
      (it) =>
        it.materialId === materialId && (spec === undefined || (it.spec?.trim() ?? '') === spec),
    ),
  );
  return planPurchaseRecompute(group.map(toRecomputeItem), newBuyQty, opts).needQty;
}

/** Đề xuất còn mở của lệnh (đường ghi: `findOpenProposalForRecompute`, ở đây không khoá) -> các dòng mua hiện có. */
export async function loadPreviewExistingItems(
  db: Pick<PrismaServiceType, 'purchaseProposal'>,
  productionInvoiceId: bigint,
): Promise<PreviewExistingItem[]> {
  const proposal = await db.purchaseProposal.findFirst({
    where: { productionInvoiceId, status: { not: PurchaseProposalStatus.PURCHASED } },
    orderBy: { id: 'asc' },
    select: {
      items: {
        select: {
          id: true,
          materialId: true,
          spec: true,
          status: true,
          buyQty: true,
          orderQty: true,
          receivedQty: true,
          supplierOrderId: true,
          sharedPool: true,
        },
      },
    },
  });
  return proposal?.items ?? [];
}

/** ProductionOrder thật (kèm `productionInvoiceItem.warehouseCode`) -> lệnh đầu vào của phép tính nhu cầu. */
export function toDemandOrder(order: {
  id: bigint;
  bomRevisionId: bigint;
  quantity: number;
  wireMaterialId: bigint | null;
  cushionMaterialId: bigint | null;
  productionInvoiceItem?: { warehouseCode: string | null } | null;
}): DemandOrder {
  return {
    id: order.id,
    bomRevisionId: order.bomRevisionId,
    quantity: order.quantity,
    wireMaterialId: order.wireMaterialId,
    cushionMaterialId: order.cushionMaterialId,
    warehouseCode: order.productionInvoiceItem?.warehouseCode ?? null,
  };
}

/**
 * Tập id vật tư mà từng NHÓM lệnh (khoá = mã nhóm, thường là id lệnh PI) có dùng ở 4 nguồn mua ngoài sắt (tiêu hao, vật tư thành
 * phẩm theo mảnh, công thức theo lệnh, tồn chung - 2 nguồn cuối là vật tư VÀO). Đọc định mức của MỌI nhóm trong một lượt (không
 * tính tồn) - để xem trước chỉ ra "lệnh khác đang chờ duyệt cùng dùng vật tư này" (`otherPendingLenhCodes`).
 * `withRecipes: false`: chỉ tiêu hao và theo mảnh, bỏ 2 nguồn theo công thức.
 */
export async function loadMaterialIdsUsedByOrders(
  db: ConsumableDb &
    Pick<
      PrismaServiceType,
      'bomOption' | 'pieceMaterialYield' | 'materialYieldRecipe' | 'pieceMaterialItem'
    >,
  groups: ReadonlyMap<string, readonly DemandOrder[]>,
  { withRecipes = true } = {},
): Promise<Map<string, Set<string>>> {
  const result = new Map<string, Set<string>>();
  const allOrders = [...groups.values()].flat();
  if (allOrders.length === 0) return result;
  const bomRevisionIds = [...new Set(allOrders.map((o) => o.bomRevisionId))];
  const data = await loadConsumableDemandData(db, bomRevisionIds);
  const excludedByOrder = await loadBomOptionExclusions(db, allOrders);
  const yields = await db.pieceMaterialYield.findMany({
    where: { bomRevisionId: { in: bomRevisionIds } },
    select: { bomRevisionId: true, pieceId: true, materialId: true },
  });
  const recipes = withRecipes
    ? await db.materialYieldRecipe.findMany({
        where: { isActive: true },
        select: { outputMaterialId: true, inputMaterialId: true },
      })
    : [];
  const recipeLines =
    recipes.length > 0
      ? await db.pieceMaterialItem.findMany({
          where: {
            bomRevisionId: { in: bomRevisionIds },
            materialId: { in: recipes.map((r) => r.outputMaterialId) },
          },
          select: { bomRevisionId: true, materialId: true },
        })
      : [];

  for (const [key, orders] of groups) {
    const used = new Set<string>();
    result.set(key, used);
    if (orders.length === 0) continue;
    for (const id of accumulateConsumableRequired(
      orders,
      data,
      excludedByOrder,
    ).requiredByMaterial.keys()) {
      used.add(id);
    }
    const groupKeys = new Set(
      groupPieceRequiredByRevision(orders, data.bomPieces).map(
        (g) => `${g.revisionId}:${g.pieceKey}`,
      ),
    );
    for (const y of yields) {
      if (groupKeys.has(`${y.bomRevisionId}:${y.pieceId}`)) used.add(y.materialId.toString());
    }
    const revisions = new Set(orders.map((o) => o.bomRevisionId));
    const outputsUsed = new Set(
      recipeLines.filter((l) => revisions.has(l.bomRevisionId)).map((l) => l.materialId.toString()),
    );
    for (const r of recipes) {
      if (outputsUsed.has(r.outputMaterialId.toString())) used.add(r.inputMaterialId.toString());
    }
  }
  return result;
}

/**
 * Sắt trong mọi phương án cắt của lệnh (neo PI hoặc neo bất kỳ lệnh SX nào của PI, kể cả lệnh đã huỷ). Dòng mua / giữ chỗ của sắt do
 * bước duyệt phương án ghi, luồng ngoài sắt không được hạ.
 */
export async function loadCuttingSteelIds(
  db: Pick<PrismaServiceType, 'cuttingProposalLine'>,
  productionInvoiceId: bigint,
): Promise<string[]> {
  const lines = await db.cuttingProposalLine.findMany({
    where: {
      cuttingProposal: {
        OR: [
          { productionInvoiceId },
          { productionOrder: { productionInvoiceItem: { productionInvoiceId } } },
        ],
      },
    },
    select: { materialId: true },
  });
  return lines.map((l) => l.materialId.toString());
}
