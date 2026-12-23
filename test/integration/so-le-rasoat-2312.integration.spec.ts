import {
  IssueSlipLineKind,
  MfgStage,
  PurchaseProposalStatus,
  StockLedgerRefType,
} from '../../src/generated/prisma/client';
import { IssueSlipsService } from '../../src/modules/issue-slips/issue-slips.service';
import { LoiC } from './loi-c.fixture';
import { P1Harness, P1World, createHarness, httpStatus, msg } from './p1-kcs.fixture';
import { SoLe, URL_IMG } from './so-le-hang-dem.fixture';

/**
 * Rà soát 23/12/2026 (IT phía kho báo 4 lỗi) - test tích hợp trên Postgres TEST thật, service thật.
 *   Lỗi 1  đơn có hàng về 2 kho: làm tròn riêng từng kho, mỗi kho nhận đúng số nguyên của kho đó
 *   Lỗi 2  Đóng phần thiếu rồi Thay phiếu: dòng đã đóng tính theo số đã nhận
 *   Lỗi 3  ô quy đổi nhập 1 coi như không quy đổi: hàng đếm lẻ bị chặn (400), tồn không đổi
 *   Lỗi 4  3 lệnh x 0,6667 (cộng 2,0001) mua 2, không phải 3
 * Dữ liệu tự dựng (hậu tố riêng), tự dọn ở afterAll.
 */
jest.setTimeout(240_000);

const tag = `slr-${Date.now()}`;

const err = <T>(p: Promise<T>): Promise<unknown> =>
  p.then(
    () => null,
    (e: unknown) => e,
  );

