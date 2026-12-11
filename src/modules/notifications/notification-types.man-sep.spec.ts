import { NOTIFICATION_TYPES } from './notification-types';

describe('loại tin gói màn Sếp (tin sáng Giám đốc)', () => {
  const digest = { summary: '3 việc chờ duyệt', lines: 'a\nb', recipientIds: ['g1', 'g2'] };

  it('MORNING_BOSS_DIGEST: gửi đúng người nhận truyền vào, link Xem nhanh, không phải CRITICAL', () => {
    const def = NOTIFICATION_TYPES.MORNING_BOSS_DIGEST;
    expect(def.entityType).toBe('MORNING_DIGEST');
    expect(def.severity).not.toBe('CRITICAL');
    expect(def.recipients(digest)).toEqual({ userIds: ['g1', 'g2'] });
    expect(def.link?.(digest)).toEqual({ module: 'boss', page: 'xem-nhanh' });
    expect(def.title(digest)).toContain('3 việc chờ duyệt');
    expect(def.message(digest)).toBe('a\nb');
  });

  it.each(['MORNING_BOSS_DIGEST_FAILED', 'BOSS_DIGEST_QUEUE_FAILED'])(
    '%s: chỉ Admin nhận, link Tình trạng hệ thống, chữ tiếng Việt',
    (t) => {
      const def = NOTIFICATION_TYPES[t];
      const p = { reason: 'mất kết nối', failedType: 'PI_WORKSHOP_CHANGED' };
      expect(def.recipients(p)).toEqual({ roles: ['ADMIN'] });
      expect(def.link?.(p)).toEqual({ module: 'admin', page: 'system-status' });
      expect(def.message(p)).toContain('mất kết nối');
    },
  );

  it('MORNING_BOSS_DIGEST_FAILED là "cần xử lý" (có đường tự đóng ở nơi gửi), QUEUE_FAILED chỉ là cảnh báo', () => {
    expect(NOTIFICATION_TYPES.MORNING_BOSS_DIGEST_FAILED.category).toBe('ACTION_REQUIRED');
    expect(NOTIFICATION_TYPES.BOSS_DIGEST_QUEUE_FAILED.category).toBe('ALERT');
  });
});
