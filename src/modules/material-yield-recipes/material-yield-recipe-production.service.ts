import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  AuditAction,
  MaterialYieldStepBatch,
  MfgStage,
  PieceStepBundleStatus,
  Prisma,
  ProcessStep,
  StockLedgerRefType,
} from '../../generated/prisma/client';
import { ClsService } from 'nestjs-cls';
import { auditEvent } from '../../common/utils/audit-event.util';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { Paginated } from '../../common/dto/paginated-response.dto';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import { sortProcessSteps } from '../../common/constants/process-steps.constant';
import {
  assertPiHasActiveFloor,
  assertPiHasActiveFloorLocked,
} from '../../common/utils/floor-gate.util';
import { StatsEntryKeyReusedException } from '../../common/utils/floor-report.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { paginate } from '../../common/utils/paginate.util';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { isStatsEntryEnabled } from '../floor/floor-actor';
import { assertStatsWorker, CHOOSE_WORKER_MESSAGE } from '../floor/floor-entry-worker.util';
import { loadDefaultWorkshopId, queueWorkshopIdOfPi } from '../floor/floor-queue-workshop.util';
import { NotificationsService } from '../notifications/notifications.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { WorkshopWarehouseResolver } from '../stock/workshop-warehouse.util';
import { CreateMaterialYieldStepBatchDto } from './dto/create-material-yield-step-batch.dto';
import { ListMaterialYieldStepBundlesQueryDto } from './dto/list-material-yield-step-bundles-query.dto';
import { MaterialYieldStepBatchResponseDto } from './dto/material-yield-step-batch-response.dto';
import { MaterialYieldStepBundleResponseDto } from './dto/material-yield-step-bundle-response.dto';
import { SubmitMaterialYieldStepDto } from './dto/submit-material-yield-step.dto';
import {
  CreateSharedPoolStepBatchDto,
  SharedPoolSummaryRow,
  SubmitSharedPoolStepDto,
} from './dto/shared-pool-step.dto';
import { loadSharedPoolDemand, sharedPoolWarehouseId } from './shared-pool-demand.util';
import { MaterialYieldRecipeIssuesService } from './material-yield-recipe-issues.service';
import { MaterialYieldRecipesService } from './material-yield-recipes.service';
import { loadMaterialYieldNeed, materialYieldNeedKey } from './material-yield-need.util';
import { processStepLabel } from '../../common/constants/process-steps.constant';

const BUNDLE_INCLUDE = {
  productionInvoice: { select: { code: true } },
  // Lỗi C: đợt tồn chung (PI null) cho biết kho + xưởng của kho.
  warehouse: { select: { id: true, workshopId: true, workshop: { select: { name: true } } } },
  // outputMaterial kèm kho mặc định (kind + xưởng) để đợt theo lệnh vào kho vật tư ra THEO XƯỞNG của lệnh (WorkshopWarehouseResolver).
  recipe: { include: { outputMaterial: { include: { warehouse: true } } } },
} satisfies Prisma.MaterialYieldStepBundleInclude;
export type MaterialYieldStepBundleRow = Prisma.MaterialYieldStepBundleGetPayload<{
  include: typeof BUNDLE_INCLUDE;
}>;

const PRODUCTION_WAREHOUSE_CODE = 'PRODUCTION';

/** Tên xưởng cho câu lỗi: tên đã bắt đầu bằng chữ "Xưởng" thì giữ nguyên, không lặp "Xưởng Xưởng". */
function workshopLabel(name: string | null | undefined): string {
  const trimmed = name?.trim();
  if (!trimmed) return 'Xưởng';
  return /^xưởng(\s|$)/i.test(trimmed) ? trimmed : `Xưởng ${trimmed}`;
}

/**
 * Báo tiến độ công đoạn + nhập kho thật cho vật tư KHÔNG gắn piece (2026-10-01, vd chân nhôm) -
 * mirror ProductionBatchesService.recordPieceStepBatch()/submitPieceStep()/
 * autoFinalizePieceOutputIfLastStepComplete(), khoá theo recipeId thay vì pieceId.
 *
 * KHÁC piece: không có khái niệm ProductionBatch.reportedQty (bảng đó luôn gắn pieceId) - khi công
 * đoạn CUỐI của recipe được KCS duyệt (QC_PASSED), credit THẲNG StockLedger/StockQuant cho
 * outputMaterial (kho của chính outputMaterial, vd vat-tu-tp) thay vì tạo ProductionBatch. Credit
 * theo TỪNG bundle riêng (không cộng dồn kiểu delta như bên piece) vì đây là đường DUY NHẤT sinh ra
 * output - không có path tạo thủ công nào khác cần khớp lại, nên không cần logic "đã chốt bao
 * nhiêu rồi" phức tạp.
 *
 * P1 (18/11/2026): báo vượt số cần ĐƯỢC PHÉP (quyết định 19/11, chỉ ghi log); KCS tự chốt nhóm (submitStep với opts) và tự chấm.
 *
 * Lỗi C (07/12/2026): công thức đã bật tồn chung (`sharedPoolSince`, chốt / pat) báo theo XƯỞNG, không chọn lệnh: đợt có
 * `productionInvoiceId = null`, `warehouseId` = kho tồn chung vật tư ra của xưởng. KCS chấm như đợt theo lệnh; đạt công đoạn cuối thì
 * ghi vào kho đó. Báo theo lệnh cho công thức đã bật -> 400 (recordStepBatch).
 */
