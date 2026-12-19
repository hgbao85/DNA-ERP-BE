import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  CutBundleStatus,
  MfgStage,
  ProductionBatchStatus,
  ProductionOrderFloorStage,
  ProductionOrderStatus,
  SteelIssueStatus,
  Workstation,
  WorkstationKind,
} from '../../generated/prisma/client';
import type { AuthenticatedUser } from '../../common/interfaces/jwt-payload.interface';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { findFloorReportByKey, loadStatsWorkshop } from '../../common/utils/floor-report.util';
import { CUT_CONTINUED_ORDER, NOT_CANCELLED_ORDER } from '../../common/utils/cancelled-order.util';
import {
  assertOrderSkuRunning,
  steelReceiveExemptPiWhere,
} from '../../common/utils/floor-gate.util';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { ProductionBatchesService } from '../production-batches/production-batches.service';
import { SteelIssuesService } from '../steel-issues/steel-issues.service';
import { CutAllocationService, type CutMachineWork } from './cut-allocation.service';
import { ScanReportDto } from './dto/floor-scan.dto';
import { goodQty } from './floor-progress.util';
import {
  queueWorkshopIdOfPi,
  queueWorkshopIdsOfPis,
  workstationQueueWorkshopId,
} from './floor-queue-workshop.util';
import type { FloorActor } from './floor-actor';
import { workshopLabel } from './floor-entry-worker.util';
import { pieceMaxNow } from './floor-review.service';
import { FloorStageService, type StagePi } from './floor-stage.service';
import { StageHandoverService } from '../stage-handover/stage-handover.service';
import { PalletsService } from '../pallets/pallets.service';
import { isPalletSonEnabled, PALLET_SON_DISABLED_MESSAGE } from '../pallets/pallet-son.config';
import type { PaintPalletDto } from '../pallets/dto/pallet.dto';

const STAGE_LABEL: Record<string, string> = { PHOI: 'Phôi', HAN: 'Hàn', SON: 'Sơn' };

/** Lệnh Hàn / Sơn trả cho màn quét (contract D5). */
function toStagePiDto(p: StagePi) {
  return {
    productionInvoiceId: p.productionInvoiceId.toString(),
    code: p.code,
    deadline: p.deadline?.toISOString() ?? null,
    missingPieces: p.missingPieces,
  };
}

/** Câu 403 khi xưởng đã bật thống kê nhập (hợp đồng Gói 2, mục 4). */
const statsLockedMessage = (workshopName: string) =>
  `${workshopLabel(workshopName)} đã chuyển sang thống kê nhập sản lượng; công nhân chỉ xem số của mình`;

const fullName = (u: { firstName: string; lastName: string; username?: string } | null) =>
  u ? `${u.lastName} ${u.firstName}`.trim() || u.username || null : null;

/**
 * Màn quét của công nhân (2026-10-13, QR tại máy - changelog-2026-10-08-ke-hoach-tem-qr-bo-sat-phoi.md mục 22).
 * Mã QR định danh MÁY (không chứa PI); từ 23/11/2026 hàng đợi xưởng đã bỏ: Phôi lấy lệnh từ bảng chia máy cắt, Hàn / Sơn
 * lấy tập lệnh làm được (FloorStageService, D2) và công nhân tự chọn. Mọi lần báo đi qua
 * ĐÚNG các hàm báo cũ (recordCutBatch/recordStepBatch/recordProductionBatch/receive) - tổng số, tiến độ, KCS
 * không đổi; ở đây chỉ thêm: kiểm máy–tổ–PI, ghi máy vào sổ, bắt buộc Idempotency-Key (điện thoại ở xưởng hay
 * mất sóng rồi gửi lại).
 */
@Injectable()
export class FloorScanService {
  private readonly logger = new Logger(FloorScanService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly steelIssues: SteelIssuesService,
    private readonly productionBatches: ProductionBatchesService,
    private readonly cutAllocation: CutAllocationService,
    private readonly stages: FloorStageService,
    // Giao nhận giữa tổ (24/11/2026): "Đã nhận / Đã làm / Còn" theo mảnh cho màn Hàn / Sơn (chỉ khi bật công tắc).
    @Optional() private readonly stageHandover?: StageHandoverService,
    // Pallet Sơn (24/11/2026): công nhân Sơn quét tem pallet -> "Sơn xong". @Optional - chỉ dùng khi bật PALLET_SON_ENABLED.
    @Optional() private readonly pallets?: PalletsService,
  ) {}

  /**
   * Quét mã -> máy + lệnh làm được + dữ liệu để chọn SKU/cỡ đoạn/mảnh. Phôi: `allocationPis` theo bảng chia máy cắt; Hàn / Sơn:
   * `stagePis` (D2, 23/11/2026) công nhân tự chọn. `runningPi` luôn null và `reworkPis` luôn [] (giữ trường cho FE cũ).
   */
  async getContext(qrToken: string, user: AuthenticatedUser, productionInvoiceId?: string) {
    const ws = await this.resolveWorkstation(qrToken, user);
    // Gói 2: xưởng bật thống kê nhập (của máy hoặc của công nhân) thì công nhân không mở được ngữ cảnh báo. Khu nhận sắt không chặn (K11).
    if (ws.kind !== WorkstationKind.STEEL_RECEIVE) {
      await this.assertNotStatsLocked(
        await workstationQueueWorkshopId(this.prisma, ws.workshopId),
        user.id,
      );
    }
    return this.contextOf(ws, productionInvoiceId);
  }

  /**
   * Gói 2: ngữ cảnh máy cho thống kê nhập thay (`GET /floor/entry/workstations/:id/context`) - cùng hình `getContext`, KHÔNG kiểm tổ của
   * tài khoản khớp máy và KHÔNG chặn công nhân (BE-B kiểm `statsStages`). Xưởng của máy phải đang bật thống kê nhập.
   * `opts.workerId`: người làm đã chọn - chưa dùng để lọc (chia mảnh Hàn theo người là việc riêng, L18).
   */
  async getContextForStats(
    workstationId: bigint,
    opts: { workerId?: string },
    productionInvoiceId?: string,
  ) {
    void opts;
    const ws = await this.loadWorkstationById(workstationId);
    await this.assertStatsWorkshopOn(ws);
    return this.contextOf(ws, productionInvoiceId);
  }

  private async contextOf(
    ws: Workstation & { workshop?: { name: string } | null },
    productionInvoiceId?: string,
  ) {
    const workstation = this.toWorkstation(ws);

    if (ws.kind === WorkstationKind.STEEL_RECEIVE) {
      return { workstation, steelToReceive: await this.listSteelToReceive(ws.workshopId) };
    }

    // Máy cắt: kèm việc chia cho máy này (đợt C0) + ước tiến độ (C2) - có trong MỌI trường hợp.
    const machineWork = ws.kind === WorkstationKind.CUT ? await this.loadMachineWork(ws.id) : null;
    const extra = machineWork ? { machineWork } : {};
    const workshopId = await workstationQueueWorkshopId(this.prisma, ws.workshopId);
    const allocationPis = await this.loadAllocationPis(ws, workshopId, machineWork);
    const stagePisRaw =
      ws.stage === MfgStage.PHOI ? [] : await this.stages.listReportablePis(ws.stage, workshopId);
    const stagePis = stagePisRaw.map(toStagePiDto);
    const base = { workstation, runningPi: null, reworkPis: [], allocationPis, stagePis };

    // Lệnh mặc định: máy CUT -> lệnh của dòng đầu tiên còn cây; máy STEP/PIECE -> lệnh đầu tiên của bảng chia; Hàn / Sơn -> chỉ
    // chọn sẵn khi có đúng 1 lệnh (nhiều lệnh thì công nhân tự chọn).
    const firstOpenRow = machineWork?.rows.find((r) => r.barCount - r.barsDoneEst > 0);
    const defaultId =
      ws.stage !== MfgStage.PHOI
        ? stagePis.length === 1
          ? stagePis[0].productionInvoiceId
          : null
        : ws.kind === WorkstationKind.CUT
          ? (firstOpenRow?.productionInvoiceId ?? null)
          : (allocationPis[0]?.productionInvoiceId ?? null);
    const selectedId = productionInvoiceId ?? defaultId;
    if (!selectedId) return { ...base, pi: null, ...extra };
    this.assertPiReportable(ws.stage, selectedId, allocationPis, stagePisRaw);
    return { ...base, pi: await this.buildPiContext(ws, selectedId), ...extra };
  }

