import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { MfgRole, PermissionAction } from '../../generated/prisma/client';
import { PERMISSION_MODULES } from '../../common/constants/permission-modules.constant';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../common/constants/roles.constant';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AuthenticatedUser } from '../../common/interfaces/jwt-payload.interface';
import { RequireMfgRole } from '../../common/decorators/require-mfg-role.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { RequireRole } from '../../common/decorators/require-role.decorator';
import { ChangeWorkshopDto } from './dto/change-workshop.dto';
import { UpdateItemLsxDto } from './dto/update-item-lsx.dto';
import { CreateProductionInvoiceDto } from './dto/create-production-invoice.dto';
import { ClaimSoloDto } from './dto/claim-solo.dto';
import { FgEntryKindQueryDto, FgEntryRecentQueryDto } from './dto/fg-entry.dto';
import { MergeProductionInvoiceDto } from './dto/merge-production-invoice.dto';
import { RecordPackagingDto } from './dto/record-packaging.dto';
import { RecordTransferCheckDto } from './dto/record-transfer-check.dto';
import { RejectItemDto } from './dto/reject-item.dto';
import { SendBatchToBossDto } from './dto/send-batch.dto';
import { SendToBossDto } from './dto/send-to-boss.dto';
import { UpdateProductionInvoiceItemDto } from './dto/update-production-invoice-item.dto';
import { UpdateItemsDeadlinesDto } from './dto/update-items-deadlines.dto';
import { UpdateTransferCheckDefectPhotoDto } from './dto/update-transfer-check-defect-photo.dto';
import { PieceMaterialYieldPurchaseService } from './piece-material-yield-purchase.service';
import { ProductionInvoicesService } from './production-invoices.service';

const VIEW = { module: PERMISSION_MODULES.PRODUCTION_INVOICE, action: PermissionAction.VIEW };
const CREATE = { module: PERMISSION_MODULES.PRODUCTION_INVOICE, action: PermissionAction.CREATE };
const UPDATE = { module: PERMISSION_MODULES.PRODUCTION_INVOICE, action: PermissionAction.UPDATE };
const APPROVE = { module: PERMISSION_MODULES.PRODUCTION_INVOICE, action: PermissionAction.APPROVE };
const PURCHASE_PROPOSAL_CREATE = {
  module: PERMISSION_MODULES.PURCHASE_PROPOSAL,
  action: PermissionAction.CREATE,
};

@ApiTags('Production Invoices')
@ApiBearerAuth()
@Controller({ path: 'production-invoices', version: '1' })
export class ProductionInvoicesController {
  constructor(
    private readonly productionInvoicesService: ProductionInvoicesService,
    private readonly pieceMaterialYieldPurchaseService: PieceMaterialYieldPurchaseService,
  ) {}

  @Post()
  @RequirePermissions(CREATE)
  create(@Body() dto: CreateProductionInvoiceDto) {
    return this.productionInvoicesService.create(dto);
  }

  /**
   * KHSX gộp nhiều SKU thành 1 lệnh sản xuất để cắt chung (màn "Tối ưu cắt sắt").
   * Khai báo TRƯỚC mọi route ':id' để 'merge' không bị nuốt thành tham số id.
   * 22/12/2026 (quản lý chốt): Admin làm thay KHSX được (tạo lệnh, cắt riêng, gửi Sếp, trả lệnh về); Giám đốc vẫn duyệt.
   */
  @Post('merge')
  @RequirePermissions(CREATE)
  @RequireRole(BUSINESS_ROLES.PRODUCTION_PLANNER, DEFAULT_ROLES.ADMIN)
  merge(@Body() dto: MergeProductionInvoiceDto, @CurrentUser('id') userId: string) {
    return this.productionInvoicesService.mergeItems(dto, userId);
  }

  /**
   * KHSX chọn ĐÚNG 1 SKU và "Tiến hành cắt riêng" (màn "Tối ưu cắt sắt") - tạo cho nó 1 PI thường
   * của riêng nó (item vừa tạo từ PO chưa được gom vào PI nào, xem
   * ProductionInvoicesService.claimSolo()). Route không lồng dưới ':id' (khác addItem) vì item
   * lúc này CHƯA thuộc PI nào để lồng vào - khai báo trước mọi route ':id' cùng lý do 'merge' ở
   * trên.
   */
  @Post('items/:itemId/claim-solo')
  @RequirePermissions(CREATE)
  @RequireRole(BUSINESS_ROLES.PRODUCTION_PLANNER, DEFAULT_ROLES.ADMIN)
  claimSolo(@Param('itemId') itemId: string, @Body() dto: ClaimSoloDto) {
    return this.productionInvoicesService.claimSolo(itemId, dto);
  }

