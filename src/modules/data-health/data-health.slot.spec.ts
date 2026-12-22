import { dataHealthSlotStart, isDataHealthRunStale } from './data-health.slot';

/**
 * Mốc tuyệt đối (UTC). Giờ VN = UTC+7 nên 00:00 VN ngày D = 17:00 UTC ngày D-1; 12:00 VN ngày D = 05:00 UTC ngày D.
 * Không dùng giờ cục bộ của máy -> test chạy đúng với cả TZ=UTC lẫn TZ=Asia/Ho_Chi_Minh.
 */
const utc = (s: string): Date => new Date(s);

describe('dataHealthSlotStart (AC9 - mốc lượt 0h / 12h giờ VN)', () => {
  it('trước 12:00 VN -> mốc là 00:00 VN của ngày đó', () => {
    // 00:00:00.000 VN 20/12 = 17:00 UTC 19/12
    expect(dataHealthSlotStart(utc('2026-12-19T17:00:00.000Z'))).toEqual(
      utc('2026-12-19T17:00:00.000Z'),
    );
    // 03:00 VN 20/12
    expect(dataHealthSlotStart(utc('2026-12-19T20:00:00.000Z'))).toEqual(
      utc('2026-12-19T17:00:00.000Z'),
    );
    // 11:59:59.999 VN 20/12
    expect(dataHealthSlotStart(utc('2026-12-20T04:59:59.999Z'))).toEqual(
      utc('2026-12-19T17:00:00.000Z'),
    );
  });

  it('từ 12:00:00.000 VN (biên tính vào lượt 12h) -> mốc là 12:00 VN của ngày đó', () => {
    expect(dataHealthSlotStart(utc('2026-12-20T05:00:00.000Z'))).toEqual(
      utc('2026-12-20T05:00:00.000Z'),
    );
    // 23:59:59.999 VN 20/12
    expect(dataHealthSlotStart(utc('2026-12-20T16:59:59.999Z'))).toEqual(
      utc('2026-12-20T05:00:00.000Z'),
    );
  });

  it('00:00 VN ngày hôm sau -> sang lượt 0h của ngày mới', () => {
    expect(dataHealthSlotStart(utc('2026-12-20T17:00:00.000Z'))).toEqual(
      utc('2026-12-20T17:00:00.000Z'),
    );
  });

  it('không đổi đối tượng đầu vào', () => {
    const now = utc('2026-12-20T08:00:00.000Z');
    const before = now.getTime();
    dataHealthSlotStart(now);
    expect(now.getTime()).toBe(before);
  });
});

describe('isDataHealthRunStale (AC9 - lỡ trọn một lượt thì cũ)', () => {
  // Lần chạy 00:05 VN 20/12 = 17:05 UTC 19/12.
  const startedAt = utc('2026-12-19T17:05:00.000Z');

  it('now 11:59 VN cùng ngày -> không cũ', () => {
    expect(isDataHealthRunStale(startedAt, utc('2026-12-20T04:59:00.000Z'))).toBe(false);
  });

  it('now 12:00 VN -> không cũ (lỡ chưa trọn lượt)', () => {
    expect(isDataHealthRunStale(startedAt, utc('2026-12-20T05:00:00.000Z'))).toBe(false);
  });

  it('now 23:59 VN -> không cũ', () => {
    expect(isDataHealthRunStale(startedAt, utc('2026-12-20T16:59:00.000Z'))).toBe(false);
  });

  it('now 00:00 VN hôm sau -> cũ (đã lỡ trọn lượt 12h)', () => {
    expect(isDataHealthRunStale(startedAt, utc('2026-12-20T17:00:00.000Z'))).toBe(true);
  });

  it('biên: chạy đúng mốc (slotStart - 12 giờ) -> không cũ; sớm hơn 1 ms -> cũ', () => {
    const now = utc('2026-12-20T17:00:00.000Z'); // slotStart = chính nó, ngưỡng = 05:00 UTC 20/12
    expect(isDataHealthRunStale(utc('2026-12-20T05:00:00.000Z'), now)).toBe(false);
    expect(isDataHealthRunStale(utc('2026-12-20T04:59:59.999Z'), now)).toBe(true);
  });

  it('lần chạy nằm sau now (lệch đồng hồ) -> không cũ', () => {
    expect(
      isDataHealthRunStale(utc('2026-12-21T00:00:00.000Z'), utc('2026-12-20T05:00:00.000Z')),
    ).toBe(false);
  });
});
