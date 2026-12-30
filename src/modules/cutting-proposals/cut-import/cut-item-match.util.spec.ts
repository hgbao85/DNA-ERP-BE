import {
  buildFile,
  PatDef,
  SEG_A,
  SEG_B,
  SegDef,
  SheetDef,
  STEELS,
} from '../../../../test/fixtures/cut-grid.fixture';
import type { CutMatchCandidate, CutMatchResult } from './cut-import.types';
import { matchCutItems } from './cut-item-match.util';

type Demand = [number, number, string?];

function cand(
  id: string,
  quantity: number,
  demand: Demand[] = [
    [600, 1],
    [450, 2],
  ],
  over: Partial<CutMatchCandidate> = {},
): CutMatchCandidate {
  return {
    productionInvoiceItemId: id,
    skuCode: `MA-${id}`,
    skuName: `Hàng ${id}`,
    quantity,
    mergeKey: id,
    demandPerSet: demand.map(([cutLengthMm, perSet, materialId]) => ({
      materialId: materialId ?? 'm15',
      cutLengthMm,
      perSet,
    })),
    ...over,
  };
}

// Mỗi cây 2 đoạn 600 + 4 đoạn 450: N cây -> 2N đoạn 600, 4N đoạn 450 = 2N bộ của mã (1 x 600 + 2 x 450).
const pat = (bars: number): PatDef => ({ counts: [2, 4], bars });

function match(sheets: SheetDef[], candidates: CutMatchCandidate[], maxSkus = 2): CutMatchResult {
  return matchCutItems({
    files: [buildFile('f1', sheets)],
    steels: STEELS,
    candidates,
    maxSkus,
  });
}

const asList = (r: CutMatchResult) =>
  r.groups.map((g) => ({
    by: g.by,
    items: g.items.map((i) => `${i.productionInvoiceItemId}x${i.quantity}`).sort(),
  }));

const TITLE = (name: string, sets = 100): string => `LỆNH CẮT SẮT ${name} – SỐ LƯỢNG ${sets} BỘ`;

// 100 bộ đủ: 50 cây. Thiếu 5 đoạn 600: 45 cây [2,4] + 5 cây [1,4] -> 95 đoạn 600, 200 đoạn 450.
const FULL: PatDef[] = [pat(50)];
const SHORT: PatDef[] = [pat(45), { counts: [1, 4], bars: 5 }];

