import { Body, Controller, Get, Headers, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { PermissionAction } from '../../generated/prisma/client';
import { PERMISSION_MODULES } from '../../common/constants/permission-modules.constant';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { AuthenticatedUser } from '../../common/interfaces/jwt-payload.interface';
import { ReportGoBatchDto } from './dto/go-batch.dto';
import { GoBatchesService } from './go-batches.service';

// Thủ kho (WAREHOUSE_STAFF) đã có STOCK:VIEW/UPDATE - không cần quyền mới (quyền trong constant không tự lên DB).
// Ghi: service tự kiểm đúng thủ kho kho Gỗ (hoặc Admin).
const VIEW = { module: PERMISSION_MODULES.STOCK, action: PermissionAction.VIEW };
const UPDATE = { module: PERMISSION_MODULES.STOCK, action: PermissionAction.UPDATE };

/** Tổ gỗ (12/12/2026): thủ kho Gỗ báo mảnh gỗ tổ gỗ làm xong - xem GoBatchesService. KCS chấm qua POST production-batches/:id/qc-review. */
@ApiTags('Production Batches')
@ApiBearerAuth()
@Controller({ version: '1' })
export class GoBatchesController {
  constructor(private readonly service: GoBatchesService) {}

  @Get('go-batches/plan')
  @RequirePermissions(VIEW)
  getPlan() {
    return this.service.getPlan();
  }

  @Post('production-orders/:id/go-batches')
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
}