@Injectable()
export class MaterialYieldRecipeProductionService {
  private readonly logger = new Logger(MaterialYieldRecipeProductionService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly stockLedgerService: StockLedgerService,
    private readonly materialYieldRecipesService: MaterialYieldRecipesService,
    private readonly materialYieldRecipeIssuesService: MaterialYieldRecipeIssuesService,
    private readonly notifications: NotificationsService,
    private readonly cls: ClsService<AppClsStore>,
  ) {}

  /**
   * Báo 1 lần làm xong N cái ở 1 công đoạn. P1: vượt số cần của PI theo định mức (loadMaterialYieldNeed, đọc trong khoá
   * material-yield-step-batch) hoặc số cần 0 thì chỉ ghi log "Báo vượt ... (cho phép)", không chặn (quyết định 19/11, Câu 6).
   */
  async recordStepBatch(
    productionInvoiceId: string,
    dto: CreateMaterialYieldStepBatchDto,
    reportedById: string,
    callerMfgRole: string | null,
    idempotencyKey?: string,
  ): Promise<MaterialYieldStepBatchResponseDto> {
    this.assertMfgRoleIsPhoi(callerMfgRole);

    if (idempotencyKey) {
      const existing = await this.prisma.materialYieldStepBatch.findUnique({
        where: { idempotencyKey },
      });
      if (existing) {
        this.assertStatsReplayMatches(existing, reportedById, dto, {
          productionInvoiceId: parseBigIntId(productionInvoiceId),
        });
        return this.toBatchResponseDto(existing);
      }
    }

    const piId = parseBigIntId(productionInvoiceId);
    await assertPiHasActiveFloor(this.prisma, piId, 'báo công đoạn');
    const recipe = await this.materialYieldRecipesService.findOneRowOrThrow(dto.recipeId);
    const recipeBigId = parseBigIntId(dto.recipeId);
    if (recipe.sharedPoolSince) {
      throw new BadRequestException(
        `${recipe.outputMaterial.name} đã theo tồn chung - báo cắt ở khối "Chốt, pat - tồn chung", không chọn lệnh`,
      );
    }

    // Gói 2: xưởng Phôi của lệnh bật thống kê nhập thì phải chọn công nhân đã làm; xưởng tắt thì người làm = người nhập.
    const workerId = await this.resolveWorkerId(
      await queueWorkshopIdOfPi(this.prisma, MfgStage.PHOI, piId),
      dto.workerId,
      reportedById,
    );

    const received = await this.materialYieldRecipeIssuesService.sumReceived(piId, recipeBigId);
    if (received <= 0) {
      throw new BadRequestException(
        `Vật tư ${recipe.outputMaterial.name} chưa được xác nhận nhận nguyên liệu vào từ kho - xác nhận nhận trước khi báo công đoạn`,
      );
    }
    const orderedSteps = sortProcessSteps(recipe.processSteps);
    if (orderedSteps.length === 0) {
      throw new BadRequestException(
        `Công thức ${dto.recipeId} chưa khai công đoạn nào theo định mức`,
      );
    }
    if (!orderedSteps.includes(dto.step)) {
      throw new BadRequestException(
        `Công thức ${dto.recipeId} không có công đoạn ${processStepLabel(dto.step)}`,
      );
    }

    const created = await this.prisma.$transaction(
      async (tx) => {
        await lockBusinessKey(tx, `material-yield-step-batch:${piId}:${recipeBigId}:${dto.step}`);
        await assertPiHasActiveFloorLocked(tx, piId, 'báo công đoạn');

        const need = (await loadMaterialYieldNeed(tx, [piId])).get(
          materialYieldNeedKey(piId, recipeBigId, dto.step),
        );
        const required = need?.required ?? 0;
        const counted = need?.counted ?? 0;
        const maxNow = Math.max(0, Math.floor(required - counted + 1e-9));
        if (required <= 0 || dto.qty > maxNow) {
          // Quyết định 19/11 (Câu 6): chân nhôm được báo vượt số cần (kể cả số cần 0) - chỉ ghi log, không chặn.
          this.logger.log(
            `Báo vượt chân nhôm: PI ${piId}, công thức ${recipeBigId}, ${dto.step}, cần ${required}, đã tính ${counted}, nhập ${dto.qty} (cho phép, quyết định 19/11)`,
          );
        }

        return tx.materialYieldStepBatch.create({
          data: {
            productionInvoiceId: piId,
            recipeId: recipeBigId,
            step: dto.step,
            qty: dto.qty,
            reportedById,
            workerId,
            idempotencyKey,
          },
        });
      },
      { maxWait: 10_000, timeout: 20_000 },
    );

    await auditEvent(this.prisma, this.cls, this.logger, {
      action: AuditAction.CREATE,
      tableName: 'MaterialYieldStepBatch',
      recordId: created.id,
      newValue: {
        productionInvoiceId: piId.toString(),
        recipeId: recipeBigId.toString(),
        step: dto.step,
        qty: dto.qty,
      },
    });
    return this.toBatchResponseDto(created);
  }

