import { PROCESS_STEPS } from '../../common/constants/process-steps.constant';
import type { FloorWorkerStage } from './dto/floor-worker.dto';

/** Giờ Việt Nam = UTC+7 cố định (không có giờ mùa hè). */
const VN_OFFSET_MS = 7 * 3_600_000;

export interface StageDailyCell {
  day: string;
  morning: number;
  afternoon: number;
}

export interface StageDailyRow {
  /** Đoạn: `s:<materialId>:<step>:<cutLengthMm>`; mảnh: `p<pieceId>`. */
  key: string;
  /** 'CAT' | công đoạn phụ | 'PIECE'. */
  step: string;
  materialId: string | null;
  materialCode: string | null;
  materialName: string | null;
  cutLengthMm: number | null;
  pieceId: string | null;
  pieceCode: string | null;
  pieceName: string | null;
  /** Chỉ ngày có số khác 0 (sau khi trừ dòng đảo). */
  cells: StageDailyCell[];
  /** Σ morning + afternoon mọi ngày. */
  total: number;
}

export interface StageDailyBoard {
  productionInvoiceId: string;
  stage: FloorWorkerStage;
  /** Các ngày có số (giờ VN), tăng dần, 'YYYY-MM-DD'. */
  days: string[];
  rows: StageDailyRow[];
}

/** Phần của 1 lần báo (FloorReport) mà hàm gom cần - khớp select của FloorStageService.daily. */
export interface DailyReportSource {
  createdAt: Date;
  kind: 'CUT' | 'STEP' | 'PIECE';
  cutBundleId: bigint | null;
  stepBatch: { step: string } | null;
  productionBatch: { stage: string } | null;
  /** Có = dòng đảo; tính vào ngày / buổi của lần báo gốc. */
  reversalOf: {
    createdAt: Date;
    cutBundleId: bigint | null;
    stepBatch: { step: string } | null;
    productionBatch: { stage: string } | null;
  } | null;
  lines: {
    qty: number;
    segmentSpec: {
      id: bigint;
      cutLengthMm: { toString(): string } | number | string;
      materialId: bigint;
      material: { code: string; name: string };
    } | null;
    piece: { id: bigint; code: string; name: string } | null;
  }[];
}

/** Ngày + buổi (giờ VN) của 1 thời điểm: giờ < 12 sáng, từ 12:00 chiều (làm tối cũng vào chiều). */
export function vnDayAndShift(at: Date): { day: string; shift: 'morning' | 'afternoon' } {
  const vn = new Date(at.getTime() + VN_OFFSET_MS);
  return {
    day: vn.toISOString().slice(0, 10),
    shift: vn.getUTCHours() < 12 ? 'morning' : 'afternoon',
  };
}

/** 1 dòng PieceStepBatch (mảnh Phôi có khai công đoạn; không có dòng đảo, hoàn tác là xoá dòng). */
export interface DailyPieceStepSource {
  reportedAt: Date;
  step: string;
  qty: number;
  piece: { id: bigint; code: string; name: string };
}

interface Acc {
  row: Omit<StageDailyRow, 'cells' | 'total'>;
  cells: Map<string, { morning: number; afternoon: number }>;
}

/** Nhóm thứ tự dòng: Phôi theo công đoạn (CAT trước), rồi mảnh sau cùng. */
function stepRank(step: string): number {
  const i = (PROCESS_STEPS as readonly string[]).indexOf(step);
  return i >= 0 ? i : step === 'PIECE' ? 1000 : 500;
}

/**
 * Gom sổ báo (FloorReport) thành bảng "tiến độ theo ngày" của 1 tổ (hàm thuần, không đọc DB).
 * Ô = số tổ BÁO (cả phần KCS chưa chấm); dòng đảo (qty âm) cộng vào ô của lần báo gốc nên huỷ lần báo sai thì ô gốc giảm.
 */
