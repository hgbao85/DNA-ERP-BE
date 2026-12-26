// jest's `expect.objectContaining` is typed `any`, which trips no-unsafe-assignment on
// every `toHaveBeenCalledWith(expect.objectContaining({...}))` below - standard jest usage.
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { NotificationAudience } from '../../generated/prisma/client';
import { BUSINESS_ROLES } from '../../common/constants/roles.constant';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { PrismaServiceType } from '../../prisma/prisma.service';
import {
  IdempotencyKeyInUseException,
  IdempotencyKeyReusedException,
} from '../../common/utils/idempotency.util';
import { NotificationsService } from './notifications.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { RecipientResolverService } from './recipient-resolver.service';
import { ListNotificationsQueryDto } from './dto/list-notifications-query.dto';
import { NOTIFICATION_TYPES } from './notification-types';

// 2026-09-26: cutting-proposals chỉ còn ĐÚNG 1 type thật (CUTTING_PROPOSAL_AUTO_APPROVED, severity
// SUCCESS) sau khi bỏ 3 type "không thành công" theo quyết định người dùng (xem
// cutting-proposals.service.ts). Các test dưới đây kiểm CƠ CHẾ chung của emit()/resolve() (CRITICAL
// tự thêm BOSS, dedupe, resolve theo type) - không phải hành vi riêng của cắt sắt - nên đăng ký 2
// type GIẢ chỉ dùng trong file test này, tách khỏi registry nghiệp vụ thật để business đổi/xoá type
// sau này không làm vỡ test hạ tầng ở đây.
const TEST_ACTION_TYPE = 'TEST_ACTION_REQUIRED_TYPE';
const TEST_CRITICAL_TYPE = 'TEST_CRITICAL_ALERT_TYPE';

