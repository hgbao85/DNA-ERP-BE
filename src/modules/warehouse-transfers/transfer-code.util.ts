import type { Warehouse } from '../../generated/prisma/client';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import type { PrismaTx } from '../../prisma/prisma.service';
import { transferWarehouseShortCode } from './transfer-routes.constant';

/**
 * Số phiếu chuyển kho CK-<mã kho giao>-NNN (v8 4.8, 09/11/2026), đếm liên tục theo từng kho giao (không theo năm). Khoá theo mã kho
 * giao rồi mới đọc - 2 phiếu cùng kho giao tạo đồng thời không ra trùng số (sự cố 15/09/2026 với cách đếm cũ ngoài khoá).
 *
 * K6 16/11: số tiếp theo = số LỚN NHẤT đang có + 1, chỉ tính mã đúng dạng <prefix><chữ số>. Trước đây ĐẾM mọi mã bắt đầu bằng prefix:
 * kho có mã ngắn dạng tiền tố của kho khác (vd "ABC" và "ABC-X") đếm lẫn phiếu của nhau, ra số nhảy cóc hoặc trùng.
 *
 * 22/12/2026: phiếu chuyển hàng đã đóng gói giữa 2 kho thành phẩm (CancelledGoodsTransfer.slipCode) dùng CHUNG dãy số này.
 */
export async function nextTransferCode(tx: PrismaTx, fromWarehouse: Warehouse): Promise<string> {
  const workshop = fromWarehouse.workshopId
    ? await tx.workshop.findUnique({
        where: { id: fromWarehouse.workshopId },
        select: { code: true },
      })
    : null;
  const prefix = `CK-${transferWarehouseShortCode({ ...fromWarehouse, workshopCode: workshop?.code ?? null })}-`;
  await lockBusinessKey(tx, `warehouse-transfer-code:${prefix}`);
  const [slips, packed] = await Promise.all([
    tx.warehouseTransfer.findMany({
      where: { code: { startsWith: prefix } },
      select: { code: true },
    }),
    tx.cancelledGoodsTransfer.findMany({
      where: { slipCode: { startsWith: prefix } },
      select: { slipCode: true },
    }),
  ]);
  let max = 0;
  for (const code of [...slips.map((s) => s.code), ...packed.map((p) => p.slipCode ?? '')]) {
    const rest = code.slice(prefix.length);
    if (/^\d+$/.test(rest)) max = Math.max(max, Number(rest));
  }
  return `${prefix}${String(max + 1).padStart(3, '0')}`;
}
