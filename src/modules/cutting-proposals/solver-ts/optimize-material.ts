/**
 * Port `optimize_material()` của de_xuat_logic.py: với 1 nguyên liệu, sinh pattern cho từng
 * chiều dài cây rồi giải IP 2 tầng chọn số cây mỗi (chiều dài, pattern).
 */
import {
  ENUM_TIME_LIMIT,
  MAX_SIZES_PER_BAR,
  generatePatterns,
  scale,
  SCALING_FACTOR,
} from './patterns';
import { BundleOptions, Highs, IpPattern, solveTwoStage, Strategy } from './highs-solver';
import { capToDeadline, deadlinePassed } from './solve-deadline';
import { BundleSummary, MachineKind, MaterialResult, PlanRow, SolveStats } from './types';

/** Số pattern tối đa đưa vào IP (mặc định) - xem ghi chú tại chỗ dùng. */
export const DEFAULT_MAX_IP_PATTERNS = 5_000;

export interface OptimizeMaterialOptions {
  maxWasteRatio?: number;
  timeLimit?: number;
  allowMix?: boolean;
  maxSurplus?: number;
  /** 'byN' (mặc định) hay 'direct' — xem highs-solver.ts; biến môi trường SOLVER_STRATEGY ghi đè */
  strategy?: Strategy;
  /** nạp nghiệm tham lam làm điểm xuất phát tầng 1 (SOLVER_TS_WARM_START=1 ghi đè mặc định) */
  warmStart?: boolean;
  /** chỉ đưa K pattern ít khúc thừa nhất vào IP (+ bảo đảm mọi cỡ có mặt), 0 = tất cả (SOLVER_TS_MAX_IP_PATTERNS) */
  maxIpPatterns?: number;
  /**
   * MC TỰ ĐỘNG (cắt theo bó) - xem TwoStageInput.bundle. Có mặt = machine 'tu_dong': pattern bị chặn
   * CỨNG ở `maxSizesPerBar` cỡ (mặc định 5, máy chỉ nhập được 5 kích thước; KHÔNG rơi về "không giới
   * hạn" như MC Laser), IP giải theo bó với chiến lược 'direct'.
   */
  bundle?: BundleOptions;
  /** số cỡ tối đa trên 1 pattern khi có `bundle` (mặc định 5) */
  maxSizesPerBar?: number;
  /** CHỈ ĐỂ TEST đối chiếu app cũ (cho thiếu trong maxSurplus) - xem TwoStageInput.allowShortage */
  allowShortage?: boolean;
  /**
   * Luật xưởng "tối đa N cỡ/cây" (13/11/2026): trần CỨNG N cỡ trên mỗi kiểu cắt cho CẢ 2 máy - liệt
   * kê ra 0 kiểu thì báo
   * vô nghiệm, KHÔNG tự bỏ giới hạn (khác MC Laser mặc định: cap 4 rồi bỏ). Thang mức nới do
   * optimizeOneMaterial điều khiển.
   */
  hardMaxSizesPerBar?: number;
  /**
   * Luật laze "nhát cắt cuối" (13/11/2026, Sếp câu 11): mỗi kiểu cắt phải có (đoạn dài nhất trên
   * cây + cùi) > số này (mm).
   * Chỉ cho cắt từng cây (không có `bundle`); thiếu / ≤ 0 = không áp. Áp ở MỌI đường sinh kiểu cắt
   * (kể cả thang ENUM_RATIO_LADDER).
   */
  laserMinTailMm?: number;
  /**
   * CS2 (nghiệp vụ 20/11/2026): cây lẻ trong kho Phôi của xưởng làm lệnh - { chiều dài (mm): số cây đang có }. Chiều dài này phải
   * có trong `stockLengths`; số cây dùng ≤ số đang có, đoạn được xếp lên cây lẻ trước rồi mới tới cây mua (nghiệp vụ 23/11,
   * xem TwoStageInput.lengthCaps).
   */
  lengthCaps?: Record<number, number>;
  /**
   * Nghiệp vụ câu 9-11 (24/11/2026): cây mua cuối của MỌI lệnh được cắt khúc thừa thành đoạn dư, không giới hạn maxSurplus, chọn cỡ
   * cho cùi nhỏ nhất. Bật thì: (1) cây mua cuối CS2 (có cây lẻ) không còn giới hạn đoạn dư; (2) lệnh không cây lẻ mà cắt thường vô
   * nghiệm (mọi cây ≤ ngưỡng + dư ≤ maxSurplus) thì giải lại cho 1 cây mua cuối cắt tự do (ít cây mua nhất trước). Lệnh cắt thường
   * ra nghiệm thì giữ nguyên (mọi cây đã ≤ ngưỡng, khúc thừa đã nhỏ).
   */
  lastBarFill?: boolean;
  /**
   * Lượt cây mua cuối của optimizeOneMaterial (cắt thường đã giải ở lượt trước): bỏ lần giải cắt thường, giải thẳng với cây mua
   * cuối. Chỉ có tác dụng khi lastBarFill và không có cây lẻ (có cây lẻ thì cây mua cuối nằm sẵn trong lần giải chính).
   */
  lastBarOnly?: boolean;
}

/** Số kiểu cắt ít phế nhất của MỖI chiều dài cây lẻ luôn được giữ khi lọc bớt kiểu cắt đưa vào IP (CS2). */
const CAPPED_LENGTH_KEEP_PATTERNS = 300;

/**
 * Thang ngưỡng hao hụt/cây (giảm dần) để tìm tập kiểu cắt ĐẦY ĐỦ khi liệt kê ở ngưỡng người dùng chạm trần 100.000
 * kiểu (xem chỗ dùng). Ngưỡng nào liệt kê hết thì mọi kiểu ≤ ngưỡng đó có mặt.
 */
export const ENUM_RATIO_LADDER = [0.5, 0.2, 0.1, 0.05, 0.03, 0.02, 0.015, 0.01, 0.005];

