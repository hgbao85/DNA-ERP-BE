import {
  MfgStage,
  PurchaseProposalStatus,
  SupplierOrderStatus,
} from '../../src/generated/prisma/client';
import { BUSINESS_ROLES } from '../../src/common/constants/roles.constant';
import { lockBusinessKey } from '../../src/common/utils/advisory-lock.util';
import { SHARED_POOL_PURCHASE_FAILED_KEY } from '../../src/modules/notifications/notification-types';
import { NotificationsService } from '../../src/modules/notifications/notifications.service';
import { ConsumableMaterialPurchaseService } from '../../src/modules/production-invoices/consumable-material-purchase.service';
import { MaterialYieldRecipePurchaseService } from '../../src/modules/production-invoices/material-yield-recipe-purchase.service';
import { OrderCancellationService } from '../../src/modules/production-invoices/order-cancellation/order-cancellation.service';
import { ProductionInvoicesService } from '../../src/modules/production-invoices/production-invoices.service';
import { LoiC } from './loi-c.fixture';
import { P1Harness, P1World, createHarness } from './p1-kcs.fixture';
import { ADMIN_ROLES, SoLe } from './so-le-hang-dem.fixture';

/**
 * 25/12/2026: dòng mua đã ký bị hạ "cần mua" về 0 (huỷ SKU, đủ tồn), người mua Thay phiếu rồi gỡ dòng / huỷ đơn thì dòng phải đóng,
 * không quay lại danh sách chờ lập đơn với số mua cũ (đặt lại là mua thừa cả lô).
 * Service thật trên Postgres TEST; dữ liệu tự dựng (hậu tố riêng), tự dọn.
 */
jest.setTimeout(240_000);

const tag = `hnc-${Date.now()}`;

