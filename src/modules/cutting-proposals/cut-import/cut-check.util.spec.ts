import {
  buildContext,
  buildFile,
  demandRow,
  PatDef,
  plainSheet,
  SEG_A,
  SEG_B,
  SegDef,
  SheetDef,
  STEELS,
} from '../../../../test/fixtures/cut-grid.fixture';
import { checkCutImport } from './cut-check.util';
import type {
  CutBlockCode,
  CutCheckContext,
  CutCheckResult,
  CutImportEdits,
  CutImportFileInput,
  CutSegmentRow,
  CutWarningCode,
} from './cut-import.types';

// Kiểu chuẩn: cây 6000, tề 5, lưỡi 1; 5 đoạn 600 + 6 đoạn 450, 10 cây -> 50 đoạn 600, 60 đoạn 450.
// Số dư tính lại = 6000 - 5 - 5*600 - 6*450 - 1*11 = 284.
const BASE: PatDef = { counts: [5, 6], bars: 10 };

function sheetOf(patterns: PatDef[] = [BASE], over: Partial<SheetDef> = {}): SheetDef {
  return { patterns, ...over };
}

function check(
  sheets: SheetDef[],
  context: Partial<CutCheckContext> = {},
  edits?: CutImportEdits,
): CutCheckResult {
  return checkCutImport({
    files: [buildFile('f1', sheets)],
    context: buildContext(context),
    edits,
  });
}

const blockCodes = (r: CutCheckResult): CutBlockCode[] => r.blocks.map((b) => b.code);
const warnCodes = (r: CutCheckResult): CutWarningCode[] => r.warnings.map((w) => w.code);
const blockOf = (r: CutCheckResult, code: CutBlockCode): string =>
  r.blocks.find((b) => b.code === code)?.message ?? '';
const warnOf = (r: CutCheckResult, code: CutWarningCode): string =>
  r.warnings.find((w) => w.code === code)?.message ?? '';
const seg = (r: CutCheckResult, len: number, materialId = 'm15'): CutSegmentRow => {
  const row = r.segments.find((s) => s.cutLengthMm === len && s.materialId === materialId);
  if (!row) throw new Error(`Không có dòng đoạn ${materialId} ${len}`);
  return row;
};

describe('checkCutImport - cơ bản và file', () => {
  it('TC1: file đủ đoạn (2 máy) lưu được, đúng số cây, hao và máy', () => {
    const r = check(
      [
        sheetOf([{ counts: [5, 6], bars: 10, offcut: 40 }], { name: 'laser' }),
        sheetOf([{ counts: [5, 6], bars: 4, offcut: 284 }], { name: 'auto', machine: 'TU_DONG' }),
      ],
      { demand: [demandRow('m15', 600, 70), demandRow('m15', 450, 84)] },
    );
    expect(r.blocks).toEqual([]);
    expect(r.canSave).toBe(true);
    expect(r.summary.bars).toBe(14);
    expect(r.summary.shortSegments).toBe(0);
    // (10*40 + 4*284) / (14*6000) = 1,829 %
    expect(r.summary.wastePct).toBe(1.83);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatchObject({
      materialId: 'm15',
      label: 'Sắt vuông 6zem · 15',
      bars: 14,
      purchaseLengthMm: 6000,
      chosen: null,
    });
    expect(r.lines[0].barsByMachine).toEqual({ LASER: 10, TU_DONG: 4 });
    expect(seg(r, 600)).toMatchObject({ need: 70, cut: 70, delta: 0, status: 'OK' });
  });

  it('TC2: đơn gộp 2 loại sắt ra 2 dòng, dòng nhiều cây đứng trước', () => {
    const r = check(
      [
        sheetOf([{ counts: [5, 6], bars: 2 }]),
        sheetOf([{ counts: [5, 6], bars: 10 }], { spec: 'H13x26x0.8', name: 'hộp' }),
      ],
      {
        demand: [
          demandRow('m15', 600, 10),
          demandRow('m15', 450, 12),
          demandRow('mh', 600, 50),
          demandRow('mh', 450, 60),
        ],
      },
    );
    expect(r.blocks).toEqual([]);
    expect(r.lines.map((l) => [l.materialId, l.bars])).toEqual([
      ['mh', 10],
      ['m15', 2],
    ]);
    expect(r.summary.bars).toBe(12);
  });

  it('TC29 / luật 11: file không phải lệnh cắt thì FILE_UNREADABLE, nêu tên file', () => {
    const r = checkCutImport({
      files: [buildFile('f1', [plainSheet()], 'ke_hoach.xlsx')],
      context: buildContext(),
    });
    expect(blockCodes(r)).toContain('FILE_UNREADABLE');
    expect(blockOf(r, 'FILE_UNREADABLE')).toContain('ke_hoach.xlsx');
    expect(r.canSave).toBe(false);
  });

  it('không có file nào thì không lưu được', () => {
    const r = checkCutImport({ files: [], context: buildContext() });
    expect(r.canSave).toBe(false);
    expect(r.lines).toEqual([]);
  });

  it('TC29: sheet hỏng ô A3 và sheet hàn nối đều chặn, nêu file', () => {
    const r = check([
      sheetOf([BASE]),
      sheetOf([BASE], { a3: 'hỏng', name: 'S-hong' }),
      sheetOf([BASE], { name: 'S-han', footer: [['HÀN NỐI ĐUÔI: 2 cây']] }),
    ]);
    expect(blockCodes(r)).toEqual(expect.arrayContaining(['SHEET_BAD', 'WELD_JOIN']));
    expect(blockOf(r, 'SHEET_BAD')).toContain('S-hong');
    expect(blockOf(r, 'WELD_JOIN')).toContain('LENH_CAT_f1.xlsx');
    expect(r.canSave).toBe(false);
  });

  it('luật 12: file trùng nội dung (khác key, tên file, tên sheet) chặn ở file sau, không cộng đôi', () => {
    const a = buildFile('a', [sheetOf([BASE], { name: 'S1' })], 'mot.xlsx');
    const b = buildFile('b', [sheetOf([BASE], { name: 'S2' })], 'hai.xlsx');
    const r = checkCutImport({ files: [a, b], context: buildContext() });
    const dup = r.blocks.filter((x) => x.code === 'FILE_DUPLICATE');
    expect(dup).toHaveLength(1);
    expect(dup[0].fileKey).toBe('b');
    expect(dup[0].message).toContain('mot.xlsx');
    expect(dup[0].message).toContain('hai.xlsx');
    expect(r.summary.bars).toBe(10);
    expect(seg(r, 600).cut).toBe(50);
    expect(r.canSave).toBe(false);
  });

  it('luật 12: hai file khác số cây thì không phải trùng, cộng lại', () => {
    const a = buildFile('a', [sheetOf([BASE])]);
    const b = buildFile('b', [sheetOf([{ counts: [5, 6], bars: 2 }])]);
    const r = checkCutImport({
      files: [a, b],
      context: buildContext({ demand: [demandRow('m15', 600, 60), demandRow('m15', 450, 72)] }),
    });
    expect(r.blocks).toEqual([]);
    expect(r.summary.bars).toBe(12);
  });

  it('luật 11: thứ tự blocks file -> loại sắt -> kiểu cắt -> dài cây -> đoạn', () => {
    const files: CutImportFileInput[] = [
      buildFile('bad', [plainSheet()]),
      buildFile('ok', [
        sheetOf(
          [
            { counts: [5, 6], bars: 10 },
            { counts: [5, 6], bars: '', no: 2 },
          ],
          {
            stock: 5870,
            name: 'S1',
          },
        ),
        sheetOf([BASE], { spec: 'V99x0.6', name: 'S2' }),
      ]),
    ];
    const r = checkCutImport({
      files,
      context: buildContext({ demand: [demandRow('m15', 600, 90), demandRow('m15', 450, 60)] }),
    });
    const order: CutBlockCode[] = [
      'FILE_UNREADABLE',
      'STEEL_UNKNOWN',
      'PATTERN_BAD',
      'LENGTH_STEP',
      'SEGMENT_SHORT',
    ];
    const seen = blockCodes(r).filter((c) => order.includes(c));
    expect(seen).toEqual(order);
  });
});