/** Số cỡ tối đa trên 1 kiểu cắt của máy MC Tự động (cat_sat/optimization_logic.py: lọc `<= 5`). */
export const MCTD_MAX_SIZES_PER_PATTERN = 5;

/** Câu lý do khi luật laze "nhát cắt cuối" làm hết kiểu cắt hợp lệ (13/11/2026). */
export function laserTailReason(minTailMm: number): string {
  return (
    `Máy laze cần nhát cắt cuối ra đoạn dài hơn ${fmtG(minTailMm)} mm (gồm cùi): các đoạn quá ngắn, ` +
    `không xếp được kiểu cắt đạt ngưỡng hao hụt.`
  );
}

/**
 * Lấp thêm đoạn vào cây mua cuối (số thêm từng cỡ, ≤ ub[k]) cho cùi nhỏ nhất mà vẫn giữ luật laze (đoạn dài nhất trên cây + cùi >
 * minTail). Chỉ dựa trên đoạn dài nhất đã có trên cây (đoạn thêm dài hơn chỉ làm luật dễ hơn). Đơn vị đã scale.
 */
export function fillTailReserve(
  counts: number[],
  costS: number[],
  lenS: number[],
  usableS: number,
  minTailS: number,
  ub: number[],
): number[] {
  const add = counts.map(() => 0);
  let usedS = 0;
  let longest = 0;
  counts.forEach((c, k) => {
    usedS += c * costS[k];
    if (c > 0) longest = Math.max(longest, lenS[k]);
  });
  if (longest === 0) return add;
  const cap = usableS - usedS - Math.max(0, minTailS - longest + 1);
  if (cap <= 0 || cap > 200000) return add;
  // Ba lô có giới hạn: reach[c] = cỡ cuối thêm vào để đạt đúng c (−1 = chưa đạt), dùng đếm theo từng cỡ.
  const reach = new Int32Array(cap + 1).fill(-1);
  const from = new Int32Array(cap + 1).fill(-1);
  reach[0] = counts.length;
  for (let k = 0; k < counts.length; k++) {
    const w = costS[k];
    const lim = ub[k];
    if (w <= 0 || lim <= 0 || w > cap) continue;
    const used = new Int32Array(cap + 1);
    for (let c = w; c <= cap; c++) {
      if (reach[c] !== -1 || reach[c - w] === -1) continue;
      const u = reach[c - w] === k ? used[c - w] + 1 : 1;
      if (u > lim) continue;
      reach[c] = k;
      from[c] = c - w;
      used[c] = u;
    }
  }
  let c = cap;
  while (c > 0 && reach[c] === -1) c--;
  while (c > 0) {
    add[reach[c]]++;
    c = from[c];
  }
  return add;
}

/**
 * Nghiệp vụ trả lời 26/11 câu 5 + 8: cây mua cuối ưu tiên cắt ĐOẠN DÀI trước nếu hao hụt vẫn thấp, chỉ thêm đoạn ngắn khi không còn cách
 * đạt ngưỡng; giữ giới hạn số cỡ / cây (MC Tự động 5 cỡ). Giữ nguyên các đoạn cây cuối phải cắt cho nhu cầu, bỏ phần đoạn DƯ bộ giải
 * đã xếp (bộ giải chỉ tối thiểu cùi nên hay lấp bằng nhiều đoạn ngắn) rồi xếp lại phần trống:
 *   1. trong các cách có cùi ≤ ngưỡng 1 cây (`allowedS`) và đúng luật laze: ÍT đoạn nhất, hoà thì cùi nhỏ hơn;
 *   2. không cách nào đạt ngưỡng: cùi nhỏ nhất, hoà thì ít đoạn hơn.
 * Đoạn dư chỉ dùng các cỡ đã có trên cây cuối + (nếu còn chỗ trong giới hạn số cỡ) các cỡ dài nhất. Đơn vị đã scale. Trả số đoạn
 * mới từng cỡ (null = giữ nguyên).
 */
export function repackTailSurplus(p: {
  tailCounts: number[];
  /** Số đoạn của từng cỡ trên cây cuối là DƯ (vượt nhu cầu cả phương án). */
  surplusCounts: number[];
  costS: number[];
  lenS: number[];
  usableS: number;
  allowedS: number;
  minTailS: number;
  maxSizes: number | null;
}): number[] | null {
  const n = p.tailCounts.length;
  const req = p.tailCounts.map((c, k) => Math.max(0, c - Math.min(c, p.surplusCounts[k])));
  let used = 0;
  let longestReq = 0;
  for (let k = 0; k < n; k++) {
    used += req[k] * p.costS[k];
    if (req[k] > 0) longestReq = Math.max(longestReq, p.lenS[k]);
  }
  const free = p.usableS - used;
  if (free < 0 || free > 200000) return null;
  const reqSizes = new Set([...Array(n).keys()].filter((k) => req[k] > 0));
  let allowed = [...Array(n).keys()];
  if (p.maxSizes != null) {
    const slots = Math.max(0, p.maxSizes - reqSizes.size);
    const extra = allowed
      .filter((k) => !reqSizes.has(k))
      .sort((a, b) => p.lenS[b] - p.lenS[a])
      .slice(0, slots);
    allowed = [...reqSizes, ...extra];
  }
  // Đoạn dài trước: cùng số đoạn thì giữ lựa chọn có đoạn dài hơn (duyệt cỡ giảm dần, chỉ thay khi ÍT đoạn hơn hẳn).
  allowed.sort((a, b) => p.lenS[b] - p.lenS[a]);
  const INF = 1 << 30;
  const cnt = new Int32Array(free + 1).fill(INF);
  const pick = new Int32Array(free + 1).fill(-1);
  cnt[0] = 0;
  for (const k of allowed) {
    const w = p.costS[k];
    if (w <= 0 || w > free) continue;
    for (let c = w; c <= free; c++) {
      if (cnt[c - w] + 1 < cnt[c]) {
        cnt[c] = cnt[c - w] + 1;
        pick[c] = k;
      }
    }
  }
  const fillOf = (c: number) => {
    const add = new Array<number>(n).fill(0);
    let longest = longestReq;
    while (c > 0) {
      const k = pick[c];
      add[k]++;
      longest = Math.max(longest, p.lenS[k]);
      c -= p.costS[k];
    }
    return { add, longest };
  };
  const candidates: number[] = [];
  for (let c = 0; c <= free; c++) if (cnt[c] < INF) candidates.push(c);
  const within = candidates
    .filter((c) => free - c <= p.allowedS)
    .sort((a, b) => cnt[a] - cnt[b] || b - a);
  const rest = candidates.sort((a, b) => b - a || cnt[a] - cnt[b]);
  for (const c of [...within, ...rest]) {
    const { add, longest } = fillOf(c);
    const cui = free - c;
    if (p.minTailS > 0 && longest + cui <= p.minTailS) continue;
    if (longest === 0 && c === 0 && reqSizes.size === 0) continue;
    return req.map((r, k) => r + add[k]);
  }
  return null;
}

