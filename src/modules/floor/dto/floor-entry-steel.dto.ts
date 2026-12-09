import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, Matches, Min } from 'class-validator';

const ID_PATTERN = /^[1-9]\d*$/;

/** Thống kê nhận sắt (thay tem "Khu nhận sắt"): chọn xưởng để xem lô chờ nhận. */
export class FloorEntrySteelQueryDto {
  @ApiProperty({ description: 'Id xưởng (số nguyên dương, dạng chuỗi)' })
  @IsString()
  @Matches(ID_PATTERN, { message: 'Mã xưởng phải là số nguyên dương' })
  workshopId!: string;
}

export class FloorEntryReceiveSteelDto extends FloorEntrySteelQueryDto {
  @ApiPropertyOptional({ description: 'Số cây thực nhận; bỏ trống = đúng số kho đã xuất' })
  @IsOptional()
  @IsInt({ message: 'Số cây nhận phải là số nguyên' })
  @Min(0, { message: 'Số cây nhận không được âm' })
  receivedBarCount?: number;
}