describe('NotificationsService', () => {
  beforeAll(() => {
    NOTIFICATION_TYPES[TEST_ACTION_TYPE] = {
      category: 'ACTION_REQUIRED',
      severity: 'WARNING',
      entityType: 'TEST_ENTITY',
      title: (p: { poNumber: string }) => `Test cần xử lý ${p.poNumber}`,
      message: (p: { blockReason?: string }) => `Lý do: ${p.blockReason ?? 'không rõ'}`,
      recipients: () => ({ roles: [BUSINESS_ROLES.PRODUCTION_MANAGER] }),
    };
    NOTIFICATION_TYPES[TEST_CRITICAL_TYPE] = {
      category: 'ALERT',
      severity: 'CRITICAL',
      entityType: 'TEST_ENTITY',
      title: (p: { poNumber: string }) => `Test lỗi ${p.poNumber}`,
      message: (p: { errorMessage?: string }) => p.errorMessage ?? 'Lỗi không rõ',
      recipients: () => ({ roles: [BUSINESS_ROLES.PRODUCTION_MANAGER] }),
    };
  });

  afterAll(() => {
    delete NOTIFICATION_TYPES[TEST_ACTION_TYPE];
    delete NOTIFICATION_TYPES[TEST_CRITICAL_TYPE];
  });

  let service: NotificationsService;
  let realtime: {
    publishNotificationCreated: jest.Mock;
    publishNotificationChanged: jest.Mock;
    publishEntityChanged: jest.Mock;
  };
  let prisma: {
    notification: {
      create: jest.Mock;
      update: jest.Mock;
      findFirst: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
      findUnique: jest.Mock;
    };
    $transaction?: jest.Mock;
    $executeRaw: jest.Mock;
    // findBossDigestRecipientIds (loại có cờ bossDigest) - mặc định không có Giám đốc nhận tin sáng.
    user: { findMany: jest.Mock };
    auditLog: { create: jest.Mock };
    notificationRecipient: {
      createMany: jest.Mock;
      updateMany: jest.Mock;
      findMany: jest.Mock;
      findUnique: jest.Mock;
      update: jest.Mock;
      count: jest.Mock;
      groupBy: jest.Mock;
    };
  };
  let recipientResolver: { resolve: jest.Mock; dropQlsxOfOtherWorkshops: jest.Mock };
  let cls: { isActive: jest.Mock; get: jest.Mock; getId: jest.Mock };

  const notification = {
    id: 'notif-1',
    type: 'CUTTING_PROPOSAL_AUTO_APPROVED',
    category: 'RESULT',
    severity: 'SUCCESS',
    title: 'Đề xuất cắt sắt cho PO-1 đã tính xong và tự động duyệt',
    message: 'Đã tự trừ tồn kho...',
    entityType: 'CUTTING_PROPOSAL',
    entityId: '1',
    link: null,
    data: null,
    actorId: null,
    audience: null,
    createdBy: null,
    createdAt: new Date('2026-01-01'),
  };

  const announcement = {
    id: 'notif-2',
    type: null,
    category: 'ANNOUNCEMENT',
    severity: 'INFO',
    title: 'Nghỉ lễ',
    message: 'Công ty nghỉ lễ ngày mai',
    entityType: null,
    entityId: null,
    link: null,
    data: null,
    actorId: null,
    audience: NotificationAudience.ALL,
    createdBy: 'user-boss',
    createdAt: new Date('2026-01-02'),
  };

  beforeEach(() => {
    prisma = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      user: { findMany: jest.fn().mockResolvedValue([]) },
      auditLog: { create: jest.fn() },
      notification: {
        create: jest.fn().mockResolvedValue(notification),
        update: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        findUnique: jest.fn().mockResolvedValue(null),
      },
      notificationRecipient: {
        createMany: jest.fn(),
        updateMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(),
        update: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
        groupBy: jest.fn().mockResolvedValue([]),
      },
    };
    prisma.$transaction = jest.fn((fn: (t: unknown) => Promise<unknown>) => fn(prisma));
    recipientResolver = {
      resolve: jest.fn().mockResolvedValue(['user-1', 'user-2']),
      // Mặc định không lọc theo xưởng - test riêng ở dưới.
      dropQlsxOfOtherWorkshops: jest.fn((ids: string[]) => Promise.resolve(ids)),
    };
    cls = {
      isActive: jest.fn().mockReturnValue(true),
      get: jest.fn().mockReturnValue('user-1'),
      getId: jest.fn().mockReturnValue('corr-1'),
    };
    realtime = {
      publishNotificationCreated: jest.fn(),
      publishNotificationChanged: jest.fn(),
      publishEntityChanged: jest.fn(),
    };
    service = new NotificationsService(
      prisma as unknown as PrismaServiceType,
      recipientResolver as unknown as RecipientResolverService,
      realtime as unknown as RealtimeService,
      cls as unknown as ClsService<AppClsStore>,
    );
  });

  describe('emit', () => {
    describe('loại "để biết" gom vào tin sáng Giám đốc (cờ bossDigest, 10/12/2026)', () => {
      const wsParams = {
        piCode: 'PI-7',
        displayCode: 'MY-313',
        fromWorkshop: 'Phú An',
        toWorkshop: 'Mỹ Yến',
        reason: 'lý do',
        count: 2,
      };

      it('đúng 5 loại mang cờ bossDigest, loại chờ duyệt / CRITICAL thì không', () => {
        const flagged = Object.entries(NOTIFICATION_TYPES)
          .filter(([, d]) => (d as { bossDigest?: boolean }).bossDigest === true)
          .map(([k]) => k)
          .sort();
        expect(flagged).toEqual([
          'CUTTING_WASTE_DEFAULT_CHANGED',
          'PI_WORKSHOP_CHANGED',
          'PLAN_FILE_APPLIED',
          'PURCHASE_DEMAND_DROPPED',
          'STAGE_HANDOVER_OVERRIDE',
        ]);
        for (const [, d] of Object.entries(NOTIFICATION_TYPES)) {
          if ((d as { bossDigest?: boolean }).bossDigest) expect(d.severity).not.toBe('CRITICAL');
        }
      });

      it('bỏ Giám đốc nhận tin sáng khỏi tin lẻ, ghi hàng chờ, người nhận khác giữ nguyên', async () => {
        prisma.user.findMany.mockResolvedValue([{ id: 'user-2' }]);

        await service.emit('PI_WORKSHOP_CHANGED', { entityId: '7', params: wsParams });

        expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
        expect(prisma.notificationRecipient.createMany).toHaveBeenCalledWith({
          data: [{ notificationId: notification.id, userId: 'user-1' }],
        });
      });

      it('chỉ Giám đốc là người nhận (PLAN_FILE_APPLIED): vào hàng chờ, không tạo tin lẻ', async () => {
        recipientResolver.resolve.mockResolvedValue(['boss-1']);
        prisma.user.findMany.mockResolvedValue([{ id: 'boss-1' }]);

        await service.emit('PLAN_FILE_APPLIED', {
          entityId: 'f1',
          params: { lenhCount: 1, skuCount: 2, late: [], actorName: 'A', fileName: 'x.xlsx' },
        });

        expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
        expect(prisma.notification.create).not.toHaveBeenCalled();
      });

      it('BOSS có mfgRole (không thuộc tập tin sáng) vẫn nhận tin lẻ, không ghi hàng chờ', async () => {
        prisma.user.findMany.mockResolvedValue([]);

        await service.emit('PI_WORKSHOP_CHANGED', { entityId: '7', params: wsParams });

        expect(prisma.$executeRaw).not.toHaveBeenCalled();
        expect(prisma.notificationRecipient.createMany).toHaveBeenCalledWith({
          data: [
            { notificationId: notification.id, userId: 'user-1' },
            { notificationId: notification.id, userId: 'user-2' },
          ],
        });
      });

      it('loại không có cờ (PI_SENT_TO_BOSS) không đụng hàng chờ', async () => {
        prisma.user.findMany.mockResolvedValue([{ id: 'user-2' }]);

        await service.emit('PI_SENT_TO_BOSS', {
          entityId: '7',
          params: { piCode: 'PI-7' },
        });

        expect(prisma.$executeRaw).not.toHaveBeenCalled();
        expect(prisma.user.findMany).not.toHaveBeenCalled();
      });

      it('ghi hàng chờ lỗi (không tx): Giám đốc nhận tin lẻ như cũ + Admin nhận BOSS_DIGEST_QUEUE_FAILED', async () => {
        prisma.user.findMany.mockResolvedValue([{ id: 'user-2' }]);
        prisma.$executeRaw.mockRejectedValue(new Error('db down'));

        await expect(
          service.emit('PI_WORKSHOP_CHANGED', { entityId: '7', params: wsParams }),
        ).resolves.toBeUndefined();

        // tin báo Admin phát trước (trong bước ghi hàng chờ), rồi tin lẻ đủ cả user-2
        const createCalls = prisma.notification.create.mock.calls as [
          { data: { type: string; dedupeKey: string | null } },
        ][];
        const types = createCalls.map((c) => c[0].data.type);
        expect(types).toEqual(['BOSS_DIGEST_QUEUE_FAILED', 'PI_WORKSHOP_CHANGED']);
        const recipientCalls = prisma.notificationRecipient.createMany.mock.calls as [
          { data: { userId: string }[] },
        ][];
        expect(recipientCalls[1][0].data.map((d) => d.userId)).toEqual(['user-1', 'user-2']);
        expect(createCalls[0][0].data.dedupeKey).toMatch(
          /^BOSS_DIGEST_QUEUE_FAILED:\d{4}-\d{2}-\d{2}$/,
        );
      });

      it('ghi hàng chờ lỗi khi có tx: ném ra để hỏng transaction của nơi gọi', async () => {
        prisma.user.findMany.mockResolvedValue([{ id: 'user-2' }]);
        const tx = {
          user: prisma.user,
          $executeRaw: jest.fn().mockRejectedValue(new Error('tx lỗi')),
          notification: prisma.notification,
          notificationRecipient: prisma.notificationRecipient,
        };

        await expect(
          service.emit('PI_WORKSHOP_CHANGED', { entityId: '7', params: wsParams, tx: tx as never }),
        ).rejects.toThrow('tx lỗi');
        expect(prisma.notification.create).not.toHaveBeenCalled();
      });
    });

    describe('QLSX theo xưởng (2026-11-12)', () => {
      const emitOnce = () =>
        service.emit('CUTTING_PROPOSAL_AUTO_APPROVED', {
          entityId: '1',
          params: { poNumber: 'PO-1', proposalId: '1' },
        });

      it('truyền entityType/entityId/params của sự kiện cho bộ lọc và chỉ gửi cho người còn lại', async () => {
        recipientResolver.dropQlsxOfOtherWorkshops.mockResolvedValue(['user-1']);

        await emitOnce();

        expect(recipientResolver.dropQlsxOfOtherWorkshops).toHaveBeenCalledWith(
          ['user-1', 'user-2'],
          {
            entityType: 'CUTTING_PROPOSAL',
            entityId: '1',
            params: { poNumber: 'PO-1', proposalId: '1' },
          },
          undefined,
        );
        expect(prisma.notificationRecipient.createMany).toHaveBeenCalledWith({
          data: [{ notificationId: notification.id, userId: 'user-1' }],
        });
      });

      it('lọc hết người nhận thì không tạo thông báo', async () => {
        recipientResolver.dropQlsxOfOtherWorkshops.mockResolvedValue([]);

        await emitOnce();

        expect(prisma.notification.create).not.toHaveBeenCalled();
      });

      it('lọc theo xưởng lỗi thì giữ nguyên người nhận (báo dư còn hơn mất thông báo)', async () => {
        recipientResolver.dropQlsxOfOtherWorkshops.mockRejectedValue(new Error('db'));

        await emitOnce();

        expect(prisma.notificationRecipient.createMany).toHaveBeenCalledWith({
          data: [
            { notificationId: notification.id, userId: 'user-1' },
            { notificationId: notification.id, userId: 'user-2' },
          ],
        });
      });
    });

    it('resolves recipients theo tiêu chí của type, tạo Notification rồi fan-out NotificationRecipient', async () => {
      await service.emit('CUTTING_PROPOSAL_AUTO_APPROVED', {
        entityId: '1',
        params: { poNumber: 'PO-1', proposalId: '1' },
      });

      expect(recipientResolver.resolve).toHaveBeenCalledWith(
        { roles: [BUSINESS_ROLES.PRODUCTION_MANAGER] },
        [],
        undefined,
      );
      expect(prisma.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            type: 'CUTTING_PROPOSAL_AUTO_APPROVED',
            category: 'RESULT',
            severity: 'SUCCESS',
            title: 'Đề xuất cắt sắt cho PO-1 đã tính xong và tự động duyệt',
            entityType: 'CUTTING_PROPOSAL',
            entityId: '1',
          }),
        }),
      );
      expect(prisma.notificationRecipient.createMany).toHaveBeenCalledWith({
        data: [
          { notificationId: 'notif-1', userId: 'user-1' },
          { notificationId: 'notif-1', userId: 'user-2' },
        ],
      });
    });

    it('T2: 5 loại gửi / duyệt / từ chối lệnh hiện số LSX thay vì mã PI', async () => {
      const withPi = prisma as unknown as Record<string, unknown>;
      withPi.productionInvoice = { findUnique: jest.fn().mockResolvedValue({ id: 7n }) };
      withPi.productionInvoiceItem = {
        findMany: jest.fn().mockResolvedValue([{ productionInvoiceId: 7n, lsxCode: 'MY-313' }]),
      };
      (withPi.productionInvoice as { findMany?: jest.Mock }).findMany = jest
        .fn()
        .mockResolvedValue([{ id: 7n, code: 'PI-2026-031' }]);
      for (const type of [
        'PI_SENT_TO_QLSX',
        'PI_SENT_TO_BOSS',
        'PI_APPROVED_BY_BOSS',
        'PI_REJECTED_BY_QLSX',
        'PI_REJECTED_BY_BOSS',
      ] as const) {
        prisma.notification.create.mockClear();
        await service.emit(type, {
          entityId: '7',
          params: { piCode: 'PI-2026-031', count: 1, reason: 'Sai.' },
        });
        const [arg] = prisma.notification.create.mock.calls[0] as [{ data: { title: string } }];
        expect(arg.data.title).toContain('MY-313');
        expect(arg.data.title).not.toContain('PI-2026-031');
      }
    });

    it('Câu 8: thông báo Mua hàng/Kho hiện số LSX ở tiêu đề, link vẫn giữ mã PI; loại khác không đổi', async () => {
      const withPi = prisma as unknown as Record<string, unknown>;
      withPi.productionInvoice = { findUnique: jest.fn().mockResolvedValue({ id: 7n }) };
      withPi.productionInvoiceItem = {
        findMany: jest.fn().mockResolvedValue([
          { productionInvoiceId: 7n, lsxCode: 'MY-313' },
          { productionInvoiceId: 7n, lsxCode: 'MY-314' },
        ]),
      };
      (withPi.productionInvoice as { findMany?: jest.Mock }).findMany = jest
        .fn()
        .mockResolvedValue([{ id: 7n, code: 'PI-2026-031' }]);

      await service.emit('PURCHASE_PROPOSAL_APPROVED', {
        entityId: '1',
        params: { piCode: 'PI-2026-031', count: 2 },
      });
      const [arg] = prisma.notification.create.mock.calls[0] as [
        { data: { title: string; link: { params?: { focus?: string } } } },
      ];
      expect(arg.data.title).toBe('MY-313 + MY-314: đề xuất mua đã có Sếp duyệt');
      expect(arg.data.link.params?.focus).toBe('PI_CODE:PI-2026-031');
    });

    it('17/11/2026: QC_FAILED có detail + todo thì tiêu đề / nội dung dùng chúng; thiếu thì giữ câu cũ', async () => {
      const withPi = prisma as unknown as Record<string, unknown>;
      withPi.productionInvoice = {
        findUnique: jest.fn().mockResolvedValue({ id: 9n }),
        findMany: jest.fn().mockResolvedValue([{ id: 9n, code: 'PI-2026-044' }]),
      };
      withPi.productionInvoiceItem = { findMany: jest.fn().mockResolvedValue([]) };

      await service.emit('QC_FAILED', {
        entityId: '5',
        params: {
          piCode: 'PI-2026-044',
          failedQty: 5,
          senderRole: 'PHOI',
          detail: 'Uốn Sắt phi 10: 5 đoạn 355mm lỗi',
          todo: 'Báo công nhân cắt thêm 5 đoạn 355mm ở máy cắt, rồi báo Uốn bù',
        },
      });
      const [withText] = prisma.notification.create.mock.calls[0] as [
        { data: { title: string; message: string } },
      ];
      expect(withText.data.title).toBe(
        'PI-2026-044: KCS chấm lỗi - Uốn Sắt phi 10: 5 đoạn 355mm lỗi',
      );
      expect(withText.data.message).toBe(
        'Báo công nhân cắt thêm 5 đoạn 355mm ở máy cắt, rồi báo Uốn bù',
      );

      prisma.notification.create.mockClear();
      await service.emit('QC_FAILED', {
        entityId: '5',
        params: { piCode: 'PI-2026-044', failedQty: 3, senderRole: 'HAN' },
      });
      const [legacy] = prisma.notification.create.mock.calls[0] as [
        { data: { title: string; message: string } },
      ];
      expect(legacy.data.title).toBe('PI-2026-044: KCS chấm lỗi 3');
      expect(legacy.data.message).toContain(
        'Công nhân làm bù 3 rồi quét mã QR báo bù; KCS tự chấm đợt mới',
      );
    });

    it('Câu 8 (Sản xuất): QC_FAILED với piCode PI- hiện số LSX ở tiêu đề; loại ngoài danh sách không tra PI', async () => {
      const withPi = prisma as unknown as Record<string, unknown>;
      withPi.productionInvoice = {
        findUnique: jest.fn().mockResolvedValue({ id: 9n }),
        findMany: jest.fn().mockResolvedValue([{ id: 9n, code: 'PI-2026-044' }]),
      };
      withPi.productionInvoiceItem = { findMany: jest.fn().mockResolvedValue([]) };

      // Chưa có số LSX nào -> rơi về mã PI: tiêu đề giữ nguyên mã PI.
      await service.emit('QC_FAILED', {
        entityId: '5',
        params: { piCode: 'PI-2026-044', failedQty: 3, senderRole: 'PHOI' },
      });
      const [fallback] = prisma.notification.create.mock.calls[0] as [{ data: { title: string } }];
      expect(fallback.data.title).toBe('PI-2026-044: KCS chấm lỗi 3');

      // Có số LSX: tiêu đề hiện số LSX, link vẫn giữ PI.
      (withPi.productionInvoiceItem as { findMany: jest.Mock }).findMany = jest
        .fn()
        .mockResolvedValue([{ productionInvoiceId: 9n, lsxCode: 'MY-412' }]);
      prisma.notification.create.mockClear();
      await service.emit('QC_FAILED', {
        entityId: '5',
        params: { piCode: 'PI-2026-044', failedQty: 3, senderRole: 'PHOI' },
      });
      const [withLsx] = prisma.notification.create.mock.calls[0] as [{ data: { title: string } }];
      expect(withLsx.data.title).toBe('MY-412: KCS chấm lỗi 3');

      // Loại không nằm trong danh sách: không tra PI, tiêu đề theo params cũ.
      (withPi.productionInvoice as { findUnique: jest.Mock }).findUnique.mockClear();
      prisma.notification.create.mockClear();
      await service.emit('CUTTING_PROPOSAL_AUTO_APPROVED', {
        entityId: '1',
        params: { poNumber: 'PO-1', proposalId: '1', piCode: 'PI-2026-044' },
      });
      expect(
        (withPi.productionInvoice as { findUnique: jest.Mock }).findUnique,
      ).not.toHaveBeenCalled();
      const [other] = prisma.notification.create.mock.calls[0] as [{ data: { title: string } }];
      expect(other.data.title).toBe('Đề xuất cắt sắt cho PO-1 đã tính xong và tự động duyệt');
    });

    it('loại actorId khỏi người nhận (không báo cho chính người vừa thao tác)', async () => {
      await service.emit('CUTTING_PROPOSAL_AUTO_APPROVED', {
        entityId: '1',
        actorId: 'user-1',
        params: { poNumber: 'PO-1' },
      });

      expect(recipientResolver.resolve).toHaveBeenCalledWith(
        { roles: [BUSINESS_ROLES.PRODUCTION_MANAGER] },
        ['user-1'],
        undefined,
      );
    });

    it('type có notifyActor (PI_CUTTING_RECHECK_REQUIRED): người bấm được giữ - excludeUserIds rỗng', async () => {
      await service.emit('PI_CUTTING_RECHECK_REQUIRED', {
        entityId: '7',
        actorId: 'user-1',
        params: {
          piCode: 'PI-7',
          displayCode: 'MY-313',
          fromWorkshop: 'Phú An',
          toWorkshop: 'Mỹ Yến',
        },
      });

      expect(recipientResolver.resolve).toHaveBeenCalledTimes(1);
      expect((recipientResolver.resolve.mock.calls[0] as unknown[])[1]).toEqual([]);
    });

    it('type không có notifyActor (PI_WORKSHOP_CHANGED): người bấm bị loại - excludeUserIds = [actorId]', async () => {
      await service.emit('PI_WORKSHOP_CHANGED', {
        entityId: '7',
        actorId: 'user-1',
        params: {
          piCode: 'PI-7',
          displayCode: 'MY-313',
          fromWorkshop: 'Phú An',
          toWorkshop: 'Mỹ Yến',
          reason: 'lý do',
          count: 2,
        },
      });

      expect(recipientResolver.resolve).toHaveBeenCalledTimes(1);
      expect((recipientResolver.resolve.mock.calls[0] as unknown[])[1]).toEqual(['user-1']);
    });

    it('CRITICAL tự thêm role BOSS vào tiêu chí người nhận', async () => {
      await service.emit(TEST_CRITICAL_TYPE as never, {
        entityId: '1',
        params: { poNumber: 'PO-1', errorMessage: 'lỗi solver' },
      });

      expect(recipientResolver.resolve).toHaveBeenCalledWith(
        { roles: [BUSINESS_ROLES.PRODUCTION_MANAGER, BUSINESS_ROLES.BOSS] },
        [],
        undefined,
      );
    });

    it('không tạo gì khi không có người nhận nào khớp tiêu chí', async () => {
      recipientResolver.resolve.mockResolvedValue([]);

      await service.emit('CUTTING_PROPOSAL_AUTO_APPROVED', {
        entityId: '1',
        params: { poNumber: 'PO-1' },
      });

      expect(prisma.notification.create).not.toHaveBeenCalled();
    });

    it('không throw khi type không tồn tại trong NOTIFICATION_TYPES (log rồi bỏ qua)', async () => {
      await expect(service.emit('KHONG_TON_TAI' as never, { params: {} })).resolves.toBeUndefined();
      expect(prisma.notification.create).not.toHaveBeenCalled();
    });

    it('dedupeKey trùng + còn người nhận chưa resolved -> update dòng cũ, không tạo dòng mới', async () => {
      prisma.notification.findFirst.mockResolvedValue({ id: 'notif-existing' });
      prisma.notificationRecipient.findMany.mockResolvedValue([{ userId: 'user-1' }]);

      await service.emit(TEST_ACTION_TYPE as never, {
        entityId: '1',
        dedupeKey: `${TEST_ACTION_TYPE}:1`,
        params: { poNumber: 'PO-1', blockReason: 'thiếu vật tư' },
      });

      expect(prisma.notification.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            type: TEST_ACTION_TYPE,
            dedupeKey: `${TEST_ACTION_TYPE}:1`,
            recipients: { some: { resolvedAt: null } },
          },
        }),
      );
      expect(prisma.notification.create).not.toHaveBeenCalled();
      expect(prisma.notification.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'notif-existing' } }),
      );
      // Đẩy lại CHƯA đọc cho người nhận hiện có - sự kiện vừa tái diễn.
      expect(prisma.notificationRecipient.updateMany).toHaveBeenCalledWith({
        where: { notificationId: 'notif-existing' },
        data: { readAt: null },
      });
      // user-2 khớp tiêu chí lần này nhưng chưa từng nhận -> fan-out bổ sung.
      expect(prisma.notificationRecipient.createMany).toHaveBeenCalledWith({
        data: [{ notificationId: 'notif-existing', userId: 'user-2' }],
      });
    });
  });

  describe('N1 (18/11/2026): loại tin mới + updateOpenContent', () => {
    const mockLsx = (lsx: string) => {
      const withPi = prisma as unknown as Record<string, unknown>;
      withPi.productionInvoice = {
        findUnique: jest.fn().mockResolvedValue({ id: 9n }),
        findMany: jest.fn().mockResolvedValue([{ id: 9n, code: 'PI-2026-044' }]),
      };
      withPi.productionInvoiceItem = {
        findMany: jest.fn().mockResolvedValue([{ productionInvoiceId: 9n, lsxCode: lsx }]),
      };
    };
    const created = () =>
      (
        prisma.notification.create.mock.calls[0] as [
          { data: { title: string; message: string; link: unknown } },
        ]
      )[0].data;

    it('PI_ITEM_READY_TO_FINISH: tiêu đề hiện mã lệnh thay PI-, link mở thẳng SKU', async () => {
      mockLsx('GP-176');
      await service.emit('PI_ITEM_READY_TO_FINISH', {
        entityId: '55',
        dedupeKey: 'pi-item-ready-to-finish:55',
        params: {
          piCode: 'PI-2026-044',
          piId: '9',
          itemId: '55',
          factoryCode: 'SKU-A',
          quantity: 295,
        },
      });
      const d = created();
      expect(d.title).toBe('GP-176 · SKU-A: đã đóng gói đủ - bấm Kết thúc');
      expect(d.message).toContain('Đã đóng gói đủ 295 bộ');
      expect(d.link).toEqual({
        module: 'production',
        page: 'ke-hoach',
        params: { pi: '9', focus: 'PRODUCTION_INVOICE_ITEM:55' },
      });
    });

    it('PIECES_TO_PAINT_PENDING: tiêu đề hiện mã lệnh, nhận theo kho Hàn, link xuất kho', async () => {
      mockLsx('GP-177');
      await service.emit('PIECES_TO_PAINT_PENDING', {
        entityId: '9',
        dedupeKey: 'pieces-to-paint-pending:9',
        params: {
          piCode: 'PI-2026-044',
          piId: '9',
          pendingQty: 200,
          weldWarehouseCodes: ['KHO-HAN-X'],
          weldWarehouseName: 'Kho Hàn X',
          paintWarehouseName: 'Kho Sơn Y',
        },
      });
      const d = created();
      expect(d.title).toBe('GP-177: 200 mảnh hàn xong chờ chuyển sang Kho Sơn Y');
      expect(d.message).toContain('Kho Hàn X');
      expect(d.link).toEqual({ module: 'inbound_warehouse', page: 'xuat-kho' });
      expect(recipientResolver.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          warehouseIds: ['KHO-HAN-X'],
          warehouseScopeRoles: [BUSINESS_ROLES.WAREHOUSE_STAFF],
          warehouseScopeExcludeRoles: [BUSINESS_ROLES.PURCHASER],
        }),
        [],
        undefined,
      );
    });

    it('CUT_PULL_STEEL_TO_ISSUE: MANUAL ra câu QLSX chia, AUTO_PULL giữ câu cũ', async () => {
      const base = {
        piCode: 'GP-1',
        workshopId: '1',
        lines: 'S: còn 3 cây',
        warehouseCodes: ['K'],
      };
      await service.emit('CUT_PULL_STEEL_TO_ISSUE', {
        entityId: '1',
        params: { ...base, source: 'MANUAL' },
      });
      expect(created().message).toBe(
        'QLSX vừa chia lệnh này cho máy cắt. Chưa xuất: S: còn 3 cây.',
      );
      prisma.notification.create.mockClear();
      await service.emit('CUT_PULL_STEEL_TO_ISSUE', {
        entityId: '1',
        params: { ...base, source: 'AUTO_PULL' },
      });
      expect(created().message).toBe(
        'Máy cắt rảnh vừa kéo lệnh này lên cắt. Chưa xuất: S: còn 3 cây.',
      );
      prisma.notification.create.mockClear();
      await service.emit('CUT_PULL_STEEL_TO_ISSUE', {
        entityId: '1',
        params: { ...base, source: 'RECONCILE' },
      });
      expect(created().message).toBe(
        'Lệnh này đã chia cho máy cắt mà sắt chưa xuống Phôi. Chưa xuất: S: còn 3 cây.',
      );
    });

    it('FLOOR_BATCH_STALE: có workshopName thì tiêu đề có tên xưởng, không có thì giữ câu cũ', async () => {
      await service.emit('FLOOR_BATCH_STALE', {
        entityId: 'PHOI:2',
        params: { stage: 'PHOI', count: 4, hours: 4, workshopId: '2', workshopName: 'Xưởng B' },
      });
      expect(created().title).toBe('Tổ Phôi · Xưởng B: 4 đợt chờ gửi KCS quá 4 giờ');
      prisma.notification.create.mockClear();
      await service.emit('FLOOR_BATCH_STALE', {
        entityId: 'PHOI:none',
        params: { stage: 'PHOI', count: 4, hours: 4 },
      });
      expect(created().title).toBe('Tổ Phôi: 4 đợt chờ gửi KCS quá 4 giờ');
    });

    it('KCS_BATCH_STALE: tiêu đề có tên xưởng, bỏ khoá xưởng thì bỏ phần " · "; nội dung nói KCS chưa chấm', async () => {
      await service.emit('KCS_BATCH_STALE', {
        entityId: 'HAN:2',
        params: { stage: 'HAN', count: 3, hours: 4, workshopId: '2', workshopName: 'Xưởng B' },
      });
      expect(created().title).toBe('Tổ Hàn · Xưởng B: 3 đợt chờ KCS chấm quá 4 giờ');
      expect(created().message).toBe(
        'Công nhân đã báo, KCS chưa chấm quá 4 giờ - vào màn KCS Hàn chấm các đợt này.',
      );
      expect(created().link).toEqual({ module: 'production', page: 'kcs-han' });
      prisma.notification.create.mockClear();
      await service.emit('KCS_BATCH_STALE', {
        entityId: 'SON:none',
        params: { stage: 'SON', count: 1, hours: 4 },
      });
      expect(created().title).toBe('Tổ Sơn: 1 đợt chờ KCS chấm quá 4 giờ');
    });

    it('QC_FAILED: câu mặc định dùng failedQty, có todo thì todo thắng', async () => {
      await service.emit('QC_FAILED', {
        entityId: '1',
        params: { piCode: 'GP-1', failedQty: 5, senderRole: 'HAN_STAFF' },
      });
      expect(created().message).toBe(
        'Công nhân làm bù 5 rồi quét mã QR báo bù; KCS tự chấm đợt mới. Vật tư TP thì báo bù ở Lệnh sản xuất.',
      );
      prisma.notification.create.mockClear();
      await service.emit('QC_FAILED', {
        entityId: '1',
        params: { piCode: 'GP-1', failedQty: 5, senderRole: 'PHOI_STAFF', todo: 'Cắt bù 5 đoạn' },
      });
      expect(created().message).toBe('Cắt bù 5 đoạn');
    });

    it('QC_PASSED: có note thì hiện note, không có thì "Không có lỗi."', async () => {
      await service.emit('QC_PASSED', {
        entityId: '1',
        params: {
          piCode: 'GP-1',
          note: 'KCS ghi thiếu 2 đoạn so với số báo (đã trừ, không tính lỗi, không cần làm bù).',
        },
      });
      expect(created().message).toContain('KCS ghi thiếu 2 đoạn');
      prisma.notification.create.mockClear();
      await service.emit('QC_PASSED', { entityId: '2', params: { piCode: 'GP-1' } });
      expect(created().message).toBe('Không có lỗi.');
    });

    it('FLOOR_STAGE_COMPLETE: nội dung dùng tên nút "Chuyển lệnh tiếp"', async () => {
      await service.emit('FLOOR_STAGE_COMPLETE', {
        entityId: '1',
        params: { piCode: 'GP-1', stage: 'HAN' },
      });
      expect(created().message).toContain('“Chuyển lệnh tiếp”');
    });

    it('emit gộp chỉ khi cùng type VÀ dedupeKey (tin loại khác dùng chung dedupeKey không bị nuốt)', async () => {
      await service.emit('FLOOR_BATCH_STALE', {
        entityId: 'PHOI:2',
        dedupeKey: 'dung-chung',
        params: { stage: 'PHOI', count: 1, hours: 4 },
      });
      expect(prisma.notification.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ type: 'FLOOR_BATCH_STALE', dedupeKey: 'dung-chung' }),
        }),
      );
    });

    describe('updateOpenContent', () => {
      const params = { stage: 'PHOI', count: 6, hours: 4, workshopName: 'Xưởng B' };

      it('đổi title / message / data / link của tin đang mở, KHÔNG đặt lại chưa đọc, không realtime', async () => {
        prisma.notification.findFirst.mockResolvedValue({ id: 'n-open' });

        const ok = await service.updateOpenContent(
          'FLOOR_BATCH_STALE',
          'floor-batch-stale:PHOI:2',
          params,
        );

        expect(ok).toBe(true);
        expect(prisma.notification.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            where: {
              type: 'FLOOR_BATCH_STALE',
              dedupeKey: 'floor-batch-stale:PHOI:2',
              recipients: { some: { resolvedAt: null } },
            },
          }),
        );
        expect(prisma.notification.update).toHaveBeenCalledWith({
          where: { id: 'n-open' },
          data: expect.objectContaining({
            title: 'Tổ Phôi · Xưởng B: 6 đợt chờ gửi KCS quá 4 giờ',
            message: expect.any(String),
            link: { module: 'production', page: 'san-luong-xuong' },
            data: params,
          }),
        });
        expect(prisma.notificationRecipient.updateMany).not.toHaveBeenCalled();
        expect(prisma.notificationRecipient.createMany).not.toHaveBeenCalled();
        expect(realtime.publishNotificationCreated).not.toHaveBeenCalled();
      });

      it('25/12/2026: loại có gom tin sáng Giám đốc thì sửa luôn mục đang chờ gom, không tăng số lần', async () => {
        const updateMany = jest.fn().mockResolvedValue({ count: 1 });
        (prisma as unknown as Record<string, unknown>).bossDigestItem = { updateMany };
        prisma.notification.findFirst.mockResolvedValue({ id: 'n-drop' });
        const drop = {
          materialCode: 'VT5',
          materialName: 'Vít',
          unit: 'cái',
          neededQty: 80,
          signedQty: 100,
          buyerIds: [],
        };

        await service.updateOpenContent(
          'PURCHASE_DEMAND_DROPPED',
          'PURCHASE_DEMAND_DROPPED:7:5',
          drop,
        );

        expect(updateMany).toHaveBeenCalledWith({
          where: {
            type: 'PURCHASE_DEMAND_DROPPED',
            dedupeKey: 'PURCHASE_DEMAND_DROPPED:7:5',
            digestKey: null,
          },
          data: {
            title: expect.stringContaining('80') as unknown,
            message: expect.any(String) as unknown,
            data: drop,
          },
        });
      });

      it('không có tin mở thì trả false và không ghi gì', async () => {
        const ok = await service.updateOpenContent('FLOOR_BATCH_STALE', 'khong-co', params);
        expect(ok).toBe(false);
        expect(prisma.notification.update).not.toHaveBeenCalled();
      });

      it('nhận loại tin do người gọi đưa (dùng lại cho loại khác) và dựng tiêu đề theo loại đó', async () => {
        prisma.notification.findFirst.mockResolvedValue({ id: 'n-2' });
        await service.updateOpenContent('CUT_PULL_STEEL_TO_ISSUE', 'cut-pull-steel:9', {
          piCode: 'GP-9',
          workshopId: '1',
          lines: 'S: còn 1 cây',
          warehouseCodes: ['K'],
          source: 'MANUAL',
        });
        expect(prisma.notification.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ type: 'CUT_PULL_STEEL_TO_ISSUE' }),
          }),
        );
        expect(prisma.notification.update).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ title: 'Xuất sắt lệnh GP-9 xuống Phôi ngay' }),
          }),
        );
      });
    });
  });

  describe('resolve', () => {
    it('đóng mọi NotificationRecipient chưa resolved khớp entityType/entityId', async () => {
      await service.resolve({ entityType: 'CUTTING_PROPOSAL', entityId: '1' });

      expect(prisma.notificationRecipient.updateMany).toHaveBeenCalledWith({
        where: {
          resolvedAt: null,
          notification: { entityType: 'CUTTING_PROPOSAL', entityId: '1' },
        },
        data: { resolvedAt: expect.any(Date) },
      });
    });

    it('đóng xong -> báo notification.changed RESOLVED tới từng người đang mở (không có tx)', async () => {
      prisma.notificationRecipient.findMany.mockResolvedValue([
        { userId: 'user-1', notificationId: 'n-1' },
        { userId: 'user-1', notificationId: 'n-2' },
        { userId: 'user-2', notificationId: 'n-1' },
      ]);

      await service.resolve({ entityType: 'CUTTING_PROPOSAL', entityId: '1' });

      expect(realtime.publishNotificationChanged).toHaveBeenCalledWith(['user-1'], {
        action: 'RESOLVED',
        notificationIds: ['n-1', 'n-2'],
      });
      expect(realtime.publishNotificationChanged).toHaveBeenCalledWith(['user-2'], {
        action: 'RESOLVED',
        notificationIds: ['n-1'],
      });
    });

    it('không có gì để đóng -> không phát gì', async () => {
      prisma.notificationRecipient.findMany.mockResolvedValue([]);
      await service.resolve({ entityType: 'CUTTING_PROPOSAL', entityId: '1' });
      expect(realtime.publishNotificationChanged).not.toHaveBeenCalled();
    });

    it('lọc thêm theo types khi được truyền', async () => {
      await service.resolve({
        entityType: 'CUTTING_PROPOSAL',
        entityId: '1',
        types: [TEST_ACTION_TYPE as never],
      });

      expect(prisma.notificationRecipient.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            notification: expect.objectContaining({
              type: { in: [TEST_ACTION_TYPE] },
            }),
          }),
        }),
      );
    });
  });

  describe('createAnnouncement', () => {
    beforeEach(() => {
      prisma.notification.create.mockResolvedValue(announcement);
    });

    it('audience=ALL -> resolver nhận allActiveUsers', async () => {
      await service.createAnnouncement(
        { title: 'Nghỉ lễ', message: '...', audience: NotificationAudience.ALL },
        'user-boss',
      );

      expect(recipientResolver.resolve).toHaveBeenCalledWith({ allActiveUsers: true }, []);
      expect(prisma.notificationRecipient.createMany).toHaveBeenCalledWith({
        data: [
          { notificationId: 'notif-2', userId: 'user-1' },
          { notificationId: 'notif-2', userId: 'user-2' },
        ],
      });
    });

    it('audience khác ALL -> resolver nhận roles:[audience]', async () => {
      await service.createAnnouncement(
        { title: 'x', message: 'y', audience: NotificationAudience.BOSS },
        'user-boss',
      );

      expect(recipientResolver.resolve).toHaveBeenCalledWith(
        { roles: [NotificationAudience.BOSS] },
        [],
      );
    });

    it('stamps createdBy và không fan-out gì khi không ai khớp', async () => {
      recipientResolver.resolve.mockResolvedValue([]);

      const result = await service.createAnnouncement(
        { title: 'x', message: 'y', audience: NotificationAudience.BOSS },
        'user-boss',
      );

      expect(prisma.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ createdBy: 'user-boss' }) }),
      );
      expect(prisma.notificationRecipient.createMany).not.toHaveBeenCalled();
      expect(result.isRead).toBe(false);
    });
  });

  // 20/11/2026 (T1-9): chống trùng khi admin bấm Gửi lại thông báo chung.
  describe('createAnnouncement - Idempotency-Key', () => {
    const dto = {
      title: 'Nghỉ lễ',
      message: 'Công ty nghỉ lễ ngày mai',
      audience: NotificationAudience.ALL,
    };
    const stored = { ...announcement, idempotencyKey: 'K1' };
    let tx: {
      $queryRaw: jest.Mock;
      notification: { findUnique: jest.Mock; create: jest.Mock };
      notificationRecipient: { createMany: jest.Mock };
    };

    beforeEach(() => {
      tx = {
        $queryRaw: jest.fn().mockResolvedValue([{ ok: true }]),
        notification: {
          findUnique: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue(stored),
        },
        notificationRecipient: { createMany: jest.fn() },
      };
      (prisma as unknown as { notification: { findUnique: jest.Mock } }).notification.findUnique =
        jest.fn().mockResolvedValue(null);
      (prisma as unknown as { $transaction: jest.Mock }).$transaction = jest.fn(
        (fn: (t: unknown) => Promise<unknown>) => fn(tx),
      );
    });

    it('có khoá, lần đầu: try-lock, create + createMany cùng transaction, publish sau commit', async () => {
      const result = await service.createAnnouncement(dto, 'user-boss', 'K1');

      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(tx.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ idempotencyKey: 'K1' }) }),
      );
      expect(tx.notificationRecipient.createMany).toHaveBeenCalledTimes(1);
      expect(prisma.notificationRecipient.createMany).not.toHaveBeenCalled();
      expect(realtime.publishNotificationCreated).toHaveBeenCalledTimes(1);
      expect(result.id).toBe('notif-2');
    });

    it('có khoá, đã có bản cũ cùng nội dung: trả lại bản cũ, không tạo, không phát lại', async () => {
      (
        prisma as unknown as { notification: { findUnique: jest.Mock } }
      ).notification.findUnique.mockResolvedValue(stored);

      const result = await service.createAnnouncement(dto, 'user-boss', 'K1');

      expect(result.id).toBe('notif-2');
      expect(tx.notification.create).not.toHaveBeenCalled();
      expect(realtime.publishNotificationCreated).not.toHaveBeenCalled();
    });

    it('có khoá, bản cũ khác nội dung hoặc khác người: 422', async () => {
      const findUnique = (prisma as unknown as { notification: { findUnique: jest.Mock } })
        .notification.findUnique;
      findUnique.mockResolvedValue(stored);

      await expect(
        service.createAnnouncement({ ...dto, title: 'Khác' }, 'user-boss', 'K1'),
      ).rejects.toThrow(IdempotencyKeyReusedException);
      await expect(service.createAnnouncement(dto, 'user-khac', 'K1')).rejects.toThrow(
        IdempotencyKeyReusedException,
      );
      expect(tx.notification.create).not.toHaveBeenCalled();
    });

    it('có khoá, đọc lại trong transaction thấy bản của request song song: trả bản đó, không phát', async () => {
      tx.notification.findUnique.mockResolvedValue(stored);

      const result = await service.createAnnouncement(dto, 'user-boss', 'K1');

      expect(result.id).toBe('notif-2');
      expect(tx.notification.create).not.toHaveBeenCalled();
      expect(realtime.publishNotificationCreated).not.toHaveBeenCalled();
    });

    it('có khoá, đang bị giữ khoá: 409 IdempotencyKeyInUseException', async () => {
      tx.$queryRaw.mockResolvedValue([{ ok: false }]);

      await expect(service.createAnnouncement(dto, 'user-boss', 'K1')).rejects.toThrow(
        IdempotencyKeyInUseException,
      );
      expect(tx.notification.create).not.toHaveBeenCalled();
    });

    it('không khoá: create + createMany vẫn chung 1 transaction, không try-lock', async () => {
      await service.createAnnouncement(dto, 'user-boss');

      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(tx.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.not.objectContaining({ idempotencyKey: 'K1' }) }),
      );
      expect(tx.notificationRecipient.createMany).toHaveBeenCalledTimes(1);
      expect(realtime.publishNotificationCreated).toHaveBeenCalledTimes(1);
    });
  });

  describe('findMyNotifications', () => {
    it('luôn loại trừ archived, mặc định lấy cả đã đọc lẫn chưa đọc', async () => {
      await service.findMyNotifications(
        {
          page: 1,
          limit: 20,
          sortOrder: 'desc',
          status: 'all',
        } as unknown as ListNotificationsQueryDto,
        'user-1',
      );

      expect(prisma.notificationRecipient.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: 'user-1', archivedAt: null } }),
      );
    });

    it('status=unread thêm điều kiện readAt: null', async () => {
      await service.findMyNotifications(
        {
          page: 1,
          limit: 20,
          sortOrder: 'desc',
          status: 'unread',
        } as unknown as ListNotificationsQueryDto,
        'user-1',
      );

      expect(prisma.notificationRecipient.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'user-1', archivedAt: null, readAt: null },
        }),
      );
    });

    it('resolved=false lọc theo resolvedAt: null - KHÁC status=unread (đã đọc rồi vẫn phải hiện nếu chưa xử lý xong, xem "Cần xử lý" của NotificationCenter)', async () => {
      await service.findMyNotifications(
        {
          page: 1,
          limit: 20,
          sortOrder: 'desc',
          category: 'ACTION_REQUIRED',
          resolved: 'false',
        } as unknown as ListNotificationsQueryDto,
        'user-1',
      );

      expect(prisma.notificationRecipient.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            userId: 'user-1',
            archivedAt: null,
            resolvedAt: null,
            notification: { category: 'ACTION_REQUIRED' },
          },
        }),
      );
    });

    it('view=action: chưa lưu trữ, chưa đóng, ACTION_REQUIRED hoặc WARNING/CRITICAL chưa đọc - cùng điều kiện với actionCount', async () => {
      await service.findMyNotifications(
        {
          page: 1,
          limit: 20,
          sortOrder: 'desc',
          status: 'all',
          view: 'action',
        } as unknown as ListNotificationsQueryDto,
        'user-1',
      );

      const where = {
        userId: 'user-1',
        archivedAt: null,
        ...NotificationsService.actionViewWhere(),
      };
      expect(prisma.notificationRecipient.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where }),
      );
      expect(prisma.notificationRecipient.count).toHaveBeenCalledWith({ where });
      expect(JSON.stringify(where)).toContain('"resolvedAt":null');
      expect((where.AND as { OR: unknown[] }[])[0].OR).toEqual([
        { notification: { category: 'ACTION_REQUIRED' } },
        {
          readAt: null,
          notification: {
            category: { not: 'ACTION_REQUIRED' },
            severity: { in: ['WARNING', 'CRITICAL'] },
          },
        },
      ]);
    });

    it('view=action vẫn giữ category cũ (FE cũ) và tìm kiếm', async () => {
      await service.findMyNotifications(
        {
          page: 1,
          limit: 20,
          sortOrder: 'desc',
          category: 'ALERT',
          view: 'action',
        } as unknown as ListNotificationsQueryDto,
        'user-1',
      );
      const [arg] = prisma.notificationRecipient.findMany.mock.calls[0] as [
        { where: { notification: unknown } },
      ];
      expect(arg.where.notification).toEqual({ category: 'ALERT' });
    });

    it('resolved=true lọc theo resolvedAt: { not: null }', async () => {
      await service.findMyNotifications(
        {
          page: 1,
          limit: 20,
          sortOrder: 'desc',
          resolved: 'true',
        } as unknown as ListNotificationsQueryDto,
        'user-1',
      );

      expect(prisma.notificationRecipient.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'user-1', archivedAt: null, resolvedAt: { not: null } },
        }),
      );
    });

    it('search lọc theo title/message (contains, không phân biệt hoa thường) qua quan hệ notification', async () => {
      await service.findMyNotifications(
        {
          page: 1,
          limit: 20,
          sortOrder: 'desc',
          search: 'PI-2026',
        } as unknown as ListNotificationsQueryDto,
        'user-1',
      );

      expect(prisma.notificationRecipient.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            userId: 'user-1',
            archivedAt: null,
            notification: {
              OR: [
                { title: { contains: 'PI-2026', mode: 'insensitive' } },
                { message: { contains: 'PI-2026', mode: 'insensitive' } },
              ],
            },
          },
        }),
      );
    });

    it('search kèm category cùng gộp vào 1 object notification (không đè nhau)', async () => {
      await service.findMyNotifications(
        {
          page: 1,
          limit: 20,
          sortOrder: 'desc',
          category: 'RESULT',
          search: 'sắt',
        } as unknown as ListNotificationsQueryDto,
        'user-1',
      );

      expect(prisma.notificationRecipient.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            notification: {
              category: 'RESULT',
              OR: [
                { title: { contains: 'sắt', mode: 'insensitive' } },
                { message: { contains: 'sắt', mode: 'insensitive' } },
              ],
            },
          }),
        }),
      );
    });

    it('search chỉ toàn khoảng trắng bị bỏ qua (coi như không lọc)', async () => {
      await service.findMyNotifications(
        {
          page: 1,
          limit: 20,
          sortOrder: 'desc',
          search: '   ',
        } as unknown as ListNotificationsQueryDto,
        'user-1',
      );

      expect(prisma.notificationRecipient.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: 'user-1', archivedAt: null } }),
      );
    });

    it('map isRead/isResolved theo ĐÚNG recipient row của người gọi, không phải trạng thái chung', async () => {
      prisma.notificationRecipient.findMany.mockResolvedValue([
        {
          notificationId: 'notif-1',
          userId: 'user-1',
          readAt: new Date('2026-01-03'),
          resolvedAt: null,
          notification,
        },
      ]);

      const result = await service.findMyNotifications(
        {
          page: 1,
          limit: 20,
          sortOrder: 'desc',
          status: 'all',
        } as unknown as ListNotificationsQueryDto,
        'user-1',
      );

      expect(result.data[0].isRead).toBe(true);
      expect(result.data[0].isResolved).toBe(false);
    });
  });

  describe('unreadCount', () => {
    it('đếm theo category từ các NotificationRecipient chưa đọc/chưa ẩn/chưa được xử lý xong (resolvedAt null)', async () => {
      prisma.notificationRecipient.findMany.mockResolvedValue([
        { notification: { category: 'ACTION_REQUIRED' } },
        { notification: { category: 'ACTION_REQUIRED' } },
        { notification: { category: 'RESULT' } },
      ]);

      const result = await service.unreadCount('user-1');

      expect(prisma.notificationRecipient.findMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', readAt: null, archivedAt: null, resolvedAt: null },
        select: { notification: { select: { category: true } } },
      });
      expect(result.total).toBe(3);
      expect(result.byCategory).toEqual({ ACTION_REQUIRED: 2, RESULT: 1 });
    });

    it('actionCount đếm bằng đúng điều kiện view=action (1 hàm dựng where dùng chung)', async () => {
      prisma.notificationRecipient.count.mockResolvedValue(5);

      const result = await service.unreadCount('user-1');

      expect(prisma.notificationRecipient.count).toHaveBeenCalledWith({
        where: { userId: 'user-1', archivedAt: null, ...NotificationsService.actionViewWhere() },
      });
      expect(result.actionCount).toBe(5);
    });
  });

  describe('markRead', () => {
    it('404 khi người gọi không phải người nhận của thông báo này', async () => {
      prisma.notificationRecipient.findUnique.mockResolvedValue(null);

      await expect(service.markRead('notif-1', 'user-9')).rejects.toThrow(NotFoundException);
      expect(prisma.notificationRecipient.update).not.toHaveBeenCalled();
    });

    it('idempotent: không update lại nếu đã đọc từ trước', async () => {
      prisma.notificationRecipient.findUnique.mockResolvedValue({
        notificationId: 'notif-1',
        userId: 'user-1',
        readAt: new Date('2026-01-02'),
        resolvedAt: null,
        notification,
      });

      await service.markRead('notif-1', 'user-1');

      expect(prisma.notificationRecipient.update).not.toHaveBeenCalled();
    });

    it('đánh dấu readAt khi chưa đọc', async () => {
      prisma.notificationRecipient.findUnique.mockResolvedValue({
        notificationId: 'notif-1',
        userId: 'user-1',
        readAt: null,
        resolvedAt: null,
        notification,
      });
      prisma.notificationRecipient.update.mockResolvedValue({
        notificationId: 'notif-1',
        userId: 'user-1',
        readAt: new Date('2026-01-02'),
        resolvedAt: null,
        notification,
      });

      const result = await service.markRead('notif-1', 'user-1');

      expect(prisma.notificationRecipient.update).toHaveBeenCalledWith({
        where: { notificationId_userId: { notificationId: 'notif-1', userId: 'user-1' } },
        data: { readAt: expect.any(Date) },
        include: { notification: true },
      });
      expect(result.isRead).toBe(true);
    });
  });

  describe('markAllRead', () => {
    it('updateMany mọi dòng chưa đọc của người gọi', async () => {
      prisma.notificationRecipient.updateMany.mockResolvedValue({ count: 3 });

      const result = await service.markAllRead('user-1');

      expect(prisma.notificationRecipient.updateMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', readAt: null },
        data: { readAt: expect.any(Date) },
      });
      expect(result.count).toBe(3);
    });

    it('lọc thêm theo category khi được truyền', async () => {
      prisma.notificationRecipient.updateMany.mockResolvedValue({ count: 1 });

      await service.markAllRead('user-1', 'ACTION_REQUIRED');

      expect(prisma.notificationRecipient.updateMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', readAt: null, notification: { category: 'ACTION_REQUIRED' } },
        data: { readAt: expect.any(Date) },
      });
    });
  });

  describe('archive', () => {
    it('404 khi người gọi không phải người nhận', async () => {
      prisma.notificationRecipient.findUnique.mockResolvedValue(null);

      await expect(service.archive('notif-1', 'user-9')).rejects.toThrow(NotFoundException);
      expect(prisma.notificationRecipient.update).not.toHaveBeenCalled();
    });

    it('set archivedAt cho đúng người gọi', async () => {
      prisma.notificationRecipient.findUnique.mockResolvedValue({
        notificationId: 'notif-1',
        userId: 'user-1',
        readAt: null,
        resolvedAt: null,
        notification,
      });

      await service.archive('notif-1', 'user-1');

      expect(prisma.notificationRecipient.update).toHaveBeenCalledWith({
        where: { notificationId_userId: { notificationId: 'notif-1', userId: 'user-1' } },
        data: { archivedAt: expect.any(Date) },
      });
    });
  });

  describe('resolveByDedupeKey', () => {
    it('đóng người nhận còn mở của đúng (type, dedupeKey) và báo realtime RESOLVED khi không có tx', async () => {
      prisma.notificationRecipient.findMany.mockResolvedValue([
        { userId: 'user-1', notificationId: 'n1' },
        { userId: 'user-2', notificationId: 'n1' },
      ]);

      await service.resolveByDedupeKey('PURCHASE_ORDER_QTY_RESET', 'K1');

      const where = {
        resolvedAt: null,
        notification: { type: 'PURCHASE_ORDER_QTY_RESET', dedupeKey: 'K1' },
      };
      expect(prisma.notificationRecipient.updateMany).toHaveBeenCalledWith({
        where,
        data: { resolvedAt: expect.any(Date) },
      });
      expect(realtime.publishNotificationChanged).toHaveBeenCalledWith(['user-1'], {
        action: 'RESOLVED',
        notificationIds: ['n1'],
      });
      expect(realtime.publishNotificationChanged).toHaveBeenCalledTimes(2);
    });

    it('không có thông báo khớp thì không lỗi, không ghi gì', async () => {
      await expect(
        service.resolveByDedupeKey('PO_CANCEL_REPLAN_KEPT', 'K'),
      ).resolves.toBeUndefined();
      expect(prisma.notificationRecipient.updateMany).not.toHaveBeenCalled();
      expect(realtime.publishNotificationChanged).not.toHaveBeenCalled();
    });

    it('có tx thì dùng tx và không phát realtime', async () => {
      const tx = {
        notificationRecipient: {
          findMany: jest.fn().mockResolvedValue([{ userId: 'user-1', notificationId: 'n1' }]),
          updateMany: jest.fn(),
        },
      };

      await service.resolveByDedupeKey('PURCHASE_DEMAND_DROPPED', 'K', tx as never);

      expect(tx.notificationRecipient.updateMany).toHaveBeenCalled();
      expect(prisma.notificationRecipient.updateMany).not.toHaveBeenCalled();
      expect(realtime.publishNotificationChanged).not.toHaveBeenCalled();
    });
  });

  describe('resolveByDedupeKeyExcept', () => {
    it('đóng phần người nhận KHÔNG nằm trong danh sách giữ lại', async () => {
      prisma.notificationRecipient.findMany.mockResolvedValue([
        { userId: 'user-1', notificationId: 'n1' },
      ]);

      await service.resolveByDedupeKeyExcept('PURCHASE_PROPOSAL_CREATED', 'K', ['user-2']);

      const where = {
        resolvedAt: null,
        userId: { notIn: ['user-2'] },
        notification: { type: 'PURCHASE_PROPOSAL_CREATED', dedupeKey: 'K' },
      };
      expect(prisma.notificationRecipient.updateMany).toHaveBeenCalledWith({
        where,
        data: { resolvedAt: expect.any(Date) as unknown },
      });
      expect(realtime.publishNotificationChanged).toHaveBeenCalledWith(['user-1'], {
        action: 'RESOLVED',
        notificationIds: ['n1'],
      });
    });
  });

  describe('manualResolve', () => {
    const recipientRow = (type: string, resolvedAt: Date | null = null) => ({
      notificationId: 'n1',
      userId: 'user-1',
      readAt: null,
      resolvedAt,
      notification: { ...notification, id: 'n1', type },
    });

    it('404 khi người gọi không phải người nhận', async () => {
      prisma.notificationRecipient.findUnique.mockResolvedValue(null);

      await expect(service.manualResolve('n1', 'user-9')).rejects.toThrow(
        new NotFoundException('Không tìm thấy thông báo'),
      );
    });

    it('400 khi loại không cho đóng tay', async () => {
      prisma.notificationRecipient.findUnique.mockResolvedValue(
        recipientRow('PURCHASE_PROPOSAL_CREATED'),
      );

      await expect(service.manualResolve('n1', 'user-1')).rejects.toThrow(
        new BadRequestException('Thông báo này tự đóng khi việc xong, không đóng tay được'),
      );
      expect(prisma.notificationRecipient.updateMany).not.toHaveBeenCalled();
    });

    it('đóng cho mọi người nhận còn mở, ghi audit, báo realtime từng người, trả isResolved', async () => {
      prisma.notificationRecipient.findUnique
        .mockResolvedValueOnce(recipientRow('PURCHASE_ORDER_QTY_RESET'))
        .mockResolvedValueOnce(recipientRow('PURCHASE_ORDER_QTY_RESET', new Date()));
      prisma.notificationRecipient.findMany.mockResolvedValue([
        { userId: 'user-1', notificationId: 'n1' },
        { userId: 'user-2', notificationId: 'n1' },
      ]);

      const dto = await service.manualResolve('n1', 'user-1');

      expect(prisma.notificationRecipient.updateMany).toHaveBeenCalledWith({
        where: { notificationId: 'n1', resolvedAt: null },
        data: { resolvedAt: expect.any(Date) },
      });
      expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
      expect(realtime.publishNotificationChanged).toHaveBeenCalledTimes(2);
      expect(dto.isResolved).toBe(true);
      expect(dto.manualResolvable).toBe(false);
    });

    it('gọi lại khi đã đóng: trả DTO, không ghi gì thêm', async () => {
      prisma.notificationRecipient.findUnique.mockResolvedValue(
        recipientRow('PO_CANCEL_REPLAN_KEPT', new Date()),
      );

      const dto = await service.manualResolve('n1', 'user-1');

      expect(dto.isResolved).toBe(true);
      expect(prisma.notificationRecipient.updateMany).not.toHaveBeenCalled();
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });
  });
});
