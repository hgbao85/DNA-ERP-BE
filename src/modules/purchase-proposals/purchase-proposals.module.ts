import { Module } from '@nestjs/common';
import { StockModule } from '../stock/stock.module';
import { UploadsModule } from '../uploads/uploads.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { WarehouseTransfersModule } from '../warehouse-transfers/warehouse-transfers.module';
import { PurchaseProposalsController } from './purchase-proposals.controller';
import { PurchaseProposalsService } from './purchase-proposals.service';
import { PurchaseReceiptsController } from './purchase-receipts.controller';
import { PurchaseReceiptsService } from './purchase-receipts.service';
import { SupplierOrdersController } from './supplier-orders.controller';
import { SupplierOrdersService } from './supplier-orders.service';

@Module({
  // WarehouseTransfersModule: nhắc chuyển sắt lệnh xưởng gia công ngoài sau khi hàng mua về (Phú Tài 14/12/2026).
  imports: [StockModule, UploadsModule, NotificationsModule, WarehouseTransfersModule],
  controllers: [PurchaseProposalsController, SupplierOrdersController, PurchaseReceiptsController],
  providers: [PurchaseProposalsService, SupplierOrdersService, PurchaseReceiptsService],
  exports: [PurchaseProposalsService],
})
export class PurchaseProposalsModule {}
