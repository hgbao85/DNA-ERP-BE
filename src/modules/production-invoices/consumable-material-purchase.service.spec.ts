import { PURCHASE_TX_OPTIONS } from './purchase-tx-options';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  AccessoryItemKind,
  PurchaseProposalSource,
  PurchaseProposalStatus,
  SteelSubGroup,
} from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { ConsumableMaterialPurchaseService } from './consumable-material-purchase.service';
import { PreviewContext } from './non-steel-demand.util';

describe('ConsumableMaterialPurchaseService', () => {
  let service: ConsumableMaterialPurchaseService;
  let stockReservationsService: {
    getAvailableQty: jest.Mock;
    reserveOrAdjust: jest.Mock;
    releaseOwnHoldsForRecompute: jest.Mock;
  };
  let notificationsService: { emit: jest.Mock; resolve: jest.Mock };
  let prisma: {
    productionInvoice: { findUnique: jest.Mock };
    productionOrder: { findMany: jest.Mock };
    bomPiece: { findMany: jest.Mock };
    pieceMaterialItem: { findMany: jest.Mock };
    consumableBom: { findMany: jest.Mock };
    bomAccessoryItem: { findMany: jest.Mock };
    bomOption: { findMany: jest.Mock };
    stockReservation: { findMany: jest.Mock };
    material: { findMany: jest.Mock };
    warehouse: { findMany: jest.Mock };
    purchaseProposal: {
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      findUniqueOrThrow: jest.Mock;
    };
    purchaseProposalItem: {
      update: jest.Mock;
      updateMany: jest.Mock;
      create: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
    };
    $queryRaw: jest.Mock;
    $executeRaw: jest.Mock;
    $transaction: jest.Mock;
  };

  const pi = { id: 1n };
  const day = { id: 60n, code: 'DAY-01', warehouse: { id: 91n, code: 'kho-day-dinh' } };
  const son = { id: 61n, code: 'SON-DO', warehouse: { id: 92n, code: 'kho-son' } };
  // Kho mặc định đã thuộc họ "thanh-pham" (vd Bì zipper/Nhãn, xem Admin > Vật tư) - vật tư
  // NHÓM NÀY mới bị receiveWarehouseCode ghi đè (2026-09-04, sửa lại sau khi phát hiện qua test
  // sống: ghi đè theo BomAccessoryItem.kind=PACKAGING là SAI, phải theo kho MẶC ĐỊNH của vật tư).
  const baoBi = { id: 62n, code: 'BAO-BI-01', warehouse: { id: 93n, code: 'thanh-pham' } };

  const qtyRow = (qty: number) => Promise.resolve([{ qty: { toNumber: () => qty } }]);
  const decimal = (n: number) => ({ toNumber: () => n });

  beforeEach(() => {
    prisma = {
      productionInvoice: { findUnique: jest.fn().mockResolvedValue(pi) },
      productionOrder: {
        // productionInvoiceItem.warehouseCode (2026-09-04) - kho thành phẩm QLSX đã chọn cho PI,
        // đọc để ghi đè receiveWarehouseCode cho vật tư đóng gói (BomAccessoryItem kind=PACKAGING).
        // Mặc định về 'thanh-pham' (kho gốc) - test riêng cho việc ghi đè tự đặt giá trị khác.
        findMany: jest.fn().mockResolvedValue([
          {
            id: 10n,
            bomRevisionId: 5n,
            quantity: 20,
            productionInvoiceItem: { warehouseCode: 'thanh-pham' },
          },
        ]),
      },
      bomPiece: {
        findMany: jest.fn().mockResolvedValue([
          { bomRevisionId: 5n, pieceId: 40n, qtyPerUnit: 2 }, // 2 mảnh/SKU
        ]),
      },
      pieceMaterialItem: {
        findMany: jest.fn().mockResolvedValue([
          {
            bomRevisionId: 5n,
            pieceId: 40n,
            materialId: day.id,
            qtyPerPiece: { toNumber: () => 3 },
          },
        ]),
      },
      consumableBom: { findMany: jest.fn().mockResolvedValue([]) },
      bomAccessoryItem: { findMany: jest.fn().mockResolvedValue([]) },
      // Tick loại dây/nệm của định mức - mặc định SKU không tick gì (không lọc dòng nào).
      bomOption: { findMany: jest.fn().mockResolvedValue([]) },
      material: { findMany: jest.fn().mockResolvedValue([day]) },
      // Giữ chỗ còn mở của lệnh (26/12/2026, tìm quy cách nệm chỉ còn trên giữ chỗ) - mặc định không có.
      stockReservation: { findMany: jest.fn().mockResolvedValue([]) },
      // Kho thành phẩm QLSX chọn (13/11/2026) - tra id theo mã để đọc tồn/giữ chỗ đúng kho đó; mặc định không có.
      warehouse: { findMany: jest.fn().mockResolvedValue([]) },
      purchaseProposal: {
        findFirst: jest.fn().mockResolvedValue(null),
        // notifyPurchaseProposalCreated() (best-effort, NGOÀI transaction) đọc lại proposal sau khi
        // commit - null mặc định để hàm đó tự bỏ qua êm (not found), test riêng cho notification tự
        // override. Không liên quan tới `findFirst` ở trên (đọc TRONG transaction, việc khác).
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(
          (args: { data: { items: { create: { materialId: bigint; buyQty: number }[] } } }) =>
            Promise.resolve({
              id: 900n,
              status: PurchaseProposalStatus.NEW,
              items: args.data.items.create.map((it, i) => ({
                id: 950n + BigInt(i),
                materialId: it.materialId,
                buyQty: decimal(it.buyQty),
              })),
            }),
        ),
        update: jest.fn().mockResolvedValue({
          id: 900n,
          status: PurchaseProposalStatus.PURCHASED,
          items: [{ id: 950n, materialId: 60n, buyQty: decimal(0) }],
        }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 900n,
          status: PurchaseProposalStatus.NEW,
          items: [{ id: 950n, materialId: 60n, buyQty: decimal(120) }],
        }),
      },
      purchaseProposalItem: {
        update: jest.fn(),
        updateMany: jest.fn(),
        create: jest.fn(),
        // recomputeProposalStatus() (purchase-proposal-status.util.ts) đọc TƯƠI status của mọi
        // item sau khi create/update xong - mặc định 1 dòng NEW, test nào cần kiểm rollup cụ thể
        // (vd "buyQty=0 -> PURCHASED") tự override.
        findMany: jest.fn().mockResolvedValue([{ status: PurchaseProposalStatus.NEW }]),
        count: jest.fn().mockResolvedValue(0),
      },
      $queryRaw: jest.fn(() => qtyRow(0)),
      // lockBusinessKey() (khoá gộp theo PI, 2026-08-25) dùng $executeRaw - no-op ở test, chỉ cần
      // tồn tại để không throw "not a function".
      $executeRaw: jest.fn().mockResolvedValue(0),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
    };
    // 2026-09-23: buyQty giờ tính theo tồn KHẢ DỤNG (getAvailableQty), không đọc thẳng actualStock -
    // mặc định trả về ĐÚNG actualStock truyền vào (không giữ chỗ nào khác) để mọi test buyQty=
    // required-actualStock có sẵn không phải sửa; reserveOrAdjust/releaseOwnHoldsForRecompute no-op mặc định, test
    // riêng cho race condition tự override.
    stockReservationsService = {
      getAvailableQty: jest.fn((_tx, _wh, _mat, onHand: number) => Promise.resolve(onHand)),
      reserveOrAdjust: jest.fn().mockResolvedValue(undefined),
      releaseOwnHoldsForRecompute: jest
        .fn()
        .mockResolvedValue({ ownConsumedQty: 0, sourceConsumedQty: 0, inTransitQty: 0 }),
    };
    notificationsService = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue(undefined),
    };
    service = new ConsumableMaterialPurchaseService(
      prisma as unknown as PrismaServiceType,
      stockReservationsService as unknown as StockReservationsService,
      notificationsService as unknown as NotificationsService,
    );
  });

  it('trả [] khi PI chưa có ProductionOrder nào', async () => {
    prisma.productionOrder.findMany.mockResolvedValue([]);

    expect(await service.computeAndUpsertProposals('1')).toEqual([]);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('lệnh vừa bị huỷ trong lúc chờ khoá: không ghi dòng mua, không giữ chỗ', async () => {
    prisma.productionInvoice.findUnique
      .mockResolvedValueOnce(pi)
      .mockResolvedValue({ status: 'CANCELLED' });

    expect(await service.computeAndUpsertProposals('1')).toEqual([]);
    expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
    expect(stockReservationsService.reserveOrAdjust).not.toHaveBeenCalled();
  });

  it('trả [] khi không có định mức vật tư tiêu hao nào (chỉ có mảnh sắt)', async () => {
    prisma.pieceMaterialItem.findMany.mockResolvedValue([]);

    expect(await service.computeAndUpsertProposals('1')).toEqual([]);
  });

  // 2026-10-02 (bug thật phát hiện qua E2E test): vật tư thành phẩm (vd chân nhôm,
  // steelSubGroup=FINISHED_COMPONENT) KHÔNG mua trực tiếp từ NCC - nó tự sản xuất trong nhà từ 1
  // nguyên liệu khác (MaterialYieldRecipe). Trước fix này, pieceMaterialItem.findMany không lọc gì
  // nên dòng PieceMaterialItem gắn chân nhôm (includeInWeaving=true, giống hệt Dây/Đinh/Nút nhựa về
  // mặt dữ liệu) bị tính nhầm thành "mua thẳng 1999 chân nhôm", chồng lên đề xuất ĐÚNG mua nguyên
  // liệu đầu vào mà MaterialYieldRecipePurchaseService đã tạo riêng - kế toán kép.
  it('loại trừ vật tư thành phẩm (steelSubGroup=FINISHED_COMPONENT) khỏi truy vấn PieceMaterialItem - không mua trực tiếp, đã có MaterialYieldRecipePurchaseService lo riêng', async () => {
    await service.computeAndUpsertProposals('1');

    expect(prisma.pieceMaterialItem.findMany).toHaveBeenCalledWith({
      where: {
        bomRevisionId: { in: [5n] },
        OR: [
          { material: { steelSubGroup: null } },
          { material: { steelSubGroup: { not: SteelSubGroup.FINISHED_COMPONENT } } },
        ],
      },
    });
  });

  // Loại dây/nệm Sales chọn cho từng lệnh (bom_option): chỉ dòng định mức của loại được chọn mới
  // được tính, đinh/nút/sơn... không nằm trong tick nên luôn được tính.
  describe('lọc theo loại dây / loại nệm đã chọn', () => {
    const day2 = { id: 63n, code: 'DAY-02', warehouse: { id: 91n, code: 'kho-day-dinh' } };
    const dinh = { id: 64n, code: 'DINH-01', warehouse: { id: 91n, code: 'kho-day-dinh' } };
    const nemA = { id: 65n, code: 'NEM-A', warehouse: { id: 94n, code: 'kho-pk' } };
    const nemB = { id: 66n, code: 'NEM-B', warehouse: { id: 94n, code: 'kho-pk' } };
    const order = (
      id: bigint,
      quantity: number,
      wire: bigint | null,
      cushion: bigint | null = null,
    ) => ({
      id,
      bomRevisionId: 5n,
      quantity,
      wireMaterialId: wire,
      cushionMaterialId: cushion,
      productionInvoiceItem: { warehouseCode: 'thanh-pham' },
    });
    const pmi = (materialId: bigint, qty: number) => ({
      bomRevisionId: 5n,
      pieceId: 40n,
      materialId,
      qtyPerPiece: { toNumber: () => qty },
    });
    const opt = (kind: 'WIRE' | 'CUSHION', materialId: bigint) => ({
      bomRevisionId: 5n,
      kind,
      materialId,
    });
    const requiredOf = (result: { materialCode: string; required: number }[]) =>
      Object.fromEntries(result.map((r) => [r.materialCode, r.required]));

    beforeEach(() => {
      // Mảnh có 2 dòng dây khác loại (số lượng khác nhau) + 1 dòng đinh luôn dùng.
      prisma.pieceMaterialItem.findMany.mockResolvedValue([
        pmi(day.id, 3),
        pmi(day2.id, 5),
        pmi(dinh.id, 4),
      ]);
      prisma.material.findMany.mockResolvedValue([day, day2, dinh, nemA, nemB]);
      prisma.bomOption.findMany.mockResolvedValue([opt('WIRE', day.id), opt('WIRE', day2.id)]);
    });

    it('chỉ tính dây lệnh đã chọn, vẫn tính đinh (không nằm trong tick)', async () => {
      prisma.productionOrder.findMany.mockResolvedValue([order(10n, 20, day.id)]);

      const result = await service.computeAndUpsertProposals('1');

      // 2 mảnh/SKU × 20 SKU: DAY-01 ×3 = 120, DINH-01 ×4 = 160; DAY-02 (không chọn) KHÔNG xuất hiện.
      expect(requiredOf(result)).toEqual({ 'DAY-01': 120, 'DINH-01': 160 });
      // 10/11/2026: transaction phải dùng giới hạn 30 s (mặc định 5 s quá giờ trên DB ở xa -> mất trắng dòng mua ngoài sắt).
      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), PURCHASE_TX_OPTIONS);
    });

    it('2 lệnh cùng SKU/revision khác dây trong cùng PI: mỗi lệnh cộng đúng loại dây của nó', async () => {
      prisma.productionOrder.findMany.mockResolvedValue([
        order(10n, 20, day.id),
        order(11n, 30, day2.id),
      ]);

      const result = await service.computeAndUpsertProposals('1');

      // DAY-01: 2×20×3 = 120 (chỉ lệnh 10); DAY-02: 2×30×5 = 300 (chỉ lệnh 11);
      // DINH-01: 2×(20+30)×4 = 400 (cả hai lệnh).
      expect(requiredOf(result)).toEqual({ 'DAY-01': 120, 'DAY-02': 300, 'DINH-01': 400 });
    });

    it('nệm (phụ kiện) cũng chỉ tính loại đã chọn', async () => {
      prisma.bomOption.findMany.mockResolvedValue([
        opt('WIRE', day.id),
        opt('WIRE', day2.id),
        opt('CUSHION', nemA.id),
        opt('CUSHION', nemB.id),
      ]);
      prisma.bomAccessoryItem.findMany.mockResolvedValue([
        {
          bomRevisionId: 5n,
          materialId: nemA.id,
          kind: AccessoryItemKind.ACCESSORY,
          qtyPerUnit: { toNumber: () => 1 },
        },
        {
          bomRevisionId: 5n,
          materialId: nemB.id,
          kind: AccessoryItemKind.ACCESSORY,
          qtyPerUnit: { toNumber: () => 1 },
        },
      ]);
      prisma.productionOrder.findMany.mockResolvedValue([order(10n, 20, day.id, nemB.id)]);

      const result = await service.computeAndUpsertProposals('1');

      expect(requiredOf(result)['NEM-B']).toBe(20);
      expect(requiredOf(result)).not.toHaveProperty('NEM-A');
    });

    it('lệnh chưa chọn gì (đơn cũ, wireMaterialId null) giữ hành vi cũ: tính mọi dòng', async () => {
      prisma.productionOrder.findMany.mockResolvedValue([order(10n, 20, null)]);

      const result = await service.computeAndUpsertProposals('1');

      expect(requiredOf(result)).toEqual({ 'DAY-01': 120, 'DAY-02': 200, 'DINH-01': 160 });
    });
  });

  it('Dây/Đinh (PieceMaterialItem) - nhân đủ 3 tầng: BomPiece.qtyPerUnit × order.quantity × qtyPerPiece', async () => {
    // required = qtyPerUnit(2 mảnh/SKU) × quantity(20 SKU) × qtyPerPiece(3 dây/mảnh) = 120.
    const result = await service.computeAndUpsertProposals('1');

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      materialId: '60',
      materialCode: 'DAY-01',
      required: 120,
      actualStock: 0,
      buyQty: 120,
    });
    expect(prisma.purchaseProposal.create).toHaveBeenCalledWith({
      data: {
        sourceType: PurchaseProposalSource.CONSUMABLE_AUTO_CALC,
        productionInvoiceId: 1n,
        warehouseCode: 'kho-day-dinh',
        items: {
          create: [
            {
              materialId: 60n,
              spec: null,
              buyQty: 120,
              actualStock: 0,
              appliedWastePct: 0,
              requiredQty: 120,
              receiveWarehouseCode: null,
              status: undefined,
              purchasedAt: undefined,
            },
          ],
        },
      },
      include: { items: true },
    });
  });

  // Phase 3a, mục 7.4 changelog 2026-09-25/26 - notifyPurchaseProposalCreated() (util dùng chung,
  // best-effort) đọc lại proposal SAU KHI computeAndUpsertProposals() đã commit.
  it('emit PURCHASE_PROPOSAL_CREATED sau khi tạo/gộp xong, khi rollup còn cần Mua hàng xử lý', async () => {
    prisma.purchaseProposal.findUnique.mockResolvedValue({
      id: 900n,
      status: PurchaseProposalStatus.NEW,
      productionInvoice: { code: 'PI-2026-020' },
    });
    // notifyPurchaseProposalCreated() đọc các dòng còn chờ + người mua của vật tư (N-4) bằng findMany(select material).
    const baseFindMany = prisma.purchaseProposalItem.findMany.getMockImplementation();
    prisma.purchaseProposalItem.findMany.mockImplementation(
      (args?: { select?: { material?: unknown } }) =>
        args?.select?.material
          ? [{ material: { buyerId: null } }]
          : baseFindMany
            ? (baseFindMany(args) as unknown)
            : [],
    );

    await service.computeAndUpsertProposals('1');

    expect(notificationsService.emit).toHaveBeenCalledWith(
      'PURCHASE_PROPOSAL_CREATED',
      expect.objectContaining({
        entityId: '900',
        dedupeKey: 'PURCHASE_PROPOSAL_CREATED:900',
        params: expect.objectContaining({ piCode: 'PI-2026-020', count: 1 }) as unknown,
      }),
    );
  });

  it('KHÔNG emit gì khi rollup đã PURCHASING/PURCHASED ngay lúc tạo (mọi vật tư đã đủ tồn, buyQty=0)', async () => {
    prisma.purchaseProposal.findUnique.mockResolvedValue({
      id: 900n,
      status: PurchaseProposalStatus.PURCHASED,
      productionInvoice: { code: 'PI-2026-020' },
    });

    await service.computeAndUpsertProposals('1');

    expect(notificationsService.emit).not.toHaveBeenCalled();
  });

  it('Sơn (ConsumableBom) - phẳng, KHÔNG nhân qua BomPiece (khác PieceMaterialItem)', async () => {
    prisma.pieceMaterialItem.findMany.mockResolvedValue([]);
    prisma.consumableBom.findMany.mockResolvedValue([
      { bomRevisionId: 5n, materialId: son.id, qtyPerUnit: { toNumber: () => 0.5 } }, // 0.5 lít/SKU
    ]);
    prisma.material.findMany.mockResolvedValue([son]);

    const result = await service.computeAndUpsertProposals('1');

    // required = 0.5 × quantity(20) = 10, không nhân BomPiece.qtyPerUnit.
    expect(result[0]).toMatchObject({ materialId: '61', required: 10 });
  });

  it('buyQty là số thập phân, KHÔNG làm tròn lên (khác PieceMaterialYieldPurchaseService)', async () => {
    prisma.$queryRaw.mockResolvedValue(await qtyRow(45.5));

    const result = await service.computeAndUpsertProposals('1');

    // required=120, actualStock=45.5 -> buyQty=74.5 (giữ nguyên phân số).
    expect(result[0].buyQty).toBe(74.5);
  });

  it('2026-10-08: cộng đệm Material.purchaseWastePercentage vào buyQty - 2026-11-04 (V3-3) đệm trên TOÀN BỘ nhu cầu rồi mới trừ tồn', async () => {
    prisma.material.findMany.mockResolvedValue([{ ...day, purchaseWastePercentage: decimal(5) }]);
    prisma.$queryRaw.mockResolvedValue(await qtyRow(20));

    const result = await service.computeAndUpsertProposals('1');

    // required=120, actualStock=20 -> 120 × 1,05 − 20 = 106 (công thức cũ đệm trên phần thiếu ra 105).
    expect(result[0].buyQty).toBe(106);
  });

  it('2026-10-10: purchaseRoundUp=true ép ceil buyQty lên nguyên (vd Đinh/Vis - không mua số lẻ)', async () => {
    prisma.material.findMany.mockResolvedValue([
      { ...day, purchaseWastePercentage: decimal(5), purchaseRoundUp: true },
    ]);
    prisma.$queryRaw.mockResolvedValue(await qtyRow(20));

    const result = await service.computeAndUpsertProposals('1');

    // required=120, actualStock=20 -> 120 × 1,05 − 20 = 106 (đã nguyên sẵn) -> ceil(106)=106.
    expect(result[0].buyQty).toBe(106);
  });

  it('purchaseRoundUp=true + kết quả lẻ - ceil lên nguyên', async () => {
    prisma.material.findMany.mockResolvedValue([
      { ...day, purchaseWastePercentage: decimal(2), purchaseRoundUp: true },
    ]);
    prisma.$queryRaw.mockResolvedValue(await qtyRow(45.5));

    const result = await service.computeAndUpsertProposals('1');

    // required=120, actualStock=45.5 -> 120 × 1,02 − 45,5 = 76,9 -> ceil = 77.
    expect(result[0].buyQty).toBe(77);
  });

  it('purchaseRoundUp=false/null (mặc định) - vẫn giữ thập phân như cũ, không ceil', async () => {
    prisma.material.findMany.mockResolvedValue([
      { ...day, purchaseWastePercentage: decimal(2), purchaseRoundUp: null },
    ]);
    prisma.$queryRaw.mockResolvedValue(await qtyRow(45.5));

    const result = await service.computeAndUpsertProposals('1');

    // Cùng input test "purchaseRoundUp=true" ở trên nhưng KHÔNG ceil -> 76.9 giữ nguyên.
    expect(result[0].buyQty).toBeCloseTo(76.9);
  });

  it('purchaseWastePercentage=null (chưa cấu hình) - buyQty không đổi (tương thích ngược)', async () => {
    prisma.material.findMany.mockResolvedValue([{ ...day, purchaseWastePercentage: null }]);
    prisma.$queryRaw.mockResolvedValue(await qtyRow(20));

    const result = await service.computeAndUpsertProposals('1');

    expect(result[0].buyQty).toBe(100);
  });

  it('buyQty gốc=0 (đủ tồn) - vẫn 0 sau khi đệm % (giữ đúng nhánh auto-PURCHASED)', async () => {
    prisma.material.findMany.mockResolvedValue([{ ...day, purchaseWastePercentage: decimal(5) }]);
    prisma.$queryRaw.mockResolvedValue(await qtyRow(200));

    const result = await service.computeAndUpsertProposals('1');

    expect(result[0].buyQty).toBe(0);
  });

  // Đính chính audit độc lập 09/09 (rà soát nốt nhánh fixbug-28-08): trước đây `locked[0]?.qty` chỉ
  // lấy 1 dòng BẤT KỲ - nếu vật tư có ≥2 dòng stock_quant (nhiều bucket stockLengthMm), các dòng
  // còn lại bị ÂM THẦM BỎ QUA, tính thiếu tồn thực có -> đề xuất mua nhiều hơn cần thiết.
  it('cộng dồn MỌI dòng stock_quant trả về (không chỉ lấy dòng đầu) khi vật tư có nhiều bucket', async () => {
    prisma.$queryRaw.mockResolvedValue([
      { qty: { toNumber: () => 30 } },
      { qty: { toNumber: () => 15.5 } },
    ]);

    const result = await service.computeAndUpsertProposals('1');

    // required=120, actualStock=30+15.5=45.5 -> buyQty=74.5, khớp đúng test "45.5 dồn 1 dòng" ở trên.
    expect(result[0].buyQty).toBe(74.5);
  });

  it('tồn đã đủ (buyQty=0) - item.status=PURCHASED ngay lúc tạo, rollup cấp proposal cũng PURCHASED', async () => {
    prisma.$queryRaw.mockResolvedValue(await qtyRow(200));
    // recomputeProposalStatus() đọc TƯƠI - mô phỏng đúng item vừa tạo với buyQty=0 -> PURCHASED.
    prisma.purchaseProposalItem.findMany.mockResolvedValue([
      { status: PurchaseProposalStatus.PURCHASED },
    ]);
    // findUniqueOrThrow() re-fetch SAU recomputeProposalStatus() - phải phản ánh đúng rollup mới.
    prisma.purchaseProposal.findUniqueOrThrow.mockResolvedValue({
      id: 900n,
      status: PurchaseProposalStatus.PURCHASED,
      items: [{ id: 950n, materialId: 60n, buyQty: decimal(0) }],
    });

    const result = await service.computeAndUpsertProposals('1');

    expect(result[0].buyQty).toBe(0);
    expect(prisma.purchaseProposal.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          items: {
            create: [
              expect.objectContaining({
                status: PurchaseProposalStatus.PURCHASED,
                purchasedAt: expect.any(Date) as Date,
              }) as unknown,
            ],
          },
        }) as unknown,
      }),
    );
    // recomputeProposalStatus() - rollup CẤP PROPOSAL suy ra từ status mọi item (mock ở trên).
    expect(prisma.purchaseProposal.update).toHaveBeenCalledWith({
      where: { id: 900n },
      data: { status: PurchaseProposalStatus.PURCHASED },
    });
    expect(result[0].purchaseProposalStatus).toBe(PurchaseProposalStatus.PURCHASED);
  });

  it('gộp cả 3 nguồn (PieceMaterialItem + ConsumableBom + BomAccessoryItem) khi CÙNG 1 materialId', async () => {
    prisma.consumableBom.findMany.mockResolvedValue([
      { bomRevisionId: 5n, materialId: day.id, qtyPerUnit: { toNumber: () => 1 } },
    ]);
    prisma.bomAccessoryItem.findMany.mockResolvedValue([
      { bomRevisionId: 5n, materialId: day.id, qtyPerUnit: { toNumber: () => 2 } },
    ]);

    const result = await service.computeAndUpsertProposals('1');

    // PieceMaterialItem: 120, ConsumableBom: 1×20=20, BomAccessoryItem: 2×20=40 -> tổng 180.
    expect(result).toHaveLength(1);
    expect(result[0].required).toBe(180);
  });

  it('vật tư có kho MẶC ĐỊNH đã thuộc họ "thanh-pham" (vd Bì zipper) ghi receiveWarehouseCode = kho thành phẩm QLSX đã chọn (2026-09-04)', async () => {
    prisma.pieceMaterialItem.findMany.mockResolvedValue([]); // loại nhánh Dây/Đinh khỏi phép tính
    prisma.bomAccessoryItem.findMany.mockResolvedValue([
      {
        bomRevisionId: 5n,
        materialId: baoBi.id,
        qtyPerUnit: { toNumber: () => 2 },
        kind: AccessoryItemKind.PACKAGING,
      },
    ]);
    prisma.material.findMany.mockResolvedValue([baoBi]);
    prisma.productionOrder.findMany.mockResolvedValue([
      {
        id: 10n,
        bomRevisionId: 5n,
        quantity: 20,
        productionInvoiceItem: { warehouseCode: 'thanh-pham-1788485485362' }, // "Kho thành phẩm 2"
      },
    ]);
    prisma.warehouse.findMany.mockResolvedValue([{ id: 95n, code: 'thanh-pham-1788485485362' }]);

    await service.computeAndUpsertProposals('1');

    // 13/11/2026: tồn + giữ chỗ đọc ở ĐÚNG kho thành phẩm QLSX chọn (95n), không phải kho mặc định thanh-pham (93n).
    expect(stockReservationsService.reserveOrAdjust).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ warehouseId: 95n, materialId: baoBi.id }),
    );

    expect(prisma.purchaseProposal.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          items: {
            create: [
              expect.objectContaining({
                materialId: baoBi.id,
                receiveWarehouseCode: 'thanh-pham-1788485485362',
              }) as unknown,
            ],
          },
        }) as unknown,
      }),
    );
  });

  it('vật tư có kho MẶC ĐỊNH KHÔNG thuộc họ thanh-pham (vd vat-tu-tp) - KHÔNG ghi đè receiveWarehouseCode dù kind=PACKAGING và PI đã chọn kho thành phẩm phụ - vật tư này BẮT BUỘC nằm ở kho trung chuyển để bước Đóng gói lấy ra được (2026-09-04, sửa lại sau khi phát hiện qua test sống)', async () => {
    prisma.pieceMaterialItem.findMany.mockResolvedValue([]);
    prisma.bomAccessoryItem.findMany.mockResolvedValue([
      {
        bomRevisionId: 5n,
        materialId: day.id,
        qtyPerUnit: { toNumber: () => 2 },
        kind: AccessoryItemKind.PACKAGING,
      },
    ]);
    prisma.productionOrder.findMany.mockResolvedValue([
      {
        id: 10n,
        bomRevisionId: 5n,
        quantity: 20,
        productionInvoiceItem: { warehouseCode: 'thanh-pham-1788485485362' },
      },
    ]);

    await service.computeAndUpsertProposals('1');

    expect(prisma.purchaseProposal.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          items: {
            create: [
              expect.objectContaining({ materialId: 60n, receiveWarehouseCode: null }) as unknown,
            ],
          },
        }) as unknown,
      }),
    );
  });

  it('gộp NHIỀU vật tư khác kho vào CÙNG 1 proposal (Khác kho vẫn gộp chung theo 1 PI)', async () => {
    prisma.consumableBom.findMany.mockResolvedValue([
      { bomRevisionId: 5n, materialId: son.id, qtyPerUnit: { toNumber: () => 0.5 } },
    ]);
    prisma.material.findMany.mockResolvedValue([day, son]);

    const result = await service.computeAndUpsertProposals('1');

    expect(result).toHaveLength(2);
    // 1 lần create duy nhất cho CẢ 2 vật tư (khác kho: kho-day-dinh vs kho-son) - không tách proposal.
    expect(prisma.purchaseProposal.create).toHaveBeenCalledTimes(1);
    const [createArgs] = prisma.purchaseProposal.create.mock.calls[0] as unknown as [
      { data: { items: { create: unknown[] } } },
    ];
    expect(createArgs.data.items.create).toHaveLength(2);
    expect(new Set(result.map((r) => r.purchaseProposalId))).toEqual(new Set(['900']));
  });

  it('đã có proposal NEW cho PI - cập nhật item đã có, tạo mới item chưa có, KHÔNG tạo proposal mới', async () => {
    prisma.purchaseProposal.findFirst.mockResolvedValue({
      id: 900n,
      status: PurchaseProposalStatus.NEW,
      items: [{ id: 950n, materialId: 60n, buyQty: decimal(0) }],
    });

    const result = await service.computeAndUpsertProposals('1');

    expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
    expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
      where: { id: 950n },
      data: {
        spec: null,
        buyQty: 120,
        actualStock: 0,
        appliedWastePct: 0,
        requiredQty: 120,
        receiveWarehouseCode: null,
      },
    });
    expect(prisma.purchaseProposalItem.create).not.toHaveBeenCalled();
    expect(result[0].purchaseProposalId).toBe('900');
  });

  it('proposal NEW đã có nhưng CHƯA có item của vật tư mới - tạo thêm item vào proposal đó', async () => {
    prisma.purchaseProposal.findFirst.mockResolvedValue({
      id: 900n,
      status: PurchaseProposalStatus.NEW,
      items: [{ id: 951n, materialId: 61n, buyQty: decimal(5) }], // item của Sơn, khác Dây
    });

    const result = await service.computeAndUpsertProposals('1');

    expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
    expect(prisma.purchaseProposalItem.create).toHaveBeenCalledWith({
      data: {
        proposalId: 900n,
        materialId: 60n,
        spec: null,
        buyQty: 120,
        actualStock: 0,
        appliedWastePct: 0,
        requiredQty: 120,
        receiveWarehouseCode: null,
        status: undefined,
        purchasedAt: undefined,
      },
    });
    expect(result[0].purchaseProposalId).toBe('900');
  });

  // 2026-09-23 (vá race "2 PI cùng tính đề xuất mua gần nhau, cùng thấy 1 tồn kho đủ, cả 2 cùng
  // buyQty=0 dù tồn thật chỉ đủ cho 1 PI"): buyQty giờ tính qua getAvailableQty() (trừ phần giữ chỗ
  // của PI/luồng khác), không đọc thẳng actualStock (tồn vật lý) nữa.
  it('buyQty tính theo tồn KHẢ DỤNG (getAvailableQty), không phải tồn vật lý thô - phần đã bị PI khác giữ chỗ vẫn phải mua thêm dù tồn vật lý đủ', async () => {
    prisma.$queryRaw.mockResolvedValue(await qtyRow(200)); // tồn vật lý dư dả (200 >= required 120)...
    stockReservationsService.getAvailableQty.mockResolvedValue(50); // ...nhưng PI khác đã giữ chỗ phần lớn, chỉ còn khả dụng 50

    const result = await service.computeAndUpsertProposals('1');

    // required=120, available=50 -> consumeQty=50, buyQty=70 (KHÔNG phải 0 dù actualStock=200 thừa).
    expect(result[0]).toMatchObject({ required: 120, actualStock: 200, buyQty: 70 });
    expect(stockReservationsService.getAvailableQty).toHaveBeenCalledWith(
      expect.anything(),
      day.warehouse.id,
      day.id,
      200,
      undefined,
      undefined,
      '', // bucket quy cách: vật tư không có quy cách riêng -> ''
    );
  });

  it('giữ chỗ (reserveOrAdjust) ĐÚNG phần tồn đã dùng để che phủ demand (consumeQty), refType=CONSUMABLE_MATERIAL_PURCHASE, refId=productionInvoiceId', async () => {
    prisma.$queryRaw.mockResolvedValue(await qtyRow(200));
    stockReservationsService.getAvailableQty.mockResolvedValue(50);

    await service.computeAndUpsertProposals('1');

    expect(stockReservationsService.reserveOrAdjust).toHaveBeenCalledWith(expect.anything(), {
      warehouseId: day.warehouse.id,
      materialId: day.id,
      qty: 50, // consumeQty = min(required=120, available=50)
      refType: 'CONSUMABLE_MATERIAL_PURCHASE',
      refId: '1', // piBigId (KHÔNG phải PurchaseProposalItem.id - dòng đó chưa tồn tại lúc này)
      productionInvoiceId: 1n,
      spec: '',
    });
  });

  it('co giữ chỗ của CHÍNH PI (dòng của nguồn + dòng "của cả lệnh") về phần đã tiêu TRƯỚC khi tính available, đúng kho đang tính', async () => {
    await service.computeAndUpsertProposals('1');

    expect(stockReservationsService.releaseOwnHoldsForRecompute).toHaveBeenCalledWith(
      expect.anything(),
      {
        refType: 'CONSUMABLE_MATERIAL_PURCHASE',
        refId: '1',
        productionInvoiceId: 1n,
        materialId: day.id,
        warehouseId: day.warehouse.id,
        spec: '',
      },
    );
    const releaseOrder =
      stockReservationsService.releaseOwnHoldsForRecompute.mock.invocationCallOrder[0];
    const availableOrder = stockReservationsService.getAvailableQty.mock.invocationCallOrder[0];
    expect(releaseOrder).toBeLessThan(availableOrder);
  });

  // Rà soát 14/11 MH1: ví dụ cần 100, đã nhận 60, nhu cầu tăng lên 120 - phải mua thêm 20 (60 + 60 đã có), không phải 80.
  it('MH1: hàng đã nhận (nay nằm lại trong tồn khả dụng sau khi co dòng "của cả lệnh") được trừ - nhu cầu 120, đã nhận 60 -> mua 60', async () => {
    prisma.$queryRaw.mockResolvedValue(await qtyRow(60));
    stockReservationsService.getAvailableQty.mockResolvedValue(60);

    const result = await service.computeAndUpsertProposals('1');

    expect(result[0]).toMatchObject({ required: 120, buyQty: 60 });
    expect(stockReservationsService.reserveOrAdjust).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ qty: 60, refType: 'CONSUMABLE_MATERIAL_PURCHASE' }),
    );
  });

  it('MH1: phần ĐÃ XUẤT cho chính PI tính là đã có - nhu cầu 120, đã xuất 50, còn 10 trong kho -> mua 60, giữ 10 + sàn đã tiêu', async () => {
    prisma.$queryRaw.mockResolvedValue(await qtyRow(10));
    stockReservationsService.getAvailableQty.mockResolvedValue(10);
    stockReservationsService.releaseOwnHoldsForRecompute.mockResolvedValue({
      ownConsumedQty: 50,
      sourceConsumedQty: 30,
      inTransitQty: 0,
    });

    const result = await service.computeAndUpsertProposals('1');

    expect(result[0]).toMatchObject({ required: 120, buyQty: 60 });
    expect(stockReservationsService.reserveOrAdjust).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ qty: 40 }), // sàn đã tiêu của dòng nguồn 30 + giữ thêm 10 còn trong kho
    );
  });

  it('rà soát 14/11 CK2: hàng của PI còn giữ ở kho Phôi/Hàn xưởng cũ (đang chuyển tới) tính là đã có - nhu cầu 120, kho mới 0, kho cũ giữ 80 -> mua 40', async () => {
    prisma.$queryRaw.mockResolvedValue(await qtyRow(0));
    stockReservationsService.getAvailableQty.mockResolvedValue(0);
    stockReservationsService.releaseOwnHoldsForRecompute.mockResolvedValue({
      ownConsumedQty: 0,
      sourceConsumedQty: 0,
      inTransitQty: 80,
    });

    const result = await service.computeAndUpsertProposals('1');

    expect(result[0]).toMatchObject({ required: 120, buyQty: 40 });
    expect(stockReservationsService.reserveOrAdjust).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ qty: 0 }), // kho mới chưa có gì để giữ; 80 vẫn giữ ở kho cũ chờ phiếu chuyển
    );
  });

  it('MH3: khoá đề xuất còn mở bằng khoá ký đơn (purchase-proposal-mutate) TRƯỚC khi khoá stock_quant', async () => {
    prisma.purchaseProposal.findFirst.mockResolvedValue({
      id: 900n,
      status: PurchaseProposalStatus.NEW,
      items: [],
    });

    await service.computeAndUpsertProposals('1');

    const lockCalls = prisma.$executeRaw.mock.calls.map(
      (c: unknown[]) => (c as [unknown, string])[1],
    );
    expect(lockCalls).toEqual(['purchase-proposal-merge:1', 'purchase-proposal-mutate:900']);
    const mutateOrder = prisma.$executeRaw.mock.invocationCallOrder[1];
    const quantOrder = prisma.$queryRaw.mock.invocationCallOrder[0];
    expect(mutateOrder).toBeLessThan(quantOrder);
  });

  it('ném BadRequestException khi material chưa được cấu hình Kho', async () => {
    prisma.material.findMany.mockResolvedValue([{ ...day, warehouse: null }]);

    await expect(service.computeAndUpsertProposals('1')).rejects.toThrow(BadRequestException);
  });

  it('ném NotFoundException khi PI không tồn tại', async () => {
    prisma.productionInvoice.findUnique.mockResolvedValue(null);

    await expect(service.computeAndUpsertProposals('999')).rejects.toThrow(NotFoundException);
  });
  // 2026-10-23: quy cách nệm riêng theo SKU (BomAccessoryItem.spec) -> dòng mua riêng theo quy cách.
  describe('nệm khác quy cách giữa các SKU trong 1 PI', () => {
    const nem = { id: 70n, code: 'VTK-340', warehouse: { id: 94n, code: 'thanh-pham' } };
    type CreatedItem = { materialId: bigint; spec: string | null; buyQty: number };
    const createdItems = () => {
      const [args] = prisma.purchaseProposal.create.mock.calls[0] as unknown as [
        { data: { items: { create: CreatedItem[] } } },
      ];
      return args.data.items.create;
    };

    beforeEach(() => {
      // 2 SKU (2 BOM revision) cùng dùng nệm VTK-340, mỗi SKU 1 nệm/cái: 20 cái quy cách A, 5 cái quy cách B.
      prisma.productionOrder.findMany.mockResolvedValue([
        {
          id: 10n,
          bomRevisionId: 5n,
          quantity: 20,
          productionInvoiceItem: { warehouseCode: null },
        },
        { id: 11n, bomRevisionId: 6n, quantity: 5, productionInvoiceItem: { warehouseCode: null } },
      ]);
      prisma.pieceMaterialItem.findMany.mockResolvedValue([]);
      prisma.bomAccessoryItem.findMany.mockResolvedValue([
        {
          bomRevisionId: 5n,
          materialId: nem.id,
          kind: AccessoryItemKind.ACCESSORY,
          qtyPerUnit: decimal(1),
          spec: '50x50x5',
        },
        {
          bomRevisionId: 6n,
          materialId: nem.id,
          kind: AccessoryItemKind.ACCESSORY,
          qtyPerUnit: decimal(1),
          spec: '45x45x4',
        },
      ]);
      prisma.material.findMany.mockResolvedValue([nem]);
    });

    it('ra 2 dòng mua riêng theo quy cách, mỗi dòng đúng số lượng của SKU đó', async () => {
      const result = await service.computeAndUpsertProposals('1');

      expect(createdItems().map((i) => [i.spec, i.buyQty])).toEqual([
        ['45x45x4', 5],
        ['50x50x5', 20],
      ]);
      expect(result.map((r) => r.buyQty)).toEqual([5, 20]);
    });

    it('tồn kho tách THEO QUY CÁCH: tồn của quy cách này không che nhu cầu của quy cách kia', async () => {
      // Kho có 10 cái quy cách 50x50x5, 0 cái quy cách 45x45x4 (tham số thứ 3 của câu lệnh = quy cách đang khoá).
      prisma.$queryRaw.mockImplementation((_strings: unknown, ...values: unknown[]) =>
        qtyRow(values[2] === '50x50x5' ? 10 : 0),
      );

      await service.computeAndUpsertProposals('1');

      // 50x50x5: cần 20, tồn 10 -> mua 10. 45x45x4: cần 5, tồn 0 -> mua đủ 5 (KHÔNG bị tồn của quy cách kia che).
      expect(createdItems().map((i) => [i.spec, i.buyQty])).toEqual([
        ['45x45x4', 5],
        ['50x50x5', 10],
      ]);
      // mỗi quy cách giữ chỗ RIÊNG phần tồn của bucket mình
      expect(stockReservationsService.reserveOrAdjust).toHaveBeenCalledWith(
        prisma,
        expect.objectContaining({ materialId: nem.id, qty: 10, spec: '50x50x5' }),
      );
      expect(stockReservationsService.reserveOrAdjust).toHaveBeenCalledWith(
        prisma,
        expect.objectContaining({ materialId: nem.id, qty: 0, spec: '45x45x4' }),
      );
      expect(stockReservationsService.getAvailableQty).toHaveBeenCalledWith(
        prisma,
        nem.warehouse.id,
        nem.id,
        10,
        undefined,
        undefined,
        '50x50x5',
      );
    });

    it('2 SKU cùng quy cách (hoặc đều không có) gộp lại thành 1 dòng như trước', async () => {
      prisma.bomAccessoryItem.findMany.mockResolvedValue([
        {
          bomRevisionId: 5n,
          materialId: nem.id,
          kind: AccessoryItemKind.ACCESSORY,
          qtyPerUnit: decimal(1),
          spec: '50x50x5',
        },
        {
          bomRevisionId: 6n,
          materialId: nem.id,
          kind: AccessoryItemKind.ACCESSORY,
          qtyPerUnit: decimal(1),
          spec: '50x50x5',
        },
      ]);

      await service.computeAndUpsertProposals('1');

      expect(createdItems().map((i) => [i.spec, i.buyQty])).toEqual([['50x50x5', 25]]);
    });

    it('lượt tính lại: cập nhật đúng dòng theo (vật tư, quy cách), không lẫn dòng của quy cách kia', async () => {
      prisma.purchaseProposal.findFirst.mockResolvedValue({
        id: 900n,
        status: PurchaseProposalStatus.NEW,
        items: [
          {
            id: 950n,
            materialId: nem.id,
            spec: '45x45x4',
            status: PurchaseProposalStatus.NEW,
            buyQty: decimal(1),
          },
          {
            id: 951n,
            materialId: nem.id,
            spec: '50x50x5',
            status: PurchaseProposalStatus.NEW,
            buyQty: decimal(1),
          },
        ],
      });

      await service.computeAndUpsertProposals('1');

      expect(prisma.purchaseProposalItem.create).not.toHaveBeenCalled();
      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 951n },
          data: expect.objectContaining({ spec: '50x50x5', buyQty: 20 }) as unknown,
        }),
      );
      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 950n },
          data: expect.objectContaining({ spec: '45x45x4', buyQty: 5 }) as unknown,
        }),
      );
    });

    describe('dòng của quy cách định mức không còn dùng', () => {
      const line = (id: bigint, spec: string, status: PurchaseProposalStatus, buyQty: number) => ({
        id,
        materialId: nem.id,
        spec,
        status,
        buyQty: decimal(buyQty),
        orderQty: null,
        receivedQty: decimal(0),
      });
      const { NEW, PURCHASING, PURCHASED } = PurchaseProposalStatus;
      /** Lệnh chỉ còn cần `need` nệm quy cách `spec`; đề xuất đang có các dòng `items`. */
      const setup = (need: number, spec: string, items: object[]) => {
        prisma.productionOrder.findMany.mockResolvedValue([
          {
            id: 10n,
            bomRevisionId: 5n,
            quantity: need,
            productionInvoiceItem: { warehouseCode: null },
          },
        ]);
        prisma.bomAccessoryItem.findMany.mockResolvedValue([
          {
            bomRevisionId: 5n,
            materialId: nem.id,
            kind: AccessoryItemKind.ACCESSORY,
            qtyPerUnit: decimal(1),
            spec,
          },
        ]);
        prisma.purchaseProposal.findFirst.mockResolvedValue({ id: 900n, status: NEW, items });
        prisma.productionInvoice.findUnique.mockResolvedValue({ id: 1n, code: 'PI-1' });
        Object.assign(prisma.material, {
          findUnique: jest
            .fn()
            .mockResolvedValue({ code: 'VTK-340', name: 'Nệm', unit: 'Cái', buyerId: 'u-buyer' }),
        });
      };
      const writes = () =>
        (
          prisma.purchaseProposalItem.update.mock.calls as [
            { where: { id: bigint }; data: Record<string, unknown> },
          ][]
        ).map(([a]) => [a.where.id, a.data.spec, a.data.buyQty, a.data.status]);
      const creates = () =>
        (
          prisma.purchaseProposalItem.create.mock.calls as [{ data: Record<string, unknown> }][]
        ).map(([a]) => [a.data.spec, a.data.buyQty]);
      const dropped = () =>
        (notificationsService.emit.mock.calls as [string, { params: Record<string, unknown> }][])
          .filter(([type]) => type === 'PURCHASE_DEMAND_DROPPED')
          .map(([, o]) => [o.params.materialName, o.params.neededQty, o.params.signedQty]);

      it('đổi quy cách, dòng cũ chưa ký 20 và đã ký 60: dòng chưa ký thành quy cách mới đủ 80, dòng đã ký giữ nguyên + báo', async () => {
        setup(80, 'B', [line(950n, 'A', NEW, 20), line(951n, 'A', PURCHASING, 60)]);
        await service.computeAndUpsertProposals('1');
        expect(writes()).toEqual([[950n, 'B', 80, undefined]]);
        expect(creates()).toEqual([]);
        expect(dropped()).toEqual([['Nệm (quy cách A)', 0, 60]]);
      });

      it('đổi quy cách, dòng cũ chỉ có dòng đã ký 100: tạo dòng mới đủ 100 cho quy cách mới', async () => {
        setup(100, 'B', [line(951n, 'A', PURCHASING, 100)]);
        await service.computeAndUpsertProposals('1');
        expect(writes()).toEqual([]);
        expect(creates()).toEqual([['B', 100]]);
        expect(dropped()).toEqual([['Nệm (quy cách A)', 0, 100]]);
      });

      it('huỷ SKU / nạp lại định mức: số cần của dòng đã ký quy cách cũ về 0, số đã đặt NCC giữ 60', async () => {
        setup(80, 'B', [line(950n, 'A', NEW, 20), line(951n, 'A', PURCHASING, 60)]);
        await service.computeAndUpsertProposals('1', { lowerSignedOnDrop: true });
        expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
          where: { id: 951n },
          data: { buyQty: 0, orderQty: 60 },
        });
      });

      it('quy cách còn lại đã có dòng riêng: dòng chưa ký của quy cách bỏ về 0 và đóng, nhả hàng đang giữ', async () => {
        setup(5, 'B', [line(950n, 'A', NEW, 20), line(951n, 'B', NEW, 5)]);
        await service.computeAndUpsertProposals('1');
        expect(writes()).toEqual([
          [951n, 'B', 5, undefined],
          [950n, 'A', 0, PURCHASED],
        ]);
        expect(creates()).toEqual([]);
        expect(stockReservationsService.reserveOrAdjust).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ materialId: nem.id, spec: 'A', qty: 0 }),
        );
      });

      it('2 quy cách cũ cùng bị bỏ: 1 quy cách nhường dòng cho quy cách mới, quy cách kia về 0', async () => {
        setup(30, 'C', [line(950n, 'A', NEW, 20), line(951n, 'B', NEW, 5)]);
        await service.computeAndUpsertProposals('1');
        expect(writes()).toEqual([
          [950n, 'C', 30, undefined],
          [951n, 'B', 0, PURCHASED],
        ]);
      });

      it('dòng quy cách cũ đã mua xong: không đụng', async () => {
        setup(80, 'B', [line(950n, 'A', PURCHASED, 20), line(951n, 'B', NEW, 80)]);
        await service.computeAndUpsertProposals('1');
        expect(writes()).toEqual([[951n, 'B', 80, undefined]]);
      });
    });

    it('quy cách của định mức đổi: tái dùng dòng còn mở cũ thay vì để lại dòng lỗi thời', async () => {
      prisma.bomAccessoryItem.findMany.mockResolvedValue([
        {
          bomRevisionId: 5n,
          materialId: nem.id,
          kind: AccessoryItemKind.ACCESSORY,
          qtyPerUnit: decimal(1),
          spec: '60x60x6',
        },
      ]);
      prisma.productionOrder.findMany.mockResolvedValue([
        {
          id: 10n,
          bomRevisionId: 5n,
          quantity: 20,
          productionInvoiceItem: { warehouseCode: null },
        },
      ]);
      prisma.purchaseProposal.findFirst.mockResolvedValue({
        id: 900n,
        status: PurchaseProposalStatus.NEW,
        items: [
          {
            id: 950n,
            materialId: nem.id,
            spec: '50x50x5',
            status: PurchaseProposalStatus.NEW,
            buyQty: decimal(20),
          },
        ],
      });

      await service.computeAndUpsertProposals('1');

      expect(prisma.purchaseProposalItem.create).not.toHaveBeenCalled();
      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 950n },
          data: expect.objectContaining({ spec: '60x60x6', buyQty: 20 }) as unknown,
        }),
      );
    });
  });
  // Tính lại khi nhu cầu GIẢM (nghiệp vụ chốt 07/11): ranh giới là "Giám đốc đã ký" (PURCHASING).
  describe('tính lại khi nhu cầu giảm (chưa ký / đã ký)', () => {
    const mockLookups = () => {
      const withMaterial = prisma as unknown as { material?: Record<string, jest.Mock> };
      withMaterial.material = {
        ...withMaterial.material,
        findUnique: jest
          .fn()
          .mockResolvedValue({ code: 'DAY-01', unit: 'cây', buyerId: 'u-buyer' }),
      };
      prisma.productionInvoice.findUnique.mockResolvedValue({ id: 1n, code: 'PI-2026-009' });
    };

    it('dòng NEW có orderQty 250, cần mua tính lại 120 - bỏ orderQty (về null) và báo người mua nhập lại', async () => {
      mockLookups();
      prisma.purchaseProposal.findFirst.mockResolvedValue({
        id: 900n,
        status: PurchaseProposalStatus.NEW,
        items: [
          {
            id: 950n,
            materialId: 60n,
            status: PurchaseProposalStatus.NEW,
            buyQty: decimal(200),
            orderQty: decimal(250),
            receivedQty: decimal(0),
          },
        ],
      });

      await service.computeAndUpsertProposals('1');

      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
        where: { id: 950n },
        data: expect.objectContaining({ buyQty: 120, orderQty: null }) as unknown,
      });
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PURCHASE_ORDER_QTY_RESET',
        expect.objectContaining({
          dedupeKey: 'PURCHASE_ORDER_QTY_RESET:1:60',
          params: expect.objectContaining({
            oldOrderQty: 250,
            newBuyQty: 120,
            slipPrinted: false,
            buyerIds: ['u-buyer'],
          }) as unknown,
        }),
      );
    });

    it('dòng SUBMITTED (phiếu đã in) giảm - báo kèm cờ phiếu cần in lại', async () => {
      mockLookups();
      prisma.purchaseProposal.findFirst.mockResolvedValue({
        id: 900n,
        status: PurchaseProposalStatus.SUBMITTED,
        items: [
          {
            id: 950n,
            materialId: 60n,
            status: PurchaseProposalStatus.SUBMITTED,
            buyQty: decimal(200),
            orderQty: decimal(250),
            receivedQty: decimal(0),
          },
        ],
      });

      await service.computeAndUpsertProposals('1');

      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PURCHASE_ORDER_QTY_RESET',
        expect.objectContaining({
          params: expect.objectContaining({ slipPrinted: true }) as unknown,
        }),
      );
    });

    it('nhu cầu TĂNG - giữ orderQty, không báo reset', async () => {
      mockLookups();
      prisma.purchaseProposal.findFirst.mockResolvedValue({
        id: 900n,
        status: PurchaseProposalStatus.NEW,
        items: [
          {
            id: 950n,
            materialId: 60n,
            status: PurchaseProposalStatus.NEW,
            buyQty: decimal(1),
            orderQty: decimal(250),
            receivedQty: decimal(0),
          },
        ],
      });

      await service.computeAndUpsertProposals('1');

      const data = (
        prisma.purchaseProposalItem.update.mock.calls[0] as [{ data: Record<string, unknown> }]
      )[0].data;
      expect(data).not.toHaveProperty('orderQty');
      expect(notificationsService.emit).not.toHaveBeenCalledWith(
        'PURCHASE_ORDER_QTY_RESET',
        expect.anything(),
      );
    });

    it('dòng PURCHASING (đã ký): KHÔNG ghi đè buyQty/orderQty/status, nhu cầu giảm dưới số ký thì báo PURCHASE_DEMAND_DROPPED', async () => {
      mockLookups();
      prisma.purchaseProposal.findFirst.mockResolvedValue({
        id: 900n,
        status: PurchaseProposalStatus.PURCHASING,
        items: [
          {
            id: 950n,
            materialId: 60n,
            status: PurchaseProposalStatus.PURCHASING,
            buyQty: decimal(200),
            orderQty: decimal(250),
            receivedQty: decimal(0),
          },
        ],
      });

      await service.computeAndUpsertProposals('1');

      expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
      expect(prisma.purchaseProposalItem.create).not.toHaveBeenCalled();
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PURCHASE_DEMAND_DROPPED',
        expect.objectContaining({
          params: expect.objectContaining({ neededQty: 120, signedQty: 250 }) as unknown,
        }),
      );
    });

    it('25/12/2026: vật tư "Làm tròn khi mua", nhận số lẻ rồi tính lại: không nâng số cần đã ký, không báo nhu cầu giảm', async () => {
      mockLookups();
      prisma.material.findMany.mockResolvedValue([{ ...day, purchaseRoundUp: true }]);
      prisma.$queryRaw.mockResolvedValue(await qtyRow(40.27));
      prisma.purchaseProposal.findFirst.mockResolvedValue({
        id: 900n,
        status: PurchaseProposalStatus.PURCHASING,
        items: [
          {
            id: 950n,
            materialId: 60n,
            status: PurchaseProposalStatus.PURCHASING,
            buyQty: decimal(120),
            orderQty: decimal(125),
            receivedQty: decimal(40.27),
          },
        ],
      });

      await service.computeAndUpsertProposals('1');

      // Còn thiếu 79,73, làm tròn mua 80: phần 0,27 không phải lệnh cần thêm.
      expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
      expect(prisma.purchaseProposalItem.create).not.toHaveBeenCalled();
      expect(notificationsService.emit).not.toHaveBeenCalledWith(
        'PURCHASE_DEMAND_DROPPED',
        expect.anything(),
      );
    });

    it('dòng PURCHASING + nhu cầu tăng: phần thêm vào dòng NEW mới, dòng đã ký giữ nguyên', async () => {
      mockLookups();
      prisma.purchaseProposal.findFirst.mockResolvedValue({
        id: 900n,
        status: PurchaseProposalStatus.PURCHASING,
        items: [
          {
            id: 950n,
            materialId: 60n,
            status: PurchaseProposalStatus.PURCHASING,
            buyQty: decimal(50),
            orderQty: null,
            receivedQty: decimal(0),
          },
        ],
      });

      await service.computeAndUpsertProposals('1');

      expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
      expect(prisma.purchaseProposalItem.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          proposalId: 900n,
          materialId: 60n,
          buyQty: 120 - 50,
        }) as unknown,
      });
    });
  });

  // 24/12/2026: chặn việc bỏ mất cờ "hàng đếm" ở lượt tính lại (cần 2,0001, đã ký 2 chờ về -> không đẻ dòng mua 0,0001).
  describe('hàng đếm: dòng đã ký chờ về chỉ hụt phần lố < 0,001', () => {
    const signedLine = (over: object = {}) => ({
      id: 950n,
      materialId: 60n,
      status: PurchaseProposalStatus.PURCHASING,
      buyQty: decimal(2),
      orderQty: null,
      receivedQty: decimal(0),
      ...over,
    });
    const setup = (need: number, unit: string, items: object[]) => {
      prisma.productionOrder.findMany.mockResolvedValue([
        {
          id: 10n,
          bomRevisionId: 5n,
          quantity: 1,
          productionInvoiceItem: { warehouseCode: 'thanh-pham' },
        },
      ]);
      prisma.bomPiece.findMany.mockResolvedValue([
        { bomRevisionId: 5n, pieceId: 40n, qtyPerUnit: 1 },
      ]);
      prisma.pieceMaterialItem.findMany.mockResolvedValue([
        { bomRevisionId: 5n, pieceId: 40n, materialId: day.id, qtyPerPiece: decimal(need) },
      ]);
      prisma.material.findMany.mockResolvedValue([
        { ...day, unit, purchaseRoundUp: null, steelSubGroup: null },
      ]);
      prisma.purchaseProposal.findFirst.mockResolvedValue({
        id: 900n,
        status: PurchaseProposalStatus.PURCHASING,
        items,
      });
    };
    const createdQty = () =>
      (prisma.purchaseProposalItem.create.mock.calls as [{ data: { buyQty: number } }][]).map(
        ([a]) => Math.round(a.data.buyQty * 1e4) / 1e4,
      );

    it('cần 2,0001 Cái, đã ký 2 -> không tách dòng mua, không đụng dòng đã ký', async () => {
      setup(2.0001, 'Cái', [signedLine()]);
      await service.computeAndUpsertProposals('1');
      expect(createdQty()).toEqual([]);
      expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
    });

    it('dòng 0,0001 đẻ ra trước đây -> tự đóng "đủ tồn" và rời đơn nháp', async () => {
      setup(2.0001, 'Cái', [
        signedLine(),
        signedLine({ id: 951n, status: PurchaseProposalStatus.NEW, buyQty: decimal(0.0001) }),
      ]);
      await service.computeAndUpsertProposals('1');
      expect(createdQty()).toEqual([]);
      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledTimes(1);
      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
        where: { id: 951n },
        data: expect.objectContaining({
          buyQty: 0,
          status: PurchaseProposalStatus.PURCHASED,
          supplierOrderId: null,
        }) as unknown,
      });
    });

    it('thiếu thật (cần 2,5) vẫn tách dòng 0,5; hàng cân đo (Kg) giữ như cũ', async () => {
      setup(2.5, 'Cái', [signedLine()]);
      await service.computeAndUpsertProposals('1');
      expect(createdQty()).toEqual([0.5]);

      prisma.purchaseProposalItem.create.mockClear();
      setup(2.0001, 'Kg', [signedLine()]);
      await service.computeAndUpsertProposals('1');
      expect(createdQty()).toEqual([0.0001]);
    });

    // 24/12/2026: lệnh thêm SKU (dòng 20) rồi "Đóng phần thiếu" (dòng mua lại 60) - trước đây ra 80 + 60.
    it('2 dòng chưa ký cùng vật tư: tổng đúng bằng phần còn mua, phần giảm trừ vào dòng chưa vào đơn', async () => {
      const line = (id: bigint, buy: number, over: object = {}) =>
        signedLine({ id, status: PurchaseProposalStatus.NEW, buyQty: decimal(buy), ...over });
      const lines = () => [
        line(951n, 20, { supplierOrderId: 5n }),
        line(952n, 60, { reorderOfItemId: 950n }),
      ];
      setup(75, 'Cái', lines());
      await service.computeAndUpsertProposals('1');
      expect(createdQty()).toEqual([]);
      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledTimes(1);
      // Dòng mua lại: định mức in trên phiếu = đúng phần mua lại, không cộng hao hụt lần 2.
      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
        where: { id: 952n },
        data: expect.objectContaining({
          buyQty: 55,
          requiredQty: 55,
          appliedWastePct: 0,
          actualStock: 0,
        }) as unknown,
      });

      prisma.purchaseProposalItem.update.mockClear();
      setup(12, 'Cái', lines());
      await service.computeAndUpsertProposals('1');
      const writes = prisma.purchaseProposalItem.update.mock.calls as [
        { where: { id: bigint }; data: { buyQty: number; status?: string } },
      ][];
      expect(writes.map(([a]) => [a.where.id, a.data.buyQty, a.data.status])).toEqual([
        [951n, 12, undefined],
        [952n, 0, PurchaseProposalStatus.PURCHASED],
      ]);
    });

    it('đổi quy cách khi quy cách cũ còn 2 dòng chưa ký: đổi cả 2 dòng, tổng đúng bằng phần còn mua', async () => {
      setup(80, 'Cái', [
        signedLine({
          id: 951n,
          status: PurchaseProposalStatus.NEW,
          buyQty: decimal(20),
          spec: 'CŨ',
        }),
        signedLine({
          id: 952n,
          status: PurchaseProposalStatus.NEW,
          buyQty: decimal(60),
          spec: 'CŨ',
        }),
      ]);
      await service.computeAndUpsertProposals('1');
      expect(createdQty()).toEqual([]);
      expect(prisma.purchaseProposalItem.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [951n, 952n] } },
        data: { spec: null },
      });
      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledTimes(1);
      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
        where: { id: 951n },
        data: expect.objectContaining({ buyQty: 20 }) as unknown,
      });
    });

    it('đóng phần thiếu: không còn đề xuất mở và đã đủ tồn thì không tạo đề xuất rỗng', async () => {
      setup(2, 'Cái', []);
      prisma.purchaseProposal.findFirst.mockResolvedValue(null);
      stockReservationsService.getAvailableQty.mockResolvedValue(100);
      await expect(
        service.computeAndUpsertProposals('1', { shortClosedMaterialIds: [60n] }),
      ).resolves.toEqual([]);
      expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
    });

    it('đóng phần thiếu vật tư khác: không mở transaction, không đụng dòng của vật tư này', async () => {
      setup(80, 'Cái', [signedLine()]);
      await expect(
        service.computeAndUpsertProposals('1', { shortClosedMaterialIds: [999_999n] }),
      ).resolves.toEqual([]);
      expect(prisma.purchaseProposal.findFirst).not.toHaveBeenCalled();
    });
  });

  // H2 (26/12/2026): quy cách nệm chỉ SKU huỷ dùng, đã đủ tồn nên không còn dòng mua mở - trước đây giữ chỗ nằm lại tới khi cả lệnh
  // Kết thúc.
  it('H2: quy cách chỉ còn trên giữ chỗ (không còn dòng mua mở) được tính lại để nhả, không sinh dòng mua số 0', async () => {
    const nem = { id: 63n, code: 'VTK-340', warehouse: { id: 94n, code: 'kho-nem' } };
    prisma.pieceMaterialItem.findMany.mockResolvedValue([]);
    prisma.bomAccessoryItem.findMany.mockResolvedValue([
      {
        bomRevisionId: 5n,
        materialId: nem.id,
        kind: AccessoryItemKind.ACCESSORY,
        qtyPerUnit: decimal(1),
        spec: 'Y',
      },
    ]);
    prisma.material.findMany.mockResolvedValue([nem]);
    prisma.stockReservation.findMany.mockResolvedValue([
      { materialId: nem.id, spec: 'X', quantity: decimal(50), consumedQty: decimal(0) },
      // Đã xuất hết phần giữ: không còn gì để nhả.
      { materialId: nem.id, spec: 'Z', quantity: decimal(5), consumedQty: decimal(5) },
    ]);

    await service.computeAndUpsertProposals('1');

    const specs = (
      stockReservationsService.releaseOwnHoldsForRecompute.mock.calls as [
        unknown,
        { spec: string },
      ][]
    ).map(([, input]) => input.spec);
    expect(specs).toEqual(['X', 'Y']);
    const [createArgs] = prisma.purchaseProposal.create.mock.calls[0] as unknown as [
      { data: { items: { create: { spec: string | null; buyQty: number }[] } } },
    ];
    expect(createArgs.data.items.create.map((i) => [i.spec, i.buyQty])).toEqual([['Y', 20]]);
  });

  // D6 (26/12/2026): làm tròn số thiếu TRƯỚC khi trừ hàng đang về sinh dòng mua dưới 1 đơn vị, duyệt đơn thành mua thừa 1.
  describe('D6: vật tư "làm tròn khi mua" đã nhận số lẻ rồi tính lại', () => {
    const signed = () => ({
      id: 950n,
      materialId: day.id,
      spec: null,
      status: PurchaseProposalStatus.PURCHASING,
      buyQty: decimal(100),
      orderQty: null,
      receivedQty: decimal(40.27),
      supplierOrderId: null,
      sharedPool: false,
    });
    /** Lệnh cần `need` (20 SKU x 2 mảnh), trong kho còn đúng 40,27 đã nhận. */
    const setup = (need: number) => {
      prisma.pieceMaterialItem.findMany.mockResolvedValue([
        { bomRevisionId: 5n, pieceId: 40n, materialId: day.id, qtyPerPiece: decimal(need / 40) },
      ]);
      prisma.material.findMany.mockResolvedValue([{ ...day, purchaseRoundUp: true }]);
      prisma.purchaseProposal.findFirst.mockResolvedValue({
        id: 900n,
        status: PurchaseProposalStatus.NEW,
        items: [signed()],
      });
      stockReservationsService.getAvailableQty.mockResolvedValue(40.27);
    };
    const createdQty = () =>
      (prisma.purchaseProposalItem.create.mock.calls as [{ data: { buyQty: number } }][]).map(
        ([a]) => a.data.buyQty,
      );

    it('ký 100, nhận 40,27, cần 100: không sinh dòng mua mới', async () => {
      setup(100);
      await service.computeAndUpsertProposals('1');
      expect(createdQty()).toEqual([]);
    });

    it('ký 100, nhận 40,27, cần 120: dòng mới đúng 20', async () => {
      setup(120);
      await service.computeAndUpsertProposals('1');
      expect(createdQty()).toEqual([20]);
    });

    // B5 (vòng 2, 26/12/2026): hết thiếu (0) cũng tính theo số nguyên - 99,5 làm tròn là 100, không phải "nhu cầu giảm".
    it('ký 100, nhận đủ nhu cầu 99,5 (tồn 99,6): không sinh dòng, không báo nhu cầu giảm', async () => {
      setup(99.5);
      prisma.purchaseProposal.findFirst.mockResolvedValue({
        id: 900n,
        status: PurchaseProposalStatus.NEW,
        items: [{ ...signed(), receivedQty: decimal(99.6) }],
      });
      stockReservationsService.getAvailableQty.mockResolvedValue(99.6);
      // Đủ dữ liệu để tin "nhu cầu giảm" phát được nếu lượt tính coi là giảm.
      Object.assign(prisma.material, {
        findUnique: jest
          .fn()
          .mockResolvedValue({ code: day.code, name: 'Dây', unit: 'Kg', buyerId: 'u-buyer' }),
      });
      prisma.productionInvoice.findUnique.mockResolvedValue({ id: 1n, code: 'PI-1' });
      await service.computeAndUpsertProposals('1');
      expect(createdQty()).toEqual([]);
      expect(notificationsService.emit).not.toHaveBeenCalledWith(
        'PURCHASE_DEMAND_DROPPED',
        expect.anything(),
      );
    });

    it('xem trước ra cùng số với lúc ghi (cần 100 -> mua thêm 0)', async () => {
      setup(100);
      Object.assign(prisma, {
        stockQuant: {
          findMany: jest
            .fn()
            .mockResolvedValue([
              { warehouseId: day.warehouse.id, materialId: day.id, spec: '', qty: decimal(40.27) },
            ]),
        },
      });
      Object.assign(stockReservationsService, {
        getReservedQtyMap: jest.fn().mockResolvedValue(new Map()),
      });

      const preview = await service.previewDemand(
        1n,
        [
          {
            id: 10n,
            bomRevisionId: 5n,
            quantity: 20,
            wireMaterialId: null,
            cushionMaterialId: null,
            warehouseCode: null,
          },
        ],
        new PreviewContext([signed()]),
      );

      expect(preview.errors).toEqual([]);
      expect(preview.lines.map((l) => l.buyQty)).toEqual([0]);
    });
  });
});