describe('checkCutImport - loại sắt', () => {
  const v16 = sheetOf([BASE], { spec: 'V16' });
  const two = [
    demandRow('m16a', 600, 50),
    demandRow('m16b', 450, 60),
    demandRow('m15', 600, 50),
    demandRow('m15', 450, 60),
  ];
  const sheets = [sheetOf([BASE]), v16];

  it('TC11: V16, định mức dùng 6 và 7 zem thì bắt chọn, chưa lưu được, không báo STEEL_MISSING (luật 22)', () => {
    const r = check(sheets, { demand: two });
    expect(blockCodes(r)).toContain('STEEL_CHOOSE');
    expect(blockCodes(r)).not.toContain('STEEL_MISSING');
    expect(blockOf(r, 'STEEL_CHOOSE')).toContain('V16');
    expect(r.unresolved).toHaveLength(1);
    expect(r.unresolved[0].specText).toBe('V16');
    expect(r.unresolved[0].candidates.map((c) => c.materialId).sort()).toEqual(['m16a', 'm16b']);
    expect(r.summary.shortSegments).toBeNull();
    expect(r.canSave).toBe(false);
  });

  it('TC11 / luật 13: chọn trong danh sách thì ghép, chosen giữ để đổi lại', () => {
    const demand = [
      demandRow('m16a', 600, 50),
      demandRow('m16a', 450, 60),
      demandRow('m16b', 600, 50),
      demandRow('m16b', 450, 60),
    ];
    const r = check(
      [v16, sheetOf([BASE], { spec: 'V16x0.7', name: 'b' })],
      { demand },
      { materialChoices: { V16: 'm16a' } },
    );
    expect(r.blocks).toEqual([]);
    expect(r.canSave).toBe(true);
    const line = r.lines.find((l) => l.materialId === 'm16a');
    expect(line?.chosen?.specText).toBe('V16');
    expect([...(line?.chosen?.materialIds ?? [])].sort()).toEqual(['m16a', 'm16b']);
  });

  it('luật 13: chọn loại ngoài danh sách coi như chưa chọn', () => {
    const r = check(sheets, { demand: two }, { materialChoices: { V16: 'm16c' } });
    expect(blockCodes(r)).toContain('STEEL_CHOOSE');
    expect(r.lines.some((l) => l.materialId === 'm16c')).toBe(false);
  });

  it('luật 13 / mục 6.1: định mức chỉ dùng 1 mã cỡ đó thì tự chọn, nhắc STEEL_AUTO, chosen null', () => {
    const r = check([v16], {
      demand: [demandRow('m16b', 600, 50), demandRow('m16b', 450, 60)],
    });
    expect(r.blocks).toEqual([]);
    expect(warnOf(r, 'STEEL_AUTO')).toBe(
      'V16 trong file không ghi độ dày. ERP chọn Sắt vuông 7zem · 16 theo định mức',
    );
    expect(r.lines[0]).toMatchObject({ materialId: 'm16b', chosen: null });
  });

  it('mục 6.1: file có ghi độ dày mà ERP có 2 loại y cỡ thì không nói là file thiếu độ dày', () => {
    const steels = [...STEELS, { materialId: 'm15m', name: 'Sắt vuông mạ 6zem', spec: '15' }];
    const r = check([sheetOf([BASE])], { steels });
    expect(r.blocks).toEqual([]);
    expect(warnOf(r, 'STEEL_AUTO')).toBe(
      'V15x0.6: ERP có 2 loại cỡ này, chọn Sắt vuông 6zem · 15 theo định mức',
    );
  });

  describe('sheet sắt lá (pát, la) trong file', () => {
    const plate = sheetOf([{ counts: [100], bars: 3 }], {
      spec: 'LA 20x3',
      name: 'LA 20x3',
      segments: [{ header: 'LA20 35', length: 35 }],
    });

    it('bỏ qua và nhắc một câu, phần sắt cây vẫn lưu được', () => {
      const r = check([sheetOf([BASE]), plate]);
      expect(r.blocks).toEqual([]);
      expect(r.canSave).toBe(true);
      expect(r.lines.map((l) => l.materialId)).toEqual(['m15']);
      expect(warnOf(r, 'PLATE_SKIPPED')).toBe(
        'LENH_CAT_f1.xlsx, sheet LA 20x3: sắt lá không nằm trong bảng cắt của ERP nên bỏ qua',
      );
    });

    it('chỉ có sheet sắt lá thì chặn, nói rõ file không có sắt cây', () => {
      const r = check([plate]);
      expect(r.canSave).toBe(false);
      expect(blockOf(r, 'FILE_UNREADABLE')).toBe(
        'LENH_CAT_f1.xlsx: chỉ có sắt lá, không có bảng cắt sắt cây',
      );
      expect(warnCodes(r)).not.toContain('PLATE_SKIPPED');
    });
  });

  it('TC12: V16x0.8 ERP không có thì chặn, nêu các độ dày đang có', () => {
    const r = check([sheetOf([BASE]), sheetOf([BASE], { spec: 'V16x0.8', name: 'b' })]);
    const msg = blockOf(r, 'STEEL_UNKNOWN');
    expect(msg).toContain('V16x0.8');
    expect(msg).toMatch(/6/);
    expect(msg).toMatch(/7/);
    expect(msg).toMatch(/9/);
    expect(msg).toContain('zem');
    expect(r.canSave).toBe(false);
  });

  it('không đọc được tên sắt thì cho chọn trong các loại của định mức, chọn xong lưu được', () => {
    const demand = [demandRow('m15', 600, 50), demandRow('m15', 450, 60)];
    const odd = sheetOf([BASE], { spec: 'Hộp lạ' });
    const before = check([odd], { demand });
    expect(blockCodes(before)).toEqual(['STEEL_CHOOSE']);
    expect(blockOf(before, 'STEEL_CHOOSE')).toContain('Hộp lạ');
    expect(before.unresolved).toEqual([
      {
        specText: 'Hộp lạ',
        candidates: [{ materialId: 'm15', label: 'Sắt vuông 6zem · 15' }],
      },
    ]);

    const after = check([odd], { demand }, { materialChoices: { 'Hộp lạ': 'm15' } });
    expect(after.blocks).toEqual([]);
    expect(after.lines[0].chosen).toEqual({ specText: 'Hộp lạ', materialIds: ['m15'] });
  });

  it('không đọc được tên sắt mà chưa có định mức thì báo tên lạ, chưa có gì để chọn', () => {
    const r = check([sheetOf([BASE], { spec: 'Hộp lạ' })], { demand: [] });
    expect(blockOf(r, 'STEEL_UNKNOWN')).toContain('Hộp lạ');
    expect(r.unresolved).toEqual([{ specText: 'Hộp lạ', candidates: [] }]);
  });

  it('định mức có loại sắt mà file không có thì STEEL_MISSING', () => {
    const r = check([sheetOf([BASE])], {
      demand: [demandRow('m15', 600, 50), demandRow('m15', 450, 60), demandRow('mh', 600, 10)],
    });
    expect(blockOf(r, 'STEEL_MISSING')).toContain('Sắt hộp 8zem');
    expect(r.canSave).toBe(false);
  });

  it('loại sắt file không có mà kho Phôi còn đủ thì cho khai lấy từ kho, khai đủ là lưu được', () => {
    const demand = [
      demandRow('m15', 600, 50),
      demandRow('m15', 450, 60),
      { ...demandRow('mh', 600, 10), stockFree: 12 },
    ];
    const before = check([sheetOf([BASE])], { demand });
    expect(blockCodes(before)).toEqual(['SEGMENT_SHORT']);
    expect(seg(before, 600, 'mh')).toMatchObject({ cut: 0, fromStock: 0, stockFree: 12 });

    const after = check(
      [sheetOf([BASE])],
      { demand },
      { stockUse: [{ segmentSpecId: demand[2].segmentSpecId, qty: 10 }] },
    );
    expect(after.blocks).toEqual([]);
    expect(seg(after, 600, 'mh')).toMatchObject({ fromStock: 10, status: 'OK' });
    expect(after.lines.map((l) => l.materialId)).toEqual(['m15']);
  });

  it('luật 23: không đoạn nào khớp định mức thì chỉ còn WRONG_ITEM', () => {
    const r = check([sheetOf([BASE])], {
      demand: [demandRow('m15', 700, 50), demandRow('mh', 450, 10)],
    });
    const codes = blockCodes(r);
    expect(codes).toContain('WRONG_ITEM');
    expect(codes.filter((c) => c.startsWith('SEGMENT') || c === 'STEEL_MISSING')).toEqual([]);
    expect(r.summary.shortSegments).toBeNull();
    expect(r.canSave).toBe(false);
  });
});

