import { computeSteelNetRequirement, SteelNetRequirementInput } from './steel-net-requirement.util';

const calc = (over: Partial<SteelNetRequirementInput>) =>
  computeSteelNetRequirement({
    gross: 0,
    issued: 0,
    held: 0,
    onOrder: 0,
    onOrderNeed: 0,
    freeAvailable: 0,
    ...over,
  });

describe('computeSteelNetRequirement', () => {
  it('A1: đã xuất 40 từ tồn, tồn tự do còn 60 -> lấy 60, không mua', () => {
    const r = calc({ gross: 100, issued: 40, freeAvailable: 60 });
    expect(r).toMatchObject({ takeFromFree: 60, toBuy: 0, overIssued: 0, remainingNeed: 60 });
  });

  it('A2: đã xuất 30, đang về 70 -> không mua thêm, không báo nhu cầu giảm', () => {
    const r = calc({ gross: 100, issued: 30, onOrder: 70, onOrderNeed: 70 });
    expect(r).toMatchObject({ netBeforeFree: 0, takeFromFree: 0, toBuy: 0, demandDropped: false });
  });

  it('B1: hàng về đủ 100 đang giữ, nhu cầu lên 120, tồn tự do 0 -> mua 20', () => {
    const r = calc({ gross: 120, held: 100 });
    expect(r).toMatchObject({ takeFromFree: 0, toBuy: 20 });
  });

  it('B2: nhận vượt 110 đang giữ, nhu cầu 120 -> mua 10', () => {
    const r = calc({ gross: 120, held: 110 });
    expect(r.toBuy).toBe(10);
  });

  it('thiếu 20 mà tồn tự do chỉ còn 10 -> lấy 10, mua 10', () => {
    const r = calc({ gross: 120, held: 100, freeAvailable: 10 });
    expect(r).toMatchObject({ netBeforeFree: 20, takeFromFree: 10, toBuy: 10 });
  });

  it('nhận dở: giữ 150, đang về 19, nhu cầu 169 -> không mua, không báo nhu cầu giảm', () => {
    const r = calc({ gross: 169, held: 150, onOrder: 19, onOrderNeed: 19 });
    expect(r).toMatchObject({ toBuy: 0, demandDropped: false });
  });

  it('xuất dư: nhu cầu 50, đã xuất 60 -> không mua, dư 10', () => {
    const r = calc({ gross: 50, issued: 60, freeAvailable: 40 });
    expect(r).toMatchObject({ takeFromFree: 0, toBuy: 0, overIssued: 10, remainingNeed: 0 });
  });

  it('tồn tự do âm / lẻ không làm số lấy âm', () => {
    expect(calc({ gross: 10, freeAvailable: -5 })).toMatchObject({ takeFromFree: 0, toBuy: 10 });
  });

  it('nhu cầu còn lại thấp hơn số cần lúc ký của dòng đang về -> demandDropped', () => {
    const r = calc({ gross: 50, held: 40, onOrder: 60, onOrderNeed: 60 });
    expect(r).toMatchObject({ remainingNeed: 10, toBuy: 0, demandDropped: true });
  });

  it('người mua làm tròn lên (cần 58, mua 60) -> không báo nhu cầu giảm', () => {
    const r = calc({ gross: 58, onOrder: 60, onOrderNeed: 58 });
    expect(r.demandDropped).toBe(false);
  });

  it('không có dòng đang về -> không bao giờ báo nhu cầu giảm', () => {
    expect(calc({ gross: 5, held: 5, onOrderNeed: 100 }).demandDropped).toBe(false);
  });

  describe('luồng huỷ (useFreeBeforeOnOrder): tồn tự do trước, dòng đang về sau', () => {
    it('Q3: nhu cầu còn 30, tồn tự do 40, đang về 40 -> lấy 30 từ tồn, không mua, không giữ đơn đang về', () => {
      const r = calc({
        gross: 50,
        held: 20,
        onOrder: 40,
        onOrderNeed: 40,
        freeAvailable: 40,
        useFreeBeforeOnOrder: true,
      });
      expect(r).toMatchObject({ takeFromFree: 30, toBuy: 0, onOrderKept: 0 });
    });

    it('tồn tự do chỉ phủ một phần: phần còn lại giữ trên đơn đang về, không mua mới', () => {
      const r = calc({
        gross: 50,
        held: 20,
        onOrder: 40,
        onOrderNeed: 40,
        freeAvailable: 10,
        useFreeBeforeOnOrder: true,
      });
      expect(r).toMatchObject({ takeFromFree: 10, toBuy: 0, onOrderKept: 20 });
    });

    it('đơn đang về không đủ phủ phần còn lại -> mua thêm', () => {
      const r = calc({
        gross: 100,
        onOrder: 10,
        onOrderNeed: 10,
        freeAvailable: 20,
        useFreeBeforeOnOrder: true,
      });
      expect(r).toMatchObject({ takeFromFree: 20, toBuy: 70, onOrderKept: 10 });
    });

    it('luồng thường giữ nguyên: đang về trước, tồn tự do sau', () => {
      const r = calc({ gross: 50, held: 20, onOrder: 40, onOrderNeed: 40, freeAvailable: 40 });
      expect(r).toMatchObject({ takeFromFree: 0, toBuy: 0, onOrderKept: 40 });
    });

    it('QA vòng 2 (Q4): tin "nhu cầu giảm" tính sau khi đã dùng tồn tự do - khớp số hạ trên dòng đã ký', () => {
      // Ký 100 chưa về, kho có 40 tự do, huỷ SKU còn cần 50: lấy 40 từ tồn, dòng đã ký chỉ còn cần 10.
      const r = calc({
        gross: 50,
        onOrder: 100,
        onOrderNeed: 100,
        freeAvailable: 40,
        useFreeBeforeOnOrder: true,
      });
      expect(r).toMatchObject({
        takeFromFree: 40,
        onOrderKept: 10,
        needFromOrders: 10,
        demandDropped: true,
      });
    });

    it('luồng huỷ: tồn tự do phủ phần giảm nhưng phần còn lại vẫn >= số cần lúc ký -> không báo', () => {
      const r = calc({
        gross: 60,
        onOrder: 20,
        onOrderNeed: 20,
        freeAvailable: 30,
        useFreeBeforeOnOrder: true,
      });
      expect(r).toMatchObject({ needFromOrders: 30, onOrderKept: 20, demandDropped: false });
    });
  });
});
