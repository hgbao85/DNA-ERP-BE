import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PurchaseProposalSource, PurchaseProposalStatus } from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { MaterialYieldRecipesService } from '../material-yield-recipes/material-yield-recipes.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { PreviewContext } from './non-steel-demand.util';
import { MaterialYieldRecipePurchaseService } from './material-yield-recipe-purchase.service';

describe('MaterialYieldRecipePurchaseService', () => {
  let service: MaterialYieldRecipePurchaseService;
  let stockReservationsService: {
    getAvailableQty: jest.Mock;
    reserveOrAdjust: jest.Mock;
    releaseOwnHoldsForRecompute: jest.Mock;
  };
  let materialYieldRecipesService: { getProductionDemand: jest.Mock; getOutputSupply: jest.Mock };
  let prisma: {
    productionInvoice: { findUnique: jest.Mock };
    material: { findMany: jest.Mock };
    materialYieldRecipe: { findMany: jest.Mock };
    purchaseProposal: {
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      findUniqueOrThrow: jest.Mock;
    };
    purchaseProposalItem: {
      update: jest.Mock;
      create: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
    };
    stockReservation: { findMany: jest.Mock };
    $queryRaw: jest.Mock;
    $executeRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let notificationsService: { emit: jest.Mock; resolve: jest.Mock };

  const pi = { id: 1n };
  const chanNhom = { id: 40n, code: 'CHAN-NHOM-01' }; // outputMaterial
  const thanhNhom = { id: 80n, code: 'NHOM-01', warehouse: { id: 95n, code: 'kho-nhom' } }; // inputMaterial

  const qtyRow = (qty: number) => Promise.resolve([{ qty: { toNumber: () => qty } }]);
  const decimal = (n: number) => ({ toNumber: () => n });

  // Demand item mặc định: requiredOutputQty=100, onHand=20 -> shortfall=80, piecesPerBar=12 ->
  // requiredInputQty = ceil(80/12) = 7.
  const demandItem = (overrides: Partial<Record<string, unknown>> = {}) => ({
    recipeId: '5',
    outputMaterialId: chanNhom.id.toString(),
    outputMaterialCode: chanNhom.code,
    outputMaterialName: 'Chân nhôm',
    requiredOutputQty: 100,
    onHandOutputQty: 20,
    shortfallOutputQty: 80,
    inputMaterialId: thanhNhom.id.toString(),
    inputMaterialCode: thanhNhom.code,
    inputMaterialName: 'Thanh nhôm',
    requiredInputQty: 7,
    ...overrides,
  });

  const recipeRow = (overrides: Partial<Record<string, unknown>> = {}) => ({
    id: 5n,
    outputMaterialId: chanNhom.id,
    inputMaterialId: thanhNhom.id,
    piecesPerBar: 12,
    ...overrides,
  });
  const outputSupply = (usable: number, made = 0) =>
    new Map([[chanNhom.id.toString(), { usable, taken: 0, made }]]);

  beforeEach(() => {
    prisma = {
      productionInvoice: { findUnique: jest.fn().mockResolvedValue(pi) },
      material: { findMany: jest.fn().mockResolvedValue([thanhNhom]) },
      materialYieldRecipe: {
        findMany: jest.fn().mockResolvedValue([recipeRow()]),
      },
      purchaseProposal: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(
          (args: {
            data: {
              items: { create: { materialId: bigint; buyQty: number; actualStock: number }[] };
            };
          }) =>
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
          items: [{ id: 950n, materialId: 80n, buyQty: decimal(0) }],
        }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 900n,
          status: PurchaseProposalStatus.NEW,
          items: [{ id: 950n, materialId: 80n, buyQty: decimal(7) }],
        }),
      },
      purchaseProposalItem: {
        update: jest.fn(),
        create: jest.fn(),
        findMany: jest.fn().mockResolvedValue([{ status: PurchaseProposalStatus.NEW }]),
        count: jest.fn().mockResolvedValue(0),
      },
      stockReservation: { findMany: jest.fn().mockResolvedValue([]) },
      $queryRaw: jest.fn(() => qtyRow(0)),
      $executeRaw: jest.fn().mockResolvedValue(0),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
    };
    materialYieldRecipesService = {
      getProductionDemand: jest.fn().mockResolvedValue([demandItem()]),
      getOutputSupply: jest.fn().mockResolvedValue(outputSupply(20)),
    };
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
    service = new MaterialYieldRecipePurchaseService(
      prisma as unknown as PrismaServiceType,
      materialYieldRecipesService as unknown as MaterialYieldRecipesService,
      stockReservationsService as unknown as StockReservationsService,
      notificationsService as unknown as NotificationsService,
    );
  });

  it('trả [] khi getProductionDemand trả [] (chưa có ProductionOrder/recipe nào áp dụng)', async () => {
    materialYieldRecipesService.getProductionDemand.mockResolvedValue([]);

    const result = await service.computeAndUpsertProposals('1');

    expect(result).toEqual([]);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  describe('vật tư ra đã đủ (không cần cắt thêm cây nào)', () => {
    const openLines = jest.fn<Promise<unknown[]>, []>();
    const holds = jest.fn();
    const pieceYields = jest.fn();
    const steelLines = jest.fn();
    const line = (over: object = {}) => ({
      id: 950n,
      materialId: 80n,
      status: PurchaseProposalStatus.NEW,
      buyQty: decimal(50),
      orderQty: null,
      receivedQty: decimal(0),
      ...over,
    });
    const hold = (quantity: number, consumed: number) => ({
      materialId: 80n,
      quantity: decimal(quantity),
      consumedQty: decimal(consumed),
    });
    const setLines = (...items: object[]) => {
      openLines.mockResolvedValue(items);
      prisma.purchaseProposal.findFirst.mockResolvedValue({
        id: 900n,
        status: PurchaseProposalStatus.NEW,
        items,
      });
    };
    beforeEach(() => {
      materialYieldRecipesService.getOutputSupply.mockResolvedValue(outputSupply(100, 100));
      openLines.mockReset().mockResolvedValue([]);
      holds.mockReset().mockResolvedValue([]);
      pieceYields.mockReset().mockResolvedValue([]);
      steelLines.mockReset().mockResolvedValue([]);
      prisma.purchaseProposalItem.findMany.mockImplementation(
        (args: { select?: { materialId?: boolean } }) =>
          args.select?.materialId ? openLines() : Promise.resolve([{ status: 'NEW' }]),
      );
      Object.assign(prisma, {
        stockReservation: { findMany: holds },
        productionOrder: {
          findMany: jest
            .fn()
            .mockResolvedValue([
              { id: 10n, bomRevisionId: 5n, quantity: 100, productionInvoiceItem: {} },
            ]),
        },
        bomPiece: {
          findMany: jest
            .fn()
            .mockResolvedValue([{ bomRevisionId: 5n, pieceId: 40n, qtyPerUnit: 1 }]),
        },
        pieceMaterialItem: { findMany: jest.fn().mockResolvedValue([]) },
        consumableBom: { findMany: jest.fn().mockResolvedValue([]) },
        bomAccessoryItem: { findMany: jest.fn().mockResolvedValue([]) },
        bomOption: { findMany: jest.fn().mockResolvedValue([]) },
        pieceMaterialYield: { findMany: pieceYields },
        cuttingProposalLine: { findMany: steelLines },
      });
    });

    it.each([
      ['huỷ SKU', { lowerSignedOnDrop: true }],
      ['đóng phần thiếu', { shortClosedMaterialIds: [80n] }],
      ['nút Tạo lại', { dropUnneeded: true }],
    ])('%s, còn dòng chưa ký 50: dòng về 0 và đóng', async (_ten, opts) => {
      setLines(line());
      await service.computeAndUpsertProposals('1', opts);
      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
        where: { id: 950n },
        data: expect.objectContaining({
          buyQty: 0,
          status: PurchaseProposalStatus.PURCHASED,
        }) as unknown,
      });
    });

    it('lượt tính thường (duyệt thêm SKU): để nguyên dòng đang mua, hàng ra sẵn có thể lệnh khác cũng đang trông vào', async () => {
      setLines(line());
      holds.mockResolvedValue([hold(80, 50)]);
      await expect(service.computeAndUpsertProposals('1')).resolves.toEqual([]);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it.each([
      ['huỷ SKU', { lowerSignedOnDrop: true }],
      ['đóng phần thiếu', { shortClosedMaterialIds: [80n] }],
      ['nút Tạo lại', { dropUnneeded: true }],
    ])(
      '%s, nguyên liệu cũng là sắt trong phương án cắt của lệnh: không đụng dòng mua và phần giữ chỗ của sắt',
      async (_ten, opts) => {
        setLines(line());
        holds.mockResolvedValue([hold(80, 50)]);
        steelLines.mockResolvedValue([{ materialId: 80n }]);
        await expect(service.computeAndUpsertProposals('1', opts)).resolves.toEqual([]);
        expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
        expect(stockReservationsService.releaseOwnHoldsForRecompute).not.toHaveBeenCalled();
      },
    );

    it('huỷ SKU, còn dòng đã ký 50: số cần về 0, số đã đặt NCC giữ 50', async () => {
      setLines(line({ status: PurchaseProposalStatus.PURCHASING }));
      await service.computeAndUpsertProposals('1', { lowerSignedOnDrop: true });
      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
        where: { id: 950n },
        data: { buyQty: 0, orderQty: 50 },
      });
    });

    it('không còn dòng mua, còn giữ chỗ 30 chưa xuất: nhả giữ chỗ, không mở đề xuất rỗng', async () => {
      holds.mockResolvedValue([hold(80, 50)]);
      stockReservationsService.releaseOwnHoldsForRecompute.mockResolvedValue({
        ownConsumedQty: 50,
        sourceConsumedQty: 50,
        inTransitQty: 0,
      });
      await expect(
        service.computeAndUpsertProposals('1', { lowerSignedOnDrop: true }),
      ).resolves.toEqual([]);
      expect(stockReservationsService.reserveOrAdjust).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ materialId: 80n, qty: 50 }),
      );
      expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
    });

    it('đề xuất đang mở của vật tư khác: nhả giữ chỗ, không thêm dòng số 0', async () => {
      setLines();
      holds.mockResolvedValue([hold(80, 50)]);
      await service.computeAndUpsertProposals('1', { lowerSignedOnDrop: true });
      expect(stockReservationsService.reserveOrAdjust).toHaveBeenCalled();
      expect(prisma.purchaseProposalItem.create).not.toHaveBeenCalled();
    });

    it('không còn dòng mua, giữ chỗ đã xuất hết: không mở giao dịch', async () => {
      holds.mockResolvedValue([hold(50, 50)]);
      await expect(
        service.computeAndUpsertProposals('1', { lowerSignedOnDrop: true }),
      ).resolves.toEqual([]);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it.each([
      ['nút Tạo lại', { dropUnneeded: true }],
      ['đóng phần thiếu', { shortClosedMaterialIds: [80n] }],
      ['huỷ SKU', { lowerSignedOnDrop: true }],
    ])(
      'cùng vật tư đó còn dùng cắt theo mảnh: để nguyên số của phần theo mảnh (%s)',
      async (_ten, opts) => {
        setLines(line());
        pieceYields.mockResolvedValue([{ bomRevisionId: 5n, pieceId: 40n, materialId: 80n }]);
        await expect(service.computeAndUpsertProposals('1', opts)).resolves.toEqual([]);
        expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
        expect(stockReservationsService.releaseOwnHoldsForRecompute).not.toHaveBeenCalled();
      },
    );
  });

  it('trả [] khi mọi requiredInputQty = 0 (tồn output đã đủ, không cần cắt thêm)', async () => {
    materialYieldRecipesService.getOutputSupply.mockResolvedValue(outputSupply(100));
    prisma.purchaseProposalItem.findMany.mockResolvedValue([]);

    const result = await service.computeAndUpsertProposals('1');

    expect(result).toEqual([]);
    expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
  });

  it('không đủ tồn nguyên liệu vào - tạo PurchaseProposal NEW với sourceType=MATERIAL_YIELD_RECIPE', async () => {
    // requiredInputQty=7 (đã tính sẵn trong demand), actualStock (thanh nhôm) = 0 -> buyQty = 7.
    const result = await service.computeAndUpsertProposals('1');

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      recipeId: '5',
      outputMaterialCode: 'CHAN-NHOM-01',
      materialId: '80',
      materialCode: 'NHOM-01',
      piecesPerBar: 12,
      requiredInputQty: 7,
      actualStock: 0,
      buyQty: 7,
      purchaseProposalId: '900',
    });
    expect(prisma.purchaseProposal.create).toHaveBeenCalledWith({
      data: {
        sourceType: PurchaseProposalSource.MATERIAL_YIELD_RECIPE,
        productionInvoiceId: 1n,
        warehouseCode: 'kho-nhom',
        items: {
          create: [
            { materialId: 80n, buyQty: 7, actualStock: 0, appliedWastePct: 0, requiredQty: 7 },
          ],
        },
      },
      include: { items: true },
    });
  });

  it('gộp 2 recipe khác nhau dùng CHUNG 1 inputMaterialId - cộng dồn requiredInputQty', async () => {
    materialYieldRecipesService.getProductionDemand.mockResolvedValue([
      demandItem({ recipeId: '5' }),
      demandItem({
        recipeId: '6',
        outputMaterialId: '41',
        outputMaterialCode: 'CHAN-INOX-01',
        requiredOutputQty: 60,
      }),
    ]);
    prisma.materialYieldRecipe.findMany.mockResolvedValue([
      recipeRow(),
      recipeRow({ id: 6n, outputMaterialId: 41n, piecesPerBar: 20 }),
    ]);

    const result = await service.computeAndUpsertProposals('1');

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ requiredInputQty: 10, buyQty: 10 });
  });

  it('buyQty tính theo tồn KHẢ DỤNG (getAvailableQty), không phải tồn vật lý thô', async () => {
    prisma.$queryRaw.mockResolvedValue(await qtyRow(20)); // tồn vật lý dư dả...
    stockReservationsService.getAvailableQty.mockResolvedValue(4); // ...nhưng PI khác đã giữ chỗ phần lớn

    const result = await service.computeAndUpsertProposals('1');

    // requiredInputQty=7, available=4 -> consumeQty=4, buyQty=3.
    expect(result[0]).toMatchObject({ actualStock: 20, buyQty: 3 });
    expect(stockReservationsService.getAvailableQty).toHaveBeenCalledWith(
      expect.anything(),
      thanhNhom.warehouse.id,
      thanhNhom.id,
      20,
    );
  });

  it('2026-10-08: cộng đệm Material.purchaseWastePercentage vào buyQty, ceil lên cây/tấm nguyên', async () => {
    prisma.material.findMany.mockResolvedValue([
      { ...thanhNhom, purchaseWastePercentage: decimal(5) },
    ]);
    // requiredInputQty=7 (demand mặc định), actualStock=0 -> buyQty gốc=7. Đệm 5% -> 7×1.05=7.35 ->
    // ceil=8 (không mua lẻ cây).

    const result = await service.computeAndUpsertProposals('1');

    expect(result[0]).toMatchObject({ requiredInputQty: 7, buyQty: 8 });
  });

  it('purchaseWastePercentage=null (chưa cấu hình) - buyQty không đổi (tương thích ngược)', async () => {
    prisma.material.findMany.mockResolvedValue([{ ...thanhNhom, purchaseWastePercentage: null }]);

    const result = await service.computeAndUpsertProposals('1');

    expect(result[0]).toMatchObject({ requiredInputQty: 7, buyQty: 7 });
  });

  it('2026-10-10: purchaseRoundUp=false ép GIỮ thập phân (vd Tấm sắt la - mua theo tấm lẻ)', async () => {
    prisma.material.findMany.mockResolvedValue([
      { ...thanhNhom, purchaseWastePercentage: decimal(5), purchaseRoundUp: false },
    ]);
    // Cùng input test "ceil lên cây/tấm nguyên" ở trên (requiredInputQty=7, đệm 5% -> 7.35) nhưng
    // purchaseRoundUp=false ép giữ thập phân - KHÔNG ceil lên 8.

    const result = await service.computeAndUpsertProposals('1');

    expect(result[0].requiredInputQty).toBe(7);
    expect(result[0].buyQty).toBeCloseTo(7.35);
  });

  it('purchaseRoundUp=true/null (mặc định) - vẫn ceil như cũ', async () => {
    prisma.material.findMany.mockResolvedValue([
      { ...thanhNhom, purchaseWastePercentage: decimal(5), purchaseRoundUp: null },
    ]);

    const result = await service.computeAndUpsertProposals('1');

    expect(result[0]).toMatchObject({ requiredInputQty: 7, buyQty: 8 });
  });

  it('buyQty gốc=0 (đủ tồn) - vẫn 0 sau khi đệm % (giữ đúng nhánh auto-PURCHASED)', async () => {
    prisma.material.findMany.mockResolvedValue([
      { ...thanhNhom, purchaseWastePercentage: decimal(5) },
    ]);
    prisma.$queryRaw.mockResolvedValue(await qtyRow(20)); // actualStock=20 >= requiredInputQty=7

    const result = await service.computeAndUpsertProposals('1');

    expect(result[0].buyQty).toBe(0);
  });

  it('giữ chỗ (reserveOrAdjust) đúng phần tồn đã dùng để che phủ demand, refType=MATERIAL_YIELD_RECIPE_PURCHASE', async () => {
    prisma.$queryRaw.mockResolvedValue(await qtyRow(20));
    stockReservationsService.getAvailableQty.mockResolvedValue(4);

    await service.computeAndUpsertProposals('1');

    expect(stockReservationsService.reserveOrAdjust).toHaveBeenCalledWith(expect.anything(), {
      warehouseId: thanhNhom.warehouse.id,
      materialId: thanhNhom.id,
      qty: 4,
      refType: 'MATERIAL_YIELD_RECIPE_PURCHASE',
      refId: '1',
      productionInvoiceId: 1n,
    });
  });

  it('co giữ chỗ của CHÍNH PI (dòng của nguồn + dòng "của cả lệnh") về phần đã tiêu, đúng kho đang tính (rà soát 14/11 MH1)', async () => {
    await service.computeAndUpsertProposals('1');

    expect(stockReservationsService.releaseOwnHoldsForRecompute).toHaveBeenCalledWith(
      expect.anything(),
      {
        refType: 'MATERIAL_YIELD_RECIPE_PURCHASE',
        refId: '1',
        productionInvoiceId: 1n,
        materialId: thanhNhom.id,
        warehouseId: thanhNhom.warehouse.id,
      },
    );
  });

  it('đã có proposal NEW cho đúng (PI, material) - cập nhật lại item thay vì tạo mới', async () => {
    prisma.purchaseProposal.findFirst.mockResolvedValue({
      id: 900n,
      status: PurchaseProposalStatus.NEW,
      items: [{ id: 950n, materialId: 80n }],
    });

    const result = await service.computeAndUpsertProposals('1');

    expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
    expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
      where: { id: 950n },
      data: { buyQty: 7, actualStock: 0, appliedWastePct: 0, requiredQty: 7 },
    });
    expect(result[0].purchaseProposalId).toBe('900');
  });

  it('item đã PURCHASED nhưng buyQty tính lại cao hơn receivedQty - tách dòng NEW cho phần thiếu', async () => {
    prisma.purchaseProposal.findFirst.mockResolvedValue({
      id: 900n,
      status: PurchaseProposalStatus.QUOTING,
      items: [
        {
          id: 950n,
          materialId: 80n,
          status: PurchaseProposalStatus.PURCHASED,
          receivedQty: decimal(3),
        },
      ],
    });
    // Rà soát 14/11 MH2: số mới đã trừ hàng đã nhận - ở đây 3 đã nhận đã xuất cho PI (đã tiêu 3).
    stockReservationsService.releaseOwnHoldsForRecompute.mockResolvedValue({
      ownConsumedQty: 3,
      sourceConsumedQty: 0,
      inTransitQty: 0,
    });

    await service.computeAndUpsertProposals('1'); // buyQty tính lại = 7

    expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
    expect(prisma.purchaseProposalItem.create).toHaveBeenCalledWith({
      data: {
        proposalId: 900n,
        materialId: 80n,
        buyQty: 4,
        actualStock: 0,
        appliedWastePct: 0,
        requiredQty: 7,
      },
    });
  });

  it('lệnh đã xuất 3 cây và làm ra hàng từ chính cây đó: không trừ 2 lần (24/12/2026)', async () => {
    stockReservationsService.releaseOwnHoldsForRecompute.mockResolvedValue({
      ownConsumedQty: 3,
      sourceConsumedQty: 0,
      inTransitQty: 0,
    });
    materialYieldRecipesService.getOutputSupply.mockResolvedValue(outputSupply(20, 20));

    // Cần 9 (không kể phần tự làm) - đã xuất 3 = 6. Trừ cả 2 phần thì ra 4, thiếu.
    const result = await service.computeAndUpsertProposals('1');
    expect(result[0]).toMatchObject({ buyQty: 6 });
  });

  it('findFirst gộp theo PI, còn mở (khác PURCHASED) - cùng khoá merge với 3 service kia', async () => {
    await service.computeAndUpsertProposals('1');

    // Rà soát 14/11 MH3: tìm id trước, khoá purchase-proposal-mutate rồi mới đọc lại dòng (findOpenProposalForRecompute).
    expect(prisma.purchaseProposal.findFirst).toHaveBeenCalledWith({
      where: {
        productionInvoiceId: 1n,
        status: { not: PurchaseProposalStatus.PURCHASED },
      },
      select: { id: true },
    });
  });

  it('emit PURCHASE_PROPOSAL_CREATED sau khi tạo/gộp xong', async () => {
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

  it('ném BadRequestException khi material đầu vào chưa được cấu hình Kho', async () => {
    prisma.material.findMany.mockResolvedValue([{ id: 80n, code: 'NHOM-01', warehouse: null }]);

    await expect(service.computeAndUpsertProposals('1')).rejects.toThrow(BadRequestException);
  });

  it('ném NotFoundException khi PI không tồn tại', async () => {
    prisma.productionInvoice.findUnique.mockResolvedValue(null);

    await expect(service.computeAndUpsertProposals('999')).rejects.toThrow(NotFoundException);
  });
  // Tính lại khi nhu cầu GIẢM (nghiệp vụ chốt 07/11): ranh giới là "Giám đốc đã ký" (PURCHASING).
  describe('tính lại khi nhu cầu giảm (chưa ký / đã ký)', () => {
    const mockLookups = () => {
      const withMaterial = prisma as unknown as { material?: Record<string, jest.Mock> };
      withMaterial.material = {
        ...withMaterial.material,
        findUnique: jest
          .fn()
          .mockResolvedValue({ code: 'NHOM-01', unit: 'cây', buyerId: 'u-buyer' }),
      };
      prisma.productionInvoice.findUnique.mockResolvedValue({ id: 1n, code: 'PI-2026-009' });
    };

    it('dòng NEW có orderQty 12, cần mua tính lại 7 - bỏ orderQty (về null) và báo người mua nhập lại', async () => {
      mockLookups();
      prisma.purchaseProposal.findFirst.mockResolvedValue({
        id: 900n,
        status: PurchaseProposalStatus.NEW,
        items: [
          {
            id: 950n,
            materialId: 80n,
            status: PurchaseProposalStatus.NEW,
            buyQty: decimal(10),
            orderQty: decimal(12),
            receivedQty: decimal(0),
          },
        ],
      });

      await service.computeAndUpsertProposals('1');

      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
        where: { id: 950n },
        data: expect.objectContaining({ buyQty: 7, orderQty: null }) as unknown,
      });
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PURCHASE_ORDER_QTY_RESET',
        expect.objectContaining({
          dedupeKey: 'PURCHASE_ORDER_QTY_RESET:1:80',
          params: expect.objectContaining({
            oldOrderQty: 12,
            newBuyQty: 7,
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
            materialId: 80n,
            status: PurchaseProposalStatus.SUBMITTED,
            buyQty: decimal(10),
            orderQty: decimal(12),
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
            materialId: 80n,
            status: PurchaseProposalStatus.NEW,
            buyQty: decimal(1),
            orderQty: decimal(12),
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
            materialId: 80n,
            status: PurchaseProposalStatus.PURCHASING,
            buyQty: decimal(10),
            orderQty: decimal(12),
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
          params: expect.objectContaining({ neededQty: 7, signedQty: 12 }) as unknown,
        }),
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
            materialId: 80n,
            status: PurchaseProposalStatus.PURCHASING,
            buyQty: decimal(3),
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
          materialId: 80n,
          buyQty: 7 - 3,
        }) as unknown,
      });
    });
  });

  // 24/12/2026: nhận quy đổi ra số lẻ (40,27 cây) rồi tính lại. Mọi số giữ nguyên phần lẻ, chỉ làm tròn lên 1 lần ở phần thiếu cuối.
  describe('nhận ra số lẻ rồi tính lại - không mua thừa', () => {
    interface Signed {
      buy: number;
      received: number;
      order?: number;
      closed?: boolean;
    }
    interface Ctx {
      need: number;
      stock: number;
      signed?: Signed[];
      /** Lệnh khác đang giữ chỗ. */
      held?: number;
      /** Đã xuất cho chính lệnh này. */
      consumed?: number;
      /** Còn giữ ở kho Phôi xưởng cũ (đang chuyển). */
      inTransit?: number;
      material?: object;
      /** Đang có 1 dòng mua CHƯA ký (id 990). */
      open?: number;
      /** Luồng huỷ SKU: hạ dòng đã ký về nhu cầu mới. */
      cancel?: boolean;
    }
    const statusOf = (closed?: boolean): PurchaseProposalStatus =>
      closed ? PurchaseProposalStatus.PURCHASED : PurchaseProposalStatus.PURCHASING;
    const run = async (c: Ctx) => {
      const { need, stock, signed = [], held = 0, consumed = 0, inTransit = 0, material = {} } = c;
      const round4 = (n: number) => Math.round(n * 1e4) / 1e4;
      const items = signed.map((s, i) => ({
        id: 950n + BigInt(i),
        materialId: 80n,
        spec: null,
        status: statusOf(s.closed),
        buyQty: decimal(s.buy),
        orderQty: s.order == null ? null : decimal(s.order),
        receivedQty: decimal(s.received),
        supplierOrderId: null,
        sharedPool: false,
      }));
      if (c.open != null) {
        items.push({
          ...items[0],
          id: 990n,
          status: PurchaseProposalStatus.NEW,
          buyQty: decimal(c.open),
          orderQty: null,
          receivedQty: decimal(0),
        });
      }
      const hold = (warehouseId: bigint, quantity: number, consumedQty: number) => ({
        id: warehouseId,
        refType: 'PRODUCTION_INVOICE',
        refId: '1',
        warehouseId,
        materialId: 80n,
        spec: '',
        quantity: decimal(quantity),
        consumedQty: decimal(consumedQty),
        stockLengthMm: 0,
      });
      const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;
      db.material = {
        ...db.material,
        findUnique: jest.fn().mockResolvedValue({ code: 'NHOM-01', unit: 'Cây', buyerId: 'u1' }),
      };
      db.stockQuant = {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { warehouseId: 95n, materialId: 80n, spec: '', qty: decimal(stock) },
          ]),
      };
      db.stockReservation = {
        findMany: jest
          .fn()
          .mockResolvedValue([hold(95n, consumed, consumed), hold(96n, inTransit, 0)]),
      };
      db.warehouse = {
        findMany: jest.fn().mockResolvedValue([
          { id: 95n, kind: 'PHOI', workshopId: 1n },
          { id: 96n, kind: 'PHOI', workshopId: 2n },
        ]),
      };
      prisma.productionInvoice.findUnique.mockResolvedValue({ id: 1n, code: 'PI-2026-009' });
      materialYieldRecipesService.getProductionDemand.mockResolvedValue([
        demandItem({ requiredOutputQty: need }),
      ]);
      materialYieldRecipesService.getOutputSupply.mockResolvedValue(new Map());
      prisma.material.findMany.mockResolvedValue([{ ...thanhNhom, ...material }]);
      prisma.materialYieldRecipe.findMany.mockResolvedValue([
        {
          id: 5n,
          piecesPerBar: 1,
          outputMaterialId: chanNhom.id,
          inputMaterialId: thanhNhom.id,
          outputMaterial: { ...chanNhom, warehouseId: 97n },
          inputMaterial: { ...thanhNhom, ...material },
        },
      ]);
      db.pieceMaterialItem = {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { bomRevisionId: 5n, pieceId: 41n, materialId: chanNhom.id, qtyPerPiece: decimal(1) },
          ]),
      };
      db.bomPiece = {
        findMany: jest.fn().mockResolvedValue([{ bomRevisionId: 5n, pieceId: 41n, qtyPerUnit: 1 }]),
      };
      prisma.$queryRaw.mockImplementation(() => qtyRow(stock));
      prisma.purchaseProposal.findFirst.mockResolvedValue(
        items.length > 0 ? { id: 900n, status: PurchaseProposalStatus.PURCHASING, items } : null,
      );
      Object.assign(stockReservationsService, {
        getReservedQtyMap: jest.fn().mockResolvedValue(new Map([['95:80::0', held]])),
        getAvailableQty: jest.fn((_tx, _wh, _mat, onHand: number) =>
          Promise.resolve(Math.max(0, round4(onHand - held))),
        ),
        releaseOwnHoldsForRecompute: jest.fn().mockResolvedValue({
          ownConsumedQty: consumed,
          sourceConsumedQty: 0,
          inTransitQty: inTransit,
        }),
      });

      const orders = [
        {
          id: 10n,
          bomRevisionId: 5n,
          quantity: need,
          wireMaterialId: null,
          cushionMaterialId: null,
          warehouseCode: null,
        },
      ];
      const shown = await service.previewOwnDemand(1n, orders, new PreviewContext(items));
      expect(shown.errors).toEqual([]);

      await service.computeAndUpsertProposals('1', { lowerSignedOnDrop: c.cancel === true });
      const firstCreate = prisma.purchaseProposal.create.mock.calls as unknown as [
        { data: { items: { create: { buyQty: number; actualStock: number }[] } } },
      ][];
      const created = [
        ...firstCreate.flatMap(([a]) => a.data.items.create.filter((i) => i.buyQty !== 0)),
        ...(
          prisma.purchaseProposalItem.create.mock.calls as [
            { data: { buyQty: number; actualStock: number } },
          ][]
        ).map(([a]) => a.data),
      ];
      const updateCalls = prisma.purchaseProposalItem.update.mock.calls as [
        { where: { id: bigint }; data: { buyQty: number } },
      ][];
      // Số ở màn duyệt lệnh phải đúng bằng số đường ghi mua thêm (dòng tạo mới + dòng chưa ký vừa ghi lại).
      const rewritten = updateCalls
        .filter(([a]) => a.where.id === 990n)
        .map(([a]) => a.data.buyQty);
      expect(shown.lines[0].buyQty).toBe(
        [...created.map((i) => i.buyQty), ...rewritten].reduce((s, q) => s + q, 0),
      );
      return {
        created: created.map((i) => i.buyQty),
        actualStock: created.map((i) => i.actualStock),
        updates: updateCalls.map(([a]) => a.data),
        dropped: (notificationsService.emit.mock.calls as [string, unknown][]).filter(
          ([e]) => e === 'PURCHASE_DEMAND_DROPPED',
        ).length,
        held: (
          stockReservationsService.reserveOrAdjust.mock.calls as [unknown, { qty: number }][]
        ).map(([, a]) => a.qty),
      };
    };
    const NOTHING = { created: [], updates: [], dropped: 0 };
    const HAO = (pct: number) => ({ purchaseWastePercentage: decimal(pct) });

    it.each([0, 40, 40.0005, 40.27, 40.5, 40.999, 40.9995])(
      'cần 100, đã ký 100, đã nhận %p -> không mua thêm, không báo giảm, không hạ dòng đã ký',
      async (received) => {
        const signed = [{ buy: 100, received }];
        const c = { need: 100, stock: received, signed };
        expect(await run(c)).toMatchObject(NOTHING);
        jest.clearAllMocks();
        expect(await run({ ...c, cancel: true })).toMatchObject(NOTHING);
      },
    );

    it.each<[string, Ctx]>([
      [
        'lệnh khác đang giữ 40,27 cùng kho',
        { need: 100, stock: 80.54, held: 40.27, signed: [{ buy: 100, received: 40.27 }] },
      ],
      [
        'đã xuất lẻ 10,5 cho lệnh',
        { need: 100, stock: 29.77, consumed: 10.5, signed: [{ buy: 100, received: 40.27 }] },
      ],
      [
        '40,8 còn ở xưởng cũ, 30,8 ở xưởng mới',
        { need: 100, stock: 30.8, inTransit: 40.8, signed: [{ buy: 100, received: 71.6 }] },
      ],
      [
        'kho có sẵn 10,6 nên chỉ ký 90',
        { need: 100, stock: 51.2, signed: [{ buy: 90, received: 40.6 }] },
      ],
      [
        'hao 1,5% nên ký 102, đã xuất lẻ',
        {
          need: 100,
          stock: 0.05,
          consumed: 40.9,
          signed: [{ buy: 102, received: 40.95 }],
          material: HAO(1.5),
        },
      ],
      [
        'dòng trước nhận lố 50,5 / 50 và đã đóng',
        {
          need: 100,
          stock: 71.2,
          signed: [
            { buy: 50, received: 50.5, closed: true },
            { buy: 50, received: 20.7 },
          ],
        },
      ],
      [
        'nhu cầu còn 40, dòng đã hạ về đúng số đã nhận 40,27',
        { need: 40, stock: 40.27, signed: [{ buy: 40.27, order: 100, received: 40.27 }] },
      ],
      [
        'vật tư giữ số lẻ, ký 101,5, nhận 64,9 (không đẻ dòng mua số 0)',
        {
          need: 100,
          stock: 64.9,
          signed: [{ buy: 101.5, received: 64.9 }],
          material: { ...HAO(1.5), purchaseRoundUp: false },
        },
      ],
      [
        'vật tư giữ số lẻ, hao 5%, đã đủ 7,35',
        { need: 7, stock: 7.35, material: { ...HAO(5), purchaseRoundUp: false } },
      ],
      ['nhận đủ 3 × 33,3333 = 99,9999', { need: 100, stock: 99.9999 }],
      [
        'dòng 0,27 đẻ ra trước đây đã lỡ ký',
        {
          need: 100,
          stock: 40.27,
          signed: [
            { buy: 100, received: 40.27 },
            { buy: 0.27, received: 0 },
          ],
        },
      ],
    ])('đủ hàng: %s -> không mua thêm, không báo giảm', async (_name, c) => {
      expect(await run(c)).toMatchObject(NOTHING);
    });

    it.each<[string, Ctx, number, object[]?]>([
      ['hụt 0,73', { need: 100, stock: 99.27 }, 1],
      ['tồn tự do 10, lệnh khác giữ 40,27', { need: 100, stock: 50.27, held: 40.27 }, 90],
      [
        'nhu cầu tăng lên 103',
        { need: 103, stock: 40.27, signed: [{ buy: 100, received: 40.27 }] },
        3,
      ],
      [
        'nhu cầu lên 160, đã đặt 150 (cần 100, mua dư 50)',
        { need: 160, stock: 40.27, signed: [{ buy: 100, order: 150, received: 40.27 }] },
        10,
        // Phần mua dư nay là phần lệnh cần: ghi vào số cần để hàng về được giữ cho lệnh.
        [{ buyQty: 150 }],
      ],
      [
        'vật tư giữ số lẻ, hao 5%, đang có 7',
        { need: 7, stock: 7, material: { ...HAO(5), purchaseRoundUp: false } },
        0.35,
      ],
      [
        'vật tư giữ số lẻ, hao 5%, đã ký 7,35, nhu cầu lên 8 (8,4 kể cả hao)',
        {
          need: 8,
          stock: 0,
          signed: [{ buy: 7.35, received: 0 }],
          material: { ...HAO(5), purchaseRoundUp: false },
        },
        1.05,
      ],
      ['tồn âm', { need: 100, stock: -5 }, 100],
    ])('thiếu thật: %s -> mua đúng phần thiếu', async (_name, c, expected, updates = []) => {
      expect(await run(c)).toMatchObject({ created: [expected], updates, dropped: 0 });
    });

    it('nhu cầu giảm thật: báo 1 lần, hạ dòng đã ký về nhu cầu mới nhưng không dưới số đã nhận', async () => {
      const signed = [{ buy: 100, received: 40.27 }];
      expect(await run({ need: 90, stock: 40.27, signed, cancel: true })).toMatchObject({
        created: [],
        updates: [{ buyQty: 90, orderQty: 100 }],
        dropped: 1,
      });
      jest.clearAllMocks();
      expect(await run({ need: 40, stock: 40.27, signed, cancel: true })).toMatchObject({
        created: [],
        updates: [{ buyQty: 40.27, orderQty: 100 }],
        dropped: 1,
      });
      jest.clearAllMocks();
      expect(await run({ need: 90, stock: 40.27, signed })).toMatchObject({
        created: [],
        updates: [],
        dropped: 1,
      });
    });

    // "Đóng phần thiếu" mua lại đúng (số cần - đã nhận): số cần trên dòng đã ký phải là số thật, không làm tròn.
    it.each<[string, Ctx, number, number]>([
      ['còn chờ 0,7', { need: 50, stock: 99.3, signed: [{ buy: 100, received: 99.3 }] }, 99.3, 0],
      [
        'còn chờ 0,73',
        { need: 40, stock: 40.27, signed: [{ buy: 41, received: 40.27 }] },
        40.27,
        0,
      ],
      [
        'có 0,8 tồn tự do (thiếu thật 28,93)',
        { need: 70, stock: 41.07, signed: [{ buy: 100, received: 40.27 }] },
        69.2,
        1,
      ],
    ])(
      'huỷ SKU, %s -> hạ dòng đã ký về đúng phần lệnh còn cần',
      async (_name, c, buyQty, dropped) => {
        expect(await run({ ...c, cancel: true })).toMatchObject({
          created: [],
          updates: [{ buyQty, orderQty: c.signed![0].buy }],
          dropped,
        });
      },
    );

    it('có dòng chưa ký cạnh dòng đã ký: ghi lại đúng phần thiếu; dòng 0,27 đẻ ra trước đây tự đóng', async () => {
      const signed = [{ buy: 100, received: 40.27 }];
      expect(await run({ need: 103, stock: 40.27, signed, open: 1 })).toMatchObject({
        created: [],
        updates: [{ buyQty: 3 }],
        dropped: 0,
      });
      jest.clearAllMocks();
      expect(await run({ need: 100, stock: 40.27, signed, open: 0.27 })).toMatchObject({
        created: [],
        updates: [{ buyQty: 0, status: PurchaseProposalStatus.PURCHASED }],
        dropped: 0,
      });
    });

    it('giữ chỗ không vượt tồn thật; tồn ghi trên dòng mua là số cây nguyên, tồn âm vẫn âm', async () => {
      expect((await run({ need: 100, stock: 99.9999 })).held).toEqual([99.9999]);
      jest.clearAllMocks();
      expect((await run({ need: 100, stock: 40.27 })).actualStock).toEqual([40]);
      jest.clearAllMocks();
      expect((await run({ need: 100, stock: -5 })).actualStock).toEqual([-5]);
      jest.clearAllMocks();
      expect((await run({ need: 103, stock: 99.9999 })).actualStock).toEqual([100]);
      jest.clearAllMocks();
      const material = { purchaseRoundUp: false };
      expect((await run({ need: 7, stock: 6.5, material })).actualStock).toEqual([6.5]);
    });
  });
});
