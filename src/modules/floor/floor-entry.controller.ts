import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  Query,
  UseInterceptors,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../../common/interfaces/jwt-payload.interface';
import { CreateMaterialYieldStepBatchDto } from '../material-yield-recipes/dto/create-material-yield-step-batch.dto';
import {
  CreateSharedPoolStepBatchDto,
  SubmitSharedPoolStepDto,
} from '../material-yield-recipes/dto/shared-pool-step.dto';
import { SubmitMaterialYieldStepDto } from '../material-yield-recipes/dto/submit-material-yield-step.dto';
import { CreatePieceStepBatchDto } from '../production-batches/dto/create-piece-step-batch.dto';
import { CreateProductionBatchDto } from '../production-batches/dto/create-production-batch.dto';
import { RecordProductionBatchDto } from '../production-batches/dto/record-production-batch.dto';
import { SubmitPieceStepDto } from '../production-batches/dto/submit-piece-step.dto';
import {
  FloorEntryContextQueryDto,
  FloorEntryListQueryDto,
  FloorEntryPalletPaintDto,
  FloorEntryPalletQueryDto,
  FloorEntryRecentQueryDto,
  FloorEntryReportDto,
  FloorEntryUnassignedQueryDto,
} from './dto/floor-entry.dto';
import { FloorEntryReceiveSteelDto, FloorEntrySteelQueryDto } from './dto/floor-entry-steel.dto';
import { FloorEntryService } from './floor-entry.service';
import { FloorRealtimeInterceptor } from './floor-realtime.interceptor';

/**
 * Gói 2 (08/12/2026): thống kê / Admin nhập sản lượng thay công nhân ở xưởng bật công tắc.
 *
 * KHÔNG gắn @RequirePermissions / @RequireMfgRole / @RequireRole: tài khoản thống kê là thủ kho (không mfgRole, không có quyền
 * FLOOR_REPORT) nên guard theo vai chặn oan; nới guard thì thủ kho thường lọt qua. JwtAuthGuard toàn cục vẫn bắt đăng nhập, quyền
 * (statsStages chứa tổ, hoặc ADMIN) kiểm trong FloorEntryService, đọc từ DB mỗi lần. Phát realtime như FloorController.
 */
@ApiTags('Floor (nhập thay công nhân)')
@ApiBearerAuth()
@Controller({ path: 'floor/entry', version: '1' })
@UseInterceptors(FloorRealtimeInterceptor)
export class FloorEntryController {
  constructor(private readonly entry: FloorEntryService) {}

  @Get('scope')
  scope(@CurrentUser('id') userId: string) {
    return this.entry.getScope(userId);
  }

  @Get('workstations')
  workstations(@Query() query: FloorEntryListQueryDto, @CurrentUser('id') userId: string) {
    return this.entry.listWorkstations(userId, query);
  }

  @Get('workers')
  workers(@Query() query: FloorEntryListQueryDto, @CurrentUser('id') userId: string) {
    return this.entry.listWorkers(userId, query);
  }

  @Get('workers/unassigned-count')
  unassignedWorkers(
    @Query() query: FloorEntryUnassignedQueryDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.entry.countUnassignedWorkers(userId, query);
  }

  @Get('recent')
  recent(@Query() query: FloorEntryRecentQueryDto, @CurrentUser('id') userId: string) {
    return this.entry.recent(userId, query);
  }

  @Get('steel-to-receive')
  steelToReceive(@Query() query: FloorEntrySteelQueryDto, @CurrentUser('id') userId: string) {
    return this.entry.listSteelToReceive(userId, query);
  }

  @Post('steel-issues/:id/receive')
  receiveSteel(
    @Param('id') id: string,
    @Body() dto: FloorEntryReceiveSteelDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.entry.receiveSteel(userId, id, dto);
  }

  @Get('by-token/:token')
  byToken(@Param('token') token: string, @CurrentUser('id') userId: string) {
    return this.entry.resolveByToken(userId, token);
  }

