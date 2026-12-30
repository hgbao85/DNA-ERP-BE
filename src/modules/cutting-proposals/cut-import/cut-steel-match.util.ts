/** Ghép chữ loại sắt trong file ("V15x0.6") với vật tư sắt của ERP theo cỡ và độ dày (zem). */
import { steelSpecKey } from '../steel-spec-key.util';
import { cleanText } from './cut-import-format.util';
import type { CutSteel } from './cut-import.types';

export interface SteelKey {
  /** Cùng dạng `steelSpecKey`: "V15", "H13-26", "FI19". */
  key: string;
  zem: number | null;
}

const MAX_SPEC_CHARS = 60;

/** 0,6 mm -> 6 zem (giữ phần lẻ để 0,65 mm không bị làm tròn thành 7 zem). */
function toZem(thicknessMm: number): number {
  return Math.round(thicknessMm * 100) / 10;
}

/** Chữ đầu (nếu có) và 1-3 số đo; ngay sau số đo không còn chữ hay số dính liền. */
const FILE_STEEL =
  /^(?:(FI|PHI|Ø|V|H) ?)?(\d[\d.,]*(?: ?[X×*-] ?\d[\d.,]*){0,2})(?: ?MM)?(?![\p{L}\p{N}.,])/u;

/**
 * Tên trong file: "V15x0.6", "H10-20", "FI19"; hộp lấy từ bản vẽ không có chữ H ("15x35x0.6"). Chữ đứng sau cỡ là ghi chú gia công
 * ("V15 GẤP", "FI 10 đặc"), không phải loại sắt khác.
 */
export function fileSteelKey(text: string): SteelKey | null {
  const m = FILE_STEEL.exec(cleanText(text.slice(0, MAX_SPEC_CHARS)).toUpperCase());
  if (!m) return null;
  const letter = m[1] as string | undefined;
  const parts = m[2].split(/[X×*-]/u).map((p) => Number(p.trim().replace(',', '.')));
  if (parts.some((n) => !Number.isFinite(n) || n <= 0)) return null;
  const sides = letter === undefined || letter === 'H' ? 2 : 1;
  if (parts.length < sides || parts.length > sides + 1) return null;
  const size = parts.slice(0, sides).sort((a, b) => a - b);
  const thickness = parts.length > sides ? parts[sides] : null;
  const zem = thickness === null ? null : toZem(thickness);
  if (letter === undefined) {
    return { key: size[0] === size[1] ? `V${size[0]}` : `H${size.join('-')}`, zem };
  }
  const kind = letter === 'V' || letter === 'H' ? letter : 'FI';
  return { key: `${kind}${size.join('-')}`, zem };
}

/** Bề rộng lớn nhất của cây sắt (mm); null = không đọc được cỡ. */
export function steelWidthMm(key: SteelKey | null): number | null {
  const sizes = key?.key.match(/\d+(?:\.\d+)?/g)?.map(Number) ?? [];
  return sizes.length > 0 ? Math.max(...sizes) : null;
}

/** Sheet sắt lá ("LA 20x3"): pát, la là linh kiện theo định mức, không vào bảng cắt sắt cây (chốt 21/10/2026). */
export function isPlateSteel(text: string): boolean {
  return /^LA ?\d/u.test(cleanText(text.slice(0, MAX_SPEC_CHARS)).toUpperCase());
}

export function erpSteelKey(steel: CutSteel): SteelKey | null {
  const key = steelSpecKey(steel.name, steel.spec);
  if (!key) return null;
  const m = /(\d{1,4}(?:[.,]\d{1,3})?) ?zem/iu.exec(cleanText(steel.name));
  return { key, zem: m ? Number(m[1].replace(',', '.')) : null };
}

/** `sameSize`: cùng cỡ, mọi độ dày; `exact`: thêm đúng độ dày (file không ghi độ dày thì như nhau). */
/** Tool chừa đoạn V14 ngắn hơn mức này ra khỏi lệnh cắt (đúng 120 mm vẫn cắt máy). */
const HAND_CUT_BELOW_MM = 120;

/** Đoạn xưởng cắt tay từ phôi dư nên có thể vắng trong file. */
export function isHandCutSize(key: SteelKey | null, cutLengthMm: number): boolean {
  return key?.key === 'V14' && cutLengthMm < HAND_CUT_BELOW_MM;
}

export function matchSteel(
  text: string,
  steels: CutSteel[],
): { exact: CutSteel[]; sameSize: CutSteel[] } {
  const wanted = fileSteelKey(text);
  if (!wanted) return { exact: [], sameSize: [] };
  const sameSize = steels.filter((s) => erpSteelKey(s)?.key === wanted.key);
  const exact =
    wanted.zem === null ? sameSize : sameSize.filter((s) => erpSteelKey(s)?.zem === wanted.zem);
  return { exact, sameSize };
}

export function steelLabel(steel: CutSteel): string {
  return steel.spec ? `${steel.name} · ${steel.spec}` : steel.name;
}
