import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  CuttingDraftAccessGuard,
  CuttingDraftAction,
  CuttingDraftRequest,
} from './cutting-draft-access.guard';

/** Tính cắt nháp (anh Nhân 07/12/2026, câu 7): thủ kho Phôi, KHSX, QLSX. */
describe('CuttingDraftAccessGuard', () => {
  const warehouseFindUnique = jest.fn();
  const prisma = { warehouse: { findUnique: warehouseFindUnique } };

  const run = async (
    action: CuttingDraftAction | undefined,
    user: { roles: string[]; permissions: string[]; warehouseScope?: string | null },
  ) => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue(action),
    } as unknown as Reflector;
    const guard = new CuttingDraftAccessGuard(reflector, prisma as never);
    const req = {
      user: { id: 'u', username: 'u', email: null, mfgRole: null, warehouseScope: null, ...user },
    } as unknown as CuttingDraftRequest;
    const ctx = {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => jest.fn(),
      getClass: () => jest.fn(),
    } as unknown as ExecutionContext;
    const ok = await guard.canActivate(ctx);
    return { ok, scope: req.cuttingDraftScope };
  };

  beforeEach(() => {
    warehouseFindUnique.mockReset();
  });

  it('route không gắn CuttingDraftAccess thì cho qua', async () => {
    await expect(run(undefined, { roles: [], permissions: [] })).resolves.toMatchObject({
      ok: true,
    });
  });

  it('KHSX và QLSX có CUTTING_PROPOSAL:CREATE thì tính được, không giới hạn xưởng', async () => {
    for (const role of ['PRODUCTION_PLANNER', 'PRODUCTION_MANAGER']) {
      const r = await run('CREATE', {
        roles: [role, 'WAREHOUSE_STAFF'],
        permissions: ['CUTTING_PROPOSAL:CREATE'],
      });
      expect(r).toEqual({ ok: true, scope: { phoiWorkshopId: null } });
    }
    expect(warehouseFindUnique).not.toHaveBeenCalled();
  });

  it('có CUTTING_PROPOSAL:CREATE nhưng không phải KHSX/QLSX (vd Admin, Sếp) thì KHÔNG tính được', async () => {
    await expect(
      run('CREATE', { roles: ['BOSS'], permissions: ['CUTTING_PROPOSAL:CREATE'] }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('VIEW giữ như cũ: ai có CUTTING_PROPOSAL:VIEW cũng xem được', async () => {
    const r = await run('VIEW', { roles: ['PHOI_STAFF'], permissions: ['CUTTING_PROPOSAL:VIEW'] });
    expect(r.ok).toBe(true);
  });

  it('thủ kho Phôi (đang làm kho loại PHOI) xem và tính được, gắn xưởng của kho', async () => {
    warehouseFindUnique.mockResolvedValue({ kind: 'PHOI', workshopId: 3n, isActive: true });
    for (const action of ['VIEW', 'CREATE'] as const) {
      const r = await run(action, {
        roles: ['WAREHOUSE_STAFF'],
        permissions: [],
        warehouseScope: 'phoi-pa',
      });
      expect(r).toEqual({ ok: true, scope: { phoiWorkshopId: '3' } });
    }
    expect(warehouseFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { code: 'phoi-pa' } }),
    );
  });

  it('thủ kho đang làm kho KHÁC Phôi, kho ngừng dùng, hoặc không có kho -> 403', async () => {
    const keeper = { roles: ['WAREHOUSE_STAFF'], permissions: [], warehouseScope: 'kho-x' };
    warehouseFindUnique.mockResolvedValueOnce({ kind: 'HAN', workshopId: 3n, isActive: true });
    await expect(run('CREATE', keeper)).rejects.toThrow(ForbiddenException);
    warehouseFindUnique.mockResolvedValueOnce({ kind: 'PHOI', workshopId: 3n, isActive: false });
    await expect(run('CREATE', keeper)).rejects.toThrow(ForbiddenException);
    warehouseFindUnique.mockResolvedValueOnce(null);
    await expect(run('VIEW', keeper)).rejects.toThrow(ForbiddenException);
    await expect(
      run('CREATE', { roles: ['WAREHOUSE_STAFF'], permissions: [], warehouseScope: null }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('không phải WAREHOUSE_STAFF thì dù đang giữ kho Phôi cũng không vào được bằng đường thủ kho', async () => {
    warehouseFindUnique.mockResolvedValue({ kind: 'PHOI', workshopId: 3n, isActive: true });
    await expect(
      run('CREATE', { roles: ['SALES_STAFF'], permissions: [], warehouseScope: 'phoi-pa' }),
    ).rejects.toThrow(ForbiddenException);
  });
});