describe('matchCutItems - theo số đoạn (luật 29 - 31)', () => {
  it('TC33: đúng 1 mã khớp số đoạn thì chọn sẵn mã và 100 bộ', () => {
    const r = match([{ patterns: FULL }], [cand('1', 100), cand('2', 100, [[600, 3]])]);
    expect(asList(r)).toEqual([{ by: 'SEGMENTS', items: ['1x100'] }]);
    expect(r.autoPick).toBe(0);
    expect(r.files).toHaveLength(1);
    expect(r.files[0].key).toBe('f1');
  });

  it('TC34: cùng mã hàng ở 2 đơn đang chờ thì hiện cả hai, không tự chọn', () => {
    const same = { skuCode: 'GHE-MAU', skuName: 'Ghế mẫu', mergeKey: 'GHE' };
    const r = match(
      [{ patterns: FULL }],
      [cand('1', 100, undefined, same), cand('2', 100, undefined, same)],
    );
    expect(asList(r).sort((x, y) => x.items[0].localeCompare(y.items[0]))).toEqual([
      { by: 'SEGMENTS', items: ['1x100'] },
      { by: 'SEGMENTS', items: ['2x100'] },
    ]);
    expect(r.autoPick).toBeNull();
  });

  it('mục 6.5: hai mã cùng định mức, tên ở ô A2 lọc còn 1 thì chọn sẵn', () => {
    const r = match(
      [{ patterns: FULL, title: TITLE('MA-2') }],
      [cand('1', 100), cand('2', 100)],
      1,
    );
    expect(r.groups).toHaveLength(2);
    expect(r.autoPick).not.toBeNull();
    expect(r.groups[r.autoPick ?? 0].items).toEqual([
      { productionInvoiceItemId: '2', quantity: 100 },
    ]);
  });

  it('luật 29: file ghi độ dày thì phải đúng độ dày', () => {
    const sheet: SheetDef = { patterns: FULL, spec: 'V16x0.7', title: 'bảng' };
    const six = cand('6', 100, [
      [600, 1, 'm16a'],
      [450, 2, 'm16a'],
    ]);
    const seven = cand('7', 100, [
      [600, 1, 'm16b'],
      [450, 2, 'm16b'],
    ]);
    expect(asList(match([sheet], [six, seven]))).toEqual([{ by: 'SEGMENTS', items: ['7x100'] }]);
  });

  it('luật 29: file không ghi độ dày thì bỏ độ dày khi so', () => {
    const r = match(
      [{ patterns: FULL, spec: 'V16' }],
      [
        cand('9', 100, [
          [600, 1, 'm16c'],
          [450, 2, 'm16c'],
        ]),
      ],
    );
    expect(asList(r)).toEqual([{ by: 'SEGMENTS', items: ['9x100'] }]);
  });

  it('luật 29: cỡ có 1 chỗ không ghi độ dày thì bỏ độ dày của cả cỡ đó', () => {
    const r = match(
      [
        { patterns: FULL, spec: 'V16x0.7', name: 'a' },
        { patterns: FULL, spec: 'V16', name: 'b' },
      ],
      [
        cand('6', 200, [
          [600, 1, 'm16a'],
          [450, 2, 'm16a'],
        ]),
      ],
    );
    expect(asList(r)).toEqual([{ by: 'SEGMENTS', items: ['6x200'] }]);
  });

  it('luật 29: lệch <= 0,5 mm vẫn khớp', () => {
    const r = match(
      [{ patterns: FULL, segments: [SEG_A, { ...SEG_B, length: 450.4 }] }],
      [cand('1', 100)],
    );
    expect(asList(r)).toEqual([{ by: 'SEGMENTS', items: ['1x100'] }]);
  });

  it('luật 29: đoạn chốt định mức không có thì bỏ qua khi đếm', () => {
    const pin: SegDef = { header: 'C1\nV15\n04 – CHỐT', length: 40 };
    const r = match(
      [{ patterns: [{ counts: [2, 4, 2], bars: 50 }], segments: [SEG_A, SEG_B, pin] }],
      [cand('1', 100)],
    );
    expect(asList(r)).toEqual([{ by: 'SEGMENTS', items: ['1x100'] }]);
  });

  it('luật 29: chốt mất chữ CHỐT và sheet sắt lá không cản việc tìm mã', () => {
    const bare: SegDef = { header: 'V15 40', length: 40 };
    const r = match(
      [
        { patterns: [{ counts: [2, 4, 2], bars: 50 }], segments: [SEG_A, SEG_B, bare] },
        {
          spec: 'LA 20x3',
          name: 'LA 20x3',
          patterns: [{ counts: [100], bars: 3 }],
          segments: [{ header: 'LA20 35', length: 35 }],
        },
      ],
      [cand('1', 100)],
    );
    expect(asList(r)).toEqual([{ by: 'SEGMENTS', items: ['1x100'] }]);
  });

  it('luật 30: mã có cỡ định mức không có trong file thì loại', () => {
    const extra = cand('1', 100, [
      [600, 1],
      [450, 2],
      [700, 1],
    ]);
    const r = match([{ patterns: FULL, title: 'bảng' }], [extra]);
    expect(r.groups).toEqual([]);
    expect(r.autoPick).toBeNull();
  });

  it.each([
    ['V14 dưới 120 mm', 100, 'm14', 'V14x0.6', ['1x100']],
    ['V14 đúng 120 mm', 120, 'm14', 'V14x0.6', []],
    ['V15 dưới 120 mm', 100, 'm15', 'V15x0.6', []],
  ])('đoạn cắt tay vắng trong file: %s', (_label, length, steel, spec, items) => {
    const short = cand('1', 100, [
      [600, 1, steel],
      [450, 2, steel],
      [length, 4, steel],
    ]);
    const r = match([{ patterns: FULL, title: 'bảng', spec }], [short]);
    expect(asList(r).flatMap((g) => g.items)).toEqual(items);
  });

  it.each([
    ['định mức 119,6, file 120', 119.6, 120],
    ['định mức 120, file 119,6', 120, 119.6],
  ])('đoạn sát mốc 120 mm lệch trong mức cho phép vẫn tìm ra mã: %s', (_label, erp, file) => {
    const near120 = cand('1', 100, [
      [600, 1, 'm14'],
      [450, 2, 'm14'],
      [erp, 1, 'm14'],
    ]);
    const segments = [SEG_A, SEG_B, { header: 'C1\nV14\n03 – C', length: file }];
    const patterns = [{ counts: [2, 4, 2], bars: 50 }];
    const r = match([{ patterns, segments, title: 'bảng', spec: 'V14x0.6' }], [near120]);
    expect(asList(r)).toEqual([{ by: 'SEGMENTS', items: ['1x100'] }]);
  });

  it('đoạn cắt tay bị bỏ qua mà tên trong file chỉ sang mã khác: không tự chọn, đưa nhóm theo tên lên đầu', () => {
    const v14 = (id: string, quantity: number, short: number) =>
      cand(id, quantity, [
        [600, 1, 'm14'],
        [450, 2, 'm14'],
        [short, 4, 'm14'],
      ]);
    const pool = [v14('1', 100, 90), v14('2', 40, 80)];
    const sheet = (title: string): SheetDef => ({ patterns: FULL, title, spec: 'V14x0.6' });
    const other = match([sheet(TITLE('MA-2'))], pool);
    expect(asList(other)).toEqual([
      { by: 'NAME', items: ['2x40'] },
      { by: 'SEGMENTS', items: ['1x100'] },
    ]);
    expect(other.autoPick).toBeNull();
    // Tên đúng mã khớp số đoạn, hoặc file không ghi tên mã nào đang chờ, thì vẫn tự chọn.
    for (const title of [TITLE('MA-1'), 'bảng']) {
      const r = match([sheet(title)], pool);
      expect([asList(r), r.autoPick]).toEqual([[{ by: 'SEGMENTS', items: ['1x100'] }], 0]);
    }
  });

  it('có đoạn cắt tay mà mã nằm ở 2 đơn, hoặc file ghi dư số bộ: vẫn tự chọn theo số đoạn', () => {
    const v14 = (id: string, quantity: number, over: Partial<CutMatchCandidate> = {}) =>
      cand(
        id,
        quantity,
        [
          [600, 1, 'm14'],
          [450, 2, 'm14'],
          [90, 4, 'm14'],
        ],
        over,
      );
    const same = { skuCode: 'GHE-MAU', skuName: 'Ghế mẫu', mergeKey: 'GHE' };
    const two = match(
      [{ patterns: [pat(100)], title: TITLE('GHE-MAU', 200), spec: 'V14x0.6' }],
      [v14('1', 100, same), v14('2', 100, same)],
    );
    expect(asList(two)).toEqual([{ by: 'SEGMENTS', items: ['1x100', '2x100'] }]);
    expect(two.autoPick).toBe(0);

    const over = match(
      [{ patterns: FULL, title: TITLE('MA-1', 120), spec: 'V14x0.6' }],
      [v14('1', 100)],
    );
    expect(asList(over)).toEqual([{ by: 'SEGMENTS', items: ['1x100'] }]);
    expect(over.autoPick).toBe(0);
  });

  it('luật 31: số bộ phải nguyên và không vượt số đang chờ', () => {
    const notInteger = cand('1', 100, [
      [600, 3],
      [450, 6],
    ]);
    const tooFew = cand('2', 99);
    const r = match([{ patterns: FULL, title: 'bảng' }], [notInteger, tooFew]);
    expect(r.groups).toEqual([]);
  });

  it('luật 30, 31: nhóm 2 mã, số bộ tính theo cỡ riêng của từng mã', () => {
    const seg700: SegDef = { header: 'C1\nV15\n03 – C', length: 700 };
    const r = match(
      [
        { patterns: [pat(5)], name: 'a' },
        { patterns: [{ counts: [1, 1], bars: 5 }], segments: [SEG_B, seg700], name: 'b' },
      ],
      [
        cand('1', 40),
        cand('2', 40, [
          [700, 1],
          [450, 1],
        ]),
      ],
    );
    expect(asList(r)).toEqual([{ by: 'SEGMENTS', items: ['1x10', '2x5'] }]);
    expect(r.autoPick).toBe(0);
  });

  it('luật 30: số mergeKey khác nhau vượt maxSkus thì không ghép', () => {
    const candidates = [cand('1', 50), cand('2', 50)];
    const sheets: SheetDef[] = [{ patterns: FULL, title: 'bảng' }];
    expect(match(sheets, candidates, 1).groups).toEqual([]);
    expect(asList(match(sheets, candidates, 2))).toEqual([
      { by: 'SEGMENTS', items: ['1x50', '2x50'] },
    ]);
  });

  it.each([1, 2])(
    'luật 30, 31: 2 dòng cùng mẫu khác màu (cùng mergeKey) ghép được khi maxSkus = %s, mã đứng trước lấy đủ',
    (maxSkus) => {
      const same = { mergeKey: 'GHE' };
      const r = match(
        [{ patterns: [pat(75)], title: 'bảng' }],
        [cand('1', 100, undefined, same), cand('2', 100, undefined, same)],
        maxSkus,
      );
      expect(asList(r)).toEqual([{ by: 'SEGMENTS', items: ['1x100', '2x50'] }]);
    },
  );

  it('luật 30: tối đa 4 dòng một nhóm', () => {
    const lengths = [510, 520, 530, 540, 550];
    const sheetFor = (n: number): SheetDef => ({
      segments: lengths.slice(0, n).map((length) => ({ header: `X\nV15\n${length}`, length })),
      patterns: [{ counts: lengths.slice(0, n).map(() => 1), bars: 10 }],
      title: 'bảng',
    });
    const candidates = lengths.map((len, i) => cand(String(i + 1), 10, [[len, 1]]));
    expect(match([sheetFor(4)], candidates, 10).groups).toHaveLength(1);
    expect(match([sheetFor(5)], candidates, 10).groups).toEqual([]);
  });

  it('tối đa 10 nhóm trả về', () => {
    const candidates = Array.from({ length: 12 }, (_, i) => cand(String(i + 1), 100));
    const r = match([{ patterns: FULL, title: 'bảng' }], candidates, 1);
    expect(r.groups).toHaveLength(10);
    expect(r.autoPick).toBeNull();
  });

  it('luật 30: 200 mã chờ vẫn xong dưới 2 giây', () => {
    const candidates = Array.from({ length: 200 }, (_, i) => cand(String(i + 1), 7 + (i % 13)));
    const started = Date.now();
    const r = match([{ patterns: FULL, title: 'bảng' }], candidates, 4);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(r.groups.length).toBeLessThanOrEqual(10);
  });

  it('TC36: không có mã nào chờ, hoặc không mã nào khớp, thì không chọn hộ', () => {
    for (const candidates of [[], [cand('1', 100, [[999, 1]])]]) {
      const r = match([{ patterns: FULL }], candidates);
      expect(r.groups).toEqual([]);
      expect(r.autoPick).toBeNull();
    }
  });
});

