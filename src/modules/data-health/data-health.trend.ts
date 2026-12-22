import { vnDayKey, vnDayStart } from '../../common/utils/floor-stats.util';

const DAY_MS = 24 * 3_600_000;

/**
 * 7 mốc xu hướng của sơ đồ luồng (22/12/2026). Giờ VN không có giờ mùa hè nên cộng / trừ đúng 24 giờ là đúng ngày.
 *  - days[i]: ngày VN 'YYYY-MM-DD', i = 0..6, ngày cuối là hôm nay.
 *  - ends[i]: i = 0..5 là CUỐI ngày days[i] (= 00:00 VN của ngày sau), ends[6] = now.
 */
export function dataHealthTrendDays(now: Date): { days: string[]; ends: Date[] } {
  const todayStart = vnDayStart(vnDayKey(now))!.getTime();
  const days: string[] = [];
  const ends: Date[] = [];
  for (let i = 0; i < 7; i++) {
    const back = 6 - i;
    days.push(vnDayKey(new Date(todayStart - back * DAY_MS)));
    ends.push(i === 6 ? new Date(now.getTime()) : new Date(todayStart - (back - 1) * DAY_MS));
  }
  return { days, ends };
}

/** Lượt kiểm tối thiểu để biết ngày nào "có số" (22/12/2026, góp ý B: để trống ngày chưa có số). */
export interface DataHealthTrendRun {
  startedAt: Date;
  summary: unknown;
}

/** Summary của một lượt kiểm có ít nhất 1 mã của bước với giá trị >= 0 (-1 = phép kiểm lỗi, thiếu mã = phép kiểm thêm sau). */
export function summaryHasNumber(summary: unknown, codes: readonly string[]): boolean {
  if (!summary || typeof summary !== 'object') return false;
  const s = summary as Record<string, unknown>;
  return codes.some((c) => typeof s[c] === 'number' && s[c] >= 0);
}

/**
 * Gắn "chưa có số" (null) vào xu hướng. Ngày i = 0..5 có số khi có ít nhất 1 lượt kiểm ĐÃ XONG bắt đầu trong ngày VN `days[i]`
 * mà summary có số của bước (xem `summaryHasNumber`); mốc cuối (hôm nay) có số khi lượt đã xong gần nhất (`lastSummary`, null =
 * chưa có lượt nào) có số của bước. `runs` chỉ gồm lượt đã xong. Bước không có phép kiểm (không có trong `trends`) giữ nguyên.
 */
export function applyTrendGaps(
  trends: Record<string, number[]>,
  runs: DataHealthTrendRun[],
  days: string[],
  codesByArea: Record<string, string[]>,
  lastSummary: unknown,
): Record<string, (number | null)[]> {
  const dayIndex = new Map(days.map((d, i) => [d, i]));
  const out: Record<string, (number | null)[]> = {};
  for (const [area, values] of Object.entries(trends)) {
    const codes = codesByArea[area] ?? [];
    const has: boolean[] = values.map(() => false);
    for (const r of runs) {
      const i = dayIndex.get(vnDayKey(r.startedAt));
      if (i !== undefined && i < values.length - 1 && summaryHasNumber(r.summary, codes)) {
        has[i] = true;
      }
    }
    has[values.length - 1] = lastSummary != null && summaryHasNumber(lastSummary, codes);
    out[area] = values.map((v, i) => (has[i] ? v : null));
  }
  return out;
}

export interface DataHealthTrendFinding {
  checkCode: string;
  firstSeenAt: Date;
  resolvedAt: Date | null;
}

/**
 * Số dòng ĐANG MỞ của từng bước tại mỗi mốc `ends`: dòng mở tại T khi firstSeenAt <= T và (resolvedAt null hoặc > T).
 * `codeToArea`: mã phép kiểm -> mã bước. Bước có phép kiểm luôn có đủ `ends.length` số; mã lạ bị bỏ qua; bước không có
 * phép kiểm không xuất hiện trong kết quả.
 */
export function computeAreaTrends(
  findings: DataHealthTrendFinding[],
  codeToArea: Record<string, string>,
  ends: Date[],
): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const area of new Set(Object.values(codeToArea))) out[area] = ends.map(() => 0);
  const endMs = ends.map((d) => d.getTime());
  for (const f of findings) {
    const area = codeToArea[f.checkCode];
    if (!area) continue;
    const first = f.firstSeenAt.getTime();
    const resolved = f.resolvedAt ? f.resolvedAt.getTime() : null;
    for (let i = 0; i < endMs.length; i++) {
      if (first <= endMs[i] && (resolved === null || resolved > endMs[i])) out[area][i]++;
    }
  }
  return out;
}
