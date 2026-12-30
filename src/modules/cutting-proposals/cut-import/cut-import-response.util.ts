/**
 * Đổi kết quả kiểm bảng cắt sang đúng khuôn bộ giải trả về, để phương án nhập đi tiếp y như phương án ERP tự tính (lưu, duyệt, giữ
 * sắt, mua, Phôi cắt).
 */
import { BadRequestException } from '@nestjs/common';
import type { SegmentStockUse, SolverProposeResponse } from '../cutting-proposals.service';
import { emptySolverResponse, withStockOnlyLines } from '../cutting-proposals.service';
import { formatNumber } from './cut-import-format.util';
import type { CutCheckResult, CutImportInfo, CutLine, CutMachine } from './cut-import.types';

type PlanLine = SolverProposeResponse['purchase_plan'][number];

export interface StockCell {
  segmentSpecId: string;
  steps: string;
  need: number;
  have: number;
}

/** Số đoạn dư dùng được của 1 cỡ: mỗi ô (bộ công đoạn) không quá số cần và số có. */
export function stockFreeOfSpec(cells: readonly StockCell[], segmentSpecId: string): number {
  return cells
    .filter((c) => c.segmentSpecId === segmentSpecId)
    .reduce((t, c) => t + Math.max(0, Math.floor(Math.min(c.need, c.have) + 1e-9)), 0);
}

/** Chia số đoạn người nhập khai lấy từ kho vào các ô đoạn dư theo thứ tự ô. */
export function buildStockUse(
  segments: CutCheckResult['segments'],
  cells: readonly StockCell[],
  warehouseId: bigint | null,
): SegmentStockUse[] {
  const use: SegmentStockUse[] = [];
  if (warehouseId == null) return use;
  for (const segment of segments) {
    let left = segment.fromStock;
    for (const cell of cells) {
      if (left <= 0) break;
      if (cell.segmentSpecId !== segment.segmentSpecId) continue;
      const take = Math.min(left, Math.floor(Math.min(cell.need, cell.have) + 1e-9));
      if (take <= 0) continue;
      use.push({
        warehouse_id: warehouseId.toString(),
        segment_spec_id: cell.segmentSpecId,
        segment_steps: cell.steps,
        qty: take,
      });
      left -= take;
    }
  }
  return use;
}

const isAuto = (machine: CutMachine) => machine !== 'LASER';

/** `requestParams.machine`: máy thật của cả bảng. */
export function machineOfTable(lines: readonly CutLine[]): 'laser' | 'tu_dong' | 'laser_tu_dong' {
  const used = lines.flatMap((l) => l.patterns.filter((p) => p.bars > 0).map((p) => p.machine));
  const auto = used.some(isAuto);
  if (auto && used.includes('LASER')) return 'laser_tu_dong';
  return auto ? 'tu_dong' : 'laser';
}

function bundleSummaryOf(line: CutLine): PlanLine['bundle_summary'] {
  const factors = new Set<number>();
  let totalBundles = 0;
  let manualBars = 0;
  let maxSizes = 0;
  let laserBars = 0;
  let laserPatterns = 0;
  for (const row of line.patterns) {
    if (row.bars <= 0) continue;
    maxSizes = Math.max(maxSizes, row.counts.length);
    if (!isAuto(row.machine)) {
      laserBars += row.bars;
      laserPatterns++;
      continue;
    }
    // Gật gù cắt từng cây.
    for (const [factor, count] of Object.entries(row.bundles ?? { '1': row.bars })) {
      if (factor === '1') manualBars += count;
      else {
        factors.add(Number(factor));
        totalBundles += count;
      }
    }
  }
  return {
    factors: [...factors].sort((a, b) => a - b),
    total_bundles: totalBundles,
    manual_bars: manualBars,
    total_cuts: totalBundles + manualBars,
    max_sizes_per_pattern: maxSizes,
    laser_bars: laserBars,
    laser_patterns: laserPatterns,
  };
}

