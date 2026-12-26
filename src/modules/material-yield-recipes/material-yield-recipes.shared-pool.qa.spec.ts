import { BadRequestException } from '@nestjs/common';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { UpdateMaterialYieldRecipeDto } from './dto/update-material-yield-recipe.dto';
import { MaterialYieldRecipesService } from './material-yield-recipes.service';

/**
 * Lỗi C phần 1 - AC1 (bật / tắt cờ "Theo tồn chung"), AC2 (vế 1: vật tư ra có dòng tick "đi kèm đan"), AC3 (phần theo lệnh
 * của công thức đã bật bị bỏ kể cả khi DB còn dòng includeInWeaving = true cũ).
 */
const dec = (n: number) => ({ toNumber: () => n });

/** DTO chưa có trường `sharedPool` ở bản khung: kiểu cục bộ, không `any`. */
type UpdateWithSharedPool = UpdateMaterialYieldRecipeDto & { sharedPool?: boolean };

interface RecipeRow {
  id: bigint;
  outputMaterialId: bigint;
  inputMaterialId: bigint;
  piecesPerBar: number;
  processSteps: string[];
  isActive: boolean;
  sharedPoolSince: Date | null;
  createdAt: Date;
  updatedAt: Date;
  outputMaterial: Record<string, unknown>;
  inputMaterial: Record<string, unknown>;
}

const OUT_ID = 60n;
const IN_ID = 61n;

const recipeRow = (sharedPoolSince: Date | null): RecipeRow => ({
  id: 7n,
  outputMaterialId: OUT_ID,
  inputMaterialId: IN_ID,
  piecesPerBar: 1,
  processSteps: ['CAT'],
  isActive: true,
  sharedPoolSince,
  createdAt: new Date('2026-12-01T00:00:00Z'),
  updatedAt: new Date('2026-12-01T00:00:00Z'),
  outputMaterial: {
    id: OUT_ID,
    code: 'SAT-042',
    name: 'Chốt Fi6',
    unit: 'kg',
    warehouseId: 3n,
    warehouse: { id: 3n },
  },
  inputMaterial: {
    id: IN_ID,
    code: 'SAT-PHI-06',
    name: 'Sắt phi 6',
    unit: 'kg',
    warehouseId: 4n,
    warehouse: { id: 4n },
  },
});

/** Bảng giả: findMany / findFirst / count / aggregate cùng trả theo `rows`, bất kể `where`. */
const model = (rows: unknown[] = []) => ({
  findMany: jest.fn().mockResolvedValue(rows),
  findFirst: jest.fn().mockResolvedValue(rows[0] ?? null),
  findUnique: jest.fn().mockResolvedValue(rows[0] ?? null),
  count: jest.fn().mockResolvedValue(rows.length),
  groupBy: jest.fn().mockResolvedValue([]),
  aggregate: jest.fn().mockResolvedValue({ _sum: { qty: null, buyQty: null } }),
});

