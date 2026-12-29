import { CutPlanSource } from '../../../generated/prisma/client';
import {
  cutImportModeMessage,
  loadCutPlanSource,
  loadCutPlanSources,
  parseCutPlanSourceByWorkshop,
  recutHint,
} from './cut-plan-source.util';

const WORKSHOPS = [
  { id: 1n, code: 'PHU_AN', name: 'Phú An', isActive: true },
  { id: 2n, code: 'PHUOC_AN', name: 'Phước An', isActive: true },
  { id: 3n, code: 'DA_NGUNG', name: 'Xưởng đã ngừng', isActive: false },
];

/** `byWorkshop` = cột `cutPlanSourceByWorkshop`; bỏ trống = chưa có dòng cấu hình. */
function dbOf(byWorkshop?: unknown, workshops = WORKSHOPS) {
  return {
    systemConfig: {
      findUnique: jest
        .fn()
        .mockResolvedValue(
          byWorkshop === undefined ? null : { cutPlanSourceByWorkshop: byWorkshop },
        ),
    },
    workshop: {
      findUnique: jest.fn(({ where }: { where: { id: bigint } }) =>
        Promise.resolve(workshops.find((w) => w.id === where.id) ?? null),
      ),
      findMany: jest.fn().mockResolvedValue(workshops),
    },
  };
}

describe('parseCutPlanSourceByWorkshop', () => {
  it('bỏ giá trị lạ, giữ các xưởng khai đúng', () => {
    expect(
      parseCutPlanSourceByWorkshop({ PHU_AN: 'IMPORT', PHUOC_AN: 'SOLVER', A: 'TOOL', B: null }),
    ).toEqual({ PHU_AN: 'IMPORT', PHUOC_AN: 'SOLVER' });
  });

  it.each([null, undefined, 'IMPORT', 1, [['PHU_AN', 'IMPORT']]])('sai dạng %j -> {}', (raw) => {
    expect(parseCutPlanSourceByWorkshop(raw)).toEqual({});
  });
});

describe('loadCutPlanSource', () => {
  const load = (db: ReturnType<typeof dbOf>, workshopId: bigint | null) =>
    loadCutPlanSource(db as never, workshopId);

  it('đúng xưởng khai IMPORT thì nhập từ tool', async () => {
    expect(await load(dbOf({ PHU_AN: 'IMPORT' }), 1n)).toBe(CutPlanSource.IMPORT);
  });

  it('chưa biết xưởng thì ERP tự tính', async () => {
    expect(await load(dbOf({ PHU_AN: 'IMPORT' }), null)).toBe(CutPlanSource.SOLVER);
  });

  it('xưởng không khai hoặc không có thật thì ERP tự tính', async () => {
    expect(await load(dbOf({ PHU_AN: 'IMPORT' }), 2n)).toBe(CutPlanSource.SOLVER);
    expect(await load(dbOf({ PHU_AN: 'IMPORT' }), 99n)).toBe(CutPlanSource.SOLVER);
  });

  it('chưa có cấu hình hoặc không xưởng nào nhập từ tool thì ERP tự tính, khỏi tra xưởng', async () => {
    for (const db of [dbOf(), dbOf({}), dbOf({ PHU_AN: 'SOLVER' })]) {
      expect(await load(db, 1n)).toBe(CutPlanSource.SOLVER);
      expect(db.workshop.findUnique).not.toHaveBeenCalled();
    }
  });
});

describe('loadCutPlanSources', () => {
  const load = (byWorkshop: unknown, workshops = WORKSHOPS) =>
    loadCutPlanSources(dbOf(byWorkshop, workshops) as never);

  it('mỗi xưởng đang dùng 1 nguồn; xưởng không khai, xưởng lạ, chưa biết xưởng = ERP tự tính', async () => {
    const sources = await load({ PHU_AN: 'IMPORT' });
    expect(sources.workshops).toEqual([
      { id: 1n, code: 'PHU_AN', name: 'Phú An', source: 'IMPORT' },
      { id: 2n, code: 'PHUOC_AN', name: 'Phước An', source: 'SOLVER' },
    ]);
    expect([1n, 2n, 99n, null].map((id) => sources.of(id))).toEqual([
      'IMPORT',
      'SOLVER',
      'SOLVER',
      'SOLVER',
    ]);
    expect([sources.anyImport, sources.anySolver]).toEqual([true, true]);
  });

  it('xưởng đã ngừng không tính vào anyImport, nhưng hỏi đúng xưởng đó vẫn ra IMPORT', async () => {
    const sources = await load({ DA_NGUNG: 'IMPORT' });
    expect(sources.anyImport).toBe(false);
    expect(sources.of(3n)).toBe(CutPlanSource.IMPORT);
  });

  it('mọi xưởng đang dùng đều nhập từ tool: xưởng đã ngừng không làm anySolver thành đúng', async () => {
    const sources = await load({ PHU_AN: 'IMPORT', PHUOC_AN: 'IMPORT' });
    expect(sources.anySolver).toBe(false);
    expect(sources.of(3n)).toBe(CutPlanSource.SOLVER);
  });

  it('chưa khai xưởng nào thì ERP vẫn tự tính', async () => {
    const sources = await load({}, []);
    expect([sources.anyImport, sources.anySolver]).toEqual([false, true]);
  });
});

describe('câu chỉ đường', () => {
  it('xưởng nhập từ tool thì không nhắc "Tính lại"', () => {
    expect(recutHint(CutPlanSource.IMPORT)).not.toContain('Tính lại');
    expect(recutHint(CutPlanSource.SOLVER)).toContain('Tính lại');
  });

  it('câu chặn ERP tự tính nêu tên xưởng; mọi xưởng đều nhập thì nói "các xưởng"', () => {
    expect(cutImportModeMessage('Phú An')).toMatch(/^Xưởng Phú An đang nhập bảng cắt từ tool/);
    expect(cutImportModeMessage(null)).toMatch(/^Các xưởng đều đang nhập bảng cắt từ tool/);
  });
});
