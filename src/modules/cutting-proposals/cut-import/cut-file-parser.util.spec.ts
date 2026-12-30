import {
  buildFile,
  buildSheet,
  plainSheet,
  SEG_A,
  SEG_B,
  SheetDef,
} from '../../../../test/fixtures/cut-grid.fixture';
import { parseBundleText, parseCutFile, summarizeCutFile } from './cut-file-parser.util';
import type { ParsedCutSheet } from './cut-import.types';

type OkSheet = Extract<ParsedCutSheet, { status: 'OK' }>;

const ONE: SheetDef = { patterns: [{ counts: [5, 6] }] };

function okSheet(def: SheetDef): OkSheet {
  const sheet = parseCutFile(buildFile('f1', [def])).sheets[0];
  if (sheet.status !== 'OK') throw new Error(`Sheet không OK mà ${sheet.status}`);
  return sheet;
}

const statusOf = (sheet: { name: string; rows: string[][] }): string =>
  parseCutFile(buildFile('f1', [sheet])).sheets[0].status;

describe('parseBundleText (số bó)', () => {
  it.each([
    ['2 bó 42 + bó 33', { '42': 2, '33': 1 }],
    ['bó 24 + lẻ 1 cây', { '24': 1, '1': 1 }],
    ['lẻ 5 cây', { '1': 5 }],
  ])('mục 5.2 số bó: "%s"', (input, expected) => {
    expect(parseBundleText(input)).toEqual(expected);
  });

  it.each(['', '   ', 'không rõ'])('mục 5.2 số bó: "%s" không đọc được thì null', (input) => {
    expect(parseBundleText(input)).toBeNull();
  });
});

describe('parseCutFile - máy, loại sắt, dài cây (luật 2)', () => {
  it('luật 2: đọc máy laser, loại sắt, dài cây, lưỡi, tề đầu từ ô A3', () => {
    const sheet = okSheet(ONE);
    expect(sheet).toMatchObject({
      machine: 'LASER',
      specText: 'V15x0.6',
      stockLengthMm: 6000,
      kerfMm: 1,
      trimMm: 5,
    });
  });

  it.each([
    ['LASER 2', 'LASER'],
    ['MÁY CẮT TỰ ĐỘNG 1', 'TU_DONG'],
    ['MÁY CNC', 'TU_DONG'],
    ['MÁY GẬT GÙ', 'GAT_GU'],
  ])('luật 2: đầu ô A3 "%s" là máy %s', (label, machine) => {
    const a3 = `${label}: Sắt V15x0.6 – cây 5850mm  ||  Lưỡi 1mm  ||  Tề đầu 5mm`;
    expect(okSheet({ ...ONE, a3 })).toMatchObject({ machine, stockLengthMm: 5850 });
  });

  it('luật 2: không phân biệt hoa thường, nhận gạch ngắn và khoảng trắng thừa', () => {
    const a3 = '  laze 1:   sắt V15x0.6  -  CÂY  5850 mm || lưỡi 3 mm || tề đầu 10 mm';
    expect(okSheet({ ...ONE, a3 })).toMatchObject({
      machine: 'LASER',
      specText: 'V15x0.6',
      stockLengthMm: 5850,
      kerfMm: 3,
      trimMm: 10,
    });
  });

  it.each([
    'MÁY LẠ 1: Sắt V15x0.6 – cây 5850mm',
    'LAZE 1: cây 5850mm',
    'LAZE 1: Sắt V15x0.6 – dài chưa rõ',
    '',
  ])('luật 2: ô A3 "%s" thì SHEET_BAD', (a3) => {
    expect(statusOf(buildSheet({ ...ONE, a3: a3 || ' ' }))).toBe('SHEET_BAD');
  });

  it('luật 2: sheet không có dòng "Kiểu" thì SKIPPED, sheet còn lại vẫn đọc', () => {
    const parsed = parseCutFile(buildFile('f1', [plainSheet(), ONE]));
    expect(parsed.sheets.map((s) => s.status)).toEqual(['SKIPPED', 'OK']);
    expect(parsed.unreadable).toBe(false);
  });

  it('luật 2: ô chứa "HÀN NỐI ĐUÔI" thì WELD_JOIN', () => {
    const sheet = buildSheet({ ...ONE, footer: [['Hàn nối đuôi: 3 cây không đủ phôi kẹp']] });
    expect(statusOf(sheet)).toBe('WELD_JOIN');
  });

  it('luật 2: sheet "SAU HÀN NỐI" không có dòng "Kiểu" vẫn là WELD_JOIN', () => {
    const sheet = {
      name: 'SAU HÀN NỐI',
      rows: [['CÔNG TY MẪU'], ['SAU HÀN NỐI – CẮT LASER TIẾP GHẾ MẪU'], ['x'], [''], ['STT']],
    };
    expect(statusOf(sheet)).toBe('WELD_JOIN');
  });
});

