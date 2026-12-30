import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { WOVEN_TRANSFER_RECEIVED } from '../woven-stock/woven-stock.service';
import {
  sumPackedNotMadeByOrder,
  sumPackedInTransit,
} from './order-cancellation/packed-transfer.util';
import {
  BomRevisionStatus,
  CancelledGoodsKind,
  AuditAction,
  CutPlanSource,
  CuttingProposalStatus,
  Prisma,
  PrismaClient,
  ProdApprovalStatus,
  ProdItemStageType,
  ProductionInvoiceStatus,
  ProductionOrderFloorStage,
  ProductionOrderStatus,
  PurchaseProposalStatus,
  ReservationStatus,
  SolverMachine,
  TransferStatus,
  Workshop,
} from '../../generated/prisma/client';
import { Paginated } from '../../common/dto/paginated-response.dto';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../common/constants/roles.constant';
import { personName } from '../floor/floor-entry-worker.util';
import {
  assertFinishedGoodsKeeper,
  isFinishedGoodsKeeper,
  type FgKeeperActor,
} from './fg-keeper.util';
import { nextProductionInvoiceCode } from '../../common/utils/production-invoice-code.util';
import {
  assertPiHasActiveFloor,
  assertItemNotCancelled,
  assertItemSkuRunning,
  assertOrderSkuRunningLocked,
} from '../../common/utils/floor-gate.util';
import { toMaterialChoiceRef } from '../../common/utils/material-choice-ref.util';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import {
  assemblyReadyCap,
  capReadyByAssembly,
  loadAssemblyPieceCap,
  loadAssembledSetsByItem,
} from '../../common/utils/assembly-progress.util';
import { recordBossRejection } from '../../common/utils/boss-rejection.util';
import { assertManualCkDgAllowed, isCkDgQrEnabled } from '../ck-dg-qr/ck-dg-qr.config';
import {
  loadBatchReservations,
  loadSetsPassed,
  packagingLockKey,
  packingAvailable,
} from '../ck-dg-qr/ck-dg-caps.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { checkMergeRules, mergeGroupKeyOf, skuLabel } from '../../common/utils/merge-rules.util';
import { vnDayKey } from '../../common/utils/floor-stats.util';
import { milestoneOrderWarnings } from '../../common/utils/milestone-order.util'; // Phần A – Đợt 9
import {
  DEFAULT_TIMELINE_PARAMS,
  frameDaysOf,
  suggestTimeline,
  TimelineCapacityMode,
  TimelineDates,
  TimelineParams,
} from '../../common/utils/timeline-suggest.util';
import { paginate } from '../../common/utils/paginate.util';
import { sortOrderBy } from '../../common/utils/sort-order-by.util';
import { auditEvent } from '../../common/utils/audit-event.util';
import {
  isValidLsxCode,
  lenhDisplayCode,
  lenhLsxCodes,
  loadLenhDisplayCodes,
  lsxPrefixOf,
  normalizeLsxCode,
  LSX_FORMAT_HINT,
} from '../../common/utils/lenh-code.util';
import { writeAuditLog } from '../../prisma/extensions/audit-log.extension';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import {
  cutBeforeCancelMessage,
  CuttingProposalsService,
  type ReturnedImport,
} from '../cutting-proposals/cutting-proposals.service';
import { extraSegmentsOf } from '../cutting-proposals/cut-import/cut-import.types';
import {
  CUT_SCREEN_NAME,
  loadCutPlanSource,
  loadCutPlanSources,
  pendingSlipMessage,
  recutHint,
} from '../cutting-proposals/cut-import/cut-plan-source.util';
import { loadPendingSteelSlips } from '../cutting-proposals/cut-import/cut-reimport-plan.util';
import { CutReimportService } from '../cutting-proposals/cut-import/cut-reimport.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { SegmentStockService } from '../segment-stock/segment-stock.service';
import { closePurchaseLinesOfCancelledInvoice } from './close-cancelled-purchase-lines.util';
import { PURCHASE_TX_OPTIONS } from './purchase-tx-options';
import { closeFinishedProposalNotices } from '../purchase-proposals/purchase-proposal-notify.util';
import { dropUnneededNonSteelLines } from './drop-unneeded-purchase.util';
import {
  BomResyncedInfo,
  ProductionOrdersService,
} from '../production-orders/production-orders.service';
import { CloudinaryService } from '../uploads/cloudinary.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { RealtimeEntity, RealtimeEntityAction } from '../../realtime/realtime.contract';
import {
  NotificationType,
  PackagingCompleteNotificationParams,
  PiNotificationParams,
  TransferCheckDefectNotificationParams,
  SHARED_POOL_PURCHASE_FAILED_KEY,
} from '../notifications/notification-types';
import { ConsumableMaterialPurchaseService } from './consumable-material-purchase.service';
import { MaterialYieldRecipePurchaseService } from './material-yield-recipe-purchase.service';
import { PieceMaterialYieldPurchaseService } from './piece-material-yield-purchase.service';
import { CreateProductionInvoiceDto } from './dto/create-production-invoice.dto';
import type {
  ApprovalPreviewErrorDto,
  ApprovalPreviewResponse,
  ApprovalPreviewRowDto,
} from './dto/approval-preview-response.dto';
import {
  DemandOrder,
  NON_STEEL_SOURCE_LABEL,
  NonSteelPreviewError,
  NonSteelPreviewLine,
  NonSteelSource,
  NonSteelSourcePreview,
  PreviewContext,
  loadMaterialIdsUsedByOrders,
  loadPreviewExistingItems,
  toDemandOrder,
  type NonSteelRecomputeOptions,
} from './non-steel-demand.util';
import { NOT_CANCELLED_ORDER } from '../../common/utils/cancelled-order.util';
import { UpdateItemsDeadlinesDto } from './dto/update-items-deadlines.dto';
import { ClaimSoloDto } from './dto/claim-solo.dto';
import { MergeProductionInvoiceDto } from './dto/merge-production-invoice.dto';
import { PackagingResponseDto } from './dto/packaging-response.dto';
import { ProductionInvoiceItemResponseDto } from './dto/production-invoice-item-response.dto';
import { ProductionInvoiceResponseDto } from './dto/production-invoice-response.dto';
import { CuttingRecheckPendingResponseDto } from './dto/cutting-recheck-pending-response.dto';
import { RecordPackagingDto } from './dto/record-packaging.dto';
import { FgEntryRecentItemDto, FgWorkersResponseDto } from './dto/fg-entry.dto';
import {
  FgEntryKind,
  listFgWorkers,
  readFgEntrySwitch,
  resolveFgEntryWorker,
} from './fg-entry-worker.util';
import { toContainerLoadDto } from '../../common/dto/container-load.dto';
import { RecordTransferCheckDto } from './dto/record-transfer-check.dto';
import { SolverOverrideDto } from './dto/solver-override.dto';
import { TransferCheckDefectResponseDto } from './dto/transfer-check-defect-response.dto';
import { TransferCheckPieceResponseDto } from './dto/transfer-check-piece-response.dto';
import { UpdateTransferCheckDefectPhotoDto } from './dto/update-transfer-check-defect-photo.dto';
import { UpdateProductionInvoiceItemDto } from './dto/update-production-invoice-item.dto';
// Phần A – Đợt 9 (YC2)
import {
  DEADLINE_PENDING_CONFLICT,
  DeadlineChangesService,
  DeadlineSaveOutcome,
} from './deadline-changes/deadline-changes.service';
import type { DeadlineActor } from './deadline-changes/deadline-changes.port';
import { ORDER_VIOLATION_BLOCKS } from './deadline-changes/deadline-changes.types';
import type {
  DeadlineChangeBatchDto,
  DeadlineEntryCheck,
  DeadlineEntryInput,
  DeadlineFieldKey,
  DeadlineValues,
} from './deadline-changes/deadline-changes.types';
import {
  diffValues,
  FLOOR_STARTED_ERROR,
  pendingRefOf,
  valuesOfItem,
} from './deadline-changes/deadline-values.util';
import { ItemDeadlineWriter } from './item-deadline-writer.service';
import { PIECE_TRANSFER_LEAVES_FRAME } from '../warehouse-transfers/transfer-routes.constant';
import { WorkshopMoveService } from '../warehouse-transfers/workshop-move.service';
import { lockPisForIssue } from '../../common/utils/pi-workshop-lock.util';
import {
  WorkshopScope,
  WorkshopScopeService,
} from '../../common/workshop-scope/workshop-scope.service';

type PIWithRefs = Prisma.ProductionInvoiceGetPayload<{
  include: {
    salesOrder: true;
    items: {
      include: {
        mfgProduct: true;
        productVariant: true;
        wireMaterial: true;
        cushionMaterial: true;
        workshop: true;
        stages: true;
        salesOrder: { include: { customer: true } };
      };
    };
  };
}>;
/** SystemConfig là bảng 1 dòng (id = 1) - đọc luật gộp solverMergeWindowDays/solverMergeMaxSkus. */
const SYSTEM_CONFIG_ID = 1;

type PIItemWithRefs = Prisma.ProductionInvoiceItemGetPayload<{
  include: {
    mfgProduct: true;
    productVariant: true;
    wireMaterial: true;
    cushionMaterial: true;
    workshop: true;
    stages: true;
    salesOrder: { include: { customer: true } };
  };
}>;

/**
 * Bảng nhập còn nháp không lấy ở include: lệnh đang có bảng được duyệt thì vẫn hiện bảng đó, chưa có mới hiện bảng nháp (xem loadCutPlans).
 * Bảng nhập đã bỏ (KHSX trả lại, bị thay) cũng không lấy: nó mới hơn bảng đang dùng nên sẽ che mất bảng đó.
 */
const SHOWN_PROPOSAL_WHERE = {
  OR: [
    { source: { not: CutPlanSource.IMPORT } },
    { status: { notIn: [CuttingProposalStatus.DRAFT, CuttingProposalStatus.SUPERSEDED] } },
  ],
};
/** Bọc thêm CuttingProposal mới nhất - CHỈ dùng ở findAll/findOne (chỉ 2 màn thật sự cần hiện
 *  "đang tính phương án cắt"), không lan ra include của 10+ hàm ghi khác vốn không cần dữ liệu này. */
const PROPOSAL_STATUS_INCLUDE = {
  salesOrder: true,
  cuttingProposals: {
    where: SHOWN_PROPOSAL_WHERE,
    orderBy: { requestedAt: 'desc' as const },
    take: 1,
  },
  // Phần A: tên người bấm "Đã kiểm" phương án cắt (chỉ trường tên).
  cuttingRecheckedBy: { select: { firstName: true, lastName: true } },
  // Phần A – Đợt 2: cờ "đã xuất vật tư" (hasMaterialIssue) - đếm cùng truy vấn, không thêm truy vấn theo từng PI.
  _count: { select: { steelIssues: true } },
  items: {
    include: {
      mfgProduct: true,
      productVariant: true,
      wireMaterial: true,
      cushionMaterial: true,
      workshop: true,
      stages: true,
      salesOrder: { include: { customer: true } },
      // Phần A – Đợt 9 (YC2): yêu cầu đổi mốc đang chờ (tối đa 1/dòng) - nạp cùng truy vấn, không N+1.
      deadlineChangeRequests: { where: { status: 'PENDING' as const }, take: 1 },
      productionOrder: {
        include: {
          cuttingProposals: {
            where: SHOWN_PROPOSAL_WHERE,
            orderBy: { requestedAt: 'desc' as const },
            take: 1,
          },
          // Phần A – Đợt 2
          _count: { select: { materialYieldIssues: true } },
          // Huỷ lệnh theo SKU (23/11/2026)
          cancelRequests: { where: { status: 'PENDING' as const }, take: 1 },
        },
      },
    },
  },
} satisfies Prisma.ProductionInvoiceInclude;
type PIWithProposalStatus = Prisma.ProductionInvoiceGetPayload<{
  include: typeof PROPOSAL_STATUS_INCLUDE;
}>;

type ShownProposal = NonNullable<PIWithProposalStatus['cuttingProposals'][number]>;
type DraftProposal = Pick<
  ShownProposal,
  | 'id'
  | 'status'
  | 'source'
  | 'requestedAt'
  | 'totalBarsAll'
  | 'wastePercentage'
  | 'hasOverThreshold'
  | 'requestParams'
  | 'importInfo'
>;
interface CutPlans {
  /** Bảng nhập còn nháp ở neo chưa có bảng nào được duyệt. Khoá `pi:<id>` hoặc `po:<id>`. */
  drafts: Map<string, DraftProposal>;
  /** Xưởng hiện lấy bảng cắt từ đâu. */
  sourceOf: (workshopId: bigint | null) => CutPlanSource;
}

/** Xưởng của lệnh = dòng SKU đầu tiên đã gắn xưởng, cùng luật với loadReimportPlan. null = lệnh chưa có xưởng. */
function workshopIdOfItems(
  items: readonly { id: bigint; workshopId: bigint | null }[],
): bigint | null {
  let first: { id: bigint; workshopId: bigint | null } | undefined;
  for (const it of items) {
    if (it.workshopId != null && (!first || it.id < first.id)) first = it;
  }
  return first?.workshopId ?? null;
}

/** Phương án hiện ở lệnh / dòng SKU: bản mới hơn giữa bản lấy kèm lệnh và bảng nhập còn nháp. */
function shownProposal(
  included: DraftProposal | undefined,
  draft: DraftProposal | undefined,
): DraftProposal | undefined {
  if (!draft) return included;
  return !included || draft.requestedAt > included.requestedAt ? draft : included;
}

/**
 * Lệnh sản xuất (PI) - dịch ngược ProductionInvoiceService trong mock FE. Mỗi
 * ProductionInvoiceItem tự chạy state machine duyệt sản xuất riêng (prodApprovalStatus:
 * WAITING_QLSX -> WAITING_BOSS -> APPROVED/REJECTED). PI tự chuyển PRODUCING khi MỌI item
 * đã APPROVED.
 */
@Injectable()
export class ProductionInvoicesService implements OnModuleInit {
  private readonly logger = new Logger(ProductionInvoicesService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly productionOrdersService: ProductionOrdersService,
    private readonly cuttingProposalsService: CuttingProposalsService,
    private readonly pieceMaterialYieldPurchaseService: PieceMaterialYieldPurchaseService,
    private readonly consumableMaterialPurchaseService: ConsumableMaterialPurchaseService,
    private readonly materialYieldRecipePurchaseService: MaterialYieldRecipePurchaseService,
    private readonly cls: ClsService<AppClsStore>,
    private readonly cloudinaryService: CloudinaryService,
    private readonly notifications: NotificationsService,
    private readonly realtime: RealtimeService,
    // Phần A – Đợt 9 (YC2)
    private readonly deadlineWriter: ItemDeadlineWriter,
    private readonly deadlineChanges: DeadlineChangesService,
    // Người B (10/11/2026): phần kho/mua khi đổi xưởng.
    private readonly workshopMove: WorkshopMoveService,
    // QLSX theo xưởng (12/11/2026): phạm vi xem/thao tác theo xưởng của người gọi.
    private readonly workshopScope: WorkshopScopeService,
    // 26/12/2026: nút "Đóng nốt dòng mua" của lệnh đã huỷ cần nhả giữ chỗ và BÁO được lỗi.
    private readonly stockReservations?: StockReservationsService,
    private readonly segmentStock?: SegmentStockService,
    private readonly cutReimport?: CutReimportService,
  ) {}

  /** Xưởng lấy bảng cắt từ đâu; null (chưa biết xưởng) hoặc không đọc được cấu hình = ERP tự tính. */
  private cutSourceOf(workshopId: bigint | null): Promise<CutPlanSource> {
    return loadCutPlanSource(this.prisma, workshopId).catch(() => CutPlanSource.SOLVER);
  }

  private async isCutImportMode(workshopId: bigint | null): Promise<boolean> {
    return (await this.cutSourceOf(workshopId)) === CutPlanSource.IMPORT;
  }

  /** Lệnh đã duyệt lấy bảng cắt từ đâu: không mã hàng nào có đoạn sắt thì không có gì để nhập, ERP tự lập dù xưởng nhập từ tool. */
  private async cutSourceOfInvoice(pi: {
    id: bigint;
    items: readonly { id: bigint; workshopId: bigint | null }[];
  }): Promise<CutPlanSource> {
    const importing =
      (await this.isCutImportMode(workshopIdOfItems(pi.items))) &&
      (await this.cuttingProposalsService.invoiceNeedsCutSteel(pi.id));
    return importing ? CutPlanSource.IMPORT : CutPlanSource.SOLVER;
  }

  /** `cutSourceOf` cho cả danh sách lệnh: đọc cấu hình đúng 1 lần. */
  private async loadCutSources(): Promise<CutPlans['sourceOf']> {
    const sources = await loadCutPlanSources(this.prisma).catch(() => null);
    return (workshopId) => sources?.of(workshopId) ?? CutPlanSource.SOLVER;
  }

  /** Đánh dấu lệnh cần nhập lại bảng cắt. Lỗi thì báo Admin (bấm "Tạo lại" là đánh dấu lại), không ném để phần mua ngoài sắt vẫn chạy. */
  private async markCutReimport(piId: bigint, reason: string): Promise<void> {
    try {
      await this.cutReimport!.mark(piId, reason);
    } catch (error) {
      this.logger.error(
        `Không đánh dấu được lệnh ${piId} cần nhập lại bảng cắt (${reason}): ${(error as Error).message}`,
      );
      await this.notifyPi(
        'PRESOLVED_CUTTING_APPROVE_FAILED',
        piId,
        { piCode: `#${piId}`, count: 1, errorMessage: (error as Error).message },
        `PRESOLVED_CUTTING_APPROVE_FAILED:${piId}`,
      );
    }
  }

  /**
   * (04/12/2026) Khởi động lại giữa lượt tính cắt sắt của lệnh đã duyệt: bước tạo dòng mua ngoài sắt (onComplete) nằm trong
   * bộ nhớ nên mất. CuttingProposalsService dọn lượt mồ côi lúc khởi động xong thì gọi hook này để chạy lại đúng bước đó -
   * đường thường: lỗi thì tự báo Admin (NON_STEEL_PURCHASE_FAILED).
   */
  onModuleInit(): void {
    this.cuttingProposalsService.registerInterruptedSolveFollowUp((piId) =>
      this.recoverPurchasesAfterRestart(piId),
    );
    this.productionOrdersService.registerBomResyncedFollowUp((info) => this.afterBomResynced(info));
  }

  /**
   * 26/12/2026: chạy bù sau khởi động lại. Lệnh có SKU huỷ thì lượt bị ngắt có thể là lượt của huỷ SKU: phải hạ cả dòng đã ký và
   * dòng của vật tư chỉ SKU huỷ dùng. Lệnh không có SKU huỷ giữ cách cũ: hạ ở mọi lệnh thì 2 lệnh cùng trông vào một phần hàng
   * và cùng về 0.
   */
  private async recoverPurchasesAfterRestart(piId: bigint): Promise<void> {
    const context = 'khởi động lại máy chủ';
    const cancelled = await this.prisma.productionOrder.count({
      where: {
        productionInvoiceItem: { productionInvoiceId: piId },
        status: ProductionOrderStatus.CANCELLED,
      },
    });
    if (cancelled === 0) {
      await this.computeNonSteelPurchaseProposals(piId, context);
    } else if (await this.hasRunningOrder(piId)) {
      await this.computeNonSteelPurchaseProposals(piId, context, {
        lowerSignedOnDrop: true,
        dropUnneeded: true,
      });
    } else {
      await this.lowerPurchasesAfterCancel(piId, context);
      // Cùng bước với đường huỷ thường: phần mua chung (chốt, pat) của xưởng không còn nhu cầu của SKU huỷ (26/12/2026).
      try {
        await this.materialYieldRecipePurchaseService.recomputeSharedPoolForCancelledInvoice(piId);
      } catch (error) {
        this.logger.error(
          `Chạy bù mua gộp tồn chung lỗi (PI ${piId}): ${(error as Error).message}`,
        );
        await this.notifyNonSteelPurchaseFailed(piId, ['mua gộp tồn chung chốt/pat'], {
          sharedPoolOnly: true,
        }).catch((e: Error) => this.logger.error(`Báo Admin lỗi (PI ${piId}): ${e.message}`));
      }
    }
    await this.workshopMove.notifyOutsourceMovesNeeded(piId);
  }

  /**
   * Rà soát 18/12 V1: "Nạp lại định mức" đổi bản định mức của lệnh chưa Bắt đầu, nhưng dòng mua ngoài sắt đã tính theo bản cũ lúc Sếp
   * duyệt. Có phương án cắt nháp bị bỏ (tính theo bản cũ) thì tính lại phương án như lúc Sếp duyệt, tính xong mới tính dòng mua; không
   * có thì tính dòng mua ngay. Dòng mua giảm thì hạ cả dòng đã ký (như huỷ lệnh theo SKU). Xưởng nhập bảng cắt từ tool: đánh dấu cần nhập
   * lại thay cho tính lại.
   */
  private async afterBomResynced(info: BomResyncedInfo): Promise<void> {
    const piId = info.productionInvoiceId;
    const context = `nạp lại định mức lệnh ${info.productionOrderId}`;
    const purchases = () =>
      this.computeNonSteelPurchaseProposals(piId, context, {
        lowerSignedOnDrop: true,
        dropUnneeded: true,
      });
    if (!info.recalcCutting) {
      await purchases();
      return;
    }
    try {
      const pi = await this.prisma.productionInvoice.findUniqueOrThrow({
        where: { id: piId },
        select: { isMerged: true, items: { select: { id: true, workshopId: true } } },
      });
      const source = await this.cutSourceOfInvoice({ id: piId, items: pi.items });
      if (source === CutPlanSource.SOLVER) {
        const opts = { requestedById: info.actorUserId, onComplete: purchases };
        if (pi.isMerged) await this.cuttingProposalsService.requestForInvoice(piId, opts);
        else await this.cuttingProposalsService.requestForOrder(info.productionOrderId, opts);
        return;
      }
      await this.markCutReimport(piId, 'Định mức vừa đổi');
    } catch (error) {
      this.logger.error(`Tính lại phương án cắt sau ${context} lỗi: ${(error as Error).message}`);
    }
    await purchases();
  }

  /** Phát realtime SAU KHI transaction đã commit (xem RealtimeService). */
  private publishRealtime(
    entity: RealtimeEntity,
    entityId: bigint | string,
    action: RealtimeEntityAction,
    actorId: string | null,
  ): void {
    this.realtime.publishEntityChanged({ entity, entityId, action, actorId });
  }

  // ─── Notification (Phase 3a, mục 7.2 changelog 2026-09-25) ─────────────────────────────────
  // Best-effort NGOÀI transaction nghiệp vụ chính - cùng lý do đã ghi ở SkusService.notifySku()
  // (mục 14/15.2 changelog): catch bên trong 1 Prisma interactive transaction không cứu được
  // transaction đó, nên luôn gọi SAU KHI phần ghi chính đã xong/commit.
  private async notifyPi(
    type: NotificationType,
    entityId: bigint,
    params: PiNotificationParams,
    dedupeKey: string | undefined,
    actorUserId?: string,
  ): Promise<void> {
    try {
      await this.notifications.emit(type, {
        entityId: entityId.toString(),
        actorId: actorUserId,
        dedupeKey,
        params: { ...params },
      });
    } catch (error) {
      this.logger.error(
        `Failed to create PI notification (${type}, entity ${entityId}): ${(error as Error).message}`,
      );
    }
  }

  private async resolvePiNotifications(
    entityType: string,
    entityId: bigint,
    types: NotificationType[],
  ): Promise<void> {
    try {
      await this.notifications.resolve({
        entityType,
        entityId: entityId.toString(),
        types,
      });
    } catch (error) {
      this.logger.error(
        `Failed to resolve PI notifications (${types.join(',')}, entity ${entityId}): ${(error as Error).message}`,
      );
    }
  }

  // Phase 3b, nhóm 7.5-v (changelog 2026-09-25 mục 24) - best-effort NGOÀI transaction, cùng lý do
  // đã ghi ở notifyPi() (recordTransferCheck() không mở transaction riêng nên đây chỉ là 1 lệnh
  // gọi thêm sau create(), không có gì để "cứu" nếu lỗi).
  private async notifyTransferCheckDefect(
    entityId: bigint,
    params: TransferCheckDefectNotificationParams,
  ): Promise<void> {
    try {
      await this.notifications.emit('TRANSFER_CHECK_DEFECT_FOUND', {
        entityId: entityId.toString(),
        params: { ...params },
      });
    } catch (error) {
      this.logger.error(
        `Failed to create TRANSFER_CHECK_DEFECT_FOUND notification (entity ${entityId}): ${(error as Error).message}`,
      );
    }
  }

  // Phase 3b, nhóm 7.5-vi (changelog 2026-09-25 mục 25) - best-effort NGOÀI transaction, cùng lý
  // do đã ghi ở notifyPi()/notifyTransferCheckDefect() (recordPackaging() không mở transaction
  // riêng nên đây chỉ là 1 lệnh gọi thêm sau create()).
  private async notifyPackagingComplete(
    entityId: bigint,
    params: PackagingCompleteNotificationParams,
  ): Promise<void> {
    try {
      await this.notifications.emit('PI_ITEM_PACKAGING_COMPLETE', {
        entityId: entityId.toString(),
        params: { ...params },
      });
    } catch (error) {
      this.logger.error(
        `Failed to create PI_ITEM_PACKAGING_COMPLETE notification (entity ${entityId}): ${(error as Error).message}`,
      );
    }
  }

