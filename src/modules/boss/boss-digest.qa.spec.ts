/**
 * QA (tester-unit #3) - gói màn Sếp việc 4, PHÍA DỰNG + GỬI tin sáng Giám đốc (AC-4.1, 4.2, 4.5, 4.7 - 4.11, 4.14, Q10).
 * Mock prisma / NotificationsService / BossOverviewService; giờ giả cố định theo giờ VN (UTC+7). SQL thật do tester-api kiểm.
 */
import { ConflictException } from '@nestjs/common';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { BossDigestService } from './boss-digest.service';
import { BossOverviewService } from './boss-overview.service';
import { BOSS_OVERVIEW_ERROR_DELIVERY, BossOverview } from './boss-overview.types';

const T_0659_VN = new Date('2026-12-09T23:59:00Z'); // 06:59 VN 10/12
const T_0030_VN = new Date('2026-12-09T17:30:00Z'); // 00:30 VN 10/12
const T_0705_VN = new Date('2026-12-10T00:05:00Z'); // 07:05 VN 10/12
const T_0900_VN = new Date('2026-12-10T02:00:00Z'); // 09:00 VN 10/12

const emptyOverview = (): BossOverview => ({
  generatedAt: T_0705_VN.toISOString(),
  pendingApprovals: {
    skuNew: 0,
    productionOrders: { lenh: 0, sku: 0 },
    deadlineChange: 0,
    orderCancel: 0,
    total: 0,
  },
  delivery: { late: 0, dueSoon: 0, unknown: 0, rows: [] },
  materialsDue: { overdue: 0, deadlineToday: 0, rows: [] },
  errors: [],
});

/** Trạng thái như AC-3.2 / 3.4 / 3.5: 7 việc chờ duyệt, A trễ, B sắp trễ, 1 vật tư quá hạn + 1 hạn hôm nay. */
const busyOverview = (): BossOverview => ({
  ...emptyOverview(),
  pendingApprovals: {
    skuNew: 2,
    productionOrders: { lenh: 2, sku: 4 },
    deadlineChange: 1,
    orderCancel: 0,
    total: 7,
  },
  delivery: {
    late: 1,
    dueSoon: 1,
    unknown: 0,
    rows: [
      {
        piId: '1',
        displayCode: 'MY-1',
        skuCodes: ['A'],
        deadline: '2026-12-09',
        daysLeft: -1,
        status: 'LATE',
      },
      {
        piId: '2',
        displayCode: 'MY-2',
        skuCodes: ['B'],
        deadline: '2026-12-12',
        daysLeft: 2,
        status: 'DUE_SOON',
      },
    ],
  },
  materialsDue: { overdue: 1, deadlineToday: 1, rows: [] },
});

interface QueuedItem {
  id: bigint;
  type: string;
  dedupeKey: string;
  title: string;
  lastAt: Date;
  createdAt: Date;
}
const item = (n: number, type = 'PI_WORKSHOP_CHANGED', title?: string): QueuedItem => ({
  id: BigInt(n),
  type,
  dedupeKey: `${type}:${n}`,
  title: title ?? `MY-${n}: đổi xưởng Phú An → Phước An`,
  lastAt: new Date(T_0705_VN.getTime() - n * 60_000),
  createdAt: new Date(T_0705_VN.getTime() - n * 60_000),
});

