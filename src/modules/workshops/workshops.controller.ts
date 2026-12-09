import { Body, Controller, Get, Param, Patch } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { DEFAULT_ROLES } from '../../common/constants/roles.constant';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequireRole } from '../../common/decorators/require-role.decorator';
import { UpdateWorkshopStatsEntryDto } from './dto/update-workshop-stats-entry.dto';
import { WorkshopsService } from './workshops.service';

@ApiTags('Workshops')
@ApiBearerAuth()
@Controller({ path: 'workshops', version: '1' })
export class WorkshopsController {
  constructor(private readonly workshopsService: WorkshopsService) {}

  /**
   * Danh mục xưởng đang dùng (id, tên, thứ tự) - dữ liệu tham chiếu ít nhạy cảm, MỌI người dùng đã đăng nhập đều đọc được
   * (JwtAuthGuard toàn cục vẫn bắt đăng nhập). 26/11/2026: trước đây đòi PRODUCTION_INVOICE:VIEW nên tổ trưởng Hàn / Sơn
   * (han, son) bị 403 mỗi lần mở khung Sản xuất. Quyền xem / sửa LỆNH sản xuất không đổi - chỉ danh mục xưởng được mở.
   */
  @Get()
  findAll() {
    return this.workshopsService.findActive();
  }

  /** Gói 2 (08/12/2026): chỉ ADMIN bật / tắt "thống kê nhập sản lượng thay công nhân" của xưởng. */
  @Patch(':id/stats-entry')
  @RequireRole(DEFAULT_ROLES.ADMIN)
  setStatsEntry(
    @Param('id') id: string,
    @Body() dto: UpdateWorkshopStatsEntryDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.workshopsService.setStatsEntry(id, dto.enabled, actorId);
  }
}
