import { MfgStage, PurchaseProposalStatus } from '../../src/generated/prisma/client';
import { MaterialYieldRecipesService } from '../../src/modules/material-yield-recipes/material-yield-recipes.service';
import { MaterialYieldRecipePurchaseService } from '../../src/modules/production-invoices/material-yield-recipe-purchase.service';
import { SupplierOrdersService } from '../../src/modules/purchase-proposals/supplier-orders.service';
import { OrderCancellationService } from '../../src/modules/production-invoices/order-cancellation/order-cancellation.service';
import { WorkshopMoveService } from '../../src/modules/warehouse-transfers/workshop-move.service';
import { PieceMaterialYieldPurchaseService } from '../../src/modules/production-invoices/piece-material-yield-purchase.service';
import { PurchaseProposalsService } from '../../src/modules/purchase-proposals/purchase-proposals.service';
import { SHARED_POOL_PURCHASE_FAILED_KEY } from '../../src/modules/notifications/notification-types';
import { NotificationsService } from '../../src/modules/notifications/notifications.service';
import { LoiC, LenhRef, RecipeRef } from './loi-c.fixture';
import {
  P1Harness,
  P1World,
  createHarness,
  lockSql,
  msg,
  raceWith,
  rowLockSql,
} from './p1-kcs.fixture';

/**
 * Lỗi C phần 1 (07/12/2026) - MUA GỘP tồn chung chốt / pat trên Postgres TEST thật (AC1, AC2, AC4-AC12, ca đua R1).
 * Dựng dữ liệu bằng Prisma (công thức đã bật `sharedPoolSince`, lệnh đã duyệt, tồn) rồi gọi service thật:
 * MaterialYieldRecipePurchaseService.computeAndUpsertProposals (= lượt mua chạy mỗi lần Giám đốc duyệt SKU), bossApprove, receive.
 *
 * Số của các ca: xưởng X, lệnh L1 cần 30 kg chốt, L2 cần 20 kg; tồn chốt 5; sắt phi khả dụng 10 -> L2 mua ceil((50-5) x 1,01 - 10) = 36.
 * Hao hụt 1 % là hằng số (ô "% hao hụt khi mua" = 5 KHÔNG đổi số); làm tròn 1 lần theo (xưởng, nguyên liệu).
 */
