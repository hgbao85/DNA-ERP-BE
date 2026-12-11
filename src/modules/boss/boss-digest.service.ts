import {
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { VN_OFFSET_MS, vnDayKey } from '../../common/utils/floor-stats.util';
import { findBossDigestRecipientIds } from '../../common/utils/boss-digest-recipients.util';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  DigestItemView,
  buildBossDigestContent,
  digestSinceLabel,
} from './boss-digest-content.util';
import { BossOverviewService } from './boss-overview.service';

/** Tin sáng gửi từ giờ này (giờ VN) trở đi, 1 lần / ngày / người. */
export const BOSS_DIGEST_HOUR_VN = 7;
const CHECK_INTERVAL_MS = 10 * 60_000;
/** Lần kiểm đầu sau khi máy chủ lên - chờ app ổn định, không chen vào lúc deploy / khởi động. */
const FIRST_DELAY_MS = 60_000;
/** Dựng tin sáng lỗi thì thử lại sau chừng này (không dựng lại mỗi 10 phút). */
export const BOSS_DIGEST_RETRY_MS = 60 * 60_000;
/** Khoá advisory riêng của tin sáng Giám đốc - chung cho lượt hẹn giờ và nút gửi lại của Admin. */
export const BOSS_DIGEST_LOCK_KEY = 'boss-digest';
const TX_TIMEOUT_MS = 2 * 60_000;

const DIGEST_ENTITY_ID = 'boss-digest';
const FAILED_ENTITY_ID = 'boss-digest-failed';
const DIGEST_TYPE = 'MORNING_BOSS_DIGEST';
const DIGEST_ENTITY_TYPE = 'MORNING_DIGEST';

export interface BossDigestResult {
  /** false = lượt khác đang giữ khoá `boss-digest`, lượt này bỏ qua (chưa làm gì). */
  locked: boolean;
  dayKey: string;
  /** Số người nhận được tin trong lần chạy này. */
  recipients: number;
  /** Số mục "để biết" đã gom hôm nay (digestKey = ngày). */
  itemCount: number;
  sent: boolean;
  reason: string | null;
}

export interface BossDigestResendResult {
  dayKey: string;
  recipients: number;
  itemCount: number;
  sent: boolean;
  reason: string | null;
}

export interface BossDigestBuildOptions {
  now?: Date;
  /** true = Admin gửi lại: dựng lại toàn bộ cho mọi người nhận và ghi đè tin hôm nay. */
  overwrite?: boolean;
}

export function bossDigestHourVn(d: Date): number {
  return new Date(d.getTime() + VN_OFFSET_MS).getUTCHours();
}

/**
 * Tin 7 giờ sáng của Giám đốc (gói màn Sếp 10/12/2026, việc 4 phần DỰNG + GỬI). Tách khỏi `DailyJobsService` (không phụ thuộc Bảng
 * mốc, không đổi constructor của nó). Hẹn giờ 10 phút / lần, tắt khi `NODE_ENV=test` / `DAILY_JOBS=off` như các tác vụ sáng khác.
 *
 * Mỗi lượt chạy trong 1 transaction có khoá advisory `boss-digest` (lấy không được thì bỏ lượt). Từ 07:00 giờ VN:
 *  1. Hôm nay chưa có lượt gom (`boss_digest_runs`): chọn mục hàng chờ chưa gom, tạo trước giờ chạy, `FOR UPDATE SKIP LOCKED`, gán
 *     `digestKey` = ngày VN + `digestedAt`, ghi `BossDigestRun`. Mục ghi SAU lượt gom thì vào lượt hôm sau.
 *  2. Mỗi người nhận chưa có tin hôm nay (dedupeKey `MORNING_BOSS_DIGEST:<ngày>:<userId>`): dựng nội dung từ `BossOverviewService` +
 *     mọi mục `digestKey` = ngày; tạo tin trong cùng transaction. Nhờ vậy mọi Giám đốc (kể cả tài khoản tạo sau) và lần gửi lại đều
 *     có đủ cùng các mục.
 *  3. Cả 4 phần rỗng -> không gửi (vẫn ghi lượt gom, `sent = false`).
 * Lỗi: transaction huỷ (mục không bị đánh dấu, không mất), Admin nhận MORNING_BOSS_DIGEST_FAILED (1 tin / ngày), thử lại sau 60 phút;
 * gửi được thì tin lỗi tự đóng. Đường làm bù: `resend()` (route `POST /boss/digest/resend`, chỉ Admin).
 */
