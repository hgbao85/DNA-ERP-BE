// jest's `expect.objectContaining` is typed `any`, which trips no-unsafe-assignment on
// every `toHaveBeenCalledWith(expect.objectContaining({...}))` below - standard jest usage.
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import * as argon2 from 'argon2';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { UsersService } from './users.service';

describe('UsersService', () => {
  // B1 16/11: service nay nhận người thao tác - test cũ chạy dưới quyền ADMIN (không hạn chế).
  const ADMIN = { id: 'admin', roles: ['ADMIN'], permissions: [] as string[] };
  let usersService: UsersService;
  let prisma: {
    user: {
      findUnique: jest.Mock;
      findUniqueOrThrow: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
    };
    material: { count: jest.Mock; findMany: jest.Mock; updateMany: jest.Mock };
    role: { count: jest.Mock; findMany: jest.Mock; findFirst: jest.Mock };
    workshop: { findFirst: jest.Mock };
    userRole: { deleteMany: jest.Mock; createMany: jest.Mock; create: jest.Mock };
    refreshToken: { updateMany: jest.Mock };
    $transaction: jest.Mock;
  };

  const existingUser = { id: 'user-1', username: 'nv01', password: 'OLD_HASH' };
  const newPassword = 'BrandNewPassword456!';

  beforeEach(() => {
    prisma = {
      user: {
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      material: {
        count: jest.fn().mockResolvedValue(0),
        findMany: jest.fn(),
        updateMany: jest.fn(),
      },
      role: { count: jest.fn(), findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
      workshop: { findFirst: jest.fn() },
      userRole: { deleteMany: jest.fn(), createMany: jest.fn(), create: jest.fn() },
      refreshToken: { updateMany: jest.fn() },
      // Run the callback synchronously against the same mock, mirroring auth.service.spec.
      $transaction: jest.fn((callback: (tx: unknown) => unknown) => callback(prisma)),
    };

    usersService = new UsersService(prisma as unknown as PrismaServiceType);
  });

  // 16/11/2026: role xoá mềm không xoá dòng UserRole - phải tự loại khi nạp quyền vào token.
  describe('findAuthProfile* bỏ role đã xoá mềm', () => {
    const expectFiltersDeletedRoles = () => {
      const args = (prisma.user.findUnique.mock.calls[0] as unknown[])[0] as {
        include: { roles: { where: unknown } };
      };
      expect(args.include.roles.where).toEqual({ role: { deletedAt: null } });
    };

    it('theo username', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      await usersService.findAuthProfileByUsername('a');
      expectFiltersDeletedRoles();
    });

    it('theo id (lúc refresh token)', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      await usersService.findAuthProfileById('u1');
      expectFiltersDeletedRoles();
    });
  });

  describe('resetPassword', () => {
    // Timeout riêng 15s (2026-10-17) - argon2 cố ý băm chậm/tốn CPU (chống dò mật khẩu hàng loạt),
    // dưới tải CPU cao của cả bộ test (1700+ test chạy song song) có thể vượt timeout mặc định 5s
    // dù chạy riêng lẻ luôn qua nhanh - flake môi trường, không phải lỗi logic.
    it('hashes the new password, stores it, and revokes the user live refresh tokens', async () => {
      prisma.user.findUnique.mockResolvedValue(existingUser);

      await usersService.resetPassword('user-1', { newPassword }, ADMIN);

      // Password is written to the target user...
      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'user-1' },
          data: expect.objectContaining({ password: expect.any(String) }),
        }),
      );

      // ...as a real argon2 hash, never the plaintext.
      const updateMock = prisma.user.update as jest.Mock<unknown, [{ data: { password: string } }]>;
      const stored = updateMock.mock.calls[0][0].data.password;
      expect(stored).not.toBe(newPassword);
      await expect(argon2.verify(stored, newPassword)).resolves.toBe(true);

      // ...and every live refresh token of that user is revoked (old sessions die).
      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'user-1', revokedAt: null },
          data: expect.objectContaining({ revokedAt: expect.any(Date) }),
        }),
      );
    }, 15_000);

    it('throws NotFound and writes nothing when the user does not exist', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(
        usersService.resetPassword('missing-user', { newPassword }, ADMIN),
      ).rejects.toThrow(NotFoundException);

      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
    });
  });

  // 2026-09-03: trước đây warehouseScope của floor role (PHOI/HAN/SON/KCS) luôn bị ép cứng về
  // literal 'phoi-son-han' bất kể caller gửi gì - không công nhân nào gán được vào kho phoi-son-han
  // PHỤ dù Admin đã tạo thêm. dto.mfgRole cố ý bỏ trống (undefined) ở mọi test dưới đây để nhánh
  // gán lại capability Role (cần mock role/userRole riêng) không chạy - chỉ test đúng phần quyết
  // định warehouseScope.
  describe('updateMfgAttributes', () => {
    const floorUser = { id: 'user-1', mfgRole: 'PHOI', warehouseScope: 'phoi-son-han' };

    beforeEach(() => {
      prisma.user.findUnique.mockResolvedValue(floorUser);
      prisma.user.findUniqueOrThrow.mockResolvedValue({ ...floorUser, roles: [] });
    });

    it('tin warehouseScope caller gửi nếu thuộc đúng gia đình phoi-son-han (kho PHỤ)', async () => {
      await usersService.updateMfgAttributes('user-1', { warehouseScope: 'phoi-son-han-2' }, ADMIN);

      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'user-1' },
          data: expect.objectContaining({ warehouseScope: 'phoi-son-han-2' }),
        }),
      );
    });

    it('fallback về kho gốc nếu caller không gửi warehouseScope nào', async () => {
      await usersService.updateMfgAttributes('user-1', {}, ADMIN);

      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ warehouseScope: 'phoi-son-han' }),
        }),
      );
    });

    it('fallback về kho gốc nếu caller gửi warehouseScope KHÔNG thuộc gia đình phoi-son-han (dữ liệu bất thường, không tin mù quáng)', async () => {
      await usersService.updateMfgAttributes('user-1', { warehouseScope: 'vat-tu-tp' }, ADMIN);

      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ warehouseScope: 'phoi-son-han' }),
        }),
      );
    });
  });

  describe('findOne - workshop (GET /auth/me dùng chung)', () => {
    it('trả workshopId (string) + workshopName', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'u1',
        username: 'qlsx',
        roles: [],
        workshopId: 2n,
        workshop: { name: 'Xưởng Phước An' },
      });
      const res = await usersService.findOne('u1');
      expect(res.workshopId).toBe('2');
      expect(res.workshopName).toBe('Xưởng Phước An');
    });

    it('chưa gắn xưởng -> null', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'u1',
        roles: [],
        workshopId: null,
        workshop: null,
      });
      const res = await usersService.findOne('u1');
      expect(res.workshopId).toBeNull();
      expect(res.workshopName).toBeNull();
    });
  });

  // QLSX theo xưởng (2026-11-12): workshopId chỉ hợp lệ với mfgRole PRODUCTION_MANAGER (+ KCS từ 28/11/2026, câu 10).
  describe('updateMfgAttributes - workshopId', () => {
    const qlsx = { id: 'user-1', mfgRole: 'PRODUCTION_MANAGER', workshopId: null };

    beforeEach(() => {
      prisma.user.findUnique.mockResolvedValue(qlsx);
      prisma.user.findUniqueOrThrow.mockResolvedValue({ ...qlsx, roles: [] });
      prisma.workshop.findFirst.mockResolvedValue({ id: 1n });
    });

    it('đặt workshopId cho QLSX', async () => {
      await usersService.updateMfgAttributes('user-1', { workshopId: '1' }, ADMIN);
      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ workshopId: 1n }) }),
      );
    });

    it('user không phải QLSX mà đặt workshopId -> 400', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: 'user-1', mfgRole: 'PHOI' });
      await expect(
        usersService.updateMfgAttributes('user-1', { workshopId: '1' }, ADMIN),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('xưởng không tồn tại -> 400', async () => {
      prisma.workshop.findFirst.mockResolvedValue(null);
      await expect(
        usersService.updateMfgAttributes('user-1', { workshopId: '99' }, ADMIN),
      ).rejects.toThrow(BadRequestException);
    });

    it('workshopId null = bỏ gắn xưởng', async () => {
      await usersService.updateMfgAttributes('user-1', { workshopId: null }, ADMIN);
      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ workshopId: null }) }),
      );
    });

    it('đổi mfgRole khỏi QLSX / KCS thì tự bỏ gắn xưởng', async () => {
      prisma.user.findUnique.mockResolvedValue({ ...qlsx, workshopId: 1n, roles: [] });
      prisma.role.findMany.mockResolvedValue([{ id: 'r1', name: 'PHOI_STAFF' }]);
      await usersService.updateMfgAttributes('user-1', { mfgRole: 'PHOI' }, ADMIN);
      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ workshopId: null }) }),
      );
    });

    it('Gói 2: tài khoản công nhân (FLOOR_WORKER) sửa ở form chung không gửi workshopId thì GIỮ xưởng', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        mfgRole: 'PHOI',
        workshopId: 1n,
        roles: [{ role: { name: 'FLOOR_WORKER' } }],
      });
      await usersService.updateMfgAttributes('user-1', { warehouseScope: 'phoi-son-han' }, ADMIN);
      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ workshopId: undefined }) }),
      );
    });

    it('câu 10 (25/11): KCS được gắn xưởng; đổi QLSX -> KCS giữ xưởng', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: 'user-1', mfgRole: 'KCS', workshopId: null });
      await usersService.updateMfgAttributes('user-1', { workshopId: '1' }, ADMIN);
      expect(prisma.user.update).toHaveBeenLastCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ workshopId: 1n }) }),
      );
      prisma.user.findUnique.mockResolvedValue({ ...qlsx, workshopId: 1n });
      prisma.role.findMany.mockResolvedValue([{ id: 'r1', name: 'KCS_STAFF' }]);
      await usersService.updateMfgAttributes('user-1', { mfgRole: 'KCS' }, ADMIN);
      expect(prisma.user.update).toHaveBeenLastCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ workshopId: undefined }) }),
      );
    });
  });

  // 2026-09-28: nhân viên mua hàng nghỉ việc - chuyển giao hàng loạt Material.buyerId, và chặn
  // khoá/bỏ Mua hàng/xoá khi còn vật tư (tránh vật tư "mồ côi" không nhân viên mua nào xử lý được).
  describe('chuyển giao vật tư mua hàng', () => {
    const purchaser = {
      id: 'old',
      isActive: true,
      isPurchaser: true,
      roles: [{ role: { name: 'PURCHASER' } }],
    };

    it('chuyển toàn bộ vật tư sang người nhận hợp lệ', async () => {
      prisma.user.findUnique.mockImplementation(({ where }: { where: { id: string } }) =>
        Promise.resolve(
          where.id === 'old' ? purchaser : { id: 'new', isActive: true, isPurchaser: true },
        ),
      );
      prisma.material.updateMany.mockResolvedValue({ count: 4 });

      await expect(
        usersService.transferBuyerMaterials('old', { toUserId: 'new' }),
      ).resolves.toEqual({ count: 4 });
      expect(prisma.material.updateMany).toHaveBeenCalledWith({
        where: { buyerId: 'old' },
        data: { buyerId: 'new' },
      });
    });

    it.each([
      ['không có chức năng Mua hàng', { id: 'new', isActive: true, isPurchaser: false }],
      ['đã bị khoá', { id: 'new', isActive: false, isPurchaser: true }],
    ])('từ chối người nhận %s', async (_label, target) => {
      prisma.user.findUnique.mockImplementation(({ where }: { where: { id: string } }) =>
        Promise.resolve(where.id === 'old' ? purchaser : target),
      );

      await expect(usersService.transferBuyerMaterials('old', { toUserId: 'new' })).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.material.updateMany).not.toHaveBeenCalled();
    });

    it('trả danh sách vật tư serialize được JSON (Material.id là BigInt)', async () => {
      prisma.user.findUnique.mockResolvedValue(purchaser);
      prisma.material.findMany.mockResolvedValue([
        { id: BigInt(42), code: 'VTK-042', name: 'Bì zipper' },
      ]);

      const result = await usersService.findBuyerMaterials('old');

      expect(result).toEqual({
        count: 1,
        materials: [{ id: 42, code: 'VTK-042', name: 'Bì zipper' }],
      });
      expect(() => JSON.stringify(result)).not.toThrow();
    });

    it('từ chối chuyển cho chính mình', async () => {
      await expect(usersService.transferBuyerMaterials('old', { toUserId: 'old' })).rejects.toThrow(
        BadRequestException,
      );
    });

    describe('chặn khi còn vật tư', () => {
      beforeEach(() => {
        prisma.user.findUnique.mockResolvedValue(purchaser);
        prisma.user.findUniqueOrThrow.mockResolvedValue(purchaser);
        prisma.material.count.mockResolvedValue(3);
      });

      it('khoá tài khoản', async () => {
        await expect(usersService.update('old', { isActive: false }, ADMIN)).rejects.toThrow(
          /3 vật tư/,
        );
        expect(prisma.user.update).not.toHaveBeenCalled();
      });

      it('bỏ role PURCHASER', async () => {
        prisma.role.count.mockResolvedValue(0);
        await expect(
          usersService.update('old', { roleIds: ['r-warehouse'] }, ADMIN),
        ).rejects.toThrow(BadRequestException);
        expect(prisma.user.update).not.toHaveBeenCalled();
      });

      it('bỏ cờ isPurchaser', async () => {
        await expect(
          usersService.updateMfgAttributes('old', { isPurchaser: false }, ADMIN),
        ).rejects.toThrow(BadRequestException);
        expect(prisma.user.update).not.toHaveBeenCalled();
      });

      it('xoá tài khoản', async () => {
        await expect(usersService.remove('old', ADMIN)).rejects.toThrow(BadRequestException);
        expect(prisma.user.delete).not.toHaveBeenCalled();
      });

      it('vẫn cho sửa khi giữ nguyên Mua hàng', async () => {
        prisma.role.count.mockResolvedValue(1);
        await usersService.update('old', { firstName: 'A', roleIds: ['r-purchaser'] }, ADMIN);
        expect(prisma.user.update).toHaveBeenCalled();
      });
    });

    it('cho khoá khi đã chuyển giao hết', async () => {
      prisma.user.findUnique.mockResolvedValue(purchaser);
      prisma.user.findUniqueOrThrow.mockResolvedValue(purchaser);
      prisma.material.count.mockResolvedValue(0);
      await usersService.update('old', { isActive: false }, ADMIN);
      expect(prisma.user.update).toHaveBeenCalled();
    });
  });

  describe('B1 16/11 - người không phải ADMIN không leo thang quyền', () => {
    // Người quản lý tài khoản (vai trò khác ADMIN được cấp USER:UPDATE) - có quyền SKU:VIEW + USER:UPDATE.
    const MANAGER = { id: 'mgr', roles: ['HR'], permissions: ['SKU:VIEW', 'USER:UPDATE'] };
    const adminUser = {
      ...existingUser,
      id: 'adm-2',
      roles: [{ roleId: 'r-admin', role: { name: 'ADMIN' } }],
    };
    const staffUser = {
      ...existingUser,
      isActive: true,
      roles: [{ roleId: 'r-old', role: { name: 'OLD_ROLE' } }],
    };

    it('không đặt lại mật khẩu / sửa / xoá được tài khoản ADMIN', async () => {
      prisma.user.findUnique.mockResolvedValue(adminUser);
      await expect(usersService.resetPassword('adm-2', { newPassword }, MANAGER)).rejects.toThrow(
        'đặt lại mật khẩu quản trị viên',
      );
      await expect(usersService.update('adm-2', { firstName: 'X' }, MANAGER)).rejects.toThrow(
        'sửa tài khoản quản trị viên',
      );
      await expect(usersService.updateMfgAttributes('adm-2', {}, MANAGER)).rejects.toThrow(
        'sửa tài khoản quản trị viên',
      );
      await expect(usersService.remove('adm-2', MANAGER)).rejects.toThrow(
        'xoá tài khoản quản trị viên',
      );
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(prisma.user.delete).not.toHaveBeenCalled();
    });

    it('không gán được vai trò ADMIN', async () => {
      prisma.user.findUnique.mockResolvedValue(staffUser);
      prisma.role.findMany.mockResolvedValue([{ name: 'ADMIN', permissions: [] }]);
      await expect(
        usersService.update('user-1', { roleIds: ['r-old', 'r-admin'] }, MANAGER),
      ).rejects.toThrow('Chỉ quản trị viên (ADMIN)');
      expect(prisma.userRole.createMany).not.toHaveBeenCalled();
    });

    it('không gán được vai trò có quyền mình không có; chỉ xét vai trò THÊM mới', async () => {
      prisma.user.findUnique.mockResolvedValue(staffUser);
      prisma.role.findMany.mockResolvedValue([
        { name: 'KHO', permissions: [{ permission: { module: 'STOCK', action: 'UPDATE' } }] },
      ]);
      await expect(
        usersService.update('user-1', { roleIds: ['r-old', 'r-kho'] }, MANAGER),
      ).rejects.toThrow('thiếu STOCK:UPDATE');
      expect(prisma.role.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: { in: ['r-kho'] } } }),
      );
    });

    it('giữ nguyên vai trò đang có (dù mình không có quyền của nó) vẫn lưu được', async () => {
      prisma.user.findUnique.mockResolvedValue(staffUser);
      prisma.user.findUniqueOrThrow.mockResolvedValue(staffUser);
      await usersService.update('user-1', { firstName: 'B', roleIds: ['r-old'] }, MANAGER);
      expect(prisma.role.findMany).not.toHaveBeenCalled();
      expect(prisma.user.update).toHaveBeenCalled();
    });

    it('vai trò mới chỉ gồm quyền mình có -> được', async () => {
      prisma.user.findUnique.mockResolvedValue(staffUser);
      prisma.user.findUniqueOrThrow.mockResolvedValue(staffUser);
      prisma.role.findMany.mockResolvedValue([
        { name: 'XEM', permissions: [{ permission: { module: 'SKU', action: 'VIEW' } }] },
      ]);
      await usersService.update('user-1', { roleIds: ['r-old', 'r-xem'] }, MANAGER);
      expect(prisma.userRole.createMany).toHaveBeenCalled();
    });

    it('BM2: không tự sửa thuộc tính sản xuất của mình (tự gán mfgRole QLSX)', async () => {
      prisma.user.findUnique.mockResolvedValue({ ...staffUser, id: 'mgr', mfgRole: null });
      await expect(
        usersService.updateMfgAttributes('mgr', { mfgRole: 'PRODUCTION_MANAGER' }, MANAGER),
      ).rejects.toThrow('tự sửa thuộc tính sản xuất');
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(prisma.userRole.create).not.toHaveBeenCalled();
    });

    it('BM2: đổi mfgRole người khác kéo theo vai trò có quyền mình không có -> 403', async () => {
      prisma.user.findUnique.mockResolvedValue({ ...staffUser, mfgRole: null });
      prisma.role.findFirst.mockResolvedValue({ id: 'r-qlsx' });
      prisma.role.findMany.mockResolvedValue([
        {
          name: 'PRODUCTION_MANAGER',
          permissions: [{ permission: { module: 'PRODUCTION_ORDER', action: 'UPDATE' } }],
        },
      ]);
      await expect(
        usersService.updateMfgAttributes('user-1', { mfgRole: 'PRODUCTION_MANAGER' }, MANAGER),
      ).rejects.toThrow('thiếu PRODUCTION_ORDER:UPDATE');
      expect(prisma.role.findFirst).toHaveBeenCalledWith({
        where: { name: 'PRODUCTION_MANAGER' },
        select: { id: true },
      });
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('BM3: khoá tài khoản thu hồi mọi refresh token; sửa thường thì không', async () => {
      prisma.user.findUnique.mockResolvedValue(staffUser);
      prisma.user.findUniqueOrThrow.mockResolvedValue(staffUser);
      await usersService.update('user-1', { firstName: 'B' }, ADMIN);
      expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();

      await usersService.update('user-1', { isActive: false }, ADMIN);
      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
    });
  });

  // Gói 2 (08/12/2026): Admin gán tổ thống kê (statsStages) và xưởng cho công nhân qua PATCH /users/:id.
  describe('gói 2 - statsStages và xưởng công nhân', () => {
    const MANAGER = { id: 'mgr', roles: ['HR'], permissions: ['USER:UPDATE'] };
    const worker = {
      ...existingUser,
      isActive: true,
      workshopId: null,
      statsStages: [],
      roles: [{ roleId: 'r-w', role: { name: 'FLOOR_WORKER' } }],
    };
    const keeper = {
      ...existingUser,
      isActive: true,
      workshopId: null,
      statsStages: [],
      roles: [{ roleId: 'r-k', role: { name: 'WAREHOUSE_STAFF' } }],
    };

    beforeEach(() => {
      prisma.workshop.findFirst.mockResolvedValue({ id: 3n });
    });

    const lastUpdateData = () =>
      (prisma.user.update.mock.calls[0] as [{ data: Record<string, unknown> }])[0].data;

    it('Admin gán [PHOI, HAN] cho thủ kho; khử trùng lặp; trả statsStages ở thông tin tài khoản', async () => {
      prisma.user.findUnique.mockResolvedValue(keeper);
      prisma.user.findUniqueOrThrow.mockResolvedValue({ ...keeper, statsStages: ['PHOI', 'HAN'] });
      const res = await usersService.update(
        'user-1',
        { statsStages: ['PHOI', 'HAN', 'PHOI'] as never },
        ADMIN,
      );
      expect(lastUpdateData().statsStages).toEqual(['PHOI', 'HAN']);
      expect(res.statsStages).toEqual(['PHOI', 'HAN']);
    });

    it('không gửi statsStages thì không đụng cột (khoá không có mặt)', async () => {
      prisma.user.findUnique.mockResolvedValue(keeper);
      prisma.user.findUniqueOrThrow.mockResolvedValue(keeper);
      await usersService.update('user-1', { firstName: 'B' }, ADMIN);
      expect('statsStages' in lastUpdateData()).toBe(false);
      expect('workshopId' in lastUpdateData()).toBe(false);
    });

    it('findOne trả statsStages (GET /auth/me dùng chung); dòng cũ không có cột -> []', async () => {
      prisma.user.findUnique.mockResolvedValue({ ...keeper, statsStages: ['SON'] });
      expect((await usersService.findOne('user-1')).statsStages).toEqual(['SON']);
      prisma.user.findUnique.mockResolvedValue({ ...keeper, statsStages: undefined });
      expect((await usersService.findOne('user-1')).statsStages).toEqual([]);
    });

    it('không phải Admin gán statsStages / workshopId -> 403, không ghi', async () => {
      prisma.user.findUnique.mockResolvedValue(keeper);
      await expect(
        usersService.update('user-1', { statsStages: ['PHOI'] as never }, MANAGER),
      ).rejects.toThrow('Chỉ quản trị viên được gán tổ thống kê hoặc xưởng cho công nhân');
      await expect(usersService.update('user-1', { workshopId: '3' }, MANAGER)).rejects.toThrow(
        'Chỉ quản trị viên',
      );
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('Admin gán statsStages khác rỗng cho công nhân FLOOR_WORKER -> 400; [] vẫn được (gỡ)', async () => {
      prisma.user.findUnique.mockResolvedValue(worker);
      prisma.user.findUniqueOrThrow.mockResolvedValue(worker);
      await expect(
        usersService.update('user-1', { statsStages: ['PHOI'] as never }, ADMIN),
      ).rejects.toThrow(new BadRequestException('Tài khoản công nhân không được gán tổ nhập thay'));
      expect(prisma.user.update).not.toHaveBeenCalled();
      await expect(
        usersService.update('user-1', { statsStages: [] as never }, ADMIN),
      ).resolves.toBeDefined();
    });

    it('Admin gán xưởng cho công nhân FLOOR_WORKER; null = bỏ gắn xưởng', async () => {
      prisma.user.findUnique.mockResolvedValue(worker);
      prisma.user.findUniqueOrThrow.mockResolvedValue(worker);
      await usersService.update('user-1', { workshopId: '3' }, ADMIN);
      expect(lastUpdateData().workshopId).toBe(3n);
      prisma.user.update.mockClear();
      await usersService.update('user-1', { workshopId: null }, ADMIN);
      expect(lastUpdateData().workshopId).toBeNull();
    });

    it('gán xưởng cho tài khoản không phải công nhân qua đường này -> 400 (QLSX / KCS đi mfg-attributes)', async () => {
      prisma.user.findUnique.mockResolvedValue(keeper);
      await expect(usersService.update('user-1', { workshopId: '3' }, ADMIN)).rejects.toThrow(
        BadRequestException,
      );
      await expect(usersService.update('user-1', { workshopId: null }, ADMIN)).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    // 30/12/2026: tài khoản thống kê gắn xưởng để chỉ nhập cho xưởng đó.
    describe('xưởng của tài khoản thống kê', () => {
      const stats = { ...keeper, mfgRole: null, statsStages: ['PHOI', 'HAN'], workshopId: 3n };
      const use = (u: object) => {
        prisma.user.findUnique.mockResolvedValue(u);
        prisma.user.findUniqueOrThrow.mockResolvedValue(u);
      };

      it('gán tổ và xưởng cùng lúc cho thủ kho; đã có tổ thì đổi / bỏ xưởng được', async () => {
        use(keeper);
        await usersService.update(
          'user-1',
          { statsStages: ['PHOI', 'HAN'] as never, workshopId: '3' },
          ADMIN,
        );
        expect(lastUpdateData()).toMatchObject({ statsStages: ['PHOI', 'HAN'], workshopId: 3n });
        prisma.user.update.mockClear();
        use(stats);
        await usersService.update('user-1', { workshopId: null }, ADMIN);
        expect(lastUpdateData().workshopId).toBeNull();
      });

      it('đổi tổ mà không gửi xưởng thì giữ xưởng (khoá không có mặt)', async () => {
        use(stats);
        await usersService.update('user-1', { statsStages: ['PHOI'] as never }, ADMIN);
        expect('workshopId' in lastUpdateData()).toBe(false);
      });

      it('bỏ hết tổ thì bỏ luôn xưởng; bỏ hết tổ mà còn chọn xưởng -> 400', async () => {
        use(stats);
        await usersService.update('user-1', { statsStages: [] as never, workshopId: null }, ADMIN);
        expect(lastUpdateData()).toMatchObject({ statsStages: [], workshopId: null });
        prisma.user.update.mockClear();
        await expect(
          usersService.update('user-1', { statsStages: [] as never, workshopId: '3' }, ADMIN),
        ).rejects.toThrow('Chọn tổ được nhập thay trước');
        expect(prisma.user.update).not.toHaveBeenCalled();
      });

      it.each(['PRODUCTION_MANAGER', 'KCS'])(
        '%s: không đổi xưởng ở đây kể cả có tổ; bỏ hết tổ không làm mất xưởng phụ trách',
        async (mfgRole) => {
          use({ ...stats, mfgRole });
          await expect(usersService.update('user-1', { workshopId: '3' }, ADMIN)).rejects.toThrow(
            'QLSX / KCS gắn xưởng ở form sửa tài khoản',
          );
          await usersService.update('user-1', { statsStages: [] as never }, ADMIN);
          expect('workshopId' in lastUpdateData()).toBe(false);
        },
      );

      it('form chung gửi workshopId null (sửa tên / kho) -> GIỮ xưởng; gửi số vẫn 400', async () => {
        use(stats);
        await usersService.updateMfgAttributes(
          'user-1',
          { mfgRole: null, workshopId: null, warehouseScope: 'phoi-son-han' } as never,
          ADMIN,
        );
        expect(lastUpdateData().workshopId).toBeUndefined();
        prisma.user.update.mockClear();
        await usersService.updateMfgAttributes('user-1', { isSale: false }, ADMIN);
        expect(lastUpdateData().workshopId).toBeUndefined();
        await expect(
          usersService.updateMfgAttributes('user-1', { workshopId: '1' }, ADMIN),
        ).rejects.toThrow(BadRequestException);
      });

      it('thủ kho không có tổ: form chung gửi null vẫn gỡ xưởng cũ như trước', async () => {
        use({ ...stats, statsStages: [] });
        await usersService.updateMfgAttributes('user-1', { workshopId: null }, ADMIN);
        expect(lastUpdateData().workshopId).toBeNull();
      });
    });

    // Lỗi tester-e2e: form sửa tài khoản chung của Admin (roleIds: [] rồi mfg-attributes mfgRole + workshopId null) biến công nhân thành tài
    // khoản tổ cũ (mất FLOOR_WORKER, gắn PHOI_STAFF, mất xưởng).
    describe('công nhân FLOOR_WORKER ở form sửa chung', () => {
      const workerAtWorkshop = { ...worker, mfgRole: 'PHOI', workshopId: 3n };

      beforeEach(() => {
        prisma.user.findUnique.mockResolvedValue(workerAtWorkshop);
        prisma.user.findUniqueOrThrow.mockResolvedValue(workerAtWorkshop);
        prisma.role.findMany.mockResolvedValue([{ id: 'r-phoi', name: 'PHOI_STAFF' }]);
      });

      it('PATCH /users/:id gửi roleIds: [] -> KHÔNG bỏ vai công nhân', async () => {
        await usersService.update('user-1', { roleIds: [], firstName: 'B' }, ADMIN);
        expect(prisma.userRole.deleteMany).not.toHaveBeenCalled();
        expect(prisma.userRole.createMany).not.toHaveBeenCalled();
      });

      it('mfg-attributes mfgRole PHOI + workshopId null -> không gắn vai PHOI_STAFF, không xoá vai, không đổi xưởng', async () => {
        await usersService.updateMfgAttributes(
          'user-1',
          { mfgRole: 'PHOI', workshopId: null } as never,
          ADMIN,
        );
        expect(prisma.userRole.deleteMany).not.toHaveBeenCalled();
        expect(prisma.userRole.create).not.toHaveBeenCalled();
        expect('workshopId' in lastUpdateData()).toBe(true);
        expect(lastUpdateData().workshopId).toBeUndefined();
      });

      it('mfg-attributes gửi workshopId số cũng không đổi xưởng công nhân (chỉ PATCH /users/:id hoặc màn QLSX)', async () => {
        await usersService.updateMfgAttributes('user-1', { workshopId: '9' }, ADMIN);
        expect(lastUpdateData().workshopId).toBeUndefined();
      });

      it('tài khoản KHÔNG phải công nhân giữ hành vi cũ: đổi mfgRole kéo vai đi kèm', async () => {
        prisma.user.findUnique.mockResolvedValue({ ...keeper, mfgRole: null });
        prisma.user.findUniqueOrThrow.mockResolvedValue(keeper);
        await usersService.updateMfgAttributes('user-1', { mfgRole: 'PHOI' } as never, ADMIN);
        expect(prisma.userRole.create).toHaveBeenCalledWith({
          data: { userId: 'user-1', roleId: 'r-phoi' },
        });
      });
    });

    it('xưởng không tồn tại hoặc đã ngừng -> 400', async () => {
      prisma.user.findUnique.mockResolvedValue(worker);
      prisma.workshop.findFirst.mockResolvedValue(null);
      await expect(usersService.update('user-1', { workshopId: '99' }, ADMIN)).rejects.toThrow(
        'Xưởng không tồn tại hoặc đã ngừng dùng',
      );
    });
  });
});
