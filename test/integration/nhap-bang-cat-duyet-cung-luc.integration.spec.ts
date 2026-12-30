import { ProdApprovalStatus } from '../../src/generated/prisma/client';
import {
  Batch,
  createCutImportCtx,
  CutImportCtx,
  cutFiles,
  cutSheet,
} from './nhap-bang-cat.fixture';
import { msg } from './p1-kcs.fixture';

/**
 * 30/12/2026: hai lệnh cùng khai một ô đoạn dư (kho 50, lệnh A dùng 40, lệnh B dùng 30), Sếp duyệt cả hai gần như cùng lúc. Trước đây cả
 * hai đều được duyệt, lệnh giữ chỗ sau thiếu 20 đoạn mà không ai được báo. Nay lệnh sau bị chặn TRƯỚC khi ghi "đã duyệt". Cây lẻ dùng chung
 * cũng vậy: trước đây lệnh sau đã duyệt xong mới lỗi, phương án cắt kẹt nháp.
 */
jest.setTimeout(120_000);

describe('Sếp duyệt cùng lúc hai lệnh dùng chung sắt trong kho', () => {
  let c: CutImportCtx;

  beforeAll(async () => {
    c = await createCutImportCtx('dcl');
    await c.resetConfig();
  }, 180_000);

  afterAll(async () => {
    if (c) await c.cleanup();
  }, 120_000);

  const outcome = (p: Promise<unknown>) =>
    p.then(
      () => 'OK',
      (e: unknown) => msg(e),
    );
  const TAKEN = /đoạn tồn .*nháp dùng (30|40), nay còn (10|20).*Sếp từ chối/;

  /** Hai lệnh đã gửi Sếp, cùng lấy đoạn 600 từ kho đang dư 50. */
  const twoWaiting = async () => {
    const b = await c.mkBatch({ qty: 10, skus: 2 });
    await c.opening({ segmentSpecId: b.specA, qty: 50, warehouseId: c.wa.phoiWhId });
    const one = (i: number): Batch => ({ ...b, itemIds: [b.itemIds[i]], skus: [b.skus[i]] });
    const send = async (x: Batch, qty: number, both: number, only450: number) => {
      const saved = await c.importOk(
        c.payloadFor(
          x,
          cutFiles(
            cutSheet([
              { a: 5, b: 6, bars: both },
              { b: 12, bars: only450 },
            ]),
          ),
          { edits: { stockUse: [{ segmentSpecId: b.specA.toString(), qty }] } },
        ),
      );
      const piId = await c.createInvoice(x, saved.id);
      await c.sendToBoss(piId);
      return { b: x, piId, planId: saved.id, qty };
    };
    const A = await send(one(0), 40, 2, 4);
    const B = await send(one(1), 30, 4, 3);
    const held = async () =>
      (await c.prisma.segmentReservation.findMany({ where: { segmentSpecId: b.specA } })).map(
        (r) => r.reservedQty.toNumber() - r.consumedQty.toNumber(),
      );
    return { A, B, held };
  };
  type Waiting = Awaited<ReturnType<typeof twoWaiting>>['A'];

  /** Lệnh bị chặn phải còn nguyên ở chỗ Sếp: chưa duyệt, chưa có lệnh sản xuất, bảng cắt còn nháp. */
  const expectUntouched = async (x: Waiting) => {
    const item = await c.prisma.productionInvoiceItem.findUniqueOrThrow({
      where: { id: x.b.itemIds[0] },
    });
    expect(item.prodApprovalStatus).toBe(ProdApprovalStatus.WAITING_BOSS);
    expect(await c.orderIdsOf(x.piId)).toHaveLength(0);
    expect((await c.planOf(x.planId)).status).toBe('DRAFT');
  };
  const shortOf = async (x: Waiting) =>
    ((await c.planOf(x.planId)).requestParams as { segment_stock_short?: number })
      .segment_stock_short;

  it('bấm cùng lúc (4 lần): đúng một lệnh được duyệt và giữ đủ, lệnh kia bị chặn', async () => {
    for (let i = 0; i < 4; i += 1) {
      const { A, B, held } = await twoWaiting();
      const results = await Promise.all([A, B].map((x) => outcome(c.bossApprove(x.b, x.piId))));
      expect(results.filter((r) => r === 'OK')).toHaveLength(1);
      const [won, lost] = results[0] === 'OK' ? [A, B] : [B, A];
      expect(results.find((r) => r !== 'OK')).toMatch(TAKEN);
      expect(await held()).toEqual([won.qty]);
      expect(await shortOf(won)).toBeUndefined();
      await expectUntouched(lost);
    }
  });

  it('lệnh A vừa được duyệt nhưng chưa kịp giữ đoạn: duyệt B bị chặn, A vẫn giữ đủ 40', async () => {
    const { A, B, held } = await twoWaiting();
    const original = c.cutting.approve.bind(c.cutting);
    let second = '';
    const spy = jest.spyOn(c.cutting, 'approve').mockImplementationOnce(async (...args) => {
      second = await outcome(c.bossApprove(B.b, B.piId));
      return original(...args);
    });
    try {
      await c.bossApprove(A.b, A.piId);
    } finally {
      spy.mockRestore();
    }
    expect(second).toMatch(/nháp dùng 30, nay còn 10 \(40 đoạn vừa được Sếp duyệt cho lệnh khác\)/);
    expect(await held()).toEqual([40]);
    expect(await shortOf(A)).toBeUndefined();
    await expectUntouched(B);
  });

  it('dùng chung cây lẻ (kho có 2 cây 5.850, mỗi lệnh cần 2), bấm cùng lúc 4 lần: lệnh sau bị chặn trước khi ghi "đã duyệt"', async () => {
    const files = cutFiles(
      cutSheet([{ a: 5, b: 6, bars: 8 }]),
      cutSheet([{ a: 5, b: 6, bars: 2 }], 5850),
    );
    for (let i = 0; i < 4; i += 1) {
      const b = await c.mkBatch({ qty: 10, skus: 2 });
      await c.opening({
        materialId: b.materialId,
        qty: 2,
        stockLengthMm: 5850,
        warehouseId: c.wa.phoiWhId,
      });
      const two: Waiting[] = [];
      for (const k of [0, 1]) {
        const x: Batch = { ...b, itemIds: [b.itemIds[k]], skus: [b.skus[k]] };
        const saved = await c.importOk(c.payloadFor(x, files));
        const piId = await c.createInvoice(x, saved.id);
        await c.sendToBoss(piId);
        two.push({ b: x, piId, planId: saved.id, qty: 0 });
      }
      const results = await Promise.all(two.map((x) => outcome(c.bossApprove(x.b, x.piId))));
      expect(results.filter((r) => r === 'OK')).toHaveLength(1);
      expect(results.find((r) => r !== 'OK')).toMatch(/cây lẻ 5850 mm: nháp dùng 2 cây.* 0 cây/);
      const [won, lost] = results[0] === 'OK' ? two : [two[1], two[0]];
      expect((await c.planOf(won.planId)).status).toBe('APPROVED');
      expect(await c.holds(b.materialId)).toEqual([{ qty: 2, length: 5850 }]);
      expect(await c.bought(b.materialId)).toBe(8);
      await expectUntouched(lost);
    }
  });
});
