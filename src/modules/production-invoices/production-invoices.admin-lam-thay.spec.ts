/* eslint-disable @typescript-eslint/unbound-method -- đọc metadata decorator từ prototype */
import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { MfgRole } from '../../generated/prisma/client';
import { RoleGuard } from '../../common/guards/role.guard';
import { MFG_ROLE_KEY } from '../../common/decorators/require-mfg-role.decorator';
import { ROLE_KEY } from '../../common/decorators/require-role.decorator';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../common/constants/roles.constant';
import { ProductionInvoicesController } from './production-invoices.controller';

/** Admin làm thay (22/12/2026): Admin làm phần Kinh doanh + KHSX; QLSX gửi Sếp và Sếp duyệt giữ nguyên. */
describe('ProductionInvoicesController - quyền Admin làm thay', () => {
  const reflector = new Reflector();
  const guard = new RoleGuard(reflector);
  const proto = ProductionInvoicesController.prototype;
  const roles = (handler: (...args: never[]) => unknown): string[] =>
    [...(reflector.get<string[]>(ROLE_KEY, handler) ?? [])].sort();

  const ctxFor = (handler: (...args: never[]) => unknown, userRoles: string[]) =>
    ({
      getHandler: () => handler,
      getClass: () => ProductionInvoicesController,
      switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u1', roles: userRoles } }) }),
    }) as unknown as ExecutionContext;

  it.each(['merge', 'claimSolo', 'sendBatchToBossByPlanner', 'returnUnsentByPlanner'] as const)(
    'MỚI: %s = KHSX + ADMIN',
    (name) => {
      expect(roles(proto[name])).toEqual(
        [BUSINESS_ROLES.PRODUCTION_PLANNER, DEFAULT_ROLES.ADMIN].sort(),
      );
    },
  );

  it('MỚI: RoleGuard thật cho user ADMIN đi qua merge', () => {
    expect(guard.canActivate(ctxFor(proto.merge, ['ADMIN']))).toBe(true);
  });

  it.each([['SALES_STAFF'], ['BOSS']])(
    'KHÔNG ĐỔI: user %s bị chặn ở merge, câu lỗi tiếng Việt',
    (role) => {
      const run = () => guard.canActivate(ctxFor(proto.merge, [role]));
      expect(run).toThrow(ForbiddenException);
      expect(run).toThrow('Tài khoản không có vai trò');
    },
  );

  it.each(['approveItem', 'rejectItem', 'approveBatch', 'rejectBatch'] as const)(
    'KHÔNG ĐỔI: %s chỉ BOSS',
    (name) => {
      expect(roles(proto[name])).toEqual([BUSINESS_ROLES.BOSS]);
    },
  );

  it('KHÔNG ĐỔI: Admin không duyệt được (RoleGuard chặn approveItem)', () => {
    expect(() => guard.canActivate(ctxFor(proto.approveItem, ['ADMIN']))).toThrow(
      ForbiddenException,
    );
  });

  it.each(['sendItemToBoss', 'sendBatchToBoss', 'rejectItemByQlsx', 'rejectBatchByQlsx'] as const)(
    'KHÔNG ĐỔI: %s vẫn mfgRole QLSX, không có ADMIN trong ROLE_KEY',
    (name) => {
      expect(reflector.get<string[]>(MFG_ROLE_KEY, proto[name])).toEqual([
        MfgRole.PRODUCTION_MANAGER,
      ]);
      expect(roles(proto[name])).not.toContain(DEFAULT_ROLES.ADMIN);
    },
  );
});
