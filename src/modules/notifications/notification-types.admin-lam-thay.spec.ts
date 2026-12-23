import { NOTIFICATION_TYPES } from './notification-types';

/** Admin làm thay (22/12/2026): tin tính cắt báo người bấm Tính, link thêm đường mở Kế hoạch SX cho Admin / KHSX. */
describe('loại tin tính cắt sắt - Admin làm thay', () => {
  const params = {
    label: 'SKU-1',
    proposalId: '9',
    requestedById: 'u-requester',
    reason: 'đổi số bộ',
    summary: 'Tổng 10 cây',
  };

  it.each([
    'CUTTING_SOLVE_DONE',
    'CUTTING_SOLVE_FAILED',
    'CUTTING_DRAFT_CANCELLED',
    'CUTTING_DRAFT_RETURNED',
  ] as const)(
    '%s: link chính Tối ưu cắt sắt + đường phụ mở Kế hoạch SX (gom-cắt, tab kết quả)',
    (t) => {
      const link = NOTIFICATION_TYPES[t].link?.(params);
      expect(link).toMatchObject({ module: 'production', page: 'toi-uu-cat-sat' });
      expect(link).toHaveProperty('alternatives', [
        { module: 'production_plan', page: 'gom-cat', params: { tab: 'results' } },
      ]);
    },
  );

  it.each([
    'CUTTING_SOLVE_DONE',
    'CUTTING_SOLVE_FAILED',
    'CUTTING_DRAFT_CANCELLED',
    'CUTTING_DRAFT_RETURNED',
  ] as const)('%s: người nhận giữ nguyên là người bấm Tính (không đổi)', (t) => {
    expect(NOTIFICATION_TYPES[t].recipients(params)).toEqual({ userIds: ['u-requester'] });
  });

  it('CUTTING_DRAFT_READY: vẫn link Kế hoạch SX tab kết quả, người nhận vai KHSX (không đổi)', () => {
    const def = NOTIFICATION_TYPES.CUTTING_DRAFT_READY;
    expect(def.link?.(params)).toEqual({
      module: 'production_plan',
      page: 'gom-cat',
      params: { tab: 'results' },
    });
    expect(def.recipients(params)).toEqual({ roles: ['PRODUCTION_PLANNER'] });
  });
});
