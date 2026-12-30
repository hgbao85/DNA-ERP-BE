/**
 * Tự tìm mã hàng + số bộ từ các file bảng cắt (thiết kế mục 6.5 và luật 29-33). Chỉ là gợi ý: bước
 * kiểm đoạn chạy lại từ đầu nên đoán sai không lưu nhầm được.
 */
import { cutContentSignature, parseCutFile, summarizeCutFile } from './cut-file-parser.util';
import { tenths } from './cut-import-format.util';
import { CUT_LENGTH_TOLERANCE_MM, CUT_MATCH_MAX_GROUPS } from './cut-import.types';
import type {
  CutMatchCandidate,
  CutMatchGroup,
  CutMatchInput,
  CutMatchResult,
  CutSteel,
  ParsedCutFile,
} from './cut-import.types';
import {
  erpSteelKey,
  fileSteelKey,
  isHandCutSize,
  isPlateSteel,
  type SteelKey,
} from './cut-steel-match.util';

const MAX_GROUP_ROWS = 4;
const MAX_TRIES = 20_000;

/** 1 cỡ đoạn trong các file (đã cộng mọi kiểu). */
interface FileCut {
  size: string;
  lengthMm: number;
  count: number;
  pin: boolean;
}

interface Demand {
  size: string;
  lengthMm: number;
  perSet: number;
}

interface Candidate {
  source: CutMatchCandidate;
  demand: Demand[];
  /** Đoạn cắt tay, không so: có khi vắng, có khi chỉ một phần nằm trong file. Có đoạn này thì khớp số đoạn chưa chắc đúng mã. */
  handCuts: { size: string; lengthMm: number }[];
}

interface Title {
  name: string;
  sets: number | null;
}

/** Số đoạn theo khoá "cỡ sắt|chiều dài". */
type Counts = Map<string, number>;

type Items = CutMatchGroup['items'];

const cutKey = (size: string, lengthMm: number) => `${size}|${tenths(lengthMm)}`;
const near = (a: number, b: number) => Math.abs(a - b) <= CUT_LENGTH_TOLERANCE_MM + 1e-9;

/** Luật 29: cỡ nào trong file có chỗ không ghi độ dày thì so bỏ độ dày. */
function sizeName(key: SteelKey, loose: Set<string>): string {
  return loose.has(key.key) ? key.key : `${key.key}@${key.zem ?? '?'}`;
}

function readFileCuts(files: ParsedCutFile[]): { cuts: FileCut[]; loose: Set<string> } {
  const seen = new Set<string>();
  const sheets = files
    .filter((file) => {
      const signature = cutContentSignature(file);
      if (signature === null || seen.has(signature)) return false;
      seen.add(signature);
      return true;
    })
    .flatMap((file) => file.sheets)
    .flatMap((sheet) => (sheet.status === 'OK' && !isPlateSteel(sheet.specText) ? [sheet] : []));
  const loose = new Set<string>();
  for (const sheet of sheets) {
    const key = fileSteelKey(sheet.specText);
    if (key && key.zem === null) loose.add(key.key);
  }
  const cuts = new Map<string, FileCut>();
  for (const sheet of sheets) {
    const key = fileSteelKey(sheet.specText);
    // Chữ sắt lạ vẫn giữ lại: không mã nào khớp được, đúng ý "mọi cỡ trong file phải khớp".
    const size = key ? sizeName(key, loose) : `lạ:${sheet.specText}`;
    for (const pattern of sheet.patterns) {
      if (!pattern.bars) continue;
      for (const seg of pattern.segments) {
        const mapKey = `${cutKey(size, seg.cutLengthMm)}|${seg.pin ? 1 : 0}`;
        const cut = cuts.get(mapKey) ?? {
          size,
          lengthMm: seg.cutLengthMm,
          count: 0,
          pin: seg.pin,
        };
        cut.count += seg.count * pattern.bars;
        cuts.set(mapKey, cut);
      }
    }
  }
  return { cuts: [...cuts.values()], loose };
}

function toCandidate(
  source: CutMatchCandidate,
  steels: Map<string, CutSteel>,
  loose: Set<string>,
): Candidate {
  const handCuts: Candidate['handCuts'] = [];
  const demand = source.demandPerSet
    .filter((d) => d.perSet > 0)
    .flatMap((d) => {
      const steel = steels.get(d.materialId);
      const key = steel ? erpSteelKey(steel) : null;
      const size = key ? sizeName(key, loose) : `vt:${d.materialId}`;
      if (isHandCutSize(key, d.cutLengthMm)) {
        handCuts.push({ size, lengthMm: d.cutLengthMm });
        return [];
      }
      return [{ size, lengthMm: d.cutLengthMm, perSet: d.perSet }];
    });
  return { source, demand, handCuts };
}

