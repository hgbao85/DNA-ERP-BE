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
  accumulatePieceBarsNeeded,
  groupPieceRequiredByRevision,
  missingWarehousePreviewMessage,
  nonSteelBuyQty,
  nonSteelUsableQty,
  recipeOwnInputQty,
  recipeOwnRequiredOutput,
  virtualSharedPoolRemainingByOutput,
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

describe('vật tư thành phẩm theo mảnh', () => {
  const bomPieces = [{ bomRevisionId: 1n, pieceId: 10n, qtyPerUnit: 2 }];
  const yields = new Map([['1:10', [{ materialId: 500n, qtyPerPiece: 3, piecesPerBar: 10 }]]]);

  it('trừ mảnh đã có rồi quy ra số cây, làm tròn lên', () => {
    const groups = groupPieceRequiredByRevision([order(1n, 1n, 5)], bomPieces);
    expect(groups).toHaveLength(1);
    expect(groups[0].required).toBe(10);
    const bars = accumulatePieceBarsNeeded(groups, yields, new Map([['10', 4]]));
    // còn thiếu 6 mảnh x 3 miếng / 10 miếng mỗi cây = 1,8 -> 2 cây
    expect(bars.get('500')!.bars).toBe(2);
    expect([...bars.get('500')!.orderIds]).toEqual(['1']);
  });

  it('mảnh chưa khai định mức nguyên liệu thì bỏ qua', () => {
    const groups = groupPieceRequiredByRevision([order(1n, 1n, 5)], bomPieces);
    expect(accumulatePieceBarsNeeded(groups, new Map(), new Map()).size).toBe(0);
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
    expect(recipeOwnInputQty(40, 12)).toBe(4);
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
      floorOnHand: true,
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
      floorOnHand: true,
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
