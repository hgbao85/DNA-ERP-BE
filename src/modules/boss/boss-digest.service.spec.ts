import { ConflictException, InternalServerErrorException } from '@nestjs/common';
import type { PrismaServiceType } from '../../prisma/prisma.service';
import type { BossOverview } from './boss-overview.types';
import { BossDigestService } from './boss-digest.service';

const OVERVIEW: BossOverview = {
  generatedAt: '2026-12-10T00:05:00.000Z',
  pendingApprovals: {
    skuNew: 2,
    productionOrders: { lenh: 2, sku: 4 },
    deadlineChange: 1,
    orderCancel: 0,
    total: 7,
  },
  delivery: { late: 0, dueSoon: 0, unknown: 0, rows: [] },
  materialsDue: { overdue: 0, deadlineToday: 0, rows: [] },
  errors: [],
};

const EMPTY: BossOverview = {
  ...OVERVIEW,
  pendingApprovals: {
    skuNew: 0,
    productionOrders: { lenh: 0, sku: 0 },
    deadlineChange: 0,
    orderCancel: 0,
    total: 0,
  },
};

// 07:05 giờ VN ngày 10/12/2026
const AT_0705 = new Date('2026-12-10T00:05:00Z');
// 06:59 giờ VN
const AT_0659 = new Date('2026-12-09T23:59:00Z');

