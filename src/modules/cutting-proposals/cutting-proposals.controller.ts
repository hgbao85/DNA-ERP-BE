import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  BatchStockLengthsQueryDto,
  PreviewCuttingBatchDto,
} from './dto/cutting-batch-candidate.dto';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { PermissionAction } from '../../generated/prisma/client';
import { PERMISSION_MODULES } from '../../common/constants/permission-modules.constant';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { CuttingProposalsService } from './cutting-proposals.service';
import { RequestCuttingBatchDto } from './dto/request-cutting-batch.dto';
import {
  CuttingDraftAccess,
  CuttingDraftAccessGuard,
  type CuttingDraftRequest,
} from './cutting-draft-access.guard';

const VIEW = { module: PERMISSION_MODULES.CUTTING_PROPOSAL, action: PermissionAction.VIEW };
const CREATE = { module: PERMISSION_MODULES.CUTTING_PROPOSAL, action: PermissionAction.CREATE };
const APPROVE = { module: PERMISSION_MODULES.CUTTING_PROPOSAL, action: PermissionAction.APPROVE };

@ApiTags('Cutting Proposals')
@ApiBearerAuth()
@Controller({ version: '1' })
export class CuttingProposalsController {
  constructor(private readonly cuttingProposalsService: CuttingProposalsService) {}

  /**
   * Nút "Tính lại" thủ công - lần tính đầu tiên tự động chạy ngầm khi Sếp duyệt PI item. Tính
   * xong (đầu tiên hay tính lại) đều tự động duyệt luôn (xem CuttingProposalsService.
   * runSolverAndSave/approve) - không cần gọi endpoint approve() dưới đây trong luồng bình
   * thường, endpoint đó chỉ còn là lối thủ công dự phòng khi auto-duyệt lỗi.
   */
  @Post('production-orders/:id/cutting-proposals')
  @RequirePermissions(CREATE)
  requestProposal(
    @Param('id') id: string,
    @Headers('Idempotency-Key') idempotencyKey: string | undefined,
    @CurrentUser('id') userId: string,
  ) {
    return this.cuttingProposalsService.requestForOrder(parseBigIntId(id), {
      idempotencyKey,
      requestedById: userId,
      // (30/11/2026) Lượt người bấm "Tính lại" chịu giới hạn hàng đợi (SOLVER_MAX_QUEUED).
      enforceQueueLimit: true,
    });
  }

  @Get('production-orders/:id/cutting-proposals')
  @RequirePermissions(VIEW)
  findAllForOrder(@Param('id') id: string, @Query() query: PaginationQueryDto) {
    return this.cuttingProposalsService.findAllForOrder(id, query);
  }

  /**
   * Nút "Tính lại" cho phiếu GỘP (PI.isMerged) - trước 2026-08-19 KHÔNG tồn tại route này, nên FE
   * gọi nhầm requestProposal() ở trên bằng productionOrderId=null (phương án neo PI gộp không có
   * ProductionOrder riêng) và luôn lỗi. Mirror y hệt requestProposal() cho nhánh PO, chỉ đổi neo.
   */
  @Post('production-invoices/:id/cutting-proposals')
  @RequirePermissions(CREATE)
  requestProposalForInvoice(
    @Param('id') id: string,
    @Headers('Idempotency-Key') idempotencyKey: string | undefined,
    @CurrentUser('id') userId: string,
  ) {
    return this.cuttingProposalsService.requestForInvoice(parseBigIntId(id), {
      idempotencyKey,
      requestedById: userId,
      // (30/11/2026) Lượt người bấm "Tính lại" chịu giới hạn hàng đợi (SOLVER_MAX_QUEUED).
      enforceQueueLimit: true,
    });
  }

  @Get('production-invoices/:id/cutting-proposals')
  @RequirePermissions(VIEW)
  findAllForInvoice(@Param('id') id: string, @Query() query: PaginationQueryDto) {
    return this.cuttingProposalsService.findAllForInvoice(id, query);
  }

  /** List toàn hệ thống - màn Admin "Cắt sắt" (business-data). */
  @Get('cutting-proposals')
  @RequirePermissions(VIEW)
  findAll(@Query() query: PaginationQueryDto) {
    return this.cuttingProposalsService.findAll(query);
  }

  /**
   * Gợi ý gộp đợt cắt cho KHSX - chỉ đọc, không gọi solver, không ghi gì. Badge số trên menu KHSX
   * cũng đếm từ chính endpoint này (độ dài mảng), nên KHÔNG cache: tính lại mỗi lần gọi để luôn
   * phản ánh đúng các PO Sales vừa tạo.
   */
  @Get('cutting-batch-suggestions')
  @UseGuards(CuttingDraftAccessGuard)
  @CuttingDraftAccess('VIEW')
  getBatchSuggestions(@Query() query: BatchStockLengthsQueryDto) {
    return this.cuttingProposalsService.getBatchSuggestions(
      query.stockLengthsByMaterial,
      query.solverMachine,
    );
  }

