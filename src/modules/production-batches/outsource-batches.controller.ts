import { Body, Controller, Get, Headers, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { PermissionAction } from '../../generated/prisma/client';
import { PERMISSION_MODULES } from '../../common/constants/permission-modules.constant';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { AuthenticatedUser } from '../../common/interfaces/jwt-payload.interface';
import { ReportGoBatchDto } from './dto/go-batch.dto';
import { OutsourceBatchesService } from './outsource-batches.service';

// Tài khoản xưởng gia công ngoài là thủ kho (WAREHOUSE_STAFF đã có STOCK:VIEW/UPDATE) - không thêm quyền mới. Service tự kiểm
// kho đang làm thuộc xưởng gia công ngoài (hoặc Admin); kết thúc lệnh chỉ KHSX / Admin.
const VIEW = { module: PERMISSION_MODULES.STOCK, action: PermissionAction.VIEW };
const UPDATE = { module: PERMISSION_MODULES.STOCK, action: PermissionAction.UPDATE };

/** Phú Tài (14/12/2026): xưởng gia công ngoài nhập khung hàn xong - xem OutsourceBatchesService. KCS chấm qua route chấm lô có sẵn. */
@ApiTags('Production Batches')
@ApiBearerAuth()
@Controller({ version: '1' })
export class OutsourceBatchesController {
  constructor(private readonly service: OutsourceBatchesService) {}

  @Get('outsource-batches/plan')
  @RequirePermissions(VIEW)
  getPlan(@CurrentUser() user: AuthenticatedUser) {
    return this.service.getPlan({ roles: user.roles, warehouseScope: user.warehouseScope ?? null });
  }

  @Post('production-orders/:id/outsource-batches')
  @RequirePermissions(UPDATE)
  report(
    @Param('id') id: string,
    @Body() dto: ReportGoBatchDto,
    @CurrentUser('id') userId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    return this.service.report(
      id,
      dto,
      userId,
      { roles: user.roles, warehouseScope: user.warehouseScope ?? null },
      idempotencyKey,
    );
  }

  @Post('production-invoices/:id/outsource-close')
  @RequirePermissions(VIEW)
  close(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.closeSteel(id, userId, user.roles);
  }
}