describe('checkCutImport - kiểu cắt (luật 14, 15, 16)', () => {
  it('luật 14: kiểu 0 cây không bị báo hỏng, không tính hao / dài cây / máy', () => {
    const r = check([
      sheetOf([{ counts: [5, 6], bars: 10, offcut: 40 }]),
      sheetOf([{ counts: [1, 1], bars: 0, offcut: 99999 }], {
        machine: 'TU_DONG',
        stock: 5870,
        name: 'zero',
      }),
    ]);
    expect(r.blocks).toEqual([]);
    expect(r.summary.hasBadPattern).toBe(false);
    expect(r.lines[0].lengths.map((l) => l.stockLengthMm)).toEqual([6000]);
    expect(r.lines[0].barsByMachine.TU_DONG ?? 0).toBe(0);
    expect(r.summary.wastePct).toBe(0.67); // 40 / 6000
  });

  it('luật 14: người nhập sửa số cây về 0 thì kiểu đó không còn tính', () => {
    const first = check([sheetOf([BASE, { counts: [1, 1], bars: 3, offcut: 4000 }])]);
    const id = first.lines[0].patterns.find((p) => p.patternNo === 2)?.id ?? '';
    const r = check(
      [sheetOf([BASE, { counts: [1, 1], bars: 3, offcut: 4000 }])],
      {},
      {
        bars: { [id]: 0 },
      },
    );
    expect(r.summary.bars).toBe(10);
    expect(seg(r, 600).cut).toBe(50);
  });

  it.each(['', 'ba', '2,5'])(
    'luật 15: ô Số cây "%s" thì PATTERN_BAD, nêu sheet, kiểu, ô',
    (bars) => {
      const r = check([sheetOf([BASE, { counts: [5, 6], bars }], { name: 'SHEET-X' })]);
      const msg = blockOf(r, 'PATTERN_BAD');
      expect(msg).toContain('SHEET-X');
      expect(msg).toContain('2');
      expect(msg).toContain('Số cây');
      expect(r.canSave).toBe(false);
    },
  );

  it('luật 15: người nhập sửa số cây thì hết PATTERN_BAD và tính theo số sửa', () => {
    const sheets = [sheetOf([BASE, { counts: [5, 6], bars: '' }])];
    const demand = [demandRow('m15', 600, 60), demandRow('m15', 450, 72)];
    const first = check(sheets, { demand });
    const bad = first.blocks.find((b) => b.code === 'PATTERN_BAD');
    const r = check(sheets, { demand }, { bars: { [bad?.patternId ?? '']: 2 } });
    expect(r.blocks).toEqual([]);
    expect(r.summary.bars).toBe(12);
  });

  it('luật 15: ô Dư /cây trống thì PATTERN_BAD nêu ô Dư', () => {
    const r = check([sheetOf([{ counts: [5, 6], bars: 10, offcut: '' }])]);
    expect(blockOf(r, 'PATTERN_BAD')).toContain('Dư');
    expect(r.canSave).toBe(false);
  });

  it('luật 16: dư trong file bằng số tính lại + 0,1 vẫn nhận', () => {
    const r = check([sheetOf([{ counts: [5, 6], bars: 10, offcut: '284,1' }])]);
    expect(blockCodes(r)).not.toContain('PATTERN_TOO_LONG');
  });

  it.each(['284,3', 400])('luật 16: dư trong file %s lớn hơn số tính lại thì chặn', (offcut) => {
    const r = check([sheetOf([{ counts: [5, 6], bars: 10, offcut }])]);
    expect(blockOf(r, 'PATTERN_TOO_LONG')).toContain('không khớp');
    expect(r.lines[0].patterns[0].bad).toBe(true);
    expect(r.canSave).toBe(false);
  });

  it('TC13 / luật 16: sửa 6000 thành 5800, kiểu dư 114 không vừa cây, hụt 86 mm', () => {
    const r = check(
      [
        sheetOf([
          { counts: [5, 6], bars: 6, offcut: 114 },
          { counts: [5, 6], bars: 4 },
        ]),
      ],
      {},
      { lengths: [{ materialId: 'm15', fileLengthMm: 6000, stockLengthMm: 5800 }] },
    );
    const tooLong = r.blocks.filter((b) => b.code === 'PATTERN_TOO_LONG');
    expect(tooLong).toHaveLength(1);
    expect(tooLong[0].message).toContain('không vừa');
    expect(tooLong[0].message).toContain('86');
    const [p1, p2] = r.lines[0].patterns;
    expect(p1).toMatchObject({
      offcutMm: -86,
      bad: true,
      stockLengthMm: 5800,
      fileLengthMm: 6000,
    });
    expect(p2).toMatchObject({ offcutMm: 61, bad: false });
    expect(r.canSave).toBe(false);
  });

  describe('đoạn tận dụng cắt tay từ phần kẹp cuối cây', () => {
    // 6.000 - 5 - 4×1.471 - 100 - 5×1 = 6; tool còn trừ 23 mm chừa đuôi nên ô Dư ghi -17.
    const segments = [
      { ...SEG_A, length: 1471 },
      {
        header: 'C1\nV15x0.6 100\n03 – NẸP – TẬN DỤNG CÙI/DƯ (cắt tay)',
        length: 100,
        atEnd: true,
      },
    ];
    const sheets = [sheetOf([{ counts: [4, 1], bars: 10, offcut: '-17' }], { segments })];
    const demand = [demandRow('m15', 1471, 40), demandRow('m15', 100, 10)];

    it('luật 16: Dư âm mà cây vẫn đủ dài thì nhận, tính dư 0', () => {
      const r = check(sheets, { demand });
      expect(r.blocks).toEqual([]);
      expect(r.lines[0].patterns[0]).toMatchObject({ offcutMm: 0, bad: false });
      expect(r.lines[0].wastePct).toBe(0);
    });

    it('luật 16: cây không đủ dài thì chặn, nêu số hụt thật', () => {
      const lengths = [{ materialId: 'm15', fileLengthMm: 6000, stockLengthMm: 5950 }];
      const r = check(sheets, { demand }, { lengths });
      expect(blockOf(r, 'PATTERN_TOO_LONG')).toContain('hụt 44 mm');
      expect(r.canSave).toBe(false);
    });
  });

  it('luật 16: Dư âm mà không có đoạn tận dụng thì báo không vừa cây', () => {
    const r = check([sheetOf([{ counts: [5, 6], bars: 10, offcut: '-17' }])]);
    expect(blockCodes(r)).toEqual(['PATTERN_TOO_LONG']);
    expect(blockOf(r, 'PATTERN_TOO_LONG')).toContain('hụt 17 mm');
  });

  it('luật 14, 15: patternId bắt đầu bằng key file và khác nhau giữa các kiểu', () => {
    const r = check([sheetOf([BASE, BASE])]);
    const ids = r.lines[0].patterns.map((p) => p.id);
    expect(new Set(ids).size).toBe(2);
    expect(ids.every((id) => id.startsWith('f1|'))).toBe(true);
  });
});

