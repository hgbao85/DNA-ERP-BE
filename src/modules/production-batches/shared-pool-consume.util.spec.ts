import { StockLedgerRefType } from '../../generated/prisma/client';
import type { PrismaTx } from '../../prisma/prisma.service';
import {
  loadSharedPoolRecipes,
  sharedPoolWarehouseId,
} from '../material-yield-recipes/shared-pool-demand.util';
import { sharedPoolConsumeStage } from '../material-yield-recipes/shared-pool.util';
import {
  postSharedPoolConsume,
  restoreSharedPoolForShortage,
  reverseSharedPoolConsume,
} from './shared-pool-consume.util';

jest.mock('../material-yield-recipes/shared-pool-demand.util', () => ({
  loadSharedPoolRecipes: jest.fn(),
  sharedPoolWarehouseId: jest.fn(),
}));
jest.mock('../material-yield-recipes/shared-pool.util', () => ({
  sharedPoolConsumeStage: jest.fn(),
}));

/**
 * Lỗi C phần 1 - Hàn / Sơn báo mảnh tự trừ tồn chung (spec 6.7, AC17-AC21): chỉ trừ ở công đoạn trừ của mảnh, từ giờ bật,
 * trừ kho tồn chung của XƯỞNG của lệnh, không kiểm tồn, đảo thì bút toán ngược đúng số đã trừ.
 */
