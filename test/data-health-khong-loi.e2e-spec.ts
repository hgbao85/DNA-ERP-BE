import { randomUUID } from 'crypto';
import { INestApplication, ValidationPipe, VersioningType } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as argon2 from 'argon2';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PERMISSION_MODULES } from '../src/common/constants/permission-modules.constant';
import { DEFAULT_ROLES } from '../src/common/constants/roles.constant';
import { PermissionAction } from '../src/generated/prisma/client';
import { DATA_HEALTH_CHECKS } from '../src/modules/data-health/data-health.checks';
import { PRISMA_SERVICE, PrismaServiceType } from '../src/prisma/prisma.service';
import { RealtimeService } from '../src/realtime/realtime.service';
import { ApiEnvelope } from './api-envelope.type';
import { ensureRoleRow, purgeRoleRows } from './integration/p1-kcs.fixture';

/**
 * "Kiểm tra dữ liệu" vòng 3 (21/12/2026), CI-1: chốt chặn duy nhất ở CI cho "không phép kiểm nào lỗi". Admin gọi
 * POST /data-health/run trên DB mới tinh: chạy xong, không lỗi, đủ thẻ, mọi thẻ có số dòng là SỐ ≥ 0 (-1 = phép kiểm lỗi,
 * null = summary thiếu mã). Tự dọn: lần chạy / phát hiện / thông báo "phát hiện mới" do lần chạy này tạo (theo mốc id / giờ).
 * Mật khẩu thử sinh ngẫu nhiên lúc chạy, không ghi ở đâu.
 */
jest.setTimeout(120_000);

interface RunReport {
  lastRun: { id: string; finishedAt: string | null; error: string | null } | null;
  totalOpen: number;
  newCount: number;
  lastRunStale: boolean;
  checks: Array<{ code: string; lastCount: number | null; area: string }>;
  areas: Array<{
    code: string;
    label: string;
    kind: string;
    status: string;
    reason: string | null;
    checkCount: number;
    openCount: number;
    newCount: number;
    failedCount: number;
    notRunCount: number;
    trend: (number | null)[];
  }>;
  trendDays: string[];
  nextRunAt: string;
}

/** 14 bước của sơ đồ trạng thái, đúng thứ tự (thiết kế A3 22/12/2026, mục 1.1: Cắt sắt trước Sếp duyệt). */
const AREA_CODES_IN_ORDER = [
  'DINH_MUC',
  'DON_LENH',
  'CAT_SAT',
  'SEP_DUYET',
  'MUA_HANG',
  'TON_KHO',
  'PHIEU_KHO',
  'PHOI_HAN_SON',
  'KCS',
  'DONG_GOI_GIAO',
  'GO_SOFA',
  'PHU_TAI',
  'NGUOI_MAY',
  'VIEC_NEN',
];
const AREA_STATUSES = ['RED', 'YELLOW', 'GREEN', 'GRAY'];

