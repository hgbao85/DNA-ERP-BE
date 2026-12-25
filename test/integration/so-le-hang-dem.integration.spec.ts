import {
  IssueSlipLineKind,
  MfgStage,
  PurchaseProposalStatus,
  ReservationStatus,
  StockLedgerRefType,
  StockReservationRefType,
  SupplierOrderStatus,
} from '../../src/generated/prisma/client';
import { IssueSlipsService } from '../../src/modules/issue-slips/issue-slips.service';
import { LoiC } from './loi-c.fixture';
import { P1Harness, P1World, createHarness, httpStatus, msg } from './p1-kcs.fixture';
import { DEFAULT_COUNTABLE_19, SoLe, URL_IMG } from './so-le-hang-dem.fixture';

/**
 * Số lẻ hàng đếm (quyết định 22/12/2026) - test tích hợp trên Postgres TEST thật, gọi service thật qua Nest.
 *   P0-AC6  cấu hình countableUnits có 19 đơn vị mặc định
 *   P1-AC5  duyệt đơn: phần chênh ghi vào 1 dòng (id lớn nhất chưa ký), tổng nguyên, có nhật ký
 *   P1-AC6  giữ lẻ cho kg / sắt / ô "làm tròn" = false / đơn vị lạ; ô true ghi đè; riêng từng đơn NCC; riêng từng quy cách
 *   P1-AC7  đơn đã ký trước đó giữ nguyên (không hiện, không ghi chênh)
 *   P1-AC8  Thay phiếu rồi duyệt lại không nhân đôi; gỡ dòng thì chỉ bù phần thiếu; dòng đã nhận chỉ cộng vào tổng
 *   P1-AC9  nhận đúng số đã tròn: không đòi lý do nhận vượt, phần chênh vào tồn chưa giữ
 *   P3-AC4  nhận chia theo lệnh vẫn lẻ (10,4 + 10,6) vẫn qua
 *   P3-AC11 chỉnh tồn hàng đếm về số lẻ bị 400, về số nguyên qua
 *   P3-AC13 xuất 1 khi khả dụng 0,84 do giữ chỗ lệnh khác: CHO QUA (thiết kế mục 1)
 * Ca đồng thời: 2 lần "Sếp đã duyệt" cùng một đơn chạy song song -> đúng 1 lần ghi chênh.
 * Dữ liệu tự dựng (hậu tố riêng), tự dọn ở afterAll. Thông báo / realtime là bản giả.
 */
jest.setTimeout(240_000);

const tag = `sle-${Date.now()}`;

const err = <T>(p: Promise<T>): Promise<unknown> =>
  p.then(
    () => null,
    (e: unknown) => e,
  );

