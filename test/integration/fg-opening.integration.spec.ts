import { BomRevisionStatus, BookingStatus, WarehouseKind } from '../../src/generated/prisma/client';
import type { AuthenticatedUser } from '../../src/common/interfaces/jwt-payload.interface';
import { FgOpeningService } from '../../src/modules/vi-tri-kho/fg-opening.service';
import { BookingLoadService } from '../../src/modules/vi-tri-kho/booking-load.service';
import { ViTriKhoService } from '../../src/modules/vi-tri-kho/vi-tri-kho.service';
import { P1Harness, P1World, createHarness, msg } from './p1-kcs.fixture';

/**
 * Lượt 6c (02/12/2026): đếm đầu kỳ kho Thành phẩm + hàng "chưa rõ PO" + Sales gán / sửa gán, trên Postgres TEST thật:
 *  (a) đếm có lệnh: vào ô; phần vượt "đã đóng gói chưa cất ô" ghi đóng gói đầu kỳ (isOpening); vượt số lệnh bị chặn;
 *  (b) đếm "chưa rõ PO": vào bảng riêng, báo Sales (Sales phụ trách / cả nhóm khi khách chưa khai); chưa gán thì không lấy được
 *      cho booking (câu 1a);
 *  (c) Sales gán 1 ô cho nhiều PO (câu 2b); Sales không phụ trách khách bị chặn (câu 3b); gửi lại cùng khoá không gán 2 lần;
 *  (d) sau gán lấy cho booking được; sửa gán khi hàng đã vào cont bị chặn, hàng còn ở ô thì trả về "chưa rõ PO" + bỏ phần đóng
 *      gói đầu kỳ (câu 5b);
 *  (e) chốt đầu kỳ khoá nhập, Admin mở lại.
 */
