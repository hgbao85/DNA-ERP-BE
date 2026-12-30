/**
 * Kiểm bảng cắt với định mức và kho Phôi (thiết kế mục 9.0, luật 11-28). Hàm thuần: cùng đầu vào cho
 * cùng kết quả, không đụng DB. Câu chặn / nhắc hiện thẳng cho thống kê Phôi.
 */
import { createHash } from 'node:crypto';
import { decomposeBars } from '../solver-ts/machine-split';
import { cutContentSignature, parseCutFile, summarizeCutFile } from './cut-file-parser.util';
import { formatNumber, round1, round2, tenths, wholeMm } from './cut-import-format.util';
import {
  CUT_CUSTOM_LENGTH_STEP_MM,
  CUT_LENGTH_TOLERANCE_MM,
  CUT_STOCK_LENGTH_MAX_MM,
  CUT_STOCK_LENGTH_MIN_MM,
} from './cut-import.types';
import type {
  CutBlockCode,
  CutCheckContext,
  CutCheckInput,
  CutCheckResult,
  CutDemandRow,
  CutImportEdits,
  CutIssue,
  CutLine,
  CutMachine,
  CutPatternRow,
  CutSegmentRow,
  CutSegmentStatus,
  CutSteel,
  CutWarningCode,
  ParsedCutFile,
  ParsedCutPattern,
  ParsedCutSegment,
  ParsedCutSheet,
} from './cut-import.types';
import {
  erpSteelKey,
  isHandCutSize,
  fileSteelKey,
  isPlateSteel,
  matchSteel,
  steelLabel,
  steelWidthMm,
} from './cut-steel-match.util';

/** Sai số khi so "dư trong file" với dư tính lại. */
const OFFCUT_SLACK_MM = 0.11;
/** Phần kẹp cuối cây của máy laser (mức mặc định của tool). */
const CLAMP_MM = 60;
/** Đoạn cắt xéo bớt dưới mức này thì coi như không xếp lồng. */
const MITER_SAVED_MIN_MM = 0.05;
/** Trên số cây này thì xếp trước bó lớn nhất rồi mới chia tối ưu phần còn lại (giữ thời gian chạy). */
const BUNDLE_DP_MAX = 2000;
const STOCK_LEFT_MAX_ITEMS = 5;

type OkSheet = Extract<ParsedCutSheet, { status: 'OK' }>;

/** Câu chặn gom theo nhóm để trả đúng thứ tự: file, loại sắt, kiểu cắt, dài cây, đoạn. */
interface Issues {
  file: CutIssue<CutBlockCode>[];
  steel: CutIssue<CutBlockCode>[];
  pattern: CutIssue<CutBlockCode>[];
  length: CutIssue<CutBlockCode>[];
  segment: CutIssue<CutBlockCode>[];
  warnings: CutIssue<CutWarningCode>[];
}

interface Source {
  fileKey: string;
  sheetIndex: number;
  sheet: OkSheet;
}

interface SteelPick {
  materialId: string | null;
  chosen: { specText: string; materialIds: string[] } | null;
}

/** 1 kiểu cắt đã áp chỗ người nhập sửa, chưa gắn cột. */
interface PatternWork {
  row: Omit<CutPatternRow, 'counts'>;
  segments: ParsedCutSegment[];
  /** Mỗi đoạn cắt xéo chiếm trên cây ít hơn chiều dài bao nhiêu mm. */
  miterSavedMm: number;
}

interface LineWork {
  steel: CutSteel;
  label: string;
  specTexts: Set<string>;
  chosen: SteelPick['chosen'];
  patterns: PatternWork[];
}

/** Chiều dài trong file -> chiều dài theo định mức (nếu nhận được). */
type ResolveLength = (materialId: string, lengthMm: number) => number;

interface Cut {
  materialId: string;
  cutLengthMm: number;
  count: number;
  /** Tổng mm các đoạn cắt xéo được bớt trên cây. */
  savedMm: number;
  names: Set<string>;
}

// ---------- File ----------

const isPlateSheet = (sheet: ParsedCutSheet) =>
  sheet.status === 'OK' && isPlateSteel(sheet.specText);

function checkFiles(files: ParsedCutFile[], issues: Issues): Source[] {
  const sources: Source[] = [];
  const seen = new Map<string, string>();
  for (const file of files) {
    const base = { fileKey: file.key };
    if (file.unreadable) {
      const message = `${file.fileName}: không phải file lệnh cắt của tool`;
      issues.file.push({ code: 'FILE_UNREADABLE', message, ...base });
      continue;
    }
    const signature = cutContentSignature(file);
    const original = signature === null ? undefined : seen.get(signature);
    if (original !== undefined) {
      const message = `${file.fileName} trùng nội dung với ${original}`;
      issues.file.push({ code: 'FILE_DUPLICATE', message, ...base });
      continue;
    }
    if (signature !== null) seen.set(signature, file.fileName);
    if (file.sheets.every((s) => s.status === 'SKIPPED' || isPlateSheet(s))) {
      const message = `${file.fileName}: chỉ có sắt lá, không có bảng cắt sắt cây`;
      issues.file.push({ code: 'FILE_UNREADABLE', message, ...base });
      continue;
    }
    file.sheets.forEach((sheet, sheetIndex) => {
      const at = { ...base, sheetName: sheet.name };
      if (isPlateSheet(sheet)) {
        const message = `${file.fileName}, sheet ${sheet.name}: sắt lá không nằm trong bảng cắt của ERP nên bỏ qua`;
        issues.warnings.push({ code: 'PLATE_SKIPPED', message, ...at });
      } else if (sheet.status === 'OK') sources.push({ fileKey: file.key, sheetIndex, sheet });
      else if (sheet.status === 'WELD_JOIN') {
        const message = `${file.fileName}: lệnh cắt kiểu hàn nối đuôi, ERP chưa nhập được. Chạy lại tool, không chọn hàn nối`;
        issues.file.push({ code: 'WELD_JOIN', message, ...at });
      } else if (sheet.status === 'SHEET_BAD') {
        const message = `${file.fileName}, sheet ${sheet.name}: không đọc được dòng loại sắt và dài cây (ô A3)`;
        issues.file.push({ code: 'SHEET_BAD', message, ...at });
      }
    });
  }
  return sources;
}

