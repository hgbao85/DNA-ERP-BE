import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
  CutBundleStatus,
  MfgStage,
  ProcessStep,
  ProductionBatchStatus,
  StepBundleStatus,
} from '../../generated/prisma/client';
import {
  bucketKey,
  enumerateBuckets,
  MAX_SPAN_DAYS,
  spanDays,
  StatsGroupBy,
  vnDayKey,
  vnDayStart,
} from '../../common/utils/floor-stats.util';
import { processStepLabel } from '../../common/constants/process-steps.constant';
import { WorkshopScopeService } from '../../common/workshop-scope/workshop-scope.service';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { FloorStatsQueryDto } from './dto/floor-stats.dto';
import { filterByQueueWorkshop } from './floor-queue-workshop.util';

/**
 * Loại việc trong báo cáo. Đoạn sắt đi qua nhiều công đoạn (Cắt -> Uốn -> ...) nên MỖI công đoạn là một dòng riêng -
 * KHÔNG cộng chung (cùng 1 đoạn sẽ bị đếm đôi) và không trộn đoạn với mảnh: CAT..XE đếm ĐOẠN (theo cỡ), PHOI/HAN/SON đếm
 * MẢNH (PHOI = mảnh vật tư thành phẩm Phôi báo qua lô báo sản lượng).
 */
export const STAT_OPS = [
  'CAT',
  'UON',
  'DAP',
  'DUC_LO',
  'TAN',
  'TOP_DAU',
  'XE',
  'NHAN',
  'PHOI',
  'HAN',
  'SON',
] as const;
export type StatOp = (typeof STAT_OPS)[number];
const opRank = (op: StatOp) => STAT_OPS.indexOf(op);

export interface FloorStatRow {
  /** Khoá kỳ theo giờ VN: 'YYYY-MM-DD' | 'YYYY-MM' | 'YYYY'. */
  bucket: string;
  op: StatOp;
  /** NULL = đợt cũ chưa ghi người làm (trước QR) hoặc đợt công đoạn phụ gom nhiều người. */
  workerId: string | null;
  workerName: string | null;
  /** Gói 2: đợt cả tổ (thống kê nhập thay) - xếp dưới dòng "Cả tổ" (workerId null), KHÔNG dưới tên tài khoản nhập. Chỉ có khi true. */
  isTeam?: true;
  /** Cỡ đoạn + loại sắt ("185mm · Sắt phi 4") hoặc tên mảnh ("Mê ngồi"). */
  label: string;
  passed: number;
  failed: number;
}

/** "Đã làm" của 1 người theo loại việc (Gói 2) - không cộng lẫn đơn vị. */
export interface DoneByKind {
  /** PIECE_STEP / MATERIAL_YIELD: lần NHẬP TAY mảnh theo công đoạn / vật tư ra (chân nhôm, pat, chốt) - không có phiếu báo sàn. */
  kind: 'CUT' | 'STEP' | 'PIECE' | 'PIECE_STEP' | 'MATERIAL_YIELD';
  step: ProcessStep | null;
  stage: MfgStage | null;
  label: string;
  /** 'đoạn' | 'mảnh' hoặc đơn vị hiển thị của vật tư ra ('cái', 'kg'...). */
  unit: string;
  qty: number;
}

export interface FloorStatPending {
  op: StatOp;
  /** Người làm (cùng quy ước FloorStatRow) - để màn hình lọc "đang chờ" theo công nhân cùng với số đã duyệt. */
  workerId: string | null;
  workerName: string | null;
  /** Gói 2: nhóm cả tổ - xem FloorStatRow.isTeam. */
  isTeam?: true;
  /** Đã báo, QLSX chưa gửi KCS. */
  notSent: number;
  /** Đã gửi, chờ KCS duyệt. */
  awaitingQc: number;
}

/** Quá nhiều dòng thì bắt chọn khoảng hẹp hơn (đủ rộng cho cả xưởng nhiều tháng - xem MAX_SPAN_DAYS). */
const MAX_ROWS = 50_000;

