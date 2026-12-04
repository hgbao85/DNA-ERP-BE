import { BadRequestException, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { FloorReportKind, MfgStage } from '../../generated/prisma/client';
import {
  enumerateBuckets,
  spanDays,
  vnDayKey,
  vnDayStart,
} from '../../common/utils/floor-stats.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import {
  WorkshopScope,
  WorkshopScopeService,
} from '../../common/workshop-scope/workshop-scope.service';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { MAX_SPAN_DAYS } from './cut-machine-stats.util';
import { CutMachineStatsQueryDto } from './dto/cut-machine-stats.dto';
import { filterByQueueWorkshop } from './floor-queue-workshop.util';
import { computeKcsPhoiStats } from './kcs-phoi-stats.util';
import type { KcsPhoiReviewInput } from './kcs-phoi-stats.types';

const DAY_MS = 24 * 3600 * 1000;
const DEFAULT_RANGE_DAYS = 14;

/** Tên xưởng đã có chữ "Xưởng" thì không thêm lần nữa. */
function workshopLabel(name: string): string {
  const n = name.trim();
  return /^xưởng\s/i.test(n) ? n : `Xưởng ${n}`;
}

/**
 * Báo cáo lỗi KCS Phôi của cả xưởng theo từng ngày + lý do hay gặp. CHỈ ĐỌC. Nguồn số: mọi lần KCS chấm của Phôi -
 * đợt cắt VÀ đợt công đoạn phụ (uốn, dập, khoan...), cùng bảng qc_reviews / qc_review_segments. Cách tính: kcs-phoi-stats.util.
 * Cùng quyền / cách chọn xưởng / cách đọc khoảng ngày với CutMachineStatsService.
 */
