/**
 * Gói màn Sếp (10/12/2026) việc 3 - hợp đồng `GET /boss/overview` (API-3). Không có tiền. FE chép y hệt ở `services/boss-api.ts`.
 */

export interface BossPendingApprovals {
  /** SKU mới chờ Giám đốc duyệt (PlanForm WAITING_BOSS_APPROVAL). */
  skuNew: number;
  /** Lệnh SX chờ Giám đốc duyệt: `lenh` = số lệnh (PI) còn dòng chờ, `sku` = số dòng SKU WAITING_BOSS (khớp badge menu). */
  productionOrders: { lenh: number; sku: number };
  /** Lô đổi mốc lệnh đã duyệt đang chờ. */
  deadlineChange: number;
  /** Đề nghị huỷ lệnh theo SKU đang chờ. */
  orderCancel: number;
  /** skuNew + productionOrders.sku + deadlineChange + orderCancel (= tổng badge menu Giám đốc). */
  total: number;
}

export interface BossDeliveryRow {
  piId: string;
  displayCode: string;
  /** Mã SKU của các dòng đang trễ / sắp trễ trong lệnh. */
  skuCodes: string[];
  /** Hạn giao của dòng xấu nhất, 'YYYY-MM-DD'. */
  deadline: string;
  /** Số ngày tới hạn của dòng xấu nhất (âm = đã trễ chừng ấy ngày). */
  daysLeft: number;
  status: 'LATE' | 'DUE_SOON';
}

export interface BossDelivery {
  /** Số LỆNH (mỗi lệnh đếm 1 lần theo trạng thái xấu nhất). */
  late: number;
  dueSoon: number;
  /** Số lệnh chưa biết tình trạng đóng gói (nguồn đóng gói lỗi) và không thuộc trễ / sắp trễ. */
  unknown: number;
  /** Tối đa 20 dòng, trễ trước. */
  rows: BossDeliveryRow[];
}

export interface BossMaterialsDueRow {
  materialName: string;
  unit: string;
  remainingQty: number;
  /** Vật tư đếm: hiện thêm tổng đã làm tròn (cả vật tư còn thiếu). Số lưu `remainingQty` không đổi. */
  roundUp: boolean;
  materialRemainingTotal: number;
  lenhCode: string;
  deadline: string;
  daysLeft: number;
  /** Đã đặt NCC (dòng mua đang PURCHASING). */
  ordered: boolean;
}

export interface BossMaterialsDue {
  overdue: number;
  deadlineToday: number;
  /** Tối đa 20 dòng, quá hạn trước. */
  rows: BossMaterialsDueRow[];
}

export interface BossOverview {
  generatedAt: string;
  pendingApprovals: BossPendingApprovals;
  /** null = Bảng mốc không lấy được (có câu trong `errors`). */
  delivery: BossDelivery | null;
  /** null = không lấy được danh sách vật tư tới hạn chót. */
  materialsDue: BossMaterialsDue | null;
  errors: string[];
}

export const BOSS_OVERVIEW_ERROR_DELIVERY = 'Chưa lấy được lệnh trễ / sắp trễ hạn giao';
export const BOSS_OVERVIEW_ERROR_MATERIALS = 'Chưa lấy được vật tư tới hạn chót chưa về';
