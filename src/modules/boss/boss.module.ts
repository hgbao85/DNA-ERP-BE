import { Module } from '@nestjs/common';
import { MaterialsDueModule } from '../materials-due/materials-due.module';
import { MilestoneBoardModule } from '../milestone-board/milestone-board.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { BossController } from './boss.controller';
import { BossDigestService } from './boss-digest.service';
import { BossOverviewService } from './boss-overview.service';
import { BossRejectionsService } from './boss-rejections.service';

/**
 * Gói màn Sếp (10/12/2026): Xem nhanh (việc 3), xem lại lệnh / SKU đã từ chối (việc 7 phần đọc), tin 7 giờ sáng (việc 4 phần dựng +
 * gửi). Không import DailyJobsModule và không đổi DailyJobsService - tin sáng Giám đốc có hẹn giờ riêng.
 */
@Module({
  imports: [MilestoneBoardModule, MaterialsDueModule, NotificationsModule],
  controllers: [BossController],
  providers: [BossOverviewService, BossRejectionsService, BossDigestService],
  exports: [BossOverviewService],
})
export class BossModule {}
