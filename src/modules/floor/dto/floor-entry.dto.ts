import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { STATS_ENTRY_STAGES } from '../floor-actor';
import { ScanReportDto } from './floor-scan.dto';

const ID_PATTERN = /^[1-9]\d*$/;

/** Query chung của danh sách máy / công nhân / lần nhập gần đây: xưởng + tổ. */
export class FloorEntryListQueryDto {
  @ApiProperty({ description: 'Id xưởng (số nguyên dương, dạng chuỗi)' })
  @IsString()
  @Matches(ID_PATTERN, { message: 'Mã xưởng phải là số nguyên dương' })
  workshopId!: string;

  @ApiProperty({ enum: STATS_ENTRY_STAGES })
  @IsIn(STATS_ENTRY_STAGES, { message: 'Chỉ chọn tổ Phôi, Hàn, Sơn' })
  stage!: (typeof STATS_ENTRY_STAGES)[number];
}

/** Query của `GET /floor/entry/workers/unassigned-count` (09/12/2026): chỉ tổ, không theo xưởng. */
export class FloorEntryUnassignedQueryDto {
  @ApiProperty({ enum: STATS_ENTRY_STAGES })
  @IsIn(STATS_ENTRY_STAGES, { message: 'Chỉ chọn tổ Phôi, Hàn, Sơn' })
  stage!: (typeof STATS_ENTRY_STAGES)[number];
}

export class FloorEntryRecentQueryDto extends FloorEntryListQueryDto {
  @ApiPropertyOptional({ description: 'Số dòng tối đa (mặc định 20, tối đa 100)' })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (value === undefined ? value : Number(value)))
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class FloorEntryContextQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  productionInvoiceId?: string;

  @ApiPropertyOptional({ description: 'Công nhân đã chọn (chọn trước khi chọn mảnh ở Hàn / Sơn)' })
  @IsOptional()
  @IsString()
  workerId?: string;
}

/** Thân của POST /floor/entry/workstations/:id/reports = ScanReportDto + người làm (bắt buộc). */
export class FloorEntryReportDto extends ScanReportDto {
  /** Bắt buộc, nhưng kiểm ở service để câu 400 đúng 1 chuỗi "Chọn công nhân đã làm" (không phải mảng câu của pipe). */
  @ApiProperty({ description: 'Công nhân đã làm (FLOOR_WORKER đúng xưởng + tổ của máy)' })
  @IsOptional()
  @IsString()
  workerId?: string;
}