const USER_NAME = { select: { firstName: true, lastName: true, username: true } } as const;
type NamedUser = { firstName: string; lastName: string; username: string } | null;
const fullName = (u: NamedUser) => (u ? `${u.lastName} ${u.firstName}`.trim() || u.username : null);

/** Gói 2: tên dòng của đợt cả tổ trong báo cáo. */
const TEAM_NAME = 'Cả tổ';
type Owner = { id: string | null; user: NamedUser; isTeam?: boolean };
/** Người làm của 1 đợt: đợt cả tổ -> "Cả tổ" (không dưới tên người nhập, Q9); còn lại là chủ đợt như cũ. */
const ownerOf = (isTeam: boolean | undefined, id: string | null, user: NamedUser): Owner =>
  isTeam ? { id: null, user: null, isTeam: true } : { id, user };

/** PI của lô mảnh - để lọc theo xưởng hàng đợi (X4 16/11). */
const BATCH_PI = {
  select: { productionInvoiceItem: { select: { productionInvoiceId: true } } },
} as const;

const SEG_SPEC = { select: { cutLengthMm: true, material: { select: { name: true } } } } as const;
type SegSpec = { cutLengthMm: { toString(): string }; material: { name: string } };
const specLabel = (s: SegSpec) => `${s.cutLengthMm.toString()}mm · ${s.material.name}`;

/**
 * "Báo cáo sản lượng đạt KCS" (2026-10-15, mục 36): số ĐẠT / LỖI mà KCS đã chốt, theo ngày KCS duyệt (`qc_reviews.reviewedAt`,
 * giờ VN). Sau KCS không đảo được nữa (floor-review.service) nên số ổn định, hợp làm số chính thức cho tính công sau này.
 *
 * Nguồn theo từng nhánh (đúng cách KCS ghi, xem qc-reviews.service):
 *  - Cắt:        đã cắt theo cỡ = Σ cut_pattern_segments của đợt; lỗi / thiếu theo cỡ = qc_review_segments; đạt = đã cắt − lỗi − thiếu (P1: thiếu không tính lỗi).
 *  - Công đoạn phụ (Uốn/Dập/...): đã làm theo cỡ = Σ step_batch_segments của các đợt trong bundle; lỗi / thiếu / đạt như trên.
 *  - Hàn/Sơn (và mảnh Phôi): `production_batches.reportedQty` ĐÃ bị ghi đè = phần ĐẠT (đã trừ lỗi + thiếu) khi KCS duyệt; lỗi = qc_reviews.failedQty.
 * Người làm: chủ đợt (cut_bundles.openedById / step_bundles.reportedById / production_batches.reportedById).
 *
 * Trả các dòng chi tiết (kỳ × loại việc × công nhân × cỡ/mảnh); màn hình tự cộng + lọc nên đổi bộ lọc không gọi lại máy chủ.
 * `pending` là số ĐANG chờ (đã báo mà KCS chưa duyệt) tính đến bây giờ - không theo kỳ - để đối chiếu với số công nhân báo.
 */
