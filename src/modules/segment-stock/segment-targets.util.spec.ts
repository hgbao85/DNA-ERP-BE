import { SEGMENT_SUB_STEPS, SegmentSubStep } from '../../common/utils/segment-code.util';
import { computeSegmentTargets, SegmentTargetsResult } from './segment-targets.util';

/** Gọn: [segmentSteps, held, surplus] của từng dòng output. */
function rows(r: SegmentTargetsResult): [string, number, number][] {
  return r.variants.map((v) => [v.segmentSteps, v.heldQty, v.surplusQty]);
}

describe('computeSegmentTargets', () => {
  it('E1: trơn 100 + DAP 50, cắt 120, DAP 20 -> DAP giữ 20, trơn 70, chờ 30', () => {
    const r = computeSegmentTargets({
      cutPassedQty: 120,
      stepPassedQty: { DAP: 20 },
      variants: [
        { segmentSteps: '', needQty: 100 },
        { segmentSteps: 'DAP', needQty: 50 },
      ],
    });
    expect(rows(r)).toEqual([
      ['DAP', 20, 0],
      ['', 70, 0],
    ]);
    expect(r.wipQty).toBe(30);
    expect(r.leftoverStepQty).toEqual({});
  });

  it('E2: DAP 50, cắt 60, DAP 55 -> DAP 50 / dư 5, trơn dư 5', () => {
    const r = computeSegmentTargets({
      cutPassedQty: 60,
      stepPassedQty: { DAP: 55 },
      variants: [{ segmentSteps: 'DAP', needQty: 50 }],
    });
    expect(rows(r)).toEqual([
      ['DAP', 50, 5],
      ['', 0, 5],
    ]);
    expect(r.wipQty).toBe(0);
  });

  it('E3: UON,DAP 50, cắt 60, UON 40, DAP 30 -> 30 / 0, trơn dư 10, chờ 20, lệch UON 10', () => {
    const r = computeSegmentTargets({
      cutPassedQty: 60,
      stepPassedQty: { UON: 40, DAP: 30 },
      variants: [{ segmentSteps: 'UON,DAP', needQty: 50 }],
    });
    expect(rows(r)).toEqual([
      ['UON,DAP', 30, 0],
      ['', 0, 10],
    ]);
    expect(r.wipQty).toBe(20);
    expect(r.leftoverStepQty).toEqual({ UON: 10 });
  });

  it('E4: DAP 50 + trơn 50, cắt 100, DAP 60 -> DAP 50 / 10, trơn 40 / 0', () => {
    const r = computeSegmentTargets({
      cutPassedQty: 100,
      stepPassedQty: { DAP: 60 },
      variants: [
        { segmentSteps: 'DAP', needQty: 50 },
        { segmentSteps: '', needQty: 50 },
      ],
    });
    expect(rows(r)).toEqual([
      ['DAP', 50, 10],
      ['', 40, 0],
    ]);
  });

  it('E5: DAP,TAN 50 + DAP 50, cắt 100, DAP 100, TAN 80 -> 50 / 0 và 50 / 0, lệch TAN 30', () => {
    const r = computeSegmentTargets({
      cutPassedQty: 100,
      stepPassedQty: { DAP: 100, TAN: 80 },
      variants: [
        { segmentSteps: 'DAP,TAN', needQty: 50 },
        { segmentSteps: 'DAP', needQty: 50 },
      ],
    });
    expect(rows(r)).toEqual([
      ['DAP,TAN', 50, 0],
      ['DAP', 50, 0],
    ]);
    expect(r.leftoverStepQty).toEqual({ TAN: 30 });
  });

  it('E6: DAP,TAN 10 + DAP 60 + TAN 60, cắt 130, DAP 70, TAN 70 -> 10, 60, 60 đều không dư', () => {
    const r = computeSegmentTargets({
      cutPassedQty: 130,
      stepPassedQty: { DAP: 70, TAN: 70 },
      variants: [
        { segmentSteps: 'DAP,TAN', needQty: 10 },
        { segmentSteps: 'DAP', needQty: 60 },
        { segmentSteps: 'TAN', needQty: 60 },
      ],
    });
    expect(rows(r)).toEqual([
      ['DAP,TAN', 10, 0],
      ['DAP', 60, 0],
      ['TAN', 60, 0],
    ]);
    expect(r.wipQty).toBe(0);
    expect(r.leftoverStepQty).toEqual({});
  });

  it('E7: chưa cắt đoạn nào -> mọi số 0', () => {
    const r = computeSegmentTargets({
      cutPassedQty: 0,
      stepPassedQty: {},
      variants: [
        { segmentSteps: '', needQty: 30 },
        { segmentSteps: 'DAP', needQty: 50 },
      ],
    });
    expect(rows(r)).toEqual([
      ['DAP', 0, 0],
      ['', 0, 0],
    ]);
    expect(r.wipQty).toBe(0);
    expect(r.leftoverStepQty).toEqual({});
  });

  it('E8: UON 50, cắt 50, chưa công đoạn nào -> 0 / 0, không có dòng trơn, chờ 50', () => {
    const r = computeSegmentTargets({
      cutPassedQty: 50,
      stepPassedQty: {},
      variants: [{ segmentSteps: 'UON', needQty: 50 }],
    });
    expect(rows(r)).toEqual([['UON', 0, 0]]);
    expect(r.wipQty).toBe(50);
  });

  it('E9: trơn 100, cắt 110 -> giữ 100, dư 10', () => {
    const r = computeSegmentTargets({
      cutPassedQty: 110,
      stepPassedQty: {},
      variants: [{ segmentSteps: '', needQty: 100 }],
    });
    expect(rows(r)).toEqual([['', 100, 10]]);
  });

  it('E10: DAP 50, cắt 30, DAP 40 -> DAP 30 / 0, lệch DAP 10', () => {
    const r = computeSegmentTargets({
      cutPassedQty: 30,
      stepPassedQty: { DAP: 40 },
      variants: [{ segmentSteps: 'DAP', needQty: 50 }],
    });
    expect(rows(r)).toEqual([['DAP', 30, 0]]);
    expect(r.leftoverStepQty).toEqual({ DAP: 10 });
  });

  it('E11: cỡ cắt ngoài định mức (không có variants), cắt 20, DAP 5 -> trơn dư 15, lệch DAP 5', () => {
    const r = computeSegmentTargets({
      cutPassedQty: 20,
      stepPassedQty: { DAP: 5 },
      variants: [],
    });
    expect(rows(r)).toEqual([['', 0, 15]]);
    expect(r.leftoverStepQty).toEqual({ DAP: 5 });
  });

  it('gộp mã trùng, bỏ số cần <= 0, kẹp số âm về 0', () => {
    const r = computeSegmentTargets({
      cutPassedQty: -5,
      stepPassedQty: { DAP: -3 },
      variants: [
        { segmentSteps: 'DAP', needQty: 20 },
        { segmentSteps: 'DAP', needQty: 30 },
        { segmentSteps: 'UON', needQty: 0 },
        { segmentSteps: '', needQty: -4 },
      ],
    });
    expect(r.variants).toEqual([{ segmentSteps: 'DAP', needQty: 50, heldQty: 0, surplusQty: 0 }]);
  });

  it('segmentSteps sai dạng -> ném lỗi', () => {
    expect(() =>
      computeSegmentTargets({
        cutPassedQty: 1,
        stepPassedQty: {},
        variants: [{ segmentSteps: 'DAP,UON', needQty: 1 }],
      }),
    ).toThrow(/không đúng dạng mã đoạn/);
  });

  it('bất biến trên 200 bộ số ngẫu nhiên (seed cố định)', () => {
    // PRNG mulberry32 nhỏ, seed cố định để test lặp lại được.
    let a = 123456789;
    const rnd = (): number => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const int = (max: number): number => Math.floor(rnd() * (max + 1));
    const pool = ['', 'UON', 'DAP', 'TAN', 'UON,DAP', 'DAP,TAN', 'UON,DAP,TAN', 'DUC_LO,TAN'];

    for (let i = 0; i < 200; i++) {
      const cut = int(200);
      const P: Partial<Record<SegmentSubStep, number>> = {};
      for (const t of SEGMENT_SUB_STEPS) if (rnd() < 0.5) P[t] = int(220);
      const variants = pool
        .filter(() => rnd() < 0.5)
        .map((s) => ({
          segmentSteps: s,
          needQty: int(120),
        }));
      const r = computeSegmentTargets({ cutPassedQty: cut, stepPassedQty: P, variants });

      let total = 0;
      const usedByStep: Record<string, number> = {};
      for (const v of r.variants) {
        expect(v.heldQty).toBeGreaterThanOrEqual(0);
        expect(v.surplusQty).toBeGreaterThanOrEqual(0);
        expect(v.heldQty).toBeLessThanOrEqual(v.needQty);
        total += v.heldQty + v.surplusQty;
        if (v.segmentSteps !== '') {
          for (const t of v.segmentSteps.split(',')) {
            usedByStep[t] = (usedByStep[t] ?? 0) + v.heldQty + v.surplusQty;
          }
        }
      }
      expect(r.wipQty).toBeGreaterThanOrEqual(0);
      expect(total + r.wipQty).toBeLessThanOrEqual(cut);
      for (const [t, used] of Object.entries(usedByStep)) {
        expect(used).toBeLessThanOrEqual(P[t as SegmentSubStep] ?? 0);
      }
    }
  });

  it('câu 12b: đoạn dư theo phương án sẽ uốn - cắt 14, cần Uốn 12, chưa uốn: 2 đoạn dư là đang chờ, không thành dư trơn', () => {
    const before = computeSegmentTargets({
      cutPassedQty: 14,
      stepPassedQty: {},
      variants: [{ segmentSteps: 'UON', needQty: 12 }],
      plannedSurplus: { UON: 2 },
    });
    expect(before.variants.find((v) => v.segmentSteps === '')).toBeUndefined();
    expect(before.wipQty).toBe(14);
    const after = computeSegmentTargets({
      cutPassedQty: 14,
      stepPassedQty: { UON: 14 },
      variants: [{ segmentSteps: 'UON', needQty: 12 }],
      plannedSurplus: { UON: 2 },
    });
    expect(after.variants).toEqual([
      { segmentSteps: 'UON', needQty: 12, heldQty: 12, surplusQty: 2 },
    ]);
  });
});