@Injectable()
export class BossDigestService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BossDigestService.name);
  private interval: NodeJS.Timeout | null = null;
  private first: NodeJS.Timeout | null = null;
  private running = false;
  /** Lượt dựng vừa lỗi: không thử lại trước mốc này (khởi động lại thì quên - thử lại ngay là chấp nhận được). */
  private retryAfter: Date | null = null;

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly notifications: NotificationsService,
    private readonly overview: BossOverviewService,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || process.env.DAILY_JOBS === 'off') return;
    this.first = setTimeout(() => void this.runOnce(), FIRST_DELAY_MS);
    this.interval = setInterval(() => void this.runOnce(), CHECK_INTERVAL_MS);
    this.first.unref();
    this.interval.unref();
  }

  onModuleDestroy(): void {
    if (this.first) clearTimeout(this.first);
    if (this.interval) clearInterval(this.interval);
  }

  /** Lượt hẹn giờ. Không bao giờ ném: lỗi được báo Admin + ghi log. Test gọi thẳng với giờ giả. */
  async runOnce(now: Date = new Date()): Promise<BossDigestResult | null> {
    if (this.running) return null;
    if (bossDigestHourVn(now) < BOSS_DIGEST_HOUR_VN) return null;
    if (this.retryAfter && now.getTime() < this.retryAfter.getTime()) return null;
    this.running = true;
    const dayKey = vnDayKey(now);
    try {
      const result = await this.buildAndSend(dayKey, { now });
      this.retryAfter = null;
      if (result.locked) await this.closeFailedNotice();
      return result;
    } catch (err) {
      const reason = (err as Error).message;
      this.logger.error(`Tin sáng Giám đốc lỗi: ${reason}`);
      this.retryAfter = new Date(now.getTime() + BOSS_DIGEST_RETRY_MS);
      await this.reportFailure(dayKey, reason);
      return null;
    } finally {
      this.running = false;
    }
  }

  /** Đường làm bù của Admin: dựng lại TOÀN BỘ tin hôm nay cho mọi người nhận (ghi đè, không ra tin thứ 2). */
  async resend(now: Date = new Date()): Promise<BossDigestResendResult> {
    const dayKey = vnDayKey(now);
    let result: BossDigestResult;
    try {
      result = await this.buildAndSend(dayKey, { now, overwrite: true });
    } catch (err) {
      throw new InternalServerErrorException(
        `Không gửi lại được tin sáng Giám đốc: ${(err as Error).message}`,
      );
    }
    if (!result.locked) {
      throw new ConflictException('Tin sáng Giám đốc đang được dựng - thử lại sau 1 phút');
    }
    if (result.sent) this.retryAfter = null;
    await this.closeFailedNotice();
    return {
      dayKey: result.dayKey,
      recipients: result.recipients,
      itemCount: result.itemCount,
      sent: result.sent,
      reason: result.reason,
    };
  }

  /**
   * Gom + dựng + gửi cho ngày `dayKey` trong 1 transaction giữ khoá `boss-digest`. `locked = false` khi khoá đang bận. Ném lỗi (đã
   * rollback hết) cho nơi gọi báo Admin.
   */
  async buildAndSend(dayKey: string, opts: BossDigestBuildOptions = {}): Promise<BossDigestResult> {
    const now = opts.now ?? new Date();
    return this.prisma.$transaction(
      async (tx) => {
        const [{ locked }] = await tx.$queryRaw<{ locked: boolean }[]>`
          SELECT pg_try_advisory_xact_lock(hashtext(${BOSS_DIGEST_LOCK_KEY})::bigint) AS locked`;
        if (!locked) {
          return { locked: false, dayKey, recipients: 0, itemCount: 0, sent: false, reason: null };
        }
        return this.buildInTx(tx, dayKey, now, opts.overwrite === true);
      },
      { timeout: TX_TIMEOUT_MS, maxWait: 10_000 },
    );
  }

  private async buildInTx(
    tx: PrismaTx,
    dayKey: string,
    now: Date,
    overwrite: boolean,
  ): Promise<BossDigestResult> {
    const base = { locked: true, dayKey };
    const recipientIds = await findBossDigestRecipientIds(tx);
    // Chưa có tài khoản nhận thì KHÔNG gom: mục vẫn chờ, tài khoản tạo sau nhận đủ ở lượt kế.
    if (recipientIds.length === 0) {
      return {
        ...base,
        recipients: 0,
        itemCount: 0,
        sent: false,
        reason: 'Chưa có tài khoản Giám đốc nhận tin sáng',
      };
    }

    let run = await tx.bossDigestRun.findUnique({ where: { dayKey } });
    if (!run) {
      const picked = await tx.$queryRaw<{ id: bigint }[]>`
        SELECT "id" FROM "boss_digest_items"
        WHERE "digestKey" IS NULL AND "createdAt" <= ${now}
        FOR UPDATE SKIP LOCKED`;
      if (picked.length > 0) {
        await tx.bossDigestItem.updateMany({
          where: { id: { in: picked.map((r) => r.id) } },
          data: { digestKey: dayKey, digestedAt: now },
        });
      }
      run = await tx.bossDigestRun.create({
        data: { dayKey, ranAt: now, sent: false, itemCount: picked.length },
      });
    } else if (!run.sent && !overwrite) {
      // Hôm nay đã gom mà không có gì để báo: không dựng lại mỗi 10 phút (việc mới phát sinh vào tin hôm sau).
      return {
        ...base,
        recipients: 0,
        itemCount: run.itemCount,
        sent: false,
        reason: 'Không có gì để báo hôm nay',
      };
    }

    const queued = await tx.bossDigestItem.findMany({
      where: { digestKey: dayKey },
      orderBy: [{ lastAt: 'desc' }, { id: 'desc' }],
    });

    let targets = recipientIds;
    if (!overwrite) {
      const have = await tx.notification.findMany({
        where: { type: DIGEST_TYPE, dedupeKey: { startsWith: `${DIGEST_TYPE}:${dayKey}:` } },
        select: { dedupeKey: true },
      });
      const done = new Set(have.map((n) => n.dedupeKey));
      targets = recipientIds.filter((id) => !done.has(this.dedupeKeyOf(dayKey, id)));
      if (targets.length === 0) {
        return { ...base, recipients: 0, itemCount: queued.length, sent: run.sent, reason: null };
      }
    }

    const overview = await this.overview.getOverview(now);
    const items = await this.toViews(tx, queued);
    const since = await tx.bossDigestRun.findFirst({
      where: { sent: true, dayKey: { lt: dayKey } },
      orderBy: { dayKey: 'desc' },
      select: { ranAt: true },
    });
    const content = buildBossDigestContent(overview, items, digestSinceLabel(since?.ranAt ?? null));
    if (content.empty) {
      await tx.bossDigestRun.update({ where: { dayKey }, data: { itemCount: queued.length } });
      return {
        ...base,
        recipients: 0,
        itemCount: queued.length,
        sent: false,
        reason: 'Không có gì để báo hôm nay',
      };
    }

    // Tin các ngày trước tự đóng khi có tin mới; tin hôm nay (gửi lại) giữ mở để emit ghi đè, không ra tin thứ 2.
    await tx.notificationRecipient.updateMany({
      where: {
        resolvedAt: null,
        notification: {
          type: DIGEST_TYPE,
          NOT: { dedupeKey: { startsWith: `${DIGEST_TYPE}:${dayKey}:` } },
        },
      },
      data: { resolvedAt: now },
    });
    for (const userId of targets) {
      await this.notifications.emit(DIGEST_TYPE, {
        entityId: DIGEST_ENTITY_ID,
        dedupeKey: this.dedupeKeyOf(dayKey, userId),
        params: {
          summary: content.summary,
          lines: content.lines,
          recipientIds: [userId],
        },
        tx,
      });
    }
    await tx.bossDigestRun.update({
      where: { dayKey },
      data: { sent: true, itemCount: queued.length },
    });
    return {
      ...base,
      recipients: targets.length,
      itemCount: queued.length,
      sent: true,
      reason: null,
    };
  }

  private dedupeKeyOf(dayKey: string, userId: string): string {
    return `${DIGEST_TYPE}:${dayKey}:${userId}`;
  }

  /**
   * Mục hàng chờ -> dạng hiện trong tin. PURCHASE_DEMAND_DROPPED: người mua đã xử lý xong tin gốc (không còn người nhận nào còn mở
   * trên tin cùng dedupeKey) thì vẫn nêu, ghi thêm "(người mua đã xử lý)" (Q10 = a).
   */
  private async toViews(
    tx: PrismaTx,
    queued: { type: string; dedupeKey: string; title: string; lastAt: Date }[],
  ): Promise<DigestItemView[]> {
    const dropKeys = queued
      .filter((q) => q.type === 'PURCHASE_DEMAND_DROPPED')
      .map((q) => q.dedupeKey);
    const handled = new Set<string>();
    if (dropKeys.length > 0) {
      const notes = await tx.notification.findMany({
        where: { type: 'PURCHASE_DEMAND_DROPPED', dedupeKey: { in: dropKeys } },
        select: { dedupeKey: true, recipients: { select: { resolvedAt: true } } },
      });
      const open = new Set<string>();
      const seen = new Set<string>();
      for (const n of notes) {
        if (!n.dedupeKey) continue;
        seen.add(n.dedupeKey);
        if (n.recipients.some((r) => r.resolvedAt === null)) open.add(n.dedupeKey);
      }
      for (const k of seen) if (!open.has(k)) handled.add(k);
    }
    return queued.map((q) => ({
      type: q.type,
      title: q.title,
      lastAt: q.lastAt,
      handled: q.type === 'PURCHASE_DEMAND_DROPPED' ? handled.has(q.dedupeKey) : undefined,
    }));
  }

  private async reportFailure(dayKey: string, reason: string): Promise<void> {
    try {
      await this.notifications.emit('MORNING_BOSS_DIGEST_FAILED', {
        entityId: FAILED_ENTITY_ID,
        dedupeKey: `MORNING_BOSS_DIGEST_FAILED:${dayKey}`,
        params: { reason },
      });
    } catch (err) {
      this.logger.error(`Tin sáng Giám đốc - không báo được cho Admin: ${(err as Error).message}`);
    }
  }

  /** Gửi được (hoặc không có gì để gửi) thì đóng tin lỗi còn mở - không dựa vào biến nhớ (máy chủ khởi động lại giữa ngày). */
  private async closeFailedNotice(): Promise<void> {
    try {
      await this.notifications.resolve({
        entityType: DIGEST_ENTITY_TYPE,
        entityId: FAILED_ENTITY_ID,
        types: ['MORNING_BOSS_DIGEST_FAILED'],
      });
    } catch (err) {
      this.logger.error(
        `Tin sáng Giám đốc - không đóng được thông báo lỗi: ${(err as Error).message}`,
      );
    }
  }
}
