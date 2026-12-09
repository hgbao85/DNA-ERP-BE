/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { PrismaServiceType } from '../../prisma/prisma.service';
import { UsersService } from './users.service';

/** CK / ĐG ghi tên (09/12/2026, K5): form chung KHÔNG đặt lại warehouseScope (= mã kho thành phẩm) của công nhân tổ CK / ĐG. */
describe('UsersService.updateMfgAttributes - công nhân chuyền kiểm / đóng gói', () => {
  const ADMIN = { id: 'admin', roles: ['ADMIN'], permissions: [] as string[] };
  let prisma: {
    user: { findUnique: jest.Mock; findUniqueOrThrow: jest.Mock; update: jest.Mock };
    material: { count: jest.Mock };
    role: { findMany: jest.Mock; findFirst: jest.Mock };
    workshop: { findFirst: jest.Mock };
    userRole: { deleteMany: jest.Mock; create: jest.Mock };
    refreshToken: { updateMany: jest.Mock };
    $transaction: jest.Mock;
  };
  let service: UsersService;

  beforeEach(() => {
    prisma = {
      user: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), update: jest.fn() },
      material: { count: jest.fn().mockResolvedValue(0) },
      role: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
      workshop: { findFirst: jest.fn() },
      userRole: { deleteMany: jest.fn(), create: jest.fn() },
      refreshToken: { updateMany: jest.fn() },
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
    };
    prisma.user.findUniqueOrThrow.mockImplementation(() => prisma.user.findUnique() as unknown);
    service = new UsersService(prisma as unknown as PrismaServiceType);
  });

  const worker = (mfgRole: string, warehouseScope: string | null) => ({
    id: 'w1',
    mfgRole,
    warehouseScope,
    workshopId: null,
    roles: [{ role: { name: 'FLOOR_WORKER' } }],
  });

  it.each(['CHUYEN_KIEM', 'DONG_GOI'])(
    '%s: form chung gửi phoi-son-han hoặc không gửi thì KHÔNG ghi warehouseScope',
    async (mfgRole) => {
      prisma.user.findUnique.mockResolvedValue(worker(mfgRole, 'kho-tp-1'));
      await service.updateMfgAttributes('w1', { warehouseScope: 'phoi-son-han' }, ADMIN);
      await service.updateMfgAttributes('w1', {}, ADMIN);
      for (const call of prisma.user.update.mock.calls as [{ data: Record<string, unknown> }][]) {
        expect(call[0].data.warehouseScope).toBeUndefined();
      }
      expect(prisma.user.update).toHaveBeenCalledTimes(2);
    },
  );

  it('công nhân Phôi vẫn về kho phoi-son-han như cũ', async () => {
    prisma.user.findUnique.mockResolvedValue(worker('PHOI', 'phoi-son-han'));
    await service.updateMfgAttributes('w1', { warehouseScope: 'kho-la' }, ADMIN);
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ warehouseScope: 'phoi-son-han' }),
      }),
    );
  });

  describe('resetPassword (Admin) - công nhân đăng nhập được ngay', () => {
    const run = async (roleName: string) => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'w1',
        roles: [{ role: { name: roleName } }],
      });
      await service.resetPassword('w1', { newPassword: 'matkhau-moi-1' }, ADMIN);
      return (prisma.user.update.mock.calls[0] as [{ data: Record<string, unknown> }])[0].data;
    };

    it('FLOOR_WORKER: xoá chờ đặt PIN + mở khoá tạm', async () => {
      const data = await run('FLOOR_WORKER');
      expect(data).toMatchObject({
        pinPending: false,
        pinClaimExpiresAt: null,
        failedLoginCount: 0,
        lockedUntil: null,
      });
      expect(String(data.password)).toMatch(/^\$argon2/);
    });

    it('tài khoản thường: chỉ đổi mật khẩu như cũ', async () => {
      const data = await run('WAREHOUSE_STAFF');
      expect(Object.keys(data)).toEqual(['password']);
    });
  });
});
