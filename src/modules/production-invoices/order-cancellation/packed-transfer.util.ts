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
 * Số bộ trong "đã đóng gói" của 1 dòng SKU mà lệnh KHÔNG tự làm: hàng nhận từ SKU đã huỷ (22/12/2026, đã qua chuyền kiểm ở lệnh cũ) và
 * hàng đóng gói đầu kỳ (23/12/2026 nghiệp vụ chốt, đóng trước khi dùng phần mềm). Hai loại này không có trong số bộ đã qua KCS chuyền
 * kiểm của lệnh: trần theo KCS phải cộng thêm, không thì lệnh bị chặn đóng các bộ cuối.
 */
export async function sumPackedNotMadeByOrder(
  db: Pick<PrismaTx, 'packagingRecord'>,
  itemId: bigint,
): Promise<number> {
  const agg = await db.packagingRecord.aggregate({
    where: {
      productionInvoiceItemId: itemId,
      OR: [{ transferId: { not: null } }, { isOpening: true }],
    },
    _sum: { boxesPacked: true },
  });
  return agg._sum.boxesPacked ?? 0;
}