/**
 * Mức hữu ích của từng kiểu cắt theo bài nới lỏng (30/11/2026): min tổng chiều dài cây mua, mỗi cỡ cắt trong [nhu cầu, nhu cầu +
 * dư]. Trả reduced cost (càng nhỏ càng đáng giữ; kiểu đang dùng trong nghiệm LP ≈ 0) hoặc null khi LP lỗi.
 *
 * SINH CỘT (sửa 30/11/2026 chiều): bản đầu đưa CẢ tập (tới 100.000 kiểu) vào 1 LP - bộ nhớ WASM của HiGHS phình (~600 MB, không trả
 * lại) nên bản thử 512 MB bị watchdog SOLVER_TS_MAX_RSS_MB=400 dừng mọi lượt tủ GIGA. Nay LP chỉ giữ tối đa LP_MAX_COLUMNS cột: bắt đầu
 * bằng kiểu ít phế nhất + vài kiểu cho mỗi cỡ, mỗi vòng định giá CẢ tập bằng JS theo đối ngẫu rồi thêm các kiểu có reduced cost âm
 * nhất. Mỗi hàng có biến nhân tạo phạt lớn nên LP luôn có nghiệm (đối ngẫu dùng được ngay cả khi tập khởi đầu chưa phủ đủ).
 */
export const LP_START_COLUMNS = 1500;
export const LP_PER_SIZE_COLUMNS = 20;
export const LP_ADD_PER_ROUND = 1000;
export const LP_MAX_COLUMNS = 6000;
export const LP_MAX_ROUNDS = 20;
/** Trần thời gian 1 lần giải LP trong vòng sinh cột (còn bị co theo hạn chót chung của loại sắt). */
export const LP_ROUND_TIME_LIMIT_SEC = 30;

export function lpReducedCosts(
  highs: Highs,
  patterns: Array<{ S_s: number; counts: number[]; waste?: number }>,
  demands: number[],
  maxSurplus: number,
): number[] | null {
  const n = demands.length;
  if (patterns.length === 0) return null;
  for (let k = 0; k < n; k++) if (!patterns.some((p) => p.counts[k] > 0)) return null;
  // Không dùng Math.max(...arr): 100.000 phần tử làm tràn ngăn xếp.
  const big = 1000 * patterns.reduce((m, p) => Math.max(m, p.S_s), 1);

  const byWaste = patterns
    .map((_, i) => i)
    .sort(
      (a, b) =>
        (patterns[a].waste ?? 0) - (patterns[b].waste ?? 0) ||
        patterns[a].S_s - patterns[b].S_s ||
        a - b,
    );
  const inLp = new Set<number>(byWaste.slice(0, LP_START_COLUMNS));
  for (let k = 0; k < n; k++) {
    let added = 0;
    for (const i of byWaste) {
      if (patterns[i].counts[k] <= 0) continue;
      inLp.add(i);
      if (++added >= LP_PER_SIZE_COLUMNS) break;
    }
  }

  const solveDuals = (cols: number[]): number[] | null => {
    const obj = cols.map((i) => `${patterns[i].S_s} x${i}`);
    for (let k = 0; k < n; k++) obj.push(`${big} al${k}`, `${big} ah${k}`);
    const lines = ['Minimize', ' obj: ' + obj.join(' + '), 'Subject To'];
    for (let k = 0; k < n; k++) {
      const terms = cols.flatMap((i) =>
        patterns[i].counts[k] > 0 ? [`${patterns[i].counts[k]} x${i}`] : [],
      );
      const expr = terms.join(' + ');
      // Biến nhân tạo: al bù thiếu ở hàng ≥, ah bù vượt ở hàng ≤ - phạt `big` nên chỉ dùng khi tập cột chưa phủ được.
      lines.push(
        ` lo${k}: ${expr ? `${expr} + ` : ''}al${k} >= ${demands[k]}`,
        ` hi${k}: ${expr ? `${expr} - ` : '- '}ah${k} <= ${demands[k] + maxSurplus}`,
      );
    }
    lines.push('End');
    try {
      const sol = highs.solve(lines.join('\n'), {
        time_limit: Math.max(0.05, capToDeadline(LP_ROUND_TIME_LIMIT_SEC)),
        output_flag: false,
      }) as {
        Status: string;
        Rows: Array<{ Dual: number }>;
      };
      if (sol.Status !== 'Optimal' || sol.Rows.length !== 2 * n) return null;
      return demands.map((_, k) => sol.Rows[2 * k].Dual + sol.Rows[2 * k + 1].Dual);
    } catch {
      return null;
    }
  };
  const priceAll = (y: number[]) =>
    patterns.map((p) => p.S_s - p.counts.reduce((sum, a, k) => sum + a * y[k], 0));

  let rc: number[] | null = null;
  for (let round = 0; round < LP_MAX_ROUNDS; round++) {
    // Hết hạn chót chung của loại sắt: dùng đối ngẫu vòng trước (rc) - vẫn tốt hơn xếp theo phế.
    if (round > 0 && deadlinePassed()) break;
    const y = solveDuals([...inLp]);
    if (!y) return rc;
    rc = priceAll(y);
    if (inLp.size >= LP_MAX_COLUMNS) break;
    const r = rc;
    const entering = patterns
      .map((_, i) => i)
      .filter((i) => !inLp.has(i) && r[i] < -1e-6)
      .sort((a, b) => r[a] - r[b])
      .slice(0, Math.min(LP_ADD_PER_ROUND, LP_MAX_COLUMNS - inLp.size));
    if (entering.length === 0) break;
    for (const i of entering) inLp.add(i);
  }
  return rc;
}