export function buildStageDaily(
  reports: readonly DailyReportSource[],
  stage: FloorWorkerStage,
  pieceSteps: readonly DailyPieceStepSource[] = [],
): Omit<StageDailyBoard, 'productionInvoiceId'> {
  const acc = new Map<string, Acc>();

  for (const r of reports) {
    const rev = r.reversalOf;
    // Dòng đảo: dùng đợt của chính nó, null thì lấy của lần báo gốc; vẫn null = đợt đã bị xoá, bỏ.
    const cutBundleId = r.cutBundleId ?? rev?.cutBundleId ?? null;
    const stepBatch = r.stepBatch ?? rev?.stepBatch ?? null;
    const productionBatch = r.productionBatch ?? rev?.productionBatch ?? null;

    let step: string;
    if (r.kind === 'CUT') {
      if (stage !== 'PHOI' || cutBundleId == null) continue;
      step = 'CAT';
    } else if (r.kind === 'STEP') {
      if (stage !== 'PHOI' || !stepBatch) continue;
      step = stepBatch.step;
    } else {
      if (!productionBatch || productionBatch.stage !== stage) continue;
      step = 'PIECE';
    }

    const { day, shift } = vnDayAndShift(rev ? rev.createdAt : r.createdAt);

    for (const line of r.lines) {
      let key: string;
      let row: Acc['row'];
      if (line.segmentSpec) {
        const spec = line.segmentSpec;
        const len = Number(spec.cutLengthMm.toString());
        const materialId = spec.materialId.toString();
        key = `s:${materialId}:${step}:${len}`;
        row = {
          key,
          step,
          materialId,
          materialCode: spec.material.code,
          materialName: spec.material.name,
          cutLengthMm: len,
          pieceId: null,
          pieceCode: null,
          pieceName: null,
        };
      } else if (line.piece) {
        const pieceId = line.piece.id.toString();
        key = `p${pieceId}`;
        row = {
          key,
          step,
          materialId: null,
          materialCode: null,
          materialName: null,
          cutLengthMm: null,
          pieceId,
          pieceCode: line.piece.code,
          pieceName: line.piece.name,
        };
      } else {
        continue;
      }
      let a = acc.get(key);
      if (!a) {
        a = { row, cells: new Map() };
        acc.set(key, a);
      }
      const cell = a.cells.get(day) ?? { morning: 0, afternoon: 0 };
      cell[shift] += line.qty;
      a.cells.set(day, cell);
    }
  }

  // Mảnh Phôi có công đoạn: chỉ tổ Phôi; key `p<pieceId>:<step>`.
  if (stage === 'PHOI') {
    for (const ps of pieceSteps) {
      const pieceId = ps.piece.id.toString();
      const key = `p${pieceId}:${ps.step}`;
      let a = acc.get(key);
      if (!a) {
        a = {
          row: {
            key,
            step: ps.step,
            materialId: null,
            materialCode: null,
            materialName: null,
            cutLengthMm: null,
            pieceId,
            pieceCode: ps.piece.code,
            pieceName: ps.piece.name,
          },
          cells: new Map(),
        };
        acc.set(key, a);
      }
      const { day, shift } = vnDayAndShift(ps.reportedAt);
      const cell = a.cells.get(day) ?? { morning: 0, afternoon: 0 };
      cell[shift] += ps.qty;
      a.cells.set(day, cell);
    }
  }

  const rows: StageDailyRow[] = [];
  const daySet = new Set<string>();
  for (const a of acc.values()) {
    const cells: StageDailyCell[] = [];
    let total = 0;
    for (const [day, c] of [...a.cells.entries()].sort((x, y) => x[0].localeCompare(y[0]))) {
      if (c.morning === 0 && c.afternoon === 0) continue;
      cells.push({ day, morning: c.morning, afternoon: c.afternoon });
      total += c.morning + c.afternoon;
      daySet.add(day);
    }
    if (cells.length === 0 && total === 0) continue;
    rows.push({ ...a.row, cells, total });
  }

  rows.sort((x, y) => {
    const r = stepRank(x.step) - stepRank(y.step);
    if (r !== 0) return r;
    if (x.pieceId != null || y.pieceId != null) {
      // Cùng công đoạn: dòng đoạn sắt trước, dòng mảnh sau (theo mã mảnh).
      if (x.pieceId == null) return -1;
      if (y.pieceId == null) return 1;
      return (x.pieceCode ?? '').localeCompare(y.pieceCode ?? '');
    }
    const m = (x.materialCode ?? '').localeCompare(y.materialCode ?? '');
    if (m !== 0) return m;
    return (x.cutLengthMm ?? 0) - (y.cutLengthMm ?? 0);
  });

  return { stage, days: [...daySet].sort(), rows };
}
