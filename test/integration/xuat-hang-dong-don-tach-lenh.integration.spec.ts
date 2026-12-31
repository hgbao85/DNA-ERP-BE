import { ClsService } from 'nestjs-cls';
import { BookingStatus, WarehouseKind } from '../../src/generated/prisma/client';
import { BookingShipmentsService } from '../../src/modules/bookings/booking-shipments.service';
import { BookingsService } from '../../src/modules/bookings/bookings.service';
import {
  P1Harness,
  P1World,
  createHarness,
  expectNoServerFault,
  httpStatus,
  msg,
  oneWinner,
  raceWith,
  rowLockSql,
} from './p1-kcs.fixture';

/**
 * Xuất hàng khi MỘT dòng đơn tách thành NHIỀU dòng lệnh (30/12/2026 - docs/loi-da-gap.md), trên Postgres TEST thật.
 * Luật: hàng sẵn của 1 dòng lệnh = đã đóng gói của dòng lệnh − đã xuất của CHÍNH dòng lệnh đó (Σ booking_lines.shippedQty).
 * Dữ liệu cũ: phần SalesOrderItem.shippedQty lớn hơn Σ booking_lines.shippedQty (nút "Xuất giao" cũ) vẫn phải trừ, tính vào
 * dòng lệnh tạo trước, hết mới sang dòng sau.
 */
