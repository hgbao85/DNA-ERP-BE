import { computeShortage, type ShortageDemand } from './materials-shortage.util';

const TODAY = '2026-12-03';
const END = '2026-12-17';

const demand = (o: Partial<ShortageDemand> & { piId: string }): ShortageDemand => ({
  lenhCode: `L-${o.piId}`,
  needDay: TODAY,
  qty: 10,
  orderedQty: 0,
  rankItemId: BigInt(o.piId.replace(/\D/g, '') || '1'),
  ...o,
});

const run = (onHand: number, demands: ShortageDemand[]) =>
  computeShortage({ today: TODAY, horizonEnd: END, onHand, demands });

describe('computeShortage', () => {
  it('đủ tồn: không thiếu, firstShortDay null', () => {
    const r = run(50, [demand({ piId: '1', needDay: '2026-12-05', qty: 20 })]);
    expect(r.firstShortDay).toBeNull();
    expect(r.shortQty).toBe(0);
    expect(r.timeline).toEqual([{ day: '2026-12-05', demand: 20, supply: 0, balance: 30 }]);
    expect(r.lenhs[0]).toMatchObject({ needQty: 20, shortQty: 0 });
  });

  it('luỹ kế: lệnh sau làm hết hàng, ngày thiếu đầu tiên và thiếu lớn nhất', () => {
    const r = run(25, [
      demand({ piId: '1', needDay: '2026-12-05', qty: 20 }),
      demand({ piId: '2', needDay: '2026-12-08', qty: 20 }),
      demand({ piId: '3', needDay: '2026-12-10', qty: 10 }),
    ]);
    expect(r.firstShortDay).toBe('2026-12-08');
    expect(r.shortQty).toBe(25);
    expect(r.timeline.map((t) => t.balance)).toEqual([5, -15, -25]);
    expect(r.lenhs.map((l) => l.shortQty)).toEqual([0, 15, 10]);
  });

  it('lệnh cần sớm được hàng trước dù khai báo sau (chống dùng mất phần của lệnh khác)', () => {
    const r = run(20, [
      demand({ piId: '2', lenhCode: 'B', needDay: '2026-12-10', qty: 20 }),
      demand({ piId: '1', lenhCode: 'A', needDay: '2026-12-05', qty: 20 }),
    ]);
    expect(r.lenhs.map((l) => [l.lenhCode, l.shortQty])).toEqual([
      ['A', 0],
      ['B', 20],
    ]);
  });

  it('bằng ngày thì theo dòng vào lệnh trước (rankItemId nhỏ hơn)', () => {
    const r = run(10, [
      demand({ piId: '9', lenhCode: 'Z', rankItemId: 9n, qty: 10 }),
      demand({ piId: '4', lenhCode: 'Y', rankItemId: 4n, qty: 10 }),
    ]);
    expect(r.lenhs.map((l) => [l.lenhCode, l.shortQty])).toEqual([
      ['Y', 0],
      ['Z', 10],
    ]);
  });

  it('hàng đã đặt về đúng ngày cần cứu lệnh đó; ngày cung sau ngày cầu thì vẫn thiếu tới lúc về', () => {
    const r = run(0, [
      demand({ piId: '1', needDay: '2026-12-05', qty: 30, orderedQty: 30 }),
      demand({ piId: '2', needDay: '2026-12-09', qty: 10, orderedQty: 0 }),
    ]);
    expect(r.timeline).toEqual([
      { day: '2026-12-05', demand: 30, supply: 30, balance: 0 },
      { day: '2026-12-09', demand: 10, supply: 0, balance: -10 },
    ]);
    expect(r.firstShortDay).toBe('2026-12-09');
    expect(r.lenhs.map((l) => l.shortQty)).toEqual([0, 10]);
  });

  it('ngày quá hạn gộp vào hôm nay', () => {
    const r = run(5, [demand({ piId: '1', needDay: '2026-11-20', qty: 8 })]);
    expect(r.timeline).toEqual([{ day: TODAY, demand: 8, supply: 0, balance: -3 }]);
    expect(r.lenhs[0]).toMatchObject({ needDay: TODAY, shortQty: 3 });
    expect(r.firstShortDay).toBe(TODAY);
  });

  it('bỏ nhu cầu ngoài khoảng và nhu cầu không có ngày', () => {
    const r = run(0, [
      demand({ piId: '1', needDay: '2026-12-18', qty: 10 }),
      demand({ piId: '2', needDay: null, qty: 10 }),
      demand({ piId: '3', needDay: END, qty: 4 }),
    ]);
    expect(r.demandInHorizon).toBe(4);
    expect(r.lenhs).toHaveLength(1);
    expect(r.lenhs[0].piId).toBe('3');
  });

  it('không nhu cầu nào: kết quả rỗng', () => {
    expect(run(10, [])).toEqual({
      demandInHorizon: 0,
      firstShortDay: null,
      shortQty: 0,
      overdueOrdered: 0,
      timeline: [],
      lenhs: [],
    });
  });

  it('số lẻ 4 chữ số không tạo thiếu giả', () => {
    const r = run(0.3, [
      demand({ piId: '1', qty: 0.1 }),
      demand({ piId: '2', qty: 0.2, rankItemId: 2n }),
    ]);
    expect(r.firstShortDay).toBeNull();
    expect(r.lenhs.every((l) => l.shortQty === 0)).toBe(true);
  });

  describe('hàng đã đặt quá hạn nhập kho (hợp đồng 03/12)', () => {
    it('quá hạn hôm qua: đặt 10, tồn 0, cần 10 → thiếu 10, overdueOrdered 10, không tính là cung', () => {
      const r = run(0, [demand({ piId: '1', needDay: '2026-12-02', qty: 10, orderedQty: 10 })]);
      expect(r.shortQty).toBe(10);
      expect(r.firstShortDay).toBe(TODAY);
      expect(r.overdueOrdered).toBe(10);
      expect(r.timeline).toEqual([{ day: TODAY, demand: 10, supply: 0, balance: -10 }]);
      expect(r.lenhs[0]).toMatchObject({ needQty: 10, shortQty: 10 });
    });

    it('đúng hôm nay: như quá hạn (không là cung)', () => {
      const r = run(0, [demand({ piId: '1', needDay: TODAY, qty: 10, orderedQty: 10 })]);
      expect(r.shortQty).toBe(10);
      expect(r.overdueOrdered).toBe(10);
      expect(r.timeline[0].supply).toBe(0);
      expect(r.lenhs[0].shortQty).toBe(10);
    });

    it('ngày mai: là cung đúng ngày, không thiếu, overdueOrdered 0', () => {
      const r = run(0, [demand({ piId: '1', needDay: '2026-12-04', qty: 10, orderedQty: 10 })]);
      expect(r.firstShortDay).toBeNull();
      expect(r.shortQty).toBe(0);
      expect(r.overdueOrdered).toBe(0);
      expect(r.timeline).toEqual([{ day: '2026-12-04', demand: 10, supply: 10, balance: 0 }]);
    });

    it('lẫn cả hai: chỉ phần quá hạn bị loại khỏi cung', () => {
      const r = run(0, [
        demand({ piId: '1', needDay: '2026-12-01', qty: 10, orderedQty: 6 }),
        demand({ piId: '2', needDay: '2026-12-06', qty: 10, orderedQty: 10 }),
      ]);
      expect(r.overdueOrdered).toBe(6);
      expect(r.timeline).toEqual([
        { day: TODAY, demand: 10, supply: 0, balance: -10 },
        { day: '2026-12-06', demand: 10, supply: 10, balance: -10 },
      ]);
      expect(r.shortQty).toBe(10);
      expect(r.lenhs.map((l) => l.shortQty)).toEqual([10, 10]); // cung 10 về 06/12 vẫn thiếu cho lệnh 1 đã lấy trước
    });

    it('needDay null không tính vào overdueOrdered', () => {
      const r = run(0, [demand({ piId: '1', needDay: null, qty: 10, orderedQty: 10 })]);
      expect(r.overdueOrdered).toBe(0);
      expect(r.lenhs).toHaveLength(0);
    });

    it('overdueOrdered làm tròn 4 số lẻ', () => {
      const r = run(0, [
        demand({ piId: '1', needDay: '2026-12-01', qty: 1, orderedQty: 0.1 }),
        demand({ piId: '2', needDay: '2026-12-02', qty: 1, orderedQty: 0.2 }),
      ]);
      expect(r.overdueOrdered).toBe(0.3);
    });
  });
});

describe('computeShortage - hàng đặt về không gắn nhu cầu (dòng mua tồn chung)', () => {
  const dem = [
    {
      piId: '1',
      lenhCode: 'L-1',
      needDay: '2026-12-08',
      qty: 30,
      orderedQty: 0,
      rankItemId: 1n,
    },
  ];
  it('hàng về trước ngày cần phủ nhu cầu; hạn nhập đã tới thì vào overdueOrdered, không là cung', () => {
    const ok = computeShortage({
      today: TODAY,
      horizonEnd: END,
      onHand: 0,
      demands: dem,
      supplies: [{ day: '2026-12-06', qty: 30 }],
    });
    expect(ok.shortQty).toBe(0);
    const late = computeShortage({
      today: TODAY,
      horizonEnd: END,
      onHand: 0,
      demands: dem,
      supplies: [{ day: '2026-12-03', qty: 30 }],
    });
    expect(late.shortQty).toBe(30);
    expect(late.overdueOrdered).toBe(30);
  });
});
