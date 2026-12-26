import { Prisma, PurchaseProposalStatus as S } from '../../generated/prisma/client';
import { NotificationsService } from '../../modules/notifications/notifications.service';
import { PrismaServiceType } from '../../prisma/prisma.service';
import {
  PurchaseRecomputeItem,
  emitPurchaseRecomputeNotifications,
  eventFromPlan,
  planPurchaseRecompute,
  planSignedLowering,
  planSignedRaising,
  refreshDemandDropNotices,
  toRecomputeItem,
} from './purchase-recompute.util';

const item = (
  id: number,
  status: S,
  buyQty: number,
  orderQty: number | null = null,
  receivedQty = 0,
): PurchaseRecomputeItem => ({ id: BigInt(id), status, buyQty, orderQty, receivedQty });

describe('planPurchaseRecompute', () => {
  // S2 điểm 6 (26/12/2026): dòng NEW cần 0 còn số mua đóng ngay, chạy lại không đổi nữa.
  it('dòng NEW cần 0 còn số mua, không phải mua gì: đóng ngay lượt này cùng dòng kia', () => {
    const plan = planPurchaseRecompute([item(1, S.NEW, 100), item(2, S.NEW, 0, 22)], 0);
    expect(plan.update).toMatchObject({ itemId: 1n, buyQty: 0, toPurchased: true });
    expect(plan.otherUpdates).toEqual([
      { itemId: 2n, buyQty: 0, clearOrderQty: true, toPurchased: true },
    ]);
  });

  it('chưa có dòng nào: tạo dòng mới; số 0 thì tạo luôn ở PURCHASED', () => {
    expect(planPurchaseRecompute([], 50).create).toEqual({ buyQty: 50, toPurchased: false });
    expect(planPurchaseRecompute([], 0).create).toEqual({ buyQty: 0, toPurchased: true });
  });

  it.each([S.NEW, S.QUOTING, S.REJECTED])(
    'dòng %s có orderQty 110, nhu cầu giảm 100 -> 50: xoá orderQty + báo reset (lỗi a)',
    (status) => {
      const plan = planPurchaseRecompute([item(1, status, 100, 110)], 50);
      expect(plan.update).toEqual({
        itemId: 1n,
        buyQty: 50,
        clearOrderQty: true,
        toPurchased: false,
      });
      expect(plan.orderQtyReset).toEqual({
        itemId: 1n,
        oldOrderQty: 110,
        newBuyQty: 50,
        slipPrinted: false,
      });
      expect(plan.demandDropped).toBeNull();
      expect(plan.create).toBeNull();
    },
  );

  it('dòng SUBMITTED (phiếu đã in) giảm: báo reset kèm cờ slipPrinted', () => {
    const plan = planPurchaseRecompute([item(1, S.SUBMITTED, 100, 110)], 50);
    expect(plan.update?.clearOrderQty).toBe(true);
    expect(plan.orderQtyReset?.slipPrinted).toBe(true);
  });

  it('dòng NEW nằm trong đơn đặt hàng nháp giảm: phiếu coi như đã in -> slipPrinted (13/11/2026)', () => {
    const plan = planPurchaseRecompute(
      [{ ...item(1, S.NEW, 100, 110), inSupplierOrder: true }],
      50,
    );
    expect(plan.orderQtyReset?.slipPrinted).toBe(true);
  });

  it('toRecomputeItem: có supplierOrderId thì inSupplierOrder = true', () => {
    expect(toRecomputeItem({ id: 1n, supplierOrderId: 9n }).inSupplierOrder).toBe(true);
    expect(toRecomputeItem({ id: 1n, supplierOrderId: null }).inSupplierOrder).toBe(false);
  });

  it('nhu cầu TĂNG: giữ orderQty, không báo', () => {
    const plan = planPurchaseRecompute([item(1, S.NEW, 100, 110)], 130);
    expect(plan.update).toEqual({
      itemId: 1n,
      buyQty: 130,
      clearOrderQty: false,
      toPurchased: false,
    });
    expect(plan.orderQtyReset).toBeNull();
  });

  it('nhu cầu giữ nguyên: giữ orderQty', () => {
    const plan = planPurchaseRecompute([item(1, S.QUOTING, 100, 110)], 100);
    expect(plan.update?.clearOrderQty).toBe(false);
  });

  it('dòng không có orderQty mà giảm: chỉ ghi buyQty, không báo reset', () => {
    const plan = planPurchaseRecompute([item(1, S.NEW, 100)], 50);
    expect(plan.update).toEqual({
      itemId: 1n,
      buyQty: 50,
      clearOrderQty: false,
      toPurchased: false,
    });
    expect(plan.orderQtyReset).toBeNull();
  });

  it('giảm về 0: NEW -> PURCHASED, xoá orderQty nhưng không báo reset; QUOTING không đổi trạng thái', () => {
    const a = planPurchaseRecompute([item(1, S.NEW, 100, 110)], 0);
    expect(a.update).toEqual({ itemId: 1n, buyQty: 0, clearOrderQty: true, toPurchased: true });
    expect(a.orderQtyReset).toBeNull();
    const b = planPurchaseRecompute([item(1, S.QUOTING, 100, 110)], 0);
    expect(b.update?.toPurchased).toBe(false);
  });

  describe('có dòng PURCHASING (đã ký)', () => {
    it('giảm dưới số đã ký: không sửa dòng ký, báo demandDropped (lỗi b)', () => {
      const plan = planPurchaseRecompute([item(1, S.PURCHASING, 100, 120, 20)], 60);
      // còn chờ về = 120 - 20 = 100 > 60
      expect(plan.update).toBeNull();
      expect(plan.create).toBeNull();
      expect(plan.demandDropped).toEqual({ neededQty: 80, signedQty: 120 });
    });

    it('người mua làm tròn lên lúc ký (cần 406, ký mua 450), tính lại vẫn cần 406: KHÔNG báo nhu cầu giảm, không mua thêm', () => {
      const plan = planPurchaseRecompute([item(1, S.PURCHASING, 406, 450, 0)], 406);
      expect(plan.demandDropped).toBeNull();
      expect(plan.create).toBeNull();
      expect(plan.update).toBeNull();
    });

    it('làm tròn lên lúc ký, nhu cầu thật giảm (406 -> 300): báo, số đã ký báo theo số thực mua 450', () => {
      const plan = planPurchaseRecompute([item(1, S.PURCHASING, 406, 450, 0)], 300);
      expect(plan.demandDropped).toEqual({ neededQty: 300, signedQty: 450 });
    });

    it('tăng: phần thêm vào dòng NEW mới', () => {
      const plan = planPurchaseRecompute([item(1, S.PURCHASING, 100, null, 0)], 130);
      expect(plan.create).toEqual({ buyQty: 30, toPurchased: false });
      expect(plan.update).toBeNull();
      expect(plan.demandDropped).toBeNull();
    });

    it('tăng: dùng lại dòng chưa ký cùng khoá, giữ orderQty khi số phần thêm không giảm', () => {
      const plan = planPurchaseRecompute([item(1, S.PURCHASING, 100), item(2, S.NEW, 20, 25)], 130);
      expect(plan.update).toEqual({
        itemId: 2n,
        buyQty: 30,
        clearOrderQty: false,
        toPurchased: false,
      });
      expect(plan.create).toBeNull();
    });

    it('hàng đã nhận một phần được trừ khỏi phần chờ về', () => {
      const plan = planPurchaseRecompute([item(1, S.PURCHASING, 100, null, 40)], 90);
      // còn chờ về 60, cần thêm 30
      expect(plan.create).toEqual({ buyQty: 30, toPurchased: false });
    });

    it('dòng chưa ký có orderQty, phần thêm giảm: xoá orderQty + báo reset, vẫn báo dropped nếu dưới số ký', () => {
      const plan = planPurchaseRecompute([item(1, S.PURCHASING, 100), item(2, S.NEW, 50, 60)], 120);
      expect(plan.update).toEqual({
        itemId: 2n,
        buyQty: 20,
        clearOrderQty: true,
        toPurchased: false,
      });
      expect(plan.orderQtyReset?.newBuyQty).toBe(20);
      expect(plan.demandDropped).toBeNull();
    });

    it('giảm dưới số ký, còn dòng NEW: dòng NEW về 0 -> PURCHASED, dòng ký giữ nguyên', () => {
      const plan = planPurchaseRecompute([item(1, S.PURCHASING, 100), item(2, S.NEW, 20)], 60);
      expect(plan.update).toEqual({
        itemId: 2n,
        buyQty: 0,
        clearOrderQty: false,
        toPurchased: true,
      });
      expect(plan.demandDropped).toEqual({ neededQty: 60, signedQty: 100 });
    });
  });

  describe('dòng PURCHASED', () => {
    // Rà soát 14/11 MH2: số mới truyền vào ĐÃ trừ hàng đã nhận (còn trong kho hoặc đã xuất cho PI) - không trừ receivedQty lần nữa.
    it('chỉ có dòng PURCHASED: nhu cầu 100 -> 130, đã nhận đủ 100 -> số mới 30 -> tách dòng NEW 30', () => {
      const plan = planPurchaseRecompute([item(1, S.PURCHASED, 100, null, 100)], 30);
      expect(plan.create).toEqual({ buyQty: 30, toPurchased: false });
      expect(plan.update).toBeNull();
    });

    it('chỉ có dòng PURCHASED, không thiếu (số mới 0): không làm gì', () => {
      const plan = planPurchaseRecompute([item(1, S.PURCHASED, 100, null, 100)], 0);
      expect(plan.create).toBeNull();
      expect(plan.update).toBeNull();
    });

    it('số mới đã trừ hàng đã nhận: KHÔNG trừ receivedQty lần nữa (trước đây 30 − 100 -> không mua, thiếu 30)', () => {
      const plan = planPurchaseRecompute([item(1, S.PURCHASED, 100, null, 100)], 30);
      expect(plan.create?.buyQty).toBe(30);
    });

    it('2 dòng đã đóng (đóng thiếu + đặt lại): mua đúng số còn thiếu, không mua trùng phần dòng sau đã nhận', () => {
      const plan = planPurchaseRecompute(
        [item(1, S.PURCHASED, 100, null, 60), item(2, S.PURCHASED, 40, null, 40)],
        10,
      );
      expect(plan.create).toEqual({ buyQty: 10, toPurchased: false });
    });

    it('có cả PURCHASED và NEW: ghi số mới vào dòng NEW', () => {
      const plan = planPurchaseRecompute(
        [item(1, S.PURCHASED, 100, null, 100), item(2, S.NEW, 30)],
        25,
      );
      expect(plan.update).toEqual({
        itemId: 2n,
        buyQty: 25,
        clearOrderQty: false,
        toPurchased: false,
      });
    });
  });
});

