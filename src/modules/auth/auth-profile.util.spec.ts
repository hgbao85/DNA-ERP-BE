import { STATS_ENTRY_VIEW_GRANTS } from '../../common/constants/stats-entry-view-grants.constant';
import type { AuthUserProfile } from '../users/users.service';
import { derivePermissions } from './auth-profile.util';

/** Gói 2: tài khoản có tổ Phôi trong statsStages được thêm quyền XEM cho các GET của tab "Nhập tay". */
describe('derivePermissions - statsStages (gói 2)', () => {
  const profile = (statsStages: string[], perms: string[] = ['STOCK:VIEW']) =>
    ({
      statsStages,
      roles: [
        {
          role: {
            name: 'WAREHOUSE_STAFF',
            permissions: perms.map((p) => {
              const [module, action] = p.split(':');
              return { permission: { module, action } };
            }),
          },
        },
      ],
    }) as unknown as AuthUserProfile;

  it('hằng số chỉ gồm quyền VIEW, đúng 5 module', () => {
    expect([...STATS_ENTRY_VIEW_GRANTS].sort()).toEqual(
      [
        'MATERIAL_YIELD_ISSUE:VIEW',
        'MATERIAL_YIELD_RECIPE:VIEW',
        'PRODUCTION_BATCH:VIEW',
        'PRODUCTION_ORDER:VIEW',
        'QC_REVIEW:VIEW',
      ].sort(),
    );
    for (const code of STATS_ENTRY_VIEW_GRANTS) expect(code.endsWith(':VIEW')).toBe(true);
  });

  it('statsStages chứa PHOI: cộng quyền xem, giữ quyền của vai', () => {
    const perms = derivePermissions(profile(['PHOI', 'HAN']));
    expect(perms).toEqual(expect.arrayContaining(['STOCK:VIEW', ...STATS_ENTRY_VIEW_GRANTS]));
    expect(perms.some((p) => /:(CREATE|UPDATE|DELETE|APPROVE)$/.test(p))).toBe(false);
  });

  it('không trùng khi vai đã có sẵn quyền đó', () => {
    const perms = derivePermissions(profile(['PHOI'], ['PRODUCTION_BATCH:VIEW']));
    expect(perms.filter((p) => p === 'PRODUCTION_BATCH:VIEW')).toHaveLength(1);
  });

  it('tài khoản FLOOR_WORKER có statsStages (dữ liệu lỡ gán) cũng KHÔNG được cộng quyền', () => {
    const p = profile(['PHOI']);
    (p.roles[0].role as { name: string }).name = 'FLOOR_WORKER';
    expect(derivePermissions(p)).toEqual(['STOCK:VIEW']);
  });

  it('chỉ Hàn / Sơn (không có Phôi) hoặc statsStages rỗng / thiếu: KHÔNG thêm quyền', () => {
    expect(derivePermissions(profile(['HAN']))).toEqual(['STOCK:VIEW']);
    expect(derivePermissions(profile(['SON']))).toEqual(['STOCK:VIEW']);
    expect(derivePermissions(profile([]))).toEqual(['STOCK:VIEW']);
    expect(derivePermissions({ roles: [] } as unknown as AuthUserProfile)).toEqual([]);
  });
});
