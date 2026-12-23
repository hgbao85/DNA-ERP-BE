import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Exclude, Expose } from 'class-transformer';

/** "Cần xuất bao nhiêu phụ kiện" theo (lệnh SX, vật tư) - mirror PackagingIssuePlanItemResponseDto, nguồn định mức xem
 *  accessory-plan.util.ts (phụ kiện theo bộ + gỗ / vải / mút của mảnh gỗ). Không có trần Chuyền kiểm. */
@Exclude()
export class AccessoryIssuePlanItemResponseDto {
  @Expose() @ApiProperty() productionOrderId!: string;
  @Expose() @ApiProperty() poNumber!: string;
  @Expose() @ApiPropertyOptional({ nullable: true }) salesOrderCode!: string | null;
  @Expose() @ApiProperty() productName!: string;
  @Expose() @ApiProperty() materialId!: string;
  @Expose() @ApiProperty() materialCode!: string;
  @Expose() @ApiProperty() materialName!: string;
  @Expose() @ApiProperty() materialUnit!: string;
  /** Mã kho thật sẽ xuất (cùng cách tính với đóng gói - packagingSourceWarehouseCode). FE lọc theo mã này cho thủ kho. */
  @Expose() @ApiPropertyOptional({ nullable: true }) materialWarehouseCode!: string | null;
  /** Có phần từ mảnh gỗ (gỗ / vải / mút). */
  @Expose() @ApiProperty() fromWoodPiece!: boolean;
  /** Định mức × số bộ của lệnh. */
  @Expose() @ApiProperty() requiredQty!: number;
  /** Σ AccessoryIssue.issuedQty của (lệnh, vật tư). */
  @Expose() @ApiProperty() issuedQty!: number;
  /** requiredQty - issuedQty (không âm). */
  @Expose() @ApiProperty() remainingToIssue!: number;
  /** Rà soát 18/12/2026: số đang nằm trên phiếu XK chờ ký - ĐÃ trừ khỏi remainingToIssue (còn lập phiếu được). */
  @Expose() @ApiProperty() pendingSlipQty!: number;
  /** Vật tư tính theo đơn vị đếm (22/12/2026): remainingToIssue đã làm tròn lên, ô xuất chỉ nhận số nguyên. */
  @Expose() @ApiProperty() countable!: boolean;
  /** Tồn khả dụng ở kho xuất (đã trừ giữ chỗ của lệnh khác). null = vật tư chưa gán kho. */
  @Expose() @ApiPropertyOptional({ nullable: true }) availableQty!: number | null;

  constructor(partial: Partial<AccessoryIssuePlanItemResponseDto>) {
    Object.assign(this, partial);
  }
}