describe('Đếm đầu kỳ + hàng "chưa rõ PO" (integration, real Postgres)', () => {
  let h: P1Harness;
  let w: P1World;
  let svc: FgOpeningService;
  let vtk: ViTriKhoService;
  let load: BookingLoadService;
  let tp: { id: bigint; code: string };
  let rev: bigint;
  let keeper: AuthenticatedUser;
  let owner: AuthenticatedUser;
  let otherSales: AuthenticatedUser;
  let customerId: bigint;
  let salesOrderId: bigint;
  const soiIds: bigint[] = [];
  const bookingIds: bigint[] = [];
  const prev = process.env.VI_TRI_KHO_ENABLED;
  let seq = 0;
  const key = (tag: string) => `fgo-${tag}-${Date.now()}-${(seq += 1)}`;
  const err = <T>(p: Promise<T>) =>
    p.then(
      () => null,
      (e: unknown) => e,
    );
  const locs = new Map<string, { id: string; qrToken: string }>();
  const loc = (code: string) => locs.get(code)!;

  const asUser = (
    id: string,
    roles: string[],
    warehouseScope: string | null,
  ): AuthenticatedUser => ({
    id,
    username: id,
    email: null,
    roles,
    permissions: [],
    mfgRole: null,
    warehouseScope,
  });

  beforeAll(async () => {
    process.env.VI_TRI_KHO_ENABLED = 'true';
    h = await createHarness();
    svc = h.moduleRef.get(FgOpeningService, { strict: false });
    vtk = h.moduleRef.get(ViTriKhoService, { strict: false });
    load = h.moduleRef.get(BookingLoadService, { strict: false });
    w = new P1World(h, `fgo-${Date.now()}`);
    await w.init();
    const wh = await h.prisma.warehouse.create({
      data: { code: w.code('TP'), name: 'Kho TP thu', kind: WarehouseKind.THANH_PHAM },
      select: { id: true, code: true },
    });
    w.ids.warehouses.push(wh.id);
    tp = wh;
    rev = (
      await h.prisma.bomRevision.create({
        data: { mfgProductId: w.mfgProductId, revNo: 77, status: BomRevisionStatus.DRAFT },
      })
    ).id;
    w.extraBomRevisionIds.push(rev);
    keeper = asUser(w.admin, ['ADMIN'], tp.code);
    owner = asUser(await w.makeUser('own', { roles: ['SALES_STAFF'] }), ['SALES_STAFF'], null);
    otherSales = asUser(await w.makeUser('oth', { roles: ['SALES_STAFF'] }), ['SALES_STAFF'], null);
    customerId = (
      await h.prisma.customer.create({ data: { name: w.code('KH'), salesOwnerId: owner.id } })
    ).id;
    salesOrderId = (
      await h.prisma.salesOrder.create({
        data: { code: w.code('SO'), orderCode: w.code('PO'), customerId, orderDate: new Date() },
      })
    ).id;
    const r = await vtk.bulkCreate(
      { zone: 'Q', aisleFrom: 1, aisleTo: 1, slotFrom: 1, slotTo: 3 },
      tp.code,
    );
    for (const c of r.created) locs.set(c.code, { id: c.id, qrToken: c.qrToken });
  });

  afterAll(async () => {
    process.env.VI_TRI_KHO_ENABLED = prev ?? 'false';
    if (h && w) {
      const p = h.prisma;
      const items = { in: w.ids.items };
      const locIds = [...locs.values()].map((l) => BigInt(l.id));
      await p.fgUnassignedAssignment.deleteMany({ where: { locationId: { in: locIds } } });
      await p.fgUnassignedMove.deleteMany({ where: { fromLocationId: { in: locIds } } });
      await p.fgOpeningLine.deleteMany({ where: { warehouseId: tp.id } });
      await p.fgOpeningCount.deleteMany({ where: { warehouseId: tp.id } });
      await p.fgUnassignedStock.deleteMany({ where: { locationId: { in: locIds } } });
      await p.locationStockMovement.deleteMany({ where: { productionInvoiceItemId: items } });
      await p.bookingContainerLine.deleteMany({ where: { productionInvoiceItemId: items } });
      await p.bookingContainer.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await p.auditLog.deleteMany({
        where: { tableName: 'bookings', recordId: { in: bookingIds.map(String) } },
      });
      await p.bookingLine.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await p.booking.deleteMany({ where: { id: { in: bookingIds } } });
      await p.locationStock.deleteMany({ where: { productionInvoiceItemId: items } });
      await p.packagingRecord.deleteMany({ where: { productionInvoiceItemId: items } });
      await p.warehouseLocation.deleteMany({ where: { warehouseId: tp.id } });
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

  /** Lệnh mới của kho TP test, gắn 1 dòng PO mới. */
  const newLenh = async (qty: number) => {
    const soi = await h.prisma.salesOrderItem.create({
      data: { salesOrderId, mfgProductId: w.mfgProductId, totalQty: qty },
    });
    soiIds.push(soi.id);
    const world = await w.newInvoice({ quantities: [qty], bomRevisionIds: [rev] });
    const itemId = world.itemIds[0];
    await h.prisma.productionInvoiceItem.update({
      where: { id: itemId },
      data: { warehouseCode: tp.code, salesOrderId, salesOrderItemId: soi.id },
    });
    return { itemId, soiId: soi.id };
  };

  const stockAt = async (code: string, itemId: bigint) =>
    (
      await h.prisma.locationStock.findFirst({
        where: { locationId: BigInt(loc(code).id), productionInvoiceItemId: itemId },
      })
    )?.qty ?? 0;
  const openingPacked = (itemId: bigint) =>
    h.prisma.packagingRecord
      .aggregate({
        where: { productionInvoiceItemId: itemId, isOpening: true },
        _sum: { boxesPacked: true },
      })
      .then((r) => r._sum.boxesPacked ?? 0);

  it('(a) đếm có lệnh: vào ô, phần vượt "chưa cất ô" ghi đóng gói đầu kỳ; vượt số lệnh bị chặn', async () => {
    const l1 = await newLenh(10);
    // Hàng đóng trong phần mềm nhưng chưa có ô: 3 bộ.
    await h.prisma.packagingRecord.create({
      data: { productionInvoiceItemId: l1.itemId, boxesPacked: 3, packedById: w.admin },
    });
    const r = await svc.count(
      {
        locationToken: loc('Q-01-01').qrToken,
        mfgProductId: w.mfgProductId.toString(),
        qty: 5,
        itemId: l1.itemId.toString(),
      },
      keeper,
      key('c1'),
    );
    expect(r.replay).toBe(false);
    expect(await stockAt('Q-01-01', l1.itemId)).toBe(5);
    expect(await openingPacked(l1.itemId)).toBe(2); // 3 bộ "chưa cất ô" dùng trước, 2 bộ ghi đầu kỳ
    // Còn chỗ 10 - 5 = 5: đếm 6 bị chặn.
    expect(
      msg(
        await err(
          svc.count(
            {
              locationToken: loc('Q-01-01').qrToken,
              mfgProductId: w.mfgProductId.toString(),
              qty: 6,
              itemId: l1.itemId.toString(),
            },
            keeper,
            key('c2'),
          ),
        ),
      ),
    ).toMatch(/chỉ nhận thêm được 5 bộ/);
    const ov = await svc.overview(tp.code);
    expect(ov.enabled && ov.lines[0]).toMatchObject({
      qty: 5,
      openingPackedQty: 2,
      unassigned: false,
    });
  });

  it('(b)-(d) "chưa rõ PO": báo Sales, chưa gán không lấy được; gán nhiều PO; sửa gán', async () => {
    const before = h.emitCalls().length;
    await svc.count(
      { locationToken: loc('Q-01-02').qrToken, mfgProductId: w.mfgProductId.toString(), qty: 6 },
      keeper,
      key('u1'),
    );
    const un = await h.prisma.fgUnassignedStock.findFirstOrThrow({
      where: { locationId: BigInt(loc('Q-01-02').id) },
    });
    expect(un.qty).toBe(6);
    const sent = h
      .emitCalls()
      .slice(before)
      .filter((c) => c.type === 'FG_UNASSIGNED_STOCK');
    expect(sent).toHaveLength(1);
    expect(sent[0].options.params).toMatchObject({ qty: 6, ownerIds: [owner.id] });

    const la = await newLenh(4);
    const lb = await newLenh(5);
    // (1a) chưa gán: booking của lệnh la lấy ở ô Q-01-02 không được.
    const b = await h.prisma.booking.create({
      data: {
        bookingNo: w.code(`BK${(seq += 1)}`),
        customerId,
        pod: 'LA',
        warehouseCode: tp.code,
        status: BookingStatus.CONFIRMED,
        createdById: w.admin,
        confirmedAt: new Date(),
        confirmedById: w.admin,
        lines: {
          create: [{ productionInvoiceItemId: la.itemId, salesOrderItemId: la.soiId, qty: 4 }],
        },
      },
      include: { lines: true },
    });
    bookingIds.push(b.id);
    const c = await load.createContainer(b.id.toString(), {}, w.admin, tp.code);
    const pick = (qty: number) =>
      load.pick(
        b.id.toString(),
        {
          containerId: c.id,
          bookingLineId: b.lines[0].id.toString(),
          locationToken: loc('Q-01-02').qrToken,
          qty,
        },
        w.admin,
        tp.code,
        key('pk'),
      );
    expect(msg(await err(pick(2)))).toMatch(/không có hàng/);

    // (3b) Sales không phụ trách khách bị chặn.
    const parts = [
      { salesOrderItemId: la.soiId.toString(), qty: 4 },
      { salesOrderItemId: lb.soiId.toString(), qty: 2 },
    ];
    expect(
      msg(await err(svc.assign({ unassignedId: un.id.toString(), parts }, otherSales, key('a0')))),
    ).toMatch(/Sales phụ trách khác/);
    // (2b) Sales phụ trách gán 1 ô cho 2 PO; gửi lại cùng khoá không gán 2 lần.
    const k = key('a1');
    expect(await svc.assign({ unassignedId: un.id.toString(), parts }, owner, k)).toEqual({
      replay: false,
    });
    expect(await svc.assign({ unassignedId: un.id.toString(), parts }, owner, k)).toEqual({
      replay: true,
    });
    expect(await h.prisma.fgUnassignedStock.count({ where: { id: un.id } })).toBe(0);
    expect(await stockAt('Q-01-02', la.itemId)).toBe(4);
    expect(await stockAt('Q-01-02', lb.itemId)).toBe(2);
    expect(await openingPacked(la.itemId)).toBe(4);
    expect(await openingPacked(lb.itemId)).toBe(2);

    // Sau gán: lấy cho booking được.
    await pick(2);
    const list = await svc.listForSales(owner);
    const rec = list.enabled ? list.recent.filter((x) => !x.revertedAt) : [];
    const ra = rec.find((x) => x.qty === 4)!;
    const rb = rec.find((x) => x.qty === 2)!;
    expect(ra.canRevert).toBe(false); // 2/4 bộ đã vào cont
    expect(rb.canRevert).toBe(true);
    expect(rb.lenhCode).toBeTruthy(); // 03/12: dòng đã gán kèm số lệnh
    expect(ra.lenhCode).not.toBe(rb.lenhCode);
    expect(msg(await err(svc.revert(ra.id, owner)))).toMatch(/chỉ còn 2 bộ|load cont/);
    // (5b) hàng còn nguyên ở ô: trả về "chưa rõ PO", bỏ phần đóng gói đầu kỳ.
    expect(msg(await err(svc.revert(rb.id, otherSales)))).toMatch(/Sales phụ trách khác/);
    const beforeRevert = h.emitCalls().length;
    await svc.revert(rb.id, owner);
    // 03/12: sửa gán xong báo lại Sales hàng chưa rõ PO ở ô.
    const again = h
      .emitCalls()
      .slice(beforeRevert)
      .filter((x) => x.type === 'FG_UNASSIGNED_STOCK');
    expect(again).toHaveLength(1);
    expect(again[0].options.params).toMatchObject({ qty: 2, locationCode: 'Q-01-02' });
    expect(await stockAt('Q-01-02', lb.itemId)).toBe(0);
    expect(await openingPacked(lb.itemId)).toBe(0);
    const back = await h.prisma.fgUnassignedStock.findFirstOrThrow({
      where: { locationId: BigInt(loc('Q-01-02').id) },
    });
    expect(back.qty).toBe(2);
    expect(msg(await err(svc.revert(rb.id, owner)))).toMatch(/đã được trả về/);
  });

  it('(e) chốt đầu kỳ khoá nhập; Admin mở lại', async () => {
    await svc.close(tp.code, undefined, keeper);
    expect(
      msg(
        await err(
          svc.count(
            {
              locationToken: loc('Q-01-03').qrToken,
              mfgProductId: w.mfgProductId.toString(),
              qty: 1,
            },
            keeper,
            key('x1'),
          ),
        ),
      ),
    ).toMatch(/đã chốt đầu kỳ/);
    await svc.reopen(tp.code);
    await svc.count(
      { locationToken: loc('Q-01-03').qrToken, mfgProductId: w.mfgProductId.toString(), qty: 1 },
      keeper,
      key('x2'),
    );
    const ov = await svc.overview(tp.code);
    expect(ov.enabled && ov.closedAt).toBeNull();
    expect(ov.enabled && ov.unassigned.find((u) => u.locationCode === 'Q-01-03')?.qty).toBe(1);
  });

  it('(f) chuyển hàng "chưa rõ PO" sang ô khác: chặn vượt / trùng ô, gửi lại không chuyển đôi, ô mới báo Sales', async () => {
    const un = (code: string) =>
      h.prisma.fgUnassignedStock
        .findFirst({ where: { locationId: BigInt(loc(code).id), mfgProductId: w.mfgProductId } })
        .then((r) => r?.qty ?? 0);
    const sku = w.mfgProductId.toString();
    expect(await un('Q-01-02')).toBe(2);
    expect(await un('Q-01-03')).toBe(1);
    const mv = (fromCode: string, toCode: string, qty: number, k: string) =>
      svc.moveUnassigned(
        { fromToken: loc(fromCode).qrToken, toToken: loc(toCode).qrToken, mfgProductId: sku, qty },
        keeper,
        k,
      );
    expect(msg(await err(mv('Q-01-02', 'Q-01-03', 3, key('m0'))))).toMatch(/chỉ có 2 bộ/);
    expect(msg(await err(mv('Q-01-02', 'Q-01-02', 1, key('m0b'))))).toMatch(/trùng nhau/);
    // Ô đến đã có hàng chưa rõ PO cùng SKU: cộng dồn, không báo lại.
    const before = h.emitCalls().length;
    const k1 = key('m1');
    expect((await mv('Q-01-02', 'Q-01-03', 1, k1)).replay).toBe(false);
    expect((await mv('Q-01-02', 'Q-01-03', 1, k1)).replay).toBe(true);
    expect(await un('Q-01-02')).toBe(1);
    expect(await un('Q-01-03')).toBe(2);
    expect(
      h
        .emitCalls()
        .slice(before)
        .filter((x) => x.type === 'FG_UNASSIGNED_STOCK'),
    ).toHaveLength(0);
    // Ô đến chưa có: báo Sales theo ô mới; ô đi hết hàng thì xoá dòng.
    await mv('Q-01-02', 'Q-01-01', 1, key('m2'));
    expect(await un('Q-01-02')).toBe(0);
    expect(await un('Q-01-01')).toBe(1);
    const sent = h
      .emitCalls()
      .slice(before)
      .filter((x) => x.type === 'FG_UNASSIGNED_STOCK');
    expect(sent).toHaveLength(1);
    expect(sent[0].options.params).toMatchObject({ qty: 1, locationCode: 'Q-01-01' });
    // Quét ô thấy hàng chưa rõ PO (để chọn ở màn Chuyển ô).
    const look = await vtk.lookupByToken(loc('Q-01-01').qrToken, tp.code);
    expect(look.enabled && look.location.unassigned).toEqual([
      expect.objectContaining({ mfgProductId: sku, qty: 1 }),
    ]);
    expect(
      await h.prisma.fgUnassignedMove.count({ where: { toLocationId: BigInt(loc('Q-01-01').id) } }),
    ).toBe(1);
    const hist = await vtk.movements({}, tp.code);
    expect(
      hist.enabled && hist.movements.filter((m) => m.kindLabel === 'Chuyển ô (chưa rõ PO)'),
    ).toHaveLength(2);
  });
});