@Injectable()
export class KcsPhoiStatsService {
  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly workshopScope: WorkshopScopeService,
  ) {}

  private scopeError(scope: WorkshopScope): ForbiddenException {
    return new ForbiddenException(
      scope.workshopName
        ? `Bạn chỉ xem báo cáo lỗi KCS Phôi của ${workshopLabel(scope.workshopName)}`
        : 'Bạn chỉ xem báo cáo lỗi KCS Phôi của xưởng mình phụ trách',
    );
  }

  private async loadWorkshop(id: bigint) {
    const ws = await this.prisma.workshop.findUnique({
      where: { id },
      select: { id: true, name: true, isActive: true },
    });
    if (!ws || !ws.isActive) {
      throw new BadRequestException('Xưởng không tồn tại hoặc đã ngừng hoạt động');
    }
    return { id: ws.id, name: ws.name };
  }

  private async resolveWorkshop(userId: string, requested?: string) {
    const scope = await this.workshopScope.getScope(userId);
    const asked = requested ? parseBigIntId(requested) : null;
    if (scope.workshopId != null) {
      if (asked != null && asked !== scope.workshopId) throw this.scopeError(scope);
      return this.loadWorkshop(scope.workshopId);
    }
    if (asked == null) {
      throw new BadRequestException('Chọn xưởng để xem báo cáo lỗi KCS Phôi');
    }
    return this.loadWorkshop(asked);
  }

  private resolveRange(q: CutMachineStatsQueryDto) {
    const to = q.to ?? vnDayKey(new Date());
    const endDay = vnDayStart(to);
    if (!endDay) throw new BadRequestException('Ngày không hợp lệ - dùng dạng YYYY-MM-DD');
    const from = q.from ?? vnDayKey(new Date(endDay.getTime() - (DEFAULT_RANGE_DAYS - 1) * DAY_MS));
    const start = vnDayStart(from);
    if (!start) throw new BadRequestException('Ngày không hợp lệ - dùng dạng YYYY-MM-DD');
    if (start.getTime() > endDay.getTime()) {
      throw new BadRequestException('Ngày bắt đầu phải trước hoặc bằng ngày kết thúc');
    }
    if (spanDays(from, to) > MAX_SPAN_DAYS) {
      throw new BadRequestException(`Xem tối đa ${MAX_SPAN_DAYS} ngày - chọn khoảng ngắn hơn`);
    }
    return { from, to, gte: start, lt: new Date(endDay.getTime() + DAY_MS) };
  }

  async getStats(userId: string, q: CutMachineStatsQueryDto) {
    const workshop = await this.resolveWorkshop(userId, q.workshopId);
    const range = this.resolveRange(q);
    const reviewedAt = { gte: range.gte, lt: range.lt };
    const segmentsSelect = { select: { segmentSpecId: true, failedQty: true, shortQty: true } };

    const [cutRows, stepRows] = await Promise.all([
      this.prisma.qcReview.findMany({
        where: { cutBundleId: { not: null }, reviewedAt },
        orderBy: { reviewedAt: 'asc' },
        select: {
          reviewedAt: true,
          defectReasonId: true,
          defectReason: { select: { label: true } },
          segments: segmentsSelect,
          cutBundle: {
            select: {
              steelIssue: { select: { productionInvoiceId: true } },
              floorReports: {
                where: { kind: FloorReportKind.CUT, reversalOfId: null, reversedBy: null },
                select: { lines: { select: { segmentSpecId: true, qty: true } } },
              },
            },
          },
        },
      }),
      this.prisma.qcReview.findMany({
        where: { stepBundleId: { not: null }, reviewedAt },
        orderBy: { reviewedAt: 'asc' },
        select: {
          reviewedAt: true,
          defectReasonId: true,
          defectReason: { select: { label: true } },
          segments: segmentsSelect,
          stepBundle: {
            select: {
              productionInvoiceId: true,
              batches: { select: { segments: { select: { segmentSpecId: true, qty: true } } } },
            },
          },
        },
      }),
    ]);

    const [cutInWorkshop, stepInWorkshop] = await Promise.all([
      filterByQueueWorkshop(
        this.prisma,
        workshop.id,
        MfgStage.PHOI,
        cutRows,
        (r) => r.cutBundle?.steelIssue.productionInvoiceId,
      ),
      filterByQueueWorkshop(
        this.prisma,
        workshop.id,
        MfgStage.PHOI,
        stepRows,
        (r) => r.stepBundle?.productionInvoiceId,
      ),
    ]);

    const base = (r: (typeof cutRows)[number] | (typeof stepRows)[number]) => ({
      day: vnDayKey(r.reviewedAt),
      reasonId: r.defectReasonId?.toString() ?? null,
      reasonLabel: r.defectReason?.label ?? null,
      segments: r.segments.map((s) => ({
        segmentSpecId: s.segmentSpecId.toString(),
        failedQty: s.failedQty,
        shortQty: s.shortQty,
      })),
    });
    const reviews: KcsPhoiReviewInput[] = [
      ...cutInWorkshop.map((r) => ({
        ...base(r),
        reported: (r.cutBundle?.floorReports ?? []).flatMap((f) =>
          f.lines.flatMap((l) =>
            l.segmentSpecId != null
              ? [{ segmentSpecId: l.segmentSpecId.toString(), qty: l.qty }]
              : [],
          ),
        ),
      })),
      ...stepInWorkshop.map((r) => ({
        ...base(r),
        reported: (r.stepBundle?.batches ?? []).flatMap((b) =>
          b.segments.map((s) => ({ segmentSpecId: s.segmentSpecId.toString(), qty: s.qty })),
        ),
      })),
    ];

    const dayKeys = enumerateBuckets(range.from, range.to, 'day').reverse();
    const result = computeKcsPhoiStats({ dayKeys, reviews });
    return {
      range: { from: range.from, to: range.to },
      workshop: { id: workshop.id.toString(), name: workshop.name },
      ...result,
      generatedAt: new Date().toISOString(),
    };
  }
}