describe('computeSegmentTargets - review IT 26/11 mục 3.1, 3.4', () => {
  it('3.1: SKU huỷ (mã DAP số cần 0), đã cắt 30, dập 20 đạt -> dư 20 dập + 10 trơn, không còn đoạn dở', () => {
    const r = computeSegmentTargets({
      cutPassedQty: 30,
      stepPassedQty: { DAP: 20 },
      variants: [{ segmentSteps: 'DAP', needQty: 0 }],
    });
    expect(r.variants).toEqual([
      { segmentSteps: 'DAP', needQty: 0, heldQty: 0, surplusQty: 20 },
      { segmentSteps: '', needQty: 0, heldQty: 0, surplusQty: 10 },
    ]);
    expect(r.wipQty).toBe(0);
  });

  it('3.1: mã số cần 0 chưa có đoạn nào qua công đoạn thì không sinh dòng', () => {
    const r = computeSegmentTargets({
      cutPassedQty: 5,
      stepPassedQty: {},
      variants: [{ segmentSteps: 'DAP', needQty: 0 }],
    });
    expect(r.variants).toEqual([{ segmentSteps: '', needQty: 0, heldQty: 0, surplusQty: 5 }]);
  });

  it('3.4: cần trơn 10 + uốn 12, phương án dư uốn 2 CHƯA cắt, đã cắt 22 -> giữ đủ 10 trơn', () => {
    const r = computeSegmentTargets({
      cutPassedQty: 22,
      stepPassedQty: {},
      variants: [
        { segmentSteps: '', needQty: 10 },
        { segmentSteps: 'UON', needQty: 12 },
      ],
      plannedSurplus: { UON: 2 },
    });
    expect(r.variants.find((v) => v.segmentSteps === '')?.heldQty).toBe(10);
    expect(r.wipQty).toBe(12);
  });

  it('3.4: đã cắt cả 2 đoạn dư theo phương án (24) -> 2 đoạn đó là đoạn chờ uốn, không thành dư trơn', () => {
    const r = computeSegmentTargets({
      cutPassedQty: 24,
      stepPassedQty: {},
      variants: [
        { segmentSteps: '', needQty: 10 },
        { segmentSteps: 'UON', needQty: 12 },
      ],
      plannedSurplus: { UON: 2 },
    });
    const tron = r.variants.find((v) => v.segmentSteps === '');
    expect(tron).toEqual({ segmentSteps: '', needQty: 10, heldQty: 10, surplusQty: 0 });
    expect(r.wipQty).toBe(14);
  });
});

