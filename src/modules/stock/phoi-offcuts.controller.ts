import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PermissionAction } from '../../generated/prisma/client';
import { PERMISSION_MODULES } from '../../common/constants/permission-modules.constant';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { AuthenticatedUser } from '../../common/interfaces/jwt-payload.interface';
import { AddOffcutsDto, CountOffcutDto, PhoiOffcutsResponse } from './dto/phoi-offcuts.dto';
import { PhoiOffcutsService } from './phoi-offcuts.service';

/** Khúc thừa giữ lại ở kho Phôi. Thống kê tổ Phôi không có quyền sửa kho chung nên quyền ghi kiểm trong service. */
@ApiTags('Phoi Offcuts')
@ApiBearerAuth()
@Controller({ path: 'phoi-offcuts', version: '1' })
@RequirePermissions({ module: PERMISSION_MODULES.STOCK, action: PermissionAction.VIEW })
export class PhoiOffcutsController {
  constructor(private readonly service: PhoiOffcutsService) {}

  @Get()
  @ApiOperation({ summary: 'Cây lẻ đang có ở kho Phôi, kèm kho người gọi được nhập' })
  list(@CurrentUser() user: AuthenticatedUser): Promise<PhoiOffcutsResponse> {
    return this.service.list(user);
  }

  @Post()
  @ApiOperation({ summary: 'Nhập khúc thừa giữ lại (nhiều dòng, cần Idempotency-Key)' })
  add(
    @Body() dto: AddOffcutsDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ saved: number }> {
    return this.service.add(dto, key, user);
  }

  @Post('count')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Đếm lại 1 ô cây lẻ, ghi phần chênh (cần Idempotency-Key)' })
  count(
    @Body() dto: CountOffcutDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.service.count(dto, key, user);
  }
}
