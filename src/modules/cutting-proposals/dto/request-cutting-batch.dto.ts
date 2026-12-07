import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { SolverOverrideDto } from '../../production-invoices/dto/solver-override.dto';

/** Tính cắt nháp đợt 4 (07/12/2026, anh Nhân câu 3 "cho chọn ít hơn số bộ"): số bộ muốn làm đợt này của 1 SKU. */
export class CuttingBatchItemQuantityDto {
  @ApiProperty({
    description: 'ProductionInvoiceItem.id - phải nằm trong productionInvoiceItemIds',
  })
  @IsString()
  productionInvoiceItemId!: string;

  @ApiProperty({ description: 'Số bộ làm đợt này (≥ 1, ≤ số bộ của dòng)' })
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  quantity!: number;
}

/**
 * KHSX bấm "Tính phương án cắt" ở màn "Tối ưu cắt sắt" (luồng "Solve trước → tạo PI", 2026-09-30):
 * chạy solver cho đúng tổ hợp SKU đang tick TRƯỚC khi có lệnh sản xuất nào. 1 SKU = cắt riêng, từ
 * 2 SKU = gộp đợt cắt chung. Thông số cắt (đặc cách %, cây riêng...) dùng CHUNG SolverOverrideDto
 * với 2 nút tạo lệnh sản xuất để luật kiểm không lệch nhau.
 */
export class RequestCuttingBatchDto extends SolverOverrideDto {
  @ApiProperty({ type: [String], description: 'ProductionInvoiceItem.id của các SKU chưa gom' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayUnique()
  @IsString({ each: true })
  productionInvoiceItemIds!: string[];

  @ApiPropertyOptional({
    type: [CuttingBatchItemQuantityDto],
    description:
      'Số bộ làm đợt này của từng SKU - bỏ trống (hoặc bằng số bộ của dòng) = làm đủ. Ít hơn: lúc tạo lệnh, phần còn lại tách thành dòng mới chờ lên lệnh sau.',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CuttingBatchItemQuantityDto)
  quantities?: CuttingBatchItemQuantityDto[];
}
