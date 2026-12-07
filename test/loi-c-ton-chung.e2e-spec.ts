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
import { vnDayKey } from '../src/common/utils/floor-stats.util';
import {
  MfgRole,
  PermissionAction,
  ProductionOrderFloorStage,
} from '../src/generated/prisma/client';
import { QcReviewsService } from '../src/modules/qc-reviews/qc-reviews.service';
import { StockLedgerService } from '../src/modules/stock/stock-ledger.service';
import { PRISMA_SERVICE, PrismaServiceType } from '../src/prisma/prisma.service';
import { RealtimeService } from '../src/realtime/realtime.service';
import { ApiEnvelope } from './api-envelope.type';
import { LoiC, vnNoon } from './integration/loi-c.fixture';
import { P1World, ensureRoleRow, purgeRoleRows } from './integration/p1-kcs.fixture';

/**
 * Lỗi C phần 1 (07/12/2026) - quyền + contract HTTP của tồn chung chốt / pat (AppModule + supertest, DB test chung):
 *  - PATCH /material-yield-recipes/:id { sharedPool }: Admin 200 (ghi giờ bật), vai khác 403; câu 400 AC2 tiếng Việt, nêu mã SKU
 *  - POST /material-yield-recipes/shared-pool/step-batches (+ step-bundles, summary): chỉ vai Phôi; xưởng lấy từ tài khoản (khác xưởng 403,
 *    tài khoản không xưởng thiếu workshopId 400); công thức chưa bật 400; Idempotency-Key; AC15 báo -> gửi KCS -> KCS đạt -> tồn kho xưởng
 *  - POST /material-yield-recipes/shared-pool/recompute-purchase: chỉ Admin, gọi 2 lần không trùng, xưởng lỗi -> 409 nêu xưởng
 *  - GET /production-orders/:id/floor-start-check: QLSX đúng xưởng 200, QLSX xưởng khác 403, vai khác 403
 *  - GET /materials-shortage có pool / warehouseName / negativeStock; POST /issue-slips dòng SHARED sắt phi 201, sắt cây 400
 * Vai tạo THEO hằng số role-permissions.constant.ts; mật khẩu thử sinh ngẫu nhiên lúc chạy, không ghi ở đâu.
 */
const HEALTH_CODES = [
  'SHARED_POOL_NEGATIVE_STOCK',
  'PAT_TWO_KINDS',
  'SHARED_POOL_PIECE_NO_CONSUME_STAGE',
];

