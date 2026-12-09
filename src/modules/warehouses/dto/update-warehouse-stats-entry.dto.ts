import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';
import { KeepRawValue } from '../../../common/validators/strict-type.decorators';

/** Admin bật / tắt "thủ kho nhập thay công nhân chuyền kiểm / đóng gói" của 1 kho thành phẩm (09/12/2026). */
export class UpdateWarehouseStatsEntryDto {
  @ApiProperty({
    description: 'true = bật (nhập chuyền kiểm / đóng gói phải chọn công nhân đã làm); false = tắt',
  })
  // Giữ giá trị gốc: không có thì enableImplicitConversion biến chuỗi "x" thành true và bật công tắc (tester-api 09/12).
  @KeepRawValue()
  @IsBoolean({ message: 'Giá trị bật / tắt phải là true hoặc false' })
  enabled!: boolean;
}
