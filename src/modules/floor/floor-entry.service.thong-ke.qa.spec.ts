/* eslint-disable @typescript-eslint/no-require-imports */
import { HttpException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { RequestMethod } from '@nestjs/common/enums/request-method.enum';
import { MFG_ROLE_KEY } from '../../common/decorators/require-mfg-role.decorator';
import { PERMISSIONS_KEY } from '../../common/decorators/require-permissions.decorator';
import { ROLE_KEY } from '../../common/decorators/require-role.decorator';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../common/constants/roles.constant';
import { IdempotencyKeyReusedException } from '../../common/utils/idempotency.util';
import { PRISMA_SERVICE } from '../../prisma/prisma.service';
import { MaterialYieldRecipeProductionService } from '../material-yield-recipes/material-yield-recipe-production.service';
import { ProductionBatchesService } from '../production-batches/production-batches.service';
import { FloorRealtimeInterceptor } from './floor-realtime.interceptor';
import { FloorScanService } from './floor-scan.service';

/**
 * UB8 (QA, gói 2 "thống kê nhập thay", 08/12/2026) - FloorEntryService + FloorEntryController: lối vào `/floor/entry/*`.
 * AC1, AC6, AC7, AC8, AC10 (realtime), AC30 (quyền), Q3 (422), Q4 (nhập tay), Q10, Q14 (Admin), K10 / Q8.
 *
 * Module mới: nạp bằng `require` trong hàm dựng + kiểu "hợp đồng" ép 1 chỗ, nên trên nền (chưa có file) test đỏ vì
 * "Cannot find module", không vì biên dịch. Sau khi Dev nộp, đổi kiểu hợp đồng về kiểu thật.
 * Tên hàm của service KHÔNG có trong hợp đồng mục 4: gom ở hằng số M / ENTRY_METHODS dưới đây, đổi 1 chỗ nếu Dev đặt tên khác.
 */

// ─── Hằng số tên (sửa 1 chỗ) ─────────────────────────────────────────────────
const M = {
  scope: 'getScope',
  workstations: 'listWorkstations',
  workers: 'listWorkers',
  context: 'getContext',
  report: 'report',
  recent: 'recent',
} as const;
/** Hàm nhập tay (Q4) -> hàm service CŨ mà nó phải gọi. */
const MANUAL = {
  manualRecordPieceStep: ['pb', 'recordPieceStepBatch'],
  manualSubmitPieceStep: ['pb', 'submitPieceStep'],
  manualRecordProductionBatch: ['pb', 'recordProductionBatch'],
  manualCreateProductionBatch: ['pb', 'create'],
  manualFinishProductionBatch: ['pb', 'finishProductionBatch'],
  manualRecordMaterialYieldStep: ['my', 'recordStepBatch'],
  manualSubmitMaterialYieldStep: ['my', 'submitStep'],
  manualRecordSharedPool: ['my', 'recordSharedPoolStepBatch'],
  manualSubmitSharedPool: ['my', 'submitSharedPoolStep'],
} as const;
/** Danh sách đối số của từng hàm nhập tay sau `user` (id lệnh / lô / hoá đơn, thân, khoá) - theo chữ ký của Dev. */
const MANUAL_ARGS: Record<keyof typeof MANUAL, (dto: Row) => unknown[]> = {
  manualRecordPieceStep: (d) => ['700', d, 'k-m'],
  manualSubmitPieceStep: (d) => ['700', d],
  manualRecordProductionBatch: (d) => ['700', d, 'k-m'],
  manualCreateProductionBatch: (d) => ['700', d, 'k-m'],
  manualFinishProductionBatch: () => ['900'],
  manualRecordMaterialYieldStep: (d) => ['900', d, 'k-m'],
  manualSubmitMaterialYieldStep: (d) => ['900', d],
  manualRecordSharedPool: (d) => [d, 'k-m'],
  manualSubmitSharedPool: (d) => [d],
};

const NOT_STATS = 'Tài khoản này không được nhập sản lượng thay công nhân';
const KEY_REUSED = 'Mã gửi này đã dùng cho một lần nhập khác';

type Row = Record<string, unknown>;
type Fn = (...args: unknown[]) => Promise<unknown>;
/** Kiểu hợp đồng của service (ép 1 chỗ ở `buildService`). */
type EntryService = Record<string, Fn>;

// ─── Dữ liệu giả có trạng thái ───────────────────────────────────────────────

/** Bộ lọc `where` tối thiểu của Prisma: bằng, null, in, has, some, OR / AND, lồng nhau. Khoá lạ -> bỏ qua. */
function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([k, cond]) => {
    if (k === 'OR') return (cond as Row[]).some((w) => matches(row, w));
    if (k === 'AND') return (cond as Row[]).every((w) => matches(row, w));
    const v = row[k];
    if (cond === null) return v == null;
    if (typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as Row;
      if ('in' in c) return (c.in as unknown[]).includes(v);
      if ('has' in c) return Array.isArray(v) && v.includes(c.has);
      if ('some' in c) return Array.isArray(v) && v.some((e) => matches(e as Row, c.some as Row));
      if ('not' in c) return v !== c.not;
      return v != null && matches(v as Row, c);
    }
    return v === cond;
  });
}