describe('Xuất hàng: dòng đơn tách nhiều dòng lệnh (integration, real Postgres)', () => {
  let h: P1Harness;
  let w: P1World;
  let shipments: BookingShipmentsService;
  let bookings: BookingsService;
  let cls: ClsService;
  let whCode: string;
  let keeper: string;
  let customerId: bigint;
  let salesOrderId: bigint;
  const soiIds: bigint[] = [];
  const bookingIds: bigint[] = [];
  const prevVtk = process.env.VI_TRI_KHO_ENABLED;
  const PHOTO = 'https://res.cloudinary.com/demo/image/upload/slip.jpg';
  let seq = 0;

  beforeAll(async () => {
    process.env.VI_TRI_KHO_ENABLED = 'false';
    h = await createHarness();
    shipments = h.moduleRef.get(BookingShipmentsService, { strict: false });
    bookings = h.moduleRef.get(BookingsService, { strict: false });
    cls = h.moduleRef.get(ClsService, { strict: false });
    w = new P1World(h, `xhdd-${Date.now()}`);
    await w.init();
    keeper = w.admin;
    const wh = await h.prisma.warehouse.create({
      data: {
        code: w.code('thanh-pham'),
        name: 'Kho TP xuat tach lenh',
        kind: WarehouseKind.THANH_PHAM,
      },
    });
    w.ids.warehouses.push(wh.id);
    whCode = wh.code;
    customerId = (await h.prisma.customer.create({ data: { name: w.code('KH') } })).id;
    salesOrderId = (
      await h.prisma.salesOrder.create({
        data: { code: w.code('SO'), orderCode: w.code('PO'), customerId, orderDate: new Date() },
      })
    ).id;
  });

  afterAll(async () => {
    if (prevVtk === undefined) delete process.env.VI_TRI_KHO_ENABLED;
    else process.env.VI_TRI_KHO_ENABLED = prevVtk;
    if (h && w) {
      const p = h.prisma;
      const items = { in: w.ids.items };
      await p.auditLog.deleteMany({
        where: { tableName: 'bookings', recordId: { in: bookingIds.map(String) } },
      });
      await p.bookingLine.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await p.booking.deleteMany({ where: { id: { in: bookingIds } } });
      await p.reservedSlipCode.deleteMany({ where: { createdById: keeper } });
      await p.packagingRecord.deleteMany({ where: { productionInvoiceItemId: items } });
      await p.notification.deleteMany({
        where: { entityType: 'BOOKING', entityId: { in: bookingIds.map(String) } },
      });
      await p.productionInvoiceItem.updateMany({
        where: { id: items },
        data: { salesOrderId: null, salesOrderItemId: null },
      });
      await p.salesOrderItem.deleteMany({ where: { id: { in: soiIds } } });
      await p.salesOrder.deleteMany({ where: { id: salesOrderId } });
      await p.customer.deleteMany({ where: { id: customerId } });
      await w.cleanup();
    }
    if (h) await h.close();
  });

  // ---------------------------------------------------------------------------------------------

  interface Don {
    soiId: bigint;
    items: bigint[];
  }

  /** 1 dòng đơn = Σ `parts` bộ, mỗi phần là 1 dòng lệnh (1 phần = không tách). */
  const newDon = async (parts: number[]): Promise<Don> => {
    const soi = await h.prisma.salesOrderItem.create({
      data: {
        salesOrderId,
        mfgProductId: w.mfgProductId,
        totalQty: parts.reduce((s, q) => s + q, 0),
      },
    });
    soiIds.push(soi.id);
    const world = await w.newInvoice({ quantities: parts });
    await h.prisma.productionInvoiceItem.updateMany({
      where: { id: { in: world.itemIds } },
      data: { warehouseCode: whCode, salesOrderId, salesOrderItemId: soi.id },
    });
    return { soiId: soi.id, items: world.itemIds };
  };

  const pack = async (itemId: bigint, qty: number) => {
    await h.prisma.packagingRecord.create({
      data: { productionInvoiceItemId: itemId, boxesPacked: qty, packedById: keeper },
    });
  };

  const asKeeper = <T>(fn: () => Promise<T>): Promise<T> =>
    cls.run(() => {
      cls.set('userId', keeper);
      return fn();
    });

  /** Booking đã xác nhận, đi qua BookingsService như Sales làm. */
  const newBooking = async (lines: [bigint, number][]) => {
    seq += 1;
    const draft = await asKeeper(() =>
      bookings.create({
        bookingNo: w.code(`BK${seq}`),
        customerId: customerId.toString(),
        pod: 'LA',
        warehouseCode: whCode,
        lines: lines.map(([itemId, qty]) => ({
          productionInvoiceItemId: itemId.toString(),
          qty,
        })),
      }),
    );
    bookingIds.push(BigInt(draft.id));
    return asKeeper(() => bookings.confirm(draft.id));
  };
  type Booking = Awaited<ReturnType<typeof newBooking>>;

  const lineOf = (b: Booking, itemId: bigint) => {
    const line = b.lines.find((l) => l.productionInvoiceItemId === itemId.toString());
    if (!line) throw new Error(`booking ${b.id} không có dòng lệnh ${itemId}`);
    return line;
  };

  /** Lấy số phiếu rồi trả về lời gọi ship (chưa chạy) - để chạy đua được. */
  const prepareShip = async (b: Booking, lines: [bigint, number][]) => {
    const { code } = await shipments.reserveSlipCode(keeper);
    seq += 1;
    const key = `xhdd-ship-${Date.now()}-${seq}`;
    return () =>
      shipments.ship(
        b.id,
        {
          slipCode: code,
          signedSlipUrls: [PHOTO],
          lines: lines.map(([itemId, qty]) => ({ lineId: lineOf(b, itemId).id, qty })),
        },
        keeper,
        whCode,
        key,
      );
  };

  const ship = async (b: Booking, lines: [bigint, number][]) => (await prepareShip(b, lines))();

  /** Lập booking đúng các dòng này rồi xuất hết. */
  const shipNew = async (lines: [bigint, number][]) => ship(await newBooking(lines), lines);

  const errorOf = (p: Promise<unknown>): Promise<unknown> =>
    p.then(
      () => null,
      (e: unknown) => e,
    );

  /** 409 kèm đúng câu lỗi "hàng sẵn". */
  const expectNotReady = (e: unknown, ready: number, want: number) => {
    expect(e).not.toBeNull();
    expect(msg(e)).toContain(
      `chỉ còn ${ready} bộ đã đóng gói chưa xuất - không xuất được ${want} bộ`,
    );
    expect(httpStatus(e)).toBe(409);
  };

  const orderShipped = async (soiId: bigint) =>
    (await h.prisma.salesOrderItem.findUniqueOrThrow({ where: { id: soiId } })).shippedQty;

  const lineShipped = async (itemId: bigint) =>
    (
      await h.prisma.bookingLine.aggregate({
        where: { productionInvoiceItemId: itemId },
        _sum: { shippedQty: true },
      })
    )._sum.shippedQty ?? 0;

  /** Dòng đơn 60 + 40, lệnh A đã đóng gói và xuất hết 60. */
  const newDonAShipped = async () => {
    const don = await newDon([60, 40]);
    const [a, b] = don.items;
    await pack(a, 60);
    await shipNew([[a, 60]]);
    return { ...don, a, b };
  };

  // ---------------------------------------------------------------------------------------------

  it('(1) 60+40: A đã xuất 60, B đóng đủ 40 -> màn báo sẵn 40, thiếu 0 và xuất được 40', async () => {
    const { soiId, b } = await newDonAShipped();
    await pack(b, 40);
    const bk = await newBooking([[b, 40]]);

    const seen = lineOf(await bookings.findOne(bk.id), b);
    const cand = (
      await bookings.getCandidates({ customerId: customerId.toString(), bookingId: bk.id })
    ).find((c) => c.productionInvoiceItemId === b.toString());
    expect({
      readyQty: seen.readyQty,
      shortQty: seen.shortQty,
      candidateReadyQty: cand?.readyQty,
    }).toEqual({ readyQty: 40, shortQty: 0, candidateReadyQty: 40 });

    const done = await ship(bk, [[b, 40]]);
    expect(done.status).toBe(BookingStatus.SHIPPED);
    expect(await orderShipped(soiId)).toBe(100);
  });

  it('(2) A 60 + B 40 trong CÙNG một booking, đã đóng đủ -> xuất được cả hai', async () => {
    const don = await newDon([60, 40]);
    const [a, b] = don.items;
    await pack(a, 60);
    await pack(b, 40);
    const done = await shipNew([
      [a, 60],
      [b, 40],
    ]);
    expect(done.status).toBe(BookingStatus.SHIPPED);
    expect(await lineShipped(a)).toBe(60);
    expect(await lineShipped(b)).toBe(40);
    expect(await orderShipped(don.soiId)).toBe(100);
  });

  it('(3) A đã xuất hết 60: A sẵn 0, xếp A thêm 40 thì xuất bị 409 (không mượn hàng của B)', async () => {
    const { soiId, a, b } = await newDonAShipped();
    await pack(b, 40);
    const bk = await newBooking([[a, 40]]);
    const seen = lineOf(await bookings.findOne(bk.id), a);
    expect({ readyQty: seen.readyQty, shortQty: seen.shortQty }).toEqual({
      readyQty: 0,
      shortQty: 40,
    });
    expectNotReady(await errorOf(ship(bk, [[a, 40]])), 0, 40);
    expect(await orderShipped(soiId)).toBe(60);
    expect(await lineShipped(a)).toBe(60);
  });

  it('(4a) B mới đóng 25/40 (A chưa xuất): xuất B 40 bị 409 "chỉ còn 25", xuất 25 được', async () => {
    const don = await newDon([60, 40]);
    const b = don.items[1];
    await pack(b, 25);
    const bk = await newBooking([[b, 40]]);
    expectNotReady(await errorOf(ship(bk, [[b, 40]])), 25, 40);
    expect((await ship(bk, [[b, 25]])).status).toBe(BookingStatus.SHIPPED);
    expect(await orderShipped(don.soiId)).toBe(25);
  });

  it('(4b) B mới đóng 25/40 (A đã xuất 60): xuất B 40 bị 409 "chỉ còn 25", xuất 25 được', async () => {
    const { soiId, b } = await newDonAShipped();
    await pack(b, 25);
    const bk = await newBooking([[b, 40]]);
    expectNotReady(await errorOf(ship(bk, [[b, 40]])), 25, 40);
    expect((await ship(bk, [[b, 25]])).status).toBe(BookingStatus.SHIPPED);
    expect(await orderShipped(soiId)).toBe(85);
  });

  /**
   * Dữ liệu cũ: booking lập trước, rồi dòng đơn bị cộng thẳng `legacy` bộ KHÔNG qua booking (nút "Xuất giao" cũ). Lập
   * booking trước để trần "còn được xếp" của Sales không chặn thay cho trần lúc xuất đang cần kiểm.
   */
  const legacyDon = async (packA: number, packB: number, legacy: number) => {
    const don = await newDon([60, 40]);
    const [a, b] = don.items;
    await pack(a, packA);
    await pack(b, packB);
    const bk = await newBooking([
      [a, 60],
      [b, 40],
    ]);
    await h.prisma.salesOrderItem.update({
      where: { id: don.soiId },
      data: { shippedQty: legacy },
    });
    return { ...don, a, b, bk };
  };

  it('(5a) dữ liệu cũ đã xuất 30 không qua booking: 71 bị chặn (chia 2 dòng), 70 xuất được', async () => {
    const { soiId, a, b, bk } = await legacyDon(60, 40, 30);
    // Không biết 30 bộ cũ là của lệnh nào: trừ vào lệnh tạo trước. Màn và chốt lúc xuất phải ra cùng số.
    const seen = (await bookings.findOne(bk.id)).lines;
    expect(seen.map((l) => [l.readyQty, l.shortQty])).toEqual([
      [30, 30],
      [40, 0],
    ]);
    for (const [qa, qb] of [
      [60, 11],
      [31, 40],
    ]) {
      const e = await errorOf(
        ship(bk, [
          [a, qa],
          [b, qb],
        ]),
      );
      expect(e).not.toBeNull();
      expect(httpStatus(e)).toBe(409);
    }
    expect(await orderShipped(soiId)).toBe(30);
    const done = await ship(bk, [
      [a, 30],
      [b, 40],
    ]);
    expect(done.status).toBe(BookingStatus.SHIPPED);
    expect(await orderShipped(soiId)).toBe(100);
  });

  it('(5b) dữ liệu cũ, đóng gói ít hơn đơn (60+20, cũ 30): chỉ được thêm 50, 51 bị chặn bởi hàng sẵn', async () => {
    // Trần totalQty (100) không che được: 30 + 51 = 81 vẫn dưới đơn, chỉ phần chênh dữ liệu cũ mới chặn được.
    const { soiId, a, b, bk } = await legacyDon(60, 20, 30);
    const e = await errorOf(
      ship(bk, [
        [a, 31],
        [b, 20],
      ]),
    );
    expect(e).not.toBeNull();
    expect(msg(e)).toMatch(/chỉ còn \d+ bộ đã đóng gói chưa xuất/);
    expect(httpStatus(e)).toBe(409);
    expect(await orderShipped(soiId)).toBe(30);

    const done = await ship(bk, [
      [a, 30],
      [b, 20],
    ]);
    expect(done.status).toBe(BookingStatus.SHIPPED);
    expect(await orderShipped(soiId)).toBe(80);
    // Phần chênh 30 vẫn còn sau khi xuất qua booking: A còn 30 bộ trên sổ dòng lệnh nhưng đã hết hàng được xuất thêm.
    const again = await newBooking([[a, 1]]);
    const e2 = await errorOf(ship(again, [[a, 1]]));
    expect(e2).not.toBeNull();
    expect(msg(e2)).toContain('chỉ còn 0 bộ đã đóng gói chưa xuất - không xuất được 1 bộ');
    expect(httpStatus(e2)).toBe(409);
  });

  it('(6) dòng đơn một lệnh: xuất từng phần 2 lần đúng, lần 3 vượt số đã đóng gói bị chặn', async () => {
    const don = await newDon([100]);
    const [a] = don.items;
    await pack(a, 70);
    await shipNew([[a, 30]]);
    await shipNew([[a, 40]]);
    expect(await orderShipped(don.soiId)).toBe(70);
    const bk = await newBooking([[a, 10]]);
    expectNotReady(await errorOf(ship(bk, [[a, 10]])), 0, 10);
    expect(await orderShipped(don.soiId)).toBe(70);
  });

  it('(7a) 2 booking khác dòng lệnh (A 60, B 40) xuất cùng lúc: cả hai thành công, tổng 100', async () => {
    const don = await newDon([60, 40]);
    const [a, b] = don.items;
    await pack(a, 60);
    await pack(b, 40);
    const callA = await prepareShip(await newBooking([[a, 60]]), [[a, 60]]);
    const callB = await prepareShip(await newBooking([[b, 40]]), [[b, 40]]);
    const out = await raceWith(
      h.prisma,
      [rowLockSql('sales_order_items', don.soiId)],
      [callA, callB],
    );
    expectNoServerFault(out);
    expect(out.map((o) => (o.ok ? 'ok' : msg(o.error)))).toEqual(['ok', 'ok']);
    expect(out.every((o) => o.waited)).toBe(true);
    expect(await lineShipped(a)).toBe(60);
    expect(await lineShipped(b)).toBe(40);
    expect(await orderShipped(don.soiId)).toBe(100);
  });

  it('(7b) 2 booking cùng giữ dòng A (đóng 60, mỗi booking 40): đúng một cái xuất được, cái kia 409', async () => {
    const don = await newDon([60, 40]);
    const [a, b] = don.items;
    await pack(a, 60);
    await pack(b, 40);
    const call1 = await prepareShip(await newBooking([[a, 40]]), [[a, 40]]);
    const call2 = await prepareShip(await newBooking([[a, 40]]), [[a, 40]]);
    const out = await raceWith(
      h.prisma,
      [rowLockSql('sales_order_items', don.soiId)],
      [call1, call2],
    );
    expectNoServerFault(out);
    expect(out.every((o) => o.waited)).toBe(true);
    const { loser } = oneWinner(out);
    expectNotReady(loser.error, 20, 40);
    expect(await lineShipped(a)).toBe(40);
    expect(await orderShipped(don.soiId)).toBe(40);
  });

  it('(8) ngẫu nhiên có hạt giống: tách 1-4 lệnh, đóng gói / xuất xen kẽ, hàng sẵn luôn tính theo dòng lệnh', async () => {
    // mulberry32 - cùng hạt giống thì cùng kịch bản.
    let state = 20261231;
    const rand = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const int = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));

    for (let round = 1; round <= 15; round += 1) {
      const parts = Array.from({ length: int(1, 4) }, () => int(2, 30));
      const total = parts.reduce((s, q) => s + q, 0);
      const don = await newDon(parts);
      const packed = parts.map(() => 0);
      const shipped = parts.map(() => 0);
      const ready = (i: number) => packed[i] - shipped[i];
      const shippedAll = () => shipped.reduce((s, q) => s + q, 0);

      const checkScreen = async (step: number) => {
        const cands = await bookings.getCandidates({ customerId: customerId.toString() });
        const seen = don.items.map(
          (id) => cands.find((c) => c.productionInvoiceItemId === id.toString())?.readyQty,
        );
        // Xuất hết dòng đơn thì không còn dòng nào trong bảng chọn hàng.
        const want = parts.map((_, i) => (shippedAll() === total ? undefined : ready(i)));
        expect({ round, step, parts, readyQty: seen }).toEqual({
          round,
          step,
          parts,
          readyQty: want,
        });
      };

      for (let step = 1; step <= 8 && shippedAll() < total; step += 1) {
        const canPack = parts.map((q, i) => (packed[i] < q ? i : -1)).filter((i) => i >= 0);
        const canShip = parts.map((_, i) => (ready(i) > 0 ? i : -1)).filter((i) => i >= 0);
        const doPack = canPack.length > 0 && (canShip.length === 0 || rand() < 0.5);
        if (doPack) {
          const i = canPack[int(0, canPack.length - 1)];
          const qty = rand() < 0.4 ? parts[i] - packed[i] : int(1, parts[i] - packed[i]);
          await pack(don.items[i], qty);
          packed[i] += qty;
        } else {
          const i = canShip[int(0, canShip.length - 1)];
          const r = ready(i);
          const itemId = don.items[i];
          // readyQty + 1 luôn bị chặn (bỏ qua khi Sales cũng không được xếp nhiều thế).
          if (r + 1 <= total - shippedAll()) {
            const bk = await newBooking([[itemId, r + 1]]);
            const e = await errorOf(ship(bk, [[itemId, r + 1]]));
            expect({ round, step, parts, error: e === null ? null : msg(e) }).toEqual({
              round,
              step,
              parts,
              error: expect.stringContaining(`chỉ còn ${r} bộ`) as string,
            });
            expect(httpStatus(e)).toBe(409);
            await asKeeper(() => bookings.cancel(bk.id, { reason: 'test' }));
          }
          const qty = rand() < 0.5 ? r : int(1, r);
          const e = await errorOf(shipNew([[itemId, qty]]));
          expect({ round, step, parts, qty, error: e === null ? null : msg(e) }).toEqual({
            round,
            step,
            parts,
            qty,
            error: null,
          });
          shipped[i] += qty;
        }
        await checkScreen(step);
      }
      expect(await orderShipped(don.soiId)).toBe(shippedAll());
    }
  }, 180_000);
});
