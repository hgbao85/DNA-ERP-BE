import type { PrismaTx } from '../../prisma/prisma.service';

/** 1 dòng lệnh (ProductionInvoiceItem) cần biết hàng sẵn, kèm dòng đơn nó thuộc về. */
export interface ReadyItemRef {
  itemId: bigint;
  salesOrderItemId: bigint;
}

export interface ReadyStock {
  /** Σ PackagingRecord.boxesPacked theo dòng lệnh. */
  packedOf(itemId: bigint): number;
  /** Hàng sẵn xuất của dòng lệnh = đã đóng gói − đã xuất của chính nó (và phần xuất ngoài booking chia về nó, nếu có). */
  readyOf(itemId: bigint): number;
}

/**
 * Hàng đã đóng gói chưa xuất. Một dòng đơn tách ra nhiều lệnh thì mỗi lệnh có một dòng riêng: số đóng gói và số xuất phải đếm
 * cùng theo dòng lệnh. Lấy số đóng gói của 1 lệnh trừ số xuất của cả dòng đơn thì lệnh sau không xuất được (sửa 31/12/2026).
 * Dùng chung cho màn booking (BookingsService) và chốt lúc xuất (BookingShipmentsService) để hai bên luôn ra cùng số.
 *
 * Dòng đơn từng xuất ngoài booking (nút "Xuất giao" cũ cộng thẳng vào dòng đơn) thì không biết là hàng của lệnh nào: trừ vào lệnh
 * tạo trước, hết mới sang lệnh sau. Tổng hàng sẵn của các lệnh vì vậy luôn = tổng đóng gói − tổng đã xuất của dòng đơn.
 *
 * @param orderShipped SalesOrderItem.shippedQty theo id dòng đơn. Lúc xuất phải đọc SAU khi khoá dòng đơn.
 */
export async function loadReadyStock(
  db: Pick<PrismaTx, 'packagingRecord' | 'bookingLine' | 'productionInvoiceItem'>,
  refs: ReadyItemRef[],
  orderShipped: Map<string, number>,
): Promise<ReadyStock> {
  const soiIds = uniq(refs.map((r) => r.salesOrderItemId));
  const shippedRows = soiIds.length
    ? await db.bookingLine.groupBy({
        by: ['salesOrderItemId', 'productionInvoiceItemId'],
        where: { salesOrderItemId: { in: soiIds }, shippedQty: { gt: 0 } },
        _sum: { shippedQty: true },
      })
    : [];
  const shippedByItem = new Map<string, number>();
  const shippedBySoi = new Map<string, number>();
  for (const r of shippedRows) {
    add(shippedByItem, r.productionInvoiceItemId, r._sum.shippedQty ?? 0);
    add(shippedBySoi, r.salesOrderItemId, r._sum.shippedQty ?? 0);
  }

  const outsideBySoi = new Map<string, number>();
  for (const id of soiIds) {
    const k = id.toString();
    const outside = (orderShipped.get(k) ?? 0) - (shippedBySoi.get(k) ?? 0);
    if (outside > 0) outsideBySoi.set(k, outside);
  }
  // Có phần xuất ngoài booking thì cần đủ mọi dòng lệnh còn sống của dòng đơn, kể cả dòng không được hỏi.
  const siblings = outsideBySoi.size
    ? await db.productionInvoiceItem.findMany({
        where: {
          salesOrderItemId: { in: [...outsideBySoi.keys()].map((k) => BigInt(k)) },
          cancelledAt: null,
        },
        select: { id: true, salesOrderItemId: true },
        orderBy: { id: 'asc' },
      })
    : [];

  const itemIds = uniq([...refs.map((r) => r.itemId), ...siblings.map((s) => s.id)]);
  const packedRows = itemIds.length
    ? await db.packagingRecord.groupBy({
        by: ['productionInvoiceItemId'],
        where: { productionInvoiceItemId: { in: itemIds } },
        _sum: { boxesPacked: true },
      })
    : [];
  const packed = new Map<string, number>();
  for (const r of packedRows) add(packed, r.productionInvoiceItemId, r._sum.boxesPacked ?? 0);

  const packedOf = (itemId: bigint) => packed.get(itemId.toString()) ?? 0;
  const ready = new Map<string, number>();
  for (const id of itemIds) {
    const k = id.toString();
    ready.set(k, Math.max(0, packedOf(id) - (shippedByItem.get(k) ?? 0)));
  }
  for (const s of siblings) {
    const soi = (s.salesOrderItemId ?? 0n).toString();
    const take = Math.min(ready.get(s.id.toString()) ?? 0, outsideBySoi.get(soi) ?? 0);
    add(ready, s.id, -take);
    outsideBySoi.set(soi, (outsideBySoi.get(soi) ?? 0) - take);
  }

  return { packedOf, readyOf: (itemId) => ready.get(itemId.toString()) ?? 0 };
}

function uniq(ids: bigint[]): bigint[] {
  return [...new Set(ids.map((i) => i.toString()))].map((s) => BigInt(s));
}

function add(map: Map<string, number>, id: bigint, qty: number): void {
  const k = id.toString();
  map.set(k, (map.get(k) ?? 0) + qty);
}