describe('matchCutItems - theo tên (luật 32, 33, mục 6.5)', () => {
  const named = (quantity = 100, over: Partial<CutMatchCandidate> = {}) =>
    cand('1', quantity, undefined, { skuCode: 'GHE-MAU', skuName: 'Ghế mẫu', ...over });

  it('TC35: file thiếu 5 đoạn, ô A2 ghi đúng mã thì chọn sẵn theo tên', () => {
    const r = match([{ patterns: SHORT, title: TITLE('GHE MAU') }], [named(), cand('2', 100)]);
    expect(asList(r)).toEqual([{ by: 'NAME', items: ['1x100'] }]);
    expect(r.autoPick).toBe(0);
  });

  it('luật 32: so bỏ dấu, bỏ ký tự lạ, không phân biệt hoa thường, cả với skuName', () => {
    for (const title of ['ghế  mẫu', 'GHE_MAU', 'Ghe-Mau']) {
      const r = match([{ patterns: SHORT, title: TITLE(title) }], [named(100, { skuCode: 'ABC' })]);
      expect(asList(r)).toEqual([{ by: 'NAME', items: ['1x100'] }]);
    }
  });

  it('luật 32: cỡ trong file không có trong định mức của nhóm thì không chọn theo tên', () => {
    const r = match(
      [{ patterns: SHORT, title: TITLE('GHE MAU') }],
      [named(100, { demandPerSet: [{ materialId: 'm15', cutLengthMm: 600, perSet: 1 }] })],
    );
    expect(r.groups).toEqual([]);
    expect(r.autoPick).toBeNull();
  });

  it('luật 32: đơn gộp, mọi tên đều phải ra mã', () => {
    const title = 'LỆNH CẮT SẮT GỘP ĐƠN: GHẾ MẪU ×60 + BÀN MẪU ×40';
    const table = cand('2', 100, undefined, { skuCode: 'BAN-MAU', skuName: 'Bàn mẫu' });
    const ok = match([{ patterns: SHORT, title }], [named(), table]);
    expect(asList(ok)).toEqual([{ by: 'NAME', items: ['1x60', '2x40'] }]);
    expect(match([{ patterns: SHORT, title }], [named()]).groups).toEqual([]);
  });

  it('mục 6.5: số bộ theo tên không vượt số còn chờ', () => {
    const r = match([{ patterns: SHORT, title: TITLE('GHE MAU') }], [named(40)]);
    expect(asList(r)).toEqual([{ by: 'NAME', items: ['1x40'] }]);
  });

  it('mục 6.5: file ghi 1 bộ mà số đoạn không phải của 1 bộ thì lấy số bộ của đơn', () => {
    const r = match([{ patterns: SHORT, title: TITLE('GHE MAU', 1) }], [named(100)]);
    expect(asList(r)).toEqual([{ by: 'NAME', items: ['1x100'] }]);
  });

  it('luật 33: đã có nhóm theo số đoạn thì không thêm nhóm theo tên', () => {
    const r = match(
      [{ patterns: FULL, title: TITLE('GHE MAU') }],
      [named(100, { demandPerSet: [] }), cand('2', 100)],
    );
    expect(r.groups.map((g) => g.by)).toEqual(['SEGMENTS']);
    expect(r.groups[0].items[0].productionInvoiceItemId).toBe('2');
  });
});

