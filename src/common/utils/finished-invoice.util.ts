import { ProductionOrderFloorStage } from '../../generated/prisma/client';
import type { PrismaTx } from '../../prisma/prisma.service';

/**
 * Lệnh đã xong (26/12/2026): có ít nhất 1 lệnh SX, mọi lệnh SX đều Kết thúc (lệnh đã huỷ cũng mang FINISHED) và không còn SKU
 * chưa huỷ nào thiếu lệnh SX. Dùng chung cho lượt nhả giữ chỗ lúc Kết thúc / huỷ SKU và lượt nhận hàng: hàng về cho lệnh đã xong
 * không giữ cho lệnh nữa, vì lượt nhả đã chạy rồi, giữ thêm là kẹt mãi. Lệnh chưa có lệnh SX nào: chưa xong.
 * Đếm SKU thiếu lệnh SX TRƯỚC: lệnh SX tạo chen giữa hai lần đọc thì lần đọc sau vẫn thấy.
 */
export async function isInvoiceFinished(
  db: Pick<PrismaTx, 'productionOrder' | 'productionInvoiceItem'>,
  productionInvoiceId: bigint,
): Promise<boolean> {
  const withoutOrder = await db.productionInvoiceItem.count({
    where: { productionInvoiceId, cancelledAt: null, productionOrder: { is: null } },
  });
  if (withoutOrder > 0) return false;
  const orders = await db.productionOrder.findMany({
    where: { productionInvoiceItem: { productionInvoiceId } },
    select: { floorStage: true },
  });
  return (
    orders.length > 0 && orders.every((o) => o.floorStage === ProductionOrderFloorStage.FINISHED)
  );
}
