import { PurchaseProposalStatus, StockReservationRefType } from '../../generated/prisma/client';
import { MaterialYieldRecipesService } from '../material-yield-recipes/material-yield-recipes.service';
import {
  DemandOrder,
  PreviewContext,
  PreviewExistingItem,
  loadPreviewCells,
  previewCellKey,
  previewNewBuyQty,
  accumulateConsumableRequired,
  addBarNeed,
  accumulatePieceBarsNeeded,
  groupPieceRequiredByRevision,
  missingWarehousePreviewMessage,
  neededWithOwnOutput,
  nonSteelBuyQty,
  nonSteelUsableQty,
  recipeInputNeeds,
  recipeOwnRequiredOutput,
  virtualSharedPoolRemainingByOutput,
  wastePctToBuy,
} from './non-steel-demand.util';

const dec = (n: number) => ({ toNumber: () => n });
const order = (id: bigint, rev: bigint, quantity: number): DemandOrder => ({
  id,
  bomRevisionId: rev,
  quantity,
  wireMaterialId: null,
  cushionMaterialId: null,
  warehouseCode: null,
});

describe('nonSteelBuyQty (công thức số mua dùng chung 3 nguồn)', () => {
  it('AC-1.1: cần 40, hao mua 5 %, khả dụng 10, không làm tròn -> mua 32', () => {
    const r = nonSteelBuyQty({
      required: 40,
      available: 10,
      ownConsumedQty: 0,
      inTransitQty: 0,
      wastePct: 5,
      purchaseRoundUp: null,
      defaultRoundUp: false,
    });
    expect(r.buyQty).toBe(32);
    expect(r.consumeQty).toBe(10);
  });

  it('trừ cả phần lệnh đã xuất và hàng đang chuyển từ xưởng cũ', () => {
    const r = nonSteelBuyQty({
      required: 40,
      available: 5,
      ownConsumedQty: 10,
      inTransitQty: 5,
      wastePct: 0,
      purchaseRoundUp: null,
      defaultRoundUp: false,
    });
    expect(r.buyQty).toBe(20);
    expect(r.consumeQty).toBe(5);
    expect(nonSteelUsableQty({ available: 5, ownConsumedQty: 10, inTransitQty: 5 })).toBe(20);
  });

  it('làm tròn lên: tiêu hao chỉ khi true; vật tư thành phẩm trừ khi false', () => {
    const base = {
      required: 10.2,
      available: 0,
      ownConsumedQty: 0,
      inTransitQty: 0,
      wastePct: 0,
    };
    expect(nonSteelBuyQty({ ...base, purchaseRoundUp: null, defaultRoundUp: false }).buyQty).toBe(
      10.2,
    );
    expect(nonSteelBuyQty({ ...base, purchaseRoundUp: true, defaultRoundUp: false }).buyQty).toBe(
      11,
    );
    expect(nonSteelBuyQty({ ...base, purchaseRoundUp: null, defaultRoundUp: true }).buyQty).toBe(
      11,
    );
    expect(nonSteelBuyQty({ ...base, purchaseRoundUp: false, defaultRoundUp: true }).buyQty).toBe(
      10.2,
    );
  });

  it('tồn đủ cả phần đệm hao -> 0', () => {
    expect(
      nonSteelBuyQty({
        required: 10,
        available: 50,
        ownConsumedQty: 0,
        inTransitQty: 0,
        wastePct: 5,
        purchaseRoundUp: null,
        defaultRoundUp: false,
      }).buyQty,
    ).toBe(0);
  });

  // Test canh hồi quy (22/12/2026, P0-AC8): xanh trên code hiện tại. Làm tròn hàng đếm chỉ xảy ra ở
  // bước GỘP theo vật tư (lượt mua / xuất), KHÔNG làm tròn từng lệnh ở công thức số mua này.
  it('P0-AC8: tiêu hao "Cái", ô làm tròn trống, 3 lệnh cùng cần 0,24 -> mỗi dòng vẫn 0,24', () => {
    for (let lenh = 0; lenh < 3; lenh++) {
      const r = nonSteelBuyQty({
        required: 0.24,
        available: 0,
        ownConsumedQty: 0,
        inTransitQty: 0,
        wastePct: 0,
        purchaseRoundUp: null,
        defaultRoundUp: false,
      });
      expect(r.buyQty).toBe(0.24);
    }
  });
});