  /**
   * N1 (18/11/2026): nhắc QLSX bấm "Kết thúc" khi SKU vừa đóng gói ĐỦ - phát dù SKU có hay không có đơn bán. Best-effort NGOÀI
   * transaction, lỗi chỉ ghi log. Tự đóng ở ProductionOrdersService.finishFloor(). Người nhận QLSX lọc theo xưởng ở recipient-resolver.
   */
  private async notifyReadyToFinish(params: {
    itemId: bigint;
    piId: bigint;
    productionOrderId: bigint;
    piCode: string;
    factoryCode: string;
    productName: string;
    quantity: number;
  }): Promise<void> {
    try {
      const current = await this.prisma.productionOrder.findUnique({
        where: { id: params.productionOrderId },
        select: { floorStage: true },
      });
      if (!current || current.floorStage === 'FINISHED') return;
      await this.notifications.emit('PI_ITEM_READY_TO_FINISH', {
        entityId: params.itemId.toString(),
        dedupeKey: `pi-item-ready-to-finish:${params.itemId}`,
        params: {
          piCode: params.piCode,
          piId: params.piId.toString(),
          itemId: params.itemId.toString(),
          factoryCode: params.factoryCode,
          productName: params.productName,
          quantity: params.quantity,
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to create PI_ITEM_READY_TO_FINISH notification (entity ${params.itemId}): ${(error as Error).message}`,
      );
    }
  }

  /**
   * ProductionInvoiceItem bị loại khỏi AUDITED_MODELS (dòng con đổi liên tục theo vòng đời PI cha
   * - xem audit-log.extension.ts) nên createItem/updateItem không để lại vết, nhưng riêng 5 bước
   * chuyển trạng thái duyệt sản xuất (sendBatchToBossByPlanner/sendItemToBoss/approveItem/rejectItemByQlsx/
   * rejectItem) đều overwrite field trên cùng 1 dòng - không có audit thì lịch sử duyệt trước đó
   * (ai gửi/ai duyệt lúc nào) biến mất hoàn toàn khi item đổi trạng thái tiếp theo, không tra lại
   * được qua đâu cả. Ghi thủ công bằng writeAuditLog() (bypass AUDITED_MODELS đúng như jsdoc của
   * nó) để lịch sử duyệt vẫn tra được qua GET /audit-logs?tableName=ProductionInvoiceItem.
   */
  private snapshotItemApproval(item: PIItemWithRefs): Record<string, unknown> {
    return {
      prodApprovalStatus: item.prodApprovalStatus,
      warehouseCode: item.warehouseCode,
      warehouseName: item.warehouseName,
      // Phần A – Đợt 2: xưởng cơ khí đi cùng vòng đời warehouseCode
      workshopId: item.workshopId?.toString() ?? null,
      requestedAt: item.requestedAt,
      requestedById: item.requestedById,
      qlsxAt: item.qlsxAt,
      qlsxById: item.qlsxById,
      decidedAt: item.decidedAt,
      decidedById: item.decidedById,
      rejectReason: item.rejectReason,
    };
  }

  private async auditItemApprovalTransition(
    before: PIItemWithRefs,
    after: PIItemWithRefs,
  ): Promise<void> {
    // Same cast writeAuditLog's own caller (audit-log.extension.ts) uses - the extended client's
    // generic query-args types aren't structurally assignable to plain PrismaClient's, even though
    // .auditLog.create is a superset at runtime.
    const auditLogClient = this.prisma as unknown as Pick<PrismaClient, 'auditLog'>;
    await writeAuditLog(auditLogClient, this.cls, {
      action: AuditAction.UPDATE,
      tableName: 'ProductionInvoiceItem',
      recordId: after.id.toString(),
      oldValue: this.snapshotItemApproval(before),
      newValue: this.snapshotItemApproval(after),
    });
  }

  // ─── QLSX theo xưởng (12/11/2026) ───────────────────────────────────────────────────────────

  /** Chặn (403) thao tác ngoài xưởng phụ trách của người gọi; trả scope để nơi gọi dùng tiếp. */
  private async assertCanManageItems(
    userId: string,
    items: { workshopId: bigint | null }[],
    what = 'lệnh này',
  ): Promise<WorkshopScope> {
    const scope = await this.workshopScope.getScope(userId);
    this.workshopScope.assertCanManage(
      scope,
      items.map((it) => it.workshopId),
      what,
    );
    return scope;
  }

  /** Lệnh thao tác được khi MỌI SKU thuộc xưởng mình (SKU chưa có xưởng tính là được, như hành vi cũ). */
  private canManagePi(scope: WorkshopScope, items: { workshopId: bigint | null }[]): boolean {
    return items.every((it) => this.workshopScope.canManage(scope, it.workshopId));
  }

  /**
   * Gửi Sếp (16/11/2026): MỌI QLSX (kể cả không gắn xưởng) không được đổi xưởng của SKU qua đường này - xưởng khác xưởng SKU đang
   * giữ -> 400, việc đổi xưởng là của KHSX. SKU chưa có xưởng (dữ liệu cũ) thì vẫn chọn được. Thiếu workshopId thì lấy đúng
   * xưởng hiện tại của SKU (an toàn, vì bằng với xưởng đang giữ).
   */
  private resolveWorkshopParamForBoss(
    items: {
      workshopId: bigint | null;
      prodApprovalStatus: ProdApprovalStatus | null;
      workshop?: { name: string } | null;
    }[],
    workshopId: string | undefined,
  ): string | undefined {
    // Xét MỌI SKU đang hoạt động của lệnh (không chỉ SKU đang gửi): lệnh đã giữ xưởng thì SKU gửi sau cũng phải theo.
    const held = items.filter(
      (it) =>
        it.workshopId != null &&
        (it.prodApprovalStatus === ProdApprovalStatus.WAITING_QLSX ||
          it.prodApprovalStatus === ProdApprovalStatus.WAITING_BOSS ||
          it.prodApprovalStatus === ProdApprovalStatus.APPROVED),
    );
    if (workshopId && workshopId.trim() !== '') {
      const sent = parseBigIntId(workshopId);
      const other = held.find((it) => it.workshopId !== sent);
      if (other) {
        const name = other.workshop?.name;
        throw new BadRequestException(
          `Không đổi xưởng khi gửi Sếp - lệnh${
            name ? ` đang ở ${name}` : ''
          } (vừa có thay đổi thì tải lại trang); cần sang xưởng khác thì báo KHSX đổi xưởng`,
        );
      }
      return workshopId;
    }
    return held[0]?.workshopId?.toString();
  }

  async create(dto: CreateProductionInvoiceDto): Promise<ProductionInvoiceResponseDto> {
    const salesOrderBigId = dto.salesOrderId ? parseBigIntId(dto.salesOrderId) : undefined;
    if (salesOrderBigId) {
      const salesOrder = await this.prisma.salesOrder.findUnique({
        where: { id: salesOrderBigId },
      });
      if (!salesOrder) {
        throw new NotFoundException(`Không tìm thấy đơn hàng ${dto.salesOrderId}`);
      }
    }

    const code = await nextProductionInvoiceCode(this.prisma);
    const created = await this.prisma.productionInvoice.create({
      data: {
        code,
        salesOrderId: salesOrderBigId,
        deadline: dto.deadline ? new Date(dto.deadline) : undefined,
      },
      include: {
        salesOrder: true,
        items: {
          include: {
            mfgProduct: true,
            productVariant: true,
            wireMaterial: true,
            cushionMaterial: true,
            workshop: true,
            stages: true,
            salesOrder: { include: { customer: true } },
          },
        },
      },
    });
    return this.toResponseDto(created);
  }

  async findAll(
    query: PaginationQueryDto,
    userId?: string,
  ): Promise<Paginated<ProductionInvoiceResponseDto>> {
    const scope = await this.workshopScope.getScope(userId);
    const where: Prisma.ProductionInvoiceWhereInput = {
      // Ẩn PI đã bị rút sạch SKU sang một đợt gộp. KHÔNG xoá bản ghi (PlanForm.productionInvoiceId
      // còn trỏ tới, xoá là mất truy vết) - chỉ không hiện dòng rỗng vô nghĩa cho KHSX.
      // Có phạm vi xưởng: lọc ở tầng truy vấn (để phân trang/tổng đúng) - chỉ lệnh có ít nhất 1 SKU trong phạm vi XEM.
      items: { some: this.workshopScope.itemWhere(scope) ?? {} },
      // Phần A – Đợt 2: tìm theo mã PI HOẶC số LSX của một dòng (AND để giữ điều kiện `items: { some: {} }`).
      ...(query.search
        ? {
            AND: [
              {
                OR: [
                  { code: { contains: query.search, mode: 'insensitive' } },
                  {
                    items: {
                      some: { lsxCode: { contains: query.search, mode: 'insensitive' } },
                    },
                  },
                ],
              },
            ],
          }
        : {}),
    };

    const result = await paginate(
      {
        findMany: (args) =>
          this.prisma.productionInvoice.findMany({
            ...args,
            include: PROPOSAL_STATUS_INCLUDE,
          }) as Promise<PIWithProposalStatus[]>,
        count: (args) => this.prisma.productionInvoice.count(args),
      },
      query,
      where,
      sortOrderBy(query, ['id', 'code', 'createdAt', 'updatedAt'], { id: query.sortOrder }),
    );
    // Gom mfgProductId của mọi lệnh con trong trang -> 1 truy vấn thay vì 1 lần / PI.
    const activeRevisionByProduct = await this.productionOrdersService.fetchActiveBomRevisionIds([
      ...new Set(result.data.flatMap((pi) => this.orderMfgProductIdsOf(pi))),
    ]);
    const cutPlans = await this.loadCutPlans(result.data);
    return {
      data: await Promise.all(
        result.data.map(async (pi) => {
          const dto = await this.toResponseDtoWithProposalStatus(
            pi,
            activeRevisionByProduct,
            cutPlans,
          );
          dto.canManage = this.canManagePi(scope, pi.items);
          return dto;
        }),
      ),
      meta: result.meta,
    };
  }

  async findOne(id: string, userId?: string): Promise<ProductionInvoiceResponseDto> {
    const bigId = parseBigIntId(id);
    const scope = await this.workshopScope.getScope(userId);
    const pi = await this.prisma.productionInvoice.findUnique({
      where: { id: bigId },
      include: PROPOSAL_STATUS_INCLUDE,
    });
    if (!pi) {
      throw new NotFoundException(`Không tìm thấy lệnh sản xuất ${id}`);
    }
    // Ngoài phạm vi XEM -> 404 (không lộ lệnh của xưởng khác).
    if (
      pi.items.length > 0 &&
      !pi.items.some((it) => this.workshopScope.canView(scope, it.workshopId))
    ) {
      throw new NotFoundException(`Không tìm thấy lệnh sản xuất ${id}`);
    }
    const dto = await this.toResponseDtoWithProposalStatus(pi);
    dto.canManage = this.canManagePi(scope, pi.items);
    return dto;
  }

  // ─── Gộp đợt cắt (KHSX) ─────────────────────────────────────────────────────

  /**
   * Gộp nhiều SKU đang chờ duyệt thành 1 PI để CẮT CHUNG một đợt (nút "Xác nhận gộp" ở màn Tối ưu
   * cắt sắt). Các SKU có thể đến từ nhiều đơn hàng khác nhau - đó chính là mục đích.
   *
   * Chỉ DI CHUYỂN item sang PI mới, KHÔNG đụng gì tới trạng thái duyệt: sau khi gộp, cả cụm vẫn đi
   * đúng luồng cũ (KHSX đặt thời hạn → gửi QLSX → Sếp duyệt), chỉ khác là Sếp duyệt cả cụm một lần
   * và solver chạy chung cho cả nhóm.
   */
  /**
   * Chụp lại BẰNG CHỨNG cho lời xin ngưỡng đặc cách, tại đúng thời điểm KHSX bấm - loại sắt vướng
   * nhất trong tổ hợp cùng ước tính hao hụt và ngưỡng thường của nó.
   *
   * Vì sao BE tự tính thay vì nhận số FE gửi lên: đây là căn cứ để Sếp duyệt chi thêm tiền sắt,
   * không được để client khai. Vì sao chụp lại thay vì tính lúc hiển thị: solver chỉ chạy SAU khi
   * duyệt (lúc duyệt chưa có số thật), và tính lại về sau có thể ra số khác khi định mức đổi -
   * cái Sếp cần là đúng con số KHSX đã nhìn thấy.
   *
   * PHẢI gọi TRƯỚC transaction gộp: previewBatch chỉ thấy các SKU chưa được gom vào PI nào.
   * Trả null khi không xin đặc cách (khỏi tốn một lượt tính cho đường thường) hoặc khi không tính
   * được - callout bên Sếp chịu được null, chỉ là không có dòng "vì...".
   */
  private async buildOverrideEvidence(
    itemIds: string[],
    solver: SolverOverrideDto | undefined,
    cuttingProposalId?: bigint,
  ): Promise<Prisma.InputJsonValue | undefined> {
    if (solver?.solverMaxWastePctOverride == null) return undefined;
    try {
      const preview = await this.cuttingProposalsService.previewBatch({
        productionInvoiceItemIds: itemIds,
        // PHẢI tính trên ĐÚNG chiều dài cây KHSX chọn cho đợt này (2026-09-16). Thiếu dòng
        // này thì bằng chứng tính trên cây chuẩn 6m trong khi KHSX nhìn số của cây 5m85 rồi
        // mới xin: Sếp đọc được "xin 15% vì ước tính 1.88%" - vô lý, và đúng loại "con số tự
        // mâu thuẫn" đã phải sửa một lần ở mục 11.3 changelog 2026-09-14.
        stockLengthsByMaterial: solver?.solverStockLengthsByMaterial,
        // Cùng máy với đợt (2026-10-23): đổi máy là đổi tề đầu/lưỡi nên đổi cả ước tính hao hụt.
        solverMachine: solver?.solverMachine,
      });
      if (preview.lines.length === 0) return undefined;
      // PI tạo từ phương án ĐÃ TÍNH (luồng solve-trước, 2026-09-30) thì phương án đã có hao hụt THẬT của từng loại:
      // dùng nó thay cho ước tính best-fill. Ước tính chỉ là cận dưới theo 1 cây lý tưởng ("hao ≥ 0,55 %") và lệch
      // xa số thật khi số lượng nhỏ (PI-2026-041, SAT-VUONG-50X50: ước 0,55 % - phương án thật 55,83 %): Sếp duyệt chi
      // thêm tiền sắt trên con số không phải của lượt tính. Đơn vị cả hai đều là % (không phải phân số). Loại không
      // có dòng thật dùng được (vô nghiệm, hoặc không có trong phương án) giữ ước tính.
      let realByCode = new Map<string, { wastePct: number | null; stockLengthMm: number | null }>();
      if (cuttingProposalId !== undefined) {
        realByCode = new Map(
          (await this.cuttingProposalsService.getProposalLineWaste(cuttingProposalId)).map((l) => [
            l.materialCode,
            l,
          ]),
        );
      }
      const lines = preview.lines.map((l) => {
        const real = realByCode.get(l.materialCode);
        if (!real || real.wastePct === null) return { ...l, fromProposal: false };
        return {
          ...l,
          minWastePct: real.wastePct,
          stockLengthMm: real.stockLengthMm ?? l.stockLengthMm,
          meetsThreshold: real.wastePct <= l.thresholdPct,
          fromProposal: true,
        };
      });
      // Loại vướng nhất = hao hụt ước tính cao nhất. Ưu tiên trong nhóm chưa đạt ngưỡng; nếu cả
      // nhóm đều đạt thì vẫn lấy loại cao nhất - Sếp cần thấy "ước tính đã đạt mà vẫn xin" để hỏi
      // lại, chứ không phải giấu đi.
      const missing = lines.filter((l) => !l.meetsThreshold);
      const pool = missing.length > 0 ? missing : lines;
      const worst = [...pool].sort((a, b) => b.minWastePct - a.minWastePct)[0];
      return {
        materialCode: worst.materialCode,
        estimatedWastePct: worst.minWastePct,
        normalThresholdPct: worst.thresholdPct,
        // Cây mà con số trên được tính TRÊN đó (2026-09-16). Trước đây màn duyệt ghi cứng "ở
        // cây chuẩn" - từ khi KHSX chọn được chiều dài riêng thì câu đó SAI, và Sếp không có
        // cách nào biết 13,74% là của cây 5m8 chứ không phải cây 6m.
        stockLengthMm: worst.stockLengthMm,
        // true = số trên là hao hụt THẬT của phương án đã tính, không phải cận dưới ước tính - màn duyệt
        // phải ghi khác ("theo phương án đã tính" thay vì "ước tính ≥"). Bản ghi cũ thiếu trường = ước tính.
        fromProposal: worst.fromProposal,
      };
    } catch (error) {
      // Không có bằng chứng thì vẫn cho gộp - chặn cả thao tác vì một dòng hiển thị là quá tay.
      this.logger.warn(
        `Không dựng được bằng chứng đặc cách cho SKU [${itemIds.join(', ')}]: ${
          (error as Error).message
        }`,
      );
      return undefined;
    }
  }

  /**
   * Đọc `workshopId` trong solverOptions của phương án (chuỗi số id). Không hợp lệ/không có ->
   * null.
   */
  private proposalWorkshopIdOf(solverOptions: unknown): bigint | null {
    if (!solverOptions || typeof solverOptions !== 'object') return null;
    const raw = (solverOptions as { workshopId?: unknown }).workshopId;
    if (typeof raw !== 'string' && typeof raw !== 'number') return null;
    const text = String(raw).trim();
    return /^\d+$/.test(text) ? BigInt(text) : null;
  }

  /**
   * 13/11/2026: xưởng mà phương án cắt đã được tính cho (solverOptions.workshopId) - chỉ trả khi
   * xưởng còn tồn tại + đang hoạt động,
   * để lệnh tạo ra mang sẵn xưởng đó. Không có / xưởng đã ngừng -> null (giữ như cũ: chưa gán
   * xưởng).
   */
  private async resolveProposalWorkshopId(solverOptions: unknown): Promise<bigint | null> {
    const id = this.proposalWorkshopIdOf(solverOptions);
    if (id === null) return null;
    const workshop = await this.prisma.workshop.findUnique({ where: { id } });
    return workshop?.isActive ? workshop.id : null;
  }

  /**
   * Luồng mới 08/12/2026: QLSX tính không theo xưởng (trừ MC Laser = Xưởng Phú An), KHSX chọn xưởng
   * rồi phần mềm tính lại theo xưởng đó (trừ đoạn tồn + cây lẻ của xưởng) - nên phương án tạo lệnh
   * PHẢI đã có xưởng. Chưa có / xưởng đã ngừng -> 400 bảo KHSX chọn xưởng, tính lại trước.
   */
  private async requireProposalWorkshopId(proposal: {
    id: bigint;
    solverOptions: unknown;
  }): Promise<bigint> {
    const workshopId = await this.resolveProposalWorkshopId(proposal.solverOptions);
    if (workshopId === null) {
      const plan = await this.prisma.cuttingProposal.findUnique({
        where: { id: proposal.id },
        select: { source: true },
      });
      throw new BadRequestException(
        plan?.source === CutPlanSource.IMPORT
          ? `Bảng cắt này chưa có xưởng - ${recutHint(CutPlanSource.IMPORT)} (chọn xưởng lúc nhập), sau đó mới tạo lệnh`
          : 'Phương án cắt này chưa có xưởng - chọn xưởng rồi bấm "Tính lại theo xưởng", sau đó mới tạo lệnh',
      );
    }
    return workshopId;
  }

  /** Phương án cắt nháp / đã duyệt mới nhất neo cả lệnh. */
  private latestInvoicePlan(piId: bigint) {
    return this.prisma.cuttingProposal.findFirst({
      where: {
        productionInvoiceId: piId,
        status: { in: [CuttingProposalStatus.DRAFT, CuttingProposalStatus.APPROVED] },
      },
      orderBy: { requestedAt: 'desc' },
      select: { source: true, solverOptions: true },
    });
  }

  /**
   * 13/11/2026: lệnh có phương án cắt (đã tính xong, chưa huỷ) được tính cho một xưởng -> gửi QLSX
   * phải đúng xưởng đó (400).
   * Lệnh cũ (phương án không ghi xưởng) hoặc DTO không gửi xưởng: không chặn. Gửi đúng xưởng dòng
   * lệnh ĐANG GIỮ cũng không chặn:
   * Lệnh đã đổi sang xưởng khác (cờ kiểm lại đã bật) rồi trả về KHSX thì KHSX phải gửi lại
   * được, không bị kẹt.
   */
  private async assertSendWorkshopMatchesProposal(
    pi: PIWithRefs,
    workshopId: string | undefined,
  ): Promise<void> {
    if (!workshopId || workshopId.trim() === '') return;
    const sendId = parseBigIntId(workshopId);
    if (pi.items.some((it) => it.workshopId !== null && it.workshopId === sendId)) return;
    const proposal = await this.latestInvoicePlan(pi.id);
    const proposalWorkshopId = this.proposalWorkshopIdOf(proposal?.solverOptions);
    if (proposalWorkshopId === null || proposalWorkshopId === sendId) return;
    const proposalWorkshop = await this.prisma.workshop.findUnique({
      where: { id: proposalWorkshopId },
    });
    const how = (await this.isCutImportMode(sendId))
      ? `bấm "Trả lệnh về" rồi ${recutHint(CutPlanSource.IMPORT)} cho xưởng mới`
      : `tính lại ở "${CUT_SCREEN_NAME}" với xưởng mới`;
    throw new BadRequestException(
      `Lệnh ${lenhDisplayCode(pi, pi.items)} đã tính phương án cắt cho ${
        proposalWorkshop?.name ?? `xưởng ${proposalWorkshopId}`
      }. Muốn làm ở xưởng khác: ${how}, hoặc gửi đúng xưởng rồi bấm "Đổi xưởng" ở lệnh.`,
    );
  }

  /**
   * 13/11/2026: đổi xưởng của lệnh (KHSX bấm "Đổi xưởng"; QLSX chỉ chọn xưởng lúc gửi Sếp khi SKU chưa có) -> nếu lệnh có BẤT KỲ
   * phương án cắt đã tính xong chưa huỷ
   * (DRAFT = chờ duyệt, APPROVED = đã duyệt; không tính CALCULATING/FAILED/SUPERSEDED; neo PI - đợt
   * gộp - hoặc neo SKU) thì bật cờ
   * "cần kiểm lại phương án cắt"; đã bật thì giữ bật, cập nhật lại thời điểm. Trả true nếu đã bật
   * cờ. `client` = prisma hoặc tx.
   */
  private async flagCuttingRecheckOnWorkshopChange(
    client: Pick<PrismaServiceType, 'cuttingProposal' | 'productionInvoice'>,
    piId: bigint,
  ): Promise<boolean> {
    const proposals = await client.cuttingProposal.count({
      where: {
        status: { in: [CuttingProposalStatus.DRAFT, CuttingProposalStatus.APPROVED] },
        OR: [
          { productionInvoiceId: piId },
          { productionOrder: { productionInvoiceItem: { productionInvoiceId: piId } } },
        ],
      },
    });
    if (proposals === 0) return false;
    await client.productionInvoice.update({
      where: { id: piId },
      data: {
        cuttingRecheckRequired: true,
        cuttingRecheckRequiredAt: new Date(),
        cuttingRecheckedAt: null,
        cuttingRecheckedById: null,
      },
    });
    return true;
  }

  /** Thông báo "cần kiểm lại phương án cắt" cho KHSX - best-effort (lỗi chỉ log). */
  private async emitCuttingRecheckRequired(
    pi: PIWithRefs,
    fromWorkshop: string | null,
    toWorkshop: string,
    actorUserId: string,
  ): Promise<void> {
    // Đổi xưởng nhiều lần: đóng bản còn mở trước để KHSX chỉ thấy 1 nhắc (như PI_SENT_TO_QLSX). Lỗi đóng chỉ log.
    try {
      await this.notifications.resolve({
        entityType: 'PRODUCTION_INVOICE',
        entityId: pi.id.toString(),
        types: ['PI_CUTTING_RECHECK_REQUIRED'],
      });
    } catch (error) {
      this.logger.error(
        `Failed to resolve old PI_CUTTING_RECHECK_REQUIRED (PI ${pi.id}): ${(error as Error).message}`,
      );
    }
    try {
      await this.notifications.emit('PI_CUTTING_RECHECK_REQUIRED', {
        entityId: pi.id.toString(),
        actorId: actorUserId,
        params: {
          piCode: pi.code,
          displayCode: lenhDisplayCode(pi, pi.items),
          fromWorkshop,
          toWorkshop,
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to create PI_CUTTING_RECHECK_REQUIRED notification (PI ${pi.id}): ${(error as Error).message}`,
      );
    }
  }

  /**
   * Sau khi gửi Sếp mà xưởng của dòng đổi: bật cờ (nếu có phương án đã tính) + báo KHSX. Best-effort -
   * lỗi chỉ log, không chặn việc gửi.
   */
  private async flagRecheckAfterSendToBoss(
    pi: PIWithRefs,
    items: PIItemWithRefs[],
    newWorkshop: Workshop,
    actorUserId: string,
  ): Promise<void> {
    try {
      const flagged = await this.flagCuttingRecheckOnWorkshopChange(this.prisma, pi.id);
      if (!flagged) return;
      const from = items.find((it) => it.workshop && it.workshopId !== newWorkshop.id)?.workshop;
      await this.emitCuttingRecheckRequired(pi, from?.name ?? null, newWorkshop.name, actorUserId);
    } catch (error) {
      this.logger.error(
        `Failed to flag cutting recheck after send-to-boss (PI ${pi.id}): ${(error as Error).message}`,
      );
    }
  }

  /**
   * Sếp không duyệt được lệnh đang có cờ "cần kiểm lại phương án cắt" (409) - kiểm TRƯỚC mọi tác
   * dụng phụ.
   */
  private assertNoCuttingRecheckPending(pi: PIWithRefs): void {
    if (pi.cuttingRecheckRequired) {
      throw new ConflictException(
        `Lệnh ${lenhDisplayCode(pi, pi.items)} vừa đổi xưởng - chờ KHSX kiểm lại phương án cắt (bấm "Đã kiểm" ở ${CUT_SCREEN_NAME}) rồi mới duyệt được.`,
      );
    }
  }

  async mergeItems(
    dto: MergeProductionInvoiceDto,
    actorUserId: string,
  ): Promise<ProductionInvoiceResponseDto> {
    const ids = [...new Set(dto.productionInvoiceItemIds.map((id) => parseBigIntId(id)))];
    // Lặp lại điều kiện của DTO (@ArrayMinSize(2)) có chủ đích: đây là bất biến nghiệp vụ (gộp 1
    // SKU không tiết kiệm được gì) chứ không phải chuyện định dạng request, nên phải đứng vững cả
    // khi service được gọi từ chỗ khác không đi qua ValidationPipe.
    if (ids.length < 2) {
      throw new BadRequestException('Cần ít nhất 2 SKU khác nhau để gộp thành một đợt cắt');
    }
    // Luồng "Solve trước → tạo PI" (2026-09-30): lệnh sản xuất chỉ được tạo từ 1 phương án cắt đã
    // tính xong, dùng được và chưa lỗi thời - thông số cắt lấy từ chính lượt tính đó (không nhận
    // lại từ client: gửi khác với lúc tính là gửi số không khớp với kết quả).
    const proposal = await this.cuttingProposalsService.assertReadyForInvoice(
      dto.cuttingProposalId,
      ids,
    );
    // Chốt máy cắt THỰC SỰ đã dùng vào PI (2026-10-23): KHSX để theo mặc định thì solverOptions không có máy,
    // nhưng lượt tính đã chạy bằng máy mặc định lúc đó - ghi lại để "Tính lại" về sau không đổi máy.
    const solver: SolverOverrideDto = {
      ...(proposal.solverOptions as SolverOverrideDto),
    };
    solver.solverMachine ??= proposal.usedMachine ?? undefined;
    // Trước transaction: sau khi gộp, các SKU này không còn nằm trong danh sách "chưa được gom"
    // mà previewBatch đọc, nên tính sau là ra rỗng.
    const overrideEvidence = await this.buildOverrideEvidence(
      dto.productionInvoiceItemIds,
      solver,
      proposal.id,
    );
    const proposalWorkshopId = await this.requireProposalWorkshopId(proposal);

    const mergedId = await this.prisma.$transaction(async (tx) => {
      // Rà soát 19/12: cùng khoá với "Tính" nháp (requestForBatch) và Sales, thứ tự id tăng - lượt tính chen giữa xếp hàng
      // sau lệnh này, thấy SKU đã vào lệnh nên không tạo lượt vô dụng.
      for (const id of [...ids].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))) {
        await lockBusinessKey(tx, `cutting-batch-solve:${id}`);
      }
      const items = await tx.productionInvoiceItem.findMany({
        where: { id: { in: ids } },
        include: { productionInvoice: true, stages: true, mfgProduct: true, salesOrder: true },
      });
      if (items.length !== ids.length) {
        const found = new Set(items.map((i) => i.id));
        throw new NotFoundException(
          `Không tìm thấy SKU: ${ids.filter((id) => !found.has(id)).join(', ')}`,
        );
      }
      const cancelled = items.filter((i) => i.cancelledAt != null).map((i) => i.id.toString());
      if (cancelled.length > 0) {
        throw new ConflictException(
          `SKU đã huỷ (dòng đơn bị Sales huỷ hoặc dòng của lệnh đã huỷ), không lên lệnh được: ${cancelled.join(', ')}`,
        );
      }
      // LUẬT GỘP (2026-10-24, Sếp: "chỉ được gom các lệnh cách nhau khoảng 3 ngày đổ lại";
      // 13/11/2026: khung 5 ngày) - kiểm lại dù cutting-batch-solve đã
      // chặn: hạn SKU có thể bị sửa giữa lúc tính và lúc gộp. Xem merge-rules.util.
      const mergeCfg = await tx.systemConfig.findUniqueOrThrow({
        where: { id: SYSTEM_CONFIG_ID },
        select: { solverMergeWindowDays: true, solverMergeMaxSkus: true },
      });
      const rule = checkMergeRules(
        items.map((i) => ({
          materialDeadline: i.materialDeadline,
          stages: i.stages,
          label: skuLabel(i.mfgProduct.factoryCode, i.salesOrder?.orderCode),
          groupKey: mergeGroupKeyOf(i),
        })),
        { windowDays: mergeCfg.solverMergeWindowDays, maxSkus: mergeCfg.solverMergeMaxSkus },
      );
      if (!rule.ok) throw new BadRequestException(rule.reason);

      // Đã duyệt = đã sinh ProductionOrder và (có thể) đã chạy solver riêng - kéo vào nhóm nữa thì
      // phần sắt của nó bị tính hai lần.
      const approved = items.filter((i) => i.prodApprovalStatus === ProdApprovalStatus.APPROVED);
      if (approved.length > 0) {
        throw new ConflictException(
          `SKU đã được Sếp duyệt thì không gộp được nữa: ${approved.map((i) => i.id).join(', ')}`,
        );
      }
      // Đang nằm trong nhóm khác: rút ra âm thầm sẽ làm sai phương án cắt của nhóm kia (số đoạn
      // hụt đi so với lúc tính). Muốn đổi tổ hợp thì để Sếp từ chối nhóm cũ trước. `?.isMerged`
      // (2026-08-20): item chưa được gom (productionInvoiceId null - PI không còn tự sinh lúc
      // Sales tạo PO) không có productionInvoice, coi như KHÔNG thuộc đợt gộp nào - đúng nghĩa.
      const alreadyMerged = items.filter((i) => i.productionInvoice?.isMerged);
      if (alreadyMerged.length > 0) {
        throw new ConflictException(
          `SKU đang thuộc đợt gộp khác: ${alreadyMerged
            .map((i) => `${i.id} (${i.productionInvoice?.code ?? '—'})`)
            .join(', ')}`,
        );
      }

      // Cả nhóm cắt cùng lúc nên hạn của nhóm phải theo SKU GẤP NHẤT - lấy hạn muộn hơn là để đơn
      // gấp trễ hẹn.
      const deadlines = items
        .map((i) => this.frameDeadlineOf(i))
        .filter((d): d is Date => d !== null)
        .map((d) => d.getTime());
      const deadline = deadlines.length > 0 ? new Date(Math.min(...deadlines)) : null;

      const created = await tx.productionInvoice.create({
        data: {
          code: await nextProductionInvoiceCode(tx as unknown as PrismaServiceType),
          // Cố ý để null: nhóm có SKU của nhiều đơn hàng, không quy về 1 đơn được. PO gốc của từng
          // SKU nằm ở ProductionInvoiceItem.salesOrderId.
          salesOrderId: null,
          isMerged: true,
          mergedAt: new Date(),
          mergedById: actorUserId,
          deadline,
          // Thông số cắt KHSX đề nghị cho ĐÚNG đợt này (2026-09-14) - null = không xin gì đặc
          // biệt, chạy ngưỡng thường + mặc định công ty lúc Sếp duyệt (xem
          // CuttingProposalsService.buildInvoiceJob/runSolverAndSave).
          solverMaxWastePctOverride: solver.solverMaxWastePctOverride ?? null,
          solverAllowCustomLength: solver.solverAllowCustomLength ?? null,
          solverMachine: solver.solverMachine ?? null,
          solverOverrideReason: solver.solverOverrideReason ?? null,
          solverTimeLimitSecondsOverride: solver.solverTimeLimitSecondsOverride ?? null,
          solverOverrideEvidence: overrideEvidence,
          // Chiều dài cây theo từng quy cách KHSX chọn cho đợt này (2026-09-16). undefined (không
          // phải null) khi không chọn: cột Json? nullable không default, để Prisma bỏ qua cột thay
          // vì phải dùng Prisma.DbNull - cùng idiom overrideEvidence ở trên.
          solverStockLengthsByMaterial: solver.solverStockLengthsByMaterial ?? undefined,
        },
      });
      // Reset sạch mọi vết của chu kỳ duyệt CŨ (2026-08-24, cùng lý do claimSolo()) - 1 trong các
      // item được gộp có thể vừa quay về từ "chưa gom" sau khi bị Sếp từ chối, vẫn còn mang
      // rejectReason/warehouseName/decidedBy... của lần cắt riêng trước.
      // CS5 19/11: có điều kiện theo đúng PI + trạng thái duyệt đã đọc ở trên (không khoá dòng) + so count - lượt tạo
      // lệnh khác chung SKU chen giữa thì báo xung đột thay vì kéo SKU khỏi lệnh kia (để lại lệnh rỗng / mất SKU).
      // prodApprovalStatus nullable: liệt kê giá trị đã đọc thay vì `not: APPROVED` (Prisma `not` làm rơi NULL).
      const { count: moved } = await tx.productionInvoiceItem.updateMany({
        where: {
          OR: items.map((i) => ({
            id: i.id,
            productionInvoiceId: i.productionInvoiceId,
            prodApprovalStatus: i.prodApprovalStatus,
          })),
        },
        data: {
          productionInvoiceId: created.id,
          prodApprovalStatus: null,
          rejectReason: null,
          requestedAt: null,
          requestedById: null,
          warehouseCode: null,
          warehouseName: null,
          // Phần A – Đợt 2 (lsxCode GIỮ - số LSX đi theo dòng SKU). 13/11/2026: phương án đã tính
          // cho một xưởng thì lệnh mang sẵn xưởng đó.
          workshopId: proposalWorkshopId,
          qlsxAt: null,
          qlsxById: null,
          decidedAt: null,
          decidedById: null,
        },
      });
      if (moved !== ids.length) {
        throw new ConflictException(
          'Có SKU vừa được gom vào lệnh sản xuất khác trong lúc tạo đợt gộp - tải lại danh sách',
        );
      }
      // Gắn phương án đã tính vào PI vừa tạo - cùng transaction nên 2 request tạo PI từ cùng 1
      // phương án thì đúng 1 thắng (updateMany có điều kiện + so count).
      await this.cuttingProposalsService.attachToInvoice(tx, proposal.id, created.id);

      return created.id;
    });

    return this.toResponseDto(await this.findOneOrThrow(mergedId.toString()));
  }

  /**
   * "Tiến hành cắt riêng" (GomDotCatPage) - đúng 1 SKU, KHÔNG gộp gì cả (mergeItems() cố ý chặn
   * dưới 2 SKU, xem comment tại đó - gộp 1 SKU không tiết kiệm được gì nên không dùng chung method
   * với ý nghĩa khác hẳn). Item vừa tạo từ PO (2026-08-20: PI không còn tự sinh lúc Sales tạo PO)
   * có `productionInvoiceId: null` - hàm này tạo cho nó 1 PI thường (isMerged=false) của riêng nó,
   * mirror đúng PI 1-1 mà trước đây SalesOrdersService tự tạo tự động.
   */
  async claimSolo(itemId: string, dto: ClaimSoloDto): Promise<ProductionInvoiceResponseDto> {
    const bigId = parseBigIntId(itemId);
    // Luồng "Solve trước → tạo PI" (2026-09-30) - xem mergeItems(): PI chỉ được tạo từ phương án
    // đã tính đúng cho SKU này, thông số cắt lấy từ chính lượt tính.
    const proposal = await this.cuttingProposalsService.assertReadyForInvoice(
      dto.cuttingProposalId,
      [bigId],
    );
    // Chốt máy cắt THỰC SỰ đã dùng vào PI (2026-10-23): KHSX để theo mặc định thì solverOptions không có máy,
    // nhưng lượt tính đã chạy bằng máy mặc định lúc đó - ghi lại để "Tính lại" về sau không đổi máy.
    const solver: SolverOverrideDto = {
      ...(proposal.solverOptions as SolverOverrideDto),
    };
    solver.solverMachine ??= proposal.usedMachine ?? undefined;
    const overrideEvidence = await this.buildOverrideEvidence([itemId], solver, proposal.id);
    const proposalWorkshopId = await this.requireProposalWorkshopId(proposal);
    const item = await this.prisma.productionInvoiceItem.findUnique({
      where: { id: bigId },
      include: { mfgProduct: { select: { factoryCode: true } } },
    });
    if (!item) {
      throw new NotFoundException(`Không tìm thấy SKU ${itemId}`);
    }
    if (item.productionInvoiceId !== null) {
      throw new ConflictException(
        `SKU ${item.mfgProduct.factoryCode} đã được gom vào phiếu sản xuất rồi - không tạo mới đè lên`,
      );
    }
    if (item.cancelledAt != null) {
      throw new ConflictException(
        `SKU ${item.mfgProduct.factoryCode} đã huỷ - không lên lệnh được`,
      );
    }

    const createdId = await this.prisma.$transaction(async (tx) => {
      // Rà soát 19/12: cùng khoá với "Tính" nháp (requestForBatch) - xem mergeItems().
      await lockBusinessKey(tx, `cutting-batch-solve:${bigId}`);
      const created = await tx.productionInvoice.create({
        data: {
          code: await nextProductionInvoiceCode(tx as unknown as PrismaServiceType),
          salesOrderId: item.salesOrderId,
          isMerged: false,
          deadline: item.deliveryDeadline,
          // Thông số cắt KHSX đề nghị cho ĐÚNG SKU này (2026-09-14) - xem comment ở mergeItems().
          solverMaxWastePctOverride: solver.solverMaxWastePctOverride ?? null,
          solverAllowCustomLength: solver.solverAllowCustomLength ?? null,
          solverMachine: solver.solverMachine ?? null,
          solverOverrideReason: solver.solverOverrideReason ?? null,
          solverTimeLimitSecondsOverride: solver.solverTimeLimitSecondsOverride ?? null,
          solverOverrideEvidence: overrideEvidence,
          solverStockLengthsByMaterial: solver.solverStockLengthsByMaterial ?? undefined,
        },
      });
      // Reset sạch mọi vết của chu kỳ duyệt CŨ (2026-08-24) - item này có thể vừa quay về từ
      // "chưa gom" sau khi bị Sếp từ chối (rejectItem), vẫn còn mang rejectReason/warehouseName/
      // decidedBy... của lần cắt riêng trước. PI mới = chu kỳ duyệt mới, không được lộ dữ liệu cũ
      // (lịch sử thật đã có AuditLog lo, xem auditItemApprovalTransition).
      // CS5 19/11: có điều kiện "vẫn chưa gom" + so count - kiểm phía trên đọc ngoài transaction, 2 lượt tạo lệnh chung
      // SKU (từ 2 phương án khác nhau) cùng lúc thì lượt sau đè productionInvoiceId, để lại PI rỗng.
      const { count: claimed } = await tx.productionInvoiceItem.updateMany({
        where: { id: bigId, productionInvoiceId: null },
        data: {
          productionInvoiceId: created.id,
          prodApprovalStatus: null,
          rejectReason: null,
          requestedAt: null,
          requestedById: null,
          warehouseCode: null,
          warehouseName: null,
          workshopId: proposalWorkshopId, // Phần A – Đợt 2 (lsxCode GIỮ); 13/11/2026: mang sẵn xưởng của phương án đã tính
          qlsxAt: null,
          qlsxById: null,
          decidedAt: null,
          decidedById: null,
        },
      });
      if (claimed !== 1) {
        throw new ConflictException(
          `SKU ${item.mfgProduct.factoryCode} vừa được gom vào lệnh sản xuất khác - tải lại danh sách`,
        );
      }
      await this.cuttingProposalsService.attachToInvoice(tx, proposal.id, created.id);
      return created.id;
    });

    return this.toResponseDto(await this.findOneOrThrow(createdId.toString()));
  }

  // ─── Items ──────────────────────────────────────────────────────────────────

  /**
   * KHSX sửa thời hạn kế hoạch của 1 SKU (LenhSXPage "Sửa thời hạn") - materialDeadline/
   * deliveryDeadline ghi thẳng lên item, còn `stages` (Khung cơ khí/Đan/Đóng gói) upsert theo
   * unique (productionInvoiceItemId, stageType) vì đây là mốc kế hoạch do KHSX đặt, không phải
   * tiến độ thực thi Phôi/Hàn/Sơn thật (domain đó chưa tồn tại - xem ProdItemStageType).
   *
   * Phần A – Đợt 9 (YC2): dòng ĐÃ Sếp duyệt không ghi thẳng - đi qua DeadlineChangesService thành yêu cầu chờ Sếp duyệt lại
   * (bỏ `deliveryDeadline`); PI huỷ → 400. Dòng chưa duyệt giữ đường ghi cũ.
   */
  async updateItem(
    piId: string,
    itemId: string,
    dto: UpdateProductionInvoiceItemDto,
    actor: DeadlineActor,
  ): Promise<ProductionInvoiceItemResponseDto> {
    const pi = await this.findOneOrThrow(piId);
    this.assertPiAllowsDeadlineEdit(pi);
    const item = await this.findItemOrThrow(pi.id, itemId);

    if (item.prodApprovalStatus === ProdApprovalStatus.APPROVED) {
      await this.deadlineChanges.saveEntries(
        actor,
        [{ itemId, newValues: this.deadlineValuesOfDto(dto) }],
        'MANUAL',
        { strict: true },
      );
      const updated = await this.findItemOrThrow(pi.id, itemId);
      const out = this.toItemResponseDto(updated);
      const pending = await this.deadlineChanges.pendingByItem([updated.id]);
      out.pendingDeadlineChange = pending.get(updated.id.toString()) ?? null;
      return out;
    }

    // Đợt 9 phần 2 (Q9-3): lệnh đã bắt đầu sản xuất (cắt phôi) thì không sửa mốc; (Q9-2) thứ tự mốc ngược thì không lưu.
    await this.assertFloorNotStarted(pi, [item]);
    await this.prisma.$transaction(async (tx) => {
      await this.assertStillUnapprovedInTx(tx, [item.id]); // LS4 19/11
      await this.deadlineWriter.applyItemDeadlines(tx, item.id, dto);
      if (pi.isMerged) await this.deadlineWriter.assertMergedPiDeadlineRule(tx, pi.id);
      await this.assertMilestoneOrderAfterWrite(tx, pi, [item]);
    });

    const updated = await this.findItemOrThrow(pi.id, itemId);
    await this.deadlineWriter.auditAndNotifyDeadlineChange(pi.code, item, updated);
    return this.toItemResponseDto(updated);
  }