describe('Lỗi C - mua gộp tồn chung (integration, real Postgres)', () => {
  let h: P1Harness;
  let w: P1World;
  let L: LoiC;
  let yieldPurchase: MaterialYieldRecipePurchaseService;
  let pat: PieceMaterialYieldPurchaseService;
  let recipes: MaterialYieldRecipesService;
  const tag = `lcm-${Date.now()}`;
  const supplierOrderIds: bigint[] = [];
  const supplierIds: bigint[] = [];

  beforeAll(async () => {
    h = await createHarness({ realEmit: true });
    w = new P1World(h, tag);
    await w.init();
    L = new LoiC(h, w, tag);
    await L.init();
    yieldPurchase = h.moduleRef.get(MaterialYieldRecipePurchaseService, { strict: false });
    pat = h.moduleRef.get(PieceMaterialYieldPurchaseService, { strict: false });
    recipes = h.moduleRef.get(MaterialYieldRecipesService, { strict: false });
  }, 120_000);

  afterAll(async () => {
    if (!h) return;
    if (L) await L.cleanup();
    await h.prisma.supplierOrder.deleteMany({ where: { id: { in: supplierOrderIds } } });
    await h.prisma.supplierOrderCounter.deleteMany({
      where: { supplierId: { in: supplierIds } },
    });
    await h.prisma.supplier.deleteMany({ where: { id: { in: supplierIds } } });
    await h.close();
  }, 120_000);

  const compute = (l: LenhRef, opts: { lowerSignedOnDrop?: boolean } = {}) =>
    yieldPurchase.computeAndUpsertProposals(l.piId.toString(), opts);

  const shape = async (inputId: bigint) =>
    (await L.sharedLines(inputId)).map((i) => ({
      pi: i.proposal.productionInvoiceId,
      buy: i.buyQty.toNumber(),
      status: i.status,
    }));

  /** Chốt Fi6 (kg, 1:1 từ sắt phi): xưởng X, tồn chốt `outStock`, sắt phi khả dụng `inStock`. */
  const mkChot = async (
    t: string,
    o: { outStock?: number; inStock?: number; inWastePct?: number } = {},
  ): Promise<RecipeRef> => {
    const rc = await L.mkRecipe(t, { ppb: 1, inputWastePct: o.inWastePct });
    if (o.outStock !== undefined) await L.stock(rc.outputId, L.wsX.phoiWhId, o.outStock);
    if (o.inStock !== undefined) await L.stock(rc.inputId, L.wsX.phoiWhId, o.inStock);
    return rc;
  };

  const lenh = (rc: RecipeRef, kg: number, extra: { workshopId?: bigint } = {}) =>
    L.mkLenh({ recipes: [{ outputId: rc.outputId, qtyPerPiece: 1 }], qty: kg, ...extra });

  // -------------------------------------------------------------------------------------------
  // A. Bật tồn chung, phân loại (AC1, AC2, 4b-13)
  // -------------------------------------------------------------------------------------------
  describe('A. Bật / tắt tồn chung', () => {
    it('AC1: Admin bật "Theo tồn chung" -> ghi giờ bật; bật lại giữ giờ cũ', async () => {
      const rc = await L.mkRecipe('A1', { ppb: 1, since: null });
      const dto = { sharedPool: true } as unknown as Parameters<
        MaterialYieldRecipesService['update']
      >[1];

      await recipes.update(rc.recipeId.toString(), dto);
      const first = await h.prisma.materialYieldRecipe.findUniqueOrThrow({
        where: { id: rc.recipeId },
      });
      await recipes.update(rc.recipeId.toString(), dto);
      const second = await h.prisma.materialYieldRecipe.findUniqueOrThrow({
        where: { id: rc.recipeId },
      });

      expect(first.sharedPoolSince).not.toBeNull();
      expect(second.sharedPoolSince?.getTime()).toBe(first.sharedPoolSince?.getTime());
    });

    it('AC1: công thức đã bật -> lượt duyệt không tạo dòng mua / giữ chỗ THEO LỆNH cho chốt (kể cả khi định mức còn tick "đi kèm đan")', async () => {
      const rc = await mkChot('A1B', { outStock: 0, inStock: 0 });
      const l = await L.mkLenh({
        recipes: [{ outputId: rc.outputId, qtyPerPiece: 2, includeInWeaving: true }],
        qty: 10,
      });

      await compute(l);

      const items = await L.itemsOf(rc.inputId);
      expect({
        dongTheoLenh: items.filter((i) => !i.sharedPool).length,
        giuCho: await L.activeReservations(rc.inputId),
      }).toEqual({ dongTheoLenh: 0, giuCho: 0 });
    });

    it('AC2: vật tư ra đang tick "đi kèm đan" ở 1 SKU -> bật tồn chung 400, nêu mã SKU, tiếng Việt', async () => {
      const rc = await L.mkRecipe('A2', { ppb: 1, since: null });
      await L.mkLenh({
        recipes: [{ outputId: rc.outputId, qtyPerPiece: 2, includeInWeaving: true }],
        qty: 5,
      });
      const sku = await h.prisma.mfgProduct.findUniqueOrThrow({ where: { id: w.mfgProductId } });
      const dto = { sharedPool: true } as unknown as Parameters<
        MaterialYieldRecipesService['update']
      >[1];

      const err = await recipes.update(rc.recipeId.toString(), dto).then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).not.toBeNull();
      expect(msg(err)).toContain('Không bật tồn chung được');
      expect(msg(err)).toContain(rc.outputCode);
      expect(msg(err)).toContain('đi kèm đan');
      expect(msg(err)).toContain(sku.factoryCode);
      const row = await h.prisma.materialYieldRecipe.findUniqueOrThrow({
        where: { id: rc.recipeId },
      });
      expect(row.sharedPoolSince).toBeNull();
    });

    it('4b-13: tắt tồn chung khi còn tồn -> 400; hết tồn, hết dòng mua mở -> tắt được', async () => {
      const rc = await mkChot('A13', { outStock: 5, inStock: 0 });
      const off = { sharedPool: false } as unknown as Parameters<
        MaterialYieldRecipesService['update']
      >[1];

      const err = await recipes.update(rc.recipeId.toString(), off).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).not.toBeNull();
      expect(msg(err)).toContain('Không tắt tồn chung được');
      expect(
        (await h.prisma.materialYieldRecipe.findUniqueOrThrow({ where: { id: rc.recipeId } }))
          .sharedPoolSince,
      ).not.toBeNull();

      const rc2 = await mkChot('A13B');
      await recipes.update(rc2.recipeId.toString(), off);
      expect(
        (await h.prisma.materialYieldRecipe.findUniqueOrThrow({ where: { id: rc2.recipeId } }))
          .sharedPoolSince,
      ).toBeNull();
    });
  });

  // -------------------------------------------------------------------------------------------
  // B. Nhu cầu + mua gộp (AC4-AC6, AC4b)
  // -------------------------------------------------------------------------------------------
  describe('B. Số mua gộp', () => {
    it('AC4: L1 cần 30, L2 cần 20, tồn chốt 5, sắt phi khả dụng 10, ô hao hụt = 5 -> đề xuất của L2 có 1 dòng "Mua tồn chung" 36 kg chưa ký, 0 giữ chỗ', async () => {
      const rc = await mkChot('AC4', { outStock: 5, inStock: 10, inWastePct: 5 });
      const l1 = await lenh(rc, 30);
      const l2 = await lenh(rc, 20);

      await compute(l2);

      expect(await shape(rc.inputId)).toEqual([
        { pi: l2.piId, buy: 36, status: PurchaseProposalStatus.NEW },
      ]);
      expect(await L.activeReservations(rc.inputId)).toBe(0);
      expect(
        (await L.itemsOf(rc.inputId)).filter((i) => i.proposal.productionInvoiceId === l1.piId),
      ).toHaveLength(0);
    });

    it('lượt mua gộp hạ dòng nằm trong đơn nháp cùng lúc Giám đốc duyệt đơn đó: không khoá chéo', async () => {
      const rc = await mkChot('KHOA', { outStock: 0, inStock: 0 });
      const l1 = await lenh(rc, 30);
      await compute(l1);
      const [line] = await L.sharedLines(rc.inputId);
      const orders = h.moduleRef.get(SupplierOrdersService, { strict: false });
      const supplier = await h.prisma.supplier.create({ data: { name: `NCC ${tag} khoa` } });
      supplierIds.push(supplier.id);
      const draft = await orders.create(
        { supplierId: supplier.id.toString(), itemIds: [line.id.toString()] },
        w.admin,
        ['ADMIN'],
      );
      supplierOrderIds.push(BigInt(draft.id));
      await L.stock(rc.inputId, L.wsX.phoiWhId, 200);
      const l2 = await lenh(rc, 1);

      const results = await raceWith(
        h.prisma,
        [`SELECT 1 FROM purchase_proposal_items WHERE id=${line.id} FOR UPDATE`],
        [
          () => compute(l2),
          () => orders.approve(draft.id, 'https://res.cloudinary.com/x/a.jpg', w.admin, ['ADMIN']),
        ],
        { ordered: true },
      );
      expect(results[0]).toMatchObject({ ok: true });
      const errors = results.flatMap((r) => (r.ok ? [] : [msg(r.error)]));
      expect(errors.filter((e) => /deadlock|40P01/i.test(e))).toEqual([]);
      expect((await L.sharedLines(rc.inputId))[0].buyQty.toNumber()).toBe(0);
      // Đơn nháp hết dòng thì tự huỷ, không để lại đơn rỗng.
      const after = await h.prisma.supplierOrder.findUniqueOrThrow({
        where: { id: BigInt(draft.id) },
      });
      expect(after.status).toBe('CANCELLED');
    }, 20_000);

    it('2 lượt tính 2 vật tư cùng hạ dòng của 2 đề xuất theo thứ tự ngược nhau: không khoá chéo', async () => {
      const r1 = await mkChot('CHEO1', { outStock: 0, inStock: 0 });
      const r2 = await mkChot('CHEO2', { outStock: 0, inStock: 0 });
      const mk = (outs: bigint[], qty: number) =>
        L.mkLenh({ recipes: outs.map((outputId) => ({ outputId, qtyPerPiece: 1 })), qty });
      const [a1, a2] = [await mk([r1.outputId], 1), await mk([r2.outputId], 1)];
      const b = await mk([r1.outputId, r2.outputId], 20);
      const c = await mk([r1.outputId, r2.outputId], 20);
      const setQty = (l: LenhRef, quantity: number) =>
        h.prisma.productionOrder.updateMany({
          where: { id: { in: l.orderIds } },
          data: { quantity },
        });
      const only = (l: LenhRef, inputId: bigint) =>
        yieldPurchase.computeAndUpsertProposals(l.piId.toString(), {
          shortClosedMaterialIds: [inputId],
        });
      // Dòng của vật tư 1: đề xuất B lập trước C; vật tư 2: C trước B.
      for (const [inputId, first, second] of [
        [r1.inputId, b, c],
        [r2.inputId, c, b],
      ] as const) {
        await setQty(second, 0);
        await only(first, inputId);
        await setQty(second, 20);
        await only(second, inputId);
        expect((await shape(inputId)).map((i) => i.pi)).toEqual([first.piId, second.piId]);
        await L.stock(inputId, L.wsX.phoiWhId, 300);
      }

      const results = await raceWith(
        h.prisma,
        [
          `SELECT 1 FROM purchase_proposals WHERE "productionInvoiceId" IN (${b.piId}, ${c.piId}) FOR NO KEY UPDATE`,
        ],
        [() => only(a1, r1.inputId), () => only(a2, r2.inputId)],
      );
      expect(results.flatMap((r) => (r.ok ? [] : [msg(r.error)]))).toEqual([]);
      for (const { inputId } of [r1, r2]) {
        expect((await L.sharedLines(inputId)).map((i) => i.buyQty.toNumber())).toEqual([0, 0]);
      }
    });

    it('AC5: sau AC4 (36 chưa về): duyệt L3 không chốt -> không đổi; duyệt L4 cần 10 -> dòng của L4 = 10', async () => {
      const rc = await mkChot('AC5', { outStock: 5, inStock: 10 });
      await lenh(rc, 30);
      const l2 = await lenh(rc, 20);
      await compute(l2);
      const l3 = await L.mkLenh({ recipes: [], qty: 10 });

      await compute(l3);
      const afterL3 = await shape(rc.inputId);
      const l4 = await lenh(rc, 10);
      await compute(l4);

      expect(afterL3).toEqual([{ pi: l2.piId, buy: 36, status: PurchaseProposalStatus.NEW }]);
      expect(await shape(rc.inputId)).toEqual([
        { pi: l2.piId, buy: 36, status: PurchaseProposalStatus.NEW },
        { pi: l4.piId, buy: 10, status: PurchaseProposalStatus.NEW },
      ]);
    });

    it('AC6: L1 đã báo Hàn đủ số mảnh -> nhu cầu L1 = 0: L2 mua ceil(15 x 1,01 - 10) = 6', async () => {
      const rc = await mkChot('AC6A', { outStock: 5, inStock: 10 });
      const l1 = await lenh(rc, 30);
      await w.seedPieceBatch(l1, {
        pieceId: l1.pieceId,
        stage: MfgStage.HAN,
        qty: 30,
        orderId: l1.orderIds[0],
      });
      const l2 = await lenh(rc, 20);

      await compute(l2);

      expect(await shape(rc.inputId)).toEqual([
        { pi: l2.piId, buy: 6, status: PurchaseProposalStatus.NEW },
      ]);
    });

    it('AC6: L1 Kết thúc, hoặc lệnh SX của L1 huỷ -> nhu cầu L1 = 0 (6 kg)', async () => {
      const finished = await mkChot('AC6B', { outStock: 5, inStock: 10 });
      const f1 = await lenh(finished, 30);
      await h.prisma.productionOrder.updateMany({
        where: { id: { in: f1.orderIds } },
        data: { floorStage: 'FINISHED' },
      });
      const f2 = await lenh(finished, 20);
      await compute(f2);

      const cancelled = await mkChot('AC6C', { outStock: 5, inStock: 10 });
      const c1 = await lenh(cancelled, 30);
      await h.prisma.productionOrder.updateMany({
        where: { id: { in: c1.orderIds } },
        data: { status: 'CANCELLED', floorStage: 'FINISHED' },
      });
      const c2 = await lenh(cancelled, 20);
      await compute(c2);

      expect({
        ketThuc: (await shape(finished.inputId)).map((s) => s.buy),
        huy: (await shape(cancelled.inputId)).map((s) => s.buy),
      }).toEqual({ ketThuc: [6], huy: [6] });
    });

    it('AC6 (4b-16): PI nhiều SKU, 1 SKU Kết thúc -> chỉ bỏ phần SKU đó (15 + 20 = 35 -> mua 21)', async () => {
      const rc = await mkChot('AC6D', { outStock: 5, inStock: 10 });
      const l1 = await L.mkLenh({
        recipes: [{ outputId: rc.outputId, qtyPerPiece: 1 }],
        qtys: [15, 15],
      });
      await h.prisma.productionOrder.update({
        where: { id: l1.orderIds[1] },
        data: { floorStage: 'FINISHED' },
      });
      const l2 = await lenh(rc, 20);

      await compute(l2);

      expect((await shape(rc.inputId)).map((s) => s.buy)).toEqual([21]);
    });

    it('AC4b: pat X 30 + pat Y 30 cùng la tấm 90 cái/tấm -> 1 tấm (làm tròn 1 lần); vật tư la tấm "làm tròn lên" = tắt vẫn làm tròn lên', async () => {
      const x = await L.mkRecipe('AC4BX', {
        ppb: 90,
        inUnit: 'tam',
        outUnit: 'cai',
        inputRoundUp: false,
      });
      const y = await L.mkRecipe('AC4BY', {
        ppb: 90,
        inUnit: 'tam',
        outUnit: 'cai',
        inputId: x.inputId,
      });
      const l = await L.mkLenh({
        recipes: [
          { outputId: x.outputId, qtyPerPiece: 3 },
          { outputId: y.outputId, qtyPerPiece: 3 },
        ],
        qty: 10,
      });

      await compute(l);

      expect((await shape(x.inputId)).map((s) => s.buy)).toEqual([1]);
    });

    it('AC4b: 1 180 pat, tồn pat 100, la tấm khả dụng 2 -> ceil(12 x 1,01 - 2) = 11 tấm', async () => {
      const rc = await L.mkRecipe('AC4C', { ppb: 90, inUnit: 'tam', outUnit: 'cai' });
      await L.stock(rc.outputId, L.wsX.phoiWhId, 100);
      await L.stock(rc.inputId, L.wsX.phoiWhId, 2);
      const l = await lenh(rc, 1180);

      await compute(l);

      expect((await shape(rc.inputId)).map((s) => s.buy)).toEqual([11]);
    });

    it('khả dụng lẻ 10,5 kg không bị làm tròn xuống: ceil(45,45 - 10,5) = 35', async () => {
      const rc = await mkChot('AC4D', { outStock: 5, inStock: 10.5 });
      await lenh(rc, 30);
      const l2 = await lenh(rc, 20);

      await compute(l2);

      expect((await shape(rc.inputId)).map((s) => s.buy)).toEqual([35]);
    });

    it('tồn chốt ÂM (-5) làm tăng phần cần cắt: ceil(55 x 1,01 - 10) = 46', async () => {
      const rc = await mkChot('AC4E', { outStock: -5, inStock: 10 });
      await lenh(rc, 30);
      const l2 = await lenh(rc, 20);

      await compute(l2);

      expect((await shape(rc.inputId)).map((s) => s.buy)).toEqual([46]);
    });
  });

  // -------------------------------------------------------------------------------------------
  // C. Ký, nhận hàng, lượt tính theo lệnh, huỷ SKU (AC7-AC9)
  // -------------------------------------------------------------------------------------------
  describe('C. Ký / nhận / tính lại / huỷ', () => {
    it('AC7: ký + nhận 36 -> tồn sắt phi ở X +36, 0 giữ chỗ cho lệnh nào, dòng PURCHASED', async () => {
      const rc = await mkChot('AC7', { outStock: 5, inStock: 10 });
      await lenh(rc, 30);
      const l2 = await lenh(rc, 20);
      await compute(l2);

      const [item] = await L.signAll(rc.inputId);
      await L.receive(item.id, 36);

      expect(await L.onHand(rc.inputId, L.wsX.phoiWhId)).toBe(46);
      expect(await L.activeReservations(rc.inputId)).toBe(0);
      const after = await h.prisma.purchaseProposalItem.findUniqueOrThrow({
        where: { id: item.id },
      });
      expect({ status: after.status, nhan: after.receivedQty.toNumber() }).toEqual({
        status: PurchaseProposalStatus.PURCHASED,
        nhan: 36,
      });
    });

    it('AC7 (4b-17): L2 đã Kết thúc vẫn nhận được 36, không giữ chỗ', async () => {
      const rc = await mkChot('AC7B', { outStock: 5, inStock: 10 });
      await lenh(rc, 30);
      const l2 = await lenh(rc, 20);
      await compute(l2);
      const [item] = await L.signAll(rc.inputId);
      await h.prisma.productionOrder.updateMany({
        where: { id: { in: l2.orderIds } },
        data: { floorStage: 'FINISHED' },
      });

      await L.receive(item.id, 36);

      expect(await L.onHand(rc.inputId, L.wsX.phoiWhId)).toBe(46);
      expect(await L.activeReservations(rc.inputId)).toBe(0);
    });

    it('AC8: đề xuất L2 có dòng tồn chung + dòng theo lệnh (nguồn khác, cùng sắt phi) -> "Tạo lại dòng mua ngoài sắt" giữ nguyên cả 2 dòng, không gộp / ghi đè', async () => {
      const shared = await mkChot('AC8', { outStock: 5 });
      // Công thức THEO LỆNH khác, cùng sắt phi (5 cái / thanh): 20 cái / 5 = 4 thanh, như ca C1-đối chứng
      const perOrder = await L.mkRecipe('AC8B', {
        ppb: 5,
        outUnit: 'cai',
        inputId: shared.inputId,
        since: null,
      });
      await lenh(shared, 30);
      const l2 = await L.mkLenh({
        recipes: [
          { outputId: shared.outputId, qtyPerPiece: 2 },
          { outputId: perOrder.outputId, qtyPerPiece: 2, includeInWeaving: true },
        ],
        qty: 10,
      });

      await compute(l2);
      const first = (await L.itemsOf(shared.inputId))
        .map((i) => ({ sharedPool: i.sharedPool, buy: i.buyQty.toNumber() }))
        .sort((a, b) => Number(b.sharedPool) - Number(a.sharedPool));
      await compute(l2);
      const second = (await L.itemsOf(shared.inputId))
        .map((i) => ({ sharedPool: i.sharedPool, buy: i.buyQty.toNumber() }))
        .sort((a, b) => Number(b.sharedPool) - Number(a.sharedPool));

      expect(first).toEqual([
        { sharedPool: true, buy: 46 },
        { sharedPool: false, buy: 4 },
      ]);
      expect(second).toEqual(first);
    });

    it('AC9: huỷ SKU của L4 (lowerSignedOnDrop): dòng tồn chung chưa ký 10 hạ về 0, dòng 36 đã ký giữ nguyên', async () => {
      const rc = await mkChot('AC9', { outStock: 5, inStock: 10 });
      await lenh(rc, 30);
      const l2 = await lenh(rc, 20);
      await compute(l2);
      await L.signAll(rc.inputId);
      const l4 = await lenh(rc, 10);
      await compute(l4);
      expect(await L.openSharedTotal(rc.inputId)).toBe(10);

      await h.prisma.productionOrder.updateMany({
        where: { id: { in: l4.orderIds } },
        data: { status: 'CANCELLED', floorStage: 'FINISHED' },
      });
      await h.prisma.productionInvoiceItem.updateMany({
        where: { id: { in: l4.itemIds } },
        data: { cancelledAt: new Date() },
      });
      await compute(l4, { lowerSignedOnDrop: true });

      const lines = await L.sharedLines(rc.inputId);
      expect({
        chuaKy: await L.openSharedTotal(rc.inputId),
        daKy: lines
          .filter((i) => i.status === PurchaseProposalStatus.PURCHASING)
          .map((i) => i.buyQty.toNumber()),
        giuCho: await L.activeReservations(rc.inputId),
      }).toEqual({ chuaKy: 0, daKy: [36], giuCho: 0 });
    });
  });

  // -------------------------------------------------------------------------------------------
  // D. Pat 2 kiểu, định mức đổi, gọi lại, xưởng (AC10-AC12)
  // -------------------------------------------------------------------------------------------
  describe('D. Pat 2 kiểu / định mức đổi / gọi lại / theo xưởng', () => {
    it('AC10: SKU khai pat kiểu (i) (mảnh tỷ lệ la tấm) + kiểu (ii) (tồn chung) -> kiểu (i) số như trước, kiểu (ii) vào dòng tồn chung riêng', async () => {
      const rc = await L.mkRecipe('AC10', { ppb: 90, inUnit: 'tam', outUnit: 'cai' });
      const legacy = [{ materialId: rc.inputId, piecesPerBar: 10, qtyPerPiece: 1 }];
      // Đối chứng: cùng kiểu (i), KHÔNG có pat tồn chung
      const base = await L.mkLenh({ recipes: [], qty: 45, legacyYield: legacy });
      await pat.computeAndUpsertProposals(base.piId.toString());
      const baseline = (await L.itemsOf(rc.inputId)).map((i) => i.buyQty.toNumber());
      expect(baseline).toHaveLength(1);

      const both = await L.mkLenh({
        recipes: [{ outputId: rc.outputId, qtyPerPiece: 2 }],
        qty: 45,
        legacyYield: legacy,
      });
      await pat.computeAndUpsertProposals(both.piId.toString());
      await compute(both);

      const items = (await L.itemsOf(rc.inputId)).filter(
        (i) => i.proposal.productionInvoiceId === both.piId,
      );
      expect({
        kieuI: items.filter((i) => !i.sharedPool).map((i) => i.buyQty.toNumber()),
        kieuII: items.filter((i) => i.sharedPool).map((i) => i.buyQty.toNumber()),
      }).toEqual({ kieuI: baseline, kieuII: [2] });
    });

    it('AC11: định mức giảm 0,1 -> 0,05 sau duyệt lại, đã báo Hàn 40/100 mảnh -> cần 3 kg: dòng chưa ký hạ 11 -> 4', async () => {
      const rc = await mkChot('AC11', { outStock: 0, inStock: 0 });
      const l = await L.mkLenh({
        recipes: [{ outputId: rc.outputId, qtyPerPiece: 0.1 }],
        qty: 100,
      });
      await compute(l);
      expect(await L.openSharedTotal(rc.inputId)).toBe(11);

      await w.seedPieceBatch(l, {
        pieceId: l.pieceId,
        stage: MfgStage.HAN,
        qty: 40,
        orderId: l.orderIds[0],
      });
      await reviseBom(l, rc, 0.05);
      await compute(l);

      expect(await L.openSharedTotal(rc.inputId)).toBe(4);
    });

    it('AC11: dòng đã ký thì giữ nguyên khi định mức giảm', async () => {
      const rc = await mkChot('AC11B', { outStock: 0, inStock: 0 });
      const l = await L.mkLenh({
        recipes: [{ outputId: rc.outputId, qtyPerPiece: 0.1 }],
        qty: 100,
      });
      await compute(l);
      await L.signAll(rc.inputId);
      await reviseBom(l, rc, 0.05);

      await compute(l);

      const lines = await L.sharedLines(rc.inputId);
      expect(lines.map((i) => [i.status, i.buyQty.toNumber()])).toEqual([
        [PurchaseProposalStatus.PURCHASING, 11],
      ]);
    });

    it('AC12: gọi lại lượt mua 2 lần liền -> không tạo dòng trùng, số không đổi', async () => {
      const rc = await mkChot('AC12', { outStock: 5, inStock: 10 });
      await lenh(rc, 30);
      const l2 = await lenh(rc, 20);

      await compute(l2);
      await compute(l2);
      await compute(l2);

      expect(await shape(rc.inputId)).toEqual([
        { pi: l2.piId, buy: 36, status: PurchaseProposalStatus.NEW },
      ]);
    });

    it('theo xưởng: X (tồn chốt 5, sắt 10) mua 6; Y (tồn 0) mua 21; dòng X nhận ở kho mặc định (null) không lẫn Y; tính lại không đổi', async () => {
      const rc = await mkChot('XY', { outStock: 5, inStock: 10 });
      const lx = await lenh(rc, 20);
      const ly = await lenh(rc, 20, { workshopId: L.wsY.id });

      await compute(lx);
      await compute(ly);
      await compute(lx);
      await compute(ly);

      const lines = (await L.sharedLines(rc.inputId)).map((i) => ({
        pi: i.proposal.productionInvoiceId,
        buy: i.buyQty.toNumber(),
        kho: i.receiveWarehouseCode,
      }));
      expect(lines).toEqual([
        { pi: lx.piId, buy: 6, kho: null },
        { pi: ly.piId, buy: 21, kho: L.wsY.phoiWhCode },
      ]);
    });
  });

  // -------------------------------------------------------------------------------------------
  // E. Đua (R1)
  // -------------------------------------------------------------------------------------------
  describe('E. Đua', () => {
    it('R1: duyệt L2 và L4 CÙNG LÚC (khoá shared-pool-purchase giữ chỗ) -> tổng dòng tồn chung = 46 (như duyệt lần lượt), không mua 2 lần', async () => {
      const rc = await mkChot('R1', { outStock: 5, inStock: 10 });
      await lenh(rc, 30);
      const l2 = await lenh(rc, 20);
      const l4 = await lenh(rc, 10);

      const out = await raceWith(
        h.prisma,
        [lockSql(`shared-pool-purchase:${L.wsX.id}:${rc.inputId}`)],
        [() => compute(l2), () => compute(l4)],
        { minWaiting: 2 },
      );

      expect(out.map((o) => (o.ok ? 'ok' : msg(o.error)))).toEqual(['ok', 'ok']);
      const lines = await L.sharedLines(rc.inputId);
      expect(lines.reduce((s, i) => s + i.buyQty.toNumber(), 0)).toBe(46);
      expect(out.map((o) => o.waited)).toEqual([true, true]);
    });
  });

  // -------------------------------------------------------------------------------------------
  // F. "Đóng phần thiếu" dòng tồn chung
  // -------------------------------------------------------------------------------------------
  /** Đưa dòng đã ký vào 1 đơn đã duyệt rồi "Đóng phần thiếu" dòng đó. */
  const closeSigned = async (itemId: bigint) => {
    const supplier = await h.prisma.supplier.create({ data: { name: `NCC ${tag} ${itemId}` } });
    supplierIds.push(supplier.id);
    const order = await h.prisma.supplierOrder.create({
      data: {
        supplierId: supplier.id,
        year: 2026,
        seq: 1,
        status: 'APPROVED',
        createdById: w.admin,
        approvedById: w.admin,
        approvedAt: new Date(),
      },
    });
    supplierOrderIds.push(order.id);
    await h.prisma.purchaseProposalItem.update({
      where: { id: itemId },
      data: { supplierOrderId: order.id },
    });
    await h.moduleRef
      .get(SupplierOrdersService, { strict: false })
      .closeShortage(order.id.toString(), [itemId.toString()], 'NCC khong giao not', w.admin, [
        'ADMIN',
      ]);
  };

  describe('F. Đóng phần thiếu', () => {
    it('dòng mua lại của dòng tồn chung vẫn sharedPool = true; nhận hàng dòng mua lại không giữ chỗ cho lệnh nào', async () => {
      const rc = await mkChot('F1', { outStock: 5, inStock: 10 });
      await lenh(rc, 30);
      const l2 = await lenh(rc, 20);
      await compute(l2);
      const [item] = await L.signAll(rc.inputId);
      await L.receive(item.id, 20); // NCC giao thiếu: 20 / 36
      await closeSigned(item.id);

      const lines = await L.sharedLines(rc.inputId);
      const reorder = lines.find((i) => i.reorderOfItemId === item.id);
      expect(reorder).toBeDefined();
      expect({ sharedPool: reorder?.sharedPool, buy: reorder?.buyQty.toNumber() }).toEqual({
        sharedPool: true,
        buy: 16,
      });
      expect(lines.every((i) => i.sharedPool)).toBe(true);

      await L.signAll(rc.inputId);
      await L.receive(reorder!.id, 16);
      expect(await L.onHand(rc.inputId, L.wsX.phoiWhId)).toBe(10 + 20 + 16);
      expect(await L.activeReservations(rc.inputId)).toBe(0);
    });
  });

  // -------------------------------------------------------------------------------------------
  // G. Vòng 3: huỷ cả lệnh, đổi xưởng, số thực mua, tắt cờ
  // -------------------------------------------------------------------------------------------
  describe('G. Huỷ lệnh / đổi xưởng / số thực mua / tắt cờ', () => {
    const cancelWholeOrder = async (l: LenhRef) => {
      const cancel = h.moduleRef.get(OrderCancellationService, { strict: false });
      const actor = { id: w.admin, roles: ['ADMIN', 'BOSS'] };
      const req = await cancel.request(actor, {
        productionOrderId: l.orderIds[0].toString(),
        reason: 'huy thu',
      });
      await cancel.decide(actor, req.id, { approve: true });
    };

    it('C1: L1 duyệt trước có dòng tồn chung chưa ký phủ cả L2; huỷ cả L1 (duyệt yêu cầu huỷ thật) -> dòng không bị đóng, chỉ hạ phần thừa, tổng đang về vẫn phủ L2', async () => {
      const rc = await mkChot('G1', { outStock: 5, inStock: 10 });
      const l1 = await lenh(rc, 30);
      await lenh(rc, 20);
      await compute(l1);
      expect(await shape(rc.inputId)).toEqual([
        { pi: l1.piId, buy: 36, status: PurchaseProposalStatus.NEW },
      ]);

      await cancelWholeOrder(l1);

      const lines = await L.sharedLines(rc.inputId);
      // còn cần L2 = 20: ceil((20 - 5) x 1,01 - 10) = 6; dòng giữ nguyên là dòng tồn chung chưa ký (không đóng / không về 0)
      expect(lines.map((i) => [i.sharedPool, i.status, i.buyQty.toNumber()])).toEqual([
        [true, PurchaseProposalStatus.NEW, 6],
      ]);
    });

    it('C1: dòng tồn chung ĐÃ KÝ không bị hạ / đóng khi huỷ cả lệnh chứa nó', async () => {
      const rc = await mkChot('G1B', { outStock: 5, inStock: 10 });
      const l1 = await lenh(rc, 30);
      await lenh(rc, 20);
      await compute(l1);
      await L.signAll(rc.inputId);

      await cancelWholeOrder(l1);

      const lines = await L.sharedLines(rc.inputId);
      expect(lines.map((i) => [i.status, i.buyQty.toNumber()])).toEqual([
        [PurchaseProposalStatus.PURCHASING, 36],
      ]);
    });

    const finish = (l: LenhRef) =>
      h.prisma.productionOrder.updateMany({
        where: { id: { in: l.orderIds } },
        data: { floorStage: 'FINISHED' },
      });

    it.each([
      ['huỷ', 0, 0],
      ['huỷ', 20, 21],
      ['Kết thúc', 0, 0],
      ['Kết thúc', 20, 21],
    ])(
      'đóng phần thiếu dòng tồn chung của lệnh đã %s, lệnh khác còn cần %i: chỉ còn mua %i',
      async (how, otherNeed, expected) => {
        const rc = await mkChot('G-DPT', { outStock: 0, inStock: 0 });
        const l1 = await lenh(rc, 30);
        await compute(l1);
        const [signed] = await L.signAll(rc.inputId);
        if (otherNeed > 0) await lenh(rc, otherNeed);
        await (how === 'huỷ' ? cancelWholeOrder(l1) : finish(l1));

        await closeSigned(signed.id);
        expect(await L.openSharedTotal(rc.inputId)).toBe(expected);
        expect(await L.activeReservations(rc.inputId)).toBe(0);
      },
    );

    it('tồn chốt âm, xưởng không còn lệnh nào cần: đóng phần thiếu không mua thêm vào lệnh đã Kết thúc', async () => {
      const rc = await mkChot('G-AM', { outStock: 0, inStock: 0 });
      const l1 = await lenh(rc, 30);
      await compute(l1);
      const [signed] = await L.signAll(rc.inputId);
      await finish(l1);
      await L.stock(rc.outputId, L.wsX.phoiWhId, -50);
      await closeSigned(signed.id);
      expect(await L.openSharedTotal(rc.inputId)).toBe(31);
    });

    it('nút "Tính mua tồn chung": xưởng không còn lệnh nào cần thì vẫn hạ dòng thừa, đóng tin báo lỗi', async () => {
      const rc = await mkChot('G-NUT', { outStock: 0, inStock: 0 });
      const l1 = await lenh(rc, 30);
      await compute(l1);
      await finish(l1);
      expect(await L.openSharedTotal(rc.inputId)).toBe(31);
      const notifications = h.moduleRef.get(NotificationsService, { strict: false });
      await notifications.emit('NON_STEEL_PURCHASE_FAILED', {
        entityId: l1.piId.toString(),
        dedupeKey: SHARED_POOL_PURCHASE_FAILED_KEY,
        params: { piCode: l1.code, count: 1, sharedPoolOnly: true },
      });
      const openNotices = () =>
        h.prisma.notificationRecipient.count({
          where: {
            resolvedAt: null,
            notification: {
              type: 'NON_STEEL_PURCHASE_FAILED',
              dedupeKey: SHARED_POOL_PURCHASE_FAILED_KEY,
            },
          },
        });
      expect(await openNotices()).toBeGreaterThan(0);

      await yieldPurchase.recomputeSharedPoolPurchase();
      expect(await L.openSharedTotal(rc.inputId)).toBe(0);
      expect(await openNotices()).toBe(0);
    });

    it('người mua nhập số mua đúng lúc mua gộp hạ dòng: số vừa nhập bị bỏ và báo nhập lại, không nằm lại trên dòng đã hạ', async () => {
      const rc = await mkChot('G-SOMUA', { outStock: 0, inStock: 0 });
      const l1 = await lenh(rc, 30);
      await compute(l1);
      const [line] = await L.sharedLines(rc.inputId);
      const l2 = await lenh(rc, 1);
      await L.stock(rc.inputId, L.wsX.phoiWhId, 20);
      const proposals = h.moduleRef.get(PurchaseProposalsService, { strict: false });

      const results = await raceWith(
        h.prisma,
        [rowLockSql('purchase_proposal_items', line.id)],
        [
          () =>
            proposals.updateOrderQty(
              line.proposalId.toString(),
              line.id.toString(),
              { orderQty: 50 },
              w.admin,
              ['ADMIN'],
            ),
          () => compute(l2),
        ],
        { ordered: true },
      );
      expect(results.flatMap((r) => (r.ok ? [] : [msg(r.error)]))).toEqual([]);
      const [after] = await L.sharedLines(rc.inputId);
      expect([after.buyQty.toNumber(), after.orderQty]).toEqual([12, null]);
    }, 20_000);

    it('V1: đổi xưởng của lệnh chứa dòng tồn chung -> dòng giữ kho nhận cũ (kho xưởng cũ), số không đổi', async () => {
      const rc = await mkChot('G2', { outStock: 5, inStock: 10 });
      const l1 = await lenh(rc, 30);
      await compute(l1);
      const before = (await L.sharedLines(rc.inputId)).map((i) => [
        i.receiveWarehouseCode,
        i.buyQty.toNumber(),
        i.status,
      ]);
      expect(before).toHaveLength(1);

      const move = h.moduleRef.get(WorkshopMoveService, { strict: false });
      await h.prisma.$transaction(async (tx) => {
        await tx.productionInvoiceItem.updateMany({
          where: { id: { in: l1.itemIds } },
          data: { workshopId: L.wsY.id },
        });
        await move.afterWorkshopChanged(tx, l1.piId, L.wsY.id, w.admin);
      });

      const after = (await L.sharedLines(rc.inputId)).map((i) => [
        i.receiveWarehouseCode,
        i.buyQty.toNumber(),
        i.status,
      ]);
      expect(after).toEqual(before);
      expect(after[0][0]).not.toBe(L.wsY.phoiWhCode);
    });

    it('V3: dòng chưa ký buy 10 / orderQty 20, nhu cầu cần thêm 5 -> thực mua tổng 25 (tính theo số thực mua, không theo buyQty)', async () => {
      const rc = await mkChot('G3', { outStock: 0, inStock: 0 });
      const l2 = await lenh(rc, 9);
      await compute(l2); // ceil(9 x 1,01) = 10
      const [line] = await L.sharedLines(rc.inputId);
      expect(line.buyQty.toNumber()).toBe(10);
      await h.prisma.purchaseProposalItem.update({
        where: { id: line.id },
        data: { orderQty: 20 },
      });
      const l3 = await lenh(rc, 15); // tổng 24 -> 24,24; đang về thực 20 -> thêm ceil(4,24) = 5

      await compute(l3);

      const lines = await L.sharedLines(rc.inputId);
      const effective = lines.reduce(
        (sum, i) => sum + Math.max(i.buyQty.toNumber(), i.orderQty?.toNumber() ?? 0),
        0,
      );
      expect(effective).toBe(25);
    });

    it('V4: có bút toán tồn đầu kỳ từ kho ảo rồi xuất hết về 0, không dòng mua mở -> tắt cờ được (chỉ xét kho thật)', async () => {
      const rc = await mkChot('G4');
      await L.stock(rc.outputId, L.wsX.phoiWhId, 5);
      await L.stock(rc.outputId, L.wsX.phoiWhId, -5);
      await L.stock(rc.inputId, L.wsX.phoiWhId, 8);
      await L.stock(rc.inputId, L.wsX.phoiWhId, -8);
      expect(await L.onHand(rc.outputId, L.wsX.phoiWhId)).toBe(0);
      const off = { sharedPool: false } as unknown as Parameters<
        MaterialYieldRecipesService['update']
      >[1];

      await recipes.update(rc.recipeId.toString(), off);

      expect(
        (await h.prisma.materialYieldRecipe.findUniqueOrThrow({ where: { id: rc.recipeId } }))
          .sharedPoolSince,
      ).toBeNull();
    });
  });

  /** Duyệt lại: bản định mức mới (cùng mảnh) với `qtyPerPiece` mới, gán cho lệnh SX. */
  async function reviseBom(l: LenhRef, rc: RecipeRef, qtyPerPiece: number): Promise<void> {
    const p = h.prisma;
    const rev = await p.bomRevision.create({
      data: { mfgProductId: w.mfgProductId, revNo: 40_000 + Math.floor(Math.random() * 9000) },
    });
    w.extraBomRevisionIds.push(rev.id);
    await p.bomPiece.create({
      data: { bomRevisionId: rev.id, pieceId: l.pieceId, qtyPerUnit: 1, needsHan: true },
    });
    await p.pieceMaterialItem.create({
      data: {
        bomRevisionId: rev.id,
        mfgProductId: w.mfgProductId,
        pieceId: l.pieceId,
        materialId: rc.outputId,
        qtyPerPiece,
      },
    });
    await p.productionOrder.updateMany({
      where: { id: { in: l.orderIds } },
      data: { bomRevisionId: rev.id },
    });
  }
});
