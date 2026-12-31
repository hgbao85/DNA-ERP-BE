import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  MfgStage,
  ProductionBatchStatus,
  ProductionOrderFloorStage,
  StockLedgerRefType,
} from '../../generated/prisma/client';
import { OutsourceBatchesService } from './outsource-batches.service';

/** Phú Tài (14/12/2026): xưởng gia công ngoài nhập khung hàn xong -> lô chờ KCS; kết thúc lệnh xoá sắt dư. */
describe('OutsourceBatchesService', () => {
  const PT = 3n;
  const PT_KEEPER = { roles: ['WAREHOUSE_STAFF'], warehouseScope: 'phoi-son-han-han-pt' };
  const order = {
    id: 129n,
    quantity: 10,
    status: 'RELEASED',
    bomRevisionId: 110n,
    productionInvoiceItemId: 204n,
    productionInvoiceItem: {
      cancelledAt: null,
      workshopId: PT,
      workshop: { isOutsourced: true },
      productionInvoice: { code: 'PI-140' },
    },
  };

  let prisma: Record<string, Record<string, jest.Mock> | jest.Mock>;
  let productionBatches: { findOne: jest.Mock };
  let notifications: { emit: jest.Mock };
  let stockLedger: { postEntry: jest.Mock };
  let reservations: { drainPoolBestEffort: jest.Mock };
  let service: OutsourceBatchesService;

  beforeEach(() => {
    prisma = {
      warehouse: {
        findUnique: jest.fn(({ where }: { where: { code: string } }) =>
          Promise.resolve(
            where.code === 'phoi-son-han-han-pt'
              ? { workshop: { id: PT, isOutsourced: true } }
              : { workshop: { id: 1n, isOutsourced: false } },
          ),
        ),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 99n }),
      },
      productionOrder: {
        findUnique: jest.fn().mockResolvedValue(order),
        findFirst: jest.fn().mockResolvedValue({ id: 129n }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      productionInvoiceItem: {
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ productionInvoiceId: 140n, cancelledAt: null }),
        findFirst: jest.fn().mockResolvedValue({
          workshopId: PT,
          workshop: { isOutsourced: true, name: 'Xưởng Phú Tài' },
          productionInvoice: { code: 'PI-140' },
        }),
      },
      bomPiece: {
        findUnique: jest.fn().mockResolvedValue({
          needsGo: false,
          needsHan: true,
          qtyPerUnit: 1,
          piece: { name: 'Khung ghế' },
        }),
      },
      productionBatch: {
        findUnique: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _sum: { reportedQty: 4 } }),
        create: jest.fn().mockResolvedValue({ id: 900n }),
      },
      stockReservation: {
        findMany: jest.fn().mockResolvedValue([
          {
            warehouseId: 30n,
            materialId: 5n,
            quantity: { toNumber: () => 20 },
            consumedQty: { toNumber: () => 0 },
            stockLengthMm: 6000,
            spec: '',
            material: { code: 'SAT-002', name: 'Sắt hộp' },
            warehouse: { code: 'phoi-son-han-phoi-pt' },
          },
        ]),
      },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $queryRaw: jest.fn((sql: TemplateStringsArray) =>
        Promise.resolve(
          sql.join('').includes('"stock_quant"')
            ? [{ qty: { toNumber: () => 12 } }]
            : [{ floorStage: ProductionOrderFloorStage.ACTIVE, status: 'RELEASED' }],
        ),
      ),
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(prisma)),
    };
    productionBatches = { findOne: jest.fn().mockResolvedValue({ id: '900', stage: 'HAN' }) };
    notifications = { emit: jest.fn().mockResolvedValue(undefined) };
    stockLedger = { postEntry: jest.fn().mockResolvedValue({}) };
    reservations = { drainPoolBestEffort: jest.fn().mockResolvedValue(undefined) };
    service = new OutsourceBatchesService(
      prisma as never,
      productionBatches as never,
      notifications as never,
      { publishEntityChanged: jest.fn() } as never,
      stockLedger as never,
      reservations as never,
    );
  });

  it('phạm vi: thủ kho kho Phú Tài = xưởng Phú Tài; Admin = mọi xưởng; thủ kho kho Phú An bị chặn', async () => {
    await expect(service.workshopScopeOf(PT_KEEPER)).resolves.toBe(PT);
    await expect(
      service.workshopScopeOf({ roles: ['ADMIN'], warehouseScope: null }),
    ).resolves.toBeNull();
    await expect(
      service.workshopScopeOf({ roles: ['WAREHOUSE_STAFF'], warehouseScope: 'phoi-son-han' }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('nhập khung (mảnh qua hàn) -> lô HAN chờ KCS ngay, không qua KCS Phôi (câu 4b + 5a)', async () => {
    await service.report('129', { pieceId: '341', qty: 6 }, 'u-pt', PT_KEEPER, 'k1');
    expect(prisma.productionBatch).toBeDefined();
    expect((prisma.productionBatch as Record<string, jest.Mock>).create).toHaveBeenCalledWith({
      data: {
        stage: MfgStage.HAN,
        productionOrderId: 129n,
        pieceId: 341n,
        reportedQty: 6,
        reportedById: 'u-pt',
        status: ProductionBatchStatus.AWAITING_QC,
        idempotencyKey: 'k1',
      },
      select: { id: true },
    });
    expect(notifications.emit).toHaveBeenCalledWith('BATCH_TO_KCS', {
      entityId: '900',
      params: { piCode: 'PI-140', stage: MfgStage.HAN },
    });
  });

  // 18/12/2026: nhập khung Phú Tài miễn kiểm theo SKU (hàng gia công đã làm xong, xe đã chở về) - SKU X PAUSED, SKU Y ACTIVE vẫn nhập được.
  it('nhập khung cho SKU đang tạm dừng (PI còn SKU khác ACTIVE) -> vẫn qua', async () => {
    (prisma.productionInvoiceItem as Record<string, jest.Mock>).findUniqueOrThrow.mockResolvedValue(
      {
        productionInvoiceId: 140n,
        cancelledAt: null,
        lsxCode: 'MY-313',
        mfgProduct: { factoryCode: 'GHE-X' },
        productionOrder: { floorStage: 'PAUSED' },
      },
    );
    await service.report('129', { pieceId: '341', qty: 6 }, 'u-pt', PT_KEEPER, 'k-paused');
    expect((prisma.productionBatch as Record<string, jest.Mock>).create).toHaveBeenCalled();
  });

  it('chặn vượt số cần: cần 10, đã nhập 4 -> nhập 7 bị chặn', async () => {
    await expect(
      service.report('129', { pieceId: '341', qty: 7 }, 'u-pt', PT_KEEPER),
    ).rejects.toThrow(/tối đa 6/);
  });

  it('lệnh xưởng khác: thủ kho Phú Tài không nhập được', async () => {
    (prisma.productionOrder as Record<string, jest.Mock>).findUnique.mockResolvedValue({
      ...order,
      productionInvoiceItem: {
        ...order.productionInvoiceItem,
        workshopId: 1n,
        workshop: { isOutsourced: false },
      },
    });
    await expect(
      service.report('129', { pieceId: '341', qty: 1 }, 'u-pt', PT_KEEPER),
    ).rejects.toThrow(BadRequestException);
  });

  it('kết thúc lệnh (câu 7b): sắt giữ ở kho Phôi Phú Tài ghi ra Đang sản xuất theo tồn thực, rút hết giữ chỗ; chỉ KHSX / Admin', async () => {
    await expect(service.closeSteel('140', 'u1', ['WAREHOUSE_STAFF'])).rejects.toThrow(
      ForbiddenException,
    );
    const r = await service.closeSteel('140', 'u1', ['PRODUCTION_PLANNER']);
    expect(stockLedger.postEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        fromWarehouseId: 30n,
        toWarehouseId: 99n,
        materialId: 5n,
        qty: 12,
        refType: StockLedgerRefType.STEEL_ISSUE,
        stockLengthMm: 6000,
      }),
      prisma,
    );
    expect(reservations.drainPoolBestEffort).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        productionInvoiceId: 140n,
        materialId: 5n,
        qty: 20,
        warehouseId: 30n,
      }),
    );
    expect(r.lines).toEqual([
      expect.objectContaining({ materialCode: 'SAT-002', heldQty: 20, writtenOffQty: 12 }),
    ]);
  });

  it('29/12: kết thúc lệnh - vật tư xuất dùng chung chỉ nhả giữ chỗ, không trừ kho lần nữa', async () => {
    (
      prisma as unknown as { stockReservation: { findMany: jest.Mock } }
    ).stockReservation.findMany.mockResolvedValue([
      {
        warehouseId: 30n,
        materialId: 67n,
        quantity: { toNumber: () => 5 },
        consumedQty: { toNumber: () => 0 },
        stockLengthMm: 0,
        spec: '',
        material: { code: 'MANG-PE', name: 'Màng PE', sharedIssue: true },
        warehouse: { code: 'phoi-son-han-phoi-pt' },
      },
    ]);
    const r = await service.closeSteel('140', 'u1', ['PRODUCTION_PLANNER']);
    expect(stockLedger.postEntry).not.toHaveBeenCalled();
    expect(reservations.drainPoolBestEffort).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ materialId: 67n, qty: 5, warehouseId: 30n }),
    );
    expect(r.lines).toEqual([]);
  });
});