function rssMb(): number {
  return process.memoryUsage().rss / 1024 / 1024;
}

function fmtG(v: number): string {
  // Python f"{v:g}"
  return Number(v.toPrecision(6)).toString();
}

export function optimizeMaterial(
  highs: Highs,
  cutLengths: number[],
  demands: number[],
  stockLengths: number[],
  trim: number,
  kerf: number,
  opts: OptimizeMaterialOptions = {},
): MaterialResult {
  const maxWasteRatio = opts.maxWasteRatio ?? 0.2;
  const timeLimit = opts.timeLimit ?? 8.0;
  const allowMix = opts.allowMix ?? true;
  const maxSurplus = opts.maxSurplus ?? 10;
  const strategy: Strategy =
    opts.strategy ?? (process.env.SOLVER_STRATEGY === 'direct' ? 'direct' : 'byN');
  const n = cutLengths.length;
  const bundle = opts.bundle;
  const machine: MachineKind = bundle ? 'tu_dong' : 'laser';
  const mctdCap = bundle ? (opts.maxSizesPerBar ?? MCTD_MAX_SIZES_PER_PATTERN) : null;
  // Luật nhát cắt cuối chỉ cho cắt từng cây: có bó thì bỏ qua dù được truyền.
  const minTail =
    !bundle && opts.laserMinTailMm !== undefined && opts.laserMinTailMm > 0
      ? opts.laserMinTailMm
      : 0;

  // Chế độ KHÔNG trộn: đánh giá từng chiều dài đơn, chọn cái tốt nhất
  if (!allowMix && stockLengths.length > 1) {
    let best: MaterialResult | null = null;
    let bestKey: [number, number] | null = null;
    for (const L of stockLengths) {
      const r = optimizeMaterial(highs, cutLengths, demands, [L], trim, kerf, {
        maxWasteRatio,
        timeLimit,
        allowMix: true,
        maxSurplus,
        strategy,
        bundle,
        maxSizesPerBar: opts.maxSizesPerBar,
        allowShortage: opts.allowShortage,
        hardMaxSizesPerBar: opts.hardMaxSizesPerBar,
        laserMinTailMm: opts.laserMinTailMm,
        lastBarFill: opts.lastBarFill,
        lastBarOnly: opts.lastBarOnly,
      });
      if (!r.feasible) continue;
      const key: [number, number] = [Math.round(r.waste_pct * 1e4) / 1e4, r.total_purchased_mm];
      if (!bestKey || key[0] < bestKey[0] || (key[0] === bestKey[0] && key[1] < bestKey[1])) {
        best = r;
        bestKey = key;
      }
    }
    return best ?? { feasible: false, reason: 'Không có chiều dài đơn nào khả thi.' };
  }

  // 1) Kiểm tra khả thi cơ bản
  const longestBarUsable = Math.max(...stockLengths) - trim;
  if (Math.max(...cutLengths) > longestBarUsable) {
    return {
      feasible: false,
      reason: `Có đoạn ${fmtG(Math.max(...cutLengths))}mm dài hơn thanh dùng được ${fmtG(longestBarUsable)}mm.`,
    };
  }

  // CS2: chiều dài cây lẻ có trong bài này (bỏ chiều dài không có trong stockLengths / số cây ≤ 0).
  const cappedLengths = Object.entries(opts.lengthCaps ?? {})
    .map(([len, max]) => [Number(len), Math.trunc(max)] as const)
    .filter(([len, max]) => max > 0 && stockLengths.includes(len));
  const hasCaps = cappedLengths.length > 0;
  // CS2 (nghiệp vụ câu 2b, review IT 21/11): chỉ kiểu cắt trên CÂY LẺ được vượt ngưỡng hao hụt từng cây (cây lẻ dùng trước kể cả
  // khi làm vượt ngưỡng - KHSX xin đặc cách); kiểu cắt trên cây MUA giữ đúng ngưỡng như thường.
  const cappedSet = new Set(cappedLengths.map(([len]) => len));
  const ratioOf = (S: number) => (cappedSet.has(S) ? 1.0 : maxWasteRatio);

  // 2) Sinh pattern (MC Laser: cap 4 cỡ/cây trước, rỗng thì sinh lại không giới hạn; MC Tự động: chặn
  //    CỨNG mctdCap cỡ - máy không nhập được hơn, nên không có bước "sinh lại không giới hạn")
  // 01/12/2026: co theo hạn chót chung của loại sắt (tối thiểu 0,2 s để bài nhỏ vẫn liệt kê được).
  const enumBudget = Math.max(
    0.2,
    capToDeadline(Math.max(1.0, Math.min(timeLimit, ENUM_TIME_LIMIT))),
  );
  const tEnum = performance.now();
  let limitedSizesUsed = false;
  let patternsComplete = true;
  let enumRatioUsed: number | null = null;
  type AllPat = { S: number; S_s: number; counts: number[]; waste: number };
  let allPatterns: AllPat[] = [];
  const hardCap =
    opts.hardMaxSizesPerBar != null ? Math.max(1, Math.trunc(opts.hardMaxSizesPerBar)) : null;
  const capPlan: Array<number | null> =
    hardCap !== null ? [hardCap] : mctdCap !== null ? [mctdCap] : [MAX_SIZES_PER_BAR, null];
  for (const cap of capPlan) {
    allPatterns = [];
    patternsComplete = true;
    for (const S of stockLengths) {
      const gen = (ratio: number) =>
        generatePatterns(cutLengths, demands, S, trim, kerf, {
          maxWasteRatio: ratio,
          timeLimitSec: enumBudget,
          maxSizesPerBar: cap,
          ...(minTail > 0 ? { minLastCutMm: minTail } : {}),
        });
      const tGen = performance.now();
      const ratioS = ratioOf(S);
      const first = gen(ratioS);
      let rows = first.rows;
      const complete = first.complete;
      // Ngưỡng cao (vd chế độ "Chấp nhận hao hụt cao hơn" gửi 100 %) làm liệt kê chạm trần 100.000 kiểu theo thứ tự DFS -
      // tập đó thiên về kiểu nhiều đoạn đầu tiên, KHÔNG chứa kiểu ít phế nên IP có thể "vô nghiệm tồn kho" oan (proposal 191:
      // SAT-HOP-10X20 ở 6000 báo không cắt được trong khi ngưỡng 1 % cắt được 41 cây 0 %). Tăng ngưỡng không được làm mất
      // phương án => bổ sung tập ĐẦY ĐỦ ở ngưỡng thấp nhất còn liệt kê hết (thang ENUM_RATIO_LADDER), gộp với tập cắt cụt.
      // Chỉ chạy khi lần liệt kê đầu hụt MÀ không phải do hết giờ; ca ngưỡng thấp/đủ trần không đi qua đây.
      if (!complete && first.rows.length && (performance.now() - tGen) / 1000 < enumBudget * 0.5) {
        for (const r of ENUM_RATIO_LADDER) {
          if (r >= ratioS) continue;
          const low = gen(r);
          if (!low.complete) continue;
          const seen = new Set(low.rows.map((x) => x.counts.join(',')));
          rows = [...low.rows, ...first.rows.filter((x) => !seen.has(x.counts.join(',')))];
          enumRatioUsed = r;
          break;
        }
      }
      patternsComplete = patternsComplete && complete;
      const S_s = scale(S);
      for (const r of rows) allPatterns.push({ S, S_s, counts: r.counts, waste: r.waste });
    }
    if (allPatterns.length) {
      limitedSizesUsed = cap !== null;
      break;
    }
  }
  const enumSeconds = (performance.now() - tEnum) / 1000;
  let rssPeak = rssMb();

  const purchaseLengthsAll = stockLengths.filter((S) => !cappedSet.has(S));
  const canFillLast = !!opts.lastBarFill && purchaseLengthsAll.length === 1;
  if (!allPatterns.length && !(canFillLast && patternsComplete)) {
    if (!patternsComplete) {
      return {
        feasible: false,
        timed_out: true,
        patterns_truncated: true,
        reason:
          `Hết ${timeLimit.toFixed(0)}s mà chưa liệt kê xong các kiểu cắt ` +
          `(${cutLengths.length} cỡ đoạn là rất nặng) — CHƯA kết luận được. ` +
          `Hãy tăng thời gian chạy hoặc tách bớt cỡ đoạn.`,
      };
    }
    // Luật nhát cắt cuối là thủ phạm? (bỏ luật mà có kiểu cắt thì đúng) -> nói rõ để người dùng
    // không đi nới % vô ích.
    if (minTail > 0) {
      const withoutRule = stockLengths.some(
        (S) =>
          generatePatterns(cutLengths, demands, S, trim, kerf, {
            maxWasteRatio,
            timeLimitSec: enumBudget,
            maxSizesPerBar: hardCap,
          }).rows.length > 0,
      );
      if (withoutRule) return { feasible: false, reason: laserTailReason(minTail) };
    }
    return {
      feasible: false,
      reason:
        `Không có cách cắt nào ≤ ${(maxWasteRatio * 100).toFixed(1)}% hao hụt/cây ` +
        `với các chiều dài đã cho` +
        (hardCap !== null && n > hardCap
          ? ` (luật xưởng: tối đa ${hardCap} cỡ mỗi kiểu cắt)`
          : mctdCap !== null && n > mctdCap
            ? ` (MC Tự động: tối đa ${mctdCap} cỡ mỗi kiểu cắt)`
            : '') +
        `. Hãy tăng % hoặc bật Tự dò chiều dài.`,
    };
  }

  // 3) IP 2 tầng
  const kerfS = scale(kerf);
  let needS = 0;
  // Cận dưới số cây tính từ nhu cầu PHẢI cắt: cho thiếu (chỉ test) thì nhu cầu tối thiểu = demand − maxSurplus.
  for (let k = 0; k < n; k++)
    needS +=
      (opts.allowShortage ? Math.max(0, demands[k] - maxSurplus) : demands[k]) *
      (scale(cutLengths[k]) + kerfS);
  const maxUsableS = scale(Math.max(...stockLengths)) - scale(trim);
  const minTotalBars = maxUsableS > 0 ? Math.ceil(needS / maxUsableS) : 0;

  // Mặc định (đo 2026-10-20, changelog 7.7): BẬT nghiệm tham lam làm điểm xuất phát và CHỈ đưa
  // DEFAULT_MAX_IP_PATTERNS pattern ít phế nhất vào IP. Loại 7 cỡ/24.184 pattern, limit 20 s: không cắt
  // -> 1,4-1,6 GB RAM, HiGHS vượt giới hạn 3 lần (58-64 s), kết quả 0,20-0,38 %; cắt 10.000 -> 0,1786 %
  // chưa chứng minh; cắt 5.000 + tham lam -> 0,7 GB, 28 s, TỐI ƯU 0,1667 %. Loại 11 cỡ/41.842 pattern:
  // 10.000 -> 325 cây chưa chứng minh, 5.000 -> 324 cây tối ưu 22 s. 4 ca tham chiếu (3-12.343 pattern)
  // vẫn trùng OR-Tools với 5.000. Biến môi trường SOLVER_TS_WARM_START=0 / SOLVER_TS_MAX_IP_PATTERNS=0
  // tắt (ngữ nghĩa Python: đưa hết tới 100.000 pattern).
  // Nghiệm tham lam không biết giới hạn cây lẻ -> tắt khi có cây lẻ (HiGHS tự tìm nghiệm đầu).
  const warmStart = hasCaps ? false : (opts.warmStart ?? process.env.SOLVER_TS_WARM_START !== '0');
  const maxIpPatterns =
    opts.maxIpPatterns ??
    parseInt(process.env.SOLVER_TS_MAX_IP_PATTERNS ?? String(DEFAULT_MAX_IP_PATTERNS), 10);
  // Giới hạn số pattern đưa vào IP (như tool Excel: 20.000 pattern ít phế nhất) - KHÔNG phải ngữ nghĩa
  // Python (đưa hết tới 100.000). Chỉ bật khi đo thấy cần; giữ pattern ít phế nhất + bảo đảm mỗi cỡ có
  // mặt trong ít nhất 1 pattern (ensure_coverage) để IP không vô nghiệm oan.
  let patternsBeforeCap: number | null = null;
  if (maxIpPatterns > 0 && allPatterns.length > maxIpPatterns) {
    // 30/11/2026 (V14 tủ I64): tập kiểu cắt bị CẮT CỤT (chạm trần liệt kê) thì kiểu ít phế nhất thường là kiểu nhồi đoạn ngắn - giữ
    // 5.000 kiểu đó làm IP vô nghiệm oan dù cả tập có nghiệm. Khi đó xếp theo mức hữu ích từ bài nới lỏng (LP) trên CẢ tập; LP vô
    // nghiệm/lỗi thì về xếp theo phế như cũ. Tập liệt kê đủ giữ nguyên cách cũ (đã đo, changelog 7.7).
    const rc = patternsComplete ? null : lpReducedCosts(highs, allPatterns, demands, maxSurplus);
    const order = allPatterns
      .map((_, i) => i)
      .sort(
        (a, c) => (rc ? rc[a] - rc[c] : 0) || allPatterns[a].waste - allPatterns[c].waste || a - c,
      );
    const keep = new Set<number>(order.slice(0, maxIpPatterns));
    // CS2: kiểu cắt trên cây lẻ thường hao hơn cây chuẩn nên dễ bị lọc hết - giữ lại một phần cho mỗi chiều dài cây lẻ.
    for (const [len] of cappedLengths) {
      let kept = 0;
      for (const i of order) {
        if (allPatterns[i].S !== len) continue;
        keep.add(i);
        if (++kept >= CAPPED_LENGTH_KEEP_PATTERNS) break;
      }
    }
    for (let k = 0; k < n; k++) {
      if ([...keep].some((i) => allPatterns[i].counts[k] > 0)) continue;
      const first = order.find((i) => allPatterns[i].counts[k] > 0);
      if (first !== undefined) keep.add(first);
    }
    patternsBeforeCap = allPatterns.length;
    allPatterns = allPatterns.filter((_, i) => keep.has(i));
  }
  const ipPatterns: IpPattern[] = allPatterns.map((p) => ({ counts: p.counts, waste: p.waste }));
  const lengthCaps = cappedLengths
    .map(([len, max]) => ({
      patterns: allPatterns.flatMap((p, i) => (p.S === len ? [i] : [])),
      max,
    }))
    .filter((g) => g.patterns.length > 0);
  // CS2 cây mua cuối (nghiệp vụ 23/11): phần còn thiếu sau khi xếp cây lẻ được cắt trên 1 cây mua tự do (không theo ngưỡng). Chỉ khi
  // có đúng 1 chiều dài mua. MC Tự động: cây đó cắt tay (tính vào số cây cắt tay tối đa).
  const purchaseLengths = stockLengths.filter((S) => !cappedSet.has(S));
  let tailLength =
    lengthCaps.length > 0 && purchaseLengths.length === 1 ? purchaseLengths[0] : null;
  const tailMaxSizes = hardCap ?? mctdCap ?? (limitedSizesUsed ? MAX_SIZES_PER_BAR : null);
  // Luật laze "nhát cắt cuối" (đoạn dài nhất trên cây + cùi > minTail) cho cây mua cuối: cây cuối cắt tự do không đi qua bộ lọc
  // kiểu cắt, nên chừa sẵn cùi đủ cho trường hợp xấu nhất (đoạn dài nhất trên cây là cỡ ngắn nhất). Thiếu thì cây cuối cắt sát cùi
  // ra kiểu laze không làm được (thử sống 25/11: 150 đoạn 60 mm, cùi 12 mm, ngưỡng 100 mm).
  const tailReserveS =
    minTail > 0 ? Math.max(0, scale(minTail) - scale(Math.min(...cutLengths)) + 1) : 0;
  const solveInput = (tl: number | null, ungated: boolean) => ({
    ...(lengthCaps.length > 0 ? { lengthCaps } : {}),
    ...(tl !== null
      ? {
          tailBar: {
            usableS: scale(tl) - scale(trim) - tailReserveS,
            maxSizes: tailMaxSizes,
            ...(ungated ? { ungated: true } : {}),
            ...(opts.lastBarFill ? { unlimitedSurplus: true } : {}),
          },
        }
      : {}),
    patterns: ipPatterns,
    demands,
    maxSurplus,
    minTotalBars,
    timeLimitSec: timeLimit,
    strategy,
    cutCostS: cutLengths.map((c) => scale(c) + kerfS),
    // 'byN' chỉ áp dụng khi mọi pattern cùng một chiều dài cây. Truyền PHẦN DÙNG ĐƯỢC (cây − tề
    // đầu): hao hụt của pattern
    // giờ chỉ là cùi = usable − đoạn − lưỡi nên đồng nhất thức Σ cùi = usable·N − nhu cầu − dư phải
    // dùng usable (13/11/2026).
    stockS: stockLengths.length === 1 ? scale(stockLengths[0]) - scale(trim) : undefined,
    warmStart,
    bundle,
    allowShortage: opts.allowShortage,
  });
  const skipPlain = !!opts.lastBarOnly && canFillLast && tailLength === null;
  let res =
    allPatterns.length > 0 && !skipPlain
      ? solveTwoStage(highs, solveInput(tailLength, false))
      : null;
  // Câu 9b/11a: cắt thường vô nghiệm (không do hết giờ) -> giải lại với 1 cây mua cuối cắt tự do khúc thừa thành đoạn dư.
  let lastBarFilled = false;
  if (
    canFillLast &&
    tailLength === null &&
    (!res || (!res.y && res.stage1.status !== 'time_limit_no_solution'))
  ) {
    const retry = solveTwoStage(highs, solveInput(purchaseLengthsAll[0], true));
    if (retry.y || !res) {
      res = retry;
      if (retry.y) {
        tailLength = purchaseLengthsAll[0];
        lastBarFilled = true;
      }
    }
  }
  if (!res) throw new Error('unreachable');
  rssPeak = Math.max(rssPeak, rssMb());

  const stats: SolveStats = {
    strategy: res.strategy,
    warm_start: warmStart,
    patterns_before_cap: patternsBeforeCap,
    ...(enumRatioUsed !== null ? { enum_ratio_used: enumRatioUsed } : {}),
    pattern_count: allPatterns.length,
    enum_seconds: enumSeconds,
    stage1_status: res.stage1.status,
    stage1_seconds: res.stage1.seconds,
    stage2_status: res.stage2.status,
    stage2_seconds: res.stage2.seconds,
    stage2_fell_back: res.stage2.fellBack,
    rss_peak_mb: rssPeak,
    stage1_dual_bound: res.stage1.dualBound,
    stage2_dual_bound: res.stage2.dualBound,
    stage1_trace: res.stage1.trace,
    stage2_trace: res.stage2.trace,
    stage1_by_n: res.stage1.byN,
    stage2_by_n: res.stage2.byN,
    ...(res.narrow ? { bundle_narrow: res.narrow } : {}),
    ...(lastBarFilled ? { last_bar_filled: true } : {}),
  };

  if (!res.y) {
    const timedOut = res.stage1.status === 'time_limit_no_solution';
    return {
      feasible: false,
      timed_out: timedOut,
      ...(!patternsComplete ? { patterns_truncated: true } : {}),
      reason: timedOut
        ? `Hết ${timeLimit.toFixed(0)}s mà chưa tìm ra nghiệm — CHƯA kết luận được chiều dài này tốt hay xấu. Hãy tăng thời gian chạy.`
        : `Không có phương án nào thoả ràng buộc tồn kho (tối đa ${maxSurplus} đoạn dư mỗi cỡ)` +
          // Có bó: vô nghiệm có thể do tồn kho (cắt từng cây cũng không ra - đo 2026-10-23: I3 H10-20/V10, J55 FI6 ở
          // 6000) HOẶC do bó (J55 FI4: cần ~6 cây, bó nhỏ nhất 14, cắt tay ≤ 5) - không giải lại để phân biệt (tốn giờ).
          (bundle
            ? ` hoặc ràng buộc bó của MC Tự động (hệ số ${bundle.factors.join('/')}, cắt tay ≤ ${bundle.maxManualBars} cây). Hãy nới chênh lệch cho phép hoặc số lần cắt tay, hoặc dò chiều dài khác.`
            : '.') +
          // Liệt kê kiểu cắt chưa đủ (chạm trần 100.000): "vô nghiệm" chỉ chắc chắn trên tập đã liệt kê.
          (!patternsComplete
            ? ' Lưu ý: chưa liệt kê hết các kiểu cắt ở ngưỡng hao hụt này nên kết luận có thể chưa chắc chắn.'
            : ''),
      stats,
    };
  }

  // 4) Tổng hợp kết quả. Có bó: cột = (pattern, hệ số) -> gom về số cây mỗi pattern + số bó từng hệ số.
  const barsPerPattern = new Array<number>(allPatterns.length).fill(0);
  const bundlesPerPattern: Array<Record<string, number>> | null = res.columns
    ? allPatterns.map(() => ({}))
    : null;
  if (res.columns) {
    res.columns.forEach(({ pattern, factor }, c) => {
      const cnt = res.y![c];
      if (cnt <= 0) return;
      barsPerPattern[pattern] += cnt * factor;
      const key = String(factor);
      bundlesPerPattern![pattern][key] = (bundlesPerPattern![pattern][key] ?? 0) + cnt;
    });
  } else {
    for (let p = 0; p < allPatterns.length; p++) barsPerPattern[p] = res.y[p];
  }
  const plan: PlanRow[] = [];
  const barsByLength = new Map<number, number>();
  const produced = new Array<number>(n).fill(0);
  let totalPurchasedS = 0;
  let totalLeftoverS = 0;
  for (let p = 0; p < allPatterns.length; p++) {
    const cnt = barsPerPattern[p];
    if (cnt <= 0) continue;
    const { S, S_s, counts, waste } = allPatterns[p];
    barsByLength.set(S, (barsByLength.get(S) ?? 0) + cnt);
    totalPurchasedS += S_s * cnt;
    totalLeftoverS += waste * cnt;
    for (let k = 0; k < n; k++) produced[k] += counts[k] * cnt;
    plan.push({
      stock_length: S,
      counts,
      bars: cnt,
      waste_per_bar: waste / SCALING_FACTOR,
      ...(bundlesPerPattern ? { bundles: bundlesPerPattern[p] } : {}),
    });
  }
  let tailManualBars = 0;
  if (res.tail && tailLength !== null && opts.lastBarFill) {
    // Nghiệp vụ 26/11 câu 5 + 8: cây mua cuối ưu tiên đoạn dài, ít đoạn; đoạn ngắn chỉ khi cần để đạt ngưỡng.
    const prodAll = cutLengths.map((_, k) => {
      let prod = res.tail!.counts[k];
      for (let p = 0; p < allPatterns.length; p++)
        prod += allPatterns[p].counts[k] * barsPerPattern[p];
      return prod;
    });
    const repacked = repackTailSurplus({
      tailCounts: res.tail.counts,
      surplusCounts: prodAll.map((pr, k) => Math.max(0, pr - demands[k])),
      costS: cutLengths.map((c) => scale(c) + kerfS),
      lenS: cutLengths.map(scale),
      usableS: scale(tailLength) - scale(trim),
      allowedS: Math.max(0, Math.floor(scale(tailLength) * maxWasteRatio + 1e-6)),
      minTailS: minTail > 0 ? scale(minTail) : 0,
      maxSizes: tailMaxSizes,
    });
    if (repacked) res.tail = { counts: repacked };
  } else if (res.tail && tailLength !== null && tailReserveS > 0) {
    // Review IT 26/11 mục 1.4: chừa cùi tailReserveS là cho trường hợp xấu nhất (đoạn dài nhất trên cây là cỡ ngắn nhất). Cây cuối
    // đã có đoạn dài thì luật laze chỉ cần (đoạn dài nhất + cùi) > minTail - lấp thêm đoạn vào phần chừa thừa cho cùi nhỏ nhất.
    const add = fillTailReserve(
      res.tail.counts,
      cutLengths.map((c) => scale(c) + kerfS),
      cutLengths.map(scale),
      scale(tailLength) - scale(trim),
      scale(minTail),
      res.tail.counts.map((c, k) => {
        if (tailMaxSizes !== null && c === 0) return 0;
        if (opts.lastBarFill) return Infinity;
        let prod = c;
        for (let p = 0; p < allPatterns.length; p++)
          prod += allPatterns[p].counts[k] * barsPerPattern[p];
        return Math.max(0, demands[k] + maxSurplus - prod);
      }),
    );
    res.tail = { counts: res.tail.counts.map((c, k) => c + add[k]) };
  }
  if (res.tail && tailLength !== null) {
    const S_s = scale(tailLength);
    let usedS = 0;
    for (let k = 0; k < n; k++) usedS += res.tail.counts[k] * (scale(cutLengths[k]) + kerfS);
    const waste = S_s - scale(trim) - usedS;
    barsByLength.set(tailLength, (barsByLength.get(tailLength) ?? 0) + 1);
    totalPurchasedS += S_s;
    totalLeftoverS += waste;
    for (let k = 0; k < n; k++) produced[k] += res.tail.counts[k];
    // Trùng kiểu cắt đã có (cùng chiều dài + cùng số đoạn) thì cộng vào dòng đó - không ra 2 dòng giống nhau.
    const key = res.tail.counts.join(',');
    const same = plan.find((p) => p.stock_length === tailLength && p.counts.join(',') === key);
    if (same) {
      same.bars += 1;
      if (same.bundles) same.bundles['1'] = (same.bundles['1'] ?? 0) + 1;
    } else
      plan.push({
        stock_length: tailLength,
        counts: res.tail.counts,
        bars: 1,
        waste_per_bar: waste / SCALING_FACTOR,
        ...(bundlesPerPattern ? { bundles: { '1': 1 } } : {}),
      });
    if (bundlesPerPattern) tailManualBars = 1;
  }
  let bundleSummary: BundleSummary | undefined;
  if (bundle && bundlesPerPattern) {
    let totalBundles = 0;
    let manualBars = 0;
    for (const b of bundlesPerPattern)
      for (const [f, cnt] of Object.entries(b)) {
        if (f === '1') manualBars += cnt;
        else totalBundles += cnt;
      }
    bundleSummary = {
      factors: [...new Set(bundle.factors.map((f) => Math.trunc(f)).filter((f) => f > 1))].sort(
        (a, b) => b - a,
      ),
      total_bundles: totalBundles,
      manual_bars: manualBars + tailManualBars,
      total_cuts: totalBundles + manualBars + tailManualBars,
      max_sizes_per_pattern: hardCap ?? mctdCap ?? MCTD_MAX_SIZES_PER_PATTERN,
    };
  }
  let totalUsedS = 0;
  for (let k = 0; k < n; k++) totalUsedS += demands[k] * scale(cutLengths[k]);
  let totalSurplus = 0;
  for (let k = 0; k < n; k++) totalSurplus += produced[k] - demands[k];
  plan.sort((a, b) => a.stock_length - b.stock_length || b.bars - a.bars);

  const bbl: Record<string, number> = {};
  for (const L of [...barsByLength.keys()].sort((a, b) => a - b))
    bbl[String(L)] = barsByLength.get(L)!;
  let totalBars = 0;
  for (const v of barsByLength.values()) totalBars += v;

  return {
    feasible: true,
    cut_lengths: cutLengths,
    demands,
    produced,
    bars_by_length: bbl,
    total_bars: totalBars,
    total_purchased_mm: totalPurchasedS / SCALING_FACTOR,
    total_used_mm: totalUsedS / SCALING_FACTOR,
    total_waste_mm: totalLeftoverS / SCALING_FACTOR,
    total_surplus_pieces: totalSurplus,
    waste_pct: totalPurchasedS ? (totalLeftoverS / totalPurchasedS) * 100 : 0,
    plan,
    patterns_truncated: !patternsComplete,
    limited_sizes_per_bar: limitedSizesUsed ? (hardCap ?? mctdCap ?? MAX_SIZES_PER_BAR) : null,
    machine,
    ...(bundleSummary ? { bundle_summary: bundleSummary } : {}),
    stats,
  };
}
