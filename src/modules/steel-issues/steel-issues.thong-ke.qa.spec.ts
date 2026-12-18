import { Prisma } from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { CutBundleStatus, ProcessStep, SteelIssueStatus } from '../../generated/prisma/client';
import type { FloorActor } from '../floor/floor-actor';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { SteelIssuesService } from './steel-issues.service';

/**
 * UB3 (QA, Gói 2 - thống kê nhập thay công nhân, 08/12/2026) - đợt cắt cả tổ, khoá `:team`, đường riêng không lấy đợt cả tổ (và ngược
 * lại), công đoạn phụ cả tổ, KCS chốt nhóm cả tổ.
 * AC1 (tự báo: người làm = người báo), AC10 (ghi người làm / người nhập / đợt cả tổ), AC17 (1 đợt cắt cả tổ dù 2 người nhập),
 * AC18 (công đoạn phụ cả tổ + chốt nhóm cả tổ), AC21 / AC22 (đợt riêng và đợt cả tổ không lấy nhau).
 *
 * Khung dữ liệu giả lấy từ steel-issues.kcs-chot.qa.spec.ts (bộ nhớ có trạng thái, đọc theo điều kiện). Riêng ĐỢT CẮT: câu FOR UPDATE
 * chọn đợt mở là SQL thô nên mock `$queryRaw` giả lập đúng điều kiện SQL (isTeam / openedById) trên danh sách đợt có sẵn - test nói
 * về hành vi "có bao nhiêu đợt, đợt nào nhận số", không chỉ đếm số lần gọi.
 *
 * Kiểu "hợp đồng" (kế hoạch 2.2, Q2): tham số `actor` ở CUỐI hàm báo, `opts.isTeam` của submitStepBundle - ép kiểu MỘT chỗ.
 */

jest.mock('../../common/utils/pi-workshop-lock.util', () => ({
  ...jest.requireActual<typeof import('../../common/utils/pi-workshop-lock.util')>(
    '../../common/utils/pi-workshop-lock.util',
  ),
  lockPisForIssue: jest.fn(() => Promise.resolve(new Map())),
  workshopsOfPis: jest.fn(() => Promise.resolve(new Map())),
  assertWorkshopUnchanged: jest.fn(),
}));

const decimal = (n: number) => ({ toNumber: () => n, toString: () => String(n) });

const PI = 1n;
const MAT = 30n;
const SPEC = 30n;
const SKU_A = 1n;

interface CutRow {
  qty: number;
  order: bigint | null;
  status?: CutBundleStatus;
}
interface CutQcRow {
  failed: number;
  short: number;
  order: bigint | null;
}
interface StepRow {
  qty: number;
  step: string;
  order: bigint | null;
  bundleStatus?: string | null;
}
interface StepQcRow {
  failed: number;
  short: number;
  scrap: number;
  step: string;
  order: bigint | null;
}
interface World {
  orders: { id: bigint; bomRevisionId: bigint; quantity: number; floorStage: 'ACTIVE' }[];
  qtyPerPiece: number;
  processSteps: ProcessStep[];
  cut: CutRow[];
  cutQc: CutQcRow[];
  step: StepRow[];
  stepQc: StepQcRow[];
  issues: Record<string, unknown>[];
  reservations: Record<string, unknown>[];
  bundles: Map<bigint, { status: CutBundleStatus }>;
}

function newWorld(over: Partial<World> = {}): World {
  return {
    orders: [{ id: SKU_A, bomRevisionId: 5n, quantity: 1, floorStage: 'ACTIVE' }],
    qtyPerPiece: 1180,
    processSteps: [ProcessStep.CAT, ProcessStep.UON],
    cut: [],
    cutQc: [],
    step: [],
    stepQc: [],
    issues: [],
    reservations: [],
    bundles: new Map([[7n, { status: CutBundleStatus.CUTTING }]]),
    ...over,
  };
}

function inScope(where: unknown, order: bigint | null): boolean {
  const w = where as { OR?: { productionOrderId: bigint | null }[] } | undefined;
  if (!w?.OR) return true;
  return w.OR.some((c) => c.productionOrderId === order);
}