describe('BossDigestService - dựng / gửi tin sáng Giám đốc (QA việc 4)', () => {
  let service: BossDigestService;
  let notifications: { emit: jest.Mock; resolve: jest.Mock };
  let overview: { getOverview: jest.Mock };
  let prisma: { $transaction: jest.Mock };
  let tx: {
    $queryRaw: jest.Mock;
    user: { findMany: jest.Mock };
    bossDigestRun: {
      findUnique: jest.Mock;
      findFirst: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
    bossDigestItem: { updateMany: jest.Mock; findMany: jest.Mock };
    notification: { findMany: jest.Mock };
    notificationRecipient: { updateMany: jest.Mock };
  };
  /** Mục hàng chờ "chưa gom" mà câu SELECT ... FOR UPDATE SKIP LOCKED sẽ chọn. */
  let pending: QueuedItem[];
  /** Mục đã gom hôm nay (digestKey = ngày) mà findMany trả về. */
  let gathered: QueuedItem[];
  /** Tin MORNING_BOSS_DIGEST hôm nay đã có (dedupeKey). */
  let existingDigestKeys: string[];

  const makeService = () =>
    new BossDigestService(
      prisma as unknown as PrismaServiceType,
      notifications as unknown as NotificationsService,
      overview as unknown as BossOverviewService,
    );

  const emitCalls = () =>
    notifications.emit.mock.calls as [
      string,
      {
        dedupeKey?: string;
        entityId?: string;
        params: { summary: string; lines: string; recipientIds: string[] } & { reason?: string };
        tx?: unknown;
      },
    ][];
  const digestEmits = () => emitCalls().filter((c) => c[0] === 'MORNING_BOSS_DIGEST');
  const failedEmits = () => emitCalls().filter((c) => c[0] === 'MORNING_BOSS_DIGEST_FAILED');

  beforeEach(() => {
    pending = [];
    gathered = [];
    existingDigestKeys = [];
    notifications = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue(0),
    };
    overview = { getOverview: jest.fn().mockResolvedValue(emptyOverview()) };
    tx = {
      $queryRaw: jest.fn(),
      user: { findMany: jest.fn().mockResolvedValue([{ id: 'boss-1' }]) },
      bossDigestRun: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn((a: { data: Record<string, unknown> }) => Promise.resolve(a.data)),
        update: jest.fn().mockResolvedValue({}),
      },
      bossDigestItem: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn(() => Promise.resolve(gathered)),
      },
      notification: {
        findMany: jest.fn((a: { where: { type: string } }) =>
          Promise.resolve(
            a.where.type === 'MORNING_BOSS_DIGEST'
              ? existingDigestKeys.map((dedupeKey) => ({ dedupeKey }))
              : [],
          ),
        ),
      },
      notificationRecipient: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
    // 1 lượt: lấy khoá advisory (lần $queryRaw đầu), rồi chọn mục chưa gom (lần hai).
    tx.$queryRaw.mockImplementation((strings: TemplateStringsArray) =>
      Promise.resolve(
        strings.join('?').includes('pg_try_advisory_xact_lock')
          ? [{ locked: true }]
          : pending.map((p) => ({ id: p.id })),
      ),
    );
    prisma = { $transaction: jest.fn((fn: (t: unknown) => Promise<unknown>) => fn(tx)) };
    service = makeService();
  });

  describe('AC-4.1: chỉ gửi từ 07:00 giờ VN, 1 lần / ngày VN', () => {
    it.each([
      ['06:59 VN 10/12 (23:59Z hôm trước)', T_0659_VN],
      ['00:30 VN 10/12 (17:30Z hôm trước)', T_0030_VN],
    ])('%s: không dựng, không tin', async (_label, now) => {
      overview.getOverview.mockResolvedValue(busyOverview());

      const r = await service.runOnce(now);

      expect(r).toBeNull();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(notifications.emit).not.toHaveBeenCalled();
    });

    it('07:05 VN 10/12 có việc chờ duyệt: mỗi người nhận đúng 1 tin, dedupeKey chứa 2026-12-10, gửi trong cùng transaction', async () => {
      tx.user.findMany.mockResolvedValue([{ id: 'boss-1' }, { id: 'boss-2' }]);
      overview.getOverview.mockResolvedValue(busyOverview());

      const r = await service.runOnce(T_0705_VN);

      expect(r).toMatchObject({ dayKey: '2026-12-10', sent: true, recipients: 2 });
      expect(digestEmits().map((c) => c[1].dedupeKey)).toEqual([
        'MORNING_BOSS_DIGEST:2026-12-10:boss-1',
        'MORNING_BOSS_DIGEST:2026-12-10:boss-2',
      ]);
      for (const c of digestEmits()) expect(c[1].tx).toBe(tx);
    });

    it('chạy lại trong ngày (dựng service mới như sau khởi động lại): tin đã có thì không ra tin thứ 2', async () => {
      overview.getOverview.mockResolvedValue(busyOverview());
      await service.runOnce(T_0705_VN);
      expect(digestEmits()).toHaveLength(1);

      // Máy chủ khởi động lại: đã có BossDigestRun sent=true + tin của boss-1 trong DB
      tx.bossDigestRun.findUnique.mockResolvedValue({
        dayKey: '2026-12-10',
        sent: true,
        itemCount: 0,
      });
      existingDigestKeys = ['MORNING_BOSS_DIGEST:2026-12-10:boss-1'];
      notifications.emit.mockClear();
      const restarted = makeService();
      await restarted.runOnce(T_0900_VN);

      expect(notifications.emit).not.toHaveBeenCalled();
    });

    it('tin sáng lấy ngày theo giờ VN: 00:05Z ngày 11/12 (07:05 VN) mang 2026-12-11, không phải ngày UTC cũ', async () => {
      overview.getOverview.mockResolvedValue(busyOverview());

      const r = await service.runOnce(new Date('2026-12-11T00:05:00Z'));

      expect(r?.dayKey).toBe('2026-12-11');
      expect(digestEmits()[0][1].dedupeKey).toBe('MORNING_BOSS_DIGEST:2026-12-11:boss-1');
    });
  });

  describe('AC-4.2 / AC-4.14: nội dung tin', () => {
    it('có đủ 3 nhóm số cùng số của BossOverviewService; link do loại tin MORNING_BOSS_DIGEST lo', async () => {
      overview.getOverview.mockResolvedValue(busyOverview());

      await service.runOnce(T_0705_VN);

      const { lines, summary } = digestEmits()[0][1].params;
      expect(lines).toContain('SKU mới 2 · Lệnh SX 2 lệnh (4 SKU) · Đổi mốc 1 · Huỷ lệnh 0');
      expect(lines).toContain('Trễ 1 lệnh · Sắp trễ 1 lệnh');
      expect(lines).toContain('Vật tư quá hạn 1 · hạn hôm nay 1');
      expect(summary).toEqual(expect.any(String));
      expect(digestEmits()[0][1].params.recipientIds).toEqual(['boss-1']);
    });

    it('Bảng mốc lỗi (delivery = null): vẫn gửi chờ duyệt + vật tư, kèm dòng "Chưa lấy được lệnh trễ / sắp trễ hạn giao"', async () => {
      overview.getOverview.mockResolvedValue({
        ...busyOverview(),
        delivery: null,
        errors: [BOSS_OVERVIEW_ERROR_DELIVERY],
      });

      const r = await service.runOnce(T_0705_VN);

      expect(r?.sent).toBe(true);
      const { lines } = digestEmits()[0][1].params;
      expect(lines).toContain('Chưa lấy được lệnh trễ / sắp trễ hạn giao');
      expect(lines).toContain('SKU mới 2');
      expect(lines).toContain('Vật tư quá hạn 1');
    });

    it('chỉ mỗi dòng báo lỗi Bảng mốc (mọi thứ khác rỗng) thì không đáng gửi tin', async () => {
      overview.getOverview.mockResolvedValue({
        ...emptyOverview(),
        delivery: null,
        errors: [BOSS_OVERVIEW_ERROR_DELIVERY],
      });

      const r = await service.runOnce(T_0705_VN);

      expect(r?.sent).toBe(false);
      expect(notifications.emit).not.toHaveBeenCalled();
    });
  });

  describe('AC-4.5: mục chỉ vào lượt gom khi tạo TRƯỚC giờ chạy', () => {
    it('lượt gom chọn mục theo createdAt <= giờ chạy và đánh dấu đúng các id đã chọn (digestKey = ngày, digestedAt = giờ chạy)', async () => {
      pending = [item(1), item(2)];
      gathered = pending;

      await service.runOnce(T_0900_VN); // máy chủ ngủ tới 09:00

      const calls = tx.$queryRaw.mock.calls as unknown[][];
      const pickCall = calls.find(
        (c) => !(c[0] as TemplateStringsArray).join('?').includes('pg_try_advisory_xact_lock'),
      ) as unknown[];
      expect((pickCall[0] as TemplateStringsArray).join('?')).toMatch(/createdAt.*<=/s);
      expect(pickCall[1]).toEqual(T_0900_VN);
      expect(tx.bossDigestItem.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [1n, 2n] } },
        data: { digestKey: '2026-12-10', digestedAt: T_0900_VN },
      });
    });

    it('hôm nay đã có lượt gom: mục phát sinh sau đó KHÔNG bị gom, tin hôm nay không bị gửi lại / sửa', async () => {
      tx.bossDigestRun.findUnique.mockResolvedValue({
        dayKey: '2026-12-10',
        sent: true,
        itemCount: 1,
      });
      existingDigestKeys = ['MORNING_BOSS_DIGEST:2026-12-10:boss-1'];
      pending = [item(5)]; // mục 09:05, sau lượt gom 07:00

      await service.runOnce(T_0900_VN);

      expect(tx.bossDigestItem.updateMany).not.toHaveBeenCalled();
      expect(tx.bossDigestRun.create).not.toHaveBeenCalled();
      expect(notifications.emit).not.toHaveBeenCalled();
    });
  });

  describe('AC-4.7: cả 4 phần rỗng thì không gửi', () => {
    it('07:05 không gì để báo: sent=false, lý do tiếng Việt, vẫn ghi lượt gom; lượt sau trong ngày không dựng lại', async () => {
      const r = await service.runOnce(T_0705_VN);

      expect(r).toMatchObject({ sent: false, reason: 'Không có gì để báo hôm nay' });
      expect(notifications.emit).not.toHaveBeenCalled();
      expect(tx.bossDigestRun.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ dayKey: '2026-12-10', sent: false }) as unknown,
      });

      // 09:00: đã có lượt gom (sent=false); mục "để biết" mới (09:00) phải đợi hôm sau
      tx.bossDigestRun.findUnique.mockResolvedValue({
        dayKey: '2026-12-10',
        sent: false,
        itemCount: 0,
      });
      pending = [item(9)];
      overview.getOverview.mockResolvedValue(busyOverview());
      const r2 = await service.runOnce(T_0900_VN);
      expect(r2?.sent).toBe(false);
      expect(notifications.emit).not.toHaveBeenCalled();
      expect(tx.bossDigestItem.updateMany).not.toHaveBeenCalled();
    });

    it('chưa có tài khoản Giám đốc nhận tin sáng: không gom (mục vẫn chờ cho tài khoản tạo sau)', async () => {
      tx.user.findMany.mockResolvedValue([]);
      pending = [item(1)];

      const r = await service.runOnce(T_0705_VN);

      expect(r?.sent).toBe(false);
      expect(tx.bossDigestItem.updateMany).not.toHaveBeenCalled();
      expect(tx.bossDigestRun.create).not.toHaveBeenCalled();
    });
  });

  describe('AC-4.8: lỗi dựng tin -> báo Admin, mục không mất, thử lại sau 60 phút', () => {
    it('dựng lỗi: Admin nhận MORNING_BOSS_DIGEST_FAILED (1 tin / ngày) kèm lý do; không ném ra ngoài; chưa thử lại trước 60 phút; thử lại thành công thì đóng tin lỗi', async () => {
      overview.getOverview.mockRejectedValueOnce(new Error('db đứt'));
      overview.getOverview.mockResolvedValue(busyOverview());

      const r = await service.runOnce(T_0705_VN);

      expect(r).toBeNull();
      expect(failedEmits()).toHaveLength(1);
      expect(failedEmits()[0][1].dedupeKey).toBe('MORNING_BOSS_DIGEST_FAILED:2026-12-10');
      expect(failedEmits()[0][1].entityId).toBe('boss-digest-failed');
      expect(failedEmits()[0][1].params.reason).toContain('db đứt');
      expect(notifications.resolve).not.toHaveBeenCalled();

      // 30 phút sau: chưa thử lại
      prisma.$transaction.mockClear();
      expect(await service.runOnce(new Date(T_0705_VN.getTime() + 30 * 60_000))).toBeNull();
      expect(prisma.$transaction).not.toHaveBeenCalled();

      // 61 phút sau: thử lại, gửi được, tin lỗi tự đóng
      const r2 = await service.runOnce(new Date(T_0705_VN.getTime() + 61 * 60_000));
      expect(r2?.sent).toBe(true);
      expect(digestEmits()).toHaveLength(1);
      expect(notifications.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          entityId: 'boss-digest-failed',
          types: ['MORNING_BOSS_DIGEST_FAILED'],
        }),
      );
    });

    it('lỗi giữa chừng (gửi tin thứ 2 hỏng): lỗi được ném khỏi transaction để rollback, mục không bị giữ lại đánh dấu', async () => {
      tx.user.findMany.mockResolvedValue([{ id: 'boss-1' }, { id: 'boss-2' }]);
      overview.getOverview.mockResolvedValue(busyOverview());
      pending = [item(1)];
      gathered = pending;
      notifications.emit.mockImplementation((type: string, o: { dedupeKey?: string }) =>
        type === 'MORNING_BOSS_DIGEST' && o.dedupeKey?.endsWith('boss-2')
          ? Promise.reject(new Error('gửi hỏng'))
          : Promise.resolve(),
      );

      await expect(service.buildAndSend('2026-12-10', { now: T_0705_VN })).rejects.toThrow(
        'gửi hỏng',
      );
      // lượt gom chỉ có tác dụng trong transaction (mock $transaction không rollback giùm) - chốt: không có lệnh ghi ngoài tx
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it('khoá advisory bận: bỏ lượt, không làm gì', async () => {
      tx.$queryRaw.mockResolvedValue([{ locked: false }]);

      const r = await service.runOnce(T_0705_VN);

      expect(r).toMatchObject({ locked: false, sent: false });
      expect(notifications.emit).not.toHaveBeenCalled();
      expect(tx.bossDigestItem.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('AC-4.9 / Q10: dòng "để biết"', () => {
    it('20 mục Đổi xưởng: hiện 5 mục + "và 15 mục khác"', async () => {
      gathered = Array.from({ length: 20 }, (_, i) => item(i + 1));
      pending = gathered;

      await service.runOnce(T_0705_VN);

      const { lines } = digestEmits()[0][1].params;
      expect(lines).toContain('Đổi xưởng (20)');
      expect(lines).toContain('và 15 mục khác');
      expect(lines.split('MY-').length - 1).toBe(5);
    });

    it('PURCHASE_DEMAND_DROPPED mà tin gốc không còn ai mở: vẫn nêu, kèm "(người mua đã xử lý)"; còn người mở thì không kèm', async () => {
      gathered = [
        item(1, 'PURCHASE_DEMAND_DROPPED', 'MY-1: Dây D chỉ còn cần 10 m, đã ký mua 30'),
        item(2, 'PURCHASE_DEMAND_DROPPED', 'MY-2: Nệm chỉ còn cần 5 m, đã ký mua 9'),
      ];
      pending = gathered;
      tx.notification.findMany.mockImplementation((a: { where: { type: string } }) =>
        Promise.resolve(
          a.where.type === 'PURCHASE_DEMAND_DROPPED'
            ? [
                {
                  dedupeKey: 'PURCHASE_DEMAND_DROPPED:1',
                  recipients: [{ resolvedAt: new Date() }],
                },
                { dedupeKey: 'PURCHASE_DEMAND_DROPPED:2', recipients: [{ resolvedAt: null }] },
              ]
            : [],
        ),
      );

      await service.runOnce(T_0705_VN);

      const { lines } = digestEmits()[0][1].params;
      expect(lines).toContain('MY-1: Dây D chỉ còn cần 10 m, đã ký mua 30 (người mua đã xử lý)');
      expect(lines).toContain('MY-2: Nệm chỉ còn cần 5 m, đã ký mua 9');
      expect(lines).not.toContain('MY-2: Nệm chỉ còn cần 5 m, đã ký mua 9 (người mua đã xử lý)');
    });

    it('nội dung dùng mã LSX từ tiêu đề mục (không tự chèn mã PI)', async () => {
      gathered = [item(7)];
      pending = gathered;

      await service.runOnce(T_0705_VN);

      expect(digestEmits()[0][1].params.lines).not.toContain('PI-');
    });
  });

  describe('AC-4.10: nhiều tài khoản Giám đốc, tài khoản tạo sau', () => {
    it('G1, G2 và 3 mục: mỗi người 1 tin có đủ 3 mục; G3 tạo lúc 09:00 thì lượt kế chỉ G3 nhận, đủ 3 mục đó', async () => {
      gathered = [item(1), item(2), item(3)];
      pending = gathered;
      tx.user.findMany.mockResolvedValue([{ id: 'g1' }, { id: 'g2' }]);

      await service.runOnce(T_0705_VN);

      expect(digestEmits().map((c) => c[1].params.recipientIds)).toEqual([['g1'], ['g2']]);
      for (const c of digestEmits()) expect(c[1].params.lines).toContain('Đổi xưởng (3)');

      // 09:00: có G3; lượt gom hôm nay đã có (sent) và g1, g2 đã có tin
      notifications.emit.mockClear();
      tx.user.findMany.mockResolvedValue([{ id: 'g1' }, { id: 'g2' }, { id: 'g3' }]);
      tx.bossDigestRun.findUnique.mockResolvedValue({
        dayKey: '2026-12-10',
        sent: true,
        itemCount: 3,
      });
      existingDigestKeys = [
        'MORNING_BOSS_DIGEST:2026-12-10:g1',
        'MORNING_BOSS_DIGEST:2026-12-10:g2',
      ];
      const r = await service.runOnce(T_0900_VN);

      expect(r).toMatchObject({ sent: true, recipients: 1 });
      expect(digestEmits()).toHaveLength(1);
      expect(digestEmits()[0][1].dedupeKey).toBe('MORNING_BOSS_DIGEST:2026-12-10:g3');
      expect(digestEmits()[0][1].params.lines).toContain('Đổi xưởng (3)');
    });
  });

  describe('AC-4.11: Admin gửi lại', () => {
    it('hôm nay đã gửi 3 mục: gửi lại dựng lại cho MỌI người nhận cùng dedupeKey ngày (ghi đè, không tin thứ 2), vẫn đủ 3 mục', async () => {
      gathered = [item(1), item(2), item(3)];
      tx.user.findMany.mockResolvedValue([{ id: 'g1' }, { id: 'g2' }]);
      tx.bossDigestRun.findUnique.mockResolvedValue({
        dayKey: '2026-12-10',
        sent: true,
        itemCount: 3,
      });
      existingDigestKeys = [
        'MORNING_BOSS_DIGEST:2026-12-10:g1',
        'MORNING_BOSS_DIGEST:2026-12-10:g2',
      ];
      overview.getOverview.mockResolvedValue(busyOverview());

      const r = await service.resend(T_0900_VN);

      expect(r).toEqual({
        dayKey: '2026-12-10',
        recipients: 2,
        itemCount: 3,
        sent: true,
        reason: null,
      });
      expect(digestEmits().map((c) => c[1].dedupeKey)).toEqual([
        'MORNING_BOSS_DIGEST:2026-12-10:g1',
        'MORNING_BOSS_DIGEST:2026-12-10:g2',
      ]);
      for (const c of digestEmits()) expect(c[1].params.lines).toContain('Đổi xưởng (3)');
      // mục đã gom không bị gom lại / mất
      expect(tx.bossDigestItem.updateMany).not.toHaveBeenCalled();
    });

    it('lượt hẹn giờ đang giữ khoá: 409 "Tin sáng Giám đốc đang được dựng - thử lại sau 1 phút"', async () => {
      tx.$queryRaw.mockResolvedValue([{ locked: false }]);

      const err = await service.resend(T_0900_VN).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).message).toBe(
        'Tin sáng Giám đốc đang được dựng - thử lại sau 1 phút',
      );
      expect(notifications.emit).not.toHaveBeenCalled();
    });

    it('không có gì để báo: sent=false, reason "Không có gì để báo hôm nay"', async () => {
      tx.bossDigestRun.findUnique.mockResolvedValue({
        dayKey: '2026-12-10',
        sent: true,
        itemCount: 0,
      });

      const r = await service.resend(T_0900_VN);

      expect(r).toMatchObject({
        dayKey: '2026-12-10',
        sent: false,
        reason: 'Không có gì để báo hôm nay',
      });
    });

    it('dùng đúng khoá advisory "boss-digest"', async () => {
      await service.resend(T_0900_VN);

      const lockCall = tx.$queryRaw.mock.calls[0] as unknown[];
      expect((lockCall[0] as TemplateStringsArray).join('?')).toContain(
        'pg_try_advisory_xact_lock',
      );
      expect(lockCall[1]).toBe('boss-digest');
    });
  });
});