function planLineOf(
  line: CutLine,
  check: CutCheckResult,
  lookup: Map<string, bigint>,
  standardLengths: readonly number[],
): PlanLine {
  const columns = new Map(line.columns.map((c) => [c.key, c]));
  const demanded = check.segments.filter(
    (s) => s.materialId === line.materialId && s.segmentSpecId != null,
  );
  const demandedLengths = new Set(demanded.map((s) => s.cutLengthMm));
  const rows = line.patterns.filter((p) => p.bars > 0);
  const patterns = rows.map((row, index) => {
    const bySize = new Map<number, number>();
    for (const { columnKey, count } of row.counts) {
      const column = columns.get(columnKey);
      // Đoạn chốt định mức không có: ERP không theo dõi (ghi ở importInfo.pins).
      if (column?.pin && !demandedLengths.has(column.cutLengthMm)) continue;
      if (!column || !lookup.has(`${line.materialId}:${column.cutLengthMm}`)) {
        throw new BadRequestException(
          `${line.label}: có đoạn ${column?.cutLengthMm ?? '?'} mm không có trong định mức nên không lưu được - tải lại file`,
        );
      }
      bySize.set(column.cutLengthMm, (bySize.get(column.cutLengthMm) ?? 0) + count);
    }
    return {
      pattern_id: index,
      bars: row.bars,
      stock_length: row.stockLengthMm,
      waste_per_bar: row.offcutMm,
      pieces_breakdown: [...bySize].map(([size, count]) => ({ size, count })),
      bundles: isAuto(row.machine) ? (row.bundles ?? { '1': row.bars }) : undefined,
    };
  });
  const pieces = demanded.map((s) => {
    const demand = s.need - s.fromStock;
    return {
      size: s.cutLengthMm,
      demand,
      produced: s.cut,
      surplus: s.cut + s.manualCut - demand,
      ...(s.manualCut > 0 ? { manual_cut: s.manualCut } : {}),
      ...(s.barMm ? { bar_mm: s.barMm } : {}),
    };
  });
  return {
    material: line.materialId,
    feasible: true,
    best_stock_length: line.purchaseLengthMm,
    length_source: standardLengths.includes(line.purchaseLengthMm) ? 'fixed' : 'scan',
    total_bars: line.bars,
    total_waste_mm: rows.reduce((t, r) => t + r.bars * r.offcutMm, 0),
    waste_percentage: line.wastePct,
    length_comparison: [],
    pieces,
    cutting_patterns: patterns,
    machine: rows.some((r) => isAuto(r.machine)) ? 'tu_dong' : 'laser',
    bundle_summary: bundleSummaryOf(line),
  };
}

export function buildImportResponse(input: {
  check: CutCheckResult;
  segmentSpecLookup: Map<string, bigint>;
  standardLengths: readonly number[];
  stockUse: SegmentStockUse[];
}): SolverProposeResponse {
  const { check, segmentSpecLookup, standardLengths, stockUse } = input;
  const plan = check.lines.map((line) =>
    planLineOf(line, check, segmentSpecLookup, standardLengths),
  );
  const response: SolverProposeResponse = {
    ...emptySolverResponse(),
    summary: {
      total_bars_all: check.summary.bars,
      total_waste_mm: plan.reduce((t, l) => t + (l.total_waste_mm ?? 0), 0),
      waste_percentage: check.summary.wastePct,
      any_over_threshold: false,
    },
    purchase_plan: plan,
  };
  // Loại sắt chỉ lấy từ kho (file không có) vẫn phải có 1 dòng để Phôi thấy "có sẵn".
  return withStockOnlyLines(response, stockUse, segmentSpecLookup, {
    machine: machineOfTable(check.lines) === 'laser' ? 'laser' : 'tu_dong',
  });
}

export function buildImportInfo(
  check: CutCheckResult,
  fileNames: string[],
  editedMaterialBars: Record<string, number> | undefined,
): CutImportInfo {
  const changes: CutImportInfo['changes'] = [];
  const pins: CutImportInfo['pins'] = check.segments
    .filter((s) => s.status === 'PIN')
    .map((s) => ({ materialId: s.materialId, cutLengthMm: s.cutLengthMm, count: s.cut }));
  for (const line of check.lines) {
    if (line.chosen) {
      changes.push({
        kind: 'STEEL',
        where: line.chosen.specText,
        from: line.chosen.specText,
        to: line.label,
      });
    }
    const lengthSeen = new Set<string>();
    for (const row of line.patterns) {
      if (editedMaterialBars?.[row.id] !== undefined && row.bars !== row.barsInFile) {
        changes.push({
          kind: 'BARS',
          where: `${line.label}, ${row.sheetName} kiểu ${row.patternNo}`,
          from: String(row.barsInFile),
          to: String(row.bars),
        });
      }
      const key = `${row.fileLengthMm}>${row.stockLengthMm}`;
      if (row.fileLengthMm !== row.stockLengthMm && !lengthSeen.has(key)) {
        lengthSeen.add(key);
        changes.push({
          kind: 'LENGTH',
          where: line.label,
          from: String(row.fileLengthMm),
          to: String(row.stockLengthMm),
        });
      }
    }
  }
  for (const segment of check.segments) {
    const where = `${segment.label}, đoạn ${formatNumber(segment.cutLengthMm)} mm`;
    if (segment.fromStock > 0) {
      changes.push({ kind: 'STOCK_USE', where, from: null, to: String(segment.fromStock) });
    }
    if (segment.manualCut > 0) {
      changes.push({ kind: 'MANUAL_CUT', where, from: null, to: String(segment.manualCut) });
    }
  }
  return {
    fileNames,
    changes,
    pins,
    extraSegments: check.segments
      .filter((s) => s.status === 'EXTRA')
      .reduce((total, s) => total + s.delta, 0),
  };
}
