import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PermissionAction } from '../../generated/prisma/client';
import { PERMISSION_MODULES } from '../../common/constants/permission-modules.constant';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { MaterialsShortageQueryDto } from './dto/materials-shortage-query.dto';
import { MaterialsShortageService } from './materials-shortage.service';
import type { MaterialsShortageResponse } from './materials-shortage.types';

/** Bản demo: dùng quyền PURCHASE_PROPOSAL:VIEW như "Vật tư cần về" nên không cần seed quyền mới. Chỉ đọc. */
@ApiTags('Materials Shortage')
@Controller({ path: 'materials-shortage', version: '1' })
export class MaterialsShortageController {
  constructor(private readonly service: MaterialsShortageService) {}

  @Get()
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Cảnh báo thiếu vật tư theo ngày: nhu cầu mọi lệnh đang chạy so với tồn và hàng đã đặt mua',
  })
  @RequirePermissions({
    module: PERMISSION_MODULES.PURCHASE_PROPOSAL,
    action: PermissionAction.VIEW,
  })
  get(@Query() query: MaterialsShortageQueryDto): Promise<MaterialsShortageResponse> {
    return this.service.get(query.horizonDays);
  }
}
