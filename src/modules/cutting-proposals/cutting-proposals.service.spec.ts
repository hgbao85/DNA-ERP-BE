import { BadRequestException, ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import { PrismaServiceType } from '../../prisma/prisma.service';
import {
  CuttingProposalStatus,
  Prisma,
  PurchaseProposalStatus,
} from '../../generated/prisma/client';
import { AppConfig } from '../../config/configuration';
import { ExternalApiHttpError } from '../external/external-api.service';
import { SolverClientService } from './solver-client.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ImportOutdatedException } from './cut-import/cut-plan-source.util';
import { CuttingProposalsService } from './cutting-proposals.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { WorkshopWarehouseResolver } from '../stock/workshop-warehouse.util';
import { PURCHASE_TX_OPTIONS } from '../production-invoices/purchase-tx-options';

describe('CuttingProposalsService', () => {
  let service: CuttingProposalsService;
  let prisma: {
    cuttingProposal: {
      findUnique: jest.Mock;
      findUniqueOrThrow: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
    cuttingProposalLine: { create: jest.Mock; findMany: jest.Mock; update: jest.Mock };
    cuttingProposalItem: { findMany: jest.Mock; deleteMany: jest.Mock };
    cuttingPlanCoverage: { create: jest.Mock; update: jest.Mock; findUnique: jest.Mock };
    steelReturn: { findMany: jest.Mock };
    cuttingProposalPattern: { createManyAndReturn: jest.Mock; findMany: jest.Mock };
    cuttingProposalPatternSegment: { createMany: jest.Mock };
    purchaseProposal: {
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
    purchaseProposalItem: {
      findMany: jest.Mock;
      update: jest.Mock;
      create: jest.Mock;
      count: jest.Mock;
    };
    productionOrder: {
      findUniqueOrThrow: jest.Mock;
      findMany: jest.Mock;
      findUnique: jest.Mock;
      count: jest.Mock;
    };
    productionInvoice: { findUniqueOrThrow: jest.Mock; findUnique: jest.Mock };
    systemConfig: { findUniqueOrThrow: jest.Mock; findUnique: jest.Mock };
    pieceBom: { findMany: jest.Mock };
    bomPiece: { findMany: jest.Mock };
    material: { findMany: jest.Mock };
    productionInvoiceItem: {
      findMany: jest.Mock;
      count: jest.Mock;
      findFirst: jest.Mock;
      updateMany: jest.Mock;
      create: jest.Mock;
    };
    bomRevision: { findMany: jest.Mock };
    warehouse: { findUniqueOrThrow: jest.Mock; findMany: jest.Mock };
    // Xưởng + tồn kho Phôi (13/11/2026): luật số cỡ theo xưởng và chiều dài đang có tồn.
    workshop: { findUnique: jest.Mock; findMany: jest.Mock };
    stockQuant: { findMany: jest.Mock; findFirst: jest.Mock };
    // Tính cắt nháp câu 4 (07/12/2026): cổng tồn đoạn trước khi duyệt.
    segmentReservationLog: { findMany: jest.Mock };
    segmentSpec: { findMany: jest.Mock };
    stockReservation: { findMany: jest.Mock };
    warehouseTransferReservation: { findMany: jest.Mock };
    issueSlip: { findMany: jest.Mock };
    warehouseTransfer: { findMany: jest.Mock };
    $queryRaw: jest.Mock;
    $executeRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let solverClient: { propose: jest.Mock; isBusyWithMainSolve: jest.Mock };
  let configService: { get: jest.Mock };
  let stockReservationsService: {
    reserve: jest.Mock;
    getAvailableQty: jest.Mock;
    releaseByRef: jest.Mock;
  };
  // notifyProductionManagers() đi qua NotificationsService.emit() (2026-09-25) thay vì
  // prisma.notification.create trực tiếp - xem các test đọc `notificationsService.emit.mock.calls`.
  let notificationsService: {
    emit: jest.Mock;
    resolve: jest.Mock;
    resolveByDedupeKey: jest.Mock;
  };

  /** Mô phỏng `Prisma.Decimal` tối thiểu - đủ cho `.toNumber()` mà approve() gọi. */
  const qtyRow = (n: number) => [{ qty: { toNumber: () => n } }];
  /** Như trên, nhưng đủ CẢ cho `Number(x)` ép kiểu (dùng .valueOf) - cutLengthMm giờ Decimal(7,1)
   *  (2026-08-19) và code service dùng cả 2 cách gọi tuỳ chỗ. */
  const mockDecimal = (n: number) => ({
    toNumber: () => n,
    valueOf: () => n,
    toString: () => String(n),
  });

  // approve() dùng $queryRaw cho HAI việc khác nhau (xem cutting-proposals.service.ts):
  //   1. khoá dòng phương án rồi đọc lại status  -> trả [{ status }]
  //   2. khoá dòng stock_quant để tính tồn khả dụng -> trả [{ qty }]
  // Một `mockResolvedValue` duy nhất không phục vụ được cả hai (đã từng làm 9 test đỏ với
  // "trạng thái undefined"), nên mock phân nhánh theo chính câu SQL. Test điều khiển qua 2 biến
  // dưới đây thay vì override `$queryRaw` - override lại sẽ phá nhánh còn lại.
  let stockQty: number;
  /** null = dòng phương án đã biến mất giữa chừng (mô phỏng ca NotFound trong transaction). */
  let lockedProposalStatus: CuttingProposalStatus | null;
  /** L2 mức 2: phương án nào đang phủ SKU (cutting_plan_coverage). null = chưa ai phủ. */
  let coverageOwnerProposalId: bigint | null;

  /** LIST_INCLUDE (productionOrder.mfgProduct) - mọi mock đi qua toResponseDto() cần có. */
  const productionOrderRelation = () => ({
    productionOrder: {
      poNumber: 'PO-31-1',
      mfgProduct: { factoryCode: 'SKU-1', name: 'Ghế test' },
      productionInvoiceItem: { salesOrder: { orderCode: 'PO-31' } },
    },
  });

  const productionOrder = {
    id: 1n,
    poNumber: 'PO-31-1',
    bomRevisionId: 5n,
    quantity: 500,
    productionInvoiceItem: { salesOrder: { orderCode: 'PO-31' } },
  };
  const systemConfig = {
    solverStockLengths: [5850, 6000],
    solverTrimStartMm: 10,
    solverBladeWidthMm: mockDecimal(1.0),
    solverMaxWastePercentage: mockDecimal(1.0),
    solverMaxSurplus: 10,
    solverMinLengthMm: 5000,
    solverMaxLengthMm: 6000,
    solverLengthStepMm: 10,
    solverTimeLimitSeconds: 20,
    solverAllowCustomLength: true,
    // Máy cắt (2026-10-23): mặc định công ty = MC Laser; cặp lưỡi/tề + tham số bó của MC Tự động.
    solverMachine: 'laser',
    solverMctdBladeWidthMm: mockDecimal(2.5),
    solverMctdTrimStartMm: 10, // 13/11/2026: MC Tự động tề đầu 10 mm (trước 0)
    solverBundleFactors: [14, 16, 18, 20],
    solverMaxManualCuts: 5,
    solverMaxSizesPerPattern: 5,
    solverLaserMinTailMm: 100,
    // Luật gộp: khung 5 ngày tính cả 2 đầu = 2 mốc cách nhau tối đa 4 ngày (13/11/2026, trước 3), ≤
    // 5 SKU mỗi đợt.
    solverMergeWindowDays: 5,
    // Luật xưởng "tối đa N cỡ đoạn/cây" theo Workshop.code (13/11/2026).
    solverMaxSizesPerBarByWorkshop: { PHUOC_AN: 2 },
    // Máy bắt buộc theo xưởng + số cây/bó theo quy cách (13/11/2026): mặc định spec để trống, từng
    // test tự bật.
    solverMachineByWorkshop: {},
    solverBundleFactorsBySpec: {},
    solverMergeMaxSkus: 5,
  };
  const pieceBomRow = {
    pieceId: 10n,
    segmentSpecId: 100n,
    qtyPerPiece: 1,
    piece: { name: 'chân bàn' },
    segmentSpec: { materialId: 200n, cutLengthMm: mockDecimal(660) },
  };

  // Mọi lần ghi cuttingProposal (update + updateMany có điều kiện của saveSuccess/saveFailure).
  const proposalWrites = (): unknown[] => [
    ...(prisma.cuttingProposal.update.mock.calls as unknown[]),
    ...(prisma.cuttingProposal.updateMany.mock.calls as unknown[]),
  ];

  beforeEach(() => {
    stockQty = 0; // mặc định "hết tồn" - test nào cần tồn > 0 tự gán lại
    lockedProposalStatus = CuttingProposalStatus.DRAFT;
    coverageOwnerProposalId = null;
    prisma = {
      cuttingProposal: {
        findUnique: jest.fn(),
        // Cổng chặn auto-duyệt (autoApproveBlockReason) đọc lại chính phương án để biết nó neo
        // vào lệnh SX hay đợt gộp; mặc định "neo vào PO-1, chưa từng có phương án nào được duyệt"
        // = ca bình thường được phép tự duyệt. Test nào cần ca bị chặn tự override.
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ productionOrderId: 1n, productionInvoiceId: null }),
        // Mặc định "không có anh em nào" (findMany tìm phương án bị supersede, B4 Đợt 3b) - test
        // nào thật sự cần mô phỏng supersede tự override bằng mockResolvedValueOnce.
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(),
        update: jest.fn(),
        // saveSuccess()/saveFailure() ghi có điều kiện status=CALCULATING (16/11/2026) - mặc định
        // "vẫn đang CALCULATING" (count 1). Test nào cần ca đã bị thay thế tự override count 0.
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      // findMany mặc định [] - phục vụ 2 chỗ đọc: findConflictingStockLengthReason (L7, trả về sớm
      // ngay bước đầu) và computeNetRequirementByMaterial (L1, nhu cầu gộp = 0 nên `planned` rơi về
      // đúng buyQty của chính lượt duyệt này = hành vi cũ). Test nào cần mô phỏng xung đột chiều dài
      // hoặc nhu cầu gộp nhiều SKU tự override. `update` ghi buyBars của từng dòng lúc approve().
      cuttingProposalLine: {
        create: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
      },
      // Ảnh chụp đầu vào của lượt tính trước PI - attachToInvoice() đọc SKU của phương án để dọn lượt khác.
      cuttingProposalItem: { findMany: jest.fn().mockResolvedValue([]), deleteMany: jest.fn() },
      // L2 mức 2 (2026-08-27): bảng phủ - mặc định SKU CHƯA có chủ (câu FOR UPDATE trong
      // claimCuttingPlanCoverage trả rỗng, xem $queryRaw dưới) nên luôn đi nhánh create.
      cuttingPlanCoverage: { create: jest.fn(), update: jest.fn(), findUnique: jest.fn() },
      steelReturn: { findMany: jest.fn().mockResolvedValue([]) },
      // (30/11/2026) saveSuccess ghi kiểu cắt bằng createManyAndReturn (id 500, 501... theo thứ tự) + đoạn bằng createMany.
      cuttingProposalPattern: {
        createManyAndReturn: jest.fn(({ data }: { data: unknown[] }) =>
          Promise.resolve(data.map((_, i) => ({ id: 500n + BigInt(i) }))),
        ),
        findMany: jest.fn().mockResolvedValue([]),
      },
      cuttingProposalPatternSegment: { createMany: jest.fn() },
      // 2026-08-25 "gộp 1 PI = 1 form": findFirst tìm đề xuất còn mở của cùng PI để gộp thêm dòng
      // sắt vào - mặc định null (không tìm thấy) vì productionOrder fixture dưới đây KHÔNG có
      // productionInvoiceId trên productionInvoiceItem (targetProductionInvoiceId = undefined ->
      // findFirst thậm chí không được gọi tới) - giữ ĐÚNG hành vi cũ (luôn tạo mới) cho phần lớn
      // test hiện có; test nào cần mô phỏng có PI + đề xuất đã tồn tại tự override cả 2.
      purchaseProposal: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 900n }),
        update: jest.fn(),
        // notifyPurchaseProposalCreated() (best-effort, NGOÀI transaction) đọc lại proposal sau
        // khi approve() commit - null mặc định để hàm đó tự bỏ qua êm, test riêng cho notification
        // tự override.
        findUnique: jest.fn().mockResolvedValue(null),
      },
      // recomputeProposalStatus() (purchase-proposal-status.util.ts) đọc TƯƠI status của mọi item
      // sau khi approve() tạo/gộp xong - mặc định 1 dòng NEW.
      purchaseProposalItem: {
        findMany: jest.fn().mockResolvedValue([{ status: 'NEW' }]),
        update: jest.fn(),
        create: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
      },
      productionOrder: {
        findUniqueOrThrow: jest.fn().mockResolvedValue(productionOrder),
        // L2 mức 2: SKU thành viên của 1 PI gộp (claimCuttingPlanCoverage). Mặc định [] - phương án
        // neo PO không dùng tới, phương án neo PI trong test không cần phủ SKU nào cụ thể.
        findMany: jest.fn().mockResolvedValue([]),
        // Chỉ dùng để lấy poNumber cho thông báo lỗi khi phát hiện phủ chồng.
        findUnique: jest.fn().mockResolvedValue({ poNumber: 'PO-31-1' }),
        // Guard approve() của phương án tính trước PI: đếm lệnh SX đã có của PI.
        count: jest.fn().mockResolvedValue(0),
      },
      productionInvoice: {
        findUniqueOrThrow: jest.fn(),
        // L2 (2026-08-26): requestForInvoice() chặn PI thường ngay đầu hàm - mặc định trả PI GỘP
        // để mọi test hiện có giữ nguyên ý nghĩa; test nào cần ca bị chặn tự override isMerged.
        findUnique: jest.fn().mockResolvedValue({ code: 'PI-2026-020', isMerged: true }),
      },
      systemConfig: {
        findUniqueOrThrow: jest.fn().mockResolvedValue(systemConfig),
        findUnique: jest.fn().mockResolvedValue(systemConfig),
      },
      pieceBom: { findMany: jest.fn().mockResolvedValue([pieceBomRow]) },
      bomPiece: { findMany: jest.fn().mockResolvedValue([{ pieceId: 10n, qtyPerUnit: 4 }]) },
      // Mặc định không vật tư nào có ngưỡng riêng -> request body không có
      // max_waste_percentage_by_material (test riêng cho việc có ngưỡng riêng ở dưới).
      material: { findMany: jest.fn().mockResolvedValue([]) },
      // Mặc định "không có đơn nào đang chờ" -> getBatchSuggestions trả [] mà không đụng bảng
      // khác; các test gộp đợt cắt tự override.
      // CS1 19/11: cổng "Sếp đã duyệt cả lệnh" đếm dòng của lệnh - mặc định 2 dòng.
      productionInvoiceItem: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(2),
        // Xưởng của PI (WorkshopWarehouseResolver.workshopIdOfPi) - mặc định chưa có xưởng.
        findFirst: jest.fn().mockResolvedValue(null),
        // Tính cắt nháp đợt 4: tách dòng lúc tạo lệnh từ phương án làm ít hơn số bộ.
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn(),
      },
      bomRevision: { findMany: jest.fn().mockResolvedValue([]) },
      warehouse: {
        findUniqueOrThrow: jest.fn(({ where }: { where: { code: string } }) =>
          Promise.resolve(where.code === 'PRODUCTION' ? { id: 900n } : { id: 800n }),
        ),
        // Kho Phôi đang hoạt động của 2 xưởng (đọc chiều dài tồn) - mặc định không có kho nào =
        // không có chiều dài tồn.
        findMany: jest.fn().mockResolvedValue([]),
      },
      workshop: {
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      stockQuant: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      segmentReservationLog: { findMany: jest.fn().mockResolvedValue([]) },
      segmentSpec: { findMany: jest.fn().mockResolvedValue([]) },
      stockReservation: { findMany: jest.fn().mockResolvedValue([]) },
      warehouseTransferReservation: { findMany: jest.fn().mockResolvedValue([]) },
      // Phân nhánh theo câu SQL - xem ghi chú ở stockQty/lockedProposalStatus phía trên.
      issueSlip: { findMany: jest.fn().mockResolvedValue([]) },
      warehouseTransfer: { findMany: jest.fn().mockResolvedValue([]) },
      $queryRaw: jest.fn((strings: TemplateStringsArray) => {
        const sql = Array.isArray(strings) ? strings.join('') : String(strings);
        // Phải kiểm cutting_plan_coverage TRƯỚC cutting_proposals: chuỗi 'cutting_proposals' KHÔNG
        // nằm trong 'cutting_plan_coverage' nên thứ tự thực ra không đổi kết quả, nhưng đặt trước
        // cho rõ ý và an toàn nếu sau này đổi tên bảng.
        if (sql.includes('cutting_plan_coverage')) {
          // L2 mức 2: dòng phủ hiện có của SKU. null = chưa ai phủ -> claim đi nhánh create.
          return Promise.resolve(
            coverageOwnerProposalId === null
              ? []
              : [{ cuttingProposalId: coverageOwnerProposalId }],
          );
        }
        if (sql.includes('cutting_proposals')) {
          return Promise.resolve(lockedProposalStatus ? [{ status: lockedProposalStatus }] : []);
        }
        if (sql.includes('stock_reservations')) return Promise.resolve([]);
        return Promise.resolve(qtyRow(stockQty));
      }),
      // lockBusinessKey() (khoá gộp theo PI, 2026-08-25) dùng $executeRaw - no-op ở test.
      $executeRaw: jest.fn().mockResolvedValue(0),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
    };
    solverClient = { propose: jest.fn(), isBusyWithMainSolve: jest.fn().mockReturnValue(false) };
    configService = {
      get: jest.fn((key: string) => {
        const map: Record<string, unknown> = {
          'solver.timeoutSeconds': 300,
        };
        return map[key];
      }),
    };
    // Mặc định "không có gì đang giữ chỗ" -> available = onHand nguyên vẹn, giữ đúng hành vi cũ
    // cho MỌI test không nói riêng về giữ chỗ (đa số). Test cần mô phỏng có giữ chỗ tự override
    // bằng mockResolvedValueOnce.
    stockReservationsService = {
      reserve: jest.fn(),
      getAvailableQty: jest.fn((_tx: unknown, _wId: unknown, _mId: unknown, onHand: number) =>
        Promise.resolve(onHand),
      ),
      releaseByRef: jest.fn(),
    };
    notificationsService = {
      emit: jest.fn(),
      resolve: jest.fn().mockResolvedValue(undefined),
      resolveByDedupeKey: jest.fn().mockResolvedValue(undefined),
    };
    const realtimeStub = { publishEntityChanged: jest.fn(), publishNotificationCreated: jest.fn() };
    // SolverClientService giả: HiGHS là bộ giải duy nhất, test chỉ cần bắt (body, timeoutMs) gửi đi.
    service = new CuttingProposalsService(
      prisma as unknown as PrismaServiceType,
      solverClient as unknown as SolverClientService,
      configService as unknown as ConfigService<AppConfig, true>,
      stockReservationsService as unknown as StockReservationsService,
      notificationsService as unknown as NotificationsService,
      realtimeStub as unknown as RealtimeService,
    );
  });

  /** (30/11/2026) Trạng thái hàng đợi trong bộ nhớ của service (private). */
  const queueState = () =>
    service as unknown as {
      queuedSolveIds: Set<string>;
      runningSolves: Map<string, AbortController>;
    };

  describe('requestForOrder', () => {
    it('short-circuits and returns the existing proposal when the idempotency key already exists', async () => {
      const existing = {
        id: 1n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        totalBarsAll: 10,
        totalWasteMm: 100,
        wastePercentage: null,
        errorMessage: null,
        requestedAt: new Date(),
        completedAt: new Date(),
        approvedAt: null,
        ...productionOrderRelation(),
      };
      prisma.cuttingProposal.findUnique.mockResolvedValue(existing);

      const result = await service.requestForOrder(1n, { idempotencyKey: 'abc-123' });

      expect(result.id).toBe('1');
      expect(prisma.cuttingProposal.create).not.toHaveBeenCalled();
    });

    it('lệnh sản xuất đã Kết thúc: 409, không tính (26/12/2026)', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue({
        poNumber: 'PO-31-1',
        floorStage: 'FINISHED',
      });

      await expect(service.requestForOrder(1n)).rejects.toThrow(
        'PO-31-1: lệnh sản xuất đã Kết thúc',
      );
      expect(prisma.cuttingProposal.create).not.toHaveBeenCalled();
    });

    it('người bấm khi lượt trước của lệnh còn tính: 409 bảo đợi (26/12/2026)', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue({
        poNumber: 'PO-31-1',
        floorStage: 'PENDING',
      });
      prisma.cuttingProposal.findMany.mockResolvedValue([{ id: 9n, requestedAt: new Date() }]);

      await expect(service.requestForOrder(1n, { enforceQueueLimit: true })).rejects.toThrow(
        'PO-31-1: phương án cắt đang được tính lại',
      );
      expect(prisma.cuttingProposal.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { productionOrderId: 1n, status: CuttingProposalStatus.CALCULATING },
        }),
      );
      expect(prisma.cuttingProposal.create).not.toHaveBeenCalled();
    });

    it('C5 16/11: 2 lời gọi cùng khoá chạy đồng thời - lời gọi thua (P2002) trả phương án đã tạo, không chạy solver lần 2', async () => {
      const existing = {
        id: 9n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.CALCULATING,
        totalBarsAll: null,
        totalWasteMm: null,
        wastePercentage: null,
        errorMessage: null,
        requestedAt: new Date(),
        completedAt: null,
        approvedAt: null,
        ...productionOrderRelation(),
      };
      // Kiểm "đã có" lúc đầu chưa thấy (lời gọi kia chưa commit), lúc đọc lại sau P2002 thì thấy.
      prisma.cuttingProposal.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(existing);
      prisma.cuttingProposal.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'test',
          meta: { target: ['idempotencyKey'] },
        }),
      );

      const result = await service.requestForOrder(1n, { idempotencyKey: 'dup-1' });

      expect(result.id).toBe('9');
      expect(solverClient.propose).not.toHaveBeenCalled();
    });

    it('C5 16/11: P2002 không phải do idempotencyKey -> vẫn ném lỗi', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue(null);
      prisma.cuttingProposal.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'test',
          meta: { target: ['otherField'] },
        }),
      );
      await expect(service.requestForOrder(1n, { idempotencyKey: 'k' })).rejects.toThrow(
        'Unique constraint failed',
      );
    });

    it('creates a CALCULATING row and returns immediately without awaiting the solver call', async () => {
      prisma.cuttingProposal.create.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.CALCULATING,
        totalBarsAll: null,
        totalWasteMm: null,
        wastePercentage: null,
        errorMessage: null,
        requestedAt: new Date(),
        completedAt: null,
        approvedAt: null,
        ...productionOrderRelation(),
      });
      solverClient.propose.mockReturnValue(new Promise(() => {})); // never resolves

      const result = await service.requestForOrder(1n);

      expect(result.status).toBe(CuttingProposalStatus.CALCULATING);
      expect(prisma.cuttingProposal.create).toHaveBeenCalledWith({
        data: { productionOrderId: 1n, idempotencyKey: undefined, requestedById: undefined },
        include: {
          requestedBy: { select: { firstName: true, lastName: true, username: true } },
          productionOrder: {
            include: {
              mfgProduct: true,
              productionInvoiceItem: {
                select: { workshopId: true, salesOrder: { select: { orderCode: true } } },
              },
            },
          },
          // Nhánh phương án cấp nhóm - null với đề xuất neo vào 1 lệnh SX như ca này.
          productionInvoice: {
            include: {
              items: {
                orderBy: { id: 'asc' },
                include: {
                  mfgProduct: true,
                  salesOrder: { select: { orderCode: true } },
                  productionOrder: { select: { createdAt: true, floorStage: true } },
                },
              },
            },
          },
          // Ảnh chụp đầu vào của lượt tính trước PI (luồng "Solve trước").
          items: {
            include: {
              productionInvoiceItem: {
                include: { mfgProduct: true, salesOrder: { select: { orderCode: true } } },
              },
            },
          },
        },
      });
    });
  });

  describe('requestForInvoice', () => {
    // CS1 19/11: mặc định cả 2 dòng của lệnh gộp đã có lệnh sản xuất (Sếp đã duyệt).
    beforeEach(() => {
      prisma.productionOrder.count.mockResolvedValue(2);
    });

    it('CS1 19/11: lệnh gộp Sếp CHƯA duyệt hết (1/2 dòng có lệnh SX) -> 409, không tạo phương án', async () => {
      prisma.productionOrder.count.mockResolvedValue(1);
      await expect(service.requestForInvoice(5n)).rejects.toThrow('1/2 SKU đã có lệnh');
      expect(prisma.cuttingProposal.create).not.toHaveBeenCalled();
    });

    // Đối xứng với requestForOrder ở trên - thêm idempotencyKey 2026-08-19 để nút "Tính lại" cho
    // phiếu GỘP (route mới production-invoices/:id/cutting-proposals) chặn được double-click tạo
    // trùng, giống hệt lý do route production-orders/:id/cutting-proposals có sẵn từ trước.
    it('short-circuits and returns the existing proposal when the idempotency key already exists', async () => {
      const existing = {
        id: 1n,
        productionOrderId: null,
        productionInvoiceId: 5n,
        status: CuttingProposalStatus.DRAFT,
        totalBarsAll: 10,
        totalWasteMm: 100,
        wastePercentage: null,
        errorMessage: null,
        requestedAt: new Date(),
        completedAt: new Date(),
        approvedAt: null,
        productionOrder: null,
        productionInvoice: { code: 'PI-2026-020', items: [] },
      };
      prisma.cuttingProposal.findUnique.mockResolvedValue(existing);

      const result = await service.requestForInvoice(5n, { idempotencyKey: 'retry-abc' });

      expect(result.id).toBe('1');
      expect(prisma.cuttingProposal.create).not.toHaveBeenCalled();
    });

    it('creates a CALCULATING row anchored to productionInvoiceId and returns immediately without awaiting the solver call', async () => {
      prisma.cuttingProposal.create.mockResolvedValue({
        id: 2n,
        productionOrderId: null,
        productionInvoiceId: 5n,
        status: CuttingProposalStatus.CALCULATING,
        totalBarsAll: null,
        totalWasteMm: null,
        wastePercentage: null,
        errorMessage: null,
        requestedAt: new Date(),
        completedAt: null,
        approvedAt: null,
        productionOrder: null,
        productionInvoice: { code: 'PI-2026-020', items: [] },
      });
      solverClient.propose.mockReturnValue(new Promise(() => {})); // never resolves

      const result = await service.requestForInvoice(5n);

      expect(result.status).toBe(CuttingProposalStatus.CALCULATING);
      expect(prisma.cuttingProposal.create).toHaveBeenCalledWith({
        data: { productionInvoiceId: 5n, idempotencyKey: undefined, requestedById: undefined },
        include: expect.anything() as unknown,
      });
    });

    // L2 (2026-08-26): bất biến "mỗi SKU chỉ được phủ bởi ĐÚNG 1 phương án cắt". PI thường lập kế
    // hoạch theo TỪNG SKU (requestForOrder khi Sếp duyệt SKU đó) - cho đường cả-cụm này chạy trên
    // PI thường sẽ tạo phương án neo PI phủ CHỒNG lên các phương án neo PO đã có: cùng nhu cầu
    // được giữ chỗ tồn 2 lần + đẩy đề xuất mua trùng. Route thô
    // POST /production-invoices/:id/cutting-proposals gọi thẳng vào đây nên cổng phải nằm ở service.
    it('CHẶN khi PI KHÔNG phải đợt gộp - không tạo phương án nào (L2)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue({
        code: 'PI-2026-021',
        isMerged: false,
      });

      await expect(service.requestForInvoice(5n)).rejects.toThrow(ConflictException);
      expect(prisma.cuttingProposal.create).not.toHaveBeenCalled();
      expect(solverClient.propose).not.toHaveBeenCalled();
    });

    it('26/12/2026: lệnh không gộp mà phương án đang neo cả lệnh (tính trước, còn nháp / lỗi) -> tính lại ở cấp lệnh', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue({
        code: 'PI-2026-021',
        isMerged: false,
      });
      prisma.cuttingProposal.count.mockResolvedValue(1);
      prisma.cuttingProposal.create.mockResolvedValue({
        id: 3n,
        productionOrderId: null,
        productionInvoiceId: 5n,
        status: CuttingProposalStatus.CALCULATING,
        requestedAt: new Date(),
        items: [],
        productionInvoice: { code: 'PI-2026-021', items: [] },
      });
      solverClient.propose.mockReturnValue(new Promise(() => {}));

      const result = await service.requestForInvoice(5n);

      expect(result.status).toBe(CuttingProposalStatus.CALCULATING);
      expect(prisma.cuttingProposal.count).toHaveBeenCalledWith({
        where: {
          productionInvoiceId: 5n,
          status: {
            in: [
              CuttingProposalStatus.DRAFT,
              CuttingProposalStatus.FAILED,
              CuttingProposalStatus.CALCULATING,
            ],
          },
        },
      });
    });

    it('29/12/2026: lệnh không gộp đã có bảng được duyệt neo cả lệnh -> chỉ nhận khi nơi gọi tự duyệt thay', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue({
        code: 'PI-2026-021',
        isMerged: false,
      });
      prisma.cuttingProposal.count.mockImplementation(
        ({ where }: { where: { status: { in: string[] } } }) =>
          Promise.resolve(where.status.in.includes(CuttingProposalStatus.APPROVED) ? 1 : 0),
      );
      prisma.cuttingProposal.create.mockResolvedValue({
        id: 3n,
        productionOrderId: null,
        productionInvoiceId: 5n,
        status: CuttingProposalStatus.CALCULATING,
        requestedAt: new Date(),
        items: [],
        productionInvoice: { code: 'PI-2026-021', items: [] },
      });
      solverClient.propose.mockReturnValue(new Promise(() => {}));

      await expect(service.requestForInvoice(5n)).rejects.toThrow(ConflictException);
      expect(prisma.cuttingProposal.create).not.toHaveBeenCalled();
      await expect(
        service.requestForInvoice(5n, { replacesApproved: true }),
      ).resolves.toMatchObject({ status: CuttingProposalStatus.CALCULATING });
    });

    describe('26/12/2026: người bấm "Tính lại" khi lượt trước còn tính', () => {
      const click = (requestedMinutesAgo: number) => {
        prisma.cuttingProposal.findMany.mockResolvedValue([
          { id: 9n, requestedAt: new Date(Date.now() - requestedMinutesAgo * 60_000) },
        ]);
        prisma.cuttingProposal.create.mockResolvedValue({
          id: 3n,
          productionOrderId: null,
          productionInvoiceId: 5n,
          status: CuttingProposalStatus.CALCULATING,
          requestedAt: new Date(),
          items: [],
          productionInvoice: { code: 'PI-2026-020', items: [] },
        });
        solverClient.propose.mockReturnValue(new Promise(() => {}));
      };

      it('409 bảo đợi, không tạo lượt thứ hai; lượt tự động thì không chặn', async () => {
        click(0);

        await expect(service.requestForInvoice(5n, { enforceQueueLimit: true })).rejects.toThrow(
          'đang được tính lại',
        );
        expect(prisma.cuttingProposal.create).not.toHaveBeenCalled();
        await expect(service.requestForInvoice(5n)).resolves.toBeDefined();
      });

      it('lượt trước đã treo: vẫn tính lại được', async () => {
        click(24 * 60);

        await expect(
          service.requestForInvoice(5n, { enforceQueueLimit: true }),
        ).resolves.toBeDefined();
      });
    });

    it('CHẶN (404) khi PI không tồn tại - không tạo phương án nào (L2)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(null);

      await expect(service.requestForInvoice(999n)).rejects.toThrow(NotFoundException);
      expect(prisma.cuttingProposal.create).not.toHaveBeenCalled();
    });
  });

  describe('runSolverAndSave (private, invoked directly)', () => {
    // runSolverAndSave nhận callback dựng đầu vào (không nhận thẳng productionOrderId) từ khi có
    // thêm đường cắt chung cả nhóm - nối lại qua buildOrderJob để giữ nguyên ý nghĩa các test dưới.
    type PrivateParts = {
      runSolverAndSave: (
        p: bigint,
        buildJob: () => Promise<unknown>,
        requestedById?: string,
      ) => Promise<void>;
      buildOrderJob: (o: bigint) => Promise<unknown>;
    };
    const invoke = (proposalId: bigint, productionOrderId: bigint, requestedById?: string) => {
      const priv = service as unknown as PrivateParts;
      return priv.runSolverAndSave(
        proposalId,
        () => priv.buildOrderJob(productionOrderId),
        requestedById,
      );
    };

    it('builds the bom[] payload from pieceBom/bomPiece and saves the mapped result on success', async () => {
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 223,
          total_waste_mm: 11373,
          waste_percentage: 0.85,
          any_over_threshold: false,
        },
        purchase_plan: [
          {
            material: '200',
            feasible: true,
            best_stock_length: 6000,
            total_bars: 223,
            total_waste_mm: 11373,
            waste_percentage: 0.85,
            length_comparison: [{ length: 6000, bars: 223, waste_pct: 0.85 }],
            cutting_patterns: [
              {
                pattern_id: 1,
                bars: 223,
                waste_per_bar: 51,
                pieces_breakdown: [{ size: 660, count: 9 }],
              },
            ],
          },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });
      await invoke(2n, 1n);

      expect(prisma.pieceBom.findMany).toHaveBeenCalledWith({
        where: { bomRevisionId: 5n },
        include: { piece: true, segmentSpec: true },
      });
      expect(solverClient.propose).toHaveBeenCalledWith(
        expect.objectContaining({
          num_sets: 500,
          bom: [
            {
              part: 'chân bàn',
              qty_per_set: 4,
              material: '200',
              spec: '',
              cut_length: 660,
              qty_per_part: 1,
            },
          ],
          stock_lengths: '5850 6000',
          auto_scan: true, // Sếp mở lại 2026-08-26, xem test riêng dưới
          stop_on_first: true, // 2026-09-22, xem comment tại nơi gửi request
        }),
        300_000,
      );
      expect(solverClient.propose).toHaveBeenCalledTimes(1); // any_over_threshold=false -> no retry
      // Không vật tư nào có ngưỡng riêng -> KHÔNG gửi key này (giống hệt request trước khi có
      // tính năng ngưỡng-theo-vật-tư), không phải gửi object rỗng.
      const bodySent = (
        solverClient.propose.mock.calls[0] as unknown as [Record<string, unknown>]
      )[0];
      expect(bodySent).not.toHaveProperty('max_waste_percentage_by_material');
      // calls[0] = ghi requestParams SỚM trước khi gọi solver (2026-09-22, xem
      // runSolverAndSave) - kết quả cuối cùng giờ là calls[1], không phải calls[0] nữa.
      const updateCall = prisma.cuttingProposal.updateMany.mock.calls[0] as unknown as [
        { where: { id: bigint }; data: { status: CuttingProposalStatus } },
      ];
      expect(updateCall[0].where).toEqual({ id: 2n, status: CuttingProposalStatus.CALCULATING });
      expect(updateCall[0].data.status).toBe(CuttingProposalStatus.DRAFT);

      const lineCall = prisma.cuttingProposalLine.create.mock.calls[0] as unknown as [
        {
          data: {
            cuttingProposalId: bigint;
            materialId: bigint;
            lengthComparison: unknown;
          };
        },
      ];
      expect(lineCall[0].data.cuttingProposalId).toBe(2n);
      expect(lineCall[0].data.materialId).toBe(200n);
      // Bỏ mẫu nguyên 2026-09-23: phương án mới không ghi cột này nữa (DB để mặc định 0).
      expect(lineCall[0].data).not.toHaveProperty('mauNguyenMm');
      expect(lineCall[0].data.lengthComparison).toEqual([
        { length: 6000, bars: 223, waste_pct: 0.85 },
      ]);

      const patternCall = prisma.cuttingProposalPattern.createManyAndReturn.mock
        .calls[0] as unknown as [{ data: Record<string, unknown>[] }];
      expect(patternCall[0].data[0]).not.toHaveProperty('mauNguyenMm');
      expect(prisma.cuttingProposalPatternSegment.createMany).toHaveBeenCalledWith({
        data: [{ patternId: 500n, segmentSpecId: 100n, countPerBar: 9 }],
      });
      // Test này không mock cuttingProposal.findUnique riêng cho approve() -> auto-duyệt rơi vào
      // nhánh "auto-duyệt lỗi" (approve() tự throw NotFoundException nội bộ) - KHÔNG phải trọng
      // tâm của test này (chỉ quan tâm bom[]/pattern đã lưu đúng). 2026-09-26 (người dùng chốt):
      // nhánh này không còn báo QLSX - test riêng "auto-duyệt lỗi không được đè..." ở dưới đã kiểm
      // kỹ hành vi này, ở đây chỉ cần xác nhận không có emit thừa.
      expect(notificationsService.emit).not.toHaveBeenCalled();
    });

    /** Đọc `data` của lần cuttingProposalLine.create thứ `index` - dùng chung cho nhóm test
     *  pieceSummary bên dưới. */
    const lineData = (index = 0) =>
      (
        prisma.cuttingProposalLine.create.mock.calls[index] as unknown as [
          { data: { pieceSummary?: unknown } },
        ]
      )[0].data;

    it('lưu pieceSummary: ghép pieces[] của solver với tên mảnh, sort cỡ đoạn giảm dần', async () => {
      // 2 mảnh khác nhau cùng dùng cỡ 660 (tên phải gộp lại), thêm 1 cỡ 930 để kiểm thứ tự sort.
      prisma.pieceBom.findMany.mockResolvedValue([
        pieceBomRow,
        { ...pieceBomRow, pieceId: 11n, piece: { name: 'chân ghế' } },
        {
          ...pieceBomRow,
          pieceId: 12n,
          segmentSpecId: 101n,
          piece: { name: 'đoạn dài' },
          segmentSpec: { materialId: 200n, cutLengthMm: mockDecimal(930) },
        },
      ]);
      prisma.bomPiece.findMany.mockResolvedValue([
        { pieceId: 10n, qtyPerUnit: 4 },
        { pieceId: 11n, qtyPerUnit: 4 },
        { pieceId: 12n, qtyPerUnit: 2 },
      ]);
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 223,
          total_waste_mm: 11373,
          waste_percentage: 0.85,
          any_over_threshold: false,
        },
        purchase_plan: [
          {
            material: '200',
            feasible: true,
            total_bars: 223,
            // Cố tình gửi cỡ NHỎ trước để chứng minh service tự sort giảm dần (bản in phải cùng
            // chiều với bảng cắt chi tiết ở FE - cỡ dài trước).
            pieces: [
              { size: 660, demand: 2000, produced: 2007, surplus: 7 },
              { size: 930, demand: 1000, produced: 1000, surplus: 0 },
            ],
            cutting_patterns: [],
          },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });

      await invoke(2n, 1n);

      expect(lineData().pieceSummary).toEqual([
        { size: 930, demand: 1000, produced: 1000, names: ['đoạn dài'] },
        { size: 660, demand: 2000, produced: 2007, names: ['chân bàn', 'chân ghế'] },
      ]);
    });

    it('pieceSummary = undefined khi solver không trả pieces (dòng infeasible) - để Prisma bỏ qua cột', async () => {
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 0,
          total_waste_mm: 0,
          waste_percentage: 0,
          any_over_threshold: false,
        },
        purchase_plan: [{ material: '200', feasible: false, reason: 'Không xếp nổi' }],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });

      await invoke(2n, 1n);

      expect(lineData().pieceSummary).toBeUndefined();
    });

    it('lưu lengthSource nguyên văn từ solver ("fixed" hoặc "scan") - null khi infeasible hoặc solver không gửi', async () => {
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 295,
          total_waste_mm: 0,
          waste_percentage: 0,
          any_over_threshold: false,
        },
        purchase_plan: [
          {
            material: '200',
            feasible: true,
            total_bars: 223,
            length_source: 'fixed',
            cutting_patterns: [],
          },
          {
            material: '201',
            feasible: true,
            total_bars: 72,
            length_source: 'scan',
            cutting_patterns: [],
          },
          { material: '202', feasible: false, reason: 'Không xếp nổi' },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });

      await invoke(2n, 1n);

      expect((lineData(0) as { lengthSource?: unknown }).lengthSource).toBe('fixed');
      expect((lineData(1) as { lengthSource?: unknown }).lengthSource).toBe('scan');
      expect((lineData(2) as { lengthSource?: unknown }).lengthSource).toBeNull();
    });

    it('phương án bị thay thế (SUPERSEDED) trong lúc chờ bộ giải -> KHÔNG hồi sinh DRAFT, không lưu dòng, không tự duyệt (16/11/2026)', async () => {
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 8,
          total_waste_mm: 100,
          waste_percentage: 1,
          any_over_threshold: false,
        },
        purchase_plan: [{ material: '200', feasible: true, total_bars: 8, cutting_patterns: [] }],
      });
      // updateMany có điều kiện status=CALCULATING không khớp dòng nào = đã bị thay thế.
      prisma.cuttingProposal.updateMany.mockResolvedValue({ count: 0 });

      await invoke(2n, 1n, 'user-boss');

      expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 2n, status: CuttingProposalStatus.CALCULATING },
          data: expect.objectContaining({ status: CuttingProposalStatus.DRAFT }) as unknown,
        }),
      );
      expect(prisma.cuttingProposalLine.create).not.toHaveBeenCalled();
      expect(prisma.cuttingProposal.update).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: CuttingProposalStatus.APPROVED }) as unknown,
        }),
      );
      expect(notificationsService.emit).not.toHaveBeenCalled();
    });

    it('solver lỗi khi phương án đã bị thay thế -> KHÔNG đè FAILED (16/11/2026)', async () => {
      solverClient.propose.mockRejectedValue(new Error('solver sập'));
      prisma.cuttingProposal.updateMany.mockResolvedValue({ count: 0 });

      await invoke(2n, 1n);

      expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 2n, status: CuttingProposalStatus.CALCULATING },
          data: expect.objectContaining({ status: CuttingProposalStatus.FAILED }) as unknown,
        }),
      );
      expect(prisma.cuttingProposal.update).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: CuttingProposalStatus.FAILED }) as unknown,
        }),
      );
    });

    it('tự động duyệt ngay sau khi tính thành công - không cần gọi approve() riêng (Sếp chốt 2026-08-15)', async () => {
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 8,
          total_waste_mm: 100,
          waste_percentage: 1,
          any_over_threshold: false,
        },
        purchase_plan: [{ material: '200', feasible: true, total_bars: 8, cutting_patterns: [] }],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });
      // approve() bên trong runSolverAndSave tự đọc lại bản ghi vừa lưu - mock đúng shape lines
      // khớp với response solver ở trên (feasible/totalBars).
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [{ materialId: 200n, feasible: true, totalBars: 8 }],
      });
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        ...productionOrderRelation(),
      });
      // $queryRaw mặc định (beforeEach) trả tồn = 0 -> buyQty = 8 nguyên vẹn.
      // material.findMany dùng chung mock cho 2 việc theo ĐÚNG thứ tự gọi: (1) tra ngưỡng hao hụt
      // riêng trong runSolverAndSave (rỗng - không vật tư nào có ngưỡng riêng), (2) tra Kho của
      // từng vật tư trong approve() (mới thêm 2026-08-15, xem cutting-proposals.service.ts).
      prisma.material.findMany.mockResolvedValueOnce([
        { id: 200n, code: 'SAT-200', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
      ]);

      await invoke(2n, 1n, 'user-boss');

      // update() bị gọi 2 lần: saveSuccess() ghi DRAFT trước, approve() ghi APPROVED sau - không
      // có ai bấm nút nào ở giữa.
      expect(prisma.cuttingProposal.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 2n },
          data: expect.objectContaining({
            status: CuttingProposalStatus.APPROVED,
            approvedById: 'user-boss',
          }) as unknown,
        }),
      );
      expect(prisma.purchaseProposal.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          cuttingProposalId: 2n,
          warehouseCode: 'phoi-son-han',
          items: {
            create: [
              expect.objectContaining({
                materialId: 200n,
                buyQty: 8,
                actualStock: 0,
                status: 'NEW',
              }) as unknown,
            ],
          },
        }) as unknown,
      });
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'CUTTING_PROPOSAL_AUTO_APPROVED',
        expect.anything(),
      );
    });

    it('auto-duyệt lỗi không được đè kết quả DRAFT vừa lưu thành FAILED - chỉ log, KHÔNG báo QLSX (2026-09-26)', async () => {
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 8,
          total_waste_mm: 100,
          waste_percentage: 1,
          any_over_threshold: false,
        },
        purchase_plan: [{ material: '200', feasible: true, total_bars: 8, cutting_patterns: [] }],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });
      // findUnique không mock riêng -> mặc định trả undefined -> approve() bên trong tự throw
      // NotFoundException, mô phỏng ca hiếm auto-duyệt lỗi.

      await invoke(2n, 1n);

      const updateCalls = proposalWrites() as unknown as [
        { data: { status?: CuttingProposalStatus } },
      ][];
      const draftCall = updateCalls.find((c) => c[0].data.status === CuttingProposalStatus.DRAFT);
      expect(draftCall).toBeDefined();
      expect(prisma.cuttingProposal.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: CuttingProposalStatus.FAILED }) as unknown,
        }),
      );
      // 2026-09-26 (người dùng chốt): auto-duyệt lỗi không còn báo QLSX - chỉ còn nằm trong log
      // server (logger.error ở call site) vì màn QLSX chưa có gì để làm với thông báo này.
      expect(notificationsService.emit).not.toHaveBeenCalled();
    });

    it('auto-duyệt lỗi thì báo Admin PRESOLVED_CUTTING_APPROVE_FAILED của đúng lệnh (26/12/2026)', async () => {
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 8,
          total_waste_mm: 100,
          waste_percentage: 1,
          any_over_threshold: false,
        },
        purchase_plan: [{ material: '200', feasible: true, total_bars: 8, cutting_patterns: [] }],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });
      jest.spyOn(service, 'approve').mockRejectedValue(new Error('hết giờ chờ'));
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        status: CuttingProposalStatus.DRAFT,
        productionOrderId: null,
        productionInvoiceId: 50n,
      });
      prisma.cuttingProposal.findUniqueOrThrow.mockResolvedValue({
        productionOrderId: null,
        productionInvoiceId: 50n,
      });
      prisma.cuttingProposal.count.mockResolvedValue(0);
      prisma.productionInvoice.findUnique.mockResolvedValue({ code: 'PI-2026-009' });

      await invoke(2n, 1n);

      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PRESOLVED_CUTTING_APPROVE_FAILED',
        expect.objectContaining({
          entityId: '50',
          dedupeKey: 'PRESOLVED_CUTTING_APPROVE_FAILED:50',
          params: expect.objectContaining({ piCode: 'PI-2026-009' }) as unknown,
        }),
      );
    });

    it('KHÔNG tự duyệt khi còn vật tư feasible=false - không trừ kho, không tạo đề xuất mua, KHÔNG báo QLSX (2026-09-26)', async () => {
      // approve() lọc buyableLines theo `feasible && totalBars>0`, nên dòng infeasible bị loại
      // khỏi đề xuất mua KHÔNG một lời cảnh báo. Ca hỗn hợp (1 vật tư ra, 1 vật tư không) là ca
      // nguy hiểm nhất: đề xuất mua trông vẫn bình thường, tới lúc Phôi ra xưởng mới lòi ra thiếu.
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 8,
          total_waste_mm: 100,
          waste_percentage: 1,
          any_over_threshold: false,
        },
        purchase_plan: [
          { material: '200', feasible: true, total_bars: 8, cutting_patterns: [] },
          { material: '201', feasible: false, cutting_patterns: [] },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });
      // Chỉ 2 lần gọi: (1) tra ngưỡng hao hụt riêng trước khi gọi solver; (2) đổi id vật tư -> mã
      // cho thông báo QLSX.
      prisma.material.findMany.mockResolvedValueOnce([{ code: 'SAT-201' }]);

      await invoke(2n, 1n, 'user-boss');

      // Kết quả tính vẫn được lưu DRAFT bình thường - chặn duyệt KHÁC với đánh hỏng lần tính.
      const updateCalls = proposalWrites() as unknown as [
        { data: { status?: CuttingProposalStatus } },
      ][];
      expect(
        updateCalls.find((c) => c[0].data.status === CuttingProposalStatus.DRAFT),
      ).toBeDefined();
      expect(
        updateCalls.find((c) => c[0].data.status === CuttingProposalStatus.APPROVED),
      ).toBeUndefined();
      expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
      expect(stockReservationsService.reserve).not.toHaveBeenCalled();

      // 2026-09-26 (người dùng chốt): bị chặn tự duyệt không còn báo QLSX (trước đây là
      // CUTTING_PROPOSAL_NEEDS_MANUAL_APPROVAL) - chỉ còn logger.warn ở call site.
      expect(notificationsService.emit).not.toHaveBeenCalled();
    });

    it('KHÔNG tự duyệt khi vật tư feasible=true nhưng over_threshold=true - không trừ kho, không mua, KHÔNG báo QLSX (2026-09-26)', async () => {
      // Phát hiện khi review sau khi bỏ auto_scan (2026-08-18): over_threshold trước đây bị bỏ
      // qua hoàn toàn ở cổng chặn - hệ thống ĐÃ VÀ ĐANG tự duyệt/trừ kho/tạo đề xuất mua cho các
      // phương án vượt ngưỡng hao hụt, không một lời cảnh báo. Đây là test khẳng định lỗ đã vá.
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 8,
          total_waste_mm: 400,
          waste_percentage: 2.4,
          any_over_threshold: true,
        },
        purchase_plan: [
          {
            material: '200',
            feasible: true,
            over_threshold: true,
            total_bars: 8,
            cutting_patterns: [],
          },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });
      // 2 lần gọi material.findMany, ĐÚNG thứ tự: (1) tra ngưỡng riêng trước khi gọi solver -
      // rỗng, không vật tư nào có ngưỡng riêng; (2) đổi id -> mã trong autoApproveBlockReason().
      prisma.material.findMany.mockResolvedValueOnce([{ code: 'SAT-200' }]);

      await invoke(2n, 1n, 'user-boss');

      const updateCalls = proposalWrites() as unknown as [
        { data: { status?: CuttingProposalStatus } },
      ][];
      expect(
        updateCalls.find((c) => c[0].data.status === CuttingProposalStatus.DRAFT),
      ).toBeDefined();
      expect(
        updateCalls.find((c) => c[0].data.status === CuttingProposalStatus.APPROVED),
      ).toBeUndefined();
      expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
      expect(stockReservationsService.reserve).not.toHaveBeenCalled();

      // 2026-09-26 (người dùng chốt): xem test "feasible=false" ở trên cho lý do.
      expect(notificationsService.emit).not.toHaveBeenCalled();
    });

    it('vẫn tự duyệt bình thường khi over_threshold=false trên mọi dòng feasible', async () => {
      // Không được quá tay chặn cả ca hợp lệ - đối trọng với 2 test chặn ở trên, tránh regression
      // kiểu "chặn nhầm mọi thứ". Mirror đúng mock của test "tự động duyệt ngay sau khi tính
      // thành công" ở trên, chỉ thêm over_threshold: false tường minh.
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 8,
          total_waste_mm: 50,
          waste_percentage: 0.3,
          any_over_threshold: false,
        },
        purchase_plan: [
          {
            material: '200',
            feasible: true,
            over_threshold: false,
            total_bars: 8,
            cutting_patterns: [],
          },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [{ materialId: 200n, feasible: true, totalBars: 8 }],
      });
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        ...productionOrderRelation(),
      });
      prisma.material.findMany.mockResolvedValueOnce([
        { id: 200n, code: 'SAT-200', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
      ]);

      await invoke(2n, 1n, 'user-boss');

      const updateCalls = prisma.cuttingProposal.update.mock.calls as unknown as [
        { data: { status?: CuttingProposalStatus } },
      ][];
      expect(
        updateCalls.find((c) => c[0].data.status === CuttingProposalStatus.APPROVED),
      ).toBeDefined();
      expect(prisma.purchaseProposal.create).toHaveBeenCalled();
    });

    it('KHÔNG tự duyệt lần 2 cho cùng một nhu cầu đã có phương án APPROVED (chặn "Tính lại" trừ kho + mua trùng)', async () => {
      // Nút "Tính lại" gửi Idempotency-Key mới mỗi lần bấm -> luôn sinh CuttingProposal MỚI. Tự
      // duyệt tiếp sẽ trừ tồn lần 2 (idempotencyKey bút toán khoá theo id phương án) và tạo
      // PurchaseProposal trùng, trong khi phương án cũ chỉ bị đánh SUPERSEDED - trạng thái đó
      // KHÔNG huỷ đề xuất mua cũ và KHÔNG hoàn tồn.
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 8,
          total_waste_mm: 100,
          waste_percentage: 1,
          any_over_threshold: false,
        },
        purchase_plan: [{ material: '200', feasible: true, total_bars: 8, cutting_patterns: [] }],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });
      // Cùng lệnh SX đã có 1 phương án APPROVED từ lần tính trước.
      prisma.cuttingProposal.count.mockResolvedValue(1);

      await invoke(3n, 1n, 'user-khsx');

      expect(prisma.cuttingProposal.count).toHaveBeenCalledWith({
        where: {
          productionOrderId: 1n,
          id: { not: 3n },
          status: CuttingProposalStatus.APPROVED,
        },
      });
      expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
      expect(stockReservationsService.reserve).not.toHaveBeenCalled();
      // 2026-09-26 (người dùng chốt): xem test "feasible=false" ở trên cho lý do.
      expect(notificationsService.emit).not.toHaveBeenCalled();
    });

    it('KHÔNG gửi max_waste_percentage_by_material dù vật tư còn giá trị cũ trong DB - Sắt chỉ có 1 ngưỡng chung do KHSX quyết (2026-09-30)', async () => {
      prisma.pieceBom.findMany.mockResolvedValue([
        pieceBomRow, // materialId 200n
        {
          pieceId: 11n,
          segmentSpecId: 101n,
          qtyPerPiece: 2,
          piece: { name: 'mảnh tựa' },
          segmentSpec: { materialId: 300n, cutLengthMm: mockDecimal(840) },
        },
      ]);
      prisma.bomPiece.findMany.mockResolvedValue([
        { pieceId: 10n, qtyPerUnit: 4 },
        { pieceId: 11n, qtyPerUnit: 1 },
      ]);
      // Dữ liệu cũ Admin từng nhập ngưỡng riêng - không được lọt xuống solver.
      prisma.material.findMany.mockResolvedValue([
        { id: 200n, maxCuttingWastePercentage: { toNumber: () => 2 } },
        { id: 300n, maxCuttingWastePercentage: { toNumber: () => 8 } },
      ]);
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 10,
          total_waste_mm: 100,
          waste_percentage: 1,
          any_over_threshold: false,
        },
        purchase_plan: [
          { material: '200', feasible: true, cutting_patterns: [] },
          { material: '300', feasible: true, cutting_patterns: [] },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });

      await invoke(2n, 1n);

      const bodySent = (
        solverClient.propose.mock.calls[0] as unknown as [Record<string, unknown>]
      )[0];
      expect(bodySent).not.toHaveProperty('max_waste_percentage_by_material');
      // Chỉ còn ngưỡng chung của công ty (SystemConfig, KHSX tự đổi được).
      expect(bodySent.max_waste_percentage).toBe(1);
      expect(prisma.material.findMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ select: { id: true, maxCuttingWastePercentage: true } }),
      );
    });

    // ── stock_lengths_by_material: chiều dài cây theo từng quy cách (2026-09-16) ──────

    it('gửi stock_lengths_by_material khi KHSX chọn chiều dài riêng cho quy cách', async () => {
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce({
        ...productionOrder,
        productionInvoiceItem: {
          salesOrder: { orderCode: 'PO-48' },
          productionInvoice: {
            solverMaxWastePctOverride: null,
            solverAllowCustomLength: null,
            solverStockLengthsByMaterial: { '200': 5850 },
          },
        },
      });
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 8,
          total_waste_mm: 50,
          waste_percentage: 0.3,
          any_over_threshold: false,
        },
        purchase_plan: [
          {
            material: '200',
            feasible: true,
            over_threshold: false,
            total_bars: 8,
            cutting_patterns: [],
          },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });

      await invoke(2n, 1n);

      const body = (solverClient.propose.mock.calls[0] as unknown as [Record<string, unknown>])[0];
      expect(body.stock_lengths_by_material).toEqual({ '200': 5850 });
      // stock_lengths CHUNG vẫn phải gửi nguyên: loại sắt nào không có khoá riêng vẫn rơi về nó
      // (solver resolve theo từng group, xem resolved_stock_lengths_by_group trong input_echo).
      expect(body.stock_lengths).toBe('5850 6000');
    });

    it('KHÔNG chọn chiều dài riêng thì KHÔNG gửi key - request y hệt trước khi có tính năng', async () => {
      // Backward-compat: gửi object rỗng cũng là thay đổi hợp đồng, phải VẮNG hẳn key.
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 8,
          total_waste_mm: 50,
          waste_percentage: 0.3,
          any_over_threshold: false,
        },
        purchase_plan: [
          {
            material: '200',
            feasible: true,
            over_threshold: false,
            total_bars: 8,
            cutting_patterns: [],
          },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });

      await invoke(2n, 1n);

      const body = (solverClient.propose.mock.calls[0] as unknown as [Record<string, unknown>])[0];
      expect(body).not.toHaveProperty('stock_lengths_by_material');
    });

    // ── auto_scan (bỏ 2026-08-18, MỞ LẠI 2026-08-26) ──────────────────────────────
    // 2026-08-18: bỏ hẳn vì cỡ vét cạn không mua được (NCC chỉ bán 6000mm) và chiều dài đó không
    // chảy tới Mua hàng. 2026-08-26 Sếp chốt mở lại: solver TỰ quyết fixed-hay-scan TRONG 1 lần
    // gọi (không phải retry lần 2 như cơ chế cũ trước 08-18) - chuẩn nào đạt ngưỡng thì dùng
    // luôn, không đạt mới vét cạn. Chiều dài scan giờ chảy tới Mua hàng qua
    // PurchaseProposalItem.stockLengthMm (xem test riêng ở describe('approve')). Vẫn CHỈ 1 lần
    // gọi solver - test này giữ tên cũ về phần "1 lần gọi", chỉ đổi kỳ vọng auto_scan.
    it('mặc định (solverAllowCustomLength=true) gửi auto_scan=true và chỉ gọi solver ĐÚNG 1 LẦN, kể cả khi vượt ngưỡng', async () => {
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 227,
          total_waste_mm: 20000,
          waste_percentage: 9.61,
          any_over_threshold: true,
        },
        purchase_plan: [
          { material: '200', feasible: true, over_threshold: true, cutting_patterns: [] },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });

      await invoke(2n, 1n);

      expect(solverClient.propose).toHaveBeenCalledTimes(1);
      const [body] = solverClient.propose.mock.calls[0] as unknown as [Record<string, unknown>];
      expect(body.auto_scan).toBe(true);
      // Không còn ngưỡng riêng theo vật tư (2026-09-30).
      expect(body).not.toHaveProperty('max_waste_percentage_by_material');
      // Lưu ĐÚNG kết quả lần gọi duy nhất, không có khái niệm "kết quả lần 2". calls[0] = ghi
      // requestParams SỚM trước khi gọi solver (2026-09-22) - kết quả cuối là calls[1].
      const updateCall = prisma.cuttingProposal.updateMany.mock.calls[0] as unknown as [
        { data: { wastePercentage: number } },
      ];
      expect(updateCall[0].data.wastePercentage).toBe(9.61);
    });

    // ── Thông số cắt theo TỪNG đợt (2026-09-14): KHSX đề nghị, Sếp duyệt cùng lệnh sản xuất ─────
    // 2 trục ĐỘC LẬP, thay cho enum 3 mức cũ (một thang leo tuyến tính, không diễn đạt nổi tổ hợp
    // "chỉ cây chuẩn + chịu hao vượt ngưỡng" của đơn gấp).
    it('solverAllowCustomLength=false gửi auto_scan=false - không tự dò mở rộng chiều dài', async () => {
      prisma.systemConfig.findUniqueOrThrow.mockResolvedValue({
        ...systemConfig,
        solverAllowCustomLength: false,
      });
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 8,
          total_waste_mm: 50,
          waste_percentage: 0.3,
          any_over_threshold: false,
        },
        purchase_plan: [
          {
            material: '200',
            feasible: true,
            over_threshold: false,
            total_bars: 8,
            cutting_patterns: [],
          },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });

      await invoke(2n, 1n);

      const [body] = solverClient.propose.mock.calls[0] as unknown as [Record<string, unknown>];
      expect(body.auto_scan).toBe(false);
    });

    it('PI cấm đặt cây ngoài chuẩn riêng cho đợt này - ưu tiên hơn mặc định SystemConfig (đang cho phép)', async () => {
      // systemConfig mặc định cho phép (auto_scan=true) - PI này phải VẪN gửi auto_scan=false vì
      // KHSX đề nghị riêng, chứng minh job.allowCustomLength được ưu tiên đọc trước chứ không phải
      // lúc nào cũng rơi thẳng về SystemConfig.
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce({
        ...productionOrder,
        productionInvoiceItem: {
          salesOrder: { orderCode: 'PO-31' },
          productionInvoice: {
            solverMaxWastePctOverride: null,
            solverAllowCustomLength: false,
          },
        },
      });
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 8,
          total_waste_mm: 50,
          waste_percentage: 0.3,
          any_over_threshold: false,
        },
        purchase_plan: [
          {
            material: '200',
            feasible: true,
            over_threshold: false,
            total_bars: 8,
            cutting_patterns: [],
          },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });

      await invoke(2n, 1n);

      const [body] = solverClient.propose.mock.calls[0] as unknown as [Record<string, unknown>];
      expect(body.auto_scan).toBe(false);
    });

    it('ngưỡng đặc cách của đợt NÂNG ngưỡng chung - và KHÔNG hạ ngưỡng chung xuống khi xin thấp hơn', async () => {
      // Đây là cơ chế làm nên ca "khách gấp": nâng ngưỡng lên 5% thì cây chuẩn 6000mm ở 3.2% ĐẠT
      // ngưỡng, solver chốt luôn cây chuẩn thay vì đi dò cây lạ (phải chờ NCC cán).
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce({
        ...productionOrder,
        productionInvoiceItem: {
          salesOrder: { orderCode: 'PO-31' },
          productionInvoice: {
            solverMaxWastePctOverride: { toNumber: () => 5 },
            solverAllowCustomLength: null,
          },
        },
      });
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 8,
          total_waste_mm: 400,
          waste_percentage: 3.2,
          any_over_threshold: false,
        },
        purchase_plan: [
          {
            material: '200',
            feasible: true,
            over_threshold: false,
            total_bars: 8,
            best_stock_length: 6000,
            length_source: 'fixed',
            cutting_patterns: [],
          },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });

      await invoke(2n, 1n);

      const [body] = solverClient.propose.mock.calls[0] as unknown as [Record<string, unknown>];
      // Ngưỡng chung 1.0% -> nâng lên 5.
      expect(body.max_waste_percentage).toBe(5);
      expect(body).not.toHaveProperty('max_waste_percentage_by_material');
    });

    it('ngưỡng đặc cách KHÔNG đụng tới auto_scan - 2 trục hoàn toàn độc lập', async () => {
      // Chính chỗ thiết kế enum 3 mức cũ làm sai: "chấp nhận vượt ngưỡng" khi đó luôn kéo theo
      // "được phép dò cây lạ". Đơn gấp cần đúng tổ hợp ngược lại: nới ngưỡng NHƯNG cấm cây lạ.
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce({
        ...productionOrder,
        productionInvoiceItem: {
          salesOrder: { orderCode: 'PO-31' },
          productionInvoice: {
            solverMaxWastePctOverride: { toNumber: () => 5 },
            solverAllowCustomLength: false,
          },
        },
      });
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 8,
          total_waste_mm: 400,
          waste_percentage: 3.2,
          any_over_threshold: false,
        },
        purchase_plan: [
          {
            material: '200',
            feasible: true,
            over_threshold: false,
            total_bars: 8,
            cutting_patterns: [],
          },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });

      await invoke(2n, 1n);

      const [body] = solverClient.propose.mock.calls[0] as unknown as [Record<string, unknown>];
      expect(body.max_waste_percentage).toBe(5);
      expect(body.auto_scan).toBe(false);
    });

    it('vượt ngưỡng VẪN chặn tự duyệt kể cả khi đợt đã được cấp đặc cách - đặc cách là TRẦN, không phải giấy phép', async () => {
      // Ngưỡng đặc cách đã cộng vào TRƯỚC khi gọi solver, nên over_threshold trả về ở đây nghĩa là
      // vượt CẢ cái trần Sếp duyệt. Không còn cửa nào cho qua (thiết kế cũ có ALLOW_OVER_THRESHOLD
      // bỏ hẳn chặn này - bỏ đi vì lúc duyệt Sếp mới chỉ thấy CẬN DƯỚI của hao hụt).
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce({
        ...productionOrder,
        productionInvoiceItem: {
          salesOrder: { orderCode: 'PO-31' },
          productionInvoice: {
            solverMaxWastePctOverride: { toNumber: () => 5 },
            solverAllowCustomLength: null,
          },
        },
      });
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 8,
          total_waste_mm: 900,
          waste_percentage: 7.4,
          any_over_threshold: true,
        },
        purchase_plan: [
          {
            material: '200',
            feasible: true,
            over_threshold: true,
            total_bars: 8,
            cutting_patterns: [],
          },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });
      prisma.material.findMany
        .mockResolvedValueOnce([]) // ngưỡng riêng theo vật tư, trước khi gọi solver
        .mockResolvedValueOnce([{ id: 200n, code: 'SAT-200' }]); // đổi id -> mã cho thông báo

      // 2026-09-26 (người dùng chốt): bị chặn tự duyệt không còn báo QLSX qua notification - lý do
      // chặn giờ chỉ còn ở logger.warn (xem call site), nên test đọc qua đó thay vì dựng lại
      // title/message từ notificationsService.emit.mock.calls.
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      await invoke(2n, 1n, 'user-boss');

      const updateCalls = prisma.cuttingProposal.update.mock.calls as unknown as [
        { data: { status?: CuttingProposalStatus } },
      ][];
      expect(
        updateCalls.find((c) => c[0].data.status === CuttingProposalStatus.APPROVED),
      ).toBeUndefined();
      expect(notificationsService.emit).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('vượt ngưỡng hao hụt cho phép'));
      warnSpy.mockRestore();
    });

    it('KHÔNG gọi lại solver khi có dòng feasible=false - lưu nguyên kết quả rồi để cổng chặn tự-duyệt xử lý', async () => {
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 0,
          total_waste_mm: 0,
          waste_percentage: 0,
          any_over_threshold: false,
        },
        purchase_plan: [
          { material: '200', feasible: false, reason: 'Không có cách cắt nào đạt ngưỡng' },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });

      await invoke(2n, 1n);

      expect(solverClient.propose).toHaveBeenCalledTimes(1);
      // Dòng infeasible vẫn được lưu (không đánh cả phương án thành FAILED) - và
      // autoApproveBlockReason() sẽ chặn tự duyệt, báo QLSX đi gộp đợt cắt.
      const updateCalls = proposalWrites() as unknown as [
        { data: { status?: CuttingProposalStatus } },
      ][];
      expect(
        updateCalls.find((c) => c[0].data.status === CuttingProposalStatus.DRAFT),
      ).toBeDefined();
      expect(
        updateCalls.find((c) => c[0].data.status === CuttingProposalStatus.APPROVED),
      ).toBeUndefined();
    });

    // L7 (2026-08-26, rà soát sau khi mở lại auto_scan): 2 SKU khác nhau trong CÙNG 1 PI dùng
    // chung 1 loại sắt, mỗi SKU được solver tính RIÊNG nên có thể ra 2 chiều dài "tối ưu" khác
    // nhau (SKU A đã duyệt trước, chốt 5900mm; SKU B đang xét ở đây ra 6200mm) - KHÔNG được tự
    // duyệt, vì bước gộp PurchaseProposal bên dưới sẽ ÂM THẦM giữ chiều dài của SKU A cho cả 2.
    it('KHÔNG tự duyệt khi vật tư đã bị SKU khác trong cùng PI chốt chiều dài cây khác (L7)', async () => {
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 20,
          total_waste_mm: 500,
          waste_percentage: 0.5,
          any_over_threshold: false,
        },
        purchase_plan: [
          { material: '30', feasible: true, over_threshold: false, best_stock_length: 6200 },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });
      // SKU đang xét (id=2, PO=1) neo vào PI 50 qua PO thành viên.
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce({
        productionInvoiceItem: { productionInvoiceId: 50n },
      });
      // Dòng của CHÍNH phương án 2n vừa lưu: sắt 30n, chốt 6200mm.
      prisma.cuttingProposalLine.findMany.mockResolvedValueOnce([
        { materialId: 30n, bestStockLengthMm: 6200 },
      ]);
      // Dòng của SKU A (phương án KHÁC, đã APPROVED, cùng PI 50 - qua PO thành viên khác): cùng
      // vật tư 30n nhưng chốt 5900mm - xung đột.
      prisma.cuttingProposalLine.findMany.mockResolvedValueOnce([
        { materialId: 30n, bestStockLengthMm: 5900 },
      ]);
      prisma.material.findMany.mockResolvedValue([{ code: 'SAT-30' }]);

      await invoke(2n, 1n);

      const updateCalls = prisma.cuttingProposal.update.mock.calls as unknown as [
        { data: { status?: CuttingProposalStatus } },
      ][];
      expect(
        updateCalls.find((c) => c[0].data.status === CuttingProposalStatus.APPROVED),
      ).toBeUndefined();
      expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
      expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
    });

    it('marks the proposal FAILED with the solver error message when solver returns NO_FEASIBLE_SOLUTION', async () => {
      solverClient.propose.mockRejectedValue(
        new ExternalApiHttpError(422, {
          code: 'NO_FEASIBLE_SOLUTION',
          message: 'Không có cách cắt nào đạt hao hụt <= 1.0%',
          failing_materials: ['sắt vuông 20x20'],
        }),
      );

      await invoke(2n, 1n);

      // calls[0] = ghi requestParams SỚM trước khi gọi solver (2026-09-22) - lỗi từ solver
      // (catch) ghi ở calls[1].
      const failCall = prisma.cuttingProposal.updateMany.mock.calls[0] as unknown as [
        { where: { id: bigint }; data: { status: CuttingProposalStatus; errorMessage: string } },
      ];
      expect(failCall[0].where).toEqual({ id: 2n, status: CuttingProposalStatus.CALCULATING });
      expect(failCall[0].data.status).toBe(CuttingProposalStatus.FAILED);
      expect(failCall[0].data.errorMessage).toContain('sắt vuông 20x20');
      expect(prisma.cuttingProposalLine.create).not.toHaveBeenCalled();

      // 2026-09-26 (người dùng chốt): solver lỗi không còn báo QLSX - lỗi vẫn được lưu vào chính
      // CuttingProposal.errorMessage (kiểm ở trên) cho ai xem lại phương án, chỉ không đẩy chuông.
      expect(notificationsService.emit).not.toHaveBeenCalled();
    });

    it('maps multiple purchase_plan materials into separate CuttingProposalLine rows', async () => {
      prisma.pieceBom.findMany.mockResolvedValue([
        pieceBomRow,
        {
          pieceId: 11n,
          segmentSpecId: 101n,
          qtyPerPiece: 2,
          piece: { name: 'mảnh tựa' },
          segmentSpec: { materialId: 300n, cutLengthMm: mockDecimal(840) },
        },
      ]);
      prisma.bomPiece.findMany.mockResolvedValue([
        { pieceId: 10n, qtyPerUnit: 4 },
        { pieceId: 11n, qtyPerUnit: 1 },
      ]);
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: { total_bars_all: 286, total_waste_mm: 12129, waste_percentage: 0.61 },
        purchase_plan: [
          { material: '200', feasible: true, cutting_patterns: [] },
          { material: '300', feasible: true, cutting_patterns: [] },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });

      await invoke(2n, 1n);

      expect(prisma.cuttingProposalLine.create).toHaveBeenCalledTimes(2);
      const materialIds = prisma.cuttingProposalLine.create.mock.calls.map(
        (call) => (call as unknown as [{ data: { materialId: bigint } }])[0].data.materialId,
      );
      expect(materialIds).toEqual([200n, 300n]);
    });

    it('co time_limit_seconds về mức AN TOÀN thay vì chặn cứng khi ngân sách xấu nhất vượt timeout HTTP client (2026-09-24, đổi từ throw Error cũ)', async () => {
      // Review 2026-08-18 (hành vi CŨ, đã bỏ): time_limit_seconds là ngân sách CHO MỖI LOẠI SẮT
      // (api/views.py truyền vào bên trong vòng lặp material_groups), không phải cho cả request -
      // 2 loại sắt × 200s = 400s > timeout client 300s (mock mặc định) từng bị THROW chặn cứng.
      // 2026-09-24: override giờ LUÔN do FE tự tính rồi lưu lại trên PI, "Tính lại" không gửi lại
      // số mới - lưu ý số cũ có thể LỖI THỜI nếu BOM đổi thêm loại sắt (xem changelog mục 23) -
      // nên đổi sang TỰ CO time_limit xuống floor(300/2)=150s rồi VẪN GỌI SOLVER, không throw nữa.
      prisma.pieceBom.findMany.mockResolvedValue([
        pieceBomRow,
        {
          pieceId: 11n,
          segmentSpecId: 101n,
          qtyPerPiece: 2,
          piece: { name: 'mảnh tựa' },
          segmentSpec: { materialId: 300n, cutLengthMm: mockDecimal(840) },
        },
      ]);
      prisma.bomPiece.findMany.mockResolvedValue([
        { pieceId: 10n, qtyPerUnit: 4 },
        { pieceId: 11n, qtyPerUnit: 1 },
      ]);
      prisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
        ...systemConfig,
        solverTimeLimitSeconds: 200,
      });
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: { total_bars_all: 0, total_waste_mm: 0, waste_percentage: 0 },
        purchase_plan: [
          { material: '200', feasible: false },
          { material: '300', feasible: false },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });

      await invoke(2n, 1n);

      expect(solverClient.propose).toHaveBeenCalledTimes(1);
      const [body] = solverClient.propose.mock.calls[0] as unknown as [
        { time_limit_seconds: number },
      ];
      expect(body.time_limit_seconds).toBe(150);
      const updateCalls = prisma.cuttingProposal.update.mock.calls as unknown as [
        { data?: { status?: CuttingProposalStatus } },
      ][];
      const failCall = updateCalls.find(
        (call) => call[0].data?.status === CuttingProposalStatus.FAILED,
      );
      expect(failCall).toBeUndefined();
    });

    // ── Máy cắt (2026-10-23): MC Laser giữ nguyên, MC Tự động thêm tham số bó ───────────

    describe('máy cắt', () => {
      /** Đợt có PI với máy KHSX chọn (null = không chọn, theo mặc định công ty). */
      const orderWithMachine = (solverMachine: string | null) => ({
        ...productionOrder,
        productionInvoiceItem: {
          salesOrder: { orderCode: 'PO-48' },
          productionInvoice: {
            solverMaxWastePctOverride: null,
            solverAllowCustomLength: null,
            solverMachine,
            solverStockLengthsByMaterial: null,
          },
        },
      });
      const okLaser = {
        status: 'success',
        summary: {
          total_bars_all: 8,
          total_waste_mm: 50,
          waste_percentage: 0.3,
          any_over_threshold: false,
        },
        purchase_plan: [
          {
            material: '200',
            feasible: true,
            machine: 'laser',
            over_threshold: false,
            total_bars: 8,
            cutting_patterns: [{ pattern_id: 1, bars: 8, waste_per_bar: 5 }],
          },
        ],
      };
      const okTuDong = {
        status: 'success',
        summary: {
          total_bars_all: 36,
          total_waste_mm: 90,
          waste_percentage: 0.4,
          any_over_threshold: false,
        },
        purchase_plan: [
          {
            material: '200',
            feasible: true,
            machine: 'tu_dong',
            over_threshold: false,
            total_bars: 36,
            bundle_summary: {
              factors: [14, 16, 18, 20],
              total_bundles: 2,
              manual_bars: 2,
              total_cuts: 4,
              max_sizes_per_pattern: 5,
            },
            cutting_patterns: [
              {
                pattern_id: 1,
                bars: 36,
                waste_per_bar: 3,
                pieces_breakdown: [{ size: 660, count: 9 }],
                bundles: { '16': 1, '18': 1, '1': 2 },
              },
            ],
          },
        ],
      };
      const sentBody = () =>
        (solverClient.propose.mock.calls[0] as unknown as [Record<string, unknown>])[0];

      beforeEach(() => {
        prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });
      });

      it('MC Laser (mặc định công ty, KHSX không chọn): body y như trước + machine=laser, KHÔNG có tham số bó, dùng tề/lưỡi MC Laser', async () => {
        solverClient.propose.mockResolvedValue(okLaser);

        await invoke(2n, 1n);

        const body = sentBody();
        expect(body.machine).toBe('laser');
        expect(body.trim_start).toBe(10);
        expect(body.blade_width).toBe(1);
        expect(body).not.toHaveProperty('bundle_factors');
        expect(body).not.toHaveProperty('max_manual_cuts');
        expect(body).not.toHaveProperty('max_sizes_per_pattern');
        // Dòng lưu: máy laser, không có tổng kết bó / bó theo pattern.
        expect(prisma.cuttingProposalLine.create).toHaveBeenCalledWith({
          data: expect.objectContaining({ machine: 'laser', bundleSummary: undefined }) as unknown,
        });
        expect(prisma.cuttingProposalPattern.createManyAndReturn).toHaveBeenCalledWith({
          data: [expect.objectContaining({ bundles: undefined })],
          select: { id: true },
        });
      });

      it('KHSX chọn MC Tự động cho đợt: dùng cặp lưỡi/tề RIÊNG của MCTĐ + bundle_factors/max_manual_cuts/max_sizes_per_pattern', async () => {
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderWithMachine('tu_dong'));
        solverClient.propose.mockResolvedValue(okTuDong);

        await invoke(2n, 1n);

        const body = sentBody();
        expect(body).toEqual(
          expect.objectContaining({
            machine: 'tu_dong',
            trim_start: 10, // solverMctdTrimStartMm (13/11/2026: 10 mm)
            blade_width: 2.5, // solverMctdBladeWidthMm, KHÔNG phải solverBladeWidthMm (1)
            bundle_factors: [14, 16, 18, 20],
            max_manual_cuts: 5,
            max_sizes_per_pattern: 5,
          }),
        );
        // 2 chế độ cây chuẩn giữ nguyên cho MC Tự động.
        expect(body.stop_on_first).toBe(true);
        expect(body.auto_scan).toBe(true);
      });

      it('lưu machine + bundleSummary (camelCase TƯỜNG MINH) vào dòng và bundles vào pattern', async () => {
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderWithMachine('tu_dong'));
        solverClient.propose.mockResolvedValue(okTuDong);

        await invoke(2n, 1n);

        expect(prisma.cuttingProposalLine.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            machine: 'tu_dong',
            bundleSummary: {
              factors: [14, 16, 18, 20],
              totalBundles: 2,
              manualBars: 2,
              totalCuts: 4,
              maxSizesPerPattern: 5,
            },
          }) as unknown,
        });
        expect(prisma.cuttingProposalPattern.createManyAndReturn).toHaveBeenCalledWith({
          data: [
            expect.objectContaining({
              barCount: 36,
              bundles: { '16': 1, '18': 1, '1': 2 },
            }),
          ],
          select: { id: true },
        });
      });

      it('KHSX không chọn máy -> theo SystemConfig.solverMachine (công ty đặt MC Tự động)', async () => {
        prisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
          ...systemConfig,
          solverMachine: 'tu_dong',
          solverBundleFactors: [10, 12],
          solverMaxManualCuts: 3,
          solverMaxSizesPerPattern: 4,
        });
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderWithMachine(null));
        solverClient.propose.mockResolvedValue(okTuDong);

        await invoke(2n, 1n);

        expect(sentBody()).toEqual(
          expect.objectContaining({
            machine: 'tu_dong',
            bundle_factors: [10, 12],
            max_manual_cuts: 3,
            max_sizes_per_pattern: 4,
          }),
        );
      });

      it('KHSX chọn MC Laser dù công ty đặt MC Tự động -> lựa chọn của đợt thắng', async () => {
        prisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
          ...systemConfig,
          solverMachine: 'tu_dong',
        });
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderWithMachine('laser'));
        solverClient.propose.mockResolvedValue(okLaser);

        await invoke(2n, 1n);

        const body = sentBody();
        expect(body.machine).toBe('laser');
        expect(body.trim_start).toBe(10);
        expect(body).not.toHaveProperty('bundle_factors');
      });

      it('requestParams ghi sớm cũng mang máy + tham số bó (để màn chi tiết khi đang tính biết máy nào)', async () => {
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderWithMachine('tu_dong'));
        solverClient.propose.mockResolvedValue(okTuDong);

        await invoke(2n, 1n);

        const firstUpdate = prisma.cuttingProposal.update.mock.calls[0] as unknown as [
          { data: { requestParams: Record<string, unknown> } },
        ];
        expect(firstUpdate[0].data.requestParams).toEqual(
          expect.objectContaining({ machine: 'tu_dong', bundle_factors: [14, 16, 18, 20] }),
        );
      });
    });

    it('stores an infeasible material line without touching cutting_patterns', async () => {
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: { total_bars_all: 0, total_waste_mm: 0, waste_percentage: 0 },
        purchase_plan: [{ material: '200', feasible: false }],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });

      await invoke(2n, 1n);

      const lineCall = prisma.cuttingProposalLine.create.mock.calls[0] as unknown as [
        { data: { feasible: boolean } },
      ];
      expect(lineCall[0].data.feasible).toBe(false);
      expect(prisma.cuttingProposalPattern.createManyAndReturn).not.toHaveBeenCalled();
    });

    it('lưu NGUYÊN VĂN reason/best_achievable/timed_out/max_waste_pct_threshold cho dòng infeasible - và tính đúng hasInfeasibleLine (2026-08-19)', async () => {
      // Trước 2026-08-19, 4 field này bị vứt bỏ hoàn toàn - FE chỉ hiện được "Không khả thi" trơ
      // trọi, không nói được vì sao. Test này khẳng định đường lưu đã được nối.
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: { total_bars_all: 0, total_waste_mm: 0, waste_percentage: 0 },
        purchase_plan: [
          {
            material: '200',
            feasible: false,
            timed_out: true,
            best_achievable: { length: 6000, waste_pct: 2.4, bars: 5 },
            reason: 'Hết 30s mà chưa liệt kê xong các kiểu cắt',
            max_waste_pct_threshold: 1,
          },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });

      await invoke(2n, 1n);

      const lineCall = prisma.cuttingProposalLine.create.mock.calls[0] as unknown as [
        {
          data: {
            reason?: string;
            bestAchievable?: unknown;
            timedOut?: boolean;
            maxWastePctThreshold?: number;
            overThreshold?: boolean;
          };
        },
      ];
      expect(lineCall[0].data.reason).toBe('Hết 30s mà chưa liệt kê xong các kiểu cắt');
      expect(lineCall[0].data.bestAchievable).toEqual({ length: 6000, waste_pct: 2.4, bars: 5 });
      expect(lineCall[0].data.timedOut).toBe(true);
      expect(lineCall[0].data.maxWastePctThreshold).toBe(1);
      expect(lineCall[0].data.overThreshold).toBeUndefined();

      // calls[0] = ghi requestParams SỚM trước khi gọi solver (2026-09-22) - kết quả cuối là
      // calls[1].
      const proposalUpdateCall = prisma.cuttingProposal.updateMany.mock.calls[0] as unknown as [
        { data: { hasInfeasibleLine?: boolean; hasOverThreshold?: boolean } },
      ];
      expect(proposalUpdateCall[0].data.hasInfeasibleLine).toBe(true);
      expect(proposalUpdateCall[0].data.hasOverThreshold).toBe(false);
    });

    it('lưu overThreshold/maxWastePctThreshold cho dòng feasible vượt ngưỡng - và tính đúng hasOverThreshold, KHÔNG lẫn với hasInfeasibleLine', async () => {
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: { total_bars_all: 8, total_waste_mm: 400, waste_percentage: 2.4 },
        purchase_plan: [
          {
            material: '200',
            feasible: true,
            over_threshold: true,
            max_waste_pct_threshold: 1,
            total_bars: 8,
            cutting_patterns: [],
          },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });

      await invoke(2n, 1n);

      const lineCall = prisma.cuttingProposalLine.create.mock.calls[0] as unknown as [
        { data: { overThreshold?: boolean; maxWastePctThreshold?: number; reason?: string } },
      ];
      expect(lineCall[0].data.overThreshold).toBe(true);
      expect(lineCall[0].data.maxWastePctThreshold).toBe(1);
      expect(lineCall[0].data.reason).toBeUndefined();

      // calls[0] = ghi requestParams SỚM trước khi gọi solver (2026-09-22) - kết quả cuối là
      // calls[1].
      const proposalUpdateCall = prisma.cuttingProposal.updateMany.mock.calls[0] as unknown as [
        { data: { hasInfeasibleLine?: boolean; hasOverThreshold?: boolean } },
      ];
      expect(proposalUpdateCall[0].data.hasInfeasibleLine).toBe(false);
      expect(proposalUpdateCall[0].data.hasOverThreshold).toBe(true);
    });

    it('skips a pieces_breakdown segment whose size has no matching segmentSpec, without failing the rest', async () => {
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: { total_bars_all: 223, total_waste_mm: 11373, waste_percentage: 0.85 },
        purchase_plan: [
          {
            material: '200',
            feasible: true,
            cutting_patterns: [
              {
                pattern_id: 1,
                bars: 223,
                pieces_breakdown: [
                  { size: 660, count: 9 },
                  { size: 999, count: 3 }, // solver echoed a size we never sent
                ],
              },
            ],
          },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });

      await invoke(2n, 1n);

      expect(prisma.cuttingProposalPatternSegment.createMany).toHaveBeenCalledTimes(1);
      expect(prisma.cuttingProposalPatternSegment.createMany).toHaveBeenCalledWith({
        data: [{ patternId: 500n, segmentSpecId: 100n, countPerBar: 9 }],
      });
    });

    it('30/11/2026: ghi hàng loạt - 1 createManyAndReturn/loại sắt, ghép đoạn theo id tăng dần (RETURNING trả lộn thứ tự cũng đúng)', async () => {
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: { total_bars_all: 3, total_waste_mm: 10, waste_percentage: 0.5 },
        purchase_plan: [
          {
            material: '200',
            feasible: true,
            cutting_patterns: [
              { pattern_id: 1, bars: 1, pieces_breakdown: [{ size: 660, count: 9 }] },
              { pattern_id: 2, bars: 2, pieces_breakdown: [{ size: 660, count: 4 }] },
            ],
          },
        ],
      });
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });
      prisma.cuttingProposalPattern.createManyAndReturn.mockResolvedValueOnce([
        { id: 601n },
        { id: 600n },
      ]);

      await invoke(2n, 1n);

      expect(prisma.cuttingProposalPattern.createManyAndReturn).toHaveBeenCalledTimes(1);
      const [arg] = prisma.cuttingProposalPattern.createManyAndReturn.mock.calls[0] as [
        { data: { lineId: bigint; patternIndex: number; barCount: number }[] },
      ];
      expect(arg.data.map((d) => [d.lineId, d.patternIndex, d.barCount])).toEqual([
        [50n, 1, 1],
        [50n, 2, 2],
      ]);
      expect(prisma.cuttingProposalPatternSegment.createMany).toHaveBeenCalledWith({
        data: [
          { patternId: 600n, segmentSpecId: 100n, countPerBar: 9 },
          { patternId: 601n, segmentSpecId: 100n, countPerBar: 4 },
        ],
      });
      // Transaction lưu kết quả nới lên 120 s (trước 30 s hết hạn trên Render free).
      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        timeout: 120_000,
        maxWait: 10_000,
      });
    });
  });

  describe('xưởng + chiều dài tồn kho trong lượt tính chính thức (13/11/2026)', () => {
    type PrivateParts = {
      runSolverAndSave: (
        p: bigint,
        buildJob: () => Promise<unknown>,
        requestedById?: string,
      ) => Promise<void>;
      buildOrderJob: (o: bigint) => Promise<unknown>;
      exactCheckDbKey: (key: string) => string;
    };
    const invoke = () => {
      const priv = service as unknown as PrivateParts;
      return priv.runSolverAndSave(2n, () => priv.buildOrderJob(1n));
    };
    const sentBody = () =>
      (solverClient.propose.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    const lineData = (i = 0) =>
      (
        prisma.cuttingProposalLine.create.mock.calls[i] as unknown as [
          { data: Record<string, unknown> },
        ]
      )[0].data;
    const okLine = (over: Record<string, unknown> = {}) => ({
      material: '200',
      feasible: true,
      best_stock_length: 6000,
      total_bars: 10,
      length_source: 'fixed',
      cutting_patterns: [],
      ...over,
    });
    const respond = (...lines: Record<string, unknown>[]) =>
      solverClient.propose.mockResolvedValue({
        status: 'success',
        summary: {
          total_bars_all: 10,
          total_waste_mm: 0,
          waste_percentage: 0,
          any_over_threshold: false,
        },
        purchase_plan: lines,
      });
    /** Lệnh SX có xưởng (và tuỳ chọn chiều dài KHSX đã gõ / cờ cho đặt cây riêng). */
    const orderIn = (
      workshopId: bigint | null,
      productionInvoice: Record<string, unknown> | null = null,
    ) => ({
      ...productionOrder,
      productionInvoiceItem: {
        salesOrder: { orderCode: 'PO-31' },
        workshopId,
        productionInvoice,
      },
    });
    const workshop = (code: string, name: string) =>
      prisma.workshop.findUnique.mockResolvedValue({ id: 3n, code, name });
    const quant = (warehouseId: bigint, stockLengthMm: number, qty: number, materialId = 200n) => ({
      warehouseId,
      materialId,
      stockLengthMm,
      spec: '',
      qty: mockDecimal(qty),
    });
    const reservation = (stockLengthMm: number, quantity: number, consumedQty: number) => ({
      warehouseId: 11n,
      materialId: 200n,
      stockLengthMm,
      spec: '',
      quantity: mockDecimal(quantity),
      consumedQty: mockDecimal(consumedQty),
    });

    beforeEach(() => {
      prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });
    });

    it('EXACT_CHECK_CACHE_VERSION = 4: khoá DB kết quả kiểm nhanh đổi so với phiên bản 3 (Q1: số cây/bó theo loại sắt)', () => {
      const priv = service as unknown as PrivateParts;
      const sha = (s: string) => createHash('sha256').update(s).digest('hex');
      expect(priv.exactCheckDbKey('k')).toBe(sha('4|k'));
      expect(priv.exactCheckDbKey('k')).not.toBe(sha('3|k'));
    });

    it('mọi lượt tính chính thức gửi laser_min_tail_mm đúng cấu hình (cả MC Laser lẫn MC Tự động)', async () => {
      prisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
        ...systemConfig,
        solverLaserMinTailMm: 120,
      });
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderIn(null));
      respond(okLine());
      await invoke();
      expect(sentBody()).toEqual(
        expect.objectContaining({ machine: 'laser', laser_min_tail_mm: 120 }),
      );

      solverClient.propose.mockClear();
      prisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
        ...systemConfig,
        solverMachine: 'tu_dong',
        solverLaserMinTailMm: 0,
      });
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderIn(null));
      respond(okLine({ machine: 'tu_dong' }));
      await invoke();
      expect(sentBody()).toEqual(
        expect.objectContaining({ machine: 'tu_dong', laser_min_tail_mm: 0 }),
      );
    });

    describe('luật số cỡ theo xưởng', () => {
      it('xưởng có mức N -> gửi max_sizes_per_bar_start = N; tâm dò = chiều dài chuẩn đầu tiên', async () => {
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderIn(3n));
        workshop('PHUOC_AN', 'Phước An');
        respond(okLine());

        await invoke();

        expect(sentBody()).toEqual(
          expect.objectContaining({ max_sizes_per_bar_start: 2, scan_center_length: 5850 }),
        );
      });

      it('xưởng không có mức trong cấu hình / không có xưởng -> KHÔNG gửi max_sizes_per_bar_start', async () => {
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderIn(3n));
        workshop('AN_DUONG', 'An Dương');
        respond(okLine());
        await invoke();
        expect(sentBody()).not.toHaveProperty('max_sizes_per_bar_start');

        solverClient.propose.mockClear();
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderIn(null));
        respond(okLine());
        await invoke();
        expect(sentBody()).not.toHaveProperty('max_sizes_per_bar_start');
      });

      it('giá trị cấu hình không hợp lệ (0, 11, 2.5, chuỗi, null) bị bỏ qua', async () => {
        for (const bad of [0, 11, 2.5, '2', null]) {
          solverClient.propose.mockClear();
          prisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
            ...systemConfig,
            solverMaxSizesPerBarByWorkshop: { PHUOC_AN: bad },
          });
          prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderIn(3n));
          workshop('PHUOC_AN', 'Phước An');
          respond(okLine());
          await invoke();
          expect(sentBody()).not.toHaveProperty('max_sizes_per_bar_start');
        }
      });

      it('lưu sizesRelaxNote khi phải nới số cỡ; không nới thì null; limit null = bỏ giới hạn', async () => {
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderIn(3n));
        workshop('PHUOC_AN', 'Phước An');
        respond(
          okLine({ sizes_per_bar_start: 2, sizes_per_bar_limit: 3, max_waste_pct_threshold: 1 }),
          okLine({ material: '201', sizes_per_bar_start: 2, sizes_per_bar_limit: 2 }),
          okLine({
            material: '202',
            sizes_per_bar_start: 2,
            sizes_per_bar_limit: null,
            max_waste_pct_threshold: 1,
          }),
          okLine({ material: '203' }),
        );

        await invoke();

        expect(lineData(0).sizesRelaxNote).toBe(
          'Xưởng Phước An tối đa 2 cỡ đoạn/cây: không đạt ngưỡng 1% nên nới lên 3 cỡ',
        );
        expect(lineData(1).sizesRelaxNote).toBeNull();
        expect(lineData(2).sizesRelaxNote).toBe(
          'Xưởng Phước An tối đa 2 cỡ đoạn/cây: không đạt ngưỡng 1% nên bỏ giới hạn số cỡ',
        );
        expect(lineData(3).sizesRelaxNote).toBeNull();
      });

      it('tên xưởng đã có chữ "Xưởng" thì không lặp "Xưởng Xưởng"', async () => {
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderIn(3n));
        workshop('PHUOC_AN', 'Xưởng Phước An');
        respond(okLine({ sizes_per_bar_start: 2, sizes_per_bar_limit: 3 }));

        await invoke();

        expect(lineData(0).sizesRelaxNote).toMatch(/^Xưởng Phước An tối đa 2 cỡ/);
      });

      it('toDetailResponseDto trả sizesRelaxNote (null nếu không có)', () => {
        type Internals = {
          toResponseDto: (p: unknown) => unknown;
          toDetailResponseDto: (
            p: unknown,
            w: number,
            cutSource: 'SOLVER',
          ) => { lines: { sizesRelaxNote: string | null }[] };
        };
        const internals = service as unknown as Internals;
        jest.spyOn(internals, 'toResponseDto').mockReturnValue({});
        const base = {
          materialId: 1n,
          material: { code: 'SAT-1', name: 'Sắt', unit: 'kg', spec: null },
          feasible: true,
          patterns: [],
        };
        const dto = internals.toDetailResponseDto(
          {
            lines: [
              { ...base, sizesRelaxNote: 'ghi chú' },
              { ...base, sizesRelaxNote: undefined },
            ],
          },
          1,
          'SOLVER',
        );
        expect(dto.lines[0].sizesRelaxNote).toBe('ghi chú');
        expect(dto.lines[1].sizesRelaxNote).toBeNull();
      });
    });

    describe('máy bắt buộc theo xưởng (13/11/2026)', () => {
      const withConfig = (over: Record<string, unknown>) =>
        prisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({ ...systemConfig, ...over });

      it('xưởng bị khoá tu_dong: KHSX chọn laser vẫn gửi machine tu_dong + thông số MC Tự động', async () => {
        withConfig({ solverMachineByWorkshop: { PHUOC_AN: 'tu_dong' } });
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(
          orderIn(3n, { solverMachine: 'laser' }),
        );
        workshop('PHUOC_AN', 'Phước An');
        respond(okLine({ machine: 'tu_dong' }));

        await invoke();

        expect(sentBody()).toEqual(
          expect.objectContaining({
            machine: 'tu_dong',
            trim_start: 10,
            blade_width: 2.5,
            bundle_factors: [14, 16, 18, 20],
          }),
        );
        expect(lineData(0).machine).toBe('tu_dong');
      });

      it('xưởng không có khoá: giữ lựa chọn của KHSX (laser) và máy mặc định công ty', async () => {
        withConfig({ solverMachineByWorkshop: { PHUOC_AN: 'tu_dong' } });
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(
          orderIn(3n, { solverMachine: 'laser' }),
        );
        workshop('AN_DUONG', 'An Dương');
        respond(okLine());
        await invoke();
        expect(sentBody()).toEqual(expect.objectContaining({ machine: 'laser' }));

        solverClient.propose.mockClear();
        withConfig({ solverMachineByWorkshop: { PHUOC_AN: 'tu_dong' }, solverMachine: 'tu_dong' });
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderIn(null));
        respond(okLine());
        await invoke();
        expect(sentBody()).toEqual(expect.objectContaining({ machine: 'tu_dong' }));
      });

      it('xưởng bị khoá laser đè cả lựa chọn tu_dong của đợt', async () => {
        withConfig({ solverMachineByWorkshop: { PHU_AN: 'laser' } });
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(
          orderIn(3n, { solverMachine: 'tu_dong' }),
        );
        workshop('PHU_AN', 'Phú An');
        respond(okLine());

        await invoke();

        expect(sentBody()).toEqual(expect.objectContaining({ machine: 'laser', trim_start: 10 }));
        expect(sentBody()).not.toHaveProperty('bundle_factors');
      });
    });

    describe('số cây/bó theo quy cách cho MC Tự động (13/11/2026)', () => {
      const tuDong = {
        solverMachine: 'tu_dong',
        solverBundleFactorsBySpec: { V20: [14, 16], 'H13-26': [15, 18] },
      };
      const withConfig = (over: Record<string, unknown>) =>
        prisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({ ...systemConfig, ...over });
      const material = (name: string, spec: string | null) =>
        prisma.material.findMany.mockResolvedValueOnce([{ id: 200n, name, spec }]);

      it('quy cách có trong bảng -> bundle_factors_by_material[khoá] = hệ số của quy cách (không còn fallback_*)', async () => {
        withConfig(tuDong);
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderIn(null));
        material('Sắt vuông 6zem', '20');
        respond(okLine({ machine: 'tu_dong' }));

        await invoke();

        expect(sentBody()).toEqual(
          expect.objectContaining({
            machine: 'tu_dong',
            bundle_factors_by_material: { '200': [14, 16] },
          }),
        );
        expect(sentBody()).not.toHaveProperty('fallback_trim_start');
        expect(sentBody()).not.toHaveProperty('fallback_blade_width');
        expect(lineData(0)).not.toHaveProperty('machineNote');
      });

      const failMessage = () => {
        const calls = proposalWrites() as unknown as [
          { data: { status?: unknown; errorMessage?: string } },
        ][];
        return calls.find((c) => c[0].data.status === 'FAILED')?.[0].data.errorMessage;
      };

      it('quy cách ngoài bảng (phòng hờ lúc chạy) -> lượt tính THẤT BẠI với câu hướng dẫn, KHÔNG gọi bộ giải', async () => {
        withConfig(tuDong);
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderIn(null));
        material('Sắt vuông 7zem', '50');

        await invoke();

        expect(solverClient.propose).not.toHaveBeenCalled();
        expect(prisma.cuttingProposalLine.create).not.toHaveBeenCalled();
        expect(failMessage()).toBe(
          'Quy cách V50 (Sắt vuông 7zem · 50) chưa có trong bảng số cây/bó của MC Tự động. Hỏi Sếp số cây/bó rồi nhờ Admin thêm vào Cấu hình hệ thống › Máy cắt, sau đó tính lại.',
        );
      });

      it('không suy được mã quy cách -> câu lỗi dùng "Tên · Quy cách"', async () => {
        withConfig(tuDong);
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderIn(null));
        material('Thép tấm lạ', '3mm');

        await invoke();

        expect(solverClient.propose).not.toHaveBeenCalled();
        expect(failMessage()).toContain('Quy cách Thép tấm lạ · 3mm chưa có trong bảng');
      });

      it('bảng rỗng -> KHÔNG gửi bundle_factors_by_material (dùng hệ số chung như cũ), không tra vật tư', async () => {
        withConfig({ solverMachine: 'tu_dong', solverBundleFactorsBySpec: {} });
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderIn(null));
        respond(okLine({ machine: 'tu_dong' }));

        await invoke();

        const body = sentBody();
        expect(body).not.toHaveProperty('bundle_factors_by_material');
        expect(body).not.toHaveProperty('fallback_trim_start');
        expect(body.bundle_factors).toEqual([14, 16, 18, 20]);
      });

      it('MC Laser (kể cả bảng có dữ liệu) -> không gửi bundle_factors_by_material', async () => {
        withConfig({ solverMachine: 'laser', solverBundleFactorsBySpec: { V20: [14] } });
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderIn(null));
        respond(okLine());

        await invoke();

        expect(sentBody()).not.toHaveProperty('bundle_factors_by_material');
      });
    });

    // CS2 (nghiệp vụ 20/11/2026): cây lẻ ở ĐÚNG kho Phôi của xưởng làm lệnh dùng TRƯỚC (tối đa đúng số cây), gửi bộ giải qua
    // leftover_stock_by_material; chiều dài MUA giữ 1 chiều dài/loại sắt (chuẩn hoặc KHSX chọn). Thay hành vi 13/11 (chiều dài tồn
    // ở kho Phôi MỌI xưởng bị đưa vào danh sách chiều dài mua, không giới hạn số cây).
    describe('cây lẻ kho Phôi của xưởng làm lệnh (CS2)', () => {
      // Kho mặc định của SAT 200 = kho Phôi 11 của xưởng 3 (xưởng làm lệnh) - đúng kho approve() đọc / giữ chỗ.
      const materialWarehouses = (impl?: () => Promise<unknown>) =>
        prisma.material.findMany.mockImplementation(
          (args?: { select?: { warehouse?: unknown } }) =>
            args?.select?.warehouse
              ? (impl?.() ??
                Promise.resolve([
                  {
                    id: 200n,
                    warehouse: { id: 11n, code: 'phoi-pa', kind: 'PHOI', workshopId: 3n },
                  },
                ]))
              : Promise.resolve([]),
        );
      beforeEach(() => {
        materialWarehouses();
        workshop('PHU_AN', 'Phú An');
      });

      it('gửi số cây lẻ (bội 50, trong dải, còn >= 1 cây chưa giữ chỗ, khác chiều dài mua), chỉ đọc kho Phôi của xưởng làm lệnh', async () => {
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderIn(3n));
        prisma.stockQuant.findMany.mockResolvedValue([
          quant(11n, 5950, 4), // hợp lệ
          quant(12n, 5950, 1), // kho khác (không phải kho approve() đọc) - không tính (review IT 21/11)
          quant(11n, 5900, 2), // bị giữ chỗ hết
          quant(12n, 5925, 9), // không bội 50
          quant(12n, 6000, 9), // chiều dài MUA (chuẩn) - không phải cây lẻ
          quant(12n, 4500, 9), // ngoài dải 5000..6000
          quant(12n, 5500, 0.5), // chưa đủ 1 cây
          quant(11n, 5800, 3), // 3 cây, giữ chỗ 3 - đã lấy 1 -> còn 1
        ]);
        prisma.stockReservation.findMany.mockResolvedValue([
          reservation(5900, 2, 0),
          reservation(5800, 3, 1),
        ]);
        respond(okLine());

        await invoke();

        expect(sentBody().leftover_stock_by_material).toEqual({
          '200': [
            { length: 5800, count: 1 },
            { length: 5950, count: 4 },
          ],
        });
        // Chiều dài mua KHÔNG còn bị thêm chiều dài tồn (hành vi 13/11 đã bỏ).
        expect(sentBody()).not.toHaveProperty('stock_lengths_by_material');
        expect(prisma.stockQuant.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ warehouseId: { in: [11n] }, spec: '' }) as unknown,
          }),
        );
        expect(prisma.stockQuant.findMany).toHaveBeenCalledTimes(1);
        expect(prisma.stockReservation.findMany).toHaveBeenCalledTimes(1);
      });

      it('KHSX đã tự chọn chiều dài: VẪN dùng cây lẻ trước (câu 3); cây cùng chiều dài đã chọn không tính là cây lẻ', async () => {
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(
          orderIn(3n, { solverStockLengthsByMaterial: { '200': 5950 } }),
        );
        prisma.stockQuant.findMany.mockResolvedValue([quant(11n, 5950, 4), quant(11n, 6000, 2)]);
        respond(okLine());

        await invoke();

        expect(sentBody().stock_lengths_by_material).toEqual({ '200': 5950 });
        // 6000 là cây chuẩn nhưng loại này mua 5950 -> 2 cây 6000 trong kho là cây lẻ của lệnh này.
        expect(sentBody().leftover_stock_by_material).toEqual({
          '200': [{ length: 6000, count: 2 }],
        });
      });

      // Review IT 21/11: "Tính lại" phải coi cây lẻ lệnh đang giữ qua phương án cũ (sắp bị thay khi duyệt) là của chính lệnh.
      it('tính lại: phương án ĐÃ DUYỆT cùng lệnh SX (sẽ bị thay) được bỏ khỏi phần "đã giữ" khi đọc cây lẻ', async () => {
        const priv = service as unknown as {
          siblingProposalIdsToSupersede: (id: bigint) => Promise<bigint[]>;
        };
        prisma.cuttingProposal.findUnique.mockResolvedValueOnce({
          productionOrderId: 5n,
          productionInvoiceId: null,
        });
        prisma.cuttingProposal.findMany.mockResolvedValueOnce([{ id: 77n }]);

        await expect(priv.siblingProposalIdsToSupersede(2n)).resolves.toEqual([77n]);
        expect(prisma.cuttingProposal.findMany).toHaveBeenCalledWith({
          where: { productionOrderId: 5n, id: { not: 2n }, status: 'APPROVED' },
          select: { id: true },
        });

        prisma.cuttingProposal.findUnique.mockResolvedValueOnce({
          productionOrderId: null,
          productionInvoiceId: null,
        });
        await expect(priv.siblingProposalIdsToSupersede(3n)).resolves.toEqual([]);
      });

      it('lệnh chưa có xưởng -> không biết đúng kho Phôi nào, không đọc cây lẻ', async () => {
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderIn(null));
        respond(okLine());

        await invoke();

        expect(prisma.stockQuant.findMany).not.toHaveBeenCalled();
        expect(sentBody()).not.toHaveProperty('leftover_stock_by_material');
      });

      it('không có cây lẻ hợp lệ -> không gửi leftover_stock_by_material', async () => {
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderIn(3n));
        prisma.stockQuant.findMany.mockResolvedValue([quant(11n, 6000, 4)]);
        respond(okLine());

        await invoke();

        expect(sentBody()).not.toHaveProperty('leftover_stock_by_material');
      });

      it('đọc tồn lỗi KHÔNG làm hỏng lượt tính: cảnh báo rồi tính như không có cây lẻ', async () => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderIn(3n));
        materialWarehouses(() => Promise.reject(new Error('db sập')));
        respond(okLine());

        await invoke();

        expect(solverClient.propose).toHaveBeenCalledTimes(1);
        expect(sentBody()).not.toHaveProperty('leftover_stock_by_material');
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('cây lẻ kho Phôi'));
        expect(lineData(0).lengthSource).toBe('fixed');
        warn.mockRestore();
      });

      it('kiểu cắt lưu chiều dài cây của TỪNG kiểu (cây lẻ 5950 + cây mua 6000 trong cùng 1 loại sắt)', async () => {
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce(orderIn(3n));
        respond(
          okLine({
            cutting_patterns: [
              { pattern_id: 1, bars: 1, stock_length: 5950, pieces_breakdown: [] },
              { pattern_id: 2, bars: 3, stock_length: 6000, pieces_breakdown: [] },
            ],
          }),
        );

        await invoke();

        const [arg] = prisma.cuttingProposalPattern.createManyAndReturn.mock.calls[0] as [
          { data: { stockLengthMm: number | null }[] },
        ];
        const lens = arg.data.map((d) => d.stockLengthMm);
        expect(lens).toEqual([5950, 6000]);
      });
    });
  });

  describe('buildBomRows (private, invoked directly)', () => {
    const invokeBuildBomRows = (bomRevisionId: bigint) =>
      (
        service as unknown as {
          buildBomRows: (id: bigint) => Promise<{
            bomRows: Array<{ qty_per_set: number }>;
            segmentSpecLookup: Map<string, bigint>;
          }>;
        }
      ).buildBomRows(bomRevisionId);

    it('defaults qty_per_set to 0 when no bom_piece row matches the piece (defensive - should always exist in practice)', async () => {
      prisma.bomPiece.findMany.mockResolvedValue([]); // no qtyPerUnit for pieceId 10n

      const { bomRows } = await invokeBuildBomRows(5n);

      expect(bomRows[0].qty_per_set).toBe(0);
    });

    it('throws NotFoundException when the bom revision has no pieces at all (empty BOM)', async () => {
      prisma.pieceBom.findMany.mockResolvedValue([]);
      prisma.bomPiece.findMany.mockResolvedValue([]);

      await expect(invokeBuildBomRows(5n)).rejects.toThrow(NotFoundException);
    });

    it('returns 0 rows (no throw) for a wood/sofa SKU: pieces exist but none has steel segments', async () => {
      prisma.pieceBom.findMany.mockResolvedValue([]);
      prisma.bomPiece.findMany.mockResolvedValue([
        { pieceId: 10n, qtyPerUnit: 1, bomRevisionId: 5n },
      ]);

      const { bomRows, segmentSpecLookup } = await invokeBuildBomRows(5n);

      expect(bomRows).toEqual([]);
      expect(segmentSpecLookup.size).toBe(0);
    });
  });

  describe('approveStuckAutoDraft (nút "Tạo lại", 26/12/2026)', () => {
    let findMany: jest.Mock;
    let approve: jest.SpyInstance;
    const draft = {
      id: 9n,
      productionOrderId: null as bigint | null,
      source: 'SOLVER',
      rawResponse: { purchase_plan: [] },
    };

    beforeEach(() => {
      findMany = jest.fn().mockResolvedValue([draft]);
      (prisma.cuttingProposal as unknown as { findMany: jest.Mock }).findMany = findMany;
      prisma.cuttingProposal.findUniqueOrThrow.mockResolvedValue({
        productionOrderId: null,
        productionInvoiceId: 50n,
      });
      prisma.cuttingProposal.count.mockResolvedValue(0);
      jest.spyOn(service, 'assertNotRecalculating').mockResolvedValue(undefined);
      approve = jest.spyOn(service, 'approve').mockResolvedValue({} as never);
    });

    it('lượt tính lại còn chạy: 409, không duyệt chen bản cũ', async () => {
      jest
        .spyOn(service, 'assertNotRecalculating')
        .mockRejectedValue(new ConflictException('đang được tính lại'));

      await expect(service.approveStuckAutoDraft(50n, 'admin')).rejects.toThrow(
        'đang được tính lại',
      );
      expect(approve).not.toHaveBeenCalled();
    });

    it('duyệt phương án nháp mới nhất theo luồng cũ của lệnh và trả true', async () => {
      await expect(service.approveStuckAutoDraft(50n, 'admin')).resolves.toBe(true);

      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: CuttingProposalStatus.DRAFT,
            items: { none: {} },
          }) as unknown,
          orderBy: { requestedAt: 'desc' },
        }),
      );
      expect(approve).toHaveBeenCalledWith('9', 'admin', { lowerSignedOnDrop: false });
    });

    it('không có phương án nháp thì trả false', async () => {
      findMany.mockResolvedValue([]);

      await expect(service.approveStuckAutoDraft(50n, 'admin')).resolves.toBe(false);
      expect(approve).not.toHaveBeenCalled();
    });

    it('lệnh cắt riêng từng SKU kẹt 2 phương án: duyệt cả 2 trong 1 lần bấm', async () => {
      findMany.mockResolvedValue([
        { ...draft, id: 12n, productionOrderId: 2n },
        { ...draft, productionOrderId: 1n },
      ]);

      await expect(service.approveStuckAutoDraft(50n, 'admin')).resolves.toBe(true);
      expect(approve.mock.calls.map(([id]: [string]) => id)).toEqual(['12', '9']);
    });

    it('2 bản nháp của cùng một phần: chỉ duyệt bản mới nhất', async () => {
      findMany.mockResolvedValue([{ ...draft, id: 12n }, draft]);

      await expect(service.approveStuckAutoDraft(50n, 'admin')).resolves.toBe(true);
      expect(approve.mock.calls.map(([id]: [string]) => id)).toEqual(['12']);
    });

    it('phương án bị cổng tự duyệt chặn (lệnh đã có phương án duyệt) thì không duyệt', async () => {
      prisma.cuttingProposal.count.mockResolvedValue(1);

      await expect(service.approveStuckAutoDraft(50n, 'admin')).resolves.toBe(false);
      expect(approve).not.toHaveBeenCalled();
    });

    it('duyệt lỗi kỹ thuật thì ném lỗi tiếng Việt', async () => {
      approve.mockRejectedValue(new Error('Transaction already closed'));

      await expect(service.approveStuckAutoDraft(50n, 'admin')).rejects.toThrow(
        /Chưa duyệt được phương án cắt sắt/,
      );
    });
  });

  // Vòng 2 (26/12/2026): nút "Tạo lại" không được duyệt phương án tính cho SKU đã huỷ; tin "duyệt lỗi" đóng khi hết kẹt.
  describe('phương án nháp kẹt và SKU đã huỷ (26/12/2026)', () => {
    const requestedAt = new Date('2026-12-20T00:00:00Z');
    const piDraft = {
      id: 9n,
      productionInvoiceId: 50n,
      requestedAt,
      rawResponse: { purchase_plan: [] },
    };
    let approve: jest.SpyInstance;

    beforeEach(() => {
      prisma.cuttingProposal.findMany.mockResolvedValue([piDraft]);
      prisma.cuttingProposal.findUniqueOrThrow.mockResolvedValue({
        productionOrderId: null,
        productionInvoiceId: 50n,
      });
      prisma.cuttingProposal.findUnique.mockResolvedValue(piDraft);
      prisma.productionInvoiceItem.count.mockResolvedValue(0);
      prisma.productionInvoice.findUnique.mockResolvedValue({ code: 'PI-9' });
      jest.spyOn(service, 'assertNotRecalculating').mockResolvedValue(undefined);
      approve = jest.spyOn(service, 'approve').mockResolvedValue({} as never);
    });

    it('phương án neo lệnh sản xuất: bỏ lệnh đã huỷ / SKU đã huỷ', async () => {
      await service.approveStuckAutoDraft(50n, 'admin');

      const [[{ where }]] = prisma.cuttingProposal.findMany.mock.calls as [
        [{ where: { OR: unknown[] } }],
      ];
      expect(where.OR[1]).toEqual({
        productionOrder: {
          status: { not: 'CANCELLED' },
          productionInvoiceItem: { productionInvoiceId: 50n, cancelledAt: null },
        },
      });
    });

    it('phương án neo cả lệnh có SKU huỷ sau lúc yêu cầu tính: 409 chỉ sang Cắt sắt, không duyệt', async () => {
      prisma.productionInvoiceItem.count.mockResolvedValue(1);

      await expect(service.approveStuckAutoDraft(50n, 'admin')).rejects.toThrow(
        'PI-9: có SKU bị huỷ sau khi tính phương án cắt - vào Cắt sắt bấm Tính lại',
      );
      expect(prisma.productionInvoiceItem.count).toHaveBeenCalledWith({
        where: { productionInvoiceId: 50n, cancelledAt: { gt: requestedAt } },
      });
      expect(approve).not.toHaveBeenCalled();
    });

    it('còn bản nháp duyệt được thì là còn kẹt; bị cổng chặn hết thì không', async () => {
      await expect(
        (service as unknown as { hasStuckDraft: (id: bigint) => Promise<boolean> }).hasStuckDraft(
          50n,
        ),
      ).resolves.toBe(true);
      prisma.cuttingProposal.count.mockResolvedValue(1);
      await expect(
        (service as unknown as { hasStuckDraft: (id: bigint) => Promise<boolean> }).hasStuckDraft(
          50n,
        ),
      ).resolves.toBe(false);
    });

    it('phương án tính trước còn nháp mà có SKU huỷ sau đó: màn Cắt sắt ghi "Cần xử lý" (có nút Tính lại)', () => {
      const view = service as unknown as {
        computeDisplayStatus: (p: object) => {
          displayStatus: string;
          displayReason: string | null;
        };
      };
      const shown = view.computeDisplayStatus({
        status: CuttingProposalStatus.DRAFT,
        hasInfeasibleLine: false,
        hasOverThreshold: false,
        completedAt: requestedAt,
        errorMessage: null,
        requestedAt,
        preSolved: true,
        cancelledAfter: true,
        cutSource: 'SOLVER',
      });
      expect(shown.displayStatus).toBe('NEEDS_ACTION');
      expect(shown.displayReason).toContain('Tính lại');
    });
  });

  describe('approve', () => {
    // Bản cùng neo được thay khi duyệt: đã xong (kể cả lỗi) hoặc đang tính nhưng đã treo.
    const replaceable = [
      {
        status: {
          in: [
            CuttingProposalStatus.DRAFT,
            CuttingProposalStatus.APPROVED,
            CuttingProposalStatus.FAILED,
          ],
        },
      },
      {
        status: CuttingProposalStatus.CALCULATING,
        requestedAt: { lt: expect.any(Date) as unknown },
      },
    ];

    it('rejects approving a proposal that is not DRAFT', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.CALCULATING,
        lines: [],
      });

      await expect(service.approve('2', 'user-1')).rejects.toThrow(ConflictException);
    });

    it('throws NotFoundException when the proposal does not exist', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue(null);

      await expect(service.approve('999', 'user-1')).rejects.toThrow(NotFoundException);
    });

    // 2026-10-06 (E2E): approve() trước đây không kiểm hasInfeasibleLine nên duyệt được phương án còn
    // loại sắt không có cách cắt - loại đó biến mất khỏi kế hoạch xuất sắt không cảnh báo.
    it('chặn duyệt khi có loại sắt không có cách cắt nào (hasInfeasibleLine) - không ghi gì cả', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 12n,
        productionOrderId: 7n,
        status: CuttingProposalStatus.DRAFT,
        hasInfeasibleLine: true,
        lines: [
          { materialId: 109n, feasible: false, totalBars: null, bestStockLengthMm: null },
          { materialId: 33n, feasible: true, totalBars: 1, bestStockLengthMm: 5030 },
        ],
        items: [],
      });

      await expect(service.approve('12', 'qlsx-user')).rejects.toThrow(ConflictException);
      expect(prisma.cuttingProposal.update).not.toHaveBeenCalled();
      expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
    });

    // L7 (2026-08-26): autoApproveBlockReason() chỉ đứng gác nhánh TỰ động duyệt (xem docstring)
    // - đường thủ công POST /cutting-proposals/:id/approve gọi thẳng approve() và KHÔNG đi qua
    // cổng đó. Không kiểm lại ở đây thì ai gọi trực tiếp endpoint này (vd nút "Tính lại" cho phương
    // án NEEDS_ACTION) vẫn lách được cổng chặn, tạo đúng lỗ D.p13 kiểu mới nhưng qua đường khác.
    it('chặn duyệt thủ công khi vật tư đã bị SKU khác trong cùng PI chốt chiều dài cây khác (L7)', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [{ materialId: 30n, feasible: true, totalBars: 20, bestStockLengthMm: 6200 }],
      });
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
      ]);
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce({
        productionInvoiceItem: { productionInvoiceId: 50n },
      });
      prisma.cuttingProposalLine.findMany.mockResolvedValueOnce([
        { materialId: 30n, bestStockLengthMm: 6200 },
      ]);
      prisma.cuttingProposalLine.findMany.mockResolvedValueOnce([
        { materialId: 30n, bestStockLengthMm: 5900 },
      ]);

      await expect(service.approve('2', 'user-1')).rejects.toThrow(ConflictException);
      // Không được đi tiếp tới bất kỳ bút toán nào (trừ kho, tạo đề xuất mua) - chặn trước khi mở
      // transaction, không phải rollback sau khi đã ghi dở.
      expect(prisma.cuttingProposal.update).not.toHaveBeenCalled();
      expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
    });

    it('C1 16/11: SKU khác cùng PI vừa chốt cỡ cây khác đúng lúc này (lần kiểm ngoài chưa thấy, kiểm lại dưới khoá PI thấy) -> 409, không ghi gì', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [{ materialId: 30n, feasible: true, totalBars: 20, bestStockLengthMm: 6200 }],
      });
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
      ]);
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValue({
        productionInvoiceItem: { productionInvoiceId: 50n },
      });
      prisma.cuttingProposalLine.findMany
        // lần kiểm ngoài transaction: chưa SKU nào khác chốt
        .mockResolvedValueOnce([{ materialId: 30n, bestStockLengthMm: 6200 }])
        .mockResolvedValueOnce([])
        // kiểm lại dưới khoá PI: SKU kia vừa commit 5900mm
        .mockResolvedValueOnce([{ materialId: 30n, bestStockLengthMm: 6200 }])
        .mockResolvedValueOnce([{ materialId: 30n, bestStockLengthMm: 5900 }]);

      await expect(service.approve('2', 'user-1')).rejects.toThrow(/chốt cây dài/);
      expect(prisma.$executeRaw).toHaveBeenCalled(); // đã lấy khoá PI
      expect(prisma.cuttingProposal.update).not.toHaveBeenCalled();
      expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
    });

    it('supersedes sibling proposals and marks this one APPROVED', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [],
      });
      // Anh em bị supersede - 1 dòng, id=99n.
      prisma.cuttingProposal.findMany.mockResolvedValue([{ id: 99n }]);
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        totalBarsAll: null,
        totalWasteMm: null,
        wastePercentage: null,
        errorMessage: null,
        requestedAt: new Date(),
        completedAt: null,
        approvedAt: new Date(),
        ...productionOrderRelation(),
      });

      const result = await service.approve('2', 'user-1');

      expect(prisma.cuttingProposal.findMany).toHaveBeenCalledWith({
        where: {
          productionOrderId: 1n,
          id: { not: 2n },
          OR: replaceable,
        },
        select: { id: true },
      });
      expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [99n] } },
        data: { status: CuttingProposalStatus.SUPERSEDED },
      });
      // B4 Đợt 3b (lỗ #4): phải giải phóng giữ chỗ của ĐÚNG phương án bị supersede, không phải
      // của chính phương án vừa duyệt.
      expect(stockReservationsService.releaseByRef).toHaveBeenCalledWith(expect.anything(), {
        refType: 'CUTTING_PROPOSAL',
        refId: '99',
      });
      expect(result.status).toBe(CuttingProposalStatus.APPROVED);
    });

    // ── L2 mức 2 (2026-08-27): bất biến "mỗi SKU đúng 1 kế hoạch cắt", ép ở tầng DỮ LIỆU ──
    // Cổng ở service (approveItem/requestForInvoice, chặn theo isMerged) đủ kín cho 2 đường duyệt
    // hiện có, nhưng là quy ước tầng ứng dụng. Bảng cutting_plan_coverage biến bất biến thành KHOÁ
    // CHÍNH - route mới/script/refactor sau này đi vòng qua cổng vẫn không tạo được phủ chồng.
    it('L2: SKU chưa ai phủ - ghi dòng phủ mới cho phương án vừa duyệt', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [],
      });
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        ...productionOrderRelation(),
      });
      coverageOwnerProposalId = null; // chưa ai phủ

      await service.approve('2', 'user-1');

      expect(prisma.cuttingPlanCoverage.create).toHaveBeenCalledWith({
        data: { productionOrderId: 1n, cuttingProposalId: 2n },
      });
    });

    // "Tính lại": phương án cũ vừa bị đánh SUPERSEDED ngay trên trong CÙNG transaction - chuyển chủ
    // là hợp lệ, KHÔNG được chặn (nếu chặn thì không ai tính lại được nữa).
    it('L2: chủ cũ đã SUPERSEDED - chuyển chủ sang phương án mới, không chặn', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [],
      });
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        ...productionOrderRelation(),
      });
      coverageOwnerProposalId = 99n; // SKU đang do phương án 99n phủ...
      prisma.cuttingProposal.findUnique.mockImplementation((args: { where: { id: bigint } }) =>
        Promise.resolve(
          // ...và 99n đã chết (vừa bị supersede ở bước trên).
          args.where.id === 99n
            ? { status: CuttingProposalStatus.SUPERSEDED }
            : {
                id: 2n,
                productionOrderId: 1n,
                status: CuttingProposalStatus.DRAFT,
                lines: [],
              },
        ),
      );

      await service.approve('2', 'user-1');

      expect(prisma.cuttingPlanCoverage.update).toHaveBeenCalledWith({
        where: { productionOrderId: 1n },
        data: { cuttingProposalId: 2n, assignedAt: expect.any(Date) as Date },
      });
      expect(prisma.cuttingPlanCoverage.create).not.toHaveBeenCalled();
    });

    // Ca mà bảng này sinh ra để chặn: SKU đang được 1 phương án CÒN HIỆU LỰC phủ. Tới được đây
    // nghĩa là có đường nào đó lách qua 2 cổng isMerged - phải nổ to, không im lặng ghi đè (ghi đè
    // = lập kế hoạch 2 lần cho cùng nhu cầu: giữ chỗ tồn 2 lần + mua trùng).
    it('L2: CHẶN khi SKU đang được 1 phương án còn APPROVED phủ - không ghi gì', async () => {
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        ...productionOrderRelation(),
      });
      coverageOwnerProposalId = 99n;
      prisma.cuttingProposal.findUnique.mockImplementation((args: { where: { id: bigint } }) =>
        Promise.resolve(
          args.where.id === 99n
            ? { status: CuttingProposalStatus.APPROVED } // chủ cũ VẪN còn hiệu lực
            : {
                id: 2n,
                productionOrderId: 1n,
                status: CuttingProposalStatus.DRAFT,
                lines: [],
              },
        ),
      );

      await expect(service.approve('2', 'user-1')).rejects.toThrow(ConflictException);
      expect(prisma.cuttingPlanCoverage.create).not.toHaveBeenCalled();
      expect(prisma.cuttingPlanCoverage.update).not.toHaveBeenCalled();
      // Chặn TRƯỚC mọi bút toán có hệ quả tiền bạc.
      expect(stockReservationsService.reserve).not.toHaveBeenCalled();
      expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
    });

    it('không gọi updateMany/releaseByRef nào khi không có anh em nào bị supersede', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [],
      });
      prisma.cuttingProposal.findMany.mockResolvedValue([]); // không anh em nào (mặc định)
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        totalBarsAll: null,
        totalWasteMm: null,
        wastePercentage: null,
        errorMessage: null,
        requestedAt: new Date(),
        completedAt: null,
        approvedAt: new Date(),
        ...productionOrderRelation(),
      });

      await service.approve('2', 'user-1');

      expect(prisma.cuttingProposal.updateMany).not.toHaveBeenCalled();
      expect(stockReservationsService.releaseByRef).not.toHaveBeenCalled();
    });

    it('CS1 19/11: phương án neo cả lệnh gộp (không ghim SKU) mà lệnh chưa duyệt -> không duyệt được', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: null,
        productionInvoiceId: 7n,
        status: CuttingProposalStatus.DRAFT,
        lines: [],
        items: [],
      });
      prisma.productionOrder.count.mockResolvedValue(0);
      await expect(service.approve('2', 'boss')).rejects.toThrow('0/2 SKU đã có lệnh');
      expect(prisma.cuttingProposal.update).not.toHaveBeenCalled();
    });

    it('phương án của đợt gộp chỉ supersede anh em CÙNG đợt, không quét mọi phương án gộp khác', async () => {
      prisma.productionOrder.count.mockResolvedValue(2); // CS1: lệnh đã duyệt hết
      // Regression: `where` cũ lọc thẳng `productionOrderId: proposal.productionOrderId`, mà
      // phương án của PI gộp luôn có trường đó = null -> Prisma dịch thành
      // `WHERE "productionOrderId" IS NULL`, khớp MỌI phương án gộp trong hệ thống. Duyệt nhóm A
      // đá bay phương án đang chờ của nhóm B (tái hiện thật bằng 2 đợt gộp độc lập chạy song song).
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: null,
        productionInvoiceId: 7n,
        status: CuttingProposalStatus.DRAFT,
        lines: [],
      });
      prisma.cuttingProposal.findMany.mockResolvedValue([]); // không anh em nào trong test này
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: null,
        productionInvoiceId: 7n,
        status: CuttingProposalStatus.APPROVED,
        totalBarsAll: null,
        totalWasteMm: null,
        wastePercentage: null,
        errorMessage: null,
        requestedAt: new Date(),
        completedAt: null,
        approvedAt: new Date(),
        productionOrder: null,
        productionInvoice: { code: 'PI-2026-015', items: [] },
      });

      await service.approve('2', 'user-1');

      // B4 Đợt 3b tách bước lọc "anh em" ra findMany() (cần biết id cụ thể để release giữ chỗ) -
      // regression này giờ nằm ở where của findMany(), không phải updateMany() nữa.
      expect(prisma.cuttingProposal.findMany).toHaveBeenCalledWith({
        where: {
          productionInvoiceId: 7n,
          id: { not: 2n },
          OR: replaceable,
        },
        select: { id: true },
      });
      // Điều kiện quyết định: KHÔNG được lọt `productionOrderId` vào where - đó chính là chỗ
      // biến bộ lọc thành "IS NULL" quét cả bảng.
      const findManyCall = prisma.cuttingProposal.findMany.mock.calls[0] as unknown as [
        { where: Record<string, unknown> },
      ];
      expect(findManyCall[0].where).not.toHaveProperty('productionOrderId');
    });

    describe('bảng cắt nhập lại cho lệnh đã có (29/12/2026)', () => {
      let cancelledSkus: number;

      beforeEach(() => {
        cancelledSkus = 0;
        prisma.productionOrder.count.mockResolvedValue(2);
        prisma.productionInvoiceItem.count.mockImplementation(
          ({ where }: { where: { cancelledAt?: unknown } }) =>
            Promise.resolve(where.cancelledAt ? cancelledSkus : 2),
        );
        prisma.productionInvoice.findUniqueOrThrow.mockResolvedValue({
          code: 'PI-2026-015',
          cutReimportAt: null,
          _count: { steelIssues: 0 },
        });
        prisma.workshop.findUnique.mockResolvedValue({ code: 'PHU_AN' });
        const imported = {
          id: 2n,
          source: 'IMPORT',
          productionOrderId: null,
          productionInvoiceId: 7n,
          productionInvoice: { code: 'PI-2026-015', items: [] },
          requestedAt: new Date(),
          lines: [],
          items: [],
        };
        prisma.cuttingProposal.findUnique.mockResolvedValue({
          ...imported,
          status: CuttingProposalStatus.DRAFT,
          productionInvoice: { items: [{ workshopId: 1n }] },
        });
        prisma.cuttingProposal.findMany.mockResolvedValue([{ id: 99n }]);
        prisma.cuttingProposal.update.mockResolvedValue({
          ...imported,
          status: CuttingProposalStatus.APPROVED,
        });
      });

      it('thay bảng đang dùng trong cùng lượt duyệt: bảng cũ bị thay TRƯỚC, không lúc nào có hai bảng', async () => {
        await service.approve('2', 'user-1', { lowerSignedOnDrop: true });

        expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith({
          where: { id: { in: [99n] } },
          data: { status: CuttingProposalStatus.SUPERSEDED },
        });
        expect(prisma.cuttingProposal.update).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id: 2n },
            data: expect.objectContaining({ status: CuttingProposalStatus.APPROVED }) as unknown,
          }),
        );
        const [replacedAt] = prisma.cuttingProposal.updateMany.mock.invocationCallOrder;
        const [approvedAt] = prisma.cuttingProposal.update.mock.invocationCallOrder;
        expect(replacedAt).toBeLessThan(approvedAt);
      });

      it('ERP còn đang tính cho lệnh: bỏ luôn lượt đó, tính xong không đè lên bảng vừa nhập', async () => {
        await service.approve('2', 'user-1', { lowerSignedOnDrop: true });

        const [{ where }] = prisma.cuttingProposal.findMany.mock.calls[0] as [
          { where: { OR: unknown[] } },
        ];
        expect(where.OR).toEqual([replaceable[0], { status: CuttingProposalStatus.CALCULATING }]);
      });

      it('dừng bộ giải của lượt vừa bị thay, không đụng lượt của lệnh khác', async () => {
        const { runningSolves } = service as unknown as {
          runningSolves: Map<string, AbortController>;
        };
        const [replaced, other] = [new AbortController(), new AbortController()];
        runningSolves.set('99', replaced).set('55', other);
        await service.approve('2', 'user-1', { lowerSignedOnDrop: true });
        expect([replaced.signal.aborted, other.signal.aborted]).toEqual([true, false]);
      });

      it('lệnh có phiếu xuất kho chờ ký: 409 kèm mã phiếu, huỷ phiếu xong duyệt lại được chứ không bỏ bảng', async () => {
        prisma.issueSlip.findMany.mockResolvedValue([{ code: 'XK-261229-001' }]);
        const error = await service.approve('2', 'user-1').catch((e: unknown) => e as Error);
        expect(error).toBeInstanceOf(ConflictException);
        expect(error).not.toBeInstanceOf(ImportOutdatedException);
        expect((error as Error).message).toContain('XK-261229-001');
        expect(prisma.cuttingProposal.updateMany).not.toHaveBeenCalled();
        expect(prisma.cuttingProposal.update).not.toHaveBeenCalled();
      });

      it.each([
        ['xưởng đang nhập từ tool', 'IMPORT', 'thống kê Phôi nhập lại bảng cắt'],
        ['xưởng đã về ERP tự tính', 'SOLVER', 'vào Cắt sắt bấm Tính lại'],
      ])('SKU bị huỷ sau khi nhập, %s: 409 đúng câu, bảng đang dùng giữ nguyên', async (...row) => {
        const [, source, hint] = row;
        cancelledSkus = 1;
        prisma.systemConfig.findUnique.mockResolvedValue({
          cutPlanSourceByWorkshop: { PHU_AN: source },
        });

        await expect(service.approve('2', 'user-1')).rejects.toThrow(hint);
        expect(prisma.cuttingProposal.updateMany).not.toHaveBeenCalled();
        expect(prisma.cuttingProposal.update).not.toHaveBeenCalled();
      });
    });

    describe('duyệt thay phương án đang dùng bằng bản ERP vừa tính lại (29/12/2026)', () => {
      const replan = { lowerSignedOnDrop: true, keepIfIssued: true };
      let steelIssues: number;

      beforeEach(() => {
        steelIssues = 0;
        prisma.productionOrder.count.mockResolvedValue(2);
        prisma.productionInvoice.findUniqueOrThrow.mockImplementation(() =>
          Promise.resolve({ code: 'PI-2026-015', _count: { steelIssues } }),
        );
        const recut = {
          id: 2n,
          source: 'SOLVER',
          productionOrderId: null,
          productionInvoiceId: 7n,
          requestedAt: new Date(),
          productionInvoice: { code: 'PI-2026-015', items: [] },
          lines: [],
          items: [],
        };
        prisma.cuttingProposal.findUnique.mockResolvedValue({
          ...recut,
          status: CuttingProposalStatus.DRAFT,
        });
        prisma.cuttingProposal.findMany.mockResolvedValue([{ id: 99n }]);
        prisma.cuttingProposal.update.mockResolvedValue({
          ...recut,
          status: CuttingProposalStatus.APPROVED,
        });
      });

      it('chưa xuất sắt: thay phương án cũ', async () => {
        await service.approve('2', 'user-1', replan);
        expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith({
          where: { id: { in: [99n] } },
          data: { status: CuttingProposalStatus.SUPERSEDED },
        });
      });

      it('thủ kho xuất sắt trong lúc đang tính: xét SAU khoá dòng lệnh, giữ phương án cũ', async () => {
        steelIssues = 1;
        await expect(service.approve('2', 'user-1', replan)).rejects.toThrow(
          'lệnh đã xuất sắt trong lúc đang tính',
        );
        const lockedAt = (prisma.$executeRaw.mock.calls as [TemplateStringsArray][]).findIndex(
          ([sql]) => sql.join('').includes('FOR NO KEY UPDATE'),
        );
        expect(prisma.$executeRaw.mock.invocationCallOrder[lockedAt]).toBeLessThan(
          prisma.productionInvoice.findUniqueOrThrow.mock.invocationCallOrder[0],
        );
        expect(prisma.cuttingProposal.updateMany).not.toHaveBeenCalled();
        expect(prisma.cuttingProposal.update).not.toHaveBeenCalled();
      });

      it('duyệt thường không xét: lệnh cắt riêng có SKU đã xuất sắt vẫn duyệt được phương án SKU sau', async () => {
        steelIssues = 1;
        await expect(service.approve('2', 'user-1')).resolves.toBeDefined();
      });
    });

    it('không supersede gì cả khi phương án không neo vào PO lẫn PI (dữ liệu hỏng, thà bỏ qua còn hơn quét cả bảng)', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: null,
        productionInvoiceId: null,
        status: CuttingProposalStatus.DRAFT,
        lines: [],
      });
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: null,
        productionInvoiceId: null,
        status: CuttingProposalStatus.APPROVED,
        productionOrder: null,
        productionInvoice: null,
      });

      await service.approve('2', 'user-1');

      expect(prisma.cuttingProposal.updateMany).not.toHaveBeenCalled();
    });

    it('copy bestStockLengthMm của dòng vào PurchaseProposalItem.stockLengthMm (2026-08-26, Mua hàng cần biết đặt cây dài bao nhiêu, nhất là cỡ scan khác 6000mm)', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [{ materialId: 30n, feasible: true, totalBars: 72, bestStockLengthMm: 5900 }],
      });
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        ...productionOrderRelation(),
      });
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
      ]);

      await service.approve('2', 'user-1');

      expect(prisma.purchaseProposal.create).toHaveBeenCalledWith({
        data: {
          cuttingProposalId: 2n,
          warehouseCode: 'phoi-son-han',
          // status/purchasedAt do tính năng "duyệt riêng từng người mua hàng" (2026-08-25, item-
          // level status) gắn thêm cho MỌI item khi tạo mới - không liên quan gì stockLengthMm,
          // chỉ khẳng định field đó vẫn chảy qua đúng (spread `...it` trong service).
          items: {
            create: [
              {
                materialId: 30n,
                buyQty: 72,
                actualStock: 0,
                requiredQty: 72,
                stockLengthMm: 5900,
                status: 'NEW',
                purchasedAt: undefined,
              },
            ],
          },
        },
      });
    });

    it('auto-creates a PurchaseProposal for feasible lines with bars to buy, no stock on hand (Phase 8)', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [
          { materialId: 30n, feasible: true, totalBars: 8 },
          { materialId: 31n, feasible: true, totalBars: 0 },
          { materialId: 32n, feasible: false, totalBars: 5 },
          { materialId: 33n, feasible: true, totalBars: null },
        ],
      });
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        ...productionOrderRelation(),
      });
      // $queryRaw mặc định (beforeEach) trả tồn = 0 -> buyQty giữ nguyên = totalBars.
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
      ]);

      await service.approve('2', 'user-1');

      expect(prisma.purchaseProposal.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          cuttingProposalId: 2n,
          warehouseCode: 'phoi-son-han',
          items: {
            create: [
              expect.objectContaining({
                materialId: 30n,
                buyQty: 8,
                actualStock: 0,
                status: 'NEW',
                purchasedAt: undefined,
              }),
            ],
          },
        }) as unknown,
      });
      // Không có gì để giữ chỗ (consumeQty=0) -> không gọi reserve().
      expect(stockReservationsService.reserve).not.toHaveBeenCalled();
    });

    // Phase 3a, mục 7.4 changelog 2026-09-25/26 - notifyPurchaseProposalCreated() (util dùng
    // chung, best-effort) đọc lại proposal SAU KHI approve() đã commit.
    it('emit PURCHASE_PROPOSAL_CREATED sau khi tạo PurchaseProposal mới, khi rollup còn cần Mua hàng xử lý', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [{ materialId: 30n, feasible: true, totalBars: 8 }],
      });
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        ...productionOrderRelation(),
      });
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
      ]);
      prisma.purchaseProposal.create.mockResolvedValue({ id: 900n });
      prisma.purchaseProposal.findUnique.mockResolvedValue({
        id: 900n,
        status: PurchaseProposalStatus.NEW,
        productionInvoice: null,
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

      await service.approve('2', 'user-1');

      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PURCHASE_PROPOSAL_CREATED',
        expect.objectContaining({
          entityId: '900',
          actorId: 'user-1',
          dedupeKey: 'PURCHASE_PROPOSAL_CREATED:900',
          params: expect.objectContaining({ count: 1 }) as unknown,
        }),
      );
    });

    it('giữ chỗ tự động (B4 Đợt 2): đủ tồn thì buyQty=0 và giữ chỗ đúng số lượng (Phase 8.1)', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [{ materialId: 30n, feasible: true, totalBars: 8 }],
      });
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        ...productionOrderRelation(),
      });
      stockQty = 20; // tồn 20 >= nhu cầu 8
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
      ]);
      // Dòng duy nhất của đề xuất được tạo thẳng PURCHASED (buyQty=0) -> rollup do
      // recomputeProposalStatus() suy ra cũng phải là PURCHASED.
      prisma.purchaseProposalItem.findMany.mockResolvedValueOnce([
        { status: PurchaseProposalStatus.PURCHASED },
      ]);

      await service.approve('2', 'user-1');

      // Mọi dòng buyQty=0 (tồn đã đủ, không có gì để mua) -> tạo thẳng PURCHASED, không phải NEW -
      // nếu không đề xuất sẽ kẹt vĩnh viễn ở PURCHASING vì cờ "mọi item đã nhận đủ" chỉ được kiểm
      // tra bên trong receiveItem(), không bao giờ được gọi khi chẳng có gì cần nhận
      // (D.p7-zero-buyqty-stuck, phát hiện qua e2e/golden-path.spec.ts). Từ khi state machine
      // chuyển xuống cấp item, status/purchasedAt PURCHASED nằm trên ITEM (items.create[0]),
      // còn status cấp cha là giá trị ROLLUP ghi bằng 1 lệnh update() riêng (recomputeProposalStatus).
      expect(prisma.purchaseProposal.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          cuttingProposalId: 2n,
          warehouseCode: 'phoi-son-han',
          items: {
            create: [
              expect.objectContaining({
                materialId: 30n,
                buyQty: 0,
                actualStock: 20,
                status: 'PURCHASED',
                purchasedAt: expect.any(Date) as Date,
              }),
            ],
          },
        }) as unknown,
      });
      expect(prisma.purchaseProposal.update).toHaveBeenCalledWith({
        where: { id: 900n },
        data: { status: 'PURCHASED' },
      });
      // Tham số thứ 2 là `tx` của chính transaction duyệt (Lỗ 5) - giữ chỗ PHẢI nằm trong đó,
      // nếu không thì khoá stock_quant ở trên nhả trước khi số dư kịp đổi. Khẳng định nó tồn tại
      // thay vì so khớp nguyên đối tượng tx (là chính prisma mock, không có giá trị kiểm chứng).
      // B4 Đợt 2: KHÔNG còn gọi stockLedgerService.postEntry() ở approve() nữa - chỉ giữ chỗ,
      // tồn vật lý chỉ giảm thật lúc SteelIssuesService.create() (xem file spec đó).
      expect(stockReservationsService.reserve).toHaveBeenCalledWith(
        {
          warehouseId: 800n,
          materialId: 30n,
          qty: 8,
          refType: 'CUTTING_PROPOSAL',
          refId: '2',
          productionInvoiceId: undefined,
          createdById: 'user-1',
          stockLengthMm: 0,
          lengthKeyed: false,
        },
        expect.anything(),
      );
    });

    // 2026-09-05: tồn kho sắt giờ phân theo chiều dài (stockLengthMm) - khoá/đọc stock_quant lúc
    // duyệt PHẢI lọc đúng bucket của dòng đang xét (bestStockLengthMm), không cộng lẫn tồn của
    // chiều dài khác vào "available". reserve() cũng phải ghi lại đúng chiều dài đó.
    it('lọc đúng bucket chiều dài khi khoá stock_quant + tính available, ghi lại lên StockReservation', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [{ materialId: 30n, feasible: true, totalBars: 8, bestStockLengthMm: 5900 }],
      });
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        ...productionOrderRelation(),
      });
      stockQty = 20;
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
      ]);
      prisma.purchaseProposalItem.findMany.mockResolvedValueOnce([
        { status: PurchaseProposalStatus.PURCHASED },
      ]);

      await service.approve('2', 'user-1');

      const stockQuantCalls = (prisma.$queryRaw.mock.calls as [TemplateStringsArray][]).filter(
        ([strings]) => Array.isArray(strings) && strings.join('').includes('stock_quant'),
      );
      expect(stockQuantCalls.length).toBeGreaterThan(0);
      for (const [, ...values] of stockQuantCalls) {
        expect(values).toContain(5900);
      }
      // C2 16/11: chỉ đọc ô quy cách rỗng (1 dòng duy nhất), không lấy bừa 1 trong nhiều dòng khác quy cách.
      for (const [strings] of stockQuantCalls) {
        expect(strings.join('')).toContain(`"spec" = ''`);
      }
      expect(stockReservationsService.getAvailableQty).toHaveBeenCalledWith(
        expect.anything(),
        800n,
        30n,
        20,
        5900,
      );
      expect(stockReservationsService.reserve).toHaveBeenCalledWith(
        expect.objectContaining({ stockLengthMm: 5900 }),
        expect.anything(),
      );
    });

    describe('CS2 20/11: cây lẻ kho Phôi + cây chiều dài mua trong cùng 1 dòng', () => {
      const setup = (availableByLength: Record<number, number>) => {
        prisma.cuttingProposal.findUnique.mockResolvedValue({
          id: 2n,
          productionOrderId: 1n,
          status: CuttingProposalStatus.DRAFT,
          lines: [
            { id: 9n, materialId: 30n, feasible: true, totalBars: 4, bestStockLengthMm: 6000 },
          ],
        });
        prisma.cuttingProposal.update.mockResolvedValue({
          id: 2n,
          productionOrderId: 1n,
          status: CuttingProposalStatus.APPROVED,
          ...productionOrderRelation(),
        });
        prisma.cuttingProposalPattern.findMany.mockResolvedValue([
          { lineId: 9n, stockLengthMm: 5800, barCount: 1 },
          { lineId: 9n, stockLengthMm: 6000, barCount: 3 },
        ]);
        prisma.material.findMany.mockResolvedValue([
          { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
        ]);
        stockQty = 5;
        stockReservationsService.getAvailableQty.mockImplementation(
          (_tx: unknown, _w: unknown, _m: unknown, _onHand: number, len: number) =>
            Promise.resolve(availableByLength[len] ?? 0),
        );
      };

      it('giữ chỗ cây lẻ đúng chiều dài, chỉ MUA phần cây chiều dài mua (không mua cây lẻ)', async () => {
        setup({ 5800: 1, 6000: 0 });

        await service.approve('2', 'user-1');

        expect(prisma.purchaseProposal.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            items: {
              create: [
                expect.objectContaining({ materialId: 30n, buyQty: 3, stockLengthMm: 6000 }),
              ],
            },
          }) as unknown,
        });
        expect(stockReservationsService.reserve).toHaveBeenCalledTimes(1);
        expect(stockReservationsService.reserve).toHaveBeenCalledWith(
          expect.objectContaining({ qty: 1, stockLengthMm: 5800, warehouseId: 800n }),
          expect.anything(),
        );
        expect(prisma.cuttingProposalLine.update).toHaveBeenCalledWith({
          where: { id: 9n },
          data: { buyBars: 3 },
        });
      });

      it('có tồn chiều dài mua: giữ chỗ cả 2 chiều dài, mua phần còn thiếu', async () => {
        setup({ 5800: 1, 6000: 2 });

        await service.approve('2', 'user-1');

        expect(stockReservationsService.reserve).toHaveBeenCalledWith(
          expect.objectContaining({ qty: 1, stockLengthMm: 5800 }),
          expect.anything(),
        );
        expect(stockReservationsService.reserve).toHaveBeenCalledWith(
          expect.objectContaining({ qty: 2, stockLengthMm: 6000 }),
          expect.anything(),
        );
        expect(prisma.cuttingProposalLine.update).toHaveBeenCalledWith({
          where: { id: 9n },
          data: { buyBars: 1 },
        });
      });

      it('cây lẻ đã bị lệnh khác giữ mất trước lúc duyệt -> 409 bảo Tính lại, không mua bù cây lẻ, không ghi gì', async () => {
        setup({ 5800: 0, 6000: 0 });

        const err = await service.approve('2', 'user-1').catch((e: Error) => e);

        expect(err).toBeInstanceOf(ConflictException);
        expect((err as Error).message).toContain('cây lẻ 5800 mm');
        expect((err as Error).message).toContain('Tính lại');
        expect(stockReservationsService.reserve).not.toHaveBeenCalled();
        expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
      });

      // 29/12/2026: nhập lại bảng đổi cây mua, cây dài cũ lệnh đã mua về thành cây lẻ của bảng mới.
      describe('cây lẻ là cây lệnh đã mua, đang giữ cho chính lệnh', () => {
        const heldFor = (rows: { held: number; consumed?: number; warehouseId?: bigint }[]) =>
          prisma.stockReservation.findMany.mockImplementation(
            (args: { where?: { stockLengthMm?: unknown } }) =>
              Promise.resolve(
                args?.where?.stockLengthMm === 5800
                  ? rows.map((r) => ({
                      status: 'ACTIVE',
                      warehouseId: r.warehouseId ?? 800n,
                      quantity: { toNumber: () => r.held + (r.consumed ?? 0) },
                      consumedQty: { toNumber: () => r.consumed ?? 0 },
                    }))
                  : [],
              ),
          );
        beforeEach(() => {
          setup({});
          mockExistingPurchaseItems([]);
          prisma.productionOrder.findUniqueOrThrow.mockResolvedValue({
            productionInvoiceItem: { productionInvoiceId: 50n },
          });
          prisma.cuttingProposalLine.findMany.mockImplementation(
            (args: { select?: Record<string, unknown> }) =>
              Promise.resolve(
                args?.select?.patterns
                  ? [
                      {
                        bestStockLengthMm: 6000,
                        totalBars: 4,
                        patterns: [
                          { stockLengthMm: 5800, barCount: 1 },
                          { stockLengthMm: 6000, barCount: 3 },
                        ],
                      },
                    ]
                  : [],
              ),
          );
        });
        const usableForInvoice = (usable: number) =>
          stockReservationsService.getAvailableQty.mockImplementation(
            (...args: [unknown, unknown, unknown, number, number, bigint?]) =>
              Promise.resolve(args[4] === 5800 && args[5] === 50n ? usable : 0),
          );

        it('đang giữ đủ: duyệt được, không giữ thêm', async () => {
          usableForInvoice(1);
          heldFor([{ held: 1 }]);
          await service.approve('2', 'user-1');
          expect(stockReservationsService.reserve).not.toHaveBeenCalled();
          expect(prisma.cuttingProposalLine.update).toHaveBeenCalledWith({
            where: { id: 9n },
            data: { buyBars: 3 },
          });
        });

        it('hàng còn ở kho xưởng cũ thì không tính là đang giữ ở kho này', async () => {
          usableForInvoice(1);
          heldFor([{ held: 1, warehouseId: 801n }]);
          await service.approve('2', 'user-1');
          expect(stockReservationsService.reserve).toHaveBeenCalledWith(
            expect.objectContaining({ qty: 1, stockLengthMm: 5800, warehouseId: 800n }),
            expect.anything(),
          );
        });

        it('đã xuất đủ cây lẻ thì không đòi thêm ở kho', async () => {
          usableForInvoice(0);
          heldFor([{ held: 0, consumed: 1 }]);
          await service.approve('2', 'user-1');
          expect(stockReservationsService.reserve).not.toHaveBeenCalled();
        });
      });
    });

    it('giữ chỗ tự động (B4 Đợt 2): thiếu 1 phần thì split đúng giữa tồn giữ chỗ và buyQty (Phase 8.1)', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [{ materialId: 30n, feasible: true, totalBars: 8 }],
      });
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        ...productionOrderRelation(),
      });
      stockQty = 3; // tồn 3 < nhu cầu 8 -> thiếu 5
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
      ]);

      await service.approve('2', 'user-1');

      expect(prisma.purchaseProposal.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          cuttingProposalId: 2n,
          warehouseCode: 'phoi-son-han',
          items: {
            create: [
              expect.objectContaining({
                materialId: 30n,
                buyQty: 5,
                actualStock: 3,
                status: 'NEW',
                purchasedAt: undefined,
              }),
            ],
          },
        }) as unknown,
      });
      expect(stockReservationsService.reserve).toHaveBeenCalledWith(
        expect.objectContaining({ qty: 3, refType: 'CUTTING_PROPOSAL' }),
        expect.anything(),
      );
    });

    it('does not create a PurchaseProposal when no line has bars to buy', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [{ materialId: 30n, feasible: true, totalBars: 0 }],
      });
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        ...productionOrderRelation(),
      });

      await service.approve('2', 'user-1');

      expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
    });

    // ── L1 (2026-08-26) + số mua sắt 04/12/2026: buyQty TÍNH LẠI TOÀN PHẦN theo từng cây ─────
    //
    // D.p13-merge-overwrites-buyqty: khi gộp vào 1 PurchaseProposal đã có sẵn (do phương án cắt của
    // 1 SKU KHÁC trong cùng PI tạo trước), code cũ phải ĐOÁN nên cộng dồn hay thay thế - sai CẢ HAI
    // CHIỀU từ nguồn thứ 2 trở đi. Nay tính lại từ nguồn gốc (loadSteelNetRequirement): nhu cầu = Σ số
    // cây chiều dài mua của mọi phương án APPROVED của PI, trừ đã xuất / đang giữ / đang về (dòng đã ký
    // PURCHASING) / tồn tự do. Test dựng từng thành phần qua mockGrossLines / mockReservations /
    // mockExistingPurchaseItems; ca end-to-end trên DB thật ở test/integration/so-mua-sat-tai-hien-0412.
    //
    // Helper: phân nhánh theo `select` thay vì theo thứ tự gọi - cuttingProposalLine.findMany được
    // dùng bởi CẢ findConflictingStockLengthReason (L7, chọn bestStockLengthMm) LẪN
    // loadSteelNetRequirement (chọn patterns), bám thứ tự sẽ vỡ khi code đổi.
    /** `buyBars` ở đây = số cây chiều dài mua của từng phương án APPROVED (kể cả phương án đang duyệt). */
    const mockGrossLines = (
      lines: { materialId: bigint; buyBars: number }[],
      lengthMm: number | null = null,
    ) => {
      prisma.cuttingProposalLine.findMany.mockImplementation(
        (args: { select?: Record<string, unknown> }) =>
          Promise.resolve(
            args?.select?.patterns
              ? lines.map((l) => ({
                  bestStockLengthMm: lengthMm,
                  totalBars: l.buyBars,
                  patterns: [],
                }))
              : [],
          ),
      );
    };
    /** Giữ chỗ của PI: `consumed` = đã xuất, `held` = còn giữ (ACTIVE, đúng kho + chiều dài mua). */
    const mockReservations = (
      rows: {
        lengthMm: number;
        held?: number;
        consumed?: number;
        /** Kho của dòng giữ chỗ (mặc định kho đang tính 800). */
        warehouseId?: bigint;
      }[],
    ) => {
      prisma.stockReservation.findMany.mockResolvedValue(
        rows.map((r) => ({
          status: 'ACTIVE',
          warehouseId: r.warehouseId ?? 800n,
          stockLengthMm: r.lengthMm,
          quantity: { toNumber: () => (r.held ?? 0) + (r.consumed ?? 0) },
          consumedQty: { toNumber: () => r.consumed ?? 0 },
        })),
      );
    };
    /** Dòng đề xuất mua đã tồn tại của PI - nguồn tính "đang về" (chỉ dòng PURCHASING, như câu truy vấn thật lọc). */
    const mockExistingPurchaseItems = (
      items: {
        id?: bigint;
        materialId: bigint;
        status: PurchaseProposalStatus;
        buyQty: number;
        orderQty?: number | null;
        receivedQty: number;
        stockLengthMm?: number;
      }[],
    ) => {
      prisma.purchaseProposalItem.findMany.mockImplementation(
        (args: { where?: { materialId?: unknown; status?: unknown } }) =>
          Promise.resolve(
            // recomputeProposalStatus() cũng gọi findMany nhưng chỉ lọc theo proposalId (không có
            // materialId) và chỉ đọc status - trả nguyên list cho cả 2, vô hại.
            args?.where?.materialId
              ? items
                  .filter((i) => !args.where?.status || i.status === args.where.status)
                  .map((i) => ({
                    id: i.id ?? 5000n,
                    materialId: i.materialId,
                    status: i.status,
                    buyQty: { toNumber: () => i.buyQty },
                    orderQty: i.orderQty == null ? null : { toNumber: () => i.orderQty as number },
                    receivedQty: { toNumber: () => i.receivedQty },
                    stockLengthMm: i.stockLengthMm ?? null,
                  }))
              : [{ status: 'NEW' }],
          ),
      );
    };
    /**
     * Đề xuất mua còn mở của PI (MH3, 16/11/2026): approve() tìm qua findOpenProposalForRecompute() -
     * lần 1 chỉ lấy id, khoá `purchase-proposal-mutate:<id>`, lần 2 đọc lại kèm dòng SAU khoá.
     * `beforeLock` = kết quả lần 1 (mặc định chỉ có id).
     */
    const mockOpenPurchaseProposal = (
      afterLock: { id: bigint; [key: string]: unknown },
      beforeLock: unknown = { id: afterLock.id },
    ) => {
      prisma.purchaseProposal.findFirst
        .mockResolvedValueOnce(beforeLock)
        .mockResolvedValueOnce(afterLock);
    };

    it('L1: 2 SKU khác nhau dùng chung 1 loại sắt - buyQty = TỔNG nhu cầu cả 2, không ghi đè mất SKU kia', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [{ id: 77n, materialId: 30n, feasible: true, totalBars: 8 }],
      });
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        ...productionOrderRelation(),
      });
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
      ]);
      // SKU B thuộc PI-50 (cùng PI với SKU A, nhưng KHÔNG gộp cắt - mỗi SKU tự có ProductionOrder).
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce({
        productionInvoiceItem: { productionInvoiceId: 50n },
      });
      // Nhu cầu gộp của PI-50 cho sắt 30n: SKU A đóng góp 20 + SKU B (đang duyệt) đóng góp 8.
      mockGrossLines([
        { materialId: 30n, buyBars: 20 },
        { materialId: 30n, buyBars: 8 },
      ]);
      // Dòng kế hoạch còn NEW (chưa ai báo giá) -> KHÔNG tính là nguồn đã chốt.
      mockExistingPurchaseItems([
        { materialId: 30n, status: PurchaseProposalStatus.NEW, buyQty: 20, receivedQty: 0 },
      ]);
      mockOpenPurchaseProposal({
        id: 900n,
        items: [{ id: 5000n, materialId: 30n, status: PurchaseProposalStatus.NEW }],
      });

      await service.approve('2', 'user-1');

      // 20 (SKU A) + 8 (SKU B) = 28. Code cũ ghi đè thẳng 8, làm mất 20 cây của SKU A.
      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
        where: { id: 5000n },
        data: expect.objectContaining({ buyQty: 28 }) as unknown,
      });
    });

    it('L1: "Tính lại" cùng 1 SKU - phương án cũ đã SUPERSEDED nên rơi khỏi nhu cầu gộp, không cộng đúp', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        // Tính lại: totalBars mới = 8 (VD tồn/định mức đổi so với lần tính trước).
        lines: [{ id: 77n, materialId: 30n, feasible: true, totalBars: 8 }],
      });
      // Phương án CŨ (id=77n, cùng anchor productionOrderId=1n) bị chính lượt duyệt này supersede.
      prisma.cuttingProposal.findMany.mockResolvedValueOnce([{ id: 77n }]);
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        ...productionOrderRelation(),
      });
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
      ]);
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce({
        productionInvoiceItem: { productionInvoiceId: 50n },
      });
      // Truy vấn nhu cầu gộp lọc status=APPROVED, mà phương án cũ vừa bị đánh SUPERSEDED ở TRÊN -
      // nên chỉ còn đóng góp 8 của chính lượt duyệt này. KHÔNG cần heuristic nào để "biết" điều đó.
      mockGrossLines([{ materialId: 30n, buyBars: 8 }]);
      mockExistingPurchaseItems([
        { materialId: 30n, status: PurchaseProposalStatus.NEW, buyQty: 20, receivedQty: 0 },
      ]);
      mockOpenPurchaseProposal({
        id: 900n,
        cuttingProposalId: 77n,
        items: [{ id: 5000n, materialId: 30n, status: PurchaseProposalStatus.NEW }],
      });

      await service.approve('2', 'user-1');

      // 8 (số mới tính lại) - không phải 20+8=28: 20 là số CŨ của ĐÚNG SKU này, đã lỗi thời.
      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
        where: { id: 5000n },
        data: expect.objectContaining({ buyQty: 8 }) as unknown,
      });
    });

    // Ca mà heuristic cũ KHÔNG THỂ làm đúng ở bất kỳ nhánh nào (xem rà soát 2026-08-26): dòng đã có
    // đóng góp từ 2 SKU, rồi 1 trong 2 tính lại. Cộng dồn -> đếm 2 lần phần của chính nó; thay thế
    // -> xoá mất phần của SKU kia. Netting cho ra đúng số mà không phải chọn nhánh nào cả.
    it('L1: tính lại SKU A khi dòng đã gồm cả A và B - ra đúng tổng mới, không đếm đúp cũng không mất B', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [{ id: 77n, materialId: 30n, feasible: true, totalBars: 12 }],
      });
      // Phương án CŨ của chính SKU A bị supersede - đóng góp cũ (20) rơi khỏi nhu cầu gộp.
      prisma.cuttingProposal.findMany.mockResolvedValueOnce([{ id: 88n }]);
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        ...productionOrderRelation(),
      });
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
      ]);
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce({
        productionInvoiceItem: { productionInvoiceId: 50n },
      });
      // Còn hiệu lực sau supersede: SKU B giữ nguyên 15, SKU A vừa tính lại còn 12.
      mockGrossLines([
        { materialId: 30n, buyBars: 15 },
        { materialId: 30n, buyBars: 12 },
      ]);
      // Dòng NEW đang mang 35 (= 20 của A cũ + 15 của B) - con số đã lỗi thời.
      mockExistingPurchaseItems([
        { materialId: 30n, status: PurchaseProposalStatus.NEW, buyQty: 35, receivedQty: 0 },
      ]);
      mockOpenPurchaseProposal({
        id: 900n,
        cuttingProposalId: 88n,
        items: [{ id: 5000n, materialId: 30n, status: PurchaseProposalStatus.NEW }],
      });

      await service.approve('2', 'user-1');

      // 15 (B) + 12 (A tính lại) = 27. Heuristic cũ: cộng dồn -> 35+12=47 (đếm đúp A), thay thế ->
      // 12 (mất trắng 15 của B). Cả hai đều sai.
      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
        where: { id: 5000n },
        data: expect.objectContaining({ buyQty: 27 }) as unknown,
      });
    });

    // Ranh giới planned-order / firmed-order (nghiệp vụ 07/11): dòng Giám đốc ĐÃ KÝ (PURCHASING) là
    // NGUỒN CUNG ĐÃ CHỐT - không được sửa số dưới chân họ, chỉ phần CHÊNH mới thành đơn kế hoạch.
    it('L1: phần đã KÝ (PURCHASING) được trừ khỏi nhu cầu - chỉ tách dòng kế hoạch cho phần chênh', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [
          { id: 77n, materialId: 30n, feasible: true, totalBars: 8, bestStockLengthMm: 5900 },
        ],
      });
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        ...productionOrderRelation(),
      });
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
      ]);
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce({
        productionInvoiceItem: { productionInvoiceId: 50n },
      });
      mockGrossLines([{ materialId: 30n, buyBars: 30 }], 5900);
      // 20 cây đã được Giám đốc ký - coi là nguồn cung đã có.
      mockExistingPurchaseItems([
        { materialId: 30n, status: PurchaseProposalStatus.PURCHASING, buyQty: 20, receivedQty: 0 },
      ]);
      mockOpenPurchaseProposal({
        id: 900n,
        items: [{ id: 5000n, materialId: 30n, status: PurchaseProposalStatus.PURCHASING }],
      });

      await service.approve('2', 'user-1');

      // Dòng PURCHASING KHÔNG bị đụng tới...
      expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
      // ...và phần chênh 30−20=10 thành dòng kế hoạch MỚI, mang theo đúng cỡ cây.
      expect(prisma.purchaseProposalItem.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          proposalId: 900n,
          materialId: 30n,
          buyQty: 10,
          stockLengthMm: 5900,
          status: PurchaseProposalStatus.NEW,
        }) as unknown,
      });
    });

    // MH3 (rà soát 14/11/2026): lượt duyệt khoá đề xuất mua bằng khoá ký đơn ở ĐẦU transaction rồi
    // ghi theo dòng đọc lại SAU khoá - không đè số lên dòng Giám đốc vừa ký.
    describe('MH3: khoá đề xuất mua trước khoá tồn', () => {
      const setupPiApprove = () => {
        prisma.cuttingProposal.findUnique.mockResolvedValue({
          id: 2n,
          productionOrderId: 1n,
          status: CuttingProposalStatus.DRAFT,
          lines: [
            { id: 77n, materialId: 30n, feasible: true, totalBars: 8, bestStockLengthMm: 5900 },
          ],
        });
        prisma.cuttingProposal.update.mockResolvedValue({
          id: 2n,
          productionOrderId: 1n,
          status: CuttingProposalStatus.APPROVED,
          ...productionOrderRelation(),
        });
        prisma.material.findMany.mockResolvedValue([
          { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
        ]);
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce({
          productionInvoiceItem: { productionInvoiceId: 50n },
        });
        mockGrossLines([{ materialId: 30n, buyBars: 30 }], 5900);
      };

      it('khoá merge rồi mutate trước khoá dòng phương án và stock_quant, ghi theo dòng đọc sau khoá', async () => {
        setupPiApprove();
        // Giám đốc vừa ký dòng 5000 (20 cây) ngay trước khi lượt duyệt lấy được khoá.
        mockExistingPurchaseItems([
          {
            materialId: 30n,
            status: PurchaseProposalStatus.PURCHASING,
            buyQty: 20,
            receivedQty: 0,
          },
        ]);
        mockOpenPurchaseProposal(
          {
            id: 900n,
            status: PurchaseProposalStatus.PURCHASING,
            items: [{ id: 5000n, materialId: 30n, status: PurchaseProposalStatus.PURCHASING }],
          },
          // Ảnh đọc TRƯỚC khoá, dòng còn NEW: ghi theo ảnh này là đè số lên dòng vừa ký (lỗi MH3).
          { id: 900n, items: [{ id: 5000n, materialId: 30n, status: PurchaseProposalStatus.NEW }] },
        );

        await service.approve('2', 'user-1');

        const lockKeys = (prisma.$executeRaw.mock.calls as unknown[][]).map((c) => c[1]);
        // 26/12/2026: sau khoá mua là khoá dòng lệnh (50), trước mọi khoá còn lại - cùng thứ tự với đổi xưởng và xuất sắt.
        expect(lockKeys).toEqual([
          'purchase-proposal-merge:50',
          'purchase-proposal-mutate:900',
          50n,
        ]);
        const mutateOrder = prisma.$executeRaw.mock.invocationCallOrder[2];
        const sqlOrder = (table: string) => {
          const calls = prisma.$queryRaw.mock.calls as [TemplateStringsArray][];
          const i = calls.findIndex(([s]) => Array.isArray(s) && s.join('').includes(table));
          return prisma.$queryRaw.mock.invocationCallOrder[i];
        };
        expect(mutateOrder).toBeLessThan(sqlOrder('"cutting_proposals"'));
        expect(mutateOrder).toBeLessThan(sqlOrder('"stock_quant"'));
        // Dòng đã ký giữ nguyên; phần chênh 30 − 20 = 10 thành dòng kế hoạch mới.
        expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
        expect(prisma.purchaseProposalItem.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            proposalId: 900n,
            materialId: 30n,
            buyQty: 10,
            status: PurchaseProposalStatus.NEW,
          }) as unknown,
        });
      });

      it('đề xuất vừa đóng hẳn trước khi kịp khoá - tạo đề xuất mới, không ghi vào đề xuất đã đóng', async () => {
        setupPiApprove();
        // Dòng cuối của đề xuất #900 vừa nhận đủ 20 cây -> #900 thành PURCHASED; 20 cây đó nằm ở giữ chỗ của lệnh.
        mockReservations([{ lengthMm: 5900, held: 20 }]);
        mockExistingPurchaseItems([
          {
            materialId: 30n,
            status: PurchaseProposalStatus.PURCHASED,
            buyQty: 20,
            receivedQty: 20,
          },
        ]);
        mockOpenPurchaseProposal({
          id: 900n,
          status: PurchaseProposalStatus.PURCHASED,
          items: [{ id: 5000n, materialId: 30n, status: PurchaseProposalStatus.PURCHASED }],
        });
        prisma.purchaseProposal.create.mockResolvedValueOnce({ id: 901n });

        await service.approve('2', 'user-1');

        expect(prisma.purchaseProposal.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            productionInvoiceId: 50n,
            items: {
              create: [
                expect.objectContaining({
                  materialId: 30n,
                  buyQty: 10,
                  status: PurchaseProposalStatus.NEW,
                }),
              ],
            },
          }) as unknown,
        });
        expect(prisma.purchaseProposalItem.create).not.toHaveBeenCalled();
        expect(prisma.purchaseProposal.update).not.toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 900n } }),
        );
      });
    });

    // Nghiệp vụ chốt 07/11: ranh giới "đã ký" - dòng QUOTING/SUBMITTED là CHƯA ký nên ghi đè được; nhu cầu giảm thì bỏ
    // số mua người mua đã tăng (orderQty) và báo nhập lại; nhu cầu tụt dưới số đã ký thì báo Giám đốc + người mua.
    describe('tính lại khi nhu cầu giảm (nghiệp vụ 07/11)', () => {
      const setupApprove = async (opts: {
        gross: number;
        /** Hàng đã nhận còn giữ cho lệnh (creditPool) - nơi đếm phần PURCHASED. */
        heldOfLine?: number;
        existing: {
          status: PurchaseProposalStatus;
          buyQty: number;
          orderQty?: number | null;
          receivedQty?: number;
          stockLengthMm?: number;
        }[];
        proposalItems: {
          id: bigint;
          status: PurchaseProposalStatus;
          buyQty: number;
          orderQty?: number | null;
          receivedQty?: number;
          /** Lỗi C: dòng mua gộp tồn chung (chốt) cùng vật tư sắt phi. */
          sharedPool?: boolean;
          stockLengthMm?: number | null;
          materialId?: bigint;
          supplierOrderId?: bigint;
        }[];
        /** Đổi mock sau khi dựng xong, ngay trước approve(). */
        before?: () => void;
        approveOpts?: { lowerSignedOnDrop?: boolean };
      }) => {
        prisma.cuttingProposal.findUnique.mockResolvedValue({
          id: 2n,
          productionOrderId: 1n,
          status: CuttingProposalStatus.DRAFT,
          lines: [
            { id: 77n, materialId: 30n, feasible: true, totalBars: 8, bestStockLengthMm: 5900 },
          ],
        });
        prisma.cuttingProposal.update.mockResolvedValue({
          id: 2n,
          productionOrderId: 1n,
          status: CuttingProposalStatus.APPROVED,
          ...productionOrderRelation(),
        });
        prisma.material.findMany.mockResolvedValue([
          { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
        ]);
        (prisma.material as unknown as { findUnique: jest.Mock }).findUnique = jest
          .fn()
          .mockResolvedValue({ code: 'SAT-30', unit: 'cây', buyerId: 'u-buyer' });
        prisma.productionInvoice.findUnique.mockResolvedValue({ id: 50n, code: 'PI-2026-009' });
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce({
          productionInvoiceItem: { productionInvoiceId: 50n },
        });
        mockGrossLines([{ materialId: 30n, buyBars: opts.gross }], 5900);
        if (opts.heldOfLine) mockReservations([{ lengthMm: 5900, held: opts.heldOfLine }]);
        mockExistingPurchaseItems(
          opts.existing.map((e, i) => ({
            id: 5000n + BigInt(i),
            materialId: 30n,
            receivedQty: 0,
            ...e,
          })),
        );
        mockOpenPurchaseProposal({
          id: 900n,
          items: opts.proposalItems.map((i) => ({
            // Dòng sắt thật luôn có cỡ cây (cùng cỡ phương án 5900) - thiếu thì approve() ghi bù cỡ cây.
            stockLengthMm: 5900,
            materialId: 30n,
            ...i,
            buyQty: mockDecimal(i.buyQty),
            orderQty: i.orderQty == null ? null : mockDecimal(i.orderQty),
          })),
        });
        opts.before?.();
        await service.approve('2', 'user-1', opts.approveOpts);
      };

      /** Các lượt ghi dòng mua: [id, số cần] theo thứ tự ghi. */
      const lineWrites = () =>
        (
          prisma.purchaseProposalItem.update.mock.calls as [
            { where: { id: bigint }; data: { buyQty?: number; stockLengthMm?: number } },
          ][]
        ).map(([a]) => a);
      const qtyById = () =>
        Object.fromEntries(lineWrites().map((a) => [a.where.id.toString(), a.data.buyQty]));

      // S1 (26/12/2026): phần đặt dư đã đủ che phần cần thêm thì số cần của dòng đã ký vẫn phải tăng.
      it('đã ký cần 40 đặt 50, lệnh cần 48: số cần của dòng đã ký lên 48, số đặt giữ 50', async () => {
        const signed = { status: PurchaseProposalStatus.PURCHASING, buyQty: 40, orderQty: 50 };
        await setupApprove({
          gross: 48,
          existing: [signed],
          proposalItems: [{ id: 5000n, ...signed }],
        });

        expect(lineWrites()).toEqual([{ where: { id: 5000n }, data: { buyQty: 48 } }]);
        expect(prisma.purchaseProposalItem.create).not.toHaveBeenCalled();
      });

      // 29/12/2026: cây 6000 đã ký không cắt được theo phương án cây 5900. Trước đây vẫn tính là "đang về" nên cỡ mới không được mua,
      // hàng cỡ cũ về thì không xuất được, lệnh đứng hẳn.
      describe('phương án mới đổi cỡ cây (5900) mà dòng cây 6000 đã ký', () => {
        const old = {
          status: PurchaseProposalStatus.PURCHASING,
          buyQty: 10,
          orderQty: 10,
          stockLengthMm: 6000,
        };
        const dropNotice = (neededQty: number, signedQty: number) =>
          [
            'PURCHASE_DEMAND_DROPPED',
            expect.objectContaining({
              params: expect.objectContaining({ neededQty, signedQty }) as unknown,
            }),
          ] as const;

        it.each([
          ['tính lại thường: dòng cũ giữ nguyên', false, {}],
          ['nhập lại / huỷ SKU: dòng cũ hạ về 0', true, { '5000': 0 }],
        ])('%s; vẫn mua đủ cỡ mới, báo người mua', async (_name, lowerSignedOnDrop, written) => {
          await setupApprove({
            gross: 10,
            existing: [old],
            proposalItems: [{ id: 5000n, ...old }],
            approveOpts: { lowerSignedOnDrop },
          });

          expect(prisma.purchaseProposalItem.create).toHaveBeenCalledWith({
            data: expect.objectContaining({ buyQty: 10, stockLengthMm: 5900 }) as unknown,
          });
          expect(qtyById()).toEqual(written);
          expect(notificationsService.emit).toHaveBeenCalledWith(...dropNotice(0, 10));
        });

        it('dòng cũ đã nhận 4: hạ về số đã nhận', async () => {
          const part = { ...old, receivedQty: 4 };
          await setupApprove({
            gross: 10,
            existing: [part],
            proposalItems: [{ id: 5000n, ...part }],
            approveOpts: { lowerSignedOnDrop: true },
          });

          expect(qtyById()).toEqual({ '5000': 4 });
          expect(notificationsService.emit).toHaveBeenCalledWith(...dropNotice(4, 10));
        });

        it.each([
          [false, { '5001': 15 }],
          [true, { '5000': 0, '5001': 15 }],
        ])(
          'có thêm dòng 5900 cần 5 đặt 20, lệnh cần 15: dòng 5900 lên 15, không mua thêm (hạ dòng cũ: %s)',
          async (lowerSignedOnDrop, written) => {
            const same = { status: PurchaseProposalStatus.PURCHASING, buyQty: 5, orderQty: 20 };
            await setupApprove({
              gross: 15,
              existing: [old, { ...same, stockLengthMm: 5900 }],
              proposalItems: [
                { id: 5000n, ...old },
                { id: 5001n, ...same },
              ],
              approveOpts: { lowerSignedOnDrop },
            });

            expect(qtyById()).toEqual(written);
            expect(prisma.purchaseProposalItem.create).not.toHaveBeenCalled();
            expect(notificationsService.emit).toHaveBeenCalledWith(...dropNotice(15, 30));
          },
        );

        it('lượt sau, dòng cũ đã hạ về 0 và cỡ mới đã ký đủ: không mua thêm, không báo lại', async () => {
          const lowered = { ...old, buyQty: 0 };
          const now = { ...old, stockLengthMm: 5900 };
          await setupApprove({
            gross: 10,
            existing: [lowered, now],
            proposalItems: [
              { id: 5000n, ...lowered },
              { id: 5001n, ...now },
            ],
          });

          expect(prisma.purchaseProposalItem.create).not.toHaveBeenCalled();
          expect(qtyById()).toEqual({});
          expect(notificationsService.emit).not.toHaveBeenCalledWith(
            'PURCHASE_DEMAND_DROPPED',
            expect.anything(),
          );
        });
      });

      // 29/12/2026: nhập lại bảng hay huỷ mã thì lệnh chỉ giữ tiếp số cây còn cần, không thì lệnh khác mua thừa và kho xuất được quá bảng.
      describe('nhập lại bảng, huỷ mã mà lệnh đang giữ nhiều hơn số còn cần', () => {
        interface Hold {
          id: bigint;
          length: number;
          /** Gồm cả phần đã xuất. */
          qty: number;
          issued?: number;
          ofPlan?: boolean;
          warehouseId?: bigint;
          materialId?: bigint;
        }
        /** Duyệt phương án mua cây 5900 của sắt 30; `planned`: số cây theo dài mà mọi phương án đang dùng cần. Trả {dòng: số giữ mới}. */
        const rewritten = async (
          holds: Hold[],
          planned: Record<number, number>,
          opts: { lowerSignedOnDrop?: boolean; withSteel?: boolean } = {},
        ) => {
          const rows = holds.map((h) => ({
            id: h.id,
            status: 'ACTIVE',
            refType: h.ofPlan ? 'CUTTING_PROPOSAL' : 'PRODUCTION_INVOICE',
            warehouseId: h.warehouseId ?? 800n,
            materialId: h.materialId ?? 30n,
            stockLengthMm: h.length,
            quantity: mockDecimal(h.qty),
            consumedQty: mockDecimal(h.issued ?? 0),
          }));
          const holdUpdate = jest.fn();
          await setupApprove({
            gross: 0,
            existing: [],
            proposalItems: [],
            approveOpts: { lowerSignedOnDrop: opts.lowerSignedOnDrop ?? true },
            before: () => {
              Object.assign(prisma.stockReservation, { update: holdUpdate });
              prisma.stockReservation.findMany.mockImplementation(
                ({ where }: { where: { materialId?: bigint; stockLengthMm?: unknown } }) => {
                  const mm = where.stockLengthMm as number | { in: number[] };
                  const lengths = typeof mm === 'number' ? [mm] : mm.in;
                  return Promise.resolve(
                    rows.filter(
                      (r) => r.materialId === where.materialId && lengths.includes(r.stockLengthMm),
                    ),
                  );
                },
              );
              const base = prisma.$queryRaw.getMockImplementation() as (
                s: TemplateStringsArray,
              ) => Promise<unknown>;
              prisma.$queryRaw.mockImplementation((s: TemplateStringsArray) =>
                s.join('').includes('stock_reservations') ? Promise.resolve(rows) : base(s),
              );
              prisma.warehouse.findMany.mockResolvedValue([
                { id: 800n, kind: 'PHOI', workshopId: 2n },
                { id: 810n, kind: 'PHOI', workshopId: 1n },
                { id: 820n, kind: 'HAN', workshopId: 1n },
              ]);
              const patterns = Object.entries(planned).map(([mm, barCount]) => ({
                stockLengthMm: Number(mm),
                barCount,
              }));
              const totalBars = patterns.reduce((sum, p) => sum + p.barCount, 0);
              prisma.cuttingProposalLine.findMany.mockImplementation(
                (args: { where: { materialId?: bigint }; select?: Record<string, unknown> }) =>
                  Promise.resolve(
                    args.select?.patterns && args.where.materialId === 30n
                      ? [{ bestStockLengthMm: 5900, totalBars, patterns }]
                      : [],
                  ),
              );
              if (opts.withSteel === false) {
                prisma.cuttingProposal.findUnique.mockResolvedValue({
                  id: 2n,
                  productionOrderId: 1n,
                  status: CuttingProposalStatus.DRAFT,
                  lines: [],
                });
              }
            },
          });
          return Object.fromEntries(
            (
              holdUpdate.mock.calls as [{ where: { id: bigint }; data: { quantity: number } }][]
            ).map(([a]) => [a.where.id.toString(), a.data.quantity]),
          );
        };
        const at5900 = (qty: number, more: Partial<Hold> = {}): Hold => ({
          id: 801n,
          length: 5900,
          qty,
          ...more,
        });
        const at6000 = (qty: number, more: Partial<Hold> = {}): Hold => ({
          id: 800n,
          length: 6000,
          qty,
          ...more,
        });

        it.each<[string, Hold[], Record<number, number>, Record<string, number>]>([
          [
            'không kiểu cắt nào còn dùng cây 6000: nhả hết cây 6000',
            [at6000(10), at5900(10)],
            { 5900: 10 },
            { 800: 0 },
          ],
          ['cần 7 cây, đang giữ 10: giữ 7', [at5900(10)], { 5900: 7 }, { 801: 7 }],
          ['cần đúng số đang giữ: không đổi', [at5900(10)], { 5900: 10 }, {}],
          [
            'đã xuất 4 trong 10, cả lệnh cần 7: giữ thêm 3',
            [at5900(10, { issued: 4 })],
            { 5900: 7 },
            { 801: 7 },
          ],
          [
            'đã xuất nhiều hơn số cần: chỉ còn phần đã xuất',
            [at5900(10, { issued: 8 })],
            { 5900: 7 },
            { 801: 8 },
          ],
          [
            'cây 6000 đã xuất 4 trong 10, còn dùng 5: giữ thêm 1',
            [at6000(10, { issued: 4 })],
            { 5900: 7, 6000: 5 },
            { 800: 5 },
          ],
          [
            'dòng của phương án giữ trước, hàng mua về giữ phần còn lại',
            [at5900(6), at5900(4, { id: 802n, ofPlan: true })],
            { 5900: 7 },
            { 801: 3 },
          ],
          [
            'vừa đổi xưởng: nhả hàng còn ở kho xưởng cũ trước',
            [at5900(5, { warehouseId: 810n }), at5900(5, { id: 802n })],
            { 5900: 7 },
            { 801: 2 },
          ],
          [
            'hàng ở kho loại khác không tính là đang giữ nên nhả',
            [at5900(5, { warehouseId: 820n }), at5900(7, { id: 802n })],
            { 5900: 7 },
            { 801: 0 },
          ],
          [
            'loại sắt khác đã về đủ mà không phương án nào còn cắt: nhả hết',
            [at5900(10), at6000(10, { id: 803n, materialId: 31n, issued: 2 })],
            { 5900: 10 },
            { 803: 2 },
          ],
        ])('%s', async (_name, holds, planned, expected) => {
          expect(await rewritten(holds, planned)).toEqual(expected);
        });

        it('phương án mới không cắt cây sắt nào (lấy hết đoạn từ kho): vẫn nhả', async () => {
          expect(await rewritten([at5900(10)], {}, { withSteel: false })).toEqual({ 801: 0 });
          expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
        });

        it('ERP tính lại bình thường: giữ nguyên, không khoá giữ chỗ', async () => {
          expect(
            await rewritten([at6000(10), at5900(10)], { 5900: 7 }, { lowerSignedOnDrop: false }),
          ).toEqual({});
          const sqls = (prisma.$queryRaw.mock.calls as [TemplateStringsArray][]).map(([s]) =>
            s.join('?'),
          );
          expect(sqls.filter((s) => s.includes('stock_reservations'))).toEqual([]);
        });
      });

      it.each([
        { name: 'không còn phương án kẹt: đóng tin duyệt lỗi', stuck: false, calls: 1 },
        { name: 'còn 1 bản kẹt: giữ tin', stuck: true, calls: 0 },
      ])('duyệt xong, $name', async ({ stuck, calls }) => {
        jest
          .spyOn(service as unknown as { hasStuckDraft: () => Promise<boolean> }, 'hasStuckDraft')
          .mockResolvedValue(stuck);
        await setupApprove({ gross: 8, existing: [], proposalItems: [] });

        const closed = (notificationsService.resolve.mock.calls as [{ types: string[] }][]).filter(
          ([a]) => a.types.includes('PRESOLVED_CUTTING_APPROVE_FAILED'),
        );
        expect(closed).toHaveLength(calls);
      });

      // S2 (26/12/2026): nhiều dòng chưa ký - tổng phải đúng bằng số còn phải mua.
      it.each([
        { name: 'hai dòng thường', b: {}, need: 30, expected: { '5000': 0, '5001': 30 } },
        {
          name: 'dòng B trong đơn nháp',
          b: { supplierOrderId: 7n },
          need: 30,
          expected: { '5000': 0, '5001': 30 },
        },
        {
          name: 'người mua nhập 80 ở dòng B, cần 110',
          b: { orderQty: 80 },
          need: 110,
          expected: { '5000': 30, '5001': 80 },
        },
      ])('2 dòng chưa ký 40 + 60 ($name), cần $need', async ({ b, need, expected }) => {
        const lines = [
          { status: PurchaseProposalStatus.NEW, buyQty: 40 },
          { status: PurchaseProposalStatus.NEW, buyQty: 60, ...b },
        ];
        await setupApprove({
          gross: need,
          existing: lines,
          proposalItems: lines.map((l, i) => ({ id: 5000n + BigInt(i), ...l })),
        });

        expect(qtyById()).toEqual(expected);
      });

      it('đổi cỡ cây: dòng chưa ký khác giữ nguyên số vẫn đổi theo cỡ cây mới', async () => {
        const lines = [
          { status: PurchaseProposalStatus.QUOTING, buyQty: 100 },
          { status: PurchaseProposalStatus.NEW, buyQty: 20 },
        ];
        await setupApprove({
          gross: 120,
          existing: lines,
          proposalItems: lines.map((l, i) => ({
            id: 5000n + BigInt(i),
            stockLengthMm: 6000,
            ...l,
          })),
        });

        expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
          where: { id: 5001n },
          data: { stockLengthMm: 5900 },
        });
      });

      // E11 (26/12/2026): số còn phải mua về 0 thì tin "nhập lại số mua" đang mở phải đóng.
      it('số còn phải mua về 0: đóng tin "nhập lại số mua" đang mở', async () => {
        const line = { status: PurchaseProposalStatus.NEW, buyQty: 40, orderQty: 50 };
        await setupApprove({
          gross: 0,
          existing: [line],
          proposalItems: [{ id: 5000n, ...line }],
          before: () => {
            (prisma as unknown as { notification: unknown }).notification = {
              findMany: jest
                .fn()
                .mockResolvedValue([{ dedupeKey: 'PURCHASE_ORDER_QTY_RESET:50:30', data: {} }]),
            };
            prisma.purchaseProposalItem.findMany.mockResolvedValue([]);
          },
        });

        expect(notificationsService.resolveByDedupeKey).toHaveBeenCalledWith(
          'PURCHASE_ORDER_QTY_RESET',
          'PURCHASE_ORDER_QTY_RESET:50:30',
        );
      });

      // S-MISSED 1 (26/12/2026): loại sắt chỉ SKU bị huỷ dùng - phương án mới không có dòng nào của nó.
      describe('huỷ SKU: loại sắt phương án mới không còn dùng', () => {
        /** Giữ chỗ đứng tên lệnh ở loại sắt 30: còn giữ 30, đã xuất 10. */
        let holdUpdate: jest.Mock;
        const mockHolds = () => {
          const row = {
            id: 800n,
            materialId: 30n,
            warehouseId: 800n,
            stockLengthMm: 5900,
            spec: '',
            status: 'ACTIVE',
            quantity: mockDecimal(30),
            consumedQty: mockDecimal(10),
          };
          holdUpdate = jest.fn();
          (prisma.stockReservation as unknown as { update: jest.Mock }).update = holdUpdate;
          prisma.stockReservation.findMany.mockImplementation(
            (args: { where: { materialId?: { in?: bigint[] } } }) =>
              Promise.resolve(args.where.materialId?.in?.includes(30n) ? [row] : []),
          );
          const base = prisma.$queryRaw.getMockImplementation() as (
            s: TemplateStringsArray,
          ) => Promise<unknown>;
          prisma.$queryRaw.mockImplementation((s: TemplateStringsArray) =>
            s.join('').includes('stock_reservations') ? Promise.resolve([row]) : base(s),
          );
        };

        const lockSqls = () =>
          (prisma.$queryRaw.mock.calls as [TemplateStringsArray][])
            .map(([s]) => s.join('?'))
            .filter((s) => s.includes('FOR UPDATE'));
        const holdLockSql = () => lockSqls().find((s) => s.includes('stock_reservations')) ?? '';

        const run = async (grossOfDropped: number, lowerSignedOnDrop = true) => {
          mockHolds();
          const lines = [
            { status: PurchaseProposalStatus.PURCHASING, buyQty: 40 },
            { status: PurchaseProposalStatus.NEW, buyQty: 10 },
            // Dòng mua chung và dòng không mua theo cây của vật tư khác: không đụng.
            { status: PurchaseProposalStatus.NEW, buyQty: 7, sharedPool: true },
            { status: PurchaseProposalStatus.NEW, buyQty: 9, materialId: 32n, stockLengthMm: null },
          ];
          await setupApprove({
            gross: 0,
            existing: [],
            proposalItems: lines.map((l, i) => ({ id: 5000n + BigInt(i), ...l })),
            approveOpts: { lowerSignedOnDrop },
            before: () => {
              // Phương án mới chỉ có loại sắt 31; loại 30 là của SKU đã huỷ.
              prisma.cuttingProposal.findUnique.mockResolvedValue({
                id: 2n,
                productionOrderId: 1n,
                status: CuttingProposalStatus.DRAFT,
                lines: [
                  {
                    id: 77n,
                    materialId: 31n,
                    feasible: true,
                    totalBars: 8,
                    bestStockLengthMm: 5900,
                  },
                ],
              });
              prisma.material.findMany.mockImplementation(
                (args: { where: { id: { in: bigint[] } } }) =>
                  Promise.resolve(
                    args.where.id.in.map((id) => ({
                      id,
                      code: `SAT-${id}`,
                      warehouseId: 800n,
                      warehouse: { code: 'phoi-son-han' },
                    })),
                  ),
              );
              prisma.cuttingProposalLine.findMany.mockImplementation(
                (args: { where: { materialId?: bigint }; select?: Record<string, unknown> }) => {
                  const bars = args.where.materialId === 30n ? grossOfDropped : 8;
                  return Promise.resolve(
                    args.select?.patterns && bars > 0
                      ? [{ bestStockLengthMm: 5900, totalBars: bars, patterns: [] }]
                      : [],
                  );
                },
              );
              prisma.purchaseProposalItem.findMany.mockImplementation(
                (args: { where?: { materialId?: unknown; status?: unknown } }) =>
                  Promise.resolve(
                    args?.where?.materialId === 30n &&
                      args.where.status === PurchaseProposalStatus.PURCHASING
                      ? [
                          {
                            id: 5000n,
                            buyQty: mockDecimal(40),
                            orderQty: null,
                            receivedQty: mockDecimal(0),
                          },
                        ]
                      : [],
                  ),
              );
            },
          });
        };

        it('không phương án nào còn dùng: dòng đã ký hạ về 0, dòng chưa ký đóng', async () => {
          await run(0);

          expect(qtyById()).toEqual({ '5000': 0, '5001': 0 });
          expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
            where: { id: 5001n },
            data: expect.objectContaining({
              buyQty: 0,
              status: PurchaseProposalStatus.PURCHASED,
            }) as unknown,
          });
        });

        it('không phương án nào còn dùng: nhả phần giữ chưa xuất, chỉ ô có chiều dài cây', async () => {
          await run(0);

          expect(holdUpdate).toHaveBeenCalledWith({ where: { id: 800n }, data: { quantity: 10 } });
          expect(holdLockSql()).toContain('"stockLengthMm" > 0');
        });

        // Xuất sắt khoá giữ chỗ rồi mới tới tồn - ngược chiều là khoá chéo (40P01).
        it('khoá giữ chỗ TRƯỚC khi khoá ô tồn', async () => {
          await run(0);

          const sqls = lockSqls();
          const holds = sqls.findIndex((s) => s.includes('stock_reservations'));
          const quant = sqls.findIndex((s) => s.includes('stock_quant'));
          expect(holds).toBeGreaterThanOrEqual(0);
          expect(quant).toBeGreaterThan(holds);
          expect(sqls.slice(quant).some((s) => s.includes('stock_reservations'))).toBe(false);
        });

        it('phương án còn hiệu lực khác vẫn cần 25 cây: dòng đã ký hạ về 25', async () => {
          await run(25);
          expect(holdUpdate).not.toHaveBeenCalled();

          expect(qtyById()).toEqual({ '5000': 25, '5001': 0 });
        });

        it('không phải lượt huỷ SKU: không đụng dòng của loại sắt khác', async () => {
          await run(0, false);

          expect(qtyById()).toEqual({});
        });
      });

      // S6 (26/12/2026): người khác đang giữ dòng mua được tới 30 giây, 15 giây là chưa đủ.
      it('transaction duyệt chờ khoá bằng mức của các thao tác mua hàng', async () => {
        await setupApprove({ gross: 8, existing: [], proposalItems: [] });

        expect(prisma.$transaction).toHaveBeenLastCalledWith(
          expect.any(Function),
          PURCHASE_TX_OPTIONS,
        );
      });

      it('lỗi (a): dòng NEW buyQty 100/orderQty 110, nhu cầu tính lại 50 - orderQty về null và báo người mua nhập lại', async () => {
        await setupApprove({
          gross: 50,
          existing: [{ status: PurchaseProposalStatus.NEW, buyQty: 100, orderQty: 110 }],
          proposalItems: [
            { id: 5000n, status: PurchaseProposalStatus.NEW, buyQty: 100, orderQty: 110 },
          ],
        });

        expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
          where: { id: 5000n },
          data: expect.objectContaining({ buyQty: 50, orderQty: null }) as unknown,
        });
        expect(notificationsService.emit).toHaveBeenCalledWith(
          'PURCHASE_ORDER_QTY_RESET',
          expect.objectContaining({
            dedupeKey: 'PURCHASE_ORDER_QTY_RESET:50:30',
            params: expect.objectContaining({
              piCode: 'PI-2026-009',
              materialCode: 'SAT-30',
              oldOrderQty: 110,
              newBuyQty: 50,
              slipPrinted: false,
              buyerIds: ['u-buyer'],
            }) as unknown,
          }),
        );
      });

      it('dòng QUOTING (chưa ký) nhận phần kế hoạch, không còn bị coi là đã chốt', async () => {
        await setupApprove({
          gross: 30,
          existing: [{ status: PurchaseProposalStatus.QUOTING, buyQty: 40 }],
          proposalItems: [{ id: 5000n, status: PurchaseProposalStatus.QUOTING, buyQty: 40 }],
        });

        expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
          where: { id: 5000n },
          data: expect.objectContaining({ buyQty: 30 }) as unknown,
        });
        expect(prisma.purchaseProposalItem.create).not.toHaveBeenCalled();
      });

      it('dòng SUBMITTED (phiếu đã in) giảm - báo kèm cờ phiếu cần in lại', async () => {
        await setupApprove({
          gross: 50,
          existing: [{ status: PurchaseProposalStatus.SUBMITTED, buyQty: 100, orderQty: 110 }],
          proposalItems: [
            { id: 5000n, status: PurchaseProposalStatus.SUBMITTED, buyQty: 100, orderQty: 110 },
          ],
        });

        expect(notificationsService.emit).toHaveBeenCalledWith(
          'PURCHASE_ORDER_QTY_RESET',
          expect.objectContaining({
            params: expect.objectContaining({ slipPrinted: true }) as unknown,
          }),
        );
      });

      it('nhu cầu TĂNG - giữ orderQty và không báo reset', async () => {
        await setupApprove({
          gross: 130,
          existing: [{ status: PurchaseProposalStatus.NEW, buyQty: 100, orderQty: 110 }],
          proposalItems: [
            { id: 5000n, status: PurchaseProposalStatus.NEW, buyQty: 100, orderQty: 110 },
          ],
        });

        const data = (
          prisma.purchaseProposalItem.update.mock.calls[0] as [{ data: Record<string, unknown> }]
        )[0].data;
        expect(data.buyQty).toBe(130);
        expect(data).not.toHaveProperty('orderQty');
        expect(notificationsService.emit).not.toHaveBeenCalledWith(
          'PURCHASE_ORDER_QTY_RESET',
          expect.anything(),
        );
      });

      it('nhu cầu không còn dưới số đã ký: đóng PURCHASE_DEMAND_DROPPED cũ của (lệnh, vật tư) (04/12/2026)', async () => {
        // Lệnh 50 đang có "nhu cầu giảm" mở cho vật tư 30 (emitPurchaseRecomputeNotifications đọc 1 lần cho cả lệnh).
        Object.assign(prisma, {
          notification: {
            findMany: jest.fn().mockResolvedValue([{ dedupeKey: 'PURCHASE_DEMAND_DROPPED:50:30' }]),
          },
        });
        await setupApprove({
          gross: 130,
          existing: [{ status: PurchaseProposalStatus.NEW, buyQty: 100, orderQty: 110 }],
          proposalItems: [
            { id: 5000n, status: PurchaseProposalStatus.NEW, buyQty: 100, orderQty: 110 },
          ],
        });

        expect(notificationsService.resolveByDedupeKey).toHaveBeenCalledWith(
          'PURCHASE_DEMAND_DROPPED',
          'PURCHASE_DEMAND_DROPPED:50:30',
        );
      });

      it('duyệt phương án cho lệnh: đóng PO_CANCEL_REPLAN_KEPT + CUTTING_SOLVE_INTERRUPTED của lệnh; đóng lỗi không làm hỏng việc duyệt', async () => {
        notificationsService.resolve.mockRejectedValue(new Error('db'));
        await setupApprove({
          gross: 130,
          existing: [{ status: PurchaseProposalStatus.NEW, buyQty: 100, orderQty: 110 }],
          proposalItems: [
            { id: 5000n, status: PurchaseProposalStatus.NEW, buyQty: 100, orderQty: 110 },
          ],
        });

        expect(notificationsService.resolve).toHaveBeenCalledWith({
          entityType: 'PRODUCTION_INVOICE',
          entityId: '50',
          types: ['PO_CANCEL_REPLAN_KEPT', 'CUTTING_SOLVE_INTERRUPTED'],
        });
      });

      it('nhu cầu 40 dưới số đã ký 100 (PURCHASING): không sửa dòng nào, báo PURCHASE_DEMAND_DROPPED', async () => {
        await setupApprove({
          gross: 40,
          existing: [{ status: PurchaseProposalStatus.PURCHASING, buyQty: 100, orderQty: 110 }],
          proposalItems: [
            { id: 5000n, status: PurchaseProposalStatus.PURCHASING, buyQty: 100, orderQty: 110 },
          ],
        });

        expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
        expect(prisma.purchaseProposalItem.create).not.toHaveBeenCalled();
        expect(notificationsService.emit).toHaveBeenCalledWith(
          'PURCHASE_DEMAND_DROPPED',
          expect.objectContaining({
            params: expect.objectContaining({ neededQty: 40, signedQty: 110 }) as unknown,
          }),
        );
      });

      it('người mua làm tròn lên lúc ký (cần 100, ký mua 110), nhu cầu vẫn 100: KHÔNG báo nhu cầu giảm', async () => {
        await setupApprove({
          gross: 100,
          existing: [{ status: PurchaseProposalStatus.PURCHASING, buyQty: 100, orderQty: 110 }],
          proposalItems: [
            { id: 5000n, status: PurchaseProposalStatus.PURCHASING, buyQty: 100, orderQty: 110 },
          ],
        });

        expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
        expect(notificationsService.emit).not.toHaveBeenCalledWith(
          'PURCHASE_DEMAND_DROPPED',
          expect.anything(),
        );
      });

      it('đã hạ số cần về 40 lúc huỷ SKU, NCC vẫn giao 110: duyệt phương án sau vẫn giữ tin nhu cầu giảm', async () => {
        Object.assign(prisma, {
          notification: {
            findMany: jest.fn().mockResolvedValue([
              {
                dedupeKey: 'PURCHASE_DEMAND_DROPPED:50:30',
                data: { neededQty: 40, signedQty: 110 },
              },
            ]),
          },
        });
        const signed = { status: PurchaseProposalStatus.PURCHASING, buyQty: 40, orderQty: 110 };
        await setupApprove({
          gross: 40,
          existing: [signed],
          proposalItems: [{ id: 5000n, ...signed }],
        });

        expect(notificationsService.resolveByDedupeKey).not.toHaveBeenCalledWith(
          'PURCHASE_DEMAND_DROPPED',
          expect.anything(),
        );
      });

      it('chỉ còn dòng đã nhận đủ (PURCHASED) nhận vượt: KHÔNG báo nhu cầu giảm', async () => {
        await setupApprove({
          gross: 40,
          heldOfLine: 45,
          existing: [{ status: PurchaseProposalStatus.PURCHASED, buyQty: 40, receivedQty: 45 }],
          proposalItems: [{ id: 5000n, status: PurchaseProposalStatus.PURCHASED, buyQty: 40 }],
        });

        expect(notificationsService.emit).not.toHaveBeenCalledWith(
          'PURCHASE_DEMAND_DROPPED',
          expect.anything(),
        );
      });

      describe('Lỗi C (07/12/2026): dòng mua gộp tồn chung cùng vật tư sắt phi không thuộc lệnh', () => {
        it('dòng tồn chung chưa ký (id nhỏ hơn) KHÔNG bị ghi đè - sắt cắt của lệnh tạo dòng riêng', async () => {
          await setupApprove({
            gross: 30,
            existing: [],
            proposalItems: [
              { id: 4999n, status: PurchaseProposalStatus.NEW, buyQty: 50, sharedPool: true },
            ],
          });

          expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: 4999n } }),
          );
          expect(prisma.purchaseProposalItem.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
              proposalId: 900n,
              materialId: 30n,
              buyQty: 30,
            }) as unknown,
          });
        });

        it('dòng tồn chung + dòng của lệnh cùng vật tư: chỉ ghi dòng của lệnh, không trừ số dòng tồn chung', async () => {
          await setupApprove({
            gross: 30,
            existing: [{ status: PurchaseProposalStatus.NEW, buyQty: 20 }],
            proposalItems: [
              { id: 4999n, status: PurchaseProposalStatus.NEW, buyQty: 50, sharedPool: true },
              { id: 5000n, status: PurchaseProposalStatus.NEW, buyQty: 20 },
            ],
          });

          expect(prisma.purchaseProposalItem.update).toHaveBeenCalledTimes(1);
          expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
            where: { id: 5000n },
            data: expect.objectContaining({ buyQty: 30 }) as unknown,
          });
        });

        it('hàng đang về của lệnh (dòng đã ký) không đếm dòng mua tồn chung', async () => {
          await setupApprove({
            gross: 30,
            existing: [],
            proposalItems: [],
          });

          expect(prisma.purchaseProposalItem.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
              where: expect.objectContaining({
                status: PurchaseProposalStatus.PURCHASING,
                sharedPool: false,
              }) as unknown,
            }),
          );
        });
      });

      it('nhiều dòng chưa ký cùng vật tư: phần kế hoạch trừ số của dòng chưa ký còn lại, không đếm đúp', async () => {
        await setupApprove({
          gross: 120,
          existing: [
            { status: PurchaseProposalStatus.QUOTING, buyQty: 100 },
            { status: PurchaseProposalStatus.NEW, buyQty: 20 },
          ],
          proposalItems: [
            { id: 5000n, status: PurchaseProposalStatus.QUOTING, buyQty: 100 },
            { id: 5001n, status: PurchaseProposalStatus.NEW, buyQty: 20 },
          ],
        });

        expect(prisma.purchaseProposalItem.update).toHaveBeenCalledTimes(1);
        expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
          where: { id: 5000n },
          data: expect.objectContaining({ buyQty: 100 }) as unknown,
        });
      });

      // 25/12/2026: dòng cần 0 rời đơn là đóng luôn, nên phần kế hoạch nó đang gánh phải nằm ở số cần, nếu không người mua gỡ là thiếu sắt.
      it.each([
        { need: 100, first: 70, carried: 30 },
        { need: 20, first: 0, carried: 20 },
        // 26/12/2026: cần 0 thì dòng NEW còn số mua cũng đóng ngay lượt này (chạy lại không đổi nữa).
        { need: 0, first: 0, carried: 0 },
      ])(
        'dòng chưa ký cần 0, đã đặt 30 và phải mua $need: dòng đó gánh $carried thì ghi vào số cần',
        async ({ need, first, carried }) => {
          await setupApprove({
            gross: need,
            existing: [
              { status: PurchaseProposalStatus.NEW, buyQty: 100 },
              { status: PurchaseProposalStatus.NEW, buyQty: 0, orderQty: 30 },
            ],
            proposalItems: [
              { id: 5000n, status: PurchaseProposalStatus.NEW, buyQty: 100 },
              { id: 5001n, status: PurchaseProposalStatus.NEW, buyQty: 0, orderQty: 30 },
            ],
          });

          const writes = (
            prisma.purchaseProposalItem.update.mock.calls as [
              { where: { id: bigint }; data: { buyQty: number } },
            ][]
          ).map(([a]) => [a.where.id, a.data.buyQty]);
          expect(writes).toEqual([
            [5001n, carried],
            [5000n, first],
          ]);
        },
      );
    });

    // 04/12/2026: mỗi cây sắt của lệnh nằm đúng 1 ngăn - đã xuất / đang giữ / đang về / tồn tự do / phải mua.
    describe('số mua sắt theo từng cây (04/12/2026)', () => {
      const setupNet = (opts: { gross: number; stock: number; signed?: boolean }) => {
        prisma.cuttingProposal.findUnique.mockResolvedValue({
          id: 2n,
          productionOrderId: 1n,
          status: CuttingProposalStatus.DRAFT,
          lines: [
            {
              id: 77n,
              materialId: 30n,
              feasible: true,
              totalBars: opts.gross,
              bestStockLengthMm: 5900,
            },
          ],
        });
        prisma.cuttingProposal.update.mockResolvedValue({
          id: 2n,
          productionOrderId: 1n,
          status: CuttingProposalStatus.APPROVED,
          ...productionOrderRelation(),
        });
        prisma.material.findMany.mockResolvedValue([
          { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
        ]);
        prisma.productionInvoice.findUnique.mockResolvedValue({ id: 50n, code: 'PI-2026-009' });
        prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce({
          productionInvoiceItem: { productionInvoiceId: 50n },
        });
        stockQty = opts.stock;
        mockGrossLines([{ materialId: 30n, buyBars: opts.gross }], 5900);
        mockExistingPurchaseItems(
          opts.signed
            ? [
                {
                  materialId: 30n,
                  status: PurchaseProposalStatus.PURCHASING,
                  buyQty: 70,
                  receivedQty: 0,
                },
              ]
            : [],
        );
        mockOpenPurchaseProposal({
          id: 900n,
          items: opts.signed
            ? [{ id: 5000n, materialId: 30n, status: PurchaseProposalStatus.PURCHASING }]
            : [],
        });
      };

      it('A1: Phôi đã xuất 40 từ tồn, kho còn 60 -> giữ lại 60, KHÔNG mua thêm (trước đây mua 40)', async () => {
        setupNet({ gross: 100, stock: 60 });
        mockReservations([{ lengthMm: 5900, consumed: 40 }]);

        await service.approve('2', 'user-1');

        expect(stockReservationsService.reserve).toHaveBeenCalledWith(
          expect.objectContaining({ qty: 60, stockLengthMm: 5900 }),
          expect.anything(),
        );
        expect(prisma.cuttingProposalLine.update).toHaveBeenCalledWith({
          where: { id: 77n },
          data: { buyBars: 0 },
        });
        expect(prisma.purchaseProposalItem.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            materialId: 30n,
            buyQty: 0,
            status: 'PURCHASED',
          }) as unknown,
        });
        expect(notificationsService.emit).not.toHaveBeenCalledWith(
          'STEEL_OVER_ISSUED',
          expect.anything(),
        );
      });

      it('B2: hàng nhận vượt 110 đang giữ cho lệnh, nhu cầu 120, kho tự do 0 -> mua đúng 10', async () => {
        setupNet({ gross: 120, stock: 110 });
        mockReservations([{ lengthMm: 5900, held: 110 }]);
        // Tồn tự do = tồn trừ giữ chỗ = 0 (110 đã nằm trong giữ chỗ của lệnh).
        stockReservationsService.getAvailableQty.mockResolvedValue(0);

        await service.approve('2', 'user-1');

        expect(stockReservationsService.reserve).not.toHaveBeenCalled();
        expect(prisma.cuttingProposalLine.update).toHaveBeenCalledWith({
          where: { id: 77n },
          data: { buyBars: 10 },
        });
      });

      it('A3: đã xuất 60, nhu cầu mới 50 -> không mua, báo STEEL_OVER_ISSUED (dư 10) cho Kế hoạch + thủ kho Phôi', async () => {
        setupNet({ gross: 50, stock: 40 });
        mockReservations([{ lengthMm: 5900, consumed: 60 }]);

        await service.approve('2', 'user-1');

        expect(prisma.cuttingProposalLine.update).toHaveBeenCalledWith({
          where: { id: 77n },
          data: { buyBars: 0 },
        });
        expect(stockReservationsService.reserve).not.toHaveBeenCalled();
        expect(notificationsService.emit).toHaveBeenCalledWith(
          'STEEL_OVER_ISSUED',
          expect.objectContaining({
            entityId: '50',
            dedupeKey: 'STEEL_OVER_ISSUED:50:30',
            params: expect.objectContaining({
              piCode: 'PI-2026-009',
              materialCode: 'SAT-30',
              issuedQty: 60,
              neededQty: 50,
              overQty: 10,
              warehouseCodes: ['phoi-son-han'],
            }) as unknown,
          }),
        );
      });

      it('Q1: đổi xưởng - hàng đã về nằm ở kho Phôi xưởng cũ (khác xưởng, cùng loại kho) tính là đang giữ, không mua lại', async () => {
        setupNet({ gross: 100, stock: 0 });
        mockReservations([{ lengthMm: 5900, held: 60, warehouseId: 810n }]);
        prisma.warehouse.findMany.mockResolvedValue([
          { id: 800n, kind: 'PHOI', workshopId: 2n },
          { id: 810n, kind: 'PHOI', workshopId: 1n },
        ]);

        await service.approve('2', 'user-1');

        expect(prisma.cuttingProposalLine.update).toHaveBeenCalledWith({
          where: { id: 77n },
          data: { buyBars: 40 },
        });
      });

      it('Q1: giữ chỗ ở kho khác xưởng nhưng KHÁC loại kho thì không tính là đang chuyển', async () => {
        setupNet({ gross: 100, stock: 0 });
        mockReservations([{ lengthMm: 5900, held: 60, warehouseId: 810n }]);
        prisma.warehouse.findMany.mockResolvedValue([
          { id: 800n, kind: 'PHOI', workshopId: 2n },
          { id: 810n, kind: 'HAN', workshopId: 1n },
        ]);

        await service.approve('2', 'user-1');

        expect(prisma.cuttingProposalLine.update).toHaveBeenCalledWith({
          where: { id: 77n },
          data: { buyBars: 100 },
        });
      });

      it('Q2: tổ cắt trả 20 cây về kho (thủ kho xác nhận) -> chỉ còn "đã xuất" 50, không báo xuất vượt', async () => {
        setupNet({ gross: 60, stock: 50 });
        mockReservations([{ lengthMm: 5900, consumed: 70 }]);
        prisma.steelReturn.findMany.mockResolvedValue([{ bars: 20, confirmedBars: null }]);

        await service.approve('2', 'user-1');

        expect(stockReservationsService.reserve).toHaveBeenCalledWith(
          expect.objectContaining({ qty: 10 }),
          expect.anything(),
        );
        expect(notificationsService.emit).not.toHaveBeenCalledWith(
          'STEEL_OVER_ISSUED',
          expect.anything(),
        );
      });

      it('N: ký 100, nhận 60, nhu cầu 70 -> tin "nhu cầu giảm" nêu cần 70, đã ký 100', async () => {
        setupNet({ gross: 70, stock: 60 });
        mockReservations([{ lengthMm: 5900, held: 60 }]);
        stockReservationsService.getAvailableQty.mockResolvedValue(0);
        prisma.productionInvoice.findUnique.mockResolvedValue({ id: 50n, code: 'PI-2026-009' });
        (prisma.material as unknown as { findUnique: jest.Mock }).findUnique = jest
          .fn()
          .mockResolvedValue({ code: 'SAT-30', unit: 'cây', buyerId: 'u-buyer' });
        mockExistingPurchaseItems([
          {
            materialId: 30n,
            status: PurchaseProposalStatus.PURCHASING,
            buyQty: 100,
            receivedQty: 60,
          },
        ]);
        prisma.purchaseProposal.findFirst.mockReset(); // bỏ đề xuất rỗng setupNet đã xếp sẵn
        mockOpenPurchaseProposal({
          id: 900n,
          items: [{ id: 5000n, materialId: 30n, status: PurchaseProposalStatus.PURCHASING }],
        });

        await service.approve('2', 'user-1');

        expect(notificationsService.emit).toHaveBeenCalledWith(
          'PURCHASE_DEMAND_DROPPED',
          expect.objectContaining({
            params: expect.objectContaining({ neededQty: 70, signedQty: 100 }) as unknown,
          }),
        );
      });

      it('Q3: huỷ SKU (lowerSignedOnDrop) - dùng tồn tự do trước: giữ 30 từ tồn, dòng đã ký hạ về số đã nhận 20', async () => {
        setupNet({ gross: 50, stock: 60 });
        mockReservations([{ lengthMm: 5900, held: 20 }]);
        stockReservationsService.getAvailableQty.mockResolvedValue(40);
        mockExistingPurchaseItems([
          {
            materialId: 30n,
            status: PurchaseProposalStatus.PURCHASING,
            buyQty: 60,
            receivedQty: 20,
          },
        ]);
        prisma.purchaseProposal.findFirst.mockReset(); // bỏ đề xuất rỗng setupNet đã xếp sẵn
        mockOpenPurchaseProposal({
          id: 900n,
          items: [
            {
              id: 5000n,
              materialId: 30n,
              status: PurchaseProposalStatus.PURCHASING,
              buyQty: mockDecimal(60),
              orderQty: null,
              receivedQty: mockDecimal(20),
            },
          ],
        });

        await service.approve('2', 'user-1', { lowerSignedOnDrop: true });

        expect(stockReservationsService.reserve).toHaveBeenCalledWith(
          expect.objectContaining({ qty: 30 }),
          expect.anything(),
        );
        expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
          where: { id: 5000n },
          data: expect.objectContaining({ buyQty: 20 }) as unknown,
        });
        expect(prisma.cuttingProposalLine.update).toHaveBeenCalledWith({
          where: { id: 77n },
          data: { buyBars: 0 },
        });
      });

      it('A2: đã xuất 30, đang về 70 (đã ký), nhu cầu 100 -> không thêm dòng mua, không báo nhu cầu giảm', async () => {
        setupNet({ gross: 100, stock: 0, signed: true });
        mockReservations([{ lengthMm: 5900, consumed: 30 }]);

        await service.approve('2', 'user-1');

        expect(prisma.purchaseProposalItem.create).not.toHaveBeenCalled();
        expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
        expect(notificationsService.emit).not.toHaveBeenCalledWith(
          'PURCHASE_DEMAND_DROPPED',
          expect.anything(),
        );
      });
    });

    // L3 (2026-08-26, phát hiện cùng đợt rà soát L7): mọi đường ghi PurchaseProposalItem trong nhánh
    // gộp phải mang theo stockLengthMm - thiếu thì dòng sắt của SKU thứ 2 trở đi ra NULL dù chính
    // phương án của nó CÓ tính ra cỡ cây, làm Mua hàng tưởng nhầm là 6000mm mặc định.
    it('L3: ghi đè dòng kế hoạch đang mở vẫn mang theo stockLengthMm', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        // SKU B chốt CÙNG cỡ cây với SKU A (5900mm) - không vướng cổng chặn L7 (khác cỡ).
        lines: [
          { id: 77n, materialId: 30n, feasible: true, totalBars: 8, bestStockLengthMm: 5900 },
        ],
      });
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        ...productionOrderRelation(),
      });
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
      ]);
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce({
        productionInvoiceItem: { productionInvoiceId: 50n },
      });
      mockGrossLines(
        [
          { materialId: 30n, buyBars: 20 },
          { materialId: 30n, buyBars: 8 },
        ],
        5900,
      );
      mockExistingPurchaseItems([
        { materialId: 30n, status: PurchaseProposalStatus.NEW, buyQty: 20, receivedQty: 0 },
      ]);
      mockOpenPurchaseProposal({
        id: 900n,
        items: [{ id: 5000n, materialId: 30n, status: PurchaseProposalStatus.NEW }],
      });

      await service.approve('2', 'user-1');

      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
        where: { id: 5000n },
        data: expect.objectContaining({ buyQty: 28, stockLengthMm: 5900 }) as unknown,
      });
    });

    it('L3: thêm dòng vật tư MỚI vào đề xuất có sẵn (SKU khác, khác loại sắt) vẫn mang theo stockLengthMm', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        // materialId 40n CHƯA từng xuất hiện trong đề xuất #900 - đi nhánh create thuần.
        lines: [
          { id: 77n, materialId: 40n, feasible: true, totalBars: 6, bestStockLengthMm: 5600 },
        ],
      });
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        ...productionOrderRelation(),
      });
      prisma.material.findMany.mockResolvedValue([
        { id: 40n, code: 'SAT-40', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
      ]);
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce({
        productionInvoiceItem: { productionInvoiceId: 50n },
      });
      mockGrossLines([{ materialId: 40n, buyBars: 6 }], 5600);
      mockExistingPurchaseItems([]);
      // Đề xuất #900 đã có sẵn (do vật tư khác của cùng PI tạo ra), nhưng KHÔNG có dòng nào cho 40n.
      mockOpenPurchaseProposal({ id: 900n, items: [] });

      await service.approve('2', 'user-1');

      expect(prisma.purchaseProposalItem.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          proposalId: 900n,
          materialId: 40n,
          buyQty: 6,
          stockLengthMm: 5600,
        }) as unknown,
      });
    });

    it('L3: dòng shortfall (vật tư đã PURCHASED nhưng lại thiếu thêm) vẫn mang theo stockLengthMm', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [
          { id: 77n, materialId: 30n, feasible: true, totalBars: 8, bestStockLengthMm: 5900 },
        ],
      });
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        ...productionOrderRelation(),
      });
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
      ]);
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValueOnce({
        productionInvoiceItem: { productionInvoiceId: 50n },
      });
      mockGrossLines([{ materialId: 30n, buyBars: 8 }], 5900);
      // Dòng 30n đã PURCHASED, hàng về 5 cây (đang giữ cho lệnh) -> còn thiếu 8−5=3.
      mockReservations([{ lengthMm: 5900, held: 5 }]);
      mockExistingPurchaseItems([
        { materialId: 30n, status: PurchaseProposalStatus.PURCHASED, buyQty: 5, receivedQty: 5 },
      ]);
      mockOpenPurchaseProposal({
        id: 900n,
        items: [{ id: 5000n, materialId: 30n, status: PurchaseProposalStatus.PURCHASED }],
      });

      await service.approve('2', 'user-1');

      expect(prisma.purchaseProposalItem.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          proposalId: 900n,
          materialId: 30n,
          buyQty: 3,
          stockLengthMm: 5900,
        }) as unknown,
      });
    });

    it('mỗi vật tư trừ tồn/xuất kho theo ĐÚNG kho riêng của nó (Material.warehouseId), không còn dùng chung 1 kho (Sếp chốt 2026-08-15)', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [
          { materialId: 30n, feasible: true, totalBars: 8 },
          { materialId: 40n, feasible: true, totalBars: 5 },
        ],
      });
      prisma.cuttingProposal.update.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.APPROVED,
        ...productionOrderRelation(),
      });
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
        { id: 40n, code: 'VTP-40', warehouseId: 810n, warehouse: { code: 'vat-tu-tp' } },
      ]);
      // Cả 2 vật tư đều có sẵn tồn đủ dùng (consumeQty > 0) để lộ ra kho xuất khác nhau.
      stockQty = 20;

      await service.approve('2', 'user-1');

      // Tóm tắt cấp cả đề xuất lấy theo dòng ĐẦU TIÊN (materialId 30n -> phoi-son-han) - không
      // còn là hằng số cố định.
      expect(prisma.purchaseProposal.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ warehouseCode: 'phoi-son-han' }) as unknown,
        }),
      );
      expect(stockReservationsService.reserve).toHaveBeenCalledWith(
        expect.objectContaining({ materialId: 30n, warehouseId: 800n, qty: 8 }),
        expect.anything(),
      );
      expect(stockReservationsService.reserve).toHaveBeenCalledWith(
        expect.objectContaining({ materialId: 40n, warehouseId: 810n, qty: 5 }),
        expect.anything(),
      );
    });

    it('chặn duyệt (409/400) nếu 1 vật tư khả thi chưa được gán Kho (Material.warehouseId null)', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [{ materialId: 30n, feasible: true, totalBars: 8 }],
      });
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-30', warehouseId: null, warehouse: null },
      ]);

      await expect(service.approve('2', 'user-1')).rejects.toThrow(BadRequestException);
      expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
    });

    // ── Lỗ 5: khoá dòng + đọc lại trạng thái BÊN TRONG transaction ────────────────
    // Kiểm tra DRAFT ở đầu approve() nằm ngoài transaction nên là đọc-rồi-ghi kinh điển. Hai
    // test dưới mô phỏng đúng ca mà nó bỏ lọt: lượt duyệt thứ hai đi qua được cổng ngoài (vẫn
    // đọc thấy DRAFT) rồi mới bị chặn ở lần đọc lại sau khi khoá.
    it('chặn (409) khi lượt duyệt khác đã đổi trạng thái giữa cổng ngoài và lúc khoá được dòng', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT, // cổng NGOÀI transaction vẫn thấy DRAFT
        lines: [{ materialId: 30n, feasible: true, totalBars: 8 }],
      });
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
      ]);
      // ...nhưng khi khoá được dòng thì lượt duyệt kia đã APPROVED xong rồi.
      lockedProposalStatus = CuttingProposalStatus.APPROVED;

      await expect(service.approve('2', 'user-1')).rejects.toThrow(ConflictException);
      // Đây mới là điều quan trọng: không đẻ đề xuất mua thứ 2 và không trừ kho lần 2.
      expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
      expect(stockReservationsService.reserve).not.toHaveBeenCalled();
      expect(prisma.cuttingProposal.update).not.toHaveBeenCalled();
    });

    it('chặn (404) khi dòng phương án biến mất trước lúc khoá được', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 2n,
        productionOrderId: 1n,
        status: CuttingProposalStatus.DRAFT,
        lines: [{ materialId: 30n, feasible: true, totalBars: 8 }],
      });
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-30', warehouseId: 800n, warehouse: { code: 'phoi-son-han' } },
      ]);
      lockedProposalStatus = null; // SELECT ... FOR UPDATE không trả dòng nào

      await expect(service.approve('2', 'user-1')).rejects.toThrow(NotFoundException);
      expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
      expect(stockReservationsService.reserve).not.toHaveBeenCalled();
    });
  });

  describe('findAll', () => {
    it('lists across every production order (no where filter) with poNumber/mfgProduct joined', async () => {
      prisma.cuttingProposal.findMany.mockResolvedValue([
        {
          id: 2n,
          productionOrderId: 1n,
          status: CuttingProposalStatus.DRAFT,
          totalBarsAll: 34,
          totalWasteMm: 472,
          wastePercentage: 0.25,
          errorMessage: null,
          requestedAt: new Date(),
          completedAt: new Date(),
          approvedAt: null,
          ...productionOrderRelation(),
        },
      ]);
      prisma.cuttingProposal.count.mockResolvedValue(1);

      const result = await service.findAll({
        page: 1,
        limit: 20,
        sortOrder: 'desc' as never,
        skip: 0,
      });

      expect(prisma.cuttingProposal.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: undefined,
          include: {
            requestedBy: { select: { firstName: true, lastName: true, username: true } },
            productionOrder: {
              include: {
                mfgProduct: true,
                productionInvoiceItem: {
                  select: { workshopId: true, salesOrder: { select: { orderCode: true } } },
                },
              },
            },
            productionInvoice: {
              include: {
                items: {
                  orderBy: { id: 'asc' },
                  include: {
                    mfgProduct: true,
                    salesOrder: { select: { orderCode: true } },
                    productionOrder: { select: { createdAt: true, floorStage: true } },
                  },
                },
              },
            },
            items: {
              include: {
                productionInvoiceItem: {
                  include: { mfgProduct: true, salesOrder: { select: { orderCode: true } } },
                },
              },
            },
          },
        }),
      );
      expect(result.data).toHaveLength(1);
      expect(result.data[0].poNumber).toBe('PO-31-1');
      expect(result.data[0].salesOrderCode).toBe('PO-31');
      expect(result.data[0].mfgProductCode).toBe('SKU-1');
    });
  });

  describe('computeDisplayStatus + lineDisplayReason (2026-08-19 - màn Cắt sắt hiển thị)', () => {
    type DisplayParts = {
      computeDisplayStatus: (proposal: {
        status: CuttingProposalStatus;
        hasInfeasibleLine: boolean;
        hasOverThreshold: boolean;
        completedAt: Date | null;
        errorMessage: string | null;
        requestedAt: Date;
        cutSource: 'SOLVER';
      }) => { displayStatus: string; displayReason: string | null };
      lineDisplayReason: (line: {
        feasible: boolean;
        timedOut: boolean | null;
        bestAchievable: unknown;
        reason: string | null;
        overThreshold: boolean | null;
        maxWastePctThreshold: unknown;
      }) => string | null;
    };
    const priv = () => service as unknown as DisplayParts;
    const base = {
      hasInfeasibleLine: false,
      hasOverThreshold: false,
      completedAt: null as Date | null,
      errorMessage: null as string | null,
      requestedAt: new Date(),
      cutSource: 'SOLVER' as const,
    };

    it('CALCULATING - status CALCULATING bất kể 2 cờ (còn trong TTL)', () => {
      const r = priv().computeDisplayStatus({
        ...base,
        status: CuttingProposalStatus.CALCULATING,
      });
      expect(r).toEqual({ displayStatus: 'CALCULATING', displayReason: null });
    });

    it('NEEDS_ACTION - CALCULATING quá TTL (solver.timeoutSeconds=300 mock + 60s biên) -> nghi treo, KHÔNG chờ mãi', () => {
      const r = priv().computeDisplayStatus({
        ...base,
        status: CuttingProposalStatus.CALCULATING,
        requestedAt: new Date(Date.now() - 400_000), // > (300+60)s
      });
      expect(r.displayStatus).toBe('NEEDS_ACTION');
      expect(r.displayReason).toContain('Nghi treo');
    });

    it('30/11/2026: CALCULATING quá TTL nhưng còn chờ trong hàng đợi -> vẫn CALCULATING, không "Nghi treo"', () => {
      queueState().queuedSolveIds.add('42');
      const r = (
        service as unknown as {
          computeDisplayStatus: (p: Record<string, unknown>) => { displayStatus: string };
        }
      ).computeDisplayStatus({
        ...base,
        id: 42n,
        status: CuttingProposalStatus.CALCULATING,
        requestedAt: new Date(Date.now() - 400_000),
      });
      expect(r.displayStatus).toBe('CALCULATING');
    });

    it('SUPERSEDED - giữ nguyên, không có displayReason', () => {
      const r = priv().computeDisplayStatus({
        ...base,
        status: CuttingProposalStatus.SUPERSEDED,
      });
      expect(r.displayStatus).toBe('SUPERSEDED');
    });

    it('NEEDS_ACTION - FAILED dùng errorMessage đã lưu làm displayReason', () => {
      const r = priv().computeDisplayStatus({
        ...base,
        status: CuttingProposalStatus.FAILED,
        errorMessage: 'Solver timeout',
      });
      expect(r).toEqual({ displayStatus: 'NEEDS_ACTION', displayReason: 'Solver timeout' });
    });

    it('30/11/2026: FAILED + errorMessage "Đã huỷ" (KHSX tự huỷ) -> CANCELLED, không phải NEEDS_ACTION', () => {
      const r = priv().computeDisplayStatus({
        ...base,
        status: CuttingProposalStatus.FAILED,
        errorMessage: 'Đã huỷ',
      });
      expect(r).toEqual({ displayStatus: 'CANCELLED', displayReason: null });
    });

    it('30/11/2026: FAILED do máy chủ khởi động lại vẫn là NEEDS_ACTION (chỉ "Đã huỷ" mới là CANCELLED)', () => {
      const r = priv().computeDisplayStatus({
        ...base,
        status: CuttingProposalStatus.FAILED,
        errorMessage: 'Máy chủ khởi động lại trong lúc tính',
      });
      expect(r.displayStatus).toBe('NEEDS_ACTION');
    });

    it('OK - APPROVED bất kể completedAt xa hay gần', () => {
      const r = priv().computeDisplayStatus({
        ...base,
        status: CuttingProposalStatus.APPROVED,
        completedAt: new Date(Date.now() - 999_000),
      });
      expect(r).toEqual({ displayStatus: 'OK', displayReason: null });
    });

    it('NEEDS_ACTION - DRAFT + hasInfeasibleLine, kể cả completedAt vừa xong (không lẫn với "đang hoàn tất")', () => {
      const r = priv().computeDisplayStatus({
        ...base,
        status: CuttingProposalStatus.DRAFT,
        hasInfeasibleLine: true,
        completedAt: new Date(),
      });
      expect(r.displayStatus).toBe('NEEDS_ACTION');
      expect(r.displayReason).toContain('không cắt được');
    });

    it('NEEDS_ACTION - DRAFT + hasOverThreshold (ưu tiên sau hasInfeasibleLine)', () => {
      const r = priv().computeDisplayStatus({
        ...base,
        status: CuttingProposalStatus.DRAFT,
        hasOverThreshold: true,
        completedAt: new Date(),
      });
      expect(r.displayStatus).toBe('NEEDS_ACTION');
      expect(r.displayReason).toContain('vượt ngưỡng');
    });

    it('CALCULATING - DRAFT, 2 cờ đều false, vừa hoàn tất <60s -> gộp vào CALCULATING chống nháy', () => {
      const r = priv().computeDisplayStatus({
        ...base,
        status: CuttingProposalStatus.DRAFT,
        completedAt: new Date(Date.now() - 5_000),
      });
      expect(r).toEqual({ displayStatus: 'CALCULATING', displayReason: null });
    });

    it('NEEDS_ACTION - DRAFT, 2 cờ đều false, hoàn tất đã lâu (>60s) -> ca priorApproved hiếm', () => {
      const r = priv().computeDisplayStatus({
        ...base,
        status: CuttingProposalStatus.DRAFT,
        completedAt: new Date(Date.now() - 120_000),
      });
      expect(r.displayStatus).toBe('NEEDS_ACTION');
      expect(r.displayReason).toContain('đã có phương án khác được duyệt trước đó');
    });

    it('lineDisplayReason - timedOut ưu tiên trước best_achievable, KHÔNG gộp chung câu (15.5-b)', () => {
      const msg = priv().lineDisplayReason({
        feasible: false,
        timedOut: true,
        bestAchievable: { length: 6000, waste_pct: 2.4, bars: 5 },
        reason: 'Hết giờ',
        overThreshold: null,
        maxWastePctThreshold: null,
      });
      expect(msg).toContain('Chưa kết luận được');
      expect(msg).not.toContain('2.4');
    });

    it('lineDisplayReason - hết giờ: KHÔNG bảo tăng SystemConfig (override trên PI thắng), KHÔNG khẳng định đã tự tính lại (2026-10-30)', () => {
      const msg = priv().lineDisplayReason({
        feasible: false,
        timedOut: true,
        bestAchievable: null,
        // Nhánh dò chiều dài hết giờ (cây chuẩn chỉ không đạt ngưỡng) - bộ giải không giải lại ×3/×6 ở nhánh này.
        reason:
          'Hết thời gian ở toàn bộ 3 chiều dài đã thử — chưa kết luận được. Hãy tăng thời gian chạy.',
        overThreshold: null,
        maxWastePctThreshold: null,
      });
      expect(msg).toBe(
        'Chưa kết luận được - hết thời gian tính mà chưa tìm ra cách cắt. Thường do máy chủ đang bận hoặc loại sắt có ' +
          'nhiều cỡ đoạn: thử tính lại lúc ít người dùng.',
      );
      expect(msg).not.toContain('SystemConfig');
      expect(msg).not.toContain('đã tự tính lại');
    });

    it('lineDisplayReason - infeasible thật kèm best_achievable -> nêu con số cụ thể', () => {
      const msg = priv().lineDisplayReason({
        feasible: false,
        timedOut: false,
        bestAchievable: { length: 6000, waste_pct: 2.4, bars: 5 },
        reason: 'Không đạt ngưỡng',
        overThreshold: null,
        maxWastePctThreshold: null,
      });
      expect(msg).toContain('2.40%');
      expect(msg).toContain('6000mm');
      expect(msg).toContain('5 cây');
    });

    it('lineDisplayReason - infeasible thật KHÔNG có best_achievable -> rơi về reason thô của solver', () => {
      const msg = priv().lineDisplayReason({
        feasible: false,
        timedOut: false,
        bestAchievable: null,
        reason: 'Có đoạn dài hơn cây sắt',
        overThreshold: null,
        maxWastePctThreshold: null,
      });
      expect(msg).toBe('Có đoạn dài hơn cây sắt');
    });

    it('lineDisplayReason - feasible + overThreshold -> nêu ngưỡng, KHÔNG gợi ý nới ngưỡng', () => {
      const msg = priv().lineDisplayReason({
        feasible: true,
        timedOut: null,
        bestAchievable: null,
        reason: null,
        overThreshold: true,
        maxWastePctThreshold: 1,
      });
      expect(msg).toContain('vượt ngưỡng hao hụt (1%)');
      expect(msg).toContain('KHÔNG tự nới ngưỡng');
    });

    it('lineDisplayReason - feasible bình thường -> null (không cần xử lý)', () => {
      const msg = priv().lineDisplayReason({
        feasible: true,
        timedOut: null,
        bestAchievable: null,
        reason: null,
        overThreshold: false,
        maxWastePctThreshold: 1,
      });
      expect(msg).toBeNull();
    });
  });

  /**
   * Phần toán cốt lõi của việc gộp. `num_sets` của solver là hệ số nhân DÙNG CHUNG cho cả bom[]
   * nên không diễn tả được "SKU A làm 10 bộ, SKU B làm 25 bộ" - phải quy về nhu cầu tuyệt đối rồi
   * gửi num_sets=1. Sai chỗ này thì solver vẫn chạy và vẫn trả kết quả, chỉ là SAI SỐ LƯỢNG một
   * cách im lặng - không có gì báo lỗi, nên phải ghim bằng test.
   */
  describe('buildInvoiceJob (gộp nhu cầu nhiều SKU vào 1 bài toán)', () => {
    const buildJob = (piId: bigint) =>
      (
        service as unknown as {
          buildInvoiceJob: (id: bigint) => Promise<{
            label: string;
            numSets: number;
            bomRows: {
              part: string;
              qty_per_set: number;
              material: string;
              cut_length: number;
              qty_per_part: number;
            }[];
          }>;
        }
      ).buildInvoiceJob(piId);

    /** 2 SKU, số lượng KHÁC nhau, dùng CHUNG cỡ đoạn 660mm của cùng loại sắt. */
    const twoSkuInvoice = () => {
      prisma.productionInvoice.findUniqueOrThrow.mockResolvedValue({
        id: 50n,
        code: 'PI-50',
        items: [
          {
            productionOrder: { id: 1n, bomRevisionId: 5n, quantity: 10 },
            mfgProduct: { factoryCode: 'BAN-J55' },
          },
          {
            productionOrder: { id: 2n, bomRevisionId: 6n, quantity: 25 },
            mfgProduct: { factoryCode: 'GHE-TY' },
          },
        ],
      });
      // C5 16/11: định mức nhiều SKU đọc 1 lần với bomRevisionId IN (...) - mock trả dòng theo từng bản định mức.
      prisma.bomPiece.findMany.mockResolvedValue([
        { bomRevisionId: 5n, pieceId: 10n, qtyPerUnit: 4 },
        { bomRevisionId: 6n, pieceId: 10n, qtyPerUnit: 4 },
      ]);
      prisma.pieceBom.findMany.mockResolvedValue([
        { ...pieceBomRow, bomRevisionId: 5n },
        { ...pieceBomRow, bomRevisionId: 6n },
      ]);
    };

    it('cộng dồn cùng (loại sắt, cỡ đoạn) của các SKU khác nhau thành MỘT nhu cầu', async () => {
      twoSkuInvoice();

      const job = await buildJob(50n);

      // 4 mảnh/bộ × 1 đoạn/mảnh × 10 bộ = 40; SKU kia = 4 × 1 × 25 = 100 -> gộp thành 140.
      expect(job.bomRows).toHaveLength(1);
      expect(job.bomRows[0].qty_per_part).toBe(140);
      expect(job.bomRows[0].material).toBe('200');
      expect(job.bomRows[0].cut_length).toBe(660);
      // Đã nhân sẵn số lượng vào từng dòng -> solver KHÔNG được nhân thêm lần nữa.
      expect(job.numSets).toBe(1);
      expect(job.bomRows[0].qty_per_set).toBe(1);
      expect(job.label).toBe('PI-50');
      // C5 16/11: hết N+1 - định mức của cả 2 SKU đọc trong ĐÚNG 1 lượt.
      expect(prisma.pieceBom.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.pieceBom.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { bomRevisionId: { in: [5n, 6n] } } }),
      );
    });

    it('giữ dấu vết SKU trong tên đoạn để đọc lại log/rawResponse còn lần ra được', async () => {
      twoSkuInvoice();
      const job = await buildJob(50n);
      expect(job.bomRows[0].part).toContain('BAN-J55');
    });

    it('báo lỗi rõ khi đợt gộp chưa có lệnh sản xuất nào (SKU chưa được duyệt)', async () => {
      prisma.productionInvoice.findUniqueOrThrow.mockResolvedValue({
        id: 50n,
        code: 'PI-50',
        items: [{ productionOrder: null, mfgProduct: { factoryCode: 'BAN-J55' } }],
      });

      await expect(buildJob(50n)).rejects.toThrow(NotFoundException);
    });

    it('mang theo thông số cắt KHSX đề nghị lúc gộp (2026-09-14) để runSolverAndSave đọc', async () => {
      prisma.productionInvoice.findUniqueOrThrow.mockResolvedValue({
        id: 50n,
        code: 'PI-50',
        solverMaxWastePctOverride: { toNumber: () => 5 },
        solverAllowCustomLength: false,
        items: [
          {
            productionOrder: { id: 1n, bomRevisionId: 5n, quantity: 10 },
            mfgProduct: { factoryCode: 'BAN-J55' },
          },
        ],
      });
      prisma.bomPiece.findMany.mockResolvedValue([{ pieceId: 10n, qtyPerUnit: 4 }]);
      prisma.pieceBom.findMany.mockResolvedValue([pieceBomRow]);

      const job = (await buildJob(50n)) as unknown as {
        maxWastePctOverride: number | null;
        allowCustomLength: boolean | null;
      };

      // Decimal của Prisma phải được quy về number ngay ở đây - runSolverAndSave dùng nó trong
      // Math.max(), truyền thẳng Decimal vào sẽ ra NaN mà không ai báo lỗi.
      expect(job.maxWastePctOverride).toBe(5);
      expect(job.allowCustomLength).toBe(false);
    });
  });
  // ─── Luồng "Solve trước → tạo PI" (2026-09-30) ──────────────────────────────────────────────
  describe('Solve trước → tạo PI', () => {
    /** Ảnh chụp 1 SKU trong lượt tính trước PI. */
    const snap = (over: Record<string, unknown> = {}) => ({
      productionInvoiceItemId: 20n,
      mfgProductId: 2n,
      bomRevisionId: 5n,
      quantity: 10,
      productionInvoiceItem: {
        mfgProduct: { factoryCode: 'SKU-1', name: 'Ghế test' },
        salesOrder: { orderCode: 'PO-31' },
      },
      ...over,
    });
    /** Phương án tính trước (DRAFT, chưa gắn PO/PI, đã tính xong không cờ chặn nào). */
    const proposalRow = (over: Record<string, unknown> = {}) => ({
      id: 70n,
      productionOrderId: null,
      productionInvoiceId: null,
      status: CuttingProposalStatus.DRAFT,
      errorMessage: null,
      hasInfeasibleLine: false,
      hasOverThreshold: false,
      solverOptions: { solverMaxWastePctOverride: 5 },
      totalBarsAll: 387,
      wastePercentage: mockDecimal(0.8),
      totalWasteMm: null,
      totalSolveSeconds: null,
      requestedAt: new Date(),
      completedAt: new Date(),
      approvedAt: null,
      items: [snap()],
      ...over,
    });
    /** SKU hiện tại y hệt lúc tính + revision ACTIVE trùng - ca "không lỗi thời". */
    const currentUnchanged = () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        { id: 20n, quantity: 10, productionInvoiceId: null },
      ]);
      prisma.bomRevision.findMany.mockResolvedValue([{ id: 5n, mfgProductId: 2n }]);
    };

    describe('requestForBatch', () => {
      const dto = { productionInvoiceItemIds: ['20'], solverMaxWastePctOverride: 5 };

      beforeEach(() => {
        prisma.productionInvoiceItem.findMany.mockResolvedValue([
          {
            id: 20n,
            mfgProductId: 2n,
            quantity: 10,
            productionInvoiceId: null,
            prodApprovalStatus: null,
            materialDeadline: null,
            stages: [],
            mfgProduct: { factoryCode: 'GHE-J55' },
          },
        ]);
        prisma.bomRevision.findMany.mockResolvedValue([{ id: 5n, mfgProductId: 2n }]);
        prisma.cuttingProposal.findMany.mockResolvedValue([]);
        prisma.cuttingProposal.create.mockResolvedValue(
          proposalRow({ status: CuttingProposalStatus.CALCULATING, completedAt: null }),
        );
        // Tiến trình nền không được chạy tiếp trong test - treo ở bước dựng đầu vào.
        prisma.cuttingProposal.findUniqueOrThrow.mockReturnValue(new Promise(() => {}));
        // Luồng mới 08/12/2026: máy mặc định công ty là MC Laser -> lượt tính không có xưởng tự gắn
        // Xưởng Phú An.
        prisma.workshop.findUnique.mockResolvedValue({ id: 1n, isActive: true, code: 'PHU_AN' });
      });

      it('chụp BOM revision ACTIVE + số lượng từng SKU và lưu thông số cắt vào solverOptions', async () => {
        const result = await service.requestForBatch(dto, 'user-khsx');

        expect(prisma.cuttingProposal.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: {
              requestedById: 'user-khsx',
              solverOptions: { solverMaxWastePctOverride: 5, workshopId: '1' },
              items: {
                create: [
                  {
                    productionInvoiceItemId: 20n,
                    mfgProductId: 2n,
                    bomRevisionId: 5n,
                    quantity: 10,
                  },
                ],
              },
            },
          }),
        );
        expect(result.preSolved).toBe(true);
        expect(result.mfgProductCode).toBe('SKU-1');
        expect(result.status).toBe(CuttingProposalStatus.CALCULATING);
      });

      it('máy cắt KHSX chọn đi vào solverOptions; không gửi (hoặc null) = KHÔNG có khoá -> theo mặc định công ty, không thừa hưởng máy của lượt trước', async () => {
        await service.requestForBatch(
          { productionInvoiceItemIds: ['20'], solverMachine: 'tu_dong' } as never,
          'user-khsx',
        );
        expect(prisma.cuttingProposal.create).toHaveBeenLastCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              solverOptions: { solverMachine: 'tu_dong' },
            }) as unknown,
          }),
        );

        await service.requestForBatch({ productionInvoiceItemIds: ['20'] }, 'user-khsx');
        await service.requestForBatch(
          { productionInvoiceItemIds: ['20'], solverMachine: null } as never,
          'user-khsx',
        );
        const calls = prisma.cuttingProposal.create.mock.calls as unknown as [
          { data: { solverOptions?: unknown } },
        ][];
        // Không khoá máy -> máy mặc định công ty (MC Laser) -> chỉ còn xưởng Phú An tự gắn.
        expect(calls[1][0].data.solverOptions).toEqual({ workshopId: '1' });
        expect(calls[2][0].data.solverOptions).toEqual({ workshopId: '1' });
      });

      it('workshopId đi vào solverOptions sau khi kiểm xưởng tồn tại + đang hoạt động; thiếu workshopId vẫn tính như cũ', async () => {
        prisma.workshop.findUnique.mockResolvedValue({ id: 3n, isActive: true });
        await service.requestForBatch(
          { productionInvoiceItemIds: ['20'], workshopId: '3' },
          'user-khsx',
        );
        expect(prisma.cuttingProposal.create).toHaveBeenLastCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ solverOptions: { workshopId: '3' } }) as unknown,
          }),
        );

        prisma.workshop.findUnique.mockClear();
        await service.requestForBatch(
          { productionInvoiceItemIds: ['20'], solverMachine: 'tu_dong' } as never,
          'user-khsx',
        );
        expect(prisma.workshop.findUnique).not.toHaveBeenCalled();
        const calls = prisma.cuttingProposal.create.mock.calls as unknown as [
          { data: { solverOptions?: unknown } },
        ][];
        expect(calls[1][0].data.solverOptions).toEqual({ solverMachine: 'tu_dong' });
      });

      describe('Luồng mới 08/12/2026: QLSX tính không theo xưởng, MC Laser = Xưởng Phú An', () => {
        it('chọn MC Laser (hoặc máy mặc định có Laser) mà không có xưởng -> tính cho Xưởng Phú An', async () => {
          prisma.workshop.findUnique.mockResolvedValue({ id: 1n, isActive: true, code: 'PHU_AN' });
          await service.requestForBatch(
            { productionInvoiceItemIds: ['20'], solverMachine: 'laser' } as never,
            'u-qlsx',
          );
          expect(prisma.workshop.findUnique).toHaveBeenCalledWith({
            where: { code: 'PHU_AN' },
            select: { id: true, isActive: true },
          });
          expect(prisma.cuttingProposal.create).toHaveBeenLastCalledWith(
            expect.objectContaining({
              data: expect.objectContaining({
                solverOptions: expect.objectContaining({
                  workshopId: '1',
                  solverMachine: 'laser',
                }) as object,
              }) as object,
            }),
          );
        });

        it('chọn MC Tự động -> tính không theo xưởng (KHSX chọn xưởng sau)', async () => {
          await service.requestForBatch(
            { productionInvoiceItemIds: ['20'], solverMachine: 'tu_dong' } as never,
            'u-qlsx',
          );
          const calls = prisma.cuttingProposal.create.mock.calls as unknown as [
            { data: { solverOptions?: Record<string, unknown> } },
          ][];
          expect(calls.at(-1)![0].data.solverOptions?.workshopId).toBeUndefined();
        });

        it('không có Xưởng Phú An mà chọn MC Laser -> 400', async () => {
          prisma.workshop.findUnique.mockResolvedValue(null);
          await expect(
            service.requestForBatch(
              { productionInvoiceItemIds: ['20'], solverMachine: 'laser' } as never,
              'u',
            ),
          ).rejects.toThrow(/Xưởng Phú An/);
        });
      });

      describe('chặn quy cách ngoài bảng số cây/bó của MC Tự động (13/11/2026)', () => {
        const table = { V20: [14, 16] };
        const tuDongConfig = (over: Record<string, unknown> = {}) =>
          prisma.systemConfig.findUniqueOrThrow.mockResolvedValue({
            ...systemConfig,
            solverMachine: 'tu_dong',
            solverBundleFactorsBySpec: table,
            ...over,
          });
        const usedMaterials = (...mats: { id: bigint; name: string; spec: string }[]) => {
          prisma.pieceBom.findMany.mockResolvedValue(
            mats.map((m) => ({ segmentSpec: { materialId: m.id } })),
          );
          prisma.material.findMany.mockResolvedValue(mats);
        };

        it('máy hiệu lực tu_dong + có quy cách ngoài bảng -> 400 liệt kê từng quy cách, không tạo lượt tính', async () => {
          tuDongConfig();
          usedMaterials(
            { id: 200n, name: 'Sắt vuông 6zem', spec: '20' },
            { id: 201n, name: 'Sắt vuông 6zem', spec: '25' },
            { id: 202n, name: 'Sắt hộp 7zem', spec: '20x40' },
          );

          const call = service.requestForBatch(dto, 'user-khsx');

          await expect(call).rejects.toThrow(BadRequestException);
          await expect(call).rejects.toThrow(
            'Quy cách V25 (Sắt vuông 6zem · 25), H20-40 (Sắt hộp 7zem · 20x40) chưa có trong bảng số cây/bó của MC Tự động. Hỏi Sếp số cây/bó rồi nhờ Admin thêm vào Cấu hình hệ thống › Máy cắt, sau đó tính lại.',
          );
          expect(prisma.cuttingProposal.create).not.toHaveBeenCalled();
        });

        it('mọi quy cách đều có trong bảng -> tính bình thường', async () => {
          tuDongConfig();
          usedMaterials({ id: 200n, name: 'Sắt vuông 6zem', spec: '20' });
          await service.requestForBatch(dto, 'user-khsx');
          expect(prisma.cuttingProposal.create).toHaveBeenCalled();
        });

        it('MC Laser (mặc định công ty hoặc KHSX chọn) -> không chặn', async () => {
          tuDongConfig({ solverMachine: 'laser' });
          usedMaterials({ id: 201n, name: 'Sắt vuông 6zem', spec: '25' });
          await service.requestForBatch(dto, 'user-khsx');
          expect(prisma.cuttingProposal.create).toHaveBeenCalledTimes(1);
          expect(prisma.material.findMany).not.toHaveBeenCalled();
        });

        it('KHSX chọn MC Tự động cho đợt (mặc định công ty là laser) -> chặn', async () => {
          tuDongConfig({ solverMachine: 'laser' });
          usedMaterials({ id: 201n, name: 'Sắt vuông 6zem', spec: '25' });
          await expect(
            service.requestForBatch(
              { productionInvoiceItemIds: ['20'], solverMachine: 'tu_dong' } as never,
              'user-khsx',
            ),
          ).rejects.toThrow(/V25/);
        });

        it('xưởng bị khoá laser đè lựa chọn tu_dong -> không chặn; xưởng khoá tu_dong -> chặn dù KHSX chọn laser', async () => {
          tuDongConfig({ solverMachineByWorkshop: { PHU_AN: 'laser', PHUOC_AN: 'tu_dong' } });
          usedMaterials({ id: 201n, name: 'Sắt vuông 6zem', spec: '25' });
          prisma.workshop.findUnique.mockResolvedValueOnce({
            id: 3n,
            code: 'PHU_AN',
            isActive: true,
          });
          await service.requestForBatch(
            {
              productionInvoiceItemIds: ['20'],
              workshopId: '3',
              solverMachine: 'tu_dong',
            } as never,
            'user-khsx',
          );
          expect(prisma.cuttingProposal.create).toHaveBeenCalledTimes(1);

          prisma.workshop.findUnique.mockResolvedValueOnce({
            id: 4n,
            code: 'PHUOC_AN',
            isActive: true,
          });
          await expect(
            service.requestForBatch(
              {
                productionInvoiceItemIds: ['20'],
                workshopId: '4',
                solverMachine: 'laser',
              } as never,
              'user-khsx',
            ),
          ).rejects.toThrow(/V25/);
        });

        it('bảng rỗng -> không chặn, không tra vật tư', async () => {
          tuDongConfig({ solverBundleFactorsBySpec: {} });
          usedMaterials({ id: 201n, name: 'Sắt vuông 6zem', spec: '25' });
          await service.requestForBatch(dto, 'user-khsx');
          expect(prisma.cuttingProposal.create).toHaveBeenCalled();
          expect(prisma.material.findMany).not.toHaveBeenCalled();
        });
      });

      it('CHẶN (400, tiếng Việt) khi xưởng không tồn tại hoặc đã ngừng hoạt động - không tạo lượt tính', async () => {
        prisma.workshop.findUnique.mockResolvedValueOnce(null);
        await expect(
          service.requestForBatch(
            { productionInvoiceItemIds: ['20'], workshopId: '99' },
            'user-khsx',
          ),
        ).rejects.toThrow(BadRequestException);

        prisma.workshop.findUnique.mockResolvedValueOnce({ id: 3n, isActive: false });
        await expect(
          service.requestForBatch(
            { productionInvoiceItemIds: ['20'], workshopId: '3' },
            'user-khsx',
          ),
        ).rejects.toThrow(/không tồn tại hoặc đã ngừng hoạt động/);
        expect(prisma.cuttingProposal.create).not.toHaveBeenCalled();
      });

      it('GIỮ lượt cũ dùng được (DRAFT) để KHSX so sánh/có đường lui; chỉ dọn lượt lỗi và lượt vô nghiệm', async () => {
        const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
        prisma.cuttingProposal.findMany.mockResolvedValue([
          {
            id: 60n,
            source: 'SOLVER',
            status: CuttingProposalStatus.DRAFT,
            requestedAt: at(5),
            hasInfeasibleLine: false,
          },
          {
            id: 61n,
            source: 'SOLVER',
            status: CuttingProposalStatus.FAILED,
            requestedAt: at(4),
            hasInfeasibleLine: false,
          },
          {
            id: 62n,
            source: 'SOLVER',
            status: CuttingProposalStatus.DRAFT,
            requestedAt: at(3),
            hasInfeasibleLine: true,
          },
        ]);

        await service.requestForBatch(dto, 'user-khsx');

        // 60 (dùng được) được GIỮ; 61 (lỗi) và 62 (vô nghiệm, không dùng được) bị dọn.
        expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith({
          where: { id: { in: [61n, 62n] } },
          data: { status: CuttingProposalStatus.SUPERSEDED },
        });
      });

      it('tối đa 3 thẻ dùng được/tổ hợp: lượt dùng được cũ hơn 2 lượt mới nhất bị dọn', async () => {
        const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
        prisma.cuttingProposal.findMany.mockResolvedValue([
          {
            id: 70n,
            source: 'SOLVER',
            status: CuttingProposalStatus.DRAFT,
            requestedAt: at(30),
            hasInfeasibleLine: false,
          },
          {
            id: 71n,
            source: 'SOLVER',
            status: CuttingProposalStatus.DRAFT,
            requestedAt: at(20),
            hasInfeasibleLine: false,
          },
          {
            id: 72n,
            source: 'SOLVER',
            status: CuttingProposalStatus.DRAFT,
            requestedAt: at(10),
            hasInfeasibleLine: false,
          },
        ]);

        await service.requestForBatch(dto, 'user-khsx');

        expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith({
          where: { id: { in: [70n] } },
          data: { status: CuttingProposalStatus.SUPERSEDED },
        });
      });

      // 29/12/2026: 1 xưởng nhập từ tool, xưởng kia ERP tự tính thì 2 loại nháp của cùng SKU nằm chung danh sách.
      describe('nháp ERP tính và bảng cắt nhập của cùng SKU', () => {
        const draft = (id: bigint, source: string, minutesAgo: number) => ({
          id,
          source,
          status: CuttingProposalStatus.DRAFT,
          requestedAt: new Date(Date.now() - minutesAgo * 60_000),
          hasInfeasibleLine: false,
        });
        const expectDropped = (...ids: bigint[]) =>
          expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith({
            where: { id: { in: ids } },
            data: { status: CuttingProposalStatus.SUPERSEDED },
          });

        it('QLSX tính: chỉ dọn nháp ERP tính, bảng đã nhập cũ nhất vẫn còn', async () => {
          prisma.cuttingProposal.findMany.mockResolvedValue([
            draft(69n, 'IMPORT', 40),
            draft(70n, 'SOLVER', 30),
            draft(71n, 'SOLVER', 20),
            draft(72n, 'SOLVER', 10),
          ]);

          await service.requestForBatch(dto, 'user-khsx');

          expectDropped(70n);
        });

        it('thống kê nhập: chỉ dọn bảng đã nhập', async () => {
          prisma.cuttingProposal.findMany.mockResolvedValue([
            draft(69n, 'SOLVER', 40),
            draft(70n, 'IMPORT', 30),
            draft(71n, 'IMPORT', 20),
            draft(72n, 'IMPORT', 10),
          ]);

          await service.prepareBatchDraftInTx(prisma as never, {
            itemIds: [20n],
            wantedQty: new Map(),
            options: {},
            actorUserId: 'user-tk',
            workshopCode: null,
            source: 'IMPORT',
            timeoutSeconds: 60,
          });

          expectDropped(70n);
        });
      });

      it('CHẶN (409) khi đang có lượt tính CALCULATING chưa quá hạn chứa cùng SKU', async () => {
        prisma.cuttingProposal.findMany.mockResolvedValue([
          { id: 60n, status: CuttingProposalStatus.CALCULATING, requestedAt: new Date() },
        ]);

        await expect(service.requestForBatch(dto, 'user-khsx')).rejects.toThrow(ConflictException);
        expect(prisma.cuttingProposal.create).not.toHaveBeenCalled();
      });

      it('lượt CALCULATING đã quá hạn timeout (tiến trình nền coi như chết) thì bị thay thế, không chặn', async () => {
        prisma.cuttingProposal.findMany.mockResolvedValue([
          {
            id: 60n,
            status: CuttingProposalStatus.CALCULATING,
            requestedAt: new Date(Date.now() - (300 + 60 + 5) * 1000),
          },
        ]);

        await service.requestForBatch(dto, 'user-khsx');

        expect(prisma.cuttingProposal.updateMany).toHaveBeenCalled();
        expect(prisma.cuttingProposal.create).toHaveBeenCalled();
      });

      it('CHẶN SKU đã gom vào PI hoặc đã duyệt', async () => {
        prisma.productionInvoiceItem.findMany.mockResolvedValue([
          {
            id: 20n,
            mfgProductId: 2n,
            quantity: 10,
            productionInvoiceId: 7n,
            prodApprovalStatus: null,
            materialDeadline: null,
            stages: [],
            mfgProduct: { factoryCode: 'GHE-J55' },
          },
        ]);

        await expect(service.requestForBatch(dto, 'user-khsx')).rejects.toThrow(ConflictException);
        expect(prisma.cuttingProposal.create).not.toHaveBeenCalled();
      });

      it('CHẶN SKU chưa có định mức ACTIVE', async () => {
        prisma.bomRevision.findMany.mockResolvedValue([]);

        await expect(service.requestForBatch(dto, 'user-khsx')).rejects.toThrow(ConflictException);
      });

      it('báo 404 khi có id SKU không tồn tại', async () => {
        prisma.productionInvoiceItem.findMany.mockResolvedValue([]);

        await expect(service.requestForBatch(dto, 'user-khsx')).rejects.toThrow(NotFoundException);
      });

      describe('Tính cắt nháp đợt 4: làm ít hơn số bộ', () => {
        it('số bộ chọn ít hơn -> ảnh chụp mang đúng số chọn + ghi partialQuantities', async () => {
          await service.requestForBatch(
            { ...dto, quantities: [{ productionInvoiceItemId: '20', quantity: 6 }] },
            'user-khsx',
          );
          expect(prisma.cuttingProposal.create).toHaveBeenCalledWith(
            expect.objectContaining({
              data: expect.objectContaining({
                solverOptions: {
                  solverMaxWastePctOverride: 5,
                  partialQuantities: { '20': 6 },
                  workshopId: '1',
                },
                items: { create: [expect.objectContaining({ quantity: 6 })] },
              }) as unknown,
            }),
          );
        });

        it('số bộ chọn bằng số của dòng = làm đủ, không ghi partialQuantities', async () => {
          await service.requestForBatch(
            { ...dto, quantities: [{ productionInvoiceItemId: '20', quantity: 10 }] },
            'user-khsx',
          );
          const data = (prisma.cuttingProposal.create.mock.calls as unknown[][])[0][0] as {
            data: { solverOptions: Record<string, unknown> };
          };
          expect(data.data.solverOptions).toEqual({
            solverMaxWastePctOverride: 5,
            workshopId: '1',
          });
        });

        it('số bộ chọn vượt số của dòng -> 400, không tạo lượt', async () => {
          await expect(
            service.requestForBatch(
              { ...dto, quantities: [{ productionInvoiceItemId: '20', quantity: 11 }] },
              'user-khsx',
            ),
          ).rejects.toThrow(/chọn 11 bộ nhưng dòng chỉ còn 10/);
          expect(prisma.cuttingProposal.create).not.toHaveBeenCalled();
        });

        it('"1 SKU chỉ ở 1 nháp chờ duyệt": phần trước của cùng dòng đơn còn ở lệnh chờ duyệt -> 409', async () => {
          prisma.productionInvoiceItem.findMany
            .mockResolvedValueOnce([
              {
                id: 21n,
                mfgProductId: 2n,
                quantity: 4,
                productionInvoiceId: null,
                prodApprovalStatus: null,
                materialDeadline: null,
                salesOrderItemId: 300n,
                stages: [],
                mfgProduct: { factoryCode: 'GHE-J55' },
                salesOrder: { orderCode: 'PO-31' },
              },
            ])
            .mockResolvedValueOnce([
              {
                salesOrderItemId: 300n,
                quantity: 6,
                lsxCode: 'THUD-310',
                productionInvoice: { code: 'PI-9' },
              },
            ]);

          await expect(
            service.requestForBatch({ productionInvoiceItemIds: ['21'] }, 'user-khsx'),
          ).rejects.toThrow(/phần 6 bộ trước của dòng đơn này đang ở lệnh THUD-310 chờ duyệt/);
          expect(prisma.productionInvoiceItem.findMany).toHaveBeenLastCalledWith(
            expect.objectContaining({
              where: {
                salesOrderItemId: { in: [300n] },
                id: { notIn: [21n] },
                cancelledAt: null,
                productionOrder: { is: null },
                productionInvoiceId: { not: null },
              },
            }),
          );
          expect(prisma.cuttingProposal.create).not.toHaveBeenCalled();
        });
      });
    });

    describe('getProposalLineWaste - hao hụt THẬT từng loại sắt của phương án (bằng chứng đặc cách)', () => {
      it('trả % thật (số, không phải chuỗi Decimal) + cây đã chọn; dòng vô nghiệm = null', async () => {
        prisma.cuttingProposalLine.findMany.mockResolvedValue([
          {
            feasible: true,
            wastePercentage: mockDecimal(55.833),
            bestStockLengthMm: 6000,
            material: { code: 'SAT-VUONG-50X50' },
          },
          {
            feasible: false,
            wastePercentage: null,
            bestStockLengthMm: null,
            material: { code: 'SAT-HOP-10X20' },
          },
        ]);

        await expect(service.getProposalLineWaste(70n)).resolves.toEqual([
          { materialCode: 'SAT-VUONG-50X50', wastePct: 55.833, stockLengthMm: 6000 },
          { materialCode: 'SAT-HOP-10X20', wastePct: null, stockLengthMm: null },
        ]);
        expect(prisma.cuttingProposalLine.findMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: { cuttingProposalId: 70n } }),
        );
      });
    });

    describe('assertReadyForInvoice - cổng "được tạo lệnh sản xuất từ phương án này"', () => {
      beforeEach(() => {
        currentUnchanged();
      });

      it('phương án DRAFT, không cờ chặn, chưa lỗi thời -> qua, trả thông số cắt đã dùng', async () => {
        prisma.cuttingProposal.findUnique.mockResolvedValue(proposalRow());

        const result = await service.assertReadyForInvoice('70', [20n]);

        expect(result).toEqual({
          id: 70n,
          solverOptions: { solverMaxWastePctOverride: 5 },
          usedMachine: null, // phương án cũ chưa ghi máy trong requestParams
        });
      });

      it('trả máy THỰC SỰ đã dùng (requestParams.machine) để PI chốt, kể cả khi solverOptions không có máy', async () => {
        prisma.cuttingProposal.findUnique.mockResolvedValue(
          proposalRow({ requestParams: { machine: 'tu_dong' } }),
        );

        const result = await service.assertReadyForInvoice('70', [20n]);

        expect(result.usedMachine).toBe('tu_dong');
        expect(result.solverOptions).not.toHaveProperty('solverMachine');
      });

      it.each([
        ['có loại sắt không có cách cắt nào', { hasInfeasibleLine: true }, /không có cách cắt nào/],
        ['vẫn đang tính', { status: CuttingProposalStatus.CALCULATING }, /đang tính/],
        [
          'solver lỗi',
          { status: CuttingProposalStatus.FAILED, errorMessage: 'hết giờ' },
          /Solver lỗi: hết giờ/,
        ],
        [
          'đã bị thay bằng lượt mới',
          { status: CuttingProposalStatus.SUPERSEDED },
          /Phương án cắt này vừa bị xoá hoặc đã được thay - tải lại trang/,
        ],
      ])('CHẶN khi %s', async (_label, over, message) => {
        prisma.cuttingProposal.findUnique.mockResolvedValue(proposalRow(over));

        await expect(service.assertReadyForInvoice('70', [20n])).rejects.toThrow(message);
      });

      it('lý do vô nghiệm THEO CHẾ ĐỘ ĐANG DÙNG: chưa nới ngưỡng -> khuyên chọn "Chấp nhận hao hụt cao hơn"', async () => {
        prisma.cuttingProposal.findUnique.mockResolvedValue(
          proposalRow({ hasInfeasibleLine: true, solverOptions: {} }),
        );

        await expect(service.assertReadyForInvoice('70', [20n])).rejects.toThrow(
          /đạt ngưỡng hao hụt hiện tại - chọn chế độ “Chấp nhận hao hụt cao hơn”/,
        );
      });

      it.each([
        ['chỉ cây đã định (đơn gấp từ 2026-10-24)', false],
        ['phương án cũ còn cho dò chiều dài', true],
      ])(
        'đang Ở chế độ "Chấp nhận hao hụt cao hơn" mà vẫn vô nghiệm (%s) -> KHÔNG khuyên chọn lại chế độ đó, KHÔNG khuyên bỏ tick/dò chiều dài (proposal 191)',
        async (_label, allowCustom) => {
          prisma.cuttingProposal.findUnique.mockResolvedValue(
            proposalRow({
              hasInfeasibleLine: true,
              solverOptions: {
                solverMaxWastePctOverride: 100,
                solverAllowCustomLength: allowCustom,
              },
            }),
          );

          const err = (await service
            .assertReadyForInvoice('70', [20n])
            .catch((e: Error) => e)) as Error;
          expect(err.message).toContain('dù đã chọn chế độ “Chấp nhận hao hụt cao hơn”');
          expect(err.message).not.toMatch(/ - chọn chế độ “Chấp nhận/);
          // ô tick "Giữ đúng chiều dài đã định" đã bỏ khỏi FE - đơn gấp chỉ cắt trên cây đã định
          expect(err.message).not.toMatch(/tick|Giữ đúng chiều dài|dò chiều dài/);
          expect(err.message).toContain('chọn MC Laser');
          expect(err.message).toContain('gộp thêm SKU');
        },
      );

      it('vượt ngưỡng hao hụt KHÔNG chặn (KHSX đã tự nâng được ngưỡng) - vẫn tạo được lệnh', async () => {
        prisma.cuttingProposal.findUnique.mockResolvedValue(
          proposalRow({ hasOverThreshold: true }),
        );

        await expect(service.assertReadyForInvoice('70', [20n])).resolves.toMatchObject({
          id: 70n,
        });
      });

      it('CHẶN khi SỐ LƯỢNG SKU đã đổi kể từ lúc tính (lỗi thời)', async () => {
        prisma.cuttingProposal.findUnique.mockResolvedValue(proposalRow());
        prisma.productionInvoiceItem.findMany.mockResolvedValue([
          { id: 20n, quantity: 12, productionInvoiceId: null },
        ]);

        await expect(service.assertReadyForInvoice('70', [20n])).rejects.toThrow(/Số lượng/);
      });

      it('Tính cắt nháp đợt 4: phương án làm ít hơn số bộ - dòng còn nhiều hơn / bằng phần đã tính vẫn dùng được', async () => {
        prisma.cuttingProposal.findUnique.mockResolvedValue(
          proposalRow({ solverOptions: { partialQuantities: { '20': 10 } } }),
        );
        prisma.productionInvoiceItem.findMany.mockResolvedValue([
          { id: 20n, quantity: 25, productionInvoiceId: null },
        ]);

        await expect(service.assertReadyForInvoice('70', [20n])).resolves.toMatchObject({
          id: 70n,
        });
      });

      it('Tính cắt nháp đợt 4: phương án làm ít hơn số bộ - dòng giảm dưới phần đã tính -> lỗi thời', async () => {
        prisma.cuttingProposal.findUnique.mockResolvedValue(
          proposalRow({ solverOptions: { partialQuantities: { '20': 10 } } }),
        );
        prisma.productionInvoiceItem.findMany.mockResolvedValue([
          { id: 20n, quantity: 8, productionInvoiceId: null },
        ]);

        await expect(service.assertReadyForInvoice('70', [20n])).rejects.toThrow(
          /đã giảm còn 8, ít hơn 10 bộ đã chọn tính/,
        );
      });

      it('CHẶN khi ĐỊNH MỨC ACTIVE của SKU đã đổi sang revision khác (lỗi thời)', async () => {
        prisma.cuttingProposal.findUnique.mockResolvedValue(proposalRow());
        prisma.bomRevision.findMany.mockResolvedValue([{ id: 6n, mfgProductId: 2n }]);

        await expect(service.assertReadyForInvoice('70', [20n])).rejects.toThrow(/Định mức/);
      });

      it('CHẶN khi 1 SKU đã bị gom vào PI khác kể từ lúc tính', async () => {
        prisma.cuttingProposal.findUnique.mockResolvedValue(proposalRow());
        prisma.productionInvoiceItem.findMany.mockResolvedValue([
          { id: 20n, quantity: 10, productionInvoiceId: 9n },
        ]);

        await expect(service.assertReadyForInvoice('70', [20n])).rejects.toThrow(/gom vào lệnh/);
      });

      it('CHẶN khi tập SKU KHSX gửi lệch với tập đã tính', async () => {
        prisma.cuttingProposal.findUnique.mockResolvedValue(proposalRow());

        await expect(service.assertReadyForInvoice('70', [20n, 21n])).rejects.toThrow(
          /Tập SKU không khớp/,
        );
      });

      it('CHẶN phương án đã gắn PI (không tạo 2 lệnh từ 1 lượt tính)', async () => {
        prisma.cuttingProposal.findUnique.mockResolvedValue(
          proposalRow({ productionInvoiceId: 7n }),
        );

        await expect(service.assertReadyForInvoice('70', [20n])).rejects.toThrow(/đã được dùng/);
      });

      it('CHẶN phương án không phải lượt tính trước (không có ảnh chụp đầu vào)', async () => {
        prisma.cuttingProposal.findUnique.mockResolvedValue(proposalRow({ items: [] }));

        await expect(service.assertReadyForInvoice('70', [20n])).rejects.toThrow(
          /không phải lượt tính trước/,
        );
      });

      it('báo 404 khi phương án không tồn tại', async () => {
        prisma.cuttingProposal.findUnique.mockResolvedValue(null);

        await expect(service.assertReadyForInvoice('70', [20n])).rejects.toThrow(NotFoundException);
      });
    });

    describe('attachToInvoice / releaseForInvoice', () => {
      it('gắn phương án bằng updateMany CÓ ĐIỀU KIỆN; count=0 (đã bị dùng) -> 409', async () => {
        prisma.cuttingProposal.updateMany.mockResolvedValueOnce({ count: 1 });
        prisma.cuttingProposalItem.findMany.mockResolvedValueOnce([
          { productionInvoiceItemId: 20n },
        ]);
        await service.attachToInvoice(prisma as never, 70n, 50n);
        expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith({
          where: {
            id: 70n,
            productionOrderId: null,
            productionInvoiceId: null,
            status: CuttingProposalStatus.DRAFT,
          },
          data: { productionInvoiceId: 50n },
        });
        // Các lượt tính KHÁC (chưa gắn PI) của cùng SKU thành vô nghĩa -> SUPERSEDED.
        expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith({
          where: expect.objectContaining({
            id: { not: 70n },
            productionInvoiceId: null,
            // CS4 19/11: cả lượt đang tính / "nghi treo" của cùng SKU
            status: {
              in: [
                CuttingProposalStatus.CALCULATING,
                CuttingProposalStatus.DRAFT,
                CuttingProposalStatus.FAILED,
              ],
            },
            items: { some: { productionInvoiceItemId: { in: [20n] } } },
          }) as unknown,
          data: { status: CuttingProposalStatus.SUPERSEDED },
        });

        prisma.cuttingProposal.updateMany.mockResolvedValueOnce({ count: 0 });
        await expect(service.attachToInvoice(prisma as never, 70n, 51n)).rejects.toThrow(
          ConflictException,
        );
      });

      describe('Tính cắt nháp đợt 4: tách dòng lúc tạo lệnh', () => {
        const row = (over: Record<string, unknown> = {}) => ({
          id: 20n,
          quantity: 25,
          productionInvoiceId: 50n,
          salesOrderId: 31n,
          salesOrderItemId: 300n,
          mfgProductId: 2n,
          productVariantId: null,
          wireMaterialId: 7n,
          cushionMaterialId: null,
          materialDeadline: new Date('2026-12-20'),
          finishedMaterialDeadline: null,
          deliveryDeadline: new Date('2026-12-30'),
          stages: [{ stageType: 'DAN', deadline: new Date('2026-12-24') }],
          mfgProduct: { factoryCode: 'GHE-J55' },
          salesOrder: { orderCode: 'PO-31' },
          ...over,
        });
        const proposal = (partial: Record<string, number> | undefined, qty = 10) => ({
          solverOptions: partial ? { partialQuantities: partial } : {},
          items: [{ productionInvoiceItemId: 20n, quantity: qty }],
        });

        it('dòng gốc còn đúng số đã tính; phần còn lại thành dòng MỚI chưa gom, cùng dòng đơn/dây/hạn/mốc', async () => {
          prisma.cuttingProposal.findUnique.mockResolvedValueOnce(proposal({ '20': 10 }));
          prisma.productionInvoiceItem.findMany
            .mockResolvedValueOnce([row()]) // dòng của phương án
            .mockResolvedValueOnce([]); // không có phần khác đang chờ duyệt

          await service.attachToInvoice(prisma as never, 70n, 50n);

          expect(prisma.productionInvoiceItem.updateMany).toHaveBeenCalledWith({
            where: { id: 20n, quantity: 25, productionInvoiceId: 50n },
            data: { quantity: 10 },
          });
          expect(prisma.productionInvoiceItem.create).toHaveBeenCalledWith({
            data: {
              productionInvoiceId: null,
              salesOrderId: 31n,
              salesOrderItemId: 300n,
              mfgProductId: 2n,
              productVariantId: null,
              wireMaterialId: 7n,
              cushionMaterialId: null,
              quantity: 15,
              materialDeadline: new Date('2026-12-20'),
              finishedMaterialDeadline: null,
              deliveryDeadline: new Date('2026-12-30'),
              stages: { create: [{ stageType: 'DAN', deadline: new Date('2026-12-24') }] },
            },
          });
        });

        it('làm đủ (không partialQuantities) hoặc dòng đã bằng phần tính -> không tách', async () => {
          prisma.cuttingProposal.findUnique.mockResolvedValueOnce(proposal(undefined));
          prisma.productionInvoiceItem.findMany
            .mockResolvedValueOnce([row({ quantity: 10 })])
            .mockResolvedValueOnce([]);
          await service.attachToInvoice(prisma as never, 70n, 50n);

          prisma.cuttingProposal.findUnique.mockResolvedValueOnce(proposal({ '20': 10 }));
          prisma.productionInvoiceItem.findMany
            .mockResolvedValueOnce([row({ quantity: 10 })])
            .mockResolvedValueOnce([]);
          await service.attachToInvoice(prisma as never, 70n, 50n);

          expect(prisma.productionInvoiceItem.create).not.toHaveBeenCalled();
        });

        it('Sales sửa số chen giữa (updateMany có điều kiện count 0) -> 409', async () => {
          prisma.cuttingProposal.findUnique.mockResolvedValueOnce(proposal({ '20': 10 }));
          prisma.productionInvoiceItem.findMany
            .mockResolvedValueOnce([row()])
            .mockResolvedValueOnce([]);
          prisma.productionInvoiceItem.updateMany.mockResolvedValueOnce({ count: 0 });

          await expect(service.attachToInvoice(prisma as never, 70n, 50n)).rejects.toThrow(
            /số bộ của dòng vừa đổi/,
          );
          expect(prisma.productionInvoiceItem.create).not.toHaveBeenCalled();
        });

        it('phần khác của cùng dòng đơn vừa vào lệnh khác chờ duyệt (lách cổng lúc tính) -> 409, bỏ qua lệnh đang tạo', async () => {
          prisma.cuttingProposal.findUnique.mockResolvedValueOnce(proposal({ '20': 10 }));
          prisma.productionInvoiceItem.findMany
            .mockResolvedValueOnce([row()])
            .mockResolvedValueOnce([
              {
                salesOrderItemId: 300n,
                quantity: 5,
                lsxCode: null,
                productionInvoice: { code: 'PI-8' },
              },
            ]);

          await expect(service.attachToInvoice(prisma as never, 70n, 50n)).rejects.toThrow(
            /lệnh PI-8 chờ duyệt/,
          );
          expect(prisma.productionInvoiceItem.findMany).toHaveBeenLastCalledWith(
            expect.objectContaining({
              where: expect.objectContaining({
                productionInvoiceId: { not: null, notIn: [50n] },
              }) as unknown,
            }),
          );
        });
      });

      it('gỡ phương án khỏi PI: SUPERSEDED + productionInvoiceId=null (để xoá PI không vướng FK)', async () => {
        await service.releaseForInvoice(prisma as never, 50n);

        expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith({
          where: expect.objectContaining({ productionInvoiceId: 50n }) as unknown,
          data: { status: CuttingProposalStatus.SUPERSEDED, productionInvoiceId: null },
        });
      });

      it('CS1 19/11: gỡ cả phương án neo cả lệnh (không có dòng ghim SKU) - điều kiện không còn lọc items', async () => {
        await service.releaseForInvoice(prisma as never, 50n);
        const call = (prisma.cuttingProposal.updateMany.mock.calls as unknown[][])[0][0] as {
          where: Record<string, unknown>;
        };
        expect(call.where).not.toHaveProperty('items');
      });
    });

    describe('assertReadyForApproval - cổng lúc Sếp duyệt', () => {
      it('trả revision đã chụp của từng SKU để PO ghim đúng bản đã tính', async () => {
        currentUnchanged();
        // SKU lúc này nằm trong PI 50 (không còn "chưa gom").
        prisma.productionInvoiceItem.findMany.mockResolvedValue([
          { id: 20n, quantity: 10, productionInvoiceId: 50n },
        ]);
        prisma.cuttingProposal.findUnique.mockResolvedValue(
          proposalRow({ productionInvoiceId: 50n, lines: [] }),
        );

        const { revisionByItemId } = await service.assertReadyForApproval(70n, 50n);

        expect(revisionByItemId.get(20n)).toBe(5n);
      });

      describe('Tính cắt nháp câu 4 (07/12/2026): tồn đổi từ lúc tính thì chặn trước khi ghi APPROVED', () => {
        // Dòng SAT-200: 10 cây, kiểu cắt dùng 4 cây lẻ 4000 mm + 6 cây chiều dài mua 6000 mm.
        const line = {
          id: 300n,
          materialId: 200n,
          feasible: true,
          totalBars: 10,
          bestStockLengthMm: 6000,
        };
        const setup = () => {
          currentUnchanged();
          prisma.productionInvoiceItem.findMany.mockResolvedValue([
            { id: 20n, quantity: 10, productionInvoiceId: 50n },
          ]);
          prisma.cuttingProposal.findUnique.mockResolvedValue(
            proposalRow({ productionInvoiceId: 50n, lines: [line] }),
          );
          prisma.cuttingProposalPattern.findMany.mockResolvedValue([
            { lineId: 300n, stockLengthMm: 4000, barCount: 4 },
            { lineId: 300n, stockLengthMm: 6000, barCount: 6 },
          ]);
          prisma.material.findMany.mockImplementation(
            ({ where }: { where: { warehouseId?: null } }) =>
              Promise.resolve(
                // assertReadyForApproval hỏi vật tư CHƯA có kho -> []; cổng tồn hỏi kho của vật tư.
                where.warehouseId === null
                  ? []
                  : [
                      {
                        id: 200n,
                        code: 'SAT-200',
                        warehouse: { id: 800n, code: 'phoi-pa', kind: 'PHOI', workshopId: 1n },
                      },
                    ],
              ),
          );
        };

        it('cây lẻ còn đủ (chưa bị lệnh khác giữ) -> cho duyệt', async () => {
          setup();
          prisma.stockQuant.findFirst.mockResolvedValue({ qty: mockDecimal(4) });
          await expect(service.assertReadyForApproval(70n, 50n)).resolves.toBeDefined();
          // Chỉ đọc cây lẻ 4000 mm, không đọc cây chiều dài mua.
          expect(prisma.stockQuant.findFirst).toHaveBeenCalledTimes(1);
          expect(prisma.stockQuant.findFirst).toHaveBeenCalledWith(
            expect.objectContaining({
              where: expect.objectContaining({ warehouseId: 800n, stockLengthMm: 4000 }) as unknown,
            }),
          );
        });

        it('cây lẻ đã bị lệnh khác giữ / xuất bớt -> 409 báo từ chối để QLSX tính lại, chưa ghi gì', async () => {
          setup();
          prisma.stockQuant.findFirst.mockResolvedValue({ qty: mockDecimal(4) });
          stockReservationsService.getAvailableQty.mockResolvedValueOnce(1);
          await expect(service.assertReadyForApproval(70n, 50n)).rejects.toThrow(
            /Tồn kho đã thay đổi.*SAT-200 cây lẻ 4000 mm: nháp dùng 4 cây.*còn 1 cây.*QLSX tính lại/,
          );
          expect(prisma.cuttingProposal.update).not.toHaveBeenCalled();
        });

        it('không còn cây lẻ nào trong kho -> 409', async () => {
          setup();
          prisma.stockQuant.findFirst.mockResolvedValue(null);
          await expect(service.assertReadyForApproval(70n, 50n)).rejects.toThrow(ConflictException);
        });

        it('phương án chỉ dùng cây chiều dài mua -> không chặn dù kho trống (thiếu thì mua thêm)', async () => {
          setup();
          prisma.cuttingProposalPattern.findMany.mockResolvedValue([
            { lineId: 300n, stockLengthMm: 6000, barCount: 10 },
          ]);
          await expect(service.assertReadyForApproval(70n, 50n)).resolves.toBeDefined();
          expect(prisma.stockQuant.findFirst).not.toHaveBeenCalled();
        });

        // Rà soát 18/12 mục 3 (21/12/2026): cổng cây lẻ CÓ KHOÁ trong transaction ghi APPROVED.
        describe('assertPreSolvedOddBarsInTx', () => {
          const tx = () =>
            prisma as unknown as Parameters<typeof service.assertPreSolvedOddBarsInTx>[0];

          it('đủ cây lẻ, không lệnh nào đang chờ giữ -> qua, có khoá dòng tồn (FOR UPDATE)', async () => {
            setup();
            stockQty = 4;
            await expect(
              service.assertPreSolvedOddBarsInTx(tx(), 70n, 50n),
            ).resolves.toBeUndefined();
            const sqls = (prisma.$queryRaw.mock.calls as unknown as Array<[string[]]>).map((c) =>
              c[0].join(''),
            );
            expect(sqls.some((q) => q.includes('stock_quant') && q.includes('FOR UPDATE'))).toBe(
              true,
            );
          });

          it('lệnh khác vừa được Sếp duyệt dùng chung cây lẻ (chưa giữ chỗ) -> 409 trước khi ghi APPROVED', async () => {
            setup();
            stockQty = 4;
            prisma.cuttingProposal.findMany.mockResolvedValueOnce([
              {
                id: 71n,
                productionInvoiceId: 51n,
                lines: [{ ...line, id: 301n, totalBars: 2 }],
              },
            ]);
            prisma.cuttingProposalPattern.findMany.mockImplementation(
              ({ where }: { where: { lineId: { in: bigint[] } } }) =>
                Promise.resolve(
                  where.lineId.in.includes(301n)
                    ? [{ lineId: 301n, stockLengthMm: 4000, barCount: 2 }]
                    : [
                        { lineId: 300n, stockLengthMm: 4000, barCount: 4 },
                        { lineId: 300n, stockLengthMm: 6000, barCount: 6 },
                      ],
                ),
            );
            await expect(service.assertPreSolvedOddBarsInTx(tx(), 70n, 50n)).rejects.toThrow(
              /SAT-200 cây lẻ 4000 mm: nháp dùng 4 cây.*còn 2 cây.*2 cây vừa được Sếp duyệt cho lệnh khác/,
            );
            // Chỉ tìm phương án KHÁC còn DRAFT có SKU Sếp đã duyệt.
            expect(prisma.cuttingProposal.findMany).toHaveBeenCalledWith(
              expect.objectContaining({
                where: expect.objectContaining({ id: { not: 70n }, status: 'DRAFT' }) as unknown,
              }),
            );
          });

          it('kho đã bị giữ bớt -> 409', async () => {
            setup();
            stockQty = 4;
            stockReservationsService.getAvailableQty.mockResolvedValueOnce(3);
            await expect(service.assertPreSolvedOddBarsInTx(tx(), 70n, 50n)).rejects.toThrow(
              ConflictException,
            );
          });

          it('phương án chỉ dùng cây chiều dài mua -> không khoá, không chặn', async () => {
            setup();
            prisma.cuttingProposalPattern.findMany.mockResolvedValue([
              { lineId: 300n, stockLengthMm: 6000, barCount: 10 },
            ]);
            await expect(
              service.assertPreSolvedOddBarsInTx(tx(), 70n, 50n),
            ).resolves.toBeUndefined();
            expect(prisma.cuttingProposal.findMany).not.toHaveBeenCalled();
          });
        });
      });

      it('CHẶN khi vật tư của phương án chưa được gán Kho - trước khi ghi APPROVED', async () => {
        currentUnchanged();
        prisma.productionInvoiceItem.findMany.mockResolvedValue([
          { id: 20n, quantity: 10, productionInvoiceId: 50n },
        ]);
        prisma.cuttingProposal.findUnique.mockResolvedValue(
          proposalRow({
            productionInvoiceId: 50n,
            lines: [{ materialId: 200n, feasible: true, totalBars: 8 }],
          }),
        );
        prisma.material.findMany.mockResolvedValue([{ code: 'SAT-200' }]);

        await expect(service.assertReadyForApproval(70n, 50n)).rejects.toThrow(
          /SAT-200 chưa được cấu hình Kho/,
        );
      });

      it('CHẶN khi lỗi thời giữa lúc tạo PI và lúc Sếp duyệt (định mức đổi)', async () => {
        prisma.productionInvoiceItem.findMany.mockResolvedValue([
          { id: 20n, quantity: 10, productionInvoiceId: 50n },
        ]);
        prisma.bomRevision.findMany.mockResolvedValue([{ id: 9n, mfgProductId: 2n }]);
        prisma.cuttingProposal.findUnique.mockResolvedValue(
          proposalRow({ productionInvoiceId: 50n, lines: [] }),
        );

        await expect(service.assertReadyForApproval(70n, 50n)).rejects.toThrow(/Định mức/);
      });
    });

    describe('approve() với phương án tính trước PI', () => {
      it('CHẶN khi chưa đủ lệnh SX (Sếp chưa duyệt PI) - không giữ chỗ tồn/mua sớm', async () => {
        prisma.cuttingProposal.findUnique.mockResolvedValue(
          proposalRow({ productionInvoiceId: 50n, lines: [] }),
        );
        prisma.productionOrder.count.mockResolvedValue(0);

        await expect(service.approve('70', 'user-boss')).rejects.toThrow(/sau khi Sếp duyệt/);
        expect(stockReservationsService.reserve).not.toHaveBeenCalled();
        expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
      });

      it.each([
        ['định mức', { bomRevisionId: 6n, quantity: 10 }],
        ['số bộ', { bomRevisionId: 5n, quantity: 12 }],
      ])(
        '26/12/2026: CHẶN khi lệnh sản xuất khác %s lúc tính - bảo Tính lại, không giữ chỗ',
        async (_label, order) => {
          prisma.cuttingProposal.findUnique.mockResolvedValue(
            proposalRow({ productionInvoiceId: 50n, lines: [] }),
          );
          prisma.productionOrder.count.mockResolvedValue(1);
          prisma.productionOrder.findMany.mockResolvedValue([
            {
              productionInvoiceItemId: 20n,
              mfgProduct: { factoryCode: 'SKU-1' },
              productionInvoiceItem: { productionInvoice: { code: 'PI-50' } },
              ...order,
            },
          ]);

          await expect(service.approve('70', 'admin')).rejects.toThrow(
            'PI-50: định mức hoặc số bộ của SKU SKU-1 đã đổi sau khi tính phương án cắt - vào Cắt sắt bấm Tính lại',
          );
          expect(stockReservationsService.reserve).not.toHaveBeenCalled();
        },
      );

      it('CHẶN khi phương án chưa gắn PI nào', async () => {
        prisma.cuttingProposal.findUnique.mockResolvedValue(proposalRow({ lines: [] }));

        await expect(service.approve('70', 'user-boss')).rejects.toThrow(ConflictException);
      });
    });

    describe('chạy solver cho lượt tính trước PI (runSolverAndSave, preInvoice=true)', () => {
      type PrivateParts = {
        runSolverAndSave: (
          p: bigint,
          buildJob: () => Promise<unknown>,
          requestedById?: string,
          onComplete?: () => void,
          preInvoice?: boolean,
        ) => Promise<void>;
      };
      const job = () =>
        Promise.resolve({
          label: 'SKU-1',
          numSets: 1,
          bomRows: [
            {
              part: 'SKU-1·chân bàn',
              qty_per_set: 1,
              material: '200',
              spec: '',
              cut_length: 660,
              qty_per_part: 40,
            },
          ],
          segmentSpecLookup: new Map<string, bigint>(),
          segmentNames: new Map<string, string[]>(),
          maxWastePctOverride: null,
          allowCustomLength: null,
          stockLengthsByMaterial: null,
          timeLimitSecondsOverride: null,
        });
      const run = () =>
        (service as unknown as PrivateParts).runSolverAndSave(
          70n,
          job,
          'user-khsx',
          undefined,
          true,
        );
      const solverOk = (overrides: Record<string, unknown> = {}) => ({
        status: 'success',
        summary: {
          total_bars_all: 8,
          total_waste_mm: 100,
          waste_percentage: 1,
          any_over_threshold: false,
        },
        purchase_plan: [
          { material: '200', feasible: true, total_bars: 8, cutting_patterns: [], ...overrides },
        ],
      });

      beforeEach(() => {
        prisma.cuttingProposalLine.create.mockResolvedValue({ id: 50n });
        currentUnchanged();
      });

      it('đợt chấp nhận hao hụt cao hơn (trần 100%): solver không đánh dấu vượt nhưng hao hụt > mức MẶC ĐỊNH thì vẫn hasOverThreshold=true để Sếp thấy cảnh báo', async () => {
        solverClient.propose.mockResolvedValue(
          solverOk({
            waste_percentage: 14.85,
            over_threshold: false,
            max_waste_pct_threshold: 100,
          }),
        );
        prisma.cuttingProposal.findUniqueOrThrow.mockResolvedValue(proposalRow());

        await run();

        const calls = proposalWrites() as unknown as [{ data: { hasOverThreshold?: boolean } }][];
        expect(calls.some((c) => c[0].data.hasOverThreshold === true)).toBe(true);
      });

      it('hao hụt trong mức mặc định thì KHÔNG bị đánh dấu vượt', async () => {
        solverClient.propose.mockResolvedValue(solverOk({ waste_percentage: 0.5 }));
        prisma.cuttingProposal.findUniqueOrThrow.mockResolvedValue(proposalRow());

        await run();

        const calls = proposalWrites() as unknown as [{ data: { hasOverThreshold?: boolean } }][];
        expect(calls.some((c) => c[0].data.hasOverThreshold === true)).toBe(false);
      });

      it('KHÔNG tự duyệt (không giữ chỗ tồn, không tạo đề xuất mua) và báo NGƯỜI BẤM TÍNH đã xong', async () => {
        solverClient.propose.mockResolvedValue(solverOk());
        prisma.cuttingProposal.findUniqueOrThrow.mockResolvedValue(proposalRow());

        await run();

        expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ status: CuttingProposalStatus.DRAFT }) as unknown,
          }),
        );
        expect(stockReservationsService.reserve).not.toHaveBeenCalled();
        expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
        expect(notificationsService.emit).toHaveBeenCalledTimes(2);
        expect(notificationsService.emit).toHaveBeenCalledWith(
          'CUTTING_SOLVE_DONE',
          expect.objectContaining({
            params: expect.objectContaining({
              requestedById: 'user-khsx',
              label: 'SKU-1',
            }) as unknown,
          }),
        );
        // Gói 1 (08/12/2026): QLSX tính, KHSX tạo lệnh - báo cả KHSX có phương án chờ tạo lệnh.
        expect(notificationsService.emit).toHaveBeenCalledWith(
          'CUTTING_DRAFT_READY',
          expect.objectContaining({
            dedupeKey: expect.stringMatching(/^CUTTING_DRAFT_READY:/) as unknown,
          }),
        );
      });

      it('vượt ngưỡng -> vẫn báo DONE (không chặn) kèm ghi chú vượt ngưỡng, vẫn không tự duyệt', async () => {
        solverClient.propose.mockResolvedValue(solverOk({ over_threshold: true }));
        prisma.cuttingProposal.findUniqueOrThrow.mockResolvedValue(
          proposalRow({ hasOverThreshold: true }),
        );

        await run();

        expect(stockReservationsService.reserve).not.toHaveBeenCalled();
        expect(notificationsService.emit).toHaveBeenCalledWith(
          'CUTTING_SOLVE_DONE',
          expect.objectContaining({
            params: expect.objectContaining({
              summary: expect.stringMatching(/vượt ngưỡng/) as unknown,
            }) as unknown,
          }),
        );
      });

      it('loại sắt KHÔNG có cách cắt (vô nghiệm) -> vẫn báo CUTTING_SOLVE_FAILED kèm lý do', async () => {
        solverClient.propose.mockResolvedValue(solverOk({ feasible: false }));
        prisma.cuttingProposal.findUniqueOrThrow.mockResolvedValue(
          proposalRow({ hasInfeasibleLine: true }),
        );

        await run();

        expect(notificationsService.emit).toHaveBeenCalledWith(
          'CUTTING_SOLVE_FAILED',
          expect.objectContaining({
            params: expect.objectContaining({
              reason: expect.stringMatching(/không có cách cắt nào/) as unknown,
            }) as unknown,
          }),
        );
      });

      it('solver lỗi -> lưu FAILED và báo người bấm Tính', async () => {
        solverClient.propose.mockRejectedValue(new Error('solver sập'));
        prisma.cuttingProposal.findUniqueOrThrow.mockResolvedValue(
          proposalRow({ status: CuttingProposalStatus.FAILED, errorMessage: 'solver sập' }),
        );

        await run();

        expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ status: CuttingProposalStatus.FAILED }) as unknown,
          }),
        );
        expect(notificationsService.emit).toHaveBeenCalledWith(
          'CUTTING_SOLVE_FAILED',
          expect.anything(),
        );
      });
    });

    describe('buildBatchJob - đầu vào solver từ ảnh chụp (không cần PO/PI)', () => {
      type Priv = {
        buildBatchJob: (id: bigint) => Promise<{
          label: string;
          numSets: number;
          bomRows: { cut_length: number; qty_per_part: number; qty_per_set: number }[];
          maxWastePctOverride: number | null;
          allowCustomLength: boolean | null;
        }>;
      };

      it('nhân số lượng ĐÃ CHỤP vào từng dòng (num_sets=1) và đọc thông số cắt từ solverOptions', async () => {
        prisma.cuttingProposal.findUniqueOrThrow.mockResolvedValue(
          proposalRow({
            solverOptions: { solverMaxWastePctOverride: 5, solverAllowCustomLength: false },
            items: [
              snap({
                bomRevisionId: 5n,
                quantity: 10,
                productionInvoiceItem: { mfgProduct: { factoryCode: 'SKU-1', name: 'Ghế' } },
              }),
            ],
          }),
        );

        const job = await (service as unknown as Priv).buildBatchJob(70n);

        // BOM mặc định của mock: 4 mảnh/bộ × 1 đoạn/mảnh × 10 bộ = 40 đoạn 660mm.
        expect(prisma.pieceBom.findMany).toHaveBeenCalledWith({
          where: { bomRevisionId: 5n },
          include: { piece: true, segmentSpec: true },
        });
        expect(job.label).toBe('SKU-1');
        expect(job.numSets).toBe(1);
        expect(job.bomRows).toHaveLength(1);
        expect(job.bomRows[0].cut_length).toBe(660);
        expect(job.bomRows[0].qty_per_part).toBe(40);
        expect(job.maxWastePctOverride).toBe(5);
        expect(job.allowCustomLength).toBe(false);
      });

      it('báo lỗi rõ khi phương án không có ảnh chụp đầu vào', async () => {
        prisma.cuttingProposal.findUniqueOrThrow.mockResolvedValue(proposalRow({ items: [] }));

        await expect((service as unknown as Priv).buildBatchJob(70n)).rejects.toThrow(
          /không có SKU nào/,
        );
      });
    });

    describe('discardBatchSolve', () => {
      const found = (over: Record<string, unknown> = {}) =>
        prisma.cuttingProposal.findUnique.mockResolvedValue({
          id: 70n,
          status: 'DRAFT',
          requestedAt: new Date(),
          productionOrderId: null,
          productionInvoiceId: null,
          ...over,
        });

      it('xoá đợt DRAFT chưa dùng: gỡ dòng ghim SKU rồi đánh SUPERSEDED (có điều kiện trạng thái đã đọc)', async () => {
        found();
        await service.discardBatchSolve('70');
        expect(prisma.cuttingProposalItem.deleteMany).toHaveBeenCalledWith({
          where: { cuttingProposalId: 70n },
        });
        expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith({
          where: { id: 70n, status: 'DRAFT', productionOrderId: null, productionInvoiceId: null },
          data: { status: 'SUPERSEDED' },
        });
      });

      it('bảng nhập từ tool: chỉ xoá được từ màn "Nhập bảng cắt"', async () => {
        found({ source: 'IMPORT' });
        await expect(service.discardBatchSolve('70')).rejects.toThrow('mục "Nhập bảng cắt"');
        expect(prisma.cuttingProposal.updateMany).not.toHaveBeenCalled();
        await service.discardBatchSolve('70', { imported: true });
        expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledTimes(1);
      });

      it('xoá được đợt FAILED', async () => {
        found({ status: 'FAILED' });
        await service.discardBatchSolve('70');
        expect(prisma.cuttingProposal.updateMany).toHaveBeenCalled();
      });

      it('CS4 19/11: xoá được đợt CALCULATING "nghi treo" (quá timeout solver 300 s + 60 s)', async () => {
        found({ status: 'CALCULATING', requestedAt: new Date(Date.now() - 361_000) });
        await service.discardBatchSolve('70');
        expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith({
          where: expect.objectContaining({ id: 70n, status: 'CALCULATING' }) as unknown,
          data: { status: 'SUPERSEDED' },
        });
        expect(prisma.cuttingProposalItem.deleteMany).toHaveBeenCalled();
      });

      it('CS4 19/11: lượt "nghi treo" vừa kịp tính xong / bị gắn lệnh (ghi có điều kiện ra 0) -> 409, không gỡ dòng ghim', async () => {
        found({ status: 'CALCULATING', requestedAt: new Date(Date.now() - 361_000) });
        prisma.cuttingProposal.updateMany.mockResolvedValueOnce({ count: 0 });
        await expect(service.discardBatchSolve('70')).rejects.toThrow(/vừa thay đổi/);
        expect(prisma.cuttingProposalItem.deleteMany).not.toHaveBeenCalled();
      });

      it('không có -> 404', async () => {
        prisma.cuttingProposal.findUnique.mockResolvedValue(null);
        await expect(service.discardBatchSolve('70')).rejects.toThrow(NotFoundException);
      });

      it('chặn (Conflict) khi đang tính trong hàng đợi của tiến trình này (30/11/2026)', async () => {
        queueState().queuedSolveIds.add('70');
        found({ status: 'CALCULATING' });
        await expect(service.discardBatchSolve('70')).rejects.toThrow(/Huỷ lượt tính/);
        expect(prisma.cuttingProposal.updateMany).not.toHaveBeenCalled();
      });

      it('30/11/2026: thẻ CALCULATING mồ côi (không nằm trong hàng đợi) xoá được ngay, không chờ quá hạn', async () => {
        found({ status: 'CALCULATING', requestedAt: new Date() });
        await service.discardBatchSolve('70');
        expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith({
          where: expect.objectContaining({ id: 70n, status: 'CALCULATING' }) as unknown,
          data: { status: 'SUPERSEDED' },
        });
      });

      it.each([
        ['đã gắn PI', { productionInvoiceId: 5n }],
        ['đã gắn PO', { productionOrderId: 9n }],
        ['đã duyệt', { status: 'APPROVED' }],
        ['đã bị thay thế', { status: 'SUPERSEDED' }],
      ])('chặn (Conflict) khi %s', async (_label, over) => {
        found(over);
        await expect(service.discardBatchSolve('70')).rejects.toThrow(ConflictException);
        expect(prisma.cuttingProposalItem.deleteMany).not.toHaveBeenCalled();
        expect(prisma.cuttingProposal.updateMany).not.toHaveBeenCalled();
      });
    });

    describe('cancelBatchSolve (30/11/2026)', () => {
      const found = (over: Record<string, unknown> = {}) =>
        prisma.cuttingProposal.findUnique.mockResolvedValue({
          id: 80n,
          status: 'CALCULATING',
          productionOrderId: null,
          productionInvoiceId: null,
          ...over,
        });

      it('lượt còn chờ: ghi FAILED "Đã huỷ" có điều kiện CALCULATING + gỡ khỏi hàng đợi', async () => {
        queueState().queuedSolveIds.add('80');
        found();
        prisma.cuttingProposal.updateMany.mockResolvedValueOnce({ count: 1 });
        await service.cancelBatchSolve('80', 'u1');
        expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith({
          where: {
            id: 80n,
            status: 'CALCULATING',
            productionOrderId: null,
            productionInvoiceId: null,
          },
          data: expect.objectContaining({ status: 'FAILED', errorMessage: 'Đã huỷ' }) as unknown,
        });
        expect(queueState().queuedSolveIds.has('80')).toBe(false);
      });

      it('lượt đang chạy: abort bộ huỷ (worker giải bị terminate)', async () => {
        const controller = new AbortController();
        queueState().runningSolves.set('80', controller);
        found();
        prisma.cuttingProposal.updateMany.mockResolvedValueOnce({ count: 1 });
        await service.cancelBatchSolve('80', 'u1');
        expect(controller.signal.aborted).toBe(true);
      });

      it.each([
        ['đã tính xong', { status: 'DRAFT' }],
        ['thuộc lệnh sản xuất', { productionOrderId: 9n }],
      ])('chặn (Conflict) khi %s', async (_label, over) => {
        found(over);
        await expect(service.cancelBatchSolve('80', 'u1')).rejects.toThrow(ConflictException);
        expect(prisma.cuttingProposal.updateMany).not.toHaveBeenCalled();
      });

      it('vừa tính xong giữa lúc bấm (ghi có điều kiện ra 0) -> 409, không abort', async () => {
        const controller = new AbortController();
        queueState().runningSolves.set('80', controller);
        found();
        prisma.cuttingProposal.updateMany.mockResolvedValueOnce({ count: 0 });
        await expect(service.cancelBatchSolve('80', 'u1')).rejects.toThrow(/vừa tính xong/);
        expect(controller.signal.aborted).toBe(false);
      });
    });

    describe('hàng đợi giải (30/11/2026)', () => {
      type QueueParts = {
        reserveSolverQueueSlot: () => () => void;
        enqueueSolverRun: (
          id: bigint,
          buildJob: () => Promise<unknown>,
          requestedById?: string,
          onComplete?: () => void,
        ) => Promise<void>;
        runSolverAndSave: (...args: unknown[]) => Promise<void>;
      };
      const q = () => service as unknown as QueueParts;

      it('Tính cắt nháp (07/12/2026, câu 12): lượt nháp KHÔNG bị giới hạn SOLVER_MAX_QUEUED - đã đủ 3 lượt chờ vẫn nhận xếp hàng', async () => {
        queueState().runningSolves.set('1', new AbortController());
        for (const id of ['2', '3', '4']) queueState().queuedSolveIds.add(id);
        // Dừng ở bước đọc SKU (đã qua chỗ kiểm hàng đợi cũ) - chỉ cần thấy không còn 429.
        prisma.productionInvoiceItem.findMany.mockResolvedValue([]);
        await expect(
          service.requestForBatch(
            { productionInvoiceItemIds: ['10'], solverMachine: 'tu_dong' } as never,
            'u1',
          ),
        ).rejects.toThrow(NotFoundException);
        expect(prisma.$transaction).toHaveBeenCalled();
      });

      it('còn chỗ thì giữ chỗ; nhả chỗ rồi giữ lại được', () => {
        queueState().runningSolves.set('1', new AbortController());
        queueState().queuedSolveIds.add('2');
        const release1 = q().reserveSolverQueueSlot();
        const release2 = q().reserveSolverQueueSlot();
        expect(() => q().reserveSolverQueueSlot()).toThrow(/tối đa 3 lượt chờ/);
        release1();
        release1(); // gọi 2 lần không nhả thừa
        expect(() => q().reserveSolverQueueSlot()).not.toThrow();
        release2();
      });

      it('không có gì đang chạy thì luôn nhận (lượt chạy ngay, không phải chờ)', () => {
        configService.get.mockImplementation((key: string) =>
          key === 'solver.maxQueued' ? 0 : key === 'solver.timeoutSeconds' ? 300 : undefined,
        );
        expect(() => q().reserveSolverQueueSlot()).not.toThrow();
      });

      it('tới lượt mà phương án không còn CALCULATING (đã huỷ khi chờ) thì bỏ qua, vẫn gọi onComplete', async () => {
        prisma.cuttingProposal.findUnique.mockResolvedValueOnce({ status: 'FAILED' });
        const run = jest.spyOn(q(), 'runSolverAndSave');
        const onComplete = jest.fn();
        await q().enqueueSolverRun(
          90n,
          () => Promise.reject(new Error('không được gọi')),
          'u1',
          onComplete,
        );
        expect(run).not.toHaveBeenCalled();
        expect(onComplete).toHaveBeenCalled();
        expect(queueState().queuedSolveIds.size).toBe(0);
        expect(queueState().runningSolves.size).toBe(0);
      });

      it('lượt chạy nhận signal và rời tập "đang chạy" khi xong', async () => {
        const run = jest.spyOn(q(), 'runSolverAndSave').mockResolvedValue(undefined);
        await q().enqueueSolverRun(91n, () => Promise.reject(new Error('x')));
        expect(run.mock.calls[0][5]).toBeInstanceOf(AbortSignal);
        expect(queueState().runningSolves.size).toBe(0);
      });
    });

    describe('khởi động lại giữa lúc tính (30/11/2026)', () => {
      type RecoverParts = {
        notifySolveFinished: () => Promise<void>;
        failInterruptedSolves: () => Promise<void>;
      };
      it('đánh FAILED mọi phương án CALCULATING có lý do + báo người bấm lượt trước-PI', async () => {
        prisma.cuttingProposal.findMany.mockResolvedValueOnce([
          { id: 5n, requestedById: 'u1', _count: { items: 2 } },
          { id: 6n, requestedById: 'u2', _count: { items: 0 } },
        ]);
        const priv = service as unknown as RecoverParts;
        const notify = jest.spyOn(priv, 'notifySolveFinished').mockResolvedValue(undefined);
        await priv.failInterruptedSolves();
        expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith({
          where: { id: { in: [5n, 6n] }, status: 'CALCULATING' },
          data: expect.objectContaining({
            status: 'FAILED',
            errorMessage: expect.stringContaining('khởi động lại') as unknown,
          }) as unknown,
        });
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify).toHaveBeenCalledWith(5n, 'u1', expect.any(String));
      });

      it('lượt mồ côi neo lệnh: báo CUTTING_SOLVE_INTERRUPTED rồi chờ hook mua ngoài sắt của lệnh; hook lỗi không làm hỏng việc dọn', async () => {
        prisma.cuttingProposal.findMany.mockResolvedValueOnce([
          {
            id: 7n,
            requestedById: null,
            productionOrderId: 3n,
            productionInvoiceId: null,
            _count: { items: 0 },
          },
          {
            id: 8n,
            requestedById: null,
            productionOrderId: null,
            productionInvoiceId: 51n,
            _count: { items: 0 },
          },
        ]);
        prisma.productionOrder.findUnique.mockResolvedValue({
          productionInvoiceItem: { productionInvoiceId: 50n },
        });
        prisma.productionInvoice.findUnique.mockResolvedValue({ code: 'PI-2026-009' });
        const done: bigint[] = [];
        const hook = jest.fn((piId: bigint) => {
          if (piId === 51n) return Promise.reject(new Error('hook lỗi'));
          done.push(piId);
          return Promise.resolve();
        });
        service.registerInterruptedSolveFollowUp(hook);

        await (service as unknown as RecoverParts).failInterruptedSolves();

        expect(notificationsService.emit).toHaveBeenCalledWith(
          'CUTTING_SOLVE_INTERRUPTED',
          expect.objectContaining({ entityId: '50', dedupeKey: 'CUTTING_SOLVE_INTERRUPTED:50' }),
        );
        expect(notificationsService.emit).toHaveBeenCalledWith(
          'CUTTING_SOLVE_INTERRUPTED',
          expect.objectContaining({ entityId: '51', dedupeKey: 'CUTTING_SOLVE_INTERRUPTED:51' }),
        );
        expect(hook).toHaveBeenCalledTimes(2);
        expect(done).toEqual([50n]);
      });

      it('lệnh đã HUỶ: lượt mồ côi vẫn FAILED nhưng không báo CUTTING_SOLVE_INTERRUPTED, không chạy hook', async () => {
        prisma.cuttingProposal.findMany.mockResolvedValueOnce([
          {
            id: 9n,
            requestedById: null,
            productionOrderId: null,
            productionInvoiceId: 52n,
            _count: { items: 0 },
          },
        ]);
        prisma.productionInvoice.findUnique.mockResolvedValue({
          code: 'PI-X',
          status: 'CANCELLED',
        });
        const hook = jest.fn().mockResolvedValue(undefined);
        service.registerInterruptedSolveFollowUp(hook);

        await (service as unknown as RecoverParts).failInterruptedSolves();

        expect(prisma.cuttingProposal.updateMany).toHaveBeenCalled();
        expect(notificationsService.emit).not.toHaveBeenCalledWith(
          'CUTTING_SOLVE_INTERRUPTED',
          expect.anything(),
        );
        expect(hook).not.toHaveBeenCalled();
      });

      // Vòng 2 (26/12/2026): lệnh đã xong mà có SKU huỷ thì lượt hạ dòng của lần huỷ vẫn phải chạy bù.
      it.each([
        { name: 'có SKU huỷ: chạy bù, không báo tin bị ngắt', cancelled: 1, runs: 1 },
        { name: 'không SKU huỷ: bỏ qua', cancelled: 0, runs: 0 },
      ])('lệnh đã Kết thúc, $name', async ({ cancelled, runs }) => {
        prisma.cuttingProposal.findMany.mockResolvedValueOnce([
          {
            id: 9n,
            requestedById: null,
            productionOrderId: null,
            productionInvoiceId: 52n,
            _count: { items: 0 },
          },
        ]);
        prisma.productionInvoice.findUnique.mockResolvedValue({ code: 'PI-X', status: 'DONE' });
        prisma.productionOrder.count.mockResolvedValue(cancelled);
        const hook = jest.fn().mockResolvedValue(undefined);
        service.registerInterruptedSolveFollowUp(hook);

        await (service as unknown as RecoverParts).failInterruptedSolves();

        expect(hook).toHaveBeenCalledTimes(runs);
        expect(notificationsService.emit).not.toHaveBeenCalledWith(
          'CUTTING_SOLVE_INTERRUPTED',
          expect.anything(),
        );
      });

      it('NODE_ENV=test thì onApplicationBootstrap không đụng DB', () => {
        service.onApplicationBootstrap();
        expect(prisma.cuttingProposal.findMany).not.toHaveBeenCalled();
      });
    });

    describe('getBatchSolves', () => {
      it('trả kèm invoiceReadiness cho phương án DRAFT: ready khi dùng được, kèm lý do khi chưa', async () => {
        currentUnchanged();
        // Rà soát 19/12: 2 câu đọc (đang tính + nháp / lượt lỗi) - lượt lỗi rỗng.
        prisma.cuttingProposal.findMany.mockResolvedValueOnce([
          // Giờ cố định: danh sách xếp mới nhất trước, để hai new Date() lệch 1 ms là đảo thứ tự (CI 23/12/2026).
          { ...proposalRow({ requestedAt: new Date('2026-12-23T02:00:01Z') }), lines: [] },
          {
            ...proposalRow({
              id: 71n,
              hasInfeasibleLine: true,
              requestedAt: new Date('2026-12-23T02:00:00Z'),
            }),
            lines: [],
          },
        ]);
        prisma.cuttingProposal.findMany.mockResolvedValueOnce([]);

        const result = await service.getBatchSolves();

        expect(result).toHaveLength(2);
        expect(result[0].invoiceReadiness).toMatchObject({ ready: true, reason: null });
        expect(result[1].invoiceReadiness?.ready).toBe(false);
        expect(result[1].invoiceReadiness?.reason).toMatch(/không có cách cắt nào/);
        // Phương án tính trước: DRAFT là bình thường (chờ tạo PI), không phải "đã có phương án khác".
        expect(result[0].displayStatus).toBe('OK');
      });

      it('C5 16/11: nhiều phương án DRAFT - dòng lệnh + định mức ACTIVE đọc đúng 1 lượt cho tất cả', async () => {
        currentUnchanged();
        prisma.cuttingProposal.findMany.mockResolvedValue([
          { ...proposalRow(), lines: [] },
          { ...proposalRow({ id: 71n }), lines: [] },
          { ...proposalRow({ id: 72n }), lines: [] },
        ]);
        prisma.productionInvoiceItem.findMany.mockClear();
        prisma.bomRevision.findMany.mockClear();

        const result = await service.getBatchSolves();

        expect(result.every((r) => r.invoiceReadiness?.ready)).toBe(true);
        expect(prisma.productionInvoiceItem.findMany).toHaveBeenCalledTimes(1);
        expect(prisma.bomRevision.findMany).toHaveBeenCalledTimes(1);
      });

      it('KHÔNG truy vấn định mức để phân loại máy (chỉ findOne mới làm)', async () => {
        currentUnchanged();
        prisma.cuttingProposal.findMany.mockResolvedValue([{ ...proposalRow(), lines: [] }]);
        prisma.pieceBom.findMany.mockClear();
        prisma.bomPiece.findMany.mockClear();

        await service.getBatchSolves();

        expect(prisma.pieceBom.findMany).not.toHaveBeenCalled();
        expect(prisma.bomPiece.findMany).not.toHaveBeenCalled();
      });
    });

    describe('findOne - chia cây theo loại máy (13/11/2026)', () => {
      const line = {
        materialId: 7n,
        material: { code: 'SAT-1', name: 'Sắt V', unit: 'cây', spec: null },
        feasible: true,
        patterns: [
          {
            id: 100n,
            patternIndex: 0,
            barCount: 15,
            wastePerBarMm: null,
            bundles: null,
            segments: [
              { segmentSpecId: 1n, segmentSpec: { cutLengthMm: mockDecimal(425) }, countPerBar: 2 },
            ],
          },
        ],
      };
      const withWorkshop = (workshopId: string) =>
        proposalRow({
          solverOptions: { workshopId },
          items: [snap({ quantity: 1 })], // 1 bộ cho dễ đếm
          lines: [line],
        });
      // 3 đoạn 425 cần dập (1 mảnh/bộ × 3 đoạn/mảnh × 1 bộ).
      const punchedBom = () => {
        prisma.pieceBom.findMany.mockResolvedValue([
          {
            bomRevisionId: 5n,
            pieceId: 10n,
            qtyPerPiece: 3,
            processSteps: ['DAP'],
            segmentSpec: { materialId: 7n, cutLengthMm: mockDecimal(425) },
          },
        ]);
        prisma.bomPiece.findMany.mockResolvedValue([
          { bomRevisionId: 5n, pieceId: 10n, qtyPerUnit: 1 },
        ]);
      };

      it('trả machineGroups + machineContext đúng cho phương án có định mức Dập', async () => {
        punchedBom();
        prisma.cuttingProposal.findUnique.mockResolvedValue(withWorkshop('3'));
        prisma.workshop.findUnique.mockResolvedValue({ id: 3n, code: 'PHU_AN', name: 'Phú An' });

        const dto = await service.findOne('70');

        expect(dto.machineContext).toEqual({
          workshopId: '3',
          workshopName: 'Phú An',
          laserAllowed: true,
        });
        const groups = dto.lines![0].patterns[0].machineGroups!;
        expect(groups.map((g) => [g.machineClass, g.bars])).toEqual([
          ['LASER', 1],
          ['LASER', 1],
          ['TU_DONG', 13],
        ]);
      });

      it('xưởng bị khoá máy tự động: laserAllowed = false', async () => {
        punchedBom();
        prisma.cuttingProposal.findUnique.mockResolvedValue(withWorkshop('4'));
        prisma.workshop.findUnique.mockResolvedValue({
          id: 4n,
          code: 'PHUOC_AN',
          name: 'Phước An',
        });
        prisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
          ...systemConfig,
          solverMachineByWorkshop: { PHUOC_AN: 'tu_dong' },
        });

        const dto = await service.findOne('70');

        expect(dto.machineContext).toMatchObject({ workshopName: 'Phước An', laserAllowed: false });
      });

      it('lỗi khi nạp định mức: vẫn trả phương án, không có machineGroups', async () => {
        prisma.cuttingProposal.findUnique.mockResolvedValue(withWorkshop('3'));
        prisma.pieceBom.findMany.mockRejectedValue(new Error('db down'));

        const dto = await service.findOne('70');

        expect(dto.id).toBe('70');
        expect(dto.lines).toHaveLength(1);
        expect(dto.machineContext).toBeNull();
        expect(dto.lines![0].patterns[0].machineGroups).toBeNull();
      });
    });
  });

  describe('Tính cắt nháp (Quản lý 08/12/2026, câu 1): lượt tính trước PI không giữ đoạn dư', () => {
    const prev = process.env.SEGMENT_STOCK_ENABLED;
    afterEach(() => {
      process.env.SEGMENT_STOCK_ENABLED = prev;
      jest.restoreAllMocks();
    });

    it('chỉ đọc số dư để trừ vào phương án, KHÔNG gọi holdForProposal / releaseProposalAllocations', async () => {
      process.env.SEGMENT_STOCK_ENABLED = 'true';
      const segmentStock = {
        readSurplusMany: jest.fn().mockResolvedValue(new Map([['100|', 5]])),
        allocatedFromStockByPi: jest.fn(),
        holdForProposal: jest.fn(),
        releaseProposalAllocations: jest.fn(),
      };
      const svc = new CuttingProposalsService(
        prisma as unknown as PrismaServiceType,
        {} as unknown as SolverClientService,
        { get: jest.fn() } as unknown as ConfigService<AppConfig, true>,
        stockReservationsService as unknown as StockReservationsService,
        notificationsService as unknown as NotificationsService,
        { publishEntityChanged: jest.fn() } as unknown as RealtimeService,
        segmentStock as never,
      );
      jest
        .spyOn(WorkshopWarehouseResolver.prototype, 'phoiWarehouseOf')
        .mockResolvedValue({ id: 9n } as never);
      prisma.bomPiece.findMany.mockResolvedValue([
        { bomRevisionId: 1n, pieceId: 2n, qtyPerUnit: 1 },
      ]);
      prisma.pieceBom.findMany.mockResolvedValue([
        { bomRevisionId: 1n, pieceId: 2n, segmentSpecId: 100n, qtyPerPiece: 4, processSteps: null },
      ]);
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        productionOrderId: null,
        productionInvoiceId: null,
      });
      const job = {
        stockDemand: { piId: null, workshopId: 3n, entries: [{ bomRevisionId: 1n, quantity: 2 }] },
        segmentSpecLookup: new Map([['200:660', 100n]]),
        bomRows: [{ material: '200', cut_length: 660, qty_per_set: 4, qty_per_part: 1 }],
        numSets: 2,
      };
      const r = await (
        svc as unknown as {
          planSegmentStockUse: (
            id: bigint,
            j: unknown,
          ) => Promise<{ use: { qty: number }[]; bomRows: { qty_per_part: number }[] } | null>;
        }
      ).planSegmentStockUse(80n, job);
      // Cần 8 đoạn, kho dư 5 -> trừ 5, còn cắt 3.
      expect(r?.use.map((u) => u.qty)).toEqual([5]);
      expect(r?.bomRows[0].qty_per_part).toBe(3);
      expect(segmentStock.holdForProposal).not.toHaveBeenCalled();
      expect(segmentStock.releaseProposalAllocations).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('Gói 1 (08/12/2026): KHSX chọn xưởng -> tính lại theo xưởng, "Trả lại" phương án QLSX tính', () => {
    const openDraft = (
      id: bigint,
      workshopId: string | null,
      status = CuttingProposalStatus.DRAFT,
    ) => ({
      id,
      status,
      requestedById: 'u-qlsx',
      solverOptions: workshopId ? { workshopId } : null,
      items: [
        {
          productionInvoiceItemId: 70n,
          quantity: 2,
          productionInvoiceItem: {
            quantity: 2,
            cancelledAt: null,
            mfgProduct: { factoryCode: 'PB-1' },
          },
        },
      ],
    });
    it('KHSX chọn xưởng cho phương án chưa có xưởng -> tính lại đúng tổ hợp theo xưởng đó, thay phương án cũ', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        status: CuttingProposalStatus.DRAFT,
        productionOrderId: null,
        productionInvoiceId: null,
        solverOptions: { solverMachine: 'tu_dong', partialQuantities: { '70': 1 } },
        items: [{ productionInvoiceItemId: 70n, quantity: 1 }],
      });
      const spy = jest.spyOn(service, 'requestForBatch').mockResolvedValue({ id: '90' } as never);
      prisma.cuttingProposal.findMany.mockResolvedValue([openDraft(80n, null)]);
      prisma.cuttingProposal.updateMany.mockResolvedValue({ count: 1 });
      await service.reworkForWorkshop('80', '2', 'u-khsx');
      expect(spy).toHaveBeenCalledWith(
        {
          productionInvoiceItemIds: ['70'],
          workshopId: '2',
          solverMachine: 'tu_dong',
          quantities: [{ productionInvoiceItemId: '70', quantity: 1 }],
        },
        'u-khsx',
      );
      expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 80n }) as object,
          data: expect.objectContaining({ status: CuttingProposalStatus.SUPERSEDED }) as object,
        }),
      );
    });

    it('phương án đã có xưởng / đang tính -> 409, không tính lại', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        status: CuttingProposalStatus.DRAFT,
        productionOrderId: null,
        productionInvoiceId: null,
        solverOptions: { workshopId: '1' },
        items: [],
      });
      await expect(service.reworkForWorkshop('80', '2', 'u')).rejects.toThrow(/đã tính theo xưởng/);
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        status: CuttingProposalStatus.CALCULATING,
        productionOrderId: null,
        productionInvoiceId: null,
        solverOptions: null,
        items: [],
      });
      await expect(service.reworkForWorkshop('80', '2', 'u')).rejects.toThrow(ConflictException);
    });

    it('Trả lại: nháp huỷ, ghi lý do vào solverOptions, báo QLSX đã tính; đang tính -> 409', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        status: CuttingProposalStatus.DRAFT,
        productionOrderId: null,
        productionInvoiceId: null,
        items: [{ productionInvoiceItemId: 70n }],
      });
      prisma.cuttingProposal.findMany.mockResolvedValue([openDraft(80n, '1')]);
      prisma.cuttingProposal.updateMany.mockResolvedValue({ count: 1 });
      await service.returnBatchSolve('80', ' Hao cao quá ', 'u-khsx');
      expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            status: CuttingProposalStatus.SUPERSEDED,
            solverOptions: expect.objectContaining({
              workshopId: '1',
              returnReason: 'Hao cao quá',
              returnedById: 'u-khsx',
            }) as object,
          },
        }),
      );
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'CUTTING_DRAFT_RETURNED',
        expect.objectContaining({
          params: expect.objectContaining({
            requestedById: 'u-qlsx',
            reason: 'Hao cao quá',
          }) as object,
        }),
      );
      expect(notificationsService.resolve).toHaveBeenCalledWith({
        entityType: 'CUTTING_PROPOSAL',
        entityId: '80',
        types: ['CUTTING_DRAFT_READY'],
      });

      prisma.cuttingProposal.findUnique.mockResolvedValue({
        status: CuttingProposalStatus.CALCULATING,
        productionOrderId: null,
        productionInvoiceId: null,
        items: [],
      });
      await expect(service.returnBatchSolve('80', 'x', 'u-khsx')).rejects.toThrow(/đang tính/);
    });
  });

  describe('Tính cắt nháp đợt 5 (07/12/2026 câu 6): Sales huỷ dòng / đổi số thì nháp chưa tạo lệnh tự huỷ', () => {
    const draft = (
      id: bigint,
      items: { piItem: bigint; snap: number; cur: number; cancelled?: boolean }[],
      extra: Record<string, unknown> = {},
    ) => ({
      id,
      status: CuttingProposalStatus.DRAFT,
      requestedById: 'u-qlsx',
      solverOptions: null,
      items: items.map((i) => ({
        productionInvoiceItemId: i.piItem,
        quantity: i.snap,
        productionInvoiceItem: {
          quantity: i.cur,
          cancelledAt: i.cancelled ? new Date() : null,
          mfgProduct: { factoryCode: `SKU${i.piItem}` },
        },
      })),
      ...extra,
    });

    it('huỷ nháp lệch số / có dòng đã huỷ; giữ nháp làm ít hơn số bộ khi dòng còn đủ; bỏ qua nháp vừa gắn lệnh', async () => {
      prisma.cuttingProposal.findMany.mockResolvedValue([
        draft(80n, [{ piItem: 70n, snap: 10, cur: 8 }]),
        draft(81n, [{ piItem: 71n, snap: 5, cur: 5, cancelled: true }], {
          status: CuttingProposalStatus.CALCULATING,
        }),
        // Làm 3 trên dòng còn 8 bộ -> vẫn dùng được.
        draft(82n, [{ piItem: 72n, snap: 3, cur: 8 }], {
          solverOptions: { partialQuantities: { '72': 3 } },
        }),
        draft(83n, [{ piItem: 73n, snap: 4, cur: 2 }]),
      ]);
      prisma.cuttingProposal.updateMany.mockImplementation(({ where }: { where: { id: bigint } }) =>
        Promise.resolve({ count: where.id === 83n ? 0 : 1 }),
      );
      const out = await service.cancelStaleDraftsForSalesInTx(prisma as never, [
        70n,
        71n,
        72n,
        73n,
      ]);
      expect(out.map((d) => d.id)).toEqual([80n, 81n]);
      expect(out[1]).toEqual(
        expect.objectContaining({ wasCalculating: true, requestedById: 'u-qlsx', label: 'SKU71' }),
      );
      expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 80n, productionInvoiceId: null }) as object,
          data: { status: CuttingProposalStatus.SUPERSEDED },
        }),
      );
      expect(prisma.cuttingProposal.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: 82n }) as object }),
      );
      expect(prisma.cuttingProposalItem.deleteMany.mock.calls.map((c: unknown[]) => c[0])).toEqual([
        { where: { cuttingProposalId: 80n } },
        { where: { cuttingProposalId: 81n } },
      ]);
    });

    it('sau commit: gỡ lượt đang tính khỏi hàng đợi, báo đích danh người bấm Tính', async () => {
      const ctrl = new AbortController();
      queueState().runningSolves.set('81', ctrl);
      queueState().queuedSolveIds.add('81');
      await service.afterDraftsCancelled(
        [{ id: 81n, wasCalculating: true, requestedById: 'u-qlsx', label: 'SKU71' }],
        'Sales huỷ dòng SKU71 của đơn RP-1',
        'u-sales',
      );
      expect(ctrl.signal.aborted).toBe(true);
      expect(queueState().queuedSolveIds.has('81')).toBe(false);
      expect(notificationsService.emit).toHaveBeenCalledWith('CUTTING_DRAFT_CANCELLED', {
        entityId: '81',
        dedupeKey: 'CUTTING_DRAFT_CANCELLED:81',
        params: {
          label: 'SKU71',
          proposalId: '81',
          requestedById: 'u-qlsx',
          reason: 'Sales huỷ dòng SKU71 của đơn RP-1',
        },
      });
    });
  });

  describe('bảng nhập từ tool ở chi tiết phương án (toDetailResponseDto)', () => {
    const line = {
      materialId: 1n,
      material: { code: 'M', name: 'Sắt', spec: null, unit: 'cây' },
      feasible: true,
      wastePercentage: 2.4,
      patterns: [],
    };
    beforeEach(() => {
      jest
        .spyOn(service as unknown as { toResponseDto: () => unknown }, 'toResponseDto')
        .mockReturnValue({});
    });
    // Bảng nhập lưu không có ngưỡng nào; phương án ERP tính lưu ngưỡng đã so.
    const detail = (source: 'IMPORT' | 'SOLVER') =>
      (
        service as unknown as {
          toDetailResponseDto: (
            p: unknown,
            w: number,
            cutSource: string,
          ) => {
            lines: {
              displayReason: string | null;
              normalWastePctThreshold: number | null;
              usedWasteOverride: boolean;
            }[];
            importChanges: unknown[];
          };
        }
      ).toDetailResponseDto(
        {
          id: 1n,
          source,
          requestedAt: new Date(),
          importInfo: { changes: [{ kind: 'BARS', where: 'Sắt', from: '38', to: '380' }] },
          lines: [
            source === 'IMPORT'
              ? { ...line, overThreshold: null, maxWastePctThreshold: null }
              : { ...line, overThreshold: true, maxWastePctThreshold: 1 },
          ],
        },
        1,
        source,
      );

    it('bảng nhập hao cao: không so ngưỡng, không câu nhắc nào', () => {
      expect(detail('IMPORT').lines[0]).toMatchObject({
        normalWastePctThreshold: null,
        usedWasteOverride: false,
        displayReason: null,
      });
    });

    it('bảng nhập có chỗ người nhập đã sửa', () => {
      expect(detail('IMPORT').importChanges).toEqual([
        { kind: 'BARS', where: 'Sắt', from: '38', to: '380' },
      ]);
    });

    it('phương án ERP tính giữ ngưỡng và câu cũ', () => {
      const dto = detail('SOLVER');
      expect(dto.lines[0]).toMatchObject({ normalWastePctThreshold: 1, usedWasteOverride: true });
      expect(dto.lines[0].displayReason).toContain('KHÔNG tự nới ngưỡng');
      expect(dto.importChanges).toEqual([]);
    });
  });

  describe('materialSpec ở dòng phương án (toDetailResponseDto)', () => {
    type Internals = {
      toResponseDto: (p: unknown) => unknown;
      toDetailResponseDto: (
        p: unknown,
        w: number,
        cutSource: 'SOLVER',
      ) => { lines: { materialSpec: string | null }[] };
    };
    const run = (spec: string | null) => {
      const internals = service as unknown as Internals;
      jest.spyOn(internals, 'toResponseDto').mockReturnValue({});
      const line = {
        materialId: 1n,
        material: { code: 'SAT-025', name: 'Sắt phi 6zem', unit: 'kg', spec },
        feasible: true,
        patterns: [],
      };
      const dto = internals.toDetailResponseDto({ lines: [line] }, 10, 'SOLVER');
      return dto.lines[0].materialSpec;
    };

    it('trả quy cách của vật tư, đã cắt khoảng trắng', () => {
      expect(run(' Ø19 ')).toBe('Ø19');
    });

    it('trả null khi quy cách rỗng / toàn khoảng trắng / null', () => {
      expect(run('   ')).toBeNull();
      expect(run('')).toBeNull();
      expect(run(null)).toBeNull();
    });
  });

  describe('bản nhớ ngắn của loadBatchContext (4 hàm đọc màn Tối ưu cắt sắt)', () => {
    // Mặc định beforeEach: productionInvoiceItem.findMany trả [] -> ctx = null sau đúng 1 truy vấn,
    // đủ để đếm số lần đọc DB mà không cần dựng đủ dữ liệu.
    const reads = () => prisma.productionInvoiceItem.findMany.mock.calls.length;

    afterEach(() => {
      jest.useRealTimers();
    });

    it('(a) gọi đồng thời nhiều hàm đọc chỉ đọc DB 1 lần', async () => {
      await Promise.all([
        service.getBatchSuggestions(),
        service.getBatchCandidates(),
        service.getBatchCandidates(null, null, true),
        service.previewBatch({ productionInvoiceItemIds: [] }),
      ]);
      expect(reads()).toBe(1);
    });

    it('(b) quá TTL thì đọc lại, chưa quá thì dùng bản nhớ', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      jest.setSystemTime(new Date('2026-11-01T00:00:00Z'));
      await service.getBatchSuggestions();
      jest.advanceTimersByTime(2_900);
      await service.getBatchSuggestions();
      expect(reads()).toBe(1);
      jest.advanceTimersByTime(200);
      await service.getBatchSuggestions();
      expect(reads()).toBe(2);
    });

    it('(c) sau thao tác ghi đi qua helper phát realtime thì đọc lại', async () => {
      await service.getBatchSuggestions();
      expect(reads()).toBe(1);
      (
        service as unknown as {
          publishRealtime: (e: string, id: bigint, a: string, u: string | null) => void;
        }
      ).publishRealtime('CUTTING_PROPOSAL', 1n, 'FINISHED', null);
      await service.getBatchSuggestions();
      expect(reads()).toBe(2);
    });

    it('(c2) lần đọc ĐANG CHẠY dở bị xoá thì không được dùng lại sau đó', async () => {
      let release!: (v: unknown[]) => void;
      prisma.productionInvoiceItem.findMany.mockImplementationOnce(
        () => new Promise((resolve) => (release = resolve as (v: unknown[]) => void)),
      );
      const stale = service.getBatchSuggestions();
      (service as unknown as { invalidateBatchContext: () => void }).invalidateBatchContext();
      await service.getBatchSuggestions(); // đọc mới, không chờ lần dở dang
      expect(reads()).toBe(2);
      release([]);
      await stale;
      await service.getBatchSuggestions(); // vẫn dùng bản nhớ của lần đọc MỚI
      expect(reads()).toBe(2);
    });

    it('(d) lỗi không bị nhớ: lần sau đọc lại', async () => {
      prisma.productionInvoiceItem.findMany.mockRejectedValueOnce(new Error('db down'));
      await expect(service.getBatchSuggestions()).rejects.toThrow('db down');
      await expect(service.getBatchSuggestions()).resolves.toEqual([]);
      expect(reads()).toBe(2);
    });
  });

  // Rà soát 18/12 N3 (21/12/2026): phương án neo lệnh SX so cỡ cây với phương án neo PI (productionOrderId NULL) - không để Prisma `not` làm rơi NULL.
  describe('findConflictingStockLengthReason - loại đúng phương án cùng neo', () => {
    type Finder = {
      findConflictingStockLengthReason: (id: bigint, piId: bigint | null) => Promise<string | null>;
    };
    const siblingWhere = () =>
      (
        prisma.cuttingProposalLine.findMany.mock.calls as unknown as Array<
          [{ where: { cuttingProposal?: Record<string, unknown> } }]
        >
      ).find((c) => c[0].where.cuttingProposal)?.[0].where.cuttingProposal;

    it('neo lệnh SX: giữ nhánh productionOrderId NULL (phương án neo PI)', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        productionOrderId: 7n,
        productionInvoiceId: null,
      });
      prisma.cuttingProposalLine.findMany.mockResolvedValueOnce([
        { materialId: 200n, bestStockLengthMm: 6000 },
      ]);
      await (service as unknown as Finder).findConflictingStockLengthReason(70n, 50n);
      expect(siblingWhere()).toMatchObject({
        AND: [{ OR: [{ productionOrderId: null }, { productionOrderId: { not: 7n } }] }],
      });
    });

    it('neo PI: loại đúng phương án neo cùng PI (không ghim lệnh SX)', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        productionOrderId: null,
        productionInvoiceId: 50n,
      });
      prisma.cuttingProposalLine.findMany.mockResolvedValueOnce([
        { materialId: 200n, bestStockLengthMm: 6000 },
      ]);
      await (service as unknown as Finder).findConflictingStockLengthReason(70n, 50n);
      expect(siblingWhere()).toMatchObject({
        AND: [{ NOT: { productionInvoiceId: 50n, productionOrderId: null } }],
      });
    });
  });

  describe('C5 16/11 - countNeedsAction đếm thẳng bằng COUNT', () => {
    type DraftCond = {
      hasInfeasibleLine?: boolean;
      hasOverThreshold?: boolean;
      completedAt?: { lte: Date } | null;
    };
    type Branch = { status?: string; requestedAt?: { lt: Date }; OR?: DraftCond[] };
    type CountWhere = { NOT: unknown; OR: Branch[] };

    it('dùng count (không tải hết danh sách), điều kiện tương đương computeDisplayStatus = NEEDS_ACTION', async () => {
      prisma.cuttingProposal.count.mockResolvedValue(3);
      prisma.cuttingProposal.findMany.mockClear();
      prisma.cuttingProposal.findMany.mockResolvedValueOnce([]);

      await expect(service.countNeedsAction()).resolves.toBe(3);

      // Chỉ đọc phương án tính trước còn nháp của lệnh có SKU huỷ hoặc đã có lệnh sản xuất (26/12/2026).
      expect(prisma.cuttingProposal.findMany.mock.calls).toEqual([
        [
          expect.objectContaining({
            where: {
              status: CuttingProposalStatus.DRAFT,
              items: { some: {} },
              productionInvoice: {
                items: {
                  some: {
                    OR: [{ cancelledAt: { not: null } }, { productionOrder: { isNot: null } }],
                  },
                },
              },
            },
          }),
        ],
      ]);
      const { where } = (prisma.cuttingProposal.count.mock.calls[0] as [{ where: CountWhere }])[0];
      const done = { productionOrder: { floorStage: 'FINISHED' } };
      expect(where.NOT).toEqual([
        { items: { some: {} } },
        // Lệnh đã xong (26/12/2026).
        done,
        {
          productionInvoice: {
            items: { some: {}, every: { OR: [{ cancelledAt: { not: null } }, done] } },
          },
        },
      ]);
      // (30/11/2026) FAILED trừ lượt KHSX tự huỷ ("Đã huỷ"), vẫn giữ errorMessage null (Prisma `not` loại NULL).
      expect(where.OR).toContainEqual({
        status: CuttingProposalStatus.FAILED,
        OR: [{ errorMessage: null }, { errorMessage: { not: 'Đã huỷ' } }],
      });
      const calc = where.OR.find((b) => b.status === CuttingProposalStatus.CALCULATING);
      expect(calc?.requestedAt?.lt).toBeInstanceOf(Date);
      const draft = where.OR.find((b) => b.status === CuttingProposalStatus.DRAFT);
      expect(draft?.OR).toEqual(
        expect.arrayContaining([
          { hasInfeasibleLine: true },
          { hasOverThreshold: true },
          { completedAt: null },
        ]),
      );
      // Cửa sổ tự-duyệt 60s: DRAFT vừa xong dưới 60s chưa tính là "cần xử lý".
      const recent = draft?.OR?.find((c) => c.completedAt?.lte);
      expect(Date.now() - recent!.completedAt!.lte.getTime()).toBeGreaterThanOrEqual(60_000 - 50);
    });

    it('phương án tính trước có SKU huỷ SAU lúc tính cũng là việc cần xử lý, huỷ trước thì không', async () => {
      const at = (h: number) => new Date(Date.UTC(2026, 11, 26, h));
      const draft = (cancelledAt: Date | null) => ({
        requestedAt: at(8),
        productionInvoice: { items: [{ cancelledAt: null }, { cancelledAt }] },
      });
      prisma.cuttingProposal.count.mockResolvedValue(3);
      prisma.cuttingProposal.findMany.mockResolvedValueOnce([draft(at(9)), draft(at(7))]);

      await expect(service.countNeedsAction()).resolves.toBe(4);
    });

    // Huy hiệu (countNeedsAction) và nhãn từng dòng (computeDisplayStatus) phải ra cùng kết quả trên cùng phương án.
    const MIN = 60_000;
    const order = (ageMs: number, floorStage = 'PENDING') => ({
      createdAt: new Date(Date.now() - ageMs),
      floorStage,
    });
    const sku = (productionOrder: object | null, cancelledAt: Date | null = null) => ({
      cancelledAt,
      productionOrder,
      mfgProduct: { factoryCode: 'SKU-1', name: 'Ghế' },
      salesOrder: null,
    });
    const cancelledBefore = new Date(Date.now() - 180 * MIN);
    it.each([
      ['chưa SKU nào có lệnh (chờ Sếp)', [sku(null), sku(null)], false, null],
      ['mới 1/2 SKU có lệnh', [sku(order(5 * MIN)), sku(null)], false, null],
      [
        'đủ lệnh, lệnh mới nhất dưới 60 giây',
        [sku(order(5 * MIN)), sku(order(5_000))],
        false,
        null,
      ],
      ['đủ lệnh quá 60 giây', [sku(order(5 * MIN)), sku(order(2 * MIN))], true, null],
      [
        'SKU còn lại đủ lệnh, SKU kia huỷ TRƯỚC lúc tính',
        [sku(order(5 * MIN)), sku(null, cancelledBefore)],
        true,
        null,
      ],
      ['mọi SKU đã Kết thúc', [sku(order(5 * MIN, 'FINISHED'))], 'done', null],
      ['mọi SKU đã huỷ trước lúc tính', [sku(null, cancelledBefore)], 'done', null],
      ['mọi SKU đã huỷ sau lúc tính', [sku(null, new Date())], 'done', null],
      ['có SKU huỷ SAU lúc tính', [sku(null), sku(null, new Date())], true, null],
      [
        'có SKU huỷ SAU lúc tính, SKU còn lại đã Kết thúc',
        [sku(order(5 * MIN, 'FINISHED')), sku(order(5 * MIN), new Date())],
        'done',
        null,
      ],
      ['vừa tạo lệnh nhưng lần duyệt vừa lỗi', [sku(order(0))], true, 'tồn kho đã đổi'],
      ['lần duyệt lỗi nhưng còn SKU chưa có lệnh', [sku(order(0)), sku(null)], false, 'lỗi'],
    ])('huy hiệu và nhãn khớp nhau: %s', async (_label, items, needsAction, approveError) => {
      const row = {
        id: 70n,
        productionOrderId: null,
        productionInvoiceId: 50n,
        status: CuttingProposalStatus.DRAFT,
        hasInfeasibleLine: false,
        hasOverThreshold: false,
        errorMessage: approveError,
        requestedAt: new Date(Date.now() - 120 * MIN),
        completedAt: new Date(Date.now() - 119 * MIN),
        items: [
          {
            productionInvoiceItemId: 20n,
            quantity: 10,
            productionInvoiceItem: { mfgProduct: { factoryCode: 'SKU-1', name: 'Ghế' } },
          },
        ],
        productionInvoice: { code: 'PI-50', items },
      };
      prisma.cuttingProposal.count.mockResolvedValue(0);
      prisma.cuttingProposal.findMany.mockResolvedValueOnce([row]);

      const counted = await service.countNeedsAction();
      const dto = (
        service as unknown as {
          toResponseDto: (
            p: object,
            cutSource: 'SOLVER',
          ) => { displayStatus: string; displayReason: string | null };
        }
      ).toResponseDto(row, 'SOLVER');

      expect(counted).toBe(needsAction === true ? 1 : 0);
      // Lệnh đã xong: bản chưa duyệt ẩn khỏi màn Cắt sắt như bản đã bị thay.
      const shown = { true: 'NEEDS_ACTION', false: 'OK', done: 'SUPERSEDED' };
      expect(dto.displayStatus).toBe(shown[`${needsAction}` as keyof typeof shown]);
      // Lần duyệt đã lỗi: màn hiện đúng lý do đó, không bảo bấm "Tạo lại" cho ra lại cùng một lỗi.
      if (needsAction === true && approveError) expect(dto.displayReason).toBe(approveError);
    });

    it('tên phương án chỉ kể mã hàng có trong lượt tính: huỷ trước thì bỏ, huỷ sau thì vẫn kể', () => {
      const item = (code: string, orderCode: string, cancelledAt: Date | null) => ({
        ...sku(null, cancelledAt),
        mfgProduct: { factoryCode: code, name: code },
        salesOrder: { orderCode },
      });
      const shown = (items: object[]) => {
        const dto = (
          service as unknown as {
            toResponseDto: (
              p: object,
              cutSource: 'SOLVER',
            ) => Record<'mfgProductCode' | 'mfgProductName' | 'salesOrderCode', string | null>;
          }
        ).toResponseDto(
          {
            id: 70n,
            productionInvoiceId: 50n,
            status: CuttingProposalStatus.APPROVED,
            requestedAt: new Date(Date.now() - 120 * MIN),
            productionInvoice: { code: 'PI-50', items },
          },
          'SOLVER',
        );
        return [dto.mfgProductCode, dto.mfgProductName, dto.salesOrderCode];
      };
      const ghe = item('GHE', 'DON-2', null);

      expect(shown([item('BAN', 'DON-1', cancelledBefore), ghe])).toEqual(['GHE', null, 'DON-2']);
      expect(shown([item('BAN', 'DON-1', new Date()), ghe])).toEqual([
        'BAN, GHE',
        '2 SKU gộp',
        'DON-1, DON-2',
      ]);
      // Cả lệnh đã huỷ: vẫn hiện tên, không để trống.
      expect(shown([item('BAN', 'DON-1', cancelledBefore)])).toEqual(['BAN', null, 'DON-1']);
    });

    it.each([
      [
        'lỗi nghiệp vụ: ghi nguyên câu báo',
        new ConflictException('PI-50: định mức đã đổi'),
        'PI-50: định mức đã đổi',
      ],
      [
        'lỗi kỹ thuật: chỉ cách làm tiếp, không lộ chi tiết',
        new Error('Transaction closed'),
        'bấm "Tạo lại" ở Lệnh sản xuất',
      ],
    ])('ghi lý do lần duyệt lỗi - %s', async (_label, error, expected) => {
      prisma.cuttingProposal.updateMany.mockResolvedValueOnce({ count: 1 });

      await service.markPreSolvedApproveFailed(70n, error, 'admin');

      const { data } = (
        prisma.cuttingProposal.updateMany.mock.calls.at(-1) as [{ data: { errorMessage: string } }]
      )[0];
      expect(data.errorMessage).toContain(expected);
      expect(data.errorMessage).not.toContain('Transaction');
    });
  });
});
