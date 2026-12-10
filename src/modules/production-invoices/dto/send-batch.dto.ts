import { ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMinSize, IsArray, IsOptional, IsString } from 'class-validator';
import { SendToBossDto } from './send-to-boss.dto';

/**
 * Gửi CẢ PHIẾU lên Sếp (send-to-boss-batch của QLSX cho lệnh cũ kẹt Chờ QLSX, khsx-send-to-boss-batch của KHSX), kèm kho thành
 * phẩm dùng CHUNG cho mọi SKU trong lần gửi này.
 *
 * `itemIds` BỎ TRỐNG = gửi mọi SKU đủ điều kiện của phiếu. Có giá trị = chỉ THU HẸP tập gửi (vd SKU khác kho thành phẩm gửi theo
 * từng nhóm kho), KHÔNG nới điều kiện trạng thái (SKU đã gửi rồi vẫn bị bỏ qua dù có trong danh sách).
 */
export class SendBatchToBossDto extends SendToBossDto {
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @IsString({ each: true })
  itemIds?: string[];
}
