import { HttpException } from '@nestjs/common';
import { DEFAULT_ROLES } from '../../src/common/constants/roles.constant';
import {
  BomRevisionStatus,
  CuttingProposalStatus,
  Prisma,
  ProductionOrderFloorStage,
  ReservationStatus,
  StockLedgerRefType,
} from '../../src/generated/prisma/client';
import { CuttingProposalsService } from '../../src/modules/cutting-proposals/cutting-proposals.service';
import { SolverClientService } from '../../src/modules/cutting-proposals/solver-client.service';
import { propose } from '../../src/modules/cutting-proposals/solver-ts';
import { ProposeRequest } from '../../src/modules/cutting-proposals/solver-ts/types';
import { ProductionInvoicesService } from '../../src/modules/production-invoices/production-invoices.service';
import { ProductionOrdersService } from '../../src/modules/production-orders/production-orders.service';
import { runCheck } from './data-health-vong3.fixture';
import { P1Harness, P1World, createHarness, msg } from './p1-kcs.fixture';

/**
 * 26/12/2026 - lệnh có phương án cắt tính TRƯỚC khi Giám đốc duyệt, duyệt xong mà bước tạo lệnh sản xuất / duyệt phương án lỗi, rồi
 * định mức đổi hoặc cây lẻ bị lệnh khác lấy. Đi hết vòng "Tạo lại" -> "Tính lại" -> phương án mới được duyệt trên Postgres TEST,
 * bộ giải chạy thật (gọi thẳng trong tiến trình thay cho worker). Ca "(canh)" xanh cả trước và sau sửa. Tự dọn ở afterAll.
 */
jest.setTimeout(120_000);

const HOUR = 3_600_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Sku {
  productId: bigint;
  pieceId: bigint;
  code: string;
  revId: bigint;
}

interface Case {
  piId: bigint;
  code: string;
  materialId: bigint;
  specId: bigint;
  skus: Sku[];
  itemIds: bigint[];
  planId: bigint;
}

