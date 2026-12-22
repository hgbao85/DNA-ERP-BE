import { Prisma } from '../../generated/prisma/client';
import { DATA_HEALTH_AREAS } from './data-health.areas';
import { DataHealthCheck } from './data-health.checks';
import { DataHealthService } from './data-health.service';

/** Phép kiểm giả có `area` - ép qua unknown để biên dịch được cả khi kiểu cũ chưa có `area`. */
const check = (code: string, area: string, severity: 'HIGH' | 'MEDIUM' | 'LOW'): DataHealthCheck =>
  ({
    code,
    area,
    title: `Phép ${code}`,
    severity,
    description: 'mô tả',
    hint: 'gợi ý',
    columns: [{ key: 'vat_tu', label: 'Vật tư' }],
    sql: Prisma.sql`SELECT 1`,
  }) as unknown as DataHealthCheck;

describe('DataHealthService.getReport - sơ đồ trạng thái (AC1, AC8, AC9)', () => {
  // 00:05 giờ VN 20/12/2026.
  const RUN_AT = new Date('2026-12-19T17:05:00.000Z');
  const NOW_FRESH = new Date('2026-12-20T16:59:00.000Z'); // 23:59 VN 20/12
  const NOW_STALE = new Date('2026-12-20T17:00:00.000Z'); // 00:00 VN 21/12

  let prisma: {
    dataHealthRun: { findFirst: jest.Mock; findMany: jest.Mock };
    dataHealthFinding: { findMany: jest.Mock };
  };
  let service: DataHealthService;

  const lastRun = (trigger: 'CRON' | 'MANUAL', summary: Record<string, number>) => ({
    id: 1n,
    trigger,
    startedAt: RUN_AT,
    finishedAt: RUN_AT,
    summary,
    error: null,
  });
  const finding = (id: bigint, checkCode: string, firstSeenAt: Date) => ({
    id,
    checkCode,
    entityKey: `k:${id}`,
    detail: { vat_tu: 'X' },
    firstSeenAt,
    lastSeenAt: RUN_AT,
  });
  const OLD = new Date('2026-12-01T00:00:00.000Z');

  beforeEach(() => {
    prisma = {
      dataHealthRun: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      dataHealthFinding: { findMany: jest.fn().mockResolvedValue([]) },
    };
    service = new DataHealthService(
      prisma as never,
      { emit: jest.fn(), resolve: jest.fn() } as never,
    );
    service.checks = [
      check('K1', 'KCS', 'HIGH'),
      check('K2', 'KCS', 'LOW'),
      check('M1', 'MUA_HANG', 'MEDIUM'),
      check('N1', 'NGUOI_MAY', 'LOW'),
    ];
  });

  it('AC1: areas đủ 14 đúng thứ tự; mỗi checks[].area giữ đúng bước đã khai', async () => {
    const report = await service.getReport(NOW_FRESH);

    expect(report.areas).toHaveLength(14);
    expect(report.areas.map((a) => a.code)).toEqual(DATA_HEALTH_AREAS.map((a) => a.code));
    // Thứ tự A3 (B1): Cắt sắt đứng trước Sếp duyệt.
    expect(report.areas.map((a) => a.code)).toEqual([
      'DINH_MUC',
      'DON_LENH',
      'CAT_SAT',
      'SEP_DUYET',
      'MUA_HANG',
      'TON_KHO',
      'PHIEU_KHO',
      'PHOI_HAN_SON',
      'KCS',
      'DONG_GOI_GIAO',
      'GO_SOFA',
      'PHU_TAI',
      'NGUOI_MAY',
      'VIEC_NEN',
    ]);
    expect(report.checks.map((c) => [c.code, c.area])).toEqual([
      ['K1', 'KCS'],
      ['K2', 'KCS'],
      ['M1', 'MUA_HANG'],
      ['N1', 'NGUOI_MAY'],
    ]);
  });

  it('AC8: tổng openCount = totalOpen, tổng newCount = newCount, checkCount mỗi bước = số phép kiểm', async () => {
    const SEEN_IN_RUN = new Date('2026-12-19T17:05:30.000Z'); // sau khi lần chạy bắt đầu -> "mới"
    prisma.dataHealthRun.findFirst
      .mockResolvedValueOnce(lastRun('CRON', { K1: 2, K2: 0, M1: 1, N1: 0 }))
      .mockResolvedValueOnce(null);
    prisma.dataHealthFinding.findMany.mockResolvedValue([
      finding(1n, 'K1', SEEN_IN_RUN),
      finding(2n, 'K1', OLD),
      finding(3n, 'M1', SEEN_IN_RUN),
    ]);

    const report = await service.getReport(NOW_FRESH);

    expect(report.totalOpen).toBe(3);
    expect(report.newCount).toBe(2);
    expect(report.areas.reduce((s, a) => s + a.openCount, 0)).toBe(report.totalOpen);
    expect(report.areas.reduce((s, a) => s + a.newCount, 0)).toBe(report.newCount);
    expect(report.areas.reduce((s, a) => s + a.checkCount, 0)).toBe(report.checks.length);
    const byCode = Object.fromEntries(report.areas.map((a) => [a.code, a]));
    expect(byCode.KCS).toMatchObject({ status: 'RED', openCount: 2, newCount: 1, checkCount: 2 });
    expect(byCode.MUA_HANG).toMatchObject({ status: 'YELLOW', openCount: 1, newCount: 1 });
    expect(byCode.NGUOI_MAY).toMatchObject({ status: 'GREEN', checkCount: 1 });
    expect(byCode.GO_SOFA).toMatchObject({ status: 'GRAY', reason: 'NO_CHECK' });
  });

  it('AC8: lastCount chạm trần thì openCount vẫn theo số dòng đang hiện, không theo lastCount', async () => {
    prisma.dataHealthRun.findFirst
      .mockResolvedValueOnce(lastRun('CRON', { K1: 0, K2: 0, M1: 500, N1: 0 }))
      .mockResolvedValueOnce(null);
    prisma.dataHealthFinding.findMany.mockResolvedValue([
      finding(1n, 'M1', OLD),
      finding(2n, 'M1', OLD),
    ]);

    const report = await service.getReport(NOW_FRESH);

    expect(report.areas.find((a) => a.code === 'MUA_HANG')?.openCount).toBe(2);
  });

  it('chưa có lần chạy nào -> lastRunStale false; các bước có phép kiểm xám NOT_RUN', async () => {
    const report = await service.getReport(NOW_STALE);

    expect(report.lastRun).toBeNull();
    expect(report.lastRunStale).toBe(false);
    const byCode = Object.fromEntries(report.areas.map((a) => [a.code, a]));
    expect(byCode.KCS).toMatchObject({ status: 'GRAY', reason: 'NOT_RUN', notRunCount: 2 });
  });

  it('AC9: lần chạy 00:05 VN, now 23:59 VN -> lastRunStale false, bước sạch xanh', async () => {
    prisma.dataHealthRun.findFirst
      .mockResolvedValueOnce(lastRun('CRON', { K1: 0, K2: 0, M1: 0, N1: 0 }))
      .mockResolvedValueOnce(null);

    const report = await service.getReport(NOW_FRESH);

    expect(report.lastRunStale).toBe(false);
    expect(report.areas.find((a) => a.code === 'KCS')?.status).toBe('GREEN');
  });

  it('AC9: now 00:00 VN hôm sau -> lastRunStale true, bước sạch xám STALE; bước có dòng HIGH vẫn đỏ', async () => {
    prisma.dataHealthRun.findFirst
      .mockResolvedValueOnce(lastRun('CRON', { K1: 0, K2: 0, M1: 0, N1: 0 }))
      .mockResolvedValueOnce(null);
    const clean = await service.getReport(NOW_STALE);
    expect(clean.lastRunStale).toBe(true);
    expect(clean.areas.find((a) => a.code === 'MUA_HANG')).toMatchObject({
      status: 'GRAY',
      reason: 'STALE',
    });

    prisma.dataHealthRun.findFirst
      .mockResolvedValueOnce(lastRun('CRON', { K1: 1, K2: 0, M1: 0, N1: 0 }))
      .mockResolvedValueOnce(null);
    prisma.dataHealthFinding.findMany.mockResolvedValue([finding(1n, 'K1', OLD)]);
    const red = await service.getReport(NOW_STALE);
    expect(red.areas.find((a) => a.code === 'KCS')?.status).toBe('RED');
  });

  it('AC9: lần MANUAL tính như CRON', async () => {
    prisma.dataHealthRun.findFirst
      .mockResolvedValueOnce(lastRun('MANUAL', { K1: 0, K2: 0, M1: 0, N1: 0 }))
      .mockResolvedValueOnce(null);
    expect((await service.getReport(NOW_FRESH)).lastRunStale).toBe(false);

    prisma.dataHealthRun.findFirst
      .mockResolvedValueOnce(lastRun('MANUAL', { K1: 0, K2: 0, M1: 0, N1: 0 }))
      .mockResolvedValueOnce(null);
    expect((await service.getReport(NOW_STALE)).lastRunStale).toBe(true);
  });
});
