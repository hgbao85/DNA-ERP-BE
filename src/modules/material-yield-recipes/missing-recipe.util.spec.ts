import type { PrismaServiceType } from '../../prisma/prisma.service';
import { DATA_HEALTH_CHECKS } from '../data-health/data-health.checks';
import { loadMissingYieldRecipes } from './missing-recipe.util';

const dec = (n: number) => ({ toNumber: () => n });

/** Bản ghi mẫu: pat 1 dùng ở SKU A (đang dùng, 2 lệnh), pat 2 chỉ ở bản nháp, pat 3 ở bản đã nghỉ còn 1 lệnh, pat 4 không ai dùng. */
function makeDb(
  recipes: { outputMaterialId: bigint; isActive: boolean; sharedPoolSince: Date | null }[] = [],
  weaving = false,
) {
  const orders = [
    { bomRevisionId: 10n, quantity: 100, productionInvoiceItem: { productionInvoiceId: 1n } },
    { bomRevisionId: 10n, quantity: 50, productionInvoiceItem: { productionInvoiceId: 2n } },
    { bomRevisionId: 12n, quantity: 7, productionInvoiceItem: { productionInvoiceId: 3n } },
  ];
  const lines = [
    {
      bomRevisionId: 10n,
      pieceId: 1n,
      materialId: 1n,
      qtyPerPiece: dec(4),
      includeInWeaving: weaving,
    },
    {
      bomRevisionId: 10n,
      pieceId: 2n,
      materialId: 1n,
      qtyPerPiece: dec(1),
      includeInWeaving: false,
    },
    {
      bomRevisionId: 11n,
      pieceId: 3n,
      materialId: 2n,
      qtyPerPiece: dec(2),
      includeInWeaving: false,
    },
    {
      bomRevisionId: 12n,
      pieceId: 4n,
      materialId: 3n,
      qtyPerPiece: dec(2),
      includeInWeaving: weaving,
    },
  ];
  const orderFindMany = jest.fn().mockResolvedValue(orders);
  const db = {
    material: {
      findMany: jest
        .fn()
        .mockResolvedValue(
          [1n, 2n, 3n, 4n].map((id) => ({ id, code: `P${id}`, name: `Pat ${id}`, unit: 'Cái' })),
        ),
    },
    materialYieldRecipe: { findMany: jest.fn().mockResolvedValue(recipes) },
    pieceMaterialItem: {
      findMany: jest.fn(({ where }: { where: { materialId: { in: bigint[] } } }) =>
        Promise.resolve(lines.filter((l) => where.materialId.in.includes(l.materialId))),
      ),
    },
    bomRevision: {
      findMany: jest.fn().mockResolvedValue([
        { id: 10n, status: 'ACTIVE', mfgProduct: { name: 'A' } },
        { id: 11n, status: 'DRAFT', mfgProduct: { name: 'B' } },
        { id: 12n, status: 'RETIRED', mfgProduct: { name: 'C' } },
      ]),
    },
    bomPiece: {
      findMany: jest.fn().mockResolvedValue([
        { bomRevisionId: 10n, pieceId: 1n, qtyPerUnit: 2 },
        { bomRevisionId: 10n, pieceId: 2n, qtyPerUnit: 1 },
        { bomRevisionId: 12n, pieceId: 4n, qtyPerUnit: 1 },
      ]),
    },
    productionOrder: { findMany: orderFindMany },
    productionInvoice: {
      findMany: jest.fn().mockResolvedValue([1n, 2n, 3n].map((id) => ({ id, code: `PI-${id}` }))),
    },
    productionInvoiceItem: {
      findMany: jest.fn().mockResolvedValue([{ productionInvoiceId: 1n, lsxCode: 'GG-001' }]),
    },
  };
  return { db: db as unknown as PrismaServiceType, orderFindMany };
}