describe('accumulateConsumableRequired', () => {
  const data = {
    bomPieces: [{ bomRevisionId: 1n, pieceId: 10n, qtyPerUnit: 2 }],
    pieceMaterialItems: [
      { bomRevisionId: 1n, pieceId: 10n, materialId: 100n, qtyPerPiece: dec(3) },
      { bomRevisionId: 1n, pieceId: 10n, materialId: 101n, qtyPerPiece: dec(1) },
    ],
    consumableBoms: [{ bomRevisionId: 1n, materialId: 200n, qtyPerUnit: dec(0.5) }],
    accessoryItems: [
      { bomRevisionId: 1n, materialId: 300n, qtyPerUnit: dec(1), spec: ' 1m6 ' },
      { bomRevisionId: 1n, materialId: 300n, qtyPerUnit: dec(2), spec: null },
    ],
  };

  it('nhân SL mảnh x SL SKU x định mức; loại dây không chọn; tách quy cách nệm', () => {
    const o = order(-5n, 1n, 4);
    const excluded = new Map([[o.id.toString(), new Set(['101'])]]);
    const r = accumulateConsumableRequired([o], data, excluded);
    expect(r.requiredByMaterial.get('100')).toBe(2 * 4 * 3);
    expect(r.requiredByMaterial.has('101')).toBe(false);
    expect(r.requiredByMaterial.get('200')).toBe(2);
    expect(r.requiredByMaterial.get('300')).toBe(12);
    expect([...r.requiredBySpec.get('300')!.entries()].sort()).toEqual([
      ['', 8],
      ['1m6', 4],
    ]);
    expect([...r.orderIdsByMaterial.get('100')!]).toEqual(['-5']);
  });

  it('mảnh không thuộc BOM của lệnh bị bỏ qua, không ném', () => {
    const r = accumulateConsumableRequired(
      [order(1n, 2n, 1)],
      { ...data, pieceMaterialItems: [] },
      new Map(),
    );
    expect(r.requiredByMaterial.size).toBe(0);
  });
});

const pieces = (s: Partial<Record<'usable' | 'taken' | 'made', [string, number][]>>) => ({
  usable: new Map(s.usable),
  taken: new Map(s.taken),
  made: new Map(s.made),
});

describe('vật tư thành phẩm theo mảnh', () => {
  const bomPieces = [{ bomRevisionId: 1n, pieceId: 10n, qtyPerUnit: 2 }];
  const yields = new Map([['1:10', [{ materialId: 500n, qtyPerPiece: 3, piecesPerBar: 10 }]]]);

  it('trừ mảnh đã có rồi quy ra số cây, làm tròn lên', () => {
    const groups = groupPieceRequiredByRevision([order(1n, 1n, 5)], bomPieces);
    expect(groups).toHaveLength(1);
    expect(groups[0].required).toBe(10);
    const bars = accumulatePieceBarsNeeded(groups, yields, pieces({ usable: [['10', 4]] }));
    // còn thiếu 6 mảnh x 3 miếng / 10 miếng mỗi cây = 1,8 -> 2 cây
    expect(bars.get('500')).toMatchObject({ bars: 2, lifetimeBars: 2, onHandPieces: 4 });
    expect([...bars.get('500')!.orderIds]).toEqual(['1']);
  });

  it('mảnh chưa khai định mức nguyên liệu thì bỏ qua', () => {
    const groups = groupPieceRequiredByRevision([order(1n, 1n, 5)], bomPieces);
    expect(accumulatePieceBarsNeeded(groups, new Map(), pieces({})).size).toBe(0);
  });
});

