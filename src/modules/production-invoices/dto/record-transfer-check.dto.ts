import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { IsSystemUploadUrl } from '../../../common/validators/system-upload-url.validator';

export class TransferCheckDefectDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  reason!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsSystemUploadUrl()
  imageUrl?: string;
}

export class RecordTransferCheckDto {
  @ApiProperty()
  @IsString()
  pieceId!: string;

  @ApiProperty()
  @IsInt()
  @Min(1)
  checkedQty!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;

  @ApiPropertyOptional({ type: [TransferCheckDefectDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TransferCheckDefectDto)
  defects?: TransferCheckDefectDto[];

  /** CK / ĐG ghi tên (09/12/2026): công nhân chuyền kiểm đã làm. Kho bật công tắc thì bắt buộc. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  workerId?: string;
}
