import {
  MfgStage,
  PieceStepBundleStatus,
  ProcessStep,
  ProductionBatchStatus,
  PurchaseProposalStatus,
} from '../../src/generated/prisma/client';
import { NOT_CANCELLED_ORDER } from '../../src/common/utils/cancelled-order.util';
import { MaterialYieldIssuesService } from '../../src/modules/material-yield-issues/material-yield-issues.service';
import { MaterialYieldRecipeIssuesService } from '../../src/modules/material-yield-recipes/material-yield-recipe-issues.service';
import { MaterialYieldRecipeProductionService } from '../../src/modules/material-yield-recipes/material-yield-recipe-production.service';
import { ConsumableMaterialPurchaseService } from '../../src/modules/production-invoices/consumable-material-purchase.service';
import { MaterialYieldRecipePurchaseService } from '../../src/modules/production-invoices/material-yield-recipe-purchase.service';
import {
  DemandOrder,
  PreviewContext,
  loadPreviewExistingItems,
  toDemandOrder,
} from '../../src/modules/production-invoices/non-steel-demand.util';
import { OrderCancellationService } from '../../src/modules/production-invoices/order-cancellation/order-cancellation.service';
import { PieceMaterialYieldPurchaseService } from '../../src/modules/production-invoices/piece-material-yield-purchase.service';
import { ProductionInvoicesService } from '../../src/modules/production-invoices/production-invoices.service';
import { LenhRef, LoiC, URL_IMG } from './loi-c.fixture';
import { P1Harness, P1World, createHarness, lockSql, raceWith, rowLockSql } from './p1-kcs.fixture';
import { SoLe } from './so-le-hang-dem.fixture';

/**
 * 24/12/2026: mua theo CÂY / TẤM (vật tư theo mảnh, công thức theo lệnh) - nhận hàng quy đổi ra số lẻ rồi tính lại thì không mua
 * thừa, và số xem trước ở màn duyệt lệnh khớp số ghi. Service thật trên Postgres TEST; dữ liệu tự dựng (hậu tố riêng), tự dọn.
 */
jest.setTimeout(240_000);

const tag = `mtc-${Date.now()}`;

type Flow = 'theo mảnh' | 'theo công thức';