  /**
   * "Sửa thời hạn" cả PI trong MỘT giao dịch (2026-10-24) - xem UpdateItemsDeadlinesDto. Lệnh gộp: lưu hết rồi kiểm luật gộp (mốc cần
   * sắt các SKU cách nhau ≤ solverMergeWindowDays); vi phạm -> 400 kèm câu báo, KHÔNG lưu gì (rollback).
   *
   * Phần A – Đợt 9 (YC2): tách dòng theo duyệt. Dòng chưa duyệt → đường ghi cũ (gồm `deliveryDeadline`); dòng đã duyệt → yêu cầu chờ Sếp
   * (bỏ `deliveryDeadline`, strict: lỗi dòng nào thì 400 cả lần). Hạn của PI (`dto.deadline`) chỉ ghi khi PI không có dòng đã duyệt.
   * Dòng đã duyệt được kiểm TRƯỚC khi ghi bất cứ gì để lần lưu hỏng thì không lưu dở dòng chưa duyệt.
   */
  async updateItemsDeadlines(
    piId: string,
    dto: UpdateItemsDeadlinesDto,
    actor: DeadlineActor,
  ): Promise<ProductionInvoiceResponseDto> {
    const pi = await this.findOneOrThrow(piId);
    this.assertPiAllowsDeadlineEdit(pi);
    const befores = await Promise.all(dto.items.map((e) => this.findItemOrThrow(pi.id, e.itemId)));

    const plain: { entry: (typeof dto.items)[number]; before: PIItemWithRefs }[] = [];
    const approvedEntries: DeadlineEntryInput[] = [];
    for (const [idx, entry] of dto.items.entries()) {
      if (befores[idx].prodApprovalStatus === ProdApprovalStatus.APPROVED) {
        approvedEntries.push({ itemId: entry.itemId, newValues: this.deadlineValuesOfDto(entry) });
      } else {
        plain.push({ entry, before: befores[idx] });
      }
    }
    if (approvedEntries.length > 0) {
      const checks = await this.deadlineChanges.previewEntries(approvedEntries);
      const errors = checks.flatMap((c) =>
        c.errors.map((e) => `${c.lenhCode} · ${c.skuCode}: ${e}`),
      );
      if (errors.length > 0) throw new BadRequestException(errors.join('\n'));
    }
    // Đợt 9 phần 2 (Q9-3): dòng sửa thẳng mà lệnh đã bắt đầu sản xuất (cắt phôi) → 400, chưa ghi gì.
    await this.assertFloorNotStarted(
      pi,
      plain.map((p) => p.before),
    );
    const hasApprovedItem = pi.items.some(
      (i) => i.prodApprovalStatus === ProdApprovalStatus.APPROVED,
    );

    // L7 (danh sách lỗi 16/11, 18/11): dòng chưa duyệt (ghi thẳng) và yêu cầu chờ Sếp của dòng đã duyệt nay cùng 1 transaction - trước
    // đây yêu cầu chờ duyệt tạo ở transaction thứ 2 SAU khi dòng chưa duyệt đã commit, lỗi giữa chừng để lại lưu nửa vời. Khoá nghiệp
    // vụ của MỌI dòng lấy ngay đầu (cùng thứ tự với saveEntries) để không khoá chéo với lượt sửa mốc khác.
    let approvedOutcome: DeadlineSaveOutcome | null = null;
    try {
      await this.prisma.$transaction(async (tx) => {
        await this.deadlineChanges.lockForEntries(
          tx,
          dto.items.map((e) => ({ itemId: e.itemId, newValues: {} })),
        );
        // LS4: hạn chung PI chỉ ghi khi CẢ lệnh chưa có dòng duyệt -> khoá mọi dòng của lệnh; không thì chỉ dòng ghi thẳng.
        await this.assertStillUnapprovedInTx(
          tx,
          dto.deadline && !hasApprovedItem
            ? pi.items.map((i) => i.id)
            : plain.map((p) => p.before.id),
        );
        if (dto.deadline && !hasApprovedItem) {
          await tx.productionInvoice.update({
            where: { id: pi.id },
            data: { deadline: new Date(dto.deadline) },
          });
        }
        for (const { entry, before } of plain) {
          await this.deadlineWriter.applyItemDeadlines(tx, before.id, entry);
        }
        if (pi.isMerged && plain.length > 0) {
          await this.deadlineWriter.assertMergedPiDeadlineRule(tx, pi.id);
        }
        // Đợt 9 phần 2 (Q9-2): thứ tự mốc ngược ở dòng có đổi → 400, rollback cả lần (kể cả hạn PI).
        await this.assertMilestoneOrderAfterWrite(
          tx,
          pi,
          plain.map((p) => p.before),
        );
        if (approvedEntries.length > 0) {
          approvedOutcome = await this.deadlineChanges.saveEntriesInTx(
            tx,
            actor,
            approvedEntries,
            'MANUAL',
            { strict: true },
          );
        }
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException(DEADLINE_PENDING_CONFLICT);
      }
      throw error;
    }

    const applied: DeadlineEntryCheck[] = [];
    for (const { entry, before } of plain) {
      const updated = await this.findItemOrThrow(pi.id, entry.itemId);
      await this.deadlineWriter.auditAndNotifyDeadlineChange(pi.code, before, updated);
      const changes = diffValues(valuesOfItem(before), valuesOfItem(updated));
      applied.push({
        itemId: updated.id.toString(),
        lenhCode: updated.lsxCode ?? lenhDisplayCode(pi, pi.items),
        skuCode: updated.mfgProduct.factoryCode,
        kind: changes.length > 0 ? 'APPLY' : 'NO_CHANGE',
        changes,
        errors: [],
        // Cảnh báo thứ tự mốc cho cả dòng sửa thẳng - chỉ khi có đổi; khi ORDER_VIOLATION_BLOCKS = true thì đã bị chặn ở
        // giao dịch (Đợt 9 phần 2, Q9-2) nên đến đây không còn câu nào; = false thì chỉ cảnh báo.
        warnings:
          changes.length > 0 && !ORDER_VIOLATION_BLOCKS
            ? milestoneOrderWarnings({
                ...valuesOfItem(updated),
                deliveryDeadline: updated.deliveryDeadline
                  ? vnDayKey(updated.deliveryDeadline)
                  : null,
              })
            : [],
      });
    }

    let batch: DeadlineChangeBatchDto | null = null;
    if (approvedOutcome) {
      const saved = await this.deadlineChanges.finishSave(actor, approvedOutcome);
      batch = saved.batch;
    }
    const out = await this.findOne(piId);
    out.deadlineSave = { applied, batch, skipped: [] };
    return out;
  }

  /**
   * LS4 19/11: khoá dòng (FOR UPDATE, theo id) rồi kiểm lại trong transaction rằng các dòng xếp nhánh "ghi thẳng" VẪN chưa duyệt -
   * phân loại đọc ngoài transaction, Sếp duyệt chen giữa thì mốc mới đã ghi thẳng lên dòng APPROVED, không qua yêu cầu chờ Sếp.
   * Khoá trước thì lượt duyệt của Sếp chờ tới khi lưu xong (sửa trước - duyệt sau, đúng thứ tự).
   */
  private async assertStillUnapprovedInTx(tx: PrismaTx, itemIds: bigint[]): Promise<void> {
    if (itemIds.length === 0) return;
    const rows = await tx.$queryRaw<{ id: bigint; prodApprovalStatus: string | null }[]>`
      SELECT id, "prodApprovalStatus" FROM production_invoice_items
      WHERE id IN (${Prisma.join(itemIds)}) ORDER BY id FOR UPDATE`;
    if (rows.some((r) => r.prodApprovalStatus === ProdApprovalStatus.APPROVED)) {
      throw new ConflictException(
        'Lệnh vừa được Sếp duyệt trong lúc bạn sửa - tải lại rồi sửa lại (mốc của dòng đã duyệt phải gửi Sếp duyệt lại)',
      );
    }
  }

  /** Đầu vào "Sửa thời hạn" → mốc dạng `DeadlineValues` ('YYYY-MM-DD' ngày VN). `deliveryDeadline` KHÔNG vào (dòng đã duyệt không đổi hạn giao). */
  private deadlineValuesOfDto(dto: UpdateProductionInvoiceItemDto): DeadlineValues {
    const out: DeadlineValues = {};
    if (dto.materialDeadline) out.materialDeadline = vnDayKey(new Date(dto.materialDeadline));
    if (dto.finishedMaterialDeadline) {
      out.finishedMaterialDeadline = vnDayKey(new Date(dto.finishedMaterialDeadline));
    }
    for (const st of dto.stages ?? []) {
      out[`stage.${st.stageType}` as DeadlineFieldKey] = vnDayKey(new Date(st.deadline));
    }
    return out;
  }

  /** Mã lệnh hiển thị của dòng (số LSX của dòng, không có thì mã gộp của lệnh) - như phần `applied`. */
  private lenhCodeOfItem(
    pi: { code: string; items: readonly { lsxCode?: string | null }[] },
    item: { lsxCode: string | null },
  ): string {
    return item.lsxCode ?? lenhDisplayCode(pi, pi.items);
  }

  /**
   * Phần A – Đợt 9 phần 2 (Q9-3): dòng sửa thẳng mà lệnh SX đã bắt đầu (floorStage khác PENDING) → 400. Chưa có lệnh SX = chưa bắt đầu.
   * Phòng xa: dòng chưa Sếp duyệt thường chưa có lệnh SX.
   */
  private async assertFloorNotStarted(
    pi: { code: string; items: readonly { lsxCode?: string | null }[] },
    items: PIItemWithRefs[],
  ): Promise<void> {
    if (items.length === 0) return;
    const orders = await this.prisma.productionOrder.findMany({
      where: { productionInvoiceItemId: { in: items.map((i) => i.id) } },
      select: { productionInvoiceItemId: true, floorStage: true },
    });
    const started = new Set(
      orders
        .filter((o) => o.floorStage !== ProductionOrderFloorStage.PENDING)
        .map((o) => String(o.productionInvoiceItemId)),
    );
    const lines = items
      .filter((i) => started.has(i.id.toString()))
      .map(
        (i) =>
          `${this.lenhCodeOfItem(pi, i)} · ${i.mfgProduct.factoryCode}: ${FLOOR_STARTED_ERROR}`,
      );
    if (lines.length > 0) throw new BadRequestException(lines.join('\n'));
  }

  /**
   * Phần A – Đợt 9 phần 2 (Q9-2 = B): sau khi ghi dòng sửa thẳng, đọc lại trong giao dịch; dòng CÓ ĐỔI mà thứ tự mốc ngược →
   * 400 (rollback cả lần). Dòng không đổi thì không kiểm (dữ liệu cũ sai thứ tự không chặn dòng không sửa). `ORDER_VIOLATION_BLOCKS`
   * = false thì không chặn (chỉ còn cảnh báo ở kết quả).
   */
  private async assertMilestoneOrderAfterWrite(
    tx: PrismaTx,
    pi: { code: string; deadline: Date | null; items: readonly { lsxCode?: string | null }[] },
    befores: PIItemWithRefs[],
  ): Promise<void> {
    if (!ORDER_VIOLATION_BLOCKS) return;
    const lines: string[] = [];
    for (const before of befores) {
      const after = await tx.productionInvoiceItem.findUniqueOrThrow({
        where: { id: before.id },
        include: { stages: true },
      });
      const valuesChanged = diffValues(valuesOfItem(before), valuesOfItem(after)).length > 0;
      const deliveryChanged =
        (before.deliveryDeadline?.getTime() ?? null) !==
        (after.deliveryDeadline?.getTime() ?? null);
      if (!valuesChanged && !deliveryChanged) continue;
      // Hạn giao riêng của dòng, chưa có thì hạn của lệnh (như form hiện; lõi đổi mốc kiểm cùng cách).
      const delivery = after.deliveryDeadline ?? pi.deadline ?? null;
      const warnings = milestoneOrderWarnings({
        ...valuesOfItem(after),
        deliveryDeadline: delivery ? vnDayKey(delivery) : null,
      });
      for (const w of warnings) {
        lines.push(`${this.lenhCodeOfItem(pi, before)} · ${before.mfgProduct.factoryCode}: ${w}`);
      }
    }
    if (lines.length > 0) throw new BadRequestException(lines.join('\n'));
  }

  /** Đợt 9: PI huỷ không sửa mốc được (lệnh Kết thúc do DeadlineChangesService chặn riêng cho dòng đã duyệt). */
  private assertPiAllowsDeadlineEdit(pi: { status: ProductionInvoiceStatus }): void {
    if (pi.status === ProductionInvoiceStatus.CANCELLED) {
      throw new BadRequestException('Lệnh đã huỷ - không sửa được thời hạn');
    }
  }

  // ─── Phần A – Đợt 2: số LSX + xưởng cơ khí ─────────────────────────────────────

  /**
   * Phần A – Đợt 2: KHSX/Admin nhập-sửa-xoá số LSX của 1 dòng SKU (PATCH :id/items/:itemId/lsx). Số lưu dạng chuẩn hoá,
   * không trùng toàn hệ thống. Dòng đã Sếp duyệt: chỉ được BỔ SUNG khi đang trống, đổi/xoá phải là Admin.
   */
  async updateItemLsx(
    piId: string,
    itemId: string,
    raw: string | null,
    actor: { id: string; roles: string[] },
  ): Promise<ProductionInvoiceItemResponseDto> {
    const pi = await this.findOneOrThrow(piId);
    const item = await this.findItemOrThrow(pi.id, itemId);

    const trimmed = raw === null ? '' : raw.trim();
    const next = trimmed === '' ? null : normalizeLsxCode(trimmed);
    if (next !== null && !isValidLsxCode(next)) {
      throw new BadRequestException(LSX_FORMAT_HINT);
    }
    if (next === item.lsxCode) return this.toItemResponseDto(item);

    if (next !== null) {
      const config = await this.prisma.systemConfig.findUniqueOrThrow({
        where: { id: SYSTEM_CONFIG_ID },
        select: { lsxPrefixes: true },
      });
      const prefix = lsxPrefixOf(next);
      if (
        config.lsxPrefixes.length > 0 &&
        prefix !== null &&
        !config.lsxPrefixes.includes(prefix)
      ) {
        throw new BadRequestException(
          `Tiền tố ${prefix} chưa có trong Cấu hình hệ thống (đang có: ${config.lsxPrefixes.join(', ')})`,
        );
      }
    }
    if (
      item.prodApprovalStatus === ProdApprovalStatus.APPROVED &&
      item.lsxCode !== null &&
      !actor.roles.includes(DEFAULT_ROLES.ADMIN)
    ) {
      throw new ForbiddenException(
        'Lệnh đã được Sếp duyệt - số LSX chỉ được bổ sung khi đang trống; muốn đổi phải nhờ Admin',
      );
    }
    if (next !== null) await this.assertLsxNotTaken(next, item);

    try {
      await this.prisma.productionInvoiceItem.update({
        where: { id: item.id },
        data: { lsxCode: next },
      });
    } catch (error) {
      if (
        next !== null &&
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        // 2 người nhập cùng số cùng lúc: unique index chặn người thứ hai.
        await this.assertLsxNotTaken(next, item);
        throw new ConflictException(`Số LSX ${next} đang được dùng ở một lệnh khác`);
      }
      throw error;
    }
    await auditEvent(this.prisma, this.cls, this.logger, {
      action: AuditAction.UPDATE,
      tableName: 'ProductionInvoiceItem',
      recordId: item.id,
      oldValue: { lsxCode: item.lsxCode },
      newValue: { lsxCode: next },
    });
    this.publishRealtime('PRODUCTION_INVOICE', pi.id, 'UPDATED', actor.id);
    return this.toItemResponseDto(await this.findItemOrThrow(pi.id, itemId));
  }

  /**
   * Số LSX đã có ở dòng khác -> 409 kèm mã lệnh đang giữ số. Quản lý chốt 21/12/2026 (câu 1): số chỉ còn ở dòng ĐÃ HUỶ thì dòng làm lại
   * của chính dòng đơn đó được dùng lại; lệnh khác thì không (tránh 1 số trên giấy chỉ 2 đơn khác nhau).
   */
  private async assertLsxNotTaken(
    lsxCode: string,
    item: { id: bigint; salesOrderItemId: bigint | null },
  ): Promise<void> {
    const holders = await this.prisma.productionInvoiceItem.findMany({
      // Không phân biệt hoa thường: "GP-190 (bàn)" và "GP-190 (Bàn)" là 1 số (file Kế hoạch SX cũng so như vậy - lsxKey).
      where: { lsxCode: { equals: lsxCode, mode: 'insensitive' }, id: { not: item.id } },
      include: { mfgProduct: true },
      orderBy: { id: 'desc' },
    });
    const holder =
      holders.find((h) => h.cancelledAt == null) ??
      holders.find(
        (h) => item.salesOrderItemId == null || h.salesOrderItemId !== item.salesOrderItemId,
      );
    if (!holder) return;
    if (holder.cancelledAt != null) {
      throw new ConflictException(
        `Số LSX ${lsxCode} đã dùng ở SKU ${holder.mfgProduct.factoryCode} (đã huỷ) - chỉ dòng làm lại của SKU đó mới dùng lại số này`,
      );
    }
    let where = 'SKU chưa gom vào lệnh';
    if (holder.productionInvoiceId !== null) {
      const codes = await loadLenhDisplayCodes(this.prisma, [holder.productionInvoiceId]);
      where = codes.get(holder.productionInvoiceId.toString()) ?? where;
    }
    throw new ConflictException(
      `Số LSX ${lsxCode} đang dùng ở lệnh ${where} (SKU ${holder.mfgProduct.factoryCode})`,
    );
  }

  /**
   * Phần A – Đợt 2: đổi xưởng cơ khí của CẢ lệnh (PATCH :id/workshop) khi lệnh chờ QLSX / đã gửi Sếp / đã duyệt - chỉ được khi
   * chưa xuất sắt / vật tư cho xưởng. Kiểm 2 lần (trước + trong transaction) để chống đua với xuất sắt.
   * 16/11/2026: người đổi là KHSX (hoặc Admin), QLSX không còn quyền (chặn ở controller). Từ 23/11/2026 hàng đợi xưởng đã bỏ nên
   * không còn dời dòng hàng đợi: tập lệnh của từng tổ tính thẳng theo xưởng của lệnh.
   */
  async changeWorkshop(
    piId: string,
    workshopId: string,
    reason: string,
    actorUserId: string,
  ): Promise<ProductionInvoiceResponseDto> {
    const pi = await this.findOneOrThrow(piId);
    if (pi.items.length === 0) {
      throw new ConflictException(`Lệnh ${pi.code} không còn SKU nào - không đổi xưởng được`);
    }
    // Ai có gắn xưởng (vd KHSX phụ trách 1 xưởng) chỉ đổi được lệnh của chính xưởng mình (lệnh xưởng sơn nhờ chỉ xem) -> 403;
    // KHSX / Admin không gắn xưởng thì không bị chặn.
    const scope = await this.assertCanManageItems(actorUserId, pi.items, 'lệnh này');
    const notSent = pi.items.find(
      (it) =>
        it.prodApprovalStatus !== ProdApprovalStatus.WAITING_QLSX &&
        it.prodApprovalStatus !== ProdApprovalStatus.WAITING_BOSS &&
        it.prodApprovalStatus !== ProdApprovalStatus.APPROVED,
    );
    if (notSent) {
      throw new ConflictException(
        `Chỉ đổi xưởng khi mọi SKU của lệnh đang chờ QLSX, đã gửi Sếp hoặc đã duyệt (còn SKU ${
          notSent.mfgProduct.factoryCode
        }: ${notSent.prodApprovalStatus ?? 'chưa gửi'})`,
      );
    }
    const workshop = await this.prisma.workshop.findUnique({
      where: { id: parseBigIntId(workshopId) },
    });
    if (!workshop || !workshop.isActive) {
      throw new BadRequestException('Xưởng cơ khí không tồn tại hoặc đã ngừng dùng');
    }
    if (pi.items.every((it) => it.workshopId === workshop.id)) {
      throw new BadRequestException(`Lệnh đang ở ${workshop.name} rồi`);
    }
    const displayCode = lenhDisplayCode(pi, pi.items);
    const ids = pi.items.map((it) => it.id);
    await this.assertNoMaterialIssued(this.prisma, pi.id, ids, displayCode);

    // Các xưởng của lệnh lúc đọc: so với xưởng SAU khoá để bắt 2 lần đổi xưởng cùng lúc. So theo TẬP xưởng vì lockPisForIssue
    // (workshopsOfPis) chỉ trả 1 xưởng, không theo thứ tự cố định - lệnh dữ liệu cũ lẫn 2 xưởng không được bị chặn nhầm
    // (đổi xưởng chính là cách gom lệnh đó về 1 xưởng).
    const workshopsAtRead = new Set(
      pi.items.flatMap((it) => (it.workshopId != null ? [it.workshopId.toString()] : [])),
    );
    let cuttingRecheckFlagged = false;
    const notifyWorkshopMove = await this.prisma.$transaction(async (tx) => {
      // 26/12/2026: khoá đề xuất mua của lệnh TRƯỚC khi khoá dòng lệnh, cùng thứ tự với duyệt phương án / nhận hàng (sửa dòng mua
      // rồi ghi giữ chỗ trỏ về dòng lệnh) - ngược thứ tự thì 2 bên chờ chéo nhau.
      await lockBusinessKey(tx, `purchase-proposal-merge:${pi.id}`);
      const proposals = await tx.purchaseProposal.findMany({
        where: { productionInvoiceId: pi.id },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      for (const { id } of proposals) await lockBusinessKey(tx, `purchase-proposal-mutate:${id}`);
      // Rà soát 14/11 CK6 (người B): khoá dòng lệnh làm việc ĐẦU TIÊN (sau khoá mua) - CÙNG khoá với xuất sắt / xác nhận phiếu XK
      // (lockPisForIssue). Lượt xuất đang chạy xong trước thì assertNoMaterialIssued() dưới thấy; chạy sau thì nó thấy xưởng mới.
      const locked = (await lockPisForIssue(tx, [pi.id])).get(pi.id.toString());
      // Người khác vừa đổi xưởng xong trong lúc mình chờ khoá -> dừng, không đổi chồng lên (xưởng cũ trong thông báo / hàng đợi sẽ sai).
      const changedMeanwhile =
        locked != null &&
        (locked.workshopId == null
          ? workshopsAtRead.size > 0
          : !workshopsAtRead.has(locked.workshopId.toString()));
      if (changedMeanwhile) {
        throw new ConflictException(
          `Lệnh ${displayCode} vừa được đổi xưởng bởi người khác - tải lại trang rồi thử lại`,
        );
      }
      await this.assertNoMaterialIssued(tx, pi.id, ids, displayCode);
      const { count } = await tx.productionInvoiceItem.updateMany({
        where: {
          id: { in: ids },
          prodApprovalStatus: {
            in: [
              ProdApprovalStatus.WAITING_QLSX,
              ProdApprovalStatus.WAITING_BOSS,
              ProdApprovalStatus.APPROVED,
            ],
          },
        },
        data: { workshopId: workshop.id },
      });
      if (count !== ids.length) {
        throw new ConflictException(
          `Lệnh ${displayCode} đã có thay đổi khác trong lúc đổi xưởng - tải lại trang rồi thử lại`,
        );
      }
      // Phần A (13/11/2026: kể cả lệnh CHƯA duyệt): lệnh có phương án cắt đã tính xong chưa huỷ ->
      // bật cờ "cần kiểm lại". Không tự tính lại.
      cuttingRecheckFlagged = await this.flagCuttingRecheckOnWorkshopChange(tx, pi.id);
      // Người B (10/11/2026): đổi nơi nhận dòng mua chưa về sang kho xưởng mới, cùng lần lưu; thông báo gửi sau commit.
      return this.workshopMove.afterWorkshopChanged(tx, pi.id, workshop.id, actorUserId);
    }, PURCHASE_TX_OPTIONS);
    await notifyWorkshopMove();
    for (const it of pi.items) {
      await auditEvent(this.prisma, this.cls, this.logger, {
        action: AuditAction.UPDATE,
        tableName: 'ProductionInvoiceItem',
        recordId: it.id,
        oldValue: {
          workshopId: it.workshopId?.toString() ?? null,
          workshopCode: it.workshop?.code ?? null,
        },
        newValue: { workshopId: workshop.id.toString(), workshopCode: workshop.code, reason },
      });
    }
    // Phần A – Đợt 3 (V4-5): đổi sang xưởng làm số ngày khác -> báo KHSX đặt lại mốc.
    await this.notifyTimelineReplanIfNeeded(pi, pi.items, workshop, actorUserId);
    try {
      // Id xưởng liên quan (cũ + mới) để RecipientResolver giữ QLSX xưởng cũ: thông báo phát sau commit, lúc đó
      // mọi SKU đã ở xưởng mới nên tra theo piCode sẽ loại nhầm họ.
      const workshopIdSet = new Set<string>([workshop.id.toString()]);
      for (const it of pi.items)
        if (it.workshopId != null) workshopIdSet.add(it.workshopId.toString());
      await this.notifications.emit('PI_WORKSHOP_CHANGED', {
        entityId: pi.id.toString(),
        actorId: actorUserId,
        params: {
          piCode: pi.code,
          displayCode,
          fromWorkshop: pi.items.find((it) => it.workshop)?.workshop?.name ?? null,
          toWorkshop: workshop.name,
          reason,
          count: ids.length,
          workshopIds: [...workshopIdSet],
          // "Tổng hợp lệnh SX" hiện lệnh khi có ÍT NHẤT 1 SKU đã duyệt; chưa SKU nào duyệt thì màn đó không có lệnh -> link
          // thông báo trỏ tới màn lệnh SX / chờ duyệt.
          approved: pi.items.some((it) => it.prodApprovalStatus === ProdApprovalStatus.APPROVED),
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to create PI_WORKSHOP_CHANGED notification (PI ${pi.id}): ${(error as Error).message}`,
      );
    }
    if (cuttingRecheckFlagged) {
      await this.emitCuttingRecheckRequired(
        pi,
        pi.items.find((it) => it.workshop)?.workshop?.name ?? null,
        workshop.name,
        actorUserId,
      );
    }
    // Đổi lúc còn chờ QLSX: phát lại "lệnh chờ QLSX" để QLSX xưởng MỚI nhận (đóng bản cũ trước vì dedupeKey trùng).
    const waitingQlsx = pi.items.filter(
      (it) => it.prodApprovalStatus === ProdApprovalStatus.WAITING_QLSX,
    ).length;
    if (waitingQlsx > 0) {
      await this.resolvePiNotifications('PRODUCTION_INVOICE', pi.id, ['PI_SENT_TO_QLSX']);
      await this.notifyPi(
        'PI_SENT_TO_QLSX',
        pi.id,
        { piCode: pi.code, count: waitingQlsx },
        `PI_SENT_TO_QLSX:${pi.id}`,
        actorUserId,
      );
    }
    this.publishRealtime('PRODUCTION_INVOICE', pi.id, 'UPDATED', actorUserId);
    // Không lọc theo phạm vi: lệnh vừa chuyển đi có thể đã ngoài tầm xem của chính người chuyển (tránh 404); canManage tính theo xưởng mới.
    const result = await this.findOne(piId);
    result.canManage = this.workshopScope.canManage(scope, workshop.id);
    return result;
  }

  /** Xem trước vật tư ngoài sắt của 1 lệnh: giữ kết quả 60 giây (AC-1.9). Khoá = lệnh + các dòng đang chờ + cờ đổi xưởng. */
  private readonly approvalPreviewCache = new Map<
    string,
    { expiresAt: number; value: ApprovalPreviewResponse }
  >();
  private static readonly APPROVAL_PREVIEW_TTL_MS = 60_000;

  /**
   * Việc 1 gói màn Sếp (API-1): vật tư ngoài sắt phải mua THÊM nếu Giám đốc duyệt lệnh này. CHỈ ĐỌC, không khoá (không
   * lockBusinessKey, không FOR UPDATE, không ghi giữ chỗ / dòng mua). Mỗi lệnh tính riêng (lệnh chờ không giữ chỗ, L7); lệnh khác
   * đang chờ cùng dùng vật tư thì ghi ở `otherPendingLenhCodes`.
   *
   * Gọi 4 nguồn qua method CHỈ-ĐỌC của 3 service mua ngoài sắt (mỗi method gọi hàm đọc số dùng chung ở non-steel-demand.util.ts mà
   * đường ghi cũng dùng): ConsumableMaterialPurchaseService.previewDemand (TIEU_HAO), PieceMaterialYieldPurchaseService.previewDemand +
   * MaterialYieldRecipePurchaseService.previewOwnDemand (VAT_TU_TP), MaterialYieldRecipePurchaseService.previewSharedPool (TON_CHUNG).
   * Nguồn nào lỗi (vd vật tư chưa gắn kho) thì thành `errors[]` của nguồn đó, các nguồn khác vẫn tính (AC-1.4).
   */
  async getApprovalPreview(piId: bigint): Promise<ApprovalPreviewResponse> {
    const pi = await this.prisma.productionInvoice.findUnique({
      where: { id: piId },
      include: {
        items: {
          include: { mfgProduct: true, workshop: true },
          orderBy: { id: 'asc' },
        },
      },
    });
    if (!pi) {
      throw new NotFoundException('Không tìm thấy lệnh sản xuất');
    }
    const displayCode = lenhDisplayCode(pi, pi.items);
    const waiting = pi.items.filter(
      (it) => it.prodApprovalStatus === ProdApprovalStatus.WAITING_BOSS,
    );
    if (waiting.length === 0) {
      throw new ConflictException(`Lệnh ${displayCode} không còn chờ Giám đốc duyệt`);
    }
    // Khoá cache: lệnh + từng dòng chờ (SL, SKU, dây / nệm, kho, xưởng) + cờ đổi xưởng - sửa dòng thì không dùng số cũ.
    const cacheKey = `${piId}:${pi.cuttingRecheckRequired}:${waiting
      .map((it) =>
        [
          it.id,
          it.mfgProductId,
          it.quantity,
          it.wireMaterialId,
          it.cushionMaterialId,
          it.warehouseCode,
          it.workshopId,
        ].join('/'),
      )
      .join(',')}`;
    const now = Date.now();
    const cached = this.approvalPreviewCache.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.value;
    for (const [key, entry] of this.approvalPreviewCache) {
      if (entry.expiresAt <= now) this.approvalPreviewCache.delete(key);
    }

    const errors: ApprovalPreviewErrorDto[] = [];
    const skuCodeByItemId = new Map(
      pi.items.map((it) => [it.id.toString(), it.mfgProduct.factoryCode]),
    );
    const skuCodeByOrderId = new Map<string, string>();

    // Lệnh thật đã có của PI (các dòng đã duyệt trước đó) + lệnh ẢO của mỗi dòng chờ duyệt (id = −id dòng).
    const realOrders = await this.prisma.productionOrder.findMany({
      where: { productionInvoiceItem: { productionInvoiceId: pi.id }, ...NOT_CANCELLED_ORDER },
      include: { productionInvoiceItem: { select: { id: true, warehouseCode: true } } },
    });
    for (const o of realOrders) {
      skuCodeByOrderId.set(
        o.id.toString(),
        skuCodeByItemId.get(o.productionInvoiceItem.id.toString()) ?? '',
      );
    }
    const revisionByItemId = await this.resolvePreviewRevisions(pi.id, waiting);
    const virtualOrders: DemandOrder[] = [];
    const itemByVirtualId = new Map<string, string>();
    for (const it of waiting) {
      const revisionId = revisionByItemId.get(it.id);
      if (revisionId == null) {
        errors.push({
          skuCode: it.mfgProduct.factoryCode,
          source: null,
          message: `SKU ${it.mfgProduct.factoryCode} chưa có bản định mức đang dùng`,
        });
        continue;
      }
      const virtualId = -it.id;
      skuCodeByOrderId.set(virtualId.toString(), it.mfgProduct.factoryCode);
      itemByVirtualId.set(virtualId.toString(), it.id.toString());
      virtualOrders.push({
        id: virtualId,
        bomRevisionId: revisionId,
        quantity: it.quantity,
        wireMaterialId: it.wireMaterialId ?? null,
        cushionMaterialId: it.cushionMaterialId ?? null,
        warehouseCode: it.warehouseCode ?? null,
      });
    }
    const allOrders = [...realOrders.map((o) => toDemandOrder(o)), ...virtualOrders];

    const skuCodesOf = (orderIds: readonly string[]): string[] =>
      [
        ...new Set(orderIds.map((id) => skuCodeByOrderId.get(id)).filter((c): c is string => !!c)),
      ].sort();
    const toErrorDto = (e: NonSteelPreviewError): ApprovalPreviewErrorDto => {
      const codes = skuCodesOf(e.orderIds);
      return {
        skuCode: codes.length === 1 ? codes[0] : null,
        source: e.source,
        message: e.message,
      };
    };
    const runSource = async (
      source: NonSteelSource,
      fn: () => Promise<NonSteelSourcePreview>,
    ): Promise<NonSteelSourcePreview> => {
      try {
        return await fn();
      } catch (error) {
        this.logger.error(
          `Xem trước vật tư ngoài sắt (${source}) lỗi cho lệnh ${displayCode}: ${(error as Error).message}`,
        );
        return {
          lines: [],
          errors: [
            {
              source,
              message:
                error instanceof HttpException
                  ? error.message
                  : `Chưa tính được ${NON_STEEL_SOURCE_LABEL[source]} của lệnh này - xem lại sau`,
              orderIds: [],
            },
          ],
        };
      }
    };

    // Đúng thứ tự đường ghi (computeNonSteelPurchaseProposals): theo mảnh -> tiêu hao -> tồn chung -> công thức theo lệnh; nguồn sau
    // thấy giữ chỗ ảo của nguồn trước qua `ctx`.
    const results: NonSteelSourcePreview[] = [];
    if (virtualOrders.length > 0) {
      const existing = await loadPreviewExistingItems(this.prisma, pi.id).catch(
        (error: unknown) => {
          this.logger.error(
            `Xem trước vật tư ngoài sắt: không đọc được dòng mua hiện có: ${(error as Error).message}`,
          );
          return [];
        },
      );
      const ctx = new PreviewContext(existing);
      results.push(
        await runSource('VAT_TU_TP', () =>
          this.pieceMaterialYieldPurchaseService.previewDemand(pi.id, allOrders, ctx),
        ),
        await runSource('TIEU_HAO', () =>
          this.consumableMaterialPurchaseService.previewDemand(pi.id, allOrders, ctx),
        ),
        await runSource('TON_CHUNG', () =>
          this.materialYieldRecipePurchaseService.previewSharedPool(pi.id, virtualOrders, ctx),
        ),
        await runSource('VAT_TU_TP', () =>
          this.materialYieldRecipePurchaseService.previewOwnDemand(pi.id, allOrders, ctx),
        ),
      );
    }
    const lines: NonSteelPreviewLine[] = results.flatMap((r) => r.lines);
    for (const r of results) for (const e of r.errors) errors.push(toErrorDto(e));

    // AC-1.11: SKU không góp nhu cầu vào dòng nào của nguồn nào. Chỉ nói được khi mọi nguồn tính xong (nguồn lỗi thì chưa biết).
    if (results.every((r) => r.errors.length === 0)) {
      const contributed = new Set(lines.flatMap((l) => l.orderIds));
      for (const it of waiting) {
        const virtualId = (-it.id).toString();
        if (itemByVirtualId.has(virtualId) && !contributed.has(virtualId)) {
          errors.push({
            skuCode: it.mfgProduct.factoryCode,
            source: null,
            message: `SKU ${it.mfgProduct.factoryCode} chưa có định mức vật tư ngoài sắt`,
          });
        }
      }
    }

    const buyLines = lines.filter((l) => l.buyQty > 0);
    const otherByMaterial =
      buyLines.length > 0
        ? await this.otherPendingLenhByMaterial(pi.id)
        : new Map<string, string[]>();
    const materialIds = [...new Set(buyLines.map((l) => l.materialId))];
    const warehouseIds = [...new Set(buyLines.map((l) => l.warehouseId))];
    const [materials, warehouses] = await Promise.all([
      this.prisma.material.findMany({ where: { id: { in: materialIds } } }),
      this.prisma.warehouse.findMany({
        where: { id: { in: warehouseIds } },
        select: { id: true, name: true },
      }),
    ]);
    const materialById = new Map(materials.map((m) => [m.id.toString(), m]));
    const warehouseNameById = new Map(warehouses.map((w) => [w.id.toString(), w.name]));
    const round4 = (n: number) => Math.round(n * 1e4) / 1e4;
    const rows: ApprovalPreviewRowDto[] = buyLines
      .map((l) => {
        const m = materialById.get(l.materialId.toString());
        return {
          materialId: l.materialId.toString(),
          materialCode: m?.code ?? '(không rõ mã)',
          materialName: m?.name ?? '',
          spec: l.spec ?? m?.spec ?? null,
          unit: m?.unit ?? '',
          warehouseName: warehouseNameById.get(l.warehouseId.toString()) ?? '',
          source: l.source,
          needQty: round4(l.needQty),
          availableQty: round4(l.availableQty),
          buyQty: round4(l.buyQty),
          estimate: true,
          skuCodes: skuCodesOf(l.orderIds),
          otherPendingLenhCodes: otherByMaterial.get(l.materialId.toString()) ?? [],
          note: l.note,
        };
      })
      .sort((a, b) => b.buyQty - a.buyQty);

    const recheckWorkshopNote = pi.cuttingRecheckRequired
      ? `Lệnh vừa đổi xưởng - vật tư tính theo ${waiting.find((it) => it.workshop)?.workshop?.name ?? pi.items.find((it) => it.workshop)?.workshop?.name ?? 'xưởng hiện tại'}`
      : null;
    const value: ApprovalPreviewResponse = {
      piId: pi.id.toString(),
      displayCode,
      computedAt: new Date().toISOString(),
      recheckWorkshopNote,
      nonSteel: { rows, errors, allEnough: rows.length === 0 && errors.length === 0 },
    };
    this.approvalPreviewCache.set(cacheKey, {
      expiresAt: now + ProductionInvoicesService.APPROVAL_PREVIEW_TTL_MS,
      value,
    });
    return value;
  }

  /**
   * Bản định mức mỗi dòng chờ duyệt SẼ ghim khi duyệt (như approveItem): bản của phương án cắt tính trước đang hiệu lực của lệnh
   * (findPreSolvedForInvoice), không có thì bản ACTIVE của SKU. Dòng không ra bản nào thì không có trong kết quả.
   */
  private async resolvePreviewRevisions(
    piId: bigint,
    items: { id: bigint; mfgProductId: bigint }[],
  ): Promise<Map<bigint, bigint>> {
    const out = new Map<bigint, bigint>();
    const preSolved = await this.cuttingProposalsService.findPreSolvedForInvoice(piId);
    if (preSolved) {
      const pinned = await this.prisma.cuttingProposalItem.findMany({
        where: {
          cuttingProposalId: preSolved.id,
          productionInvoiceItemId: { in: items.map((i) => i.id) },
        },
        select: { productionInvoiceItemId: true, bomRevisionId: true },
      });
      for (const p of pinned) out.set(p.productionInvoiceItemId, p.bomRevisionId);
    }
    const rest = items.filter((i) => !out.has(i.id));
    if (rest.length > 0) {
      const active = await this.prisma.bomRevision.findMany({
        where: {
          mfgProductId: { in: [...new Set(rest.map((i) => i.mfgProductId))] },
          status: BomRevisionStatus.ACTIVE,
        },
        select: { id: true, mfgProductId: true },
        orderBy: { id: 'asc' },
      });
      const activeByProduct = new Map<string, bigint>();
      for (const r of active) activeByProduct.set(r.mfgProductId.toString(), r.id);
      for (const i of rest) {
        const revisionId = activeByProduct.get(i.mfgProductId.toString());
        if (revisionId != null) out.set(i.id, revisionId);
      }
    }
    return out;
  }

  /** Vật tư (id) -> mã lệnh KHÁC đang chờ Giám đốc duyệt có dùng vật tư đó (cho `otherPendingLenhCodes`; lỗi thì bỏ qua, không chặn). */
  private async otherPendingLenhByMaterial(piId: bigint): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    try {
      const others = await this.prisma.productionInvoiceItem.findMany({
        where: {
          prodApprovalStatus: ProdApprovalStatus.WAITING_BOSS,
          productionInvoiceId: { not: null },
          NOT: { productionInvoiceId: piId },
        },
        select: {
          id: true,
          productionInvoiceId: true,
          mfgProductId: true,
          quantity: true,
          wireMaterialId: true,
          cushionMaterialId: true,
          warehouseCode: true,
        },
        orderBy: { id: 'asc' },
      });
      if (others.length === 0) return out;
      const byPi = new Map<string, typeof others>();
      for (const it of others) {
        const key = it.productionInvoiceId!.toString();
        byPi.set(key, [...(byPi.get(key) ?? []), it]);
      }
      const codes = await loadLenhDisplayCodes(
        this.prisma,
        [...byPi.keys()].map((k) => BigInt(k)),
      );
      // Bản định mức mỗi dòng: phương án tính trước mới nhất của từng lệnh (đọc 1 lượt cho mọi lệnh), không có thì bản ACTIVE.
      const piIds = [...byPi.keys()].map((k) => BigInt(k));
      const proposals = await this.prisma.cuttingProposal.findMany({
        where: {
          productionInvoiceId: { in: piIds },
          items: { some: {} },
          status: { in: [CuttingProposalStatus.DRAFT, CuttingProposalStatus.APPROVED] },
        },
        orderBy: { requestedAt: 'desc' },
        select: {
          productionInvoiceId: true,
          items: { select: { productionInvoiceItemId: true, bomRevisionId: true } },
        },
      });
      const pinned = new Map<bigint, bigint>();
      const seenPi = new Set<string>();
      for (const p of proposals) {
        const key = p.productionInvoiceId?.toString();
        if (!key || seenPi.has(key)) continue; // chỉ phương án mới nhất của mỗi lệnh
        seenPi.add(key);
        for (const it of p.items) pinned.set(it.productionInvoiceItemId, it.bomRevisionId);
      }
      const needActive = others.filter((it) => !pinned.has(it.id));
      const activeByProduct = new Map<string, bigint>();
      if (needActive.length > 0) {
        const active = await this.prisma.bomRevision.findMany({
          where: {
            mfgProductId: { in: [...new Set(needActive.map((i) => i.mfgProductId))] },
            status: BomRevisionStatus.ACTIVE,
          },
          select: { id: true, mfgProductId: true },
          orderBy: { id: 'asc' },
        });
        for (const r of active) activeByProduct.set(r.mfgProductId.toString(), r.id);
      }
      const groups = new Map<string, DemandOrder[]>();
      for (const [key, items] of byPi) {
        const orders: DemandOrder[] = [];
        for (const it of items) {
          const revisionId = pinned.get(it.id) ?? activeByProduct.get(it.mfgProductId.toString());
          if (revisionId == null) continue;
          orders.push({
            id: -it.id,
            bomRevisionId: revisionId,
            quantity: it.quantity,
            wireMaterialId: it.wireMaterialId ?? null,
            cushionMaterialId: it.cushionMaterialId ?? null,
            warehouseCode: it.warehouseCode ?? null,
          });
        }
        groups.set(key, orders);
      }
      const usedByPi = await loadMaterialIdsUsedByOrders(this.prisma, groups);
      for (const [key, used] of usedByPi) {
        const code = codes.get(key);
        if (!code) continue;
        for (const materialId of used) {
          out.set(materialId, [...(out.get(materialId) ?? []), code]);
        }
      }
    } catch (error) {
      this.logger.error(
        `Xem trước vật tư ngoài sắt: không dò được lệnh khác đang chờ duyệt: ${(error as Error).message}`,
      );
    }
    return out;
  }

  /** Phần A: danh sách lệnh đang bật cờ "cần kiểm lại phương án cắt", mới bật nhất trước. */
  async listCuttingRecheckPending(): Promise<CuttingRecheckPendingResponseDto[]> {
    const rows = await this.prisma.productionInvoice.findMany({
      // 26/12/2026: lệnh đã huỷ / mọi SKU đã Kết thúc thì không còn gì để kiểm (cờ còn bật nhưng không ai phải bấm).
      where: {
        cuttingRecheckRequired: true,
        status: { not: ProductionInvoiceStatus.CANCELLED },
        items: {
          some: {
            cancelledAt: null,
            OR: [
              { productionOrder: { is: null } },
              { productionOrder: { is: { floorStage: { not: 'FINISHED' } } } },
            ],
          },
        },
      },
      orderBy: { cuttingRecheckRequiredAt: 'desc' },
      include: { items: { include: { workshop: true } } },
    });
    const sourceOf = await this.loadCutSources();
    return rows.map(
      (pi) =>
        new CuttingRecheckPendingResponseDto({
          productionInvoiceId: pi.id.toString(),
          piCode: pi.code,
          displayCode: lenhDisplayCode(pi, pi.items),
          workshopName: pi.items.find((it) => it.workshop)?.workshop?.name ?? null,
          cutSource: sourceOf(workshopIdOfItems(pi.items)),
          requiredAt: (pi.cuttingRecheckRequiredAt ?? pi.updatedAt).toISOString(),
        }),
    );
  }

  /**
   * Phần A: KHSX bấm "Đã kiểm" -> tắt cờ, ghi ai/lúc nào. Không tính lại / duyệt phương án mới.
   * 23/12/2026: trước khi tắt cờ, nếu phương án nháp (DRAFT) dùng cây lẻ / đoạn tồn mà kho Phôi xưởng
   * MỚI không còn đủ thì 409 ngay (kèm cách xử lý) thay vì để Giám đốc duyệt mới gặp.
   */
  async confirmCuttingRecheck(
    piId: string,
    actorUserId: string,
  ): Promise<ProductionInvoiceResponseDto> {
    const pi = await this.findOneOrThrow(piId);
    const displayCode = lenhDisplayCode(pi, pi.items);
    if (pi.cuttingRecheckRequired === true) {
      await this.assertDraftStockFitsNewWorkshop(pi, displayCode);
    }
    const { count } = await this.prisma.productionInvoice.updateMany({
      where: { id: pi.id, cuttingRecheckRequired: true },
      data: {
        cuttingRecheckRequired: false,
        cuttingRecheckedAt: new Date(),
        cuttingRecheckedById: actorUserId,
      },
    });
    if (count === 0) {
      throw new ConflictException(
        `Lệnh ${displayCode} không có phương án cắt cần kiểm lại (có thể người khác vừa bấm Đã kiểm)`,
      );
    }
    await auditEvent(this.prisma, this.cls, this.logger, {
      action: AuditAction.UPDATE,
      tableName: 'ProductionInvoice',
      recordId: pi.id,
      oldValue: { cuttingRecheckRequired: true },
      newValue: { cuttingRecheckRequired: false, cuttingRecheckedById: actorUserId },
    });
    try {
      await this.notifications.resolve({
        entityType: 'PRODUCTION_INVOICE',
        entityId: pi.id.toString(),
        types: ['PI_CUTTING_RECHECK_REQUIRED'],
      });
    } catch (error) {
      this.logger.error(
        `Failed to resolve PI_CUTTING_RECHECK_REQUIRED (PI ${pi.id}): ${(error as Error).message}`,
      );
    }
    this.publishRealtime('PRODUCTION_INVOICE', pi.id, 'UPDATED', actorUserId);
    return this.findOne(piId);
  }

  /** "Đã kiểm" sau đổi xưởng: phương án nháp tính theo tồn xưởng cũ còn đủ ở kho Phôi xưởng mới không (không đủ -> 409). */
  private async assertDraftStockFitsNewWorkshop(
    pi: PIWithRefs,
    displayCode: string,
  ): Promise<void> {
    const preSolved = await this.cuttingProposalsService.findPreSolvedForInvoice(pi.id);
    if (preSolved?.status !== CuttingProposalStatus.DRAFT) return;
    const reason = await this.cuttingProposalsService.preSolvedStockShortReasonFor(
      preSolved.id,
      pi.id,
    );
    if (!reason) return;
    const proposal = await this.prisma.cuttingProposal.findUnique({
      where: { id: preSolved.id },
      select: { solverOptions: true },
    });
    const oldWorkshopId = this.proposalWorkshopIdOf(proposal?.solverOptions);
    const oldWorkshop =
      oldWorkshopId != null
        ? await this.prisma.workshop.findUnique({ where: { id: oldWorkshopId } })
        : null;
    const oldName = oldWorkshop?.name ?? 'xưởng cũ';
    const newName = pi.items.find((it) => it.workshop)?.workshop?.name ?? 'xưởng mới';
    // Chỉ khuyên "Trả lệnh về" khi có SKU chờ QLSX và không SKU nào đã gửi Sếp / đã duyệt (trả lệnh về chặn ca đó).
    const waiting =
      pi.items.some((it) => it.prodApprovalStatus === ProdApprovalStatus.WAITING_QLSX) &&
      !pi.items.some(
        (it) =>
          it.prodApprovalStatus === ProdApprovalStatus.WAITING_BOSS ||
          it.prodApprovalStatus === ProdApprovalStatus.APPROVED,
      );
    const currentWorkshopId = workshopIdOfItems(pi.items);
    const importMode = await this.isCutImportMode(currentWorkshopId);
    // Lệnh đã đổi về đúng xưởng đã tính phương án mà vẫn thiếu: tồn xưởng đó đổi, không phải do đổi xưởng.
    if (oldWorkshopId != null && currentWorkshopId === oldWorkshopId) {
      const retry = waiting ? 'bấm "Trả lệnh về" ở Lệnh sản xuất' : 'nhờ Giám đốc bấm Từ chối lệnh';
      throw new ConflictException(
        `Chưa lưu được "Đã kiểm": tồn kho ${oldName} đã thay đổi từ lúc tính phương án cắt của lệnh ${displayCode} - ${reason}. Cách xử lý: ${retry} ${
          importMode
            ? `rồi ${recutHint(CutPlanSource.IMPORT)}`
            : 'để QLSX tính lại phương án với tồn mới'
        }.`,
      );
    }
    const back = waiting ? 'bấm "Trả lệnh về" ở Lệnh sản xuất' : 'nhờ Giám đốc bấm Từ chối lệnh';
    const redo = importMode
      ? `rồi ${recutHint(CutPlanSource.IMPORT)} cho ${newName}`
      : `để QLSX tính lại ${waiting ? '' : 'phương án '}theo ${newName}`;
    const how = `đổi lệnh về lại ${oldName}, hoặc ${back} ${redo}.`;
    throw new ConflictException(
      `Chưa lưu được "Đã kiểm": phương án cắt của lệnh ${displayCode} tính theo tồn ${oldName}, sang ${newName} không đủ - ${reason}. Cách xử lý: ${how}`,
    );
  }

  /** Đã xuất sắt cho PI hoặc xuất vật tư cho xưởng (theo production order của các dòng) -> 409. `client` = prisma hoặc tx. */
  private async assertNoMaterialIssued(
    client: Pick<
      PrismaServiceType,
      'steelIssue' | 'materialYieldIssue' | 'stockReservation' | 'purchaseProposalItem'
    >,
    piId: bigint,
    itemIds: bigint[],
    displayCode: string,
  ): Promise<void> {
    const steel = await client.steelIssue.count({ where: { productionInvoiceId: piId } });
    if (steel > 0) {
      throw new ConflictException(`Lệnh ${displayCode} đã xuất sắt - không đổi xưởng được`);
    }
    const yieldIssues = await client.materialYieldIssue.count({
      where: { productionOrder: { productionInvoiceItemId: { in: itemIds } } },
    });
    if (yieldIssues > 0) {
      throw new ConflictException(
        `Lệnh ${displayCode} đã xuất vật tư cho xưởng - không đổi xưởng được`,
      );
    }
    // Chặn tạm Đợt 7 (lệnh đã giữ chỗ / đang mua ở kho xưởng cũ) ĐÃ GỠ 10/11/2026 - đổi xưởng nay tự đổi nơi nhận dòng mua chưa về
    // và thủ kho xưởng cũ lập phiếu chuyển hàng đang giữ (WorkshopMoveService, người B).
  }

  /** QLSX chọn kho thành phẩm làm điểm cuối rồi gửi Sếp duyệt - mirror sendItemToBoss() mock. */
  async sendItemToBoss(
    piId: string,
    itemId: string,
    warehouseCode: string,
    warehouseName: string,
    workshopId: string | undefined,
    actorUserId: string,
  ): Promise<ProductionInvoiceItemResponseDto> {
    const pi = await this.findOneOrThrow(piId);
    const item = await this.findItemOrThrow(pi.id, itemId);
    this.assertItemStatus(item, ProdApprovalStatus.WAITING_QLSX);
    // QLSX xưởng này không gửi Sếp lệnh của xưởng khác (403); SKU đã có xưởng mà gửi xưởng khác -> 400 (đổi xưởng là việc của KHSX).
    await this.assertCanManageItems(actorUserId, [item], 'lệnh này');
    // Phần A – Đợt 2: bắt buộc chọn xưởng cơ khí; 1 PI = 1 xưởng.
    const workshop = await this.resolveWorkshopForSend(
      pi,
      [item.id],
      this.resolveWorkshopParamForBoss(pi.items, workshopId),
    );
    // Tính cắt nháp câu 4 (Quản lý 07/12/2026): tồn đổi từ lúc tính nháp (cây lẻ / đoạn tồn bị lệnh khác lấy) thì chặn ngay lúc
    // QLSX gửi Sếp - kiểm theo đúng xưởng QLSX vừa chọn (kho Phôi của xưởng đó).
    await this.assertPreSolvedStockForSend(pi.id, workshop.id);

    const data = {
      prodApprovalStatus: ProdApprovalStatus.WAITING_BOSS,
      warehouseCode,
      warehouseName,
      workshopId: workshop.id,
      qlsxAt: new Date(),
      qlsxById: actorUserId,
    };
    const { count } = await this.prisma.productionInvoiceItem.updateMany({
      // workshopId = giá trị lúc đọc: KHSX vừa đổi xưởng chồng lên thì không ghi đè xưởng mới bằng xưởng cũ (null so null).
      where: {
        id: item.id,
        prodApprovalStatus: ProdApprovalStatus.WAITING_QLSX,
        workshopId: item.workshopId,
      },
      data,
    });
    if (count === 0) {
      throw new ConflictException(this.sendToBossConflictMessage(pi));
    }
    await this.auditItemApprovalTransition(item, { ...item, ...data });
    // 13/11/2026: SKU đang giữ xưởng mà gửi Sếp ở xưởng khác (kể cả lệnh chưa duyệt) -> bật cờ kiểm lại phương án cắt.
    // Từ 16/11/2026 resolveWorkshopParamForBoss() đã chặn 400 trường hợp này nên nhánh dưới không còn chạy tới; giữ để phòng hờ.
    if (item.workshopId !== null && item.workshopId !== workshop.id) {
      await this.flagRecheckAfterSendToBoss(pi, [item], workshop, actorUserId);
    }
    // Phần A – Đợt 3 (V4-5): xưởng được chọn làm số ngày khác xưởng đã dùng để đề xuất mốc -> báo KHSX đặt lại mốc.
    await this.notifyTimelineReplanIfNeeded(pi, [item], workshop, actorUserId);
    // Item vừa rời WAITING_QLSX - nếu KHÔNG còn item nào khác của PI này ở đó, đóng thông báo
    // "chờ QLSX" (mọi SKU trong hàng đợi đã được QLSX xử lý xong).
    const stillWaitingQlsx = pi.items.some(
      (it) => it.id !== item.id && it.prodApprovalStatus === ProdApprovalStatus.WAITING_QLSX,
    );
    if (!stillWaitingQlsx) {
      await this.resolvePiNotifications('PRODUCTION_INVOICE', pi.id, ['PI_SENT_TO_QLSX']);
    }
    const waitingBoss =
      pi.items.filter(
        (it) => it.id !== item.id && it.prodApprovalStatus === ProdApprovalStatus.WAITING_BOSS,
      ).length + 1;
    await this.notifyPi(
      'PI_SENT_TO_BOSS',
      pi.id,
      { piCode: pi.code, count: waitingBoss },
      `PI_SENT_TO_BOSS:${pi.id}`,
      actorUserId,
    );
    // Phần A – Đợt 2: đọc lại từ DB để khối `workshop` là xưởng MỚI (không spread {...item, ...data}).
    return this.toItemResponseDto(await this.findItemOrThrow(pi.id, itemId));
  }

  private sendToBossConflictMessage(pi: PIWithRefs): string {
    return `Lệnh ${lenhDisplayCode(pi, pi.items)} vừa thay đổi (đổi xưởng hoặc đã được xử lý) trong lúc gửi Sếp - tải lại trang rồi thử lại`;
  }

  /**
   * Phần A – Đợt 2: kiểm xưởng cơ khí lúc QLSX gửi Sếp. Thiếu -> 400 (FE bản cũ); không tồn tại/ngừng dùng -> 400;
   * 1 PI = 1 xưởng (xuất sắt/giữ chỗ theo PI): SKU KHÁC của PI (ngoài tập đang gửi) đã WAITING_BOSS/APPROVED ở xưởng khác -> 409.
   */
  private async resolveWorkshopForSend(
    pi: PIWithRefs,
    targetIds: bigint[],
    workshopId: string | undefined,
  ): Promise<Workshop> {
    if (!workshopId || workshopId.trim() === '') {
      throw new BadRequestException(
        'Thiếu xưởng cơ khí - trang đang là phiên bản cũ, hãy tải lại trang (F5) rồi chọn xưởng',
      );
    }
    const workshop = await this.prisma.workshop.findUnique({
      where: { id: parseBigIntId(workshopId) },
    });
    if (!workshop || !workshop.isActive) {
      throw new BadRequestException('Xưởng cơ khí không tồn tại hoặc đã ngừng dùng');
    }
    const targetSet = new Set(targetIds.map((id) => id.toString()));
    const other = pi.items.find(
      (it) =>
        !targetSet.has(it.id.toString()) &&
        (it.prodApprovalStatus === ProdApprovalStatus.WAITING_BOSS ||
          it.prodApprovalStatus === ProdApprovalStatus.APPROVED) &&
        it.workshopId !== null &&
        it.workshopId !== workshop.id,
    );
    if (other) {
      throw new ConflictException(
        `Lệnh ${lenhDisplayCode(pi, pi.items)} đã có SKU gửi Sếp ở ${
          other.workshop?.name ?? 'xưởng khác'
        } - mọi SKU của một lệnh phải cùng 1 xưởng`,
      );
    }
    return workshop;
  }

  // ─── Phần A – Đợt 3 (YC10): mốc đề xuất theo năng lực ──────────────────────────────

  /** Tham số năng lực Admin cấu hình; thiếu/lỗi -> mặc định (1,3 cont/ngày, 4 ngày/cont). */
  private async loadTimelineParams(): Promise<TimelineParams> {
    const cfg = await this.prisma.systemConfig.findUniqueOrThrow({
      where: { id: SYSTEM_CONFIG_ID },
      select: { capacityContPerDay: true, daysPerContPhuocAn: true },
    });
    // Decimal -> number (Number() chạy được cả với Decimal lẫn số thường); thiếu -> mặc định.
    const cap = Number(cfg.capacityContPerDay);
    const days = Number(cfg.daysPerContPhuocAn);
    return {
      capacityContPerDay:
        Number.isFinite(cap) && cap > 0 ? cap : DEFAULT_TIMELINE_PARAMS.capacityContPerDay,
      daysPerContPhuocAn:
        Number.isFinite(days) && days > 0 ? days : DEFAULT_TIMELINE_PARAMS.daysPerContPhuocAn,
    };
  }

  /** "Xưởng dự kiến" khi dòng chưa có xưởng (V4-5): Phú An (code PHU_AN); không có trong bảng -> coi là cont/ngày. */
  private async loadDefaultWorkshop(): Promise<{ name: string; mode: TimelineCapacityMode }> {
    const w = await this.prisma.workshop.findUnique({ where: { code: 'PHU_AN' } });
    return {
      name: w?.name ?? 'Xưởng Phú An',
      mode: w?.capacityMode === 'DAYS_PER_CONT' ? 'DAYS_PER_CONT' : 'CONT_PER_DAY',
    };
  }

  /**
   * Q2: lúc KHSX gửi QLSX, mốc nào còn TRỐNG thì BE tự lưu ngày đề xuất (công thức `suggestTimeline`, xưởng của dòng, chưa có thì Phú An).
   * Không ghi đè mốc đã có, không đụng deliveryDeadline. Chạy trong 1 transaction; PI gộp kiểm lại luật gộp (vi phạm -> 400, không lưu gì).
   * Audit từng dòng có ghi (newValue.source = AUTO_FILL_ON_SEND_QLSX), KHÔNG gửi thông báo. Trả số dòng đã ghi.
   */
  private async autofillSuggestedDeadlines(
    pi: PIWithRefs,
    items: PIItemWithRefs[],
  ): Promise<number> {
    const params = await this.loadTimelineParams();
    const defaultMode = (await this.loadDefaultWorkshop()).mode;

    type Plan = {
      item: PIItemWithRefs;
      itemData: { materialDeadline?: Date; finishedMaterialDeadline?: Date };
      stages: { stageType: ProdItemStageType; deadline: Date }[];
    };
    const toDate = (day: string) => new Date(`${day}T00:00:00.000Z`);
    const plans: Plan[] = [];
    for (const item of items) {
      const stageDay = (t: ProdItemStageType) => {
        const st = item.stages.find((x) => x.stageType === t);
        return st ? vnDayKey(st.deadline) : null;
      };
      const suggestion = suggestTimeline(
        {
          quantity: item.quantity,
          loadCont: item.mfgProduct.loadCont,
          capacityMode: item.workshop?.capacityMode ?? defaultMode,
          saved: {
            PHOI_START: stageDay('PHOI_START'),
            FRAME_PHOI: stageDay('FRAME_PHOI'),
            FRAME: stageDay('FRAME'),
            PACKAGING_START: stageDay('PACKAGING_START'),
            PACKAGING: stageDay('PACKAGING'),
          },
          delivery: item.deliveryDeadline
            ? vnDayKey(item.deliveryDeadline)
            : pi.deadline
              ? vnDayKey(pi.deadline)
              : null,
        },
        params,
      );
      if (!suggestion) continue;
      const plan: Plan = { item, itemData: {}, stages: [] };
      if (!item.materialDeadline) {
        plan.itemData.materialDeadline = toDate(suggestion.dates.materialDeadline);
      }
      if (!item.finishedMaterialDeadline) {
        plan.itemData.finishedMaterialDeadline = toDate(suggestion.dates.finishedMaterialDeadline);
      }
      // 2 mốc lắp ráp hàng gỗ (ASSEMBLY_*) chưa có công thức gợi ý - nhập tay.
      const stageTypes: (ProdItemStageType & keyof TimelineDates)[] = [
        'PHOI_START',
        'FRAME_PHOI',
        'FRAME_HAN',
        'FRAME_SON',
        'FRAME',
        'WEAVING',
        'TRANSFER_CHECK',
        'PACKAGING_START',
        'PACKAGING',
      ];
      for (const t of stageTypes) {
        if (item.stages.some((x) => x.stageType === t)) continue;
        plan.stages.push({ stageType: t, deadline: toDate(suggestion.dates[t]) });
      }
      if (Object.keys(plan.itemData).length > 0 || plan.stages.length > 0) plans.push(plan);
    }
    if (plans.length === 0) return 0;

    try {
      await this.prisma.$transaction(async (tx) => {
        for (const plan of plans) {
          if (Object.keys(plan.itemData).length > 0) {
            await tx.productionInvoiceItem.update({
              where: { id: plan.item.id },
              data: plan.itemData,
            });
          }
          for (const st of plan.stages) {
            // update: {} - lỡ có người vừa đặt mốc này giữa chừng thì KHÔNG ghi đè.
            await tx.productionInvoiceItemStage.upsert({
              where: {
                productionInvoiceItemId_stageType: {
                  productionInvoiceItemId: plan.item.id,
                  stageType: st.stageType,
                },
              },
              create: {
                productionInvoiceItemId: plan.item.id,
                stageType: st.stageType,
                deadline: st.deadline,
              },
              update: {},
            });
          }
        }
        if (pi.isMerged) await this.deadlineWriter.assertMergedPiDeadlineRule(tx, pi.id);
      });
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw new BadRequestException(
          `${error.message} - mở "Sửa thời hạn" đặt mốc Mua VT khung & đan của các SKU rồi gửi lại`,
        );
      }
      throw error;
    }

    for (const plan of plans) {
      const oldValue: Record<string, string | null> = {};
      const newValue: Record<string, string | null> = { source: 'AUTO_FILL_ON_SEND_QLSX' };
      for (const [k, v] of Object.entries(plan.itemData)) {
        oldValue[k] = null;
        newValue[k] = v.toISOString();
      }
      for (const st of plan.stages) {
        oldValue[`stage.${st.stageType}`] = null;
        newValue[`stage.${st.stageType}`] = st.deadline.toISOString();
      }
      await auditEvent(this.prisma, this.cls, this.logger, {
        action: AuditAction.UPDATE,
        tableName: 'ProductionInvoiceItem',
        recordId: plan.item.id,
        oldValue,
        newValue,
      });
    }
    return plans.length;
  }

  /**
   * V4-5: chọn / đổi xưởng (KHSX đổi; QLSX chỉ chọn lúc gửi Sếp khi SKU chưa có xưởng) mà số ngày X (Phôi = Hàn = Sơn) khác X của xưởng đã dùng để đề xuất mốc (xưởng cũ của dòng, chưa có
   * thì Phú An) -> gom các dòng lệch của PI thành 1 thông báo cho KHSX. Best-effort, KHÔNG chặn thao tác (lỗi chỉ log).
   */
  private async notifyTimelineReplanIfNeeded(
    pi: PIWithRefs,
    items: PIItemWithRefs[],
    newWorkshop: Workshop,
    actorUserId: string,
  ): Promise<void> {
    try {
      const params = await this.loadTimelineParams();
      const fallback = items.some((it) => !it.workshop) ? await this.loadDefaultWorkshop() : null;
      const newMode: TimelineCapacityMode =
        newWorkshop.capacityMode === 'DAYS_PER_CONT' ? 'DAYS_PER_CONT' : 'CONT_PER_DAY';
      const lines: string[] = [];
      for (const it of items) {
        const oldMode = it.workshop?.capacityMode ?? fallback?.mode ?? 'CONT_PER_DAY';
        const oldName = it.workshop?.name ?? fallback?.name ?? 'Xưởng Phú An';
        const oldDays = frameDaysOf(it.quantity, it.mfgProduct.loadCont, oldMode, params);
        const newDays = frameDaysOf(it.quantity, it.mfgProduct.loadCont, newMode, params);
        if (oldDays === newDays) continue;
        lines.push(
          `${it.mfgProduct.factoryCode}: Phôi/Hàn/Sơn cần ${newDays} ngày mỗi công đoạn ở ${newWorkshop.name} (mốc đang đặt theo ${oldName}: ${oldDays} ngày)`,
        );
      }
      if (lines.length === 0) return;
      await this.notifications.emit('PI_TIMELINE_NEEDS_REPLAN', {
        entityId: pi.id.toString(),
        actorId: actorUserId,
        params: {
          piCode: pi.code,
          displayCode: lenhDisplayCode(pi, pi.items),
          workshopName: newWorkshop.name,
          lines,
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to create PI_TIMELINE_NEEDS_REPLAN notification (PI ${pi.id}): ${(error as Error).message}`,
      );
    }
  }

  // ─── Gửi CẢ PHIẾU (mọi SKU đủ điều kiện) - 2026-08-18 ───────────────────────────
  // Trước đây chỉ có route theo từng itemId. Khi 1 PI = 1 SKU (mỗi đơn Sales 1 phiếu) thì "gửi
  // từng item" chính là "gửi cả phiếu", không ai thấy phiền. Từ khi có PI gộp (Nhịp 2) và cả PI
  // thường của đơn Sales nhiều dòng, KHSX/QLSX phải mở hộp thoại chọn lại từng SKU - trong khi Sếp
  // ĐÃ có approveBatch/rejectBatch từ trước. Hai hàm dưới bù đúng chỗ lệch đó.
  //
  // KHÁC approveBatch/rejectBatch ở một điểm CÓ CHỦ ĐÍCH: KHÔNG gọi assertMergedPi(). Ràng buộc
  // "chỉ đợt gộp" của Sếp đến từ nghiệp vụ cắt (cả nhóm cắt chung cây sắt nên không duyệt lẻ
  // được); còn "gửi đi xử lý" không có ràng buộc nào như vậy - PI thường nhiều SKU cũng cần gửi
  // 1 lần. Cả hai đều BỎ QUA item không đủ điều kiện thay vì ném lỗi (khác assert* của route lẻ):
  // gửi cả phiếu là thao tác gom, chặn cả mẻ chỉ vì 1 SKU đã gửi rồi là sai kỳ vọng người dùng.

  /**
   * QLSX gửi MỌI SKU đang chờ mình của 1 phiếu sang Sếp duyệt, DÙNG CHUNG 1 kho thành phẩm.
   * Chọn "chung 1 kho" (không cho chọn riêng từng SKU) vì đã gộp/cùng phiếu thì gần như luôn cùng
   * đích đến; ca hiếm cần kho khác nhau vẫn dùng được route lẻ :itemId/send-to-boss như cũ.
   */
  /** Cổng tồn của phương án tính trước (nếu có, còn DRAFT) khi QLSX gửi Sếp - xem CuttingProposalsService.assertPreSolvedStockStillAvailable. */
  private async assertPreSolvedStockForSend(piId: bigint, workshopId: bigint): Promise<void> {
    const preSolved = await this.cuttingProposalsService.findPreSolvedForInvoice(piId);
    if (preSolved?.status !== CuttingProposalStatus.DRAFT) return;
    await this.cuttingProposalsService.assertPreSolvedStockStillAvailable(
      preSolved.id,
      piId,
      workshopId,
    );
  }

  async sendBatchToBoss(
    piId: string,
    warehouseCode: string,
    warehouseName: string,
    workshopId: string | undefined,
    actorUserId: string,
    itemIds?: string[],
  ): Promise<ProductionInvoiceResponseDto> {
    const pi = await this.findOneOrThrow(piId);
    const selected = itemIds ? new Set(itemIds) : null;
    const targets = pi.items.filter(
      (it) =>
        it.prodApprovalStatus === ProdApprovalStatus.WAITING_QLSX &&
        (selected === null || selected.has(it.id.toString())),
    );
    if (targets.length === 0) {
      throw new ConflictException(`${pi.code} không còn SKU nào đang chờ QLSX xử lý`);
    }
    await this.assertCanManageItems(actorUserId, targets, 'lệnh này');
    // Phần A – Đợt 2: xưởng cơ khí chung cho cả lần gửi; 1 PI = 1 xưởng.
    const workshop = await this.resolveWorkshopForSend(
      pi,
      targets.map((it) => it.id),
      this.resolveWorkshopParamForBoss(pi.items, workshopId),
    );
    // Tính cắt nháp câu 4 (Quản lý 07/12/2026): tồn đổi từ lúc tính nháp (cây lẻ / đoạn tồn bị lệnh khác lấy) thì chặn ngay lúc
    // QLSX gửi Sếp - kiểm theo đúng xưởng QLSX vừa chọn (kho Phôi của xưởng đó).
    await this.assertPreSolvedStockForSend(pi.id, workshop.id);

    const qlsxAt = new Date();
    // Cả lượt hoặc không gì cả: SKU nào đã đổi xưởng / đổi trạng thái từ lúc đọc thì huỷ hết (409), không ghi đè.
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.productionInvoiceItem.updateMany({
        where: {
          prodApprovalStatus: ProdApprovalStatus.WAITING_QLSX,
          OR: targets.map((t) => ({ id: t.id, workshopId: t.workshopId })),
        },
        data: {
          prodApprovalStatus: ProdApprovalStatus.WAITING_BOSS,
          warehouseCode,
          warehouseName,
          workshopId: workshop.id,
          qlsxAt,
          qlsxById: actorUserId,
        },
      });
      if (count !== targets.length) {
        throw new ConflictException(this.sendToBossConflictMessage(pi));
      }
    });
    for (const item of targets) {
      await this.auditItemApprovalTransition(item, {
        ...item,
        prodApprovalStatus: ProdApprovalStatus.WAITING_BOSS,
        warehouseCode,
        warehouseName,
        workshopId: workshop.id,
        qlsxAt,
        qlsxById: actorUserId,
      });
    }
    // 13/11/2026: SKU đang giữ xưởng mà gửi Sếp ở xưởng khác -> bật cờ kiểm lại phương án cắt. Từ 16/11/2026
    // resolveWorkshopParamForBoss() đã chặn 400 trường hợp này nên nhánh dưới không còn chạy tới; giữ để phòng hờ.
    if (targets.some((it) => it.workshopId !== null && it.workshopId !== workshop.id)) {
      await this.flagRecheckAfterSendToBoss(pi, targets, workshop, actorUserId);
    }
    // Phần A – Đợt 3 (V4-5): báo KHSX nếu xưởng chọn làm số ngày khác xưởng đã dùng để đề xuất mốc.
    await this.notifyTimelineReplanIfNeeded(pi, targets, workshop, actorUserId);
    const targetIds = new Set(targets.map((it) => it.id.toString()));
    const stillWaitingQlsx = pi.items.some(
      (it) =>
        !targetIds.has(it.id.toString()) &&
        it.prodApprovalStatus === ProdApprovalStatus.WAITING_QLSX,
    );
    if (!stillWaitingQlsx) {
      await this.resolvePiNotifications('PRODUCTION_INVOICE', pi.id, ['PI_SENT_TO_QLSX']);
    }
    const waitingBoss =
      pi.items.filter(
        (it) =>
          !targetIds.has(it.id.toString()) &&
          it.prodApprovalStatus === ProdApprovalStatus.WAITING_BOSS,
      ).length + targets.length;
    await this.notifyPi(
      'PI_SENT_TO_BOSS',
      pi.id,
      { piCode: pi.code, count: waitingBoss },
      `PI_SENT_TO_BOSS:${pi.id}`,
      actorUserId,
    );
    return this.findOne(piId);
  }

  /**
   * Luồng mới 08/12/2026 (Quản lý duyệt): bỏ bước QLSX duyệt lệnh - KHSX nhập số LSX, chọn kho thành phẩm rồi gửi THẲNG
   * Sếp. Xưởng đã chốt từ phương án cắt (MC Laser = Phú An, MC Tự động thì KHSX chọn xưởng rồi tính lại) nên ở đây chỉ
   * đọc lại xưởng của dòng lệnh; gửi xưởng khác xưởng đang giữ -> 400 (đổi xưởng thì tính lại phương án).
   * Nhận SKU chưa gửi / bị trả lại / còn kẹt "chờ QLSX" (gửi theo luồng cũ trước ngày đổi). Cả lượt hoặc không gì cả.
   */
  async sendBatchToBossByPlanner(
    piId: string,
    warehouseCode: string,
    warehouseName: string,
    workshopId: string | undefined,
    actorUserId: string,
    itemIds?: string[],
  ): Promise<ProductionInvoiceResponseDto> {
    const pi = await this.findOneOrThrow(piId);
    const selected = itemIds ? new Set(itemIds) : null;
    const sendable: (ProdApprovalStatus | null)[] = [
      null,
      ProdApprovalStatus.REJECTED,
      ProdApprovalStatus.WAITING_QLSX,
    ];
    const targets = pi.items.filter(
      (it) =>
        sendable.includes(it.prodApprovalStatus) &&
        (selected === null || selected.has(it.id.toString())),
    );
    if (targets.length === 0) {
      throw new ConflictException(
        `${pi.code} không còn SKU nào ở trạng thái gửi được (chưa gửi / bị trả lại)`,
      );
    }
    const missingLsx = targets.filter((it) => !it.lsxCode);
    if (missingLsx.length > 0) {
      throw new BadRequestException(
        `Chưa nhập số LSX cho SKU ${missingLsx
          .map((it) => it.mfgProduct.factoryCode)
          .join(', ')} - nhập ở ô 'Số LSX' rồi gửi lại`,
      );
    }
    const held = targets.find((it) => it.workshopId !== null)?.workshopId ?? null;
    const sentId = workshopId?.trim() ? parseBigIntId(workshopId) : null;
    if (held !== null && sentId !== null && sentId !== held) {
      const how = (await this.isCutImportMode(sentId))
        ? `bấm "Trả lệnh về" rồi ${recutHint(CutPlanSource.IMPORT)}`
        : 'nhờ QLSX tính lại phương án';
      throw new BadRequestException(
        `Không đổi xưởng lúc gửi Sếp - lệnh đã có xưởng theo phương án cắt; cần xưởng khác thì bấm Đổi xưởng ở lệnh rồi Đã kiểm, hoặc ${how}`,
      );
    }
    const workshopParam = (held ?? sentId)?.toString();
    if (!workshopParam) {
      const plan = await this.latestInvoicePlan(pi.id);
      throw new BadRequestException(
        plan?.source === CutPlanSource.IMPORT
          ? `Lệnh chưa có xưởng - bấm "Trả lệnh về" rồi ${recutHint(CutPlanSource.IMPORT)} (chọn xưởng lúc nhập), sau đó mới gửi Sếp`
          : 'Lệnh chưa có xưởng - chọn xưởng cho phương án cắt (Tính lại theo xưởng) rồi mới gửi Sếp',
      );
    }
    await this.assertSendWorkshopMatchesProposal(pi, workshopParam);
    const workshop = await this.resolveWorkshopForSend(
      pi,
      targets.map((it) => it.id),
      workshopParam,
    );
    // Tính cắt nháp câu 4: tồn đổi từ lúc tính (cây lẻ / đoạn tồn bị lệnh khác lấy) thì chặn ngay lúc gửi Sếp.
    await this.assertPreSolvedStockForSend(pi.id, workshop.id);
    // Phần A – Đợt 3 (Q2): mốc còn trống tự lưu ngày đề xuất (trước đây chạy lúc KHSX gửi QLSX).
    await this.autofillSuggestedDeadlines(pi, targets);

    const now = new Date();
    const data = {
      prodApprovalStatus: ProdApprovalStatus.WAITING_BOSS,
      requestedAt: now,
      requestedById: actorUserId,
      rejectReason: null,
      warehouseCode,
      warehouseName,
      workshopId: workshop.id,
      qlsxAt: now,
      qlsxById: actorUserId,
    };
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.productionInvoiceItem.updateMany({
        where: {
          productionInvoiceId: pi.id,
          OR: targets.map((t) => ({
            id: t.id,
            workshopId: t.workshopId,
            prodApprovalStatus: t.prodApprovalStatus,
          })),
        },
        data,
      });
      if (count !== targets.length) {
        throw new ConflictException(this.sendToBossConflictMessage(pi));
      }
    });
    for (const item of targets) {
      await this.auditItemApprovalTransition(item, { ...item, ...data });
    }
    await this.notifyTimelineReplanIfNeeded(pi, targets, workshop, actorUserId);
    const targetIds = new Set(targets.map((it) => it.id.toString()));
    const stillWaitingQlsx = pi.items.some(
      (it) =>
        !targetIds.has(it.id.toString()) &&
        it.prodApprovalStatus === ProdApprovalStatus.WAITING_QLSX,
    );
    if (!stillWaitingQlsx) {
      await this.resolvePiNotifications('PRODUCTION_INVOICE', pi.id, ['PI_SENT_TO_QLSX']);
    }
    const waitingBoss =
      pi.items.filter(
        (it) =>
          !targetIds.has(it.id.toString()) &&
          it.prodApprovalStatus === ProdApprovalStatus.WAITING_BOSS,
      ).length + targets.length;
    await this.notifyPi(
      'PI_SENT_TO_BOSS',
      pi.id,
      { piCode: pi.code, count: waitingBoss, sentByPlanner: true },
      `PI_SENT_TO_BOSS:${pi.id}`,
      actorUserId,
    );
    return this.findOne(piId);
  }

  /**
   * Luồng mới 08/12/2026: KHSX trả lệnh CHƯA tới Sếp về "Tối ưu cắt sắt" - thay QLSX từ chối ở luồng cũ (bỏ bước QLSX thì lệnh
   * KHSX tạo mà phương án tính trước không còn đúng, VD tồn đổi làm gửi Sếp bị chặn, không còn ai gỡ được). Mọi SKU của lệnh phải
   * chưa tới Sếp (chưa gửi / bị trả lại / kẹt Chờ QLSX từ luồng cũ); SKU rời lệnh về "chưa gom" kèm lý do, phương án cắt gỡ khỏi
   * lệnh (SUPERSEDED), lệnh bị xoá - cùng cách rejectBatchByQlsx(). Lệnh đang chờ Sếp thì để Sếp từ chối.
   */
  async returnUnsentByPlanner(
    piId: string,
    reason: string,
    actorUserId: string,
  ): Promise<{ movedItemIds: string[] }> {
    const pi = await this.findOneOrThrow(piId);
    if (pi.items.length === 0) {
      throw new ConflictException(`${pi.code} không còn SKU nào`);
    }
    const returnable: (ProdApprovalStatus | null)[] = [
      null,
      ProdApprovalStatus.REJECTED,
      ProdApprovalStatus.WAITING_QLSX,
    ];
    const blocked = pi.items.filter((it) => !returnable.includes(it.prodApprovalStatus));
    if (blocked.length > 0) {
      throw new ConflictException(
        `Lệnh ${lenhDisplayCode(pi, pi.items)} có SKU đã gửi Sếp hoặc đã duyệt (${blocked
          .map((it) => it.mfgProduct.factoryCode)
          .join(', ')}) - không trả về được; lệnh đang chờ Sếp thì để Sếp từ chối`,
      );
    }
    const decidedAt = new Date();
    const data = {
      productionInvoiceId: null,
      prodApprovalStatus: ProdApprovalStatus.REJECTED,
      rejectReason: reason,
      decidedAt,
      decidedById: actorUserId,
    };
    let returnedCuts: ReturnedImport[] = [];
    await this.prisma.$transaction(async (tx) => {
      // Lọc kèm trạng thái lúc đọc + so count (cùng idiom rejectBatchByQlsx): 1 yêu cầu khác vừa gửi Sếp 1 SKU thì không kéo nhầm ra.
      const { count } = await tx.productionInvoiceItem.updateMany({
        where: {
          productionInvoiceId: pi.id,
          OR: pi.items.map((it) => ({ id: it.id, prodApprovalStatus: it.prodApprovalStatus })),
        },
        data,
      });
      const remaining = await tx.productionInvoiceItem.count({
        where: { productionInvoiceId: pi.id },
      });
      if (count !== pi.items.length || remaining > 0) {
        throw new ConflictException(
          `${pi.code} vừa bị 1 yêu cầu khác thay đổi trong lúc KHSX trả lệnh về - tải lại rồi thử lại`,
        );
      }
      returnedCuts = await this.cuttingProposalsService.releaseForInvoice(tx, pi.id, {
        reason: `KHSX trả lệnh: ${reason}`,
        actorUserId,
      });
      await tx.productionInvoice.delete({ where: { id: pi.id } });
    });
    await this.cuttingProposalsService.notifyImportsReturned(returnedCuts);
    for (const item of pi.items) {
      await this.auditItemApprovalTransition(item, { ...item, ...data });
    }
    if (pi.items.some((it) => it.prodApprovalStatus === ProdApprovalStatus.WAITING_QLSX)) {
      await this.resolvePiNotifications('PRODUCTION_INVOICE', pi.id, ['PI_SENT_TO_QLSX']);
    }
    this.publishRealtime('PRODUCTION_INVOICE', pi.id, 'REJECTED', actorUserId);
    return { movedItemIds: pi.items.map((it) => it.id.toString()) };
  }

  /**
   * Sếp duyệt cuối - SKU bắt đầu sản xuất; PI tự chuyển PRODUCING khi mọi item đã duyệt. Mirror
   * approveItemByBoss() mock. Ném ConflictException NGAY (không ghi gì) nếu sản phẩm chưa có
   * BomRevision ACTIVE - xem ProductionOrdersService.assertActiveBomRevisionExists().
   */
  async approveItem(
    piId: string,
    itemId: string,
    actorUserId: string,
  ): Promise<ProductionInvoiceItemResponseDto> {
    const pi = await this.findOneOrThrow(piId);
    // L2 (2026-08-26): PI gộp PHẢI duyệt cả cụm (approveBatch), KHÔNG duyệt lẻ từng SKU. Đối
    // xứng với assertMergedPi() ở chiều ngược lại - trước đây chỉ chặn 1 chiều nên đường này bỏ
    // ngỏ: duyệt lẻ 1 SKU của PI gộp sinh phương án cắt neo PO cho SKU đó, rồi approveBatch (hoặc
    // route thô POST /production-invoices/:id/cutting-proposals) vẫn tạo tiếp phương án neo PI phủ
    // TOÀN BỘ cụm - cùng nhu cầu được lập kế hoạch 2 lần, giữ chỗ tồn 2 lần, đẩy đề xuất mua trùng.
    // Bất biến cần giữ: mỗi SKU chỉ được phủ bởi ĐÚNG 1 phương án cắt đang hiệu lực.
    if (pi.isMerged) {
      throw new ConflictException(
        `${pi.code} là đợt gộp - phải duyệt CẢ CỤM một lần (cả nhóm nằm chung một cây sắt, không tách lẻ được), xem approveBatch`,
      );
    }
    const item = await this.findItemOrThrow(pi.id, itemId);
    this.assertItemStatus(item, ProdApprovalStatus.WAITING_BOSS);
    // 13/11/2026: lệnh vừa đổi xưởng - chờ KHSX "Đã kiểm" phương án cắt rồi mới duyệt (kiểm trước
    // mọi tác dụng phụ).
    this.assertNoCuttingRecheckPending(pi);

    // Luồng "Solve trước → tạo PI" (2026-09-30): PI này đã có phương án cắt tính sẵn -> Sếp duyệt
    // ĐÚNG số đó, không chạy solver lại. Kiểm phương án còn đúng (chưa lỗi thời) + vật tư đã có Kho
    // TRƯỚC khi ghi APPROVED/tạo PO; thay cho kiểm BOM active vì cổng đó đã bao gồm việc revision
    // ACTIVE phải trùng revision đã tính.
    const preSolved = await this.cuttingProposalsService.findPreSolvedForInvoice(pi.id);
    let pinnedRevisions: Map<bigint, bigint> | undefined;
    if (preSolved) {
      if (preSolved.status !== CuttingProposalStatus.DRAFT) {
        throw new ConflictException(
          `Phương án cắt ${preSolved.id} của ${pi.code} đã ở trạng thái ${preSolved.status} - không duyệt lại được`,
        );
      }
      pinnedRevisions = (
        await this.cuttingProposalsService.assertReadyForApproval(preSolved.id, pi.id)
      ).revisionByItemId;
    } else {
      // Duyệt SKU luôn kéo theo tạo ProductionOrder (xem dưới) - kiểm BOM active TRƯỚC khi ghi gì,
      // để thiếu BOM chặn đúng hành động duyệt (409, có lý do rõ ràng) thay vì duyệt xong rồi mới
      // âm thầm phát hiện ở bước tạo ProductionOrder - lỗ hổng đã xác nhận, xem
      // assertActiveBomRevisionExists().
      await this.productionOrdersService.assertActiveBomRevisionExists(item.mfgProductId);
    }
    // Loại dây/nệm Sales chọn phải khớp bản định mức sắp ghim - chặn TRƯỚC khi ghi APPROVED.
    await this.productionOrdersService.assertChoiceMatchesRevision(
      item.mfgProductId,
      pinnedRevisions?.get(item.id),
      item,
      `Dòng ${item.id} của ${pi.code}`,
    );

    const data = {
      prodApprovalStatus: ProdApprovalStatus.APPROVED,
      decidedAt: new Date(),
      decidedById: actorUserId,
    };
    // updateMany+count guard TRƯỚC khi tạo ProductionOrder bên dưới - ngoài chặn race ghi đè
    // audit trail (đúng lỗi Medium), còn chặn luôn 2 request duyệt đồng thời cùng kích hoạt
    // createFromApproval() 2 lần cho cùng item.
    // Rà soát 18/12 mục 3: cổng đoạn dư + cây lẻ có khoá chạy CÙNG transaction ghi APPROVED (2 lệnh dùng chung cây lẻ duyệt cùng lúc).
    const { count } = await this.prisma.$transaction(async (tx) => {
      if (preSolved) {
        await this.cuttingProposalsService.assertPreSolvedSegmentsInTx(tx, preSolved.id);
        await this.cuttingProposalsService.assertPreSolvedOddBarsInTx(tx, preSolved.id, pi.id);
      }
      return tx.productionInvoiceItem.updateMany({
        where: { id: item.id, prodApprovalStatus: ProdApprovalStatus.WAITING_BOSS },
        data,
      });
    });
    if (count === 0) {
      throw new ConflictException(
        `SKU ${item.mfgProduct.factoryCode} đã được xử lý bởi 1 yêu cầu khác trong lúc Sếp duyệt - không ghi đè`,
      );
    }
    const updated = { ...item, ...data };
    await this.auditItemApprovalTransition(item, updated);

    // Phase 7: tạo lệnh sản xuất ngay khi Sếp duyệt - BOM đã được xác nhận tồn tại ở trên nên
    // gần như chắc chắn thành công (chỉ fail nếu có race hiếm - BOM bị deactivate đúng khoảnh
    // khắc giữa 2 lệnh); log to nếu vẫn xảy ra vì giờ đây không còn là hành vi "biết trước, chấp
    // nhận được" như cũ nữa.
    let productionOrder: { id: bigint } | undefined;
    try {
      productionOrder = await this.productionOrdersService.createFromApproval(
        item.id,
        item.mfgProductId,
        item.quantity,
        pinnedRevisions?.get(item.id),
      );
    } catch (error) {
      this.logger.error(
        `ProductionOrder creation failed unexpectedly for PI item ${item.id} despite BOM check: ${(error as Error).message}`,
      );
      // 2026-09-26 (người dùng chốt): báo ADMIN (không phải QLSX - route khắc phục
      // retry-production-order() chỉ ADMIN gọi được, FE chưa có nút, xem notification-types.ts).
      await this.notifyPi(
        'PI_PRODUCTION_ORDER_FAILED',
        item.id,
        { piCode: pi.code, count: 1, errorMessage: (error as Error).message },
        undefined,
        actorUserId,
      );
    }

    // Trigger đề xuất cắt sắt tự động/ngầm - tách try/catch riêng, best-effort thật sự (không có
    // màn hình riêng, không được phép làm hỏng việc duyệt SKU đã ghi ở trên dù ProductionOrder
    // đã tạo thành công). Item kẹt ở APPROVED không có ProductionOrder từ đây có đường phục hồi
    // riêng - xem retryProductionOrder().
    if (productionOrder) {
      if (preSolved) {
        await this.finalizePreSolvedProposal(
          pi.id,
          preSolved.id,
          `PI item ${item.id}`,
          actorUserId,
        );
      } else {
        await this.triggerPostApprovalProposals(pi, item.id, productionOrder.id, actorUserId);
      }
    }

    // prodApprovalStatus nullable: `{ not: APPROVED }` một mình dịch ra SQL `<>` và bỏ sót NULL
    // (SKU chưa gửi QLSX) -> PI lên PRODUCING sớm. Phải gộp thêm nhánh IS NULL.
    const remaining = await this.prisma.productionInvoiceItem.count({
      where: {
        productionInvoiceId: pi.id,
        OR: [
          { prodApprovalStatus: { not: ProdApprovalStatus.APPROVED } },
          { prodApprovalStatus: null },
        ],
      },
    });
    if (remaining === 0) {
      await this.prisma.productionInvoice.update({
        where: { id: pi.id },
        data: { status: ProductionInvoiceStatus.PRODUCING },
      });
    }

    // Item vừa rời WAITING_BOSS - đóng thông báo "chờ Sếp" nếu không còn SKU nào khác của PI này
    // ở đó, rồi báo kết quả cho KHSX + QLSX.
    const stillWaitingBoss = pi.items.some(
      (it) => it.id !== item.id && it.prodApprovalStatus === ProdApprovalStatus.WAITING_BOSS,
    );
    if (!stillWaitingBoss) {
      await this.resolvePiNotifications('PRODUCTION_INVOICE', pi.id, ['PI_SENT_TO_BOSS']);
    }
    await this.notifyPi(
      'PI_APPROVED_BY_BOSS',
      pi.id,
      { piCode: pi.code, count: 1 },
      undefined,
      actorUserId,
    );
    this.publishRealtime('PRODUCTION_INVOICE', pi.id, 'APPROVED', actorUserId);

    return this.toItemResponseDto(updated);
  }

  /**
   * Trigger đề xuất cắt sắt (theo ĐÚNG 1 ProductionOrder) + 2 trigger mua VTTP/tiêu hao dồn vào
   * onComplete - dùng chung bởi approveItem() và retryProductionOrder(). Best-effort thật sự:
   * không được phép làm hỏng việc duyệt/tạo lệnh đã ghi xong ở caller, mọi lỗi chỉ log.
   */
  private async triggerPostApprovalProposals(
    pi: PIWithRefs,
    itemId: bigint,
    productionOrderId: bigint,
    actorUserId: string,
  ): Promise<void> {
    try {
      if ((await this.cutSourceOfInvoice(pi)) === CutPlanSource.IMPORT) {
        // Không có bộ giải để chờ nên tạo dòng mua ngoài sắt ngay.
        await this.markCutReimport(pi.id, 'Lệnh đã duyệt nhưng chưa có bảng cắt');
        await this.afterApprovalSteelSettled(pi.id, `PI item ${itemId}`);
        return;
      }
      // 2 trigger đề xuất mua còn lại (VTTP + tiêu hao phẳng) CỐ Ý dồn vào onComplete - chờ
      // đề xuất mua sắt tính xong (dù thành công/chặn/lỗi) rồi mới tính, thay vì bắn song song
      // như trước 2026-08-24. Steel chạy nền qua solver ngoài (vài chục giây tới vài phút),
      // 2 trigger kia lại tính ngay lập tức - Mua hàng thấy đề xuất vật tư tiêu hao hiện ra
      // trước, đề xuất sắt "CALCULATING" mãi mới tới, rời rạc không đồng bộ. Gộp cả 3 đề xuất
      // mua của 1 PI xuất hiện cùng lúc, sau khi phần chậm nhất (sắt) đã xong.
      await this.cuttingProposalsService.requestForOrder(productionOrderId, {
        requestedById: actorUserId,
        onComplete: () => this.afterApprovalSteelSettled(pi.id, `PI item ${itemId}`),
      });
    } catch (error) {
      this.logger.error(
        `Auto cutting-proposal trigger failed for PI item ${itemId}: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Sau khi Sếp duyệt và phần sắt đã xong (giữ chỗ / dòng mua sắt): tạo dòng mua ngoài sắt, rồi nhắc thủ kho Phôi xưởng cấp chuyển
   * sắt đã giữ sang xưởng gia công ngoài (Phú Tài 14/12/2026 - lệnh xưởng thường thì WorkshopMoveService bỏ qua).
   */
  private async afterApprovalSteelSettled(piId: bigint, context: string): Promise<void> {
    await this.computeNonSteelPurchaseProposals(piId, context);
    await this.workshopMove.notifyOutsourceMovesNeeded(piId);
  }

  /** Như runNonSteelPurchase, cho nơi gọi không cần biết nguồn nào lỗi (đã báo Admin bên trong). */
  async computeNonSteelPurchaseProposals(
    ...args: Parameters<ProductionInvoicesService['runNonSteelPurchase']>
  ): Promise<void> {
    await this.runNonSteelPurchase(...args);
  }

  /**
   * 3 trigger đề xuất mua còn lại của 1 PI (pat/VTTP cũ qua PieceMaterialYield + tiêu hao phẳng +
   * vật tư thành phẩm không gắn piece qua MaterialYieldRecipe, 2026-10-02), chạy SAU đề xuất mua sắt
   * - dùng chung bởi đường cũ (onComplete của solver) và đường "Solve trước" (sau approve() phương
   * án có sẵn). Best-effort, tách try/catch riêng để lỗi nguồn này không che nguồn kia. `context`
   * chỉ để ghi log ("PI item 12" / "merged PI 3"). Trả tên các nguồn lỗi (rỗng = xong hết).
   */
  async runNonSteelPurchase(
    piId: bigint,
    context: string,
    { rethrow, dropUnneeded, ...lowering }: NonSteelRecomputeOptions & { rethrow?: boolean } = {},
  ): Promise<string[]> {
    // Chỉ các luồng có thể phải hạ dòng truyền thêm tuỳ chọn - lời gọi thường giữ nguyên chữ ký cũ (1 tham số).
    const recomputeOpts: [NonSteelRecomputeOptions] | [] =
      Object.keys(lowering).length > 0 ? [lowering] : [];
    // Admin bấm "Tạo lại dòng mua ngoài sắt" (rethrow) cần biết nguồn nào vẫn lỗi; đường tự động sau khi Sếp duyệt vẫn chỉ log.
    const failed: string[] = [];
    // Tính lại nhu cầu mua nguyên liệu "vật tư thành phẩm" (PieceMaterialYield, vd thanh nhôm/tấm
    // sắt lá) cho CẢ PI mỗi khi có thêm 1 SKU được duyệt, không phải nút bấm riêng (không có màn
    // hình riêng, xem changelog 2026-08-22 mục 15).
    try {
      await this.pieceMaterialYieldPurchaseService.computeAndUpsertProposals(
        piId.toString(),
        ...recomputeOpts,
      );
    } catch (error) {
      failed.push('pat/vật tư thành phẩm theo mảnh');
      this.logger.error(
        `Auto piece-material-yield-purchase trigger failed for ${context}: ${(error as Error).message}`,
      );
    }

    // Tính nhu cầu mua vật tư tiêu hao phẳng (Dây/Đinh/Tán rút/Nút nhựa/Sơn/Phụ kiện/Bao bì).
    // Quyết định nghiệp vụ 2026-08-22: tự động hoàn toàn, bỏ qua bước kiểm tra kho thủ công -
    // người mua hàng được gán (Material.buyerId) thấy đề xuất ngay khi SKU được duyệt.
    try {
      await this.consumableMaterialPurchaseService.computeAndUpsertProposals(
        piId.toString(),
        ...recomputeOpts,
      );
    } catch (error) {
      failed.push('vật tư tiêu hao');
      this.logger.error(
        `Auto consumable-material-purchase trigger failed for ${context}: ${(error as Error).message}`,
      );
    }

    // Tính nhu cầu mua nguyên liệu đầu vào (vd thanh nhôm) cho "vật tư thành phẩm KHÔNG gắn piece"
    // (vd chân nhôm, MaterialYieldRecipe) - phần Mua hàng còn thiếu của tính năng 2026-10-01, mirror
    // 2 nhánh trên (tự động hoàn toàn, không chờ thao tác thủ công nào).
    try {
      await this.materialYieldRecipePurchaseService.computeAndUpsertProposals(
        piId.toString(),
        ...(dropUnneeded ? [{ ...lowering, dropUnneeded }] : recomputeOpts),
      );
    } catch (error) {
      failed.push('chân nhôm/vật tư thành phẩm không gắn mảnh');
      this.logger.error(
        `Auto material-yield-recipe-purchase trigger failed for ${context}: ${(error as Error).message}`,
      );
    }
    // Đề xuất số 2 của IT (13/11/2026): đường tự động lỗi thì báo Admin (trước đây chỉ log); chạy đủ 3 khối thì đóng thông
    // báo cũ (kể cả khi Admin bấm "Tạo lại" thành công). Admin bấm "Tạo lại" mà vẫn lỗi thì đã thấy lỗi ngay trên màn hình.
    // Chỉ khi cả 3 nguồn đã tính xong: thiếu 1 nguồn thì không biết đủ vật tư nào còn cần, hạ là hạ nhầm.
    // "Đóng phần thiếu" 1 vật tư lệnh không còn dùng: không nguồn nào tính nó, dòng mua lại vừa tách phải về 0 ở đây.
    if ((dropUnneeded || lowering.shortClosedMaterialIds) && failed.length === 0) {
      try {
        await dropUnneededNonSteelLines(this.prisma, this.notifications, piId, lowering);
      } catch (error) {
        failed.push('hạ dòng mua vật tư không còn dùng');
        this.logger.error(
          `Hạ dòng mua vật tư không còn dùng lỗi cho ${context}: ${(error as Error).message}`,
        );
      }
    }
    if (dropUnneeded || recomputeOpts.length > 0) {
      // Các nguồn báo "n vật tư cần mua" trước khi bước hạ ở trên đóng nốt dòng chờ cuối cùng.
      await closeFinishedProposalNotices(this.prisma, this.notifications, {
        productionInvoiceId: piId,
      });
    }
    if (failed.length === 0) {
      // Lượt "Đóng phần thiếu" chỉ tính vài vật tư: không đủ căn cứ để đóng tin lỗi cũ của cả lệnh.
      if (lowering.lowerOnly) {
        // Lượt chỉ hạ không tính mua gộp của xưởng: đóng theo khoá của lệnh, tin "mua gộp chưa xong" (cùng gắn lệnh này) phải còn.
        await this.notifications
          .resolveByDedupeKey('NON_STEEL_PURCHASE_FAILED', `NON_STEEL_PURCHASE_FAILED:${piId}`)
          .catch((e: Error) =>
            this.logger.error(`Đóng tin lỗi mua lỗi (PI ${piId}): ${e.message}`),
          );
      } else if (!lowering.shortClosedMaterialIds) {
        await this.resolvePiNotifications('PRODUCTION_INVOICE', piId, [
          'NON_STEEL_PURCHASE_FAILED',
        ]);
      }
    } else if (!rethrow) {
      await this.notifyNonSteelPurchaseFailed(piId, failed);
    }
    // Chỉ nêu tên nguồn: câu lỗi gốc (thường tiếng Anh, lộ chi tiết DB) đã nằm trong log ở trên.
    if (rethrow && failed.length > 0) {
      throw new ConflictException(
        `Tạo dòng mua ngoài sắt chưa xong ở: ${failed.join('; ')}. Phần đã xong vẫn được giữ - bấm thử lại sau`,
      );
    }
    return failed;
  }

  private async notifyNonSteelPurchaseFailed(
    piId: bigint,
    failed: string[],
    { sharedPoolOnly = false } = {},
  ): Promise<void> {
    const pi = await this.prisma.productionInvoice
      .findUnique({ where: { id: piId }, select: { code: true } })
      .catch(() => null);
    await this.notifyPi(
      'NON_STEEL_PURCHASE_FAILED',
      piId,
      {
        piCode: pi?.code ?? `#${piId}`,
        count: failed.length,
        errorMessage: failed.join('; '),
        ...(sharedPoolOnly ? { sharedPoolOnly } : {}),
      },
      sharedPoolOnly ? SHARED_POOL_PURCHASE_FAILED_KEY : `NON_STEEL_PURCHASE_FAILED:${piId}`,
    );
  }

  /**
   * Sau khi người mua "Đóng phần thiếu" (24/12/2026): dòng mua lại = số cần trên dòng − đã nhận, không nhìn tồn tự do (hàng dư do lệnh
   * khác vừa huỷ SKU) và nhu cầu vừa tăng - tính lại ngay các vật tư vừa đóng của từng lệnh để số mua lại đúng trước khi người mua
   * đặt hàng. Lệnh đã huỷ hoặc mọi SKU đã Kết thúc: không tính dòng của lệnh (tính lại sẽ giữ chỗ trở lại cho lệnh đã xong, cùng luật
   * huỷ SKU), chỉ hạ dòng tồn chung của xưởng.
   * Best-effort: việc đóng đã ghi; lỗi thì báo Admin (NON_STEEL_PURCHASE_FAILED) kèm tên nút làm bù.
   */
  async recomputeAfterShortClose(
    lines: readonly { productionInvoiceId: bigint; materialId: bigint }[],
    /** Dòng đã ký phải hạ theo nhu cầu, xem recomputeBeforeRevise. */
    reopenItemIds?: readonly bigint[],
  ): Promise<void> {
    const materialsByPi = new Map<bigint, Set<bigint>>();
    for (const { productionInvoiceId, materialId } of lines) {
      const set = materialsByPi.get(productionInvoiceId) ?? new Set<bigint>();
      materialsByPi.set(productionInvoiceId, set.add(materialId));
    }
    const sorted = [...materialsByPi].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    if (sorted.length < 2) {
      for (const [piId, ids] of sorted) {
        await this.recomputeShortClosed(piId, ids, { reopenItemIds });
      }
      return;
    }

    // Đơn gộp: lượt 1 chưa báo lỗi; lệnh lỗi chạy lại sau cùng, lúc đó mới báo Admin.
    const done: (typeof sorted)[number][] = [];
    const failed: (typeof sorted)[number][] = [];
    for (const entry of sorted) {
      const ok = await this.recomputeShortClosed(...entry, { reopenItemIds, quiet: true });
      (ok ? done : failed).push(entry);
    }
    for (const entry of failed) {
      if (await this.recomputeShortClosed(...entry, { reopenItemIds })) done.push(entry);
    }
    // Không tìm được lệnh nào cần tính lại thì tính lại hết, không bỏ qua.
    const retry = await this.shortClosedToRetry(done, reopenItemIds).catch((error: Error) => {
      this.logger.error(`Tìm lệnh cần tính lại số cần mua lượt 2 lỗi: ${error.message}`);
      return (_piId: bigint, ids: ReadonlySet<bigint>) => Promise.resolve(new Set(ids));
    });
    for (const [piId, ids] of done) {
      const again = await retry(piId, ids).catch(() => ids);
      if (again.size > 0) await this.recomputeShortClosed(piId, again, { reopenItemIds });
    }
  }

  /**
   * Trước khi "Thay phiếu" (25/12/2026): nhu cầu giảm ở lượt tính thường chỉ báo tin, dòng đã ký giữ số cần cũ - để vậy mà gỡ khỏi đơn
   * thì dòng quay lại danh sách chờ mua cả lô. Tính lại vật tư của các dòng sắp mở lại và hạ số cần của đúng các dòng đó. Gọi TRƯỚC khi
   * dòng về chờ duyệt: lúc còn đã ký thì số đã ký được giữ ở orderQty, còn dòng chờ duyệt mà hết cần thì tự rời đơn, đơn rỗng tự huỷ.
   */
  async recomputeBeforeRevise(
    lines: readonly { itemId: bigint; productionInvoiceId: bigint; materialId: bigint }[],
  ): Promise<void> {
    await this.recomputeAfterShortClose(
      lines,
      lines.map((l) => l.itemId),
    );
  }

  /**
   * Đơn gộp nhiều lệnh: lệnh tính trước chưa thấy hàng mà lệnh tính sau mới nhả ra (hết giữ chỗ), nên có thể mua lại thừa. Trả hàm
   * cho biết lệnh nào phải tính lại vật tư nào:
   *  - còn dòng mua chưa ký (hoặc dòng đã ký đang phải hạ) trong khi vật tư đó còn hàng không ai giữ (hỏi ngay trước từng lệnh:
   *    lệnh trước lấy hết thì thôi);
   *  - vật tư có % hao: phần hao không giữ chỗ nên lệnh khác có thể đã lấy mất phần tồn mà lệnh này dựa vào - tính lại mọi lệnh.
   * Vật tư không hao: lệnh tính cuối cùng đã thấy hết hàng nhả nên không cần tính lại. `done` theo thứ tự đã tính.
   */
  private async shortClosedToRetry(
    done: readonly (readonly [bigint, ReadonlySet<bigint>])[],
    reopenItemIds: readonly bigint[] = [],
  ): Promise<(piId: bigint, ids: ReadonlySet<bigint>) => Promise<Set<bigint>>> {
    const piIds = done.map(([piId]) => piId);
    const lastPiId = piIds.at(-1);
    const materialIds = [...new Set(done.flatMap(([, ids]) => [...ids]))];
    const [lines, padded] = await Promise.all([
      this.prisma.purchaseProposalItem.findMany({
        where: {
          materialId: { in: materialIds },
          proposal: { productionInvoiceId: { in: piIds } },
          OR: [
            {
              status: {
                notIn: [PurchaseProposalStatus.PURCHASING, PurchaseProposalStatus.PURCHASED],
              },
            },
            { id: { in: [...reopenItemIds] } },
          ],
          buyQty: { gt: 0 },
          sharedPool: false,
        },
        select: { materialId: true, proposal: { select: { productionInvoiceId: true } } },
      }),
      this.prisma.material.findMany({
        where: { id: { in: materialIds }, purchaseWastePercentage: { gt: 0 } },
        select: { id: true },
      }),
    ]);
    const buying = new Set(lines.map((i) => `${i.proposal.productionInvoiceId}:${i.materialId}`));
    const hasWaste = new Set(padded.map((m) => m.id));
    return async (piId, ids) => {
      const again = new Set([...ids].filter((id) => hasWaste.has(id)));
      const waiting =
        piId === lastPiId
          ? []
          : [...ids].filter((id) => !again.has(id) && buying.has(`${piId}:${id}`));
      if (waiting.length > 0) {
        for (const id of await this.materialsWithFreeStock(waiting)) again.add(id);
      }
      return again;
    };
  }

  /** Trong các vật tư này, vật tư nào còn tồn chưa lệnh nào giữ (ở bất kỳ kho nào). */
  private async materialsWithFreeStock(materialIds: bigint[]): Promise<bigint[]> {
    const [stock, held] = await Promise.all([
      this.prisma.stockQuant.groupBy({
        by: ['materialId', 'warehouseId'],
        where: { materialId: { in: materialIds } },
        _sum: { qty: true },
      }),
      this.prisma.stockReservation.groupBy({
        by: ['materialId', 'warehouseId'],
        where: { materialId: { in: materialIds }, status: ReservationStatus.ACTIVE },
        _sum: { quantity: true, consumedQty: true },
      }),
    ]);
    const holding = new Map(
      held.map((r) => [
        `${r.warehouseId}:${r.materialId}`,
        (r._sum.quantity?.toNumber() ?? 0) - (r._sum.consumedQty?.toNumber() ?? 0),
      ]),
    );
    return stock.flatMap((s) => {
      const free =
        (s._sum.qty?.toNumber() ?? 0) - (holding.get(`${s.warehouseId}:${s.materialId}`) ?? 0);
      return s.materialId != null && free > 0.0001 ? [s.materialId] : [];
    });
  }

  /** Lệnh còn SKU đang làm (chưa Kết thúc, chưa huỷ). Hết thì không tính lại dòng mua của lệnh: sẽ giữ chỗ trở lại cho lệnh đã xong. */
  private async hasRunningOrder(piId: bigint): Promise<boolean> {
    const running = await this.prisma.productionOrder.count({
      where: {
        productionInvoiceItem: { productionInvoiceId: piId },
        floorStage: { not: 'FINISHED' },
        ...NOT_CANCELLED_ORDER,
      },
    });
    return running > 0;
  }

  /**
   * Huỷ SKU khi mọi SKU còn lại đã Kết thúc (25/12/2026): hạ dòng mua ngoài sắt (cả dòng đã ký NCC) phần của SKU huỷ, không mua thêm.
   * Lỗi thì báo Admin, bấm "Tạo lại dòng mua ngoài sắt" để hạ nốt (refuseRetryOfFinishedInvoice); `rethrow`: ném lại thay vì báo.
   * Trả tên các nguồn bị lỗi.
   */
  async lowerPurchasesAfterCancel(
    piId: bigint,
    context: string,
    opts: { rethrow?: boolean } = {},
  ): Promise<string[]> {
    return this.runNonSteelPurchase(piId, context, {
      lowerSignedOnDrop: true,
      dropUnneeded: true,
      lowerOnly: true,
      ...opts,
    });
  }

  /**
   * Nút "Tạo lại" ở lệnh mà mọi SKU đã Kết thúc / huỷ (25/12/2026): không mua thêm cho lệnh; có SKU huỷ thì hạ nốt phần mua của SKU đó
   * (làm bù lượt huỷ bị lỗi), rồi hạ phần mua chung của xưởng và đóng tin lỗi. Đóng theo khoá của lệnh: tin "mua gộp tồn chung chưa
   * xong" có nút làm bù riêng. Luôn ném 409 để Admin biết.
   */
  private async refuseRetryOfFinishedInvoice(pi: { id: bigint; code: string }): Promise<never> {
    const cancelled = await this.prisma.productionOrder.count({
      where: {
        productionInvoiceItem: { productionInvoiceId: pi.id },
        status: ProductionOrderStatus.CANCELLED,
      },
    });
    if (cancelled > 0) {
      await this.lowerPurchasesAfterCancel(pi.id, `tạo lại ${pi.code}`, { rethrow: true });
    }
    const reason =
      cancelled > 0
        ? `${pi.code}: mọi SKU còn lại đã Kết thúc nên không mua thêm, đã hạ phần mua của SKU huỷ`
        : `${pi.code}: mọi SKU đã Kết thúc nên không tính lại đề xuất mua`;
    try {
      await this.materialYieldRecipePurchaseService.recomputeSharedPoolForCancelledInvoice(pi.id);
    } catch (error) {
      this.logger.error(
        `Hạ phần mua chung của xưởng lỗi (PI ${pi.id}, đã Kết thúc): ${(error as Error).message}`,
      );
      throw new ConflictException(
        `${reason}. Số mua chung của xưởng (chốt, pat) chưa tính lại được - vào Danh mục hệ thống > Định mức vật tư thành phẩm, bấm "Tính mua tồn chung"`,
      );
    }
    await this.resolveApproveFailedIfClear(pi.id);
    // Có SKU huỷ thì lượt hạ ở trên đã đóng tin này.
    if (cancelled === 0) {
      await this.notifications
        .resolveByDedupeKey('NON_STEEL_PURCHASE_FAILED', `NON_STEEL_PURCHASE_FAILED:${pi.id}`)
        .catch((e: Error) => this.logger.error(`Đóng tin lỗi mua lỗi (PI ${pi.id}): ${e.message}`));
    }
    const unsigned = await this.prisma.purchaseProposalItem.count({
      where: {
        proposal: { productionInvoiceId: pi.id },
        sharedPool: false,
        buyQty: { gt: 0 },
        status: { notIn: [PurchaseProposalStatus.PURCHASING, PurchaseProposalStatus.PURCHASED] },
      },
    });
    throw new ConflictException(
      unsigned > 0
        ? `${reason}. Còn ${unsigned} dòng mua chưa ký của lệnh - nhờ Mua hàng kiểm lại trước khi đặt`
        : reason,
    );
  }

  /** Tính lại các vật tư vừa đóng / sắp thay phiếu của 1 lệnh. `quiet`: lỗi thì chỉ ghi log, chưa báo Admin. Trả false khi lỗi. */
  private async recomputeShortClosed(
    piId: bigint,
    materialIds: ReadonlySet<bigint>,
    { quiet = false, reopenItemIds }: { quiet?: boolean; reopenItemIds?: readonly bigint[] } = {},
  ): Promise<boolean> {
    let sharedPoolOnly = false;
    try {
      if (!(await this.hasRunningOrder(piId))) {
        sharedPoolOnly = true;
        // Dòng theo lệnh: không tính lại. Dòng tồn chung là của cả xưởng nên vẫn phải hạ phần mua lại thừa.
        await this.materialYieldRecipePurchaseService.recomputeSharedPoolForCancelledInvoice(piId, [
          ...materialIds,
        ]);
        return true;
      }
      const context = reopenItemIds ? 'thay phiếu' : 'đóng phần thiếu';
      const failed = await this.runNonSteelPurchase(piId, `${context} lệnh ${piId}`, {
        shortClosedMaterialIds: [...materialIds],
        ...(reopenItemIds ? { reopenItemIds } : {}),
        ...(quiet ? { rethrow: true } : {}),
      });
      return failed.length === 0;
    } catch (error) {
      this.logger.error(`Tính lại số cần mua lỗi (PI ${piId}): ${(error as Error).message}`);
      if (!quiet) {
        await this.notifyNonSteelPurchaseFailed(piId, ['tính lại số cần mua'], {
          sharedPoolOnly,
        }).catch((e: Error) => this.logger.error(`Báo Admin lỗi (PI ${piId}): ${e.message}`));
      }
      return false;
    }
  }

  /**
   * Bước "sau khi Sếp duyệt" của luồng "Solve trước → tạo PI" (2026-09-30): duyệt phương án cắt đã
   * tính sẵn (giữ chỗ tồn + đề xuất mua sắt, KHÔNG gọi solver) rồi tính 2 nguồn đề xuất mua còn lại.
   * Best-effort như trigger cũ - lỗi chỉ log, không làm hỏng việc duyệt đã ghi; phương án còn DRAFT
   * thì retryProductionOrder() duyệt lại được. 2 nguồn mua kia vẫn chạy dù duyệt phương án lỗi
   * (giống đường cũ: chạy sau đề xuất sắt dù thành công/chặn/lỗi).
   */
  private async finalizePreSolvedProposal(
    piId: bigint,
    proposalId: bigint,
    context: string,
    actorUserId: string,
  ): Promise<void> {
    try {
      await this.cuttingProposalsService.approve(proposalId.toString(), actorUserId);
      await this.resolvePiNotifications('PRODUCTION_INVOICE', piId, [
        'PRESOLVED_CUTTING_APPROVE_FAILED',
      ]);
    } catch (error) {
      this.logger.error(
        `Duyệt phương án cắt ${proposalId} (tính trước) cho ${context} thất bại: ${(error as Error).message}`,
      );
      await this.cuttingProposalsService.markPreSolvedApproveFailed(proposalId, error, actorUserId);
      // CS3 rà soát 18/11: trước đây chỉ log - lệnh đã duyệt / đã có lệnh SX nhưng phương án còn DRAFT (không giữ chỗ, không
      // dòng mua sắt), Phôi bị chặn xuất sắt mà không ai biết. Báo Admin bấm "Tạo lại" (retryProductionOrder duyệt lại đúng
      // phương án này). Best-effort như mọi thông báo ở đây.
      const pi = await this.prisma.productionInvoice
        .findUnique({ where: { id: piId }, select: { code: true } })
        .catch(() => null);
      await this.notifyPi(
        'PRESOLVED_CUTTING_APPROVE_FAILED',
        piId,
        { piCode: pi?.code ?? `#${piId}`, count: 1, errorMessage: (error as Error).message },
        `PRESOLVED_CUTTING_APPROVE_FAILED:${piId}`,
      );
    }
    await this.afterApprovalSteelSettled(piId, context);
  }

  /**
   * Vá điểm kẹt "SKU đã APPROVED nhưng ProductionOrder tạo thất bại -> kẹt vĩnh viễn": approveItem()
   * /approveBatch() ghi `prodApprovalStatus=APPROVED` TRƯỚC, tạo ProductionOrder trong try/catch chỉ
   * log lỗi - nếu tạo thất bại (race hiếm: BOM bị deactivate đúng khoảnh khắc giữa 2 lệnh) thì không
   * có route nào để tạo lại, kẹt vĩnh viễn (downstream Chuyền kiểm/Đóng gói báo "chưa được duyệt" dù
   * UI hiển thị đã duyệt). FE phát hiện ca này qua `prodApprovalStatus=APPROVED && productionOrderId
   * =null` (xem ProductionInvoiceItemResponseDto.productionOrderId).
   *
   * Chỉ chạy khi item ĐÃ APPROVED. Chưa có ProductionOrder thì tạo lệnh. Đã có lệnh thì không tạo lại
   * (`ProductionOrder.productionInvoiceItemId` là `@unique`) mà tính lại 3 nguồn mua ngoài sắt của cả PI
   * - FE gọi qua nút "Tạo lại dòng mua ngoài sắt" (Admin > Lệnh sản xuất). Nguồn nào còn lỗi thì 409 nêu
   * tên nguồn và giữ thông báo lỗi; mọi SKU đã Kết thúc thì 409, không tính. PI đã huỷ: xem closeOutCancelledInvoice.
   * Phương án tính trước đã cũ (26/12/2026): vẫn tạo lệnh theo định mức đang dùng (thiếu lệnh thì "Tính lại" không chạy được), không duyệt
   * phương án đó, 409 chỉ sang "Tính lại". Lệnh gộp không còn phương án nào thì tính một phương án cho cả lệnh khi đã đủ lệnh sản xuất.
   */
  async retryProductionOrder(
    piId: string,
    itemId: string,
    actorUserId: string,
  ): Promise<ProductionInvoiceItemResponseDto> {
    const pi = await this.findOneOrThrow(piId);
    const item = await this.findItemOrThrow(pi.id, itemId);
    // 26/12/2026: lệnh đã huỷ -> làm bù bước đóng dòng mua, không xét trạng thái SKU và không chạy lượt tính mua.
    if (pi.status === ProductionInvoiceStatus.CANCELLED) {
      await this.closeOutCancelledInvoice(pi, actorUserId);
      return this.toItemResponseDto(item);
    }
    if (item.prodApprovalStatus !== ProdApprovalStatus.APPROVED) {
      throw new ConflictException(
        `SKU ${item.mfgProduct.factoryCode} đang ở trạng thái ${item.prodApprovalStatus ?? 'chưa gửi'} - chỉ SKU đã APPROVED mới cần tạo lại lệnh sản xuất`,
      );
    }
    const existingOrder = await this.prisma.productionOrder.findUnique({
      where: { productionInvoiceItemId: item.id },
    });
    // Luồng "Solve trước → tạo PI" (2026-09-30): PI có phương án tính sẵn còn DRAFT nghĩa là bước
    // duyệt phương án sau khi Sếp duyệt đã thất bại (hoặc còn thiếu lệnh SX của SKU khác trong đợt)
    // - đường phục hồi là duyệt lại phương án đó, không giải lại.
    const preSolved = await this.cuttingProposalsService.findPreSolvedForInvoice(pi.id);
    // 26/12/2026: phương án tính trước còn nháp mà sau đó huỷ SKU thì số cây không còn đúng - không duyệt, phải Tính lại.
    const staleCut =
      preSolved?.status === CuttingProposalStatus.DRAFT &&
      pi.items.some((it) => it.cancelledAt != null && it.cancelledAt > preSolved.requestedAt);
    let done = '';
    if (existingOrder) {
      if (!(await this.hasRunningOrder(pi.id))) {
        // 26/12/2026: còn SKU đã duyệt mà tạo lệnh sản xuất lỗi thì lệnh chưa xong - nêu đúng SKU, không nói "mọi SKU đã Kết thúc".
        await this.assertEveryApprovedSkuOrdered(pi);
        await this.refuseRetryOfFinishedInvoice(pi);
      }
    } else {
      const orderId = await this.createMissingOrder(pi, item, preSolved, actorUserId);
      await this.resolvePiNotifications('PRODUCTION_INVOICE_ITEM', item.id, [
        'PI_PRODUCTION_ORDER_FAILED',
      ]);
      // Lệnh thường theo luồng cũ: mỗi SKU một phương án cắt, tính xong mới tính dòng mua ngoài sắt.
      if (preSolved?.status !== CuttingProposalStatus.DRAFT && !pi.isMerged) {
        await this.triggerPostApprovalProposals(pi, item.id, orderId, actorUserId);
        return this.toItemResponseDto(item);
      }
      done = `Đã tạo lệnh sản xuất cho SKU ${item.mfgProduct.factoryCode}. `;
    }
    let importMode = false;
    try {
      importMode = (await this.cutSourceOfInvoice(pi)) === CutPlanSource.IMPORT;
      // Lệnh còn dấu mà xưởng đã về ERP tự tính: tính lại ngay, không thử duyệt bản nháp nào trước. Bảng nhập dở mà không duyệt được thì
      // lần bấm nào cũng lỗi, thống kê Phôi lại không còn màn để xoá nó.
      if (importMode || !(await this.recutMarkedInvoice(pi, actorUserId))) {
        // 26/12/2026: phương án máy tự tính / "Tính lại" xong mà tự duyệt lỗi thì còn nháp - duyệt trước. Duyệt được thì bản tính trước
        // của lệnh đã bị thay nên không xét nữa.
        const recalculated = await this.cuttingProposalsService.approveStuckAutoDraft(
          pi.id,
          actorUserId,
        );
        const draft = recalculated
          ? await this.cuttingProposalsService.findPreSolvedForInvoice(pi.id)
          : preSolved;
        if (draft?.status === CuttingProposalStatus.DRAFT) {
          await this.approvePreSolvedDraft(pi, draft.id, staleCut, actorUserId);
        } else if (importMode) {
          await this.markIfNoUsablePlan(pi);
        } else if (pi.isMerged && !(await this.cuttingProposalsService.hasCuttingPlan(pi.id))) {
          // 26/12/2026: phương án bị bỏ lúc lệnh còn thiếu lệnh sản xuất (nạp lại định mức, tạo lệnh lỗi) - tính cho CẢ lệnh, tính riêng
          // SKU vừa tạo thì các SKU kia không có sắt.
          await this.assertEveryApprovedSkuOrdered(pi);
          await this.cuttingProposalsService.requestForInvoice(pi.id, {
            requestedById: actorUserId,
            onComplete: () => this.afterApprovalSteelSettled(pi.id, `merged PI ${pi.id}`),
          });
        }
      }
    } catch (error) {
      // Phương án ERP còn nháp mà không duyệt được nữa: câu báo chỉ sang "Nhập bảng cắt" nên lệnh phải có mặt ở đó. Giữ nguyên lỗi gốc.
      if (importMode) {
        await this.markIfNoUsablePlan(pi).catch((e: Error) =>
          this.logger.warn(`Chưa đánh dấu lệnh ${pi.id} cần nhập bảng cắt: ${e.message}`),
        );
      }
      await this.rethrowAfterNonSteel(
        pi.id,
        `PI item ${item.id}`,
        error,
        'Chưa duyệt được phương án cắt sắt của lệnh - đợi một lát rồi bấm "Tạo lại" lần nữa',
        done,
      );
    }
    // CS3 rà soát 18/11 + 26/12/2026: không còn phương án nào kẹt thì đóng cảnh báo "phương án cắt chưa duyệt".
    await this.resolveApproveFailedIfClear(pi.id);
    // 10/11/2026: bước tạo dòng mua ngoài sắt sau khi Sếp duyệt có thể đã lỗi (vd transaction quá giờ) hoặc chưa từng chạy
    // (máy chủ khởi động lại khi phương án cắt đường cũ đang tính) - chạy lại 3 nguồn cho mọi trạng thái phương án, kể cả
    // khi không có phương án tính trước. Tự idempotent: chỉ tính lại, không tạo dòng trùng, không đụng dòng đã ký.
    // 25/12/2026: tin lỗi có thể từ lượt huỷ SKU / nạp lại định mức / đóng phần thiếu - phải hạ cả dòng của vật tư lệnh không còn
    // dùng như lượt gốc, không thì tin đóng mà dòng thừa còn nguyên.
    // Vừa tạo lệnh thì lượt này là lượt đầu: lỗi phải để lại tin cho Admin, không chỉ hiện trên màn.
    await this.computeNonSteelPurchaseProposals(pi.id, `PI item ${item.id}`, {
      rethrow: existingOrder != null,
      dropUnneeded: true,
    });
    await this.workshopMove.notifyOutsourceMovesNeeded(pi.id);
    await this.resolvePiNotifications('PRODUCTION_INVOICE_ITEM', item.id, [
      'PI_PRODUCTION_ORDER_FAILED',
    ]);
    return this.toItemResponseDto(item);
  }

  /**
   * "Tạo lại" ở xưởng nhập bảng cắt từ tool (29/12/2026): lệnh chưa có bảng nào dùng được thì đưa vào "Cần nhập lại" cho thống kê Phôi, kể
   * cả khi còn phương án ERP nháp / lỗi từ trước lúc gạt xưởng. Lỗi đánh dấu ném ra cho người bấm biết.
   */
  private async markIfNoUsablePlan(pi: PIWithRefs): Promise<void> {
    if (!(await this.cuttingProposalsService.lacksImportedPlan(pi.id, pi.code))) return;
    // Còn SKU chưa có lệnh sản xuất thì bảng cắt nhập vào sẽ thiếu sắt của SKU đó.
    await this.assertEveryApprovedSkuOrdered(pi);
    await this.cutReimport!.mark(pi.id, 'Lệnh chưa có bảng cắt dùng được');
  }

  /**
   * "Tạo lại" cho SKU chưa có lệnh sản xuất: tạo lệnh theo định mức đang dùng, trả id lệnh. Phương án tính trước còn khớp hay không để
   * approvePreSolvedDraft xét sau trên chính các lệnh đã tạo; riêng vật tư chưa có Kho thì chặn trước khi tạo.
   */
  private async createMissingOrder(
    pi: { id: bigint; code: string },
    item: Awaited<ReturnType<ProductionInvoicesService['findItemOrThrow']>>,
    preSolved: { id: bigint; status: CuttingProposalStatus } | null,
    actorUserId: string,
  ): Promise<bigint> {
    try {
      if (preSolved?.status === CuttingProposalStatus.DRAFT) {
        await this.cuttingProposalsService.assertPlanMaterialsHaveWarehouse(preSolved.id);
      }
      // Kiểm lại BOM active trước khi thử - trả 409 rõ ràng nếu vẫn thiếu, thay vì để
      // createFromApproval() ném NotFoundException khó hiểu hơn.
      await this.productionOrdersService.assertActiveBomRevisionExists(item.mfgProductId);
      await this.productionOrdersService.assertChoiceMatchesRevision(
        item.mfgProductId,
        undefined,
        item,
        `Dòng ${item.id} của ${pi.code}`,
      );
      const order = await this.productionOrdersService.createFromApproval(
        item.id,
        item.mfgProductId,
        item.quantity,
        undefined,
      );
      // Màn Lệnh sản xuất tải lại để lần bấm sau chọn đúng SKU còn thiếu lệnh.
      this.publishRealtime('PRODUCTION_INVOICE', pi.id, 'UPDATED', actorUserId);
      return order.id;
    } catch (error) {
      return this.rethrowAfterNonSteel(
        pi.id,
        `PI item ${item.id}`,
        error,
        `Chưa tạo được lệnh sản xuất cho SKU ${item.mfgProduct.factoryCode} - đợi một lát rồi bấm "Tạo lại" lần nữa`,
      );
    }
  }

  /**
   * "Tạo lại" duyệt phương án tính trước còn nháp (26/12/2026). Không duyệt được vì phương án đã cũ thì 409 chỉ sang "Tính lại" và đánh dấu
   * bản nháp để màn Cắt sắt có nút đó ngay; xưởng nhập bảng cắt từ tool thì đánh dấu lệnh cần nhập lại.
   */
  private async approvePreSolvedDraft(
    pi: PIWithRefs,
    proposalId: bigint,
    staleCut: boolean,
    actorUserId: string,
  ): Promise<void> {
    await this.assertEveryApprovedSkuOrdered(pi);
    await this.cuttingProposalsService.assertNotRecalculating(
      { productionInvoiceId: pi.id },
      pi.code,
    );
    const source = await this.cutSourceOfInvoice(pi);
    try {
      if (staleCut) throw new ConflictException(cutBeforeCancelMessage(pi.code, source));
      // Quản lý 07/12: tồn đổi thì chặn duyệt, báo tính lại. approve() tự chặn khi lệch định mức / số bộ của lệnh sản xuất.
      const short = await this.cuttingProposalsService.preSolvedStockShortReasonFor(
        proposalId,
        pi.id,
      );
      if (short) {
        throw new ConflictException(
          `${pi.code}: tồn kho đã đổi sau khi tính phương án cắt (${short}) - ${recutHint(source)}`,
        );
      }
      await this.cuttingProposalsService.approve(proposalId.toString(), actorUserId);
    } catch (error) {
      await this.cuttingProposalsService.markPreSolvedApproveFailed(proposalId, error, actorUserId);
      const importMode = error instanceof ConflictException && source === CutPlanSource.IMPORT;
      if (importMode) await this.markCutReimport(pi.id, 'Bảng cắt cũ không dùng được nữa');
      // Đã "Tính lại" rồi mà phương án mới không tự duyệt được: bảo Tính lại nữa là đi vòng.
      const rejected =
        error instanceof ConflictException &&
        (await this.cuttingProposalsService.recalcRejectedReason(pi.id));
      if (rejected) {
        throw new ConflictException(
          `${pi.code}: phương án tính trước không duyệt được nữa, phương án tính lại cũng chưa duyệt được: ${rejected}. ${
            importMode
              ? `Lệnh này cần bảng cắt mới - ${recutHint(CutPlanSource.IMPORT)}`
              : 'Lệnh này cần quản lý quyết định cách cắt'
          }`,
        );
      }
      throw error;
    }
    // Dấu đã đọc lúc đầu là của lần bấm trước, khi bảng này chưa duyệt được.
    if (pi.cutReimportAt) await this.cutReimport!.settle(pi.id, pi.cutReimportAt);
  }

  /**
   * "Tạo lại" cho lệnh còn dấu "cần nhập lại bảng cắt" mà xưởng của lệnh đã về ERP tự tính (29/12/2026): thống kê Phôi không nhập được nữa
   * nên ERP tính lại, kể cả khi bản tính trước còn nháp (có dấu nghĩa là bản đó không dùng được). Lệnh đã có phương án được duyệt thì cổng tự
   * duyệt chặn bản mới, phải duyệt thay như lượt huỷ SKU. Duyệt xong thì approve() tự bỏ dấu. false = lệnh không có dấu, hoặc đã xuất sắt
   * nên giữ phương án cũ (bỏ dấu luôn).
   */
  private async recutMarkedInvoice(pi: PIWithRefs, actorUserId: string): Promise<boolean> {
    if (!pi.cutReimportAt) return false;
    if ((await this.prisma.steelIssue.count({ where: { productionInvoiceId: pi.id } })) > 0) {
      await this.cutReimport!.closeFinished(pi.id);
      return false;
    }
    const slips = await loadPendingSteelSlips(this.prisma, pi.id);
    if (slips.length > 0) throw new ConflictException(pendingSlipMessage(slips));
    await this.assertEveryApprovedSkuOrdered(pi);
    const invoicePlans = await this.prisma.cuttingProposal.findMany({
      where: { productionInvoiceId: pi.id, status: { not: CuttingProposalStatus.SUPERSEDED } },
      select: { status: true },
    });
    // Lệnh cắt riêng tạo từ phương án tính trước cũng neo cả lệnh: phải tính lại ở đúng neo đó thì bản cũ mới bị thay.
    if (!pi.isMerged && invoicePlans.length === 0) {
      const orders = await this.prisma.productionOrder.findMany({
        where: {
          productionInvoiceItem: { productionInvoiceId: pi.id, cancelledAt: null },
          floorStage: { not: ProductionOrderFloorStage.FINISHED },
          ...NOT_CANCELLED_ORDER,
          // SKU đã có phương án được duyệt sau lúc đánh dấu thì xong phần nó.
          cuttingProposals: {
            none: {
              status: CuttingProposalStatus.APPROVED,
              requestedAt: { gte: pi.cutReimportAt },
            },
          },
        },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          _count: {
            select: { cuttingProposals: { where: { status: CuttingProposalStatus.APPROVED } } },
          },
        },
      });
      for (const { id, _count } of orders) {
        await this.recutAnchor(
          pi,
          { productionOrderId: id },
          _count.cuttingProposals > 0,
          actorUserId,
        );
      }
      return true;
    }
    const replaces = invoicePlans.some((p) => p.status === CuttingProposalStatus.APPROVED);
    await this.recutAnchor(pi, { productionInvoiceId: pi.id }, replaces, actorUserId);
    return true;
  }