describe('shared-pool-consume.util', () => {
  const SINCE = new Date('2026-12-07T00:00:00Z');
  const AFTER = new Date('2026-12-08T03:00:00Z');
  const BEFORE = new Date('2026-12-06T03:00:00Z');

  let tx: {
    floorReport: { findUnique: jest.Mock; findMany: jest.Mock };
    productionBatch: { findUnique: jest.Mock };
    qcReview: { findMany: jest.Mock };
    pieceMaterialItem: { findMany: jest.Mock };
    bomPiece: { findMany: jest.Mock };
    warehouse: { findUniqueOrThrow: jest.Mock; findUnique: jest.Mock };
    stockLedger: { findUnique: jest.Mock; findMany: jest.Mock; create: jest.Mock };
  };
  const db = () => tx as unknown as PrismaTx;

  const input = (over: Partial<Parameters<typeof postSharedPoolConsume>[1]> = {}) => ({
    floorReportId: 500n,
    productionInvoiceId: 900n,
    stage: 'HAN',
    lines: [{ pieceId: 73n, qty: 50 }],
    reportedAt: AFTER,
    ...over,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    tx = {
      productionBatch: { findUnique: jest.fn() },
      qcReview: { findMany: jest.fn().mockResolvedValue([]) },
      floorReport: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue({
          reportedById: 'worker-1',
          productionBatch: {
            productionOrder: { bomRevisionId: 7n, productionInvoiceItem: { workshopId: 3n } },
          },
        }),
      },
      pieceMaterialItem: {
        findMany: jest.fn().mockResolvedValue([
          // Chốt Fi6 0,1 kg / mảnh; pat SAT-039 2 cái / mảnh.
          { pieceId: 73n, materialId: 42n, qtyPerPiece: { toNumber: () => 0.1 } },
          { pieceId: 73n, materialId: 39n, qtyPerPiece: { toNumber: () => 2 } },
        ]),
      },
      bomPiece: {
        findMany: jest.fn().mockResolvedValue([{ pieceId: 73n, needsHan: true, needsSon: true }]),
      },
      warehouse: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 1n }),
        findUnique: jest.fn(),
      },
      stockLedger: {
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({}),
      },
    };
    (loadSharedPoolRecipes as jest.Mock).mockResolvedValue([
      {
        recipeId: 1n,
        outputMaterialId: 42n,
        inputMaterialId: 6n,
        piecesPerBar: 1,
        sharedPoolSince: SINCE,
      },
      {
        recipeId: 2n,
        outputMaterialId: 39n,
        inputMaterialId: 8n,
        piecesPerBar: 90,
        sharedPoolSince: SINCE,
      },
    ]);
    (sharedPoolWarehouseId as jest.Mock).mockImplementation((_db, materialId: bigint) =>
      Promise.resolve(materialId === 42n ? 71n : 72n),
    );
    (sharedPoolConsumeStage as jest.Mock).mockImplementation(
      (p: { needsHan: boolean; needsSon: boolean }) =>
        p.needsHan ? 'HAN' : p.needsSon ? 'SON' : null,
    );
  });

  describe('postSharedPoolConsume', () => {
    it('AC17: Hàn báo 50 mảnh -> trừ chốt 5 kg + pat 100 cái, từ kho tồn chung xưởng của lệnh về PRODUCTION, cùng khoá chống trùng', async () => {
      const written = await postSharedPoolConsume(db(), input());

      expect(written).toBe(2);
      expect(sharedPoolWarehouseId).toHaveBeenCalledWith(tx, 42n, 3n);
      expect(sharedPoolWarehouseId).toHaveBeenCalledWith(tx, 39n, 3n);
      expect(tx.stockLedger.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          fromWarehouseId: 71n,
          toWarehouseId: 1n,
          materialId: 42n,
          qty: 5,
          refType: StockLedgerRefType.SHARED_POOL_CONSUME,
          refId: '500',
          idempotencyKey: 'shared-pool-consume:500:42',
          createdById: 'worker-1',
        }) as unknown,
      });
      expect(tx.stockLedger.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          fromWarehouseId: 72n,
          materialId: 39n,
          qty: 100,
          idempotencyKey: 'shared-pool-consume:500:39',
        }) as unknown,
      });
    });

    it('không kiểm tồn: tồn đang 0 / âm vẫn ghi bút toán (không đọc số dư)', async () => {
      await postSharedPoolConsume(db(), input());
      expect(tx.stockLedger.create).toHaveBeenCalledTimes(2);
    });

    it('AC20: lần báo TRƯỚC giờ bật -> không có bút toán', async () => {
      const written = await postSharedPoolConsume(db(), input({ reportedAt: BEFORE }));
      expect(written).toBe(0);
      expect(tx.stockLedger.create).not.toHaveBeenCalled();
    });

    it('AC20: "Đầu kỳ Hàn" (openingBalance) -> không có bút toán, không đọc gì', async () => {
      const written = await postSharedPoolConsume(db(), input({ openingBalance: true }));
      expect(written).toBe(0);
      expect(loadSharedPoolRecipes).not.toHaveBeenCalled();
      expect(tx.stockLedger.create).not.toHaveBeenCalled();
    });

    it('không công thức nào bật tồn chung -> 0, không đọc lần báo', async () => {
      (loadSharedPoolRecipes as jest.Mock).mockResolvedValue([]);
      expect(await postSharedPoolConsume(db(), input())).toBe(0);
      expect(tx.floorReport.findUnique).not.toHaveBeenCalled();
    });

    it('báo Sơn của mảnh ĐÃ qua Hàn -> không trừ lần 2', async () => {
      const written = await postSharedPoolConsume(db(), input({ stage: 'SON' }));
      expect(written).toBe(0);
      expect(tx.stockLedger.create).not.toHaveBeenCalled();
    });

    it('AC21: mảnh không qua Hàn (chỉ Sơn) -> báo Sơn trừ như Hàn', async () => {
      tx.bomPiece.findMany.mockResolvedValue([{ pieceId: 73n, needsHan: false, needsSon: true }]);
      expect(await postSharedPoolConsume(db(), input({ stage: 'SON' }))).toBe(2);
      // Báo Hàn của mảnh này (nếu có) thì không trừ.
      tx.stockLedger.create.mockClear();
      expect(await postSharedPoolConsume(db(), input({ stage: 'HAN' }))).toBe(0);
    });

    it('mảnh không qua Hàn lẫn Sơn (stage null) -> không trừ', async () => {
      tx.bomPiece.findMany.mockResolvedValue([{ pieceId: 73n, needsHan: false, needsSon: false }]);
      expect(await postSharedPoolConsume(db(), input())).toBe(0);
    });

    it('mảnh không có dòng chốt / pat của công thức đã bật -> không trừ', async () => {
      tx.pieceMaterialItem.findMany.mockResolvedValue([]);
      expect(await postSharedPoolConsume(db(), input())).toBe(0);
      expect(tx.bomPiece.findMany).toHaveBeenCalled();
    });

    it('chỉ công thức bật SAU giờ báo thì bỏ (chốt bật trước, pat bật sau giờ báo)', async () => {
      (loadSharedPoolRecipes as jest.Mock).mockResolvedValue([
        {
          recipeId: 1n,
          outputMaterialId: 42n,
          inputMaterialId: 6n,
          piecesPerBar: 1,
          sharedPoolSince: SINCE,
        },
        {
          recipeId: 2n,
          outputMaterialId: 39n,
          inputMaterialId: 8n,
          piecesPerBar: 90,
          sharedPoolSince: new Date('2026-12-09T00:00:00Z'),
        },
      ]);
      expect(await postSharedPoolConsume(db(), input())).toBe(1);
      expect(tx.pieceMaterialItem.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ materialId: { in: [42n] } }) as unknown,
        }),
      );
    });

    it('báo lại cùng lần (bút toán đã có) -> bỏ qua, không ghi trùng', async () => {
      tx.stockLedger.findUnique.mockResolvedValue({ id: 9n });
      expect(await postSharedPoolConsume(db(), input())).toBe(0);
      expect(tx.stockLedger.create).not.toHaveBeenCalled();
    });

    it('lệnh không suy ra được xưởng -> không trừ (không đoán kho)', async () => {
      tx.floorReport.findUnique.mockResolvedValue({
        reportedById: 'worker-1',
        productionBatch: {
          productionOrder: { bomRevisionId: 7n, productionInvoiceItem: { workshopId: null } },
        },
      });
      tx.warehouse.findUnique.mockResolvedValue(null);
      (tx as unknown as { workshop: { findFirst: jest.Mock } }).workshop = {
        findFirst: jest.fn().mockResolvedValue(null),
      };
      expect(await postSharedPoolConsume(db(), input())).toBe(0);
      expect(tx.stockLedger.create).not.toHaveBeenCalled();
    });

    it('lần báo không gắn đợt mảnh (không đọc được lệnh) -> 0', async () => {
      tx.floorReport.findUnique.mockResolvedValue({ reportedById: 'w', productionBatch: null });
      expect(await postSharedPoolConsume(db(), input())).toBe(0);
    });

    it('dòng mảnh qty 0 / rỗng -> 0', async () => {
      expect(await postSharedPoolConsume(db(), input({ lines: [{ pieceId: 73n, qty: 0 }] }))).toBe(
        0,
      );
      expect(await postSharedPoolConsume(db(), input({ lines: [] }))).toBe(0);
    });

    it('làm tròn 4 số lẻ (0,1 × 3 = 0,3 chứ không phải 0,30000000000000004)', async () => {
      await postSharedPoolConsume(db(), input({ lines: [{ pieceId: 73n, qty: 3 }] }));
      expect(tx.stockLedger.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ materialId: 42n, qty: 0.3 }) as unknown,
      });
    });
  });

  describe('reverseSharedPoolConsume', () => {
    const consumeRow = (materialId: bigint, qty: number) => ({
      id: materialId,
      fromWarehouseId: 71n,
      toWarehouseId: 1n,
      materialId,
      qty: { toNumber: () => qty },
      refType: StockLedgerRefType.SHARED_POOL_CONSUME,
      refId: '500',
      idempotencyKey: `shared-pool-consume:500:${materialId}`,
      createdById: 'worker-1',
    });

    it('AC19: bút toán ngược đúng số đã trừ, ngược chiều, khoá …:reverse', async () => {
      tx.stockLedger.findMany.mockResolvedValue([consumeRow(42n, 5), consumeRow(39n, 100)]);
      tx.floorReport.findUnique.mockResolvedValue({
        reportedById: 'qlsx-1',
      });

      const written = await reverseSharedPoolConsume(db(), {
        floorReportId: 500n,
        reversalReportId: 501n,
      });

      expect(written).toBe(2);
      expect(tx.stockLedger.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            refType: StockLedgerRefType.SHARED_POOL_CONSUME,
            refId: '500',
            idempotencyKey: { startsWith: 'shared-pool-consume:500:' },
          },
        }),
      );
      expect(tx.stockLedger.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          fromWarehouseId: 1n,
          toWarehouseId: 71n,
          materialId: 42n,
          refType: StockLedgerRefType.SHARED_POOL_CONSUME,
          refId: '500',
          idempotencyKey: 'shared-pool-consume:500:42:reverse',
          createdById: 'qlsx-1',
        }) as unknown,
      });
    });

    it('lần báo không có bút toán trừ (trước giờ bật) -> 0, không ghi gì', async () => {
      tx.stockLedger.findMany.mockResolvedValue([]);
      expect(
        await reverseSharedPoolConsume(db(), { floorReportId: 500n, reversalReportId: 501n }),
      ).toBe(0);
      expect(tx.stockLedger.create).not.toHaveBeenCalled();
    });

    it('bỏ qua dòng ngược đã có (…:reverse) khi tìm bút toán gốc, và không ghi ngược lần 2', async () => {
      tx.stockLedger.findMany.mockResolvedValue([
        consumeRow(42n, 5),
        { ...consumeRow(42n, 5), idempotencyKey: 'shared-pool-consume:500:42:reverse' },
      ]);
      tx.stockLedger.findUnique.mockResolvedValue({ id: 99n });
      tx.floorReport.findUnique.mockResolvedValue({ reportedById: 'qlsx-1' });
      expect(
        await reverseSharedPoolConsume(db(), { floorReportId: 500n, reversalReportId: 501n }),
      ).toBe(0);
      expect(tx.stockLedger.create).not.toHaveBeenCalled();
    });
  });

  describe('restoreSharedPoolForShortage (KCS ghi THIẾU ở lô Hàn / Sơn)', () => {
    const batch = (stage = 'HAN') => ({
      stage,
      pieceId: 73n,
      productionOrder: { bomRevisionId: 7n },
    });
    const consumed = (floorReportId: bigint, materialId: bigint, qty: number, reverse = false) => ({
      fromWarehouseId: reverse ? 1n : materialId === 42n ? 71n : 72n,
      toWarehouseId: reverse ? (materialId === 42n ? 71n : 72n) : 1n,
      materialId,
      qty: { toNumber: () => qty },
      refId: floorReportId.toString(),
      idempotencyKey: `shared-pool-consume:${floorReportId}:${materialId}${reverse ? ':reverse' : ''}`,
    });
    const run = (shortQty: number) =>
      restoreSharedPoolForShortage(db(), {
        productionBatchId: 106n,
        qcReviewId: 900n,
        shortQty,
        reviewedById: 'kcs-1',
      });

    beforeEach(() => {
      tx.productionBatch.findUnique.mockResolvedValue(batch());
      tx.floorReport.findMany.mockResolvedValue([{ id: 500n }]);
      // Lần báo 50 mảnh đã trừ chốt 5 kg + pat 100.
      tx.stockLedger.findMany.mockResolvedValue([consumed(500n, 42n, 5), consumed(500n, 39n, 100)]);
    });

    it('thiếu 10 mảnh -> cộng lại chốt 1 kg + pat 20 (bút toán ngược, khoá theo lần chấm KCS + vật tư)', async () => {
      expect(await run(10)).toBe(2);
      expect(tx.stockLedger.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          fromWarehouseId: 1n,
          toWarehouseId: 71n,
          materialId: 42n,
          qty: 1,
          refType: StockLedgerRefType.SHARED_POOL_CONSUME,
          refId: 'qc:900',
          idempotencyKey: 'shared-pool-consume:qc:900:42',
          createdById: 'kcs-1',
        }) as unknown,
      });
      expect(tx.stockLedger.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ materialId: 39n, qty: 20, toWarehouseId: 72n }) as unknown,
      });
    });

    it('không vượt tổng đã trừ thật: lô có lần báo trước giờ bật (chỉ trừ 20 mảnh) mà thiếu 50 -> chỉ cộng lại phần đã trừ', async () => {
      tx.stockLedger.findMany.mockResolvedValue([consumed(500n, 42n, 2), consumed(500n, 39n, 40)]);
      await run(50);
      expect(tx.stockLedger.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ materialId: 42n, qty: 2 }) as unknown,
      });
      expect(tx.stockLedger.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ materialId: 39n, qty: 40 }) as unknown,
      });
    });

    it('trừ đi phần đã đảo (bút toán ngược của lần báo) khi tính trần', async () => {
      tx.stockLedger.findMany.mockResolvedValue([
        consumed(500n, 42n, 5),
        consumed(500n, 42n, 5, true),
      ]);
      tx.pieceMaterialItem.findMany.mockResolvedValue([
        { pieceId: 73n, materialId: 42n, qtyPerPiece: { toNumber: () => 0.1 } },
      ]);
      expect(await run(10)).toBe(0);
      expect(tx.stockLedger.create).not.toHaveBeenCalled();
    });

    it('không có bút toán trừ nào của lô (trước giờ bật) -> không cộng gì', async () => {
      tx.stockLedger.findMany.mockResolvedValue([]);
      expect(await run(10)).toBe(0);
      expect(tx.stockLedger.create).not.toHaveBeenCalled();
    });

    it('shortQty 0 -> không đọc gì', async () => {
      expect(await run(0)).toBe(0);
      expect(tx.productionBatch.findUnique).not.toHaveBeenCalled();
    });

    it('lô Sơn của mảnh đã qua Hàn (công đoạn trừ là HAN) -> không cộng', async () => {
      tx.productionBatch.findUnique.mockResolvedValue(batch('SON'));
      expect(await run(10)).toBe(0);
      expect(tx.stockLedger.create).not.toHaveBeenCalled();
    });

    it('lô Sơn của mảnh không qua Hàn -> cộng lại như Hàn', async () => {
      tx.productionBatch.findUnique.mockResolvedValue(batch('SON'));
      tx.bomPiece.findMany.mockResolvedValue([{ pieceId: 73n, needsHan: false, needsSon: true }]);
      expect(await run(10)).toBe(2);
    });

    it('chấm lại cùng lần (bút toán cộng đã có) -> bỏ qua, không ghi trùng', async () => {
      tx.stockLedger.findUnique.mockResolvedValue({ id: 5n });
      expect(await run(10)).toBe(0);
      expect(tx.stockLedger.create).not.toHaveBeenCalled();
    });
  });
});
