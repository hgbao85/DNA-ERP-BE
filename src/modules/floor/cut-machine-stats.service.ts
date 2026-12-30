import { BadRequestException, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import {
  CuttingProposalStatus,
  FloorReportKind,
  Prisma,
  WorkstationKind,
} from '../../generated/prisma/client';
import { spanDays, vnDayKey, vnDayStart } from '../../common/utils/floor-stats.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import {
  WorkshopScope,
  WorkshopScopeService,
} from '../../common/workshop-scope/workshop-scope.service';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import {
  barLengthKey,
  computeCutMachineStats,
  DEFAULT_BAR_LENGTH_MM,
  LUNCH_FROM,
  LUNCH_TO,
  MAX_GAP_MINUTES,
  MAX_SPAN_DAYS,
  MIN_RATE_MINUTES,
  type StatsMachine,
  type StatsReport,
} from './cut-machine-stats.util';
import { ManualCuts, manualKey } from '../steel-issues/steel-usage.util';
import { CutMachineStatsQueryDto } from './dto/cut-machine-stats.dto';
import { barsByStockLength } from '../cutting-proposals/pattern-stock-length.util';

const DAY_MS = 24 * 3600 * 1000;
const DEFAULT_RANGE_DAYS = 14;

/** Tên xưởng đã có chữ "Xưởng" thì không thêm lần nữa. */
function workshopLabel(name: string): string {
  const n = name.trim();
  return /^xưởng\s/i.test(n) ? n : `Xưởng ${n}`;
}

function materialLabel(m: { name: string; spec: string | null }): string {
  const spec = m.spec?.trim();
  return spec ? `${m.name} · ${spec}` : m.name;
}

type MachineRow = {
  id: bigint;
  code: string;
  name: string;
  cutMachineType: string | null;
  isActive: boolean;
};

type ReportRow = {
  workstationId: bigint | null;
  createdAt: Date;
  productionInvoiceId: bigint | null;
  lines: Array<{
    id: bigint;
    qty: number;
    segmentSpec: {
      materialId: bigint;
      cutLengthMm: unknown;
      material: { name: string; spec: string | null };
    } | null;
  }>;
};

function toStatsMachines(rows: MachineRow[]): StatsMachine[] {
  return rows.map((m) => ({
    id: m.id.toString(),
    code: m.code,
    name: m.name,
    machineType: m.cutMachineType === 'tu_dong' ? 'tu_dong' : 'laser',
    isActive: m.isActive,
  }));
}

/**
 * Số đoạn MÁY cắt của từng dòng báo ở lệnh có đoạn khai cắt tay từ phôi dư (29/12/2026), khoá = id dòng. `rows`: mọi lần báo cắt của
 * các lệnh đó, xếp theo giờ - phải cộng dồn từ đầu lệnh và qua mọi máy mới biết đoạn nào đã hết phần lấy từ cây.
 */
function machineQtyByLine(
  rows: ReportRow[],
  manualCuts: Map<string, ManualCuts>,
): Map<bigint, number> {
  const out = new Map<bigint, number>();
  const reported = new Map<string, number>();
  for (const r of rows) {
    const piId = r.productionInvoiceId?.toString() ?? '';
    const manual = manualCuts.get(piId);
    if (!manual) continue;
    for (const l of r.lines) {
      if (!l.segmentSpec) continue;
      const { materialId } = l.segmentSpec;
      const cutLengthMm = Number(l.segmentSpec.cutLengthMm);
      const key = `${piId}|${manualKey(materialId, cutLengthMm)}`;
      const before = reported.get(key) ?? 0;
      reported.set(key, before + l.qty);
      out.set(l.id, manual.barQty(materialId, cutLengthMm, before, l.qty));
    }
  }
  return out;
}

/** Đoạn cắt tay báo qua điểm quét của máy nhưng không phải máy cắt: bỏ ra, chỉ giữ giờ báo. */
function toStatsReports(
  rows: ReportRow[],
  machineQty: Map<bigint, number>,
  manualCuts: Map<string, ManualCuts>,
): StatsReport[] {
  const reports: StatsReport[] = [];
  for (const r of rows) {
    if (r.workstationId == null) continue;
    const plan = manualCuts.get(r.productionInvoiceId?.toString() ?? '');
    const lines = r.lines.flatMap((l) => {
      const qty = machineQty.get(l.id) ?? l.qty;
      if (!l.segmentSpec || qty === 0) return [];
      const cutLengthMm = Number(l.segmentSpec.cutLengthMm);
      return [
        {
          materialId: l.segmentSpec.materialId.toString(),
          label: materialLabel(l.segmentSpec.material),
          cutLengthMm,
          barMm: plan?.barMmOf(l.segmentSpec.materialId, cutLengthMm),
          qty,
        },
      ];
    });
    reports.push({
      machineId: r.workstationId.toString(),
      createdAt: r.createdAt,
      productionInvoiceId: r.productionInvoiceId?.toString() ?? null,
      lines,
      ...(lines.length === 0 && r.lines.length > 0 ? { handOnly: true } : {}),
    });
  }
  return reports;
}

