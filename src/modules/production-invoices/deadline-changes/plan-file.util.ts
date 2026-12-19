/**
 * File Kế hoạch SX của KHSX (Quản lý trả lời 9 câu ngày 09/12/2026) - hàm THUẦN: đọc lưới chữ của file thành dòng lệnh + ngày mốc, tìm lệnh
 * theo số LSX, so cột lệch. Không truy cập DB.
 *
 * Bố cục (bản chốt 30/11): mỗi tháng 1 sheet tên dạng "T12-2026", dòng tiêu đề có ô "Lệnh", mỗi lệnh 1 dòng. Đọc cột theo TÊN cột (Câu 1.1)
 * nên thêm / đổi chỗ cột không sao, đổi tên cột thì phải sửa `PLAN_COLUMNS`. Ngày ghi "dd/mm" không có năm: năm lấy theo tên sheet, chọn
 * năm làm ngày gần tháng của sheet nhất (sheet T12-2026 gặp "05/01" → 2027; sheet T01-2027 gặp "28/12" → 2026).
 *
 * Cột → mốc (Câu 3): Bắt đầu cắt (N1) → Bắt đầu Phôi (ngày đầu) · Sắt–dây–đinh–nút về → Mua VT khung & đan (ngày cuối) · Phôi xong → Phôi ·
 * Thu mảnh đủ → Nhập đan · Đóng gói → Bắt đầu đóng gói (ngày đầu) + Đóng gói (ngày cuối). Mốc file không có tự dời theo mốc trước (Câu 3.4,
 * `resolveAutoShift`). Ô có chữ kèm ngày lấy ngày; ô "—", "đã có", trống → giữ mốc cũ (Câu 3.5).
 */
import { DeadlineFieldKey, DeadlineValues, PlanFileInput } from './deadline-changes.types';

export type PlanColumnKey =
  | 'lenh'
  | 'workshop'
  | 'qty'
  | 'customer'
  | 'wire'
  | 'cushion'
  | 'n1'
  | 'material'
  | 'phoi'
  | 'thuManh'
  | 'packaging'
  | 'delivery';

/** Chữ thường, NFC, gộp khoảng trắng - để so tiêu đề / tên. */
export const normText = (s: string): string =>
  s.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();

/** Tiêu đề cột trong file (đã `normText`) → khoá. Nhãn = tên cột trong file bản 30/11 (để báo cột thiếu). */
export const PLAN_COLUMNS: { key: PlanColumnKey; label: string; test: (h: string) => boolean }[] = [
  { key: 'lenh', label: 'Lệnh', test: (h) => h === 'lệnh' || h === 'lệnh sx' },
  { key: 'workshop', label: 'Xưởng', test: (h) => h.startsWith('xưởng') },
  { key: 'qty', label: 'Số bộ / lệnh', test: (h) => h.startsWith('số bộ') },
  { key: 'customer', label: 'Mã khách (SKU / PO)', test: (h) => h.startsWith('mã khách') },
  { key: 'wire', label: 'Màu dây', test: (h) => h.startsWith('màu dây') },
  { key: 'cushion', label: 'Màu nệm', test: (h) => h.startsWith('màu nệm') },
  { key: 'n1', label: 'Bắt đầu cắt (N1)', test: (h) => h.startsWith('bắt đầu cắt') },
  {
    key: 'material',
    label: 'Sắt–dây–đinh–nút về',
    test: (h) => h.startsWith('sắt') && h.includes('về'),
  },
  { key: 'phoi', label: 'Phôi xong', test: (h) => h.startsWith('phôi xong') },
  { key: 'thuManh', label: 'Thu mảnh đủ', test: (h) => h.startsWith('thu mảnh') },
  { key: 'packaging', label: 'Đóng gói', test: (h) => h.startsWith('đóng gói') },
  { key: 'delivery', label: 'Hạn giao', test: (h) => h.startsWith('hạn giao') },
];

const COLUMN_LABEL = Object.fromEntries(PLAN_COLUMNS.map((c) => [c.key, c.label])) as Record<
  PlanColumnKey,
  string
>;

/** Cột ngày đổi mốc (Hạn giao chỉ để so lệch). */
export const PLAN_DATE_COLUMNS: PlanColumnKey[] = [
  'n1',
  'material',
  'phoi',
  'thuManh',
  'packaging',
];

