import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PurchaseProposalSource, PurchaseProposalStatus } from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ProductionBatchesService } from '../production-batches/production-batches.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { PreviewContext } from './non-steel-demand.util';
import { PieceMaterialYieldPurchaseService } from './piece-material-yield-purchase.service';

describe('PieceMaterialYieldPurchaseService', () => {
  let service: PieceMaterialYieldPurchaseService;
  let stockReservationsService: {
    getAvailableQty: jest.Mock;
    reserveOrAdjust: jest.Mock;
    releaseOwnHoldsForRecompute: jest.Mock;
  };
  let prisma: {
    productionInvoice: { findUnique: jest.Mock };
    productionOrder: { findMany: jest.Mock };
    bomPiece: { findMany: jest.Mock };
    pieceMaterialYield: { findMany: jest.Mock };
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
    $queryRaw: jest.Mock;
    $executeRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  /** Mảnh dùng được trong kho, theo id mảnh. */
  let usablePieces: jest.Mock;
  /** Mảnh đạt sẵn do chính lệnh làm (tham số onlyPiId); mặc định: mảnh có sẵn là của lệnh khác. */
  let ownMade: Map<string, number>;
  let notificationsService: { emit: jest.Mock; resolve: jest.Mock };

  const pi = { id: 1n };
  const chanNhom = { id: 40n }; // piece "chân nhôm" (needsHan=false)
  const thanhNhom = { id: 80n, code: 'NHOM-01', warehouse: { id: 95n, code: 'kho-nhom' } };

  const qtyRow = (qty: number) => Promise.resolve([{ qty: { toNumber: () => qty } }]);
  const decimal = (n: number) => ({ toNumber: () => n });

  beforeEach(() => {
    prisma = {
      productionInvoice: { findUnique: jest.fn().mockResolvedValue(pi) },
      productionOrder: {
        findMany: jest.fn().mockResolvedValue([{ id: 10n, bomRevisionId: 5n, quantity: 100 }]),
      },
      bomPiece: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { bomRevisionId: 5n, pieceId: chanNhom.id, qtyPerUnit: 1, needsHan: false },
          ]),
      },
      pieceMaterialYield: {
        findMany: jest.fn().mockResolvedValue([
          {
            bomRevisionId: 5n,
            pieceId: chanNhom.id,
            materialId: thanhNhom.id,
            piecesPerBar: 12,
            material: thanhNhom,
          },
        ]),
      },
      purchaseProposal: {
        findFirst: jest.fn().mockResolvedValue(null),
        // notifyPurchaseProposalCreated() (best-effort, NGOÀI transaction) đọc lại proposal sau khi
        // commit - null mặc định để hàm đó tự bỏ qua êm, test riêng cho notification tự override.
        findUnique: jest.fn().mockResolvedValue(null),
        // items trả về derive THẲNG từ args.data.items.create - phản ánh đúng buyQty vừa tính,
        // để check allCovered đọc found.items ngay sau create() (không cần findUniqueOrThrow
        // riêng ở nhánh tạo mới, khác nhánh gộp vào proposal có sẵn bên dưới).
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
        // Dùng ở nhánh "đã có proposal NEW" sau khi update/create item lẻ - re-fetch để đọc
        // allCovered trên TOÀN BỘ items mới nhất. Mặc định buyQty=7 khớp kịch bản chính (tồn
        // 20/100, chưa đủ) - test nào cần buyQty=0 tự override.
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 900n,
          status: PurchaseProposalStatus.NEW,
          items: [{ id: 950n, materialId: 80n, buyQty: decimal(7) }],
        }),
      },
      purchaseProposalItem: {
        update: jest.fn(),
        create: jest.fn(),
        // recomputeProposalStatus() (purchase-proposal-status.util.ts) đọc TƯƠI status của mọi
        // item sau khi create/update xong - mặc định 1 dòng NEW, test nào cần kiểm rollup cụ thể
        // (vd "buyQty=0 -> PURCHASED") tự override.
        findMany: jest.fn().mockResolvedValue([{ status: PurchaseProposalStatus.NEW }]),
        count: jest.fn().mockResolvedValue(0),
      },
      $queryRaw: jest.fn(() => qtyRow(0)),
      // lockBusinessKey() (khoá gộp theo PI, 2026-08-25) dùng $executeRaw - no-op ở test.
      $executeRaw: jest.fn().mockResolvedValue(0),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
    };
    usablePieces = jest.fn().mockReturnValue(new Map());
    ownMade = new Map();
    // 2026-09-23: cùng vá race đã áp dụng ở ConsumableMaterialPurchaseService - buyQty giờ tính theo
    // getAvailableQty(), mặc định trả về ĐÚNG actualStock truyền vào (không giữ chỗ nào khác) để
    // mọi test buyQty=barsNeeded-actualStock có sẵn không phải sửa.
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
    service = new PieceMaterialYieldPurchaseService(
      prisma as unknown as PrismaServiceType,
      {
        getPieceSupply: () =>
          Promise.resolve({ usable: usablePieces() as unknown, taken: new Map(), made: ownMade }),
      } as unknown as ProductionBatchesService,
      stockReservationsService as unknown as StockReservationsService,
      notificationsService as unknown as NotificationsService,
    );
  });

  it('trả [] khi PI chưa có ProductionOrder nào (chưa có SKU nào được Sếp duyệt)', async () => {
    prisma.productionOrder.findMany.mockResolvedValue([]);

    const result = await service.computeAndUpsertProposals('1');

    expect(result).toEqual([]);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('trả [] khi không có bomPiece needsHan=false nào (PI chỉ toàn mảnh sắt)', async () => {
    prisma.bomPiece.findMany.mockResolvedValue([]);

    const result = await service.computeAndUpsertProposals('1');

    expect(result).toEqual([]);
  });

  it('bỏ qua piece chưa khai PieceMaterialYield - không chặn PI, không tạo đề xuất', async () => {
    prisma.pieceMaterialYield.findMany.mockResolvedValue([]);

    const result = await service.computeAndUpsertProposals('1');

    expect(result).toEqual([]);
    expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
  });

  it('không đủ tồn - tính đúng số cây làm tròn lên, tạo PurchaseProposal NEW', async () => {
    // required = qtyPerUnit(1) × quantity(100) = 100 chân. onHand pool = 20 chân -> net = 80.
    // piecesPerBar = 12 -> barsNeeded = ceil(80/12) = 7. actualStock (thanh nhôm) = 0 -> buyQty = 7.
    usablePieces.mockReturnValue(new Map([['40', 20]]));

    const result = await service.computeAndUpsertProposals('1');

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      materialId: '80',
      materialCode: 'NHOM-01',
      requiredPieces: 100,
      onHandPieces: 20,
      piecesPerBar: 12,
      barsNeeded: 7,
      actualStock: 0,
      buyQty: 7,
      purchaseProposalId: '900',
    });
    expect(prisma.purchaseProposal.create).toHaveBeenCalledWith({
      data: {
        sourceType: PurchaseProposalSource.PIECE_MATERIAL_YIELD,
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

  // 2026-10-03: 1 piece giờ được phép có NHIỀU dòng PieceMaterialYield (khác material) - đảo ngược
  // ràng buộc "luôn đúng 1 material/piece" (2026-08-22). vd "Pat" vừa cần Tấm sắt la vừa cần Sắt phi.
  it('piece có 2 dòng Tự tính (2 material khác nhau) - cả 2 ĐỀU tính đủ net shortfall, không chia đôi', async () => {
    const tamSatLa = { id: 81n, code: 'SAT-014', warehouse: { id: 95n, code: 'kho-nhom' } };
    const satPhi = { id: 82n, code: 'SAT-001', warehouse: { id: 95n, code: 'kho-nhom' } };
    // required = qtyPerUnit(1) × quantity(100) = 100 piece. onHand pool = 20 -> net = 80 còn thiếu.
    usablePieces.mockReturnValue(new Map([['40', 20]]));
    prisma.pieceMaterialYield.findMany.mockResolvedValue([
      {
        bomRevisionId: 5n,
        pieceId: chanNhom.id,
        materialId: tamSatLa.id,
        piecesPerBar: 10, // 80 × 1 / 10 = 8 cây
        qtyPerPiece: 1,
        material: tamSatLa,
      },
      {
        bomRevisionId: 5n,
        pieceId: chanNhom.id,
        materialId: satPhi.id,
        piecesPerBar: 4, // 80 × 1 / 4 = 20 cây
        qtyPerPiece: 1,
        material: satPhi,
      },
    ]);

    const result = await service.computeAndUpsertProposals('1');

    expect(result).toHaveLength(2);
    expect(result).toContainEqual(
      expect.objectContaining({
        materialId: '81',
        materialCode: 'SAT-014',
        barsNeeded: 8,
        requiredPieces: 100,
        onHandPieces: 20,
      }),
    );
    expect(result).toContainEqual(
      expect.objectContaining({
        materialId: '82',
        materialCode: 'SAT-001',
        barsNeeded: 20,
        requiredPieces: 100,
        onHandPieces: 20,
      }),
    );
    // CẢ 2 material đều nằm trong CÙNG 1 PurchaseProposal (gộp theo PI, không vỡ thành 2 bản).
    expect(prisma.purchaseProposal.create).toHaveBeenCalledTimes(1);
  });

  // Phase 3a, mục 7.4 changelog 2026-09-25/26 - notifyPurchaseProposalCreated() (util dùng chung,
  // best-effort) đọc lại proposal SAU KHI computeAndUpsertProposals() đã commit.
  it('emit PURCHASE_PROPOSAL_CREATED sau khi tạo/gộp xong, khi rollup còn cần Mua hàng xử lý', async () => {
    usablePieces.mockReturnValue(new Map([['40', 20]]));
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

  // 2026-09-03: qtyPerPiece (1 piece/mảnh gồm bao nhiêu miếng vật tư thành phẩm, vd 1 "pat" gồm 3
  // miếng sắt lá) - tỷ lệ LẮP RÁP cho Sản xuất, độc lập với piecesPerBar (tỷ lệ CẮT cho Mua hàng).
  // PHẢI nhân vào SAU khi trừ tồn (net), không phải nhân vào required/onHand riêng rẽ trước khi trừ
  // - nếu không sẽ lệch đơn vị giữa 2 số đó và ra kết quả sai.
  it('L7 18/11: 2 lệnh ghim 2 bản định mức khác nhau CÙNG mảnh - mỗi phần tính theo định mức của CHÍNH bản đó, mảnh có sẵn không đếm 2 lần', async () => {
    // Lệnh 10 ghim bản 5 (12 chân/cây), lệnh 11 ghim bản 6 (5 chân/cây). Có sẵn 20 chân.
    prisma.productionOrder.findMany.mockResolvedValue([
      { id: 10n, bomRevisionId: 5n, quantity: 100 },
      { id: 11n, bomRevisionId: 6n, quantity: 50 },
    ]);
    prisma.bomPiece.findMany.mockResolvedValue([
      { bomRevisionId: 5n, pieceId: chanNhom.id, qtyPerUnit: 1, needsHan: false },
      { bomRevisionId: 6n, pieceId: chanNhom.id, qtyPerUnit: 1, needsHan: false },
    ]);
    prisma.pieceMaterialYield.findMany.mockResolvedValue([
      {
        bomRevisionId: 5n,
        pieceId: chanNhom.id,
        materialId: thanhNhom.id,
        piecesPerBar: 12,
        material: thanhNhom,
      },
      {
        bomRevisionId: 6n,
        pieceId: chanNhom.id,
        materialId: thanhNhom.id,
        piecesPerBar: 5,
        material: thanhNhom,
      },
    ]);
    usablePieces.mockReturnValue(new Map([['40', 20]]));

    const result = await service.computeAndUpsertProposals('1');

    // Bản 5: 100 - 20 có sẵn = 80 -> ceil(80/12) = 7 cây; bản 6: 50 -> ceil(50/5) = 10 cây; tổng 17.
    // Trước đây lấy định mức của bản gặp cuối (bản 6) cho cả 150 - 20 = 130 -> 26 cây.
    expect(result[0]).toMatchObject({ requiredPieces: 150, onHandPieces: 20, barsNeeded: 17 });
  });

  it('qtyPerPiece > 1 - nhân đúng chỗ (sau khi trừ tồn), không lệch đơn vị required/onHand', async () => {
    // required = qtyPerUnit(1) × quantity(100) = 100 piece (mảnh). onHand pool = 20 mảnh -> net =
    // 80 mảnh còn thiếu. qtyPerPiece = 3 -> cần cắt 80×3 = 240 miếng sắt lá. piecesPerBar = 12 ->
    // barsNeeded = ceil(240/12) = 20 (KHÔNG phải ceil(80/12)=7 nếu quên nhân qtyPerPiece).
    prisma.pieceMaterialYield.findMany.mockResolvedValue([
      {
        bomRevisionId: 5n,
        pieceId: chanNhom.id,
        materialId: thanhNhom.id,
        piecesPerBar: 12,
        qtyPerPiece: 3,
        material: thanhNhom,
      },
    ]);
    usablePieces.mockReturnValue(new Map([['40', 20]]));

    const result = await service.computeAndUpsertProposals('1');

    expect(result[0]).toMatchObject({
      requiredPieces: 100,
      onHandPieces: 20,
      piecesPerBar: 12,
      barsNeeded: 20,
      buyQty: 20,
    });
  });

  // Đính chính audit độc lập 09/09 (rà soát nốt nhánh fixbug-28-08): trước đây `locked[0]?.qty`
  // chỉ lấy 1 dòng BẤT KỲ - nếu vật tư có ≥2 dòng stock_quant (nhiều bucket stockLengthMm), các
  // dòng còn lại bị ÂM THẦM BỎ QUA, tính thiếu tồn thực có -> đề xuất mua nhiều hơn cần thiết.
  it('cộng dồn MỌI dòng stock_quant trả về (không chỉ lấy dòng đầu) khi vật tư có nhiều bucket', async () => {
    // required=100, barsNeeded=9 (như test dưới), actualStock=5+4=9 -> buyQty=0, khớp đúng.
    prisma.$queryRaw.mockResolvedValue([
      { qty: { toNumber: () => 5 } },
      { qty: { toNumber: () => 4 } },
    ]);
    prisma.purchaseProposalItem.findMany.mockResolvedValue([
      { status: PurchaseProposalStatus.PURCHASED },
    ]);
    prisma.purchaseProposal.findUniqueOrThrow.mockResolvedValue({
      id: 900n,
      status: PurchaseProposalStatus.PURCHASED,
      items: [{ id: 950n, materialId: 80n, buyQty: decimal(0) }],
    });

    const result = await service.computeAndUpsertProposals('1');

    expect(result[0]).toMatchObject({ actualStock: 9, buyQty: 0 });
  });

  it('tồn nguyên liệu đã đủ (buyQty=0) - item.status=PURCHASED ngay lúc tạo, rollup cấp proposal cũng PURCHASED', async () => {
    // required = 100, onHand pool = 0 -> net=100 -> barsNeeded = ceil(100/12) = 9.
    // actualStock (thanh nhôm) = 9 -> buyQty = 0.
    prisma.$queryRaw.mockResolvedValue(await qtyRow(9));
    // recomputeProposalStatus() đọc TƯƠI - mô phỏng đúng item vừa tạo với buyQty=0 -> PURCHASED.
    prisma.purchaseProposalItem.findMany.mockResolvedValue([
      { status: PurchaseProposalStatus.PURCHASED },
    ]);
    // findUniqueOrThrow() re-fetch SAU recomputeProposalStatus() - phải phản ánh đúng rollup mới.
    prisma.purchaseProposal.findUniqueOrThrow.mockResolvedValue({
      id: 900n,
      status: PurchaseProposalStatus.PURCHASED,
      items: [{ id: 950n, materialId: 80n, buyQty: decimal(0) }],
    });

    const result = await service.computeAndUpsertProposals('1');

    expect(result[0].buyQty).toBe(0);
    // 2026-08-25: item.status=PURCHASED được set NGAY lúc create() (không còn 1 lệnh update()
    // riêng gán thẳng status cấp cha như thiết kế cũ) - recomputeProposalStatus() mới là nơi ghi
    // rollup cấp proposal, cùng idiom ConsumableMaterialPurchaseService.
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
    expect(prisma.purchaseProposal.update).toHaveBeenCalledWith({
      where: { id: 900n },
      data: { status: PurchaseProposalStatus.PURCHASED },
    });
    expect(result[0].purchaseProposalStatus).toBe(PurchaseProposalStatus.PURCHASED);
  });

  it('đã có proposal NEW cho đúng (PI, material) - cập nhật lại item thay vì tạo mới', async () => {
    prisma.purchaseProposal.findFirst.mockResolvedValue({
      id: 900n,
      status: PurchaseProposalStatus.NEW,
      items: [{ id: 950n, materialId: 80n }],
    });
    usablePieces.mockReturnValue(new Map([['40', 20]]));

    const result = await service.computeAndUpsertProposals('1');

    expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
    expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
      where: { id: 950n },
      data: { buyQty: 7, actualStock: 0, appliedWastePct: 0, requiredQty: 7 },
    });
    expect(result[0].purchaseProposalId).toBe('900');
  });

  // 2026-08-26 (lỗ #6, audit-2026-08-26-3-repo-review): item đã PURCHASED (nhận đủ hàng cho SKU
  // duyệt trước) KHÔNG được ghi đè buyQty khi 1 SKU khác trong cùng PI được duyệt sau đó làm tăng
  // tổng nhu cầu - nếu không, thiếu hụt biến mất khỏi hàng đợi (rollup vẫn PURCHASED) mà
  // receiveItem() lại chặn cứng theo status=PURCHASING nên không có lối ghi nhận phần thiếu.
  it('item đã PURCHASED nhưng buyQty tính lại (7) cao hơn receivedQty (3) - tách dòng NEW cho phần thiếu, không đụng dòng cũ', async () => {
    prisma.purchaseProposal.findFirst.mockResolvedValue({
      id: 900n,
      status: PurchaseProposalStatus.QUOTING, // rollup còn mở vì có dòng khác chưa xong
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
    usablePieces.mockReturnValue(new Map([['40', 20]])); // buyQty tính lại = 7

    await service.computeAndUpsertProposals('1');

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
    usablePieces.mockReturnValue(new Map([['40', 20]]));
    ownMade = new Map([['5:40', 20]]);

    // Cần 9 (không kể phần tự làm) - đã xuất 3 = 6. Trừ cả 2 phần thì ra 4, thiếu.
    const result = await service.computeAndUpsertProposals('1');
    expect(result[0]).toMatchObject({ buyQty: 6 });
  });

  it('item đã PURCHASED và receivedQty (10) đã đủ/dư so với buyQty tính lại (7) - không tạo dòng mới, không đụng dòng cũ', async () => {
    prisma.purchaseProposal.findFirst.mockResolvedValue({
      id: 900n,
      status: PurchaseProposalStatus.PURCHASED,
      items: [
        {
          id: 950n,
          materialId: 80n,
          status: PurchaseProposalStatus.PURCHASED,
          receivedQty: decimal(10),
        },
      ],
    });
    // Rà soát 14/11 MH2: số mới đã trừ hàng đã nhận - ở đây 10 đã nhận đã xuất cho PI (đã tiêu 10).
    stockReservationsService.releaseOwnHoldsForRecompute.mockResolvedValue({
      ownConsumedQty: 10,
      sourceConsumedQty: 0,
      inTransitQty: 0,
    });
    usablePieces.mockReturnValue(new Map([['40', 20]])); // buyQty tính lại = 7

    await service.computeAndUpsertProposals('1');

    expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
    expect(prisma.purchaseProposalItem.create).not.toHaveBeenCalled();
  });

  // 2026-08-25: findFirst KHÔNG còn lọc theo sourceType/items.some(materialId) - đề xuất giờ
  // gộp CHUNG theo cả PI (bất kể vật tư nào, nguồn nào), để merge được với đề xuất do
  // CuttingProposalsService/ConsumableMaterialPurchaseService tạo cho cùng PI (xem khoá
  // "purchase-proposal-merge:<piId>" dùng chung ở cả 3 nơi). CŨNG KHÔNG còn lọc cứng
  // status=NEW nữa (sửa cùng lúc với chuyển state machine xuống cấp item) - rollup rời NEW
  // ngay khi có 1 dòng bất kỳ được acknowledge, sớm hơn hẳn trước đây; lọc cứng NEW sẽ khiến
  // nguồn này ngừng gộp được vào đề xuất đã có ai bắt đầu xử lý. Đổi sang "còn mở" (khác
  // PURCHASED). findFirst mock mặc định trả về giá trị mock bất kể where - test này xác nhận
  // đúng where đã truyền đi.
  it('findFirst gộp theo PI, còn mở (khác PURCHASED) - không lọc theo sourceType/materialId/NEW riêng', async () => {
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

  // 2026-09-23 - cùng vá race đã áp dụng ở ConsumableMaterialPurchaseService: buyQty tính qua
  // getAvailableQty() (trừ phần giữ chỗ của PI/luồng khác), không đọc thẳng actualStock nữa.
  it('buyQty tính theo tồn KHẢ DỤNG (getAvailableQty), không phải tồn vật lý thô', async () => {
    // barsNeeded=9 (onHand pool=0, required=100, piecesPerBar=12 -> ceil(100/12)=9).
    prisma.$queryRaw.mockResolvedValue(await qtyRow(20)); // tồn vật lý dư dả (20 >= 9)...
    stockReservationsService.getAvailableQty.mockResolvedValue(4); // ...nhưng PI khác đã giữ chỗ phần lớn

    const result = await service.computeAndUpsertProposals('1');

    // barsNeeded=9, available=4 -> consumeQty=4, buyQty=5 (KHÔNG phải 0 dù actualStock=20 thừa).
    expect(result[0]).toMatchObject({ barsNeeded: 9, actualStock: 20, buyQty: 5 });
    expect(stockReservationsService.getAvailableQty).toHaveBeenCalledWith(
      expect.anything(),
      thanhNhom.warehouse.id,
      thanhNhom.id,
      20,
    );
  });

  it('2026-10-08: cộng đệm Material.purchaseWastePercentage vào buyQty, ceil lên cây/tấm nguyên', async () => {
    prisma.pieceMaterialYield.findMany.mockResolvedValue([
      {
        bomRevisionId: 5n,
        pieceId: chanNhom.id,
        materialId: thanhNhom.id,
        piecesPerBar: 12,
        material: { ...thanhNhom, purchaseWastePercentage: decimal(5) },
      },
    ]);
    // barsNeeded=9 (như test "buyQty tính theo tồn KHẢ DỤNG" ở trên), actualStock=0 -> buyQty gốc=9.
    // Đệm 5% -> 9×1.05=9.45 -> ceil=10 (không mua lẻ cây).

    const result = await service.computeAndUpsertProposals('1');

    expect(result[0]).toMatchObject({ barsNeeded: 9, buyQty: 10 });
  });

  it('purchaseWastePercentage=null (chưa cấu hình) - buyQty không đổi (tương thích ngược)', async () => {
    prisma.pieceMaterialYield.findMany.mockResolvedValue([
      {
        bomRevisionId: 5n,
        pieceId: chanNhom.id,
        materialId: thanhNhom.id,
        piecesPerBar: 12,
        material: { ...thanhNhom, purchaseWastePercentage: null },
      },
    ]);

    const result = await service.computeAndUpsertProposals('1');

    expect(result[0]).toMatchObject({ barsNeeded: 9, buyQty: 9 });
  });

  it('2026-10-10: purchaseRoundUp=false ép GIỮ thập phân (vd Tấm sắt la - mua theo tấm lẻ)', async () => {
    prisma.pieceMaterialYield.findMany.mockResolvedValue([
      {
        bomRevisionId: 5n,
        pieceId: chanNhom.id,
        materialId: thanhNhom.id,
        piecesPerBar: 12,
        material: { ...thanhNhom, purchaseWastePercentage: decimal(5), purchaseRoundUp: false },
      },
    ]);
    // Cùng input test "ceil lên cây/tấm nguyên" ở trên (barsNeeded=9, đệm 5% -> 9.45) nhưng
    // purchaseRoundUp=false ép giữ thập phân - KHÔNG ceil lên 10.

    const result = await service.computeAndUpsertProposals('1');

    expect(result[0]).toMatchObject({ barsNeeded: 9 });
    expect(result[0].buyQty).toBeCloseTo(9.45);
  });

  it('purchaseRoundUp=true/null (mặc định) - vẫn ceil như cũ', async () => {
    prisma.pieceMaterialYield.findMany.mockResolvedValue([
      {
        bomRevisionId: 5n,
        pieceId: chanNhom.id,
        materialId: thanhNhom.id,
        piecesPerBar: 12,
        material: { ...thanhNhom, purchaseWastePercentage: decimal(5), purchaseRoundUp: null },
      },
    ]);

    const result = await service.computeAndUpsertProposals('1');

    expect(result[0]).toMatchObject({ barsNeeded: 9, buyQty: 10 });
  });

  it('buyQty gốc=0 (đủ tồn) - vẫn 0 sau khi đệm % (giữ đúng nhánh auto-PURCHASED)', async () => {
    prisma.pieceMaterialYield.findMany.mockResolvedValue([
      {
        bomRevisionId: 5n,
        pieceId: chanNhom.id,
        materialId: thanhNhom.id,
        piecesPerBar: 12,
        material: { ...thanhNhom, purchaseWastePercentage: decimal(5) },
      },
    ]);
    prisma.$queryRaw.mockResolvedValue(await qtyRow(20)); // actualStock=20 >= barsNeeded=9

    const result = await service.computeAndUpsertProposals('1');

    expect(result[0].buyQty).toBe(0);
  });

  it('giữ chỗ (reserveOrAdjust) ĐÚNG phần tồn đã dùng để che phủ demand, refType=PIECE_MATERIAL_YIELD_PURCHASE, refId=productionInvoiceId', async () => {
    prisma.$queryRaw.mockResolvedValue(await qtyRow(20));
    stockReservationsService.getAvailableQty.mockResolvedValue(4);

    await service.computeAndUpsertProposals('1');

    expect(stockReservationsService.reserveOrAdjust).toHaveBeenCalledWith(expect.anything(), {
      warehouseId: thanhNhom.warehouse.id,
      materialId: thanhNhom.id,
      qty: 4, // consumeQty = min(barsNeeded=9, available=4)
      refType: 'PIECE_MATERIAL_YIELD_PURCHASE',
      refId: '1', // piBigId
      productionInvoiceId: 1n,
    });
  });

  it('co giữ chỗ của CHÍNH PI (dòng của nguồn + dòng "của cả lệnh") về phần đã tiêu, đúng kho đang tính (rà soát 14/11 MH1)', async () => {
    await service.computeAndUpsertProposals('1');

    expect(stockReservationsService.releaseOwnHoldsForRecompute).toHaveBeenCalledWith(
      expect.anything(),
      {
        refType: 'PIECE_MATERIAL_YIELD_PURCHASE',
        refId: '1',
        productionInvoiceId: 1n,
        materialId: thanhNhom.id,
        warehouseId: thanhNhom.warehouse.id,
      },
    );
  });

  it('ném BadRequestException khi material chưa được cấu hình Kho', async () => {
    prisma.pieceMaterialYield.findMany.mockResolvedValue([
      {
        bomRevisionId: 5n,
        pieceId: chanNhom.id,
        materialId: thanhNhom.id,
        piecesPerBar: 12,
        material: { id: 80n, code: 'NHOM-01', warehouse: null },
      },
    ]);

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
      usablePieces.mockReturnValue(new Map([['40', 20]])); // cần mua tính lại = 7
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
      prisma.productionOrder.findMany.mockResolvedValue([
        { id: 10n, bomRevisionId: 5n, quantity: need },
      ]);
      prisma.pieceMaterialYield.findMany.mockResolvedValue([
        {
          bomRevisionId: 5n,
          pieceId: chanNhom.id,
          materialId: thanhNhom.id,
          piecesPerBar: 1,
          material: { ...thanhNhom, ...material },
        },
      ]);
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
      const shown = await service.previewDemand(1n, orders, new PreviewContext(items));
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
