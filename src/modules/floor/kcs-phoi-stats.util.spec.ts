import { computeKcsPhoiStats } from './kcs-phoi-stats.util';
import type { KcsPhoiReviewInput } from './kcs-phoi-stats.types';

const review = (over: Partial<KcsPhoiReviewInput>): KcsPhoiReviewInput => ({
  day: '2026-11-14',
  reasonId: null,
  reasonLabel: null,
  segments: [],
  reported: [],
  ...over,
});
const DAYS = ['2026-11-14', '2026-11-13', '2026-11-12'];
const run = (reviews: KcsPhoiReviewInput[], dayKeys = DAYS) =>
  computeKcsPhoiStats({ dayKeys, reviews });

describe('computeKcsPhoiStats', () => {
  it('không có lần chấm: đủ mọi ngày, số 0, failPct null, không có lý do', () => {
    const r = run([]);
    expect(r.days.map((d) => d.date)).toEqual(DAYS);
    expect(r.days[0]).toEqual({
      date: '2026-11-14',
      checked: 0,
      failed: 0,
      short: 0,
      defect: 0,
      failPct: null,
      reviews: 0,
    });
    expect(r.totals.failPct).toBeNull();
    expect(r.topReasons).toEqual([]);
  });

  it('defect = hỏng + thiếu, failPct 1 số lẻ, gom theo ngày', () => {
    const r = run([
      review({
        reasonId: '9',
        reasonLabel: 'Cắt lệch',
        segments: [{ segmentSpecId: 'a', failedQty: 3, shortQty: 2 }],
        reported: [{ segmentSpecId: 'a', qty: 40 }],
      }),
      review({
        day: '2026-11-13',
        segments: [{ segmentSpecId: 'a', failedQty: 1, shortQty: 0 }],
        reported: [{ segmentSpecId: 'a', qty: 30 }],
      }),
    ]);
    expect(r.days[0]).toMatchObject({ checked: 40, failed: 3, short: 2, defect: 5, failPct: 12.5 });
    expect(r.days[0].reviews).toBe(1);
    expect(r.days[1]).toMatchObject({ checked: 30, defect: 1, failPct: 3.3 });
    expect(r.days[2].checked).toBe(0);
    expect(r.totals).toEqual({
      checked: 70,
      failed: 4,
      short: 2,
      defect: 6,
      failPct: 8.6,
      reviews: 2,
    });
  });

  it('cỡ không có lần báo: đã chấm = lỗi + thiếu; lần báo nhiều dòng cùng cỡ được cộng', () => {
    const r = run([
      review({
        segments: [
          { segmentSpecId: 'a', failedQty: 2, shortQty: 1 },
          { segmentSpecId: 'b', failedQty: 0, shortQty: 0 },
        ],
        reported: [
          { segmentSpecId: 'b', qty: 10 },
          { segmentSpecId: 'b', qty: 5 },
        ],
      }),
    ]);
    expect(r.totals).toMatchObject({ checked: 18, failed: 2, short: 1 });
  });

  it('lý do: gom theo lý do, thiếu là mục riêng, không ghi lý do, tối đa 5, % trên tổng lỗi', () => {
    const mk = (id: string | null, label: string | null, failed: number, short = 0) =>
      review({
        reasonId: id,
        reasonLabel: label,
        segments: [{ segmentSpecId: `s${id ?? 'x'}`, failedQty: failed, shortQty: short }],
        reported: [{ segmentSpecId: `s${id ?? 'x'}`, qty: 100 }],
      });
    const r = run([
      mk('1', 'Cắt lệch', 6, 4),
      mk('1', 'Cắt lệch', 4),
      mk(null, null, 3),
      mk('2', 'Ba via', 2),
      mk('3', 'Cong', 1),
      mk('4', 'Gỉ', 1),
      mk('5', 'Vết xước', 1),
    ]);
    expect(r.topReasons).toHaveLength(5);
    expect(r.topReasons[0]).toEqual({
      reasonId: '1',
      label: 'Cắt lệch',
      qty: 10,
      pctOfDefect: 45.5,
    });
    expect(r.topReasons[1]).toMatchObject({ label: 'Thiếu số đoạn', qty: 4 });
    expect(r.topReasons[2]).toMatchObject({ label: 'Không ghi lý do', qty: 3 });
    expect(r.totals.defect).toBe(r.totals.failed + r.totals.short);
  });

  it('lần chấm ngoài khoảng ngày bị bỏ qua', () => {
    const r = run([
      review({ day: '2026-10-01', segments: [{ segmentSpecId: 'a', failedQty: 5, shortQty: 0 }] }),
    ]);
    expect(r.totals.reviews).toBe(0);
  });
});
