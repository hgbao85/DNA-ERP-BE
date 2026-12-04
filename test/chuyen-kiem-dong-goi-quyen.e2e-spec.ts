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
import {
  BomRevisionStatus,
  MfgStage,
  PermissionAction,
  WarehouseKind,
  WorkstationKind,
} from '../src/generated/prisma/client';
import { LiveAuthService } from '../src/modules/auth/live-auth.service';
import { PRISMA_SERVICE, PrismaServiceType } from '../src/prisma/prisma.service';
import { RealtimeService } from '../src/realtime/realtime.service';
import { StockLedgerService } from '../src/modules/stock/stock-ledger.service';
import { ApiEnvelope } from './api-envelope.type';
import { P1World, ensureRoleRow, purgeRoleRows } from './integration/p1-kcs.fixture';

/**
 * Lỗi C3 (04/12/2026) - bảng VAI x ROUTE ghi chuyền kiểm / đóng gói nhập tay qua HTTP thật (AppModule + supertest, DB test chung).
 *
 * 3 route: POST /production-invoices/:id/items/:itemId/transfer-check, POST .../packaging, POST /ck-dg/packing/reports/:id/cancel.
 * Luật (quyết định nghiệp vụ 04/12): chỉ Admin, hoặc thủ kho có warehouseScope === item.warehouseCode (khác null) được ghi.
 * Vai khác -> 403 ("Chỉ thủ kho của ..." khi SKU có kho, "chưa chọn kho thành phẩm" khi SKU chưa chọn kho), kiểm quyền đứng
 * TRƯỚC luật nghiệp vụ (gửi số sai vẫn 403), dữ liệu không đổi. Giám đốc: 403 ở guard (không có UPDATE).
 * Route 1-2 chạy khi CK_DG_QR_ENABLED tắt (nhập tay); route 3 cần công tắc bật. Mật khẩu thử sinh ngẫu nhiên lúc chạy.
 */
const MSG_HAS_WH = 'Chỉ thủ kho của';
const MSG_NO_WH = 'chưa chọn kho thành phẩm';

type Who = 'tpA' | 'tpB' | 'phoi' | 'planner' | 'khsx' | 'buyer' | 'sales' | 'admin' | 'boss';
type Route = 'transferCheck' | 'packaging' | 'cancel';
type Target = 'A' | 'N'; // A = SKU có kho A, N = SKU chưa chọn kho

const ROUTES: Route[] = ['transferCheck', 'packaging', 'cancel'];
// khsx = tài khoản KHSX THUẦN (chỉ PRODUCTION_PLANNER, không WAREHOUSE_STAFF) bị gán scope = kho A: có UPDATE nhưng không phải thủ kho.
const WRONG_ROLES: Who[] = ['tpB', 'phoi', 'planner', 'khsx', 'buyer', 'sales'];

