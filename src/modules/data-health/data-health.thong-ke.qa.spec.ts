import type { Prisma } from '../../generated/prisma/client';
import { DATA_HEALTH_CHECKS, DataHealthCheck, ROW_LIMIT } from './data-health.checks';

/** Câu SQL của phép kiểm; chạy được với kiểu cũ (`sql` bắt buộc) lẫn kiểu mới (union `sql | load`). */
function sqlOfCheck(c: DataHealthCheck): Prisma.Sql {
  const code = c.code;
  if ('sql' in c && c.sql) return c.sql;
  throw new Error(`${code} chạy bằng hàm, không có SQL`);
}

/**
 * UB12 (QA, gói 2, 08/12/2026) - mục "Kiểm tra dữ liệu" cho K10 / Q8 / Q7d: soát TRƯỚC ngày bật công tắc xưởng.
 * Hai khoá theo hợp đồng: `workers-without-workshop`, `workstations-without-workshop`.
 *
 * Không có DB ở test đơn vị: kiểm khuôn của phép kiểm (khoá, cột, chỉ đọc, giới hạn dòng) và các điều kiện lọc trong câu SQL
 * (đúng đối tượng, đúng trạng thái). Chạy câu SQL thật trên dữ liệu là việc của tester-api / MIG (ghi ở báo cáo).
 */
const WORKERS = 'workers-without-workshop';
const STATIONS = 'workstations-without-workshop';
const REPORTS = 'floor-reports-without-worker';

function checkOf(code: string): DataHealthCheck {
  const c = DATA_HEALTH_CHECKS.find((x) => x.code === code);
  if (!c) throw new Error(`Chưa có phép kiểm "${code}" ở Kiểm tra dữ liệu`);
  return c;
}
/** Câu SQL gộp khoảng trắng, để so điều kiện không phụ thuộc cách xuống dòng. */
const sqlOf = (code: string) => sqlOfCheck(checkOf(code)).sql.replace(/\s+/gu, ' ');

describe.each([WORKERS, STATIONS, REPORTS])('UB12 khuôn phép kiểm "%s" (K10)', (code) => {
  it('có mặt đúng 1 lần, tiêu đề + mô tả + gợi ý bằng tiếng Việt', () => {
    expect(DATA_HEALTH_CHECKS.filter((c) => c.code === code)).toHaveLength(1);
    const c = checkOf(code);
    for (const text of [c.title, c.description, c.hint]) {
      expect(text.trim().length).toBeGreaterThan(10);
      expect(text).toMatch(/[ăâđêôơưáàảãạéèíóòúùý]/iu);
    }
    expect(['HIGH', 'MEDIUM', 'LOW']).toContain(c.severity);
  });

  it('trả cột entity_key + đúng các cột khai ở `columns`; có LIMIT theo trần dòng', () => {
    const c = checkOf(code);
    const sql = sqlOf(code);
    expect(sql).toMatch(/\bentity_key\b/u);
    expect(c.columns.length).toBeGreaterThan(0);
    for (const col of c.columns) {
      expect(sql).toMatch(new RegExp(`\\bAS ${col.key}\\b`, 'u'));
      expect(col.label.length).toBeGreaterThan(0);
    }
    expect(sql).toMatch(/\bLIMIT\b/u);
    expect(sqlOfCheck(c).values).toContain(ROW_LIMIT);
  });

  it('chỉ đọc: không ghi, không khoá dòng (chạy nền mỗi ngày giữa giờ làm)', () => {
    expect(sqlOf(code)).not.toMatch(/\b(INSERT|UPDATE|DELETE|FOR UPDATE|FOR SHARE|TRUNCATE)\b/iu);
  });
});

describe('UB12 công nhân chưa gắn xưởng (K10)', () => {
  it('lọc đúng: tài khoản công nhân (FLOOR_WORKER) đang hoạt động, chưa xoá, chưa gắn xưởng, thuộc tổ Phôi / Hàn / Sơn', () => {
    const sql = sqlOf(WORKERS);
    expect(sql).toMatch(/"workshopId" IS NULL/u);
    expect(sql).toMatch(/FLOOR_WORKER/u);
    expect(sql).toMatch(/"deletedAt" IS NULL/u);
    expect(sql).toMatch(/"isActive"/u);
    for (const stage of ['PHOI', 'HAN', 'SON']) expect(sql).toContain(stage);
  });

  it('không lọt tài khoản văn phòng: có ràng buộc vai công nhân (không chỉ "chưa gắn xưởng")', () => {
    expect(sqlOf(WORKERS)).toMatch(/user_roles|roles/u);
  });

  it('cho Admin thấy tài khoản + họ tên + tổ để gắn xưởng', () => {
    const keys = checkOf(WORKERS).columns.map((c) => c.key);
    expect(keys.length).toBeGreaterThanOrEqual(2);
    expect(keys.join('|')).toMatch(/tai_khoan|username/u);
  });
});

describe('UB12 máy / điểm chưa gắn xưởng (K10 / Q8)', () => {
  it('lọc đúng: máy đang bật, chưa gắn xưởng, loại cắt / công đoạn phụ / mảnh; khu nhận sắt và chuyền kiểm không tính', () => {
    const sql = sqlOf(STATIONS);
    expect(sql).toMatch(/"workshopId" IS NULL/u);
    expect(sql).toMatch(/"isActive"/u);
    for (const kind of ['CUT', 'STEP', 'PIECE']) expect(sql).toContain(kind);
    expect(sql).not.toContain('STEEL_RECEIVE');
  });

  it('cho QLSX / Admin biết mã máy + tên + tổ để sửa', () => {
    const keys = checkOf(STATIONS).columns.map((c) => c.key);
    expect(keys.length).toBeGreaterThanOrEqual(2);
  });
});

describe('UB12 lần báo chưa có người làm (AC29 / V2)', () => {
  it('lọc đúng dòng sổ floor_reports có workerId trống', () => {
    const sql = sqlOf(REPORTS);
    expect(sql).toMatch(/FROM floor_reports/u);
    expect(sql).toMatch(/"workerId" IS NULL/u);
  });

  it('mức cao (số tính lương thiếu người làm) và có cột để Admin tìm lần báo', () => {
    const c = checkOf(REPORTS);
    expect(c.severity).toBe('HIGH');
    expect(c.columns.length).toBeGreaterThanOrEqual(2);
  });
});

describe('UB12 hồi quy: danh sách phép kiểm', () => {
  it('mã không trùng nhau; phép kiểm cũ còn nguyên', () => {
    const codes = DATA_HEALTH_CHECKS.map((c) => c.code);
    expect(new Set(codes).size).toBe(codes.length);
    for (const old of ['STOCK_LEDGER_MISMATCH', 'NEGATIVE_STOCK', 'MILESTONE_ORDER']) {
      expect(codes).toContain(old);
    }
  });
});