type MockGroup = Record<string, jest.Mock>;
interface FakePrisma {
  $executeRaw: jest.Mock;
  $queryRaw: jest.Mock;
  $transaction: jest.Mock;
  steelIssue: MockGroup;
  floorReport: MockGroup;
  productionInvoice: MockGroup;
  productionOrder: MockGroup;
  pieceBom: MockGroup;
  bomPiece: MockGroup;
  segmentSpec: MockGroup;
  cutPatternSegment: MockGroup;
  qcReviewSegment: MockGroup;
  stepBatchSegment: MockGroup;
  cutBundle: MockGroup;
  stepBatch: MockGroup;
  stepBundle: MockGroup;
  material: MockGroup;
  systemConfig: MockGroup;
  cuttingProposalLine: MockGroup;
  stockReservation: MockGroup;
  steelReturn: MockGroup;
  cuttingPlanCoverage: MockGroup;
}

function build(world: World) {
  let seq = 1000n;
  const prisma = {} as FakePrisma;
  prisma.$executeRaw = jest.fn().mockResolvedValue(0);
  prisma.$queryRaw = jest.fn((strings: TemplateStringsArray) => {
    const sql = strings.join('');
    if (sql.includes('production_orders')) return Promise.resolve([{ floorStage: 'ACTIVE' }]);
    if (sql.includes('cut_bundles') && sql.includes('openedById')) return Promise.resolve([]);
    return Promise.resolve([]);
  });
  prisma.$transaction = jest.fn((cb: (tx: unknown) => unknown) => cb(prisma));
  prisma.steelIssue = {
    findUnique: jest.fn().mockResolvedValue({
      id: 100n,
      productionInvoiceId: PI,
      materialId: MAT,
      barLengthMm: 6000,
      barCount: 20,
      status: SteelIssueStatus.RECEIVED,
      idempotencyKey: null,
      actualBarCount: null,
      issuedAt: new Date(),
      issuedById: 'u',
      completedAt: null,
      reworkOfId: null,
      completedSteps: [],
      productionInvoice: { code: 'PI-1', salesOrder: { orderCode: 'PO-1' } },
      material: { id: MAT, code: 'ST-18', name: 'Sắt' },
    }),
    findMany: jest.fn().mockImplementation(() => Promise.resolve(world.issues)),
    update: jest.fn().mockResolvedValue({}),
  };
  prisma.floorReport = {
    create: jest.fn().mockImplementation(() => Promise.resolve({ id: ++seq })),
    findUnique: jest.fn().mockResolvedValue(null),
  };
  prisma.productionInvoice = {
    findUnique: jest.fn().mockResolvedValue({ id: PI, code: 'PI-1' }),
    findMany: jest.fn().mockResolvedValue([{ id: PI, code: 'PI-1' }]),
  };
  prisma.productionOrder = {
    findMany: jest.fn().mockImplementation(() =>
      Promise.resolve(
        world.orders.map((o) => ({
          ...o,
          productionInvoiceItem: { productionInvoiceId: PI },
        })),
      ),
    ),
    findFirst: jest.fn().mockResolvedValue({ id: SKU_A }),
    // 18/12/2026: cổng theo SKU (assertOrderSkuRunning) đọc dòng lệnh - mặc định SKU đang chạy.
    findUniqueOrThrow: jest
      .fn()
      .mockResolvedValue({ floorStage: 'ACTIVE', productionInvoiceItem: null }),
    findUnique: jest
      .fn()
      .mockImplementation((a: { where: { id: bigint } }) =>
        Promise.resolve({ mfgProduct: { factoryCode: `SKU-${a.where.id}` } }),
      ),
  };
  prisma.pieceBom = {
    findMany: jest.fn().mockImplementation(() =>
      Promise.resolve(
        [...new Set(world.orders.map((o) => o.bomRevisionId))].map((rev) => ({
          bomRevisionId: rev,
          pieceId: 20n,
          segmentSpecId: SPEC,
          qtyPerPiece: world.qtyPerPiece,
          processSteps: world.processSteps,
          segmentSpec: {
            id: SPEC,
            materialId: MAT,
            cutLengthMm: decimal(355),
            material: { id: MAT, code: 'ST-18', name: 'Sắt vuông', specification: null },
          },
        })),
      ),
    ),
  };
  prisma.bomPiece = {
    findMany: jest.fn().mockResolvedValue([{ bomRevisionId: 5n, pieceId: 20n, qtyPerUnit: 1 }]),
  };
  prisma.segmentSpec = {
    findMany: jest
      .fn()
      .mockResolvedValue([{ id: SPEC, materialId: MAT, cutLengthMm: decimal(355) }]),
  };
  prisma.cutPatternSegment = {
    findMany: jest.fn().mockImplementation((a: { where: { cutBundle?: unknown } }) =>
      Promise.resolve(
        world.cut
          .filter((r) => inScope(a.where.cutBundle, r.order))
          .map((r) => ({
            segmentSpecId: SPEC,
            qty: r.qty,
            cutBundle: {
              productionOrderId: r.order,
              status: r.status ?? CutBundleStatus.QC_PASSED,
              steelIssue: { productionInvoiceId: PI },
            },
          })),
      ),
    ),
    upsert: jest.fn(),
  };
  prisma.qcReviewSegment = {
    findMany: jest
      .fn()
      .mockImplementation((a: { where: { qcReview?: Record<string, unknown> } }) => {
        const qr = a.where.qcReview ?? {};
        if ('stepBundle' in qr) {
          return Promise.resolve(
            world.stepQc
              .filter((r) => inScope(qr.stepBundle, r.order))
              .map((r) => ({
                segmentSpecId: SPEC,
                failedQty: r.failed,
                shortQty: r.short,
                scrapQty: r.scrap,
                qcReview: {
                  stepBundle: { productionOrderId: r.order, step: r.step, productionInvoiceId: PI },
                },
              })),
          );
        }
        return Promise.resolve(
          world.cutQc
            .filter((r) => inScope(qr.cutBundle, r.order))
            .map((r) => ({
              segmentSpecId: SPEC,
              failedQty: r.failed,
              shortQty: r.short,
              qcReview: {
                steelIssue: { productionInvoiceId: PI },
                cutBundle: { productionOrderId: r.order },
              },
            })),
        );
      }),
  };
  prisma.stepBatchSegment = {
    findMany: jest.fn().mockImplementation((a: { where: { stepBatch?: { OR?: unknown } } }) =>
      Promise.resolve(
        world.step
          .filter((r) => inScope(a.where.stepBatch, r.order))
          .map((r) => ({
            segmentSpecId: SPEC,
            qty: r.qty,
            stepBatch: {
              productionOrderId: r.order,
              step: r.step,
              productionInvoiceId: PI,
              stepBundle: r.bundleStatus ? { status: r.bundleStatus } : null,
            },
          })),
      ),
    ),
  };
  prisma.cutBundle = {
    create: jest.fn().mockImplementation(
      (a: {
        data: {
          productionOrderId: bigint;
          segments: { create: { segmentSpecId: bigint; qty: number }[] };
        };
      }) => {
        for (const s of a.data.segments.create)
          world.cut.push({
            qty: s.qty,
            order: a.data.productionOrderId,
            status: CutBundleStatus.CUTTING,
          });
        world.bundles.set(1n, { status: CutBundleStatus.CUTTING });
        return Promise.resolve({ id: 1n });
      },
    ),
    findUnique: jest.fn().mockImplementation((a: { where: { id: bigint } }) => {
      const b = world.bundles.get(a.where.id);
      if (!b) return Promise.resolve(null);
      return Promise.resolve({
        id: a.where.id,
        steelIssueId: 100n,
        proposalPatternId: null,
        barCount: 0,
        mauNguyenMm: 0,
        scrapMm: 0,
        status: b.status,
        completedSteps: [ProcessStep.CAT],
        completedAt: null,
        createdAt: new Date('2026-09-05T00:00:00.000Z'),
        segments: [],
        productionOrderId: null,
        steelIssue: { productionInvoiceId: PI, materialId: MAT },
      });
    }),
    findUniqueOrThrow: jest.fn().mockImplementation((a: { where: { id: bigint } }) => {
      const b = world.bundles.get(a.where.id)!;
      return Promise.resolve({
        id: a.where.id,
        steelIssueId: 100n,
        proposalPatternId: null,
        barCount: 0,
        mauNguyenMm: 0,
        scrapMm: 0,
        status: b.status,
        completedSteps: [ProcessStep.CAT],
        completedAt: new Date(),
        createdAt: new Date(),
        segments: [],
      });
    }),
    updateMany: jest
      .fn()
      .mockImplementation(
        (a: {
          where: { id: bigint; status: CutBundleStatus };
          data: { status: CutBundleStatus };
        }) => {
          const b = world.bundles.get(a.where.id);
          if (!b || b.status !== a.where.status) return Promise.resolve({ count: 0 });
          b.status = a.data.status;
          return Promise.resolve({ count: 1 });
        },
      ),
    findMany: jest.fn().mockImplementation(() =>
      Promise.resolve(
        [...world.bundles.entries()].map(([id, b]) => ({
          id,
          status: b.status,
          completedAt: null,
        })),
      ),
    ),
    findFirst: jest.fn().mockResolvedValue(null),
  };
  prisma.stepBatch = {
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  prisma.stepBundle = {
    create: jest.fn().mockResolvedValue({
      id: 500n,
      productionInvoiceId: PI,
      materialId: MAT,
      step: ProcessStep.UON,
      status: 'AWAITING_QC',
      submittedAt: new Date(),
      submittedById: 'kcs',
      productionOrderId: SKU_A,
      reportedById: null,
    }),
  };
  prisma.material = {
    findUniqueOrThrow: jest.fn().mockResolvedValue({ id: MAT, code: 'ST-18', name: 'Sắt vuông' }),
  };
  prisma.systemConfig = {
    findUnique: jest.fn().mockResolvedValue({
      solverTrimStartMm: 10,
      solverBladeWidthMm: decimal(1),
      solverMctdTrimStartMm: 0,
      solverMctdBladeWidthMm: decimal(2.5),
    }),
  };
  prisma.cuttingProposalLine = { findMany: jest.fn().mockResolvedValue([]) };
  prisma.stockReservation = {
    findMany: jest.fn().mockImplementation(() => Promise.resolve(world.reservations)),
  };
  prisma.steelReturn = { findMany: jest.fn().mockResolvedValue([]) };
  prisma.cuttingPlanCoverage = { findMany: jest.fn().mockResolvedValue([]) };

  const notifications = {
    emit: jest.fn().mockResolvedValue(undefined),
    resolve: jest.fn().mockResolvedValue(undefined),
  };
  const service = new SteelIssuesService(
    prisma as unknown as PrismaServiceType,
    {} as unknown as StockLedgerService,
    {} as unknown as StockReservationsService,
    notifications as unknown as NotificationsService,
    {
      publishEntityChanged: jest.fn(),
      publishNotificationCreated: jest.fn(),
    } as unknown as RealtimeService,
  );
  return { prisma, service, notifications };
}

// ───────────────────────── phần test của Gói 2 ─────────────────────────

type Built = ReturnType<typeof build>;

const team = (enteredById: string, workerId: string): FloorActor => ({
  enteredById,
  workerId,
  viaStats: true,
});
const CTX = { workstationId: 7n };

interface BundleState {
  id: bigint;
  openedById: string | null;
  isTeam: boolean;
}

/** Dòng text + tham số của 1 lời gọi tagged-template `$queryRaw` (Prisma.sql lồng nhau được trải phẳng). */
function flatten(
  strings: readonly string[],
  vals: readonly unknown[],
): { sql: string; params: unknown[] } {
  let sql = '';
  const params: unknown[] = [];
  strings.forEach((str, i) => {
    sql += str;
    if (i >= vals.length) return;
    const v = vals[i];
    if (v instanceof Prisma.Sql) {
      const inner = flatten(v.strings, v.values);
      sql += inner.sql;
      params.push(...inner.params);
    } else {
      sql += '?';
      params.push(v);
    }
  });
  return { sql, params };
}

const rawCalls = (b: Built, table: string) =>
  (b.prisma.$queryRaw.mock.calls as unknown[][])
    .map((c) => flatten(c[0] as string[], c.slice(1)))
    .filter((q) => q.sql.includes(table));

const lockKeys = (b: Built) =>
  (b.prisma.$executeRaw.mock.calls as unknown[][]).map((c) => String(c[1]));

/** Dựng khung cho đợt CẮT: danh sách đợt trong bộ nhớ + `$queryRaw` giả lập điều kiện SQL chọn đợt mở. */
function buildCut(initial: BundleState[] = []) {
  const world = newWorld();
  const b = build(world);
  const bundles = [...initial];
  // findUnique / findUniqueOrThrow của khung chỉ biết đợt có trong world.bundles.
  for (const x of initial) world.bundles.set(x.id, { status: CutBundleStatus.CUTTING });
  const joined: bigint[] = [];
  let nextId = 70n;
  b.prisma.$queryRaw.mockImplementation((strings: TemplateStringsArray, ...vals: unknown[]) => {
    const { sql, params } = flatten(strings, vals);
    if (sql.includes('production_orders')) return Promise.resolve([{ floorStage: 'ACTIVE' }]);
    if (!sql.includes('cut_bundles')) return Promise.resolve([]);
    const reporter = params.find((p): p is string => typeof p === 'string');
    const wantsTeam = /"isTeam"\s*=\s*true/i.test(sql);
    const wantsPrivate = /"isTeam"\s*=\s*false/i.test(sql);
    const byPerson = /"openedById"\s*=/.test(sql);
    return Promise.resolve(
      bundles
        .filter((x) => (wantsTeam ? x.isTeam : wantsPrivate ? !x.isTeam : true))
        .filter((x) => (byPerson ? x.openedById === reporter || x.openedById === null : true))
        .map((x) => ({ id: x.id, openedById: x.openedById, createdAt: new Date() })),
    );
  });
  b.prisma.cutBundle.create.mockImplementation(
    (a: { data: { openedById: string; isTeam?: boolean } }) => {
      const x = { id: nextId++, openedById: a.data.openedById, isTeam: a.data.isTeam ?? false };
      bundles.push(x);
      world.bundles.set(x.id, { status: CutBundleStatus.CUTTING });
      return Promise.resolve({ id: x.id });
    },
  );
  b.prisma.cutPatternSegment.upsert.mockImplementation(
    (a: { where: { cutBundleId_segmentSpecId: { cutBundleId: bigint } } }) => {
      joined.push(a.where.cutBundleId_segmentSpecId.cutBundleId);
      return Promise.resolve({});
    },
  );
  b.prisma.cutBundle.update = jest.fn().mockResolvedValue({});
  return { ...b, bundles, joined };
}

type RecordCutFn = (
  id: string,
  dto: { productionOrderId: string; segments: { segmentSpecId: string; qty: number }[] },
  reportedById: string,
  idempotencyKey?: string | null,
  ctx?: { workstationId?: bigint },
  actor?: FloorActor,
) => Promise<unknown>;
const cut = (b: Built, qty: number, by: string, actor?: FloorActor) =>
  (b.service.recordCutBatch as unknown as RecordCutFn).call(
    b.service,
    '100',
    { productionOrderId: '1', segments: [{ segmentSpecId: SPEC.toString(), qty }] },
    by,
    undefined,
    CTX,
    actor,
  );

type RecordStepFn = (
  productionInvoiceId: string,
  dto: {
    materialId: string;
    step: ProcessStep;
    productionOrderId: string;
    segments: { segmentSpecId: string; qty: number }[];
  },
  reportedById: string,
  idempotencyKey?: string | null,
  ctx?: { workstationId?: bigint },
  actor?: FloorActor,
) => Promise<unknown>;
const step = (b: Built, qty: number, by: string, actor?: FloorActor) =>
  (b.service.recordStepBatch as unknown as RecordStepFn).call(
    b.service,
    '1',
    {
      materialId: MAT.toString(),
      step: ProcessStep.UON,
      productionOrderId: '1',
      segments: [{ segmentSpecId: SPEC.toString(), qty }],
    },
    by,
    undefined,
    CTX,
    actor,
  );

type DataOf = { data: Record<string, unknown> };
const dataOfCall = (m: jest.Mock, i = 0) => (m.mock.calls as DataOf[][])[i][0].data;

describe('UB3 steel-issues Gói 2: đợt cắt cả tổ (AC1, AC10, AC17, AC21, AC22)', () => {
  it('AC10: thống kê nhập thay -> đợt cắt isTeam, người mở = người nhập; sổ: workerId = công nhân, reportedById = người nhập, đúng máy', async () => {
    const b = buildCut();
    await cut(b, 6, 'tk-gop', team('tk-gop', 'cn-a1'));
    expect(b.prisma.cutBundle.create).toHaveBeenCalledTimes(1);
    const bundle = dataOfCall(b.prisma.cutBundle.create);
    expect(bundle.isTeam).toBe(true);
    expect(bundle.openedById).toBe('tk-gop');
    const rep = dataOfCall(b.prisma.floorReport.create);
    expect(rep.workerId).toBe('cn-a1');
    expect(rep.reportedById).toBe('tk-gop');
    expect(rep.workstationId).toBe(7n);
  });

  it('AC1: công nhân tự báo (không actor) -> đợt riêng, sổ có workerId = chính người báo', async () => {
    const b = buildCut();
    await cut(b, 6, 'cn-1');
    expect(dataOfCall(b.prisma.cutBundle.create).isTeam).not.toBe(true);
    expect(dataOfCall(b.prisma.cutBundle.create).openedById).toBe('cn-1');
    const rep = dataOfCall(b.prisma.floorReport.create);
    expect(rep.workerId).toBe('cn-1');
    expect(rep.reportedById).toBe('cn-1');
  });

  it('AC17: khoá đợt cả tổ là `cut-report:{lô}:{SKU}:team` (không theo người), lấy SAU cut-cap', async () => {
    const b = buildCut();
    await cut(b, 6, 'tk-gop', team('tk-gop', 'cn-a1'));
    const keys = lockKeys(b);
    expect(keys).toContain('cut-report:100:1:team');
    expect(keys).not.toContain('cut-report:100:1:tk-gop');
    expect(keys.indexOf('cut-report:100:1:team')).toBeGreaterThan(
      keys.findIndex((k) => k.startsWith('cut-cap:')),
    );
  });

  it('AC1 (hồi quy): đường riêng vẫn khoá theo người `cut-report:{lô}:{SKU}:{người}`', async () => {
    const b = buildCut();
    await cut(b, 6, 'cn-1');
    expect(lockKeys(b)).toContain('cut-report:100:1:cn-1');
  });

  it('AC17: truy vấn đợt mở của ĐƯỜNG CẢ TỔ chỉ lấy đợt isTeam và KHÔNG lọc theo người nhập', async () => {
    const b = buildCut();
    await cut(b, 6, 'tk-gop', team('tk-gop', 'cn-a1'));
    const [q] = rawCalls(b, 'cut_bundles');
    expect(q.sql).toMatch(/"isTeam"\s*=\s*true/i);
    expect(q.params).not.toContain('tk-gop');
  });

  it('AC21: truy vấn đợt mở của ĐƯỜNG RIÊNG chỉ lấy đợt isTeam = false (và vẫn lọc theo người)', async () => {
    const b = buildCut();
    await cut(b, 6, 'cn-1');
    const [q] = rawCalls(b, 'cut_bundles');
    expect(q.sql).toMatch(/"isTeam"\s*=\s*false/i);
    expect(q.params).toContain('cn-1');
  });

  it('AC17: A1 do TK gộp nhập rồi A2 do TK thứ hai nhập (cùng lô + SKU) -> ĐÚNG 1 đợt cả tổ, cả 2 lần cộng vào đó', async () => {
    const b = buildCut();
    await cut(b, 6, 'tk-gop', team('tk-gop', 'cn-a1'));
    await cut(b, 4, 'tkp2', team('tkp2', 'cn-a2'));
    expect(b.bundles).toHaveLength(1);
    expect(b.bundles[0]).toMatchObject({ isTeam: true, openedById: 'tk-gop' });
    expect(b.joined).toEqual([b.bundles[0].id]);
    const workers = (b.prisma.floorReport.create.mock.calls as DataOf[][]).map((c) => [
      c[0].data.workerId,
      c[0].data.reportedById,
    ]);
    expect(workers).toEqual([
      ['cn-a1', 'tk-gop'],
      ['cn-a2', 'tkp2'],
    ]);
  });

  it('AC21: đợt RIÊNG đang mở của A1 (xưởng tắt lúc trước) -> nhập thay cho A1 mở đợt cả tổ MỚI, đợt riêng không nhận số', async () => {
    const b = buildCut([{ id: 60n, openedById: 'cn-a1', isTeam: false }]);
    await cut(b, 4, 'tk-gop', team('tk-gop', 'cn-a1'));
    expect(b.bundles).toHaveLength(2);
    expect(b.bundles.find((x) => x.id === 60n)).toMatchObject({ isTeam: false });
    expect(b.bundles.find((x) => x.id !== 60n)).toMatchObject({ isTeam: true });
    expect(b.joined).not.toContain(60n);
  });

  it('AC22: đợt CẢ TỔ đang mở (cùng tài khoản mở) -> công nhân tự báo (xưởng tắt lại) mở đợt riêng MỚI, không "nhận" đợt cả tổ', async () => {
    // Cùng openedById để chỉ còn cờ isTeam phân biệt 2 đường.
    const b = buildCut([{ id: 61n, openedById: 'cn-a1', isTeam: true }]);
    await cut(b, 3, 'cn-a1');
    expect(b.bundles).toHaveLength(2);
    expect(b.bundles.find((x) => x.id === 61n)).toMatchObject({ isTeam: true });
    expect(b.joined).not.toContain(61n);
    expect(b.bundles.find((x) => x.id !== 61n)).toMatchObject({ isTeam: false });
  });

  it('AC22: đợt cả tổ không bị "nhận" như đợt cũ openedById NULL (không cập nhật người mở)', async () => {
    const b = buildCut([{ id: 62n, openedById: null, isTeam: true }]);
    await cut(b, 3, 'tk-gop', team('tk-gop', 'cn-a1'));
    expect(b.prisma.cutBundle.update).not.toHaveBeenCalled();
  });
});

describe('UB3 steel-issues Gói 2: công đoạn phụ (recordStepBatch) cả tổ (AC1, AC18)', () => {
  const stepWorld = () => {
    const b = build(newWorld({ cut: [{ qty: 50, order: SKU_A }] }));
    b.prisma.stepBatch.create = jest.fn().mockResolvedValue({ id: 900n });
    b.prisma.stepBatch.findUniqueOrThrow = jest.fn().mockResolvedValue({
      id: 900n,
      step: ProcessStep.UON,
      segments: [{ segmentSpecId: SPEC, qty: 5, segmentSpec: { cutLengthMm: decimal(355) } }],
    });
    return b;
  };

  it('AC18: thống kê nhập Uốn cho A1 -> lần báo cả tổ (isTeam), sổ: workerId = A1, reportedById = người nhập, đúng máy', async () => {
    const b = stepWorld();
    await step(b, 5, 'tk-gop', team('tk-gop', 'cn-a1'));
    expect(dataOfCall(b.prisma.stepBatch.create).isTeam).toBe(true);
    const rep = dataOfCall(b.prisma.floorReport.create);
    expect(rep.workerId).toBe('cn-a1');
    expect(rep.reportedById).toBe('tk-gop');
    expect(rep.workstationId).toBe(7n);
  });

  it('AC1: công nhân tự báo Uốn -> lần báo riêng, workerId = chính người báo', async () => {
    const b = stepWorld();
    await step(b, 5, 'cn-1');
    expect(dataOfCall(b.prisma.stepBatch.create).isTeam).not.toBe(true);
    expect(dataOfCall(b.prisma.stepBatch.create).reportedById).toBe('cn-1');
    expect(dataOfCall(b.prisma.floorReport.create).workerId).toBe('cn-1');
  });

  it('AC18 (hồi quy): khoá công đoạn phụ vẫn là step-batch:{PI}:{sắt}:{công đoạn}:{SKU} cho cả 2 đường', async () => {
    const a = stepWorld();
    await step(a, 5, 'tk-gop', team('tk-gop', 'cn-a1'));
    expect(lockKeys(a)).toContain('step-batch:1:30:UON:1');
    const c = stepWorld();
    await step(c, 5, 'cn-1');
    expect(lockKeys(c)).toContain('step-batch:1:30:UON:1');
  });
});

describe('UB3 steel-issues Gói 2: submitStepBundle - KCS chốt nhóm công đoạn phụ (AC18)', () => {
  const closeWorld = () => {
    const b = build(newWorld());
    b.prisma.$queryRaw.mockImplementation((strings: TemplateStringsArray) => {
      const sql = strings.join('');
      if (sql.includes('production_orders')) return Promise.resolve([{ floorStage: 'ACTIVE' }]);
      if (sql.includes('step_batches')) return Promise.resolve([{ id: 11n }, { id: 12n }]);
      return Promise.resolve([]);
    });
    b.prisma.stepBatch.findMany.mockResolvedValue([
      {
        id: 11n,
        step: ProcessStep.UON,
        segments: [{ segmentSpecId: SPEC, qty: 5, segmentSpec: { cutLengthMm: decimal(355) } }],
      },
      {
        id: 12n,
        step: ProcessStep.UON,
        segments: [{ segmentSpecId: SPEC, qty: 3, segmentSpec: { cutLengthMm: decimal(355) } }],
      },
    ]);
    return b;
  };
  type CloseFn = (
    pi: string,
    material: string,
    step: ProcessStep,
    submittedById: string,
    orderId: string,
    worker?: { id: string | null },
    opts?: { gateLabel?: string; allowCancelled?: boolean; isTeam?: boolean },
  ) => Promise<unknown>;
  const close = (
    b: Built,
    worker?: { id: string | null },
    opts: { isTeam?: boolean } = {},
  ): Promise<unknown> =>
    (b.service.submitStepBundle as unknown as CloseFn).call(
      b.service,
      '1',
      MAT.toString(),
      ProcessStep.UON,
      'kcs-1',
      '1',
      worker,
      { gateLabel: 'chốt để chấm', allowCancelled: true, ...opts },
    );

  it('AC18: KCS chốt nhóm CẢ TỔ (không gửi người làm) -> gom đủ 2 lần nhập của 2 công nhân, tạo 1 step_bundle isTeam, không báo "không còn lần báo nào"', async () => {
    const b = closeWorld();
    const res = (await close(b, undefined, { isTeam: true })) as {
      segments: { qty: number }[];
    };
    const [q] = rawCalls(b, 'step_batches');
    expect(q.sql).toMatch(/"isTeam"\s*=\s*true/i);
    expect(q.sql).not.toMatch(/"reportedById"/);
    expect(dataOfCall(b.prisma.stepBundle.create).isTeam).toBe(true);
    expect(b.prisma.stepBatch.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: [11n, 12n] }, stepBundleId: null } }),
    );
    expect(res.segments.reduce((t, s) => t + s.qty, 0)).toBe(8);
  });

  it('AC18 (ca trộn): KCS chốt nhóm RIÊNG của A1 chỉ gom lần báo isTeam = false của A1, không nuốt lần báo cả tổ', async () => {
    const b = closeWorld();
    await close(b, { id: 'cn-a1' });
    const [q] = rawCalls(b, 'step_batches');
    expect(q.sql).toMatch(/"isTeam"\s*=\s*false/i);
    expect(q.params).toContain('cn-a1');
    expect(dataOfCall(b.prisma.stepBundle.create).isTeam).not.toBe(true);
  });

  it('AC18 (ca trộn): KCS chốt dòng cũ chưa biết người ({ id: null }) vẫn chỉ lấy dòng riêng chưa gắn người, không lấy lần báo cả tổ', async () => {
    const b = closeWorld();
    await close(b, { id: null });
    const [q] = rawCalls(b, 'step_batches');
    expect(q.sql).toMatch(/"isTeam"\s*=\s*false/i);
    expect(q.sql).toMatch(/"reportedById"\s+IS NULL/i);
  });
});
