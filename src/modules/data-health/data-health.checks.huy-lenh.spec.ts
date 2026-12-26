import { PrismaServiceType } from '../../prisma/prisma.service';
import { DATA_HEALTH_CHECKS } from './data-health.checks';

/** 26/12/2026: phép kiểm cho dòng mua còn sót sau huỷ và vật tư lấy từ 2 nguồn mua. */
describe('data-health - huỷ lệnh & 2 nguồn mua', () => {
  const check = (code: string) => DATA_HEALTH_CHECKS.find((c) => c.code === code);
  const load = (code: string, db: unknown) =>
    check(code)!.load!(db as PrismaServiceType, new Date());
  const qty = (n: number) => ({ toNumber: () => n });
  const rows = (value: unknown[]) => ({ findMany: jest.fn().mockResolvedValue(value) });

  it('H4: phép kiểm lệnh đã huỷ soát cả dòng đã ký còn số cần lớn hơn đã nhận', () => {
    const sql = check('CANCELLED_PI_UNBOUGHT_PURCHASE')!.sql!.sql;
    expect(sql).toContain('it.status = \'PURCHASING\' AND it."buyQty" > it."receivedQty"');
  });

  it('H3: chỉ báo vật tư không SKU nào còn dùng, bỏ sắt cây', async () => {
    const line = (id: bigint, materialId: bigint, systemKey: string | null) => ({
      id,
      materialId,
      buyQty: qty(20),
      stockLengthMm: null,
      material: {
        code: `VT${materialId}`,
        name: `Vật tư ${materialId}`,
        steelSubGroup: null,
        materialGroup: { systemKey },
      },
      proposal: { productionInvoiceId: 7n },
    });
    const db = {
      purchaseProposalItem: rows([
        line(1n, 100n, null),
        line(2n, 200n, null),
        line(3n, 300n, 'STEEL_BAR'),
      ]),
      productionInvoice: rows([
        {
          id: 7n,
          code: 'PI-7',
          items: [{ lsxCode: null, cancelledAt: null, productionOrder: {} }],
        },
      ]),
      productionOrder: rows([
        {
          id: 9n,
          quantity: 1,
          bomRevisionId: 1n,
          productVariantId: null,
          productionInvoiceItem: { productionInvoiceId: 7n, warehouseCode: null },
        },
      ]),
      bomPiece: rows([]),
      pieceMaterialItem: rows([]),
      consumableBom: rows([{ bomRevisionId: 1n, materialId: 100n, qtyPerUnit: qty(1) }]),
      bomAccessoryItem: rows([]),
      bomOption: rows([]),
      pieceMaterialYield: rows([]),
      materialYieldRecipe: rows([]),
      cuttingProposalLine: rows([]),
    };

    const result = await load('PURCHASE_LINE_MATERIAL_UNUSED', db);

    expect(result).toEqual([
      { entity_key: 'ppi:2', lenh: 'PI-7', vat_tu: 'VT200', ten: 'Vật tư 200', can_mua: 20 },
    ]);
  });

  it('D3: vật tư thuộc 2 nguồn thì báo; công thức tồn chung không tính', async () => {
    const db = {
      bomRevision: rows([{ id: 1n }]),
      bomPiece: rows([]),
      pieceMaterialItem: rows([]),
      consumableBom: rows([{ materialId: 100n }]),
      bomAccessoryItem: rows([]),
      pieceMaterialYield: rows([{ materialId: 100n }, { materialId: 200n }]),
      materialYieldRecipe: rows([]),
      cuttingProposalLine: rows([]),
      material: rows([{ id: 100n, code: 'VT100', name: 'Thanh' }]),
    };

    const result = await load('MATERIAL_TWO_PURCHASE_SOURCES', db);

    expect(result).toEqual([
      { entity_key: 'material:100', vat_tu: 'VT100', ten: 'Thanh', nguon: 'theo mảnh, tiêu hao' },
    ]);
    expect(db.material.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: [100n] } } }),
    );
    expect(db.materialYieldRecipe.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { isActive: true, sharedPoolSince: null } }),
    );
  });
});
