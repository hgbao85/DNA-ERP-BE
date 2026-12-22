/**
 * Đếm đầu kỳ kho Thành phẩm + hàng "chưa rõ PO" (lượt 6c, 02/12/2026) - phần tính thuần, không đụng DB.
 *
 * Số theo dòng SKU (lệnh) đọc từ ViTriKhoService.loadFlows: packed = đã đóng gói, inLocationsAll = đang ở các ô, outflow = đã ra
 * khỏi ô (vào cont / đã xuất). "Chưa cất ô" = packed - inLocationsAll - outflow.
 *
 * Hàng đếm đầu kỳ / hàng Sales gán vào 1 lệnh trước hết là chính số "đã đóng gói chưa cất ô" của lệnh đó (hàng đóng trong phần mềm
 * nhưng chưa có ô); phần vượt là hàng đóng trước khi dùng phần mềm -> ghi "đóng gói đầu kỳ" (PackagingRecord.isOpening) để xuất
 * được (BookingShipmentsService kiểm "đã đóng gói chưa xuất").
 */

export interface ItemFlow {
  packed: number;
  inLocationsAll: number;
  loading: number;
  outflow: number;
}

export const unplacedOf = (f: ItemFlow | undefined): number =>
  Math.max(0, (f?.packed ?? 0) - (f?.inLocationsAll ?? 0) - (f?.outflow ?? 0));

/**
 * Số bộ còn nhận thêm vào ô của 1 lệnh: số lệnh trừ phần đã ở ô và đã ra khỏi ô. Hàng "chưa cất ô" KHÔNG trừ vì chính nó là hàng
 * đang được đếm / gán (dùng trước, xem splitIntoLocation).
 */
export const roomOf = (orderQty: number, f: ItemFlow | undefined): number =>
  Math.max(0, orderQty - (f?.inLocationsAll ?? 0) - (f?.outflow ?? 0));

/** Chia `qty` bộ vào ô: phần lấy từ "đã đóng gói chưa cất ô" + phần phải ghi "đóng gói đầu kỳ". */
export function splitIntoLocation(
  qty: number,
  f: ItemFlow | undefined,
): { fromUnplaced: number; openingPacked: number } {
  const fromUnplaced = Math.min(qty, unplacedOf(f));
  return { fromUnplaced, openingPacked: qty - fromUnplaced };
}

/** Câu báo khi vượt số lệnh; null = được. */
export function roomProblem(
  qty: number,
  orderQty: number,
  f: ItemFlow | undefined,
  label: string,
): string | null {
  const room = roomOf(orderQty, f);
  if (qty <= room) return null;
  return `${label}: lệnh ${orderQty} bộ, đã ở ô / đã xuất ${orderQty - room} bộ - chỉ nhận thêm được ${room} bộ, không nhận ${qty} bộ`;
}

/** 22/12/2026: ghi thêm "đóng gói đầu kỳ" mà lấn chỗ hàng đang chuyển tới (chờ thủ kho nhận); null = được. */
export function inTransitProblem(
  openingPacked: number,
  orderQty: number,
  packed: number,
  inTransit: number,
  label: string,
): string | null {
  const left = Math.max(0, orderQty - packed - inTransit);
  if (inTransit <= 0 || openingPacked <= left) return null;
  return `${label}: có ${inTransit} bộ đang chuyển từ kho khác tới - chỉ ghi thêm được ${left} bộ`;
}

/** Câu 3b: Sales phụ trách khách mới được gán; khách chưa khai Sales phụ trách -> mọi Sales; Admin luôn được. */
export function canAssignForCustomer(input: {
  userId: string;
  isAdmin: boolean;
  salesOwnerId: string | null;
}): boolean {
  return input.isAdmin || input.salesOwnerId == null || input.salesOwnerId === input.userId;
}

/** Gộp các phần gán cùng 1 PO (dòng đơn) trong 1 lần gửi; bỏ phần <= 0. */
export function mergeParts(
  parts: Array<{ salesOrderItemId: string; qty: number }>,
): Array<{ salesOrderItemId: string; qty: number }> {
  const m = new Map<string, number>();
  for (const p of parts) {
    if (!(p.qty > 0)) continue;
    m.set(p.salesOrderItemId, (m.get(p.salesOrderItemId) ?? 0) + p.qty);
  }
  return [...m].map(([salesOrderItemId, qty]) => ({ salesOrderItemId, qty }));
}