  /** 1 lần báo qua mã tại máy - xem ScanReportDto. */
  async report(
    qrToken: string,
    user: AuthenticatedUser,
    dto: ScanReportDto,
    idempotencyKey: string | undefined,
  ) {
    if (!idempotencyKey) throw new BadRequestException('Header Idempotency-Key là bắt buộc');
    const ws = await this.resolveWorkstation(qrToken, user);
    if (ws.kind === WorkstationKind.STEEL_RECEIVE) {
      throw new BadRequestException('Mã khu nhận sắt chỉ dùng để xác nhận nhận sắt');
    }
    // Gói 2 (Q12): gửi lại cùng khoá thì trả kết quả cũ TRƯỚC khi kiểm công tắc (hàm báo tự so vân tay).
    if (!(await findFloorReportByKey(this.prisma, idempotencyKey))) {
      await this.assertNotStatsLocked(
        await workstationQueueWorkshopId(this.prisma, ws.workshopId),
        user.id,
      );
    }
    return this.doReport(ws, user.id, user.mfgRole, dto, idempotencyKey);
  }

  /**
   * Gói 2: thống kê / Admin nhập thay cho 1 máy / điểm (`POST /floor/entry/workstations/:id/reports`) - cùng đường `report` nhưng người
   * làm = `actor.workerId`, người nhập = `actor.enteredById`, số vào đợt / lô CẢ TỔ. Xưởng của máy phải đang bật thống kê nhập
   * (400 `Xưởng {tên} chưa bật thống kê nhập thay`); công nhân phải đúng tổ + xưởng của máy. Kết quả có thêm `floorReportId`.
   */
  async reportForStats(
    workstationId: bigint,
    actor: FloorActor,
    dto: ScanReportDto,
    idempotencyKey: string,
  ) {
    if (!idempotencyKey) throw new BadRequestException('Header Idempotency-Key là bắt buộc');
    const ws = await this.loadWorkstationById(workstationId);
    if (ws.kind === WorkstationKind.STEEL_RECEIVE) {
      throw new BadRequestException('Mã khu nhận sắt chỉ dùng để xác nhận nhận sắt');
    }
    // Q12: gửi lại cùng khoá thì trả kết quả cũ (hoặc 422 nếu khác người / nội dung) TRƯỚC khi kiểm công tắc. Công nhân đúng tổ + xưởng
    // do tầng `/floor/entry` kiểm trước khi gọi (cùng chỗ kiểm statsStages).
    if (!(await findFloorReportByKey(this.prisma, idempotencyKey))) {
      await this.assertStatsWorkshopOn(ws);
      if (!actor.workerId) throw new BadRequestException('Chọn công nhân đã làm');
    }
    const teamActor: FloorActor = { ...actor, viaStats: true };
    const result = await this.doReport(
      ws,
      actor.enteredById,
      ws.stage,
      dto,
      idempotencyKey,
      teamActor,
    );
    const row = await this.prisma.floorReport.findUnique({
      where: { idempotencyKey },
      select: { id: true },
    });
    return { ...result, floorReportId: row ? row.id.toString() : null };
  }

  private async doReport(
    ws: Workstation & { workshop?: { name: string } | null },
    userId: string,
    userMfgRole: string | null,
    dto: ScanReportDto,
    idempotencyKey: string,
    actor?: FloorActor,
  ) {
    const workshopId = await workstationQueueWorkshopId(this.prisma, ws.workshopId);
    const piId = parseBigIntId(dto.productionInvoiceId);
    if (ws.stage === MfgStage.PHOI) {
      const allocationPis = await this.loadAllocationPis(ws, workshopId, null);
      this.assertPiReportable(ws.stage, dto.productionInvoiceId, allocationPis, []);
    } else {
      // Chỉ kiểm đúng lệnh được báo (đỡ tính tiến độ cả danh sách).
      const stagePis = await this.stages.listReportablePis(ws.stage, workshopId, [piId]);
      this.assertPiReportable(ws.stage, dto.productionInvoiceId, [], stagePis);
    }
    const ctx = { workstationId: ws.id };

    if (ws.kind === WorkstationKind.PIECE) {
      if (!dto.pieceId || !dto.qty) {
        throw new BadRequestException('Chọn mảnh và nhập số mảnh');
      }
      await this.assertOrderInPi(dto.productionOrderId, dto.productionInvoiceId);
      await this.assertNotPalletPiece(ws.stage, dto.productionOrderId, dto.pieceId);
      const batch = await this.productionBatches.recordProductionBatch(
        dto.productionOrderId,
        { pieceId: dto.pieceId, qty: dto.qty, stage: ws.stage },
        userId,
        userMfgRole,
        idempotencyKey,
        ctx,
        actor,
      );
      return { kind: ws.kind, productionBatch: batch };
    }

    if (!dto.materialId || !dto.segments?.length) {
      throw new BadRequestException('Chọn loại sắt và nhập số đoạn');
    }
    if (ws.kind === WorkstationKind.STEP) {
      const stepBatch = await this.steelIssues.recordStepBatch(
        dto.productionInvoiceId,
        {
          materialId: dto.materialId,
          step: ws.processStep!,
          productionOrderId: dto.productionOrderId,
          segments: dto.segments,
        },
        userId,
        idempotencyKey,
        ctx,
        actor,
      );
      return { kind: ws.kind, stepBatch };
    }

    // CUT - đợt cắt gắn vào 1 lần kho giao (SteelIssue) đã nhận của loại sắt này. Cùng quy tắc chọn với màn
    // Phôi (LenhSanXuatPhoi.tsx targetIssue): ưu tiên lần giao đang giữ đợt CUTTING của chính người báo (đợt cả tổ khi thống kê nhập) cho
    // SKU này (để cộng dồn đúng đợt), không có thì lần giao đã nhận sớm nhất.
    const issueId = await this.pickCutTargetIssue(
      parseBigIntId(dto.productionInvoiceId),
      parseBigIntId(dto.materialId),
      parseBigIntId(dto.productionOrderId),
      userId,
      actor?.viaStats === true,
    );
    const cutBundle = await this.steelIssues.recordCutBatch(
      issueId.toString(),
      { productionOrderId: dto.productionOrderId, segments: dto.segments },
      userId,
      idempotencyKey,
      ctx,
      actor,
    );
    return { kind: ws.kind, cutBundle };
  }

  // ─── Pallet Sơn (24/11/2026, docs THIET-KE-PALLET-SON) ────────────────────────────────────

  /**
   * Câu 6 (chốt 25/11/2026): bật pallet Sơn thì mảnh CÓ đan chỉ báo Sơn qua quét tem pallet ("Sơn xong"), không báo tay ở điểm sơn -
   * trước đây 2 đường dùng chung số kế hoạch, báo tay chen trước làm pallet đã xếp không báo được. Mảnh không đan báo tay như cũ.
   */
  private async assertNotPalletPiece(stage: MfgStage, orderIdRaw: string, pieceIdRaw: string) {
    if (stage !== MfgStage.SON || !isPalletSonEnabled()) return;
    const order = await this.prisma.productionOrder.findUnique({
      where: { id: parseBigIntId(orderIdRaw) },
      select: { bomRevisionId: true },
    });
    if (!order) return;
    const bp = await this.prisma.bomPiece.findUnique({
      where: {
        bomRevisionId_pieceId: {
          bomRevisionId: order.bomRevisionId,
          pieceId: parseBigIntId(pieceIdRaw),
        },
      },
      select: { isWoven: true },
    });
    if (bp?.isWoven) {
      throw new BadRequestException(
        'Mảnh có đan báo Sơn bằng cách quét tem pallet rồi bấm "Sơn xong" - không báo tay ở điểm sơn. Chưa có pallet thì báo thủ kho Sơn xếp pallet.',
      );
    }
  }

  /** Khoá `${SKU}:${mảnh}` của các mảnh có đan (chỉ báo Sơn qua pallet) - cùng điều kiện assertNotPalletPiece. */
  private async palletOnlyPieces(
    stage: MfgStage,
    orders: { id: bigint; bomRevisionId: bigint }[],
  ): Promise<Set<string>> {
    const out = new Set<string>();
    if (stage !== MfgStage.SON || !isPalletSonEnabled() || orders.length === 0) return out;
    const woven = await this.prisma.bomPiece.findMany({
      where: {
        bomRevisionId: { in: [...new Set(orders.map((o) => o.bomRevisionId))] },
        isWoven: true,
      },
      select: { bomRevisionId: true, pieceId: true },
    });
    for (const o of orders) {
      for (const bp of woven) {
        if (bp.bomRevisionId === o.bomRevisionId) out.add(`${o.id}:${bp.pieceId}`);
      }
    }
    return out;
  }

