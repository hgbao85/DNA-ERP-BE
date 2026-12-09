import { BadRequestException, Logger } from '@nestjs/common';
import { FloorReportKind, MfgStage, ProcessStep } from '../../generated/prisma/client';
import type { FloorActor } from '../floor/floor-actor';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { MaterialYieldIssuesService } from '../material-yield-issues/material-yield-issues.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ProductionBatchesService } from './production-batches.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { SegmentStockService } from '../segment-stock/segment-stock.service';

/**
 * UB4 (QA, Gói 2 - thống kê nhập thay công nhân, 08/12/2026) - lô mảnh cả tổ + nhập tay có người làm + `create()` ở xưởng bật.
 * AC1 (tự báo: người làm = người báo), AC19 (lô mảnh cả tổ), AC21 / AC22 (đợt riêng và đợt cả tổ không lấy nhau),
 * AC24 (pat có người làm, xưởng bật thiếu người làm -> 400), AC25 (Lưu đợt mảnh vật tư TP cả tổ), Q5 (`create()` ở xưởng bật -> 400).
 *
 * Sổ dữ liệu (lô mảnh, sổ báo) là bộ nhớ có trạng thái; `findFirst` của lô lọc theo ĐIỀU KIỆN where (status / reportedById / isTeam) -
 * nên test nói về hành vi "bao nhiêu lô, của ai, cộng bao nhiêu", không đếm số lần gọi mock.
 *
 * Kiểu "hợp đồng" (kế hoạch 2.2): tham số `actor` ở CUỐI hàm báo là mới (Q2) - ép kiểu MỘT chỗ (callRecord / callPat) để biên dịch trên nền.
 */

interface BatchState {
  id: bigint;
  status: 'OPEN' | 'AWAITING_QC' | 'QC_DONE';
  reportedQty: number;
  reportedById: string;
  isTeam: boolean;
  stage: MfgStage;
  pieceId: bigint;
}
interface ReportRow {
  kind: FloorReportKind;
  reportedById: string;
  workerId: string | null | undefined;
  productionBatchId: bigint | undefined;
}

const ORDER_ID = 1n;
const PIECE = { id: 40n, code: 'MANH-TUA', name: 'Mảnh tựa' };
const order = {
  id: ORDER_ID,
  poNumber: 'PO-31-1',
  bomRevisionId: 5n,
  quantity: 10,
  productionInvoiceItemId: 20n,
  mfgProduct: { name: 'SP-1', factoryCode: 'SKU-1' },
  productionInvoiceItem: { productionInvoiceId: 500n, salesOrder: { orderCode: 'PO-31' } },
};
type MockGroup = Record<string, jest.Mock>;

const worker = (id: string) => ({
  id,
  username: id,
  firstName: id,
  lastName: 'Họ',
  isActive: true,
  deletedAt: null,
  lockedUntil: null,
  mfgRole: 'PHOI',
  workshopId: 1n,
  statsStages: [],
});