describe('Phương án tính trước đã cũ: "Tạo lại" rồi "Tính lại" (integration, real Postgres)', () => {
  let h: P1Harness;
  let w: P1World;
  let cutting: CuttingProposalsService;
  let invoices: ProductionInvoicesService;
  let whId: bigint;
  let createdConfig = false;
  let solve: jest.SpyInstance;

  const tag = `pac-${Date.now()}`;
  let seq = 0;
  const productIds: bigint[] = [];

  beforeAll(async () => {
    h = await createHarness({ realEmit: true });
    w = new P1World(h, tag);
    await w.init();
    const get = <T>(token: new (...args: never[]) => T): T =>
      h.moduleRef.get(token, { strict: false });
    cutting = get(CuttingProposalsService);
    invoices = get(ProductionInvoicesService);
    solve = jest
      .spyOn(get(SolverClientService), 'propose')
      .mockImplementation((body) => propose(body as ProposeRequest));
    const wh = await h.prisma.warehouse.create({
      data: { code: w.code('PAC-KHO'), name: 'Kho phuong an cu' },
    });
    w.ids.warehouses.push(wh.id);
    whId = wh.id;
    await w.makeUser('adm', { roles: [DEFAULT_ROLES.ADMIN] });
    if ((await h.prisma.systemConfig.count({ where: { id: 1 } })) === 0) {
      await h.prisma.systemConfig.create({ data: { id: 1, companyName: `Cong ty ${tag}` } });
      createdConfig = true;
    }
  }, 120_000);

  afterAll(async () => {
    if (!h) return;
    const p = h.prisma;
    await (cutting as unknown as { solveQueueTail: Promise<void> }).solveQueueTail;
    if (w) {
      const { pis, materials, users } = w.ids;
      const plans = await p.cuttingProposal.findMany({
        where: {
          OR: [
            { productionInvoiceId: { in: pis } },
            { productionOrder: { productionInvoiceItem: { productionInvoiceId: { in: pis } } } },
          ],
        },
        select: { id: true },
      });
      const planIds = plans.map((r) => r.id);
      const orders = await p.productionOrder.findMany({
        where: { productionInvoiceItem: { productionInvoiceId: { in: pis } } },
        select: { id: true },
      });
      w.ids.orders.push(...orders.map((o) => o.id));
      const proposals = await p.purchaseProposal.findMany({
        where: { productionInvoiceId: { in: pis } },
        select: { id: true },
      });
      const ppIds = proposals.map((r) => r.id);
      await p.notification.deleteMany({
        where: {
          OR: [
            { entityType: 'PRODUCTION_INVOICE', entityId: { in: pis.map(String) } },
            { entityType: 'PRODUCTION_INVOICE_ITEM', entityId: { in: w.ids.items.map(String) } },
            { entityType: 'PURCHASE_PROPOSAL', entityId: { in: ppIds.map(String) } },
            { entityType: 'CUTTING_PROPOSAL', entityId: { in: planIds.map(String) } },
            { recipients: { some: { userId: { in: users } } } },
          ],
        },
      });
      await p.purchaseProposalItem.deleteMany({ where: { proposalId: { in: ppIds } } });
      await p.purchaseProposal.deleteMany({ where: { id: { in: ppIds } } });
      await p.stockReservation.deleteMany({ where: { materialId: { in: materials } } });
      await p.cuttingPlanCoverage.deleteMany({ where: { cuttingProposalId: { in: planIds } } });
      const ofPlans = { line: { cuttingProposalId: { in: planIds } } };
      await p.cuttingProposalPatternSegment.deleteMany({ where: { pattern: ofPlans } });
      await p.cuttingProposalPattern.deleteMany({ where: ofPlans });
      await p.cuttingProposalLine.deleteMany({ where: { cuttingProposalId: { in: planIds } } });
      await p.cuttingProposalItem.deleteMany({ where: { cuttingProposalId: { in: planIds } } });
      await p.cuttingProposal.deleteMany({ where: { id: { in: planIds } } });
      // Bản định mức đang dùng / ngừng dùng bị trigger chặn sửa dòng con: trả về DRAFT trước khi dọn.
      await p.bomRevision.updateMany({
        where: { mfgProductId: { in: productIds } },
        data: { status: BomRevisionStatus.DRAFT },
      });
      await w.cleanup();
      await p.mfgProduct.deleteMany({ where: { id: { in: productIds } } });
    }
    if (createdConfig) await p.systemConfig.deleteMany({ where: { id: 1 } });
    solve?.mockRestore();
    await h.close();
  }, 120_000);

  // ---------------------------------------------------------------------------------------------
  // Dựng dữ liệu
  // ---------------------------------------------------------------------------------------------

  /** Bản định mức: 1 mảnh / bộ, mỗi mảnh `perPiece` đoạn 995 mm (6 đoạn / cây 6000, hao dưới 1%). */
  const mkRev = async (
    sku: { productId: bigint; pieceId: bigint },
    revNo: number,
    specId: bigint,
    perPiece: number,
  ) => {
    const rev = await h.prisma.bomRevision.create({
      data: { mfgProductId: sku.productId, revNo, status: BomRevisionStatus.DRAFT },
    });
    w.extraBomRevisionIds.push(rev.id);
    await h.prisma.bomPiece.create({
      data: {
        bomRevisionId: rev.id,
        pieceId: sku.pieceId,
        qtyPerUnit: 1,
        needsHan: false,
        needsSon: false,
      },
    });
    await h.prisma.pieceBom.create({
      data: {
        bomRevisionId: rev.id,
        mfgProductId: sku.productId,
        pieceId: sku.pieceId,
        segmentSpecId: specId,
        qtyPerPiece: perPiece,
        processSteps: [],
      },
    });
    await h.prisma.bomRevision.updateMany({
      where: { mfgProductId: sku.productId, status: BomRevisionStatus.ACTIVE },
      data: { status: BomRevisionStatus.RETIRED },
    });
    await h.prisma.bomRevision.update({
      where: { id: rev.id },
      data: { status: BomRevisionStatus.ACTIVE },
    });
    return rev.id;
  };

  const mkSku = async (specId: bigint): Promise<Sku> => {
    seq += 1;
    const product = await h.prisma.mfgProduct.create({
      data: { factoryCode: w.code('PACSKU'), name: `SP ${seq}` },
    });
    productIds.push(product.id);
    const piece = await h.prisma.piece.create({
      data: {
        mfgProductId: product.id,
        code: w.code('PACM'),
        groupNumber: 1,
        pieceNumber: 1,
        name: `Manh ${seq}`,
      },
    });
    w.ids.pieces.push(piece.id);
    const base = { productId: product.id, pieceId: piece.id, code: product.factoryCode };
    return { ...base, revId: await mkRev(base, 1, specId, 1) };
  };

  const openStock = async (
    materialId: bigint,
    qty: number,
    lengthMm: number,
    warehouseId = whId,
  ) => {
    seq += 1;
    await h.ledger.postEntry({
      fromWarehouseId: w.supplierWhId,
      toWarehouseId: warehouseId,
      materialId,
      qty,
      refType: StockLedgerRefType.OPENING_BALANCE,
      refId: `${tag}-${seq}`,
      idempotencyKey: `${tag}-open-${seq}`,
      stockLengthMm: lengthMm,
    });
  };

  /** Lệnh sản xuất của 1 SKU, tạo từ 2 giờ trước theo bản định mức đã tính (như lúc Giám đốc duyệt). */
  const mkOrder = (c: Pick<Case, 'skus' | 'itemIds'>, i: number) =>
    h.prisma.productionOrder.create({
      data: {
        poNumber: w.code('PACPO'),
        productionInvoiceItemId: c.itemIds[i],
        mfgProductId: c.skus[i].productId,
        bomRevisionId: c.skus[i].revId,
        quantity: 60,
        createdAt: new Date(Date.now() - 2 * HOUR),
      },
    });

  /**
   * Lệnh đã duyệt (gộp 2 SKU hoặc đơn 1 SKU, mỗi SKU 60 bộ) với phương án tính trước còn nháp. `ordered`: SKU đã có lệnh sản xuất.
   * `oddBars`: phương án dùng thêm từng ấy cây lẻ 4000 mm.
   */
  const mkCase = async (opts: {
    merged: boolean;
    ordered?: number[];
    oddBars?: number;
    warehouse?: boolean;
    /** Lệnh của xưởng w.ws, sắt ở kho Phôi xưởng đó: bộ giải mới thấy cây lẻ đang có. */
    atWorkshop?: boolean;
  }): Promise<Case> => {
    const material = await h.prisma.material.create({
      data: {
        code: w.code('PACSAT'),
        name: 'Sat thu',
        unit: 'cay',
        ...(opts.warehouse === false
          ? {}
          : { warehouseId: opts.atWorkshop ? w.ws.phoiWhId : whId }),
      },
    });
    w.ids.materials.push(material.id);
    const spec = await h.prisma.segmentSpec.create({
      data: { materialId: material.id, cutLengthMm: 995 },
    });
    w.ids.specs.push(spec.id);
    const skus = [await mkSku(spec.id)];
    if (opts.merged) skus.push(await mkSku(spec.id));

    const past = new Date(Date.now() - 2 * HOUR);
    const pi = await h.prisma.productionInvoice.create({
      data: { code: w.code('PACPI'), isMerged: opts.merged, solverAllowCustomLength: false },
    });
    w.ids.pis.push(pi.id);
    const itemIds: bigint[] = [];
    for (const sku of skus) {
      const item = await h.prisma.productionInvoiceItem.create({
        data: {
          productionInvoiceId: pi.id,
          mfgProductId: sku.productId,
          quantity: 60,
          prodApprovalStatus: 'APPROVED',
          decidedAt: past,
          ...(opts.atWorkshop ? { workshopId: w.ws.id } : {}),
        },
      });
      w.ids.items.push(item.id);
      itemIds.push(item.id);
    }
    const odd = opts.oddBars ?? 0;
    const bars = 10 * skus.length;
    const plan = await h.prisma.cuttingProposal.create({
      data: {
        productionInvoiceId: pi.id,
        status: CuttingProposalStatus.DRAFT,
        requestedAt: past,
        completedAt: past,
        totalBarsAll: bars + odd,
        rawResponse: { purchase_plan: [{ material: material.id.toString(), feasible: true }] },
        items: {
          create: skus.map((sku, i) => ({
            productionInvoiceItemId: itemIds[i],
            mfgProductId: sku.productId,
            bomRevisionId: sku.revId,
            quantity: 60,
          })),
        },
        lines: {
          create: [
            {
              materialId: material.id,
              feasible: true,
              bestStockLengthMm: 6000,
              totalBars: bars + odd,
              lengthSource: 'fixed',
              patterns: {
                create: [
                  { patternIndex: 1, barCount: bars, stockLengthMm: 6000 },
                  ...(odd > 0 ? [{ patternIndex: 2, barCount: odd, stockLengthMm: 4000 }] : []),
                ],
              },
            },
          ],
        },
      },
    });
    const c = {
      piId: pi.id,
      code: pi.code,
      materialId: material.id,
      specId: spec.id,
      skus,
      itemIds,
      planId: plan.id,
    };
    for (const i of opts.ordered ?? []) await mkOrder(c, i);
    return c;
  };

  // ---------------------------------------------------------------------------------------------
  // Thao tác + đọc lại
  // ---------------------------------------------------------------------------------------------

  const outcomeOf = (p: Promise<unknown>) =>
    p.then(
      () => ({ status: 200, message: 'ok' }),
      (e: unknown) => ({
        status: e instanceof HttpException ? e.getStatus() : 500,
        message: msg(e),
      }),
    );
  /** Nút "Tạo lại" ở Lệnh sản xuất. */
  const retry = (c: Case, i = 0) =>
    outcomeOf(invoices.retryProductionOrder(c.piId.toString(), c.itemIds[i].toString(), w.admin));
  /** Nút "Tính lại" của dòng phương án tính trước ở màn Cắt sắt (dòng neo cả lệnh nên màn gọi đường theo lệnh). */
  const recalc = (c: Case) =>
    cutting.requestForInvoice(c.piId, { requestedById: w.admin, enforceQueueLimit: true });

  const planOf = (id: bigint | string) =>
    h.prisma.cuttingProposal.findUniqueOrThrow({ where: { id: BigInt(id) } });
  const settled = async (id: string) => {
    for (let i = 0; i < 300; i += 1) {
      const { status } = await planOf(id);
      if (
        status === CuttingProposalStatus.APPROVED ||
        status === CuttingProposalStatus.FAILED ||
        status === CuttingProposalStatus.SUPERSEDED
      )
        break;
      await sleep(100);
    }
    return planOf(id);
  };
  /** "Tính lại" rồi đợi hết bước cuối của lượt tính (đã duyệt, bị chặn hoặc lỗi). `during` chạy lúc bộ giải đang làm. */
  const recalcDone = async (c: Case, during?: () => Promise<unknown>) => {
    if (during) {
      solve.mockImplementationOnce(async (body: ProposeRequest) => {
        await during();
        return propose(body);
      });
    }
    let finish: () => void = () => undefined;
    const done = new Promise<void>((r) => (finish = r));
    const created = await cutting.requestForInvoice(c.piId, {
      requestedById: w.admin,
      enforceQueueLimit: true,
      onComplete: () => finish(),
    });
    await done;
    return planOf(created.id);
  };
  const finishOrders = (c: Case) =>
    h.prisma.productionOrder.updateMany({
      where: { productionInvoiceItemId: { in: c.itemIds } },
      data: { floorStage: ProductionOrderFloorStage.FINISHED },
    });
  const cancelSku = async (c: Case, i: number) => {
    await h.prisma.productionInvoiceItem.update({
      where: { id: c.itemIds[i] },
      data: { cancelledAt: new Date() },
    });
    await h.prisma.productionOrder.update({
      where: { productionInvoiceItemId: c.itemIds[i] },
      data: { status: 'CANCELLED', floorStage: ProductionOrderFloorStage.FINISHED },
    });
  };
  const statusShown = async (id: bigint | string) =>
    (await cutting.findOne(id.toString())).displayStatus;
  /** Dòng phương án dựng sẵn: lượt "Tính lại" đã xong từ trước. */
  const mkPlanRow = (data: Prisma.CuttingProposalUncheckedCreateInput) =>
    h.prisma.cuttingProposal.create({ data });
  const DAY = 24 * HOUR;
  const orderOf = (c: Case, i: number) =>
    h.prisma.productionOrder.findUnique({ where: { productionInvoiceItemId: c.itemIds[i] } });
  const steelBuy = async (c: Case) =>
    (
      await h.prisma.purchaseProposalItem.findMany({
        where: { materialId: c.materialId, proposal: { productionInvoiceId: c.piId } },
      })
    ).reduce((s, r) => s + r.buyQty.toNumber(), 0);
  const held = async (c: Case) =>
    (
      await h.prisma.stockReservation.findMany({
        where: { productionInvoiceId: c.piId, status: ReservationStatus.ACTIVE },
      })
    ).reduce((s, r) => s + r.quantity.toNumber(), 0);
  /** Từ lúc mọi SKU đã có lệnh: màn Cắt sắt ghi "Cần xử lý" -> "Tính lại" -> phương án mới được duyệt, phương án cũ bị thay. */
  const recalcToApproved = async (c: Case, expectedBars: number) => {
    // "Tạo lại" vừa bảo sang Cắt sắt: phải thấy "Cần xử lý" ngay, không chờ 60 giây.
    const view = await cutting.findOne(c.planId.toString());
    expect(view.displayStatus).toBe('NEEDS_ACTION');
    expect(view.displayReason).toContain('Tính lại');
    const before = (await cutting.countNeedsAction()) - 1;

    const created = await recalc(c);
    const plan = await settled(created.id);

    expect(plan.status).toBe(CuttingProposalStatus.APPROVED);
    expect((await planOf(c.planId)).status).toBe(CuttingProposalStatus.SUPERSEDED);
    expect(plan.totalBarsAll).toBe(expectedBars);
    expect(await cutting.countNeedsAction()).toBe(before);
    const covered = await h.prisma.cuttingPlanCoverage.findMany({
      where: { cuttingProposalId: plan.id },
    });
    expect(covered).toHaveLength(c.skus.length);
    // Bấm "Tạo lại" lần nữa: không còn gì kẹt.
    expect(await retry(c)).toEqual({ status: 200, message: 'ok' });
    return plan;
  };

  // ---------------------------------------------------------------------------------------------

  describe.each([
    ['lệnh gộp', true],
    ['lệnh đơn', false],
  ])('%s', (_label, merged) => {
    const others = merged ? [1] : [];

    it('định mức đổi sau khi duyệt: tạo lệnh theo định mức đang dùng, không duyệt phương án cũ, Tính lại ra phương án mới', async () => {
      const c = await mkCase({ merged, ordered: others });
      const v2 = await mkRev(c.skus[0], 2, c.specId, 2);
      // Chưa đủ lệnh sản xuất: "Tính lại" chưa chạy được.
      expect((await outcomeOf(recalc(c))).status).toBe(409);

      const first = await retry(c);

      expect((await orderOf(c, 0))?.bomRevisionId).toBe(v2);
      expect(first.status).toBe(409);
      expect(first.message).toContain('định mức');
      expect(first.message).toContain('vào Cắt sắt bấm Tính lại');
      expect(first.message).toContain(c.skus[0].code);
      expect(first.message).not.toMatch(/Sếp từ chối|Trả lệnh về/);
      expect((await planOf(c.planId)).status).toBe(CuttingProposalStatus.DRAFT);

      // Bấm lần 2: phương án cũ tính theo định mức cũ, vẫn không được duyệt.
      const second = await retry(c);
      expect(second.status).toBe(409);
      expect(second.message).toContain('vào Cắt sắt bấm Tính lại');
      expect((await planOf(c.planId)).status).toBe(CuttingProposalStatus.DRAFT);
      expect(await steelBuy(c)).toBe(0);
      expect(await held(c)).toBe(0);

      // SKU đổi định mức cần 2 đoạn / bộ: 120 đoạn = 20 cây, SKU kia 60 đoạn = 10 cây.
      await recalcToApproved(c, merged ? 30 : 20);
      expect(await steelBuy(c)).toBe(merged ? 30 : 20);
    });

    it('cây lẻ bị lệnh khác lấy: tạo lệnh, bấm lần 2 vẫn không duyệt, Tính lại dùng đúng tồn đang có', async () => {
      const c = await mkCase({ merged, ordered: others, oddBars: 5, atWorkshop: true });
      await openStock(c.materialId, 2, 4000, w.ws.phoiWhId);

      const first = await retry(c);

      expect((await orderOf(c, 0))?.bomRevisionId).toBe(c.skus[0].revId);
      expect(first.status).toBe(409);
      expect(first.message).toContain('cây lẻ 4000 mm');
      expect(first.message).toContain('vào Cắt sắt bấm Tính lại');
      expect(first.message).not.toMatch(/Sếp từ chối|Trả lệnh về/);

      const second = await retry(c);
      expect(second.status).toBe(409);
      expect(second.message).toContain('Tính lại');
      expect((await planOf(c.planId)).status).toBe(CuttingProposalStatus.DRAFT);
      expect(await steelBuy(c)).toBe(0);

      expect(await statusShown(c.planId)).toBe('NEEDS_ACTION');
      const plan = await settled((await recalc(c)).id);
      expect(plan.status).toBe(CuttingProposalStatus.APPROVED);
      expect((await planOf(c.planId)).status).toBe(CuttingProposalStatus.SUPERSEDED);
      // Giữ đúng 2 cây lẻ còn lại (8 đoạn), phần thiếu mua cây 6000: (120 - 8) / 6 = 19, lệnh đơn (60 - 8) / 6 = 9.
      expect(await held(c)).toBe(2);
      expect(await steelBuy(c)).toBe(merged ? 19 : 9);
      expect(plan.totalBarsAll).toBe(merged ? 21 : 11);
    });

    it('bước duyệt phương án lỗi (mọi SKU đã có lệnh) rồi cây lẻ bị lấy: màn Cắt sắt có Tính lại, ra phương án mới', async () => {
      const c = await mkCase({ merged, ordered: [0, ...others], oddBars: 5 });

      const out = await retry(c);
      expect(out.status).toBe(409);
      expect(out.message).toContain('Tính lại');

      expect(await statusShown(c.planId)).toBe('NEEDS_ACTION');
      const plan = await settled((await recalc(c)).id);
      expect(plan.status).toBe(CuttingProposalStatus.APPROVED);
      expect((await planOf(c.planId)).status).toBe(CuttingProposalStatus.SUPERSEDED);
    });

    it('(canh) phương án còn đúng: "Tạo lại" tạo lệnh theo định mức đang dùng và duyệt luôn phương án đó', async () => {
      const c = await mkCase({ merged, ordered: others });

      expect(await retry(c)).toEqual({ status: 200, message: 'ok' });

      expect((await orderOf(c, 0))?.bomRevisionId).toBe(c.skus[0].revId);
      expect((await planOf(c.planId)).status).toBe(CuttingProposalStatus.APPROVED);
      expect(await steelBuy(c)).toBe(merged ? 20 : 10);
    });

    it('(canh) vật tư chưa có Kho: vẫn chặn, không tạo lệnh', async () => {
      const c = await mkCase({ merged, ordered: others, warehouse: false });

      const out = await retry(c);

      expect(out.status).toBe(400);
      expect(out.message).toContain('chưa được cấu hình Kho');
      expect(await orderOf(c, 0)).toBeNull();
    });

    it('vừa đổi định mức vừa chưa có Kho: vẫn chặn, không tạo lệnh', async () => {
      const c = await mkCase({ merged, ordered: others, warehouse: false });
      await mkRev(c.skus[0], 2, c.specId, 2);

      const out = await retry(c);

      expect(out.status).toBe(400);
      expect(out.message).toContain('chưa được cấu hình Kho');
      expect(await orderOf(c, 0)).toBeNull();
    });

    it('"Tính lại" khi lượt trước còn chạy: báo chờ, không đẻ bản thứ hai; "Tạo lại" cũng không duyệt chen bản cũ', async () => {
      const c = await mkCase({ merged, ordered: [0, ...others] });
      let release: () => void = () => undefined;
      const gate = new Promise<void>((r) => (release = r));
      solve.mockImplementationOnce(async (body: ProposeRequest) => {
        await gate;
        return propose(body);
      });
      try {
        const running = await recalc(c);

        const again = await outcomeOf(recalc(c));
        const viaRetry = await retry(c);

        expect(again.status).toBe(409);
        expect(again.message).toContain('đang được tính lại');
        expect(viaRetry.status).toBe(409);
        expect(viaRetry.message).toContain('đang được tính lại');
        expect((await planOf(c.planId)).status).toBe(CuttingProposalStatus.DRAFT);
        release();
        expect((await settled(running.id)).status).toBe(CuttingProposalStatus.APPROVED);
        expect(await steelBuy(c)).toBe(merged ? 20 : 10);
      } finally {
        release();
      }
    });

    it('"Tính lại" lỗi rồi bấm lại thành công: bản lỗi bị thay, không còn dòng "Cần xử lý" nào', async () => {
      const c = await mkCase({ merged, ordered: [0, ...others], oddBars: 5 });
      const before = await cutting.countNeedsAction();
      solve.mockRejectedValueOnce(new Error('loi thu'));
      const failed = await settled((await recalc(c)).id);
      expect(failed.status).toBe(CuttingProposalStatus.FAILED);

      const plan = await settled((await recalc(c)).id);

      expect(plan.status).toBe(CuttingProposalStatus.APPROVED);
      expect((await planOf(failed.id)).status).toBe(CuttingProposalStatus.SUPERSEDED);
      expect(await cutting.countNeedsAction()).toBe(before - 1);
    });

    it('lệnh Kết thúc hết: lượt tính lại lỗi / vượt ngưỡng / treo đều không còn là "Cần xử lý"', async () => {
      const base = await cutting.countNeedsAction();
      const c = await mkCase({ merged, ordered: [0, ...others] });
      solve.mockRejectedValueOnce(new Error('loi thu'));
      const failed = await recalcDone(c);
      expect(failed.status).toBe(CuttingProposalStatus.FAILED);
      const over = await mkPlanRow({
        productionInvoiceId: c.piId,
        status: CuttingProposalStatus.DRAFT,
        hasOverThreshold: true,
        completedAt: new Date(Date.now() - HOUR),
      });
      const stuck = await mkPlanRow({
        productionInvoiceId: c.piId,
        status: CuttingProposalStatus.CALCULATING,
        requestedAt: new Date(Date.now() - DAY),
      });
      expect(await cutting.countNeedsAction()).toBe(base + 4);

      await finishOrders(c);

      // "Tính lại" bị từ chối nên không dòng nào được bảo bấm.
      expect((await outcomeOf(recalc(c))).status).toBe(409);
      for (const id of [c.planId, failed.id, over.id, stuck.id]) {
        expect(await statusShown(id)).toBe('SUPERSEDED');
      }
      expect(await cutting.countNeedsAction()).toBe(base);
    });

    it('mọi SKU Kết thúc trong lúc đang tính lại: không tự duyệt, không giữ / mua sắt', async () => {
      const c = await mkCase({ merged, ordered: [0, ...others] });

      const plan = await recalcDone(c, () => finishOrders(c));

      expect(plan.status).toBe(CuttingProposalStatus.DRAFT);
      expect(await steelBuy(c)).toBe(0);
      expect(await held(c)).toBe(0);
      expect(await statusShown(plan.id)).toBe('SUPERSEDED');
    });

    it('phương án tính lại vượt ngưỡng hao hụt: "Tạo lại" nói cần quản lý quyết, không bảo Tính lại nữa', async () => {
      const c = await mkCase({ merged, ordered: [0, ...others], oddBars: 5 });
      solve.mockImplementationOnce(async (body: ProposeRequest) => {
        const res = await propose(body);
        if (res.status === 'error') throw new Error(res.message);
        return {
          ...res,
          purchase_plan: res.purchase_plan.map((l) => ({ ...l, over_threshold: true })),
        };
      });
      expect((await recalcDone(c)).status).toBe(CuttingProposalStatus.DRAFT);

      const out = await retry(c);

      expect(out.status).toBe(409);
      expect(out.message).toContain('vượt ngưỡng hao hụt');
      expect(out.message).toContain('cần quản lý quyết định');
      expect(out.message).not.toContain('vào Cắt sắt bấm Tính lại');
      expect(await steelBuy(c)).toBe(0);
    });

    it('lượt tính cũ bị treo: "Tính lại" xong thì dòng treo cũng được thay', async () => {
      const base = await cutting.countNeedsAction();
      const c = await mkCase({ merged, ordered: [0, ...others] });
      const stuck = await mkPlanRow({
        productionInvoiceId: c.piId,
        status: CuttingProposalStatus.CALCULATING,
        requestedAt: new Date(Date.now() - DAY),
      });

      expect((await recalcDone(c)).status).toBe(CuttingProposalStatus.APPROVED);

      expect((await planOf(stuck.id)).status).toBe(CuttingProposalStatus.SUPERSEDED);
      expect(await cutting.countNeedsAction()).toBe(base);
    });

    it('đang tính lại mà còn bản tính lại trước duyệt lỗi: "Tạo lại" không duyệt chen bản đó', async () => {
      const c = await mkCase({ merged, ordered: [0, ...others] });
      const older = await mkPlanRow({
        productionInvoiceId: c.piId,
        status: CuttingProposalStatus.DRAFT,
        requestedAt: new Date(Date.now() - HOUR),
        completedAt: new Date(Date.now() - HOUR),
        totalBarsAll: 30,
        rawResponse: { purchase_plan: [{ material: c.materialId.toString(), feasible: true }] },
        lines: {
          create: [
            {
              materialId: c.materialId,
              feasible: true,
              bestStockLengthMm: 6000,
              totalBars: 30,
              lengthSource: 'fixed',
            },
          ],
        },
      });
      let viaRetry = { status: 0, message: '' };

      const plan = await recalcDone(c, async () => {
        viaRetry = await retry(c);
      });

      expect(viaRetry.status).toBe(409);
      expect(viaRetry.message).toContain('đang được tính lại');
      expect(plan.status).toBe(CuttingProposalStatus.APPROVED);
      expect((await planOf(older.id)).status).toBe(CuttingProposalStatus.SUPERSEDED);
      expect(await steelBuy(c)).toBe(merged ? 20 : 10);
    });

    it('(canh) định mức đổi SAU khi mọi SKU đã có lệnh: phương án vẫn khớp lệnh nên "Tạo lại" duyệt được', async () => {
      const c = await mkCase({ merged, ordered: [0, ...others] });
      await mkRev(c.skus[0], 2, c.specId, 2);

      expect(await retry(c)).toEqual({ status: 200, message: 'ok' });
      expect((await planOf(c.planId)).status).toBe(CuttingProposalStatus.APPROVED);
    });
  });

  it('lệnh gộp thiếu lệnh sản xuất của cả 2 SKU: tin lần đầu bảo tạo nốt SKU kia trước, tạo đủ mới chỉ sang Tính lại', async () => {
    const c = await mkCase({ merged: true });
    await mkRev(c.skus[0], 2, c.specId, 2);

    const first = await retry(c, 0);
    expect(await orderOf(c, 0)).not.toBeNull();
    expect(first.status).toBe(409);
    expect(first.message).toContain(`Đã tạo lệnh sản xuất cho SKU ${c.skus[0].code}`);
    expect(first.message).toContain(`SKU ${c.skus[1].code} đã duyệt nhưng chưa có lệnh sản xuất`);
    expect(first.message).not.toContain('vào Cắt sắt');

    // Màn chưa kịp tải lại nên gửi lại đúng SKU vừa có lệnh: nêu SKU còn thiếu.
    const again = await retry(c, 0);
    expect(again.status).toBe(409);
    expect(again.message).toContain(c.skus[1].code);

    const second = await retry(c, 1);
    expect(second.status).toBe(409);
    expect(second.message).toContain('vào Cắt sắt bấm Tính lại');
    expect(second.message).not.toContain('chưa có lệnh sản xuất');
    await recalcToApproved(c, 30);
  });

  it('bản "Tính lại" xong mà duyệt lỗi: "Tạo lại" duyệt bản mới, không vướng bản tính trước đã cũ', async () => {
    const c = await mkCase({ merged: true, ordered: [1] });
    await mkRev(c.skus[0], 2, c.specId, 2);
    await retry(c);
    const newer = await h.prisma.cuttingProposal.create({
      data: {
        productionInvoiceId: c.piId,
        status: CuttingProposalStatus.DRAFT,
        completedAt: new Date(),
        totalBarsAll: 30,
        rawResponse: { purchase_plan: [{ material: c.materialId.toString(), feasible: true }] },
        lines: {
          create: [
            {
              materialId: c.materialId,
              feasible: true,
              bestStockLengthMm: 6000,
              totalBars: 30,
              lengthSource: 'fixed',
            },
          ],
        },
      },
    });

    expect(await retry(c)).toEqual({ status: 200, message: 'ok' });

    expect((await planOf(newer.id)).status).toBe(CuttingProposalStatus.APPROVED);
    expect((await planOf(c.planId)).status).toBe(CuttingProposalStatus.SUPERSEDED);
    expect(await steelBuy(c)).toBe(30);
  });

  it('lệnh đơn theo luồng cũ (không có phương án neo cả lệnh): "Tính lại" theo lệnh gộp vẫn bị từ chối', async () => {
    const c = await mkCase({ merged: false, ordered: [0] });
    await h.prisma.cuttingProposal.update({
      where: { id: c.planId },
      data: { status: CuttingProposalStatus.SUPERSEDED },
    });

    expect((await outcomeOf(recalc(c))).message).toContain('không phải đợt gộp');
  });

  it('lệnh gộp: SKU kia đã có lệnh theo đúng bản đã tính rồi mới đổi định mức - phương án vẫn khớp nên duyệt luôn', async () => {
    const c = await mkCase({ merged: true, ordered: [1] });
    await mkRev(c.skus[1], 2, c.specId, 2);

    expect(await retry(c)).toEqual({ status: 200, message: 'ok' });

    expect((await planOf(c.planId)).status).toBe(CuttingProposalStatus.APPROVED);
    expect(await steelBuy(c)).toBe(20);
  });

  it('lệnh gộp mất phương án (nạp lại định mức khi còn SKU chưa có lệnh): đủ lệnh thì tính MỘT phương án cho cả lệnh', async () => {
    const c = await mkCase({ merged: true, ordered: [1] });
    await mkRev(c.skus[1], 2, c.specId, 2);
    await h.moduleRef
      .get(ProductionOrdersService, { strict: false })
      .resyncBom((await orderOf(c, 1))!.id.toString(), { reason: 'thu nap lai' }, w.admin);
    expect((await planOf(c.planId)).status).toBe(CuttingProposalStatus.SUPERSEDED);

    expect(await retry(c)).toEqual({ status: 200, message: 'ok' });

    const plans = await h.prisma.cuttingProposal.findMany({
      where: {
        id: { not: c.planId },
        OR: [
          { productionInvoiceId: c.piId },
          { productionOrder: { productionInvoiceItem: { productionInvoiceId: c.piId } } },
        ],
      },
    });
    expect(plans).toHaveLength(1);
    expect(plans[0].productionInvoiceId).toBe(c.piId);
    expect((await settled(plans[0].id.toString())).status).toBe(CuttingProposalStatus.APPROVED);
    // SKU vừa nạp lại cần 2 đoạn / bộ: 20 cây, SKU kia 10 cây.
    expect(await steelBuy(c)).toBe(30);
  });

  it('lệnh gộp mất phương án, đủ lệnh sản xuất mà không có phương án nào: "Tạo lại" tính phương án cho cả lệnh', async () => {
    const c = await mkCase({ merged: true, ordered: [0, 1] });
    await h.prisma.cuttingProposal.update({
      where: { id: c.planId },
      data: { status: CuttingProposalStatus.SUPERSEDED },
    });

    expect(await retry(c)).toEqual({ status: 200, message: 'ok' });

    const plan = await h.prisma.cuttingProposal.findFirstOrThrow({
      where: { id: { not: c.planId }, productionInvoiceId: c.piId },
    });
    expect((await settled(plan.id.toString())).status).toBe(CuttingProposalStatus.APPROVED);
    expect(await steelBuy(c)).toBe(20);
  });

  it('có SKU huỷ sau lúc tính mà SKU còn lại đã Kết thúc: không báo "Cần xử lý", "Tính lại" bị từ chối', async () => {
    const c = await mkCase({ merged: true, ordered: [0, 1] });
    await h.prisma.productionInvoiceItem.update({
      where: { id: c.itemIds[1] },
      data: { cancelledAt: new Date() },
    });
    await h.prisma.productionOrder.update({
      where: { productionInvoiceItemId: c.itemIds[1] },
      data: { status: 'CANCELLED' },
    });
    await h.prisma.productionOrder.update({
      where: { productionInvoiceItemId: c.itemIds[0] },
      data: { floorStage: ProductionOrderFloorStage.FINISHED },
    });

    expect(await statusShown(c.planId)).toBe('SUPERSEDED');
    const out = await outcomeOf(recalc(c));
    expect(out.status).toBe(409);
    expect(out.message).toContain('đã Kết thúc');
    expect(await steelBuy(c)).toBe(0);
  });

  it('lệnh đã Kết thúc hết còn bản nháp cũ: không báo "Cần xử lý"', async () => {
    const c = await mkCase({ merged: false, ordered: [0] });
    const before = await cutting.countNeedsAction();
    await h.prisma.productionOrder.updateMany({
      where: { productionInvoiceItemId: c.itemIds[0] },
      data: { floorStage: ProductionOrderFloorStage.FINISHED },
    });

    expect(await statusShown(c.planId)).toBe('SUPERSEDED');
    expect(await cutting.countNeedsAction()).toBe(before - 1);
  });

  it('lệnh gộp huỷ SKU trong lúc đang tính lại: không tự duyệt phương án dư cây, báo Admin, Tính lại lần nữa ra đúng số', async () => {
    const c = await mkCase({ merged: true, ordered: [0, 1] });

    const surplus = await recalcDone(c, () => cancelSku(c, 1));

    expect(surplus.status).toBe(CuttingProposalStatus.DRAFT);
    expect(await steelBuy(c)).toBe(0);
    expect(await statusShown(surplus.id)).toBe('NEEDS_ACTION');
    expect(
      await h.prisma.notificationRecipient.count({
        where: {
          resolvedAt: null,
          notification: { dedupeKey: `PRESOLVED_CUTTING_APPROVE_FAILED:${c.piId}` },
        },
      }),
    ).toBeGreaterThan(0);

    const plan = await recalcDone(c);
    expect(plan.status).toBe(CuttingProposalStatus.APPROVED);
    expect(plan.totalBarsAll).toBe(10);
    expect(await steelBuy(c)).toBe(10);
  });

  describe('lệnh đơn theo luồng cũ: phương án neo từng lệnh sản xuất', () => {
    const mkOldFlow = async () => {
      const c = await mkCase({ merged: false, ordered: [0] });
      await h.prisma.cuttingProposal.update({
        where: { id: c.planId },
        data: { status: CuttingProposalStatus.SUPERSEDED },
      });
      return { c, orderId: (await orderOf(c, 0))!.id };
    };
    /** Nút "Tính lại" của dòng neo lệnh sản xuất. */
    const recalcOrder = (orderId: bigint, onComplete?: () => void) =>
      cutting.requestForOrder(orderId, {
        requestedById: w.admin,
        enforceQueueLimit: true,
        onComplete,
      });

    it('bấm "Tính lại" lần hai khi lượt trước còn chạy: báo chờ, chỉ một phương án được duyệt', async () => {
      const base = await cutting.countNeedsAction();
      const { c, orderId } = await mkOldFlow();
      let again = { status: 0, message: '' };
      solve.mockImplementationOnce(async (body: ProposeRequest) => {
        again = await outcomeOf(recalcOrder(orderId));
        return propose(body);
      });

      const plan = await settled((await recalcOrder(orderId)).id);

      expect(again.status).toBe(409);
      expect(again.message).toContain('đang được tính lại');
      expect(plan.status).toBe(CuttingProposalStatus.APPROVED);
      expect(await h.prisma.cuttingProposal.count({ where: { productionOrderId: orderId } })).toBe(
        1,
      );
      expect(await steelBuy(c)).toBe(10);
      expect(await cutting.countNeedsAction()).toBe(base);
    });

    it('lệnh sản xuất đã Kết thúc: "Tính lại" bị từ chối, dòng lỗi cũ không còn là "Cần xử lý"', async () => {
      const base = await cutting.countNeedsAction();
      const { c, orderId } = await mkOldFlow();
      const failed = await mkPlanRow({
        productionOrderId: orderId,
        status: CuttingProposalStatus.FAILED,
        errorMessage: 'loi thu',
      });
      expect(await cutting.countNeedsAction()).toBe(base + 1);
      await finishOrders(c);

      const out = await outcomeOf(recalcOrder(orderId));

      expect(out.status).toBe(409);
      expect(out.message).toContain('đã Kết thúc');
      expect(await statusShown(failed.id)).toBe('SUPERSEDED');
      expect(await cutting.countNeedsAction()).toBe(base);
    });

    it('lệnh sản xuất Kết thúc trong lúc đang tính: không tự duyệt, không giữ / mua sắt', async () => {
      const { c, orderId } = await mkOldFlow();
      solve.mockImplementationOnce(async (body: ProposeRequest) => {
        await finishOrders(c);
        return propose(body);
      });
      let finish: () => void = () => undefined;
      const done = new Promise<void>((r) => (finish = r));

      const created = await recalcOrder(orderId, () => finish());
      await done;

      expect((await planOf(created.id)).status).toBe(CuttingProposalStatus.DRAFT);
      expect(await steelBuy(c)).toBe(0);
      expect(await held(c)).toBe(0);
    });
  });

  it('Kiểm tra dữ liệu: SKU đã duyệt chưa có lệnh sản xuất thì ra; có lệnh, đã huỷ, vừa duyệt thì không', async () => {
    const c = await mkCase({ merged: true, ordered: [1] });
    const cancelled = await mkCase({ merged: false });
    await h.prisma.productionInvoiceItem.update({
      where: { id: cancelled.itemIds[0] },
      data: { cancelledAt: new Date() },
    });
    const fresh = await mkCase({ merged: false });
    await h.prisma.productionInvoiceItem.update({
      where: { id: fresh.itemIds[0] },
      data: { decidedAt: new Date() },
    });

    const rows = await runCheck(h.prisma, 'APPROVED_SKU_NO_ORDER');
    const keys = rows.map((r) => r.entity_key);

    expect(rows.find((r) => r.entity_key === `item:${c.itemIds[0]}`)).toMatchObject({
      sku: c.skus[0].code,
    });
    for (const id of [c.itemIds[1], cancelled.itemIds[0], fresh.itemIds[0]]) {
      expect(keys).not.toContain(`item:${id}`);
    }
  });
});
