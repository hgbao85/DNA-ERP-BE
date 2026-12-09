import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, IsUUID, Min } from 'class-validator';

export class RecordPackagingDto {
  @ApiProperty()
  @IsInt()
  @Min(1)
  boxesPacked!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;

  /** CK / ĐG ghi tên (09/12/2026): công nhân đóng gói đã làm. Kho bật công tắc thì bắt buộc. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  workerId?: string;
}
