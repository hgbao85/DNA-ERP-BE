import { DATA_HEALTH_CHECKS } from './data-health.checks';

/** Gói 2 (K10): 2 phép kiểm soát công nhân / máy chưa gắn xưởng trước ngày bật thống kê nhập. */
describe('DATA_HEALTH_CHECKS - gói 2', () => {
  const byCode = (code: string) => DATA_HEALTH_CHECKS.find((c) => c.code === code);

  it.each(['workers-without-workshop', 'workstations-without-workshop'])(
    'có phép kiểm %s',
    (code) => {
      const check = byCode(code);
      expect(check).toBeDefined();
      expect(check?.title).toMatch(/chưa gắn xưởng|chưa có người làm/);
    },
  );

  it.each([
    'workers-without-workshop',
    'workstations-without-workshop',
    'floor-reports-without-worker',
  ])('%s: chỉ đọc, có entity_key, đủ cột khai, giới hạn dòng', (code) => {
    const check = byCode(code)!;
    const sql = check.sql.sql;
    expect(sql).toContain('AS entity_key');
    expect(sql).not.toMatch(/FOR UPDATE/i);
    expect(sql).toContain('LIMIT');
    for (const col of check.columns) expect(sql).toContain(` ${col.key}`);
  });

  it('mã phép kiểm không trùng nhau', () => {
    const codes = DATA_HEALTH_CHECKS.map((c) => c.code);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('công nhân: chỉ FLOOR_WORKER đang hoạt động, tổ Phôi / Hàn / Sơn, chưa gắn xưởng', () => {
    const sql = byCode('workers-without-workshop')!.sql.sql;
    expect(sql).toContain(`"workshopId" IS NULL`);
    expect(sql).toContain(`"deletedAt" IS NULL`);
    expect(sql).toContain(`'FLOOR_WORKER'`);
    expect(sql).toContain(`('PHOI', 'HAN', 'SON')`);
  });

  it('máy: chỉ máy đang bật kind CUT / STEP / PIECE chưa gắn xưởng', () => {
    const sql = byCode('workstations-without-workshop')!.sql.sql;
    expect(sql).toContain(`"workshopId" IS NULL`);
    expect(sql).toContain(`"isActive"`);
    expect(sql).toContain(`('CUT', 'STEP', 'PIECE')`);
  });

  it('sổ báo: lọc workerId IS NULL, gợi ý chạy lại bản điền dữ liệu cũ', () => {
    const check = byCode('floor-reports-without-worker')!;
    expect(check.sql.sql).toContain('floor_reports');
    expect(check.sql.sql).toContain(`"workerId" IS NULL`);
    expect(check.hint).toContain('20261208130100_thong_ke_nhap_thay_dien_cu');
  });

  it('V2 (T6): soát cả 2 bảng nhập tay mảnh / vật tư ra thiếu workerId, mỗi dòng ghi rõ bảng', () => {
    const check = byCode('floor-reports-without-worker')!;
    const sql = check.sql.sql;
    for (const table of ['piece_step_batches', 'material_yield_step_batches']) {
      expect(sql).toMatch(
        new RegExp(
          String.raw`FROM ${table} f\s+JOIN users u ON u.id = f."reportedById"\s+WHERE f."workerId" IS NULL`,
        ),
      );
    }
    expect(sql).toContain('AS bang');
    expect(check.columns.map((c) => c.key)).toContain('bang');
  });
});
