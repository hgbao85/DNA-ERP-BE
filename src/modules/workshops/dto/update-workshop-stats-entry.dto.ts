import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';
import { KeepRawValue } from '../../../common/validators/strict-type.decorators';

/** Admin bật / tắt "thống kê nhập sản lượng thay công nhân" của 1 xưởng (gói 2, 08/12/2026). */
export class UpdateWorkshopStatsEntryDto {
  @ApiProperty({
    description: 'true = bật thống kê nhập thay; false = tắt (công nhân tự báo như cũ)',
  })
  // Giữ giá trị gốc: không có thì enableImplicitConversion biến chuỗi "x" thành true (tester-api 09/12).
  @KeepRawValue()
  @IsBoolean({ message: 'Giá trị bật / tắt phải là true hoặc false' })
  enabled!: boolean;
}
