import { ClassSerializerInterceptor, MiddlewareConsumer, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';
import { ClsModule, ClsMiddleware } from 'nestjs-cls';
import { Request } from 'express';
import configuration, { AppConfig } from './config/configuration';
import {
  accountThrottleTracker,
  PER_IP_THROTTLER,
  throttleIp,
} from './common/throttle/throttle-tracker.util';
import { envValidationSchema } from './config/env.validation';
import { createPinoLoggerOptions } from './logger/pino-logger.config';
import { resolveCorrelationId } from './common/utils/correlation-id.util';
import { ServerTimingMiddleware } from './common/middleware/server-timing.middleware';
import { CorrelationIdMiddleware } from './common/middleware/correlation-id.middleware';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { ResponseInterceptor } from './common/interceptors/response.interceptor';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { PermissionsGuard } from './common/guards/permissions.guard';
import { MfgRoleGuard } from './common/guards/mfg-role.guard';
import { RoleGuard } from './common/guards/role.guard';
import { WarehouseScopeGuard } from './common/guards/warehouse-scope.guard';
import { PrismaModule } from './prisma/prisma.module';
import { WorkshopScopeModule } from './common/workshop-scope/workshop-scope.module';
import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { RolesModule } from './modules/roles/roles.module';
import { AuditLogModule } from './modules/audit-log/audit-log.module';
import { HealthModule } from './modules/health/health.module';
import { ExternalApiModule } from './modules/external/external-api.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { SystemConfigModule } from './modules/system-config/system-config.module';
import { DataHealthModule } from './modules/data-health/data-health.module';
import { MilestoneBoardModule } from './modules/milestone-board/milestone-board.module';
import { PieceSyncBoardModule } from './modules/piece-sync-board/piece-sync-board.module';
// 03/12: thiếu vật tư cả xưởng theo ngày.
import { MaterialsShortageModule } from './modules/materials-shortage/materials-shortage.module';
import { DailyJobsModule } from './modules/daily-jobs/daily-jobs.module';
// Gói màn Sếp (10/12/2026): Xem nhanh, lịch sử từ chối, tin 7 giờ sáng của Giám đốc.
import { BossModule } from './modules/boss/boss.module';
import { MaterialGroupsModule } from './modules/material-groups/material-groups.module';
import { SuppliersModule } from './modules/suppliers/suppliers.module';
import { DefectReasonsModule } from './modules/defect-reasons/defect-reasons.module';
import { WeavingPointsModule } from './modules/weaving-points/weaving-points.module';
import { WarehousesModule } from './modules/warehouses/warehouses.module';
import { CustomersModule } from './modules/customers/customers.module';
import { ProductsModule } from './modules/products/products.module';
import { MaterialsModule } from './modules/materials/materials.module';
import { OfficeSuppliesModule } from './modules/office-supplies/office-supplies.module';
import { SegmentSpecsModule } from './modules/segment-specs/segment-specs.module';
import { BomRevisionsModule } from './modules/bom-revisions/bom-revisions.module';
import { SalesOrdersModule } from './modules/sales-orders/sales-orders.module';
import { SkusModule } from './modules/skus/skus.module';
import { ProductionInvoicesModule } from './modules/production-invoices/production-invoices.module';
import { ProductionOrdersModule } from './modules/production-orders/production-orders.module';
import { CuttingProposalsModule } from './modules/cutting-proposals/cutting-proposals.module';
import { StockModule } from './modules/stock/stock.module';
import { SegmentStockModule } from './modules/segment-stock/segment-stock.module';
import { SegmentOveragesModule } from './modules/segment-overages/segment-overages.module';
import { WarehouseTransfersModule } from './modules/warehouse-transfers/warehouse-transfers.module';
import { UploadsModule } from './modules/uploads/uploads.module';
import { PurchaseProposalsModule } from './modules/purchase-proposals/purchase-proposals.module';
import { LenhCodesModule } from './modules/lenh-codes/lenh-codes.module';
import { SteelIssuesModule } from './modules/steel-issues/steel-issues.module';
import { FloorModule } from './modules/floor/floor.module';
import { NetworkAccessGuard } from './common/network/network-access.guard';
import { NetworkAccessModule } from './common/network/network-access.module';
import { CountableUnitsModule } from './common/countable-units/countable-units.module';
import { QcReviewsModule } from './modules/qc-reviews/qc-reviews.module';
import { WeavingIssuesModule } from './modules/weaving-issues/weaving-issues.module';
import { MaterialIssuesModule } from './modules/material-issues/material-issues.module';
import { IssueSlipsModule } from './modules/issue-slips/issue-slips.module';
import { StageHandoverModule } from './modules/stage-handover/stage-handover.module';
import { PalletsModule } from './modules/pallets/pallets.module';
import { CkDgQrModule } from './modules/ck-dg-qr/ck-dg-qr.module';
import { ViTriKhoModule } from './modules/vi-tri-kho/vi-tri-kho.module';
import { WeavingCoordinationModule } from './modules/weaving-coordination/weaving-coordination.module';
import { MaterialYieldIssuesModule } from './modules/material-yield-issues/material-yield-issues.module';
import { MaterialYieldRecipesModule } from './modules/material-yield-recipes/material-yield-recipes.module';
import { PackagingIssuesModule } from './modules/packaging-issues/packaging-issues.module';
import { AccessoryIssuesModule } from './modules/accessory-issues/accessory-issues.module';
import { ProductionBatchesModule } from './modules/production-batches/production-batches.module';
import { WorkQueueModule } from './modules/work-queue/work-queue.module';
import { RealtimeModule } from './realtime/realtime.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [configuration],
      validationSchema: envValidationSchema,
      validationOptions: { abortEarly: false },
    }),
    ClsModule.forRoot({
      global: true,
      middleware: {
        // Mounted manually in AppModule.configure() below, immediately followed by
        // CorrelationIdMiddleware, to guarantee the CLS context exists before anything
        // else in the request pipeline tries to read/write it.
        mount: false,
        generateId: true,
        idGenerator: (req: Request) => resolveCorrelationId(req),
      },
    }),
    LoggerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService<AppConfig, true>) =>
        createPinoLoggerOptions(configService),
    }),
    ThrottlerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService<AppConfig, true>) => {
        // B3 17/11: đếm theo NGƯỜI (cả nhà máy chung 1 IP) + 1 trần chung theo IP - xem throttle-tracker.util.ts.
        const ttl = configService.get('throttle.ttl', { infer: true }) * 1000;
        const jwt = new JwtService();
        const secret = configService.get('jwt.accessSecret', { infer: true });
        const verifyAccessToken = (token: string): string | null => {
          try {
            const payload = jwt.verify<{ sub?: unknown }>(token, { secret });
            return typeof payload.sub === 'string' ? payload.sub : null;
          } catch {
            return null;
          }
        };
        return {
          throttlers: [
            {
              name: 'default',
              ttl,
              limit: configService.get('throttle.limit', { infer: true }),
              getTracker: (req) => accountThrottleTracker(req, verifyAccessToken),
            },
            {
              name: PER_IP_THROTTLER,
              ttl,
              limit: configService.get('throttle.ipLimit', { infer: true }),
              getTracker: (req) => throttleIp(req),
            },
          ],
        };
      },
    }),
    PrismaModule,
    WorkshopScopeModule,
    AuthModule,
    UsersModule,
    RolesModule,
    AuditLogModule,
    HealthModule,
    ExternalApiModule,
    NotificationsModule,
    SystemConfigModule,
    DataHealthModule,
    MilestoneBoardModule,
    PieceSyncBoardModule,
    MaterialsShortageModule,
    DailyJobsModule,
    BossModule,
    MaterialGroupsModule,
    SuppliersModule,
    DefectReasonsModule,
    WeavingPointsModule,
    WarehousesModule,
    CustomersModule,
    ProductsModule,
    MaterialsModule,
    OfficeSuppliesModule,
    SegmentSpecsModule,
    BomRevisionsModule,
    SalesOrdersModule,
    SkusModule,
    ProductionInvoicesModule,
    ProductionOrdersModule,
    CuttingProposalsModule,
    StockModule,
    SegmentStockModule,
    SegmentOveragesModule,
    WarehouseTransfersModule,
    UploadsModule,
    PurchaseProposalsModule,
    LenhCodesModule,
    SteelIssuesModule,
    FloorModule,
    QcReviewsModule,
    WeavingIssuesModule,
    MaterialIssuesModule,
    IssueSlipsModule,
    StageHandoverModule,
    PalletsModule,
    // Chuyền kiểm + Đóng gói bằng quét QR (24/11/2026, CK_DG_QR_ENABLED)
    CkDgQrModule,
    // Vị trí kho Thành phẩm + soạn hàng theo booking + load cont (25/11/2026, VI_TRI_KHO_ENABLED)
    ViTriKhoModule,
    // Điều phối đan: bảng theo dõi điểm đan + ghi chú / lời hẹn có nhắc (25/11/2026, DIEU_PHOI_DAN_ENABLED)
    WeavingCoordinationModule,
    MaterialYieldIssuesModule,
    MaterialYieldRecipesModule,
    PackagingIssuesModule,
    AccessoryIssuesModule,
    ProductionBatchesModule,
    WorkQueueModule,
    RealtimeModule,
    NetworkAccessModule,
    CountableUnitsModule,
  ],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    // Ngay sau JwtAuthGuard (cần request.user): công nhân ngoài mạng công ty bị chặn mọi request (2026-10-13).
    { provide: APP_GUARD, useClass: NetworkAccessGuard },
    { provide: APP_GUARD, useClass: PermissionsGuard },
    { provide: APP_GUARD, useClass: MfgRoleGuard },
    { provide: APP_GUARD, useClass: RoleGuard },
    { provide: APP_GUARD, useClass: WarehouseScopeGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    { provide: APP_INTERCEPTOR, useClass: ResponseInterceptor },
    { provide: APP_INTERCEPTOR, useClass: ClassSerializerInterceptor },
  ],
})
export class AppModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(ClsMiddleware, ServerTimingMiddleware, CorrelationIdMiddleware).forRoutes('*');
  }
}
