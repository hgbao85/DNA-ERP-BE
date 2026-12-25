/**
 * Hàng đã làm ra từ vật tư mua theo cây (mảnh đạt ở Phôi, vật tư ra của công thức) nhìn từ 1 lệnh, dùng khi tính số cây còn phải mua.
 */
export interface OwnGoodsSupply {
  /** Còn trong kho mà lệnh dùng được: hàng của lệnh + phần các lệnh khác không cần tới. */
  usable: number;
  /** Đã rời kho để làm cho lệnh (xuất đan / chuyển kho). */
  taken: number;
  /** Lệnh đã làm ra, kể cả phần đã rời kho và phần của SKU đã huỷ. */
  made: number;
}

/** Hàng của 1 lệnh KHÁC. */
export interface OtherHolder {
  made: number;
  /** Đã rời kho cho lệnh đó. */
  taken: number;
  /** Lệnh đó còn cần thêm (đã trừ phần đã lấy); lệnh đã huỷ / Kết thúc = 0. */
  stillNeeds: number;
}

/**
 * Tồn mà 1 lệnh dùng được. Quyết định 22/08/2026: chỉ dùng chung phần DƯ của lệnh khác. Trước 24/12/2026 trừ hết: lệnh X và Y mỗi
 * lệnh cần 100, X làm xong 60 thì cả X lẫn Y cùng trừ 60 đó, xưởng thiếu 60.
 */
export function usableGoodsQty(stock: number, others: Iterable<OtherHolder>): number {
  let reserved = 0;
  for (const o of others) {
    reserved += Math.min(Math.max(0, o.made - o.taken), Math.max(0, o.stillNeeds));
  }
  return Math.max(0, stock - reserved);
}
