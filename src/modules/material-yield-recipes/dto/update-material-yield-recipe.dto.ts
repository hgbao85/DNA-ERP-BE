import { ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';
import { CreateMaterialYieldRecipeDto } from './create-material-yield-recipe.dto';

export class UpdateMaterialYieldRecipeDto extends PartialType(CreateMaterialYieldRecipeDto) {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  /** Lỗi C: bật / tắt "Theo tồn chung" (chỉ Admin). true = từ giờ chốt / pat đi theo tồn chung xưởng. */
  @ApiPropertyOptional({ description: 'Bật / tắt tồn chung (chỉ Admin)' })
  @IsOptional()
  @IsBoolean()
  sharedPool?: boolean;
}
