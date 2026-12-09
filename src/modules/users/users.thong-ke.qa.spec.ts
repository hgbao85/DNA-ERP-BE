import { HttpException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { BUSINESS_ROLES } from '../../common/constants/roles.constant';
import type { PrismaServiceType } from '../../prisma/prisma.service';
import { UpdateUserDto } from './dto/update-user.dto';
import { UsersService } from './users.service';

/**
 * UB9b (QA, gói 2, 08/12/2026) - Admin gán tổ thống kê (`statsStages`) và xưởng cho công nhân qua `PATCH /users/:id`
 * (thiết kế mục 8 Q7c), K5 (chỉ Admin gán), K10 (đổi xưởng không mất PIN), thông tin tài khoản trả `statsStages`.
 */
type Row = Record<string, unknown>;

const ADMIN = { id: 'admin', roles: ['ADMIN'], permissions: [] as string[] };
// Có USER:UPDATE nhưng KHÔNG phải Admin (vd một vai được cấp thêm quyền sửa tài khoản).
const NOT_ADMIN = {
  id: 'ql-1',
  roles: [BUSINESS_ROLES.PRODUCTION_MANAGER],
  permissions: ['USER:UPDATE', 'USER:VIEW'],
};

function userRow(over: Row = {}): Row {
  return {
    id: 'u1',
    username: 'tk-gop',
    email: null,
    firstName: 'Gộp',
    lastName: 'Nguyễn',
    isActive: true,
    mfgRole: null,
    warehouseScope: null,
    warehouseScopes: [],
    isPurchaser: false,
    isProductPlanner: false,
    isSale: false,
    isMaterialsManager: false,
    workshopId: null,
    workshop: null,
    statsStages: [],
    roles: [{ roleId: 'r-kho', role: { name: BUSINESS_ROLES.WAREHOUSE_STAFF } }],
    ...over,
  };
}

function build(current: Row) {
  const prisma = {
    user: {
      findUnique: jest.fn().mockResolvedValue(current),
      findUniqueOrThrow: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve({ ...current, id: where.id, ...lastData.value }),
      ),
      update: jest.fn(({ data }: { data: Row }) => {
        lastData.value = data;
        return Promise.resolve({ ...current, ...data });
      }),
    },
    material: { count: jest.fn().mockResolvedValue(0) },
    role: { count: jest.fn().mockResolvedValue(1), findMany: jest.fn().mockResolvedValue([]) },
    workshop: {
      findFirst: jest.fn(({ where }: { where: { id: bigint } }) =>
        Promise.resolve(where.id === 1n ? { id: 1n } : null),
      ),
      findUnique: jest.fn(({ where }: { where: { id: bigint } }) =>
        Promise.resolve(where.id === 1n ? { id: 1n, isActive: true, name: 'Xưởng Phú An' } : null),
      ),
    },
    userRole: { deleteMany: jest.fn(), createMany: jest.fn() },
    refreshToken: { updateMany: jest.fn() },
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation((cb: (tx: unknown) => unknown) => cb(prisma));
  const lastData: { value: Row } = { value: {} };
  const service = new UsersService(prisma as unknown as PrismaServiceType);
  const update = (dto: Row, actor = ADMIN) => service.update('u1', dto, actor);
  const written = (): Row => (prisma.user.update.mock.calls[0] as [{ data: Row }])[0].data;
  return { prisma, service, update, written };
}

/** Đọc `statsStages` của kết quả qua kiểu hẹp: trên nền kiểu trả về chưa có trường này (đỏ vì hành vi, không vì biên dịch). */
const statsOf = (r: object): unknown => (r as { statsStages?: unknown }).statsStages;

async function failure(p: Promise<unknown>): Promise<HttpException> {
  try {
    await p;
  } catch (e) {
    if (e instanceof HttpException) return e;
    throw e;
  }
  throw new Error('Lẽ ra phải ném lỗi');
}

describe('UB9b UsersService.update - tổ thống kê + xưởng công nhân (gói 2)', () => {
  it('K5: Admin gán tổ thống kê [PHOI, HAN] -> ghi đúng vào tài khoản, response trả lại statsStages', async () => {
    const t = build(userRow());
    const res = await t.update({ statsStages: ['PHOI', 'HAN'] });
    expect(t.written().statsStages).toEqual(['PHOI', 'HAN']);
    expect(statsOf(res)).toEqual(['PHOI', 'HAN']);
  });

  it('K5: [] = bỏ hết tổ thống kê (tài khoản về thủ kho thường), không bị bỏ qua như "không gửi"', async () => {
    const t = build(userRow({ statsStages: ['PHOI'] }));
    await t.update({ statsStages: [] });
    expect(t.written().statsStages).toEqual([]);
  });

  it('K5: không phải Admin (kể cả có USER:UPDATE) gán statsStages -> 403, không ghi gì', async () => {
    const t = build(userRow());
    const e = await failure(t.update({ statsStages: ['SON'] }, NOT_ADMIN));
    expect(e.getStatus()).toBe(403);
    expect(t.prisma.user.update).not.toHaveBeenCalled();
  });

  it('K5 / K10: không phải Admin gán xưởng cho công nhân -> 403, không ghi gì', async () => {
    const t = build(
      userRow({ roles: [{ roleId: 'r-w', role: { name: BUSINESS_ROLES.FLOOR_WORKER } }] }),
    );
    const e = await failure(t.update({ workshopId: '1' }, NOT_ADMIN));
    expect(e.getStatus()).toBe(403);
    expect(t.prisma.user.update).not.toHaveBeenCalled();
  });

  it('hồi quy: sửa tên không đụng statsStages / workshopId (không ghi đè về rỗng / null)', async () => {
    const t = build(userRow({ statsStages: ['PHOI'], workshopId: 1n }));
    await t.update({ firstName: 'Mới' });
    const data = t.written();
    expect(data.firstName).toBe('Mới');
    expect(data).not.toHaveProperty('statsStages');
    expect(data).not.toHaveProperty('workshopId');
  });

  describe('K10: gắn / đổi xưởng của công nhân (Admin)', () => {
    const worker = () =>
      userRow({
        username: 'a1',
        roles: [{ roleId: 'r-w', role: { name: BUSINESS_ROLES.FLOOR_WORKER } }],
        mfgRole: 'PHOI',
      });

    it('gắn xưởng đang hoạt động -> ghi workshopId; KHÔNG đụng PIN / mật khẩu / trạng thái đăng nhập', async () => {
      const t = build(worker());
      await t.update({ workshopId: '1' });
      const data = t.written();
      expect(data.workshopId).toBe(1n);
      for (const k of [
        'password',
        'pin',
        'pinHash',
        'pinPending',
        'lockedUntil',
        'failedLoginCount',
      ]) {
        expect(data).not.toHaveProperty(k);
      }
      expect(t.prisma.refreshToken.updateMany).not.toHaveBeenCalled();
    });

    it('workshopId = null -> bỏ gắn xưởng', async () => {
      const t = build({ ...worker(), workshopId: 1n });
      await t.update({ workshopId: null });
      expect(t.written().workshopId).toBeNull();
    });

    it('xưởng không tồn tại / đã ngừng -> 400, không ghi', async () => {
      const t = build(worker());
      const e = await failure(t.update({ workshopId: '77' }));
      expect(e.getStatus()).toBe(400);
      expect(t.prisma.user.update).not.toHaveBeenCalled();
    });

    it('tài khoản không phải công nhân (thủ kho) -> không ghi xưởng (từ chối 4xx hoặc bỏ qua, không được ghi âm thầm)', async () => {
      const t = build(userRow());
      let status = 0;
      try {
        await t.update({ workshopId: '1' });
      } catch (e) {
        status = e instanceof HttpException ? e.getStatus() : 500;
      }
      if (status === 0) {
        expect(t.written()).not.toHaveProperty('workshopId');
      } else {
        expect(status).toBeGreaterThanOrEqual(400);
        expect(status).toBeLessThan(500);
      }
    });
  });

  it('thông tin tài khoản (findOne -> /auth/me) trả statsStages để FE hiện menu "Nhập sản lượng"', async () => {
    const t = build(userRow({ statsStages: ['SON'] }));
    const me = await t.service.findOne('u1');
    expect(statsOf(me)).toEqual(['SON']);
  });
});

describe('UB9b UpdateUserDto - statsStages (Q7c)', () => {
  const check = (body: Row) => validate(plainToInstance(UpdateUserDto, body));

  it.each([[['PHOI']], [['PHOI', 'HAN', 'SON']], [[]]])('hợp lệ: %j', async (stages) => {
    expect(await check({ statsStages: stages })).toHaveLength(0);
  });

  it.each([[['KCS']], [['PHOI', 'DONG_GOI']], [['phoi']]])(
    'tổ ngoài Phôi / Hàn / Sơn %j -> câu "Chỉ chọn tổ Phôi, Hàn, Sơn"',
    async (stages) => {
      const errs = await check({ statsStages: stages });
      expect(errs.length).toBeGreaterThan(0);
      expect(JSON.stringify(errs.map((e) => e.constraints))).toContain(
        'Chỉ chọn tổ Phôi, Hàn, Sơn',
      );
    },
  );

  it('không phải mảng -> bị từ chối', async () => {
    expect((await check({ statsStages: 'PHOI' })).length).toBeGreaterThan(0);
  });
});
