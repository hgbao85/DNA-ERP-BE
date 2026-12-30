import { ApiProperty } from '@nestjs/swagger';
import { Exclude, Expose } from 'class-transformer';

/** Vật tư tự làm đang dùng mà nguyên liệu cắt chưa được tính mua - xem loadMissingYieldRecipes(). */
@Exclude()
export class MissingYieldRecipeResponseDto {
  @Expose() @ApiProperty() materialId!: string;
  @Expose() @ApiProperty() materialCode!: string;
  @Expose() @ApiProperty() materialName!: string;
  @Expose() @ApiProperty() unit!: string;
  /** Có công thức nhưng đang tắt "Hoạt động". */
  @Expose() @ApiProperty() hasInactiveRecipe!: boolean;
  /** Đã có công thức nhưng chưa bật "Theo tồn chung". */
  @Expose() @ApiProperty() needsSharedPool!: boolean;
  @Expose() @ApiProperty({ type: [String] }) products!: string[];
  /** Mã lệnh đang mở có dùng vật tư này. */
  @Expose() @ApiProperty({ type: [String] }) lenhCodes!: string[];
  /** Tổng số cần theo định mức của các lệnh đang mở, không trừ phần đã làm. */
  @Expose() @ApiProperty() requiredQty!: number;

  constructor(partial: Partial<MissingYieldRecipeResponseDto>) {
    Object.assign(this, partial);
  }
}
