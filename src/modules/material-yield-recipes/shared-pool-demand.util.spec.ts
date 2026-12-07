import type { PrismaTx } from '../../prisma/prisma.service';
import {
  loadSharedPoolDemand,
  sharedPoolIncomingQty,
  sharedPoolInputAvailable,
  sharedPoolWarehouseId,
} from './shared-pool-demand.util';

/**
 * Lỗi C phần 1 - đọc DB cho tồn chung (mock prisma tối thiểu). Số ví dụ giả định, không phải dữ liệu thật.
 */
const dec = (n: number) => ({ toNumber: () => n });

const RECIPE = {
  id: 7n,
  outputMaterialId: 60n,
  inputMaterialId: 61n,
  piecesPerBar: 1,
  sharedPoolSince: new Date('2026-12-05T00:00:00Z'),
};

interface Fixture {
  orders?: unknown[];
  lines?: unknown[];
  bomPieces?: unknown[];
  batches?: unknown[];
  recipes?: unknown[];
}

function fakeDb(f: Fixture = {}) {
  const db = {
    materialYieldRecipe: { findMany: jest.fn().mockResolvedValue(f.recipes ?? [RECIPE]) },
    productionOrder: { findMany: jest.fn().mockResolvedValue(f.orders ?? []) },
    pieceMaterialItem: { findMany: jest.fn().mockResolvedValue(f.lines ?? []) },
    bomPiece: { findMany: jest.fn().mockResolvedValue(f.bomPieces ?? []) },
    productionBatch: { groupBy: jest.fn().mockResolvedValue(f.batches ?? []) },
    warehouse: { findUnique: jest.fn().mockResolvedValue({ workshopId: 1n }) },
  };
  return db as unknown as PrismaTx & typeof db;
}

const order = (id: bigint, itemId: bigint, workshopId: bigint | null, quantity = 100) => ({
  id,
  quantity,
  bomRevisionId: 10n,
  productionInvoiceItem: { id: itemId, productionInvoiceId: 500n + itemId, workshopId },
});

describe('loadSharedPoolDemand', () => {
  it('không có công thức đã bật -> rỗng, không đọc lệnh', async () => {
    const db = fakeDb({ recipes: [{ ...RECIPE, sharedPoolSince: null }] });
    expect(await loadSharedPoolDemand(db)).toEqual([]);
    expect(db.productionOrder.findMany).not.toHaveBeenCalled();
  });

  it('nhu cầu còn lại = định mức × (SL mảnh kế hoạch − số đã báo ở Hàn); công đoạn Sơn không trừ mảnh qua Hàn', async () => {
    const db = fakeDb({
      orders: [order(1n, 1n, 1n)],
      lines: [{ bomRevisionId: 10n, pieceId: 20n, materialId: 60n, qtyPerPiece: dec(0.1) }],
      bomPieces: [
        { bomRevisionId: 10n, pieceId: 20n, qtyPerUnit: 1, needsHan: true, needsSon: true },
      ],
      batches: [
        { productionOrderId: 1n, pieceId: 20n, stage: 'HAN', _sum: { reportedQty: 40 } },
        { productionOrderId: 1n, pieceId: 20n, stage: 'SON', _sum: { reportedQty: 100 } },
      ],
    });
    const rows = await loadSharedPoolDemand(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      workshopId: 1n,
      productionInvoiceId: 501n,
      productionInvoiceItemId: 1n,
      outputMaterialId: 60n,
      recipeId: 7n,
    });
    expect(rows[0].remaining).toBeCloseTo(6, 9); // 0,1 × (100 − 40)
  });

  it('mảnh không qua Hàn mà qua Sơn: trừ theo số đã báo ở Sơn', async () => {
    const db = fakeDb({
      orders: [order(1n, 1n, 1n)],
      lines: [{ bomRevisionId: 10n, pieceId: 20n, materialId: 60n, qtyPerPiece: dec(2) }],
      bomPieces: [
        { bomRevisionId: 10n, pieceId: 20n, qtyPerUnit: 1, needsHan: false, needsSon: true },
      ],
      batches: [{ productionOrderId: 1n, pieceId: 20n, stage: 'SON', _sum: { reportedQty: 30 } }],
    });
    const rows = await loadSharedPoolDemand(db);
    expect(rows[0].remaining).toBe(140); // 2 × (100 − 30)
  });

  it('báo đủ số mảnh -> không còn dòng (AC6)', async () => {
    const db = fakeDb({
      orders: [order(1n, 1n, 1n)],
      lines: [{ bomRevisionId: 10n, pieceId: 20n, materialId: 60n, qtyPerPiece: dec(2) }],
      bomPieces: [
        { bomRevisionId: 10n, pieceId: 20n, qtyPerUnit: 1, needsHan: true, needsSon: true },
      ],
      batches: [{ productionOrderId: 1n, pieceId: 20n, stage: 'HAN', _sum: { reportedQty: 100 } }],
    });
    expect(await loadSharedPoolDemand(db)).toEqual([]);
  });

  it('lọc theo xưởng; SKU chưa chọn xưởng tính vào xưởng của kho gốc', async () => {
    const lines = [{ bomRevisionId: 10n, pieceId: 20n, materialId: 60n, qtyPerPiece: dec(1) }];
    const bomPieces = [
      { bomRevisionId: 10n, pieceId: 20n, qtyPerUnit: 1, needsHan: true, needsSon: true },
    ];
    const db = fakeDb({
      orders: [order(1n, 1n, 1n), order(2n, 2n, 2n), order(3n, 3n, null)],
      lines,
      bomPieces,
    });
    const w2 = await loadSharedPoolDemand(db, { workshopIds: [2n] });
    expect(w2.map((r) => r.productionInvoiceItemId)).toEqual([2n]);
    const w1 = await loadSharedPoolDemand(db, { workshopIds: [1n] });
    expect(w1.map((r) => r.productionInvoiceItemId)).toEqual([1n, 3n]);
  });
});

