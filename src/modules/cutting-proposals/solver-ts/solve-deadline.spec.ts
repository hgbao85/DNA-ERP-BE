import {
  capToDeadline,
  deadlineLeftSec,
  deadlinePassed,
  withSolveDeadline,
} from './solve-deadline';

describe('solve-deadline (hạn chót chung của 1 loại sắt, 01/12/2026)', () => {
  let now = 1_000_000;
  beforeEach(() => {
    now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => jest.restoreAllMocks());

  it('không có hạn: còn vô hạn, không co, không quá hạn', () => {
    expect(deadlineLeftSec()).toBe(Infinity);
    expect(capToDeadline(30)).toBe(30);
    expect(deadlinePassed()).toBe(false);
  });

  it('co thời gian theo phần còn lại và báo đã chạm hạn', () => {
    const r = withSolveDeadline(now + 10_000, () => {
      expect(capToDeadline(5)).toBe(5);
      now += 7_000;
      expect(capToDeadline(5)).toBe(3);
      now += 5_000;
      expect(deadlinePassed()).toBe(true);
      return 'x';
    });
    expect(r).toEqual({ value: 'x', exceeded: true });
    // Ra khỏi khối: trả lại "không hạn".
    expect(deadlineLeftSec()).toBe(Infinity);
  });

  it('lồng nhau: hạn trong không muộn hơn hạn ngoài; xong trả lại hạn ngoài', () => {
    withSolveDeadline(now + 10_000, () => {
      const inner = withSolveDeadline(now + 60_000, () => deadlineLeftSec());
      expect(inner.value).toBe(10);
      expect(inner.exceeded).toBe(false);
      expect(deadlineLeftSec()).toBe(10);
    });
  });

  it('không chạm hạn thì exceeded = false', () => {
    expect(withSolveDeadline(now + 10_000, () => capToDeadline(3)).exceeded).toBe(false);
  });
});
