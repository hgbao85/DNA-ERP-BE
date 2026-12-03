import type { PieceSyncRow } from './piece-sync-board.types';

/** Nhãn mảnh đang chờ phôi (nghiệp vụ 1b + 2b, 03/12): CHUA_CO_PHOI = giục Phôi; CHO_KCS = giục KCS. */
export type PieceWaitingTag = 'CHUA_CO_PHOI' | 'CHO_KCS';

type WaitingInput = Pick<
  PieceSyncRow,
  | 'phoiSyncedQty'
  | 'phoiPendingQcQty'
  | 'hanDoneQty'
  | 'requiredQty'
  | 'notWeldedQty'
  | 'hanAheadOfPhoi'
>;

/**
 * Nhãn chờ phôi của 1 dòng bảng Đồng bộ (hàm thuần, dùng chung cho bảng và tin sáng tổ Phôi).
 * Mảnh bị gắn khi Hàn không còn phôi để hàn mà vẫn thiếu: còn phần Phôi đã báo chờ KCS chấm thì "Chờ KCS", không thì "Chưa có phôi".
 */
export function waitingTagOf(row: WaitingInput): PieceWaitingTag | null {
  if (row.phoiSyncedQty === null) return null;
  if (row.hanAheadOfPhoi) return null;
  if (row.hanDoneQty >= row.requiredQty) return null;
  if ((row.notWeldedQty ?? 0) > 0) return null;
  return (row.phoiPendingQcQty ?? 0) > 0 ? 'CHO_KCS' : 'CHUA_CO_PHOI';
}
