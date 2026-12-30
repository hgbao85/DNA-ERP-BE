import {
  buildContext,
  buildFile,
  demandRow,
  SEG_A,
  SEG_B,
} from '../../../../test/fixtures/cut-grid.fixture';
import { checkCutImport } from './cut-check.util';
import {
  buildImportInfo,
  buildImportResponse,
  buildStockUse,
  machineOfTable,
  stockFreeOfSpec,
} from './cut-import-response.util';
import { extraSegmentsOf } from './cut-import.types';

const demand = [demandRow('m15', 600, 70), demandRow('m15', 450, 84)];
const files = [
  buildFile('f1', [
    { name: 'laser', patterns: [{ counts: [5, 6], bars: 10, offcut: 284 }] },
    { name: 'auto', machine: 'TU_DONG', patterns: [{ counts: [5, 6], bars: 4, offcut: 284 }] },
  ]),
];
const check = checkCutImport({ files, context: buildContext({ demand }) });
const lookup = new Map(demand.map((d) => [`m15:${d.cutLengthMm}`, BigInt(d.cutLengthMm)]));

describe('buildImportResponse', () => {
  it('ra khuôn bộ giải: 1 dòng mỗi loại sắt, máy theo file, bó và cây laser của dòng', () => {
    const response = buildImportResponse({
      check,
      segmentSpecLookup: lookup,
      standardLengths: [6000],
      stockUse: [],
    });

    expect(response.summary.total_bars_all).toBe(14);
    const [line] = response.purchase_plan;
    expect(line).toMatchObject({
      material: 'm15',
      feasible: true,
      total_bars: 14,
      total_waste_mm: 14 * 284,
      best_stock_length: 6000,
      length_source: 'fixed',
      machine: 'tu_dong',
    });
    expect(line.bundle_summary).toMatchObject({ laser_bars: 10, laser_patterns: 1 });
    expect(line.pieces).toEqual(
      expect.arrayContaining([{ size: 600, demand: 70, produced: 70, surplus: 0 }]),
    );
    const [laser, auto] = line.cutting_patterns!;
    expect(laser.bundles).toBeUndefined();
    expect(auto.bundles).toBeDefined();
    expect(laser.pieces_breakdown).toEqual(
      expect.arrayContaining([
        { size: 600, count: 5 },
        { size: 450, count: 6 },
      ]),
    );
  });

  it('hao lấy đúng số của phần kiểm; hao cao cũng không ghi vượt ngưỡng', () => {
    const { summary, purchase_plan } = buildImportResponse({
      check,
      segmentSpecLookup: lookup,
      standardLengths: [6000],
      stockUse: [],
    });

    expect(summary).toMatchObject({ waste_percentage: 4.73, any_over_threshold: false });
    expect(purchase_plan.map((l) => l.waste_percentage)).toEqual([4.73]);
    expect(purchase_plan[0]).not.toHaveProperty('over_threshold');
    expect(purchase_plan[0]).not.toHaveProperty('max_waste_pct_threshold');
  });

  it('dòng không có cây laser vẫn ghi laser_bars = 0; cây đặt riêng là "scan"', () => {
    const response = buildImportResponse({
      check: checkCutImport({
        files: [
          buildFile('f1', [{ machine: 'TU_DONG', patterns: [{ counts: [5, 6], bars: 14 }] }]),
        ],
        context: buildContext({ demand }),
      }),
      segmentSpecLookup: lookup,
      standardLengths: [5850],
      stockUse: [],
    });

    expect(response.purchase_plan[0].bundle_summary?.laser_bars).toBe(0);
    expect(response.purchase_plan[0].length_source).toBe('scan');
  });

  it('đoạn không tra ra cỡ trong định mức thì ném lỗi, không bỏ lặng lẽ', () => {
    expect(() =>
      buildImportResponse({
        check,
        segmentSpecLookup: new Map([['m15:600', 1n]]),
        standardLengths: [6000],
        stockUse: [],
      }),
    ).toThrow('450 mm không có trong định mức');
  });

  // 29/12/2026: phần kiểm đếm chốt có trong định mức như đoạn thường mà kiểu cắt lưu lại thiếu, Phôi không báo cắt được cỡ đó.
  describe('đoạn chốt trong file', () => {
    const pin = { header: 'C1\nV15\n04 – CHỐT CHÂN', length: 40 };
    const lineWith = (rows: typeof demand) => {
      const checked = checkCutImport({
        files: [
          buildFile('f1', [
            { patterns: [{ counts: [5, 6, 2], bars: 14 }], segments: [SEG_A, SEG_B, pin] },
          ]),
        ],
        context: buildContext({ demand: rows }),
      });
      expect(checked.canSave).toBe(true);
      const { purchase_plan } = buildImportResponse({
        check: checked,
        segmentSpecLookup: new Map(
          rows.map((d) => [`m15:${d.cutLengthMm}`, BigInt(d.cutLengthMm)]),
        ),
        standardLengths: [6000],
        stockUse: [],
      });
      const [line] = purchase_plan;
      return {
        sizes: line.cutting_patterns![0].pieces_breakdown!,
        produced: line.pieces!.find((p) => p.size === 40)?.produced,
        pins: buildImportInfo(checked, ['a.xlsx'], undefined).pins,
      };
    };

    it('định mức có cỡ đó: ghi vào kiểu cắt như đoạn thường', () => {
      const { sizes, produced, pins } = lineWith([...demand, demandRow('m15', 40, 28)]);
      expect(sizes).toContainEqual({ size: 40, count: 2 });
      expect(produced).toBe(28);
      expect(pins).toEqual([]);
    });

    it('định mức không có: chỉ ghi chú, không vào kiểu cắt', () => {
      const { sizes, produced, pins } = lineWith(demand);
      expect(sizes.map((p) => p.size)).toEqual([600, 450]);
      expect(produced).toBeUndefined();
      expect(pins).toEqual([{ materialId: 'm15', cutLengthMm: 40, count: 28 }]);
    });
  });

  it('machineOfTable: cả laser lẫn tự động', () => {
    expect(machineOfTable(check.lines)).toBe('laser_tu_dong');
  });

  it('buildImportInfo: file nhập nguyên, không sửa gì thì chỉ có tên file', () => {
    expect(buildImportInfo(check, ['a.xlsx'], undefined)).toEqual({
      fileNames: ['a.xlsx'],
      changes: [],
      pins: [],
      extraSegments: 0,
    });
  });

  it('gõ nhầm số cây: ghi số đoạn thừa và số cây trong file để KHSX thấy', () => {
    const id = check.lines[0].patterns[0].id;
    const bars = { [id]: 100 };
    const wrong = checkCutImport({ files, edits: { bars }, context: buildContext({ demand }) });
    expect(wrong.canSave).toBe(true);
    const info = buildImportInfo(wrong, ['a.xlsx'], bars);
    // Thêm 90 cây, mỗi cây 5 + 6 đoạn.
    expect(info.extraSegments).toBe(90 * 11);
    expect(extraSegmentsOf(info)).toBe(90 * 11);
    expect(info.changes).toMatchObject([{ kind: 'BARS', from: '10', to: '100' }]);
    expect(extraSegmentsOf(null)).toBe(0);
    expect(extraSegmentsOf({ fileNames: [] })).toBe(0);
  });
});

