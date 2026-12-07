import {
  ProductionOrderFloorStage,
  PurchaseProposalStatus,
  StockLedgerRefType,
  StockReservationRefType,
} from '../../src/generated/prisma/client';
import { ProductionOrdersService } from '../../src/modules/production-orders/production-orders.service';
import { LoiC, vnNoon } from './loi-c.fixture';
import { P1Harness, P1World, createHarness } from './p1-kcs.fixture';

/**
 * Lỗi C phần 1 (07/12/2026) - hộp nhắc khi QLSX bấm "Bắt đầu" sớm (AC38-AC40) trên Postgres TEST thật.
 * `ProductionOrdersService.floorStartCheck(orderId, now)` (chỉ đọc): warn = lệnh PENDING + có PHOI_START + (PHOI_START - hôm nay theo ngày VN) >= 4.
 * Nội dung chỉ SẮT CÂY: (a) loại sắt lệnh này còn chờ về mà ô tồn đang giữ cho lệnh khác; (b) lệnh này đang giữ sắt mà lệnh có
 * PHOI_START sớm hơn còn chờ về. Chốt, pat không xuất hiện. "Vẫn bắt đầu" = floor-start như cũ (không chặn).
 */
describe('Lỗi C - hộp nhắc Bắt đầu sớm (integration, real Postgres)', () => {
  let h: P1Harness;
  let w: P1World;
  let L: LoiC;
  let orders: ProductionOrdersService;
  const tag = `lch-${Date.now()}`;
  /** 01/12/2026 10:00 giờ VN */
  const NOW = new Date('2026-12-01T03:00:00Z');
  const BAR_MM = 6000;
  let revNo = 60_000 + Math.floor(Math.random() * 1000);
  let lsxSeq = 0;

  beforeAll(async () => {
    h = await createHarness({ realEmit: true });
    w = new P1World(h, tag);
    await w.init();
    L = new LoiC(h, w, tag);
    await L.init();
    orders = h.moduleRef.get(ProductionOrdersService, { strict: false });
  }, 120_000);

  afterAll(async () => {
    if (!h) return;
    if (L) await L.cleanup();
    await h.close();
  }, 120_000);

  /** Ô sắt hộp 20x20 cây 6000 của xưởng X. */
  const mkBox = async (t: string) => {
    const m = await L.mkMaterial(`${t}-HOP`, 'cay');
    const spec = await h.prisma.segmentSpec.create({
      data: { materialId: m.id, cutLengthMm: 1000 },
    });
    w.ids.specs.push(spec.id);
    return { materialId: m.id, code: m.code, name: m.name, specId: spec.id };
  };

  /** Lệnh 1 SKU dùng ô sắt `box` (qua BOM), đã duyệt; PHOI_START `phoiStart` (bỏ trống = không có mốc). */
  const mkOrder = async (
    box: { specId: bigint },
    o: { phoiStart?: string; stage?: ProductionOrderFloorStage; lsx?: string } = {},
  ) => {
    revNo += 1;
    const rev = await w.makeBomRevision(revNo, [{ specId: box.specId, steps: [] }]);
    const world = await w.newInvoice({
      quantities: [100],
      workshopId: L.wsX.id,
      floorStage: o.stage ?? ProductionOrderFloorStage.PENDING,
      bomRevisionIds: [rev],
    });
    lsxSeq += 1;
    await h.prisma.productionInvoiceItem.update({
      where: { id: world.itemIds[0] },
      data: {
        prodApprovalStatus: 'APPROVED',
        ...(o.lsx ? { lsxCode: `${o.lsx}${lsxSeq}` } : {}),
      },
    });
    if (o.phoiStart) {
      await h.prisma.productionInvoiceItemStage.create({
        data: {
          productionInvoiceItemId: world.itemIds[0],
          stageType: 'PHOI_START',
          deadline: vnNoon(o.phoiStart),
        },
      });
    }
    return world;
  };

  const hold = (box: { materialId: bigint }, piId: bigint, qty: number, n: string) =>
    h.prisma.stockReservation.create({
      data: {
        warehouseId: L.wsX.phoiWhId,
        materialId: box.materialId,
        productionInvoiceId: piId,
        quantity: qty,
        refType: StockReservationRefType.PRODUCTION_INVOICE,
        refId: piId.toString(),
        idempotencyKey: `${tag}-hold-${n}-${piId}`,
        stockLengthMm: BAR_MM,
        spec: '',
      },
    });

  /** Dòng mua chưa nhận (chờ về) của lệnh `piId`. */
  const waiting = async (box: { materialId: bigint }, piId: bigint, qty: number) => {
    const proposal = await h.prisma.purchaseProposal.create({
      data: {
        productionInvoiceId: piId,
        warehouseCode: L.wsX.phoiWhCode,
        status: PurchaseProposalStatus.PURCHASING,
      },
    });
    await h.prisma.purchaseProposalItem.create({
      data: {
        proposalId: proposal.id,
        materialId: box.materialId,
        buyQty: qty,
        stockLengthMm: BAR_MM,
        status: PurchaseProposalStatus.PURCHASING,
      },
    });
  };

  const stockBox = (box: { materialId: bigint }, qty: number) =>
    h.ledger.postEntry({
      fromWarehouseId: w.supplierWhId,
      toWarehouseId: L.wsX.phoiWhId,
      materialId: box.materialId,
      qty,
      refType: StockLedgerRefType.OPENING_BALANCE,
      refId: `${tag}-box-${box.materialId}`,
      idempotencyKey: `${tag}-box-${box.materialId}`,
      stockLengthMm: BAR_MM,
    });

  const check = (orderId: bigint, now: Date = NOW) =>
    orders.floorStartCheck(orderId.toString(), now);

  it('AC38: SKU PENDING, PHOI_START = hôm nay + 4 -> warn, sớm 4 ngày, kèm ngày kế hoạch', async () => {
    const box = await mkBox('H38');
    const o = await mkOrder(box, { phoiStart: '2026-12-05' });

    const r = await check(o.orderIds[0]);

    expect({ warn: r.warn, daysEarly: r.daysEarly, phoiStart: r.phoiStart }).toEqual({
      warn: true,
      daysEarly: 4,
      phoiStart: '2026-12-05',
    });
  });

  it('AC38 (4b-19): sớm 10 ngày -> hộp ghi đúng số ngày (10)', async () => {
    const box = await mkBox('H38B');
    const o = await mkOrder(box, { phoiStart: '2026-12-11' });

    const r = await check(o.orderIds[0]);

    expect({ warn: r.warn, daysEarly: r.daysEarly }).toEqual({ warn: true, daysEarly: 10 });
  });

  it('AC38: ngày VN, không phải UTC: 17:30 UTC (00:30 VN ngày 02/12) và PHOI_START 06/12 -> sớm 4 ngày, warn', async () => {
    const box = await mkBox('H38C');
    const o = await mkOrder(box, { phoiStart: '2026-12-06' });

    const r = await check(o.orderIds[0], new Date('2026-12-01T17:30:00Z'));

    expect({ warn: r.warn, daysEarly: r.daysEarly }).toEqual({ warn: true, daysEarly: 4 });
  });

  it('AC39: PHOI_START = hôm nay + 3 / không có PHOI_START / lệnh đang ACTIVE / PAUSED ("Tiếp tục") -> không warn, hộp rỗng', async () => {
    const box = await mkBox('H39');
    const ba = await mkOrder(box, { phoiStart: '2026-12-04' });
    const khong = await mkOrder(box);
    const active = await mkOrder(box, {
      phoiStart: '2026-12-10',
      stage: ProductionOrderFloorStage.ACTIVE,
    });
    const paused = await mkOrder(box, {
      phoiStart: '2026-12-10',
      stage: ProductionOrderFloorStage.PAUSED,
    });

    const r = await Promise.all([ba, khong, active, paused].map((o) => check(o.orderIds[0])));

    expect(r.map((x) => ({ warn: x.warn, steel: x.steel, earlier: x.heldForEarlier }))).toEqual(
      [0, 1, 2, 3].map(() => ({ warn: false, steel: [], earlier: [] })),
    );
    expect(r[1].phoiStart).toBeNull();
    expect(r[1].daysEarly).toBeNull();
  });

  it('AC40: lệnh này chờ về 25 cây sắt hộp, ô có 40 cây giữ cho lệnh A (cần từ 10/12) -> hộp có dòng sắt: chờ 25, A giữ 40, cần từ 2026-12-10', async () => {
    const box = await mkBox('H40');
    await stockBox(box, 50);
    const a = await mkOrder(box, {
      phoiStart: '2026-12-10',
      stage: ProductionOrderFloorStage.ACTIVE,
      lsx: 'LCHA',
    });
    await hold(box, a.piId, 40, 'a');
    const b = await mkOrder(box, { phoiStart: '2026-12-05' });
    await waiting(box, b.piId, 25);

    const r = await check(b.orderIds[0]);

    expect(r.warn).toBe(true);
    expect(r.steel).toHaveLength(1);
    expect(r.steel[0]).toMatchObject({
      materialCode: box.code,
      stockLengthMm: BAR_MM,
      waitingQty: 25,
    });
    expect(r.steel[0].heldFor).toHaveLength(1);
    expect(r.steel[0].heldFor[0].qty).toBe(40);
    expect(r.steel[0].heldFor[0].needDay).toBe('2026-12-10');
    expect(r.steel[0].heldFor[0].lenhCode).toContain('LCHA');
  });

  it('AC40: lệnh này đang giữ sắt mà lệnh D có PHOI_START sớm hơn còn chờ về -> hộp có dòng nêu lệnh D (chiều ngược)', async () => {
    const box = await mkBox('H40B');
    await stockBox(box, 50);
    const d = await mkOrder(box, {
      phoiStart: '2026-12-03',
      stage: ProductionOrderFloorStage.ACTIVE,
      lsx: 'LCHD',
    });
    await waiting(box, d.piId, 10);
    const b = await mkOrder(box, { phoiStart: '2026-12-08' });
    await hold(box, b.piId, 15, 'b');

    const r = await check(b.orderIds[0]);

    expect(r.warn).toBe(true);
    expect(r.heldForEarlier).toHaveLength(1);
    expect(r.heldForEarlier[0]).toMatchObject({
      materialCode: box.code,
      stockLengthMm: BAR_MM,
      heldQty: 15,
      waitingQty: 10,
      phoiStart: '2026-12-03',
    });
    expect(r.heldForEarlier[0].lenhCode).toContain('LCHD');
  });

  it('AC40: chốt, pat KHÔNG xuất hiện trong hộp (lệnh có chốt thiếu vẫn chỉ hiện sắt cây)', async () => {
    const box = await mkBox('H40C');
    await stockBox(box, 50);
    const chot = await L.mkRecipe('H40CH', { ppb: 1 });
    const a = await mkOrder(box, {
      phoiStart: '2026-12-10',
      stage: ProductionOrderFloorStage.ACTIVE,
      lsx: 'LCHE',
    });
    await hold(box, a.piId, 40, 'c');
    const b = await mkOrder(box, { phoiStart: '2026-12-05' });
    await waiting(box, b.piId, 25);
    // chốt thiếu: lệnh b dùng chốt tồn chung, tồn 0
    const pieceBomRev = await h.prisma.productionOrder.findUniqueOrThrow({
      where: { id: b.orderIds[0] },
      select: { bomRevisionId: true },
    });
    await h.prisma.pieceMaterialItem.create({
      data: {
        bomRevisionId: pieceBomRev.bomRevisionId,
        mfgProductId: w.mfgProductId,
        pieceId: w.pieceCut,
        materialId: chot.outputId,
        qtyPerPiece: 1,
      },
    });

    const r = await check(b.orderIds[0]);

    const text = JSON.stringify([r.steel, r.heldForEarlier]);
    expect(r.steel).toHaveLength(1);
    expect(text).not.toContain(chot.outputCode);
    expect(text).not.toContain(chot.inputCode);
  });

  it('"Vẫn bắt đầu": floor-start sau hộp nhắc vẫn chuyển ACTIVE như cũ (không chặn), và kiểm tra không đổi dữ liệu', async () => {
    const box = await mkBox('H40D');
    const b = await mkOrder(box, { phoiStart: '2026-12-05' });
    const before = await h.prisma.productionOrder.findUniqueOrThrow({
      where: { id: b.orderIds[0] },
    });

    const r = await check(b.orderIds[0]);
    const mid = await h.prisma.productionOrder.findUniqueOrThrow({ where: { id: b.orderIds[0] } });
    await orders.startFloor(b.orderIds[0].toString(), w.admin);
    const after = await h.prisma.productionOrder.findUniqueOrThrow({
      where: { id: b.orderIds[0] },
    });

    expect(r.warn).toBe(true);
    expect([before.floorStage, mid.floorStage, after.floorStage]).toEqual([
      ProductionOrderFloorStage.PENDING,
      ProductionOrderFloorStage.PENDING,
      ProductionOrderFloorStage.ACTIVE,
    ]);
  });
});
