import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUrl,
  MaxLength,
  Min,
} from 'class-validator';
import { TransferCheckDefectHandling } from '../../../generated/prisma/client';

const URL_OPTS = { protocols: ['https', 'http'], require_protocol: true };

/**
 * Gói 1 đổi cách làm (Quản lý 08/12/2026): KCS chuyền kiểm ghi mảnh lỗi ở màn riêng. Số lỗi = frameQty + weaveQty + bothQty
 * (mảnh không đan chỉ có lỗi khung). Bắt buộc nguyên nhân + ≥1 ảnh.
 */
export class RecordKcsCkDefectDto {
  @ApiProperty() @IsString() @IsNotEmpty() productionInvoiceItemId!: string;
  @ApiProperty() @IsString() @IsNotEmpty() pieceId!: string;

  @ApiProperty({ description: 'Số mảnh lỗi khung' }) @IsInt() @Min(0) frameQty!: number;
  @ApiProperty({ description: 'Số mảnh lỗi đan' }) @IsInt() @Min(0) weaveQty!: number;
  @ApiProperty({ description: 'Số mảnh lỗi cả khung lẫn đan' }) @IsInt() @Min(0) bothQty!: number;

  @ApiProperty({ enum: TransferCheckDefectHandling })
  @IsEnum(TransferCheckDefectHandling, { message: 'Chọn sửa tại chỗ hay trả về làm lại' })
  handling!: TransferCheckDefectHandling;

  @ApiProperty()
  @IsString()
  @IsNotEmpty({ message: 'Chọn nguyên nhân lỗi' })
  defectReasonId!: string;

  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMinSize(1, { message: 'Chụp ít nhất 1 ảnh lỗi' })
  @ArrayMaxSize(10)
  @IsUrl(URL_OPTS, { each: true, message: 'Ảnh lỗi phải là đường dẫn hợp lệ' })
  photoUrls!: string[];

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) note?: string;

  @ApiPropertyOptional({
    description:
      'KCS đã xác nhận ghi tiếp dù tổng lỗi đã ghi + lần này vượt số mảnh đang chờ nhập đạt (mảnh sửa xong lỗi lại)',
  })
  @IsOptional()
  @IsBoolean()
  confirmOver?: boolean;
}

/** KCS ghi nhầm thì tự huỷ dòng đó, bắt buộc lý do (phụ 2, 08/12/2026). */
export class CancelKcsCkDefectDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty({ message: 'Ghi lý do huỷ' })
  @MaxLength(300)
  reason!: string;
}