describe('đoạn lấy từ kho', () => {
  it('ghi chú số đã sửa: chiều dài đoạn có dấu chấm nghìn như mọi câu khác', () => {
    const rows = [...demand, demandRow('m15', 1350, 4, 4)];
    const edits = { stockUse: [{ segmentSpecId: 'm15-1350', qty: 4 }] };
    const checked = checkCutImport({ files, edits, context: buildContext({ demand: rows }) });
    const info = buildImportInfo(checked, ['a.xlsx'], undefined);
    expect(info.changes).toEqual([
      { kind: 'STOCK_USE', where: 'Sắt vuông 6zem · 15, đoạn 1.350 mm', from: null, to: '4' },
    ]);
  });

  const cells = [
    { segmentSpecId: '7', steps: 'A', need: 10, have: 4 },
    { segmentSpecId: '7', steps: 'B', need: 5, have: 20 },
  ];

  it('số dùng được = tổng min(cần, có) của các ô', () => {
    expect(stockFreeOfSpec(cells, '7')).toBe(9);
  });

  it('chia số khai vào từng ô theo thứ tự, không quá số có', () => {
    const segment = { ...check.segments[0], segmentSpecId: '7', fromStock: 6 };
    expect(buildStockUse([segment], cells, 3n)).toEqual([
      { warehouse_id: '3', segment_spec_id: '7', segment_steps: 'A', qty: 4 },
      { warehouse_id: '3', segment_spec_id: '7', segment_steps: 'B', qty: 2 },
    ]);
  });
});