describe('BossDigestService', () => {
  type Mocks = Record<string, jest.Mock>;
  interface EmitCall {
    dedupeKey: string;
    params: { lines: string; summary: string; recipientIds: string[] };
    tx: unknown;
  }
  let tx: {
    $queryRaw: jest.Mock;
    user: Mocks;
    bossDigestRun: Mocks;
    bossDigestItem: Mocks;
    notification: Mocks;
    notificationRecipient: Mocks;
  };
  let picked: { id: bigint }[];
  let queryCount: number;
  let prisma: { $transaction: jest.Mock };
  let notifications: { emit: jest.Mock; resolve: jest.Mock };
  let overview: { getOverview: jest.Mock };
  let service: BossDigestService;
  let locked: boolean;

  beforeEach(() => {
    locked = true;
    picked = [];
    queryCount = 0;
    tx = {
      // lần 1 trong mỗi transaction: khoá advisory; lần 2: chọn mục chưa gom
      $queryRaw: jest
        .fn()
        .mockImplementation(() => Promise.resolve(queryCount++ === 0 ? [{ locked }] : picked)),
      user: { findMany: jest.fn().mockResolvedValue([{ id: 'g1' }, { id: 'g2' }]) },
      bossDigestRun: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
      },
      bossDigestItem: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      notification: { findMany: jest.fn().mockResolvedValue([]) },
      notificationRecipient: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
    prisma = {
      $transaction: jest.fn((cb: (t: unknown) => unknown) => {
        queryCount = 0;
        return cb(tx);
      }),
    };
    notifications = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue(undefined),
    };
    overview = { getOverview: jest.fn().mockResolvedValue(OVERVIEW) };
    service = new BossDigestService(
      prisma as unknown as PrismaServiceType,
      notifications as never,
      overview as never,
    );
  });

  /** $queryRaw lần 2 trả danh sách mục chưa gom. */
  const pickedItems = (ids: bigint[]) => {
    picked = ids.map((id) => ({ id }));
  };

  it('trước 07:00 giờ VN (06:59) không làm gì (AC-4.1)', async () => {
    const r = await service.runOnce(AT_0659);

    expect(r).toBeNull();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(notifications.emit).not.toHaveBeenCalled();
  });

  it('07:05: gom mục, ghi lượt gom, mỗi người nhận đúng 1 tin với dedupeKey chứa ngày VN', async () => {
    pickedItems([11n, 12n]);
    tx.bossDigestItem.findMany.mockResolvedValue([
      {
        id: 11n,
        type: 'PI_WORKSHOP_CHANGED',
        dedupeKey: 'k1',
        title: 'LSX-1: đổi xưởng A → B',
        lastAt: new Date('2026-12-09T03:00:00Z'),
      },
    ]);

    const r = await service.runOnce(AT_0705);

    expect(r).toMatchObject({ locked: true, dayKey: '2026-12-10', recipients: 2, sent: true });
    expect(tx.bossDigestItem.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [11n, 12n] } },
      data: { digestKey: '2026-12-10', digestedAt: AT_0705 },
    });
    expect(tx.bossDigestRun.create).toHaveBeenCalledWith({
      data: { dayKey: '2026-12-10', ranAt: AT_0705, sent: false, itemCount: 2 },
    });
    expect(notifications.emit).toHaveBeenCalledTimes(2);
    const calls = notifications.emit.mock.calls as [string, EmitCall][];
    expect(calls.map((c) => c[1].dedupeKey).sort()).toEqual([
      'MORNING_BOSS_DIGEST:2026-12-10:g1',
      'MORNING_BOSS_DIGEST:2026-12-10:g2',
    ]);
    // cả 2 tin cùng nội dung (cùng mục), tạo TRONG transaction
    expect(calls[0][1].params.lines).toBe(calls[1][1].params.lines);
    expect(calls[0][1].params.lines).toContain('Đổi xưởng');
    expect(calls[0][1].params.recipientIds).toEqual(['g1']);
    expect(calls[0][1].tx).toBe(tx);
    expect(tx.bossDigestRun.update).toHaveBeenCalledWith({
      where: { dayKey: '2026-12-10' },
      data: { sent: true, itemCount: 1 },
    });
  });

  it('chạy lại trong ngày (dựng service mới): đã đủ tin thì không gửi thêm, không gom lại', async () => {
    tx.bossDigestRun.findUnique.mockResolvedValue({
      dayKey: '2026-12-10',
      sent: true,
      itemCount: 0,
    });
    tx.notification.findMany.mockResolvedValue([
      { dedupeKey: 'MORNING_BOSS_DIGEST:2026-12-10:g1' },
      { dedupeKey: 'MORNING_BOSS_DIGEST:2026-12-10:g2' },
    ]);

    const r = await service.runOnce(AT_0705);

    expect(r?.sent).toBe(true);
    expect(notifications.emit).not.toHaveBeenCalled();
    expect(tx.bossDigestRun.create).not.toHaveBeenCalled();
    expect(overview.getOverview).not.toHaveBeenCalled();
  });

  it('tài khoản Giám đốc tạo sau lượt gom: lượt kế chỉ gửi cho người chưa có tin, cùng mục (AC-4.10)', async () => {
    tx.bossDigestRun.findUnique.mockResolvedValue({
      dayKey: '2026-12-10',
      sent: true,
      itemCount: 3,
    });
    tx.notification.findMany.mockResolvedValue([
      { dedupeKey: 'MORNING_BOSS_DIGEST:2026-12-10:g1' },
    ]);

    const r = await service.runOnce(AT_0705);

    expect(r).toMatchObject({ sent: true, recipients: 1 });
    expect(notifications.emit).toHaveBeenCalledTimes(1);
    expect((notifications.emit.mock.calls[0] as [string, EmitCall])[1].dedupeKey).toBe(
      'MORNING_BOSS_DIGEST:2026-12-10:g2',
    );
    expect(tx.bossDigestItem.updateMany).not.toHaveBeenCalled();
  });

  it('cả 4 phần rỗng: không gửi, vẫn ghi lượt gom (sent = false); lượt kế không dựng lại (AC-4.7)', async () => {
    overview.getOverview.mockResolvedValue(EMPTY);

    const r = await service.runOnce(AT_0705);

    expect(r).toMatchObject({ sent: false, reason: 'Không có gì để báo hôm nay' });
    expect(notifications.emit).not.toHaveBeenCalled();
    expect(tx.bossDigestRun.create).toHaveBeenCalled();

    tx.bossDigestRun.findUnique.mockResolvedValue({
      dayKey: '2026-12-10',
      sent: false,
      itemCount: 0,
    });
    overview.getOverview.mockClear();
    await service.runOnce(new Date(AT_0705.getTime() + 3 * 3600_000));
    expect(overview.getOverview).not.toHaveBeenCalled();
    expect(notifications.emit).not.toHaveBeenCalled();
  });

  it('chưa có tài khoản Giám đốc nhận: không gom, mục vẫn chờ', async () => {
    tx.user.findMany.mockResolvedValue([]);

    const r = await service.runOnce(AT_0705);

    expect(r?.sent).toBe(false);
    expect(tx.bossDigestRun.create).not.toHaveBeenCalled();
    expect(tx.bossDigestItem.updateMany).not.toHaveBeenCalled();
  });

  it('khoá bận: bỏ lượt, không làm gì', async () => {
    locked = false;

    const r = await service.runOnce(AT_0705);

    expect(r?.locked).toBe(false);
    expect(notifications.emit).not.toHaveBeenCalled();
    expect(tx.bossDigestRun.create).not.toHaveBeenCalled();
  });

  it('dựng lỗi: Admin nhận MORNING_BOSS_DIGEST_FAILED (1 tin / ngày), thử lại sau 60 phút, thành công thì đóng tin lỗi (AC-4.8)', async () => {
    overview.getOverview.mockRejectedValueOnce(new Error('nguồn hỏng'));

    const r1 = await service.runOnce(AT_0705);

    expect(r1).toBeNull();
    expect(notifications.emit).toHaveBeenCalledTimes(1);
    expect(notifications.emit).toHaveBeenCalledWith('MORNING_BOSS_DIGEST_FAILED', {
      entityId: 'boss-digest-failed',
      dedupeKey: 'MORNING_BOSS_DIGEST_FAILED:2026-12-10',
      params: { reason: 'nguồn hỏng' },
    });

    // 30 phút sau: chưa thử lại
    prisma.$transaction.mockClear();
    expect(await service.runOnce(new Date(AT_0705.getTime() + 30 * 60_000))).toBeNull();
    expect(prisma.$transaction).not.toHaveBeenCalled();

    // 61 phút sau: thử lại, thành công -> đóng tin lỗi
    const r3 = await service.runOnce(new Date(AT_0705.getTime() + 61 * 60_000));
    expect(r3?.sent).toBe(true);
    expect(notifications.resolve).toHaveBeenCalledWith({
      entityType: 'MORNING_DIGEST',
      entityId: 'boss-digest-failed',
      types: ['MORNING_BOSS_DIGEST_FAILED'],
    });
  });

  it('gửi lại (Admin): dựng lại cho MỌI người nhận kể cả đã có tin, ghi đè (không ra tin thứ 2)', async () => {
    tx.bossDigestRun.findUnique.mockResolvedValue({
      dayKey: '2026-12-10',
      sent: true,
      itemCount: 3,
    });
    tx.notification.findMany.mockResolvedValue([
      { dedupeKey: 'MORNING_BOSS_DIGEST:2026-12-10:g1' },
      { dedupeKey: 'MORNING_BOSS_DIGEST:2026-12-10:g2' },
    ]);
    tx.bossDigestItem.findMany.mockResolvedValue([
      { id: 1n, type: 'PLAN_FILE_APPLIED', dedupeKey: 'a', title: 'Áp file', lastAt: AT_0705 },
      { id: 2n, type: 'PLAN_FILE_APPLIED', dedupeKey: 'b', title: 'Áp file 2', lastAt: AT_0705 },
      { id: 3n, type: 'PLAN_FILE_APPLIED', dedupeKey: 'c', title: 'Áp file 3', lastAt: AT_0705 },
    ]);

    const r = await service.resend(AT_0705);

    expect(r).toEqual({
      dayKey: '2026-12-10',
      recipients: 2,
      itemCount: 3,
      sent: true,
      reason: null,
    });
    expect(notifications.emit).toHaveBeenCalledTimes(2);
    // không gom lại mục (đã gom hôm nay)
    expect(tx.bossDigestItem.updateMany).not.toHaveBeenCalled();
    const lines = (notifications.emit.mock.calls[0] as [string, EmitCall])[1].params.lines;
    expect(lines).toContain('Áp file Kế hoạch SX (3)');
  });

  it('gửi lại lúc khoá bận -> 409 đúng câu', async () => {
    locked = false;

    await expect(service.resend(AT_0705)).rejects.toThrow(ConflictException);
    await expect(service.resend(AT_0705)).rejects.toThrow(
      'Tin sáng Giám đốc đang được dựng - thử lại sau 1 phút',
    );
  });

  it('gửi lại lỗi dựng -> 500 tiếng Việt, không phát tin lỗi thay Admin đang bấm', async () => {
    overview.getOverview.mockRejectedValue(new Error('nguồn hỏng'));

    await expect(service.resend(AT_0705)).rejects.toThrow(InternalServerErrorException);
    expect(notifications.emit).not.toHaveBeenCalled();
  });

  it('gửi lại khi rỗng: sent = false kèm lý do', async () => {
    overview.getOverview.mockResolvedValue(EMPTY);

    const r = await service.resend(AT_0705);

    expect(r).toMatchObject({ sent: false, reason: 'Không có gì để báo hôm nay' });
  });

  it('PURCHASE_DEMAND_DROPPED: người mua đã xử lý (không còn người nhận mở) -> ghi thêm "(người mua đã xử lý)"', async () => {
    tx.bossDigestItem.findMany.mockResolvedValue([
      {
        id: 1n,
        type: 'PURCHASE_DEMAND_DROPPED',
        dedupeKey: 'PURCHASE_DEMAND_DROPPED:x',
        title: 'LSX-9: Dây chỉ còn cần 10',
        lastAt: AT_0705,
      },
    ]);
    // lần 1 findMany notification = kiểm tin đã gửi (rỗng); lần 2 = tra tin gốc của người mua
    tx.notification.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { dedupeKey: 'PURCHASE_DEMAND_DROPPED:x', recipients: [{ resolvedAt: new Date() }] },
      ]);

    await service.runOnce(AT_0705);

    const lines = (notifications.emit.mock.calls[0] as [string, EmitCall])[1].params.lines;
    expect(lines).toContain('(người mua đã xử lý)');
  });
});
