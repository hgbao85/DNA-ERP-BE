import { MfgStage, ProductionBatchStatus } from '../../generated/prisma/client';
import { loadLenhDisplayCodes } from '../../common/utils/lenh-code.util';
import { queueWorkshopIdsOfPis } from '../floor/floor-queue-workshop.util';
import { listKcsPendingItems, type KcsPendingItem } from '../floor/kcs-pending.util';
import { ROW_LIMIT } from './data-health.checks';
import { KCS_ADMIN_STALE_HOURS, loadStaleKcsRows } from './data-health.kcs';

jest.mock('../floor/kcs-pending.util', () => ({
  ...jest.requireActual<typeof import('../floor/kcs-pending.util')>('../floor/kcs-pending.util'),
  listKcsPendingItems: jest.fn(),
}));
jest.mock('../floor/floor-queue-workshop.util', () => ({
  ...jest.requireActual<typeof import('../floor/floor-queue-workshop.util')>(
    '../floor/floor-queue-workshop.util',
  ),
  queueWorkshopIdsOfPis: jest.fn(),
}));
jest.mock('../../common/utils/lenh-code.util', () => ({
  ...jest.requireActual<typeof import('../../common/utils/lenh-code.util')>(
    '../../common/utils/lenh-code.util',
  ),
  loadLenhDisplayCodes: jest.fn(),
}));

/**
 * Vòng 3 (AC-A3-9, A3-15, A3-17): đơn vị `loadStaleKcsRows(db, now)` - nguồn chung với tin nhắc KCS.
 * Lời gọi phụ thuộc đã chốt (1.11 câu 2): listKcsPendingItems 1 lần, productionBatch.findMany 1 lần (Gỗ),
 * queueWorkshopIdsOfPis mỗi tổ có PI 1 lần, workshop.findMany <= 1 lần, loadLenhDisplayCodes <= 1 lần, không ghi.
 * Trên code cũ file này không biên dịch (chưa có data-health.kcs.ts) - đỏ đúng lý do "không tìm thấy module".
 */
const listMock = jest.mocked(listKcsPendingItems);
const queueMock = jest.mocked(queueWorkshopIdsOfPis);
const lenhMock = jest.mocked(loadLenhDisplayCodes);

const NOW = new Date('2026-12-21T10:00:00.000Z');
const STALE_BEFORE = new Date(NOW.getTime() - 24 * 3_600_000);
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

type StageKey = 'PHOI' | 'HAN' | 'SON';

const item = (over: Partial<KcsPendingItem> & { piId?: bigint | null } = {}): KcsPendingItem => {
  const { piId, ...rest } = over;
  return {
    stage: 'HAN',
    kind: 'PIECE_BATCH',
    state: 'OPEN',
    productionInvoiceId: piId === undefined ? 1n : piId,
    waitingSince: hoursAgo(30),
    blockedReason: null,
    ...rest,
  };
};

type GoRow = {
  reportedAt: Date;
  productionOrder: {
    productionInvoiceItem: { productionInvoiceId: bigint | null; workshopId: bigint | null } | null;
  };
};
const goRow = (piId: bigint, workshopId: bigint | null, reportedAt: Date): GoRow => ({
  reportedAt,
  productionOrder: { productionInvoiceItem: { productionInvoiceId: piId, workshopId } },
});

