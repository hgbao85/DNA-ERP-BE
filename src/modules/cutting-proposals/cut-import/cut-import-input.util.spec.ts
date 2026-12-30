import { BadRequestException } from '@nestjs/common';
import { readCutImportEdits, readCutImportFiles } from './cut-import-input.util';
import {
  CUT_IMPORT_MAX_COLS,
  CUT_IMPORT_MAX_FILES,
  CUT_IMPORT_MAX_ROWS,
  CUT_IMPORT_MAX_SHEETS,
  CutImportFileInput,
} from './cut-import.types';

const sheet = (rows: string[][] = [['a']], name = 'S') => ({ name, rows });
const file = (key: string, sheets = [sheet()], fileName = `${key}.xlsx`): CutImportFileInput => ({
  key,
  fileName,
  sheets,
});
const many = (n: number, sheetsEach = 1): CutImportFileInput[] =>
  Array.from({ length: n }, (_, i) =>
    file(
      `k${i}`,
      Array.from({ length: sheetsEach }, (__, j) => sheet([['a']], `S${j}`)),
    ),
  );

function errorOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(BadRequestException);
    return (error as BadRequestException).message;
  }
  throw new Error('Không ném lỗi');
}

/** Câu lỗi tiếng Việt: có ít nhất 1 chữ có dấu. */
const VIETNAMESE = /[àáảãạăâđèéẻẽẹêìíỉĩịòóỏõọôơùúủũụưỳýỷỹỵấầẩẫậắằẳẵặếềểễệốồổỗộớờởỡợứừửữự]/i;

describe('readCutImportFiles', () => {
  it('đầu vào đúng thì trả về nguyên nội dung', () => {
    const input = [file('a', [sheet([['A1', 'B1'], ['']])])];
    expect(readCutImportFiles(input)).toEqual(input);
  });

  it('đúng giới hạn 10 file, 40 sheet, 500 dòng, 200 cột thì nhận', () => {
    expect(readCutImportFiles(many(CUT_IMPORT_MAX_FILES, 4))).toHaveLength(CUT_IMPORT_MAX_FILES);
    const rows = Array.from({ length: CUT_IMPORT_MAX_ROWS }, () => ['']);
    rows[0] = Array.from({ length: CUT_IMPORT_MAX_COLS }, () => '');
    expect(readCutImportFiles([file('a', [sheet(rows)])])).toHaveLength(1);
  });

  it('mục 5.2: tổng nội dung quá 4 MB thì báo lỗi dù chưa quá dòng / cột', () => {
    const rows = Array.from({ length: CUT_IMPORT_MAX_ROWS }, () =>
      Array.from({ length: CUT_IMPORT_MAX_COLS }, () => 'x'.repeat(50)),
    );
    const msg = errorOf(() => readCutImportFiles([file('a', [sheet(rows)])]));
    expect(msg).toContain('4 MB');
  });

  it('mục 5.2: quá 10 file thì báo lỗi', () => {
    const msg = errorOf(() => readCutImportFiles(many(CUT_IMPORT_MAX_FILES + 1)));
    expect(msg).toContain('10');
    expect(msg).toMatch(VIETNAMESE);
  });

  it('mục 5.2: quá 40 sheet tính chung mọi file thì báo lỗi', () => {
    const files = many(CUT_IMPORT_MAX_SHEETS / 5, 5);
    files[0].sheets.push(sheet());
    const msg = errorOf(() => readCutImportFiles(files));
    expect(msg).toContain('40');
    expect(msg).toMatch(VIETNAMESE);
  });

  it('mục 5.2: quá 500 dòng thì báo lỗi nêu tên file, không cắt bớt', () => {
    const rows = Array.from({ length: CUT_IMPORT_MAX_ROWS + 1 }, () => ['']);
    const msg = errorOf(() => readCutImportFiles([file('a', [sheet(rows)], 'qua_dong.xlsx')]));
    expect(msg).toContain('qua_dong.xlsx');
    expect(msg).toContain('500');
  });

  it('mục 5.2: quá 200 cột thì báo lỗi nêu tên file', () => {
    const rows = [['a'], Array.from({ length: CUT_IMPORT_MAX_COLS + 1 }, () => '')];
    const msg = errorOf(() => readCutImportFiles([file('a', [sheet(rows)], 'qua_cot.xlsx')]));
    expect(msg).toContain('qua_cot.xlsx');
    expect(msg).toContain('200');
  });

  it.each([
    ['không có gì', undefined],
    ['null', null],
    ['chuỗi', 'abc'],
    ['đối tượng', { files: 1 }],
    ['mảng rỗng', []],
    ['phần tử null', [null]],
    ['thiếu key', [{ fileName: 'a.xlsx', sheets: [] }]],
    ['key rỗng', [{ key: '', fileName: 'a.xlsx', sheets: [sheet()] }]],
    ['key là số', [{ key: 1, fileName: 'a.xlsx', sheets: [sheet()] }]],
    ['thiếu fileName', [{ key: 'a', sheets: [sheet()] }]],
    ['sheets không phải mảng', [{ key: 'a', fileName: 'a.xlsx', sheets: {} }]],
    ['sheet null', [{ key: 'a', fileName: 'a.xlsx', sheets: [null] }]],
    ['rows không phải mảng', [{ key: 'a', fileName: 'a.xlsx', sheets: [{ name: 'S' }] }]],
    [
      'dòng không phải mảng',
      [{ key: 'a', fileName: 'a.xlsx', sheets: [{ name: 'S', rows: ['x'] }] }],
    ],
  ])('sai dạng (%s) thì BadRequest tiếng Việt', (_label, raw) => {
    expect(errorOf(() => readCutImportFiles(raw))).toMatch(VIETNAMESE);
  });

  it('ô là số hoặc trống (null) thì đổi thành chữ, phần đọc chỉ thấy chữ', () => {
    const raw = [
      { key: 'a', fileName: 'a.xlsx', sheets: [{ name: 'S', rows: [[5, 12.5, null]] }] },
    ];
    expect(readCutImportFiles(raw)[0].sheets[0].rows).toEqual([['5', '12.5', '']]);
  });

  it('bỏ ký tự rỗng và emoji bị cắt đôi (Postgres không ghi được)', () => {
    const [file] = readCutImportFiles([
      {
        key: 'a',
        fileName: 'lệnh\0 cắt\ud83d.xlsx',
        sheets: [{ name: 'V15\0', rows: [['x\0y']] }],
      },
    ]);
    expect(file.fileName).toBe('lệnh cắt\ufffd.xlsx');
    expect(file.sheets[0]).toMatchObject({ name: 'V15', rows: [['xy']] });
  });

  it('ô là đối tượng thì BadRequest nêu tên file', () => {
    const raw = [{ key: 'a', fileName: 'o_sai.xlsx', sheets: [{ name: 'S', rows: [[{}]] }] }];
    expect(errorOf(() => readCutImportFiles(raw))).toContain('o_sai.xlsx');
  });

  it('key trùng thì BadRequest', () => {
    const msg = errorOf(() => readCutImportFiles([file('a'), file('a', [sheet()], 'b.xlsx')]));
    expect(msg).toMatch(VIETNAMESE);
  });
});

