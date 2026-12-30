import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  Patch,
  Post,
  UseInterceptors,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  RealtimeEntityOn,
  RealtimeMutationInterceptor,
} from '../../realtime/realtime-mutation.interceptor';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { PermissionAction } from '../../generated/prisma/client';
import { PERMISSION_MODULES } from '../../common/constants/permission-modules.constant';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { RequireRole } from '../../common/decorators/require-role.decorator';
import { DEFAULT_ROLES } from '../../common/constants/roles.constant';
import { AuthenticatedUser } from '../../common/interfaces/jwt-payload.interface';
import { MaterialYieldRecipePurchaseService } from '../production-invoices/material-yield-recipe-purchase.service';
import { CreateMaterialYieldRecipeDto } from './dto/create-material-yield-recipe.dto';
import { UpdateMaterialYieldRecipeDto } from './dto/update-material-yield-recipe.dto';
import { MaterialYieldRecipesService } from './material-yield-recipes.service';

const VIEW = { module: PERMISSION_MODULES.MATERIAL_YIELD_RECIPE, action: PermissionAction.VIEW };
const CREATE = {
  module: PERMISSION_MODULES.MATERIAL_YIELD_RECIPE,
  action: PermissionAction.CREATE,
};
const UPDATE = {
  module: PERMISSION_MODULES.MATERIAL_YIELD_RECIPE,
  action: PermissionAction.UPDATE,
};
const DELETE = {
  module: PERMISSION_MODULES.MATERIAL_YIELD_RECIPE,
  action: PermissionAction.DELETE,
};

/** Admin quản lý định mức "vật tư thành phẩm không gắn piece" (vd chân nhôm <- thanh nhôm) - xem
 *  doc comment MaterialYieldRecipesService. */
@ApiTags('Material Yield Recipes')
@ApiBearerAuth()
@Controller({ version: '1' })
@RealtimeEntityOn('MATERIAL_YIELD_RECIPE')
@UseInterceptors(RealtimeMutationInterceptor)
export class MaterialYieldRecipesController {
  constructor(
    private readonly service: MaterialYieldRecipesService,
    private readonly moduleRef: ModuleRef,
  ) {}

  @Post('material-yield-recipes')
  @RequirePermissions(CREATE)
  create(@Body() dto: CreateMaterialYieldRecipeDto) {
    return this.service.create(dto);
  }

  @Get('material-yield-recipes')
  @RequirePermissions(VIEW)
  findAll() {
    return this.service.findAll();
  }

  /** Phải đứng trước route `:id`. */
  @Get('material-yield-recipes/missing')
  @RequirePermissions(VIEW)
  findMissing() {
    return this.service.findMissing();
  }

  @Get('material-yield-recipes/:id')
  @RequirePermissions(VIEW)
  findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  @Patch('material-yield-recipes/:id')
  @RequirePermissions(UPDATE)
  update(
    @Param('id') id: string,
    @Body() dto: UpdateMaterialYieldRecipeDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    // Bật / tắt tồn chung đổi cách mua, xuất, báo cắt của cả xưởng - quyền Định mức (module này) không đủ, chỉ Admin.
    if (dto.sharedPool !== undefined && !user.roles.includes(DEFAULT_ROLES.ADMIN)) {
      throw new ForbiddenException('Chỉ Admin được bật / tắt "Theo tồn chung" của công thức');
    }
    return this.service.update(id, dto);
  }

  /**
   * Admin "Tính mua tồn chung" (lỗi C, ngày bật / làm bù khi lượt tự động lỗi): chạy mua gộp chốt, pat cho mọi xưởng đang có nhu
   * cầu. Idempotent. Service mua nằm ở module Lệnh sản xuất (đã import module này) nên lấy qua ModuleRef, không import module
   * ngược lại (vòng phụ thuộc).
   */
  @Post('material-yield-recipes/shared-pool/recompute-purchase')
  @RequirePermissions(UPDATE)
  @RequireRole(DEFAULT_ROLES.ADMIN)
  recomputeSharedPoolPurchase() {
    return this.moduleRef
      .get(MaterialYieldRecipePurchaseService, { strict: false })
      .recomputeSharedPoolPurchase();
  }

  @Delete('material-yield-recipes/:id')
  @RequirePermissions(DELETE)
  remove(@Param('id') id: string) {
    return this.service.remove(id);
  }

  @Get('production-invoices/:id/material-yield-recipe-demand')
  @RequirePermissions(VIEW)
  getProductionDemand(@Param('id') id: string) {
    return this.service.getProductionDemand(id);
  }
}
