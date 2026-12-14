import { Module } from '@nestjs/common';
import { StageHandoverModule } from '../stage-handover/stage-handover.module';
import { MaterialYieldIssuesModule } from '../material-yield-issues/material-yield-issues.module';
import { StockModule } from '../stock/stock.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { SegmentStockModule } from '../segment-stock/segment-stock.module';
import { GoBatchesController } from './go-batches.controller';
import { GoBatchesService } from './go-batches.service';
import { OutsourceBatchesController } from './outsource-batches.controller';
import { OutsourceBatchesService } from './outsource-batches.service';
import { ProductionBatchesController } from './production-batches.controller';
import { ProductionBatchesService } from './production-batches.service';
import { SegmentLegacyConversionController } from './segment-legacy-conversion.controller';
import { SegmentLegacyConversionService } from './segment-legacy-conversion.service';

@Module({
  // MaterialYieldIssuesModule cho recordPieceStepBatch()/create() chặn "chưa nhận vật tư thì chưa
  // báo được" (2026-09-04) - xem MaterialYieldIssuesService.sumReceived().
  imports: [
    StockModule,
    MaterialYieldIssuesModule,
    NotificationsModule,
    SegmentStockModule,
    // Giao nhận giữa tổ (24/11/2026): cổng báo Hàn / Sơn theo hàng đã nhận.
    StageHandoverModule,
  ],
  // Tổ gỗ (12/12/2026): thủ kho Gỗ báo mảnh gỗ làm xong (GoBatchesController).
  controllers: [
    ProductionBatchesController,
    SegmentLegacyConversionController,
    GoBatchesController,
    // Phú Tài (14/12/2026): xưởng gia công ngoài nhập khung hàn xong + kết thúc lệnh.
    OutsourceBatchesController,
  ],
  // Chuyển đổi tồn đoạn cũ (13/11/2026) - cần phía trừ (service này) + phía cộng (SegmentStockModule).
  providers: [
    ProductionBatchesService,
    SegmentLegacyConversionService,
    GoBatchesService,
    OutsourceBatchesService,
  ],
  exports: [ProductionBatchesService],
})
export class ProductionBatchesModule {}
