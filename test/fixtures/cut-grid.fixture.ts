/**
 * Dựng lưới chữ đúng khuôn sheet "LỆNH CẮT SẮT" của tool cắt, dùng tên giả (repo công khai, không chép file mẫu thật).
 * Kèm dữ liệu ERP giả cho phần kiểm. Chỉ dùng cho spec của `cutting-proposals/cut-import`.
 */
import type {
  CutCheckContext,
  CutDemandRow,
  CutImportFileInput,
  CutMachine,
  CutSteel,
} from '../../src/modules/cutting-proposals/cut-import/cut-import.types';

export type CellValue = number | string | null;

export interface SegDef {
  header: string;
  length: number | string;
  /** Cột nằm sau cùng (sau Số cây, Tổng nhát, GHI CHÚ...), như cột TẬN DỤNG. */
  atEnd?: boolean;
}

export interface PatDef {
  /** Theo thứ tự `segments`; null = ô trống. */
  counts: CellValue[];
  no?: CellValue;
  bars?: CellValue;
  /** Bỏ trống = số tính lại (laser: trừ thêm 23). */
  offcut?: CellValue;
  bundle?: string;
  note?: string;
}

export type MetaKey = 'pieces' | 'cuts' | 'offcut' | 'bars' | 'totalCuts' | 'note' | 'bundle';

export interface SheetDef {
  name?: string;
  machine?: CutMachine;
  spec?: string;
  stock?: number;
  kerf?: number;
  trim?: number;
  /** Ô A2. */
  title?: string;
  /** Ghi đè nguyên ô A3. */
  a3?: string;
  segments?: SegDef[];
  patterns: PatDef[];
  bundleColumn?: boolean;
  noteColumn?: boolean;
  metaOrder?: MetaKey[];
  /** Dòng thêm sau cùng. */
  footer?: string[][];
}

export const SEG_A: SegDef = {
  header: 'A1\nV15x0.6 (2T)\n01.1.1 – KHUNG TỰA',
  length: 600,
};
export const SEG_B: SegDef = { header: 'B1\nV15x0.6 450\n01.2 – NAN NGỒI', length: 450 };

const MACHINE_LABEL: Record<CutMachine, string> = {
  LASER: 'LAZE 1',
  TU_DONG: 'MÁY CẮT TỰ ĐỘNG 1',
  GAT_GU: 'MÁY GẬT GÙ',
};

const META_TITLE: Record<MetaKey, string> = {
  pieces: 'Số đoạn /cây',
  cuts: 'Số nhát /cây',
  offcut: 'Dư /cây (mm)',
  bars: 'Số cây',
  totalCuts: 'Tổng nhát',
  note: 'GHI CHÚ',
  bundle: 'SỐ BÓ',
};

const text = (v: CellValue | undefined): string => (v == null ? '' : String(v));
const num = (v: CellValue | undefined): number => Number(text(v).replace(',', '.')) || 0;
const round1 = (n: number): number => Math.round(n * 10) / 10;

