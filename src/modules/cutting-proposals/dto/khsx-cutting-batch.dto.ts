import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

/** Gói 1 đổi cách làm (anh Nhân 08/12/2026, câu 3a): KHSX chọn xưởng cho các dòng SKU đang chờ trước khi QLSX tính. */
export class AssignBatchWorkshopDto {
  @ApiProperty({
    type: [String],
    description: 'ProductionInvoiceItem.id của các SKU chưa gom lệnh',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ArrayUnique()
  @IsString({ each: true })
  productionInvoiceItemIds!: string[];

  @ApiPropertyOptional({
    nullable: true,
    description: 'Workshop.id; null / bỏ trống = bỏ chọn xưởng',
  })
  @IsOptional()
  @IsString()
  workshopId?: string | null;
}

/** Gói 1 (câu 2a): KHSX "Trả lại" phương án QLSX tính, bắt buộc ghi lý do. */
export class ReturnBatchSolveDto {
  @ApiProperty({ description: 'Lý do trả lại (hao cao, sai máy, sai chiều dài cây...)' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}
