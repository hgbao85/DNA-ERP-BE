import {
  DEFAULT_COUNTABLE_UNITS,
  displayQty,
  isCountableUnit,
  isWholeQty,
  materialRoundsUp,
  normalizeCountableUnits,
  normalizeUnit,
  roundUpQty,
  shouldRoundUp,
} from './countable-unit.util';

const LIST = [...DEFAULT_COUNTABLE_UNITS];

describe('countable-unit.util (số lẻ hàng đếm, thiết kế 22/12)', () => {
  it('danh sách mặc định có đúng 19 đơn vị chốt, không có Kg / Mm / Mét / Lít', () => {
    expect(DEFAULT_COUNTABLE_UNITS).toHaveLength(19);
    expect(DEFAULT_COUNTABLE_UNITS).toEqual(
      expect.arrayContaining(['Cái', 'Tấm', 'Cuộn', 'Cây', 'Gói', 'Đoạn']),
    );
    for (const u of ['Kg', 'Mm', 'Mét', 'Lít']) {
      expect(DEFAULT_COUNTABLE_UNITS).not.toContain(u);
    }
  });

  describe('P0-AC1 isCountableUnit', () => {
    it.each([['Cái'], [' CÁI '], ['cái  '], ['Cái'.normalize('NFD')]])(
      'P0-AC1: %j khớp danh sách mặc định',
      (unit) => {
        expect(isCountableUnit(unit, LIST)).toBe(true);
      },
    );

    it.each([['Kg'], ['Mm'], ['Mét'], ['Lít'], ['Cai'], ['']])(
      'P0-AC1: %j KHÔNG khớp (so có dấu, đơn vị liên tục giữ lẻ)',
      (unit) => {
        expect(isCountableUnit(unit, LIST)).toBe(false);
      },
    );

    it('P0-AC1: danh sách rỗng thì mọi đơn vị đều false', () => {
      expect(isCountableUnit('Cái', [])).toBe(false);
      expect(isCountableUnit('Gói', [])).toBe(false);
    });
  });

  it('normalizeUnit: NFC + trim + gộp khoảng trắng + thường, giữ dấu', () => {
    expect(normalizeUnit('  CÁI  ')).toBe('cái');
    expect(normalizeUnit('Cái'.normalize('NFD'))).toBe('cái');
    expect(normalizeUnit('Cây')).not.toBe(normalizeUnit('Cay'));
    expect(normalizeUnit(null)).toBe('');
  });

  describe('normalizeCountableUnits', () => {
    it('bỏ rỗng, bỏ trùng không phân biệt hoa thường, giữ cách viết người nhập', () => {
      expect(normalizeCountableUnits(['Cái', 'cái ', 'Gói', ' '])).toEqual(['Cái', 'Gói']);
    });
    it('gộp khoảng trắng giữa chữ', () => {
      expect(normalizeCountableUnits(['Cặp   đôi'])).toEqual(['Cặp đôi']);
    });
  });

  describe('P0-AC2 shouldRoundUp (ô vật tư ghi đè danh sách)', () => {
    it.each([
      [null, 'Cái', true],
      [true, 'Cái', true],
      [false, 'Cái', false],
      [null, 'Kg', false],
      [true, 'Kg', true],
      [false, 'Kg', false],
      [undefined, 'Cái', true],
    ] as const)('purchaseRoundUp=%s, đơn vị %s thì %s', (flag, unit, expected) => {
      expect(shouldRoundUp(flag, unit, LIST)).toBe(expected);
    });
  });

  describe('P0-AC3 materialRoundsUp loại sắt', () => {
    it('dòng sắt (stockLengthMm != null, đơn vị "cây" nằm trong danh sách) trả false', () => {
      expect(materialRoundsUp({ unit: 'cây', stockLengthMm: 6000 }, LIST)).toBe(false);
    });
    it('sắt cây ô ghi đè true vẫn false (sắt không thuộc việc này)', () => {
      expect(
        materialRoundsUp({ unit: 'cây', purchaseRoundUp: true, stockLengthMm: 6000 }, LIST),
      ).toBe(false);
    });
    it('nhóm sắt cây (isSteelBar) trả false', () => {
      expect(materialRoundsUp({ unit: 'Cây', isSteelBar: true }, LIST)).toBe(false);
    });
    it('vật tư thường theo shouldRoundUp', () => {
      expect(materialRoundsUp({ unit: 'Cái', purchaseRoundUp: null }, LIST)).toBe(true);
      expect(materialRoundsUp({ unit: 'Cái', purchaseRoundUp: false }, LIST)).toBe(false);
      expect(materialRoundsUp({ unit: 'Kg', purchaseRoundUp: true }, LIST)).toBe(true);
      expect(materialRoundsUp({ unit: null }, LIST)).toBe(false);
    });
  });

  describe('P0-AC4 roundUpQty / displayQty / isWholeQty', () => {
    it.each([
      [1053.57, 1054],
      [3.00000001, 3],
      [0.24, 1],
      [10.4, 11],
      [0, 0],
    ])('roundUpQty(%s) = %s', (qty, expected) => {
      expect(roundUpQty(qty)).toBe(expected);
      expect(displayQty(qty, true)).toBe(expected);
    });

    it('roundUp=false giữ nguyên số lẻ', () => {
      expect(displayQty(1053.57, false)).toBe(1053.57);
    });

    it('isWholeQty theo round4', () => {
      expect(isWholeQty(3)).toBe(true);
      expect(isWholeQty(3.00000001)).toBe(true);
      expect(isWholeQty(3.5)).toBe(false);
      expect(isWholeQty(0.24)).toBe(false);
    });
  });
});