describe('checkCutImport - dài cây (luật 17, 18)', () => {
  const mix = (bars6000 = 10, bars5850 = 3): SheetDef[] => [
    sheetOf([{ counts: [5, 6], bars: bars6000 }], { name: 'a' }),
    sheetOf([{ counts: [5, 6], bars: bars5850 }], { stock: 5850, name: 'b' }),
  ];
  const demand = [demandRow('m15', 600, 65), demandRow('m15', 450, 78)];
  const odd = (free: number) => [{ materialId: 'm15', stockLengthMm: 5850, free }];

  it('TC16: 2 dài cây, cây chuẩn là cây mua, dài kia là cây lẻ kho đủ', () => {
    const r = check(mix(), { demand, oddBars: odd(3) });
    expect(r.blocks).toEqual([]);
    expect(r.lines[0].purchaseLengthMm).toBe(6000);
    expect(r.lines[0].lengths).toEqual([
      expect.objectContaining({ stockLengthMm: 6000, bars: 10, fromStock: false }),
      expect.objectContaining({ stockLengthMm: 5850, bars: 3, fromStock: true, stockFree: 3 }),
    ]);
    expect(warnCodes(r)).not.toContain('LENGTH_CUSTOM');
  });

  it('TC16 / luật 18: kho cây lẻ thiếu thì ODD_BAR_SHORT, nêu số cần và số còn', () => {
    const r = check(mix(), { demand, oddBars: odd(2) });
    const msg = blockOf(r, 'ODD_BAR_SHORT');
    expect(msg).toContain('5.850');
    expect(msg).toContain('3 cây');
    expect(msg).toContain('còn 2');
    expect(r.canSave).toBe(false);
  });

  it('luật 17: cây lẻ nhiều hơn cây chuẩn thì cây mua vẫn là cây chuẩn', () => {
    const r = check(mix(4, 9), { demand, oddBars: odd(9) });
    expect(r.blocks).toEqual([]);
    expect(r.lines[0].lengths).toEqual([
      expect.objectContaining({ stockLengthMm: 6000, bars: 4, fromStock: false }),
      expect.objectContaining({ stockLengthMm: 5850, bars: 9, fromStock: true, stockFree: 9 }),
    ]);
  });

  // 6.000 (5 đoạn 600 + 6 đoạn 450) và khúc 1.200 (1 đoạn 600 + 1 đoạn 450).
  const withShort = (bars6000: number, bars1200: number): SheetDef[] => [
    sheetOf([{ counts: [5, 6], bars: bars6000 }], { name: 'a' }),
    sheetOf([{ counts: [1, 1], bars: bars1200 }], { stock: 1200, name: 'b' }),
  ];
  const stock = (free6000: number, free1200: number) => [
    { materialId: 'm15', stockLengthMm: 6000, free: free6000 },
    { materialId: 'm15', stockLengthMm: 1200, free: free1200 },
  ];

  it('luật 17: kho dư cây chuẩn, thiếu khúc 1.200: vẫn mua cây chuẩn và báo thiếu khúc, không tự đi mua khúc 1.200', () => {
    const r = check(withShort(9, 6), {
      demand: [demandRow('m15', 600, 51), demandRow('m15', 450, 60)],
      oddBars: stock(20, 4),
    });
    expect(r.lines[0].purchaseLengthMm).toBe(6000);
    expect(blockOf(r, 'ODD_BAR_SHORT')).toContain('1.200 mm: cần 6 cây, kho Phôi còn 4');
  });

  it('luật 17: kho đủ mọi dài, khúc 1.200 nhiều cây hơn: cây mua vẫn là cây chuẩn', () => {
    const r = check(withShort(3, 6), {
      demand: [demandRow('m15', 600, 21), demandRow('m15', 450, 24)],
      oddBars: stock(8, 11),
    });
    expect(r.blocks).toEqual([]);
    expect(r.lines[0].purchaseLengthMm).toBe(6000);
  });

  it('luật 17: không có cây chuẩn thì chọn sẵn dài tốn nhiều sắt nhất, không theo số cây', () => {
    const r = check(
      [
        sheetOf([{ counts: [5, 6], bars: 5 }], { stock: 5850, name: 'a' }),
        sheetOf([{ counts: [1, 1], bars: 9 }], { stock: 1200, name: 'b' }),
      ],
      {
        demand: [demandRow('m15', 600, 34), demandRow('m15', 450, 39)],
        oddBars: [...odd(5), ...stock(0, 9)],
      },
    );
    expect(r.blocks).toEqual([]);
    expect(r.lines[0].purchaseLengthMm).toBe(5850);
  });

  it('luật 17: lệnh đã mua cây 5.850 thì chọn sẵn 5.850 dù bảng có cây chuẩn', () => {
    const r = check(mix(9, 4), {
      demand,
      oddBars: [...odd(4), ...stock(9, 0)],
      boughtBars: [{ materialId: 'm15', stockLengthMm: 5850, bars: 4 }],
    });
    expect(r.blocks).toEqual([]);
    expect(r.lines[0].purchaseLengthMm).toBe(5850);
    expect(warnCodes(r)).not.toContain('LENGTH_BOUGHT');
  });

  it('nhập lại mà lệnh đã mua cây dài khác: nhắc số cây đã mua, vẫn lưu được', () => {
    const boughtBars = [
      { materialId: 'm15', stockLengthMm: 6000, bars: 10 },
      { materialId: 'mh', stockLengthMm: 6000, bars: 4 },
    ];
    const r = check([sheetOf([BASE], { stock: 5850 })], { boughtBars });
    expect(r.canSave).toBe(true);
    expect(warnOf(r, 'LENGTH_BOUGHT')).toBe(
      'Sắt vuông 6zem · 15: lệnh này đã mua 10 cây 6.000 mm, bảng này dùng cây 5.850 mm. Nên chạy tool theo cây đã mua, không thì phải mua thêm cây 5.850 mm và cây đã mua thành hàng dư',
    );
    expect(warnCodes(check([sheetOf([BASE])], { boughtBars }))).not.toContain('LENGTH_BOUGHT');
  });

  it('nhập lại, cây đã mua thành cây lẻ của bảng mới: chỉ nhắc phần không dùng tới', () => {
    const buy5850 = { purchaseLengths: { m15: 5850 } };
    const bought = (bars: number) => ({
      demand,
      oddBars: stock(bars, 0),
      boughtBars: [{ materialId: 'm15', stockLengthMm: 6000, bars }],
    });
    const part = check(mix(4, 9), bought(10), buy5850);
    expect(part.blocks).toEqual([]);
    expect(warnOf(part, 'LENGTH_BOUGHT')).toBe(
      'Sắt vuông 6zem · 15: lệnh này đã mua 10 cây 6.000 mm, bảng này chỉ dùng 4 cây. Nên chạy tool cho hết cây đã mua, không thì 6 cây còn lại thành hàng dư',
    );
    const all = check(mix(4, 9), bought(4), buy5850);
    expect(all.blocks).toEqual([]);
    expect(warnCodes(all)).not.toContain('LENGTH_BOUGHT');
  });

  it('luật 17: người nhập đổi cây mua sang 5850 thì 6000 thành cây lẻ', () => {
    const r = check(mix(), { demand, oddBars: odd(3) }, { purchaseLengths: { m15: 5850 } });
    expect(r.lines[0].purchaseLengthMm).toBe(5850);
    expect(r.lines[0].lengths[0]).toMatchObject({ stockLengthMm: 5850, fromStock: false });
    expect(blockOf(r, 'ODD_BAR_SHORT')).toContain('6.000');
  });

  it('luật 17: 5850 sửa thành 6000 thì nhập chung nhóm 6000, không còn cây lẻ', () => {
    const r = check(
      mix(),
      { demand },
      { lengths: [{ materialId: 'm15', fileLengthMm: 5850, stockLengthMm: 6000 }] },
    );
    expect(r.blocks).toEqual([]);
    expect(r.lines[0].lengths).toHaveLength(1);
    expect(r.lines[0].lengths[0]).toMatchObject({ stockLengthMm: 6000, bars: 13 });
    expect([...r.lines[0].lengths[0].fileLengthsMm].sort()).toEqual([5850, 6000]);
  });

  it('luật 17: dài chỉ còn 0 cây thì không thành nhóm', () => {
    const r = check(mix(10, 0), { demand });
    expect(r.lines[0].lengths.map((l) => l.stockLengthMm)).toEqual([6000]);
  });

  it('luật 17: hai dài bằng số cây thì ưu tiên cây chuẩn dù ngắn hơn', () => {
    const r = check(
      [
        sheetOf([{ counts: [5, 6], bars: 5 }], { name: 'a' }),
        sheetOf([{ counts: [5, 6], bars: 5 }], { stock: 6500, name: 'b' }),
      ],
      { oddBars: [{ materialId: 'm15', stockLengthMm: 6500, free: 5 }] },
    );
    expect(r.lines[0].purchaseLengthMm).toBe(6000);
  });

  it('luật 17: đều không chuẩn, bằng số cây thì lấy dài hơn', () => {
    const r = check(
      [
        sheetOf([{ counts: [5, 6], bars: 5 }], { stock: 5850, name: 'a' }),
        sheetOf([{ counts: [5, 6], bars: 5 }], { stock: 5900, name: 'b' }),
      ],
      { oddBars: odd(5) },
    );
    expect(r.lines[0].purchaseLengthMm).toBe(5900);
  });

  it('TC14 / luật 18, 28: cây 5850 nhắc đặt riêng (kiểu số Việt), vẫn lưu được', () => {
    const r = check([sheetOf([BASE], { stock: 5850 })]);
    expect(r.blocks).toEqual([]);
    expect(warnOf(r, 'LENGTH_CUSTOM')).toContain('5.850');
    expect(r.lines[0].purchaseLengthMm).toBe(5850);
    expect(r.canSave).toBe(true);
  });

  it('dài cây 5850,04 (sai số Excel) lấy số tròn, vì dài cây lưu theo mm nguyên', () => {
    const r = check([sheetOf([BASE], { stock: 5850.04 })]);
    expect(r.lines[0].purchaseLengthMm).toBe(5850);
    expect(r.canSave).toBe(true);
  });

  it('TC15 / luật 18: cây 5870 không phải bội 50 thì LENGTH_STEP', () => {
    const r = check([sheetOf([BASE], { stock: 5870 })]);
    expect(blockOf(r, 'LENGTH_STEP')).toContain('50');
    expect(r.canSave).toBe(false);
  });

  it('luật 18: 5870 là cây chuẩn riêng của loại sắt thì không chặn', () => {
    const r = check([sheetOf([BASE], { stock: 5870 })], {
      standardLengthsByMaterial: { m15: [5870] },
    });
    expect(r.blocks).toEqual([]);
    expect(warnCodes(r)).not.toContain('LENGTH_CUSTOM');
  });

  it.each([
    [450, true],
    [500, false],
    [20000, false],
    [20050, true],
  ])('luật 18: dài cây %s thì LENGTH_RANGE=%s', (stockLengthMm, blocked) => {
    const r = check(
      [sheetOf([BASE])],
      {},
      { lengths: [{ materialId: 'm15', fileLengthMm: 6000, stockLengthMm }] },
    );
    expect(blockCodes(r).includes('LENGTH_RANGE')).toBe(blocked);
  });

  it('luật 18: cây lẻ không xét bội 50, chỉ xét kho', () => {
    const r = check(
      [
        sheetOf([{ counts: [5, 6], bars: 10 }], { name: 'a' }),
        sheetOf([{ counts: [5, 6], bars: 2 }], { stock: 5870, name: 'b' }),
      ],
      {
        demand: [demandRow('m15', 600, 60), demandRow('m15', 450, 72)],
        oddBars: [{ materialId: 'm15', stockLengthMm: 5870, free: 2 }],
      },
    );
    expect(r.blocks).toEqual([]);
  });
});

