import { randomInt, randomUUID } from 'crypto';
import { INestApplication, ValidationPipe, VersioningType } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as argon2 from 'argon2';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { PERMISSION_MODULES } from '../../src/common/constants/permission-modules.constant';
import {
  ModuleGrant,
  ROLE_GRANTS,
  UNIVERSAL_BUSINESS_GRANTS,
} from '../../src/common/constants/role-permissions.constant';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../src/common/constants/roles.constant';
import { validationExceptionFactory } from '../../src/common/pipes/validation-exception.factory';
import {
  BomRevisionStatus,
  MfgRole,
  MfgStage,
  PermissionAction,
  ProductionOrderFloorStage,
  WarehouseKind,
} from '../../src/generated/prisma/client';
import { LiveAuthService } from '../../src/modules/auth/live-auth.service';
import { NotificationsService } from '../../src/modules/notifications/notifications.service';
import { StockLedgerService } from '../../src/modules/stock/stock-ledger.service';
import { PRISMA_SERVICE, PrismaServiceType } from '../../src/prisma/prisma.service';
import { RealtimeService } from '../../src/realtime/realtime.service';
import { ApiEnvelope } from '../api-envelope.type';
import { P1World, ensureRoleRow, purgeRoleRows } from './p1-kcs.fixture';

/**
 * Dữ liệu + khung HTTP chung cho test tích hợp / API "thủ kho thành phẩm nhập thay công nhân chuyền kiểm / đóng gói, ghi tên" và
 * "bỏ quét QR của công nhân" (09/12/2026, kế hoạch QA mục 3.1).
 *
 * App Nest THẬT (AppModule) dựng GIỐNG `main.ts`: ValidationPipe whitelist + forbidNonWhitelisted + transform +
 * enableImplicitConversion + câu lỗi tiếng Việt (validationExceptionFactory), tiền tố `api`, version 1. Vai tạo theo hằng số
 * ROLE_GRANTS thật; mật khẩu thử sinh ngẫu nhiên lúc chạy, không ghi ở đâu. Không import hằng / DTO MỚI từ `src` để chạy được trên
 * bản nền: câu lỗi của hợp đồng gom ở `MSG` bên dưới.
 */
export const MSG = {
  chooseWorker: 'Chọn công nhân đã làm',
  needFgWarehouse: 'Chọn kho thành phẩm cho công nhân chuyền kiểm / đóng gói',
  passwordMin8: 'Mật khẩu tối thiểu 8 ký tự',
  noPasswordYet: 'Tài khoản chưa có mật khẩu - báo QLSX đặt mật khẩu',
  steelReceiveMoved: 'Nhận sắt đã chuyển sang người thống kê làm ở mục Nhập sản lượng',
  keeperOnly: 'Chỉ thủ kho của',
  noWarehouse: 'chưa chọn kho thành phẩm',
} as const;

export type Method = 'get' | 'post' | 'patch' | 'delete';

export interface FgWh {
  id: bigint;
  code: string;
  name: string;
}

export interface UserSpec {
  role: string;
  mfg?: MfgRole | null;
  scope?: string | null;
  scopes?: string[];
  /** Gắn xưởng mặc định của world (PA). */
  ws?: boolean;
  /** Gắn xưởng khác (ưu tiên hơn `ws`). */
  workshopId?: bigint;
  stats?: MfgStage[];
  inactive?: boolean;
  pinPending?: boolean;
  /** Mật khẩu 6 số (tài khoản công nhân cũ có PIN) thay vì mật khẩu chung. */
  pin6?: boolean;
  /** Không đăng nhập sẵn. */
  noLogin?: boolean;
}

export interface Lenh {
  piId: bigint;
  itemId: bigint;
  orderId: bigint;
  qty: number;
}

export interface NewLenhOpts {
  qty?: number;
  warehouseCode?: string | null;
  /** Số mảnh đã nhập đan về = "Hiện có" của M1 / M2. */
  m1?: number;
  m2?: number;
  floorStage?: ProductionOrderFloorStage;
}

export type CkdgWho =
  | 'admin'
  | 'qlsx'
  | 'boss'
  | 'khsx'
  | 'tk1'
  | 'tk2'
  | 'tk12'
  | 'ckA'
  | 'ckB'
  | 'ckC' // đã khoá
  | 'ckD' // kho TP2
  | 'ckOff' // gắn kho TP đã ngừng
  | 'dgA'
  | 'dgB'
  | 'dgD' // kho TP2
  | 'dgLech' // còn phoi-son-han
  | 'p1' // Phôi PA
  | 'hCu' // Hàn PA, PIN 6 số
  | 'sCho'; // Sơn PA, chờ đặt mật khẩu

