import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { MfgRole, MfgStage, PermissionAction } from '../../generated/prisma/client';
import { LEGACY_HAN_SON_REPORT_CLOSED_MESSAGE } from '../../common/constants/legacy-floor-report.constant';
import { PERMISSION_MODULES } from '../../common/constants/permission-modules.constant';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequireMfgRole } from '../../common/decorators/require-mfg-role.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { phoiWorkshopOfOrder, resolveManualActor } from '../floor/floor-entry-worker.util';
import { CreatePieceStepBatchDto } from './dto/create-piece-step-batch.dto';
import { CreateProductionBatchDto } from './dto/create-production-batch.dto';
import { ListPieceStepBundlesQueryDto } from './dto/list-piece-step-bundles-query.dto';
import { ListProductionBatchesQueryDto } from './dto/list-production-batches-query.dto';
import { ProductionBatchPlanBatchQueryDto } from './dto/production-batch-plan-batch-query.dto';
import { ProductionBatchPlanQueryDto } from './dto/production-batch-plan-query.dto';
import { RecordProductionBatchDto } from './dto/record-production-batch.dto';
import { SubmitPieceStepDto } from './dto/submit-piece-step.dto';
import { ProductionBatchesService } from './production-batches.service';

const VIEW = { module: PERMISSION_MODULES.PRODUCTION_BATCH, action: PermissionAction.VIEW };
const CREATE = { module: PERMISSION_MODULES.PRODUCTION_BATCH, action: PermissionAction.CREATE };

/**
 * ĐÓNG 16/11/2026 (đợt 1, bỏ màn thống kê tổ): Hàn / Sơn báo sản lượng bằng QR tại máy (gọi thẳng
 * service, không qua controller). Phôi vẫn dùng 3 route báo / gửi KCS ở đây cho tab Vật tư TP.
 */
function rejectHanSon(mfgRole: string | null): void {
  if (mfgRole === MfgRole.HAN || mfgRole === MfgRole.SON) {
    throw new ForbiddenException(LEGACY_HAN_SON_REPORT_CLOSED_MESSAGE);
  }
}

@ApiTags('Production Batches')
@ApiBearerAuth()
@Controller({ version: '1' })
export class ProductionBatchesController {
  constructor(
    private readonly productionBatchesService: ProductionBatchesService,
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
  ) {}

  // ─── Tổ Phôi/Hàn/Sơn (mfgRole = PHOI|HAN|SON) - báo sản lượng ────────────────
  // PHOI ở đây là "Phôi tự báo cắt xong vật tư thành phẩm" (needsHan=false, vd chân nhôm) - khác
  // hẳn STEEL_ISSUE (báo cắt sắt cho mảnh needsHan=true qua SteelIssuesService.completeCutting()).

  @Post('production-orders/:id/production-batches')
  @RequirePermissions(CREATE)
  @RequireMfgRole(MfgRole.PHOI, MfgRole.HAN, MfgRole.SON)
  create(
    @Param('id') id: string,
    @Body() dto: CreateProductionBatchDto,
    @CurrentUser('id') userId: string,
    @CurrentUser('mfgRole') mfgRole: string | null,
    @CurrentUser('warehouseScope') warehouseScope: string | null,
    @Headers('Idempotency-Key') idempotencyKey: string | undefined,
  ) {
    rejectHanSon(mfgRole);
    return this.productionBatchesService.create(
      id,
      dto,
      userId,
      mfgRole,
      warehouseScope,
      idempotencyKey,
    );
  }

  @Get('production-orders/:id/production-batches')
  @RequirePermissions(VIEW)
  findAllForOrder(@Param('id') id: string, @Query() query: PaginationQueryDto) {
    return this.productionBatchesService.findAllForOrder(id, query);
  }

  /**
   * "Lưu đợt" (Phôi/Hàn/Sơn, 2026-09-09 mở rộng - ban đầu 2026-09-08 CHỈ VTTP ChotPanel dùng PHOI)
   * - tích luỹ vào 1 ProductionBatch đang OPEN thay vì tạo dòng AWAITING_QC ngay như POST
   * .../production-batches ở trên. Đặt route TRÊN @Get('production-batches/:id') theo đúng tiền lệ
   * path 3 segment cố định, không trùng khớp nhầm nào.
   */
  @Post('production-orders/:id/production-batches/record')
  @RequirePermissions(CREATE)
  @RequireMfgRole(MfgRole.PHOI, MfgRole.HAN, MfgRole.SON)
  recordProductionBatch(
    @Param('id') id: string,
    @Body() dto: RecordProductionBatchDto,
    @CurrentUser('id') userId: string,
    @CurrentUser('mfgRole') mfgRole: string | null,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    rejectHanSon(mfgRole);
    // Gói 2: xưởng Phôi của lệnh bật thống kê nhập thì phải chọn công nhân (đợt cả tổ); xưởng tắt thì như cũ (actor = undefined).
    return this.recordWithActor(id, dto, userId, mfgRole, idempotencyKey);
  }

