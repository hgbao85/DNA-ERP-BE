import { BadRequestException } from '@nestjs/common';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { MaterialYieldRecipesService } from './material-yield-recipes.service';

/** Lỗi C - tắt cờ tồn chung chỉ xét kho THẬT (kho ảo ghi số âm là bình thường). */
const dec = (n: number) => ({ toNumber: () => n });

describe('MaterialYieldRecipesService.update - tắt tồn chung (V4)', () => {
  const current = {
    id: 7n,
    outputMaterialId: 60n,
    inputMaterialId: 61n,
    piecesPerBar: 1,
    processSteps: [],
    isActive: true,
    sharedPoolSince: new Date('2026-12-05T00:00:00Z'),
    createdAt: new Date(),
    updatedAt: new Date(),
    outputMaterial: { id: 60n, code: 'SAT-042', name: 'Chốt Fi6', unit: 'kg' },
    inputMaterial: { id: 61n, code: 'SAT-006', name: 'Sắt phi', unit: 'kg' },
  };

  function build(stock: { qty: { toNumber(): number } }[]) {
    const prisma = {
      materialYieldRecipe: {
        findUnique: jest.fn().mockResolvedValue(current),
        findMany: jest.fn().mockResolvedValue([current]),
        update: jest.fn().mockResolvedValue({ ...current, sharedPoolSince: null }),
      },
      stockQuant: { findMany: jest.fn().mockResolvedValue(stock) },
      purchaseProposalItem: { count: jest.fn().mockResolvedValue(0) },
    };
    return {
      prisma,
      service: new MaterialYieldRecipesService(prisma as unknown as PrismaServiceType),
    };
  }

  it('chỉ đọc tồn ở kho thật (isVirtual = false), không đọc kho ảo đầu kỳ / nhà cung cấp', async () => {
    const { prisma, service } = build([]);
    await service.update('7', { sharedPool: false });
    expect(prisma.stockQuant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { materialId: 60n, warehouse: { isVirtual: false } },
      }),
    );
    expect(prisma.materialYieldRecipe.update).toHaveBeenCalled();
  });

  it('còn tồn ở kho thật -> 400 câu tiếng Việt, không ghi', async () => {
    const { prisma, service } = build([{ qty: dec(5) }]);
    await expect(service.update('7', { sharedPool: false })).rejects.toThrow(BadRequestException);
    expect(prisma.materialYieldRecipe.update).not.toHaveBeenCalled();
  });
});