describe('lệnh đã làm một phần: số cây cần', () => {
  /** Còn phải mua, chưa kể tồn. */
  const buy = (goods: { missing: number; made: number; perBar: number }[], issued: number) => {
    const need = { bars: 0, lifetimeBars: 0 };
    for (const g of goods) addBarNeed(need, g);
    return Math.max(0, neededWithOwnOutput(need, issued) - issued);
  };

  it.each([
    // còn phải làm, đã làm ra, cây đã xuất -> còn phải mua (1 cây ra 1)
    [100, 0, 0, 100],
    [100, 0, 60, 40],
    [70, 30, 60, 40],
    [40, 60, 60, 40],
    [40, 60, 40, 40],
    [20, 80, 100, 0],
    [0, 100, 60, 0],
    // làm ra 60 mà cây chưa ghi xuất
    [40, 60, 0, 40],
  ])('còn thiếu %i, đã làm %i, đã xuất %i cây: mua %i', (missing, made, issued, expected) => {
    expect(buy([{ missing, made, perBar: 1 }], issued)).toBe(expected);
  });

  it('% hao chỉ cộng khi còn hàng phải làm', () => {
    expect(wastePctToBuy({ bars: 0, lifetimeBars: 100 }, 1)).toBe(0);
    expect(wastePctToBuy({ bars: 1, lifetimeBars: 100 }, 1)).toBe(1);
  });

  it('cây cắt dở cho nốt phần còn lại: cần 100, 1 cây ra 10, xuất 10 cây, mới làm 95 -> không mua', () => {
    expect(buy([{ missing: 5, made: 95, perBar: 10 }], 10)).toBe(0);
  });

  it('2 loại hàng chung vật tư: hàng làm xong rồi không phủ hàng chưa làm', () => {
    // A cần 50 đã xong bằng 50 cây; B cần 50 chưa làm.
    const goods = [
      { missing: 0, made: 50, perBar: 1 },
      { missing: 50, made: 0, perBar: 1 },
    ];
    expect(buy(goods, 50)).toBe(50);
    expect(buy(goods, 70)).toBe(30);
  });

  it('sai số số thực không đẻ thêm cây', () => {
    const need = { bars: 0, lifetimeBars: 0 };
    addBarNeed(need, { missing: 0.1 * 3, made: 0, perBar: 0.3 });
    expect(need).toEqual({ bars: 1, lifetimeBars: 1 });
  });

  it('quét ngẫu nhiên: mua xong thì vừa đủ cây làm nốt', () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let i = 0; i < 5000; i++) {
      const goods = Array.from({ length: 1 + rnd(3) }, () => {
        const perBar = 1 + rnd(12);
        const planned = 1 + rnd(200);
        const made = rnd(planned + 1);
        return { perBar, made, missing: planned - made };
      });
      // Cây đã cắt cho từng loại hàng, cộng cây đã xuất mà chưa cắt.
      const used = goods.reduce((sum, g) => sum + Math.ceil(g.made / g.perBar), 0);
      const uncut = rnd(20);
      const stillToCut = goods.reduce(
        (sum, g) => sum + Math.ceil((g.missing + g.made) / g.perBar) - Math.ceil(g.made / g.perBar),
        0,
      );
      expect(buy(goods, used + uncut)).toBe(Math.max(0, stillToCut - uncut));
    }
  });

  describe('theo mảnh', () => {
    const yields = new Map(
      ['1:10', '2:10', '3:11'].map((key) => [
        key,
        [{ materialId: 500n, qtyPerPiece: 1, piecesPerBar: 1 }],
      ]),
    );
    const bomPieces = [1n, 2n].map((bomRevisionId) => ({
      bomRevisionId,
      pieceId: 10n,
      qtyPerUnit: 1,
    }));
    const groups = (...qty: number[]) =>
      groupPieceRequiredByRevision(
        qty.map((q, i) => order(BigInt(i + 1), BigInt(i + 1), q)),
        bomPieces,
      );

    it('mảnh đã rời kho chỉ trừ đúng bản định mức của nó; mảnh trong kho chia lần lượt, không đếm 2 lần', () => {
      const acc = accumulatePieceBarsNeeded(
        groups(100, 100),
        yields,
        pieces({ usable: [['10', 70]], taken: [['1:10', 60]] }),
      ).get('500')!;
      // Bản 1 thiếu 40, lấy 40 trong kho; bản 2 lấy 30 còn lại, thiếu 70.
      expect(acc).toMatchObject({ bars: 70, requiredPieces: 200, onHandPieces: 130 });
    });

    it('mảnh của SKU đã huỷ: cây của nó tính là đã dùng, không phủ SKU còn lại', () => {
      const acc = accumulatePieceBarsNeeded(
        groups(50),
        yields,
        pieces({ made: [['3:11', 30]] }),
      ).get('500')!;
      expect(acc).toMatchObject({ bars: 50, lifetimeBars: 80 });
      expect(neededWithOwnOutput(acc, 30) - 30).toBe(50);
    });
  });
});