function build(opts: { workshopEnabled?: boolean; phoiPiece?: boolean } = {}) {
  const state = {
    batches: [] as BatchState[],
    reports: [] as ReportRow[],
    pieceSteps: [] as Record<string, unknown>[],
    workshopEnabled: opts.workshopEnabled ?? false,
  };
  let seq = 700n;
  const rowOf = (b: BatchState) => ({
    ...b,
    idempotencyKey: null,
    reportedAt: new Date(),
    productionOrderId: ORDER_ID,
    productionOrder: order,
    piece: PIECE,
  });
  const prisma = {} as Record<string, MockGroup | jest.Mock>;
  prisma.productionBatch = {
    findUnique: jest.fn().mockImplementation((a: { where: { id?: bigint } }) => {
      const b = state.batches.find((x) => x.id === a.where.id);
      return Promise.resolve(b ? rowOf(b) : null);
    }),
    findUniqueOrThrow: jest.fn().mockImplementation((a: { where: { id: bigint } }) => {
      const b = state.batches.find((x) => x.id === a.where.id)!;
      return Promise.resolve(rowOf(b));
    }),
    // Lọc theo ĐIỀU KIỆN: field nào where không nhắc tới thì không lọc (đường cũ không biết isTeam).
    findFirst: jest
      .fn()
      .mockImplementation(
        (a: { where: { status?: string; reportedById?: string; isTeam?: boolean } }) =>
          Promise.resolve(
            state.batches.find(
              (b) =>
                (a.where.status === undefined || b.status === a.where.status) &&
                (a.where.reportedById === undefined || b.reportedById === a.where.reportedById) &&
                (a.where.isTeam === undefined || b.isTeam === a.where.isTeam),
            ) ?? null,
          ).then((b) => (b ? rowOf(b) : null)),
      ),
    findMany: jest.fn().mockResolvedValue([]),
    aggregate: jest.fn().mockImplementation(() =>
      Promise.resolve({
        _sum: { reportedQty: state.batches.reduce((t, b) => t + b.reportedQty, 0) || null },
      }),
    ),
    create: jest.fn().mockImplementation(
      (a: {
        data: {
          stage: MfgStage;
          reportedQty: number;
          reportedById: string;
          isTeam?: boolean;
          status?: BatchState['status'];
        };
      }) => {
        const b: BatchState = {
          id: ++seq,
          status: a.data.status ?? 'AWAITING_QC',
          reportedQty: a.data.reportedQty,
          reportedById: a.data.reportedById,
          isTeam: a.data.isTeam ?? false,
          stage: a.data.stage,
          pieceId: 40n,
        };
        state.batches.push(b);
        return Promise.resolve(rowOf(b));
      },
    ),
    update: jest
      .fn()
      .mockImplementation((a: { where: { id: bigint }; data: { reportedQty: number } }) => {
        const b = state.batches.find((x) => x.id === a.where.id)!;
        b.reportedQty = a.data.reportedQty;
        return Promise.resolve(rowOf(b));
      }),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  } as MockGroup;
  prisma.productionOrder = {
    findUnique: jest.fn().mockResolvedValue(order),
    findFirst: jest.fn().mockResolvedValue({ id: 9n }),
    findMany: jest.fn().mockResolvedValue([order]),
  };
  const piItem = { id: 20n, productionInvoiceId: 500n, workshopId: 1n };
  prisma.productionInvoiceItem = {
    findUniqueOrThrow: jest.fn().mockResolvedValue(piItem),
    findUnique: jest.fn().mockResolvedValue(piItem),
    findFirst: jest.fn().mockResolvedValue(piItem),
    findMany: jest.fn().mockResolvedValue([piItem]),
  };
  prisma.bomPiece = {
    findUnique: jest.fn().mockResolvedValue({
      id: 1n,
      bomRevisionId: 5n,
      pieceId: 40n,
      qtyPerUnit: 24,
      // Mảnh vật tư TP đi tổ Phôi (không qua Hàn / Sơn) khi phoiPiece; mảnh thường đi Hàn / Sơn.
      needsHan: !opts.phoiPiece,
      needsSon: !opts.phoiPiece,
    }),
    findMany: jest.fn().mockResolvedValue([]),
    findFirst: jest.fn().mockResolvedValue({ qtyPerUnit: 24 }),
  };
  prisma.pieceBom = { findMany: jest.fn().mockResolvedValue([]) };
  prisma.pieceMaterialYield = {
    findUnique: jest.fn().mockResolvedValue(null),
    findFirst: jest.fn().mockResolvedValue(null),
    findMany: jest.fn().mockResolvedValue([]),
  };
  prisma.pieceStepBatch = {
    findUnique: jest.fn().mockResolvedValue(null),
    aggregate: jest.fn().mockResolvedValue({ _sum: { qty: null } }),
    groupBy: jest.fn().mockResolvedValue([]),
    create: jest.fn().mockImplementation((a: { data: Record<string, unknown> }) => {
      state.pieceSteps.push(a.data);
      return Promise.resolve({
        id: 1n,
        productionOrderId: ORDER_ID,
        pieceId: 40n,
        step: a.data.step,
        qty: a.data.qty,
        reportedById: a.data.reportedById,
        workerId: a.data.workerId ?? null,
        reportedAt: new Date(),
      });
    }),
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  };
  prisma.pieceStepBundle = {
    findUnique: jest.fn().mockResolvedValue(null),
    groupBy: jest.fn().mockResolvedValue([]),
    create: jest.fn(),
    findMany: jest.fn().mockResolvedValue([]),
  };
  prisma.qcReview = {
    findMany: jest.fn().mockResolvedValue([]),
    aggregate: jest.fn().mockResolvedValue({ _sum: { failedQty: 0, shortQty: null } }),
  };
  prisma.materialYieldRecipe = { findMany: jest.fn().mockResolvedValue([]) };
  prisma.pieceMaterialItem = { findMany: jest.fn().mockResolvedValue([]) };
  prisma.materialYieldStepBundle = { findMany: jest.fn().mockResolvedValue([]) };
  prisma.materialYieldStepBatch = { groupBy: jest.fn().mockResolvedValue([]) };
  prisma.warehouseTransferPieceItem = { findMany: jest.fn().mockResolvedValue([]) };
  prisma.stockQuant = { findMany: jest.fn().mockResolvedValue([]) };
  prisma.piece = { findUnique: jest.fn().mockResolvedValue(PIECE) };
  prisma.segmentOverage = {
    findUnique: jest.fn().mockResolvedValue(null),
    findFirst: jest.fn().mockResolvedValue(null),
    findMany: jest.fn().mockResolvedValue([]),
    create: jest.fn().mockResolvedValue({}),
  };
  prisma.stockLedger = {
    findMany: jest.fn().mockResolvedValue([]),
    findFirst: jest.fn().mockResolvedValue(null),
  };
  prisma.warehouse = {
    findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 90n, code: 'phoi-son-han' }),
    findUnique: jest.fn().mockResolvedValue({ id: 90n, code: 'phoi-son-han', workshopId: 1n }),
    findFirst: jest.fn().mockResolvedValue({ id: 95n, code: 'phoi-son-han-phoi-pha' }),
  };
  // Công tắc "thống kê nhập thay" của xưởng 1 (Phú An) - đổi bằng state.workshopEnabled giữa các lần gọi.
  prisma.workshop = {
    findUnique: jest.fn().mockImplementation(() =>
      Promise.resolve({
        id: 1n,
        name: 'Phú An',
        isActive: true,
        paintWorkshopId: null,
        statsEntryEnabled: state.workshopEnabled,
      }),
    ),
    findFirst: jest.fn().mockResolvedValue({ id: 1n }),
    findMany: jest.fn().mockImplementation(() =>
      Promise.resolve([
        {
          id: 1n,
          name: 'Phú An',
          paintWorkshopId: null,
          statsEntryEnabled: state.workshopEnabled,
        },
      ]),
    ),
  };
  const userRow = (id: string) => worker(id);
  prisma.user = {
    findUnique: jest
      .fn()
      .mockImplementation((a: { where: { id: string } }) => Promise.resolve(userRow(a.where.id))),
    findFirst: jest.fn().mockImplementation(() => Promise.resolve(userRow('cn-a1'))),
    findMany: jest.fn().mockImplementation(() => Promise.resolve([userRow('cn-a1')])),
  };
  prisma.floorReport = {
    create: jest.fn().mockImplementation((a: { data: Record<string, unknown> }) => {
      state.reports.push({
        kind: a.data.kind as FloorReportKind,
        reportedById: a.data.reportedById as string,
        workerId: a.data.workerId as string | null | undefined,
        productionBatchId: a.data.productionBatchId as bigint | undefined,
      });
      return Promise.resolve({ id: 900n + BigInt(state.reports.length), createdAt: new Date() });
    }),
    findUnique: jest.fn().mockResolvedValue(null),
  };
  prisma.$queryRaw = jest.fn(() => Promise.resolve([{ floorStage: 'ACTIVE' }]));
  prisma.$executeRaw = jest.fn().mockResolvedValue(undefined);
  prisma.$transaction = jest.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma)));

  const service = new ProductionBatchesService(
    prisma as unknown as PrismaServiceType,
    { postEntry: jest.fn().mockResolvedValue({}) } as unknown as StockLedgerService,
    { sumReceived: jest.fn().mockResolvedValue(100) } as unknown as MaterialYieldIssuesService,
    {
      emit: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue(undefined),
    } as unknown as NotificationsService,
    {
      publishEntityChanged: jest.fn(),
      publishNotificationCreated: jest.fn(),
    } as unknown as RealtimeService,
    { consumeForOrder: jest.fn() } as unknown as SegmentStockService,
  );
  return { prisma, state, service };
}