  /** ERP tính lại ở một neo. `replaces`: neo đã có phương án được duyệt nên tính xong phải duyệt thay. */
  private async recutAnchor(
    pi: PIWithRefs,
    anchor: { productionInvoiceId: bigint } | { productionOrderId: bigint },
    replaces: boolean,
    actorUserId: string,
  ): Promise<void> {
    await this.cuttingProposalsService.assertNotRecalculating(anchor, pi.code);
    let proposalId: bigint | null = null;
    const options = {
      requestedById: actorUserId,
      replacesApproved: replaces,
      onComplete: async () => {
        if (replaces && proposalId != null) {
          await this.approveRecut(pi.id, proposalId, actorUserId);
        }
        await this.afterApprovalSteelSettled(pi.id, `tính lại cắt lệnh ${pi.id}`);
      },
    };
    const created =
      'productionOrderId' in anchor
        ? await this.cuttingProposalsService.requestForOrder(anchor.productionOrderId, options)
        : await this.cuttingProposalsService.requestForInvoice(anchor.productionInvoiceId, options);
    proposalId = BigInt(created.id);
  }

  /** Duyệt thay phương án cũ bằng bản vừa tính lại; không thay được thì giữ bản cũ và báo Admin. */
  private async approveRecut(piId: bigint, proposalId: bigint, actorUserId: string): Promise<void> {
    const hasIssued = async () =>
      (await this.prisma.steelIssue.count({ where: { productionInvoiceId: piId } })) > 0;
    let failure: unknown;
    try {
      if (!(await hasIssued())) {
        const slips = await loadPendingSteelSlips(this.prisma, piId);
        if (slips.length > 0) throw new ConflictException(pendingSlipMessage(slips));
        const res = await this.cuttingProposalsService.approveCancellationReplan(
          proposalId,
          actorUserId,
        );
        if (res.approved || res.superseded) return;
        failure = new ConflictException(res.reason ?? 'không rõ lý do');
      }
    } catch (error) {
      failure = error;
    }
    // Đã xuất sắt thì tổ cắt cắt hết theo bảng cũ: không còn gì phải nhập lại, Admin cũng không có việc gì.
    if (await hasIssued()) {
      await this.cutReimport!.closeFinished(piId);
      return;
    }
    this.logger.warn(`Không thay phương án cắt của lệnh ${piId}: ${(failure as Error).message}`);
    await this.cuttingProposalsService.notifyAutoApproveFailed(proposalId, failure, {
      oldPlanKept: true,
    });
  }