  @Get()
  @RequirePermissions(VIEW)
  findAll(@Query() query: PaginationQueryDto, @CurrentUser('id') userId: string) {
    return this.productionInvoicesService.findAll(query, userId);
  }

  @Get(':id')
  @RequirePermissions(VIEW)
  findOne(@Param('id') id: string, @CurrentUser('id') userId: string) {
    return this.productionInvoicesService.findOne(id, userId);
  }

  // LS3 19/11: đã gỡ PATCH /production-invoices/:id (sửa hạn chung PI - thủ kho có UPDATE lách được luật Đợt 9 "dòng đã
  // duyệt đổi mốc phải chờ Sếp") và POST /production-invoices/:id/items (thêm dòng vào PI đã duyệt / đợt gộp, bỏ qua
  // luồng đơn bán → tính cắt → tạo lệnh). FE không gọi cả 2; mốc sửa qua PATCH :id/items-deadlines / :id/items/:itemId.

  /**
   * Tính (hoặc tính lại) nhu cầu mua nguyên liệu cho "vật tư thành phẩm" (needsHan=false, vd
   * chân nhôm) của PI này theo PieceMaterialYield - kiểm tồn trước, tự tạo/refresh
   * PurchaseProposal. Gọi lại được nhiều lần để refresh trước khi Mua hàng submit (idempotent
   * trong khi còn NEW - xem PieceMaterialYieldPurchaseService).
   */
  @Post(':id/piece-material-yield-purchase-proposals')
  @RequirePermissions(PURCHASE_PROPOSAL_CREATE)
  computePieceMaterialYieldPurchaseProposals(@Param('id') id: string) {
    return this.pieceMaterialYieldPurchaseService.computeAndUpsertProposals(id);
  }

  /** "Sửa thời hạn" cả PI trong 1 giao dịch - lệnh gộp kiểm luật mốc cần sắt ≤ N ngày (xem UpdateItemsDeadlinesDto). */
  @Patch(':id/items-deadlines')
  @RequirePermissions(UPDATE)
  @RequireRole(BUSINESS_ROLES.PRODUCTION_PLANNER, DEFAULT_ROLES.ADMIN) // Phần A – Đợt 9 (YC2): chỉ KHSX (+ Admin) sửa mốc
  updateItemsDeadlines(
    @Param('id') id: string,
    @Body() dto: UpdateItemsDeadlinesDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.productionInvoicesService.updateItemsDeadlines(id, dto, {
      id: user.id,
      roles: user.roles,
    });
  }

  @Patch(':id/items/:itemId')
  @RequirePermissions(UPDATE)
  @RequireRole(BUSINESS_ROLES.PRODUCTION_PLANNER, DEFAULT_ROLES.ADMIN) // Phần A – Đợt 9 (YC2)
  updateItem(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() dto: UpdateProductionInvoiceItemDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.productionInvoicesService.updateItem(id, itemId, dto, {
      id: user.id,
      roles: user.roles,
    });
  }

  /**
   * Phần A – Đợt 2: nhập/sửa/xoá số LSX của 1 dòng SKU. KHSX (hoặc Admin) - quy tắc "đã duyệt chỉ bổ sung, đổi phải Admin"
   * do service kiểm theo roles của người gọi.
   */
  @Patch(':id/items/:itemId/lsx')
  @RequirePermissions(UPDATE)
  @RequireRole(BUSINESS_ROLES.PRODUCTION_PLANNER, DEFAULT_ROLES.ADMIN)
  updateItemLsx(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() dto: UpdateItemLsxDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.productionInvoicesService.updateItemLsx(id, itemId, dto.lsxCode, {
      id: user.id,
      roles: user.roles,
    });
  }

