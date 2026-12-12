import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import {
  MfgStage,
  ProductionBatchStatus,
  ProductionOrderFloorStage,
} from '../../generated/prisma/client';
import { GoBatchesService, isGoKeeper } from './go-batches.service';

/** Tổ gỗ (12/12/2026): thủ kho Gỗ báo mảnh gỗ làm xong -> lô GO chờ KCS. */
describe('GoBatchesService', () => {
  const KEEPER = { roles: ['WAREHOUSE_STAFF'], warehouseScope: 'go-pa' };
  const order = {
    id: 129n,
    quantity: 2,
    bomRevisionId: 110n,
    productionInvoiceItemId: 204n,
    productionInvoiceItem: { productionInvoice: { code: 'PI-140' } },
  };

  let prisma: {
    productionOrder: { findUnique: jest.Mock; findFirst: jest.Mock; findMany: jest.Mock };
    productionInvoiceItem: { findUniqueOrThrow: jest.Mock };
    bomPiece: { findUnique: jest.Mock; findMany: jest.Mock };
    productionBatch: {
      findUnique: jest.Mock;
      findMany: jest.Mock;
      aggregate: jest.Mock;
      create: jest.Mock;
    };
    $queryRaw: jest.Mock;
    $executeRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let productionBatches: { findOne: jest.Mock };
  let notifications: { emit: jest.Mock };
  let realtime: { publishEntityChanged: jest.Mock };
  let service: GoBatchesService;

  beforeEach(() => {
    prisma = {
      productionOrder: {
        findUnique: jest.fn().mockResolvedValue(order),
        // Cổng xưởng (floor-gate.util): PI có SKU đang ACTIVE.
        findFirst: jest.fn().mockResolvedValue({ id: 129n }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      productionInvoiceItem: {
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ productionInvoiceId: 140n, cancelledAt: null }),
      },
      bomPiece: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ needsGo: true, qtyPerUnit: 4, piece: { name: 'Chân gỗ' } }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      productionBatch: {
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        aggregate: jest.fn().mockResolvedValue({ _sum: { reportedQty: 3 } }),
        create: jest.fn().mockResolvedValue({ id: 900n }),
      },
      // assertItemPiHasActiveFloorLocked: SELECT ... FOR UPDATE các lệnh của PI.
      $queryRaw: jest
        .fn()
        .mockResolvedValue([{ floorStage: ProductionOrderFloorStage.ACTIVE, status: 'RELEASED' }]),
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(prisma)),
    };
    productionBatches = { findOne: jest.fn().mockResolvedValue({ id: '900', stage: 'GO' }) };
    notifications = { emit: jest.fn().mockResolvedValue(undefined) };
    realtime = { publishEntityChanged: jest.fn() };
    service = new GoBatchesService(
      prisma as never,
      productionBatches as never,
      notifications as never,
      realtime as never,
    );
  });

  describe('isGoKeeper', () => {
    it('thủ kho đang làm ở kho Gỗ (họ go) hoặc Admin', () => {
      expect(isGoKeeper(KEEPER)).toBe(true);
      expect(isGoKeeper({ roles: ['WAREHOUSE_STAFF'], warehouseScope: 'go-2' })).toBe(true);
      expect(isGoKeeper({ roles: ['ADMIN'], warehouseScope: null })).toBe(true);
      expect(isGoKeeper({ roles: ['WAREHOUSE_STAFF'], warehouseScope: 'thanh-pham' })).toBe(false);
      expect(isGoKeeper({ roles: ['KCS_STAFF'], warehouseScope: 'go-pa' })).toBe(false);
    });
  });

  describe('report', () => {
    it('tạo lô GO chờ KCS ngay (AWAITING_QC), báo KCS + phát realtime', async () => {
      const r = await service.report('129', { pieceId: '341', qty: 5 }, 'u-go', KEEPER, 'k1');

      expect(r).toEqual({ id: '900', stage: 'GO' });
      expect(prisma.productionBatch.create).toHaveBeenCalledWith({
        data: {
          stage: MfgStage.GO,
          productionOrderId: 129n,
          pieceId: 341n,
          reportedQty: 5,
          reportedById: 'u-go',
          status: ProductionBatchStatus.AWAITING_QC,
          idempotencyKey: 'k1',
        },
        select: { id: true },
      });
      // Khoá cùng key KCS chấm lô lấy (lockBatchKeysInTx).
      expect(prisma.$executeRaw).toHaveBeenCalled();
      expect(notifications.emit).toHaveBeenCalledWith('BATCH_TO_KCS', {
        entityId: '900',
        params: { piCode: 'PI-140', stage: MfgStage.GO },
      });
      expect(realtime.publishEntityChanged).toHaveBeenCalledWith(
        expect.objectContaining({ entity: 'PRODUCTION_BATCH', action: 'CREATED', parentId: 129n }),
      );
    });

    it('chặn vượt số cần: cần 4 × 2 = 8, đã báo 3 -> nhập 6 bị chặn, câu nêu tối đa 5', async () => {
      await expect(
        service.report('129', { pieceId: '341', qty: 6 }, 'u-go', KEEPER),
      ).rejects.toThrow(/cần 8 mảnh, đã báo 3 .*tối đa 5, bạn nhập 6/);
      expect(prisma.productionBatch.create).not.toHaveBeenCalled();
    });

    it('không phải thủ kho Gỗ -> 403, không đọc lệnh', async () => {
      await expect(
        service.report('129', { pieceId: '341', qty: 1 }, 'u-x', {
          roles: ['WAREHOUSE_STAFF'],
          warehouseScope: 'thanh-pham',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.productionOrder.findUnique).not.toHaveBeenCalled();
    });

    it('mảnh không phải mảnh gỗ của định mức -> 400', async () => {
      prisma.bomPiece.findUnique.mockResolvedValue({
        needsGo: false,
        qtyPerUnit: 1,
        piece: { name: 'Khung' },
      });
      await expect(
        service.report('129', { pieceId: '40', qty: 1 }, 'u-go', KEEPER),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('gửi lại cùng khoá: trả lô đã tạo, không tạo lô thứ hai', async () => {
      prisma.productionBatch.findUnique.mockResolvedValue({
        id: 900n,
        stage: MfgStage.GO,
        productionOrderId: 129n,
        pieceId: 341n,
        reportedById: 'u-go',
      });
      const r = await service.report('129', { pieceId: '341', qty: 5 }, 'u-go', KEEPER, 'k1');
      expect(r).toEqual({ id: '900', stage: 'GO' });
      expect(prisma.productionBatch.create).not.toHaveBeenCalled();
      expect(notifications.emit).not.toHaveBeenCalled();
    });

    it('khoá đã dùng cho lần báo khác -> 409', async () => {
      prisma.productionBatch.findUnique.mockResolvedValue({
        id: 900n,
        stage: MfgStage.GO,
        productionOrderId: 129n,
        pieceId: 340n,
        reportedById: 'u-go',
      });
      await expect(
        service.report('129', { pieceId: '341', qty: 5 }, 'u-go', KEEPER, 'k1'),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('getPlan', () => {
    it('số cần / chờ KCS / đạt / lỗi / còn báo được theo từng mảnh gỗ; báo được khi PI có SKU đang chạy', async () => {
      prisma.bomPiece.findMany.mockResolvedValue([
        {
          bomRevisionId: 110n,
          pieceId: 340n,
          qtyPerUnit: 1,
          piece: { code: 'MB', name: 'Mặt bàn gỗ' },
        },
        {
          bomRevisionId: 110n,
          pieceId: 341n,
          qtyPerUnit: 4,
          piece: { code: 'CG', name: 'Chân gỗ' },
        },
      ]);
      prisma.productionOrder.findMany
        .mockResolvedValueOnce([
          {
            id: 129n,
            bomRevisionId: 110n,
            quantity: 2,
            floorStage: ProductionOrderFloorStage.ACTIVE,
            mfgProduct: { factoryCode: 'PB-GO1', name: 'Bàn gỗ' },
            productionInvoiceItem: {
              productionInvoiceId: 140n,
              productionInvoice: { code: 'PI-140' },
              salesOrder: null,
            },
          },
        ])
        .mockResolvedValueOnce([{ productionInvoiceItem: { productionInvoiceId: 140n } }]);
      const reportedBy = { firstName: 'Gỗ', lastName: 'Thủ kho', username: 'khogo' };
      const at = new Date('2026-12-12T03:00:00Z');
      prisma.productionBatch.findMany.mockResolvedValue([
        {
          id: 3n,
          productionOrderId: 129n,
          pieceId: 341n,
          status: ProductionBatchStatus.AWAITING_QC,
          reportedQty: 2,
          reportedAt: at,
          piece: { name: 'Chân gỗ' },
          reportedBy,
          qcReviews: [],
        },
        {
          id: 2n,
          productionOrderId: 129n,
          pieceId: 341n,
          status: ProductionBatchStatus.QC_DONE,
          reportedQty: 5,
          reportedAt: at,
          piece: { name: 'Chân gỗ' },
          reportedBy,
          qcReviews: [
            { failedQty: 1, shortQty: 0, reviewedAt: at, defectReason: { label: 'Nứt / tách gỗ' } },
          ],
        },
        {
          id: 1n,
          productionOrderId: 129n,
          pieceId: 340n,
          status: ProductionBatchStatus.QC_DONE,
          reportedQty: 2,
          reportedAt: at,
          piece: { name: 'Mặt bàn gỗ' },
          reportedBy,
          qcReviews: [{ failedQty: 0, shortQty: 0, reviewedAt: at, defectReason: null }],
        },
      ]);

      const [o] = await service.getPlan();

      expect(o).toMatchObject({
        productionOrderId: '129',
        piCode: 'PI-140',
        sku: 'PB-GO1',
        orderQty: 2,
        canReport: true,
      });
      expect(o.pieces).toEqual([
        expect.objectContaining({
          pieceId: '340',
          plannedQty: 2,
          passedQty: 2,
          awaitingQcQty: 0,
          remainingQty: 0,
        }),
        expect.objectContaining({
          pieceId: '341',
          plannedQty: 8,
          passedQty: 5,
          awaitingQcQty: 2,
          failedQty: 1,
          reportedQty: 7,
          remainingQty: 1,
        }),
      ]);
      expect(o.history[1]).toMatchObject({
        id: '2',
        qty: 5,
        failedQty: 1,
        defectReason: 'Nứt / tách gỗ',
        reportedByName: 'Thủ kho Gỗ',
      });
      expect(prisma.productionBatch.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { productionOrderId: { in: [129n] }, stage: MfgStage.GO },
        }),
      );
    });

    it('không có mảnh gỗ nào trong định mức -> rỗng, không đọc lệnh', async () => {
      expect(await service.getPlan()).toEqual([]);
      expect(prisma.productionOrder.findMany).not.toHaveBeenCalled();
    });
  });
});