  /** Mã SKU đã duyệt, chưa huỷ mà chưa có lệnh sản xuất (26/12/2026). */
  private async approvedSkusWithoutOrder(pi: {
    items: {
      id: bigint;
      cancelledAt: Date | null;
      prodApprovalStatus: ProdApprovalStatus | null;
      mfgProduct: { factoryCode: string };
    }[];
  }): Promise<string[]> {
    const approved = pi.items.filter(
      (it) => it.cancelledAt == null && it.prodApprovalStatus === ProdApprovalStatus.APPROVED,
    );
    const withOrder = await this.prisma.productionOrder.findMany({
      where: { productionInvoiceItemId: { in: approved.map((it) => it.id) } },
      select: { productionInvoiceItemId: true },
    });
    const ordered = new Set(withOrder.map((o) => o.productionInvoiceItemId.toString()));
    return approved
      .filter((it) => !ordered.has(it.id.toString()))
      .map((it) => it.mfgProduct.factoryCode);
  }

  private async assertEveryApprovedSkuOrdered(
    pi: Parameters<ProductionInvoicesService['approvedSkusWithoutOrder']>[0] & { code: string },
  ): Promise<void> {
    const missing = await this.approvedSkusWithoutOrder(pi);
    if (missing.length === 0) return;
    throw new ConflictException(
      `${pi.code}: SKU ${missing.join(', ')} đã duyệt nhưng chưa có lệnh sản xuất - tải lại trang rồi bấm "Tạo lại" để tạo lệnh cho SKU này`,
    );
  }

