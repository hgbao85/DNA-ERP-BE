import { ConfigService } from '@nestjs/config';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { AppConfig } from '../../config/configuration';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { CuttingProposalsService } from './cutting-proposals.service';
import { SolverClientService } from './solver-client.service';

/**
 * Lỗi Q1 (review QLSX 17/12/2026): các lượt ƯỚC TÍNH trước khi tính cắt (khối "Đợt đang chọn" =
 * getBatchFixOptions, và kiểm bù chip = getBatchCandidates deepVerify) với máy MC Tự động không gửi
 * số cây/bó RIÊNG theo loại sắt (`bundle_factors_by_material`) như lượt tính thật - loại sắt cần 7-12 cây
 * bị ước tính ép mua đủ 1 bó 14 cây (hao 14 %, 51 %) trong khi tính thật < 0,5 %.
 *
 * Hành vi mong muốn: mọi lần gọi bộ giải của 2 đường ước tính cho loại sắt có quy cách TRONG bảng
 * `solverBundleFactorsBySpec` đều kèm đúng hệ số của quy cách đó, y như lượt tính thật.
 */
describe('Q1 - ước tính (fix-options / kiểm bù) gửi số cây/bó theo loại sắt cho MC Tự động', () => {
  const MAT = 200n;
  // "Sắt hộp" + "20x40" -> mã quy cách H20-40 (steelSpecKey).
  const FACTORS_H20_40 = [7, 9];
  const BUNDLE_TABLE = { 'H20-40': FACTORS_H20_40, 'H30-60': [5, 6] };

  const mockDecimal = (n: number) => ({
    toNumber: () => n,
    valueOf: () => n,
    toString: () => String(n),
  });

  const baseConfig = {
    solverStockLengths: [6000],
    solverTrimStartMm: 10,
    solverBladeWidthMm: mockDecimal(1.0),
    solverMaxWastePercentage: mockDecimal(1.0),
    solverMaxSurplus: 10,
    solverMinLengthMm: 5000,
    solverMaxLengthMm: 6000,
    solverLengthStepMm: 10,
    solverMachine: 'laser',
    solverMctdBladeWidthMm: mockDecimal(2.5),
    solverMctdTrimStartMm: 10,
    solverBundleFactors: [14, 16, 18, 20],
    solverMaxManualCuts: 5,
    solverMaxSizesPerPattern: 5,
    solverMergeWindowDays: 10,
    solverMergeMaxSkus: 5,
    solverAllowCustomLength: true,
    solverBundleFactorsBySpec: BUNDLE_TABLE,
  };

  const mkItem = (over: Record<string, unknown>) => {
    const merged = {
      id: 1n,
      quantity: 20,
      prodApprovalStatus: 'WAITING_BOSS',
      materialDeadline: new Date('2026-08-20'),
      mfgProductId: 3n,
      mfgProduct: { factoryCode: 'J55', name: 'Bàn J55' },
      stages: [],
      productionInvoice: { code: 'PI-1', deadline: null, salesOrder: { orderCode: 'PO-3' } },
      ...over,
    };
    return {
      salesOrder: (merged.productionInvoice as { salesOrder: unknown } | null)?.salesOrder ?? null,
      ...merged,
    };
  };

  const mkPieceBom = (bomRevisionId: bigint, pieceId: bigint, cutLengthMm: number) => ({
    bomRevisionId,
    pieceId,
    qtyPerPiece: 1,
    segmentSpec: { materialId: MAT, cutLengthMm: mockDecimal(cutLengthMm) },
  });

  /** Loại sắt id 200 với tên + quy cách tuỳ test. 2 SKU (J55 840 mm, Ghế 460 mm) dùng chung loại sắt. */
  const dbFor = (name: string, spec: string) => ({
    systemConfig: { findUniqueOrThrow: jest.fn() }, // gán ở build()
    productionInvoiceItem: {
      findMany: jest.fn().mockResolvedValue([
        mkItem({ id: 1n }),
        mkItem({
          id: 2n,
          quantity: 5,
          mfgProductId: 4n,
          materialDeadline: new Date('2026-08-28'),
          mfgProduct: { factoryCode: 'GHE', name: 'Ghế tình yêu' },
          productionInvoice: { code: 'PI-2', deadline: null, salesOrder: { orderCode: 'PO-4' } },
        }),
      ]),
    },
    bomRevision: {
      findMany: jest.fn().mockResolvedValue([
        { id: 5n, mfgProductId: 3n },
        { id: 6n, mfgProductId: 4n },
      ]),
    },
    pieceBom: {
      findMany: jest.fn().mockResolvedValue([mkPieceBom(5n, 10n, 840), mkPieceBom(6n, 20n, 460)]),
    },
    bomPiece: {
      findMany: jest.fn().mockResolvedValue([
        { bomRevisionId: 5n, pieceId: 10n, qtyPerUnit: 1 },
        { bomRevisionId: 6n, pieceId: 20n, qtyPerUnit: 3 },
      ]),
    },
    material: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: MAT,
          code: 'STL-HOP',
          name,
          spec,
          maxCuttingWastePercentage: null,
        },
      ]),
    },
    cuttingExactCheck: {
      findMany: jest.fn().mockResolvedValue([]),
      upsert: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  });

  const build = (name: string, spec: string, solver: jest.Mock) => {
    const prisma = dbFor(name, spec);
    prisma.systemConfig.findUniqueOrThrow.mockResolvedValue(baseConfig);
    return new CuttingProposalsService(
      prisma as unknown as PrismaServiceType,
      { propose: solver, isBusyWithMainSolve: () => false } as unknown as SolverClientService,
      { get: jest.fn() } as unknown as ConfigService<AppConfig, true>,
      { reserve: jest.fn(), getAvailableQty: jest.fn() } as unknown as StockReservationsService,
      { emit: jest.fn() } as unknown as NotificationsService,
      {
        publishEntityChanged: jest.fn(),
        publishNotificationCreated: jest.fn(),
      } as unknown as RealtimeService,
    );
  };

  /**
   * Bộ giải giả: 1 SKU (tổng 20 đoạn) vô nghiệm ở 1 % -> loại sắt "vượt" -> fix-options đi đủ 4 nhánh
   * (đo hiện tại, thử gộp thêm đơn, đặt cây riêng, đơn gấp). Gộp 2 SKU (35 đoạn) đạt.
   */
  const fixSolver = () =>
    jest.fn((body: Record<string, unknown>) => {
      const qty = (body.bom as Array<{ qty_per_part: number }>).reduce(
        (a, r) => a + r.qty_per_part,
        0,
      );
      const ok = (pct: number, len = 6000) =>
        Promise.resolve({
          purchase_plan: [
            {
              material: String(MAT),
              feasible: true,
              waste_percentage: pct,
              total_bars: 3,
              best_stock_length: len,
              over_threshold: false,
            },
          ],
        });
      if (body.auto_scan === true) return ok(0.3, 5120);
      if (body.max_waste_percentage === 100) return ok(4);
      if (qty > 20) return ok(0.5);
      return Promise.resolve({
        purchase_plan: [
          {
            material: String(MAT),
            feasible: false,
            best_achievable: { length: 6000, waste_pct: 4, bars: 3 },
          },
        ],
      });
    });

  const bodiesOf = (solver: jest.Mock) =>
    (solver.mock.calls as unknown as [Record<string, unknown>][]).map((c) => c[0]);

  const factorsFor = (body: Record<string, unknown>) =>
    (body.bundle_factors_by_material as Record<string, number[] | null> | undefined)?.[String(MAT)];

  it('Q1/fix-options (máy tu_dong): MỌI lần gọi bộ giải - đo đợt, thử gộp, cây riêng, đơn gấp - kèm hệ số bó của quy cách', async () => {
    const solver = fixSolver();
    const service = build('Sắt hộp', '20x40', solver);

    const res = await service.getBatchFixOptions({
      productionInvoiceItemIds: ['1'],
      solverMachine: 'tu_dong',
    });

    // Đủ cả 4 nhánh được chạy (nếu không, test không kiểm hết đường ước tính).
    expect(res.materials[0].status).toBe('over');
    expect(res.materials[0].addSuggestion).not.toBeNull();
    expect(res.materials[0].customLength).not.toBeNull();
    expect(res.materials[0].urgent).not.toBeNull();
    const bodies = bodiesOf(solver);
    expect(bodies.length).toBeGreaterThanOrEqual(4);
    for (const body of bodies) {
      expect(factorsFor(body)).toEqual(FACTORS_H20_40);
    }
  });

  it('Q1/kiểm bù chip (getBatchCandidates deepVerify, máy tu_dong): lần gọi bộ giải kèm hệ số bó của quy cách', async () => {
    const solver = jest.fn().mockResolvedValue({
      purchase_plan: [
        { material: String(MAT), feasible: true, waste_percentage: 0.4, total_bars: 9 },
      ],
    });
    const service = build('Sắt hộp', '20x40', solver);

    await service.getBatchCandidates(undefined, 'tu_dong', true);

    const bodies = bodiesOf(solver);
    expect(bodies.length).toBeGreaterThanOrEqual(1);
    for (const body of bodies) {
      expect(factorsFor(body)).toEqual(FACTORS_H20_40);
    }
  });

  it('Q1/quy cách KHÔNG có trong bảng: ước tính không gửi hệ số bó cho loại sắt đó (không gửi bừa)', async () => {
    const solver = fixSolver();
    // H25-50 không nằm trong BUNDLE_TABLE (chỉ có H20-40, H30-60).
    const service = build('Sắt hộp', '25x50', solver);

    await service.getBatchFixOptions({
      productionInvoiceItemIds: ['1'],
      solverMachine: 'tu_dong',
    });

    const bodies = bodiesOf(solver);
    expect(bodies.length).toBeGreaterThanOrEqual(1);
    for (const body of bodies) {
      expect(factorsFor(body)).toBeUndefined();
    }
  });
});