// ---------- Loại sắt ----------

function unknownSteelMessage(specText: string, sameSize: CutSteel[]): string {
  const have = sameSize.map((s) => {
    const zem = erpSteelKey(s)?.zem;
    return zem === null || zem === undefined ? steelLabel(s) : `${formatNumber(zem)} zem`;
  });
  const tail = have.length > 0 ? ` Cỡ này đang có: ${[...new Set(have)].join(', ')}` : '';
  return `${specText}: ERP chưa có loại sắt này.${tail}`;
}

function pickSteel(
  specText: string,
  context: CutCheckContext,
  edits: CutImportEdits,
  issues: Issues,
  unresolved: CutCheckResult['unresolved'],
): SteelPick {
  const none: SteelPick = { materialId: null, chosen: null };
  const needed = context.steels.filter((s) =>
    context.demand.some((d) => d.materialId === s.materialId),
  );
  // Tên không đọc được: người nhập biết sheet đó là sắt gì thì chọn trong định mức, khỏi sửa tool rồi xuất lại file.
  const inFile = fileSteelKey(specText);
  const unread = inFile === null;
  const { exact, sameSize } = unread
    ? { exact: needed, sameSize: [] }
    : matchSteel(specText, context.steels);
  if (exact.length === 0) {
    const message = unknownSteelMessage(specText, sameSize);
    issues.steel.push({ code: 'STEEL_UNKNOWN', message, specText });
    unresolved.push({ specText, candidates: [] });
    return none;
  }
  if (exact.length === 1 && !unread) return { materialId: exact[0].materialId, chosen: null };

  const inDemand = exact.filter((s) => needed.includes(s));
  if (inDemand.length === 1 && !unread) {
    const { materialId } = inDemand[0];
    const picked = `chọn ${steelLabel(inDemand[0])} theo định mức`;
    const message =
      inFile.zem === null
        ? `${specText} trong file không ghi độ dày. ERP ${picked}`
        : `${specText}: ERP có ${exact.length} loại cỡ này, ${picked}`;
    issues.warnings.push({ code: 'STEEL_AUTO', message, specText, materialId });
    return { materialId, chosen: null };
  }
  const candidates = inDemand.length > 0 ? inDemand : exact;
  const materialIds = candidates.map((s) => s.materialId);
  const choices = edits.materialChoices ?? {};
  const choice = Object.hasOwn(choices, specText) ? choices[specText] : undefined;
  if (choice !== undefined && materialIds.includes(choice)) {
    return { materialId: choice, chosen: { specText, materialIds } };
  }
  const reason = inFile?.zem === null ? 'file không ghi độ dày, ' : '';
  const message = unread
    ? `Không đọc được tên loại sắt "${specText}" trong file. Chọn đúng loại sắt của sheet này`
    : `Chọn loại sắt cho ${specText}: ${reason}có ${materialIds.length} loại cỡ này`;
  issues.steel.push({ code: 'STEEL_CHOOSE', message, specText });
  unresolved.push({
    specText,
    candidates: candidates.map((s) => ({ materialId: s.materialId, label: steelLabel(s) })),
  });
  return none;
}

// ---------- Kiểu cắt ----------

function bundleFactors(steel: CutSteel, context: CutCheckContext): number[] {
  const table = context.bundleFactorsBySpec;
  if (Object.keys(table).length === 0) return context.defaultBundleFactors;
  const key = erpSteelKey(steel)?.key;
  return key !== undefined && Object.hasOwn(table, key) ? table[key] : [];
}

function splitBundles(bars: number, factors: number[]): Record<string, number> {
  const largest = factors.reduce((max, f) => (f > max ? Math.trunc(f) : max), 0);
  const bulk =
    largest > 1 && bars > BUNDLE_DP_MAX ? Math.floor((bars - BUNDLE_DP_MAX) / largest) : 0;
  const { bundles, manual } = decomposeBars(bars - bulk * largest, factors);
  if (bulk > 0) bundles[String(largest)] = (bundles[String(largest)] ?? 0) + bulk;
  if (manual > 0) bundles['1'] = manual;
  return bundles;
}

interface PatternPlace {
  source: Source;
  pattern: ParsedCutPattern;
  line: LineWork;
  id: string;
  bars: number;
}

/** Số bó: chỉ máy tự động chia; gật gù cắt từng cây; laser không ghi (luật 25). */
function patternBundles(
  place: PatternPlace,
  context: CutCheckContext,
  issues: Issues,
): Record<string, number> | null {
  const { source, pattern, line, id, bars } = place;
  const { machine } = source.sheet;
  if (bars === 0 || machine === 'LASER') return null;
  if (machine === 'GAT_GU') return { '1': bars };
  if (pattern.bundles && bars === pattern.bars) {
    const total = Object.entries(pattern.bundles).reduce((sum, [k, n]) => sum + Number(k) * n, 0);
    if (total === bars) return pattern.bundles;
    const message = `${line.label}, ${source.sheet.name}, kiểu ${pattern.patternNo}: số bó không khớp số cây, ERP chia bó lại`;
    issues.warnings.push({
      code: 'BUNDLE',
      message,
      materialId: line.steel.materialId,
      patternId: id,
      fileKey: source.fileKey,
      sheetName: source.sheet.name,
    });
  }
  return splitBundles(bars, bundleFactors(line.steel, context));
}

/**
 * Đoạn cắt xéo 45° xếp xuôi ngược: mỗi đường cắt chung của hai đoạn cạnh nhau bớt được nhiều nhất bề rộng cây sắt (k đoạn có k - 1
 * đường cắt chung). Trả số đoạn xéo và phần bớt tối đa của cả cây.
 */
function miterRoom({ source, pattern, line }: PatternPlace): { pieces: number; maxMm: number } {
  const pieces = pattern.segments.reduce((sum, s) => sum + (s.miter ? s.count : 0), 0);
  const width =
    steelWidthMm(fileSteelKey(source.sheet.specText)) ?? steelWidthMm(erpSteelKey(line.steel));
  return { pieces, maxMm: Math.max(0, pieces - 1) * (width ?? 0) };
}

