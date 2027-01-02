import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { Prisma, ProdItemStageType } from '../../generated/prisma/client';
import { instanceToPlain } from 'class-transformer';
import { ProductionInvoiceItemResponseDto } from './dto/production-invoice-item-response.dto';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { CuttingProposalsService } from '../cutting-proposals/cutting-proposals.service';
import { ProductionOrdersService } from '../production-orders/production-orders.service';
import { CloudinaryService } from '../uploads/cloudinary.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ConsumableMaterialPurchaseService } from './consumable-material-purchase.service';
import { MaterialYieldRecipePurchaseService } from './material-yield-recipe-purchase.service';
import { PieceMaterialYieldPurchaseService } from './piece-material-yield-purchase.service';
import { ProductionInvoicesService } from './production-invoices.service';
import { lockPisForIssue } from '../../common/utils/pi-workshop-lock.util';
import { RealtimeService } from '../../realtime/realtime.service';
import { ItemDeadlineWriter } from './item-deadline-writer.service';
import { DeadlineChangesService } from './deadline-changes/deadline-changes.service';
import {
  WorkshopScope,
  WorkshopScopeService,
} from '../../common/workshop-scope/workshop-scope.service';

// Rà soát 14/11 CK6: khoá dòng lệnh chung với đổi xưởng (pi-workshop-lock.util) - mock ở đây để không xen vào thứ tự $queryRaw
// của các test cũ; hành vi khoá + so xưởng có test riêng (pi-workshop-lock.util.spec.ts và các ca "CK6" dưới).
jest.mock('../../common/utils/pi-workshop-lock.util', () => ({
  ...jest.requireActual<typeof import('../../common/utils/pi-workshop-lock.util')>(
    '../../common/utils/pi-workshop-lock.util',
  ),
  lockPisForIssue: jest.fn(() => Promise.resolve(new Map())),
  workshopsOfPis: jest.fn(() => Promise.resolve(new Map())),
  assertWorkshopUnchanged: jest.fn(),
}));

const ACTOR = { id: 'khsx-1', roles: ['PRODUCTION_PLANNER'] };

// QLSX theo xưởng: không giới hạn / QLSX Phú An (id 1, xem thêm Phước An sơn nhờ) / QLSX Phước An (id 2).
const UNSCOPED: WorkshopScope = { workshopId: null, workshopName: null, visibleWorkshopIds: null };
const SCOPE_PHU_AN: WorkshopScope = {
  workshopId: 1n,
  workshopName: 'Xưởng Phú An',
  visibleWorkshopIds: [1n, 2n],
};
const SCOPE_PHUOC_AN: WorkshopScope = {
  workshopId: 2n,
  workshopName: 'Xưởng Phước An',
  visibleWorkshopIds: [2n],
};

/** 3 cột thông số cắt KHSX đề nghị, đọc lại từ payload productionInvoice.create(). */
type SolverOverrideColumns = {
  solverMaxWastePctOverride: number | null;
  solverAllowCustomLength: boolean | null;
  solverMachine: string | null;
  solverOverrideReason: string | null;
};

const ADMIN_ACTOR = { roles: ['ADMIN'], warehouseScope: null };