describe('readCutImportEdits', () => {
  it('không gửi chỗ sửa thì trả đối tượng rỗng', () => {
    expect(readCutImportEdits(undefined)).toEqual({});
  });

  it('nhận đủ các kiểu sửa hợp lệ, kể cả số cây 0', () => {
    const edits = {
      materialChoices: { V16: 'm16a' },
      bars: { 'a|0|7': 0, 'a|0|8': 25 },
      lengths: [{ materialId: 'm15', fileLengthMm: 6000, stockLengthMm: 5800 }],
      purchaseLengths: { m15: 5800 },
      stockUse: [{ segmentSpecId: 's1', qty: 5 }],
      manualCut: [{ segmentSpecId: 's2', qty: 40 }],
    };
    expect(readCutImportEdits(edits)).toEqual(edits);
  });

  it.each([
    ['âm', -1],
    ['lẻ', 2.5],
    ['quá lớn', 1e12],
    ['chữ', '5'],
    ['NaN', Number.NaN],
    ['vô cực', Number.POSITIVE_INFINITY],
  ])('số cây sửa %s thì BadRequest', (_label, value) => {
    expect(errorOf(() => readCutImportEdits({ bars: { 'a|0|7': value } }))).toMatch(VIETNAMESE);
  });

  it.each([
    ['không phải đối tượng', 'abc'],
    ['bars là mảng', { bars: [1] }],
    ['materialChoices giá trị là số', { materialChoices: { V16: 5 } }],
    ['lengths không phải mảng', { lengths: {} }],
    ['lengths thiếu materialId', { lengths: [{ fileLengthMm: 6000, stockLengthMm: 5800 }] }],
    [
      'lengths dài cây là chữ',
      { lengths: [{ materialId: 'm', fileLengthMm: 6000, stockLengthMm: '5800' }] },
    ],
    ['purchaseLengths âm', { purchaseLengths: { m: -1 } }],
    ['stockUse không phải mảng', { stockUse: {} }],
    ['stockUse số âm', { stockUse: [{ segmentSpecId: 's', qty: -1 }] }],
    ['stockUse số lẻ', { stockUse: [{ segmentSpecId: 's', qty: 1.5 }] }],
    ['stockUse thiếu mã đoạn', { stockUse: [{ qty: 1 }] }],
    ['manualCut số âm', { manualCut: [{ segmentSpecId: 's', qty: -1 }] }],
    ['manualCut thiếu mã đoạn', { manualCut: [{ qty: 1 }] }],
  ])('sai dạng: %s thì BadRequest tiếng Việt', (_label, raw) => {
    expect(errorOf(() => readCutImportEdits(raw))).toMatch(VIETNAMESE);
  });
});