  // ─── KHSX (role PRODUCTION_PLANNER - đến từ User.isProductPlanner, KHÔNG phải mfgRole,
  // xem MFG_ROLE_TO_BUSINESS_ROLE) - cố ý siết hơn mock (mock không guard chỗ này) ──

  // Luồng mới 08/12/2026: bỏ 2 route KHSX gửi QLSX (send-to-qlsx, send-to-qlsx-batch) - KHSX gửi thẳng Sếp
  // (khsx-send-to-boss-batch bên dưới), lệnh cũ còn kẹt Chờ QLSX vẫn gửi được qua route đó.

  /** Luồng mới 08/12/2026: KHSX gửi THẲNG Sếp (bỏ bước QLSX duyệt lệnh), kèm kho thành phẩm chung cho lần gửi.
   *  Xem ProductionInvoicesService.sendBatchToBossByPlanner(). */
  @Post(':id/khsx-send-to-boss-batch')
  @RequirePermissions(UPDATE)
  @RequireRole(BUSINESS_ROLES.PRODUCTION_PLANNER, DEFAULT_ROLES.ADMIN)
  sendBatchToBossByPlanner(
    @Param('id') id: string,
    @Body() dto: SendBatchToBossDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.productionInvoicesService.sendBatchToBossByPlanner(
      id,
      dto.warehouseCode,
      dto.warehouseName,
      dto.workshopId,
      userId,
      dto.itemIds,
    );
  }

  /** Luồng mới 08/12/2026: KHSX trả lệnh CHƯA gửi Sếp về "Tối ưu cắt sắt" (thay QLSX từ chối ở luồng cũ).
   *  Xem ProductionInvoicesService.returnUnsentByPlanner(). */
  @Post(':id/khsx-return')
  @RequirePermissions(UPDATE)
  @RequireRole(BUSINESS_ROLES.PRODUCTION_PLANNER, DEFAULT_ROLES.ADMIN)
  returnUnsentByPlanner(
    @Param('id') id: string,
    @Body() dto: RejectItemDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.productionInvoicesService.returnUnsentByPlanner(id, dto.reason, userId);
  }

  // ─── QLSX (mfgRole = PRODUCTION_MANAGER) ────────────────────────────────────

  @Post(':id/items/:itemId/send-to-boss')
  @RequirePermissions(APPROVE)
  @RequireMfgRole(MfgRole.PRODUCTION_MANAGER)
  sendItemToBoss(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() dto: SendToBossDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.productionInvoicesService.sendItemToBoss(
      id,
      itemId,
      dto.warehouseCode,
      dto.warehouseName,
      dto.workshopId,
      userId,
    );
  }

  /** Gửi CẢ phiếu lên Sếp - mọi SKU đang chờ QLSX, dùng CHUNG 1 kho thành phẩm (ca hiếm cần kho
   *  khác nhau vẫn dùng route lẻ ở trên). Xem ProductionInvoicesService.sendBatchToBoss(). */
  @Post(':id/send-to-boss-batch')
  @RequirePermissions(APPROVE)
  @RequireMfgRole(MfgRole.PRODUCTION_MANAGER)
  sendBatchToBoss(
    @Param('id') id: string,
    @Body() dto: SendBatchToBossDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.productionInvoicesService.sendBatchToBoss(
      id,
      dto.warehouseCode,
      dto.warehouseName,
      dto.workshopId,
      userId,
      dto.itemIds,
    );
  }

  /**
   * Đổi xưởng cơ khí của cả lệnh (chỉ khi mọi SKU đang chờ QLSX / đã gửi Sếp / đã duyệt và chưa xuất sắt/vật tư).
   * 16/11/2026: chỉ KHSX (+ Admin) đổi; QLSX không còn quyền này. Từ 23/11/2026 không còn hàng đợi tổ để dời: tổ Hàn / Sơn xưởng mới tự thấy lệnh.
   */
  @Patch(':id/workshop')
  @RequirePermissions(UPDATE)
  @RequireRole(BUSINESS_ROLES.PRODUCTION_PLANNER, DEFAULT_ROLES.ADMIN)
  changeWorkshop(
    @Param('id') id: string,
    @Body() dto: ChangeWorkshopDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.productionInvoicesService.changeWorkshop(id, dto.workshopId, dto.reason, userId);
  }