describe('Số lẻ hàng đếm - rà soát 23/12 (service + Postgres thật)', () => {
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
    }
    if (S) await S.cleanup();
    if (h) await h.close();
  }, 120_000);

  /** Nhận hàng với ô 1 (unitRateQty) / ô 2 (supplierUnitQty) tuỳ ý. */
  async function receiveRaw(
    itemIds: bigint[],
    o: { rate: number; supplier?: number; delivered: number },
  ) {
    const slip = await L.receipts.reserveSlipCode(w.admin);
    return L.receipts.receive(
      {
        slipCode: slip.code,
        itemIds: itemIds.map(String),
        unitRateQty: o.rate,
        ...(o.supplier !== undefined ? { supplierUnitQty: o.supplier } : {}),
        deliveredQty: o.delivered,
        supplierSlipUrls: [URL_IMG],
        receiptSlipUrls: [URL_IMG],
      },
      w.admin,
      S.key('rcvraw'),
      null,
    );
  }

  const receiptsOf = (orderId: string) =>
    h.prisma.purchaseReceipt.findMany({
      where: { supplierOrderId: BigInt(orderId) },
      orderBy: { id: 'asc' },
    });

  it('Lỗi 1: đơn 2 kho (81,4 + 2.395,4) -> duyệt làm tròn riêng từng kho, mỗi kho nhận số nguyên không bị báo vượt', async () => {
    const mat = await L.mkMaterial('B1', 'Cái');
    const supplier = await S.mkSupplier();
    const khoX = w.ws.phoiWhCode;
    const khoY = L.wsY.phoiWhCode;
    expect(khoX).not.toBe(khoY);
    const [x, y] = await S.mkLines(mat, [81.4, 2395.4]);
    await h.prisma.purchaseProposalItem.update({
      where: { id: x },
      data: { receiveWarehouseCode: khoX },
    });
    await h.prisma.purchaseProposalItem.update({
      where: { id: y },
      data: { receiveWarehouseCode: khoY },
    });
    const orderId = await S.mkOrder(supplier.id, [x, y]);
    await S.approve(orderId);

    // Mỗi kho tổng nguyên: kho X 81,4 -> 82; kho Y 2.395,4 -> 2.396 (code cũ gộp cả đơn: Y = 2.395,6, X giữ 81,4).
    const rows = await S.rows(orderId);
    expect(rows.map((r) => ({ id: r.id, effective: r.effective }))).toEqual([
      { id: x, effective: 82 },
      { id: y, effective: 2396 },
    ]);

    // Kho X nhận 82, kho Y nhận 2.396: không đòi lý do nhận vượt, mọi dòng PURCHASED.
    await S.receiveGroup([x], 82);
    await S.receiveGroup([y], 2396);
    for (const r of await receiptsOf(orderId)) expect(r.overQty.toNumber()).toBe(0);
    const after = await S.rows(orderId);
    expect(after.map((r) => r.status)).toEqual([
      PurchaseProposalStatus.PURCHASED,
      PurchaseProposalStatus.PURCHASED,
    ]);
  });

  it('Lỗi 2: dòng 1,4 nhận 1 rồi Đóng phần thiếu; dòng 1,6 còn lại -> Thay phiếu + duyệt lại -> làm tròn lên 2 (tổng theo số đã nhận)', async () => {
    const mat = await L.mkMaterial('B2', 'Cái');
    const supplier = await S.mkSupplier();
    const [a, b] = await S.mkLines(mat, [1.4, 1.6]);
    const orderId = await S.mkOrder(supplier.id, [a, b]);
    await S.approve(orderId); // 1,4 + 1,6 = 3 nguyên: không ghi chênh
    expect((await S.row(b)).orderQty).toBeNull();

    // Nhận 1 chia hết vào dòng A, rồi Đóng phần thiếu của A.
    await S.receiveGroup([a, b], 1, [{ itemId: a, qty: 1 }]);
    expect((await S.row(a)).receivedQty).toBe(1);
    await S.orders.closeShortage(orderId, [a.toString()], 'NCC khong giao not', w.admin, ['ADMIN']);
    const closed = await S.row(a);
    expect(closed.status).toBe(PurchaseProposalStatus.PURCHASED);

    // Thay phiếu -> B về chờ duyệt; duyệt lại: 1 (đã nhận của A) + 1,6 = 2,6 -> 3, B mua 2.
    await S.revise(orderId);
    await S.approve(orderId);
    const bAfter = await S.row(b);
    expect({ orderQty: bAfter.orderQty, effective: bAfter.effective }).toEqual({
      orderQty: 2,
      effective: 2,
    });

    // Kho nhận đúng 2 cho dòng còn lại: không vượt, B PURCHASED.
    await S.receiveGroup([b], 2);
    const last = (await receiptsOf(orderId)).at(-1)!;
    expect(last.overQty.toNumber()).toBe(0);
    expect((await S.row(b)).status).toBe(PurchaseProposalStatus.PURCHASED);
  });

  it('Lỗi 3: Cái, ô 1 = 4,06 x ô 2 = 1, phiếu giao 1 -> 400, tồn không đổi, dòng chưa nhận', async () => {
    const mat = await L.mkMaterial('B3A', 'Cái');
    const supplier = await S.mkSupplier();
    const [a] = await S.mkLines(mat, [5]);
    const orderId = await S.mkOrder(supplier.id, [a]);
    await S.approve(orderId);

    const e = await err(receiveRaw([a], { rate: 4.06, supplier: 1, delivered: 1 }));
    expect(e ? httpStatus(e) : 'đã nhận được (không bị chặn)').toBe(400);
    expect(msg(e)).toMatch(/số nguyên/);
    expect(await L.onHand(mat.id, w.ws.phoiWhId)).toBe(0);
    expect((await S.row(a)).receivedQty).toBe(0);
    expect(await receiptsOf(orderId)).toHaveLength(0);
  });

  it('Lỗi 3: Cái, ô 1 = 1 x ô 2 = 4,06, phiếu giao 4,06 -> 400, tồn không đổi', async () => {
    const mat = await L.mkMaterial('B3B', 'Cái');
    const supplier = await S.mkSupplier();
    const [a] = await S.mkLines(mat, [5]);
    const orderId = await S.mkOrder(supplier.id, [a]);
    await S.approve(orderId);

    const e = await err(receiveRaw([a], { rate: 1, supplier: 4.06, delivered: 4.06 }));
    expect(e ? httpStatus(e) : 'đã nhận được (không bị chặn)').toBe(400);
    expect(msg(e)).toMatch(/số nguyên/);
    expect(await L.onHand(mat.id, w.ws.phoiWhId)).toBe(0);
    expect(await receiptsOf(orderId)).toHaveLength(0);
  });

  it('Lỗi 3 (canh, giữ): quy đổi thật 12,5 x 3 vẫn qua (chỉ cảnh báo)', async () => {
    const mat = await L.mkMaterial('B3C', 'Hộp');
    const supplier = await S.mkSupplier();
    const [a] = await S.mkLines(mat, [40]);
    const orderId = await S.mkOrder(supplier.id, [a]);
    await S.approve(orderId);
    await receiveRaw([a], { rate: 12.5, supplier: 3, delivered: 3 });
    expect((await S.row(a)).receivedQty).toBeCloseTo(37.5, 4);
  });

  it('Lỗi 4: 3 lệnh x 0,6667 Cái (cộng 2,0001) -> duyệt mua 2 (không ghi chênh), nhận 2 thì cả 3 dòng xong', async () => {
    const mat = await L.mkMaterial('B4', 'Cái');
    const supplier = await S.mkSupplier();
    const ids = await S.mkLines(mat, [0.6667, 0.6667, 0.6667]);
    const orderId = await S.mkOrder(supplier.id, ids);
    await S.approve(orderId);

    const rows = await S.rows(orderId);
    expect(rows.map((r) => r.orderQty)).toEqual([null, null, null]);

    await S.receiveGroup(ids, 2);
    for (const r of await receiptsOf(orderId)) expect(r.overQty.toNumber()).toBe(0);
    expect((await S.rows(orderId)).map((r) => r.status)).toEqual([
      PurchaseProposalStatus.PURCHASED,
      PurchaseProposalStatus.PURCHASED,
      PurchaseProposalStatus.PURCHASED,
    ]);
  });

  it('Lỗi 4 (V1): nhận 2 cho 3 lệnh x 0,6667 -> MỌI đề xuất chuyển PURCHASED (không chỉ dòng)', async () => {
    const mat = await L.mkMaterial('B4P', 'Cái');
    const supplier = await S.mkSupplier();
    const ids = await S.mkLines(mat, [0.6667, 0.6667, 0.6667]);
    const orderId = await S.mkOrder(supplier.id, ids);
    await S.approve(orderId);
    await S.receiveGroup(ids, 2);

    const items = await h.prisma.purchaseProposalItem.findMany({
      where: { id: { in: ids } },
      select: { id: true, status: true, proposalId: true },
    });
    expect(items.map((i) => i.status)).toEqual([
      PurchaseProposalStatus.PURCHASED,
      PurchaseProposalStatus.PURCHASED,
      PurchaseProposalStatus.PURCHASED,
    ]);
    const proposals = await h.prisma.purchaseProposal.findMany({
      where: { id: { in: items.map((i) => i.proposalId) } },
      select: { id: true, status: true },
    });
    expect(proposals).toHaveLength(3);
    expect(proposals.map((x) => x.status)).toEqual([
      PurchaseProposalStatus.PURCHASED,
      PurchaseProposalStatus.PURCHASED,
      PurchaseProposalStatus.PURCHASED,
    ]);
  });

  it('V2: lệnh định mức 2,0001 Cái, xuất 2 -> không lập thêm phiếu xuất 1 (400), tổng đã xuất vẫn 2', async () => {
    const p = h.prisma;
    const wh = await p.warehouse.create({ data: { code: w.code('KHOV2'), name: 'Kho V2 so le' } });
    w.ids.warehouses.push(wh.id);
    const mat = await p.material.create({
      data: { code: w.code('SLE-V2'), name: 'VT V2', unit: 'Cái', warehouseId: wh.id },
    });
    w.ids.materials.push(mat.id);
    await h.ledger.postEntry({
      fromWarehouseId: w.supplierWhId,
      toWarehouseId: wh.id,
      materialId: mat.id,
      qty: 5,
      refType: StockLedgerRefType.OPENING_BALANCE,
      refId: `${tag}-v2-open`,
      idempotencyKey: `${tag}-v2-open`,
    });
    const revId = await w.makeBomRevision(3, []);
    extraRevIds.push(revId);
    await p.consumableBom.create({
      data: { bomRevisionId: revId, stage: MfgStage.HAN, materialId: mat.id, qtyPerUnit: 2.0001 },
    });
    const inv = await w.newInvoice({ quantities: [1], bomRevisionIds: [revId] });
    const orderId = inv.orderIds[0];
    const lineOf = (qty: number) => ({
      recipientName: 'Nguoi nhan test',
      lines: [
        {
          kind: IssueSlipLineKind.CONSUMABLE,
          materialId: mat.id.toString(),
          productionOrderId: orderId.toString(),
          stage: MfgStage.HAN,
          qty,
        },
      ],
    });

    const slip = await slips.create(lineOf(2), w.admin, null);
    await slips.confirm(slip.id, [URL_IMG], w.admin, null, `${tag}-v2-cf`);

    const e = await err(slips.create(lineOf(1), w.admin, null));
    expect(e ? httpStatus(e) : 'lập được phiếu thêm 1 (treo "còn 1")').toBe(409);
    expect(msg(e)).toMatch(/còn xuất 0.*tối đa 0/);
    const issued = await p.materialIssue.aggregate({
      where: { productionOrderId: orderId, materialId: mat.id },
      _sum: { issuedQty: true },
    });
    expect(issued._sum.issuedQty?.toNumber()).toBe(2);
  });
});
