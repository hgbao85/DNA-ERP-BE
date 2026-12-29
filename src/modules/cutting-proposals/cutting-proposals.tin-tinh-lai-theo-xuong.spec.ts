import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { CuttingProposalStatus } from '../../generated/prisma/client';
import { AppConfig } from '../../config/configuration';
import { SolverClientService } from './solver-client.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  CuttingSolveNotificationParams,
  NOTIFICATION_TYPES,
} from '../notifications/notification-types';
import { RealtimeService } from '../../realtime/realtime.service';
import { CuttingProposalsService } from './cutting-proposals.service';

/**
 * Lỗi 23/12/2026: KHSX / Admin bấm "Tính lại theo xưởng" thì lượt mới mang requestedById = người bấm,
 * nên tin hỏng / Trả lại / tự huỷ về KHSX / Admin thay vì QLSX đã tính. Contract: lượt tính lại giữ
 * requestedById = người bấm, ghi thêm solverOptions.solverOwnerId = người tính gốc (owner); tin lỗi
 * đi tới owner (FAILED kèm alsoNotifyIds = người bấm), DONE vẫn về người bấm.
 */
describe('CuttingProposalsService - tin của lượt "Tính lại theo xưởng" về đúng QLSX đã tính', () => {
  const QLSX = 'qlsx-a';
  const KHSX = 'khsx-b';
  const ADMIN = 'admin-c';

  type Prisma_ = {
    cuttingProposal: {
      findUnique: jest.Mock;
      findUniqueOrThrow: jest.Mock;
      findMany: jest.Mock;
      create: jest.Mock;
      updateMany: jest.Mock;
    };
    cuttingProposalItem: { deleteMany: jest.Mock };
    productionInvoiceItem: { findMany: jest.Mock };
    bomRevision: { findMany: jest.Mock };
    mfgProduct: { findMany: jest.Mock };
    workshop: { findUnique: jest.Mock };
    systemConfig: { findUniqueOrThrow: jest.Mock; findUnique: jest.Mock };
    $transaction: jest.Mock;
    $executeRaw: jest.Mock;
  };
  let prisma: Prisma_;
  let notifications: { emit: jest.Mock; resolve: jest.Mock };
  let service: CuttingProposalsService;

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    prisma = {
      cuttingProposal: {
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      cuttingProposalItem: { deleteMany: jest.fn() },
      productionInvoiceItem: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 20n, quantity: 10, productionInvoiceId: null }]),
      },
      bomRevision: { findMany: jest.fn().mockResolvedValue([{ id: 5n, mfgProductId: 2n }]) },
      mfgProduct: { findMany: jest.fn().mockResolvedValue([{ factoryCode: 'SKU-1' }]) },
      workshop: { findUnique: jest.fn() },
      systemConfig: { findUniqueOrThrow: jest.fn(), findUnique: jest.fn() },
      $executeRaw: jest.fn().mockResolvedValue(0),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
    };
    notifications = { emit: jest.fn(), resolve: jest.fn().mockResolvedValue(undefined) };
    const solverClient = { propose: jest.fn(), isBusyWithMainSolve: jest.fn() };
    const configService = { get: jest.fn().mockReturnValue(300) };
    const realtimeStub = { publishEntityChanged: jest.fn(), publishNotificationCreated: jest.fn() };
    service = new CuttingProposalsService(
      prisma as unknown as PrismaServiceType,
      solverClient as unknown as SolverClientService,
      configService as unknown as ConfigService<AppConfig, true>,
      { reserve: jest.fn() } as unknown as StockReservationsService,
      notifications as unknown as NotificationsService,
      realtimeStub as unknown as RealtimeService,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** Bản ghi phương án (đủ cho notifySolveFinished). `usable` = dùng được (DRAFT sạch) hay lỗi (FAILED). */
  const proposalRow = (usable: boolean, solverOptions: Record<string, unknown> | null) => ({
    id: 70n,
    status: usable ? CuttingProposalStatus.DRAFT : CuttingProposalStatus.FAILED,
    errorMessage: usable ? null : 'solver sập',
    hasInfeasibleLine: false,
    hasOverThreshold: false,
    totalBarsAll: 12,
    wastePercentage: null,
    solverOptions,
    items: [{ productionInvoiceItemId: 20n, mfgProductId: 2n, bomRevisionId: 5n, quantity: 10 }],
  });

  /** Tham số của lần emit đầu tiên theo loại tin (cùng options ngoài params). */
  const emitted = (type: string) => {
    const call = (notifications.emit.mock.calls as [string, Record<string, unknown>][]).find(
      (c) => c[0] === type,
    );
    if (!call) throw new Error(`Chưa emit ${type}`);
    return { options: call[1], params: call[1].params as Record<string, unknown> };
  };

  type NotifyParts = {
    notifySolveFinished: (id: bigint, requestedById: string, label: string) => Promise<void>;
    failInterruptedSolves: () => Promise<void>;
  };

  describe('Tạo lượt tính lại (reworkForWorkshop)', () => {
    const oldProposal = (requestedById: string | null) => ({
      status: CuttingProposalStatus.DRAFT,
      productionOrderId: null,
      productionInvoiceId: null,
      requestedById,
      solverOptions: { solverMachine: 'tu_dong' },
      items: [{ productionInvoiceItemId: 20n, quantity: 10 }],
    });
    const dataOfCreate = () =>
      (
        prisma.cuttingProposal.create.mock.calls as [
          { data: { requestedById: string; solverOptions?: Record<string, unknown> } },
        ][]
      )[0][0].data;

    beforeEach(() => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        {
          id: 20n,
          mfgProductId: 2n,
          quantity: 10,
          productionInvoiceId: null,
          prodApprovalStatus: null,
          materialDeadline: null,
          cancelledAt: null,
          stages: [],
          mfgProduct: { factoryCode: 'SKU-1' },
        },
      ]);
      prisma.workshop.findUnique.mockResolvedValue({ id: 2n, isActive: true, code: 'PHU_AN' });
      prisma.systemConfig.findUniqueOrThrow.mockResolvedValue({
        solverMergeWindowDays: 5,
        solverMergeMaxSkus: 5,
        solverMachine: 'laser',
        solverMachineByWorkshop: {},
        solverBundleFactorsBySpec: {},
      });
      prisma.cuttingProposal.create.mockResolvedValue({
        ...proposalRow(false, null),
        id: 90n,
        status: CuttingProposalStatus.CALCULATING,
        completedAt: null,
        requestedAt: new Date(),
        approvedAt: null,
        wastePercentage: null,
        totalWasteMm: null,
        totalSolveSeconds: null,
        items: [
          {
            productionInvoiceItemId: 20n,
            mfgProductId: 2n,
            bomRevisionId: 5n,
            quantity: 10,
            productionInvoiceItem: {
              mfgProduct: { factoryCode: 'SKU-1', name: 'Ghế test' },
              salesOrder: { orderCode: 'PO-31' },
            },
          },
        ],
      });
      // Tiến trình nền không được chạy tiếp trong test - treo ở bước dựng đầu vào.
      prisma.cuttingProposal.findUniqueOrThrow.mockReturnValue(new Promise(() => {}));
    });

    it('Ca 1: KHSX tính lại phương án của QLSX -> lượt mới ghi người bấm là requestedById và giữ QLSX ở solverOptions.solverOwnerId', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue(oldProposal(QLSX));

      await service.reworkForWorkshop('80', '2', KHSX);

      expect(prisma.cuttingProposal.create).toHaveBeenCalledTimes(1);
      const data = dataOfCreate();
      expect(data.requestedById).toBe(KHSX);
      expect(data.solverOptions).toEqual(expect.objectContaining({ solverOwnerId: QLSX }));
    });

    it('Ca 1b (hồi quy): phương án cũ không có người tính (requestedById null) -> solverOptions không có khoá solverOwnerId', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue(oldProposal(null));

      await service.reworkForWorkshop('80', '2', KHSX);

      const data = dataOfCreate();
      expect(data.requestedById).toBe(KHSX);
      expect(data.solverOptions).not.toHaveProperty('solverOwnerId');
    });
  });

  describe('Tin khi tính xong (notifySolveFinished)', () => {
    const reworkOpts = { workshopId: '2', solverOwnerId: QLSX };

    it('Ca 2: lượt tính lại chưa dùng được -> CUTTING_SOLVE_FAILED về QLSX đã tính, báo kèm KHSX người bấm', async () => {
      prisma.cuttingProposal.findUniqueOrThrow.mockResolvedValue(proposalRow(false, reworkOpts));

      await (service as unknown as NotifyParts).notifySolveFinished(70n, KHSX, 'SKU-1');

      const { options, params } = emitted('CUTTING_SOLVE_FAILED');
      expect(options.dedupeKey).toBe('CUTTING_SOLVE_FAILED:70');
      expect(params).toEqual(
        expect.objectContaining({
          requestedById: QLSX,
          alsoNotifyIds: [KHSX],
          proposalId: '70',
        }),
      );
    });

    it('Ca 3 (hồi quy): lượt tính lại dùng được -> CUTTING_SOLVE_DONE vẫn về người bấm, không có alsoNotifyIds', async () => {
      prisma.cuttingProposal.findUniqueOrThrow.mockResolvedValue(proposalRow(true, reworkOpts));

      await (service as unknown as NotifyParts).notifySolveFinished(70n, KHSX, 'SKU-1');

      const { params } = emitted('CUTTING_SOLVE_DONE');
      expect(params).toEqual(expect.objectContaining({ requestedById: KHSX }));
      expect(params).not.toHaveProperty('alsoNotifyIds');
      expect(notifications.emit).toHaveBeenCalledWith('CUTTING_DRAFT_READY', expect.anything());
    });

    it('Ca 7a (hồi quy): lượt QLSX tự tính (không solverOwnerId) chưa dùng được -> FAILED về người bấm Tính, không alsoNotifyIds', async () => {
      prisma.cuttingProposal.findUniqueOrThrow.mockResolvedValue(
        proposalRow(false, { workshopId: '2' }),
      );

      await (service as unknown as NotifyParts).notifySolveFinished(70n, QLSX, 'SKU-1');

      const { params } = emitted('CUTTING_SOLVE_FAILED');
      expect(params).toEqual(expect.objectContaining({ requestedById: QLSX }));
      expect(params).not.toHaveProperty('alsoNotifyIds');
    });

    it('Ca 7c (biên): owner trùng chính người bấm tính lại -> FAILED không có alsoNotifyIds', async () => {
      prisma.cuttingProposal.findUniqueOrThrow.mockResolvedValue(
        proposalRow(false, { workshopId: '2', solverOwnerId: KHSX }),
      );

      await (service as unknown as NotifyParts).notifySolveFinished(70n, KHSX, 'SKU-1');

      const { params } = emitted('CUTTING_SOLVE_FAILED');
      expect(params).toEqual(expect.objectContaining({ requestedById: KHSX }));
      expect(params).not.toHaveProperty('alsoNotifyIds');
    });
  });

  describe('Khởi động lại giữa lượt (failInterruptedSolves)', () => {
    it('Ca 6: lượt tính lại đang CALCULATING mà máy chủ khởi động lại -> FAILED về QLSX đã tính kèm KHSX', async () => {
      const opts = { workshopId: '2', solverOwnerId: QLSX };
      prisma.cuttingProposal.findMany.mockResolvedValueOnce([
        {
          id: 70n,
          requestedById: KHSX,
          solverOptions: opts,
          productionOrderId: null,
          productionInvoiceId: null,
          _count: { items: 1 },
        },
      ]);
      prisma.cuttingProposal.findUniqueOrThrow.mockResolvedValue(proposalRow(false, opts));

      await (service as unknown as NotifyParts).failInterruptedSolves();

      expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: CuttingProposalStatus.FAILED }) as object,
        }),
      );
      const { params } = emitted('CUTTING_SOLVE_FAILED');
      expect(params).toEqual(
        expect.objectContaining({ requestedById: QLSX, alsoNotifyIds: [KHSX] }),
      );
    });
  });

  describe('Trả lại (returnBatchSolve) và tự huỷ khi Sales đổi đơn', () => {
    const draft = (
      requestedById: string,
      solverOptions: Record<string, unknown> | null,
      cancelledItem = false,
    ) => ({
      id: 80n,
      status: CuttingProposalStatus.DRAFT,
      requestedById,
      solverOptions,
      items: [
        {
          productionInvoiceItemId: 20n,
          quantity: 10,
          productionInvoiceItem: {
            quantity: 10,
            cancelledAt: cancelledItem ? new Date() : null,
            mfgProduct: { factoryCode: 'SKU-1' },
          },
        },
      ],
    });
    const openForReturn = () =>
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        status: CuttingProposalStatus.DRAFT,
        productionOrderId: null,
        productionInvoiceId: null,
        items: [{ productionInvoiceItemId: 20n }],
      });

    it('Ca 4: Admin Trả lại lượt tính lại -> CUTTING_DRAFT_RETURNED về QLSX đã tính, actorId = Admin', async () => {
      openForReturn();
      prisma.cuttingProposal.findMany.mockResolvedValue([
        draft(KHSX, { workshopId: '2', solverOwnerId: QLSX }),
      ]);

      await service.returnBatchSolve('80', 'Hao cao quá', ADMIN);

      const { options, params } = emitted('CUTTING_DRAFT_RETURNED');
      expect(options.actorId).toBe(ADMIN);
      expect(params).toEqual(
        expect.objectContaining({ requestedById: QLSX, reason: 'Hao cao quá', proposalId: '80' }),
      );
    });

    it('Ca 7b (hồi quy): Trả lại lượt QLSX tự tính -> RETURNED về người bấm Tính', async () => {
      openForReturn();
      prisma.cuttingProposal.findMany.mockResolvedValue([draft(QLSX, { workshopId: '2' })]);

      await service.returnBatchSolve('80', 'Hao cao quá', KHSX);

      const { params } = emitted('CUTTING_DRAFT_RETURNED');
      expect(params).toEqual(expect.objectContaining({ requestedById: QLSX }));
    });

    it('Ca 5: Kinh doanh huỷ dòng làm lượt tính lại tự huỷ -> CUTTING_DRAFT_CANCELLED về QLSX đã tính', async () => {
      prisma.cuttingProposal.findMany.mockResolvedValue([
        draft(KHSX, { workshopId: '2', solverOwnerId: QLSX }, true),
      ]);

      const cancelled = await service.cancelStaleDraftsForSalesInTx(prisma as never, [20n]);
      expect(cancelled).toHaveLength(1);
      await service.afterDraftsCancelled(cancelled, 'Sales huỷ dòng SKU-1', 'u-sales');

      const { params } = emitted('CUTTING_DRAFT_CANCELLED');
      expect(params).toEqual(expect.objectContaining({ requestedById: QLSX, proposalId: '80' }));
    });
  });

  describe('Người nhận của CUTTING_SOLVE_FAILED', () => {
    const recipients = (p: CuttingSolveNotificationParams) =>
      NOTIFICATION_TYPES.CUTTING_SOLVE_FAILED.recipients(p);
    const base: CuttingSolveNotificationParams = {
      label: 'SKU-1',
      proposalId: '70',
      requestedById: 'u1',
    };

    it('Ca 8a: có alsoNotifyIds -> báo cả owner lẫn người bấm tính lại', () => {
      const p = { ...base, alsoNotifyIds: ['u2'] } as CuttingSolveNotificationParams & {
        alsoNotifyIds: string[];
      };
      expect(recipients(p)).toEqual({ userIds: ['u1', 'u2'] });
    });

    it('Ca 8b (hồi quy): không có alsoNotifyIds -> chỉ báo requestedById', () => {
      expect(recipients(base)).toEqual({ userIds: ['u1'] });
    });
  });
});
