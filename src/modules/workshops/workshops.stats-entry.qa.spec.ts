import { ExecutionContext, ForbiddenException, HttpException } from '@nestjs/common';
import { RequestMethod } from '@nestjs/common/enums/request-method.enum';
import { Reflector } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DEFAULT_ROLES, BUSINESS_ROLES } from '../../common/constants/roles.constant';
import { RoleGuard } from '../../common/guards/role.guard';
import type { PrismaServiceType } from '../../prisma/prisma.service';
import { WorkshopsController } from './workshops.controller';
import { WorkshopsService } from './workshops.service';

/**
 * UB9a (QA, gói 2, 08/12/2026) - công tắc "thống kê nhập thay" của xưởng: AC23 (chỉ Admin bật / tắt, ghi
 * `statsEntryChangedAt/ById` + 1 dòng nhật ký, có hiệu lực ngay), Q7f (tên hành động nhật ký), AC1 (mặc định tắt).
 *
 * Tên hàm của service (không có trong hợp đồng mục 4) gom ở TOGGLE: đổi 1 chỗ nếu Dev đặt tên khác. Route thì tìm theo
 * (PATCH, `:id/stats-entry`) trong controller thật, không theo tên hàm.
 */
const TOGGLE = 'setStatsEntry';
const AUDIT_ACTION = 'WORKSHOP_STATS_ENTRY_TOGGLE';

type Row = Record<string, unknown>;
type ToggleFn = (id: string, enabled: boolean, actorId: string) => Promise<Row>;

function world(enabledNow = false) {
  const row: Row = {
    id: 1n,
    code: 'PHU_AN',
    name: 'Xưởng Phú An',
    capacityMode: 'CONT_PER_DAY',
    paintWorkshopId: null,
    sortOrder: 1,
    isActive: true,
    statsEntryEnabled: enabledNow,
    statsEntryChangedAt: null,
    statsEntryChangedById: null,
  };
  const audits: Row[] = [];
  const auditCreate = jest.fn(({ data }: { data: Row }) => {
    audits.push(data);
    return Promise.resolve(data);
  });
  const prisma: Row = {
    workshop: {
      findUnique: jest.fn(({ where }: { where: { id: bigint } }) =>
        Promise.resolve(where.id === row.id ? { ...row } : null),
      ),
      findFirst: jest.fn(() => Promise.resolve({ ...row })),
      update: jest.fn(({ data }: { data: Row }) => {
        Object.assign(row, data);
        return Promise.resolve({ ...row });
      }),
      findMany: jest.fn(() => Promise.resolve([{ ...row }])),
    },
    auditLog: { create: auditCreate },
    $transaction: jest.fn((arg: unknown) =>
      typeof arg === 'function'
        ? (arg as (tx: unknown) => unknown)(prisma)
        : Promise.all(arg as unknown[]),
    ),
  };
  const service = new WorkshopsService(prisma as unknown as PrismaServiceType);
  const toggle = (id: string, enabled: boolean, actor = 'admin-1') =>
    (service as unknown as Record<string, ToggleFn>)[TOGGLE](id, enabled, actor);
  return { row, audits, auditCreate, service, toggle };
}

describe('UB9a WorkshopsService - công tắc thống kê nhập thay (gói 2)', () => {
  it('AC23: bật xưởng -> cờ bật, ghi người đổi + thời điểm đổi, trả xưởng sau đổi', async () => {
    const w = world(false);
    const res = await w.toggle('1', true, 'admin-1');
    expect(w.row.statsEntryEnabled).toBe(true);
    expect(w.row.statsEntryChangedById).toBe('admin-1');
    expect(w.row.statsEntryChangedAt).toBeInstanceOf(Date);
    expect(res).toMatchObject({ id: '1', statsEntryEnabled: true });
  });

  it('AC23 (đổi 09/12): tắt lại -> 400 "Mọi xưởng đã chuyển sang thống kê nhập - không tắt được", cờ giữ nguyên', async () => {
    const w = world(true);
    await expect(w.toggle('1', false, 'admin-2')).rejects.toThrow(
      'Mọi xưởng đã chuyển sang thống kê nhập - không tắt được',
    );
    expect(w.row.statsEntryEnabled).toBe(true);
  });

  it('Q7f: mỗi lần đổi ghi 1 dòng nhật ký tên WORKSHOP_STATS_ENTRY_TOGGLE kèm giá trị cũ và mới, người đổi', async () => {
    const w = world(false);
    await w.toggle('1', true, 'admin-1');
    expect(w.audits).toHaveLength(1);
    const a = w.audits[0];
    const text = JSON.stringify(a, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
    expect(text).toContain(AUDIT_ACTION);
    expect(a.userId).toBe('admin-1');
    // giá trị cũ false, mới true đều có mặt trong bản ghi
    expect(text).toMatch(/false/);
    expect(text).toMatch(/true/);
  });

  it('xưởng không tồn tại -> 404 tiếng Việt, không ghi gì, không nhật ký', async () => {
    const w = world();
    const err = await w.toggle('999', true).then(
      () => null,
      (e: unknown) => e as HttpException,
    );
    expect(err).toBeInstanceOf(HttpException);
    expect(err?.getStatus()).toBe(404);
    expect(err?.message).toMatch(/[ăâđêôơưáàảãạ]/u);
    expect(w.auditCreate).not.toHaveBeenCalled();
    expect(w.row.statsEntryEnabled).toBe(false);
  });

  it('AC1 / hồi quy: danh sách xưởng không đổi cách đọc - findActive vẫn chỉ lấy xưởng hoạt động và có cờ mặc định tắt', async () => {
    const w = world(false);
    const list = (await w.service.findActive()) as unknown as Row[];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: '1', code: 'PHU_AN' });
    expect(list[0].statsEntryEnabled ?? false).toBe(false);
  });
});