describe('Lỗi C: quyền + contract HTTP tồn chung chốt / pat (e2e, DB test thật)', () => {
  let app: INestApplication;
  let prisma: PrismaServiceType;
  let world: P1World;
  let L: LoiC;
  const password = `Pw-${randomUUID()}`;
  const sfx = Date.now();
  const userIds: string[] = [];
  const createdRoleIds: string[] = [];

  type Who =
    'admin' | 'phoiX' | 'phoiY' | 'phoiNone' | 'han' | 'kcs' | 'qlsxX' | 'qlsxY' | 'worker';
  const ids = {} as Record<Who, string>;
  const tokens = {} as Record<Who, string>;

  const server = () => app.getHttpServer() as Parameters<typeof request>[0];
  const text = (res: request.Response): string => JSON.stringify(res.body);
  const dataOf = <T>(res: request.Response): T => (res.body as ApiEnvelope<T>).data;

  function call(
    who: Who,
    method: 'get' | 'post' | 'patch',
    path: string,
    body?: object,
    headers: Record<string, string> = {},
  ) {
    const req = request(server())[method](`/api/v1${path}`);
    req.set('Authorization', `Bearer ${tokens[who]}`);
    for (const [k, v] of Object.entries(headers)) req.set(k, v);
    return body ? req.send(body) : req;
  }

  function grantsOf(role: string): Array<{ module: string; action: PermissionAction }> {
    const allActions = Object.values(PermissionAction);
    if (role === DEFAULT_ROLES.ADMIN) {
      return Object.values(PERMISSION_MODULES).flatMap((module) =>
        allActions.map((action) => ({ module, action })),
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

  async function ensureRole(name: string): Promise<string> {
    const { id, created } = await ensureRoleRow(prisma, name);
    if (created) createdRoleIds.push(id);
    for (const g of grantsOf(name)) {
      const perm = await prisma.permission.findUnique({
        where: { module_action: { module: g.module, action: g.action } },
      });
      if (perm && created) {
        await prisma.rolePermission.createMany({
          data: [{ roleId: id, permissionId: perm.id }],
          skipDuplicates: true,
        });
      }
    }
    return id;
  }

  async function makeUser(
    who: Who,
    roleName: string,
    mfgRole: MfgRole | null,
    workshopId?: bigint,
  ): Promise<void> {
    const roleId = await ensureRole(roleName);
    const u = await prisma.user.create({
      data: {
        username: `lc-${who}-${sfx}`,
        password: await argon2.hash(password),
        firstName: 'LC',
        lastName: who,
        mfgRole,
        warehouseScope: roleName === DEFAULT_ROLES.ADMIN ? null : 'phoi-son-han',
        ...(workshopId ? { workshopId } : {}),
        roles: { create: [{ roleId }] },
      },
    });
    ids[who] = u.id;
    userIds.push(u.id);
  }

  async function login(who: Who): Promise<void> {
    const res = await request(server())
      .post('/api/v1/auth/login')
      .send({ username: `lc-${who}-${sfx}`, password })
      .expect(200);
    tokens[who] = (res.body as ApiEnvelope<{ accessToken: string }>).data.accessToken;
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
    world = new P1World({ prisma, ledger: app.get(StockLedgerService) }, `lc-${sfx}`);
    await world.init();
    L = new LoiC(
      {
        moduleRef,
        prisma,
        ledger: app.get(StockLedgerService),
      } as unknown as ConstructorParameters<typeof LoiC>[0],
      world,
      `lce-${sfx}`,
    );
    await L.init();

    await makeUser('admin', DEFAULT_ROLES.ADMIN, null);
    await makeUser('phoiX', BUSINESS_ROLES.PHOI_STAFF, MfgRole.PHOI, L.wsX.id);
    await makeUser('phoiY', BUSINESS_ROLES.PHOI_STAFF, MfgRole.PHOI, L.wsY.id);
    await makeUser('phoiNone', BUSINESS_ROLES.PHOI_STAFF, MfgRole.PHOI);
    await makeUser('han', BUSINESS_ROLES.HAN_STAFF, MfgRole.HAN, L.wsX.id);
    await makeUser('kcs', BUSINESS_ROLES.KCS_STAFF, MfgRole.KCS);
    await makeUser(
      'qlsxX',
      BUSINESS_ROLES.PRODUCTION_MANAGER,
      MfgRole.PRODUCTION_MANAGER,
      L.wsX.id,
    );
    await makeUser(
      'qlsxY',
      BUSINESS_ROLES.PRODUCTION_MANAGER,
      MfgRole.PRODUCTION_MANAGER,
      L.wsY.id,
    );
    await makeUser('worker', BUSINESS_ROLES.FLOOR_WORKER, MfgRole.HAN, L.wsX.id);
    for (const who of Object.keys(ids) as Who[]) await login(who);
  }, 180_000);

  afterAll(async () => {
    if (!app) return;
    if (L) await L.cleanup();
    await prisma.dataHealthFinding.deleteMany({
      where: { checkCode: { in: HEALTH_CODES } },
    });
    await prisma.dataHealthRun.deleteMany({ where: { triggeredById: { in: userIds } } });
    if (userIds.length > 0) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    if (createdRoleIds.length > 0) await purgeRoleRows(prisma, createdRoleIds);
    await app.close();
  }, 120_000);

  // -------------------------------------------------------------------------------------------
  // PATCH công thức
  // -------------------------------------------------------------------------------------------
  describe('PATCH /material-yield-recipes/:id { sharedPool }', () => {
    it('Admin 200 -> sharedPoolSince có giờ (ISO); Phôi / Hàn / KCS 403 và công thức không đổi', async () => {
      const rc = await L.mkRecipe('E1', { ppb: 1, since: null });

      for (const who of ['phoiX', 'han', 'kcs'] as Who[]) {
        const denied = await call(who, 'patch', `/material-yield-recipes/${rc.recipeId}`, {
          sharedPool: true,
        });
        expect([who, denied.status]).toEqual([who, 403]);
      }
      expect(
        (await prisma.materialYieldRecipe.findUniqueOrThrow({ where: { id: rc.recipeId } }))
          .sharedPoolSince,
      ).toBeNull();

      const ok = await call('admin', 'patch', `/material-yield-recipes/${rc.recipeId}`, {
        sharedPool: true,
      });

      expect(ok.status).toBe(200);
      const body = dataOf<{ sharedPoolSince: string | null }>(ok);
      expect(typeof body.sharedPoolSince).toBe('string');
      expect(Number.isNaN(Date.parse(body.sharedPoolSince ?? ''))).toBe(false);
    });

    it('AC2: vật tư ra đang tick "đi kèm đan" -> 400 tiếng Việt nêu mã SKU và mã vật tư ra', async () => {
      const rc = await L.mkRecipe('E2', { ppb: 1, since: null });
      await L.mkLenh({
        recipes: [{ outputId: rc.outputId, qtyPerPiece: 2, includeInWeaving: true }],
        qty: 5,
      });
      const sku = await prisma.mfgProduct.findUniqueOrThrow({ where: { id: world.mfgProductId } });

      const res = await call('admin', 'patch', `/material-yield-recipes/${rc.recipeId}`, {
        sharedPool: true,
      });

      expect(res.status).toBe(400);
      const message = text(res);
      expect(message).toContain('Không bật tồn chung được');
      expect(message).toContain(rc.outputCode);
      expect(message).toContain(sku.factoryCode);
      expect(message).toContain('đi kèm đan');
      expect(message).not.toMatch(/undefined|\[object|null/);
    });

    it('sharedPool sai kiểu -> 400 (ValidationPipe)', async () => {
      const rc = await L.mkRecipe('E3', { ppb: 1, since: null });

      const res = await call('admin', 'patch', `/material-yield-recipes/${rc.recipeId}`, {
        sharedPool: 'co',
      });

      expect(res.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------------------------
  // Báo cắt tồn chung (Phôi) + KCS + summary
  // -------------------------------------------------------------------------------------------
  describe('POST /material-yield-recipes/shared-pool/step-batches', () => {
    const body = (recipeId: bigint, extra: object = {}) => ({
      recipeId: recipeId.toString(),
      step: 'CAT',
      qty: 100,
      ...extra,
    });
    const BATCH = '/material-yield-recipes/shared-pool/step-batches';
    const BUNDLE = '/material-yield-recipes/shared-pool/step-bundles';

    it('chỉ vai Phôi: Hàn / KCS / công nhân 403, không ghi đợt nào', async () => {
      const rc = await L.mkRecipe('E4', { ppb: 1 });

      for (const who of ['han', 'kcs', 'worker', 'qlsxX'] as Who[]) {
        const res = await call(who, 'post', BATCH, body(rc.recipeId));
        expect([who, res.status]).toEqual([who, 403]);
      }

      expect(await prisma.materialYieldStepBatch.count({ where: { recipeId: rc.recipeId } })).toBe(
        0,
      );
    });

    it('K4: tài khoản Phôi xưởng X báo không chọn lệnh, nhu cầu 0 vẫn ghi được (AC16): đợt PI null, kho = kho Phôi xưởng X', async () => {
      const rc = await L.mkRecipe('E5', { ppb: 1 });

      const res = await call('phoiX', 'post', BATCH, body(rc.recipeId, { qty: 20 }), {
        'Idempotency-Key': `lc-${sfx}-e5`,
      });

      expect(res.status).toBe(201);
      const rows = await prisma.materialYieldStepBatch.findMany({
        where: { recipeId: rc.recipeId },
      });
      expect(rows.map((r) => [r.productionInvoiceId, r.warehouseId, r.qty])).toEqual([
        [null, L.wsX.phoiWhId, 20],
      ]);
    });

    it('gửi lại cùng Idempotency-Key -> không ghi đợt thứ 2', async () => {
      const rc = await L.mkRecipe('E6', { ppb: 1 });
      const headers = { 'Idempotency-Key': `lc-${sfx}-e6` };

      const a = await call('phoiX', 'post', BATCH, body(rc.recipeId, { qty: 7 }), headers);
      const b = await call('phoiX', 'post', BATCH, body(rc.recipeId, { qty: 7 }), headers);

      expect([a.status, b.status]).toEqual([201, 201]);
      expect(await prisma.materialYieldStepBatch.count({ where: { recipeId: rc.recipeId } })).toBe(
        1,
      );
    });

    it('K4: tài khoản có xưởng gửi workshopId xưởng khác -> 403 "Bạn chỉ báo cắt cho ..."; gửi đúng xưởng của mình -> 201', async () => {
      const rc = await L.mkRecipe('E7', { ppb: 1 });

      const other = await call(
        'phoiX',
        'post',
        BATCH,
        body(rc.recipeId, { workshopId: L.wsY.id.toString() }),
      );
      const own = await call(
        'phoiX',
        'post',
        BATCH,
        body(rc.recipeId, { workshopId: L.wsX.id.toString() }),
      );

      expect(other.status).toBe(403);
      expect(text(other)).toContain('Bạn chỉ báo cắt cho');
      expect(own.status).toBe(201);
      expect(await prisma.materialYieldStepBatch.count({ where: { recipeId: rc.recipeId } })).toBe(
        1,
      );
    });

    it('K4: tài khoản KHÔNG có xưởng: thiếu workshopId -> 400 "Chọn xưởng ..."; có workshopId Y -> 201 vào kho Phôi Y', async () => {
      const rc = await L.mkRecipe('E8', { ppb: 1 });

      const missing = await call('phoiNone', 'post', BATCH, body(rc.recipeId));
      const given = await call(
        'phoiNone',
        'post',
        BATCH,
        body(rc.recipeId, { workshopId: L.wsY.id.toString() }),
      );

      expect(missing.status).toBe(400);
      expect(text(missing)).toContain('Chọn xưởng');
      expect(given.status).toBe(201);
      const rows = await prisma.materialYieldStepBatch.findMany({
        where: { recipeId: rc.recipeId },
      });
      expect(rows.map((r) => r.warehouseId)).toEqual([L.wsY.phoiWhId]);
    });

    it('công thức CHƯA bật tồn chung -> 400 "chưa bật tồn chung - báo cắt theo lệnh"', async () => {
      const rc = await L.mkRecipe('E9', { ppb: 1, since: null });

      const res = await call('phoiX', 'post', BATCH, body(rc.recipeId));

      expect(res.status).toBe(400);
      expect(text(res)).toContain('chưa bật tồn chung');
    });

    it('qty không hợp lệ (0, số lẻ) -> 400', async () => {
      const rc = await L.mkRecipe('E10', { ppb: 1 });

      const zero = await call('phoiX', 'post', BATCH, body(rc.recipeId, { qty: 0 }));
      const frac = await call('phoiX', 'post', BATCH, body(rc.recipeId, { qty: 1.5 }));

      expect([zero.status, frac.status]).toEqual([400, 400]);
    });

    it('AC15: Phôi X báo 100 (không chọn lệnh, chưa nhận sắt) -> gửi KCS -> KCS chấm đạt 95 -> tồn chốt ở KHO XƯỞNG X +95, không giữ chỗ; summary khớp', async () => {
      const rc = await L.mkRecipe('E11', { ppb: 1 });
      await call('phoiX', 'post', BATCH, body(rc.recipeId, { qty: 100 })).expect(201);

      const sent = await call('phoiX', 'post', BUNDLE, {
        recipeId: rc.recipeId.toString(),
        step: 'CAT',
      });
      expect(sent.status).toBe(201);
      const bundle = await prisma.materialYieldStepBundle.findFirstOrThrow({
        where: { recipeId: rc.recipeId },
      });
      expect([bundle.productionInvoiceId, bundle.warehouseId]).toEqual([null, L.wsX.phoiWhId]);

      await app
        .get(QcReviewsService)
        .reviewMaterialYieldStep(
          bundle.id.toString(),
          { failedQty: 5, defectReasonId: world.defectReasonId.toString(), reason: 'loi thu' },
          ids.kcs,
        );

      expect({
        khoX: await L.onHand(rc.outputId, L.wsX.phoiWhId),
        khoY: await L.onHand(rc.outputId, L.wsY.phoiWhId),
        giuCho: await L.activeReservations(rc.outputId),
      }).toEqual({ khoX: 95, khoY: 0, giuCho: 0 });
      const summary = await call(
        'phoiX',
        'get',
        `/material-yield-recipes/shared-pool/summary?workshopId=${L.wsX.id}`,
      );
      expect(summary.status).toBe(200);
      const mine = dataOf<Array<{ recipeId: string; stock: number }>>(summary).find(
        (s) => s.recipeId === rc.recipeId.toString(),
      );
      expect(mine?.stock).toBe(95);
    });
  });

  // -------------------------------------------------------------------------------------------
  // recompute-purchase
  // -------------------------------------------------------------------------------------------
  describe('POST /material-yield-recipes/shared-pool/recompute-purchase', () => {
    const RECOMPUTE = '/material-yield-recipes/shared-pool/recompute-purchase';

    it('chỉ Admin: Phôi / QLSX 403', async () => {
      for (const who of ['phoiX', 'qlsxX', 'kcs'] as Who[]) {
        const res = await call(who, 'post', RECOMPUTE);
        expect([who, res.status]).toEqual([who, 403]);
      }
    });

    it('Admin gọi 2 lần: lần 1 ghi dòng tồn chung 11 kg cho lệnh cần 10 kg chốt; lần 2 không tạo dòng trùng, ghi added = 0', async () => {
      const rc = await L.mkRecipe('E12', { ppb: 1 });
      await L.mkLenh({ recipes: [{ outputId: rc.outputId, qtyPerPiece: 1 }], qty: 10 });

      const first = await call('admin', 'post', RECOMPUTE);
      const second = await call('admin', 'post', RECOMPUTE);

      expect([first.status, second.status].every((s) => s === 200 || s === 201)).toBe(true);
      const addedOf = (res: request.Response) =>
        dataOf<{
          workshops: Array<{
            workshopName: string;
            inputs: Array<{ materialCode: string; added: number }>;
          }>;
        }>(res)
          .workshops.filter((x) => x.workshopName === L.wsX.name)
          .flatMap((x) => x.inputs)
          .filter((i) => i.materialCode === rc.inputCode)
          .map((i) => i.added);
      expect(addedOf(first)).toEqual([11]);
      expect(addedOf(second)).toEqual([0]);
      expect((await L.sharedLines(rc.inputId)).map((i) => i.buyQty.toNumber())).toEqual([11]);
    });

    it('1 xưởng lỗi (chưa có kho Phôi) -> 409 nêu tên xưởng; xưởng khác vẫn đã ghi', async () => {
      const ok = await L.mkRecipe('E13', { ppb: 1 });
      await L.mkLenh({ recipes: [{ outputId: ok.outputId, qtyPerPiece: 1 }], qty: 10 });
      const bad = await L.mkRecipe('E14', { ppb: 1 });
      const z = await prisma.workshop.create({
        data: {
          code: world.code('WSZ'),
          name: `Xuong khong kho ${sfx}`,
          capacityMode: 'CONT_PER_DAY',
        },
      });
      world.ids.workshops.push(z.id);
      await L.mkLenh({
        recipes: [{ outputId: bad.outputId, qtyPerPiece: 1 }],
        qty: 10,
        workshopId: z.id,
      });

      const res = await call('admin', 'post', RECOMPUTE);

      expect(res.status).toBe(409);
      expect(text(res)).toContain('Tính mua tồn chung chưa xong ở');
      expect(text(res)).toContain(z.name);
      expect((await L.sharedLines(ok.inputId)).map((i) => i.buyQty.toNumber())).toEqual([11]);
    });
  });

  // -------------------------------------------------------------------------------------------
  // Hộp nhắc Bắt đầu
  // -------------------------------------------------------------------------------------------
  describe('GET /production-orders/:id/floor-start-check', () => {
    const dayPlus = (n: number) => vnDayKey(new Date(Date.now() + n * 86_400_000));
    const mkPending = async (days: number, workshopId = L.wsX.id) => {
      const l = await L.mkLenh({
        recipes: [],
        qty: 10,
        workshopId,
        phoiStart: vnNoon(dayPlus(days)),
      });
      await prisma.productionOrder.updateMany({
        where: { id: { in: l.orderIds } },
        data: { floorStage: ProductionOrderFloorStage.PENDING },
      });
      return l;
    };

    it('QLSX đúng xưởng 200: lệnh PENDING có PHOI_START hôm nay + 5 -> warn, sớm 5 ngày, đủ trường contract', async () => {
      const l = await mkPending(5);

      const res = await call(
        'qlsxX',
        'get',
        `/production-orders/${l.orderIds[0]}/floor-start-check`,
      );

      expect(res.status).toBe(200);
      const d = dataOf<Record<string, unknown>>(res);
      expect(Object.keys(d).sort()).toEqual(
        [
          'cuttingRecheckRequired',
          'daysEarly',
          'heldForEarlier',
          'pendingPurchase',
          'phoiStart',
          'steel',
          'warn',
        ].sort(),
      );
      expect({ warn: d.warn, daysEarly: d.daysEarly, phoiStart: d.phoiStart }).toEqual({
        warn: true,
        daysEarly: 5,
        phoiStart: dayPlus(5),
      });
      // V18 (đợt 2 E2E 05/12): lệnh không đổi xưởng, không có dòng mua -> không nhắc thêm.
      expect({ recheck: d.cuttingRecheckRequired, pending: d.pendingPurchase }).toEqual({
        recheck: false,
        pending: [],
      });
    });

    it('QLSX xưởng khác 403; công nhân / Hàn / Phôi 403 (quyền như floor-start)', async () => {
      const l = await mkPending(5);
      const path = `/production-orders/${l.orderIds[0]}/floor-start-check`;

      const statuses: Record<string, number> = {};
      for (const who of ['qlsxY', 'worker', 'han', 'phoiX'] as Who[]) {
        statuses[who] = (await call(who, 'get', path)).status;
      }

      expect(statuses).toEqual({ qlsxY: 403, worker: 403, han: 403, phoiX: 403 });
    });

    it('lệnh không tồn tại -> 404 tiếng Việt', async () => {
      const res = await call('qlsxX', 'get', '/production-orders/999999999/floor-start-check');

      expect(res.status).toBe(404);
      expect(text(res)).toContain('Không tìm thấy');
    });
  });

  // -------------------------------------------------------------------------------------------
  // Kiểm dữ liệu
  // -------------------------------------------------------------------------------------------
  describe('POST /data-health/run: 3 phép kiểm mới của lỗi C', () => {
    it('SQL chạy được (không lỗi), có dòng cho tồn chung âm, SKU khai pat 2 kiểu, mảnh không qua Hàn lẫn Sơn', async () => {
      // tồn chung âm
      const neg = await L.mkRecipe('E20', { ppb: 1 });
      await L.stock(neg.outputId, L.wsX.phoiWhId, -5);
      // pat 2 kiểu + mảnh không qua Hàn / Sơn, trên bản định mức ACTIVE
      const rc = await L.mkRecipe('E21', { ppb: 90, inUnit: 'tam', outUnit: 'cai' });
      const l = await L.mkLenh({
        recipes: [{ outputId: rc.outputId, qtyPerPiece: 2 }],
        legacyYield: [{ materialId: rc.inputId, piecesPerBar: 10, qtyPerPiece: 1 }],
        qty: 10,
        needsHan: false,
        needsSon: false,
      });
      await prisma.bomRevision.update({
        where: { id: l.bomRevisionId },
        data: { status: 'ACTIVE' },
      });
      // Trigger DB cấm xoá dòng con của bản ACTIVE -> trả về DRAFT trước khi afterAll dọn (kể cả khi ca đỏ).
      try {
        await checkDataHealth(neg.outputCode, rc.outputCode);
      } finally {
        await prisma.bomRevision.update({
          where: { id: l.bomRevisionId },
          data: { status: 'DRAFT' },
        });
      }
    });
  });

  async function checkDataHealth(negCode: string, patCode: string): Promise<void> {
    {
      const run = await call('admin', 'post', '/data-health/run');

      expect([run.status]).toEqual([200]);
      const report = dataOf<{
        lastRun: { error: string | null } | null;
        checks: Array<{ code: string; lastCount: number | null; findings: unknown[] }>;
      }>(run);
      expect(report.lastRun?.error ?? '').not.toMatch(
        /SHARED_POOL_NEGATIVE_STOCK|PAT_TWO_KINDS|SHARED_POOL_PIECE_NO_CONSUME_STAGE/,
      );
      const by = (code: string) => report.checks.find((c) => c.code === code);
      for (const code of HEALTH_CODES) {
        expect([code, (by(code)?.lastCount ?? -1) >= 0]).toEqual([code, true]);
      }
      const has = (code: string, text: string) =>
        JSON.stringify(by(code)?.findings ?? []).includes(text);
      expect(has('SHARED_POOL_NEGATIVE_STOCK', negCode)).toBe(true);
      expect(has('PAT_TWO_KINDS', patCode)).toBe(true);
      expect(has('SHARED_POOL_PIECE_NO_CONSUME_STAGE', patCode)).toBe(true);
      // GET trả cùng báo cáo
      const got = await call('admin', 'get', '/data-health');
      expect(got.status).toBe(200);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Thiếu theo ngày + phiếu xuất
  // -------------------------------------------------------------------------------------------
  describe('GET /materials-shortage + POST /issue-slips', () => {
    it('GET /materials-shortage: mọi dòng có pool / warehouseName / negativeStock; có dòng TON_CHUNG_RA tên xưởng cho chốt thiếu', async () => {
      const rc = await L.mkRecipe('E15', { ppb: 1 });
      await L.mkLenh({
        recipes: [{ outputId: rc.outputId, qtyPerPiece: 1 }],
        qty: 10,
        phoiStart: vnNoon(vnDayKey(new Date(Date.now() + 2 * 86_400_000))),
      });

      const res = await call('admin', 'get', '/materials-shortage');

      expect(res.status).toBe(200);
      const rows = dataOf<{
        rows: Array<{
          materialId: string;
          pool: string;
          warehouseName: string | null;
          negativeStock: boolean;
        }>;
      }>(res).rows;
      expect(
        rows.every(
          (r) =>
            ['LENH', 'TON_CHUNG_RA', 'TON_CHUNG_VAO'].includes(r.pool) &&
            typeof r.negativeStock === 'boolean' &&
            (r.warehouseName === null || typeof r.warehouseName === 'string'),
        ),
      ).toBe(true);
      const mine = rows.find((r) => r.materialId === rc.outputId.toString());
      expect({ pool: mine?.pool, warehouseName: mine?.warehouseName }).toEqual({
        pool: 'TON_CHUNG_RA',
        warehouseName: L.wsX.name,
      });
    });

    it('POST /issue-slips: dòng SHARED sắt phi (công thức đã bật) 201; sắt cây 400 "xuất theo lệnh"', async () => {
      const steel = await L.steelGroupId();
      const rc = await L.mkRecipe('E16', { ppb: 1, steelGroupId: steel });
      await L.stock(rc.inputId, L.wsX.phoiWhId, 40);
      const bar = await L.mkMaterial('E16CAY', 'cay', { steelGroupId: steel });
      await L.stock(bar.id, L.wsX.phoiWhId, 40);
      const slip = (materialId: bigint) => ({
        recipientName: 'Nguoi nhan thu',
        lines: [{ kind: 'SHARED', materialId: materialId.toString(), qty: 25 }],
      });

      const ok = await call('admin', 'post', '/issue-slips', slip(rc.inputId));
      const cay = await call('admin', 'post', '/issue-slips', slip(bar.id));

      expect(ok.status).toBe(201);
      expect(cay.status).toBe(400);
      expect(text(cay)).toContain('xuất theo lệnh');
    });
  });
});
