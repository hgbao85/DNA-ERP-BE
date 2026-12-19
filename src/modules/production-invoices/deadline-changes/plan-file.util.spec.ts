import {
  colorMatches,
  findSheetLayout,
  inferYear,
  isWoodWorkshop,
  LsxCandidate,
  matchPlanRows,
  normWorkshop,
  parsePlanDateCell,
  parsePlanFileInput,
  parseQty,
  poMentioned,
  readPlanSheets,
  readRowDates,
  sheetPeriod,
  stripLenhSuffix,
} from './plan-file.util';

/** Tiêu đề y bản chốt 30/11 (dòng 2 của sheet). */
const HEADER = [
  'Lệnh',
  'Tình trạng TK/ĐX',
  'Sản phẩm',
  'Màu dây',
  'Màu nệm',
  'Mã khách (SKU / PO)',
  'Số bộ / lệnh',
  'Số cont (quy đổi)',
  'Xưởng',
  'Bắt đầu cắt (N1)',
  'Sắt–dây–đinh–nút về',
  'Phôi xong',
  'Thu mảnh đủ',
  'Đóng gói',
  'Hạn giao',
  'Dư (ngày)',
  'Ghi chú thay đổi 04/11',
];
const T12 = { year: 2026, month: 12 };

describe('plan-file.util', () => {
  describe('sheetPeriod + inferYear', () => {
    it('tên sheet → tháng-năm', () => {
      expect(sheetPeriod('T12-2026')).toEqual({ year: 2026, month: 12 });
      expect(sheetPeriod('t01_2027')).toEqual({ year: 2027, month: 1 });
      expect(sheetPeriod('Tổng hợp')).toBeNull();
      expect(sheetPeriod('T13-2026')).toBeNull();
    });

    it('năm = năm làm ngày gần tháng của sheet nhất', () => {
      expect(inferYear(5, 1, T12)).toBe(2027);
      expect(inferYear(27, 11, T12)).toBe(2026);
      expect(inferYear(28, 12, { year: 2027, month: 1 })).toBe(2026);
      expect(inferYear(20, 3, { year: 2027, month: 1 })).toBe(2027);
      expect(inferYear(27, 10, { year: 2026, month: 11 })).toBe(2026);
    });
  });

  describe('parsePlanDateCell (Câu 3.3, 3.5)', () => {
    it('1 ngày, khoảng "→", nhiều ngày "+", có năm', () => {
      expect(parsePlanDateCell('15/12', T12)).toEqual({ kind: 'ok', days: ['2026-12-15'] });
      expect(parsePlanDateCell('30/12→02/01', T12)).toEqual({
        kind: 'ok',
        days: ['2026-12-30', '2027-01-02'],
      });
      expect(parsePlanDateCell('26/11 → 30/11', T12)).toEqual({
        kind: 'ok',
        days: ['2026-11-26', '2026-11-30'],
      });
      expect(parsePlanDateCell('03/01+04/01+05/01', T12)).toEqual({
        kind: 'ok',
        days: ['2027-01-03', '2027-01-04', '2027-01-05'],
      });
      expect(parsePlanDateCell('05/01/2027', T12)).toEqual({ kind: 'ok', days: ['2027-01-05'] });
    });

    it('ô có chữ kèm ngày → lấy ngày, bỏ chữ (V16, Cont 2 không phải ngày)', () => {
      expect(parsePlanDateCell('20/11 (Phú An đã cắt V16, V10)', T12)).toEqual({
        kind: 'ok',
        days: ['2026-11-20'],
      });
      expect(
        parsePlanDateCell('17/11 (80 – Cont 2 LA) + 19/11 (120 – Cont 8 SAV) + 27/11 + 04/12', T12),
      ).toEqual({ kind: 'ok', days: ['2026-11-17', '2026-11-19', '2026-11-27', '2026-12-04'] });
    });

    it('trống / "—" / "đã có" → không có ngày; ngày không có thật → bad', () => {
      expect(parsePlanDateCell('', T12)).toEqual({ kind: 'empty' });
      expect(parsePlanDateCell('  ', T12)).toEqual({ kind: 'empty' });
      expect(parsePlanDateCell('—', T12)).toEqual({ kind: 'none', raw: '—' });
      expect(parsePlanDateCell('đã có', T12)).toEqual({ kind: 'none', raw: 'đã có' });
      expect(parsePlanDateCell('31/02', T12)).toEqual({ kind: 'bad', raw: '31/02' });
      expect(parsePlanDateCell('12/13', T12)).toEqual({ kind: 'bad', raw: '12/13' });
    });
  });

  describe('findSheetLayout (Câu 1.1 - đọc cột theo tên)', () => {
    it('dòng tiêu đề ở dòng 2, cột đổi chỗ vẫn nhận; cột thiếu được liệt kê', () => {
      const layout = findSheetLayout([['BẢN CHỐT 30/11/2026'], HEADER]);
      expect(layout).toMatchObject({
        headerRow: 1,
        cols: {
          lenh: 0,
          wire: 3,
          cushion: 4,
          customer: 5,
          qty: 6,
          workshop: 8,
          n1: 9,
          material: 10,
          phoi: 11,
          thuManh: 12,
          packaging: 13,
          delivery: 14,
        },
        missing: [],
      });
      const swapped = findSheetLayout([['Thu mảnh đủ', 'Lệnh', 'Đóng gói']]);
      expect(swapped?.cols).toEqual({ thuManh: 0, lenh: 1, packaging: 2 });
      expect(swapped?.missing).toContain('Bắt đầu cắt (N1)');
      expect(findSheetLayout([['Tổng hợp', 'x']])).toBeNull();
    });
  });

  describe('readRowDates (Câu 3 + 6.1)', () => {
    const cells = (over: Record<string, string> = {}) => ({
      n1: '01/12→03/12',
      material: '26/11 → 30/11',
      phoi: '04/12',
      thuManh: '15/12',
      packaging: '16/12+17/12',
      delivery: '25/12',
      ...over,
    });

    it('cột → mốc: N1 ngày đầu, sắt về ngày cuối, đóng gói đầu / cuối', () => {
      const r = readRowDates(cells(), T12);
      expect(r.errors).toEqual([]);
      expect(r.hasDates).toBe(true);
      expect(r.delivery).toBe('2026-12-25');
      expect(r.explicit).toEqual({
        'stage.PHOI_START': '2026-12-01',
        materialDeadline: '2026-11-30',
        'stage.FRAME_PHOI': '2026-12-04',
        'stage.WEAVING': '2026-12-15',
        'stage.PACKAGING_START': '2026-12-16',
        'stage.PACKAGING': '2026-12-17',
      });
    });

    it('đóng gói trùng / trước thu mảnh đủ → lỗi dòng (Quản lý: gõ nhầm)', () => {
      expect(readRowDates(cells({ packaging: '15/12' }), T12).errors).toEqual([
        'Đóng gói (15/12) trùng hoặc trước Thu mảnh đủ (15/12) – sửa file rồi tải lại',
      ]);
      expect(readRowDates(cells({ packaging: '13/12+16/12' }), T12).errors[0]).toMatch(
        /^Đóng gói \(13\/12\) trùng hoặc trước/,
      );
    });

    it('"—" / "đã có" giữ mốc cũ không ghi chú; chữ lạ thì ghi chú; ngày hỏng → lỗi; khoảng ngược → lỗi', () => {
      const keep = readRowDates(cells({ n1: '—', material: 'đã có' }), T12);
      expect(keep.explicit['stage.PHOI_START']).toBeUndefined();
      expect(keep.explicit.materialDeadline).toBeUndefined();
      expect(keep.notes).toEqual([]);
      expect(readRowDates(cells({ phoi: 'chờ chốt' }), T12).notes).toEqual([
        "Ô Phôi xong không có ngày ('chờ chốt') – giữ mốc cũ",
      ]);
      expect(readRowDates(cells({ phoi: '31/11' }), T12).errors).toEqual([
        "Ô Phôi xong có ngày không hợp lệ: '31/11'",
      ]);
      expect(readRowDates(cells({ n1: '03/12→01/12' }), T12).errors[0]).toMatch(/ngày sau sớm hơn/);
    });

    it('dòng không có ngày nào (GP-208) → hasDates false', () => {
      const r = readRowDates({ n1: '', material: '', phoi: '', thuManh: '', packaging: '' }, T12);
      expect(r.hasDates).toBe(false);
      expect(r.errors).toEqual([]);
    });
  });

  describe('readPlanSheets (Câu 1.2 - đọc mọi sheet)', () => {
    it('bỏ dòng tổng / ký duyệt, sheet không có tháng-năm, sheet không có tiêu đề', () => {
      const sheets = readPlanSheets({
        fileName: 'kh.xlsx',
        sheets: [
          {
            name: 'T12-2026',
            rows: [
              ['BẢN CHỐT'],
              HEADER,
              ['GP-206', '', '', '', '', '', '300', '', 'Phú An', '01/12'],
              [],
              ['Tổng cont theo xưởng (lệnh bắt đầu cắt trong tháng):', 'Gỗ: 3.70'],
              ['', '', '', '', '', '', '', '', '', '', '', '', '', 'DUYỆT – 30/11/2026'],
            ],
          },
          { name: 'Ghi chú', rows: [HEADER, ['GP-1']] },
          { name: 'T01-2027', rows: [['abc']] },
        ],
      });
      expect(sheets[0].rows).toHaveLength(1);
      expect(sheets[0].rows[0]).toMatchObject({
        sheet: 'T12-2026',
        rowNumber: 3,
        lenh: 'GP-206',
        period: T12,
      });
      expect(sheets[0].rows[0].cells).toMatchObject({
        qty: '300',
        workshop: 'Phú An',
        n1: '01/12',
      });
      expect(sheets[0].note).toBeNull();
      expect(sheets[1].note).toMatch(/không có tháng-năm/);
      expect(sheets[2].note).toMatch(/Không có dòng tiêu đề/);
    });

    it('dòng hàng gỗ nhận theo cột Xưởng', () => {
      expect(isWoodWorkshop('Gỗ (tổ anh Tuấn)')).toBe(true);
      expect(isWoodWorkshop('Phú An')).toBe(false);
      expect(isWoodWorkshop(undefined)).toBe(false);
    });
  });

  describe('matchPlanRows (Câu 2)', () => {
    const c = (id: string, lsxCode: string, cancelled = false): LsxCandidate => ({
      id,
      lsxCode,
      cancelled,
    });
    const cands = [
      c('1', 'GP-190 (bàn)'),
      c('2', 'GP-190 (ghế)'),
      c('3', 'GP-214'),
      c('4', 'GP-214-2'),
      c('5', 'GP-214-3'),
      c('6', 'C24H-001'),
      c('7', 'GP-190'),
      c('8', 'GP-217-2', true),
      c('9', 'MY-324 (I41)'),
    ];
    const ids = (lenh: string[]) => matchPlanRows(lenh, cands).map((m) => m.items.map((i) => i.id));

    it('trùng nguyên chữ (không phân biệt hoa thường / khoảng trắng), bàn / ghế riêng', () => {
      expect(ids(['GP-190 (bàn)', 'gp-190(GHẾ)', 'MY-324 (I41)'])).toEqual([['1'], ['2'], ['9']]);
    });

    it('dòng nhiều màu: GP-214 kéo theo GP-214-2, GP-214-3 (Câu 2.4); dòng cùng lệnh đã huỷ thì không', () => {
      expect(ids(['GP-214'])).toEqual([['3', '4', '5']]);
      expect(ids(['GP-217'])).toEqual([[]]);
      // dòng file riêng cho GP-214-2 thì GP-214 không kéo nó nữa
      expect(ids(['GP-214', 'GP-214-2'])).toEqual([['3', '5'], ['4']]);
    });

    it('không thấy thì bỏ phần trong ngoặc (Câu 2.3) - trừ phần bàn / ghế / sofa', () => {
      const [m] = matchPlanRows(['C24H-001 (TIM IEA 0001)'], cands);
      expect(m.items.map((i) => i.id)).toEqual(['6']);
      expect(m.notes).toEqual(['Tìm theo số LSX "C24H-001" (bỏ phần trong ngoặc)']);
      // "GP-191 (bàn)" không có trên phần mềm: KHÔNG bỏ ngoặc tìm "GP-191"
      expect(stripLenhSuffix('GP-191 (bàn)')).toBeNull();
      expect(stripLenhSuffix('MY-324 (I42)')).toBeNull();
      expect(stripLenhSuffix('C24H-005B (Antares)')).toBe('C24H-005B');
      expect(stripLenhSuffix('GP-193')).toBeNull();
      expect(ids(['GP-190 (I42)'])).toEqual([[]]);
    });

    it('1 dòng SKU khớp từ 2 dòng file → lỗi cả 2 dòng', () => {
      const res = matchPlanRows(['GP-214', 'GP-214 '], cands);
      expect(res[0].errors[0]).toMatch(/khớp nhiều dòng trong file/);
      expect(res[1].errors[0]).toMatch(/khớp nhiều dòng trong file/);
    });

    it('rà soát 19/12: lệnh gộp huỷ 1 SKU -> chỉ ghép dòng sống; huỷ hết thì vẫn ghép để báo lệnh đã huỷ', () => {
      const gop = [
        c('31', 'GP-300'),
        c('32', 'GP-300', true),
        c('33', 'GP-301', true),
        c('34', 'GP-301', true),
      ];
      const res = matchPlanRows(['GP-300', 'GP-301'], gop);
      expect(res.map((m) => m.items.map((i) => i.id))).toEqual([['31'], ['33', '34']]);
    });
  });

  describe('so lệch (Câu 4)', () => {
    it('xưởng bỏ "Xưởng" và phần trong ngoặc', () => {
      expect(normWorkshop('Phú Tài (phôi + hàn)')).toBe('phú tài');
      expect(normWorkshop('Xưởng Phú An')).toBe('phú an');
    });

    it('số bộ, PO, màu', () => {
      expect(parseQty('295')).toBe(295);
      expect(parseQty('1.020')).toBe(1020);
      expect(parseQty('abc')).toBeNull();
      expect(parseQty('')).toBeNull();
      expect(poMentioned('HW76013NY · LSCBW09142399BF-1 · PI33', 'LSCBW09142399BF-1')).toBe(true);
      expect(poMentioned('V-LCRF700ABGE · PO FSD2026101900058', 'FSD2026110300')).toBe(false);
      expect(colorMatches('nâu', 'Dây nâu SHT08')).toBe(true);
      expect(colorMatches('XANH NAVY (chị Ngân)', 'Nệm màu xanh navy')).toBe(true);
      expect(colorMatches('đen 60 + xám pha 35', 'Dây xám pha')).toBe(true);
      expect(colorMatches('đỏ', 'Nệm màu be')).toBe(false);
    });
  });

  describe('parsePlanFileInput', () => {
    it('chuẩn hoá ô số / null thành chữ; sai hình dạng → lỗi kèm câu báo', () => {
      expect(
        parsePlanFileInput({
          fileName: ' kh.xlsx ',
          sheets: [{ name: 'T12-2026', rows: [[1, null, 'a'], null] }],
        }),
      ).toEqual({
        fileName: 'kh.xlsx',
        sheets: [{ name: 'T12-2026', rows: [['1', '', 'a'], []] }],
      });
      expect(() => parsePlanFileInput(null)).toThrow('Nội dung file không hợp lệ');
      expect(() => parsePlanFileInput({ fileName: 'a', sheets: [] })).toThrow(
        'File không có sheet nào',
      );
      expect(() => parsePlanFileInput({ sheets: [{ name: 'a', rows: [] }] })).toThrow(
        'Thiếu tên file',
      );
      expect(() =>
        parsePlanFileInput({ fileName: 'a', sheets: [{ name: 'a', rows: [[{ x: 1 }]] }] }),
      ).toThrow('Ô không hợp lệ');
    });
  });
});
