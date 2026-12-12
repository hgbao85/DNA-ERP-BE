import { Module } from '@nestjs/common';
import { StageHandoverModule } from '../stage-handover/stage-handover.module';
import { PalletsModule } from '../pallets/pallets.module';
import { FloorModule } from '../floor/floor.module';
import { MaterialIssuesModule } from '../material-issues/material-issues.module';
import { SteelIssuesModule } from '../steel-issues/steel-issues.module';
import { StockModule } from '../stock/stock.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { WeavingIssuesModule } from '../weaving-issues/weaving-issues.module';
import { PackagingIssuesModule } from '../packaging-issues/packaging-issues.module';
import { AccessoryIssuesModule } from '../accessory-issues/accessory-issues.module';
import { MaterialYieldIssuesModule } from '../material-yield-issues/material-yield-issues.module';
import { MaterialYieldRecipesModule } from '../material-yield-recipes/material-yield-recipes.module';
import { IssueSlipsController } from './issue-slips.controller';
import { IssueSlipsService } from './issue-slips.service';

@Module({
  imports: [
    StockModule,
    SteelIssuesModule,
    MaterialIssuesModule,
    WeavingIssuesModule,
    NotificationsModule,
    PackagingIssuesModule,
    AccessoryIssuesModule,
    MaterialYieldIssuesModule,
    MaterialYieldRecipesModule,
    FloorModule,
    StageHandoverModule,
    // Pallet Sơn (24/11/2026): dòng xuất đan quét pallet, xác nhận / huỷ phiếu giải phóng pallet.
    PalletsModule,
  ],
  controllers: [IssueSlipsController],
  providers: [IssueSlipsService],
})
export class IssueSlipsModule {}