  /**
   * Gom các lần báo chưa gửi (materialYieldStepBundleId NULL) của (PI, công thức, công đoạn) thành 1 đợt chờ KCS chấm.
   * P1: KCS cũng chốt nhóm này (FloorReviewService.closeMaterialYieldGroup, vai 'PHOI', opts { notifyKcs: false, gateLabel:
   * 'chốt để chấm' }); nút "Gửi KCS" của tài khoản thống kê vẫn gọi với opts mặc định. Chỉ MỘT bên chốt được một nhóm: bên sau
   * không còn dòng chưa gom nên nhận câu chung 400. Cổng lệnh dừng kiểm cả ngoài lẫn trong khoá, nhãn = opts.gateLabel.
   */
  async submitStep(
    productionInvoiceId: string,
    dto: SubmitMaterialYieldStepDto,
    submittedById: string,
    callerMfgRole: string | null,
    opts: { notifyKcs?: boolean; gateLabel?: string } = {},
  ): Promise<MaterialYieldStepBundleResponseDto> {
    const notifyKcs = opts.notifyKcs ?? true;
    const gateLabel = opts.gateLabel ?? 'gửi KCS công đoạn';
    this.assertMfgRoleIsPhoi(callerMfgRole);
    const piId = parseBigIntId(productionInvoiceId);
    await assertPiHasActiveFloor(this.prisma, piId, gateLabel);
    const recipeBigId = parseBigIntId(dto.recipeId);

    const created = await this.prisma.$transaction(
      async (tx) => {
        await lockBusinessKey(tx, `material-yield-step-bundle:${piId}:${recipeBigId}:${dto.step}`);
        await assertPiHasActiveFloorLocked(tx, piId, gateLabel);
        // Câu chung khi không còn lần báo nào chưa chấm (vừa được chốt bởi bên kia) - dùng mã vật tư, không id thô.
        const noPendingMessage = async (): Promise<string> => {
          const recipe = await tx.materialYieldRecipe.findUnique({
            where: { id: recipeBigId },
            select: { outputMaterial: { select: { code: true } } },
          });
          return `${recipe?.outputMaterial.code ?? dto.recipeId} công đoạn ${processStepLabel(dto.step)}: không còn lần báo nào chưa chấm (có thể vừa được chốt) - tải lại trang.`;
        };

        return this.createBundleFromPending(
          tx,
          { productionInvoiceId: piId },
          recipeBigId,
          dto.step,
          submittedById,
          noPendingMessage,
        );
      },
      { maxWait: 10_000, timeout: 20_000 },
    );

    await auditEvent(this.prisma, this.cls, this.logger, {
      action: AuditAction.CREATE,
      tableName: 'MaterialYieldStepBundle',
      recordId: created.id,
      newValue: {
        productionInvoiceId: piId.toString(),
        recipeId: recipeBigId.toString(),
        step: dto.step,
        qty: created.qty,
        event: 'submit-to-kcs',
      },
    });
    if (notifyKcs) await this.notifyBundleToKcs(created);
    return this.toBundleResponseDto(created);
  }

