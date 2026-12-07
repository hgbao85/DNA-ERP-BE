import { PurchaseProposalStatus as S } from '../../generated/prisma/client';
import {
  PurchaseRecomputeItem,
  planPurchaseRecompute,
  planSignedLowering,
  toRecomputeItem,
} from './purchase-recompute.util';

/**
 * Lỗi C phần 1 - dòng mua TỒN CHUNG (`sharedPool = true`) nằm chung nhóm (PI, vật tư) với dòng theo lệnh:
 * các lượt tính THEO LỆNH (planPurchaseRecompute, pendingSigned, planSignedLowering) phải bỏ qua dòng tồn chung (contract "Mua gộp").
 */
type Item = PurchaseRecomputeItem & { sharedPool?: boolean };

const mk = (
  id: number,
  status: S,
  buyQty: number,
  sharedPool: boolean,
  orderQty: number | null = null,
  receivedQty = 0,
): Item => ({ id: BigInt(id), status, buyQty, orderQty, receivedQty, sharedPool });

describe('purchase-recompute.util - dòng tồn chung (QA lỗi C)', () => {
  it('AC8: tính lại theo lệnh chỉ ghi dòng theo lệnh, không ghi vào dòng tồn chung NEW', () => {
    // Dòng tồn chung id 1 (NEW 36) nằm trước dòng theo lệnh id 3 (NEW 4).
    const items: Item[] = [
      mk(1, S.NEW, 36, true),
      mk(2, S.PURCHASING, 36, true),
      mk(3, S.NEW, 4, false),
    ];
    const plan = planPurchaseRecompute(items, 5);
    expect(plan.update?.itemId).toBe(3n);
    expect(plan.update?.buyQty).toBe(5);
  });

  it('AC8: số đã ký (PURCHASING) của dòng tồn chung không được trừ vào nhu cầu theo lệnh (pendingSigned)', () => {
    const items: Item[] = [mk(1, S.PURCHASING, 36, true), mk(2, S.NEW, 4, false)];
    const plan = planPurchaseRecompute(items, 4);
    expect(plan.update?.itemId).toBe(2n);
    // Nếu cộng nhầm 36 đang về thì need = max(0, 4 - 36) = 0.
    expect(plan.update?.buyQty).toBe(4);
  });

  it('AC8: dòng tồn chung đã ký lớn hơn nhu cầu theo lệnh KHÔNG sinh báo "nhu cầu giảm"', () => {
    const items: Item[] = [mk(1, S.PURCHASING, 36, true), mk(2, S.NEW, 4, false)];
    expect(planPurchaseRecompute(items, 4).demandDropped).toBeNull();
  });

  it('AC8: nhóm chỉ có dòng tồn chung = như chưa có dòng theo lệnh -> tạo dòng NEW theo lệnh', () => {
    const items: Item[] = [mk(1, S.NEW, 36, true), mk(2, S.PURCHASING, 36, true)];
    const plan = planPurchaseRecompute(items, 4);
    expect(plan.create).toEqual({ buyQty: 4, toPurchased: false });
    expect(plan.update).toBeNull();
  });

  it('AC9: huỷ SKU (lowerSignedOnDrop) chỉ hạ dòng đã ký theo lệnh, dòng tồn chung đã ký giữ nguyên', () => {
    const items: Item[] = [mk(1, S.PURCHASING, 36, true), mk(2, S.PURCHASING, 10, false)];
    const plan = planPurchaseRecompute(items, 4, { lowerSignedOnDrop: true });
    expect(plan.signedLower.map((l) => l.itemId)).toEqual([2n]);
    expect(plan.signedLower[0]?.buyQty).toBe(4);
  });

  it('AC9: planSignedLowering không hạ dòng tồn chung đã ký', () => {
    const signed: Item[] = [mk(1, S.PURCHASING, 36, true), mk(2, S.PURCHASING, 10, false)];
    const lowered = planSignedLowering(signed, 4);
    expect(lowered.map((l) => l.itemId)).toEqual([2n]);
  });

  it('toRecomputeItem giữ cờ sharedPool của dòng để các hàm tính lại phân biệt được', () => {
    const row = { id: 7n, status: S.NEW, buyQty: 3, sharedPool: true };
    const out: Item = toRecomputeItem(row);
    expect(out.sharedPool).toBe(true);
  });
});