  /** "Gửi KCS" - đóng ProductionBatch đang OPEN, chuyển AWAITING_QC (+ trừ tồn đoạn sắt nếu có -
   *  xem doc comment ProductionBatchesService.finishProductionBatch()). */
  @Post('production-batches/:id/finish')
  @RequirePermissions(CREATE)
  @RequireMfgRole(MfgRole.PHOI, MfgRole.HAN, MfgRole.SON)
  finishProductionBatch(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('mfgRole') mfgRole: string | null,
    @CurrentUser('warehouseScope') warehouseScope: string | null,
  ) {
    rejectHanSon(mfgRole);
    return this.productionBatchesService.finishProductionBatch(id, userId, mfgRole, warehouseScope);
  }

  /** Phôi xem lại bundle theo công đoạn CỦA CHÍNH order này - trạng thái + Bù đủ (VatTuTpDetail.tsx). */
  @Get('production-orders/:id/piece-step-bundles')
  @RequirePermissions(VIEW)
  findPieceStepBundlesForOrder(@Param('id') id: string) {
    return this.productionBatchesService.findPieceStepBundlesForOrder(id);
  }

  /** Tổ Phôi/Hàn/Sơn tự tra pieceId thật để báo sản lượng - xem ProductionBatchesService.getBatchPlan(). */
  @Get('production-orders/:id/production-batch-plan')
  @RequirePermissions(VIEW)
  getBatchPlan(@Param('id') id: string, @Query() query: ProductionBatchPlanQueryDto) {
    return this.productionBatchesService.getBatchPlan(id, query.stage);
  }

  /**
   * Gộp nhiều ProductionOrder 1 lần, cùng stage - "Bảng thống kê" (ThongKePagePlan.tsx).
   *
   * Path 1 segment 'production-batch-plan-batch' ĐÃ TỪNG đụng 'production-orders/:id'
   * (ProductionOrdersController.findOne) - Nest khớp theo thứ tự đăng ký module, không ưu tiên
   * route tĩnh, :id nuốt mất chuỗi làm id → 400 (phát hiện qua browser thật 2026-08-31). Đổi sang
   * 2 segment 'production-batch-plan/batch' - segment 2 'batch' không trùng literal segment-2 nào
   * sau ':id/' đã có (vd 'production-batch-plan' của getBatchPlan) nên hết khớp nhầm.
   *
   * Dùng DTO riêng (ProductionBatchPlanBatchQueryDto, có khai `ids`) thay vì
   * @Query('ids') rời + @Query() ProductionBatchPlanQueryDto (chỉ khai `stage`) - global
   * ValidationPipe forbidNonWhitelisted:true (main.ts) chặn 400 field `ids` "lạ" dù có
   * @Query('ids') riêng đọc đúng, vì cả 2 decorator cùng validate chung 1 req.query (phát hiện
   * qua browser thật 2026-08-31, endpoint duy nhất trong 5 batch mới trộn kiểu này nên chỉ nó lỗi).
   */
  @Get('production-orders/production-batch-plan/batch')
  @RequirePermissions(VIEW)
  getBatchPlanBatch(@Query() query: ProductionBatchPlanBatchQueryDto) {
    const ids = query.ids
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    return this.productionBatchesService.getBatchPlanBatch(ids, query.stage);
  }

