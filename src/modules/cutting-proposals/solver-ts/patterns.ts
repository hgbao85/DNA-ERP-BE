/**
 * TẦNG 2a: liệt kê kiểu cắt (pattern) cho 1 chiều dài cây — bản TS thuần (DFS), thay cho
 * CP-SAT `enumerate_all_solutions` trong `generate_patterns()` của de_xuat_logic.py.
 *
 * Giữ ĐÚNG ngữ nghĩa Python:
 *  - mọi phép tính trên số nguyên đã nhân SCALING_FACTOR (= 10);
 *  - usable = stock − trim; mỗi đoạn tốn thêm kerf;
 *  - cận trên mỗi cỡ = min(usable // cl, demand) (bám nhu cầu thật, không chặn 30);
 *  - sum(x) ≥ 1;  total_used = đoạn + lưỡi ≤ usable;
 * - HAO HỤT CHỈ TÍNH CÙI (13/11/2026): waste = usable − total_used (tề đầu, lưỡi, đoạn dư KHÔNG
 *   tính) và
 * waste ≤ max_waste·stock (tức total_used ≥ usable − max_waste·stock). Trước đây waste = stock −
 * total_used gồm tề đầu
 *    và trần là tề đầu + cùi ≤ max_waste·stock;
 *  - tối đa `maxSizesPerBar` cỡ khác nhau trên một cây (khi n > cap);
 *  - dừng ở SOLUTION_LIMIT pattern hoặc hết giờ → complete = false.
 */

export const SCALING_FACTOR = 10;
export const SOLUTION_LIMIT = 100000;
export const MAX_SIZES_PER_BAR = 4;
export const ENUM_TIME_LIMIT = 90;