/** Dư sau khi sửa dài cây và việc kiểu cắt có vừa cây không (luật 14-16). */
function checkPatternFit(
  place: PatternPlace,
  stockLengthMm: number,
  unreadBars: boolean,
  issues: Issues,
): { offcutMm: number; bad: boolean; miterSavedMm: number } {
  const { source, pattern, line, id, bars } = place;
  const { sheet } = source;
  const used = pattern.segments.reduce(
    (sum, s) => sum + (s.cutLengthMm + sheet.kerfMm) * s.count,
    0,
  );
  const room = round1(stockLengthMm - sheet.trimMm - used);
  let offcutMm =
    pattern.offcutMm === null
      ? room
      : round1(pattern.offcutMm + (stockLengthMm - sheet.stockLengthMm));
  const miter = miterRoom(place);
  // Đoạn tận dụng cắt tay từ phần kẹp cuối cây mà ô Dư của tool vẫn trừ phần kẹp, nên ghi số âm dù cây đủ dài.
  if (offcutMm < 0 && pattern.segments.some((s) => s.salvage)) {
    // Đoạn thẳng thì `room` là số thật. Có đoạn xéo thì số thật nằm trong ô Dư, chỉ được cộng lại tối đa phần kẹp.
    const real = Math.max(room, Math.min(room + miter.maxMm, offcutMm + CLAMP_MM));
    offcutMm = Math.min(0, round1(real));
  }
  // Tool đã trừ sẵn phần xếp lồng trong ô Dư: phần dư hơn cách tính cắt thẳng là phần các đoạn xéo được bớt.
  const savedMm = Math.min(Math.max(0, offcutMm - room), miter.maxMm);
  const miterSavedMm = savedMm > 0 ? savedMm / miter.pieces : 0;
  const result = (bad: boolean) => ({ offcutMm, bad, miterSavedMm });
  if (bars === 0 && !unreadBars) return result(false);

  const at = {
    materialId: line.steel.materialId,
    patternId: id,
    fileKey: source.fileKey,
    sheetName: sheet.name,
  };
  const where = `${line.label}, ${sheet.name}, kiểu ${pattern.patternNo}`;
  const missing: string[] = [];
  if (unreadBars) missing.push('ô Số cây trống hoặc không phải số nguyên hợp lệ');
  if (pattern.offcutMm === null) missing.push('ô Dư /cây trống hoặc không phải số');
  if (missing.length > 0) {
    const message = `${where}: ${missing.join('; ')}`;
    issues.pattern.push({ code: 'PATTERN_BAD', message, ...at });
  }
  if (unreadBars) return result(true);

  if (offcutMm < 0) {
    const message = `${where}: các đoạn không vừa cây ${formatNumber(stockLengthMm)} mm, hụt ${formatNumber(-offcutMm)} mm`;
    issues.pattern.push({ code: 'PATTERN_TOO_LONG', message, ...at });
    return result(true);
  }
  if (offcutMm > room + miter.maxMm + OFFCUT_SLACK_MM) {
    const message = `${where}: số dư trong file không khớp dài cây`;
    issues.pattern.push({ code: 'PATTERN_TOO_LONG', message, ...at });
    return result(true);
  }
  return result(pattern.offcutMm === null);
}

function buildPattern(
  source: Source,
  pattern: ParsedCutPattern,
  line: LineWork,
  edits: CutImportEdits,
  context: CutCheckContext,
  issues: Issues,
): PatternWork {
  const { sheet } = source;
  const id = `${source.fileKey}|${source.sheetIndex}|${pattern.rowIndex}`;
  const barEdits = edits.bars ?? {};
  const edited = Object.hasOwn(barEdits, id) ? barEdits[id] : undefined;
  const unreadBars = edited === undefined && pattern.bars === null;
  const bars = edited ?? pattern.bars ?? 0;
  const lengthEdit = (edits.lengths ?? []).find(
    (e) =>
      e.materialId === line.steel.materialId &&
      tenths(e.fileLengthMm) === tenths(sheet.stockLengthMm),
  );
  const stockLengthMm = wholeMm(lengthEdit?.stockLengthMm ?? sheet.stockLengthMm);
  const place: PatternPlace = { source, pattern, line, id, bars };
  const { miterSavedMm, ...fit } = checkPatternFit(place, stockLengthMm, unreadBars, issues);
  return {
    segments: pattern.segments,
    miterSavedMm,
    row: {
      id,
      fileKey: source.fileKey,
      sheetName: sheet.name,
      patternNo: pattern.patternNo,
      machine: sheet.machine,
      stockLengthMm,
      fileLengthMm: sheet.stockLengthMm,
      bars,
      barsInFile: pattern.bars ?? 0,
      ...fit,
      bundles: patternBundles(place, context, issues),
      note: pattern.note,
    },
  };
}

function buildLineWorks(
  sources: Source[],
  input: CutCheckInput,
  issues: Issues,
  unresolved: CutCheckResult['unresolved'],
): LineWork[] {
  const { context } = input;
  const edits = input.edits ?? {};
  const picks = new Map<string, SteelPick>();
  const lines = new Map<string, LineWork>();
  for (const source of sources) {
    const { specText, patterns } = source.sheet;
    let pick = picks.get(specText);
    if (!pick) {
      pick = pickSteel(specText, context, edits, issues, unresolved);
      picks.set(specText, pick);
    }
    const steel = context.steels.find((s) => s.materialId === pick.materialId);
    if (!steel || patterns.length === 0) continue;
    let line = lines.get(steel.materialId);
    if (!line) {
      line = {
        steel,
        label: steelLabel(steel),
        specTexts: new Set(),
        chosen: null,
        patterns: [],
      };
      lines.set(steel.materialId, line);
    }
    line.specTexts.add(specText);
    line.chosen ??= pick.chosen;
    for (const pattern of patterns) {
      line.patterns.push(buildPattern(source, pattern, line, edits, context, issues));
    }
  }
  return [...lines.values()];
}

