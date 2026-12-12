import { BadRequestException, Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { PermissionAction } from '../../generated/prisma/client';
import { PERMISSION_MODULES } from '../../common/constants/permission-modules.constant';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { AccessoryIssuesService } from './accessory-issues.service';

// Dùng chung quyền xem với xuất đóng gói: cùng thủ kho Phụ kiện / Thành phẩm, cùng màn "Xuất theo đơn hàng" - không thêm
// module quyền mới (quyền trong constant không tự lên DB).
const VIEW = { module: PERMISSION_MODULES.PACKAGING_ISSUE, action: PermissionAction.VIEW };

@ApiTags('Accessory Issues')
@ApiBearerAuth()
@Controller({ version: '1' })
export class AccessoryIssuesController {
  constructor(private readonly accessoryIssuesService: AccessoryIssuesService) {}

  /** Phụ kiện theo lệnh (12/12/2026): gộp nhiều lệnh SX 1 lần - cùng mẫu GET /packaging-issues/plan. Xuất đi phiếu XK
   *  (IssueSlipsService, dòng ACCESSORY). */
  @Get('accessory-issues/plan')
  @RequirePermissions(VIEW)
  getBulkPlan(@Query('productionOrderIds') productionOrderIds?: string) {
    if (!productionOrderIds) {
      throw new BadRequestException(
        'Query productionOrderIds là bắt buộc (phân tách bởi dấu phẩy)',
      );
    }
    const ids = productionOrderIds
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    return this.accessoryIssuesService.getBulkPlan(ids);
  }
}
