import { ConfigService } from '@nestjs/config';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { AppConfig } from '../../config/configuration';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { CuttingProposalsService } from './cutting-proposals.service';
import { SolverClientService } from './solver-client.service';

/**
 * Lỗi Q3 (review QLSX 17/12/2026), đường LƯU: bộ giải trả pieces_breakdown có phần tử count = 0
 * -> không được ghi thành dòng CuttingProposalPatternSegment (countPerBar = 0) - bảng Chia máy cắt
 * đọc từ đó và in "600×0".
 */
describe('Q3 - lưu kiểu cắt: không ghi đoạn có count = 0', () => {
  const mockDecimal = (n: number) => ({
    toNumber: () => n,
    valueOf: () => n,
    toString: () => String(n),
  });

  const systemConfig = {
    solverStockLengths: [5850, 6000],
    solverTrimStartMm: 10,
    solverBladeWidthMm: mockDecimal(1.0),
    solverMaxWastePercentage: mockDecimal(1.0),
    solverMaxSurplus: 10,
    solverMinLengthMm: 5000,
    solverMaxLengthMm: 6000,
    solverLengthStepMm: 10,
    solverTimeLimitSeconds: 20,
    solverAllowCustomLength: true,
    solverMachine: 'laser',
    solverMctdBladeWidthMm: mockDecimal(2.5),
    solverMctdTrimStartMm: 10,
    solverBundleFactors: [14, 16, 18, 20],
    solverMaxManualCuts: 5,
    solverMaxSizesPerPattern: 5,
    solverLaserMinTailMm: 100,
    solverMergeWindowDays: 5,
    solverMaxSizesPerBarByWorkshop: {},
    solverMachineByWorkshop: {},
    solverBundleFactorsBySpec: {},
    solverMergeMaxSkus: 5,
  };

  // Hai cỡ đoạn của cùng 1 loại sắt (200): 660 (spec 100) và 840 (spec 101).
  const pieceBomRows = [
    {
      pieceId: 10n,
      segmentSpecId: 100n,
      qtyPerPiece: 1,
      piece: { name: 'chân bàn' },
      segmentSpec: { materialId: 200n, cutLengthMm: mockDecimal(660) },
    },
    {
      pieceId: 10n,
      segmentSpecId: 101n,
      qtyPerPiece: 1,
      piece: { name: 'chân bàn' },
      segmentSpec: { materialId: 200n, cutLengthMm: mockDecimal(840) },
    },
  ];

  const build = (breakdown: Array<{ size: number; count: number }>) => {
    const prisma = {
      cuttingProposal: {
        findUnique: jest.fn(),
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ productionOrderId: 1n, productionInvoiceId: null }),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      cuttingProposalLine: {
        create: jest.fn().mockResolvedValue({ id: 50n }),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
      },
      cuttingProposalItem: { findMany: jest.fn().mockResolvedValue([]), deleteMany: jest.fn() },
      cuttingPlanCoverage: { create: jest.fn(), update: jest.fn(), findUnique: jest.fn() },
      steelReturn: { findMany: jest.fn().mockResolvedValue([]) },
      cuttingProposalPattern: {
        createManyAndReturn: jest.fn(({ data }: { data: unknown[] }) =>
          Promise.resolve(data.map((_, i) => ({ id: 500n + BigInt(i) }))),
        ),
        findMany: jest.fn().mockResolvedValue([]),
      },
      cuttingProposalPatternSegment: { createMany: jest.fn() },
      purchaseProposal: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 900n }),
        update: jest.fn(),
        findUnique: jest.fn().mockResolvedValue(null),
      },
      purchaseProposalItem: {
        findMany: jest.fn().mockResolvedValue([{ status: 'NEW' }]),
        update: jest.fn(),
        create: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
      },
      productionOrder: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 1n,
          poNumber: 'PO-31-1',
          bomRevisionId: 5n,
          quantity: 500,
          productionInvoiceItem: { salesOrder: { orderCode: 'PO-31' } },
        }),
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue({ poNumber: 'PO-31-1' }),
        count: jest.fn().mockResolvedValue(0),
      },
      productionInvoice: {
        findUniqueOrThrow: jest.fn(),
        findUnique: jest.fn().mockResolvedValue({ code: 'PI-2026-020', isMerged: true }),
      },
      systemConfig: { findUniqueOrThrow: jest.fn().mockResolvedValue(systemConfig) },
      pieceBom: { findMany: jest.fn().mockResolvedValue(pieceBomRows) },
      bomPiece: { findMany: jest.fn().mockResolvedValue([{ pieceId: 10n, qtyPerUnit: 4 }]) },
      material: { findMany: jest.fn().mockResolvedValue([]) },
      productionInvoiceItem: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(2),
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn(),
      },
      bomRevision: { findMany: jest.fn().mockResolvedValue([]) },
      warehouse: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 800n }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      workshop: { findUnique: jest.fn().mockResolvedValue(null) },
      stockQuant: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      segmentReservationLog: { findMany: jest.fn().mockResolvedValue([]) },
      segmentSpec: { findMany: jest.fn().mockResolvedValue([]) },
      stockReservation: { findMany: jest.fn().mockResolvedValue([]) },
      warehouseTransferReservation: { findMany: jest.fn().mockResolvedValue([]) },
      $queryRaw: jest.fn((strings: TemplateStringsArray) => {
        const sql = Array.isArray(strings) ? strings.join('') : String(strings);
        if (sql.includes('cutting_plan_coverage')) return Promise.resolve([]);
        if (sql.includes('cutting_proposals')) return Promise.resolve([{ status: 'DRAFT' }]);
        return Promise.resolve([{ qty: { toNumber: () => 0 } }]);
      }),
      $executeRaw: jest.fn().mockResolvedValue(0),
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation((cb: (tx: unknown) => unknown) => cb(prisma));
    const solverClient = {
      propose: jest.fn().mockResolvedValue({
        status: 'success',
        summary: { total_bars_all: 10, total_waste_mm: 100, waste_percentage: 0.5 },
        purchase_plan: [
          {
            material: '200',
            feasible: true,
            best_stock_length: 6000,
            total_bars: 10,
            cutting_patterns: [{ pattern_id: 1, bars: 10, pieces_breakdown: breakdown }],
          },
        ],
      }),
      isBusyWithMainSolve: jest.fn().mockReturnValue(false),
    };
    const service = new CuttingProposalsService(
      prisma as unknown as PrismaServiceType,
      solverClient as unknown as SolverClientService,
      { get: jest.fn() } as unknown as ConfigService<AppConfig, true>,
      {
        reserve: jest.fn(),
        getAvailableQty: jest.fn(),
        releaseByRef: jest.fn(),
      } as unknown as StockReservationsService,
      {
        emit: jest.fn(),
        resolve: jest.fn().mockResolvedValue(undefined),
        resolveByDedupeKey: jest.fn().mockResolvedValue(undefined),
      } as unknown as NotificationsService,
      {
        publishEntityChanged: jest.fn(),
        publishNotificationCreated: jest.fn(),
      } as unknown as RealtimeService,
    );
    return { service, prisma };
  };

  const run = (service: CuttingProposalsService) => {
    const priv = service as unknown as {
      runSolverAndSave: (p: bigint, buildJob: () => Promise<unknown>) => Promise<void>;
      buildOrderJob: (o: bigint) => Promise<unknown>;
    };
    return priv.runSolverAndSave(2n, () => priv.buildOrderJob(1n));
  };

  it('Q3/lưu: pieces_breakdown có {840, count 0} -> createMany chỉ có đoạn 660, không có dòng countPerBar = 0', async () => {
    const { service, prisma } = build([
      { size: 660, count: 9 },
      { size: 840, count: 0 },
    ]);

    await run(service);

    const calls = prisma.cuttingProposalPatternSegment.createMany.mock.calls as unknown as [
      { data: Array<{ segmentSpecId: bigint; countPerBar: number }> },
    ][];
    const rows = calls.flatMap((c) => c[0].data);
    // Đoạn thật vẫn được ghi (nếu không, test này không chứng minh gì về việc lọc).
    expect(rows.map((r) => [r.segmentSpecId, r.countPerBar])).toContainEqual([100n, 9]);
    expect(rows.filter((r) => r.countPerBar <= 0)).toEqual([]);
  });
});
