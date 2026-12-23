import { groupKeyOf, planOrderRounding } from './supplier-order-rounding.util';

/** Số lẻ hàng đếm - lỗi QA 22/12: quy cách '' và null phải cùng một nhóm khi gom làm tròn. */
describe('groupKeyOf / planOrderRounding - quy cách rỗng và null', () => {
  const material = { code: 'GIAY-A4', spec: null as string | null };

  it("dòng spec '' và dòng spec null (vật tư spec null) cùng vật tư -> cùng groupKey", () => {
    const withEmpty = groupKeyOf({ spec: '', stockLengthMm: null, material });
    const withNull = groupKeyOf({ spec: null, stockLengthMm: null, material });
    expect(withEmpty).toBe(withNull);
  });

  it("vật tư có quy cách: dòng spec '' và dòng spec null cùng rơi về quy cách vật tư -> cùng groupKey", () => {
    const m = { code: 'GIAY-A4', spec: '80gsm' };
    const withEmpty = groupKeyOf({ spec: '', stockLengthMm: null, material: m });
    const withNull = groupKeyOf({ spec: null, stockLengthMm: null, material: m });
    expect(withEmpty).toBe(withNull);
  });

  it("vật tư spec '' và vật tư spec null cũng cùng groupKey", () => {
    const a = groupKeyOf({ spec: null, stockLengthMm: null, material: { code: 'X', spec: '' } });
    const b = groupKeyOf({ spec: null, stockLengthMm: null, material: { code: 'X', spec: null } });
    expect(a).toBe(b);
  });

  it("0,4 (spec '') + 0,4 (spec null) cùng vật tư: làm tròn 1 lần, tổng 0,8 -> 1, chênh 0,2", () => {
    const keyA = groupKeyOf({ spec: '', stockLengthMm: null, material });
    const keyB = groupKeyOf({ spec: null, stockLengthMm: null, material });
    const plans = planOrderRounding([
      { itemId: 1n, groupKey: keyA, qty: 0.4, unsigned: true, roundUp: true },
      { itemId: 2n, groupKey: keyB, qty: 0.4, unsigned: true, roundUp: true },
    ]);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ total: 0.8, roundedTotal: 1, delta: 0.2, carrierItemId: 2n });
  });
});
