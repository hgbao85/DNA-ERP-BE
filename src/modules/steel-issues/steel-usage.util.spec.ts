import { ManualCuts, steelReportLimitMm, steelUsage } from './steel-usage.util';

describe('steel-usage.util - cân bằng sắt nhận / đoạn đã báo', () => {
  it('dùng được theo số thực nhận (rơi về barCount), trừ tề đầu; đoạn cộng mạch cắt', () => {
    const u = steelUsage({
      bars: [
        { barCount: 10, receivedBarCount: 9, barLengthMm: 6000 },
        { barCount: 2, receivedBarCount: null, barLengthMm: 3000 },
      ],
      segments: [
        { barMm: 441, doneQty: 10 },
        { barMm: 355, doneQty: 4 },
      ],
      trimMm: 10,
      kerfMm: 3,
    });
    expect(u.receivedBarCount).toBe(11);
    expect(u.usableMm).toBe(9 * 5990 + 2 * 2990);
    expect(u.reportedMm).toBe(10 * 444 + 4 * 358);
  });

  it('tề đầu dài hơn cây -> cây đó dùng được 0', () => {
    expect(
      steelUsage({
        bars: [{ barCount: 1, receivedBarCount: 1, barLengthMm: 5 }],
        segments: [],
        trimMm: 10,
        kerfMm: 0,
      }).usableMm,
    ).toBe(0);
  });

  it('giới hạn = (1 + dung sai) × dùng được + mở chặn mm', () => {
    expect(steelReportLimitMm(1000, 0.02, 0)).toBeCloseTo(1020);
    expect(steelReportLimitMm(1000, 0.02, 500)).toBeCloseTo(1520);
  });
});

describe('ManualCuts - đoạn khai cắt tay từ phôi dư', () => {
  const cuts = () =>
    new ManualCuts([
      {
        materialId: 7n,
        pieceSummary: [{ size: 600 }, { size: 99.5, manualCut: 40 }],
      },
      { materialId: 7n, pieceSummary: [{ size: 99.5, manualCut: 10 }] },
      { materialId: 8n, pieceSummary: null },
    ]);

  it('cộng mọi phương án của lệnh, tách theo loại sắt và dài đoạn', () => {
    expect(cuts().of(7n, 99.5)).toBe(50);
    expect(cuts().of('7', 99.5)).toBe(50);
    expect(cuts().of(7n, 600)).toBe(0);
    expect(cuts().of(8n, 99.5)).toBe(0);
  });

  it('trừ dần: hết phần cắt tay thì phải cắt từ cây sắt', () => {
    const m = cuts();
    expect(m.takeFrom(7n, 99.5, 30)).toBe(0);
    expect(m.takeFrom(7n, 99.5, 30)).toBe(10);
    expect(m.takeFrom(7n, 99.5, 5)).toBe(5);
    expect(m.takeFrom(7n, 600, 5)).toBe(5);
  });

  it('cỡ vừa cắt máy vừa cắt tay: đoạn báo trước tính là cắt từ cây, hết mới tới cắt tay, dư nữa lại từ cây', () => {
    // Mã A cắt tay 40, mã B cắt máy 40, cùng lệnh cùng cỡ.
    const mixed = () =>
      new ManualCuts([
        { materialId: 7n, pieceSummary: [{ size: 100, produced: 0, manualCut: 40 }] },
        { materialId: 7n, pieceSummary: [{ size: 100, produced: 40 }] },
      ]);
    const m = mixed();
    expect(m.takeFrom(7n, 100, 40)).toBe(40);
    expect(m.takeFrom(7n, 100, 30)).toBe(0);
    expect(m.takeFrom(7n, 100, 30)).toBe(20);
    expect(mixed().maxQty(7n, 100, 39)).toBe(39);
    expect(mixed().maxQty(7n, 100, 40)).toBe(80);
  });

  it('barQty: số đoạn cắt từ cây của từng lần báo, cộng lại khớp takeFrom; không trừ dần', () => {
    const m = new ManualCuts([
      { materialId: 7n, pieceSummary: [{ size: 100, produced: 40, manualCut: 40 }] },
    ]);
    const batches = [30, 30, 10, 30];
    let before = 0;
    const machine = batches.map((qty) => {
      const got = m.barQty(7n, 100, before, qty);
      before += qty;
      return got;
    });
    expect(machine).toEqual([30, 10, 0, 20]);
    expect(m.takeFrom(7n, 100, 100)).toBe(60);
    // Cỡ chỉ cắt tay: cắt bù quá số khai cũng là cắt tay. Cỡ không khai: mọi đoạn từ cây.
    expect(cuts().barQty(7n, 99.5, 50, 5)).toBe(0);
    expect(cuts().barQty(7n, 600, 0, 5)).toBe(5);
    expect(cuts().hasAny()).toBe(true);
    expect(new ManualCuts([{ materialId: 7n, pieceSummary: [{ size: 600 }] }]).hasAny()).toBe(
      false,
    );
  });

  it('số báo âm (KCS ghi thiếu nhiều hơn) thì để nguyên', () => {
    expect(cuts().takeFrom(7n, 99.5, -2)).toBe(-2);
  });
});

describe('ManualCuts.barMmOf - số mm một đoạn chiếm trên cây', () => {
  it('đoạn thường = chiều dài; đoạn cắt xéo = số ghi trong bảng cắt; không đổi khi trừ dần', () => {
    const m = new ManualCuts([
      {
        materialId: 7n,
        pieceSummary: [{ size: 130, produced: 480, barMm: 118.5 }, { size: 600 }],
      },
    ]);
    expect(m.barMmOf(7n, 130)).toBe(118.5);
    expect(m.takeFrom(7n, 130, 480)).toBe(480);
    expect(m.barMmOf('7', 130)).toBe(118.5);
    expect(m.barMmOf(7n, 600)).toBe(600);
    expect(m.barMmOf(8n, 130)).toBe(130);
    expect(new ManualCuts().barMmOf(7n, 130)).toBe(130);
  });

  it('đoạn thẳng trả đúng chiều dài, không lệch số lẻ', () => {
    const m = new ManualCuts([
      { materialId: 7n, pieceSummary: [{ size: 478.6, produced: 96 }] },
      { materialId: 7n, pieceSummary: [{ size: 118.8, produced: 72 }] },
    ]);
    expect(m.barMmOf(7n, 478.6)).toBe(478.6);
    expect(m.barMmOf(7n, 118.8)).toBe(118.8);
  });

  it('nhiều phương án cùng cỡ: trung bình theo số đoạn cắt từ cây', () => {
    const m = new ManualCuts([
      { materialId: 7n, pieceSummary: [{ size: 130, produced: 300, barMm: 118 }] },
      { materialId: 7n, pieceSummary: [{ size: 130, produced: 100 }] },
    ]);
    expect(m.barMmOf(7n, 130)).toBe(121);
  });
});
