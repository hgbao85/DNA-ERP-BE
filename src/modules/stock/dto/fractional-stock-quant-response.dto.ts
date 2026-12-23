import { ApiProperty } from '@nestjs/swagger';
import { Exclude, Expose } from 'class-transformer';

/** Một dòng tồn LẺ của vật tư tính theo đơn vị đếm - danh sách cho thủ kho kiểm đếm rồi chỉnh về số nguyên (22/12/2026). */
@Exclude()
export class FractionalStockQuantResponseDto {
  @Expose() @ApiProperty() warehouseId!: string;
  @Expose() @ApiProperty() warehouseCode!: string;
  @Expose() @ApiProperty() materialId!: string;
  @Expose() @ApiProperty() materialCode!: string;
  @Expose() @ApiProperty() materialName!: string;
  @Expose() @ApiProperty() unit!: string;
  @Expose() @ApiProperty() spec!: string;
  @Expose() @ApiProperty() stockLengthMm!: number;
  @Expose() @ApiProperty() qty!: number;
  @Expose() @ApiProperty() availableQty!: number;
  /** Số nguyên gần nhất (Math.round(qty)) làm gợi ý điền sẵn vào ô Chỉnh. */
  @Expose() @ApiProperty() suggestedQty!: number;

  constructor(partial: Partial<FractionalStockQuantResponseDto>) {
    Object.assign(this, partial);
  }
}