describe('checkCutImport - đoạn (luật 19 - 24)', () => {
  const need55 = (stockFree: number) => [
    demandRow('m15', 600, 55, stockFree, 's600'),
    demandRow('m15', 450, 60, 0, 's450'),
  ];

  it('TC7: thiếu 5 đoạn, kho dư 3 thì chặn, câu nêu đủ hai số', () => {
    const r = check([sheetOf([BASE])], { demand: need55(3) });
    const msg = blockOf(r, 'SEGMENT_SHORT');
    expect(msg).toContain('thiếu 5');
    expect(msg).toContain('dư 3');
    expect(seg(r, 600)).toMatchObject({ cut: 50, fromStock: 0, delta: -5, status: 'SHORT' });
    expect(r.summary.shortSegments).toBe(5);
    expect(r.canSave).toBe(false);
  });

  it('TC6 / luật 21: thiếu 5, lấy 5 từ kho Phôi thì lưu được', () => {
    const r = check(
      [sheetOf([BASE])],
      { demand: need55(5) },
      { stockUse: [{ segmentSpecId: 's600', qty: 5 }] },
    );
    expect(r.blocks).toEqual([]);
    expect(seg(r, 600)).toMatchObject({ fromStock: 5, delta: 0, status: 'OK' });
    expect(r.summary.shortSegments).toBe(0);
    expect(r.canSave).toBe(true);
  });

  it.each([
    [100, 20, 5],
    [5, 3, 3],
    [2, 20, 2],
    [0, 20, 0],
  ])('luật 21: xin %s, kho %s -> fromStock %s (thiếu 5)', (qty, free, expected) => {
    const r = check(
      [sheetOf([BASE])],
      { demand: need55(free) },
      { stockUse: [{ segmentSpecId: 's600', qty }] },
    );
    expect(seg(r, 600).fromStock).toBe(expected);
  });

  it('luật 21: đoạn đã đủ thì không lấy kho', () => {
    const r = check(
      [sheetOf([BASE])],
      { demand: [demandRow('m15', 600, 50, 9, 's600'), demandRow('m15', 450, 60)] },
      { stockUse: [{ segmentSpecId: 's600', qty: 9 }] },
    );
    expect(seg(r, 600)).toMatchObject({ fromStock: 0, delta: 0 });
  });

  it('TC8: thừa đoạn thì nhắc SEGMENT_EXTRA, vẫn lưu', () => {
    const r = check([sheetOf([BASE])], {
      demand: [demandRow('m15', 600, 45), demandRow('m15', 450, 60)],
    });
    expect(warnCodes(r)).toContain('SEGMENT_EXTRA');
    expect(seg(r, 600)).toMatchObject({ delta: 5, status: 'EXTRA' });
    expect(r.canSave).toBe(true);
  });

  it('TC9: đoạn định mức không có thì chặn, nêu loại sắt và chiều dài', () => {
    const r = check([
      sheetOf([BASE]),
      sheetOf([{ counts: [3], bars: 2 }], {
        segments: [{ header: 'C1\nV15\n05 – LẠ', length: 700 }],
        name: 'lạ',
      }),
    ]);
    const msg = blockOf(r, 'SEGMENT_UNKNOWN');
    expect(msg).toContain('Sắt vuông 6zem');
    expect(msg).toContain('700');
    expect(seg(r, 700)).toMatchObject({ status: 'UNKNOWN', need: 0, cut: 6 });
    expect(seg(r, 700).segmentSpecId).toBeNull();
    expect(r.canSave).toBe(false);
  });

  it('TC10 / luật 20: đoạn chốt định mức không có thì ghi PIN, nhắc, vẫn lưu', () => {
    const pin: SegDef = { header: 'C1\nV15\n04 – CHỐT CHÂN', length: 40 };
    const r = check([
      sheetOf([{ counts: [5, 6, 2], bars: 10 }], { segments: [SEG_A, SEG_B, pin] }),
    ]);
    expect(r.blocks).toEqual([]);
    expect(seg(r, 40)).toMatchObject({ status: 'PIN', cut: 20 });
    expect(seg(r, 40).segmentSpecId).toBeNull();
    expect(warnOf(r, 'PIN')).toContain('40');
    expect(r.canSave).toBe(true);
  });

  it('luật 20: chốt mất chữ CHỐT ("V15 40") vẫn là đoạn chốt', () => {
    const bare: SegDef = { header: 'V15 40', length: 40 };
    const r = check([
      sheetOf([{ counts: [5, 6, 2], bars: 10 }], { segments: [SEG_A, SEG_B, bare] }),
    ]);
    expect(r.blocks).toEqual([]);
    expect(seg(r, 40)).toMatchObject({ status: 'PIN', cut: 20, names: ['Chốt'] });
    expect(r.canSave).toBe(true);
  });

  it('luật 20: đoạn chốt mà định mức có cỡ đó thì tính như đoạn thường', () => {
    const pin: SegDef = { header: 'C1\nV15\n04 – CHỐT CHÂN', length: 40 };
    const r = check(
      [sheetOf([{ counts: [5, 6, 2], bars: 10 }], { segments: [SEG_A, SEG_B, pin] })],
      {
        demand: [demandRow('m15', 600, 50), demandRow('m15', 450, 60), demandRow('m15', 40, 25)],
      },
    );
    expect(seg(r, 40)).toMatchObject({ status: 'SHORT', need: 25, cut: 20 });
    expect(blockCodes(r)).toContain('SEGMENT_SHORT');
  });

  it('luật 20: đoạn tận dụng tính như đoạn thường', () => {
    const salvage: SegDef = {
      header: 'C1\nV15\n03 – NẸP – TẬN DỤNG CÙI/DƯ (cắt tay)',
      length: 120,
      atEnd: true,
    };
    const sheets = [
      sheetOf([{ counts: [5, 6, 1], bars: 10 }], { segments: [SEG_A, SEG_B, salvage] }),
    ];
    const demand = [
      demandRow('m15', 600, 50),
      demandRow('m15', 450, 60),
      demandRow('m15', 120, 10),
    ];
    const r = check(sheets, { demand });
    expect(r.blocks).toEqual([]);
    expect(seg(r, 120)).toMatchObject({ cut: 10, status: 'OK' });
    expect(r.lines[0].columns.find((c) => c.cutLengthMm === 120)?.salvage).toBe(true);
    expect(blockCodes(check(sheets))).toContain('SEGMENT_UNKNOWN');
  });

  it.each([449.6, 450.4, 450.5])(
    'luật 19: đoạn %s lệch <= 0,5 với 1 cỡ định mức thì nhận, nhắc; columns và segments cùng dài định mức',
    (length) => {
      const r = check([
        sheetOf([{ counts: [5, 6], bars: 10, offcut: 100 }], {
          segments: [SEG_A, { ...SEG_B, length }],
        }),
      ]);
      expect(r.blocks).toEqual([]);
      expect(warnCodes(r)).toContain('LENGTH_ROUNDED');
      expect(seg(r, 450)).toMatchObject({ cut: 60, status: 'OK' });
      expect(r.lines[0].columns.map((c) => c.cutLengthMm)).toEqual([600, 450]);
    },
  );

  it('luật 19: phép tính vừa cây dùng chiều dài trong file', () => {
    // 6 đoạn 449,6 -> số tính lại 286,4; theo định mức 450 chỉ được 284.
    const r = check([
      sheetOf([{ counts: [5, 6], bars: 10, offcut: '286,4' }], {
        segments: [SEG_A, { ...SEG_B, length: 449.6 }],
      }),
    ]);
    expect(blockCodes(r)).not.toContain('PATTERN_TOO_LONG');
  });

  it('luật 19: lệch 0,6 mm thì là đoạn lạ', () => {
    const r = check([sheetOf([BASE], { segments: [SEG_A, { ...SEG_B, length: 450.6 }] })]);
    expect(blockCodes(r)).toContain('SEGMENT_UNKNOWN');
  });

  it('luật 19: có 2 cỡ định mức cùng gần thì không đoán', () => {
    const r = check([sheetOf([BASE], { segments: [SEG_A, { ...SEG_B, length: 450.4 }] })], {
      demand: [demandRow('m15', 600, 50), demandRow('m15', 450, 60), demandRow('m15', 450.8, 60)],
    });
    expect(blockCodes(r)).toContain('SEGMENT_UNKNOWN');
    expect(warnCodes(r)).not.toContain('LENGTH_ROUNDED');
  });

  it('luật 24: đủ đoạn mà kho còn dư cỡ đó thì nhắc STOCK_LEFT', () => {
    const demand = [demandRow('m15', 600, 50, 7), demandRow('m15', 450, 60)];
    const r = check([sheetOf([BASE])], { demand });
    expect(warnCodes(r)).toContain('STOCK_LEFT');
  });

  it('luật 24: bảng còn thiếu đoạn thì không nhắc đoạn dư (câu báo thiếu đã nói kho còn bao nhiêu)', () => {
    const demand = [demandRow('m15', 600, 50, 7), demandRow('m15', 450, 70)];
    const r = check([sheetOf([BASE])], { demand });
    expect(blockCodes(r)).toContain('SEGMENT_SHORT');
    expect(warnCodes(r)).not.toContain('STOCK_LEFT');
  });

  describe('luật 24: kho Phôi còn cây lẻ mà file chưa dùng', () => {
    const bar = (stockLengthMm: number, free: number, materialId = 'm15') => ({
      materialId,
      stockLengthMm,
      free,
    });

    it('bảng đủ đoạn: nhắc chung một câu với đoạn dư, cây dài trước, không gắn loại sắt nào', () => {
      const r = check([sheetOf([BASE])], {
        demand: [demandRow('m15', 600, 50, 7), demandRow('m15', 450, 60)],
        oddBars: [bar(1200, 5), bar(4500, 3)],
      });
      expect(r.canSave).toBe(true);
      const left = r.warnings.filter((w) => w.code === 'STOCK_LEFT');
      expect(left).toEqual([
        {
          code: 'STOCK_LEFT',
          message:
            'Kho Phôi đang dư 7 đoạn 600 mm (Sắt vuông 6zem · 15), 3 cây 4.500 mm (Sắt vuông 6zem · 15), 5 cây 1.200 mm (Sắt vuông 6zem · 15) dùng được cho đơn này. File đã trừ chưa?',
        },
      ]);
    });

    it('bảng thiếu đoạn vẫn nhắc cây lẻ; còn lỗi khác thì chưa nhắc', () => {
      const demand = [demandRow('m15', 600, 50, 7), demandRow('m15', 450, 70)];
      const r = check([sheetOf([BASE])], { demand, oddBars: [bar(1200, 5)] });
      expect(blockCodes(r)).toEqual(['SEGMENT_SHORT']);
      expect(warnOf(r, 'STOCK_LEFT')).toContain(
        'đang dư 5 cây 1.200 mm (Sắt vuông 6zem · 15) dùng',
      );
      const other = check([sheetOf([BASE], { stock: 5870 })], { oddBars: [bar(1200, 5)] });
      expect(blockCodes(other)).toEqual(['LENGTH_STEP']);
      expect(warnCodes(other)).not.toContain('STOCK_LEFT');
    });

    it('không nhắc cây chuẩn, cây ngắn hơn mọi đoạn cần, loại sắt file không có, cây lệnh đã mua', () => {
      const r = check([sheetOf([BASE])], {
        oddBars: [bar(6000, 9), bar(400, 9), bar(1200, 9, 'mh'), bar(5850, 9), bar(1200, 0)],
        boughtBars: [{ materialId: 'm15', stockLengthMm: 5850, bars: 9 }],
      });
      expect(warnCodes(r)).not.toContain('STOCK_LEFT');
    });

    it('file đã dùng cây dài đó thì không nhắc', () => {
      const r = check(
        [
          sheetOf([{ counts: [5, 6], bars: 9 }], { name: 'a' }),
          sheetOf([{ counts: [1, 1], bars: 2 }], { stock: 1200, name: 'b' }),
        ],
        {
          demand: [demandRow('m15', 600, 47), demandRow('m15', 450, 56)],
          oddBars: [bar(1200, 5)],
        },
      );
      expect(r.blocks).toEqual([]);
      expect(warnCodes(r)).not.toContain('STOCK_LEFT');
    });
  });

  it('segments xếp SHORT, UNKNOWN, EXTRA, PIN, OK', () => {
    const r = check(
      [
        sheetOf([{ counts: [5, 6, 1, 1, 1], bars: 10 }], {
          segments: [
            SEG_A,
            SEG_B,
            { header: 'C1\nV15\n05 – LẠ', length: 100 },
            { header: 'D1\nV15\n06 – CHỐT', length: 40 },
            { header: 'E1\nV15\n07 – ĐỦ', length: 200 },
          ],
        }),
      ],
      {
        demand: [demandRow('m15', 600, 55), demandRow('m15', 450, 40), demandRow('m15', 200, 10)],
      },
    );
    expect(r.segments.map((s) => s.status)).toEqual(['SHORT', 'UNKNOWN', 'EXTRA', 'PIN', 'OK']);
  });

  it('cột của dòng sắt: đoạn dài trước, cùng dài theo ký hiệu; counts trỏ đúng cột', () => {
    const r = check(
      [
        sheetOf([{ counts: [6, 3, 2], bars: 10 }], {
          segments: [
            SEG_B,
            { header: 'B1\nV15\n02 – NAN', length: 600 },
            { header: 'A1\nV15\n01 – KHUNG', length: 600 },
          ],
        }),
      ],
      { demand: [demandRow('m15', 600, 50), demandRow('m15', 450, 60)] },
    );
    const { columns, patterns } = r.lines[0];
    expect(columns.map((c) => [c.cutLengthMm, c.symbol])).toEqual([
      [600, 'A1'],
      [600, 'B1'],
      [450, 'B1'],
    ]);
    const byKey = new Map(patterns[0].counts.map((c) => [c.columnKey, c.count]));
    expect(columns.map((c) => byKey.get(c.key))).toEqual([2, 3, 6]);
    expect(new Set(columns.map((c) => c.key)).size).toBe(3);
  });
});