@Injectable()
export class FloorStatsService {
  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly workshopScope: WorkshopScopeService,
  ) {}

  /**
   * `userId` (QLSX/BOSS/ADMIN xem toàn xưởng): X4 16/11 - người gắn xưởng chỉ thấy số của PI thuộc xưởng
   * mình ở tổ đó (cùng quy tắc hàng đợi: Sơn theo xưởng sơn); không gắn xưởng thấy tất cả như cũ.
   */
  async getStats(q: FloorStatsQueryDto, userId?: string) {
    const workshopId = (await this.workshopScope.getScope(userId)).workshopId;
    const groupBy: StatsGroupBy = q.groupBy ?? 'day';
    const to = q.to ?? vnDayKey(new Date());
    const from = q.from ?? `${to.slice(0, 8)}01`;
    const start = vnDayStart(from);
    const endDay = vnDayStart(to);
    if (!start || !endDay)
      throw new BadRequestException('Ngày không hợp lệ - dùng dạng YYYY-MM-DD');
    if (start.getTime() > endDay.getTime()) {
      throw new BadRequestException('Ngày bắt đầu phải trước hoặc bằng ngày kết thúc');
    }
    const span = spanDays(from, to);
    if (span > MAX_SPAN_DAYS[groupBy]) {
      throw new BadRequestException(
        groupBy === 'day'
          ? `Xem theo ngày tối đa ${MAX_SPAN_DAYS.day} ngày - chọn khoảng ngắn hơn hoặc xem theo tháng/năm`
          : `Khoảng ngày quá dài cho cách xem theo ${groupBy === 'month' ? 'tháng' : 'năm'}`,
      );
    }
    const reviewedAt = { gte: start, lt: new Date(endDay.getTime() + 24 * 3600 * 1000) };
    const workerId = q.workerId || undefined;
    const wantSteel = !q.stage || q.stage === 'PHOI'; // cắt + công đoạn phụ chỉ của tổ Phôi
    const stages: MfgStage[] = q.stage ? [q.stage] : [MfgStage.PHOI, MfgStage.HAN, MfgStage.SON];

    const [allCutReviews, allStepReviews, allBatchReviews, pendingRows] = await Promise.all([
      wantSteel
        ? this.prisma.qcReview.findMany({
            where: {
              cutBundleId: { not: null },
              reviewedAt,
              ...(workerId ? { cutBundle: { openedById: workerId, isTeam: false } } : {}),
            },
            select: {
              reviewedAt: true,
              segments: { select: { segmentSpecId: true, failedQty: true, shortQty: true } },
              cutBundle: {
                select: {
                  openedById: true,
                  openedBy: USER_NAME,
                  isTeam: true,
                  steelIssue: { select: { productionInvoiceId: true } },
                  segments: { select: { segmentSpecId: true, qty: true, segmentSpec: SEG_SPEC } },
                },
              },
            },
          })
        : [],
      wantSteel
        ? this.prisma.qcReview.findMany({
            where: {
              stepBundleId: { not: null },
              reviewedAt,
              ...(workerId ? { stepBundle: { reportedById: workerId, isTeam: false } } : {}),
            },
            select: {
              reviewedAt: true,
              segments: { select: { segmentSpecId: true, failedQty: true, shortQty: true } },
              stepBundle: {
                select: {
                  step: true,
                  productionInvoiceId: true,
                  reportedById: true,
                  reportedBy: USER_NAME,
                  isTeam: true,
                  batches: {
                    select: {
                      segments: {
                        select: { segmentSpecId: true, qty: true, segmentSpec: SEG_SPEC },
                      },
                    },
                  },
                },
              },
            },
          })
        : [],
      this.prisma.qcReview.findMany({
        where: {
          productionBatchId: { not: null },
          reviewedAt,
          productionBatch: {
            stage: { in: stages },
            ...(workerId ? { reportedById: workerId, isTeam: false } : {}),
          },
        },
        select: {
          reviewedAt: true,
          failedQty: true,
          productionBatch: {
            select: {
              stage: true,
              reportedQty: true,
              reportedById: true,
              reportedBy: USER_NAME,
              isTeam: true,
              piece: { select: { name: true } },
              productionOrder: BATCH_PI,
            },
          },
        },
      }),
      this.loadPending(stages, wantSteel, workerId, workshopId),
    ]);
    const [cutReviews, stepReviews, batchReviews] = await Promise.all([
      filterByQueueWorkshop(
        this.prisma,
        workshopId,
        MfgStage.PHOI,
        allCutReviews,
        (r) => r.cutBundle?.steelIssue.productionInvoiceId,
      ),
      filterByQueueWorkshop(
        this.prisma,
        workshopId,
        MfgStage.PHOI,
        allStepReviews,
        (r) => r.stepBundle?.productionInvoiceId,
      ),
      this.filterBatchesByWorkshop(
        workshopId,
        allBatchReviews,
        (r) => r.productionBatch?.stage,
        (r) => r.productionBatch?.productionOrder.productionInvoiceItem.productionInvoiceId,
      ),
    ]);

    const rows = new Map<string, FloorStatRow>();
    const add = (
      reviewDate: Date,
      op: StatOp,
      worker: Owner,
      label: string,
      passed: number,
      failed: number,
    ) => {
      const bucket = bucketKey(reviewDate, groupBy);
      const key = `${bucket}|${op}|${worker.isTeam ? 'team' : (worker.id ?? '')}|${label}`;
      const cur = rows.get(key);
      if (cur) {
        cur.passed += passed;
        cur.failed += failed;
      } else {
        rows.set(key, {
          bucket,
          op,
          workerId: worker.id,
          workerName: worker.isTeam ? TEAM_NAME : fullName(worker.user),
          ...(worker.isTeam ? { isTeam: true as const } : {}),
          label,
          passed,
          failed,
        });
      }
    };

    for (const r of cutReviews) {
      const b = r.cutBundle;
      if (!b) continue;
      const failedBySpec = new Map(
        r.segments.map((s) => [s.segmentSpecId.toString(), s.failedQty]),
      );
      const shortBySpec = new Map(r.segments.map((s) => [s.segmentSpecId.toString(), s.shortQty]));
      for (const seg of b.segments) {
        const failed = failedBySpec.get(seg.segmentSpecId.toString()) ?? 0;
        const short = shortBySpec.get(seg.segmentSpecId.toString()) ?? 0;
        add(
          r.reviewedAt,
          'CAT',
          ownerOf(b.isTeam, b.openedById, b.openedBy),
          specLabel(seg.segmentSpec),
          Math.max(0, seg.qty - failed - short),
          failed,
        );
      }
    }

    for (const r of stepReviews) {
      const b = r.stepBundle;
      if (!b) continue;
      const failedBySpec = new Map(
        r.segments.map((s) => [s.segmentSpecId.toString(), s.failedQty]),
      );
      const shortBySpec = new Map(r.segments.map((s) => [s.segmentSpecId.toString(), s.shortQty]));
      // Đã làm theo cỡ = cộng mọi đợt báo trong bundle.
      const doneBySpec = new Map<string, { qty: number; spec: SegSpec }>();
      for (const batch of b.batches) {
        for (const s of batch.segments) {
          const k = s.segmentSpecId.toString();
          const cur = doneBySpec.get(k);
          if (cur) cur.qty += s.qty;
          else doneBySpec.set(k, { qty: s.qty, spec: s.segmentSpec });
        }
      }
      for (const [k, d] of doneBySpec) {
        const failed = failedBySpec.get(k) ?? 0;
        const short = shortBySpec.get(k) ?? 0;
        add(
          r.reviewedAt,
          b.step,
          ownerOf(b.isTeam, b.reportedById, b.reportedBy),
          specLabel(d.spec),
          Math.max(0, d.qty - failed - short),
          failed,
        );
      }
    }

    for (const r of batchReviews) {
      const pb = r.productionBatch;
      if (!pb || !(STAT_OPS as readonly string[]).includes(pb.stage)) continue;
      // reportedQty đã bị KCS ghi đè thành phần ĐẠT (reviewProductionBatch).
      add(
        r.reviewedAt,
        pb.stage as StatOp,
        ownerOf(pb.isTeam, pb.reportedById, pb.reportedBy),
        pb.piece.name,
        pb.reportedQty,
        r.failedQty,
      );
    }

    if (rows.size > MAX_ROWS) {
      throw new BadRequestException(
        'Khoảng chọn có quá nhiều dữ liệu - chọn khoảng ngắn hơn hoặc xem theo tháng/năm',
      );
    }

    return {
      range: { from, to, groupBy, timezone: 'Asia/Ho_Chi_Minh' },
      buckets: enumerateBuckets(from, to, groupBy),
      rows: [...rows.values()].sort(
        (a, b) =>
          a.bucket.localeCompare(b.bucket) ||
          opRank(a.op) - opRank(b.op) ||
          (a.workerName ?? '').localeCompare(b.workerName ?? '', 'vi') ||
          a.label.localeCompare(b.label, 'vi', { numeric: true }),
      ),
      pending: pendingRows,
      generatedAt: new Date().toISOString(),
    };
  }

  /** Lô mảnh lọc theo xưởng hàng đợi của TỪNG tổ (Hàn/Sơn có thể khác xưởng - Sơn theo xưởng sơn). */
  private async filterBatchesByWorkshop<T>(
    workshopId: bigint | null,
    rows: T[],
    stageOf: (row: T) => MfgStage | undefined,
    piIdOf: (row: T) => bigint | null | undefined,
  ): Promise<T[]> {
    if (workshopId == null) return rows;
    const byStage = new Map<MfgStage, T[]>();
    for (const r of rows) {
      const st = stageOf(r);
      if (!st) continue;
      byStage.set(st, [...(byStage.get(st) ?? []), r]);
    }
    const kept = new Set<T>();
    for (const [st, list] of byStage) {
      for (const r of await filterByQueueWorkshop(this.prisma, workshopId, st, list, piIdOf)) {
        kept.add(r);
      }
    }
    return rows.filter((r) => kept.has(r));
  }

  /** Số đã báo mà KCS CHƯA duyệt, theo loại việc (tính đến bây giờ, không theo kỳ). */
  private async loadPending(
    stages: MfgStage[],
    wantSteel: boolean,
    workerId: string | undefined,
    workshopId: bigint | null = null,
  ): Promise<FloorStatPending[]> {
    const [allCut, allStep, allBatches] = await Promise.all([
      wantSteel
        ? this.prisma.cutPatternSegment.findMany({
            where: {
              cutBundle: {
                status: { in: [CutBundleStatus.CUTTING, CutBundleStatus.AWAITING_QC] },
                ...(workerId ? { openedById: workerId, isTeam: false } : {}),
              },
            },
            select: {
              qty: true,
              cutBundle: {
                select: {
                  status: true,
                  openedById: true,
                  openedBy: USER_NAME,
                  isTeam: true,
                  steelIssue: { select: { productionInvoiceId: true } },
                },
              },
            },
          })
        : [],
      wantSteel
        ? this.prisma.stepBatchSegment.findMany({
            where: {
              stepBatch: {
                OR: [
                  { stepBundleId: null },
                  { stepBundle: { status: StepBundleStatus.AWAITING_QC } },
                ],
                ...(workerId ? { reportedById: workerId, isTeam: false } : {}),
              },
            },
            select: {
              qty: true,
              stepBatch: {
                select: {
                  step: true,
                  productionInvoiceId: true,
                  stepBundleId: true,
                  reportedById: true,
                  reportedBy: USER_NAME,
                  isTeam: true,
                },
              },
            },
          })
        : [],
      this.prisma.productionBatch.findMany({
        where: {
          status: { in: [ProductionBatchStatus.OPEN, ProductionBatchStatus.AWAITING_QC] },
          stage: { in: stages },
          ...(workerId ? { reportedById: workerId, isTeam: false } : {}),
        },
        select: {
          stage: true,
          status: true,
          reportedQty: true,
          reportedById: true,
          reportedBy: USER_NAME,
          isTeam: true,
          productionOrder: BATCH_PI,
        },
      }),
    ]);
    const [cut, step, batches] = await Promise.all([
      filterByQueueWorkshop(
        this.prisma,
        workshopId,
        MfgStage.PHOI,
        allCut,
        (s) => s.cutBundle.steelIssue.productionInvoiceId,
      ),
      filterByQueueWorkshop(
        this.prisma,
        workshopId,
        MfgStage.PHOI,
        allStep,
        (s) => s.stepBatch.productionInvoiceId,
      ),
      this.filterBatchesByWorkshop(
        workshopId,
        allBatches,
        (b) => b.stage,
        (b) => b.productionOrder.productionInvoiceItem.productionInvoiceId,
      ),
    ]);

    const acc = new Map<string, FloorStatPending>();
    const bump = (op: StatOp, worker: Owner, kind: 'notSent' | 'awaitingQc', qty: number) => {
      const key = `${op}|${worker.isTeam ? 'team' : (worker.id ?? '')}`;
      const cur: FloorStatPending = acc.get(key) ?? {
        op,
        workerId: worker.id,
        workerName: worker.isTeam ? TEAM_NAME : fullName(worker.user),
        ...(worker.isTeam ? { isTeam: true as const } : {}),
        notSent: 0,
        awaitingQc: 0,
      };
      cur[kind] += qty;
      acc.set(key, cur);
    };
    for (const s of cut)
      bump(
        'CAT',
        ownerOf(s.cutBundle.isTeam, s.cutBundle.openedById, s.cutBundle.openedBy),
        s.cutBundle.status === CutBundleStatus.AWAITING_QC ? 'awaitingQc' : 'notSent',
        s.qty,
      );
    for (const s of step)
      bump(
        s.stepBatch.step,
        ownerOf(s.stepBatch.isTeam, s.stepBatch.reportedById, s.stepBatch.reportedBy),
        s.stepBatch.stepBundleId ? 'awaitingQc' : 'notSent',
        s.qty,
      );
    for (const b of batches) {
      if ((STAT_OPS as readonly string[]).includes(b.stage)) {
        bump(
          b.stage as StatOp,
          ownerOf(b.isTeam, b.reportedById, b.reportedBy),
          b.status === ProductionBatchStatus.AWAITING_QC ? 'awaitingQc' : 'notSent',
          b.reportedQty,
        );
      }
    }
    return [...acc.values()].sort(
      (a, b) =>
        opRank(a.op) - opRank(b.op) || (a.workerName ?? '').localeCompare(b.workerName ?? '', 'vi'),
    );
  }

  /**
   * "Sản lượng của tôi" phía công nhân: CÙNG số liệu nhưng ép `workerId` = người đang đăng nhập. Mọi `workerId`/`stage` client
   * gửi lên đều bị bỏ - công nhân A không bao giờ xem được số của công nhân B (người xem toàn xưởng là QLSX/BOSS/ADMIN
   * qua `getStats`).
   */
  async getMyStats(userId: string, q: Pick<FloorStatsQueryDto, 'from' | 'to' | 'groupBy'>) {
    const stats = await this.getStats({
      from: q.from,
      to: q.to,
      groupBy: q.groupBy,
      workerId: userId,
    });
    // Gói 2 (K8 / Q9): `doneByKind` = số ĐÃ LÀM theo NGƯỜI LÀM (FloorReport.workerId, mọi xưởng), tách theo loại việc để không cộng lẫn
    // đơn vị (đoạn cắt / đoạn từng công đoạn phụ / mảnh từng tổ). Lần báo tính vào ngày của chính nó; dòng huỷ (qty âm) tính về
    // NGÀY CỦA LẦN GỐC (reversalOf.createdAt) nên kỳ đã qua không bị trừ / âm vì huỷ muộn. Nhóm có số 0 thì bỏ.
    const start = vnDayStart(stats.range.from);
    const endDay = vnDayStart(stats.range.to);
    const doneByKind: DoneByKind[] = [];
    if (start && endDay) {
      const inRange = { gte: start, lt: new Date(endDay.getTime() + 24 * 3600 * 1000) };
      const kindSelect = {
        stepBatch: { select: { step: true } },
        productionBatch: { select: { stage: true } },
      } as const;
      const rows = await this.prisma.floorReport.findMany({
        where: {
          workerId: userId,
          OR: [
            { reversalOfId: null, createdAt: inRange },
            { reversalOfId: { not: null }, reversalOf: { is: { createdAt: inRange } } },
          ],
        },
        select: {
          kind: true,
          lines: { select: { qty: true } },
          ...kindSelect,
          reversalOf: { select: kindSelect },
        },
      });
      // V2 (sửa Gói 2): lần nhập tay mảnh theo công đoạn / vật tư ra có workerId = mình (không có FloorReport, không có lần huỷ).
      const manualWhere = { workerId: userId, reportedAt: inRange };
      const [pieceBatches, yieldBatches] = await Promise.all([
        this.prisma.pieceStepBatch.findMany({
          where: manualWhere,
          select: {
            pieceId: true,
            step: true,
            qty: true,
            piece: { select: { name: true } },
          },
        }),
        this.prisma.materialYieldStepBatch.findMany({
          where: manualWhere,
          select: {
            recipeId: true,
            step: true,
            qty: true,
            warehouseId: true,
            recipe: { select: { outputMaterial: { select: { name: true, unit: true } } } },
          },
        }),
      ]);
      const acc = new Map<string, DoneByKind>();
      for (const b of pieceBatches) {
        const key = `PIECE_STEP|${b.pieceId}|${b.step}`;
        const cur = acc.get(key);
        if (cur) cur.qty += b.qty;
        else {
          acc.set(key, {
            kind: 'PIECE_STEP',
            step: b.step,
            stage: MfgStage.PHOI,
            label: `${b.piece.name} · ${processStepLabel(b.step)}`,
            unit: 'mảnh',
            qty: b.qty,
          });
        }
      }
      for (const b of yieldBatches) {
        const m = b.recipe.outputMaterial;
        const pool = b.warehouseId != null;
        const key = `MATERIAL_YIELD|${b.recipeId}|${pool ? 'pool' : 'pi'}|${b.step}`;
        const cur = acc.get(key);
        if (cur) cur.qty += b.qty;
        else {
          acc.set(key, {
            kind: 'MATERIAL_YIELD',
            step: b.step,
            stage: MfgStage.PHOI,
            label: `${m.name}${pool ? ' (tồn chung)' : ''} · ${processStepLabel(b.step)}`,
            unit: m.unit,
            qty: b.qty,
          });
        }
      }
      for (const r of rows) {
        const step = r.stepBatch?.step ?? r.reversalOf?.stepBatch?.step ?? null;
        const stage = r.productionBatch?.stage ?? r.reversalOf?.productionBatch?.stage ?? null;
        let item: Omit<DoneByKind, 'qty'> | null = null;
        if (r.kind === 'CUT') {
          item = { kind: 'CUT', step: null, stage: null, label: 'Cắt', unit: 'đoạn' };
        } else if (r.kind === 'STEP' && step) {
          item = { kind: 'STEP', step, stage: null, label: processStepLabel(step), unit: 'đoạn' };
        } else if (r.kind === 'PIECE' && stage) {
          item = {
            kind: 'PIECE',
            step: null,
            stage,
            label: `Mảnh ${stage === MfgStage.HAN ? 'Hàn' : stage === MfgStage.SON ? 'Sơn' : 'Phôi'}`,
            unit: 'mảnh',
          };
        }
        // Đợt đã bị xoá hẳn (cả lần gốc lẫn dòng huỷ mất FK) thì không biết loại việc: bỏ, 2 phía triệt tiêu nhau.
        if (!item) continue;
        const key = `${item.kind}|${item.step ?? ''}|${item.stage ?? ''}`;
        const qty = r.lines.reduce((n, l) => n + l.qty, 0);
        const cur = acc.get(key);
        if (cur) cur.qty += qty;
        else acc.set(key, { ...item, qty });
      }
      const rank = (d: DoneByKind) =>
        opRank((d.kind === 'CUT' ? 'CAT' : (d.step ?? d.stage)) as StatOp);
      doneByKind.push(
        ...[...acc.values()].filter((d) => d.qty !== 0).sort((a, b) => rank(a) - rank(b)),
      );
    }
    return { ...stats, doneByKind };
  }
}
