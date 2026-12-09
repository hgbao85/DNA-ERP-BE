import { DATA_HEALTH_CHECKS } from './data-health.checks';

/** CK / ĐG ghi tên (09/12/2026): phép kiểm công nhân chuyền kiểm / đóng gói chưa gắn kho thành phẩm. */
describe('DATA_HEALTH_CHECKS - fg-workers-without-warehouse', () => {
  const check = DATA_HEALTH_CHECKS.find((c) => c.code === 'fg-workers-without-warehouse');

  it('có khai báo, chỉ đọc, có entity_key, đủ cột, giới hạn dòng', () => {
    expect(check).toBeDefined();
    const sql = check!.sql.sql;
    expect(sql).toContain('AS entity_key');
    expect(sql).toContain('LIMIT');
    expect(sql).not.toMatch(/FOR UPDATE/i);
    for (const col of check!.columns) expect(sql).toContain(` ${col.key}`);
  });

  it('lọc công nhân CK / ĐG đang hoạt động mà scope không phải mã kho THANH_PHAM đang dùng', () => {
    const sql = check!.sql.sql;
    expect(sql).toContain(`('CHUYEN_KIEM', 'DONG_GOI')`);
    expect(sql).toContain(`'FLOOR_WORKER'`);
    expect(sql).toContain(`"deletedAt" IS NULL AND u."isActive"`);
    expect(sql).toContain('NOT EXISTS');
    expect(sql).toContain(`w.code = u."warehouseScope"`);
    expect(sql).toContain(`'THANH_PHAM'`);
    expect(sql).toContain('NOT w."isVirtual"');
  });
});
