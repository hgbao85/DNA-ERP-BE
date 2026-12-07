import {
  SHARED_POOL_WASTE,
  remainingSharedDemand,
  sharedPoolConsumeStage,
  sharedPoolInputNeed,
  sharedPoolShortfall,
} from './shared-pool.util';

describe('shared-pool.util (lỗi C)', () => {
  it('hao hụt là hằng số 1 %', () => {
    expect(SHARED_POOL_WASTE).toBe(0.01);
  });

  it('AC4: cần 50, tồn 5, sắt phi khả dụng 10 -> 36; AC5: thêm 10, đang về 36 -> 10', () => {
    const need = sharedPoolInputNeed([{ outputNeed: 50, outputStock: 5, piecesPerBar: 1 }]);
    expect(sharedPoolShortfall({ need, available: 10, incoming: 0 })).toBe(36);
    const need2 = sharedPoolInputNeed([{ outputNeed: 60, outputStock: 5, piecesPerBar: 1 }]);
    expect(sharedPoolShortfall({ need: need2, available: 10, incoming: 36 })).toBe(10);
  });

  it('thừa -> âm đúng phần thừa, không ra -0', () => {
    expect(sharedPoolShortfall({ need: 35.45, available: 10, incoming: 36 })).toBe(-10);
    expect(Object.is(sharedPoolShortfall({ need: 45.45, available: 10, incoming: 36 }), 0)).toBe(
      true,
    );
  });

  it('tồn chung âm làm tăng phần cần cắt; tồn dư không làm âm nhu cầu', () => {
    expect(sharedPoolInputNeed([{ outputNeed: 10, outputStock: -5, piecesPerBar: 1 }])).toBeCloseTo(
      15.15,
      9,
    );
    expect(sharedPoolInputNeed([{ outputNeed: 10, outputStock: 99, piecesPerBar: 1 }])).toBe(0);
  });

  it('2 loại pat cùng la tấm: cộng rồi làm tròn 1 lần -> 1 tấm (không phải 2)', () => {
    const need = sharedPoolInputNeed([
      { outputNeed: 30, outputStock: 0, piecesPerBar: 90 },
      { outputNeed: 30, outputStock: 0, piecesPerBar: 90 },
    ]);
    expect(sharedPoolShortfall({ need, available: 0, incoming: 0 })).toBe(1);
  });

  it('khả dụng lẻ không bị làm tròn xuống: 45,45 − 10,5 -> 35', () => {
    expect(sharedPoolShortfall({ need: 45.45, available: 10.5, incoming: 0 })).toBe(35);
  });

  it('remainingSharedDemand: trừ số đã tính, không âm, bỏ nhiễu dấu phẩy động', () => {
    expect(
      remainingSharedDemand([
        { qtyPerPiece: 0.1, piecesPlanned: 3, piecesCounted: 0 },
        { qtyPerPiece: 2, piecesPlanned: 10, piecesCounted: 15 },
      ]),
    ).toBe(0.3);
  });

  it('sharedPoolConsumeStage: Hàn trước, không Hàn thì Sơn, không cả hai thì null', () => {
    expect(sharedPoolConsumeStage({ needsHan: true, needsSon: true })).toBe('HAN');
    expect(sharedPoolConsumeStage({ needsHan: false, needsSon: true })).toBe('SON');
    expect(sharedPoolConsumeStage({ needsHan: false, needsSon: false })).toBeNull();
  });
});