describe('Dòng mua hết nhu cầu rời đơn đặt hàng (service + Postgres thật)', () => {
  let h: P1Harness;
  let w: P1World;
  let L: LoiC;
  let S: SoLe;
  let purchase: ConsumableMaterialPurchaseService;
  let buyerId: string;
  const revIds: bigint[] = [];

  beforeAll(async () => {
    h = await createHarness({ realEmit: true });
    w = new P1World(h, tag);
    await w.init();
    L = new LoiC(h, w, tag);
    await L.init();
    S = new SoLe(h, w, L, tag);
    await S.ensureConfigRow();
    purchase = h.moduleRef.get(ConsumableMaterialPurchaseService, { strict: false });
    buyerId = await w.makeUser('mua');
    await w.makeUser('qlsx2', { roles: [BUSINESS_ROLES.PRODUCTION_MANAGER] });
  }, 120_000);

  afterAll(async () => {
    if (h && revIds.length > 0) {
      await h.prisma.consumableBom.deleteMany({ where: { bomRevisionId: { in: revIds } } });
    }
    if (S) await S.cleanup();
    if (h) await h.close();
  }, 120_000);

  type Need = { materialId: bigint; need: number };

  /** Định mức: mỗi vật tư cần `need` cho 1 bộ (tiêu hao công đoạn Hàn). */
  async function mkRev(needs: Need[]) {
    const revId = await w.makeBomRevision(70 + revIds.length, []);
    revIds.push(revId);
    for (const { materialId, need } of needs) {
      await h.prisma.consumableBom.create({
        data: { bomRevisionId: revId, stage: MfgStage.HAN, materialId, qtyPerUnit: need },
      });
    }
    return revId;
  }

  /** Lệnh 1 SKU, 1 bộ. */
  async function mkLenh(needs: Need[]) {
    const revId = await mkRev(needs);
    const inv = await w.newInvoice({ quantities: [1], bomRevisionIds: [revId] });
    return { piId: inv.piId, revId };
  }

  const linesOf = (materialId: bigint) =>
    h.prisma.purchaseProposalItem.findMany({ where: { materialId }, orderBy: { id: 'asc' } });

  /** Đơn đã ký gồm mọi vật tư; vật tư đầu về đủ tồn nên lượt tính lại hạ dòng đã ký xuống 0; rồi Thay phiếu. */
  async function signedThenDropped(t: string, others: number[] = []) {
    const needs = [10.5, ...others];
    const mats: { id: bigint }[] = [];
    for (const i of needs.keys()) {
      const m = await L.mkMaterial(`${t}${i}`, 'Kg');
      mats.push(await h.prisma.material.update({ where: { id: m.id }, data: { buyerId } }));
    }
    const { piId, revId } = await mkLenh(
      mats.map((m, i) => ({ materialId: m.id, need: needs[i] })),
    );
    await purchase.computeAndUpsertProposals(piId.toString());
    const ids: bigint[] = [];
    for (const m of mats) ids.push((await linesOf(m.id))[0].id);
    const supplier = await S.mkSupplier();
    const orderId = await S.mkOrder(supplier.id, ids);
    await S.approve(orderId);

    await L.stock(mats[0].id, w.ws.phoiWhId, 10.5);
    await purchase.computeAndUpsertProposals(piId.toString(), { lowerSignedOnDrop: true });
    expect(await S.row(ids[0])).toMatchObject({
      status: PurchaseProposalStatus.PURCHASING,
      buyQty: 0,
      orderQty: 10.5,
    });
    await S.revise(orderId);
    expect(await S.row(ids[0])).toMatchObject({
      status: PurchaseProposalStatus.NEW,
      buyQty: 0,
      orderQty: 10.5,
    });
    return { mats, ids, orderId, piId, revId, supplier };
  }

  /** Người mua còn thấy tin "n vật tư cần mua" của đề xuất. */
  const openCreatedNotices = (proposalId: bigint) =>
    h.prisma.notificationRecipient.count({
      where: {
        resolvedAt: null,
        notification: { type: 'PURCHASE_PROPOSAL_CREATED', entityId: proposalId.toString() },
      },
    });

  it('Thay phiếu rồi gỡ dòng cần 0: dòng đóng, không lập đơn lại được, tin "cần mua" đóng', async () => {
    const { ids, orderId, supplier } = await signedThenDropped('GD');
    const { proposalId } = await h.prisma.purchaseProposalItem.findUniqueOrThrow({
      where: { id: ids[0] },
    });
    expect(await openCreatedNotices(proposalId)).toBe(1);

    await S.orders.removeItem(orderId, ids[0].toString(), w.admin, ADMIN_ROLES);

    expect(await S.row(ids[0])).toMatchObject({
      status: PurchaseProposalStatus.PURCHASED,
      buyQty: 0,
      orderQty: null,
      supplierOrderId: null,
    });
    const proposal = await h.prisma.purchaseProposal.findUniqueOrThrow({
      where: { id: proposalId },
    });
    expect(proposal.status).toBe(PurchaseProposalStatus.PURCHASED);
    expect(proposal.purchasedAt).not.toBeNull();
    expect(await openCreatedNotices(proposalId)).toBe(0);
    const order = await h.prisma.supplierOrder.findUniqueOrThrow({
      where: { id: BigInt(orderId) },
    });
    expect(order.status).toBe(SupplierOrderStatus.CANCELLED);
    await expect(S.mkOrder(supplier.id, [ids[0]])).rejects.toThrow();
  });

  it('huỷ đơn có dòng cần 0 và dòng còn cần: chỉ đóng dòng cần 0, dòng còn cần về chờ lập đơn với số mua đã chốt', async () => {
    const { ids, orderId, supplier } = await signedThenDropped('HD', [20]);
    await h.prisma.purchaseProposalItem.update({ where: { id: ids[1] }, data: { orderQty: 25 } });

    await S.orders.cancel(orderId, 'doi NCC', w.admin, ADMIN_ROLES);

    expect(await S.row(ids[0])).toMatchObject({
      status: PurchaseProposalStatus.PURCHASED,
      orderQty: null,
      supplierOrderId: null,
    });
    expect(await S.row(ids[1])).toMatchObject({
      status: PurchaseProposalStatus.NEW,
      buyQty: 20,
      orderQty: 25,
      supplierOrderId: null,
    });
    // Còn dòng phải mua nên tin "n vật tư cần mua" vẫn mở.
    const { proposalId } = await h.prisma.purchaseProposalItem.findUniqueOrThrow({
      where: { id: ids[1] },
    });
    expect(await openCreatedNotices(proposalId)).toBe(1);
    const again = await S.mkOrder(supplier.id, [ids[1]]);
    expect((await S.rows(again)).map((r) => r.id)).toEqual([ids[1]]);
  });

  it('gỡ dòng cần 0, đơn còn dòng khác: đơn giữ nguyên, dòng khác không đổi', async () => {
    const { ids, orderId } = await signedThenDropped('CD', [20]);

    await S.orders.removeItem(orderId, ids[0].toString(), w.admin, ADMIN_ROLES);

    expect(await S.row(ids[0])).toMatchObject({
      status: PurchaseProposalStatus.PURCHASED,
      supplierOrderId: null,
    });
    expect(await S.row(ids[1])).toMatchObject({
      status: PurchaseProposalStatus.NEW,
      buyQty: 20,
      supplierOrderId: BigInt(orderId),
    });
    const order = await h.prisma.supplierOrder.findUniqueOrThrow({
      where: { id: BigInt(orderId) },
    });
    expect(order.status).toBe(SupplierOrderStatus.DRAFT);
  });

  it.each([
    { t: 'DH', received: 20, notices: 1, name: 'vật tư kia đã nhận đủ: báo "đủ hàng"' },
    { t: 'CN', received: 0, notices: 0, name: 'chưa nhận gì: không báo "đủ hàng"' },
  ])('gỡ dòng cần 0 cuối cùng của đề xuất, $name', async ({ t, received, notices }) => {
    const { ids, orderId } = await signedThenDropped(t, [20]);
    const { proposalId } = await h.prisma.purchaseProposalItem.findUniqueOrThrow({
      where: { id: ids[1] },
    });
    // Vật tư kia đã xong từ trước (nhận đủ, hoặc đóng thiếu mà chưa nhận gì).
    await h.prisma.purchaseProposalItem.update({
      where: { id: ids[1] },
      data: { status: PurchaseProposalStatus.PURCHASED, receivedQty: received },
    });

    await S.orders.removeItem(orderId, ids[0].toString(), w.admin, ADMIN_ROLES);

    const proposal = await h.prisma.purchaseProposal.findUniqueOrThrow({
      where: { id: proposalId },
    });
    expect(proposal.status).toBe(PurchaseProposalStatus.PURCHASED);
    expect(
      await h.prisma.notification.count({
        where: { type: 'PURCHASE_PROPOSAL_PURCHASED', entityId: proposalId.toString() },
      }),
    ).toBe(notices);
  });

  it('nhu cầu tăng lại sau khi dòng đã đóng: tách dòng mới đúng phần thiếu, dòng cũ giữ nguyên', async () => {
    const { mats, ids, orderId, piId, revId } = await signedThenDropped('TL');
    await S.orders.removeItem(orderId, ids[0].toString(), w.admin, ADMIN_ROLES);

    await h.prisma.consumableBom.updateMany({
      where: { bomRevisionId: revId, materialId: mats[0].id },
      data: { qtyPerUnit: 15.5 },
    });
    await purchase.computeAndUpsertProposals(piId.toString());

    const lines = await linesOf(mats[0].id);
    expect(lines.map((l) => l.id)[0]).toBe(ids[0]);
    expect(lines[0].status).toBe(PurchaseProposalStatus.PURCHASED);
    const open = lines.filter((l) => l.status !== PurchaseProposalStatus.PURCHASED);
    expect(open.map((l) => ({ buy: l.buyQty.toNumber(), order: l.orderQty }))).toEqual([
      { buy: 5, order: null },
    ]);
  });

  it('nhu cầu về 0 đúng lúc đang chờ khoá để gỡ dòng: đọc lại sau khoá nên vẫn đóng', async () => {
    const mat = await L.mkMaterial('KH', 'Kg');
    const id = await S.mkLine(mat, 8);
    const supplier = await S.mkSupplier();
    const orderId = await S.mkOrder(supplier.id, [id]);
    const { proposalId } = await h.prisma.purchaseProposalItem.findUniqueOrThrow({
      where: { id },
    });

    let removing: Promise<unknown> = Promise.resolve();
    await h.prisma.$transaction(
      async (tx) => {
        await lockBusinessKey(tx, `purchase-proposal-mutate:${proposalId}`);
        removing = S.orders.removeItem(orderId, id.toString(), w.admin, ADMIN_ROLES);
        await new Promise((r) => setTimeout(r, 800));
        await tx.purchaseProposalItem.update({
          where: { id },
          data: { buyQty: 0, orderQty: 8 },
        });
      },
      { timeout: 20_000 },
    );
    await removing;

    expect(await S.row(id)).toMatchObject({
      status: PurchaseProposalStatus.PURCHASED,
      orderQty: null,
      supplierOrderId: null,
    });
  });

  const mkMat = async (t: string, unit = 'Kg') => {
    const m = await L.mkMaterial(t, unit);
    return h.prisma.material.update({ where: { id: m.id }, data: { buyerId } });
  };
  const setNeed = (bomRevisionId: bigint, materialId: bigint, qtyPerUnit: number) =>
    h.prisma.consumableBom.updateMany({
      where: { bomRevisionId, materialId },
      data: { qtyPerUnit },
    });
  const signedOrder = async (itemIds: bigint[]) => {
    const orderId = await S.mkOrder((await S.mkSupplier()).id, itemIds);
    await S.approve(orderId);
    return orderId;
  };
  const PI = () => h.moduleRef.get(ProductionInvoicesService, { strict: false });
  /** 3 số in lên phiếu đề xuất. */
  const printBasis = async (id: bigint) => {
    const line = await h.prisma.purchaseProposalItem.findUniqueOrThrow({ where: { id } });
    return {
      buyQty: line.buyQty.toNumber(),
      requiredQty: line.requiredQty?.toNumber(),
      actualStock: line.actualStock?.toNumber(),
    };
  };
  /** Tin "nhu cầu giảm" của vật tư còn mở. */
  const openDropNotices = (piId: bigint, materialId: bigint) =>
    h.prisma.notificationRecipient.count({
      where: {
        resolvedAt: null,
        notification: { dedupeKey: `PURCHASE_DEMAND_DROPPED:${piId}:${materialId}` },
      },
    });

  /** Số cần / số đã ký ghi trong tin "nhu cầu giảm" đang mở. */
  const dropNumbers = async (piId: bigint, materialId: bigint) => {
    const rows = await h.prisma.notification.findMany({
      where: {
        dedupeKey: `PURCHASE_DEMAND_DROPPED:${piId}:${materialId}`,
        recipients: { some: { resolvedAt: null } },
      },
      select: { data: true },
    });
    return rows.map(({ data }) => {
      const { neededQty, signedQty } = data as { neededQty: number; signedQty: number };
      return [neededQty, signedQty];
    });
  };

  describe('nhu cầu giảm mà lượt tính lại chỉ báo tin, rồi Thay phiếu', () => {
    /** Lệnh cần `need`, đã ký đủ 1 dòng. */
    const signedLenh = async (t: string, need: number, unit?: string) => {
      const mat = await mkMat(t, unit);
      const { piId, revId } = await mkLenh([{ materialId: mat.id, need }]);
      await purchase.computeAndUpsertProposals(piId.toString());
      const [{ id }] = await linesOf(mat.id);
      return { mat, piId, revId, id, orderId: await signedOrder([id]) };
    };

    it('không còn cần: số cần về 0, giữ số đã ký; gỡ dòng thì đóng luôn', async () => {
      const { mat, piId, id, orderId } = await signedLenh('TP0', 10.5);
      await L.stock(mat.id, w.ws.phoiWhId, 10.5);
      await PI().computeNonSteelPurchaseProposals(piId, 'test', { dropUnneeded: true });
      expect(await S.row(id)).toMatchObject({ status: 'PURCHASING', buyQty: 10.5 });
      expect(await openDropNotices(piId, mat.id)).toBeGreaterThan(0);

      await S.revise(orderId);

      expect(await S.row(id)).toMatchObject({
        status: 'NEW',
        buyQty: 0,
        orderQty: 10.5,
        supplierOrderId: BigInt(orderId),
      });
      expect(await openDropNotices(piId, mat.id)).toBe(0);
      expect(await linesOf(mat.id)).toHaveLength(1);

      await S.orders.removeItem(orderId, id.toString(), w.admin, ADMIN_ROLES);
      expect(await S.row(id)).toMatchObject({ status: 'PURCHASED', supplierOrderId: null });
    });

    it('định mức đã bỏ vật tư: số cần về 0', async () => {
      const { mat, revId, id, orderId } = await signedLenh('TPB', 10);
      await h.prisma.consumableBom.deleteMany({
        where: { bomRevisionId: revId, materialId: mat.id },
      });
      await S.revise(orderId);
      expect(await S.row(id)).toMatchObject({ status: 'NEW', buyQty: 0, orderQty: 10 });
    });

    it('còn cần một phần: số cần đúng số mới, giữ số đã ký', async () => {
      const { mat, revId, id, orderId } = await signedLenh('TP1', 100);
      await setNeed(revId, mat.id, 60);
      await S.revise(orderId);
      expect(await S.row(id)).toMatchObject({ status: 'NEW', buyQty: 60, orderQty: 100 });
    });

    it('phiếu in lại ghi định mức / tồn của lượt vừa tính, không phải số lúc ký', async () => {
      const giam = await signedLenh('TP7', 100);
      await setNeed(giam.revId, giam.mat.id, 60);
      await S.revise(giam.orderId);
      expect(await printBasis(giam.id)).toEqual({ buyQty: 60, requiredQty: 60, actualStock: 0 });

      const themTon = await signedLenh('TP8', 100);
      await L.stock(themTon.mat.id, w.ws.phoiWhId, 40);
      await S.revise(themTon.orderId);
      expect(await printBasis(themTon.id)).toEqual({
        buyQty: 60,
        requiredQty: 100,
        actualStock: 40,
      });
    });

    it('nhu cầu TĂNG mà phần mua dư đã che: số cần tăng theo, người mua không hạ được số mua xuống mức thiếu', async () => {
      const mat = await mkMat('TP9');
      const { piId, revId } = await mkLenh([{ materialId: mat.id, need: 50 }]);
      await purchase.computeAndUpsertProposals(piId.toString());
      const [{ id }] = await linesOf(mat.id);
      await h.prisma.purchaseProposalItem.update({ where: { id }, data: { orderQty: 100 } });
      const orderId = await signedOrder([id]);
      await setNeed(revId, mat.id, 90);
      await purchase.computeAndUpsertProposals(piId.toString());
      expect(await linesOf(mat.id)).toHaveLength(1);

      await S.revise(orderId);

      expect(await S.row(id)).toMatchObject({ status: 'NEW', buyQty: 90, orderQty: 100 });
      expect(await linesOf(mat.id)).toHaveLength(1);
    });

    it('đơn khác đang chờ về phần mua dư: trừ phần đó khỏi số cần của dòng sắp đặt lại', async () => {
      const a = await signedLenh('TPD', 100);
      const { proposalId } = await h.prisma.purchaseProposalItem.findUniqueOrThrow({
        where: { id: a.id },
      });
      // Dòng của SKU đã huỷ ở đơn khác: cần 0, NCC vẫn giao 60.
      const du = await h.prisma.purchaseProposalItem.create({
        data: { proposalId, materialId: a.mat.id, buyQty: 60, orderQty: 60 },
      });
      await signedOrder([du.id]);
      await h.prisma.purchaseProposalItem.update({ where: { id: du.id }, data: { buyQty: 0 } });

      await S.revise(a.orderId);

      expect(await S.row(a.id)).toMatchObject({ status: 'NEW', buyQty: 40, orderQty: 100 });
      // Lệnh trông vào 60 đó nên dòng kia ghi cần 60: hàng về thì giữ cho lệnh.
      expect(await S.row(du.id)).toMatchObject({ status: 'PURCHASING', buyQty: 60, orderQty: 60 });
    });

    it('dòng ở đơn khác vẫn mua thừa: tin "nhu cầu giảm" còn mở sau Thay phiếu', async () => {
      const a = await signedLenh('TPE', 60);
      await setNeed(a.revId, a.mat.id, 100);
      await purchase.computeAndUpsertProposals(a.piId.toString());
      await signedOrder([(await linesOf(a.mat.id))[1].id]);

      await setNeed(a.revId, a.mat.id, 25);
      await purchase.computeAndUpsertProposals(a.piId.toString());
      expect(await dropNumbers(a.piId, a.mat.id)).toEqual([[25, 100]]);
      await S.revise(a.orderId);

      expect(await S.row(a.id)).toMatchObject({ status: 'NEW', buyQty: 0, orderQty: 60 });
      // Còn đơn 40 cho nhu cầu 25: tin ghi số đã ký còn lại.
      expect(await dropNumbers(a.piId, a.mat.id)).toEqual([[25, 40]]);
    });

    it('nhu cầu tăng lại đủ dùng đơn còn lại: Thay phiếu xong thì đóng tin, không so với số cần cũ', async () => {
      const a = await signedLenh('TPH', 60);
      await setNeed(a.revId, a.mat.id, 100);
      await purchase.computeAndUpsertProposals(a.piId.toString());
      await signedOrder([(await linesOf(a.mat.id))[1].id]);
      await setNeed(a.revId, a.mat.id, 25);
      await purchase.computeAndUpsertProposals(a.piId.toString());
      await setNeed(a.revId, a.mat.id, 70);

      await S.revise(a.orderId);

      expect(await S.row(a.id)).toMatchObject({ status: 'NEW', buyQty: 30, orderQty: 60 });
      expect(await dropNumbers(a.piId, a.mat.id)).toEqual([]);
    });

    it('ghi Thay phiếu lỗi giữa chừng: dòng vẫn đã ký với số cần đã hạ thì vẫn phải còn tin', async () => {
      const a = await signedLenh('TPI', 100);
      await setNeed(a.revId, a.mat.id, 40);
      jest
        .spyOn(S.orders as unknown as { undoRoundingTx: () => Promise<void> }, 'undoRoundingTx')
        .mockRejectedValueOnce(new Error('mất kết nối'));
      await expect(S.revise(a.orderId)).rejects.toThrow('mất kết nối');

      expect(await S.row(a.id)).toMatchObject({ status: 'PURCHASING', buyQty: 40, orderQty: 100 });
      expect(await dropNumbers(a.piId, a.mat.id)).toEqual([[40, 100]]);
    });

    it('đơn gộp 2 lệnh, vật tư hao 10%: tổng số cần đủ cả phần hao', async () => {
      const mat = await mkMat('TPF');
      await h.prisma.material.update({
        where: { id: mat.id },
        data: { purchaseWastePercentage: 10 },
      });
      for (let i = 0; i < 2; i++) {
        const { piId } = await mkLenh([{ materialId: mat.id, need: 100 }]);
        await purchase.computeAndUpsertProposals(piId.toString());
      }
      const lines = await linesOf(mat.id);
      expect(lines.map((l) => l.buyQty.toNumber())).toEqual([110, 110]);
      const orderId = await signedOrder(lines.map((l) => l.id));
      await L.stock(mat.id, w.ws.phoiWhId, 110);

      await S.revise(orderId);

      const sau = await linesOf(mat.id);
      expect(sau.reduce((sum, l) => sum + l.buyQty.toNumber(), 0)).toBeCloseTo(110, 4);
    });

    it('dòng cần 0 còn nằm trong đơn chờ duyệt, lượt tính sau đóng dòng: bỏ luôn số mua cũ', async () => {
      const { mat, piId, id, orderId } = await signedLenh('TPG', 10);
      await L.stock(mat.id, w.ws.phoiWhId, 10);
      await S.revise(orderId);
      expect(await S.row(id)).toMatchObject({ status: 'NEW', buyQty: 0, orderQty: 10 });

      await purchase.computeAndUpsertProposals(piId.toString());

      expect(await S.row(id)).toMatchObject({
        status: 'PURCHASED',
        orderQty: null,
        supplierOrderId: null,
      });
    });

    it('nhu cầu không đổi: dòng giữ nguyên, không sinh dòng mới', async () => {
      const { mat, id, orderId } = await signedLenh('TP2', 100);
      await S.revise(orderId);
      expect(await S.row(id)).toMatchObject({ status: 'NEW', buyQty: 100, orderQty: null });
      expect(await linesOf(mat.id)).toHaveLength(1);
    });

    it('số mua đã làm tròn lúc ký (10,43 -> 11 Cái): trả về đúng 10,43 đã ký, không về số cần mới', async () => {
      const { mat, revId, id, orderId } = await signedLenh('TP3', 10.43, 'Cái');
      expect(await S.row(id)).toMatchObject({ buyQty: 10.43, orderQty: 11 });
      await setNeed(revId, mat.id, 5);
      await S.revise(orderId);
      expect(await S.row(id)).toMatchObject({ status: 'NEW', buyQty: 5, orderQty: 10.43 });
    });

    it('lệnh có 2 dòng đã ký ở 2 đơn: chỉ hạ dòng của đơn đang Thay phiếu', async () => {
      const a = await signedLenh('TP4', 60);
      await setNeed(a.revId, a.mat.id, 100);
      await purchase.computeAndUpsertProposals(a.piId.toString());
      const b = (await linesOf(a.mat.id))[1];
      expect(b.buyQty.toNumber()).toBe(40);
      await signedOrder([b.id]);

      await setNeed(a.revId, a.mat.id, 70);
      await S.revise(a.orderId);

      expect(await S.row(a.id)).toMatchObject({ status: 'NEW', buyQty: 30, orderQty: 60 });
      expect(await S.row(b.id)).toMatchObject({
        status: 'PURCHASING',
        buyQty: 40,
        orderQty: null,
      });
      expect(await openDropNotices(a.piId, a.mat.id)).toBe(0);
    });

    it('đơn gộp 2 lệnh: lệnh sau nhả tồn đang giữ thì lệnh trước cũng được hạ', async () => {
      const mat = await mkMat('TP5');
      const a = await mkLenh([{ materialId: mat.id, need: 10 }]);
      await purchase.computeAndUpsertProposals(a.piId.toString());
      await L.stock(mat.id, w.ws.phoiWhId, 10);
      // Lệnh B giữ hết 10 trong kho, còn phải mua 5.
      const b = await mkLenh([{ materialId: mat.id, need: 15 }]);
      await purchase.computeAndUpsertProposals(b.piId.toString());
      const [la, lb] = await linesOf(mat.id);
      expect([la.buyQty.toNumber(), lb.buyQty.toNumber()]).toEqual([10, 5]);
      const orderId = await signedOrder([la.id, lb.id]);

      await setNeed(b.revId, mat.id, 0);
      await S.revise(orderId);

      expect(await S.row(la.id)).toMatchObject({ status: 'NEW', buyQty: 0, orderQty: 10 });
      expect(await S.row(lb.id)).toMatchObject({ status: 'NEW', buyQty: 0, orderQty: 5 });
    });
  });

  /** Giám đốc duyệt huỷ SKU 2. */
  const cancelSecond = async (inv: { orderIds: bigint[] }) => {
    const cancel = h.moduleRef.get(OrderCancellationService, { strict: false });
    const actor = { id: w.admin, roles: ['ADMIN', 'BOSS'] };
    const req = await cancel.request(actor, {
      productionOrderId: inv.orderIds[1].toString(),
      reason: 'huy thu',
    });
    await cancel.decide(actor, req.id, { approve: true });
  };

  describe('huỷ SKU, SKU còn lại đang chạy, vật tư đã ký ở 2 đơn', () => {
    /** SKU 1 cần 25, SKU 2 cần 75; đơn A ký 60, đơn B ký 40; huỷ SKU 2. */
    const setup = async (t: string) => {
      const M = await mkMat(t);
      const inv = await w.newInvoice({
        quantities: [1, 1],
        bomRevisionIds: [
          await mkRev([{ materialId: M.id, need: 25 }]),
          await mkRev([{ materialId: M.id, need: 35 }]),
        ],
      });
      await h.prisma.productionInvoiceItem.updateMany({
        where: { id: { in: inv.itemIds } },
        data: { prodApprovalStatus: 'APPROVED' },
      });
      await purchase.computeAndUpsertProposals(inv.piId.toString());
      const a = (await linesOf(M.id))[0].id;
      const orderA = await signedOrder([a]);
      const { bomRevisionId } = await h.prisma.productionOrder.findUniqueOrThrow({
        where: { id: inv.orderIds[1] },
      });
      await setNeed(bomRevisionId, M.id, 75);
      await purchase.computeAndUpsertProposals(inv.piId.toString());
      const b = (await linesOf(M.id))[1].id;
      const orderB = await signedOrder([b]);
      await cancelSecond(inv);
      expect(await S.row(a)).toMatchObject({ status: 'PURCHASING', buyQty: 25, orderQty: 60 });
      expect(await S.row(b)).toMatchObject({ status: 'PURCHASING', buyQty: 0, orderQty: 40 });
      return { M, inv, a, b, orderA, orderB };
    };

    it('Thay phiếu đơn A: đơn B gánh phần còn cần, hàng về giữ cho lệnh nên lệnh khác không lấy mất', async () => {
      const { M, inv, a, b, orderA } = await setup('HA');

      await S.revise(orderA);

      expect(await S.row(a)).toMatchObject({ status: 'NEW', buyQty: 0, orderQty: 60 });
      expect(await S.row(b)).toMatchObject({ status: 'PURCHASING', buyQty: 25, orderQty: 40 });
      expect(await dropNumbers(inv.piId, M.id)).toEqual([[25, 40]]);
      await L.receive(b, 40);
      const held = await h.prisma.stockReservation.aggregate({
        where: { materialId: M.id, productionInvoiceId: inv.piId, status: 'ACTIVE' },
        _sum: { quantity: true },
      });
      expect(held._sum.quantity?.toNumber()).toBe(25);
      // Nhận đủ thì không còn gì để làm việc với NCC.
      expect(await dropNumbers(inv.piId, M.id)).toEqual([]);
    });

    it('Kho nhận đơn B đúng lúc lượt tính đang nâng số cần: nhận theo số cần mới, vẫn giữ đủ cho lệnh', async () => {
      const { M, inv, b } = await setup('HE');
      const { proposalId } = await h.prisma.purchaseProposalItem.findUniqueOrThrow({
        where: { id: b },
      });

      let receiving: Promise<unknown> = Promise.resolve();
      await h.prisma.$transaction(
        async (tx) => {
          await lockBusinessKey(tx, `purchase-proposal-mutate:${proposalId}`);
          receiving = L.receive(b, 40);
          await new Promise((r) => setTimeout(r, 800));
          await tx.purchaseProposalItem.update({ where: { id: b }, data: { buyQty: 25 } });
        },
        { timeout: 20_000 },
      );
      await receiving;

      const held = await h.prisma.stockReservation.aggregate({
        where: { materialId: M.id, productionInvoiceId: inv.piId, status: 'ACTIVE' },
        _sum: { quantity: true },
      });
      expect(held._sum.quantity?.toNumber()).toBe(25);
    });

    it('đóng phần thiếu đơn A: đơn B cũng gánh phần còn cần, không mua lại', async () => {
      const { M, a, b, orderA } = await setup('HB');
      await S.orders.closeShortage(orderA, [a.toString()], 'NCC hết hàng', w.admin, ADMIN_ROLES);
      expect(await S.row(b)).toMatchObject({ status: 'PURCHASING', buyQty: 25, orderQty: 40 });
      const buying = (await linesOf(M.id)).filter(
        (l) => l.status === 'NEW' && l.buyQty.toNumber() > 0,
      );
      expect(buying).toEqual([]);
    });

    it('nhu cầu nhích lên: tin còn mở, tin sáng Giám đốc theo số mới; ký lại thì tính lại; về lại số cần lúc ký thì đóng', async () => {
      const { M, inv, a, orderA } = await setup('HC');
      expect(await dropNumbers(inv.piId, M.id)).toEqual([[25, 100]]);
      // Mục đang chờ gom vào tin sáng (DB test không có Giám đốc nhận tin nên đặt sẵn).
      const cho = await h.prisma.bossDigestItem.create({
        data: {
          type: 'PURCHASE_DEMAND_DROPPED',
          dedupeKey: `PURCHASE_DEMAND_DROPPED:${inv.piId}:${M.id}`,
          title: 'chỉ còn cần 25',
          message: '',
        },
      });
      const { bomRevisionId } = await h.prisma.productionOrder.findUniqueOrThrow({
        where: { id: inv.orderIds[0] },
      });
      const tinhLai = async (need: number) => {
        await setNeed(bomRevisionId, M.id, need);
        await purchase.computeAndUpsertProposals(inv.piId.toString());
      };

      await tinhLai(26);
      expect(await dropNumbers(inv.piId, M.id)).toEqual([[26, 100]]);
      const tinSang = await h.prisma.bossDigestItem.delete({ where: { id: cho.id } });
      expect(tinSang).toMatchObject({ count: 1, data: { neededQty: 26, signedQty: 100 } });
      expect(tinSang.title).toContain('chỉ còn cần 26');

      await S.revise(orderA);
      expect(await dropNumbers(inv.piId, M.id)).toEqual([[26, 40]]);
      await S.approve(orderA);
      expect(await S.row(a)).toMatchObject({ status: 'PURCHASING', buyQty: 0, orderQty: 60 });
      expect(await dropNumbers(inv.piId, M.id)).toEqual([[26, 100]]);

      await tinhLai(100);
      expect(await dropNumbers(inv.piId, M.id)).toEqual([]);
    });

    it('lệnh đã Kết thúc, đơn A nhận 20 rồi đóng phần thiếu: tin ghi theo đơn B còn lại', async () => {
      const { M, inv, a, orderA } = await setup('HD');
      await L.receive(a, 20);
      expect(await dropNumbers(inv.piId, M.id)).toEqual([[25, 100]]);
      await h.prisma.productionOrder.update({
        where: { id: inv.orderIds[0] },
        data: { floorStage: 'FINISHED' },
      });
      await S.orders.closeShortage(orderA, [a.toString()], 'NCC hết hàng', w.admin, ADMIN_ROLES);
      expect(await dropNumbers(inv.piId, M.id)).toEqual([[5, 40]]);
    });
  });

  describe('huỷ SKU khi SKU còn lại đã Kết thúc', () => {
    /** SKU 1 xong, Giám đốc duyệt huỷ SKU 2. */
    const cancelLast = async (inv: { orderIds: bigint[] }) => {
      await h.prisma.productionOrder.update({
        where: { id: inv.orderIds[0] },
        data: { floorStage: 'FINISHED' },
      });
      await cancelSecond(inv);
    };
    /** SKU 1 cần 50 M; SKU 2 cần 30 M + 20 N. `ky`: đã ký NCC. SKU 1 xong rồi Giám đốc duyệt huỷ SKU 2. */
    const setup = async (t: string, ky: boolean) => {
      const M = await mkMat(`${t}M`);
      const N = await mkMat(`${t}N`);
      const inv = await w.newInvoice({
        quantities: [1, 1],
        bomRevisionIds: [
          await mkRev([{ materialId: M.id, need: 50 }]),
          await mkRev([
            { materialId: M.id, need: 30 },
            { materialId: N.id, need: 20 },
          ]),
        ],
      });
      await h.prisma.productionInvoiceItem.updateMany({
        where: { id: { in: inv.itemIds } },
        data: { prodApprovalStatus: 'APPROVED' },
      });
      await purchase.computeAndUpsertProposals(inv.piId.toString());
      const ids = [(await linesOf(M.id))[0].id, (await linesOf(N.id))[0].id];
      const orderId = ky ? await signedOrder(ids) : null;
      return { M, N, inv, ids, orderId, cancelSku2: () => cancelLast(inv) };
    };
    const allLines = async (...mats: { id: bigint }[]) =>
      (await Promise.all(mats.map((m) => linesOf(m.id)))).flat();

    it('dòng đã ký: số cần hạ về phần của SKU đã xong, giữ số đã ký, không sinh dòng / giữ chỗ mới', async () => {
      const { M, N, ids, orderId, cancelSku2 } = await setup('H1', true);
      await cancelSku2();
      expect(await S.row(ids[0])).toMatchObject({
        status: 'PURCHASING',
        buyQty: 50,
        orderQty: 80,
      });
      expect(await S.row(ids[1])).toMatchObject({ status: 'PURCHASING', buyQty: 0, orderQty: 20 });
      expect(await allLines(M, N)).toHaveLength(2);
      expect(await L.activeReservations(M.id)).toBe(0);

      // NCC không giao: vật tư chỉ SKU huỷ dùng thì không mua lại.
      await S.orders.closeShortage(orderId!, [ids[1].toString()], 'NCC hết hàng', w.admin, [
        'ADMIN',
      ]);
      expect(await linesOf(N.id)).toHaveLength(1);
    });

    it('bấm "Tạo lại" sau khi huỷ: tin "nhu cầu giảm" còn mở khi NCC vẫn giao theo số đã ký; tin mua gộp lỗi không bị đóng', async () => {
      const { M, N, inv, cancelSku2 } = await setup('H6', true);
      await cancelSku2();
      const conMo = async () => [
        (await openDropNotices(inv.piId, M.id)) > 0,
        (await openDropNotices(inv.piId, N.id)) > 0,
      ];
      expect(await conMo()).toEqual([true, true]);

      const khoaTonChung = SHARED_POOL_PURCHASE_FAILED_KEY;
      await h.prisma.notification.deleteMany({ where: { dedupeKey: khoaTonChung } });
      await h.moduleRef
        .get(NotificationsService, { strict: false })
        .emit('NON_STEEL_PURCHASE_FAILED', {
          entityId: inv.piId.toString(),
          dedupeKey: khoaTonChung,
          params: { piCode: 'X', count: 1, sharedPoolOnly: true },
        });
      const tinTonChung = () =>
        h.prisma.notificationRecipient.count({
          where: { resolvedAt: null, notification: { dedupeKey: khoaTonChung } },
        });
      expect(await tinTonChung()).toBeGreaterThan(0);
      const loi = jest
        .spyOn(
          h.moduleRef.get(MaterialYieldRecipePurchaseService, { strict: false }),
          'recomputeSharedPoolForCancelledInvoice',
        )
        .mockRejectedValue(new Error('loi thu'));
      try {
        await expect(
          PI().retryProductionOrder(inv.piId.toString(), inv.itemIds[0].toString(), w.admin),
        ).rejects.toThrow('Tính mua tồn chung');
      } finally {
        loi.mockRestore();
      }
      expect(await conMo()).toEqual([true, true]);
      expect(await tinTonChung()).toBeGreaterThan(0);
      await h.prisma.notification.deleteMany({ where: { dedupeKey: khoaTonChung } });
    });

    it('chỉ còn dòng của SKU huỷ: hạ xong đề xuất hết việc, tin "n vật tư cần mua" đóng', async () => {
      const M = await mkMat('H7M');
      const N = await mkMat('H7N');
      await L.stock(M.id, w.ws.phoiWhId, 50);
      const inv = await w.newInvoice({
        quantities: [1, 1],
        bomRevisionIds: [
          await mkRev([{ materialId: M.id, need: 50 }]),
          await mkRev([{ materialId: N.id, need: 20 }]),
        ],
      });
      await purchase.computeAndUpsertProposals(inv.piId.toString());
      const [n] = await linesOf(N.id);
      expect(await openCreatedNotices(n.proposalId)).toBeGreaterThan(0);
      await cancelLast(inv);
      expect(await S.row(n.id)).toMatchObject({ status: 'PURCHASED', buyQty: 0 });
      expect(await openCreatedNotices(n.proposalId)).toBe(0);
    });

    it('dòng chờ cuối cùng là mua chung của xưởng: lượt mua chung hạ về 0 thì tin "n vật tư cần mua" cũng đóng', async () => {
      const M = await mkMat('H8M');
      const inv = await w.newInvoice({
        quantities: [1, 1],
        bomRevisionIds: [
          await mkRev([{ materialId: M.id, need: 50 }]),
          await mkRev([{ materialId: M.id, need: 20 }]),
        ],
      });
      await purchase.computeAndUpsertProposals(inv.piId.toString());
      const [m] = await linesOf(M.id);
      const { inputId } = await L.mkRecipe('H8', { ppb: 1, warehouseId: w.ws.phoiWhId });
      const chung = await h.prisma.purchaseProposalItem.create({
        data: { proposalId: m.proposalId, materialId: inputId, buyQty: 20, sharedPool: true },
      });
      await signedOrder([m.id]);
      expect(await openCreatedNotices(m.proposalId)).toBeGreaterThan(0);
      await cancelLast(inv);
      expect(await S.row(chung.id)).toMatchObject({ status: 'PURCHASED', buyQty: 0 });
      expect(await openCreatedNotices(m.proposalId)).toBe(0);
    });

    it('dòng chưa ký: hạ về phần của SKU đã xong, vật tư chỉ SKU huỷ dùng thì đóng', async () => {
      const { M, N, ids, cancelSku2 } = await setup('H2', false);
      await cancelSku2();
      expect(await S.row(ids[0])).toMatchObject({ status: 'NEW', buyQty: 50 });
      expect(await S.row(ids[1])).toMatchObject({ status: 'PURCHASED', buyQty: 0 });
      expect(await allLines(M, N)).toHaveLength(2);
    });

    it('đã nhận 70, xuất 50 cho SKU 1: hạ về 70 đã nhận; 20 còn trong kho không giữ cho lệnh đã xong', async () => {
      const { M, ids, inv, cancelSku2 } = await setup('H3', true);
      await L.receive(ids[0], 70);
      await h.prisma.stockReservation.updateMany({
        where: { materialId: M.id, productionInvoiceId: inv.piId, quantity: 70 },
        data: { consumedQty: 50 },
      });
      await L.stock(M.id, w.ws.phoiWhId, -50);
      await cancelSku2();
      expect(await S.row(ids[0])).toMatchObject({
        status: 'PURCHASING',
        buyQty: 70,
        orderQty: 80,
        receivedQty: 70,
      });
      expect(await linesOf(M.id)).toHaveLength(1);
      expect(await L.activeReservations(M.id)).toBe(0);
    });

    it('dòng mua đang ít hơn nhu cầu của SKU đã xong: không mua thêm, không giữ tồn', async () => {
      const { M, ids, cancelSku2 } = await setup('H4', false);
      await h.prisma.purchaseProposalItem.update({ where: { id: ids[0] }, data: { buyQty: 5 } });
      await L.stock(M.id, w.ws.phoiWhId, 10);
      await cancelSku2();
      expect(await S.row(ids[0])).toMatchObject({ status: 'NEW', buyQty: 5 });
      expect(await linesOf(M.id)).toHaveLength(1);
      expect(await L.activeReservations(M.id)).toBe(0);
    });

    it('hạ bị lỗi lúc huỷ: Admin được báo, bấm "Tạo lại dòng mua ngoài sắt" thì hạ nốt', async () => {
      const { ids, inv, cancelSku2 } = await setup('H5', true);
      const loi = jest
        .spyOn(purchase, 'computeAndUpsertProposals')
        .mockRejectedValue(new Error('loi thu'));
      try {
        await cancelSku2();
      } finally {
        loi.mockRestore();
      }
      const failedNotices = () =>
        h.prisma.notificationRecipient.count({
          where: {
            resolvedAt: null,
            notification: { dedupeKey: `NON_STEEL_PURCHASE_FAILED:${inv.piId}` },
          },
        });
      expect(await failedNotices()).toBeGreaterThan(0);
      expect((await S.row(ids[0])).buyQty).toBe(80);

      await expect(
        PI().retryProductionOrder(inv.piId.toString(), inv.itemIds[0].toString(), w.admin),
      ).rejects.toThrow('đã hạ');
      expect(await S.row(ids[0])).toMatchObject({ buyQty: 50, orderQty: 80 });
      expect(await S.row(ids[1])).toMatchObject({ buyQty: 0, orderQty: 20 });
      expect(await failedNotices()).toBe(0);
    });
  });
});