describe('ProductionInvoicesService', () => {
  let service: ProductionInvoicesService;
  let prisma: {
    salesOrder: { findUnique: jest.Mock };
    productionInvoice: {
      create: jest.Mock;
      update: jest.Mock;
      findUnique: jest.Mock;
      findUniqueOrThrow: jest.Mock;
      findFirst: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
      delete: jest.Mock;
      updateMany: jest.Mock;
    };
    cuttingProposal: {
      count: jest.Mock;
      findFirst: jest.Mock;
      findMany: jest.Mock;
      findUnique: jest.Mock;
    };
    productionInvoiceItem: {
      create: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
      findUnique: jest.Mock;
      findUniqueOrThrow: jest.Mock;
      findFirst: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
    };
    // Phần A – Đợt 2
    workshop: { findUnique: jest.Mock; findMany: jest.Mock };
    steelIssue: { count: jest.Mock };
    materialYieldIssue: { count: jest.Mock };
    stockReservation: { count: jest.Mock; findMany: jest.Mock };
    cuttingProposalLine: { findMany: jest.Mock };
    purchaseProposalItem: { count: jest.Mock };
    productionInvoiceItemStage: { upsert: jest.Mock; findFirst: jest.Mock };
    mfgProduct: { findUnique: jest.Mock };
    productionOrder: {
      findUnique: jest.Mock;
      findFirst: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
    };
    purchaseProposal: { findFirst: jest.Mock; findMany: jest.Mock };
    bomPiece: { findMany: jest.Mock; findUnique: jest.Mock; findFirst: jest.Mock };
    assemblyRecord: { aggregate: jest.Mock; groupBy: jest.Mock };
    piece: { findUnique: jest.Mock };
    transferCheckResult: { findMany: jest.Mock; create: jest.Mock; aggregate: jest.Mock };
    transferCheckDefect: {
      findUnique: jest.Mock;
      update: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
    };
    weavingReceipt: { groupBy: jest.Mock; aggregate: jest.Mock };
    cancelledGoodsTransfer: { groupBy: jest.Mock; aggregate: jest.Mock };
    warehouseTransferPieceItem: { groupBy: jest.Mock; aggregate: jest.Mock };
    warehouse: { findUnique: jest.Mock };
    user: { findUnique: jest.Mock; findMany: jest.Mock };
    packagingRecord: { create: jest.Mock; aggregate: jest.Mock; groupBy: jest.Mock };
    auditLog: { create: jest.Mock };
    systemConfig: { findUniqueOrThrow: jest.Mock; findUnique: jest.Mock };
    transferCheckKcsDefect: { groupBy: jest.Mock };
    bossRejection: { create: jest.Mock };
    $transaction: jest.Mock;
    $executeRaw: jest.Mock;
    $queryRaw: jest.Mock;
  };
  let productionOrdersService: {
    registerBomResyncedFollowUp: jest.Mock;
    createFromApproval: jest.Mock;
    assertActiveBomRevisionExists: jest.Mock;
    assertChoiceMatchesRevision: jest.Mock;
    fetchActiveBomRevisionIds: jest.Mock;
  };
  let cuttingProposalsService: {
    requestForOrder: jest.Mock;
    requestForInvoice: jest.Mock;
    previewBatch: jest.Mock;
    getProposalLineWaste: jest.Mock;
    assertReadyForInvoice: jest.Mock;
    attachToInvoice: jest.Mock;
    findPreSolvedForInvoice: jest.Mock;
    assertReadyForApproval: jest.Mock;
    assertPreSolvedStockStillAvailable: jest.Mock;
    assertPreSolvedOddBarsInTx: jest.Mock;
    assertPreSolvedSegmentsInTx: jest.Mock;
    releaseForInvoice: jest.Mock;
    notifyImportsReturned: jest.Mock;
    invoiceNeedsCutSteel: jest.Mock;
    approve: jest.Mock;
    approveStuckAutoDraft: jest.Mock;
    preSolvedStockShortReasonFor: jest.Mock;
    assertNotRecalculating: jest.Mock;
    markPreSolvedApproveFailed: jest.Mock;
    recalcRejectedReason: jest.Mock;
    registerInterruptedSolveFollowUp: jest.Mock;
  };
  let pieceMaterialYieldPurchaseService: { computeAndUpsertProposals: jest.Mock };
  let consumableMaterialPurchaseService: { computeAndUpsertProposals: jest.Mock };
  let materialYieldRecipePurchaseService: { computeAndUpsertProposals: jest.Mock };
  let cls: { isActive: jest.Mock; get: jest.Mock; getId: jest.Mock };
  let cloudinaryService: { deleteByUrl: jest.Mock };
  let realtimeStub: { publishEntityChanged: jest.Mock; publishNotificationCreated: jest.Mock };
  let notificationsService: { emit: jest.Mock; resolve: jest.Mock };
  let workshopMove: { afterWorkshopChanged: jest.Mock; notifyOutsourceMovesNeeded: jest.Mock };
  // Service phạm vi thật (logic canView/canManage/itemWhere), chỉ giả getScope để không đọc DB.
  let workshopScope: WorkshopScopeService;
  let getScopeMock: jest.SpyInstance<Promise<WorkshopScope>>;
  let deadlineChanges: {
    previewEntries: jest.Mock;
    saveEntries: jest.Mock;
    pendingByItem: jest.Mock;
    lockForEntries: jest.Mock;
    saveEntriesInTx: jest.Mock;
    finishSave: jest.Mock;
  };

  const mfgProduct = { id: 2n, factoryCode: 'SKU-01', name: 'Ghe A' };
  const pi = (overrides: Record<string, unknown> = {}) => ({
    id: 7n,
    code: 'PI-7',
    salesOrderId: 1n,
    salesOrder: { orderCode: 'PO-1' },
    status: 'PLANNING',
    deadline: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    items: [],
    ...overrides,
  });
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
    prodApprovalStatus: null,
    requestedAt: null,
    requestedById: null,
    warehouseCode: null,
    warehouseName: null,
    qlsxAt: null,
    qlsxById: null,
    decidedAt: null,
    decidedById: null,
    rejectReason: null,
    // Phần A – Đợt 2: mặc định đã có số LSX (KHSX bắt buộc nhập trước khi gửi QLSX) và chưa có xưởng
    lsxCode: 'MY-313',
    workshopId: null,
    workshop: null,
    stages: [],
    ...overrides,
  });
  const workshopPA = { id: 3n, code: 'PA', name: 'Phú An', isActive: true };
  const workshopMY = { id: 4n, code: 'MY', name: 'Mỹ Yến', isActive: true };
  const PHU_AN = { id: 1n, code: 'PHU_AN', name: 'Xưởng Phú An', isActive: true };
  const PHUOC_AN = { id: 2n, code: 'PHUOC_AN', name: 'Xưởng Phước An', isActive: true };
  /** Phú An nhập bảng cắt từ tool, Phước An để ERP tự tính. */
  const onlyPhuAnImports = () => {
    prisma.systemConfig.findUnique.mockResolvedValue({
      cutPlanSourceByWorkshop: { PHU_AN: 'IMPORT' },
    });
    prisma.workshop.findUnique.mockImplementation(({ where }: { where: { id: bigint } }) =>
      Promise.resolve([PHU_AN, PHUOC_AN].find((w) => w.id === where.id) ?? null),
    );
    prisma.workshop.findMany.mockResolvedValue([PHU_AN, PHUOC_AN]);
  };

  beforeEach(() => {
    prisma = {
      salesOrder: { findUnique: jest.fn() },
      productionInvoice: {
        create: jest.fn(),
        update: jest.fn(),
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        findFirst: jest.fn(),
        // Mặc định rỗng cho nextProductionInvoiceCode() (đọc MAX mã hiện có) - hầu hết test không
        // quan tâm đúng mã sinh ra, chỉ cần không throw; test nào cần mã cụ thể tự override.
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn(),
        delete: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      // Phần A: đếm phương án cắt đã tính xong (DRAFT/APPROVED) khi đổi xưởng - mặc định 0 (không
      // bật cờ).
      // findFirst: phương án gắn PI để khoá xưởng lúc gửi QLSX (13/11/2026) - mặc định không có.
      cuttingProposal: {
        count: jest.fn().mockResolvedValue(0),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        // Đọc nguồn của phương án chưa có xưởng lúc tạo lệnh.
        findUnique: jest.fn().mockResolvedValue({ source: 'SOLVER' }),
      },
      productionInvoiceItem: {
        create: jest.fn(),
        update: jest.fn(),
        // count:1 mặc định (updateMany+count guard, Medium fix "race điều kiện chuỗi duyệt/từ
        // chối PI item") - test race-guard tự override count:0 để mô phỏng đã bị xử lý trước.
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn(),
        // Đợt 9 phần 2: đọc lại dòng trong giao dịch sau khi ghi mốc (kiểm thứ tự) - mặc định = dòng không đổi.
        findUniqueOrThrow: jest.fn().mockImplementation(() => Promise.resolve(piItem())),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn(),
        count: jest.fn(),
      },
      // Phần A – Đợt 2: mặc định xưởng Phú An còn dùng, chưa xuất sắt/vật tư.
      workshop: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 3n, code: 'PA', name: 'Phú An', isActive: true }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      steelIssue: { count: jest.fn().mockResolvedValue(0) },
      materialYieldIssue: { count: jest.fn().mockResolvedValue(0) },
      stockReservation: {
        count: jest.fn().mockResolvedValue(0),
        findMany: jest.fn().mockResolvedValue([]),
      },
      purchaseProposalItem: { count: jest.fn().mockResolvedValue(0) },
      cuttingProposalLine: { findMany: jest.fn().mockResolvedValue([]) },
      productionInvoiceItemStage: {
        upsert: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      mfgProduct: { findUnique: jest.fn() },
      // findFirst mặc định trả về 1 order ACTIVE - đa số test (transfer-check/packaging) không
      // quan tâm gate assertPiHasActiveFloor() (2026-08-31), tự override khi cần test gate.
      productionOrder: {
        findUnique: jest.fn(),
        findFirst: jest.fn().mockResolvedValue({ id: 9n }),
        // Mặc định rỗng - describe('listTransferCheckPiecesBatch')/describe('getPackagingBatch')
        // bên dưới tự override.
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(1),
      },
      // Không có đề xuất mua mở: bước hạ dòng vật tư không còn dùng dừng ngay.
      purchaseProposal: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      bomPiece: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      // Hàng gỗ/sofa (12/12/2026): mặc định không có lắp ráp.
      assemblyRecord: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { setsAssembled: null } }),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      piece: { findUnique: jest.fn() },
      transferCheckResult: {
        findMany: jest.fn(),
        create: jest.fn(),
        aggregate: jest.fn().mockResolvedValue({ _sum: { checkedQty: null } }),
      },
      transferCheckDefect: {
        findUnique: jest.fn(),
        update: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
      },
      cancelledGoodsTransfer: {
        groupBy: jest.fn().mockResolvedValue([]),
        aggregate: jest.fn().mockResolvedValue({ _sum: { qty: null } }),
      },
      weavingReceipt: {
        groupBy: jest.fn().mockResolvedValue([]),
        aggregate: jest.fn().mockResolvedValue({ _sum: { qty: 100 } }),
      },
      warehouse: { findUnique: jest.fn() },
      user: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      warehouseTransferPieceItem: {
        groupBy: jest.fn().mockResolvedValue([]),
        aggregate: jest.fn().mockResolvedValue({ _sum: { quantity: null } }),
      },
      packagingRecord: {
        create: jest.fn(),
        aggregate: jest.fn().mockResolvedValue({ _sum: { boxesPacked: null } }),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      auditLog: { create: jest.fn() },
      // Luật gộp (2026-10-24) đọc trong transaction: mốc cần sắt ≤ 3 ngày, ≤ 5 SKU.
      systemConfig: {
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ solverMergeWindowDays: 3, solverMergeMaxSkus: 5, lsxPrefixes: [] }),
        // "Bảng cắt lấy từ": null = xưởng nào cũng ERP tự tính.
        findUnique: jest.fn().mockResolvedValue(null),
      },
      transferCheckKcsDefect: { groupBy: jest.fn().mockResolvedValue([]) },
      // Việc 7: lịch sử Giám đốc từ chối ghi trong transaction của rejectItem / rejectBatch.
      bossRejection: { create: jest.fn().mockResolvedValue({ id: 1n }) },
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma))),
      $executeRaw: jest.fn(),
      // LS4 19/11: khoá + kiểm lại dòng chưa duyệt trong giao dịch sửa mốc - mặc định không dòng nào vừa được duyệt.
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    productionOrdersService = {
      registerBomResyncedFollowUp: jest.fn(),
      createFromApproval: jest.fn().mockResolvedValue({ id: 99n }),
      assertActiveBomRevisionExists: jest.fn().mockResolvedValue(undefined),
      assertChoiceMatchesRevision: jest.fn().mockResolvedValue(undefined),
      // Mặc định "không có bản ACTIVE nào khớp" -> bomOutOfDate=false cho MỌI item có
      // ProductionOrder (không phá các test sẵn có không quan tâm field này) - test riêng của
      // bomOutOfDate tự override lại mock này.
      fetchActiveBomRevisionIds: jest.fn().mockResolvedValue(new Map()),
    };
    cuttingProposalsService = {
      registerInterruptedSolveFollowUp: jest.fn(),
      // Mock gọi luôn onComplete (nếu có) để mô phỏng finally block thật của runSolverAndSave() -
      // các test bên dưới cần pieceMaterialYieldPurchaseService/consumableMaterialPurchaseService
      // thực sự được gọi sau requestForOrder, đúng thứ tự "Đề xuất mua hàng hiển thị sau khi Tính
      // đề xuất mua sắt xong" (2026-08-24).
      requestForOrder: jest.fn(
        async (_id: bigint, options?: { onComplete?: () => void | Promise<void> }) => {
          await options?.onComplete?.();
          return { id: '1' };
        },
      ),
      requestForInvoice: jest.fn(
        async (_id: bigint, options?: { onComplete?: () => void | Promise<void> }) => {
          await options?.onComplete?.();
          return { id: '2' };
        },
      ),
      // buildOverrideEvidence() gọi nhờ previewBatch để CHỤP số làm bằng chứng cho Sếp.
      previewBatch: jest
        .fn()
        .mockResolvedValue({ lines: [], totalBarsSaved: 0, daysCutEarly: null }),
      // Hao hụt THẬT từng loại của phương án đã tính (bằng chứng đặc cách ưu tiên số này hơn ước tính best-fill).
      getProposalLineWaste: jest.fn().mockResolvedValue([]),
      // Luồng "Solve trước → tạo PI" (2026-09-30): mặc định cổng cho qua với phương án 1000, thông số
      // cắt rỗng; PI mặc định KHÔNG có phương án tính sẵn (đường duyệt cũ) - test luồng mới tự override.
      // Luồng mới 08/12/2026: phương án tạo lệnh phải có xưởng - mặc định xưởng 3 (Phú An).
      assertReadyForInvoice: jest
        .fn()
        .mockResolvedValue({ id: 1000n, solverOptions: { workshopId: '3' } }),
      attachToInvoice: jest.fn().mockResolvedValue(undefined),
      findPreSolvedForInvoice: jest.fn().mockResolvedValue(null),
      assertReadyForApproval: jest
        .fn()
        .mockResolvedValue({ revisionByItemId: new Map<bigint, bigint>() }),
      assertPreSolvedStockStillAvailable: jest.fn().mockResolvedValue(undefined),
      assertPreSolvedOddBarsInTx: jest.fn().mockResolvedValue(undefined),
      assertPreSolvedSegmentsInTx: jest.fn().mockResolvedValue(undefined),
      releaseForInvoice: jest.fn().mockResolvedValue(undefined),
      notifyImportsReturned: jest.fn().mockResolvedValue(undefined),
      invoiceNeedsCutSteel: jest.fn().mockResolvedValue(true),
      approve: jest.fn().mockResolvedValue({ id: '1000' }),
      approveStuckAutoDraft: jest.fn().mockResolvedValue(false),
      preSolvedStockShortReasonFor: jest.fn().mockResolvedValue(null),
      assertNotRecalculating: jest.fn().mockResolvedValue(undefined),
      markPreSolvedApproveFailed: jest.fn().mockResolvedValue(undefined),
      recalcRejectedReason: jest.fn().mockResolvedValue(null),
    };
    pieceMaterialYieldPurchaseService = {
      computeAndUpsertProposals: jest.fn().mockResolvedValue([]),
    };
    consumableMaterialPurchaseService = {
      computeAndUpsertProposals: jest.fn().mockResolvedValue([]),
    };
    materialYieldRecipePurchaseService = {
      computeAndUpsertProposals: jest.fn().mockResolvedValue([]),
    };
    workshopMove = {
      afterWorkshopChanged: jest.fn().mockResolvedValue(() => Promise.resolve()),
      notifyOutsourceMovesNeeded: jest.fn().mockResolvedValue(undefined),
    };
    workshopScope = new WorkshopScopeService(prisma as unknown as PrismaServiceType);
    getScopeMock = jest.spyOn(workshopScope, 'getScope').mockResolvedValue(UNSCOPED);
    deadlineChanges = {
      previewEntries: jest.fn().mockResolvedValue([]),
      saveEntries: jest.fn().mockResolvedValue({ applied: [], batch: null, skipped: [] }),
      pendingByItem: jest.fn().mockResolvedValue(new Map()),
      // L7 18/11: updateItemsDeadlines ghi yêu cầu chờ duyệt CÙNG transaction (saveEntriesInTx) rồi finishSave sau commit.
      lockForEntries: jest.fn().mockResolvedValue(undefined),
      saveEntriesInTx: jest.fn().mockResolvedValue({ checks: [], items: new Map(), batchId: null }),
      finishSave: jest.fn().mockResolvedValue({ applied: [], batch: null, skipped: [] }),
    };
    cls = { isActive: jest.fn().mockReturnValue(false), get: jest.fn(), getId: jest.fn() };
    cloudinaryService = { deleteByUrl: jest.fn().mockResolvedValue(undefined) };
    notificationsService = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue(undefined),
    };
    realtimeStub = { publishEntityChanged: jest.fn(), publishNotificationCreated: jest.fn() };
    service = new ProductionInvoicesService(
      prisma as unknown as PrismaServiceType,
      productionOrdersService as unknown as ProductionOrdersService,
      cuttingProposalsService as unknown as CuttingProposalsService,
      pieceMaterialYieldPurchaseService as unknown as PieceMaterialYieldPurchaseService,
      consumableMaterialPurchaseService as unknown as ConsumableMaterialPurchaseService,
      materialYieldRecipePurchaseService as unknown as MaterialYieldRecipePurchaseService,
      cls as unknown as ClsService<AppClsStore>,
      cloudinaryService as unknown as CloudinaryService,
      notificationsService as unknown as NotificationsService,
      realtimeStub as unknown as RealtimeService,
      // Phần A – Đợt 9 (YC2): đường ghi mốc dùng chung (thật) + lõi đổi mốc (mock - test riêng ở deadline-changes.service.spec.ts)
      new ItemDeadlineWriter(
        prisma as unknown as PrismaServiceType,
        cls as unknown as ClsService<AppClsStore>,
        notificationsService as unknown as NotificationsService,
      ),
      deadlineChanges as unknown as DeadlineChangesService,
      workshopMove as never,
      workshopScope,
    );
  });

  // Đợt 9: updateItem / updateItemsDeadlines nhận thêm actor - các test cũ (dòng chưa duyệt) chỉ cần một actor KHSX bất kỳ.
  const updateItemAs = (
    ...args: [string, string, Parameters<ProductionInvoicesService['updateItem']>[2]]
  ) => service.updateItem(args[0], args[1], args[2], ACTOR);
  const updateItemsDeadlinesAs = (
    ...args: [string, Parameters<ProductionInvoicesService['updateItemsDeadlines']>[1]]
  ) => service.updateItemsDeadlines(args[0], args[1], ACTOR);

  describe('onModuleInit (04/12/2026)', () => {
    it('đăng ký hook chạy lại bước mua ngoài sắt cho lệnh có lượt tính bị ngắt khi khởi động lại', async () => {
      service.onModuleInit();

      expect(cuttingProposalsService.registerInterruptedSolveFollowUp).toHaveBeenCalledTimes(1);
      const [[hook]] = cuttingProposalsService.registerInterruptedSolveFollowUp.mock.calls as [
        [(piId: bigint) => Promise<void>],
      ];
      const spy = jest.spyOn(service, 'computeNonSteelPurchaseProposals').mockResolvedValue();
      // Lệnh không có SKU huỷ.
      prisma.productionOrder.count.mockResolvedValue(0);
      await hook(50n);
      expect(spy).toHaveBeenCalledWith(50n, 'khởi động lại máy chủ');
      expect(workshopMove.notifyOutsourceMovesNeeded).toHaveBeenCalledWith(50n);
      expect(productionOrdersService.registerBomResyncedFollowUp).toHaveBeenCalledTimes(1);
    });

    describe('H3 (26/12): chạy bù sau khởi động lại ở lệnh có SKU huỷ', () => {
      const run = async (running: number) => {
        service.onModuleInit();
        const [[hook]] = cuttingProposalsService.registerInterruptedSolveFollowUp.mock.calls as [
          [(piId: bigint) => Promise<void>],
        ];
        prisma.productionOrder.count.mockImplementation(
          ({ where }: { where: { status?: unknown } }) =>
            Promise.resolve(where.status === 'CANCELLED' ? 1 : running),
        );
        const compute = jest.spyOn(service, 'computeNonSteelPurchaseProposals').mockResolvedValue();
        const lower = jest.spyOn(service, 'lowerPurchasesAfterCancel').mockResolvedValue([]);
        await hook(50n);
        expect(workshopMove.notifyOutsourceMovesNeeded).toHaveBeenCalledWith(50n);
        return { compute, lower };
      };

      it('còn SKU chạy -> hạ cả dòng đã ký và vật tư không còn dùng', async () => {
        const { compute, lower } = await run(1);
        expect(compute).toHaveBeenCalledWith(50n, 'khởi động lại máy chủ', {
          lowerSignedOnDrop: true,
          dropUnneeded: true,
        });
        expect(lower).not.toHaveBeenCalled();
      });

      it('không còn SKU chạy -> chỉ hạ, không mua thêm', async () => {
        const { compute, lower } = await run(0);
        expect(lower).toHaveBeenCalledWith(50n, 'khởi động lại máy chủ');
        expect(compute).not.toHaveBeenCalled();
      });
    });

    describe('rà soát 18/12 V1: sau "Nạp lại định mức"', () => {
      type Hook = (info: {
        productionOrderId: bigint;
        productionInvoiceId: bigint;
        recalcCutting: boolean;
        actorUserId?: string;
      }) => Promise<void>;
      const hook = (): Hook => {
        service.onModuleInit();
        return (productionOrdersService.registerBomResyncedFollowUp.mock.calls[0] as [Hook])[0];
      };

      it('không có phương án nháp bị bỏ -> tính lại dòng mua ngay, hạ cả dòng đã ký khi giảm', async () => {
        const spy = jest
          .spyOn(service, 'computeNonSteelPurchaseProposals')
          .mockResolvedValue(undefined);
        await hook()({ productionOrderId: 9n, productionInvoiceId: 500n, recalcCutting: false });
        expect(spy).toHaveBeenCalledWith(500n, 'nạp lại định mức lệnh 9', {
          lowerSignedOnDrop: true,
          dropUnneeded: true,
        });
      });

      it('có phương án nháp bị bỏ (PI thường) -> tính lại phương án theo lệnh, dòng mua chạy khi tính xong', async () => {
        const spy = jest
          .spyOn(service, 'computeNonSteelPurchaseProposals')
          .mockResolvedValue(undefined);
        prisma.productionInvoice.findUniqueOrThrow.mockResolvedValue({
          isMerged: false,
          items: [],
        });
        await hook()({
          productionOrderId: 9n,
          productionInvoiceId: 500n,
          recalcCutting: true,
          actorUserId: 'u1',
        });
        expect(cuttingProposalsService.requestForOrder).toHaveBeenCalledWith(
          9n,
          expect.objectContaining({ requestedById: 'u1' }),
        );
        // mock requestForOrder chạy onComplete ngay -> dòng mua tính SAU phương án (đúng 1 lần)
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenCalledWith(500n, 'nạp lại định mức lệnh 9', {
          lowerSignedOnDrop: true,
          dropUnneeded: true,
        });
      });

      it('tính lại phương án lỗi -> vẫn tính lại dòng mua', async () => {
        const spy = jest
          .spyOn(service, 'computeNonSteelPurchaseProposals')
          .mockResolvedValue(undefined);
        prisma.productionInvoice.findUniqueOrThrow.mockResolvedValue({ isMerged: true, items: [] });
        cuttingProposalsService.requestForInvoice.mockRejectedValueOnce(new Error('hàng đợi đầy'));
        await hook()({ productionOrderId: 9n, productionInvoiceId: 500n, recalcCutting: true });
        expect(spy).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('create', () => {
    // Medium fix: create() trước đây tạo xong với code đúng định dạng "PI-2026-0xx"
    // (nextProductionInvoiceCode) rồi NGAY SAU ĐÓ update() ghi đè thành "PI-{id}" - 2 định dạng mã
    // cùng tồn tại trong hệ thống, gây khó tra cứu/đối chiếu (regression từ commit b939b780 đè lên
    // fix trước đó ở 127edda6). Giờ chỉ create() 1 lần, giữ nguyên mã tuần tự theo năm.
    it('keeps the sequential "PI-{year}-0xx" code from nextProductionInvoiceCode(), does not overwrite it with "PI-{id}"', async () => {
      const year = new Date().getFullYear();
      const previousCode = `PI-${year}-005`;
      const expectedCode = `PI-${year}-006`;
      prisma.productionInvoice.findMany.mockResolvedValue([{ code: previousCode }]);
      prisma.productionInvoice.create.mockResolvedValue(pi({ id: 8n, code: expectedCode }));

      const result = await service.create({});

      expect(prisma.productionInvoice.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ code: expectedCode }) as unknown,
        }),
      );
      expect(prisma.productionInvoice.update).not.toHaveBeenCalled();
      expect(result.code).toBe(expectedCode);
    });
  });

  // ─── Gộp đợt cắt: KHSX gộp SKU, Sếp quyết cả cụm ──────────────────────────────
  describe('updateItemsDeadlines (Sửa thời hạn cả PI, 2026-10-24)', () => {
    const mergedPi = () => pi({ id: 50n, code: 'PI-50', isMerged: true });
    const withDeadline = (id: bigint, d: string) =>
      piItem({ id, productionInvoiceId: 50n, materialDeadline: new Date(d) });

    beforeEach(() => {
      prisma.productionInvoice.findUnique.mockResolvedValue(mergedPi());
      prisma.productionInvoiceItem.findUnique.mockImplementation(
        ({ where }: { where: { id: bigint } }) =>
          Promise.resolve(piItem({ id: where.id, productionInvoiceId: 50n })),
      );
    });

    // 24/11/2026 (nghiệp vụ): bỏ chặn khung N ngày - lệnh gộp mốc cách xa vẫn lưu được.
    it('lệnh gộp: mốc cần sắt sau khi lưu cách nhau 9 ngày VẪN lưu được (bỏ chặn khung ngày 24/11)', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        withDeadline(20n, '2026-11-01'),
        withDeadline(21n, '2026-11-10'),
      ]);

      await updateItemsDeadlinesAs('50', {
        items: [{ itemId: '21', materialDeadline: '2026-11-10T00:00:00.000Z' }],
      });
      expect(prisma.productionInvoiceItem.update).toHaveBeenCalledTimes(1);
    });

    it('dời CẢ NHÓM cùng lúc (vẫn trong 3 ngày) -> lưu được trong 1 giao dịch', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        withDeadline(20n, '2026-11-06'),
        withDeadline(21n, '2026-11-08'),
      ]);

      await updateItemsDeadlinesAs('50', {
        deadline: '2026-11-20T00:00:00.000Z',
        items: [
          { itemId: '20', materialDeadline: '2026-11-06T00:00:00.000Z' },
          { itemId: '21', materialDeadline: '2026-11-08T00:00:00.000Z' },
        ],
      });

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.productionInvoiceItem.update).toHaveBeenCalledTimes(2);
    });
  });

  // Phần A – Đợt 9 (YC2): dòng đã Sếp duyệt không ghi thẳng mà gửi yêu cầu qua DeadlineChangesService
  describe('sửa mốc dòng đã duyệt (Đợt 9)', () => {
    const approvedItem = (id: bigint) =>
      piItem({ id, productionInvoiceId: 7n, prodApprovalStatus: 'APPROVED' });

    beforeEach(() => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockImplementation(
        ({ where }: { where: { id: bigint } }) =>
          Promise.resolve(
            where.id === 21n
              ? approvedItem(21n)
              : piItem({ id: where.id, productionInvoiceId: 7n }),
          ),
      );
    });

    it('updateItem dòng đã duyệt: gọi saveEntries (strict, MANUAL, bỏ hạn giao), KHÔNG ghi thẳng', async () => {
      await updateItemAs('7', '21', {
        materialDeadline: '2026-11-10T00:00:00.000Z',
        deliveryDeadline: '2026-12-01T00:00:00.000Z',
        stages: [{ stageType: ProdItemStageType.FRAME_HAN, deadline: '2026-11-14' }],
      });
      expect(prisma.productionInvoiceItem.update).not.toHaveBeenCalled();
      expect(deadlineChanges.saveEntries).toHaveBeenCalledWith(
        ACTOR,
        [
          {
            itemId: '21',
            newValues: { materialDeadline: '2026-11-10', 'stage.FRAME_HAN': '2026-11-14' },
          },
        ],
        'MANUAL',
        { strict: true },
      );
    });

    it('PI đã huỷ → 400, không ghi / gửi gì', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi({ status: 'CANCELLED' }));
      await expect(updateItemAs('7', '20', { materialDeadline: '2026-11-10' })).rejects.toThrow(
        BadRequestException,
      );
      await expect(
        updateItemsDeadlinesAs('7', { items: [{ itemId: '20', materialDeadline: '2026-11-10' }] }),
      ).rejects.toThrow(/huỷ/);
      expect(deadlineChanges.saveEntries).not.toHaveBeenCalled();
    });

    it('updateItemsDeadlines hỗn hợp: dòng chưa duyệt ghi thẳng (cả hạn giao), dòng đã duyệt → yêu cầu; hạn PI không ghi khi PI có dòng đã duyệt', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({ items: [piItem({ id: 20n }), approvedItem(21n)] }),
      );
      deadlineChanges.previewEntries.mockResolvedValue([{ itemId: '21', errors: [] }]);
      deadlineChanges.finishSave.mockResolvedValue({
        applied: [],
        batch: { id: '50' },
        skipped: [],
      });
      const result = await updateItemsDeadlinesAs('7', {
        deadline: '2026-12-20T00:00:00.000Z',
        items: [
          { itemId: '20', materialDeadline: '2026-11-10', deliveryDeadline: '2026-12-01' },
          { itemId: '21', materialDeadline: '2026-11-11' },
        ],
      });
      expect(prisma.productionInvoice.update).not.toHaveBeenCalled();
      expect(prisma.productionInvoiceItem.update).toHaveBeenCalledTimes(1);
      expect(prisma.productionInvoiceItem.update).toHaveBeenCalledWith({
        where: { id: 20n },
        data: expect.objectContaining({
          materialDeadline: new Date('2026-11-10'),
          deliveryDeadline: new Date('2026-12-01'),
        }) as unknown,
      });
      // L7 18/11: yêu cầu chờ duyệt ghi TRONG cùng giao dịch với dòng chưa duyệt (không còn transaction thứ 2).
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(deadlineChanges.saveEntries).not.toHaveBeenCalled();
      expect(deadlineChanges.saveEntriesInTx).toHaveBeenCalledWith(
        expect.anything(),
        ACTOR,
        [{ itemId: '21', newValues: { materialDeadline: '2026-11-11' } }],
        'MANUAL',
        { strict: true },
      );
      // Khoá nghiệp vụ mọi dòng lấy TRƯỚC khi ghi dòng nào.
      expect(deadlineChanges.lockForEntries.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.productionInvoiceItem.update.mock.invocationCallOrder[0],
      );
      expect(result.deadlineSave?.batch).toEqual({ id: '50' });
      expect(result.deadlineSave?.applied.map((c) => c.itemId)).toEqual(['20']);
    });

    it('L7 18/11: tạo yêu cầu chờ duyệt lỗi -> lỗi cả lần (cùng giao dịch với dòng chưa duyệt), không gửi thông báo nào', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({ items: [piItem({ id: 20n }), approvedItem(21n)] }),
      );
      deadlineChanges.previewEntries.mockResolvedValue([{ itemId: '21', errors: [] }]);
      deadlineChanges.saveEntriesInTx.mockRejectedValue(new Error('db lỗi giữa chừng'));
      await expect(
        updateItemsDeadlinesAs('7', {
          items: [
            { itemId: '20', materialDeadline: '2026-11-10' },
            { itemId: '21', materialDeadline: '2026-11-11' },
          ],
        }),
      ).rejects.toThrow('db lỗi giữa chừng');
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(deadlineChanges.finishSave).not.toHaveBeenCalled();
      expect(notificationsService.emit).not.toHaveBeenCalled();
    });

    it('dòng đã duyệt có lỗi → 400 TRƯỚC khi ghi dòng chưa duyệt', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({ items: [piItem({ id: 20n }), approvedItem(21n)] }),
      );
      deadlineChanges.previewEntries.mockResolvedValue([
        { itemId: '21', lenhCode: 'MY-21', skuCode: 'SKU', errors: ['Lệnh đã Kết thúc'] },
      ]);
      await expect(
        updateItemsDeadlinesAs('7', {
          items: [
            { itemId: '20', materialDeadline: '2026-11-10' },
            { itemId: '21', materialDeadline: '2026-11-11' },
          ],
        }),
      ).rejects.toThrow(/MY-21 · SKU: Lệnh đã Kết thúc/);
      expect(prisma.productionInvoiceItem.update).not.toHaveBeenCalled();
      expect(deadlineChanges.saveEntries).not.toHaveBeenCalled();
    });
  });

  // Phần A – Đợt 9 phần 2: Q9-2 (thứ tự mốc ngược → chặn) + Q9-3 (lệnh đã bắt đầu sản xuất → không sửa mốc).
  describe('sửa thẳng dòng chưa duyệt - chặn thứ tự ngược + lệnh đã bắt đầu (Đợt 9 phần 2)', () => {
    const stage = (stageType: string, d: string) => ({ stageType, deadline: new Date(d) });
    beforeEach(() => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi({ items: [piItem()] }));
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
    });

    it('updateItem: Hàn sớm hơn Phôi → 400, giao dịch ném lỗi', async () => {
      prisma.productionInvoiceItem.findUniqueOrThrow.mockResolvedValue(
        piItem({
          stages: [stage('FRAME_PHOI', '2026-11-13'), stage('FRAME_HAN', '2026-11-12')],
        }),
      );
      await expect(
        updateItemAs('7', '20', {
          stages: [
            { stageType: ProdItemStageType.FRAME_PHOI, deadline: '2026-11-13' },
            { stageType: ProdItemStageType.FRAME_HAN, deadline: '2026-11-12' },
          ],
        }),
      ).rejects.toThrow(/MY-313 · SKU-01: Hàn \(12\/11\) sớm hơn Phôi \(13\/11\)/);
      expect(notificationsService.emit).not.toHaveBeenCalled();
    });

    it('updateItem: thứ tự đúng → vẫn lưu', async () => {
      prisma.productionInvoiceItem.findUniqueOrThrow.mockResolvedValue(
        piItem({
          stages: [stage('FRAME_PHOI', '2026-11-12'), stage('FRAME_HAN', '2026-11-13')],
        }),
      );
      await expect(
        updateItemAs('7', '20', {
          stages: [
            { stageType: ProdItemStageType.FRAME_PHOI, deadline: '2026-11-12' },
            { stageType: ProdItemStageType.FRAME_HAN, deadline: '2026-11-13' },
          ],
        }),
      ).resolves.toBeDefined();
      expect(prisma.productionInvoiceItemStage.upsert).toHaveBeenCalledTimes(2);
    });

    it('updateItem: dòng KHÔNG đổi gì thì không kiểm (dữ liệu cũ sai thứ tự không chặn)', async () => {
      const bad = piItem({
        stages: [stage('FRAME_PHOI', '2026-11-13'), stage('FRAME_HAN', '2026-11-12')],
      });
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(bad);
      prisma.productionInvoiceItem.findUniqueOrThrow.mockResolvedValue(bad);
      await expect(updateItemAs('7', '20', {})).resolves.toBeDefined();
    });

    it('updateItemsDeadlines: thứ tự ngược → 400 và giao dịch ném lỗi (hạn PI nằm trong cùng giao dịch)', async () => {
      prisma.productionInvoiceItem.findUniqueOrThrow.mockResolvedValue(
        piItem({
          materialDeadline: new Date('2026-11-20'),
          stages: [stage('PACKAGING_START', '2026-11-10')],
        }),
      );
      await expect(
        updateItemsDeadlinesAs('7', {
          deadline: '2026-12-20T00:00:00.000Z',
          items: [
            {
              itemId: '20',
              materialDeadline: '2026-11-20',
              stages: [{ stageType: ProdItemStageType.PACKAGING_START, deadline: '2026-11-10' }],
            },
          ],
        }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.$transaction).toHaveBeenCalled();
    });

    it('LS4 19/11: Sếp duyệt dòng chen giữa (đọc lại trong giao dịch thấy APPROVED) -> 409, không ghi thẳng mốc', async () => {
      prisma.$queryRaw.mockResolvedValue([{ id: 20n, prodApprovalStatus: 'APPROVED' }]);
      await expect(updateItemAs('7', '20', { materialDeadline: '2026-11-10' })).rejects.toThrow(
        /vừa được Sếp duyệt/,
      );
      await expect(
        updateItemsDeadlinesAs('7', { items: [{ itemId: '20', materialDeadline: '2026-11-10' }] }),
      ).rejects.toThrow(/vừa được Sếp duyệt/);
      expect(prisma.productionInvoiceItem.update).not.toHaveBeenCalled();
      expect(prisma.productionInvoiceItemStage.upsert).not.toHaveBeenCalled();
      expect(notificationsService.emit).not.toHaveBeenCalled();
    });

    it('LS4 19/11: khoá dòng FOR UPDATE trong giao dịch; có hạn chung PI thì khoá mọi dòng của lệnh', async () => {
      prisma.productionInvoiceItem.findUniqueOrThrow.mockResolvedValue(
        piItem({ materialDeadline: new Date('2026-11-10') }),
      );
      await updateItemsDeadlinesAs('7', {
        deadline: '2026-11-20',
        items: [{ itemId: '20', materialDeadline: '2026-11-10' }],
      });
      const sql = (prisma.$queryRaw.mock.calls as unknown[][])
        .map((c) => (c[0] as string[]).join('?'))
        .find((q) => q.includes('production_invoice_items'));
      expect(sql).toMatch(/FOR UPDATE/);
    });

    it('updateItemsDeadlines: thứ tự đúng → lưu, applied không còn cảnh báo', async () => {
      prisma.productionInvoiceItem.findUniqueOrThrow.mockResolvedValue(
        piItem({ materialDeadline: new Date('2026-11-10') }),
      );
      const result = await updateItemsDeadlinesAs('7', {
        items: [{ itemId: '20', materialDeadline: '2026-11-10' }],
      });
      expect(result.deadlineSave?.applied[0].warnings).toEqual([]);
    });

    it.each(['ACTIVE', 'PAUSED', 'FINISHED'])(
      'lệnh SX đã bắt đầu (%s) → 400, chưa ghi gì (cả updateItem lẫn updateItemsDeadlines)',
      async (floorStage) => {
        prisma.productionOrder.findMany.mockResolvedValue([
          { productionInvoiceItemId: 20n, floorStage },
        ]);
        await expect(updateItemAs('7', '20', { materialDeadline: '2026-11-10' })).rejects.toThrow(
          /đã bắt đầu sản xuất \(cắt phôi\)/,
        );
        await expect(
          updateItemsDeadlinesAs('7', {
            items: [{ itemId: '20', materialDeadline: '2026-11-10' }],
          }),
        ).rejects.toThrow(/MY-313 · SKU-01: Lệnh đã bắt đầu sản xuất/);
        expect(prisma.productionInvoiceItem.update).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
      },
    );

    it('lệnh SX còn PENDING → vẫn sửa được', async () => {
      prisma.productionOrder.findMany.mockResolvedValue([
        { productionInvoiceItemId: 20n, floorStage: 'PENDING' },
      ]);
      await expect(
        updateItemAs('7', '20', { materialDeadline: '2026-11-10' }),
      ).resolves.toBeDefined();
    });
  });

  describe('mergeItems', () => {
    /** SKU kèm PI cha + hạn - đúng shape mergeItems truy vấn. */
    const mergeCandidate = (id: bigint, over: Record<string, unknown> = {}) => ({
      ...piItem({ id, ...over }),
      productionInvoice: { id: 7n, code: 'PI-7', isMerged: false, deadline: null },
    });

    beforeEach(() => {
      prisma.productionInvoice.create.mockResolvedValue({ id: 50n });
      prisma.productionInvoice.update.mockResolvedValue({ id: 50n, code: 'PI-50' });
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 2 });
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({ id: 50n, code: 'PI-50', isMerged: true, salesOrderId: null, salesOrder: null }),
      );
    });

    it('bằng chứng đặc cách tính theo ĐÚNG chiều dài cây KHSX chọn cho TỪNG quy cách', async () => {
      // Ca thật (2026-09-16): KHSX chọn 20x20=6000, 25x50=6000, 30x50=5800 rồi mới bấm "Chấp
      // nhận hao hụt cao hơn". Số Sếp đọc PHẢI tính trên đúng bộ cây đó, không phải cây chuẩn:
      // ngưỡng đặc cách được solver áp lên CÂY ĐANG CẮT, nên bằng chứng tính trên cây chuẩn vừa
      // đọc ra vô lý ("xin 15% vì ước tính 1.88%") vừa dẫn tới xin thiếu -> phương án FAILED sau
      // khi Sếp đã ký.
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        mergeCandidate(20n, { salesOrderId: 1n }),
        mergeCandidate(21n, { salesOrderId: 2n }),
      ]);
      cuttingProposalsService.previewBatch.mockResolvedValue({
        lines: [
          {
            materialId: '9',
            materialCode: 'SAT-HOP-30X50',
            thresholdPct: 1,
            stockLengthMm: 5800,
            minWastePct: 13.74,
            meetsThreshold: false,
          },
        ],
        totalBarsSaved: 0,
        daysCutEarly: null,
      });

      // Thông số cắt lấy từ CHÍNH lượt tính (không nhận lại từ client) - xem assertReadyForInvoice.
      cuttingProposalsService.assertReadyForInvoice.mockResolvedValue({
        id: 1000n,
        solverOptions: {
          workshopId: '3',
          solverMaxWastePctOverride: 15,
          solverOverrideReason: 'PO gấp',
          solverStockLengthsByMaterial: { '7': 6000, '8': 6000, '9': 5800 },
        },
      });

      await service.mergeItems(
        { productionInvoiceItemIds: ['20', '21'], cuttingProposalId: '1000' },
        'user-khsx',
      );

      // Chiều dài phải đi TỚI previewBatch - thiếu chỗ này là bằng chứng lặng lẽ quay về cây chuẩn.
      expect(cuttingProposalsService.previewBatch).toHaveBeenCalledWith({
        productionInvoiceItemIds: ['20', '21'],
        stockLengthsByMaterial: { '7': 6000, '8': 6000, '9': 5800 },
      });
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- jest.Mock.calls typing
      const created = prisma.productionInvoice.create.mock.calls[0][0] as {
        data: { solverOverrideEvidence?: { materialCode: string; estimatedWastePct: number } };
      };
      expect(created.data.solverOverrideEvidence?.materialCode).toBe('SAT-HOP-30X50');
      expect(created.data.solverOverrideEvidence?.estimatedWastePct).toBe(13.74);
    });

    it('bằng chứng đặc cách lấy % THẬT của dòng trong phương án đã tính, không phải ước tính best-fill (UX-6, PI-2026-041)', async () => {
      // SAT-VUONG-50X50: ước tính cận dưới 0,55 % (1 cây lý tưởng) nhưng phương án thật 55,83 % - Sếp duyệt chi thêm tiền
      // sắt trên số này nên PHẢI là số thật. Loại không có dòng thật dùng được giữ ước tính.
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        mergeCandidate(20n, { salesOrderId: 1n }),
        mergeCandidate(21n, { salesOrderId: 2n }),
      ]);
      cuttingProposalsService.previewBatch.mockResolvedValue({
        lines: [
          {
            materialId: '9',
            materialCode: 'SAT-VUONG-50X50',
            thresholdPct: 1,
            stockLengthMm: 6000,
            minWastePct: 0.55,
            meetsThreshold: true,
          },
          {
            materialId: '8',
            materialCode: 'SAT-HOP-10X20',
            thresholdPct: 1,
            stockLengthMm: 6000,
            minWastePct: 0.2,
            meetsThreshold: true,
          },
        ],
        totalBarsSaved: 0,
        daysCutEarly: null,
      });
      cuttingProposalsService.getProposalLineWaste.mockResolvedValue([
        { materialCode: 'SAT-VUONG-50X50', wastePct: 55.833, stockLengthMm: 6000 },
        { materialCode: 'SAT-HOP-10X20', wastePct: null, stockLengthMm: null }, // vô nghiệm: giữ ước tính
      ]);
      cuttingProposalsService.assertReadyForInvoice.mockResolvedValue({
        id: 1000n,
        solverOptions: {
          workshopId: '3',
          solverMaxWastePctOverride: 100,
          solverOverrideReason: 'PO gấp',
        },
      });

      await service.mergeItems(
        { productionInvoiceItemIds: ['20', '21'], cuttingProposalId: '1000' },
        'user-khsx',
      );

      expect(cuttingProposalsService.getProposalLineWaste).toHaveBeenCalledWith(1000n);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- jest.Mock.calls typing
      const created = prisma.productionInvoice.create.mock.calls[0][0] as {
        data: {
          solverOverrideEvidence?: {
            materialCode: string;
            estimatedWastePct: number;
            normalThresholdPct: number;
            stockLengthMm: number;
          };
        };
      };
      expect(created.data.solverOverrideEvidence).toEqual({
        materialCode: 'SAT-VUONG-50X50',
        estimatedWastePct: 55.833,
        normalThresholdPct: 1,
        stockLengthMm: 6000,
        fromProposal: true,
      });
    });

    it('gộp 2 SKU thành PI mới: isMerged, không thuộc đơn nào, hạn theo SKU GẤP NHẤT', async () => {
      // Cách nhau 2 ngày - trong luật gộp 3 ngày (2026-10-24; bản cũ dùng 19 ngày, nay bị chặn - xem test luật gộp bên dưới).
      const soon = new Date('2026-09-01');
      const later = new Date('2026-09-03');
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        mergeCandidate(20n, { salesOrderId: 1n, materialDeadline: later }),
        mergeCandidate(21n, { salesOrderId: 2n, materialDeadline: soon }),
      ]);

      await service.mergeItems(
        { productionInvoiceItemIds: ['20', '21'], cuttingProposalId: '1000' },
        'user-khsx',
      );

      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- jest.Mock.calls typing
      const created = prisma.productionInvoice.create.mock.calls[0][0] as {
        data: {
          isMerged: boolean;
          salesOrderId: bigint | null;
          deadline: Date;
          mergedById: string;
        };
      };
      expect(created.data.isMerged).toBe(true);
      // Nhóm có SKU của 2 đơn khác nhau nên không quy về 1 đơn được.
      expect(created.data.salesOrderId).toBeNull();
      // Cả nhóm cắt cùng lúc -> phải theo đơn gấp nhất, lấy hạn muộn là để đơn gấp trễ hẹn.
      expect(created.data.deadline).toEqual(soon);
      expect(created.data.mergedById).toBe('user-khsx');
    });

    it('CS5 19/11: 1 SKU vừa bị lượt khác gom (ghi có điều kiện thiếu dòng) -> 409, không gắn phương án', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        mergeCandidate(20n, { salesOrderId: 1n }),
        mergeCandidate(21n, { salesOrderId: 2n, prodApprovalStatus: null }),
      ]);
      prisma.productionInvoiceItem.updateMany.mockResolvedValueOnce({ count: 1 });

      await expect(
        service.mergeItems(
          { productionInvoiceItemIds: ['20', '21'], cuttingProposalId: '1000' },
          'user-khsx',
        ),
      ).rejects.toThrow(/vừa được gom vào lệnh sản xuất khác/);
      const where = (prisma.productionInvoiceItem.updateMany.mock.calls as unknown[][])[0][0] as {
        where: { OR: Record<string, unknown>[] };
      };
      expect(where.where.OR).toEqual([
        { id: 20n, productionInvoiceId: 7n, prodApprovalStatus: null },
        { id: 21n, productionInvoiceId: 7n, prodApprovalStatus: null },
      ]);
      expect(cuttingProposalsService.attachToInvoice).not.toHaveBeenCalled();
    });

    it('KHÔNG đụng salesOrderId của SKU - đó là đường duy nhất truy ra đơn gốc sau khi gộp', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        mergeCandidate(20n, { salesOrderId: 1n }),
        mergeCandidate(21n, { salesOrderId: 2n }),
      ]);

      await service.mergeItems(
        { productionInvoiceItemIds: ['20', '21'], cuttingProposalId: '1000' },
        'user-khsx',
      );

      const moved = (prisma.productionInvoiceItem.updateMany.mock.calls as unknown[][])[0][0] as {
        where: { OR: { id: bigint; productionInvoiceId: bigint | null }[] };
        data: Record<string, unknown>;
      };
      // CS5 19/11: điều kiện theo đúng PI + trạng thái duyệt đã đọc của từng dòng
      expect(moved.where.OR.map((w) => w.id)).toEqual([20n, 21n]);
      // productionInvoiceId đổi + reset sạch chu kỳ duyệt cũ (2026-08-24) - xem rejectItem/
      // claimSolo cùng lý do. salesOrderId KHÔNG được đụng tới - đó là đường duy nhất truy ra
      // đơn gốc của từng SKU sau khi gộp.
      expect(moved.data).toEqual({
        productionInvoiceId: 50n,
        prodApprovalStatus: null,
        rejectReason: null,
        requestedAt: null,
        requestedById: null,
        warehouseCode: null,
        warehouseName: null,
        workshopId: 3n, // luồng mới 08/12/2026: xưởng của phương án (lsxCode KHÔNG bị xoá)
        qlsxAt: null,
        qlsxById: null,
        decidedAt: null,
        decidedById: null,
      });
      expect(moved.data).not.toHaveProperty('salesOrderId');
      expect(moved.data).not.toHaveProperty('lsxCode');
    });

    it('chặn gộp dưới 2 SKU (trùng id cũng tính là 1)', async () => {
      await expect(
        service.mergeItems(
          { productionInvoiceItemIds: ['20', '20'], cuttingProposalId: '1000' },
          'user-khsx',
        ),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.productionInvoice.create).not.toHaveBeenCalled();
    });

    it('LUẬT GỘP: mốc cần sắt cách nhau 7 ngày KHÔNG còn bị chặn (nghiệp vụ bỏ khung ngày 24/11)', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        mergeCandidate(20n, { materialDeadline: new Date('2026-09-01') }),
        mergeCandidate(21n, { materialDeadline: new Date('2026-09-08') }),
      ]);

      const err = (await service
        .mergeItems(
          { productionInvoiceItemIds: ['20', '21'], cuttingProposalId: '1000' },
          'user-khsx',
        )
        .catch((e: Error) => e)) as Error;
      // 24/11/2026: không còn chặn theo khung ngày (lỗi nếu có là do mock của bước sau, không phải luật gộp).
      expect(String(err?.message ?? '')).not.toContain('trong khung');
    });

    it('LUẬT GỘP: quá trần số SKU -> 400', async () => {
      prisma.systemConfig.findUniqueOrThrow.mockResolvedValue({
        solverMergeWindowDays: 3,
        solverMergeMaxSkus: 1,
      });
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        mergeCandidate(20n),
        mergeCandidate(21n, { mfgProductId: 11n }), // khác mẫu (10/12: cùng mẫu chỉ tính 1 SKU)
      ]);

      await expect(
        service.mergeItems(
          { productionInvoiceItemIds: ['20', '21'], cuttingProposalId: '1000' },
          'user-khsx',
        ),
      ).rejects.toThrow('tối đa 1 SKU');
    });

    it('chặn gộp SKU Sếp đã duyệt - phần sắt của nó đã được tính rồi', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        mergeCandidate(20n),
        mergeCandidate(21n, { prodApprovalStatus: 'APPROVED' }),
      ]);

      await expect(
        service.mergeItems(
          { productionInvoiceItemIds: ['20', '21'], cuttingProposalId: '1000' },
          'user-khsx',
        ),
      ).rejects.toThrow(ConflictException);
      expect(prisma.productionInvoice.create).not.toHaveBeenCalled();
    });

    it('chặn gộp chồng SKU đang nằm trong đợt gộp khác', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        mergeCandidate(20n),
        {
          ...piItem({ id: 21n }),
          productionInvoice: { id: 9n, code: 'PI-9', isMerged: true, deadline: null },
        },
      ]);

      await expect(
        service.mergeItems(
          { productionInvoiceItemIds: ['20', '21'], cuttingProposalId: '1000' },
          'user-khsx',
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('báo rõ id nào không tìm thấy thay vì gộp thiếu trong im lặng', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([mergeCandidate(20n)]);

      await expect(
        service.mergeItems(
          { productionInvoiceItemIds: ['20', '21'], cuttingProposalId: '1000' },
          'user-khsx',
        ),
      ).rejects.toThrow(NotFoundException);
    });

    it('KHSX để theo mặc định (solverOptions không có máy) -> PI ghi máy THỰC SỰ đã dùng; máy KHSX chọn thắng', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        mergeCandidate(20n),
        mergeCandidate(21n),
      ]);

      cuttingProposalsService.assertReadyForInvoice.mockResolvedValueOnce({
        id: 1000n,
        solverOptions: { workshopId: '3' },
        usedMachine: 'tu_dong',
      });
      await service.mergeItems(
        { productionInvoiceItemIds: ['20', '21'], cuttingProposalId: '1000' },
        'user-khsx',
      );
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- jest.Mock.calls typing
      const byDefault = prisma.productionInvoice.create.mock.calls[0][0] as {
        data: SolverOverrideColumns;
      };
      expect(byDefault.data.solverMachine).toBe('tu_dong');

      cuttingProposalsService.assertReadyForInvoice.mockResolvedValueOnce({
        id: 1000n,
        solverOptions: { workshopId: '3', solverMachine: 'laser' },
        usedMachine: 'laser',
      });
      await service.mergeItems(
        { productionInvoiceItemIds: ['20', '21'], cuttingProposalId: '1000' },
        'user-khsx',
      );
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- jest.Mock.calls typing
      const chosen = prisma.productionInvoice.create.mock.calls[1][0] as {
        data: SolverOverrideColumns;
      };
      expect(chosen.data.solverMachine).toBe('laser');
    });

    it('lưu thông số cắt KHSX đề nghị cho đợt gộp này (2026-09-14) - null hết khi không xin gì', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        mergeCandidate(20n),
        mergeCandidate(21n),
      ]);

      cuttingProposalsService.assertReadyForInvoice.mockResolvedValueOnce({
        id: 1000n,
        solverOptions: {
          workshopId: '3',
          solverMaxWastePctOverride: 5,
          solverAllowCustomLength: false,
          solverMachine: 'tu_dong',
          solverOverrideReason: 'PO-4 giao gấp',
        },
      });
      await service.mergeItems(
        { productionInvoiceItemIds: ['20', '21'], cuttingProposalId: '1000' },
        'user-khsx',
      );
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- jest.Mock.calls typing
      const created = prisma.productionInvoice.create.mock.calls[0][0] as {
        data: SolverOverrideColumns;
      };
      expect(created.data.solverMaxWastePctOverride).toBe(5);
      expect(created.data.solverAllowCustomLength).toBe(false);
      // Máy cắt KHSX chọn ở lượt tính trước được copy sang PI (2026-10-23).
      expect(created.data.solverMachine).toBe('tu_dong');
      expect(created.data.solverOverrideReason).toBe('PO-4 giao gấp');

      await service.mergeItems(
        { productionInvoiceItemIds: ['20', '21'], cuttingProposalId: '1000' },
        'user-khsx',
      );
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- jest.Mock.calls typing
      const createdNoChoice = prisma.productionInvoice.create.mock.calls[1][0] as {
        data: SolverOverrideColumns;
      };
      expect(createdNoChoice.data.solverMaxWastePctOverride).toBeNull();
      expect(createdNoChoice.data.solverAllowCustomLength).toBeNull();
      expect(createdNoChoice.data.solverMachine).toBeNull();
      expect(createdNoChoice.data.solverOverrideReason).toBeNull();
    });
  });

  describe('mergeItems - luồng "Solve trước → tạo PI" (2026-09-30)', () => {
    const mergeCandidate = (id: bigint) => ({
      ...piItem({ id }),
      productionInvoice: { id: 7n, code: 'PI-7', isMerged: false, deadline: null },
    });

    beforeEach(() => {
      prisma.productionInvoice.create.mockResolvedValue({ id: 50n });
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 2 });
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        mergeCandidate(20n),
        mergeCandidate(21n),
      ]);
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({ id: 50n, code: 'PI-50', isMerged: true, salesOrderId: null, salesOrder: null }),
      );
    });

    it('cổng phương án cắt chặn (vô nghiệm/lỗi thời/lệch tập SKU) -> KHÔNG tạo PI, KHÔNG gắn phương án', async () => {
      cuttingProposalsService.assertReadyForInvoice.mockRejectedValue(
        new ConflictException('Định mức của 1 SKU đã đổi kể từ lúc tính'),
      );

      await expect(
        service.mergeItems(
          { productionInvoiceItemIds: ['20', '21'], cuttingProposalId: '1000' },
          'user-khsx',
        ),
      ).rejects.toThrow(ConflictException);

      expect(prisma.productionInvoice.create).not.toHaveBeenCalled();
      expect(cuttingProposalsService.attachToInvoice).not.toHaveBeenCalled();
    });

    it('gắn ĐÚNG phương án đã tính vào PI vừa tạo, cùng transaction', async () => {
      await service.mergeItems(
        { productionInvoiceItemIds: ['20', '21'], cuttingProposalId: '1000' },
        'user-khsx',
      );

      expect(cuttingProposalsService.assertReadyForInvoice).toHaveBeenCalledWith('1000', [
        20n,
        21n,
      ]);
      expect(cuttingProposalsService.attachToInvoice).toHaveBeenCalledWith(prisma, 1000n, 50n);
    });
  });

  // ─── "Tiến hành cắt riêng" (2026-08-20): đúng 1 SKU chưa được gom, tạo PI thường của riêng nó ──
  describe('claimSolo', () => {
    it('tạo PI thường (không isMerged) cho đúng SKU chưa được gom, gắn productionInvoiceId', async () => {
      prisma.productionInvoiceItem.findUnique.mockResolvedValue({
        id: 20n,
        productionInvoiceId: null,
        salesOrderId: 1n,
        deliveryDeadline: new Date('2026-10-10'),
      });
      prisma.productionInvoice.create.mockResolvedValue({ id: 60n });
      prisma.productionInvoiceItem.update.mockResolvedValue({});
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({ id: 60n, code: 'PI-60', isMerged: false, salesOrderId: 1n }),
      );

      await service.claimSolo('20', { cuttingProposalId: '1000' });

      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- jest.Mock.calls typing
      const created = prisma.productionInvoice.create.mock.calls[0][0] as {
        data: { isMerged: boolean; salesOrderId: bigint | null; deadline: Date };
      };
      expect(created.data.isMerged).toBe(false);
      expect(created.data.salesOrderId).toBe(1n);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- jest.Mock.calls typing
      const updated = prisma.productionInvoiceItem.updateMany.mock.calls[0][0] as {
        where: { id: bigint; productionInvoiceId: null };
        data: { productionInvoiceId: bigint; workshopId: bigint | null };
      };
      // CS5 19/11: ghi có điều kiện "vẫn chưa gom"
      expect(updated.where).toEqual({ id: 20n, productionInvoiceId: null });
      expect(updated.data.productionInvoiceId).toBe(60n);
      // Luồng mới 08/12/2026: dòng mang sẵn xưởng của phương án (bắt buộc có); lsxCode giữ
      expect(updated.data.workshopId).toBe(3n);
      expect(updated.data).not.toHaveProperty('lsxCode');
    });

    it('chặn gọi lại cho SKU đã được gom rồi - không tạo PI mới đè lên', async () => {
      prisma.productionInvoiceItem.findUnique.mockResolvedValue({
        id: 20n,
        productionInvoiceId: 7n,
        salesOrderId: 1n,
        deliveryDeadline: null,
        mfgProduct,
      });

      await expect(service.claimSolo('20', { cuttingProposalId: '1000' })).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.productionInvoice.create).not.toHaveBeenCalled();
    });

    it('CS5 19/11: lượt tạo lệnh khác chung SKU vừa gom trước (ghi có điều kiện ra 0 dòng) -> 409, không gắn phương án', async () => {
      prisma.productionInvoiceItem.findUnique.mockResolvedValue({
        id: 20n,
        productionInvoiceId: null,
        salesOrderId: 1n,
        deliveryDeadline: null,
        mfgProduct,
      });
      prisma.productionInvoice.create.mockResolvedValue({ id: 60n });
      prisma.productionInvoiceItem.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(service.claimSolo('20', { cuttingProposalId: '1000' })).rejects.toThrow(
        /^SKU SKU-01 vừa được gom vào lệnh sản xuất khác/,
      );
      expect(cuttingProposalsService.attachToInvoice).not.toHaveBeenCalled();
    });

    it('báo 404 khi SKU không tồn tại', async () => {
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(null);

      await expect(service.claimSolo('999', { cuttingProposalId: '1000' })).rejects.toThrow(
        NotFoundException,
      );
      expect(prisma.productionInvoice.create).not.toHaveBeenCalled();
    });

    it('cắt riêng: KHSX để theo mặc định -> PI ghi máy thực sự đã dùng của lượt tính', async () => {
      prisma.productionInvoiceItem.findUnique.mockResolvedValue({
        id: 20n,
        productionInvoiceId: null,
        salesOrderId: 1n,
        deliveryDeadline: new Date('2026-10-10'),
      });
      prisma.productionInvoice.create.mockResolvedValue({ id: 60n });
      prisma.productionInvoiceItem.update.mockResolvedValue({});
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({ id: 60n, code: 'PI-60', isMerged: false, salesOrderId: 1n }),
      );
      cuttingProposalsService.assertReadyForInvoice.mockResolvedValueOnce({
        id: 1000n,
        solverOptions: { workshopId: '3' },
        usedMachine: 'tu_dong',
      });

      await service.claimSolo('20', { cuttingProposalId: '1000' });

      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- jest.Mock.calls typing
      const created = prisma.productionInvoice.create.mock.calls[0][0] as {
        data: SolverOverrideColumns;
      };
      expect(created.data.solverMachine).toBe('tu_dong');
    });

    it('lưu thông số cắt KHSX đề nghị cho SKU này (2026-09-14) - null hết khi không truyền gì', async () => {
      prisma.productionInvoiceItem.findUnique.mockResolvedValue({
        id: 20n,
        productionInvoiceId: null,
        salesOrderId: 1n,
        deliveryDeadline: new Date('2026-10-10'),
      });
      prisma.productionInvoice.create.mockResolvedValue({ id: 60n });
      prisma.productionInvoiceItem.update.mockResolvedValue({});
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({ id: 60n, code: 'PI-60', isMerged: false, salesOrderId: 1n }),
      );

      cuttingProposalsService.assertReadyForInvoice.mockResolvedValueOnce({
        id: 1000n,
        solverOptions: {
          workshopId: '3',
          solverMaxWastePctOverride: 5,
          solverAllowCustomLength: false,
          solverMachine: 'laser',
          solverOverrideReason: 'khách gấp',
        },
      });
      await service.claimSolo('20', { cuttingProposalId: '1000' });

      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- jest.Mock.calls typing
      const created = prisma.productionInvoice.create.mock.calls[0][0] as {
        data: SolverOverrideColumns;
      };
      expect(created.data.solverMaxWastePctOverride).toBe(5);
      expect(created.data.solverAllowCustomLength).toBe(false);
      expect(created.data.solverMachine).toBe('laser');
      expect(created.data.solverOverrideReason).toBe('khách gấp');

      await service.claimSolo('20', { cuttingProposalId: '1000' });
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- jest.Mock.calls typing
      const createdNoChoice = prisma.productionInvoice.create.mock.calls[1][0] as {
        data: SolverOverrideColumns;
      };
      expect(createdNoChoice.data.solverMaxWastePctOverride).toBeNull();
      expect(createdNoChoice.data.solverAllowCustomLength).toBeNull();
      expect(createdNoChoice.data.solverMachine).toBeNull();
      expect(createdNoChoice.data.solverOverrideReason).toBeNull();
    });
  });

  describe('approveBatch', () => {
    const mergedPi = (items: unknown[]) =>
      pi({ id: 50n, code: 'PI-50', isMerged: true, salesOrderId: null, salesOrder: null, items });

    it('chạy solver ĐÚNG MỘT LẦN cho cả nhóm, không phải mỗi SKU một lần', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        mergedPi([
          piItem({ id: 20n, salesOrderId: 1n, prodApprovalStatus: 'WAITING_BOSS' }),
          piItem({ id: 21n, salesOrderId: 2n, prodApprovalStatus: 'WAITING_BOSS' }),
        ]),
      );
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 2 });

      await service.approveBatch('50', 'user-boss');

      // Cốt lõi của tính năng: gộp chỉ tiết kiệm sắt khi cả nhóm vào CHUNG một bài toán.
      expect(cuttingProposalsService.requestForInvoice).toHaveBeenCalledTimes(1);
      expect(cuttingProposalsService.requestForInvoice).toHaveBeenCalledWith(50n, {
        requestedById: 'user-boss',
        onComplete: expect.any(Function) as () => void,
      });
      expect(cuttingProposalsService.requestForOrder).not.toHaveBeenCalled();
      // Mỗi SKU vẫn có lệnh sản xuất riêng của nó (Phôi/Hàn/Sơn chạy theo SKU như cũ).
      expect(productionOrdersService.createFromApproval).toHaveBeenCalledTimes(2);
      // Cùng idiom approveItem() (2026-08-24) - PI gộp giờ cũng trigger 2 đề xuất mua VTTP/tiêu
      // hao, dồn vào onComplete để chạy SAU khi đề xuất mua sắt của cả cụm tính xong.
      expect(pieceMaterialYieldPurchaseService.computeAndUpsertProposals).toHaveBeenCalledWith(
        '50',
      );
      expect(consumableMaterialPurchaseService.computeAndUpsertProposals).toHaveBeenCalledWith(
        '50',
      );
    });

    it('best-effort: vẫn duyệt cả cụm thành công dù trigger tính nhu cầu mua vật tư thành phẩm/tiêu hao lỗi', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        mergedPi([piItem({ id: 20n, salesOrderId: 1n, prodApprovalStatus: 'WAITING_BOSS' })]),
      );
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 1 });
      pieceMaterialYieldPurchaseService.computeAndUpsertProposals.mockRejectedValue(
        new Error('material chưa có Kho'),
      );
      consumableMaterialPurchaseService.computeAndUpsertProposals.mockRejectedValue(
        new Error('material chưa có Kho'),
      );

      await service.approveBatch('50', 'user-boss');

      expect(cuttingProposalsService.requestForInvoice).toHaveBeenCalledTimes(1);
    });

    it('kiểm định mức của MỌI SKU trước khi ghi gì - thiếu 1 cái là dừng cả cụm', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        mergedPi([
          piItem({ id: 20n, prodApprovalStatus: 'WAITING_BOSS' }),
          piItem({ id: 21n, prodApprovalStatus: 'WAITING_BOSS' }),
        ]),
      );
      productionOrdersService.assertActiveBomRevisionExists
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new ConflictException('thiếu định mức'));

      await expect(service.approveBatch('50', 'user-boss')).rejects.toThrow(ConflictException);
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
      expect(cuttingProposalsService.requestForInvoice).not.toHaveBeenCalled();
    });

    it('từ chối duyệt cụm trên PI thường - PI thường duyệt theo từng SKU', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({ items: [piItem({ prodApprovalStatus: 'WAITING_BOSS' })] }),
      );

      await expect(service.approveBatch('7', 'user-boss')).rejects.toThrow(ConflictException);
    });

    // (Đính chính 2026-08-29, audit độc lập 28/08 mục Nghiêm trọng #3) trước đây updateMany() ghi
    // vô điều kiện theo productionInvoiceId - không chặn được rejectBatch() xoá PI + ghi đè REJECTED
    // đúng lúc request duyệt này đang chạy: 1 item bị "duyệt" xong dù PI cha đã không còn tồn tại.
    it('CHẶN (409) nếu 1 item đã bị rejectBatch() ghi đè trong lúc đang duyệt cả cụm', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          id: 50n,
          code: 'PI-50',
          isMerged: true,
          items: [
            piItem({ id: 20n, prodApprovalStatus: 'WAITING_BOSS' }),
            piItem({ id: 21n, prodApprovalStatus: 'WAITING_BOSS' }),
          ],
        }),
      );
      // Chỉ 1/2 dòng còn khớp WAITING_BOSS lúc updateMany chạy - dòng kia vừa bị rejectBatch()
      // ghi REJECTED.
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 1 });

      await expect(service.approveBatch('50', 'user-boss')).rejects.toThrow(ConflictException);
      expect(productionOrdersService.createFromApproval).not.toHaveBeenCalled();
      expect(cuttingProposalsService.requestForInvoice).not.toHaveBeenCalled();
    });
  });

  // ─── Luồng "Solve trước → tạo PI" (2026-09-30): PI đã có phương án cắt tính sẵn ──────────────
  describe('duyệt/từ chối PI có phương án cắt tính sẵn', () => {
    const preSolved = { id: 1000n, status: 'DRAFT' };

    beforeEach(() => {
      cuttingProposalsService.findPreSolvedForInvoice.mockResolvedValue(preSolved);
      cuttingProposalsService.assertReadyForApproval.mockResolvedValue({
        revisionByItemId: new Map<bigint, bigint>([[20n, 555n]]),
      });
    });

    it('approveItem: duyệt ĐÚNG phương án có sẵn, KHÔNG chạy solver, PO ghim revision đã tính', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );
      prisma.productionInvoiceItem.count.mockResolvedValue(0);

      await service.approveItem('7', '20', 'user-boss');

      // Cổng kiểm phương án chạy TRƯỚC khi ghi APPROVED (thay cho kiểm BOM active).
      expect(cuttingProposalsService.assertReadyForApproval).toHaveBeenCalledWith(1000n, 7n);
      expect(productionOrdersService.assertActiveBomRevisionExists).not.toHaveBeenCalled();
      expect(productionOrdersService.createFromApproval).toHaveBeenCalledWith(20n, 2n, 10, 555n);
      expect(cuttingProposalsService.approve).toHaveBeenCalledWith('1000', 'user-boss');
      expect(cuttingProposalsService.requestForOrder).not.toHaveBeenCalled();
      // 2 nguồn đề xuất mua còn lại vẫn chạy sau đó.
      expect(pieceMaterialYieldPurchaseService.computeAndUpsertProposals).toHaveBeenCalledWith('7');
      expect(consumableMaterialPurchaseService.computeAndUpsertProposals).toHaveBeenCalledWith('7');
      // Phú Tài 14/12/2026: sắt đã giữ xong -> nhắc chuyển sang xưởng gia công ngoài (WorkshopMoveService tự bỏ qua lệnh thường),
      // chạy SAU khi phương án được duyệt (giữ chỗ) chứ không trước.
      expect(workshopMove.notifyOutsourceMovesNeeded).toHaveBeenCalledWith(7n);
      expect(workshopMove.notifyOutsourceMovesNeeded.mock.invocationCallOrder[0]).toBeGreaterThan(
        cuttingProposalsService.approve.mock.invocationCallOrder[0],
      );
    });

    // Rà soát 18/12 mục 3 (21/12): cổng cây lẻ có khoá chạy trong cùng transaction ghi APPROVED.
    it('approveItem: cổng cây lẻ có khoá chạy trước khi ghi APPROVED, cùng transaction', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );
      prisma.productionInvoiceItem.count.mockResolvedValue(0);

      await service.approveItem('7', '20', 'user-boss');

      expect(cuttingProposalsService.assertPreSolvedOddBarsInTx).toHaveBeenCalledWith(
        prisma,
        1000n,
        7n,
      );
      expect(
        cuttingProposalsService.assertPreSolvedOddBarsInTx.mock.invocationCallOrder[0],
      ).toBeLessThan(prisma.productionInvoiceItem.updateMany.mock.invocationCallOrder[0]);
    });

    // 30/12: approve() khoá ô đoạn trước, tồn sắt sau; cổng khoá ngược thứ tự là chờ chéo.
    it('approveItem: cổng đoạn dư chạy trước cổng cây lẻ; thiếu đoạn -> 409, không ghi APPROVED', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );
      prisma.productionInvoiceItem.count.mockResolvedValue(0);
      const gate = cuttingProposalsService.assertPreSolvedSegmentsInTx;

      await service.approveItem('7', '20', 'user-boss');
      expect(gate).toHaveBeenCalledWith(prisma, 1000n);
      expect(gate.mock.invocationCallOrder[0]).toBeLessThan(
        cuttingProposalsService.assertPreSolvedOddBarsInTx.mock.invocationCallOrder[0],
      );

      prisma.productionInvoiceItem.updateMany.mockClear();
      cuttingProposalsService.approve.mockClear();
      gate.mockRejectedValueOnce(new ConflictException('nháp dùng 30, nay còn 10'));
      await expect(service.approveItem('7', '20', 'user-boss')).rejects.toThrow(ConflictException);
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
      expect(cuttingProposalsService.approve).not.toHaveBeenCalled();
    });

    it('approveItem: cây lẻ vừa bị lệnh khác duyệt lấy -> 409, không ghi APPROVED / không tạo PO', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );
      cuttingProposalsService.assertPreSolvedOddBarsInTx.mockRejectedValue(
        new ConflictException('SAT-001 cây lẻ 6200 mm: nháp dùng 1 cây, kho còn 0 cây'),
      );

      await expect(service.approveItem('7', '20', 'user-boss')).rejects.toThrow(ConflictException);

      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
      expect(productionOrdersService.createFromApproval).not.toHaveBeenCalled();
      expect(cuttingProposalsService.approve).not.toHaveBeenCalled();
    });

    it('approveItem: phương án lỗi thời -> 409 TRƯỚC khi ghi APPROVED/tạo PO', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );
      cuttingProposalsService.assertReadyForApproval.mockRejectedValue(
        new ConflictException('Định mức đã đổi kể từ lúc tính'),
      );

      await expect(service.approveItem('7', '20', 'user-boss')).rejects.toThrow(ConflictException);

      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
      expect(productionOrdersService.createFromApproval).not.toHaveBeenCalled();
      expect(cuttingProposalsService.approve).not.toHaveBeenCalled();
    });

    it('approveItem: duyệt phương án lỗi -> vẫn duyệt SKU + vẫn tính 2 nguồn mua còn lại (best-effort)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );
      prisma.productionInvoiceItem.count.mockResolvedValue(0);
      cuttingProposalsService.approve.mockRejectedValue(new Error('kho lỗi'));

      await expect(service.approveItem('7', '20', 'user-boss')).resolves.toBeDefined();

      expect(consumableMaterialPurchaseService.computeAndUpsertProposals).toHaveBeenCalledWith('7');
    });

    it('approveBatch: cả cụm duyệt 1 phương án duy nhất, KHÔNG gọi requestForInvoice', async () => {
      cuttingProposalsService.assertReadyForApproval.mockResolvedValue({
        revisionByItemId: new Map<bigint, bigint>([
          [20n, 555n],
          [21n, 556n],
        ]),
      });
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          id: 50n,
          code: 'PI-50',
          isMerged: true,
          salesOrderId: null,
          salesOrder: null,
          items: [
            piItem({ id: 20n, mfgProductId: 2n, prodApprovalStatus: 'WAITING_BOSS' }),
            piItem({ id: 21n, mfgProductId: 3n, prodApprovalStatus: 'WAITING_BOSS' }),
          ],
        }),
      );
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 2 });
      cuttingProposalsService.findPreSolvedForInvoice.mockResolvedValue(preSolved);

      await service.approveBatch('50', 'user-boss');

      expect(cuttingProposalsService.assertReadyForApproval).toHaveBeenCalledWith(1000n, 50n);
      // Rà soát 18/12 mục 3: cổng cây lẻ có khoá trong transaction ghi APPROVED cả cụm.
      expect(cuttingProposalsService.assertPreSolvedOddBarsInTx).toHaveBeenCalledWith(
        prisma,
        1000n,
        50n,
      );
      expect(productionOrdersService.createFromApproval).toHaveBeenCalledWith(20n, 2n, 10, 555n);
      expect(productionOrdersService.createFromApproval).toHaveBeenCalledWith(21n, 3n, 10, 556n);
      expect(cuttingProposalsService.approve).toHaveBeenCalledTimes(1);
      expect(cuttingProposalsService.approve).toHaveBeenCalledWith('1000', 'user-boss');
      expect(cuttingProposalsService.requestForInvoice).not.toHaveBeenCalled();
    });

    it('retryProductionOrder: PO đã có nhưng phương án còn DRAFT -> duyệt lại phương án, không giải lại', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'APPROVED' }),
      );
      prisma.productionOrder.findUnique.mockResolvedValue({ id: 99n, poNumber: 'PO-1-1' });

      await service.retryProductionOrder('7', '20', 'admin-1');

      expect(cuttingProposalsService.approve).toHaveBeenCalledWith('1000', 'admin-1');
      expect(productionOrdersService.createFromApproval).not.toHaveBeenCalled();
      expect(cuttingProposalsService.requestForOrder).not.toHaveBeenCalled();
    });

    it('rejectBatch: gỡ phương án khỏi PI TRƯỚC khi xoá PI (FK)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          id: 50n,
          code: 'PI-50',
          isMerged: true,
          salesOrderId: null,
          salesOrder: null,
          items: [
            piItem({ id: 20n, prodApprovalStatus: 'WAITING_BOSS' }),
            piItem({ id: 21n, prodApprovalStatus: 'WAITING_BOSS' }),
          ],
        }),
      );
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 2 });
      const order: string[] = [];
      cuttingProposalsService.releaseForInvoice.mockImplementation(() => {
        order.push('release');
        return Promise.resolve();
      });
      prisma.productionInvoice.delete.mockImplementation(() => {
        order.push('delete');
        return Promise.resolve({});
      });

      await service.rejectBatch('50', 'Hạn quá gấp', 'user-boss');

      expect(cuttingProposalsService.releaseForInvoice).toHaveBeenCalledWith(prisma, 50n, {
        reason: 'Sếp từ chối: Hạn quá gấp',
        actorUserId: 'user-boss',
      });
      expect(order).toEqual(['release', 'delete']);
    });
  });

  describe('rejectBatch', () => {
    const mergedPi = (items: unknown[]) =>
      pi({ id: 50n, code: 'PI-50', isMerged: true, salesOrderId: null, salesOrder: null, items });

    it('trả SKU về trạng thái chưa gom (productionInvoiceId=null) kèm lý do rồi xoá đợt gộp', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        mergedPi([
          piItem({ id: 20n, salesOrderId: 1n, prodApprovalStatus: 'WAITING_BOSS' }),
          piItem({ id: 21n, salesOrderId: 2n, prodApprovalStatus: 'WAITING_BOSS' }),
        ]),
      );
      // updateMany lọc kèm WAITING_BOSS cho CẢ 2 item cùng lúc (race-guard) - 2 = itemIds.length.
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 2 });

      const result = await service.rejectBatch('50', 'Hạn quá gấp', 'user-boss');

      expect(prisma.productionInvoiceItem.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [20n, 21n] }, prodApprovalStatus: 'WAITING_BOSS' },
        data: expect.objectContaining({
          productionInvoiceId: null,
          prodApprovalStatus: 'REJECTED',
          rejectReason: 'Hạn quá gấp',
          decidedById: 'user-boss',
        }) as unknown,
      });
      expect(prisma.productionInvoice.delete).toHaveBeenCalledWith({ where: { id: 50n } });
      expect(result.movedItemIds).toEqual(['20', '21']);
    });

    // (Đính chính 2026-08-29, audit độc lập 28/08 mục Nghiêm trọng #3) trước đây vòng lặp update()
    // KHÔNG ĐIỀU KIỆN theo id không chặn được approveBatch() ghi APPROVED xong đúng lúc request này
    // đang chạy - rejectBatch() vẫn ghi đè REJECTED + xoá PI, để lại ProductionOrder mồ côi.
    it('CHẶN (409, rollback) nếu 1 item đã bị approveBatch() ghi APPROVED trong lúc đang từ chối cả cụm', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        mergedPi([
          piItem({ id: 20n, prodApprovalStatus: 'WAITING_BOSS' }),
          piItem({ id: 21n, prodApprovalStatus: 'WAITING_BOSS' }),
        ]),
      );
      // Chỉ 1/2 dòng còn khớp WAITING_BOSS lúc updateMany chạy - dòng kia vừa bị approveBatch()
      // ghi APPROVED.
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 1 });

      await expect(service.rejectBatch('50', 'Hạn quá gấp', 'user-boss')).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.productionInvoice.delete).not.toHaveBeenCalled();
    });

    it('không xoá được đợt đã có SKU duyệt - lệnh sản xuất đã sinh, xoá sẽ để lại rác', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        mergedPi([
          piItem({ id: 20n, prodApprovalStatus: 'APPROVED' }),
          piItem({ id: 21n, prodApprovalStatus: 'WAITING_BOSS' }),
        ]),
      );

      await expect(service.rejectBatch('50', 'lý do', 'user-boss')).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.productionInvoice.delete).not.toHaveBeenCalled();
    });
  });

  // Gửi cả phiếu 1 lần (2026-08-18) - bù chỗ lệch: Sếp đã có approveBatch/rejectBatch từ trước,
  // KHSX/QLSX thì vẫn phải mở hộp thoại chọn lại từng SKU dù PI gộp có nhiều SKU.
  describe('sendBatchToBoss', () => {
    it('gửi mọi SKU đang chờ QLSX lên Sếp với CHUNG 1 kho thành phẩm', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          items: [
            piItem({ id: 20n, prodApprovalStatus: 'WAITING_QLSX' }),
            piItem({ id: 21n, prodApprovalStatus: 'WAITING_QLSX' }),
            piItem({ id: 22n, prodApprovalStatus: null }), // chưa tới lượt -> BỎ QUA
          ],
        }),
      );
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 2 });

      await service.sendBatchToBoss('7', 'thanh-pham', 'Kho thành phẩm', '3', 'user-qlsx');

      expect(prisma.productionInvoiceItem.updateMany).toHaveBeenCalledWith({
        where: {
          prodApprovalStatus: 'WAITING_QLSX',
          OR: [
            { id: 20n, workshopId: null },
            { id: 21n, workshopId: null },
          ],
        },
        data: expect.objectContaining({
          prodApprovalStatus: 'WAITING_BOSS',
          warehouseCode: 'thanh-pham',
          warehouseName: 'Kho thành phẩm',
          workshopId: 3n,
          qlsxById: 'user-qlsx',
        }) as unknown,
      });
      expect(prisma.auditLog.create).toHaveBeenCalledTimes(2);
    });

    it('đổi xưởng / xử lý chồng (updateMany ghi thiếu dòng) -> 409 cả lượt, không audit, không thông báo', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          items: [
            piItem({ id: 20n, prodApprovalStatus: 'WAITING_QLSX' }),
            piItem({ id: 21n, prodApprovalStatus: 'WAITING_QLSX' }),
          ],
        }),
      );
      // tx RIÊNG (không phải prisma): giữ bất biến "ghi trong transaction, đếm thiếu thì huỷ cả lượt" - gỡ $transaction thì test đỏ.
      const txUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
      prisma.$transaction.mockImplementationOnce((cb: (tx: unknown) => unknown) =>
        Promise.resolve(cb({ productionInvoiceItem: { updateMany: txUpdateMany } })),
      );

      const err: unknown = await service
        .sendBatchToBoss('7', 'thanh-pham', 'Kho thành phẩm', '3', 'user-qlsx')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as Error).message).toMatch(
        /Lệnh .* vừa thay đổi \(đổi xưởng hoặc đã được xử lý\) trong lúc gửi Sếp - tải lại trang rồi thử lại/,
      );
      expect(txUpdateMany).toHaveBeenCalledTimes(1);
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
      expect(notificationsService.emit).not.toHaveBeenCalled();
    });

    it('ném ConflictException khi không SKU nào đang chờ QLSX', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({ items: [piItem({ prodApprovalStatus: 'WAITING_BOSS' })] }),
      );

      await expect(
        service.sendBatchToBoss('7', 'thanh-pham', 'Kho thành phẩm', '3', 'user-qlsx'),
      ).rejects.toThrow(ConflictException);
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('Luồng mới 08/12/2026: sendBatchToBossByPlanner (KHSX gửi thẳng Sếp)', () => {
    it('SKU chưa gửi / bị trả lại / kẹt chờ QLSX -> WAITING_BOSS 1 lượt, xưởng lấy từ dòng lệnh, kho TP chung', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          items: [
            piItem({ id: 20n, prodApprovalStatus: null, workshopId: 3n }),
            piItem({ id: 21n, prodApprovalStatus: 'REJECTED', workshopId: 3n }),
            piItem({ id: 22n, prodApprovalStatus: 'WAITING_QLSX', workshopId: 3n }),
            piItem({ id: 23n, prodApprovalStatus: 'APPROVED', workshopId: 3n }), // bỏ qua
          ],
        }),
      );
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 3 });

      await service.sendBatchToBossByPlanner(
        '7',
        'thanh-pham',
        'Kho thành phẩm',
        undefined,
        'user-khsx',
      );

      expect(prisma.productionInvoiceItem.updateMany).toHaveBeenCalledWith({
        where: {
          productionInvoiceId: 7n,
          OR: [
            { id: 20n, workshopId: 3n, prodApprovalStatus: null },
            { id: 21n, workshopId: 3n, prodApprovalStatus: 'REJECTED' },
            { id: 22n, workshopId: 3n, prodApprovalStatus: 'WAITING_QLSX' },
          ],
        },
        data: expect.objectContaining({
          prodApprovalStatus: 'WAITING_BOSS',
          warehouseCode: 'thanh-pham',
          warehouseName: 'Kho thành phẩm',
          workshopId: 3n,
          requestedById: 'user-khsx',
          qlsxById: 'user-khsx',
          rejectReason: null,
        }) as unknown,
      });
      expect(prisma.auditLog.create).toHaveBeenCalledTimes(3);
      expect(notificationsService.emit).toHaveBeenCalledWith('PI_SENT_TO_BOSS', expect.anything());
    });

    it('gửi xưởng khác xưởng lệnh đang giữ -> 400, không ghi', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({ items: [piItem({ id: 20n, prodApprovalStatus: null, workshopId: 3n })] }),
      );
      await expect(
        service.sendBatchToBossByPlanner('7', 'tp', 'Kho TP', '4', 'user-khsx'),
      ).rejects.toThrow(/Không đổi xưởng lúc gửi Sếp/);
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
    });

    it('lệnh chưa có xưởng và không gửi xưởng -> 400 bảo chọn xưởng cho phương án', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({ items: [piItem({ id: 20n, prodApprovalStatus: null, workshopId: null })] }),
      );
      await expect(
        service.sendBatchToBossByPlanner('7', 'tp', 'Kho TP', undefined, 'user-khsx'),
      ).rejects.toThrow(/chưa có xưởng/);
    });

    describe('Phú An nhập bảng cắt từ tool, Phước An ERP tự tính', () => {
      beforeEach(onlyPhuAnImports);
      const send = (workshopId?: string) =>
        service.sendBatchToBossByPlanner('7', 'tp', 'Kho TP', workshopId, 'user-khsx');
      const heldAt = (workshopId: bigint | null) =>
        prisma.productionInvoice.findUnique.mockResolvedValue(
          pi({ items: [piItem({ id: 20n, prodApprovalStatus: null, workshopId })] }),
        );

      it.each([
        ['Phú An', '1', 2n, 'bấm "Trả lệnh về" rồi thống kê Phôi nhập lại bảng cắt'],
        ['Phước An', '2', 1n, 'nhờ QLSX tính lại phương án'],
      ])('muốn sang %s: chỉ việc theo xưởng mới', async (_name, to, held, hint) => {
        heldAt(held);
        await expect(send(to)).rejects.toThrow(hint);
      });

      it.each([
        ['Phú An', '1', 'thống kê Phôi nhập lại bảng cắt ở mục "Nhập bảng cắt" cho xưởng mới'],
        ['Phước An', '2', 'tính lại ở "Tối ưu cắt sắt" với xưởng mới'],
      ])(
        'lệnh chưa có xưởng, gửi %s khác xưởng của phương án: chỉ việc theo xưởng mới',
        async (_name, to, hint) => {
          heldAt(null);
          prisma.cuttingProposal.findFirst.mockResolvedValue({
            source: 'SOLVER',
            solverOptions: { workshopId: to === '1' ? '2' : '1' },
          });
          await expect(send(to)).rejects.toThrow(hint);
        },
      );

      it.each([
        ['bảng nhập từ tool', 'IMPORT', 'thống kê Phôi nhập lại bảng cắt'],
        ['phương án ERP tính', 'SOLVER', 'Tính lại theo xưởng'],
      ])('lệnh và phương án chưa có xưởng: chỉ việc theo %s', async (_name, source, hint) => {
        heldAt(null);
        prisma.cuttingProposal.findFirst.mockResolvedValue({ source, solverOptions: {} });
        await expect(send()).rejects.toThrow(hint);
      });
    });

    it('thiếu số LSX -> 400 liệt kê SKU', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          items: [piItem({ id: 20n, prodApprovalStatus: null, workshopId: 3n, lsxCode: null })],
        }),
      );
      await expect(
        service.sendBatchToBossByPlanner('7', 'tp', 'Kho TP', undefined, 'user-khsx'),
      ).rejects.toThrow(/Chưa nhập số LSX/);
    });

    it('tồn đã đổi từ lúc tính nháp -> chặn trước khi ghi', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({ items: [piItem({ id: 20n, prodApprovalStatus: null, workshopId: 3n })] }),
      );
      cuttingProposalsService.findPreSolvedForInvoice.mockResolvedValue({
        id: 1000n,
        status: 'DRAFT',
      });
      cuttingProposalsService.assertPreSolvedStockStillAvailable.mockRejectedValueOnce(
        new ConflictException('tồn đổi'),
      );
      await expect(
        service.sendBatchToBossByPlanner('7', 'tp', 'Kho TP', undefined, 'user-khsx'),
      ).rejects.toThrow('tồn đổi');
      expect(cuttingProposalsService.assertPreSolvedStockStillAvailable).toHaveBeenCalledWith(
        1000n,
        7n,
        3n,
      );
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('Luồng mới 08/12/2026: returnUnsentByPlanner (KHSX trả lệnh chưa gửi Sếp về)', () => {
    it('SKU chưa gửi / bị trả lại / kẹt chờ QLSX -> về "chưa gom" kèm lý do, gỡ phương án, xoá lệnh, đóng tin chờ QLSX', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          items: [
            piItem({ id: 20n, prodApprovalStatus: null }),
            piItem({ id: 21n, prodApprovalStatus: 'REJECTED' }),
            piItem({ id: 22n, prodApprovalStatus: 'WAITING_QLSX' }),
          ],
        }),
      );
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 3 });
      prisma.productionInvoiceItem.count.mockResolvedValue(0);

      const result = await service.returnUnsentByPlanner('7', 'Tồn đổi', 'user-khsx');

      expect(prisma.productionInvoiceItem.updateMany).toHaveBeenCalledWith({
        where: {
          productionInvoiceId: 7n,
          OR: [
            { id: 20n, prodApprovalStatus: null },
            { id: 21n, prodApprovalStatus: 'REJECTED' },
            { id: 22n, prodApprovalStatus: 'WAITING_QLSX' },
          ],
        },
        data: expect.objectContaining({
          productionInvoiceId: null,
          prodApprovalStatus: 'REJECTED',
          rejectReason: 'Tồn đổi',
          decidedById: 'user-khsx',
        }) as unknown,
      });
      expect(cuttingProposalsService.releaseForInvoice).toHaveBeenCalledWith(prisma, 7n, {
        reason: 'KHSX trả lệnh: Tồn đổi',
        actorUserId: 'user-khsx',
      });
      expect(prisma.productionInvoice.delete).toHaveBeenCalledWith({ where: { id: 7n } });
      expect(notificationsService.resolve).toHaveBeenCalledWith(
        expect.objectContaining({ entityId: '7', types: ['PI_SENT_TO_QLSX'] }),
      );
      expect(result.movedItemIds).toEqual(['20', '21', '22']);
    });

    it('CHẶN khi lệnh có SKU đã gửi Sếp / đã duyệt - không ghi gì', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          items: [
            piItem({ id: 20n, prodApprovalStatus: null }),
            piItem({ id: 21n, prodApprovalStatus: 'WAITING_BOSS' }),
          ],
        }),
      );
      await expect(service.returnUnsentByPlanner('7', 'lý do', 'user-khsx')).rejects.toThrow(
        /đã gửi Sếp hoặc đã duyệt/,
      );
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
      expect(prisma.productionInvoice.delete).not.toHaveBeenCalled();
    });

    it('CHẶN (409, rollback) khi 1 yêu cầu khác vừa đổi trạng thái 1 SKU', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          items: [
            piItem({ id: 20n, prodApprovalStatus: null }),
            piItem({ id: 21n, prodApprovalStatus: null }),
          ],
        }),
      );
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 1 });
      prisma.productionInvoiceItem.count.mockResolvedValue(1);
      await expect(service.returnUnsentByPlanner('7', 'lý do', 'user-khsx')).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.productionInvoice.delete).not.toHaveBeenCalled();
    });
  });

  describe('sendItemToBoss', () => {
    it('Tính cắt nháp câu 4 (07/12/2026): phương án nháp còn DRAFT mà tồn đã đổi -> chặn, KHÔNG chuyển WAITING_BOSS; kiểm theo xưởng QLSX chọn', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_QLSX' }),
      );
      cuttingProposalsService.findPreSolvedForInvoice.mockResolvedValue({
        id: 70n,
        status: 'DRAFT',
      });
      cuttingProposalsService.assertPreSolvedStockStillAvailable.mockRejectedValueOnce(
        new ConflictException('Tồn kho đã thay đổi từ lúc tính cắt nháp'),
      );

      await expect(
        service.sendItemToBoss('7', '20', 'thanh-pham-2', 'Kho Thành phẩm 2', '3', 'user-qlsx'),
      ).rejects.toThrow(/Tồn kho đã thay đổi/);
      expect(cuttingProposalsService.assertPreSolvedStockStillAvailable).toHaveBeenCalledWith(
        70n,
        7n,
        3n,
      );
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
    });

    it('Tính cắt nháp: phương án nháp đã APPROVED (hoặc không có) -> không kiểm tồn', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_QLSX' }),
      );
      cuttingProposalsService.findPreSolvedForInvoice.mockResolvedValue({
        id: 70n,
        status: 'APPROVED',
      });
      await service
        .sendItemToBoss('7', '20', 'thanh-pham-2', 'Kho Thành phẩm 2', '3', 'user-qlsx')
        .catch(() => undefined);
      expect(cuttingProposalsService.assertPreSolvedStockStillAvailable).not.toHaveBeenCalled();
    });

    it('rejects when the item is not WAITING_QLSX', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: null }),
      );

      await expect(
        service.sendItemToBoss('7', '20', 'thanh-pham-2', 'Kho Thành phẩm 2', '3', 'user-qlsx'),
      ).rejects.toThrow(ConflictException);
    });

    it('records the chosen warehouse scope/name and moves to WAITING_BOSS', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      // Lần 1 = đọc trước khi ghi, lần 2 = đọc lại sau khi ghi (khối workshop phải là xưởng MỚI).
      prisma.productionInvoiceItem.findUnique
        .mockResolvedValueOnce(piItem({ prodApprovalStatus: 'WAITING_QLSX' }))
        .mockResolvedValueOnce(
          piItem({
            prodApprovalStatus: 'WAITING_BOSS',
            warehouseCode: 'thanh-pham-2',
            warehouseName: 'Kho Thành phẩm 2',
            workshopId: 3n,
            workshop: workshopPA,
          }),
        );

      const result = await service.sendItemToBoss(
        '7',
        '20',
        'thanh-pham-2',
        'Kho Thành phẩm 2',
        '3',
        'user-qlsx',
      );
      expect(result.prodApprovalStatus).toBe('WAITING_BOSS');
      expect(result.warehouseCode).toBe('thanh-pham-2');
      expect(result.workshop).toEqual({ id: '3', code: 'PA', name: 'Phú An' });
      expect(prisma.productionInvoiceItem.updateMany).toHaveBeenCalledWith({
        where: { id: 20n, prodApprovalStatus: 'WAITING_QLSX', workshopId: null },
        data: expect.objectContaining({ workshopId: 3n }) as unknown,
      });
      /* eslint-disable @typescript-eslint/no-unsafe-assignment -- jest matcher typing */
      expect(prisma.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          newValue: expect.objectContaining({ workshopId: '3' }),
        }),
      });
      /* eslint-enable @typescript-eslint/no-unsafe-assignment */
    });

    it('rejects with ConflictException when another request already moved the item away from WAITING_QLSX (race guard)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_QLSX' }),
      );
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.sendItemToBoss('7', '20', 'thanh-pham-2', 'Kho Thành phẩm 2', '3', 'user-qlsx'),
      ).rejects.toThrow(ConflictException);
    });

    it('KHSX vừa đổi xưởng chồng lúc gửi Sếp (updateMany count 0) -> 409 nêu mã lệnh, không audit, không thông báo', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_QLSX', workshopId: 3n, workshop: workshopPA }),
      );
      prisma.workshop.findUnique.mockResolvedValue(workshopPA);
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.sendItemToBoss('7', '20', 'tp', 'Kho', '3', 'user-qlsx'),
      ).rejects.toThrow(
        /Lệnh .* vừa thay đổi \(đổi xưởng hoặc đã được xử lý\) trong lúc gửi Sếp - tải lại trang rồi thử lại/,
      );
      // So workshopId lúc đọc (3n) để không ghi đè xưởng mới.
      expect(prisma.productionInvoiceItem.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 20n, prodApprovalStatus: 'WAITING_QLSX', workshopId: 3n },
        }),
      );
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
      expect(notificationsService.emit).not.toHaveBeenCalled();
    });
  });

  // ─── Phần A – Đợt 3 (YC10): tự lưu ngày đề xuất lúc gửi QLSX + báo KHSX khi xưởng đổi số ngày ───
  // Luồng mới 08/12/2026: tự lưu mốc chạy lúc KHSX gửi Sếp (sendBatchToBossByPlanner) - test gọi thẳng hàm dùng chung.
  describe('tự lưu ngày đề xuất khi KHSX gửi lệnh (Phần A – Đợt 3, Q2)', () => {
    const autofill = async () => {
      const svc = service as unknown as {
        findOneOrThrow(id: string): Promise<{ id: bigint }>;
        findItemOrThrow(piId: bigint, itemId: string): Promise<unknown>;
        autofillSuggestedDeadlines(pi: unknown, items: unknown[]): Promise<number>;
      };
      const p = await svc.findOneOrThrow('7');
      return svc.autofillSuggestedDeadlines(p, [await svc.findItemOrThrow(p.id, '20')]);
    };
    const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
    const mfg240 = { ...mfgProduct, loadCont: 80 };
    // 240 bộ, load 80 = 3 cont; 1,3 cont/ngày -> X = Xđg = 3. FRAME đã lưu 13/11 -> N = 13/11 - (3+1) = 09/11.
    const item240 = (o: Record<string, unknown> = {}) =>
      piItem({
        quantity: 240,
        mfgProduct: mfg240,
        stages: [{ stageType: 'FRAME', deadline: day('2026-11-13') }],
        ...o,
      });
    const upserts = () =>
      (
        prisma.productionInvoiceItemStage.upsert.mock.calls as [
          {
            where: { productionInvoiceItemId_stageType: { productionInvoiceItemId: bigint } };
            create: { productionInvoiceItemId: bigint; stageType: string; deadline: Date };
            update: object;
          },
        ][]
      ).map((c) => c[0]);
    const createdStages = (itemId?: bigint) =>
      Object.fromEntries(
        upserts()
          .filter((u) => itemId === undefined || u.create.productionInvoiceItemId === itemId)
          .map((u) => [u.create.stageType, u.create.deadline.toISOString().slice(0, 10)]),
      );

    beforeEach(() => {
      prisma.systemConfig.findUniqueOrThrow.mockResolvedValue({
        solverMergeWindowDays: 3,
        solverMergeMaxSkus: 5,
        lsxPrefixes: [],
        capacityContPerDay: { toNumber: () => 1.3 },
        daysPerContPhuocAn: 4,
      });
    });

    it('ghi MỌI mốc còn trống đúng công thức, KHÔNG ghi đè mốc đã có (FRAME), KHÔNG đụng deliveryDeadline', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(item240());

      await autofill();

      expect(prisma.productionInvoiceItem.update).toHaveBeenCalledTimes(1);
      expect(prisma.productionInvoiceItem.update).toHaveBeenCalledWith({
        where: { id: 20n },
        data: {
          materialDeadline: day('2026-11-08'),
          // 04/12/2026: M3 = M4 − 1 (trước đây − 7 → 16/11).
          finishedMaterialDeadline: day('2026-11-22'),
        },
      });
      expect(createdStages()).toEqual({
        PHOI_START: '2026-11-09',
        FRAME_PHOI: '2026-11-11',
        FRAME_HAN: '2026-11-12',
        FRAME_SON: '2026-11-13',
        // FRAME đã có (13/11) -> không ghi lại
        WEAVING: '2026-11-21',
        TRANSFER_CHECK: '2026-11-22',
        PACKAGING_START: '2026-11-23',
        PACKAGING: '2026-11-25',
      });
      // upsert luôn update: {} -> không bao giờ ghi đè mốc vừa có người đặt giữa chừng
      expect(upserts().every((u) => Object.keys(u.update).length === 0)).toBe(true);
      const updateData = (
        prisma.productionInvoiceItem.update.mock.calls as [{ data: Record<string, unknown> }][]
      )[0][0].data;
      expect(updateData).not.toHaveProperty('deliveryDeadline');
      // Audit riêng cho lần tự lưu, kèm nguồn; KHÔNG báo ai.
      expect(prisma.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          tableName: 'ProductionInvoiceItem',
          recordId: '20',
          oldValue: expect.objectContaining({ materialDeadline: null }) as unknown,
          newValue: expect.objectContaining({
            source: 'AUTO_FILL_ON_SEND_QLSX',
            materialDeadline: '2026-11-08T00:00:00.000Z',
            'stage.PHOI_START': '2026-11-09T00:00:00.000Z',
          }) as unknown,
        }) as unknown,
      });
      expect(notificationsService.emit).not.toHaveBeenCalledWith(
        'PI_ITEM_DEADLINE_CHANGED',
        expect.anything(),
      );
    });

    it('mốc đã có thì GIỮ NGUYÊN: chỉ ghi các mốc còn trống, N lấy từ PHOI_START đã lưu', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        item240({
          materialDeadline: day('2026-11-01'),
          stages: [
            { stageType: 'PHOI_START', deadline: day('2026-11-10') },
            { stageType: 'WEAVING', deadline: day('2026-11-30') },
          ],
        }),
      );

      await autofill();

      // N = 10/11: M3 = (N+14) - 1 = 23/11 (04/12/2026, trước đây - 7); M1 đã có nên KHÔNG có trong data.
      expect(prisma.productionInvoiceItem.update).toHaveBeenCalledWith({
        where: { id: 20n },
        data: { finishedMaterialDeadline: day('2026-11-23') },
      });
      const created = createdStages();
      expect(created).not.toHaveProperty('PHOI_START');
      expect(created).not.toHaveProperty('WEAVING');
      expect(created.FRAME_PHOI).toBe('2026-11-12');
      expect(created.FRAME).toBe('2026-11-14');
      expect(created.TRANSFER_CHECK).toBe('2026-11-23');
    });

    it('dòng chưa có load cont: X = 1 (Phôi = Hàn = Sơn mỗi công đoạn 1 ngày)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        item240({ mfgProduct: { ...mfgProduct, loadCont: null } }),
      );

      await autofill();

      // FRAME 13/11, X = 1 -> N = 11/11; Phôi xong 11/11, Hàn 12/11, Sơn 13/11.
      expect(createdStages()).toMatchObject({
        PHOI_START: '2026-11-11',
        FRAME_PHOI: '2026-11-11',
        FRAME_HAN: '2026-11-12',
        FRAME_SON: '2026-11-13',
      });
    });

    it('không mốc nào để tính N (chưa mốc nào, chưa hạn giao) -> không ghi gì', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(item240({ stages: [] }));

      await autofill();

      expect(prisma.productionInvoiceItem.update).not.toHaveBeenCalled();
      expect(prisma.productionInvoiceItemStage.upsert).not.toHaveBeenCalled();
    });

    it('chỉ có hạn giao của lệnh -> N = hạn giao - (Xđg + 16) = 10/12 - 19 = 21/11', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi({ deadline: day('2026-12-10') }));
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(item240({ stages: [] }));

      await autofill();

      expect(createdStages().PHOI_START).toBe('2026-11-21');
    });

    it('xưởng của dòng là Phước An (DAYS_PER_CONT, 4 ngày/cont): X = 12, N = 13/11 - 13 = 31/10', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        item240({
          workshopId: 5n,
          workshop: {
            id: 5n,
            code: 'PHUOC_AN',
            name: 'Xưởng Phước An',
            capacityMode: 'DAYS_PER_CONT',
          },
        }),
      );

      await autofill();

      expect(createdStages()).toMatchObject({
        PHOI_START: '2026-10-31',
        FRAME_PHOI: '2026-11-11',
      });
    });

    // 24/11/2026 (nghiệp vụ): bỏ chặn khung N ngày - PI gộp mốc cách 12 ngày vẫn gửi QLSX được.
    it('PI gộp mốc cần sắt cách 12 ngày vẫn tự lưu được (bỏ chặn khung ngày 24/11)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi({ isMerged: true }));
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(item240());
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        piItem({ id: 20n, materialDeadline: day('2026-11-08') }),
        piItem({ id: 21n, materialDeadline: day('2026-11-20') }),
      ]);

      await expect(autofill()).resolves.toBeDefined();
    });

    it('KHSX gửi Sếp cả phiếu: tự lưu cho từng SKU trống mốc trong 1 giao dịch, rồi mới đổi trạng thái', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          items: [
            item240({ id: 20n, workshopId: 3n }),
            item240({ id: 21n, workshopId: 3n }),
            item240({ id: 22n, prodApprovalStatus: 'WAITING_BOSS', workshopId: 3n }),
          ],
        }),
      );
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 2 });

      await service.sendBatchToBossByPlanner('7', 'tp', 'Kho TP', undefined, 'user-khsx');

      // 1 giao dịch tự lưu mốc + 1 giao dịch đổi trạng thái (L2 16/11: có điều kiện + so count).
      expect(prisma.$transaction).toHaveBeenCalledTimes(2);
      // 2 SKU gửi được (22 đã WAITING_BOSS -> bỏ qua): mỗi SKU 1 lần update cột + 8 mốc stage
      expect(prisma.productionInvoiceItem.update).toHaveBeenCalledTimes(2);
      expect(Object.keys(createdStages(20n))).toHaveLength(8);
      expect(Object.keys(createdStages(21n))).toHaveLength(8);
      expect(createdStages(22n)).toEqual({});
      expect(prisma.productionInvoiceItem.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({
          OR: [expect.objectContaining({ id: 20n }), expect.objectContaining({ id: 21n })],
        }) as unknown,
        data: expect.objectContaining({ prodApprovalStatus: 'WAITING_BOSS' }) as unknown,
      });
    });
  });

  describe('báo KHSX khi QLSX chọn xưởng làm số ngày khác (Phần A – Đợt 3, V4-5)', () => {
    const phuAn = {
      id: 3n,
      code: 'PHU_AN',
      name: 'Xưởng Phú An',
      isActive: true,
      capacityMode: 'CONT_PER_DAY',
    };
    const phuocAn = {
      id: 5n,
      code: 'PHUOC_AN',
      name: 'Xưởng Phước An',
      isActive: true,
      capacityMode: 'DAYS_PER_CONT',
    };
    const mfg240 = { ...mfgProduct, loadCont: 80 };
    const replanEmits = () =>
      (notificationsService.emit.mock.calls as unknown[][]).filter(
        (c) => c[0] === 'PI_TIMELINE_NEEDS_REPLAN',
      );
    /** findUnique theo code PHU_AN = xưởng dự kiến; theo id = xưởng QLSX chọn. */
    const pickWorkshop = (chosen: typeof phuAn) =>
      prisma.workshop.findUnique.mockImplementation(({ where }: { where: { code?: string } }) =>
        Promise.resolve(where.code === 'PHU_AN' ? phuAn : chosen),
      );
    const waitingQlsx = (o: Record<string, unknown> = {}) =>
      piItem({ prodApprovalStatus: 'WAITING_QLSX', quantity: 240, mfgProduct: mfg240, ...o });

    beforeEach(() => {
      prisma.systemConfig.findUniqueOrThrow.mockResolvedValue({
        solverMergeWindowDays: 3,
        solverMergeMaxSkus: 5,
        lsxPrefixes: [],
        capacityContPerDay: { toNumber: () => 1.3 },
        daysPerContPhuocAn: 4,
      });
    });

    it('sendItemToBoss chọn Phước An cho dòng 240 bộ load 80 chưa có xưởng -> emit (Phú An 3 ngày vs Phước An 12 ngày)', async () => {
      const item = waitingQlsx();
      prisma.productionInvoice.findUnique.mockResolvedValue(pi({ items: [item] }));
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(item);
      pickWorkshop(phuocAn);

      await service.sendItemToBoss('7', '20', 'thanh-pham', 'Kho thành phẩm', '5', 'user-qlsx');

      expect(replanEmits()).toEqual([
        [
          'PI_TIMELINE_NEEDS_REPLAN',
          {
            entityId: '7',
            actorId: 'user-qlsx',
            params: {
              piCode: 'PI-7',
              displayCode: 'MY-313',
              workshopName: 'Xưởng Phước An',
              lines: [
                'SKU-01: Phôi/Hàn/Sơn cần 12 ngày mỗi công đoạn ở Xưởng Phước An (mốc đang đặt theo Xưởng Phú An: 3 ngày)',
              ],
            },
          },
        ],
      ]);
    });

    it('chọn Phú An (xưởng đã dùng để đề xuất) -> KHÔNG emit', async () => {
      const item = waitingQlsx();
      prisma.productionInvoice.findUnique.mockResolvedValue(pi({ items: [item] }));
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(item);
      pickWorkshop(phuAn);

      await service.sendItemToBoss('7', '20', 'thanh-pham', 'Kho thành phẩm', '3', 'user-qlsx');

      expect(replanEmits()).toHaveLength(0);
    });

    it('dòng chưa có load cont: X luôn 1 -> chọn Phước An cũng KHÔNG emit', async () => {
      const item = waitingQlsx({ mfgProduct: { ...mfgProduct, loadCont: null } });
      prisma.productionInvoice.findUnique.mockResolvedValue(pi({ items: [item] }));
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(item);
      pickWorkshop(phuocAn);

      await service.sendItemToBoss('7', '20', 'thanh-pham', 'Kho thành phẩm', '5', 'user-qlsx');

      expect(replanEmits()).toHaveLength(0);
    });

    it('sendBatchToBoss: gom các dòng lệch của PI thành 1 thông báo, bỏ dòng không lệch', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          items: [
            waitingQlsx({ id: 20n, lsxCode: 'MY-313' }),
            waitingQlsx({
              id: 21n,
              lsxCode: 'MY-314',
              mfgProduct: { ...mfgProduct, factoryCode: 'J55', loadCont: 240 },
            }), // 1 cont -> 1 ngày vs 4 ngày
            waitingQlsx({
              id: 22n,
              lsxCode: 'MY-315',
              mfgProduct: { ...mfgProduct, loadCont: null },
            }), // không lệch
          ],
        }),
      );
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 3 });
      pickWorkshop(phuocAn);

      await service.sendBatchToBoss('7', 'thanh-pham', 'Kho thành phẩm', '5', 'user-qlsx');

      expect(replanEmits()).toHaveLength(1);
      const [, payload] = replanEmits()[0] as [string, { params: { lines: string[] } }];
      expect(payload.params.lines).toEqual([
        'SKU-01: Phôi/Hàn/Sơn cần 12 ngày mỗi công đoạn ở Xưởng Phước An (mốc đang đặt theo Xưởng Phú An: 3 ngày)',
        'J55: Phôi/Hàn/Sơn cần 4 ngày mỗi công đoạn ở Xưởng Phước An (mốc đang đặt theo Xưởng Phú An: 1 ngày)',
      ]);
    });

    it('emit lỗi không chặn việc gửi Sếp (best-effort)', async () => {
      const item = waitingQlsx();
      prisma.productionInvoice.findUnique.mockResolvedValue(pi({ items: [item] }));
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(item);
      pickWorkshop(phuocAn);
      notificationsService.emit.mockImplementation((type: string) =>
        type === 'PI_TIMELINE_NEEDS_REPLAN'
          ? Promise.reject(new Error('boom'))
          : Promise.resolve(undefined),
      );

      await expect(
        service.sendItemToBoss('7', '20', 'thanh-pham', 'Kho thành phẩm', '5', 'user-qlsx'),
      ).resolves.toBeDefined();
    });

    it('changeWorkshop Phú An -> Phước An -> emit; Phước An -> Phú An (Phôi/Hàn/Sơn 12 -> 3 ngày) -> cũng emit', async () => {
      const sent = (workshop: typeof phuAn) =>
        pi({
          items: [
            piItem({
              id: 20n,
              prodApprovalStatus: 'WAITING_BOSS',
              quantity: 240,
              mfgProduct: mfg240,
              workshopId: workshop.id,
              workshop,
            }),
          ],
        });
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 1 });

      prisma.productionInvoice.findUnique.mockResolvedValue(sent(phuAn));
      prisma.workshop.findUnique.mockResolvedValue(phuocAn);
      await service.changeWorkshop('7', '5', 'Phú An quá tải', 'user-khsx');
      expect(replanEmits()).toHaveLength(1);
      expect(replanEmits()[0][1]).toMatchObject({
        entityId: '7',
        actorId: 'user-khsx',
        params: {
          workshopName: 'Xưởng Phước An',
          lines: [
            'SKU-01: Phôi/Hàn/Sơn cần 12 ngày mỗi công đoạn ở Xưởng Phước An (mốc đang đặt theo Xưởng Phú An: 3 ngày)',
          ],
        },
      });

      notificationsService.emit.mockClear();
      prisma.productionInvoice.findUnique.mockResolvedValue(sent(phuocAn));
      prisma.workshop.findUnique.mockResolvedValue(phuAn);
      await service.changeWorkshop('7', '3', 'Đổi lại', 'user-khsx');
      expect(replanEmits()).toHaveLength(1);
    });

    it('changeWorkshop giữa 2 xưởng cùng chế độ -> KHÔNG emit', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          items: [
            piItem({
              id: 20n,
              prodApprovalStatus: 'WAITING_BOSS',
              quantity: 240,
              mfgProduct: mfg240,
              workshopId: phuAn.id,
              workshop: phuAn,
            }),
          ],
        }),
      );
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 1 });
      prisma.workshop.findUnique.mockResolvedValue({
        ...phuAn,
        id: 9n,
        code: 'MY',
        name: 'Mỹ Yến',
      });

      await service.changeWorkshop('7', '9', 'lý do', 'user-khsx');

      expect(replanEmits()).toHaveLength(0);
    });
  });

  describe('updateItem', () => {
    it('updates materialDeadline/deliveryDeadline and upserts each stage deadline', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique
        .mockResolvedValueOnce(piItem()) // findItemOrThrow trước khi ghi
        .mockResolvedValueOnce(
          piItem({
            materialDeadline: new Date('2026-08-01'),
            deliveryDeadline: new Date('2026-08-20'),
            stages: [
              { stageType: 'FRAME', deadline: new Date('2026-08-10') },
              { stageType: 'WEAVING', deadline: new Date('2026-08-15') },
            ],
          }),
        ); // findItemOrThrow đọc lại sau khi ghi

      const result = await updateItemAs('7', '20', {
        materialDeadline: '2026-08-01',
        deliveryDeadline: '2026-08-20',
        stages: [
          { stageType: ProdItemStageType.FRAME, deadline: '2026-08-10' },
          { stageType: ProdItemStageType.WEAVING, deadline: '2026-08-15' },
        ],
      });

      expect(prisma.productionInvoiceItem.update).toHaveBeenCalledWith({
        where: { id: 20n },
        data: {
          materialDeadline: new Date('2026-08-01'),
          deliveryDeadline: new Date('2026-08-20'),
        },
      });
      expect(prisma.productionInvoiceItemStage.upsert).toHaveBeenCalledTimes(2);
      expect(prisma.productionInvoiceItemStage.upsert).toHaveBeenCalledWith({
        where: {
          productionInvoiceItemId_stageType: { productionInvoiceItemId: 20n, stageType: 'FRAME' },
        },
        create: {
          productionInvoiceItemId: 20n,
          stageType: 'FRAME',
          deadline: new Date('2026-08-10'),
        },
        update: { deadline: new Date('2026-08-10') },
      });
      expect(result.stages).toHaveLength(2);
    });

    it('does not touch item fields when only stages are sent', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());

      await updateItemAs('7', '20', {
        stages: [{ stageType: ProdItemStageType.PACKAGING, deadline: '2026-08-17' }],
      });

      expect(prisma.productionInvoiceItem.update).not.toHaveBeenCalled();
      expect(prisma.productionInvoiceItemStage.upsert).toHaveBeenCalledTimes(1);
    });
  });

  describe('updateItem - audit + thông báo đổi thời hạn (P2, changelog 31.3)', () => {
    const emitted = () =>
      (notificationsService.emit.mock.calls as unknown[][]).filter(
        (c) => c[0] === 'PI_ITEM_DEADLINE_CHANGED',
      ) as unknown as [
        string,
        { params: { roles: string[]; warehouseIds: string[]; changes: string[] } },
      ][];

    it('đổi mốc Hàn + Đan + giao hàng → audit 1 dòng và báo HAN, thủ kho Đan, Sales', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValueOnce(piItem()).mockResolvedValueOnce(
        piItem({
          deliveryDeadline: new Date('2026-08-20'),
          stages: [
            { stageType: 'FRAME_HAN', deadline: new Date('2026-08-10') },
            { stageType: 'WEAVING', deadline: new Date('2026-08-15') },
          ],
        }),
      );

      await updateItemAs('7', '20', {
        deliveryDeadline: '2026-08-20',
        stages: [
          { stageType: ProdItemStageType.FRAME_HAN, deadline: '2026-08-10' },
          { stageType: ProdItemStageType.WEAVING, deadline: '2026-08-15' },
        ],
      });

      const calls = emitted();
      expect(calls).toHaveLength(1);
      // Phần A – Đợt 3 (V4-20): mọi lần đổi mốc báo thêm QLSX.
      expect(calls[0][1].params.roles.sort()).toEqual(
        ['HAN_STAFF', 'SALES_STAFF', 'PRODUCTION_MANAGER'].sort(),
      );
      expect(calls[0][1].params.warehouseIds).toEqual(['phoi-son-han', 'vat-tu-tp']);
      expect(calls[0][1].params.changes).toHaveLength(3);
      expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
    });

    it('Mua VT khung & đan + Mua VT còn lại (2026-10-27) → lưu cả hai, báo Mua hàng + kho VTTP/thành phẩm', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValueOnce(piItem()).mockResolvedValueOnce(
        piItem({
          materialDeadline: new Date('2026-09-23'),
          finishedMaterialDeadline: new Date('2026-10-01'),
        }),
      );

      const result = await updateItemAs('7', '20', {
        materialDeadline: '2026-09-23',
        finishedMaterialDeadline: '2026-10-01',
      });

      expect(prisma.productionInvoiceItem.update).toHaveBeenCalledWith({
        where: { id: 20n },
        data: {
          materialDeadline: new Date('2026-09-23'),
          finishedMaterialDeadline: new Date('2026-10-01'),
          deliveryDeadline: undefined,
        },
      });
      expect(result.finishedMaterialDeadline).toEqual(new Date('2026-10-01'));
      const calls = emitted();
      expect(calls).toHaveLength(1);
      expect(calls[0][1].params.roles).toEqual(['PURCHASER', 'PRODUCTION_MANAGER']);
      expect(calls[0][1].params.warehouseIds).toEqual(['vat-tu-tp', 'thanh-pham']);
      expect(calls[0][1].params.changes).toEqual([
        expect.stringMatching(/^Mua VT khung & đan: \(chưa có\) → /),
        expect.stringMatching(/^Mua VT còn lại: \(chưa có\) → /),
      ]);
    });

    it('chỉ gửi Mua VT còn lại → không đụng mốc khác', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());

      await updateItemAs('7', '20', { finishedMaterialDeadline: '2026-10-01' });

      const call = prisma.productionInvoiceItem.update.mock.calls[0] as [
        { data: Record<string, unknown> },
      ];
      expect(call[0].data.finishedMaterialDeadline).toEqual(new Date('2026-10-01'));
      expect(call[0].data.materialDeadline).toBeUndefined();
      expect(call[0].data.deliveryDeadline).toBeUndefined();
      expect(prisma.productionInvoiceItemStage.upsert).not.toHaveBeenCalled();
    });

    // Phần A – Đợt 3 (YC10): nhãn mới + người nhận mới
    it('nhãn mới: WEAVING = "Nhập đan", TRANSFER_CHECK = "Chuyền kiểm", PHOI_START = "Bắt đầu Phôi"; báo Phôi + QLSX', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValueOnce(piItem()).mockResolvedValueOnce(
        piItem({
          stages: [
            { stageType: 'PHOI_START', deadline: new Date('2026-11-09') },
            { stageType: 'WEAVING', deadline: new Date('2026-11-21') },
            { stageType: 'TRANSFER_CHECK', deadline: new Date('2026-11-22') },
            { stageType: 'PACKAGING_START', deadline: new Date('2026-11-23') },
          ],
        }),
      );

      await updateItemAs('7', '20', {
        stages: [
          { stageType: ProdItemStageType.PHOI_START, deadline: '2026-11-09' },
          { stageType: ProdItemStageType.WEAVING, deadline: '2026-11-21' },
          { stageType: ProdItemStageType.TRANSFER_CHECK, deadline: '2026-11-22' },
          { stageType: ProdItemStageType.PACKAGING_START, deadline: '2026-11-23' },
        ],
      });

      const [call] = emitted();
      expect(call[1].params.changes).toEqual([
        expect.stringMatching(/^Bắt đầu Phôi: \(chưa có\) → /),
        expect.stringMatching(/^Nhập đan: \(chưa có\) → /),
        expect.stringMatching(/^Chuyền kiểm: \(chưa có\) → /),
        expect.stringMatching(/^Bắt đầu đóng gói: \(chưa có\) → /),
      ]);
      expect(call[1].params.roles.sort()).toEqual(['PHOI_STAFF', 'PRODUCTION_MANAGER']);
      expect(call[1].params.warehouseIds.sort()).toEqual(
        ['phoi-son-han', 'thanh-pham', 'vat-tu-tp'].sort(),
      );
    });

    it('lưu lại y nguyên giá trị cũ → không audit, không báo', async () => {
      const same = piItem({
        stages: [{ stageType: 'FRAME_HAN', deadline: new Date('2026-08-10') }],
      });
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(same);

      await updateItemAs('7', '20', {
        stages: [{ stageType: ProdItemStageType.FRAME_HAN, deadline: '2026-08-10' }],
      });

      expect(emitted()).toHaveLength(0);
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });
  });

  // 2026-09-11 lần 2: đồng bộ lại - FRAME_PHOI/FRAME_HAN/FRAME_SON quay về CHỈ 1 mốc `deadline`
  // như WEAVING/TRANSFER_CHECK/PACKAGING, bỏ hẳn "khoảng thời gian"/ràng buộc "nằm trong khung
  // cha" (assertFrameSubStagesWithinRange() đã xoá - xem doc comment schema.prisma). Test cũ cho
  // hàm đó đã xoá, thay bằng test xác nhận 3 mốc con giờ lưu/đọc như mọi stageType khác.
  describe('updateItem - FRAME_PHOI/FRAME_HAN/FRAME_SON (2026-09-11 lần 2, chỉ còn 1 deadline)', () => {
    beforeEach(() => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
    });

    it('lưu được 3 mốc con Phôi/Hàn/Sơn CHỒNG LẤN nhau, không cần Khung cơ khí (FRAME) đặt trước', async () => {
      await updateItemAs('7', '20', {
        stages: [
          { stageType: ProdItemStageType.FRAME_PHOI, deadline: '2026-06-20' },
          { stageType: ProdItemStageType.FRAME_HAN, deadline: '2026-06-10' },
          { stageType: ProdItemStageType.FRAME_SON, deadline: '2026-06-15' },
        ],
      });

      expect(prisma.productionInvoiceItemStage.upsert).toHaveBeenCalledTimes(3);
      const calls = prisma.productionInvoiceItemStage.upsert.mock.calls as {
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }[][];
      expect(calls[0][0].update).toEqual({ deadline: new Date('2026-06-20') });
      expect(calls[0][0].create.startDate).toBeUndefined();
    });
  });

  describe('approveItem', () => {
    it('đếm SKU chưa duyệt gồm cả dòng prodApprovalStatus NULL - không lên PRODUCING sớm (16/11/2026)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );
      prisma.productionInvoiceItem.update.mockResolvedValue(
        piItem({ prodApprovalStatus: 'APPROVED' }),
      );
      prisma.productionInvoiceItem.count.mockResolvedValue(1); // còn 1 SKU chưa gửi (NULL)

      await service.approveItem('7', '20', 'user-boss');

      expect(prisma.productionInvoiceItem.count).toHaveBeenCalledWith({
        where: {
          productionInvoiceId: 7n,
          OR: [{ prodApprovalStatus: { not: 'APPROVED' } }, { prodApprovalStatus: null }],
        },
      });
      expect(prisma.productionInvoice.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: 'PRODUCING' } }),
      );
    });

    it('flips PI to PRODUCING when this was the last item', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );
      prisma.productionInvoiceItem.update.mockResolvedValue(
        piItem({ prodApprovalStatus: 'APPROVED' }),
      );
      prisma.productionInvoiceItem.count.mockResolvedValue(0); // no remaining un-approved items

      await service.approveItem('7', '20', 'user-boss');

      expect(productionOrdersService.createFromApproval).toHaveBeenCalledWith(
        20n,
        2n,
        10,
        undefined, // luồng cũ: không ghim revision (lấy ACTIVE)
      );
      expect(cuttingProposalsService.requestForOrder).toHaveBeenCalledWith(99n, {
        requestedById: 'user-boss',
        onComplete: expect.any(Function) as () => void,
      });
      expect(prisma.productionInvoice.update).toHaveBeenCalledWith({
        where: { id: 7n },
        data: { status: 'PRODUCING' },
      });
      // Cùng idiom trigger cắt sắt - tính lại nhu cầu mua "vật tư thành phẩm" cho CẢ PI mỗi khi
      // có SKU được duyệt, không có nút bấm riêng (xem changelog 2026-08-22 mục 15).
      expect(pieceMaterialYieldPurchaseService.computeAndUpsertProposals).toHaveBeenCalledWith('7');
      // Cùng idiom - vật tư tiêu hao phẳng (Dây/Đinh/Sơn/Phụ kiện/Bao bì), thay thế "Lệnh kiểm
      // tra vật tư" thủ công chưa từng được cài đặt (mục 15b).
      expect(consumableMaterialPurchaseService.computeAndUpsertProposals).toHaveBeenCalledWith('7');
    });

    it('best-effort: vẫn duyệt SKU thành công dù trigger tính nhu cầu mua vật tư thành phẩm lỗi', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );
      prisma.productionInvoiceItem.update.mockResolvedValue(
        piItem({ prodApprovalStatus: 'APPROVED' }),
      );
      prisma.productionInvoiceItem.count.mockResolvedValue(2);
      pieceMaterialYieldPurchaseService.computeAndUpsertProposals.mockRejectedValue(
        new Error('material chưa có Kho'),
      );

      const result = await service.approveItem('7', '20', 'user-boss');

      expect(result.prodApprovalStatus).toBe('APPROVED');
      // Không bị lẫn với trigger cắt sắt - lỗi ở nhánh này không chặn nhánh kia.
      expect(cuttingProposalsService.requestForOrder).toHaveBeenCalled();
    });

    it('best-effort: vẫn duyệt SKU thành công dù trigger tính nhu cầu mua vật tư tiêu hao phẳng lỗi', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );
      prisma.productionInvoiceItem.update.mockResolvedValue(
        piItem({ prodApprovalStatus: 'APPROVED' }),
      );
      prisma.productionInvoiceItem.count.mockResolvedValue(2);
      consumableMaterialPurchaseService.computeAndUpsertProposals.mockRejectedValue(
        new Error('material chưa có Kho'),
      );

      const result = await service.approveItem('7', '20', 'user-boss');

      expect(result.prodApprovalStatus).toBe('APPROVED');
      expect(cuttingProposalsService.requestForOrder).toHaveBeenCalled();
      expect(pieceMaterialYieldPurchaseService.computeAndUpsertProposals).toHaveBeenCalled();
    });

    // L2 (2026-08-26): bất biến "mỗi SKU chỉ được phủ bởi ĐÚNG 1 phương án cắt". PI gộp phải duyệt
    // CẢ CỤM (approveBatch -> requestForInvoice, 1 phương án phủ mọi SKU). Duyệt lẻ 1 SKU của PI
    // gộp sinh thêm phương án neo PO cho riêng SKU đó -> cùng nhu cầu bị lập kế hoạch 2 lần (giữ
    // chỗ tồn 2 lần + đề xuất mua trùng). Đây là cổng đối xứng với assertMergedPi() vốn chỉ chặn
    // chiều ngược lại (PI thường không được duyệt cả cụm).
    it('CHẶN duyệt lẻ 1 SKU của PI GỘP - không ghi gì, không tạo phương án cắt (L2)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi({ isMerged: true }));

      await expect(service.approveItem('7', '20', 'user-boss')).rejects.toThrow(ConflictException);
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
      expect(productionOrdersService.createFromApproval).not.toHaveBeenCalled();
      expect(cuttingProposalsService.requestForOrder).not.toHaveBeenCalled();
    });

    it('still approves the item even when ProductionOrder creation fails unexpectedly after the BOM check already passed (rare race)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );
      prisma.productionInvoiceItem.update.mockResolvedValue(
        piItem({ prodApprovalStatus: 'APPROVED' }),
      );
      prisma.productionInvoiceItem.count.mockResolvedValue(2);
      // assertActiveBomRevisionExists (mock default) vẫn resolve OK - mô phỏng đúng ca race hiếm:
      // BOM còn active lúc kiểm, nhưng createFromApproval tự truy vấn lại thì đã không còn.
      productionOrdersService.createFromApproval.mockRejectedValue(
        new Error('no ACTIVE bom revision'),
      );

      const result = await service.approveItem('7', '20', 'user-boss');

      expect(result.prodApprovalStatus).toBe('APPROVED');
      // productionOrder không tạo được -> không có id để trigger solver.
      expect(cuttingProposalsService.requestForOrder).not.toHaveBeenCalled();
      expect(pieceMaterialYieldPurchaseService.computeAndUpsertProposals).not.toHaveBeenCalled();
      expect(consumableMaterialPurchaseService.computeAndUpsertProposals).not.toHaveBeenCalled();
    });

    it('rejects approving (ghi gì cả) khi sản phẩm chưa có BomRevision ACTIVE - D.p1-bom-check', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );
      productionOrdersService.assertActiveBomRevisionExists.mockRejectedValue(
        new ConflictException('Sản phẩm 2 chưa có định mức (BOM) đang active'),
      );

      await expect(service.approveItem('7', '20', 'user-boss')).rejects.toThrow(ConflictException);
      expect(productionOrdersService.assertActiveBomRevisionExists).toHaveBeenCalledWith(2n);
      // Chặn TRƯỚC khi ghi - PI item không được flip APPROVED khi chưa có BOM (đây chính là
      // hành vi lỗ hổng cũ: trước fix, item vẫn APPROVED dù ProductionOrder tạo thất bại).
      expect(prisma.productionInvoiceItem.update).not.toHaveBeenCalled();
    });

    it('does not flip PI status when other items are still pending', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );
      prisma.productionInvoiceItem.update.mockResolvedValue(
        piItem({ prodApprovalStatus: 'APPROVED' }),
      );
      prisma.productionInvoiceItem.count.mockResolvedValue(2);

      await service.approveItem('7', '20', 'user-boss');

      expect(prisma.productionInvoice.update).not.toHaveBeenCalled();
    });

    it('rejects approving an item not in WAITING_BOSS', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_QLSX' }),
      );

      await expect(service.approveItem('7', '20', 'user-boss')).rejects.toThrow(ConflictException);
    });

    it('rejects with ConflictException when another request already approved/moved the item away from WAITING_BOSS (race guard) - also prevents a double createFromApproval', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.approveItem('7', '20', 'user-boss')).rejects.toThrow(ConflictException);
      expect(productionOrdersService.createFromApproval).not.toHaveBeenCalled();
    });
  });

  describe('rejectItem', () => {
    it('records the rejection reason and decidedBy', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );
      prisma.productionInvoiceItem.update.mockResolvedValue(
        piItem({ prodApprovalStatus: 'REJECTED', rejectReason: 'Thiếu vật tư' }),
      );

      const result = await service.rejectItem('7', '20', 'Thiếu vật tư', 'user-boss');
      expect(result.rejectReason).toBe('Thiếu vật tư');
    });

    it('rejects with ConflictException when another request already moved the item away from WAITING_BOSS (race guard)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.rejectItem('7', '20', 'Thiếu vật tư', 'user-boss')).rejects.toThrow(
        ConflictException,
      );
    });
  });

  describe('rejectBatchByQlsx', () => {
    // 2026-08-28: đổi hành vi để GIỐNG HỆT rejectBatch của Sếp - trả mọi SKU về "chưa gom"
    // (productionInvoiceId=null) rồi xoá cả PI, thay vì chỉ đổi trạng thái và giữ SKU lại trong PI.
    it('trả mọi SKU về "chưa gom" (productionInvoiceId=null) rồi xoá cả PI', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          items: [
            piItem({ id: 20n, prodApprovalStatus: 'WAITING_QLSX' }),
            piItem({ id: 21n, prodApprovalStatus: 'WAITING_QLSX' }),
          ],
        }),
      );
      // updateMany lọc kèm WAITING_QLSX cho CẢ 2 item cùng lúc (race-guard) - 2 = itemIds.length.
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 2 });

      const result = await service.rejectBatchByQlsx('7', 'Không đủ kho', 'user-qlsx');

      expect(prisma.productionInvoiceItem.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [20n, 21n] }, prodApprovalStatus: 'WAITING_QLSX' },
        data: expect.objectContaining({
          productionInvoiceId: null,
          prodApprovalStatus: 'REJECTED',
          rejectReason: 'Không đủ kho',
          decidedById: 'user-qlsx',
        }) as unknown,
      });
      expect(prisma.productionInvoice.delete).toHaveBeenCalledWith({ where: { id: 7n } });
      expect(result.movedItemIds).toEqual(['20', '21']);
      expect(prisma.auditLog.create).toHaveBeenCalledTimes(2);
    });

    // (Đính chính 2026-08-29, audit độc lập 28/08 mục Nghiêm trọng #3) trước đây vòng lặp update()
    // KHÔNG ĐIỀU KIỆN theo id không chặn được 1 yêu cầu khác ghi status khác đúng lúc đang chạy -
    // xoá PI kéo nhầm SKU không còn ở WAITING_QLSX ra theo, không ai kiểm soát được.
    it('CHẶN (409, rollback) nếu 1 item đã bị 1 yêu cầu khác ghi đè status trong lúc QLSX từ chối cả phiếu', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          items: [
            piItem({ id: 20n, prodApprovalStatus: 'WAITING_QLSX' }),
            piItem({ id: 21n, prodApprovalStatus: 'WAITING_QLSX' }),
          ],
        }),
      );
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 1 });

      await expect(service.rejectBatchByQlsx('7', 'Không đủ kho', 'user-qlsx')).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.productionInvoice.delete).not.toHaveBeenCalled();
    });

    // Không "xoá cả PI" khi có SKU chưa tới lượt QLSX xử lý (VD còn REJECTED từ lượt trước, KHSX
    // chưa gửi lại) - xoá PI lúc đó sẽ kéo nhầm SKU ở trạng thái khác ra theo không kiểm soát được
    // (chốt nghiệp vụ 2026-08-28, khác Sếp: rejectBatch của Sếp không gặp ca này vì sendBatchToBoss
    // luôn gửi cả cụm cùng lúc).
    it('chặn nếu có SKU chưa tới lượt QLSX xử lý (trạng thái khác WAITING_QLSX)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          items: [
            piItem({ id: 20n, prodApprovalStatus: 'WAITING_QLSX' }),
            piItem({ id: 22n, prodApprovalStatus: 'REJECTED' }),
          ],
        }),
      );

      await expect(service.rejectBatchByQlsx('7', 'lý do', 'user-qlsx')).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.productionInvoiceItem.update).not.toHaveBeenCalled();
      expect(prisma.productionInvoice.delete).not.toHaveBeenCalled();
    });

    it('ném ConflictException khi không SKU nào đang chờ QLSX', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({ items: [piItem({ prodApprovalStatus: 'WAITING_BOSS' })] }),
      );

      await expect(service.rejectBatchByQlsx('7', 'lý do', 'user-qlsx')).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.productionInvoiceItem.update).not.toHaveBeenCalled();
    });
  });

  // Vá điểm kẹt "SKU đã APPROVED nhưng ProductionOrder tạo thất bại -> kẹt vĩnh viễn" (race hiếm:
  // BOM bị deactivate đúng khoảnh khắc giữa 2 lệnh, xem doc-comment ProductionInvoiceItemResponseDto
  // .productionOrderId - trước đây field này tồn tại nhưng KHÔNG có method nào tạo lại được).
  describe('retryProductionOrder', () => {
    it('tạo lại ProductionOrder cho item đã APPROVED nhưng chưa có lệnh (kẹt)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'APPROVED' }),
      );
      prisma.productionOrder.findUnique.mockResolvedValue(null);

      const result = await service.retryProductionOrder('7', '20', 'admin-1');

      expect(productionOrdersService.assertActiveBomRevisionExists).toHaveBeenCalledWith(2n);
      expect(productionOrdersService.createFromApproval).toHaveBeenCalledWith(
        20n,
        2n,
        10,
        undefined, // luồng cũ: không ghim revision (lấy ACTIVE)
      );
      expect(cuttingProposalsService.requestForOrder).toHaveBeenCalledWith(99n, {
        requestedById: 'admin-1',
        onComplete: expect.any(Function) as () => void,
      });
      expect(result).toBeDefined();
    });

    it('CHẶN (409) nếu item chưa APPROVED', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );

      await expect(service.retryProductionOrder('7', '20', 'admin-1')).rejects.toThrow(
        ConflictException,
      );
      expect(productionOrdersService.createFromApproval).not.toHaveBeenCalled();
    });

    it('PO đã có + phương án đã APPROVED -> chạy lại 3 nguồn mua ngoài sắt (tạo bù dòng mua), không tạo lệnh mới', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'APPROVED' }),
      );
      prisma.productionOrder.findUnique.mockResolvedValue({ id: 5n, poNumber: 'PO-5' });
      cuttingProposalsService.findPreSolvedForInvoice.mockResolvedValue({
        id: 1000n,
        status: 'APPROVED',
      });

      await service.retryProductionOrder('7', '20', 'admin-1');

      expect(pieceMaterialYieldPurchaseService.computeAndUpsertProposals).toHaveBeenCalledWith('7');
      expect(consumableMaterialPurchaseService.computeAndUpsertProposals).toHaveBeenCalledWith('7');
      expect(materialYieldRecipePurchaseService.computeAndUpsertProposals).toHaveBeenCalledWith(
        '7',
        { dropUnneeded: true },
      );
      expect(cuttingProposalsService.approve).not.toHaveBeenCalled();
      expect(productionOrdersService.createFromApproval).not.toHaveBeenCalled();
    });

    it('tạo bù dòng mua mà 1 nguồn vẫn lỗi -> báo 409 nêu nguồn lỗi (không im lặng như đường tự động)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'APPROVED' }),
      );
      prisma.productionOrder.findUnique.mockResolvedValue({ id: 5n, poNumber: 'PO-5' });
      cuttingProposalsService.findPreSolvedForInvoice.mockResolvedValue({
        id: 1000n,
        status: 'APPROVED',
      });
      consumableMaterialPurchaseService.computeAndUpsertProposals.mockRejectedValueOnce(
        new Error('Transaction already closed'),
      );

      const err: unknown = await service
        .retryProductionOrder('7', '20', 'admin-1')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      // Nêu tên nguồn lỗi, không chép câu lỗi gốc (đã có trong log)
      expect((err as ConflictException).message).toMatch(/vật tư tiêu hao/);
      expect((err as ConflictException).message).not.toContain('Transaction already closed');
      // 2 nguồn còn lại vẫn chạy
      expect(materialYieldRecipePurchaseService.computeAndUpsertProposals).toHaveBeenCalled();
      expect(notificationsService.resolve).not.toHaveBeenCalled();
    });

    it('ProductionOrder đã tồn tại, không có phương án tính trước (đường cũ) -> không tạo lại lệnh, chỉ tính lại 3 nguồn mua ngoài sắt', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'APPROVED' }),
      );
      prisma.productionOrder.findUnique.mockResolvedValue({ id: 5n, poNumber: 'PO-5' });

      await expect(service.retryProductionOrder('7', '20', 'admin-1')).resolves.toBeDefined();
      expect(productionOrdersService.createFromApproval).not.toHaveBeenCalled();
      expect(pieceMaterialYieldPurchaseService.computeAndUpsertProposals).toHaveBeenCalledWith('7');
      expect(consumableMaterialPurchaseService.computeAndUpsertProposals).toHaveBeenCalledWith('7');
      expect(materialYieldRecipePurchaseService.computeAndUpsertProposals).toHaveBeenCalledWith(
        '7',
        { dropUnneeded: true },
      );
    });
  });

  describe('L3 16/11: PI gộp không rút lẻ 1 SKU khi từ chối', () => {
    it.each([
      [
        'Sếp',
        'WAITING_BOSS',
        (sv: ProductionInvoicesService) => sv.rejectItem('7', '20', 'x', 'user-boss'),
      ],
      [
        'QLSX',
        'WAITING_QLSX',
        (sv: ProductionInvoicesService) => sv.rejectItemByQlsx('7', '20', 'x', 'user-qlsx'),
      ],
    ])('%s từ chối lẻ SKU của PI gộp -> 409, không ghi gì', async (_who, status, call) => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi({ isMerged: true }));
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: status }),
      );

      await expect(call(service)).rejects.toThrow(/đợt gộp - phải từ chối CẢ CỤM/);
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
      expect(prisma.productionInvoice.delete).not.toHaveBeenCalled();
    });
  });

  describe('rejectItemByQlsx', () => {
    // 2026-08-28: đổi hành vi để GIỐNG HỆT rejectItem của Sếp - kéo SKU RA KHỎI PI
    // (productionInvoiceId=null), không còn để SKU ở lại PI cũ chờ gửi lại.
    it('kéo SKU ra khỏi PI (productionInvoiceId=null), gửi về "chưa gom"', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_QLSX' }),
      );
      prisma.productionInvoiceItem.count.mockResolvedValue(1); // còn SKU khác -> không xoá PI
      const result = await service.rejectItemByQlsx('7', '20', 'Không đủ kho', 'user-qlsx');

      // updateMany+count guard (Medium fix) thay cho update() đơn (cùng idiom các đường gửi lệnh).

      const updateCall = (
        prisma.productionInvoiceItem.updateMany.mock.calls as unknown[][]
      )[0][0] as {
        where: { id: bigint; prodApprovalStatus: string };
        data: {
          productionInvoiceId: null;
          prodApprovalStatus: string;
          rejectReason: string;
          decidedAt: Date;
          decidedById: string;
        };
      };
      expect(updateCall.where).toEqual({ id: 20n, prodApprovalStatus: 'WAITING_QLSX' });
      expect(updateCall.data.productionInvoiceId).toBeNull();
      expect(updateCall.data.prodApprovalStatus).toBe('REJECTED');
      expect(updateCall.data.rejectReason).toBe('Không đủ kho');
      expect(updateCall.data.decidedById).toBe('user-qlsx');
      expect(updateCall.data.decidedAt).toBeInstanceOf(Date);
      expect(result.rejectReason).toBe('Không đủ kho');
      expect(prisma.productionInvoice.delete).not.toHaveBeenCalled();
    });

    // PI cắt riêng luôn chỉ chứa đúng 1 SKU (claimSolo) - kéo SKU đó ra thì PI rỗng, xoá theo
    // (mirror rejectItem của Sếp), không để lại PI mồ côi.
    it('xoá PI khi kéo SKU cuối cùng ra khỏi PI', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_QLSX' }),
      );
      prisma.productionInvoiceItem.count.mockResolvedValue(0);

      await service.rejectItemByQlsx('7', '20', 'Không đủ kho', 'user-qlsx');

      expect(prisma.productionInvoice.delete).toHaveBeenCalledWith({ where: { id: 7n } });
    });

    it('rejects rejecting an item not in WAITING_QLSX', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );

      await expect(service.rejectItemByQlsx('7', '20', 'lý do', 'user-qlsx')).rejects.toThrow(
        ConflictException,
      );
    });

    it('rejects with ConflictException when another request already moved the item away from WAITING_QLSX (race guard)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_QLSX' }),
      );
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.rejectItemByQlsx('7', '20', 'lý do', 'user-qlsx')).rejects.toThrow(
        ConflictException,
      );
    });
  });

  // Phase 3a, mục 7.2 changelog 2026-09-25/26 - notification tại từng transition. Best-effort
  // (catch+log, xem notifyPi()/resolvePiNotifications()) nên chỉ kiểm ĐÚNG type/entityId/params
  // được gọi, không kiểm nội dung title/message render (đã ở notification-types.ts nếu cần).
  // ─── Phần A – Đợt 2: số LSX + xưởng cơ khí ──────────────────────────────────────
  describe('updateItemLsx (Phần A – Đợt 2)', () => {
    const khsx = { id: 'user-khsx', roles: ['PRODUCTION_PLANNER'] };
    const admin = { id: 'user-admin', roles: ['ADMIN'] };

    const setup = (itemOverrides: Record<string, unknown> = {}) => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ lsxCode: null, ...itemOverrides }),
      );
      prisma.productionInvoiceItem.findMany.mockResolvedValue([]);
    };

    it('chuẩn hoá "my 313" -> "MY-313", ghi audit + realtime và trả dòng đọc lại từ DB', async () => {
      setup();
      prisma.productionInvoiceItem.findUnique
        .mockResolvedValueOnce(piItem({ lsxCode: null }))
        .mockResolvedValueOnce(piItem({ lsxCode: 'MY-313' }));

      const result = await service.updateItemLsx('7', '20', ' my 313 ', khsx);

      expect(prisma.productionInvoiceItem.update).toHaveBeenCalledWith({
        where: { id: 20n },
        data: { lsxCode: 'MY-313' },
      });
      expect(result.lsxCode).toBe('MY-313');
      /* eslint-disable @typescript-eslint/no-unsafe-assignment -- jest matcher typing */
      expect(prisma.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          tableName: 'ProductionInvoiceItem',
          recordId: '20',
          oldValue: { lsxCode: null },
          newValue: { lsxCode: 'MY-313' },
        }),
      });
      /* eslint-enable @typescript-eslint/no-unsafe-assignment */
    });

    it('chuỗi rỗng/chỉ trắng và null = xoá số', async () => {
      setup({ lsxCode: 'MY-313' });
      await service.updateItemLsx('7', '20', '   ', khsx);
      expect(prisma.productionInvoiceItem.update).toHaveBeenCalledWith({
        where: { id: 20n },
        data: { lsxCode: null },
      });
      await service.updateItemLsx('7', '20', null, khsx);
      expect(prisma.productionInvoiceItem.update).toHaveBeenCalledTimes(2);
    });

    it.each(['abc', 'MY-', '1234', 'TOOLONGPREFIX-1', 'MY-1234567'])(
      'sai dạng "%s" -> 400',
      async (raw) => {
        setup();
        await expect(service.updateItemLsx('7', '20', raw, khsx)).rejects.toThrow(
          /Số LSX phải dạng TIỀN TỐ-SỐ/,
        );
        expect(prisma.productionInvoiceItem.update).not.toHaveBeenCalled();
      },
    );

    it('tiền tố ngoài danh sách Cấu hình hệ thống -> 400 nêu danh sách đang có', async () => {
      setup();
      prisma.systemConfig.findUniqueOrThrow.mockResolvedValue({ lsxPrefixes: ['MY', 'GP'] });
      await expect(service.updateItemLsx('7', '20', 'XX-5', khsx)).rejects.toThrow(
        'Tiền tố XX chưa có trong Cấu hình hệ thống (đang có: MY, GP)',
      );
      await expect(service.updateItemLsx('7', '20', 'gp-176', khsx)).resolves.toBeDefined();
    });

    it('danh sách tiền tố rỗng = chấp nhận mọi tiền tố đúng dạng', async () => {
      setup();
      prisma.systemConfig.findUniqueOrThrow.mockResolvedValue({ lsxPrefixes: [] });
      await expect(service.updateItemLsx('7', '20', 'zz-9', khsx)).resolves.toBeDefined();
      expect(prisma.productionInvoiceItem.update).toHaveBeenCalledWith({
        where: { id: 20n },
        data: { lsxCode: 'ZZ-9' },
      });
    });

    it('trùng số ở dòng của lệnh khác -> 409 nêu mã hiển thị của lệnh đó + SKU', async () => {
      setup();
      prisma.productionInvoiceItem.findMany.mockResolvedValueOnce([
        {
          id: 30n,
          productionInvoiceId: 9n,
          lsxCode: 'MY-313',
          cancelledAt: null,
          mfgProduct: { factoryCode: 'GHE-9' },
        },
      ]);
      prisma.productionInvoice.findMany.mockResolvedValue([{ id: 9n, code: 'PI-9' }]);
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        { productionInvoiceId: 9n, lsxCode: 'MY-313' },
        { productionInvoiceId: 9n, lsxCode: 'MY-314' },
      ]);

      await expect(service.updateItemLsx('7', '20', 'MY-313', khsx)).rejects.toThrow(
        new ConflictException('Số LSX MY-313 đang dùng ở lệnh MY-313 + MY-314 (SKU GHE-9)'),
      );
      expect(prisma.productionInvoiceItem.update).not.toHaveBeenCalled();
    });

    it('trùng với SKU chưa gom vào lệnh -> câu "SKU chưa gom vào lệnh"', async () => {
      setup();
      prisma.productionInvoiceItem.findMany.mockResolvedValueOnce([
        {
          id: 30n,
          productionInvoiceId: null,
          cancelledAt: null,
          mfgProduct: { factoryCode: 'GHE-9' },
        },
      ]);
      await expect(service.updateItemLsx('7', '20', 'MY-313', khsx)).rejects.toThrow(
        'Số LSX MY-313 đang dùng ở lệnh SKU chưa gom vào lệnh (SKU GHE-9)',
      );
    });

    // Quản lý chốt 21/12/2026 (câu 1): làm lại SKU đã huỷ thì giữ số LSX cũ.
    it('số chỉ còn ở dòng ĐÃ HUỶ của chính dòng đơn này -> dòng làm lại dùng lại được', async () => {
      setup({ salesOrderItemId: 55n });
      prisma.productionInvoiceItem.findMany.mockResolvedValueOnce([
        {
          id: 30n,
          productionInvoiceId: 9n,
          salesOrderItemId: 55n,
          cancelledAt: new Date(),
          mfgProduct: { factoryCode: 'GHE-1' },
        },
      ]);
      await service.updateItemLsx('7', '20', 'MY-313', khsx);
      expect(prisma.productionInvoiceItem.update).toHaveBeenCalledWith({
        where: { id: 20n },
        data: { lsxCode: 'MY-313' },
      });
    });

    it('số của dòng đã huỷ thuộc đơn KHÁC -> 409, không cho dùng', async () => {
      setup({ salesOrderItemId: 56n });
      prisma.productionInvoiceItem.findMany.mockResolvedValueOnce([
        {
          id: 30n,
          productionInvoiceId: 9n,
          salesOrderItemId: 55n,
          cancelledAt: new Date(),
          mfgProduct: { factoryCode: 'GHE-9' },
        },
      ]);
      await expect(service.updateItemLsx('7', '20', 'MY-313', khsx)).rejects.toThrow(
        'đã dùng ở SKU GHE-9 (đã huỷ)',
      );
      expect(prisma.productionInvoiceItem.update).not.toHaveBeenCalled();
    });

    it('P2002 lúc update (2 người cùng lúc) -> 409 cùng câu', async () => {
      setup();
      prisma.productionInvoiceItem.findMany
        .mockResolvedValueOnce([]) // kiểm trước: chưa ai giữ
        .mockResolvedValueOnce([
          {
            id: 31n,
            productionInvoiceId: null,
            cancelledAt: null,
            mfgProduct: { factoryCode: 'GHE-9' },
          },
        ]); // sau khi unique index chặn: đã có người giữ
      prisma.productionInvoiceItem.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'test',
        }),
      );
      const attempt = service.updateItemLsx('7', '20', 'MY-313', khsx);
      await expect(attempt).rejects.toThrow(ConflictException);
      await expect(attempt).rejects.toThrow(/Số LSX MY-313 đang dùng ở lệnh/);
    });

    it('dòng APPROVED đã có số: KHSX đổi/xoá -> 403, không ghi', async () => {
      setup({ prodApprovalStatus: 'APPROVED', lsxCode: 'MY-313' });
      await expect(service.updateItemLsx('7', '20', 'MY-400', khsx)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(service.updateItemLsx('7', '20', null, khsx)).rejects.toThrow(
        'Lệnh đã được Sếp duyệt - số LSX chỉ được bổ sung khi đang trống; muốn đổi phải nhờ Admin',
      );
      expect(prisma.productionInvoiceItem.update).not.toHaveBeenCalled();
    });

    it('dòng APPROVED đã có số: Admin đổi được', async () => {
      setup({ prodApprovalStatus: 'APPROVED', lsxCode: 'MY-313' });
      await service.updateItemLsx('7', '20', 'MY-400', admin);
      expect(prisma.productionInvoiceItem.update).toHaveBeenCalledWith({
        where: { id: 20n },
        data: { lsxCode: 'MY-400' },
      });
    });

    it('dòng APPROVED đang trống: KHSX điền được', async () => {
      setup({ prodApprovalStatus: 'APPROVED', lsxCode: null });
      await service.updateItemLsx('7', '20', 'MY-400', khsx);
      expect(prisma.productionInvoiceItem.update).toHaveBeenCalledTimes(1);
    });

    it('dòng chưa APPROVED (đang chờ Sếp) có số: KHSX sửa tự do', async () => {
      setup({ prodApprovalStatus: 'WAITING_BOSS', lsxCode: 'MY-313' });
      await service.updateItemLsx('7', '20', 'MY-400', khsx);
      expect(prisma.productionInvoiceItem.update).toHaveBeenCalledTimes(1);
    });

    it('giống giá trị cũ (sau chuẩn hoá) -> trả dòng, KHÔNG ghi, KHÔNG audit', async () => {
      setup({ lsxCode: 'MY-313' });
      const result = await service.updateItemLsx('7', '20', 'my313', khsx);
      expect(result.lsxCode).toBe('MY-313');
      expect(prisma.productionInvoiceItem.update).not.toHaveBeenCalled();
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });
  });

  describe('KHSX gửi Sếp bắt buộc số LSX (Phần A – Đợt 2)', () => {
    it('dòng thiếu LSX -> 400 nêu mã SKU, không ghi', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({ items: [piItem({ id: 20n, lsxCode: null, workshopId: 3n })] }),
      );
      await expect(
        service.sendBatchToBossByPlanner('7', 'tp', 'Kho TP', undefined, 'user-khsx'),
      ).rejects.toThrow(
        new BadRequestException("Chưa nhập số LSX cho SKU SKU-01 - nhập ở ô 'Số LSX' rồi gửi lại"),
      );
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
    });

    it('liệt kê MỌI SKU thiếu LSX trong tập sẽ gửi, không gửi gì', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          items: [
            piItem({ id: 20n, lsxCode: 'MY-1', workshopId: 3n }),
            piItem({
              id: 21n,
              lsxCode: null,
              workshopId: 3n,
              mfgProduct: { ...mfgProduct, factoryCode: 'SKU-02' },
            }),
            piItem({
              id: 22n,
              lsxCode: null,
              workshopId: 3n,
              mfgProduct: { ...mfgProduct, factoryCode: 'SKU-03' },
            }),
          ],
        }),
      );
      await expect(
        service.sendBatchToBossByPlanner('7', 'tp', 'Kho TP', undefined, 'user-khsx'),
      ).rejects.toThrow(/SKU-02, SKU-03/);
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
    });

    it('SKU thiếu LSX nhưng ngoài tập gửi (itemIds) thì không chặn', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          items: [
            piItem({ id: 20n, lsxCode: 'MY-1', workshopId: 3n }),
            piItem({ id: 21n, lsxCode: null, workshopId: 3n }),
          ],
        }),
      );
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 1 });
      await expect(
        service.sendBatchToBossByPlanner('7', 'tp', 'Kho TP', undefined, 'user-khsx', ['20']),
      ).resolves.toBeDefined();
    });

    it('sendItemToBoss/approve KHÔNG chặn thiếu LSX (lệnh cũ đang chờ sẵn)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_QLSX', lsxCode: null }),
      );
      await expect(
        service.sendItemToBoss('7', '20', 'thanh-pham', 'Kho thành phẩm', '3', 'user-qlsx'),
      ).resolves.toBeDefined();
    });
  });

  describe('gửi Sếp kèm xưởng cơ khí (Phần A – Đợt 2)', () => {
    const waitingQlsxPi = (extraItems: unknown[] = []) =>
      pi({
        items: [piItem({ id: 20n, prodApprovalStatus: 'WAITING_QLSX' }), ...extraItems],
      });

    it('sendItemToBoss thiếu workshopId -> 400 có chữ "tải lại trang"', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(waitingQlsxPi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ id: 20n, prodApprovalStatus: 'WAITING_QLSX' }),
      );
      await expect(
        service.sendItemToBoss('7', '20', 'thanh-pham', 'Kho thành phẩm', undefined, 'u'),
      ).rejects.toThrow(/tải lại trang/);
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
    });

    it('sendBatchToBoss thiếu workshopId -> 400 có chữ "tải lại trang"', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(waitingQlsxPi());
      await expect(
        service.sendBatchToBoss('7', 'thanh-pham', 'Kho thành phẩm', undefined, 'u'),
      ).rejects.toThrow(/tải lại trang/);
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
    });

    it('xưởng không tồn tại hoặc đã ngừng dùng -> 400', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(waitingQlsxPi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ id: 20n, prodApprovalStatus: 'WAITING_QLSX' }),
      );
      prisma.workshop.findUnique.mockResolvedValueOnce(null);
      await expect(service.sendItemToBoss('7', '20', 'tp', 'Kho', '99', 'u')).rejects.toThrow(
        'Xưởng cơ khí không tồn tại hoặc đã ngừng dùng',
      );
      prisma.workshop.findUnique.mockResolvedValueOnce({ ...workshopPA, isActive: false });
      await expect(service.sendBatchToBoss('7', 'tp', 'Kho', '3', 'u')).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
    });

    it('dòng KHÁC của PI đã WAITING_BOSS/APPROVED ở xưởng khác -> 400 nêu tên xưởng đang giữ', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        waitingQlsxPi([
          piItem({
            id: 21n,
            lsxCode: 'MY-314',
            prodApprovalStatus: 'APPROVED',
            workshopId: 4n,
            workshop: workshopMY,
          }),
        ]),
      );
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ id: 20n, prodApprovalStatus: 'WAITING_QLSX' }),
      );
      // 16/11: luật QLSX xét cả lệnh nên 400 "không đổi xưởng" chặn trước 409 "cùng 1 xưởng" (giữ làm phòng hờ trong service).
      await expect(service.sendItemToBoss('7', '20', 'tp', 'Kho', '3', 'u')).rejects.toThrow(
        /lệnh đang ở Mỹ Yến \(vừa có thay đổi thì tải lại trang\); cần sang xưởng khác thì báo KHSX đổi xưởng/,
      );
      await expect(service.sendBatchToBoss('7', 'tp', 'Kho', '3', 'u')).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
    });

    it('B2: SKU1 chờ QLSX ở xưởng A + SKU2 chờ QLSX chưa có xưởng: gửi riêng SKU2 với xưởng B -> 400 nêu xưởng A; với A -> qua', async () => {
      const sku1 = piItem({
        id: 20n,
        prodApprovalStatus: 'WAITING_QLSX',
        workshopId: 3n,
        workshop: workshopPA,
      });
      const sku2 = piItem({ id: 21n, prodApprovalStatus: 'WAITING_QLSX' });
      prisma.productionInvoice.findUnique.mockResolvedValue(pi({ items: [sku1, sku2] }));
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(sku2);
      prisma.workshop.findUnique.mockResolvedValue(workshopMY);

      await expect(service.sendItemToBoss('7', '21', 'tp', 'Kho', '4', 'u')).rejects.toThrow(
        'Không đổi xưởng khi gửi Sếp - lệnh đang ở Phú An (vừa có thay đổi thì tải lại trang); cần sang xưởng khác thì báo KHSX đổi xưởng',
      );
      await expect(service.sendBatchToBoss('7', 'tp', 'Kho', '4', 'u', ['21'])).rejects.toThrow(
        /lệnh đang ở Phú An/,
      );
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();

      prisma.workshop.findUnique.mockResolvedValue(workshopPA);
      await expect(service.sendItemToBoss('7', '21', 'tp', 'Kho', '3', 'u')).resolves.toBeDefined();
    });

    it('B2: thiếu tên xưởng của dòng đang giữ -> câu lỗi bỏ phần tên', async () => {
      const sku1 = piItem({
        id: 20n,
        prodApprovalStatus: 'WAITING_QLSX',
        workshopId: 3n,
        workshop: null,
      });
      prisma.productionInvoice.findUnique.mockResolvedValue(pi({ items: [sku1] }));
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(sku1);
      await expect(service.sendItemToBoss('7', '20', 'tp', 'Kho', '4', 'u')).rejects.toThrow(
        'Không đổi xưởng khi gửi Sếp - lệnh (vừa có thay đổi thì tải lại trang); cần sang xưởng khác thì báo KHSX đổi xưởng',
      );
    });

    it('dòng khác đã ở CÙNG xưởng -> gửi được', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        waitingQlsxPi([
          piItem({
            id: 21n,
            prodApprovalStatus: 'WAITING_BOSS',
            workshopId: 3n,
            workshop: workshopPA,
          }),
        ]),
      );
      await expect(service.sendBatchToBoss('7', 'tp', 'Kho', '3', 'u')).resolves.toBeDefined();
      expect(prisma.productionInvoiceItem.updateMany).toHaveBeenCalledWith({
        where: { prodApprovalStatus: 'WAITING_QLSX', OR: [{ id: 20n, workshopId: null }] },
        data: expect.objectContaining({ workshopId: 3n }) as unknown,
      });
    });

    it('sendBatchToBoss ghi workshopId vào audit của từng dòng', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(waitingQlsxPi());
      await service.sendBatchToBoss('7', 'tp', 'Kho', '3', 'u');
      /* eslint-disable @typescript-eslint/no-unsafe-assignment -- jest matcher typing */
      expect(prisma.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          newValue: expect.objectContaining({ workshopId: '3' }),
        }),
      });
      /* eslint-enable @typescript-eslint/no-unsafe-assignment */
    });
  });

  describe('changeWorkshop (Phần A – Đợt 2)', () => {
    const sentPi = (itemOverrides: Record<string, unknown>[] = [{}, {}]) =>
      pi({
        items: itemOverrides.map((o, i) =>
          piItem({
            id: BigInt(20 + i),
            lsxCode: `MY-${313 + i}`,
            prodApprovalStatus: 'WAITING_BOSS',
            workshopId: 3n,
            workshop: workshopPA,
            ...o,
          }),
        ),
      });
    beforeEach(() => {
      prisma.workshop.findUnique.mockResolvedValue(workshopMY);
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 2 });
    });

    it('S6 (26/12): khoá đề xuất mua (merge rồi mutate) TRƯỚC khoá dòng lệnh, giao dịch chờ lâu như mua hàng', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(sentPi());
      prisma.purchaseProposal.findMany.mockResolvedValue([{ id: 10n }]);

      await service.changeWorkshop('7', '4', 'lý do', 'user-khsx');

      expect(prisma.$executeRaw.mock.calls.map((c: unknown[]) => String(c[1]))).toEqual(
        expect.arrayContaining(['purchase-proposal-merge:7', 'purchase-proposal-mutate:10']),
      );
      expect(prisma.$executeRaw.mock.invocationCallOrder[1]).toBeLessThan(
        (lockPisForIssue as jest.Mock).mock.invocationCallOrder.at(-1)!,
      );
      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        maxWait: 10_000,
        timeout: 30_000,
      });
    });

    it('đổi xưởng mọi dòng, audit từng dòng, emit PI_WORKSHOP_CHANGED đúng params, trả PI mới', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        sentPi([{}, { prodApprovalStatus: 'APPROVED' }]),
      );

      const result = await service.changeWorkshop('7', '4', 'Phú An quá tải', 'user-khsx');

      // Rà soát 14/11 CK6: khoá dòng lệnh (chung với xuất sắt / phiếu XK) TRƯỚC khi ghi đổi xưởng.
      expect(lockPisForIssue).toHaveBeenCalledWith(expect.anything(), [7n]);
      expect((lockPisForIssue as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
        prisma.productionInvoiceItem.updateMany.mock.invocationCallOrder[0],
      );
      expect(prisma.productionInvoiceItem.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: [20n, 21n] },
          prodApprovalStatus: { in: ['WAITING_QLSX', 'WAITING_BOSS', 'APPROVED'] },
        },
        data: { workshopId: 4n },
      });
      expect(prisma.auditLog.create).toHaveBeenCalledTimes(2);
      /* eslint-disable @typescript-eslint/no-unsafe-assignment -- jest matcher typing */
      expect(prisma.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          recordId: '20',
          oldValue: { workshopId: '3', workshopCode: 'PA' },
          newValue: { workshopId: '4', workshopCode: 'MY', reason: 'Phú An quá tải' },
        }),
      });
      /* eslint-enable @typescript-eslint/no-unsafe-assignment */
      expect(notificationsService.emit).toHaveBeenCalledWith('PI_WORKSHOP_CHANGED', {
        entityId: '7',
        actorId: 'user-khsx',
        params: {
          piCode: 'PI-7',
          displayCode: 'MY-313 + MY-314',
          fromWorkshop: 'Phú An',
          toWorkshop: 'Mỹ Yến',
          reason: 'Phú An quá tải',
          count: 2,
          workshopIds: ['4', '3'],
          // 1 SKU đã duyệt là đủ để lệnh hiện ở "Tổng hợp lệnh SX".
          approved: true,
        },
      });
      expect(result.displayCode).toBe('MY-313 + MY-314');
    });

    it('23/11: đổi xưởng không còn dời hàng đợi: không đụng floorQueueEntry, PI_WORKSHOP_CHANGED không có queueMoves, không phát realtime sàn xưởng', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(sentPi());
      await service.changeWorkshop('7', '4', 'Phú An quá tải', 'user-khsx');
      const call = notificationsService.emit.mock.calls.find(
        (c: unknown[]) => c[0] === 'PI_WORKSHOP_CHANGED',
      ) as [string, { params: { queueMoves?: unknown; workshopIds: string[] } }];
      expect(call[1].params.queueMoves).toBeUndefined();
      expect([...call[1].params.workshopIds].sort()).toEqual(['3', '4']);
      expect(realtimeStub.publishEntityChanged).not.toHaveBeenCalledWith(
        expect.objectContaining({ entity: 'FLOOR_REPORT' }),
      );
    });

    it('16/11: 2 lần đổi xưởng cùng lúc - xưởng sau khoá khác lúc đọc -> 409, không ghi', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(sentPi());
      (lockPisForIssue as jest.Mock).mockResolvedValueOnce(
        new Map([['7', { workshopId: 5n, cuttingRecheckRequired: false }]]),
      );
      await expect(service.changeWorkshop('7', '4', 'lý do', 'user-khsx')).rejects.toThrow(
        'Lệnh MY-313 + MY-314 vừa được đổi xưởng bởi người khác - tải lại trang rồi thử lại',
      );
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
      expect(notificationsService.emit).not.toHaveBeenCalledWith(
        'PI_WORKSHOP_CHANGED',
        expect.anything(),
      );
    });

    it('16/11: lệnh dữ liệu cũ lẫn 2 xưởng - xưởng sau khoá là 1 trong các xưởng lúc đọc -> không chặn nhầm', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(sentPi([{}, { workshopId: 5n }]));
      (lockPisForIssue as jest.Mock).mockResolvedValueOnce(
        new Map([['7', { workshopId: 3n, cuttingRecheckRequired: false }]]),
      );
      await expect(service.changeWorkshop('7', '4', 'lý do', 'user-khsx')).resolves.toBeDefined();
      expect(prisma.productionInvoiceItem.updateMany).toHaveBeenCalled();
    });

    it('16/11: xưởng sau khoá trùng lúc đọc -> đổi bình thường', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(sentPi());
      (lockPisForIssue as jest.Mock).mockResolvedValueOnce(
        new Map([['7', { workshopId: 3n, cuttingRecheckRequired: false }]]),
      );
      await expect(service.changeWorkshop('7', '4', 'lý do', 'user-khsx')).resolves.toBeDefined();
      expect(prisma.productionInvoiceItem.updateMany).toHaveBeenCalled();
    });

    it('B5: approved = true khi có ÍT NHẤT 1 SKU đã APPROVED (lệnh hiện ở Tổng hợp lệnh SX); false khi chưa SKU nào duyệt', async () => {
      const approvedOf = async (items: Record<string, unknown>[]) => {
        notificationsService.emit.mockClear();
        prisma.productionInvoice.findUnique.mockResolvedValue(sentPi(items));
        await service.changeWorkshop('7', '4', 'lý do', 'user-khsx');
        const call = notificationsService.emit.mock.calls.find(
          (c: unknown[]) => c[0] === 'PI_WORKSHOP_CHANGED',
        ) as [string, { params: { approved: boolean } }];
        return call[1].params.approved;
      };
      expect(
        await approvedOf([{ prodApprovalStatus: 'APPROVED' }, { prodApprovalStatus: 'APPROVED' }]),
      ).toBe(true);
      // Duyệt một phần: lệnh đã hiện ở "Tổng hợp lệnh SX" (và có thể đã vào hàng đợi) -> giữ link cũ.
      expect(
        await approvedOf([
          { prodApprovalStatus: 'APPROVED' },
          { prodApprovalStatus: 'WAITING_BOSS' },
        ]),
      ).toBe(true);
      expect(
        await approvedOf([
          { prodApprovalStatus: 'WAITING_QLSX' },
          { prodApprovalStatus: 'WAITING_BOSS' },
        ]),
      ).toBe(false);
    });

    it('B6: đóng bản PI_CUTTING_RECHECK_REQUIRED còn mở TRƯỚC khi phát bản mới; đóng lỗi chỉ log, vẫn phát', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(sentPi());
      prisma.cuttingProposal.count.mockResolvedValue(1);
      await service.changeWorkshop('7', '4', 'lý do', 'user-khsx');
      expect(notificationsService.resolve).toHaveBeenCalledWith({
        entityType: 'PRODUCTION_INVOICE',
        entityId: '7',
        types: ['PI_CUTTING_RECHECK_REQUIRED'],
      });
      const resolveOrder = notificationsService.resolve.mock.invocationCallOrder[0];
      const emitIdx = notificationsService.emit.mock.calls.findIndex(
        (c: unknown[]) => c[0] === 'PI_CUTTING_RECHECK_REQUIRED',
      );
      expect(emitIdx).toBeGreaterThanOrEqual(0);
      expect(resolveOrder).toBeLessThan(
        notificationsService.emit.mock.invocationCallOrder[emitIdx],
      );

      notificationsService.emit.mockClear();
      notificationsService.resolve.mockRejectedValueOnce(new Error('đóng lỗi'));
      await expect(service.changeWorkshop('7', '4', 'lý do', 'user-khsx')).resolves.toBeDefined();
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PI_CUTTING_RECHECK_REQUIRED',
        expect.anything(),
      );
    });

    it('có phương án cắt đã tính xong (chờ duyệt hoặc đã duyệt) -> bật cờ cần kiểm lại + emit PI_CUTTING_RECHECK_REQUIRED', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(sentPi());
      prisma.cuttingProposal.count.mockResolvedValue(1);

      await service.changeWorkshop('7', '4', 'Phú An quá tải', 'user-khsx');

      /* eslint-disable @typescript-eslint/no-unsafe-assignment -- jest matcher typing */
      // 13/11/2026: không còn chỉ APPROVED - DRAFT (đã tính, chờ Sếp duyệt) cũng bật cờ;
      // FAILED/SUPERSEDED/CALCULATING thì không.
      expect(prisma.cuttingProposal.count).toHaveBeenCalledWith({
        where: expect.objectContaining({ status: { in: ['DRAFT', 'APPROVED'] } }),
      });
      expect(prisma.productionInvoice.update).toHaveBeenCalledWith({
        where: { id: 7n },
        data: {
          cuttingRecheckRequired: true,
          cuttingRecheckRequiredAt: expect.any(Date),
          cuttingRecheckedAt: null,
          cuttingRecheckedById: null,
        },
      });
      /* eslint-enable @typescript-eslint/no-unsafe-assignment */
      expect(notificationsService.emit).toHaveBeenCalledWith('PI_CUTTING_RECHECK_REQUIRED', {
        entityId: '7',
        actorId: 'user-khsx',
        params: {
          piCode: 'PI-7',
          displayCode: 'MY-313 + MY-314',
          fromWorkshop: 'Phú An',
          toWorkshop: 'Mỹ Yến',
          // Gói 1 (08/12/2026, câu 5a): QLSX gắn xưởng mới kiểm lại (mock: chưa có ai -> báo mọi QLSX).
        },
      });
    });

    it('lệnh CHƯA duyệt (WAITING_QLSX) có phương án DRAFT đổi xưởng -> vẫn bật cờ', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        sentPi([{ prodApprovalStatus: 'WAITING_QLSX' }, { prodApprovalStatus: 'WAITING_QLSX' }]),
      );
      prisma.cuttingProposal.count.mockResolvedValue(1);

      await service.changeWorkshop('7', '4', 'lý do', 'user-khsx');

      expect(prisma.productionInvoice.update).toHaveBeenCalledWith({
        where: { id: 7n },
        data: expect.objectContaining({ cuttingRecheckRequired: true }) as unknown,
      });
    });

    it('chưa có phương án cắt đã tính xong -> KHÔNG bật cờ, KHÔNG emit PI_CUTTING_RECHECK_REQUIRED', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(sentPi());
      prisma.cuttingProposal.count.mockResolvedValue(0);

      await service.changeWorkshop('7', '4', 'lý do', 'user-khsx');

      expect(prisma.productionInvoice.update).not.toHaveBeenCalled();
      expect(
        notificationsService.emit.mock.calls.some(
          (c: unknown[]) => c[0] === 'PI_CUTTING_RECHECK_REQUIRED',
        ),
      ).toBe(false);
    });

    it('emit lỗi vẫn không làm hỏng việc đổi xưởng (best-effort)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(sentPi());
      notificationsService.emit.mockRejectedValueOnce(new Error('boom'));
      await expect(service.changeWorkshop('7', '4', 'lý do', 'u')).resolves.toBeDefined();
    });

    it('PI có SteelIssue -> 409 "đã xuất sắt", không ghi', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(sentPi());
      prisma.steelIssue.count.mockResolvedValue(1);
      await expect(service.changeWorkshop('7', '4', 'lý do', 'u')).rejects.toThrow(
        'Lệnh MY-313 + MY-314 đã xuất sắt - không đổi xưởng được',
      );
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
    });

    it('có MaterialYieldIssue của production order thuộc dòng PI -> 409 "đã xuất vật tư"', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(sentPi());
      prisma.materialYieldIssue.count.mockResolvedValue(2);
      await expect(service.changeWorkshop('7', '4', 'lý do', 'u')).rejects.toThrow(
        /đã xuất vật tư cho xưởng - không đổi xưởng được/,
      );
      expect(prisma.materialYieldIssue.count).toHaveBeenCalledWith({
        where: { productionOrder: { productionInvoiceItemId: { in: [20n, 21n] } } },
      });
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
    });

    it('10/11: lệnh đã giữ chỗ / đang mua ở kho xưởng cũ vẫn đổi được - gọi phần kho/mua TRONG transaction, thông báo sau commit', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(sentPi());
      prisma.stockReservation.count.mockResolvedValue(3);
      prisma.purchaseProposalItem.count.mockResolvedValue(2);
      const notify = jest.fn().mockResolvedValue(undefined);
      workshopMove.afterWorkshopChanged.mockResolvedValue(notify);

      await expect(service.changeWorkshop('7', '4', 'lý do', 'u')).resolves.toBeDefined();
      expect(workshopMove.afterWorkshopChanged).toHaveBeenCalledWith(prisma, 7n, 4n, 'u');
      expect(prisma.productionInvoiceItem.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        workshopMove.afterWorkshopChanged.mock.invocationCallOrder[0],
      );
      expect(notify).toHaveBeenCalledTimes(1);
    });

    it('10/11: phần kho/mua lỗi -> cả việc đổi xưởng lỗi (không gửi thông báo)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(sentPi());
      workshopMove.afterWorkshopChanged.mockRejectedValue(new Error('kho lỗi'));
      await expect(service.changeWorkshop('7', '4', 'lý do', 'u')).rejects.toThrow('kho lỗi');
      expect(notificationsService.emit).not.toHaveBeenCalledWith(
        'PI_WORKSHOP_CHANGED',
        expect.anything(),
      );
    });

    it('xuất sắt chen vào giữa lúc đổi (kiểm lại TRONG transaction) -> 409, không ghi', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(sentPi());
      prisma.steelIssue.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
      await expect(service.changeWorkshop('7', '4', 'lý do', 'u')).rejects.toThrow(/đã xuất sắt/);
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
    });

    it('có dòng chưa gửi QLSX (REJECTED) -> 409 nêu SKU và trạng thái', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        sentPi([{}, { prodApprovalStatus: 'REJECTED' }]),
      );
      await expect(service.changeWorkshop('7', '4', 'lý do', 'u')).rejects.toThrow(
        'Chỉ đổi xưởng khi mọi SKU của lệnh đang chờ QLSX, đã gửi Sếp hoặc đã duyệt (còn SKU SKU-01: REJECTED)',
      );
    });

    it('đổi xưởng lúc WAITING_QLSX được + phát lại PI_SENT_TO_QLSX (đóng bản cũ trước)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        sentPi([{ prodApprovalStatus: 'WAITING_QLSX' }, { prodApprovalStatus: 'WAITING_QLSX' }]),
      );
      await service.changeWorkshop('7', '4', 'lý do', 'u');
      expect(notificationsService.resolve).toHaveBeenCalledWith({
        entityType: 'PRODUCTION_INVOICE',
        entityId: '7',
        types: ['PI_SENT_TO_QLSX'],
      });
      expect(notificationsService.emit).toHaveBeenCalledWith('PI_SENT_TO_QLSX', {
        entityId: '7',
        actorId: 'u',
        dedupeKey: 'PI_SENT_TO_QLSX:7',
        params: { piCode: 'PI-7', count: 2 },
      });
    });

    it('đổi xưởng lúc WAITING_BOSS KHÔNG phát PI_SENT_TO_QLSX', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(sentPi());
      await service.changeWorkshop('7', '4', 'lý do', 'u');
      expect(notificationsService.emit).not.toHaveBeenCalledWith(
        'PI_SENT_TO_QLSX',
        expect.anything(),
      );
    });

    it('KHSX gắn Phú An đổi xưởng lệnh của Phước An (xưởng sơn nhờ, chỉ xem) -> 403, không ghi', async () => {
      getScopeMock.mockResolvedValue(SCOPE_PHU_AN);
      prisma.productionInvoice.findUnique.mockResolvedValue(
        sentPi([{ workshopId: 2n }, { workshopId: 2n }]),
      );
      await expect(service.changeWorkshop('7', '1', 'lý do', 'u')).rejects.toThrow(
        ForbiddenException,
      );
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
    });

    it('KHSX gắn Phước An đổi xưởng lệnh của chính xưởng mình -> được, canManage false vì lệnh đã sang xưởng khác', async () => {
      getScopeMock.mockResolvedValue(SCOPE_PHUOC_AN);
      prisma.productionInvoice.findUnique.mockResolvedValue(
        sentPi([{ workshopId: 2n }, { workshopId: 2n }]),
      );
      const result = await service.changeWorkshop('7', '4', 'lý do', 'u');
      expect(result.canManage).toBe(false);
    });

    it('PI không còn dòng -> 409', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi({ items: [] }));
      await expect(service.changeWorkshop('7', '4', 'lý do', 'u')).rejects.toThrow(
        ConflictException,
      );
    });

    it('mọi dòng đã ở đúng xưởng này -> 400', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(sentPi());
      prisma.workshop.findUnique.mockResolvedValue(workshopPA);
      await expect(service.changeWorkshop('7', '3', 'lý do', 'u')).rejects.toThrow(
        'Lệnh đang ở Phú An rồi',
      );
    });

    it('xưởng không dùng -> 400', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(sentPi());
      prisma.workshop.findUnique.mockResolvedValue({ ...workshopMY, isActive: false });
      await expect(service.changeWorkshop('7', '4', 'lý do', 'u')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('updateMany đếm lệch số dòng (có người đổi trạng thái giữa chừng) -> 409', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(sentPi());
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 1 });
      await expect(service.changeWorkshop('7', '4', 'lý do', 'u')).rejects.toThrow(/tải lại trang/);
      expect(notificationsService.emit).not.toHaveBeenCalled();
    });
  });

  // QLSX theo xưởng (12/11/2026)
  describe('QLSX theo xưởng', () => {
    const itemAt = (id: bigint, workshopId: bigint | null, status: string | null = null) =>
      piItem({
        id,
        lsxCode: `L-${id}`,
        prodApprovalStatus: status,
        workshopId,
        workshop: workshopId
          ? { id: workshopId, code: `W${workshopId}`, name: `Xưởng ${workshopId}` }
          : null,
      });

    describe('findAll / findOne', () => {
      it('user có phạm vi: lọc ở tầng truy vấn bằng itemWhere (giữ phân trang)', async () => {
        getScopeMock.mockResolvedValue(SCOPE_PHUOC_AN);
        prisma.productionInvoice.findMany.mockResolvedValue([]);
        prisma.productionInvoice.count.mockResolvedValue(0);
        await service.findAll({ page: 1, limit: 20, sortOrder: 'desc' } as never, 'u');
        /* eslint-disable @typescript-eslint/no-unsafe-assignment -- jest matcher typing */
        expect(prisma.productionInvoice.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              items: { some: { OR: [{ workshopId: null }, { workshopId: { in: [2n] } }] } },
            }),
          }),
        );
        /* eslint-enable @typescript-eslint/no-unsafe-assignment */
      });

      it('user không giới hạn: không lọc, canManage true', async () => {
        prisma.productionInvoice.findMany.mockResolvedValue([pi({ items: [itemAt(20n, 2n)] })]);
        prisma.productionInvoice.count.mockResolvedValue(1);
        const res = await service.findAll({ page: 1, limit: 20, sortOrder: 'desc' } as never, 'u');
        expect(prisma.productionInvoice.findMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: { items: { some: {} } } }) as unknown,
        );
        expect(res.data[0].canManage).toBe(true);
      });

      it('QLSX Phú An: lệnh Phước An (sơn nhờ) canManage=false, lệnh Phú An và lệnh chưa có xưởng canManage=true', async () => {
        getScopeMock.mockResolvedValue(SCOPE_PHU_AN);
        prisma.productionInvoice.findMany.mockResolvedValue([
          pi({ id: 1n, items: [itemAt(20n, 2n)] }),
          pi({ id: 2n, items: [itemAt(21n, 1n)] }),
          pi({ id: 3n, items: [itemAt(22n, null)] }),
        ]);
        prisma.productionInvoice.count.mockResolvedValue(3);
        const res = await service.findAll({ page: 1, limit: 20, sortOrder: 'desc' } as never, 'u');
        expect(res.data.map((d) => d.canManage)).toEqual([false, true, true]);
        expect(res.data[0].items[0].workshopId).toBe('2');
        expect(res.data[0].items[0].workshopName).toBe('Xưởng 2');
      });

      it('findOne lệnh ngoài phạm vi XEM -> 404; trong phạm vi sơn nhờ -> xem được', async () => {
        getScopeMock.mockResolvedValue(SCOPE_PHUOC_AN);
        prisma.productionInvoice.findUnique.mockResolvedValue(pi({ items: [itemAt(20n, 1n)] }));
        await expect(service.findOne('7', 'u')).rejects.toThrow(NotFoundException);

        getScopeMock.mockResolvedValue(SCOPE_PHU_AN);
        prisma.productionInvoice.findUnique.mockResolvedValue(pi({ items: [itemAt(20n, 2n)] }));
        const dto = await service.findOne('7', 'u');
        expect(dto.canManage).toBe(false);
      });
    });

    describe('gửi Sếp / từ chối lệnh xưởng khác -> 403', () => {
      beforeEach(() => {
        getScopeMock.mockResolvedValue(SCOPE_PHU_AN);
        // Lệnh của Phước An (id 2) - Phú An chỉ xem
        prisma.productionInvoice.findUnique.mockResolvedValue(
          pi({ items: [itemAt(20n, 2n, 'WAITING_QLSX')] }),
        );
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(itemAt(20n, 2n, 'WAITING_QLSX'));
      });

      it('send-to-boss lẻ', async () => {
        await expect(service.sendItemToBoss('7', '20', 'tp', 'Kho', '2', 'u')).rejects.toThrow(
          ForbiddenException,
        );
      });
      it('send-to-boss-batch', async () => {
        await expect(service.sendBatchToBoss('7', 'tp', 'Kho', '2', 'u')).rejects.toThrow(
          ForbiddenException,
        );
      });
      it('reject-by-qlsx lẻ', async () => {
        await expect(service.rejectItemByQlsx('7', '20', 'lý do', 'u')).rejects.toThrow(
          ForbiddenException,
        );
      });
      it('reject-qlsx-batch', async () => {
        await expect(service.rejectBatchByQlsx('7', 'lý do', 'u')).rejects.toThrow(
          ForbiddenException,
        );
      });
      afterEach(() => {
        expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
      });
    });

    describe('gửi Sếp lệnh của chính xưởng mình', () => {
      beforeEach(() => {
        getScopeMock.mockResolvedValue(SCOPE_PHUOC_AN);
        prisma.productionInvoice.findUnique.mockResolvedValue(
          pi({ items: [itemAt(20n, 2n, 'WAITING_QLSX')] }),
        );
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(itemAt(20n, 2n, 'WAITING_QLSX'));
        prisma.workshop.findUnique.mockResolvedValue({
          id: 2n,
          code: 'PHUOC_AN',
          name: 'Xưởng Phước An',
          isActive: true,
        });
      });

      it('gửi workshopId khác xưởng hiện tại của SKU -> 400 "báo KHSX đổi xưởng"', async () => {
        await expect(service.sendBatchToBoss('7', 'tp', 'Kho', '1', 'u')).rejects.toThrow(
          /báo KHSX đổi xưởng/,
        );
        expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
      });

      it('workshopId đúng xưởng hiện tại hoặc thiếu (lấy xưởng hiện tại) -> gửi được', async () => {
        await expect(service.sendBatchToBoss('7', 'tp', 'Kho', '2', 'u')).resolves.toBeDefined();
        await expect(
          service.sendBatchToBoss('7', 'tp', 'Kho', undefined, 'u'),
        ).resolves.toBeDefined();
      });
    });
  });

  // ─── 13/11/2026: xưởng chọn trước khi tính, khoá xưởng lúc gửi QLSX, cờ kiểm lại + chặn Sếp
  // duyệt ───
  describe('xưởng đi theo phương án cắt (13/11/2026)', () => {
    describe('lệnh tạo ra mang sẵn xưởng của phương án', () => {
      const mergeCandidate = (id: bigint) => ({
        ...piItem({ id }),
        productionInvoice: { id: 7n, code: 'PI-7', isMerged: false, deadline: null },
      });
      beforeEach(() => {
        prisma.productionInvoice.create.mockResolvedValue({ id: 50n });
        prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 2 });
        prisma.productionInvoice.findUnique.mockResolvedValue(
          pi({ id: 50n, code: 'PI-50', isMerged: true, salesOrderId: null, salesOrder: null }),
        );
        prisma.productionInvoiceItem.findMany.mockResolvedValue([
          mergeCandidate(20n),
          mergeCandidate(21n),
        ]);
      });
      const movedData = () =>
        (
          (prisma.productionInvoiceItem.updateMany.mock.calls as unknown[][])[0][0] as {
            data: Record<string, unknown>;
          }
        ).data;

      it('mergeItems: solverOptions.workshopId có thật + đang hoạt động -> mọi dòng mang xưởng đó', async () => {
        cuttingProposalsService.assertReadyForInvoice.mockResolvedValueOnce({
          id: 1000n,
          solverOptions: { workshopId: '3' },
        });

        await service.mergeItems(
          { productionInvoiceItemIds: ['20', '21'], cuttingProposalId: '1000' },
          'user-khsx',
        );

        expect(prisma.workshop.findUnique).toHaveBeenCalledWith({ where: { id: 3n } });
        expect(movedData().workshopId).toBe(3n);
      });

      it('Luồng mới 08/12/2026: xưởng đã ngừng dùng / không tồn tại / phương án chưa có xưởng -> 400 bảo KHSX chọn xưởng + tính lại, không tạo lệnh', async () => {
        const run = () =>
          service.mergeItems(
            { productionInvoiceItemIds: ['20', '21'], cuttingProposalId: '1000' },
            'user-khsx',
          );
        cuttingProposalsService.assertReadyForInvoice.mockResolvedValueOnce({
          id: 1000n,
          solverOptions: { workshopId: '3' },
        });
        prisma.workshop.findUnique.mockResolvedValueOnce({ ...workshopPA, isActive: false });
        await expect(run()).rejects.toThrow(/chưa có xưởng.*Tính lại theo xưởng/);

        cuttingProposalsService.assertReadyForInvoice.mockResolvedValueOnce({
          id: 1000n,
          solverOptions: { workshopId: '99' },
        });
        prisma.workshop.findUnique.mockResolvedValueOnce(null);
        await expect(run()).rejects.toThrow(BadRequestException);

        cuttingProposalsService.assertReadyForInvoice.mockResolvedValueOnce({
          id: 1000n,
          solverOptions: {},
        });
        await expect(run()).rejects.toThrow(BadRequestException);
        expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
      });

      it('Luồng mới 08/12/2026: claimSolo phương án chưa có xưởng -> 400, không tạo lệnh', async () => {
        cuttingProposalsService.assertReadyForInvoice.mockResolvedValueOnce({
          id: 1000n,
          solverOptions: { solverMachine: 'tu_dong' },
        });
        await expect(service.claimSolo('20', { cuttingProposalId: '1000' })).rejects.toThrow(
          /chưa có xưởng/,
        );
        expect(prisma.productionInvoice.create).not.toHaveBeenCalled();
      });

      it('bảng nhập từ tool chưa có xưởng -> 400 bảo thống kê Phôi nhập lại, không nhắc nút tính lại', async () => {
        cuttingProposalsService.assertReadyForInvoice.mockResolvedValueOnce({
          id: 1000n,
          solverOptions: {},
        });
        prisma.cuttingProposal.findUnique.mockResolvedValue({ source: 'IMPORT' });
        await expect(service.claimSolo('20', { cuttingProposalId: '1000' })).rejects.toThrow(
          /^Bảng cắt này chưa có xưởng - thống kê Phôi nhập lại bảng cắt/,
        );
      });

      it('claimSolo: dòng mang sẵn xưởng của phương án', async () => {
        prisma.productionInvoiceItem.updateMany.mockResolvedValueOnce({ count: 1 });
        cuttingProposalsService.assertReadyForInvoice.mockResolvedValueOnce({
          id: 1000n,
          solverOptions: { workshopId: '3' },
        });
        prisma.productionInvoiceItem.findUnique.mockResolvedValue({
          id: 20n,
          productionInvoiceId: null,
          salesOrderId: 1n,
          deliveryDeadline: null,
        });
        prisma.productionInvoice.create.mockResolvedValue({ id: 60n });
        prisma.productionInvoiceItem.update.mockResolvedValue({});
        prisma.productionInvoice.findUnique.mockResolvedValue(
          pi({ id: 60n, code: 'PI-60', isMerged: false }),
        );

        await service.claimSolo('20', { cuttingProposalId: '1000' });

        const updated = (
          prisma.productionInvoiceItem.updateMany.mock.calls as unknown[][]
        )[0][0] as {
          data: { workshopId: bigint | null };
        };
        expect(updated.data.workshopId).toBe(3n);
      });
    });

    describe('QLSX gửi Sếp không đổi xưởng (16/11/2026)', () => {
      const heldAtPA = (over: Record<string, unknown> = {}) =>
        piItem({
          id: 20n,
          prodApprovalStatus: 'WAITING_QLSX',
          workshopId: 3n,
          workshop: workshopPA,
          ...over,
        });
      beforeEach(() => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi({ items: [heldAtPA()] }));
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(heldAtPA());
        prisma.workshop.findUnique.mockResolvedValue(workshopMY);
        prisma.cuttingProposal.count.mockResolvedValue(1); // có phương án DRAFT chưa duyệt
      });
      const flagged = () =>
        notificationsService.emit.mock.calls.some(
          (c: unknown[]) => c[0] === 'PI_CUTTING_RECHECK_REQUIRED',
        );

      // 16/11/2026: QLSX (kể cả không gắn xưởng) không đổi xưởng lúc gửi Sếp nữa -> đổi xưởng là việc của KHSX, nên đường gửi Sếp
      // không còn bật cờ kiểm lại với dòng đã có xưởng (trước đây test này kỳ vọng bật cờ + emit).
      const BOSS_WORKSHOP_MSG =
        'Không đổi xưởng khi gửi Sếp - lệnh đang ở Phú An (vừa có thay đổi thì tải lại trang); cần sang xưởng khác thì báo KHSX đổi xưởng';

      it('sendItemToBoss gửi xưởng khác xưởng đang giữ (QLSX không gắn xưởng) -> 400, không ghi, không bật cờ', async () => {
        await expect(
          service.sendItemToBoss('7', '20', 'tp', 'Kho', '4', 'user-qlsx'),
        ).rejects.toThrow(new BadRequestException(BOSS_WORKSHOP_MSG));
        expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
        expect(prisma.productionInvoice.update).not.toHaveBeenCalled();
        expect(flagged()).toBe(false);
      });

      it('sendBatchToBoss gửi xưởng khác -> 400; gửi đúng xưởng đang giữ hoặc thiếu -> qua, không bật cờ', async () => {
        await expect(service.sendBatchToBoss('7', 'tp', 'Kho', '4', 'user-qlsx')).rejects.toThrow(
          new BadRequestException(BOSS_WORKSHOP_MSG),
        );
        expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();

        prisma.workshop.findUnique.mockResolvedValue(workshopPA);
        await expect(
          service.sendBatchToBoss('7', 'tp', 'Kho', '3', 'user-qlsx'),
        ).resolves.toBeDefined();
        await expect(
          service.sendBatchToBoss('7', 'tp', 'Kho', undefined, 'user-qlsx'),
        ).resolves.toBeDefined();
        expect(prisma.productionInvoice.update).not.toHaveBeenCalled();
        expect(flagged()).toBe(false);
      });

      it('dòng chưa có xưởng (dữ liệu cũ) -> QLSX không gắn xưởng vẫn chọn được xưởng, không bật cờ', async () => {
        const noWorkshop = heldAtPA({ workshopId: null, workshop: null });
        prisma.productionInvoice.findUnique.mockResolvedValue(pi({ items: [noWorkshop] }));
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(noWorkshop);
        await expect(
          service.sendItemToBoss('7', '20', 'tp', 'Kho', '4', 'user-qlsx'),
        ).resolves.toBeDefined();
        expect(prisma.productionInvoiceItem.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ workshopId: 4n }) as unknown,
          }),
        );
        expect(prisma.productionInvoice.update).not.toHaveBeenCalled();
      });
    });

    describe('Sếp không duyệt được lệnh đang có cờ kiểm lại', () => {
      const RECHECK_MSG =
        'vừa đổi xưởng - chờ KHSX kiểm lại phương án cắt (bấm "Đã kiểm" ở Tối ưu cắt sắt) rồi mới duyệt được.';

      it('approveItem: cờ bật -> 409 trước mọi tác dụng phụ (không ghi, không tạo lệnh SX, không giữ chỗ/đề xuất mua)', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(
          pi({
            cuttingRecheckRequired: true,
            items: [piItem({ prodApprovalStatus: 'WAITING_BOSS', lsxCode: 'MY-313' })],
          }),
        );
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(
          piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
        );

        await expect(service.approveItem('7', '20', 'user-boss')).rejects.toThrow(
          new ConflictException(`Lệnh MY-313 ${RECHECK_MSG}`),
        );
        expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
        expect(productionOrdersService.createFromApproval).not.toHaveBeenCalled();
        expect(cuttingProposalsService.assertReadyForApproval).not.toHaveBeenCalled();
        expect(cuttingProposalsService.approve).not.toHaveBeenCalled();
        expect(cuttingProposalsService.requestForOrder).not.toHaveBeenCalled();
      });

      it('approveItem: sau khi KHSX bấm "Đã kiểm" (cờ tắt) -> duyệt được', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(
          pi({ cuttingRecheckRequired: false }),
        );
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(
          piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
        );
        prisma.productionInvoiceItem.count.mockResolvedValue(1);

        const result = await service.approveItem('7', '20', 'user-boss');
        expect(result.prodApprovalStatus).toBe('APPROVED');
      });

      it('approveBatch: cờ bật -> 409, không ghi gì; cờ tắt -> duyệt được', async () => {
        const mergedPi = (flag: boolean) =>
          pi({
            id: 50n,
            code: 'PI-50',
            isMerged: true,
            salesOrderId: null,
            salesOrder: null,
            cuttingRecheckRequired: flag,
            items: [
              piItem({ id: 20n, lsxCode: 'MY-313', prodApprovalStatus: 'WAITING_BOSS' }),
              piItem({ id: 21n, lsxCode: 'MY-314', prodApprovalStatus: 'WAITING_BOSS' }),
            ],
          });
        prisma.productionInvoice.findUnique.mockResolvedValue(mergedPi(true));

        await expect(service.approveBatch('50', 'user-boss')).rejects.toThrow(
          new ConflictException(`Lệnh MY-313 + MY-314 ${RECHECK_MSG}`),
        );
        expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalled();
        expect(cuttingProposalsService.findPreSolvedForInvoice).not.toHaveBeenCalled();
        expect(productionOrdersService.createFromApproval).not.toHaveBeenCalled();

        prisma.productionInvoice.findUnique.mockResolvedValue(mergedPi(false));
        prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 2 });
        await expect(service.approveBatch('50', 'user-boss')).resolves.toBeDefined();
      });
    });

    it('T3-17 (26/12): danh sách bỏ lệnh đã huỷ / mọi SKU đã Kết thúc', async () => {
      prisma.productionInvoice.findMany.mockResolvedValue([]);
      await service.listCuttingRecheckPending();
      const [[{ where }]] = prisma.productionInvoice.findMany.mock.calls as [[{ where: unknown }]];
      expect(where).toEqual({
        cuttingRecheckRequired: true,
        status: { not: 'CANCELLED' },
        items: {
          some: {
            cancelledAt: null,
            OR: [
              { productionOrder: { is: null } },
              { productionOrder: { is: { floorStage: { not: 'FINISHED' } } } },
            ],
          },
        },
      });
    });

    it('listCuttingRecheckPending không lọc theo trạng thái duyệt: lệnh chưa duyệt có cờ vẫn hiện', async () => {
      prisma.productionInvoice.findMany.mockResolvedValue([
        pi({
          cuttingRecheckRequired: true,
          cuttingRecheckRequiredAt: new Date('2026-11-13T01:00:00Z'),
          items: [piItem({ prodApprovalStatus: 'WAITING_BOSS', workshop: workshopMY })],
        }),
      ]);

      const rows = await service.listCuttingRecheckPending();

      expect(prisma.productionInvoice.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ cuttingRecheckRequired: true }) as unknown,
        }),
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].workshopName).toBe('Mỹ Yến');
    });

    it('listCuttingRecheckPending: mỗi lệnh kèm nguồn bảng cắt của xưởng mới, đọc cấu hình 1 lần', async () => {
      onlyPhuAnImports();
      prisma.productionInvoice.findMany.mockResolvedValue(
        [PHU_AN.id, PHUOC_AN.id, null].map((workshopId, i) =>
          pi({ id: BigInt(i + 1), items: [piItem({ workshopId })] }),
        ),
      );
      const rows = await service.listCuttingRecheckPending();
      expect(rows.map((r) => r.cutSource)).toEqual(['IMPORT', 'SOLVER', 'SOLVER']);
      expect(prisma.systemConfig.findUnique).toHaveBeenCalledTimes(1);
    });
  });

  describe('confirmCuttingRecheck (cờ cần kiểm lại phương án cắt)', () => {
    beforeEach(() => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({ items: [piItem({ id: 20n, lsxCode: 'MY-313' })] }),
      );
    });

    it('tắt cờ, ghi người + giờ, resolve thông báo, trả PI', async () => {
      prisma.productionInvoice.updateMany.mockResolvedValue({ count: 1 });

      const result = await service.confirmCuttingRecheck('7', 'user-khsx');

      /* eslint-disable @typescript-eslint/no-unsafe-assignment -- jest matcher typing */
      expect(prisma.productionInvoice.updateMany).toHaveBeenCalledWith({
        where: { id: 7n, cuttingRecheckRequired: true },
        data: {
          cuttingRecheckRequired: false,
          cuttingRecheckedAt: expect.any(Date),
          cuttingRecheckedById: 'user-khsx',
        },
      });
      /* eslint-enable @typescript-eslint/no-unsafe-assignment */
      expect(notificationsService.resolve).toHaveBeenCalledWith({
        entityType: 'PRODUCTION_INVOICE',
        entityId: '7',
        types: ['PI_CUTTING_RECHECK_REQUIRED'],
      });
      expect(result.displayCode).toBe('MY-313');
    });

    it('cờ không bật (hoặc người khác vừa bấm) -> 409', async () => {
      prisma.productionInvoice.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.confirmCuttingRecheck('7', 'user-khsx')).rejects.toThrow(
        /MY-313 không có phương án cắt cần kiểm lại/,
      );
      expect(notificationsService.resolve).not.toHaveBeenCalled();
    });
  });

  describe('response: displayCode / lsxCodes / hasMaterialIssue / search (Phần A – Đợt 2)', () => {
    it('PI chưa dòng nào có LSX -> displayCode = mã PI, lsxCodes rỗng', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          cuttingProposals: [],
          items: [piItem({ lsxCode: null }), piItem({ id: 21n, lsxCode: null })],
        }),
      );
      const result = await service.findOne('7');
      expect(result.displayCode).toBe('PI-7');
      expect(result.lsxCodes).toEqual([]);
    });

    it('PI gộp 2 dòng -> displayCode "MY-313 + MY-314"; cùng số ở 2 dòng chỉ hiện 1 lần', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          isMerged: true,
          cuttingProposals: [],
          items: [
            piItem({ id: 20n, lsxCode: 'MY-313' }),
            piItem({ id: 21n, lsxCode: 'MY-314' }),
            piItem({ id: 22n, lsxCode: 'MY-313' }),
          ],
        }),
      );
      const result = await service.findOne('7');
      expect(result.displayCode).toBe('MY-313 + MY-314');
      expect(result.lsxCodes).toEqual(['MY-313', 'MY-314']);
    });

    it('create/update (toResponseDto) cũng có displayCode và lsxCodes, hasMaterialIssue để undefined', async () => {
      prisma.productionInvoice.create.mockResolvedValue(
        pi({ items: [piItem({ lsxCode: 'GP-176' })] }),
      );
      const result = await service.create({});
      expect(result.displayCode).toBe('GP-176');
      expect(result.lsxCodes).toEqual(['GP-176']);
      expect(result.hasMaterialIssue).toBeUndefined();
    });

    it('hasMaterialIssue = true khi có SteelIssue của PI, hoặc MaterialYieldIssue ở production order của dòng bất kỳ', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValueOnce(
        pi({ cuttingProposals: [], _count: { steelIssues: 1 }, items: [piItem()] }),
      );
      expect((await service.findOne('7')).hasMaterialIssue).toBe(true);

      prisma.productionInvoice.findUnique.mockResolvedValueOnce(
        pi({
          cuttingProposals: [],
          _count: { steelIssues: 0 },
          items: [
            piItem({
              productionOrder: {
                mfgProductId: 2n,
                bomRevisionId: 5n,
                cuttingProposals: [],
                _count: { materialYieldIssues: 3 },
              },
            }),
          ],
        }),
      );
      expect((await service.findOne('7')).hasMaterialIssue).toBe(true);

      prisma.productionInvoice.findUnique.mockResolvedValueOnce(
        pi({ cuttingProposals: [], _count: { steelIssues: 0 }, items: [piItem()] }),
      );
      expect((await service.findOne('7')).hasMaterialIssue).toBe(false);
    });

    it('findAll search khớp mã PI HOẶC số LSX của dòng, vẫn giữ điều kiện items: { some: {} }', async () => {
      prisma.productionInvoice.findMany.mockResolvedValue([]);
      prisma.productionInvoice.count.mockResolvedValue(0);
      await service.findAll({ search: 'my-31', page: 1, limit: 10, sortOrder: 'desc' } as never);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- jest.Mock.calls typing
      const args = prisma.productionInvoice.findMany.mock.calls[0][0] as {
        where: Record<string, unknown>;
      };
      expect(args.where).toEqual({
        items: { some: {} },
        AND: [
          {
            OR: [
              { code: { contains: 'my-31', mode: 'insensitive' } },
              { items: { some: { lsxCode: { contains: 'my-31', mode: 'insensitive' } } } },
            ],
          },
        ],
      });
    });

    it('item DTO có workshop: instanceToPlain giữ đủ field con id/code/name và lsxCode', () => {
      const dto = new ProductionInvoiceItemResponseDto({
        id: '20',
        lsxCode: 'MY-313',
        workshop: { id: '3', code: 'PA', name: 'Phú An' },
      });
      const plain = instanceToPlain(dto);
      expect(plain.lsxCode).toBe('MY-313');
      expect(plain.workshop).toEqual({ id: '3', code: 'PA', name: 'Phú An' });
    });
  });

  describe('notifications (Phase 3a, mục 7.2)', () => {
    it('sendItemToBoss() resolve PI_SENT_TO_QLSX khi KHÔNG còn SKU nào khác đang WAITING_QLSX, rồi emit PI_SENT_TO_BOSS', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi()); // items:[] mặc định
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_QLSX' }),
      );
      prisma.productionInvoiceItem.update.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );

      await service.sendItemToBoss('7', '20', 'thanh-pham', 'Kho thành phẩm', '3', 'user-qlsx');

      expect(notificationsService.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          entityType: 'PRODUCTION_INVOICE',
          entityId: '7',
          types: ['PI_SENT_TO_QLSX'],
        }),
      );
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PI_SENT_TO_BOSS',
        expect.objectContaining({
          entityId: '7',
          dedupeKey: 'PI_SENT_TO_BOSS:7',
          params: expect.objectContaining({ count: 1 }) as unknown,
        }),
      );
    });

    it('sendItemToBoss() KHÔNG resolve PI_SENT_TO_QLSX khi còn SKU khác của PI này đang WAITING_QLSX', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({ items: [piItem({ id: 20n, prodApprovalStatus: 'WAITING_QLSX' })] }),
      );
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ id: 21n, prodApprovalStatus: 'WAITING_QLSX' }),
      );
      prisma.productionInvoiceItem.update.mockResolvedValue(
        piItem({ id: 21n, prodApprovalStatus: 'WAITING_BOSS' }),
      );

      await service.sendItemToBoss('7', '21', 'thanh-pham', 'Kho thành phẩm', '3', 'user-qlsx');

      expect(notificationsService.resolve).not.toHaveBeenCalled();
    });

    it('rejectItemByQlsx() resolve PI_SENT_TO_QLSX (item cuối) rồi emit PI_REJECTED_BY_QLSX kèm lý do', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_QLSX' }),
      );
      prisma.productionInvoiceItem.count.mockResolvedValue(0);

      await service.rejectItemByQlsx('7', '20', 'Không đủ kho', 'user-qlsx');

      expect(notificationsService.resolve).toHaveBeenCalledWith(
        expect.objectContaining({ entityId: '7', types: ['PI_SENT_TO_QLSX'] }),
      );
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PI_REJECTED_BY_QLSX',
        expect.objectContaining({
          entityId: '7',
          params: expect.objectContaining({ reason: 'Không đủ kho', count: 1 }) as unknown,
        }),
      );
    });

    it('rejectBatchByQlsx() luôn resolve PI_SENT_TO_QLSX (đòi mọi item đang WAITING_QLSX) và emit count đúng tổng SKU', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          items: [
            piItem({ id: 20n, prodApprovalStatus: 'WAITING_QLSX' }),
            piItem({ id: 21n, prodApprovalStatus: 'WAITING_QLSX' }),
          ],
        }),
      );
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 2 });

      await service.rejectBatchByQlsx('7', 'Hết giờ SX', 'user-qlsx');

      expect(notificationsService.resolve).toHaveBeenCalledWith(
        expect.objectContaining({ entityId: '7', types: ['PI_SENT_TO_QLSX'] }),
      );
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PI_REJECTED_BY_QLSX',
        expect.objectContaining({
          params: expect.objectContaining({ reason: 'Hết giờ SX', count: 2 }) as unknown,
        }),
      );
    });

    it('approveItem() resolve PI_SENT_TO_BOSS (item cuối) rồi emit PI_APPROVED_BY_BOSS', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );
      prisma.productionInvoiceItem.update.mockResolvedValue(
        piItem({ prodApprovalStatus: 'APPROVED' }),
      );
      prisma.productionInvoiceItem.count.mockResolvedValue(0);

      await service.approveItem('7', '20', 'user-boss');

      expect(notificationsService.resolve).toHaveBeenCalledWith(
        expect.objectContaining({ entityId: '7', types: ['PI_SENT_TO_BOSS'] }),
      );
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PI_APPROVED_BY_BOSS',
        expect.objectContaining({
          entityId: '7',
          actorId: 'user-boss',
          params: expect.objectContaining({ count: 1 }) as unknown,
        }),
      );
    });

    it('approveItem() emit PI_PRODUCTION_ORDER_FAILED (entityType item) cho ADMIN khi createFromApproval lỗi', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );
      prisma.productionInvoiceItem.update.mockResolvedValue(
        piItem({ prodApprovalStatus: 'APPROVED' }),
      );
      prisma.productionInvoiceItem.count.mockResolvedValue(0);
      productionOrdersService.createFromApproval.mockRejectedValue(
        new Error('no ACTIVE bom revision'),
      );

      await service.approveItem('7', '20', 'user-boss');

      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PI_PRODUCTION_ORDER_FAILED',
        expect.objectContaining({
          entityId: '20',
          params: expect.objectContaining({
            errorMessage: 'no ACTIVE bom revision',
          }) as unknown,
        }),
      );
    });

    it('approveBatch() luôn resolve PI_SENT_TO_BOSS và emit PI_APPROVED_BY_BOSS count=tổng SKU', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          id: 50n,
          code: 'PI-50',
          isMerged: true,
          items: [
            piItem({ id: 20n, prodApprovalStatus: 'WAITING_BOSS' }),
            piItem({ id: 21n, prodApprovalStatus: 'WAITING_BOSS' }),
          ],
        }),
      );
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 2 });

      await service.approveBatch('50', 'user-boss');

      expect(notificationsService.resolve).toHaveBeenCalledWith(
        expect.objectContaining({ entityId: '50', types: ['PI_SENT_TO_BOSS'] }),
      );
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PI_APPROVED_BY_BOSS',
        expect.objectContaining({ params: expect.objectContaining({ count: 2 }) as unknown }),
      );
    });

    it('rejectItem() resolve PI_SENT_TO_BOSS (item cuối) rồi emit PI_REJECTED_BY_BOSS kèm lý do', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );
      prisma.productionInvoiceItem.update.mockResolvedValue(
        piItem({ prodApprovalStatus: 'REJECTED', rejectReason: 'Thiếu vật tư' }),
      );

      await service.rejectItem('7', '20', 'Thiếu vật tư', 'user-boss');

      expect(notificationsService.resolve).toHaveBeenCalledWith(
        expect.objectContaining({ entityId: '7', types: ['PI_SENT_TO_BOSS'] }),
      );
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PI_REJECTED_BY_BOSS',
        expect.objectContaining({
          params: expect.objectContaining({ reason: 'Thiếu vật tư', count: 1 }) as unknown,
        }),
      );
    });

    const rejects: [string, string, boolean, () => Promise<unknown>][] = [
      ['rejectItem', 'WAITING_BOSS', false, () => service.rejectItem('7', '20', 'x', 'u')],
      ['rejectBatch', 'WAITING_BOSS', true, () => service.rejectBatch('7', 'x', 'u')],
      [
        'rejectItemByQlsx',
        'WAITING_QLSX',
        false,
        () => service.rejectItemByQlsx('7', '20', 'x', 'u'),
      ],
      ['rejectBatchByQlsx', 'WAITING_QLSX', false, () => service.rejectBatchByQlsx('7', 'x', 'u')],
    ];
    it.each(rejects)(
      '%s(): lệnh Phú An báo thống kê Phôi nhập lại, lệnh Phước An (ERP tự tính) thì không',
      async (_name, prodApprovalStatus, isMerged, reject) => {
        onlyPhuAnImports();
        const importedFlagOf = async (workshopId: bigint) => {
          const row = piItem({ prodApprovalStatus, workshopId });
          prisma.productionInvoice.findUnique.mockResolvedValue(pi({ isMerged, items: [row] }));
          prisma.productionInvoiceItem.findUnique.mockResolvedValue(row);
          notificationsService.emit.mockClear();
          await reject();
          const sent = (
            notificationsService.emit.mock.calls as [string, { params: { imported?: boolean } }][]
          ).find(([type]) => type.startsWith('PI_REJECTED_'));
          expect(sent).toBeDefined();
          return sent![1].params.imported;
        };
        expect(await importedFlagOf(PHU_AN.id)).toBe(true);
        expect(await importedFlagOf(PHUOC_AN.id)).toBeUndefined();
      },
    );

    it('rejectBatch() luôn resolve PI_SENT_TO_BOSS và emit count đúng tổng SKU', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          id: 50n,
          code: 'PI-50',
          isMerged: true,
          items: [
            piItem({ id: 20n, prodApprovalStatus: 'WAITING_BOSS' }),
            piItem({ id: 21n, prodApprovalStatus: 'WAITING_BOSS' }),
          ],
        }),
      );
      prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 2 });

      await service.rejectBatch('50', 'Sai kỹ thuật', 'user-boss');

      expect(notificationsService.resolve).toHaveBeenCalledWith(
        expect.objectContaining({ entityId: '50', types: ['PI_SENT_TO_BOSS'] }),
      );
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PI_REJECTED_BY_BOSS',
        expect.objectContaining({
          params: expect.objectContaining({ reason: 'Sai kỹ thuật', count: 2 }) as unknown,
        }),
      );
    });

    it('retryProductionOrder() thành công thì resolve PI_PRODUCTION_ORDER_FAILED (entityType item)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'APPROVED' }),
      );
      prisma.productionOrder.findUnique.mockResolvedValue(null);

      await service.retryProductionOrder('7', '20', 'admin-1');

      expect(notificationsService.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          entityType: 'PRODUCTION_INVOICE_ITEM',
          entityId: '20',
          types: ['PI_PRODUCTION_ORDER_FAILED'],
        }),
      );
    });

    it('lỗi ghi notification (emit/resolve) không được làm hỏng request nghiệp vụ chính (best-effort)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi());
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(
        piItem({ prodApprovalStatus: 'WAITING_BOSS' }),
      );
      prisma.productionInvoiceItem.update.mockResolvedValue(
        piItem({ prodApprovalStatus: 'APPROVED' }),
      );
      prisma.productionInvoiceItem.count.mockResolvedValue(0);
      notificationsService.resolve.mockRejectedValueOnce(new Error('DB down'));
      notificationsService.emit.mockRejectedValueOnce(new Error('DB down'));

      const result = await service.approveItem('7', '20', 'user-boss');

      expect(result.prodApprovalStatus).toBe('APPROVED');
    });
  });

  describe('findOne', () => {
    it('throws 404 for a non-existent PI', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(null);
      await expect(service.findOne('999')).rejects.toThrow(NotFoundException);
    });

    it('PI thường: đọc trạng thái phương án cắt từ ProductionOrder của CHÍNH SKU đó', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          isMerged: false,
          cuttingProposals: [],
          items: [
            piItem({
              productionOrder: {
                mfgProductId: 2n,
                bomRevisionId: 5n,
                cuttingProposals: [
                  { status: 'CALCULATING', requestedAt: new Date('2026-08-14T10:00:00Z') },
                ],
              },
            }),
          ],
        }),
      );

      const result = await service.findOne('7');

      expect(result.items[0].cuttingProposalStatus).toBe('CALCULATING');
      expect(result.items[0].cuttingProposalRequestedAt).toEqual(new Date('2026-08-14T10:00:00Z'));
    });

    it('PI gộp: MỌI SKU đọc chung 1 phương án cấp PI, KHÔNG đọc theo ProductionOrder riêng', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          isMerged: true,
          cuttingProposals: [
            {
              id: 900n,
              status: 'FAILED',
              totalBarsAll: null,
              wastePercentage: null,
              requestedAt: new Date('2026-08-14T11:00:00Z'),
            },
          ],
          items: [
            piItem({
              id: 20n,
              productionOrder: { mfgProductId: 2n, bomRevisionId: 5n, cuttingProposals: [] },
            }),
            piItem({
              id: 21n,
              productionOrder: { mfgProductId: 2n, bomRevisionId: 5n, cuttingProposals: [] },
            }),
          ],
        }),
      );

      const result = await service.findOne('7');

      expect(result.items[0].cuttingProposalStatus).toBe('FAILED');
      expect(result.items[1].cuttingProposalStatus).toBe('FAILED');
      // Tóm tắt phương án neo PI cho QLSX/Sếp xem trên màn duyệt.
      expect(result.cuttingPlan).toEqual({
        proposalId: '900',
        status: 'FAILED',
        totalBars: null,
        wastePercentage: null,
        hasOverThreshold: false,
        extraSegments: 0,
        // Phương án cũ không ghi máy -> MC Laser (mọi phương án trước tính năng máy cắt).
        machine: 'laser',
        source: 'SOLVER',
      });
    });

    it('PI có phương án tính sẵn (Solve trước): trả tổng số cây + % hao hụt để duyệt trên số thật', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          isMerged: false,
          cuttingProposals: [
            {
              id: 901n,
              status: 'DRAFT',
              hasOverThreshold: true,
              totalBarsAll: 387,
              wastePercentage: { toString: () => '0.8', valueOf: () => 0.8 },
              requestedAt: new Date('2026-09-30T10:00:00Z'),
            },
          ],
          items: [piItem({ id: 20n })],
        }),
      );

      const result = await service.findOne('7');

      expect(result.cuttingPlan).toEqual({
        proposalId: '901',
        status: 'DRAFT',
        totalBars: 387,
        wastePercentage: 0.8,
        // QLSX/Sếp phải thấy cảnh báo vượt ngưỡng ngay trên PI.
        hasOverThreshold: true,
        extraSegments: 0,
        machine: 'laser',
        source: 'SOLVER',
      });
    });

    it('cuttingPlan.machine = máy THỰC SỰ đã dùng (requestParams.machine), kể cả khi PI.solverMachine = null (theo mặc định công ty)', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          isMerged: false,
          solverMachine: null,
          cuttingProposals: [
            {
              id: 902n,
              status: 'DRAFT',
              hasOverThreshold: false,
              totalBarsAll: 40,
              wastePercentage: null,
              // Máy đã resolve (đợt ?? mặc định công ty) mà runSolverAndSave ghi vào body gửi solver.
              requestParams: { machine: 'tu_dong', bundle_factors: [14, 16] },
              requestedAt: new Date('2026-10-23T10:00:00Z'),
            },
          ],
          items: [piItem({ id: 20n })],
        }),
      );

      const result = await service.findOne('7');

      expect(result.solverMachine).toBeNull();
      expect(result.cuttingPlan?.machine).toBe('tu_dong');
    });

    it('cuttingPlan.machine: phương án chưa có requestParams.machine -> rơi về máy của PI', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({
          isMerged: false,
          solverMachine: 'tu_dong',
          cuttingProposals: [
            {
              id: 903n,
              status: 'CALCULATING',
              requestedAt: new Date('2026-10-23T10:00:00Z'),
            },
          ],
          items: [piItem({ id: 20n })],
        }),
      );

      const result = await service.findOne('7');

      expect(result.solverMachine).toBe('tu_dong');
      expect(result.cuttingPlan?.machine).toBe('tu_dong');
    });

    it('PI chưa có phương án neo PI -> cuttingPlan null', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(pi({ items: [piItem({ id: 20n })] }));

      const result = await service.findOne('7');

      expect(result.cuttingPlan).toBeNull();
    });

    it('SKU chưa duyệt (chưa có ProductionOrder) -> trạng thái null, không throw', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({ isMerged: false, cuttingProposals: [], items: [piItem({ productionOrder: null })] }),
      );

      const result = await service.findOne('7');

      expect(result.items[0].cuttingProposalStatus).toBeNull();
      expect(result.items[0].bomOutOfDate).toBeNull();
    });

    // Việc 3b (changelog-2026-09-11-bom-revision-ghim-cu-canh-bao.md mục 8) - "Nạp lại định mức"
    // ở ThongKePagePlan.tsx chỉ hiện khi field này true.
    describe('bomOutOfDate', () => {
      it('true khi bomRevisionId đã ghim KHÁC bản ACTIVE hiện tại của sản phẩm', async () => {
        productionOrdersService.fetchActiveBomRevisionIds.mockResolvedValue(new Map([['2', 7n]]));
        prisma.productionInvoice.findUnique.mockResolvedValue(
          pi({
            isMerged: false,
            cuttingProposals: [],
            items: [
              piItem({
                productionOrder: { mfgProductId: 2n, bomRevisionId: 5n, cuttingProposals: [] },
              }),
            ],
          }),
        );

        const result = await service.findOne('7');

        expect(result.items[0].bomOutOfDate).toBe(true);
        expect(productionOrdersService.fetchActiveBomRevisionIds).toHaveBeenCalledWith([2n]);
      });

      it('false khi bomRevisionId đã ghim vẫn đúng bản ACTIVE hiện tại', async () => {
        productionOrdersService.fetchActiveBomRevisionIds.mockResolvedValue(new Map([['2', 5n]]));
        prisma.productionInvoice.findUnique.mockResolvedValue(
          pi({
            isMerged: false,
            cuttingProposals: [],
            items: [
              piItem({
                productionOrder: { mfgProductId: 2n, bomRevisionId: 5n, cuttingProposals: [] },
              }),
            ],
          }),
        );

        const result = await service.findOne('7');

        expect(result.items[0].bomOutOfDate).toBe(false);
      });
    });
  });

  describe('transfer-check (Chuyền kiểm)', () => {
    const productionOrder = { id: 99n, bomRevisionId: 5n, quantity: 10 };
    const bomPieceRow = (overrides: Record<string, unknown> = {}) => ({
      bomRevisionId: 5n,
      pieceId: 30n,
      qtyPerUnit: 2,
      isWoven: true,
      piece: { id: 30n, name: 'Thân trên' },
      ...overrides,
    });

    describe('listTransferCheckPieces', () => {
      it('computes totalQty from BomPiece.qtyPerUnit × ProductionOrder.quantity and sums checked results', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.bomPiece.findMany.mockResolvedValue([bomPieceRow()]);
        prisma.transferCheckResult.findMany.mockResolvedValue([
          { pieceId: 30n, checkedQty: 3, defects: [{ id: 1n }] },
          { pieceId: 30n, checkedQty: 2, defects: [] },
        ]);
        prisma.weavingReceipt.groupBy.mockResolvedValue([{ pieceId: 30n, _sum: { qty: 7 } }]);

        const [result] = await service.listTransferCheckPieces('7', '20');

        expect(result).toMatchObject({
          pieceId: '30',
          pieceName: 'Thân trên',
          totalQty: 20, // 2 qtyPerUnit × 10 quantity
          readyQty: 7, // SUM(WeavingReceipt.qty) - xem WeavingIssuesModule
          checkedQty: 5, // 3 + 2, cộng dồn qua SUM, không phải đọc-rồi-ghi
          defectCount: 1,
        });
      });

      it('readyQty = 0 khi mảnh chưa có WeavingReceipt nào (không crash)', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.bomPiece.findMany.mockResolvedValue([bomPieceRow()]);
        prisma.transferCheckResult.findMany.mockResolvedValue([]);
        prisma.weavingReceipt.groupBy.mockResolvedValue([]);

        const [result] = await service.listTransferCheckPieces('7', '20');

        expect(result.readyQty).toBe(0);
      });

      it('rejects when the item has no ProductionOrder yet (chưa được Sếp duyệt)', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(null);

        await expect(service.listTransferCheckPieces('7', '20')).rejects.toThrow(ConflictException);
      });
    });

    describe('recordTransferCheck', () => {
      it('Lỗi C3: vai không phải thủ kho đúng kho bị 403 TRƯỚC luật nghiệp vụ, không ghi gì', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(
          piItem({ warehouseCode: 'thanh-pham-2' }),
        );
        prisma.warehouse.findUnique.mockResolvedValue({ name: 'Kho thành phẩm 2' });
        const dto = { pieceId: '30', checkedQty: 4 };

        const kho1 = { roles: ['WAREHOUSE_STAFF'], warehouseScope: 'thanh-pham' };
        await expect(service.recordTransferCheck('7', '20', dto, 'u', kho1)).rejects.toThrow(
          'Chỉ thủ kho của Kho thành phẩm 2 hoặc Admin được ghi chuyền kiểm cho SKU này (nếu bạn phụ trách kho đó, đổi kho đang làm sang kho đó rồi thử lại)',
        );
        const khongKho = { roles: ['PLANNER'], warehouseScope: null };
        await expect(service.recordTransferCheck('7', '20', dto, 'u', khongKho)).rejects.toThrow(
          ForbiddenException,
        );
        expect(prisma.productionOrder.findUnique).not.toHaveBeenCalled();
        expect(prisma.transferCheckResult.create).not.toHaveBeenCalled();
      });

      it('Lỗi C3: SKU chưa chọn kho -> chỉ Admin', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        await expect(
          service.recordTransferCheck('7', '20', { pieceId: '30', checkedQty: 4 }, 'u', {
            roles: ['WAREHOUSE_STAFF'],
            warehouseScope: 'thanh-pham',
          }),
        ).rejects.toThrow('chưa chọn kho thành phẩm');
      });

      it('creates a new check row (append-only) with defects and returns the updated aggregate', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.bomPiece.findUnique.mockResolvedValue(bomPieceRow());
        prisma.bomPiece.findMany.mockResolvedValue([bomPieceRow()]);
        prisma.transferCheckResult.create.mockResolvedValue({ id: 100n });
        prisma.transferCheckResult.findMany.mockResolvedValue([
          { pieceId: 30n, checkedQty: 4, defects: [{ id: 1n }] },
        ]);

        const result = await service.recordTransferCheck(
          '7',
          '20',
          { pieceId: '30', checkedQty: 4, defects: [{ reason: 'Móp góc' }] },
          'user-kho',
          ADMIN_ACTOR,
        );

        expect(prisma.transferCheckResult.create).toHaveBeenCalledWith(
          expect.objectContaining({
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
            data: expect.objectContaining({
              productionInvoiceItemId: 20n,
              pieceId: 30n,
              checkedQty: 4,
              checkedById: 'user-kho',

              defects: { create: [{ reason: 'Móp góc', imageUrl: undefined }] },
            }),
          }),
        );
        expect(result.checkedQty).toBe(4);
        expect(result.defectCount).toBe(1);
      });

      // Phase 3b, nhóm 7.5-v, changelog 2026-09-25 mục 24.
      it('emit TRANSFER_CHECK_DEFECT_FOUND khi có defects - đúng piCode/pieceName/defectCount/reason (lỗi đầu tiên)', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.bomPiece.findUnique.mockResolvedValue(bomPieceRow());
        prisma.bomPiece.findMany.mockResolvedValue([bomPieceRow()]);
        prisma.transferCheckResult.create.mockResolvedValue({ id: 100n });
        prisma.transferCheckResult.findMany.mockResolvedValue([
          { pieceId: 30n, checkedQty: 4, defects: [{ id: 1n }, { id: 2n }] },
        ]);

        await service.recordTransferCheck(
          '7',
          '20',
          {
            pieceId: '30',
            checkedQty: 4,
            defects: [{ reason: 'Móp góc' }, { reason: 'Trầy sơn' }],
          },
          'user-kho',
          ADMIN_ACTOR,
        );

        expect(notificationsService.emit).toHaveBeenCalledWith('TRANSFER_CHECK_DEFECT_FOUND', {
          entityId: '100',
          params: {
            piCode: 'PI-7',
            pieceName: 'Thân trên',
            defectCount: 2,
            reason: 'Móp góc',
            // E06 (05/12): tin ghi rõ số lỗi + tên mảnh.
            defectQty: 2,
            itemLabel: 'Thân trên',
          },
        });
      });

      it('KHÔNG emit TRANSFER_CHECK_DEFECT_FOUND khi kiểm không có lỗi', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.bomPiece.findUnique.mockResolvedValue(bomPieceRow());
        prisma.bomPiece.findMany.mockResolvedValue([bomPieceRow()]);
        prisma.transferCheckResult.create.mockResolvedValue({ id: 101n });
        prisma.transferCheckResult.findMany.mockResolvedValue([
          { pieceId: 30n, checkedQty: 4, defects: [] },
        ]);

        await service.recordTransferCheck(
          '7',
          '20',
          { pieceId: '30', checkedQty: 4 },
          'user-kho',
          ADMIN_ACTOR,
        );

        expect(notificationsService.emit).not.toHaveBeenCalled();
      });

      it('chặn kiểm vượt "Hiện có" của mảnh có đan (SUM WeavingReceipt trừ đã kiểm)', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.bomPiece.findUnique.mockResolvedValue(bomPieceRow());
        prisma.weavingReceipt.aggregate.mockResolvedValue({ _sum: { qty: 10 } });
        prisma.transferCheckResult.aggregate.mockResolvedValue({ _sum: { checkedQty: 7 } });

        await expect(
          service.recordTransferCheck(
            '7',
            '20',
            { pieceId: '30', checkedQty: 4 },
            'user-kho',
            ADMIN_ACTOR,
          ),
        ).rejects.toThrow(BadRequestException);
        expect(prisma.transferCheckResult.create).not.toHaveBeenCalled();
      });

      it('mảnh không đan lấy "Hiện có" từ phiếu chuyển kho CONFIRMED, không đọc WeavingReceipt', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.bomPiece.findUnique.mockResolvedValue(bomPieceRow({ isWoven: false }));
        prisma.bomPiece.findMany.mockResolvedValue([bomPieceRow({ isWoven: false })]);
        prisma.transferCheckResult.findMany.mockResolvedValue([]);
        prisma.warehouseTransferPieceItem.aggregate.mockResolvedValue({ _sum: { quantity: 3 } });

        await expect(
          service.recordTransferCheck(
            '7',
            '20',
            { pieceId: '30', checkedQty: 4 },
            'user-kho',
            ADMIN_ACTOR,
          ),
        ).rejects.toThrow(BadRequestException);
        expect(prisma.weavingReceipt.aggregate).not.toHaveBeenCalled();

        await service.recordTransferCheck(
          '7',
          '20',
          { pieceId: '30', checkedQty: 3 },
          'user-kho',
          ADMIN_ACTOR,
        );
        expect(prisma.transferCheckResult.create).toHaveBeenCalledTimes(1);
      });

      it('rejects a piece that is not part of the item BOM instead of silently recording it', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.bomPiece.findUnique.mockResolvedValue(null);
        prisma.piece.findUnique.mockResolvedValue({ name: 'Mảnh tựa' });

        await expect(
          service.recordTransferCheck(
            '7',
            '20',
            { pieceId: '999', checkedQty: 1 },
            'user-kho',
            ADMIN_ACTOR,
          ),
        ).rejects.toThrow(/^Mảnh Mảnh tựa không thuộc định mức \(BOM\) của SKU SKU-01$/);
        expect(prisma.transferCheckResult.create).not.toHaveBeenCalled();
      });

      it('2 lần kiểm liên tiếp cùng 1 mảnh cộng dồn đúng, không ghi đè lẫn nhau', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.bomPiece.findUnique.mockResolvedValue(bomPieceRow());
        prisma.bomPiece.findMany.mockResolvedValue([bomPieceRow()]);
        prisma.transferCheckResult.findMany
          .mockResolvedValueOnce([{ pieceId: 30n, checkedQty: 3, defects: [] }])
          .mockResolvedValueOnce([
            { pieceId: 30n, checkedQty: 3, defects: [] },
            { pieceId: 30n, checkedQty: 2, defects: [] },
          ]);

        const first = await service.recordTransferCheck(
          '7',
          '20',
          { pieceId: '30', checkedQty: 3 },
          'user-kho',
          ADMIN_ACTOR,
        );
        const second = await service.recordTransferCheck(
          '7',
          '20',
          { pieceId: '30', checkedQty: 2 },
          'user-kho',
          ADMIN_ACTOR,
        );

        expect(first.checkedQty).toBe(3);
        expect(second.checkedQty).toBe(5);
        expect(prisma.transferCheckResult.create).toHaveBeenCalledTimes(2);
      });

      it('ném ConflictException khi PI chưa có SKU nào được QLSX bấm "Bắt đầu" (2026-08-31)', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.productionOrder.findFirst.mockResolvedValue(null);

        await expect(
          service.recordTransferCheck(
            '7',
            '20',
            { pieceId: '30', checkedQty: 1 },
            'user-kho',
            ADMIN_ACTOR,
          ),
        ).rejects.toThrow(ConflictException);
        expect(prisma.transferCheckResult.create).not.toHaveBeenCalled();
      });
    });

    describe('listTransferCheckPiecesBatch (2026-08-31 - gộp nhiều item 1 lần cho Bảng thống kê)', () => {
      it('mảng rỗng - trả {} ngay, không query gì', async () => {
        const result = await service.listTransferCheckPiecesBatch([]);

        expect(result).toEqual({});
        expect(prisma.productionOrder.findMany).not.toHaveBeenCalled();
      });

      it('không item nào có ProductionOrder - trả {} pre-seed cho mọi id, không query bomPiece/transferCheckResult/weavingReceipt', async () => {
        prisma.productionOrder.findMany.mockResolvedValue([]);

        const result = await service.listTransferCheckPiecesBatch(['20', '21']);

        expect(result).toEqual({ '20': [], '21': [] });
        expect(prisma.bomPiece.findMany).not.toHaveBeenCalled();
        expect(prisma.transferCheckResult.findMany).not.toHaveBeenCalled();
        expect(prisma.weavingReceipt.groupBy).not.toHaveBeenCalled();
      });

      it('item không có ProductionOrder riêng vẫn trả [] thay vì throw (khác bản đơn ném ConflictException)', async () => {
        const orderFor20 = {
          id: 99n,
          bomRevisionId: 5n,
          quantity: 10,
          productionInvoiceItemId: 20n,
        };
        prisma.productionOrder.findMany.mockResolvedValue([orderFor20]);
        prisma.bomPiece.findMany.mockResolvedValue([bomPieceRow()]);
        prisma.transferCheckResult.findMany.mockResolvedValue([]);

        const result = await service.listTransferCheckPiecesBatch(['20', '21']);

        expect(result['20']).toHaveLength(1);
        expect(result['21']).toEqual([]); // item 21 không có order - [] chứ không throw
      });

      it('trả đúng totalQty/readyQty/checkedQty/defectCount cho 1 item, khớp listTransferCheckPieces', async () => {
        const orderFor20 = {
          id: 99n,
          bomRevisionId: 5n,
          quantity: 10,
          productionInvoiceItemId: 20n,
        };
        prisma.productionOrder.findMany.mockResolvedValue([orderFor20]);
        prisma.bomPiece.findMany.mockResolvedValue([bomPieceRow()]);
        prisma.transferCheckResult.findMany.mockResolvedValue([
          { productionInvoiceItemId: 20n, pieceId: 30n, checkedQty: 3, defects: [{ id: 1n }] },
          { productionInvoiceItemId: 20n, pieceId: 30n, checkedQty: 2, defects: [] },
        ]);
        prisma.weavingReceipt.groupBy.mockResolvedValue([
          { pieceId: 30n, productionOrderId: 99n, _sum: { qty: 7 } },
        ]);

        const result = await service.listTransferCheckPiecesBatch(['20']);

        expect(result['20'][0]).toMatchObject({
          pieceId: '30',
          pieceName: 'Thân trên',
          totalQty: 20,
          readyQty: 7,
          checkedQty: 5,
          defectCount: 1,
        });
      });

      it('2 item khác order CÙNG pieceId - readyQty không lẫn giữa 2 order (key gộp cả productionOrderId lẫn pieceId, khác bản đơn chỉ key theo pieceId)', async () => {
        const order20 = { id: 99n, bomRevisionId: 5n, quantity: 10, productionInvoiceItemId: 20n };
        const order21 = { id: 100n, bomRevisionId: 5n, quantity: 10, productionInvoiceItemId: 21n };
        prisma.productionOrder.findMany.mockResolvedValue([order20, order21]);
        prisma.bomPiece.findMany.mockResolvedValue([bomPieceRow()]);
        prisma.transferCheckResult.findMany.mockResolvedValue([]);
        prisma.weavingReceipt.groupBy.mockResolvedValue([
          { pieceId: 30n, productionOrderId: 99n, _sum: { qty: 7 } },
          { pieceId: 30n, productionOrderId: 100n, _sum: { qty: 12 } },
        ]);

        const result = await service.listTransferCheckPiecesBatch(['20', '21']);

        expect(result['20'][0].readyQty).toBe(7);
        expect(result['21'][0].readyQty).toBe(12);
        // Cùng bomRevisionId (5n) cho cả 2 order - chỉ query bomPiece.findMany đúng 1 lần cho cả batch.
        expect(prisma.bomPiece.findMany).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('packaging (Đóng gói)', () => {
    const productionOrder = { id: 99n, bomRevisionId: 5n, quantity: 10 };

    describe('getPackaging', () => {
      it('computes totalQty from ProductionOrder.quantity and packedQty via SUM', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.packagingRecord.aggregate.mockResolvedValue({ _sum: { boxesPacked: 4 } });

        const result = await service.getPackaging('7', '20');

        expect(result).toMatchObject({ totalQty: 10, packedQty: 4, remainingQty: 6 });
        // Không bật chặn theo chuyền kiểm: đóng được hết phần còn lại của lệnh.
        expect(result).toMatchObject({ availableQty: 6, setsPassed: null, inTransitQty: 0 });
      });

      it('packedQty = 0 khi chưa đóng gói lần nào (không crash)', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.packagingRecord.aggregate.mockResolvedValue({ _sum: { boxesPacked: null } });

        const result = await service.getPackaging('7', '20');

        expect(result).toMatchObject({ totalQty: 10, packedQty: 0, remainingQty: 10 });
      });

      it('rejects when the item has no ProductionOrder yet (chưa được Sếp duyệt)', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(null);

        await expect(service.getPackaging('7', '20')).rejects.toThrow(ConflictException);
      });
    });

    describe('recordPackaging', () => {
      it('Lỗi C3: vai sai bị 403 TRƯỚC luật nghiệp vụ, không ghi gì', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(
          piItem({ warehouseCode: 'thanh-pham-2' }),
        );
        prisma.warehouse.findUnique.mockResolvedValue(null);
        await expect(
          service.recordPackaging('7', '20', { boxesPacked: 1 }, 'u', {
            roles: ['PLANNER'],
            warehouseScope: null,
          }),
        ).rejects.toThrow("Chỉ thủ kho của kho 'thanh-pham-2' hoặc Admin được ghi đóng gói");
        expect(prisma.productionOrder.findUnique).not.toHaveBeenCalled();
        expect(prisma.packagingRecord.create).not.toHaveBeenCalled();
      });

      it('Lỗi C3: thủ kho đúng kho qua kiểm quyền; đường QR recordPackagingEntry không kiểm thủ kho', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(
          piItem({ warehouseCode: 'thanh-pham-2' }),
        );
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.packagingRecord.aggregate.mockResolvedValue({
          _sum: { boxesPacked: productionOrder.quantity },
        });
        // Đúng kho: qua kiểm quyền, dừng ở luật vượt số (400)
        await expect(
          service.recordPackaging('7', '20', { boxesPacked: 1 }, 'u', {
            roles: ['WAREHOUSE_STAFF'],
            warehouseScope: 'thanh-pham-2',
          }),
        ).rejects.toThrow(BadRequestException);
        // Lõi dùng chung (QR) không đòi vai: vẫn tới luật nghiệp vụ, không 403
        await expect(
          service.recordPackagingEntry({
            piId: '7',
            itemId: '20',
            boxesPacked: 1,
            actorUserId: 'cong-nhan',
          }),
        ).rejects.toThrow(BadRequestException);
        // Chỉ đường nhập tay đọc công tắc kho (1 lần); lõi QR không đọc.
        expect(prisma.warehouse.findUnique).toHaveBeenCalledTimes(1);
      });

      it('L4 16/11: khoá theo SKU TRƯỚC khi đọc số đã đóng; vượt trần thì không ghi', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.packagingRecord.aggregate.mockResolvedValue({
          _sum: { boxesPacked: productionOrder.quantity },
        });

        await expect(
          service.recordPackaging('7', '20', { boxesPacked: 1 }, 'user-kho', ADMIN_ACTOR),
        ).rejects.toThrow(BadRequestException);

        expect(prisma.$executeRaw).toHaveBeenCalled();
        expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
          prisma.packagingRecord.aggregate.mock.invocationCallOrder[0],
        );
        expect(prisma.packagingRecord.create).not.toHaveBeenCalled();
      });

      it('Phiếu chuyển kho thành phẩm 22/12: hàng đang chuyển tới giữ chỗ - đóng thêm vượt phần còn lại thì 400', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.packagingRecord.aggregate.mockResolvedValue({
          _sum: { boxesPacked: productionOrder.quantity - 3 },
        });
        prisma.cancelledGoodsTransfer.aggregate.mockResolvedValue({ _sum: { qty: 2 } });

        await expect(
          service.recordPackaging('7', '20', { boxesPacked: 2 }, 'user-kho', ADMIN_ACTOR),
        ).rejects.toThrow('chỉ đóng thêm được 1 bộ');
        expect(prisma.packagingRecord.create).not.toHaveBeenCalled();
      });

      describe('CK / ĐG ghi tên (09/12/2026)', () => {
        const WORKER = '11111111-1111-4111-8111-111111111111';
        const keeper = { roles: ['WAREHOUSE_STAFF'], warehouseScope: 'thanh-pham-2' };
        const worker = (over: Record<string, unknown> = {}) => ({
          id: WORKER,
          username: 'cn1',
          firstName: 'An',
          lastName: 'Nguyen',
          isActive: true,
          deletedAt: null,
          mfgRole: 'DONG_GOI',
          warehouseScope: 'thanh-pham-2',
          roles: [{ role: { name: 'FLOOR_WORKER' } }],
          ...over,
        });
        beforeEach(() => {
          prisma.productionInvoice.findUnique.mockResolvedValue(pi());
          prisma.productionInvoiceItem.findUnique.mockResolvedValue(
            piItem({ warehouseCode: 'thanh-pham-2' }),
          );
          prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
          prisma.packagingRecord.aggregate
            .mockResolvedValueOnce({ _sum: { boxesPacked: 0 } })
            .mockResolvedValueOnce({ _sum: { boxesPacked: 2 } });
        });

        it('kho bật, thiếu workerId: 400 "Chọn công nhân đã làm", không ghi', async () => {
          prisma.warehouse.findUnique.mockResolvedValue({
            name: 'Kho TP 2',
            statsEntryEnabled: true,
          });
          await expect(
            service.recordPackaging('7', '20', { boxesPacked: 2 }, 'u', keeper),
          ).rejects.toThrow('Chọn công nhân đã làm');
          expect(prisma.packagingRecord.create).not.toHaveBeenCalled();
        });

        it('kho bật, công nhân sai tổ: 400 nêu tên + tổ + kho, không ghi', async () => {
          prisma.warehouse.findUnique.mockResolvedValue({
            name: 'Kho TP 2',
            statsEntryEnabled: true,
          });
          prisma.user.findUnique.mockResolvedValue(worker({ mfgRole: 'CHUYEN_KIEM' }));
          await expect(
            service.recordPackaging('7', '20', { boxesPacked: 2, workerId: WORKER }, 'u', keeper),
          ).rejects.toThrow('Nguyen An không thuộc tổ Đóng gói của Kho TP 2');
          expect(prisma.packagingRecord.create).not.toHaveBeenCalled();
        });

        it('kho bật, công nhân khác kho: 400', async () => {
          prisma.warehouse.findUnique.mockResolvedValue({
            name: 'Kho TP 2',
            statsEntryEnabled: true,
          });
          prisma.user.findUnique.mockResolvedValue(worker({ warehouseScope: 'thanh-pham-1' }));
          await expect(
            service.recordPackaging('7', '20', { boxesPacked: 2, workerId: WORKER }, 'u', keeper),
          ).rejects.toThrow('không thuộc tổ Đóng gói của Kho TP 2');
        });

        it('kho bật, công nhân đúng: ghi workerId, packedById vẫn là người nhập', async () => {
          prisma.warehouse.findUnique.mockResolvedValue({
            name: 'Kho TP 2',
            statsEntryEnabled: true,
          });
          prisma.user.findUnique.mockResolvedValue(worker());
          await service.recordPackaging(
            '7',
            '20',
            { boxesPacked: 2, workerId: WORKER },
            'u',
            keeper,
          );
          expect(prisma.packagingRecord.create).toHaveBeenCalledWith({
            data: expect.objectContaining({ packedById: 'u', workerId: WORKER }) as unknown,
          });
        });

        it('kho tắt, không chọn: ghi như cũ (không workerId)', async () => {
          prisma.warehouse.findUnique.mockResolvedValue({
            name: 'Kho TP 2',
            statsEntryEnabled: false,
          });
          await service.recordPackaging('7', '20', { boxesPacked: 2 }, 'u', keeper);
          expect(prisma.user.findUnique).not.toHaveBeenCalled();
          const arg = (
            prisma.packagingRecord.create.mock.calls as [{ data: { workerId?: string } }][]
          )[0][0];
          expect(arg.data.workerId).toBeUndefined();
        });

        it('kho tắt, có chọn: vẫn kiểm rồi lưu', async () => {
          prisma.warehouse.findUnique.mockResolvedValue({
            name: 'Kho TP 2',
            statsEntryEnabled: false,
          });
          prisma.user.findUnique.mockResolvedValue(worker({ isActive: false }));
          await expect(
            service.recordPackaging('7', '20', { boxesPacked: 2, workerId: WORKER }, 'u', keeper),
          ).rejects.toThrow('đã bị khoá');
        });

        it('quyền kiểm TRƯỚC công nhân: vai sai vẫn 403', async () => {
          prisma.warehouse.findUnique.mockResolvedValue({
            name: 'Kho TP 2',
            statsEntryEnabled: true,
          });
          await expect(
            service.recordPackaging('7', '20', { boxesPacked: 2 }, 'u', {
              roles: ['PLANNER'],
              warehouseScope: null,
            }),
          ).rejects.toThrow(ForbiddenException);
          expect(prisma.user.findUnique).not.toHaveBeenCalled();
        });

        it('chuyền kiểm kho bật thiếu workerId: 400, không tới luật nghiệp vụ', async () => {
          prisma.warehouse.findUnique.mockResolvedValue({
            name: 'Kho TP 2',
            statsEntryEnabled: true,
          });
          await expect(
            service.recordTransferCheck('7', '20', { pieceId: '30', checkedQty: 1 }, 'u', keeper),
          ).rejects.toThrow('Chọn công nhân đã làm');
          expect(prisma.transferCheckResult.create).not.toHaveBeenCalled();
        });

        it('fg-workers: Admin xem được, thủ kho kho khác bị 403, kind sai bị 400 ở DTO', async () => {
          prisma.warehouse.findUnique.mockResolvedValue({
            name: 'Kho TP 2',
            statsEntryEnabled: true,
          });
          prisma.user.findMany.mockResolvedValue([
            { id: WORKER, username: 'cn1', firstName: 'An', lastName: 'Nguyen', pinPending: true },
          ]);
          const res = await service.listFgWorkersForItem('7', '20', 'PACKAGING', ADMIN_ACTOR);
          expect(res).toEqual({
            enabled: true,
            warehouseCode: 'thanh-pham-2',
            warehouseName: 'Kho TP 2',
            workers: [{ id: WORKER, name: 'Nguyen An', username: 'cn1', pinPending: true }],
          });
          await expect(
            service.listFgWorkersForItem('7', '20', 'PACKAGING', {
              roles: ['WAREHOUSE_STAFF'],
              warehouseScope: 'thanh-pham-1',
            }),
          ).rejects.toThrow(ForbiddenException);
        });

        it('fg-entry/recent: vai khác Admin / thủ kho bị 403', async () => {
          await expect(
            service.listRecentFgEntries('PACKAGING', 20, { id: 'u', roles: ['PLANNER'] }),
          ).rejects.toThrow('Chỉ thủ kho thành phẩm hoặc Admin xem được');
        });
      });

      it('creates a new record (append-only) and returns the updated aggregate', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.packagingRecord.aggregate
          .mockResolvedValueOnce({ _sum: { boxesPacked: 4 } })
          .mockResolvedValueOnce({ _sum: { boxesPacked: 6 } });

        const result = await service.recordPackaging(
          '7',
          '20',
          { boxesPacked: 2, note: 'Đợt 2' },
          'user-kho',
          ADMIN_ACTOR,
        );

        expect(prisma.packagingRecord.create).toHaveBeenCalledWith({
          data: {
            productionInvoiceItemId: 20n,
            boxesPacked: 2,
            note: 'Đợt 2',
            packedById: 'user-kho',
          },
        });
        expect(result).toMatchObject({ totalQty: 10, packedQty: 6, remainingQty: 4 });
      });

      // Phase 3b, nhóm 7.5-vi, changelog 2026-09-25 mục 25.
      it('emit PI_ITEM_PACKAGING_COMPLETE khi đóng ĐỦ totalQty VÀ item có gắn đơn hàng', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(
          piItem({ salesOrderId: 1n, salesOrder: { orderCode: 'PO-31' } }),
        );
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.packagingRecord.aggregate
          .mockResolvedValueOnce({ _sum: { boxesPacked: 8 } })
          .mockResolvedValueOnce({ _sum: { boxesPacked: 10 } });

        await service.recordPackaging('7', '20', { boxesPacked: 2 }, 'user-kho', ADMIN_ACTOR);

        expect(notificationsService.emit).toHaveBeenCalledWith('PI_ITEM_PACKAGING_COMPLETE', {
          entityId: '20',
          params: {
            piCode: 'PI-7',
            factoryCode: mfgProduct.factoryCode,
            productName: mfgProduct.name,
            salesOrderCode: 'PO-31',
          },
        });
      });

      it('KHÔNG emit khi đóng CHƯA đủ totalQty (còn phải đóng thêm)', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(
          piItem({ salesOrderId: 1n, salesOrder: { orderCode: 'PO-31' } }),
        );
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.packagingRecord.aggregate
          .mockResolvedValueOnce({ _sum: { boxesPacked: 4 } })
          .mockResolvedValueOnce({ _sum: { boxesPacked: 6 } });

        await service.recordPackaging('7', '20', { boxesPacked: 2 }, 'user-kho', ADMIN_ACTOR);

        expect(notificationsService.emit).not.toHaveBeenCalled();
      });

      it('KHÔNG emit PI_ITEM_PACKAGING_COMPLETE khi đóng ĐỦ nhưng item KHÔNG gắn đơn hàng nào (SalesOrder null)', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.packagingRecord.aggregate
          .mockResolvedValueOnce({ _sum: { boxesPacked: 8 } })
          .mockResolvedValueOnce({ _sum: { boxesPacked: 10 } });

        await service.recordPackaging('7', '20', { boxesPacked: 2 }, 'user-kho', ADMIN_ACTOR);

        expect(notificationsService.emit).not.toHaveBeenCalledWith(
          'PI_ITEM_PACKAGING_COMPLETE',
          expect.anything(),
        );
      });

      // N1 (18/11/2026): nhắc QLSX bấm "Kết thúc" khi SKU vừa đóng đủ.
      describe('PI_ITEM_READY_TO_FINISH', () => {
        const readyParams = {
          piCode: 'PI-7',
          piId: '7',
          itemId: '20',
          factoryCode: mfgProduct.factoryCode,
          productName: mfgProduct.name,
          quantity: 10,
        };

        it('vừa đủ, item CÓ đơn bán -> emit cả tin Kết thúc lẫn tin đã đóng gói xong cho Kinh doanh', async () => {
          prisma.productionInvoice.findUnique.mockResolvedValue(pi());
          prisma.productionInvoiceItem.findUnique.mockResolvedValue(
            piItem({ salesOrderId: 1n, salesOrder: { orderCode: 'PO-31' } }),
          );
          prisma.productionOrder.findUnique.mockResolvedValue({
            ...productionOrder,
            floorStage: 'ACTIVE',
          });
          prisma.packagingRecord.aggregate
            .mockResolvedValueOnce({ _sum: { boxesPacked: 8 } })
            .mockResolvedValueOnce({ _sum: { boxesPacked: 10 } });
          await service.recordPackaging('7', '20', { boxesPacked: 2 }, 'user-kho', ADMIN_ACTOR);

          expect(notificationsService.emit).toHaveBeenCalledWith('PI_ITEM_READY_TO_FINISH', {
            entityId: '20',
            dedupeKey: 'pi-item-ready-to-finish:20',
            params: readyParams,
          });
          expect(notificationsService.emit).toHaveBeenCalledWith(
            'PI_ITEM_PACKAGING_COMPLETE',
            expect.anything(),
          );
        });

        it('vừa đủ, item KHÔNG có đơn bán -> vẫn emit tin Kết thúc, không có tin Kinh doanh', async () => {
          prisma.productionInvoice.findUnique.mockResolvedValue(pi());
          prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
          prisma.productionOrder.findUnique.mockResolvedValue({
            ...productionOrder,
            floorStage: 'ACTIVE',
          });
          prisma.packagingRecord.aggregate
            .mockResolvedValueOnce({ _sum: { boxesPacked: 8 } })
            .mockResolvedValueOnce({ _sum: { boxesPacked: 10 } });
          await service.recordPackaging('7', '20', { boxesPacked: 2 }, 'user-kho', ADMIN_ACTOR);

          expect(notificationsService.emit).toHaveBeenCalledTimes(1);
          expect(notificationsService.emit).toHaveBeenCalledWith(
            'PI_ITEM_READY_TO_FINISH',
            expect.objectContaining({ entityId: '20' }),
          );
        });

        it('chưa đủ -> không emit tin Kết thúc', async () => {
          prisma.productionInvoice.findUnique.mockResolvedValue(pi());
          prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
          prisma.productionOrder.findUnique.mockResolvedValue({
            ...productionOrder,
            floorStage: 'ACTIVE',
          });
          prisma.packagingRecord.aggregate
            .mockResolvedValueOnce({ _sum: { boxesPacked: 4 } })
            .mockResolvedValueOnce({ _sum: { boxesPacked: 6 } });
          await service.recordPackaging('7', '20', { boxesPacked: 2 }, 'user-kho', ADMIN_ACTOR);

          expect(notificationsService.emit).not.toHaveBeenCalledWith(
            'PI_ITEM_READY_TO_FINISH',
            expect.anything(),
          );
        });

        it('SKU đã Kết thúc (FINISHED) rồi mới đóng nốt -> không emit', async () => {
          prisma.productionInvoice.findUnique.mockResolvedValue(pi());
          prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
          prisma.productionOrder.findUnique.mockResolvedValue({
            ...productionOrder,
            floorStage: 'FINISHED',
          });
          prisma.packagingRecord.aggregate
            .mockResolvedValueOnce({ _sum: { boxesPacked: 8 } })
            .mockResolvedValueOnce({ _sum: { boxesPacked: 10 } });
          await service.recordPackaging('7', '20', { boxesPacked: 2 }, 'user-kho', ADMIN_ACTOR);

          expect(notificationsService.emit).not.toHaveBeenCalledWith(
            'PI_ITEM_READY_TO_FINISH',
            expect.anything(),
          );
        });

        it('emit lỗi -> chỉ ghi log, vẫn ghi đóng gói thành công', async () => {
          prisma.productionInvoice.findUnique.mockResolvedValue(pi());
          prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
          prisma.productionOrder.findUnique.mockResolvedValue({
            ...productionOrder,
            floorStage: 'ACTIVE',
          });
          prisma.packagingRecord.aggregate
            .mockResolvedValueOnce({ _sum: { boxesPacked: 8 } })
            .mockResolvedValueOnce({ _sum: { boxesPacked: 10 } });
          notificationsService.emit.mockRejectedValue(new Error('boom'));

          await expect(
            service.recordPackaging('7', '20', { boxesPacked: 2 }, 'user-kho', ADMIN_ACTOR),
          ).resolves.toMatchObject({ packedQty: 10 });
        });
      });

      it('rejects khi vượt quá totalQty (không chặn theo readyQty/checkedQty của Chuyền kiểm)', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.packagingRecord.aggregate.mockResolvedValue({ _sum: { boxesPacked: 9 } });

        await expect(
          service.recordPackaging('7', '20', { boxesPacked: 2 }, 'user-kho', ADMIN_ACTOR),
        ).rejects.toThrow(BadRequestException);
        expect(prisma.packagingRecord.create).not.toHaveBeenCalled();
      });

      it('V17: câu vượt totalQty gọi SKU bằng mã SKU, không lộ id số', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.packagingRecord.aggregate.mockResolvedValue({ _sum: { boxesPacked: 9 } });

        await expect(
          service.recordPackaging('7', '20', { boxesPacked: 2 }, 'user-kho', ADMIN_ACTOR),
        ).rejects.toThrow(/cho SKU SKU-01 \(tổng/);
      });

      it('V17: câu chưa có lệnh xưởng gọi SKU bằng mã SKU', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(null);

        await expect(
          service.recordPackaging('7', '20', { boxesPacked: 2 }, 'user-kho', ADMIN_ACTOR),
        ).rejects.toThrow(/^SKU SKU-01 chưa có lệnh xưởng/);
      });

      it('rejects when the item has no ProductionOrder yet', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(null);

        await expect(
          service.recordPackaging('7', '20', { boxesPacked: 2 }, 'user-kho', ADMIN_ACTOR),
        ).rejects.toThrow(ConflictException);
        expect(prisma.packagingRecord.create).not.toHaveBeenCalled();
      });

      it('ném ConflictException khi PI chưa có SKU nào được QLSX bấm "Bắt đầu" (2026-08-31)', async () => {
        prisma.productionInvoice.findUnique.mockResolvedValue(pi());
        prisma.productionInvoiceItem.findUnique.mockResolvedValue(piItem());
        prisma.productionOrder.findUnique.mockResolvedValue(productionOrder);
        prisma.productionOrder.findFirst.mockResolvedValue(null);

        await expect(
          service.recordPackaging('7', '20', { boxesPacked: 2 }, 'user-kho', ADMIN_ACTOR),
        ).rejects.toThrow(ConflictException);
        expect(prisma.packagingRecord.create).not.toHaveBeenCalled();
      });
    });

    describe('getPackagingBatch (2026-08-31 - gộp nhiều item 1 lần cho Bảng thống kê)', () => {
      it('mảng rỗng - trả {} ngay, không query gì', async () => {
        const result = await service.getPackagingBatch([]);

        expect(result).toEqual({});
        expect(prisma.productionOrder.findMany).not.toHaveBeenCalled();
      });

      it('item không có ProductionOrder - trả 0/0/0 thay vì throw (khác bản đơn ném ConflictException)', async () => {
        prisma.productionOrder.findMany.mockResolvedValue([]);

        const result = await service.getPackagingBatch(['20']);

        expect(result['20']).toMatchObject({ totalQty: 0, packedQty: 0, remainingQty: 0 });
      });

      it('trả đúng totalQty/packedQty/remainingQty cho 1 item, khớp getPackaging', async () => {
        const orderFor20 = {
          id: 99n,
          bomRevisionId: 5n,
          quantity: 10,
          productionInvoiceItemId: 20n,
        };
        prisma.productionOrder.findMany.mockResolvedValue([orderFor20]);
        prisma.packagingRecord.groupBy.mockResolvedValue([
          { productionInvoiceItemId: 20n, _sum: { boxesPacked: 4 } },
        ]);

        const result = await service.getPackagingBatch(['20']);

        expect(result['20']).toMatchObject({ totalQty: 10, packedQty: 4, remainingQty: 6 });
      });

      it('2 item khác order - packedQty không lẫn giữa 2 item (key theo productionInvoiceItemId riêng từng item)', async () => {
        const order20 = { id: 99n, bomRevisionId: 5n, quantity: 10, productionInvoiceItemId: 20n };
        const order21 = { id: 100n, bomRevisionId: 5n, quantity: 8, productionInvoiceItemId: 21n };
        prisma.productionOrder.findMany.mockResolvedValue([order20, order21]);
        prisma.packagingRecord.groupBy.mockResolvedValue([
          { productionInvoiceItemId: 20n, _sum: { boxesPacked: 4 } },
          { productionInvoiceItemId: 21n, _sum: { boxesPacked: 1 } },
        ]);

        const result = await service.getPackagingBatch(['20', '21']);

        expect(result['20']).toMatchObject({ totalQty: 10, packedQty: 4, remainingQty: 6 });
        expect(result['21']).toMatchObject({ totalQty: 8, packedQty: 1, remainingQty: 7 });
      });

      it('packedQty = 0 khi chưa đóng gói lần nào (không crash)', async () => {
        const orderFor20 = {
          id: 99n,
          bomRevisionId: 5n,
          quantity: 10,
          productionInvoiceItemId: 20n,
        };
        prisma.productionOrder.findMany.mockResolvedValue([orderFor20]);
        prisma.packagingRecord.groupBy.mockResolvedValue([]);

        const result = await service.getPackagingBatch(['20']);

        expect(result['20']).toMatchObject({ totalQty: 10, packedQty: 0, remainingQty: 10 });
      });
    });
  });

  // Admin quản lý ảnh lỗi kiểm chuyển kho (2026-09-11) - xem doc comment
  // listTransferCheckDefects()/updateTransferCheckDefectPhoto()/UpdateTransferCheckDefectPhotoDto.
  describe('listTransferCheckDefects / updateTransferCheckDefectPhoto', () => {
    const defectRow = {
      id: 5n,
      transferCheckResultId: 50n,
      reason: 'Rách vải',
      imageUrl: 'https://old.jpg',
      transferCheckResult: {
        productionInvoiceItemId: 20n,
        pieceId: 30n,
        checkedById: 'user-kho',
        checkedAt: new Date('2026-09-11T00:00:00Z'),
      },
    };

    it('listTransferCheckDefects trả về danh sách đã dẹt phẳng, lọc sẵn có ảnh', async () => {
      prisma.transferCheckDefect.findMany.mockResolvedValue([defectRow]);
      prisma.transferCheckDefect.count.mockResolvedValue(1);

      const result = await service.listTransferCheckDefects({ page: 1, limit: 20 } as never);

      expect(prisma.transferCheckDefect.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { imageUrl: { not: null } },
        }),
      );
      expect(result.data).toHaveLength(1);
      expect(result.data[0]).toMatchObject({
        id: '5',
        productionInvoiceItemId: '20',
        pieceId: '30',
        imageUrl: 'https://old.jpg',
      });
    });

    it('người ĐÃ GHI lần kiểm này tự sửa được ảnh, ghi audit tay và dọn ảnh cũ trên Cloudinary', async () => {
      prisma.transferCheckDefect.findUnique.mockResolvedValue(defectRow);
      prisma.transferCheckDefect.update.mockResolvedValue({
        ...defectRow,
        imageUrl: 'https://new.jpg',
      });

      const result = await service.updateTransferCheckDefectPhoto(
        '5',
        { imageUrl: 'https://new.jpg' },
        'user-kho',
        ['WAREHOUSE_STAFF'],
      );

      expect(prisma.transferCheckDefect.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 5n },
          data: { imageUrl: 'https://new.jpg' },
        }),
      );
      expect(prisma.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
          data: expect.objectContaining({
            tableName: 'TransferCheckDefect',
            recordId: '5',
          }),
        }),
      );
      expect(cloudinaryService.deleteByUrl).toHaveBeenCalledWith('https://old.jpg');
      expect(result.imageUrl).toBe('https://new.jpg');
    });

    it('ADMIN sửa được ảnh của lần kiểm do NGƯỜI KHÁC ghi', async () => {
      prisma.transferCheckDefect.findUnique.mockResolvedValue(defectRow);
      prisma.transferCheckDefect.update.mockResolvedValue({
        ...defectRow,
        imageUrl: 'https://new.jpg',
      });

      await service.updateTransferCheckDefectPhoto(
        '5',
        { imageUrl: 'https://new.jpg' },
        'user-admin',
        ['ADMIN'],
      );

      expect(prisma.transferCheckDefect.update).toHaveBeenCalled();
    });

    it('ném ForbiddenException nếu KHÔNG phải người đã ghi lần kiểm này và KHÔNG phải Admin', async () => {
      prisma.transferCheckDefect.findUnique.mockResolvedValue(defectRow);

      await expect(
        service.updateTransferCheckDefectPhoto(
          '5',
          { imageUrl: 'https://new.jpg' },
          'user-kho-khac',
          ['WAREHOUSE_STAFF'],
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.transferCheckDefect.update).not.toHaveBeenCalled();
    });

    it('ném NotFoundException nếu defect không tồn tại', async () => {
      prisma.transferCheckDefect.findUnique.mockResolvedValue(null);

      await expect(
        service.updateTransferCheckDefectPhoto('999', { imageUrl: null }, 'user-admin', ['ADMIN']),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.transferCheckDefect.update).not.toHaveBeenCalled();
    });
  });

  describe('29/12: Phú An nhập bảng cắt từ tool, Phước An ERP tự tính', () => {
    const cutReimport = { mark: jest.fn() };

    beforeEach(() => {
      cutReimport.mark.mockReset().mockResolvedValue(undefined);
      Object.assign(service, { cutReimport });
      onlyPhuAnImports();
    });

    const reloadBom = async (items: { id: bigint; workshopId: bigint | null }[]) => {
      const purchases = jest
        .spyOn(service, 'computeNonSteelPurchaseProposals')
        .mockResolvedValue(undefined);
      prisma.productionInvoice.findUniqueOrThrow.mockResolvedValue({ isMerged: true, items });
      service.onModuleInit();
      const [hook] = productionOrdersService.registerBomResyncedFollowUp.mock.calls[0] as [
        (info: Record<string, unknown>) => Promise<void>,
      ];
      await hook({ productionOrderId: 9n, productionInvoiceId: 500n, recalcCutting: true });
      return purchases;
    };

    it.each([
      ['đánh dấu được', false],
      ['đánh dấu lỗi', true],
    ])(
      'nạp lại định mức lệnh Phú An (%s): không gọi bộ giải, mua ngoài sắt chạy ngay',
      async (_l, fail) => {
        if (fail) cutReimport.mark.mockRejectedValue(new Error('x'));
        const purchases = await reloadBom([{ id: 20n, workshopId: PHU_AN.id }]);
        expect(cuttingProposalsService.requestForInvoice).not.toHaveBeenCalled();
        expect(cuttingProposalsService.requestForOrder).not.toHaveBeenCalled();
        expect(cutReimport.mark).toHaveBeenCalledWith(500n, 'Định mức vừa đổi');
        expect(purchases).toHaveBeenCalledTimes(1);
      },
    );

    it('nạp lại định mức lệnh Phước An: ERP tính lại, không đánh dấu', async () => {
      await reloadBom([{ id: 20n, workshopId: PHUOC_AN.id }]);
      expect(cuttingProposalsService.requestForInvoice).toHaveBeenCalledTimes(1);
      expect(cutReimport.mark).not.toHaveBeenCalled();
    });

    it('xưởng của lệnh là xưởng của SKU đầu tiên đã gắn xưởng, không theo thứ tự đọc ra', async () => {
      await reloadBom([
        { id: 22n, workshopId: PHU_AN.id },
        { id: 21n, workshopId: PHUOC_AN.id },
        { id: 20n, workshopId: null },
      ]);
      expect(cuttingProposalsService.requestForInvoice).toHaveBeenCalledTimes(1);
      expect(cutReimport.mark).not.toHaveBeenCalled();
    });

    const waitingBoss = (workshopId: bigint, over: Record<string, unknown> = {}) => {
      const row = piItem({ prodApprovalStatus: 'WAITING_BOSS', workshopId });
      prisma.productionInvoice.findUnique.mockResolvedValue(pi({ items: [row], ...over }));
      prisma.productionInvoiceItem.findUnique.mockResolvedValue(row);
      prisma.productionInvoiceItem.count.mockResolvedValue(1);
    };

    it('duyệt SKU Phú An không có phương án: đánh dấu, mua ngoài sắt ra ngay', async () => {
      waitingBoss(PHU_AN.id);
      await service.approveItem('7', '20', 'user-boss');
      expect(cuttingProposalsService.requestForOrder).not.toHaveBeenCalled();
      expect(cutReimport.mark).toHaveBeenCalledWith(7n, 'Lệnh đã duyệt nhưng chưa có bảng cắt');
      expect(pieceMaterialYieldPurchaseService.computeAndUpsertProposals).toHaveBeenCalledWith('7');
      expect(workshopMove.notifyOutsourceMovesNeeded).toHaveBeenCalledWith(7n);
    });

    it('duyệt lệnh Phước An không có phương án (SKU lẻ, cả cụm): ERP tự tính, không đánh dấu', async () => {
      waitingBoss(PHUOC_AN.id);
      await service.approveItem('7', '20', 'user-boss');
      expect(cuttingProposalsService.requestForOrder).toHaveBeenCalledTimes(1);

      waitingBoss(PHUOC_AN.id, { isMerged: true });
      await service.approveBatch('7', 'user-boss');
      expect(cuttingProposalsService.requestForInvoice).toHaveBeenCalledTimes(1);
      expect(cutReimport.mark).not.toHaveBeenCalled();
    });

    it('duyệt cả cụm Phú An không có phương án: đánh dấu, mua ngoài sắt ra ngay kể cả đánh dấu lỗi', async () => {
      cutReimport.mark.mockRejectedValue(new Error('x'));
      waitingBoss(PHU_AN.id, { id: 50n, code: 'PI-50', isMerged: true });
      await service.approveBatch('50', 'user-boss');
      expect(cuttingProposalsService.requestForInvoice).not.toHaveBeenCalled();
      expect(cutReimport.mark).toHaveBeenCalledWith(50n, 'Lệnh đã duyệt nhưng chưa có bảng cắt');
      expect(pieceMaterialYieldPurchaseService.computeAndUpsertProposals).toHaveBeenCalledWith(
        '50',
      );
    });
  });

  describe('26/12: dấu cần nhập lại bảng cắt + bảng nhập còn nháp', () => {
    const at = (day: number) => new Date(Date.UTC(2026, 11, day));
    const plan = (id: bigint, status: string, source: string, day: number) => ({
      id,
      status,
      source,
      requestedAt: at(day),
      productionInvoiceId: 7n,
      productionOrderId: null,
      totalBarsAll: Number(id),
      wastePercentage: null,
      hasOverThreshold: false,
      requestParams: { machine: 'laser_tu_dong' },
    });
    const approved = plan(1n, 'APPROVED', 'SOLVER', 1);
    const draft = plan(2n, 'DRAFT', 'IMPORT', 5);

    it('bảng nhập lại chưa duyệt được không thay chỗ bảng đang dùng', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({ cuttingProposals: [approved], items: [piItem()] }),
      );
      prisma.cuttingProposal.findMany.mockResolvedValue([draft, approved]);
      const dto = await service.findOne('7');
      expect(dto.cuttingPlan).toMatchObject({
        proposalId: '1',
        source: 'SOLVER',
        machine: 'laser_tu_dong',
      });
      expect(dto.items[0].cuttingProposalStatus).toBe('APPROVED');
      expect(dto.cutReimport).toBeNull();
    });

    it('bảng nhập nháp của lệnh chưa có bảng được duyệt: hiện như thường', async () => {
      prisma.productionInvoice.findUnique.mockResolvedValue(
        pi({ cuttingProposals: [], items: [piItem()] }),
      );
      prisma.cuttingProposal.findMany.mockResolvedValue([
        { ...draft, importInfo: { extraSegments: 1710 } },
      ]);
      const dto = await service.findOne('7');
      expect(dto.cuttingPlan).toMatchObject({
        proposalId: '2',
        source: 'IMPORT',
        extraSegments: 1710,
      });
    });

    const marked = (over: Record<string, unknown> = {}) =>
      pi({ cutReimportReason: 'Định mức vừa đổi', cutReimportAt: at(3), items: [], ...over });

    it('danh sách: lệnh có dấu trả lý do, giờ, nguồn bảng cắt của đúng xưởng; đọc cấu hình 1 lần', async () => {
      onlyPhuAnImports();
      prisma.productionInvoice.findMany.mockResolvedValue([
        marked({ id: 1n, items: [piItem({ workshopId: PHU_AN.id })] }),
        marked({ id: 2n, items: [piItem({ workshopId: PHUOC_AN.id })] }),
        pi({ id: 3n, items: [piItem({ workshopId: PHU_AN.id })] }),
      ]);
      prisma.productionInvoice.count.mockResolvedValue(3);
      const { data } = await service.findAll(
        { page: 1, limit: 20, sortOrder: 'desc' } as never,
        'u',
      );
      const mark = { reason: 'Định mức vừa đổi', at: at(3).toISOString() };
      expect(data.map((d) => d.cutReimport)).toEqual([
        { ...mark, source: 'IMPORT' },
        { ...mark, source: 'SOLVER' },
        null,
      ]);
      expect(prisma.systemConfig.findUnique).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['đã xuất sắt', { _count: { steelIssues: 1 } }],
      ['đã huỷ', { status: 'CANCELLED' }],
      ['đã xong', { status: 'DONE' }],
    ])('lệnh %s giữ bảng cũ: không hiện dấu', async (_name, over) => {
      prisma.productionInvoice.findUnique.mockResolvedValue(marked(over));
      expect((await service.findOne('7')).cutReimport).toBeNull();
    });
  });
});
