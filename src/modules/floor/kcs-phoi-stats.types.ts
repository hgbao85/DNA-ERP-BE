/** Kiểu dữ liệu của GET /floor/stats/kcs-phoi-daily (báo cáo lỗi KCS Phôi cả xưởng theo từng ngày). */

export interface KcsPhoiDayRow {
  /** YYYY-MM-DD (giờ VN, ngày KCS chấm). */
  date: string;
  /** Số đoạn KCS đã chấm. */
  checked: number;
  /** Số đoạn KCS chấm lỗi (chưa gồm thiếu). */
  failed: number;
  /** Số đoạn đếm thiếu. */
  short: number;
  /** Lỗi = failed + short (đoạn thiếu cũng tính là lỗi). */
  defect: number;
  /** defect / checked × 100 (1 số lẻ); checked = 0 thì null. */
  failPct: number | null;
  /** Số lần KCS chấm. */
  reviews: number;
}

export type KcsPhoiTotals = Omit<KcsPhoiDayRow, 'date'>;

export interface KcsPhoiReasonRow {
  reasonId: string | null;
  label: string;
  /** Số đoạn lỗi của lý do này trong cả khoảng. */
  qty: number;
  /** qty / totals.defect × 100 (1 số lẻ); defect = 0 thì null. */
  pctOfDefect: number | null;
}

export interface KcsPhoiStatsResult {
  days: KcsPhoiDayRow[];
  totals: KcsPhoiTotals;
  topReasons: KcsPhoiReasonRow[];
}

/** Một lần KCS chấm (đợt cắt hoặc đợt công đoạn phụ của Phôi). */
export interface KcsPhoiReviewInput {
  /** Ngày KCS chấm, giờ VN (YYYY-MM-DD). */
  day: string;
  reasonId: string | null;
  reasonLabel: string | null;
  segments: Array<{ segmentSpecId: string; failedQty: number; shortQty: number }>;
  /** Số đoạn đã báo của đợt, theo cỡ (lần báo đã hoàn tác không tính). */
  reported: Array<{ segmentSpecId: string; qty: number }>;
}

export interface KcsPhoiStatsInput {
  /** Mọi ngày trong khoảng, ngày mới nhất trước. */
  dayKeys: string[];
  reviews: KcsPhoiReviewInput[];
}