describe('công thức theo lệnh và tồn chung', () => {
  const bomPieces = [{ bomRevisionId: 1n, pieceId: 10n, qtyPerUnit: 2 }];
  const lines = [{ bomRevisionId: 1n, pieceId: 10n, materialId: 700n, qtyPerPiece: dec(4) }];

  it('recipeOwnRequiredOutput: Σ qtyPerUnit x qtyPerPiece x SL các lệnh cùng bản', () => {
    const r = recipeOwnRequiredOutput(
      [
        { bomRevisionId: 1n, quantity: 3 },
        { bomRevisionId: 1n, quantity: 2 },
      ],
      lines,
      bomPieces,
    );
    expect(r.get('700')).toBe(2 * 4 * 5);
  });

  it('recipeInputNeeds: gộp mọi công thức chung vật tư vào, kể cả công thức lệnh không còn cần', () => {
    const recipe = (outputMaterialId: bigint, piecesPerBar: number) => ({
      outputMaterialId,
      inputMaterialId: 800n,
      piecesPerBar,
    });
    const needs = recipeInputNeeds(
      new Map([['700', 100]]),
      [recipe(700n, 10), recipe(701n, 1)],
      new Map([
        ['700', { usable: 20, taken: 15, made: 20 }],
        ['701', { usable: 0, taken: 0, made: 5 }],
      ]),
    );
    // 700: thiếu 65 -> 7 cây, đã dùng 2 cây; 701 (SKU huỷ): đã dùng 5 cây.
    expect(needs.get('800')).toEqual({ bars: 7, lifetimeBars: 14 });
  });

  it('virtualSharedPoolRemainingByOutput: lệnh ảo chưa báo mảnh nào -> nhu cầu = kế hoạch', () => {
    const r = virtualSharedPoolRemainingByOutput([order(-1n, 1n, 5)], lines, bomPieces);
    expect(r.get('700')).toBe(40);
  });
});

describe('missingWarehousePreviewMessage', () => {
  it('câu tiếng Việt có mã vật tư và tên nguồn', () => {
    expect(missingWarehousePreviewMessage('DAY-01', 'TIEU_HAO')).toBe(
      'Vật tư DAY-01 chưa được cấu hình Kho - duyệt xong sẽ không tạo được dòng mua vật tư tiêu hao cho lệnh này',
    );
  });
});

describe('previewNewBuyQty (phần MUA MỚI khi duyệt - dùng planPurchaseRecompute)', () => {
  const item = (over: Partial<PreviewExistingItem>): PreviewExistingItem => ({
    id: 1n,
    materialId: 100n,
    spec: null,
    status: PurchaseProposalStatus.PURCHASING,
    buyQty: dec(40),
    orderQty: null,
    receivedQty: dec(0),
    supplierOrderId: null,
    sharedPool: false,
    ...over,
  });

  it('ca 1: SKU1 đã duyệt cần 40, dòng 40 đã ký chưa về; SKU2 chờ -> tổng cần 60 thì mua mới 20, không phải 60', () => {
    const ctx = new PreviewContext([item({})]);
    expect(previewNewBuyQty(ctx, 100n, undefined, 60)).toBe(20);
    expect(previewNewBuyQty(ctx, 100n, '', 60)).toBe(20);
  });

  it('chưa có dòng nào -> bằng cả số cần mua; dòng đã ký về đủ -> mua mới bằng phần còn thiếu', () => {
    expect(previewNewBuyQty(new PreviewContext([]), 100n, undefined, 60)).toBe(60);
    const received = new PreviewContext([item({ receivedQty: dec(40) })]);
    expect(previewNewBuyQty(received, 100n, undefined, 20)).toBe(20);
  });

  it('dòng của vật tư / quy cách khác và dòng tồn chung không tính', () => {
    const ctx = new PreviewContext([
      item({ materialId: 999n }),
      item({ id: 2n, sharedPool: true }),
      item({ id: 3n, spec: '1m6' }),
    ]);
    expect(previewNewBuyQty(ctx, 100n, '', 60)).toBe(60);
    expect(previewNewBuyQty(ctx, 100n, '1m6', 60)).toBe(20);
  });
});

