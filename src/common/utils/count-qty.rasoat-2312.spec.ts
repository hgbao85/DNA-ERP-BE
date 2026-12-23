import { issueCapFromTotal } from './count-qty.util';

/**
 * Rà soát 23/12 vòng 2 - V2: trần xuất hàng đếm = roundUpQty(định mức) - đã xuất (kẹp >= 0), không áp dung sai lên phần đã xuất.
 * Chữ ký: issueCapFromTotal(required, issued, countable).
 */
describe('issueCapFromTotal - V2 trần xuất hàng đếm theo tổng định mức', () => {
  it('V2: định mức 2,0001 (nhiễu), chưa xuất -> 2', () => {
    expect(issueCapFromTotal(2.0001, 0, true)).toBe(2);
  });

  it('V2: định mức 2,0001, đã xuất 2 -> 0 (không treo "còn 1")', () => {
    expect(issueCapFromTotal(2.0001, 2, true)).toBe(0);
  });

  it('V2: định mức 0,24, chưa xuất -> 1', () => {
    expect(issueCapFromTotal(0.24, 0, true)).toBe(1);
  });

  it('V2: định mức 10,4, đã xuất 10 -> 1; đã xuất 11 -> 0', () => {
    expect(issueCapFromTotal(10.4, 10, true)).toBe(1);
    expect(issueCapFromTotal(10.4, 11, true)).toBe(0);
  });

  it('V2: đã xuất vượt trần (12 trên 10,4) -> kẹp 0, không âm', () => {
    expect(issueCapFromTotal(10.4, 12, true)).toBe(0);
  });

  it('V2: đã xuất lẻ (dữ liệu cũ) 0,5 trên định mức 2,5 -> 2 (theo giá trị Lead giao; xem báo cáo về lệch với công thức)', () => {
    expect(issueCapFromTotal(2.5, 0.5, true)).toBe(2);
  });

  it('V2: không đếm (Kg) 2,5, đã xuất 0,5 -> 2 giữ số lẻ như cũ', () => {
    expect(issueCapFromTotal(2.5, 0.5, false)).toBe(2);
    expect(issueCapFromTotal(0.24, 0, false)).toBe(0.24);
  });
});