describe('computeSegmentTargets - ưu tiên Khoan → Dập → Uốn (anh Nhân 07/12/2026)', () => {
  it('cùng 1 công đoạn tranh đoạn đã cắt: Khoan lấy trước, rồi Dập, Uốn sau cùng', () => {
    const r = computeSegmentTargets({
      cutPassedQty: 15,
      stepPassedQty: { UON: 10, DAP: 10, DUC_LO: 10 },
      variants: [
        { segmentSteps: 'UON', needQty: 10 },
        { segmentSteps: 'DAP', needQty: 10 },
        { segmentSteps: 'DUC_LO', needQty: 10 },
      ],
    });
    expect(rows(r)).toEqual([
      ['DUC_LO', 10, 0],
      ['DAP', 5, 0],
      ['UON', 0, 0],
    ]);
  });

  it('mã nhiều công đoạn vẫn đứng trước; cùng 2 công đoạn thì bộ có Khoan trước bộ Dập + Uốn', () => {
    const r = computeSegmentTargets({
      cutPassedQty: 10,
      stepPassedQty: { UON: 10, DAP: 20, DUC_LO: 10 },
      variants: [
        { segmentSteps: 'DAP', needQty: 10 },
        { segmentSteps: 'UON,DAP', needQty: 10 },
        { segmentSteps: 'DAP,DUC_LO', needQty: 10 },
      ],
    });
    expect(rows(r)).toEqual([
      ['DAP,DUC_LO', 10, 0],
      ['UON,DAP', 0, 0],
      ['DAP', 0, 0],
    ]);
  });

  it('đoạn trơn (Mê) vẫn chỉ nhận phần còn lại sau mã có công đoạn', () => {
    const r = computeSegmentTargets({
      cutPassedQty: 32,
      stepPassedQty: {},
      variants: [
        { segmentSteps: '', needQty: 16 },
        { segmentSteps: 'DAP', needQty: 32 },
      ],
    });
    expect(rows(r)).toEqual([
      ['DAP', 0, 0],
      ['', 0, 0],
    ]);
    expect(r.wipQty).toBe(32);
  });
});
