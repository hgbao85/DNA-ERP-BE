import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { MfgRole, MfgStage, Prisma, WorkstationKind } from '../../generated/prisma/client';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../common/constants/roles.constant';
import { processStepLabel } from '../../common/constants/process-steps.constant';
import { loadLenhDisplayCodes } from '../../common/utils/lenh-code.util';
import { StatsEntryKeyReusedException } from '../../common/utils/floor-report.util';
import { IdempotencyKeyReusedException } from '../../common/utils/idempotency.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { CreateMaterialYieldStepBatchDto } from '../material-yield-recipes/dto/create-material-yield-step-batch.dto';
import { SubmitMaterialYieldStepDto } from '../material-yield-recipes/dto/submit-material-yield-step.dto';
import {
  CreateSharedPoolStepBatchDto,
  SubmitSharedPoolStepDto,
} from '../material-yield-recipes/dto/shared-pool-step.dto';
import { MaterialYieldRecipeProductionService } from '../material-yield-recipes/material-yield-recipe-production.service';
import { CreatePieceStepBatchDto } from '../production-batches/dto/create-piece-step-batch.dto';
import { CreateProductionBatchDto } from '../production-batches/dto/create-production-batch.dto';
import { RecordProductionBatchDto } from '../production-batches/dto/record-production-batch.dto';
import { SubmitPieceStepDto } from '../production-batches/dto/submit-piece-step.dto';
import { ProductionBatchesService } from '../production-batches/production-batches.service';
import type {
  FloorEntryContextQueryDto,
  FloorEntryListQueryDto,
  FloorEntryPalletPaintDto,
  FloorEntryPalletQueryDto,
  FloorEntryRecentQueryDto,
  FloorEntryReportDto,
  FloorEntryUnassignedQueryDto,
} from './dto/floor-entry.dto';
import type {
  FloorEntryReceiveSteelDto,
  FloorEntrySteelQueryDto,
} from './dto/floor-entry-steel.dto';
import { FloorActor, isStatsEntryEnabled, STATS_ENTRY_STAGES } from './floor-actor';
import {
  assertStatsWorker,
  CHOOSE_WORKER_MESSAGE,
  personName,
  phoiWorkshopOfOrder,
  resolveManualActor,
  STAGE_LABEL,
  workshopLabel,
} from './floor-entry-worker.util';
import {
  loadDefaultWorkshopId,
  queueWorkshopIdOfPi,
  workstationQueueWorkshopId,
} from './floor-queue-workshop.util';
import { FloorScanService } from './floor-scan.service';

export const NOT_STATS_ACCOUNT_MESSAGE = 'Tài khoản này không được nhập sản lượng thay công nhân';

/** Gửi lại cùng Idempotency-Key cho lần nhập khác ở họ `/floor/entry` (Q3): một lớp duy nhất ở floor-report.util (Lead gộp 08/12). */
export { StatsEntryKeyReusedException };

/** Máy / điểm dùng để nhập sản lượng thay công nhân (không gồm khu nhận sắt, chuyền kiểm, đóng gói). */
const ENTRY_KINDS: WorkstationKind[] = [
  WorkstationKind.CUT,
  WorkstationKind.STEP,
  WorkstationKind.PIECE,
];

interface EntryAccess {
  userId: string;
  isAdmin: boolean;
  stages: MfgStage[];
  /** Xưởng của tài khoản (nếu Admin gắn): chỉ nhập cho xưởng đó. Admin không bị giới hạn. */
  workshopId: bigint | null;
  workshopName: string | null;
}

export type FloorEntryUser = { id: string; warehouseScope: string | null };

/**
 * Gói 2 (08/12/2026): thống kê / Admin nhập sản lượng THAY công nhân ở xưởng đã bật công tắc. Quyền kiểm Ở ĐÂY (đọc `statsStages`
 * từ DB mỗi lần, nên Admin gỡ tổ là có hiệu lực ngay) chứ không bằng guard theo vai: tài khoản thống kê là thủ kho (không mfgRole,
 * không có quyền FLOOR_REPORT) - nới guard / quyền của vai sẽ mở rộng cho cả thủ kho thường.
 */
