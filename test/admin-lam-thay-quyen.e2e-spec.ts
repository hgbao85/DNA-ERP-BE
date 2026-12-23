import { randomUUID } from 'crypto';
import { INestApplication, ValidationPipe, VersioningType } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as argon2 from 'argon2';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PERMISSION_MODULES } from '../src/common/constants/permission-modules.constant';
import {
  ModuleGrant,
  ROLE_GRANTS,
  UNIVERSAL_BUSINESS_GRANTS,
} from '../src/common/constants/role-permissions.constant';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../src/common/constants/roles.constant';
import { PermissionAction } from '../src/generated/prisma/client';
import { PRISMA_SERVICE, PrismaServiceType } from '../src/prisma/prisma.service';
import { RealtimeService } from '../src/realtime/realtime.service';
import { ApiEnvelope } from './api-envelope.type';
import { ensureRoleRow, purgeRoleRows } from './integration/p1-kcs.fixture';

/**
 * Admin làm thay (22/12/2026) - cổng VAI của các route trong luồng tạo đơn hàng / lệnh sản xuất, qua HTTP thật
 * (AppModule + supertest, DB test chung).
 *
 * Cổng vai + quyền chạy TRƯỚC service và TRƯỚC pipe kiểm body, nên gọi với id không tồn tại / body rỗng:
 * qua cổng thì nhận mã KHÁC 403 (400 / 404 / 409...), bị chặn thì 403. Không ca nào tạo / đổi dữ liệu nghiệp vụ;
 * chỉ tài khoản thử + vai (nếu thiếu) được dựng và dọn. Mật khẩu thử sinh ngẫu nhiên lúc chạy, không ghi ở đâu.
 *
 * Ca đồng thời (KHSX và Admin cùng tạo lệnh từ 1 phương án) KHÔNG ở đây: cần phương án cắt xong - QA kiểm trên app thử.
 */
const ROLE_MSG = 'Tài khoản không có vai trò được làm việc này';
const PERM_MSG = 'Tài khoản chưa được cấp quyền';
const MISSING_ID = '9000000000000';

type Who = 'admin' | 'khsx' | 'qlsx' | 'sales' | 'wh' | 'boss';

const USERS: Record<Who, { roles: string[]; planner: boolean }> = {
  admin: { roles: [DEFAULT_ROLES.ADMIN], planner: false },
  khsx: {
    roles: [BUSINESS_ROLES.PRODUCTION_PLANNER, BUSINESS_ROLES.WAREHOUSE_STAFF],
    planner: true,
  },
  qlsx: {
    roles: [BUSINESS_ROLES.PRODUCTION_MANAGER, BUSINESS_ROLES.WAREHOUSE_STAFF],
    planner: false,
  },
  sales: { roles: [BUSINESS_ROLES.SALES_STAFF, BUSINESS_ROLES.WAREHOUSE_STAFF], planner: false },
  wh: { roles: [BUSINESS_ROLES.WAREHOUSE_STAFF], planner: false },
  boss: { roles: [BUSINESS_ROLES.BOSS], planner: false },
};

interface RouteDef {
  name: string;
  method: 'post' | 'delete';
  path: string;
  body?: Record<string, unknown>;
}

const PI = '/api/v1/production-invoices';
const CB = '/api/v1/cutting-batch-solves';

// 6 route mở thêm cho Admin (KHSX vẫn làm được).
const OPENED: RouteDef[] = [
  { name: 'POST production-invoices/merge', method: 'post', path: `${PI}/merge`, body: {} },
  {
    name: 'POST production-invoices/items/:itemId/claim-solo',
    method: 'post',
    path: `${PI}/items/${MISSING_ID}/claim-solo`,
    body: {},
  },
  {
    name: 'POST production-invoices/:id/khsx-send-to-boss-batch',
    method: 'post',
    path: `${PI}/${MISSING_ID}/khsx-send-to-boss-batch`,
    body: {},
  },
  {
    name: 'POST production-invoices/:id/khsx-return',
    method: 'post',
    path: `${PI}/${MISSING_ID}/khsx-return`,
    body: {},
  },
  {
    name: 'POST cutting-batch-solves/:id/rework-for-workshop',
    method: 'post',
    path: `${CB}/${MISSING_ID}/rework-for-workshop`,
    body: {},
  },
  {
    name: 'POST cutting-batch-solves/:id/return',
    method: 'post',
    path: `${CB}/${MISSING_ID}/return`,
    body: {},
  },
];

