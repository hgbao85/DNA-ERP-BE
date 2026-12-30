/**
 * Đọc lưới chữ của file "LENH_CAT…" thành các kiểu cắt. Hàm thuần: không kiểm với dữ liệu ERP, không
 * ném lỗi với lưới lạ (dòng thiếu ô, sheet rỗng) - sheet không đọc được thì mang trạng thái riêng.
 */
import { cleanText, parseCellNumber, parseSignedNumber } from './cut-import-format.util';
import type {
  CutFileSummary,
  CutImportFileInput,
  CutMachine,
  ParsedCutFile,
  ParsedCutPattern,
  ParsedCutSegment,
  ParsedCutSheet,
} from './cut-import.types';

/** Số cây của 1 kiểu cắt tối đa; lớn hơn coi như ô không đọc được (cũng chặn việc chia bó quá lâu). */
export const CUT_MAX_BARS = 100_000;
const MAX_SEGMENT_MM = 100_000;
/** Chốt không lỗ thì tool chỉ ghi "V15 40", mất chữ CHỐT: nhận theo chiều dài. */
const PIN_LENGTH_MM = 40;
/** Ô tiêu đề đầu sheet dài hơn mức này thì cắt bớt trước khi chạy regex. */
const MAX_TITLE_CHARS = 500;

type Rows = string[][];

interface SegmentColumn {
  index: number;
  segment: Omit<ParsedCutSegment, 'count'>;
}

interface TableColumns {
  bars?: number;
  offcut?: number;
  bundles?: number;
  note?: number;
  segments: SegmentColumn[];
}

/** Cột không phải cột đoạn, nhận theo đầu tiêu đề (chữ thường). */
const NON_SEGMENT_HEADERS: { prefix: string; key?: 'bars' | 'offcut' | 'bundles' | 'note' }[] = [
  { prefix: 'số đoạn' },
  { prefix: 'số nhát' },
  { prefix: 'tổng nhát' },
  { prefix: 'số cây', key: 'bars' },
  { prefix: 'dư', key: 'offcut' },
  { prefix: 'số bó', key: 'bundles' },
  { prefix: 'ghi chú', key: 'note' },
];

function cellOf(rows: Rows, r: number, c: number): string {
  const value: unknown = rows[r]?.[c];
  return typeof value === 'string' ? value : '';
}

function headCell(rows: Rows, r: number): string {
  return cleanText(cellOf(rows, r, 0).slice(0, MAX_TITLE_CHARS));
}

/** "2 bó 42 + bó 33", "bó 24 + lẻ 1 cây", "lẻ 5 cây" -> { "42": 2, "33": 1, "1": n }. */
export function parseBundleText(text: string): Record<string, number> | null {
  const s = cleanText(text.slice(0, MAX_TITLE_CHARS)).toLowerCase();
  if (!s) return null;
  const totals = new Map<number, number>();
  for (const part of s.split('+')) {
    const p = part.trim();
    const bundle = /^(?:(\d{1,6}) ?)?bó ?(\d{1,6})(?: cây)?$/u.exec(p);
    const loose = /^lẻ ?(\d{1,6})(?: cây)?$/u.exec(p);
    if (!bundle && !loose) return null;
    const size = bundle ? Number(bundle[2]) : 1;
    const count = bundle ? Number(bundle[1] ?? '1') : Number(loose?.[1]);
    if (size < 1 || count < 1) return null;
    totals.set(size, (totals.get(size) ?? 0) + count);
  }
  return Object.fromEntries([...totals].map(([size, count]) => [String(size), count]));
}

function machineOf(a3: string): CutMachine | null {
  const prefix = a3.split(':')[0].toUpperCase();
  if (prefix.startsWith('LAZE') || prefix.startsWith('LASER')) return 'LASER';
  if (prefix.includes('TỰ ĐỘNG') || prefix.includes('CNC')) return 'TU_DONG';
  return prefix.includes('GẬT') ? 'GAT_GU' : null;
}

/** Ô A3: máy, loại sắt, dài cây, lưỡi, tề đầu; null = không đọc được 3 thứ bắt buộc. */
function readSetup(a3: string) {
  const main = /sắt (.{1,60}?) ?[–—-] ?cây ?(\d[\d.,]{0,15}) ?mm/iu.exec(a3);
  const machine = machineOf(a3);
  const stockLengthMm = main ? parseCellNumber(main[2]) : null;
  if (!main || !machine || !stockLengthMm) return null;
  const kerf = /lưỡi ?(\d[\d.,]{0,15}) ?mm/iu.exec(a3);
  const trim = /tề đầu ?(\d[\d.,]{0,15}) ?mm/iu.exec(a3);
  return {
    machine,
    specText: main[1].trim(),
    stockLengthMm,
    kerfMm: (kerf && parseCellNumber(kerf[1])) ?? 1,
    trimMm: (trim && parseCellNumber(trim[1])) ?? 0,
  };
}