  /**
   * Việc 1 gói màn Sếp: vật tư ngoài sắt phải mua thêm NẾU duyệt lệnh này (chỉ đọc, không khoá, cache 60 s). Chỉ Giám đốc + Admin.
   * Id không phải số -> 400 "Mã lệnh không hợp lệ" (câu lỗi không nêu id DB).
   */
  @Get(':id/approval-preview')
  @RequirePermissions(VIEW)
  getApprovalPreview(@Param('id') id: string, @CurrentUser() user: AuthenticatedUser) {
    // Câu 403 riêng của màn Giám đốc (RoleGuard chung ghi tên vai tiếng Anh) - nên kiểm vai tại đây.
    const roles = user?.roles ?? [];
    if (!roles.includes(BUSINESS_ROLES.BOSS) && !roles.includes(DEFAULT_ROLES.ADMIN)) {
      throw new ForbiddenException('Chỉ Giám đốc hoặc Admin xem được phần này');
    }
    if (!/^\d{1,19}$/.test(id) || BigInt(id) > 9223372036854775807n) {
      throw new BadRequestException('Mã lệnh không hợp lệ');
    }
    return this.productionInvoicesService.getApprovalPreview(BigInt(id));
  }

  /** Phần A: danh sách lệnh đang cần kiểm lại phương án cắt (đổi xưởng sau khi phương án đã duyệt). 2 segment để không bị ':id' nuốt. */
  @Get('cutting-recheck/pending')
  @RequirePermissions(VIEW)
  @RequireRole(BUSINESS_ROLES.PRODUCTION_PLANNER, DEFAULT_ROLES.ADMIN, BUSINESS_ROLES.BOSS)
  listCuttingRecheckPending() {
    return this.productionInvoicesService.listCuttingRecheckPending();
  }

  /** Phần A: KHSX bấm "Đã kiểm" phương án cắt sau khi lệnh đổi xưởng - tắt cờ, không tự tính lại. 08/12/2026: gói 1 từng chuyển
   *  việc này sang QLSX xưởng mới, IT chốt giữ cho KHSX như cũ. */
  @Post(':id/cutting-recheck/confirm')
  @RequirePermissions(UPDATE)
  @RequireRole(BUSINESS_ROLES.PRODUCTION_PLANNER, DEFAULT_ROLES.ADMIN)
  confirmCuttingRecheck(@Param('id') id: string, @CurrentUser('id') userId: string) {
    return this.productionInvoicesService.confirmCuttingRecheck(id, userId);
  }

  @Post(':id/items/:itemId/reject-by-qlsx')
  @RequirePermissions(APPROVE)
  @RequireMfgRole(MfgRole.PRODUCTION_MANAGER)
  rejectItemByQlsx(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() dto: RejectItemDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.productionInvoicesService.rejectItemByQlsx(id, itemId, dto.reason, userId);
  }

  /** Từ chối CẢ phiếu ở bước QLSX - mọi SKU đang chờ QLSX xử lý. Xem ProductionInvoicesService.
   *  rejectBatchByQlsx() - "duyệt theo PI, không theo từng SKU" (2026-08-24). */
  @Post(':id/reject-qlsx-batch')
  @RequirePermissions(APPROVE)
  @RequireMfgRole(MfgRole.PRODUCTION_MANAGER)
  rejectBatchByQlsx(
    @Param('id') id: string,
    @Body() dto: RejectItemDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.productionInvoicesService.rejectBatchByQlsx(id, dto.reason, userId);
  }

  // ─── Sếp (role BOSS) - duyệt cuối, mirror assertBossRole() trong mock ───────

  @Post(':id/items/:itemId/approve')
  @RequirePermissions(APPROVE)
  @RequireRole(BUSINESS_ROLES.BOSS)
  approveItem(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @CurrentUser('id') userId: string,
  ) {
    return this.productionInvoicesService.approveItem(id, itemId, userId);
  }

  @Post(':id/items/:itemId/reject')
  @RequirePermissions(APPROVE)
  @RequireRole(BUSINESS_ROLES.BOSS)
  rejectItem(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() dto: RejectItemDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.productionInvoicesService.rejectItem(id, itemId, dto.reason, userId);
  }

