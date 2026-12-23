import { BadRequestException } from '@nestjs/common';
import { assertWholeQty, issueCap } from './count-qty.util';

// Nghiệp vụ 22/12: hàng đếm (cái, tấm, gói...) xuất tới ceil(phần còn lại), số xuất phải nguyên.
describe('count-qty.util (số lẻ hàng đếm - P3)', () => {
  describe('issueCap', () => {
    it('P3-AC6: hàng đếm còn 0,24 -> trần 1; còn 10,4 -> 11', () => {
      expect(issueCap(0.24, true)).toBe(1);
      expect(issueCap(10.4, true)).toBe(11);
    });

    it('hàng đếm: số đã nguyên giữ nguyên, 3,00000001 không bị đẩy lên 4 (round4 trước ceil)', () => {
      expect(issueCap(3, true)).toBe(3);
      expect(issueCap(3.00000001, true)).toBe(3);
    });

    it('ca biên: còn 0 hoặc âm -> 0 (không trần âm)', () => {
      expect(issueCap(0, true)).toBe(0);
      expect(issueCap(-0.5, true)).toBe(0);
    });

    it('không phải hàng đếm (kg / lít / m): giữ nguyên số lẻ', () => {
      expect(issueCap(0.24, false)).toBe(0.24);
      expect(issueCap(10.4, false)).toBe(10.4);
    });
  });

  describe('assertWholeQty', () => {
    it('P3-AC5: hàng đếm, số lẻ -> 400 tiếng Việt "phải là số nguyên"', () => {
      expect(() => assertWholeQty({ qty: 0.5, countable: true, label: 'TAM-01' })).toThrow(
        BadRequestException,
      );
      expect(() => assertWholeQty({ qty: 0.5, countable: true, label: 'TAM-01' })).toThrow(
        /phải là số nguyên/,
      );
    });

    it('câu lỗi nêu mã, đơn vị, số kiểu Việt (dấu phẩy); số nhận và số xuất có câu riêng', () => {
      expect(() =>
        assertWholeQty({ qty: 4.06, countable: true, label: 'TAM-01', unit: 'Tấm' }),
      ).toThrow('Vật tư TAM-01 tính theo Tấm, số xuất phải là số nguyên (đang nhập 4,06).');
      expect(() =>
        assertWholeQty({
          qty: 4.06,
          countable: true,
          label: 'TAM-01',
          unit: 'Tấm',
          kind: 'receipt',
        }),
      ).toThrow('số nhận phải là số nguyên (đang nhập 4,06)');
    });

    it('hàng đếm, số nguyên -> qua (kể cả 3,00004 làm tròn 4 số lẻ về 3)', () => {
      expect(() => assertWholeQty({ qty: 3, countable: true, label: 'TAM-01' })).not.toThrow();
      expect(() =>
        assertWholeQty({ qty: 3.00001, countable: true, label: 'TAM-01' }),
      ).not.toThrow();
    });

    it('không phải hàng đếm: số lẻ vẫn qua', () => {
      expect(() => assertWholeQty({ qty: 0.5, countable: false, label: 'DAY-01' })).not.toThrow();
    });
  });
});