const role = (name: string) => [{ role: { name } }];
const FUTURE = new Date('2099-01-01T00:00:00Z');

function user(id: string, firstName: string, over: Row = {}): Row {
  return {
    id,
    username: id,
    firstName,
    lastName: 'Nguyễn',
    isActive: true,
    deletedAt: null,
    lockedUntil: null,
    pinPending: false,
    mfgRole: null,
    workshopId: null,
    workshop: null,
    statsStages: [],
    roles: role(BUSINESS_ROLES.WAREHOUSE_STAFF),
    ...over,
  };
}

const WA = 1n;
const WB = 2n;
const WC = 3n;
const wsA = { id: WA, name: 'Xưởng Phú An' };
const worker = (id: string, firstName: string, stage: string, ws: bigint | null, over: Row = {}) =>
  user(id, firstName, {
    mfgRole: stage,
    workshopId: ws,
    workshop: ws === WA ? wsA : null,
    roles: role(BUSINESS_ROLES.FLOOR_WORKER),
    ...over,
  });

function station(
  id: bigint,
  code: string,
  kind: string,
  stage: string,
  workshopId: bigint | null,
  over: Row = {},
): Row {
  return {
    id,
    code,
    name: `Máy ${code}`,
    kind,
    stage,
    processStep: null,
    cutMachineType: kind === 'CUT' ? 'LASER' : null,
    isActive: true,
    workshopId,
    ...over,
  };
}

function makeWorld() {
  const workshops: Row[] = [
    // Tên có chữ "Xưởng" ở đầu (WA, WC) và không có (WB): câu lỗi không được thành "Xưởng Xưởng ...".
    {
      id: WA,
      code: 'PHU_AN',
      name: 'Xưởng Phú An',
      isActive: true,
      statsEntryEnabled: true,
      sortOrder: 1,
    },
    {
      id: WB,
      code: 'PHUOC_AN',
      name: 'Phước An',
      isActive: true,
      statsEntryEnabled: false,
      sortOrder: 2,
    },
    {
      id: WC,
      code: 'HOA_BINH',
      name: 'Xưởng Hòa Bình',
      isActive: true,
      statsEntryEnabled: false,
      sortOrder: 3,
    },
    {
      id: 9n,
      code: 'CU',
      name: 'Xưởng cũ',
      isActive: false,
      statsEntryEnabled: true,
      sortOrder: 9,
    },
  ];
  // Xưởng Phôi của lệnh / PI dùng cho nhập tay (đổi được trong từng ca) và lô Phôi để kết thúc.
  const orderWs: { value: bigint } = { value: WA };
  const batch: Row = { stage: 'PHOI', productionOrderId: 700n };
  const workstations: Row[] = [
    station(1n, 'L1', 'CUT', 'PHOI', WA),
    station(2n, 'P1', 'PIECE', 'PHOI', WA),
    station(3n, 'L2', 'CUT', 'PHOI', WA, { isActive: false }),
    station(4n, 'HA1', 'PIECE', 'HAN', WA),
    station(5n, 'SA1', 'PIECE', 'SON', WA),
    station(6n, 'SR1', 'STEEL_RECEIVE', 'PHOI', WA),
    station(7n, 'LB1', 'CUT', 'PHOI', WB),
    station(8n, 'LC1', 'CUT', 'PHOI', WC),
    station(9n, 'U1', 'STEP', 'PHOI', WA, { processStep: 'UON' }),
  ];
  const users: Row[] = [
    user('admin', 'Quản', { roles: role(DEFAULT_ROLES.ADMIN) }),
    user('tk-gop', 'Gộp', { statsStages: ['PHOI', 'HAN'] }),
    user('tk-gop2', 'Gộp hai', { statsStages: ['PHOI'] }),
    user('tk-son', 'Sơn', { statsStages: ['SON'] }),
    // Tài khoản thống kê gắn xưởng Phú An: chỉ nhập cho xưởng đó (hợp đồng thực mục 9).
    user('tk-wa', 'Gắn', { statsStages: ['PHOI'], workshopId: WA, workshop: wsA }),
    user('thu-kho', 'Kho'),
    user('qlsx', 'Quản lý', {
      roles: role(BUSINESS_ROLES.PRODUCTION_MANAGER),
      mfgRole: 'PRODUCTION_MANAGER',
    }),
    user('phoi-staff', 'Tổ cũ', {
      roles: role(BUSINESS_ROLES.PHOI_STAFF),
      mfgRole: 'PHOI',
      workshopId: WA,
      workshop: wsA,
    }),
    // Sắp xếp theo TÊN (firstName): An < Bình < Cường < Dũng, thêm theo thứ tự ngược lại.
    worker('A5', 'Dũng', 'PHOI', WA, { pinPending: true }),
    worker('A4', 'Cường', 'PHOI', WA, { lockedUntil: FUTURE }),
    worker('A1', 'Bình', 'PHOI', WA),
    worker('A2', 'An', 'PHOI', WA),
    worker('A3', 'Khoá', 'PHOI', WA, { isActive: false }),
    worker('A6', 'Xoá', 'PHOI', WA, { deletedAt: new Date('2026-12-01T00:00:00Z') }),
    worker('H1', 'Hàn Một', 'HAN', WA),
    worker('B1', 'Phôi Hai', 'PHOI', WB),
    worker('N1', 'Nam', 'PHOI', null),
    worker('S1', 'Sơn Một', 'SON', WA),
  ];
  const db = { users, workshops, workstations, orderWs, batch };
  const prisma = {
    user: {
      findUnique: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(users.find((u) => u.id === where.id) ?? null),
      ),
      findMany: jest.fn(({ where }: { where?: Row }) =>
        Promise.resolve(users.filter((u) => matches(u, where))),
      ),
    },
    workshop: {
      findUnique: jest.fn(({ where }: { where: { id: bigint } }) =>
        Promise.resolve(workshops.find((w) => w.id === where.id) ?? null),
      ),
      findMany: jest.fn(({ where }: { where?: Row }) =>
        Promise.resolve(workshops.filter((w) => matches(w, where))),
      ),
      // Xưởng mặc định (cùng quy tắc hàng đợi): xưởng đầu tiên đang hoạt động.
      findFirst: jest.fn(() => Promise.resolve(workshops.find((w) => w.isActive) ?? null)),
    },
    warehouse: { findUnique: jest.fn().mockResolvedValue(null) },
    workstation: {
      findUnique: jest.fn(({ where }: { where: { id: bigint } }) =>
        Promise.resolve(workstations.find((w) => w.id === where.id) ?? null),
      ),
      findMany: jest.fn(({ where }: { where?: Row }) =>
        Promise.resolve(workstations.filter((w) => matches(w, where))),
      ),
    },
    floorReport: {
      findUnique: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
    },
    productionOrder: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ productionInvoiceItem: { productionInvoiceId: 900n } }),
    },
    productionBatch: { findUnique: jest.fn(() => Promise.resolve({ ...batch })) },
    productionInvoiceItem: {
      findMany: jest.fn(() =>
        Promise.resolve([{ productionInvoiceId: 900n, workshopId: orderWs.value }]),
      ),
      findFirst: jest.fn(() => Promise.resolve({ workshopId: orderWs.value })),
    },
  };
  return { db, prisma };
}