/**
 * Đo năng suất máy cắt từ giờ công nhân báo qua mã QR (floor_reports kind CUT). CHỈ ĐỌC.
 * Cách tính: cut-machine-stats.util. Tối đa 4 truy vấn dữ liệu (system_config, máy,
 * lần báo kèm dòng, phương án) + phạm vi xưởng (user, xưởng); lệnh có đoạn khai cắt tay thì thêm 1 truy vấn lần báo của lệnh.
 */
@Injectable()
export class CutMachineStatsService {
  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly workshopScope: WorkshopScopeService,
  ) {}

  private scopeError(scope: WorkshopScope): ForbiddenException {
    return new ForbiddenException(
      scope.workshopName
        ? `Bạn chỉ xem năng suất máy cắt của ${workshopLabel(scope.workshopName)}`
        : 'Bạn chỉ xem năng suất máy cắt của xưởng mình phụ trách',
    );
  }

  private async loadWorkshop(id: bigint) {
    const ws = await this.prisma.workshop.findUnique({
      where: { id },
      select: { id: true, code: true, name: true, isActive: true },
    });
    if (!ws || !ws.isActive) {
      throw new BadRequestException('Xưởng không tồn tại hoặc đã ngừng hoạt động');
    }
    return { id: ws.id, code: ws.code, name: ws.name };
  }

  /** Như bảng chia máy: người có xưởng chỉ xem xưởng mình; người không gắn xưởng phải chọn. */
  private async resolveWorkshop(userId: string, requested?: string) {
    const scope = await this.workshopScope.getScope(userId);
    const asked = requested ? parseBigIntId(requested) : null;
    if (scope.workshopId != null) {
      if (asked != null && asked !== scope.workshopId) throw this.scopeError(scope);
      return this.loadWorkshop(scope.workshopId);
    }
    if (asked == null) throw new BadRequestException('Chọn xưởng để xem năng suất máy cắt');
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

  private async loadParams() {
    const config = await this.prisma.systemConfig.findUnique({
      where: { id: 1 },
      select: {
        solverStockLengths: true,
        solverBladeWidthMm: true,
        solverTrimStartMm: true,
        solverMctdBladeWidthMm: true,
        solverMctdTrimStartMm: true,
      },
    });
    const firstLen = Array.isArray(config?.solverStockLengths)
      ? Number(config.solverStockLengths[0])
      : NaN;
    return {
      defaultBarLengthMm: firstLen > 0 ? firstLen : DEFAULT_BAR_LENGTH_MM,
      blade: {
        laser: Number(config?.solverBladeWidthMm ?? 1),
        tu_dong: Number(config?.solverMctdBladeWidthMm ?? 2.5),
      },
      trim: {
        laser: Number(config?.solverTrimStartMm ?? 10),
        tu_dong: Number(config?.solverMctdTrimStartMm ?? 10),
      },
    };
  }

  /** Cả máy đã ngừng (có thể còn số cũ); máy chưa gắn xưởng không tính. */
  private loadMachineRows(workshopId: bigint) {
    return this.prisma.workstation.findMany({
      where: { workshopId, kind: WorkstationKind.CUT },
      orderBy: { code: 'asc' },
      select: { id: true, code: true, name: true, cutMachineType: true, isActive: true },
    });
  }

  private loadReportRows(where: Prisma.FloorReportWhereInput) {
    return this.prisma.floorReport.findMany({
      where: {
        ...where,
        kind: FloorReportKind.CUT,
        // Bỏ dòng Hoàn tác và cả lần báo đã bị Hoàn tác.
        reversalOfId: null,
        reversedBy: null,
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        workstationId: true,
        createdAt: true,
        productionInvoiceId: true,
        lines: {
          orderBy: { id: 'asc' },
          select: {
            id: true,
            qty: true,
            segmentSpec: {
              select: {
                materialId: true,
                cutLengthMm: true,
                material: { select: { name: true, spec: true } },
              },
            },
          },
        },
      },
    });
  }

  async getStats(userId: string, q: CutMachineStatsQueryDto) {
    const workshop = await this.resolveWorkshop(userId, q.workshopId);
    const range = this.resolveRange(q);
    const [params, machineRows] = await Promise.all([
      this.loadParams(),
      this.loadMachineRows(workshop.id),
    ]);
    const machines = toStatsMachines(machineRows);
    const reportRows =
      machineRows.length === 0
        ? []
        : await this.loadReportRows({
            workstationId: { in: machineRows.map((m) => m.id) },
            createdAt: { gte: range.gte, lt: range.lt },
          });
    const { barLengths, manualCuts } = await this.loadPlans(
      reportRows.map((r) => r.productionInvoiceId),
    );
    const handPiIds = [...manualCuts].filter(([, m]) => m.hasAny()).map(([piId]) => BigInt(piId));
    const handRows =
      handPiIds.length === 0
        ? []
        : await this.loadReportRows({
            productionInvoiceId: { in: handPiIds },
            createdAt: { lt: range.lt },
          });
    const result = computeCutMachineStats({
      machines,
      reports: toStatsReports(reportRows, machineQtyByLine(handRows, manualCuts), manualCuts),
      blade: params.blade,
      trim: params.trim,
      defaultBarLengthMm: params.defaultBarLengthMm,
      barLengths,
    });
    return {
      workshop: { id: workshop.id.toString(), code: workshop.code, name: workshop.name },
      range: { from: range.from, to: range.to, timezone: 'Asia/Ho_Chi_Minh' as const },
      method: {
        lunchBreak: { from: LUNCH_FROM, to: LUNCH_TO },
        maxGapMinutes: MAX_GAP_MINUTES,
        minRateMinutes: MIN_RATE_MINUTES,
        defaultBarLengthMm: params.defaultBarLengthMm,
        blade: params.blade,
        trim: params.trim,
      },
      machines: machines.map((m) => ({ ...m })),
      ...result,
      generatedAt: new Date().toISOString(),
    };
  }

  /** Chiều dài cây theo phương án APPROVED đầu tiên của (PI, loại sắt); neo PI hoặc PO. CS2 (review IT 21/11): phương án có cây lẻ
   *  kho Phôi (kiểu cắt khác chiều dài mua) thì lấy chiều dài TRUNG BÌNH theo số cây của các kiểu cắt - con số chỉ để ước số cây. */
  private async loadPlans(
    piIds: Array<bigint | null>,
  ): Promise<{ barLengths: Map<string, number>; manualCuts: Map<string, ManualCuts> }> {
    const ids = [...new Set(piIds.filter((x): x is bigint => x != null))];
    const out = new Map<string, number>();
    const linesByPi = new Map<string, { materialId: bigint; pieceSummary: unknown }[]>();
    if (ids.length === 0) return { barLengths: out, manualCuts: new Map() };
    const proposals = await this.prisma.cuttingProposal.findMany({
      where: {
        status: CuttingProposalStatus.APPROVED,
        OR: [
          { productionInvoiceId: { in: ids } },
          { productionOrder: { productionInvoiceItem: { productionInvoiceId: { in: ids } } } },
        ],
      },
      orderBy: { id: 'asc' },
      select: {
        productionInvoiceId: true,
        productionOrder: {
          select: { productionInvoiceItem: { select: { productionInvoiceId: true } } },
        },
        lines: {
          where: { bestStockLengthMm: { not: null } },
          orderBy: { id: 'asc' },
          select: {
            materialId: true,
            bestStockLengthMm: true,
            totalBars: true,
            pieceSummary: true,
            patterns: { select: { stockLengthMm: true, barCount: true } },
          },
        },
      },
    });
    for (const p of proposals) {
      const piId =
        p.productionInvoiceId ?? p.productionOrder?.productionInvoiceItem.productionInvoiceId;
      if (piId == null) continue;
      const piLines = linesByPi.get(piId.toString()) ?? [];
      linesByPi.set(piId.toString(), [...piLines, ...p.lines]);
      for (const l of p.lines) {
        if (l.bestStockLengthMm == null || !(l.bestStockLengthMm > 0)) continue;
        const key = barLengthKey(piId.toString(), l.materialId.toString());
        if (out.has(key)) continue;
        let bars = 0;
        let mm = 0;
        for (const [len, n] of barsByStockLength(l, l.patterns)) {
          bars += n;
          mm += len * n;
        }
        out.set(key, bars > 0 ? Math.round(mm / bars) : l.bestStockLengthMm);
      }
    }
    const manualCuts = new Map([...linesByPi].map(([k, lines]) => [k, new ManualCuts(lines)]));
    return { barLengths: out, manualCuts };
  }
}