// 29/12/2026: tool chừa đoạn V14 dưới 120 mm ra khỏi lệnh cắt, xưởng cắt tay từ phôi dư. Người nhập khai số đó thì lưu được.
describe('checkCutImport - đoạn V14 ngắn cắt tay từ phôi dư', () => {
  const v14 = (short: number, stockFree = 0, length = 100): Partial<CutCheckContext> => ({
    demand: [
      demandRow('m14', 600, 50, 0, 's600'),
      demandRow('m14', 450, 60, 0, 's450'),
      demandRow('m14', length, short, stockFree, 'sNgan'),
    ],
  });
  const sheet = sheetOf([BASE], { spec: 'V14x0.6' });
  const declared = (qty: number): CutImportEdits => ({
    manualCut: [{ segmentSpecId: 'sNgan', qty }],
  });

  it('chưa khai thì vẫn báo thiếu, dòng đoạn cho biết khai được', () => {
    const r = check([sheet], v14(40));
    expect(blockCodes(r)).toEqual(['SEGMENT_SHORT']);
    expect(seg(r, 100, 'm14')).toMatchObject({ delta: -40, manualCut: 0, canCutByHand: true });
    expect(seg(r, 600, 'm14').canCutByHand).toBe(false);
    expect(r.canSave).toBe(false);
  });

  it('sửa mọi kiểu V14 về 0 cây thì không khai được: Phôi không có cây nào để báo cắt', () => {
    const none = sheetOf([{ ...BASE, bars: 0 }], { spec: 'V14x0.6' });
    const demand = [
      demandRow('m15', 600, 50, 0, 's15a'),
      demandRow('m15', 450, 60, 0, 's15b'),
      demandRow('m14', 100, 40, 0, 'sNgan'),
    ];
    const r = check([sheetOf([BASE]), none], { demand }, declared(40));
    expect(seg(r, 100, 'm14')).toMatchObject({ manualCut: 0, canCutByHand: false, delta: -40 });
    expect(r.canSave).toBe(false);
  });

  it('khai đủ số thiếu thì lưu được', () => {
    const r = check([sheet], v14(40), declared(40));
    expect(r.blocks).toEqual([]);
    expect(seg(r, 100, 'm14')).toMatchObject({ cut: 0, manualCut: 40, delta: 0, status: 'OK' });
    expect(r.summary.shortSegments).toBe(0);
    expect(r.canSave).toBe(true);
  });

  it('khai ít hơn số thiếu thì còn báo phần chưa khai; khai dư thì chỉ lấy đúng số thiếu', () => {
    const less = check([sheet], v14(40), declared(30));
    expect(blockOf(less, 'SEGMENT_SHORT')).toContain('thiếu 10');
    expect(less.canSave).toBe(false);
    const more = check([sheet], v14(40), declared(90));
    expect(seg(more, 100, 'm14')).toMatchObject({ manualCut: 40, delta: 0 });
  });

  it('file đã có một phần (cột TẬN DỤNG) thì chỉ khai phần còn thiếu', () => {
    const mixed = sheetOf([{ counts: [5, 6, 1], bars: 10, offcut: 183 }], {
      spec: 'V14x0.6',
      segments: [SEG_A, SEG_B, { header: 'C1\nV14\n03 – NGẮN', length: 100 }],
    });
    const r = check([mixed], v14(40), declared(40));
    expect(seg(r, 100, 'm14')).toMatchObject({ cut: 10, manualCut: 30, delta: 0 });
  });

  it('lấy từ kho Phôi trước, phần còn lại mới cắt tay', () => {
    const r = check([sheet], v14(40, 15), {
      ...declared(40),
      stockUse: [{ segmentSpecId: 'sNgan', qty: 15 }],
    });
    expect(seg(r, 100, 'm14')).toMatchObject({ fromStock: 15, manualCut: 25, delta: 0 });
    expect(r.canSave).toBe(true);
  });

  it.each([
    [119.9, true],
    [120, false],
    [450.5, false],
  ])('đoạn V14 %s mm: khai được = %s', (length, allowed) => {
    const r = check([sheet], v14(40, 0, length), declared(40));
    expect(seg(r, length, 'm14')).toMatchObject({
      canCutByHand: allowed,
      manualCut: allowed ? 40 : 0,
    });
    expect(r.canSave).toBe(allowed);
  });

  it('loại sắt khác thì không khai được dù đoạn ngắn', () => {
    const r = check(
      [sheetOf([BASE])],
      { demand: [...buildContext().demand, demandRow('m15', 100, 40, 0, 'sNgan')] },
      declared(40),
    );
    expect(seg(r, 100)).toMatchObject({ canCutByHand: false, manualCut: 0, status: 'SHORT' });
    expect(r.canSave).toBe(false);
  });

  it('file không có cả loại V14 thì vẫn báo thiếu loại sắt, khai cắt tay không bỏ qua được', () => {
    const r = check(
      [sheetOf([BASE])],
      { demand: [...buildContext().demand, demandRow('m14', 100, 40, 0, 'sNgan')] },
      declared(40),
    );
    expect(blockCodes(r)).toEqual(['STEEL_MISSING']);
    expect(r.canSave).toBe(false);
  });

  it('khai cắt tay thì đổi mã kiểm; khai cho đoạn không thiếu thì không đổi', () => {
    const none = check([sheet], v14(40)).checkHash;
    expect(check([sheet], v14(40), declared(40)).checkHash).not.toBe(none);
    expect(check([sheet], v14(40), declared(30)).checkHash).not.toBe(
      check([sheet], v14(40), declared(40)).checkHash,
    );
    const other = { manualCut: [{ segmentSpecId: 's600', qty: 5 }] };
    expect(check([sheet], v14(40), other).checkHash).toBe(none);
  });

  it('đoạn đã khai cắt tay thì không nhắc kho còn dư đoạn đó', () => {
    const r = check([sheet], v14(40, 15), declared(40));
    expect(warnCodes(r)).not.toContain('STOCK_LEFT');
  });
});

