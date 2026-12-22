import { Prisma } from '../../generated/prisma/client';
import { DataHealthCheck } from './data-health.checks';
import { DataHealthService } from './data-health.service';
import { computeAreaTrends, dataHealthTrendDays } from './data-health.trend';

/** Giờ VN (UTC+7) -> Date, không phụ thuộc múi giờ máy chạy test. */
const vn = (day: string, hhmm = '00:00'): Date => new Date(`${day}T${hhmm}:00.000+07:00`);

// 08:32 giờ VN 22/12/2026.
const NOW = vn('2026-12-22', '08:32');

describe('dataHealthTrendDays (B2, B3 - biên giờ VN)', () => {
  it('B2: 7 ngày VN liên tiếp kết thúc hôm nay; 6 mốc đầu là 00:00 VN của 6 ngày sau, mốc cuối = now', () => {
    const { days, ends } = dataHealthTrendDays(NOW);

    expect(days).toEqual([
      '2026-12-16',
      '2026-12-17',
      '2026-12-18',
      '2026-12-19',
      '2026-12-20',
      '2026-12-21',
      '2026-12-22',
    ]);
    expect(ends.map((d) => d.toISOString())).toEqual([
      '2026-12-16T17:00:00.000Z', // cuối ngày 16/12 VN
      '2026-12-17T17:00:00.000Z',
      '2026-12-18T17:00:00.000Z',
      '2026-12-19T17:00:00.000Z',
      '2026-12-20T17:00:00.000Z',
      '2026-12-21T17:00:00.000Z', // cuối ngày 21/12 VN
      NOW.toISOString(),
    ]);
  });

  it('B3: now 00:00 VN đúng và 23:59 VN: hôm nay tính theo ngày VN, không theo ngày UTC', () => {
    const early = dataHealthTrendDays(vn('2026-12-22', '00:00'));
    expect(early.days[6]).toBe('2026-12-22');
    expect(early.days[0]).toBe('2026-12-16');
    expect(early.ends[6].toISOString()).toBe('2026-12-21T17:00:00.000Z');
    expect(early.ends[5].toISOString()).toBe('2026-12-21T17:00:00.000Z'); // cuối 21/12 VN trùng now
    expect(early.ends[4].toISOString()).toBe('2026-12-20T17:00:00.000Z');

    const late = dataHealthTrendDays(vn('2026-12-22', '23:59'));
    expect(late.days[6]).toBe('2026-12-22');
    expect(late.ends[5].toISOString()).toBe('2026-12-21T17:00:00.000Z');
    expect(late.ends[6].toISOString()).toBe('2026-12-22T16:59:00.000Z');
  });

  it('B2: dải ngày vắt qua tháng / năm vẫn liên tiếp', () => {
    const { days } = dataHealthTrendDays(vn('2027-01-02', '10:00'));
    expect(days).toEqual([
      '2026-12-27',
      '2026-12-28',
      '2026-12-29',
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
      '2027-01-02',
    ]);
  });
});

