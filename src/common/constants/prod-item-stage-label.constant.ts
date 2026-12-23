import type { ProdItemStageType } from '../../generated/prisma/client';

/**
 * Nhãn tiếng Việt của từng kiểu mốc dòng SKU - MỘT chỗ duy nhất cho form sửa mốc (`DEADLINE_FIELDS`), cảnh báo thứ tự mốc
 * (`milestone-order.util.ts`) và tin đổi thời hạn (`item-deadline-writer.service.ts`).
 *
 * Kiểu `Record<ProdItemStageType, string>`: thêm giá trị enum mới mà quên nhãn thì tsc báo lỗi ngay (sổ lỗi 15/12/2026: 3 mốc
 * Phú Tài giao khung / Bắt đầu lắp ráp / Lắp xong thiếu nhãn ở bảng của tin đổi hạn nên tin hiện mã thô "ASSEMBLY_DONE: …").
 *
 * Tiêu đề cột file Excel (`EXCEL_FIELD_HEADER`) và cột file Kế hoạch SX (`PLAN_COLUMNS`) là tên KHSX quen gọi, cố ý khác,
 * không lấy từ đây.
 */
export const PROD_ITEM_STAGE_LABEL: Record<ProdItemStageType, string> = {
  PHOI_START: 'Bắt đầu Phôi',
  FRAME_PHOI: 'Phôi',
  FRAME_HAN: 'Hàn',
  OUTSOURCE_FRAME: 'Phú Tài giao khung',
  FRAME_SON: 'Sơn',
  FRAME: 'Khung',
  WEAVING: 'Nhập đan',
  ASSEMBLY_START: 'Bắt đầu lắp ráp',
  ASSEMBLY_DONE: 'Lắp xong',
  TRANSFER_CHECK: 'Chuyền kiểm',
  PACKAGING_START: 'Bắt đầu đóng gói',
  PACKAGING: 'Đóng gói',
};

/** Nhãn 2 mốc mua vật tư (cột riêng của dòng SKU, không phải ProdItemStageType). */
export const MATERIAL_DEADLINE_LABEL = 'Mua VT khung & đan';
export const FINISHED_MATERIAL_DEADLINE_LABEL = 'Mua VT còn lại';
