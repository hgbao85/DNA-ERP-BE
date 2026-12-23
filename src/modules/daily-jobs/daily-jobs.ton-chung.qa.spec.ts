import type {
  MaterialsShortageResponse,
  MaterialsShortageRow,
} from '../materials-shortage/materials-shortage.types';
import { DailyJobsService } from './daily-jobs.service';

/**
 * Lỗi C phần 1 - AC26: tin sáng "vật tư sắp thiếu" có câu cho dòng chốt / pat / sắt phi / la tấm tồn chung, có TÊN XƯỞNG trong câu
 * (4b-11: 2 dòng "Chốt Fi6" của 2 xưởng không được đọc như trùng); không thêm loại tin mới (cùng 4 trường tham số).
 */
const row = (over: Partial<MaterialsShortageRow>): MaterialsShortageRow => ({
  key: '1|0|',
  materialId: '1',
  code: 'SAT-042',
  name: 'Chốt Fi6',
  unit: 'kg',
  stockLengthMm: null,
  spec: null,
  groupName: 'Sắt',
  onHand: 5,
  incomingOrdered: 0,
  overdueOrdered: 0,
  incomingNotOrdered: 0,
  demandInHorizon: 50,
  firstShortDay: '2026-12-11',
  shortQty: 45,
  timeline: [],
  lenhs: [{ lenhCode: 'L1', piId: '7', needDay: '2026-12-11', needQty: 30, shortQty: 25 }],
  pool: 'TON_CHUNG_RA',
  warehouseName: 'Xưởng X',
  negativeStock: false,
  roundUp: false,
  ...over,
});

const resp = (rows: MaterialsShortageRow[]): MaterialsShortageResponse => ({
  today: '2026-12-07',
  horizonDays: 14,
  rows,
  notes: [],
});

describe('DailyJobsService.shortageDigest - tồn chung (QA lỗi C, AC26)', () => {
  it('AC26: dòng chốt tồn chung vào tin, câu có tên vật tư + tên xưởng + số thiếu + ngày', () => {
    const r = DailyJobsService.shortageDigest(resp([row({})]))!;
    expect(r.shortCount).toBe(1);
    expect(r.lines).toContain('Chốt Fi6');
    expect(r.lines).toContain('Xưởng X');
    expect(r.lines).toContain('45');
    expect(r.lines).toContain('11/12');
    expect(r.lines).toContain('L1');
  });

  it('AC26: chốt / pat / sắt phi / la tấm của cùng xưởng: mỗi dòng 1 câu, đủ cả 4 vật tư', () => {
    const r = DailyJobsService.shortageDigest(
      resp([
        row({ name: 'Chốt Fi6' }),
        row({ name: 'Pat', unit: 'cái', shortQty: 100 }),
        row({ name: 'Sắt phi 6', pool: 'TON_CHUNG_VAO', shortQty: 35.45 }),
        row({ name: 'La tấm', pool: 'TON_CHUNG_VAO', unit: 'tấm', shortQty: 2 }),
      ]),
    )!;
    expect(r.shortCount).toBe(4);
    for (const name of ['Chốt Fi6', 'Pat', 'Sắt phi 6', 'La tấm']) expect(r.lines).toContain(name);
    expect(r.lines).toContain('tấm');
    expect(r.lines).toContain('cái');
    // Mỗi câu của dòng tồn chung mang tên xưởng (4 câu -> 4 lần "Xưởng X").
    expect(r.lines.split('Xưởng X')).toHaveLength(5);
  });

  it('4b-11: hai xưởng cùng thiếu "Chốt Fi6" -> hai câu phân biệt được bằng tên xưởng', () => {
    const r = DailyJobsService.shortageDigest(
      resp([
        row({ warehouseName: 'Xưởng X', shortQty: 45 }),
        row({ warehouseName: 'Xưởng Y', shortQty: 8, key: '1|0|y' }),
      ]),
    )!;
    expect(r.lines).toContain('Xưởng X');
    expect(r.lines).toContain('Xưởng Y');
  });

  it('dòng theo lệnh cũ (pool LENH) không bị gắn tên xưởng, câu giữ nguyên như trước', () => {
    const r = DailyJobsService.shortageDigest(
      resp([
        row({
          name: 'Sắt hộp',
          pool: 'LENH',
          warehouseName: null,
          shortQty: 10,
          firstShortDay: '2026-12-08',
          lenhs: [{ lenhCode: 'A', piId: '1', needDay: '2026-12-08', needQty: 10, shortQty: 10 }],
        }),
      ]),
    )!;
    expect(r.lines).toBe('Sắt hộp: thiếu 10 kg từ 08/12 · A.');
  });

  it('AC26: không thêm loại tin / trường mới - kết quả vẫn chỉ 4 trường của tin cũ', () => {
    const r = DailyJobsService.shortageDigest(resp([row({})]))!;
    expect(Object.keys(r).sort()).toEqual(
      ['horizonDays', 'lines', 'overdueOrderedCount', 'shortCount'].sort(),
    );
  });
});