describe('loadPreviewCells + PreviewContext (giữ chỗ ảo giữa các nguồn)', () => {
  const makeDeps = (onHand: number) => ({
    db: {
      stockQuant: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ warehouseId: 1n, materialId: 100n, spec: '', qty: dec(onHand) }]),
      },
      stockReservation: { findMany: jest.fn().mockResolvedValue([]) },
      warehouse: {
        findMany: jest.fn().mockResolvedValue([{ id: 1n, kind: null, workshopId: null }]),
      },
    },
    stockReservations: { getReservedQtyMap: jest.fn().mockResolvedValue(new Map()) },
  });
  const cell = { warehouseId: 1n, materialId: 100n, spec: '' };

  it('ca 2: la tấm khả dụng 100, nguồn theo mảnh giữ 30 -> nguồn sau thấy 70 (không đếm 2 lần)', async () => {
    const deps = makeDeps(100);
    const ctx = new PreviewContext([]);
    const args = {
      refType: StockReservationRefType.PIECE_MATERIAL_YIELD_PURCHASE,
      productionInvoiceId: 7n,
      cells: [cell],
      sumAllSpecs: true,
    };
    const first = await loadPreviewCells(deps as never, ctx, args);
    expect(first.get(previewCellKey(cell))!.available).toBe(100);
    ctx.hold(1n, 100n, '', 30);
    const second = await loadPreviewCells(deps as never, ctx, {
      ...args,
      refType: StockReservationRefType.CONSUMABLE_MATERIAL_PURCHASE,
    });
    expect(second.get(previewCellKey(cell))!.available).toBe(70);
    // tồn chung: sharedPoolInputAvailable (đã trừ MỌI giữ chỗ trong DB) + phần giữ ảo -> trừ thêm 30
    expect(ctx.reservedDelta(1n, 100n)).toBe(30);
  });

  it('dòng giữ chỗ của chính lệnh được co về phần đã tiêu, chỉ co 1 lần dù nhiều nguồn đọc', async () => {
    const deps = makeDeps(100);
    deps.db.stockReservation.findMany = jest.fn().mockResolvedValue([
      {
        id: 5n,
        refType: StockReservationRefType.PRODUCTION_INVOICE,
        refId: '7',
        warehouseId: 1n,
        materialId: 100n,
        spec: '',
        quantity: dec(40),
        consumedQty: dec(10),
        stockLengthMm: 0,
      },
    ]);
    deps.stockReservations.getReservedQtyMap = jest
      .fn()
      .mockResolvedValue(new Map([['1:100::0', 30]]));
    const ctx = new PreviewContext([]);
    const args = {
      refType: StockReservationRefType.PIECE_MATERIAL_YIELD_PURCHASE,
      productionInvoiceId: 7n,
      cells: [cell],
      sumAllSpecs: true,
    };
    const a = await loadPreviewCells(deps as never, ctx, args);
    const b = await loadPreviewCells(deps as never, ctx, args);
    // giữ chỗ DB 30 (= 40 - 10 của chính lệnh) co về 0 -> khả dụng 100, cả 2 lần như nhau
    expect(a.get(previewCellKey(cell))!.available).toBe(100);
    expect(b.get(previewCellKey(cell))!.available).toBe(100);
    expect(a.get(previewCellKey(cell))!.ownConsumedQty).toBe(10);
    expect(ctx.reservedDelta(1n, 100n)).toBe(-30);
  });
});

describe('recipeOwnRequiredOutput so với MaterialYieldRecipesService.requiredOutputByMaterial', () => {
  it('cùng dữ liệu -> cùng kết quả (một công thức, hai chỗ gọi)', async () => {
    const lines = [
      { bomRevisionId: 1n, pieceId: 10n, materialId: 700n, qtyPerPiece: dec(4) },
      { bomRevisionId: 2n, pieceId: 11n, materialId: 700n, qtyPerPiece: dec(1.5) },
      { bomRevisionId: 2n, pieceId: 12n, materialId: 701n, qtyPerPiece: dec(2) },
    ];
    const bomPieces = [
      { bomRevisionId: 1n, pieceId: 10n, qtyPerUnit: 2 },
      { bomRevisionId: 2n, pieceId: 11n, qtyPerUnit: 3 },
      { bomRevisionId: 2n, pieceId: 12n, qtyPerUnit: 1 },
    ];
    const orders = [
      { id: 1n, bomRevisionId: 1n, quantity: 3 },
      { id: 2n, bomRevisionId: 2n, quantity: 5 },
      { id: 3n, bomRevisionId: 2n, quantity: 2 },
    ];
    const db = {
      productionOrder: { findMany: jest.fn().mockResolvedValue(orders) },
      pieceMaterialItem: { findMany: jest.fn().mockResolvedValue(lines) },
      bomPiece: { findMany: jest.fn().mockResolvedValue(bomPieces) },
    };
    const service = new MaterialYieldRecipesService({} as never);
    const fromService = await (
      service as unknown as {
        requiredOutputByMaterial: (
          db: unknown,
          piId: bigint,
          ids: bigint[],
        ) => Promise<Map<string, number>>;
      }
    ).requiredOutputByMaterial(db, 1n, [700n, 701n]);
    const fromUtil = recipeOwnRequiredOutput(orders, lines, bomPieces);
    expect([...fromUtil.entries()].sort()).toEqual([...fromService.entries()].sort());
    expect(fromUtil.get('700')).toBe(2 * 4 * 3 + 3 * 1.5 * 7);
  });
});
