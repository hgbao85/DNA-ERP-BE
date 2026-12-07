import { DEFAULT_ROLES } from '../../src/common/constants/roles.constant';
import {
  CuttingProposalStatus,
  ProductionInvoiceStatus,
  PurchaseProposalStatus,
  ReservationStatus,
  StockLedgerRefType,
  StockReservationRefType,
} from '../../src/generated/prisma/client';
import { CuttingProposalsService } from '../../src/modules/cutting-proposals/cutting-proposals.service';
import { MaterialYieldRecipePurchaseService } from '../../src/modules/production-invoices/material-yield-recipe-purchase.service';
import { PurchaseProposalsService } from '../../src/modules/purchase-proposals/purchase-proposals.service';
import { PurchaseReceiptsService } from '../../src/modules/purchase-proposals/purchase-receipts.service';
import { OrderCancellationService } from '../../src/modules/production-invoices/order-cancellation/order-cancellation.service';
import { ProductionInvoicesService } from '../../src/modules/production-invoices/production-invoices.service';
import { StockReservationsService } from '../../src/modules/stock/stock-reservations.service';
import { WorkshopMoveService } from '../../src/modules/warehouse-transfers/workshop-move.service';
import {
  P1Harness,
  P1World,
  WorkshopRef,
  createHarness,
  lockSql,
  raceWith,
} from './p1-kcs.fixture';

/**
 * TÁI HIỆN 4 lỗi "số mua sai" (rà 04/12/2026) trên Postgres TEST thật. Mỗi ca kiểm số ĐÚNG sau khi sửa nên ĐỎ trên code hiện tại;
 * số "Received" trong dòng lỗi là số trước khi sửa (before), số "Expected" là số đúng (after).
 *
 *  A1 / A2  Tính lại phương án cắt sau khi Phôi đã xuất sắt lấy từ tồn sẵn -> mua dư.
 *  B1 / B2  Hàng mua đã về, nhu cầu tăng -> mua thiếu (hàng về bị trừ 2 lần: trong tồn khả dụng và trong "đã chốt").
 *  A3 / F / R  Nhu cầu giảm sau khi đã xuất (báo "xuất vượt", không mua); nhiều SKU / 1 lệnh; Phôi xuất đúng lúc duyệt.
 *  E / L    Đối chứng XANH trước và sau sửa: nhận dở (đang về tính vào số mua), hạ dòng đã ký khi huỷ.
 *  D1       Khởi động lại giữa lượt tính của lệnh đã duyệt -> phải báo + tự chạy lại bước tạo dòng mua ngoài sắt.
 *  C1       Chốt Fi6 khai trong định mức mảnh (includeInWeaving=false) -> lỗi C 07/12: công thức bật tồn chung thì mua gộp 1 dòng sharedPool. + đối chứng (xanh).
 *
 * Công thức đúng (mỗi lệnh, loại sắt, chiều dài mua):
 *   Phải mua = max(0, Nhu cầu - Đã xuất - Đang giữ - Đang về) - Lấy thêm từ tồn tự do.
 *
 * Mỗi ca dùng vật tư / lệnh / phương án riêng (hậu tố riêng), dựng bằng service thật (approve, bossApprove, receive,
 * SteelIssuesService.create); chỉ phương án cắt DRAFT và tồn đầu kỳ ghi thẳng DB (không gọi bộ giải). Tự dọn ở afterAll.
 * Khác thực tế: vật tư sắt dựng không gắn nhóm vật tư "Sắt" (nhận hàng sắt đòi phiếu cân xe; ở đây nhận như vật tư thường).
 */

const BAR_MM = 6000;
const URL_IMG = 'https://res.cloudinary.com/demo/image/upload/phieu.jpg';

