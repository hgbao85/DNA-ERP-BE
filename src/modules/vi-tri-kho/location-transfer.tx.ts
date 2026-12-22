import { LocationMovementKind } from '../../generated/prisma/client';
import type { PrismaTx } from '../../prisma/prisma.service';
import { addLocationStock, lockTriplesAndLocations, takeLocationStock } from './location-stock.tx';
import { isViTriKhoEnabled } from './vi-tri-kho.config';
import { compareLocationCode } from './vi-tri-kho.util';

/**
 * Hàng đã đóng gói của SKU đã huỷ chuyển sang dòng SKU khác (22/12/2026) - chỉnh tồn ô cho khớp. Dùng phần "chưa cất ô" trước, còn thiếu
 * mới lấy từ ô (theo mã ô tăng dần):
 *  - cùng kho: hàng nằm nguyên ô, đổi sang lệnh nhận;
 *  - khác kho: hàng ra khỏi ô, trả về danh sách ô để ghi lên phiếu. Kho nhận xác nhận xong thì hàng ở mục "chưa cất ô" của lệnh nhận;
 *    phiếu huỷ / nhận thiếu thì phần về lại kho giao nằm ở "chưa cất ô" của SKU đã huỷ.
 * Công tắc vị trí kho tắt: không làm gì. Gọi TRƯỚC khi ghi dòng chuyển, trong transaction đã giữ khoá packaging của dòng nhận.
 */
export async function moveLocationStockForTransfer(
  tx: PrismaTx,
  p: {
    sourceItemId: bigint;
    targetItemId: bigint;
    qty: number;
    /** Số bộ của SKU huỷ còn ở kho (đã đóng - đã giao - đã chuyển), gồm cả hàng trong ô. */
    available: number;
    sameWarehouse: boolean;
    actorId: string;
    note: string;
  },
): Promise<{ code: string; qty: number }[]> {
  if (!isViTriKhoEnabled()) return [];
  await lockTriplesAndLocations(tx, [p.sourceItemId, p.targetItemId], []);
  const bins = await tx.locationStock.findMany({
    where: { productionInvoiceItemId: p.sourceItemId, qty: { gt: 0 } },
    select: {
      locationId: true,
      mfgProductId: true,
      salesOrderItemId: true,
      qty: true,
      location: { select: { code: true } },
    },
  });
  const inBins = bins.reduce((s, b) => s + b.qty, 0);
  let left = p.qty - Math.max(0, p.available - inBins);
  if (left <= 0) return [];
  await lockTriplesAndLocations(
    tx,
    [],
    bins.map((b) => b.locationId),
  );
  const target = await tx.productionInvoiceItem.findUniqueOrThrow({
    where: { id: p.targetItemId },
    select: { id: true, mfgProductId: true, salesOrderItemId: true },
  });
  const dst = {
    productionInvoiceItemId: target.id,
    mfgProductId: target.mfgProductId,
    salesOrderItemId: target.salesOrderItemId,
  };
  const picks: { code: string; qty: number }[] = [];
  for (const b of bins.sort((x, y) => compareLocationCode(x.location.code, y.location.code))) {
    if (left <= 0) break;
    const n = Math.min(left, b.qty);
    const src = {
      productionInvoiceItemId: p.sourceItemId,
      mfgProductId: b.mfgProductId,
      salesOrderItemId: b.salesOrderItemId,
    };
    await takeLocationStock(
      tx,
      b.locationId,
      src,
      n,
      (have) => `Ô ${b.location.code} chỉ còn ${have} bộ - tải lại rồi chuyển lại`,
    );
    const common = {
      kind: LocationMovementKind.TRANSFER,
      qty: n,
      actorId: p.actorId,
      note: p.note,
    };
    await tx.locationStockMovement.create({
      data: { ...common, ...src, fromLocationId: b.locationId },
    });
    if (p.sameWarehouse) {
      await addLocationStock(tx, b.locationId, dst, n);
      await tx.locationStockMovement.create({
        data: { ...common, ...dst, toLocationId: b.locationId },
      });
    }
    picks.push({ code: b.location.code, qty: n });
    left -= n;
  }
  return picks;
}