  /** Bảng chọn của KHSX: MỌI SKU chưa duyệt + tổ hợp hệ thống đề xuất (để FE tick sẵn). */
  @Get('cutting-batch-candidates')
  @UseGuards(CuttingDraftAccessGuard)
  @CuttingDraftAccess('VIEW')
  getBatchCandidates(@Query() query: BatchStockLengthsQueryDto) {
    return this.cuttingProposalsService.getBatchCandidates(
      query.stockLengthsByMaterial,
      query.solverMachine,
      query.deepVerify === true,
    );
  }

  /**
   * Tính thử theo đúng tổ hợp KHSX đang tick. CHỈ ĐỌC dù là POST - dùng POST vì danh sách id có
   * thể dài, không nhét vừa query string một cách an toàn.
   */
  @Post('cutting-batch-preview')
  @UseGuards(CuttingDraftAccessGuard)
  @CuttingDraftAccess('VIEW')
  previewBatch(@Body() dto: PreviewCuttingBatchDto) {
    return this.cuttingProposalsService.previewBatch(dto);
  }

  /**
   * Khối "Đợt đang chọn" (2026-10-24): từng loại sắt của tổ hợp đang tick ở cây chuẩn + cách xử lý khi vượt ngưỡng (gộp thêm đơn
   * trong luật gộp / đặt cây riêng / đơn gấp). CHỈ ĐỌC dù là POST (danh sách id dài).
   */
  @Post('cutting-batch-fix-options')
  @UseGuards(CuttingDraftAccessGuard)
  @CuttingDraftAccess('VIEW')
  getBatchFixOptions(@Body() dto: PreviewCuttingBatchDto) {
    return this.cuttingProposalsService.getBatchFixOptions(dto);
  }

  /**
   * "Tính phương án cắt" (luồng "Solve trước → tạo PI", 2026-09-30): KHSX chạy solver cho tổ hợp SKU
   * đang tick TRƯỚC khi có lệnh sản xuất. Trả ngay proposal CALCULATING, tính nền; kết quả không tự
   * duyệt - KHSX tạo lệnh sản xuất từ đó qua POST /production-invoices/merge | items/:id/claim-solo.
   */
  @Post('cutting-batch-solve')
  @UseGuards(CuttingDraftAccessGuard)
  @CuttingDraftAccess('CREATE')
  requestBatch(
    @Body() dto: RequestCuttingBatchDto,
    @CurrentUser('id') userId: string,
    @Req() req: CuttingDraftRequest,
  ) {
    return this.cuttingProposalsService.requestForBatch(dto, userId, {
      phoiWorkshopId: req.cuttingDraftScope?.phoiWorkshopId ?? null,
    });
  }

  /** Tiến độ + kết quả các lượt tính trước-PI chưa được dùng (KHSX xem ở "Tối ưu cắt sắt"). */
  @Get('cutting-batch-solves')
  @UseGuards(CuttingDraftAccessGuard)
  @CuttingDraftAccess('VIEW')
  getBatchSolves() {
    return this.cuttingProposalsService.getBatchSolves();
  }

  /** Xoá 1 đợt tính trước-PI chưa dùng khỏi "Kết quả đã tính" (xem discardBatchSolve). */
  @Delete('cutting-batch-solves/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(CuttingDraftAccessGuard)
  @CuttingDraftAccess('CREATE')
  discardBatchSolve(@Param('id') id: string, @Req() req: CuttingDraftRequest) {
    return this.cuttingProposalsService.discardBatchSolve(id, {
      phoiWorkshopId: req.cuttingDraftScope?.phoiWorkshopId ?? null,
    });
  }

  /**
   * (30/11/2026) "Huỷ lượt tính" cho lượt trước-PI đang CALCULATING (chờ hoặc đang chạy) - ghi FAILED "Đã huỷ", lượt đang
   * chạy bị ngắt worker giải. Cùng quyền với xoá đợt ở trên. Xem CuttingProposalsService.cancelBatchSolve.
   */
  @Post('cutting-batch-solves/:id/cancel')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(CuttingDraftAccessGuard)
  @CuttingDraftAccess('CREATE')
  cancelBatchSolve(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
    @Req() req: CuttingDraftRequest,
  ) {
    return this.cuttingProposalsService.cancelBatchSolve(id, userId, {
      phoiWorkshopId: req.cuttingDraftScope?.phoiWorkshopId ?? null,
    });
  }

  @Get('cutting-proposals/:id')
  @RequirePermissions(VIEW)
  findOne(@Param('id') id: string) {
    return this.cuttingProposalsService.findOne(id);
  }

  @Post('cutting-proposals/:id/approve')
  @RequirePermissions(APPROVE)
  approve(@Param('id') id: string, @CurrentUser('id') userId: string) {
    return this.cuttingProposalsService.approve(id, userId);
  }
}
