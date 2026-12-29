import type { PrismaServiceType } from '../../prisma/prisma.service';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../constants/roles.constant';
import { loadPhoiStatsAccess } from './phoi-stats-access.util';

const access = (
  user: { stages?: string[]; roles?: string[]; workshopId?: bigint | null } | null,
) => {
  const row = user && {
    statsStages: user.stages ?? [],
    workshopId: user.workshopId ?? null,
    workshop: user.workshopId != null ? { name: 'Xưởng thử' } : null,
    roles: (user.roles ?? []).map((name) => ({ role: { name } })),
  };
  const prisma = { user: { findUnique: () => Promise.resolve(row) } };
  return loadPhoiStatsAccess(prisma as unknown as Pick<PrismaServiceType, 'user'>, 'u1');
};

describe('loadPhoiStatsAccess', () => {
  it('thống kê có tổ Phôi: được, theo xưởng của tài khoản', async () => {
    expect(await access({ stages: ['PHOI'], workshopId: 3n })).toEqual({
      isAdmin: false,
      workshopId: 3n,
      workshopName: 'Xưởng thử',
    });
  });

  it('Admin: được mọi xưởng dù tài khoản có gắn xưởng', async () => {
    expect(await access({ roles: [DEFAULT_ROLES.ADMIN], workshopId: 3n })).toEqual({
      isAdmin: true,
      workshopId: null,
      workshopName: null,
    });
  });

  it.each([
    ['không có tài khoản', null],
    ['thủ kho không có tổ nào', { stages: [] }],
    ['thống kê chỉ có tổ Hàn', { stages: ['HAN'] }],
    ['công nhân lỡ gán tổ Phôi', { stages: ['PHOI'], roles: [BUSINESS_ROLES.FLOOR_WORKER] }],
  ])('%s: không được', async (_label, user) => {
    expect(await access(user)).toBeNull();
  });
});
