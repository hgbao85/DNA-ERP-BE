import { BadRequestException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { ClsService } from 'nestjs-cls';
import {
  AuditAction,
  NotificationAudience,
  NotificationCategory,
  NotificationSeverity,
  Prisma,
  PrismaClient,
} from '../../generated/prisma/client';
import { PaginationMetaDto, Paginated } from '../../common/dto/paginated-response.dto';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { BUSINESS_ROLES } from '../../common/constants/roles.constant';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { writeAuditLog } from '../../prisma/extensions/audit-log.extension';
import {
  assertSameIdempotentRequest,
  IdempotencyKeyInUseException,
  lockIdempotencyKey,
} from '../../common/utils/idempotency.util';
import { findBossDigestRecipientIds } from '../../common/utils/boss-digest-recipients.util';
import { vnDayKey } from '../../common/utils/floor-stats.util';
import { loadLenhDisplayCodes } from '../../common/utils/lenh-code.util';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { AnnouncementResponseDto } from './dto/announcement-response.dto';
import { CreateNotificationDto } from './dto/create-notification.dto';
import { ListNotificationsQueryDto } from './dto/list-notifications-query.dto';
import { NotificationResponseDto } from './dto/notification-response.dto';
import { UnreadCountResponseDto } from './dto/unread-count-response.dto';
import { enqueueBossDigestItem } from './boss-digest-queue.util';
import { isManualResolveType } from './notification-manual-resolve';
import { NotificationLink, NotificationType, NOTIFICATION_TYPES } from './notification-types';
import { RecipientResolverService } from './recipient-resolver.service';
import { RealtimeService } from '../../realtime/realtime.service';
import {
  NotificationChangedPayload,
  NotificationCreatedPayload,
} from '../../realtime/realtime.contract';

type NotificationRow = Prisma.NotificationGetPayload<Record<string, never>>;
type RecipientRow = Prisma.NotificationRecipientGetPayload<Record<string, never>>;

export interface EmitNotificationOptions {
  /** Đối tượng nghiệp vụ gắn với sự kiện - dùng cho resolve() và để FE nhóm/link. Bỏ trống nếu
   *  sự kiện không gắn với 1 bản ghi cụ thể nào. */
  entityId?: string;
  /** Người gây ra sự kiện - loại khỏi người nhận trừ khi type khai `notifyActor`. */
  actorId?: string | null;
  /** Dữ liệu truyền cho `title()/message()/link()/recipients()` của type, đồng thời lưu vào
   *  `Notification.data` để FE hiển thị thêm nếu cần. */
  params?: Record<string, unknown>;
  /** "{type}:{entityId}" thường dùng - truyền tường minh vì có type cần gộp theo entity CHA (vd
   *  theo productionOrderId) thay vì theo entityId của chính dòng vừa tạo. */
  dedupeKey?: string;
  /** Emit trong CÙNG transaction với thay đổi nghiệp vụ - không bao giờ "đã duyệt mà không báo"
   *  hoặc "báo mà rollback" (mục 5.3 changelog 2026-09-25). Bỏ trống cho luồng best-effort ngoài
   *  request (vd solver cắt sắt chạy nền). */
  tx?: PrismaTx;
  /** Chỉ cho loại mà mỗi người nhận có phần việc riêng (26/12/2026): lượt gộp mở lại phần đã đóng của đúng người nhận lần này,
   *  và chỉ bật "chưa đọc" / phát realtime cho họ. Bỏ trống = gộp như cũ. */
  reopenResolved?: boolean;
}

export interface ResolveNotificationCriteria {
  entityType: string;
  entityId: string;
  /** Chỉ đóng các type này - bỏ trống = đóng mọi ACTION_REQUIRED đang mở của đối tượng. */
  types?: NotificationType[];
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly recipientResolver: RecipientResolverService,
    private readonly realtime: RealtimeService,
    private readonly cls: ClsService<AppClsStore>,
  ) {}

  // ─── Sự kiện nghiệp vụ (gọi từ các service khác, vd CuttingProposalsService) ──────────────────

  /**
   * Phát 1 sự kiện theo `type` đã khai trong NOTIFICATION_TYPES - tự tính người nhận, tự render
   * title/message/link, tự gộp (dedupe) nếu trùng sự kiện chưa xử lý xong. Không throw ra ngoài vì
   * lỗi tính toán tiêu chí người nhận (log + bỏ qua) - GHI CHÚ: lỗi ghi DB (create/update) vẫn ném
   * ra bình thường để caller tự quyết định best-effort (try/catch) hay để vỡ transaction.
   */
  /** Các loại thông báo đổi mã PI -> số LSX (mã lệnh) khi hiển thị, cho cả Mua hàng/Kho lẫn Kế hoạch/Sản xuất. Chỉ đổi khi
   *  `params.piCode` bắt đầu "PI-". Link + data giữ mã PI (focus=PI_CODE:... phải đúng mã PI). */
  private static readonly LENH_CODE_TYPES: ReadonlySet<string> = new Set([
    'PURCHASE_PROPOSAL_CREATED',
    'PURCHASE_PROPOSAL_READY_TO_RECEIVE',
    'PURCHASE_PROPOSAL_APPROVED',
    'PURCHASE_PROPOSAL_ITEM_RECEIVED',
    'PURCHASE_PROPOSAL_PURCHASED',
    'PURCHASE_DEMAND_DROPPED',
    'STEEL_ISSUE_TO_PHOI',
    'STEEL_ISSUE_RECEIVED_MISMATCH',
    'MATERIAL_ISSUE_TO_TEAM',
    'MATERIAL_YIELD_ISSUE_TO_PHOI',
    'MATERIAL_YIELD_RECIPE_ISSUE_TO_PHOI',
    'PACKAGING_ISSUE_CREATED',
    'PI_PRODUCTION_ORDER_FAILED',
    'NON_STEEL_PURCHASE_FAILED',
    'PRESOLVED_CUTTING_APPROVE_FAILED',
    'FLOOR_STAGE_COMPLETE',
    'FLOOR_PHOI_DONE',
    'CUT_ORDER_PULLED',
    'CUT_PULL_STEEL_TO_ISSUE',
    'PI_ITEM_DEADLINE_CHANGED',
    'PRODUCTION_ORDER_FLOOR_FINISHED',
    'MATERIAL_YIELD_STEP_BUNDLE_TO_KCS',
    'CUT_BUNDLE_TO_KCS',
    'BATCH_TO_KCS',
    'QC_FAILED',
    'QC_PASSED',
    'SEGMENT_OVERAGE_REPORTED',
    // WAREHOUSE_TRANSFER_*: tham số chính là `code` (mã phiếu CK); 05/12/2026 thêm `piCode` tuỳ chọn (E05) nên 2 loại này vào set bên dưới.
    'TRANSFER_CHECK_DEFECT_FOUND',
    'PI_ITEM_PACKAGING_COMPLETE',
    'PI_ITEM_READY_TO_FINISH',
    'PIECES_TO_PAINT_PENDING',
    'DELIVERY_AT_RISK',
    'PURCHASE_ORDER_QTY_RESET',
    // 13/11/2026 (sót sau tổng duyệt 11/11): các loại dưới cũng đưa mã PI vào tiêu đề / nội dung.
    'PRODUCTION_ORDER_FLOOR_STARTED',
    'PRODUCTION_ORDER_FLOOR_PAUSED',
    'PRODUCTION_ORDER_FLOOR_RESUMED',
    'PI_WORKSHOP_CHANGED',
    'PI_TIMELINE_NEEDS_REPLAN',
    'PI_CUTTING_RECHECK_REQUIRED',
    // 05/12/2026: 5 loại duyệt / gửi lệnh (params cùng dạng `piCode` = mã PI).
    'PI_SENT_TO_QLSX',
    'PI_SENT_TO_BOSS',
    'PI_APPROVED_BY_BOSS',
    'PI_REJECTED_BY_QLSX',
    'PI_REJECTED_BY_BOSS',
    // 04/12/2026: số mua sắt sai.
    'STEEL_OVER_ISSUED',
    'CUTTING_SOLVE_INTERRUPTED',
    // 05/12/2026 (E05): các loại còn hiện mã PI / mã PO ở tiêu đề. Chỉ đổi khi `piCode` bắt đầu "PI-" và tra được; nơi phát
    // đã truyền sẵn số LSX thì giữ nguyên. BOOKING_SHORT không có trường piCode (câu `lines` do nơi phát dựng) nên chỉ có
    // tác dụng khi nơi phát truyền `piCode`.
    'STAGE_HANDOVER_OVERRIDE',
    'WEAVING_ISSUE_TO_POINT',
    'BOOKING_SHORT',
    'WAREHOUSE_TRANSFER_CREATED',
    'WAREHOUSE_TRANSFER_REJECTED',
  ]);

  private async withLenhCode<T extends object>(
    type: string,
    params: T,
    client: PrismaServiceType | PrismaTx,
  ): Promise<T> {
    const piCode = (params as { piCode?: unknown }).piCode;
    if (
      !NotificationsService.LENH_CODE_TYPES.has(type) ||
      typeof piCode !== 'string' ||
      !piCode.startsWith('PI-')
    ) {
      return params;
    }
    try {
      const pi = await client.productionInvoice.findUnique({
        where: { code: piCode },
        select: { id: true },
      });
      if (!pi) return params;
      const shown = (await loadLenhDisplayCodes(client, [pi.id])).get(pi.id.toString());
      return shown && shown !== piCode ? { ...params, piCode: shown } : params;
    } catch (e) {
      this.logger.warn(`withLenhCode(${type}): ${(e as Error).message} - giữ mã PI`);
      return params;
    }
  }

  async emit(type: NotificationType, options: EmitNotificationOptions = {}): Promise<void> {
    const def = NOTIFICATION_TYPES[type];
    if (!def) {
      this.logger.error(`emit(): không tìm thấy NOTIFICATION_TYPES["${type}"] - bỏ qua.`);
      return;
    }
    const client = options.tx ?? this.prisma;
    const params = options.params ?? {};

    const baseCriteria = def.recipients(params);
    const criteria =
      def.severity === 'CRITICAL'
        ? { ...baseCriteria, roles: [...(baseCriteria.roles ?? []), BUSINESS_ROLES.BOSS] }
        : baseCriteria;
    const excludeUserIds = def.notifyActor || !options.actorId ? [] : [options.actorId];

    const matchedIds = await this.recipientResolver.resolve(criteria, excludeUserIds, options.tx);
    if (matchedIds.length === 0) {
      this.logger.warn(`emit(${type}): không có người nhận nào khớp tiêu chí - bỏ qua.`);
      return;
    }
    // QLSX theo xưởng (2026-11-12): bỏ QLSX đã gắn xưởng khác khỏi thông báo về lệnh. Lỗi tra xưởng thì giữ nguyên người nhận
    // (báo dư còn hơn nuốt mất thông báo).
    let recipientIds = matchedIds;
    try {
      recipientIds = await this.recipientResolver.dropQlsxOfOtherWorkshops(
        matchedIds,
        { entityType: def.entityType, entityId: options.entityId, params },
        options.tx,
      );
    } catch (e) {
      this.logger.warn(`emit(${type}): lọc QLSX theo xưởng lỗi - ${(e as Error).message}`);
    }
    if (recipientIds.length === 0) return;

    // Câu 8 (người B, 07/11): thông báo Mua hàng/Kho hiện SỐ LSX thay mã PI ở tiêu đề/nội dung. Link + data giữ mã PI
    // (focus=PI_CODE:... phải đúng mã PI mới mở được dòng).
    const shown = await this.withLenhCode(type, params, client);
    const title = def.title(shown);
    const message = def.message(shown);
    const link = def.link ? def.link(params) : null;
    const dedupeKey = options.dedupeKey ?? null;

    // Gói màn Sếp (10/12/2026): loại "để biết" (cờ bossDigest) không gửi lẻ cho Giám đốc nhận tin sáng - ghi hàng chờ (SAU bước đổi
    // mã PI -> LSX để mục mang số LSX). Người nhận khác giữ nguyên.
    if ('bossDigest' in def && def.bossDigest === true) {
      recipientIds = await this.divertToBossDigest(type, options, client, recipientIds, {
        entityType: def.entityType,
        title,
        message,
        params,
        dedupeKey,
      });
      if (recipientIds.length === 0) return;
    }

    if (dedupeKey) {
      const existing = await client.notification.findFirst({
        where: { type, dedupeKey, recipients: { some: { resolvedAt: null } } },
        orderBy: { createdAt: 'desc' },
      });
      if (existing) {
        const allRecipientIds = await this.mergeIntoExisting(
          client,
          existing.id,
          { title, message, link, params },
          recipientIds,
          options.reopenResolved,
        );
        if (!options.tx) {
          this.publishCreated(
            { ...existing, title, message, link: link ?? null, createdAt: existing.createdAt },
            allRecipientIds,
            true,
          );
        }
        return;
      }
    }

    const notification = await client.notification.create({
      data: {
        type,
        category: def.category,
        severity: def.severity,
        title,
        message,
        entityType: options.entityId ? def.entityType : null,
        entityId: options.entityId ?? null,
        link: (link ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        data: (params as Prisma.InputJsonValue) ?? Prisma.JsonNull,
        actorId: options.actorId ?? null,
        dedupeKey,
      },
    });
    await client.notificationRecipient.createMany({
      data: recipientIds.map((userId) => ({ notificationId: notification.id, userId })),
    });
    // Realtime CHỈ phát khi ghi không nằm trong transaction của caller: khi đó ghi đã commit ở
    // đây. Không có caller nào truyền tx hiện nay; nếu sau này có, caller phải tự phát sau commit.
    if (!options.tx) {
      this.publishCreated(notification, recipientIds, false);
    }
  }

  /**
   * Loại "để biết" (cờ `bossDigest`): bỏ khỏi `recipientIds` các userId thuộc tập người nhận tin sáng Giám đốc và ghi 1 mục
   * hàng chờ (chỉ khi có ít nhất 1 người như vậy trong danh sách - tức là Giám đốc đáng lẽ nhận tin lẻ). Trả danh sách còn lại.
   * - Có `options.tx`: ghi trong tx đó, lỗi ném ra (làm hỏng transaction của nơi gọi - không để mất mục).
   * - Không `tx`: lỗi KHÔNG nuốt im - log, giữ nguyên người nhận (Giám đốc nhận tin lẻ như cũ: báo dư còn hơn mất) và báo Admin
   *   BOSS_DIGEST_QUEUE_FAILED (1 tin / ngày VN). Lỗi tra người nhận tin sáng xử lý như lỗi ghi hàng chờ.
   */
  private async divertToBossDigest(
    type: NotificationType,
    options: EmitNotificationOptions,
    client: PrismaServiceType | PrismaTx,
    recipientIds: string[],
    content: {
      entityType: string;
      title: string;
      message: string;
      params: Record<string, unknown>;
      dedupeKey: string | null;
    },
  ): Promise<string[]> {
    try {
      const digestIds = new Set(await findBossDigestRecipientIds(client));
      if (!recipientIds.some((id) => digestIds.has(id))) return recipientIds;
      await enqueueBossDigestItem(client, {
        type,
        // Không có dedupeKey (vd STAGE_HANDOVER_OVERRIDE: mỗi lần mở chặn là 1 tin) thì mỗi lần 1 mục riêng, không gộp nhầm.
        dedupeKey: content.dedupeKey ?? `${type}:${options.entityId ?? ''}:${randomUUID()}`,
        entityType: options.entityId ? content.entityType : null,
        entityId: options.entityId ?? null,
        title: content.title,
        message: content.message,
        data: content.params,
        actorId: options.actorId ?? null,
        at: new Date(),
      });
      return recipientIds.filter((id) => !digestIds.has(id));
    } catch (e) {
      if (options.tx) throw e;
      const reason = (e as Error).message;
      this.logger.error(
        `emit(${type}): ghi hàng chờ tin sáng Giám đốc lỗi - gửi lẻ như cũ: ${reason}`,
      );
      try {
        await this.emit('BOSS_DIGEST_QUEUE_FAILED', {
          params: { failedType: type, reason: 'lỗi ghi cơ sở dữ liệu' },
          dedupeKey: `BOSS_DIGEST_QUEUE_FAILED:${vnDayKey(new Date())}`,
        });
      } catch (e2) {
        this.logger.error(
          `Không báo được Admin BOSS_DIGEST_QUEUE_FAILED: ${(e2 as Error).message}`,
        );
      }
      return recipientIds;
    }
  }

  /**
   * Phát thông báo tới room cá nhân của từng người nhận (xem realtime.contract.ts). FE dùng để
   * toast + làm mới badge ngay, không cần chờ chu kỳ poll.
   */
  private publishCreated(
    notification: {
      id: string;
      type: string | null;
      category: string;
      severity: string;
      title: string;
      message: string;
      link: unknown;
      entityType?: string | null;
      entityId?: string | null;
      createdAt: Date;
    },
    recipientIds: string[],
    merged: boolean,
  ): void {
    // Realtime là phần phụ: thông báo đã commit, lỗi dựng payload không được làm hỏng caller.
    try {
      this.realtime.publishNotificationCreated(recipientIds, {
        notificationId: notification.id,
        type: notification.type,
        category: notification.category,
        severity: notification.severity as NotificationCreatedPayload['severity'],
        title: notification.title,
        message: notification.message,
        link: (notification.link ?? null) as NotificationLink | null,
        entityType: notification.entityType ?? null,
        entityId: notification.entityId ?? null,
        merged,
        createdAt: notification.createdAt.toISOString(),
      });
    } catch (error) {
      this.logger.error(
        `Không phát được realtime cho notification ${notification.id}: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Cập nhật nội dung (tiêu đề / nội dung / link / data) của tin ĐANG MỞ theo (type, dedupeKey) mà KHÔNG đánh dấu chưa đọc
   * lại, không thêm người nhận, không phát realtime (khác emit gộp: mergeIntoExisting). Dùng khi chỉ số đếm đổi (vd nhắc
   * chờ lâu 4 -> 6 -> 2) và người đã đọc không cần bị gọi lại. Lọc theo CẢ type lẫn dedupeKey để loại tin khác nhau không
   * dẫm nhau khi dùng chung dedupeKey. Trả false khi không có tin mở (người gọi tự quyết định emit mới).
   */
  async updateOpenContent(
    type: NotificationType,
    dedupeKey: string,
    params: Record<string, unknown>,
    tx?: PrismaTx,
  ): Promise<boolean> {
    const def = NOTIFICATION_TYPES[type];
    if (!def) {
      this.logger.error(
        `updateOpenContent(): không tìm thấy NOTIFICATION_TYPES["${type}"] - bỏ qua.`,
      );
      return false;
    }
    const client = tx ?? this.prisma;
    const existing = await client.notification.findFirst({
      where: { type, dedupeKey, recipients: { some: { resolvedAt: null } } },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    if (!existing) return false;
    const shown = await this.withLenhCode(type, params, client);
    const link = def.link ? def.link(params) : null;
    const content = {
      title: def.title(shown),
      message: def.message(shown),
      data: (params as Prisma.InputJsonValue) ?? Prisma.JsonNull,
    };
    await client.notification.update({
      where: { id: existing.id },
      data: { ...content, link: (link ?? Prisma.JsonNull) as Prisma.InputJsonValue },
    });
    // Mục đang chờ gom tin sáng Giám đốc chép sẵn nội dung lúc emit: sửa theo, không thì sáng hôm sau đọc số cũ (25/12/2026).
    if (def.bossDigest) {
      await client.bossDigestItem.updateMany({
        where: { type, dedupeKey, digestKey: null },
        data: content,
      });
    }
    return true;
  }

  /** Cập nhật 1 dòng Notification đã gộp (dedupe) - đẩy lại CHƯA đọc cho người nhận hiện có (sự
   *  kiện vừa tái diễn) + fan-out thêm cho người nhận mới nếu lần này khớp thêm ai đó chưa từng
   *  nhận (hiếm, vd đổi role giữa 2 lần solver chạy). Trả về TOÀN BỘ người nhận sau khi gộp để
   *  phát realtime. */
  private async mergeIntoExisting(
    client: PrismaServiceType | PrismaTx,
    notificationId: string,
    content: {
      title: string;
      message: string;
      link: NotificationLink | null;
      params: Record<string, unknown>;
    },
    recipientIds: string[],
    reopenResolved = false,
  ): Promise<string[]> {
    await client.notification.update({
      where: { id: notificationId },
      data: {
        title: content.title,
        message: content.message,
        link: (content.link ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        data: (content.params as Prisma.InputJsonValue) ?? Prisma.JsonNull,
      },
    });
    await client.notificationRecipient.updateMany({
      where: { notificationId, ...(reopenResolved ? { userId: { in: recipientIds } } : {}) },
      data: { readAt: null },
    });
    if (reopenResolved) {
      await client.notificationRecipient.updateMany({
        where: { notificationId, userId: { in: recipientIds }, resolvedAt: { not: null } },
        data: { resolvedAt: null },
      });
    }
    const existingRecipients = await client.notificationRecipient.findMany({
      where: { notificationId },
      select: { userId: true },
    });
    const existingIds = new Set(existingRecipients.map((r) => r.userId));
    const newIds = recipientIds.filter((id) => !existingIds.has(id));
    if (newIds.length > 0) {
      await client.notificationRecipient.createMany({
        data: newIds.map((userId) => ({ notificationId, userId })),
      });
    }
    return reopenResolved ? recipientIds : [...existingIds, ...newIds];
  }

  /**
   * Mở lại phần tin của người lại có việc trong thông báo gộp mới nhất theo (type, dedupeKey), kể cả khi cả nhóm đã đóng
   * (26/12/2026). Người nhận tính từ `params` như emit(). Giữ nguyên trạng thái đã đọc; `addMissing` thì thêm cả người chưa từng
   * nhận. Không có thông báo nào thì thôi - không phát tin mới. Nội dung tin do người gọi sửa bằng updateOpenContent().
   */
  async reopenByDedupeKey(
    type: NotificationType,
    dedupeKey: string,
    params: Record<string, unknown>,
    { addMissing }: { addMissing: boolean },
  ): Promise<void> {
    const def = NOTIFICATION_TYPES[type];
    if (!def) {
      this.logger.error(`reopenByDedupeKey(): không tìm thấy NOTIFICATION_TYPES["${type}"].`);
      return;
    }
    const notification = await this.prisma.notification.findFirst({
      where: { type, dedupeKey },
      orderBy: { createdAt: 'desc' },
    });
    if (!notification) return;
    const userIds = await this.recipientResolver.resolve(def.recipients(params), []);
    const rows = await this.prisma.notificationRecipient.findMany({
      where: { notificationId: notification.id },
      select: { userId: true, resolvedAt: true },
    });
    const byUser = new Map(rows.map((r) => [r.userId, r]));
    const reopened = userIds.filter((id) => byUser.get(id)?.resolvedAt != null);
    const added = addMissing ? userIds.filter((id) => !byUser.has(id)) : [];
    if (reopened.length > 0) {
      await this.prisma.notificationRecipient.updateMany({
        where: { notificationId: notification.id, userId: { in: reopened } },
        data: { resolvedAt: null },
      });
    }
    if (added.length > 0) {
      await this.prisma.notificationRecipient.createMany({
        data: added.map((userId) => ({ notificationId: notification.id, userId })),
      });
    }
    const changed = [...reopened, ...added];
    if (changed.length === 0) return;
    const shown = await this.withLenhCode(type, params, this.prisma);
    this.publishCreated(
      { ...notification, title: def.title(shown), message: def.message(shown) },
      changed,
      true,
    );
  }

  /**
   * Đóng (resolve) mọi thông báo ACTION_REQUIRED còn mở của 1 đối tượng - gọi khi đối tượng đó rời
   * trạng thái "cần xử lý" (vd ai đó đã duyệt/từ chối/nhận hàng). Không throw nếu không có gì để
   * đóng - no-op an toàn để gọi ở MỌI transition mà không cần biết trước có thông báo hay không.
   */
  async resolve(criteria: ResolveNotificationCriteria, tx?: PrismaTx): Promise<void> {
    const client = tx ?? this.prisma;
    const where = {
      resolvedAt: null,
      notification: {
        entityType: criteria.entityType,
        entityId: criteria.entityId,
        ...(criteria.types ? { type: { in: criteria.types } } : {}),
      },
    };
    // Đọc người nhận đang mở TRƯỚC khi đóng để báo đúng từng người (realtime). Không có tx -> ghi đã commit.
    const open = await client.notificationRecipient.findMany({
      where,
      select: { userId: true, notificationId: true },
    });
    await client.notificationRecipient.updateMany({ where, data: { resolvedAt: new Date() } });
    if (!tx && open.length > 0) {
      const byUser = new Map<string, Set<string>>();
      for (const row of open) {
        const set = byUser.get(row.userId) ?? new Set<string>();
        set.add(row.notificationId);
        byUser.set(row.userId, set);
      }
      for (const [userId, ids] of byUser) {
        this.publishChanged([userId], 'RESOLVED', [...ids]);
      }
    }
  }

  /**
   * Đóng mọi người nhận còn mở của thông báo có đúng (type, dedupeKey). Không có thông báo khớp thì không lỗi.
   * Không có `tx` thì báo realtime RESOLVED như resolve(); có `tx` thì caller tự lo (ghi chưa commit).
   */
  async resolveByDedupeKey(
    type: NotificationType,
    dedupeKey: string,
    tx?: PrismaTx,
  ): Promise<void> {
    const client = tx ?? this.prisma;
    const where = { resolvedAt: null, notification: { type, dedupeKey } };
    const open = await client.notificationRecipient.findMany({
      where,
      select: { userId: true, notificationId: true },
    });
    if (open.length === 0) return;
    await client.notificationRecipient.updateMany({ where, data: { resolvedAt: new Date() } });
    if (!tx) this.publishResolved(open);
  }

  /**
   * Như resolveByDedupeKey nhưng GIỮ tin cho `keepUserIds`: chỉ đóng phần của người không còn việc trong tin gộp (26/12/2026).
   */
  async resolveByDedupeKeyExcept(
    type: NotificationType,
    dedupeKey: string,
    keepUserIds: string[],
  ): Promise<void> {
    const where = {
      resolvedAt: null,
      userId: { notIn: keepUserIds },
      notification: { type, dedupeKey },
    };
    const open = await this.prisma.notificationRecipient.findMany({
      where,
      select: { userId: true, notificationId: true },
    });
    if (open.length === 0) return;
    await this.prisma.notificationRecipient.updateMany({ where, data: { resolvedAt: new Date() } });
    this.publishResolved(open);
  }

  private publishResolved(open: Array<{ userId: string; notificationId: string }>): void {
    const byUser = new Map<string, Set<string>>();
    for (const row of open) {
      const set = byUser.get(row.userId) ?? new Set<string>();
      set.add(row.notificationId);
      byUser.set(row.userId, set);
    }
    for (const [userId, ids] of byUser) {
      this.publishChanged([userId], 'RESOLVED', [...ids]);
    }
  }

  /**
   * Người nhận đóng TAY 1 thông báo "cần xử lý" (chỉ các loại trong MANUAL_RESOLVE_TYPES). Đóng cho MỌI người nhận
   * còn mở (việc là của cả nhóm), ghi audit, trả DTO của chính người gọi. Gọi lại khi đã đóng: vẫn trả DTO, không
   * đổi mốc đóng, không ghi audit lần nữa.
   */
  async manualResolve(notificationId: string, userId: string): Promise<NotificationResponseDto> {
    const recipient = await this.prisma.notificationRecipient.findUnique({
      where: { notificationId_userId: { notificationId, userId } },
      include: { notification: true },
    });
    if (!recipient) throw new NotFoundException('Không tìm thấy thông báo');
    if (!isManualResolveType(recipient.notification.type)) {
      throw new BadRequestException('Thông báo này tự đóng khi việc xong, không đóng tay được');
    }

    const where = { notificationId, resolvedAt: null };
    const closed = await this.prisma.$transaction(async (tx) => {
      const open = await tx.notificationRecipient.findMany({
        where,
        select: { userId: true, notificationId: true },
      });
      if (open.length === 0) return open;
      await tx.notificationRecipient.updateMany({ where, data: { resolvedAt: new Date() } });
      await writeAuditLog(tx as unknown as Pick<PrismaClient, 'auditLog'>, this.cls, {
        action: AuditAction.UPDATE,
        tableName: 'Notification',
        recordId: notificationId,
        newValue: {
          event: 'manual-resolve',
          type: recipient.notification.type,
          resolvedBy: userId,
          closedRecipients: open.length,
        },
      });
      return open;
    });
    this.publishResolved(closed);

    const fresh = await this.prisma.notificationRecipient.findUnique({
      where: { notificationId_userId: { notificationId, userId } },
      include: { notification: true },
    });
    const row = fresh ?? recipient;
    return this.toResponseDto(row.notification, row);
  }

  /** Báo đổi trạng thái thông báo tới các tab/thiết bị của người dùng (room user:<id>). */
  private publishChanged(
    userIds: string[],
    action: NotificationChangedPayload['action'],
    notificationIds: string[],
  ): void {
    try {
      this.realtime.publishNotificationChanged(userIds, { action, notificationIds });
    } catch (error) {
      this.logger.error(
        `Không phát được notification.changed (${action}): ${(error as Error).message}`,
      );
    }
  }

  // ─── Announcement (admin phát cho cả nhóm) ────────────────────────────────────────────────────

  /**
   * Phát thông báo chung. `idempotencyKey` tuỳ chọn (20/11/2026, T1-9): có khoá thì bấm Gửi lại không tạo
   * bản thứ 2 và không phát realtime lại. create + createMany luôn cùng 1 transaction; realtime chỉ phát
   * sau commit và chỉ khi vừa tạo mới.
   */
  async createAnnouncement(
    dto: CreateNotificationDto,
    createdBy: string,
    idempotencyKey?: string,
  ): Promise<NotificationResponseDto> {
    const incoming = {
      category: NotificationCategory.ANNOUNCEMENT,
      title: dto.title,
      message: dto.message,
      audience: dto.audience,
      createdBy,
    };
    if (idempotencyKey) {
      const prev = await this.prisma.notification.findUnique({ where: { idempotencyKey } });
      if (prev) {
        assertSameIdempotentRequest(this.announcementFingerprint(prev), incoming);
        return this.toResponseDto(prev, null);
      }
    }
    const criteria =
      dto.audience === NotificationAudience.ALL
        ? { allActiveUsers: true }
        : { roles: [dto.audience as string] };
    const recipientIds = await this.recipientResolver.resolve(criteria, []);

    let created: { notification: NotificationRow; isNew: boolean };
    try {
      created = await this.prisma.$transaction(
        async (tx) => {
          if (idempotencyKey) {
            await lockIdempotencyKey(tx, 'notifications', idempotencyKey);
            const again = await tx.notification.findUnique({ where: { idempotencyKey } });
            if (again) {
              assertSameIdempotentRequest(this.announcementFingerprint(again), incoming);
              return { notification: again, isNew: false };
            }
          }
          const notification = await tx.notification.create({
            data: {
              category: NotificationCategory.ANNOUNCEMENT,
              severity: NotificationSeverity.INFO,
              title: dto.title,
              message: dto.message,
              audience: dto.audience,
              createdBy,
              ...(idempotencyKey ? { idempotencyKey } : {}),
            },
          });
          if (recipientIds.length > 0) {
            await tx.notificationRecipient.createMany({
              data: recipientIds.map((userId) => ({ notificationId: notification.id, userId })),
            });
          }
          return { notification, isNew: true };
        },
        { timeout: 20000 },
      );
    } catch (e) {
      // Chốt cuối: unique index thắng khi 2 bản trùng lọt qua try-lock.
      if (
        idempotencyKey &&
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        throw new IdempotencyKeyInUseException();
      }
      throw e;
    }
    if (created.isNew && recipientIds.length > 0) {
      this.publishCreated(created.notification, recipientIds, false);
    }
    return this.toResponseDto(created.notification, null);
  }

  private announcementFingerprint(n: NotificationRow) {
    return {
      category: n.category,
      title: n.title,
      message: n.message,
      audience: n.audience,
      createdBy: n.createdBy,
    };
  }

  /** Admin xem lại mọi thông báo chung đã phát + tỉ lệ đã đọc - KHÔNG lọc theo audience của người
   *  gọi (khác hành vi cũ của findAllForUser, xem changelog mục 2.2 "vấn đề P.admin-tu-tao"). */
  async findSentAnnouncements(
    query: PaginationQueryDto,
  ): Promise<Paginated<AnnouncementResponseDto>> {
    const where: Prisma.NotificationWhereInput = { category: NotificationCategory.ANNOUNCEMENT };
    const [rows, total] = await Promise.all([
      this.prisma.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: query.skip,
        take: query.limit,
        include: { _count: { select: { recipients: true } } },
      }),
      this.prisma.notification.count({ where }),
    ]);

    const ids = rows.map((r) => r.id);
    const readCounts = ids.length
      ? await this.prisma.notificationRecipient.groupBy({
          by: ['notificationId'],
          where: { notificationId: { in: ids }, readAt: { not: null } },
          _count: { _all: true },
        })
      : [];
    const readCountById = new Map(readCounts.map((r) => [r.notificationId, r._count._all]));

    return {
      data: rows.map(
        (n) =>
          new AnnouncementResponseDto({
            id: n.id,
            title: n.title,
            message: n.message,
            audience: n.audience,
            createdBy: n.createdBy,
            createdAt: n.createdAt,
            recipientCount: n._count.recipients,
            readCount: readCountById.get(n.id) ?? 0,
          }),
      ),
      meta: new PaginationMetaDto(query.page, query.limit, total),
    };
  }

  // ─── Người dùng cuối - thông báo của CHÍNH mình ────────────────────────────────────────────────

  /**
   * Danh sách thông báo của người gọi, mới nhất trước. Luôn sắp theo `createdAt` của Notification -
   * KHÔNG dùng `query.sortBy` tuỳ ý (khác `paginate()` dùng chung của các module khác): thứ tự thời
   * gian là điều duy nhất có ý nghĩa ở đây, và nhận field lạ từ client sẽ ném lỗi Prisma 500 (lỗ hổng
   * đã biết của PaginationQueryDto.sortBy, xem changelog 2026-09-25 mục 2.1).
   */
  /**
   * Điều kiện của tab "Cần xử lý" (view=action) - 1 chỗ cho cả danh sách lẫn `actionCount` của unread-count để không lệch:
   * chưa đóng, và việc phải làm thật = ACTION_REQUIRED, HOẶC loại khác mức WARNING/CRITICAL mà CHƯA đọc.
   * (Chưa lưu trữ do caller thêm `archivedAt: null`.)
   */
  static actionViewWhere(): Prisma.NotificationRecipientWhereInput {
    return {
      resolvedAt: null,
      AND: [
        {
          OR: [
            { notification: { category: NotificationCategory.ACTION_REQUIRED } },
            {
              readAt: null,
              notification: {
                category: { not: NotificationCategory.ACTION_REQUIRED },
                severity: { in: [NotificationSeverity.WARNING, NotificationSeverity.CRITICAL] },
              },
            },
          ],
        },
      ],
    };
  }

  async findMyNotifications(
    query: ListNotificationsQueryDto,
    userId: string,
  ): Promise<Paginated<NotificationResponseDto>> {
    // `category` và `search` (kế thừa từ PaginationQueryDto, dùng cho trang "Thông báo của tôi" -
    // xem changelog notification 2026-09-25 mục 20.6) đều lọc trên quan hệ `notification` - gộp
    // chung 1 object thay vì 2 `...(cond ? {notification: ...} : {})` sẽ đè nhau.
    const notificationFilter: Prisma.NotificationWhereInput = {};
    if (query.category) notificationFilter.category = query.category;
    if (query.search?.trim()) {
      const term = query.search.trim();
      notificationFilter.OR = [
        { title: { contains: term, mode: 'insensitive' } },
        { message: { contains: term, mode: 'insensitive' } },
      ];
    }

    const where: Prisma.NotificationRecipientWhereInput = {
      userId,
      archivedAt: null,
      ...(query.status === 'unread' ? { readAt: null } : {}),
      // resolved KHÁC status (đã đọc) - xem doc comment ListNotificationsQueryDto.resolved.
      ...(query.resolved === 'false' ? { resolvedAt: null } : {}),
      ...(query.resolved === 'true' ? { resolvedAt: { not: null } } : {}),
      ...(Object.keys(notificationFilter).length > 0 ? { notification: notificationFilter } : {}),
      ...(query.view === 'action' ? NotificationsService.actionViewWhere() : {}),
    };

    const [rows, total] = await Promise.all([
      this.prisma.notificationRecipient.findMany({
        where,
        include: { notification: true },
        orderBy: { notification: { createdAt: 'desc' } },
        skip: query.skip,
        take: query.limit,
      }),
      this.prisma.notificationRecipient.count({ where }),
    ]);

    return {
      data: rows.map((r) => this.toResponseDto(r.notification, r)),
      meta: new PaginationMetaDto(query.page, query.limit, total),
    };
  }

  async unreadCount(userId: string): Promise<UnreadCountResponseDto> {
    const rows = await this.prisma.notificationRecipient.findMany({
      // resolvedAt: null - việc ĐÃ xử lý xong (ACTION_REQUIRED bị resolve()) không còn đáng để huy hiệu
      // chuông/tab "Cần xử lý" đếm, dù người dùng chưa bấm "đã đọc" (N-2 báo cáo 07/10: boss hiện 14
      // trong khi chỉ 3 mục còn chờ).
      where: { userId, readAt: null, archivedAt: null, resolvedAt: null },
      select: { notification: { select: { category: true } } },
    });
    const byCategory: Record<string, number> = {};
    for (const row of rows) {
      const category = row.notification.category;
      byCategory[category] = (byCategory[category] ?? 0) + 1;
    }
    const actionCount = await this.prisma.notificationRecipient.count({
      where: { userId, archivedAt: null, ...NotificationsService.actionViewWhere() },
    });
    return new UnreadCountResponseDto({ total: rows.length, byCategory, actionCount });
  }

  async markRead(id: string, userId: string): Promise<NotificationResponseDto> {
    const recipient = await this.findRecipientOrThrow(id, userId);
    const updated = recipient.readAt
      ? recipient
      : await this.prisma.notificationRecipient.update({
          where: { notificationId_userId: { notificationId: id, userId } },
          data: { readAt: new Date() },
          include: { notification: true },
        });
    if (!recipient.readAt) this.publishChanged([userId], 'READ', [id]);
    return this.toResponseDto(updated.notification, updated);
  }

  async markAllRead(userId: string, category?: NotificationCategory): Promise<{ count: number }> {
    const result = await this.prisma.notificationRecipient.updateMany({
      where: {
        userId,
        readAt: null,
        ...(category ? { notification: { category } } : {}),
      },
      data: { readAt: new Date() },
    });
    if (result.count > 0) this.publishChanged([userId], 'READ_ALL', []);
    return { count: result.count };
  }

  async archive(id: string, userId: string): Promise<void> {
    await this.findRecipientOrThrow(id, userId);
    await this.prisma.notificationRecipient.update({
      where: { notificationId_userId: { notificationId: id, userId } },
      data: { archivedAt: new Date() },
    });
    this.publishChanged([userId], 'ARCHIVED', [id]);
  }

  private async findRecipientOrThrow(
    notificationId: string,
    userId: string,
  ): Promise<RecipientRow & { notification: NotificationRow }> {
    const recipient = await this.prisma.notificationRecipient.findUnique({
      where: { notificationId_userId: { notificationId, userId } },
      include: { notification: true },
    });
    // Không phân biệt "không tồn tại" với "không phải người nhận" - tránh lộ rằng 1 thông báo có
    // tồn tại nhưng gửi cho người khác.
    if (!recipient) {
      throw new NotFoundException(`Không tìm thấy thông báo ${notificationId}`);
    }
    return recipient;
  }

  private toResponseDto(
    notification: NotificationRow,
    recipient: RecipientRow | null,
  ): NotificationResponseDto {
    return new NotificationResponseDto({
      id: notification.id,
      type: notification.type,
      category: notification.category,
      severity: notification.severity,
      title: notification.title,
      message: notification.message,
      entityType: notification.entityType,
      entityId: notification.entityId,
      link: notification.link as NotificationLink | null,
      data: notification.data,
      actorId: notification.actorId,
      audience: notification.audience,
      createdBy: notification.createdBy,
      createdAt: notification.createdAt,
      isRead: recipient ? recipient.readAt !== null : false,
      isResolved: recipient ? recipient.resolvedAt !== null : false,
      manualResolvable:
        recipient != null &&
        recipient.resolvedAt === null &&
        isManualResolveType(notification.type),
    });
  }
}
