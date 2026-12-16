/**
 * Hạn chót chung cho MỌI bước giải của 1 loại sắt (01/12/2026, quản lý báo 30/11: #129 đặt 20 s/loại mà chạy hơn 4 phút chưa dừng,
 * #128 tủ I64 chạy 16 phút không ra). Trước đây `time_limit_seconds` chỉ áp cho TỪNG lần giải HiGHS - một loại sắt còn giải lại
 * ×3, ×6 khi hết giờ, dò nhiều chiều dài, liệt kê kiểu cắt 2 lần, LP sinh cột tới 20 vòng × 30 s, giải phụ để viết lý do... nên
 * tổng thời gian không có trần. Nay optimizeOneMaterial đặt 1 hạn chót cho cả loại sắt; mọi chỗ gọi HiGHS / liệt kê kiểu cắt đọc
 * hạn chót này để co thời gian của mình, hết hạn thì dừng và báo "hết thời gian" thay vì quay mãi.
 *
 * Trạng thái mức module: bộ giải chạy ĐỒNG BỘ trong 1 worker thread (mỗi worker 1 bài một lúc), nên 1 biến dùng chung là đủ và
 * không lẫn giữa các bài.
 */

let deadlineAtMs: number | null = null;
let exceeded = false;

/** Chạy `fn` với hạn chót `atMs` (Date.now() ms, null = không hạn); trả lại hạn chót cũ khi xong (kể cả khi ném lỗi). */
export function withSolveDeadline<T>(
  atMs: number | null,
  fn: () => T,
): { value: T; exceeded: boolean } {
  const prevAt = deadlineAtMs;
  const prevExceeded = exceeded;
  // Lồng nhau: hạn chót trong không được muộn hơn hạn chót ngoài.
  deadlineAtMs = atMs === null ? prevAt : prevAt === null ? atMs : Math.min(prevAt, atMs);
  exceeded = false;
  try {
    const value = fn();
    return { value, exceeded };
  } finally {
    const inner = exceeded;
    deadlineAtMs = prevAt;
    exceeded = prevExceeded || inner;
  }
}

/** Số giây còn lại tới hạn chót (Infinity khi không có hạn). */
export function deadlineLeftSec(): number {
  return deadlineAtMs === null ? Infinity : (deadlineAtMs - Date.now()) / 1000;
}

/** Đã quá hạn chót chưa - có thì ghi nhận để người gọi biết kết quả bị cắt vì hết giờ. */
export function deadlinePassed(): boolean {
  if (deadlineAtMs === null || Date.now() < deadlineAtMs) return false;
  exceeded = true;
  return true;
}

/** Co `sec` theo phần còn lại của hạn chót; ghi nhận "đã chạm hạn" khi phải co. */
export function capToDeadline(sec: number): number {
  const left = deadlineLeftSec();
  if (left >= sec) return sec;
  exceeded = true;
  return Math.max(0, left);
}
