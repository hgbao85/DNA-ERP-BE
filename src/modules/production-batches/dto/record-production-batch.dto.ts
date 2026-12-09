import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsInt, IsOptional, IsString, Min } from 'class-validator';
import { MfgStage } from '../../../generated/prisma/client';

/** Body của POST /production-orders/:id/production-batches/record - "Lưu đợt" (Phôi/Hàn/Sơn,
 *  2026-09-09 mở rộng nhận cả 3 stage - trước đó CHỈ VTTP ChotPanel dùng PHOI). Mirror shape
 *  CreateProductionBatchDto. */
export class RecordProductionBatchDto {
  @ApiProperty({ enum: MfgStage, enumName: 'MfgStage' })
  @IsEnum(MfgStage)
  stage!: MfgStage;

  @ApiProperty()
  @IsString()
  pieceId!: string;

  @ApiProperty()
  @IsInt()
  @Min(1)
  qty!: number;

  /** Gói 2: công nhân đã làm. Xưởng bật thì bắt buộc (400 "Chọn công nhân đã làm"); xưởng tắt thì bỏ qua (người làm = người nhập). */
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  workerId?: string;
}
