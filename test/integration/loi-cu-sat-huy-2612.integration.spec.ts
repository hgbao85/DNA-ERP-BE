import { HttpException } from '@nestjs/common';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../src/common/constants/roles.constant';
import { lockBusinessKey } from '../../src/common/utils/advisory-lock.util';
import {
  BomRevisionStatus,
  CuttingProposalStatus,
  MfgStage,
  ProductionInvoiceStatus,
  ProductionOrderStatus,
  PurchaseProposalStatus,
  ReservationStatus,
  StockLedgerRefType,
  StockReservationRefType,
} from '../../src/generated/prisma/client';
import { CuttingProposalsService } from '../../src/modules/cutting-proposals/cutting-proposals.service';
import { ConsumableMaterialPurchaseService } from '../../src/modules/production-invoices/consumable-material-purchase.service';
import { OrderCancellationService } from '../../src/modules/production-invoices/order-cancellation/order-cancellation.service';
import { ProductionInvoicesService } from '../../src/modules/production-invoices/production-invoices.service';
import { ProductionOrdersService } from '../../src/modules/production-orders/production-orders.service';
import { PurchaseProposalsService } from '../../src/modules/purchase-proposals/purchase-proposals.service';
import { PurchaseReceiptsService } from '../../src/modules/purchase-proposals/purchase-receipts.service';
import { SupplierOrdersService } from '../../src/modules/purchase-proposals/supplier-orders.service';
import { runCheck } from './data-health-vong3.fixture';
import { P1Harness, P1World, WorkshopRef, createHarness, msg, raceWith } from './p1-kcs.fixture';

/**
 * 26/12/2026 - "các lỗi cũ", phần SẮT CÂY + HUỶ LỆNH (S1, S2, S-MISSED 1/4, D9, S4, S6, H3, H4) trên Postgres TEST thật.
 * Ca "(canh)" xanh cả trước và sau sửa; các ca còn lại đỏ trên code trước sửa. Dựng bằng service thật; phương án cắt DRAFT
 * ghi thẳng DB (không gọi bộ giải). Tự dọn ở afterAll.
 */
jest.setTimeout(120_000);

const BAR_MM = 6000;
const URL_IMG = 'https://res.cloudinary.com/demo/image/upload/phieu.jpg';
const ADMIN_ROLES = ['ADMIN'];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface SteelRef {
  materialId: bigint;
  piId: bigint;
}

