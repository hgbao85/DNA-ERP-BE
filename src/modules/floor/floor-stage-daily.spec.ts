import { buildStageDaily, type DailyReportSource, vnDayAndShift } from './floor-stage-daily';

const spec = (materialId: bigint, code: string, len: number | string, id = 1n) => ({
  id,
  cutLengthMm: len,
  materialId,
  material: { code, name: `Sắt ${code}` },
});

const noRev = { cutBundleId: null, stepBatch: null, productionBatch: null };

const cut = (
  at: string,
  qty: number,
  s = spec(1n, 'S1', '445'),
  over: Partial<DailyReportSource> = {},
): DailyReportSource => ({
  createdAt: new Date(at),
  kind: 'CUT',
  cutBundleId: 10n,
  stepBatch: null,
  productionBatch: null,
  reversalOf: null,
  lines: [{ qty, segmentSpec: s, piece: null }],
  ...over,
});

const piece = (
  at: string,
  qty: number,
  stage: string,
  id = 5n,
  code = 'M1',
): DailyReportSource => ({
  createdAt: new Date(at),
  kind: 'PIECE',
  cutBundleId: null,
  stepBatch: null,
  productionBatch: { stage },
  reversalOf: null,
  lines: [{ qty, segmentSpec: null, piece: { id, code, name: `Mảnh ${code}` } }],
});

describe('vnDayAndShift', () => {
  it('11:59 VN là sáng, 12:00 VN là chiều', () => {
    expect(vnDayAndShift(new Date('2026-12-01T04:59:00Z'))).toEqual({
      day: '2026-12-01',
      shift: 'morning',
    });
    expect(vnDayAndShift(new Date('2026-12-01T05:00:00Z'))).toEqual({
      day: '2026-12-01',
      shift: 'afternoon',
    });
  });

  it('23:30 UTC là 06:30 sáng hôm sau giờ VN; 20:00 VN vẫn là chiều', () => {
    expect(vnDayAndShift(new Date('2026-12-01T23:30:00Z'))).toEqual({
      day: '2026-12-02',
      shift: 'morning',
    });
    expect(vnDayAndShift(new Date('2026-12-01T13:00:00Z'))).toEqual({
      day: '2026-12-01',
      shift: 'afternoon',
    });
  });
});

