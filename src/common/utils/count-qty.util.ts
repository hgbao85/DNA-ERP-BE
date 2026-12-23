import { BadRequestException } from '@nestjs/common';
import { isWholeQty, roundUpQty } from './countable-unit.util';

/** Số kiểu Việt (dấu phẩy thập phân, tối đa 4 số lẻ) dùng trong câu lỗi. */
export function fmtVnQty(n: number): string {
  return n.toLocaleString('vi-VN', { maximumFractionDigits: 4 });
}

/**
 * Trần xuất: hàng đếm xuất được tới ceil(phần còn lại) (22/12/2026); hàng không đếm giữ nguyên số lẻ.
 * Phần còn lại <= 0 thì trần 0.
 */
export function issueCap(remaining: number, countable: boolean): number {
  if (!(remaining > 0)) return 0;
  return countable ? roundUpQty(remaining) : remaining;
}

export interface AssertWholeQtyArgs {
  qty: number;
  /** Vật tư này có tính theo đơn vị đếm không (materialRoundsUp). false thì không kiểm. */
  countable: boolean;
  /** Mã vật tư (hiện trong câu lỗi). */
  label: string;
  /** Đơn vị hiển thị (vd "Cái"); thiếu thì dùng "đơn vị đếm". */
  unit?: string | null;
  /** 'issue' (mặc định): số xuất; 'receipt': số nhận. */
  kind?: 'issue' | 'receipt';
}

/** Hàng đếm mà số lẻ (theo round4) thì ném 400 tiếng Việt. Hàng không đếm: không kiểm. */
export function assertWholeQty(args: AssertWholeQtyArgs): void {
  const { qty, countable, label, unit, kind = 'issue' } = args;
  if (!countable || isWholeQty(qty)) return;
  const unitText = unit?.trim() ? unit.trim() : 'đơn vị đếm';
  if (kind === 'receipt') {
    throw new BadRequestException(
      `Vật tư "${label}" tính theo ${unitText}, số nhận phải là số nguyên (đang nhập ${fmtVnQty(qty)}). Kiểm đếm lại hàng rồi nhập số nguyên.`,
    );
  }
  throw new BadRequestException(
    `Vật tư ${label} tính theo ${unitText}, số xuất phải là số nguyên (đang nhập ${fmtVnQty(qty)}).`,
  );
}
