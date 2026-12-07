import { PrismaTx } from '../../prisma/prisma.service';
import { loadMaterialYieldNeed, materialYieldNeedKey } from './material-yield-need.util';

/**
 * Lỗi C phần 1 - AC3: số cần THEO LỆNH (chân nhôm, màn KCS) bỏ công thức đã bật tồn chung kể cả khi DB còn dòng
 * includeInWeaving = true cũ. Tách file riêng vì file này import material-yield-need.util (đang có lỗi tsc PI null).
 */
const dec = (n: number) => ({ toNumber: () => n });

const makeDb = (sharedPoolSince: Date | null) => {
  const recipe = {
    id: 7n,
    outputMaterialId: 60n,
    processSteps: ['CAT'],
    isActive: true,
    sharedPoolSince,
  };
  return {
    productionOrder: {
      findMany: jest.fn().mockResolvedValue([
        {
          bomRevisionId: 10n,
          quantity: 100,
          productionInvoiceItem: { productionInvoiceId: 5n },
        },
      ]),
    },
    materialYieldRecipe: {
      findMany: jest.fn((a?: { where?: { sharedPoolSince?: unknown } }) =>
        Promise.resolve(a?.where?.sharedPoolSince === null && sharedPoolSince ? [] : [recipe]),
      ),
    },
    pieceMaterialItem: {
      findMany: jest
        .fn()
        .mockResolvedValue([
          { bomRevisionId: 10n, pieceId: 20n, materialId: 60n, qtyPerPiece: dec(2) },
        ]),
    },
    bomPiece: {
      findMany: jest.fn().mockResolvedValue([{ bomRevisionId: 10n, pieceId: 20n, qtyPerUnit: 1 }]),
    },
    materialYieldStepBatch: { groupBy: jest.fn().mockResolvedValue([]) },
    qcReview: { findMany: jest.fn().mockResolvedValue([]) },
  } as unknown as PrismaTx;
};

describe('loadMaterialYieldNeed - tồn chung (QA lỗi C, AC3)', () => {
  const key = materialYieldNeedKey(5n, 7n, 'CAT');

  it('AC3 đối chứng: công thức chưa bật -> số cần theo lệnh = 200', async () => {
    const need = await loadMaterialYieldNeed(makeDb(null), [5n]);
    expect(need.get(key)?.required).toBe(200);
  });

  it('AC3: công thức đã bật -> không còn số cần theo lệnh (không có khoá hoặc required = 0)', async () => {
    const need = await loadMaterialYieldNeed(makeDb(new Date('2026-12-05T02:00:00Z')), [5n]);
    expect(need.get(key)?.required ?? 0).toBe(0);
  });
});
