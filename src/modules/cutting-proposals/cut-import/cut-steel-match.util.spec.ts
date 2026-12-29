import { STEELS } from '../../../../test/fixtures/cut-grid.fixture';
import { erpSteelKey, fileSteelKey, matchSteel, steelLabel } from './cut-steel-match.util';

const ids = (list: { materialId: string }[]): string[] => list.map((s) => s.materialId).sort();

describe('fileSteelKey (luật 9)', () => {
  it.each([
    ['V15x0.6', 'V15', 6],
    ['v15X0,6', 'V15', 6],
    ['V16x0.8', 'V16', 8],
    ['V16', 'V16', null],
    ['H13x26x0.8', 'H13-26', 8],
    ['H25-50', 'H25-50', null],
    ['H50x25', 'H25-50', null],
    ['FI19', 'FI19', null],
    ['FI19x0.6', 'FI19', 6],
    // Hộp ghi theo tên bản vẽ (không chữ H) và tên trên bảng sắt của xưởng (chữ gia công đứng sau).
    ['15x35', 'H15-35', null],
    ['15x35x0.6', 'H15-35', 6],
    ['35x15x0.6', 'H15-35', 6],
    ['16x16x0.6', 'V16', 6],
    ['FI 10 đặc', 'FI10', null],
    ['V15 GẤP', 'V15', null],
    ['V15 HÔNG BÀN', 'V15', null],
    ['V15 MẶT BÀN', 'V15', null],
    ['H10-20 uốn', 'H10-20', null],
    ['V15x0.6 (2T)', 'V15', 6],
  ])('luật 9: "%s" ra khoá %s, zem %s', (text, key, zem) => {
    expect(fileSteelKey(text)).toEqual({ key, zem });
  });

  it.each(['', 'THÉP TẤM', 'V', 'H25', '15', 'LA20x3', 'V15A', 'V15x1.5A'])(
    'luật 9: "%s" không suy được thì null',
    (text) => {
      expect(fileSteelKey(text)).toBeNull();
    },
  );
});

describe('erpSteelKey (luật 9)', () => {
  it.each([
    ['Sắt vuông 6zem', '15', 'V15', 6],
    ['Sắt hộp 8zem', '26x13', 'H13-26', 8],
    ['Sắt phi 6zem', 'Ø19', 'FI19', 6],
    ['Sắt vuông', '15', 'V15', null],
  ])('luật 9: "%s" + "%s" ra %s, zem %s', (name, spec, key, zem) => {
    expect(erpSteelKey({ materialId: 'x', name, spec })).toEqual({ key, zem });
  });

  it.each([
    ['Sắt vuông 6zem', null],
    ['Ống nhựa', '15'],
  ])('luật 9: "%s" + %s không suy được thì null', (name, spec) => {
    expect(erpSteelKey({ materialId: 'x', name, spec })).toBeNull();
  });
});

describe('matchSteel', () => {
  it('mục 6.1: đủ độ dày và có đúng 1 mã', () => {
    const result = matchSteel('V15x0.6', STEELS);
    expect(ids(result.exact)).toEqual(['m15']);
    expect(ids(result.sameSize)).toEqual(['m15']);
  });

  it('mục 6.1: đúng độ dày trong cỡ có nhiều độ dày', () => {
    const result = matchSteel('V16x0.7', STEELS);
    expect(ids(result.exact)).toEqual(['m16b']);
    expect(ids(result.sameSize)).toEqual(['m16a', 'm16b', 'm16c']);
  });

  it('mục 6.1: V16 thiếu độ dày thì cùng cỡ có đủ 3 loại', () => {
    expect(ids(matchSteel('V16', STEELS).sameSize)).toEqual(['m16a', 'm16b', 'm16c']);
  });

  it('mục 6.1 / TC12: V16x0.8 không có mã, không tự ghép mã gần giống', () => {
    const result = matchSteel('V16x0.8', STEELS);
    expect(result.exact).toEqual([]);
    expect(ids(result.sameSize)).toEqual(['m16a', 'm16b', 'm16c']);
  });

  it('luật 9: H50-25 đảo cạnh vẫn ghép H25x50', () => {
    expect(ids(matchSteel('H50x25x0.8', STEELS).exact)).toEqual(['mh2']);
  });

  it('luật 9: FI19 ghép sắt phi, không lẫn sang vuông / hộp', () => {
    expect(ids(matchSteel('FI19x0.6', STEELS).exact)).toEqual(['mfi']);
  });

  it('cỡ ERP không có, hoặc chữ lạ: cả hai rỗng', () => {
    expect(matchSteel('V99', STEELS)).toEqual({ exact: [], sameSize: [] });
    expect(matchSteel('THÉP TẤM', STEELS)).toEqual({ exact: [], sameSize: [] });
    expect(matchSteel('V15x0.6', [])).toEqual({ exact: [], sameSize: [] });
  });
});

describe('steelLabel (luật 10)', () => {
  it('luật 10: "Sắt vuông 6zem · 15"', () => {
    expect(steelLabel(STEELS[0])).toBe('Sắt vuông 6zem · 15');
  });
});
