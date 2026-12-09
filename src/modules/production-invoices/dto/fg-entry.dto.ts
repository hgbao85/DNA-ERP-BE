import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

/** CK / ĐG ghi tên (09/12/2026): query `?kind=` của 2 route đọc cho thủ kho thành phẩm. */
export class FgEntryKindQueryDto {
  @ApiProperty({ enum: ['TRANSFER_CHECK', 'PACKAGING'] })
  @IsIn(['TRANSFER_CHECK', 'PACKAGING'], {
    message: 'Loại không hợp lệ (TRANSFER_CHECK / PACKAGING)',
  })
  kind!: 'TRANSFER_CHECK' | 'PACKAGING';
}

export class FgEntryRecentQueryDto extends FgEntryKindQueryDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 50, default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

export class FgWorkerOptionDto {
  @ApiProperty() id!: string;
  @ApiProperty() name!: string;
  @ApiProperty() username!: string;
  @ApiProperty() pinPending!: boolean;
}

export class FgWorkersResponseDto {
  @ApiProperty() enabled!: boolean;
  @ApiProperty({ type: String, nullable: true }) warehouseCode!: string | null;
  @ApiProperty({ type: String, nullable: true }) warehouseName!: string | null;
  @ApiProperty({ type: [FgWorkerOptionDto] }) workers!: FgWorkerOptionDto[];
}

export class FgEntryRecentItemDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: ['TRANSFER_CHECK', 'PACKAGING'] }) kind!: 'TRANSFER_CHECK' | 'PACKAGING';
  @ApiProperty() at!: Date;
  @ApiProperty() piId!: string;
  @ApiProperty() piCode!: string;
  @ApiProperty() itemId!: string;
  @ApiProperty() sku!: string;
  @ApiProperty({ type: String, nullable: true }) pieceName!: string | null;
  @ApiProperty() qty!: number;
  @ApiProperty({ type: String, nullable: true }) workerId!: string | null;
  @ApiProperty({ type: String, nullable: true }) workerName!: string | null;
  @ApiProperty() enteredById!: string;
  @ApiProperty() enteredByName!: string;
  @ApiProperty({ type: String, nullable: true }) warehouseCode!: string | null;
}