// ---------- Chiều dài đoạn ----------

/** Luật 19: trùng tới 0,1 mm, không thì nhận cỡ định mức duy nhất lệch không quá 0,5 mm. */
function lengthResolver(demand: CutDemandRow[]): ResolveLength {
  const byMaterial = new Map<string, number[]>();
  for (const d of demand) {
    const list = byMaterial.get(d.materialId);
    if (list) list.push(d.cutLengthMm);
    else byMaterial.set(d.materialId, [d.cutLengthMm]);
  }
  return (materialId, lengthMm) => {
    const lengths = byMaterial.get(materialId) ?? [];
    const same = lengths.find((l) => tenths(l) === tenths(lengthMm));
    if (same !== undefined) return same;
    const near = lengths.filter((l) => Math.abs(l - lengthMm) <= CUT_LENGTH_TOLERANCE_MM + 1e-9);
    return near.length === 1 ? near[0] : lengthMm;
  };
}

function addCut(
  map: Map<string, Cut>,
  materialId: string,
  lengthMm: number,
  seg: ParsedCutSegment,
) {
  const key = `${materialId}|${tenths(lengthMm)}`;
  let cut = map.get(key);
  if (!cut) {
    cut = { materialId, cutLengthMm: lengthMm, count: 0, savedMm: 0, names: new Set() };
    map.set(key, cut);
  }
  if (seg.name) cut.names.add(seg.name);
  return cut;
}

/** Tổng đoạn cắt ra; đoạn chốt mà định mức không có thì gom riêng. */
function countCuts(
  lines: LineWork[],
  demandKeys: Set<string>,
  resolve: ResolveLength,
  issues: Issues,
): { cuts: Map<string, Cut>; pins: Map<string, Cut> } {
  const cuts = new Map<string, Cut>();
  const pins = new Map<string, Cut>();
  const rounded = new Set<string>();
  for (const line of lines) {
    const { materialId } = line.steel;
    for (const { row, segments, miterSavedMm } of line.patterns) {
      if (row.bars === 0) continue;
      for (const seg of segments) {
        const length = resolve(materialId, seg.cutLengthMm);
        const isPin = seg.pin && !demandKeys.has(`${materialId}|${tenths(length)}`);
        const cut = addCut(isPin ? pins : cuts, materialId, length, seg);
        cut.count += seg.count * row.bars;
        if (seg.miter) cut.savedMm += seg.count * row.bars * miterSavedMm;
        const roundKey = `${materialId}|${tenths(seg.cutLengthMm)}`;
        if (tenths(length) !== tenths(seg.cutLengthMm) && !rounded.has(roundKey)) {
          rounded.add(roundKey);
          const message = `${line.label}: đoạn ${formatNumber(seg.cutLengthMm)} mm trong file được tính là đoạn ${formatNumber(length)} mm của định mức`;
          issues.warnings.push({
            code: 'LENGTH_ROUNDED',
            message,
            materialId,
            cutLengthMm: length,
          });
        }
      }
    }
  }
  return { cuts, pins };
}

// ---------- Dài cây, hao ----------

interface LengthGroup {
  stockLengthMm: number;
  fileLengths: Set<number>;
  bars: number;
}

function standardLengthsOf(materialId: string, context: CutCheckContext): number[] {
  const byMaterial = context.standardLengthsByMaterial;
  return Object.hasOwn(byMaterial, materialId)
    ? byMaterial[materialId]
    : context.defaultStandardLengths;
}

/**
 * Gom theo dài SAU khi sửa. Nhóm đứng đầu là cây mua chọn sẵn (luật 17): dài lệnh đã mua, cây chuẩn, rồi dài tốn nhiều sắt nhất. Không suy
 * từ tồn kho: kho dư cây 6.000 mà thiếu khúc 1.200 thì phải báo thiếu khúc, không được thành đi mua khúc 1.200.
 */
function groupLengths(
  patterns: PatternWork[],
  standards: number[],
  bought: number[],
): LengthGroup[] {
  const groups = new Map<number, LengthGroup>();
  const cutting = patterns.filter((p) => p.row.bars > 0);
  for (const { row } of cutting.length > 0 ? cutting : patterns) {
    const key = tenths(row.stockLengthMm);
    let group = groups.get(key);
    if (!group) {
      group = { stockLengthMm: row.stockLengthMm, fileLengths: new Set(), bars: 0 };
      groups.set(key, group);
    }
    group.fileLengths.add(row.fileLengthMm);
    group.bars += row.bars;
  }
  const isIn = (lengths: number[], g: LengthGroup) =>
    Number(lengths.some((l) => tenths(l) === tenths(g.stockLengthMm)));
  return [...groups.values()].sort(
    (a, b) =>
      isIn(bought, b) - isIn(bought, a) ||
      isIn(standards, b) - isIn(standards, a) ||
      b.bars * b.stockLengthMm - a.bars * a.stockLengthMm ||
      b.stockLengthMm - a.stockLengthMm,
  );
}

function checkPurchaseLength(line: LineWork, length: number, standards: number[], issues: Issues) {
  const { materialId } = line.steel;
  const text = formatNumber(length);
  if (length < CUT_STOCK_LENGTH_MIN_MM || length > CUT_STOCK_LENGTH_MAX_MM) {
    const message = `${line.label}: dài cây ${text} mm không hợp lệ, phải từ ${formatNumber(CUT_STOCK_LENGTH_MIN_MM)} đến ${formatNumber(CUT_STOCK_LENGTH_MAX_MM)} mm`;
    issues.length.push({ code: 'LENGTH_RANGE', message, materialId });
    return;
  }
  if (standards.some((l) => tenths(l) === tenths(length))) return;
  if (tenths(length) % tenths(CUT_CUSTOM_LENGTH_STEP_MM) !== 0) {
    const message = `${line.label}: cây ${text} mm không đặt được, cây đặt riêng phải là bội ${CUT_CUSTOM_LENGTH_STEP_MM} mm`;
    issues.length.push({ code: 'LENGTH_STEP', message, materialId });
    return;
  }
  const usual = standards.map(formatNumber).join(', ');
  const message = `${line.label}: cây ${text} mm phải đặt riêng, cây chuẩn là ${usual} mm`;
  issues.warnings.push({ code: 'LENGTH_CUSTOM', message, materialId });
}