export interface CkdgCtx {
  app: INestApplication;
  prisma: PrismaServiceType;
  w: P1World;
  liveAuth: LiveAuthService;
  notifications: NotificationsService;
  /** Spy `emit` (mặc định trả rỗng, không ghi DB); `realEmit` thì chạy thật. */
  emitSpy: jest.SpyInstance;
  /** Các lần gọi `notifications.emit` từ lúc dựng / lần `emitSpy.mockClear()` gần nhất: loại tin + tham số. */
  emitted: () => Array<{ type: string; arg: Record<string, unknown> }>;
  password: string;
  pin6: string;
  tag: string;
  wh: { tp1: FgWh; tp2: FgWh; tpOff: FgWh; phoi: FgWh };
  pieces: { m1: bigint; m2: bigint };
  ids: Record<string, string>;
  tokens: Record<string, string>;
  refreshTokens: Record<string, string>;
  usernameOf: (who: string) => string;
  nameOf: (who: string) => string;
  addUser: (who: string, spec: UserSpec) => Promise<string>;
  login: (who: string) => Promise<void>;
  loginRaw: (
    username: string,
    password: string,
  ) => Promise<{ status: number; body: unknown; accessToken?: string; refreshToken?: string }>;
  call: (
    who: string,
    method: Method,
    path: string,
    body?: object,
    headers?: Record<string, string>,
  ) => request.Test;
  newLenh: (opts?: NewLenhOpts) => Promise<Lenh>;
  /** Bật / tắt công tắc kho TP bằng prisma (route Admin thử ở F2). */
  setWh: (wh: FgWh, enabled: boolean) => Promise<void>;
  /** Số dòng sổ chuyền kiểm / đóng gói của 1 SKU (đối chiếu "không ghi dòng nào"). */
  counts: (
    itemId: bigint,
  ) => Promise<{ checks: number; packs: number; checkedQty: number; packedQty: number }>;
  /** Thêm việc dọn (chạy TRƯỚC khi xoá lệnh / người dùng). */
  onCleanup: (fn: () => Promise<void>) => void;
  trackUser: (id: string) => void;
  cleanup: () => Promise<void>;
}

export const dataOf = <T>(res: request.Response): T => (res.body as ApiEnvelope<T>).data;
export const bodyText = (res: request.Response): string => JSON.stringify(res.body);

/** Thông điệp lỗi của 1 response (chuỗi hoặc mảng). */
export function messageOf(res: request.Response): string {
  const m = (res.body as { message?: string | string[] }).message;
  return Array.isArray(m) ? m.join(' | ') : (m ?? bodyText(res));
}

/** Quyền (module:action) mà hằng số cấp cho 1 vai - cùng cách seed.ts dựng. */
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

