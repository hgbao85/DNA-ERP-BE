import {
  SHARED_POOL_WASTE,
  remainingSharedDemand,
  sharedPoolConsumeStage,
  sharedPoolInputNeed,
  sharedPoolShortfall,
} from './shared-pool.util';

/** Lỗi C phần 1 - luật số tồn chung (chốt kg, pat cái, la tấm tấm; hao hụt 1 % hằng số). */
describe('shared-pool.util (QA lỗi C)', () => {
  const chot = (outputNeed: number, outputStock: number) => ({
    outputNeed,
    outputStock,
    piecesPerBar: 1,
  });

  it('hằng số hao hụt = 1 % (10b), không đọc ô % hao hụt của vật tư', () => {
    expect(SHARED_POOL_WASTE).toBe(0.01);
  });

  describe('AC4 - số mua chốt (kg)', () => {
    it('AC4: cần 50 kg, tồn chốt 5, khả dụng sắt phi 10, đang về 0 -> mua 36', () => {
      const need = sharedPoolInputNeed([chot(50, 5)]);
      expect(need).toBeCloseTo(45.45, 9);
      expect(sharedPoolShortfall({ need, available: 10, incoming: 0 })).toBe(36);
    });

    it('AC4: ô % hao hụt của vật tư = 5 không đổi số (h mặc định luôn 0,01)', () => {
      // Hàm không nhận Material.purchaseWastePercentage; không truyền h thì luôn 1 %.
      expect(sharedPoolInputNeed([chot(100, 0)])).toBeCloseTo(101, 9);
    });
  });

  describe('AC5 - lượt mua sau (tăng / giảm)', () => {
    it('AC5: thêm 10 kg (cần 60), đang về 36 -> mua thêm 10', () => {
      const need = sharedPoolInputNeed([chot(60, 5)]);
      expect(sharedPoolShortfall({ need, available: 10, incoming: 36 })).toBe(10);
    });

    it('AC5: huỷ L4, cần còn 50, đang về 46 -> thiếu -10 (hạ dòng chưa ký 10)', () => {
      const need = sharedPoolInputNeed([chot(50, 5)]);
      expect(sharedPoolShortfall({ need, available: 10, incoming: 46 })).toBe(-10);
    });

    it('AC5: duyệt L3 không có chốt, số cần không đổi -> thiếu 0 (không mua, không hạ)', () => {
      const need = sharedPoolInputNeed([chot(50, 5)]);
      const s = sharedPoolShortfall({ need, available: 10, incoming: 36 });
      // ⌈-0,55⌉ có thể là -0; chỉ cần độ lớn = 0.
      expect(Math.abs(s)).toBe(0);
    });
  });

  describe('AC9 / làm tròn', () => {
    it('tồn chốt âm -5 làm tăng phần cần cắt thêm 5 (cần 50 -> 55 kg)', () => {
      expect(sharedPoolInputNeed([chot(50, -5)])).toBeCloseTo(55.55, 9);
    });

    it('tồn chung đủ hoặc dư -> phần cần cắt 0, không trừ ngược cho công thức khác', () => {
      const need = sharedPoolInputNeed([chot(10, 30), chot(20, 0)]);
      expect(need).toBeCloseTo(20.2, 9);
    });

    it('khả dụng lẻ 10,5 kg không bị floor: ⌈45,45 - 10,5⌉ = 35', () => {
      const need = sharedPoolInputNeed([chot(50, 5)]);
      expect(sharedPoolShortfall({ need, available: 10.5, incoming: 0 })).toBe(35);
    });

    it('sai số dấu phẩy động nhỏ hơn 1e-9 không đẩy thêm 1 đơn vị', () => {
      expect(sharedPoolShortfall({ need: 36 + 1e-12, available: 0, incoming: 0 })).toBe(36);
    });

    it('AC4b: pat X 30 cái + pat Y 30 cái cùng la tấm 90 cái/tấm -> 1 tấm (làm tròn 1 lần)', () => {
      const need = sharedPoolInputNeed([
        { outputNeed: 30, outputStock: 0, piecesPerBar: 90 },
        { outputNeed: 30, outputStock: 0, piecesPerBar: 90 },
      ]);
      expect(need).toBeCloseTo((60 / 90) * 1.01, 9);
      expect(sharedPoolShortfall({ need, available: 0, incoming: 0 })).toBe(1);
    });

    it('pat 1180 cái / 90, tồn pat 100, la tấm khả dụng 2 -> 12,12 - 2 -> mua 11 tấm', () => {
      const need = sharedPoolInputNeed([{ outputNeed: 1180, outputStock: 100, piecesPerBar: 90 }]);
      expect(need).toBeCloseTo(12.12, 9);
      expect(sharedPoolShortfall({ need, available: 2, incoming: 0 })).toBe(11);
    });

    it('danh sách rỗng -> cần 0', () => {
      expect(sharedPoolInputNeed([])).toBe(0);
    });
  });

  describe('AC11 / AC6 / AC20 - nhu cầu còn lại', () => {
    it('AC11: kế hoạch 100 mảnh, đã tính 40, định mức mới 0,05 kg -> còn 3 kg', () => {
      expect(
        remainingSharedDemand([{ qtyPerPiece: 0.05, piecesPlanned: 100, piecesCounted: 40 }]),
      ).toBeCloseTo(3, 9);
    });

    it('AC6: đã báo Hàn đủ (đạt) -> nhu cầu 0', () => {
      expect(
        remainingSharedDemand([{ qtyPerPiece: 0.1, piecesPlanned: 50, piecesCounted: 50 }]),
      ).toBe(0);
    });

    it('AC6: đếm dư (counted > planned) không ra nhu cầu âm', () => {
      expect(
        remainingSharedDemand([{ qtyPerPiece: 0.1, piecesPlanned: 50, piecesCounted: 60 }]),
      ).toBe(0);
    });

    it('AC20: KCS Hàn chấm lỗi 5 / 50 (đã tính 45) -> cần lại 5 mảnh x định mức', () => {
      expect(
        remainingSharedDemand([{ qtyPerPiece: 0.2, piecesPlanned: 50, piecesCounted: 45 }]),
      ).toBeCloseTo(1, 9);
    });

    it('cộng nhiều dòng (chốt + pat của cùng mảnh khác nhau), mảnh xong không bù cho mảnh chưa xong', () => {
      expect(
        remainingSharedDemand([
          { qtyPerPiece: 2, piecesPlanned: 10, piecesCounted: 4 },
          { qtyPerPiece: 3, piecesPlanned: 10, piecesCounted: 10 },
          { qtyPerPiece: 1, piecesPlanned: 5, piecesCounted: 9 },
        ]),
      ).toBeCloseTo(12, 9);
    });

    it('không có dòng -> 0', () => {
      expect(remainingSharedDemand([])).toBe(0);
    });
  });

  describe('AC21 - công đoạn trừ tồn chung', () => {
    it('AC21: mảnh qua Hàn -> trừ ở HAN (báo Sơn không trừ lần 2)', () => {
      expect(sharedPoolConsumeStage({ needsHan: true, needsSon: true })).toBe('HAN');
      expect(sharedPoolConsumeStage({ needsHan: true, needsSon: false })).toBe('HAN');
    });

    it('AC21: mảnh không qua Hàn, có Sơn -> trừ ở SON', () => {
      expect(sharedPoolConsumeStage({ needsHan: false, needsSon: true })).toBe('SON');
    });

    it('AC21: mảnh không qua Hàn lẫn Sơn -> null (không trừ)', () => {
      expect(sharedPoolConsumeStage({ needsHan: false, needsSon: false })).toBeNull();
    });
  });
});