async function buildService() {
  const world = makeWorld();
  const scan = {
    getContextForStats: jest.fn().mockResolvedValue({ machine: 'ctx' }),
    reportForStats: jest.fn().mockResolvedValue({ floorReportId: 55, savedQty: 6 }),
  };
  const pb = {
    recordPieceStepBatch: jest.fn().mockResolvedValue({ ok: 'pat' }),
    submitPieceStep: jest.fn().mockResolvedValue({ ok: 'pat-kcs' }),
    recordProductionBatch: jest.fn().mockResolvedValue({ ok: 'manh' }),
    create: jest.fn().mockResolvedValue({ ok: 'create' }),
    finishProductionBatch: jest.fn().mockResolvedValue({ ok: 'finish' }),
  };
  const my = {
    recordStepBatch: jest.fn().mockResolvedValue({ ok: 'nhom' }),
    submitStep: jest.fn().mockResolvedValue({ ok: 'nhom-kcs' }),
    recordSharedPoolStepBatch: jest.fn().mockResolvedValue({ ok: 'chung' }),
    submitSharedPoolStep: jest.fn().mockResolvedValue({ ok: 'chung-kcs' }),
  };
  const mod = require('./floor-entry.service') as {
    FloorEntryService: new (...a: never[]) => object;
  };
  const moduleRef = await Test.createTestingModule({
    providers: [
      mod.FloorEntryService as never,
      { provide: PRISMA_SERVICE, useValue: world.prisma },
      { provide: FloorScanService, useValue: scan },
      { provide: ProductionBatchesService, useValue: pb },
      { provide: MaterialYieldRecipeProductionService, useValue: my },
    ],
  })
    .useMocker(() => ({}))
    .compile();
  const service = moduleRef.get<unknown, EntryService>(mod.FloorEntryService);
  return { service, scan, pb, my, ...world };
}

async function failure(p: Promise<unknown>): Promise<HttpException> {
  try {
    await p;
  } catch (e) {
    if (e instanceof HttpException) return e;
    throw e;
  }
  throw new Error('Lẽ ra phải ném lỗi');
}
const statusOf = async (p: Promise<unknown>) => (await failure(p)).getStatus();
const messageOf = async (p: Promise<unknown>) => (await failure(p)).message;