// 3 route KHSX tạo lệnh mà thủ kho / Kinh doanh / Giám đốc không được làm.
const PLANNER_ONLY = OPENED.slice(0, 3);

// 3 route tính cắt: chỉ QLSX (quản lý chốt), Admin và KHSX không đổi.
const QLSX_ONLY: RouteDef[] = [
  {
    name: 'POST cutting-batch-solve',
    method: 'post',
    path: '/api/v1/cutting-batch-solve',
    body: {},
  },
  {
    name: 'DELETE cutting-batch-solves/:id',
    method: 'delete',
    path: `${CB}/${MISSING_ID}`,
  },
  {
    name: 'POST cutting-batch-solves/:id/cancel',
    method: 'post',
    path: `${CB}/${MISSING_ID}/cancel`,
    body: {},
  },
];

// 4 route duyệt / từ chối của Giám đốc.
const BOSS_ONLY: RouteDef[] = [
  {
    name: 'POST production-invoices/:id/items/:itemId/approve',
    method: 'post',
    path: `${PI}/${MISSING_ID}/items/${MISSING_ID}/approve`,
    body: {},
  },
  {
    name: 'POST production-invoices/:id/items/:itemId/reject',
    method: 'post',
    path: `${PI}/${MISSING_ID}/items/${MISSING_ID}/reject`,
    body: {},
  },
  {
    name: 'POST production-invoices/:id/approve-batch',
    method: 'post',
    path: `${PI}/${MISSING_ID}/approve-batch`,
    body: {},
  },
  {
    name: 'POST production-invoices/:id/reject-batch',
    method: 'post',
    path: `${PI}/${MISSING_ID}/reject-batch`,
    body: {},
  },
];

