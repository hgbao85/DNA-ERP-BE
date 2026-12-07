import { vnDayStart } from '../../common/utils/floor-stats.util';
import { ranksBefore } from '../stock/sku-priority.util';
import type {
  MaterialsShortageLenh,
  MaterialsShortageTimelinePoint,
} from './materials-shortage.types';

/** Số lượng 4 số lẻ (cột Decimal(14,4)) - tránh 0.30000000004 làm dòng đã đủ vẫn bị coi là thiếu. */
export const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

/** Nhu cầu của 1 lệnh (PI) với 1 khoá vật tư. */
export interface ShortageDemand {
  piId: string;
  lenhCode: string;
  /** Ngày cần (YYYY-MM-DD); null = không SKU nào có ngày - không đưa vào dòng thời gian. */
  needDay: string | null;
  /** Tổng nhu cầu = giữ chỗ còn lại + phần mua còn thiếu. */
  qty: number;
  /** Phần mua còn thiếu của dòng đã đặt - coi như về đúng ngày cần. */
  orderedQty: number;
  /** Id dòng SKU sớm nhất của lệnh - chỉ để xếp khi bằng ngày (như `ranksBefore`). */
  rankItemId: bigint;
}

/** Hàng đã đặt về độc lập với nhu cầu (dòng mua tồn chung - không thuộc nhu cầu của lệnh chứa nó, R4). */
export interface ShortageSupply {
  /** Hạn nhập kho (YYYY-MM-DD). */
  day: string;
  qty: number;
}

export interface ShortageResult {
  demandInHorizon: number;
  firstShortDay: string | null;
  shortQty: number;
  /** Đã đặt, tới hạn nhập kho (ngày cần thô ≤ hôm nay) mà chưa nhập - không tính là sẽ về. */
  overdueOrdered: number;
  timeline: MaterialsShortageTimelinePoint[];
  lenhs: MaterialsShortageLenh[];
}

/** Ngày quá hạn gộp vào hôm nay (so chuỗi YYYY-MM-DD đúng thứ tự thời gian). */
export function clampToToday(day: string, today: string): string {
  return day < today ? today : day;
}

/** Ngày cần tăng dần; bằng ngày thì theo `ranksBefore` (dòng vào lệnh trước), rồi mã lệnh. */
function compareDemand(
  a: ShortageDemand & { day: string },
  b: ShortageDemand & { day: string },
): number {
  if (a.day !== b.day) return a.day.localeCompare(b.day);
  const ra = { deadline: vnDayStart(a.day), itemId: a.rankItemId };
  const rb = { deadline: vnDayStart(b.day), itemId: b.rankItemId };
  if (ranksBefore(ra, rb)) return -1;
  if (ranksBefore(rb, ra)) return 1;
  return a.lenhCode.localeCompare(b.lenhCode);
}

/**
 * Tính luỹ kế cung - cầu theo ngày cho 1 khoá vật tư và gán phần thiếu cho từng lệnh. Hàm thuần.
 *  - Chỉ nhu cầu có ngày và (sau khi gộp quá hạn vào hôm nay) ≤ `horizonEnd`.
 *  - Cung = `onHand` (có ngay từ đầu) + hàng đã đặt về đúng ngày cần của chính dòng đó, NHƯNG phần đã đặt mà ngày cần thô
 *    ≤ hôm nay (tới hạn nhập kho, chưa nhập) không tính là sẽ về: cộng vào `overdueOrdered`.
 *  - Gán thiếu: lệnh xếp theo ngày cần tăng dần (bằng ngày theo `ranksBefore`, rồi mã lệnh); lệnh được phần cung còn lại
 *    sau khi các lệnh đứng trước đã lấy, phần không đủ là thiếu của lệnh đó.
 */
export function computeShortage(input: {
  today: string;
  horizonEnd: string;
  onHand: number;
  demands: readonly ShortageDemand[];
  /** Hàng đặt về không gắn nhu cầu (dòng mua tồn chung); cùng luật hạn nhập kho như `orderedQty`. */
  supplies?: readonly ShortageSupply[];
}): ShortageResult {
  const { today, horizonEnd, onHand } = input;
  const inHorizon = input.demands
    .filter((d) => d.needDay !== null && d.qty > 0)
    .map((d) => ({ ...d, day: clampToToday(d.needDay!, today) }))
    .filter((d) => d.day <= horizonEnd)
    .sort(compareDemand);

  const demandByDay = new Map<string, number>();
  const supplyByDay = new Map<string, number>();
  let overdueOrdered = 0;
  for (const d of inHorizon) {
    demandByDay.set(d.day, (demandByDay.get(d.day) ?? 0) + d.qty);
    if (d.orderedQty <= 0) continue;
    // Hạn nhập kho = ngày cần thô; tới hạn hôm nay hoặc đã quá mà chưa nhập thì không tính là sẽ về.
    if (d.needDay! <= today) overdueOrdered += d.orderedQty;
    else supplyByDay.set(d.day, (supplyByDay.get(d.day) ?? 0) + d.orderedQty);
  }

  for (const sp of input.supplies ?? []) {
    if (sp.qty <= 0) continue;
    if (sp.day <= today) overdueOrdered += sp.qty;
    else if (sp.day <= horizonEnd) supplyByDay.set(sp.day, (supplyByDay.get(sp.day) ?? 0) + sp.qty);
  }

  const days = [...new Set([...demandByDay.keys(), ...supplyByDay.keys()])].sort();
  const timeline: MaterialsShortageTimelinePoint[] = [];
  let cumSupply = onHand;
  let cumDemand = 0;
  let firstShortDay: string | null = null;
  let shortQty = 0;
  const cumSupplyAt = new Map<string, number>();
  for (const day of days) {
    const demand = demandByDay.get(day) ?? 0;
    const supply = supplyByDay.get(day) ?? 0;
    cumSupply += supply;
    cumDemand += demand;
    cumSupplyAt.set(day, cumSupply);
    const balance = round4(cumSupply - cumDemand);
    timeline.push({ day, demand: round4(demand), supply: round4(supply), balance });
    if (balance < 0) {
      if (firstShortDay === null) firstShortDay = day;
      shortQty = Math.max(shortQty, round4(-balance));
    }
  }

  const lenhs: MaterialsShortageLenh[] = [];
  let before = 0;
  for (const d of inHorizon) {
    const available = Math.max(0, (cumSupplyAt.get(d.day) ?? onHand) - before);
    lenhs.push({
      lenhCode: d.lenhCode,
      piId: d.piId,
      needDay: d.day,
      needQty: round4(d.qty),
      shortQty: round4(Math.max(0, d.qty - available)),
    });
    before += d.qty;
  }

  return {
    demandInHorizon: round4(inHorizon.reduce((s, d) => s + d.qty, 0)),
    firstShortDay,
    shortQty,
    overdueOrdered: round4(overdueOrdered),
    timeline,
    lenhs,
  };
}