  /**
   * Gom các lần báo chưa gửi (đúng phạm vi `scope`: 1 PI hoặc 1 kho tồn chung) của (công thức, công đoạn) thành 1 đợt chờ KCS -
   * dùng chung cho nhóm theo lệnh và nhóm tồn chung. Gọi TRONG transaction, sau khi đã lấy khoá nhóm.
   */
  private async createBundleFromPending(
    tx: PrismaTx,
    scope: { productionInvoiceId: bigint } | { warehouseId: bigint },
    recipeBigId: bigint,
    step: ProcessStep,
    submittedById: string,
    noPendingMessage: () => Promise<string>,
  ) {
    const pending = await tx.materialYieldStepBatch.findMany({
      where: { ...scope, recipeId: recipeBigId, step, materialYieldStepBundleId: null },
    });
    const qty = pending.reduce((s, b) => s + b.qty, 0);
    if (qty <= 0) throw new BadRequestException(await noPendingMessage());

    const bundle = await tx.materialYieldStepBundle.create({
      data: { ...scope, recipeId: recipeBigId, step, qty, submittedById },
      include: BUNDLE_INCLUDE,
    });
    // Điều kiện "chưa gom" + so số dòng: dòng đã bị bên khác gom thì không gom lần 2 (rollback, không bundle rỗng).
    const { count } = await tx.materialYieldStepBatch.updateMany({
      where: { id: { in: pending.map((b) => b.id) }, materialYieldStepBundleId: null },
      data: { materialYieldStepBundleId: bundle.id },
    });
    if (count !== pending.length) throw new BadRequestException(await noPendingMessage());
    return bundle;
  }

  // ─── Tồn chung của xưởng (lỗi C, 07/12/2026) ───────────────────────────────

