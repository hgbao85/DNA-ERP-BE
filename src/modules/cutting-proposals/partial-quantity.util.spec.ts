import { BadRequestException } from '@nestjs/common';
import {
  isQuantityStale,
  parseWantedQuantities,
  partialQuantitiesOf,
} from './partial-quantity.util';

describe('partial-quantity.util (Tính cắt nháp đợt 4 - làm ít hơn số bộ)', () => {
  describe('parseWantedQuantities', () => {
    it('không gửi = rỗng (làm đủ như cũ)', () => {
      expect(parseWantedQuantities(undefined, [1n]).size).toBe(0);
      expect(parseWantedQuantities([], [1n]).size).toBe(0);
    });

    it('đọc số bộ theo id dòng', () => {
      const m = parseWantedQuantities(
        [
          { productionInvoiceItemId: '1', quantity: 4 },
          { productionInvoiceItemId: '2', quantity: 9 },
        ],
        [1n, 2n],
      );
      expect([...m]).toEqual([
        [1n, 4],
        [2n, 9],
      ]);
    });

    it('id không nằm trong lượt tính -> 400', () => {
      expect(() =>
        parseWantedQuantities([{ productionInvoiceItemId: '3', quantity: 1 }], [1n]),
      ).toThrow(BadRequestException);
    });

    it('gửi 2 lần cùng dòng -> 400', () => {
      expect(() =>
        parseWantedQuantities(
          [
            { productionInvoiceItemId: '1', quantity: 1 },
            { productionInvoiceItemId: '1', quantity: 2 },
          ],
          [1n],
        ),
      ).toThrow(/2 lần/);
    });
  });

  describe('partialQuantitiesOf', () => {
    it('đọc partialQuantities, bỏ giá trị hỏng', () => {
      const m = partialQuantitiesOf({
        solverMachine: 'laser',
        partialQuantities: { '20': 6, '21': 0, '22': 'x', '23': 2.5 },
      });
      expect([...m]).toEqual([['20', 6]]);
    });

    it('không có / sai kiểu -> rỗng', () => {
      expect(partialQuantitiesOf(null).size).toBe(0);
      expect(partialQuantitiesOf({}).size).toBe(0);
      expect(partialQuantitiesOf({ partialQuantities: [1, 2] }).size).toBe(0);
    });
  });

  describe('isQuantityStale', () => {
    it('làm đủ: lệch bất kỳ là lỗi thời', () => {
      expect(isQuantityStale(10, 10, false)).toBe(false);
      expect(isQuantityStale(12, 10, false)).toBe(true);
      expect(isQuantityStale(8, 10, false)).toBe(true);
    });

    it('làm ít hơn: chỉ lỗi thời khi dòng còn ít hơn phần đã tính', () => {
      expect(isQuantityStale(10, 6, true)).toBe(false);
      expect(isQuantityStale(6, 6, true)).toBe(false);
      expect(isQuantityStale(5, 6, true)).toBe(true);
    });
  });
});
