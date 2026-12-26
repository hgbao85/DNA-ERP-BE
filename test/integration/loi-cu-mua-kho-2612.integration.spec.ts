import { HttpException } from '@nestjs/common';
import {
  AccessoryItemKind,
  DetailGroup,
  ManhGroup,
  MfgStage,
  PieceStepBundleStatus,
  PlanFormStatus,
  ProcessStep,
  PurchaseProposalStatus,
  ReservationStatus,
  StockLedgerRefType,
  StockReservationRefType,
} from '../../src/generated/prisma/client';
import { BUSINESS_ROLES } from '../../src/common/constants/roles.constant';
import { MATERIAL_GROUP_SYSTEM_KEYS } from '../../src/common/constants/material-group-system-keys.constant';
import { MaterialIssuesService } from '../../src/modules/material-issues/material-issues.service';
import { MaterialYieldRecipeIssuesService } from '../../src/modules/material-yield-recipes/material-yield-recipe-issues.service';
import { MaterialYieldRecipeProductionService } from '../../src/modules/material-yield-recipes/material-yield-recipe-production.service';
import { MaterialYieldRecipesService } from '../../src/modules/material-yield-recipes/material-yield-recipes.service';
import { NotificationsService } from '../../src/modules/notifications/notifications.service';
import { ConsumableMaterialPurchaseService } from '../../src/modules/production-invoices/consumable-material-purchase.service';
import { dropUnneededNonSteelLines } from '../../src/modules/production-invoices/drop-unneeded-purchase.util';
import { MaterialYieldRecipePurchaseService } from '../../src/modules/production-invoices/material-yield-recipe-purchase.service';
import {
  PreviewContext,
  loadPreviewExistingItems,
  toDemandOrder,
} from '../../src/modules/production-invoices/non-steel-demand.util';
import { OrderCancellationService } from '../../src/modules/production-invoices/order-cancellation/order-cancellation.service';
import { ProductionOrdersService } from '../../src/modules/production-orders/production-orders.service';
import { SkusService } from '../../src/modules/skus/skus.service';
import { StockReservationsService } from '../../src/modules/stock/stock-reservations.service';
import { runCheck } from './data-health-vong3.fixture';
import { LenhRef, LoiC, RecipeRef, URL_IMG } from './loi-c.fixture';
import {
  Outcome,
  P1Harness,
  P1World,
  World,
  createHarness,
  expectNoServerFault,
  httpStatus,
  lockSql,
  msg,
  raceWith,
  rowLockSql,
} from './p1-kcs.fixture';
import { ADMIN_ROLES, SoLe } from './so-le-hang-dem.fixture';

/**
 * 26/12/2026 - "các lỗi cũ", phần mua ngoài sắt + nhận hàng + kho: H6, H2, D6, D10, E10, E11, E17, D11, T3-08, T3-05.
 * Ca ghi [canh] là ca giữ hành vi (xanh cả code cũ lẫn mới); ca còn lại tái hiện lỗi cũ.
 * Service thật trên Postgres TEST; dữ liệu tự dựng (hậu tố riêng), tự dọn.
 */
jest.setTimeout(240_000);

const tag = `lcmk-${Date.now()}`;

interface DemandView {
  requiredOutputQty: number;
  onHandOutputQty: number;
  shortfallOutputQty: number;
  outputToMakeQty: number;
  inputToIssueQty: number;
}