describe('computeAreaTrends (B2, B3)', () => {
  const { ends } = dataHealthTrendDays(NOW);
  const codeToArea: Record<string, string> = {
    K1: 'KCS',
    K2: 'KCS',
    M1: 'MUA_HANG',
    N1: 'NGUOI_MAY',
  };
  type F = { checkCode: string; firstSeenAt: Date; resolvedAt: Date | null };
  const f = (checkCode: string, firstSeenAt: Date, resolvedAt: Date | null = null): F => ({
    checkCode,
    firstSeenAt,
    resolvedAt,
  });
  const kcs = (findings: F[]): number[] => computeAreaTrends(findings, codeToArea, ends).KCS;

  it('B3: dòng mở từ trước và còn mở -> 1 ở cả 7 mốc', () => {
    expect(kcs([f('K1', vn('2026-12-01', '09:00'))])).toEqual([1, 1, 1, 1, 1, 1, 1]);
  });

  it('B3: dòng đóng giữa kỳ chỉ tính các mốc trước khi đóng', () => {
    // Đóng 10:00 ngày 19/12 -> còn mở tới cuối 18/12 (mốc 0..2), hết ở mốc cuối 19/12 (mốc 3).
    expect(kcs([f('K1', vn('2026-12-01'), vn('2026-12-19', '10:00'))])).toEqual([
      1, 1, 1, 0, 0, 0, 0,
    ]);
  });

  it('B3: dòng mở giữa kỳ chỉ tính từ mốc cuối ngày mở', () => {
    // Mở 09:00 ngày 20/12 -> chưa có ở cuối 19/12 (mốc 3), có từ cuối 20/12 (mốc 4).
    expect(kcs([f('K1', vn('2026-12-20', '09:00'))])).toEqual([0, 0, 0, 0, 1, 1, 1]);
  });

  it('B3: dòng mở lại (firstSeenAt mới, resolvedAt null) chỉ tính từ ngày mở lại', () => {
    expect(kcs([f('K1', vn('2026-12-21', '14:00'))])).toEqual([0, 0, 0, 0, 0, 1, 1]);
  });

  it('B3: biên giờ VN - firstSeenAt 23:59 VN tính vào ngày đó, 00:01 VN hôm sau tính ngày sau', () => {
    expect(kcs([f('K1', vn('2026-12-18', '23:59'))])).toEqual([0, 0, 1, 1, 1, 1, 1]);
    expect(kcs([f('K1', vn('2026-12-19', '00:01'))])).toEqual([0, 0, 0, 1, 1, 1, 1]);
  });

  it('B3: biên giờ VN - đóng lúc 23:59 VN thì mốc cuối ngày đó đã đóng, ngày trước vẫn mở', () => {
    expect(kcs([f('K1', vn('2026-12-01'), vn('2026-12-18', '23:59'))])).toEqual([
      1, 1, 0, 0, 0, 0, 0,
    ]);
  });

  it('B2: cộng gộp nhiều dòng, nhiều phép kiểm cùng bước', () => {
    const trends = computeAreaTrends(
      [
        f('K1', vn('2026-12-01')), // [1,1,1,1,1,1,1]
        f('K2', vn('2026-12-01'), vn('2026-12-19', '10:00')), // [1,1,1,0,0,0,0]
        f('K1', vn('2026-12-20', '09:00')), // [0,0,0,0,1,1,1]
        f('K2', vn('2026-12-21', '14:00')), // [0,0,0,0,0,1,1]
      ],
      codeToArea,
      ends,
    );
    expect(trends.KCS).toEqual([2, 2, 2, 1, 2, 3, 3]);
  });

  it('B2: phần tử cuối = số dòng đang mở (resolvedAt null) của riêng bước đó', () => {
    const trends = computeAreaTrends(
      [
        f('K1', vn('2026-12-01')),
        f('K1', vn('2026-12-02')),
        f('K2', vn('2026-12-03'), vn('2026-12-10')),
        f('M1', vn('2026-12-05')),
      ],
      codeToArea,
      ends,
    );
    expect(trends.KCS.at(-1)).toBe(2);
    expect(trends.MUA_HANG.at(-1)).toBe(1);
  });

  it('B2: chỉ tính mã thuộc bước - mã lạ không tính; bước có phép kiểm mà không có dòng -> 7 số 0', () => {
    const trends = computeAreaTrends(
      [f('KHONG_CO_TRONG_BANG', vn('2026-12-01')), f('M1', vn('2026-12-01'))],
      codeToArea,
      ends,
    );
    expect(trends.KCS).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(trends.NGUOI_MAY).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(trends.MUA_HANG).toEqual([1, 1, 1, 1, 1, 1, 1]);
    // Mã lạ không sinh ra bước mới.
    expect(Object.keys(trends).sort()).toEqual(['KCS', 'MUA_HANG', 'NGUOI_MAY']);
  });

  it('B2: bước không có phép kiểm không có xu hướng (rỗng hoặc vắng)', () => {
    const trends = computeAreaTrends([f('K1', vn('2026-12-01'))], codeToArea, ends);
    expect(trends.GO_SOFA ?? []).toEqual([]);
  });

  it('B3: dòng thấy lần đầu sau now không tính ở mốc nào', () => {
    expect(kcs([f('K1', new Date(NOW.getTime() + 60_000))])).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });
});

