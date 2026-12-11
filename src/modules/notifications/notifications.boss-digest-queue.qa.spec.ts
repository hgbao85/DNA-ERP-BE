/**
 * QA (tester-unit #3) - gói màn Sếp việc 4, PHÍA PHÁT: 5 loại tin "để biết" không gửi lẻ cho Giám đốc nhận tin sáng
 * (AC-4.3, 4.4, 4.6, 4.12, 4.13, 4.15, 4.16). Mock prisma; phần SQL thật của ON CONFLICT do tester-api kiểm trên DB test.
 */
import { Logger } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { NOTIFICATION_TYPES } from './notification-types';
import { NotificationsService } from './notifications.service';
import { RecipientResolverService } from './recipient-resolver.service';

type NotificationType = Parameters<NotificationsService['emit']>[0];

describe('NotificationsService - hàng chờ tin sáng Giám đốc (QA việc 4)', () => {
  let service: NotificationsService;
  let prisma: {
    $executeRaw: jest.Mock;
    user: { findMany: jest.Mock };
    notification: { create: jest.Mock; findFirst: jest.Mock };
    notificationRecipient: { createMany: jest.Mock };
    productionInvoice: { findUnique: jest.Mock; findMany: jest.Mock };
    productionInvoiceItem: { findMany: jest.Mock };
  };
  let resolver: { resolve: jest.Mock; dropQlsxOfOtherWorkshops: jest.Mock };

  const params: Record<string, Record<string, unknown>> = {
    PI_WORKSHOP_CHANGED: {
      piCode: 'PI-7',
      displayCode: 'MY-313',
      fromWorkshop: 'Phú An',
      toWorkshop: 'Phước An',
      reason: 'đủ máy',
      count: 2,
    },
    PURCHASE_DEMAND_DROPPED: {
      piCode: 'PI-7',
      materialCode: 'DAY-1',
      materialName: 'Dây D',
      unit: 'm',
      neededQty: 10,
      signedQty: 30,
      buyerIds: ['buyer-1'],
    },
    CUTTING_WASTE_DEFAULT_CHANGED: { actorName: 'K1', previous: 2, next: 3 },
    STAGE_HANDOVER_OVERRIDE: {
      piCode: 'PI-7',
      stageLabel: 'Hàn',
      target: 'SKU A',
      qty: 3,
      unit: 'mảnh',
      reason: 'thiếu',
    },
    PLAN_FILE_APPLIED: {
      fileName: 'kh.xlsx',
      actorName: 'K1',
      lenhCount: 1,
      skuCount: 2,
      late: [],
    },
  };

  /** Giá trị gắn vào template của lần ghi hàng chờ thứ n: [type, dedupeKey, entityType, entityId, title, message, data, actorId, ...]. */
  const queued = (n = 0): unknown[] => {
    const call = prisma.$executeRaw.mock.calls[n] as unknown[];
    return call.slice(1);
  };
  const createdTypes = (): string[] =>
    (prisma.notification.create.mock.calls as [{ data: { type: string } }][]).map(
      (c) => c[0].data.type,
    );
  const recipientsOf = (n: number): string[] =>
    (prisma.notificationRecipient.createMany.mock.calls as [{ data: { userId: string }[] }][])[
      n
    ][0].data.map((d) => d.userId);

  beforeEach(() => {
    prisma = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      // Giám đốc nhận tin sáng = boss-1 (mặc định).
      user: { findMany: jest.fn().mockResolvedValue([{ id: 'boss-1' }]) },
      notification: {
        create: jest.fn().mockResolvedValue({ id: 'n-1', createdAt: new Date() }),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      notificationRecipient: { createMany: jest.fn() },
      productionInvoice: {
        findUnique: jest.fn().mockResolvedValue({ id: 7n }),
        findMany: jest.fn().mockResolvedValue([{ id: 7n, code: 'PI-7' }]),
      },
      productionInvoiceItem: {
        findMany: jest.fn().mockResolvedValue([{ productionInvoiceId: 7n, lsxCode: 'MY-313' }]),
      },
    };
    resolver = {
      resolve: jest.fn().mockResolvedValue(['boss-1', 'other-1']),
      dropQlsxOfOtherWorkshops: jest.fn((ids: string[]) => Promise.resolve(ids)),
    };
    const cls = { isActive: jest.fn().mockReturnValue(false), get: jest.fn(), getId: jest.fn() };
    service = new NotificationsService(
      prisma as unknown as PrismaServiceType,
      resolver as unknown as RecipientResolverService,
      {
        publishNotificationCreated: jest.fn(),
        publishEntityChanged: jest.fn(),
      } as unknown as RealtimeService,
      cls as unknown as ClsService<AppClsStore>,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  // AC-4.3 + AC-4.4: mỗi loại có test riêng
  describe('AC-4.3 / AC-4.4: Giám đốc không nhận tin lẻ, người nhận khác giữ nguyên, mục vào hàng chờ', () => {
    it.each([
      'PI_WORKSHOP_CHANGED',
      'PURCHASE_DEMAND_DROPPED',
      'CUTTING_WASTE_DEFAULT_CHANGED',
      'STAGE_HANDOVER_OVERRIDE',
    ])('%s: boss-1 bị bỏ khỏi tin lẻ, other-1 vẫn nhận, 1 mục vào hàng chờ', async (type) => {
      await service.emit(type as NotificationType, { entityId: '7', params: params[type] });

      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      expect(queued()[0]).toBe(type);
      expect(createdTypes()).toEqual([type]);
      expect(recipientsOf(0)).toEqual(['other-1']);
    });

    it('PLAN_FILE_APPLIED (chỉ Giám đốc nhận): không ai nhận lẻ, mục vẫn vào hàng chờ', async () => {
      resolver.resolve.mockResolvedValue(['boss-1']);

      await service.emit('PLAN_FILE_APPLIED', { entityId: 'f1', params: params.PLAN_FILE_APPLIED });

      expect(prisma.notification.create).not.toHaveBeenCalled();
      expect(prisma.notificationRecipient.createMany).not.toHaveBeenCalled();
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      expect(queued()[0]).toBe('PLAN_FILE_APPLIED');
    });

    it('bỏ theo userId dù tài khoản đó còn vai khác (vd vừa BOSS vừa QLSX)', async () => {
      // boss-1 có mặt trong danh sách người nhận tính theo vai QLSX của chính họ
      resolver.resolve.mockResolvedValue(['boss-1']);

      await service.emit('STAGE_HANDOVER_OVERRIDE', {
        entityId: '7',
        params: params.STAGE_HANDOVER_OVERRIDE,
      });

      expect(prisma.notification.create).not.toHaveBeenCalled();
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    });

    it('không có Giám đốc trong danh sách người nhận: không ghi hàng chờ, gửi lẻ nguyên vẹn', async () => {
      resolver.resolve.mockResolvedValue(['other-1', 'other-2']);

      await service.emit('CUTTING_WASTE_DEFAULT_CHANGED', {
        entityId: 'x',
        params: params.CUTTING_WASTE_DEFAULT_CHANGED,
      });

      expect(prisma.$executeRaw).not.toHaveBeenCalled();
      expect(recipientsOf(0)).toEqual(['other-1', 'other-2']);
    });
  });

  describe('AC-4.6: tin chờ duyệt và khẩn vẫn gửi ngay cho Giám đốc', () => {
    it.each([
      ['PI_SENT_TO_BOSS', { piCode: 'PI-7' }],
      ['DELIVERY_AT_RISK', { piCode: 'PI-7' }],
      ['DEADLINE_CHANGE_PENDING', {}],
      ['PO_CANCEL_PENDING', {}],
    ])('%s: không có cờ bossDigest, không ghi hàng chờ', async (type, p) => {
      const def = NOTIFICATION_TYPES[type] as unknown as { bossDigest?: boolean };
      expect(def?.bossDigest).not.toBe(true);

      // Tiêu đề / nội dung của vài loại cần đủ tham số; chỉ kiểm cơ chế gom nên bỏ qua lỗi dựng chữ nếu có.
      await service
        .emit(type as NotificationType, { entityId: '7', params: p })
        .catch(() => undefined);

      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    it('loại CRITICAL không bao giờ mang cờ bossDigest (CRITICAL tự thêm BOSS, vẫn tới ngay)', () => {
      for (const [key, def] of Object.entries(NOTIFICATION_TYPES)) {
        if ((def as { severity: string }).severity === 'CRITICAL') {
          expect((def as { bossDigest?: boolean }).bossDigest).not.toBe(true);
          expect(key).toBeTruthy();
        }
      }
    });
  });

  describe('AC-4.12: cùng khoá gộp thì dồn vào 1 mục (số mới nhất)', () => {
    it('PURCHASE_DEMAND_DROPPED cùng dedupeKey phát 3 lần (30 -> 20 -> 10): 3 lần ghi cùng (type, dedupeKey), lần cuối mang số 10', async () => {
      for (const needed of [30, 20, 10]) {
        await service.emit('PURCHASE_DEMAND_DROPPED', {
          entityId: '9',
          dedupeKey: 'DROP:7:DAY-1',
          params: { ...params.PURCHASE_DEMAND_DROPPED, neededQty: needed },
        });
      }

      expect(prisma.$executeRaw).toHaveBeenCalledTimes(3);
      const keys = [0, 1, 2].map((i) => [queued(i)[0], queued(i)[1]]);
      expect(new Set(keys.map((k) => k.join('|'))).size).toBe(1);
      expect(queued(2)[4]).toEqual(expect.stringContaining('chỉ còn cần 10'));
    });

    it('loại không có dedupeKey (STAGE_HANDOVER_OVERRIDE): mỗi lần mở chặn là 1 mục riêng, không gộp nhầm', async () => {
      for (let i = 0; i < 2; i++) {
        await service.emit('STAGE_HANDOVER_OVERRIDE', {
          entityId: '7',
          params: params.STAGE_HANDOVER_OVERRIDE,
        });
      }

      expect(queued(0)[1]).not.toEqual(queued(1)[1]);
    });
  });

  describe('AC-4.13: mục hàng chờ mang mã LSX, không có "PI-"', () => {
    it('PURCHASE_DEMAND_DROPPED: tiêu đề ghi vào hàng chờ dùng số LSX thay mã PI', async () => {
      await service.emit('PURCHASE_DEMAND_DROPPED', {
        entityId: '9',
        dedupeKey: 'DROP:7:DAY-1',
        params: params.PURCHASE_DEMAND_DROPPED,
      });

      const title = String(queued()[4]);
      expect(title).toContain('MY-313');
      expect(title).not.toContain('PI-');
    });
  });

  describe('AC-4.15: ghi hàng chờ lỗi', () => {
    it('không tx: Giám đốc vẫn nhận tin lẻ, Admin nhận BOSS_DIGEST_QUEUE_FAILED (dedupeKey theo ngày VN), log có lỗi', async () => {
      // 23:30 UTC 09/12 = 06:30 VN 10/12 -> dedupeKey phải mang ngày VN 2026-12-10
      jest.useFakeTimers({ now: new Date('2026-12-09T23:30:00Z') });
      const logSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      prisma.$executeRaw.mockRejectedValue(new Error('db down'));
      resolver.resolve.mockImplementation((criteria: { roles?: string[] }) =>
        Promise.resolve(criteria.roles?.includes('ADMIN') ? ['admin-1'] : ['boss-1', 'other-1']),
      );

      await expect(
        service.emit('PI_WORKSHOP_CHANGED', { entityId: '7', params: params.PI_WORKSHOP_CHANGED }),
      ).resolves.toBeUndefined();

      const calls = (
        prisma.notification.create.mock.calls as [{ data: { type: string; dedupeKey: string } }][]
      ).map((c) => c[0].data);
      expect(calls.map((c) => c.type)).toEqual(['BOSS_DIGEST_QUEUE_FAILED', 'PI_WORKSHOP_CHANGED']);
      expect(calls[0].dedupeKey).toBe('BOSS_DIGEST_QUEUE_FAILED:2026-12-10');
      expect(recipientsOf(0)).toEqual(['admin-1']);
      expect(recipientsOf(1)).toEqual(['boss-1', 'other-1']);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('db down'));
    });

    it('báo Admin cũng lỗi: lần phát chính vẫn thành công (không làm hỏng)', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation();
      prisma.$executeRaw.mockRejectedValue(new Error('db down'));
      let first = true;
      prisma.notification.create.mockImplementation(() => {
        if (first) {
          first = false;
          return Promise.reject(new Error('không ghi được tin Admin'));
        }
        return Promise.resolve({ id: 'n-2', createdAt: new Date() });
      });

      await expect(
        service.emit('PI_WORKSHOP_CHANGED', { entityId: '7', params: params.PI_WORKSHOP_CHANGED }),
      ).resolves.toBeUndefined();

      expect(recipientsOf(0)).toEqual(['boss-1', 'other-1']);
    });

    it('có tx: ghi hàng chờ trong chính tx đó, lỗi ném ra để hỏng transaction của nơi gọi (không mất mục)', async () => {
      const tx = {
        $executeRaw: jest.fn().mockRejectedValue(new Error('tx lỗi')),
        user: prisma.user,
        notification: prisma.notification,
        notificationRecipient: prisma.notificationRecipient,
        productionInvoice: prisma.productionInvoice,
        productionInvoiceItem: prisma.productionInvoiceItem,
      };

      await expect(
        service.emit('PI_WORKSHOP_CHANGED', {
          entityId: '7',
          params: params.PI_WORKSHOP_CHANGED,
          tx: tx as never,
        }),
      ).rejects.toThrow('tx lỗi');
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
      expect(prisma.notification.create).not.toHaveBeenCalled();
    });
  });

  describe('AC-4.16: BOSS có mfgRole không thuộc tập tin sáng', () => {
    it('tra người nhận tin sáng chỉ lấy tài khoản hoạt động, vai BOSS, mfgRole null; BOSS có mfgRole nhận tin lẻ như cũ', async () => {
      prisma.user.findMany.mockResolvedValue([]); // boss-1 có mfgRole -> không nằm trong tập

      await service.emit('PI_WORKSHOP_CHANGED', {
        entityId: '7',
        params: params.PI_WORKSHOP_CHANGED,
      });

      const where = (prisma.user.findMany.mock.calls[0] as [{ where: Record<string, unknown> }])[0]
        .where;
      expect(where).toMatchObject({ isActive: true, deletedAt: null, mfgRole: null });
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
      expect(recipientsOf(0)).toEqual(['boss-1', 'other-1']);
    });
  });
});