type Built = ReturnType<typeof build>;

/** Hợp đồng Q2: `recordProductionBatch(..., idempotencyKey, ctx, actor?)`. Ép kiểu MỘT chỗ. */
type RecordFn = (
  productionOrderId: string,
  dto: { pieceId: string; qty: number; stage: MfgStage },
  reportedById: string,
  callerMfgRole: string | null,
  idempotencyKey?: string | null,
  ctx?: { workstationId?: bigint },
  actor?: FloorActor,
) => Promise<unknown>;
const callRecord = (
  b: Built,
  qty: number,
  by: string,
  extra: { ctx?: { workstationId?: bigint }; actor?: FloorActor } = {},
  stage: MfgStage = MfgStage.HAN,
) =>
  (b.service.recordProductionBatch as unknown as RecordFn).call(
    b.service,
    '1',
    { pieceId: '40', qty, stage },
    by,
    null,
    undefined,
    extra.ctx,
    extra.actor,
  );

/** Hợp đồng Q2: `recordPieceStepBatch(..., idempotencyKey, actor?)`. */
type PatFn = (
  productionOrderId: string,
  dto: { pieceId: string; step: ProcessStep; qty: number; stage: MfgStage },
  reportedById: string,
  callerMfgRole: string | null,
  idempotencyKey?: string,
  actor?: FloorActor,
) => Promise<unknown>;
const callPat = (b: Built, by: string, actor?: FloorActor) =>
  (b.service.recordPieceStepBatch as unknown as PatFn).call(
    b.service,
    '1',
    { pieceId: '40', step: ProcessStep.DAP, qty: 3, stage: MfgStage.PHOI },
    by,
    null,
    undefined,
    actor,
  );