/** Đếm đoạn trong file theo chiều dài của định mức nhóm (luật 19); bỏ đoạn cắt tay và đoạn chốt định mức không có. */
function fileCounts(cuts: FileCut[], group: Candidate[]): Counts {
  const lengths = new Map<string, Map<number, number>>();
  for (const { demand } of group) {
    for (const d of demand) {
      const bySize = lengths.get(d.size) ?? new Map<number, number>();
      bySize.set(tenths(d.lengthMm), d.lengthMm);
      lengths.set(d.size, bySize);
    }
  }
  const handCuts = group.flatMap((c) => c.handCuts);
  const counts: Counts = new Map();
  for (const cut of cuts) {
    const bySize = lengths.get(cut.size);
    let length = bySize?.get(tenths(cut.lengthMm));
    if (length === undefined) {
      if (handCuts.some((h) => h.size === cut.size && near(h.lengthMm, cut.lengthMm))) continue;
      const close = [...(bySize?.values() ?? [])].filter((l) => near(l, cut.lengthMm));
      if (close.length === 1) length = close[0];
    }
    if (length === undefined && cut.pin) continue;
    const key = cutKey(cut.size, length ?? cut.lengthMm);
    counts.set(key, (counts.get(key) ?? 0) + cut.count);
  }
  return counts;
}

function perSetCounts({ demand }: Candidate): Counts {
  const counts: Counts = new Map();
  for (const d of demand) {
    const key = cutKey(d.size, d.lengthMm);
    counts.set(key, (counts.get(key) ?? 0) + d.perSet);
  }
  return counts;
}

/** Luật 31: tính dần số bộ từ cỡ riêng của từng mã; null = nhóm không khớp đúng số đoạn. */
function solveSets(cuts: FileCut[], group: Candidate[]): Items | null {
  const counts = fileCounts(cuts, group);
  const needs = group.map(perSetCounts);
  const sets = new Array<number | null>(group.length).fill(null);
  const rest = new Map(counts);
  const assign = (i: number, n: number): boolean => {
    const whole = Math.round(n);
    if (Math.abs(n - whole) > 1e-9 || whole < 1 || whole > group[i].source.quantity) return false;
    sets[i] = whole;
    for (const [key, per] of needs[i]) rest.set(key, (rest.get(key) ?? 0) - per * whole);
    return true;
  };
  while (sets.includes(null)) {
    const open = sets.flatMap((s, i) => (s === null ? [i] : []));
    let index = open[0];
    let amount: number = group[index].source.quantity;
    for (const i of open) {
      const own = [...needs[i]].find(([key]) => !open.some((j) => j !== i && needs[j].has(key)));
      if (!own) continue;
      index = i;
      amount = (rest.get(own[0]) ?? 0) / own[1];
      break;
    }
    if (!assign(index, amount)) return null;
  }
  const exact =
    [...counts.keys()].every((key) => needs.some((n) => n.has(key))) &&
    [...rest.values()].every((v) => Math.abs(v) < 1e-9);
  if (!exact) return null;
  return group.map((c, i) => ({
    productionInvoiceItemId: c.source.productionInvoiceItemId,
    quantity: sets[i] ?? 0,
  }));
}

/**
 * Duyệt nhóm từ 1 tới 4 dòng, không quá `maxSkus` khoá mã, dừng sau 20.000 nhóm. `incomplete`: hết
 * lượt khi chưa duyệt xong nhóm 2 dòng, nên nhóm duy nhất tìm được chưa chắc là duy nhất.
 */
function searchGroups(cuts: FileCut[], pool: Candidate[], maxSkus: number) {
  const found: Items[] = [];
  let tries = 0;
  let incomplete = false;
  const walk = (size: number, start: number, group: Candidate[], keys: Set<string>) => {
    for (let i = start; i < pool.length; i++) {
      const { mergeKey } = pool[i].source;
      if (!keys.has(mergeKey) && keys.size >= maxSkus) continue;
      if (tries >= MAX_TRIES) {
        if (size <= 2) incomplete = true;
        return;
      }
      const next = [...group, pool[i]];
      if (next.length < size) {
        walk(size, i + 1, next, new Set(keys).add(mergeKey));
        continue;
      }
      tries++;
      const items = solveSets(cuts, next);
      if (items) found.push(items);
    }
  };
  for (let size = 1; size <= MAX_GROUP_ROWS; size++) walk(size, 0, [], new Set());
  return { found, incomplete };
}