  // ─── Sếp duyệt/từ chối CẢ đợt gộp (PI.isMerged) ────────────────────────────
  // Tách khỏi 2 route :itemId/approve|reject có chủ đích: nhóm gộp cắt chung một cây sắt nên
  // không duyệt lẻ được, và từ chối là XOÁ cả đợt chứ không chỉ đổi trạng thái 1 SKU.

  @Post(':id/approve-batch')
  @RequirePermissions(APPROVE)
  @RequireRole(BUSINESS_ROLES.BOSS)
  approveBatch(@Param('id') id: string, @CurrentUser('id') userId: string) {
    return this.productionInvoicesService.approveBatch(id, userId);
  }

  @Post(':id/reject-batch')
  @RequirePermissions(APPROVE)
  @RequireRole(BUSINESS_ROLES.BOSS)
  rejectBatch(
    @Param('id') id: string,
    @Body() dto: RejectItemDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.productionInvoicesService.rejectBatch(id, dto.reason, userId);
  }

  /**
   * Vá điểm kẹt "SKU đã APPROVED nhưng ProductionOrder tạo thất bại" (race hiếm: BOM bị deactivate
   * đúng khoảnh khắc giữa 2 lệnh) - sự cố kỹ thuật cần ADMIN xử lý, không phải quyết định nghiệp vụ
   * của BOSS nên KHÔNG dùng permission APPROVE. FE phát hiện ca kẹt qua
   * `prodApprovalStatus=APPROVED && productionOrderId=null` (xem ProductionInvoiceItemResponseDto).
   */
  @Post(':id/items/:itemId/retry-production-order')
  @RequirePermissions(UPDATE)
  @RequireRole(DEFAULT_ROLES.ADMIN)
  retryProductionOrder(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @CurrentUser('id') userId: string,
  ) {
    return this.productionInvoicesService.retryProductionOrder(id, itemId, userId);
  }

  // ─── Chuyền kiểm (TRANSFER_CHECK) - thủ kho thành phẩm, mirror KhoChuyenKiemPage ─────

  /**
   * Gộp nhiều ProductionInvoiceItem 1 lần - "Bảng thống kê" (ThongKePagePlan.tsx).
   *
   * Path 1 segment 'transfer-check-batch' KHÔNG đụng ':id/items/:itemId/transfer-check' (4
   * segment) như tưởng, NHƯNG lại đụng '@Get(':id')' (findOne, dòng ~88 file này, cũng 1 segment)
   * - Nest khớp theo thứ tự đăng ký (findOne khai TRƯỚC), :id nuốt mất chuỗi làm id → 400 (phát
   * hiện qua browser thật 2026-08-31). Đổi sang 2 segment 'transfer-check/batch' - segment 2
   * 'batch' không trùng literal segment-2 nào sau ':id/' đã có nên hết khớp nhầm, bất kể thứ tự.
   */
  @Get('transfer-check/batch')
  @RequirePermissions(VIEW)
  listTransferCheckPiecesBatch(@Query('itemIds') itemIdsParam?: string) {
    if (!itemIdsParam) {
      throw new BadRequestException('Query itemIds là bắt buộc (phân tách bởi dấu phẩy)');
    }
    const itemIds = itemIdsParam
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    return this.productionInvoicesService.listTransferCheckPiecesBatch(itemIds);
  }

  @Get(':id/items/:itemId/transfer-check')
  @RequirePermissions(VIEW)
  listTransferCheckPieces(@Param('id') id: string, @Param('itemId') itemId: string) {
    return this.productionInvoicesService.listTransferCheckPieces(id, itemId);
  }

  @Post(':id/items/:itemId/transfer-check')
  @RequirePermissions(UPDATE)
  recordTransferCheck(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() dto: RecordTransferCheckDto,
    @CurrentUser('id') userId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.productionInvoicesService.recordTransferCheck(id, itemId, dto, userId, {
      roles: user.roles,
      warehouseScope: user.warehouseScope ?? null,
    });
  }