/** Nhập lại mà đổi dài cây: cây lệnh đã mua, phần bảng mới không dùng tới, thành hàng dư. */
function warnBoughtLength(
  line: LineWork,
  purchase: LengthGroup,
  groups: LengthGroup[],
  bought: CutCheckContext['boughtBars'],
  issues: Issues,
) {
  const text = `cây ${formatNumber(purchase.stockLengthMm)} mm`;
  for (const b of bought) {
    const same = groups.find((g) => tenths(g.stockLengthMm) === tenths(b.stockLengthMm));
    const used = same?.bars ?? 0;
    if (same === purchase || used >= b.bars) continue;
    const head = `${line.label}: lệnh này đã mua ${formatNumber(b.bars)} cây ${formatNumber(b.stockLengthMm)} mm`;
    const message =
      used > 0
        ? `${head}, bảng này chỉ dùng ${formatNumber(used)} cây. Nên chạy tool cho hết cây đã mua, không thì ${formatNumber(b.bars - used)} cây còn lại thành hàng dư`
        : `${head}, bảng này dùng ${text}. Nên chạy tool theo cây đã mua, không thì phải mua thêm ${text} và cây đã mua thành hàng dư`;
    issues.warnings.push({ code: 'LENGTH_BOUGHT', message, materialId: line.steel.materialId });
  }
}

function lineLengths(
  line: LineWork,
  context: CutCheckContext,
  edits: CutImportEdits,
  issues: Issues,
): { purchaseLengthMm: number; lengths: CutLine['lengths'] } {
  const { materialId } = line.steel;
  const standards = standardLengthsOf(materialId, context);
  const bought = context.boughtBars.filter((b) => b.materialId === materialId);
  const groups = groupLengths(
    line.patterns,
    standards,
    bought.map((b) => b.stockLengthMm),
  );
  const picks = edits.purchaseLengths ?? {};
  const wanted = Object.hasOwn(picks, materialId) ? tenths(picks[materialId]) : null;
  const freeOf = (group: LengthGroup) =>
    context.oddBars
      .filter(
        (o) =>
          o.materialId === materialId && tenths(o.stockLengthMm) === tenths(group.stockLengthMm),
      )
      .reduce((sum, o) => sum + o.free, 0);
  const purchase = groups.find((g) => tenths(g.stockLengthMm) === wanted) ?? groups[0];
  const ordered = [purchase, ...groups.filter((g) => g !== purchase)];
  const lengths = ordered.map((group) => {
    const fromStock = group !== purchase;
    const stockFree = fromStock ? freeOf(group) : null;
    if (stockFree !== null && group.bars > stockFree) {
      const message = `${line.label} cây lẻ ${formatNumber(group.stockLengthMm)} mm: cần ${formatNumber(group.bars)} cây, kho Phôi còn ${formatNumber(stockFree)}`;
      issues.length.push({ code: 'ODD_BAR_SHORT', message, materialId });
    }
    return {
      stockLengthMm: group.stockLengthMm,
      fileLengthsMm: [...group.fileLengths],
      bars: group.bars,
      fromStock,
      stockFree,
    };
  });
  if (purchase.bars > 0) {
    checkPurchaseLength(line, purchase.stockLengthMm, standards, issues);
    warnBoughtLength(line, purchase, groups, bought, issues);
  }
  return { purchaseLengthMm: purchase.stockLengthMm, lengths };
}

/** Làm tròn xuống 2 số lẻ: tổng các đoạn không được vượt dài cây. */
const floor2 = (n: number) => Math.floor(n * 100 + 1e-6) / 100;

/** Mọi khúc thừa cuối cây so với tổng dài cây (cách tính của bộ giải); chỉ tính trên kiểu không hỏng. */
function wastePctOf(rows: PatternWork['row'][]): number {
  let total = 0;
  let waste = 0;
  for (const row of rows) {
    if (row.bad) continue;
    total += row.bars * row.stockLengthMm;
    waste += row.bars * Math.max(0, row.offcutMm);
  }
  return total > 0 ? round2((waste / total) * 100) : 0;
}

// ---------- Dựng dòng sắt ----------

type Column = CutLine['columns'][number];

/** Mỗi chi tiết 1 cột; cùng ký hiệu, tên, chiều dài thì chung cột (kể cả khác sheet). */
function columnsAndRows(
  line: LineWork,
  resolve: ResolveLength,
): { columns: Column[]; patterns: CutPatternRow[] } {
  const columns = new Map<string, Column>();
  const patterns = line.patterns.map(({ row, segments }) => {
    const counts = new Map<string, number>();
    for (const seg of segments) {
      const cutLengthMm = resolve(line.steel.materialId, seg.cutLengthMm);
      const { symbol, name, pin, salvage } = seg;
      const key = JSON.stringify([tenths(cutLengthMm), symbol, name, pin, salvage]);
      columns.set(key, { key, symbol, name, cutLengthMm, pin, salvage });
      counts.set(key, (counts.get(key) ?? 0) + seg.count);
    }
    return { ...row, counts: [...counts].map(([columnKey, count]) => ({ columnKey, count })) };
  });
  const sorted = [...columns.values()].sort(
    (a, b) =>
      b.cutLengthMm - a.cutLengthMm ||
      (a.symbol ?? '').localeCompare(b.symbol ?? '') ||
      a.name.localeCompare(b.name),
  );
  return { columns: sorted, patterns };
}

function buildLine(
  line: LineWork,
  input: CutCheckInput,
  resolve: ResolveLength,
  issues: Issues,
): CutLine {
  const { materialId } = line.steel;
  const rows = line.patterns.map((p) => p.row);
  const barsByMachine: Partial<Record<CutMachine, number>> = {};
  for (const row of rows) {
    if (row.bars > 0) barsByMachine[row.machine] = (barsByMachine[row.machine] ?? 0) + row.bars;
  }
  const lengths = lineLengths(line, input.context, input.edits ?? {}, issues);
  return {
    materialId,
    label: line.label,
    specTexts: [...line.specTexts],
    chosen: line.chosen,
    ...lengths,
    bars: rows.reduce((sum, r) => sum + r.bars, 0),
    barsByMachine,
    wastePct: wastePctOf(rows),
    hasBadPattern: rows.some((r) => r.bad),
    ...columnsAndRows(line, resolve),
  };
}

