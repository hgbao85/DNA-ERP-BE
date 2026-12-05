import { CuttingProposalStatus } from '../../generated/prisma/client';

/** Nhãn lượt tính hợp lệ để đưa vào tiêu đề thông báo (không rỗng, không phải dấu "—" của lúc chưa dựng được lượt). */
export function isUsableSolveLabel(label: string | null | undefined): label is string {
  const t = label?.trim();
  return !!t && !/^[—–-]+$/u.test(t);
}

/** Tiêu đề thay thế khi chưa có mã lệnh: mã SKU của lượt tính (tối đa 3), không có thì "lượt tính #id". */
export function fallbackSolveLabel(proposalId: bigint, factoryCodes: string[]): string {
  const codes = [...new Set(factoryCodes.map((c) => c.trim()).filter(Boolean))];
  if (codes.length === 0) return `lượt tính #${proposalId}`;
  const shown = codes.slice(0, 3).join(', ');
  return codes.length > 3 ? `${shown} và ${codes.length - 3} SKU khác` : shown;
}

/**
 * Câu tiếng Việt cho người dùng khi lượt tính trước-PI CHƯA dùng được (thông báo CUTTING_SOLVE_FAILED).
 * `reason` là lý do từ invoiceReadinessReason (đã là câu cho người dùng, trừ nhánh lỗi bộ giải / trạng thái lạ);
 * `errorMessage` là lỗi kỹ thuật lưu ở phương án (chỉ để ghi log, KHÔNG đưa lên thông báo).
 */
export function userFacingSolveFailure(
  status: CuttingProposalStatus,
  reason: string,
  errorMessage: string | null,
): string {
  if (status === CuttingProposalStatus.FAILED) {
    const raw = errorMessage ?? '';
    if (/không có dòng định mức mảnh/i.test(raw)) {
      return 'Có SKU chưa có định mức mảnh nào nên chưa tính được - nhờ Spec Sắt nhập định mức rồi tính lại.';
    }
    if (/huỷ|hủy|cancel|abort/i.test(raw)) {
      return 'Lượt tính đã bị huỷ.';
    }
    if (/timeout|time out|timed out|hết giờ|quá thời gian/i.test(raw)) {
      return 'Máy tính phương án cắt chạy quá thời gian cho phép - thử gộp ít SKU hơn hoặc tính lại.';
    }
    return 'Hệ thống tính phương án cắt gặp lỗi - bấm tính lại; nếu vẫn lỗi thì báo Admin.';
  }
  if (/^Phương án ở trạng thái /.test(reason)) {
    return 'Phương án này đã được thay thế hoặc đã dùng rồi - tính lại nếu cần.';
  }
  return reason;
}
