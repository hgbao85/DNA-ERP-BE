import { BadRequestException, Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { PermissionAction } from '../../../generated/prisma/client';
import { PERMISSION_MODULES } from '../../../common/constants/permission-modules.constant';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../../common/decorators/require-permissions.decorator';
import { AuthenticatedUser } from '../../../common/interfaces/jwt-payload.interface';
import { CancelAssemblyDto, RecordAssemblyDto } from './assembly-records.dto';
import { AssemblyRecordsService } from './assembly-records.service';

const VIEW = { module: PERMISSION_MODULES.PRODUCTION_INVOICE, action: PermissionAction.VIEW };
const UPDATE = { module: PERMISSION_MODULES.PRODUCTION_INVOICE, action: PermissionAction.UPDATE };

/** Hàng gỗ/sofa (11/12/2026): thủ kho báo số bộ lắp ráp xong. Ghi: Admin / thủ kho thành phẩm đúng kho chứa SKU. */
@ApiTags('production-invoices')
@ApiBearerAuth()
@Controller({ path: 'production-invoices', version: '1' })
export class AssemblyRecordsController {
  constructor(private readonly service: AssemblyRecordsService) {}

  @Get('assembly/batch')
  @RequirePermissions(VIEW)
  getBatch(@Query('itemIds') itemIdsParam?: string) {
    if (!itemIdsParam) {
      throw new BadRequestException('Query itemIds là bắt buộc (phân tách bởi dấu phẩy)');
    }
    const itemIds = itemIdsParam
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    return this.service.getBatch(itemIds);
  }

  @Post('assembly-records/:recordId/cancel')
  @RequirePermissions(UPDATE)
  cancel(
    @Param('recordId') recordId: string,
    @Body() dto: CancelAssemblyDto,
    @CurrentUser('id') userId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.cancel(recordId, dto, userId, {
      roles: user.roles,
      warehouseScope: user.warehouseScope ?? null,
    });
  }

  @Get(':id/items/:itemId/assembly')
  @RequirePermissions(VIEW)
  get(@Param('id') id: string, @Param('itemId') itemId: string) {
    return this.service.getForItem(id, itemId);
  }

  @Post(':id/items/:itemId/assembly')
  @RequirePermissions(UPDATE)
  record(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() dto: RecordAssemblyDto,
    @CurrentUser('id') userId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.record(id, itemId, dto, userId, {
      roles: user.roles,
      warehouseScope: user.warehouseScope ?? null,
    });
  }
}
