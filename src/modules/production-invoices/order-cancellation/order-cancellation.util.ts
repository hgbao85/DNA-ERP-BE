/**
 * Hàm thuần dùng chung của huỷ lệnh (không đụng DB) - tách ra để test và để 2 nơi không lệch công thức.
 */

/**
 * Mã lệnh hiển thị của một đề nghị huỷ. `lsxCode` của dòng cũ có thể đã chuyển sang dòng thay thế (moveLsx) nên phải xét cả
 * `replacementItem.lsxCode`, nếu không sẽ hiện nhầm mã PI.
 */
export function cancelLenhCode(r: {
  lsxCode: string | null;
  replacementLsxCode: string | null | undefined;
  invoiceCode: string | null | undefined;
  poNumber: string;
}): string {
  return r.lsxCode ?? r.replacementLsxCode ?? r.invoiceCode ?? r.poNumber;
}

export type CancelImpactRowKind = 'OK' | 'PENDING' | 'FAILED';

export interface CancelImpactRow {
  name: string;
  qty: number;
  kind?: CancelImpactRowKind;
}

const CUT_STATUS: Record<string, string> = {
  CUTTING: 'đang cắt',
  AWAITING_QC: 'chờ KCS',
  QC_PASSED: 'KCS đạt',
};

/**
 * 01/12/2026 (quản lý trả lời QA 30/11, câu 2a): dòng Cắt sắt ở hộp duyệt huỷ.
 *  - "(KCS đạt)" = số KCS đạt thật = số đã báo của đợt đã chấm - lỗi - thiếu (đoạn KCS ghi thiếu không có thật, cùng luật
 *    segment-production.service P1 18/11).
 *  - Mỗi cỡ có lỗi thì thêm 1 dòng riêng "<cỡ> - lỗi" (kind FAILED), có thiếu thì thêm "<cỡ> - KCS ghi thiếu".
 *  - Đợt đang cắt / chờ KCS giữ số báo, không trừ lỗi.
 *  - `cutFailed` undefined = snapshot cũ (duyệt trước bản này): giữ cách hiện cũ, KHÔNG tính bù.
 */
export function buildCutImpactRows(
  cutSegments: { segmentSpecId: string; status: string; qty: number }[],
  cutFailed: { segmentSpecId: string; failedQty: number; shortQty: number }[] | undefined,
  specName: (segmentSpecId: string) => string,
): CancelImpactRow[] {
  const failedBy = new Map<string, { failed: number; short: number }>();
  for (const f of cutFailed ?? []) {
    const prev = failedBy.get(f.segmentSpecId) ?? { failed: 0, short: 0 };
    prev.failed += f.failedQty;
    prev.short += f.shortQty;
    failedBy.set(f.segmentSpecId, prev);
  }
  // Giữ thứ tự cỡ theo lần xuất hiện đầu; cỡ chỉ có lỗi (không có dòng cắt) xếp cuối.
  const specOrder: string[] = [];
  for (const c of cutSegments)
    if (!specOrder.includes(c.segmentSpecId)) specOrder.push(c.segmentSpecId);
  for (const id of failedBy.keys()) if (!specOrder.includes(id)) specOrder.push(id);

  const rows: CancelImpactRow[] = [];
  for (const specId of specOrder) {
    const name = specName(specId);
    const fail = failedBy.get(specId) ?? { failed: 0, short: 0 };
    const byStatus = new Map<string, number>();
    for (const c of cutSegments) {
      if (c.segmentSpecId === specId) byStatus.set(c.status, (byStatus.get(c.status) ?? 0) + c.qty);
    }
    for (const [status, rawQty] of byStatus) {
      const qty = status === 'QC_PASSED' ? Math.max(0, rawQty - fail.failed - fail.short) : rawQty;
      if (!qty) continue;
      rows.push({
        name: `${name} (${CUT_STATUS[status] ?? status})`,
        qty,
        kind: status === 'QC_PASSED' ? 'OK' : 'PENDING',
      });
    }
    if (fail.failed > 0) rows.push({ name: `${name} - lỗi`, qty: fail.failed, kind: 'FAILED' });
    if (fail.short > 0)
      rows.push({ name: `${name} - KCS ghi thiếu`, qty: fail.short, kind: 'FAILED' });
  }
  return rows;
}