describe('matchCutItems - số lệnh nhà máy đứng sau tên hàng (30/12/2026)', () => {
  const chair = cand('1', 100, undefined, { skuCode: 'GHE', skuName: null });
  const chairWithOrder = cand('2', 100, undefined, { skuCode: 'GHE A01B-123', skuName: null });

  it('không mã nào có tên đầy đủ thì bỏ số lệnh rồi so', () => {
    const other = cand('3', 100);
    const r = match([{ patterns: FULL, title: TITLE('GHẾ A01B-123') }], [other, chair]);
    expect(r.groups[r.autoPick ?? -1]?.items).toEqual([
      { productionInvoiceItemId: '1', quantity: 100 },
    ]);
  });

  it('có mã mang đúng tên đầy đủ thì lấy mã đó', () => {
    const r = match([{ patterns: FULL, title: TITLE('GHẾ A01B-123') }], [chair, chairWithOrder]);
    expect(r.groups[r.autoPick ?? -1]?.items).toEqual([
      { productionInvoiceItemId: '2', quantity: 100 },
    ]);
    const byName = match([{ patterns: SHORT, title: TITLE('GHẾ A01B-123') }], [chairWithOrder]);
    expect(asList(byName)).toEqual([{ by: 'NAME', items: ['2x100'] }]);
  });

  it('một mã nằm ở hai số lệnh thì cộng số bộ; ghi lại cùng một số lệnh thì không cộng đôi', () => {
    const waiting = cand('1', 280, undefined, { skuCode: 'GHE', skuName: null });
    const merged = 'LỆNH CẮT SẮT GỘP ĐƠN: GHẾ A01B-123 ×180 + GHẾ A01B-124 ×100';
    expect(asList(match([{ patterns: SHORT, title: merged }], [waiting]))).toEqual([
      { by: 'NAME', items: ['1x280'] },
    ]);
    const same: SheetDef[] = [
      { patterns: SHORT, title: TITLE('GHẾ A01B-123', 180), name: 'a' },
      { patterns: SHORT, title: TITLE('GHẾ A01B-123', 180), name: 'b' },
      { patterns: SHORT, title: TITLE('GHẾ', 180), name: 'c' },
    ];
    expect(asList(match(same, [waiting]))).toEqual([{ by: 'NAME', items: ['1x180'] }]);
  });

  it('đơn gộp: bỏ số lệnh sau từng tên', () => {
    const table = cand('4', 100, undefined, { skuCode: 'BAN', skuName: null });
    const title = 'LỆNH CẮT SẮT GỘP ĐƠN: GHẾ A01B-123 ×60 + BÀN A01B-124 ×40';
    const r = match([{ patterns: SHORT, title }], [chair, table]);
    expect(asList(r)).toEqual([{ by: 'NAME', items: ['1x60', '4x40'] }]);
  });
});
