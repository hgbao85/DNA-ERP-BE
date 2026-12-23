/**
 * Cảnh báo thiếu vật tư cho cả xưởng theo ngày (bản demo, chỉ đọc) - HỢP ĐỒNG dữ liệu BE ⇄ FE.
 * Ngày luôn là ngày VN 'YYYY-MM-DD'.
 */

export interface MaterialsShortageTimelinePoint {
  day: string;
  /** Nhu cầu phát sinh đúng ngày này. */
  demand: number;
  /** Hàng đã đặt dự kiến về đúng ngày này (không gồm tồn hiện có). */
  supply: number;
  /** Cung luỹ kế (gồm tồn hiện có) − cầu luỹ kế tới hết ngày này. Âm = thiếu. */
  balance: number;
}

export interface MaterialsShortageLenh {
  lenhCode: string;
  piId: string;
  needDay: string;
  needQty: number;
  /** Phần của lệnh này không có hàng (gán theo ngày cần tăng dần). */
  shortQty: number;
}

export interface MaterialsShortageRow {
  /** materialId|stockLengthMm|spec (chiều dài / quy cách không có thì 0 / rỗng). */
  key: string;
  materialId: string;
  code: string;
  name: string;
  unit: string;
  stockLengthMm: number | null;
  spec: string | null;
  groupName: string | null;
  onHand: number;
  /** Tổng đã đặt chưa về (gồm cả phần quá hạn). */
  incomingOrdered: number;
  /** Đã đặt, tới hạn nhập kho (hôm nay hoặc đã qua) mà chưa nhập - không tính là sẽ về. */
  overdueOrdered: number;
  incomingNotOrdered: number;
  demandInHorizon: number;
  firstShortDay: string | null;
  shortQty: number;
  timeline: MaterialsShortageTimelinePoint[];
  lenhs: MaterialsShortageLenh[];
  /**
   * Lỗi C phần 1 (spec 6.8): 'LENH' = dòng cũ theo lệnh (khoá không có kho); 'TON_CHUNG_RA' = chốt / pat tồn chung theo
   * xưởng (đơn vị định mức); 'TON_CHUNG_VAO' = sắt phi / la tấm là nguyên liệu công thức đã bật, theo xưởng (gộp cả nhu cầu
   * theo lệnh của nguyên liệu đó ở xưởng, AC24).
   */
  pool: MaterialsShortagePool;
  /** Tên xưởng của dòng tồn chung; null với dòng 'LENH'. */
  warehouseName: string | null;
  /** Dòng 'TON_CHUNG_RA' có tồn < 0 → FE tô đỏ "Tồn chung âm — kho đếm lại". */
  negativeStock: boolean;
  /** Vật tư tính theo đơn vị đếm: màn / tin hiện `shortQty` làm tròn lên (số lưu không đổi). Sắt cây và dòng tồn chung luôn false. */
  roundUp: boolean;
}

export type MaterialsShortagePool = 'LENH' | 'TON_CHUNG_RA' | 'TON_CHUNG_VAO';

export interface MaterialsShortageResponse {
  today: string;
  horizonDays: number;
  rows: MaterialsShortageRow[];
  notes: string[];
}
