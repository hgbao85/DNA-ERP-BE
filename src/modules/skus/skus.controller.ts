import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseInterceptors,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { PermissionAction } from '../../generated/prisma/client';
import { PERMISSION_MODULES } from '../../common/constants/permission-modules.constant';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../common/constants/roles.constant';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../../common/interfaces/jwt-payload.interface';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { RequireRole } from '../../common/decorators/require-role.decorator';
import { CreateSkuDto } from './dto/create-sku.dto';
import { UpdateSkuDto } from './dto/update-sku.dto';
import { UpdateContainerLoadDto } from './dto/update-container-load.dto';
import { RejectBossDto } from './dto/reject-boss.dto';
import { ReviewQuotaDto } from './dto/review-quota.dto';
import { UpdateQuotaDto } from './dto/update-quota.dto';
import { SaveQuotaDraftDto } from './dto/save-quota-draft.dto';
import { SkusService } from './skus.service';
import {
  RealtimeEntityOn,
  RealtimeMutationInterceptor,
  SkipRealtimeMutation,
} from '../../realtime/realtime-mutation.interceptor';

const VIEW = { module: PERMISSION_MODULES.SKU, action: PermissionAction.VIEW };
const CREATE = { module: PERMISSION_MODULES.SKU, action: PermissionAction.CREATE };
const UPDATE = { module: PERMISSION_MODULES.SKU, action: PermissionAction.UPDATE };
const APPROVE = { module: PERMISSION_MODULES.SKU, action: PermissionAction.APPROVE };
const DELETE = { module: PERMISSION_MODULES.SKU, action: PermissionAction.DELETE };

@ApiTags('SKU')
@ApiBearerAuth()
@Controller({ path: 'skus', version: '1' })
@RealtimeEntityOn('SKU')
@UseInterceptors(RealtimeMutationInterceptor)
export class SkusController {
  constructor(private readonly skusService: SkusService) {}

  @Post()
  @RequirePermissions(CREATE)
  create(@Body() dto: CreateSkuDto, @CurrentUser('id') userId: string) {
    return this.skusService.create(dto, userId);
  }

  @Get()
  @RequirePermissions(VIEW)
  findAll(@Query() query: PaginationQueryDto) {
    return this.skusService.findAll(query);
  }

  // Loại dây/nệm Sales chọn khi lên đơn (từ định mức ACTIVE của sản phẩm). Khai báo TRƯỚC
  // ':id' để "order-options" không bị bắt làm id.
  @Get('order-options')
  @RequirePermissions(VIEW)
  getOrderOptions(@Query('mfgProductId') mfgProductId: string) {
    if (!mfgProductId) throw new BadRequestException('Thiếu mfgProductId');
    return this.skusService.getOrderOptions(mfgProductId);
  }

  @Get(':id')
  @RequirePermissions(VIEW)
  findOne(@Param('id') id: string) {
    return this.skusService.findOne(id);
  }

  // Lịch sử duyệt SKU (16/11/2026, xem sku-history.ts) - quyền xem SKU, không cần AUDIT_LOG như
  // GET /audit-logs, để KHSX/Spec/Sếp cùng thấy.
  @Get(':id/history')
  @RequirePermissions(VIEW)
  getHistory(@Param('id') id: string) {
    return this.skusService.getHistory(id);
  }

  // Sửa tên/mã SKU + khách hàng (KHSX) - CỐ Ý dùng CREATE, không dùng UPDATE: UPDATE trên SKU
  // module này riêng cho manh-quota/detail-quota (nhập định mức, việc của 4 account chuyên
  // trách - xem ghi chú PRODUCTION_PLANNER ở role-permissions.constant.ts), KHSX không có
  // UPDATE. Sửa thông tin SKU là việc của người tạo SKU nên đi chung quyền CREATE.
  @Patch(':id')
  @RequirePermissions(CREATE)
  update(@Param('id') id: string, @Body() dto: UpdateSkuDto) {
    return this.skusService.update(id, dto);
  }