  /** Công nhân Sơn vừa quét tem pallet: pallet + lệnh + mảnh + số. Tắt công tắc: { enabled: false }. */
  async palletView(palletToken: string, user: AuthenticatedUser) {
    if (user.mfgRole !== MfgStage.SON) {
      throw new ForbiddenException('Tem pallet chỉ dành cho công nhân tổ Sơn');
    }
    if (!this.pallets) return { enabled: false, pallet: null };
    return this.pallets.workerView(palletToken);
  }

  /**
   * "Sơn xong pallet này" / "Báo thiếu": 1 lần báo Sơn BÌNH THƯỜNG qua máy (điểm sơn) công nhân đã quét gần nhất - cùng đường
   * report() của máy PIECE: kiểm lệnh làm được ở xưởng của máy, rồi recordProductionBatch (chặn kế hoạch + chặn số Sơn đã nhận,
   * Idempotency-Key bắt buộc). Lệnh / mảnh / số lấy từ pallet; pallet chuyển Sơn xong TRONG cùng transaction báo.
   */
  async paintPallet(
    qrToken: string,
    palletToken: string,
    user: AuthenticatedUser,
    dto: PaintPalletDto,
    idempotencyKey: string | undefined,
  ) {
    if (!idempotencyKey) throw new BadRequestException('Header Idempotency-Key là bắt buộc');
    const pallets = this.pallets;
    if (!pallets) throw new BadRequestException(PALLET_SON_DISABLED_MESSAGE);
    pallets.assertEnabled();
    const ws = await this.resolveWorkstation(qrToken, user);
    // Gói 2: xưởng bật thống kê nhập thì công nhân không tự báo Sơn xong (gửi lại cùng khoá thì trả kết quả cũ trước, Q12).
    if (!(await findFloorReportByKey(this.prisma, idempotencyKey))) {
      await this.assertNotStatsLocked(
        await workstationQueueWorkshopId(this.prisma, ws.workshopId),
        user.id,
      );
    }
    if (ws.stage !== MfgStage.SON || ws.kind !== WorkstationKind.PIECE) {
      throw new BadRequestException(
        'Mã máy đang nhớ không phải điểm báo mảnh của tổ Sơn - quét tem điểm sơn trước rồi quét lại pallet',
      );
    }
    const prep = await pallets.preparePaint(palletToken, dto, idempotencyKey);
    if (prep.replay) {
      return this.paintReplayView(pallets, palletToken);
    }
    const p = prep.prepared;
    const workshopId = await workstationQueueWorkshopId(this.prisma, ws.workshopId);
    // QA 19/12: SKU tạm dừng / chưa Bắt đầu / đã Kết thúc thì báo đúng câu theo SKU (trước rơi vào câu chung "lệnh chưa báo được").
    await assertOrderSkuRunning(this.prisma, p.productionOrderId);
    const stagePis = await this.stages.listReportablePis(MfgStage.SON, workshopId, [
      p.productionInvoiceId,
    ]);
    this.assertPiReportable(MfgStage.SON, p.productionInvoiceId.toString(), [], stagePis);
    const batch = await this.productionBatches.recordProductionBatch(
      p.productionOrderId.toString(),
      { pieceId: p.pieceId.toString(), qty: p.qty, stage: MfgStage.SON },
      user.id,
      user.mfgRole,
      idempotencyKey,
      {
        workstationId: ws.id,
        afterWriteInTx: async (tx, written) => {
          await pallets.markPaintedInTx(tx, p, { ...written, userId: user.id });
          // Gói 2: người làm khi sơn (đường công nhân tự báo = chính người quét).
          await tx.palletLoad.update({
            where: { id: p.loadId },
            data: { paintedWorkerId: user.id },
          });
        },
      },
    );
    await pallets.notifyShort(p, user.id);
    return { ...(await pallets.workerView(palletToken)), productionBatch: batch, short: p.short };
  }

  /**
   * Câu 8 (chốt 25/11/2026): mảnh có đan chỉ quét TEM PALLET (không quét tem điểm sơn trước) rồi "Sơn xong" / "Báo thiếu". Xưởng lấy
   * theo kho Sơn của pallet; lần báo không gắn máy (workstationId null - thống kê theo máy không có dòng này, theo công nhân vẫn đủ).
   */
  async paintPalletDirect(
    palletToken: string,
    user: AuthenticatedUser,
    dto: PaintPalletDto,
    idempotencyKey: string | undefined,
  ) {
    if (!idempotencyKey) throw new BadRequestException('Header Idempotency-Key là bắt buộc');
    const pallets = this.pallets;
    if (!pallets) throw new BadRequestException(PALLET_SON_DISABLED_MESSAGE);
    pallets.assertEnabled();
    const pallet = await this.prisma.pallet.findUnique({
      where: { qrToken: palletToken },
      select: { warehouse: { select: { workshopId: true } } },
    });
    const workshopId = await workstationQueueWorkshopId(
      this.prisma,
      pallet?.warehouse.workshopId ?? null,
    );
    // Gói 2: xưởng (kho Sơn của pallet) hoặc xưởng của công nhân bật thống kê nhập -> chặn; gửi lại cùng khoá thì trả kết quả cũ (Q12).
    if (!(await findFloorReportByKey(this.prisma, idempotencyKey))) {
      await this.assertNotStatsLocked(workshopId, user.id);
    }
    const prep = await pallets.preparePaint(palletToken, dto, idempotencyKey);
    if (prep.replay) {
      return this.paintReplayView(pallets, palletToken);
    }
    const p = prep.prepared;
    // QA 19/12: SKU tạm dừng / chưa Bắt đầu / đã Kết thúc thì báo đúng câu theo SKU (trước rơi vào câu chung "lệnh chưa báo được").
    await assertOrderSkuRunning(this.prisma, p.productionOrderId);
    const stagePis = await this.stages.listReportablePis(MfgStage.SON, workshopId, [
      p.productionInvoiceId,
    ]);
    this.assertPiReportable(MfgStage.SON, p.productionInvoiceId.toString(), [], stagePis);
    const batch = await this.productionBatches.recordProductionBatch(
      p.productionOrderId.toString(),
      { pieceId: p.pieceId.toString(), qty: p.qty, stage: MfgStage.SON },
      user.id,
      user.mfgRole,
      idempotencyKey,
      {
        afterWriteInTx: async (tx, written) => {
          await pallets.markPaintedInTx(tx, p, { ...written, userId: user.id });
          // Gói 2: người làm khi sơn (đường công nhân tự báo = chính người quét).
          await tx.palletLoad.update({
            where: { id: p.loadId },
            data: { paintedWorkerId: user.id },
          });
        },
      },
    );
    await pallets.notifyShort(p, user.id);
    return { ...(await pallets.workerView(palletToken)), productionBatch: batch, short: p.short };
  }

  /**
   * Rà soát 18/12/2026 (C1): từ 09/12 mọi xưởng bật thống kê nhập nên công nhân không tự báo "Sơn xong" pallet được (403), còn
   * nhập thay ở điểm sơn thì mảnh có đan bị chặn (chỉ qua pallet) -> mảnh có đan kẹt ở Sơn. Thống kê / Admin báo thay theo pallet:
   * danh sách pallet Chờ sơn của đúng lệnh + mảnh ở kho Sơn thuộc xưởng của điểm sơn. Công tắc pallet tắt -> [].
   */
  async listPalletsForStats(workstationId: bigint, orderIdRaw: string, pieceIdRaw: string) {
    if (!this.pallets || !isPalletSonEnabled()) return [];
    const ws = await this.loadWorkstationById(workstationId);
    if (ws.stage !== MfgStage.SON || ws.kind !== WorkstationKind.PIECE) return [];
    const workshopId = await workstationQueueWorkshopId(this.prisma, ws.workshopId);
    const rows = await this.prisma.pallet.findMany({
      where: {
        isActive: true,
        status: 'LOADED',
        currentLoad: {
          productionOrderId: parseBigIntId(orderIdRaw),
          pieceId: parseBigIntId(pieceIdRaw),
        },
      },
      orderBy: { code: 'asc' },
      select: {
        id: true,
        code: true,
        warehouse: { select: { workshopId: true } },
        currentLoad: { select: { qty: true, loadedAt: true } },
      },
    });
    const out: { palletId: string; code: string; qty: number; loadedAt: Date }[] = [];
    for (const r of rows) {
      if (!r.currentLoad) continue;
      const wid = await workstationQueueWorkshopId(this.prisma, r.warehouse.workshopId);
      if (wid !== workshopId) continue;
      out.push({
        palletId: r.id.toString(),
        code: r.code,
        qty: r.currentLoad.qty,
        loadedAt: r.currentLoad.loadedAt,
      });
    }
    return out;
  }

