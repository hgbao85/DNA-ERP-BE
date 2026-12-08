import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { MfgRole, PermissionAction } from '../../generated/prisma/client';
import { PERMISSION_MODULES } from '../../common/constants/permission-modules.constant';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequireMfgRole } from '../../common/decorators/require-mfg-role.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { AddKcsDefectReasonDto } from './dto/ck-dg-qr.dto';
import { CancelKcsCkDefectDto, RecordKcsCkDefectDto } from './dto/kcs-ck-defect.dto';
import { CkDgQrService } from './ck-dg-qr.service';
import { KcsCkDefectsService } from './kcs-ck-defects.service';

const floor = (action: PermissionAction) => ({ module: PERMISSION_MODULES.FLOOR_REPORT, action });

/**
 * Gói 1 đổi cách làm (anh Nhân 08/12/2026): KCS chuyền kiểm (tài khoản PIN, mfgRole KCS_CHUYEN_KIEM) ghi mảnh lỗi ở màn /floor khi
 * phần công nhân quét (CK_DG_QR) đang tắt - khác `ck-dg/kcs/*` (chỉ chạy khi bật công tắc). Xem KcsCkDefectsService.
 */
@ApiTags('KCS chuyền kiểm - ghi lỗi')
@ApiBearerAuth()
@Controller({ path: 'kcs-chuyen-kiem', version: '1' })
export class KcsCkDefectsController {
  constructor(
    private readonly service: KcsCkDefectsService,
    private readonly ckDg: CkDgQrService,
  ) {}

  /** Lệnh đang chạy có mảnh đã về chuyền kiểm chưa qua kiểm + danh mục nguyên nhân lỗi (tài khoản PIN không có quyền DEFECT_REASON). */
  @Get('items')
  @RequirePermissions(floor(PermissionAction.VIEW))
  @RequireMfgRole(MfgRole.KCS_CHUYEN_KIEM)
  async items() {
    const [items, defectReasons] = await Promise.all([
      this.service.listOpenItems(),
      this.ckDg.listDefectReasons(),
    ]);
    return { items, defectReasons };
  }

  @Get('defects')
  @RequirePermissions(floor(PermissionAction.VIEW))
  @RequireMfgRole(MfgRole.KCS_CHUYEN_KIEM)
  defects(@Query('itemId') itemId?: string) {
    return this.service.list(itemId);
  }

  @Post('defects')
  @RequirePermissions(floor(PermissionAction.CREATE))
  @RequireMfgRole(MfgRole.KCS_CHUYEN_KIEM)
  record(@Body() dto: RecordKcsCkDefectDto, @CurrentUser('id') userId: string) {
    return this.service.record(dto, userId);
  }

  @Post('defects/:id/cancel')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(floor(PermissionAction.CREATE))
  @RequireMfgRole(MfgRole.KCS_CHUYEN_KIEM)
  cancel(
    @Param('id') id: string,
    @Body() dto: CancelKcsCkDefectDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.service.cancel(id, dto, userId);
  }

  /** KCS tự thêm nguyên nhân lỗi (như câu 10 ngày 25/11), dùng được cả khi công tắc quét tắt. */
  @Post('defect-reasons')
  @RequirePermissions(floor(PermissionAction.CREATE))
  @RequireMfgRole(MfgRole.KCS_CHUYEN_KIEM)
  addDefectReason(@Body() dto: AddKcsDefectReasonDto) {
    return this.ckDg.addDefectReason(dto.label, { skipEnabledCheck: true });
  }
}