describe('eventFromPlan / toRecomputeItem', () => {
  it('plan không có sự kiện -> sự kiện rỗng của vật tư (để đóng "nhu cầu giảm" cũ)', () => {
    const ev = eventFromPlan(5n, planPurchaseRecompute([item(1, S.NEW, 10)], 8));
    expect(ev.materialId).toBe(5n);
    expect(ev.orderQtyReset).toBeFalsy();
    expect(ev.demandDropped).toBeFalsy();
  });
  it('plan có reset -> gói theo vật tư', () => {
    const ev = eventFromPlan(5n, planPurchaseRecompute([item(1, S.NEW, 10, 12)], 8));
    expect(ev?.materialId).toBe(5n);
    expect(ev?.orderQtyReset?.oldOrderQty).toBe(12);
  });
  it('đổi Decimal sang số', () => {
    const r = toRecomputeItem({
      id: 1n,
      status: S.NEW,
      buyQty: { toNumber: () => 4.5 },
      orderQty: null,
      receivedQty: { toNumber: () => 1 },
    });
    expect(r).toEqual({
      id: 1n,
      status: S.NEW,
      buyQty: 4.5,
      orderQty: null,
      receivedQty: 1,
      inSupplierOrder: false,
    });
  });
});

// Huỷ lệnh theo SKU - đợt 1 (23/11/2026, nghiệp vụ câu 3).
describe('planSignedLowering / lowerSignedOnDrop', () => {
  // D9 (26/12/2026): phần một dòng nhận vượt số cần cũng đang giữ cho lệnh.
  it.each([
    { need: 100, left: 20 },
    { need: 90, left: 10 },
  ])('dòng 1 nhận 80 / cần 50, lệnh cần $need: dòng 2 hạ còn $left', ({ need, left }) => {
    const first = item(1, S.PURCHASING, 50, 100, 80);
    expect(planSignedLowering([first, item(2, S.PURCHASING, 50)], need)).toEqual([
      { itemId: 2n, buyQty: left, orderQty: 50 },
    ]);
    expect(planSignedLowering([first, item(2, S.PURCHASING, left, 50)], need)).toEqual([]);
  });

  // Vòng 2 (26/12/2026): dòng 1 là cây khác cỡ, đang về 10; dòng 2 cần 5 đặt 20. Lệnh cần 15 là đã đủ, không nâng thêm.
  it.each([
    { covered: 15, raised: null },
    { covered: 18, raised: 8 },
    { covered: 40, raised: 20 },
  ])('chỉ nâng dòng 2, cần $covered: dòng 1 vẫn tính là đang về', ({ covered, raised }) => {
    const lines = [item(1, S.PURCHASING, 10), item(2, S.PURCHASING, 5, 20)];
    expect(planSignedRaising(lines, covered, (i) => i.id === 2n)).toEqual(
      raised == null ? [] : [{ itemId: 2n, buyQty: raised, orderQty: null }],
    );
  });

  it('mặc định (không cờ) KHÔNG hạ dòng đã ký', () => {
    const plan = planPurchaseRecompute([item(1, S.PURCHASING, 100, null, 20)], 30);
    expect(plan.demandDropped).toEqual({ neededQty: 50, signedQty: 100 });
    expect(plan.signedLower).toEqual([]);
  });

  it('có cờ: hạ số cần về nhu cầu mới, orderQty trống thì ghi bằng số cũ (giữ số đã ký NCC)', () => {
    const plan = planPurchaseRecompute([item(1, S.PURCHASING, 100, null, 20)], 30, {
      lowerSignedOnDrop: true,
    });
    // cần = 30 còn phải mua + 20 đã nhận = 50
    expect(plan.signedLower).toEqual([{ itemId: 1n, buyQty: 50, orderQty: 100 }]);
  });

  it('orderQty đã có (người mua làm tròn) thì không ghi lại orderQty', () => {
    expect(planSignedLowering([item(1, S.PURCHASING, 406, 450, 0)], 300)).toEqual([
      { itemId: 1n, buyQty: 300, orderQty: null },
    ]);
  });

  it('số mua cũ nhỏ hơn số cần lúc ký (95 < 102): ghi lại số thực đặt 102, không tụt về 95', () => {
    expect(planSignedLowering([item(1, S.PURCHASING, 102, 95, 0)], 101.5)).toEqual([
      { itemId: 1n, buyQty: 101.5, orderQty: 102 },
    ]);
    expect(planSignedLowering([item(1, S.PURCHASING, 102, 95, 98)], 60)).toEqual([
      { itemId: 1n, buyQty: 98, orderQty: 102 },
    ]);
  });

  it('nhiều dòng đã ký: hạ dòng mới ký trước, không xuống dưới số đã nhận', () => {
    const rows = [item(1, S.PURCHASING, 60, null, 50), item(2, S.PURCHASING, 40, null, 10)];
    // cần cũ 100, cần mới 55 -> muốn bớt 45: dòng 2 bớt 30 (xuống bằng đã nhận 10), dòng 1 bớt 10 (xuống bằng đã nhận 50); 5 còn lại không bớt được
    expect(planSignedLowering(rows, 55)).toEqual([
      { itemId: 2n, buyQty: 10, orderQty: 40 },
      { itemId: 1n, buyQty: 50, orderQty: 60 },
    ]);
  });

  it('nhu cầu không giảm thì không hạ gì', () => {
    expect(planSignedLowering([item(1, S.PURCHASING, 100, null, 0)], 100)).toEqual([]);
    expect(planSignedLowering([item(1, S.PURCHASING, 100, null, 0)], 120)).toEqual([]);
  });

  it('"Thay phiếu": chỉ hạ dòng của đơn đang sửa; tin tính mọi dòng còn đang ký, ghi xong mới trừ dòng về nháp', () => {
    const rows = [item(1, S.PURCHASING, 60), item(2, S.PURCHASING, 40)];
    const revise1 = { reopenItemIds: [1n] };
    const plan = planPurchaseRecompute(rows, 70, revise1);
    expect(plan.signedLower).toEqual([{ itemId: 1n, buyQty: 30, orderQty: 60, basis: 'part' }]);
    expect(plan.demandDropped).toEqual({ neededQty: 70, signedQty: 100 });
    // Dòng ở đơn khác (40) nhiều hơn nhu cầu 25: dòng 1 về 0.
    const more = planPurchaseRecompute(rows, 25, revise1);
    expect(more.signedLower).toEqual([{ itemId: 1n, buyQty: 0, orderQty: 60, basis: 'part' }]);
    expect(more.demandDropped).toMatchObject({ neededQty: 25, signedQty: 100 });
  });

  it('"Thay phiếu": số cần tính lại cả khi tăng, tối đa bằng số đã ký; phần hơn thành dòng mới', () => {
    const revise = { reopenItemIds: [1n] };
    const du = [item(1, S.PURCHASING, 50, 100)];
    const vua = planPurchaseRecompute(du, 90, revise);
    expect(vua.signedLower).toEqual([{ itemId: 1n, buyQty: 90, orderQty: null, basis: 'all' }]);
    expect(vua.create).toBeNull();
    const vuot = planPurchaseRecompute(du, 130, revise);
    expect(vuot.signedLower).toEqual([{ itemId: 1n, buyQty: 100, orderQty: null, basis: 'part' }]);
    expect(vuot.create).toEqual({ buyQty: 30, toPurchased: false });
    // Có dòng chưa ký: phần hơn dồn vào dòng đó, nhu cầu giảm thì dòng đó hạ trước.
    const them = planPurchaseRecompute([...du, item(2, S.NEW, 10)], 130, revise);
    expect([them.update?.buyQty, them.create]).toEqual([30, null]);
    const giam = planPurchaseRecompute([item(1, S.PURCHASING, 50), item(2, S.NEW, 10)], 50, revise);
    expect(giam.signedLower).toEqual([]);
    expect(giam.update).toMatchObject({ itemId: 2n, buyQty: 0, toPurchased: true });
  });

  it('"Thay phiếu": trừ phần mua dư đang chờ về ở đơn khác và ghi phần đó là số cần của đơn kia; dòng vừa nhận hàng xen giữa thì để nguyên', () => {
    const rows = [item(1, S.PURCHASING, 100), item(2, S.PURCHASING, 0, 60)];
    expect(planPurchaseRecompute(rows, 100, { reopenItemIds: [1n] }).signedLower).toEqual([
      { itemId: 2n, buyQty: 60, orderQty: null },
      { itemId: 1n, buyQty: 40, orderQty: 100, basis: 'part' },
    ]);
    const nhan = [item(1, S.PURCHASING, 100, null, 30)];
    const plan = planPurchaseRecompute(nhan, 20, { reopenItemIds: [1n] });
    expect(plan.signedLower).toEqual([]);
    expect(plan.demandDropped).toEqual({ neededQty: 50, signedQty: 100 });
  });

  it('"Thay phiếu" hàng đếm: phần hơn chỉ là lố < 0,001 thì không tách dòng mới (đặt ra là thừa 1 cái)', () => {
    const plan = planPurchaseRecompute([item(1, S.PURCHASING, 1.8337, 2)], 2.0004, {
      countable: true,
      reopenItemIds: [1n],
    });
    expect(plan.create).toBeNull();
    expect(plan.signedLower).toMatchObject([{ itemId: 1n, buyQty: 2 }]);
  });

  it('dòng cần 0 còn số mua đã ký (sau Thay phiếu): lượt tính sau đóng dòng thì bỏ số đó, không báo nhập lại', () => {
    const plan = planPurchaseRecompute([item(1, S.NEW, 0, 100)], 0);
    expect(plan.update).toMatchObject({ buyQty: 0, toPurchased: true, clearOrderQty: true });
    expect(plan.orderQtyReset).toBeNull();
  });

  it('"Thay phiếu" vật tư mua nguyên cây: hạ về số nguyên (dòng sắp đặt lại), không về 89,4', () => {
    const plan = planPurchaseRecompute([item(1, S.PURCHASING, 100)], 89.4, {
      wholeUnits: true,
      reopenItemIds: [1n],
    });
    expect(plan.signedLower).toEqual([{ itemId: 1n, buyQty: 90, orderQty: 100, basis: 'all' }]);
  });

  it('lowerOnly (mọi SKU còn lại đã Kết thúc): chỉ hạ, không tạo dòng, không tăng số', () => {
    const lowerOnly = { lowerSignedOnDrop: true, lowerOnly: true };
    expect(planPurchaseRecompute([], 40, lowerOnly).create).toBeNull();
    expect(planPurchaseRecompute([item(1, S.PURCHASED, 10)], 40, lowerOnly).create).toBeNull();
    const signed = planPurchaseRecompute([item(1, S.PURCHASING, 100)], 130, lowerOnly);
    expect(signed.create).toBeNull();
    expect(signed.signedLower).toEqual([]);
    expect(planPurchaseRecompute([item(1, S.NEW, 5)], 40, lowerOnly).update?.buyQty ?? 5).toBe(5);
    expect(planPurchaseRecompute([item(1, S.NEW, 80)], 50, lowerOnly).update?.buyQty).toBe(50);
  });

  it('đã nhận đủ thì không hạ được (về tồn chung ngay lúc nhận)', () => {
    expect(planSignedLowering([item(1, S.PURCHASING, 100, null, 100)], 0)).toEqual([]);
  });
});

