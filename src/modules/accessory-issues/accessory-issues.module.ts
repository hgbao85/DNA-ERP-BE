import { Module } from '@nestjs/common';
import { StockModule } from '../stock/stock.module';
import { AccessoryIssuesController } from './accessory-issues.controller';
import { AccessoryIssuesService } from './accessory-issues.service';

@Module({
  imports: [StockModule],
  controllers: [AccessoryIssuesController],
  providers: [AccessoryIssuesService],
  exports: [AccessoryIssuesService],
})
export class AccessoryIssuesModule {}
