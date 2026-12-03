import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { ViTriKhoWarehouseQueryDto } from './vi-tri-kho.dto';

const ID = /^[1-9]\d*$/;
const ID_MESSAGE = 'Mã phải là số nguyên dương';

/** Lượt 6c: thủ kho đếm đầu kỳ 1 lần (ô, SKU, số bộ, lệnh nếu biết). Header Idempotency-Key bắt buộc. */
export class OpeningCountDto {
  @ApiProperty({ description: 'qrToken tem ô (hoặc nguyên link tem)' })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  locationToken!: string;

  @ApiProperty({ description: 'Id SKU (MfgProduct)' })
  @IsString()
  @Matches(ID, { message: ID_MESSAGE })
  mfgProductId!: string;

  @ApiProperty({ minimum: 1 })
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  qty!: number;

  @ApiPropertyOptional({ description: 'Id dòng SKU (lệnh / PO) nếu biết; bỏ trống = "chưa rõ PO"' })
  @IsOptional()
  @IsString()
  @Matches(ID, { message: ID_MESSAGE })
  itemId?: string;
}

/** Tìm SKU / lệnh của SKU khi đếm đầu kỳ. */
export class OpeningLookupQueryDto extends ViTriKhoWarehouseQueryDto {
  @ApiPropertyOptional({ description: 'Mã / tên SKU (ít nhất 2 ký tự)' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  @ApiPropertyOptional({ description: 'Id SKU - trả các lệnh / PO của SKU' })
  @IsOptional()
  @IsString()
  @Matches(ID, { message: ID_MESSAGE })
  mfgProductId?: string;
}

export class AssignPartDto {
  @ApiProperty({ description: 'Id dòng đơn hàng (PO) cùng SKU' })
  @IsString()
  @Matches(ID, { message: ID_MESSAGE })
  salesOrderItemId!: string;

  @ApiProperty({ minimum: 1 })
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  qty!: number;
}

/** Thủ kho chuyển hàng "chưa rõ PO" sang ô khác cùng kho (03/12/2026). Header Idempotency-Key bắt buộc. */
export class MoveUnassignedDto {
  @ApiProperty({ description: 'qrToken tem ô lấy ra' })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  fromToken!: string;

  @ApiProperty({ description: 'qrToken tem ô cất vào' })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  toToken!: string;

  @ApiProperty({ description: 'Id SKU (MfgProduct)' })
  @IsString()
  @Matches(ID, { message: ID_MESSAGE })
  mfgProductId!: string;

  @ApiProperty({ minimum: 1 })
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  qty!: number;
}

/** Câu 2b: Sales gán hàng "chưa rõ PO" của 1 ô cho 1 hoặc nhiều PO. Header Idempotency-Key bắt buộc. */
export class AssignUnassignedDto {
  @ApiProperty({ description: 'Id dòng hàng "chưa rõ PO" (FgUnassignedStock)' })
  @IsString()
  @Matches(ID, { message: ID_MESSAGE })
  unassignedId!: string;

  @ApiProperty({ type: [AssignPartDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => AssignPartDto)
  parts!: AssignPartDto[];
}
