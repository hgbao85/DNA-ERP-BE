import { PurchaseProposalStatus } from '../../src/generated/prisma/client';
import { BossOverviewService } from '../../src/modules/boss/boss-overview.service';
import type { BossOverview } from '../../src/modules/boss/boss-overview.types';
import { MaterialsDueService } from '../../src/modules/materials-due/materials-due.service';
import { MilestoneBoardService } from '../../src/modules/milestone-board/milestone-board.service';
import { ManSepCtx, createManSepCtx } from './man-sep.fixture';

/**
 * Gói màn Sếp việc 3 (Xem nhanh) trên Postgres TEST thật, dùng Bảng mốc THẬT (dòng lệnh đã duyệt + lệnh sản xuất + sổ đóng gói thật)
 * và materials-due THẬT (dòng mua chưa về đủ):
 *  - AC-3.4: lệnh trễ / sắp trễ hạn giao (ca A..G của spec), ô UNKNOWN đếm riêng, biên 23:59 / 00:00 giờ VN, lệnh nhiều dòng đếm 1 lần.
 *  - AC-3.5: vật tư tới hạn chót chưa về khớp materials-due (OVERDUE + DEADLINE_TODAY).
 *  - AC-3.7 (bộ nhớ tạm 60 s) + AC-3.8 (nguồn lỗi -> null + câu trong `errors`, 2 phần còn lại vẫn có).
 * Giờ truyền qua `now` (năm 2020 để dòng lệnh có sẵn trong DB test, hạn từ 2026, không chen vào top 20); mỗi ca dùng 1 ngày riêng.
 * Số đếm so với MỐC CŨ (trước khi dựng) vì DB test dùng chung; danh sách lọc theo mã lệnh của test.
 */
