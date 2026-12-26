import { allocatePackCoverage, packIssueCap } from './count-qty.util';

/** Cấp kèm đan theo hộp (26/12/2026): đinh F10 1 hộp = 3358 cây. */
describe('packIssueCap', () => {
  it('làm tròn phần còn lại lên hộp chẵn (GP-222: 821.280 cây -> 245 hộp)', () => {
    expect(packIssueCap(821_280, 3358)).toBe(245 * 3358);
    expect(packIssueCap(3358, 3358)).toBe(3358);
    expect(packIssueCap(3359, 3358)).toBe(2 * 3358);
  });

  it('hết phần còn lại thì 0; phần lẻ do làm tròn số không đẻ thêm hộp', () => {
    expect(packIssueCap(0, 3358)).toBe(0);
    expect(packIssueCap(-500, 3358)).toBe(0);
    expect(packIssueCap(3358.0001, 3358)).toBe(3358);
  });
});

describe('allocatePackCoverage', () => {
  it('hộp dư của chuyến trước dùng cho chuyến sau', () => {
    const c = allocatePackCoverage(
      [
        { slipId: '1', qty: 1000 },
        { slipId: '2', qty: 2000 },
        { slipId: '3', qty: 1000 },
      ],
      [{ slipId: '1', qty: 3358 }],
    );
    expect([...c]).toEqual([
      ['1', 1000],
      ['2', 2000],
      ['3', 358],
    ]);
  });

  it('phiếu có phiếu vật tư riêng tính cho nó trước; phiếu mảnh đã huỷ thì hộp của nó vào phần dư', () => {
    const c = allocatePackCoverage(
      [
        { slipId: '1', qty: 1000 },
        { slipId: '2', qty: 2000 },
      ],
      [
        { slipId: '2', qty: 2000 },
        { slipId: '9', qty: 400 },
      ],
    );
    expect([...c]).toEqual([
      ['1', 400],
      ['2', 2000],
    ]);
  });
});
