import { ConfigService } from '@nestjs/config';
import { RealtimeService } from '../../realtime/realtime.service';
import { AppConfig } from '../../config/configuration';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { CuttingProposalsService } from '../cutting-proposals/cutting-proposals.service';
import { SolverClientService } from '../cutting-proposals/solver-client.service';
import { NotificationsService } from '../notifications/notifications.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { DATA_HEALTH_CHECKS, DataHealthCheck, DataHealthLoader } from './data-health.checks';
import { DataHealthService } from './data-health.service';

/**
 * Góp ý review IT phía B (22/12/2026): G1-b (chữ + SQL phép kiểm phiếu chuyển kho), G2 (tính cắt treo trừ lượt còn
 * trong hàng đợi), G5 (chữ mô tả). G3 / G4 nằm ở data-health.trend.spec.ts (đi qua getReport).
 */
const byCode = (code: string): DataHealthCheck => {
  const c = DATA_HEALTH_CHECKS.find((x) => x.code === code);
  if (!c) throw new Error(`thiếu phép kiểm ${code}`);
  return c;
};
const sqlOf = (c: DataHealthCheck): string => {
  if ('sql' in c && c.sql) return c.sql.sql;
  throw new Error(`${c.code} chạy bằng hàm, không có SQL`);
};