  /**
   * Admin quản lý ảnh lỗi kiểm chuyển kho (2026-09-11) - liệt kê PHẲNG toàn hệ thống, KHÔNG theo
   * item/PI. Path 2 segment 'transfer-check/defects' - CỐ Ý không dùng 1 segment
   * 'transfer-check-defects': @Get(':id') (findOne, khai TRƯỚC ở trên) sẽ nuốt mất bất kỳ path 1
   * segment nào thành id (đúng bug đã tự ghi chú ở 'transfer-check/batch' bên dưới) - 2 segment
   * không khớp pattern ':id' nên an toàn bất kể thứ tự khai báo.
   */
  @Get('transfer-check/defects')
  @RequirePermissions(VIEW)
  listTransferCheckDefects(@Query() query: PaginationQueryDto) {
    return this.productionInvoicesService.listTransferCheckDefects(query);
  }

  /**
   * Sửa/xóa ảnh - 2026-09-11 lần 2 (theo Sếp: "cho người nhập được sửa luôn"), mở cho CHÍNH người
   * đã ghi lần kiểm này, không chỉ ADMIN - bỏ `@RequireRole(ADMIN)`, check chuyển vào service vì
   * cần đọc dữ liệu record (checkedById). `@RequirePermissions(UPDATE)` giữ nguyên - WAREHOUSE_STAFF
   * đã có PRODUCTION_INVOICE:UPDATE sẵn.
   */
  @Patch('transfer-check/defects/:id/photo')
  @RequirePermissions(UPDATE)
  updateTransferCheckDefectPhoto(
    @Param('id') id: string,
    @Body() dto: UpdateTransferCheckDefectPhotoDto,
    @CurrentUser('id') userId: string,
    @CurrentUser('roles') roles: string[],
  ) {
    return this.productionInvoicesService.updateTransferCheckDefectPhoto(id, dto, userId, roles);
  }

  // ─── Đóng gói (PACKAGING) - thủ kho thành phẩm, mirror KhoDongGoiPage ───────────────

  /** Gộp nhiều ProductionInvoiceItem 1 lần - "Bảng thống kê" (ThongKePagePlan.tsx), cùng mẫu và
   *  cùng lý do đổi sang 2 segment như transfer-check/batch ở trên (tránh đụng '@Get(':id')'). */
  @Get('packaging/batch')
  @RequirePermissions(VIEW)
  getPackagingBatch(@Query('itemIds') itemIdsParam?: string) {
    if (!itemIdsParam) {
      throw new BadRequestException('Query itemIds là bắt buộc (phân tách bởi dấu phẩy)');
    }
    const itemIds = itemIdsParam
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    return this.productionInvoicesService.getPackagingBatch(itemIds);
  }

  @Get(':id/items/:itemId/packaging')
  @RequirePermissions(VIEW)
  getPackaging(@Param('id') id: string, @Param('itemId') itemId: string) {
    return this.productionInvoicesService.getPackaging(id, itemId);
  }

  @Post(':id/items/:itemId/packaging')
  @RequirePermissions(UPDATE)
  recordPackaging(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() dto: RecordPackagingDto,
    @CurrentUser('id') userId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.productionInvoicesService.recordPackaging(id, itemId, dto, userId, {
      roles: user.roles,
      warehouseScope: user.warehouseScope ?? null,
    });
  }

  // ─── CK / ĐG ghi tên (09/12/2026): thủ kho thành phẩm nhập thay công nhân ───────────────

  /** Công tắc + công nhân hợp lệ của kho chứa SKU (ô chọn người làm). Thủ kho đúng kho hoặc Admin. */
  @Get(':id/items/:itemId/fg-workers')
  @RequirePermissions(VIEW)
  listFgWorkers(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Query() query: FgEntryKindQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.productionInvoicesService.listFgWorkersForItem(id, itemId, query.kind, {
      roles: user.roles,
      warehouseScope: user.warehouseScope ?? null,
    });
  }

  /**
   * Các lần nhập gần nhất ("Lần nhập gần đây"). Path 2 đoạn 'fg-entry/recent' - CỐ Ý không dùng 1 đoạn: @Get(':id') (findOne,
   * khai TRƯỚC) sẽ nuốt path 1 đoạn thành id (cùng lý do 'transfer-check/batch').
   */
  @Get('fg-entry/recent')
  @RequirePermissions(VIEW)
  listRecentFgEntries(
    @Query() query: FgEntryRecentQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.productionInvoicesService.listRecentFgEntries(query.kind, query.limit ?? 20, {
      id: user.id,
      roles: user.roles,
    });
  }
}
