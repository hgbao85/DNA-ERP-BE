import { issueCap } from './count-qty.util';
import { displayQty, isWholeQty, roundUpQty } from './countable-unit.util';

// Rà soát 23/12 - lỗi 4: bỏ phần lố rất nhỏ (< 0,001) trên số nguyên dương trước khi làm tròn lên.
describe('rà soát 23/12 lỗi 4 - roundUpQty / displayQty / issueCap bỏ phần lố < 0,001', () => {
  it('lỗi 4: 3 lệnh 0,6667 cộng 2,0001 -> làm tròn lên ra 2 (không phải 3)', () => {
    expect(roundUpQty(0.6667 + 0.6667 + 0.6667)).toBe(2);
  });

  it.each([
    [2.0009, 2],
    [1.0005, 1],
    [5.0004, 5],
  ])('lỗi 4: roundUpQty(%p) = %p', (qty, expected) => {
    expect(roundUpQty(qty)).toBe(expected);
  });

  it('lỗi 4: displayQty(2.0001, true) = 2; không làm tròn thì giữ nguyên', () => {
    expect(displayQty(2.0001, true)).toBe(2);
    expect(displayQty(2.0001, false)).toBe(2.0001);
  });

  it('lỗi 4: issueCap(2.0001, countable) = 2', () => {
    expect(issueCap(2.0001, true)).toBe(2);
  });

  // Không hồi quy - xanh trên code hiện tại và sau khi sửa.
  it('không hồi quy: bẫy số thực - 2,001 / 1000,001 / 7,001 vẫn lên số nguyên kế (phần lố = 0,001 không bị bỏ)', () => {
    expect(roundUpQty(2.001)).toBe(3);
    expect(roundUpQty(1000.001)).toBe(1001);
    expect(roundUpQty(7.001)).toBe(8);
  });

  it('không hồi quy: nhu cầu nhỏ thật 0,0009 / 0,0001 vẫn ra 1; 0 ra 0; 1053,57 ra 1054; 0,24 ra 1', () => {
    expect(roundUpQty(0.0009)).toBe(1);
    expect(roundUpQty(0.0001)).toBe(1);
    expect(roundUpQty(0)).toBe(0);
    expect(roundUpQty(1053.57)).toBe(1054);
    expect(roundUpQty(3.00000001)).toBe(3);
    expect(roundUpQty(0.24)).toBe(1);
  });

  it('không hồi quy: issueCap giữ (0,0009 -> 1; hàng không đếm giữ lẻ; âm -> 0); isWholeQty(2,0001) vẫn false', () => {
    expect(issueCap(0.0009, true)).toBe(1);
    expect(issueCap(2.0001, false)).toBe(2.0001);
    expect(issueCap(-0.5, true)).toBe(0);
    expect(isWholeQty(2.0001)).toBe(false);
  });
});