@Injectable()
export class FloorEntryService {
  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly scan: FloorScanService,
    private readonly productionBatches: ProductionBatchesService,
    private readonly yieldProduction: MaterialYieldRecipeProductionService,
  ) {}

  // ─── Quyền ───────────────────────────────────────────────────────────────────

  private async loadAccess(userId: string): Promise<EntryAccess> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        statsStages: true,
        workshopId: true,
        workshop: { select: { name: true } },
        roles: { select: { role: { select: { name: true } } } },
      },
    });
    const isAdmin = user?.roles.some((r) => r.role.name === DEFAULT_ROLES.ADMIN) ?? false;
    // Phòng thủ: tài khoản công nhân (FLOOR_WORKER) coi như không có statsStages, dù dữ liệu có lỡ gán.
    const isWorker = user?.roles.some((r) => r.role.name === BUSINESS_ROLES.FLOOR_WORKER) ?? false;
    const own = isWorker
      ? []
      : (user?.statsStages ?? []).filter((s) =>
          (STATS_ENTRY_STAGES as readonly string[]).includes(s),
        );
    if (!user || (!isAdmin && own.length === 0)) {
      throw new ForbiddenException(NOT_STATS_ACCOUNT_MESSAGE);
    }
    return {
      userId,
      isAdmin,
      stages: isAdmin ? STATS_ENTRY_STAGES.map((s) => s as MfgStage) : own,
      workshopId: isAdmin ? null : user.workshopId,
      workshopName: user.workshop?.name ?? null,
    };
  }

  private assertStage(access: EntryAccess, stage: MfgStage): void {
    if (!access.stages.includes(stage)) {
      throw new ForbiddenException(
        `Tài khoản không được nhập cho tổ ${STAGE_LABEL[stage] ?? stage}`,
      );
    }
  }

  /** Tài khoản gắn xưởng (không phải Admin) chỉ nhập cho xưởng của mình. */
  private assertWorkshopAllowed(access: EntryAccess, workshopId: bigint | null): void {
    if (access.workshopId != null && workshopId !== access.workshopId) {
      throw new ForbiddenException(
        `Tài khoản chỉ được nhập cho ${workshopLabel(access.workshopName)}`,
      );
    }
  }

  private async loadWorkshopOrThrow(workshopId: bigint) {
    const ws = await this.prisma.workshop.findUnique({
      where: { id: workshopId },
      select: { id: true, name: true, isActive: true, statsEntryEnabled: true },
    });
    if (!ws || !ws.isActive) {
      throw new BadRequestException('Xưởng không tồn tại hoặc đã ngừng hoạt động');
    }
    return ws;
  }

  /** Xưởng đã bật công tắc thì qua, chưa bật -> 400. `workshopId` null = xưởng mặc định (máy chưa gắn xưởng). */
  private async assertEnabled(workshopId: bigint | null): Promise<void> {
    if (await isStatsEntryEnabled(this.prisma, workshopId)) return;
    const id = workshopId ?? (await loadDefaultWorkshopId(this.prisma));
    const ws = id != null ? await this.prisma.workshop.findUnique({ where: { id } }) : null;
    throw new BadRequestException(`${workshopLabel(ws?.name)} chưa bật thống kê nhập thay`);
  }

  // ─── Danh sách ───────────────────────────────────────────────────────────────

  async getScope(userId: string) {
    const access = await this.loadAccess(userId);
    const workshops = await this.prisma.workshop.findMany({
      where: { isActive: true, ...(access.workshopId != null ? { id: access.workshopId } : {}) },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      select: { id: true, code: true, name: true, statsEntryEnabled: true },
    });
    return {
      stages: access.stages,
      isAdmin: access.isAdmin,
      workshops: workshops.map((w) => ({
        id: w.id.toString(),
        code: w.code,
        name: w.name,
        statsEntryEnabled: w.statsEntryEnabled,
      })),
    };
  }

  /** Máy / điểm đang bật của 1 xưởng + tổ. Máy chưa gắn xưởng tính theo xưởng mặc định (cùng quy tắc hàng đợi). */
  async listWorkstations(userId: string, query: FloorEntryListQueryDto) {
    const access = await this.loadAccess(userId);
    const stage = query.stage as MfgStage;
    this.assertStage(access, stage);
    const workshopId = parseBigIntId(query.workshopId);
    this.assertWorkshopAllowed(access, workshopId);
    await this.loadWorkshopOrThrow(workshopId);
    const defaultId = await loadDefaultWorkshopId(this.prisma);
    const rows = await this.prisma.workstation.findMany({
      where: {
        isActive: true,
        stage,
        kind: { in: ENTRY_KINDS },
        OR: workshopId === defaultId ? [{ workshopId }, { workshopId: null }] : [{ workshopId }],
      },
      orderBy: [{ kind: 'asc' }, { code: 'asc' }],
      select: {
        id: true,
        code: true,
        name: true,
        kind: true,
        stage: true,
        processStep: true,
        cutMachineType: true,
      },
    });
    return rows.map((w) => ({
      id: w.id.toString(),
      code: w.code,
      name: w.name,
      kind: w.kind,
      stage: w.stage,
      processStep: w.processStep,
      cutMachineType: w.cutMachineType,
    }));
  }

  /**
   * Công nhân chọn được: FLOOR_WORKER còn hoạt động, đúng xưởng + tổ. Hiện cả người đang bị khoá đăng nhập tạm (`lockedUntil`) và
   * chưa đặt PIN (`pinPending`) - nhập thay không cần họ đăng nhập; ẩn người đã xoá / ngừng hoạt động và người chưa gắn xưởng (K10).
   */
  async listWorkers(userId: string, query: FloorEntryListQueryDto) {
    const access = await this.loadAccess(userId);
    const stage = query.stage as MfgStage;
    this.assertStage(access, stage);
    const workshopId = parseBigIntId(query.workshopId);
    this.assertWorkshopAllowed(access, workshopId);
    await this.loadWorkshopOrThrow(workshopId);
    const rows = await this.prisma.user.findMany({
      where: {
        deletedAt: null,
        isActive: true,
        mfgRole: stage as MfgRole,
        workshopId,
        roles: { some: { role: { name: BUSINESS_ROLES.FLOOR_WORKER } } },
      },
      select: { id: true, username: true, firstName: true, lastName: true },
    });
    return rows
      .map((u) => ({ id: u.id, fullName: personName(u), username: u.username, sort: u }))
      .sort(
        (a, b) =>
          a.sort.firstName.localeCompare(b.sort.firstName, 'vi') ||
          a.sort.lastName.localeCompare(b.sort.lastName, 'vi') ||
          a.username.localeCompare(b.username),
      )
      .map(({ id, fullName, username }) => ({ id, fullName, username }));
  }

  /**
   * 09/12/2026: số công nhân đang hoạt động của tổ mà CHƯA gắn xưởng - màn Nhập sản lượng dùng để nhắc "báo QLSX gắn xưởng" khi
   * danh sách công nhân trống (listWorkers ẩn người chưa gắn xưởng).
   */
  async countUnassignedWorkers(userId: string, query: FloorEntryUnassignedQueryDto) {
    const access = await this.loadAccess(userId);
    const stage = query.stage as MfgStage;
    this.assertStage(access, stage);
    const count = await this.prisma.user.count({
      where: {
        deletedAt: null,
        isActive: true,
        mfgRole: stage as MfgRole,
        workshopId: null,
        roles: { some: { role: { name: BUSINESS_ROLES.FLOOR_WORKER } } },
      },
    });
    return { count };
  }

  // ─── Nhận sắt (thay tem "Khu nhận sắt") ──────────────────────────────────────

  /** Tổ Phôi (hoặc Admin) + xưởng trong phạm vi tài khoản + xưởng còn hoạt động. */
  private async assertSteelAccess(userId: string, workshopIdRaw: string): Promise<bigint> {
    const access = await this.loadAccess(userId);
    this.assertStage(access, MfgStage.PHOI);
    const workshopId = parseBigIntId(workshopIdRaw);
    this.assertWorkshopAllowed(access, workshopId);
    await this.loadWorkshopOrThrow(workshopId);
    return workshopId;
  }

  /** Lô sắt kho đã xuất, chờ nhận, của hàng đợi Phôi xưởng này - cùng dạng `steelToReceive` của màn quét. */
  async listSteelToReceive(userId: string, query: FloorEntrySteelQueryDto) {
    const workshopId = await this.assertSteelAccess(userId, query.workshopId);
    return this.scan.listSteelToReceive(workshopId);
  }

  async receiveSteel(userId: string, steelIssueId: string, dto: FloorEntryReceiveSteelDto) {
    const workshopId = await this.assertSteelAccess(userId, dto.workshopId);
    return this.scan.receiveSteelForWorkshop(
      workshopId,
      userId,
      steelIssueId,
      dto.receivedBarCount,
    );
  }

  // ─── Máy: ngữ cảnh + nhập ────────────────────────────────────────────────────

  private async loadMachineOrThrow(workstationId: string) {
    const ws = await this.prisma.workstation.findUnique({
      where: { id: parseBigIntId(workstationId) },
    });
    if (!ws) throw new NotFoundException('Máy / điểm làm việc không tồn tại');
    if (!ws.isActive) {
      throw new NotFoundException('Máy này đang tắt - báo QLSX bật lại máy ở “Máy & tem QR”');
    }
    if (!ENTRY_KINDS.includes(ws.kind)) {
      throw new BadRequestException('Điểm này không dùng để nhập sản lượng');
    }
    return ws;
  }

  /**
   * Tra mã tem QR của máy / điểm ra máy + xưởng hàng đợi + tổ để mở nhanh màn Nhập sản lượng. Chỉ đọc; kiểm quyền như
   * `getContext` (tem Khu nhận sắt cần tổ Phôi như route nhận sắt). Không kiểm công tắc xưởng.
   */
  async resolveByToken(userId: string, token: string) {
    const access = await this.loadAccess(userId);
    const ws = await this.prisma.workstation.findUnique({ where: { qrToken: token } });
    if (!ws || !ws.isActive) {
      throw new NotFoundException('Mã QR không còn dùng - báo QLSX in lại tem');
    }
    if (ws.kind === WorkstationKind.TRANSFER_CHECK || ws.kind === WorkstationKind.PACKING) {
      throw new BadRequestException(
        'Tem chuyền kiểm / đóng gói không dùng ở Nhập sản lượng - thủ kho nhập ở màn kho thành phẩm',
      );
    }
    const isSteel = ws.kind === WorkstationKind.STEEL_RECEIVE;
    this.assertStage(access, isSteel ? MfgStage.PHOI : ws.stage);
    const workshopId = await workstationQueueWorkshopId(this.prisma, ws.workshopId);
    this.assertWorkshopAllowed(access, workshopId);
    return {
      workstationId: ws.id.toString(),
      workshopId: workshopId?.toString() ?? null,
      stage: ws.stage,
      kind: ws.kind,
      name: ws.name,
    };
  }

  /** Ngữ cảnh máy theo id (thay quét tem): cùng hình `GET /floor/scan/:token`. */
  async getContext(userId: string, workstationId: string, query: FloorEntryContextQueryDto) {
    const access = await this.loadAccess(userId);
    const ws = await this.loadMachineOrThrow(workstationId);
    this.assertStage(access, ws.stage);
    const workshopId = await workstationQueueWorkshopId(this.prisma, ws.workshopId);
    this.assertWorkshopAllowed(access, workshopId);
    await this.assertEnabled(workshopId);
    if (query.workerId) await assertStatsWorker(this.prisma, query.workerId, ws.stage, workshopId);
    return this.scan.getContextForStats(
      ws.id,
      { workerId: query.workerId },
      query.productionInvoiceId,
    );
  }

  /**
   * 1 lần nhập thay: kiểm quyền / tổ / xưởng bật / công nhân rồi gọi đường báo của màn quét với `FloorActor` (đợt cả tổ). Gửi lại
   * cùng Idempotency-Key của lần đã ghi thì trả kết quả cũ TRƯỚC khi kiểm công tắc (Q12) - công tắc có thể vừa tắt giữa 2 lần gửi.
   */
  async report(
    userId: string,
    workstationId: string,
    dto: FloorEntryReportDto,
    idempotencyKey: string | undefined,
  ) {
    const access = await this.loadAccess(userId);
    if (!idempotencyKey?.trim()) {
      throw new BadRequestException('Header Idempotency-Key là bắt buộc');
    }
    const key = idempotencyKey.trim();
    const ws = await this.loadMachineOrThrow(workstationId);
    this.assertStage(access, ws.stage);
    const workshopId = await workstationQueueWorkshopId(this.prisma, ws.workshopId);
    this.assertWorkshopAllowed(access, workshopId);
    if (!dto.workerId) throw new BadRequestException(CHOOSE_WORKER_MESSAGE);

    const replay = await this.prisma.floorReport.findUnique({
      where: { idempotencyKey: key },
      select: { id: true },
    });
    let workerName: string;
    if (replay) {
      workerName = await this.nameOf(dto.workerId);
    } else {
      await this.assertEnabled(workshopId);
      workerName = (await assertStatsWorker(this.prisma, dto.workerId, ws.stage, workshopId)).name;
    }

    const actor: FloorActor = { enteredById: userId, workerId: dto.workerId, viaStats: true };
    let result: Awaited<ReturnType<FloorScanService['reportForStats']>>;
    try {
      result = await this.scan.reportForStats(ws.id, actor, dto, key);
    } catch (e) {
      if (e instanceof IdempotencyKeyReusedException) throw new StatsEntryKeyReusedException();
      throw e;
    }
    return {
      ...result,
      entry: {
        floorReportId: String(result.floorReportId),
        workerId: dto.workerId,
        workerName,
        enteredById: userId,
      },
    };
  }

  // ─── Pallet Sơn nhập thay (C1, rà soát 18/12/2026) ─────────────────────────────

  /** Điểm sơn + quyền tổ Sơn + phạm vi xưởng (cùng các bước đầu của `report`). */
  private async loadSonMachine(access: EntryAccess, workstationId: string) {
    const ws = await this.loadMachineOrThrow(workstationId);
    this.assertStage(access, ws.stage);
    if (ws.stage !== MfgStage.SON || ws.kind !== WorkstationKind.PIECE) {
      throw new BadRequestException('Chọn điểm báo mảnh của tổ Sơn để báo Sơn xong pallet');
    }
    const workshopId = await workstationQueueWorkshopId(this.prisma, ws.workshopId);
    this.assertWorkshopAllowed(access, workshopId);
    return { ws, workshopId };
  }

  /** Pallet Chờ sơn của 1 lệnh + mảnh có đan ở kho Sơn của xưởng điểm sơn - để chọn rồi báo "Sơn xong" thay công nhân. */
  async listPallets(userId: string, workstationId: string, query: FloorEntryPalletQueryDto) {
    const access = await this.loadAccess(userId);
    const { ws } = await this.loadSonMachine(access, workstationId);
    return this.scan.listPalletsForStats(ws.id, query.productionOrderId, query.pieceId);
  }

  /** "Sơn xong" / "Báo thiếu" 1 pallet thay công nhân Sơn. Cùng kiểm công nhân / công tắc / gửi lại như `report`. */
  async paintPallet(
    userId: string,
    workstationId: string,
    palletId: string,
    dto: FloorEntryPalletPaintDto,
    idempotencyKey: string | undefined,
  ) {
    const access = await this.loadAccess(userId);
    if (!idempotencyKey?.trim()) {
      throw new BadRequestException('Header Idempotency-Key là bắt buộc');
    }
    const key = idempotencyKey.trim();
    const { ws, workshopId } = await this.loadSonMachine(access, workstationId);
    if (!dto.workerId) throw new BadRequestException(CHOOSE_WORKER_MESSAGE);
    const replay = await this.prisma.floorReport.findUnique({
      where: { idempotencyKey: key },
      select: { id: true },
    });
    let workerName: string;
    if (replay) {
      workerName = await this.nameOf(dto.workerId);
    } else {
      await this.assertEnabled(workshopId);
      workerName = (await assertStatsWorker(this.prisma, dto.workerId, ws.stage, workshopId)).name;
    }
    const actor: FloorActor = { enteredById: userId, workerId: dto.workerId, viaStats: true };
    let result: Awaited<ReturnType<FloorScanService['paintPalletForStats']>>;
    try {
      result = await this.scan.paintPalletForStats(
        ws.id,
        palletId,
        actor,
        { qty: dto.qty, shortReason: dto.shortReason },
        key,
      );
    } catch (e) {
      if (e instanceof IdempotencyKeyReusedException) throw new StatsEntryKeyReusedException();
      throw e;
    }
    return {
      ...result,
      entry: {
        floorReportId: result.floorReportId,
        workerId: dto.workerId,
        workerName,
        enteredById: userId,
      },
    };
  }

  private async nameOf(userId: string): Promise<string> {
    const u = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { firstName: true, lastName: true, username: true },
    });
    return u ? personName(u) : '';
  }

  // ─── Lần nhập gần đây ────────────────────────────────────────────────────────

  async recent(userId: string, query: FloorEntryRecentQueryDto) {
    const access = await this.loadAccess(userId);
    const stage = query.stage as MfgStage;
    this.assertStage(access, stage);
    const workshopId = parseBigIntId(query.workshopId);
    this.assertWorkshopAllowed(access, workshopId);
    await this.loadWorkshopOrThrow(workshopId);
    const defaultId = await loadDefaultWorkshopId(this.prisma);
    const limit = query.limit ?? 20;
    const orderOf = {
      select: { mfgProduct: { select: { factoryCode: true } } },
    } satisfies { select: Prisma.ProductionOrderSelect };
    const rows = await this.prisma.floorReport.findMany({
      where: {
        reversalOfId: null,
        workstation: {
          stage,
          OR: workshopId === defaultId ? [{ workshopId }, { workshopId: null }] : [{ workshopId }],
        },
      },
      orderBy: { id: 'desc' },
      take: limit,
      include: {
        workstation: { select: { code: true, name: true } },
        worker: { select: { firstName: true, lastName: true, username: true } },
        reportedBy: { select: { firstName: true, lastName: true, username: true } },
        lines: {
          include: {
            segmentSpec: { select: { cutLengthMm: true } },
            piece: { select: { code: true, name: true } },
          },
        },
        cutBundle: { select: { productionOrder: orderOf } },
        stepBatch: { select: { step: true, productionOrder: orderOf } },
        productionBatch: { select: { productionOrder: orderOf } },
      },
    });
    const piIds = rows.map((r) => r.productionInvoiceId).filter((id): id is bigint => id != null);
    const lenhCodes = await loadLenhDisplayCodes(this.prisma, piIds);
    return rows.map((r) => {
      const order =
        r.cutBundle?.productionOrder ??
        r.stepBatch?.productionOrder ??
        r.productionBatch?.productionOrder ??
        null;
      const parts = r.lines.map((l) =>
        l.segmentSpec
          ? `${Number(l.segmentSpec.cutLengthMm)} mm × ${l.qty}`
          : `${l.piece?.name ?? l.piece?.code ?? ''} × ${l.qty}`,
      );
      const action = r.stepBatch
        ? processStepLabel(r.stepBatch.step)
        : r.kind === 'CUT'
          ? 'Cắt'
          : null;
      return {
        floorReportId: r.id.toString(),
        createdAt: r.createdAt,
        workerName: r.worker ? personName(r.worker) : null,
        enteredByName: personName(r.reportedBy),
        workstationName: r.workstation?.name ?? null,
        lsxCode:
          r.productionInvoiceId != null
            ? (lenhCodes.get(r.productionInvoiceId.toString()) ?? null)
            : null,
        skuCode: order?.mfgProduct.factoryCode ?? null,
        summary: [action, parts.join(', ')].filter(Boolean).join(': '),
        qty: r.lines.reduce((n, l) => n + l.qty, 0),
      };
    });
  }

  // ─── Nhập tay (pat, mảnh vật tư TP, chân nhôm, chốt / pat tồn chung) - Q4 ──────────────────
  // Cùng hàm service của route cũ (guard / quyền route cũ không đổi); quyền ở đây = statsStages chứa PHOI hoặc Admin. Gọi với
  // mfgRole null (tài khoản thống kê là thủ kho, không có mfgRole; quyền tổ đã kiểm ở trên).

  private async assertPhoiAccess(userId: string): Promise<EntryAccess> {
    const access = await this.loadAccess(userId);
    this.assertStage(access, MfgStage.PHOI);
    return access;
  }

  private requireKey(key: string | undefined): string {
    if (!key?.trim()) {
      throw new BadRequestException('Thiếu mã chống gửi trùng - tải lại trang rồi nhập lại');
    }
    return key.trim();
  }

  private assertPhoiStage(stage: MfgStage): void {
    if (stage !== MfgStage.PHOI) {
      throw new BadRequestException('Nhập tay ở màn này chỉ áp dụng cho tổ Phôi');
    }
  }

  /**
   * Nhập tay chỉ ở xưởng ĐÃ BẬT công tắc và đúng xưởng của tài khoản (spec mục 6: xưởng tắt thì thống kê không nhập được).
   * `workshopId` null = xưởng mặc định (lệnh / máy chưa gắn xưởng).
   */
  private async guardWorkshop(access: EntryAccess, workshopId: bigint | null): Promise<void> {
    const id = workshopId ?? (await loadDefaultWorkshopId(this.prisma));
    this.assertWorkshopAllowed(access, id);
    await this.assertEnabled(id);
  }

  private async guardOrder(access: EntryAccess, orderId: string): Promise<void> {
    await this.guardWorkshop(access, await phoiWorkshopOfOrder(this.prisma, orderId));
  }

  private async guardInvoice(access: EntryAccess, piId: string): Promise<void> {
    await this.guardWorkshop(
      access,
      await queueWorkshopIdOfPi(this.prisma, MfgStage.PHOI, parseBigIntId(piId)),
    );
  }

  /** Tồn chung: xưởng gửi lên, không thì xưởng của tài khoản; chưa có xưởng nào thì để service báo câu "Chọn xưởng…". */
  private async guardSharedPool(access: EntryAccess, workshopId: string | undefined) {
    const id = workshopId ? parseBigIntId(workshopId) : access.workshopId;
    if (id != null) await this.guardWorkshop(access, id);
  }

  private requireWorker(workerId: string | undefined): void {
    if (!workerId) throw new BadRequestException(CHOOSE_WORKER_MESSAGE);
  }

  private async manualActor(userId: string, orderId: string, workerId: string | undefined) {
    return resolveManualActor(this.prisma, {
      enteredById: userId,
      workerId,
      workshopId: await phoiWorkshopOfOrder(this.prisma, orderId),
    });
  }

  async manualRecordPieceStep(
    user: FloorEntryUser,
    orderId: string,
    dto: CreatePieceStepBatchDto,
    key: string | undefined,
  ) {
    const access = await this.assertPhoiAccess(user.id);
    const idem = this.requireKey(key);
    await this.guardOrder(access, orderId);
    this.requireWorker(dto.workerId);
    const actor = await this.manualActor(user.id, orderId, dto.workerId);
    return this.productionBatches.recordPieceStepBatch(orderId, dto, user.id, null, idem, actor);
  }

  async manualSubmitPieceStep(user: FloorEntryUser, orderId: string, dto: SubmitPieceStepDto) {
    const access = await this.assertPhoiAccess(user.id);
    await this.guardOrder(access, orderId);
    return this.productionBatches.submitPieceStep(orderId, dto, user.id, null);
  }

  async manualRecordProductionBatch(
    user: FloorEntryUser,
    orderId: string,
    dto: RecordProductionBatchDto,
    key: string | undefined,
  ) {
    const access = await this.assertPhoiAccess(user.id);
    const idem = this.requireKey(key);
    this.assertPhoiStage(dto.stage);
    await this.guardOrder(access, orderId);
    this.requireWorker(dto.workerId);
    const actor = await this.manualActor(user.id, orderId, dto.workerId);
    return this.productionBatches.recordProductionBatch(
      orderId,
      dto,
      user.id,
      null,
      idem,
      undefined,
      actor,
    );
  }

  /** "Ghi nhận" cũ (đợt gửi KCS ngay). Xưởng bật thì service từ chối (dùng "Lưu đợt"). */
  async manualCreateProductionBatch(
    user: FloorEntryUser,
    orderId: string,
    dto: CreateProductionBatchDto,
    key: string | undefined,
  ) {
    const access = await this.assertPhoiAccess(user.id);
    this.assertPhoiStage(dto.stage);
    await this.guardOrder(access, orderId);
    return this.productionBatches.create(
      orderId,
      dto,
      user.id,
      null,
      user.warehouseScope,
      key?.trim() || undefined,
    );
  }

  async manualFinishProductionBatch(user: FloorEntryUser, batchId: string) {
    const access = await this.assertPhoiAccess(user.id);
    const batch = await this.prisma.productionBatch.findUnique({
      where: { id: parseBigIntId(batchId) },
      select: { stage: true, productionOrderId: true },
    });
    // Lô không có: để service báo 404 như route cũ.
    if (batch) {
      this.assertPhoiStage(batch.stage);
      await this.guardOrder(access, batch.productionOrderId.toString());
    }
    return this.productionBatches.finishProductionBatch(
      batchId,
      user.id,
      null,
      user.warehouseScope,
    );
  }

  async manualRecordMaterialYieldStep(
    user: FloorEntryUser,
    piId: string,
    dto: CreateMaterialYieldStepBatchDto,
    key: string | undefined,
  ) {
    const access = await this.assertPhoiAccess(user.id);
    const idem = this.requireKey(key);
    await this.guardInvoice(access, piId);
    this.requireWorker(dto.workerId);
    return this.yieldProduction.recordStepBatch(piId, dto, user.id, null, idem);
  }

  async manualSubmitMaterialYieldStep(
    user: FloorEntryUser,
    piId: string,
    dto: SubmitMaterialYieldStepDto,
  ) {
    const access = await this.assertPhoiAccess(user.id);
    await this.guardInvoice(access, piId);
    return this.yieldProduction.submitStep(piId, dto, user.id, null);
  }

  async manualRecordSharedPool(
    user: FloorEntryUser,
    dto: CreateSharedPoolStepBatchDto,
    key: string | undefined,
  ) {
    const access = await this.assertPhoiAccess(user.id);
    const idem = this.requireKey(key);
    await this.guardSharedPool(access, dto.workshopId);
    this.requireWorker(dto.workerId);
    return this.yieldProduction.recordSharedPoolStepBatch(dto, user.id, null, idem);
  }

  async manualSubmitSharedPool(user: FloorEntryUser, dto: SubmitSharedPoolStepDto) {
    const access = await this.assertPhoiAccess(user.id);
    await this.guardSharedPool(access, dto.workshopId);
    return this.yieldProduction.submitSharedPoolStep(dto, user.id, null);
  }
}
