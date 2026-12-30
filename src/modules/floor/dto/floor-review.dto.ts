import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString } from 'class-validator';
import { FLOOR_WORKER_STAGES, FloorWorkerStage } from './floor-worker.dto';

export class FloorReviewQueryDto {
  @ApiProperty({ enum: FLOOR_WORKER_STAGES })
  @IsIn(FLOOR_WORKER_STAGES)
  stage!: FloorWorkerStage;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  productionInvoiceId?: string;
}

export class ScanContextQueryDto {
  @ApiPropertyOptional({ description: 'PI cũ của tổ để bù lỗi - mặc định PI đang chạy' })
  @IsOptional()
  @IsString()
  productionInvoiceId?: string;
}
