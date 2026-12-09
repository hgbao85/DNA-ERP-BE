import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, Matches } from 'class-validator';

/**
 * "Sản lượng của tôi" của công nhân chuyền kiểm / đóng gói (09/12/2026): khoảng ngày lịch giờ VN. KHÔNG có `workerId` - số luôn là
 * của chính người đăng nhập (id lấy từ token).
 */
export class MyFgOutputQueryDto {
  @ApiPropertyOptional({
    description: 'Ngày bắt đầu YYYY-MM-DD (giờ VN). Mặc định: 7 ngày gần nhất.',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from phải dạng YYYY-MM-DD' })
  from?: string;

  @ApiPropertyOptional({
    description: 'Ngày kết thúc YYYY-MM-DD (giờ VN, gồm cả ngày này). Mặc định: hôm nay.',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to phải dạng YYYY-MM-DD' })
  to?: string;
}
