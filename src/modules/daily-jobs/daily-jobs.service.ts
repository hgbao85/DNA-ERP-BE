import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { displayQty, isWholeQty, roundUpQty } from '../../common/utils/countable-unit.util';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { VN_OFFSET_MS, vnDayKey } from '../../common/utils/floor-stats.util';
import { addDays } from '../../common/utils/timeline-suggest.util';
import { dataHealthSlotStart } from '../data-health/data-health.slot';
import { DataHealthService } from '../data-health/data-health.service';
import {
  MilestoneBoard,
  MilestoneBoardService,
  MilestoneCell,
  MilestoneRow,
} from '../milestone-board/milestone-board.service';
import { MilestoneKey, daysBetween } from '../milestone-board/milestone-board.rules';
import {
  DeliveryAtRiskNotificationParams,
  MaterialsDeadlineAlertNotificationParams,
  MaterialsDigestNotificationParams,
  MaterialsShortageDigestNotificationParams,
  PhoiWaitingDigestNotificationParams,
  ProductionDigestNotificationParams,
} from '../notifications/notification-types';
import { BUSINESS_ROLES } from '../../common/constants/roles.constant';
import { PieceSyncBoardService } from '../piece-sync-board/piece-sync-board.service';
import type { PieceSyncRow } from '../piece-sync-board/piece-sync-board.types';
import { NotificationsService } from '../notifications/notifications.service';
// Phần A – Đợt 3: cảnh báo sản lượng ngày gộp vào tin sáng.
import { DailyOutputService } from '../production-capacity/daily-output.service';
import type { DailyOutputAlert } from '../production-capacity/production-capacity.types';
// Phần A – Đợt 4 (YC6): tin sáng vật tư + cảnh báo tới hạn chót lấy từ màn "Vật tư cần về"
import { MaterialsDueService, isDueNow } from '../materials-due/materials-due.service';
import type { MaterialsDueRow } from '../materials-due/materials-due.types';
// Phần A – Đợt 10a
import { BookingAlertsService } from '../bookings/booking-alerts.service';
// Tin sáng vật tư sắp thiếu (03/12)
import { DEFAULT_HORIZON_DAYS } from '../materials-shortage/dto/materials-shortage-query.dto';
import { MaterialsShortageService } from '../materials-shortage/materials-shortage.service';
import type { MaterialsShortageResponse } from '../materials-shortage/materials-shortage.types';

const CHECK_INTERVAL_MS = 10 * 60_000;
/** Lần kiểm đầu sau khi máy chủ lên - chờ app ổn định, không chen vào lúc deploy/khởi động. */
const FIRST_DELAY_MS = 60_000;
/** Tin sáng gửi từ giờ này (giờ VN) trở đi, 1 lần/ngày. */
export const DIGEST_HOUR_VN = 7;
/** Số dòng tiêu biểu ghi trong 1 tin. */
const MAX_LINES = 5;

const DIGEST_ENTITY = 'MORNING_DIGEST';
const LOCK_KEY = 'daily-jobs';
/** Đủ cho 1 lần kiểm cả "Kiểm tra dữ liệu" (transaction riêng tối đa 60 s) + bảng mốc + gửi tin. */
const LOCK_TIMEOUT_MS = 10 * 60_000;
const DELIVERY_ENTITY = 'PRODUCTION_INVOICE_ITEM';
// Phần A – Đợt 4 (YC6)
const MATERIALS_ALERT_ENTITY = 'MATERIALS_DUE';
const MATERIALS_ALERT_ENTITY_ID = 'deadline';
const PHOI_WAITING_ENTITY_ID = 'phoi-waiting';
const PHOI_FAILED_ENTITY_ID = 'phoi-waiting-failed';
/** Tin sáng tổ Phôi lỗi thì thử lại sau tối đa chừng này (không tải lại cả bảng mỗi 10 phút). */
const PHOI_RETRY_MS = 60 * 60_000;
const SHORTAGE_ENTITY_ID = 'shortage';
const SHORTAGE_FAILED_ENTITY_ID = 'shortage-failed';
/** Tin sáng vật tư sắp thiếu lỗi thì thử lại sau chừng này. */
const SHORTAGE_RETRY_MS = 60 * 60_000;
/** Số lệnh tối đa nêu trong 1 câu của tin vật tư sắp thiếu. */
const MAX_SHORTAGE_LENHS = 3;
/** Số mảnh tối đa ghi trong 1 dòng lệnh của tin tổ Phôi. */
const MAX_PIECES = 4;

export function vnHour(d: Date): number {
  return new Date(d.getTime() + VN_OFFSET_MS).getUTCHours();
}

