import type { PrismaServiceType } from '../../prisma/prisma.service';

/**
 * Phần A – Đợt 2 (V3-1): số LSX nhà máy (vd MY-313, GP-176) làm MÃ LỆNH hiển thị chính. Điểm ghép ① với người B (in phiếu,
 * chia kho dùng `lenhDisplayCode`/`loadLenhDisplayCodes`). Bản FE cùng luật: `src/utils/lenhCode.ts` - đổi 2 bên cùng lúc.
 *
 * - LSX gắn với DÒNG SKU (`ProductionInvoiceItem.lsxCode`, unique toàn hệ thống - người dùng chốt 04/11): "lệnh gốc" trong v8
 *   là 1 dòng SKU, lệnh gộp (PI gộp 2 dòng) hiện đủ số của 2 lệnh gốc.
 * - Mã hiển thị của 1 PI = các LSX KHÁC NHAU của các dòng trong PI, giữ thứ tự dòng, nối " + "; PI chưa dòng nào có LSX (lệnh cũ)
 *   thì dùng mã PI (PI-2026-xxx).
 */

/**
 * Dạng chuẩn sau khi chuẩn hoá (10/12/2026, quản lý xưởng trả lời 3 câu số LSX: gõ y cột Lệnh của file Kế hoạch SX):
 * TIỀN TỐ-SỐ[-ĐUÔI][ (GHI CHÚ)], vd MY-313, GP-214-2, C24H-002, GP-190 (bàn), MY-324 (I41), C24H-001 (TIM IEA 0001).
 * - tiền tố: chữ cái đầu + tối đa 5 chữ cái / chữ số (C24H là tiền tố có số duy nhất hiện có);
 * - đuôi -2, -3: các dòng cùng lệnh (GP-214, GP-214-2, GP-214-3);
 * - ghi chú trong ngoặc: giữ đúng chữ người gõ (phần bàn / ghế / sofa, tên đơn) - không in hoa.
 */
export const LSX_CODE_PATTERN = /^[A-Z][A-Z0-9]{0,5}-\d{1,6}(?:-\d{1,3})?(?: \([^()]{1,40}\))?$/;
/** Tiền tố hợp lệ (Admin khai ở SystemConfig.lsxPrefixes). */
export const LSX_PREFIX_PATTERN = /^[A-Z][A-Z0-9]{0,5}$/;
export const LENH_CODE_SEPARATOR = ' + ';
/** Câu báo khi số LSX sai dạng - FE dùng cùng câu (src/utils/lenhCode.ts). */
export const LSX_FORMAT_HINT =
  'Số LSX phải dạng TIỀN TỐ-SỐ, vd MY-313, GP-214-2, C24H-002, GP-190 (bàn)';

/**
 * Chuẩn hoá chuỗi người dùng gõ: bỏ khoảng trắng thừa, in hoa phần số lệnh (giữ nguyên chữ trong ngoặc), cho phép gõ
 * "my 313" / "MY_313" / "my313" -> "MY-313", "gp 214 2" -> "GP-214-2", "gp-190(bàn)" -> "GP-190 (bàn)". Tiền tố có chữ số
 * (C24H) phải có gạch / khoảng trắng trước số. Không tự bỏ số 0 đầu (giữ đúng số xưởng ghi). Không khớp dạng thì trả chuỗi
 * đã in hoa / bỏ trắng - nơi gọi kiểm bằng `isValidLsxCode` để báo lỗi.
 */
export function normalizeLsxCode(raw: string): string {
  const s = raw.normalize('NFC').trim().replace(/\s+/g, ' ');
  const withNote = /^(.*?)\s*\(\s*([^()]*?)\s*\)$/.exec(s);
  const head = (withNote ? withNote[1] : s).toUpperCase();
  const note = withNote?.[2] ?? '';
  const m =
    /^([A-Z][A-Z0-9]{0,5})[\s_-]+(\d{1,6})(?:[\s_-]+(\d{1,3}))?$/.exec(head) ??
    /^([A-Z]{1,6})(\d{1,6})$/.exec(head);
  if (!m) return s.toUpperCase().replace(/\s+/g, '');
  const code = `${m[1]}-${m[2]}${m[3] ? `-${m[3]}` : ''}`;
  return note ? `${code} (${note})` : code;
}

export function isValidLsxCode(code: string): boolean {
  return LSX_CODE_PATTERN.test(code);
}

/** "MY-313" / "GP-190 (bàn)" -> "MY" / "GP". Chuỗi không đúng dạng -> null. */
export function lsxPrefixOf(code: string): string | null {
  return isValidLsxCode(code) ? code.slice(0, code.indexOf('-')) : null;
}

/** Chuẩn hoá danh sách tiền tố Admin nhập: bỏ trắng, in hoa, bỏ trùng, bỏ rỗng (giữ thứ tự nhập). */
export function normalizeLsxPrefixes(raw: readonly string[]): string[] {
  const out: string[] = [];
  for (const r of raw) {
    const p = r.trim().toUpperCase();
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

/** Các LSX khác nhau (khác rỗng) của các dòng, giữ thứ tự dòng. */
export function lenhLsxCodes(items: readonly { lsxCode?: string | null }[]): string[] {
  const out: string[] = [];
  for (const it of items) {
    const c = it.lsxCode?.trim();
    if (c && !out.includes(c)) out.push(c);
  }
  return out;
}

/** Mã lệnh hiển thị: LSX của các dòng nối " + ", chưa có thì mã PI. */
export function lenhDisplayCode(
  pi: { code: string },
  items: readonly { lsxCode?: string | null }[],
): string {
  const codes = lenhLsxCodes(items);
  return codes.length > 0 ? codes.join(LENH_CODE_SEPARATOR) : pi.code;
}

/**
 * Mã lệnh hiển thị cho nhiều PI trong 1 lần đọc (2 truy vấn, không lặp theo PI) - dùng ở nơi chỉ có piId (bảng mốc, in phiếu,
 * thông báo...). Khoá Map = piId dạng chuỗi. PI không tồn tại thì không có khoá. Dòng xếp theo id tăng dần (= thứ tự dòng).
 */
export async function loadLenhDisplayCodes(
  prisma: Pick<PrismaServiceType, 'productionInvoice' | 'productionInvoiceItem'>,
  piIds: readonly bigint[],
): Promise<Map<string, string>> {
  const ids = [...new Set(piIds.map((id) => id.toString()))].map((id) => BigInt(id));
  const result = new Map<string, string>();
  if (ids.length === 0) return result;
  const [pis, items] = await Promise.all([
    prisma.productionInvoice.findMany({
      where: { id: { in: ids } },
      select: { id: true, code: true },
    }),
    prisma.productionInvoiceItem.findMany({
      where: { productionInvoiceId: { in: ids }, lsxCode: { not: null } },
      select: { productionInvoiceId: true, lsxCode: true },
      orderBy: { id: 'asc' },
    }),
  ]);
  const byPi = new Map<string, { lsxCode: string | null }[]>();
  for (const it of items) {
    const key = it.productionInvoiceId!.toString();
    const list = byPi.get(key) ?? [];
    list.push({ lsxCode: it.lsxCode });
    byPi.set(key, list);
  }
  for (const pi of pis) {
    const key = pi.id.toString();
    result.set(key, lenhDisplayCode(pi, byPi.get(key) ?? []));
  }
  return result;
}