  /** Đóng tin "phương án cắt chưa duyệt được" khi lệnh không còn phương án nháp nào kẹt (26/12/2026). Best-effort. */
  private async resolveApproveFailedIfClear(piId: bigint): Promise<void> {
    try {
      if (await this.cuttingProposalsService.hasStuckDraft(piId)) return;
    } catch (error) {
      this.logger.error(
        `Không kiểm được phương án cắt còn kẹt (PI ${piId}): ${(error as Error).message}`,
      );
      return;
    }
    await this.resolvePiNotifications('PRODUCTION_INVOICE', piId, [
      'PRESOLVED_CUTTING_APPROVE_FAILED',
    ]);
  }

  /**
   * "Tạo lại" mà phần sắt / tạo lệnh lỗi (26/12/2026): vẫn tính lại dòng mua ngoài sắt cho phần lệnh đang có lệnh sản xuất chạy, xong
   * mới ném lại lỗi gốc (giữ mã). Chưa có lệnh nào chạy thì ném nguyên lỗi. `fallback`: câu thay cho lỗi kỹ thuật (tiếng Anh).
   * `done`: việc đã làm xong trước khi lỗi, đứng đầu câu báo.
   */
  private async rethrowAfterNonSteel(
    piId: bigint,
    context: string,
    error: unknown,
    fallback: string,
    done = '',
  ): Promise<never> {
    if (!(await this.hasRunningOrder(piId))) throw error;
    let reason = fallback;
    if (error instanceof HttpException) reason = error.message;
    else this.logger.error(`Tạo lại ${context} lỗi: ${(error as Error).message}`);
    let message = `Đã tính lại dòng mua ngoài sắt. ${reason}`;
    try {
      await this.computeNonSteelPurchaseProposals(piId, context, {
        rethrow: true,
        dropUnneeded: true,
      });
    } catch (nonSteel) {
      this.logger.error(
        `Tính lại dòng mua ngoài sắt lỗi (${context}): ${(nonSteel as Error).message}`,
      );
      const detail =
        nonSteel instanceof HttpException
          ? nonSteel.message
          : 'Dòng mua ngoài sắt cũng chưa tính lại được';
      message = `${reason}. ${detail}`;
    }
    if (error instanceof HttpException && !(error instanceof ConflictException)) {
      throw new HttpException(`${done}${message}`, error.getStatus());
    }
    throw new ConflictException(`${done}${message}`);
  }

  /**
   * Nút "Đóng nốt dòng mua" ở lệnh đã huỷ (26/12/2026): làm bù các bước sau huỷ - đóng dòng mua, nhả giữ chỗ vật tư và giữ đoạn,
   * hạ phần mua chung của xưởng. KHÔNG chạy lượt tính mua thường (sẽ sinh lại dòng mua / giữ chỗ cho lệnh đã huỷ). Bước lỗi thì
   * 409 nêu tên bước và giữ tin lỗi; bấm lại nhiều lần không đổi gì.
   */
  private async closeOutCancelledInvoice(
    pi: { id: bigint; code: string },
    actorUserId: string,
  ): Promise<void> {
    const steps: [string, () => Promise<unknown>][] = [
      ['đóng dòng mua', () => closePurchaseLinesOfCancelledInvoice(this.prisma, pi.id)],
      [
        'nhả hàng đang giữ',
        async () => this.stockReservations?.releaseByProductionInvoice(this.prisma, pi.id),
      ],
      [
        'nhả đoạn sắt đang giữ',
        async () =>
          this.prisma.$transaction(async (tx) =>
            this.segmentStock?.releaseOrderHoldings(tx, {
              productionInvoiceId: pi.id,
              actorId: actorUserId,
              reason: 'PI_FINISHED',
            }),
          ),
      ],
      [
        'tính lại số mua chung của xưởng',
        () => this.materialYieldRecipePurchaseService.recomputeSharedPoolForCancelledInvoice(pi.id),
      ],
    ];
    for (const [label, run] of steps) {
      try {
        await run();
      } catch (error) {
        this.logger.error(
          `Đóng nốt dòng mua của ${pi.code}: bước "${label}" lỗi: ${(error as Error).message}`,
        );
        throw new ConflictException(
          `${pi.code} đã huỷ nhưng chưa ${label} được - đợi một lát rồi bấm "Đóng nốt dòng mua" lần nữa`,
        );
      }
    }
    await this.notifications
      .resolveByDedupeKey('NON_STEEL_PURCHASE_FAILED', `NON_STEEL_PURCHASE_FAILED:${pi.id}`)
      .catch((e: Error) => this.logger.error(`Đóng tin lỗi mua lỗi (PI ${pi.id}): ${e.message}`));
    await this.resolvePiNotifications('PRODUCTION_INVOICE', pi.id, [
      'PRESOLVED_CUTTING_APPROVE_FAILED',
    ]);
  }