describe('checkCutImport - máy, số bó, nháp (luật 25, mục 6.4)', () => {
  const auto = (bars: number, bundle?: string, over: Partial<SheetDef> = {}): SheetDef[] => [
    sheetOf([{ counts: [5, 6], bars, bundle }], {
      machine: 'TU_DONG',
      bundleColumn: bundle !== undefined,
      ...over,
    }),
  ];
  const factors: Partial<CutCheckContext> = {
    bundleFactorsBySpec: { V15: [10] },
    defaultBundleFactors: [25],
  };
  const bundlesOf = (r: CutCheckResult) => r.lines[0].patterns[0].bundles;

  it('luật 25: cột SỐ BÓ khớp số cây thì giữ nguyên, không nhắc', () => {
    const r = check(auto(75, 'bó 42 + bó 33'), factors);
    expect(bundlesOf(r)).toEqual({ '42': 1, '33': 1 });
    expect(warnCodes(r)).not.toContain('BUNDLE');
  });

  it('luật 25: tổng số bó lệch số cây thì chia lại theo bảng và nhắc BUNDLE', () => {
    const r = check(auto(75, 'bó 42'), factors);
    expect(bundlesOf(r)).toEqual({ '10': 7, '1': 5 });
    expect(warnCodes(r)).toContain('BUNDLE');
  });

  it('luật 25: người nhập sửa số cây thì chia bó theo số mới', () => {
    const sheets = auto(75, 'bó 42 + bó 33');
    const id = check(sheets, factors).lines[0].patterns[0].id;
    const r = check(sheets, factors, { bars: { [id]: 20 } });
    expect(bundlesOf(r)).toEqual({ '10': 2 });
    expect(r.lines[0].patterns[0]).toMatchObject({ bars: 20, barsInFile: 75 });
  });

  it('luật 25: không có cột SỐ BÓ thì chia theo bảng của quy cách', () => {
    expect(bundlesOf(check(auto(23), factors))).toEqual({ '10': 2, '1': 3 });
  });

  it('luật 25: bảng quy cách rỗng thì dùng hệ số mặc định', () => {
    const r = check(auto(53), { defaultBundleFactors: [25] });
    expect(bundlesOf(r)).toEqual({ '25': 2, '1': 3 });
  });

  it('luật 25: bảng có dữ liệu mà thiếu quy cách thì cắt lẻ hết', () => {
    const r = check(auto(23), {
      bundleFactorsBySpec: { V16: [10] },
      defaultBundleFactors: [10],
    });
    expect(bundlesOf(r)).toEqual({ '1': 23 });
  });

  it('luật 25: máy gật gù ghi cây lẻ, laser không có số bó', () => {
    expect(bundlesOf(check(auto(12, undefined, { machine: 'GAT_GU' }), factors))).toEqual({
      '1': 12,
    });
    expect(bundlesOf(check([sheetOf([BASE])], factors))).toBeNull();
  });

  it('mục 6.4: xưởng không có máy laser mà file có laser thì nhắc NO_LASER', () => {
    const workshop = { name: 'Xưởng Mẫu', hasLaser: false };
    const r = check([sheetOf([BASE])], { workshop });
    expect(warnCodes(r)).toContain('NO_LASER');
    expect(r.canSave).toBe(true);
    expect(warnCodes(check(auto(10), { workshop }))).not.toContain('NO_LASER');
  });

  it('mã đang có bảng cắt khác chờ tạo lệnh thì nhắc HAS_DRAFT', () => {
    const r = check([sheetOf([BASE])], { draftSkuCodes: ['SKU-MAU'] });
    expect(warnOf(r, 'HAS_DRAFT')).toContain('SKU-MAU');
  });
});

describe('checkCutImport - hao (luật 26)', () => {
  it('chỉ còn 1 số: mọi khúc thừa, ngắn hay dài, chia tổng dài cây', () => {
    const r = check(
      [
        sheetOf([
          { counts: [5, 6], bars: 10, offcut: 50 },
          { counts: [5, 6], bars: 5, offcut: 200 },
        ]),
      ],
      { demand: [demandRow('m15', 600, 75), demandRow('m15', 450, 90)] },
    );
    // (10*50 + 5*200) / (15*6000) = 1,667 %
    expect([r.lines[0].wastePct, r.summary.wastePct]).toEqual([1.67, 1.67]);
  });

  it('mỗi loại sắt 1 số, số chung tính theo tổng dài cây chứ không chia đều', () => {
    const r = check(
      [
        sheetOf([{ counts: [5, 6], bars: 10, offcut: 240 }]),
        sheetOf([{ counts: [5, 6], bars: 2, offcut: 60 }], { spec: 'H13x26x0.8', name: 'hộp' }),
      ],
      {
        demand: [
          demandRow('m15', 600, 50),
          demandRow('m15', 450, 60),
          demandRow('mh', 600, 10),
          demandRow('mh', 450, 12),
        ],
      },
    );
    expect(r.lines.map((l) => [l.materialId, l.wastePct])).toEqual([
      ['m15', 4],
      ['mh', 1],
    ]);
    expect(r.summary.wastePct).toBe(3.5); // (2400 + 120) / 72000
  });

  it('kiểu hỏng (dư không khớp dài cây) không tính vào hao', () => {
    const r = check([
      sheetOf([
        { counts: [5, 6], bars: 10, offcut: 100 },
        { counts: [5, 6], bars: 10, offcut: 4000 },
      ]),
    ]);
    expect(r.summary).toMatchObject({ hasBadPattern: true, wastePct: 1.67 }); // 100 / 6000
    expect(r.lines[0]).toMatchObject({ hasBadPattern: true, wastePct: 1.67 });
  });

  it('kiểu dài hơn cây không kéo hao xuống', () => {
    const r = check(
      [
        sheetOf([
          { counts: [5, 6], bars: 6, offcut: 114 },
          { counts: [5, 6], bars: 4, offcut: 258 },
        ]),
      ],
      {},
      { lengths: [{ materialId: 'm15', fileLengthMm: 6000, stockLengthMm: 5800 }] },
    );
    expect(r.lines[0].patterns.map((p) => p.offcutMm)).toEqual([-86, 58]);
    expect(r.summary.wastePct).toBe(1); // 58 / 5800
  });

  it('hao cao cỡ nào cũng không nhắc, không chặn', () => {
    // cây 6000 chỉ cắt 1 đoạn 600
    const r = check([sheetOf([{ counts: [1, 0], bars: 50 }])], {
      demand: [demandRow('m15', 600, 50)],
    });
    expect(r.summary.wastePct).toBeGreaterThan(80);
    expect(r).toMatchObject({ canSave: true, blocks: [], warnings: [] });
  });
});

describe('checkCutImport - checkHash (luật 27)', () => {
  const demand = [
    demandRow('m15', 600, 55, 5, 's600'),
    demandRow('m15', 450, 60),
    demandRow('mh', 600, 50),
    demandRow('mh', 450, 60),
  ];
  const a = sheetOf([BASE]);
  const b = sheetOf([BASE], { spec: 'H13x26x0.8' });
  const run = (
    files: CutImportFileInput[],
    context: Partial<CutCheckContext> = {},
    edits?: CutImportEdits,
  ): string =>
    checkCutImport({ files, context: buildContext({ demand, ...context }), edits }).checkHash;
  const files = [buildFile('a', [a]), buildFile('b', [b])];
  const base = run(files);

  it('luật 27: có dạng sha256 và ổn định giữa hai lần chạy', () => {
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(run(files)).toBe(base);
  });

  it('luật 27: đổi key, tên file, tên sheet thì không đổi mã', () => {
    const renamed = [
      buildFile('x', [{ ...a, name: 'đổi' }], 'khac.xlsx'),
      buildFile('y', [{ ...b, name: 'đổi 2' }], 'khac2.xlsx'),
    ];
    expect(run(renamed)).toBe(base);
  });

  it('luật 27: xếp file theo thứ tự khác ra cùng mã', () => {
    expect(run([files[1], files[0]])).toBe(base);
  });

  it('luật 27: thứ tự 2 file cùng loại sắt cũng không đổi mã', () => {
    const c = buildFile('c', [sheetOf([{ counts: [4, 7], bars: 2 }])]);
    expect(run([files[0], c, files[1]])).toBe(run([c, files[1], files[0]]));
  });

  it('luật 27: đổi số cây thì đổi mã', () => {
    const other = [buildFile('a', [sheetOf([{ counts: [5, 6], bars: 11 }])]), files[1]];
    expect(run(other)).not.toBe(base);
  });

  it('luật 27: định mức đổi (số cần hoặc segmentSpecId) thì đổi mã', () => {
    const need = [{ ...demand[0], need: 56 }, ...demand.slice(1)];
    const spec = [{ ...demand[0], segmentSpecId: 'khác' }, ...demand.slice(1)];
    expect(run(files, { demand: need })).not.toBe(base);
    expect(run(files, { demand: spec })).not.toBe(base);
  });

  it('luật 27: hao đổi mà bảng cắt vẫn vậy thì không đổi mã', () => {
    const at = (offcut: string | number) =>
      check([sheetOf([{ counts: [5, 6], bars: 10, offcut }])], { demand });
    // Ô Dư trống: ERP tự tính ra đúng 284 nên bảng cắt như nhau, nhưng kiểu đó bị coi là hỏng nên hao = 0.
    const [blank, filled] = [at(''), at(284)];
    expect([blank.summary.wastePct, filled.summary.wastePct]).toEqual([0, 4.73]);
    expect(blank.checkHash).toBe(filled.checkHash);
  });

  it('luật 27: lấy kho thì đổi mã', () => {
    expect(run(files, {}, { stockUse: [{ segmentSpecId: 's600', qty: 5 }] })).not.toBe(base);
  });

  it('luật 27: số tồn (stockFree) không nằm trong mã', () => {
    const more = [{ ...demand[0], stockFree: 99 }, ...demand.slice(1)];
    expect(run(files, { demand: more })).toBe(base);
  });
});

