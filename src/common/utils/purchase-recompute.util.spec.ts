import { PurchaseProposalStatus as S } from '../../generated/prisma/client';
import { NotificationsService } from '../../modules/notifications/notifications.service';
import { PrismaServiceType } from '../../prisma/prisma.service';
import {
  PurchaseRecomputeItem,
  emitPurchaseRecomputeNotifications,
  eventFromPlan,
  planPurchaseRecompute,
  planSignedLowering,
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

  it('đã nhận đủ thì không hạ được (về tồn chung ngay lúc nhận)', () => {
    expect(planSignedLowering([item(1, S.PURCHASING, 100, null, 100)], 0)).toEqual([]);
  });
});

describe('emitPurchaseRecomputeNotifications - đóng "nhu cầu giảm" cũ', () => {
  const mk = () => {
    const notifications = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolveByDedupeKey: jest.fn().mockResolvedValue(undefined),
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
      select: { dedupeKey: true },
    });
    // Vật tư 6 không có thông báo mở -> không gọi đóng.
    expect(m.notifications.resolveByDedupeKey).toHaveBeenCalledTimes(1);
    expect(m.notifications.resolveByDedupeKey).toHaveBeenCalledWith(
      'PURCHASE_DEMAND_DROPPED',
      'PURCHASE_DEMAND_DROPPED:7:5',
    );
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
      { materialId: 5n, spec: 'B', demandDropped: { neededQty: 40, signedQty: 100 } },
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

  it('mọi sự kiện đều còn demandDropped -> không đọc thông báo mở', async () => {
    const m = mk();
    await run(m, [{ materialId: 5n, demandDropped: { neededQty: 2, signedQty: 5 } }]);
    expect(m.prisma.notification.findMany).not.toHaveBeenCalled();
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
