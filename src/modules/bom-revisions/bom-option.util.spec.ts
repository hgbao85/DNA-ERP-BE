import { BomOptionKind } from '../../generated/prisma/client';
import {
  BomOptionRow,
  NO_CUSHION_MATERIAL_CODE,
  excludedMaterialIds,
  loadBomOptionExclusions,
} from './bom-option.util';
import { accessoryPlanForOrder } from '../accessory-issues/accessory-plan.util';
import { accumulateConsumableRequired } from '../production-invoices/non-steel-demand.util';

const WIRE = BomOptionKind.WIRE;
const CUSHION = BomOptionKind.CUSHION;

const option = (bomRevisionId: bigint, kind: BomOptionKind, materialId: bigint): BomOptionRow => ({
  bomRevisionId,
  kind,
  materialId,
});

describe('bom-option.util', () => {
  describe('excludedMaterialIds', () => {
    const options = [
      option(10n, WIRE, 60n),
      option(10n, WIRE, 61n),
      option(10n, WIRE, 62n),
      option(10n, CUSHION, 90n),
      option(10n, CUSHION, 91n),
    ];

    it('loại các dây đã tick mà lệnh không chọn, giữ đúng dây đã chọn', () => {
      const excluded = excludedMaterialIds(options, {
        bomRevisionId: 10n,
        wireMaterialId: 61n,
        cushionMaterialId: 90n,
      });

      expect([...excluded].sort()).toEqual(['60', '62', '91']);
    });

    it('lệnh chưa chọn một loại (null) thì KHÔNG lọc gì cho loại đó', () => {
      const excluded = excludedMaterialIds(options, {
        bomRevisionId: 10n,
        wireMaterialId: 60n,
        cushionMaterialId: null,
      });

      expect([...excluded].sort()).toEqual(['61', '62']);
    });

    it('SKU không có tick nào thì không loại gì (hành vi cũ)', () => {
      const excluded = excludedMaterialIds([], {
        bomRevisionId: 10n,
        wireMaterialId: null,
        cushionMaterialId: null,
      });

      expect(excluded.size).toBe(0);
    });

    it('bỏ qua tick của revision khác (lệnh ghim revision cũ)', () => {
      const excluded = excludedMaterialIds(options, {
        bomRevisionId: 99n,
        wireMaterialId: 60n,
        cushionMaterialId: 90n,
      });

      expect(excluded.size).toBe(0);
    });
  });

  describe('loadBomOptionExclusions', () => {
    it('nạp tick của mọi revision bằng 1 query và trả tập loại trừ theo từng lệnh', async () => {
      const findMany = jest
        .fn()
        .mockResolvedValue([
          option(10n, WIRE, 60n),
          option(10n, WIRE, 61n),
          option(11n, WIRE, 70n),
          option(11n, WIRE, 71n),
        ]);
      const db = { bomOption: { findMany } } as unknown as Parameters<
        typeof loadBomOptionExclusions
      >[0];

      const result = await loadBomOptionExclusions(db, [
        { id: 1n, bomRevisionId: 10n, wireMaterialId: 60n, cushionMaterialId: null },
        { id: 2n, bomRevisionId: 10n, wireMaterialId: 61n, cushionMaterialId: null },
        { id: 3n, bomRevisionId: 11n, wireMaterialId: null, cushionMaterialId: null },
      ]);

      expect(findMany).toHaveBeenCalledTimes(1);
      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { bomRevisionId: { in: [10n, 11n] } } }),
      );
      // Hai lệnh cùng SKU/revision nhưng khác dây: mỗi lệnh loại dây của lệnh kia.
      expect([...result.get('1')!]).toEqual(['61']);
      expect([...result.get('2')!]).toEqual(['60']);
      expect(result.get('3')!.size).toBe(0);
    });

    it('không có lệnh nào thì không query', async () => {
      const findMany = jest.fn();
      const db = { bomOption: { findMany } } as unknown as Parameters<
        typeof loadBomOptionExclusions
      >[0];

      await expect(loadBomOptionExclusions(db, [])).resolves.toEqual(new Map());
      expect(findMany).not.toHaveBeenCalled();
    });
  });
});

/**
 * Vải sofa (12/12/2026): vải khai ở mảnh gỗ (mỗi màu 1 dòng "Gỗ / vải / mút") là tick CUSHION của bản định mức - dòng đơn chọn 1 màu,
 * màu kia bị loại ở CẢ kế hoạch xuất phụ kiện lẫn nhu cầu mua (2 nơi dùng chung excludedMaterialIds).
 */