  /**
   * C1 (18/12/2026): thống kê / Admin báo "Sơn xong" / "Báo thiếu" 1 pallet thay công nhân - cùng các bước của paintPallet (chuẩn bị,
   * kiểm lệnh báo được, ghi đợt Sơn + đánh dấu pallet trong 1 transaction), nhưng người nhập = actor.enteredById, người làm =
   * actor.workerId (paintedWorkerId), số vào đợt cả tổ như nhập thay ở điểm sơn. Quyền / công tắc xưởng / công nhân đã kiểm ở
   * FloorEntryService. Pallet phải nằm ở kho Sơn cùng xưởng với điểm sơn.
   */
  async paintPalletForStats(
    workstationId: bigint,
    palletIdRaw: string,
    actor: FloorActor,
    dto: PaintPalletDto,
    idempotencyKey: string,
  ) {
    if (!idempotencyKey) throw new BadRequestException('Header Idempotency-Key là bắt buộc');
    const pallets = this.pallets;
    if (!pallets) throw new BadRequestException(PALLET_SON_DISABLED_MESSAGE);
    pallets.assertEnabled();
    const ws = await this.loadWorkstationById(workstationId);
    if (ws.stage !== MfgStage.SON || ws.kind !== WorkstationKind.PIECE) {
      throw new BadRequestException('Chọn điểm báo mảnh của tổ Sơn để báo Sơn xong pallet');
    }
    const workshopId = await workstationQueueWorkshopId(this.prisma, ws.workshopId);
    const pallet = await this.prisma.pallet.findUnique({
      where: { id: parseBigIntId(palletIdRaw) },
      select: { qrToken: true, code: true, warehouse: { select: { workshopId: true } } },
    });
    if (!pallet) throw new NotFoundException('Không tìm thấy pallet');
    const palletWorkshopId = await workstationQueueWorkshopId(
      this.prisma,
      pallet.warehouse.workshopId,
    );
    if (palletWorkshopId !== workshopId) {
      throw new ConflictException(
        `Pallet ${pallet.code} nằm ở kho Sơn của xưởng khác - chọn điểm sơn của xưởng đó`,
      );
    }
    const prep = await pallets.preparePaint(pallet.qrToken, dto, idempotencyKey);
    if (prep.replay) {
      const old = await findFloorReportByKey(this.prisma, idempotencyKey);
      return {
        ...(await this.paintReplayView(pallets, pallet.qrToken)),
        floorReportId: old ? old.id.toString() : null,
      };
    }
    const p = prep.prepared;
    // QA 19/12: SKU tạm dừng / chưa Bắt đầu / đã Kết thúc thì báo đúng câu theo SKU (trước rơi vào câu chung "lệnh chưa báo được").
    await assertOrderSkuRunning(this.prisma, p.productionOrderId);
    const stagePis = await this.stages.listReportablePis(MfgStage.SON, workshopId, [
      p.productionInvoiceId,
    ]);
    this.assertPiReportable(MfgStage.SON, p.productionInvoiceId.toString(), [], stagePis);
    const teamActor: FloorActor = { ...actor, viaStats: true };
    const batch = await this.productionBatches.recordProductionBatch(
      p.productionOrderId.toString(),
      { pieceId: p.pieceId.toString(), qty: p.qty, stage: MfgStage.SON },
      actor.enteredById,
      // Như reportForStats: người nhập không có mfgRole, coi là đúng tổ của điểm sơn.
      MfgStage.SON,
      idempotencyKey,
      {
        workstationId: ws.id,
        afterWriteInTx: async (tx, written) => {
          await pallets.markPaintedInTx(tx, p, { ...written, userId: actor.enteredById });
          await tx.palletLoad.update({
            where: { id: p.loadId },
            data: { paintedWorkerId: actor.workerId ?? null },
          });
        },
      },
      teamActor,
    );
    await pallets.notifyShort(p, actor.enteredById);
    const row = await this.prisma.floorReport.findUnique({
      where: { idempotencyKey },
      select: { id: true },
    });
    return {
      ...(await pallets.workerView(pallet.qrToken)),
      productionBatch: batch,
      short: p.short,
      floorReportId: row ? row.id.toString() : null,
    };
  }

  /**
   * QA 19/12/2026: gửi lại cùng khoá một lần "Sơn xong" / "Báo thiếu" -> trả lại kết quả cũ, "short" đọc từ số đã ghi trên pallet
   * (số sơn xong nhỏ hơn số trên pallet = đã báo thiếu).
   */
  private async paintReplayView(pallets: PalletsService, token: string) {
    const view = await pallets.workerView(token);
    const load = view.pallet?.load;
    const short = load?.paintedQty != null && load.paintedQty < load.qty;
    return { ...view, productionBatch: null, short };
  }

  /** Mã khu nhận sắt: người nhận đếm rồi tự điền số cây (Sếp chốt, mục 17) - dùng đúng receive() cũ. */
  async receiveSteel(
    qrToken: string,
    user: AuthenticatedUser,
    steelIssueId: string,
    receivedBarCount?: number,
  ) {
    // 09/12/2026: bỏ quét QR - nhận sắt do người thống kê làm ở mục Nhập sản lượng (receiveSteelForWorkshop). Giữ thân hàm cũ bên
    // dưới để mở lại nhanh nếu cần; cờ khai kiểu boolean để không bị coi là mã chết.
    const qrReceiveClosed: boolean = true;
    if (qrReceiveClosed) {
      throw new ForbiddenException(
        'Nhận sắt đã chuyển sang người thống kê làm ở mục Nhập sản lượng',
      );
    }
    const ws = await this.resolveWorkstation(qrToken, user);
    if (ws.kind !== WorkstationKind.STEEL_RECEIVE) {
      throw new BadRequestException('Mã này không phải mã khu nhận sắt');
    }
    // Lô sắt của xưởng khác thì không nhận ở mã của xưởng này (hàng đợi đã tách theo xưởng).
    const issue = await this.prisma.steelIssue.findUnique({
      where: { id: parseBigIntId(steelIssueId) },
      select: { productionInvoiceId: true },
    });
    if (issue) {
      const machineWorkshopId = await workstationQueueWorkshopId(this.prisma, ws.workshopId);
      const piWorkshopId = await queueWorkshopIdOfPi(
        this.prisma,
        MfgStage.PHOI,
        issue.productionInvoiceId,
      );
      if (piWorkshopId !== machineWorkshopId) {
        throw new ConflictException(
          'Lô sắt này của xưởng khác. Lô của xưởng nào thì nhận bằng mã "Khu nhận sắt" của xưởng đó; nhầm thì báo thủ kho.',
        );
      }
    }
    return this.steelIssues.receive(steelIssueId, user.id, receivedBarCount);
  }

  /**
   * Thống kê nhận sắt trên web (thay tem "Khu nhận sắt"): cùng kiểm xưởng như receiveSteel, nhưng xưởng do người nhập chọn
   * (đã kiểm phạm vi ở FloorEntryService). Lô của xưởng khác -> 409; nhận vẫn qua steelIssues.receive.
   */
  async receiveSteelForWorkshop(
    workshopId: bigint,
    userId: string,
    steelIssueId: string,
    receivedBarCount?: number,
  ) {
    const issue = await this.prisma.steelIssue.findUnique({
      where: { id: parseBigIntId(steelIssueId) },
      select: { productionInvoiceId: true },
    });
    if (issue) {
      const piWorkshopId = await queueWorkshopIdOfPi(
        this.prisma,
        MfgStage.PHOI,
        issue.productionInvoiceId,
      );
      if (piWorkshopId !== workshopId) {
        throw new ConflictException('Lô sắt này của xưởng khác - chọn đúng xưởng hoặc báo thủ kho');
      }
    }
    return this.steelIssues.receive(steelIssueId, userId, receivedBarCount);
  }