export function buildSheet(def: SheetDef): { name: string; rows: string[][] } {
  const machine = def.machine ?? 'LASER';
  const spec = def.spec ?? 'V15x0.6';
  const stock = def.stock ?? 6000;
  const kerf = def.kerf ?? 1;
  const trim = def.trim ?? 5;
  const segments = def.segments ?? [SEG_A, SEG_B];
  const meta: MetaKey[] = def.metaOrder ?? [
    'pieces',
    'cuts',
    'offcut',
    'bars',
    'totalCuts',
    ...(def.noteColumn ? (['note'] as const) : []),
    ...(def.bundleColumn ? (['bundle'] as const) : []),
  ];
  const cols: ({ seg: number } | { meta: MetaKey })[] = [
    ...segments.flatMap((s, i) => (s.atEnd ? [] : [{ seg: i }])),
    ...meta.map((m) => ({ meta: m })),
    ...segments.flatMap((s, i) => (s.atEnd ? [{ seg: i }] : [])),
  ];

  const header = ['Kiểu', ...cols.map((c) => ('seg' in c ? segments[c.seg].header : ''))];
  cols.forEach((c, i) => {
    if ('meta' in c) header[i + 1] = META_TITLE[c.meta];
  });
  const lengths = [
    'DÀI (mm)',
    ...cols.map((c) => ('seg' in c ? text(segments[c.seg].length) : '')),
  ];

  const totals = segments.map(() => 0);
  let totalPieces = 0;
  const patternRows = def.patterns.map((p, k) => {
    const sum = p.counts.reduce<number>((t, c, i) => t + num(c) * num(segments[i].length), 0);
    const count = p.counts.reduce<number>((t, c) => t + num(c), 0);
    const computed = round1(stock - trim - sum - kerf * count);
    const offcut =
      p.offcut === undefined ? (machine === 'LASER' ? round1(computed - 23) : computed) : p.offcut;
    const bars = p.bars === undefined ? 10 : p.bars;
    p.counts.forEach((c, i) => (totals[i] += num(c) * num(bars)));
    totalPieces += count;
    const values: Record<MetaKey, string> = {
      pieces: String(count),
      cuts: String(count + 1),
      offcut: text(offcut),
      bars: text(bars),
      totalCuts: String((count + 1) * num(bars)),
      note: p.note ?? '',
      bundle: p.bundle ?? '',
    };
    return [
      text(p.no === undefined ? k + 1 : p.no),
      ...cols.map((c) => ('seg' in c ? text(p.counts[c.seg]) : values[c.meta])),
    ];
  });

  const summaryRow = (label: string, values: number[]): string[] => [
    label,
    ...cols.map((c) => ('seg' in c ? String(values[c.seg]) : '')),
  ];
  const a3 =
    def.a3 ??
    `${MACHINE_LABEL[machine]}: Sắt ${spec} – cây ${stock}mm  ||  Cắt ${totalPieces} đoạn ` +
      `(${segments.length} chi tiết)  ||  Lưỡi ${kerf}mm  ||  Tề đầu ${trim}mm`;
  const rows: string[][] = [
    ['CÔNG TY MẪU'],
    [def.title ?? 'LỆNH CẮT SẮT GHẾ MẪU – SỐ LƯỢNG 100 BỘ'],
    [a3],
    ['Ngày 01 tháng 01 năm 2026        Người cắt: ………'],
    [''],
    header,
    lengths,
    ...patternRows,
    summaryRow('Tổng cắt', totals),
    summaryRow('Cần cắt', totals),
    summaryRow(
      'Dư',
      totals.map(() => 0),
    ),
    // Bẫy cho luật 4: dưới "Tổng cắt" có dòng đơn, số bộ, và cả dòng cột A là số.
    summaryRow(
      'Đơn GHẾ MẪU ×100',
      totals.map(() => 3),
    ),
    summaryRow(
      'SL /1 bộ (100 bộ)',
      totals.map(() => 2),
    ),
    summaryRow(
      '7',
      totals.map(() => 7),
    ),
    ['', 'Người lập'],
    ['100', 'Người mẫu'],
    ...(def.footer ?? []),
  ];
  return { name: def.name ?? `${spec} ${stock}`, rows };
}

/** Sheet không có dòng "Kiểu" (vd bảng chia máy). */
export function plainSheet(name = 'CHIA MÁY'): { name: string; rows: string[][] } {
  return {
    name,
    rows: [['CÔNG TY MẪU'], ['BẢNG CHIA MÁY'], ['STT', 'Máy'], ['1', 'LAZE 1']],
  };
}

export function buildFile(
  key: string,
  sheets: (SheetDef | { name: string; rows: string[][] })[],
  fileName = `LENH_CAT_${key}.xlsx`,
): CutImportFileInput {
  return { key, fileName, sheets: sheets.map((s) => ('rows' in s ? s : buildSheet(s))) };
}

// ---------- Dữ liệu ERP giả ----------

export const STEELS: CutSteel[] = [
  { materialId: 'm15', name: 'Sắt vuông 6zem', spec: '15' },
  { materialId: 'm16a', name: 'Sắt vuông 6zem', spec: '16' },
  { materialId: 'm16b', name: 'Sắt vuông 7zem', spec: '16' },
  { materialId: 'm16c', name: 'Sắt vuông 9zem', spec: '16' },
  { materialId: 'mh', name: 'Sắt hộp 8zem', spec: '13x26' },
  { materialId: 'mh2', name: 'Sắt hộp 8zem', spec: '25x50' },
  { materialId: 'mfi', name: 'Sắt phi 6zem', spec: 'Ø19' },
  { materialId: 'm14', name: 'Sắt vuông 6zem', spec: '14' },
];

export function demandRow(
  materialId: string,
  cutLengthMm: number,
  need: number,
  stockFree = 0,
  segmentSpecId = `${materialId}-${cutLengthMm}`,
): CutDemandRow {
  return {
    materialId,
    cutLengthMm,
    segmentSpecId,
    names: [`Đoạn ${cutLengthMm}`],
    need,
    stockFree,
  };
}

export function buildContext(over: Partial<CutCheckContext> = {}): CutCheckContext {
  return {
    steels: STEELS,
    demand: [demandRow('m15', 600, 50), demandRow('m15', 450, 60)],
    standardLengthsByMaterial: {},
    defaultStandardLengths: [6000],
    boughtBars: [],
    oddBars: [],
    bundleFactorsBySpec: {},
    defaultBundleFactors: [],
    workshop: { name: 'Xưởng Mẫu', hasLaser: true },
    draftSkuCodes: [],
    ...over,
  };
}
