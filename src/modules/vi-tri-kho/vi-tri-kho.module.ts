import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { BookingLoadService } from './booking-load.service';
import { FgOpeningService } from './fg-opening.service';
import { ViTriKhoController } from './vi-tri-kho.controller';
import { ViTriKhoService } from './vi-tri-kho.service';

/**
 * Vị trí kho Thành phẩm + soạn hàng theo booking + load từng cont (25/11/2026), bật bằng VI_TRI_KHO_ENABLED. Chỉ phụ thuộc Prisma.
 * CkDgQrModule dùng ViTriKhoService (cất khi báo đóng gói); BookingsModule chỉ import hàm thuần booking-ship-guard.ts (không vòng).
 */
@Module({
  // Lượt 6c (02/12/2026): đếm đầu kỳ báo Sales hàng "chưa rõ PO" (FgOpeningService).
  imports: [NotificationsModule],
  controllers: [ViTriKhoController],
  providers: [ViTriKhoService, BookingLoadService, FgOpeningService],
  exports: [ViTriKhoService],
})
export class ViTriKhoModule {}
