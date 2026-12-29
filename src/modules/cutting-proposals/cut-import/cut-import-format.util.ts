/** Hàm nhỏ dùng chung cho phần đọc và kiểm bảng cắt: đọc ô chữ, khoá chiều dài, viết số kiểu Việt. */

/** Số dài hơn mức này không phải số liệu cắt (chặn luôn chuỗi chữ số khổng lồ). */
const MAX_NUMBER_CHARS = 30;

/** NFC + gộp khoảng trắng: file Excel có thể ghi chữ có dấu dạng tổ hợp. */
export function cleanText(text: string): string {
  return text.normalize('NFC').replace(/\s+/g, ' ').trim();
}

/** "123", "12.5", "12,5" -> số; chữ khác -> null. */
export function parseCellNumber(text: string): number | null {
  const s = text.trim();
  if (s.length > MAX_NUMBER_CHARS || !/^\d+(?:[.,]\d+)?$/.test(s)) return null;
  return Number(s.replace(',', '.'));
}

/** Như `parseCellNumber`, nhận thêm số âm (ô Dư /cây của kiểu có đoạn tận dụng). */
export function parseSignedNumber(text: string): number | null {
  const s = text.trim();
  if (!s.startsWith('-')) return parseCellNumber(s);
  const n = parseCellNumber(s.slice(1));
  return n === null ? null : -n;
}

/** Khoá so chiều dài tới 0,1 mm. */
export function tenths(mm: number): number {
  return Math.round(mm * 10);
}

/** Lệch dưới 0,05 mm so với số tròn là sai số của Excel (5850,04): lấy số tròn, dài cây lưu theo mm nguyên. */
export function wholeMm(mm: number): number {
  return tenths(mm) % 10 === 0 ? Math.round(mm) : mm;
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** 2 số lẻ như màn hiện: lưu 3 số lẻ thì 1,6246 thành 1,625 rồi hiện 1,63, lệch số lúc nhập. */
export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

const NUMBER_FORMAT = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 1 });

/** 5850 -> "5.850"; 12.5 -> "12,5". */
export function formatNumber(n: number): string {
  return NUMBER_FORMAT.format(n);
}