  /**
   * "Sản lượng của tôi" (mục 20.5): mọi lần MÌNH báo trong khoảng thời gian, kèm trạng thái đợt (chờ kiểm hàng /
   * KCS đang chấm / đã KCS) và lần bị QLSX đảo + lý do. Đây là số ĐÃ BÁO, không phải số đạt KCS - nhân sự tính
   * công ở giai đoạn sau. P1: lần báo thuộc đợt đã chấm có thêm `kcs: { failedQty, shortQty }` = số lỗi / thiếu của
   * CẢ ĐỢT (cộng các phiếu chấm của đợt); null với đợt đang mở / đã chốt chờ chấm, hoặc đợt cũ không có phiếu chấm.
   */
  async myOutput(userId: string, from?: string, to?: string) {
    const toDate = to ? new Date(to) : new Date();
    const fromDate = from ? new Date(from) : new Date(toDate.getTime() - 7 * 24 * 3600 * 1000);
    if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
      throw new BadRequestException('Từ ngày/đến ngày phải là ngày hợp lệ (YYYY-MM-DD)');
    }
    const rows = await this.prisma.floorReport.findMany({
      where: {
        // Gói 2 (K8): "Sản lượng của tôi" đọc theo NGƯỜI LÀM (workerId) - công nhân tự báo thì trùng người nhập, thống kê nhập thay thì
        // số hiện cho công nhân đã làm.
        workerId: userId,
        reversalOfId: null,
        createdAt: { gte: fromDate, lte: toDate },
      },
      orderBy: { createdAt: 'desc' },
      take: 500,
      include: {
        workstation: { select: { code: true, name: true } },
        productionInvoice: { select: { code: true } },
        // Gói 2: "nhập bởi" - tài khoản bấm lưu (khác người làm khi thống kê nhập thay).
        reportedBy: { select: { firstName: true, lastName: true, username: true } },
        lines: {
          include: {
            segmentSpec: { select: { cutLengthMm: true, material: { select: { code: true } } } },
            piece: { select: { code: true, name: true } },
          },
        },
        reversedBy: {
          select: {
            reason: true,
            createdAt: true,
            reportedBy: { select: { firstName: true, lastName: true, username: true } },
          },
        },
        cutBundle: {
          select: {
            status: true,
            isTeam: true,
            qcReviews: { select: { failedQty: true, shortQty: true } },
            steelIssue: { select: { productionInvoice: { select: { code: true } } } },
          },
        },
        stepBatch: {
          select: {
            step: true,
            isTeam: true,
            stepBundleId: true,
            stepBundle: {
              select: { status: true, qcReviews: { select: { failedQty: true, shortQty: true } } },
            },
            productionInvoice: { select: { code: true } },
          },
        },
        productionBatch: {
          select: {
            stage: true,
            status: true,
            isTeam: true,
            qcReviews: { select: { failedQty: true, shortQty: true } },
            productionOrder: {
              select: {
                productionInvoiceItem: {
                  select: { productionInvoice: { select: { code: true } } },
                },
              },
            },
          },
        },
      },
    });

    const reportRows = rows.map((r) => {
      let piCode: string | null = null;
      let state: 'OPEN' | 'AWAITING_QC' | 'QC_DONE' | 'REMOVED' = 'REMOVED';
      let reviews: { failedQty: number; shortQty: number }[] = [];
      if (r.cutBundle) {
        piCode = r.cutBundle.steelIssue.productionInvoice.code;
        state =
          r.cutBundle.status === CutBundleStatus.CUTTING
            ? 'OPEN'
            : r.cutBundle.status === CutBundleStatus.AWAITING_QC
              ? 'AWAITING_QC'
              : 'QC_DONE';
        reviews = r.cutBundle.qcReviews;
      } else if (r.stepBatch) {
        piCode = r.stepBatch.productionInvoice.code;
        state = !r.stepBatch.stepBundle
          ? 'OPEN'
          : r.stepBatch.stepBundle.status === 'AWAITING_QC'
            ? 'AWAITING_QC'
            : 'QC_DONE';
        reviews = r.stepBatch.stepBundle?.qcReviews ?? [];
      } else if (r.productionBatch) {
        piCode =
          r.productionBatch.productionOrder.productionInvoiceItem.productionInvoice?.code ?? null;
        state = r.productionBatch.status;
        reviews = r.productionBatch.qcReviews;
      }
      const kcs =
        state === 'QC_DONE' && reviews.length > 0
          ? {
              failedQty: reviews.reduce((n, v) => n + v.failedQty, 0),
              shortQty: reviews.reduce((n, v) => n + v.shortQty, 0),
            }
          : null;
      // P1 (19/11): mã đợt KCS chấm - FE gom các lần báo cùng đợt để chỉ hiện nhãn "KCS chấm cả đợt" 1 lần (kcs là số của
      // CẢ đợt). Công đoạn phụ: đợt = nhóm gửi KCS (stepBundle); chưa gom thì null.
      const batchKey =
        r.cutBundleId != null
          ? `CUT:${r.cutBundleId.toString()}`
          : r.stepBatch?.stepBundleId != null
            ? `STEP:${r.stepBatch.stepBundleId.toString()}`
            : r.productionBatchId != null
              ? `BATCH:${r.productionBatchId.toString()}`
              : null;
      return {
        id: r.id.toString(),
        kind: r.kind,
        createdAt: r.createdAt,
        piCode: r.productionInvoice?.code ?? piCode,
        step: r.stepBatch?.step ?? null,
        workstation: r.workstation,
        state,
        kcs,
        batchKey,
        enteredByName: fullName(r.reportedBy),
        // Id người nhập (= reportedById): FE so theo id, không so tên.
        enteredById: r.reportedById,
        // Đợt cả tổ (thống kê nhập thay): FE ghi "Tổ: KCS …" thay vì kết quả riêng.
        isTeam: r.cutBundle?.isTeam ?? r.stepBatch?.isTeam ?? r.productionBatch?.isTeam ?? false,
        reversed: r.reversedBy
          ? {
              reason: r.reversedBy.reason,
              at: r.reversedBy.createdAt,
              byName: fullName(r.reversedBy.reportedBy),
            }
          : null,
        lines: r.lines.map((l) => ({
          qty: l.qty,
          segment: l.segmentSpec
            ? {
                cutLengthMm: Number(l.segmentSpec.cutLengthMm),
                materialCode: l.segmentSpec.material.code,
              }
            : null,
          piece: l.piece ? { code: l.piece.code, name: l.piece.name } : null,
        })),
      };
    });

