import type {
  KcsPhoiDayRow,
  KcsPhoiReviewInput,
  KcsPhoiStatsInput,
  KcsPhoiStatsResult,
  KcsPhoiTotals,
} from './kcs-phoi-stats.types';

export const NO_REASON_LABEL = 'Không ghi lý do';
export const SHORT_REASON_LABEL = 'Thiếu số đoạn';
const SHORT_REASON_KEY = '__short__';
const TOP_REASONS = 5;

const round1 = (n: number) => Math.round(n * 10) / 10;
const pct = (part: number, whole: number) => (whole > 0 ? round1((part / whole) * 100) : null);

interface Acc {
  checked: number;
  failed: number;
  short: number;
  reviews: number;
}

const newAcc = (): Acc => ({ checked: 0, failed: 0, short: 0, reviews: 0 });

const toRow = (a: Acc): KcsPhoiTotals => ({
  checked: a.checked,
  failed: a.failed,
  short: a.short,
  defect: a.failed + a.short,
  failPct: pct(a.failed + a.short, a.checked),
  reviews: a.reviews,
});

/**
 * Số của MỘT lần chấm: theo từng cỡ đoạn, đã chấm = số đã báo của cỡ đó (không thấp hơn lỗi + thiếu đã ghi);
 * cỡ không có lần báo nào thì đã chấm = lỗi + thiếu.
 */
export function reviewCounts(review: KcsPhoiReviewInput): {
  checked: number;
  failed: number;
  short: number;
} {
  const reportedBySize = new Map<string, number>();
  for (const r of review.reported) {
    if (!(r.qty > 0)) continue;
    reportedBySize.set(r.segmentSpecId, (reportedBySize.get(r.segmentSpecId) ?? 0) + r.qty);
  }
  const segBySize = new Map(review.segments.map((s) => [s.segmentSpecId, s]));
  let checked = 0;
  let failed = 0;
  let short = 0;
  for (const size of new Set([...reportedBySize.keys(), ...segBySize.keys()])) {
    const f = segBySize.get(size)?.failedQty ?? 0;
    const s = segBySize.get(size)?.shortQty ?? 0;
    checked += Math.max(reportedBySize.get(size) ?? 0, f + s);
    failed += f;
    short += s;
  }
  return { checked, failed, short };
}

/** Hàm thuần: gom lỗi KCS Phôi cả xưởng theo ngày + lý do hay gặp. Không đụng DB. */
export function computeKcsPhoiStats(input: KcsPhoiStatsInput): KcsPhoiStatsResult {
  const byDay = new Map<string, Acc>(input.dayKeys.map((d) => [d, newAcc()]));
  const total = newAcc();
  const reasons = new Map<string, { reasonId: string | null; label: string; qty: number }>();

  for (const review of input.reviews) {
    const acc = byDay.get(review.day);
    if (!acc) continue;
    const c = reviewCounts(review);
    for (const a of [acc, total]) {
      a.checked += c.checked;
      a.failed += c.failed;
      a.short += c.short;
      a.reviews += 1;
    }
    if (c.failed > 0) {
      const rk = review.reasonId ?? '';
      const label =
        review.reasonId != null ? (review.reasonLabel ?? NO_REASON_LABEL) : NO_REASON_LABEL;
      const r = reasons.get(rk) ?? { reasonId: review.reasonId, label, qty: 0 };
      r.qty += c.failed;
      reasons.set(rk, r);
    }
    if (c.short > 0) {
      // Đoạn thiếu cũng là lỗi: mục riêng, khóa riêng để không lẫn với "không ghi lý do".
      const r = reasons.get(SHORT_REASON_KEY) ?? {
        reasonId: null,
        label: SHORT_REASON_LABEL,
        qty: 0,
      };
      r.qty += c.short;
      reasons.set(SHORT_REASON_KEY, r);
    }
  }

  const days: KcsPhoiDayRow[] = input.dayKeys.map((date) => ({
    date,
    ...toRow(byDay.get(date) ?? newAcc()),
  }));
  const totals = toRow(total);
  const topReasons = [...reasons.values()]
    .sort((x, y) => y.qty - x.qty || x.label.localeCompare(y.label, 'vi'))
    .slice(0, TOP_REASONS)
    .map((r) => ({ ...r, pctOfDefect: pct(r.qty, totals.defect) }));

  return { days, totals, topReasons };
}
