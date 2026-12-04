import { randomUUID } from 'crypto';
import { INestApplication, ValidationPipe, VersioningType } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as argon2 from 'argon2';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PERMISSION_MODULES } from '../src/common/constants/permission-modules.constant';
import {
  NotificationCategory,
  NotificationSeverity,
  PermissionAction,
} from '../src/generated/prisma/client';
import { PRISMA_SERVICE, PrismaServiceType } from '../src/prisma/prisma.service';
import { RealtimeService } from '../src/realtime/realtime.service';
import { ApiEnvelope } from './api-envelope.type';
import { purgeRoleRows } from './integration/p1-kcs.fixture';

/**
 * POST /api/v1/notifications/:id/resolve (đóng tay thông báo "cần xử lý", 04/12/2026) qua HTTP thật (AppModule + supertest, DB test).
 * Hợp đồng: chỉ 4 loại (PURCHASE_DEMAND_DROPPED / PURCHASE_ORDER_QTY_RESET / PURCHASE_RECEIVE_WAREHOUSE_CHANGED /
 * PO_CANCEL_REPLAN_KEPT); người gọi phải là người nhận; 200 đóng cho MỌI người nhận, gọi lại vẫn 200; loại khác 400; không phải
 * người nhận / không có id 404; chưa đăng nhập 401. GET /notifications có manualResolvable.
 * Mật khẩu thử sinh ngẫu nhiên lúc chạy; mọi dữ liệu tự dọn.
 */
const MSG_NOT_MANUAL = 'Thông báo này tự đóng khi việc xong, không đóng tay được';
const MSG_NOT_FOUND = 'Không tìm thấy thông báo';

interface ResolvedDto {
  id: string;
  isResolved: boolean;
}
interface ListItem {
  id: string;
  isResolved: boolean;
  manualResolvable?: boolean;
}

