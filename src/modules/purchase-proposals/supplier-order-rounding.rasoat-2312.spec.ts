import { groupKeyOf, planOrderRounding, RoundingLine } from './supplier-order-rounding.util';

// Rà soát 23/12 - lỗi 1 (khoá nhóm thêm kho nhận) và lỗi 4 (bỏ phần lố nhỏ khi làm tròn mua).
type KeyInput = Parameters<typeof groupKeyOf>[0];

describe('rà soát 23/12 lỗi 1 - groupKeyOf theo kho nhận', () => {
  const base = { spec: null, stockLengthMm: null, material: { code: 'BI', spec: null } };

  it('lỗi 1: cùng vật tư, khác kho nhận (TP1 / TP2) -> khoá khác nhau', () => {
    const tp1 = { ...base, warehouseCode: 'TP1' } as KeyInput;
    const tp2 = { ...base, warehouseCode: 'TP2' } as KeyInput;
    expect(groupKeyOf(tp1)).not.toBe(groupKeyOf(tp2));
  });

  it('không hồi quy: không truyền kho (bản in) thì giữ khoá cũ "BI||"', () => {
    expect(groupKeyOf(base)).toBe('BI||');
  });

  it('không hồi quy: 2 nhóm khác kho, mỗi kho riêng đều có chênh -> 2 kế hoạch riêng', () => {
    const lines: RoundingLine[] = [
      { itemId: 400n, groupKey: 'BI||TP1', qty: 81.4, unsigned: true, roundUp: true },
      { itemId: 401n, groupKey: 'BI||TP2', qty: 2395.4, unsigned: true, roundUp: true },
    ];
    const plans = planOrderRounding(lines);
    expect(plans).toHaveLength(2);
    expect(plans[0]).toMatchObject({ delta: 0.6, carrierItemId: 400n, roundedTotal: 82 });
    expect(plans[1]).toMatchObject({ delta: 0.6, carrierItemId: 401n, roundedTotal: 2396 });
  });
});

describe('rà soát 23/12 lỗi 4 - planOrderRounding bỏ phần lố nhỏ', () => {
  const group = (qtys: number[]): RoundingLine[] =>
    qtys.map((q, i) => ({
      itemId: 400n + BigInt(i),
      groupKey: 'G',
      qty: q,
      unsigned: true,
      roundUp: true,
    }));

  it('lỗi 4: 3 dòng 0,6667 (tổng 2,0001) -> không có kế hoạch làm tròn', () => {
    expect(planOrderRounding(group([0.6667, 0.6667, 0.6667]))).toEqual([]);
  });

  it('không hồi quy: 3 x 0,3333 -> chênh 0,0001; 0,6667 x 3 + 0,5 -> chênh 0,4999; tổng 2,001 -> 3 chênh 0,999', () => {
    expect(planOrderRounding(group([0.3333, 0.3333, 0.3333]))[0]).toMatchObject({
      roundedTotal: 1,
      delta: 0.0001,
    });
    expect(planOrderRounding(group([0.6667, 0.6667, 0.6667, 0.5]))[0]).toMatchObject({
      roundedTotal: 3,
      delta: 0.4999,
    });
    expect(planOrderRounding(group([1, 1.001]))[0]).toMatchObject({
      roundedTotal: 3,
      delta: 0.999,
    });
  });

  it('không hồi quy: nhu cầu nhỏ 0,0009 một dòng vẫn lên 1', () => {
    expect(planOrderRounding(group([0.0009]))[0]).toMatchObject({ roundedTotal: 1 });
  });
});
