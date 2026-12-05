import { NotificationType } from './notification-types';

/**
 * Loại thông báo "cần xử lý" mà người nhận được ĐÓNG TAY (nút "Đã xử lý" trên chuông / trang thông báo).
 * Các loại này tự đóng khi việc xong ở phần lớn trường hợp, nhưng có ca không có bước nghiệp vụ nào để đóng
 * (vd người mua đã biết, không cần đổi gì) nên cho phép đóng tay. Loại khác chỉ tự đóng khi việc xong.
 */
export const MANUAL_RESOLVE_TYPES: readonly NotificationType[] = [
  'PURCHASE_DEMAND_DROPPED',
  'PURCHASE_ORDER_QTY_RESET',
  'PURCHASE_RECEIVE_WAREHOUSE_CHANGED',
  'PO_CANCEL_REPLAN_KEPT',
  // 04/12/2026: lượt tính bị ngắt - có ca không còn gì để Tính lại (lệnh đổi hướng), cho đóng tay.
  'CUTTING_SOLVE_INTERRUPTED',
  // 05/12/2026: việc đặt lại mốc tự đóng khi KHSX lưu mốc mới; có ca KHSX thấy không cần đổi mốc nữa thì đóng tay.
  'PI_TIMELINE_NEEDS_REPLAN',
];

export function isManualResolveType(type: string | null | undefined): boolean {
  return type != null && (MANUAL_RESOLVE_TYPES as readonly string[]).includes(type);
}