describe('parseCutFile - cột, kiểu cắt (luật 1, 3, 4, 5, 6)', () => {
  it('luật 1: dấu phẩy là phần lẻ ở chiều dài đoạn và ô Dư', () => {
    const sheet = okSheet({
      segments: [{ ...SEG_A, length: '600,5' }],
      patterns: [{ counts: [5], offcut: '12,5', bars: '7' }],
    });
    expect(sheet.patterns[0]).toMatchObject({ offcutMm: 12.5, bars: 7 });
    expect(sheet.patterns[0].segments[0].cutLengthMm).toBe(600.5);
  });

  it.each(['', 'abc', '2.5', '2,5', '-1'])('luật 1: ô Số cây "%s" thì bars null', (bars) => {
    expect(okSheet({ patterns: [{ counts: [5, 6], bars }] }).patterns[0].bars).toBeNull();
  });

  it('luật 1: Số cây 0 là số hợp lệ, ô Dư trống thì null', () => {
    const sheet = okSheet({ patterns: [{ counts: [5, 6], bars: 0, offcut: '' }] });
    expect(sheet.patterns[0]).toMatchObject({ bars: 0, offcutMm: null });
  });

  it.each([
    ['-17', -17],
    ['-16,5', -16.5],
  ])('luật 1: ô Dư "%s" đọc ra số âm', (offcut, value) => {
    expect(okSheet({ patterns: [{ counts: [5, 6], offcut }] }).patterns[0].offcutMm).toBe(value);
  });

  it('luật 3: cột đoạn tên "DƯỚI…" không bị đọc thành cột Dư', () => {
    const sheet = okSheet({
      segments: [{ header: 'DƯỚI TRÁI 1.STEP', length: 600 }, SEG_B],
      patterns: [{ counts: [5, 6], bars: 10, offcut: 261 }],
    });
    expect(sheet.patterns[0].offcutMm).toBe(261);
    expect(sheet.patterns[0].segments.map((s) => [s.cutLengthMm, s.count])).toEqual([
      [600, 5],
      [450, 6],
    ]);
  });

  it('luật 3: cột đoạn tìm theo tiêu đề, cột phụ đổi vị trí và có số ở dòng DÀI không thành đoạn', () => {
    const def: SheetDef = {
      patterns: [{ counts: [5, 6], bars: 9, offcut: 261, note: 'ghi chú', bundle: 'lẻ 9 cây' }],
      metaOrder: ['bars', 'note', 'offcut', 'bundle', 'totalCuts', 'cuts', 'pieces'],
    };
    const sheet = buildSheet(def);
    for (let i = 1; i < sheet.rows[5].length; i++) {
      if (sheet.rows[6][i] === '') sheet.rows[6][i] = '999';
    }
    const pattern = (parseCutFile(buildFile('f1', [sheet])).sheets[0] as OkSheet).patterns[0];
    expect(pattern).toMatchObject({
      bars: 9,
      offcutMm: 261,
      note: 'ghi chú',
      bundles: { '1': 9 },
    });
    expect(pattern.segments.map((s) => [s.cutLengthMm, s.count])).toEqual([
      [600, 5],
      [450, 6],
    ]);
  });

  it('luật 3, 6: cột TẬN DỤNG nằm sau cùng vẫn là cột đoạn, salvage, tên bỏ phần TẬN DỤNG', () => {
    const salvage = {
      header: 'C1\nV15x0.6 120\n03.1 – NẸP – TẬN DỤNG CÙI/DƯ (cắt tay)',
      length: 120,
      atEnd: true,
    };
    const sheet = okSheet({
      segments: [SEG_A, salvage],
      patterns: [{ counts: [5, 2] }],
      noteColumn: true,
      bundleColumn: true,
    });
    expect(sheet.patterns[0].segments[1]).toMatchObject({
      cutLengthMm: 120,
      count: 2,
      symbol: 'C1',
      name: 'NẸP',
      salvage: true,
      pin: false,
    });
  });

  it('không có cột SỐ BÓ thì bundles null, có cột thì đọc được', () => {
    expect(okSheet(ONE).patterns[0].bundles).toBeNull();
    const sheet = okSheet({
      machine: 'TU_DONG',
      bundleColumn: true,
      patterns: [{ counts: [5, 6], bars: 75, bundle: 'bó 42 + bó 33' }],
    });
    expect(sheet.patterns[0].bundles).toEqual({ '42': 1, '33': 1 });
  });

  it('luật 4: dừng ở "Tổng cắt", dòng đơn / số bộ / người lập không thành kiểu cắt', () => {
    const sheet = okSheet({ patterns: [{ counts: [5, 6] }, { counts: [4, 7] }] });
    expect(sheet.patterns.map((p) => p.patternNo)).toEqual([1, 2]);
    expect(sheet.patterns.map((p) => p.rowIndex)).toEqual([7, 8]);
  });

  it('luật 5: dòng cột A không phải số nguyên dương, hoặc không có đoạn, thì bỏ', () => {
    const sheet = okSheet({
      patterns: [
        { counts: [5, 6] },
        { counts: [5, 6], no: 'ghi chú' },
        { counts: [5, 6], no: '1,5' },
        { counts: [5, 6], no: 0 },
        { counts: [null, null], no: 5 },
      ],
    });
    expect(sheet.patterns.map((p) => p.patternNo)).toEqual([1]);
  });

  it.each(['0', '-2', '1,5', 'x', ''])('luật 5: ô số đoạn "%s" coi là trống', (cell) => {
    const sheet = okSheet({ patterns: [{ counts: [cell, 6], offcut: 10 }] });
    expect(sheet.patterns[0].segments.map((s) => s.cutLengthMm)).toEqual([450]);
  });

  it.each([
    ["B2'\nV15x0.6\n01 – TAY VỊN", "B2'", 'TAY VỊN'],
    ['1A\nV15x0.6\n01 – TAY VỊN', '1A', 'TAY VỊN'],
    ['12B\nV15x0.6\n02.1 – HÔNG – DƯỚI', '12B', 'DƯỚI'],
    ['A1 V15x0.6\n01 – TAY VỊN', 'A1', 'TAY VỊN'],
    ['V15x0.6 600', null, ''],
  ])('luật 6: tiêu đề "%s" ra ký hiệu %s, tên "%s"', (header, symbol, name) => {
    const sheet = okSheet({ segments: [{ header, length: 600 }], patterns: [{ counts: [5] }] });
    expect(sheet.patterns[0].segments[0]).toMatchObject({ symbol, name });
  });

  it('luật 6: tiêu đề có CHỐT thì pin', () => {
    const sheet = okSheet({
      segments: [SEG_A, { header: 'C1\nV15x0.6\n04 – CHỐT CHÂN', length: 40 }],
      patterns: [{ counts: [5, 2] }],
    });
    expect(sheet.patterns[0].segments.map((s) => s.pin)).toEqual([false, true]);
  });

  it('luật 6: chốt không lỗ tool chỉ ghi "V15 40", mất chữ CHỐT: nhận theo dài 40 mm', () => {
    const sheet = okSheet({
      segments: [SEG_A, { header: 'V15 40', length: 40 }, { header: 'V15 45', length: 45 }],
      patterns: [{ counts: [5, 2, 1] }],
    });
    expect(sheet.patterns[0].segments.map((s) => s.pin)).toEqual([false, true, false]);
  });
});