// ─── Giới hạn + kiểm hình dạng dữ liệu FE gửi ────────────────────────────────────────────────────

export const PLAN_FILE_MAX_SHEETS = 30;
export const PLAN_FILE_MAX_ROWS = 5000;
export const PLAN_FILE_MAX_COLS = 80;
export const PLAN_FILE_MAX_CELL = 1000;
export const PLAN_FILE_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Kiểm + chuẩn hoá nội dung FE gửi (JSON trong phần `file` của multipart). Sai hình dạng → ném Error kèm câu báo (controller đổi thành 400).
 * Ô số / null được đổi thành chữ.
 */
export function parsePlanFileInput(raw: unknown): PlanFileInput {
  const fail = (msg: string): never => {
    throw new Error(msg);
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('Nội dung file không hợp lệ');
  const o = raw as Record<string, unknown>;
  const fileName = typeof o.fileName === 'string' ? o.fileName.trim().slice(0, 255) : '';
  if (!fileName) fail('Thiếu tên file');
  if (!Array.isArray(o.sheets) || o.sheets.length === 0) fail('File không có sheet nào');
  const sheetsRaw = o.sheets as unknown[];
  if (sheetsRaw.length > PLAN_FILE_MAX_SHEETS) fail(`File quá ${PLAN_FILE_MAX_SHEETS} sheet`);
  let totalRows = 0;
  const sheets = sheetsRaw.map((s) => {
    if (!s || typeof s !== 'object' || Array.isArray(s)) fail('Sheet không hợp lệ');
    const so = s as Record<string, unknown>;
    if (typeof so.name !== 'string') fail('Sheet thiếu tên');
    if (!Array.isArray(so.rows)) fail(`Sheet "${String(so.name)}" không có dòng`);
    const rowsRaw = so.rows as unknown[];
    totalRows += rowsRaw.length;
    if (totalRows > PLAN_FILE_MAX_ROWS) fail(`File quá ${PLAN_FILE_MAX_ROWS} dòng`);
    const rows = rowsRaw.map((r) => {
      if (r === null || r === undefined) return [];
      if (!Array.isArray(r)) fail('Dòng không hợp lệ');
      const cells = r as unknown[];
      if (cells.length > PLAN_FILE_MAX_COLS) fail(`Dòng quá ${PLAN_FILE_MAX_COLS} cột`);
      return cells.map((c) => {
        if (c === null || c === undefined) return '';
        if (typeof c === 'number' && Number.isFinite(c)) return String(c);
        if (typeof c === 'boolean') return String(c);
        if (typeof c !== 'string') return fail('Ô không hợp lệ');
        return c.length > PLAN_FILE_MAX_CELL ? c.slice(0, PLAN_FILE_MAX_CELL) : c;
      });
    });
    return { name: (so.name as string).slice(0, 100), rows };
  });
  return { fileName, sheets };
}

// ─── Bố cục sheet ────────────────────────────────────────────────────────────────────────────────

export interface SheetLayout {
  /** Chỉ số dòng tiêu đề (0 = dòng 1 của sheet). */
  headerRow: number;
  cols: Partial<Record<PlanColumnKey, number>>;
  /** Nhãn các cột không thấy. */
  missing: string[];
}

/** Tìm dòng tiêu đề (trong 15 dòng đầu, dòng có ô "Lệnh") rồi gán cột theo tên. null = sheet không phải sheet kế hoạch. */
export function findSheetLayout(rows: string[][]): SheetLayout | null {
  const isLenh = PLAN_COLUMNS[0].test;
  for (let r = 0; r < Math.min(rows.length, 15); r++) {
    const row = rows[r] ?? [];
    const lenhIdx = row.findIndex((c) => isLenh(normText(c ?? '')));
    if (lenhIdx < 0) continue;
    const cols: Partial<Record<PlanColumnKey, number>> = { lenh: lenhIdx };
    row.forEach((c, i) => {
      const h = normText(c ?? '');
      if (!h || i === lenhIdx) return;
      const col = PLAN_COLUMNS.find((pc) => pc.key !== 'lenh' && pc.test(h));
      if (col && cols[col.key] === undefined) cols[col.key] = i;
    });
    const missing = PLAN_COLUMNS.filter((c) => cols[c.key] === undefined).map((c) => c.label);
    return { headerRow: r, cols, missing };
  }
  return null;
}

/** "T12-2026" → { year: 2026, month: 12 }; null nếu tên sheet không có tháng-năm. */
export function sheetPeriod(name: string): { year: number; month: number } | null {
  const m = /T\s*(\d{1,2})\s*[-_./ ]\s*(\d{4})/i.exec(name);
  if (!m) return null;
  const month = Number(m[1]);
  const year = Number(m[2]);
  if (month < 1 || month > 12 || year < 2000 || year > 2999) return null;
  return { year, month };
}

// ─── Ngày ────────────────────────────────────────────────────────────────────────────────────────

const pad = (n: number) => String(n).padStart(2, '0');

/** 'YYYY-MM-DD' nếu ngày có thật, ngược lại null. */
function buildDay(y: number, m: number, d: number): string | null {
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

/** Năm cho ngày "dd/mm" không ghi năm: năm (trước / cùng / sau năm sheet) làm ngày gần giữa tháng của sheet nhất. */
export function inferYear(d: number, m: number, period: { year: number; month: number }): number {
  const ref = Date.UTC(period.year, period.month - 1, 15);
  let best = period.year;
  let bestDiff = Infinity;
  for (const y of [period.year - 1, period.year, period.year + 1]) {
    const diff = Math.abs(Date.UTC(y, m - 1, Math.min(d, 28)) - ref);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = y;
    }
  }
  return best;
}

export type PlanDateCell =
  | { kind: 'empty' }
  /** Ô có chữ nhưng không có ngày ("—", "đã có"...) → giữ mốc cũ. */
  | { kind: 'none'; raw: string }
  | { kind: 'ok'; days: string[] }
  | { kind: 'bad'; raw: string };

/** Chữ đánh dấu "không có ngày / giữ mốc cũ" quen dùng trong file - không cần ghi chú. */
const KEEP_MARKERS = new Set(['—', '–', '-', 'đã có', 'x']);

/**
 * Đọc 1 ô ngày: mọi cụm "dd/mm" hoặc "dd/mm/yyyy" theo thứ tự trong ô ("01/12→03/12", "15/01+16/01", "20/11 (xưởng đã làm)",
 * "17/11 (80 – Cont 2 LA) + 19/11"). Cụm không phải ngày có thật (31/02) → bad.
 */
export function parsePlanDateCell(
  raw: string,
  period: { year: number; month: number },
): PlanDateCell {
  const s = (raw ?? '').trim();
  if (!s) return { kind: 'empty' };
  const re = /(?<!\d)(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?(?![\d/])/g;
  const days: string[] = [];
  for (const m of s.matchAll(re)) {
    const d = Number(m[1]);
    const mo = Number(m[2]);
    const y = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : null;
    if (mo < 1 || mo > 12) return { kind: 'bad', raw: s };
    const day = buildDay(y ?? inferYear(d, mo, period), mo, d);
    if (!day) return { kind: 'bad', raw: s };
    days.push(day);
  }
  if (days.length === 0) return { kind: 'none', raw: s };
  return { kind: 'ok', days };
}

/** 'YYYY-MM-DD' → 'DD/MM'. */
export const dm = (day: string): string => `${day.slice(8, 10)}/${day.slice(5, 7)}`;

export interface PlanRowDates {
  /** Mốc KHSX ghi trong file (chỉ khoá có ngày). */
  explicit: DeadlineValues;
  /** Hạn giao ghi trong file (chỉ để so lệch, Câu 5.1). */
  delivery: string | null;
  errors: string[];
  notes: string[];
  /** Dòng có ít nhất 1 ô ngày mốc đọc được. */
  hasDates: boolean;
}

/** Cột ngày → mốc + lấy ngày đầu / cuối của ô (Câu 3). */
const DATE_TARGETS: { col: PlanColumnKey; key: DeadlineFieldKey; pick: 'first' | 'last' }[] = [
  { col: 'n1', key: 'stage.PHOI_START', pick: 'first' },
  { col: 'material', key: 'materialDeadline', pick: 'last' },
  { col: 'phoi', key: 'stage.FRAME_PHOI', pick: 'last' },
  { col: 'thuManh', key: 'stage.WEAVING', pick: 'last' },
  { col: 'packaging', key: 'stage.PACKAGING_START', pick: 'first' },
  { col: 'packaging', key: 'stage.PACKAGING', pick: 'last' },
];

/** Ngày mốc của 1 dòng file + lỗi / ghi chú của dòng (Câu 3, 3.5, 6.1). */
export function readRowDates(
  cells: Partial<Record<PlanColumnKey, string>>,
  period: { year: number; month: number },
): PlanRowDates {
  const out: PlanRowDates = {
    explicit: {},
    delivery: null,
    errors: [],
    notes: [],
    hasDates: false,
  };
  const parsed = new Map<PlanColumnKey, PlanDateCell>();
  for (const col of [...PLAN_DATE_COLUMNS, 'delivery' as const]) {
    const raw = cells[col];
    if (raw === undefined) continue;
    const p = parsePlanDateCell(raw, period);
    parsed.set(col, p);
    if (p.kind === 'bad')
      out.errors.push(`Ô ${COLUMN_LABEL[col]} có ngày không hợp lệ: '${p.raw}'`);
    else if (p.kind === 'none' && !KEEP_MARKERS.has(normText(p.raw)) && col !== 'delivery') {
      out.notes.push(`Ô ${COLUMN_LABEL[col]} không có ngày ('${p.raw}') – giữ mốc cũ`);
    } else if (p.kind === 'ok' && p.days.length > 1 && p.days[p.days.length - 1] < p.days[0]) {
      out.errors.push(
        `Ô ${COLUMN_LABEL[col]} có ngày sau sớm hơn ngày trước: '${(cells[col] ?? '').trim()}'`,
      );
    }
  }
  for (const t of DATE_TARGETS) {
    const p = parsed.get(t.col);
    if (p?.kind !== 'ok') continue;
    out.explicit[t.key] = t.pick === 'first' ? p.days[0] : p.days[p.days.length - 1];
    out.hasDates = true;
  }
  const delivery = parsed.get('delivery');
  if (delivery?.kind === 'ok') out.delivery = delivery.days[0];
  // Câu 6.1 (Quản lý: gõ nhầm): đóng gói ngày đầu trùng / trước Thu mảnh đủ → lỗi dòng, KHSX sửa file rồi tải lại.
  const packStart = out.explicit['stage.PACKAGING_START'];
  const weaving = out.explicit['stage.WEAVING'];
  if (packStart && weaving && packStart <= weaving) {
    out.errors.push(
      `Đóng gói (${dm(packStart)}) trùng hoặc trước Thu mảnh đủ (${dm(weaving)}) – sửa file rồi tải lại`,
    );
  }
  return out;
}

// ─── Dòng lệnh ───────────────────────────────────────────────────────────────────────────────────

/** Chữ cột Lệnh trông như mã lệnh (GP-193, C24H-005B (Antares), MY-324 (I41)) - dòng tổng / tiêu đề phụ thì không. */
export const looksLikeLenh = (s: string): boolean => /^[A-Za-z0-9]+[-_][A-Za-z0-9]/.test(s.trim());

/** Dòng hàng gỗ (cột Xưởng "Gỗ (tổ anh Tuấn)") - phần mềm chưa đi luồng này, bỏ qua (Câu 7.1). */
export const isWoodWorkshop = (s: string | undefined): boolean =>
  normText(s ?? '').startsWith('gỗ');

export interface PlanFileDataRow {
  sheet: string;
  /** Dòng trong sheet, 1 = dòng đầu. */
  rowNumber: number;
  lenh: string;
  cells: Partial<Record<PlanColumnKey, string>>;
  period: { year: number; month: number };
}

export interface PlanFileSheetRead {
  name: string;
  rows: PlanFileDataRow[];
  /** Lý do bỏ cả sheet / cột không thấy (null = bình thường). */
  note: string | null;
}

/** Đọc mọi sheet (Câu 1.2): bỏ sheet không có dòng tiêu đề "Lệnh" / không có tháng-năm trong tên; dòng không giống mã lệnh thì bỏ. */
export function readPlanSheets(input: PlanFileInput): PlanFileSheetRead[] {
  return input.sheets.map((sheet) => {
    const layout = findSheetLayout(sheet.rows);
    if (!layout)
      return { name: sheet.name, rows: [], note: 'Không có dòng tiêu đề "Lệnh" – bỏ qua sheet' };
    const period = sheetPeriod(sheet.name);
    if (!period) {
      return {
        name: sheet.name,
        rows: [],
        note: 'Tên sheet không có tháng-năm (vd T12-2026) nên không biết năm của ngày – bỏ qua sheet',
      };
    }
    const hasDateCol = PLAN_DATE_COLUMNS.some((c) => layout.cols[c] !== undefined);
    if (!hasDateCol)
      return { name: sheet.name, rows: [], note: 'Không thấy cột ngày nào – bỏ qua sheet' };
    const rows: PlanFileDataRow[] = [];
    for (let r = layout.headerRow + 1; r < sheet.rows.length; r++) {
      const raw = sheet.rows[r] ?? [];
      const lenh = (raw[layout.cols.lenh!] ?? '').trim();
      if (!lenh || !looksLikeLenh(lenh)) continue;
      const cells: Partial<Record<PlanColumnKey, string>> = {};
      for (const [key, idx] of Object.entries(layout.cols) as [PlanColumnKey, number][]) {
        cells[key] = raw[idx] ?? '';
      }
      rows.push({ sheet: sheet.name, rowNumber: r + 1, lenh, cells, period });
    }
    const note = layout.missing.length
      ? `Không thấy cột: ${layout.missing.join(', ')} – cột này không được đọc`
      : null;
    return { name: sheet.name, rows, note };
  });
}

// ─── Tìm lệnh theo số LSX (Câu 2) ────────────────────────────────────────────────────────────────

/** Khoá so số LSX: NFC, chữ thường, bỏ mọi khoảng trắng ("GP-190 (bàn)" = "gp-190(bàn)"). */
export const lsxKey = (s: string): string => s.normalize('NFC').toLowerCase().replace(/\s+/g, '');

/** Phần trong ngoặc là phần bàn / ghế / sofa I41-I42 → KHÔNG bỏ ngoặc khi tìm lại (bỏ thì dễ áp nhầm sang phần kia). */
const PART_MARKER = /^(bàn|ghế|i\d+)$/;

/** Câu 2.3: "C24H-001 (TIM IEA 0001)" → "C24H-001"; phần bàn / ghế / sofa ("GP-190 (bàn)") hoặc không có ngoặc → null. */
export function stripLenhSuffix(lenh: string): string | null {
  const m = /^(.*?)\s*\(([^()]*)\)\s*$/.exec(lenh.trim());
  if (!m || !m[1].trim()) return null;
  if (PART_MARKER.test(lsxKey(m[2]))) return null;
  return m[1].trim();
}

export interface LsxCandidate {
  id: string;
  lsxCode: string;
  /** Dòng của lệnh đã huỷ - không ghép làm "dòng cùng lệnh" (GP-214-2), chỉ ghép khi trùng đúng số. */
  cancelled: boolean;
}

export interface PlanRowMatch {
  items: LsxCandidate[];
  notes: string[];
  errors: string[];
}

/**
 * Ghép từng dòng file với dòng SKU trên phần mềm (Câu 2):
 * - số LSX trùng nguyên chữ (không phân biệt hoa thường / khoảng trắng);
 * - cộng các dòng "<số>-2", "<số>-3"... cùng lệnh (Câu 2.4: GP-214, GP-214-2, GP-214-3 áp cùng ngày), trừ dòng đã có dòng file riêng;
 * - không thấy gì thì bỏ phần trong ngoặc rồi tìm lại (Câu 2.3), trừ phần bàn / ghế / sofa;
 * - 1 dòng SKU khớp từ 2 dòng file trở lên → lỗi cả các dòng đó.
 */
export function matchPlanRows(lenhs: string[], candidates: LsxCandidate[]): PlanRowMatch[] {
  const exact = new Map<string, LsxCandidate[]>();
  const byBase = new Map<string, LsxCandidate[]>();
  for (const c of candidates) {
    const key = lsxKey(c.lsxCode);
    exact.set(key, [...(exact.get(key) ?? []), c]);
    const m = /^(.+)-(\d+)$/.exec(key);
    if (m && !c.cancelled) byBase.set(m[1], [...(byBase.get(m[1]) ?? []), c]);
  }
  const keys = lenhs.map(lsxKey);
  const exactIds = new Set<string>();
  for (const k of keys) for (const c of exact.get(k) ?? []) exactIds.add(c.id);

  const find = (k: string): LsxCandidate[] => {
    // Rà soát 19/12: trùng số có cả dòng sống lẫn dòng đã huỷ (lệnh gộp huỷ 1 SKU) -> chỉ lấy dòng sống, để "Số bộ"
    // không cộng SKU huỷ và không báo "Lệnh đã Kết thúc" giả. Huỷ hết thì giữ để báo đúng lệnh đã huỷ.
    const allOwn = exact.get(k) ?? [];
    const own = allOwn.some((c) => !c.cancelled) ? allOwn.filter((c) => !c.cancelled) : allOwn;
    const siblings = (byBase.get(k) ?? []).filter((c) => !exactIds.has(c.id));
    return [...own, ...siblings];
  };
  const results: PlanRowMatch[] = lenhs.map((lenh, i) => {
    const res: PlanRowMatch = { items: find(keys[i]), notes: [], errors: [] };
    if (res.items.length === 0) {
      const stripped = stripLenhSuffix(lenh);
      if (stripped) {
        res.items = find(lsxKey(stripped)).filter((c) => !exactIds.has(c.id));
        if (res.items.length > 0) {
          res.notes.push(`Tìm theo số LSX "${stripped}" (bỏ phần trong ngoặc)`);
        }
      }
    }
    return res;
  });

  // 1 dòng SKU khớp nhiều dòng file → lỗi các dòng đó.
  const rowsByItem = new Map<string, number[]>();
  results.forEach((r, i) =>
    r.items.forEach((c) => rowsByItem.set(c.id, [...(rowsByItem.get(c.id) ?? []), i])),
  );
  for (const [id, rowIdx] of rowsByItem) {
    if (rowIdx.length < 2) continue;
    const code = candidates.find((c) => c.id === id)?.lsxCode ?? id;
    const others = rowIdx.map((i) => `"${lenhs[i]}"`).join(', ');
    for (const i of rowIdx) {
      results[i].errors.push(
        `Số LSX ${code} khớp nhiều dòng trong file (${others}) – sửa cột Lệnh cho khỏi trùng`,
      );
    }
  }
  return results;
}

// ─── Cột lệch (Câu 4) ────────────────────────────────────────────────────────────────────────────

/** "Phú An (phôi + hàn)" / "Xưởng Phú An" → "phú an". */
export const normWorkshop = (s: string): string =>
  normText(s.replace(/\([^)]*\)/g, ' '))
    .replace(/^xưởng\s+/, '')
    .trim();

/** Số bộ trong file ("295", "1.020", "1,020") → số; không phải số → null. */
export function parseQty(s: string | undefined): number | null {
  const t = (s ?? '').trim();
  if (!/^\d[\d.,\s]*$/.test(t)) return null;
  const n = Number(t.replace(/[.,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
}

/** PO / mã đơn của phần mềm có nằm trong ô "Mã khách (SKU / PO)" không (bỏ khoảng trắng, không phân biệt hoa thường). */
export function poMentioned(fileText: string, code: string): boolean {
  const compact = (s: string) => s.normalize('NFC').toUpperCase().replace(/\s+/g, '');
  return compact(fileText).includes(compact(code));
}

/**
 * Màu trong file có khớp tên vật tư màu trên phần mềm không - so lỏng: bỏ phần trong ngoặc, tách theo "+ , ; /", bỏ cụm toàn số
 * ("đen 60 + xám pha 35" → "đen", "xám pha"); khớp nếu tên trên phần mềm chứa 1 trong các phần.
 */
export function colorMatches(fileText: string, erpName: string): boolean {
  const erp = normText(erpName);
  const parts = normText(fileText.replace(/\([^)]*\)/g, ' '))
    .split(/[+,;/]/)
    .map((p) =>
      p
        .split(' ')
        .filter((w) => w && !/^\d+$/.test(w))
        .join(' ')
        .trim(),
    )
    .filter((p) => p.length >= 2);
  if (parts.length === 0) return true;
  return parts.some((p) => erp.includes(p));
}
