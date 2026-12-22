import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { DataHealthController } from './data-health.controller';
import { DataHealthService } from './data-health.service';

@Module({
  imports: [NotificationsModule],
  controllers: [DataHealthController],
  providers: [DataHealthService],
  // DailyJobsService gọi run('CRON') 2 lượt mỗi ngày - từ 0h và từ 12h giờ VN (hẹn giờ trong app, 2026-10-29; 2 lượt từ 21/12/2026).
  exports: [DataHealthService],
})
export class DataHealthModule {}