describe('parseCutFile - tên hàng, unreadable, tóm tắt (luật 7, 8)', () => {
  it('luật 7: tên hàng và số bộ ở ô A2', () => {
    expect(parseCutFile(buildFile('f1', [ONE])).titles).toEqual([{ name: 'GHẾ MẪU', sets: 100 }]);
  });

  it('luật 7: bỏ đuôi "– PHẦN 1/2" và khử trùng giữa các sheet', () => {
    const title = 'LỆNH CẮT SẮT GHẾ MẪU – SỐ LƯỢNG 100 BỘ – PHẦN ';
    const parsed = parseCutFile(
      buildFile('f1', [
        { ...ONE, name: 'p1', title: `${title}1/2` },
        { ...ONE, name: 'p2', title: `${title}2/2` },
      ]),
    );
    expect(parsed.titles).toEqual([{ name: 'GHẾ MẪU', sets: 100 }]);
  });

  it('luật 7: đơn gộp ra từng tên kèm số bộ', () => {
    const parsed = parseCutFile(
      buildFile('f1', [{ ...ONE, title: 'LỆNH CẮT SẮT GỘP ĐƠN: GHẾ MẪU ×100 + BÀN MẪU ×1' }]),
    );
    expect(parsed.titles).toEqual([
      { name: 'GHẾ MẪU', sets: 100 },
      { name: 'BÀN MẪU', sets: 1 },
    ]);
  });

  it('luật 7: bỏ đuôi "– NGÀY IN LỆNH …" sau số bộ, có hay không có PHẦN', () => {
    const title = 'LỆNH CẮT SẮT GHẾ MẪU – SỐ LƯỢNG 100 BỘ';
    const parsed = parseCutFile(
      buildFile('f1', [
        { ...ONE, name: 'p1', title: `${title} – PHẦN 1/8 – NGÀY IN LỆNH: 27/12/2026` },
        { ...ONE, name: 'p2', title: `${title} – NGÀY IN LỆNH: 27/12/2026` },
      ]),
    );
    expect(parsed.titles).toEqual([{ name: 'GHẾ MẪU', sets: 100 }]);
  });

  it('luật 7: bỏ phần mô tả cắt xéo sau tên hàng, giữ gạch nối trong tên', () => {
    const parsed = parseCutFile(
      buildFile('f1', [
        {
          ...ONE,
          title:
            'LỆNH CẮT SẮT GHẾ – BÀN MẪU – V15 100 CẮT XÉO 45° 2 ĐẦU (MẶT BÀN) – SỐ LƯỢNG 100 BỘ – NGÀY IN LỆNH: 27/12/2026',
        },
        {
          ...ONE,
          name: 'gạch ngắn',
          title: 'LỆNH CẮT SẮT GHẾ - BÀN MẪU - V15 100 CẮT XÉO 45° 2 ĐẦU – SỐ LƯỢNG 90 BỘ',
        },
      ]),
    );
    expect(parsed.titles).toEqual([
      { name: 'GHẾ – BÀN MẪU', sets: 100 },
      { name: 'GHẾ - BÀN MẪU', sets: 90 },
    ]);
  });

  it('luật 7: chỉ bỏ khúc mô tả bắt đầu bằng cỡ sắt; chữ "cắt xéo" trong tên hàng giữ nguyên', () => {
    const titlesOf = (title: string) => parseCutFile(buildFile('f1', [{ ...ONE, title }])).titles;
    expect(titlesOf('LỆNH CẮT SẮT KỆ - CẮT XÉO – SỐ LƯỢNG 100 BỘ')).toEqual([
      { name: 'KỆ - CẮT XÉO', sets: 100 },
    ]);
    expect(titlesOf('LỆNH CẮT SẮT GỘP ĐƠN: TỦ - BÀN CẮT XÉO ×30 + GHẾ - TỰA ×50')).toEqual([
      { name: 'TỦ - BÀN CẮT XÉO', sets: 30 },
      { name: 'GHẾ - TỰA', sets: 50 },
    ]);
    expect(
      titlesOf('LỆNH CẮT SẮT GỘP ĐƠN: GHẾ - V15 100 CẮT XÉO ×30 + BÀN - TỰA ×50').map(
        (t) => t.sets,
      ),
    ).toEqual([30, 50]);
  });

  it('luật 7: ô A2 không đọc được thì không có titles, sheet vẫn OK', () => {
    const parsed = parseCutFile(buildFile('f1', [{ ...ONE, title: 'bảng nháp' }]));
    expect(parsed.titles).toEqual([]);
    expect(parsed.sheets[0].status).toBe('OK');
  });

  it('luật 8: không sheet nào là bảng lệnh cắt thì unreadable', () => {
    const parsed = parseCutFile(buildFile('f1', [plainSheet('a'), { name: 'rỗng', rows: [] }]));
    expect(parsed.unreadable).toBe(true);
    expect(parsed.sheets.map((s) => s.status)).toEqual(['SKIPPED', 'SKIPPED']);
  });

  it('luật 8: chỉ có sheet hỏng thì không phải unreadable', () => {
    expect(parseCutFile(buildFile('f1', [{ ...ONE, a3: 'hỏng' }])).unreadable).toBe(false);
  });

  it('summarizeCutFile: trạng thái, máy, loại sắt, dài cây, tổng số cây từng sheet', () => {
    const parsed = parseCutFile(
      buildFile('f9', [
        {
          patterns: [
            { counts: [5, 6], bars: 10 },
            { counts: [4, 7], bars: 3 },
          ],
          name: 'S1',
        },
        plainSheet('S2'),
      ]),
    );
    const summary = summarizeCutFile(parsed);
    expect(summary).toMatchObject({ key: 'f9', fileName: 'LENH_CAT_f9.xlsx', unreadable: false });
    expect(summary.sheets[0]).toMatchObject({
      name: 'S1',
      status: 'OK',
      machine: 'LASER',
      specText: 'V15x0.6',
      stockLengthMm: 6000,
      bars: 13,
    });
    expect(summary.sheets[1]).toMatchObject({
      name: 'S2',
      status: 'SKIPPED',
      machine: null,
      specText: null,
      stockLengthMm: null,
      bars: 0,
    });
  });

  it('cột DÀI không có số thì không phải cột đoạn', () => {
    const sheet = okSheet({
      segments: [SEG_A, { ...SEG_B, length: 'không rõ' }],
      patterns: [{ counts: [5, 6] }],
    });
    expect(sheet.patterns[0].segments.map((s) => s.cutLengthMm)).toEqual([600]);
  });
});