describe('POST /notifications/:id/resolve (e2e, DB test thật)', () => {
  let app: INestApplication;
  let prisma: PrismaServiceType;
  const password = `Pw-${randomUUID()}`;
  const tag = `E2E-TBDT-${Date.now()}`;
  const userIds: string[] = [];
  const notificationIds: string[] = [];
  const tokens: Record<'r1' | 'r2' | 'out', string> = { r1: '', r2: '', out: '' };
  const ids = {} as Record<'r1' | 'r2' | 'out', string>;
  let roleId = '';

  const server = () => app.getHttpServer() as Parameters<typeof request>[0];
  const post = (who: 'r1' | 'r2' | 'out' | null, path: string) => {
    const req = request(server()).post(path);
    return who ? req.set('Authorization', `Bearer ${tokens[who]}`) : req;
  };

  const mkNotif = async (type: string, recipients: Array<'r1' | 'r2'>) => {
    const n = await prisma.notification.create({
      data: {
        type,
        category: NotificationCategory.ACTION_REQUIRED,
        severity: NotificationSeverity.WARNING,
        title: `tieu de ${type}`,
        message: 'noi dung',
        entityType: 'PRODUCTION_INVOICE',
        entityId: '1',
        dedupeKey: `${tag}:${type}:${notificationIds.length}`,
        recipients: { create: recipients.map((r) => ({ userId: ids[r] })) },
      },
    });
    notificationIds.push(n.id);
    return n.id;
  };
  const rows = (id: string) =>
    prisma.notificationRecipient.findMany({ where: { notificationId: id } });
  const openCount = async (id: string) =>
    (await rows(id)).filter((r) => r.resolvedAt === null).length;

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

    // Vai riêng của lần chạy, chỉ có quyền NOTIFICATION:VIEW (đúng quyền route `:id/read`).
    await prisma.permission.createMany({
      data: [{ module: PERMISSION_MODULES.NOTIFICATION, action: PermissionAction.VIEW }],
      skipDuplicates: true,
    });
    const perm = await prisma.permission.findUniqueOrThrow({
      where: {
        module_action: {
          module: PERMISSION_MODULES.NOTIFICATION,
          action: PermissionAction.VIEW,
        },
      },
    });
    const role = await prisma.role.create({ data: { name: `${tag}-role`, description: 'tbdt' } });
    roleId = role.id;
    await prisma.rolePermission.create({ data: { roleId, permissionId: perm.id } });

    for (const who of ['r1', 'r2', 'out'] as const) {
      const u = await prisma.user.create({
        data: {
          username: `${tag}-${who}`,
          password: await argon2.hash(password),
          firstName: 'TBDT',
          lastName: who,
          roles: { create: [{ roleId }] },
        },
      });
      ids[who] = u.id;
      userIds.push(u.id);
      const res = await request(server())
        .post('/api/v1/auth/login')
        .send({ username: `${tag}-${who}`, password })
        .expect(200);
      tokens[who] = (res.body as ApiEnvelope<{ accessToken: string }>).data.accessToken;
    }
  }, 120_000);

  afterAll(async () => {
    if (prisma) {
      await prisma.notification.deleteMany({ where: { id: { in: notificationIds } } });
      if (userIds.length > 0) {
        await prisma.auditLog.deleteMany({ where: { userId: { in: userIds } } });
        await prisma.$executeRaw`DELETE FROM "user_roles" WHERE "userId" = ANY(${userIds}::text[])`;
        await prisma.$executeRaw`DELETE FROM "users" WHERE "id" = ANY(${userIds}::text[])`;
      }
      if (roleId) await purgeRoleRows(prisma, [roleId]);
    }
    if (app) await app.close();
  }, 120_000);

  it('người nhận: 200, isResolved=true, đóng cho MỌI người nhận; gọi lại lần 2 vẫn 200', async () => {
    const id = await mkNotif('PURCHASE_ORDER_QTY_RESET', ['r1', 'r2']);
    const res = await post('r1', `/api/v1/notifications/${id}/resolve`).expect(200);
    const dto = (res.body as ApiEnvelope<ResolvedDto>).data;
    expect(dto.id).toBe(id);
    expect(dto.isResolved).toBe(true);
    expect(await openCount(id)).toBe(0);

    const again = await post('r1', `/api/v1/notifications/${id}/resolve`).expect(200);
    expect((again.body as ApiEnvelope<ResolvedDto>).data.isResolved).toBe(true);
    // Người nhận kia thấy dòng của mình đã đóng và cũng gọi được.
    const other = await post('r2', `/api/v1/notifications/${id}/resolve`).expect(200);
    expect((other.body as ApiEnvelope<ResolvedDto>).data.isResolved).toBe(true);
  });

  it.each([
    'PURCHASE_DEMAND_DROPPED',
    'PURCHASE_RECEIVE_WAREHOUSE_CHANGED',
    'PO_CANCEL_REPLAN_KEPT',
  ])('%s: 200 và đóng', async (type) => {
    const id = await mkNotif(type, ['r1', 'r2']);
    await post('r2', `/api/v1/notifications/${id}/resolve`).expect(200);
    expect(await openCount(id)).toBe(0);
  });

  it('loại khác: 400 đúng câu, DB không đổi', async () => {
    const id = await mkNotif('PURCHASE_PROPOSAL_CREATED', ['r1', 'r2']);
    const res = await post('r1', `/api/v1/notifications/${id}/resolve`).expect(400);
    expect(JSON.stringify(res.body)).toContain(MSG_NOT_MANUAL);
    expect(await openCount(id)).toBe(2);
  });

  it('không phải người nhận: 404 đúng câu, DB không đổi', async () => {
    const id = await mkNotif('PURCHASE_ORDER_QTY_RESET', ['r1', 'r2']);
    const res = await post('out', `/api/v1/notifications/${id}/resolve`).expect(404);
    expect(JSON.stringify(res.body)).toContain(MSG_NOT_FOUND);
    expect(await openCount(id)).toBe(2);
  });

  it('id không tồn tại: 404 đúng câu', async () => {
    const res = await post('r1', `/api/v1/notifications/${randomUUID()}/resolve`).expect(404);
    expect(JSON.stringify(res.body)).toContain(MSG_NOT_FOUND);
  });

  it('chưa đăng nhập: 401, DB không đổi', async () => {
    const id = await mkNotif('PURCHASE_ORDER_QTY_RESET', ['r1']);
    await post(null, `/api/v1/notifications/${id}/resolve`).expect(401);
    expect(await openCount(id)).toBe(1);
  });

  it('GET /notifications: manualResolvable true khi 4 loại còn mở, false khi đã đóng hoặc loại khác', async () => {
    const open = await mkNotif('PURCHASE_DEMAND_DROPPED', ['r1']);
    const closed = await mkNotif('PO_CANCEL_REPLAN_KEPT', ['r1']);
    const other = await mkNotif('PURCHASE_PROPOSAL_CREATED', ['r1']);
    await post('r1', `/api/v1/notifications/${closed}/resolve`).expect(200);

    const res = await request(server())
      .get('/api/v1/notifications?limit=50')
      .set('Authorization', `Bearer ${tokens.r1}`)
      .expect(200);
    const list = (res.body as ApiEnvelope<{ data: ListItem[] }>).data.data;
    const byId = (id: string) => list.find((d) => d.id === id);
    expect(byId(open)?.manualResolvable).toBe(true);
    expect(byId(closed)?.manualResolvable).toBe(false);
    expect(byId(other)?.manualResolvable).toBe(false);
  });
});