  /**
   * Xưởng của request báo cắt tồn chung (K4): tài khoản có xưởng thì khoá vào xưởng đó (gửi xưởng khác -> 403); tài khoản không có
   * xưởng phải gửi `workshopId` (thiếu -> 400). Cùng luật `CutAllocationService.resolveWorkshop` / `WorkshopScopeService.getScope`.
   */
  private async resolveSharedWorkshop(
    userId: string,
    requested: string | undefined,
    chooseMessage: string,
    /** Đầu câu 403 theo thao tác: báo cắt (mặc định) / gửi KCS / xem tồn chung. */
    forbiddenPrefix = 'Bạn chỉ báo cắt cho',
  ): Promise<{ id: bigint; name: string }> {
    // Đọc xưởng của tài khoản trực tiếp (cùng nguồn WorkshopScopeService.getScope: User.workshopId) - giữ nguyên chữ ký constructor.
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { workshopId: true, workshop: { select: { name: true } } },
    });
    const asked = requested ? parseBigIntId(requested) : null;
    if (user?.workshopId != null) {
      if (asked != null && asked !== user.workshopId) {
        throw new ForbiddenException(`${forbiddenPrefix} ${workshopLabel(user.workshop?.name)}`);
      }
      return { id: user.workshopId, name: user.workshop?.name ?? '' };
    }
    if (asked == null) throw new BadRequestException(chooseMessage);
    const ws = await this.prisma.workshop.findUnique({
      where: { id: asked },
      select: { id: true, name: true, isActive: true },
    });
    if (!ws || !ws.isActive) {
      throw new BadRequestException('Xưởng không tồn tại hoặc đã ngừng hoạt động');
    }
    return { id: ws.id, name: ws.name };
  }

  /** Công thức đã bật tồn chung + công đoạn hợp lệ; ném 400 theo bảng câu lỗi K3. */
  private async loadSharedRecipeForStep(recipeId: string, step: ProcessStep | null) {
    const recipe = await this.materialYieldRecipesService.findOneRowOrThrow(recipeId);
    if (!recipe.sharedPoolSince) {
      throw new BadRequestException(
        `${recipe.outputMaterial.name} chưa bật tồn chung - báo cắt theo lệnh`,
      );
    }
    if (step != null) {
      const orderedSteps = sortProcessSteps(recipe.processSteps);
      if (orderedSteps.length === 0) {
        throw new BadRequestException(
          `${recipe.outputMaterial.name} chưa khai công đoạn nào theo định mức`,
        );
      }
      if (!orderedSteps.includes(step)) {
        throw new BadRequestException(
          `${recipe.outputMaterial.name} không có công đoạn ${processStepLabel(step)}`,
        );
      }
    }
    return recipe;
  }

  /**
   * Phôi báo "vừa {công đoạn} xong N {vật tư ra}" vào TỒN CHUNG của xưởng - không chọn lệnh, không chặn "chưa nhận nguyên liệu" (L8),
   * báo vượt / số cần 0 được (L9). Khoá `material-yield-step-batch:shared:<kho>:<công thức>:<công đoạn>`.
   */
  async recordSharedPoolStepBatch(
    dto: CreateSharedPoolStepBatchDto,
    reportedById: string,
    callerMfgRole: string | null,
    idempotencyKey?: string,
  ): Promise<MaterialYieldStepBatchResponseDto> {
    this.assertMfgRoleIsPhoi(callerMfgRole);

    if (idempotencyKey) {
      const existing = await this.prisma.materialYieldStepBatch.findUnique({
        where: { idempotencyKey },
      });
      if (existing) {
        this.assertStatsReplayMatches(existing, reportedById, dto, { productionInvoiceId: null });
        return this.toBatchResponseDto(existing);
      }
    }

    const recipe = await this.loadSharedRecipeForStep(dto.recipeId, dto.step);
    const workshop = await this.resolveSharedWorkshop(
      reportedById,
      dto.workshopId,
      'Chọn xưởng để báo cắt tồn chung',
    );
    const recipeBigId = recipe.id;
    const workerId = await this.resolveWorkerId(workshop.id, dto.workerId, reportedById);
    const warehouseId = await sharedPoolWarehouseId(
      this.prisma,
      recipe.outputMaterialId,
      workshop.id,
    );

    const created = await this.prisma.$transaction(
      async (tx) => {
        await lockBusinessKey(
          tx,
          `material-yield-step-batch:shared:${warehouseId}:${recipeBigId}:${dto.step}`,
        );
        return tx.materialYieldStepBatch.create({
          data: {
            warehouseId,
            recipeId: recipeBigId,
            step: dto.step,
            qty: dto.qty,
            reportedById,
            workerId,
            idempotencyKey,
          },
        });
      },
      { maxWait: 10_000, timeout: 20_000 },
    );

    await auditEvent(this.prisma, this.cls, this.logger, {
      action: AuditAction.CREATE,
      tableName: 'MaterialYieldStepBatch',
      recordId: created.id,
      newValue: {
        warehouseId: warehouseId.toString(),
        workshopId: workshop.id.toString(),
        recipeId: recipeBigId.toString(),
        step: dto.step,
        qty: dto.qty,
        pool: 'shared',
      },
    });
    return this.toBatchResponseDto(created);
  }

  /** Gửi KCS các lần báo tồn chung chưa gom của (kho của xưởng, công thức, công đoạn) - cùng luật xưởng với báo cắt. */
  async submitSharedPoolStep(
    dto: SubmitSharedPoolStepDto,
    submittedById: string,
    callerMfgRole: string | null,
  ): Promise<MaterialYieldStepBundleResponseDto> {
    this.assertMfgRoleIsPhoi(callerMfgRole);
    const recipe = await this.loadSharedRecipeForStep(dto.recipeId, null);
    const workshop = await this.resolveSharedWorkshop(
      submittedById,
      dto.workshopId,
      'Chọn xưởng để gửi KCS tồn chung',
      'Bạn chỉ gửi KCS cho',
    );
    const warehouseId = await sharedPoolWarehouseId(
      this.prisma,
      recipe.outputMaterialId,
      workshop.id,
    );
    return this.submitSharedPoolStepByWarehouse(
      warehouseId,
      { recipeId: dto.recipeId, step: dto.step },
      submittedById,
      callerMfgRole,
    );
  }

  /**
   * Gom các lần báo tồn chung chưa gom của (kho, công thức, công đoạn) thành 1 đợt chờ KCS. Dùng cho Phôi gửi KCS
   * (`submitSharedPoolStep`) và cho KCS tự chốt nhóm (FloorReviewService.closeMaterialYieldGroup, `notifyKcs: false`). Không có cổng
   * lệnh (đợt không thuộc lệnh nào).
   */
  async submitSharedPoolStepByWarehouse(
    warehouseId: bigint,
    dto: SubmitMaterialYieldStepDto,
    submittedById: string,
    callerMfgRole: string | null,
    opts: { notifyKcs?: boolean } = {},
  ): Promise<MaterialYieldStepBundleResponseDto> {
    const notifyKcs = opts.notifyKcs ?? true;
    this.assertMfgRoleIsPhoi(callerMfgRole);
    const recipeBigId = parseBigIntId(dto.recipeId);

    const created = await this.prisma.$transaction(
      async (tx) => {
        await lockBusinessKey(
          tx,
          `material-yield-step-bundle:shared:${warehouseId}:${recipeBigId}:${dto.step}`,
        );
        const noPendingMessage = async (): Promise<string> => {
          const recipe = await tx.materialYieldRecipe.findUnique({
            where: { id: recipeBigId },
            select: { outputMaterial: { select: { code: true } } },
          });
          return `${recipe?.outputMaterial.code ?? dto.recipeId} công đoạn ${processStepLabel(dto.step)}: không còn lần báo nào chưa chấm (có thể vừa được chốt) - tải lại trang.`;
        };
        return this.createBundleFromPending(
          tx,
          { warehouseId },
          recipeBigId,
          dto.step,
          submittedById,
          noPendingMessage,
        );
      },
      { maxWait: 10_000, timeout: 20_000 },
    );

    await auditEvent(this.prisma, this.cls, this.logger, {
      action: AuditAction.CREATE,
      tableName: 'MaterialYieldStepBundle',
      recordId: created.id,
      newValue: {
        warehouseId: warehouseId.toString(),
        recipeId: recipeBigId.toString(),
        step: dto.step,
        qty: created.qty,
        event: 'submit-to-kcs',
        pool: 'shared',
      },
    });
    if (notifyKcs) await this.notifyBundleToKcs(created);
    return this.toBundleResponseDto(created);
  }

  /**
   * Khối "Chốt, pat - tồn chung" của Phôi: mỗi công thức đã bật, ở xưởng được xem: tồn chung (có thể âm), nhu cầu còn lại của lệnh
   * chưa xong, và từng công đoạn: đã báo / chờ KCS / đã đạt. Chỉ đọc.
   */
  async getSharedPoolSummary(userId: string, workshopId?: string): Promise<SharedPoolSummaryRow[]> {
    const workshop = await this.resolveSharedWorkshop(
      userId,
      workshopId,
      'Chọn xưởng để xem tồn chung',
      'Bạn chỉ xem tồn chung của',
    );
    const recipes = await this.prisma.materialYieldRecipe.findMany({
      where: { isActive: true, sharedPoolSince: { not: null } },
      include: { outputMaterial: true, inputMaterial: true },
      orderBy: { id: 'asc' },
    });
    if (recipes.length === 0) return [];

    const outputIds = recipes.map((r) => r.outputMaterialId);
    const demandRows = await loadSharedPoolDemand(this.prisma, {
      workshopIds: [workshop.id],
      outputMaterialIds: outputIds,
    });
    const demandByMaterial = new Map<string, number>();
    for (const d of demandRows) {
      const k = d.outputMaterialId.toString();
      demandByMaterial.set(k, (demandByMaterial.get(k) ?? 0) + d.remaining);
    }

    const rows: SharedPoolSummaryRow[] = [];
    for (const recipe of recipes) {
      const warehouseId = await sharedPoolWarehouseId(
        this.prisma,
        recipe.outputMaterialId,
        workshop.id,
      );
      const [stockAgg, reportedRows, unsentRows, bundles] = await Promise.all([
        this.prisma.stockQuant.aggregate({
          where: { warehouseId, materialId: recipe.outputMaterialId },
          _sum: { qty: true },
        }),
        this.prisma.materialYieldStepBatch.groupBy({
          by: ['step'],
          where: { warehouseId, recipeId: recipe.id },
          _sum: { qty: true },
        }),
        this.prisma.materialYieldStepBatch.groupBy({
          by: ['step'],
          where: { warehouseId, recipeId: recipe.id, materialYieldStepBundleId: null },
          _sum: { qty: true },
        }),
        this.prisma.materialYieldStepBundle.findMany({
          where: { warehouseId, recipeId: recipe.id },
          select: {
            step: true,
            qty: true,
            status: true,
            qcReviews: { select: { failedQty: true, shortQty: true } },
          },
        }),
      ]);
      const reported = new Map(reportedRows.map((r) => [r.step, r._sum.qty ?? 0]));
      const unsent = new Map(unsentRows.map((r) => [r.step, r._sum.qty ?? 0]));
      const steps = sortProcessSteps(recipe.processSteps).map((step) => {
        let awaiting = 0;
        let passed = 0;
        for (const b of bundles) {
          if (b.step !== step) continue;
          if (b.status === PieceStepBundleStatus.AWAITING_QC) awaiting += b.qty;
          else {
            const notPassed = b.qcReviews.reduce((n, v) => n + v.failedQty + v.shortQty, 0);
            passed += Math.max(0, b.qty - notPassed);
          }
        }
        return {
          step,
          reported: reported.get(step) ?? 0,
          pendingKcs: (unsent.get(step) ?? 0) + awaiting,
          passed,
        };
      });
      rows.push({
        recipeId: recipe.id.toString(),
        outputMaterialCode: recipe.outputMaterial.code,
        outputMaterialName: recipe.outputMaterial.name,
        unit: recipe.outputMaterial.unit,
        inputMaterialCode: recipe.inputMaterial.code,
        workshopId: workshop.id.toString(),
        workshopName: workshop.name,
        stock: stockAgg._sum.qty?.toNumber() ?? 0,
        demand: demandByMaterial.get(recipe.outputMaterialId.toString()) ?? 0,
        steps,
      });
    }
    return rows;
  }

  /** Best-effort NGOÀI transaction - báo KCS có bundle vật tư thành phẩm không gắn mảnh chờ chấm (N-1). Tự đóng ở
   *  QcReviewsService.reviewMaterialYieldStep(). Đợt tồn chung (không có PI): tin ghi "Tồn chung <xưởng>" ở chỗ mã lệnh. */
  private async notifyBundleToKcs(bundle: MaterialYieldStepBundleRow): Promise<void> {
    try {
      await this.notifications.emit('MATERIAL_YIELD_STEP_BUNDLE_TO_KCS', {
        entityId: bundle.id.toString(),
        params: {
          piCode:
            bundle.productionInvoice?.code ??
            `Tồn chung ${workshopLabel(bundle.warehouse?.workshop?.name)}`,
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to create MATERIAL_YIELD_STEP_BUNDLE_TO_KCS notification (bundle ${bundle.id}): ${(error as Error).message}`,
      );
    }
  }

  /** Phôi xem lại bundle theo PI (lịch sử + đang chờ KCS) - mirror
   *  ProductionBatchesService.findPieceStepBundlesForOrder(), dùng cho StepPanel bên FE. */
  async findBundlesForInvoice(
    productionInvoiceId: string,
  ): Promise<MaterialYieldStepBundleResponseDto[]> {
    const piId = parseBigIntId(productionInvoiceId);
    const rows = await this.prisma.materialYieldStepBundle.findMany({
      where: { productionInvoiceId: piId },
      include: BUNDLE_INCLUDE,
      orderBy: { submittedAt: 'desc' },
    });
    return rows.map((r) => this.toBundleResponseDto(r));
  }

  /** Flat, không cần productionInvoiceId - mirror
   *  ProductionBatchesService.findAllPieceStepBundles(), dùng cho màn KCS. */
  async findAllBundles(
    query: ListMaterialYieldStepBundlesQueryDto,
  ): Promise<Paginated<MaterialYieldStepBundleResponseDto>> {
    const where = query.status ? { status: query.status } : {};
    const result = await paginate(
      {
        findMany: (args) =>
          this.prisma.materialYieldStepBundle.findMany({ ...args, include: BUNDLE_INCLUDE }),
        count: (args) => this.prisma.materialYieldStepBundle.count(args),
      },
      query,
      where,
      { submittedAt: 'desc' as const },
    );
    return { data: result.data.map((r) => this.toBundleResponseDto(r)), meta: result.meta };
  }

  /** Dùng bởi QcReviewsService.reviewMaterialYieldStep(). */
  async findOneBundleRowOrThrow(id: string): Promise<MaterialYieldStepBundleRow> {
    const bigId = parseBigIntId(id);
    const bundle = await this.prisma.materialYieldStepBundle.findUnique({
      where: { id: bigId },
      include: BUNDLE_INCLUDE,
    });
    if (!bundle) {
      throw new NotFoundException(`Không tìm thấy đợt gửi KCS ${id}`);
    }
    return bundle;
  }

  /**
   * NẾU step vừa duyệt là công đoạn CUỐI theo processSteps của recipe, credit StockLedger/StockQuant
   * cho outputMaterial (kho của chính outputMaterial) - xem doc comment class. Gọi NGAY TRONG
   * transaction duyệt KCS (QcReviewsService.reviewMaterialYieldStep()), SAU khi bundle chuyển
   * QC_PASSED. P1: tham số thứ 3 hiểu là "số không đạt" = lỗi + thiếu (KCS ghi thiếu cũng không vào kho) - chữ ký giữ nguyên,
   * người gọi truyền tổng; tên tham số đổi theo nghĩa mới.
   */
  async finalizeRecipeOutputIfLastStepComplete(
    tx: PrismaTx,
    bundle: MaterialYieldStepBundleRow,
    notPassedQty: number,
    createdById: string,
  ): Promise<void> {
    const orderedSteps = sortProcessSteps(bundle.recipe.processSteps);
    if (orderedSteps.length === 0 || orderedSteps[orderedSteps.length - 1] !== bundle.step) {
      return;
    }
    const passedQty = Math.max(bundle.qty - notPassedQty, 0);
    if (passedQty <= 0) return;

    const outputMaterial = bundle.recipe.outputMaterial;
    // Đợt tồn chung: vào đúng kho tồn chung của xưởng đã báo. Đợt theo lệnh: kho vật tư ra THEO XƯỞNG của lệnh (như mọi vật tư Phôi
    // sau Đợt 7), không phải `outputMaterial.warehouseId` thô (kho mặc định, luôn là của xưởng đầu tiên).
    let toWarehouseId: bigint;
    if (bundle.warehouseId != null) {
      toWarehouseId = bundle.warehouseId;
    } else {
      if (!outputMaterial.warehouseId) {
        throw new BadRequestException(
          `Vật tư ${outputMaterial.name} chưa được gán kho - báo Admin cấu hình trước khi duyệt KCS công đoạn cuối`,
        );
      }
      const base = outputMaterial.warehouse;
      toWarehouseId = base
        ? (await new WorkshopWarehouseResolver(tx).resolveForPi(base, bundle.productionInvoiceId))
            .id
        : outputMaterial.warehouseId;
    }
    const productionWarehouse = await tx.warehouse.findUniqueOrThrow({
      where: { code: PRODUCTION_WAREHOUSE_CODE },
    });
    await this.stockLedgerService.postEntry(
      {
        fromWarehouseId: productionWarehouse.id,
        toWarehouseId,
        materialId: outputMaterial.id,
        qty: passedQty,
        refType: StockLedgerRefType.MATERIAL_YIELD_RECIPE_OUTPUT,
        refId: bundle.id.toString(),
        createdById,
        idempotencyKey: `material-yield-recipe-output:${bundle.id}`,
      },
      tx,
    );
  }

  /**
   * Gói 2: người làm của 1 lần báo chân nhôm / chốt / pat. Xưởng tắt (hoặc chưa tra được xưởng): người làm = người nhập như hôm nay
   * (`workerId` gửi lên bị bỏ qua). Xưởng bật: bắt buộc chọn công nhân, đúng tổ Phôi + đúng xưởng.
   */
  /**
   * T4 (09/12/2026): gửi lại cùng Idempotency-Key từ đường nhập thay (body có `workerId`) mà khoá đã dùng cho người nhập / người làm /
   * nội dung khác -> 422 (không trả kết quả của lần khác). Đường cũ (không có `workerId`) giữ nguyên: trả kết quả cũ. Xưởng tắt lúc ghi
   * thì người làm đã lưu = người nhập (workerId bị bỏ qua) nên không so người làm. Tồn chung không so kho (xưởng suy ra từ tài khoản).
   */
  private assertStatsReplayMatches(
    existing: {
      productionInvoiceId: bigint | null;
      recipeId: bigint;
      step: string;
      qty: number;
      reportedById: string;
      workerId: string | null;
    },
    reportedById: string,
    dto: { recipeId: string; step: string; qty: number; workerId?: string },
    scope: { productionInvoiceId: bigint | null },
  ): void {
    if (!dto.workerId) return;
    const storedWorker = existing.workerId ?? existing.reportedById;
    const workerMatches =
      storedWorker === dto.workerId || existing.workerId === existing.reportedById;
    if (
      existing.reportedById !== reportedById ||
      !workerMatches ||
      existing.productionInvoiceId !== scope.productionInvoiceId ||
      existing.recipeId !== parseBigIntId(dto.recipeId) ||
      existing.step !== dto.step ||
      existing.qty !== dto.qty
    ) {
      throw new StatsEntryKeyReusedException();
    }
  }

  private async resolveWorkerId(
    workshopId: bigint | null,
    requested: string | undefined,
    reportedById: string,
  ): Promise<string> {
    if (!(await isStatsEntryEnabled(this.prisma, workshopId))) return reportedById;
    if (!requested) throw new BadRequestException(CHOOSE_WORKER_MESSAGE);
    const wid = workshopId ?? (await loadDefaultWorkshopId(this.prisma));
    await assertStatsWorker(this.prisma, requested, MfgStage.PHOI, wid);
    return requested;
  }

  private assertMfgRoleIsPhoi(mfgRole: string | null): void {
    if (!mfgRole) return;
    if (mfgRole !== 'PHOI') {
      throw new ForbiddenException(
        `Bạn có vai trò xưởng '${mfgRole}', không được báo công đoạn Phôi`,
      );
    }
  }

  private toBatchResponseDto(batch: MaterialYieldStepBatch): MaterialYieldStepBatchResponseDto {
    return new MaterialYieldStepBatchResponseDto({
      id: batch.id.toString(),
      productionInvoiceId: batch.productionInvoiceId?.toString() ?? null,
      warehouseId: batch.warehouseId?.toString() ?? null,
      recipeId: batch.recipeId.toString(),
      step: batch.step,
      qty: batch.qty,
      reportedAt: batch.reportedAt,
      reportedById: batch.reportedById,
      workerId: batch.workerId,
    });
  }

  private toBundleResponseDto(
    bundle: MaterialYieldStepBundleRow,
  ): MaterialYieldStepBundleResponseDto {
    return new MaterialYieldStepBundleResponseDto({
      id: bundle.id.toString(),
      productionInvoiceId: bundle.productionInvoiceId?.toString() ?? null,
      piCode: bundle.productionInvoice?.code ?? null,
      warehouseId: bundle.warehouseId?.toString() ?? null,
      workshopName: bundle.warehouse?.workshop?.name ?? null,
      recipeId: bundle.recipeId.toString(),
      outputMaterialCode: bundle.recipe.outputMaterial.code,
      outputMaterialName: bundle.recipe.outputMaterial.name,
      step: bundle.step,
      qty: bundle.qty,
      status: bundle.status,
      submittedAt: bundle.submittedAt,
      submittedById: bundle.submittedById,
    });
  }
}
