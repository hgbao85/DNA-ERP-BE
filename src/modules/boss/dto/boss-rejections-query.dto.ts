import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';

/** GET /boss/rejections - giá trị hợp lệ do service kiểm (câu báo lỗi tiếng Việt, không dùng câu mặc định của class-validator). */
export class BossRejectionsQueryDto {
  @ApiPropertyOptional({ description: 'SKU (mã hàng mới) hoặc LENH (lệnh SX) - bắt buộc.' })
  @IsOptional()
  @IsString()
  kind?: string;

  @ApiPropertyOptional({ description: 'Ngày bắt đầu YYYY-MM-DD (giờ VN), gồm cả ngày đó.' })
  @IsOptional()
  @IsString()
  from?: string;

  @ApiPropertyOptional({ description: 'Ngày kết thúc YYYY-MM-DD (giờ VN), gồm cả ngày đó.' })
  @IsOptional()
  @IsString()
  to?: string;

  @ApiPropertyOptional({ description: 'Con trỏ trang tiếp (nextCursor của trang trước).' })
  @IsOptional()
  @IsString()
  cursor?: string;
}