// 30/12/2026: đoạn cắt xéo hai đầu, xếp xuôi ngược và chung một đường cắt nên mỗi đoạn chiếm ít hơn chiều dài.
// Cây 6000, tề 5, lưỡi 1, sắt 15: 48 đoạn 130 cắt thẳng thì hụt 293; 48 đoạn có 47 đường cắt chung, bớt tối đa 47 x 15 = 705 nên dư nhiều nhất 412.
describe('checkCutImport - đoạn cắt xéo', () => {
  const MITER: SegDef = { header: 'K1\nV15x0.6 (cắt xéo, 1 lỗ)\n01.1 – MẶT BÀN', length: 130 };
  const STRAIGHT: SegDef = { header: 'K1\nV15x0.6 (1 lỗ)\n01.1 – MẶT BÀN', length: 130 };
  const run = (segments: SegDef[], pattern: PatDef, demand: [number, number][]) =>
    check([sheetOf([pattern], { segments })], {
      demand: demand.map(([length, need]) => demandRow('m15', length, need)),
    });

  it('xếp lồng nên số dư lớn hơn cách tính cắt thẳng: lưu được, giữ số dư của file, ghi số mm mỗi đoạn chiếm', () => {
    const r = run([MITER], { counts: [48], bars: 10, offcut: 300 }, [[130, 480]]);
    expect(r.blocks).toEqual([]);
    expect(r.canSave).toBe(true);
    expect(r.lines[0].patterns[0]).toMatchObject({ offcutMm: 300, bad: false });
    // 130 - (300 + 293) / 48 = 117,646
    expect(seg(r, 130)).toMatchObject({ need: 480, cut: 480, delta: 0, barMm: 117.64 });
  });

  it('cùng số liệu mà tiêu đề không ghi cắt xéo thì vẫn chặn', () => {
    const r = run([STRAIGHT], { counts: [48], bars: 10, offcut: 300 }, [[130, 480]]);
    expect(blockCodes(r)).toEqual(['PATTERN_TOO_LONG']);
  });

  it('dư nhiều hơn mức xếp lồng được (bề rộng cây sắt mỗi đường cắt chung) thì vẫn chặn', () => {
    expect(run([MITER], { counts: [48], bars: 10, offcut: 412 }, [[130, 480]]).blocks).toEqual([]);
    const r = run([MITER], { counts: [48], bars: 10, offcut: 413 }, [[130, 480]]);
    expect(blockOf(r, 'PATTERN_TOO_LONG')).toContain('số dư trong file không khớp dài cây');
  });

  it('số dư âm vẫn chặn', () => {
    const r = run([MITER], { counts: [48], bars: 10, offcut: -1 }, [[130, 480]]);
    expect(blockOf(r, 'PATTERN_TOO_LONG')).toContain('các đoạn không vừa cây');
  });

  it('cắt xéo mà không xếp lồng: tính như đoạn thẳng, không ghi số mm riêng', () => {
    // 5995 - 40 x 131 = 755
    const r = run([MITER], { counts: [40], bars: 10, offcut: 755 }, [[130, 400]]);
    expect(r.blocks).toEqual([]);
    expect(seg(r, 130)).not.toHaveProperty('barMm');
  });

  it('kiểu cắt có cả đoạn thẳng: chỉ đoạn xéo được bớt', () => {
    const plain: SegDef = { header: 'A1\nV15x0.6\n01.2 – KHUNG', length: 600 };
    // Cắt thẳng: 5995 - 5 x 601 - 20 x 131 = 370; bớt nhiều nhất 19 x 15 = 285.
    const demand: [number, number][] = [
      [600, 50],
      [130, 200],
    ];
    const r = run([plain, MITER], { counts: [5, 20], bars: 10, offcut: 600 }, demand);
    expect(r.blocks).toEqual([]);
    expect(seg(r, 130)).toMatchObject({ barMm: 118.5 });
    expect(seg(r, 600)).not.toHaveProperty('barMm');
    const over = run([plain, MITER], { counts: [5, 20], bars: 10, offcut: 656 }, demand);
    expect(blockCodes(over)).toEqual(['PATTERN_TOO_LONG']);
  });

  it('cây chỉ có 1 đoạn xéo: không có đường cắt chung nên không được bớt', () => {
    const plain: SegDef = { header: 'A1\nV15x0.6\n01.2 – KHUNG', length: 600 };
    const rest: SegDef = { header: 'B1\nV15x0.6\n01.3 – CHÂN', length: 464 };
    // 5995 - 9 x 601 - 465 - 131 = -10: thật ra hụt 10 mm.
    const r = run([plain, rest, MITER], { counts: [9, 1, 1], bars: 10, offcut: 5 }, [
      [600, 90],
      [464, 10],
      [130, 10],
    ]);
    expect(blockCodes(r)).toEqual(['PATTERN_TOO_LONG']);
  });

  it('có thêm đoạn TẬN DỤNG, ô Dư ghi số âm: vẫn lưu được khi phần xếp lồng đủ bù', () => {
    const salvage: SegDef = {
      header: 'C1\nV15\n03 – NẸP – TẬN DỤNG CÙI/DƯ (cắt tay)',
      length: 100,
    };
    const demand: [number, number][] = [
      [130, 480],
      [100, 10],
    ];
    const r = run([MITER, salvage], { counts: [48, 1], bars: 10, offcut: -20 }, demand);
    expect(r.blocks).toEqual([]);
    expect(r.lines[0].patterns[0]).toMatchObject({ offcutMm: 0, bad: false });
    // 53 đoạn xéo: 5995 - 53 x 131 - 101 = -1049, bớt tối đa 52 x 15 = 780 vẫn hụt 269.
    const over = run([MITER, salvage], { counts: [53, 1], bars: 10, offcut: -20 }, [
      [130, 530],
      [100, 10],
    ]);
    expect(blockOf(over, 'PATTERN_TOO_LONG')).toContain('hụt 269 mm');
  });

  it('có đoạn TẬN DỤNG: chỉ nới thêm phần kẹp cuối cây, không bỏ qua ô Dư của file', () => {
    const salvage: SegDef = {
      header: 'C1\nV15\n03 – NẸP – TẬN DỤNG CÙI/DƯ (cắt tay)',
      length: 100,
    };
    const at = (offcut: number, stockLengthMm?: number) =>
      check(
        [sheetOf([{ counts: [48, 1], bars: 10, offcut }], { segments: [MITER, salvage] })],
        { demand: [demandRow('m15', 130, 480), demandRow('m15', 100, 10)] },
        stockLengthMm
          ? { lengths: [{ materialId: 'm15', fileLengthMm: 6000, stockLengthMm }] }
          : undefined,
      );
    expect(at(-60).blocks).toEqual([]);
    expect(blockOf(at(-61), 'PATTERN_TOO_LONG')).toContain('hụt 1 mm');
    expect(blockOf(at(10, 5700), 'PATTERN_TOO_LONG')).toContain('hụt 230 mm');
  });

  it('số mm mỗi đoạn làm tròn xuống để tổng không vượt dài cây', () => {
    // 130 - 293 / 48 = 123,8958
    const r = run([MITER], { counts: [48], bars: 10, offcut: 0 }, [[130, 480]]);
    const barMm = seg(r, 130).barMm ?? 0;
    expect(barMm).toBe(123.89);
    expect(48 * (barMm + 1)).toBeLessThanOrEqual(5995);
  });

  it('cùng một cỡ có đoạn xéo và đoạn thẳng: ghi số mm trung bình', () => {
    const r = check(
      [
        sheetOf([{ counts: [48], bars: 10, offcut: 300 }], { name: 'xeo', segments: [MITER] }),
        sheetOf([{ counts: [40], bars: 12, offcut: 755 }], { name: 'thang', segments: [STRAIGHT] }),
      ],
      { demand: [demandRow('m15', 130, 960)] },
    );
    expect(r.blocks).toEqual([]);
    // 480 đoạn bớt 12,354 mm chia cho 960 đoạn.
    expect(seg(r, 130).barMm).toBe(123.82);
  });

  it('đổi số mm mỗi đoạn chiếm thì mã kiểm đổi', () => {
    const a = run([MITER], { counts: [40], bars: 10, offcut: 755 }, [[130, 400]]);
    const b = run([STRAIGHT], { counts: [40], bars: 10, offcut: 755 }, [[130, 400]]);
    const c = run([MITER], { counts: [40], bars: 10, offcut: 800 }, [[130, 400]]);
    expect(a.checkHash).toBe(b.checkHash);
    expect(c.checkHash).not.toBe(a.checkHash);
  });
});
