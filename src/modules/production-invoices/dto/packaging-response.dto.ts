import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Exclude, Expose } from 'class-transformer';

@Exclude()
export class PackagingResponseDto {
  /** ProductionOrder.quantity - không qua PackagingBom (đó là định mức vật tư đóng gói). */
  @Expose() @ApiProperty() totalQty!: number;
  /** SUM(PackagingRecord.boxesPacked). */
  @Expose() @ApiProperty() packedQty!: number;
  @Expose() @ApiProperty() remainingQty!: number;
  /** Số bộ đóng được NGAY, cùng trần với lúc ghi (recordPackagingEntry). Không có ở API gộp packaging/batch. */
  @Expose() @ApiPropertyOptional() availableQty?: number;
  /** Số bộ đã qua KCS chuyền kiểm; null = không chặn theo chuyền kiểm (CK_DG_QR_ENABLED tắt). */
  @Expose() @ApiPropertyOptional({ type: Number, nullable: true }) setsPassed?: number | null;
  /** Số bộ đã đóng gói đang chuyển từ kho khác tới (giữ chỗ số lượng lệnh). */
  @Expose() @ApiPropertyOptional() inTransitQty?: number;

  constructor(partial: Partial<PackagingResponseDto>) {
    Object.assign(this, partial);
  }
}
