/**
 * Công tắc công nhân tự báo Chuyền kiểm + Đóng gói bằng quét QR (24/11/2026 - docs THIET-KE-CHUYEN-KIEM-DONG-GOI-QR-2026-11-24,
 * chốt C1-C4, D1-D4): env CK_DG_QR_ENABLED, mặc định TẮT. Bật thì:
 *  - tổ CHUYEN_KIEM quét tem điểm chuyền kiểm, báo đợt (SKU, mảnh, số đạt, số lỗi + nguyên nhân + ảnh), chặn theo "Hiện có" (C3);
 *  - KCS chuyền kiểm (mfgRole KCS_CHUYEN_KIEM) chấm đợt - chỉ khi chấm số đạt mới ghi vào TransferCheckResult ("đã qua chuyền kiểm");
 *  - tổ DONG_GOI quét tem khu đóng gói, báo số bộ đã đóng - tính luôn, chặn theo số bộ đã qua KCS chuyền kiểm (D2) và số lượng lệnh;
 *    thủ kho Thành phẩm huỷ lần báo sai có lý do (D4). (09/12/2026: công nhân không còn tự báo chuyền kiểm / đóng gói, thủ kho thành phẩm nhập thay; phần KCS chuyền kiểm giữ nguyên.)
 * Xuất vật tư đóng gói (D3) không đổi. Tắt công tắc: mọi API mới trả `enabled: false` / 400, màn kho như cũ.
 * Đọc mỗi lần gọi (không nhớ) để test bật / tắt được.
 */
export function isCkDgQrEnabled(): boolean {
  return (process.env.CK_DG_QR_ENABLED ?? '').trim().toLowerCase() === 'true';
}

export const CK_DG_QR_DISABLED_MESSAGE =
  'Chuyền kiểm / đóng gói bằng quét QR chưa bật (CK_DG_QR_ENABLED) - vẫn nhập ở màn kho Thành phẩm như cũ';

/**
 * Câu 12 (chốt 25/11/2026): trước đây bật QR thì khoá nhập tay chuyền kiểm / đóng gói ở kho Thành phẩm.
 * 09/12/2026: KHÔNG chặn nữa - công nhân không còn quét báo chuyền kiểm / đóng gói (route quét trả 403), thủ kho thành phẩm là người
 * duy nhất nhập, khoá nhập tay sẽ thành ngõ cụt. Giữ hàm (chỗ gọi ở production-invoices.service không đổi) để bật lại khi cần.
 */
export function assertManualCkDgAllowed(what: 'chuyền kiểm' | 'đóng gói'): void {
  void what;
}
