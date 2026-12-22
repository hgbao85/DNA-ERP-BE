import { CancelledGoodsKind, CancelledGoodsReceiveStatus } from '../../../generated/prisma/client';
import type { PrismaTx } from '../../../prisma/prisma.service';

/** Số bộ đã đóng gói đang chuyển tới 1 dòng SKU, chờ thủ kho nơi nhận xác nhận - giữ chỗ trong số lượng của lệnh. */
export async function sumPackedInTransit(
  db: Pick<PrismaTx, 'cancelledGoodsTransfer'>,
  targetItemId: bigint,
): Promise<number> {
  const agg = await db.cancelledGoodsTransfer.aggregate({
    where: {
      targetItemId,
      kind: CancelledGoodsKind.PACKED,
      receiveStatus: CancelledGoodsReceiveStatus.PENDING,
    },
    _sum: { qty: true },
  });
  return agg._sum.qty ?? 0;
}

/**
 * Số bộ trong "đã đóng gói" của 1 dòng SKU là hàng nhận từ SKU đã huỷ (22/12/2026). Hàng này đã qua chuyền kiểm ở lệnh cũ nên không có
 * trong số bộ đã qua KCS chuyền kiểm của lệnh nhận: trần theo KCS phải cộng thêm, không thì lệnh nhận bị chặn đóng các bộ cuối.
 */
export async function sumPackedFromTransfers(
  db: Pick<PrismaTx, 'packagingRecord'>,
  itemId: bigint,
): Promise<number> {
  const agg = await db.packagingRecord.aggregate({
    where: { productionInvoiceItemId: itemId, transferId: { not: null } },
    _sum: { boxesPacked: true },
  });
  return agg._sum.boxesPacked ?? 0;
}