describe('"Không nệm" và bao bì theo nệm (26/12/2026, I62 / I63)', () => {
  const NONE = 500n;
  const base = { bomRevisionId: 30n, wireMaterialId: null };
  const orders = [
    { id: 1n, ...base, cushionMaterialId: 90n },
    { id: 2n, ...base, cushionMaterialId: NONE },
    { id: 3n, ...base, cushionMaterialId: null },
  ];
  const optionRows = [
    { ...option(30n, CUSHION, 90n), material: { code: 'VTK-1155' } },
    { ...option(30n, CUSHION, NONE), material: { code: NO_CUSHION_MATERIAL_CODE } },
  ];
  const packaging = [
    { bomRevisionId: 30n, materialId: 701n, withCushion: true },
    { bomRevisionId: 30n, materialId: 702n, withCushion: false },
  ];
  const client = (options: unknown[], rows: unknown[]) => ({
    bomOption: { findMany: jest.fn().mockResolvedValue(options) },
    bomAccessoryItem: { findMany: jest.fn().mockResolvedValue(rows) },
  });

  it('có nệm: bỏ thùng không nệm; không nệm: bỏ nệm + thùng có nệm; chưa chọn: không bỏ gì', async () => {
    const r = await loadBomOptionExclusions(client(optionRows, packaging) as never, orders);
    expect([...r.get('1')!].sort()).toEqual(['500', '702']);
    expect([...r.get('2')!].sort()).toEqual(['701', '90']);
    expect([...r.get('3')!]).toEqual([]);
  });

  it('nhu cầu mua: mỗi lệnh chỉ cộng đúng nệm + đúng thùng của mình', async () => {
    const dec = (n: number) => ({ toNumber: () => n });
    const line = (materialId: bigint, q = 1) => ({
      bomRevisionId: 30n,
      materialId,
      qtyPerUnit: dec(q),
    });
    const excluded = await loadBomOptionExclusions(client(optionRows, packaging) as never, orders);
    const r = accumulateConsumableRequired(
      [
        { ...orders[0], quantity: 100 },
        { ...orders[1], quantity: 40 },
      ] as never,
      {
        bomPieces: [],
        pieceMaterialItems: [],
        consumableBoms: [],
        accessoryItems: [line(90n), line(701n), line(702n), line(800n, 2)],
      } as never,
      excluded,
    );
    expect(Object.fromEntries(r.requiredByMaterial)).toEqual({
      90: 100,
      701: 100,
      702: 40,
      800: 280,
    });
  });

  it('SKU không có tick "Không nệm": không đọc bao bì (chạy y như trước)', async () => {
    const c = client([optionRows[0]], packaging);
    await loadBomOptionExclusions(c as never, orders);
    expect(c.bomAccessoryItem.findMany).not.toHaveBeenCalled();
  });
});

describe('vải sofa theo dòng đơn - đi qua excludedMaterialIds', () => {
  const options = [option(20n, CUSHION, 71n), option(20n, CUSHION, 72n)];
  const order = {
    id: 5n,
    bomRevisionId: 20n,
    quantity: 3,
    wireMaterialId: null,
    cushionMaterialId: 72n,
    warehouseCode: 'thanh-pham',
  };
  // Mảnh "Đệm ngồi" 2 mảnh / bộ: vải xám 71 hoặc vải be 72 (1,5 m / mảnh), mút 80 (1 tấm / mảnh, không phải lựa chọn).
  const woodPieces = [{ bomRevisionId: 20n, pieceId: 9n, qtyPerUnit: 2 }];
  const woodMaterials = [
    { bomRevisionId: 20n, pieceId: 9n, materialId: 71n, qtyPerPiece: 1.5 },
    { bomRevisionId: 20n, pieceId: 9n, materialId: 72n, qtyPerPiece: 1.5 },
    { bomRevisionId: 20n, pieceId: 9n, materialId: 80n, qtyPerPiece: 1 },
  ];

  it('xuất phụ kiện theo lệnh chỉ có vải màu đã chọn + mút', () => {
    const plan = accessoryPlanForOrder(
      order,
      excludedMaterialIds(options, order),
      [],
      woodPieces,
      woodMaterials,
    );
    expect(plan.map((l) => [l.materialId, l.plannedQty])).toEqual([
      [72n, 9],
      [80n, 6],
    ]);
  });

  it('nhu cầu mua chỉ cộng vải màu đã chọn', () => {
    const dec = (n: number) => ({ toNumber: () => n });
    const excluded = new Map([[order.id.toString(), excludedMaterialIds(options, order)]]);
    const r = accumulateConsumableRequired(
      [order] as never,
      {
        bomPieces: woodPieces,
        pieceMaterialItems: woodMaterials.map((m) => ({ ...m, qtyPerPiece: dec(m.qtyPerPiece) })),
        consumableBoms: [],
        accessoryItems: [],
      },
      excluded,
    );
    expect(r.requiredByMaterial.has('71')).toBe(false);
    expect(r.requiredByMaterial.get('72')).toBe(9);
    expect(r.requiredByMaterial.get('80')).toBe(6);
  });
});
