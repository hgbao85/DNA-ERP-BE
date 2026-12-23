import { MfgStage, PurchaseProposalStatus } from '../../src/generated/prisma/client';
import { ConsumableMaterialPurchaseService } from '../../src/modules/production-invoices/consumable-material-purchase.service';
import { LoiC } from './loi-c.fixture';
import { P1Harness, P1World, createHarness } from './p1-kcs.fixture';
import { SoLe } from './so-le-hang-dem.fixture';

/**
 * 23/12/2026: TÍNH LẠI số mua vật tư tiêu hao không đẻ dòng mua 0,0001 cho hàng đếm (duyệt đơn sẽ làm tròn thành mua thừa 1).
 * Service thật trên Postgres TEST; dữ liệu tự dựng (hậu tố riêng), tự dọn.
 */
jest.setTimeout(240_000);

const tag = `sltl-${Date.now()}`;

describe('Số lẻ hàng đếm - tính lại số mua (service + Postgres thật)', () => {
  let h: P1Harness;
  let w: P1World;
  let L: LoiC;
  let S: SoLe;
  let purchase: ConsumableMaterialPurchaseService;
  const revIds: bigint[] = [];

  beforeAll(async () => {
    h = await createHarness();
    w = new P1World(h, tag);
    await w.init();
    L = new LoiC(h, w, tag);
    await L.init();
    S = new SoLe(h, w, L, tag);
    await S.ensureConfigRow();
    purchase = h.moduleRef.get(ConsumableMaterialPurchaseService, { strict: false });
  }, 120_000);

  afterAll(async () => {
    if (h && revIds.length > 0) {
      await h.prisma.consumableBom.deleteMany({ where: { bomRevisionId: { in: revIds } } });
    }
    if (S) await S.cleanup();
    if (h) await h.close();
  }, 120_000);

  /** Lệnh 1 bộ cần `need` vật tư `materialId` (định mức tiêu hao công đoạn Hàn). */
  async function mkLenh(materialId: bigint, need: number): Promise<string> {
    const revId = await w.makeBomRevision(40 + revIds.length, []);
    revIds.push(revId);
    await h.prisma.consumableBom.create({
      data: { bomRevisionId: revId, stage: MfgStage.HAN, materialId, qtyPerUnit: need },
    });
    const inv = await w.newInvoice({ quantities: [1], bomRevisionIds: [revId] });
    return inv.piId.toString();
  }

  const linesOf = async (materialId: bigint) =>
    (
      await h.prisma.purchaseProposalItem.findMany({
        where: { materialId },
        orderBy: { id: 'asc' },
      })
    ).map((r) => ({ id: r.id, buyQty: r.buyQty.toNumber(), status: r.status }));

  it('cần 2,0001 Cái, tồn sẵn 2 -> không có gì phải mua', async () => {
    const mat = await L.mkMaterial('TL1', 'Cái');
    await L.stock(mat.id, w.ws.phoiWhId, 2);
    await purchase.computeAndUpsertProposals(await mkLenh(mat.id, 2.0001));
    expect(await linesOf(mat.id)).toMatchObject([
      { buyQty: 0, status: PurchaseProposalStatus.PURCHASED },
    ]);
  });

  it('cần 2,0001 Cái: mua 2, nhận 2, tính lại 2 lần -> không đẻ dòng phải mua', async () => {
    const mat = await L.mkMaterial('TL2', 'Cái');
    const piId = await mkLenh(mat.id, 2.0001);
    await purchase.computeAndUpsertProposals(piId);
    const [line] = await linesOf(mat.id);
    const supplier = await S.mkSupplier();
    const orderId = await S.mkOrder(supplier.id, [line.id]);
    await S.approve(orderId);
    await S.receiveGroup([line.id], 2);

    await purchase.computeAndUpsertProposals(piId);
    await purchase.computeAndUpsertProposals(piId);
    // Đề xuất cũ đã đóng nên mỗi lượt tính lại ghi 1 dòng "đủ tồn" số 0 đã đóng (luật cũ) - không có dòng nào phải mua.
    const after = await linesOf(mat.id);
    expect(after[0]).toMatchObject({ id: line.id, status: PurchaseProposalStatus.PURCHASED });
    for (const r of after.slice(1)) {
      expect(r).toMatchObject({ buyQty: 0, status: PurchaseProposalStatus.PURCHASED });
    }
  });

  it('thiếu thật (cần 2,5, tồn 2) vẫn mua 0,5; hàng cân đo (Kg) giữ như cũ', async () => {
    const mat = await L.mkMaterial('TL3', 'Cái');
    await L.stock(mat.id, w.ws.phoiWhId, 2);
    await purchase.computeAndUpsertProposals(await mkLenh(mat.id, 2.5));
    expect(await linesOf(mat.id)).toMatchObject([
      { buyQty: 0.5, status: PurchaseProposalStatus.NEW },
    ]);

    const kg = await L.mkMaterial('TL4', 'Kg');
    await L.stock(kg.id, w.ws.phoiWhId, 2);
    await purchase.computeAndUpsertProposals(await mkLenh(kg.id, 2.0001));
    expect(await linesOf(kg.id)).toMatchObject([
      { buyQty: 0.0001, status: PurchaseProposalStatus.NEW },
    ]);
  });
});