describe('buildStageDaily', () => {
  it('gộp sáng / chiều theo ngày, ngày tăng dần, total = tổng', () => {
    const b = buildStageDaily(
      [
        cut('2026-12-02T01:00:00Z', 10), // 08:00 VN sáng 02/12
        cut('2026-12-02T08:00:00Z', 4), // 15:00 VN chiều 02/12
        cut('2026-12-01T01:00:00Z', 7), // sáng 01/12
      ],
      'PHOI',
    );
    expect(b.days).toEqual(['2026-12-01', '2026-12-02']);
    expect(b.rows).toHaveLength(1);
    expect(b.rows[0].key).toBe('s:1:CAT:445');
    expect(b.rows[0].cells).toEqual([
      { day: '2026-12-01', morning: 7, afternoon: 0 },
      { day: '2026-12-02', morning: 10, afternoon: 4 },
    ]);
    expect(b.rows[0].total).toBe(21);
  });

  it('dòng đảo tính vào ngày / buổi của lần báo gốc, ô gốc giảm, không sinh ô âm', () => {
    const orig = cut('2026-12-01T01:00:00Z', 10);
    const rev = cut('2026-12-03T09:00:00Z', -4, undefined, {
      cutBundleId: null,
      reversalOf: { createdAt: orig.createdAt, ...noRev, cutBundleId: 10n },
    });
    const b = buildStageDaily([orig, rev], 'PHOI');
    expect(b.days).toEqual(['2026-12-01']);
    expect(b.rows[0].cells).toEqual([{ day: '2026-12-01', morning: 6, afternoon: 0 }]);
    expect(b.rows[0].total).toBe(6);
  });

  it('huỷ hết lần báo thì dòng 0 bị bỏ', () => {
    const orig = cut('2026-12-01T01:00:00Z', 10);
    const rev = cut('2026-12-02T01:00:00Z', -10, undefined, {
      reversalOf: { createdAt: orig.createdAt, ...noRev, cutBundleId: 10n },
    });
    const b = buildStageDaily([orig, rev], 'PHOI');
    expect(b.rows).toEqual([]);
    expect(b.days).toEqual([]);
  });

  it('đợt đã bị xoá (cả gốc và đảo null) thì bỏ cả hai', () => {
    const orig = cut('2026-12-01T01:00:00Z', 10, undefined, { cutBundleId: null });
    const rev = cut('2026-12-02T01:00:00Z', -10, undefined, {
      cutBundleId: null,
      reversalOf: { createdAt: orig.createdAt, ...noRev },
    });
    expect(buildStageDaily([orig, rev], 'PHOI').rows).toEqual([]);
  });

  it('dòng đảo mất stepBatch thì lấy của lần báo gốc', () => {
    const step = (
      at: string,
      qty: number,
      over: Partial<DailyReportSource>,
    ): DailyReportSource => ({
      createdAt: new Date(at),
      kind: 'STEP',
      cutBundleId: null,
      stepBatch: { step: 'UON' },
      productionBatch: null,
      reversalOf: null,
      lines: [{ qty, segmentSpec: spec(1n, 'S1', 445), piece: null }],
      ...over,
    });
    const orig = step('2026-12-01T01:00:00Z', 8, {});
    const rev = step('2026-12-02T01:00:00Z', -3, {
      stepBatch: null,
      reversalOf: { createdAt: orig.createdAt, ...noRev, stepBatch: { step: 'UON' } },
    });
    const b = buildStageDaily([orig, rev], 'PHOI');
    expect(b.rows[0].key).toBe('s:1:UON:445');
    expect(b.rows[0].total).toBe(5);
  });

  it('gộp nhiều SegmentSpec cùng (sắt, chiều dài, công đoạn) vào 1 key; chiều dài lẻ giữ "590.5"', () => {
    const b = buildStageDaily(
      [
        cut('2026-12-01T01:00:00Z', 3, spec(1n, 'S1', '590.5', 1n)),
        cut('2026-12-01T01:30:00Z', 2, spec(1n, 'S1', '590.5', 2n)),
      ],
      'PHOI',
    );
    expect(b.rows).toHaveLength(1);
    expect(b.rows[0].key).toBe('s:1:CAT:590.5');
    expect(b.rows[0].cutLengthMm).toBe(590.5);
    expect(b.rows[0].total).toBe(5);
  });

  it('lọc tổ: Phôi không lẫn PIECE của Hàn; Hàn chỉ lấy PIECE stage HAN', () => {
    const reports = [
      cut('2026-12-01T01:00:00Z', 5),
      piece('2026-12-01T01:00:00Z', 2, 'PHOI', 5n, 'M1'),
      piece('2026-12-01T01:00:00Z', 9, 'HAN', 6n, 'M2'),
    ];
    const phoi = buildStageDaily(reports, 'PHOI');
    expect(phoi.rows.map((r) => r.key)).toEqual(['s:1:CAT:445', 'p5']);
    const han = buildStageDaily(reports, 'HAN');
    expect(han.rows.map((r) => r.key)).toEqual(['p6']);
    expect(han.rows[0].step).toBe('PIECE');
    expect(buildStageDaily(reports, 'SON').rows).toEqual([]);
  });

  it('PIECE không có productionBatch thì bỏ', () => {
    const r = piece('2026-12-01T01:00:00Z', 2, 'HAN');
    expect(buildStageDaily([{ ...r, productionBatch: null }], 'HAN').rows).toEqual([]);
  });

  it('thứ tự: CAT, công đoạn phụ theo thứ tự nghiệp vụ, mã sắt, chiều dài tăng, mảnh sau cùng', () => {
    const stepRep = (step: string, s: ReturnType<typeof spec>): DailyReportSource => ({
      createdAt: new Date('2026-12-01T01:00:00Z'),
      kind: 'STEP',
      cutBundleId: null,
      stepBatch: { step },
      productionBatch: null,
      reversalOf: null,
      lines: [{ qty: 1, segmentSpec: s, piece: null }],
    });
    const b = buildStageDaily(
      [
        piece('2026-12-01T01:00:00Z', 1, 'PHOI', 9n, 'A1'),
        stepRep('DAP', spec(1n, 'S1', 100)),
        stepRep('UON', spec(1n, 'S1', 100)),
        cut('2026-12-01T01:00:00Z', 1, spec(2n, 'S2', 100)),
        cut('2026-12-01T01:00:00Z', 1, spec(1n, 'S1', 600)),
        cut('2026-12-01T01:00:00Z', 1, spec(1n, 'S1', 200)),
      ],
      'PHOI',
    );
    expect(b.rows.map((r) => r.key)).toEqual([
      's:1:CAT:200',
      's:1:CAT:600',
      's:2:CAT:100',
      's:1:UON:100',
      's:1:DAP:100',
      'p9',
    ]);
  });

  describe('mảnh Phôi có công đoạn (PieceStepBatch)', () => {
    const ps = (at: string, step: string, qty: number, id = 7n, code = 'PB-C') => ({
      reportedAt: new Date(at),
      step,
      qty,
      piece: { id, code, name: `Mảnh ${code}` },
    });

    it('vào đúng ngày / buổi VN, key p<pieceId>:<step>, không có vật tư / chiều dài', () => {
      const b = buildStageDaily([], 'PHOI', [
        ps('2026-12-01T23:30:00Z', 'CAT', 10), // 06:30 VN sáng 02/12
        ps('2026-12-02T08:00:00Z', 'CAT', 6), // 15:00 VN chiều 02/12
      ]);
      expect(b.days).toEqual(['2026-12-02']);
      expect(b.rows).toHaveLength(1);
      expect(b.rows[0]).toMatchObject({
        key: 'p7:CAT',
        step: 'CAT',
        pieceId: '7',
        pieceCode: 'PB-C',
        materialId: null,
        cutLengthMm: null,
        total: 16,
        cells: [{ day: '2026-12-02', morning: 10, afternoon: 6 }],
      });
    });

    it('thứ tự: cùng công đoạn thì đoạn sắt trước, mảnh sau; theo stepRank', () => {
      const b = buildStageDaily([cut('2026-12-01T01:00:00Z', 1)], 'PHOI', [
        ps('2026-12-01T01:00:00Z', 'UON', 1, 8n, 'A1'),
        ps('2026-12-01T01:00:00Z', 'CAT', 1, 9n, 'Z9'),
        ps('2026-12-01T01:00:00Z', 'CAT', 1, 7n, 'B1'),
      ]);
      expect(b.rows.map((r) => r.key)).toEqual(['s:1:CAT:445', 'p7:CAT', 'p9:CAT', 'p8:UON']);
    });

    it('Hàn / Sơn bỏ qua tham số này', () => {
      const p = [ps('2026-12-01T01:00:00Z', 'CAT', 5)];
      expect(buildStageDaily([], 'HAN', p).rows).toEqual([]);
      expect(buildStageDaily([], 'SON', p).rows).toEqual([]);
    });
  });
});
