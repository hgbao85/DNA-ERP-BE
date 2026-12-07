import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';

/** GET /booking-shipments/shipped?limit= - tối đa 50, mặc định 20. */
export class ShippedBookingQueryDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 50, default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

/** Phiếu xuất booking đã xác nhận (V15 đợt 2 E2E 05/12) - để liệt kê ở "Phiếu đã xuất gần đây". */
export class ShippedBookingDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  bookingNo!: string;

  @ApiProperty()
  customerName!: string;

  @ApiProperty({ nullable: true, type: String })
  warehouseCode!: string | null;

  @ApiProperty()
  shipSlipCode!: string;

  @ApiProperty({ type: [String], description: 'Ảnh phiếu xuất đã ký' })
  shipSlipUrls!: string[];

  @ApiProperty({ description: 'ISO 8601' })
  shippedAt!: string;

  @ApiProperty({ nullable: true, type: String })
  shippedByName!: string | null;

  @ApiProperty({ description: 'Tổng số bộ thực xuất của các dòng booking' })
  totalQty!: number;
}
