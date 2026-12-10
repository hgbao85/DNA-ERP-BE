import { Module } from '@nestjs/common';
import { BookingsModule } from '../bookings/bookings.module';
import { CuttingProposalsModule } from '../cutting-proposals/cutting-proposals.module';
import { SalesOrdersController } from './sales-orders.controller';
import { SalesOrdersService } from './sales-orders.service';

@Module({
  // Phần A – Đợt 10a: đăng ký controller bookings theo module nghiệp vụ Sales.
  // Tính cắt nháp đợt 5: huỷ dòng / đổi số thì huỷ nháp chưa tạo lệnh (CuttingProposalsService).
  imports: [BookingsModule, CuttingProposalsModule],
  controllers: [SalesOrdersController],
  providers: [SalesOrdersService],
  exports: [SalesOrdersService],
})
export class SalesOrdersModule {}