describe('UB8 FloorEntryService - lối vào /floor/entry (gói 2)', () => {
  let c: Awaited<ReturnType<typeof buildService>>;
  const call = (name: string, ...args: unknown[]) => c.service[name](...args);
  const list = (userId: string, ws: string, stage: string, fn: string = M.workstations) =>
    call(fn, userId, { workshopId: ws, stage });
  const report = (userId: string, ws: string, dto: Row, key: string | undefined = 'k-1') =>
    call(M.report, userId, ws, dto, key);

  beforeEach(async () => {
    c = await buildService();
  });

  describe('AC30: quyền - tài khoản không có tổ thống kê / không phải Admin bị chặn mọi route, kể cả danh sách công nhân', () => {
    const calls: [string, (u: string) => Promise<unknown>][] = [
      ['scope', (u) => call(M.scope, u)],
      ['workstations', (u) => list(u, '1', 'PHOI')],
      ['workers', (u) => list(u, '1', 'PHOI', M.workers)],
      ['context', (u) => call(M.context, u, '1', {})],
      ['report', (u) => report(u, '1', { workerId: 'A1' })],
      ['recent', (u) => list(u, '1', 'PHOI', M.recent)],
    ];
    const outsiders = ['thu-kho', 'qlsx', 'phoi-staff', 'A1', 'khong-ton-tai'];
    for (const [name, run] of calls) {
      for (const u of outsiders) {
        it(`AC30: ${name} - ${u} -> 403 "${NOT_STATS}", không gọi đường báo`, async () => {
          const e = await failure(run(u));
          expect(e.getStatus()).toBe(403);
          expect(e.message).toBe(NOT_STATS);
          expect(c.scan.reportForStats).not.toHaveBeenCalled();
        });
      }
    }

    it('AC30: quyền đọc từ DB mỗi lần - bỏ tổ của tài khoản gộp thì lời gọi kế tiếp 403 ngay', async () => {
      await expect(call(M.scope, 'tk-gop')).resolves.toBeDefined();
      const gop = c.db.users.find((u) => u.id === 'tk-gop') as Row;
      gop.statsStages = [];
      expect(await messageOf(call(M.scope, 'tk-gop'))).toBe(NOT_STATS);
      expect(await statusOf(report('tk-gop', '1', { workerId: 'A1' }))).toBe(403);
      expect(c.scan.reportForStats).not.toHaveBeenCalled();
    });
  });

  describe('AC1 / AC6 / Q14: scope', () => {
    it('AC6: TK gộp thấy tổ [PHOI, HAN], không phải Admin; xưởng có cờ bật / tắt, bỏ xưởng ngừng hoạt động', async () => {
      const r = (await call(M.scope, 'tk-gop')) as {
        stages: string[];
        isAdmin: boolean;
        workshops: Row[];
      };
      expect(r.stages).toEqual(['PHOI', 'HAN']);
      expect(r.isAdmin).toBe(false);
      expect(r.workshops.map((w) => [w.id, w.statsEntryEnabled])).toEqual([
        ['1', true],
        ['2', false],
        ['3', false],
      ]);
      expect(Object.keys(r.workshops[0]).sort()).toEqual([
        'code',
        'id',
        'name',
        'statsEntryEnabled',
      ]);
    });

    it('AC6: TK Sơn chỉ thấy tổ [SON]', async () => {
      const r = (await call(M.scope, 'tk-son')) as { stages: string[] };
      expect(r.stages).toEqual(['SON']);
    });

    it('AC1: mọi xưởng đang tắt -> scope vẫn trả danh sách xưởng, tất cả statsEntryEnabled=false (màn ghi "chưa xưởng nào bật")', async () => {
      for (const w of c.db.workshops) w.statsEntryEnabled = false;
      const r = (await call(M.scope, 'tk-gop')) as { workshops: Row[] };
      expect(r.workshops.length).toBeGreaterThan(0);
      expect(r.workshops.every((w) => w.statsEntryEnabled === false)).toBe(true);
    });

    it('Q14: Admin dùng được ngay, isAdmin=true, đủ 3 tổ', async () => {
      const r = (await call(M.scope, 'admin')) as { stages: string[]; isAdmin: boolean };
      expect(r.isAdmin).toBe(true);
      expect([...r.stages].sort()).toEqual(['HAN', 'PHOI', 'SON']);
    });
  });

  describe('AC6: tổ ngoài phạm vi tài khoản -> 403 "Tài khoản không được nhập cho tổ ..."', () => {
    it('TK gộp (PHOI, HAN) xin danh sách máy / công nhân / lần gần đây của tổ Sơn', async () => {
      for (const fn of [M.workstations, M.workers, M.recent]) {
        const e = await failure(list('tk-gop', '1', 'SON', fn));
        expect(e.getStatus()).toBe(403);
        expect(e.message).toBe('Tài khoản không được nhập cho tổ Sơn');
      }
    });

    it('TK Sơn xin máy / công nhân tổ Phôi và Hàn', async () => {
      expect(await messageOf(list('tk-son', '1', 'PHOI'))).toBe(
        'Tài khoản không được nhập cho tổ Phôi',
      );
      expect(await messageOf(list('tk-son', '1', 'HAN', M.workers))).toBe(
        'Tài khoản không được nhập cho tổ Hàn',
      );
    });

    it('TK Sơn nhập cho máy Phôi (L1) -> 403, không gọi đường báo; context cũng 403', async () => {
      const e = await failure(report('tk-son', '1', { workerId: 'A1' }));
      expect(e.getStatus()).toBe(403);
      expect(e.message).toBe('Tài khoản không được nhập cho tổ Phôi');
      expect(await statusOf(call(M.context, 'tk-son', '1', {}))).toBe(403);
      expect(c.scan.reportForStats).not.toHaveBeenCalled();
    });
  });

  describe('hợp đồng mục 9: tài khoản thống kê gắn xưởng chỉ nhập cho xưởng của mình', () => {
    it('scope chỉ trả xưởng của tài khoản', async () => {
      const r = (await call(M.scope, 'tk-wa')) as { workshops: Row[] };
      expect(r.workshops.map((w) => w.id)).toEqual(['1']);
    });

    it('xin máy / công nhân / nhập cho xưởng khác -> 403, không gọi đường báo', async () => {
      expect(await statusOf(list('tk-wa', '2', 'PHOI'))).toBe(403);
      expect(await statusOf(list('tk-wa', '2', 'PHOI', M.workers))).toBe(403);
      expect(await statusOf(report('tk-wa', '7', { workerId: 'B1' }))).toBe(403);
      expect(c.scan.reportForStats).not.toHaveBeenCalled();
    });

    it('xưởng của mình vẫn nhập được', async () => {
      await report('tk-wa', '1', { workerId: 'A1' });
      expect(c.scan.reportForStats).toHaveBeenCalledTimes(1);
    });
  });

  describe('AC7: danh sách máy / điểm', () => {
    it('Phôi của xưởng Phú An = {L1, P1, U1}: bỏ máy tắt (L2), tổ khác (HA1), xưởng khác (LB1), khu nhận sắt (SR1)', async () => {
      const r = (await list('tk-gop', '1', 'PHOI')) as Row[];
      expect(r.map((w) => w.code ?? w.name).sort()).toEqual(['L1', 'P1', 'U1']);
      const l1 = r.find((w) => w.id === '1') as Row;
      expect(l1).toMatchObject({ kind: 'CUT', cutMachineType: 'LASER' });
      expect(l1).toHaveProperty('processStep');
      expect(r.find((w) => w.id === '9')).toMatchObject({ kind: 'STEP', processStep: 'UON' });
    });

    it('Hàn của Phú An = {HA1}; Sơn của Phước An (không có điểm Sơn) = []', async () => {
      const han = (await list('tk-gop', '1', 'HAN')) as Row[];
      expect(han.map((w) => w.id)).toEqual(['4']);
      expect(await list('admin', '2', 'SON')).toEqual([]);
    });
  });

  describe('AC8 / Q10 / K10: danh sách công nhân', () => {
    it('chỉ {id, fullName, username} (không lộ mật khẩu / PIN), xếp theo tên', async () => {
      const r = (await list('tk-gop', '1', 'PHOI', M.workers)) as Row[];
      for (const w of r) expect(Object.keys(w).sort()).toEqual(['fullName', 'id', 'username']);
      expect(r.map((w) => w.id)).toEqual(['A2', 'A1', 'A4', 'A5']);
    });

    it('Q10: hiện người đang khoá đăng nhập tạm (A4) và chưa đặt PIN (A5); ẩn đã khoá (A3), đã xoá (A6), tổ khác (H1), xưởng khác (B1), chưa gắn xưởng (N1), tài khoản tổ cũ', async () => {
      const ids = ((await list('tk-gop', '1', 'PHOI', M.workers)) as Row[]).map((w) => w.id);
      expect(ids).toEqual(expect.arrayContaining(['A4', 'A5']));
      for (const hidden of ['A3', 'A6', 'H1', 'B1', 'N1', 'phoi-staff', 'S1']) {
        expect(ids).not.toContain(hidden);
      }
    });

    it('công nhân Hàn của Phú An = {H1}; Sơn = {S1}', async () => {
      expect(((await list('tk-gop', '1', 'HAN', M.workers)) as Row[]).map((w) => w.id)).toEqual([
        'H1',
      ]);
      expect(((await list('tk-son', '1', 'SON', M.workers)) as Row[]).map((w) => w.id)).toEqual([
        'S1',
      ]);
    });
  });

  describe('AC6 / AC8: nhập thay - kiểm xưởng và công nhân, TRƯỚC khi ghi', () => {
    it('xưởng tắt -> 400 "Xưởng {tên} chưa bật thống kê nhập thay" (không thành "Xưởng Xưởng"), không ghi', async () => {
      const e = await failure(report('tk-gop', '7', { workerId: 'B1' }));
      expect(e.getStatus()).toBe(400);
      expect(e.message).toBe('Xưởng Phước An chưa bật thống kê nhập thay');
      expect(await messageOf(report('tk-gop', '8', { workerId: 'A1' }))).toBe(
        'Xưởng Hòa Bình chưa bật thống kê nhập thay',
      );
      expect(c.scan.reportForStats).not.toHaveBeenCalled();
    });

    it('Admin cũng bị chặn ở xưởng tắt (ma trận mục 6)', async () => {
      expect(await statusOf(report('admin', '7', { workerId: 'B1' }))).toBe(400);
      expect(c.scan.reportForStats).not.toHaveBeenCalled();
    });

    it('Q3-ca: thiếu Idempotency-Key -> 400, không ghi', async () => {
      expect(await statusOf(call(M.report, 'tk-gop', '1', { workerId: 'A1' }, undefined))).toBe(
        400,
      );
      expect(c.scan.reportForStats).not.toHaveBeenCalled();
    });

    it('thiếu workerId (xưởng bật) -> 400 "Chọn công nhân đã làm", không ghi', async () => {
      const e = await failure(report('tk-gop', '1', {}));
      expect(e.getStatus()).toBe(400);
      expect(e.message).toBe('Chọn công nhân đã làm');
      expect(c.scan.reportForStats).not.toHaveBeenCalled();
    });

    it.each([
      ['H1 (tổ Hàn) ở máy Phôi', 'H1'],
      ['B1 (xưởng Phước An) ở máy Phú An', 'B1'],
      ['N1 (chưa gắn xưởng)', 'N1'],
    ])('AC8: %s -> 400 "Công nhân {tên} không thuộc tổ Phôi của xưởng ..."', async (_n, id) => {
      const e = await failure(report('tk-gop', '1', { workerId: id }));
      expect(e.getStatus()).toBe(400);
      expect(e.message).toMatch(/^Công nhân .+ không thuộc tổ Phôi của xưởng .*Phú An/u);
      expect(e.message).not.toMatch(/xưởng Xưởng/iu);
      expect(c.scan.reportForStats).not.toHaveBeenCalled();
    });

    it('AC8: công nhân đã bị khoá (A3) -> 400 "Công nhân {tên} đã bị khoá"', async () => {
      const e = await failure(report('tk-gop', '1', { workerId: 'A3' }));
      expect(e.getStatus()).toBe(400);
      expect(e.message).toMatch(/^Công nhân .+ đã bị khoá$/u);
      expect(c.scan.reportForStats).not.toHaveBeenCalled();
    });

    it('AC8: id không tồn tại / id QLSX / id TK gộp -> 400 (không 500, không 404), không ghi', async () => {
      for (const id of ['khong-co', 'qlsx', 'tk-gop']) {
        expect(await statusOf(report('tk-gop', '1', { workerId: id }))).toBe(400);
      }
      expect(c.scan.reportForStats).not.toHaveBeenCalled();
    });

    it('khu nhận sắt (SR1) không phải điểm nhập sản lượng -> 4xx, không ghi', async () => {
      const s = await statusOf(report('tk-gop', '6', { workerId: 'A1' }));
      expect(s).toBeGreaterThanOrEqual(400);
      expect(s).toBeLessThan(500);
      expect(c.scan.reportForStats).not.toHaveBeenCalled();
    });
  });

  describe('AC10 / Q10 / Q14 / Q3: nhập hợp lệ', () => {
    it('AC10: TK gộp nhập cho A1 -> gọi đường báo 1 lần với actor {người nhập, người làm, viaStats}, đúng khoá; kết quả có entry', async () => {
      const dto = { workerId: 'A1', note: 'x' };
      const r = (await report('tk-gop', '1', dto, 'key-9')) as {
        savedQty: number;
        entry: Row;
      };
      expect(c.scan.reportForStats).toHaveBeenCalledTimes(1);
      const args = c.scan.reportForStats.mock.calls[0] as unknown[];
      expect(String(args[0])).toBe('1');
      expect(args[1]).toEqual({ enteredById: 'tk-gop', workerId: 'A1', viaStats: true });
      expect(args[3]).toBe('key-9');
      const names = (await list('tk-gop', '1', 'PHOI', M.workers)) as Row[];
      expect(r.savedQty).toBe(6); // giữ nguyên hình kết quả của màn quét
      expect(r.entry).toMatchObject({ workerId: 'A1', enteredById: 'tk-gop' });
      expect(String(r.entry.floorReportId)).toBe('55');
      expect(r.entry.workerName).toBe(names.find((w) => w.id === 'A1')?.fullName);
    });

    it('Q10: công nhân đang khoá đăng nhập tạm (A4) và chưa đặt PIN (A5) vẫn được ghi số', async () => {
      await report('tk-gop', '1', { workerId: 'A4' }, 'k-a4');
      await report('tk-gop', '1', { workerId: 'A5' }, 'k-a5');
      expect(c.scan.reportForStats).toHaveBeenCalledTimes(2);
    });

    it('Q14: Admin nhập thay được ở xưởng bật, người nhập = Admin', async () => {
      await report('admin', '1', { workerId: 'A1' });
      const args = c.scan.reportForStats.mock.calls[0] as unknown[];
      expect(args[1]).toEqual({ enteredById: 'admin', workerId: 'A1', viaStats: true });
    });

    it('Q3: đường báo ném câu 422 CHUNG -> trả 422 đúng câu của họ /floor/entry', async () => {
      c.scan.reportForStats.mockRejectedValue(new IdempotencyKeyReusedException());
      const e = await failure(report('tk-gop', '1', { workerId: 'A1' }));
      expect(e.getStatus()).toBe(422);
      expect(e.message).toBe(KEY_REUSED);
    });

    it('AC11: câu chặn số của đường báo (vượt, lệnh dừng, sắt chưa nhận...) giữ y chữ, không bọc lại', async () => {
      const msg = 'Cỡ 500 mm chỉ còn báo được tối đa 4';
      c.scan.reportForStats.mockRejectedValue(new HttpException(msg, 400));
      const e = await failure(report('tk-gop', '1', { workerId: 'A1' }));
      expect([e.getStatus(), e.message]).toEqual([400, msg]);
    });
  });

  describe('AC7: ngữ cảnh máy theo id', () => {
    it('trả đúng cái đường quét trả (cùng hình), truyền lệnh đã chọn', async () => {
      const r = await call(M.context, 'tk-gop', '1', {
        productionInvoiceId: '900',
        workerId: 'A1',
      });
      expect(r).toEqual({ machine: 'ctx' });
      const args = c.scan.getContextForStats.mock.calls[0] as unknown[];
      expect(String(args[0])).toBe('1');
      expect(args[2]).toBe('900');
    });

    it('xưởng tắt -> 400; công nhân sai tổ -> 400; không gọi ngữ cảnh', async () => {
      expect(await messageOf(call(M.context, 'tk-gop', '7', {}))).toBe(
        'Xưởng Phước An chưa bật thống kê nhập thay',
      );
      expect(await statusOf(call(M.context, 'tk-gop', '1', { workerId: 'H1' }))).toBe(400);
      expect(c.scan.getContextForStats).not.toHaveBeenCalled();
    });

    it('máy không tồn tại -> 404', async () => {
      expect(await statusOf(call(M.context, 'tk-gop', '999', {}))).toBe(404);
    });
  });

  describe('Q4: nhập tay Phôi qua /floor/entry/manual/* - quyền kiểm theo tổ trong service', () => {
    const user = (id: string) => ({ id, warehouseScope: null });
    const dto = { workerId: 'A1', qty: 3, stage: 'PHOI' };
    const names = Object.keys(MANUAL) as (keyof typeof MANUAL)[];
    const invoke = (fn: keyof typeof MANUAL, u: string) =>
      call(fn, user(u), ...MANUAL_ARGS[fn](dto));

    it.each(names)(
      '%s: thủ kho thường / QLSX / công nhân -> 403 câu "không được nhập thay", không gọi hàm cũ',
      async (fn) => {
        for (const u of ['thu-kho', 'qlsx', 'A1']) {
          const e = await failure(invoke(fn, u));
          expect([e.getStatus(), e.message]).toEqual([403, NOT_STATS]);
        }
        for (const [obj, m] of Object.values(MANUAL)) {
          expect((c[obj] as unknown as Record<string, jest.Mock>)[m]).not.toHaveBeenCalled();
        }
      },
    );

    it.each(names)(
      '%s: TK Sơn (chỉ tổ Sơn) -> 403 "Tài khoản không được nhập cho tổ Phôi"',
      async (fn) => {
        const e = await failure(invoke(fn, 'tk-son'));
        expect([e.getStatus(), e.message]).toEqual([403, 'Tài khoản không được nhập cho tổ Phôi']);
      },
    );

    it.each(names)(
      '%s: TK gộp (có PHOI) và Admin qua, gọi đúng 1 hàm service cũ với người nhập là chính họ',
      async (fn) => {
        const [obj, target] = MANUAL[fn];
        const mock = (c[obj] as unknown as Record<string, jest.Mock>)[target];
        await invoke(fn, 'tk-gop');
        await invoke(fn, 'admin');
        expect(mock).toHaveBeenCalledTimes(2);
        const first = (mock.mock.calls[0] as unknown[]).filter((a) => typeof a === 'string');
        const second = (mock.mock.calls[1] as unknown[]).filter((a) => typeof a === 'string');
        expect(first).toContain('tk-gop');
        expect(second).toContain('admin');
      },
    );

    /** Thân gửi lên: tồn chung cần xưởng đích; các hàm còn lại tra xưởng theo lệnh / PI / lô (orderWs). */
    const bodyFor = (withWorker: boolean) => ({
      ...(withWorker ? { workerId: 'A1' } : {}),
      qty: 3,
      stage: 'PHOI',
      workshopId: String(c.db.orderWs.value),
    });
    const invokeBody = (fn: keyof typeof MANUAL, u: string, withWorker = true) =>
      call(fn, user(u), ...MANUAL_ARGS[fn](bodyFor(withWorker)));
    const noneCalled = () => {
      for (const [obj, m] of Object.values(MANUAL)) {
        expect((c[obj] as unknown as Record<string, jest.Mock>)[m]).not.toHaveBeenCalled();
      }
    };

    it.each(names)(
      'V1-a: %s - xưởng của lệnh TẮT -> 400 "chưa bật thống kê nhập thay", không gọi hàm cũ',
      async (fn) => {
        c.db.orderWs.value = WB;
        for (const u of ['tk-gop', 'admin']) {
          const e = await failure(invokeBody(fn, u));
          expect([e.getStatus(), e.message]).toEqual([
            400,
            'Xưởng Phước An chưa bật thống kê nhập thay',
          ]);
        }
        noneCalled();
      },
    );

    it.each(names)(
      'V1-b: %s - tài khoản gắn xưởng Phú An nhập cho lệnh xưởng Phước An -> 403 "Tài khoản chỉ được nhập cho Xưởng Phú An"',
      async (fn) => {
        c.db.orderWs.value = WB;
        const e = await failure(invokeBody(fn, 'tk-wa'));
        expect(e.getStatus()).toBe(403);
        expect(e.message).toMatch(/^Tài khoản chỉ được nhập cho Xưởng Phú An/u);
        noneCalled();
      },
    );

    it('V1-b: tài khoản gắn xưởng Phú An nhập lệnh xưởng Phú An (bật) vẫn qua', async () => {
      await invokeBody('manualRecordPieceStep', 'tk-wa');
      expect(c.pb.recordPieceStepBatch).toHaveBeenCalledTimes(1);
    });

    it('V1-c: kết thúc lô Hàn -> 400 "Nhập tay ở màn này chỉ áp dụng cho tổ Phôi", không gọi hàm cũ', async () => {
      c.db.batch.stage = 'HAN';
      const e = await failure(invokeBody('manualFinishProductionBatch', 'tk-gop'));
      expect([e.getStatus(), e.message]).toEqual([
        400,
        'Nhập tay ở màn này chỉ áp dụng cho tổ Phôi',
      ]);
      noneCalled();
    });

    it.each([
      'manualRecordPieceStep',
      'manualRecordProductionBatch',
      'manualRecordMaterialYieldStep',
      'manualRecordSharedPool',
    ] as const)(
      'V1: %s - xưởng bật, thiếu workerId -> 400 "Chọn công nhân đã làm", không gọi hàm cũ',
      async (fn) => {
        const e = await failure(invokeBody(fn, 'tk-gop', false));
        expect([e.getStatus(), e.message]).toEqual([400, 'Chọn công nhân đã làm']);
        noneCalled();
      },
    );

    it('thống kê không có tổ Phôi nhưng có Hàn (chỉ [HAN]) -> 403 ở nhập tay Phôi', async () => {
      (c.db.users.find((u) => u.id === 'tk-gop2') as Row).statsStages = ['HAN'];
      const e = await failure(invoke('manualRecordPieceStep', 'tk-gop2'));
      expect(e.getStatus()).toBe(403);
    });
  });

  describe('AC10: controller - realtime, không gắn guard theo vai (thủ kho không có mfgRole / FLOOR_REPORT), đủ route hợp đồng', () => {
    const ctrl = () =>
      (
        require('./floor-entry.controller') as {
          FloorEntryController: object & { prototype: object };
        }
      ).FloorEntryController;

    it('đường dẫn gốc floor/entry; phát realtime qua FloorRealtimeInterceptor', () => {
      const C = ctrl();
      expect(Reflect.getMetadata('path', C)).toBe('floor/entry');
      const interceptors = (Reflect.getMetadata('__interceptors__', C) ?? []) as unknown[];
      expect(interceptors).toContain(FloorRealtimeInterceptor);
    });

    it('D4 / Q4: không gắn @RequirePermissions / @RequireMfgRole / @RequireRole ở lớp hay route nào (quyền kiểm trong service)', () => {
      const C = ctrl();
      const proto = C.prototype as Record<string, unknown>;
      const targets: object[] = [
        C,
        ...Object.getOwnPropertyNames(proto)
          .filter((n) => n !== 'constructor' && typeof proto[n] === 'function')
          .map((n) => proto[n] as object),
      ];
      for (const t of targets) {
        for (const key of [PERMISSIONS_KEY, MFG_ROLE_KEY, ROLE_KEY]) {
          expect(Reflect.getMetadata(key, t)).toBeUndefined();
        }
      }
    });

    it('có đủ route theo hợp đồng mục 4 + 4 loại nhập tay của Q4', () => {
      const C = ctrl();
      const proto = C.prototype as Record<string, unknown>;
      const routes = Object.getOwnPropertyNames(proto)
        .filter((n) => typeof proto[n] === 'function' && n !== 'constructor')
        .map((n) => {
          const h = proto[n] as object;
          return `${String(RequestMethod[Reflect.getMetadata('method', h) as number])} ${String(
            Reflect.getMetadata('path', h),
          )}`;
        });
      for (const r of [
        'GET scope',
        'GET workstations',
        'GET workers',
        'GET recent',
        'GET workstations/:id/context',
        'POST workstations/:id/reports',
      ]) {
        expect(routes).toContain(r);
      }
      const manual = routes.filter((r) => r.startsWith('POST manual/'));
      for (const part of [
        'piece-step-batches',
        'piece-step-bundles',
        'production-batches/record',
        'production-batches/:id/finish',
        'material-yield-step-batches',
        'material-yield-step-bundles',
        'shared-pool/step-batches',
        'shared-pool/step-bundles',
      ]) {
        expect(manual.some((r) => r.endsWith(part))).toBe(true);
      }
    });
  });
});