describe('Gói màn Sếp - Xem nhanh: lệnh trễ + vật tư tới hạn (integration, real Postgres)', () => {
  let m: ManSepCtx;
  let overview: BossOverviewService;
  let board: MilestoneBoardService;
  let materialsDue: MaterialsDueService;
  const tag = `msxn-${Date.now()}`;
  const ERR_DELIVERY = 'Chưa lấy được lệnh trễ / sắp trễ hạn giao';
  const ERR_MATERIALS = 'Chưa lấy được vật tư tới hạn chót chưa về';

  beforeAll(async () => {
    m = await createManSepCtx(tag);
    overview = m.c.app.get(BossOverviewService, { strict: false });
    board = m.c.app.get(MilestoneBoardService, { strict: false });
    materialsDue = m.c.app.get(MaterialsDueService, { strict: false });
  }, 180_000);

  afterAll(async () => {
    if (!m) return;
    jest.restoreAllMocks();
    await m.cleanup();
  }, 180_000);

  /** 12:00 giờ VN của ngày 'YYYY-MM-DD' cộng n ngày. */
  const noon = (day: string, n = 0): Date =>
    new Date(new Date(`${day}T12:00:00+07:00`).getTime() + n * 86_400_000);
  const at = (iso: string): Date => new Date(iso);
  const plusSec = (d: Date, s: number): Date => new Date(d.getTime() + s * 1000);

  interface RunItem {
    qty?: number;
    deadline?: Date | null;
    /** Số bộ đã đóng gói (sổ đóng gói thật). */
    packed?: number;
    /** Lệnh sản xuất có số lượng 0 -> Bảng mốc không biết tình trạng đóng gói (ô Hạn giao = UNKNOWN). */
    noPackSource?: boolean;
  }

  /** Lệnh ĐÃ DUYỆT, đang chạy: PI + dòng SKU (mỗi dòng 1 mã hàng) + lệnh sản xuất + sổ đóng gói. */
  const mkRunning = async (items: RunItem[]) => {
    const p = m.c.prisma;
    const world = await m.c.w.newInvoice({ quantities: items.map((i) => i.qty ?? 10) });
    const skuCodes: string[] = [];
    for (const [idx, it] of items.entries()) {
      const sku = await m.mkProduct();
      skuCodes.push(sku.code);
      await p.productionInvoiceItem.update({
        where: { id: world.itemIds[idx] },
        data: {
          prodApprovalStatus: 'APPROVED',
          mfgProductId: sku.id,
          ...(it.deadline ? { deliveryDeadline: it.deadline } : {}),
        },
      });
      if (it.noPackSource) {
        await p.productionOrder.update({
          where: { id: world.orderIds[idx] },
          data: { quantity: 0 },
        });
      }
      if (it.packed && it.packed > 0) {
        await p.packagingRecord.create({
          data: {
            productionInvoiceItemId: world.itemIds[idx],
            boxesPacked: it.packed,
            packedById: m.c.ids.khsx,
          },
        });
      }
    }
    return { piId: world.piId, code: world.code, itemIds: world.itemIds, skuCodes };
  };

  const getOv = (now: Date): Promise<BossOverview> => overview.getOverview(now);
  const delivery = (o: BossOverview) => {
    if (!o.delivery) throw new Error('delivery = null');
    return o.delivery;
  };
  const minePi = (o: BossOverview, codes: string[]) =>
    delivery(o).rows.filter((r) => codes.includes(r.displayCode));

  // -------------------------------------------------------------------------------------------
  it('AC-3.4 (A..E): A trễ 1 ngày, B còn 2 ngày, C còn 3 ngày, D trễ nhưng đã đóng đủ, E chưa đặt hạn -> "Trễ 1 · Sắp trễ 1", danh sách đúng A rồi B', async () => {
    const day = '2020-06-15';
    const t0 = at(`${day}T10:00:00+07:00`);
    const base = delivery(await getOv(t0));

    const A = await mkRunning([{ deadline: noon(day, -1) }]);
    const B = await mkRunning([{ deadline: noon(day, 2) }]);
    const C = await mkRunning([{ deadline: noon(day, 3) }]);
    const D = await mkRunning([{ qty: 10, deadline: noon(day, -1), packed: 10 }]);
    const E = await mkRunning([{ deadline: null }]);

    const o = await getOv(plusSec(t0, 120));
    const d = delivery(o);

    expect({
      late: d.late - base.late,
      dueSoon: d.dueSoon - base.dueSoon,
      unknown: d.unknown - base.unknown,
    }).toEqual({ late: 1, dueSoon: 1, unknown: 0 });
    const mine = minePi(o, [A.code, B.code, C.code, D.code, E.code]);
    expect(mine.map((r) => [r.displayCode, r.status, r.daysLeft])).toEqual([
      [A.code, 'LATE', -1],
      [B.code, 'DUE_SOON', 2],
    ]);
    expect(mine[0]).toMatchObject({ skuCodes: A.skuCodes, deadline: '2020-06-14' });
    expect(o.errors).toEqual([]);
  });

  it('AC-3.4 (F): lệnh có 2 dòng, 1 LATE + 1 DUE_SOON -> đếm 1 lần vào "Trễ" (không vào Sắp trễ), 1 dòng kèm 2 mã SKU; (G): ô Hạn giao UNKNOWN -> không vào trễ / sắp trễ, đếm riêng ở `unknown`', async () => {
    const day = '2020-06-20';
    const t0 = at(`${day}T10:00:00+07:00`);
    const A = await mkRunning([{ deadline: noon(day, -1) }]);
    const B = await mkRunning([{ deadline: noon(day, 2) }]);
    const base = delivery(await getOv(t0));

    const F = await mkRunning([{ deadline: noon(day, -3) }, { deadline: noon(day, 1) }]);
    const o1 = await getOv(plusSec(t0, 120));
    const d1 = delivery(o1);
    expect({ late: d1.late - base.late, dueSoon: d1.dueSoon - base.dueSoon }).toEqual({
      late: 1,
      dueSoon: 0,
    });
    const mineF = minePi(o1, [A.code, B.code, F.code]);
    // Trễ trước, trễ nhiều ngày trước: F (-3) rồi A (-1) rồi B (sắp trễ).
    expect(mineF.map((r) => [r.displayCode, r.status])).toEqual([
      [F.code, 'LATE'],
      [A.code, 'LATE'],
      [B.code, 'DUE_SOON'],
    ]);
    const rowF = mineF[0];
    expect([...rowF.skuCodes].sort()).toEqual([...F.skuCodes].sort());
    expect(rowF.daysLeft).toBe(-3);
    expect(mineF.filter((r) => r.displayCode === F.code)).toHaveLength(1);

    const G = await mkRunning([{ deadline: noon(day, -1), noPackSource: true }]);
    const o2 = await getOv(plusSec(t0, 240));
    const d2 = delivery(o2);
    expect({
      late: d2.late - base.late,
      dueSoon: d2.dueSoon - base.dueSoon,
      unknown: d2.unknown - base.unknown,
    }).toEqual({ late: 1, dueSoon: 0, unknown: 1 });
    expect(minePi(o2, [G.code])).toEqual([]);
  });

  it('AC-3.4 (biên giờ VN): hạn giao ngày D -> còn 0 ngày lúc 00:00 và 23:59 của D (sắp trễ); sang 00:00 ngày D+1 là TRỄ; hạn D+3 vào "sắp trễ" đúng lúc 00:00 ngày D+1 (còn 2 ngày)', async () => {
    const H = await mkRunning([{ deadline: noon('2020-07-15') }]);
    const I = await mkRunning([{ deadline: noon('2020-07-18') }]);
    const stateAt = async (iso: string) => {
      const o = await getOv(at(iso));
      return minePi(o, [H.code, I.code]).map((r) => [r.displayCode, r.status, r.daysLeft]);
    };

    expect(await stateAt('2020-07-14T23:59:00+07:00')).toEqual([[H.code, 'DUE_SOON', 1]]);
    expect(await stateAt('2020-07-15T00:00:00+07:00')).toEqual([[H.code, 'DUE_SOON', 0]]);
    expect(await stateAt('2020-07-15T23:59:00+07:00')).toEqual([[H.code, 'DUE_SOON', 0]]);
    expect(await stateAt('2020-07-16T00:00:00+07:00')).toEqual([
      [H.code, 'LATE', -1],
      [I.code, 'DUE_SOON', 2],
    ]);
  });

  it('AC-3.4: lệnh chưa duyệt (chờ Giám đốc) và lệnh đã Kết thúc không vào Bảng mốc -> không đếm trễ', async () => {
    const day = '2020-07-25';
    const t0 = at(`${day}T10:00:00+07:00`);
    const base = delivery(await getOv(t0));
    const waiting = await m.mkLenh({
      workshopId: m.L.wsX.id,
      skus: [{ qty: 5 }],
      deliveryDeadline: noon(day, -5),
    });
    const finished = await mkRunning([{ deadline: noon(day, -5) }]);
    await m.c.prisma.productionOrder.updateMany({
      where: { productionInvoiceItemId: { in: finished.itemIds } },
      data: { floorStage: 'FINISHED' },
    });

    const o = await getOv(plusSec(t0, 120));
    const d = delivery(o);

    expect({ late: d.late - base.late, unknown: d.unknown - base.unknown }).toEqual({
      late: 0,
      unknown: 0,
    });
    expect(minePi(o, [waiting.code, finished.code])).toEqual([]);
  });

  // -------------------------------------------------------------------------------------------
  it('AC-3.5: dòng mua quá hạn chót (đã đặt NCC), hạn chót hôm nay (chưa đặt), còn 3 ngày, quá hạn nhưng đã về đủ, quá hạn nhưng đã mua xong -> "Quá hạn 1 · Hạn hôm nay 1", đúng 2 dòng, khớp số OVERDUE + DEADLINE_TODAY của materials-due cùng thời điểm', async () => {
    const day = '2020-08-15';
    const t0 = at(`${day}T10:00:00+07:00`);
    const base = (await getOv(t0)).materialsDue;
    expect(base).not.toBeNull();

    const mat = await m.mkMaterial('XN', 'm');
    const mkLine = async (
      deadlineOffset: number,
      o: { status: PurchaseProposalStatus; received?: number },
    ) => {
      const l = await m.L.mkLenh({
        recipes: [],
        qty: 5,
        materialDeadline: noon(day, deadlineOffset),
      });
      const proposal = await m.c.prisma.purchaseProposal.create({
        data: {
          productionInvoiceId: l.piId,
          sourceType: 'MATERIAL_YIELD_RECIPE',
          warehouseCode: m.L.wsX.phoiWhCode,
          status: o.status,
        },
      });
      await m.c.prisma.purchaseProposalItem.create({
        data: {
          proposalId: proposal.id,
          materialId: mat.id,
          buyQty: 10,
          orderQty: 10,
          requiredQty: 10,
          receivedQty: o.received ?? 0,
          status: o.status,
          sharedPool: false,
        },
      });
      return l.code;
    };
    const overdue = await mkLine(-1, { status: PurchaseProposalStatus.PURCHASING });
    const today = await mkLine(0, { status: PurchaseProposalStatus.NEW });
    const later = await mkLine(3, { status: PurchaseProposalStatus.NEW });
    const received = await mkLine(-1, { status: PurchaseProposalStatus.PURCHASING, received: 10 });
    const bought = await mkLine(-2, { status: PurchaseProposalStatus.PURCHASED, received: 10 });

    const now = plusSec(t0, 120);
    const o = await getOv(now);
    const md = o.materialsDue;
    if (!md || !base) throw new Error('materialsDue = null');

    expect({
      overdue: md.overdue - base.overdue,
      deadlineToday: md.deadlineToday - base.deadlineToday,
    }).toEqual({ overdue: 1, deadlineToday: 1 });
    const all = [overdue, today, later, received, bought];
    const mine = md.rows.filter((r) => all.includes(r.lenhCode));
    expect(mine.map((r) => [r.lenhCode, r.daysLeft, r.ordered, r.remainingQty, r.unit])).toEqual([
      [overdue, -1, true, 10, 'm'],
      [today, 0, false, 10, 'm'],
    ]);
    expect(mine.every((r) => r.materialName === mat.name)).toBe(true);
    // Không tiền / nhà cung cấp trong phản hồi (AC-1.5 tinh thần): các khoá của dòng chỉ gồm trường đã chốt.
    // 22/12/2026 (số lẻ hàng đếm): thêm roundUp + materialRemainingTotal ("cả vật tư còn thiếu N") - không phải tiền / NCC.
    expect(Object.keys(mine[0]).sort()).toEqual(
      [
        'daysLeft',
        'deadline',
        'lenhCode',
        'materialName',
        'materialRemainingTotal',
        'ordered',
        'remainingQty',
        'roundUp',
        'unit',
      ].sort(),
    );
    // Khớp với chính materials-due (cùng thời điểm, tính mới).
    const fresh = await materialsDue.listAllRows(now, true);
    expect(md.overdue).toBe(fresh.rows.filter((r) => r.state === 'OVERDUE').length);
    expect(md.deadlineToday).toBe(fresh.rows.filter((r) => r.state === 'DEADLINE_TODAY').length);
  });

  // -------------------------------------------------------------------------------------------
  it('AC-3.7 (bộ nhớ tạm 60 s): gọi lại trong 30 s -> Bảng mốc + vật tư KHÔNG tính lại (số cũ), việc chờ duyệt đọc SỐNG (số mới); sau 61 s thấy số mới', async () => {
    const day = '2020-09-10';
    const t0 = at(`${day}T10:00:00+07:00`);
    const first = await getOv(t0);
    const lateBase = delivery(first).late;
    const skuBase = first.pendingApprovals.skuNew;

    await mkRunning([{ deadline: noon(day, -2) }]);
    await m.mkPlanForm({
      status: 'WAITING_BOSS_APPROVAL',
      manhForwarded: true,
      detailForwarded: true,
    });

    const within = await getOv(plusSec(t0, 30));
    expect(delivery(within).late).toBe(lateBase);
    expect(within.pendingApprovals.skuNew).toBe(skuBase + 1);

    const after = await getOv(plusSec(t0, 61));
    expect(delivery(after).late).toBe(lateBase + 1);
  });

  it('AC-3.8: Bảng mốc lỗi -> delivery = null + đúng 1 câu lỗi, 2 phần còn lại vẫn đúng; lỗi KHÔNG bị nhớ tạm (lần sau tính lại ra số thật); vật tư lỗi -> materialsDue = null, delivery vẫn có; cả 2 lỗi -> 2 câu', async () => {
    const day = '2020-10-10';
    const t0 = at(`${day}T10:00:00+07:00`);
    const spyBoard = jest.spyOn(board, 'getBoard').mockRejectedValueOnce(new Error('gia lap loi'));

    const bad = await getOv(t0);

    expect(bad.delivery).toBeNull();
    expect(bad.errors).toEqual([ERR_DELIVERY]);
    expect(bad.materialsDue).not.toBeNull();
    expect(typeof bad.pendingApprovals.total).toBe('number');
    expect(spyBoard).toHaveBeenCalledTimes(1);

    const retry = await getOv(plusSec(t0, 1));
    expect(retry.delivery).not.toBeNull();
    expect(retry.errors).toEqual([]);

    const t1 = plusSec(t0, 300);
    const spyMat = jest
      .spyOn(materialsDue, 'listAllRows')
      .mockRejectedValueOnce(new Error('gia lap loi vat tu'));
    const bad2 = await getOv(t1);
    expect(bad2.materialsDue).toBeNull();
    expect(bad2.delivery).not.toBeNull();
    expect(bad2.errors).toEqual([ERR_MATERIALS]);
    spyMat.mockRestore();

    const t2 = plusSec(t0, 600);
    jest.spyOn(board, 'getBoard').mockRejectedValueOnce(new Error('loi 1'));
    jest.spyOn(materialsDue, 'listAllRows').mockRejectedValueOnce(new Error('loi 2'));
    const both = await getOv(t2);
    expect(both.delivery).toBeNull();
    expect(both.materialsDue).toBeNull();
    expect(both.errors).toEqual([ERR_DELIVERY, ERR_MATERIALS]);
    expect(both.pendingApprovals.total).toBe(
      both.pendingApprovals.skuNew +
        both.pendingApprovals.productionOrders.sku +
        both.pendingApprovals.deadlineChange +
        both.pendingApprovals.orderCancel,
    );
  });
});
