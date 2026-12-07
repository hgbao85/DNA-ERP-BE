/**
 * Lỗi C phần 1 (07/12) - chốt, pat theo TỒN CHUNG (sổ quyết định 05/12 + 07/12, spec lỗi C mục 6.3, 6.4, 6.7, 10b).
 * Hàm thuần, không đọc DB. Đơn vị theo đơn vị định mức của vật tư ra (chốt kg, pat cái) và đơn vị vật tư vào của công thức
 * (sắt phi kg, la tấm tấm). Hao hụt cắt 1 % là HẰNG SỐ (10b), không dùng `Material.purchaseWastePercentage`.
 */

/** Hao hụt cắt khi quy chốt, pat ra sắt phi / la tấm (quản lý xưởng 07/12: 1 %, "giống sắt ống"). */
export const SHARED_POOL_WASTE = 0.01;

/** Sai số dấu phẩy động khi làm tròn lên (cùng EPS của purchase-recompute.util). */
const EPS = 1e-9;

/** Bỏ nhiễu dấu phẩy động (0,1 × 3 = 0,30000000000000004) - không đổi giá trị thật. */
function clean(n: number): number {
  return Math.round(n * 1e9) / 1e9 + 0;
}

/** 1 dòng định mức chốt / pat của 1 mảnh trong 1 SKU lệnh. */
export interface SharedPieceLine {
  /** Số vật tư ra / 1 mảnh (đơn vị định mức: kg chốt, cái pat). */
  qtyPerPiece: number;
  /** Số mảnh kế hoạch = qtyPerUnit(mảnh) × số lượng SKU của lệnh. */
  piecesPlanned: number;
  /** Số mảnh "đã tính" ở công đoạn trừ (Hàn, hoặc Sơn khi mảnh không qua Hàn) - đã trừ lỗi / thiếu KCS. */
  piecesCounted: number;
}

/** Nhu cầu còn lại = Σ qtyPerPiece × max(0, piecesPlanned − piecesCounted). Không làm tròn. */
export function remainingSharedDemand(lines: readonly SharedPieceLine[]): number {
  let total = 0;
  for (const l of lines) {
    total += l.qtyPerPiece * Math.max(0, l.piecesPlanned - l.piecesCounted);
  }
  return clean(total);
}

/** 1 công thức đã bật, cùng 1 vật tư vào, ở 1 xưởng. */
export interface SharedRecipeNeed {
  /** Nhu cầu còn lại của vật tư ra (Σ remainingSharedDemand các lệnh chưa xong của xưởng). */
  outputNeed: number;
  /** Tồn chung vật tư ra ở kho của xưởng (có thể âm - tồn âm làm tăng phần cần cắt). */
  outputStock: number;
  /** Số vật tư ra / 1 đơn vị vật tư vào (MaterialYieldRecipe.piecesPerBar, > 0). */
  piecesPerBar: number;
}

/**
 * Số vật tư vào cần (chưa trừ khả dụng / đang về) = Σ max(0, outputNeed − outputStock) ÷ piecesPerBar × (1 + h).
 * Không làm tròn (làm tròn 1 lần ở sharedPoolShortfall cho cả xưởng + vật tư vào).
 */
export function sharedPoolInputNeed(
  perRecipe: readonly SharedRecipeNeed[],
  h: number = SHARED_POOL_WASTE,
): number {
  let total = 0;
  for (const r of perRecipe) {
    if (!(r.piecesPerBar > 0)) continue;
    total += Math.max(0, r.outputNeed - r.outputStock) / r.piecesPerBar;
  }
  return total * (1 + h);
}

/**
 * Phần thiếu phải mua thêm = ⌈need − available − incoming⌉ (sai số dấu phẩy động 1e-9). Có thể âm: âm = thừa, lượt mua hạ
 * dòng tồn chung chưa ký đúng chừng đó. Ví dụ ⌈35,45⌉ = 36; ⌈−10,55⌉ = −10.
 */
export function sharedPoolShortfall(args: {
  need: number;
  available: number;
  incoming: number;
}): number {
  const raw = Math.ceil(args.need - args.available - args.incoming - EPS);
  return raw === 0 ? 0 : raw; // tránh -0
}

/**
 * Công đoạn báo mảnh làm trừ tồn chung (mặc định D3): mảnh qua Hàn → 'HAN' (báo Sơn không trừ lần 2); không qua Hàn mà
 * qua Sơn → 'SON'; không qua cả hai → null (không trừ; Kiểm dữ liệu báo).
 */
export function sharedPoolConsumeStage(piece: {
  needsHan: boolean;
  needsSon: boolean;
}): 'HAN' | 'SON' | null {
  if (piece.needsHan) return 'HAN';
  if (piece.needsSon) return 'SON';
  return null;
}