export async function createCkdgCtx(
  tag: string,
  opts: { realEmit?: boolean } = {},
): Promise<CkdgCtx> {
  process.env.SEGMENT_STOCK_ENABLED = 'false';
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(RealtimeService)
    .useValue({
      publishEntityChanged: jest.fn(),
      publishNotificationCreated: jest.fn(),
      publishNotificationChanged: jest.fn(),
    })
    .compile();
  const app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI });
  // Y HỆT src/main.ts: tham số lạ bị từ chối, câu lỗi tiếng Việt.
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
      exceptionFactory: validationExceptionFactory,
    }),
  );
  await app.init();
  // Lắng nghe sẵn (cổng tự chọn): supertest không tự mở / đóng máy chủ giữa các lời gọi chạy đồng thời.
  await app.listen(0);
  const prisma: PrismaServiceType = app.get(PRISMA_SERVICE);
  const liveAuth = app.get(LiveAuthService);
  const notifications = app.get(NotificationsService);
  const emitSpy = jest.spyOn(notifications, 'emit');
  if (!opts.realEmit) emitSpy.mockResolvedValue(undefined);

  await prisma.permission.createMany({
    data: Object.values(PERMISSION_MODULES).flatMap((module) =>
      Object.values(PermissionAction).map((action) => ({ module, action })),
    ),
    skipDuplicates: true,
  });

  const sfx = `${tag}-${Date.now()}`;
  const w = new P1World({ prisma, ledger: app.get(StockLedgerService) }, sfx);
  await w.init();

  const password = `Pw-${randomUUID()}`;
  const pin6 = String(randomInt(100000, 999999));
  const server = () => app.getHttpServer() as Parameters<typeof request>[0];
  const createdRoleIds: string[] = [];
  const addedLinks: Array<{ roleId: string; permissionId: string }> = [];
  const extraUserIds: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];
  const ids: Record<string, string> = {};
  const names: Record<string, string> = {};
  const usernames: Record<string, string> = {};
  const tokens: Record<string, string> = {};
  const refreshTokens: Record<string, string> = {};

  // ---- kho ----
  const mkWh = async (t: string, extra: { isActive?: boolean } = {}): Promise<FgWh> => {
    const row = await prisma.warehouse.create({
      data: {
        code: w.code(`TP${t}`),
        name: `Kho TP ${t} ${sfx}`,
        kind: WarehouseKind.THANH_PHAM,
        ...extra,
      },
      select: { id: true, code: true, name: true },
    });
    w.ids.warehouses.push(row.id);
    return row;
  };
  const wh = {
    tp1: await mkWh('1'),
    tp2: await mkWh('2'),
    tpOff: await mkWh('OFF', { isActive: false }),
    phoi: {
      id: w.ws.phoiWhId,
      code: w.ws.phoiWhCode,
      name: `Kho Phoi A`,
    },
  };

  // ---- định mức: 2 mảnh đan, 1 / bộ; "Hiện có" = Σ nhập đan về ----
  const rev = (
    await prisma.bomRevision.create({
      data: { mfgProductId: w.mfgProductId, revNo: 91, status: BomRevisionStatus.DRAFT },
    })
  ).id;
  w.extraBomRevisionIds.push(rev);
  const mkPiece = async (t: string, no: number): Promise<bigint> => {
    const pc = await prisma.piece.create({
      data: {
        mfgProductId: w.mfgProductId,
        code: w.code(t),
        groupNumber: 1,
        pieceNumber: 910 + no,
        name: `Manh ${t} ${sfx}`,
      },
    });
    w.ids.pieces.push(pc.id);
    await prisma.bomPiece.create({
      data: { bomRevisionId: rev, pieceId: pc.id, qtyPerUnit: 1, needsHan: false, isWoven: true },
    });
    return pc.id;
  };
  const pieces = { m1: await mkPiece('M1', 1), m2: await mkPiece('M2', 2) };
  const weavingPointId = (
    await prisma.weavingPoint.create({ data: { code: w.code('DAN'), fullName: 'Diem dan' } })
  ).id;

  // ---- vai + người dùng ----
  const ensureRole = async (name: string): Promise<string> => {
    const { id, created } = await ensureRoleRow(prisma, name);
    if (created) createdRoleIds.push(id);
    // Vai có sẵn trong DB test có thể thiếu quyền (lỗi đã gặp 08/12): bù theo hằng số, nhớ để gỡ.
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
  };

  const hash = await argon2.hash(password);
  const hashPin = await argon2.hash(pin6);

  const loginRaw: CkdgCtx['loginRaw'] = async (username, pw) => {
    const res = await request(server()).post('/api/v1/auth/login').send({ username, password: pw });
    const data = (res.body as ApiEnvelope<{ accessToken: string; refreshToken: string }>).data;
    return {
      status: res.status,
      body: res.body,
      accessToken: data?.accessToken,
      refreshToken: data?.refreshToken,
    };
  };

  const login: CkdgCtx['login'] = async (who) => {
    const r = await loginRaw(usernames[who], who === 'hCu' ? pin6 : password);
    if (r.status !== 200 || !r.accessToken) {
      throw new Error(`Đăng nhập thử thất bại (${who}): ${r.status}`);
    }
    tokens[who] = r.accessToken;
    refreshTokens[who] = r.refreshToken ?? '';
  };

  const addUser: CkdgCtx['addUser'] = async (who, s) => {
    const roleId = await ensureRole(s.role);
    const username = `ckdg-${who.toLowerCase()}-${sfx}`;
    const first = `${who}x${randomUUID().slice(0, 4)}`;
    const u = await prisma.user.create({
      data: {
        username,
        password: s.pin6 ? hashPin : hash,
        firstName: first,
        lastName: 'CKDG',
        mfgRole: s.mfg ?? null,
        warehouseScope: s.scope ?? null,
        warehouseScopes: s.scopes ?? [],
        statsStages: s.stats ?? [],
        isActive: !s.inactive,
        pinPending: s.pinPending === true,
        ...(s.workshopId ? { workshopId: s.workshopId } : s.ws ? { workshopId: w.ws.id } : {}),
        roles: { create: [{ roleId }] },
      },
    });
    extraUserIds.push(u.id);
    ids[who] = u.id;
    usernames[who] = username;
    names[who] = `CKDG ${first}`;
    if (!s.inactive && !s.pinPending && !s.noLogin) await login(who);
    return u.id;
  };

  const FLOOR = BUSINESS_ROLES.FLOOR_WORKER;
  const STAFF = BUSINESS_ROLES.WAREHOUSE_STAFF;
  const specs: Record<CkdgWho, UserSpec> = {
    admin: { role: DEFAULT_ROLES.ADMIN },
    qlsx: { role: BUSINESS_ROLES.PRODUCTION_MANAGER, mfg: MfgRole.PRODUCTION_MANAGER, ws: true },
    boss: { role: BUSINESS_ROLES.BOSS },
    khsx: { role: BUSINESS_ROLES.PRODUCTION_PLANNER },
    tk1: { role: STAFF, scope: wh.tp1.code },
    tk2: { role: STAFF, scope: wh.tp2.code },
    tk12: { role: STAFF, scope: wh.tp2.code, scopes: [wh.tp1.code, wh.tp2.code] },
    ckA: { role: FLOOR, mfg: MfgRole.CHUYEN_KIEM, scope: wh.tp1.code, ws: true },
    ckB: { role: FLOOR, mfg: MfgRole.CHUYEN_KIEM, scope: wh.tp1.code, ws: true },
    ckC: { role: FLOOR, mfg: MfgRole.CHUYEN_KIEM, scope: wh.tp1.code, ws: true, inactive: true },
    ckD: { role: FLOOR, mfg: MfgRole.CHUYEN_KIEM, scope: wh.tp2.code, ws: true },
    ckOff: { role: FLOOR, mfg: MfgRole.CHUYEN_KIEM, scope: wh.tpOff.code, ws: true },
    dgA: { role: FLOOR, mfg: MfgRole.DONG_GOI, scope: wh.tp1.code, ws: true },
    dgB: { role: FLOOR, mfg: MfgRole.DONG_GOI, scope: wh.tp1.code, ws: true },
    dgD: { role: FLOOR, mfg: MfgRole.DONG_GOI, scope: wh.tp2.code, ws: true },
    dgLech: { role: FLOOR, mfg: MfgRole.DONG_GOI, scope: 'phoi-son-han', ws: true },
    p1: { role: FLOOR, mfg: MfgRole.PHOI, scope: 'phoi-son-han', ws: true },
    hCu: { role: FLOOR, mfg: MfgRole.HAN, scope: 'phoi-son-han', ws: true, pin6: true },
    sCho: { role: FLOOR, mfg: MfgRole.SON, scope: 'phoi-son-han', ws: true, pinPending: true },
  };
  for (const who of Object.keys(specs) as CkdgWho[]) await addUser(who, specs[who]);

  const call: CkdgCtx['call'] = (who, method, path, body, headers) => {
    const req = request(server())[method](`/api/v1${path}`);
    req.set('Authorization', `Bearer ${tokens[who]}`);
    for (const [k, v] of Object.entries(headers ?? {})) req.set(k, v);
    return body ? req.send(body) : req;
  };

  // ---- lệnh ----
  const newLenh: CkdgCtx['newLenh'] = async (o = {}) => {
    const qty = o.qty ?? 20;
    const world = await w.newInvoice({
      quantities: [qty],
      bomRevisionIds: [rev],
      floorStage: o.floorStage,
    });
    const itemId = world.itemIds[0];
    const orderId = world.orderIds[0];
    if (o.warehouseCode !== null) {
      await prisma.productionInvoiceItem.update({
        where: { id: itemId },
        data: { warehouseCode: o.warehouseCode ?? wh.tp1.code },
      });
    }
    for (const r of [
      { pieceId: pieces.m1, qty: o.m1 ?? 10 },
      { pieceId: pieces.m2, qty: o.m2 ?? 10 },
    ].filter((x) => x.qty > 0)) {
      await prisma.weavingReceipt.create({
        data: {
          productionOrderId: orderId,
          pieceId: r.pieceId,
          weavingPointId,
          qty: r.qty,
          receivedById: ids.admin,
        },
      });
    }
    return { piId: world.piId, itemId, orderId, qty };
  };

  const setWh: CkdgCtx['setWh'] = async (target, enabled) => {
    await prisma.warehouse.update({
      where: { id: target.id },
      data: { statsEntryEnabled: enabled },
    });
  };

  const counts: CkdgCtx['counts'] = async (itemId) => {
    const where = { productionInvoiceItemId: itemId };
    const [c, p] = await Promise.all([
      prisma.transferCheckResult.aggregate({ where, _count: true, _sum: { checkedQty: true } }),
      prisma.packagingRecord.aggregate({ where, _count: true, _sum: { boxesPacked: true } }),
    ]);
    return {
      checks: c._count,
      packs: p._count,
      checkedQty: c._sum.checkedQty ?? 0,
      packedQty: p._sum.boxesPacked ?? 0,
    };
  };

  const cleanup = async (): Promise<void> => {
    for (const fn of cleanups.reverse()) await fn().catch(() => undefined);
    const mineUsers = [...extraUserIds];
    const items = { in: w.ids.items };
    const reports = await prisma.packingReport.findMany({
      where: { productionInvoiceItemId: items },
      select: { id: true },
    });
    const reportIds = reports.map((r) => r.id.toString());
    const whIds = w.ids.warehouses.map((x) => x.toString());
    await prisma.notification.deleteMany({
      where: {
        OR: [
          { entityId: { in: reportIds } },
          { actorId: { in: mineUsers } },
          { recipients: { some: { userId: { in: mineUsers } } } },
        ],
      },
    });
    await prisma.auditLog.deleteMany({
      where: {
        OR: [
          { userId: { in: mineUsers } },
          { tableName: 'PackingReport', recordId: { in: reportIds } },
          { tableName: 'Warehouse', recordId: { in: whIds } },
        ],
      },
    });
    await prisma.packingReport.deleteMany({ where: { productionInvoiceItemId: items } });
    await prisma.packagingRecord.deleteMany({ where: { productionInvoiceItemId: items } });
    await prisma.transferCheckBatch.deleteMany({ where: { productionInvoiceItemId: items } });
    await prisma.transferCheckDefect.deleteMany({
      where: { transferCheckResult: { productionInvoiceItemId: items } },
    });
    await prisma.transferCheckResult.deleteMany({ where: { productionInvoiceItemId: items } });
    // Dòng sổ ghi tên người dùng test ở nơi khác (khoá ngoại Restrict): xoá nốt theo người.
    await prisma.$executeRaw`DELETE FROM "transfer_check_results" WHERE "workerId" = ANY(${mineUsers}::text[])`;
    await prisma.$executeRaw`DELETE FROM "packaging_records" WHERE "workerId" = ANY(${mineUsers}::text[])`;
    await prisma.weavingReceipt.deleteMany({ where: { productionOrderId: { in: w.ids.orders } } });
    await prisma.$executeRaw`DELETE FROM "weaving_points" WHERE "id" = ${weavingPointId}`;
    for (const l of addedLinks) {
      await prisma.rolePermission.deleteMany({
        where: { roleId: l.roleId, permissionId: l.permissionId },
      });
    }
    // Người dùng test xoá TRƯỚC xưởng của world (khoá ngoại users.workshopId); mọi dòng tham chiếu họ đã xoá ở trên / ở onCleanup.
    if (mineUsers.length > 0) {
      await prisma.$executeRaw`DELETE FROM "user_roles" WHERE "userId" = ANY(${mineUsers}::text[])`;
      await prisma.$executeRaw`DELETE FROM "users" WHERE "id" = ANY(${mineUsers}::text[])`;
    }
    await w.cleanup();
    if (createdRoleIds.length > 0) await purgeRoleRows(prisma, createdRoleIds);
    emitSpy.mockRestore();
    await app.close();
  };

  return {
    app,
    prisma,
    w,
    liveAuth,
    notifications,
    emitSpy,
    emitted: () =>
      (emitSpy.mock.calls as unknown[][]).map((x) => ({
        type: String(x[0]),
        arg: (x[1] ?? {}) as Record<string, unknown>,
      })),
    password,
    pin6,
    tag: sfx,
    wh,
    pieces,
    ids,
    tokens,
    refreshTokens,
    usernameOf: (who) => usernames[who],
    nameOf: (who) => names[who],
    addUser,
    login,
    loginRaw,
    call,
    newLenh,
    setWh,
    counts,
    onCleanup: (fn) => cleanups.push(fn),
    trackUser: (id) => extraUserIds.push(id),
    cleanup,
  };
}