describe('UB9a WorkshopsController - AC23: chỉ Admin bật / tắt', () => {
  type Handler = (...a: unknown[]) => unknown;
  const proto = WorkshopsController.prototype as unknown as Record<string, Handler>;
  const findToggleHandler = (): { name: string; fn: Handler } => {
    for (const name of Object.getOwnPropertyNames(proto)) {
      const fn = proto[name];
      if (name === 'constructor' || typeof fn !== 'function') continue;
      const method = Reflect.getMetadata('method', fn) as number | undefined;
      const path = Reflect.getMetadata('path', fn) as string | undefined;
      if (method === RequestMethod.PATCH && path === ':id/stats-entry') return { name, fn };
    }
    throw new Error('Chưa có route PATCH /workshops/:id/stats-entry');
  };

  const ctxOf = (roles: string[]) => {
    const handler = findToggleHandler().fn;
    return {
      getHandler: () => handler,
      getClass: () => WorkshopsController,
      switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u', roles } }) }),
    } as unknown as ExecutionContext;
  };

  it.each([
    ['QLSX', BUSINESS_ROLES.PRODUCTION_MANAGER],
    ['KCS', BUSINESS_ROLES.KCS_STAFF],
    ['Sếp', BUSINESS_ROLES.BOSS],
    ['thủ kho (kể cả TK gộp thống kê)', BUSINESS_ROLES.WAREHOUSE_STAFF],
    ['công nhân', BUSINESS_ROLES.FLOOR_WORKER],
    ['tổ Phôi cũ', BUSINESS_ROLES.PHOI_STAFF],
  ])('AC23: %s -> 403', (_label, role) => {
    const guard = new RoleGuard(new Reflector());
    const ctx = ctxOf([role]); // ném câu rõ ràng nếu chưa có route, không lẫn vào kết quả của guard
    expect(() => guard.canActivate(ctx)).toThrow(ForbiddenException);
  });

  it('AC23: Admin qua guard vai', () => {
    const guard = new RoleGuard(new Reflector());
    const ctx = ctxOf([DEFAULT_ROLES.ADMIN]);
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('AC23: thân gửi lên phải là {enabled: boolean} - thiếu / sai kiểu bị từ chối ở DTO, đúng thì qua', async () => {
    const { name } = findToggleHandler();
    const types = Reflect.getMetadata('design:paramtypes', proto, name) as (new () => object)[];
    const Dto = types.find((t) => t && !['String', 'Object', 'Number'].includes(t.name));
    if (!Dto) throw new Error('Route chưa khai DTO cho thân gửi lên');
    const bad = await validate(plainToInstance(Dto, { enabled: 'yes' }));
    const missing = await validate(plainToInstance(Dto, {}));
    const ok = await validate(plainToInstance(Dto, { enabled: true }));
    expect(bad.length).toBeGreaterThan(0);
    expect(missing.length).toBeGreaterThan(0);
    expect(ok).toHaveLength(0);
  });

  it('AC23: route gọi đúng hàm đổi công tắc với người đăng nhập làm người đổi', async () => {
    const { fn } = findToggleHandler();
    const svc = { [TOGGLE]: jest.fn().mockResolvedValue({ id: '1', statsEntryEnabled: true }) };
    const ctrl = new WorkshopsController(svc as unknown as WorkshopsService);
    // Tham số: (id, dto, actorId) - đúng thứ tự đã khai ở route.
    const out = await fn.call(ctrl, '1', { enabled: true }, 'admin-1');
    expect(svc[TOGGLE]).toHaveBeenCalledWith('1', true, 'admin-1');
    expect(out).toEqual({ id: '1', statsEntryEnabled: true });
  });
});
