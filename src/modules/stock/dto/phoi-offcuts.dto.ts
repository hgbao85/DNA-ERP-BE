import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

export const MAX_OFFCUT_LINES = 50;
const MAX_BAR_COUNT = 100_000;
const MAX_LENGTH_MM = 100_000;

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class OffcutLineDto {
  @ApiProperty() @IsString() @Matches(/^\d+$/) materialId!: string;
  @ApiProperty() @IsInt() @Min(1) @Max(MAX_LENGTH_MM) stockLengthMm!: number;
  @ApiProperty() @IsInt() @Min(1) @Max(MAX_BAR_COUNT) barCount!: number;
}

export class AddOffcutsDto {
  @ApiProperty() @IsString() @Matches(/^\d+$/) warehouseId!: string;

  @ApiProperty({ type: [OffcutLineDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_OFFCUT_LINES)
  @ValidateNested({ each: true })
  @Type(() => OffcutLineDto)
  lines!: OffcutLineDto[];

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class CountOffcutDto {
  @ApiProperty() @IsString() @Matches(/^\d+$/) warehouseId!: string;
  @ApiProperty() @IsString() @Matches(/^\d+$/) materialId!: string;
  @ApiProperty() @IsInt() @Min(1) @Max(MAX_LENGTH_MM) stockLengthMm!: number;
  @ApiProperty() @IsInt() @Min(0) @Max(MAX_BAR_COUNT) countedBarCount!: number;

  /** Số cây người sửa đang thấy trên màn; tồn thật đã khác thì 409. Ô chưa có cây phải đi đường nhập để qua luật chiều dài. */
  @ApiProperty()
  @IsNumber({ maxDecimalPlaces: 4 })
  @IsPositive({ message: 'Kho không còn cây này để đếm lại - bấm "Nhập khúc thừa"' })
  expectedBarCount!: number;

  @ApiProperty({ description: 'Lý do sửa (bắt buộc)' })
  @Transform(trim)
  @IsString()
  @MinLength(3, { message: 'Ghi lý do sửa số (ít nhất 3 ký tự)' })
  @MaxLength(500)
  note!: string;
}

export interface PhoiOffcutsResponse {
  /** Kho người xem được nhập / sửa; rỗng = chỉ xem. */
  editableWarehouses: { id: string; code: string; name: string }[];
  /** Loại sắt để chọn khi nhập; rỗng khi chỉ xem. */
  steels: { id: string; label: string }[];
  rows: {
    warehouseId: string;
    warehouseCode: string;
    warehouseName: string;
    materialId: string;
    label: string;
    stockLengthMm: number;
    qty: number;
    /** Phần đang giữ cho lệnh. */
    heldQty: number;
    /** Người xem đếm lại được ô này. */
    canCount: boolean;
  }[];
}