  /**
   * QLSX từ chối 1 SKU ngay ở bước chọn kho (chưa kịp gửi Sếp) - giờ GIỐNG HỆT Sếp từ chối
   * (rejectItem, 2026-08-28): SKU bị kéo RA KHỎI PI (`productionInvoiceId=null`), quay về đúng
   * trạng thái "chưa gom" để hiện lại ở "Tối ưu cắt sắt" - KHSX gộp/cắt riêng lại từ đầu, không
   * còn gửi lại được ngay trong PI cũ. PI cắt riêng (isMerged=false) luôn chỉ chứa đúng 1 SKU
   * (xem claimSolo()) nên hết SKU là xoá theo, không để lại PI rỗng mồ côi.
   *
   * Route lẻ, FE không còn gọi (xem rejectBatchByQlsx - route thật đang dùng), giữ lại cho tương
   * thích và để gọi thẳng API vẫn nhất quán với hành vi mới.
   */
  async rejectItemByQlsx(
    piId: string,
    itemId: string,
    reason: string,
    actorUserId: string,
  ): Promise<ProductionInvoiceItemResponseDto> {
    const pi = await this.findOneOrThrow(piId);
    this.assertNotMergedForSingleReject(pi, 'rejectBatchByQlsx');
    const item = await this.findItemOrThrow(pi.id, itemId);
    this.assertItemStatus(item, ProdApprovalStatus.WAITING_QLSX);
    await this.assertCanManageItems(actorUserId, [item], 'lệnh này');
    const imported = await this.isCutImportMode(workshopIdOfItems(pi.items));

    const data = {
      productionInvoiceId: null,
      prodApprovalStatus: ProdApprovalStatus.REJECTED,
      rejectReason: reason,
      decidedAt: new Date(),
      decidedById: actorUserId,
    };
    let returnedCuts: ReturnedImport[] = [];
    const updated = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.productionInvoiceItem.updateMany({
        where: { id: item.id, prodApprovalStatus: ProdApprovalStatus.WAITING_QLSX },
        data,
      });
      if (count === 0) {
        throw new ConflictException(
          `SKU ${item.mfgProduct.factoryCode} đã được xử lý bởi 1 yêu cầu khác trong lúc QLSX từ chối - không ghi đè`,
        );
      }
      const remaining = await tx.productionInvoiceItem.count({
        where: { productionInvoiceId: pi.id },
      });
      if (remaining === 0) {
        // Phương án cắt tính trước (nếu có) trỏ FK vào PI - gỡ ra (SUPERSEDED) trước khi xoá PI.
        returnedCuts = await this.cuttingProposalsService.releaseForInvoice(tx, pi.id, {
          reason: `QLSX từ chối: ${reason}`,
          actorUserId,
        });
        await tx.productionInvoice.delete({ where: { id: pi.id } });
      }
      return { ...item, ...data };
    });
    await this.cuttingProposalsService.notifyImportsReturned(returnedCuts);
    await this.auditItemApprovalTransition(item, updated);
    // Item vừa rời WAITING_QLSX (kéo theo có thể đã xoá luôn PI ở trên nếu hết SKU) - `pi.id` vẫn
    // dùng được để đóng/tạo thông báo dù PI đã bị xoá (Notification không ràng buộc khoá ngoại tới
    // PlanForm/ProductionInvoice, chỉ lưu id dạng chuỗi).
    const stillWaitingQlsx = pi.items.some(
      (it) => it.id !== item.id && it.prodApprovalStatus === ProdApprovalStatus.WAITING_QLSX,
    );
    if (!stillWaitingQlsx) {
      await this.resolvePiNotifications('PRODUCTION_INVOICE', pi.id, ['PI_SENT_TO_QLSX']);
    }
    await this.notifyPi(
      'PI_REJECTED_BY_QLSX',
      pi.id,
      {
        // 05/12 (E05): lệnh đã bị xoá nên tin không tra được số LSX - truyền sẵn số LSX; link vẫn dùng mã PI thật.
        piCode: lenhDisplayCode(pi, pi.items),
        piRawCode: pi.code,
        count: 1,
        reason,
        ...(imported && { imported }),
      },
      undefined,
      actorUserId,
    );
    this.publishRealtime('PRODUCTION_INVOICE', pi.id, 'REJECTED', actorUserId);
    return this.toItemResponseDto(updated);
  }

  /**
   * QLSX từ chối CẢ PHIẾU (mọi SKU đang chờ mình xử lý) trong 1 lần - "duyệt/từ chối theo PI,
   * không theo từng SKU riêng" (2026-08-24, cùng lý do sendBatchToBoss() ở trên).
   *
   * 2026-08-28: đổi hành vi cho GIỐNG HỆT Sếp từ chối cả cụm gộp (rejectBatch bên dưới) - trước
   * đây chỉ đổi trạng thái, SKU vẫn ở lại PI để KHSX gửi lại ngay; giờ PI bị XOÁ HẲN, mọi SKU trả
   * về "chưa gom" (`productionInvoiceId=null`) để hiện lại ở "Tối ưu cắt sắt" - KHSX gộp/cắt riêng
   * lại tổ hợp khác, không còn đường "sửa rồi gửi lại từ chính PI cũ". Áp dụng cho CẢ PI thường lẫn
   * PI gộp (không gọi `assertMergedPi` - khác `rejectBatch` của Sếp chỉ dành riêng cho PI gộp, vì
   * đây là bước QLSX chung cho cả 2 loại - chỉ còn cho lệnh cũ kẹt Chờ QLSX, gửi QLSX đã bỏ từ 08/12/2026).
   *
   * Đòi MỌI SKU của PI đang WAITING_QLSX (không chỉ lọc ra rồi bỏ qua phần còn lại) - PI xoá cả
   * cụm nên không thể chỉ xoá "một phần" PI; còn SKU nào chưa tới lượt QLSX xử lý (VD vẫn REJECTED
   * từ 1 lượt từ chối trước, KHSX chưa gửi lại) thì chặn, tránh xoá PI mà kéo nhầm SKU ở trạng thái
   * khác ra theo mà không ai kiểm soát được.
   */
  async rejectBatchByQlsx(
    piId: string,
    reason: string,
    actorUserId: string,
  ): Promise<{ movedItemIds: string[] }> {
    const pi = await this.findOneOrThrow(piId);
    await this.assertCanManageItems(actorUserId, pi.items, 'lệnh này');
    const notWaiting = pi.items.filter(
      (it) => it.prodApprovalStatus !== ProdApprovalStatus.WAITING_QLSX,
    );
    if (notWaiting.length > 0) {
      throw new ConflictException(
        `${pi.code} có SKU không ở trạng thái chờ QLSX (${notWaiting.map((i) => i.id).join(', ')}) - không xoá cả phiếu được`,
      );
    }
    if (pi.items.length === 0) {
      throw new ConflictException(`${pi.code} không còn SKU nào đang chờ QLSX xử lý`);
    }

    // updateMany lọc kèm đúng trạng thái kỳ vọng + so count, thay vì vòng lặp update() không điều
    // kiện: chặn race với 1 yêu cầu khác vừa ghi đè status của 1/nhiều item này đúng lúc request
    // này đang chạy (VD sendBatchToBoss() gửi tiếp 1 item sang Sếp), tránh xoá PI mà kéo nhầm 1
    // item không còn ở WAITING_QLSX ra theo.
    const itemIds = pi.items.map((item) => item.id);
    const decidedAt = new Date();
    const transitions: { before: PIItemWithRefs; after: PIItemWithRefs }[] = pi.items.map(
      (item) => ({
        before: item,
        after: {
          ...item,
          productionInvoiceId: null,
          prodApprovalStatus: ProdApprovalStatus.REJECTED,
          rejectReason: reason,
          decidedAt,
          decidedById: actorUserId,
        },
      }),
    );
    const imported = await this.isCutImportMode(workshopIdOfItems(pi.items));
    let returnedCuts: ReturnedImport[] = [];
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.productionInvoiceItem.updateMany({
        where: { id: { in: itemIds }, prodApprovalStatus: ProdApprovalStatus.WAITING_QLSX },
        data: {
          productionInvoiceId: null,
          prodApprovalStatus: ProdApprovalStatus.REJECTED,
          rejectReason: reason,
          decidedAt,
          decidedById: actorUserId,
        },
      });
      if (count !== itemIds.length) {
        throw new ConflictException(
          `${pi.code} đã bị 1 yêu cầu khác xử lý một phần trong lúc QLSX từ chối cả phiếu - không ghi đè`,
        );
      }
      returnedCuts = await this.cuttingProposalsService.releaseForInvoice(tx, pi.id, {
        reason: `QLSX từ chối: ${reason}`,
        actorUserId,
      });
      await tx.productionInvoice.delete({ where: { id: pi.id } });
    });
    await this.cuttingProposalsService.notifyImportsReturned(returnedCuts);
    for (const t of transitions) {
      await this.auditItemApprovalTransition(t.before, t.after);
    }

    // Đòi MỌI item đang WAITING_QLSX mới cho xoá cả phiếu (guard ở đầu hàm) nên hàng đợi "chờ
    // QLSX" của PI này luôn về 0 sau bước này - resolve() không điều kiện, khác rejectItemByQlsx().
    await this.resolvePiNotifications('PRODUCTION_INVOICE', pi.id, ['PI_SENT_TO_QLSX']);
    await this.notifyPi(
      'PI_REJECTED_BY_QLSX',
      pi.id,
      {
        // 05/12 (E05): lệnh đã bị xoá nên tin không tra được số LSX - truyền sẵn số LSX; link vẫn dùng mã PI thật.
        piCode: lenhDisplayCode(pi, pi.items),
        piRawCode: pi.code,
        count: itemIds.length,
        reason,
        ...(imported && { imported }),
      },
      undefined,
      actorUserId,
    );
    this.publishRealtime('PRODUCTION_INVOICE', pi.id, 'REJECTED', actorUserId);

    return { movedItemIds: pi.items.map((i) => i.id.toString()) };
  }

  /**
   * Sếp từ chối 1 SKU cắt riêng - SKU quay về cho KHSX sửa thời hạn và gửi lại từ đầu, ĐỒNG THỜI
   * trả về đúng trạng thái "chưa gom" (productionInvoiceId=null) như lúc Sales mới tạo - để nó
   * hiện lại được ở "Tối ưu cắt sắt" (bộ lọc ở đó chỉ hiện SKU thực sự chưa có PI nào, xem
   * loadBatchContext()). PI cắt riêng chỉ tồn tại để chứa đúng 1 SKU (xem claimSolo()) - hết SKU
   * thì xoá theo, không để lại PI rỗng mồ côi. Mirror đúng cách rejectBatch() đã xử lý cho đợt
   * gộp (2026-08-24, thống nhất 2 đường "Sếp từ chối" theo đúng yêu cầu nghiệp vụ).
   */
  async rejectItem(
    piId: string,
    itemId: string,
    reason: string,
    actorUserId: string,
  ): Promise<ProductionInvoiceItemResponseDto> {
    const pi = await this.findOneOrThrow(piId);
    this.assertNotMergedForSingleReject(pi, 'rejectBatch');
    const item = await this.findItemOrThrow(pi.id, itemId);
    this.assertItemStatus(item, ProdApprovalStatus.WAITING_BOSS);
    const imported = await this.isCutImportMode(workshopIdOfItems(pi.items));

    const data = {
      productionInvoiceId: null,
      prodApprovalStatus: ProdApprovalStatus.REJECTED,
      rejectReason: reason,
      decidedAt: new Date(),
      decidedById: actorUserId,
    };
    let returnedCuts: ReturnedImport[] = [];
    const updated = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.productionInvoiceItem.updateMany({
        where: { id: item.id, prodApprovalStatus: ProdApprovalStatus.WAITING_BOSS },
        data,
      });
      if (count === 0) {
        throw new ConflictException(
          `SKU ${item.mfgProduct.factoryCode} đã được xử lý bởi 1 yêu cầu khác trong lúc Sếp từ chối - không ghi đè`,
        );
      }
      // Việc 7 (gói màn Sếp): lịch sử "Giám đốc đã từ chối" ghi TRONG transaction - mã lệnh + SKU chụp từ dữ liệu đã đọc
      // trước khi lệnh có thể bị xoá ngay bên dưới (hết SKU thì xoá PI). Ghi lỗi thì cả lần từ chối bị huỷ.
      await recordBossRejection(tx, {
        kind: 'LENH',
        productionInvoiceItemIds: [item.id],
        lenhDisplayCode: lenhDisplayCode(pi, pi.items),
        skus: [this.toBossRejectionSku(item)],
        reason,
        rejectedById: actorUserId,
        rejectedAt: data.decidedAt,
      });
      const remaining = await tx.productionInvoiceItem.count({
        where: { productionInvoiceId: pi.id },
      });
      if (remaining === 0) {
        // Phương án cắt tính trước (nếu có) trỏ FK vào PI - gỡ ra (SUPERSEDED) trước khi xoá PI.
        returnedCuts = await this.cuttingProposalsService.releaseForInvoice(tx, pi.id, {
          reason: `Sếp từ chối: ${reason}`,
          actorUserId,
        });
        await tx.productionInvoice.delete({ where: { id: pi.id } });
      }
      return { ...item, ...data };
    });
    await this.cuttingProposalsService.notifyImportsReturned(returnedCuts);
    await this.auditItemApprovalTransition(item, updated);
    const stillWaitingBoss = pi.items.some(
      (it) => it.id !== item.id && it.prodApprovalStatus === ProdApprovalStatus.WAITING_BOSS,
    );
    if (!stillWaitingBoss) {
      await this.resolvePiNotifications('PRODUCTION_INVOICE', pi.id, ['PI_SENT_TO_BOSS']);
    }
    await this.notifyPi(
      'PI_REJECTED_BY_BOSS',
      pi.id,
      {
        // 05/12 (E05): lệnh đã bị xoá nên tin không tra được số LSX - truyền sẵn số LSX; link vẫn dùng mã PI thật.
        piCode: lenhDisplayCode(pi, pi.items),
        piRawCode: pi.code,
        count: 1,
        reason,
        ...(imported && { imported }),
      },
      undefined,
      actorUserId,
    );
    this.publishRealtime('PRODUCTION_INVOICE', pi.id, 'REJECTED', actorUserId);
    return this.toItemResponseDto(updated);
  }

  // ─── Sếp duyệt/từ chối CẢ PI gộp ────────────────────────────────────────────

  /**
   * Sếp duyệt cả cụm gộp một lần. KHÔNG duyệt lẻ từng SKU được ở đây vì cả nhóm nằm chung một cây
   * sắt: duyệt một nửa nhóm thì phương án cắt của nửa còn lại không còn đúng nữa.
   *
   * Khác approveItem() ở đúng một điểm cốt lõi: solver chạy MỘT LẦN cho cả nhóm
   * (requestForInvoice) thay vì mỗi SKU một lần - đó chính là chỗ tiết kiệm sắt, tách ra tính
   * riêng là mất sạch phần lợi của việc gộp.
   */
  async approveBatch(piId: string, actorUserId: string): Promise<ProductionInvoiceResponseDto> {
    const pi = await this.assertMergedPi(piId);
    for (const item of pi.items) {
      this.assertItemStatus(item, ProdApprovalStatus.WAITING_BOSS);
    }
    // 13/11/2026: lệnh vừa đổi xưởng - chờ KHSX "Đã kiểm" phương án cắt rồi mới duyệt (kiểm trước
    // mọi tác dụng phụ).
    this.assertNoCuttingRecheckPending(pi);
    // Luồng "Solve trước → tạo PI" (2026-09-30) - xem approveItem(): có phương án tính sẵn thì kiểm
    // nó còn đúng (thay cho kiểm BOM từng SKU) và duyệt ĐÚNG số đó, không chạy solver lại.
    const preSolved = await this.cuttingProposalsService.findPreSolvedForInvoice(pi.id);
    let pinnedRevisions: Map<bigint, bigint> | undefined;
    if (preSolved) {
      if (preSolved.status !== CuttingProposalStatus.DRAFT) {
        throw new ConflictException(
          `Phương án cắt ${preSolved.id} của ${pi.code} đã ở trạng thái ${preSolved.status} - không duyệt lại được`,
        );
      }
      pinnedRevisions = (
        await this.cuttingProposalsService.assertReadyForApproval(preSolved.id, pi.id)
      ).revisionByItemId;
    } else {
      // Kiểm BOM của MỌI SKU trước khi ghi bất cứ thứ gì: thiếu BOM 1 SKU là cả nhóm không cắt chung
      // được, dừng sớm với 409 rõ ràng còn hơn duyệt được nửa nhóm rồi kẹt.
      for (const item of pi.items) {
        await this.productionOrdersService.assertActiveBomRevisionExists(item.mfgProductId);
      }
    }
    // Loại dây/nệm của MỌI dòng phải khớp bản định mức sẽ ghim - dừng sớm nếu 1 dòng sai lệch.
    for (const item of pi.items) {
      await this.productionOrdersService.assertChoiceMatchesRevision(
        item.mfgProductId,
        pinnedRevisions?.get(item.id),
        item,
        `Dòng ${item.id} của ${pi.code}`,
      );
    }

    // updateMany PHẢI lọc kèm đúng trạng thái kỳ vọng (WAITING_BOSS) + so count, cùng idiom
    // approveItem()/rejectItem() - trước đây ghi vô điều kiện theo productionInvoiceId, không có
    // gì chặn rejectBatch() ghi đè ngược lại đồng thời trên cùng PI (2 request "duyệt cả cụm" /
    // "từ chối cả cụm" race nhau): request nào commit trước thắng, request thua khớp 0 dòng
    // (status đã đổi) và ConflictException - không còn ca ProductionOrder mồ côi (duyệt xong rồi
    // bị từ chối ghi đè ngay sau, hoặc ngược lại).
    const itemIds = pi.items.map((item) => item.id);
    const decidedAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      // Rà soát 18/12 mục 3: cổng đoạn dư + cây lẻ có khoá, cùng transaction ghi APPROVED.
      if (preSolved) {
        await this.cuttingProposalsService.assertPreSolvedSegmentsInTx(tx, preSolved.id);
        await this.cuttingProposalsService.assertPreSolvedOddBarsInTx(tx, preSolved.id, pi.id);
      }
      const { count } = await tx.productionInvoiceItem.updateMany({
        where: { id: { in: itemIds }, prodApprovalStatus: ProdApprovalStatus.WAITING_BOSS },
        data: {
          prodApprovalStatus: ProdApprovalStatus.APPROVED,
          decidedAt,
          decidedById: actorUserId,
        },
      });
      if (count !== itemIds.length) {
        throw new ConflictException(
          `${pi.code} đã bị 1 yêu cầu khác xử lý (duyệt/từ chối) một phần trong lúc Sếp duyệt cả cụm - không ghi đè`,
        );
      }
    });
    // updateMany() không trả lại từng dòng như update() - tự dựng "after" từ "before" đã có sẵn
    // trong pi.items thay vì đọc lại DB, vì đúng 3 field vừa ghi đã biết trước giá trị.
    for (const item of pi.items) {
      await this.auditItemApprovalTransition(item, {
        ...item,
        prodApprovalStatus: ProdApprovalStatus.APPROVED,
        decidedAt,
        decidedById: actorUserId,
      });
    }

    for (const item of pi.items) {
      try {
        await this.productionOrdersService.createFromApproval(
          item.id,
          item.mfgProductId,
          item.quantity,
          pinnedRevisions?.get(item.id),
        );
      } catch (error) {
        this.logger.error(
          `ProductionOrder creation failed unexpectedly for PI item ${item.id} despite BOM check: ${(error as Error).message}`,
        );
        await this.notifyPi(
          'PI_PRODUCTION_ORDER_FAILED',
          item.id,
          { piCode: pi.code, count: 1, errorMessage: (error as Error).message },
          undefined,
          actorUserId,
        );
      }
    }

    await this.prisma.productionInvoice.update({
      where: { id: pi.id },
      data: { status: ProductionInvoiceStatus.PRODUCING },
    });

    // assertMergedPi() + assertItemStatus() ở đầu hàm đòi MỌI item đang WAITING_BOSS mới cho duyệt
    // cả cụm - hàng đợi "chờ Sếp" của PI này luôn về 0 sau bước này, resolve() không điều kiện.
    await this.resolvePiNotifications('PRODUCTION_INVOICE', pi.id, ['PI_SENT_TO_BOSS']);
    await this.notifyPi(
      'PI_APPROVED_BY_BOSS',
      pi.id,
      { piCode: pi.code, count: pi.items.length },
      undefined,
      actorUserId,
    );

    this.publishRealtime('PRODUCTION_INVOICE', pi.id, 'APPROVED', actorUserId);

    // Best-effort như trigger đơn lẻ: không được phép làm hỏng việc duyệt đã ghi ở trên. Cùng
    // idiom approveItem() (2026-08-24) - 2 trigger mua VTTP/tiêu hao dồn vào onComplete, chỉ chạy
    // SAU khi đề xuất mua sắt của cả cụm gộp tính xong. Trước đây PI gộp KHÔNG có 2 trigger này
    // (chỉ trigger sắt) - người mua hàng phụ trách VTTP/tiêu hao không bao giờ thấy đề xuất nào
    // cho PI gộp dù SKU đã duyệt và có định mức thật.
    if (preSolved) {
      await this.finalizePreSolvedProposal(pi.id, preSolved.id, `merged PI ${pi.id}`, actorUserId);
      return this.toResponseDto(await this.findOneOrThrow(piId));
    }
    try {
      if ((await this.cutSourceOfInvoice(pi)) === CutPlanSource.IMPORT) {
        await this.markCutReimport(pi.id, 'Lệnh đã duyệt nhưng chưa có bảng cắt');
        await this.afterApprovalSteelSettled(pi.id, `merged PI ${pi.id}`);
      } else {
        await this.cuttingProposalsService.requestForInvoice(pi.id, {
          requestedById: actorUserId,
          onComplete: () => this.afterApprovalSteelSettled(pi.id, `merged PI ${pi.id}`),
        });
      }
    } catch (error) {
      this.logger.error(
        `Auto cutting-proposal trigger failed for merged PI ${pi.id}: ${(error as Error).message}`,
      );
    }

    return this.toResponseDto(await this.findOneOrThrow(piId));
  }

  /**
   * Sếp từ chối cả cụm gộp: PI gộp bị XOÁ HẲN, từng SKU trả về đúng trạng thái "chưa gom"
   * (productionInvoiceId=null) kèm lý do, rồi xuất hiện lại ở màn "Tối ưu cắt sắt" để KHSX gộp tổ
   * hợp khác (yêu cầu Sếp 2026-08-14). Trước đây (tới 2026-08-24) gán tạm mỗi SKU vào 1 "PI nhà"
   * mới tạo ngầm cho đúng đơn hàng gốc - đổi sang null thẳng vì bộ lọc "Tối ưu cắt sắt" giờ chỉ
   * hiện SKU thực sự chưa có PI nào (xem loadBatchContext() bên cutting-proposals.service.ts) -
   * giữ "PI nhà" sẽ khiến SKU bị PI mồ côi che mất, không hiện lại được.
   */
  async rejectBatch(
    piId: string,
    reason: string,
    actorUserId: string,
  ): Promise<{ movedItemIds: string[] }> {
    const pi = await this.assertMergedPi(piId);
    // Đã duyệt = đã sinh ProductionOrder/PlanForm trỏ vào PI này; xoá PI sẽ để lại rác treo.
    const approved = pi.items.filter((i) => i.prodApprovalStatus === ProdApprovalStatus.APPROVED);
    if (approved.length > 0) {
      throw new ConflictException(
        `Đợt gộp ${pi.code} đã có SKU được duyệt (${approved.map((i) => i.id).join(', ')}) - không xoá được nữa`,
      );
    }

    // auditItemApprovalTransition ghi qua this.prisma (ngoài transaction, chủ đích best-effort như
    // 5 chỗ gọi còn lại) - gom cặp before/after trong lúc chạy transaction, CHỈ ghi audit sau khi
    // transaction commit thành công, tránh để lại audit log mồ côi nếu rollback giữa chừng (VD SKU
    // sau trong vòng lặp lỗi).
    //
    // updateMany lọc kèm đúng trạng thái kỳ vọng (WAITING_BOSS - trạng thái DUY NHẤT hợp lệ cho
    // item còn gắn PI gộp chưa xử lý, xem assertMergedPi) + so count, cùng idiom
    // approveItem()/rejectItem(): trước đây vòng lặp gọi update() KHÔNG ĐIỀU KIỆN theo id - không
    // chặn được approveBatch() ghi APPROVED xong (kèm tạo ProductionOrder thật) đúng lúc request
    // này đang chạy: update() vẫn ghi đè thành REJECTED + xoá PI, để lại ProductionOrder mồ côi
    // trỏ vào 1 item đã REJECTED. Request nào commit trước thắng, request thua khớp 0 dòng và
    // rollback toàn bộ (kể cả xoá PI bên dưới).
    const itemIds = pi.items.map((item) => item.id);
    const decidedAt = new Date();
    const transitions: { before: PIItemWithRefs; after: PIItemWithRefs }[] = pi.items.map(
      (item) => ({
        before: item,
        after: {
          ...item,
          productionInvoiceId: null,
          prodApprovalStatus: ProdApprovalStatus.REJECTED,
          rejectReason: reason,
          decidedAt,
          decidedById: actorUserId,
        },
      }),
    );
    const imported = await this.isCutImportMode(workshopIdOfItems(pi.items));
    let returnedCuts: ReturnedImport[] = [];
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.productionInvoiceItem.updateMany({
        where: { id: { in: itemIds }, prodApprovalStatus: ProdApprovalStatus.WAITING_BOSS },
        data: {
          productionInvoiceId: null,
          prodApprovalStatus: ProdApprovalStatus.REJECTED,
          rejectReason: reason,
          decidedAt,
          decidedById: actorUserId,
        },
      });
      if (count !== itemIds.length) {
        throw new ConflictException(
          `${pi.code} đã bị 1 yêu cầu khác xử lý (duyệt/từ chối) một phần trong lúc Sếp từ chối cả cụm - không ghi đè`,
        );
      }
      // Việc 7 (gói màn Sếp): 1 dòng lịch sử cho cả đợt gộp, chụp mã lệnh ("LSX-A + LSX-B") + các SKU trước khi xoá PI.
      await recordBossRejection(tx, {
        kind: 'LENH',
        productionInvoiceItemIds: itemIds,
        lenhDisplayCode: lenhDisplayCode(pi, pi.items),
        skus: pi.items.map((it) => this.toBossRejectionSku(it)),
        reason,
        rejectedById: actorUserId,
        rejectedAt: decidedAt,
      });
      returnedCuts = await this.cuttingProposalsService.releaseForInvoice(tx, pi.id, {
        reason: `Sếp từ chối: ${reason}`,
        actorUserId,
      });
      await tx.productionInvoice.delete({ where: { id: pi.id } });
    });
    await this.cuttingProposalsService.notifyImportsReturned(returnedCuts);
    for (const t of transitions) {
      await this.auditItemApprovalTransition(t.before, t.after);
    }

    // updateMany ở trên đòi MỌI item đang WAITING_BOSS mới cho từ chối cả cụm - hàng đợi "chờ Sếp"
    // của PI này luôn về 0 sau bước này, resolve() không điều kiện.
    await this.resolvePiNotifications('PRODUCTION_INVOICE', pi.id, ['PI_SENT_TO_BOSS']);
    await this.notifyPi(
      'PI_REJECTED_BY_BOSS',
      pi.id,
      {
        // 05/12 (E05): lệnh đã bị xoá nên tin không tra được số LSX - truyền sẵn số LSX; link vẫn dùng mã PI thật.
        piCode: lenhDisplayCode(pi, pi.items),
        piRawCode: pi.code,
        count: itemIds.length,
        reason,
        ...(imported && { imported }),
      },
      undefined,
      actorUserId,
    );
    this.publishRealtime('PRODUCTION_INVOICE', pi.id, 'REJECTED', actorUserId);

    return { movedItemIds: pi.items.map((i) => i.id.toString()) };
  }

  /** Ảnh chụp 1 SKU cho lịch sử Giám đốc từ chối (việc 7): mã, tên, số lượng, PO, khách. */
  private toBossRejectionSku(item: PIItemWithRefs): {
    skuCode: string;
    skuName: string;
    quantity: number | null;
    poCode: string | null;
    customerName: string | null;
  } {
    return {
      skuCode: item.mfgProduct.factoryCode,
      skuName: item.mfgProduct.name,
      quantity: item.quantity ?? null,
      poCode: item.salesOrder?.orderCode ?? null,
      customerName: item.salesOrder?.customer?.name ?? null,
    };
  }

  /**
   * L3 16/11: PI gộp từ chối CẢ CỤM (cùng lý do không duyệt lẻ được - xem approveItem): rút 1 SKU ra thì phương án cắt chung
   * của PI vẫn tính cả SKU đó, các SKU còn lại sai số cây. FE vốn chỉ gọi route cả cụm cho PI gộp; chặn route lẻ cho khớp.
   */
  private assertNotMergedForSingleReject(pi: PIWithRefs, batchMethod: string): void {
    if (pi.isMerged) {
      throw new ConflictException(
        `${pi.code} là đợt gộp - phải từ chối CẢ CỤM một lần (cả nhóm nằm chung một cây sắt, không rút lẻ 1 SKU được), xem ${batchMethod}`,
      );
    }
  }

  private async assertMergedPi(piId: string): Promise<PIWithRefs> {
    const pi = await this.findOneOrThrow(piId);
    if (!pi.isMerged) {
      throw new ConflictException(
        `${pi.code} không phải đợt gộp - PI thường duyệt/từ chối theo từng SKU (xem approveItem/rejectItem)`,
      );
    }
    if (pi.items.length === 0) {
      throw new ConflictException(`Đợt gộp ${pi.code} không còn SKU nào`);
    }
    return pi;
  }

  // ─── Chuyền kiểm (TRANSFER_CHECK) - xem comment model TransferCheckResult ───

  /**
   * Danh sách mảnh cần kiểm cho 1 item + tiến độ đã kiểm - mirror mockPieces()/pieceState ở
   * KhoChuyenKiemPage.tsx, toàn bộ số liệu đều thật (totalQty suy từ BOM đã ghim ở
   * ProductionOrder, checkedQty/defectCount SUM từ TransferCheckResult, readyQty SUM từ
   * WeavingReceipt - xem WeavingIssuesModule, M2 "Phân bổ/nhận hàng đan" đóng gap này 2026-08-11).
   */
  async listTransferCheckPieces(
    piId: string,
    itemId: string,
  ): Promise<TransferCheckPieceResponseDto[]> {
    const pi = await this.findOneOrThrow(piId);
    const item = await this.findItemOrThrow(pi.id, itemId);
    const productionOrder = await this.findProductionOrderOrThrow(
      item.id,
      item.mfgProduct.factoryCode,
    );

    const [bomPieces, results, receiptSums, transferSums, wovenInSums, kcsDefects] =
      await Promise.all([
        this.prisma.bomPiece.findMany({
          where: { bomRevisionId: productionOrder.bomRevisionId },
          include: { piece: true },
        }),
        this.prisma.transferCheckResult.findMany({
          where: { productionInvoiceItemId: item.id },
          include: { defects: true },
        }),
        // Nguồn thật cho readyQty - SUM WeavingReceipt.qty theo mảnh, mọi điểm đan cộng lại (đúng
        // cách hàm này không phân biệt điểm đan). Xem WeavingIssuesModule.
        this.prisma.weavingReceipt.groupBy({
          by: ['pieceId'],
          where: { productionOrderId: productionOrder.id },
          _sum: { qty: true },
        }),
        // Mảnh không đan (Pat, Chân nhôm...) về kho qua phiếu chuyển kho nội bộ đã xác nhận.
        this.prisma.warehouseTransferPieceItem.groupBy({
          by: ['pieceId'],
          where: {
            productionOrderId: productionOrder.id,
            transfer: { status: TransferStatus.CONFIRMED, ...PIECE_TRANSFER_LEAVES_FRAME },
          },
          _sum: { quantity: true },
        }),
        // Huỷ lệnh đợt 2 - Q6: khung đã đan chuyển từ SKU đã huỷ sang SKU này coi như đã nhận đan.
        this.prisma.cancelledGoodsTransfer.groupBy({
          by: ['pieceId'],
          // Nghiệp vụ 26/11 câu 1: khung lấy khác kho chỉ đếm khi thủ kho nơi nhận đã xác nhận.
          where: {
            targetItemId: item.id,
            kind: CancelledGoodsKind.WOVEN,
            ...WOVEN_TRANSFER_RECEIVED,
          },
          _sum: { qty: true },
        }),
        // Gói 1 (08/12/2026): mảnh lỗi KCS chuyền kiểm ghi ở màn riêng (dòng chưa huỷ).
        this.prisma.transferCheckKcsDefect.groupBy({
          by: ['pieceId'],
          where: { productionInvoiceItemId: item.id, cancelledAt: null },
          _sum: { qty: true },
        }),
      ]);
    const kcsByPiece = new Map(kcsDefects.map((d) => [d.pieceId.toString(), d._sum.qty ?? 0]));
    // Hàng gỗ/sofa (12/12/2026, quản lý câu 6a): "Hiện có" chặn theo số bộ lắp xong.
    const hasWood = bomPieces.some((bp) => bp.needsGo);
    const assembledSets = hasWood
      ? ((await loadAssembledSetsByItem(this.prisma, [item.id])).get(item.id.toString()) ?? 0)
      : 0;

    const receivedByPiece = new Map<string, number>(
      receiptSums.map((r) => [r.pieceId.toString(), r._sum.qty ?? 0]),
    );
    for (const w of wovenInSums) {
      if (w.pieceId == null) continue;
      const k = w.pieceId.toString();
      receivedByPiece.set(k, (receivedByPiece.get(k) ?? 0) + (w._sum.qty ?? 0));
    }
    const transferredByPiece = new Map<string, number>(
      transferSums.map((r) => [r.pieceId.toString(), r._sum.quantity ?? 0]),
    );

    return bomPieces.map((bp) => {
      const pieceResults = results.filter((r) => r.pieceId === bp.pieceId);
      return new TransferCheckPieceResponseDto({
        pieceId: bp.pieceId.toString(),
        pieceName: bp.piece.name,
        totalQty: bp.qtyPerUnit * productionOrder.quantity,
        readyQty: capReadyByAssembly(
          (bp.isWoven ? receivedByPiece : transferredByPiece).get(bp.pieceId.toString()) ?? 0,
          assemblyReadyCap(hasWood, assembledSets, bp.qtyPerUnit),
        ),
        checkedQty: pieceResults.reduce((sum, r) => sum + r.checkedQty, 0),
        defectCount:
          pieceResults.reduce((sum, r) => sum + r.defects.length, 0) +
          (kcsByPiece.get(bp.pieceId.toString()) ?? 0),
        kcsDefectQty: kcsByPiece.get(bp.pieceId.toString()) ?? 0,
        isWoven: bp.isWoven,
      });
    });
  }

  /**
   * Gộp nhiều ProductionInvoiceItem 1 lần - "Bảng thống kê" (ThongKePagePlan.tsx) tải tiến độ
   * Chuyền kiểm cho nhiều SKU cùng lúc. ProductionOrder có quan hệ 1-1 với
   * productionInvoiceItemId nên chỉ cần itemId (không cần piId riêng như bản đơn) để tra ra đúng
   * order - item nào chưa có ProductionOrder (chưa duyệt) thì trả mảng rỗng thay vì lỗi 409 như
   * bản đơn (khớp cách buildOrderRow FE đã tự coi "chưa có gì" là an toàn).
   */
  async listTransferCheckPiecesBatch(
    itemIds: string[],
  ): Promise<Record<string, TransferCheckPieceResponseDto[]>> {
    const result: Record<string, TransferCheckPieceResponseDto[]> = {};
    for (const id of itemIds) result[id] = [];
    if (itemIds.length === 0) return result;

    const itemBigIds = itemIds.map((id) => parseBigIntId(id));
    const orders = await this.prisma.productionOrder.findMany({
      where: { productionInvoiceItemId: { in: itemBigIds } },
    });
    if (orders.length === 0) return result;
    const orderByItemId = new Map(orders.map((o) => [o.productionInvoiceItemId.toString(), o]));
    const revisionIds = [...new Set(orders.map((o) => o.bomRevisionId))];
    const orderIds = orders.map((o) => o.id);

    const [bomPieces, results, receiptSums, transferSums, wovenInSums, kcsDefects] =
      await Promise.all([
        this.prisma.bomPiece.findMany({
          where: { bomRevisionId: { in: revisionIds } },
          include: { piece: true },
        }),
        this.prisma.transferCheckResult.findMany({
          where: { productionInvoiceItemId: { in: itemBigIds } },
          include: { defects: true },
        }),
        // Nhóm theo CẢ pieceId lẫn productionOrderId - khác bản đơn (1 order/lần nên chỉ cần
        // pieceId) vì ở đây nhiều order trộn chung 1 query.
        this.prisma.weavingReceipt.groupBy({
          by: ['pieceId', 'productionOrderId'],
          where: { productionOrderId: { in: orderIds } },
          _sum: { qty: true },
        }),
        this.prisma.warehouseTransferPieceItem.groupBy({
          by: ['pieceId', 'productionOrderId'],
          where: {
            productionOrderId: { in: orderIds },
            transfer: { status: TransferStatus.CONFIRMED, ...PIECE_TRANSFER_LEAVES_FRAME },
          },
          _sum: { quantity: true },
        }),
        // Huỷ lệnh đợt 2 - Q6: khung đã đan chuyển từ SKU đã huỷ sang.
        this.prisma.cancelledGoodsTransfer.groupBy({
          by: ['pieceId', 'targetItemId'],
          where: {
            targetItemId: { in: itemBigIds },
            kind: CancelledGoodsKind.WOVEN,
            ...WOVEN_TRANSFER_RECEIVED,
          },
          _sum: { qty: true },
        }),
        this.prisma.transferCheckKcsDefect.groupBy({
          by: ['productionInvoiceItemId', 'pieceId'],
          where: { productionInvoiceItemId: { in: itemBigIds }, cancelledAt: null },
          _sum: { qty: true },
        }),
      ]);
    // Hàng gỗ/sofa (12/12/2026): "Hiện có" chặn theo số bộ lắp xong.
    const woodRevisionIds = new Set(
      bomPieces.filter((bp) => bp.needsGo).map((bp) => bp.bomRevisionId.toString()),
    );
    const setsByItem = woodRevisionIds.size
      ? await loadAssembledSetsByItem(
          this.prisma,
          orders
            .filter((o) => woodRevisionIds.has(o.bomRevisionId.toString()))
            .map((o) => o.productionInvoiceItemId),
        )
      : new Map<string, number>();
    const kcsByItemPiece = new Map(
      kcsDefects.map((d) => [`${d.productionInvoiceItemId}:${d.pieceId}`, d._sum.qty ?? 0]),
    );

    const bomPiecesByRevision = new Map<string, typeof bomPieces>();
    for (const bp of bomPieces) {
      const key = bp.bomRevisionId.toString();
      const arr = bomPiecesByRevision.get(key);
      if (arr) arr.push(bp);
      else bomPiecesByRevision.set(key, [bp]);
    }
    const receivedByOrderPiece = new Map<string, number>();
    for (const r of receiptSums) {
      receivedByOrderPiece.set(`${r.productionOrderId}:${r.pieceId}`, r._sum.qty ?? 0);
    }
    for (const w of wovenInSums) {
      const order = orderByItemId.get(w.targetItemId.toString());
      if (!order || w.pieceId == null) continue;
      const k = `${order.id}:${w.pieceId}`;
      receivedByOrderPiece.set(k, (receivedByOrderPiece.get(k) ?? 0) + (w._sum.qty ?? 0));
    }
    const transferredByOrderPiece = new Map<string, number>();
    for (const r of transferSums) {
      transferredByOrderPiece.set(`${r.productionOrderId}:${r.pieceId}`, r._sum.quantity ?? 0);
    }

    for (const itemId of itemIds) {
      const order = orderByItemId.get(itemId);
      if (!order) continue;
      const bomPiecesForOrder = bomPiecesByRevision.get(order.bomRevisionId.toString()) ?? [];
      const itemResults = results.filter(
        (r) => r.productionInvoiceItemId === order.productionInvoiceItemId,
      );
      result[itemId] = bomPiecesForOrder.map((bp) => {
        const pieceResults = itemResults.filter((r) => r.pieceId === bp.pieceId);
        return new TransferCheckPieceResponseDto({
          pieceId: bp.pieceId.toString(),
          pieceName: bp.piece.name,
          totalQty: bp.qtyPerUnit * order.quantity,
          readyQty: capReadyByAssembly(
            (bp.isWoven ? receivedByOrderPiece : transferredByOrderPiece).get(
              `${order.id}:${bp.pieceId}`,
            ) ?? 0,
            assemblyReadyCap(
              woodRevisionIds.has(order.bomRevisionId.toString()),
              setsByItem.get(order.productionInvoiceItemId.toString()) ?? 0,
              bp.qtyPerUnit,
            ),
          ),
          checkedQty: pieceResults.reduce((sum, r) => sum + r.checkedQty, 0),
          defectCount:
            pieceResults.reduce((sum, r) => sum + r.defects.length, 0) +
            (kcsByItemPiece.get(`${order.productionInvoiceItemId}:${bp.pieceId}`) ?? 0),
          kcsDefectQty: kcsByItemPiece.get(`${order.productionInvoiceItemId}:${bp.pieceId}`) ?? 0,
          isWoven: bp.isWoven,
        });
      });
    }
    return result;
  }

  /**
   * Ghi 1 lần kiểm cho 1 mảnh - luôn tạo dòng MỚI (không update dòng cũ), nên nhiều lần kiểm
   * cùng 1 mảnh gọi gần như đồng thời chỉ đơn giản chèn nhiều dòng độc lập, không có khoảng hở
   * đọc-rồi-ghi để lost-update như shippedQty cũ (xem SalesOrdersService.shipItem).
   */
  async recordTransferCheck(
    piId: string,
    itemId: string,
    dto: RecordTransferCheckDto,
    actorUserId: string,
    actor: FgKeeperActor,
  ): Promise<TransferCheckPieceResponseDto> {
    assertManualCkDgAllowed('chuyền kiểm');
    const pi = await this.findOneOrThrow(piId);
    const item = await this.findItemOrThrow(pi.id, itemId);
    await this.assertFgKeeper(actor, item, 'ghi chuyền kiểm');
    // CK / ĐG ghi tên (09/12/2026, K4): kiểm người làm SAU quyền nhập; công tắc kho đọc ngoài transaction.
    const workerId = await resolveFgEntryWorker(this.prisma, {
      workerId: dto.workerId,
      kind: 'TRANSFER_CHECK',
      warehouseCode: item.warehouseCode,
    });
    const productionOrder = await this.findProductionOrderOrThrow(
      item.id,
      item.mfgProduct.factoryCode,
    );
    // Lỗi 6 (nghiệp vụ báo 28/11): kiểm SKU đã huỷ TRƯỚC - lệnh huỷ hết thì không còn SKU nào "Bắt đầu", trước báo nhầm câu đó.
    await assertItemNotCancelled(this.prisma, item.id, 'ghi nhận chuyền kiểm');
    await assertPiHasActiveFloor(this.prisma, pi.id, 'ghi nhận chuyền kiểm');
    await assertItemSkuRunning(this.prisma, item.id); // 18/12/2026: chặn theo SKU
    const pieceBigId = parseBigIntId(dto.pieceId);

    const bomPiece = await this.prisma.bomPiece.findUnique({
      where: {
        bomRevisionId_pieceId: {
          bomRevisionId: productionOrder.bomRevisionId,
          pieceId: pieceBigId,
        },
      },
    });
    if (!bomPiece) {
      const piece = await this.prisma.piece.findUnique({
        where: { id: pieceBigId },
        select: { name: true },
      });
      throw new NotFoundException(
        `Mảnh ${piece?.name ?? 'này'} không thuộc định mức (BOM) của SKU ${item.mfgProduct.factoryCode}`,
      );
    }

    // Chỉ được kiểm tối đa bằng số "Hiện có": mảnh có đan = đã nhập đan về, mảnh không đan = đã
    // nhập nội bộ (phiếu chuyển kho CONFIRMED).
    // L4 16/11: đọc tổng + ghi trong 1 transaction dưới khoá (SKU, mảnh) - 2 người báo cùng lúc không còn cùng thấy
    // "còn đủ" rồi cùng ghi vượt số hiện có.
    const created = await this.prisma.$transaction(async (tx) => {
      await lockBusinessKey(tx, `transfer-check:${item.id}:${pieceBigId}`);
      // Rà soát 19/12: kiểm lại SKU đang chạy dưới khoá dòng lệnh - QLSX bấm "Tạm dừng" đúng lúc ghi thì không lọt.
      await assertOrderSkuRunningLocked(tx, productionOrder.id);
      const [rawReceived, checked, assemblyCap] = await Promise.all([
        bomPiece.isWoven
          ? Promise.all([
              tx.weavingReceipt.aggregate({
                where: { productionOrderId: productionOrder.id, pieceId: pieceBigId },
                _sum: { qty: true },
              }),
              // Huỷ lệnh đợt 2 - Q6: khung đã đan chuyển từ SKU đã huỷ sang.
              tx.cancelledGoodsTransfer.aggregate({
                where: {
                  targetItemId: item.id,
                  pieceId: pieceBigId,
                  kind: CancelledGoodsKind.WOVEN,
                  ...WOVEN_TRANSFER_RECEIVED,
                },
                _sum: { qty: true },
              }),
            ]).then(([r, t]) => (r._sum.qty ?? 0) + (t._sum.qty ?? 0))
          : tx.warehouseTransferPieceItem
              .aggregate({
                where: {
                  productionOrderId: productionOrder.id,
                  pieceId: pieceBigId,
                  transfer: { status: TransferStatus.CONFIRMED, ...PIECE_TRANSFER_LEAVES_FRAME },
                },
                _sum: { quantity: true },
              })
              .then((r) => r._sum.quantity ?? 0),
        tx.transferCheckResult.aggregate({
          where: { productionInvoiceItemId: item.id, pieceId: pieceBigId },
          _sum: { checkedQty: true },
        }),
        // Hàng gỗ/sofa (12/12/2026, quản lý câu 6a): lắp xong mới sang chuyền kiểm.
        loadAssemblyPieceCap(tx, {
          itemId: item.id,
          bomRevisionId: productionOrder.bomRevisionId,
          pieceId: pieceBigId,
        }),
      ]);
      const received = capReadyByAssembly(rawReceived, assemblyCap);
      // CK_DG_QR (24/11/2026): bật công tắc thì đợt công nhân báo còn chờ KCS chuyền kiểm + phần KCS chấm bỏ cũng chiếm "Hiện có"
      // (cùng khoá) - nhập tay không vượt được phần công nhân đã báo. Tắt: như cũ.
      const reserved = isCkDgQrEnabled()
        ? await loadBatchReservations(tx, item.id, pieceBigId)
        : { pendingQty: 0, scrapQty: 0 };
      const available =
        received - (checked._sum.checkedQty ?? 0) - reserved.pendingQty - reserved.scrapQty;
      if (dto.checkedQty > available) {
        throw new BadRequestException(
          `Số lượng kiểm (${dto.checkedQty}) vượt quá số hiện có (${Math.max(0, available)}) - ` +
            (assemblyCap < rawReceived
              ? `hàng gỗ/sofa chỉ kiểm được mảnh của bộ đã lắp xong (tối đa ${assemblyCap} mảnh này)`
              : 'chỉ kiểm được phần đã nhập về kho'),
        );
      }

      return tx.transferCheckResult.create({
        data: {
          productionInvoiceItemId: item.id,
          pieceId: pieceBigId,
          checkedQty: dto.checkedQty,
          note: dto.note,
          checkedById: actorUserId,
          workerId,
          defects: dto.defects?.length
            ? { create: dto.defects.map((d) => ({ reason: d.reason, imageUrl: d.imageUrl })) }
            : undefined,
        },
      });
    });

    const pieces = await this.listTransferCheckPieces(piId, itemId);
    const result = pieces.find((p) => p.pieceId === dto.pieceId)!;

    if (dto.defects?.length) {
      await this.notifyTransferCheckDefect(created.id, {
        piCode: pi.code,
        pieceName: result.pieceName,
        defectCount: dto.defects.length,
        // 05/12 (E06): số mảnh lỗi + nhãn mảnh để tin nêu rõ.
        defectQty: dto.defects.length,
        itemLabel: result.pieceName,
        reason: dto.defects[0].reason,
      });
    }

    return result;
  }

  /**
   * Admin quản lý ảnh lỗi (2026-09-11) - liệt kê PHẲNG mọi TransferCheckDefect có ảnh, không theo
   * từng item/PI (khác listTransferCheckPieces ở trên, dùng cho màn nghiệp vụ theo đúng 1 item).
   * Chấp nhận trả ID thô (productionInvoiceItemId/pieceId), không join sang tên PI/SKU - xem doc
   * comment TransferCheckDefectResponseDto.
   */
  async listTransferCheckDefects(
    query: PaginationQueryDto,
  ): Promise<Paginated<TransferCheckDefectResponseDto>> {
    const where: Prisma.TransferCheckDefectWhereInput = { imageUrl: { not: null } };
    const result = await paginate(
      {
        findMany: (args) =>
          this.prisma.transferCheckDefect.findMany({
            ...args,
            include: { transferCheckResult: true },
          }),
        count: (args) => this.prisma.transferCheckDefect.count(args),
      },
      query,
      where,
      { id: 'desc' as const },
    );
    return {
      data: result.data.map(
        (d) =>
          new TransferCheckDefectResponseDto({
            id: d.id.toString(),
            transferCheckResultId: d.transferCheckResultId.toString(),
            productionInvoiceItemId: d.transferCheckResult.productionInvoiceItemId.toString(),
            pieceId: d.transferCheckResult.pieceId.toString(),
            reason: d.reason,
            imageUrl: d.imageUrl,
            checkedById: d.transferCheckResult.checkedById,
            checkedAt: d.transferCheckResult.checkedAt,
          }),
      ),
      meta: result.meta,
    };
  }

  /**
   * Sửa/xóa CHỈ `imageUrl` của 1 TransferCheckDefect - cùng lý do/cùng ràng buộc
   * QcReviewsService.updatePhoto() (xem doc comment UpdateTransferCheckDefectPhotoDto).
   * TransferCheckDefect KHÔNG nằm trong AUDITED_MODELS (dòng con, append-only - xem
   * audit-log.extension.ts) nên phải tự ghi `writeAuditLog()`, cùng pattern
   * auditItemApprovalTransition() ở trên.
   *
   * 2026-09-11 lần 2 (theo quản lý: "cho người nhập được sửa luôn"): mở thêm cho
   * CHÍNH người đã ghi lần kiểm này (`transferCheckResult.checkedById === actorUserId`), KHÔNG chỉ
   * ADMIN - route bỏ `@RequireRole(ADMIN)`, check chuyển vào service vì cần đọc dữ liệu record.
   */
  async updateTransferCheckDefectPhoto(
    id: string,
    dto: UpdateTransferCheckDefectPhotoDto,
    actorUserId: string,
    actorRoles: string[],
  ): Promise<TransferCheckDefectResponseDto> {
    const bigId = parseBigIntId(id);
    const existing = await this.prisma.transferCheckDefect.findUnique({
      where: { id: bigId },
      include: { transferCheckResult: true },
    });
    if (!existing) {
      throw new NotFoundException(`Không tìm thấy lỗi kiểm chuyển kho ${id}`);
    }
    if (
      existing.transferCheckResult.checkedById !== actorUserId &&
      !actorRoles.includes(DEFAULT_ROLES.ADMIN)
    ) {
      throw new ForbiddenException('Chỉ người đã ghi lần kiểm này hoặc Admin mới sửa được ảnh');
    }
    const newImageUrl = dto.imageUrl ?? null;

    const updated = await this.prisma.transferCheckDefect.update({
      where: { id: bigId },
      data: { imageUrl: newImageUrl },
      include: { transferCheckResult: true },
    });

    const auditLogClient = this.prisma as unknown as Pick<PrismaClient, 'auditLog'>;
    await writeAuditLog(auditLogClient, this.cls, {
      action: AuditAction.UPDATE,
      tableName: 'TransferCheckDefect',
      recordId: id,
      oldValue: { imageUrl: existing.imageUrl },
      newValue: { imageUrl: newImageUrl },
    });

    if (existing.imageUrl && existing.imageUrl !== newImageUrl) {
      await this.cloudinaryService.deleteByUrl(existing.imageUrl);
    }

    return new TransferCheckDefectResponseDto({
      id: updated.id.toString(),
      transferCheckResultId: updated.transferCheckResultId.toString(),
      productionInvoiceItemId: updated.transferCheckResult.productionInvoiceItemId.toString(),
      pieceId: updated.transferCheckResult.pieceId.toString(),
      reason: updated.reason,
      imageUrl: updated.imageUrl,
      checkedById: updated.transferCheckResult.checkedById,
      checkedAt: updated.transferCheckResult.checkedAt,
    });
  }

  // ─── Đóng gói (PACKAGING) - mirror TransferCheckResult (append-only, SUM-on-read) nhưng đơn
  // giản hơn: theo ProductionInvoiceItem (không theo BomPiece), không có sub-bảng defect. Quyết
  // định nghiệp vụ 2026-08-12: KHÔNG chặn theo số đã qua Chuyền kiểm - chỉ chặn vượt totalQty ───

  async getPackaging(piId: string, itemId: string): Promise<PackagingResponseDto> {
    const pi = await this.findOneOrThrow(piId);
    const item = await this.findItemOrThrow(pi.id, itemId);
    const productionOrder = await this.findProductionOrderOrThrow(
      item.id,
      item.mfgProduct.factoryCode,
    );
    // 23/12/2026: trả thêm số đóng được ngay để màn thủ kho không hiểu nhầm "còn lại theo lệnh" là số được đóng.
    const capBySets = isCkDgQrEnabled();
    const [packedQty, inTransitQty, sets, notMadeQty] = await Promise.all([
      this.sumPacked(item.id),
      sumPackedInTransit(this.prisma, item.id),
      capBySets ? loadSetsPassed(this.prisma, productionOrder.bomRevisionId, item.id) : null,
      capBySets ? sumPackedNotMadeByOrder(this.prisma, item.id) : 0,
    ]);
    return new PackagingResponseDto({
      totalQty: productionOrder.quantity,
      packedQty,
      remainingQty: productionOrder.quantity - packedQty,
      availableQty: packingAvailable({
        orderQty: productionOrder.quantity,
        setsPassed: sets ?? Number.POSITIVE_INFINITY,
        packedQty,
        notMadeQty,
        inTransitQty,
      }),
      setsPassed: sets,
      inTransitQty,
    });
  }

  /**
   * Gộp nhiều ProductionInvoiceItem 1 lần - "Bảng thống kê" (ThongKePagePlan.tsx) tải tiến độ
   * Đóng gói cho nhiều SKU cùng lúc. Cùng cách bỏ qua item chưa có ProductionOrder như
   * listTransferCheckPiecesBatch() (trả 0/0/0 thay vì lỗi 409).
   */
  async getPackagingBatch(itemIds: string[]): Promise<Record<string, PackagingResponseDto>> {
    const result: Record<string, PackagingResponseDto> = {};
    if (itemIds.length === 0) return result;

    const itemBigIds = itemIds.map((id) => parseBigIntId(id));
    const orders = await this.prisma.productionOrder.findMany({
      where: { productionInvoiceItemId: { in: itemBigIds } },
    });
    const orderByItemId = new Map(orders.map((o) => [o.productionInvoiceItemId.toString(), o]));

    const packedSums = await this.prisma.packagingRecord.groupBy({
      by: ['productionInvoiceItemId'],
      where: { productionInvoiceItemId: { in: itemBigIds } },
      _sum: { boxesPacked: true },
    });
    const packedByItem = new Map(
      packedSums.map((p) => [p.productionInvoiceItemId.toString(), p._sum.boxesPacked ?? 0]),
    );

    for (const itemId of itemIds) {
      const order = orderByItemId.get(itemId);
      if (!order) {
        result[itemId] = new PackagingResponseDto({ totalQty: 0, packedQty: 0, remainingQty: 0 });
        continue;
      }
      const packedQty = packedByItem.get(itemId) ?? 0;
      result[itemId] = new PackagingResponseDto({
        totalQty: order.quantity,
        packedQty,
        remainingQty: order.quantity - packedQty,
      });
    }
    return result;
  }

  /** Lỗi C3 (04/12): chỉ Admin / thủ kho Thành phẩm của đúng kho chứa SKU. Tra tên kho chỉ khi bị chặn. */
  private async assertFgKeeper(
    actor: FgKeeperActor,
    item: { warehouseCode: string | null },
    action: string,
  ): Promise<void> {
    if (isFinishedGoodsKeeper(actor, item)) return;
    let name: string | null = null;
    if (item.warehouseCode != null) {
      const wh = await this.prisma.warehouse.findUnique({
        where: { code: item.warehouseCode },
        select: { name: true },
      });
      name = wh?.name ?? null;
    }
    assertFinishedGoodsKeeper(actor, item, name, action);
  }

  /**
   * CK / ĐG ghi tên (09/12/2026, route 3): công tắc + danh sách công nhân hợp lệ của kho chứa SKU, cho ô chọn người làm của
   * thủ kho. Quyền như ghi (Admin / thủ kho đúng kho); sai: 403 cùng câu `assertFgKeeper`.
   */
  async listFgWorkersForItem(
    piId: string,
    itemId: string,
    kind: FgEntryKind,
    actor: FgKeeperActor,
  ): Promise<FgWorkersResponseDto> {
    const pi = await this.findOneOrThrow(piId);
    const item = await this.findItemOrThrow(pi.id, itemId);
    await this.assertFgKeeper(actor, item, 'xem công nhân chuyền kiểm / đóng gói');
    const sw = await readFgEntrySwitch(this.prisma, item.warehouseCode);
    const workers =
      item.warehouseCode != null ? await listFgWorkers(this.prisma, kind, item.warehouseCode) : [];
    return {
      enabled: sw.enabled,
      warehouseCode: item.warehouseCode,
      warehouseName: sw.name,
      workers,
    };
  }

  /**
   * CK / ĐG ghi tên (09/12/2026, route 4): các lần chuyền kiểm / đóng gói gần nhất (mới nhất trước). Thủ kho: chỉ SKU thuộc kho
   * trong `warehouseScope` + `warehouseScopes`; Admin: mọi kho; vai khác: 403.
   */
  async listRecentFgEntries(
    kind: FgEntryKind,
    limit: number,
    actor: { id: string; roles: string[] },
  ): Promise<FgEntryRecentItemDto[]> {
    const isAdmin = actor.roles.includes(DEFAULT_ROLES.ADMIN);
    let scopeCodes: string[] | null = null;
    if (!isAdmin) {
      if (!actor.roles.includes(BUSINESS_ROLES.WAREHOUSE_STAFF)) {
        throw new ForbiddenException('Chỉ thủ kho thành phẩm hoặc Admin xem được');
      }
      const me = await this.prisma.user.findUnique({
        where: { id: actor.id },
        select: { warehouseScope: true, warehouseScopes: true },
      });
      const codes = new Set<string>(me?.warehouseScopes ?? []);
      if (me?.warehouseScope) codes.add(me.warehouseScope);
      scopeCodes = [...codes];
      if (scopeCodes.length === 0) {
        throw new ForbiddenException('Chỉ thủ kho thành phẩm hoặc Admin xem được');
      }
    }
    const itemWhere: Prisma.ProductionInvoiceItemWhereInput =
      scopeCodes != null
        ? { warehouseCode: { in: scopeCodes }, productionInvoiceId: { not: null } }
        : { productionInvoiceId: { not: null } };
    const itemSelect = {
      id: true,
      warehouseCode: true,
      productionInvoice: { select: { id: true, code: true } },
      mfgProduct: { select: { factoryCode: true } },
    } satisfies Prisma.ProductionInvoiceItemSelect;
    const personSelect = { select: { id: true, username: true, firstName: true, lastName: true } };

    if (kind === 'TRANSFER_CHECK') {
      const rows = await this.prisma.transferCheckResult.findMany({
        where: { productionInvoiceItem: itemWhere },
        orderBy: [{ checkedAt: 'desc' }, { id: 'desc' }],
        take: limit,
        select: {
          id: true,
          checkedAt: true,
          checkedQty: true,
          piece: { select: { name: true } },
          productionInvoiceItem: { select: itemSelect },
          worker: personSelect,
          checkedBy: personSelect,
        },
      });
      return rows.flatMap((r) => {
        const pi = r.productionInvoiceItem.productionInvoice;
        if (!pi) return [];
        return [
          {
            id: r.id.toString(),
            kind,
            at: r.checkedAt,
            piId: pi.id.toString(),
            piCode: pi.code,
            itemId: r.productionInvoiceItem.id.toString(),
            sku: r.productionInvoiceItem.mfgProduct.factoryCode,
            pieceName: r.piece.name,
            qty: r.checkedQty,
            workerId: r.worker?.id ?? null,
            workerName: r.worker ? personName(r.worker) : null,
            enteredById: r.checkedBy.id,
            enteredByName: personName(r.checkedBy),
            warehouseCode: r.productionInvoiceItem.warehouseCode,
          },
        ];
      });
    }
    const rows = await this.prisma.packagingRecord.findMany({
      where: { productionInvoiceItem: itemWhere, isOpening: false, transferId: null },
      orderBy: [{ packedAt: 'desc' }, { id: 'desc' }],
      take: limit,
      select: {
        id: true,
        packedAt: true,
        boxesPacked: true,
        productionInvoiceItem: { select: itemSelect },
        worker: personSelect,
        packedBy: personSelect,
      },
    });
    return rows.flatMap((r) => {
      const pi = r.productionInvoiceItem.productionInvoice;
      if (!pi) return [];
      return [
        {
          id: r.id.toString(),
          kind,
          at: r.packedAt,
          piId: pi.id.toString(),
          piCode: pi.code,
          itemId: r.productionInvoiceItem.id.toString(),
          sku: r.productionInvoiceItem.mfgProduct.factoryCode,
          pieceName: null,
          qty: r.boxesPacked,
          workerId: r.worker?.id ?? null,
          workerName: r.worker ? personName(r.worker) : null,
          enteredById: r.packedBy.id,
          enteredByName: personName(r.packedBy),
          warehouseCode: r.productionInvoiceItem.warehouseCode,
        },
      ];
    });
  }

  /** Luôn tạo dòng MỚI (không update-in-place) - cùng lý do TransferCheckResult làm vậy. */
  async recordPackaging(
    piId: string,
    itemId: string,
    dto: RecordPackagingDto,
    actorUserId: string,
    actor: FgKeeperActor,
  ): Promise<PackagingResponseDto> {
    assertManualCkDgAllowed('đóng gói');
    // Lỗi C3: chỉ kiểm ở đường nhập tay - recordPackagingEntry dùng chung với công nhân quét QR nên không kiểm thủ kho ở đó.
    const pi = await this.findOneOrThrow(piId);
    const item = await this.findItemOrThrow(pi.id, itemId);
    await this.assertFgKeeper(actor, item, 'ghi đóng gói');
    // CK / ĐG ghi tên (09/12/2026, K4): kiểm người làm SAU quyền nhập; công tắc kho đọc ngoài transaction.
    const workerId = await resolveFgEntryWorker(this.prisma, {
      workerId: dto.workerId,
      kind: 'PACKAGING',
      warehouseCode: item.warehouseCode,
    });
    const { response } = await this.recordPackagingEntry({
      piId,
      itemId,
      boxesPacked: dto.boxesPacked,
      note: dto.note,
      actorUserId,
      workerId: workerId ?? undefined,
    });
    return response;
  }

  /**
   * Lõi ghi 1 lần đóng gói - dùng chung nhập tay (recordPackaging) và công nhân đóng gói quét QR (CkDgQrService, 24/11/2026).
   * Bật CK_DG_QR_ENABLED thì chặn thêm theo số bộ đã qua (KCS) chuyền kiểm (D2) - đọc trong cùng transaction dưới khoá SKU.
   * `afterWriteInTx`: người gọi ghi thêm trong CÙNG transaction (vd dòng PackingReport + khoá chống gửi lại).
   */
  async recordPackagingEntry(params: {
    piId: string;
    itemId: string;
    boxesPacked: number;
    note?: string;
    actorUserId: string;
    /** CK / ĐG ghi tên (09/12/2026): người làm (công nhân đóng gói). Bỏ trống = không ghi. */
    workerId?: string;
    afterWriteInTx?: (tx: PrismaTx, record: { id: bigint }) => Promise<void>;
  }): Promise<{ response: PackagingResponseDto; packagingRecordId: bigint | null }> {
    const { piId, itemId, actorUserId } = params;
    const pi = await this.findOneOrThrow(piId);
    const item = await this.findItemOrThrow(pi.id, itemId);
    const productionOrder = await this.findProductionOrderOrThrow(
      item.id,
      item.mfgProduct.factoryCode,
    );
    // Lỗi 6 (nghiệp vụ báo 28/11): kiểm SKU đã huỷ TRƯỚC - lệnh huỷ hết thì không còn SKU nào "Bắt đầu", trước báo nhầm câu đó.
    await assertItemNotCancelled(this.prisma, item.id, 'ghi nhận đóng gói');
    await assertPiHasActiveFloor(this.prisma, pi.id, 'ghi nhận đóng gói');
    await assertItemSkuRunning(this.prisma, item.id); // 18/12/2026: chặn theo SKU
    const capBySets = isCkDgQrEnabled();
    // L4 16/11: đọc "đã đóng" + ghi trong 1 transaction dưới khoá theo SKU - 2 lần báo cùng lúc không vượt trần.
    const { soFar: packedSoFar, recordId } = await this.prisma.$transaction(async (tx) => {
      await lockBusinessKey(tx, packagingLockKey(item.id));
      // Rà soát 19/12: kiểm lại SKU đang chạy dưới khoá dòng lệnh - QLSX bấm "Tạm dừng" đúng lúc ghi thì không lọt.
      await assertOrderSkuRunningLocked(tx, productionOrder.id);
      const soFar = await this.sumPacked(item.id, tx);
      if (soFar + params.boxesPacked > productionOrder.quantity) {
        throw new BadRequestException(
          `Số thùng đóng (${params.boxesPacked}) vượt quá số còn có thể đóng cho SKU ${item.mfgProduct.factoryCode} ` +
            `(tổng ${productionOrder.quantity}, đã đóng ${soFar}, còn ${productionOrder.quantity - soFar})`,
        );
      }
      // 22/12/2026: hàng đã đóng gói của SKU huỷ đang chuyển tới (chờ thủ kho nhận) đã giữ chỗ - đóng thêm thì lúc nhận bị dư.
      const inTransit = await sumPackedInTransit(tx, item.id);
      if (inTransit > 0 && soFar + inTransit + params.boxesPacked > productionOrder.quantity) {
        throw new BadRequestException(
          `SKU ${item.mfgProduct.factoryCode} có ${inTransit} bộ đã đóng gói đang chuyển từ kho khác tới - chỉ đóng thêm được ` +
            `${Math.max(0, productionOrder.quantity - soFar - inTransit)} bộ`,
        );
      }
      if (capBySets) {
        const sets = await loadSetsPassed(tx, productionOrder.bomRevisionId, item.id);
        // Hàng nhận từ SKU đã huỷ và hàng đóng gói đầu kỳ không qua chuyền kiểm của lệnh này - chỉ so phần lệnh tự đóng.
        const notMade = await sumPackedNotMadeByOrder(tx, item.id);
        if (soFar - notMade + params.boxesPacked > sets) {
          throw new BadRequestException(
            `Chỉ ${sets}/${productionOrder.quantity} bộ đã qua KCS chuyền kiểm (đã đóng ${soFar}${notMade > 0 ? `, trong đó ${notMade} bộ đầu kỳ hoặc nhận từ SKU đã huỷ` : ''}, còn đóng được ` +
              `${packingAvailable({ orderQty: productionOrder.quantity, setsPassed: sets, packedQty: soFar, notMadeQty: notMade, inTransitQty: inTransit })}) - ` +
              `không đóng ${params.boxesPacked} bộ vượt số đã qua chuyền kiểm`,
          );
        }
      }
      const record = await tx.packagingRecord.create({
        data: {
          productionInvoiceItemId: item.id,
          boxesPacked: params.boxesPacked,
          note: params.note,
          packedById: actorUserId,
          workerId: params.workerId,
        },
      });
      // `record` có thể rỗng ở test giả lập transaction (bản cũ không đọc kết quả create) - chỉ đọc id khi cần.
      const createdId = (record as { id: bigint } | undefined)?.id ?? null;
      if (params.afterWriteInTx && createdId != null) {
        await params.afterWriteInTx(tx, { id: createdId });
      }
      return { soFar, recordId: createdId };
    });

    // Chỉ báo khi vừa đóng ĐỦ (không phải mỗi lần ghi) VÀ item có gắn đơn hàng (SalesOrder không có
    // cột "người phụ trách"/người tạo - báo cả role Sales, cùng lý do mục 15.2). Tự nhiên chỉ bắn
    // đúng 1 lần: gọi lại sau khi đã đủ luôn bị chặn 400 ở guard phía trên, không cần dedupe thêm.
    const justFull = packedSoFar + params.boxesPacked === productionOrder.quantity;
    if (justFull && item.salesOrder) {
      await this.notifyPackagingComplete(item.id, {
        piCode: pi.code,
        factoryCode: item.mfgProduct.factoryCode,
        productName: item.mfgProduct.name,
        salesOrderCode: item.salesOrder.orderCode,
      });
    }
    // N1: nhắc QLSX bấm "Kết thúc" (có hoặc không có đơn bán). SKU đã Kết thúc trước khi đóng nốt thì không nhắc: đọc lại
    // floorStage sau transaction (productionOrder ở trên đọc trước khi ghi).
    if (justFull && productionOrder.quantity > 0) {
      await this.notifyReadyToFinish({
        itemId: item.id,
        piId: pi.id,
        productionOrderId: productionOrder.id,
        piCode: pi.code,
        factoryCode: item.mfgProduct.factoryCode,
        productName: item.mfgProduct.name,
        quantity: productionOrder.quantity,
      });
    }

    return { response: await this.getPackaging(piId, itemId), packagingRecordId: recordId };
  }

  private async sumPacked(
    productionInvoiceItemId: bigint,
    db: Pick<PrismaServiceType, 'packagingRecord'> = this.prisma,
  ): Promise<number> {
    const result = await db.packagingRecord.aggregate({
      where: { productionInvoiceItemId },
      _sum: { boxesPacked: true },
    });
    return result._sum.boxesPacked ?? 0;
  }

  private async findProductionOrderOrThrow(itemBigId: bigint, skuLabel: string) {
    const productionOrder = await this.prisma.productionOrder.findUnique({
      where: { productionInvoiceItemId: itemBigId },
    });
    if (!productionOrder) {
      throw new ConflictException(
        `SKU ${skuLabel} chưa có lệnh xưởng (chưa được Sếp duyệt) - chưa có mảnh nào để kiểm`,
      );
    }
    return productionOrder;
  }

  // ─── Shared lookups / guards ──────────────────────────────────────────────

  private async findOneOrThrow(id: string): Promise<PIWithRefs> {
    const bigId = parseBigIntId(id);
    const pi = await this.prisma.productionInvoice.findUnique({
      where: { id: bigId },
      include: {
        salesOrder: true,
        items: {
          include: {
            mfgProduct: true,
            productVariant: true,
            wireMaterial: true,
            cushionMaterial: true,
            workshop: true,
            stages: true,
            salesOrder: { include: { customer: true } },
          },
        },
      },
    });
    if (!pi) {
      throw new NotFoundException(`Không tìm thấy lệnh sản xuất ${id}`);
    }
    return pi;
  }

  private async findItemOrThrow(piId: bigint, id: string): Promise<PIItemWithRefs> {
    const idBigId = parseBigIntId(id);
    const item = await this.prisma.productionInvoiceItem.findUnique({
      where: { id: idBigId },
      include: {
        mfgProduct: true,
        productVariant: true,
        wireMaterial: true,
        cushionMaterial: true,
        workshop: true,
        stages: true,
        salesOrder: { include: { customer: true } },
      },
    });
    if (!item || item.productionInvoiceId !== piId) {
      throw new NotFoundException(`Không tìm thấy SKU ${id} trong lệnh ${piId}`);
    }
    return item;
  }

  /**
   * Hạn dùng để xếp/gộp đợt cắt, cùng thứ tự ưu tiên với CuttingProposalsService.frameDeadlineOf
   * (materialDeadline → mốc Khung cơ khí → hạn cả phiếu). Cố ý nhân bản logic 3 dòng này thay vì
   * export hàm private của module kia: 2 module không phụ thuộc nhau theo chiều đó, và đây là quy
   * tắc nghiệp vụ đủ nhỏ để trùng lặp rẻ hơn là dựng thêm ràng buộc giữa 2 module.
   */
  private frameDeadlineOf(item: {
    materialDeadline: Date | null;
    stages: { stageType: ProdItemStageType; deadline: Date }[];
    productionInvoice: { deadline: Date | null } | null;
  }): Date | null {
    const frame = item.stages.find((s) => s.stageType === ProdItemStageType.FRAME);
    return item.materialDeadline ?? frame?.deadline ?? item.productionInvoice?.deadline ?? null;
  }

  private assertItemStatus(item: PIItemWithRefs, expected: ProdApprovalStatus): void {
    if (item.prodApprovalStatus !== expected) {
      throw new ConflictException(
        `SKU ${item.mfgProduct.factoryCode} phải ở trạng thái ${expected} (đang là ${item.prodApprovalStatus ?? 'chưa gửi'})`,
      );
    }
  }

  /** mfgProductId của các lệnh con đã sinh của PI (nguồn tra bản định mức đang dùng - xem toResponseDtoWithProposalStatus). */
  private orderMfgProductIdsOf(pi: PIWithProposalStatus): bigint[] {
    return pi.items
      .map((it) => it.productionOrder?.mfgProductId)
      .filter((id): id is bigint => id != null);
  }

  /**
   * findAll/findOne only - dựng DTO như toResponseDto() rồi gắn thêm trạng thái phương án cắt MỚI
   * NHẤT của từng SKU (dùng để FE hiện "Đang tính... (đã chạy X phút)" trên màn Lệnh sản xuất mới).
   *
   * Đợt gộp (PI.isMerged) dùng CHUNG 1 phương án cho cả PI (proposal.productionInvoiceId); PI
   * thường mỗi SKU tự có phương án riêng qua ProductionOrder của chính nó.
   */

  private async toResponseDtoWithProposalStatus(
    pi: PIWithProposalStatus,
    activeRevisionByProductIn?: Map<string, bigint>,
    cutPlansIn?: CutPlans,
  ): Promise<ProductionInvoiceResponseDto> {
    const dto = this.toResponseDto(pi);
    const cutPlans = cutPlansIn ?? (await this.loadCutPlans([pi]));
    dto.cuttingRecheckedByName = pi.cuttingRecheckedBy
      ? `${pi.cuttingRecheckedBy.lastName} ${pi.cuttingRecheckedBy.firstName}`.trim()
      : null;
    // Phần A – Đợt 2: đã xuất sắt cho PI hoặc xuất vật tư cho xưởng ở production order của dòng nào -> khoá đổi xưởng.
    dto.hasMaterialIssue =
      (pi._count?.steelIssues ?? 0) > 0 ||
      pi.items.some((it) => (it.productionOrder?._count?.materialYieldIssues ?? 0) > 0);
    // Phương án neo PI: PI gộp (luồng cũ) HOẶC bất kỳ PI nào tạo từ phương án tính trước (luồng
    // "Solve trước", 2026-09-30, kể cả PI cắt riêng). PI cắt riêng theo luồng cũ không có phương án
    // neo PI (chúng neo PO) nên mảng rỗng -> rơi về nhánh productionOrder như trước.
    const piLevelProposal = shownProposal(
      pi.cuttingProposals?.[0],
      cutPlans.drafts.get(`pi:${pi.id}`),
    );
    // Đã xuất sắt / huỷ / xong thì lệnh giữ bảng cũ; dấu còn lại chờ lượt mở màn Nhập bảng cắt dọn, không hiện ra nữa.
    const settled =
      (pi._count?.steelIssues ?? 0) > 0 ||
      pi.status === ProductionInvoiceStatus.CANCELLED ||
      pi.status === ProductionInvoiceStatus.DONE;
    dto.cutReimport =
      pi.cutReimportAt && !settled
        ? {
            reason: pi.cutReimportReason ?? 'Bảng cắt cũ không dùng được nữa',
            at: pi.cutReimportAt.toISOString(),
            source: cutPlans.sourceOf(workshopIdOfItems(pi.items)),
          }
        : null;
    dto.cuttingPlan = piLevelProposal
      ? {
          proposalId: piLevelProposal.id.toString(),
          status: piLevelProposal.status,
          totalBars: piLevelProposal.totalBarsAll ?? null,
          wastePercentage: piLevelProposal.wastePercentage
            ? Number(piLevelProposal.wastePercentage)
            : null,
          hasOverThreshold: piLevelProposal.hasOverThreshold ?? false,
          extraSegments: extraSegmentsOf(piLevelProposal.importInfo),
          // Máy THỰC SỰ đã dùng ở lượt tính (2026-10-23), khác `solverMachine` của PI vốn null khi KHSX
          // để theo mặc định công ty. Nguồn đáng tin nhất là requestParams.machine: runSolverAndSave ghi
          // body ĐÃ resolve (đợt ?? mặc định công ty) ngay trước khi gọi solver, nên có cả khi đang
          // tính. Thiếu (phương án tính trước khi có máy cắt) -> máy của PI -> MC Laser, vì mọi phương
          // án trước tính năng này đều là MC Laser.
          machine: this.machineOfProposal(piLevelProposal.requestParams, pi.solverMachine),
          source: piLevelProposal.source ?? CutPlanSource.SOLVER,
        }
      : null;

    // 1 query duy nhất cho CẢ PI (không lặp theo từng item) - tái dùng đúng hàm
    // ProductionOrdersService dùng cho GET /production-orders (xem doc comment hàm đó về vì sao
    // hết `private`). mfgProductId lấy từ chính ProductionOrder đã include sẵn, không phải từ
    // PIItemWithRefs.mfgProduct (2 nguồn khác nhau - SKU có thể đổi mfgProduct sau khi
    // ProductionOrder đã ghim, hiếm nhưng đúng nguồn phải là cái ProductionOrder đang xét).
    // findAll đã gom cả trang và truyền sẵn map (1 truy vấn cho cả trang); findOne không truyền thì tự gọi.
    const activeRevisionByProduct =
      activeRevisionByProductIn ??
      (await this.productionOrdersService.fetchActiveBomRevisionIds(this.orderMfgProductIdsOf(pi)));

    dto.items.forEach((itemDto, i) => {
      const productionOrder = pi.items[i].productionOrder;
      const proposal =
        piLevelProposal ??
        (productionOrder
          ? shownProposal(
              productionOrder.cuttingProposals[0],
              cutPlans.drafts.get(`po:${productionOrder.id}`),
            )
          : undefined);
      itemDto.cuttingProposalStatus = proposal?.status ?? null;
      itemDto.cuttingProposalRequestedAt = proposal?.requestedAt ?? null;
      itemDto.productionOrderId = productionOrder?.id?.toString() ?? null;
      // Bảng thống kê (ThongKePagePlan.tsx) cần floorStage để hiện nút Bắt đầu/Kết thúc (QLSX) và
      // badge trạng thái xưởng (Boss/KHSX chỉ xem) - null khi item chưa có ProductionOrder.
      itemDto.floorStage = productionOrder?.floorStage ?? null;
      // "Nạp lại định mức" (Việc 3b, changelog-2026-09-11-bom-revision-ghim-cu-canh-bao.md mục 8)
      // - null khi chưa có ProductionOrder, cùng idiom floorStage ở trên.
      itemDto.bomOutOfDate = productionOrder
        ? activeRevisionByProduct.get(productionOrder.mfgProductId.toString()) !==
          productionOrder.bomRevisionId
        : null;
      // Huỷ lệnh theo SKU (23/11/2026): đề nghị huỷ đang chờ Sếp (tối đa 1/lệnh).
      const pendingCancel = productionOrder?.cancelRequests?.[0];
      itemDto.pendingCancelRequest = pendingCancel
        ? {
            id: pendingCancel.id.toString(),
            reason: pendingCancel.reason,
            requestedAt: pendingCancel.requestedAt,
          }
        : null;
    });
    return dto;
  }

  /**
   * Phần nạp chung cho cả trang lệnh: bảng nhập còn nháp (bỏ bản nhập lại chưa duyệt được của neo đã có bảng được duyệt: lệnh vẫn đang dùng
   * bảng cũ) và nguồn bảng cắt của các xưởng, chỉ đọc cấu hình khi có lệnh còn dấu cần nhập lại.
   */
  private async loadCutPlans(pis: PIWithProposalStatus[]): Promise<CutPlans> {
    const out: CutPlans = {
      drafts: new Map(),
      sourceOf: pis.some((pi) => pi.cutReimportAt)
        ? await this.loadCutSources()
        : () => CutPlanSource.SOLVER,
    };
    if (pis.length === 0) return out;
    const ids = pis.map((pi) => pi.id);
    const rows = await this.prisma.cuttingProposal.findMany({
      where: {
        AND: [
          {
            OR: [
              { productionInvoiceId: { in: ids } },
              { productionOrder: { productionInvoiceItem: { productionInvoiceId: { in: ids } } } },
            ],
          },
          {
            OR: [
              { status: CuttingProposalStatus.APPROVED },
              { status: CuttingProposalStatus.DRAFT, source: CutPlanSource.IMPORT },
            ],
          },
        ],
      },
      orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        status: true,
        source: true,
        requestedAt: true,
        productionInvoiceId: true,
        productionOrderId: true,
        totalBarsAll: true,
        wastePercentage: true,
        hasOverThreshold: true,
        requestParams: true,
        importInfo: true,
      },
    });
    const anchorOf = (r: (typeof rows)[number]) =>
      r.productionInvoiceId != null ? `pi:${r.productionInvoiceId}` : `po:${r.productionOrderId}`;
    const approved = new Set(
      rows.filter((r) => r.status === CuttingProposalStatus.APPROVED).map(anchorOf),
    );
    for (const row of rows) {
      const key = anchorOf(row);
      if (!approved.has(key) && !out.drafts.has(key)) out.drafts.set(key, row);
    }
    return out;
  }

  private machineOfProposal(
    requestParams: unknown,
    piMachine: SolverMachine | null,
  ): SolverMachine | 'laser_tu_dong' {
    const used = (requestParams as { machine?: unknown } | null)?.machine;
    if (used === SolverMachine.laser || used === SolverMachine.tu_dong) return used;
    if (used === 'laser_tu_dong') return used;
    return piMachine ?? SolverMachine.laser;
  }

  private toResponseDto(pi: PIWithRefs): ProductionInvoiceResponseDto {
    return new ProductionInvoiceResponseDto({
      id: pi.id.toString(),
      code: pi.code,
      // Phần A – Đợt 2: mã lệnh hiển thị (số LSX nối " + ", chưa có thì mã PI)
      displayCode: lenhDisplayCode(pi, pi.items),
      lsxCodes: lenhLsxCodes(pi.items),
      salesOrderId: pi.salesOrderId?.toString() ?? null,
      salesOrderCode: pi.salesOrder?.orderCode ?? null,
      status: pi.status,
      isMerged: pi.isMerged,
      deadline: pi.deadline,
      solverMaxWastePctOverride: pi.solverMaxWastePctOverride?.toNumber() ?? null,
      solverAllowCustomLength: pi.solverAllowCustomLength,
      solverMachine: pi.solverMachine,
      solverOverrideReason: pi.solverOverrideReason,
      solverTimeLimitSecondsOverride: pi.solverTimeLimitSecondsOverride ?? null,
      cuttingRecheckRequired: pi.cuttingRecheckRequired,
      cuttingRecheckRequiredAt: pi.cuttingRecheckRequiredAt,
      cuttingRecheckedAt: pi.cuttingRecheckedAt,
      cuttingRecheckedByName: null,
      // Mặc định true; findAll/findOne tính lại theo phạm vi xưởng của người gọi.
      canManage: true,
      solverStockLengthsByMaterial:
        (pi.solverStockLengthsByMaterial as Record<string, number> | null) ?? null,
      solverOverrideEvidence: pi.solverOverrideEvidence as {
        materialCode: string;
        estimatedWastePct: number;
        normalThresholdPct: number;
        stockLengthMm?: number | null;
        fromProposal?: boolean;
      } | null,
      createdAt: pi.createdAt,
      updatedAt: pi.updatedAt,
      items: pi.items.map((it) => this.toItemResponseDto(it)),
    });
  }

  /** productionInvoiceId nullable (2026-08-24) - rejectItem()/rejectBatch() trả SKU về đúng trạng
   *  thái "chưa gom" (null) sau khi Sếp từ chối, rồi vẫn trả response qua chính hàm này. */
  private toItemResponseDto(item: PIItemWithRefs): ProductionInvoiceItemResponseDto {
    return new ProductionInvoiceItemResponseDto({
      id: item.id.toString(),
      productionInvoiceId: item.productionInvoiceId?.toString() ?? null,
      salesOrderId: item.salesOrderId?.toString() ?? null,
      salesOrderCode: item.salesOrder?.orderCode ?? null,
      customerName: item.salesOrder?.customer?.name ?? null,
      mfgProductId: item.mfgProductId.toString(),
      factoryCode: item.mfgProduct.factoryCode,
      productName: item.mfgProduct.name,
      containerLoad: toContainerLoadDto(item.mfgProduct),
      productVariantId: item.productVariantId?.toString() ?? null,
      colorCode: item.productVariant?.colorCode ?? null,
      wireMaterial: item.wireMaterial ? toMaterialChoiceRef(item.wireMaterial) : null,
      cushionMaterial: item.cushionMaterial ? toMaterialChoiceRef(item.cushionMaterial) : null,
      quantity: item.quantity,
      materialDeadline: item.materialDeadline,
      finishedMaterialDeadline: item.finishedMaterialDeadline,
      deliveryDeadline: item.deliveryDeadline,
      prodApprovalStatus: item.prodApprovalStatus,
      requestedAt: item.requestedAt,
      requestedById: item.requestedById,
      warehouseCode: item.warehouseCode,
      warehouseName: item.warehouseName,
      qlsxAt: item.qlsxAt,
      qlsxById: item.qlsxById,
      decidedAt: item.decidedAt,
      decidedById: item.decidedById,
      rejectReason: item.rejectReason,
      // Phần A – Đợt 2
      lsxCode: item.lsxCode ?? null,
      workshopId: item.workshopId?.toString() ?? null,
      workshopName: item.workshop?.name ?? null,
      workshop: item.workshop
        ? { id: item.workshop.id.toString(), code: item.workshop.code, name: item.workshop.name }
        : null,
      stages: item.stages.map((s) => ({
        stageType: s.stageType,
        deadline: s.deadline,
      })),
      // Phần A – Đợt 9 (YC2): chỉ có khi truy vấn nạp `deadlineChangeRequests` (findAll / findOne); nơi khác để undefined.
      pendingDeadlineChange: this.pendingRefOfItem(item),
      // Huỷ lệnh theo SKU (23/11/2026)
      cancelledAt: item.cancelledAt ?? null,
    });
  }

  private pendingRefOfItem(item: PIItemWithRefs) {
    const reqs = (item as { deadlineChangeRequests?: Parameters<typeof pendingRefOf>[0][] })
      .deadlineChangeRequests;
    if (!reqs) return undefined;
    return reqs[0] ? pendingRefOf(reqs[0]) : null;
  }
}