/** Luật 32: bỏ dấu, chỉ giữ chữ và số. */
function normName(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

function namedBy(candidate: CutMatchCandidate, name: string): boolean {
  return (
    normName(candidate.skuCode) === name ||
    (candidate.skuName !== null && normName(candidate.skuName) === name)
  );
}

/** Số lệnh sản xuất của nhà máy đứng cuối tên hàng ("GHẾ MẪU A01B-123"). */
const FACTORY_ORDER = / [A-Z]\d{2}[A-Z]-\d{3,4}$/u;

/**
 * Tên hàng ở ô A2 của mọi file, khử trùng theo tên đã chuẩn hoá (giữ số bộ lớn nhất). Tool ghi kèm số lệnh nhà máy mà không mã nào mang
 * tên đầy đủ đó thì bỏ số lệnh; một mã nằm ở nhiều số lệnh thì cộng số bộ các lệnh.
 */
function fileTitles(files: ParsedCutFile[], pool: Candidate[]): Title[] {
  const written = new Map<string, { key: string; sets: number }>();
  for (const { name, sets } of files.flatMap((f) => f.titles)) {
    const full = normName(name);
    const named = pool.some((c) => namedBy(c.source, full));
    const key = named ? full : normName(name.replace(FACTORY_ORDER, ''));
    if (!key) continue;
    written.set(full, { key, sets: Math.max(written.get(full)?.sets ?? 0, sets ?? 0) });
  }
  const titles = new Map<string, { plain: number; orders: number }>();
  for (const [full, { key, sets }] of written) {
    const title = titles.get(key) ?? { plain: 0, orders: 0 };
    if (full === key) title.plain = sets;
    else title.orders += sets;
    titles.set(key, title);
  }
  return [...titles].map(([name, { plain, orders }]) => ({
    name,
    sets: Math.max(plain, orders) || null,
  }));
}

/** Các nhóm mà mỗi tên lấy 1 mã; dừng ở 20.000 bước. */
function nameCombos(titles: Title[], pool: Candidate[], maxSkus: number): Candidate[][] {
  const options = titles.map((t) => pool.filter((c) => namedBy(c.source, t.name)));
  if (titles.length === 0 || options.some((o) => o.length === 0)) return [];
  const combos = new Map<string, Candidate[]>();
  let tries = 0;
  const walk = (depth: number, group: Candidate[]) => {
    if (tries++ >= MAX_TRIES || combos.size >= CUT_MATCH_MAX_GROUPS) return;
    if (group.length > MAX_GROUP_ROWS) return;
    if (new Set(group.map((c) => c.source.mergeKey)).size > maxSkus) return;
    if (depth === options.length) {
      const ids = group.map((c) => c.source.productionInvoiceItemId).sort();
      combos.set(JSON.stringify(ids), group);
      return;
    }
    for (const c of options[depth]) walk(depth + 1, group.includes(c) ? group : [...group, c]);
  };
  walk(0, []);
  return [...combos.values()];
}

/**
 * Số bộ khi tìm theo tên: lấy ở ô A2, không vượt số đang chờ. File ghi 1 bộ mà số đoạn nhiều hơn 1
 * bộ (tool ghi vậy khi chạy từ bảng thường) thì lấy số đang chờ.
 */
function namedItems(cuts: FileCut[], group: Candidate[], titles: Title[]): Items | null {
  const counts = fileCounts(cuts, group);
  const needs = group.map(perSetCounts);
  if (counts.size === 0 || [...counts.keys()].some((key) => !needs.some((n) => n.has(key)))) {
    return null;
  }
  const totalPerSet = (key: string) => needs.reduce((sum, n) => sum + (n.get(key) ?? 0), 0);
  return group.map((c, i) => {
    const { quantity, productionInvoiceItemId } = c.source;
    const sets = titles.find((t) => namedBy(c.source, t.name))?.sets ?? quantity;
    const own = [...needs[i]].filter(([key]) => !needs.some((n, j) => j !== i && n.has(key)));
    const moreThanOne =
      own.length > 0
        ? own.some(([key, per]) => (counts.get(key) ?? 0) > per)
        : [...needs[i].keys()].some((key) => (counts.get(key) ?? 0) > totalPerSet(key));
    const wanted = sets === 1 && moreThanOne ? quantity : sets;
    return { productionInvoiceItemId, quantity: Math.min(wanted, quantity) };
  });
}

/** Mọi tên trong file đều có trong nhóm và mã nào trong nhóm cũng được gọi tên. */
function groupMatchesTitles(items: Items, pool: Candidate[], titles: Title[]): boolean {
  const members = items.flatMap((item) =>
    pool.filter((c) => c.source.productionInvoiceItemId === item.productionInvoiceItemId),
  );
  return (
    titles.length > 0 &&
    titles.every((t) => members.some((c) => namedBy(c.source, t.name))) &&
    members.every((c) => titles.some((t) => namedBy(c.source, t.name)))
  );
}

/** Nhóm khớp số đoạn nhưng đã bỏ qua đoạn cắt tay, mà tên hoặc số bộ ghi trong file lại khác. */
function doubtfulGroup(items: Items, pool: Candidate[], titles: Title[]): boolean {
  const members = items.flatMap((item) =>
    pool
      .filter((c) => c.source.productionInvoiceItemId === item.productionInvoiceItemId)
      .map((c) => ({ c, quantity: item.quantity })),
  );
  if (!members.some(({ c }) => c.handCuts.length > 0)) return false;
  return (
    !groupMatchesTitles(items, pool, titles) ||
    members.some(({ c, quantity }) => {
      const title = titles.find((t) => namedBy(c.source, t.name));
      // Một mã nằm ở nhiều đơn thì số bộ trong file là của cả mã, không so với từng đơn được.
      const rows = members.filter((m) => title && namedBy(m.c.source, title.name)).length;
      return rows === 1 && !!title?.sets && title.sets > 1 && title.sets !== quantity;
    })
  );
}

export function matchCutItems(input: CutMatchInput): CutMatchResult {
  const files = input.files.map(parseCutFile);
  const { cuts, loose } = readFileCuts(files);
  const steels = new Map(input.steels.map((s) => [s.materialId, s]));
  const pool = input.candidates
    .filter((c) => c.quantity >= 1)
    .map((c) => toCandidate(c, steels, loose))
    .filter((c) => c.demand.length > 0);
  const titles = fileTitles(files, pool);
  const answer = (groups: CutMatchGroup[], autoPick: number | null) => ({
    files: files.map(summarizeCutFile),
    groups: groups.slice(0, CUT_MATCH_MAX_GROUPS),
    autoPick,
  });
  const result = (groups: Items[], by: CutMatchGroup['by'], autoPick: number | null) =>
    answer(
      groups.map((items) => ({ items, by })),
      autoPick,
    );
  const findNamed = () =>
    nameCombos(titles, pool, input.maxSkus).flatMap((group) => {
      const items = namedItems(cuts, group, titles);
      return items ? [items] : [];
    });
  if (cuts.length === 0) return result([], 'SEGMENTS', null);

  // Luật 30: mọi cỡ định mức của mã phải có trong file thì mã mới được đưa vào ghép nhóm.
  const fitting = pool.filter((c) =>
    c.demand.every((d) => cuts.some((f) => f.size === d.size && near(f.lengthMm, d.lengthMm))),
  );
  const { found, incomplete } = searchGroups(cuts, fitting, input.maxSkus);
  if (found.length === 1) {
    const keyOf = (items: Items) =>
      JSON.stringify(items.map((i) => `${i.productionInvoiceItemId}x${i.quantity}`).sort());
    const named = doubtfulGroup(found[0], pool, titles)
      ? findNamed().filter((items) => keyOf(items) !== keyOf(found[0]))
      : [];
    if (named.length === 0) return result(found, 'SEGMENTS', incomplete ? null : 0);
    // Tên trong file chỉ sang mã / số bộ khác: để người nhập chọn, không tự chọn.
    const byName = named.map((items) => ({ items, by: 'NAME' as const }));
    return answer([...byName, { items: found[0], by: 'SEGMENTS' }], null);
  }
  if (found.length > 1) {
    const byName = found.filter((items) => groupMatchesTitles(items, pool, titles));
    // Nhóm đúng tên đưa lên đầu để không bị cắt mất khi quá 10 nhóm.
    const ordered = [...byName, ...found.filter((items) => !byName.includes(items))];
    return result(ordered, 'SEGMENTS', byName.length === 1 && !incomplete ? 0 : null);
  }

  const named = findNamed();
  return result(named, 'NAME', named.length === 1 ? 0 : null);
}
