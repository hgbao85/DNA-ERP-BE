import { ForbiddenException } from '@nestjs/common';
import { WorkshopScopeService } from './workshop-scope.service';

const make = (user: unknown) =>
  new WorkshopScopeService({ user: { findUnique: jest.fn().mockResolvedValue(user) } } as never);

describe('WorkshopScopeService', () => {
  it('không đăng nhập / chưa gắn xưởng -> không giới hạn', async () => {
    const svc = make({ workshopId: null, workshop: null });
    const scope = await svc.getScope('u1');
    expect(scope.workshopId).toBeNull();
    expect(svc.itemWhere(scope)).toBeUndefined();
    expect(svc.canManage(scope, 2n)).toBe(true);
    expect((await svc.getScope(null)).visibleWorkshopIds).toBeNull();
  });

  it('QLSX Phú An (sơn nhờ cho Phước An) xem được 2 xưởng nhưng chỉ thao tác Phú An', async () => {
    const svc = make({
      workshopId: 1n,
      workshop: { name: 'Xưởng Phú An', paintsFor: [{ id: 2n }] },
    });
    const scope = await svc.getScope('u1');
    expect(scope.visibleWorkshopIds).toEqual([1n, 2n]);
    expect(svc.itemWhere(scope)).toEqual({
      OR: [{ workshopId: null }, { workshopId: { in: [1n, 2n] } }],
    });
    expect(svc.canView(scope, 2n)).toBe(true);
    expect(svc.canManage(scope, 2n)).toBe(false);
    expect(svc.canManage(scope, null)).toBe(true);
    expect(() => svc.assertCanManage(scope, [1n, null])).not.toThrow();
    expect(() => svc.assertCanManage(scope, [1n, 2n])).toThrow(ForbiddenException);
  });

  describe('tài khoản thống kê gắn xưởng (30/12/2026)', () => {
    const user = (mfgRole: string | null, ...roles: string[]) => ({
      workshopId: 2n,
      mfgRole,
      roles: roles.map((name) => ({ role: { name } })),
      workshop: { name: 'Xưởng Phước An', paintsFor: [] },
    });

    it('thủ kho thống kê theo xưởng của mình', async () => {
      const scope = await make(user(null, 'WAREHOUSE_STAFF')).getScope('u');
      expect(scope.visibleWorkshopIds).toEqual([2n]);
    });

    it.each(['BOSS', 'ADMIN', 'PRODUCTION_PLANNER', 'SALES_STAFF', 'PURCHASER'])(
      'kiêm hoặc chuyển sang vai %s -> không giới hạn',
      async (role) => {
        const scope = await make(user(null, 'WAREHOUSE_STAFF', role)).getScope('u');
        expect(scope.workshopId).toBeNull();
        expect(scope.visibleWorkshopIds).toBeNull();
      },
    );

    it.each(['PRODUCTION_MANAGER', 'KCS'])('%s luôn theo xưởng phụ trách', async (mfgRole) => {
      const scope = await make(user(mfgRole, 'PRODUCTION_PLANNER')).getScope('u');
      expect(scope.workshopId).toBe(2n);
    });
  });

  it('QLSX Phước An chỉ xem Phước An', async () => {
    const svc = make({ workshopId: 2n, workshop: { name: 'Xưởng Phước An', paintsFor: [] } });
    const scope = await svc.getScope('u2');
    expect(scope.visibleWorkshopIds).toEqual([2n]);
    expect(svc.canView(scope, 1n)).toBe(false);
  });

  it('Phú Tài (gia công ngoài, 14/12/2026): QLSX Phú An xem VÀ thao tác lệnh Phú Tài, vẫn không thao tác Phước An', async () => {
    const svc = make({
      workshopId: 1n,
      workshop: {
        name: 'Xưởng Phú An',
        paintsFor: [{ id: 2n }, { id: 3n }],
        suppliesFor: [{ id: 3n }],
      },
    });
    const scope = await svc.getScope('u1');
    expect(scope.visibleWorkshopIds).toEqual([1n, 2n, 3n]);
    expect(svc.canManage(scope, 3n)).toBe(true);
    expect(svc.canManage(scope, 2n)).toBe(false);
    expect(() => svc.assertCanManage(scope, [1n, 3n])).not.toThrow();
    expect(() => svc.assertCanManage(scope, [3n, 2n])).toThrow(ForbiddenException);
  });
});
