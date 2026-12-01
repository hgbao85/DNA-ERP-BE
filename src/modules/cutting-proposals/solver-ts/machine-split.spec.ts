import { decomposeBars, splitPatternsByMachine } from './machine-split';

const F = [14, 16, 18, 20];
const opts = { factors: F, maxManualBars: 5, maxSizesPerPattern: 5 };

describe('decomposeBars', () => {
  it('ưu tiên ít cây cắt tay rồi ít bó: 50 = 18 + 16 + 16 (không lẻ), không phải 20 + 20 + 10 lẻ', () => {
    const r = decomposeBars(50, F);
    expect(r.manual).toBe(0);
    expect(r.bundles).toEqual({ '18': 1, '16': 2 });
  });

  it('đúng bội số bó to: 40 = 2 bó 20', () => {
    expect(decomposeBars(40, F)).toEqual({ bundles: { '20': 2 }, manual: 0 });
  });

  it('ít cây hơn bó nhỏ nhất: cắt tay toàn bộ', () => {
    expect(decomposeBars(8, F)).toEqual({ bundles: {}, manual: 8 });
  });

  it('không ghép đúng được: phần lẻ nhỏ nhất', () => {
    // 23 = 20 + 3 lẻ hay 18 + 5 hay 16 + 7 hay 14 + 9 -> lẻ 3
    const r = decomposeBars(23, F);
    expect(r.manual).toBe(3);
    expect(r.bundles).toEqual({ '20': 1 });
  });

  it('số cây 0 / không hệ số', () => {
    expect(decomposeBars(0, F)).toEqual({ bundles: {}, manual: 0 });
    expect(decomposeBars(7, [])).toEqual({ bundles: {}, manual: 7 });
  });
});

describe('splitPatternsByMachine', () => {
  it('kiểu chia hết thành bó đi MC Tự động, không cây nào sang Laser', () => {
    const r = splitPatternsByMachine(
      [
        { counts: [2, 1, 0], bars: 40 },
        { counts: [0, 3, 1], bars: 32 },
      ],
      opts,
    );
    expect(r.bundles).toEqual([{ '20': 2 }, { '16': 2 }]);
    expect(r.total_bundles).toBe(4);
    expect(r.manual_bars).toBe(0);
    expect(r.laser_bars).toBe(0);
    expect(r.laser_patterns).toBe(0);
  });

  it('kiểu hơn 5 cỡ đoạn đi MC Laser', () => {
    const r = splitPatternsByMachine([{ counts: [1, 1, 1, 1, 1, 1], bars: 40 }], opts);
    expect(r.bundles).toEqual([null]);
    expect(r.laser_bars).toBe(40);
    expect(r.laser_patterns).toBe(1);
  });

  it('phần lẻ cộng theo loại sắt trong trần 5 cây thì cắt tay hết', () => {
    const r = splitPatternsByMachine(
      [
        { counts: [1], bars: 22 }, // 20 + 2 lẻ
        { counts: [2], bars: 3 }, // 3 lẻ
      ],
      opts,
    );
    expect(r.bundles).toEqual([{ '20': 1, '1': 2 }, { '1': 3 }]);
    expect(r.manual_bars).toBe(5);
    expect(r.laser_bars).toBe(0);
  });

  it('vượt trần cắt tay: chuyển kiểu nhiều cây lẻ nhất sang Laser trước, lặp tới khi đủ', () => {
    const r = splitPatternsByMachine(
      [
        { counts: [1], bars: 22 }, // lẻ 2
        { counts: [2], bars: 8 }, // lẻ 8 -> Laser trước
        { counts: [3], bars: 3 }, // lẻ 3
        { counts: [4], bars: 4 }, // lẻ 4 -> 2 + 3 + 4 = 9 > 5 -> Laser
      ],
      opts,
    );
    expect(r.bundles).toEqual([{ '20': 1, '1': 2 }, null, { '1': 3 }, null]);
    expect(r.manual_bars).toBe(5);
    expect(r.laser_bars).toBe(12);
    expect(r.laser_patterns).toBe(2);
    expect(r.total_bundles).toBe(1);
  });

  it('hoà số cây lẻ: kiểu ít cây hơn sang Laser trước', () => {
    const r = splitPatternsByMachine(
      [
        { counts: [1], bars: 24 }, // 20 + 4 lẻ
        { counts: [2], bars: 4 }, // 4 lẻ
      ],
      opts,
    );
    expect(r.bundles).toEqual([{ '20': 1, '1': 4 }, null]);
    expect(r.laser_bars).toBe(4);
  });

  it('trần cắt tay 0: mọi kiểu có lẻ sang Laser', () => {
    const r = splitPatternsByMachine(
      [
        { counts: [1], bars: 20 },
        { counts: [2], bars: 21 },
      ],
      { ...opts, maxManualBars: 0 },
    );
    expect(r.bundles).toEqual([{ '20': 1 }, null]);
  });

  it('kiểu có cỡ đoạn phải dập lỗ oval đi Laser nguyên kiểu, không tính vào trần cắt tay', () => {
    const r = splitPatternsByMachine(
      [
        { counts: [1, 0], bars: 23 }, // không dập: 20 + 3 lẻ
        { counts: [1, 2], bars: 7 }, // có cỡ dập (index 1) -> Laser
      ],
      { ...opts, laserOnly: [false, true] },
    );
    expect(r.bundles).toEqual([{ '20': 1, '1': 3 }, null]);
    expect(r.manual_bars).toBe(3);
    expect(r.laser_bars).toBe(7);
    expect(r.laser_patterns).toBe(1);
  });
});
