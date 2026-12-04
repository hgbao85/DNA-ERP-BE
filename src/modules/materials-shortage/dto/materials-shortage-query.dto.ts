import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';

export const DEFAULT_HORIZON_DAYS = 14;

export class MaterialsShortageQueryDto {
  @ApiPropertyOptional({
    default: DEFAULT_HORIZON_DAYS,
    minimum: 7,
    maximum: 60,
    description: 'Số ngày nhìn trước kể từ hôm nay (nguyên, 7..60).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Số ngày nhìn trước phải là số nguyên' })
  @Min(7, { message: 'Số ngày nhìn trước tối thiểu là 7' })
  @Max(60, { message: 'Số ngày nhìn trước tối đa là 60' })
  horizonDays?: number;
}
