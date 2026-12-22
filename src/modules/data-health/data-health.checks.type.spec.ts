import type { Prisma } from '../../generated/prisma/client';
import type { DataHealthCheck, DataHealthLoader } from './data-health.checks';

/**
 * Kiểu `DataHealthCheck` là union ĐÚNG MỘT trong hai (`sql` hoặc `load`). Kiểm ở thời điểm biên dịch:
 * nới kiểu thành `{ sql?; load? }` làm các `@ts-expect-error` dưới đây thành "không có lỗi" -> file không biên dịch -> ts-jest đỏ.
 */
const base = {
  code: 'X',
  area: 'KCS' as const,
  title: 't',
  severity: 'LOW' as const,
  description: 'd',
  hint: 'h',
  columns: [],
};
const sql = {} as Prisma.Sql;
const load: DataHealthLoader = () => Promise.resolve([]);

describe('DataHealthCheck - đúng một trong hai: sql hoặc load', () => {
  it('chỉ khai sql, hoặc chỉ khai load: biên dịch được', () => {
    const onlySql: DataHealthCheck = { ...base, sql };
    const onlyLoad: DataHealthCheck = { ...base, load };
    expect(onlySql).toBeDefined();
    expect(onlyLoad).toBeDefined();
  });

  it('khai cả sql lẫn load: lỗi biên dịch', () => {
    // @ts-expect-error khai cả hai là sai
    const both: DataHealthCheck = { ...base, sql, load };
    expect(both).toBeDefined();
  });

  it('khai thiếu cả hai: lỗi biên dịch', () => {
    // @ts-expect-error thiếu cả hai là sai
    const neither: DataHealthCheck = { ...base };
    expect(neither).toBeDefined();
  });
});