describe('sharedPoolIncomingQty', () => {
  it('cộng (số thực mua - đã nhận) của dòng còn mở; số mua > cần mua thì lấy số mua', () => {
    expect(
      sharedPoolIncomingQty([
        { buyQty: dec(36), orderQty: null, receivedQty: dec(0) },
        { buyQty: dec(10), orderQty: dec(12), receivedQty: dec(5) },
      ]),
    ).toBe(43);
  });

  it('nhận vượt thì không âm', () => {
    expect(sharedPoolIncomingQty([{ buyQty: dec(10), orderQty: null, receivedQty: dec(15) }])).toBe(
      0,
    );
  });
});

describe('sharedPoolInputAvailable', () => {
  it('tồn ô không chiều dài trừ mọi giữ chỗ ACTIVE còn lại (kể cả phiếu chuyển); không âm; không làm tròn xuống', async () => {
    const db = {
      stockQuant: { aggregate: jest.fn().mockResolvedValue({ _sum: { qty: dec(20.5) } }) },
      stockReservation: {
        findMany: jest.fn().mockResolvedValue([{ quantity: dec(6), consumedQty: dec(1) }]),
      },
      warehouseTransferReservation: {
        findMany: jest.fn().mockResolvedValue([{ quantity: dec(3) }]),
      },
    } as unknown as PrismaTx;
    expect(await sharedPoolInputAvailable(db, 5n, 61n)).toBe(12.5);
  });

  it('giữ chỗ vượt tồn -> 0', async () => {
    const db = {
      stockQuant: { aggregate: jest.fn().mockResolvedValue({ _sum: { qty: dec(2) } }) },
      stockReservation: {
        findMany: jest.fn().mockResolvedValue([{ quantity: dec(9), consumedQty: dec(0) }]),
      },
      warehouseTransferReservation: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaTx;
    expect(await sharedPoolInputAvailable(db, 5n, 61n)).toBe(0);
  });
});

describe('sharedPoolWarehouseId', () => {
  it('vật tư chưa gán kho -> 400 tiếng Việt', async () => {
    const db = {
      material: { findUnique: jest.fn().mockResolvedValue({ code: 'SAT-042', warehouse: null }) },
    } as unknown as PrismaTx;
    await expect(sharedPoolWarehouseId(db, 60n, 1n)).rejects.toThrow('chưa được cấu hình Kho');
  });

  it('kho mặc định đã là của xưởng -> dùng đúng kho đó', async () => {
    const db = {
      material: {
        findUnique: jest.fn().mockResolvedValue({
          code: 'SAT-042',
          warehouse: { id: 3n, code: 'phoi-pa', kind: 'PHOI', workshopId: 1n },
        }),
      },
    } as unknown as PrismaTx;
    expect(await sharedPoolWarehouseId(db, 60n, 1n)).toBe(3n);
  });

  it('xưởng khác chưa có kho cùng loại -> câu lỗi "Xưởng của lệnh chưa có kho" (AC12)', async () => {
    const db = {
      material: {
        findUnique: jest.fn().mockResolvedValue({
          code: 'SAT-042',
          warehouse: { id: 3n, code: 'phoi-pa', kind: 'PHOI', workshopId: 1n },
        }),
      },
      warehouse: { findFirst: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaTx;
    await expect(sharedPoolWarehouseId(db, 60n, 2n)).rejects.toThrow('Xưởng của lệnh chưa có kho');
  });
});