/** Tên bộ phận: đoạn sau gạch nối cuối của dòng cuối, bỏ phần "TẬN DỤNG…". */
function partName(lines: string[]): string {
  const kept = lines
    .map((line) => {
      const at = line.toUpperCase().indexOf('TẬN DỤNG');
      const head = at < 0 ? line : line.slice(0, at).trim();
      return head.replace(/ ?[–—(-]$/u, '');
    })
    .filter((line) => line !== '');
  const parts = (kept[kept.length - 1] ?? '').split(/ [–—-] /u);
  return parts.length > 1 ? parts[parts.length - 1].trim() : '';
}

function segmentHeader(title: string): Omit<ParsedCutSegment, 'count' | 'cutLengthMm'> {
  const lines = title
    .split(/[\r\n]+/)
    .map(cleanText)
    .filter((line) => line !== '');
  const first = lines[0] ?? '';
  // "V15 450", "H13-26x0.6" là quy cách sắt (cột không có ký hiệu), không phải ký hiệu đứng đầu dòng.
  const isSpec = /^(?:V|H|FI)\d+(?:[.,]\d+)?(?: ?[x×*-] ?| )\d/iu.test(first);
  const symbol = isSpec ? null : /^([A-Z]\d+'*|\d+[A-Z]'*)(?![A-Za-z0-9])/.exec(first);
  const upper = lines.join(' ').toUpperCase();
  return {
    symbol: symbol ? symbol[1] : null,
    name: partName(lines),
    pin: upper.includes('CHỐT'),
    salvage: upper.includes('TẬN DỤNG'),
    miter: upper.includes('CẮT XÉO'),
  };
}

/** Khớp trọn chữ: cột đoạn tên "DƯỚI TRÁI" không phải cột "Dư /cây". */
function startsWithWords(title: string, words: string): boolean {
  return title.startsWith(words) && !/^\p{L}/u.test(title.slice(words.length));
}

/** Phân cột theo tiêu đề (không theo vị trí); cột đoạn là cột còn lại có số ở dòng "DÀI". */
function readColumns(rows: Rows, header: number): TableColumns {
  const columns: TableColumns = { segments: [] };
  const width = Math.max(rows[header]?.length ?? 0, rows[header + 1]?.length ?? 0);
  for (let i = 1; i < width; i++) {
    const title = cellOf(rows, header, i);
    const low = cleanText(title).toLowerCase();
    const fixed = NON_SEGMENT_HEADERS.find((h) => startsWithWords(low, h.prefix));
    if (fixed) {
      if (fixed.key) columns[fixed.key] ??= i;
      continue;
    }
    const length = parseCellNumber(cellOf(rows, header + 1, i));
    if (!length || length > MAX_SEGMENT_MM) continue;
    const head = segmentHeader(title);
    const pin = head.pin || length === PIN_LENGTH_MM;
    columns.segments.push({ index: i, segment: { cutLengthMm: length, ...head, pin } });
  }
  return columns;
}

function wholeNumber(text: string, max: number): number | null {
  const n = parseCellNumber(text);
  return n !== null && Number.isInteger(n) && n <= max ? n : null;
}

/** Dòng kiểu cắt: số nguyên dương ở cột A và có ít nhất 1 đoạn. */
function readPattern(rows: Rows, r: number, columns: TableColumns): ParsedCutPattern | null {
  const patternNo = wholeNumber(cellOf(rows, r, 0), Number.MAX_SAFE_INTEGER);
  if (!patternNo) return null;
  const segments: ParsedCutSegment[] = [];
  for (const { index, segment } of columns.segments) {
    const count = wholeNumber(cellOf(rows, r, index), CUT_MAX_BARS);
    if (count) segments.push({ ...segment, count });
  }
  if (segments.length === 0) return null;
  const at = (col: number | undefined) => (col === undefined ? '' : cellOf(rows, r, col));
  return {
    rowIndex: r,
    patternNo,
    bars: wholeNumber(at(columns.bars), CUT_MAX_BARS),
    offcutMm: parseSignedNumber(at(columns.offcut)),
    bundles: parseBundleText(at(columns.bundles)),
    note: at(columns.note).trim(),
    segments,
  };
}

/** Dừng ở "Tổng cắt": phía dưới còn bảng đơn / 1 bộ / người lập, không phải kiểu cắt. */
function readPatterns(rows: Rows, header: number): ParsedCutPattern[] {
  const columns = readColumns(rows, header);
  const patterns: ParsedCutPattern[] = [];
  for (let r = header + 2; r < rows.length; r++) {
    if (headCell(rows, r).toLowerCase().startsWith('tổng cắt')) break;
    const pattern = readPattern(rows, r, columns);
    if (pattern) patterns.push(pattern);
  }
  return patterns;
}

function isWeldJoin(rows: Rows): boolean {
  if (headCell(rows, 1).toUpperCase().startsWith('SAU HÀN NỐI')) return true;
  return rows.some(
    (row) =>
      Array.isArray(row) &&
      row.some(
        (cell) =>
          typeof cell === 'string' && cleanText(cell).toUpperCase().includes('HÀN NỐI ĐUÔI'),
      ),
  );
}

function parseSheet(name: string, rows: Rows): ParsedCutSheet {
  if (isWeldJoin(rows)) return { name, status: 'WELD_JOIN' };
  const header = rows.findIndex((_, r) => headCell(rows, r).toLowerCase() === 'kiểu');
  if (header < 0) return { name, status: 'SKIPPED' };
  const setup = readSetup(headCell(rows, 2));
  if (!setup) return { name, status: 'SHEET_BAD' };
  return { name, status: 'OK', ...setup, patterns: readPatterns(rows, header) };
}

type Title = ParsedCutFile['titles'][number];

/** Khúc mô tả "V15 100 CẮT XÉO …" chen giữa tên hàng và số bộ: nằm giữa hai dấu gạch, bắt đầu bằng cỡ sắt. */
const MITER_NOTE =
  / [–—-] (?=(?:V|H|FI|PHI|Ø)? ?\d)(?:(?! [–—-] )[^×+])*CẮT XÉO(?:(?! [–—-] )[^×+])*(?= [–—-] )/iu;

/** Ô A2: "LỆNH CẮT SẮT {tên} – SỐ LƯỢNG {n} BỘ" hoặc "… GỘP ĐƠN: {tên} ×{n} + {tên} ×{n}". */
function readTitles(a2: string): Title[] {
  const text = a2
    .replace(/ ?[–—-] ?NGÀY IN LỆNH.*$/iu, '')
    .replace(/ ?[–—-] ?PHẦN \d+ ?\/ ?\d+$/iu, '')
    .replace(MITER_NOTE, '');
  const merged = /gộp đơn ?: ?(.+)$/iu.exec(text);
  if (merged) {
    const parts = [...merged[1].matchAll(/(.+?) ?× ?(\d{1,9})(?: \+ |$)/gu)];
    const covered = parts.reduce((sum, m) => sum + m[0].length, 0);
    if (covered !== merged[1].length) return [];
    return parts.map((m) => ({ name: m[1].trim(), sets: Number(m[2]) }));
  }
  const single = /^lệnh cắt sắt (.+?) ?[–—-] ?số lượng ([\d.]{1,12}) ?bộ$/iu.exec(text);
  if (!single) return [];
  const sets = Number(single[2].replace(/\./g, ''));
  return [{ name: single[1].trim(), sets: Number.isInteger(sets) && sets > 0 ? sets : null }];
}

export function parseCutFile(file: CutImportFileInput): ParsedCutFile {
  const titles = new Map<string, Title>();
  const sheets = file.sheets.map((input) => {
    const rows: Rows = Array.isArray(input.rows) ? input.rows : [];
    const sheet = parseSheet(input.name, rows);
    if (sheet.status === 'OK') {
      for (const t of readTitles(headCell(rows, 1))) titles.set(JSON.stringify(t), t);
    }
    return sheet;
  });
  return {
    key: file.key,
    fileName: file.fileName,
    sheets,
    unreadable: sheets.every((s) => s.status === 'SKIPPED'),
    titles: [...titles.values()],
  };
}

/**
 * Dấu nội dung để nhận 2 file trùng nhau (bỏ khoá, tên file, tên sheet). null = không có bảng nào đọc
 * được nên không so.
 */
export function cutContentSignature(file: ParsedCutFile): string | null {
  if (!file.sheets.some((s) => s.status === 'OK')) return null;
  const sheets = file.sheets.map((s) => ({ ...s, name: '' }));
  return JSON.stringify([file.titles, sheets]);
}

export function summarizeCutFile(file: ParsedCutFile): CutFileSummary {
  return {
    key: file.key,
    fileName: file.fileName,
    unreadable: file.unreadable,
    sheets: file.sheets.map((s) =>
      s.status === 'OK'
        ? {
            name: s.name,
            status: s.status,
            machine: s.machine,
            specText: s.specText,
            stockLengthMm: s.stockLengthMm,
            bars: s.patterns.reduce((sum, p) => sum + (p.bars ?? 0), 0),
          }
        : {
            name: s.name,
            status: s.status,
            machine: null,
            specText: null,
            stockLengthMm: null,
            bars: 0,
          },
    ),
  };
}
