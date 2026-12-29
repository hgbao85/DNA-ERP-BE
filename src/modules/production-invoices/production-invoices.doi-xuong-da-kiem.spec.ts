import { ConflictException } from '@nestjs/common';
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
import {
  WorkshopScope,
  WorkshopScopeService,
} from '../../common/workshop-scope/workshop-scope.service';

/**
 * Việc "Đổi xưởng rồi Đã kiểm" (22/12/2026, hướng a): bấm "Đã kiểm" phải kiểm phương án cắt NHÁP đang chờ
 * có còn đủ tồn ở kho Phôi xưởng MỚI không, thiếu thì 409 ngay (không để tới lúc Giám đốc duyệt mới lỗi).
 * Chỉ test luật nghiệp vụ của confirmCuttingRecheck; việc tính tồn nằm ở cutting-proposals.ten-kho-cay-le.spec.ts.
 */
const UNSCOPED: WorkshopScope = { workshopId: null, workshopName: null, visibleWorkshopIds: null };

const REASON =
  'SAT-004 cây lẻ 5850 mm: nháp dùng 5 cây, Kho Phôi Phước An nay còn 0 cây chưa bị giữ';

describe('ProductionInvoicesService.confirmCuttingRecheck - đổi xưởng rồi Đã kiểm', () => {
  let service: ProductionInvoicesService;
  let prisma: {
    productionInvoice: { findUnique: jest.Mock; updateMany: jest.Mock };
    productionInvoiceItem: { findMany: jest.Mock };
    cuttingProposal: { findUnique: jest.Mock; findMany: jest.Mock };
    systemConfig: { findUnique: jest.Mock };
    workshop: { findUnique: jest.Mock };
    auditLog: { create: jest.Mock };
    $transaction: jest.Mock;
    $queryRaw: jest.Mock;
    $executeRaw: jest.Mock;
  };
  let cuttingProposalsService: {
    findPreSolvedForInvoice: jest.Mock;
    preSolvedStockShortReasonFor: jest.Mock;
  };
  let notificationsService: { emit: jest.Mock; resolve: jest.Mock };

  const mfgProduct = { id: 2n, factoryCode: 'SKU-01', name: 'Ghe A' };
  const workshopPhuAn = { id: 1n, code: 'PHU_AN', name: 'Xưởng Phú An', isActive: true };
  const workshopPhuocAn = { id: 2n, code: 'PHUOC_AN', name: 'Xưởng Phước An', isActive: true };

  const piItem = (overrides: Record<string, unknown> = {}) => ({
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
    prodApprovalStatus: 'WAITING_BOSS',
    lsxCode: 'MY-313',
    workshopId: 2n,
    workshop: workshopPhuocAn,
    stages: [],
    ...overrides,
  });
  const pi = (overrides: Record<string, unknown> = {}) => ({
    id: 7n,
    code: 'PI-7',
    salesOrderId: 1n,
    salesOrder: { orderCode: 'PO-1' },
    status: 'PLANNING',
    deadline: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    cuttingRecheckRequired: true,
    items: [piItem()],
    ...overrides,
  });

  const draftProposal = { id: 70n, status: 'DRAFT' };

  /** Dựng lệnh đang bật cờ + phương án nháp tính ở Xưởng Phú An (id 1). */
  const arrange = (opts: {
    pi?: Record<string, unknown>;
    proposal?: { id: bigint; status: string } | null;
    solverOptions?: Record<string, unknown> | null;
    reason?: string | null;
  }) => {
    prisma.productionInvoice.findUnique.mockResolvedValue(pi(opts.pi ?? {}));
    cuttingProposalsService.findPreSolvedForInvoice.mockResolvedValue(
      opts.proposal === undefined ? draftProposal : opts.proposal,
    );
    prisma.cuttingProposal.findUnique.mockResolvedValue({
      solverOptions: opts.solverOptions === undefined ? { workshopId: '1' } : opts.solverOptions,
    });
    cuttingProposalsService.preSolvedStockShortReasonFor.mockResolvedValue(
      opts.reason === undefined ? null : opts.reason,
    );
  };

  beforeEach(() => {
    prisma = {
      productionInvoice: {
        findUnique: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      productionInvoiceItem: { findMany: jest.fn().mockResolvedValue([]) },
      cuttingProposal: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      // "Bảng cắt lấy từ": null = xưởng nào cũng ERP tự tính.
      systemConfig: { findUnique: jest.fn().mockResolvedValue(null) },
      workshop: {
        findUnique: jest.fn(({ where }: { where: { id: bigint } }) =>
          Promise.resolve(
            where.id === 1n ? workshopPhuAn : where.id === 2n ? workshopPhuocAn : null,
          ),
        ),
      },
      auditLog: { create: jest.fn() },
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma))),
      $queryRaw: jest.fn().mockResolvedValue([]),
      $executeRaw: jest.fn(),
    };
    cuttingProposalsService = {
      findPreSolvedForInvoice: jest.fn().mockResolvedValue(null),
      preSolvedStockShortReasonFor: jest.fn().mockResolvedValue(null),
    };
    notificationsService = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue(undefined),
    };
    const cls = { isActive: jest.fn().mockReturnValue(false), get: jest.fn(), getId: jest.fn() };
    const realtimeStub = { publishEntityChanged: jest.fn(), publishNotificationCreated: jest.fn() };
    const workshopScope = new WorkshopScopeService(prisma as unknown as PrismaServiceType);
    jest.spyOn(workshopScope, 'getScope').mockResolvedValue(UNSCOPED);
    service = new ProductionInvoicesService(
      prisma as unknown as PrismaServiceType,
      {
        fetchActiveBomRevisionIds: jest.fn().mockResolvedValue(new Map()),
      } as unknown as ProductionOrdersService,
      cuttingProposalsService as unknown as CuttingProposalsService,
      {} as unknown as PieceMaterialYieldPurchaseService,
      {} as unknown as ConsumableMaterialPurchaseService,
      {} as unknown as MaterialYieldRecipePurchaseService,
      cls as unknown as ClsService<AppClsStore>,
      {} as unknown as CloudinaryService,
      notificationsService as unknown as NotificationsService,
      realtimeStub as unknown as RealtimeService,
      {} as unknown as ItemDeadlineWriter,
      {} as unknown as DeadlineChangesService,
      {} as never,
      workshopScope,
    );
  });

  const expectNothingWritten = () => {
    expect(prisma.productionInvoice.updateMany).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
    expect(notificationsService.resolve).not.toHaveBeenCalled();
  };

  it('AC-a1: cờ bật, phương án nháp thiếu tồn ở xưởng mới -> 409 nêu xưởng cũ / mới, lý do, cách xử lý (Giám đốc từ chối); không ghi gì', async () => {
    arrange({ reason: REASON });

    let error: unknown;
    try {
      await service.confirmCuttingRecheck('7', 'user-khsx');
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(ConflictException);
    const message = (error as ConflictException).message;
    expect(message).toContain('MY-313');
    expect(message).toContain('tính theo tồn Xưởng Phú An');
    expect(message).toContain('sang Xưởng Phước An không đủ');
    expect(message).toContain(REASON);
    expect(message).toContain('đổi lệnh về lại Xưởng Phú An');
    expect(message).toContain('nhờ Giám đốc bấm Từ chối');
    expect(message).not.toContain('"Trả lệnh về"');
    expectNothingWritten();
  });

  it('AC-a2/a3: đủ tồn (reason null) -> tắt cờ như cũ + resolve thông báo; gọi kiểm tồn đúng (id phương án, id lệnh)', async () => {
    arrange({ reason: null });

    await service.confirmCuttingRecheck('7', 'user-khsx');

    expect(cuttingProposalsService.findPreSolvedForInvoice).toHaveBeenCalledWith(7n);
    expect(cuttingProposalsService.preSolvedStockShortReasonFor).toHaveBeenCalledWith(70n, 7n);
    expect(prisma.productionInvoice.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 7n, cuttingRecheckRequired: true } }),
    );
    expect(notificationsService.resolve).toHaveBeenCalledWith({
      entityType: 'PRODUCTION_INVOICE',
      entityId: '7',
      types: ['PI_CUTTING_RECHECK_REQUIRED'],
    });
  });

  it('AC-a4 (xanh trên code cũ, chủ đích giữ hành vi): phương án đã APPROVED -> không kiểm tồn, Đã kiểm thành công', async () => {
    arrange({ proposal: { id: 70n, status: 'APPROVED' }, reason: REASON });

    await service.confirmCuttingRecheck('7', 'user-khsx');

    expect(cuttingProposalsService.preSolvedStockShortReasonFor).not.toHaveBeenCalled();
    expect(prisma.productionInvoice.updateMany).toHaveBeenCalledTimes(1);
  });

  it('lệnh luồng cũ không có phương án tính trước (null) -> không kiểm tồn, Đã kiểm thành công (xanh trên code cũ, giữ hành vi)', async () => {
    arrange({ proposal: null, reason: REASON });

    await service.confirmCuttingRecheck('7', 'user-khsx');

    expect(cuttingProposalsService.preSolvedStockShortReasonFor).not.toHaveBeenCalled();
    expect(prisma.productionInvoice.updateMany).toHaveBeenCalledTimes(1);
    expect(notificationsService.resolve).toHaveBeenCalledTimes(1);
  });

  it('AC-a8: cờ đã tắt -> không kiểm tồn; updateMany count 0 -> 409 câu cũ "không có phương án cắt cần kiểm lại"', async () => {
    arrange({ pi: { cuttingRecheckRequired: false }, reason: REASON });
    prisma.productionInvoice.updateMany.mockResolvedValue({ count: 0 });

    await expect(service.confirmCuttingRecheck('7', 'user-khsx')).rejects.toThrow(
      /MY-313 không có phương án cắt cần kiểm lại/,
    );

    expect(cuttingProposalsService.preSolvedStockShortReasonFor).not.toHaveBeenCalled();
    expect(notificationsService.resolve).not.toHaveBeenCalled();
  });

  it('AC-a10: có SKU còn ở QLSX (WAITING_QLSX) -> cách xử lý là "Trả lệnh về", không bảo Giám đốc từ chối', async () => {
    arrange({
      pi: {
        items: [
          piItem({ prodApprovalStatus: 'WAITING_QLSX' }),
          piItem({ id: 21n, prodApprovalStatus: 'WAITING_QLSX' }),
        ],
      },
      reason: REASON,
    });

    let error: unknown;
    try {
      await service.confirmCuttingRecheck('7', 'user-khsx');
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(ConflictException);
    const message = (error as ConflictException).message;
    expect(message).toContain(
      'bấm "Trả lệnh về" ở Lệnh sản xuất để QLSX tính lại theo Xưởng Phước An',
    );
    expect(message).toContain('đổi lệnh về lại Xưởng Phú An');
    expect(message).not.toContain('Giám đốc bấm Từ chối');
    expectNothingWritten();
  });

  it('lệnh lẫn WAITING_QLSX + WAITING_BOSS -> không khuyên "Trả lệnh về" (bị chặn), nhờ Giám đốc Từ chối', async () => {
    arrange({
      pi: {
        items: [
          piItem({ prodApprovalStatus: 'WAITING_QLSX' }),
          piItem({ id: 21n, prodApprovalStatus: 'WAITING_BOSS' }),
        ],
      },
      reason: REASON,
    });

    let error: unknown;
    try {
      await service.confirmCuttingRecheck('7', 'user-khsx');
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(ConflictException);
    const message = (error as ConflictException).message;
    expect(message).not.toContain('Trả lệnh về');
    expect(message).toContain('nhờ Giám đốc bấm Từ chối lệnh');
    expect(message).toContain('đổi lệnh về lại Xưởng Phú An');
    expectNothingWritten();
  });

  it('phương án nháp không ghi xưởng (solverOptions không có workshopId) -> câu dùng chữ "xưởng cũ"', async () => {
    arrange({ solverOptions: {}, reason: REASON });

    await expect(service.confirmCuttingRecheck('7', 'user-khsx')).rejects.toThrow(
      /tính theo tồn xưởng cũ, sang Xưởng Phước An không đủ/,
    );
    expectNothingWritten();
  });

  it('dòng của lệnh chưa có xưởng -> câu dùng chữ "xưởng mới" (không văng lỗi khác)', async () => {
    arrange({
      pi: { items: [piItem({ workshop: null, workshopId: null })] },
      reason: REASON,
    });

    await expect(service.confirmCuttingRecheck('7', 'user-khsx')).rejects.toThrow(
      /sang xưởng mới không đủ/,
    );
    expectNothingWritten();
  });

  it('QA T1: lệnh đã đổi về đúng xưởng đã tính mà kho xưởng đó vẫn thiếu -> câu "tồn kho đã thay đổi", không bảo đổi về chính xưởng đó', async () => {
    arrange({
      pi: { items: [piItem({ workshopId: 1n, workshop: workshopPhuAn })] },
      reason: REASON,
    });

    let error: unknown;
    try {
      await service.confirmCuttingRecheck('7', 'user-khsx');
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(ConflictException);
    const message = (error as ConflictException).message;
    expect(message).toContain('Chưa lưu được "Đã kiểm"');
    expect(message).toContain('tồn kho Xưởng Phú An đã thay đổi');
    expect(message).toContain(REASON);
    expect(message).toContain('nhờ Giám đốc bấm Từ chối lệnh');
    expect(message).not.toContain('đổi lệnh về lại');
    expect(message).not.toContain('sang Xưởng Phú An');
    expectNothingWritten();
  });

  describe('Phú An nhập bảng cắt từ tool, Phước An ERP tự tính', () => {
    beforeEach(() => {
      prisma.systemConfig.findUnique.mockResolvedValue({
        cutPlanSourceByWorkshop: { PHU_AN: 'IMPORT' },
      });
    });

    it('đổi từ Phước An sang Phú An mà thiếu tồn: chỉ sang thống kê Phôi nhập lại', async () => {
      arrange({
        pi: { items: [piItem({ workshopId: 1n, workshop: workshopPhuAn })] },
        solverOptions: { workshopId: '2' },
        reason: REASON,
      });
      await expect(service.confirmCuttingRecheck('7', 'user-khsx')).rejects.toThrow(
        'rồi thống kê Phôi nhập lại bảng cắt ở mục "Nhập bảng cắt" cho Xưởng Phú An',
      );
    });

    it('đổi từ Phú An sang Phước An mà thiếu tồn: vẫn để QLSX tính lại', async () => {
      arrange({ reason: REASON });
      await expect(service.confirmCuttingRecheck('7', 'user-khsx')).rejects.toThrow(
        'để QLSX tính lại phương án theo Xưởng Phước An',
      );
    });
  });
});