// ---------- Đoạn ----------

interface SegmentOutcome {
  rows: CutSegmentRow[];
  wrongItem: boolean;
}

function demandRow(
  demand: CutDemandRow,
  label: string,
  cutOut: Cut | undefined,
  asked: { fromStock: number; manualCut: number },
  canCutByHand: boolean,
): CutSegmentRow {
  const cut = cutOut?.count ?? 0;
  // Dư quá 0,05 mm mỗi đoạn mới tính là xếp lồng, dưới mức đó là tool làm tròn ô Dư.
  const saved = cutOut && cut > 0 ? cutOut.savedMm / cut : 0;
  const short = Math.max(0, demand.need - cut);
  const fromStock = Math.max(0, Math.min(asked.fromStock, short, demand.stockFree));
  const manualCut = canCutByHand ? Math.min(asked.manualCut, short - fromStock) : 0;
  const delta = cut + fromStock + manualCut - demand.need;
  const status: CutSegmentStatus = delta < 0 ? 'SHORT' : delta > 0 ? 'EXTRA' : 'OK';
  const { materialId, cutLengthMm, segmentSpecId, names, need, stockFree } = demand;
  return {
    materialId,
    label,
    cutLengthMm,
    segmentSpecId,
    names,
    need,
    cut,
    fromStock,
    stockFree,
    manualCut,
    ...(saved > MITER_SAVED_MIN_MM ? { barMm: floor2(cutLengthMm - saved) } : {}),
    canCutByHand,
    delta,
    status,
  };
}

function extraRow(cut: Cut, label: string, status: 'UNKNOWN' | 'PIN'): CutSegmentRow {
  const names = [...cut.names];
  return {
    materialId: cut.materialId,
    label,
    cutLengthMm: cut.cutLengthMm,
    segmentSpecId: null,
    names: status === 'PIN' && names.length === 0 ? ['Chốt'] : names,
    need: 0,
    cut: cut.count,
    fromStock: 0,
    stockFree: 0,
    manualCut: 0,
    canCutByHand: false,
    delta: status === 'PIN' ? 0 : cut.count,
    status,
  };
}

function reportDemandRow(row: CutSegmentRow, issues: Issues) {
  const { materialId, cutLengthMm } = row;
  const where = `${row.label}, đoạn ${formatNumber(cutLengthMm)} mm`;
  if (row.status === 'SHORT') {
    const message = `${where}: thiếu ${formatNumber(-row.delta)} đoạn, kho Phôi còn dư ${formatNumber(row.stockFree)}`;
    issues.segment.push({ code: 'SEGMENT_SHORT', message, materialId, cutLengthMm });
  } else if (row.status === 'EXTRA') {
    const message = `${where}: thừa ${formatNumber(row.delta)} đoạn, sẽ thành đoạn dư ở kho Phôi`;
    issues.warnings.push({ code: 'SEGMENT_EXTRA', message, materialId, cutLengthMm });
  }
}

function reportUnknown(row: CutSegmentRow, demand: CutDemandRow[], issues: Issues) {
  const { materialId, cutLengthMm } = row;
  let nearest: number | null = null;
  for (const d of demand) {
    if (d.materialId !== materialId) continue;
    if (nearest === null || Math.abs(d.cutLengthMm - cutLengthMm) < Math.abs(nearest - cutLengthMm))
      nearest = d.cutLengthMm;
  }
  const hint = nearest === null ? '' : `, gần nhất là ${formatNumber(nearest)} mm`;
  const message = `${row.label}, đoạn ${formatNumber(cutLengthMm)} mm (${formatNumber(row.cut)} đoạn): định mức không có${hint}. Sửa định mức, hoặc bỏ đoạn này trong tool rồi xuất lại file`;
  issues.segment.push({ code: 'SEGMENT_UNKNOWN', message, materialId, cutLengthMm });
}

/** Loại sắt còn có thể là sheet chưa ghép (cùng cỡ, hoặc đang nằm trong danh sách để chọn). */
function mayBeUnresolved(
  unresolved: CutCheckResult['unresolved'],
): (materialId: string, steel: CutSteel | undefined) => boolean {
  const sizes = new Set(unresolved.map((u) => fileSteelKey(u.specText)?.key));
  const offered = new Set(unresolved.flatMap((u) => u.candidates.map((c) => c.materialId)));
  return (materialId, steel) => {
    const size = steel ? erpSteelKey(steel)?.key : undefined;
    return offered.has(materialId) || (size !== undefined && sizes.has(size));
  };
}

/** Luật 22: loại chưa ghép thì người nhập còn phải chọn, chưa gọi là thiếu cả loại. */
function reportMissingSteel(
  materialIds: Set<string>,
  context: CutCheckContext,
  unresolved: CutCheckResult['unresolved'],
  issues: Issues,
) {
  const open = mayBeUnresolved(unresolved);
  for (const materialId of materialIds) {
    const steel = context.steels.find((s) => s.materialId === materialId);
    if (open(materialId, steel)) continue;
    const label = steel ? steelLabel(steel) : 'một loại sắt không còn dùng cho phần mềm';
    const message = `Định mức có ${label} nhưng file không có`;
    issues.segment.push({ code: 'STEEL_MISSING', message, materialId });
  }
}

/**
 * Loại sắt file không có mà kho Phôi còn đủ đoạn mọi cỡ: cho khai lấy từ kho như đoạn thiếu (id -> tên). Cùng cỡ với loại chưa ghép
 * thì chờ người nhập chọn trước.
 */