describe('Admin làm thay: cổng vai các route tạo đơn / lệnh (e2e, DB test thật)', () => {
  let app: INestApplication;
  let prisma: PrismaServiceType;
  const password = `Pw-${randomUUID()}`;
  const tag = `adm-${Date.now()}`;
  const createdRoleIds: string[] = [];
  const addedLinks: Array<{ roleId: string; permissionId: string }> = [];
  const userIds: string[] = [];
  const tokens = {} as Record<Who, string>;
  const seen: string[] = [];

  const server = () => app.getHttpServer() as Parameters<typeof request>[0];
  const bodyText = (res: request.Response): string => JSON.stringify(res.body);

  function grantsOf(role: string): Array<{ module: string; action: PermissionAction }> {
    const allActions = Object.values(PermissionAction);
    if (role === DEFAULT_ROLES.ADMIN) {
      return Object.values(PERMISSION_MODULES).flatMap((module) =>
        allActions.map((action) => ({ module, action })),
      );
    }
    if (role === BUSINESS_ROLES.BOSS) {
      return Object.values(PERMISSION_MODULES).flatMap((module) =>
        [PermissionAction.VIEW, PermissionAction.APPROVE].map((action) => ({ module, action })),
      );
    }
    const grants: ModuleGrant[] = [
      ...UNIVERSAL_BUSINESS_GRANTS,
      ...(ROLE_GRANTS[role as keyof typeof ROLE_GRANTS] ?? []),
    ];
    return grants.flatMap((g) =>
      (g.actions === 'ALL' ? allActions : g.actions).map((action) => ({
        module: g.module,
        action,
      })),
    );
  }

  /** Vai có sẵn thì dùng nguyên (ADMIN: bù đủ quyền, nhớ để gỡ); chưa có thì tạo theo hằng số (và nhớ để dọn). */
  async function ensureRole(name: string): Promise<string> {
    const { id, created } = await ensureRoleRow(prisma, name);
    if (created) createdRoleIds.push(id);
    if (!created && name !== DEFAULT_ROLES.ADMIN) return id;
    for (const g of grantsOf(name)) {
      const perm = await prisma.permission.findUnique({
        where: { module_action: { module: g.module, action: g.action } },
      });
      if (!perm) continue;
      const exists = await prisma.rolePermission.count({
        where: { roleId: id, permissionId: perm.id },
      });
      if (exists > 0) continue;
      await prisma.rolePermission.create({ data: { roleId: id, permissionId: perm.id } });
      if (!created) addedLinks.push({ roleId: id, permissionId: perm.id });
    }
    return id;
  }

  async function makeUser(who: Who): Promise<void> {
    const spec = USERS[who];
    const roleIds: string[] = [];
    for (const r of spec.roles) roleIds.push(await ensureRole(r));
    const u = await prisma.user.create({
      data: {
        username: `${tag}-${who}`,
        password: await argon2.hash(password),
        firstName: 'AdmThay',
        lastName: who,
        isProductPlanner: spec.planner,
        roles: { create: roleIds.map((roleId) => ({ roleId })) },
      },
    });
    userIds.push(u.id);
  }

  async function login(who: Who): Promise<void> {
    const res = await request(server())
      .post('/api/v1/auth/login')
      .send({ username: `${tag}-${who}`, password })
      .expect(200);
    tokens[who] = (res.body as ApiEnvelope<{ accessToken: string }>).data.accessToken;
  }

  function call(who: Who, r: RouteDef): request.Test {
    const req =
      r.method === 'delete' ? request(server()).delete(r.path) : request(server()).post(r.path);
    req.set('Authorization', `Bearer ${tokens[who]}`);
    return r.body ? req.send(r.body) : req;
  }

  function expectBlocked(who: Who, r: RouteDef, res: request.Response, roleMsg: boolean): void {
    const text = bodyText(res);
    seen.push(`${who} ${r.name}: ${res.status} ${text.includes(ROLE_MSG) ? 'CHẶN VAI' : 'KHÁC'}`);
    expect({ who, route: r.name, status: res.status }).toEqual({
      who,
      route: r.name,
      status: 403,
    });
    if (roleMsg) expect(text).toContain(ROLE_MSG);
    else expect(text.includes(ROLE_MSG) || text.includes(PERM_MSG)).toBe(true);
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(RealtimeService)
      .useValue({
        publishEntityChanged: jest.fn(),
        publishNotificationCreated: jest.fn(),
        publishNotificationChanged: jest.fn(),
      })
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    prisma = app.get(PRISMA_SERVICE);

    await prisma.permission.createMany({
      data: Object.values(PERMISSION_MODULES).flatMap((module) =>
        Object.values(PermissionAction).map((action) => ({ module, action })),
      ),
      skipDuplicates: true,
    });

    for (const who of Object.keys(USERS) as Who[]) await makeUser(who);
    for (const who of Object.keys(USERS) as Who[]) await login(who);
  });

  afterAll(async () => {
    if (prisma) {
      for (const l of addedLinks) {
        await prisma.rolePermission.deleteMany({
          where: { roleId: l.roleId, permissionId: l.permissionId },
        });
      }
      if (userIds.length > 0) {
        // xoá CỨNG (User là mô hình xoá mềm) để không để lại dòng trong DB test
        await prisma.$executeRaw`DELETE FROM "user_roles" WHERE "userId" = ANY(${userIds}::text[])`;
        await prisma.$executeRaw`DELETE FROM "users" WHERE "id" = ANY(${userIds}::text[])`;
      }
      if (createdRoleIds.length > 0) await purgeRoleRows(prisma, createdRoleIds);
    }
    if (app) await app.close();
    console.info(`Bảng mã thật (vai route -> mã):\n${seen.join('\n')}`);
  });

  // =====================================================================================
  describe('AC 3: Admin qua cổng vai 6 route tạo lệnh / phương án (ĐỎ trên code cũ: đang 403)', () => {
    it.each(OPENED.map((r) => [r.name, r] as const))(
      'Admin %s -> qua cổng vai (mã khác 403)',
      async (_name, r) => {
        const res = await call('admin', r);
        expect({
          route: r.name,
          status: res.status,
          body: bodyText(res).slice(0, 200),
        }).not.toMatchObject({
          status: 403,
        });
        expect(res.status).not.toBe(401);
        expect(res.status).toBeLessThan(500);
        seen.push(`admin ${r.name}: ${res.status}`);
      },
    );
  });

  describe('AC 5: KHSX vẫn qua cổng vai 6 route đó (không đổi)', () => {
    it.each(OPENED.map((r) => [r.name, r] as const))(
      'KHSX %s -> qua cổng vai (mã khác 403)',
      async (_name, r) => {
        const res = await call('khsx', r);
        expect({
          route: r.name,
          status: res.status,
          body: bodyText(res).slice(0, 200),
        }).not.toMatchObject({
          status: 403,
        });
        expect(res.status).not.toBe(401);
        expect(res.status).toBeLessThan(500);
        seen.push(`khsx ${r.name}: ${res.status}`);
      },
    );
  });

  describe('AC 5: Kinh doanh / thủ kho / Giám đốc bị chặn merge, claim-solo, khsx-send-to-boss-batch', () => {
    const who: Who[] = ['sales', 'wh', 'boss'];
    const cases = who.flatMap((w) => PLANNER_ONLY.map((r) => [w, r.name, r] as const));
    it.each(cases)('%s gọi %s -> 403 câu tiếng Việt', async (w, _name, r) => {
      const res = await call(w, r);
      expectBlocked(w, r, res, false);
      expect(bodyText(res)).toMatch(/[À-ỹ]/);
    });
  });

  describe('AC 7: tính / xoá / huỷ lượt tính cắt chỉ QLSX (Admin và KHSX không đổi: 403)', () => {
    const cases = (['admin', 'khsx'] as const).flatMap((w) =>
      QLSX_ONLY.map((r) => [w, r.name, r] as const),
    );
    it.each(cases)('%s gọi %s -> 403 đúng câu chặn vai', async (w, _name, r) => {
      const res = await call(w, r);
      // cả Admin lẫn KHSX đều có quyền CUTTING_PROPOSAL:CREATE nên chỉ có thể bị chặn VAI
      expectBlocked(w, r, res, true);
    });

    it.each(QLSX_ONLY.map((r) => [r.name, r] as const))(
      'QLSX %s -> qua cổng vai (mã khác 403)',
      async (_name, r) => {
        const res = await call('qlsx', r);
        expect({
          route: r.name,
          status: res.status,
          body: bodyText(res).slice(0, 200),
        }).not.toMatchObject({
          status: 403,
        });
        expect(res.status).toBeLessThan(500);
        seen.push(`qlsx ${r.name}: ${res.status}`);
      },
    );
  });

  describe('AC 7: duyệt / từ chối lệnh vẫn chỉ Giám đốc (Admin: 403)', () => {
    it.each(BOSS_ONLY.map((r) => [r.name, r] as const))(
      'Admin %s -> 403 đúng câu chặn vai',
      async (_name, r) => {
        const res = await call('admin', r);
        // Admin có đủ quyền APPROVE nên chỉ có thể bị chặn VAI
        expectBlocked('admin', r, res, true);
        expect(bodyText(res)).toMatch(/[À-ỹ]/);
      },
    );
  });

  describe('AC 11: Admin tạo đơn hàng', () => {
    it('Admin POST /sales-orders (body rỗng) -> qua cổng vai, nhận 400 kiểm dữ liệu, không 403', async () => {
      const res = await request(server())
        .post('/api/v1/sales-orders')
        .set('Authorization', `Bearer ${tokens.admin}`)
        .send({});
      expect({ status: res.status, body: bodyText(res).slice(0, 200) }).toMatchObject({
        status: 400,
      });
      expect(await prisma.salesOrder.count({ where: { orderCode: { startsWith: tag } } })).toBe(0);
    });
  });
});
