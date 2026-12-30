import {
  CuttingProposalStatus,
  SolverMachine,
  SteelIssueStatus,
} from '../../generated/prisma/client';
import type { PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';

/**
 * Cân bằng sắt nhận - đoạn đã báo của 1 (lệnh, loại sắt) - CÙNG công thức SteelIssuesService.attachSteelBalance (tách ra 24/11/2026
 * để cổng báo cắt dùng lại trong transaction, giao nhận giữa tổ 3.3b):
 *   dùng được   = Σ đợt ĐÃ NHẬN (số thực nhận, rơi về barCount với đợt nhận trước 2026-10-12) × max(chiều dài cây − tề đầu, 0)
 *   đoạn đã báo = Σ số đoạn (đã báo − KCS ghi thiếu) × (chiều dài đoạn + mạch cắt)
 * Tề đầu / mạch cắt theo máy của phương án cắt (MC Tự động có cặp riêng; không ghi nhận = MC Laser).
 * Đoạn cắt xéo xếp lồng (30/12/2026) chiếm ít hơn chiều dài: dùng số mm ghi trong bảng cắt (`ManualCuts.barMmOf`).
 * Đoạn khai cắt tay từ phôi dư (29/12/2026) không tốn cây đã xuất nên không tính vào "đoạn đã báo".
 */
export interface SteelUsageInput {
  /** Đợt sắt ĐÃ NHẬN (status khác ISSUED) của loại sắt. */
  bars: readonly { barCount: number; receivedBarCount: number | null; barLengthMm: number }[];
  /** Đoạn đã báo theo cỡ: số mm 1 đoạn chiếm trên cây (đoạn thường = chiều dài cắt) + số đoạn (đã trừ KCS ghi thiếu và phần cắt tay từ phôi dư). */
  segments: readonly { barMm: number; doneQty: number }[];
  trimMm: number;
  kerfMm: number;
}

export interface SteelUsage {
  receivedBarCount: number;
  /** Chưa làm tròn. */
  usableMm: number;
  reportedMm: number;
}

export function steelUsage(input: SteelUsageInput): SteelUsage {
  let receivedBarCount = 0;
  let usableMm = 0;
  for (const i of input.bars) {
    const bars = i.receivedBarCount ?? i.barCount;
    receivedBarCount += bars;
    usableMm += bars * Math.max(i.barLengthMm - input.trimMm, 0);
  }
  const reportedMm = input.segments.reduce((t, s) => t + s.doneQty * (s.barMm + input.kerfMm), 0);
  return { receivedBarCount, usableMm, reportedMm };
}

/** Giới hạn mm đoạn được báo: (1 + dung sai) × dùng được + phần QLSX mở chặn (mm). */
export function steelReportLimitMm(
  usableMm: number,
  tolerance: number,
  overrideMm: number,
): number {
  return usableMm * (1 + tolerance) + overrideMm;
}

type Db = PrismaTx | PrismaServiceType;

/** 1 cỡ đoạn trong `CuttingProposalLine.pieceSummary` (phần dùng ở đây). */
interface PlannedPiece {
  size: number;
  produced?: number;
  manualCut?: number;
  barMm?: number;
}

export const manualKey = (materialId: bigint | string, cutLengthMm: number) =>
  `${materialId}|${Math.round(cutLengthMm * 10)}`;

/**
 * Số đoạn khai cắt tay từ phôi dư, theo loại sắt + dài đoạn. Trừ dần theo số đã báo: hết số đoạn bảng cắt lấy từ cây rồi mới tới đoạn
 * cắt tay, vì không biết đoạn nào báo trước là đoạn nào - coi là cắt tay trước thì sắt còn lại bị tính dư.
 */
export class ManualCuts {
  private readonly left = new Map<string, number>();
  /** Số đoạn cắt từ cây và tổng mm các đoạn cắt xéo bớt được trên cây, không trừ dần. */
  private readonly onBars = new Map<string, { qty: number; savedMm: number }>();
  private readonly fromBars = new Map<string, number>();

  /** `lines`: dòng phương án cắt đã duyệt của lệnh. */
  constructor(lines: readonly { materialId: bigint; pieceSummary: unknown }[] = []) {
    for (const { materialId, pieceSummary } of lines) {
      if (!Array.isArray(pieceSummary)) continue;
      for (const p of pieceSummary as PlannedPiece[]) {
        const key = manualKey(materialId, p.size);
        this.left.set(key, (this.left.get(key) ?? 0) + (p.manualCut ?? 0));
        const produced = p.produced ?? 0;
        this.fromBars.set(key, (this.fromBars.get(key) ?? 0) + produced);
        const planned = this.onBars.get(key) ?? { qty: 0, savedMm: 0 };
        planned.qty += produced;
        planned.savedMm += produced * (p.size - (p.barMm ?? p.size));
        this.onBars.set(key, planned);
      }
    }
  }

  of(materialId: bigint | string, cutLengthMm: number): number {
    return this.left.get(manualKey(materialId, cutLengthMm)) ?? 0;
  }

  /**
   * Số mm 1 đoạn chiếm trên cây, chưa kể mạch cắt: đoạn cắt xéo xếp lồng thì ít hơn chiều dài. Là số trung bình của cả cỡ: cùng cỡ có
   * cả đoạn xéo và đoạn thẳng thì chỉ đúng khi đã cắt hết cỡ đó (lúc báo cắt không ghi đoạn nào là đoạn xéo).
   */
  barMmOf(materialId: bigint | string, cutLengthMm: number): number {
    const planned = this.onBars.get(manualKey(materialId, cutLengthMm));
    return planned?.savedMm ? cutLengthMm - planned.savedMm / planned.qty : cutLengthMm;
  }

  /** Tính thêm `qty` đoạn (đã báo / còn phải cắt); trả số đoạn PHẢI cắt từ cây sắt. */
  takeFrom(materialId: bigint | string, cutLengthMm: number, qty: number): number {
    if (qty <= 0) return qty;
    const key = manualKey(materialId, cutLengthMm);
    const bars = Math.min(qty, this.fromBars.get(key) ?? 0);
    const hand = Math.min(qty - bars, this.left.get(key) ?? 0);
    if (bars > 0) this.fromBars.set(key, (this.fromBars.get(key) ?? 0) - bars);
    if (hand > 0) this.left.set(key, (this.left.get(key) ?? 0) - hand);
    return qty - hand;
  }

  /** Lệnh có khai đoạn cắt tay (đọc trước khi trừ dần). */
  hasAny(): boolean {
    return [...this.left.values()].some((qty) => qty > 0);
  }

  /**
   * Trong `qty` đoạn báo tiếp sau `before` đoạn đã báo của lệnh, số đoạn cắt từ cây (cùng thứ tự với `takeFrom`, không trừ dần). Cỡ
   * bảng cắt không lấy đoạn nào từ cây thì mọi đoạn đều là cắt tay, kể cả cắt bù.
   */
  barQty(materialId: bigint | string, cutLengthMm: number, before: number, qty: number): number {
    const bars = this.fromBars.get(manualKey(materialId, cutLengthMm)) ?? 0;
    const hand = this.of(materialId, cutLengthMm);
    if (hand <= 0) return qty;
    if (bars <= 0) return 0;
    const handOf = (total: number) => Math.min(Math.max(total - bars, 0), hand);
    return qty - (handOf(before + qty) - handOf(before));
  }

  /** Số đoạn báo thêm được khi sắt còn đủ cho `affordable` đoạn cắt từ cây. */
  maxQty(materialId: bigint | string, cutLengthMm: number, affordable: number): number {
    const bars = this.fromBars.get(manualKey(materialId, cutLengthMm)) ?? 0;
    return affordable < bars ? affordable : affordable + this.of(materialId, cutLengthMm);
  }
}

/** Điều kiện lấy phương án cắt đã duyệt của lệnh (neo lệnh hoặc neo lệnh SX của lệnh). */
function approvedLinesOf(productionInvoiceId: bigint, materialId?: bigint) {
  return {
    feasible: true,
    ...(materialId === undefined ? {} : { materialId }),
    cuttingProposal: {
      status: CuttingProposalStatus.APPROVED,
      OR: [
        { productionInvoiceId },
        { productionOrder: { productionInvoiceItem: { productionInvoiceId } } },
      ],
    },
  };
}

/** Bỏ `materialId` = mọi loại sắt của lệnh. */
export async function loadManualCuts(
  db: Db,
  productionInvoiceId: bigint,
  materialId?: bigint,
): Promise<ManualCuts> {
  const lines = await db.cuttingProposalLine.findMany({
    where: approvedLinesOf(productionInvoiceId, materialId),
    select: { materialId: true, pieceSummary: true },
  });
  return new ManualCuts(lines);
}

/** Tề đầu / mạch cắt theo máy của loại sắt trong lệnh (đọc systemConfig + phương án cắt đã duyệt). */
export async function trimKerfOf(
  db: Db,
  productionInvoiceId: bigint,
  materialId: bigint,
): Promise<{ trimMm: number; kerfMm: number }> {
  const [config, tuDong] = await Promise.all([
    db.systemConfig.findUnique({
      where: { id: 1 },
      select: {
        solverTrimStartMm: true,
        solverBladeWidthMm: true,
        solverMctdTrimStartMm: true,
        solverMctdBladeWidthMm: true,
      },
    }),
    db.cuttingProposalLine.findFirst({
      where: {
        ...approvedLinesOf(productionInvoiceId, materialId),
        machine: SolverMachine.tu_dong,
      },
      select: { id: true },
    }),
  ]);
  const trimMm = (tuDong ? config?.solverMctdTrimStartMm : config?.solverTrimStartMm) ?? 0;
  const kerfMm =
    (tuDong ? config?.solverMctdBladeWidthMm : config?.solverBladeWidthMm)?.toNumber() ?? 0;
  return { trimMm, kerfMm };
}

/**
 * Nạp + tính cân bằng sắt của 1 (lệnh, loại sắt) - đọc bằng `db` (tx khi gọi trong transaction đã khoá). `manualLeft` = số đoạn khai
 * cắt tay CHƯA báo.
 */
export async function loadSteelUsage(
  db: Db,
  productionInvoiceId: bigint,
  materialId: bigint,
): Promise<SteelUsage & { trimMm: number; kerfMm: number; manualLeft: ManualCuts }> {
  const [{ trimMm, kerfMm }, manualLeft, issues, cut, short] = await Promise.all([
    trimKerfOf(db, productionInvoiceId, materialId),
    loadManualCuts(db, productionInvoiceId, materialId),
    db.steelIssue.findMany({
      where: { productionInvoiceId, materialId, status: { not: SteelIssueStatus.ISSUED } },
      select: { barCount: true, receivedBarCount: true, barLengthMm: true },
    }),
    db.cutPatternSegment.groupBy({
      by: ['segmentSpecId'],
      where: { cutBundle: { steelIssue: { productionInvoiceId, materialId } } },
      _sum: { qty: true },
    }),
    db.qcReviewSegment.groupBy({
      by: ['segmentSpecId'],
      where: { qcReview: { steelIssue: { productionInvoiceId, materialId }, stepBundleId: null } },
      _sum: { shortQty: true },
    }),
  ]);
  const specIds = [...new Set([...cut, ...short].map((r) => r.segmentSpecId))];
  const specs =
    specIds.length > 0
      ? await db.segmentSpec.findMany({
          where: { id: { in: specIds } },
          select: { id: true, cutLengthMm: true },
        })
      : [];
  const shortBySpec = new Map(short.map((r) => [r.segmentSpecId.toString(), r._sum.shortQty ?? 0]));
  const lengthOf = new Map(specs.map((s) => [s.id.toString(), s.cutLengthMm.toNumber()]));
  const usage = steelUsage({
    bars: issues.map((i) => ({
      barCount: i.barCount,
      receivedBarCount: i.receivedBarCount,
      barLengthMm: Number(i.barLengthMm),
    })),
    segments: cut.map((r) => {
      const cutLengthMm = lengthOf.get(r.segmentSpecId.toString()) ?? 0;
      const doneQty = (r._sum.qty ?? 0) - (shortBySpec.get(r.segmentSpecId.toString()) ?? 0);
      return {
        barMm: manualLeft.barMmOf(materialId, cutLengthMm),
        doneQty: manualLeft.takeFrom(materialId, cutLengthMm, doneQty),
      };
    }),
    trimMm,
    kerfMm,
  });
  return { ...usage, trimMm, kerfMm, manualLeft };
}
