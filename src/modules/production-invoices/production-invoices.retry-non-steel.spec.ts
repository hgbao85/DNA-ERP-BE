import { BadRequestException, ConflictException } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { CuttingProposalsService } from '../cutting-proposals/cutting-proposals.service';
import { ProductionOrdersService } from '../production-orders/production-orders.service';
import { CloudinaryService } from '../uploads/cloudinary.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ConsumableMaterialPurchaseService } from './consumable-material-purchase.service';
import { MaterialYieldRecipePurchaseService } from './material-yield-recipe-purchase.service';
import { PieceMaterialYieldPurchaseService } from './piece-material-yield-purchase.service';
import { ProductionInvoicesService } from './production-invoices.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { ItemDeadlineWriter } from './item-deadline-writer.service';
import { DeadlineChangesService } from './deadline-changes/deadline-changes.service';

/** Thử lại tạo dòng mua ngoài sắt cho SKU đã có lệnh sản xuất (task 2026-11-10). */
describe('ProductionInvoicesService.retryProductionOrder - mua ngoài sắt', () => {
  let service: ProductionInvoicesService;
  let prisma: {
    productionInvoice: { findUnique: jest.Mock };
    productionInvoiceItem: { findUnique: jest.Mock };
    productionOrder: {
      findUnique: jest.Mock;
      findFirst: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
    };
    purchaseProposal: { findFirst: jest.Mock };
    purchaseProposalItem: { count: jest.Mock };
    stockReservation: { findMany: jest.Mock };
    cuttingProposalLine: { findMany: jest.Mock };
    systemConfig: { findUnique: jest.Mock };
    workshop: { findUnique: jest.Mock };
    cuttingProposal: { findMany: jest.Mock };
    steelIssue: { count: jest.Mock };
    issueSlip: { findMany: jest.Mock };
    warehouseTransfer: { findMany: jest.Mock };
    $executeRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let productionOrdersService: {
    createFromApproval: jest.Mock;
    assertActiveBomRevisionExists: jest.Mock;
    assertChoiceMatchesRevision: jest.Mock;
    fetchActiveBomRevisionIds: jest.Mock;
  };
  let cuttingProposalsService: {
    findPreSolvedForInvoice: jest.Mock;
    assertReadyForApproval: jest.Mock;
    approve: jest.Mock;
    approveStuckAutoDraft: jest.Mock;
    invoiceNeedsCutSteel: jest.Mock;
    preSolvedStockShortReasonFor: jest.Mock;
    assertPlanMaterialsHaveWarehouse: jest.Mock;
    assertNotRecalculating: jest.Mock;
    markPreSolvedApproveFailed: jest.Mock;
    recalcRejectedReason: jest.Mock;
    hasCuttingPlan: jest.Mock;
    lacksImportedPlan: jest.Mock;
    hasStuckDraft: jest.Mock;
    requestForOrder: jest.Mock;
    requestForInvoice: jest.Mock;
  };
  let pieceSvc: { computeAndUpsertProposals: jest.Mock };
  let consumableSvc: { computeAndUpsertProposals: jest.Mock };
  let recipeSvc: {
    computeAndUpsertProposals: jest.Mock;
    recomputeSharedPoolForCancelledInvoice: jest.Mock;
  };
  let notificationsService: { emit: jest.Mock; resolve: jest.Mock; resolveByDedupeKey: jest.Mock };
  let realtimeStub: { publishEntityChanged: jest.Mock; publishNotificationCreated: jest.Mock };

  const PHU_AN = 1n;
  const PHUOC_AN = 2n;
  const mfgProduct = { id: 2n, factoryCode: 'SKU-01', name: 'Ghe A' };
  const pi = (status = 'PLANNING') => ({
    id: 7n,
    code: 'PI-7',
    salesOrderId: 1n,
    salesOrder: { orderCode: 'PO-1' },
    status,
    deadline: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    items: [],
  });
  const item = () => ({
    id: 20n,
    productionInvoiceId: 7n,
    mfgProductId: 2n,
    mfgProduct,
    productVariantId: null,
    productVariant: null,
    quantity: 10,
    materialDeadline: null,
    finishedMaterialDeadline: null,
    deliveryDeadline: null,
    prodApprovalStatus: 'APPROVED',
    requestedAt: null,
    requestedById: null,
    warehouseCode: null,
    warehouseName: null,
    qlsxAt: null,
    qlsxById: null,
    decidedAt: null,
    decidedById: null,
    rejectReason: null,
    lsxCode: 'MY-313',
    workshopId: null,
    workshop: null,
    stages: [],
  });

  const setup = (opts: { piStatus?: string; preSolved: { id: bigint; status: string } | null }) => {
    prisma.productionInvoice.findUnique.mockResolvedValue(pi(opts.piStatus));
    prisma.productionInvoiceItem.findUnique.mockResolvedValue(item());
    prisma.productionOrder.findUnique.mockResolvedValue({ id: 5n, poNumber: 'PO-5' });
    cuttingProposalsService.findPreSolvedForInvoice.mockResolvedValue(opts.preSolved);
  };

  const steps: Array<[string, () => jest.Mock, RegExp]> = [
    ['pat/vật tư thành phẩm', () => pieceSvc.computeAndUpsertProposals, /pat/],
    ['vật tư tiêu hao', () => consumableSvc.computeAndUpsertProposals, /tiêu hao/],
    ['nguyên liệu chân nhôm', () => recipeSvc.computeAndUpsertProposals, /chân nhôm/],
  ];

  const expectAllStepsCalled = () => {
    expect(pieceSvc.computeAndUpsertProposals).toHaveBeenCalledWith('7');
    expect(consumableSvc.computeAndUpsertProposals).toHaveBeenCalledWith('7');
    // Luồng công thức cần biết đây là lượt có thể phải hạ (nguyên liệu hết nhu cầu).
    expect(recipeSvc.computeAndUpsertProposals).toHaveBeenCalledWith('7', { dropUnneeded: true });
  };

  const expectNoStepsCalled = () => {
    expect(pieceSvc.computeAndUpsertProposals).not.toHaveBeenCalled();
    expect(consumableSvc.computeAndUpsertProposals).not.toHaveBeenCalled();
    expect(recipeSvc.computeAndUpsertProposals).not.toHaveBeenCalled();
  };

  let cutReimport: Record<'mark' | 'settle' | 'closeFinished', jest.Mock>;

  beforeEach(() => {
    cutReimport = {
      mark: jest.fn().mockResolvedValue(undefined),
      settle: jest.fn().mockResolvedValue(undefined),
      closeFinished: jest.fn().mockResolvedValue(undefined),
    };
    prisma = {
      productionInvoice: { findUnique: jest.fn() },
      productionInvoiceItem: { findUnique: jest.fn() },
      productionOrder: {
        findUnique: jest.fn(),
        findFirst: jest.fn().mockResolvedValue({ id: 9n }),
        // Tra theo dòng SKU (E14): SKU 20 đã có lệnh sản xuất. Bước hạ dòng không còn dùng: không có lệnh nào.
        findMany: jest.fn(({ where }: { where: { productionInvoiceItemId?: unknown } }) =>
          Promise.resolve(where.productionInvoiceItemId ? [{ productionInvoiceItemId: 20n }] : []),
        ),
        count: jest.fn().mockResolvedValue(1),
      },
      // Bước hạ dòng vật tư không còn dùng (dropUnneededNonSteelLines, có spec riêng): không có đề xuất mở thì dừng ngay.
      purchaseProposal: { findFirst: jest.fn().mockResolvedValue(null) },
      purchaseProposalItem: { count: jest.fn().mockResolvedValue(0) },
      // Bước nhả giữ chỗ của vật tư không còn dùng: không giữ gì.
      stockReservation: { findMany: jest.fn().mockResolvedValue([]) },
      cuttingProposalLine: { findMany: jest.fn().mockResolvedValue([]) },
      // "Bảng cắt lấy từ": null = xưởng nào cũng ERP tự tính.
      systemConfig: { findUnique: jest.fn().mockResolvedValue(null) },
      workshop: {
        findUnique: jest.fn(({ where }: { where: { id: bigint } }) =>
          Promise.resolve({ code: where.id === PHU_AN ? 'PHU_AN' : 'PHUOC_AN' }),
        ),
      },
      // Phương án neo cả lệnh, chưa bị thay.
      cuttingProposal: { findMany: jest.fn().mockResolvedValue([]) },
      steelIssue: { count: jest.fn().mockResolvedValue(0) },
      issueSlip: { findMany: jest.fn().mockResolvedValue([]) },
      warehouseTransfer: { findMany: jest.fn().mockResolvedValue([]) },
      $executeRaw: jest.fn().mockResolvedValue(0),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma))),
    };
    productionOrdersService = {
      createFromApproval: jest.fn().mockResolvedValue({ id: 99n }),
      assertActiveBomRevisionExists: jest.fn().mockResolvedValue(undefined),
      assertChoiceMatchesRevision: jest.fn().mockResolvedValue(undefined),
      fetchActiveBomRevisionIds: jest.fn().mockResolvedValue(new Map()),
    };
    cuttingProposalsService = {
      findPreSolvedForInvoice: jest.fn().mockResolvedValue(null),
      assertReadyForApproval: jest
        .fn()
        .mockResolvedValue({ revisionByItemId: new Map<bigint, bigint>() }),
      approve: jest.fn().mockResolvedValue({ id: '1000' }),
      approveStuckAutoDraft: jest.fn().mockResolvedValue(false),
      invoiceNeedsCutSteel: jest.fn().mockResolvedValue(true),
      preSolvedStockShortReasonFor: jest.fn().mockResolvedValue(null),
      assertPlanMaterialsHaveWarehouse: jest.fn().mockResolvedValue(undefined),
      assertNotRecalculating: jest.fn().mockResolvedValue(undefined),
      markPreSolvedApproveFailed: jest.fn().mockResolvedValue(undefined),
      recalcRejectedReason: jest.fn().mockResolvedValue(null),
      hasCuttingPlan: jest.fn().mockResolvedValue(true),
      lacksImportedPlan: jest.fn().mockResolvedValue(false),
      hasStuckDraft: jest.fn().mockResolvedValue(false),
      requestForOrder: jest.fn().mockResolvedValue({ id: '1' }),
      requestForInvoice: jest.fn().mockResolvedValue({ id: '2' }),
    };
    pieceSvc = { computeAndUpsertProposals: jest.fn().mockResolvedValue([]) };
    consumableSvc = { computeAndUpsertProposals: jest.fn().mockResolvedValue([]) };
    recipeSvc = {
      computeAndUpsertProposals: jest.fn().mockResolvedValue([]),
      recomputeSharedPoolForCancelledInvoice: jest.fn().mockResolvedValue(undefined),
    };
    notificationsService = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue(undefined),
      resolveByDedupeKey: jest.fn().mockResolvedValue(undefined),
    };
    const cls = { isActive: jest.fn().mockReturnValue(false), get: jest.fn(), getId: jest.fn() };
    realtimeStub = { publishEntityChanged: jest.fn(), publishNotificationCreated: jest.fn() };
    service = new ProductionInvoicesService(
      prisma as unknown as PrismaServiceType,
      productionOrdersService as unknown as ProductionOrdersService,
      cuttingProposalsService as unknown as CuttingProposalsService,
      pieceSvc as unknown as PieceMaterialYieldPurchaseService,
      consumableSvc as unknown as ConsumableMaterialPurchaseService,
      recipeSvc as unknown as MaterialYieldRecipePurchaseService,
      cls as unknown as ClsService<AppClsStore>,
      { deleteByUrl: jest.fn() } as unknown as CloudinaryService,
      notificationsService as unknown as NotificationsService,
      realtimeStub as unknown as RealtimeService,
      new ItemDeadlineWriter(
        prisma as unknown as PrismaServiceType,
        cls as unknown as ClsService<AppClsStore>,
        notificationsService as unknown as NotificationsService,
      ),
      {
        previewEntries: jest.fn(),
        saveEntries: jest.fn(),
        pendingByItem: jest.fn().mockResolvedValue(new Map()),
      } as unknown as DeadlineChangesService,
      { afterWorkshopChanged: jest.fn(), notifyOutsourceMovesNeeded: jest.fn() } as never,
      {
        getScope: jest
          .fn()
          .mockResolvedValue({ workshopId: null, workshopName: null, visibleWorkshopIds: null }),
      } as never,
      undefined,
      undefined,
      cutReimport as never,
    );
  });

  describe.each([
    ['AC1 (phương án APPROVED)', { id: 1000n, status: 'APPROVED' }],
    ['AC2 (không có phương án, đường cũ)', null],
  ])('%s', (_label, preSolved) => {
    it('tính lại 3 nguồn mua, đóng thông báo, trả DTO, không duyệt lại/tạo lệnh', async () => {
      setup({ preSolved });

      const result = await service.retryProductionOrder('7', '20', 'admin-1');

      expectAllStepsCalled();
      // Có chạy bước hạ dòng của vật tư lệnh không còn dùng, như lượt gốc (25/12/2026).
      expect(prisma.purchaseProposal.findFirst).toHaveBeenCalled();
      expect(notificationsService.resolve).toHaveBeenCalledWith({
        entityType: 'PRODUCTION_INVOICE_ITEM',
        entityId: '20',
        types: ['PI_PRODUCTION_ORDER_FAILED'],
      });
      expect(result).toBeDefined();
      expect(result.id).toBe('20');
      expect(cuttingProposalsService.approve).not.toHaveBeenCalled();
      expect(productionOrdersService.createFromApproval).not.toHaveBeenCalled();
    });

    it.each(steps)(
      'một bước lỗi (%s): 2 bước kia vẫn chạy, ném 409 tiếng Việt nêu tên bước, không đóng thông báo',
      async (_name, getMock, nameRe) => {
        setup({ preSolved });
        getMock().mockRejectedValue(new Error('boom-secret-raw'));

        const err = await service
          .retryProductionOrder('7', '20', 'admin-1')
          .catch((e: unknown) => e);

        expect(err).toBeInstanceOf(ConflictException);
        const msg = String((err as ConflictException).message);
        expect(msg).toMatch(nameRe);
        expect(msg).not.toContain('boom-secret-raw');
        expectAllStepsCalled();
        const closed = (notificationsService.resolve.mock.calls as [{ types: string[] }][]).flatMap(
          ([a]) => a.types,
        );
        expect(closed).toEqual(['PRESOLVED_CUTTING_APPROVE_FAILED']);
      },
    );
  });

  // Vòng 2 (26/12/2026): phần sắt / tạo lệnh lỗi không được chặn bước mua ngoài sắt.
  describe('phần sắt lỗi vẫn tính lại dòng mua ngoài sắt', () => {
    const closedTypes = () =>
      (notificationsService.resolve.mock.calls as [{ types: string[] }][]).flatMap(
        ([a]) => a.types,
      );
    const retry = () =>
      service.retryProductionOrder('7', '20', 'admin-1').catch((e: unknown) => e as Error);

    it('duyệt phương án nháp kẹt trả 409: chạy đủ 3 nguồn rồi ném lại 409 kèm câu mở đầu', async () => {
      setup({ preSolved: null });
      cuttingProposalsService.approveStuckAutoDraft.mockRejectedValue(
        new ConflictException('Không còn đủ cây lẻ - bấm Tính lại'),
      );

      const err = await retry();

      expect(err).toBeInstanceOf(ConflictException);
      expect((err as Error).message).toBe(
        'Đã tính lại dòng mua ngoài sắt. Không còn đủ cây lẻ - bấm Tính lại',
      );
      expectAllStepsCalled();
      expect(closedTypes()).not.toContain('PRESOLVED_CUTTING_APPROVE_FAILED');
    });

    it('cả bước ngoài sắt cũng lỗi: nêu cả hai, không lộ câu lỗi gốc', async () => {
      setup({ preSolved: { id: 1000n, status: 'DRAFT' } });
      cuttingProposalsService.approve.mockRejectedValue(new Error('boom-secret-raw'));
      consumableSvc.computeAndUpsertProposals.mockRejectedValue(new Error('boom-secret-raw'));

      const err = (await retry()) as Error;

      expect(err).toBeInstanceOf(ConflictException);
      expect(err.message).toContain('Chưa duyệt được phương án cắt sắt');
      expect(err.message).toContain('tiêu hao');
      expect(err.message).not.toMatch(/boom-secret-raw|^Đã tính lại/);
    });

    it('không tạo được lệnh cho SKU gửi lên: vẫn tính cho phần lệnh đang chạy, giữ tin lỗi tạo lệnh', async () => {
      setup({ preSolved: null });
      prisma.productionOrder.findUnique.mockResolvedValue(null);
      productionOrdersService.assertActiveBomRevisionExists.mockRejectedValue(
        new ConflictException('SKU chưa có định mức đang dùng'),
      );

      const err = (await retry()) as Error;

      expect(err.message).toBe('Đã tính lại dòng mua ngoài sắt. SKU chưa có định mức đang dùng');
      expectAllStepsCalled();
      expect(closedTypes()).not.toContain('PI_PRODUCTION_ORDER_FAILED');
    });

    it('phương án tính trước có SKU huỷ sau lúc tính: không duyệt, 409 chỉ sang Cắt sắt', async () => {
      const requestedAt = new Date('2026-12-20T00:00:00Z');
      setup({ preSolved: { id: 1000n, status: 'DRAFT', requestedAt } as never });
      prisma.productionInvoice.findUnique.mockResolvedValue({
        ...pi(),
        items: [{ ...item(), id: 21n, cancelledAt: new Date('2026-12-21T00:00:00Z') }],
      });

      const err = (await retry()) as Error;

      expect(err.message).toContain(
        'PI-7: có SKU bị huỷ sau khi tính phương án cắt - vào Cắt sắt bấm Tính lại',
      );
      expect(cuttingProposalsService.approve).not.toHaveBeenCalled();
    });

    it('SKU chưa có lệnh mà phương án tính trước đã cũ: vẫn tạo lệnh (để Tính lại được), không duyệt', async () => {
      const requestedAt = new Date('2026-12-20T00:00:00Z');
      setup({ preSolved: { id: 1000n, status: 'DRAFT', requestedAt } as never });
      prisma.productionOrder.findUnique.mockResolvedValue(null);
      prisma.productionInvoice.findUnique.mockResolvedValue({
        ...pi(),
        items: [{ ...item(), id: 21n, cancelledAt: new Date('2026-12-21T00:00:00Z') }],
      });

      const err = (await retry()) as Error;

      expect(productionOrdersService.createFromApproval).toHaveBeenCalled();
      expect(cuttingProposalsService.approve).not.toHaveBeenCalled();
      expect(err.message).toContain('vào Cắt sắt bấm Tính lại');
    });

    describe('phương án tính trước đã cũ (26/12/2026)', () => {
      const requestedAt = new Date('2026-12-20T00:00:00Z');
      const draft = { id: 1000n, status: 'DRAFT', requestedAt };
      // Câu của approve() khi lệnh sản xuất vừa tạo không theo bản định mức đã tính.
      const mismatch = new ConflictException(
        'PI-7: định mức hoặc số bộ của SKU SKU-01 đã đổi - vào Cắt sắt bấm Tính lại',
      );
      /** Lệnh có SKU 20 (gửi lên) và các SKU khác đã duyệt. */
      const setupOrders = (opts: {
        hasOrder: boolean;
        others?: string[];
        merged?: boolean;
        noPlan?: boolean;
      }) => {
        setup({ preSolved: opts.noPlan ? null : draft });
        if (opts.noPlan) cuttingProposalsService.hasCuttingPlan.mockResolvedValue(false);
        if (!opts.hasOrder) prisma.productionOrder.findUnique.mockResolvedValue(null);
        prisma.productionInvoice.findUnique.mockResolvedValue({
          ...pi(),
          isMerged: opts.merged ?? false,
          items: [
            item(),
            ...(opts.others ?? []).map((code, i) => ({
              ...item(),
              id: BigInt(21 + i),
              mfgProduct: { ...mfgProduct, factoryCode: code },
            })),
          ],
        });
      };

      it('chưa có lệnh, định mức đã đổi: tạo lệnh theo định mức đang dùng, 409 chỉ sang Tính lại và đánh dấu bản nháp', async () => {
        setupOrders({ hasOrder: false });
        cuttingProposalsService.approve.mockRejectedValue(mismatch);

        const err = (await retry()) as Error;

        expect(productionOrdersService.assertActiveBomRevisionExists).toHaveBeenCalledWith(2n);
        expect(productionOrdersService.createFromApproval).toHaveBeenCalledWith(
          20n,
          2n,
          10,
          undefined,
        );
        expect(cuttingProposalsService.requestForOrder).not.toHaveBeenCalled();
        expect(err).toBeInstanceOf(ConflictException);
        expect(err.message).toBe(
          `Đã tạo lệnh sản xuất cho SKU SKU-01. Đã tính lại dòng mua ngoài sắt. ${mismatch.message}`,
        );
        expect(cuttingProposalsService.markPreSolvedApproveFailed).toHaveBeenCalledWith(
          1000n,
          mismatch,
          'admin-1',
        );
        expect(closedTypes()).toContain('PI_PRODUCTION_ORDER_FAILED');
        expect(realtimeStub.publishEntityChanged).toHaveBeenCalledWith(
          expect.objectContaining({ entity: 'PRODUCTION_INVOICE', entityId: 7n }),
        );
      });

      it('còn SKU khác chưa có lệnh: 409 bảo tạo lệnh cho SKU đó trước', async () => {
        setupOrders({ hasOrder: false, others: ['SKU-02'] });

        const err = (await retry()) as Error;

        expect(err.message).toContain('Đã tạo lệnh sản xuất cho SKU SKU-01');
        expect(err.message).toContain('SKU SKU-02 đã duyệt nhưng chưa có lệnh sản xuất');
        expect(err.message).not.toContain('Cắt sắt');
        expect(cuttingProposalsService.approve).not.toHaveBeenCalled();
        // Chưa phải phương án hỏng: bản nháp không bị đánh dấu lỗi.
        expect(cuttingProposalsService.markPreSolvedApproveFailed).not.toHaveBeenCalled();
      });

      it('đang tính lại dở: 409 bảo đợi, không duyệt chen bản cũ, không đánh dấu lỗi', async () => {
        setupOrders({ hasOrder: true });
        cuttingProposalsService.assertNotRecalculating.mockRejectedValue(
          new ConflictException('PI-7: phương án cắt đang được tính lại'),
        );

        const err = (await retry()) as Error;

        expect(err.message).toContain('đang được tính lại');
        expect(cuttingProposalsService.approve).not.toHaveBeenCalled();
        expect(cuttingProposalsService.markPreSolvedApproveFailed).not.toHaveBeenCalled();
      });

      it('đã tính lại mà phương án mới vượt ngưỡng: nói cần quản lý quyết, không bảo Tính lại nữa', async () => {
        setupOrders({ hasOrder: true });
        cuttingProposalsService.approve.mockRejectedValue(mismatch);
        cuttingProposalsService.recalcRejectedReason.mockResolvedValue(
          'vật tư V30 cắt được nhưng vượt ngưỡng hao hụt cho phép',
        );

        const err = (await retry()) as Error;

        expect(err).toBeInstanceOf(ConflictException);
        expect(err.message).toContain('vật tư V30 cắt được nhưng vượt ngưỡng hao hụt cho phép');
        expect(err.message).toContain('cần quản lý quyết định');
        expect(err.message).not.toContain('bấm Tính lại');
      });

      it('duyệt lỗi kỹ thuật: giữ câu bảo thử lại, không nói tới phương án tính lại', async () => {
        setupOrders({ hasOrder: true });
        cuttingProposalsService.approve.mockRejectedValue(new Error('Transaction already closed'));
        cuttingProposalsService.recalcRejectedReason.mockResolvedValue('vượt ngưỡng');

        const err = (await retry()) as Error;

        expect(err.message).toContain('đợi một lát rồi bấm "Tạo lại" lần nữa');
        expect(err.message).not.toContain('quản lý');
      });

      it('vừa tạo lệnh, dòng mua ngoài sắt lỗi: vẫn 200 và để lại tin cho Admin', async () => {
        setupOrders({ hasOrder: false });
        consumableSvc.computeAndUpsertProposals.mockRejectedValue(new Error('boom'));

        expect(await retry()).not.toBeInstanceOf(Error);
        expect(cuttingProposalsService.approve).toHaveBeenCalledWith('1000', 'admin-1');
        expect(notificationsService.emit).toHaveBeenCalledWith(
          'NON_STEEL_PURCHASE_FAILED',
          expect.anything(),
        );
      });

      it.each([
        ['vừa tạo lệnh cho SKU cuối', false],
        ['đã đủ lệnh sản xuất', true],
      ])(
        'lệnh gộp không còn phương án nào, %s: tính MỘT phương án cho cả lệnh',
        async (_label, hasOrder) => {
          setupOrders({ hasOrder, merged: true, noPlan: true });

          expect(await retry()).not.toBeInstanceOf(Error);

          expect(cuttingProposalsService.requestForInvoice).toHaveBeenCalledWith(
            7n,
            expect.objectContaining({ requestedById: 'admin-1' }),
          );
          expect(cuttingProposalsService.requestForOrder).not.toHaveBeenCalled();
        },
      );

      it('lệnh gộp không còn phương án nào mà còn thiếu lệnh: nêu SKU thiếu, chưa tính', async () => {
        setupOrders({ hasOrder: false, merged: true, noPlan: true, others: ['SKU-02'] });

        const err = (await retry()) as Error;

        expect(err.message).toContain('SKU SKU-02 đã duyệt nhưng chưa có lệnh sản xuất');
        expect(cuttingProposalsService.requestForInvoice).not.toHaveBeenCalled();
      });

      it('lệnh gộp còn phương án (kể cả đang tính / lỗi): không tính thêm', async () => {
        setupOrders({ hasOrder: true, merged: true, noPlan: true });
        cuttingProposalsService.hasCuttingPlan.mockResolvedValue(true);

        expect(await retry()).not.toBeInstanceOf(Error);
        expect(cuttingProposalsService.requestForInvoice).not.toHaveBeenCalled();
      });

      it('vật tư chưa có Kho (400): không tạo lệnh', async () => {
        setupOrders({ hasOrder: false });
        cuttingProposalsService.assertPlanMaterialsHaveWarehouse.mockRejectedValue(
          new BadRequestException('Vật tư chưa được cấu hình Kho'),
        );

        const err = (await retry()) as { getStatus?: () => number; message: string };

        expect(err.getStatus?.()).toBe(400);
        expect(err.message).toContain('chưa được cấu hình Kho');
        expect(productionOrdersService.createFromApproval).not.toHaveBeenCalled();
      });

      it('đã có lệnh, tồn bị lệnh khác lấy: không duyệt, 409 chỉ sang Tính lại', async () => {
        setupOrders({ hasOrder: true });
        cuttingProposalsService.preSolvedStockShortReasonFor.mockResolvedValue(
          'cây lẻ còn 2, cần 5',
        );

        const err = (await retry()) as Error;

        expect(cuttingProposalsService.approve).not.toHaveBeenCalled();
        expect(err.message).toContain('(cây lẻ còn 2, cần 5) - vào Cắt sắt bấm Tính lại');
      });

      it('đã có lệnh nhưng SKU khác chưa có: nêu SKU đó, không duyệt', async () => {
        setupOrders({ hasOrder: true, others: ['SKU-02'] });

        const err = (await retry()) as Error;

        expect(cuttingProposalsService.approve).not.toHaveBeenCalled();
        expect(err.message).toContain('SKU SKU-02 đã duyệt nhưng chưa có lệnh sản xuất');
      });

      it('bản "Tính lại" còn nháp được duyệt trước: bản tính trước đã bị thay nên không duyệt nữa', async () => {
        setupOrders({ hasOrder: true });
        cuttingProposalsService.approveStuckAutoDraft.mockResolvedValue(true);
        cuttingProposalsService.findPreSolvedForInvoice
          .mockReset()
          .mockResolvedValueOnce(draft)
          .mockResolvedValue(null);

        expect(await retry()).not.toBeInstanceOf(Error);
        expect(cuttingProposalsService.approve).not.toHaveBeenCalled();
      });
    });

    it('không còn phương án kẹt thì bấm "Tạo lại" đóng tin duyệt lỗi; còn kẹt thì giữ', async () => {
      setup({ preSolved: null });
      await retry();
      expect(closedTypes()).toContain('PRESOLVED_CUTTING_APPROVE_FAILED');

      notificationsService.resolve.mockClear();
      cuttingProposalsService.hasStuckDraft.mockResolvedValue(true);
      await retry();
      expect(closedTypes()).not.toContain('PRESOLVED_CUTTING_APPROVE_FAILED');
    });

    it('chạy bù sau khởi động lại cho lệnh đã xong có SKU huỷ: hạ rồi tính lại mua chung của xưởng', async () => {
      prisma.productionOrder.count.mockImplementation(({ where }: { where: { status: unknown } }) =>
        Promise.resolve(where.status === 'CANCELLED' ? 1 : 0),
      );

      await (
        service as unknown as { recoverPurchasesAfterRestart: (id: bigint) => Promise<void> }
      ).recoverPurchasesAfterRestart(7n);

      expect(recipeSvc.recomputeSharedPoolForCancelledInvoice).toHaveBeenCalledWith(7n);
    });
  });

  // Đề xuất số 2 của IT (13/11/2026): đường TỰ ĐỘNG (sau khi Sếp duyệt) lỗi thì báo Admin; chạy đủ 3 bước thì đóng.
  describe('báo Admin khi tạo dòng mua ngoài sắt lỗi', () => {
    type Compute = (piId: bigint, context: string, opts?: { rethrow?: boolean }) => Promise<void>;
    const compute = (): Compute =>
      (
        service as unknown as { computeNonSteelPurchaseProposals: Compute }
      ).computeNonSteelPurchaseProposals.bind(service);

    it.each(steps)(
      'đường tự động, bước %s lỗi: báo Admin 1 thông báo/PI, nêu tên bước, không ném lỗi',
      async (_n, getMock, nameRe) => {
        prisma.productionInvoice.findUnique.mockResolvedValue({ code: 'PI-7' });
        getMock().mockRejectedValue(new Error('boom-secret-raw'));

        await expect(compute()(7n, 'PI item 20')).resolves.toBeUndefined();

        expect(notificationsService.emit).toHaveBeenCalledWith(
          'NON_STEEL_PURCHASE_FAILED',
          expect.objectContaining({
            entityId: '7',
            dedupeKey: 'NON_STEEL_PURCHASE_FAILED:7',
            params: expect.objectContaining({ piCode: 'PI-7', count: 1 }) as unknown,
          }),
        );
        const call = notificationsService.emit.mock.calls.find(
          (c: unknown[]) => c[0] === 'NON_STEEL_PURCHASE_FAILED',
        ) as [string, { params: { errorMessage: string } }];
        expect(call[1].params.errorMessage).toMatch(nameRe);
        expect(call[1].params.errorMessage).not.toContain('boom-secret-raw');
        expect(notificationsService.resolve).not.toHaveBeenCalled();
      },
    );

    it('chạy đủ 3 bước: đóng thông báo cũ, không báo gì', async () => {
      await compute()(7n, 'PI item 20');

      expect(notificationsService.resolve).toHaveBeenCalledWith({
        entityType: 'PRODUCTION_INVOICE',
        entityId: '7',
        types: ['NON_STEEL_PURCHASE_FAILED'],
      });
      expect(notificationsService.emit).not.toHaveBeenCalledWith(
        'NON_STEEL_PURCHASE_FAILED',
        expect.anything(),
      );
    });

    it('Admin bấm "Tạo lại" mà vẫn lỗi: không gửi thêm thông báo (lỗi đã hiện trên màn hình)', async () => {
      consumableSvc.computeAndUpsertProposals.mockRejectedValue(new Error('x'));
      await expect(compute()(7n, 'retry', { rethrow: true })).rejects.toThrow(ConflictException);
      expect(notificationsService.emit).not.toHaveBeenCalledWith(
        'NON_STEEL_PURCHASE_FAILED',
        expect.anything(),
      );
    });
  });

  describe('AC4 (phương án còn DRAFT)', () => {
    it.each(steps)(
      'một bước lỗi (%s): vẫn duyệt phương án, ném 409 nêu tên bước, không đóng thông báo',
      async (_name, getMock, nameRe) => {
        setup({ preSolved: { id: 1000n, status: 'DRAFT' } });
        getMock().mockRejectedValue(new Error('boom-secret-raw'));

        const err = await service
          .retryProductionOrder('7', '20', 'admin-1')
          .catch((e: unknown) => e);

        expect(cuttingProposalsService.approve).toHaveBeenCalledWith('1000', 'admin-1');
        expect(err).toBeInstanceOf(ConflictException);
        const msg = String((err as ConflictException).message);
        expect(msg).toMatch(nameRe);
        expect(msg).not.toContain('boom-secret-raw');
        // Không đóng thông báo lỗi tạo lệnh / mua ngoài sắt (bước mua còn lỗi). CS3 18/11: phương án cắt đã duyệt lại được
        // nên CHỈ đóng cảnh báo "phương án cắt chưa duyệt".
        expect(notificationsService.resolve).toHaveBeenCalledTimes(1);
        expect(notificationsService.resolve).toHaveBeenCalledWith({
          entityType: 'PRODUCTION_INVOICE',
          entityId: '7',
          types: ['PRESOLVED_CUTTING_APPROVE_FAILED'],
        });
      },
    );
  });

  describe('CS3 18/11: duyệt phương án tính trước lỗi sau khi Sếp duyệt -> báo Admin', () => {
    it('Sếp duyệt (finalizePreSolvedProposal) mà approve() lỗi -> phát PRESOLVED_CUTTING_APPROVE_FAILED, vẫn chạy mua ngoài sắt', async () => {
      setup({ preSolved: { id: 1000n, status: 'DRAFT' } });
      cuttingProposalsService.approve.mockRejectedValue(new Error('Transaction timeout'));

      await (
        service as unknown as {
          finalizePreSolvedProposal: (pi: bigint, p: bigint, c: string, u: string) => Promise<void>;
        }
      ).finalizePreSolvedProposal(7n, 1000n, 'PI item 20', 'boss-1');

      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PRESOLVED_CUTTING_APPROVE_FAILED',
        expect.objectContaining({ entityId: '7' }),
      );
    });
  });

  describe('mọi SKU đã Kết thúc (25/12/2026)', () => {
    beforeEach(() => {
      setup({ preSolved: null });
      prisma.productionOrder.count.mockResolvedValue(0);
    });

    it('409, không tính mua của lệnh; hạ phần mua chung của xưởng rồi đóng tin lỗi của đúng lệnh này', async () => {
      await expect(service.retryProductionOrder('7', '20', 'admin-1')).rejects.toThrow(
        'mọi SKU đã Kết thúc',
      );
      expectNoStepsCalled();
      expect(recipeSvc.recomputeSharedPoolForCancelledInvoice).toHaveBeenCalledWith(7n);
      expect(notificationsService.resolveByDedupeKey).toHaveBeenCalledWith(
        'NON_STEEL_PURCHASE_FAILED',
        'NON_STEEL_PURCHASE_FAILED:7',
      );
      // Tin "mua gộp tồn chung chưa xong" (khoá riêng của xưởng) không đóng theo; chỉ tin duyệt phương án đã hết đúng.
      expect(notificationsService.resolve.mock.calls).toEqual([
        [
          {
            entityType: 'PRODUCTION_INVOICE',
            entityId: '7',
            types: ['PRESOLVED_CUTTING_APPROVE_FAILED'],
          },
        ],
      ]);
    });

    it('lệnh còn dòng mua chưa ký: 409 nói rõ còn mấy dòng để Mua hàng kiểm lại', async () => {
      prisma.purchaseProposalItem.count.mockResolvedValue(2);
      await expect(service.retryProductionOrder('7', '20', 'admin-1')).rejects.toThrow(
        /mọi SKU đã Kết thúc.*Còn 2 dòng mua chưa ký/,
      );
      const [[{ where }]] = prisma.purchaseProposalItem.count.mock.calls as [[{ where: object }]];
      expect(where).toEqual({
        proposal: { productionInvoiceId: 7n },
        sharedPool: false,
        buyQty: { gt: 0 },
        status: { notIn: ['PURCHASING', 'PURCHASED'] },
      });
    });

    describe('có SKU đã huỷ: làm bù lượt hạ dòng mua lúc huỷ bị lỗi', () => {
      beforeEach(() => {
        prisma.productionOrder.count.mockImplementation(
          ({ where }: { where: { status: unknown } }) =>
            Promise.resolve(where.status === 'CANCELLED' ? 1 : 0),
        );
      });

      it('hạ phần của SKU huỷ (không mua thêm), 409 nói đã hạ', async () => {
        await expect(service.retryProductionOrder('7', '20', 'admin-1')).rejects.toThrow(
          'đã hạ phần mua của SKU huỷ',
        );
        const lowering = { lowerSignedOnDrop: true, lowerOnly: true };
        expect(pieceSvc.computeAndUpsertProposals).toHaveBeenCalledWith('7', lowering);
        expect(consumableSvc.computeAndUpsertProposals).toHaveBeenCalledWith('7', lowering);
        expect(recipeSvc.computeAndUpsertProposals).toHaveBeenCalledWith('7', {
          ...lowering,
          dropUnneeded: true,
        });
        expect(recipeSvc.recomputeSharedPoolForCancelledInvoice).toHaveBeenCalledWith(7n);
      });

      it('hạ vẫn lỗi: 409 nêu nguồn lỗi, giữ tin lỗi, không nói là đã hạ', async () => {
        consumableSvc.computeAndUpsertProposals.mockRejectedValue(new Error('boom-raw'));
        const err = (await service
          .retryProductionOrder('7', '20', 'admin-1')
          .catch((e: unknown) => e)) as Error;
        expect(err).toBeInstanceOf(ConflictException);
        expect(err.message).toMatch(/tiêu hao/);
        expect(err.message).not.toMatch(/đã hạ|boom-raw/);
        expect(notificationsService.resolveByDedupeKey).not.toHaveBeenCalled();
        expect(notificationsService.resolve).not.toHaveBeenCalled();
      });
    });

    it('hạ phần mua chung lỗi: giữ tin lỗi, 409 chỉ chỗ bấm lại', async () => {
      recipeSvc.recomputeSharedPoolForCancelledInvoice.mockRejectedValue(new Error('boom-raw'));
      const err = await service.retryProductionOrder('7', '20', 'admin-1').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as Error).message).toContain('Tính mua tồn chung');
      expect((err as Error).message).not.toContain('boom-raw');
      expect(notificationsService.resolveByDedupeKey).not.toHaveBeenCalled();
    });
  });

  describe('AC5 (PI đã huỷ) - 26/12: nút "Đóng nốt dòng mua" làm bù, không tính mua', () => {
    const release = jest.fn();
    const releaseSegments = jest.fn();
    const update = jest.fn();
    beforeEach(() => {
      release.mockReset().mockResolvedValue(0);
      releaseSegments.mockReset().mockResolvedValue({});
      update.mockReset();
      Object.assign(service, {
        stockReservations: { releaseByProductionInvoice: release },
        segmentStock: { releaseOrderHoldings: releaseSegments },
      });
      const line = {
        id: 1n,
        proposalId: 10n,
        status: 'NEW',
        buyQty: { toNumber: () => 100 },
        orderQty: null,
        receivedQty: { toNumber: () => 0 },
        supplierOrderId: null,
        sharedPool: false,
      };
      Object.assign(prisma.purchaseProposal, {
        findMany: jest.fn().mockResolvedValue([{ id: 10n }]),
        findUnique: jest.fn().mockResolvedValue({ status: 'NEW', items: [] }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ status: 'NEW', items: [] }),
        update: jest.fn(),
      });
      Object.assign(prisma.purchaseProposalItem, {
        findMany: jest.fn().mockResolvedValue([line]),
        update,
      });
    });

    it.each([
      ['APPROVED', { id: 1000n, status: 'APPROVED' }],
      ['null', null],
      ['DRAFT', { id: 1000n, status: 'DRAFT' }],
    ])('preSolved %s: đóng dòng, nhả giữ chỗ, đóng tin, không tính mua', async (_l, preSolved) => {
      setup({ piStatus: 'CANCELLED', preSolved });

      const result = await service.retryProductionOrder('7', '20', 'admin-1');

      expect(result.id).toBe('20');
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 1n },
          data: expect.objectContaining({ buyQty: 0, status: 'PURCHASED' }) as unknown,
        }),
      );
      expect(release).toHaveBeenCalledWith(expect.anything(), 7n);
      expect(notificationsService.resolve).toHaveBeenCalledWith({
        entityType: 'PRODUCTION_INVOICE',
        entityId: '7',
        types: ['PRESOLVED_CUTTING_APPROVE_FAILED'],
      });
      expect(releaseSegments).toHaveBeenCalled();
      expect(recipeSvc.recomputeSharedPoolForCancelledInvoice).toHaveBeenCalledWith(7n);
      expect(notificationsService.resolveByDedupeKey).toHaveBeenCalledWith(
        'NON_STEEL_PURCHASE_FAILED',
        'NON_STEEL_PURCHASE_FAILED:7',
      );
      expectNoStepsCalled();
      expect(cuttingProposalsService.approve).not.toHaveBeenCalled();
      expect(productionOrdersService.createFromApproval).not.toHaveBeenCalled();
    });

    it('một bước lỗi: 409 tiếng Việt nêu bước, giữ tin lỗi', async () => {
      setup({ piStatus: 'CANCELLED', preSolved: null });
      release.mockRejectedValue(new Error('boom-raw'));

      const err = await service.retryProductionOrder('7', '20', 'admin-1').catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ConflictException);
      expect((err as Error).message).toContain('chưa nhả hàng đang giữ được');
      expect((err as Error).message).not.toContain('boom-raw');
      expect(notificationsService.resolveByDedupeKey).not.toHaveBeenCalled();
    });
  });

  describe('26/12', () => {
    it('E14: SKU còn lại chưa có lệnh sản xuất -> nêu mã SKU, không nói "mọi SKU đã Kết thúc"', async () => {
      setup({ preSolved: null });
      prisma.productionInvoice.findUnique.mockResolvedValue({ ...pi(), items: [item()] });
      prisma.productionOrder.count.mockResolvedValue(0);
      prisma.productionOrder.findMany.mockResolvedValue([]);

      const err = (await service
        .retryProductionOrder('7', '20', 'admin-1')
        .catch((e: unknown) => e)) as Error;

      expect(err).toBeInstanceOf(ConflictException);
      expect(err.message).toContain('chưa có lệnh sản xuất');
      expect(err.message).not.toContain('mọi SKU');
      expectNoStepsCalled();
    });

    it('S6: phương án tự duyệt lỗi còn nháp -> duyệt lại rồi đóng tin', async () => {
      setup({ preSolved: null });
      cuttingProposalsService.approveStuckAutoDraft.mockResolvedValue(true);

      await service.retryProductionOrder('7', '20', 'admin-1');

      expect(cuttingProposalsService.approveStuckAutoDraft).toHaveBeenCalledWith(7n, 'admin-1');
      expect(notificationsService.resolve).toHaveBeenCalledWith({
        entityType: 'PRODUCTION_INVOICE',
        entityId: '7',
        types: ['PRESOLVED_CUTTING_APPROVE_FAILED'],
      });
    });
  });

  describe('recomputeAfterShortClose - sau "Đóng phần thiếu"', () => {
    const count = jest.fn();
    const closed = (...pis: bigint[]) =>
      pis.map((productionInvoiceId) => ({ productionInvoiceId, materialId: 500n }));
    const dec = (n: number) => ({ toNumber: () => n });
    const buying = jest.fn();
    const stock = jest.fn();
    const held = jest.fn();
    /** Vật tư có % hao mua. */
    const padded = jest.fn();
    /** Lệnh còn dòng mua chưa ký của vật tư 500. */
    const stillBuying = (...pis: bigint[]) =>
      buying.mockResolvedValue(
        pis.map((productionInvoiceId) => ({ materialId: 500n, proposal: { productionInvoiceId } })),
      );
    beforeEach(() => {
      count.mockReset().mockResolvedValue(1);
      buying.mockReset().mockResolvedValue([]);
      padded.mockReset().mockResolvedValue([]);
      stock
        .mockReset()
        .mockResolvedValue([{ materialId: 500n, warehouseId: 1n, _sum: { qty: dec(50) } }]);
      held.mockReset().mockResolvedValue([
        {
          materialId: 500n,
          warehouseId: 1n,
          _sum: { quantity: dec(30), consumedQty: dec(10) },
        },
      ]);
      Object.assign(prisma.productionOrder, { count });
      Object.assign(prisma, {
        purchaseProposalItem: { findMany: buying },
        material: { findMany: padded },
        stockQuant: { groupBy: stock },
        stockReservation: { groupBy: held },
      });
      // Bước hạ dòng vật tư không còn dùng (dropUnneededNonSteelLines) có spec riêng.
      prisma.$transaction.mockResolvedValue([]);
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
    });

    it('mỗi lệnh tính 1 lần theo thứ tự id, chỉ các vật tư vừa đóng của lệnh đó, không hạ dòng đã ký', async () => {
      await service.recomputeAfterShortClose([
        ...closed(9n, 7n, 9n),
        { productionInvoiceId: 9n, materialId: 501n },
      ]);
      for (const svc of [pieceSvc, consumableSvc, recipeSvc]) {
        expect(svc.computeAndUpsertProposals.mock.calls).toEqual([
          ['7', { shortClosedMaterialIds: [500n] }],
          ['9', { shortClosedMaterialIds: [500n, 501n] }],
        ]);
      }
      // Chỉ tính vài vật tư nên không đủ căn cứ đóng tin "tạo dòng mua lỗi" của cả lệnh.
      expect(notificationsService.resolve).not.toHaveBeenCalled();
    });

    it('recomputeBeforeRevise ("Thay phiếu"): chỉ hạ đúng các dòng của đơn, lượt 2 của đơn gộp cũng vậy', async () => {
      stillBuying(7n);
      const lines = [
        { itemId: 71n, productionInvoiceId: 7n, materialId: 500n },
        { itemId: 91n, productionInvoiceId: 9n, materialId: 500n },
      ];
      await service.recomputeBeforeRevise(lines);
      const opts = {
        shortClosedMaterialIds: [500n],
        reopenItemIds: [71n, 91n],
      };
      expect(consumableSvc.computeAndUpsertProposals.mock.calls).toEqual([
        ['7', opts],
        ['9', opts],
        ['7', opts],
      ]);
      // Tìm lệnh cần lượt 2: tính cả dòng đã ký đang phải hạ, không chỉ dòng chưa ký.
      const [[{ where }]] = buying.mock.calls as [[{ where: { OR: object[] } }]];
      expect(where.OR).toContainEqual({ id: { in: [71n, 91n] } });
    });

    it('recomputeBeforeRevise lỗi: báo Admin, không ném (không chặn Thay phiếu)', async () => {
      consumableSvc.computeAndUpsertProposals.mockRejectedValue(new Error('boom-raw'));
      await expect(
        service.recomputeBeforeRevise([{ itemId: 71n, productionInvoiceId: 7n, materialId: 500n }]),
      ).resolves.toBeUndefined();
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'NON_STEEL_PURCHASE_FAILED',
        expect.anything(),
      );
    });

    const calledPis = () =>
      pieceSvc.computeAndUpsertProposals.mock.calls.map(([id]: string[]) => id);

    it('đơn gộp: lệnh trước còn phải mua mà vật tư đó còn hàng chưa ai giữ thì tính lại lần 2, trừ lệnh cuối', async () => {
      stillBuying(7n, 9n, 10n);
      await service.recomputeAfterShortClose(closed(7n, 8n, 9n, 10n));
      expect(calledPis()).toEqual(['7', '8', '9', '10', '7', '9']);
    });

    it('lượt 2: lệnh trước đã lấy hết hàng tự do thì các lệnh sau không tính lại nữa', async () => {
      stillBuying(7n, 8n, 9n);
      stock
        .mockResolvedValueOnce([{ materialId: 500n, warehouseId: 1n, _sum: { qty: dec(50) } }])
        .mockResolvedValue([{ materialId: 500n, warehouseId: 1n, _sum: { qty: dec(20) } }]);
      await service.recomputeAfterShortClose(closed(7n, 8n, 9n, 10n));
      expect(calledPis()).toEqual(['7', '8', '9', '10', '7']);
    });

    it('vật tư có % hao: mọi lệnh tính lại, cả lệnh cuối (phần hao không giữ chỗ, lệnh khác có thể đã lấy mất)', async () => {
      padded.mockResolvedValue([{ id: 500n }]);
      stock.mockResolvedValue([]);
      await service.recomputeAfterShortClose(closed(7n, 8n, 9n));
      expect(calledPis()).toEqual(['7', '8', '9', '7', '8', '9']);
    });

    it('đơn gộp mà kho không còn hàng tự do, hoặc đóng 1 lệnh: chỉ tính 1 lượt', async () => {
      stillBuying(7n);
      held.mockResolvedValue([
        {
          materialId: 500n,
          warehouseId: 1n,
          _sum: { quantity: dec(60), consumedQty: dec(10) },
        },
      ]);
      await service.recomputeAfterShortClose(closed(7n, 9n));
      expect(calledPis()).toEqual(['7', '9']);
      held.mockResolvedValue([]);
      await service.recomputeAfterShortClose(closed(7n));
      expect(calledPis()).toEqual(['7', '9', '7']);
    });

    it('lệnh đã huỷ / mọi SKU đã Kết thúc: chỉ tính lại phần tồn chung của vật tư vừa đóng, lệnh khác vẫn tính', async () => {
      count.mockResolvedValueOnce(0);
      await service.recomputeAfterShortClose(closed(7n, 9n));
      expect(pieceSvc.computeAndUpsertProposals.mock.calls.map(([id]: string[]) => id)).toEqual([
        '9',
      ]);
      expect(recipeSvc.recomputeSharedPoolForCancelledInvoice.mock.calls).toEqual([[7n, [500n]]]);
    });

    it('lệnh đã huỷ / Kết thúc, tính lại tồn chung lỗi: báo Admin', async () => {
      count.mockResolvedValue(0);
      recipeSvc.recomputeSharedPoolForCancelledInvoice.mockRejectedValue(new Error('db'));
      await service.recomputeAfterShortClose(closed(7n));
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'NON_STEEL_PURCHASE_FAILED',
        expect.objectContaining({
          dedupeKey: 'NON_STEEL_PURCHASE_FAILED:shared-pool',
          params: expect.objectContaining({ sharedPoolOnly: true }) as unknown,
        }),
      );
    });

    it('lỗi không làm hỏng việc đóng: báo Admin, vẫn tính lệnh sau', async () => {
      consumableSvc.computeAndUpsertProposals.mockImplementation((id: string) =>
        id === '7' ? Promise.reject(new Error('db')) : Promise.resolve([]),
      );
      await expect(service.recomputeAfterShortClose(closed(7n))).resolves.toBeUndefined();
      expect(notificationsService.emit).toHaveBeenCalledTimes(1);
      notificationsService.emit.mockClear();
      await expect(service.recomputeAfterShortClose(closed(7n, 8n))).resolves.toBeUndefined();
      expect(calledPis()).toEqual(['7', '7', '8', '7']);
      expect(notificationsService.emit).toHaveBeenCalledTimes(1);
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'NON_STEEL_PURCHASE_FAILED',
        expect.objectContaining({ dedupeKey: 'NON_STEEL_PURCHASE_FAILED:7' }),
      );
    });

    it('đơn gộp, 1 lệnh lỗi thoáng qua ở lượt 1 (kể cả lệnh cuối): lượt 2 chạy lại đúng lệnh đó, thành công thì không báo Admin', async () => {
      consumableSvc.computeAndUpsertProposals
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(new Error('db'));
      await service.recomputeAfterShortClose(closed(7n, 9n));
      expect(calledPis()).toEqual(['7', '9', '9']);
      expect(notificationsService.emit).not.toHaveBeenCalled();
    });

    it('đơn gộp, lệnh sau lỗi rồi chạy lại mới nhả hàng: lệnh trước xét SAU lượt chạy lại đó', async () => {
      stillBuying(7n);
      consumableSvc.computeAndUpsertProposals
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(new Error('db'));
      await service.recomputeAfterShortClose(closed(7n, 9n));
      expect(calledPis()).toEqual(['7', '9', '9', '7']);
    });

    it('không tìm được lệnh nào cần lượt 2 (lỗi đọc): tính lại hết, không bỏ qua', async () => {
      buying.mockRejectedValue(new Error('db'));
      await service.recomputeAfterShortClose(closed(7n, 9n));
      expect(calledPis()).toEqual(['7', '9', '7', '9']);
    });

    it('lỗi ngay ở bước xem lệnh còn chạy không: vẫn báo Admin', async () => {
      count.mockRejectedValue(new Error('db'));
      await service.recomputeAfterShortClose(closed(7n));
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'NON_STEEL_PURCHASE_FAILED',
        expect.objectContaining({ dedupeKey: 'NON_STEEL_PURCHASE_FAILED:7' }),
      );
    });
  });

  describe('lệnh còn dấu "cần nhập lại" mà xưởng đã về ERP tự tính', () => {
    let onComplete: () => Promise<void>;
    const approveReplan = jest.fn();
    const notifyFailed = jest.fn();
    /** `plans`: trạng thái các phương án neo cả lệnh; `preSolved`: bản tính trước còn nháp. */
    const setupMarked = (
      isMerged: boolean,
      {
        plans = ['APPROVED'],
        preSolved = null,
      }: { plans?: string[]; preSolved?: { id: bigint; status: string } | null } = {},
    ) => {
      setup({ preSolved });
      prisma.productionInvoice.findUnique.mockResolvedValue({
        ...pi(),
        isMerged,
        cutReimportAt: new Date('2026-12-26T01:00:00Z'),
        items: [{ ...item(), workshopId: PHU_AN }],
      });
      prisma.systemConfig.findUnique.mockResolvedValue({
        cutPlanSourceByWorkshop: { PHU_AN: 'SOLVER' },
      });
      prisma.cuttingProposal.findMany.mockResolvedValue(plans.map((status) => ({ status })));
      approveReplan.mockReset().mockResolvedValue({ approved: true });
      notifyFailed.mockReset().mockResolvedValue(undefined);
      Object.assign(cuttingProposalsService, {
        approveCancellationReplan: approveReplan,
        notifyAutoApproveFailed: notifyFailed,
      });
      cuttingProposalsService.requestForInvoice.mockImplementation(
        (_id: bigint, opts: { onComplete: () => Promise<void> }) => {
          onComplete = opts.onComplete;
          return Promise.resolve({ id: '55' });
        },
      );
    };

    it('lệnh gộp: "Tạo lại" cho ERP tính lại, tính xong duyệt thay phương án cũ', async () => {
      setupMarked(true);
      await service.retryProductionOrder('7', '20', 'admin-1');
      expect(cuttingProposalsService.requestForInvoice).toHaveBeenCalledTimes(1);
      await onComplete();
      expect(approveReplan).toHaveBeenCalledWith(55n, 'admin-1');
      expect(notifyFailed).not.toHaveBeenCalled();
    });

    it('không thử duyệt bản nháp nào trước: bảng nhập dở hay bản tính riêng kẹt lại cũng không chặn nút này', async () => {
      setupMarked(true);
      cuttingProposalsService.approveStuckAutoDraft.mockRejectedValue(
        new ConflictException('nay chỉ còn 0 cây lẻ chưa bị giữ chỗ'),
      );
      await service.retryProductionOrder('7', '20', 'admin-1');
      expect(cuttingProposalsService.approveStuckAutoDraft).not.toHaveBeenCalled();
      expect(cuttingProposalsService.requestForInvoice).toHaveBeenCalledTimes(1);
    });

    it('lệnh một mã tạo từ bảng nhập (không gộp, neo cả lệnh): tính lại được, duyệt thay bảng cũ', async () => {
      setupMarked(false);
      await service.retryProductionOrder('7', '20', 'admin-1');
      expect(cuttingProposalsService.requestForInvoice).toHaveBeenCalledWith(
        7n,
        expect.objectContaining({ replacesApproved: true }),
      );
      await onComplete();
      expect(approveReplan).toHaveBeenCalledWith(55n, 'admin-1');
    });

    it('thống kê nhập bảng khác xong trong lúc ERP tính: không báo Admin gì cả', async () => {
      setupMarked(true);
      approveReplan.mockResolvedValue({ approved: false, superseded: true });
      await service.retryProductionOrder('7', '20', 'admin-1');
      await onComplete();
      expect(notifyFailed).not.toHaveBeenCalled();
    });

    it('bản tính lại không thay được: giữ phương án cũ, báo Admin kèm lý do', async () => {
      setupMarked(true);
      approveReplan.mockResolvedValue({ approved: false, reason: 'vượt ngưỡng hao hụt' });
      await service.retryProductionOrder('7', '20', 'admin-1');
      await onComplete();
      const [id, error, options] = notifyFailed.mock.calls[0] as [bigint, Error, object];
      expect(id).toBe(55n);
      expect(error.message).toBe('vượt ngưỡng hao hụt');
      expect(options).toEqual({ oldPlanKept: true });
    });

    it('bản tính trước còn nháp: tính lại, không duyệt bản đó', async () => {
      setupMarked(true, { plans: ['DRAFT'], preSolved: { id: 1000n, status: 'DRAFT' } });
      await service.retryProductionOrder('7', '20', 'admin-1');
      expect(cuttingProposalsService.requestForInvoice).toHaveBeenCalledTimes(1);
      expect(cuttingProposalsService.approve).not.toHaveBeenCalled();
      // Chưa có phương án nào được duyệt: bản mới qua cổng tự duyệt như thường.
      await onComplete();
      expect(approveReplan).not.toHaveBeenCalled();
    });

    it('lệnh cắt riêng tạo từ phương án tính trước: tính lại đúng neo cả lệnh', async () => {
      setupMarked(false, { plans: ['DRAFT'], preSolved: { id: 1000n, status: 'DRAFT' } });
      await service.retryProductionOrder('7', '20', 'admin-1');
      expect(cuttingProposalsService.requestForInvoice).toHaveBeenCalledTimes(1);
      expect(cuttingProposalsService.requestForOrder).not.toHaveBeenCalled();
    });

    it('lệnh cắt riêng từng SKU: tính lại từng lệnh sản xuất, neo đã có phương án được duyệt thì duyệt thay', async () => {
      setupMarked(false, { plans: [] });
      prisma.productionOrder.findMany.mockImplementation(({ where }: { where: object }) => {
        if ('productionInvoiceItemId' in where) {
          return Promise.resolve([{ productionInvoiceItemId: 20n }]);
        }
        return Promise.resolve(
          'cuttingProposals' in where
            ? [
                { id: 5n, _count: { cuttingProposals: 0 } },
                { id: 6n, _count: { cuttingProposals: 1 } },
              ]
            : [],
        );
      });
      const finish = new Map<bigint, () => Promise<void>>();
      cuttingProposalsService.requestForOrder.mockImplementation(
        (id: bigint, opts: { onComplete: () => Promise<void> }) => {
          finish.set(id, opts.onComplete);
          return Promise.resolve({ id: `5${id}` });
        },
      );
      await service.retryProductionOrder('7', '20', 'admin-1');
      expect([...finish.keys()]).toEqual([5n, 6n]);
      expect(cuttingProposalsService.requestForInvoice).not.toHaveBeenCalled();

      await finish.get(5n)!();
      expect(approveReplan).not.toHaveBeenCalled();
      await finish.get(6n)!();
      expect(approveReplan.mock.calls).toEqual([[56n, 'admin-1']]);
    });

    it('lệnh cắt riêng: bỏ qua SKU đã có phương án được duyệt sau lúc đánh dấu', async () => {
      setupMarked(false, { plans: [] });
      prisma.productionOrder.findMany.mockImplementation(({ where }: { where: object }) =>
        Promise.resolve(
          'productionInvoiceItemId' in where ? [{ productionInvoiceItemId: 20n }] : [],
        ),
      );
      await service.retryProductionOrder('7', '20', 'admin-1');
      const wheres = prisma.productionOrder.findMany.mock.calls.map(
        ([arg]: [{ where: Record<string, unknown> }]) => arg.where.cuttingProposals,
      );
      expect(wheres).toContainEqual({
        none: { status: 'APPROVED', requestedAt: { gte: new Date('2026-12-26T01:00:00Z') } },
      });
    });

    it('lượt tính lại đang chạy: bấm lần nữa thì báo, không chạy thêm lượt', async () => {
      setupMarked(true);
      cuttingProposalsService.assertNotRecalculating.mockRejectedValue(
        new ConflictException('PI-7: phương án cắt đang được tính lại'),
      );
      await expect(service.retryProductionOrder('7', '20', 'admin-1')).rejects.toThrow(
        'đang được tính lại',
      );
      expect(cuttingProposalsService.requestForInvoice).not.toHaveBeenCalled();
    });

    it('đã xuất sắt: không tính lại, giữ phương án cũ và bỏ dấu', async () => {
      setupMarked(true);
      prisma.steelIssue.count.mockResolvedValue(1);
      await service.retryProductionOrder('7', '20', 'admin-1');
      expect(cuttingProposalsService.requestForInvoice).not.toHaveBeenCalled();
      expect(cutReimport.closeFinished).toHaveBeenCalledWith(7n);
    });

    it.each([
      ['trước lúc duyệt thay', 1, 0],
      ['đúng lúc duyệt thay', 0, 1],
    ])(
      'thủ kho xuất sắt trong lúc ERP tính (%s): giữ phương án cũ, bỏ dấu, Admin không còn việc gì nên không báo',
      async (_label, issuedBefore, approveCalls) => {
        setupMarked(true);
        await service.retryProductionOrder('7', '20', 'admin-1');
        approveReplan.mockRejectedValue(
          new ConflictException('lệnh đã xuất sắt trong lúc đang tính'),
        );
        prisma.steelIssue.count.mockResolvedValueOnce(issuedBefore).mockResolvedValue(1);
        await onComplete();
        expect(approveReplan).toHaveBeenCalledTimes(approveCalls);
        expect(cutReimport.closeFinished).toHaveBeenCalledWith(7n);
        expect(notifyFailed).not.toHaveBeenCalled();
      },
    );

    it('có phiếu xuất kho chờ ký: báo mã phiếu, không cho ERP tính', async () => {
      setupMarked(true);
      prisma.issueSlip.findMany.mockResolvedValue([{ code: 'XK-261229-001' }]);
      await expect(service.retryProductionOrder('7', '20', 'admin-1')).rejects.toThrow(
        'XK-261229-001',
      );
      expect(cuttingProposalsService.requestForInvoice).not.toHaveBeenCalled();
      expect(cutReimport.closeFinished).not.toHaveBeenCalled();
    });

    it('phiếu xuất kho vừa lập trong lúc ERP tính: giữ phương án cũ, dấu còn, báo Admin mã phiếu', async () => {
      setupMarked(true);
      await service.retryProductionOrder('7', '20', 'admin-1');
      prisma.issueSlip.findMany.mockResolvedValue([{ code: 'XK-261229-001' }]);
      await onComplete();
      expect(approveReplan).not.toHaveBeenCalled();
      expect(cutReimport.closeFinished).not.toHaveBeenCalled();
      const [, error] = notifyFailed.mock.calls[0] as [bigint, Error];
      expect(error.message).toContain('XK-261229-001');
    });

    it('chưa xuất sắt mà không thay được: dấu còn', async () => {
      setupMarked(true);
      approveReplan.mockResolvedValue({ approved: false, reason: 'vượt ngưỡng hao hụt' });
      await service.retryProductionOrder('7', '20', 'admin-1');
      await onComplete();
      expect(cutReimport.closeFinished).not.toHaveBeenCalled();
    });

    it('xưởng vẫn nhập từ tool: không gọi bộ giải', async () => {
      setupMarked(true);
      prisma.systemConfig.findUnique.mockResolvedValue({
        cutPlanSourceByWorkshop: { PHU_AN: 'IMPORT' },
      });
      await service.retryProductionOrder('7', '20', 'admin-1');
      expect(cuttingProposalsService.requestForInvoice).not.toHaveBeenCalled();
    });
  });

  describe('Phú An nhập bảng cắt từ tool, Phước An ERP tự tính', () => {
    const NO_PLAN = 'Lệnh chưa có bảng cắt dùng được';
    const setupWorkshop = (
      workshopId: bigint,
      preSolved: { id: bigint; status: string } | null = null,
    ) => {
      setup({ preSolved });
      prisma.productionInvoice.findUnique.mockResolvedValue({
        ...pi(),
        isMerged: true,
        items: [{ ...item(), workshopId }],
      });
    };

    beforeEach(() => {
      prisma.systemConfig.findUnique.mockResolvedValue({
        cutPlanSourceByWorkshop: { PHU_AN: 'IMPORT' },
      });
      cuttingProposalsService.hasCuttingPlan.mockResolvedValue(false);
      cuttingProposalsService.lacksImportedPlan.mockResolvedValue(true);
    });

    it('lệnh Phước An mất phương án: ERP tính lại, không đánh dấu', async () => {
      setupWorkshop(PHUOC_AN);
      await service.retryProductionOrder('7', '20', 'admin-1');
      expect(cuttingProposalsService.requestForInvoice).toHaveBeenCalledTimes(1);
      expect(cutReimport.mark).not.toHaveBeenCalled();
    });

    it('lệnh Phú An mất phương án: không gọi bộ giải, đánh dấu cần nhập lại, mua ngoài sắt vẫn chạy', async () => {
      setupWorkshop(PHU_AN);
      await service.retryProductionOrder('7', '20', 'admin-1');
      expect(cuttingProposalsService.requestForInvoice).not.toHaveBeenCalled();
      expect(cuttingProposalsService.requestForOrder).not.toHaveBeenCalled();
      expect(cutReimport.mark.mock.calls).toEqual([[7n, NO_PLAN]]);
      expectAllStepsCalled();
    });

    it('ERP tính lỗi / vượt hao trước khi gạt sang nhập từ tool: còn phương án hỏng vẫn đánh dấu', async () => {
      setupWorkshop(PHU_AN);
      cuttingProposalsService.hasCuttingPlan.mockResolvedValue(true);
      await service.retryProductionOrder('7', '20', 'admin-1');
      expect(cutReimport.mark.mock.calls).toEqual([[7n, NO_PLAN]]);
      expectAllStepsCalled();
    });

    it('đang có bảng dùng được: không đánh dấu', async () => {
      setupWorkshop(PHU_AN);
      cuttingProposalsService.lacksImportedPlan.mockResolvedValue(false);
      await service.retryProductionOrder('7', '20', 'admin-1');
      expect(cutReimport.mark).not.toHaveBeenCalled();
    });

    it('phương án ERP còn nháp không duyệt được nữa: vẫn báo lỗi, lệnh vào "Cần nhập lại"', async () => {
      setupWorkshop(PHU_AN);
      cuttingProposalsService.approveStuckAutoDraft.mockRejectedValue(
        new ConflictException('PI-7: có SKU bị huỷ sau khi tính phương án cắt'),
      );
      await expect(service.retryProductionOrder('7', '20', 'admin-1')).rejects.toThrow(
        'có SKU bị huỷ sau khi tính phương án cắt',
      );
      expect(cutReimport.mark.mock.calls).toEqual([[7n, NO_PLAN]]);
    });

    it('xưởng ERP tự tính, duyệt lại lỗi: không đánh dấu', async () => {
      setupWorkshop(PHUOC_AN);
      cuttingProposalsService.approveStuckAutoDraft.mockRejectedValue(new ConflictException('x'));
      await expect(service.retryProductionOrder('7', '20', 'admin-1')).rejects.toThrow('x');
      expect(cutReimport.mark).not.toHaveBeenCalled();
    });

    it('ERP đang tính dở: báo đợi, không đánh dấu', async () => {
      setupWorkshop(PHU_AN);
      cuttingProposalsService.lacksImportedPlan.mockRejectedValue(
        new ConflictException('PI-7: phương án cắt đang được tính lại'),
      );
      await expect(service.retryProductionOrder('7', '20', 'admin-1')).rejects.toThrow(
        'đang được tính lại',
      );
      expect(cutReimport.mark).not.toHaveBeenCalled();
    });

    it.each([
      ['Phước An', PHUOC_AN, 1, 0],
      ['Phú An', PHU_AN, 0, 1],
    ])(
      'SKU cắt riêng ở %s chưa có lệnh sản xuất: tạo lệnh xong thì lấy bảng cắt theo đúng xưởng',
      async (_name, workshopId, solved, marked) => {
        setupWorkshop(workshopId);
        prisma.productionInvoice.findUnique.mockResolvedValue({
          ...pi(),
          isMerged: false,
          items: [{ ...item(), workshopId }],
        });
        prisma.productionOrder.findUnique.mockResolvedValue(null);
        await service.retryProductionOrder('7', '20', 'admin-1');
        expect(productionOrdersService.createFromApproval).toHaveBeenCalledTimes(1);
        expect(cuttingProposalsService.requestForOrder).toHaveBeenCalledTimes(solved);
        expect(cutReimport.mark).toHaveBeenCalledTimes(marked);
      },
    );

    it('đánh dấu lỗi: mua ngoài sắt vẫn chạy, người bấm được báo 409', async () => {
      setupWorkshop(PHU_AN);
      cutReimport.mark.mockRejectedValue(new Error('x'));
      await expect(service.retryProductionOrder('7', '20', 'admin-1')).rejects.toThrow(
        'bấm "Tạo lại" lần nữa',
      );
      expectAllStepsCalled();
    });

    it('bảng nhập lại còn nháp vừa duyệt được: xong, không đánh dấu nữa', async () => {
      setupWorkshop(PHU_AN);
      cuttingProposalsService.approveStuckAutoDraft.mockResolvedValue(true);
      cuttingProposalsService.lacksImportedPlan.mockResolvedValue(false);
      await service.retryProductionOrder('7', '20', 'admin-1');
      expect(cutReimport.mark).not.toHaveBeenCalled();
      expect(cuttingProposalsService.requestForInvoice).not.toHaveBeenCalled();
      expectAllStepsCalled();
    });

    describe('phương án tính trước còn nháp không duyệt được nữa', () => {
      const PRE_SOLVED = {
        id: 1000n,
        status: 'DRAFT',
        requestedAt: new Date('2026-12-26T01:00:00Z'),
      };
      const messageOf = async () => {
        const error = await service
          .retryProductionOrder('7', '20', 'admin-1')
          .catch((e: unknown) => e as Error);
        return (error as Error).message;
      };
      const shortStock = () =>
        cuttingProposalsService.preSolvedStockShortReasonFor.mockResolvedValue('cây lẻ còn 2');

      it('lệnh Phú An: câu chỉ sang nhập lại, không bảo Tính lại, đánh dấu', async () => {
        setupWorkshop(PHU_AN, PRE_SOLVED);
        shortStock();
        const message = await messageOf();
        expect(message).toContain('Nhập bảng cắt');
        expect(message).not.toContain('Tính lại');
        expect(cutReimport.mark).toHaveBeenCalledWith(7n, 'Bảng cắt cũ không dùng được nữa');
      });

      it('lần trước không duyệt được nên có dấu, nay tồn đủ lại: duyệt xong thì bỏ đúng dấu đó', async () => {
        setupWorkshop(PHU_AN, PRE_SOLVED);
        const markedAt = new Date('2026-12-27T01:00:00Z');
        prisma.productionInvoice.findUnique.mockResolvedValue({
          ...pi(),
          isMerged: true,
          cutReimportAt: markedAt,
          items: [{ ...item(), workshopId: PHU_AN }],
        });
        await service.retryProductionOrder('7', '20', 'admin-1');
        expect(cuttingProposalsService.approve).toHaveBeenCalledWith('1000', 'admin-1');
        expect(cutReimport.settle.mock.calls).toEqual([[7n, markedAt]]);
      });

      it('vẫn không duyệt được: dấu còn', async () => {
        setupWorkshop(PHU_AN, PRE_SOLVED);
        shortStock();
        await messageOf();
        expect(cutReimport.settle).not.toHaveBeenCalled();
      });

      it('lệnh Phước An: bảo Tính lại, không đánh dấu', async () => {
        setupWorkshop(PHUOC_AN, PRE_SOLVED);
        shortStock();
        const message = await messageOf();
        expect(message).toContain('Tính lại');
        expect(message).not.toContain('Nhập bảng cắt');
        expect(cutReimport.mark).not.toHaveBeenCalled();
      });

      it.each([
        ['Phú An', PHU_AN, 'thống kê Phôi nhập lại bảng cắt ở mục "Nhập bảng cắt"'],
        ['Phước An', PHUOC_AN, 'vào Cắt sắt bấm Tính lại'],
      ])('có SKU huỷ sau lúc tính, lệnh %s: chỉ đúng việc', async (_name, workshopId, hint) => {
        setupWorkshop(workshopId, PRE_SOLVED);
        prisma.productionInvoice.findUnique.mockResolvedValue({
          ...pi(),
          isMerged: true,
          items: [
            { ...item(), workshopId },
            { ...item(), id: 21n, workshopId, cancelledAt: new Date('2026-12-26T02:00:00Z') },
          ],
        });
        expect(await messageOf()).toContain(`có SKU bị huỷ sau khi tính phương án cắt - ${hint}`);
      });
    });
  });
});