  @Get('workstations/:id/context')
  context(
    @Param('id') id: string,
    @Query() query: FloorEntryContextQueryDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.entry.getContext(userId, id, query);
  }

  @Post('workstations/:id/reports')
  report(
    @Param('id') id: string,
    @Body() dto: FloorEntryReportDto,
    @CurrentUser('id') userId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    return this.entry.report(userId, id, dto, idempotencyKey);
  }

  /** C1 (18/12/2026): pallet Chờ sơn của 1 lệnh + mảnh có đan ở kho Sơn của xưởng điểm sơn `:id`. */
  @Get('workstations/:id/pallets')
  pallets(
    @Param('id') id: string,
    @Query() query: FloorEntryPalletQueryDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.entry.listPallets(userId, id, query);
  }

  /** C1 (18/12/2026): "Sơn xong" / "Báo thiếu" pallet thay công nhân Sơn. Idempotency-Key bắt buộc. */
  @Post('workstations/:id/pallets/:palletId/paint')
  paintPallet(
    @Param('id') id: string,
    @Param('palletId') palletId: string,
    @Body() dto: FloorEntryPalletPaintDto,
    @CurrentUser('id') userId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    return this.entry.paintPallet(userId, id, palletId, dto, idempotencyKey);
  }

  // ─── Nhập tay Phôi (Q4): cùng body với route cũ + workerId, cùng hàm service ───────────────────

  @Post('manual/production-orders/:id/piece-step-batches')
  manualPieceStep(
    @Param('id') id: string,
    @Body() dto: CreatePieceStepBatchDto,
    @CurrentUser() user: AuthenticatedUser,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    return this.entry.manualRecordPieceStep(user, id, dto, idempotencyKey);
  }

  @Post('manual/production-orders/:id/piece-step-bundles')
  manualPieceStepSubmit(
    @Param('id') id: string,
    @Body() dto: SubmitPieceStepDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.entry.manualSubmitPieceStep(user, id, dto);
  }

  @Post('manual/production-orders/:id/production-batches/record')
  manualRecordBatch(
    @Param('id') id: string,
    @Body() dto: RecordProductionBatchDto,
    @CurrentUser() user: AuthenticatedUser,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    return this.entry.manualRecordProductionBatch(user, id, dto, idempotencyKey);
  }

  @Post('manual/production-orders/:id/production-batches')
  manualCreateBatch(
    @Param('id') id: string,
    @Body() dto: CreateProductionBatchDto,
    @CurrentUser() user: AuthenticatedUser,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    return this.entry.manualCreateProductionBatch(user, id, dto, idempotencyKey);
  }

  @Post('manual/production-batches/:id/finish')
  manualFinishBatch(@Param('id') id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.entry.manualFinishProductionBatch(user, id);
  }

  @Post('manual/production-invoices/:id/material-yield-step-batches')
  manualMaterialYieldStep(
    @Param('id') id: string,
    @Body() dto: CreateMaterialYieldStepBatchDto,
    @CurrentUser() user: AuthenticatedUser,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    return this.entry.manualRecordMaterialYieldStep(user, id, dto, idempotencyKey);
  }

  @Post('manual/production-invoices/:id/material-yield-step-bundles')
  manualMaterialYieldSubmit(
    @Param('id') id: string,
    @Body() dto: SubmitMaterialYieldStepDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.entry.manualSubmitMaterialYieldStep(user, id, dto);
  }

  @Post('manual/material-yield-recipes/shared-pool/step-batches')
  manualSharedPool(
    @Body() dto: CreateSharedPoolStepBatchDto,
    @CurrentUser() user: AuthenticatedUser,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    return this.entry.manualRecordSharedPool(user, dto, idempotencyKey);
  }

  @Post('manual/material-yield-recipes/shared-pool/step-bundles')
  manualSharedPoolSubmit(
    @Body() dto: SubmitSharedPoolStepDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.entry.manualSubmitSharedPool(user, dto);
  }
}