describe('Lỗi cũ 26/12 - mua ngoài sắt, nhận hàng, kho (service + Postgres thật)', () => {
  let h: P1Harness;
  let w: P1World;
  let L: LoiC;
  let S: SoLe;
  let purchase: ConsumableMaterialPurchaseService;
  let weavingPointId: bigint;
  let createdGroupId: bigint | null = null;
  const revIds: bigint[] = [];
  const planFormIds: bigint[] = [];
  const productIds: bigint[] = [];

  const get = <T>(token: new (...args: never[]) => T): T =>
    h.moduleRef.get(token, { strict: false });

  beforeAll(async () => {
    h = await createHarness({ realEmit: true });
    w = new P1World(h, tag);
    await w.init();
    L = new LoiC(h, w, tag);
    await L.init();
    // Ghi định mức mảnh cần nhóm vật tư hệ thống "Sắt".
    await L.steelGroupId();
    S = new SoLe(h, w, L, tag);
    await S.ensureConfigRow();
    purchase = get(ConsumableMaterialPurchaseService);
    weavingPointId = (
      await h.prisma.weavingPoint.create({
        data: { code: w.code('DAN'), fullName: 'Điểm đan thử' },
      })
    ).id;
    const other = await h.prisma.materialGroup.findUnique({
      where: { systemKey: MATERIAL_GROUP_SYSTEM_KEYS.OTHER },
    });
    if (!other) {
      createdGroupId = (
        await h.prisma.materialGroup.create({
          data: {
            name: w.code('NHOM-KHAC'),
            systemKey: MATERIAL_GROUP_SYSTEM_KEYS.OTHER,
            codePrefix: w.code('KH'),
          },
        })
      ).id;
    }
  }, 120_000);

  afterAll(async () => {
    if (!h) return;
    const p = h.prisma;
    if (planFormIds.length > 0) {
      const planFormId = { in: planFormIds };
      await p.planFormManhReview.deleteMany({ where: { planFormId } });
      await p.planFormDetailReview.deleteMany({ where: { planFormId } });
      const revs = await p.bomRevision.findMany({ where: { sourcePlanFormId: planFormId } });
      // Trên code cũ việc nộp lại ghi được mảnh / dòng định mức - dọn cả để chạy đỏ không để rác trong DB test.
      const bomRevisionId = { in: revs.map((r) => r.id) };
      await p.pieceMaterialItem.deleteMany({ where: { bomRevisionId } });
      await p.pieceBom.deleteMany({ where: { bomRevisionId } });
      await p.bomPiece.deleteMany({ where: { bomRevisionId } });
      await p.bomRevision.deleteMany({ where: { id: bomRevisionId } });
      await p.piece.deleteMany({ where: { mfgProductId: { in: productIds } } });
      await p.planForm.deleteMany({ where: { id: planFormId } });
      await p.mfgProduct.deleteMany({ where: { id: { in: productIds } } });
    }
    if (w) {
      const materialId = { in: w.ids.materials };
      await p.materialIssue.deleteMany({ where: { materialId } });
      await p.weavingIssueMaterial.deleteMany({ where: { weavingPointId } });
      await p.weavingPoint.delete({ where: { id: weavingPointId } });
      await p.consumableBom.deleteMany({ where: { bomRevisionId: { in: revIds } } });
      await p.bomAccessoryItem.deleteMany({ where: { bomRevisionId: { in: revIds } } });
    }
    if (S) await S.cleanup();
    if (createdGroupId) await p.materialGroup.deleteMany({ where: { id: createdGroupId } });
    await h.close();
  }, 120_000);

  // ----------------------------------------------------------------------------------------------
  // Dựng dữ liệu
  // ----------------------------------------------------------------------------------------------

  type Need = { materialId: bigint; need: number; spec?: string };

  /** Định mức 1 bản: vật tư không quy cách = tiêu hao công đoạn Hàn; có quy cách = phụ kiện (nệm). */
  async function mkRev(needs: Need[]): Promise<bigint> {
    const revId = await w.makeBomRevision(70 + revIds.length, []);
    revIds.push(revId);
    for (const { materialId, need, spec } of needs) {
      if (spec === undefined) {
        await h.prisma.consumableBom.create({
          data: { bomRevisionId: revId, stage: MfgStage.HAN, materialId, qtyPerUnit: need },
        });
      } else {
        await h.prisma.bomAccessoryItem.create({
          data: {
            bomRevisionId: revId,
            materialId,
            kind: AccessoryItemKind.ACCESSORY,
            qtyPerUnit: need,
            spec,
          },
        });
      }
    }
    return revId;
  }

  /** Lệnh đã duyệt, mỗi phần tử = 1 SKU (1 bộ). */
  async function mkLenh(skus: Need[][]): Promise<World> {
    const bomRevisionIds: bigint[] = [];
    for (const needs of skus) bomRevisionIds.push(await mkRev(needs));
    const inv = await w.newInvoice({ quantities: skus.map(() => 1), bomRevisionIds });
    await h.prisma.productionInvoiceItem.updateMany({
      where: { id: { in: inv.itemIds } },
      data: { prodApprovalStatus: 'APPROVED' },
    });
    return inv;
  }

  const compute = (inv: World) => purchase.computeAndUpsertProposals(inv.piId.toString());

  async function mkMat(
    t: string,
    unit = 'Kg',
    extra: { buyerId?: string; roundUp?: boolean } = {},
  ) {
    const m = await L.mkMaterial(t, unit, { roundUp: extra.roundUp });
    if (extra.buyerId) {
      await h.prisma.material.update({ where: { id: m.id }, data: { buyerId: extra.buyerId } });
    }
    return m;
  }

  const linesOf = async (materialId: bigint) =>
    (await L.itemsOf(materialId)).map((i) => ({
      id: i.id,
      proposalId: i.proposalId,
      buyQty: i.buyQty.toNumber(),
      status: i.status,
    }));

  /** Dòng còn PHẢI MUA (chưa ký, số > 0). */
  const openLines = async (materialId: bigint) =>
    (await linesOf(materialId))
      .filter(
        (l) =>
          l.status !== PurchaseProposalStatus.PURCHASING &&
          l.status !== PurchaseProposalStatus.PURCHASED &&
          l.buyQty > 0,
      )
      .map((l) => l.buyQty);

  /** Phần đang giữ CHƯA xuất của lệnh cho 1 vật tư (theo quy cách nếu truyền). */
  async function held(piId: bigint, materialId: bigint, spec?: string): Promise<number> {
    const rows = await h.prisma.stockReservation.findMany({
      where: {
        productionInvoiceId: piId,
        materialId,
        status: ReservationStatus.ACTIVE,
        ...(spec === undefined ? {} : { spec }),
      },
    });
    return rows.reduce(
      (s, r) => s + Math.max(0, r.quantity.toNumber() - r.consumedQty.toNumber()),
      0,
    );
  }

  /** Đơn NCC đã ký gồm các dòng cho trước. */
  async function signed(itemIds: bigint[]): Promise<string> {
    const orderId = await S.mkOrder((await S.mkSupplier()).id, itemIds);
    await S.approve(orderId);
    return orderId;
  }

  async function finish(orderId: bigint): Promise<void> {
    await get(ProductionOrdersService).finishFloor(orderId.toString());
  }

  /** Giám đốc duyệt huỷ SKU thứ `index` của lệnh (luồng thật). */
  async function cancelSku(inv: World, index: number): Promise<void> {
    const cancel = get(OrderCancellationService);
    const actor = { id: w.admin, roles: ['ADMIN', 'BOSS'] };
    const req = await cancel.request(actor, {
      productionOrderId: inv.orderIds[index].toString(),
      reason: 'huy thu',
    });
    await cancel.decide(actor, req.id, { approve: true });
  }

  // ----------------------------------------------------------------------------------------------
  // H6
  // ----------------------------------------------------------------------------------------------

  describe('H6: hàng về cho lệnh đã Kết thúc', () => {
    /** Lệnh 1 SKU cần 100, đã ký mua 100. */
    async function ky100(t: string) {
      const mat = await mkMat(t);
      const inv = await mkLenh([[{ materialId: mat.id, need: 100 }]]);
      await compute(inv);
      const [line] = await linesOf(mat.id);
      await signed([line.id]);
      return { mat, inv, line };
    }

    it('Kết thúc rồi mới nhận: hàng vào kho, lệnh không giữ, lệnh khác không phải mua', async () => {
      const { mat, inv, line } = await ky100('H6A');
      await finish(inv.orderIds[0]);
      await S.receiveGroup([line.id], 100);

      expect(await L.onHand(mat.id, w.ws.phoiWhId)).toBe(100);
      expect(await held(inv.piId, mat.id)).toBe(0);
      const khac = await mkLenh([[{ materialId: mat.id, need: 100 }]]);
      await compute(khac);
      expect(await openLines(mat.id)).toEqual([]);
    });

    it('[canh] SKU còn lại chỉ tạm dừng: hàng về vẫn giữ cho lệnh', async () => {
      const mat = await mkMat('H6B');
      const inv = await mkLenh([
        [{ materialId: mat.id, need: 20 }],
        [{ materialId: mat.id, need: 30 }],
      ]);
      await compute(inv);
      const [line] = await linesOf(mat.id);
      await signed([line.id]);
      await finish(inv.orderIds[0]);
      await get(ProductionOrdersService).pauseFloor(inv.orderIds[1].toString());
      await S.receiveGroup([line.id], 50);

      expect(await held(inv.piId, mat.id)).toBe(50);
    });

    /** Thêm vào lệnh 1 SKU đã duyệt mà tạo lệnh sản xuất lỗi (chưa có lệnh sản xuất). */
    async function themSkuThieuLenh(piId: bigint): Promise<bigint> {
      const extra = await h.prisma.productionInvoiceItem.create({
        data: {
          productionInvoiceId: piId,
          mfgProductId: w.mfgProductId,
          quantity: 1,
          workshopId: w.ws.id,
          prodApprovalStatus: 'APPROVED',
        },
      });
      w.ids.items.push(extra.id);
      return extra.id;
    }

    it('Kết thúc SKU này khi SKU kia chưa có lệnh sản xuất: phần đã giữ còn nguyên, lệnh chưa ghi hoàn thành', async () => {
      const { mat, inv, line } = await ky100('H6F');
      const pi = await h.prisma.productionInvoice.update({
        where: { id: inv.piId },
        data: { status: 'PRODUCING' },
        select: { code: true },
      });
      const extraId = await themSkuThieuLenh(inv.piId);
      const statusOf = async () =>
        (await h.prisma.productionInvoice.findUniqueOrThrow({ where: { id: inv.piId } })).status;
      const listedBy = async (code: string) =>
        (await runCheck(h.prisma, code)).filter((r) => r.pi === pi.code).length;

      await S.receiveGroup([line.id], 60);
      await finish(inv.orderIds[0]);
      expect(await held(inv.piId, mat.id)).toBe(60);
      expect(await statusOf()).toBe('PRODUCING');
      // Còn 40 chờ về và 60 đang giữ đều đúng luật: màn Kiểm tra dữ liệu không báo lệnh này.
      expect(await listedBy('FINISHED_PI_OPEN_PURCHASE')).toBe(0);
      expect(await listedBy('FINISHED_PI_HOLDING')).toBe(0);

      await S.receiveGroup([line.id], 40);
      expect(await held(inv.piId, mat.id)).toBe(100);

      // SKU kia có lệnh sản xuất rồi Kết thúc: lúc này mới nhả hết và ghi hoàn thành.
      const order = await h.prisma.productionOrder.create({
        data: {
          poNumber: w.code('PO-H6F'),
          productionInvoiceItemId: extraId,
          mfgProductId: w.mfgProductId,
          bomRevisionId: revIds[revIds.length - 1],
          quantity: 1,
          status: 'RELEASED',
          floorStage: 'ACTIVE',
        },
      });
      w.ids.orders.push(order.id);
      await finish(order.id);
      expect(await held(inv.piId, mat.id)).toBe(0);
      expect(await statusOf()).toBe('DONE');
    });

    it('[canh] Kiểm tra dữ liệu vẫn nêu lệnh đã xong thật, dù lệnh khác đang có SKU thiếu lệnh sản xuất', async () => {
      const khac = await ky100('H6G-khac');
      await themSkuThieuLenh(khac.inv.piId);
      const { mat, inv } = await ky100('H6G');
      const { code } = await h.prisma.productionInvoice.findUniqueOrThrow({
        where: { id: inv.piId },
      });
      const listedBy = async (check: string) =>
        (await runCheck(h.prisma, check)).filter((r) => r.pi === code).length;
      expect(await listedBy('FINISHED_PI_OPEN_PURCHASE')).toBe(0);

      await finish(inv.orderIds[0]);
      expect(await listedBy('FINISHED_PI_OPEN_PURCHASE')).toBe(1);
      expect(await listedBy('FINISHED_PI_HOLDING')).toBe(0);

      // Phần giữ sót lại sau khi lệnh đã xong (dữ liệu cũ) - dựng thẳng.
      await h.prisma.stockReservation.create({
        data: {
          warehouseId: w.ws.phoiWhId,
          materialId: mat.id,
          productionInvoiceId: inv.piId,
          quantity: 5,
          refType: StockReservationRefType.PRODUCTION_INVOICE,
          refId: inv.piId.toString(),
          idempotencyKey: `${tag}-H6G`,
        },
      });
      expect(await listedBy('FINISHED_PI_HOLDING')).toBe(1);
    });

    it('[canh] SKU đã duyệt chưa có lệnh sản xuất: hàng về vẫn giữ cho lệnh', async () => {
      const { mat, inv, line } = await ky100('H6C');
      await themSkuThieuLenh(inv.piId);
      await finish(inv.orderIds[0]);
      await S.receiveGroup([line.id], 100);

      expect(await held(inv.piId, mat.id)).toBe(100);
    });

    it('Kết thúc chen đúng giữa lúc nhận hàng (đã ghi giữ chỗ, chưa lưu xong): bước nhả sau khi nhận dọn hết', async () => {
      const { mat, inv, line } = await ky100('H6D');
      const reservations = get(StockReservationsService);
      const original = reservations.creditPool.bind(reservations);
      let chen = 0;
      const spy = jest
        .spyOn(reservations, 'creditPool')
        .mockImplementationOnce(async (tx, args) => {
          await original(tx, args);
          chen += 1;
          await finish(inv.orderIds[0]);
        });
      try {
        await S.receiveGroup([line.id], 100);
      } finally {
        spy.mockRestore();
      }

      expect(chen).toBe(1);
      expect(await L.onHand(mat.id, w.ws.phoiWhId)).toBe(100);
      expect(await held(inv.piId, mat.id)).toBe(0);
    });

    it('nhận và Kết thúc bấm cùng lúc (5 lượt): cả hai thành công, không còn giữ chỗ', async () => {
      for (let i = 0; i < 5; i += 1) {
        const { mat, inv, line } = await ky100(`H6E${i}`);
        const res = await Promise.allSettled([
          S.receiveGroup([line.id], 100),
          finish(inv.orderIds[0]),
        ]);
        expect(res.map((r) => (r.status === 'fulfilled' ? 'ok' : msg(r.reason)))).toEqual([
          'ok',
          'ok',
        ]);
        expect(await held(inv.piId, mat.id)).toBe(0);
        expect(await L.onHand(mat.id, w.ws.phoiWhId)).toBe(100);
      }
    });

    it('sắt cây: Kết thúc rồi nhận thì không giữ cho lệnh', async () => {
      const mat = await mkMat('H6F', 'Cây');
      const lineId = await S.mkLine(mat, 10, { stockLengthMm: 6000 });
      await signed([lineId]);
      const { proposal } = await h.prisma.purchaseProposalItem.findUniqueOrThrow({
        where: { id: lineId },
        include: { proposal: true },
      });
      const piId = proposal.productionInvoiceId!;
      const order = await h.prisma.productionOrder.findFirstOrThrow({
        where: { productionInvoiceItem: { productionInvoiceId: piId } },
      });
      await finish(order.id);
      await S.receiveGroup([lineId], 10);

      expect(await L.onHand(mat.id, w.ws.phoiWhId)).toBe(10);
      expect(await held(piId, mat.id)).toBe(0);
    });
  });

  // ----------------------------------------------------------------------------------------------
  // H2
  // ----------------------------------------------------------------------------------------------

  describe('H2: huỷ SKU mà vật tư chỉ SKU đó dùng, đủ tồn nên không có dòng mua', () => {
    /** SKU 1 cần 5 N, SKU 2 cần 50 M, kho đủ cả hai. */
    async function setup(t: string) {
      const M = await mkMat(`${t}M`);
      const N = await mkMat(`${t}N`);
      await L.stock(M.id, w.ws.phoiWhId, 50);
      await L.stock(N.id, w.ws.phoiWhId, 5);
      const inv = await mkLenh([[{ materialId: N.id, need: 5 }], [{ materialId: M.id, need: 50 }]]);
      await compute(inv);
      expect(await openLines(M.id)).toEqual([]);
      expect(await held(inv.piId, M.id)).toBe(50);
      return { M, N, inv };
    }

    const snapshot = async (materialIds: bigint[]) => ({
      holds: (
        await h.prisma.stockReservation.findMany({
          where: { materialId: { in: materialIds } },
          orderBy: { id: 'asc' },
        })
      ).map((r) => [r.id, r.quantity.toNumber(), r.consumedQty.toNumber(), r.status]),
      lines: (
        await h.prisma.purchaseProposalItem.findMany({
          where: { materialId: { in: materialIds } },
          orderBy: { id: 'asc' },
        })
      ).map((r) => [r.id, r.buyQty.toNumber(), r.status]),
    });

    it('giữ 50 chưa xuất -> về 0, không sinh dòng mua, lệnh khác cần 50 không mua', async () => {
      const { M, N, inv } = await setup('H2A');
      const before = (await linesOf(M.id)).length;

      await cancelSku(inv, 1);

      expect(await held(inv.piId, M.id)).toBe(0);
      expect(await held(inv.piId, N.id)).toBe(5);
      expect(await linesOf(M.id)).toHaveLength(before);
      const khac = await mkLenh([[{ materialId: M.id, need: 50 }]]);
      await compute(khac);
      expect(await openLines(M.id)).toEqual([]);
    });

    it('giữ 50 đã xuất 20 -> giữ chỗ còn đúng 20 đã xuất; lệnh khác xuất được 30 còn lại', async () => {
      const { M, inv } = await setup('H2B');
      const issues = get(MaterialIssuesService);
      const xuat = (order: bigint, qty: number) =>
        issues.create(
          order.toString(),
          { stage: MfgStage.HAN, materialId: M.id.toString(), issuedQty: qty },
          w.admin,
          null,
          S.key('xuat'),
        );
      await xuat(inv.orderIds[1], 20);

      await cancelSku(inv, 1);

      const rows = await h.prisma.stockReservation.findMany({
        where: { materialId: M.id, productionInvoiceId: inv.piId },
      });
      expect(rows.reduce((s, r) => s + r.quantity.toNumber(), 0)).toBe(20);
      expect(rows.reduce((s, r) => s + r.consumedQty.toNumber(), 0)).toBe(20);
      const khac = await mkLenh([[{ materialId: M.id, need: 30 }]]);
      await compute(khac);
      expect(await openLines(M.id)).toEqual([]);
      await xuat(khac.orderIds[0], 30);
      expect(await L.onHand(M.id, w.ws.phoiWhId)).toBe(0);
    });

    it('nệm 2 quy cách: chỉ quy cách của SKU huỷ được nhả, quy cách SKU còn lại giữ nguyên', async () => {
      const mat = await mkMat('H2C', 'Cái');
      for (const [spec, qty] of [
        ['X 870x450', 3],
        ['Y 900x500', 4],
      ] as const) {
        await h.ledger.postEntry({
          fromWarehouseId: w.supplierWhId,
          toWarehouseId: w.ws.phoiWhId,
          materialId: mat.id,
          spec,
          qty,
          refType: StockLedgerRefType.OPENING_BALANCE,
          refId: S.key('nem'),
          idempotencyKey: S.key('nem'),
        });
      }
      const inv = await mkLenh([
        [{ materialId: mat.id, need: 4, spec: 'Y 900x500' }],
        [{ materialId: mat.id, need: 3, spec: 'X 870x450' }],
      ]);
      await compute(inv);
      expect(await held(inv.piId, mat.id, 'X 870x450')).toBe(3);
      expect(await held(inv.piId, mat.id, 'Y 900x500')).toBe(4);
      const before = (await linesOf(mat.id)).length;

      await cancelSku(inv, 1);

      expect(await held(inv.piId, mat.id, 'X 870x450')).toBe(0);
      expect(await held(inv.piId, mat.id, 'Y 900x500')).toBe(4);
      expect(await openLines(mat.id)).toEqual([]);
      const zeroNew = (await linesOf(mat.id))
        .slice(before)
        .filter((l) => l.status !== PurchaseProposalStatus.PURCHASED);
      expect(zeroNew).toEqual([]);
    });

    it('[canh] sắt cây của lệnh giữ nguyên khi huỷ SKU', async () => {
      const { inv } = await setup('H2D');
      const sat = await mkMat('H2DSAT', 'Cây');
      const hold = await h.prisma.stockReservation.create({
        data: {
          warehouseId: w.ws.phoiWhId,
          materialId: sat.id,
          quantity: 40,
          stockLengthMm: 6000,
          refType: StockReservationRefType.PRODUCTION_INVOICE,
          refId: inv.piId.toString(),
          productionInvoiceId: inv.piId,
        },
      });

      await cancelSku(inv, 1);

      const after = await h.prisma.stockReservation.findUniqueOrThrow({ where: { id: hold.id } });
      expect([after.quantity.toNumber(), after.status]).toEqual([40, ReservationStatus.ACTIVE]);
    });

    it('chạy lại lượt tính + bỏ dòng thêm 2 lần: giữ chỗ và dòng mua y nguyên, phần đã nhả không quay lại', async () => {
      const { M, N, inv } = await setup('H2E');
      await cancelSku(inv, 1);
      expect(await held(inv.piId, M.id)).toBe(0);
      const first = await snapshot([M.id, N.id]);
      for (let i = 0; i < 2; i += 1) {
        await compute(inv);
        await dropUnneededNonSteelLines(h.prisma, get(NotificationsService), inv.piId, {
          dropUnneeded: true,
        });
      }
      const again = await snapshot([M.id, N.id]);
      expect(again.holds).toEqual(first.holds);
      expect(await openLines(M.id)).toEqual([]);
      expect(await openLines(N.id)).toEqual([]);
    });
  });

  // ----------------------------------------------------------------------------------------------
  // D6
  // ----------------------------------------------------------------------------------------------

  describe('D6: vật tư làm tròn khi mua, nhận về số lẻ rồi tính lại', () => {
    /** Cần 100, ký 100, nhận 40,27. */
    async function nhanLe(t: string) {
      const mat = await mkMat(t, 'Kg', { roundUp: true });
      const inv = await mkLenh([[{ materialId: mat.id, need: 100 }]]);
      await compute(inv);
      const [line] = await linesOf(mat.id);
      expect(line.buyQty).toBe(100);
      await signed([line.id]);
      // Quy đổi 10 đơn vị NCC x 4,027 = 40,27 kg (nhận thẳng số lẻ bị chặn với vật tư "làm tròn khi mua").
      const slip = await L.receipts.reserveSlipCode(w.admin);
      await L.receipts.receive(
        {
          slipCode: slip.code,
          itemIds: [line.id.toString()],
          unitRateQty: 4.027,
          supplierUnitQty: 10,
          deliveredQty: 10,
          supplierSlipUrls: [URL_IMG],
          receiptSlipUrls: [URL_IMG],
        },
        w.admin,
        S.key('rcv-qd'),
        null,
      );
      expect((await S.row(line.id)).receivedQty).toBe(40.27);
      return { mat, inv };
    }

    async function setNeed(inv: World, need: number): Promise<void> {
      const order = await h.prisma.productionOrder.findUniqueOrThrow({
        where: { id: inv.orderIds[0] },
      });
      await h.prisma.consumableBom.updateMany({
        where: { bomRevisionId: order.bomRevisionId },
        data: { qtyPerUnit: need },
      });
    }

    async function preview(inv: World, materialId: bigint): Promise<number> {
      const orders = await h.prisma.productionOrder.findMany({
        where: { id: { in: inv.orderIds } },
        include: { productionInvoiceItem: { select: { warehouseCode: true } } },
      });
      const ctx = new PreviewContext(await loadPreviewExistingItems(h.prisma, inv.piId));
      const out = await purchase.previewDemand(inv.piId, orders.map(toDemandOrder), ctx);
      expect(out.errors).toEqual([]);
      return out.lines.find((l) => l.materialId === materialId)!.buyQty;
    }

    it('cần vẫn 100: không sinh dòng mua thêm, xem trước ra 0', async () => {
      const { mat, inv } = await nhanLe('D6A');
      const xemTruoc = await preview(inv, mat.id);
      await compute(inv);
      expect({ xemTruoc, ghi: await openLines(mat.id) }).toEqual({ xemTruoc: 0, ghi: [] });
      await compute(inv);
      expect(await openLines(mat.id)).toEqual([]);
    });

    it('cần tăng lên 120: thêm đúng 20, xem trước cùng số', async () => {
      const { mat, inv } = await nhanLe('D6B');
      await setNeed(inv, 120);
      const xemTruoc = await preview(inv, mat.id);
      await compute(inv);
      expect({ xemTruoc, ghi: await openLines(mat.id) }).toEqual({ xemTruoc: 20, ghi: [20] });
    });
  });

  // ----------------------------------------------------------------------------------------------
  // D10
  // ----------------------------------------------------------------------------------------------

  describe('D10: duyệt đơn có dòng số mua 0', () => {
    /** Đơn nháp 2 dòng; dòng đầu bị sửa thành số cần 0 (dữ liệu cũ). */
    async function donNhap(t: string, zeroOrderQty: number | null = null) {
      const a = await mkMat(`${t}A`);
      const b = await mkMat(`${t}B`);
      const ids = [await S.mkLine(a, 10), await S.mkLine(b, 20)];
      const orderId = await S.mkOrder((await S.mkSupplier()).id, ids);
      await h.prisma.purchaseProposalItem.update({
        where: { id: ids[0] },
        data: { buyQty: 0, orderQty: zeroOrderQty },
      });
      return { a, ids, orderId };
    }

    const statuses = async (ids: bigint[]) =>
      Promise.all(ids.map(async (id) => (await S.row(id)).status));

    it('400 nêu mã vật tư, không dòng nào bị ký; gỡ dòng 0 thì duyệt được', async () => {
      const { a, ids, orderId } = await donNhap('D10');

      const error = await S.approve(orderId).then(
        () => null,
        (e: unknown) => e,
      );

      expect(await statuses(ids)).toEqual(['NEW', 'NEW']);
      expect(httpStatus(error)).toBe(400);
      expect(msg(error)).toContain(a.code);
      expect(msg(error)).toContain('Gỡ khỏi đơn (dấu X)');
      await S.orders.removeItem(orderId, ids[0].toString(), w.admin, ADMIN_ROLES);
      await S.approve(orderId);
      expect(await statuses(ids)).toEqual(['PURCHASED', 'PURCHASING']);
    });

    it('[canh] cần 0 nhưng số mua 40: vẫn duyệt được', async () => {
      const { ids, orderId } = await donNhap('D10C', 40);
      await S.approve(orderId);
      expect(await statuses(ids)).toEqual(['PURCHASING', 'PURCHASING']);
    });

    it('lượt tính vừa hạ dòng về 0 trong lúc đang bấm duyệt: không ký', async () => {
      const a = await mkMat('D10R');
      const lineId = await S.mkLine(a, 10);
      const orderId = await S.mkOrder((await S.mkSupplier()).id, [lineId]);
      const { proposalId } = await h.prisma.purchaseProposalItem.findUniqueOrThrow({
        where: { id: lineId },
      });

      const [out] = await raceWith(
        h.prisma,
        [lockSql(`purchase-proposal-mutate:${proposalId}`)],
        [() => S.approve(orderId)],
        {
          beforeRelease: async (client) => {
            await client.query(
              `UPDATE "purchase_proposal_items" SET "buyQty" = 0 WHERE "id" = ${lineId}`,
            );
          },
        },
      );

      expect(out.waited).toBe(true);
      expect((await S.row(lineId)).status).toBe('NEW');
      expect(httpStatus(out.error)).toBe(400);
    });
  });

  // ----------------------------------------------------------------------------------------------
  // E10, E11, E17
  // ----------------------------------------------------------------------------------------------

  const recipientsOf = (type: string, userId: string) =>
    h.prisma.notificationRecipient.findMany({
      where: { userId, notification: { type } },
      include: { notification: { select: { title: true, entityId: true } } },
    });

  it('E10: người mua A duyệt phần mình -> tin còn "1 vật tư", đóng phần của A, không bật lại chưa đọc của B', async () => {
    const buyerA = await w.makeUser('muaA', { roles: [BUSINESS_ROLES.PURCHASER] });
    const buyerB = await w.makeUser('muaB', { roles: [BUSINESS_ROLES.PURCHASER] });
    const a = await mkMat('E10A', 'Kg', { buyerId: buyerA });
    const b = await mkMat('E10B', 'Kg', { buyerId: buyerB });
    const inv = await mkLenh([
      [
        { materialId: a.id, need: 10 },
        { materialId: b.id, need: 20 },
      ],
    ]);
    await compute(inv);
    const [lineA] = await linesOf(a.id);
    const [before] = await recipientsOf('PURCHASE_PROPOSAL_CREATED', buyerB);
    expect(before.notification.title).toContain('2 vật tư cần mua');
    const readAt = new Date();
    await h.prisma.notificationRecipient.updateMany({
      where: { userId: buyerB, notificationId: before.notificationId },
      data: { readAt },
    });

    await signed([lineA.id]);

    const [ofA] = await recipientsOf('PURCHASE_PROPOSAL_CREATED', buyerA);
    const [ofB] = await recipientsOf('PURCHASE_PROPOSAL_CREATED', buyerB);
    expect({
      title: ofB.notification.title.replace(/^.*: /, ''),
      aDaDong: ofA.resolvedAt !== null,
      bConMo: ofB.resolvedAt === null,
      bDaDoc: ofB.readAt?.getTime() === readAt.getTime(),
    }).toEqual({ title: '1 vật tư cần mua', aDaDong: true, bConMo: true, bDaDoc: true });
  });

  it('E11: dòng mua chung về 0 thì tin "nhập lại số mua" đóng', async () => {
    const buyer = await w.makeUser('muaE11', { roles: [BUSINESS_ROLES.PURCHASER] });
    const rc = await L.mkRecipe('E11', { ppb: 1 });
    await h.prisma.material.update({ where: { id: rc.inputId }, data: { buyerId: buyer } });
    const lenh = await L.mkLenh({ recipes: [{ outputId: rc.outputId, qtyPerPiece: 1 }], qty: 30 });
    const chung = () =>
      get(MaterialYieldRecipePurchaseService).computeAndUpsertProposals(lenh.piId.toString());
    const openReset = async () =>
      (await recipientsOf('PURCHASE_ORDER_QTY_RESET', buyer)).filter((r) => r.resolvedAt === null)
        .length;
    await chung();
    const [line] = await L.sharedLines(rc.inputId);
    await h.prisma.purchaseProposalItem.update({
      where: { id: line.id },
      data: { orderQty: 100 },
    });
    await L.stock(rc.outputId, L.wsX.phoiWhId, 10);
    await chung();
    expect(await openReset()).toBe(1);

    await L.stock(rc.outputId, L.wsX.phoiWhId, 20);
    await chung();

    expect(await L.openSharedTotal(rc.inputId)).toBe(0);
    expect(await openReset()).toBe(0);
  });

  it('E17: 1 phiếu nhận 2 dòng của cùng đề xuất chỉ gửi 1 tin "đã đủ hàng"', async () => {
    const mat = await mkMat('E17');
    const first = await S.mkLine(mat, 10);
    const { proposalId } = await h.prisma.purchaseProposalItem.findUniqueOrThrow({
      where: { id: first },
    });
    const second = (
      await h.prisma.purchaseProposalItem.create({
        data: { proposalId, materialId: mat.id, buyQty: 20 },
      })
    ).id;
    S.itemIds.push(second);
    await signed([first, second]);
    h.clearEmits();

    await S.receiveGroup([first, second], 30);

    expect((await S.row(first)).status).toBe('PURCHASED');
    expect((await S.row(second)).status).toBe('PURCHASED');
    const sent = h
      .emitCalls()
      .filter(
        (c) =>
          c.type === 'PURCHASE_PROPOSAL_PURCHASED' && c.options.entityId === proposalId.toString(),
      );
    expect(sent).toHaveLength(1);
  });

  describe('B1: người mua đã đóng phần tin mà có dòng mới', () => {
    async function setup(t: string) {
      const buyerA = await w.makeUser(`${t}a`, { roles: [BUSINESS_ROLES.PURCHASER] });
      const buyerB = await w.makeUser(`${t}b`, { roles: [BUSINESS_ROLES.PURCHASER] });
      const a = await mkMat(`${t}A`, 'Kg', { buyerId: buyerA });
      const b = await mkMat(`${t}B`, 'Kg', { buyerId: buyerB });
      const inv = await mkLenh([
        [
          { materialId: a.id, need: 10 },
          { materialId: b.id, need: 20 },
        ],
      ]);
      await compute(inv);
      /** Phần tin mới nhất của người này (cả nhóm đã đóng thì dòng mới sinh thông báo mới). */
      const tin = async (userId: string) => {
        const rows = await recipientsOf('PURCHASE_PROPOSAL_CREATED', userId);
        return rows.sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime())[0];
      };
      const soTin = async (userId: string) =>
        (await recipientsOf('PURCHASE_PROPOSAL_CREATED', userId)).length;
      const doc = async (userId: string) => {
        const readAt = new Date();
        await h.prisma.notificationRecipient.updateMany({
          where: { userId, notificationId: (await tin(userId)).notificationId },
          data: { readAt },
        });
        return readAt;
      };
      const needMoreA = async () => {
        const order = await h.prisma.productionOrder.findUniqueOrThrow({
          where: { id: inv.orderIds[0] },
        });
        await h.prisma.consumableBom.updateMany({
          where: { bomRevisionId: order.bomRevisionId, materialId: a.id },
          data: { qtyPerUnit: 30 },
        });
        await compute(inv);
      };
      return { a, b, buyerA, buyerB, tin, soTin, doc, needMoreA };
    }

    const viewOf = (r: { resolvedAt: Date | null; readAt: Date | null }) => ({
      dong: r.resolvedAt !== null,
      chuaDoc: r.readAt === null,
    });

    it('A xong phần mình rồi có dòng mới cho A -> A thấy lại tin; B đã xong thì không bị bật lại', async () => {
      const s = await setup('b1x');
      await s.doc(s.buyerA);
      const readB = await s.doc(s.buyerB);
      await signed([(await linesOf(s.a.id))[0].id]);
      await signed([(await linesOf(s.b.id))[0].id]);
      expect((await s.tin(s.buyerA)).resolvedAt).not.toBeNull();

      await s.needMoreA();

      expect(await openLines(s.a.id)).toEqual([20]);
      const ofA = await s.tin(s.buyerA);
      const ofB = await s.tin(s.buyerB);
      expect(viewOf(ofA)).toEqual({ dong: false, chuaDoc: true });
      expect(ofB.resolvedAt).not.toBeNull();
      expect(ofB.readAt?.getTime()).toBe(readB.getTime());
      expect(await s.soTin(s.buyerB)).toBe(1);
      expect(ofA.notification.title).toContain('1 vật tư cần mua');
    });

    it('A xong, B còn dòng -> có dòng mới cho A: A thấy lại tin, B vẫn mở, tin đếm 2 vật tư', async () => {
      const s = await setup('b1y');
      await s.doc(s.buyerA);
      await signed([(await linesOf(s.a.id))[0].id]);
      expect((await s.tin(s.buyerA)).resolvedAt).not.toBeNull();

      await s.needMoreA();

      const ofA = await s.tin(s.buyerA);
      expect(viewOf(ofA)).toEqual({ dong: false, chuaDoc: true });
      expect((await s.tin(s.buyerB)).resolvedAt).toBeNull();
      expect(ofA.notification.title).toContain('2 vật tư cần mua');
    });
  });

  it('B5: cần 99,5, ký 100, nhận quy đổi 99,6 (vật tư mua nguyên) -> đã đủ nhu cầu, không báo "nhu cầu giảm"', async () => {
    const buyer = await w.makeUser('muaB5', { roles: [BUSINESS_ROLES.PURCHASER] });
    const mat = await mkMat('B5', 'Kg', { roundUp: true, buyerId: buyer });
    const inv = await mkLenh([[{ materialId: mat.id, need: 100 }]]);
    await compute(inv);
    const [line] = await linesOf(mat.id);
    await signed([line.id]);
    const order = await h.prisma.productionOrder.findUniqueOrThrow({
      where: { id: inv.orderIds[0] },
    });
    await h.prisma.consumableBom.updateMany({
      where: { bomRevisionId: order.bomRevisionId },
      data: { qtyPerUnit: 99.5 },
    });
    // Quy đổi 10 đơn vị NCC x 9,96 = 99,6 kg.
    const slip = await L.receipts.reserveSlipCode(w.admin);
    await L.receipts.receive(
      {
        slipCode: slip.code,
        itemIds: [line.id.toString()],
        unitRateQty: 9.96,
        supplierUnitQty: 10,
        deliveredQty: 10,
        supplierSlipUrls: [URL_IMG],
        receiptSlipUrls: [URL_IMG],
      },
      w.admin,
      S.key('rcv-b5'),
      null,
    );
    expect((await S.row(line.id)).receivedQty).toBe(99.6);

    await compute(inv);
    await compute(inv);
    const orders = await h.prisma.productionOrder.findMany({
      where: { id: { in: inv.orderIds } },
      include: { productionInvoiceItem: { select: { warehouseCode: true } } },
    });
    const ctx = new PreviewContext(await loadPreviewExistingItems(h.prisma, inv.piId));
    const preview = await purchase.previewDemand(inv.piId, orders.map(toDemandOrder), ctx);

    expect((await linesOf(mat.id)).map((l) => [l.status, l.buyQty])).toEqual([['PURCHASING', 100]]);
    expect(preview.lines.find((l) => l.materialId === mat.id)!.buyQty).toBe(0);
    expect(await recipientsOf('PURCHASE_DEMAND_DROPPED', buyer)).toEqual([]);
  });

  // ----------------------------------------------------------------------------------------------
  // D11
  // ----------------------------------------------------------------------------------------------

  describe('D11: chân nhôm - số còn xuất / còn làm (cần 120 chân, 12 chân / thanh)', () => {
    async function setup(t: string, o: { workshopId?: bigint; inStock?: number } = {}) {
      const rc = await L.mkRecipe(t, { ppb: 12, inUnit: 'Cây', outUnit: 'Cái', since: null });
      await h.prisma.material.update({
        where: { id: rc.outputId },
        data: { steelSubGroup: 'FINISHED_COMPONENT' },
      });
      const mk = (qty: number) =>
        L.mkLenh({
          recipes: [{ outputId: rc.outputId, qtyPerPiece: 1, includeInWeaving: true }],
          qty,
          workshopId: o.workshopId,
        });
      const lenh = await mk(120);
      const ws = o.workshopId === L.wsY.id ? L.wsY : L.wsX;
      await L.stock(rc.inputId, ws.phoiWhId, o.inStock ?? 30);
      return { rc, lenh, mk, ws };
    }

    const xuat = (rc: RecipeRef, lenh: LenhRef, qty: number) =>
      get(MaterialYieldRecipeIssuesService).create(
        lenh.piId.toString(),
        { recipeId: rc.recipeId.toString(), issuedQty: qty },
        w.admin,
        null,
        S.key('xuat'),
      );

    /** Phôi làm xong `qty` chân, KCS đạt, nhập kho. */
    async function lamXong(rc: RecipeRef, lenh: LenhRef, qty: number): Promise<void> {
      const production = get(MaterialYieldRecipeProductionService);
      const { id } = await h.prisma.materialYieldStepBundle.create({
        data: {
          productionInvoiceId: lenh.piId,
          recipeId: rc.recipeId,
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
    }

    async function xuatDan(
      rc: RecipeRef,
      lenh: LenhRef,
      qty: number,
      warehouseId: bigint,
    ): Promise<void> {
      await h.prisma.weavingIssueMaterial.create({
        data: {
          productionOrderId: lenh.orderIds[0],
          pieceId: lenh.pieceId,
          weavingPointId,
          materialId: rc.outputId,
          qty,
        },
      });
      await L.stock(rc.outputId, warehouseId, -qty);
    }

    /** Khai riêng kiểu trả về để file này chạy được cả trên code cũ (chưa có 2 trường mới). */
    async function demandOf(rc: RecipeRef, lenh: LenhRef): Promise<DemandView> {
      const rows = await get(MaterialYieldRecipesService).getProductionDemand(lenh.piId.toString());
      const found: object = rows.find((r) => r.recipeId === rc.recipeId.toString())!;
      return found as DemandView;
    }

    /** Số "còn xuất" trên màn đúng bằng số thực xuất được: xuất hơn 1 bị chặn, xuất đúng số đó thì qua. */
    async function kiemTranXuat(rc: RecipeRef, lenh: LenhRef, conXuat: number): Promise<void> {
      await expect(xuat(rc, lenh, conXuat + 1)).rejects.toThrow('vượt quá số lượng');
      if (conXuat > 0) await xuat(rc, lenh, conXuat);
    }

    it.each([
      { t: 'C1', issued: 6, made: 72, woven: 0, con: 4, thieu: 48, can: 120, phoi: 48 },
      { t: 'C2', issued: 6, made: 0, woven: 0, con: 4, thieu: 120, can: 120, phoi: 120 },
      { t: 'C3', issued: 10, made: 72, woven: 0, con: 0, thieu: 48, can: 120, phoi: 48 },
      { t: 'C4', issued: 6, made: 72, woven: 72, con: 4, thieu: 48, can: 120, phoi: 48 },
      { t: 'C5', issued: 10, made: 120, woven: 120, con: 0, thieu: 0, can: 120, phoi: 0 },
    ])('ca $t: xuất $issued, làm $made, đan $woven -> còn xuất $con, Phôi còn $phoi', async (c) => {
      const { rc, lenh, ws } = await setup(c.t);
      await xuat(rc, lenh, c.issued);
      if (c.made > 0) await lamXong(rc, lenh, c.made);
      if (c.woven > 0) await xuatDan(rc, lenh, c.woven, ws.phoiWhId);

      const d = await demandOf(rc, lenh);

      expect({
        requiredOutputQty: d.requiredOutputQty,
        shortfallOutputQty: d.shortfallOutputQty,
        outputToMakeQty: d.outputToMakeQty,
        inputToIssueQty: d.inputToIssueQty,
      }).toEqual({
        requiredOutputQty: 120,
        shortfallOutputQty: c.thieu,
        outputToMakeQty: c.can,
        inputToIssueQty: c.con,
      });
      expect(d.outputToMakeQty - c.made).toBe(c.phoi);
      await kiemTranXuat(rc, lenh, d.inputToIssueQty);
    });

    async function chamHong(rc: RecipeRef, lenh: LenhRef, qty: number): Promise<void> {
      const data = {
        productionInvoiceId: lenh.piId,
        recipeId: rc.recipeId,
        step: ProcessStep.CAT,
        qty,
      };
      const bundle = await h.prisma.materialYieldStepBundle.create({
        data: { ...data, status: PieceStepBundleStatus.AWAITING_QC, submittedById: w.workerA },
      });
      await h.prisma.materialYieldStepBatch.create({
        data: { ...data, materialYieldStepBundleId: bundle.id, reportedById: w.workerA },
      });
      await h.api.reviewMaterialYieldStep(
        bundle.id.toString(),
        { failedQty: qty, defectReasonId: w.defectReasonId.toString() },
        w.kcsA,
      );
    }

    it.each([
      { t: 'B3a', issued: 5, con: 0 },
      { t: 'B3b', issued: 2, con: 3 },
    ])('kho sẵn 60 chân, xuất $issued thanh chưa làm -> còn xuất $con', async (c) => {
      const { rc, lenh, ws } = await setup(c.t);
      await L.stock(rc.outputId, ws.phoiWhId, 60);
      await xuat(rc, lenh, c.issued);

      const d = await demandOf(rc, lenh);

      expect([d.onHandOutputQty, d.shortfallOutputQty, d.inputToIssueQty]).toEqual([60, 60, c.con]);
    });

    it('B3: KCS loại 12 chân sau khi đã xuất đủ phần thiếu -> còn xuất bù 1 thanh', async () => {
      const { rc, lenh, ws } = await setup('B3k');
      await L.stock(rc.outputId, ws.phoiWhId, 60);
      await xuat(rc, lenh, 5);
      await lamXong(rc, lenh, 48);
      await chamHong(rc, lenh, 12);

      const d = await demandOf(rc, lenh);

      expect([d.shortfallOutputQty, d.inputToIssueQty]).toEqual([12, 1]);
      await xuat(rc, lenh, 1);
      expect((await demandOf(rc, lenh)).inputToIssueQty).toBe(0);
    });

    it('lệnh ở xưởng thứ hai: đọc tồn kho của xưởng đó, không đọc kho gốc của vật tư', async () => {
      const { rc, lenh, ws } = await setup('CY', { workshopId: L.wsY.id });
      await L.stock(rc.outputId, ws.phoiWhId, 72);
      await L.stock(rc.outputId, L.wsX.phoiWhId, 500);

      const d = await demandOf(rc, lenh);

      expect([d.onHandOutputQty, d.shortfallOutputQty, d.inputToIssueQty]).toEqual([72, 48, 4]);
    });

    it('tồn do lệnh khác làm ra và còn cần: không tính cho lệnh này', async () => {
      const { rc, lenh, mk } = await setup('CK');
      const khac = await mk(120);
      await lamXong(rc, khac, 50);

      const d = await demandOf(rc, lenh);

      expect([d.onHandOutputQty, d.shortfallOutputQty, d.inputToIssueQty]).toEqual([0, 120, 10]);
    });

    it('[canh] số mua của lệnh: cần 10 thanh, đã xuất 6 và làm 72 thì mua đúng 4, tính lại không đổi', async () => {
      const { rc, lenh } = await setup('CM', { inStock: 6 });
      const mua = () =>
        get(MaterialYieldRecipePurchaseService).computeAndUpsertProposals(lenh.piId.toString());
      await xuat(rc, lenh, 6);
      await lamXong(rc, lenh, 72);
      await mua();
      expect(await openLines(rc.inputId)).toEqual([4]);
      await demandOf(rc, lenh);
      await mua();
      expect(await openLines(rc.inputId)).toEqual([4]);
    });
  });

  // ----------------------------------------------------------------------------------------------
  // T3-08, T3-05
  // ----------------------------------------------------------------------------------------------

  describe('T3-08: nộp lại định mức khi phiếu đang chờ Giám đốc duyệt', () => {
    async function mkPlanForm(status: PlanFormStatus) {
      const product = await h.prisma.mfgProduct.create({
        data: { factoryCode: w.code('PF'), name: 'SKU cho duyet', loadContManual: 100 },
      });
      productIds.push(product.id);
      const now = new Date();
      const pf = await h.prisma.planForm.create({
        data: {
          mfgProductId: product.id,
          createdById: w.admin,
          status,
          customerName: 'Khach thu',
          manhForwardedAt: now,
          ...(status === PlanFormStatus.WAITING_BOSS_APPROVAL ? { detailForwardedAt: now } : {}),
        },
      });
      planFormIds.push(pf.id);
      await h.prisma.planFormManhReview.create({
        data: { planFormId: pf.id, group: ManhGroup.SAT, status: 'APPROVED', reviewedAt: now },
      });
      await h.prisma.planFormDetailReview.create({
        data: {
          planFormId: pf.id,
          group: DetailGroup.DAY_SON,
          status: 'APPROVED',
          reviewedAt: now,
        },
      });
      return pf.id;
    }

    const nopLai = (id: bigint, roles: string[]) =>
      get(SkusService).updateDetailQuota(
        id.toString(),
        { detailLines: [], enteredBy: 'thu' },
        w.admin,
        roles,
      );

    const stateOf = async (id: bigint) =>
      (await h.prisma.planForm.findUniqueOrThrow({ where: { id } })).status;

    const statusOf = (p: Promise<unknown>) =>
      p.then(
        () => 200,
        (e: unknown) => (e instanceof HttpException ? e.getStatus() : msg(e)),
      );

    it('định mức chi tiết: người không phải Admin -> 409, phiếu vẫn chờ duyệt', async () => {
      const id = await mkPlanForm(PlanFormStatus.WAITING_BOSS_APPROVAL);
      const got = await statusOf(nopLai(id, [BUSINESS_ROLES.PRODUCTION_PLANNER]));
      expect([got, await stateOf(id)]).toEqual([409, PlanFormStatus.WAITING_BOSS_APPROVAL]);
    });

    it('định mức mảnh: người không phải Admin -> 409, phiếu vẫn chờ duyệt', async () => {
      const id = await mkPlanForm(PlanFormStatus.WAITING_BOSS_APPROVAL);
      const got = await statusOf(
        get(SkusService).updateManhQuota(
          id.toString(),
          {
            pieces: [{ name: 'Manh go', qtyPerUnit: 1, needsGo: true, segments: [] }],
            enteredBy: 'thu',
          },
          w.admin,
          [BUSINESS_ROLES.PRODUCTION_PLANNER],
        ),
      );
      expect([got, await stateOf(id)]).toEqual([409, PlanFormStatus.WAITING_BOSS_APPROVAL]);
    });

    it('[canh] Admin vẫn nộp lại được', async () => {
      const id = await mkPlanForm(PlanFormStatus.WAITING_BOSS_APPROVAL);
      expect(await statusOf(nopLai(id, ['ADMIN']))).toBe(200);
    });

    it.each(['gui-truoc', 'nop-truoc'] as const)(
      'đồng thời gửi Giám đốc và nộp lại (%s): không treo, không 500; gửi trước thì nộp lại bị 409',
      async (thuTu) => {
        const id = await mkPlanForm(PlanFormStatus.IN_PROGRESS);
        const gui = () => get(SkusService).approveDetail(id.toString(), w.admin);
        const nop = () => nopLai(id, [BUSINESS_ROLES.PRODUCTION_PLANNER]);

        const out: Outcome[] = await raceWith(
          h.prisma,
          [rowLockSql('plan_forms', id)],
          thuTu === 'gui-truoc' ? [gui, nop] : [nop, gui],
          { ordered: true, minWaiting: 2 },
        );

        expectNoServerFault(out);
        if (thuTu === 'gui-truoc') {
          expect([out[0].ok, httpStatus(out[1].error), await stateOf(id)]).toEqual([
            true,
            409,
            PlanFormStatus.WAITING_BOSS_APPROVAL,
          ]);
        }
      },
    );
  });

  it('T3-05: thủ kho gắn 1 kho chỉ thấy vật tư kho đó trong kế hoạch xuất; không gắn kho thấy hết', async () => {
    const phoi = await mkMat('T305P');
    const han = await mkMat('T305H');
    await h.prisma.material.update({ where: { id: han.id }, data: { warehouseId: w.ws.hanWhId } });
    const inv = await mkLenh([
      [
        { materialId: phoi.id, need: 1 },
        { materialId: han.id, need: 2 },
      ],
    ]);
    // Ép kiểu để file này chạy được cả trên code cũ (getIssuePlan chưa nhận phạm vi kho).
    const service = get(MaterialIssuesService) as unknown as {
      getIssuePlan(id: string, scope: string | null): Promise<{ materialId: string }[]>;
    };
    const plan = async (scope: string | null) =>
      (await service.getIssuePlan(inv.orderIds[0].toString(), scope))
        .map((r) => r.materialId)
        .sort();
    const both = [phoi.id.toString(), han.id.toString()].sort();

    expect(await plan(null)).toEqual(both);
    expect(await plan(w.ws.phoiWhCode)).toEqual([phoi.id.toString()]);
    expect(await plan(w.ws.hanWhCode)).toEqual([han.id.toString()]);
  });
});
