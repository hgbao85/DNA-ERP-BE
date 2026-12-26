import { ProductionOrdersService } from '../../src/modules/production-orders/production-orders.service';
import { StockReservationsService } from '../../src/modules/stock/stock-reservations.service';
import { LoiC } from './loi-c.fixture';
import { P1Harness, P1World, createHarness, raceWith, rowLockSql } from './p1-kcs.fixture';
import { SoLe } from './so-le-hang-dem.fixture';

/**
 * 26/12/2026: Kho nhận hàng của lệnh đã Kết thúc thì hàng vào tồn chung, không giữ cho lệnh đó nữa.
 * Service thật trên Postgres TEST; dữ liệu tự dựng (hậu tố riêng), tự dọn.
 */
jest.setTimeout(120_000);

const tag = `nkt-${Date.now()}`;

describe('Nhận hàng của lệnh đã Kết thúc (service + Postgres thật)', () => {
  let h: P1Harness;
  let w: P1World;
  let L: LoiC;
  let S: SoLe;

  beforeAll(async () => {
    h = await createHarness();
    w = new P1World(h, tag);
    await w.init();
    L = new LoiC(h, w, tag);
    await L.init();
    S = new SoLe(h, w, L, tag);
    await S.ensureConfigRow();
  }, 120_000);

  afterAll(async () => {
    if (S) await S.cleanup();
    if (h) await h.close();
  }, 120_000);

  /** Lệnh 1 SKU có 1 dòng mua `qty` đã ký, đang chờ nhận. */
  async function dangChoNhan(t: string, qty: number) {
    const mat = await L.mkMaterial(t, 'Kg');
    const itemId = await S.mkLine(mat, qty);
    await S.approve(await S.mkOrder((await S.mkSupplier()).id, [itemId]));
    const { proposal, proposalId } = await h.prisma.purchaseProposalItem.findUniqueOrThrow({
      where: { id: itemId },
      select: { proposalId: true, proposal: { select: { productionInvoiceId: true } } },
    });
    const piId = proposal.productionInvoiceId!;
    const order = await h.prisma.productionOrder.findFirstOrThrow({
      where: { productionInvoiceItem: { productionInvoiceId: piId } },
    });
    return { materialId: mat.id, itemId, proposalId, piId, orderId: order.id };
  }

  const finish = (orderId: bigint) =>
    h.moduleRef.get(ProductionOrdersService, { strict: false }).finishFloor(orderId.toString());

  /** Tồn thật, phần đang giữ và phần lệnh khác dùng được. */
  async function ton(materialId: bigint) {
    const quants = await h.prisma.stockQuant.findMany({
      where: { materialId, warehouseId: L.wsX.phoiWhId },
    });
    const holds = await h.prisma.stockReservation.findMany({
      where: { materialId, status: 'ACTIVE' },
    });
    const stock = quants.reduce((s, q) => s + q.qty.toNumber(), 0);
    const free = await h.moduleRef
      .get(StockReservationsService, { strict: false })
      .getAvailableQty(undefined, L.wsX.phoiWhId, materialId, stock);
    return {
      stock,
      held: holds.reduce((s, r) => s + r.quantity.toNumber() - r.consumedQty.toNumber(), 0),
      free,
    };
  }

  it('lệnh đang làm: phần cần vẫn giữ cho lệnh', async () => {
    const x = await dangChoNhan('DL', 10);
    await S.receiveGroup([x.itemId], 10);
    expect(await ton(x.materialId)).toEqual({ stock: 10, held: 10, free: 0 });
  });

  it('nhận 1 phần, Kết thúc, nhận nốt: cả hai phần đều vào tồn chung, dòng mua vẫn đủ', async () => {
    const x = await dangChoNhan('NP', 10);
    await S.receiveGroup([x.itemId], 4);
    expect(await ton(x.materialId)).toEqual({ stock: 4, held: 4, free: 0 });

    await finish(x.orderId);
    await S.receiveGroup([x.itemId], 6);

    expect(await ton(x.materialId)).toEqual({ stock: 10, held: 0, free: 10 });
    expect(await S.row(x.itemId)).toMatchObject({ status: 'PURCHASED', receivedQty: 10 });
  });

  it('bấm Kết thúc đúng lúc Kho đang nhận (đã giữ, chưa ghi xong): không còn giữ gì', async () => {
    const x = await dangChoNhan('DLK', 10);
    const slip = await raceWith(
      h.prisma,
      [rowLockSql('purchase_proposals', x.proposalId)],
      [() => S.receiveGroup([x.itemId], 10), () => finish(x.orderId)],
      { ordered: true, minWaiting: 1 },
    );

    expect(slip.map((o) => o.ok)).toEqual([true, true]);
    // Lượt nhận bị chặn sau bước giữ, Kết thúc chạy xong trước khi lượt nhận ghi.
    expect(slip.map((o) => o.doneBeforeRelease)).toEqual([false, true]);
    expect(await ton(x.materialId)).toEqual({ stock: 10, held: 0, free: 10 });
  });
});