describe('G1-b - STALE_PENDING_TRANSFER gồm phiếu chuyển hàng của SKU huỷ', () => {
  const check = byCode('STALE_PENDING_TRANSFER');
  const sql = sqlOf(check);

  it('G1-b: giữ mã / mức / bước; SQL đọc cancelled_goods_transfers ở trạng thái PENDING quá 2 ngày', () => {
    expect(check).toMatchObject({ area: 'PHIEU_KHO', severity: 'MEDIUM' });
    expect(sql).toContain('cancelled_goods_transfers');
    expect(sql).toContain('warehouse_transfers'); // nhánh cũ còn nguyên
    expect(sql).toMatch(/"receiveStatus"::text\s*=\s*'PENDING'/);
    expect((sql.match(/interval '2 days'/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it('G1-b: UNION ALL hai nhánh, ORDER BY + LIMIT đặt SAU union (trần 500 tính trên tổng), chỉ 1 LIMIT', () => {
    expect(sql).toMatch(/UNION ALL/i);
    expect((sql.match(/\bLIMIT\b/gi) ?? []).length).toBe(1);
    expect(sql.lastIndexOf('LIMIT')).toBeGreaterThan(sql.lastIndexOf('UNION ALL'));
    expect(sql.lastIndexOf('ORDER BY')).toBeGreaterThan(sql.lastIndexOf('UNION ALL'));
    expect(sql.lastIndexOf('LIMIT')).toBeGreaterThan(sql.lastIndexOf('ORDER BY'));
  });

  it('G1-b: entity_key nhánh cũ transfer:<id>, nhánh mới cgt:<id>; kho nhận tra tên theo MÃ kho', () => {
    expect(sql).toContain("'transfer:'");
    expect(sql).toContain("'cgt:'");
    expect(sql).toMatch(/LEFT JOIN warehouses \w+ ON \w+\.code\s*=/i);
  });

  it('G1-b: đủ 3 giá trị cột Loại phiếu', () => {
    expect(sql).toContain('Chuyển kho');
    expect(sql).toContain('Hàng đã đóng gói (SKU huỷ)');
    expect(sql).toContain('Khung đã đan (SKU huỷ)');
  });

  it('G1-b: cột hiển thị có loai ("Loại phiếu") cùng phieu / kho_gui / kho_nhan / ngay_lap / so_ngay', () => {
    expect(check.columns).toContainEqual({ key: 'loai', label: 'Loại phiếu' });
    expect(check.columns.map((c) => c.key)).toEqual(
      expect.arrayContaining(['phieu', 'loai', 'kho_gui', 'kho_nhan', 'ngay_lap', 'so_ngay']),
    );
  });

  it('G1-b: giờ VN đổi qua UTC trước (không đổi thẳng cột giờ không múi giờ - sổ lỗi 21/12)', () => {
    expect(sql).not.toMatch(/"createdAt"\s+AT TIME ZONE 'Asia\/Ho_Chi_Minh'/);
    expect(sql).toMatch(/\("createdAt"|\(\w+\."createdAt"/);
    expect(sql).toMatch(/AT TIME ZONE 'UTC'\) AT TIME ZONE 'Asia\/Ho_Chi_Minh'/);
  });

  it('G1-b: mô tả nêu phiếu của SKU huỷ + khung đã đan; cách xử lý nêu đúng tên màn', () => {
    expect(check.description).toContain('SKU đã huỷ');
    expect(check.description).toContain('khung đã đan');
    expect(check.hint).toContain('Phân phối nội bộ');
    expect(check.hint).toContain('Hàng của SKU đã huỷ');
    expect(check.hint).toContain('Huỷ phiếu');
    expect(check.hint).toContain('Theo dõi nhập đan');
  });
});

describe('G5 - chữ mô tả CANCELLED_PI_UNBOUGHT_PURCHASE', () => {
  it('G5: mô tả nêu dòng đã ký với nhà cung cấp và dòng mua gộp tồn chung không tính', () => {
    expect(byCode('CANCELLED_PI_UNBOUGHT_PURCHASE').description).toContain(
      'Dòng đã ký với nhà cung cấp chỉ tính khi số cần mua còn lớn hơn số đã nhận (hàng về vào tồn chung, dễ dư). Không tính dòng mua gộp tồn chung (hệ thống tự hạ sau).',
    );
  });
});

describe('G2 - CUTTING_CALCULATING_STUCK trừ lượt còn trong hàng đợi', () => {
  const check = byCode('CUTTING_CALCULATING_STUCK');
  const NOW = new Date('2026-12-22T03:00:00.000Z');
  const minutesAgo = (m: number): Date => new Date(NOW.getTime() - m * 60_000);

  type Row = { id: bigint; status: string; requestedAt: Date };
  type Where = Record<string, unknown>;

  /** where của Prisma: lạ thì NÉM LỖI (không bỏ qua im lặng). Hiểu status, requestedAt lt/lte, id in/notIn/not, NOT. */
  const matches = (row: Row, where: Where | undefined): boolean => {
    if (!where) return true;
    return Object.entries(where).every(([key, cond]) => {
      if (key === 'AND') return (cond as Where[]).every((w) => matches(row, w));
      if (key === 'OR') return (cond as Where[]).some((w) => matches(row, w));
      if (key === 'NOT') {
        const list = Array.isArray(cond) ? (cond as Where[]) : [cond as Where];
        return !list.some((w) => matches(row, w));
      }
      if (key !== 'status' && key !== 'requestedAt' && key !== 'id') {
        // Điều kiện liên quan (lệnh, người bấm...) không ảnh hưởng ca này.
        if (typeof cond === 'object' || cond === undefined) return true;
        throw new Error(`Bản giả không hiểu where.${key}`);
      }
      const value = row[key];
      if (typeof cond !== 'object' || cond === null) return String(value) === String(cond);
      return Object.entries(cond as Record<string, unknown>).every(([op, arg]) => {
        if (key === 'id') {
          const ids = (Array.isArray(arg) ? (arg as unknown[]) : [arg]).map(String);
          if (op === 'in') return ids.includes(String(value));
          if (op === 'notIn') return !ids.includes(String(value));
          if (op === 'not') return !ids.includes(String(value));
          throw new Error(`Bản giả không hiểu where.id.${op}`);
        }
        if (op === 'lt') return (value as Date).getTime() < (arg as Date).getTime();
        if (op === 'lte') return (value as Date).getTime() <= (arg as Date).getTime();
        if (op === 'equals') return String(value) === String(arg);
        throw new Error(`Bản giả không hiểu where.${key}.${op}`);
      });
    });
  };

  const load = (db: unknown, now: Date, ctx: unknown) =>
    (
      (check as unknown as { load?: (...a: unknown[]) => Promise<Record<string, unknown>[]> })
        .load ??
      (() => {
        throw new Error(
          'CUTTING_CALCULATING_STUCK chưa chạy bằng hàm load nhận (db, now, ctx) nên không trừ được hàng đợi',
        );
      })
    )(db, now, ctx);

  const dbWith = (table: Row[]) => ({
    cuttingProposal: {
      findMany: jest.fn((args?: { where?: Where }) =>
        Promise.resolve(table.filter((r) => matches(r, args?.where))),
      ),
    },
    $queryRaw: jest
      .fn()
      .mockRejectedValue(new Error('Bản giả: loader phải đọc qua cuttingProposal')),
  });
  const keys = (rows: Record<string, unknown>[]): unknown[] => rows.map((r) => r.entity_key);

  const table: Row[] = [
    { id: 11n, status: 'CALCULATING', requestedAt: minutesAgo(45) }, // quá 30 phút
    { id: 12n, status: 'CALCULATING', requestedAt: minutesAgo(90) }, // quá 30 phút
    { id: 13n, status: 'CALCULATING', requestedAt: minutesAgo(10) }, // chưa quá
    { id: 14n, status: 'FAILED', requestedAt: minutesAgo(90) }, // không còn tính
  ];

  it('G2: chạy bằng hàm load (nhận ctx), giữ mã / mức / bước', () => {
    expect(check).toMatchObject({ area: 'CAT_SAT', severity: 'MEDIUM' });
    expect('load' in check && typeof check.load === 'function').toBe(true);
  });

  it('G2: lượt CALCULATING quá 30 phút, id KHÔNG nằm trong activeSolveIds -> có dòng cp:<id>', async () => {
    const rows = await load(dbWith(table), NOW, { activeSolveIds: [] });
    expect(keys(rows).sort()).toEqual(['cp:11', 'cp:12']);
  });

  it('G2: id nằm trong activeSolveIds (đang chờ / đang chạy) -> không có dòng, dù chờ lâu; lượt khác vẫn ra', async () => {
    const rows = await load(dbWith(table), NOW, { activeSolveIds: ['12'] });
    expect(keys(rows)).toEqual(['cp:11']);
    const none = await load(dbWith(table), NOW, { activeSolveIds: ['11', '12'] });
    expect(none).toEqual([]);
  });

  it('G2: id lạ trong activeSolveIds không làm mất dòng khác; mốc 30 phút giữ nguyên (29 phút không ra)', async () => {
    const rows = await load(
      dbWith([...table, { id: 15n, status: 'CALCULATING', requestedAt: minutesAgo(29) }]),
      NOW,
      { activeSolveIds: ['999'] },
    );
    expect(keys(rows).sort()).toEqual(['cp:11', 'cp:12']);
  });

  it('G2: mô tả có câu về hàng đợi của máy chủ', () => {
    expect(check.description).toContain(
      'Lượt còn chờ hoặc đang tính trong hàng đợi của máy chủ không tính là treo, dù chờ lâu.',
    );
  });
});

describe('G2 - DataHealthService đưa ctx.activeSolveIds cho loader', () => {
  const RUN_AT = new Date('2026-12-22T03:00:00.000Z');
  type Ctor = new (...a: unknown[]) => DataHealthService;
  type Load = (db: unknown, now: Date, ctx: unknown) => Promise<Record<string, unknown>[]>;

  const build = (moduleRef: unknown) => {
    const prisma = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(),
      dataHealthRun: {
        create: jest.fn().mockResolvedValue({ id: 1n, startedAt: RUN_AT }),
        update: jest.fn().mockResolvedValue({}),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      dataHealthFinding: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      notification: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    prisma.$transaction.mockImplementation((fn: (tx: unknown) => Promise<unknown>) =>
      fn({ ...prisma, $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]) }),
    );
    const notifications = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue(undefined),
    };
    const service = new (DataHealthService as unknown as Ctor)(prisma, notifications, moduleRef);
    const loader = jest.fn<ReturnType<Load>, Parameters<Load>>().mockResolvedValue([]);
    service.checks = [
      {
        code: 'L',
        area: 'CAT_SAT',
        title: 'Phép L',
        severity: 'MEDIUM',
        description: 'mô tả',
        hint: 'gợi ý',
        columns: [{ key: 'vat_tu', label: 'Vật tư' }],
        load: loader as unknown as DataHealthLoader,
      },
    ];
    return { service, loader };
  };

  it('G2: lấy CuttingProposalsService qua ModuleRef (strict:false) và đưa id đang chờ + đang chạy vào ctx', async () => {
    const get = jest.fn().mockReturnValue({ getActiveSolveIds: () => ['7', '9'] });
    const { service, loader } = build({ get });

    await service.run('CRON');

    expect(get).toHaveBeenCalledWith(CuttingProposalsService, { strict: false });
    expect(loader).toHaveBeenCalledTimes(1);
    expect(loader.mock.calls[0][2]).toEqual({ activeSolveIds: ['7', '9'] });
  });

  it('G2: không lấy được CuttingProposalsService (ModuleRef ném lỗi) -> ctx rỗng, lần kiểm vẫn chạy như cũ', async () => {
    const get = jest.fn().mockImplementation(() => {
      throw new Error('không tìm thấy provider');
    });
    const { service, loader } = build({ get });

    await service.run('CRON');

    expect(loader).toHaveBeenCalledTimes(1);
    expect(loader.mock.calls[0][2]).toEqual({ activeSolveIds: [] });
  });
});

describe('G2 - CuttingProposalsService.getActiveSolveIds', () => {
  const make = () =>
    new CuttingProposalsService(
      {} as unknown as PrismaServiceType,
      {} as unknown as SolverClientService,
      { get: jest.fn() } as unknown as ConfigService<AppConfig, true>,
      {} as unknown as StockReservationsService,
      {} as unknown as NotificationsService,
      {} as unknown as RealtimeService,
    );
  type Priv = {
    queuedSolveIds: Set<string>;
    runningSolves: Map<string, AbortController>;
    getActiveSolveIds: () => string[];
  };

  it('G2: trả đủ id đang chờ + đang chạy, không trùng', () => {
    const priv = make() as unknown as Priv;
    priv.queuedSolveIds.add('2');
    priv.queuedSolveIds.add('3');
    priv.runningSolves.set('1', new AbortController());

    expect([...priv.getActiveSolveIds()].sort()).toEqual(['1', '2', '3']);
  });

  it('G2: hàng đợi trống -> mảng rỗng; lượt xong (bị xoá khỏi hàng đợi) thì không còn trong kết quả', () => {
    const priv = make() as unknown as Priv;
    expect(priv.getActiveSolveIds()).toEqual([]);

    priv.queuedSolveIds.add('5');
    priv.runningSolves.set('6', new AbortController());
    priv.queuedSolveIds.delete('5');
    priv.runningSolves.delete('6');
    expect(priv.getActiveSolveIds()).toEqual([]);
  });
});