  // Phần A – Đợt 1 (YC9): thùng + load cont của SKU. Sửa được ở MỌI trạng thái định mức (MfgProduct không bị khoá BOM).
  // Không thêm quyền mới: SKU:VIEW + vai trò NV định mức chi tiết / KHSX / Admin (RequireRole là OR, không tự cho Admin qua).
  @Patch(':id/container-load')
  @RequirePermissions(VIEW)
  @RequireRole(
    DEFAULT_ROLES.ADMIN,
    BUSINESS_ROLES.PRODUCTION_PLANNER,
    BUSINESS_ROLES.SPEC_ACCESSORY_PACKAGING_STAFF,
  )
  updateContainerLoad(
    @Param('id') id: string,
    @Body() dto: UpdateContainerLoadDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.skusService.updateContainerLoad(id, dto, userId);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(DELETE)
  remove(@Param('id') id: string) {
    return this.skusService.remove(id);
  }

  // ─── Manh quota (mảnh - Sắt/Dây/Đinh/Tán rút/Nút nhựa, nhập bởi acc Sắt, duyệt bởi KHSX) ──

  // actorRoles: chỉ dùng khi BomRevision của SKU này không còn DRAFT (đã qua Sếp duyệt cuối) -
  // cho phép Admin ghi đè định mức mà không cần quay lại luồng duyệt (xem
  // SkusService.resolveNonDraftOrAdminOverride()). Role khác bị chặn như trước.
  @Post(':id/manh-quota')
  @RequirePermissions(UPDATE)
  @RequireRole(BUSINESS_ROLES.SPEC_STEEL_STAFF, DEFAULT_ROLES.ADMIN)
  updateManhQuota(
    @Param('id') id: string,
    @Body() dto: UpdateQuotaDto,
    @CurrentUser('id') actorUserId: string,
    @CurrentUser('roles') actorRoles: string[],
  ) {
    return this.skusService.updateManhQuota(id, dto, actorUserId, actorRoles);
  }

  // Nháp tạm lưu (CHƯA gửi phê duyệt) - khôi phục khi đổi máy/mất mạng/sập nguồn giữa chừng. Bỏ
  // qua realtime: autosave debounce mỗi giây, phát bừa sẽ spam banner "dữ liệu đã đổi" cho mọi
  // client khác đang xem danh sách SKU (xem SkipRealtimeMutation).
  @Patch(':id/manh-quota/draft')
  @RequirePermissions(UPDATE)
  @RequireRole(BUSINESS_ROLES.SPEC_STEEL_STAFF, DEFAULT_ROLES.ADMIN)
  @SkipRealtimeMutation()
  saveManhDraft(@Param('id') id: string, @Body() dto: SaveQuotaDraftDto) {
    return this.skusService.saveManhDraft(id, dto);
  }

  @Delete(':id/manh-quota/draft')
  @RequirePermissions(UPDATE)
  @RequireRole(BUSINESS_ROLES.SPEC_STEEL_STAFF, DEFAULT_ROLES.ADMIN)
  @SkipRealtimeMutation()
  clearManhDraft(@Param('id') id: string) {
    return this.skusService.clearManhDraft(id);
  }

  @Post(':id/manh-quota/review')
  @RequirePermissions(APPROVE)
  reviewManhQuota(
    @Param('id') id: string,
    @Body() dto: ReviewQuotaDto,
    @CurrentUser('id') actorUserId: string,
  ) {
    return this.skusService.reviewManhQuota(id, dto, actorUserId);
  }

  // Mở lại mã ĐÃ DUYỆT để sửa nhánh mảnh rồi KHSX + Sếp duyệt lại (15/12/2026, xem SkusService.reopenForEdit).
  @Post(':id/manh-quota/reopen')
  @RequirePermissions(UPDATE)
  @RequireRole(BUSINESS_ROLES.SPEC_STEEL_STAFF, DEFAULT_ROLES.ADMIN)
  reopenManh(@Param('id') id: string) {
    return this.skusService.reopenForEdit(id, 'manh');
  }

  // Huỷ sửa lại: mỗi tài khoản định mức chỉ huỷ bản sửa của phần mình (mảnh / chi tiết), Admin huỷ cả SKU (xem SkusService.cancelReopen).
  @Post(':id/reopen/cancel')
  @RequirePermissions(UPDATE)
  @RequireRole(
    BUSINESS_ROLES.SPEC_STEEL_STAFF,
    BUSINESS_ROLES.SPEC_ACCESSORY_PACKAGING_STAFF,
    DEFAULT_ROLES.ADMIN,
  )
  cancelReopen(@Param('id') id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.skusService.cancelReopen(id, user.id, user.roles);
  }

  @Post(':id/approve-parts')
  @RequirePermissions(APPROVE)
  approveParts(@Param('id') id: string, @CurrentUser('id') actorUserId: string) {
    return this.skusService.approveParts(id, actorUserId);
  }

  // ─── Detail quota (chi tiết - Sơn/Phụ kiện/Bao bì, nhập bởi acc chi tiết, duyệt bởi KHSX) ──

  @Post(':id/detail-quota')
  @RequirePermissions(UPDATE)
  @RequireRole(BUSINESS_ROLES.SPEC_ACCESSORY_PACKAGING_STAFF, DEFAULT_ROLES.ADMIN)
  updateDetailQuota(
    @Param('id') id: string,
    @Body() dto: UpdateQuotaDto,
    @CurrentUser('id') actorUserId: string,
    @CurrentUser('roles') actorRoles: string[],
  ) {
    return this.skusService.updateDetailQuota(id, dto, actorUserId, actorRoles);
  }

  @Patch(':id/detail-quota/draft')
  @RequirePermissions(UPDATE)
  @RequireRole(BUSINESS_ROLES.SPEC_ACCESSORY_PACKAGING_STAFF, DEFAULT_ROLES.ADMIN)
  @SkipRealtimeMutation()
  saveDetailDraft(@Param('id') id: string, @Body() dto: SaveQuotaDraftDto) {
    return this.skusService.saveDetailDraft(id, dto);
  }

  @Delete(':id/detail-quota/draft')
  @RequirePermissions(UPDATE)
  @RequireRole(BUSINESS_ROLES.SPEC_ACCESSORY_PACKAGING_STAFF, DEFAULT_ROLES.ADMIN)
  @SkipRealtimeMutation()
  clearDetailDraft(@Param('id') id: string) {
    return this.skusService.clearDetailDraft(id);
  }

  @Post(':id/detail-quota/review')
  @RequirePermissions(APPROVE)
  reviewDetailQuota(
    @Param('id') id: string,
    @Body() dto: ReviewQuotaDto,
    @CurrentUser('id') actorUserId: string,
  ) {
    return this.skusService.reviewDetailQuota(id, dto, actorUserId);
  }

  // Mở lại mã ĐÃ DUYỆT để sửa nhánh chi tiết (xem reopenManh).
  @Post(':id/detail-quota/reopen')
  @RequirePermissions(UPDATE)
  @RequireRole(BUSINESS_ROLES.SPEC_ACCESSORY_PACKAGING_STAFF, DEFAULT_ROLES.ADMIN)
  reopenDetail(@Param('id') id: string) {
    return this.skusService.reopenForEdit(id, 'detail');
  }

  @Post(':id/approve-detail')
  @RequirePermissions(APPROVE)
  approveDetail(@Param('id') id: string, @CurrentUser('id') actorUserId: string) {
    return this.skusService.approveDetail(id, actorUserId);
  }

  // ─── Sếp (role BOSS) - duyệt cuối, mirror assertBossRole() trong mock ───────
  // Bước QLSX duyệt cục bộ (qlsx-review/request-boss-approval/reject-qlsx) đã bị bỏ khỏi
  // pipeline - approveDetail() ở trên chuyển thẳng KHSX -> Sếp.

  @Post(':id/approve')
  @RequirePermissions(APPROVE)
  @RequireRole(BUSINESS_ROLES.BOSS)
  approve(
    @Param('id') id: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser('id') actorUserId: string,
  ) {
    if (!idempotencyKey) {
      throw new BadRequestException('Header Idempotency-Key là bắt buộc');
    }
    return this.skusService.approve(id, idempotencyKey, actorUserId);
  }

  @Post(':id/reject-boss')
  @RequirePermissions(APPROVE)
  @RequireRole(BUSINESS_ROLES.BOSS)
  rejectByBoss(
    @Param('id') id: string,
    @Body() dto: RejectBossDto,
    @CurrentUser('id') actorUserId: string,
  ) {
    return this.skusService.rejectByBoss(id, dto.reason, actorUserId);
  }
}
