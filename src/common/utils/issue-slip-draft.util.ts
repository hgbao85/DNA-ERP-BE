import { IssueSlipLineKind, IssueSlipStatus } from '../../generated/prisma/client';
import type { PrismaTx } from '../../prisma/prisma.service';

/**
 * Rà soát 18/12/2026: số vật tư đang nằm trên phiếu XK chờ ký (DRAFT) theo lệnh - để cột "Còn xuất" của màn xuất kho trừ phần đã lập
 * phiếu nhưng chưa xác nhận (trước đây không trừ nên thủ kho lập được phiếu thứ 2 cho cùng số). Khoá Map: `${lệnh}:${vật tư}`, dòng có
 * công đoạn (vật tư tiêu hao Hàn / Sơn) thêm công đoạn ở giữa: `${lệnh}:${công đoạn}:${vật tư}`.
 */
export async function loadDraftSlipQty(
  db: Pick<PrismaTx, 'issueSlipLine'>,
  kind: IssueSlipLineKind,
  orderIds: readonly bigint[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (orderIds.length === 0) return out;
  const rows = await db.issueSlipLine.groupBy({
    by: ['productionOrderId', 'materialId', 'stage'],
    where: {
      kind,
      productionOrderId: { in: [...orderIds] },
      slip: { status: IssueSlipStatus.DRAFT },
    },
    _sum: { qty: true },
  });
  for (const r of rows) {
    if (r.productionOrderId == null || r.materialId == null) continue;
    const key = draftSlipKey(r.productionOrderId, r.materialId, r.stage);
    out.set(key, (out.get(key) ?? 0) + (r._sum.qty?.toNumber() ?? 0));
  }
  return out;
}

export function draftSlipKey(
  orderId: bigint | string,
  materialId: bigint | string,
  stage?: string | null,
): string {
  return stage ? `${orderId}:${stage}:${materialId}` : `${orderId}:${materialId}`;
}