const team = (enteredById: string, workerId: string): FloorActor => ({
  enteredById,
  workerId,
  viaStats: true,
});
const CTX = { workstationId: 7n };

async function errOf(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error('Lẽ ra phải ném lỗi');
}

describe('UB4 production-batches Gói 2: lô cả tổ, nhập tay có người làm, create() xưởng bật', () => {
  let warn: jest.SpyInstance;
  let log: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
    log.mockRestore();
  });

  describe('AC1: công nhân tự báo (không actor)', () => {
    it('AC1: tự báo -> dòng sổ có workerId = chính người báo, lô riêng (isTeam = false)', async () => {
      const b = build();
      await callRecord(b, 5, 'cn-h1', { ctx: CTX });
      expect(b.state.reports).toHaveLength(1);
      expect(b.state.reports[0].workerId).toBe('cn-h1');
      expect(b.state.reports[0].reportedById).toBe('cn-h1');
      expect(b.state.batches).toHaveLength(1);
      expect(b.state.batches[0].isTeam).toBe(false);
    });
  });

  describe('AC19: lô mảnh cả tổ', () => {
    it('AC19: H1 (nhập bởi TK gộp) rồi H2 (nhập bởi TK thứ hai) -> ĐÚNG 1 lô OPEN isTeam, tổng 8, người mở lô = người nhập đầu tiên', async () => {
      const b = build();
      await callRecord(b, 5, 'tk-gop', { ctx: CTX, actor: team('tk-gop', 'cn-h1') });
      await callRecord(b, 3, 'tkp2', { ctx: CTX, actor: team('tkp2', 'cn-h2') });
      expect(b.state.batches).toHaveLength(1);
      expect(b.state.batches[0]).toMatchObject({
        status: 'OPEN',
        isTeam: true,
        reportedQty: 8,
        reportedById: 'tk-gop',
      });
    });

    it('AC19: sổ ghi từng lần: người làm = công nhân, người nhập = tài khoản thống kê, cùng trỏ vào lô cả tổ', async () => {
      const b = build();
      await callRecord(b, 5, 'tk-gop', { ctx: CTX, actor: team('tk-gop', 'cn-h1') });
      await callRecord(b, 3, 'tkp2', { ctx: CTX, actor: team('tkp2', 'cn-h2') });
      expect(b.state.reports.map((r) => [r.workerId, r.reportedById])).toEqual([
        ['cn-h1', 'tk-gop'],
        ['cn-h2', 'tkp2'],
      ]);
      expect(new Set(b.state.reports.map((r) => r.productionBatchId)).size).toBe(1);
    });

    it('AC21: lô RIÊNG đang mở của H1 (dựng lúc xưởng tắt) không bị cộng khi thống kê nhập cho H1 -> lô cả tổ MỚI, lô riêng giữ nguyên số', async () => {
      const b = build();
      b.state.batches.push({
        id: 650n,
        status: 'OPEN',
        reportedQty: 2,
        reportedById: 'cn-h1',
        isTeam: false,
        stage: MfgStage.HAN,
        pieceId: 40n,
      });
      await callRecord(b, 4, 'tk-gop', { ctx: CTX, actor: team('tk-gop', 'cn-h1') });
      expect(b.state.batches).toHaveLength(2);
      expect(b.state.batches.find((x) => x.id === 650n)).toMatchObject({
        reportedQty: 2,
        isTeam: false,
      });
      expect(b.state.batches.find((x) => x.id !== 650n)).toMatchObject({
        reportedQty: 4,
        isTeam: true,
      });
    });

    it('AC22: lô CẢ TỔ đang mở (cùng tài khoản mở) -> công nhân tự báo (xưởng tắt lại) vào lô RIÊNG mới, không "nhận" lô cả tổ', async () => {
      const b = build();
      // Cùng reportedById để chỉ còn cờ isTeam phân biệt 2 đường (cô lập điều kiện lọc).
      b.state.batches.push({
        id: 651n,
        status: 'OPEN',
        reportedQty: 7,
        reportedById: 'cn-h1',
        isTeam: true,
        stage: MfgStage.HAN,
        pieceId: 40n,
      });
      await callRecord(b, 2, 'cn-h1', { ctx: CTX });
      expect(b.state.batches).toHaveLength(2);
      expect(b.state.batches.find((x) => x.id === 651n)).toMatchObject({
        reportedQty: 7,
        isTeam: true,
      });
      expect(b.state.batches.find((x) => x.id !== 651n)).toMatchObject({
        reportedQty: 2,
        isTeam: false,
      });
    });

    it('AC19 (hồi quy): lô riêng của 2 công nhân khác nhau vẫn là 2 lô (xưởng tắt)', async () => {
      const b = build();
      await callRecord(b, 5, 'cn-h1', { ctx: CTX });
      await callRecord(b, 3, 'cn-h2', { ctx: CTX });
      expect(b.state.batches.map((x) => [x.reportedById, x.reportedQty, x.isTeam])).toEqual([
        ['cn-h1', 5, false],
        ['cn-h2', 3, false],
      ]);
    });

    it('khoá (hồi quy): lô cả tổ vẫn lấy khoá production-batch-open đầu tiên', async () => {
      const b = build();
      await callRecord(b, 5, 'tk-gop', { ctx: CTX, actor: team('tk-gop', 'cn-h1') });
      const keys = (b.prisma.$executeRaw as jest.Mock).mock.calls.map((c: unknown[]) =>
        String(c[1]),
      );
      expect(keys[0]).toBe('production-batch-open:1:40:HAN');
    });
  });

  describe('Q5: create() ("Ghi nhận" cũ) ở xưởng bật', () => {
    const createDto = { pieceId: '40', stage: MfgStage.HAN, reportedQty: 4 };
    const callCreate = (b: Built) =>
      b.service.create('1', createDto, 'han-1', MfgStage.HAN, 'phoi-son-han');

    it('Q5: xưởng bật -> 400 "Xưởng {tên} đã chuyển sang thống kê nhập; dùng Lưu đợt", không ghi lô nào', async () => {
      const b = build({ workshopEnabled: true });
      const e = await errOf(callCreate(b));
      expect(e).toBeInstanceOf(BadRequestException);
      expect(e.message).toContain('Phú An');
      expect(e.message).toContain('thống kê nhập');
      expect(e.message).toContain('Lưu đợt');
      expect(b.state.batches).toHaveLength(0);
    });

    it('Q5 (hồi quy): xưởng tắt -> ghi nhận như hôm nay', async () => {
      const b = build({ workshopEnabled: false });
      await expect(callCreate(b)).resolves.toBeDefined();
      expect(b.state.batches).toHaveLength(1);
    });
  });

  describe('AC24: nhập tay pat (recordPieceStepBatch) có người làm', () => {
    const patYield = (b: Built) =>
      (b.prisma.pieceMaterialYield as MockGroup).findMany.mockResolvedValue([
        { materialId: 7n, processSteps: [ProcessStep.CAT, ProcessStep.DAP] },
      ]);

    it('AC24: TK gộp nhập cho công nhân A1 -> dòng pat có workerId = A1, reportedById = TK gộp', async () => {
      const b = build({ workshopEnabled: true });
      patYield(b);
      await callPat(b, 'tk-gop', team('tk-gop', 'cn-a1'));
      expect(b.state.pieceSteps).toHaveLength(1);
      expect(b.state.pieceSteps[0].workerId).toBe('cn-a1');
      expect(b.state.pieceSteps[0].reportedById).toBe('tk-gop');
    });

    it('AC24: xưởng bật mà không chọn công nhân -> 400 "Chọn công nhân đã làm", không ghi dòng nào', async () => {
      const b = build({ workshopEnabled: true });
      patYield(b);
      const e = await errOf(callPat(b, 'tk-gop'));
      expect(e).toBeInstanceOf(BadRequestException);
      expect(e.message).toContain('Chọn công nhân đã làm');
      expect(b.state.pieceSteps).toHaveLength(0);
    });

    it('AC28: xưởng TẮT, tài khoản tổ Phôi tự nhập -> 201, người làm = người nhập (không bắt chọn công nhân)', async () => {
      const b = build({ workshopEnabled: false });
      patYield(b);
      await callPat(b, 'phoi-1');
      expect(b.state.pieceSteps).toHaveLength(1);
      expect(b.state.pieceSteps[0].workerId).toBe('phoi-1');
      expect(b.state.pieceSteps[0].reportedById).toBe('phoi-1');
    });
  });

  describe('AC25: Lưu đợt mảnh vật tư TP (không qua máy) ở xưởng bật', () => {
    it('AC25: xưởng bật mà không chọn công nhân -> 400 "Chọn công nhân đã làm", không ghi lô / sổ', async () => {
      const b = build({ workshopEnabled: true, phoiPiece: true });
      const e = await errOf(callRecord(b, 4, 'tk-gop', {}, MfgStage.PHOI));
      expect(e).toBeInstanceOf(BadRequestException);
      expect(e.message).toContain('Chọn công nhân đã làm');
      expect(b.state.batches).toHaveLength(0);
      expect(b.state.reports).toHaveLength(0);
    });

    it('AC25: TK gộp lưu đợt cho A1 rồi A2 -> 1 lô OPEN cả tổ, sổ có workerId đúng từng lần', async () => {
      const b = build({ workshopEnabled: true, phoiPiece: true });
      await callRecord(b, 4, 'tk-gop', { actor: team('tk-gop', 'cn-a1') }, MfgStage.PHOI);
      await callRecord(b, 3, 'tk-gop', { actor: team('tk-gop', 'cn-a2') }, MfgStage.PHOI);
      expect(b.state.batches).toHaveLength(1);
      expect(b.state.batches[0]).toMatchObject({ isTeam: true, reportedQty: 7, status: 'OPEN' });
      expect(b.state.reports.map((r) => r.workerId)).toEqual(['cn-a1', 'cn-a2']);
    });

    it('AC28: xưởng TẮT, nhập tay không actor -> lô riêng, người làm = người nhập', async () => {
      const b = build({ workshopEnabled: false, phoiPiece: true });
      await callRecord(b, 4, 'phoi-1', {}, MfgStage.PHOI);
      expect(b.state.batches[0]).toMatchObject({ isTeam: false, reportedById: 'phoi-1' });
      expect(b.state.reports[0].workerId).toBe('phoi-1');
    });
  });
});