describe('Số lẻ hàng đếm 22/12 (service + Postgres thật)', () => {
  let h: P1Harness;
  let w: P1World;
  let L: LoiC;
  let S: SoLe;
  let slips: IssueSlipsService;
  const extraRevIds: bigint[] = [];

  beforeAll(async () => {
    h = await createHarness();
    w = new P1World(h, tag);
    await w.init();
    L = new LoiC(h, w, tag);
    await L.init();
    S = new SoLe(h, w, L, tag);
    await S.ensureConfigRow();
    slips = h.moduleRef.get(IssueSlipsService, { strict: false });
  }, 120_000);

  afterAll(async () => {
    if (h && w) {
      const p = h.prisma;
      await p.issueSlipLine.deleteMany({ where: { slip: { createdById: { in: w.ids.users } } } });
      await p.issueSlip.deleteMany({ where: { createdById: { in: w.ids.users } } });
      await p.materialIssue.deleteMany({ where: { productionOrderId: { in: w.ids.orders } } });
      if (extraRevIds.length > 0) {
        await p.consumableBom.deleteMany({ where: { bomRevisionId: { in: extraRevIds } } });
      }
      if (S) await S.cleanup();
    }
    if (h) await h.close();
  }, 120_000);

  // ---------------------------------------------------------------------------------------------
  // P0-AC6
  // ---------------------------------------------------------------------------------------------
  describe('P0-AC6: cấu hình đơn vị đếm', () => {
    it('system_config id 1 có đúng 19 đơn vị đếm mặc định, không có Kg / Mm / Lít / Mét', async () => {
      const rows = await h.prisma.$queryRaw<{ countableUnits: string[] }[]>`
        SELECT "countableUnits" FROM "system_config" WHERE "id" = 1
      `;
      expect(rows).toHaveLength(1);
      const units = rows[0].countableUnits;
      expect(units).toHaveLength(19);
      expect([...units].sort()).toEqual([...DEFAULT_COUNTABLE_19].sort());
      for (const u of ['Kg', 'Mm', 'Lít', 'Mét']) expect(units).not.toContain(u);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // P1: duyệt đơn đặt hàng NCC ghi phần chênh
  // ---------------------------------------------------------------------------------------------
  describe('P1: duyệt đơn ghi phần chênh làm tròn', () => {
    it('P1-AC5: 3 dòng Cái tổng 1.053,57 -> hiện 1.054 khi nháp (chưa ghi), duyệt ghi +0,43 vào dòng id lớn nhất, có nhật ký', async () => {
      const mat = await L.mkMaterial('AC5', 'Cái');
      const supplier = await S.mkSupplier();
      const [a, b, c] = await S.mkLines(mat, [400.12, 400.3, 253.15]);
      const orderId = await S.mkOrder(supplier.id, [a, b, c]);

      // Đơn nháp chỉ HIỆN: dòng mang chênh (id lớn nhất) có số mua đã cộng chênh, DB chưa ghi gì.
      const draft = await S.viewItems(orderId);
      const carrierView = draft.find((i) => i.id === c.toString())!;
      expect(carrierView.purchaseQty).toBeCloseTo(253.58, 4);
      expect(carrierView.roundUpQty).toBeCloseTo(0.43, 4);
      expect(carrierView.groupPurchaseQty).toBeCloseTo(1054, 4);
      expect(draft.find((i) => i.id === a.toString())!.purchaseQty).toBeCloseTo(400.12, 4);
      expect(draft.find((i) => i.id === b.toString())!.purchaseQty).toBeCloseTo(400.3, 4);
      for (const r of await S.rows(orderId)) expect(r.orderQty).toBeNull();

      await S.approve(orderId);

      const rows = await S.rows(orderId);
      expect(rows.map((r) => r.id)).toEqual([a, b, c]);
      expect(rows.map((r) => r.status)).toEqual([
        PurchaseProposalStatus.PURCHASING,
        PurchaseProposalStatus.PURCHASING,
        PurchaseProposalStatus.PURCHASING,
      ]);
      expect(rows[0].orderQty).toBeNull();
      expect(rows[1].orderQty).toBeNull();
      expect(rows[2].orderQty).toBeCloseTo(253.58, 4);
      const total = rows.reduce((s, r) => s + r.effective, 0);
      expect(total).toBeCloseTo(1054, 4);
      expect(Number.isInteger(Math.round(total * 10_000) / 10_000)).toBe(true);

      const order = await h.prisma.supplierOrder.findUniqueOrThrow({
        where: { id: BigInt(orderId) },
      });
      expect(order.status).toBe(SupplierOrderStatus.APPROVED);

      // Đơn đã ký: số mua của dòng mang chênh là số đã lưu (không cộng thêm lần nữa); từ 22/12 tối (QA T2) dòng đó vẫn báo
      // roundUpQty = phần chênh (lấy từ nhật ký làm tròn) để màn hiện "làm tròn lên" thay cho "mua dư".
      const after = await S.viewItems(orderId);
      expect(after.reduce((s, i) => s + i.purchaseQty, 0)).toBeCloseTo(1054, 4);
      const carriers = after.filter((i) => (i.roundUpQty ?? 0) > 0);
      expect(carriers).toHaveLength(1);
      expect(carriers[0].roundUpQty).toBeCloseTo(0.43, 4);

      const audits = await S.auditMentioning('supplier-order-rounded', c);
      expect(audits.length).toBeGreaterThanOrEqual(1);
    });

    it('P1-AC5 (gọi lại): duyệt lần 2 cùng đơn bị 409, orderQty không đổi', async () => {
      const mat = await L.mkMaterial('AC5B', 'Cái');
      const supplier = await S.mkSupplier();
      const ids = await S.mkLines(mat, [0.4, 0.4, 0.4]);
      const orderId = await S.mkOrder(supplier.id, ids);
      await S.approve(orderId);
      const before = await S.rows(orderId);
      expect(before[2].orderQty).toBeCloseTo(1.2, 4); // 0,4 + chênh 0,8
      expect(before[0].orderQty).toBeNull();
      expect(before[1].orderQty).toBeNull();

      const second = await err(S.approve(orderId));
      expect(httpStatus(second)).toBe(409);
      const after = await S.rows(orderId);
      expect(after.map((r) => r.orderQty)).toEqual(before.map((r) => r.orderQty));
    });

    it('P1-AC5 (ĐỒNG THỜI): 2 lần "Sếp đã duyệt" cùng đơn chạy song song -> đúng 1 lần ghi chênh, lần kia 409', async () => {
      for (let round = 0; round < 3; round += 1) {
        const mat = await L.mkMaterial(`AC5R${round}`, 'Cái');
        const supplier = await S.mkSupplier();
        const ids = await S.mkLines(mat, [0.4, 0.4, 0.4]);
        const orderId = await S.mkOrder(supplier.id, ids);
        const out = await Promise.allSettled([S.approve(orderId), S.approve(orderId)]);
        const detail = `vòng ${round}: ${out.map((o) => (o.status === 'rejected' ? msg(o.reason) : 'ok')).join(' | ')}`;
        const ok = out.filter((o) => o.status === 'fulfilled');
        const bad = out.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
        expect({ detail, ok: ok.length }).toEqual({ detail, ok: 1 });
        for (const b of bad) {
          expect(msg(b.reason)).not.toMatch(/40P01|P2034|deadlock|Internal server error/i);
          expect(httpStatus(b.reason)).toBeLessThan(500);
        }
        const rows = await S.rows(orderId);
        expect({ detail, total: rows.reduce((s, r) => s + r.effective, 0) }).toEqual({
          detail,
          total: 2,
        });
      }
    });

    it('P1-AC6: kg, sắt cây, ô "làm tròn" = false và đơn vị lạ (Mét) giữ lẻ: duyệt không ghi orderQty nào', async () => {
      const steelGroup = await L.steelGroupId();
      const kg = await L.mkMaterial('AC6KG', 'Kg');
      const steel = await L.mkMaterial('AC6SAT', 'cây', { steelGroupId: steelGroup });
      const noRound = await L.mkMaterial('AC6OFF', 'Cái', { roundUp: false });
      const odd = await L.mkMaterial('AC6MET', 'Mét');
      const supplier = await S.mkSupplier();
      const ids = [
        ...(await S.mkLines(kg, [1.2, 1.3])),
        ...(await S.mkLines(steel, [2.4], { stockLengthMm: 6000 })),
        ...(await S.mkLines(noRound, [0.4, 0.4])),
        ...(await S.mkLines(odd, [5.5])),
      ];
      const orderId = await S.mkOrder(supplier.id, ids);

      // Nháp cũng không hiện chênh cho các dòng này.
      for (const i of await S.viewItems(orderId)) expect(i.roundUpQty ?? 0).toBe(0);

      await S.approve(orderId);
      const rows = await S.rows(orderId);
      expect(rows).toHaveLength(ids.length);
      for (const r of rows) {
        expect(r.status).toBe(PurchaseProposalStatus.PURCHASING);
        expect({ id: r.id, orderQty: r.orderQty }).toEqual({ id: r.id, orderQty: null });
      }
    });

    it('P1-AC6 (ghi đè + nhóm đã nguyên): ô true với Kg vẫn làm tròn; nhóm Cái tổng đã nguyên không ghi gì', async () => {
      const kgOn = await L.mkMaterial('AC6KGON', 'Kg', { roundUp: true });
      const whole = await L.mkMaterial('AC6NGUYEN', 'Cái');
      const supplier = await S.mkSupplier();
      const [k1, k2] = await S.mkLines(kgOn, [1.2, 1.3]);
      const [w1, w2] = await S.mkLines(whole, [2, 4]);
      const orderId = await S.mkOrder(supplier.id, [k1, k2, w1, w2]);
      await S.approve(orderId);
      const byId = new Map((await S.rows(orderId)).map((r) => [r.id, r]));
      expect(byId.get(k1)!.orderQty).toBeNull();
      expect(byId.get(k2)!.orderQty).toBeCloseTo(1.8, 4); // 1,3 + 0,5 -> tổng 3
      expect(byId.get(w1)!.orderQty).toBeNull();
      expect(byId.get(w2)!.orderQty).toBeNull();
    });

    it('P1-AC6 (riêng từng đơn NCC, riêng từng quy cách): 2 đơn cùng vật tư tròn riêng; 2 quy cách cùng mã tròn riêng', async () => {
      const mat = await L.mkMaterial('AC6RIENG', 'Cái');
      const s1 = await S.mkSupplier();
      const s2 = await S.mkSupplier();
      const [i1] = await S.mkLines(mat, [0.3]);
      const [i2] = await S.mkLines(mat, [0.3]);
      const o1 = await S.mkOrder(s1.id, [i1]);
      const o2 = await S.mkOrder(s2.id, [i2]);
      await S.approve(o1);
      await S.approve(o2);
      expect((await S.row(i1)).effective).toBeCloseTo(1, 4);
      expect((await S.row(i2)).effective).toBeCloseTo(1, 4);

      const nem = await L.mkMaterial('AC6QCACH', 'Cái');
      const s3 = await S.mkSupplier();
      const [q1] = await S.mkLines(nem, [0.5], { spec: '1m6' });
      const [q2] = await S.mkLines(nem, [0.5], { spec: '1m8' });
      const o3 = await S.mkOrder(s3.id, [q1, q2]);
      await S.approve(o3);
      expect((await S.row(q1)).effective).toBeCloseTo(1, 4);
      expect((await S.row(q2)).effective).toBeCloseTo(1, 4);
    });

    it('P1-AC7: đơn đã ký trước khi áp quy định (tổng lẻ, dòng PURCHASING, orderQty trống) giữ nguyên: không hiện, không ghi', async () => {
      // Dựng đơn "đã ký kiểu cũ": vật tư ô false lúc duyệt (không làm tròn), sau đó trả ô về theo danh sách.
      const mat = await L.mkMaterial('AC7', 'Cái', { roundUp: false });
      const supplier = await S.mkSupplier();
      const ids = await S.mkLines(mat, [0.4, 0.4, 0.4]);
      const orderId = await S.mkOrder(supplier.id, ids);
      await S.approve(orderId);
      await h.prisma.material.update({ where: { id: mat.id }, data: { purchaseRoundUp: null } });

      const view = await S.viewItems(orderId);
      expect(view.map((i) => i.purchaseQty)).toEqual([0.4, 0.4, 0.4]);
      for (const i of view) expect(i.roundUpQty ?? 0).toBe(0);
      const printed = await S.orders.print(orderId, w.admin, ['ADMIN']);
      expect(printed.base64.length).toBeGreaterThan(0);
      for (const r of await S.rows(orderId)) {
        expect(r.status).toBe(PurchaseProposalStatus.PURCHASING);
        expect(r.orderQty).toBeNull();
      }
      const stillOne = await S.orders.findOne(orderId);
      expect(stillOne.status).toBe(SupplierOrderStatus.APPROVED);
    });

    it('P1-AC8: Thay phiếu rồi duyệt lại không nhân đôi; gỡ 1 dòng rồi duyệt thì chỉ bù phần lẻ còn thiếu', async () => {
      const mat = await L.mkMaterial('AC8', 'Cái');
      const supplier = await S.mkSupplier();
      const [a, b, c] = await S.mkLines(mat, [10.4, 10.4, 10.4], { needed: true });
      const orderId = await S.mkOrder(supplier.id, [a, b, c]);
      await S.approve(orderId);
      expect((await S.row(c)).orderQty).toBeCloseTo(11.2, 4); // 10,4 + 0,8 -> tổng 32

      // Thay phiếu (22/12 sau QA): trả phần chênh cũ về, orderQty của c về trống; duyệt lại ghi chênh đúng 1 lần.
      await S.revise(orderId);
      expect((await S.row(c)).status).toBe(PurchaseProposalStatus.NEW);
      expect((await S.row(c)).orderQty).toBeNull();
      await S.approve(orderId);
      expect((await S.row(a)).orderQty).toBeNull();
      expect((await S.row(b)).orderQty).toBeNull();
      expect((await S.row(c)).orderQty).toBeCloseTo(11.2, 4);
      expect((await S.rows(orderId)).reduce((s, r) => s + r.effective, 0)).toBeCloseTo(32, 4);

      // Thay phiếu lần 2, gỡ dòng a, duyệt: tổng = 10,4 + 10,4 = 20,8 -> 21, chênh 0,2 vào dòng c (không chồng lên 0,8 cũ).
      await S.revise(orderId);
      await S.orders.removeItem(orderId, a.toString(), w.admin, ['ADMIN']);
      await S.approve(orderId);
      expect((await S.row(b)).orderQty).toBeNull();
      expect((await S.row(c)).orderQty).toBeCloseTo(10.6, 4);
      expect((await S.rows(orderId)).reduce((s, r) => s + r.effective, 0)).toBeCloseTo(21, 4);
    });

    it('P1-AC8 (Thay phiếu chồng): A 0,95 + B 0,1 duyệt -> B 1,05; Thay phiếu gỡ A, duyệt lại -> B tổng hiệu lực 1, không phải 2; audit ghi trong transaction duyệt', async () => {
      const mat = await L.mkMaterial('AC8CHONG', 'Cái');
      const supplier = await S.mkSupplier();
      const [a, b] = await S.mkLines(mat, [0.95, 0.1], { needed: true });
      const orderId = await S.mkOrder(supplier.id, [a, b]);
      await S.approve(orderId);
      expect((await S.row(a)).orderQty).toBeNull();
      expect((await S.row(b)).orderQty).toBeCloseTo(1.05, 4);
      expect((await S.rows(orderId)).reduce((s, r) => s + r.effective, 0)).toBeCloseTo(2, 4);
      expect((await S.auditMentioning('supplier-order-rounded', b)).length).toBeGreaterThanOrEqual(
        1,
      );

      await S.revise(orderId);
      // Thay phiếu trả phần chênh cũ về: B về số mua gốc (orderQty trống).
      expect((await S.row(b)).orderQty).toBeNull();
      await S.orders.removeItem(orderId, a.toString(), w.admin, ['ADMIN']);
      await S.approve(orderId);

      const rows = await S.rows(orderId);
      expect(rows.map((r) => r.id)).toEqual([b]);
      expect(rows[0].effective).toBeCloseTo(1, 4);
      expect(rows[0].orderQty).toBeCloseTo(1, 4);
    });

    it('P1-AC8 (Thay phiếu chồng, số tay): người mua sửa tay số mua của B sau Thay phiếu thì duyệt lại giữ số tay', async () => {
      const mat = await L.mkMaterial('AC8TAY', 'Cái');
      const supplier = await S.mkSupplier();
      const [a, b] = await S.mkLines(mat, [0.95, 0.1], { needed: true });
      const orderId = await S.mkOrder(supplier.id, [a, b]);
      await S.approve(orderId);
      expect((await S.row(b)).orderQty).toBeCloseTo(1.05, 4);

      await S.revise(orderId);
      // Người mua sửa tay số mua của B (3, khác số do làm tròn ghi 1,05) rồi gỡ A.
      await h.prisma.purchaseProposalItem.update({ where: { id: b }, data: { orderQty: 3 } });
      await S.orders.removeItem(orderId, a.toString(), w.admin, ['ADMIN']);
      await S.approve(orderId);

      const rows = await S.rows(orderId);
      expect(rows).toHaveLength(1);
      expect(rows[0].orderQty).toBeCloseTo(3, 4);
      expect(rows[0].effective).toBeCloseTo(3, 4);
    });

    it('P1-AC8 (dòng đã nhận một phần): dòng PURCHASING sau Thay phiếu chỉ cộng vào tổng, không bị sửa', async () => {
      const mat = await L.mkMaterial('AC8P', 'Cái');
      const supplier = await S.mkSupplier();
      const [a, b, c] = await S.mkLines(mat, [10.4, 10.4, 10.4]);
      const orderId = await S.mkOrder(supplier.id, [a, b, c]);
      await S.approve(orderId);
      await L.receive(a, 5); // dòng a nhận một phần (5 / 10,4)

      await S.revise(orderId);
      expect((await S.row(a)).status).toBe(PurchaseProposalStatus.PURCHASING);
      expect((await S.row(b)).status).toBe(PurchaseProposalStatus.NEW);
      await S.orders.removeItem(orderId, c.toString(), w.admin, ['ADMIN']);
      await S.approve(orderId);

      // Tổng đơn = a (10,4, đã nhận 5) + b (10,4) = 20,8 -> 21: chênh 0,2 vào dòng CHƯA KÝ duy nhất là b.
      expect((await S.row(a)).orderQty).toBeNull();
      expect((await S.row(a)).receivedQty).toBe(5);
      expect((await S.row(b)).orderQty).toBeCloseTo(10.6, 4);
    });

    it('P1-AC9: nhận đúng 1.054 theo đơn đã tròn - không đòi lý do nhận vượt, mọi dòng đóng, 0,43 vào tồn chưa giữ', async () => {
      const mat = await L.mkMaterial('AC9', 'Cái');
      const supplier = await S.mkSupplier();
      const [a, b, c] = await S.mkLines(mat, [400.12, 400.3, 253.15]);
      const orderId = await S.mkOrder(supplier.id, [a, b, c]);
      await S.approve(orderId);

      const result = await S.receiveGroup([a, b, c], 1054); // không truyền overReason
      expect(result.overQty).toBe(0);
      expect(result.receivedQty).toBe(1054);

      const rows = await S.rows(orderId);
      for (const r of rows) expect(r.status).toBe(PurchaseProposalStatus.PURCHASED);
      expect(rows[0].receivedQty).toBeCloseTo(400.12, 4);
      expect(rows[1].receivedQty).toBeCloseTo(400.3, 4);
      expect(rows[2].receivedQty).toBeCloseTo(253.58, 4); // lượt 2 dồn 0,43 vào dòng mang chênh

      expect(await L.onHand(mat.id, L.wsX.phoiWhId)).toBeCloseTo(1054, 4);
      // Giữ chỗ của các lệnh chỉ tới số CẦN mua (1.053,57); 0,43 mua dư vào tồn chưa giữ.
      const held = await h.prisma.stockReservation.aggregate({
        where: {
          materialId: mat.id,
          status: ReservationStatus.ACTIVE,
          refType: StockReservationRefType.PRODUCTION_INVOICE,
        },
        _sum: { quantity: true },
      });
      expect(held._sum.quantity?.toNumber() ?? 0).toBeCloseTo(1053.57, 3);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // P3: nhận / chỉnh tồn / xuất
  // ---------------------------------------------------------------------------------------------
  describe('P3: nhận, chỉnh tồn, xuất hàng đếm', () => {
    it('P3-AC4: nhận 21 Cái chia tay 10,4 + 10,6 theo 2 lệnh vẫn qua (dòng theo lệnh giữ lẻ), tồn tăng đúng 21', async () => {
      const mat = await L.mkMaterial('P3AC4', 'Cái');
      const supplier = await S.mkSupplier();
      const [a, b] = await S.mkLines(mat, [10.4, 10.6]);
      const orderId = await S.mkOrder(supplier.id, [a, b]);
      await S.approve(orderId);
      const before = await L.onHand(mat.id, L.wsX.phoiWhId);

      const result = await S.receiveGroup([a, b], 21, [
        { itemId: a, qty: 10.4 },
        { itemId: b, qty: 10.6 },
      ]);
      expect(result.receivedQty).toBe(21);
      expect(result.overQty).toBe(0);
      expect(await L.onHand(mat.id, L.wsX.phoiWhId)).toBeCloseTo(before + 21, 4);
      expect((await S.row(a)).receivedQty).toBeCloseTo(10.4, 4);
      expect((await S.row(b)).receivedQty).toBeCloseTo(10.6, 4);
      expect((await S.row(a)).status).toBe(PurchaseProposalStatus.PURCHASED);
      expect((await S.row(b)).status).toBe(PurchaseProposalStatus.PURCHASED);
    });

    it('P3-AC11: tồn Cái 10, chỉnh +0,5 (về 10,5) bị 400 (cả 2 nhánh); chỉnh -3 (về 7) qua; Kg chỉnh về lẻ vẫn qua', async () => {
      const mat = await L.mkMaterial('P3AC11', 'Cái');
      const kg = await L.mkMaterial('P3AC11KG', 'Kg');
      const whId = L.wsX.phoiWhId;
      await L.stock(mat.id, whId, 10);
      await L.stock(kg.id, whId, 10);
      const adjust = (
        materialId: bigint,
        dir: 'up' | 'down',
        qty: number,
        expectedCurrentQty?: number,
      ) =>
        h.ledger.adjust(
          {
            fromWarehouseId: (dir === 'up' ? w.productionWhId : whId).toString(),
            toWarehouseId: (dir === 'up' ? whId : w.productionWhId).toString(),
            materialId: materialId.toString(),
            qty,
            stockLengthMm: 0,
            note: 'kiem dem',
            ...(expectedCurrentQty !== undefined
              ? { expectedCurrentQty, expectedWarehouseId: whId.toString() }
              : {}),
          },
          w.code('adj'),
          w.admin,
          null,
        );

      // Nhánh không gửi expectedCurrentQty.
      const e1 = await err(adjust(mat.id, 'up', 0.5));
      expect(httpStatus(e1)).toBe(400);
      expect(msg(e1)).toContain(`Tồn của "${mat.code}" sau khi chỉnh phải là số nguyên`);
      expect(msg(e1)).toContain('10,5');
      expect(await L.onHand(mat.id, whId)).toBe(10);

      // Nhánh có expectedCurrentQty (sửa nhanh ở màn kho).
      const e2 = await err(adjust(mat.id, 'up', 0.5, 10));
      expect(httpStatus(e2)).toBe(400);
      expect(msg(e2)).toContain('sau khi chỉnh phải là số nguyên');
      expect(await L.onHand(mat.id, whId)).toBe(10);

      // Về số nguyên thì qua.
      await adjust(mat.id, 'down', 3);
      expect(await L.onHand(mat.id, whId)).toBe(7);

      // Kg không bắt nguyên.
      await adjust(kg.id, 'up', 0.5);
      expect(await L.onHand(kg.id, whId)).toBeCloseTo(10.5, 4);
    });

    describe('P3-AC12b: sắt tự tính / chân nhôm nhóm Sắt đơn vị Cái là hàng đếm, xuất phải số nguyên', () => {
      let matId: bigint;
      let orderB: bigint;
      const sfx = `${tag}-p312b`;

      beforeAll(async () => {
        const p = h.prisma;
        const wh = await p.warehouse.create({
          data: { code: w.code('KHOCN'), name: 'Kho chan nhom so le' },
        });
        w.ids.warehouses.push(wh.id);
        const steelGroup = await L.steelGroupId();
        const mat = await p.material.create({
          data: {
            code: w.code('SLE-CHANNHOM'),
            name: 'Chan nhom so le',
            unit: 'Cái',
            warehouseId: wh.id,
            materialGroupId: steelGroup,
            steelSubGroup: 'SELF_CALC',
          },
        });
        w.ids.materials.push(mat.id);
        matId = mat.id;
        await h.ledger.postEntry({
          fromWarehouseId: w.supplierWhId,
          toWarehouseId: wh.id,
          materialId: matId,
          qty: 20,
          refType: StockLedgerRefType.OPENING_BALANCE,
          refId: `${sfx}-open`,
          idempotencyKey: `${sfx}-open`,
        });
        const revId = await w.makeBomRevision(4, []);
        extraRevIds.push(revId);
        await p.consumableBom.create({
          data: { bomRevisionId: revId, stage: MfgStage.HAN, materialId: matId, qtyPerUnit: 1 },
        });
        const o = await w.newInvoice({ quantities: [10], bomRevisionIds: [revId] });
        orderB = o.orderIds[0];
      }, 120_000);

      const lineOf = (qty: number) => ({
        recipientName: 'Nguoi nhan test',
        lines: [
          {
            kind: IssueSlipLineKind.CONSUMABLE,
            materialId: matId.toString(),
            productionOrderId: orderB.toString(),
            stage: MfgStage.HAN,
            qty,
          },
        ],
      });

      it('lập phiếu xuất 3,5 bị 400 "phải là số nguyên"; xuất 3 qua', async () => {
        const e = await err(slips.create(lineOf(3.5), w.admin, null));
        expect(httpStatus(e)).toBe(400);
        expect(msg(e)).toContain('phải là số nguyên');

        const slip = await slips.create(lineOf(3), w.admin, null);
        expect(slip.id).toBeTruthy();
      });
    });

    describe('P3-AC13: xuất 1 khi khả dụng 0,84 vì giữ chỗ lẻ của lệnh khác (quyết định: CHO QUA)', () => {
      let whX: bigint;
      let matId: bigint;
      let orderA: bigint;
      const sfx = `${tag}-p313`;

      beforeAll(async () => {
        const p = h.prisma;
        const wh = await p.warehouse.create({
          data: { code: w.code('KHOXK'), name: 'Kho XK so le' },
        });
        w.ids.warehouses.push(wh.id);
        whX = wh.id;
        const mat = await p.material.create({
          data: { code: w.code('SLE-CUON'), name: 'VT cuon so le', unit: 'Cuộn', warehouseId: whX },
        });
        w.ids.materials.push(mat.id);
        matId = mat.id;
        await h.ledger.postEntry({
          fromWarehouseId: w.supplierWhId,
          toWarehouseId: whX,
          materialId: matId,
          qty: 3,
          refType: StockLedgerRefType.OPENING_BALANCE,
          refId: `${sfx}-open`,
          idempotencyKey: `${sfx}-open`,
        });
        // Định mức Hàn 0,024 / sản phẩm x 10 = 0,24 Cuộn cho lệnh A.
        const revId = await w.makeBomRevision(3, []);
        extraRevIds.push(revId);
        await p.consumableBom.create({
          data: { bomRevisionId: revId, stage: MfgStage.HAN, materialId: matId, qtyPerUnit: 0.024 },
        });
        const a = await w.newInvoice({ quantities: [10], bomRevisionIds: [revId] });
        orderA = a.orderIds[0];
        // Lệnh B (PI khác) giữ chỗ lẻ 2,16 trên cùng kho + vật tư -> khả dụng của lệnh A = 3 - 2,16 = 0,84.
        const b = await w.newInvoice({ quantities: [1], bomRevisionIds: [revId] });
        await p.stockReservation.create({
          data: {
            warehouseId: whX,
            materialId: matId,
            productionInvoiceId: b.piId,
            quantity: 2.16,
            refType: StockReservationRefType.PRODUCTION_INVOICE,
            refId: b.piId.toString(),
            idempotencyKey: `${sfx}-giu`,
            stockLengthMm: 0,
            spec: '',
          },
        });
      }, 120_000);

      it('lập phiếu xuất 1 Cuộn (định mức 0,24, khả dụng 0,84, tồn thật 3) và xác nhận đều qua; tồn còn 2', async () => {
        const slip = await slips.create(
          {
            recipientName: 'Nguoi nhan test',
            lines: [
              {
                kind: IssueSlipLineKind.CONSUMABLE,
                materialId: matId.toString(),
                productionOrderId: orderA.toString(),
                stage: MfgStage.HAN,
                qty: 1,
              },
            ],
          },
          w.admin,
          null,
        );
        await slips.confirm(slip.id, [URL_IMG], w.admin, null, `${sfx}-cf`);
        expect(await L.onHand(matId, whX)).toBe(2);
        const issued = await h.prisma.materialIssue.aggregate({
          where: { productionOrderId: orderA, materialId: matId },
          _sum: { issuedQty: true },
        });
        expect(issued._sum.issuedQty?.toNumber()).toBe(1);
      });
    });
  });
});