/** Python `round()` làm tròn half-to-even; bắt chước để `_scale`/`_to_int` cho cùng số nguyên. */
export function roundHalfEven(x: number): number {
  const f = Math.floor(x);
  const diff = x - f;
  if (diff > 0.5) return f + 1;
  if (diff < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/** mm thật → đơn vị nội bộ (đã nhân SCALING_FACTOR). Tương ứng `_scale()`. */
export function scale(v: number): number {
  return roundHalfEven(Number(v) * SCALING_FACTOR);
}

export interface PatternRow {
  /** số đoạn mỗi cỡ, theo thứ tự cutLengths */
  counts: number[];
  /** tổng mm đoạn hữu ích (đã scale) */
  used: number;
  /** usable − (đoạn + lưỡi) (đã scale) = chỉ khúc thừa cuối cây (cùi); KHÔNG gồm tề đầu */
  waste: number;
}

export interface GeneratePatternsOptions {
  maxWasteRatio?: number;
  maxPatterns?: number;
  timeLimitSec?: number;
  maxSizesPerBar?: number | null;
  /**
   * Luật laze "nhát cắt cuối" (13/11/2026, Sếp câu 11): kiểu cắt chỉ hợp lệ khi (đoạn DÀI NHẤT trên
   * cây + cùi) > số này (mm).
   * Đoạn dài nhất để cuối, công nhân cắt tay phần (đoạn đó + cùi). Thiếu / ≤ 0 = không áp. Chỉ
   * truyền cho cắt từng cây.
   */
  minLastCutMm?: number;
}

export interface GeneratePatternsResult {
  rows: PatternRow[];
  complete: boolean;
}

export function generatePatterns(
  cutLengths: number[],
  demands: number[],
  stockLength: number,
  trim: number,
  kerf: number,
  opts: GeneratePatternsOptions = {},
): GeneratePatternsResult {
  const maxWasteRatio = opts.maxWasteRatio ?? 0.2;
  const maxPatterns = opts.maxPatterns ?? SOLUTION_LIMIT;
  const timeLimitSec = opts.timeLimitSec ?? ENUM_TIME_LIMIT;
  const cap = opts.maxSizesPerBar ?? null;

  const stockS = scale(stockLength);
  const trimS = scale(trim);
  const kerfS = scale(kerf);
  const cutsS = cutLengths.map(scale);
  const usableS = stockS - trimS;
  const n = cutsS.length;
  if (usableS <= 0 || n === 0) return { rows: [], complete: true };

  // Trần hao hụt = CÙI ≤ max_waste·stock (13/11/2026; trước: tề đầu + cùi, int(stock·(1 − ratio))).
  // Cùi là số nguyên
  // scale nên lấy floor của trần (+1e-6 để 0,01 × 60000 không rơi xuống 599).
  const maxLeftoverS = Math.max(0, Math.floor(stockS * maxWasteRatio + 1e-6));
  const minUsed = usableS - maxLeftoverS;

  const ub = new Array<number>(n);
  const cost = new Array<number>(n); // sắt tiêu tốn cho MỘT đoạn = đoạn + lưỡi
  for (let i = 0; i < n; i++) {
    ub[i] = Math.max(
      0,
      Math.min(Math.floor(usableS / Math.max(1, cutsS[i])), Math.trunc(demands[i])),
    );
    cost[i] = cutsS[i] + kerfS;
  }
  // suffixMax[i] = sắt tối đa còn có thể dùng từ cỡ i trở đi (để cắt nhánh sớm)
  const suffixMax = new Array<number>(n + 1).fill(0);
  for (let i = n - 1; i >= 0; i--) suffixMax[i] = suffixMax[i + 1] + ub[i] * cost[i];

  // So sánh trên đơn vị đã scale (số nguyên): maxPiece + cùi > ngưỡng (nghiêm ngặt, đúng 100 mm
  // KHÔNG đạt).
  const minLastS =
    opts.minLastCutMm !== undefined && Number.isFinite(opts.minLastCutMm) && opts.minLastCutMm > 0
      ? scale(opts.minLastCutMm)
      : 0;
  const useCap = cap !== null && n > cap;
  const rows: PatternRow[] = [];
  const counts = new Array<number>(n).fill(0);
  let hitLimit = false;
  let timedOut = false;
  let nodes = 0;
  const deadline = Date.now() + timeLimitSec * 1000;

  const dfs = (i: number, used: number, pieces: number, sizesUsed: number): void => {
    if (hitLimit || timedOut) return;
    if ((++nodes & 0xfff) === 0 && Date.now() > deadline) {
      timedOut = true;
      return;
    }
    if (used + suffixMax[i] < minUsed) return; // không thể đạt ngưỡng sắt dùng tối thiểu
    if (i === n) {
      if (pieces >= 1 && used >= minUsed) {
        if (rows.length >= maxPatterns) {
          hitLimit = true;
          return;
        }
        if (minLastS > 0) {
          let longest = 0;
          for (let k = 0; k < n; k++) if (counts[k] > 0 && cutsS[k] > longest) longest = cutsS[k];
          if (longest + (usableS - used) <= minLastS) return;
        }
        const usedPieces = used - pieces * kerfS;
        rows.push({ counts: counts.slice(), used: usedPieces, waste: usableS - used });
      }
      return;
    }
    const remaining = usableS - used;
    let xMax = Math.min(ub[i], Math.floor(remaining / cost[i]));
    if (useCap && sizesUsed >= cap) xMax = 0;
    for (let x = xMax; x >= 0; x--) {
      counts[i] = x;
      dfs(i + 1, used + x * cost[i], pieces + x, sizesUsed + (x > 0 ? 1 : 0));
      if (hitLimit || timedOut) break;
    }
    counts[i] = 0;
  };

  dfs(0, 0, 0, 0);
  if (!hitLimit || timedOut) return { rows, complete: !hitLimit && !timedOut };

  // 30/11/2026 (V14 tủ I64, lượt 106): chạm trần mà DFS trên đi "nhiều đoạn cỡ đầu trước" thì 100.000 kiểu đầu tiên đều nằm
  // trong nhánh cỡ đầu (đoạn 50 mm) đang ≥ 1 - KHÔNG kiểu nào thiếu cỡ đó, nên chỉ cắt được ≤ nhu cầu cỡ đó + dư cây và IP vô
  // nghiệm oan ("ràng buộc tồn kho quá chặt" dù nới luật nào cũng vậy). Liệt kê lại, CHIA ĐỀU trần cho các nhánh ở mọi cấp (phần
  // nhánh nào dùng không hết chuyển cho nhánh sau) để tập kiểu cắt đủ đa dạng. Bài liệt kê hết thì không đi qua đây.
  // Đi cỡ DÀI trước: cỡ dài ít mức số lượng (885 mm: 0-6 đoạn) nên mỗi nhánh được phần trần lớn, cỡ ngắn (tới ~120 mức) ở tầng
  // cuối chỉ lấp phần thừa - đúng cách xếp cây thật. (Đi cỡ ngắn trước thì nhánh "không có cỡ ngắn" bị chia còn vài kiểu.)
  rows.length = 0;
  counts.fill(0);
  const order = [...Array(n).keys()].sort((a, b) => cutsS[b] - cutsS[a] || a - b);
  const sufOrd = new Array<number>(n + 1).fill(0);
  for (let j = n - 1; j >= 0; j--) sufOrd[j] = sufOrd[j + 1] + ub[order[j]] * cost[order[j]];
  const dfsBudget = (
    j: number,
    used: number,
    pieces: number,
    sizesUsed: number,
    budget: number,
  ): number => {
    if (budget <= 0 || timedOut) return 0;
    if ((++nodes & 0xfff) === 0 && Date.now() > deadline) {
      timedOut = true;
      return 0;
    }
    if (used + sufOrd[j] < minUsed) return 0;
    if (j === n) {
      if (pieces < 1 || used < minUsed) return 0;
      if (minLastS > 0) {
        let longest = 0;
        for (let k = 0; k < n; k++) if (counts[k] > 0 && cutsS[k] > longest) longest = cutsS[k];
        if (longest + (usableS - used) <= minLastS) return 0;
      }
      rows.push({ counts: counts.slice(), used: used - pieces * kerfS, waste: usableS - used });
      return 1;
    }
    const i = order[j];
    let xMax = Math.min(ub[i], Math.floor((usableS - used) / cost[i]));
    if (useCap && sizesUsed >= cap) xMax = 0;
    let left = budget;
    let added = 0;
    for (let x = xMax; x >= 0 && left > 0; x--) {
      counts[i] = x;
      const got = dfsBudget(
        j + 1,
        used + x * cost[i],
        pieces + x,
        sizesUsed + (x > 0 ? 1 : 0),
        Math.ceil(left / (x + 1)),
      );
      left -= got;
      added += got;
      if (timedOut) break;
    }
    counts[i] = 0;
    return added;
  };
  dfsBudget(0, 0, 0, 0, maxPatterns);
  return { rows, complete: false };
}
