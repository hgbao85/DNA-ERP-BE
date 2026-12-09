import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsInt, IsOptional, IsString, Min } from 'class-validator';
import { ProcessStep } from '../../../generated/prisma/client';
import { PROCESS_STEPS } from '../../../common/constants/process-steps.constant';

/**
 * Lỗi C phần 1 - Phôi báo cắt chốt / pat theo TỒN CHUNG của xưởng (không chọn lệnh).
 * Body của POST /material-yield-recipes/shared-pool/step-batches. Xưởng: tài khoản có xưởng dùng xưởng đó (gửi xưởng khác -> 403),
 * tài khoản không có xưởng bắt buộc gửi `workshopId` (thiếu -> 400).
 */
export class CreateSharedPoolStepBatchDto {
  @ApiProperty()
  @IsString()
  recipeId!: string;

  @ApiProperty({ enum: PROCESS_STEPS })
  @IsEnum(ProcessStep)
  step!: ProcessStep;

  @ApiProperty()
  @IsInt()
  @Min(1)
  qty!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  workshopId?: string;

  /** Gói 2: công nhân đã làm. Xưởng bật thì bắt buộc (400 "Chọn công nhân đã làm"); xưởng tắt thì bỏ qua (người làm = người nhập). */
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  workerId?: string;
}

/** Body của POST /material-yield-recipes/shared-pool/step-bundles - gửi KCS các lần báo chưa gom của (kho, công thức, công đoạn). */
export class SubmitSharedPoolStepDto {
  @ApiProperty()
  @IsString()
  recipeId!: string;

  @ApiProperty({ enum: PROCESS_STEPS })
  @IsEnum(ProcessStep)
  step!: ProcessStep;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  workshopId?: string;
}

/** Query của GET /material-yield-recipes/shared-pool/summary. */
export class SharedPoolSummaryQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  workshopId?: string;
}

export interface SharedPoolSummaryStep {
  step: ProcessStep;
  /** Σ số công nhân đã báo ở công đoạn này (mọi lần báo từ lúc bật tồn chung, kể cả chưa gửi KCS). */
  reported: number;
  /** Số đã báo mà KCS chưa chấm xong (chưa gửi + đã gửi chờ chấm). */
  pendingKcs: number;
  /** Số đã được KCS chấm đạt (đã trừ lỗi + thiếu). */
  passed: number;
}

export interface SharedPoolSummaryRow {
  recipeId: string;
  outputMaterialCode: string;
  outputMaterialName: string;
  unit: string;
  inputMaterialCode: string;
  workshopId: string;
  workshopName: string;
  /** Tồn chung của vật tư ra ở kho của xưởng (có thể âm). */
  stock: number;
  /** Nhu cầu còn lại của các lệnh chưa xong của xưởng (đơn vị định mức). */
  demand: number;
  steps: SharedPoolSummaryStep[];
}