// 29/12/2026: đoạn V14 ngắn khai cắt tay từ phôi dư vẫn là việc tổ Phôi phải làm nên số cần giữ nguyên.
describe('đoạn khai cắt tay từ phôi dư', () => {
  const rows = [
    demandRow('m14', 600, 70),
    demandRow('m14', 450, 84),
    demandRow('m14', 100, 40, 0, 'sNgan'),
  ];
  const checked = checkCutImport({
    files: [
      buildFile('f1', [{ spec: 'V14x0.6', patterns: [{ counts: [5, 6], bars: 14, offcut: 284 }] }]),
    ],
    edits: { manualCut: [{ segmentSpecId: 'sNgan', qty: 40 }] },
    context: buildContext({ demand: rows }),
  });

  it('dòng đoạn ghi số cắt tay, số cần không giảm, không mua thêm cây', () => {
    const { purchase_plan } = buildImportResponse({
      check: checked,
      segmentSpecLookup: new Map(rows.map((d) => [`m14:${d.cutLengthMm}`, BigInt(d.cutLengthMm)])),
      standardLengths: [6000],
      stockUse: [],
    });
    expect(purchase_plan[0].total_bars).toBe(14);
    expect(purchase_plan[0].pieces).toContainEqual({
      size: 100,
      demand: 40,
      produced: 0,
      surplus: 0,
      manual_cut: 40,
    });
    expect(purchase_plan[0].pieces?.find((p) => p.size === 600)).not.toHaveProperty('manual_cut');
  });

  it('ghi vào danh sách chỗ người nhập đã sửa', () => {
    expect(buildImportInfo(checked, ['a.xlsx'], undefined).changes).toEqual([
      {
        kind: 'MANUAL_CUT',
        where: 'Sắt vuông 6zem · 14, đoạn 100 mm',
        from: null,
        to: '40',
      },
    ]);
  });
});

// 30/12/2026: đoạn cắt xéo xếp lồng chiếm ít hơn chiều dài, phần xuất sắt / báo cắt cần biết số này.
describe('đoạn cắt xéo', () => {
  it('dòng đoạn ghi số mm mỗi đoạn chiếm trên cây; đoạn thường không ghi', () => {
    const rows = [demandRow('m15', 600, 50), demandRow('m15', 130, 200)];
    const checkedMiter = checkCutImport({
      files: [
        buildFile('f1', [
          {
            segments: [
              { header: 'A1\nV15x0.6\n01.2 – KHUNG', length: 600 },
              { header: 'K1\nV15x0.6 (cắt xéo)\n01.1 – MẶT BÀN', length: 130 },
            ],
            patterns: [{ counts: [5, 20], bars: 10, offcut: 600 }],
          },
        ]),
      ],
      context: buildContext({ demand: rows }),
    });
    const { purchase_plan } = buildImportResponse({
      check: checkedMiter,
      segmentSpecLookup: new Map(rows.map((d) => [`m15:${d.cutLengthMm}`, BigInt(d.cutLengthMm)])),
      standardLengths: [6000],
      stockUse: [],
    });
    const pieces = purchase_plan[0].pieces ?? [];
    expect(pieces.find((p) => p.size === 130)).toMatchObject({ produced: 200, bar_mm: 118.5 });
    expect(pieces.find((p) => p.size === 600)).not.toHaveProperty('bar_mm');
  });
});
