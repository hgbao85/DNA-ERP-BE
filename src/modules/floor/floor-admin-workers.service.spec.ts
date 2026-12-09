import * as argon2 from 'argon2';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { BUSINESS_ROLES } from '../../common/constants/roles.constant';
import { MFG_FLOOR_WAREHOUSE_SCOPE } from '../../common/constants/role-permissions.constant';
import { Prisma } from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { ProductionBatchesService } from '../production-batches/production-batches.service';
import { SteelIssuesService } from '../steel-issues/steel-issues.service';
import { WorkshopScopeService } from '../../common/workshop-scope/workshop-scope.service';
import { FloorAdminService } from './floor-admin.service';

/** Đối số đầu tiên của lần gọi đầu tiên của một jest.Mock - có kiểu rõ ràng để assert không phải dùng `any`. */
const firstCall = (mock: jest.Mock) =>
  (mock.mock.calls as unknown[][])[0][0] as { data: Record<string, unknown> };

/** Tài khoản công nhân: QLSX KHÔNG đặt/biết PIN - công nhân tự đặt ở lần đăng nhập đầu (AuthService.pinSetup). */
describe('FloorAdminService - tài khoản công nhân', () => {
  let tx: { user: { update: jest.Mock }; refreshToken: { updateMany: jest.Mock } };
  let prisma: {
    role: { findUnique: jest.Mock };
    user: {
      findUnique: jest.Mock;
      findFirst: jest.Mock;
      findMany: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
    workshop: { findUnique: jest.Mock };
    warehouse: { findUnique: jest.Mock; findMany: jest.Mock };
    $transaction: jest.Mock;
  };
  let service: FloorAdminService;

  const row = (o: Record<string, unknown> = {}) => ({
    id: 'u1',
    username: 'phoi.a',
    firstName: 'An',
    lastName: 'Nguyễn',
    mfgRole: 'PHOI',
    isActive: true,
    createdAt: new Date(),
    pinPending: false,
    pinClaimExpiresAt: null,
    pinSetAt: new Date(),
    lockedUntil: null,
    ...o,
  });

  beforeEach(() => {
    tx = {
      user: { update: jest.fn().mockResolvedValue(row()) },
      refreshToken: { updateMany: jest.fn() },
    };
    prisma = {
      role: { findUnique: jest.fn().mockResolvedValue({ id: 'role-fw' }) },
      user: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue({ id: 'u1' }),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn((a: { data: Record<string, unknown> }) =>
          Promise.resolve(row({ ...a.data, id: 'u2', pinSetAt: null })),
        ),
        update: jest.fn().mockResolvedValue(row()),
      },
      // 09/12 (tinh gọn UI): xưởng của công nhân - mọi id đều là xưởng đang hoạt động, trừ khi test đổi.
      workshop: {
        findUnique: jest.fn((a: { where: { id: bigint } }) =>
          Promise.resolve({ id: a.where.id, isActive: true }),
        ),
      },
      warehouse: {
        findUnique: jest.fn().mockResolvedValue({
          code: 'kho-tp-1',
          kind: 'THANH_PHAM',
          isActive: true,
          deletedAt: null,
          isVirtual: false,
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
    };
    service = new FloorAdminService(
      prisma as unknown as PrismaServiceType,
      {} as SteelIssuesService,
      {} as ProductionBatchesService,
      new WorkshopScopeService(prisma as unknown as PrismaServiceType),
    );
  });

  it('tạo công nhân: lưu hash argon2 của mật khẩu QLSX đặt, không còn chờ đặt PIN', async () => {
    const w = await service.createWorker({
      username: 'Phoi.B',
      firstName: 'Bình',
      lastName: 'Trần',
      stage: 'PHOI',
      workshopId: '1',
      password: 'matkhau1',
    });

    const data = (
      (prisma.user.create.mock.calls as unknown[][])[0][0] as { data: Record<string, unknown> }
    ).data;
    expect(data.username).toBe('phoi.b');
    expect(data.email).toBeNull();
    expect(data.pinPending).toBe(false);
    expect(data.pinClaimExpiresAt).toBeNull();
    expect(String(data.password)).toMatch(/^\$argon2/);
    await expect(argon2.verify(String(data.password), 'matkhau1')).resolves.toBe(true);
    expect(w.pinState).not.toBe('PENDING');
  });

  it('"Đặt lại mật khẩu": lưu hash mật khẩu mới, không chờ đặt PIN, mở khoá, đăng xuất mọi máy', async () => {
    const w = await service.resetWorkerPin('u1', { password: 'matkhau2' });

    const data = (
      (tx.user.update.mock.calls as unknown[][])[0][0] as { data: Record<string, unknown> }
    ).data;
    expect(data).toEqual(
      expect.objectContaining({
        pinPending: false,
        pinClaimExpiresAt: null,
        failedLoginCount: 0,
        lockedUntil: null,
      }),
    );
    expect(String(data.password)).toMatch(/^\$argon2/);
    await expect(argon2.verify(String(data.password), 'matkhau2')).resolves.toBe(true);
    expect(tx.refreshToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'u1', revokedAt: null } }),
    );
    expect(w.pinState).not.toBe('PENDING');
  });

  it('mở khoá sớm: xoá bộ đếm sai + thời hạn khoá', async () => {
    await service.unlockWorker('u1');
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { failedLoginCount: 0, lockedUntil: null } }),
    );
  });

  it('trạng thái PIN trong danh sách: SET / PENDING / EXPIRED; lockedUntil quá khứ coi như không khoá', async () => {
    prisma.user.findMany.mockResolvedValue([
      row({ id: 'a' }),
      row({ id: 'b', pinPending: true, pinClaimExpiresAt: new Date(Date.now() + 3_600_000) }),
      row({ id: 'c', pinPending: true, pinClaimExpiresAt: new Date(Date.now() - 1000) }),
      row({ id: 'd', lockedUntil: new Date(Date.now() + 600_000) }),
      row({ id: 'e', lockedUntil: new Date(Date.now() - 600_000) }),
    ]);

    const list = await service.listWorkers();

    expect(list.map((w) => w.pinState)).toEqual(['SET', 'PENDING', 'EXPIRED', 'SET', 'SET']);
    prisma.user.findMany.mockResolvedValue([row({ pinSetAt: null })]);
    expect((await service.listWorkers())[0].pinState).toBe('ADMIN_SET'); // tài khoản cũ, PIN do QLSX đặt
    expect(list[3].lockedUntil).not.toBeNull();
    expect(list[4].lockedUntil).toBeNull();
  });

  // ─── tạo công nhân: các nhánh còn lại ─────────────────────────────────────────

  const newWorker = {
    username: 'phoi.b',
    firstName: 'Bình',
    lastName: 'Trần',
    stage: 'PHOI' as const,
    workshopId: '1',
    password: 'matkhau1',
  };

  it('tạo: tổ của công nhân = mfgRole, gắn role FLOOR_WORKER + kho xưởng, họ tên được cắt khoảng trắng', async () => {
    await service.createWorker({
      ...newWorker,
      firstName: '  Bình ',
      lastName: ' Trần  ',
      stage: 'HAN',
    });

    const data = firstCall(prisma.user.create).data;
    expect(data).toMatchObject({
      mfgRole: 'HAN',
      warehouseScope: MFG_FLOOR_WAREHOUSE_SCOPE,
      firstName: 'Bình',
      lastName: 'Trần',
      roles: { create: { roleId: 'role-fw' } },
    });
    expect(prisma.role.findUnique).toHaveBeenCalledWith({
      where: { name: BUSINESS_ROLES.FLOOR_WORKER },
    });
  });

  it('tạo: chưa có role FLOOR_WORKER (chưa chạy seed) -> 409 nhắc chạy seed, không tạo tài khoản', async () => {
    prisma.role.findUnique.mockResolvedValue(null);
    await expect(service.createWorker(newWorker)).rejects.toThrow(/seed/);
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('tạo: tên đăng nhập đã có (kể cả khác hoa/thường) -> 409, không tạo', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'x' });
    await expect(service.createWorker({ ...newWorker, username: 'PHOI.B' })).rejects.toThrow(
      ConflictException,
    );
    expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { username: 'phoi.b' } });
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('tạo: 2 QLSX cùng tạo 1 tên (trùng unique, P2002) -> 409 thay vì lỗi 500; lỗi khác ném lại nguyên văn', async () => {
    prisma.user.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'test' }),
    );
    await expect(service.createWorker(newWorker)).rejects.toThrow(/đã có người dùng/);
    prisma.user.create.mockRejectedValueOnce(new Error('mất kết nối'));
    await expect(service.createWorker(newWorker)).rejects.toThrow('mất kết nối');
  });

  // ─── sửa công nhân: khoá / đổi tổ phải đăng xuất mọi máy ───────────────────────

  it.each([
    ['khoá tài khoản (isActive=false)', { isActive: false }, true],
    ['đổi tổ (token cũ còn mang tổ cũ)', { stage: 'HAN' as const }, true],
    ['mở khoá lại (isActive=true) không cần đăng xuất', { isActive: true }, false],
    ['chỉ sửa họ tên không đăng xuất ai', { firstName: ' Mới ', lastName: ' Tên ' }, false],
  ])('sửa: %s', async (_label, dto, revokes) => {
    await service.updateWorker('u1', dto);

    if (revokes) {
      expect(tx.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 'u1', revokedAt: null },
        data: { revokedAt: expect.any(Date) as unknown },
      });
    } else {
      expect(tx.refreshToken.updateMany).not.toHaveBeenCalled();
    }
  });

  it('sửa: họ tên được cắt khoảng trắng, tổ ghi vào mfgRole, trường không gửi thì để nguyên (undefined)', async () => {
    await service.updateWorker('u1', { firstName: ' Mới ', stage: 'SON' });

    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: { firstName: 'Mới', lastName: undefined, mfgRole: 'SON', isActive: undefined },
      select: expect.anything() as unknown,
    });
  });

  // ─── ranh giới quyền: QLSX chỉ động được vào tài khoản CÔNG NHÂN ──────────────

  it.each([
    ['sửa', (s: FloorAdminService) => s.updateWorker('adm', { isActive: false })],
    ['đặt lại PIN', (s: FloorAdminService) => s.resetWorkerPin('adm', { password: 'matkhau2' })],
    ['mở khoá', (s: FloorAdminService) => s.unlockWorker('adm')],
  ])(
    '%s: id không phải công nhân (vd tài khoản admin) -> 404, không sửa gì',
    async (_label, call) => {
      prisma.user.findFirst.mockResolvedValue(null);

      await expect(call(service)).rejects.toThrow(NotFoundException);

      expect(prisma.user.findFirst).toHaveBeenCalledWith({
        where: {
          id: 'adm',
          deletedAt: null,
          roles: { some: { role: { name: BUSINESS_ROLES.FLOOR_WORKER } } },
        },
        select: { id: true, workshopId: true, mfgRole: true, warehouseScope: true },
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(tx.user.update).not.toHaveBeenCalled();
      expect(tx.refreshToken.updateMany).not.toHaveBeenCalled();
    },
  );

  describe('X4 16/11: công nhân theo xưởng của QLSX', () => {
    const scopedTo = (workshopId: bigint) =>
      prisma.user.findUnique.mockImplementation((a: { where: { id?: string } }) =>
        Promise.resolve(
          a.where.id === 'qlsx-1'
            ? { workshopId, workshop: { name: `Xưởng ${workshopId}`, paintsFor: [] } }
            : null,
        ),
      );

    it('danh sách: chỉ công nhân xưởng mình + chưa khai xưởng', async () => {
      scopedTo(1n);
      await service.listWorkers('qlsx-1');
      expect(prisma.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- matcher của jest
          where: expect.objectContaining({ OR: [{ workshopId: 1n }, { workshopId: null }] }),
        }),
      );
    });

    it('tạo: công nhân mới thuộc xưởng của QLSX; QLSX không gắn xưởng -> theo xưởng chọn trong form', async () => {
      scopedTo(1n);
      await service.createWorker(
        { username: 'phoi.b', firstName: 'B', lastName: 'C', stage: 'PHOI', password: 'matkhau1' },
        'qlsx-1',
      );
      expect(firstCall(prisma.user.create).data.workshopId).toBe(1n);
      prisma.user.create.mockClear();
      await service.createWorker({
        username: 'phoi.c',
        firstName: 'B',
        lastName: 'C',
        stage: 'PHOI',
        workshopId: '2',
        password: 'matkhau1',
      });
      expect(firstCall(prisma.user.create).data.workshopId).toBe(2n);
    });

    it.each([
      ['sửa', (s: FloorAdminService) => s.updateWorker('u1', { isActive: false }, 'qlsx-1')],
      [
        'đặt lại PIN',
        (s: FloorAdminService) => s.resetWorkerPin('u1', { password: 'matkhau2' }, 'qlsx-1'),
      ],
      ['mở khoá', (s: FloorAdminService) => s.unlockWorker('u1', 'qlsx-1')],
    ])('%s công nhân xưởng khác -> 403, không ghi gì', async (_l, call) => {
      scopedTo(1n);
      prisma.user.findFirst.mockResolvedValue({ id: 'u1', workshopId: 2n });
      await expect(call(service)).rejects.toThrow(ForbiddenException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('công nhân chưa khai xưởng: QLSX gắn xưởng vẫn mở khoá được', async () => {
      scopedTo(1n);
      prisma.user.findFirst.mockResolvedValue({ id: 'u1', workshopId: null });
      await service.unlockWorker('u1', 'qlsx-1');
      expect(prisma.user.update).toHaveBeenCalled();
    });
  });

  // ─── 09/12 (tinh gọn UI): xưởng của công nhân ────────────────────────────────────────
  describe('xưởng của công nhân (09/12)', () => {
    const scopedTo = (workshopId: bigint) =>
      prisma.user.findUnique.mockImplementation((a: { where: { id?: string } }) =>
        Promise.resolve(
          a.where.id === 'qlsx-1'
            ? { workshopId, workshop: { name: `Xưởng ${workshopId}`, paintsFor: [] } }
            : null,
        ),
      );
    const base = { username: 'phoi.x', firstName: 'B', lastName: 'C', password: 'matkhau1' };
    const current = (o: Record<string, unknown> = {}) => ({
      id: 'u1',
      workshopId: 1n,
      mfgRole: 'PHOI',
      warehouseScope: MFG_FLOOR_WAREHOUSE_SCOPE,
      ...o,
    });
    const updateData = () =>
      ((tx.user.update.mock.calls as unknown[][])[0][0] as { data: Record<string, unknown> }).data;

    it.each(['PHOI', 'HAN', 'SON'] as const)(
      'tạo tổ %s khi người tạo không gắn xưởng mà thiếu xưởng -> 400 "Chọn xưởng của công nhân"',
      async (stage) => {
        await expect(service.createWorker({ ...base, stage })).rejects.toThrow(
          new BadRequestException('Chọn xưởng của công nhân'),
        );
        expect(prisma.user.create).not.toHaveBeenCalled();
      },
    );

    it('tạo: Admin / QLSX không gắn xưởng chọn xưởng -> lưu xưởng đó, trả workshopId', async () => {
      const w = await service.createWorker({ ...base, stage: 'HAN', workshopId: '3' });
      expect(firstCall(prisma.user.create).data.workshopId).toBe(3n);
      expect(w.workshopId).toBe('3');
    });

    it('tạo: xưởng không tồn tại -> 400', async () => {
      prisma.workshop.findUnique.mockResolvedValue(null);
      await expect(
        service.createWorker({ ...base, stage: 'PHOI', workshopId: '99' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.user.create).not.toHaveBeenCalled();
    });

    it('tạo tổ đóng gói: xưởng tuỳ chọn, bỏ trống -> không xưởng', async () => {
      const w = await service.createWorker({
        ...base,
        stage: 'DONG_GOI',
        fgWarehouseCode: 'kho-tp-1',
      });
      expect(firstCall(prisma.user.create).data.workshopId).toBeNull();
      expect(w.workshopId).toBeNull();
    });

    it('tạo: QLSX gắn xưởng bỏ trống -> xưởng của QLSX; gửi đúng xưởng mình -> được', async () => {
      scopedTo(1n);
      await service.createWorker({ ...base, stage: 'PHOI' }, 'qlsx-1');
      expect(firstCall(prisma.user.create).data.workshopId).toBe(1n);
      prisma.user.create.mockClear();
      await service.createWorker({ ...base, stage: 'PHOI', workshopId: '1' }, 'qlsx-1');
      expect(firstCall(prisma.user.create).data.workshopId).toBe(1n);
    });

    it('tạo: QLSX gắn xưởng gửi xưởng khác -> 403 "Chỉ tạo công nhân cho xưởng của bạn"', async () => {
      scopedTo(1n);
      await expect(
        service.createWorker({ ...base, stage: 'PHOI', workshopId: '2' }, 'qlsx-1'),
      ).rejects.toThrow(new ForbiddenException('Chỉ tạo công nhân cho xưởng của bạn'));
      expect(prisma.user.create).not.toHaveBeenCalled();
    });

    it('danh sách: mỗi dòng có workshopId + workshopName (chưa gắn -> null)', async () => {
      prisma.user.findMany.mockResolvedValue([
        row({ id: 'a', workshopId: 1n, workshop: { name: 'Xưởng Phú An' } }),
        row({ id: 'b', workshopId: null, workshop: null }),
      ]);
      const list = await service.listWorkers();
      expect(list[0]).toMatchObject({ workshopId: '1', workshopName: 'Xưởng Phú An' });
      expect(list[1]).toMatchObject({ workshopId: null, workshopName: null });
    });

    it('sửa: đổi xưởng THẬT -> ghi xưởng mới và đăng xuất mọi máy', async () => {
      prisma.user.findFirst.mockResolvedValue(current());
      await service.updateWorker('u1', { workshopId: '2' });
      expect(updateData()).toMatchObject({ workshopId: 2n });
      expect(tx.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 'u1', revokedAt: null },
        data: { revokedAt: expect.any(Date) as unknown },
      });
    });

    it('sửa: gửi lại đúng xưởng đang có hoặc không gửi -> không đăng xuất', async () => {
      prisma.user.findFirst.mockResolvedValue(current());
      await service.updateWorker('u1', { workshopId: '1', firstName: 'Mới' });
      await service.updateWorker('u1', { firstName: 'Mới' });
      expect(tx.refreshToken.updateMany).not.toHaveBeenCalled();
    });

    it('sửa: bỏ xưởng (null) thì ghi null và đăng xuất; xưởng không tồn tại -> 400', async () => {
      prisma.user.findFirst.mockResolvedValue(current());
      await service.updateWorker('u1', { workshopId: null });
      expect(updateData()).toMatchObject({ workshopId: null });
      expect(tx.refreshToken.updateMany).toHaveBeenCalledTimes(1);
      prisma.workshop.findUnique.mockResolvedValue(null);
      await expect(service.updateWorker('u1', { workshopId: '99' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('sửa: QLSX gắn xưởng chỉ đặt về xưởng mình - xưởng khác hoặc bỏ xưởng -> 403', async () => {
      scopedTo(1n);
      prisma.user.findFirst.mockResolvedValue(current({ workshopId: null }));
      await expect(service.updateWorker('u1', { workshopId: '2' }, 'qlsx-1')).rejects.toThrow(
        ForbiddenException,
      );
      await expect(service.updateWorker('u1', { workshopId: null }, 'qlsx-1')).rejects.toThrow(
        ForbiddenException,
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
      await service.updateWorker('u1', { workshopId: '1' }, 'qlsx-1');
      expect(updateData()).toMatchObject({ workshopId: 1n });
    });
  });
});