describe('emitPurchaseRecomputeNotifications - đóng "nhu cầu giảm" cũ', () => {
  const mk = () => {
    const notifications = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolveByDedupeKey: jest.fn().mockResolvedValue(undefined),
      updateOpenContent: jest.fn().mockResolvedValue(true),
    };
    const prisma = {
      productionInvoice: { findUnique: jest.fn().mockResolvedValue({ code: 'PI-1' }) },
      material: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ code: 'VT', name: 'Nệm', unit: 'cai', buyerId: null }),
      },
      // Thông báo "nhu cầu giảm" đang mở của lệnh 7: vật tư 5.
      notification: {
        findMany: jest.fn().mockResolvedValue([{ dedupeKey: 'PURCHASE_DEMAND_DROPPED:7:5' }]),
      },
      // Dòng chưa ký còn phải mua của lệnh.
      purchaseProposalItem: { findMany: jest.fn().mockResolvedValue([]) },
    };
    return { notifications, prisma };
  };
  const run = (
    m: ReturnType<typeof mk>,
    events: Parameters<typeof emitPurchaseRecomputeNotifications>[3],
  ) =>
    emitPurchaseRecomputeNotifications(
      m.prisma as unknown as PrismaServiceType,
      m.notifications as unknown as NotificationsService,
      7n,
      events,
    );

  it('không còn demandDropped -> đóng đúng khoá (lệnh, vật tư) đang mở, đọc 1 lần cho cả lệnh', async () => {
    const m = mk();
    await run(m, [{ materialId: 5n }, { materialId: 6n }]);
    expect(m.prisma.notification.findMany).toHaveBeenCalledTimes(1);
    expect(m.prisma.notification.findMany).toHaveBeenCalledWith({
      where: {
        OR: [
          {
            type: 'PURCHASE_DEMAND_DROPPED',
            dedupeKey: { startsWith: 'PURCHASE_DEMAND_DROPPED:7:' },
          },
        ],
        recipients: { some: { resolvedAt: null } },
      },
      select: { dedupeKey: true, data: true },
    });
    // Vật tư 6 không có thông báo mở -> không gọi đóng.
    expect(m.notifications.resolveByDedupeKey).toHaveBeenCalledTimes(1);
    expect(m.notifications.resolveByDedupeKey).toHaveBeenCalledWith(
      'PURCHASE_DEMAND_DROPPED',
      'PURCHASE_DEMAND_DROPPED:7:5',
    );
  });

  describe('dòng đã ký đã bị hạ số cần (huỷ SKU) mà NCC vẫn giao thừa', () => {
    const mkOpen = (data: object) => {
      const m = mk();
      m.prisma.notification.findMany.mockResolvedValue([
        { dedupeKey: 'PURCHASE_DEMAND_DROPPED:7:5', data },
      ]);
      return m;
    };
    const ev = (
      line: PurchaseRecomputeItem,
      need: number,
      opts: Parameters<typeof planPurchaseRecompute>[2] & { spec?: string } = {},
    ) => ({ ...eventFromPlan(5n, planPurchaseRecompute([line], need, opts)), spec: opts.spec });
    const numbers = (p: Record<string, unknown>) => [p.materialName, p.neededQty, p.signedQty];
    const sentNumbers = (m: ReturnType<typeof mk>) =>
      (m.notifications.emit.mock.calls as [string, { params: Record<string, unknown> }][]).map(
        ([, { params }]) => numbers(params),
      );
    /** Tin đang mở được sửa số, không bật lại "chưa đọc". */
    const fixedNumbers = (m: ReturnType<typeof mk>) => {
      expect(m.notifications.emit).not.toHaveBeenCalled();
      return (
        m.notifications.updateOpenContent.mock.calls as [string, string, Record<string, unknown>][]
      ).map(([, , params]) => numbers(params));
    };

    it('nhu cầu không đổi: giữ tin, không gửi lại; nhu cầu tăng quá số ghi trong tin: đóng', async () => {
      const m = mkOpen({ neededQty: 300, signedQty: 450 });
      await run(m, [ev(item(1, S.PURCHASING, 300, 450), 300)]);
      expect(m.notifications.resolveByDedupeKey).not.toHaveBeenCalled();
      expect(m.notifications.emit).not.toHaveBeenCalled();
      await run(m, [ev(item(1, S.PURCHASING, 300, 450), 406)]);
      expect(m.notifications.resolveByDedupeKey).toHaveBeenCalledTimes(1);
    });

    it('nhận một phần, quá số còn cần, NCC còn giao tiếp: vẫn giữ tin', async () => {
      const m = mkOpen({ neededQty: 5, signedQty: 10 });
      await run(m, [ev(item(1, S.PURCHASING, 5, 10, 6), 0)]);
      expect(m.notifications.resolveByDedupeKey).not.toHaveBeenCalled();
      expect(m.notifications.emit).not.toHaveBeenCalled();
    });

    it('nệm nhiều quy cách: so theo từng quy cách; quy cách cần lại đủ thì rút khỏi tin', async () => {
      const a = (need: number) => ev(item(1, S.PURCHASING, 5, 10), need, { spec: 'A' });
      const b = ev(item(2, S.PURCHASING, 8, 10), 8, { spec: 'B' });
      // Chỉ A giảm; B mua tròn lên, chưa bao giờ giảm.
      const dropA = { spec: 'A', neededQty: 5, signedQty: 10 };
      const dropB = { spec: 'B', neededQty: 8, signedQty: 10 };
      const chiA = mkOpen({ neededQty: 5, signedQty: 10, drops: [dropA] });
      await run(chiA, [a(5), b]);
      expect(chiA.notifications.resolveByDedupeKey).not.toHaveBeenCalled();
      expect(chiA.notifications.emit).not.toHaveBeenCalled();
      // Cả 2 cùng giảm, rồi A cần lại đủ 10.
      const caHai = mkOpen({ neededQty: 13, signedQty: 20, drops: [dropA, dropB] });
      await run(caHai, [a(10), b]);
      expect(caHai.notifications.resolveByDedupeKey).not.toHaveBeenCalled();
      expect(fixedNumbers(caHai)).toEqual([['Nệm (quy cách B)', 8, 10]]);
      // Số cần chuyển từ quy cách này sang quy cách kia, tổng không đổi: vẫn phải ghi lại.
      const doi = mkOpen({ neededQty: 13, signedQty: 20, drops: [dropA, dropB] });
      await run(doi, [
        ev(item(1, S.PURCHASING, 10), 8, { spec: 'A' }),
        ev(item(2, S.PURCHASING, 10), 5, { spec: 'B' }),
      ]);
      expect(sentNumbers(doi)).toEqual([
        ['Nệm (quy cách A: cần 8, đã ký 10; quy cách B: cần 5, đã ký 10)', 13, 20],
      ]);
    });

    it('mua nguyên cây: số trong tin làm tròn lên, lượt sau không đổi thì không ghi lại số lẻ', async () => {
      const m = mkOpen({ neededQty: 90, signedQty: 100 });
      await run(m, [ev(item(1, S.PURCHASING, 89.4, 100), 89.4, { wholeUnits: true })]);
      expect(fixedNumbers(m)).toEqual([]);
      expect(m.notifications.resolveByDedupeKey).not.toHaveBeenCalled();
    });

    it('giao vật tư cho người mua khác: số không đổi vẫn gửi để người mới nhận tin', async () => {
      const m = mkOpen({ neededQty: 5, signedQty: 10, buyerIds: ['cu'] });
      m.prisma.material.findUnique.mockResolvedValue({ name: 'Nệm', buyerId: 'moi' });
      await run(m, [ev(item(1, S.PURCHASING, 5, 10), 5)]);
      expect(sentNumbers(m)).toEqual([['Nệm', 5, 10]]);
    });

    it('nhu cầu nhích lên mà NCC vẫn giao thừa: sửa số, giữ tin; về lại số cần lúc ký thì đóng', async () => {
      const notice = { neededQty: 60, signedQty: 100 };
      const open = () =>
        mkOpen({ ...notice, drops: [{ ...notice, lines: [{ id: '1', need: 90 }] }] });
      const line = item(1, S.PURCHASING, 60, 100);
      const nhich = open();
      await run(nhich, [ev(line, 61)]);
      expect(nhich.notifications.resolveByDedupeKey).not.toHaveBeenCalled();
      expect(fixedNumbers(nhich)).toEqual([['Nệm', 61, 100]]);
      // Lúc ký cần 90, mua tròn 100: cần lại 90 thì phần dư 10 là do người mua, không phải nhu cầu giảm.
      const du = open();
      await run(du, [ev(line, 90)]);
      expect(du.notifications.resolveByDedupeKey).toHaveBeenCalledTimes(1);
    });

    it('huỷ SKU hạ số cần của dòng đã ký rồi nhu cầu giảm tiếp: tin vẫn nhớ số cần lúc ký', async () => {
      const notice = { neededQty: 60, signedQty: 100 };
      const m = mkOpen({ ...notice, drops: [{ ...notice, lines: [{ id: '1', need: 90 }] }] });
      await run(m, [ev(item(1, S.PURCHASING, 60, 100), 40)]);
      const [[, sent]] = m.notifications.emit.mock.calls as [
        string,
        { params: { drops: object[] } },
      ][];
      expect(sent.params.drops).toEqual([
        { spec: undefined, neededQty: 40, signedQty: 100, lines: [{ id: '1', need: 90 }] },
      ]);
    });

    it('nhu cầu tăng làm 2 lần, lần đầu đã nâng số cần của dòng đã ký: về đúng tổng lúc ký thì vẫn đóng', async () => {
      const notice = { neededQty: 50, signedQty: 200 };
      const lines = [
        { id: '1', need: 20 },
        { id: '2', need: 100 },
      ];
      const signed = [item(1, S.PURCHASING, 80, 100), item(2, S.PURCHASING, 30, 100)];
      const tang = mkOpen({ ...notice, drops: [{ ...notice, lines }] });
      await run(tang, [eventFromPlan(5n, planPurchaseRecompute(signed, 110))]);
      const [[, , saved]] = tang.notifications.updateOpenContent.mock.calls as [
        string,
        string,
        { drops: object[] },
      ][];
      expect(saved.drops).toEqual([expect.objectContaining({ neededQty: 110, lines })]);
      const du = mkOpen({ ...notice, drops: [{ ...notice, lines }] });
      await run(du, [eventFromPlan(5n, planPurchaseRecompute(signed, 120))]);
      expect(du.notifications.resolveByDedupeKey).toHaveBeenCalledTimes(1);
    });

    it('1 đơn nhận đủ rời nhóm đã ký, phần thừa không tăng: chỉ sửa số, không bật lại chưa đọc', async () => {
      const m = mkOpen({ neededQty: 150, signedQty: 200 });
      await run(m, [ev(item(2, S.PURCHASING, 100), 50)]);
      expect(fixedNumbers(m)).toEqual([['Nệm', 50, 100]]);
    });

    it('nhu cầu giảm thêm: gửi lại để người mua thấy', async () => {
      const m = mkOpen({ neededQty: 5, signedQty: 10 });
      await run(m, [ev(item(1, S.PURCHASING, 5, 10), 3)]);
      expect(sentNumbers(m)).toEqual([['Nệm', 3, 10]]);
    });

    it('lượt tính của "Thay phiếu": dòng sắp mở lại vẫn đang ký nên tin tính cả nó - ghi lỗi thì tin vẫn đúng', async () => {
      const two = [item(1, S.PURCHASING, 100), item(2, S.PURCHASING, 100)];
      const m = mkOpen({ neededQty: 50, signedQty: 200 });
      await run(m, [eventFromPlan(5n, planPurchaseRecompute(two, 110, { reopenItemIds: [1n] }))]);
      expect(m.notifications.resolveByDedupeKey).not.toHaveBeenCalled();
      expect(fixedNumbers(m)).toEqual([['Nệm', 110, 200]]);
    });

    describe('dòng vào / rời nhóm đã ký', () => {
      /** Dòng mua đọc lại từ DB. */
      const row = (
        id: number,
        qty: number,
        opts: { spec?: string; status?: S; received?: number; order?: number } = {},
      ) => ({
        id: BigInt(id),
        materialId: 5n,
        spec: opts.spec ?? null,
        status: opts.status ?? S.PURCHASING,
        buyQty: new Prisma.Decimal(qty),
        orderQty: opts.order == null ? null : new Prisma.Decimal(opts.order),
        receivedQty: new Prisma.Decimal(opts.received ?? 0),
      });
      const drop = (neededQty: number, signedQty: number, ...lines: [number, number][]) => ({
        neededQty,
        signedQty,
        drops: [
          {
            neededQty,
            signedQty,
            lines: lines.map(([id, need]) => ({ id: String(id), need })),
          },
        ],
      });
      const refreshOn = async (m: ReturnType<typeof mk>, rows: object[]) => {
        m.prisma.purchaseProposalItem.findMany.mockResolvedValue(rows);
        await refreshDemandDropNotices(
          m.prisma as unknown as PrismaServiceType,
          m.notifications as unknown as NotificationsService,
          7n,
          [5n, 6n],
        );
        return m;
      };
      const refresh = (rows: object[], data: object) => refreshOn(mkOpen(data), rows);
      const savedDrops = (m: ReturnType<typeof mk>) =>
        (
          m.notifications.updateOpenContent.mock.calls as [string, string, { drops: object[] }][]
        )[0][2].drops;
      const full = (id: number, qty: number, received = qty) =>
        row(id, qty, { status: S.PURCHASED, received });

      it('1 phiếu nhận làm đủ 2 dòng: trừ hàng của cả 2, dòng thứ 3 còn thừa thì giữ tin; gọi lại không trừ tiếp', async () => {
        const rows = [full(1, 40), full(2, 20), row(3, 10, { order: 30 })];
        const m = await refresh(rows, drop(70, 90, [1, 40], [2, 20], [3, 30]));
        expect(m.notifications.resolveByDedupeKey).not.toHaveBeenCalled();
        expect(fixedNumbers(m)).toEqual([['Nệm', 10, 30]]);
        const [saved] = savedDrops(m);
        expect(saved).toMatchObject({ lines: [{ id: '3', need: 30 }] });
        const lai = await refresh(rows, { neededQty: 10, signedQty: 30, drops: [saved] });
        expect(fixedNumbers(lai)).toEqual([]);
        expect(lai.notifications.resolveByDedupeKey).not.toHaveBeenCalled();
      });

      it('lượt tính lại chen vào trước khi xét tin: hàng đã nhận không bị trừ 2 lần', async () => {
        const m = await refresh([full(1, 60), row(2, 40)], drop(20, 40, [2, 40]));
        expect(fixedNumbers(m)).toEqual([]);
        expect(m.notifications.resolveByDedupeKey).not.toHaveBeenCalled();
      });

      it('1 đơn nhận đủ rồi nhu cầu về đúng lúc ký: phần dư chỉ là mua tròn thì đóng tin', async () => {
        const conB = row(2, 40, { order: 50 });
        const m = await refresh([full(1, 60), conB], drop(90, 110, [1, 60], [2, 40]));
        expect(fixedNumbers(m)).toEqual([['Nệm', 30, 50]]);
        const sau = mkOpen({ neededQty: 30, signedQty: 50, drops: savedDrops(m) });
        await run(sau, [ev(item(2, S.PURCHASING, 40, 50), 40)]);
        expect(sau.notifications.resolveByDedupeKey).toHaveBeenCalledTimes(1);
      });

      it('ký lại đơn: dòng vừa ký vào tin với số cần hiện tại, dòng cũ giữ số cần lúc ký', async () => {
        const rows = [row(1, 0, { order: 60 }), row(2, 26, { order: 40 })];
        const m = await refresh(rows, drop(26, 40, [2, 40]));
        // Phần thừa tăng 14 -> 74 nên gửi lại.
        expect(sentNumbers(m)).toEqual([['Nệm', 26, 100]]);
        const [[, sent]] = m.notifications.emit.mock.calls as [
          string,
          { params: { drops: object[] } },
        ][];
        expect(sent.params.drops).toMatchObject([
          {
            lines: [
              { id: '1', need: 0 },
              { id: '2', need: 40 },
            ],
          },
        ]);
      });

      it('đọc cả dòng ghi trong tin lẫn dòng đang ký của lệnh, bỏ dòng mua chung của xưởng', async () => {
        const m = await refresh([], drop(5, 10, [9, 10]));
        expect(m.prisma.purchaseProposalItem.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: {
              OR: [
                { id: { in: [9n] } },
                {
                  materialId: { in: [5n] },
                  sharedPool: false,
                  proposal: { productionInvoiceId: 7n },
                  status: S.PURCHASING,
                },
              ],
            },
          }),
        );
        expect(m.notifications.resolveByDedupeKey).toHaveBeenCalledTimes(1);
      });

      it('còn thừa thì ghi số mới, vừa đủ hoặc hết dòng thì đóng; nệm xét riêng từng quy cách', async () => {
        const du = await refresh([row(1, 100)], drop(100, 150, [1, 100], [2, 50]));
        expect(du.notifications.resolveByDedupeKey.mock.calls).toEqual([
          ['PURCHASE_DEMAND_DROPPED', 'PURCHASE_DEMAND_DROPPED:7:5'],
        ]);
        const thua = await refresh([row(1, 100)], drop(60, 150, [1, 100], [2, 50]));
        expect(thua.notifications.resolveByDedupeKey).not.toHaveBeenCalled();
        expect(fixedNumbers(thua)).toEqual([['Nệm', 60, 100]]);
        const het = await refresh([], drop(0, 150, [1, 150]));
        expect(het.notifications.resolveByDedupeKey).toHaveBeenCalledTimes(1);
        const nem = await refresh([row(2, 10, { spec: 'B' }), row(3, 30, { spec: 'C' })], {
          neededQty: 13,
          signedQty: 20,
          drops: [
            { spec: 'A', neededQty: 5, signedQty: 10, lines: [{ id: '1', need: 10 }] },
            { spec: 'B', neededQty: 8, signedQty: 10, lines: [{ id: '2', need: 10 }] },
          ],
        });
        expect(fixedNumbers(nem)).toEqual([['Nệm (quy cách B)', 8, 10]]);
      });

      it('nhu cầu đã đủ số cần lúc ký của các dòng còn lại, phần dư chỉ là mua tròn: đóng', async () => {
        const B = row(2, 50, { order: 100 });
        const m = await refresh([full(1, 100, 85), B], drop(140, 200, [1, 100], [2, 50]));
        expect(m.notifications.resolveByDedupeKey).toHaveBeenCalledTimes(1);
        // Dòng 1 đã nhận 60, quá số cần lúc ký 40: lệnh chỉ còn thiếu 6 mà NCC còn giao 48 nên vẫn phải báo.
        const vuot = await refresh(
          [row(1, 40, { order: 100, received: 60 }), row(2, 10, { received: 2 })],
          drop(68, 110, [1, 40], [2, 10]),
        );
        expect(vuot.notifications.resolveByDedupeKey).not.toHaveBeenCalled();
        // Hết thiếu rồi thì hàng đang về đều thừa: còn phải làm việc với NCC.
        const het = await refresh([row(2, 0, { order: 60 })], drop(0, 60, [2, 0]));
        expect(het.notifications.resolveByDedupeKey).not.toHaveBeenCalled();
      });

      it('tin gửi trước 25/12 chỉ có tổng, không biết gồm dòng nào: để nguyên tới lượt tính lại, hết dòng đang ký mới đóng', async () => {
        const cu = { neededQty: 120, signedQty: 200 };
        const con = await refresh([row(2, 100, { spec: '1m6' })], cu);
        expect(con.notifications.resolveByDedupeKey).not.toHaveBeenCalled();
        expect(con.notifications.emit).not.toHaveBeenCalled();
        expect(con.notifications.updateOpenContent).not.toHaveBeenCalled();
        const het = await refresh([full(1, 100), full(2, 100)], cu);
        expect(het.notifications.resolveByDedupeKey).toHaveBeenCalledTimes(1);
      });

      it('tin vừa bị lượt khác đóng trong lúc đang xét: không mở lại', async () => {
        const m = mkOpen(drop(60, 120, [1, 20], [2, 100]));
        m.notifications.updateOpenContent.mockResolvedValue(false);
        await refreshOn(m, [full(1, 20), row(2, 100)]);
        expect(m.notifications.emit).not.toHaveBeenCalled();
        const tang = mkOpen(drop(26, 40, [2, 40]));
        tang.notifications.updateOpenContent.mockResolvedValue(false);
        await refreshOn(tang, [row(1, 0, { order: 60 }), row(2, 26, { order: 40 })]);
        expect(tang.notifications.emit).not.toHaveBeenCalled();
      });
    });
  });

  it('cùng vật tư, quy cách này còn đủ mà quy cách kia giảm: không đóng tin "nhu cầu giảm" rồi báo lại', async () => {
    const m = mk();
    await run(m, [
      { materialId: 5n, spec: 'B' },
      { materialId: 5n, spec: 'A', demandDropped: { neededQty: 0, signedQty: 60 } },
    ]);
    expect(m.notifications.resolveByDedupeKey).not.toHaveBeenCalled();
    expect(m.notifications.emit).toHaveBeenCalledTimes(1);
  });

  it('2 quy cách cùng giảm dưới số đã ký: gộp 1 tin nêu cả 2, tin sau không đè tin trước', async () => {
    const m = mk();
    await run(m, [
      {
        materialId: 5n,
        spec: 'B',
        demandDropped: { neededQty: 40, signedQty: 100 },
      },
      { materialId: 6n, demandDropped: { neededQty: 1, signedQty: 9 } },
      { materialId: 5n, spec: 'A', demandDropped: { neededQty: 0, signedQty: 60 } },
    ]);
    const sent = (
      m.notifications.emit.mock.calls as [string, { params: Record<string, unknown> }][]
    ).map(([, { params: p }]) => [p.materialName, p.neededQty, p.signedQty]);
    expect(sent).toEqual([
      ['Nệm (quy cách B: cần 40, đã ký 100; quy cách A: cần 0, đã ký 60)', 40, 160],
      ['Nệm', 1, 9],
    ]);
  });

  it('không còn phải mua (needQty 0) -> đóng tin "nhập lại số mua"; còn phải mua thì để nguyên', async () => {
    const m = mk();
    m.prisma.notification.findMany.mockResolvedValue([
      { dedupeKey: 'PURCHASE_ORDER_QTY_RESET:7:5' },
      { dedupeKey: 'PURCHASE_ORDER_QTY_RESET:7:6' },
    ]);
    await run(m, [
      { materialId: 5n, needQty: 0 },
      { materialId: 6n, needQty: 20 },
    ]);
    expect(m.prisma.notification.findMany).toHaveBeenCalledTimes(1);
    expect(m.notifications.resolveByDedupeKey.mock.calls).toEqual([
      ['PURCHASE_ORDER_QTY_RESET', 'PURCHASE_ORDER_QTY_RESET:7:5'],
    ]);
  });

  it('needQty 0 nhưng vật tư còn dòng khác chưa ký (quy cách nệm khác, tồn chung), hoặc đọc dòng lỗi: giữ tin "nhập lại số mua"', async () => {
    const m = mk();
    m.prisma.notification.findMany.mockResolvedValue([
      { dedupeKey: 'PURCHASE_ORDER_QTY_RESET:7:5' },
    ]);
    const lines = m.prisma.purchaseProposalItem.findMany;
    lines.mockResolvedValueOnce([{ materialId: 5n }]).mockRejectedValueOnce(new Error('db'));
    for (let i = 0; i < 2; i++) await run(m, [{ materialId: 5n, needQty: 0 }]);
    expect(lines).toHaveBeenCalledTimes(2);
    expect(m.notifications.resolveByDedupeKey).not.toHaveBeenCalled();
  });

  it('lệnh không có "nhu cầu giảm" nào đang mở -> không gọi đóng', async () => {
    const m = mk();
    m.prisma.notification.findMany.mockResolvedValue([]);
    await run(m, [{ materialId: 5n }, { materialId: 6n }]);
    expect(m.notifications.resolveByDedupeKey).not.toHaveBeenCalled();
  });

  it('mọi vật tư trong lượt đều đang giảm, số không đổi: không gửi lại', async () => {
    const m = mk();
    m.prisma.notification.findMany.mockResolvedValue([
      { dedupeKey: 'PURCHASE_DEMAND_DROPPED:7:5', data: { neededQty: 2, signedQty: 5 } },
    ]);
    await run(m, [{ materialId: 5n, demandDropped: { neededQty: 2, signedQty: 5 } }]);
    expect(m.notifications.emit).not.toHaveBeenCalled();
    expect(m.notifications.updateOpenContent).not.toHaveBeenCalled();
  });

  it('lỗi khi đọc thông báo mở không làm hỏng việc chính, vẫn phát thông báo khác', async () => {
    const m = mk();
    m.prisma.notification.findMany.mockRejectedValue(new Error('db'));
    await expect(
      run(m, [
        { materialId: 5n },
        { materialId: 6n, demandDropped: { neededQty: 2, signedQty: 5 } },
      ]),
    ).resolves.toBeUndefined();
    expect(m.notifications.resolveByDedupeKey).not.toHaveBeenCalled();
    expect(m.notifications.emit).toHaveBeenCalledTimes(1);
  });

  it('còn demandDropped -> phát thông báo, không đóng', async () => {
    const m = mk();
    await run(m, [{ materialId: 5n, demandDropped: { neededQty: 2, signedQty: 5 } }]);
    expect(m.notifications.emit).toHaveBeenCalledTimes(1);
    expect(m.notifications.resolveByDedupeKey).not.toHaveBeenCalled();
  });

  it('lỗi khi đóng không làm hỏng việc chính', async () => {
    const m = mk();
    m.notifications.resolveByDedupeKey.mockRejectedValue(new Error('db'));
    await expect(run(m, [{ materialId: 5n }])).resolves.toBeUndefined();
  });
});