const ddmmyyyy = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}/${day.slice(0, 4)}`;
const fmt = (n: number) => Number(n.toFixed(2)).toLocaleString('vi-VN');
/** Số hiển thị của vật tư đếm: làm tròn lên khi roundUp (số lưu không đổi). */
const fmtShown = (n: number, roundUp: boolean | undefined) => fmt(displayQty(n, roundUp === true));
/** Vật tư + quy cách / chiều dài (nằm trong tên) + đơn NCC. */
const dueMaterialKey = (r: MaterialsDueRow) =>
  `${r.materialId}|${r.materialName}|${r.supplierOrderCode ?? ''}`;
/** Khoá gom "cả vật tư" của 1 dòng cần về: thêm kho nhận (D13, 26/12/2026) - đơn làm tròn riêng từng kho. */
const dueTotalKey = (r: MaterialsDueRow) => `${dueMaterialKey(r)}|${r.warehouseCode ?? ''}`;
/** Vật tư (theo dueMaterialKey) về từ 2 kho trở lên trong tin: phần tổng phải ghi tên kho. */
const dueSplitKeys = (rows: MaterialsDueRow[]): Set<string> => {
  const whs = new Map<string, Set<string | null>>();
  for (const r of rows) {
    const k = dueMaterialKey(r);
    whs.set(k, (whs.get(k) ?? new Set()).add(r.warehouseCode));
  }
  return new Set([...whs].filter(([, v]) => v.size > 1).map(([k]) => k));
};
/**
 * Phần nối "(cả vật tư còn thiếu 2 Cuộn)": CHỈ khi roundUp và (nhóm >= 2 dòng hoặc tổng lẻ); mỗi nhóm nối đúng 1 lần (`seen`).
 * Dòng từng lệnh vẫn giữ số lẻ.
 */
const dueTotalSuffix = (
  r: MaterialsDueRow,
  counts: Map<string, number>,
  seen: Set<string>,
  split: Set<string>,
): string => {
  if (r.roundUp !== true) return '';
  const key = dueTotalKey(r);
  if (seen.has(key)) return '';
  const total = r.materialRemainingTotal ?? r.remainingQty;
  const many = (counts.get(key) ?? 0) >= 2 || Math.abs(total - r.remainingQty) > 0.00005;
  if (!many && isWholeQty(total)) return '';
  seen.add(key);
  const wh = split.has(dueMaterialKey(r)) ? (r.warehouseName ?? r.warehouseCode) : null;
  return ` (cả vật tư còn thiếu ${fmt(roundUpQty(total))} ${r.unit}${wh ? ` tại ${wh}` : ''})`;
};
const dueTotalCounts = (rows: MaterialsDueRow[]): Map<string, number> => {
  const m = new Map<string, number>();
  for (const r of rows) m.set(dueTotalKey(r), (m.get(dueTotalKey(r)) ?? 0) + 1);
  return m;
};
const cellOf = (r: MilestoneRow, key: MilestoneKey): MilestoneCell | undefined =>
  r.milestones.find((m) => m.key === key);
const lateText = (d: number) => (d < 0 ? `trễ ${-d} ngày` : d === 0 ? 'hôm nay' : `còn ${d} ngày`);
/** Mã lệnh nêu trong câu: các lệnh (số LSX) của SKU có hạn chót sớm nhất của dòng mua; dòng chưa có hạn thì mã lệnh của PI. */
const dueLenhOf = (r: MaterialsDueRow): string => {
  const first = r.skus[0];
  if (!first || first.deadline === null) return r.lenhCode;
  return [
    ...new Set(r.skus.filter((k) => k.deadline === first.deadline).map((k) => k.lenhCode)),
  ].join(' + ');
};
const dueStatusText = (r: MaterialsDueRow): string =>
  r.state === 'OVERDUE'
    ? `quá hạn ${-(r.daysLeft ?? 0)} ngày`
    : r.state === 'DEADLINE_TODAY'
      ? 'HẠN CHÓT HÔM NAY'
      : `còn ${r.daysLeft ?? 0} ngày tới hạn chót`;
const joinLines = (lines: string[]) =>
  lines.slice(0, MAX_LINES).join('; ') +
  (lines.length > MAX_LINES ? `; +${lines.length - MAX_LINES} dòng khác` : '') +
  '.';

/**
 * Việc hằng ngày bằng hẹn giờ TRONG APP (2026-10-29, changelog 2026-09-25 mục 32.24) - thay lịch GitHub Actions + khoá
 * `DATA_HEALTH_CRON_KEY`. Cùng kiểu FloorAlertsService: 10 phút kiểm 1 lần khi máy chủ đang thức (Render gói free ngủ khi không
 * ai dùng - dữ liệu cũng chỉ đổi khi có người dùng, nên kiểm lúc thức là đủ). Tắt bằng `DAILY_JOBS=off`; không chạy khi test.
 *
 * Mỗi lần kiểm:
 *  1. "Kiểm tra dữ liệu": 2 lượt mỗi ngày (từ 0 giờ và từ 12 giờ giờ VN); lượt nào chưa có lần tự chạy xong thì chạy 1 lần, và
 *     chạy lại khi lần xong gần nhất thiếu mã phép kiểm đang khai (lên bản có phép kiểm mới).
 *  2. Cảnh báo CRITICAL "nguy cơ trễ hạn giao" theo Bảng mốc: mở cho dòng mới có nguy cơ, cập nhật khi số ngày/số đã đóng
 *     gói đổi, đóng khi hết nguy cơ hoặc lệnh đã Kết thúc.
 *  3. Từ 07:00 giờ VN: tin sáng (vật tư cho Mua hàng + thủ kho; tiến độ cho KHSX + QLSX; mảnh chưa có phôi cho tổ Phôi; vật tư
 *     sắp thiếu cho Mua hàng + KHSX), 1 lần/ngày, tin hôm trước tự đóng.
 * Mỗi bước bắt lỗi riêng - 1 bước lỗi không chặn bước sau.
 */
@Injectable()
export class DailyJobsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DailyJobsService.name);
  private interval: NodeJS.Timeout | null = null;
  private first: NodeJS.Timeout | null = null;
  private running = false;
  /** Ngày VN đã xử lý xong tin sáng (kể cả khi không có gì để gửi) - khỏi tính lại mỗi 10 phút. Khởi động lại thì tra DB. */
  private digestDoneDay: string | null = null;
  /** Như digestDoneDay, cho tin sáng tổ Phôi (nghiệp vụ 4c). */
  private phoiDigestDoneDay: string | null = null;
  /** Tin tổ Phôi vừa lỗi: không thử lại trước mốc này. */
  private phoiRetryAfter: Date | null = null;
  /** Như phoiDigestDoneDay, cho tin sáng vật tư sắp thiếu. */
  private shortageDigestDoneDay: string | null = null;
  /** Tin vật tư sắp thiếu vừa lỗi: không thử lại trước mốc này. */
  private shortageRetryAfter: Date | null = null;

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly dataHealth: DataHealthService,
    private readonly milestoneBoard: MilestoneBoardService,
    private readonly notifications: NotificationsService,
    private readonly dailyOutput: DailyOutputService,
    // Phần A – Đợt 10a
    private readonly bookingAlerts: BookingAlertsService,
    // Phần A – Đợt 4 (YC6)
    private readonly materialsDue: MaterialsDueService,
    // nghiệp vụ 4c (03/12)
    private readonly pieceSyncBoard: PieceSyncBoardService,
    // tin sáng vật tư sắp thiếu (03/12)
    private readonly materialsShortage: MaterialsShortageService,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || process.env.DAILY_JOBS === 'off') return;
    this.first = setTimeout(() => void this.tick(), FIRST_DELAY_MS);
    this.interval = setInterval(() => void this.tick(), CHECK_INTERVAL_MS);
    // Như FloorAlertsService: hẹn giờ không giữ tiến trình sống khi app đang tắt.
    this.first.unref();
    this.interval.unref();
  }

  onModuleDestroy(): void {
    if (this.first) clearTimeout(this.first);
    if (this.interval) clearInterval(this.interval);
  }

  async tick(now: Date = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      // Nhiều tiến trình cùng chạy (deploy chồng nhau / sau này chạy nhiều instance - review 32.26): chỉ 1 nơi làm việc hằng
      // ngày tại 1 thời điểm. Khoá advisory gắn với 1 transaction mở suốt lần kiểm (các bước ghi bằng kết nối khác, khoá tự nhả
      // khi transaction kết thúc); nơi không lấy được khoá thì bỏ qua lần này. Không có khoá này thì 2 nơi cùng thấy "hôm nay
      // chưa chạy" -> chạy đôi kiểm tra dữ liệu (đụng unique), gửi đôi tin sáng / cảnh báo CRITICAL.
      await this.prisma.$transaction(
        async (tx) => {
          const [{ locked }] = await tx.$queryRaw<{ locked: boolean }[]>`
            SELECT pg_try_advisory_xact_lock(hashtext(${LOCK_KEY})::bigint) AS locked`;
          if (!locked) return;
          await this.runSteps(now);
        },
        { timeout: LOCK_TIMEOUT_MS, maxWait: 10_000 },
      );
    } catch (err) {
      this.logger.error(`Việc hằng ngày lỗi: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private async runSteps(now: Date): Promise<void> {
    await this.step('kiểm tra dữ liệu', () => this.runDataHealthIfDue(now));
    // Phần A – Đợt 10a
    await this.step('cảnh báo booking', () => this.bookingAlerts.syncShortAlerts(now));
    // Phần A – Đợt 4 (YC6): không phụ thuộc Bảng mốc - Bảng mốc lỗi vẫn báo được vật tư tới hạn chót.
    await this.step('cảnh báo vật tư tới hạn chót', () => this.syncMaterialsDeadlineAlert(now));
    // nghiệp vụ 4c (03/12): tin sáng tổ Phôi - chạy riêng, Bảng mốc lỗi vẫn gửi được.
    await this.step('tin sáng tổ Phôi', () => this.sendPhoiWaitingDigestIfDue(now));
    await this.step('tin sáng vật tư sắp thiếu', () => this.sendShortageDigestIfDue(now));
    let board: MilestoneBoard | null = null;
    await this.step('bảng mốc', async () => {
      board = await this.milestoneBoard.getBoard(now);
    });
    if (board) {
      const b: MilestoneBoard = board;
      await this.step('cảnh báo hạn giao', () => this.syncDeliveryAlerts(b));
      await this.step('tin sáng', () => this.sendDigestsIfDue(b, now));
    }
  }

  private async step(label: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.logger.error(`Việc hằng ngày - ${label} lỗi: ${(err as Error).message}`);
    }
  }

  async runDataHealthIfDue(now: Date): Promise<void> {
    // Mốc lượt 0h / 12h giờ VN - dùng chung với cờ "số liệu cũ" của màn Kiểm tra dữ liệu (22/12/2026).
    const slotStart = dataHealthSlotStart(now);
    const ran = await this.prisma.dataHealthRun.findFirst({
      // Chỉ tính lần đã CHẠY XONG - lần lỗi giữa chừng (vd đồng bộ phát hiện quá thời gian) để lại dòng chưa có finishedAt, tính
      // cả nó thì cả lượt không kiểm lại (review 32.26). "Kiểm ngay" (MANUAL) không thay lượt tự chạy.
      where: { trigger: 'CRON', startedAt: { gte: slotStart }, finishedAt: { not: null } },
      select: { id: true },
    });
    if (ran) {
      // Lần chạy xong gần nhất (CRON hoặc MANUAL) thiếu mã phép kiểm đang khai (lên bản có phép kiểm mới) -> chạy lại, khỏi để
      // thẻ hiện "Chưa kiểm" tới lượt sau. Mã = -1 (phép kiểm lỗi) vẫn tính là có mã, không chạy lại mỗi 10 phút.
      const latest = await this.prisma.dataHealthRun.findFirst({
        where: { finishedAt: { not: null } },
        orderBy: { startedAt: 'desc' },
        select: { summary: true },
      });
      const summary = (latest?.summary ?? null) as Record<string, unknown> | null;
      const complete =
        summary !== null &&
        typeof summary === 'object' &&
        this.dataHealth.checks.every((c) => c.code in summary);
      if (complete) return;
    }
    try {
      await this.dataHealth.run('CRON');
    } catch (err) {
      // Admin đang bấm "Kiểm ngay" cùng lúc - lần sau kiểm lại.
      if (!(err instanceof ConflictException)) throw err;
    }
  }

  /** Dòng có Hạn giao Trễ / Sắp tới hạn (đã có hạn, chưa đóng gói đủ). Mốc "Chưa biết" (nguồn đóng gói lỗi) không tính. */
  static deliveryAtRisk(board: MilestoneBoard): { row: MilestoneRow; cell: MilestoneCell }[] {
    return board.rows.flatMap((row) => {
      const cell = cellOf(row, 'HAN_GIAO');
      return cell && (cell.status === 'LATE' || cell.status === 'DUE_SOON') ? [{ row, cell }] : [];
    });
  }

  async syncDeliveryAlerts(board: MilestoneBoard): Promise<void> {
    const risky = DailyJobsService.deliveryAtRisk(board);
    const open = await this.prisma.notification.findMany({
      where: { type: 'DELIVERY_AT_RISK', recipients: { some: { resolvedAt: null } } },
      select: { entityId: true, data: true },
    });
    const openData = new Map(
      open.map((n) => [
        n.entityId ?? '',
        (n.data ?? {}) as Partial<DeliveryAtRiskNotificationParams>,
      ]),
    );

    for (const { row, cell } of risky) {
      const dong = cellOf(row, 'DONG_GOI');
      const params: DeliveryAtRiskNotificationParams = {
        piCode: row.piCode,
        skuCode: row.skuCode,
        deliveryDate: ddmmyyyy(cell.deadline!),
        daysLeft: cell.daysLeft!,
        packed: dong?.done ?? 0,
        total: dong?.need ?? row.quantity,
      };
      const prev = openData.get(row.itemId);
      // Gộp vào thông báo đang mở sẽ đặt lại "chưa đọc" cho cả Sếp/KHSX/QLSX -> chỉ gửi lại khi sang ngày mới (số ngày còn lại
      // đổi), KHÔNG gửi lại mỗi lần đóng thêm thùng (review 32.26: ngày đóng gói sẽ bị báo lại mỗi 10 phút). Số đã đóng trong
      // tin có thể cũ trong ngày - Bảng mốc luôn là số mới nhất.
      if (prev && prev.daysLeft === params.daysLeft) continue;
      await this.notifications.emit('DELIVERY_AT_RISK', {
        entityId: row.itemId,
        dedupeKey: `DELIVERY_AT_RISK:${row.itemId}`,
        params: params as unknown as Record<string, unknown>,
      });
    }

    // Đóng cảnh báo hết nguy cơ: đã đóng gói đủ, hết hạn mức nguy cơ, hoặc lệnh Kết thúc (không còn trên bảng). Dòng còn trên bảng
    // mà Hạn giao "Chưa biết" (nguồn lỗi) thì giữ nguyên - không đủ căn cứ để đóng.
    const stillRisky = new Set(risky.map((r) => r.row.itemId));
    const unknown = new Set(
      board.rows.filter((r) => cellOf(r, 'HAN_GIAO')?.status === 'UNKNOWN').map((r) => r.itemId),
    );
    for (const itemId of openData.keys()) {
      if (!itemId || stillRisky.has(itemId) || unknown.has(itemId)) continue;
      await this.notifications.resolve({
        entityType: DELIVERY_ENTITY,
        entityId: itemId,
        types: ['DELIVERY_AT_RISK'],
      });
    }
  }

  /**
   * nghiệp vụ 4c (03/12): tin sáng riêng cho tổ Phôi - các mảnh đang "Chưa có phôi" (CHỈ nhãn CHUA_CO_PHOI, không gồm "Chờ KCS").
   * Từ 07:00 giờ VN, 1 lần/ngày/người (dedupeKey theo ngày + người), lần gửi đầu trong ngày đóng tin hôm trước. Chạy riêng - không
   * phụ thuộc Bảng mốc. Chỉ nguồn 'production-batch-plan(HAN)' lỗi mới chặn (số Hàn coi như 0 -> nhãn sai); các nguồn khác lỗi thì
   * dòng liên quan đã không có nhãn nên vẫn gửi phần còn lại. Bị chặn / lỗi: báo Admin (1 thông báo/ngày), thử lại sau tối đa 60 phút.
   */
  async sendPhoiWaitingDigestIfDue(now: Date): Promise<void> {
    const today = vnDayKey(now);
    if (vnHour(now) < DIGEST_HOUR_VN || this.phoiDigestDoneDay === today) return;
    if (this.phoiRetryAfter && now.getTime() < this.phoiRetryAfter.getTime()) return;
    try {
      await this.runPhoiWaitingDigest(now, today);
    } catch (err) {
      this.phoiRetryAfter = new Date(now.getTime() + PHOI_RETRY_MS);
      await this.reportPhoiDigestFailure(today, (err as Error).message);
      throw err;
    }
    this.phoiRetryAfter = null;
    // Gửi được thì luôn đóng thông báo lỗi còn mở (1 lần/ngày, không có gì thì thôi) - không dựa vào biến nhớ, vì máy chủ khởi
    // động lại giữa ngày thì biến mất mà thông báo lỗi hôm đó vẫn mở (Lead review 03/12).
    try {
      await this.notifications.resolve({
        entityType: DIGEST_ENTITY,
        entityId: PHOI_FAILED_ENTITY_ID,
        types: ['MORNING_PHOI_DIGEST_FAILED'],
      });
    } catch (err) {
      this.logger.error(
        `Tin sáng tổ Phôi - không đóng được thông báo lỗi: ${(err as Error).message}`,
      );
    }
  }

  private async reportPhoiDigestFailure(today: string, reason: string): Promise<void> {
    try {
      await this.notifications.emit('MORNING_PHOI_DIGEST_FAILED', {
        entityId: PHOI_FAILED_ENTITY_ID,
        dedupeKey: `MORNING_PHOI_DIGEST_FAILED:${today}`,
        params: { reason } as unknown as Record<string, unknown>,
      });
    } catch (err) {
      this.logger.error(`Tin sáng tổ Phôi - không báo được cho Admin: ${(err as Error).message}`);
    }
  }

  /**
   * Tin sáng "vật tư sắp thiếu" (03/12) cho KHSX + Mua hàng, lấy từ màn "Thiếu vật tư cả xưởng". Từ 07:00 giờ VN, 1 lần/ngày; lần
   * gửi đầu trong ngày đóng tin hôm trước. Không có vật tư thiếu thì không gửi. Lỗi: báo Admin (1 thông báo/ngày), thử lại sau 60 phút.
   */
  async sendShortageDigestIfDue(now: Date): Promise<void> {
    const today = vnDayKey(now);
    if (vnHour(now) < DIGEST_HOUR_VN || this.shortageDigestDoneDay === today) return;
    if (this.shortageRetryAfter && now.getTime() < this.shortageRetryAfter.getTime()) return;
    try {
      await this.runShortageDigest(now, today);
    } catch (err) {
      this.shortageRetryAfter = new Date(now.getTime() + SHORTAGE_RETRY_MS);
      await this.reportShortageDigestFailure(today, (err as Error).message);
      throw err;
    }
    this.shortageRetryAfter = null;
    // Gửi được thì luôn đóng thông báo lỗi còn mở (không dựa vào biến nhớ - máy chủ khởi động lại giữa ngày thì biến mất).
    try {
      await this.notifications.resolve({
        entityType: DIGEST_ENTITY,
        entityId: SHORTAGE_FAILED_ENTITY_ID,
        types: ['MORNING_SHORTAGE_DIGEST_FAILED'],
      });
    } catch (err) {
      this.logger.error(
        `Tin sáng vật tư sắp thiếu - không đóng được thông báo lỗi: ${(err as Error).message}`,
      );
    }
  }

  private async reportShortageDigestFailure(today: string, reason: string): Promise<void> {
    try {
      await this.notifications.emit('MORNING_SHORTAGE_DIGEST_FAILED', {
        entityId: SHORTAGE_FAILED_ENTITY_ID,
        dedupeKey: `MORNING_SHORTAGE_DIGEST_FAILED:${today}`,
        params: { reason } as unknown as Record<string, unknown>,
      });
    } catch (err) {
      this.logger.error(
        `Tin sáng vật tư sắp thiếu - không báo được cho Admin: ${(err as Error).message}`,
      );
    }
  }

  private async runShortageDigest(now: Date, today: string): Promise<void> {
    const dedupeKey = `MORNING_SHORTAGE_DIGEST:${today}`;
    const sent = await this.prisma.notification.findFirst({
      where: { dedupeKey },
      select: { id: true },
    });
    if (!sent) {
      await this.notifications.resolve({
        entityType: DIGEST_ENTITY,
        entityId: SHORTAGE_ENTITY_ID,
        types: ['MORNING_SHORTAGE_DIGEST'],
      });
      const resp = await this.materialsShortage.get(DEFAULT_HORIZON_DAYS, now);
      const params = DailyJobsService.shortageDigest(resp);
      if (params) {
        await this.notifications.emit('MORNING_SHORTAGE_DIGEST', {
          entityId: SHORTAGE_ENTITY_ID,
          dedupeKey,
          params: params as unknown as Record<string, unknown>,
        });
      }
    }
    this.shortageDigestDoneDay = today;
  }

  /**
   * Tin "vật tư sắp thiếu": các dòng có ngày thiếu đầu tiên, giữ thứ tự BE trả về. Mỗi dòng 1 câu (vật tư, số thiếu, từ ngày nào,
   * phần đã đặt quá hạn nhập kho nếu có, các lệnh thiếu - tối đa 3), tối đa MAX_LINES câu. Không có dòng thiếu thì `null`.
   */
  static shortageDigest(
    resp: MaterialsShortageResponse,
  ): MaterialsShortageDigestNotificationParams | null {
    const short = resp.rows.filter((r) => r.firstShortDay !== null);
    if (short.length === 0) return null;
    const lines = short.map((r) => {
      const day = r.firstShortDay!;
      // Dòng tồn chung (chốt / pat / sắt phi / la tấm theo xưởng): ghi tên xưởng để 2 xưởng cùng thiếu 1 vật tư không đọc như trùng.
      const poolTag = r.pool !== 'LENH' && r.warehouseName ? ` (tồn chung ${r.warehouseName})` : '';
      let line =
        `${r.name}${r.spec ? ' ' + r.spec : ''}${r.stockLengthMm ? ` (cây ${r.stockLengthMm})` : ''}${poolTag}` +
        `: thiếu ${fmtShown(r.shortQty, r.roundUp)} ${r.unit} từ ${day.slice(8, 10)}/${day.slice(5, 7)}`;
      if (r.overdueOrdered > 0) {
        line += ` (${fmt(r.overdueOrdered)} ${r.unit} đã đặt, quá hạn nhập chưa về)`;
      }
      if (r.negativeStock) line += ' (tồn chung âm - kho đếm lại)';
      const lenhs = [...new Set(r.lenhs.filter((l) => l.shortQty > 0).map((l) => l.lenhCode))];
      if (lenhs.length > 0) {
        line +=
          ` · ${lenhs.slice(0, MAX_SHORTAGE_LENHS).join(', ')}` +
          (lenhs.length > MAX_SHORTAGE_LENHS ? ` +${lenhs.length - MAX_SHORTAGE_LENHS} lệnh` : '');
      }
      return line;
    });
    return {
      shortCount: short.length,
      overdueOrderedCount: short.filter((r) => r.overdueOrdered > 0).length,
      horizonDays: resp.horizonDays,
      lines: joinLines(lines),
    };
  }

  private async runPhoiWaitingDigest(now: Date, today: string): Promise<void> {
    const prefix = `MORNING_PHOI_WAITING_DIGEST:${today}:`;
    const sent = new Set(
      (
        await this.prisma.notification.findMany({
          where: { dedupeKey: { startsWith: prefix } },
          select: { dedupeKey: true },
        })
      ).map((n) => n.dedupeKey ?? ''),
    );
    const board = await this.pieceSyncBoard.getBoard(undefined, now);
    if (board.failedSources.includes('production-batch-plan(HAN)')) {
      throw new Error('không tải được số Hàn đã báo của bảng Đồng bộ Phôi – Hàn');
    }
    // PI còn đợt cắt cũ chưa gắn SKU: số đồng bộ chưa đáng tin, bỏ khỏi tin.
    const unassigned = new Set(board.unassignedPhoiPiIds);
    const waiting = board.rows.filter(
      (r) => r.waitingTag === 'CHUA_CO_PHOI' && !unassigned.has(r.productionInvoiceId),
    );
    const users = waiting.length
      ? await this.prisma.user.findMany({
          where: {
            isActive: true,
            deletedAt: null,
            roles: { some: { role: { name: BUSINESS_ROLES.PHOI_STAFF } } },
            NOT: { roles: { some: { role: { name: BUSINESS_ROLES.FLOOR_WORKER } } } },
          },
          select: { id: true, workshopId: true },
        })
      : [];
    if (sent.size === 0) {
      await this.notifications.resolve({
        entityType: DIGEST_ENTITY,
        entityId: PHOI_WAITING_ENTITY_ID,
        types: ['MORNING_PHOI_WAITING_DIGEST'],
      });
    }
    for (const d of DailyJobsService.phoiWaitingDigests(
      waiting,
      users.map((u) => ({
        id: u.id,
        workshopId: u.workshopId === null ? null : String(u.workshopId),
      })),
    )) {
      const key = `${prefix}${d.userId}`;
      if (sent.has(key)) continue;
      await this.notifications.emit('MORNING_PHOI_WAITING_DIGEST', {
        entityId: PHOI_WAITING_ENTITY_ID,
        dedupeKey: key,
        params: d.params as unknown as Record<string, unknown>,
      });
    }
    this.phoiDigestDoneDay = today;
  }

  /**
   * Tin "chưa có phôi" cho TỪNG người tổ Phôi: user có xưởng chỉ thấy dòng của xưởng đó + dòng chưa gắn xưởng, user không gắn xưởng
   * thấy mọi dòng; không có dòng nào thì không có tin. Mỗi lệnh 1 dòng (tối đa MAX_PIECES mảnh, dư thì "… +N mảnh khác"), tối đa
   * MAX_LINES lệnh xếp theo mã lệnh kiểu số tự nhiên, dư thì thêm "… và K lệnh khác".
   */
  static phoiWaitingDigests(
    waitingRows: PieceSyncRow[],
    users: { id: string; workshopId: string | null }[],
  ): { userId: string; params: PhoiWaitingDigestNotificationParams }[] {
    const out: { userId: string; params: PhoiWaitingDigestNotificationParams }[] = [];
    for (const u of users) {
      const mine = waitingRows.filter(
        (r) =>
          r.waitingTag === 'CHUA_CO_PHOI' &&
          (u.workshopId === null || r.workshopId === null || r.workshopId === u.workshopId),
      );
      if (mine.length === 0) continue;
      const byOrder = new Map<string, { label: string; parts: string[] }>();
      for (const r of mine) {
        const g = byOrder.get(r.productionOrderId) ?? {
          label: `${r.lsxCode ?? r.piCode} · ${r.skuCode}`,
          parts: [],
        };
        g.parts.push(`${r.pieceName} (thiếu ${r.requiredQty - r.hanDoneQty})`);
        byOrder.set(r.productionOrderId, g);
      }
      const groups = [...byOrder.values()].sort((a, b) =>
        a.label.localeCompare(b.label, 'vi', { numeric: true }),
      );
      const lines = groups.slice(0, MAX_LINES).map((g) => {
        const shown = g.parts.slice(0, MAX_PIECES).join(', ');
        const more =
          g.parts.length > MAX_PIECES ? `, … +${g.parts.length - MAX_PIECES} mảnh khác` : '';
        return `${g.label}: ${shown}${more}`;
      });
      if (groups.length > MAX_LINES) lines.push(`… và ${groups.length - MAX_LINES} lệnh khác`);
      out.push({
        userId: u.id,
        params: {
          pieceCount: mine.length,
          orderCount: groups.length,
          lines: lines.join('\n'),
          recipientIds: [u.id],
        },
      });
    }
    return out;
  }

  async sendDigestsIfDue(board: MilestoneBoard, now: Date): Promise<void> {
    const today = vnDayKey(now);
    if (vnHour(now) < DIGEST_HOUR_VN || this.digestDoneDay === today) return;
    const materialsPrefix = `MORNING_MATERIALS_DIGEST:${today}`;
    const productionKey = `MORNING_PRODUCTION_DIGEST:${today}`;
    const sent = new Set(
      (
        await this.prisma.notification.findMany({
          where: {
            OR: [{ dedupeKey: { startsWith: materialsPrefix } }, { dedupeKey: productionKey }],
          },
          select: { dedupeKey: true },
        })
      ).map((n) => n.dedupeKey ?? ''),
    );

    // Tin vật tư (Phần A – Đợt 4: nguồn là màn "Vật tư cần về"): mỗi người nhận 1 tin chỉ gồm vật tư của mình (NV mua theo vật tư
    // phụ trách, thủ kho theo kho nhận). Đóng tin hôm trước chỉ ở lần gửi ĐẦU TIÊN trong ngày - khởi động lại giữa chừng thì không
    // đóng nhầm tin hôm nay đã gửi. Lỗi nguồn vật tư chỉ bỏ phần này (thử lại lần kiểm sau), không chặn tin tiến độ.
    let materialsOk = true;
    try {
      if (![...sent].some((k) => k.startsWith(materialsPrefix))) {
        await this.notifications.resolve({
          entityType: DIGEST_ENTITY,
          entityId: 'materials',
          types: ['MORNING_MATERIALS_DIGEST'],
        });
      }
      const { rows } = await this.materialsDue.listAllRows(now);
      for (const d of DailyJobsService.materialsDigests(rows)) {
        const key = `${materialsPrefix}:${d.recipientKey}`;
        if (sent.has(key)) continue;
        await this.notifications.emit('MORNING_MATERIALS_DIGEST', {
          entityId: 'materials',
          dedupeKey: key,
          params: d.params as unknown as Record<string, unknown>,
        });
      }
    } catch (err) {
      materialsOk = false;
      this.logger.error(`Tin sáng - vật tư lỗi: ${(err as Error).message}`);
    }

    if (!sent.has(productionKey)) {
      await this.notifications.resolve({
        entityType: DIGEST_ENTITY,
        entityId: 'production',
        types: ['MORNING_PRODUCTION_DIGEST'],
      });
      // Phần A – Đợt 3: chấm sản lượng NGÀY HÔM QUA (giờ VN). Lỗi thì vẫn gửi tin, coi như không có cảnh báo sản lượng.
      let lowOutput: DailyOutputAlert[] = [];
      try {
        lowOutput = await this.dailyOutput.alertsForDay(addDays(today, -1));
      } catch (err) {
        this.logger.warn(`Tin sáng: không chấm được sản lượng hôm qua - ${(err as Error).message}`);
      }
      const params = DailyJobsService.productionDigest(board, lowOutput);
      if (params) {
        await this.notifications.emit('MORNING_PRODUCTION_DIGEST', {
          entityId: 'production',
          dedupeKey: productionKey,
          params: params as unknown as Record<string, unknown>,
        });
      }
    }
    if (materialsOk) this.digestDoneDay = today;
  }

  /**
   * Tin "vật tư cần về" cho TỪNG người nhận (Phần A – Đợt 4, YC6): chỉ dòng OVERDUE / DEADLINE_TODAY / IN_WINDOW của màn "Vật tư cần
   * về" (đã tính theo số chốt mua). Mỗi dòng mua đã là 1 dòng riêng (không lặp theo SKU). Mỗi NV mua (`buyerId`) và mỗi kho nhận
   * (`warehouseCode`) nhận 1 tin chỉ gồm dòng của mình; không có dòng nào thì không có tin.
   */
  static materialsDigests(
    allRows: MaterialsDueRow[],
  ): { recipientKey: string; params: MaterialsDigestNotificationParams }[] {
    const rows = allRows.filter(isDueNow);
    const digestOf = (mine: MaterialsDueRow[]): MaterialsDigestNotificationParams => {
      // 1 câu cho mỗi (mã lệnh, trạng thái): "MY-313 (quá hạn 2 ngày): Sơn ABC còn thiếu 20 kg, Sắt X còn thiếu 5 cây".
      const groups = new Map<string, MaterialsDueRow[]>();
      for (const r of mine) {
        const g = `${dueLenhOf(r)}|${dueStatusText(r)}`;
        groups.set(g, [...(groups.get(g) ?? []), r]);
      }
      const counts = dueTotalCounts(mine);
      const split = dueSplitKeys(mine);
      const seen = new Set<string>();
      const lines = [...groups.values()].map(
        (rs) =>
          `${dueLenhOf(rs[0])} (${dueStatusText(rs[0])}): ` +
          rs
            .map(
              (r) =>
                `${r.materialName} còn thiếu ${fmt(r.remainingQty)} ${r.unit}` +
                dueTotalSuffix(r, counts, seen, split),
            )
            .join(', '),
      );
      return {
        overdue: mine.filter((r) => r.state === 'OVERDUE').length,
        deadlineToday: mine.filter((r) => r.state === 'DEADLINE_TODAY').length,
        inWindow: mine.filter((r) => r.state === 'IN_WINDOW').length,
        lines: joinLines(lines),
        buyerIds: [],
        warehouseCodes: [],
      };
    };
    const out: { recipientKey: string; params: MaterialsDigestNotificationParams }[] = [];
    for (const buyerId of new Set(rows.flatMap((r) => (r.buyerId ? [r.buyerId] : [])))) {
      out.push({
        recipientKey: `u:${buyerId}`,
        params: { ...digestOf(rows.filter((r) => r.buyerId === buyerId)), buyerIds: [buyerId] },
      });
    }
    for (const code of new Set(rows.flatMap((r) => (r.warehouseCode ? [r.warehouseCode] : [])))) {
      out.push({
        recipientKey: `w:${code}`,
        params: {
          ...digestOf(rows.filter((r) => r.warehouseCode === code)),
          warehouseCodes: [code],
        },
      });
    }
    return out;
  }

  /**
   * Phần A – Đợt 4 (YC6, Sếp câu 1): tới hạn chót mà vật tư chưa về đủ → báo KHSX + Sếp (CRITICAL). Toàn hệ thống (không lọc người).
   * Từ 07:00 giờ VN, 1 lần/ngày (dedupeKey theo ngày), lần gửi đầu trong ngày đóng tin các ngày trước. Mỗi lượt kiểm: tin hôm nay đang
   * mở mà không còn dòng quá hạn / hạn chót hôm nay (hàng đã về) → đóng.
   */
  async syncMaterialsDeadlineAlert(now: Date): Promise<void> {
    if (vnHour(now) < DIGEST_HOUR_VN) return;
    const today = vnDayKey(now);
    const { rows } = await this.materialsDue.listAllRows(now);
    const critical = rows.filter((r) => r.state === 'OVERDUE' || r.state === 'DEADLINE_TODAY');
    const dedupeKey = `MATERIALS_DEADLINE_ALERT:${today}`;
    const existing = await this.prisma.notification.findFirst({
      where: { dedupeKey },
      select: {
        id: true,
        recipients: { where: { resolvedAt: null }, select: { userId: true }, take: 1 },
      },
    });
    const resolveAll = () =>
      this.notifications.resolve({
        entityType: MATERIALS_ALERT_ENTITY,
        entityId: MATERIALS_ALERT_ENTITY_ID,
        types: ['MATERIALS_DEADLINE_ALERT'],
      });

    if (critical.length === 0) {
      if (existing && existing.recipients.length > 0) await resolveAll();
      return;
    }
    if (existing) return; // đã gửi hôm nay (còn mở hoặc đã đóng vì hàng về) - không gửi lại trong ngày
    await resolveAll(); // lần gửi đầu trong ngày: đóng tin các ngày trước
    const params = DailyJobsService.materialsDeadlineAlert(critical);
    await this.notifications.emit('MATERIALS_DEADLINE_ALERT', {
      entityId: MATERIALS_ALERT_ENTITY_ID,
      dedupeKey,
      params: params as unknown as Record<string, unknown>,
    });
  }

  /** Nội dung cảnh báo tới hạn chót từ các dòng OVERDUE / DEADLINE_TODAY (đã xếp: quá hạn trước). */
  static materialsDeadlineAlert(
    critical: MaterialsDueRow[],
  ): MaterialsDeadlineAlertNotificationParams {
    const counts = dueTotalCounts(critical);
    const split = dueSplitKeys(critical);
    const seen = new Set<string>();
    const lines = critical.map(
      (r) =>
        `${dueLenhOf(r)} · ${r.state === 'DEADLINE_TODAY' ? 'hạn chót hôm nay' : dueStatusText(r)}: ` +
        `${r.materialName} còn thiếu ${fmt(r.remainingQty)} ${r.unit}` +
        dueTotalSuffix(r, counts, seen, split) +
        (r.buyerName ? ` (${r.buyerName})` : ''),
    );
    return {
      deadlineToday: critical.filter((r) => r.state === 'DEADLINE_TODAY').length,
      overdue: critical.filter((r) => r.state === 'OVERDUE').length,
      lines: joinLines(lines),
    };
  }

  /** Mốc trễ / sắp tới hạn (mọi mốc, gồm cả mua vật tư - KHSX cần biết vì nó chặn sản xuất) + lệnh tới ngày bắt đầu Phôi (M2)
   *  mà chưa "Bắt đầu" + lệnh tới ngày bắt đầu Đóng gói (M4) mà chưa đóng thùng nào + công đoạn hôm qua làm chưa đủ 1 cont
   *  (`lowOutput`, Phần A – Đợt 3). null = không có gì để báo. */
  static productionDigest(
    board: MilestoneBoard,
    lowOutput: DailyOutputAlert[] = [],
  ): ProductionDigestNotificationParams | null {
    let late = 0;
    let dueSoon = 0;
    let notStarted = 0;
    let packagingNotStarted = 0;
    const lines: string[] = [];
    for (const row of board.rows) {
      const bad = row.milestones.filter((m) => m.status === 'LATE' || m.status === 'DUE_SOON');
      late += bad.filter((m) => m.status === 'LATE').length;
      dueSoon += bad.filter((m) => m.status === 'DUE_SOON').length;
      // Phần A – Đợt 3: ngày so = M2 (Bắt đầu Phôi) đã lưu; lệnh cũ chưa có M2 thì rơi về hạn Phôi như trước.
      const phoi = cellOf(row, 'PHOI');
      const phoiDay = row.phoiStart ?? phoi?.deadline ?? null;
      const waiting =
        row.floorStage === 'PENDING' &&
        phoiDay != null &&
        daysBetween(board.today, phoiDay) <= 0 &&
        phoi?.status !== 'DONE';
      if (waiting) notStarted += 1;
      // M4: tới ngày bắt đầu Đóng gói mà chưa đóng thùng nào (chỉ khi biết số đóng gói và có việc đóng gói).
      const dong = cellOf(row, 'DONG_GOI');
      const packWaiting =
        row.packagingStart != null &&
        daysBetween(board.today, row.packagingStart) <= 0 &&
        dong != null &&
        dong.need !== null &&
        dong.need > 0 &&
        (dong.done ?? 0) === 0;
      if (packWaiting) packagingNotStarted += 1;
      if (bad.length === 0 && !waiting && !packWaiting) continue;
      const parts = bad.map((m) => `${m.label} ${lateText(m.daysLeft!)}`);
      if (packWaiting) parts.unshift('chưa bắt đầu Đóng gói');
      if (waiting) parts.unshift('chưa bấm Bắt đầu');
      // Mã lệnh hiển thị (số LSX, `loadLenhDisplayCodes` ở Bảng mốc) - rơi về mã PI khi chưa có LSX.
      lines.push(`${row.displayCode || row.piCode} · ${row.skuCode}: ${parts.join(', ')}`);
    }
    lines.push(...lowOutput.map((a) => a.message));
    if (late + dueSoon + notStarted + packagingNotStarted + lowOutput.length === 0) return null;
    return {
      late,
      dueSoon,
      notStarted,
      lines: joinLines(lines),
      packagingNotStarted,
      lowOutput: lowOutput.length,
    };
  }
}