describe('data-health.kcs - loadStaleKcsRows (nguồn chung với tin nhắc KCS)', () => {
  let goRows: GoRow[];
  /** Xưởng hàng đợi theo (tổ, PI) - giả `queueWorkshopIdsOfPis`. */
  let queueTable: Partial<Record<StageKey, Record<string, bigint | null>>>;
  const workshopNames: Record<string, string> = { '5': 'Xưởng 5', '6': 'Xưởng 6', '7': 'Xưởng 7' };
  let lenhCodes: Record<string, string>;
  const writeSpies = {
    create: jest.fn(),
    createMany: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    upsert: jest.fn(),
    delete: jest.fn(),
    deleteMany: jest.fn(),
  };
  let db: {
    productionBatch: { findMany: jest.Mock } & typeof writeSpies;
    workshop: { findMany: jest.Mock } & typeof writeSpies;
    $executeRaw: jest.Mock;
    $executeRawUnsafe: jest.Mock;
    $transaction: jest.Mock;
  };

  const run = () => loadStaleKcsRows(db as unknown as Parameters<typeof loadStaleKcsRows>[0], NOW);
  const byKey = async () => {
    const rows = await run();
    return new Map(rows.map((r) => [r.entity_key as string, r]));
  };

  beforeEach(() => {
    jest.clearAllMocks();
    goRows = [];
    queueTable = {};
    lenhCodes = {};
    for (const s of Object.values(writeSpies)) s.mockReset();
    db = {
      productionBatch: {
        findMany: jest.fn().mockImplementation(() => Promise.resolve(goRows)),
        ...writeSpies,
      },
      workshop: {
        findMany: jest
          .fn()
          .mockImplementation(({ where }: { where: { id: { in: bigint[] } } }) =>
            Promise.resolve(
              where.id.in.map((id) => ({ id, name: workshopNames[id.toString()] ?? `X${id}` })),
            ),
          ),
        ...writeSpies,
      },
      $executeRaw: jest.fn(),
      $executeRawUnsafe: jest.fn(),
      $transaction: jest.fn(),
    };
    listMock.mockResolvedValue([]);
    queueMock.mockImplementation((_db, stage, ids) =>
      Promise.resolve(
        new Map(
          ids.map((id): [string, bigint | null] => [
            id.toString(),
            queueTable[stage as StageKey]?.[id.toString()] ?? null,
          ]),
        ),
      ),
    );
    lenhMock.mockImplementation((_db, ids) =>
      Promise.resolve(
        new Map(
          ids.map((id): [string, string] => [id.toString(), lenhCodes[id.toString()] ?? `PI${id}`]),
        ),
      ),
    );
  });

  it('KCS_ADMIN_STALE_HOURS = 24 (tin nhắc KCS là 4 giờ, báo Admin sau 1 ngày)', () => {
    expect(KCS_ADMIN_STALE_HOURS).toBe(24);
  });

  describe('AC-A3-9 cùng nguồn với tin nhắc KCS', () => {
    it('gọi listKcsPendingItems ĐÚNG 1 lần với staleBefore = now - 24 giờ (đúng mili giây)', async () => {
      await run();
      expect(listMock).toHaveBeenCalledTimes(1);
      const [, opts] = listMock.mock.calls[0];
      expect(opts?.staleBefore?.getTime()).toBe(STALE_BEFORE.getTime());
      expect(listMock.mock.calls[0][0]).toBe(db);
    });

    it('bỏ dòng có blockedReason (lệnh dừng hẳn LENH_DUNG, dữ liệu cũ CHUA_GAN_SKU)', async () => {
      listMock.mockResolvedValue([
        item({ piId: 1n, blockedReason: 'LENH_DUNG' }),
        item({ piId: 2n, blockedReason: 'CHUA_GAN_SKU' }),
        item({ piId: 3n }),
      ]);
      const rows = await run();
      expect(rows.map((r) => r.entity_key)).toEqual(['kcs:HAN:pi:3']);
    });

    it('tổng so_dot các dòng Phôi / Hàn / Sơn = số dòng nguồn không bị chặn; so_dot từng nhóm đúng và là số', async () => {
      const src = [
        item({ stage: 'PHOI', kind: 'CUT', piId: 1n }),
        item({ stage: 'PHOI', kind: 'STEP', piId: 1n }),
        item({ stage: 'HAN', piId: 1n }),
        item({ stage: 'SON', piId: 2n }),
        item({ stage: 'SON', piId: 2n }),
        item({ stage: 'SON', piId: 2n, state: 'AWAITING_QC' }),
        item({ stage: 'SON', piId: 2n, blockedReason: 'LENH_DUNG' }),
      ];
      listMock.mockResolvedValue(src);
      const rows = await run();
      const unblocked = src.filter((i) => !i.blockedReason).length;
      const total = rows.reduce((n, r) => n + (r.so_dot as number), 0);
      expect(total).toBe(unblocked);
      const m = new Map(rows.map((r) => [r.entity_key as string, r.so_dot]));
      expect(m.get('kcs:PHOI:pi:1')).toBe(2);
      expect(m.get('kcs:HAN:pi:1')).toBe(1);
      expect(m.get('kcs:SON:pi:2')).toBe(3);
      for (const r of rows) expect(typeof r.so_dot).toBe('number');
    });
  });

  describe('khoá, cột, nhãn', () => {
    it('mỗi dòng có đúng các cột entity_key, to_sx, xuong, lenh, so_dot, cho_tu (cùng tên khai ở columns)', async () => {
      listMock.mockResolvedValue([item({ piId: 1n })]);
      const [row] = await run();
      expect(Object.keys(row).sort()).toEqual(
        ['entity_key', 'to_sx', 'xuong', 'lenh', 'so_dot', 'cho_tu'].sort(),
      );
    });

    it('khoá kcs:<TỔ>:pi:<id>; Tổ Phôi / Hàn / Sơn; chân nhôm, chốt, pat, cắt đều là tổ Phôi', async () => {
      listMock.mockResolvedValue([
        item({ stage: 'PHOI', kind: 'CUT', piId: 1n }),
        item({ stage: 'PHOI', kind: 'PIECE_STEP', piId: 2n }),
        item({ stage: 'PHOI', kind: 'MATERIAL_YIELD', piId: 3n }),
        item({ stage: 'HAN', piId: 4n }),
        item({ stage: 'SON', piId: 5n }),
      ]);
      const m = await byKey();
      expect(m.get('kcs:PHOI:pi:1')?.to_sx).toBe('Phôi');
      expect(m.get('kcs:PHOI:pi:2')?.to_sx).toBe('Phôi');
      expect(m.get('kcs:PHOI:pi:3')?.to_sx).toBe('Phôi');
      expect(m.get('kcs:HAN:pi:4')?.to_sx).toBe('Hàn');
      expect(m.get('kcs:SON:pi:5')?.to_sx).toBe('Sơn');
    });

    it('một PI nhiều tổ -> mỗi tổ 1 dòng riêng (A3-16 phía đơn vị)', async () => {
      listMock.mockResolvedValue([
        item({ stage: 'HAN', piId: 1n }),
        item({ stage: 'SON', piId: 1n }),
        item({ stage: 'PHOI', kind: 'CUT', piId: 1n }),
      ]);
      const rows = await run();
      expect(rows.map((r) => r.entity_key).sort()).toEqual([
        'kcs:HAN:pi:1',
        'kcs:PHOI:pi:1',
        'kcs:SON:pi:1',
      ]);
    });

    it('Lệnh = mã lệnh hiển thị từ loadLenhDisplayCodes (đúng 1 lần, mọi PI một lượt)', async () => {
      lenhCodes = { '1': 'AA-1 + AA-2', '2': 'BB-7' };
      listMock.mockResolvedValue([
        item({ stage: 'HAN', piId: 1n }),
        item({ stage: 'SON', piId: 1n }),
        item({ stage: 'HAN', piId: 2n }),
      ]);
      const m = await byKey();
      expect(m.get('kcs:HAN:pi:1')?.lenh).toBe('AA-1 + AA-2');
      expect(m.get('kcs:SON:pi:1')?.lenh).toBe('AA-1 + AA-2');
      expect(m.get('kcs:HAN:pi:2')?.lenh).toBe('BB-7');
      expect(lenhMock).toHaveBeenCalledTimes(1);
      const ids = (lenhMock.mock.calls[0][1] as bigint[]).map(String).sort();
      expect([...new Set(ids)]).toEqual(['1', '2']);
    });

    it('Xưởng = TÊN xưởng hàng đợi (queueWorkshopIdsOfPis); không suy ra được xưởng thì "-"', async () => {
      queueTable = { HAN: { '1': 5n, '2': null }, SON: { '1': 6n } };
      listMock.mockResolvedValue([
        item({ stage: 'HAN', piId: 1n }),
        item({ stage: 'HAN', piId: 2n }),
        item({ stage: 'SON', piId: 1n }),
      ]);
      const m = await byKey();
      expect(m.get('kcs:HAN:pi:1')?.xuong).toBe('Xưởng 5');
      expect(m.get('kcs:HAN:pi:2')?.xuong).toBe('-');
      // Sơn theo nơi sơn của queueWorkshopIdsOfPis (tổ Sơn có thể khác xưởng Hàn của cùng PI).
      expect(m.get('kcs:SON:pi:1')?.xuong).toBe('Xưởng 6');
    });

    it('queueWorkshopIdsOfPis: mỗi tổ có dòng gắn PI gọi 1 lần với đúng tổ + đúng các PI; tổ không có PI thì không gọi', async () => {
      listMock.mockResolvedValue([
        item({ stage: 'HAN', piId: 1n }),
        item({ stage: 'HAN', piId: 2n }),
        item({ stage: 'SON', piId: 3n }),
      ]);
      await run();
      const calls = queueMock.mock.calls.map(([, stage, ids]) => [stage, ids.map(String).sort()]);
      expect(calls).toHaveLength(2);
      expect(calls).toContainEqual([MfgStage.HAN, ['1', '2']]);
      expect(calls).toContainEqual([MfgStage.SON, ['3']]);
      expect(queueMock.mock.calls.some(([, stage]) => stage === MfgStage.PHOI)).toBe(false);
    });

    it('tên xưởng đọc qua workshop.findMany ĐÚNG dạng (id in, chỉ id + name), tối đa 1 lần', async () => {
      queueTable = { HAN: { '1': 5n, '2': 6n } };
      listMock.mockResolvedValue([item({ piId: 1n }), item({ piId: 2n })]);
      await run();
      expect(db.workshop.findMany).toHaveBeenCalledTimes(1);
      const arg = (db.workshop.findMany.mock.calls as unknown[][])[0][0] as {
        where: { id: { in: bigint[] } };
        select: unknown;
      };
      expect(arg.where.id.in.map(String).sort()).toEqual(['5', '6']);
      expect(arg.select).toEqual({ id: true, name: true });
    });

    it('không có xưởng nào để tra tên thì KHÔNG gọi workshop.findMany; không có PI thì KHÔNG gọi loadLenhDisplayCodes', async () => {
      listMock.mockResolvedValue([item({ piId: null, kind: 'MATERIAL_YIELD', stage: 'PHOI' })]);
      await run();
      expect(db.workshop.findMany).not.toHaveBeenCalled();
      expect(lenhMock).not.toHaveBeenCalled();
      expect(queueMock).not.toHaveBeenCalled();
    });

    it('không có đợt nào -> không dòng nào, vẫn chỉ đọc nguồn', async () => {
      expect(await run()).toEqual([]);
      expect(listMock).toHaveBeenCalledTimes(1);
      expect(db.workshop.findMany).not.toHaveBeenCalled();
      expect(lenhMock).not.toHaveBeenCalled();
    });
  });

  describe('đợt tồn chung / PI trống (1.11 câu 2, câu 12)', () => {
    it('chân nhôm / chốt tồn chung (PI null, MATERIAL_YIELD): kcs:PHOI:pool:<xưởng>, Lệnh "Tồn chung", Xưởng = tên xưởng của kho', async () => {
      listMock.mockResolvedValue([
        item({ stage: 'PHOI', kind: 'MATERIAL_YIELD', piId: null, directWorkshopId: 7n }),
        item({
          stage: 'PHOI',
          kind: 'MATERIAL_YIELD',
          piId: null,
          directWorkshopId: 7n,
          state: 'AWAITING_QC',
        }),
      ]);
      const rows = await run();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual(
        expect.objectContaining({
          entity_key: 'kcs:PHOI:pool:7',
          to_sx: 'Phôi',
          lenh: 'Tồn chung',
          xuong: 'Xưởng 7',
          so_dot: 2,
        }),
      );
    });

    it('tồn chung của kho không gắn xưởng: kcs:PHOI:pool:none, Xưởng "-"', async () => {
      listMock.mockResolvedValue([
        item({ stage: 'PHOI', kind: 'MATERIAL_YIELD', piId: null, directWorkshopId: null }),
      ]);
      const [row] = await run();
      expect(row).toEqual(
        expect.objectContaining({
          entity_key: 'kcs:PHOI:pool:none',
          lenh: 'Tồn chung',
          xuong: '-',
        }),
      );
    });

    it('PI trống nhưng KHÔNG phải chân nhôm / chốt: kcs:<TỔ>:pi:none, Lệnh "-", Xưởng "-" (không nhận nhầm là Tồn chung)', async () => {
      listMock.mockResolvedValue([item({ stage: 'HAN', kind: 'PIECE_BATCH', piId: null })]);
      const [row] = await run();
      expect(row).toEqual(
        expect.objectContaining({ entity_key: 'kcs:HAN:pi:none', lenh: '-', xuong: '-' }),
      );
    });
  });

  describe('lô tổ Gỗ chờ KCS (AC-A3-8)', () => {
    it('đọc productionBatch.findMany ĐÚNG 1 lần: stage GO, AWAITING_QC, reportedAt < now - 24 giờ, KHÔNG lọc theo trạng thái SKU / lệnh', async () => {
      await run();
      expect(db.productionBatch.findMany).toHaveBeenCalledTimes(1);
      const arg = (db.productionBatch.findMany.mock.calls as unknown[][])[0][0] as {
        where: unknown;
        select: unknown;
      };
      // Khoá nguyên `where`: thêm điều kiện lệnh đang chạy / SKU tạm dừng = lô Gỗ của lệnh dừng bị bỏ sót (1.11 câu 5).
      expect(arg.where).toEqual({
        stage: MfgStage.GO,
        status: ProductionBatchStatus.AWAITING_QC,
        reportedAt: { lt: STALE_BEFORE },
      });
      expect(arg.select).toEqual({
        reportedAt: true,
        productionOrder: {
          select: {
            productionInvoiceItem: { select: { productionInvoiceId: true, workshopId: true } },
          },
        },
      });
    });

    it('gom lô Gỗ theo lệnh: kcs:GO:pi:<id>, Tổ "Gỗ", Xưởng = xưởng của SKU, so_dot = số lô, Chờ từ = lô sớm nhất', async () => {
      lenhCodes = { '9': 'GO-9' };
      goRows = [
        goRow(9n, 5n, new Date('2026-12-20T03:15:00.000Z')),
        goRow(9n, 5n, new Date('2026-12-19T17:30:00.000Z')),
      ];
      const rows = await run();
      expect(rows).toEqual([
        {
          entity_key: 'kcs:GO:pi:9',
          to_sx: 'Gỗ',
          xuong: 'Xưởng 5',
          lenh: 'GO-9',
          so_dot: 2,
          // 19/12 17:30 UTC = 20/12 00:30 giờ VN (qua nửa đêm: bắt lỗi quên đổi múi giờ)
          cho_tu: '20/12/2026 00:30',
        },
      ]);
      expect(lenhMock).toHaveBeenCalledTimes(1);
    });

    it('SKU của lô Gỗ chưa có xưởng -> Xưởng "-"', async () => {
      goRows = [goRow(9n, null, hoursAgo(30))];
      const [row] = await run();
      expect(row.xuong).toBe('-');
    });

    it('Gỗ cùng các tổ khác chỉ đọc tên xưởng 1 lần và mã lệnh 1 lần', async () => {
      queueTable = { HAN: { '1': 5n } };
      listMock.mockResolvedValue([item({ piId: 1n })]);
      goRows = [goRow(9n, 6n, hoursAgo(30))];
      const m = await byKey();
      expect(m.get('kcs:HAN:pi:1')?.xuong).toBe('Xưởng 5');
      expect(m.get('kcs:GO:pi:9')?.xuong).toBe('Xưởng 6');
      expect(db.workshop.findMany).toHaveBeenCalledTimes(1);
      expect(lenhMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('Chờ từ (AC-A3-10) - giờ VN, dạng DD/MM/YYYY HH:mm', () => {
    it('mốc SỚM NHẤT của nhóm; đổi sang giờ VN (UTC+7), có đệm số 0', async () => {
      listMock.mockResolvedValue([
        item({ piId: 1n, waitingSince: new Date('2026-12-20T09:05:00.000Z') }),
        item({ piId: 1n, waitingSince: new Date('2026-12-19T22:07:00.000Z') }),
        item({ piId: 1n, waitingSince: new Date('2026-12-20T01:00:00.000Z') }),
      ]);
      const [row] = await run();
      // 19/12 22:07 UTC = 20/12 05:07 giờ VN
      expect(row.cho_tu).toBe('20/12/2026 05:07');
      expect(row.cho_tu).toMatch(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/);
      expect(row.so_dot).toBe(3);
    });

    // process.env.TZ trong jest chỉ là bản sao (không đổi múi giờ thật của tiến trình), nên giả múi giờ máy bằng cách
    // ép các hàm giờ CỤC BỘ của Date trả giờ lệch so với UTC. Hàm đúng chỉ dùng getUTC* nên không bị ảnh hưởng.
    describe.each([
      ['UTC (CI)', 0],
      ['UTC+7 (PC đặt giờ VN)', 7],
      ['UTC-8 (lệch xa)', -8],
    ])('múi giờ máy chạy = %s', (_label, offsetHours) => {
      const spies: jest.SpyInstance[] = [];
      beforeEach(() => {
        const shifted = (d: Date) => new Date(d.getTime() + offsetHours * 3_600_000);
        const proto = Date.prototype;
        spies.push(
          jest.spyOn(proto, 'getFullYear').mockImplementation(function (this: Date) {
            return shifted(this).getUTCFullYear();
          }),
          jest.spyOn(proto, 'getMonth').mockImplementation(function (this: Date) {
            return shifted(this).getUTCMonth();
          }),
          jest.spyOn(proto, 'getDate').mockImplementation(function (this: Date) {
            return shifted(this).getUTCDate();
          }),
          jest.spyOn(proto, 'getHours').mockImplementation(function (this: Date) {
            return shifted(this).getUTCHours();
          }),
          jest.spyOn(proto, 'getMinutes').mockImplementation(function (this: Date) {
            return shifted(this).getUTCMinutes();
          }),
        );
      });
      afterEach(() => {
        for (const sp of spies.splice(0)) sp.mockRestore();
      });

      it('cùng một mốc ra cùng chuỗi giờ VN, không phụ thuộc múi giờ máy', async () => {
        listMock.mockResolvedValue([
          item({ piId: 1n, waitingSince: new Date('2026-12-19T22:07:00.000Z') }),
        ]);
        const [row] = await run();
        expect(row.cho_tu).toBe('20/12/2026 05:07');
      });
    });

    it('qua nửa đêm giờ VN: 17:30 UTC ngày 31/12 là 00:30 ngày 01/01 năm sau', async () => {
      listMock.mockResolvedValue([
        item({ piId: 1n, waitingSince: new Date('2026-12-31T17:30:00.000Z') }),
      ]);
      const [row] = await run();
      expect(row.cho_tu).toBe('01/01/2027 00:30');
    });
  });

  describe('thứ tự + trần số dòng (AC-A3-15)', () => {
    it('xếp theo mốc chờ sớm nhất tăng dần, trùng mốc thì entity_key tăng dần', async () => {
      const same = hoursAgo(40);
      listMock.mockResolvedValue([
        item({ stage: 'SON', piId: 1n, waitingSince: same }),
        item({ stage: 'PHOI', kind: 'CUT', piId: 1n, waitingSince: same }),
        item({ stage: 'HAN', piId: 1n, waitingSince: same }),
        item({ stage: 'HAN', piId: 2n, waitingSince: hoursAgo(50) }),
        item({ stage: 'HAN', piId: 3n, waitingSince: hoursAgo(26) }),
      ]);
      goRows = [goRow(4n, null, hoursAgo(45))];
      const rows = await run();
      expect(rows.map((r) => r.entity_key)).toEqual([
        'kcs:HAN:pi:2', // 50 giờ
        'kcs:GO:pi:4', // 45 giờ
        'kcs:HAN:pi:1', // 40 giờ, trùng mốc: HAN < PHOI < SON
        'kcs:PHOI:pi:1',
        'kcs:SON:pi:1',
        'kcs:HAN:pi:3', // 26 giờ
      ]);
    });

    it(`quá ${ROW_LIMIT} nhóm: XẾP TRƯỚC rồi mới cắt - giữ đúng ${ROW_LIMIT} nhóm chờ lâu nhất`, async () => {
      const total = ROW_LIMIT + 100;
      // Nguồn trả theo thứ tự NGƯỢC (mới nhất trước): cắt trước khi xếp sẽ giữ nhầm nhóm mới.
      const src: KcsPendingItem[] = [];
      for (let i = total; i >= 1; i--) {
        // PI i chờ lâu hơn PI i-1: mốc = 25 giờ + i phút.
        src.push(
          item({
            piId: BigInt(i),
            waitingSince: new Date(NOW.getTime() - 25 * 3_600_000 - i * 60_000),
          }),
        );
      }
      // Đảo để PI nhỏ (chờ ít nhất) đứng đầu danh sách nguồn.
      src.reverse();
      listMock.mockResolvedValue(src);
      const rows = await run();
      expect(rows).toHaveLength(ROW_LIMIT);
      const keys = rows.map((r) => r.entity_key as string);
      // Chờ lâu nhất = PI số lớn nhất: total, total-1, ...
      expect(keys[0]).toBe(`kcs:HAN:pi:${total}`);
      expect(keys[ROW_LIMIT - 1]).toBe(`kcs:HAN:pi:${total - ROW_LIMIT + 1}`);
      expect(keys).not.toContain('kcs:HAN:pi:1');
    });
  });

  describe('AC-A3-17 chỉ đọc', () => {
    it('chạy với db giả chỉ có hàm đọc: không gọi bất kỳ hàm ghi nào', async () => {
      queueTable = { HAN: { '1': 5n } };
      listMock.mockResolvedValue([
        item({ piId: 1n }),
        item({ stage: 'PHOI', kind: 'MATERIAL_YIELD', piId: null, directWorkshopId: 6n }),
      ]);
      goRows = [goRow(9n, 5n, hoursAgo(30))];
      await run();
      for (const [name, spy] of Object.entries(writeSpies)) {
        expect([name, spy.mock.calls.length]).toEqual([name, 0]);
      }
      expect(db.$executeRaw).not.toHaveBeenCalled();
      expect(db.$executeRawUnsafe).not.toHaveBeenCalled();
      expect(db.$transaction).not.toHaveBeenCalled();
    });
  });
});