describe('Mua theo cây / tấm: nhận ra số lẻ rồi tính lại (service + Postgres thật)', () => {
  let h: P1Harness;
  let w: P1World;
  let L: LoiC;
  let S: SoLe;
  let weavingPointId: bigint;

  beforeAll(async () => {
    h = await createHarness();
    w = new P1World(h, tag);
    await w.init();
    L = new LoiC(h, w, tag);
    await L.init();
    S = new SoLe(h, w, L, tag);
    await S.ensureConfigRow();
    weavingPointId = (
      await h.prisma.weavingPoint.create({
        data: { code: w.code('DAN'), fullName: 'Điểm đan thử' },
      })
    ).id;
  }, 120_000);

  afterAll(async () => {
    if (weavingPointId) {
      await h.prisma.weavingIssueMaterial.deleteMany({ where: { weavingPointId } });
      await h.prisma.weavingIssue.deleteMany({ where: { weavingPointId } });
      await h.prisma.weavingPoint.delete({ where: { id: weavingPointId } });
    }
    if (S) await S.cleanup();
    if (h) await h.close();
  }, 120_000);

  const svc = (flow: Flow) => ({
    piece: h.moduleRef.get(PieceMaterialYieldPurchaseService, { strict: false }),
    recipe: h.moduleRef.get(MaterialYieldRecipePurchaseService, { strict: false }),
    flow,
  });

  /** Lệnh mới dùng lại định mức có sẵn, mỗi SKU 1 bản (cùng mảnh, cùng vật tư ra với lệnh gốc). */
  async function lenhCungDinhMuc(
    skus: { goc: LenhRef; qty: number }[],
    workshopId = L.wsX.id,
  ): Promise<LenhRef> {
    const world = await w.newInvoice({
      quantities: skus.map((x) => x.qty),
      workshopId,
      bomRevisionIds: skus.map((x) => x.goc.bomRevisionId),
    });
    await h.prisma.productionInvoiceItem.updateMany({
      where: { id: { in: world.itemIds } },
      data: { prodApprovalStatus: 'APPROVED' },
    });
    return { ...world, pieceId: skus[0].goc.pieceId, bomRevisionId: skus[0].goc.bomRevisionId };
  }

  /** Lệnh cần đúng `need` đơn vị vật tư mua (1 bộ = 1 cây). */
  async function mk(flow: Flow, need: number, extra: { wastePct?: number; roundUp?: boolean }) {
    if (flow === 'theo mảnh') {
      const mat = await L.mkMaterial('MANH', 'Cây', extra);
      const lenh = await L.mkLenh({
        recipes: [],
        qty: need,
        legacyYield: [{ materialId: mat.id, piecesPerBar: 1, qtyPerPiece: 1 }],
      });
      const more = (qty: number) =>
        L.mkLenh({
          recipes: [],
          qty,
          legacyYield: [{ materialId: mat.id, piecesPerBar: 1, qtyPerPiece: 1 }],
        });
      return {
        materialId: mat.id,
        lenh,
        more,
        /** Phiếu xuất cây cho lệnh (service thật). */
        issue: async (l: LenhRef, qty: number) => {
          await h.moduleRef
            .get(MaterialYieldIssuesService, { strict: false })
            .create(
              l.orderIds[0].toString(),
              { materialId: mat.id.toString(), issuedQty: qty },
              w.admin,
              null,
              S.key('xuat'),
            );
        },
        /** Phôi làm xong, KCS đạt `qty` mảnh của lệnh. */
        made: async (l: LenhRef, qty: number) => {
          await h.prisma.productionBatch.create({
            data: {
              stage: MfgStage.PHOI,
              productionOrderId: l.orderIds[0],
              pieceId: l.pieceId,
              reportedQty: qty,
              status: ProductionBatchStatus.QC_DONE,
              reportedById: w.workerA,
            },
          });
        },
        /** Mảnh cùng loại đã đạt sẵn, do lệnh KHÁC làm (tồn dùng chung). */
        readyFromOthers: async (l: LenhRef, qty: number) => {
          const other = await more(1);
          await h.prisma.productionBatch.create({
            data: {
              stage: MfgStage.PHOI,
              productionOrderId: other.orderIds[0],
              pieceId: l.pieceId,
              reportedQty: qty,
              status: ProductionBatchStatus.QC_DONE,
              reportedById: w.workerA,
            },
          });
        },
        /** Mảnh rời kho cho lệnh (xuất đan). */
        take: async (l: LenhRef, qty: number) => {
          await h.prisma.weavingIssue.create({
            data: {
              productionOrderId: l.orderIds[0],
              pieceId: l.pieceId,
              weavingPointId,
              qty,
              issuedById: w.admin,
            },
          });
        },
      };
    }
    const recipe = await L.mkRecipe('CT', {
      ppb: 1,
      inUnit: 'Cây',
      outUnit: 'Cái',
      since: null,
      inputWastePct: extra.wastePct,
      inputRoundUp: extra.roundUp,
    });
    // Như dữ liệu thật: vật tư ra là "vật tư thành phẩm" nên luồng tiêu hao không mua thẳng nó.
    await h.prisma.material.update({
      where: { id: recipe.outputId },
      data: { steelSubGroup: 'FINISHED_COMPONENT' },
    });
    const lenh = await L.mkLenh({
      recipes: [{ outputId: recipe.outputId, qtyPerPiece: 1, includeInWeaving: true }],
      qty: need,
    });
    const more = (qty: number) =>
      L.mkLenh({
        recipes: [{ outputId: recipe.outputId, qtyPerPiece: 1, includeInWeaving: true }],
        qty,
      });
    return {
      materialId: recipe.inputId,
      lenh,
      more,
      issue: async (l: LenhRef, qty: number) => {
        await h.moduleRef
          .get(MaterialYieldRecipeIssuesService, { strict: false })
          .create(
            l.piId.toString(),
            { recipeId: recipe.recipeId.toString(), issuedQty: qty },
            w.admin,
            null,
            S.key('xuat'),
          );
      },
      made: async (l: LenhRef, qty: number) => {
        const production = h.moduleRef.get(MaterialYieldRecipeProductionService, { strict: false });
        const { id } = await h.prisma.materialYieldStepBundle.create({
          data: {
            productionInvoiceId: l.piId,
            recipeId: recipe.recipeId,
            step: ProcessStep.CAT,
            qty,
            status: PieceStepBundleStatus.QC_PASSED,
            submittedById: w.workerA,
          },
        });
        const row = await production.findOneBundleRowOrThrow(id.toString());
        await h.prisma.$transaction((tx) =>
          production.finalizeRecipeOutputIfLastStepComplete(tx, row, 0, w.admin),
        );
      },
      readyFromOthers: (_l: LenhRef, qty: number) => L.stock(recipe.outputId, L.wsX.phoiWhId, qty),
      /** Vật tư ra xuất đan cho lệnh. */
      take: async (l: LenhRef, qty: number) => {
        await h.prisma.weavingIssueMaterial.create({
          data: {
            productionOrderId: l.orderIds[0],
            pieceId: l.pieceId,
            weavingPointId,
            materialId: recipe.outputId,
            qty,
          },
        });
        await L.stock(recipe.outputId, L.wsX.phoiWhId, -qty);
      },
    };
  }

  /**
   * 1 lệnh 2 SKU: SKU 1 cần `q1` hàng P1, SKU 2 cần `q2` hàng P2; P1 và P2 (mảnh / vật tư ra) cùng cắt từ 1 vật tư, 1 cây ra 1.
   */
  async function mkHaiHang(flow: Flow, q1: number, q2: number) {
    if (flow === 'theo mảnh') {
      const mat = await L.mkMaterial('CHUNG', 'Cây', {});
      const legacyYield = [{ materialId: mat.id, piecesPerBar: 1, qtyPerPiece: 1 }];
      const p1 = await L.mkLenh({ recipes: [], qty: 1, legacyYield });
      const p2 = await L.mkLenh({ recipes: [], qty: 1, legacyYield });
      const lenh = await lenhCungDinhMuc([
        { goc: p1, qty: q1 },
        { goc: p2, qty: q2 },
      ]);
      const khac = await L.mkLenh({ recipes: [], qty: 1 });
      const batch = (productionOrderId: bigint, pieceId: bigint, reportedQty: number) =>
        h.prisma.productionBatch.create({
          data: {
            stage: MfgStage.PHOI,
            productionOrderId,
            pieceId,
            reportedQty,
            status: ProductionBatchStatus.QC_DONE,
            reportedById: w.workerA,
          },
        });
      return {
        materialId: mat.id,
        lenh,
        issue: (qty: number) =>
          h.moduleRef
            .get(MaterialYieldIssuesService, { strict: false })
            .create(
              lenh.orderIds[0].toString(),
              { materialId: mat.id.toString(), issuedQty: qty },
              w.admin,
              null,
              S.key('xuat'),
            ),
        madeP1: (qty: number) => batch(lenh.orderIds[0], p1.pieceId, qty),
        /** Hàng P1 xuất đan cho SKU 1. */
        takeP1: async (qty: number) => {
          await h.prisma.weavingIssue.create({
            data: {
              productionOrderId: lenh.orderIds[0],
              pieceId: p1.pieceId,
              weavingPointId,
              qty,
              issuedById: w.admin,
            },
          });
        },
        spareP1: (qty: number) => batch(khac.orderIds[0], p1.pieceId, qty),
      };
    }
    const ct = { ppb: 1, inUnit: 'Cây', outUnit: 'Cái', since: null };
    const r1 = await L.mkRecipe('CT1', ct);
    const r2 = await L.mkRecipe('CT2', { ...ct, inputId: r1.inputId });
    const goc = (outputId: bigint) =>
      L.mkLenh({ recipes: [{ outputId, qtyPerPiece: 1, includeInWeaving: true }], qty: 1 });
    const lenh = await lenhCungDinhMuc([
      { goc: await goc(r1.outputId), qty: q1 },
      { goc: await goc(r2.outputId), qty: q2 },
    ]);
    return {
      materialId: r1.inputId,
      lenh,
      issue: (qty: number) =>
        h.moduleRef
          .get(MaterialYieldRecipeIssuesService, { strict: false })
          .create(
            lenh.piId.toString(),
            { recipeId: r1.recipeId.toString(), issuedQty: qty },
            w.admin,
            null,
            S.key('xuat'),
          ),
      madeP1: async (qty: number) => {
        const production = h.moduleRef.get(MaterialYieldRecipeProductionService, { strict: false });
        const { id } = await h.prisma.materialYieldStepBundle.create({
          data: {
            productionInvoiceId: lenh.piId,
            recipeId: r1.recipeId,
            step: ProcessStep.CAT,
            qty,
            status: PieceStepBundleStatus.QC_PASSED,
            submittedById: w.workerA,
          },
        });
        const row = await production.findOneBundleRowOrThrow(id.toString());
        await h.prisma.$transaction((tx) =>
          production.finalizeRecipeOutputIfLastStepComplete(tx, row, 0, w.admin),
        );
      },
      spareP1: (qty: number) => L.stock(r1.outputId, L.wsX.phoiWhId, qty),
      takeP1: async (qty: number) => {
        await h.prisma.weavingIssueMaterial.create({
          data: {
            productionOrderId: lenh.orderIds[0],
            pieceId: lenh.pieceId,
            weavingPointId,
            materialId: r1.outputId,
            qty,
          },
        });
        await L.stock(r1.outputId, L.wsX.phoiWhId, -qty);
      },
    };
  }

  const recompute = (flow: Flow, piId: bigint, lowerSignedOnDrop = false) => {
    const s = svc(flow);
    return (flow === 'theo mảnh' ? s.piece : s.recipe).computeAndUpsertProposals(piId.toString(), {
      lowerSignedOnDrop,
    });
  };

  /** Số "mua mới" của màn duyệt lệnh cho vật tư này. */
  async function preview(flow: Flow, piId: bigint, materialId: bigint): Promise<number> {
    const orders: DemandOrder[] = (
      await h.prisma.productionOrder.findMany({
        where: { productionInvoiceItem: { productionInvoiceId: piId }, ...NOT_CANCELLED_ORDER },
        include: { productionInvoiceItem: { select: { warehouseCode: true } } },
      })
    ).map(toDemandOrder);
    const ctx = new PreviewContext(await loadPreviewExistingItems(h.prisma, piId));
    const s = svc(flow);
    const out =
      flow === 'theo mảnh'
        ? await s.piece.previewDemand(piId, orders, ctx)
        : await s.recipe.previewOwnDemand(piId, orders, ctx);
    expect(out.errors).toEqual([]);
    return out.lines.find((l) => l.materialId === materialId)!.buyQty;
  }

  /** Nhận hàng có quy đổi: `rate` cây / đơn vị NCC × `units`. */
  async function receiveConverted(itemId: bigint, rate: number, units: number) {
    const slip = await L.receipts.reserveSlipCode(w.admin);
    await L.receipts.receive(
      {
        slipCode: slip.code,
        itemIds: [itemId.toString()],
        unitRateQty: rate,
        supplierUnitQty: units,
        deliveredQty: units,
        supplierSlipUrls: [URL_IMG],
        receiptSlipUrls: [URL_IMG],
      },
      w.admin,
      S.key('rcv-qd'),
      null,
    );
  }

  /** Các dòng còn PHẢI MUA (chưa ký) của vật tư. */
  const openLines = async (materialId: bigint) =>
    (await L.itemsOf(materialId))
      .filter(
        (i) =>
          i.status !== PurchaseProposalStatus.PURCHASED &&
          i.status !== PurchaseProposalStatus.PURCHASING,
      )
      .map((i) => i.buyQty.toNumber());

  it.each([false, true])(
    'đóng phần thiếu 1 vật tư: chỉ tính lại vật tư đó, dòng của vật tư khác cùng lệnh để nguyên (cây đã bỏ khỏi định mức = %s)',
    async (boCay) => {
      const mats = [];
      for (const t of ['A', 'B', 'C']) mats.push((await L.mkMaterial(`KHAC-${t}`, 'Cái', {})).id);
      const cay = await L.mkMaterial('KHAC-CAY', 'Cây', {});
      const lenh = await L.mkLenh({
        recipes: mats.map((outputId) => ({ outputId, qtyPerPiece: 1 })),
        qty: 100,
        legacyYield: [{ materialId: cay.id, piecesPerBar: 1, qtyPerPiece: 1 }],
      });
      const PI = h.moduleRef.get(ProductionInvoicesService, { strict: false });
      await PI.computeNonSteelPurchaseProposals(lenh.piId, 'test');
      const [line] = await L.itemsOf(mats[0]);
      const orderId = await S.mkOrder((await S.mkSupplier()).id, [line.id]);
      await S.approve(orderId);
      await L.receive(line.id, 40);
      // Tồn mới về của vật tư khác: chỉ lượt tính lại bình thường mới dùng tới.
      for (const id of [mats[1], cay.id]) await L.stock(id, L.wsX.phoiWhId, 30);
      if (boCay) {
        await h.prisma.pieceMaterialYield.deleteMany({
          where: { bomRevisionId: lenh.bomRevisionId },
        });
      }
      h.clearEmits();
      await S.orders.closeShortage(orderId, [line.id.toString()], 'NCC hết hàng', w.admin, [
        'ADMIN',
      ]);
      expect(await openLines(mats[0])).toEqual([60]);
      for (const id of [mats[1], mats[2], cay.id]) expect(await openLines(id)).toEqual([100]);
      expect(h.emitCalls().map((c) => c.type)).not.toContain('PURCHASE_PROPOSAL_CREATED');
    },
  );

  describe.each<Flow>(['theo mảnh', 'theo công thức'])('luồng %s', (flow) => {
    it('đã ký 100, nhận 4,027 × 10 = 40,27: tính lại 2 lần không thêm dòng mua; xem trước = 0', async () => {
      const { materialId, lenh } = await mk(flow, 100, {});
      await recompute(flow, lenh.piId);
      const [line] = await L.signAll(materialId);
      expect(line.buyQty.toNumber()).toBe(100);
      await receiveConverted(line.id, 4.027, 10);
      expect(await L.onHand(materialId, L.wsX.phoiWhId)).toBeCloseTo(40.27, 4);

      expect(await preview(flow, lenh.piId, materialId)).toBe(0);
      await recompute(flow, lenh.piId);
      await recompute(flow, lenh.piId);
      expect(await openLines(materialId)).toEqual([]);
      const signed = (await L.itemsOf(materialId)).find((i) => i.id === line.id)!;
      expect(signed.buyQty.toNumber()).toBe(100);
      expect(signed.status).toBe(PurchaseProposalStatus.PURCHASING);
    });

    it('nhận 33,3333 × 3 = 99,9999 (dòng tự đóng): tính lại không mua thêm 1 cây; xem trước = 0', async () => {
      const { materialId, lenh } = await mk(flow, 100, {});
      await recompute(flow, lenh.piId);
      const [line] = await L.signAll(materialId);
      await receiveConverted(line.id, 33.3333, 3);

      expect(await preview(flow, lenh.piId, materialId)).toBe(0);
      await recompute(flow, lenh.piId);
      expect(await openLines(materialId)).toEqual([]);
    });

    it('vật tư "giữ số lẻ khi mua", hao 5%: mua 7,35, nhận đủ 7,35, tính lại không mua thêm; xem trước = 0', async () => {
      const { materialId, lenh } = await mk(flow, 7, { wastePct: 5, roundUp: false });
      await recompute(flow, lenh.piId);
      const [line] = await L.signAll(materialId);
      expect(line.buyQty.toNumber()).toBe(7.35);
      await L.receive(line.id, 7.35);

      expect(await preview(flow, lenh.piId, materialId)).toBe(0);
      await recompute(flow, lenh.piId);
      expect(await openLines(materialId)).toEqual([]);
    });

    it('đã ký 100, nhận 40,27, đã xuất LẺ 10,5 cho lệnh: tính lại không thêm dòng mua; xem trước = 0', async () => {
      const { materialId, lenh } = await mk(flow, 100, {});
      await recompute(flow, lenh.piId);
      const [line] = await L.signAll(materialId);
      await receiveConverted(line.id, 4.027, 10);
      await recompute(flow, lenh.piId);
      await L.stock(materialId, L.wsX.phoiWhId, -10.5);
      const hold = await h.prisma.stockReservation.findFirstOrThrow({
        where: { materialId, productionInvoiceId: lenh.piId, quantity: { gte: 10.5 } },
      });
      await h.prisma.stockReservation.update({
        where: { id: hold.id },
        data: { consumedQty: 10.5 },
      });

      expect(await preview(flow, lenh.piId, materialId)).toBe(0);
      await recompute(flow, lenh.piId);
      expect(await openLines(materialId)).toEqual([]);
    });

    it('2 lệnh chung vật tư, mỗi lệnh ký 100, nhận 40,27: tính lại lệnh nào cũng không mua thừa; lệnh thứ 3 mua đúng phần thiếu', async () => {
      const { materialId, lenh: a, more } = await mk(flow, 100, {});
      const b = await more(100);
      const lines: bigint[] = [];
      for (const l of [a, b]) {
        await recompute(flow, l.piId);
        const [line] = await L.signAll(materialId);
        expect(line.buyQty.toNumber()).toBe(100);
        lines.push(line.id);
      }
      for (const id of lines) await receiveConverted(id, 4.027, 10);

      for (const l of [a, b, a]) {
        expect(await preview(flow, l.piId, materialId)).toBe(0);
        await recompute(flow, l.piId);
        expect(await openLines(materialId)).toEqual([]);
      }
      // Tồn tự do 10: lệnh mới cần 100 thì mua 90 (không phải 91 vì phần giữ chỗ lẻ của 2 lệnh kia).
      await L.stock(materialId, L.wsX.phoiWhId, 10);
      const c = await more(100);
      expect(await preview(flow, c.piId, materialId)).toBe(90);
      await recompute(flow, c.piId);
      expect(await openLines(materialId)).toEqual([90]);
      const held = await h.prisma.stockReservation.aggregate({
        where: { materialId, status: 'ACTIVE' },
        _sum: { quantity: true, consumedQty: true },
      });
      expect(
        held._sum.quantity!.toNumber() - held._sum.consumedQty!.toNumber(),
      ).toBeLessThanOrEqual(await L.onHand(materialId, L.wsX.phoiWhId));
    });

    it('vật tư giữ số lẻ, hao 1,5%: ký 101,5, nhận 64,9, tính lại không đẻ dòng mua số 0; nhận nốt thì đề xuất đóng', async () => {
      const { materialId, lenh } = await mk(flow, 100, { wastePct: 1.5, roundUp: false });
      await recompute(flow, lenh.piId);
      const [line] = await L.signAll(materialId);
      expect(line.buyQty.toNumber()).toBe(101.5);
      await L.receive(line.id, 64.9);
      await recompute(flow, lenh.piId);
      expect(await L.itemsOf(materialId)).toHaveLength(1);
      await L.receive(line.id, 36.6);
      const proposal = await h.prisma.purchaseProposal.findUniqueOrThrow({
        where: { id: line.proposalId },
      });
      expect(proposal.status).toBe(PurchaseProposalStatus.PURCHASED);
    });

    it.each([
      { ten: 'chờ về 0,7, đã đủ hàng', rate: 33.1, units: 3, them: 0, con: 50, muaLai: [] },
      { ten: 'có 0,8 tồn tự do', rate: 4.027, units: 10, them: 0.8, con: 70, muaLai: [29] },
    ])(
      'huỷ bớt SKU rồi "Đóng phần thiếu" ($ten): mua lại đúng phần thiếu thật',
      async ({ rate, units, them, con, muaLai }) => {
        const { materialId, lenh } = await mk(flow, 100, {});
        await recompute(flow, lenh.piId);
        const [line] = await L.itemsOf(materialId);
        const orderId = await S.mkOrder((await S.mkSupplier()).id, [line.id]);
        await S.approve(orderId);
        await receiveConverted(line.id, rate, units);
        if (them > 0) await L.stock(materialId, L.wsX.phoiWhId, them);

        await h.prisma.productionOrder.updateMany({
          where: { productionInvoiceItem: { productionInvoiceId: lenh.piId } },
          data: { quantity: con },
        });
        await recompute(flow, lenh.piId, true);
        await S.orders.closeShortage(orderId, [line.id.toString()], 'NCC het hang', w.admin, [
          'ADMIN',
        ]);
        // Đóng xong là tính lại ngay (24/12): dòng mua lại 28,93 thành 29 cây nguyên, chạy lại không đổi.
        expect(await openLines(materialId)).toEqual(muaLai);
        await recompute(flow, lenh.piId);
        expect(await openLines(materialId)).toEqual(muaLai);
      },
    );

    it('người mua nhập 95, nhu cầu tăng lên 100 rồi ký, huỷ SKU còn 60: số đã đặt NCC vẫn 100, nhận đủ 100', async () => {
      const { materialId, lenh } = await mk(flow, 90, {});
      const setNeed = (quantity: number) =>
        h.prisma.productionOrder.updateMany({
          where: { productionInvoiceItem: { productionInvoiceId: lenh.piId } },
          data: { quantity },
        });
      await recompute(flow, lenh.piId);
      const [line] = await L.itemsOf(materialId);
      await h.prisma.purchaseProposalItem.update({
        where: { id: line.id },
        data: { orderQty: 95 },
      });
      await setNeed(100);
      await recompute(flow, lenh.piId);
      await S.approve(await S.mkOrder((await S.mkSupplier()).id, [line.id]));

      await setNeed(60);
      await recompute(flow, lenh.piId, true);
      const [after] = await L.itemsOf(materialId);
      expect([after.buyQty.toNumber(), after.orderQty?.toNumber()]).toEqual([60, 100]);
      await L.receive(line.id, 100);
      expect(await openLines(materialId)).toEqual([]);
    });

    describe('"Đóng phần thiếu" tự tính lại lệnh', () => {
      const setNeed = (piId: bigint, quantity: number) =>
        h.prisma.productionOrder.updateMany({
          where: { productionInvoiceItem: { productionInvoiceId: piId } },
          data: { quantity },
        });
      const proposalsOf = (piId: bigint) =>
        h.prisma.purchaseProposal.count({ where: { productionInvoiceId: piId } });
      const signOne = async (itemIds: bigint[]) => {
        const orderId = await S.mkOrder((await S.mkSupplier()).id, itemIds);
        await S.approve(orderId);
        return orderId;
      };
      const close = (orderId: string, itemIds: bigint[]) =>
        S.orders.closeShortage(orderId, itemIds.map(String), 'NCC hết hàng', w.admin, ['ADMIN']);

      it('đã có dòng chưa ký 20 (thêm SKU): đóng phần thiếu 60 thì tổng còn mua 80, tính lại không đếm trùng', async () => {
        const { materialId, lenh } = await mk(flow, 100, {});
        await recompute(flow, lenh.piId);
        const [line] = await L.itemsOf(materialId);
        const orderId = await signOne([line.id]);
        await L.receive(line.id, 40);
        await setNeed(lenh.piId, 120);
        await recompute(flow, lenh.piId);
        expect(await openLines(materialId)).toEqual([20]);

        await close(orderId, [line.id]);
        expect(await openLines(materialId)).toEqual([20, 60]);
        await recompute(flow, lenh.piId);
        expect(await openLines(materialId)).toEqual([20, 60]);
        expect(await preview(flow, lenh.piId, materialId)).toBe(80);
      });

      it('đơn gộp 2 lệnh, huỷ SKU của lệnh A dư 30 cây: đóng phần thiếu của lệnh B chỉ mua lại 1', async () => {
        const { materialId, lenh: a, more } = await mk(flow, 100, {});
        const b = await more(40);
        await recompute(flow, a.piId);
        await recompute(flow, b.piId);
        const [la, lb] = await L.itemsOf(materialId);
        const orderId = await signOne([la.id, lb.id]);
        await L.receive(la.id, 100);
        await receiveConverted(lb.id, 4.685, 2); // 9,37 cây
        await setNeed(a.piId, 70);
        await recompute(flow, a.piId, true);

        await close(orderId, [lb.id]);
        expect(await openLines(materialId)).toEqual([1]);
        expect((await L.itemsOf(materialId)).at(-1)).toMatchObject({ reorderOfItemId: lb.id });
      });

      it('huỷ SKU còn 40 rồi nhu cầu tăng lại 90, NCC không giao: mua lại đủ 90', async () => {
        const { materialId, lenh } = await mk(flow, 100, {});
        await recompute(flow, lenh.piId);
        const [line] = await L.itemsOf(materialId);
        const orderId = await signOne([line.id]);
        await setNeed(lenh.piId, 40);
        await recompute(flow, lenh.piId, true);
        await setNeed(lenh.piId, 90);
        await recompute(flow, lenh.piId);
        await close(orderId, [line.id]);
        expect(await openLines(materialId)).toEqual([90]);
      });

      it('đã đủ hàng: không mua lại, không đẻ thêm đề xuất rỗng', async () => {
        const { materialId, lenh } = await mk(flow, 100, {});
        await recompute(flow, lenh.piId);
        const [line] = await L.itemsOf(materialId);
        const orderId = await signOne([line.id]);
        await L.receive(line.id, 60);
        await setNeed(lenh.piId, 50);
        await recompute(flow, lenh.piId, true);
        await close(orderId, [line.id]);
        expect(await openLines(materialId)).toEqual([]);
        expect(await proposalsOf(lenh.piId)).toBe(1);
      });

      it('phiếu xin ký của dòng mua lại: định mức = phần mua lại, không cộng hao hụt lần 2', async () => {
        const { materialId, lenh } = await mk(flow, 100, { wastePct: 3 });
        await recompute(flow, lenh.piId);
        const [line] = await L.itemsOf(materialId);
        const orderId = await signOne([line.id]);
        await L.receive(line.id, 40);
        await close(orderId, [line.id]);
        const again = (await L.itemsOf(materialId)).at(-1)!;
        expect(
          [again.buyQty, again.requiredQty, again.appliedWastePct, again.actualStock].map(Number),
        ).toEqual([63, 63, 0, 0]);
      });

      it.each([0, 30, 60])(
        'đã nhận và xuất 60, Phôi làm đạt %i: phần NCC không giao vẫn mua lại đủ 40',
        async (qty) => {
          const { materialId, lenh, issue, made } = await mk(flow, 100, {});
          await recompute(flow, lenh.piId);
          const [line] = await L.itemsOf(materialId);
          const orderId = await signOne([line.id]);
          await L.receive(line.id, 60);
          await issue(lenh, 60);
          if (qty > 0) await made(lenh, qty);

          h.clearEmits();
          await close(orderId, [line.id]);
          expect(await openLines(materialId)).toEqual([40]);
          // Đóng phần thiếu không báo lại "Đề xuất mua mới" cho mọi người mua.
          expect(h.emitCalls().map((c) => c.type)).not.toContain('PURCHASE_PROPOSAL_CREATED');
          expect(await preview(flow, lenh.piId, materialId)).toBe(40);
          await recompute(flow, lenh.piId);
          expect(await openLines(materialId)).toEqual([40]);
        },
      );

      it('đã xuất 50, có sẵn 50 mảnh / vật tư ra của lệnh khác: đủ hàng, không mua lại', async () => {
        const { materialId, lenh, issue, readyFromOthers } = await mk(flow, 100, {});
        await recompute(flow, lenh.piId);
        const [line] = await L.itemsOf(materialId);
        const orderId = await signOne([line.id]);
        await L.receive(line.id, 50);
        await issue(lenh, 50);
        await readyFromOthers(lenh, 50);
        await close(orderId, [line.id]);
        expect(await openLines(materialId)).toEqual([]);
      });

      it('NCC không giao cây nào, mảnh / vật tư ra của lệnh khác đã phủ hết 100: không mua lại', async () => {
        const { materialId, lenh, readyFromOthers } = await mk(flow, 100, {});
        await recompute(flow, lenh.piId);
        const [line] = await L.itemsOf(materialId);
        const orderId = await signOne([line.id]);
        await readyFromOthers(lenh, 100);
        await close(orderId, [line.id]);
        expect(await openLines(materialId)).toEqual([]);
      });

      it('dòng chưa ký cần 20, người mua đặt dư 100: phần còn thiếu 80 ghi đúng vào số cần của dòng đó', async () => {
        const { materialId, lenh } = await mk(flow, 100, {});
        await recompute(flow, lenh.piId);
        const [line] = await L.itemsOf(materialId);
        const orderId = await signOne([line.id]);
        await L.receive(line.id, 40);
        await setNeed(lenh.piId, 120);
        await recompute(flow, lenh.piId);
        const extra = (await L.itemsOf(materialId)).find((i) => i.id !== line.id)!;
        await h.prisma.purchaseProposalItem.update({
          where: { id: extra.id },
          data: { orderQty: 100 },
        });
        await S.mkOrder((await S.mkSupplier()).id, [extra.id]);
        await close(orderId, [line.id]);
        expect(await openLines(materialId)).toEqual([80]);
        const after = (await L.itemsOf(materialId)).find((i) => i.id === extra.id)!;
        expect([after.buyQty.toNumber(), after.orderQty?.toNumber()]).toEqual([80, 100]);
      });

      it('hao 1%, đã nhận / xuất 100 và làm đủ 100: không mua lại phần hao', async () => {
        const { materialId, lenh, issue, made } = await mk(flow, 100, { wastePct: 1 });
        await recompute(flow, lenh.piId);
        const [line] = await L.itemsOf(materialId);
        expect(line.buyQty.toNumber()).toBe(101);
        const orderId = await signOne([line.id]);
        await L.receive(line.id, 100);
        await issue(lenh, 100);
        await made(lenh, 100);
        await close(orderId, [line.id]);
        expect(await openLines(materialId)).toEqual([]);
        expect(await preview(flow, lenh.piId, materialId)).toBe(0);
        await recompute(flow, lenh.piId);
        expect(await openLines(materialId)).toEqual([]);
      });

      // Lệnh còn cần 40 lập trước / sau lệnh nhả 45 cây (huỷ SKU sau khi hàng về): số mua lại phải như nhau.
      it.each([true, false])(
        'đơn gộp, lệnh thiếu hàng lập trước = %s: dùng hết cây lệnh kia nhả ra rồi mới mua lại',
        async (thieuTruoc) => {
          const { materialId, lenh: l1, more } = await mk(flow, thieuTruoc ? 60 : 55, {});
          const l2 = await more(thieuTruoc ? 55 : 60);
          const l3 = await more(30);
          const [thieu, nha] = thieuTruoc ? [l1, l2] : [l2, l1];
          for (const l of [l1, l2, l3]) await recompute(flow, l.piId);
          const lines = await L.itemsOf(materialId);
          const lineOf = (l: LenhRef) =>
            lines.find((i) => i.proposal.productionInvoiceId === l.piId)!.id;
          const orderId = await signOne(lines.map((i) => i.id));
          await L.receive(lineOf(nha), 50);
          await setNeed(nha.piId, 5);

          await close(
            orderId,
            lines.map((i) => i.id),
          );
          // Cần 60 + 5 + 30 = 95, đã về 50.
          const total = async () => (await openLines(materialId)).reduce((s, q) => s + q, 0);
          expect(await total()).toBe(45);
          for (const l of [thieu, nha, l3]) await recompute(flow, l.piId);
          expect(await total()).toBe(45);
        },
      );

      // Phần hao không giữ chỗ: lệnh lập sau lấy mất 5 cây tự do mà lệnh trước vừa trừ vào phần hao của mình.
      it.each([true, false])(
        'đơn gộp có hao 5%, lệnh đã về đủ lập trước = %s: phần hao vẫn mua đủ',
        async (duTruoc) => {
          const {
            materialId,
            lenh: l1,
            more,
          } = await mk(flow, duTruoc ? 100 : 50, { wastePct: 5 });
          const l2 = await more(duTruoc ? 50 : 100);
          for (const l of [l1, l2]) await recompute(flow, l.piId);
          const lines = await L.itemsOf(materialId);
          const du = duTruoc ? l1 : l2;
          const orderId = await signOne(lines.map((i) => i.id));
          await L.receive(lines.find((i) => i.proposal.productionInvoiceId === du.piId)!.id, 100);
          await L.stock(materialId, L.wsX.phoiWhId, 5);
          await close(
            orderId,
            lines.map((i) => i.id),
          );
          // 105 + 52,5 trừ 105 đang có = 52,5 -> 5 cho lệnh này, 48 cho lệnh kia.
          expect((await openLines(materialId)).reduce((s, q) => s + q, 0)).toBe(53);
        },
      );

      it('đơn gộp có hao 10%, lệnh cuối nhả hàng cho lệnh trước: cả 2 lệnh vẫn mua đủ phần hao', async () => {
        const { materialId, lenh: l1, more } = await mk(flow, 100, { wastePct: 10 });
        const l2 = await more(100);
        for (const l of [l1, l2]) await recompute(flow, l.piId);
        const lines = await L.itemsOf(materialId);
        const orderId = await signOne(lines.map((i) => i.id));
        await L.receive(lines.find((i) => i.proposal.productionInvoiceId === l2.piId)!.id, 109);
        await setNeed(l2.piId, 50);
        await close(
          orderId,
          lines.map((i) => i.id),
        );
        // Cần 110 + 55, đang có 109.
        expect((await openLines(materialId)).reduce((s, q) => s + q, 0)).toBe(56);
      });

      it('duyệt đơn nháp cùng lúc đóng phần thiếu của cùng lệnh: không khoá chéo', async () => {
        const { materialId, lenh } = await mk(flow, 100, {});
        await recompute(flow, lenh.piId);
        const [line] = await L.itemsOf(materialId);
        const orderId = await signOne([line.id]);
        await L.receive(line.id, 95);
        await setNeed(lenh.piId, 120);
        await recompute(flow, lenh.piId);
        const draftLine = (await L.itemsOf(materialId)).find((i) => i.id !== line.id)!;
        const draft = await S.mkOrder((await S.mkSupplier()).id, [draftLine.id]);
        // Có hàng dư nên lượt tính lại đóng dòng trong đơn nháp và huỷ đơn rỗng đó.
        await L.stock(materialId, L.wsX.phoiWhId, 60);
        const results = await raceWith(
          h.prisma,
          [`SELECT 1 FROM stock_quant WHERE "materialId"=${materialId} FOR UPDATE`],
          [() => close(orderId, [line.id]), () => S.approve(draft)],
          { ordered: true },
        );
        const errors = results.flatMap((r) => (r.ok ? [] : [String(r.error)]));
        expect(errors.filter((e) => !e.includes('tải lại trang'))).toEqual([]);
        expect(results[0].ok).toBe(true);
      });

      /** Ký hết dòng mua đầu tiên của các lệnh vào 1 đơn. */
      const signAllOf = async (materialId: bigint, lenhs: LenhRef[]) => {
        for (const l of lenhs) await recompute(flow, l.piId);
        const lines = await L.itemsOf(materialId);
        const itemIds = lines.map((i) => i.id);
        return { itemIds, orderId: await signOne(itemIds) };
      };
      /** Còn phải mua sau khi đóng: xem trước, tính lại, đóng lại đều ra cùng số. */
      const expectOpen = async (materialId: bigint, lenh: LenhRef, qty: number) => {
        expect(await openLines(materialId)).toEqual(qty > 0 ? [qty] : []);
        expect(await preview(flow, lenh.piId, materialId)).toBe(qty);
        await recompute(flow, lenh.piId);
        expect(await openLines(materialId)).toEqual(qty > 0 ? [qty] : []);
      };

      it('cần 100, xuất 60, làm xong 60, đã lấy 30 đi dùng: vẫn phải mua 40', async () => {
        const { materialId, lenh, issue, made, take } = await mk(flow, 100, {});
        const { itemIds, orderId } = await signAllOf(materialId, [lenh]);
        await L.receive(itemIds[0], 60);
        await issue(lenh, 60);
        await made(lenh, 60);
        await take(lenh, 30);
        await close(orderId, itemIds);
        await expectOpen(materialId, lenh, 40);
      });

      it('2 hàng chung vật tư, hàng 1 đã làm 60 và lệnh khác dư 80: vẫn mua lại đủ 50 cho hàng 2', async () => {
        const x = await mkHaiHang(flow, 100, 50);
        const { itemIds, orderId } = await signAllOf(x.materialId, [x.lenh]);
        await L.receive(itemIds[0], 60);
        await x.issue(60);
        await x.madeP1(60);
        await x.spareP1(80);
        await close(orderId, itemIds);
        await expectOpen(x.materialId, x.lenh, 50);
      });

      it('SKU đã làm xong 60 rồi huỷ: cây của SKU đó không trừ vào SKU còn lại, mua lại đủ 50', async () => {
        const x = await mkHaiHang(flow, 60, 50);
        const { itemIds, orderId } = await signAllOf(x.materialId, [x.lenh]);
        await L.receive(itemIds[0], 60);
        await x.issue(60);
        await x.madeP1(60);
        await h.prisma.productionOrder.update({
          where: { id: x.lenh.orderIds[0] },
          data: { status: 'CANCELLED', floorStage: 'FINISHED' },
        });
        await recompute(flow, x.lenh.piId, true);
        expect((await L.itemsOf(x.materialId))[0].buyQty.toNumber()).toBe(110);
        await close(orderId, itemIds);
        await expectOpen(x.materialId, x.lenh, 50);
      });

      it.each([
        { x: 60, y: 0 },
        { x: 60, y: 30 },
      ])(
        '2 lệnh chung hàng, mỗi lệnh cần 100, nhận 60, lệnh X đạt $x, lệnh Y đạt $y: mỗi lệnh mua lại đủ 40',
        async ({ x, y }) => {
          const a = await mk(flow, 100, {});
          const b = await lenhCungDinhMuc([{ goc: a.lenh, qty: 100 }]);
          const { itemIds, orderId } = await signAllOf(a.materialId, [a.lenh, b]);
          for (const id of itemIds) await L.receive(id, 60);
          await a.issue(a.lenh, 60);
          await a.issue(b, 60);
          await a.made(a.lenh, x);
          if (y > 0) await a.made(b, y);
          await close(orderId, itemIds);
          expect(await openLines(a.materialId)).toEqual([40, 40]);
          for (const l of [b, a.lenh]) {
            expect(await preview(flow, l.piId, a.materialId)).toBe(40);
            await recompute(flow, l.piId);
          }
          expect(await openLines(a.materialId)).toEqual([40, 40]);
        },
      );

      it('lệnh khác làm dư 30 so với nhu cầu của nó: chỉ phần dư được trừ, mua lại 70', async () => {
        const a = await mk(flow, 100, {});
        const b = await lenhCungDinhMuc([{ goc: a.lenh, qty: 50 }]);
        await a.made(b, 80);
        const { itemIds, orderId } = await signAllOf(a.materialId, [a.lenh]);
        await close(orderId, itemIds);
        await expectOpen(a.materialId, a.lenh, 70);
      });

      it('lệnh khác đã Kết thúc: hàng còn lại của nó dùng được hết', async () => {
        const a = await mk(flow, 100, {});
        const b = await lenhCungDinhMuc([{ goc: a.lenh, qty: 50 }]);
        await a.made(b, 50);
        await h.prisma.productionOrder.update({
          where: { id: b.orderIds[0] },
          data: { floorStage: 'FINISHED' },
        });
        const { itemIds, orderId } = await signAllOf(a.materialId, [a.lenh]);
        await close(orderId, itemIds);
        await expectOpen(a.materialId, a.lenh, 50);
      });

      it('lệnh khác cần 50, làm 80, đã xuất đan 40: nó còn cần 10 nên lệnh này dùng được 30, mua lại 70', async () => {
        const a = await mk(flow, 100, {});
        const b = await lenhCungDinhMuc([{ goc: a.lenh, qty: 50 }]);
        await a.made(b, 80);
        await a.take(b, 40);
        const { itemIds, orderId } = await signAllOf(a.materialId, [a.lenh]);
        await close(orderId, itemIds);
        await expectOpen(a.materialId, a.lenh, 70);
      });

      it('lệnh khác có SKU 1 đã xuất đan 50 và Kết thúc: 50 còn lại vẫn là của SKU 2, mua lại đủ 100', async () => {
        const a = await mk(flow, 100, {});
        const b = await lenhCungDinhMuc([
          { goc: a.lenh, qty: 50 },
          { goc: a.lenh, qty: 50 },
        ]);
        await a.made(b, 100);
        await a.take(b, 50);
        await h.prisma.productionOrder.update({
          where: { id: b.orderIds[0] },
          data: { floorStage: 'FINISHED' },
        });
        const { itemIds, orderId } = await signAllOf(a.materialId, [a.lenh]);
        await close(orderId, itemIds);
        await expectOpen(a.materialId, a.lenh, 100);
      });

      if (flow === 'theo công thức') {
        it('lệnh khác làm ở xưởng kia: hàng của nó nằm kho xưởng kia, không giữ phần tồn 30 ở kho xưởng này', async () => {
          const a = await mk(flow, 100, {});
          const b = await lenhCungDinhMuc([{ goc: a.lenh, qty: 100 }], L.wsY.id);
          await a.made(b, 60);
          await a.readyFromOthers(a.lenh, 30);
          const { itemIds, orderId } = await signAllOf(a.materialId, [a.lenh]);
          await close(orderId, itemIds);
          await expectOpen(a.materialId, a.lenh, 70);
        });
      }

      it('hàng đã xuất đan cho lệnh: có sẵn 40, làm đạt 50, xuất đan 90 thì chỉ mua lại 10', async () => {
        const { materialId, lenh, issue, made, readyFromOthers, take } = await mk(flow, 100, {});
        const { itemIds, orderId } = await signAllOf(materialId, [lenh]);
        await L.receive(itemIds[0], 50);
        await issue(lenh, 50);
        await made(lenh, 50);
        await readyFromOthers(lenh, 40);
        await take(lenh, 90);
        await close(orderId, itemIds);
        await expectOpen(materialId, lenh, 10);
      });

      it('làm đạt 30, có sẵn 100, đã xuất đan 60: đủ hàng, không mua lại', async () => {
        const { materialId, lenh, issue, made, readyFromOthers, take } = await mk(flow, 100, {});
        const { itemIds, orderId } = await signAllOf(materialId, [lenh]);
        await L.receive(itemIds[0], 30);
        await issue(lenh, 30);
        await made(lenh, 30);
        await readyFromOthers(lenh, 100);
        await take(lenh, 60);
        await close(orderId, itemIds);
        await expectOpen(materialId, lenh, 0);
      });

      it('lệnh khác lấy 10 trong 24 hàng lệnh A làm ra: A mua lại 76 (90 trừ 14 còn trong kho)', async () => {
        const { materialId, lenh, issue, made, take } = await mk(flow, 90, {});
        const b = await lenhCungDinhMuc([{ goc: lenh, qty: 10 }]);
        const { itemIds, orderId } = await signAllOf(materialId, [lenh]);
        await L.receive(itemIds[0], 24);
        await issue(lenh, 24);
        await made(lenh, 24);
        await take(b, 10);
        await close(orderId, itemIds);
        await expectOpen(materialId, lenh, 76);
      });

      it('dòng chưa ký 20 người mua đặt 100, chưa vào đơn: chỉ còn 1 dòng 80 (đặt 100), dòng mua lại về 0', async () => {
        const { materialId, lenh } = await mk(flow, 100, {});
        await recompute(flow, lenh.piId);
        const [line] = await L.itemsOf(materialId);
        const orderId = await signOne([line.id]);
        await L.receive(line.id, 40);
        await setNeed(lenh.piId, 120);
        await recompute(flow, lenh.piId);
        const extra = (await L.itemsOf(materialId)).find((i) => i.id !== line.id)!;
        await h.prisma.purchaseProposalItem.update({
          where: { id: extra.id },
          data: { orderQty: 100 },
        });
        await close(orderId, [line.id]);
        const open = (await L.itemsOf(materialId)).filter((i) => i.status === 'NEW');
        expect(open.map((i) => [i.id, Number(i.buyQty), Number(i.orderQty)])).toEqual([
          [extra.id, 80, 100],
        ]);
      });

      it('định mức đã bỏ vật tư này rồi mới đóng phần thiếu: không mua lại', async () => {
        const { materialId, lenh } = await mk(flow, 100, {});
        const { itemIds, orderId } = await signAllOf(materialId, [lenh]);
        await L.receive(itemIds[0], 40);
        await h.prisma.pieceMaterialYield.deleteMany({
          where: { bomRevisionId: lenh.bomRevisionId },
        });
        await h.prisma.pieceMaterialItem.deleteMany({
          where: { bomRevisionId: lenh.bomRevisionId },
        });
        await close(orderId, itemIds);
        expect(await openLines(materialId)).toEqual([]);
      });

      it('lệnh đã Kết thúc: chỉ tách phần thiếu như cũ, không tính lại', async () => {
        const { materialId, lenh } = await mk(flow, 100, {});
        await recompute(flow, lenh.piId);
        const [line] = await L.itemsOf(materialId);
        const orderId = await signOne([line.id]);
        await L.receive(line.id, 40);
        await h.prisma.productionOrder.updateMany({
          where: { productionInvoiceItem: { productionInvoiceId: lenh.piId } },
          data: { floorStage: 'FINISHED', quantity: 70 },
        });
        await close(orderId, [line.id]);
        expect(await openLines(materialId)).toEqual([60]);
      });
    });

    describe.each([
      { ten: 'đã xuất đan hết', daXuatDan: true },
      { ten: 'còn trong kho', daXuatDan: false },
    ])('SKU 1 làm đủ 50 ($ten) rồi huỷ SKU 2 cần 50', ({ daXuatDan }) => {
      /** SKU 1: có sẵn 50 cây, đã xuất và làm xong. `stock` thêm = phần giữ chỗ cho SKU 2, thiếu thì mua. */
      const lamDuSku1 = async (stockThem: number) => {
        const x = await mkHaiHang(flow, 50, 50);
        await L.stock(x.materialId, L.wsX.phoiWhId, 50 + stockThem);
        await recompute(flow, x.lenh.piId);
        await x.issue(50);
        await x.madeP1(50);
        if (daXuatDan) await x.takeP1(50);
        return x;
      };
      const huySku2 = async (x: Awaited<ReturnType<typeof mkHaiHang>>) => {
        await h.prisma.productionOrder.update({
          where: { id: x.lenh.orderIds[1] },
          data: { status: 'CANCELLED', floorStage: 'FINISHED' },
        });
        await recompute(flow, x.lenh.piId, true);
      };
      const conGiu = async (materialId: bigint) => {
        const rows = await h.prisma.stockReservation.findMany({
          where: { materialId, status: 'ACTIVE' },
        });
        return rows.reduce((s, r) => s + r.quantity.toNumber() - r.consumedQty.toNumber(), 0);
      };

      it('dòng chưa ký 50 của SKU 2 về 0, không mua nữa', async () => {
        const x = await lamDuSku1(0);
        expect(await openLines(x.materialId)).toEqual([50]);
        await huySku2(x);
        expect(await openLines(x.materialId)).toEqual([]);
        expect(await preview(flow, x.lenh.piId, x.materialId)).toBe(0);
      });

      it('dòng đã ký 50 của SKU 2: số cần về 0, số đã đặt NCC giữ 50', async () => {
        const x = await lamDuSku1(0);
        await L.signAll(x.materialId);
        await huySku2(x);
        const signed = (await L.itemsOf(x.materialId)).filter(
          (i) => i.status === PurchaseProposalStatus.PURCHASING,
        );
        expect(signed.map((i) => [i.buyQty.toNumber(), i.orderQty?.toNumber()])).toEqual([[0, 50]]);
        expect(await openLines(x.materialId)).toEqual([]);
      });

      it('50 cây đang giữ cho SKU 2 được nhả cho lệnh khác, không mua thêm', async () => {
        const x = await lamDuSku1(50);
        expect(await conGiu(x.materialId)).toBe(50);
        await huySku2(x);
        expect(await conGiu(x.materialId)).toBe(0);
        expect(await openLines(x.materialId)).toEqual([]);
      });

      if (flow === 'theo công thức') {
        it('nguyên liệu cũng là sắt trong phương án cắt của lệnh: dòng mua sắt để nguyên', async () => {
          const x = await lamDuSku1(0);
          const { id } = await h.prisma.cuttingProposal.create({
            data: {
              productionInvoiceId: x.lenh.piId,
              status: 'APPROVED',
              lines: { create: { materialId: x.materialId } },
            },
          });
          try {
            await huySku2(x);
            expect(await openLines(x.materialId)).toEqual([50]);
          } finally {
            await h.prisma.cuttingProposalLine.deleteMany({ where: { cuttingProposalId: id } });
            await h.prisma.cuttingProposal.delete({ where: { id } });
          }
        });

        it('lượt tính thường (không phải huỷ SKU): dòng đang mua để nguyên', async () => {
          const x = await lamDuSku1(0);
          await h.prisma.productionOrder.update({
            where: { id: x.lenh.orderIds[1] },
            data: { status: 'CANCELLED', floorStage: 'FINISHED' },
          });
          await recompute(flow, x.lenh.piId);
          expect(await openLines(x.materialId)).toEqual([50]);
        });
      }
    });

    describe('nút "Tạo lại dòng mua ngoài sắt" sau khi đóng phần thiếu mà tính lại bị lỗi', () => {
      const PI = () => h.moduleRef.get(ProductionInvoicesService, { strict: false });
      /** Đóng phần thiếu 40 còn lại của đơn 100, trong lúc 1 nguồn mua lỗi. */
      const dongMaTinhLoi = async (
        sauKhiNhan: (m: Awaited<ReturnType<typeof mk>>) => Promise<void>,
      ) => {
        const m = await mk(flow, 100, {});
        await recompute(flow, m.lenh.piId);
        const [line] = await L.itemsOf(m.materialId);
        const orderId = await S.mkOrder((await S.mkSupplier()).id, [line.id]);
        await S.approve(orderId);
        await L.receive(line.id, 60);
        await sauKhiNhan(m);
        const loi = Object.values(svc(flow))
          .filter((s) => typeof s === 'object')
          .map((s) =>
            jest.spyOn(s, 'computeAndUpsertProposals').mockRejectedValueOnce(new Error('loi thu')),
          );
        try {
          await S.orders.closeShortage(orderId, [line.id.toString()], 'NCC hết hàng', w.admin, [
            'ADMIN',
          ]);
        } finally {
          for (const spy of loi) spy.mockRestore();
        }
        expect(await openLines(m.materialId)).toEqual([40]);
        return m;
      };
      const bamTaoLai = (l: LenhRef) =>
        PI().retryProductionOrder(l.piId.toString(), l.itemIds[0].toString(), w.admin);

      it('lệnh đã đủ hàng ra: bấm nút thì dòng mua lại về 0', async () => {
        const { materialId, lenh } = await dongMaTinhLoi(async (m) => {
          await m.issue(m.lenh, 60);
          await m.made(m.lenh, 60);
          await m.readyFromOthers(m.lenh, 40);
        });
        await bamTaoLai(lenh);
        expect(await openLines(materialId)).toEqual([]);
      });

      it('định mức đã bỏ vật tư: bấm nút thì dòng mua lại về 0', async () => {
        const { materialId, lenh } = await dongMaTinhLoi(async (m) => {
          const where = { bomRevisionId: m.lenh.bomRevisionId };
          await h.prisma.pieceMaterialYield.deleteMany({ where });
          await h.prisma.pieceMaterialItem.deleteMany({ where });
        });
        await bamTaoLai(lenh);
        expect(await openLines(materialId)).toEqual([]);
      });

      it('mọi SKU đã Kết thúc: báo không tính lại, không giữ chỗ thêm, dòng mua để nguyên', async () => {
        const { materialId, lenh } = await dongMaTinhLoi(async () => {});
        await L.stock(materialId, L.wsX.phoiWhId, 30);
        await h.prisma.productionOrder.updateMany({
          where: { id: { in: lenh.orderIds } },
          data: { floorStage: 'FINISHED' },
        });
        const giu = () =>
          h.prisma.stockReservation.findMany({
            where: { materialId },
            select: { id: true, quantity: true, status: true },
            orderBy: { id: 'asc' },
          });
        const truoc = await giu();
        await expect(bamTaoLai(lenh)).rejects.toThrow('đã Kết thúc');
        expect(await openLines(materialId)).toEqual([40]);
        expect(await giu()).toEqual(truoc);
      });
    });

    it('thiếu thật vẫn mua: tồn sẵn 97,5, cần 100 -> mua 3; xem trước cũng 3', async () => {
      const { materialId, lenh } = await mk(flow, 100, {});
      await L.stock(materialId, L.wsX.phoiWhId, 97.5);
      expect(await preview(flow, lenh.piId, materialId)).toBe(3);
      await recompute(flow, lenh.piId);
      expect(await openLines(materialId)).toEqual([3]);
    });
  });

  describe('nệm: định mức đổi quy cách khi quy cách cũ đã có dòng ký', () => {
    const consumable = () => h.moduleRef.get(ConsumableMaterialPurchaseService, { strict: false });
    const accIds: bigint[] = [];
    afterAll(async () => {
      await h.prisma.bomAccessoryItem.deleteMany({ where: { id: { in: accIds } } });
    });
    /** Nệm quy cách A có dòng chưa ký `chuaKy` và dòng đã ký `daKy`; rồi định mức đổi sang quy cách B, cần 80. */
    const doiQuyCach = async (chuaKy: number, daKy: number) => {
      const nem = await L.mkMaterial('NEM', 'Cái', {});
      const lenh = await L.mkLenh({ recipes: [], qty: chuaKy + daKy });
      const acc = await h.prisma.bomAccessoryItem.create({
        data: {
          bomRevisionId: lenh.bomRevisionId,
          materialId: nem.id,
          kind: 'ACCESSORY',
          qtyPerUnit: 1,
          spec: 'A',
        },
      });
      accIds.push(acc.id);
      await consumable().computeAndUpsertProposals(lenh.piId.toString());
      const [first] = await L.itemsOf(nem.id);
      const base = { proposalId: first.proposalId, materialId: nem.id, spec: 'A' };
      if (chuaKy > 0) {
        await h.prisma.purchaseProposalItem.update({
          where: { id: first.id },
          data: { buyQty: chuaKy },
        });
        await h.prisma.purchaseProposalItem.create({
          data: { ...base, buyQty: daKy, requiredQty: daKy, actualStock: 0, status: 'PURCHASING' },
        });
      } else {
        await h.prisma.purchaseProposalItem.update({
          where: { id: first.id },
          data: { status: 'PURCHASING' },
        });
      }
      await h.prisma.bomAccessoryItem.update({ where: { id: acc.id }, data: { spec: 'B' } });
      await h.prisma.productionOrder.updateMany({
        where: { id: { in: lenh.orderIds } },
        data: { quantity: 80 },
      });
      return { nem, lenh };
    };
    const lines = async (materialId: bigint) =>
      (await L.itemsOf(materialId)).map((i) => [i.spec, i.status, i.buyQty.toNumber()]);

    it.each([
      { chuaKy: 20, daKy: 60 },
      { chuaKy: 0, daKy: 100 },
    ])('A chưa ký $chuaKy, đã ký $daKy: mua đủ 80 quy cách B', async ({ chuaKy, daKy }) => {
      const { nem, lenh } = await doiQuyCach(chuaKy, daKy);
      h.clearEmits();
      await consumable().computeAndUpsertProposals(lenh.piId.toString());
      const after = await lines(nem.id);
      expect(after).toHaveLength(2);
      expect(after).toContainEqual(['A', 'PURCHASING', daKy]);
      expect(after).toContainEqual(['B', 'NEW', 80]);
      const dropped = h.emitCalls().filter((c) => c.type === 'PURCHASE_DEMAND_DROPPED');
      expect(dropped).toHaveLength(1);
      await consumable().computeAndUpsertProposals(lenh.piId.toString());
      expect(await lines(nem.id)).toEqual(after);
    });
  });

  describe('huỷ cả lệnh', () => {
    /** Lập đề nghị huỷ; hàm trả về = Giám đốc duyệt huỷ (đóng dòng mua của lệnh ngay sau đó). */
    const prepareCancel = async (l: LenhRef) => {
      const cancel = h.moduleRef.get(OrderCancellationService, { strict: false });
      const actor = { id: w.admin, roles: ['ADMIN', 'BOSS'] };
      const req = await cancel.request(actor, {
        productionOrderId: l.orderIds[0].toString(),
        reason: 'huy thu',
      });
      return () => cancel.decide(actor, req.id, { approve: true });
    };
    const draftOf100 = async () => {
      const { materialId, lenh } = await mk('theo mảnh', 100, {});
      await recompute('theo mảnh', lenh.piId);
      const [line] = await L.itemsOf(materialId);
      const orderId = await S.mkOrder((await S.mkSupplier()).id, [line.id]);
      return { materialId, lenh, line, orderId, decide: await prepareCancel(lenh) };
    };
    const race = (lineId: bigint, calls: Array<() => Promise<unknown>>) =>
      raceWith(h.prisma, [rowLockSql('purchase_proposal_items', lineId)], calls, { ordered: true });

    it('đơn đang được duyệt thì huỷ lệnh: không ghi đè dòng vừa ký', async () => {
      const { line, orderId, decide } = await draftOf100();
      const results = await race(line.id, [() => S.approve(orderId), decide]);
      expect(results.flatMap((r) => (r.ok ? [] : [String(r.error)]))).toEqual([]);
      expect(await S.row(line.id)).toMatchObject({
        status: PurchaseProposalStatus.PURCHASING,
        supplierOrderId: BigInt(orderId),
        buyQty: 0,
        orderQty: 100,
      });
    });

    it('đang huỷ lệnh thì duyệt đơn: dòng đóng, đơn rỗng tự huỷ, người duyệt được báo tải lại trang', async () => {
      const { line, orderId, decide } = await draftOf100();
      const [cancelled, approved] = await race(line.id, [decide, () => S.approve(orderId)]);
      expect(cancelled.ok).toBe(true);
      expect(String(approved.error)).toContain('tải lại trang');
      expect(await S.row(line.id)).toMatchObject({
        status: PurchaseProposalStatus.PURCHASED,
        supplierOrderId: null,
        buyQty: 0,
      });
      const order = await h.prisma.supplierOrder.findUniqueOrThrow({
        where: { id: BigInt(orderId) },
      });
      expect(order.status).toBe('CANCELLED');
    });

    describe.each<Flow>(['theo mảnh', 'theo công thức'])('đang tính lại dòng mua %s', (flow) => {
      const withStock = async () => {
        const { materialId, lenh } = await mk(flow, 100, {});
        await recompute(flow, lenh.piId);
        await L.stock(materialId, L.wsX.phoiWhId, 50);
        return { materialId, lenh, decide: await prepareCancel(lenh) };
      };
      const expectNothingHeld = async (materialId: bigint) => {
        expect(await L.activeReservations(materialId)).toBe(0);
        expect(await openLines(materialId)).toEqual([]);
      };

      it('lượt tính ghi trước, huỷ lệnh sau: nhả luôn phần vừa giữ chỗ', async () => {
        const { materialId, lenh, decide } = await withStock();
        const results = await raceWith(
          h.prisma,
          [`SELECT 1 FROM stock_quant WHERE "materialId"=${materialId} FOR UPDATE`],
          [() => recompute(flow, lenh.piId), decide],
          { ordered: true },
        );
        expect(results.flatMap((r) => (r.ok ? [] : [String(r.error)]))).toEqual([]);
        await expectNothingHeld(materialId);
      });

      it('lệnh huỷ xong giữa lúc đọc nhu cầu và lúc ghi: không ghi gì', async () => {
        const { materialId, lenh, decide } = await withStock();
        const results = await raceWith(
          h.prisma,
          [lockSql(`purchase-proposal-merge:${lenh.piId}`)],
          [() => recompute(flow, lenh.piId), decide],
          { ordered: true },
        );
        expect(results.flatMap((r) => (r.ok ? [] : [String(r.error)]))).toEqual([]);
        await expectNothingHeld(materialId);
        expect(await h.prisma.stockReservation.count({ where: { materialId } })).toBe(0);
      });
    });

    it('đóng phần thiếu của lệnh đã huỷ: không mua lại, không giữ chỗ dù kho có hàng', async () => {
      const { materialId, line, orderId, decide } = await draftOf100();
      await S.approve(orderId);
      await L.receive(line.id, 40);
      await decide();
      await L.stock(materialId, L.wsX.phoiWhId, 50);
      await S.orders.closeShortage(orderId, [line.id.toString()], 'NCC hết hàng', w.admin, [
        'ADMIN',
      ]);
      expect(await openLines(materialId)).toEqual([]);
      expect(await L.activeReservations(materialId)).toBe(0);
    });
  });
});
