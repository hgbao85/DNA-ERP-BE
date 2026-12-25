import { PurchaseProposalStatus } from '../../generated/prisma/client';
import { planPurchaseRecompute } from '../../common/utils/purchase-recompute.util';
import { nonSteelBuyQty } from './non-steel-demand.util';

/** 23/12/2026: tính lại số mua không đẻ dòng mua cho phần lố < 0,001 của hàng đếm (cần 2,0001, đã có 2). */
describe('Tính số mua - bỏ phần thiếu < 0,001 của hàng đếm', () => {
  const buy = (
    required: number,
    available: number,
    extra: Partial<Parameters<typeof nonSteelBuyQty>[0]> = {},
  ) =>
    nonSteelBuyQty({
      required,
      available,
      ownConsumedQty: 0,
      inTransitQty: 0,
      wastePct: 0,
      purchaseRoundUp: null,
      defaultRoundUp: false,
      countable: true,
      ...extra,
    });

  it('cần 2,0001 đã có 2 -> không mua, vẫn giữ chỗ 2', () => {
    expect(buy(2.0001, 2)).toEqual({ consumeQty: 2, buyQty: 0, shortQty: 0 });
  });

  it('phần đã xuất cho lệnh cũng tính là đã có', () => {
    expect(buy(2.0001, 0, { ownConsumedQty: 2 }).buyQty).toBe(0);
  });

  it('nhu cầu dưới 1: cần 0,6667 còn 0,6666 (3 lệnh chung 2 cái) -> không mua', () => {
    expect(buy(0.6667, 0.6666).buyQty).toBe(0);
  });

  it('ngưỡng: thiếu 0,0009 bỏ, thiếu 0,001 vẫn mua', () => {
    expect(buy(2.0009, 2).buyQty).toBe(0);
    expect(buy(2.001, 2).buyQty).toBe(0.001);
  });

  it('chưa có gì: nhu cầu nhỏ 0,0009 vẫn là nhu cầu thật; số lẻ từng lệnh giữ nguyên', () => {
    expect(buy(0.0009, 0).buyQty).toBe(0.0009);
    expect(buy(2.0001, 0).buyQty).toBe(2.0001);
  });

  it('hàng cân đo (kg, m) giữ nguyên như cũ', () => {
    expect(buy(2.0001, 2, { countable: false }).buyQty).toBe(0.0001);
  });

  it('vật tư bật "Làm tròn khi mua": 2,0001 -> mua 2 (không phải 3); đã có 2 -> 0; 2,5 -> 3', () => {
    const up = { purchaseRoundUp: true };
    expect(buy(2.0001, 0, up).buyQty).toBe(2);
    expect(buy(2.0001, 2, up).buyQty).toBe(0);
    expect(buy(2.5, 0, up).buyQty).toBe(3);
  });

  describe('planPurchaseRecompute với hàng đã ký chờ về', () => {
    const signed = {
      id: 1n,
      status: PurchaseProposalStatus.PURCHASING,
      buyQty: 2.5,
      orderQty: 3,
      receivedQty: 0,
    };

    it('đã ký 3, cần 3,0001 -> không tách thêm dòng', () => {
      expect(planPurchaseRecompute([signed], 3.0001, { countable: true }).create).toBeNull();
    });

    it('dòng NEW 0,0001 đẻ ra trước bản sửa -> tự đóng ở lần tính lại', () => {
      const tiny = { ...signed, id: 2n, status: PurchaseProposalStatus.NEW, buyQty: 0.0001 };
      const plan = planPurchaseRecompute([signed, { ...tiny, orderQty: null }], 3.0001, {
        countable: true,
      });
      expect(plan.update).toMatchObject({ itemId: 2n, buyQty: 0, toPurchased: true });
    });

    it('thiếu thật (3,5) vẫn tách dòng; hàng cân đo giữ như cũ', () => {
      expect(planPurchaseRecompute([signed], 3.5, { countable: true }).create?.buyQty).toBe(0.5);
      expect(planPurchaseRecompute([signed], 3.0001).create?.buyQty).toBeCloseTo(0.0001, 6);
    });
  });
});