describe('C3: vai x route ghi chuyền kiểm / đóng gói nhập tay (e2e, DB test thật)', () => {
  let app: INestApplication;
  let prisma: PrismaServiceType;
  let liveAuth: LiveAuthService;
  let w: P1World;
  const password = `Pw-${randomUUID()}`;
  const tag = `E2E-CKDG-${Date.now()}`;
  const prevFlag = process.env.CK_DG_QR_ENABLED;
  const createdRoleIds: string[] = [];
  const addedLinks: Array<{ roleId: string; permissionId: string }> = [];
  const userIds: string[] = [];
  const ids = {} as Record<Who, string>;
  const tokens = {} as Record<Who, string>;

  let whA: { id: bigint; code: string };
  let whB: { id: bigint; code: string };
  let piId: string;
  const itemId = {} as Record<Target, string>;
  let pieceId: string;
  let workstationId: bigint;
  let weavingPointId: bigint;
  let rev: bigint;
  let blockedReport: Record<Target, string>;

  const server = () => app.getHttpServer() as Parameters<typeof request>[0];
  const bodyText = (res: request.Response): string => JSON.stringify(res.body);
  const setFlag = (on: boolean) => {
    process.env.CK_DG_QR_ENABLED = on ? 'true' : 'false';
  };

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

  /** Vai có sẵn thì dùng và bù quyền còn thiếu theo hằng số (nhớ để gỡ); chưa có thì tạo theo hằng số (và nhớ để dọn). */
  async function ensureRole(name: string): Promise<string> {
    const { id, created } = await ensureRoleRow(prisma, name);
    if (created) createdRoleIds.push(id);
    // Vai có sẵn trong DB test có thể chưa seed kịp theo hằng số: bù quyền thiếu (nhớ để gỡ), không đụng quyền khác.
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

  const USERS = (): Record<Who, { roles: string[]; scope: string | null }> => ({
    tpA: { roles: [BUSINESS_ROLES.WAREHOUSE_STAFF], scope: whA.code },
    tpB: { roles: [BUSINESS_ROLES.WAREHOUSE_STAFF], scope: whB.code },
    phoi: { roles: [BUSINESS_ROLES.WAREHOUSE_STAFF], scope: w.ws.phoiWhCode },
    planner: {
      roles: [BUSINESS_ROLES.PRODUCTION_PLANNER, BUSINESS_ROLES.WAREHOUSE_STAFF],
      scope: null,
    },
    khsx: { roles: [BUSINESS_ROLES.PRODUCTION_PLANNER], scope: whA.code },
    buyer: { roles: [BUSINESS_ROLES.PURCHASER, BUSINESS_ROLES.WAREHOUSE_STAFF], scope: null },
    sales: { roles: [BUSINESS_ROLES.SALES_STAFF, BUSINESS_ROLES.WAREHOUSE_STAFF], scope: null },
    admin: { roles: [DEFAULT_ROLES.ADMIN], scope: null },
    boss: { roles: [BUSINESS_ROLES.BOSS], scope: null },
  });

  async function makeUser(who: Who): Promise<void> {
    const spec = USERS()[who];
    const roleIds: string[] = [];
    for (const r of spec.roles) roleIds.push(await ensureRole(r));
    const u = await prisma.user.create({
      data: {
        username: `${tag}-${who}`,
        password: await argon2.hash(password),
        firstName: 'C3',
        lastName: who,
        warehouseScope: spec.scope,
        isSale: who === 'sales',
        isPurchaser: who === 'buyer',
        isProductPlanner: who === 'planner',
        roles: { create: roleIds.map((roleId) => ({ roleId })) },
      },
    });
    ids[who] = u.id;
    userIds.push(u.id);
  }

  async function login(who: Who): Promise<void> {
    const res = await request(server())
      .post('/api/v1/auth/login')
      .send({ username: `${tag}-${who}`, password })
      .expect(200);
    tokens[who] = (res.body as ApiEnvelope<{ accessToken: string }>).data.accessToken;
  }

  /** Dòng báo đóng gói của công nhân (kèm PackagingRecord) để thử route huỷ. */
  async function mkReport(target: Target, qty = 2): Promise<string> {
    const rec = await prisma.packagingRecord.create({
      data: {
        productionInvoiceItemId: BigInt(itemId[target]),
        boxesPacked: qty,
        packedById: w.workerA,
      },
    });
    const rep = await prisma.packingReport.create({
      data: {
        productionInvoiceItemId: BigInt(itemId[target]),
        workstationId,
        reportedById: w.workerA,
        qty,
        packagingRecordId: rec.id,
      },
    });
    return rep.id.toString();
  }

  /** Gọi 1 trong 3 route. `bad` = gửi số sai luật (để chứng minh kiểm quyền đứng trước luật nghiệp vụ). */
  function call(who: Who, route: Route, target: Target, opts: { bad?: boolean; report?: string }) {
    const auth = (req: request.Test) => req.set('Authorization', `Bearer ${tokens[who]}`);
    const base = `/api/v1/production-invoices/${piId}/items/${itemId[target]}`;
    switch (route) {
      case 'transferCheck':
        setFlag(false);
        return auth(
          request(server())
            .post(`${base}/transfer-check`)
            .send({ pieceId, checkedQty: opts.bad ? 9999 : 1 }),
        );
      case 'packaging':
        setFlag(false);
        return auth(
          request(server())
            .post(`${base}/packaging`)
            .send({ boxesPacked: opts.bad ? 9999 : 1, note: `${tag}-dg` }),
        );
      case 'cancel':
        setFlag(true);
        return auth(
          request(server())
            .post(`/api/v1/ck-dg/packing/reports/${opts.report ?? blockedReport[target]}/cancel`)
            .send({ reason: opts.bad ? 'x' : 'nhập nhầm số lượng' }),
        );
    }
  }

  async function snapshot() {
    const both = [BigInt(itemId.A), BigInt(itemId.N)];
    const reports = await prisma.packingReport.findMany({
      where: { productionInvoiceItemId: { in: both } },
      orderBy: { id: 'asc' },
      select: { id: true, cancelledAt: true, packagingRecordId: true },
    });
    return {
      checks: await prisma.transferCheckResult.count({
        where: { productionInvoiceItemId: { in: both } },
      }),
      packs: await prisma.packagingRecord.count({
        where: { productionInvoiceItemId: { in: both } },
      }),
      reports: reports.map((r) => ({
        id: r.id.toString(),
        cancelled: r.cancelledAt !== null,
        rec: r.packagingRecordId?.toString() ?? null,
      })),
    };
  }

  const dataCount = async (route: Route, target: Target): Promise<number> => {
    const where = { productionInvoiceItemId: BigInt(itemId[target]) };
    if (route === 'transferCheck') return prisma.transferCheckResult.count({ where });
    if (route === 'packaging') return prisma.packagingRecord.count({ where });
    return prisma.packingReport.count({ where: { ...where, cancelledAt: { not: null } } });
  };

  beforeAll(async () => {
    setFlag(false);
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
    liveAuth = app.get(LiveAuthService);

    await prisma.permission.createMany({
      data: Object.values(PERMISSION_MODULES).flatMap((module) =>
        Object.values(PermissionAction).map((action) => ({ module, action })),
      ),
      skipDuplicates: true,
    });

    w = new P1World(
      { prisma, ledger: app.get(StockLedgerService, { strict: false }) },
      `ckdgq-${Date.now()}`,
    );
    await w.init();

    const mkWh = async (t: string) => {
      const row = await prisma.warehouse.create({
        data: {
          code: w.code(`TP${t}`),
          name: `Kho TP ${t} ${tag}`,
          kind: WarehouseKind.THANH_PHAM,
        },
        select: { id: true, code: true },
      });
      w.ids.warehouses.push(row.id);
      return row;
    };
    whA = await mkWh('A');
    whB = await mkWh('B');

    // Định mức riêng: 1 mảnh đan, 1 / bộ; Hiện có = Σ nhập đan về.
    rev = (
      await prisma.bomRevision.create({
        data: { mfgProductId: w.mfgProductId, revNo: 88, status: BomRevisionStatus.DRAFT },
      })
    ).id;
    w.extraBomRevisionIds.push(rev);
    const piece = await prisma.piece.create({
      data: {
        mfgProductId: w.mfgProductId,
        code: w.code('CKQ'),
        groupNumber: 1,
        pieceNumber: 901,
        name: 'Manh CKQ',
      },
    });
    w.ids.pieces.push(piece.id);
    await prisma.bomPiece.create({
      data: {
        bomRevisionId: rev,
        pieceId: piece.id,
        qtyPerUnit: 1,
        needsHan: false,
        isWoven: true,
      },
    });
    pieceId = piece.id.toString();
    weavingPointId = (
      await prisma.weavingPoint.create({ data: { code: w.code('DAN'), fullName: 'Diem dan' } })
    ).id;
    workstationId = (
      await prisma.workstation.create({
        data: {
          code: w.code('DG'),
          name: 'diem test',
          stage: MfgStage.DONG_GOI,
          kind: WorkstationKind.PACKING,
          qrToken: randomUUID().replace(/-/g, '').slice(0, 20),
          warehouseId: whA.id,
        },
      })
    ).id;

    // 1 lệnh, 2 SKU đều ĐÃ "Bắt đầu" ở xưởng, mỗi SKU 10 cái, đã nhập đan về 10 mảnh.
    const world = await w.newInvoice({ quantities: [10, 10], bomRevisionIds: [rev, rev] });
    piId = world.piId.toString();
    itemId.A = world.itemIds[0].toString();
    itemId.N = world.itemIds[1].toString();
    await prisma.productionInvoiceItem.update({
      where: { id: world.itemIds[0] },
      data: { warehouseCode: whA.code },
    });
    for (const orderId of world.orderIds) {
      await prisma.weavingReceipt.create({
        data: {
          productionOrderId: orderId,
          pieceId: piece.id,
          weavingPointId,
          qty: 10,
          receivedById: w.admin,
        },
      });
    }

    for (const who of Object.keys(USERS()) as Who[]) await makeUser(who);
    for (const who of Object.keys(USERS()) as Who[]) await login(who);

    blockedReport = { A: await mkReport('A'), N: await mkReport('N') };
  }, 120_000);

  afterAll(async () => {
    if (prevFlag === undefined) delete process.env.CK_DG_QR_ENABLED;
    else process.env.CK_DG_QR_ENABLED = prevFlag;
    if (prisma && w) {
      const items = { in: w.ids.items };
      const reports = await prisma.packingReport.findMany({
        where: { productionInvoiceItemId: items },
        select: { id: true },
      });
      const reportIds = reports.map((r) => r.id.toString());
      await prisma.notification.deleteMany({
        where: {
          OR: [
            { entityId: { in: reportIds } },
            { actorId: { in: userIds } },
            { recipients: { some: { userId: { in: userIds } } } },
          ],
        },
      });
      await prisma.auditLog.deleteMany({
        where: {
          OR: [
            { tableName: 'PackingReport', recordId: { in: reportIds } },
            { userId: { in: userIds } },
          ],
        },
      });
      await prisma.packingReport.deleteMany({ where: { productionInvoiceItemId: items } });
      await prisma.packagingRecord.deleteMany({ where: { productionInvoiceItemId: items } });
      await prisma.transferCheckDefect.deleteMany({
        where: { transferCheckResult: { productionInvoiceItemId: items } },
      });
      await prisma.transferCheckResult.deleteMany({ where: { productionInvoiceItemId: items } });
      await prisma.weavingReceipt.deleteMany({
        where: { productionOrderId: { in: w.ids.orders } },
      });
      if (workstationId) await prisma.workstation.deleteMany({ where: { id: workstationId } });
      if (weavingPointId) {
        await prisma.$executeRaw`DELETE FROM "weaving_points" WHERE "id" = ${weavingPointId}`;
      }
      await w.cleanup();
      for (const l of addedLinks) {
        await prisma.rolePermission.deleteMany({
          where: { roleId: l.roleId, permissionId: l.permissionId },
        });
      }
      if (userIds.length > 0) {
        await prisma.$executeRaw`DELETE FROM "user_roles" WHERE "userId" = ANY(${userIds}::text[])`;
        await prisma.$executeRaw`DELETE FROM "users" WHERE "id" = ANY(${userIds}::text[])`;
      }
      if (createdRoleIds.length > 0) await purgeRoleRows(prisma, createdRoleIds);
    }
    if (app) await app.close();
  }, 120_000);

  // =====================================================================================
  describe('Vai sai: 403 ở cả 3 route, dữ liệu không đổi (kể cả khi gửi số sai luật)', () => {
    it.each(WRONG_ROLES)(
      '%s: 3 route x 2 SKU (số hợp lệ + số sai) -> 403 đúng câu',
      async (who) => {
        liveAuth.invalidate(ids[who]);
        const violations: string[] = [];
        for (const route of ROUTES) {
          for (const target of ['A', 'N'] as Target[]) {
            for (const bad of [false, true]) {
              // reason ngắn của route huỷ là lỗi DTO (ValidationPipe chạy trước service) - không thuộc ca "số sai luật nghiệp vụ"
              if (route === 'cancel' && bad) continue;
              const before = await snapshot();
              const res = await call(who, route, target, { bad });
              const label = `${who} ${route} sku=${target} bad=${bad}`;
              const wantMsg = target === 'A' ? MSG_HAS_WH : MSG_NO_WH;
              if (res.status !== 403) {
                violations.push(
                  `${label}: status ${res.status} (cần 403) ${bodyText(res).slice(0, 160)}`,
                );
              } else if (!bodyText(res).includes(wantMsg)) {
                violations.push(`${label}: 403 sai câu ${bodyText(res).slice(0, 160)}`);
              } else if (JSON.stringify(await snapshot()) !== JSON.stringify(before)) {
                violations.push(`${label}: 403 mà dữ liệu vẫn đổi`);
              }
            }
          }
        }
        expect(violations).toEqual([]);
      },
    );

    it('khsx thuần có sẵn PRODUCTION_INVOICE:UPDATE (đối chứng: bị chặn không phải do thiếu quyền)', async () => {
      const n = await prisma.rolePermission.count({
        where: {
          permission: {
            module: PERMISSION_MODULES.PRODUCTION_INVOICE,
            action: PermissionAction.UPDATE,
          },
          role: { users: { some: { userId: ids.khsx } } },
        },
      });
      expect(n).toBeGreaterThan(0);
      const names = await prisma.userRole.findMany({
        where: { userId: ids.khsx },
        select: { role: { select: { name: true } } },
      });
      expect(names.map((x) => x.role.name)).toEqual([BUSINESS_ROLES.PRODUCTION_PLANNER]);
    });

    it('huỷ lần báo ĐÃ HUỶ của SKU kho A: vai sai 403 "Chỉ thủ kho của" (không phải 409); tpA 409', async () => {
      const report = await mkReport('A', 1);
      await prisma.packingReport.update({
        where: { id: BigInt(report) },
        data: { cancelledAt: new Date(), cancelledById: w.admin, cancelReason: 'đã huỷ trước' },
      });
      for (const who of ['tpB', 'planner', 'khsx'] as Who[]) {
        liveAuth.invalidate(ids[who]);
        const res = await call(who, 'cancel', 'A', { report });
        expect({ who, status: res.status, body: bodyText(res) }).toMatchObject({ status: 403 });
        expect(bodyText(res)).toContain(MSG_HAS_WH);
      }
      const ok = await call('tpA', 'cancel', 'A', { report });
      expect({ status: ok.status, body: bodyText(ok) }).toMatchObject({ status: 409 });
    });

    it('boss (Giám đốc): 403 ở guard, cả 3 route x 2 SKU, dữ liệu không đổi', async () => {
      liveAuth.invalidate(ids.boss);
      for (const route of ROUTES) {
        for (const target of ['A', 'N'] as Target[]) {
          const before = await snapshot();
          const res = await call('boss', route, target, {});
          expect({ route, target, status: res.status, body: bodyText(res) }).toMatchObject({
            status: 403,
          });
          expect(await snapshot()).toEqual(before);
        }
      }
    });

    it('tpA (thủ kho TP đúng kho A): SKU chưa chọn kho -> 403 "chưa chọn kho thành phẩm", dữ liệu không đổi', async () => {
      liveAuth.invalidate(ids.tpA);
      for (const route of ROUTES) {
        for (const bad of [false, true]) {
          if (route === 'cancel' && bad) continue;
          const before = await snapshot();
          const res = await call('tpA', route, 'N', { bad });
          expect({ route, bad, status: res.status, body: bodyText(res) }).toMatchObject({
            status: 403,
          });
          expect(bodyText(res)).toContain(MSG_NO_WH);
          expect(await snapshot()).toEqual(before);
        }
      }
    });

    it('đổi kho đang làm: scope theo TOKEN (đăng nhập lại mới đổi); token cũ vẫn là kho B nên bị chặn', async () => {
      const oldToken = tokens.tpB;
      await prisma.user.update({ where: { id: ids.tpB }, data: { warehouseScope: whA.code } });
      liveAuth.invalidate(ids.tpB);
      await login('tpB');
      const ok = await call('tpB', 'packaging', 'A', {});
      expect({ status: ok.status, body: bodyText(ok) }).toMatchObject({ status: 201 });
      const before = await snapshot();
      tokens.tpB = oldToken;
      const stale = await call('tpB', 'packaging', 'A', {});
      expect(stale.status).toBe(403);
      await prisma.user.update({ where: { id: ids.tpB }, data: { warehouseScope: whB.code } });
      liveAuth.invalidate(ids.tpB);
      await login('tpB');
      const res = await call('tpB', 'packaging', 'A', {});
      expect(res.status).toBe(403);
      expect(await snapshot()).toEqual(before);
    });
  });

  // =====================================================================================
  describe('Vai đúng: thủ kho TP của đúng kho A và Admin KHÔNG bị chặn', () => {
    it('tpA: ghi chuyền kiểm SKU kho A -> 201 và thêm đúng 1 dòng', async () => {
      liveAuth.invalidate(ids.tpA);
      const before = await dataCount('transferCheck', 'A');
      const res = await call('tpA', 'transferCheck', 'A', {});
      expect({ status: res.status, body: bodyText(res) }).toMatchObject({ status: 201 });
      expect(await dataCount('transferCheck', 'A')).toBe(before + 1);
    });

    it('tpA: ghi đóng gói SKU kho A -> 201 và thêm đúng 1 dòng', async () => {
      const before = await dataCount('packaging', 'A');
      const res = await call('tpA', 'packaging', 'A', {});
      expect({ status: res.status, body: bodyText(res) }).toMatchObject({ status: 201 });
      expect(await dataCount('packaging', 'A')).toBe(before + 1);
    });

    it('tpA: huỷ lần báo đóng gói SKU kho A -> 201, lần báo có dấu huỷ, số đóng được trả lại', async () => {
      const report = await mkReport('A', 3);
      const packsBefore = await dataCount('packaging', 'A');
      const res = await call('tpA', 'cancel', 'A', { report });
      expect({ status: res.status, body: bodyText(res) }).toMatchObject({ status: 201 });
      const row = await prisma.packingReport.findUniqueOrThrow({ where: { id: BigInt(report) } });
      expect(row.cancelledAt).not.toBeNull();
      expect(await dataCount('packaging', 'A')).toBe(packsBefore - 1);
    });

    it.each(['A', 'N'] as Target[])('admin: chuyền kiểm SKU %s -> 201', async (target) => {
      liveAuth.invalidate(ids.admin);
      const before = await dataCount('transferCheck', target);
      const res = await call('admin', 'transferCheck', target, {});
      expect({ status: res.status, body: bodyText(res) }).toMatchObject({ status: 201 });
      expect(await dataCount('transferCheck', target)).toBe(before + 1);
    });

    it.each(['A', 'N'] as Target[])('admin: đóng gói SKU %s -> 201', async (target) => {
      const before = await dataCount('packaging', target);
      const res = await call('admin', 'packaging', target, {});
      expect({ status: res.status, body: bodyText(res) }).toMatchObject({ status: 201 });
      expect(await dataCount('packaging', target)).toBe(before + 1);
    });

    it.each(['A', 'N'] as Target[])('admin: huỷ lần báo đóng gói SKU %s -> 201', async (target) => {
      const report = await mkReport(target, 3);
      const res = await call('admin', 'cancel', target, { report });
      expect({ status: res.status, body: bodyText(res) }).toMatchObject({ status: 201 });
      const row = await prisma.packingReport.findUniqueOrThrow({ where: { id: BigInt(report) } });
      expect(row.cancelledAt).not.toBeNull();
    });

    it('vai đúng gửi số sai luật: không 403 mà 400 nghiệp vụ (tpA, Admin)', async () => {
      for (const who of ['tpA', 'admin'] as Who[]) {
        for (const route of ['transferCheck', 'packaging'] as Route[]) {
          const res = await call(who, route, 'A', { bad: true });
          expect({ who, route, status: res.status, body: bodyText(res) }).toMatchObject({
            status: 400,
          });
        }
      }
    });
  });

  // =====================================================================================
  describe('Không đổi: 404 với mã lệnh / dòng không tồn tại', () => {
    it('admin: lệnh không tồn tại -> 404 (chuyền kiểm, đóng gói)', async () => {
      setFlag(false);
      const auth = (req: request.Test) => req.set('Authorization', `Bearer ${tokens.admin}`);
      const t = await auth(
        request(server())
          .post(`/api/v1/production-invoices/999999999/items/${itemId.A}/transfer-check`)
          .send({ pieceId, checkedQty: 1 }),
      );
      expect(t.status).toBe(404);
      const p = await auth(
        request(server())
          .post(`/api/v1/production-invoices/999999999/items/${itemId.A}/packaging`)
          .send({ boxesPacked: 1 }),
      );
      expect(p.status).toBe(404);
    });

    it('admin: dòng SKU không tồn tại -> 404; lần báo không tồn tại -> 404', async () => {
      setFlag(false);
      const auth = (req: request.Test) => req.set('Authorization', `Bearer ${tokens.admin}`);
      const t = await auth(
        request(server())
          .post(`/api/v1/production-invoices/${piId}/items/999999999/packaging`)
          .send({ boxesPacked: 1 }),
      );
      expect(t.status).toBe(404);
      setFlag(true);
      const c = await auth(
        request(server())
          .post('/api/v1/ck-dg/packing/reports/999999999/cancel')
          .send({ reason: 'nhập nhầm số lượng' }),
      );
      expect(c.status).toBe(404);
    });
  });
});