function steelsCoveredByStock(
  context: CutCheckContext,
  inFile: Map<string, string>,
  unresolved: CutCheckResult['unresolved'],
): Map<string, string> {
  const open = mayBeUnresolved(unresolved);
  const out = new Map<string, string>();
  for (const steel of context.steels) {
    if (inFile.has(steel.materialId) || open(steel.materialId, steel)) continue;
    const own = context.demand.filter((d) => d.materialId === steel.materialId);
    if (own.length > 0 && own.every((d) => d.stockFree >= d.need)) {
      out.set(steel.materialId, steelLabel(steel));
    }
  }
  return out;
}

function qtyBySpec(list: { segmentSpecId: string; qty: number }[] = []): Map<string, number> {
  const out = new Map<string, number>();
  for (const { segmentSpecId, qty } of list) {
    out.set(segmentSpecId, (out.get(segmentSpecId) ?? 0) + qty);
  }
  return out;
}

function checkSegments(
  lines: LineWork[],
  input: CutCheckInput,
  resolve: ResolveLength,
  unresolved: CutCheckResult['unresolved'],
  issues: Issues,
): SegmentOutcome & { cuts: Map<string, Cut>; pins: Map<string, Cut> } {
  const { context } = input;
  const keyOf = (d: { materialId: string; cutLengthMm: number }) =>
    `${d.materialId}|${tenths(d.cutLengthMm)}`;
  const demandKeys = new Set(context.demand.map(keyOf));
  const { cuts, pins } = countCuts(lines, demandKeys, resolve, issues);
  if (lines.length === 0) return { rows: [], wrongItem: false, cuts, pins };

  const labels = new Map(lines.map((l) => [l.steel.materialId, l.label]));
  const fromStock = qtyBySpec(input.edits?.stockUse);
  const manualCut = qtyBySpec(input.edits?.manualCut);
  const steelKeys = new Map(context.steels.map((s) => [s.materialId, erpSteelKey(s)]));
  const withBars = new Set(
    lines.filter((l) => l.patterns.some((p) => p.row.bars > 0)).map((l) => l.steel.materialId),
  );
  const rows: CutSegmentRow[] = [];
  const missing = new Set<string>();
  const fromStockOnly = steelsCoveredByStock(context, labels, unresolved);
  let matched = 0;
  for (const d of context.demand) {
    const cut = cuts.get(keyOf(d));
    if (cut && cut.count > 0) matched++;
    const label = labels.get(d.materialId) ?? fromStockOnly.get(d.materialId);
    if (label === undefined) {
      missing.add(d.materialId);
      continue;
    }
    const asked = {
      fromStock: fromStock.get(d.segmentSpecId) ?? 0,
      manualCut: manualCut.get(d.segmentSpecId) ?? 0,
    };
    // Bảng không có cây nào của loại sắt này thì không khai được: không xuất cây nào cho Phôi nên Phôi không báo cắt được.
    const canCutByHand =
      withBars.has(d.materialId) &&
      isHandCutSize(steelKeys.get(d.materialId) ?? null, d.cutLengthMm);
    const row = demandRow(d, label, cut, asked, canCutByHand);
    rows.push(row);
    reportDemandRow(row, issues);
  }
  reportMissingSteel(missing, context, unresolved, issues);
  let unknown = 0;
  for (const [key, cut] of cuts) {
    if (demandKeys.has(key)) continue;
    unknown++;
    const row = extraRow(cut, labels.get(cut.materialId) ?? '', 'UNKNOWN');
    rows.push(row);
    reportUnknown(row, context.demand, issues);
  }
  for (const cut of pins.values()) {
    const row = extraRow(cut, labels.get(cut.materialId) ?? '', 'PIN');
    rows.push(row);
    const message = `${row.label}: có ${formatNumber(row.cut)} đoạn chốt ${formatNumber(row.cutLengthMm)} mm, ERP không theo dõi`;
    issues.warnings.push({
      code: 'PIN',
      message,
      materialId: row.materialId,
      cutLengthMm: row.cutLengthMm,
    });
  }
  // Luật 23: cắt ra đoạn mà không đoạn nào khớp thì nhiều khả năng nhầm mã hàng.
  const wrongItem = matched === 0 && unknown > 0;
  if (wrongItem) {
    const message =
      'Không đoạn nào trong file khớp định mức. File này có thể của mã hàng khác: chọn lại mã hàng';
    issues.segment = [{ code: 'WRONG_ITEM', message }];
  }
  return { rows, wrongItem, cuts, pins };
}

const STATUS_ORDER: Record<CutSegmentStatus, number> = {
  SHORT: 0,
  UNKNOWN: 1,
  EXTRA: 2,
  PIN: 3,
  OK: 4,
};

function sortSegments(rows: CutSegmentRow[]): CutSegmentRow[] {
  return rows.sort(
    (a, b) =>
      STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
      a.label.localeCompare(b.label) ||
      b.cutLengthMm - a.cutLengthMm,
  );
}

// ---------- Nhắc chung ----------

function contextWarnings(lines: CutLine[], context: CutCheckContext, issues: Issues) {
  const laser = lines.some((l) => (l.barsByMachine.LASER ?? 0) > 0);
  if (!context.workshop.hasLaser && laser) {
    const message = `${context.workshop.name} không có MC Laser, mà file có lệnh cắt MC Laser`;
    issues.warnings.push({ code: 'NO_LASER', message });
  }
  for (const code of context.draftSkuCodes) {
    const message = `${code} đang có bảng cắt khác chờ tạo lệnh`;
    issues.warnings.push({ code: 'HAS_DRAFT', message });
  }
}

/** Cây lẻ còn ở kho, đủ dài cho ít nhất một đoạn đang cần mà file không dùng dài đó. Cây lệnh đã mua có câu nhắc riêng. */
function oddBarsLeft(line: CutLine, context: CutCheckContext): string[] {
  const { materialId, label } = line;
  const own = <T extends { materialId: string }>(list: T[]) =>
    list.filter((x) => x.materialId === materialId);
  const known = new Set(
    [
      ...standardLengthsOf(materialId, context),
      ...own(context.boughtBars).map((b) => b.stockLengthMm),
      ...line.lengths.map((l) => l.stockLengthMm),
    ].map(tenths),
  );
  const shortest = Math.min(...own(context.demand).map((d) => d.cutLengthMm));
  return own(context.oddBars)
    .filter((o) => o.free > 0 && o.stockLengthMm >= shortest && !known.has(tenths(o.stockLengthMm)))
    .sort((a, b) => b.stockLengthMm - a.stockLengthMm)
    .map((o) => `${formatNumber(o.free)} cây ${formatNumber(o.stockLengthMm)} mm (${label})`);
}