describe('hàng đang về được tính cho lệnh thì số cần của dòng đã ký ghi cả phần đó (25/12/2026)', () => {
  /** Số cần của từng dòng sau lượt tính. */
  const after = (
    lines: PurchaseRecomputeItem[],
    need: number,
    opts: Parameters<typeof planPurchaseRecompute>[2] = {},
  ) => {
    const plan = planPurchaseRecompute(lines, need, opts);
    const writes = [
      ...plan.signedLower,
      ...plan.otherUpdates,
      ...(plan.update ? [plan.update] : []),
    ];
    expect(plan.create).toBeNull();
    return lines.map((l) => writes.find((x) => x.itemId === l.id)?.buyQty ?? l.buyQty);
  };

  it('huỷ SKU rồi Thay phiếu đơn A: đơn B gánh 25 thì ghi cần 25, không để cần 0', () => {
    const lines = [item(1, S.PURCHASING, 25, 60), item(2, S.PURCHASING, 0, 40)];
    expect(after(lines, 25, { reopenItemIds: [1n] })).toEqual([0, 25]);
  });

  it('dòng A chờ duyệt bị đóng vì đơn B đang về đủ: cũng ghi sang đơn B', () => {
    expect(after([item(1, S.NEW, 25), item(2, S.PURCHASING, 0, 40)], 25)).toEqual([0, 25]);
  });

  it('nhu cầu tăng trong phạm vi phần đặt dư: nâng dòng ký trước, không quá số đã đặt', () => {
    const lines = [item(1, S.PURCHASING, 50, 60), item(2, S.PURCHASING, 10, 40)];
    expect(after(lines, 85)).toEqual([60, 25]);
  });

  it('dòng đã nhận quá số cần: phần nhận dư đã vào tồn, ghi thêm trên số đã nhận', () => {
    expect(after([item(1, S.PURCHASING, 0, 40, 10)], 25)).toEqual([35]);
  });

  it.each([
    {
      name: 'mua tròn lên, nhu cầu không đổi',
      lines: [item(1, S.PURCHASING, 406, 450)],
      need: 406,
    },
    { name: 'lệch phần lố quy đổi', lines: [item(1, S.PURCHASING, 10, 11)], need: 10.0005 },
    { name: 'nhu cầu giảm', lines: [item(1, S.PURCHASING, 60, 100)], need: 40 },
  ])('$name: dòng đã ký giữ nguyên', ({ lines, need }) => {
    expect(planPurchaseRecompute(lines, need).signedLower).toEqual([]);
  });

  it('số phải mua đã làm tròn lên, nhận số lẻ: phần làm tròn không phải là lệnh cần thêm', () => {
    const lines = [item(1, S.PURCHASING, 100, 105, 40.27)];
    expect(planPurchaseRecompute(lines, 60, { shortQty: 59.73 }).signedLower).toEqual([]);
  });

  it('lệnh đã Kết thúc (chỉ hạ): không nâng', () => {
    const plan = planPurchaseRecompute([item(1, S.PURCHASING, 0, 40)], 25, { lowerOnly: true });
    expect(plan.signedLower).toEqual([]);
  });
});