  /**
   * Phôi báo "vừa {step} xong N mảnh" cho vật tư thành phẩm (PieceMaterialYield.processSteps) -
   * trước khi chốt lô thật qua POST .../production-batches. Dùng chung permission
   * PRODUCTION_BATCH:CREATE (PHOI_STAFF đã có, xem role-permissions.constant.ts) - đây là 1 hình
   * thức khác của "Phôi báo tiến độ", không phải quyền mới. Idempotency-Key bắt buộc, cùng tiền lệ
   * SteelIssuesController.create() (vấn đề #11 audit 26/08).
   *
   * Đặt route TRÊN @Get('production-batches/:id') - controller này đã 2 lần dính bẫy Nest khớp
   * nhầm route tĩnh vào :id (xem comment getBatchPlanBatch() ở trên); path 2 segment cố định
   * 'production-orders/:id/piece-step-batches' không trùng bất kỳ segment-2 nào khác nên an toàn,
   * nhưng để tuân thủ tiền lệ vẫn khai trước route có :id.
   */
  @Post('production-orders/:id/piece-step-batches')
  @RequirePermissions(CREATE)
  @RequireMfgRole(MfgRole.PHOI)
  recordPieceStepBatch(
    @Param('id') id: string,
    @Body() dto: CreatePieceStepBatchDto,
    @CurrentUser('id') userId: string,
    @CurrentUser('mfgRole') mfgRole: string | null,
    @Headers('Idempotency-Key') idempotencyKey: string | undefined,
  ) {
    if (!idempotencyKey) {
      throw new BadRequestException('Header Idempotency-Key là bắt buộc');
    }
    return this.manualActor(id, userId, dto.workerId).then((actor) =>
      this.productionBatchesService.recordPieceStepBatch(
        id,
        dto,
        userId,
        mfgRole,
        idempotencyKey,
        actor,
      ),
    );
  }

  /**
   * Phôi gom mọi PieceStepBatch CHƯA gửi của (order, piece, step) thành 1 "đợt gửi KCS" (2026-09-
   * 07, xem PieceStepBundle doc comment BE) - KCS duyệt qua POST piece-step-bundles/:id/qc-review
   * (qc-reviews.controller.ts). Đặt route TRÊN @Get('production-batches/:id') theo đúng tiền lệ đã
   * ghi ở getBatchPlanBatch()/recordPieceStepBatch() dù path 2 segment không trùng khớp nhầm nào.
   */
  @Post('production-orders/:id/piece-step-bundles')
  @RequirePermissions(CREATE)
  @RequireMfgRole(MfgRole.PHOI)
  submitPieceStep(
    @Param('id') id: string,
    @Body() dto: SubmitPieceStepDto,
    @CurrentUser('id') userId: string,
    @CurrentUser('mfgRole') mfgRole: string | null,
  ) {
    return this.productionBatchesService.submitPieceStep(id, dto, userId, mfgRole);
  }

  @Get('production-batches/:id')
  @RequirePermissions(VIEW)
  findOne(@Param('id') id: string) {
    return this.productionBatchesService.findOne(id);
  }

  // ─── KCS (mfgRole = KCS) - xem lô chờ duyệt không cần biết trước PO ──────────

  /** Flat, không cần productionOrderId - xem ListProductionBatchesQueryDto. */
  @Get('production-batches')
  @RequirePermissions(VIEW)
  findAll(@Query() query: ListProductionBatchesQueryDto) {
    return this.productionBatchesService.findAll(query);
  }

  /** Flat, không cần productionOrderId - cùng lý do trên, dùng cho màn KCS lọc theo công đoạn. */
  @Get('piece-step-bundles')
  @RequirePermissions(VIEW)
  findAllPieceStepBundles(@Query() query: ListPieceStepBundlesQueryDto) {
    return this.productionBatchesService.findAllPieceStepBundles(query);
  }

  /** "Lưu đợt": Phôi thì phải chọn công nhân khi xưởng của lệnh bật thống kê nhập; Hàn / Sơn (route cũ đã đóng) không đổi. */
  private async recordWithActor(
    id: string,
    dto: RecordProductionBatchDto,
    userId: string,
    mfgRole: string | null,
    idempotencyKey: string | undefined,
  ) {
    const actor =
      dto.stage === MfgStage.PHOI ? await this.manualActor(id, userId, dto.workerId) : undefined;
    return this.productionBatchesService.recordProductionBatch(
      id,
      dto,
      userId,
      mfgRole,
      idempotencyKey,
      undefined,
      actor,
    );
  }

  /** Gói 2: người làm của lần nhập tay Phôi (xem `resolveManualActor`); id lệnh sai thì để service báo 404 như cũ. */
  private async manualActor(orderId: string, userId: string, workerId: string | undefined) {
    return resolveManualActor(this.prisma, {
      enteredById: userId,
      workerId,
      workshopId: await phoiWorkshopOfOrder(this.prisma, orderId),
    });
  }
}