/**
 * Luật 24: kho còn đoạn dư / cây lẻ dùng được mà file chưa dùng - hỏi lại người tính đã trừ chưa. Bảng chỉ còn thiếu đoạn thì vẫn nhắc cây
 * lẻ (cắt thêm từ đó là đủ), không nhắc đoạn vì câu báo thiếu đã nói kho còn bao nhiêu.
 */
function warnStockLeft(
  rows: CutSegmentRow[],
  lines: CutLine[],
  context: CutCheckContext,
  blocks: CutIssue<CutBlockCode>[],
  issues: Issues,
) {
  if (blocks.some((b) => b.code !== 'SEGMENT_SHORT')) return;
  const segments = rows
    .filter((r) => r.status === 'OK' && r.fromStock === 0 && r.manualCut === 0 && r.stockFree > 0)
    .map((r) => `${formatNumber(r.stockFree)} đoạn ${formatNumber(r.cutLengthMm)} mm (${r.label})`);
  const left = [
    ...(blocks.length === 0 ? segments : []),
    ...lines.flatMap((line) => oddBarsLeft(line, context)),
  ];
  if (left.length === 0) return;
  const more = left.length - STOCK_LEFT_MAX_ITEMS;
  const listed = left.slice(0, STOCK_LEFT_MAX_ITEMS).join(', ');
  const tail = more > 0 ? ` và ${more} cỡ khác` : '';
  const message = `Kho Phôi đang dư ${listed}${tail} dùng được cho đơn này. File đã trừ chưa?`;
  issues.warnings.push({ code: 'STOCK_LEFT', message });
}

// ---------- Mã kiểm ----------

/** Luật 27: chỉ gồm nội dung sẽ lưu, sắp xếp để không phụ thuộc thứ tự file / sheet. */
function checkHash(
  lines: LineWork[],
  results: CutLine[],
  demand: CutDemandRow[],
  segments: CutSegmentRow[],
  cuts: Map<string, Cut>,
  pins: Map<string, Cut>,
): string {
  const rowOf = new Map(segments.map((s) => [s.segmentSpecId, s]));
  const needs = demand.map((d) => {
    const row = rowOf.get(d.segmentSpecId);
    return JSON.stringify([
      d.materialId,
      tenths(d.cutLengthMm),
      d.segmentSpecId,
      d.need,
      cuts.get(`${d.materialId}|${tenths(d.cutLengthMm)}`)?.count ?? 0,
      row?.fromStock ?? 0,
      ...(row?.manualCut ? [row.manualCut] : []),
      ...(row?.barMm ? [`bar:${row.barMm}`] : []),
    ]);
  });
  const demandKeys = new Set(demand.map((d) => `${d.materialId}|${tenths(d.cutLengthMm)}`));
  const outside = [...cuts, ...pins]
    .filter(([key]) => !demandKeys.has(key))
    .map(([key, cut]) => JSON.stringify([key, cut.count]));
  const steelRows = lines.map((line) => {
    const purchase = results.find((r) => r.materialId === line.steel.materialId)?.purchaseLengthMm;
    const patterns = line.patterns
      .filter((p) => p.row.bars > 0)
      .map(({ row, segments: segs }) =>
        JSON.stringify([
          row.machine,
          row.stockLengthMm,
          row.bars,
          Object.entries(row.bundles ?? {}).sort(([a], [b]) => Number(a) - Number(b)),
          row.offcutMm,
          segs.map((s) => `${tenths(s.cutLengthMm)}x${s.count}`).sort(),
        ]),
      )
      .sort();
    return JSON.stringify([line.steel.materialId, purchase, patterns]);
  });
  const content = JSON.stringify([needs.sort(), outside.sort(), steelRows.sort()]);
  return createHash('sha256').update(content).digest('hex');
}

// ---------- Tổng ----------

function summarize(
  lines: LineWork[],
  segments: CutSegmentRow[],
  unknownShort: boolean,
): CutCheckResult['summary'] {
  const rows = lines.flatMap((l) => l.patterns.map((p) => p.row));
  const short = segments.reduce((sum, s) => sum + (s.status === 'SHORT' ? -s.delta : 0), 0);
  return {
    bars: rows.reduce((sum, r) => sum + r.bars, 0),
    wastePct: wastePctOf(rows),
    hasBadPattern: rows.some((r) => r.bad),
    shortSegments: unknownShort ? null : short,
  };
}

export function checkCutImport(input: CutCheckInput): CutCheckResult {
  const { context } = input;
  const issues: Issues = {
    file: [],
    steel: [],
    pattern: [],
    length: [],
    segment: [],
    warnings: [],
  };
  const unresolved: CutCheckResult['unresolved'] = [];
  const files = input.files.map(parseCutFile);
  const works = buildLineWorks(checkFiles(files, issues), input, issues, unresolved);
  const resolve = lengthResolver(context.demand);
  const lines = works
    .map((line) => buildLine(line, input, resolve, issues))
    .sort((a, b) => b.bars - a.bars || a.label.localeCompare(b.label));
  const outcome = checkSegments(works, input, resolve, unresolved, issues);
  const segments = sortSegments(outcome.rows);
  contextWarnings(lines, context, issues);
  const blocks = [
    ...issues.file,
    ...issues.steel,
    ...issues.pattern,
    ...issues.length,
    ...issues.segment,
  ];
  warnStockLeft(segments, lines, context, blocks, issues);
  return {
    checkHash: checkHash(works, lines, context.demand, segments, outcome.cuts, outcome.pins),
    canSave: blocks.length === 0 && lines.length > 0,
    files: files.map(summarizeCutFile),
    blocks,
    warnings: issues.warnings,
    lines,
    segments,
    unresolved,
    summary: summarize(works, segments, unresolved.length > 0 || outcome.wrongItem),
  };
}
