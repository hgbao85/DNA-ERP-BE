/**
 * Nhu cầu mua RÒNG của 1 lệnh cho 1 loại sắt ở 1 chiều dài mua (04/12/2026) - hàm thuần, không đụng DB.
 *
 * Nguyên tắc: mỗi cây sắt của lệnh nằm đúng MỘT ngăn, không đếm 2 lần:
 *   đã xuất (đã rời kho cho chính lệnh) | đang giữ (còn trong kho, đã giữ cho lệnh) | đang về (đã ký, chưa nhận)
 *   | tồn tự do (lấy thêm từ kho) | phải mua.
 * Cùng nguyên tắc với 3 nguồn mua ngoài sắt (StockReservationsService.releaseOwnHoldsForRecompute).
 * Đơn vị: số cây nguyên.
 */
export interface SteelNetRequirementInput {
  /** Nhu cầu: Σ số cây chiều dài mua của mọi phương án đang hiệu lực của lệnh. */
  gross: number;
  /** Đã xuất cho chính lệnh (Σ consumedQty giữ chỗ, mọi trạng thái). */
  issued: number;
  /** Đang giữ cho lệnh (quantity - consumedQty của giữ chỗ còn hiệu lực, ở kho đang tính). */
  held: number;
  /** Đang về theo số THỰC MUA (dòng đã ký, chưa nhận đủ). */
  onOrder: number;
  /** Đang về theo số CẦN lúc ký - để người mua làm tròn lên không bị báo "nhu cầu giảm". */
  onOrderNeed: number;
  /** Tồn tự do khả dụng ở kho đang tính (tồn trừ mọi giữ chỗ). */
  freeAvailable: number;
  /** Luồng huỷ SKU (lowerSignedOnDrop): dùng tồn tự do TRƯỚC rồi mới tới dòng đang về - để hạ đơn đã ký được nhiều nhất. Mặc định
   *  false: đang về trước, tồn tự do sau. */
  useFreeBeforeOnOrder?: boolean;
}

export interface SteelNetRequirement {
  /** Phần cần thêm sau khi trừ đã xuất, đang giữ, đang về - trước khi lấy từ tồn tự do. */
  netBeforeFree: number;
  /** Số cây giữ thêm từ tồn tự do. */
  takeFromFree: number;
  /** Số cây phải mua thêm ở lượt tính này. */
  toBuy: number;
  /** Còn cần ngoài phần đã có trong tay (đã xuất + đang giữ). */
  remainingNeed: number;
  /** Phôi đã xuất nhiều hơn nhu cầu. */
  overIssued: number;
  /** Phần nhu cầu còn phải lấy từ dòng đang về: luồng thường = remainingNeed; luồng huỷ = sau khi đã dùng tồn tự do. */
  needFromOrders: number;
  /** Có dòng đang về mà phần nhu cầu còn phải lấy từ dòng đang về thấp hơn số cần lúc ký. */
  demandDropped: boolean;
  /** Phần đang về còn cần giữ (số cây): luồng thường = nguyên số đang về; luồng huỷ = phần nhu cầu còn lại mà tồn tự do chưa phủ. */
  onOrderKept: number;
}

/**
 * Tách dòng mua đã ký: [cùng dài cây với phương án (dòng cũ không ghi dài coi như cùng), cỡ cây cũ]. Đổi cỡ cây khi nhập lại / tính lại
 * (29/12/2026) thì cỡ cũ không cắt được theo phương án mới nên không phải hàng đang về của nó: cỡ mới vẫn mua đủ, cỡ cũ là hàng thừa.
 */
export function splitByBarLength<T extends { stockLengthMm: number | null }>(
  lines: readonly T[],
  purchaseLengthMm: number,
): [T[], T[]] {
  const fits = (l: T) =>
    l.stockLengthMm == null || purchaseLengthMm === 0 || l.stockLengthMm === purchaseLengthMm;
  return [lines.filter(fits), lines.filter((l) => !fits(l))];
}

export function computeSteelNetRequirement(input: SteelNetRequirementInput): SteelNetRequirement {
  const { gross, issued, held, onOrder, onOrderNeed, freeAvailable } = input;
  const free = Math.max(0, freeAvailable);
  const remainingNeed = Math.max(0, gross - issued - held);
  let netBeforeFree: number;
  let takeFromFree: number;
  let toBuy: number;
  let onOrderKept = onOrder;
  let needFromOrders = remainingNeed;
  if (input.useFreeBeforeOnOrder) {
    takeFromFree = Math.min(remainingNeed, free);
    const rest = remainingNeed - takeFromFree;
    netBeforeFree = Math.max(0, remainingNeed - onOrder);
    toBuy = Math.max(0, rest - onOrder);
    onOrderKept = Math.min(rest, onOrder);
    // Luồng huỷ: tin "nhu cầu giảm" phải khớp số đã hạ trên dòng đã ký (QA 04/12, sau khi dùng tồn tự do).
    needFromOrders = rest;
  } else {
    netBeforeFree = Math.max(0, gross - issued - held - onOrder);
    takeFromFree = Math.min(netBeforeFree, free);
    toBuy = netBeforeFree - takeFromFree;
  }
  return {
    netBeforeFree,
    takeFromFree,
    toBuy,
    remainingNeed,
    overIssued: Math.max(0, issued - gross),
    needFromOrders,
    demandDropped: onOrder > 0 && needFromOrders < onOrderNeed,
    onOrderKept,
  };
}
