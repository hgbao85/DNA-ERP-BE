import { groupKeyOf, planOrderRounding } from './supplier-order-rounding.util';

type Line = Parameters<typeof planOrderRounding>[0][number];

const line = (overrides: Partial<Line> & Pick<Line, 'itemId'>): Line => ({
  groupKey: 'GIAY|A4|',
  qty: 1,
  unsigned: true,
  roundUp: true,
  ...overrides,
});

describe('planOrderRounding (P1: làm tròn gom đơn NCC, thiết kế 22/12)', () => {
  it('P1-AC1: 3 dòng Cái tổng 1.053,57 -> 1 chênh 0,43, tổng tròn 1.054, dòng mang chênh = id lớn nhất', () => {
    const plan = planOrderRounding([
      line({ itemId: 11n, qty: 500.1 }),
      line({ itemId: 9n, qty: 300.2 }),
      line({ itemId: 10n, qty: 253.27 }),
    ]);
    expect(plan).toEqual([
      { groupKey: 'GIAY|A4|', total: 1053.57, roundedTotal: 1054, delta: 0.43, carrierItemId: 11n },
    ]);
  });

  it('P1-AC1: id so theo số (10n lớn hơn 9n), không so theo chuỗi', () => {
    const plan = planOrderRounding([
      line({ itemId: 9n, qty: 0.4 }),
      line({ itemId: 10n, qty: 0.4 }),
      line({ itemId: 2n, qty: 0.4 }),
    ]);
    expect(plan).toHaveLength(1);
    expect(plan[0]).toMatchObject({ total: 1.2, roundedTotal: 2, delta: 0.8, carrierItemId: 10n });
  });

  it('P1-AC1: dòng đã ký tính vào tổng nhưng không bao giờ là dòng mang chênh', () => {
    const plan = planOrderRounding([
      line({ itemId: 50n, qty: 0.5, unsigned: false }),
      line({ itemId: 3n, qty: 0.2 }),
      line({ itemId: 4n, qty: 0.2 }),
    ]);
    expect(plan).toHaveLength(1);
    expect(plan[0]).toMatchObject({ total: 0.9, roundedTotal: 1, delta: 0.1, carrierItemId: 4n });
  });

  describe('P1-AC2: không sinh chênh', () => {
    it('nhóm đã nguyên (T = 6)', () => {
      expect(
        planOrderRounding([line({ itemId: 1n, qty: 2.5 }), line({ itemId: 2n, qty: 3.5 })]),
      ).toEqual([]);
    });

    it('T = 3,0000001 không bị đẩy lên 4 (round4 trước khi ceil)', () => {
      expect(
        planOrderRounding([line({ itemId: 1n, qty: 1.5 }), line({ itemId: 2n, qty: 1.5000001 })]),
      ).toEqual([]);
    });

    it('nhóm roundUp=false (Kg / Lít / m / mm / sắt / ô ghi đè false) giữ lẻ', () => {
      expect(
        planOrderRounding([
          line({ itemId: 1n, qty: 0.4, roundUp: false }),
          line({ itemId: 2n, qty: 0.4, roundUp: false }),
        ]),
      ).toEqual([]);
    });

    it('nhóm không có dòng chưa ký thì bỏ qua', () => {
      expect(
        planOrderRounding([
          line({ itemId: 1n, qty: 0.4, unsigned: false }),
          line({ itemId: 2n, qty: 0.4, unsigned: false }),
        ]),
      ).toEqual([]);
    });

    it('danh sách rỗng', () => {
      expect(planOrderRounding([])).toEqual([]);
    });
  });

  it('P1-AC2: 2 quy cách khác nhau cùng mã vật tư tính riêng từng nhóm, không gộp tròn chung', () => {
    const plan = planOrderRounding([
      line({ itemId: 1n, groupKey: 'GIAY|A4|', qty: 0.5 }),
      line({ itemId: 2n, groupKey: 'GIAY|A3|', qty: 0.5 }),
    ]);
    expect(plan).toHaveLength(2);
    expect(plan.map((p) => [p.groupKey, p.roundedTotal, p.delta, p.carrierItemId])).toEqual(
      expect.arrayContaining([
        ['GIAY|A4|', 1, 0.5, 1n],
        ['GIAY|A3|', 1, 0.5, 2n],
      ]),
    );
  });

  it('P1-AC2: nhóm roundUp lẫn nhóm giữ lẻ trong cùng đơn: chỉ nhóm roundUp có chênh', () => {
    const plan = planOrderRounding([
      line({ itemId: 1n, groupKey: 'KG|', qty: 12.4, roundUp: false }),
      line({ itemId: 2n, groupKey: 'CAI|', qty: 0.24 }),
    ]);
    expect(plan).toHaveLength(1);
    expect(plan[0]).toMatchObject({ groupKey: 'CAI|', delta: 0.76, carrierItemId: 2n });
  });

  it('P1-AC2: gọi 2 lần trên cùng đầu vào ra cùng kết quả, không đổi đầu vào', () => {
    const lines = [line({ itemId: 1n, qty: 0.4 }), line({ itemId: 2n, qty: 0.4 })];
    const snapshot = JSON.stringify(lines, (_k, v: unknown) =>
      typeof v === 'bigint' ? v.toString() : v,
    );
    const a = planOrderRounding(lines);
    const b = planOrderRounding(lines);
    expect(b).toEqual(a);
    expect(
      JSON.stringify(lines, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)),
    ).toBe(snapshot);
  });

  it('P1-AC8 (hàm thuần): sau khi chênh đã nằm trong qty dòng mang chênh thì chạy lại delta = 0, không nhân đôi', () => {
    const first = planOrderRounding([
      line({ itemId: 1n, qty: 0.4 }),
      line({ itemId: 2n, qty: 0.4 }),
      line({ itemId: 3n, qty: 0.4 }),
    ]);
    expect(first[0]).toMatchObject({ delta: 0.8, carrierItemId: 3n });
    const again = planOrderRounding([
      line({ itemId: 1n, qty: 0.4 }),
      line({ itemId: 2n, qty: 0.4 }),
      line({ itemId: 3n, qty: 1.2 }),
    ]);
    expect(again).toEqual([]);
  });
});

describe('groupKeyOf (khoá nhóm trùng khoá bản in: mã|quy cách|chiều dài)', () => {
  it('lấy quy cách của dòng, không có thì của vật tư; chiều dài rỗng khi null', () => {
    expect(
      groupKeyOf({ spec: 'A4', stockLengthMm: null, material: { code: 'GIAY', spec: 'A3' } }),
    ).toBe('GIAY|A4|');
    expect(
      groupKeyOf({ spec: null, stockLengthMm: null, material: { code: 'GIAY', spec: 'A3' } }),
    ).toBe('GIAY|A3|');
    expect(
      groupKeyOf({ spec: null, stockLengthMm: 6000, material: { code: 'SAT', spec: null } }),
    ).toBe('SAT||6000');
  });
});