describe('MaterialYieldRecipesService - tồn chung (QA lỗi C)', () => {
  let current: RecipeRow;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- giả lập prisma nhiều bảng, mock tối thiểu như spec cũ
  let prisma: Record<string, any>;
  let service: MaterialYieldRecipesService;
  let updateFn: jest.Mock;

  const build = (over: Record<string, unknown> = {}) => {
    prisma = {
      materialYieldRecipe: {
        findUnique: jest.fn(() => Promise.resolve(current)),
        findMany: jest.fn((a?: { where?: { sharedPoolSince?: unknown } }) =>
          // Giữ đúng ngữ nghĩa Prisma nếu Dev lọc ngay trong where (sharedPoolSince: null).
          Promise.resolve(
            a?.where?.sharedPoolSince === null && current.sharedPoolSince ? [] : [current],
          ),
        ),
        update: (updateFn = jest.fn((a: { data: Record<string, unknown> }) => {
          const merged = { ...current } as Record<string, unknown>;
          for (const [k, v] of Object.entries(a.data)) if (v !== undefined) merged[k] = v;
          return Promise.resolve(merged);
        })),
      },
      material: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      materialYieldRecipeIssue: model([]),
      $queryRaw: jest.fn().mockResolvedValue([]),
      pieceMaterialItem: model([]),
      purchaseProposalItem: model([]),
      stockQuant: model([]),
      productionOrder: model([]),
      bomPiece: model([]),
      ...over,
    };
    prisma.$transaction = jest.fn((cb: (t: unknown) => unknown) => Promise.resolve(cb(prisma)));
    service = new MaterialYieldRecipesService(prisma as unknown as PrismaServiceType);
  };

  const patch = (dto: UpdateWithSharedPool) => service.update('7', dto);
  const sinceOf = (r: unknown): string | null | undefined =>
    (r as { sharedPoolSince?: string | null }).sharedPoolSince;

  describe('AC1 - bật cờ', () => {
    it('AC1: PATCH sharedPool=true ghi sharedPoolSince = giờ bật và trả ISO trong response', async () => {
      current = recipeRow(null);
      build();
      const before = Date.now();
      const res = await patch({ sharedPool: true });
      const data = (updateFn.mock.calls[0] as [{ data: Record<string, unknown> }])[0].data;
      expect(data.sharedPoolSince).toBeInstanceOf(Date);
      expect((data.sharedPoolSince as Date).getTime()).toBeGreaterThanOrEqual(before);
      expect(sinceOf(res)).toBe((data.sharedPoolSince as Date).toISOString());
    });

    it('AC1: công thức đã bật rồi, bật lại -> giữ giờ cũ', async () => {
      const old = new Date('2026-12-05T02:00:00Z');
      current = recipeRow(old);
      build();
      const res = await patch({ sharedPool: true });
      expect(sinceOf(res)).toBe(old.toISOString());
    });

    it('AC1/AC2: vật tư ra còn dòng tick "đi kèm đan" ở SKU X -> 400 nêu mã vật tư ra + mã SKU, không ghi', async () => {
      current = recipeRow(null);
      const tickRow = {
        id: 1n,
        bomRevisionId: 10n,
        mfgProductId: 2n,
        pieceId: 20n,
        materialId: OUT_ID,
        includeInWeaving: true,
        qtyPerPiece: dec(2),
        mfgProduct: { id: 2n, factoryCode: 'SKU-X', name: 'Ghe X' },
        bomRevision: {
          id: 10n,
          status: 'ACTIVE',
          mfgProductId: 2n,
          mfgProduct: { id: 2n, factoryCode: 'SKU-X', name: 'Ghe X' },
        },
        material: { id: OUT_ID, code: 'SAT-042' },
      };
      build({ pieceMaterialItem: model([tickRow]) });
      const err = await patch({ sharedPool: true }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(BadRequestException);
      const msg = (err as BadRequestException).message;
      expect(msg).toContain('Không bật tồn chung được');
      expect(msg).toContain('SAT-042');
      expect(msg).toContain('SKU-X');
      expect(updateFn).not.toHaveBeenCalled();
    });
  });

  describe('4b-13 - tắt cờ', () => {
    it('tắt khi còn dòng mua tồn chung mở -> 400 "Không tắt tồn chung được"', async () => {
      current = recipeRow(new Date('2026-12-05T02:00:00Z'));
      build({
        purchaseProposalItem: model([
          { id: 1n, sharedPool: true, status: 'NEW', buyQty: dec(36), receivedQty: dec(0) },
        ]),
      });
      const err = await patch({ sharedPool: false }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).message).toContain('Không tắt tồn chung được');
      expect(updateFn).not.toHaveBeenCalled();
    });

    it('tắt khi còn tồn vật tư ra khác 0 -> 400 "Không tắt tồn chung được"', async () => {
      current = recipeRow(new Date('2026-12-05T02:00:00Z'));
      build({ stockQuant: model([{ materialId: OUT_ID, warehouseId: 3n, qty: dec(5) }]) });
      const err = await patch({ sharedPool: false }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).message).toContain('Không tắt tồn chung được');
    });

    it('tắt khi không còn tồn, không còn dòng mua mở -> được, sharedPoolSince = null', async () => {
      current = recipeRow(new Date('2026-12-05T02:00:00Z'));
      build();
      const res = await patch({ sharedPool: false });
      expect(sinceOf(res)).toBeNull();
    });
  });

  describe('AC3 - phần THEO LỆNH bỏ qua công thức đã bật (DB còn dòng includeInWeaving = true cũ)', () => {
    const setupDemand = (sharedPoolSince: Date | null) => {
      current = recipeRow(sharedPoolSince);
      build({
        productionOrder: model([{ id: 1n, bomRevisionId: 10n, quantity: 100 }]),
        pieceMaterialItem: {
          ...model(),
          findMany: jest.fn().mockResolvedValue([
            {
              bomRevisionId: 10n,
              pieceId: 20n,
              materialId: OUT_ID,
              qtyPerPiece: dec(2),
              includeInWeaving: true,
            },
          ]),
        },
        bomPiece: model([{ bomRevisionId: 10n, pieceId: 20n, qtyPerUnit: 1 }]),
        qcReview: { aggregate: jest.fn().mockResolvedValue({ _sum: { failedQty: null } }) },
      });
    };

    it('AC3 đối chứng: công thức chưa bật vẫn ra nhu cầu theo lệnh (200 = 100 x 2)', async () => {
      setupDemand(null);
      const rows = await service.getProductionDemand('500');
      expect(rows).toHaveLength(1);
      expect(rows[0]?.requiredOutputQty).toBe(200);
    });

    it('AC3: getProductionDemand bỏ công thức đã bật', async () => {
      setupDemand(new Date('2026-12-05T02:00:00Z'));
      expect(await service.getProductionDemand('500')).toEqual([]);
    });

    it('AC3: plannedInputQtyForPi của công thức đã bật = 0', async () => {
      setupDemand(new Date('2026-12-05T02:00:00Z'));
      const recipeArg = {
        outputMaterialId: OUT_ID,
        piecesPerBar: 1,
        sharedPoolSince: new Date('2026-12-05T02:00:00Z'),
      };
      expect(
        await service.plannedInputQtyForPi(prisma as unknown as PrismaServiceType, 500n, recipeArg),
      ).toBe(0);
    });
  });
});
