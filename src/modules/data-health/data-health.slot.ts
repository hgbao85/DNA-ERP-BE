import { vnDayKey, vnDayStart } from '../../common/utils/floor-stats.util';

const SLOT_MS = 12 * 3_600_000;

/**
 * Mốc đầu lượt kiểm hiện tại (22/12/2026, tách từ DailyJobsService.runDataHealthIfDue): 00:00 giờ VN của ngày `now`, cộng 12 giờ
 * khi đã từ 12:00 giờ VN (biên 12:00:00.000 tính vào lượt 12h).
 */
export function dataHealthSlotStart(now: Date): Date {
  const dayStart = vnDayStart(vnDayKey(now))!;
  return now.getTime() >= dayStart.getTime() + SLOT_MS
    ? new Date(dayStart.getTime() + SLOT_MS)
    : dayStart;
}

/** Lần kiểm đã cũ = đã lỡ trọn một lượt 0h / 12h giờ VN: chạy trước (mốc lượt hiện tại - 12 giờ). */
export function isDataHealthRunStale(startedAt: Date, now: Date): boolean {
  return startedAt.getTime() < dataHealthSlotStart(now).getTime() - SLOT_MS;
}
