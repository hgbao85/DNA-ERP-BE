/**
 * Vật tư tính theo đơn vị ĐẾM (cái, tấm, gói...) - quyết định 22/12/2026: số mua / nhận / xuất / tồn phải là số nguyên.
 * Danh sách đơn vị đếm do Admin khai ở SystemConfig.countableUnits; ô "Làm tròn khi mua" của vật tư ghi đè danh sách.
 * File thuần (không phụ thuộc Prisma / Nest) để dùng ở mọi module.
 */

/** 19 đơn vị đếm mặc định (khớp mặc định cột SystemConfig.countableUnits). KHÔNG có Kg, Mm, Mét, Lít. */
export const DEFAULT_COUNTABLE_UNITS: readonly string[] = [
  'Cái',
  'Con',
  'Tấm',
  'Thùng',
  'Bộ',
  'Cuộn',
  'Cây',
  'Tờ',
  'Nhãn',
  'Hộp',
  'Lon',
  'Chân',
  'Đôi',
  'Can',
  'Dây',
  'Bình',
  'Hũ',
  'Đoạn',
  'Gói',
];

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/** So đơn vị: NFC + trim + gộp khoảng trắng + chữ thường (locale vi). Giữ dấu: 'Cây' khác 'Cay'. */
export function normalizeUnit(u: string | null | undefined): string {
  return (u ?? '').normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('vi');
}

/** Chuẩn hoá danh sách Admin nhập: trim, gộp khoảng trắng, NFC, bỏ rỗng, bỏ trùng (không phân biệt hoa thường); giữ cách viết đầu tiên. */
export function normalizeCountableUnits(raw: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw ?? []) {
    const cleaned = (item ?? '').normalize('NFC').trim().replace(/\s+/g, ' ');
    if (!cleaned) continue;
    const key = normalizeUnit(cleaned);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

/** Đơn vị có nằm trong danh sách đếm không. Danh sách rỗng thì false. */
export function isCountableUnit(unit: string | null | undefined, list: readonly string[]): boolean {
  const key = normalizeUnit(unit);
  if (!key) return false;
  return list.some((u) => normalizeUnit(u) === key);
}

/** Ô "Làm tròn khi mua" của vật tư (true / false) ghi đè danh sách; null / undefined thì theo danh sách. */
export function shouldRoundUp(
  purchaseRoundUp: boolean | null | undefined,
  unit: string | null | undefined,
  list: readonly string[],
): boolean {
  return purchaseRoundUp ?? isCountableUnit(unit, list);
}

/**
 * Sắt cây = có chiều dài cây (stockLengthMm), HOẶC nhóm Sắt (STEEL_BAR) với nhóm con null / SOFTWARE.
 * Sắt tự tính (SELF_CALC) và vật tư thành phẩm nhóm Sắt (vd chân nhôm, đơn vị Cái) KHÔNG phải sắt cây.
 */
export function isSteelBarMaterial(m: {
  stockLengthMm?: number | null;
  groupSystemKey?: string | null;
  steelSubGroup?: string | null;
}): boolean {
  if (m.stockLengthMm != null) return true;
  return (
    m.groupSystemKey === 'STEEL_BAR' && (m.steelSubGroup == null || m.steelSubGroup === 'SOFTWARE')
  );
}

/**
 * Hàm các nơi gọi: vật tư này có làm tròn / bắt số nguyên không. Sắt cây (có stockLengthMm hoặc thuộc nhóm sắt cây) luôn false -
 * đơn vị hiển thị của dòng sắt là "cây" trùng danh sách nhưng sắt không thuộc việc này.
 */
export function materialRoundsUp(
  m: {
    unit: string | null | undefined;
    purchaseRoundUp?: boolean | null;
    stockLengthMm?: number | null;
    isSteelBar?: boolean;
  },
  list: readonly string[],
): boolean {
  if (m.stockLengthMm != null || m.isSteelBar) return false;
  return shouldRoundUp(m.purchaseRoundUp, m.unit, list);
}

/**
 * Bỏ phần lố nhỏ (< 0,001) trên một số nguyên dương: 3 lệnh 0,6667 cộng ra 2,0001 coi là 2. Tính bằng phần vạn nguyên
 * (không trừ số thực: 2,001 - 2 ra 0,00099999 sẽ sai). Nhu cầu < 1 (vd 0,0009) giữ nguyên để làm tròn lên thành 1.
 */
export function dropCountNoise(qty: number): number {
  const u = Math.round(qty * 10_000);
  const n = Math.floor(u / 10_000);
  return n >= 1 && u - n * 10_000 < 10 ? n : u / 10_000;
}

/** Làm tròn lên số nguyên (round4 trước, bỏ phần lố < 0,001: 3,00000001 không thành 4, 2,0001 không thành 3). */
export function roundUpQty(qty: number): number {
  return Math.ceil(dropCountNoise(qty));
}

/**
 * Số cây / tấm nguyên đang có, chỉ để HIỂN THỊ / so sánh, không đem trừ vào nhu cầu (xem `wholeUnits` của planPurchaseRecompute).
 * Bỏ phần lẻ (40,27 -> 40), trừ khi chỉ hụt < 0,001 thì coi là đủ (3 × 33,3333 = 99,9999 -> 100). Cùng ngưỡng với `dropCountNoise`.
 */
export function floorCountQty(qty: number): number {
  const u = Math.round(qty * 10_000);
  const up = Math.ceil(u / 10_000);
  return up * 10_000 - u < 10 ? up : Math.floor(u / 10_000);
}

/**
 * Phần thiếu chỉ là phần lố nhỏ (> 0 và < 0,001) trong khi đã có hàng đáp ứng gần đủ (`covered`): cần 2,0001, có 2 -> coi là ĐỦ,
 * không mua thêm 1. Chưa có gì (covered < 0,001) thì nhu cầu nhỏ vẫn là nhu cầu thật (0,0009 -> mua 1). Chỉ dùng cho hàng đếm.
 */
export function isTinyShortage(shortage: number, covered: number): boolean {
  const u = Math.round(shortage * 10_000);
  return u > 0 && u < 10 && Math.round(covered * 10_000) >= 10;
}

/** Số hiển thị: làm tròn lên khi roundUp, ngược lại giữ nguyên. */
export function displayQty(qty: number, roundUp: boolean): number {
  return roundUp ? roundUpQty(qty) : qty;
}

/** Số có nguyên không, tính theo round4 (3,00001 và 3,00000001 đều coi là nguyên; 3,5 thì không). */
export function isWholeQty(qty: number): boolean {
  const r = round4(qty);
  return r === Math.round(r);
}
