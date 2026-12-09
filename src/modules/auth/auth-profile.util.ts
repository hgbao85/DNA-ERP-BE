import { BUSINESS_ROLES } from '../../common/constants/roles.constant';
import { STATS_ENTRY_VIEW_GRANTS } from '../../common/constants/stats-entry-view-grants.constant';
import type { AuthUserProfile } from '../users/users.service';

/** Quyền "MODULE:ACTION" của tài khoản (gộp từ mọi vai trò) - dùng khi cấp token và khi đối chiếu lại DB (LiveAuthService). */
export function derivePermissions(user: AuthUserProfile): string[] {
  const permissions = new Set<string>();
  for (const userRole of user.roles) {
    for (const rolePermission of userRole.role.permissions) {
      permissions.add(`${rolePermission.permission.module}:${rolePermission.permission.action}`);
    }
  }
  // Gói 2: tài khoản thống kê có tổ Phôi trong statsStages được XEM thêm các màn nhập tay (không đổi vai). LiveAuthService đọc lại DB
  // nên đổi statsStages có hiệu lực trong LIVE_AUTH_TTL_MS.
  const isFloorWorker = user.roles.some((r) => r.role.name === BUSINESS_ROLES.FLOOR_WORKER);
  if (!isFloorWorker && user.statsStages?.includes('PHOI')) {
    for (const code of STATS_ENTRY_VIEW_GRANTS) permissions.add(code);
  }
  return [...permissions];
}

export function deriveRoleNames(user: AuthUserProfile): string[] {
  return user.roles.map((userRole) => userRole.role.name);
}