describe('Số mua sắt sai: tái hiện 04/12 (integration, real Postgres)', () => {
  let h: P1Harness;
  let w: P1World;
  let cutting: CuttingProposalsService;
  let proposals: PurchaseProposalsService;
  let receipts: PurchaseReceiptsService;
  let yieldPurchase: MaterialYieldRecipePurchaseService;
  let whId: bigint;
  let whCode: string;
  let wsB: WorkshopRef;

  const tag = `smt-${Date.now()}`;
  let seq = 0;
  let revNo = 10;
  const cuttingIds: bigint[] = [];

  beforeAll(async () => {
    h = await createHarness({ realEmit: true });
    w = new P1World(h, tag);
    await w.init();
    const get = <T>(token: new (...args: never[]) => T): T =>
      h.moduleRef.get(token, { strict: false });
    cutting = get(CuttingProposalsService);
    proposals = get(PurchaseProposalsService);
    receipts = get(PurchaseReceiptsService);
    yieldPurchase = get(MaterialYieldRecipePurchaseService);
    // Kho thường (không loại, không gắn xưởng) - WorkshopWarehouseResolver trả đúng kho này.
    const wh = await h.prisma.warehouse.create({
      data: { code: w.code('SMT-KHO'), name: 'Kho so mua sat' },
    });
    w.ids.warehouses.push(wh.id);
    whId = wh.id;
    whCode = wh.code;
    wsB = await w.makeWorkshop('B');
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
            { entityType: 'PURCHASE_PROPOSAL', entityId: { in: ppIds.map(String) } },
            { entityType: 'PURCHASE_PROPOSAL', entityId: { in: piStr } },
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
      await p.steelReturn.deleteMany({ where: { productionInvoiceId: { in: pis } } });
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
    await h.close();
  }, 120_000);

  // ---------------------------------------------------------------------------------------------
  // Dựng dữ liệu
  // ---------------------------------------------------------------------------------------------

  const mkMaterial = async (t: string, unit = 'cay', warehouseId: bigint = whId) => {
    seq += 1;
    const m = await h.prisma.material.create({
      data: { code: w.code(`SMT-${t}`), name: `VT ${t}`, unit, warehouseId },
    });
    w.ids.materials.push(m.id);
    return m.id;
  };

  /** 1 PI + 1 SKU (đã có lệnh SX đang chạy) + 1 loại sắt trong định mức, kho = kho của vật tư; tồn đầu kỳ `stock` cây dài 6000. */
  const mkSteelCase = async (
    t: string,
    stock: number,
    skus = 1,
    where: { warehouseId?: bigint; workshopId?: bigint } = {},
  ) => {
    const stockWhId = where.warehouseId ?? whId;
    const materialId = await mkMaterial(t, 'cay', stockWhId);
    const spec = await h.prisma.segmentSpec.create({ data: { materialId, cutLengthMm: 1000 } });
    w.ids.specs.push(spec.id);
    revNo += 1;
    const rev = await w.makeBomRevision(revNo, [{ specId: spec.id, steps: [] }]);
    const world = await w.newInvoice({
      quantities: Array.from({ length: skus }, () => 100),
      workshopId: where.workshopId ?? null,
      bomRevisionIds: Array.from({ length: skus }, () => rev),
    });
    if (stock > 0) {
      await h.ledger.postEntry({
        fromWarehouseId: w.supplierWhId,
        toWarehouseId: stockWhId,
        materialId,
        qty: stock,
        refType: StockLedgerRefType.OPENING_BALANCE,
        refId: `${tag}-${t}`,
        idempotencyKey: `${tag}-open-${t}`,
        stockLengthMm: BAR_MM,
      });
    }
    return { materialId, piId: world.piId, orderIds: world.orderIds, itemIds: world.itemIds };
  };

  /**
   * Phương án cắt DRAFT (1 dòng feasible, `bars` cây dài 6000) neo cả PI (mặc định) hoặc 1 lệnh SX (`orderId`: đường duyệt từng SKU).
   * Chưa duyệt.
   */
  const draftPlan = async (
    c: { materialId: bigint; piId: bigint },
    bars: number,
    orderId?: bigint,
  ) => {
    const cp = await h.prisma.cuttingProposal.create({
      data: {
        ...(orderId ? { productionOrderId: orderId } : { productionInvoiceId: c.piId }),
        status: CuttingProposalStatus.DRAFT,
        totalBarsAll: bars,
        lines: {
          create: [
            {
              materialId: c.materialId,
              feasible: true,
              bestStockLengthMm: BAR_MM,
              totalBars: bars,
              lengthSource: 'fixed',
            },
          ],
        },
      },
    });
    cuttingIds.push(cp.id);
    return cp.id;
  };

  /** Dựng phương án DRAFT rồi duyệt bằng approve() thật. */
  const plan = async (
    c: { materialId: bigint; piId: bigint },
    bars: number,
    opts: { orderId?: bigint; lowerSignedOnDrop?: boolean; actor?: string } = {},
  ) => {
    const id = await draftPlan(c, bars, opts.orderId);
    await cutting.approve(
      id.toString(),
      opts.actor ?? w.admin,
      opts.lowerSignedOnDrop ? { lowerSignedOnDrop: true } : {},
    );
    return id;
  };

  /** Số thông báo ĐANG MỞ (còn người nhận chưa xử lý) theo loại + (tuỳ) khoá gộp. */
  const openNotices = (type: string, where: { dedupeKey?: string; piId?: bigint }) =>
    h.prisma.notification.count({
      where: {
        type,
        ...(where.dedupeKey ? { dedupeKey: where.dedupeKey } : {}),
        ...(where.piId
          ? { entityType: 'PRODUCTION_INVOICE', entityId: where.piId.toString() }
          : {}),
        recipients: { some: { resolvedAt: null } },
      },
    });

  /** Tổng số cần mua của các dòng mua ĐÃ KÝ (PURCHASING) của vật tư trong PI. */
  const signedBuyOf = async (c: { materialId: bigint; piId: bigint }) =>
    (await itemsOf(c))
      .filter((i) => i.status === PurchaseProposalStatus.PURCHASING)
      .reduce((sum, i) => sum + i.buyQty.toNumber(), 0);

  const buyBarsOf = async (cuttingProposalId: bigint, materialId: bigint) =>
    (
      await h.prisma.cuttingProposalLine.findFirstOrThrow({
        where: { cuttingProposalId, materialId },
      })
    ).buyBars;

  const itemsOf = (c: { materialId: bigint; piId: bigint }) =>
    h.prisma.purchaseProposalItem.findMany({
      where: { materialId: c.materialId, proposal: { productionInvoiceId: c.piId } },
      orderBy: { id: 'asc' },
    });

  /** Tổng số cần mua của các dòng CHƯA ký (dòng kế hoạch mới) - số người mua sẽ thấy phải mua thêm. */
  const plannedBuyOf = async (c: { materialId: bigint; piId: bigint }) =>
    (await itemsOf(c))
      .filter((i) => i.status === PurchaseProposalStatus.NEW)
      .reduce((sum, i) => sum + i.buyQty.toNumber(), 0);

  /** Số cây còn giữ (quantity - consumedQty) của dòng giữ chỗ ĐANG GIỮ thuộc phương án `cuttingProposalId`. */
  const heldByProposal = async (
    c: { materialId: bigint; piId: bigint },
    cuttingProposalId: bigint,
  ) =>
    (
      await h.prisma.stockReservation.findMany({
        where: {
          materialId: c.materialId,
          productionInvoiceId: c.piId,
          refType: StockReservationRefType.CUTTING_PROPOSAL,
          refId: cuttingProposalId.toString(),
          status: ReservationStatus.ACTIVE,
        },
      })
    ).reduce((sum, r) => sum + r.quantity.toNumber() - r.consumedQty.toNumber(), 0);

  const onHandOf = async (materialId: bigint) => {
    const rows = await h.prisma.stockQuant.findMany({ where: { materialId, warehouseId: whId } });
    return rows.reduce((sum, r) => sum + r.qty.toNumber(), 0);
  };

  /** Giám đốc ký dòng mua NEW (-> PURCHASING, số đặt = số cần mua). */
  const signAll = async (c: { materialId: bigint; piId: bigint }) => {
    const items = (await itemsOf(c)).filter((i) => i.status === PurchaseProposalStatus.NEW);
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

  /** Nhận hàng qua phiếu nhập thật (PurchaseReceiptsService.receive): bút toán kho + creditPool như app làm. */
  const receive = async (itemId: bigint, qty: number, over?: string) => {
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
        ...(over ? { overReason: over } : {}),
      },
      w.admin,
      `${tag}-rcv-${seq}`,
      null,
    );
  };

  // ---------------------------------------------------------------------------------------------
  // Lỗi A: tính lại sau khi Phôi đã xuất sắt lấy từ tồn sẵn
  // ---------------------------------------------------------------------------------------------
  describe('A. Tính lại sau khi Phôi xuất sắt lấy từ tồn sẵn', () => {
    it('A1: kho 100 tự do, P1 N=100 giữ 100; Phôi xuất 40; P2 N=100 -> không mua thêm (còn cần 60, kho còn 60)', async () => {
      const c = await mkSteelCase('A1', 100);
      const p1 = await plan(c, 100);
      // Dựng đúng: P1 giữ đủ 100 từ tồn, không mua gì.
      expect(await buyBarsOf(p1, c.materialId)).toBe(0);
      await h.steel.create(
        c.piId.toString(),
        { materialId: c.materialId.toString(), barLengthMm: BAR_MM, barCount: 40 },
        w.admin,
        null,
      );
      expect(await onHandOf(c.materialId)).toBe(60);

      const p2 = await plan(c, 100);

      expect({
        p2BuyBars: await buyBarsOf(p2, c.materialId),
        dongMuaMoi: await plannedBuyOf(c),
      }).toEqual({ p2BuyBars: 0, dongMuaMoi: 0 });
    });

    it('A2: kho 30, P1 N=100 (giữ 30, mua 70), ký + đặt 70; Phôi xuất 30; P2 N=100 -> không thêm dòng mua (còn cần 70 = đang đặt 70)', async () => {
      const c = await mkSteelCase('A2', 30);
      const p1 = await plan(c, 100);
      expect(await buyBarsOf(p1, c.materialId)).toBe(70);
      const signed = await signAll(c);
      expect(signed.map((i) => i.buyQty.toNumber())).toEqual([70]);
      await h.steel.create(
        c.piId.toString(),
        { materialId: c.materialId.toString(), barLengthMm: BAR_MM, barCount: 30 },
        w.admin,
        null,
      );
      expect(await onHandOf(c.materialId)).toBe(0);

      await plan(c, 100);

      const items = await itemsOf(c);
      expect({
        dongMuaMoi: await plannedBuyOf(c),
        dongDaKy: items
          .filter((i) => i.status === PurchaseProposalStatus.PURCHASING)
          .reduce((sum, i) => sum + i.buyQty.toNumber(), 0),
      }).toEqual({ dongMuaMoi: 0, dongDaKy: 70 });
    });

    it('A3: kho 100, P1 N=100 giữ 100; Phôi xuất 60; Kế hoạch bấm duyệt P2 N=50 (nhu cầu < đã xuất) -> không mua, thông báo STEEL_OVER_ISSUED gửi cả người Kế hoạch bấm duyệt và thủ kho Phôi', async () => {
      const c = await mkSteelCase('A3', 100);
      // Người bấm duyệt = Kế hoạch (cũng là người nhận); thủ kho vai WAREHOUSE_STAFF giữ đúng kho của vật tư.
      const planner = await w.makeUser('a3kh', { roles: ['PRODUCTION_PLANNER'] });
      const keeper = await w.makeUser('a3tk', { roles: ['WAREHOUSE_STAFF'] });
      await h.prisma.user.update({ where: { id: keeper }, data: { warehouseScope: whCode } });
      const p1 = await plan(c, 100);
      expect(await buyBarsOf(p1, c.materialId)).toBe(0);
      await h.steel.create(
        c.piId.toString(),
        { materialId: c.materialId.toString(), barLengthMm: BAR_MM, barCount: 60 },
        w.admin,
        null,
      );

      const p2 = await plan(c, 50, { actor: planner });

      expect({
        p2BuyBars: await buyBarsOf(p2, c.materialId),
        dongMuaMoi: await plannedBuyOf(c),
      }).toEqual({ p2BuyBars: 0, dongMuaMoi: 0 });
      // Đặt SAU assert số mua: code cũ mua 10 thì đã đỏ ở trên.
      const notice = await h.prisma.notification.findFirst({
        where: {
          type: 'STEEL_OVER_ISSUED',
          dedupeKey: `STEEL_OVER_ISSUED:${c.piId}:${c.materialId}`,
        },
        include: { recipients: true },
      });
      expect(notice).not.toBeNull();
      expect((notice?.recipients ?? []).map((r) => r.userId)).toEqual(
        expect.arrayContaining([planner, keeper]),
      );
    });

    it('R: Phôi xuất 40 đúng lúc duyệt P2 (duyệt đang chờ khoá gộp đề xuất mua của PI) -> số mua cuối như A1: 0', async () => {
      const c = await mkSteelCase('R', 100);
      const p1 = await plan(c, 100);
      expect(await buyBarsOf(p1, c.materialId)).toBe(0);
      const p2 = await draftPlan(c, 100);

      // Kết nối thứ hai giữ khoá gộp đề xuất mua của PI (khoá đầu tiên approve lấy); approve xếp hàng, Phôi xuất chạy xong trong lúc đó.
      const out = await raceWith(
        h.prisma,
        [lockSql(`purchase-proposal-merge:${c.piId}`)],
        [
          () => cutting.approve(p2.toString(), w.admin),
          () =>
            h.steel.create(
              c.piId.toString(),
              { materialId: c.materialId.toString(), barLengthMm: BAR_MM, barCount: 40 },
              w.admin,
              null,
            ),
        ],
        { minWaiting: 1 },
      );

      expect(out.map((o) => o.ok)).toEqual([true, true]);
      expect(out[0].waited).toBe(true);
      expect(await onHandOf(c.materialId)).toBe(60);
      expect({
        p2BuyBars: await buyBarsOf(p2, c.materialId),
        dongMuaMoi: await plannedBuyOf(c),
      }).toEqual({ p2BuyBars: 0, dongMuaMoi: 0 });
    });
  });

  // ---------------------------------------------------------------------------------------------
  // F: nhiều SKU / 1 lệnh (phương án neo từng lệnh SX)
  // ---------------------------------------------------------------------------------------------
  describe('F. Nhiều SKU / 1 lệnh', () => {
    it('F: kho 50; SKU A N=50 (giữ 50); Phôi xuất 20; SKU B N=30 (mua 30); tính lại A N=50 -> tổng dòng mua chưa ký = 30 (nhu cầu 80 - đã xuất 20 - tồn tự do lấy lại 30)', async () => {
      const c = await mkSteelCase('F', 50, 2);
      const [orderA, orderB] = c.orderIds;
      const pa = await plan(c, 50, { orderId: orderA });
      expect(await buyBarsOf(pa, c.materialId)).toBe(0);
      await h.steel.create(
        c.piId.toString(),
        { materialId: c.materialId.toString(), barLengthMm: BAR_MM, barCount: 20 },
        w.admin,
        null,
      );
      const pb = await plan(c, 30, { orderId: orderB });
      expect(await buyBarsOf(pb, c.materialId)).toBe(30);

      await plan(c, 50, { orderId: orderA });

      expect({ tongDongMuaChuaKy: await plannedBuyOf(c) }).toEqual({ tongDongMuaChuaKy: 30 });
    });
  });

  // ---------------------------------------------------------------------------------------------
  // Lỗi B: hàng mua đã về, nhu cầu tăng
  // ---------------------------------------------------------------------------------------------
  describe('B. Hàng mua đã về, nhu cầu tăng', () => {
    it('B1: kho 0, P1 N=100 mua 100, ký + nhận đủ 100; P2 N=120 -> cần mua thêm 20', async () => {
      const c = await mkSteelCase('B1', 0);
      const p1 = await plan(c, 100);
      expect(await buyBarsOf(p1, c.materialId)).toBe(100);
      const [item] = await signAll(c);
      await receive(item.id, 100);
      const after = await h.prisma.purchaseProposalItem.findUniqueOrThrow({
        where: { id: item.id },
      });
      expect(after.status).toBe(PurchaseProposalStatus.PURCHASED);
      expect(await onHandOf(c.materialId)).toBe(100);

      await plan(c, 120);

      expect({ dongMuaMoi: await plannedBuyOf(c) }).toEqual({ dongMuaMoi: 20 });
    });

    it('B2: như B1 nhưng nhận vượt 110 (chủ ý); P2 N=120 -> cần mua thêm 10', async () => {
      const c = await mkSteelCase('B2', 0);
      const p1 = await plan(c, 100);
      expect(await buyBarsOf(p1, c.materialId)).toBe(100);
      const [item] = await signAll(c);
      await receive(item.id, 110, 'nhan vuot co chu y (test)');
      const after = await h.prisma.purchaseProposalItem.findUniqueOrThrow({
        where: { id: item.id },
      });
      expect(after.status).toBe(PurchaseProposalStatus.PURCHASED);
      expect(after.receivedQty.toNumber()).toBe(110);
      expect(await onHandOf(c.materialId)).toBe(110);

      await plan(c, 120);

      expect({ dongMuaMoi: await plannedBuyOf(c) }).toEqual({ dongMuaMoi: 10 });
    });
  });

  // ---------------------------------------------------------------------------------------------
  // Đối chứng (XANH trước và sau sửa)
  // ---------------------------------------------------------------------------------------------
  describe('E / L. Đối chứng: nhận dở, hạ dòng đã ký khi huỷ', () => {
    it('E: kho 0, P1 N=169 mua 169, ký, nhận 150 (còn đang về 19); P2 N=169 -> mua mới 0; P3 N=180 -> mua mới 11', async () => {
      const c = await mkSteelCase('E', 0);
      const p1 = await plan(c, 169);
      expect(await buyBarsOf(p1, c.materialId)).toBe(169);
      const [item] = await signAll(c);
      await receive(item.id, 150);
      const mid = await h.prisma.purchaseProposalItem.findUniqueOrThrow({ where: { id: item.id } });
      expect({ status: mid.status, daNhan: mid.receivedQty.toNumber() }).toEqual({
        status: PurchaseProposalStatus.PURCHASING,
        daNhan: 150,
      });

      await plan(c, 169);
      const sauP2 = await plannedBuyOf(c);
      await plan(c, 180);
      const sauP3 = await plannedBuyOf(c);

      expect({ p2MuaMoi: sauP2, p3MuaMoi: sauP3 }).toEqual({ p2MuaMoi: 0, p3MuaMoi: 11 });
    });

    it('L: kho 0, P1 N=100 mua 100, ký, nhận 40; P2 N=50 duyệt kiểu huỷ (lowerSignedOnDrop) -> dòng đã ký còn 50, không dòng mua mới', async () => {
      const c = await mkSteelCase('L', 0);
      const p1 = await plan(c, 100);
      expect(await buyBarsOf(p1, c.materialId)).toBe(100);
      const [item] = await signAll(c);
      await receive(item.id, 40);

      await plan(c, 50, { lowerSignedOnDrop: true });

      expect({ dongDaKy: await signedBuyOf(c), dongMuaMoi: await plannedBuyOf(c) }).toEqual({
        dongDaKy: 50,
        dongMuaMoi: 0,
      });
    });
  });

  // ---------------------------------------------------------------------------------------------
  // Vòng 2 (QA rà độc lập): đổi xưởng, trả sắt, huỷ SKU khi còn tồn, tin "nhu cầu giảm", giữ chỗ đã nhả
  // ---------------------------------------------------------------------------------------------
  describe('Q. Ca QA vòng 2', () => {
    it('Q1 đổi xưởng: xưởng A cần 100, mua 100, ký, nhận 60 vào kho Phôi A; đổi sang xưởng B; Tính lại N=100 -> mua mới 0 (60 chờ chuyển + 40 đang về)', async () => {
      const c = await mkSteelCase('Q1', 0, 1, { warehouseId: w.ws.phoiWhId, workshopId: w.ws.id });
      await plan(c, 100);
      expect(await plannedBuyOf(c)).toBe(100);
      const [item] = await signAll(c);
      await receive(item.id, 60);
      // Đổi xưởng như ProductionInvoicesService.changeWorkshop(): ghi xưởng mới cho dòng rồi afterWorkshopChanged (đổi kho nhận dòng chưa về).
      const move = h.moduleRef.get(WorkshopMoveService, { strict: false });
      await h.prisma.$transaction(async (tx) => {
        await tx.productionInvoiceItem.updateMany({
          where: { id: { in: c.itemIds } },
          data: { workshopId: wsB.id },
        });
        await move.afterWorkshopChanged(tx, c.piId, wsB.id, w.admin);
      });

      await plan(c, 100); // KHSX "Tính lại" ở xưởng mới, nhu cầu không đổi

      expect({
        dongMuaMoi: await plannedBuyOf(c),
        dongDaKy: await signedBuyOf(c),
      }).toEqual({ dongMuaMoi: 0, dongDaKy: 100 });
    });

    it('Q2 trả sắt: kho 100, P1 giữ 100; Phôi xuất 70; tổ cắt trả 20 cây nguyên, thủ kho xác nhận 20; P2 N=60 -> P2 giữ thêm 10 từ tồn, mua 0, không báo xuất vượt', async () => {
      const c = await mkSteelCase('Q2', 100);
      await plan(c, 100);
      await h.steel.create(
        c.piId.toString(),
        { materialId: c.materialId.toString(), barLengthMm: BAR_MM, barCount: 70 },
        w.admin,
        null,
      );
      // Luồng trả sắt thật: dòng SteelReturn chờ (gắn 1 đề nghị huỷ tối thiểu, chỉ để thoả khoá ngoại) + thủ kho xác nhận qua confirmSteelReturn.
      const request = await h.prisma.productionOrderCancelRequest.create({
        data: { productionOrderId: c.orderIds[0], reason: 'test tra sat', requestedById: w.admin },
      });
      const ret = await h.prisma.steelReturn.create({
        data: {
          cancelRequestId: request.id,
          productionInvoiceId: c.piId,
          materialId: c.materialId,
          lengthMm: BAR_MM,
          bars: 20,
          warehouseId: whId,
          createdById: w.admin,
        },
      });
      await h.moduleRef
        .get(OrderCancellationService, { strict: false })
        .confirmSteelReturn({ id: w.admin, roles: ['ADMIN'] }, ret.id.toString(), 20, null);
      expect(await onHandOf(c.materialId)).toBe(50);

      const p2 = await plan(c, 60);

      expect({
        p2GiuThem: await heldByProposal(c, p2),
        dongMuaMoi: await plannedBuyOf(c),
        thongBaoXuatVuot: await openNotices('STEEL_OVER_ISSUED', {
          dedupeKey: `STEEL_OVER_ISSUED:${c.piId}:${c.materialId}`,
        }),
      }).toEqual({ p2GiuThem: 10, dongMuaMoi: 0, thongBaoXuatVuot: 0 });
    });

    it('Q3 huỷ SKU khi kho còn tồn: kho 40, P1 N=100 (giữ 40, mua 60), ký, nhận 20; P2 N=50 lowerSignedOnDrop -> P2 giữ 30 từ tồn, dòng đã ký hạ về 20 (= đã nhận), không mua mới', async () => {
      const c = await mkSteelCase('Q3', 40);
      const p1 = await plan(c, 100);
      expect(await buyBarsOf(p1, c.materialId)).toBe(60);
      const [item] = await signAll(c);
      await receive(item.id, 20);

      const p2 = await plan(c, 50, { lowerSignedOnDrop: true });

      expect({
        p2GiuTuTon: await heldByProposal(c, p2),
        dongDaKy: await signedBuyOf(c),
        dongMuaMoi: await plannedBuyOf(c),
      }).toEqual({ p2GiuTuTon: 30, dongDaKy: 20, dongMuaMoi: 0 });
    });

    it('N: kho 0, P1 N=100 mua 100, ký, nhận 60; P2 N=70 duyệt thường -> tin PURCHASE_DEMAND_DROPPED nêu chỉ còn cần 70, đã ký mua 100', async () => {
      const c = await mkSteelCase('N', 0);
      await w.makeUser('npur', { roles: ['PURCHASER'] }); // có người nhận thì tin mới được ghi
      await plan(c, 100);
      const [item] = await signAll(c);
      await receive(item.id, 60);

      await plan(c, 70);

      const notice = await h.prisma.notification.findFirst({
        where: {
          type: 'PURCHASE_DEMAND_DROPPED',
          dedupeKey: `PURCHASE_DEMAND_DROPPED:${c.piId}:${c.materialId}`,
        },
      });
      expect(notice).not.toBeNull();
      const data = (notice?.data ?? {}) as { neededQty?: number; signedQty?: number };
      expect({ neededQty: data.neededQty, signedQty: data.signedQty }).toEqual({
        neededQty: 70,
        signedQty: 100,
      });
    });

    it('X: dòng giữ chỗ của phương án đã nhả (RELEASED, còn quantity > consumedQty) -> drainPool không rút vào dòng đó', async () => {
      const c = await mkSteelCase('X', 0);
      const cp = await draftPlan(c, 10);
      const row = await h.prisma.stockReservation.create({
        data: {
          warehouseId: whId,
          materialId: c.materialId,
          productionInvoiceId: c.piId,
          quantity: 10,
          refType: StockReservationRefType.CUTTING_PROPOSAL,
          refId: cp.toString(),
          idempotencyKey: `${tag}-X-released`,
          stockLengthMm: BAR_MM,
          spec: '',
          status: ReservationStatus.RELEASED,
          releasedAt: new Date(),
        },
      });
      const reservations = h.moduleRef.get(StockReservationsService, { strict: false });

      const outcome = await h.prisma
        .$transaction((tx) =>
          reservations.drainPool(tx, {
            productionInvoiceId: c.piId,
            materialId: c.materialId,
            qty: 5,
            warehouseId: whId,
            stockLengthMm: BAR_MM,
          }),
        )
        .then(
          () => 'rut-duoc',
          () => 'bao-loi',
        );

      const after = await h.prisma.stockReservation.findUniqueOrThrow({ where: { id: row.id } });
      expect({ ketQua: outcome, daTieuODongDaNha: after.consumedQty.toNumber() }).toEqual({
        ketQua: 'bao-loi',
        daTieuODongDaNha: 0,
      });
    });
  });

  // ---------------------------------------------------------------------------------------------
  // Lỗi D: khởi động lại giữa lượt tính của lệnh đã duyệt
  // ---------------------------------------------------------------------------------------------
  describe('D. Khởi động lại giữa lượt tính', () => {
    const failInterrupted = () =>
      (cutting as unknown as { failInterruptedSolves(): Promise<void> }).failInterruptedSolves();

    /**
     * Lệnh có định mức tiêu hao SON (kho tồn 0 -> PHẢI có dòng mua tiêu hao) + 1 lượt tính CALCULATING mồ côi neo lệnh SX, như lúc
     * requestForOrder đang chạy rồi máy chủ khởi động lại. Có Admin để nhận thông báo. Mọi vật tư của thế giới test được gán kho
     * (dữ liệu dựng thiếu kho làm khối "pat / vật tư thành phẩm" lỗi "chưa được cấu hình Kho" - lỗi của dữ liệu test, không phải của code).
     */
    const mkOrphan = async (t: string, cancelledPi = false) => {
      // Hook chạy lại bước mua ngoài sắt do ProductionInvoicesService đăng ký lúc onModuleInit (code mới). Chỉ chạy onModuleInit của
      // service này (không moduleRef.init(): tránh bật lịch / vòng nền của các module khác); code cũ chưa có hàm thì bỏ qua.
      const invoices: unknown = h.moduleRef.get(ProductionInvoicesService, { strict: false });
      await (invoices as { onModuleInit?: () => void | Promise<void> }).onModuleInit?.();
      const adminId = await w.makeUser(`adm-${t}`, { roles: [DEFAULT_ROLES.ADMIN] });
      await h.prisma.material.updateMany({
        where: { id: { in: w.ids.materials }, warehouseId: null },
        data: { warehouseId: whId },
      });
      const consumableId = await mkMaterial(`${t}-TIEUHAO`, 'kg');
      const world = await w.newInvoice({ quantities: [10], workshopId: null });
      await h.prisma.consumableBom.create({
        data: {
          bomRevisionId: w.bomRevisionId,
          stage: 'SON',
          materialId: consumableId,
          qtyPerUnit: 2,
        },
      });
      if (cancelledPi) {
        await h.prisma.productionInvoice.update({
          where: { id: world.piId },
          data: { status: ProductionInvoiceStatus.CANCELLED },
        });
      }
      const orphan = await h.prisma.cuttingProposal.create({
        data: { productionOrderId: world.orderIds[0], status: CuttingProposalStatus.CALCULATING },
      });
      cuttingIds.push(orphan.id);
      return { adminId, consumableId, piId: world.piId, orphanId: orphan.id };
    };

    const consumableLinesOf = (o: { consumableId: bigint; piId: bigint }) =>
      h.prisma.purchaseProposalItem.count({
        where: { materialId: o.consumableId, proposal: { productionInvoiceId: o.piId } },
      });

    it('D1: phương án CALCULATING neo lệnh đã duyệt bị dọn sau khởi động -> FAILED + thông báo CUTTING_SOLVE_INTERRUPTED + tự tạo lại dòng mua ngoài sắt (không báo NON_STEEL_PURCHASE_FAILED)', async () => {
      const o = await mkOrphan('D1');

      await failInterrupted();

      const status = (
        await h.prisma.cuttingProposal.findUniqueOrThrow({ where: { id: o.orphanId } })
      ).status;
      const notices = await openNotices('CUTTING_SOLVE_INTERRUPTED', { piId: o.piId });
      // Đúng (after): phương án FAILED, >=1 thông báo mở, có dòng mua vật tư tiêu hao, cả 3 khối mua ngoài sắt chạy được nên
      // không có thông báo NON_STEEL_PURCHASE_FAILED mở.
      expect({
        phuongAn: status,
        thongBaoMo: notices >= 1 ? '>=1' : notices,
        coDongMuaTieuHao: (await consumableLinesOf(o)) > 0,
        thongBaoMuaNgoaiSatLoi: await openNotices('NON_STEEL_PURCHASE_FAILED', { piId: o.piId }),
      }).toEqual({
        phuongAn: CuttingProposalStatus.FAILED,
        thongBaoMo: '>=1',
        coDongMuaTieuHao: true,
        thongBaoMuaNgoaiSatLoi: 0,
      });
    });

    it('D2: lệnh đã HUỶ có lượt CALCULATING mồ côi -> FAILED nhưng không chạy lại bước mua ngoài sắt và không báo CUTTING_SOLVE_INTERRUPTED', async () => {
      const o = await mkOrphan('D2', true);
      const linesBefore = await consumableLinesOf(o);

      await failInterrupted();

      const status = (
        await h.prisma.cuttingProposal.findUniqueOrThrow({ where: { id: o.orphanId } })
      ).status;
      expect({
        phuongAn: status,
        dongMuaTieuHaoDoi: (await consumableLinesOf(o)) - linesBefore,
        thongBaoMo: await openNotices('CUTTING_SOLVE_INTERRUPTED', { piId: o.piId }),
      }).toEqual({ phuongAn: CuttingProposalStatus.FAILED, dongMuaTieuHaoDoi: 0, thongBaoMo: 0 });
    });

    it('I: thông báo CUTTING_SOLVE_INTERRUPTED đóng tay được (manualResolve không báo 400)', async () => {
      const o = await mkOrphan('I');
      await failInterrupted();
      const notice = await h.prisma.notification.findFirst({
        where: {
          type: 'CUTTING_SOLVE_INTERRUPTED',
          entityType: 'PRODUCTION_INVOICE',
          entityId: o.piId.toString(),
          recipients: { some: { userId: o.adminId } },
        },
      });
      expect(notice).not.toBeNull();

      const closed = await h.notifications
        .manualResolve(notice?.id ?? '', o.adminId)
        .then(() => 'dong-duoc')
        .catch((e: unknown) => (e as { message?: string }).message ?? String(e));

      expect(closed).toBe('dong-duoc');
    });
  });

  // ---------------------------------------------------------------------------------------------
  // Lỗi C: chốt Fi6 khai trong định mức mảnh
  // ---------------------------------------------------------------------------------------------
  describe('C. Chốt Fi6 khai trong định mức mảnh', () => {
    /**
     * Vật tư "chốt Fi6" (ra) + công thức từ "sắt phi Fi6" (vào, 5 chốt / cây); mảnh dùng 2 chốt / mảnh; PI 10 bộ.
     * `shared` = công thức ĐÃ BẬT tồn chung (lỗi C phần 1, 07/12/2026: chốt khai trong định mức mảnh đi theo tồn chung, không còn
     * "bỏ qua chờ quyết"): PI gán xưởng + SKU đã duyệt (nhu cầu tồn chung chỉ tính SKU đã duyệt có xưởng).
     */
    const mkChot = async (t: string, includeInWeaving: boolean, shared = false) => {
      const inputId = await mkMaterial(`${t}-SATPHI`);
      const outputId = await mkMaterial(`${t}-CHOT`, 'cai');
      const recipe = await h.prisma.materialYieldRecipe.create({
        data: {
          outputMaterialId: outputId,
          inputMaterialId: inputId,
          piecesPerBar: 5,
          ...(shared ? { sharedPoolSince: new Date(Date.now() - 3_600_000) } : {}),
        },
      });
      w.ids.recipes.push(recipe.id);
      revNo += 1;
      const rev = await w.makeBomRevision(revNo, []);
      await h.prisma.pieceMaterialItem.create({
        data: {
          bomRevisionId: rev,
          mfgProductId: w.mfgProductId,
          pieceId: w.pieceCut,
          materialId: outputId,
          qtyPerPiece: 2,
          includeInWeaving,
        },
      });
      const world = await w.newInvoice({
        quantities: [10],
        workshopId: shared ? w.ws.id : null,
        bomRevisionIds: [rev],
      });
      if (shared) {
        await h.prisma.productionInvoiceItem.updateMany({
          where: { id: { in: world.itemIds } },
          data: { prodApprovalStatus: 'APPROVED' },
        });
      }
      return { inputId, piId: world.piId };
    };

    const buyLines = async (c: { inputId: bigint; piId: bigint }) => {
      const rows = await h.prisma.purchaseProposalItem.findMany({
        where: { materialId: c.inputId, proposal: { productionInvoiceId: c.piId } },
      });
      return {
        soDong: rows.length,
        tongCayCanMua: rows.reduce((sum, r) => sum + r.buyQty.toNumber(), 0),
      };
    };

    const sharedFlags = async (c: { inputId: bigint }) =>
      (await h.prisma.purchaseProposalItem.findMany({ where: { materialId: c.inputId } })).map(
        (r) => r.sharedPool,
      );

    // Lỗi C phần 1: chốt Fi6 theo tồn chung -> dòng mua gộp 1 dòng "Mua tồn chung" = ceil(20 / 5 x 1,01) = 5 cây (hao hụt 1 %).
    it('C1: chốt Fi6 qtyPerPiece 2 x 10 bộ = 20 cái, includeInWeaving=false, công thức ĐÃ BẬT tồn chung -> 1 dòng mua sắt phi Fi6 tồn chung = ceil(20 / 5 x 1,01) = 5 cây, không giữ chỗ', async () => {
      const c = await mkChot('C1', false, true);

      await yieldPurchase.computeAndUpsertProposals(c.piId.toString());

      expect(await buyLines(c)).toEqual({ soDong: 1, tongCayCanMua: 5 });
      expect(await sharedFlags(c)).toEqual([true]);
      expect(
        await h.prisma.stockReservation.count({
          where: { materialId: c.inputId, status: ReservationStatus.ACTIVE },
        }),
      ).toBe(0);
    });

    it('C1-đối chứng (chưa bật): cùng dữ liệu nhưng công thức CHƯA bật tồn chung và includeInWeaving=false -> 0 dòng (luồng theo lệnh vẫn bỏ qua)', async () => {
      const c = await mkChot('C1N', false, false);

      await yieldPurchase.computeAndUpsertProposals(c.piId.toString());

      expect(await buyLines(c)).toEqual({ soDong: 0, tongCayCanMua: 0 });
    });

    it('C1-đối chứng: cùng dữ liệu nhưng includeInWeaving=true (chưa bật) -> có dòng mua theo lệnh = 4 cây (không hao hụt 1 %, không tồn chung)', async () => {
      const c = await mkChot('C1X', true);

      await yieldPurchase.computeAndUpsertProposals(c.piId.toString());

      expect(await buyLines(c)).toEqual({ soDong: 1, tongCayCanMua: 4 });
      expect(await sharedFlags(c)).toEqual([false]);
    });
  });
});
