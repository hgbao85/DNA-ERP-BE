import { INestApplication, ValidationPipe, VersioningType } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import request, { Response, Test as HttpTest } from 'supertest';
import { AppModule } from '../../src/app.module';
import { PERMISSION_MODULES } from '../../src/common/constants/permission-modules.constant';
import { ROLE_GRANTS } from '../../src/common/constants/role-permissions.constant';
import {
  BUSINESS_ROLES,
  BusinessRole,
  DEFAULT_ROLES,
} from '../../src/common/constants/roles.constant';
import { validationExceptionFactory } from '../../src/common/pipes/validation-exception.factory';
import {
  MfgStage,
  PermissionAction,
  Prisma,
  StockLedgerRefType,
  SteelSubGroup,
  WarehouseKind,
} from '../../src/generated/prisma/client';
import { StockLedgerService } from '../../src/modules/stock/stock-ledger.service';
import { CloudinaryService } from '../../src/modules/uploads/cloudinary.service';
import { PRISMA_SERVICE, PrismaServiceType } from '../../src/prisma/prisma.service';
import { RealtimeService } from '../../src/realtime/realtime.service';
import { P1World, ensureRoleRow, purgeRoleRows } from './p1-kcs.fixture';

/**
 * Đồ dùng cho `khuc-thua-kho-phoi.integration.spec.ts`: app Nest thật gọi qua HTTP (ValidationPipe giống main.ts), tài khoản theo
 * vai, 2 xưởng thường A / B + 1 xưởng gia công ngoài C (mỗi xưởng 1 kho Phôi), các loại sắt đúng / sai nhóm.
 */

interface UserSpec {
  role: string;
  ws?: 'A' | 'B';
  stages?: MfgStage[];
  /** Kho đang gắn (User.warehouseScope). */
  scope?: 'phoiA' | 'phoiB' | 'hanA' | 'vat-tu-tp';
}

const STAFF = BUSINESS_ROLES.WAREHOUSE_STAFF;
const PHOI = BUSINESS_ROLES.PHOI_STAFF;

const USER_SPECS = {
  admin: { role: DEFAULT_ROLES.ADMIN },
  keeperA: { role: STAFF, scope: 'phoiA' },
  keeperB: { role: STAFF, scope: 'phoiB' },
  keeperOther: { role: STAFF, scope: 'vat-tu-tp' },
  keeperHan: { role: STAFF, scope: 'hanA' },
  /** Gắn kho Phôi A nhưng vai không có STOCK:UPDATE, không phải thống kê. */
  viewerA: { role: PHOI, scope: 'phoiA' },
  statsA: { role: PHOI, ws: 'A', stages: [MfgStage.PHOI] },
  statsB: { role: PHOI, ws: 'B', stages: [MfgStage.PHOI] },
  statsFree: { role: PHOI, stages: [MfgStage.PHOI] },
  /** Không gắn xưởng nhưng đang gắn kho Phôi A. */
  statsScopeOnly: { role: PHOI, scope: 'phoiA', stages: [MfgStage.PHOI] },
  statsHan: { role: STAFF, ws: 'A', stages: [MfgStage.HAN] },
  /** Thống kê nhiều tổ (có Phôi) nhưng vai là tổ Hàn - vai này không có STOCK:VIEW. */
  statsHanRole: {
    role: BUSINESS_ROLES.HAN_STAFF,
    ws: 'A',
    stages: [MfgStage.HAN, MfgStage.PHOI],
  },
  worker: { role: BUSINESS_ROLES.FLOOR_WORKER, ws: 'A', stages: [MfgStage.PHOI] },
  khsx: { role: BUSINESS_ROLES.PRODUCTION_PLANNER },
  qlsx: { role: BUSINESS_ROLES.PRODUCTION_MANAGER },
  boss: { role: BUSINESS_ROLES.BOSS },
} satisfies Record<string, UserSpec>;

export type Who = keyof typeof USER_SPECS;

function grantsOf(role: string): { module: string; action: PermissionAction }[] {
  const all = Object.values(PermissionAction);
  const modules = Object.values(PERMISSION_MODULES);
  if (role === DEFAULT_ROLES.ADMIN || role === BUSINESS_ROLES.BOSS) {
    const actions =
      role === DEFAULT_ROLES.ADMIN ? all : [PermissionAction.VIEW, PermissionAction.APPROVE];
    return modules.flatMap((module) => actions.map((action) => ({ module, action })));
  }
  return (ROLE_GRANTS[role as BusinessRole] ?? []).flatMap((g) =>
    (g.actions === 'ALL' ? all : g.actions).map((action) => ({ module: g.module, action })),
  );
}