describe('loadMissingYieldRecipes', () => {
  it('nêu pat đang dùng, cộng số cần mọi mảnh và mọi lệnh; bỏ bản nháp và pat không ai dùng', async () => {
    const rows = await loadMissingYieldRecipes(makeDb().db);
    expect(rows.map((r) => r.code)).toEqual(['P1', 'P3']);
    // (2 mảnh × 4 + 1 mảnh × 1) × 150 bộ
    expect(rows[0]).toMatchObject({
      products: ['A'],
      lenhCodes: ['GG-001', 'PI-2'],
      requiredQty: 1350,
      hasInactiveRecipe: false,
    });
    // Định mức đã nghỉ nhưng còn lệnh chạy theo bản đó thì vẫn báo.
    expect(rows[1]).toMatchObject({ products: ['C'], lenhCodes: ['PI-3'], requiredQty: 14 });
  });

  it('công thức đang bật và đã theo tồn chung thì hết báo; công thức đang tắt vẫn báo và nói rõ là đang tắt', async () => {
    const rows = await loadMissingYieldRecipes(
      makeDb([
        { outputMaterialId: 1n, isActive: true, sharedPoolSince: new Date() },
        { outputMaterialId: 3n, isActive: false, sharedPoolSince: null },
      ]).db,
    );
    expect(rows.map((r) => [r.code, r.hasInactiveRecipe])).toEqual([['P3', true]]);
  });

  it('có công thức mà chưa bật tồn chung: báo needsSharedPool, đứng sau nhóm chưa có công thức', async () => {
    const recipe = { outputMaterialId: 1n, isActive: true, sharedPoolSince: null };
    const rows = await loadMissingYieldRecipes(makeDb([recipe]).db);
    expect(rows.map((r) => [r.code, r.needsSharedPool, r.requiredQty])).toEqual([
      ['P3', false, 14],
      ['P1', true, 1350],
    ]);
  });

  it('chưa bật tồn chung: dòng đi kèm xuất đan đã được tính mua theo lệnh nên không báo', async () => {
    const recipe = (id: bigint) => ({
      outputMaterialId: id,
      isActive: true,
      sharedPoolSince: null,
    });
    const rows = await loadMissingYieldRecipes(makeDb([recipe(1n), recipe(3n)], true).db);
    // P1 chỉ còn mảnh không đi kèm xuất đan: 1 × 150; P3 chỉ có dòng đi kèm xuất đan nên không nêu.
    expect(rows.map((r) => [r.code, r.requiredQty])).toEqual([['P1', 150]]);
  });

  it('chỉ xét lệnh chưa huỷ và chưa Kết thúc', async () => {
    const { db, orderFindMany } = makeDb();
    await loadMissingYieldRecipes(db);
    const [args] = orderFindMany.mock.calls[0] as [{ where: unknown }];
    expect(args.where).toMatchObject({
      floorStage: { not: 'FINISHED' },
      status: { not: 'CANCELLED' },
    });
  });

  it('phép kiểm dữ liệu trả đúng các cột đã khai', async () => {
    const check = DATA_HEALTH_CHECKS.find((c) => c.code === 'YIELD_RECIPE_MISSING')!;
    const rows = await check.load!(makeDb().db, new Date());
    expect(rows[0]).toEqual({
      entity_key: 'material:1',
      vat_tu: 'P1',
      ten: 'Pat 1',
      sku: 'A',
      lenh: 'GG-001, PI-2',
      can: 1350,
    });
    expect(Object.keys(rows[0]).sort()).toEqual(
      ['entity_key', ...check.columns.map((c) => c.key)].sort(),
    );
  });

  it('hai phép kiểm chia đúng nhóm, không trùng nhau', async () => {
    const { db } = makeDb([{ outputMaterialId: 1n, isActive: true, sharedPoolSince: null }]);
    const run = async (code: string) =>
      (await DATA_HEALTH_CHECKS.find((c) => c.code === code)!.load!(db, new Date())).map(
        (r) => r.vat_tu,
      );
    expect(await run('YIELD_RECIPE_MISSING')).toEqual(['P3']);
    expect(await run('YIELD_RECIPE_NOT_SHARED_POOL')).toEqual(['P1']);
  });
});
