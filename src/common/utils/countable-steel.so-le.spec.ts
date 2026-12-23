import {
  DEFAULT_COUNTABLE_UNITS,
  isSteelBarMaterial,
  materialRoundsUp,
} from './countable-unit.util';

/** Số lẻ hàng đếm - lỗi QA 22/12: cờ "sắt cây" phải loại sắt tự tính và vật tư thành phẩm nhóm Sắt (chân nhôm). */
describe('isSteelBarMaterial - sắt cây', () => {
  it('nhóm STEEL_BAR + nhóm con SOFTWARE -> true', () => {
    expect(isSteelBarMaterial({ groupSystemKey: 'STEEL_BAR', steelSubGroup: 'SOFTWARE' })).toBe(
      true,
    );
  });

  it('nhóm STEEL_BAR + nhóm con null (dữ liệu cũ coi như SOFTWARE) -> true', () => {
    expect(isSteelBarMaterial({ groupSystemKey: 'STEEL_BAR', steelSubGroup: null })).toBe(true);
    expect(isSteelBarMaterial({ groupSystemKey: 'STEEL_BAR' })).toBe(true);
  });

  it('nhóm STEEL_BAR + SELF_CALC (sắt tự tính) -> false', () => {
    expect(isSteelBarMaterial({ groupSystemKey: 'STEEL_BAR', steelSubGroup: 'SELF_CALC' })).toBe(
      false,
    );
  });

  it('nhóm STEEL_BAR + nhóm con vật tư thành phẩm (FINISHED_COMPONENT) -> false', () => {
    expect(
      isSteelBarMaterial({ groupSystemKey: 'STEEL_BAR', steelSubGroup: 'FINISHED_COMPONENT' }),
    ).toBe(false);
  });

  it('nhóm khác (OTHER, null) -> false', () => {
    expect(isSteelBarMaterial({ groupSystemKey: 'OTHER', steelSubGroup: null })).toBe(false);
    expect(isSteelBarMaterial({ groupSystemKey: null })).toBe(false);
    expect(isSteelBarMaterial({})).toBe(false);
  });

  it('có stockLengthMm -> true bất kể nhóm', () => {
    expect(isSteelBarMaterial({ stockLengthMm: 6000 })).toBe(true);
    expect(
      isSteelBarMaterial({
        stockLengthMm: 6000,
        groupSystemKey: 'STEEL_BAR',
        steelSubGroup: 'SELF_CALC',
      }),
    ).toBe(true);
  });
});

describe('materialRoundsUp + isSteelBarMaterial - chân nhôm', () => {
  it('chân nhôm (STEEL_BAR, nhóm con thành phẩm, đơn vị Cái) -> làm tròn / bắt nguyên (true)', () => {
    const isSteelBar = isSteelBarMaterial({
      groupSystemKey: 'STEEL_BAR',
      steelSubGroup: 'FINISHED_COMPONENT',
    });
    expect(materialRoundsUp({ unit: 'Cái', isSteelBar }, DEFAULT_COUNTABLE_UNITS)).toBe(true);
  });

  it('sắt cây (STEEL_BAR + SOFTWARE, đơn vị Cây) -> false', () => {
    const isSteelBar = isSteelBarMaterial({ groupSystemKey: 'STEEL_BAR', steelSubGroup: null });
    expect(materialRoundsUp({ unit: 'Cây', isSteelBar }, DEFAULT_COUNTABLE_UNITS)).toBe(false);
  });
});
