/**
 * Làm tròn lên khi gom đơn đặt hàng NCC (quyết định 22/12/2026): vật tư tính theo đơn vị đếm (cái, tấm, gói...) mua nhiều
 * lệnh trong 1 đơn thì TỔNG cả đơn phải là số nguyên; phần chênh cộng vào 1 dòng chưa ký (id lớn nhất trong nhóm).
 * File thuần (không Prisma / Nest) - dùng chung cho hiển thị đơn nháp, phiếu in và lúc Giám đốc duyệt đơn.
 */

import { roundUpQty } from '../../common/utils/countable-unit.util';

const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

/**
 * Khoá nhóm vật tư trong 1 đơn: `mã vật tư|quy cách|chiều dài cây` - đúng khoá gom dòng của phiếu in
 * (quy cách của dòng, không có thì của vật tư).
 */
export function groupKeyOf(item: {
  spec: string | null;
  stockLengthMm: number | null;
  material: { code: string; spec: string | null };
  /** Kho nhận thật (23/12): có thì nối thêm vào khoá - mỗi kho nhận riêng nên làm tròn riêng; không truyền (phiếu in) thì giữ khoá cũ. */
  warehouseCode?: string | null;
}): string {
  // Quy cách rỗng / toàn khoảng trắng coi như không có ('' ≡ null): rơi về quy cách vật tư, không có nữa thì ''.
  const spec = item.spec?.trim() || item.material.spec?.trim() || '';
  const base = `${item.material.code}|${spec}|${item.stockLengthMm ?? ''}`;
  return item.warehouseCode ? `${base}|${item.warehouseCode}` : base;
}

export interface RoundingLine {
  itemId: bigint;
  groupKey: string;
  /** Số thực mua của dòng (effectiveOrderQty). */
  qty: number;
  /** Dòng chưa ký (còn chờ Giám đốc duyệt) - chỉ dòng này mang phần chênh được. */
  unsigned: boolean;
  /** Vật tư làm tròn (materialRoundsUp); false thì giữ lẻ. */
  roundUp: boolean;
}

export interface RoundingPlan {
  groupKey: string;
  total: number;
  roundedTotal: number;
  delta: number;
  carrierItemId: bigint;
}

/**
 * Tính phần chênh làm tròn cho từng nhóm của 1 đơn (chỉ nhóm có chênh > 0). Tổng nhóm gồm cả dòng đã ký lẫn chưa ký;
 * dòng mang chênh = dòng chưa ký có id lớn nhất; nhóm không có dòng chưa ký thì bỏ qua. Chạy lại sau khi chênh đã nằm
 * trong qty của dòng mang chênh thì ra rỗng (không nhân đôi).
 */
export function planOrderRounding(lines: RoundingLine[]): RoundingPlan[] {
  const groups = new Map<string, RoundingLine[]>();
  for (const line of lines) {
    groups.set(line.groupKey, [...(groups.get(line.groupKey) ?? []), line]);
  }
  const plans: RoundingPlan[] = [];
  for (const [groupKey, group] of groups) {
    if (!group.every((l) => l.roundUp)) continue;
    const total = round4(group.reduce((s, l) => s + l.qty, 0));
    const roundedTotal = roundUpQty(total);
    const delta = round4(roundedTotal - total);
    if (delta <= 0) continue;
    let carrier: bigint | null = null;
    for (const l of group) {
      if (l.unsigned && (carrier === null || l.itemId > carrier)) carrier = l.itemId;
    }
    if (carrier === null) continue;
    plans.push({ groupKey, total, roundedTotal, delta, carrierItemId: carrier });
  }
  return plans;
}