describe('DataHealthService.getReport - xu hướng và lượt kế (B2, B3, B4)', () => {
  const RUN_AT = vn('2026-12-22', '00:05');

  type Row = {
    id: bigint;
    checkCode: string;
    entityKey: string;
    detail: Record<string, string>;
    firstSeenAt: Date;
    lastSeenAt: Date;
    resolvedAt: Date | null;
  };
  type Where = Record<string, unknown>;

  /**
   * Bộ lọc where của Prisma, chỉ hiểu đúng các toán tử service dùng: lạ thì NÉM LỖI (không bỏ qua im lặng) để test không
   * xanh nhờ bản giả bỏ qua điều kiện (sổ lỗi 21/12 "lưới test lỏng").
   */
  const matches = (row: Row, where: Where | undefined): boolean => {
    if (!where) return true;
    return Object.entries(where).every(([key, cond]) => {
      if (key === 'OR') return (cond as Where[]).some((w) => matches(row, w));
      if (key === 'AND') return (cond as Where[]).every((w) => matches(row, w));
      if (key !== 'resolvedAt' && key !== 'firstSeenAt' && key !== 'checkCode') {
        throw new Error(`Bản giả không hiểu điều kiện where.${key}`);
      }
      const value = row[key];
      if (cond === null) return value === null;
      if (cond instanceof Date) return value instanceof Date && value.getTime() === cond.getTime();
      if (typeof cond !== 'object') throw new Error(`Bản giả không hiểu where.${key}`);
      return Object.entries(cond as Record<string, unknown>).every(([op, arg]) => {
        if (op === 'in') return (arg as string[]).includes(value as string);
        if (op === 'not') return arg === null ? value !== null : value !== arg;
        if (!(value instanceof Date) || !(arg instanceof Date)) {
          throw new Error(`Bản giả không hiểu where.${key}.${op}`);
        }
        const t = value.getTime();
        const a = arg.getTime();
        if (op === 'lte') return t <= a;
        if (op === 'lt') return t < a;
        if (op === 'gte') return t >= a;
        if (op === 'gt') return t > a;
        throw new Error(`Bản giả không hiểu toán tử ${key}.${op}`);
      });
    });
  };

  const check = (
    code: string,
    area: string,
    severity: 'HIGH' | 'MEDIUM' | 'LOW',
  ): DataHealthCheck =>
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

  let nextId = 1n;
  const row = (checkCode: string, firstSeenAt: Date, resolvedAt: Date | null = null): Row => ({
    id: nextId++,
    checkCode,
    entityKey: `k:${nextId}`,
    detail: { vat_tu: 'X' },
    firstSeenAt,
    lastSeenAt: RUN_AT,
    resolvedAt,
  });

  type RunRow = { startedAt: Date; finishedAt: Date | null; summary: Record<string, number> };
  const runRow = (
    startedAt: Date,
    summary: Record<string, number> = { K1: 0, K2: 0, M1: 0, N1: 0 },
    finished = true,
  ): RunRow => ({
    startedAt,
    finishedAt: finished ? new Date(startedAt.getTime() + 60_000) : null,
    summary,
  });

  let table: Row[];
  let runs: RunRow[];
  let lastRunSummary: Record<string, number>;
  let hasLastRun: boolean;
  let findMany: jest.Mock;
  let service: DataHealthService;

  beforeEach(() => {
    nextId = 1n;
    table = [];
    // Trả đúng các dòng khớp where và đúng các cột được select (không có select -> đủ cột).
    findMany = jest.fn(
      (args?: { where?: Where; select?: Record<string, boolean> }): Promise<unknown[]> => {
        const rows = table.filter((r) => matches(r, args?.where));
        if (!args?.select) return Promise.resolve(rows);
        const cols = Object.keys(args.select).filter((k) => args.select?.[k]);
        return Promise.resolve(
          rows.map((r) =>
            Object.fromEntries(cols.map((c) => [c, (r as Record<string, unknown>)[c]])),
          ),
        );
      },
    );
    // Mặc định: 6 ngày trước đều có 1 lượt kiểm xong, đủ mã -> mọi ô xu hướng có số (ca G4 ghi đè `runs`).
    runs = [16, 17, 18, 19, 20, 21].map((d) => runRow(vn(`2026-12-${d}`, '06:00')));
    lastRunSummary = { K1: 0, K2: 0, M1: 0, N1: 0 };
    hasLastRun = true;
    // findFirst: lần đọc "đã chạy xong gần nhất" (finishedAt not null) và lần đọc "lượt dở" (finishedAt null).
    const findFirst = jest.fn((args?: { where?: { finishedAt?: unknown } }) => {
      const wantsFinished = args?.where?.finishedAt !== null;
      if (!wantsFinished || !hasLastRun) return Promise.resolve(null);
      return Promise.resolve({
        id: 1n,
        trigger: 'CRON',
        startedAt: RUN_AT,
        finishedAt: RUN_AT,
        summary: lastRunSummary,
        error: null,
      });
    });
    // findMany của lượt kiểm: chỉ hiểu finishedAt not null + startedAt gte (lạ thì ném lỗi); trả đúng cột được select.
    const runFindMany = jest.fn(
      (args?: {
        where?: { finishedAt?: { not: null }; startedAt?: { gte: Date } };
        select?: Record<string, boolean>;
      }) => {
        const w = args?.where ?? {};
        for (const k of Object.keys(w)) {
          if (k !== 'finishedAt' && k !== 'startedAt') {
            throw new Error(`Bản giả không hiểu dataHealthRun.where.${k}`);
          }
        }
        const out = runs.filter((r) => {
          if (w.finishedAt && w.finishedAt.not === null && r.finishedAt === null) return false;
          if (w.startedAt && r.startedAt.getTime() < w.startedAt.gte.getTime()) return false;
          return true;
        });
        return Promise.resolve(
          out.map((r) => (args?.select ? { startedAt: r.startedAt, summary: r.summary } : r)),
        );
      },
    );
    const prisma = {
      dataHealthRun: { findFirst, findMany: runFindMany },
      dataHealthFinding: { findMany },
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

  it('B2: trend dài 7 ở bước có phép kiểm, [] ở bước không có; phần tử cuối = openCount; số đúng theo mốc', async () => {
    table = [
      row('K1', vn('2026-12-01')), // mở suốt
      row('K2', vn('2026-12-01'), vn('2026-12-19', '10:00')), // đóng giữa kỳ
      row('M1', vn('2026-12-21', '14:00')), // mở lại / mở giữa kỳ
      row('N1', vn('2026-11-01'), vn('2026-11-20')), // đã đóng từ lâu, trước cả kỳ
    ];

    const report = await service.getReport(NOW);

    const byCode = Object.fromEntries(report.areas.map((a) => [a.code, a]));
    expect(byCode.KCS.trend).toEqual([2, 2, 2, 1, 1, 1, 1]);
    expect(byCode.MUA_HANG.trend).toEqual([0, 0, 0, 0, 0, 1, 1]);
    expect(byCode.NGUOI_MAY.trend).toEqual([0, 0, 0, 0, 0, 0, 0]);
    for (const a of report.areas) {
      if (a.checkCount > 0) {
        expect(a.trend).toHaveLength(7);
        expect(a.trend.at(-1)).toBe(a.openCount);
      } else {
        expect(a.trend).toEqual([]);
      }
    }
    expect(byCode.GO_SOFA.trend).toEqual([]);
    expect(byCode.KCS.openCount).toBe(1);
  });

  it('B2: trendDays 7 ngày VN liên tiếp kết thúc hôm nay (cả khi UTC còn là hôm trước)', async () => {
    // 00:30 VN 22/12 = 17:30 UTC 21/12.
    const report = await service.getReport(vn('2026-12-22', '00:30'));

    expect(report.trendDays).toEqual([
      '2026-12-16',
      '2026-12-17',
      '2026-12-18',
      '2026-12-19',
      '2026-12-20',
      '2026-12-21',
      '2026-12-22',
    ]);
  });

  it('B2: truy vấn phát hiện cho xu hướng lọc đúng khoảng (bản giả thật sự áp where)', async () => {
    const { ends } = dataHealthTrendDays(NOW);
    const sinceBound = ends[0].getTime() - 24 * 3_600_000;
    table = [
      row('K1', vn('2026-12-01')),
      row('K1', new Date(NOW.getTime() + 60_000)), // thấy lần đầu SAU now
      row('K2', vn('2026-11-01'), new Date(sinceBound - 1)), // đóng trước khoảng
      row('K2', vn('2026-11-01'), new Date(sinceBound + 1)), // đóng sát trong khoảng
    ];

    await service.getReport(NOW);

    // Truy vấn xu hướng = truy vấn KHÔNG trả dòng mở thấy lần đầu sau now (truy vấn "đang mở" thì trả).
    const probes = {
      future: row('K1', new Date(NOW.getTime() + 1)),
      oldClosed: row('K1', vn('2026-11-01'), new Date(sinceBound - 1)),
      justInside: row('K1', vn('2026-11-01'), new Date(sinceBound + 1)),
      open: row('K1', vn('2026-12-01')),
    };
    const trendCalls = (findMany.mock.calls as unknown[][])
      .map((c) => c[0] as { where?: Where; select?: Record<string, boolean> })
      .filter((arg) => !matches(probes.future, arg.where));
    expect(trendCalls).toHaveLength(1);
    const { where, select } = trendCalls[0];
    expect(matches(probes.future, where)).toBe(false);
    expect(matches(probes.oldClosed, where)).toBe(false);
    expect(matches(probes.justInside, where)).toBe(true);
    expect(matches(probes.open, where)).toBe(true);
    // Chỉ lấy cột cần để đếm.
    expect(select).toMatchObject({ checkCode: true, firstSeenAt: true, resolvedAt: true });
  });

  it.each([
    ['08:32 VN', vn('2026-12-22', '08:32'), '2026-12-22T05:00:00.000Z'], // 12:00 VN cùng ngày
    ['12:00 VN', vn('2026-12-22', '12:00'), '2026-12-22T17:00:00.000Z'], // 00:00 VN hôm sau
    ['23:59 VN', vn('2026-12-22', '23:59'), '2026-12-22T17:00:00.000Z'], // 00:00 VN hôm sau
  ])('B4: now %s -> nextRunAt là mốc lượt kế (ISO)', async (_label, now, expected) => {
    const report = await service.getReport(now);

    expect(new Date(report.nextRunAt).toISOString()).toBe(expected);
    expect(new Date(report.nextRunAt).getTime()).toBeGreaterThan(now.getTime());
  });

  describe('G4 - xu hướng để trống (null) ngày chưa có số', () => {
    const FULL = { K1: 0, K2: 0, M1: 0, N1: 0 };
    const area = async (code: string, now: Date = NOW) => {
      const report = await service.getReport(now);
      const a = report.areas.find((x) => x.code === code);
      if (!a) throw new Error(`thiếu bước ${code}`);
      return a;
    };

    it('G4: ngày không có lượt kiểm nào -> null; ngày có lượt kiểm -> số', async () => {
      runs = [16, 18, 19, 20, 21].map((d) => runRow(vn(`2026-12-${d}`, '06:00'))); // thiếu ngày 17
      const kcs = await area('KCS');
      expect(kcs.trend).toEqual([0, null, 0, 0, 0, 0, 0]);
    });

    it('G4: lượt kiểm chưa xong (finishedAt null) không tính là có số', async () => {
      runs = [
        runRow(vn('2026-12-16', '06:00')),
        runRow(vn('2026-12-17', '06:00'), FULL, false), // dở dang
        runRow(vn('2026-12-18', '06:00')),
      ];
      const kcs = await area('KCS');
      expect(kcs.trend).toEqual([0, null, 0, null, null, null, 0]);
    });

    it('G4: lượt kiểm có nhưng summary không có mã nào của bước (phép kiểm thêm sau) -> null, bước khác vẫn có số', async () => {
      runs = [runRow(vn('2026-12-17', '06:00'), { M1: 0, N1: 0 })]; // thiếu K1, K2
      const kcs = await area('KCS');
      const mua = await area('MUA_HANG');
      expect(kcs.trend[1]).toBeNull();
      expect(mua.trend[1]).toBe(0);
    });

    it('G4: mọi mã của bước = -1 (lỗi) -> null; chỉ một phần mã lỗi mà còn mã >= 0 -> có số', async () => {
      runs = [
        runRow(vn('2026-12-17', '06:00'), { K1: -1, K2: -1, M1: 0, N1: 0 }),
        runRow(vn('2026-12-18', '06:00'), { K1: -1, K2: 0, M1: 0, N1: 0 }),
      ];
      const kcs = await area('KCS');
      expect(kcs.trend[1]).toBeNull();
      expect(kcs.trend[2]).toBe(0);
    });

    it('G4: ngày có số giữ cách đếm cũ (dòng mở tại mốc cuối ngày), ngày null không bị đếm thành 0', async () => {
      table = [row('K1', vn('2026-12-01')), row('K2', vn('2026-12-01'), vn('2026-12-19', '10:00'))];
      runs = [16, 17, 19, 20, 21].map((d) => runRow(vn(`2026-12-${d}`, '06:00'))); // thiếu ngày 18
      const kcs = await area('KCS');
      // Mốc cuối 16, 17 = 2 dòng; 18 trống; cuối 19 = 1 (K2 đã đóng); 20, 21 = 1; hôm nay = openCount.
      expect(kcs.trend).toEqual([2, 2, null, 1, 1, 1, 1]);
    });

    it('G4: biên ngày VN - lượt 23:59 VN tính ngày đó, 00:01 VN hôm sau tính ngày sau', async () => {
      runs = [runRow(vn('2026-12-17', '23:59')), runRow(vn('2026-12-19', '00:01'))];
      const kcs = await area('KCS');
      expect(kcs.trend).toEqual([null, 0, null, 0, null, null, 0]);
    });

    it('G4: lượt kiểm 00:01 VN của ngày đầu kỳ (16/12) vẫn được đọc, lượt trước đó 1 phút (15/12 23:59) thì không', async () => {
      runs = [runRow(vn('2026-12-15', '23:59')), runRow(vn('2026-12-16', '00:01'))];
      const kcs = await area('KCS');
      expect(kcs.trend[0]).toBe(0);
      expect(kcs.trend.slice(1, 6)).toEqual([null, null, null, null, null]);
    });

    it('G4: phần tử cuối = openCount khi đã có lượt kiểm xong; không có lượt kiểm xong nào -> null mọi bước có phép kiểm', async () => {
      table = [row('K1', vn('2026-12-01')), row('M1', vn('2026-12-02'))];
      const withRun = await service.getReport(NOW);
      for (const a of withRun.areas.filter((x) => x.checkCount > 0)) {
        expect(a.trend.at(-1)).toBe(a.openCount);
      }

      hasLastRun = false;
      runs = [];
      const none = await service.getReport(NOW);
      for (const a of none.areas) {
        if (a.checkCount > 0) {
          expect(a.trend).toEqual([null, null, null, null, null, null, null]);
        } else {
          expect(a.trend).toEqual([]);
        }
      }
    });

    it('G4: phần tử cuối null khi summary của lượt gần nhất không có mã của bước, hoặc mọi mã = -1', async () => {
      lastRunSummary = { M1: 2, N1: -1 }; // KCS: thiếu K1, K2; NGUOI_MAY: chỉ có N1 = -1
      const kcs = await area('KCS');
      const nguoi = await area('NGUOI_MAY');
      const mua = await area('MUA_HANG');
      expect(kcs.trend.at(-1)).toBeNull();
      expect(nguoi.trend.at(-1)).toBeNull();
      expect(mua.trend.at(-1)).toBe(mua.openCount);
    });
  });

  describe('G3 - hasMore / anyTruncated khi chạm trần ROW_LIMIT', () => {
    const FULL = { K1: 0, K2: 0, M1: 0, N1: 0 };
    const report = async (summary: Record<string, number>) => {
      lastRunSummary = summary;
      const r = await service.getReport(NOW);
      return {
        r,
        area: (code: string) => {
          const a = r.areas.find((x) => x.code === code);
          if (!a) throw new Error(`thiếu bước ${code}`);
          return a as typeof a & { hasMore: boolean };
        },
      };
    };

    it('G3: 1 phép kiểm của bước chạm trần (500) -> hasMore true cho đúng bước đó; anyTruncated true', async () => {
      const { r, area } = await report({ ...FULL, K2: 500 });
      expect(area('KCS').hasMore).toBe(true);
      expect(area('MUA_HANG').hasMore).toBe(false);
      expect(area('NGUOI_MAY').hasMore).toBe(false);
      expect((r as typeof r & { anyTruncated: boolean }).anyTruncated).toBe(true);
    });

    it('G3: 499 dòng (chưa chạm trần) hoặc lần kiểm lỗi (-1) -> hasMore false, anyTruncated false', async () => {
      const { r, area } = await report({ ...FULL, K1: 499, M1: -1 });
      expect(area('KCS').hasMore).toBe(false);
      expect(area('MUA_HANG').hasMore).toBe(false);
      expect((r as typeof r & { anyTruncated: boolean }).anyTruncated).toBe(false);
    });

    it('G3: bước không có phép kiểm -> hasMore false (không thiếu trường); chưa có lượt kiểm nào -> anyTruncated false', async () => {
      const { area } = await report({ ...FULL, K1: 500 });
      expect(area('GO_SOFA').hasMore).toBe(false);

      hasLastRun = false;
      const none = await service.getReport(NOW);
      expect((none as typeof none & { anyTruncated: boolean }).anyTruncated).toBe(false);
      for (const a of none.areas)
        expect((a as typeof a & { hasMore: boolean }).hasMore).toBe(false);
    });

    it('G3: hasMore khớp checks[].truncated của bước (cùng định nghĩa chạm trần)', async () => {
      const { r, area } = await report({ ...FULL, M1: 500, N1: 500 });
      const truncatedAreas = new Set(r.checks.filter((c) => c.truncated).map((c) => c.area));
      for (const a of r.areas) {
        expect(area(a.code).hasMore).toBe(truncatedAreas.has(a.code));
      }
    });
  });
});
