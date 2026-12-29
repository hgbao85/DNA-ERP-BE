import { Module } from '@nestjs/common';
import { StockModule } from '../stock/stock.module';
import { SegmentStockModule } from '../segment-stock/segment-stock.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { CuttingProposalsController } from './cutting-proposals.controller';
import { CuttingProposalsService } from './cutting-proposals.service';
import { CutImportContextService } from './cut-import/cut-import-context.service';
import { CutImportController } from './cut-import/cut-import.controller';
import { CutImportService } from './cut-import/cut-import.service';
import { CutReimportService } from './cut-import/cut-reimport.service';
import { SolverClientService } from './solver-client.service';

@Module({
  imports: [StockModule, NotificationsModule, SegmentStockModule],
  controllers: [CuttingProposalsController, CutImportController],
  providers: [
    CuttingProposalsService,
    CutReimportService,
    CutImportContextService,
    CutImportService,
    SolverClientService,
  ],
  exports: [CuttingProposalsService, CutReimportService],
})
export class CuttingProposalsModule {}