describe('Kiểm tra dữ liệu: không phép kiểm nào lỗi (e2e, DB test thật)', () => {
  let app: INestApplication;
  let prisma: PrismaServiceType;
  const password = `Pw-${randomUUID()}`;
  const username = `dh3-admin-${Date.now()}`;
  let userId: string | null = null;
  let token = '';
  const createdRoleIds: string[] = [];
  let maxRunId = 0n;
  let maxFindingId = 0n;
  let t0 = new Date();

  const server = () => app.getHttpServer() as Parameters<typeof request>[0];
  const api = (method: 'get' | 'post', path: string) =>
    request(server())[method](`/api/v1${path}`).set('Authorization', `Bearer ${token}`);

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
    const { id: roleId, created } = await ensureRoleRow(prisma, DEFAULT_ROLES.ADMIN);
    if (created) {
      createdRoleIds.push(roleId);
      const perms = await prisma.permission.findMany({ select: { id: true } });
      await prisma.rolePermission.createMany({
        data: perms.map((x) => ({ roleId, permissionId: x.id })),
        skipDuplicates: true,
      });
    }
    const u = await prisma.user.create({
      data: {
        username,
        password: await argon2.hash(password),
        firstName: 'DH3',
        lastName: 'admin',
        roles: { create: [{ roleId }] },
      },
    });
    userId = u.id;
    const login = await request(server())
      .post('/api/v1/auth/login')
      .send({ username, password })
      .expect(200);
    token = (login.body as ApiEnvelope<{ accessToken: string }>).data.accessToken;

    // mốc TRƯỚC khi chạy: mọi dòng sinh ra sau mốc này là của lần chạy của test
    maxRunId = (await prisma.dataHealthRun.aggregate({ _max: { id: true } }))._max.id ?? 0n;
    maxFindingId = (await prisma.dataHealthFinding.aggregate({ _max: { id: true } }))._max.id ?? 0n;
    t0 = (await prisma.$queryRaw<{ t: Date }[]>`SELECT now() AS t`)[0].t;
  }, 120_000);

  afterAll(async () => {
    // Mỗi bước dọn bọc riêng (try/finally): 1 bước lỗi không chặn bước sau, app.close() luôn chạy.
    const errors: unknown[] = [];
    const step = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (e) {
        errors.push(e);
      }
    };
    try {
      if (prisma) {
        await step(() =>
          prisma.dataHealthFinding.deleteMany({ where: { id: { gt: maxFindingId } } }),
        );
        await step(() => prisma.dataHealthRun.deleteMany({ where: { id: { gt: maxRunId } } }));
        // thông báo "phát hiện mới" gửi Admin (người nhận xoá theo cascade)
        await step(() =>
          prisma.notification.deleteMany({
            where: { type: 'DATA_HEALTH_NEW_FINDINGS', createdAt: { gte: t0 } },
          }),
        );
        if (userId) {
          const id = userId;
          await step(() => prisma.auditLog.deleteMany({ where: { userId: id } }));
          await step(() => prisma.user.deleteMany({ where: { id } }));
          // deleteMany của PrismaService = xoá mềm: xoá cứng tài khoản test để không để rác trên DB test
          await step(
            () =>
              prisma.$executeRaw`DELETE FROM "users" WHERE "id" = ${id} AND "deletedAt" IS NOT NULL`,
          );
        }
        if (createdRoleIds.length > 0) await step(() => purgeRoleRows(prisma, createdRoleIds));
      }
    } finally {
      if (app) await app.close();
    }
    if (errors.length) throw errors[0];
  }, 120_000);

  it('CI-1: Admin POST /data-health/run -> 200, lần chạy xong không lỗi, đủ thẻ, mọi lastCount là số ≥ 0', async () => {
    const res = await api('post', '/data-health/run').expect(200);
    const report = (res.body as ApiEnvelope<RunReport>).data;

    expect(report.lastRun).not.toBeNull();
    expect(BigInt(report.lastRun?.id ?? '0')).toBeGreaterThan(maxRunId);
    expect(report.lastRun?.finishedAt).toBeTruthy();
    expect(report.lastRun?.error).toBeNull();

    expect(report.checks.map((c) => c.code).sort()).toEqual(
      DATA_HEALTH_CHECKS.map((c) => c.code).sort(),
    );
    // báo bằng danh sách mã hỏng để đọc được mã nào lỗi (-1 = phép kiểm lỗi, null = summary thiếu mã)
    const hong = report.checks
      .filter((c) => !(typeof c.lastCount === 'number' && c.lastCount >= 0))
      .map((c) => `${c.code}=${String(c.lastCount)}`);
    expect(hong).toEqual([]);

    const again = await api('get', '/data-health').expect(200);
    expect((again.body as ApiEnvelope<RunReport>).data.checks).toHaveLength(
      DATA_HEALTH_CHECKS.length,
    );
  });

  it('AC13: POST /data-health/run trả sơ đồ areas đủ 14 bước, số khớp tổng, lastRunStale = false', async () => {
    const res = await api('post', '/data-health/run').expect(200);
    const report = (res.body as ApiEnvelope<RunReport>).data;

    // đủ 14 bước, đúng thứ tự
    expect((report.areas ?? []).map((a) => a.code)).toEqual(AREA_CODES_IN_ORDER);
    // mọi phép kiểm gắn đúng 1 bước thuộc 14 mã
    const badArea = report.checks
      .filter((c) => !AREA_CODES_IN_ORDER.includes(c.area))
      .map((c) => `${c.code}=${String(c.area)}`);
    expect(badArea).toEqual([]);

    const sum = (pick: (a: RunReport['areas'][number]) => number) =>
      report.areas.reduce((s, a) => s + pick(a), 0);
    expect(sum((a) => a.openCount)).toBe(report.totalOpen);
    expect(sum((a) => a.newCount)).toBe(report.newCount);

    for (const a of report.areas) {
      expect(AREA_STATUSES).toContain(a.status);
      expect(a.checkCount).toBe(report.checks.filter((c) => c.area === a.code).length);
    }
    expect(report.lastRunStale).toBe(false);
  });

  it('B5: POST /data-health/run trả areas đúng thứ tự mới, trend 7 số khớp openCount, trendDays, nextRunAt', async () => {
    const res = await api('post', '/data-health/run').expect(200);
    const report = (res.body as ApiEnvelope<RunReport>).data;

    const codes = (report.areas ?? []).map((a) => a.code);
    expect(codes).toHaveLength(14);
    expect(codes).toEqual(AREA_CODES_IN_ORDER);
    expect(codes.indexOf('CAT_SAT')).toBe(2);
    expect(codes.indexOf('SEP_DUYET')).toBe(3);

    for (const a of report.areas) {
      if (a.checkCount > 0) {
        expect(a.trend).toHaveLength(7);
        // Từ 22/12 (góp ý review): ngày chưa có lượt kiểm xong thì null ("chưa có số"); có số thì là số nguyên >= 0.
        for (const n of a.trend) {
          if (n === null) continue;
          expect(Number.isInteger(n)).toBe(true);
          expect(n).toBeGreaterThanOrEqual(0);
        }
        expect(`${a.code}=${a.trend[6]}`).toBe(`${a.code}=${a.openCount}`);
      } else {
        expect(a.trend).toEqual([]);
      }
    }

    expect(report.trendDays).toHaveLength(7);
    for (const d of report.trendDays) expect(d).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect([...report.trendDays].sort()).toEqual(report.trendDays);

    const next = new Date(report.nextRunAt);
    expect(Number.isNaN(next.getTime())).toBe(false);
    expect(next.getTime()).toBeGreaterThan(Date.now());
  });
});