    // V2 (sửa Gói 2): pat / mảnh vật tư TP / chân nhôm / chốt / pat tồn chung NHẬP TAY không có FloorReport, chỉ có workerId trên lần
    // nhập -> gộp thêm để công nhân thấy số đã nhập thay mình. Trạng thái KCS theo nhóm gửi KCS của lần nhập.
    const bundleState = (b: { status: string } | null | undefined) =>
      !b ? 'OPEN' : b.status === 'AWAITING_QC' ? 'AWAITING_QC' : 'QC_DONE';
    const bundleKcs = (
      state: string,
      reviews: { failedQty: number; shortQty: number }[] | undefined,
    ) =>
      state === 'QC_DONE' && reviews && reviews.length > 0
        ? {
            failedQty: reviews.reduce((n, v) => n + v.failedQty, 0),
            shortQty: reviews.reduce((n, v) => n + v.shortQty, 0),
          }
        : null;
    const manualWhere = { workerId: userId, reportedAt: { gte: fromDate, lte: toDate } };
    const bundleSelect = {
      select: { status: true, qcReviews: { select: { failedQty: true, shortQty: true } } },
    };
    const [pieceBatches, yieldBatches] = await Promise.all([
      this.prisma.pieceStepBatch.findMany({
        where: manualWhere,
        orderBy: { reportedAt: 'desc' },
        take: 500,
        include: {
          piece: { select: { code: true, name: true } },
          reportedBy: { select: { firstName: true, lastName: true, username: true } },
          pieceStepBundle: bundleSelect,
          productionOrder: {
            select: {
              productionInvoiceItem: { select: { productionInvoice: { select: { code: true } } } },
            },
          },
        },
      }),
      this.prisma.materialYieldStepBatch.findMany({
        where: manualWhere,
        orderBy: { reportedAt: 'desc' },
        take: 500,
        include: {
          reportedBy: { select: { firstName: true, lastName: true, username: true } },
          materialYieldStepBundle: bundleSelect,
          productionInvoice: { select: { code: true } },
          recipe: {
            select: { outputMaterial: { select: { code: true, name: true, unit: true } } },
          },
        },
      }),
    ]);
    const pieceRows = pieceBatches.map((b) => {
      const state = bundleState(b.pieceStepBundle);
      return {
        id: `PSB:${b.id.toString()}`,
        kind: 'PIECE_STEP' as const,
        createdAt: b.reportedAt,
        piCode: b.productionOrder.productionInvoiceItem.productionInvoice?.code ?? null,
        step: b.step,
        workstation: null,
        state,
        kcs: bundleKcs(state, b.pieceStepBundle?.qcReviews),
        batchKey: b.pieceStepBundleId != null ? `PSBUNDLE:${b.pieceStepBundleId.toString()}` : null,
        enteredByName: fullName(b.reportedBy),
        enteredById: b.reportedById,
        isTeam: false,
        reversed: null,
        lines: [
          {
            qty: b.qty,
            segment: null,
            piece: { code: b.piece.code, name: b.piece.name },
          },
        ],
      };
    });
    const yieldRows = yieldBatches.map((b) => {
      const state = bundleState(b.materialYieldStepBundle);
      const m = b.recipe.outputMaterial;
      return {
        id: `MYB:${b.id.toString()}`,
        kind: 'MATERIAL_YIELD' as const,
        createdAt: b.reportedAt,
        piCode: b.productionInvoice?.code ?? null,
        step: b.step,
        workstation: null,
        state,
        kcs: bundleKcs(state, b.materialYieldStepBundle?.qcReviews),
        batchKey:
          b.materialYieldStepBundleId != null
            ? `MYBUNDLE:${b.materialYieldStepBundleId.toString()}`
            : null,
        enteredByName: fullName(b.reportedBy),
        enteredById: b.reportedById,
        isTeam: false,
        reversed: null,
        lines: [
          {
            qty: b.qty,
            segment: null,
            piece: null,
            material: { code: m.code, name: m.name, unit: m.unit },
          },
        ],
        ...(b.warehouseId != null ? { pool: 'TON_CHUNG' as const } : {}),
      };
    });
    return [...reportRows, ...pieceRows, ...yieldRows]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, 500);
  }

  /**
   * Gói 2: màn quét hiện hay ẩn form báo của tài khoản này (`GET /floor/my-mode`). Xưởng CỦA CÔNG NHÂN bật thống kê nhập -> không
   * báo được (công nhân chưa gắn xưởng thì chỉ bị chặn theo xưởng của máy lúc quét - Q8 - nên ở đây vẫn cho).
   */
  async getMyMode(
    user: AuthenticatedUser,
    ws?: string,
  ): Promise<{ canReport: boolean; reason: string | null; wsKind: WorkstationKind | null }> {
    // `ws` (mã QR tem, tuỳ chọn): trả loại tem để FE biết Khu nhận sắt (mở thẳng) hay tem máy (hiện câu chặn) mà không gọi
    // GET /floor/scan/:token bị 403. Không kiểm tổ, không ném lỗi: không gửi ws / tem không có / máy đã tắt -> null.
    let wsKind: WorkstationKind | null = null;
    if (ws) {
      const w = await this.prisma.workstation.findUnique({
        where: { qrToken: ws },
        select: { kind: true, isActive: true, workshopId: true },
      });
      wsKind = w?.isActive ? w.kind : null;
      // K4: tem máy (không phải Khu nhận sắt) thuộc xưởng đã bật thì cũng không báo được - kể cả công nhân xưởng khác / chưa gắn xưởng
      // (trước đây chỉ xét xưởng của công nhân nên FE vẫn gọi GET scan rồi nhận 403).
      if (w?.isActive && w.kind !== WorkstationKind.STEEL_RECEIVE) {
        const machine = await loadStatsWorkshop(
          this.prisma,
          await workstationQueueWorkshopId(this.prisma, w.workshopId),
        );
        if (machine?.enabled) {
          return { canReport: false, reason: statsLockedMessage(machine.name), wsKind };
        }
      }
    }
    const u = await this.prisma.user.findUnique({
      where: { id: user.id },
      select: { workshopId: true },
    });
    if (u?.workshopId != null) {
      const w = await loadStatsWorkshop(this.prisma, u.workshopId);
      if (w?.enabled) return { canReport: false, reason: statsLockedMessage(w.name), wsKind };
    }
    return { canReport: true, reason: null, wsKind };
  }

  // ─── nội bộ ─────────────────────────────────────────────────────────────────

  /**
   * K4 (Gói 2): công nhân / tài khoản tổ cũ không tự báo khi xưởng của MÁY bật HOẶC xưởng của CÔNG NHÂN bật (công nhân chưa gắn xưởng
   * thì chỉ xét xưởng của máy - Q8). `machineWorkshopId` đã qua `workstationQueueWorkshopId` (máy chưa gắn xưởng = xưởng mặc định).
   */
  private async assertNotStatsLocked(machineWorkshopId: bigint | null, userId: string) {
    const machine = await loadStatsWorkshop(this.prisma, machineWorkshopId);
    if (machine?.enabled) throw new ForbiddenException(statsLockedMessage(machine.name));
    const u = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { workshopId: true },
    });
    if (u?.workshopId != null) {
      const w = await loadStatsWorkshop(this.prisma, u.workshopId);
      if (w?.enabled) throw new ForbiddenException(statsLockedMessage(w.name));
    }
  }

  /** Máy theo id cho họ route `/floor/entry` (không qua tem): máy phải còn bật. */
  private async loadWorkstationById(
    workstationId: bigint,
  ): Promise<Workstation & { workshop?: { name: string } | null }> {
    const ws = await this.prisma.workstation.findUnique({
      where: { id: workstationId },
      include: { workshop: { select: { name: true } } },
    });
    if (!ws) throw new NotFoundException('Không tìm thấy máy / điểm đã chọn');
    if (!ws.isActive) {
      throw new NotFoundException('Máy này đang tắt - báo QLSX bật lại máy ở “Máy & tem QR”');
    }
    return ws;
  }

  /** Xưởng của máy phải đang bật thống kê nhập thay (400 theo hợp đồng); trả xưởng đó. */
  private async assertStatsWorkshopOn(ws: Workstation): Promise<{ id: bigint; name: string }> {
    const workshop = await loadStatsWorkshop(
      this.prisma,
      await workstationQueueWorkshopId(this.prisma, ws.workshopId),
    );
    if (!workshop) throw new BadRequestException('Chưa có xưởng nào để nhập thống kê');
    if (!workshop.enabled) {
      throw new BadRequestException(`${workshopLabel(workshop.name)} chưa bật thống kê nhập thay`);
    }
    return workshop;
  }

  private async resolveWorkstation(
    qrToken: string,
    user: AuthenticatedUser,
  ): Promise<Workstation & { workshop?: { name: string } | null }> {
    // include xưởng để brief máy ghi được tên xưởng (13/11/2026)
    const ws = await this.prisma.workstation.findUnique({
      where: { qrToken },
      include: { workshop: { select: { name: true } } },
    });
    if (!ws) {
      throw new NotFoundException('Mã QR không còn dùng - báo QLSX in lại tem');
    }
    if (!ws.isActive) {
      throw new NotFoundException('Máy này đang tắt - báo QLSX bật lại máy ở “Máy & tem QR”');
    }
    // Chỉ công nhân CÙNG TỔ báo được qua mã của máy này (mfgRole = tổ).
    if (user.mfgRole !== ws.stage) {
      throw new ForbiddenException(
        `Mã này của tổ ${STAGE_LABEL[ws.stage] ?? ws.stage} - tài khoản của bạn thuộc tổ khác`,
      );
    }
    return ws;
  }

  /** Việc đã chia cho máy cắt (đợt C0). Lỗi chỉ ghi log, màn quét không được hỏng. */
  private async loadMachineWork(workstationId: bigint): Promise<CutMachineWork> {
    try {
      return await this.cutAllocation.getMachineWork(workstationId);
    } catch (e) {
      this.logger.warn(`Không dựng được việc của máy ${workstationId}: ${(e as Error).message}`);
      return { rows: [], barsDoneEst: 0, barsLeftEst: 0, status: 'EMPTY' };
    }
  }

  /**
   * Lệnh báo được nhờ bảng chia máy cắt (đợt C2) - chỉ máy thuộc tổ Phôi; tổ khác rỗng. CUT: lệnh
   * có dòng chia trên CHÍNH máy
   * này (theo seq); STEP/PIECE: lệnh có dòng chia trên mọi máy cắt cùng xưởng. Lỗi chỉ ghi log (coi
   * như không có lệnh nào).
   */
  private async loadAllocationPis(
    ws: Workstation,
    queueWorkshopId: bigint | null,
    machineWork: CutMachineWork | null,
  ): Promise<Array<{ productionInvoiceId: string; code: string }>> {
    if (ws.stage !== MfgStage.PHOI) return [];
    try {
      if (ws.kind === WorkstationKind.CUT) {
        const work = machineWork ?? (await this.loadMachineWork(ws.id));
        const seen = new Set<string>();
        const out: Array<{ productionInvoiceId: string; code: string }> = [];
        for (const r of [...work.rows].sort((a, b) => a.seq - b.seq)) {
          if (seen.has(r.productionInvoiceId)) continue;
          seen.add(r.productionInvoiceId);
          out.push({ productionInvoiceId: r.productionInvoiceId, code: r.piCode });
        }
        // Huỷ lệnh đợt 2 - Q3 (24/11/2026): lệnh có SKU đã huỷ mà QLSX cho cắt tiếp không còn trên bảng chia máy (lệnh có thể không
        // còn SKU chạy) - mọi máy cắt của xưởng làm lệnh đều báo cắt được cho SKU đó.
        for (const p of await this.loadContinuedCutPis(ws.workshopId)) {
          if (seen.has(p.productionInvoiceId)) continue;
          seen.add(p.productionInvoiceId);
          out.push(p);
        }
        return out;
      }
      if (queueWorkshopId == null) return [];
      const pis = await this.cutAllocation.getWorkshopAllocationPis(queueWorkshopId);
      // Nghiệp vụ 26/11 câu 3: máy công đoạn phụ cũng làm đoạn cắt tiếp của SKU đã huỷ (lệnh có thể không còn trên bảng chia). Lỗi phần
      // thêm này chỉ log, không làm mất lệnh của bảng chia.
      if (ws.kind !== WorkstationKind.STEP) return pis;
      let continued: Array<{ productionInvoiceId: string; code: string }> = [];
      try {
        continued = await this.loadContinuedCutPis(ws.workshopId);
      } catch (e) {
        this.logger.warn(
          `Không lấy được lệnh cắt tiếp SKU huỷ cho máy ${ws.id}: ${(e as Error).message}`,
        );
      }
      const seen = new Set(pis.map((p) => p.productionInvoiceId));
      return [...pis, ...continued.filter((p) => !seen.has(p.productionInvoiceId))];
    } catch (e) {
      this.logger.warn(
        `Không lấy được lệnh của bảng chia cho máy ${ws.id}: ${(e as Error).message}`,
      );
      return [];
    }
  }

  /** Q3: lệnh của xưởng có SKU đã huỷ mà QLSX cho cắt tiếp (đề nghị huỷ đã duyệt, cutDecision CONTINUE). */
  private async loadContinuedCutPis(
    workshopId: bigint | null,
  ): Promise<Array<{ productionInvoiceId: string; code: string }>> {
    if (workshopId == null) return [];
    const rows = await this.prisma.productionInvoiceItem.findMany({
      where: {
        workshopId,
        productionInvoiceId: { not: null },
        productionOrder: {
          is: CUT_CONTINUED_ORDER,
        },
      },
      select: { productionInvoice: { select: { id: true, code: true } } },
    });
    const out = new Map<string, string>();
    for (const r of rows) {
      if (r.productionInvoice) out.set(r.productionInvoice.id.toString(), r.productionInvoice.code);
    }
    return [...out].map(([productionInvoiceId, code]) => ({ productionInvoiceId, code }));
  }

  /**
   * Lệnh báo được: Phôi theo bảng chia máy cắt (như cũ); Hàn / Sơn theo tập lệnh làm được (D2). Lệnh ngoài tập -> 409 (câu của
   * hợp đồng D5, không nhắc "Chuyển PI tiếp" vì hàng đợi đã bỏ).
   */
  private assertPiReportable(
    stage: MfgStage,
    productionInvoiceId: string,
    allocationPis: { productionInvoiceId: string }[],
    stagePis: StagePi[],
  ) {
    const id = parseBigIntId(productionInvoiceId).toString();
    if (stage === MfgStage.PHOI) {
      if (allocationPis.some((p) => p.productionInvoiceId === id)) return;
      throw new ConflictException(
        'Lệnh này chưa làm được ở tổ Phôi của xưởng này (lệnh không có trong bảng chia máy cắt của xưởng, hoặc đã xong / đã kết thúc). Tải lại màn để xem lệnh làm được.',
      );
    }
    if (stagePis.some((p) => p.productionInvoiceId.toString() === id)) return;
    const upstream = stage === MfgStage.SON ? 'khung Hàn' : 'mảnh Phôi';
    throw new ConflictException(
      `Lệnh này chưa làm được ở tổ ${STAGE_LABEL[stage] ?? stage} của xưởng này (chưa có ${upstream} đạt KCS, hoặc đã đủ số / đã kết thúc). Tải lại màn để xem lệnh làm được.`,
    );
  }

  private async assertOrderInPi(productionOrderId: string, productionInvoiceId: string) {
    const order = await this.prisma.productionOrder.findFirst({
      where: {
        id: parseBigIntId(productionOrderId),
        productionInvoiceItem: { productionInvoiceId: parseBigIntId(productionInvoiceId) },
      },
      select: { id: true },
    });
    if (!order) throw new BadRequestException('SKU không thuộc PI này');
  }

  private async pickCutTargetIssue(
    piId: bigint,
    materialId: bigint,
    orderId: bigint,
    userId: string,
    isTeam = false,
  ): Promise<bigint> {
    const issues = await this.prisma.steelIssue.findMany({
      where: {
        productionInvoiceId: piId,
        materialId,
        status: { not: SteelIssueStatus.ISSUED },
      },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        bundles: {
          where: {
            status: CutBundleStatus.CUTTING,
            productionOrderId: orderId,
            // Gói 2: đợt cả tổ chỉ cho đường thống kê; đường riêng không lấy đợt cả tổ.
            ...(isTeam
              ? { isTeam: true }
              : { isTeam: false, OR: [{ openedById: userId }, { openedById: null }] }),
          },
          select: { id: true },
        },
      },
    });
    if (issues.length === 0) {
      throw new ConflictException(
        'Loại sắt này chưa nhận - quét mã khu nhận sắt để xác nhận trước khi báo cắt',
      );
    }
    return (issues.find((i) => i.bundles.length > 0) ?? issues[0]).id;
  }

  private async buildPiContext(ws: Workstation, productionInvoiceId: string) {
    const piId = parseBigIntId(productionInvoiceId);
    const [pi, orders] = await Promise.all([
      this.prisma.productionInvoice.findUniqueOrThrow({
        where: { id: piId },
        select: { id: true, code: true },
      }),
      // Huỷ lệnh theo SKU (23/11/2026): SKU đã huỷ không còn để chọn báo - trừ máy cắt + máy công đoạn phụ tổ Phôi khi QLSX cho
      // cắt tiếp (Q3 24/11; nghiệp vụ 26/11 câu 3: đoạn cắt tiếp làm đủ công đoạn). Máy báo mảnh không liệt kê (review IT 26/11 mục 2.5).
      this.prisma.productionOrder.findMany({
        where: {
          productionInvoiceItem: { productionInvoiceId: piId },
          OR: [
            NOT_CANCELLED_ORDER,
            ...(ws.stage === MfgStage.PHOI &&
            (ws.kind === WorkstationKind.CUT || ws.kind === WorkstationKind.STEP)
              ? [CUT_CONTINUED_ORDER]
              : []),
          ],
        },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          poNumber: true,
          quantity: true,
          floorStage: true,
          status: true,
          bomRevisionId: true,
          mfgProduct: { select: { name: true, factoryCode: true } },
        },
      }),
    ]);
    const base = {
      productionInvoiceId: pi.id.toString(),
      code: pi.code,
      orders: orders.map((o) => ({
        productionOrderId: o.id.toString(),
        poNumber: o.poNumber,
        sku: o.mfgProduct.factoryCode,
        productName: o.mfgProduct.name,
        quantity: o.quantity,
        floorStage: o.floorStage,
        // Lỗi 2 (nghiệp vụ báo 28/11): SKU đã huỷ mà QLSX cho cắt tiếp có floorStage FINISHED - FE không được báo "chưa cho làm".
        ...(o.status === ProductionOrderStatus.CANCELLED ? { cutContinued: true } : {}),
      })),
    };

    if (ws.kind === WorkstationKind.PIECE) {
      const plans = await this.productionBatches.getBatchPlanBatch(
        orders.map((o) => o.id.toString()),
        ws.stage,
      );
      // Kế hoạch mảnh bỏ qua đợt OPEN (chưa báo xong cho KCS) - thêm số đó để công nhân thấy lần báo vừa lưu đã vào.
      // P1: maxNow = max(0, cần - đạt - chờ KCS chấm - đang mở) = số tối đa lần báo kế tiếp được nhận (cùng công thức
      // ProductionBatchesService chặn báo vượt); đạt (passedQty) đã trừ lỗi + thiếu nên đoạn lỗi được báo bù.
      const open = await this.prisma.productionBatch.groupBy({
        by: ['productionOrderId', 'pieceId'],
        where: {
          stage: ws.stage,
          status: ProductionBatchStatus.OPEN,
          productionOrderId: { in: orders.map((o) => o.id) },
        },
        _sum: { reportedQty: true },
      });
      const openQty = new Map(
        open.map((r) => [`${r.productionOrderId}:${r.pieceId}`, r._sum.reportedQty ?? 0]),
      );
      // Giao nhận giữa tổ: tắt công tắc -> null, kết quả giữ nguyên như cũ (không thêm trường).
      const caps = this.stageHandover
        ? await this.stageHandover.receivedCapsForWorker(piId, ws.stage)
        : null;
      // Chạy thử 04/12: mảnh có đan chỉ báo Sơn qua pallet (assertNotPalletPiece) - báo trước cho FE khoá ô nhập, khỏi bấm rồi mới bị chặn.
      const palletOnly = await this.palletOnlyPieces(ws.stage, orders);
      const piecePlans = Object.fromEntries(
        Object.entries(plans).map(([orderId, plan]) => [
          orderId,
          {
            ...plan,
            items: plan.items.map((it) => {
              const open = openQty.get(`${orderId}:${it.pieceId}`) ?? 0;
              // Q7e (Gói 2): luôn trả boolean cho từng mảnh (trước chỉ có khi true).
              const pallet = { palletOnly: palletOnly.has(`${orderId}:${it.pieceId}`) };
              if (!caps) {
                return {
                  ...it,
                  ...pallet,
                  openQty: open,
                  maxNow: pieceMaxNow({ ...it, openQty: open }),
                };
              }
              // maxNow = min(còn theo kế hoạch, còn theo hàng đã nhận) - cùng số BE chặn lúc báo.
              const cap = caps.get(`${orderId}:${it.pieceId}`) ?? null;
              return {
                ...it,
                ...pallet,
                openQty: open,
                maxNow: pieceMaxNow({ ...it, openQty: open, receivedLeft: cap?.receivedLeft }),
                handover: cap
                  ? {
                      mode: cap.mode,
                      receivedQty: cap.receivedQty,
                      usedQty: cap.usedQty,
                      receivedLeft: cap.receivedLeft,
                      overrideQty: cap.overrideQty,
                    }
                  : null,
              };
            }),
          },
        ]),
      );
      return { ...base, piecePlans };
    }

    // CUT/STEP: tiến độ theo loại sắt -> cỡ đoạn (byOrder cho biết cỡ nào thuộc SKU nào).
    // P1 (18/11/2026): `done` trả về màn quét = SỐ ĐÃ TÍNH = thô - lỗi - thiếu (API phoi-progress: done = thô - thiếu,
    // vẫn gồm lỗi - khác nghĩa, đừng lẫn). `reportedQty` = số thô công nhân đã báo (đọc trường reportedQty của tiến độ,
    // KHÔNG lấy done). Kèm `failed` (lỗi KCS), `shortQty` (KCS ghi thiếu), `baseRequired` / `extraNeed` (required =
    // định mức + cắt lại), `maxNow` (lần báo kế tiếp tối đa, BE chặn đúng số này) và `physicalLeft` (số đoạn còn làm
    // được, null với Cắt). FE chỉ hiện các số này, không tự tính lại.
    // Loại sắt chưa có lần giao nào đã nhận thì CUT chưa báo được (receivedBarCount 0) - FE hiện "chưa nhận sắt".
    const progress =
      ws.kind === WorkstationKind.CUT
        ? await this.steelIssues.getPhoiProgress(productionInvoiceId)
        : await this.steelIssues.getStepProgress(productionInvoiceId, ws.processStep!);
    const received = await this.prisma.steelIssue.groupBy({
      by: ['materialId'],
      where: { productionInvoiceId: piId, status: { not: SteelIssueStatus.ISSUED } },
      _count: { _all: true },
    });
    const receivedSet = new Set(received.map((r) => r.materialId.toString()));
    // 09/12/2026: lô kho đã xuất mà chưa ai nhận, theo loại sắt - FE phân biệt "kho chưa xuất" (báo thủ kho) với "đã xuất, chờ nhận"
    // (nút Nhận ngay). Từ 07/12 có chữ ký là đã nhận nên thường rỗng, chỉ còn lô cũ.
    const toReceive = await this.prisma.steelIssue.findMany({
      where: { productionInvoiceId: piId, status: SteelIssueStatus.ISSUED },
      orderBy: { issuedAt: 'asc' },
      select: { id: true, materialId: true },
    });
    const toReceiveByMaterial = new Map<string, string[]>();
    for (const r of toReceive) {
      const key = r.materialId.toString();
      toReceiveByMaterial.set(key, [...(toReceiveByMaterial.get(key) ?? []), r.id.toString()]);
    }
    // Chưa nhận mà cũng chưa có lô nào chờ nhận = kho chưa xuất loại sắt này cho lệnh.
    const receiveStateOf = (materialId: string): 'NOT_ISSUED' | 'TO_RECEIVE' | 'RECEIVED' =>
      receivedSet.has(materialId)
        ? 'RECEIVED'
        : toReceiveByMaterial.has(materialId)
          ? 'TO_RECEIVE'
          : 'NOT_ISSUED';
    return {
      ...base,
      materials: progress.map((m) => ({
        materialId: m.materialId,
        materialCode: m.materialCode,
        materialName: m.materialName,
        hasReceivedSteel: receivedSet.has(m.materialId),
        receiveState: receiveStateOf(m.materialId),
        toReceiveIssueIds: toReceiveByMaterial.get(m.materialId) ?? [],
        segments: m.segments.map((s) => ({
          segmentSpecId: s.segmentSpecId,
          cutLengthMm: s.cutLengthMm,
          required: s.required,
          baseRequired: s.baseRequired,
          extraNeed: s.extraNeed,
          done: goodQty({ done: s.done, failed: s.failed ?? 0 }),
          failed: s.failed ?? 0,
          shortQty: s.shortQty,
          reportedQty: s.reportedQty,
          maxNow: s.maxNow,
          // 01/12/2026: đoạn dư theo phương án (đã gồm trong maxNow, không gồm trong required).
          planSurplus: s.planSurplus ?? 0,
          physicalLeft: s.physicalLeft,
          byOrder: s.byOrder.map((b) => ({
            productionOrderId: b.productionOrderId,
            ...(b.cutContinued ? { cutContinued: true } : {}),
            required: b.required,
            baseRequired: b.baseRequired,
            extraNeed: b.extraNeed,
            done: goodQty({ done: b.done, failed: b.failed ?? 0 }),
            failed: b.failed ?? 0,
            shortQty: b.shortQty,
            reportedQty: b.reportedQty,
            maxNow: b.maxNow,
            planSurplus: b.planSurplus ?? 0,
            physicalLeft: b.physicalLeft,
          })),
        })),
      })),
    };
  }

  /**
   * Đợt kho đã xuất, chưa ai nhận, của PI có SKU đang chạy - hoặc PI receive() cho nhận dù không SKU nào chạy (SKU huỷ được cắt tiếp,
   * PI đã huỷ hết SKU: review IT 26/11 mục 2.3, cùng điều kiện steelReceiveExemptPiWhere).
   */
  async listSteelToReceive(machineWorkshopId: bigint | null) {
    const rows = await this.prisma.steelIssue.findMany({
      where: {
        status: SteelIssueStatus.ISSUED,
        productionInvoice: {
          OR: [
            {
              items: {
                some: { productionOrder: { floorStage: ProductionOrderFloorStage.ACTIVE } },
              },
            },
            steelReceiveExemptPiWhere(),
          ],
        },
      },
      orderBy: { issuedAt: 'asc' },
      select: {
        id: true,
        barCount: true,
        barLengthMm: true,
        issuedAt: true,
        productionInvoice: { select: { id: true, code: true } },
        material: { select: { code: true, name: true } },
        issuedBy: { select: { firstName: true, lastName: true, username: true } },
      },
    });
    // Chỉ lô của xưởng máy đang quét (xưởng của PI theo tổ Phôi; máy chưa gắn xưởng = xưởng mặc định).
    const machineWorkshopOf = await workstationQueueWorkshopId(this.prisma, machineWorkshopId);
    const piWorkshopOf = await queueWorkshopIdsOfPis(this.prisma, MfgStage.PHOI, [
      ...new Set(rows.map((r) => r.productionInvoice.id)),
    ]);
    const ofMachine = rows.filter(
      (r) => piWorkshopOf.get(r.productionInvoice.id.toString()) === machineWorkshopOf,
    );
    return ofMachine.map((r) => ({
      steelIssueId: r.id.toString(),
      productionInvoiceId: r.productionInvoice.id.toString(),
      piCode: r.productionInvoice.code,
      materialCode: r.material.code,
      materialName: r.material.name,
      barCount: r.barCount,
      barLengthMm: Number(r.barLengthMm),
      issuedAt: r.issuedAt,
      issuedByName: fullName(r.issuedBy),
    }));
  }

  private toWorkstation(ws: Workstation & { workshop?: { name: string } | null }) {
    return {
      id: ws.id.toString(),
      code: ws.code,
      name: ws.name,
      stage: ws.stage,
      kind: ws.kind,
      processStep: ws.processStep,
      // 13/11/2026: FE ghi đúng "Máy cắt laser" / "Máy cắt tự động" + xưởng ở tiêu đề màn quét
      cutMachineType: ws.cutMachineType ?? null,
      workshopName: ws.workshop?.name ?? null,
    };
  }
}
