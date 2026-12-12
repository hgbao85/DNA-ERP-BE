import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, Matches, MaxLength, Min, MinLength } from 'class-validator';

/** Hàng gỗ/sofa (11/12/2026): thủ kho báo số bộ lắp ráp xong. */
export class RecordAssemblyDto {
  @ApiProperty({ description: 'Số bộ lắp ráp xong lần này' })
  @IsInt()
  @Min(1)
  setsAssembled!: number;

  @ApiPropertyOptional({
    description: 'Ngày lắp ráp YYYY-MM-DD (báo bù hôm trước). Bỏ trống = hôm nay',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Ngày lắp ráp phải dạng YYYY-MM-DD' })
  assembledOn?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class CancelAssemblyDto {
  @ApiProperty({ description: 'Lý do huỷ (báo nhầm...)' })
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

export interface AssemblyRecordDto {
  id: string;
  setsAssembled: number;
  assembledOn: string;
  note: string | null;
  reportedByName: string;
  createdAt: string;
  cancelledAt: string | null;
  cancelReason: string | null;
}

export interface AssemblyItemDto {
  itemId: string;
  /** Định mức có mảnh gỗ - không thì SKU không có bước lắp ráp. */
  hasWood: boolean;
  /** Số bộ của lệnh (trần lắp ráp). 0 khi chưa có lệnh xưởng. */
  orderQty: number;
  assembledSets: number;
  /**
   * Số bộ ĐỦ MẢNH ở kho thành phẩm (12/12/2026) = min theo mảnh của floor(mảnh đã về / số mảnh mỗi bộ). null = không chặn
   * (chưa có lệnh xưởng / định mức không có mảnh).
   */
  setsReadyByPieces: number | null;
  /** Tên mảnh giới hạn số bộ đủ mảnh (null khi không chặn). */
  limitingPieceName: string | null;
  /** Còn báo lắp được tối đa bao nhiêu bộ = min(số bộ của lệnh, số bộ đủ mảnh) − đã lắp, không âm. */
  maxAssemblable: number;
  records: AssemblyRecordDto[];
}

/** Màn danh sách: chỉ số tổng (không lịch sử, không tính trần mảnh). */
export type AssemblySummaryDto = Pick<
  AssemblyItemDto,
  'itemId' | 'hasWood' | 'orderQty' | 'assembledSets'
>;