export interface OffcutLine {
  materialId: string;
  stockLengthMm: number;
  barCount: number;
}

export interface ListBody {
  editableWarehouses: { id: string; code: string; name: string }[];
  steels: { id: string; label: string }[];
  rows: {
    warehouseId: string;
    warehouseCode: string;
    warehouseName: string;
    materialId: string;
    label: string;
    stockLengthMm: number;
    qty: number;
    heldQty: number;
    canCount: boolean;
  }[];
}

export interface CountBody {
  warehouseId: string;
  materialId: string;
  stockLengthMm: number;
  countedBarCount: number;
  expectedBarCount: number;
  note: string;
}

export const dataOf = <T>(res: Response): T => (res.body as { data: T }).data;
export const messageOf = (res: Response): string => {
  const m = (res.body as { message?: unknown }).message;
  return Array.isArray(m) ? m.join(' | ') : typeof m === 'string' ? m : JSON.stringify(res.body);
};
export const errorNameOf = (res: Response): string => (res.body as { error?: string }).error ?? '';

export async function createOffcutCtx() {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(RealtimeService)
    .useValue({
      publishEntityChanged: jest.fn(),
      publishNotificationCreated: jest.fn(),
      publishNotificationChanged: jest.fn(),
    })
    .overrideProvider(CloudinaryService)
    .useValue({})
    .compile();
  const app: INestApplication = moduleRef.createNestApplication();
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
      exceptionFactory: validationExceptionFactory,
    }),
  );
  await app.listen(0);
  const prisma: PrismaServiceType = app.get(PRISMA_SERVICE);
  const ledger = app.get(StockLedgerService, { strict: false });
  const realtime = app.get(RealtimeService, { strict: false });
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const publish = realtime.publishEntityChanged as jest.Mock;
  const sfx = `kt-${Date.now()}`;
  const w = new P1World({ prisma, ledger }, sfx);

  // ---- cấu hình: cây chuẩn 6000, trả lại khi dọn ----
  const oldConfig = await prisma.systemConfig.findUnique({ where: { id: 1 } });
  if (!oldConfig) {
    await prisma.systemConfig.create({ data: { id: 1, companyName: `Cong ty ${sfx}` } });
  }
  await prisma.systemConfig.update({ where: { id: 1 }, data: { solverStockLengths: [6000] } });

  await w.init();
  const wa = w.ws;
  const wb = await w.makeWorkshop('B');
  const wc = await w.makeWorkshop('C');
  await prisma.workshop.update({ where: { id: wc.id }, data: { isOutsourced: true } });
  // Mã kho theo họ 'phoi-son-han-...' như bản thật, để phạm vi đọc của thủ kho giống thật.
  for (const [tag, ws] of [
    ['a', wa],
    ['b', wb],
    ['c', wc],
  ] as const) {
    const code = `phoi-son-han-${tag}-${sfx}`;
    await prisma.warehouse.update({ where: { id: ws.phoiWhId }, data: { code } });
    ws.phoiWhCode = code;
  }

  let adjustWh = await prisma.warehouse.findUnique({ where: { code: 'OPENING_BALANCE' } });
  const createdAdjustWh = !adjustWh;
  adjustWh ??= await prisma.warehouse.create({
    data: { code: 'OPENING_BALANCE', name: 'Can doi ton kho', isVirtual: true },
  });

  // ---- vật tư ----
  const oldGroup = await prisma.materialGroup.findUnique({ where: { systemKey: 'STEEL_BAR' } });
  const steelGroup =
    oldGroup ??
    (await prisma.materialGroup.create({
      data: { name: w.code('KT-Sat'), systemKey: 'STEEL_BAR', codePrefix: 'SAT' },
    }));

  const material = async (
    name: string,
    extra: Partial<Prisma.MaterialUncheckedCreateInput> = {},
  ): Promise<bigint> => {
    const m = await prisma.material.create({
      data: {
        code: w.code('KTVT'),
        name,
        unit: 'cay',
        warehouseId: wa.phoiWhId,
        materialGroupId: steelGroup.id,
        steelSubGroup: SteelSubGroup.SOFTWARE,
        ...extra,
      },
    });
    w.ids.materials.push(m.id);
    return m.id;
  };
  const steel = {
    v15: await material(`V15 ${sfx}`, { spec: '15x15' }),
    h25: await material(`H25 ${sfx}`),
    /** Nhóm con để trống = sắt phần mềm. */
    nullSub: await material(`Trong nhom con ${sfx}`, { steelSubGroup: null }),
    selfCalc: await material(`Sat la ${sfx}`, { steelSubGroup: SteelSubGroup.SELF_CALC }),
    notSteel: await material(`Vat tu khac ${sfx}`, {
      materialGroupId: null,
      steelSubGroup: null,
    }),
    inactive: await material(`Ngung dung ${sfx}`, { isActive: false }),
    deleted: await material(`Da xoa ${sfx}`, { deletedAt: new Date() }),
    /** Sắt phần mềm nhưng kho mặc định không phải kho Phôi. */
    outKho: await material(`Sat kho khac ${sfx}`, { warehouseId: w.outWhId }),
  };

  // ---- tài khoản ----
  const createdPerms = await prisma.permission.createManyAndReturn({
    data: Object.values(PERMISSION_MODULES).flatMap((module) =>
      Object.values(PermissionAction).map((action) => ({ module, action })),
    ),
    skipDuplicates: true,
  });
  const createdRoles: string[] = [];
  const roleIds = new Map<string, string>();
  const roleId = async (name: string): Promise<string> => {
    const known = roleIds.get(name);
    if (known) return known;
    const { id, created } = await ensureRoleRow(prisma, name);
    if (created) createdRoles.push(id);
    for (const g of grantsOf(name)) {
      const perm = await prisma.permission.findUnique({
        where: { module_action: { module: g.module, action: g.action } },
      });
      if (perm) {
        await prisma.rolePermission.createMany({
          data: [{ roleId: id, permissionId: perm.id }],
          skipDuplicates: true,
        });
      }
    }
    roleIds.set(name, id);
    return id;
  };

  const scopeCodes = {
    phoiA: wa.phoiWhCode,
    phoiB: wb.phoiWhCode,
    hanA: wa.hanWhCode,
    'vat-tu-tp': 'vat-tu-tp',
  };
  const server = () => app.getHttpServer() as Parameters<typeof request>[0];
  const password = `Pw-${randomUUID()}`;
  const hash = await argon2.hash(password);
  const users = {} as Record<Who, string>;
  const tokens = {} as Record<Who, string>;
  for (const who of Object.keys(USER_SPECS) as Who[]) {
    const s: UserSpec = USER_SPECS[who];
    const username = `kt-${who}-${sfx}`;
    const u = await prisma.user.create({
      data: {
        username,
        password: hash,
        firstName: who,
        lastName: 'KT',
        statsStages: s.stages ?? [],
        warehouseScope: s.scope ? scopeCodes[s.scope] : null,
        ...(s.ws ? { workshopId: s.ws === 'A' ? wa.id : wb.id } : {}),
        roles: { create: [{ roleId: await roleId(s.role) }] },
      },
    });
    users[who] = u.id;
    w.ids.users.push(u.id);
    const res = await request(server()).post('/api/v1/auth/login').send({ username, password });
    if (res.status !== 200) throw new Error(`Đăng nhập thử thất bại (${who}): ${res.status}`);
    tokens[who] = dataOf<{ accessToken: string }>(res).accessToken;
  }

  // ---- HTTP ----
  const withKey = (req: HttpTest, key: string | null) =>
    key === null ? req : req.set('Idempotency-Key', key);
  const list = (who: Who) =>
    request(server()).get('/api/v1/phoi-offcuts').set('Authorization', `Bearer ${tokens[who]}`);
  const add = (who: Who, body: unknown, key: string | null = randomUUID()) =>
    withKey(
      request(server())
        .post('/api/v1/phoi-offcuts')
        .set('Authorization', `Bearer ${tokens[who]}`)
        .send(body as object),
      key,
    );
  const count = (who: Who, body: unknown, key: string | null = randomUUID()) =>
    withKey(
      request(server())
        .post('/api/v1/phoi-offcuts/count')
        .set('Authorization', `Bearer ${tokens[who]}`)
        .send(body as object),
      key,
    );
  const anonymous = () => ({
    list: request(server()).get('/api/v1/phoi-offcuts'),
    add: request(server()).post('/api/v1/phoi-offcuts').send({}),
    count: request(server()).post('/api/v1/phoi-offcuts/count').send({}),
  });

  // ---- đọc số thật ----
  const qtyOf = async (warehouseId: bigint, materialId: bigint, stockLengthMm: number) =>
    (
      await prisma.stockQuant.findFirst({
        where: { warehouseId, materialId, stockLengthMm, spec: '' },
      })
    )?.qty.toNumber() ?? 0;
  const ledgerOf = (where: Prisma.StockLedgerWhereInput = {}) =>
    prisma.stockLedger.findMany({
      where: { materialId: { in: w.ids.materials }, ...where },
      orderBy: { id: 'asc' },
    });
  /** Ảnh chụp toàn bộ sổ + số dư của vật tư thử: dùng để khẳng định "không ghi gì". */
  const snapshot = async () => ({
    ledger: (await ledgerOf()).map((l) => l.id.toString()),
    quants: (
      await prisma.stockQuant.findMany({
        where: { materialId: { in: w.ids.materials } },
        orderBy: { id: 'asc' },
      })
    ).map((q) => `${q.warehouseId}:${q.materialId}:${q.stockLengthMm}=${q.qty.toNumber()}`),
  });
  const published = () =>
    publish.mock.calls
      .map(
        (c) => (c as [{ entity: string; entityId: unknown; action: string; actorId: string }])[0],
      )
      .filter((e) => e.entity === 'STOCK');

  // ---- dựng tồn ----
  /** Cây mua về / tồn đầu kỳ (không đi qua màn khúc thừa). */
  const openingBars = async (
    warehouseId: bigint,
    materialId: bigint,
    stockLengthMm: number,
    qty: number,
  ) => {
    await ledger.postEntry({
      fromWarehouseId: w.supplierWhId,
      toWarehouseId: warehouseId,
      materialId,
      stockLengthMm,
      qty,
      refType: StockLedgerRefType.OPENING_BALANCE,
      idempotencyKey: `kt-open-${randomUUID()}`,
    });
  };
  const hold = async (
    warehouseId: bigint,
    materialId: bigint,
    stockLengthMm: number,
    qty: number,
  ) => {
    await prisma.stockReservation.create({
      data: {
        warehouseId,
        materialId,
        stockLengthMm,
        quantity: qty,
        refType: 'CUTTING_PROPOSAL',
        refId: `kt-${randomUUID()}`,
      },
    });
  };

  const cleanup = async (): Promise<void> => {
    try {
      const { materials, users: userIds } = w.ids;
      await prisma.stockReservation.deleteMany({ where: { materialId: { in: materials } } });
      await prisma.auditLog.deleteMany({ where: { userId: { in: userIds } } });
      await w.cleanup();
      // User bị xoá mềm bởi extension: xoá cứng để DB thử không còn tài khoản rác.
      await prisma.$executeRaw`DELETE FROM "user_roles" WHERE "userId" = ANY(${userIds}::text[])`;
      await prisma.$executeRaw`DELETE FROM "refresh_tokens" WHERE "userId" = ANY(${userIds}::text[])`;
      await prisma.$executeRaw`DELETE FROM "users" WHERE "id" = ANY(${userIds}::text[])`;
      await purgeRoleRows(prisma, createdRoles);
      if (createdPerms.length > 0) {
        const ids = createdPerms.map((p) => p.id);
        await prisma.rolePermission.deleteMany({ where: { permissionId: { in: ids } } });
        await prisma.permission.deleteMany({ where: { id: { in: ids } } });
      }
      if (!oldGroup) await prisma.materialGroup.delete({ where: { id: steelGroup.id } });
      if (createdAdjustWh) {
        await prisma.stockQuant.deleteMany({ where: { warehouseId: adjustWh.id } });
        await prisma.warehouse.delete({ where: { id: adjustWh.id } });
      }
    } finally {
      if (oldConfig) {
        await prisma.systemConfig.update({
          where: { id: 1 },
          data: { solverStockLengths: oldConfig.solverStockLengths as Prisma.InputJsonValue },
        });
      } else {
        await prisma.systemConfig.deleteMany({ where: { id: 1 } });
      }
      await app.close();
    }
  };

  return {
    app,
    prisma,
    ledger,
    publish,
    published,
    w,
    wa,
    wb,
    wc,
    adjustWhId: adjustWh.id,
    steel,
    users,
    list,
    add,
    count,
    anonymous,
    qtyOf,
    ledgerOf,
    snapshot,
    openingBars,
    hold,
    cleanup,
    kindPhoi: WarehouseKind.PHOI,
  };
}

export type OffcutCtx = Awaited<ReturnType<typeof createOffcutCtx>>;
