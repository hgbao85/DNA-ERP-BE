import { PermissionAction, MfgRole } from '../../generated/prisma/client';
import { PERMISSION_MODULES } from './permission-modules.constant';
import {
  MFG_FLOOR_ROLES,
  MFG_ROLE_TO_BUSINESS_ROLE,
  ROLE_GRANTS,
} from './role-permissions.constant';
import { BUSINESS_ROLES } from './roles.constant';

/**
 * UB13 (QA, gói 2, 08/12/2026) - quyền vai SAU Q4 / D4: KHÔNG nới quyền của vai nào cho "thống kê nhập thay".
 * Tài khoản thống kê là thủ kho + thuộc tính `statsStages` (K5); quyền kiểm trong service, nên:
 * thủ kho thường không được có FLOOR_REPORT hay PRODUCTION_BATCH:CREATE (nếu có là lọt qua route nhập tay cũ), công nhân
 * (FLOOR_WORKER) giữ đúng quyền cũ, và không có vai mới cho thống kê. Test thuần, không DB; xanh trên nền (hồi quy) và phải
 * xanh sau khi Dev nộp. Gói 1 chạm khối vai KCS / QLSX: chạy lại sau khi gộp (R17).
 */
const ALL_ACTIONS = Object.values(PermissionAction) as string[];
type Grant = { module: string; actions: string[] | 'ALL' };

function actionsOf(role: string, module: string): string[] {
  const grants = (ROLE_GRANTS as Record<string, Grant[] | undefined>)[role] ?? [];
  const set = new Set<string>();
  for (const g of grants) {
    if (g.module !== module) continue;
    for (const a of g.actions === 'ALL' ? ALL_ACTIONS : g.actions) set.add(a);
  }
  return [...set].sort();
}

/** Mọi vai có `action` trên `module`. */
function rolesWith(module: string, action: string): string[] {
  return Object.keys(ROLE_GRANTS)
    .filter((r) => actionsOf(r, module).includes(action))
    .sort();
}

describe('UB13 quyền vai - gói 2 không nới quyền (Q4 / D4)', () => {
  it('D4: thủ kho thường (WAREHOUSE_STAFF, cũng là vai của TK gộp / TK Sơn) KHÔNG có FLOOR_REPORT nào', () => {
    expect(actionsOf(BUSINESS_ROLES.WAREHOUSE_STAFF, PERMISSION_MODULES.FLOOR_REPORT)).toEqual([]);
  });

  it('D4: thủ kho thường KHÔNG có PRODUCTION_BATCH:CREATE (không lọt qua route nhập tay cũ)', () => {
    expect(
      actionsOf(BUSINESS_ROLES.WAREHOUSE_STAFF, PERMISSION_MODULES.PRODUCTION_BATCH),
    ).not.toContain('CREATE');
  });

  it('D4: PRODUCTION_BATCH:CREATE chỉ còn 3 tổ Phôi / Hàn / Sơn như trước gói 2', () => {
    expect(rolesWith(PERMISSION_MODULES.PRODUCTION_BATCH, 'CREATE')).toEqual(
      [BUSINESS_ROLES.HAN_STAFF, BUSINESS_ROLES.PHOI_STAFF, BUSINESS_ROLES.SON_STAFF].sort(),
    );
  });

  it('D4: FLOOR_REPORT:CREATE chỉ còn QLSX, 3 tổ và công nhân như trước gói 2 (KHSX, KCS, Sếp, thủ kho không có)', () => {
    expect(rolesWith(PERMISSION_MODULES.FLOOR_REPORT, 'CREATE')).toEqual(
      [
        BUSINESS_ROLES.FLOOR_WORKER,
        BUSINESS_ROLES.HAN_STAFF,
        BUSINESS_ROLES.PHOI_STAFF,
        BUSINESS_ROLES.PRODUCTION_MANAGER,
        BUSINESS_ROLES.SON_STAFF,
      ].sort(),
    );
    for (const r of [BUSINESS_ROLES.PRODUCTION_PLANNER, BUSINESS_ROLES.BOSS]) {
      expect(actionsOf(r, PERMISSION_MODULES.FLOOR_REPORT)).toEqual([]);
      expect(actionsOf(r, PERMISSION_MODULES.PRODUCTION_BATCH)).not.toContain('CREATE');
    }
  });

  it('K4 / K11: công nhân (FLOOR_WORKER) giữ đúng quyền cũ: chỉ FLOOR_REPORT xem + tạo, không thêm module nào', () => {
    const grants = ROLE_GRANTS[BUSINESS_ROLES.FLOOR_WORKER] ?? [];
    expect(grants).toHaveLength(1);
    expect(grants[0].module).toBe(PERMISSION_MODULES.FLOOR_REPORT);
    expect([...(grants[0].actions as string[])].sort()).toEqual(['CREATE', 'VIEW']);
  });

  it('K5: không thêm vai mới cho thống kê (tài khoản thống kê = thủ kho + statsStages)', () => {
    const names = Object.values(BUSINESS_ROLES).join('|');
    expect(names).not.toMatch(/STAT|THONG_KE|ENTRY|PROXY/iu);
    expect(Object.keys(ROLE_GRANTS).join('|')).not.toMatch(/STAT|THONG_KE|ENTRY|PROXY/iu);
  });

  it('thuộc tính sản xuất: 4 tổ sàn xưởng và ánh xạ mfgRole -> vai giữ nguyên (không có mfgRole cho thống kê)', () => {
    expect(MFG_FLOOR_ROLES).toEqual([MfgRole.PHOI, MfgRole.HAN, MfgRole.SON, MfgRole.KCS]);
    expect(MFG_ROLE_TO_BUSINESS_ROLE[MfgRole.PHOI]).toBe(BUSINESS_ROLES.PHOI_STAFF);
    expect(MFG_ROLE_TO_BUSINESS_ROLE[MfgRole.HAN]).toBe(BUSINESS_ROLES.HAN_STAFF);
    expect(MFG_ROLE_TO_BUSINESS_ROLE[MfgRole.SON]).toBe(BUSINESS_ROLES.SON_STAFF);
  });
});