describe('Lỗi cũ: sắt cây + huỷ lệnh (integration, real Postgres)', () => {
  let h: P1Harness;
  let w: P1World;
  let cutting: CuttingProposalsService;
  let proposals: PurchaseProposalsService;
  let receipts: PurchaseReceiptsService;
  let orders: SupplierOrdersService;
  let consumable: ConsumableMaterialPurchaseService;
  let cancel: OrderCancellationService;
  let invoices: ProductionInvoicesService;
  let whId: bigint;
  let wsB: WorkshopRef;
  let createdConfig = false;

  const tag = `lcsh-${Date.now()}`;
  let seq = 0;
  let revNo = 10;
  const cuttingIds: bigint[] = [];
  const revIds: bigint[] = [];
  const supplierIds: bigint[] = [];

  beforeAll(async () => {
    h = await createHarness({ realEmit: true });
    w = new P1World(h, tag);
    await w.init();
    const get = <T>(token: new (...args: never[]) => T): T =>
      h.moduleRef.get(token, { strict: false });
    cutting = get(CuttingProposalsService);
    proposals = get(PurchaseProposalsService);
    receipts = get(PurchaseReceiptsService);
    orders = get(SupplierOrdersService);
    consumable = get(ConsumableMaterialPurchaseService);
    cancel = get(OrderCancellationService);
    invoices = get(ProductionInvoicesService);
    const wh = await h.prisma.warehouse.create({
      data: { code: w.code('LC-KHO'), name: 'Kho loi cu' },
    });
    w.ids.warehouses.push(wh.id);
    whId = wh.id;
    wsB = await w.makeWorkshop('B');
    await h.prisma.material.updateMany({
      where: { id: { in: w.ids.materials }, warehouseId: null },
      data: { warehouseId: whId },
    });
    await w.makeUser('adm', { roles: [DEFAULT_ROLES.ADMIN] });
    await w.makeUser('khsx', { roles: [BUSINESS_ROLES.PRODUCTION_PLANNER] });
    if ((await h.prisma.systemConfig.count({ where: { id: 1 } })) === 0) {
      await h.prisma.systemConfig.create({ data: { id: 1, companyName: `Cong ty ${tag}` } });
      createdConfig = true;
    }
  }, 120_000);

  afterAll(async () => {
    if (!h) return;
    const p = h.prisma;
    if (w) {
      const { pis, materials, users } = w.ids;
      const piStr = pis.map(String);
      const ppRows = await p.purchaseProposal.findMany({
        where: { productionInvoiceId: { in: pis } },
        select: { id: true },
      });
      const ppIds = ppRows.map((r) => r.id);
      await p.notification.deleteMany({
        where: {
          OR: [
            { entityType: 'PRODUCTION_INVOICE', entityId: { in: piStr } },
            { entityType: 'PURCHASE_PROPOSAL', entityId: { in: [...ppIds.map(String), ...piStr] } },
            { entityType: 'CUTTING_PROPOSAL', entityId: { in: cuttingIds.map(String) } },
            { recipients: { some: { userId: { in: users } } } },
          ],
        },
      });
      await p.purchaseReceiptLog.deleteMany({ where: { item: { proposalId: { in: ppIds } } } });
      await p.purchaseReceipt.deleteMany({ where: { materialId: { in: materials } } });
      await p.reservedSlipCode.deleteMany({ where: { createdById: { in: users } } });
      await p.purchaseProposalItem.deleteMany({ where: { proposalId: { in: ppIds } } });
      await p.purchaseProposal.deleteMany({ where: { id: { in: ppIds } } });
      await p.supplierOrder.deleteMany({ where: { supplierId: { in: supplierIds } } });
      await p.supplierOrderCounter.deleteMany({ where: { supplierId: { in: supplierIds } } });
      await p.supplier.deleteMany({ where: { id: { in: supplierIds } } });
      await p.productionOrderCancelRequest.deleteMany({
        where: { productionOrder: { productionInvoiceItem: { productionInvoiceId: { in: pis } } } },
      });
      await p.stockReservation.deleteMany({ where: { materialId: { in: materials } } });
      await p.cuttingPlanCoverage.deleteMany({ where: { cuttingProposalId: { in: cuttingIds } } });
      await p.cuttingProposalLine.deleteMany({ where: { cuttingProposalId: { in: cuttingIds } } });
      await p.cuttingProposal.deleteMany({ where: { id: { in: cuttingIds } } });
      await p.consumableBom.deleteMany({ where: { materialId: { in: materials } } });
      await w.cleanup();
    }
    if (createdConfig) await p.systemConfig.deleteMany({ where: { id: 1 } });
    await h.close();
  }, 120_000);

  // ---------------------------------------------------------------------------------------------
  // Dựng dữ liệu
  // ---------------------------------------------------------------------------------------------

  const mkMaterial = async (t: string, unit = 'cay', warehouseId: bigint = whId) => {
    seq += 1;
    const m = await h.prisma.material.create({
      data: { code: w.code(`LC-${t}`), name: `VT ${t}`, unit, warehouseId },
    });
    w.ids.materials.push(m.id);
    return m.id;
  };

  const mkSpec = async (materialId: bigint) => {
    const spec = await h.prisma.segmentSpec.create({ data: { materialId, cutLengthMm: 1000 } });
    w.ids.specs.push(spec.id);
    return spec.id;
  };

  const openStock = async (materialId: bigint, qty: number, toWh: bigint = whId) => {
    seq += 1;
    await h.ledger.postEntry({
      fromWarehouseId: w.supplierWhId,
      toWarehouseId: toWh,
      materialId,
      qty,
      refType: StockLedgerRefType.OPENING_BALANCE,
      refId: `${tag}-${seq}`,
      idempotencyKey: `${tag}-open-${seq}`,
      stockLengthMm: BAR_MM,
    });
  };

  /** 1 PI, 1 SKU có lệnh SX, 1 loại sắt; tồn đầu kỳ `stock` cây 6000. */
  const mkSteelCase = async (
    t: string,
    stock: number,
    opts: { warehouseId?: bigint; workshopId?: bigint } = {},
  ) => {
    const stockWh = opts.warehouseId ?? whId;
    const materialId = await mkMaterial(t, 'cay', stockWh);
    const specId = await mkSpec(materialId);
    revNo += 1;
    const rev = await w.makeBomRevision(revNo, [{ specId, steps: [] }]);
    const world = await w.newInvoice({
      quantities: [100],
      workshopId: opts.workshopId ?? null,
      bomRevisionIds: [rev],
    });
    if (stock > 0) await openStock(materialId, stock, stockWh);
    return { materialId, piId: world.piId, orderIds: world.orderIds, itemIds: world.itemIds };
  };

  /** Phương án DRAFT neo PI (hoặc 1 lệnh SX), mỗi phần tử = 1 dòng cắt; kèm kết quả solver sạch. */
  const draft = async (
    piId: bigint,
    lines: { materialId: bigint; bars: number; lengthMm?: number }[],
    orderId?: bigint,
  ) => {
    const cp = await h.prisma.cuttingProposal.create({
      data: {
        ...(orderId ? { productionOrderId: orderId } : { productionInvoiceId: piId }),
        status: CuttingProposalStatus.DRAFT,
        totalBarsAll: lines.reduce((s, l) => s + l.bars, 0),
        rawResponse: {
          purchase_plan: lines.map((l) => ({ material: l.materialId.toString(), feasible: true })),
        },
        lines: {
          create: lines.map((l) => ({
            materialId: l.materialId,
            feasible: true,
            bestStockLengthMm: l.lengthMm ?? BAR_MM,
            totalBars: l.bars,
            lengthSource: 'fixed',
          })),
        },
      },
    });
    cuttingIds.push(cp.id);
    return cp.id;
  };

  const approve = (id: bigint, lowerSignedOnDrop = false) =>
    cutting.approve(id.toString(), w.admin, lowerSignedOnDrop ? { lowerSignedOnDrop } : {});

  const plan = async (c: SteelRef, bars: number, lower = false, lengthMm?: number) => {
    const id = await draft(c.piId, [{ materialId: c.materialId, bars, lengthMm }]);
    await approve(id, lower);
    return id;
  };

  const itemsOf = (c: SteelRef) =>
    h.prisma.purchaseProposalItem.findMany({
      where: { materialId: c.materialId, proposal: { productionInvoiceId: c.piId } },
      orderBy: { id: 'asc' },
    });

  /** Ảnh các dòng mua để so "chạy lần 2 y nguyên". */
  const snap = async (c: SteelRef) =>
    (await itemsOf(c)).map((i) => ({
      id: i.id.toString(),
      status: i.status,
      buy: i.buyQty.toNumber(),
      order: i.orderQty?.toNumber() ?? null,
      len: i.stockLengthMm,
    }));

  const unsignedOf = async (c: SteelRef) =>
    (await itemsOf(c)).filter((i) => i.status === PurchaseProposalStatus.NEW);
  const unsignedBuy = async (c: SteelRef) =>
    (await unsignedOf(c)).reduce((s, i) => s + i.buyQty.toNumber(), 0);
  const unsignedEffective = async (c: SteelRef) =>
    (await unsignedOf(c)).reduce(
      (s, i) => s + Math.max(i.buyQty.toNumber(), i.orderQty?.toNumber() ?? 0),
      0,
    );
  const row = (id: bigint) => h.prisma.purchaseProposalItem.findUniqueOrThrow({ where: { id } });
  const rowNumbers = async (id: bigint) => {
    const r = await row(id);
    return {
      status: r.status,
      buy: r.buyQty.toNumber(),
      order: r.orderQty?.toNumber() ?? null,
    };
  };

  /** Số còn giữ (ACTIVE) của lệnh cho 1 vật tư. */
  const heldOf = async (c: SteelRef) =>
    (
      await h.prisma.stockReservation.findMany({
        where: {
          materialId: c.materialId,
          productionInvoiceId: c.piId,
          status: ReservationStatus.ACTIVE,
        },
      })
    ).reduce((s, r) => s + r.quantity.toNumber() - r.consumedQty.toNumber(), 0);

  const signAll = async (c: SteelRef) => {
    const items = await unsignedOf(c);
    expect(items.length).toBeGreaterThan(0);
    await proposals.bossApprove(
      items[0].proposalId.toString(),
      w.admin,
      [],
      { approvalFileUrl: URL_IMG },
      items.map((i) => i.id),
    );
    return items;
  };

  const receive = async (itemId: bigint, qty: number) => {
    const slip = await receipts.reserveSlipCode(w.admin);
    seq += 1;
    await receipts.receive(
      {
        slipCode: slip.code,
        itemIds: [itemId.toString()],
        unitRateQty: qty,
        deliveredQty: qty,
        supplierSlipUrls: [URL_IMG],
        receiptSlipUrls: [URL_IMG],
      },
      w.admin,
      `${tag}-rcv-${seq}`,
      null,
    );
  };

  /** Thêm thẳng 1 dòng mua vào đề xuất của dòng `like`. */
  const addLine = async (
    like: { proposalId: bigint; materialId: bigint },
    data: { buyQty: number; orderQty?: number; status?: PurchaseProposalStatus },
  ) =>
    (
      await h.prisma.purchaseProposalItem.create({
        data: {
          proposalId: like.proposalId,
          materialId: like.materialId,
          stockLengthMm: BAR_MM,
          ...data,
        },
      })
    ).id;

  const openNotices = (dedupeKey: string) =>
    h.prisma.notificationRecipient.count({
      where: { resolvedAt: null, notification: { dedupeKey } },
    });

  const statusOfPlan = async (id: bigint) =>
    (await h.prisma.cuttingProposal.findUniqueOrThrow({ where: { id } })).status;

  // ---------------------------------------------------------------------------------------------
  // S1 / S2 / D9
  // ---------------------------------------------------------------------------------------------
  describe('S1 / S2 / D9: số trên dòng mua sắt cây', () => {
    it('S1: đã ký cần 40 đặt 50, lệnh cần 48 -> cần mua 48, số đặt 50, nhận đủ giữ 48; duyệt lại y nguyên', async () => {
      const c = await mkSteelCase('S1', 0);
      await plan(c, 40);
      const [a] = await signAll(c);
      await h.prisma.purchaseProposalItem.update({ where: { id: a.id }, data: { orderQty: 50 } });

      await plan(c, 48);
      const first = await snap(c);
      await plan(c, 48);

      expect(await snap(c)).toEqual(first);
      expect(await rowNumbers(a.id)).toEqual({ status: 'PURCHASING', buy: 48, order: 50 });
      expect(await unsignedBuy(c)).toBe(0);
      await receive(a.id, 50);
      expect(await heldOf(c)).toBe(48);
    });

    it('S2a: 2 dòng chưa ký 40 + 60, nhu cầu còn 30 -> tổng chưa ký 30; duyệt lại y nguyên', async () => {
      const c = await mkSteelCase('S2a', 0);
      await plan(c, 40);
      const [a] = await itemsOf(c);
      await addLine(a, { buyQty: 60 });

      await plan(c, 30);
      const first = await snap(c);
      await plan(c, 30);

      expect(await snap(c)).toEqual(first);
      expect(await unsignedBuy(c)).toBe(30);
      expect(await unsignedEffective(c)).toBe(30);
    });

    it('S2b: 40 + 60 (đặt 80), cần 110 -> tổng cần mua 110, ký và nhận đủ thì giữ 110; duyệt lại y nguyên', async () => {
      const c = await mkSteelCase('S2b', 0);
      await plan(c, 40);
      const [a] = await itemsOf(c);
      await addLine(a, { buyQty: 60, orderQty: 80 });

      await plan(c, 110);
      const first = await snap(c);
      await plan(c, 110);

      expect(await snap(c)).toEqual(first);
      expect({ need: await unsignedBuy(c), effective: await unsignedEffective(c) }).toEqual({
        need: 110,
        effective: 110,
      });
      for (const it of await signAll(c)) {
        await receive(it.id, Math.max(it.buyQty.toNumber(), it.orderQty?.toNumber() ?? 0));
      }
      expect(await heldOf(c)).toBe(110);
    });

    it('S2c: ký 100, nhận 40, thêm 20, đóng phần thiếu, huỷ còn cần 30 -> tổng chưa ký 30; duyệt lại y nguyên', async () => {
      const c = await mkSteelCase('S2c', 0);
      await plan(c, 100);
      const [a] = await itemsOf(c);
      const supplier = await h.prisma.supplier.create({ data: { name: `NCC ${tag}` } });
      supplierIds.push(supplier.id);
      const order = await orders.create(
        { supplierId: supplier.id.toString(), itemIds: [a.id.toString()] },
        w.admin,
        ADMIN_ROLES,
      );
      await orders.approve(order.id, URL_IMG, w.admin, ADMIN_ROLES);
      await receive(a.id, 40);
      await plan(c, 120);
      await orders.closeShortage(order.id, [a.id.toString()], 'NCC het hang', w.admin, ADMIN_ROLES);
      expect(await unsignedBuy(c)).toBe(80);

      await plan(c, 70, true);
      const first = await snap(c);
      await plan(c, 70, true);

      expect(await snap(c)).toEqual(first);
      expect(await unsignedBuy(c)).toBe(30);
    });

    it('S2d: phương án đổi cỡ cây 6000 -> 5850 thì mọi dòng chưa ký còn số đều đổi cỡ', async () => {
      const c = await mkSteelCase('S2d', 0);
      await plan(c, 40);
      const [a] = await itemsOf(c);
      await addLine(a, { buyQty: 60 });

      await plan(c, 100, false, 5850);
      const first = await snap(c);
      await plan(c, 100, false, 5850);

      expect(await snap(c)).toEqual(first);
      expect((await unsignedOf(c)).map((i) => [i.buyQty.toNumber(), i.stockLengthMm])).toEqual([
        [40, 5850],
        [60, 5850],
      ]);
    });

    it('S2e: phải mua 0, dòng NEW cần 0 còn số mua thì đóng ngay lượt đầu; duyệt lại y nguyên', async () => {
      const c = await mkSteelCase('S2e', 0);
      await plan(c, 40);
      const [a] = await itemsOf(c);
      const zero = await addLine(a, { buyQty: 0, orderQty: 22 });
      await openStock(c.materialId, 100);

      await plan(c, 40);
      const first = await snap(c);
      await plan(c, 40);

      // Đề xuất đã đóng hết thì lượt sau được ghi thêm dòng "đủ tồn" (cần 0, đã đóng) - các dòng cũ phải y nguyên.
      const after = await snap(c);
      expect(after.slice(0, first.length)).toEqual(first);
      expect(
        after.slice(first.length).filter((l) => l.status !== 'PURCHASED' || l.buy > 0),
      ).toEqual([]);
      expect(await rowNumbers(zero)).toEqual({ status: 'PURCHASED', buy: 0, order: null });
      expect(await unsignedOf(c)).toEqual([]);
    });

    it('D9: dòng 1 (cần 50, đặt 100) nhận 80, dòng 2 ký 50, còn cần 100 -> dòng 2 hạ còn 20', async () => {
      const c = await mkSteelCase('D9', 0);
      await plan(c, 50);
      const [a] = await signAll(c);
      await h.prisma.purchaseProposalItem.update({ where: { id: a.id }, data: { orderQty: 100 } });
      await receive(a.id, 80);
      const b = await addLine(a, { buyQty: 50, status: PurchaseProposalStatus.PURCHASING });

      await plan(c, 100, true);
      const first = await snap(c);
      await plan(c, 100, true);

      expect(await snap(c)).toEqual(first);
      expect((await row(b)).buyQty.toNumber()).toBe(20);
      expect((await row(a.id)).buyQty.toNumber()).toBe(50);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // S-MISSED 1: loại sắt chỉ SKU bị huỷ dùng
  // ---------------------------------------------------------------------------------------------
  describe('S-MISSED 1: loại sắt phương án mới không còn dùng', () => {
    const mkTwoSteel = async (t: string) => {
      const x = await mkSteelCase(`${t}X`, 0);
      const y: SteelRef = { materialId: await mkMaterial(`${t}Y`), piId: x.piId };
      await openStock(y.materialId, 10);
      const first = await draft(x.piId, [
        { materialId: x.materialId, bars: 40 },
        { materialId: y.materialId, bars: 60 },
      ]);
      await approve(first);
      expect(await heldOf(y)).toBe(10);
      return { x, y };
    };

    it('dòng chưa ký của loại sắt bỏ -> đóng, giữ chỗ nhả, dòng loại sắt còn dùng giữ nguyên; duyệt lại y nguyên', async () => {
      const { x, y } = await mkTwoSteel('M1a');

      await plan(x, 40, true);
      const first = await snap(y);
      await plan(x, 40, true);

      expect(await snap(y)).toEqual(first);
      expect((await itemsOf(y)).map((i) => [i.status, i.buyQty.toNumber()])).toEqual([
        ['PURCHASED', 0],
      ]);
      expect(await heldOf(y)).toBe(0);
      expect(await unsignedBuy(x)).toBe(40);
    });

    it('dòng đã ký nhận 20 của loại sắt bỏ -> cần mua hạ về 20, số đã ký giữ, giữ chỗ nhả', async () => {
      const { x, y } = await mkTwoSteel('M1b');
      const [signed] = await signAll(y);
      await receive(signed.id, 20);

      await plan(x, 40, true);
      const first = await snap(y);
      await plan(x, 40, true);

      expect(await snap(y)).toEqual(first);
      expect(await rowNumbers(signed.id)).toEqual({ status: 'PURCHASING', buy: 20, order: 50 });
      expect(await heldOf(y)).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // S4 / S-MISSED 4: huỷ SKU của lệnh gộp, phương án tính lại chạy nền
  // ---------------------------------------------------------------------------------------------
  describe('S4 / S-MISSED 4: huỷ SKU lệnh gộp', () => {
    /** 2 SKU (sắt 40 + 60, tồn 10; tiêu hao 50 + 30), đã ký cả 2 dòng mua; huỷ SKU 2, giữ lại bước chạy sau khi tính xong. */
    const cancelMerged = async (t: string) => {
      const steelId = await mkMaterial(`${t}SAT`);
      const otherId = await mkMaterial(`${t}TH`, 'kg');
      const specId = await mkSpec(steelId);
      const revs: bigint[] = [];
      for (const perUnit of [0.5, 0.3]) {
        revNo += 1;
        const rev = await w.makeBomRevision(revNo, [{ specId, steps: [] }]);
        revIds.push(rev);
        await h.prisma.consumableBom.create({
          data: {
            bomRevisionId: rev,
            stage: MfgStage.HAN,
            materialId: otherId,
            qtyPerUnit: perUnit,
          },
        });
        revs.push(rev);
      }
      const world = await w.newInvoice({
        quantities: [100, 100],
        workshopId: null,
        bomRevisionIds: revs,
      });
      await h.prisma.productionInvoice.update({
        where: { id: world.piId },
        data: { isMerged: true },
      });
      await h.prisma.productionInvoiceItem.updateMany({
        where: { id: { in: world.itemIds } },
        data: { prodApprovalStatus: 'APPROVED' },
      });
      await openStock(steelId, 10);
      const steel: SteelRef = { materialId: steelId, piId: world.piId };
      const other: SteelRef = { materialId: otherId, piId: world.piId };
      const oldPlan = await draft(world.piId, [{ materialId: steelId, bars: 100 }]);
      await approve(oldPlan);
      await consumable.computeAndUpsertProposals(world.piId.toString());
      const [steelLine] = await signAll(steel);
      const otherLine = (await itemsOf(other))[0];
      if (otherLine.status === PurchaseProposalStatus.NEW) await signAll(other);

      let onComplete: (() => void | Promise<void>) | undefined;
      let newPlan = 0n;
      const spy = jest
        .spyOn(cutting, 'requestForInvoice')
        .mockImplementation(async (_piId, options) => {
          onComplete = options?.onComplete;
          newPlan = await draft(world.piId, [{ materialId: steelId, bars: 40 }]);
          return { id: newPlan.toString() } as Awaited<
            ReturnType<CuttingProposalsService['requestForInvoice']>
          >;
        });
      try {
        const actor = { id: w.admin, roles: ['ADMIN', 'BOSS'] };
        const req = await cancel.request(actor, {
          productionOrderId: world.orderIds[1].toString(),
          reason: 'huy thu',
        });
        await cancel.decide(actor, req.id, { approve: true });
      } finally {
        spy.mockRestore();
      }
      expect(onComplete).toBeDefined();
      return {
        steel,
        other,
        world,
        oldPlan,
        newPlan,
        steelLineId: steelLine.id,
        otherLineId: otherLine.id,
        finishSolve: async () => {
          await onComplete?.();
        },
      };
    };

    it('S4: SKU còn lại Kết thúc lúc đang tính -> không còn giữ chỗ ACTIVE, dòng mua phần SKU huỷ hạ, không mua thêm', async () => {
      const s = await cancelMerged('S4');
      await h.moduleRef
        .get(ProductionOrdersService, { strict: false })
        .finishFloor(s.world.orderIds[0].toString(), w.admin);

      await s.finishSolve();

      expect(
        await h.prisma.stockReservation.count({
          where: { productionInvoiceId: s.world.piId, status: ReservationStatus.ACTIVE },
        }),
      ).toBe(0);
      expect((await row(s.steelLineId)).buyQty.toNumber()).toBe(30);
      expect((await row(s.otherLineId)).buyQty.toNumber()).toBe(50);
      expect(await unsignedBuy(s.steel)).toBe(0);
      expect(await unsignedBuy(s.other)).toBe(0);
    });

    it('(canh) huỷ SKU, không ai xuất sắt: tính xong thì thay phương án và hạ dòng đã ký', async () => {
      const s = await cancelMerged('S4c');

      await s.finishSolve();

      expect(await statusOfPlan(s.newPlan)).toBe(CuttingProposalStatus.APPROVED);
      expect(await statusOfPlan(s.oldPlan)).toBe(CuttingProposalStatus.SUPERSEDED);
      expect((await row(s.steelLineId)).buyQty.toNumber()).toBe(30);
      expect((await row(s.otherLineId)).buyQty.toNumber()).toBe(50);
    });

    it('S-MISSED 4: xuất sắt trong lúc đang tính -> giữ phương án cũ, báo KHSX, vẫn hạ dòng ngoài sắt', async () => {
      const s = await cancelMerged('M4');
      await h.steel.create(
        s.world.piId.toString(),
        { materialId: s.steel.materialId.toString(), barLengthMm: BAR_MM, barCount: 5 },
        w.admin,
        null,
      );

      await s.finishSolve();

      expect({
        old: await statusOfPlan(s.oldPlan),
        new: await statusOfPlan(s.newPlan),
      }).toEqual({ old: 'APPROVED', new: 'DRAFT' });
      expect((await row(s.otherLineId)).buyQty.toNumber()).toBe(50);
      expect(await openNotices(`PO_CANCEL_REPLAN_KEPT:${s.world.piId}`)).toBeGreaterThan(0);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // S6: thời gian chờ khoá, đổi xưởng đồng thời, duyệt lại phương án kẹt
  // ---------------------------------------------------------------------------------------------
  describe('S6: khoá, đồng thời, phương án kẹt', () => {
    it('S6a: khoá gộp đề xuất mua bị giữ 17 giây -> duyệt phương án vẫn xong', async () => {
      const c = await mkSteelCase('S6a', 0);
      const id = await draft(c.piId, [{ materialId: c.materialId, bars: 10 }]);

      let approving: Promise<string> = Promise.resolve('');
      await h.prisma.$transaction(
        async (tx) => {
          await lockBusinessKey(tx, `purchase-proposal-merge:${c.piId}`);
          approving = approve(id).then(() => 'ok', msg);
          await sleep(17_000);
        },
        { timeout: 30_000 },
      );

      expect(await approving).toBe('ok');
      expect(await unsignedBuy(c)).toBe(10);
    });

    /** Lệnh đã duyệt ở xưởng A, có tồn ở kho Phôi A (ô stock_quant có sẵn để giữ khoá), 1 dòng mua đã ký. */
    const mkMoveCase = async (t: string) => {
      const c = await mkSteelCase(t, 5, { warehouseId: w.ws.phoiWhId, workshopId: w.ws.id });
      await h.prisma.productionInvoiceItem.updateMany({
        where: { id: { in: c.itemIds } },
        data: { prodApprovalStatus: 'APPROVED' },
      });
      // Rút hết tồn: ô stock_quant còn (số 0) nên lượt nhận đầu tiên tạo dòng giữ chỗ MỚI (khoá ngoại tới lệnh).
      seq += 1;
      await h.ledger.postEntry({
        fromWarehouseId: w.ws.phoiWhId,
        toWarehouseId: w.supplierWhId,
        materialId: c.materialId,
        qty: 5,
        refType: StockLedgerRefType.OPENING_BALANCE,
        refId: `${tag}-${seq}`,
        idempotencyKey: `${tag}-out-${seq}`,
        stockLengthMm: BAR_MM,
      });
      await plan(c, 100);
      const [item] = await signAll(c);
      return { c, item };
    };

    const quantLock = (materialId: bigint) =>
      `SELECT 1 FROM "stock_quant" WHERE "warehouseId" = ${w.ws.phoiWhId.toString()} ` +
      `AND "materialId" = ${materialId.toString()} AND "stockLengthMm" = ${BAR_MM} FOR UPDATE`;

    const changeWs = (piId: bigint) =>
      invoices.changeWorkshop(piId.toString(), wsB.id.toString(), 'doi thu', w.admin);

    it('S6b: đổi xưởng trong lúc Kho đang nhận hàng cùng lệnh -> cả hai xong, không khoá chéo', async () => {
      const { c, item } = await mkMoveCase('S6b');

      const out = await raceWith(
        h.prisma,
        [quantLock(c.materialId)],
        [() => receive(item.id, 60), () => changeWs(c.piId)],
        { ordered: true },
      );

      expect(out.map((o) => (o.ok ? 'ok' : msg(o.error)))).toEqual(['ok', 'ok']);
      expect(out.map((o) => o.waited)).toEqual([true, true]);
      expect((await row(item.id)).receivedQty.toNumber()).toBe(60);
    });

    it('(canh) S6c: đổi xưởng chạy cùng lúc duyệt phương án của lệnh -> cả hai xong', async () => {
      const { c } = await mkMoveCase('S6c');
      const id = await draft(c.piId, [{ materialId: c.materialId, bars: 120 }]);

      const out = await raceWith(
        h.prisma,
        [quantLock(c.materialId)],
        [() => approve(id), () => changeWs(c.piId)],
        { ordered: true },
      );

      expect(out.map((o) => (o.ok ? 'ok' : msg(o.error)))).toEqual(['ok', 'ok']);
      expect(await statusOfPlan(id)).toBe(CuttingProposalStatus.APPROVED);
    });

    it('S6d: lệnh cắt riêng 2 SKU kẹt 2 phương án DRAFT -> 1 lần gọi duyệt cả 2; lần 2 trả false', async () => {
      const materialId = await mkMaterial('S6d');
      const specId = await mkSpec(materialId);
      revNo += 1;
      const rev = await w.makeBomRevision(revNo, [{ specId, steps: [] }]);
      const world = await w.newInvoice({
        quantities: [100, 100],
        workshopId: null,
        bomRevisionIds: [rev, rev],
      });
      const c: SteelRef = { materialId, piId: world.piId };
      const ids = [
        await draft(world.piId, [{ materialId, bars: 30 }], world.orderIds[0]),
        await draft(world.piId, [{ materialId, bars: 20 }], world.orderIds[1]),
      ];
      const stuck = cutting as unknown as {
        approveStuckAutoDraft(piId: bigint, actor: string): Promise<boolean>;
      };

      expect(await stuck.approveStuckAutoDraft(world.piId, w.admin)).toBe(true);

      expect(await Promise.all(ids.map(statusOfPlan))).toEqual(['APPROVED', 'APPROVED']);
      expect(await unsignedBuy(c)).toBe(50);
      const first = await snap(c);
      expect(await stuck.approveStuckAutoDraft(world.piId, w.admin)).toBe(false);
      expect(await snap(c)).toEqual(first);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // H4 / H3
  // ---------------------------------------------------------------------------------------------
  describe('H4: nút "Đóng nốt dòng mua" của lệnh đã huỷ', () => {
    it('đóng dòng chưa ký, hạ dòng đã ký, nhả giữ chỗ, đóng tin; bấm lần 2 không đổi', async () => {
      const c = await mkSteelCase('H4', 10);
      await plan(c, 100);
      const [signed] = await signAll(c);
      const otherId = await mkMaterial('H4TH', 'kg');
      const open = await addLine(
        { proposalId: signed.proposalId, materialId: otherId },
        { buyQty: 7 },
      );
      await h.prisma.productionOrder.updateMany({
        where: { id: { in: c.orderIds } },
        data: { status: ProductionOrderStatus.CANCELLED },
      });
      await h.prisma.productionInvoiceItem.updateMany({
        where: { id: { in: c.itemIds } },
        data: { prodApprovalStatus: 'APPROVED', cancelledAt: new Date() },
      });
      await h.prisma.productionInvoice.update({
        where: { id: c.piId },
        data: { status: ProductionInvoiceStatus.CANCELLED },
      });
      const key = `NON_STEEL_PURCHASE_FAILED:${c.piId}`;
      await h.notifications.emit('NON_STEEL_PURCHASE_FAILED', {
        entityId: c.piId.toString(),
        dedupeKey: key,
        params: { piCode: 'X', count: 1 },
      });
      expect(await openNotices(key)).toBeGreaterThan(0);
      expect(await heldOf(c)).toBe(10);
      const retry = () =>
        invoices.retryProductionOrder(c.piId.toString(), c.itemIds[0].toString(), w.admin);
      const state = async () => ({
        signed: await rowNumbers(signed.id),
        open: await rowNumbers(open),
        held: await heldOf(c),
        notices: await openNotices(key),
        lines: await h.prisma.purchaseProposalItem.count({
          where: { proposal: { productionInvoiceId: c.piId } },
        }),
        reservations: await h.prisma.stockReservation.count({
          where: { productionInvoiceId: c.piId },
        }),
      });

      await retry();
      const first = await state();
      await retry();

      expect(await state()).toEqual(first);
      expect(first).toMatchObject({
        signed: { status: 'PURCHASING', buy: 0, order: 90 },
        open: { status: 'PURCHASED', buy: 0, order: null },
        held: 0,
        notices: 0,
        lines: 2,
      });
    });
  });

  describe('H3: phép kiểm dữ liệu chạy trên DB thật', () => {
    const keysOf = async (code: string) =>
      (await runCheck(h.prisma, code)).map((r) => String(r.entity_key));

    const mkProposal = async (piId: bigint) =>
      (
        await h.prisma.purchaseProposal.create({
          data: {
            productionInvoiceId: piId,
            sourceType: 'CONSUMABLE_AUTO_CALC',
            warehouseCode: 'LC',
          },
        })
      ).id;

    it('PURCHASE_LINE_MATERIAL_UNUSED: chỉ ra dòng chưa ký của vật tư không SKU nào dùng', async () => {
      const usedId = await mkMaterial('H3U', 'kg');
      const [unusedId, barId, sharedId] = [
        await mkMaterial('H3K', 'kg'),
        await mkMaterial('H3SAT'),
        await mkMaterial('H3CH', 'kg'),
      ];
      revNo += 1;
      const rev = await w.makeBomRevision(revNo, []);
      await h.prisma.consumableBom.create({
        data: { bomRevisionId: rev, stage: MfgStage.HAN, materialId: usedId, qtyPerUnit: 1 },
      });
      const world = await w.newInvoice({ quantities: [10], bomRevisionIds: [rev] });
      const proposalId = await mkProposal(world.piId);
      const line = async (materialId: bigint, extra: object = {}) =>
        (
          await h.prisma.purchaseProposalItem.create({
            data: { proposalId, materialId, buyQty: 5, ...extra },
          })
        ).id;
      const used = await line(usedId);
      const unused = await line(unusedId);
      const bar = await line(barId, { stockLengthMm: BAR_MM });
      const shared = await line(sharedId, { sharedPool: true });

      const keys = await keysOf('PURCHASE_LINE_MATERIAL_UNUSED');

      expect([used, unused, bar, shared].map((id) => keys.includes(`ppi:${id}`))).toEqual([
        false,
        true,
        false,
        false,
      ]);
    });

    it('CANCELLED_PI_UNBOUGHT_PURCHASE: ra cả dòng đã ký còn cần hơn số đã nhận', async () => {
      const world = await w.newInvoice({ quantities: [10] });
      await h.prisma.productionInvoice.update({
        where: { id: world.piId },
        data: { status: ProductionInvoiceStatus.CANCELLED },
      });
      const proposalId = await mkProposal(world.piId);
      const materialId = await mkMaterial('H3C', 'kg');
      const line = async (status: PurchaseProposalStatus, buyQty: number, receivedQty: number) =>
        (
          await h.prisma.purchaseProposalItem.create({
            data: { proposalId, materialId, status, buyQty, receivedQty },
          })
        ).id;
      const open = await line(PurchaseProposalStatus.NEW, 5, 0);
      const signedPending = await line(PurchaseProposalStatus.PURCHASING, 8, 3);
      const signedCovered = await line(PurchaseProposalStatus.PURCHASING, 3, 3);

      const keys = await keysOf('CANCELLED_PI_UNBOUGHT_PURCHASE');

      expect([open, signedPending, signedCovered].map((id) => keys.includes(`ppi:${id}`))).toEqual([
        true,
        true,
        false,
      ]);
    });

    it('MATERIAL_TWO_PURCHASE_SOURCES: vật tư vừa tiêu hao vừa cắt sắt thì ra, 1 nguồn thì không', async () => {
      const bothId = await mkMaterial('H3HAI');
      const oneId = await mkMaterial('H3MOT');
      const product = await h.prisma.mfgProduct.create({
        data: { factoryCode: w.code('LCSKU'), name: 'SP kiem 2 nguon' },
      });
      const rev = await h.prisma.bomRevision.create({
        data: { mfgProductId: product.id, revNo: 1, status: BomRevisionStatus.DRAFT },
      });
      try {
        await h.prisma.consumableBom.createMany({
          data: [bothId, oneId].map((materialId) => ({
            bomRevisionId: rev.id,
            stage: MfgStage.HAN,
            materialId,
            qtyPerUnit: 1,
          })),
        });
        await h.prisma.bomRevision.update({
          where: { id: rev.id },
          data: { status: BomRevisionStatus.ACTIVE },
        });
        const world = await w.newInvoice({ quantities: [10] });
        const id = await draft(world.piId, [{ materialId: bothId, bars: 1 }]);
        await h.prisma.cuttingProposal.update({
          where: { id },
          data: { status: CuttingProposalStatus.APPROVED },
        });

        const rows = await runCheck(h.prisma, 'MATERIAL_TWO_PURCHASE_SOURCES');

        expect(rows.find((r) => r.entity_key === `material:${bothId}`)).toMatchObject({
          nguon: 'tiêu hao, cắt sắt',
        });
        expect(rows.some((r) => r.entity_key === `material:${oneId}`)).toBe(false);
      } finally {
        // Bản ACTIVE bị trigger chặn sửa dòng con: trả về DRAFT trước khi dọn.
        await h.prisma.bomRevision.update({
          where: { id: rev.id },
          data: { status: BomRevisionStatus.DRAFT },
        });
        await h.prisma.consumableBom.deleteMany({ where: { bomRevisionId: rev.id } });
        await h.prisma.bomRevision.delete({ where: { id: rev.id } });
        await h.prisma.mfgProduct.delete({ where: { id: product.id } });
      }
    });
  });

  // ---------------------------------------------------------------------------------------------
  // Vòng 2: A1, A3, A4, A5, A6
  // ---------------------------------------------------------------------------------------------
  /** Lệnh gộp 2 SKU đã duyệt, đã có lệnh SX: sắt 40 + 60, tiêu hao 50 + 30. Chưa duyệt phương án, chưa tính mua. */
  const mkMerged = async (t: string) => {
    const steelId = await mkMaterial(`${t}SAT`);
    const otherId = await mkMaterial(`${t}TH`, 'kg');
    const specId = await mkSpec(steelId);
    const revs: bigint[] = [];
    for (const perUnit of [0.5, 0.3]) {
      revNo += 1;
      const rev = await w.makeBomRevision(revNo, [{ specId, steps: [] }]);
      await h.prisma.consumableBom.create({
        data: { bomRevisionId: rev, stage: MfgStage.HAN, materialId: otherId, qtyPerUnit: perUnit },
      });
      revs.push(rev);
    }
    const world = await w.newInvoice({
      quantities: [100, 100],
      workshopId: null,
      bomRevisionIds: revs,
    });
    await h.prisma.productionInvoice.update({
      where: { id: world.piId },
      data: { isMerged: true },
    });
    await h.prisma.productionInvoiceItem.updateMany({
      where: { id: { in: world.itemIds } },
      data: { prodApprovalStatus: 'APPROVED' },
    });
    const steel: SteelRef = { materialId: steelId, piId: world.piId };
    const other: SteelRef = { materialId: otherId, piId: world.piId };
    return { world, steel, other };
  };

  const cancelSkuInDb = async (orderId: bigint, itemId: bigint) => {
    await h.prisma.productionOrder.update({
      where: { id: orderId },
      data: { status: ProductionOrderStatus.CANCELLED },
    });
    await h.prisma.productionInvoiceItem.update({
      where: { id: itemId },
      data: { cancelledAt: new Date(Date.now() + 1000) },
    });
  };

  const failureOf = (p: Promise<unknown>) =>
    p.then(
      () => ({ status: 200, message: 'ok' }),
      (e: unknown) => ({
        status: e instanceof HttpException ? e.getStatus() : 500,
        message: msg(e),
      }),
    );

  describe('A1 / A3: "Tạo lại" khi phần sắt / tạo lệnh lỗi', () => {
    it('A1: phương án nháp tính trước lúc huỷ 1 SKU -> không duyệt, 409 chỉ sang Tính lại, dòng ngoài sắt vẫn tính', async () => {
      const m = await mkMerged('A1');
      const cp = await draft(m.world.piId, [{ materialId: m.steel.materialId, bars: 100 }]);
      await cancelSkuInDb(m.world.orderIds[1], m.world.itemIds[1]);
      expect(await itemsOf(m.other)).toEqual([]);
      const retry = () =>
        failureOf(
          invoices.retryProductionOrder(
            m.world.piId.toString(),
            m.world.itemIds[0].toString(),
            w.admin,
          ),
        );

      const first = await retry();
      const lines = await snap(m.other);
      const second = await retry();

      expect(first.status).toBe(409);
      expect(first.message).toMatch(
        /^Đã tính lại dòng mua ngoài sắt\. .+: có SKU bị huỷ sau khi tính phương án cắt - vào Cắt sắt bấm Tính lại$/,
      );
      expect(second).toEqual(first);
      expect(await statusOfPlan(cp)).toBe(CuttingProposalStatus.DRAFT);
      expect(await itemsOf(m.steel)).toEqual([]);
      expect(await heldOf(m.steel)).toBe(0);
      expect(await unsignedBuy(m.other)).toBe(50);
      expect(await snap(m.other)).toEqual(lines);
      // Màn Cắt sắt: dòng phương án này phải ở "Cần xử lý" (chỉ dòng đó mới có nút Tính lại).
      const view = await cutting.findOne(cp.toString());
      expect(view.displayStatus).toBe('NEEDS_ACTION');
      expect(view.displayReason).toContain('Tính lại');
    });

    it('A3: duyệt phương án lỗi kỹ thuật -> dòng ngoài sắt vẫn tính, 409 câu tiếng Việt', async () => {
      const m = await mkMerged('A3a');
      const spy = jest
        .spyOn(cutting, 'approveStuckAutoDraft')
        .mockRejectedValue(new Error('boom (test)'));
      let out: { status: number; message: string };
      try {
        out = await failureOf(
          invoices.retryProductionOrder(
            m.world.piId.toString(),
            m.world.itemIds[0].toString(),
            w.admin,
          ),
        );
      } finally {
        spy.mockRestore();
      }

      expect(out.status).toBe(409);
      expect(out.message).toMatch(/^Đã tính lại dòng mua ngoài sắt\. Chưa duyệt được phương án/);
      expect(out.message).not.toContain('boom');
      expect(await unsignedBuy(m.other)).toBe(80);
    });

    it('A3: SKU chưa có lệnh sản xuất vì chưa có định mức đang bật -> vẫn tính dòng ngoài sắt của lệnh đang chạy', async () => {
      const m = await mkMerged('A3b');
      const extra = await h.prisma.productionInvoiceItem.create({
        data: {
          productionInvoiceId: m.world.piId,
          mfgProductId: w.mfgProductId,
          quantity: 10,
          prodApprovalStatus: 'APPROVED',
        },
      });
      w.ids.items.push(extra.id);

      const out = await failureOf(
        invoices.retryProductionOrder(m.world.piId.toString(), extra.id.toString(), w.admin),
      );

      expect(out.status).toBe(409);
      expect(out.message).toMatch(/^Đã tính lại dòng mua ngoài sắt\. .*định mức/);
      expect(await unsignedBuy(m.other)).toBe(80);
      expect(
        await h.prisma.productionOrder.count({ where: { productionInvoiceItemId: extra.id } }),
      ).toBe(0);
    });
  });

  describe('A4: số cần dòng đã ký khi phương án đổi cỡ cây', () => {
    it('ký cây 6000, phương án mới cây 5850 nhu cầu tăng -> số cần dòng 6000 không đổi', async () => {
      const c = await mkSteelCase('A4', 0);
      await plan(c, 40);
      const [a] = await signAll(c);
      await h.prisma.purchaseProposalItem.update({ where: { id: a.id }, data: { orderQty: 50 } });

      await plan(c, 48, false, 5850);
      const first = await snap(c);
      await plan(c, 48, false, 5850);

      expect(await snap(c)).toEqual(first);
      expect(await rowNumbers(a.id)).toEqual({ status: 'PURCHASING', buy: 40, order: 50 });
      expect((await row(a.id)).stockLengthMm).toBe(BAR_MM);
    });
  });

  describe('A5: nhả giữ chỗ của loại sắt bỏ', () => {
    /** 2 loại sắt X 40, Y 60 cùng trong định mức (tồn Y 10); `dropY`: duyệt lại phương án chỉ còn X như sau huỷ SKU. */
    const mkDrop = async (t: string) => {
      const x: SteelRef = { materialId: await mkMaterial(`${t}X`), piId: 0n };
      const yId = await mkMaterial(`${t}Y`);
      revNo += 1;
      const rev = await w.makeBomRevision(revNo, [
        { specId: await mkSpec(x.materialId), steps: [] },
        { specId: await mkSpec(yId), steps: [] },
      ]);
      const world = await w.newInvoice({
        quantities: [100],
        workshopId: null,
        bomRevisionIds: [rev],
      });
      x.piId = world.piId;
      const y: SteelRef = { materialId: yId, piId: world.piId };
      await openStock(y.materialId, 10);
      await approve(
        await draft(x.piId, [
          { materialId: x.materialId, bars: 40 },
          { materialId: y.materialId, bars: 60 },
        ]),
      );
      // Thêm hàng ĐÃ NHẬN (giữ chỗ đứng tên lệnh, không thuộc phương án cắt nên đổi phương án không tự nhả).
      const [signed] = await signAll(y);
      await receive(signed.id, 20);
      expect(await heldOf(y)).toBe(30);
      return { x, y, signedId: signed.id, dropY: () => plan(x, 40, true) };
    };

    const holdsOf = async (c: SteelRef) =>
      (
        await h.prisma.stockReservation.findMany({
          where: { materialId: c.materialId, productionInvoiceId: c.piId },
          orderBy: { id: 'asc' },
        })
      ).map((r) => ({
        len: r.stockLengthMm,
        unissued:
          r.status === ReservationStatus.ACTIVE
            ? r.quantity.toNumber() - r.consumedQty.toNumber()
            : 0,
        consumed: r.consumedQty.toNumber(),
      }));
    const sumOf = async (c: SteelRef, len: number) => {
      const rows = (await holdsOf(c)).filter((r) => r.len === len);
      return {
        unissued: rows.reduce((s, r) => s + r.unissued, 0),
        consumed: rows.reduce((s, r) => s + r.consumed, 0),
      };
    };

    /** Giữ chỗ không ghi chiều dài của nguồn khác (công thức theo lệnh) trên cùng vật tư. */
    const otherSourceHold = async (c: SteelRef) => {
      await h.ledger.postEntry({
        fromWarehouseId: w.supplierWhId,
        toWarehouseId: whId,
        materialId: c.materialId,
        qty: 5,
        refType: StockLedgerRefType.OPENING_BALANCE,
        refId: `${tag}-other-${c.materialId}`,
        idempotencyKey: `${tag}-other-${c.materialId}`,
      });
      await h.prisma.stockReservation.create({
        data: {
          warehouseId: whId,
          materialId: c.materialId,
          quantity: 5,
          stockLengthMm: 0,
          refType: StockReservationRefType.PRODUCTION_INVOICE,
          refId: c.piId.toString(),
          productionInvoiceId: c.piId,
        },
      });
    };

    it('đã xuất 15 trong 30 đang giữ -> chỉ nhả 15, phần đã xuất giữ nguyên; duyệt lại y nguyên', async () => {
      const { x, y, dropY } = await mkDrop('A5x');
      await h.steel.create(
        x.piId.toString(),
        { materialId: y.materialId.toString(), barLengthMm: BAR_MM, barCount: 15 },
        w.admin,
        null,
      );
      expect(await sumOf(y, BAR_MM)).toEqual({ unissued: 15, consumed: 15 });

      await dropY();
      const first = await holdsOf(y);
      await dropY();

      expect(await holdsOf(y)).toEqual(first);
      expect(await sumOf(y, BAR_MM)).toEqual({ unissued: 0, consumed: 15 });
    });

    it('vật tư còn giữ chỗ không ghi chiều dài của nguồn khác -> ô 6000 nhả, ô kia giữ nguyên', async () => {
      const { y, dropY } = await mkDrop('A5o');
      await otherSourceHold(y);

      await dropY();

      expect((await sumOf(y, BAR_MM)).unissued).toBe(0);
      expect((await sumOf(y, 0)).unissued).toBe(5);
    });

    // Cố ý không nhả: hàng về của dòng không ghi chiều dài có thể đã cộng vào cùng giữ chỗ, không tách được phần của ai.
    it('vật tư còn dòng mua không theo cây của nguồn khác -> 20 cây đã nhận giữ nguyên, dòng đó không bị đụng', async () => {
      const { y, dropY } = await mkDrop('A5l');
      await otherSourceHold(y);
      const [steelLine] = await itemsOf(y);
      const otherLine = (
        await h.prisma.purchaseProposalItem.create({
          data: { proposalId: steelLine.proposalId, materialId: y.materialId, buyQty: 7 },
        })
      ).id;

      await dropY();

      expect(await rowNumbers(otherLine)).toEqual({ status: 'NEW', buy: 7, order: null });
      expect((await sumOf(y, 0)).unissued).toBe(5);
      // 10 cây giữ theo phương án cũ vẫn nhả như mọi lần đổi phương án.
      expect(await sumOf(y, BAR_MM)).toEqual({ unissued: 20, consumed: 0 });
    });
  });

  describe('A6: chạy bù sau khởi động lại cho lệnh đã xong', () => {
    /** Lệnh đã tính + ký mua tiêu hao 80 cho 2 SKU. */
    const mkSigned = async (t: string) => {
      const m = await mkMerged(t);
      await consumable.computeAndUpsertProposals(m.world.piId.toString());
      const [line] = await signAll(m.other);
      return { ...m, lineId: line.id };
    };
    const orphanSolve = async (piId: bigint) => {
      const id = await draft(piId, []);
      await h.prisma.cuttingProposal.update({
        where: { id },
        data: { status: CuttingProposalStatus.CALCULATING },
      });
      return id;
    };
    const markDone = (piId: bigint) =>
      h.prisma.productionInvoice.update({
        where: { id: piId },
        data: { status: ProductionInvoiceStatus.DONE },
      });
    const finishFloor = (orderId: bigint) =>
      h.moduleRef
        .get(ProductionOrdersService, { strict: false })
        .finishFloor(orderId.toString(), w.admin);

    it('DONE có SKU huỷ thì hạ dòng đã ký, không sinh dòng, không tin "bị ngắt"; DONE không huỷ thì bỏ qua', async () => {
      const huy = await mkSigned('A6h');
      const xong = await mkSigned('A6x');
      await finishFloor(huy.world.orderIds[0]);
      await cancelSkuInDb(huy.world.orderIds[1], huy.world.itemIds[1]);
      for (const orderId of xong.world.orderIds) await finishFloor(orderId);
      await markDone(huy.world.piId);
      await markDone(xong.world.piId);
      const solveHuy = await orphanSolve(huy.world.piId);
      const solveXong = await orphanSolve(xong.world.piId);
      expect((await row(huy.lineId)).buyQty.toNumber()).toBe(80);
      const before = await snap(xong.other);

      // Harness chỉ compile() nên tự đăng ký bước nối tiếp và gọi thẳng lượt dọn lúc khởi động.
      invoices.onModuleInit();
      await (
        cutting as unknown as { failInterruptedSolves(): Promise<void> }
      ).failInterruptedSolves();

      expect(await statusOfPlan(solveHuy)).toBe(CuttingProposalStatus.FAILED);
      expect(await statusOfPlan(solveXong)).toBe(CuttingProposalStatus.FAILED);
      expect((await row(huy.lineId)).buyQty.toNumber()).toBe(50);
      expect(await itemsOf(huy.other)).toHaveLength(1);
      expect(await snap(xong.other)).toEqual(before);
      for (const piId of [huy.world.piId, xong.world.piId]) {
        expect(
          await h.prisma.notification.count({
            where: { dedupeKey: { startsWith: `CUTTING_SOLVE_INTERRUPTED:${piId}` } },
          }),
        ).toBe(0);
      }
    });
  });
});
