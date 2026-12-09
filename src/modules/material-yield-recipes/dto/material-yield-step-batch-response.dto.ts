import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Exclude, Expose } from 'class-transformer';
import { ProcessStep } from '../../../generated/prisma/client';
import { PROCESS_STEPS } from '../../../common/constants/process-steps.constant';

@Exclude()
export class MaterialYieldStepBatchResponseDto {
  @Expose() @ApiProperty() id!: string;
  /** null = lần báo tồn chung của xưởng (lỗi C 07/12/2026). */
  @Expose() @ApiProperty({ type: String, nullable: true }) productionInvoiceId!: string | null;
  @Expose() @ApiPropertyOptional({ type: String, nullable: true }) warehouseId?: string | null;
  @Expose() @ApiProperty() recipeId!: string;
  @Expose() @ApiProperty({ enum: PROCESS_STEPS }) step!: ProcessStep;
  @Expose() @ApiProperty() qty!: number;
  @Expose() @ApiProperty() reportedAt!: Date;
  @Expose() @ApiProperty() reportedById!: string;
  /** Gói 2: người làm (công nhân); không có ở dòng cũ chưa điền. */
  @Expose() @ApiProperty({ type: String, nullable: true }) workerId!: string | null;

  constructor(partial: Partial<MaterialYieldStepBatchResponseDto>) {
    Object.assign(this, partial);
  }
}
