import { loadReadyStock, type ReadyItemRef } from './booking-ready.util';

/** Một dòng đơn (soi) với các dòng lệnh: đã đóng gói, đã xuất qua booking, có bị huỷ không. */
interface Item {
  id: bigint;
  soi: bigint;
  packed: number;
  shipped: number;
  cancelled?: boolean;
}

/** Giả lập đúng 3 truy vấn của hàm, có lọc theo `where` để bắt được trường hợp hỏi thiếu dòng. */
function fakeDb(items: Item[]) {
  const inList = (w: { in: bigint[] }, id: bigint) => w.in.includes(id);
  return {
    bookingLine: {
      groupBy: jest.fn(({ where }: { where: { salesOrderItemId: { in: bigint[] } } }) =>
        Promise.resolve(
          items
            .filter((i) => inList(where.salesOrderItemId, i.soi) && i.shipped > 0)
            .map((i) => ({
              salesOrderItemId: i.soi,
              productionInvoiceItemId: i.id,
              _sum: { shippedQty: i.shipped },
            })),
        ),
      ),
    },
    packagingRecord: {
      groupBy: jest.fn(({ where }: { where: { productionInvoiceItemId: { in: bigint[] } } }) =>
        Promise.resolve(
          items
            .filter((i) => inList(where.productionInvoiceItemId, i.id) && i.packed > 0)
            .map((i) => ({ productionInvoiceItemId: i.id, _sum: { boxesPacked: i.packed } })),
        ),
      ),
    },
    productionInvoiceItem: {
      findMany: jest.fn(({ where }: { where: { salesOrderItemId: { in: bigint[] } } }) =>
        Promise.resolve(
          items
            .filter((i) => inList(where.salesOrderItemId, i.soi) && !i.cancelled)
            .map((i) => ({ id: i.id, salesOrderItemId: i.soi })),
        ),
      ),
    },
  };
}

const ref = (i: Item): ReadyItemRef => ({ itemId: i.id, salesOrderItemId: i.soi });

/** `outside` = số đã xuất ngoài booking của dòng đơn 7. */
async function load(items: Item[], ask: Item[], outside = 0) {
  const shipped = new Map<string, number>();
  for (const i of items) {
    const k = i.soi.toString();
    shipped.set(k, (shipped.get(k) ?? 0) + i.shipped);
  }
  shipped.set('7', (shipped.get('7') ?? 0) + outside);
  const db = fakeDb(items);
  return { db, stock: await loadReadyStock(db as never, ask.map(ref), shipped) };
}

describe('loadReadyStock - hàng đã đóng gói chưa xuất theo dòng lệnh', () => {
  const A: Item = { id: 1n, soi: 7n, packed: 60, shipped: 60 };
  const B: Item = { id: 2n, soi: 7n, packed: 40, shipped: 0 };

  it('dòng đơn tách 60 + 40: xuất hết lệnh trước không làm mất hàng của lệnh sau', async () => {
    const { stock, db } = await load([A, B], [A, B]);
    expect(stock.readyOf(A.id)).toBe(0);
    expect(stock.readyOf(B.id)).toBe(40);
    expect(stock.packedOf(A.id)).toBe(60);
    // Bình thường không cần đọc thêm các dòng lệnh khác của dòng đơn.
    expect(db.productionInvoiceItem.findMany).not.toHaveBeenCalled();
  });

  it('từng xuất ngoài booking: trừ vào lệnh tạo trước, hết mới sang lệnh sau; hỏi 1 lệnh hay cả hai đều ra cùng số', async () => {
    const a = { ...A, shipped: 0 };
    const cases: [number, number, number][] = [
      [30, 30, 40],
      [60, 0, 40],
      [75, 0, 25],
      [100, 0, 0],
      [999, 0, 0],
    ];
    for (const [outside, readyA, readyB] of cases) {
      const both = (await load([a, B], [B, a], outside)).stock;
      expect([both.readyOf(A.id), both.readyOf(B.id)]).toEqual([readyA, readyB]);
      expect((await load([a, B], [B], outside)).stock.readyOf(B.id)).toBe(readyB);
    }
  });

  it('lệnh đã huỷ không gánh phần xuất ngoài booking thay cho lệnh khác', async () => {
    const huy = { ...A, shipped: 0, cancelled: true };
    const { stock } = await load([huy, B], [B], 30);
    expect(stock.readyOf(B.id)).toBe(10);
  });

  it('dòng đơn khác không bị ảnh hưởng; không hỏi dòng nào thì không truy vấn', async () => {
    const C: Item = { id: 3n, soi: 8n, packed: 9, shipped: 4 };
    const { stock } = await load([{ ...A, shipped: 0 }, C], [A, C], 60);
    expect(stock.readyOf(A.id)).toBe(0);
    expect(stock.readyOf(C.id)).toBe(5);
    const { db } = await load([A], []);
    expect(db.bookingLine.groupBy).not.toHaveBeenCalled();
    expect(db.packagingRecord.groupBy).not.toHaveBeenCalled();
  });
});
