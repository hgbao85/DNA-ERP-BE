import { INestApplication, ValidationPipe, VersioningType } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import request, { Response } from 'supertest';
import { AppModule } from '../../src/app.module';
import { PERMISSION_MODULES } from '../../src/common/constants/permission-modules.constant';
import { ROLE_GRANTS } from '../../src/common/constants/role-permissions.constant';
import {
  BUSINESS_ROLES,
  BusinessRole,
  DEFAULT_ROLES,
} from '../../src/common/constants/roles.constant';
import {
  BomRevisionStatus,
  ProcessStep,
  PermissionAction,
  Prisma,
  StockLedgerRefType,
  SteelSubGroup,
} from '../../src/generated/prisma/client';
import type {
  CutImportEdits,
  CutImportFileInput,
  CutImportTarget,
} from '../../src/modules/cutting-proposals/cut-import/cut-import.types';
import { CutReimportService } from '../../src/modules/cutting-proposals/cut-import/cut-reimport.service';
import { CuttingProposalsService } from '../../src/modules/cutting-proposals/cutting-proposals.service';
import { SolverClientService } from '../../src/modules/cutting-proposals/solver-client.service';
import { NotificationsService } from '../../src/modules/notifications/notifications.service';
import { OrderCancellationService } from '../../src/modules/production-invoices/order-cancellation/order-cancellation.service';
import { ProductionInvoicesService } from '../../src/modules/production-invoices/production-invoices.service';
import { ProductionOrdersService } from '../../src/modules/production-orders/production-orders.service';
import { StockLedgerService } from '../../src/modules/stock/stock-ledger.service';
import { CloudinaryService } from '../../src/modules/uploads/cloudinary.service';
import { PRISMA_SERVICE, PrismaServiceType } from '../../src/prisma/prisma.service';
import { RealtimeService } from '../../src/realtime/realtime.service';
import { buildFile, SheetDef } from '../fixtures/cut-grid.fixture';
import { P1World, WorkshopRef, ensureRoleRow, purgeRoleRows } from './p1-kcs.fixture';

expect.extend({
  toBeOk(received: number) {
    return {
      pass: received === 200 || received === 201,
      message: () => `HTTP ${received} không phải 200 / 201`,
    };
  },
});

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace jest {
    interface Expect {
      toBeOk(): number;
    }
  }
}

/**
 * Đồ dùng cho `nhap-bang-cat.integration.spec.ts` (26/12/2026): app Nest thật gọi qua HTTP, tài khoản theo vai, mã hàng + định mức +
 * kho giả. Mỗi mã hàng: 1 bộ = 5 đoạn 600 + 6 đoạn 450 (đúng 1 cây theo kiểu cắt [5, 6]) và 1 tấm mua ngoài sắt.
 */

export type Who =
  'admin' | 'statsA' | 'statsB' | 'keeper' | 'worker' | 'qlsx' | 'khsx' | 'boss' | 'phoiStaff';

const USER_SPECS: Record<
  Who,
  { role: string; ws: 'A' | 'B' | null; stats?: boolean; mfg?: boolean }
> = {
  admin: { role: DEFAULT_ROLES.ADMIN, ws: null },
  statsA: { role: BUSINESS_ROLES.WAREHOUSE_STAFF, ws: 'A', stats: true },
  statsB: { role: BUSINESS_ROLES.WAREHOUSE_STAFF, ws: 'B', stats: true },
  keeper: { role: BUSINESS_ROLES.WAREHOUSE_STAFF, ws: 'A' },
  // Công nhân lỡ bị gán tổ thống kê vẫn không được nhập.
  worker: { role: BUSINESS_ROLES.FLOOR_WORKER, ws: 'A', stats: true },
  qlsx: { role: BUSINESS_ROLES.PRODUCTION_MANAGER, ws: null },
  khsx: { role: BUSINESS_ROLES.PRODUCTION_PLANNER, ws: null },
  boss: { role: BUSINESS_ROLES.BOSS, ws: null },
  phoiStaff: { role: BUSINESS_ROLES.PRODUCTION_PLANNER, ws: 'B' },
};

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

export interface Sku {
  productId: bigint;
  code: string;
  steelPieceId: bigint;
  platePieceId: bigint;
  revId: bigint;
  revNo: number;
}

export interface Batch {
  materialId: bigint;
  specA: bigint;
  specB: bigint;
  /** Đoạn V14 ngắn xưởng cắt tay từ phôi dư; chỉ có khi `mkBatch({ handCut })`. */
  specHand?: bigint;
  plateId: bigint;
  skus: Sku[];
  itemIds: bigint[];
  /** Số bộ của mỗi mã hàng. */
  qty: number;
}

export interface PatternRow {
  /** Số đoạn 600 / 450 mỗi cây. */
  a?: number;
  b?: number;
  bars: number;
  /** Dư /cây ghi trong file. */
  offcut?: number;
}

/** 1 sheet máy tự động đúng khuôn tool: sắt V15x0.6, lưỡi 1, tề 5. */
export function cutSheet(rows: PatternRow[], stock = 6000, steel = 'V15x0.6'): SheetDef {
  return {
    name: `${steel} ${stock}`,
    spec: steel,
    machine: 'TU_DONG',
    stock,
    patterns: rows.map((r) => ({
      counts: [r.a ?? null, r.b ?? null],
      bars: r.bars,
      offcut: r.offcut ?? 10,
    })),
  };
}

export const cutFiles = (...sheets: SheetDef[]): CutImportFileInput[] => [buildFile('f1', sheets)];

/** Bảng đủ đoạn cho `sets` bộ, mỗi bộ 1 cây [5, 6]. */
export const exactFiles = (
  sets: number,
  offcut = 10,
  stock = 6000,
  pattern: { a: number; b: number } = { a: 5, b: 6 },
): CutImportFileInput[] => cutFiles(cutSheet([{ ...pattern, bars: sets, offcut }], stock));

export interface Payload {
  target: CutImportTarget;
  workshopId: string;
  files: CutImportFileInput[];
  edits?: CutImportEdits;
  checkHash?: string;
}

export const bodyText = (res: Response): string => JSON.stringify(res.body ?? {});
export const messageOf = (res: Response): string => {
  const m = (res.body as { message?: unknown }).message;
  return Array.isArray(m) ? m.join(' | ') : typeof m === 'string' ? m : bodyText(res);
};
export const dataOf = <T>(res: Response): T => (res.body as { data: T }).data;

export async function eventually(check: () => Promise<void>, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

export async function createCutImportCtx(tag: string) {
  const segmentFlag = process.env.SEGMENT_STOCK_ENABLED;
  process.env.SEGMENT_STOCK_ENABLED = 'true';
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
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );
  await app.listen(0);
  const get = <T>(token: new (...args: never[]) => T): T => app.get(token, { strict: false });
  const prisma: PrismaServiceType = app.get(PRISMA_SERVICE);
  const ledger = get(StockLedgerService);
  const sfx = `${tag}-${Date.now()}`;
  const w = new P1World({ prisma, ledger }, sfx);

  // ---- cấu hình: giữ bản cũ để trả lại ----
  const oldConfig = await prisma.systemConfig.findUnique({ where: { id: 1 } });
  if (!oldConfig) {
    await prisma.systemConfig.create({ data: { id: 1, companyName: `Cong ty ${sfx}` } });
  }
  const setConfig = (data: Prisma.SystemConfigUpdateInput) =>
    prisma.systemConfig.update({ where: { id: 1 }, data });

  await w.init();
  const wa: WorkshopRef = w.ws;
  const wb = await w.makeWorkshop('B');

  const codeOf = async (id: bigint) =>
    (await prisma.workshop.findUniqueOrThrow({ where: { id }, select: { code: true } })).code;
  const codes = { a: await codeOf(wa.id), b: await codeOf(wb.id) };
  /** Nguồn bảng cắt theo mã xưởng; xưởng không nêu = ERP tự tính. */
  const setSources = (byCode: Record<string, 'SOLVER' | 'IMPORT'>) =>
    setConfig({ cutPlanSourceByWorkshop: byCode });
  /** Mọi xưởng đang có trong DB đều nhập bảng cắt từ tool. */
  const allImport = async () => {
    const all = await prisma.workshop.findMany({ select: { code: true } });
    await setSources(Object.fromEntries(all.map((x) => [x.code, 'IMPORT' as const])));
  };
  const resetConfig = () =>
    setConfig({
      cutPlanSourceByWorkshop: { [codes.a]: 'IMPORT', [codes.b]: 'IMPORT' },
      solverMaxWastePercentage: 1,
      solverStockLengths: [6000],
      solverMergeMaxSkus: 2,
    });
  await resetConfig();

  const group =
    (await prisma.materialGroup.findUnique({ where: { systemKey: 'STEEL_BAR' } })) ??
    (await prisma.materialGroup.create({
      data: { name: w.code('NBC-Sat'), systemKey: 'STEEL_BAR', codePrefix: 'SAT' },
    }));

  await prisma.permission.createMany({
    data: Object.values(PERMISSION_MODULES).flatMap((module) =>
      Object.values(PermissionAction).map((action) => ({ module, action })),
    ),
    skipDuplicates: true,
  });
  const createdRoles: string[] = [];
  const roleId = async (name: string): Promise<string> => {
    const { id, created } = await ensureRoleRow(prisma, name);
    if (created) createdRoles.push(id);
    for (const g of grantsOf(name)) {
      const perm = await prisma.permission.findUnique({
        where: {
          module_action: { module: g.module, action: g.action },
        },
      });
      if (perm) {
        await prisma.rolePermission.createMany({
          data: [{ roleId: id, permissionId: perm.id }],
          skipDuplicates: true,
        });
      }
    }
    return id;
  };

  const password = `Pw-${randomUUID()}`;
  const hash = await argon2.hash(password);
  const users = {} as Record<Who, string>;
  const tokens = {} as Record<Who, string>;
  for (const who of Object.keys(USER_SPECS) as Who[]) {
    const s = USER_SPECS[who];
    const username = `nbc-${who}-${sfx}`;
    const u = await prisma.user.create({
      data: {
        username,
        password: hash,
        firstName: who,
        lastName: 'NBC',
        statsStages: s.stats ? ['PHOI'] : [],
        ...(s.ws ? { workshopId: s.ws === 'A' ? wa.id : wb.id } : {}),
        roles: { create: [{ roleId: await roleId(s.role) }] },
      },
    });
    users[who] = u.id;
    w.ids.users.push(u.id);
    const res = await request(app.getHttpServer() as Parameters<typeof request>[0])
      .post('/api/v1/auth/login')
      .send({ username, password });
    if (res.status !== 200) throw new Error(`Đăng nhập thử thất bại (${who}): ${res.status}`);
    tokens[who] = dataOf<{ accessToken: string }>(res).accessToken;
  }

  // ---- HTTP ----
  const http = (who: Who, method: 'get' | 'post' | 'put' | 'delete', path: string) => {
    const server = app.getHttpServer() as Parameters<typeof request>[0];
    return request(server)[method](`/api/v1${path}`).set('Authorization', `Bearer ${tokens[who]}`);
  };
  /** Gửi như giao diện: file JSON trong multipart, trường "file". */
  const multipart = (who: Who, path: string, payload: unknown) =>
    http(who, 'post', path).attach('file', Buffer.from(JSON.stringify(payload)), 'bang-cat.json');
  const preview = (who: Who, payload: Payload) =>
    multipart(who, '/cutting-imports/preview', payload);
  const save = (who: Who, payload: Payload, key: string | null = randomUUID()) => {
    const req = multipart(who, '/cutting-imports', payload);
    return key === null ? req : req.set('Idempotency-Key', key);
  };

  // ---- dữ liệu ----
  const productIds: bigint[] = [];
  const opening = async (input: {
    materialId?: bigint;
    segmentSpecId?: bigint;
    qty: number;
    stockLengthMm?: number;
    warehouseId: bigint;
    out?: boolean;
  }) => {
    const { warehouseId, out, ...rest } = input;
    await ledger.postEntry({
      ...rest,
      fromWarehouseId: out ? warehouseId : w.supplierWhId,
      toWarehouseId: out ? w.supplierWhId : warehouseId,
      refType: StockLedgerRefType.OPENING_BALANCE,
      refId: `${sfx}-${randomUUID().slice(0, 8)}`,
      idempotencyKey: `nbc-${randomUUID()}`,
    });
  };

  const material = async (name: string, spec: string | null, steel: boolean, whId: bigint) => {
    const m = await prisma.material.create({
      data: {
        code: w.code(steel ? 'NBCSAT' : 'NBCTAM'),
        name,
        spec,
        unit: steel ? 'cay' : 'tam',
        warehouseId: whId,
        ...(steel ? { materialGroupId: group.id, steelSubGroup: SteelSubGroup.SOFTWARE } : {}),
      },
    });
    w.ids.materials.push(m.id);
    return m.id;
  };

  /** Bản định mức mới làm ACTIVE: `perA` đoạn 600, `perB` đoạn 450 mỗi bộ, 1 tấm mua ngoài. */
  const mkRevision = async (
    sku: Omit<Sku, 'revId'>,
    mats: { specA: bigint; specB: bigint; plateId: bigint; hand?: { spec: bigint; per: number } },
    perA = 5,
    perB = 6,
    /** Công đoạn của đoạn 600 (vd dập). */
    stepsA: ProcessStep[] = [],
  ): Promise<bigint> => {
    const rev = await prisma.bomRevision.create({
      data: { mfgProductId: sku.productId, revNo: sku.revNo, status: BomRevisionStatus.DRAFT },
    });
    w.extraBomRevisionIds.push(rev.id);
    const base = { bomRevisionId: rev.id, mfgProductId: sku.productId };
    for (const pieceId of [sku.steelPieceId, sku.platePieceId]) {
      await prisma.bomPiece.create({
        data: { bomRevisionId: rev.id, pieceId, qtyPerUnit: 1, needsHan: false, needsSon: false },
      });
    }
    for (const [segmentSpecId, qtyPerPiece, processSteps] of [
      [mats.specA, perA, stepsA],
      [mats.specB, perB, []],
      ...(mats.hand ? [[mats.hand.spec, mats.hand.per, []]] : []),
    ] as [bigint, number, ProcessStep[]][]) {
      await prisma.pieceBom.create({
        data: {
          ...base,
          pieceId: sku.steelPieceId,
          segmentSpecId,
          qtyPerPiece,
          processSteps,
        },
      });
    }
    await prisma.pieceMaterialYield.create({
      data: {
        ...base,
        pieceId: sku.platePieceId,
        materialId: mats.plateId,
        piecesPerBar: 1,
        qtyPerPiece: 1,
        processSteps: [],
      },
    });
    await prisma.bomRevision.updateMany({
      where: { mfgProductId: sku.productId, status: BomRevisionStatus.ACTIVE },
      data: { status: BomRevisionStatus.RETIRED },
    });
    await prisma.bomRevision.update({
      where: { id: rev.id },
      data: { status: BomRevisionStatus.ACTIVE },
    });
    return rev.id;
  };

  const mkBatch = async (
    opts: {
      skus?: number;
      qty?: number;
      stepsA?: ProcessStep[];
      /** Sắt V14 thay cho V15, thêm 1 cỡ ngắn: dài mm và số đoạn mỗi bộ. */
      handCut?: { mm: number; per: number };
    } = {},
  ): Promise<Batch> => {
    const qty = opts.qty ?? 10;
    const materialId = await material(
      'Sắt vuông 6zem',
      opts.handCut ? '14' : '15',
      true,
      wa.phoiWhId,
    );
    const plateId = await material('Tam mua ngoai', null, false, w.outWhId);
    const specs: bigint[] = [];
    for (const cutLengthMm of [600, 450, ...(opts.handCut ? [opts.handCut.mm] : [])]) {
      const s = await prisma.segmentSpec.create({ data: { materialId, cutLengthMm } });
      w.ids.specs.push(s.id);
      specs.push(s.id);
    }
    const [specA, specB, specHand] = specs;
    const skus: Sku[] = [];
    const itemIds: bigint[] = [];
    for (let i = 0; i < (opts.skus ?? 1); i += 1) {
      const code = w.code('NBCSKU');
      const product = await prisma.mfgProduct.create({
        data: { factoryCode: code, name: `SP nhap cat ${code}` },
      });
      productIds.push(product.id);
      const pieces: bigint[] = [];
      for (const pieceNumber of [1, 2]) {
        const piece = await prisma.piece.create({
          data: {
            mfgProductId: product.id,
            code: w.code('NBCM'),
            groupNumber: 1,
            pieceNumber,
            name: `Manh ${pieceNumber}`,
          },
        });
        w.ids.pieces.push(piece.id);
        pieces.push(piece.id);
      }
      const base = {
        productId: product.id,
        code,
        steelPieceId: pieces[0],
        platePieceId: pieces[1],
        revNo: 1,
      };
      const hand = opts.handCut && { spec: specHand, per: opts.handCut.per };
      const mats = { specA, specB, plateId, hand };
      skus.push({ ...base, revId: await mkRevision(base, mats, 5, 6, opts.stepsA) });
      const item = await prisma.productionInvoiceItem.create({
        data: { mfgProductId: product.id, quantity: qty, lsxCode: w.code('NBCLSX') },
      });
      w.ids.items.push(item.id);
      itemIds.push(item.id);
    }
    return { materialId, specA, specB, specHand, plateId, skus, itemIds, qty };
  };

  const payloadFor = (
    b: Batch,
    files: CutImportFileInput[],
    extra: Partial<Payload> = {},
  ): Payload => ({
    target: { productionInvoiceItemIds: b.itemIds.map(String) },
    workshopId: wa.id.toString(),
    files,
    ...extra,
  });

  const cutting = get(CuttingProposalsService);
  const invoices = get(ProductionInvoicesService);

  const piOfItem = async (itemId: bigint): Promise<bigint> => {
    const item = await prisma.productionInvoiceItem.findUniqueOrThrow({ where: { id: itemId } });
    return item.productionInvoiceId!;
  };

  /** KHSX tạo lệnh từ bảng cắt đã lưu (cắt riêng hoặc gộp). */
  const createInvoice = async (b: Batch, proposalId: string): Promise<bigint> => {
    if (b.itemIds.length === 1) {
      await invoices.claimSolo(b.itemIds[0].toString(), { cuttingProposalId: proposalId });
    } else {
      await invoices.mergeItems(
        { productionInvoiceItemIds: b.itemIds.map(String), cuttingProposalId: proposalId },
        users.khsx,
      );
    }
    const piId = await piOfItem(b.itemIds[0]);
    w.ids.pis.push(piId);
    return piId;
  };
  const sendToBoss = (piId: bigint) =>
    invoices.sendBatchToBossByPlanner(
      piId.toString(),
      'tp-nbc',
      'Kho TP nhap cat',
      undefined,
      users.khsx,
    );
  const bossApprove = (b: Batch, piId: bigint) =>
    b.itemIds.length === 1
      ? invoices.approveItem(piId.toString(), b.itemIds[0].toString(), users.boss)
      : invoices.approveBatch(piId.toString(), users.boss);

  /** Xem trước rồi lưu bằng thống kê xưởng A; khẳng định cả hai bước đều được. */
  const importOk = async (payload: Payload, who: Who = 'statsA') => {
    const seen = await preview(who, payload);
    expect([seen.status, messageOf(seen)]).toEqual([expect.toBeOk(), expect.any(String)]);
    const check = dataOf<{ checkHash: string; canSave: boolean; blocks: unknown[] }>(seen);
    expect(check.blocks).toEqual([]);
    expect(check.canSave).toBe(true);
    const res = await save(who, { ...payload, checkHash: check.checkHash });
    expect([res.status, res.status < 300 ? '' : messageOf(res)]).toEqual([expect.toBeOk(), '']);
    return dataOf<{ id: string; status: string }>(res);
  };

  /** Lệnh đi hết vòng: nhập bảng -> tạo lệnh -> gửi Sếp -> Sếp duyệt. */
  const approvedInvoice = async (b: Batch, files = exactFiles(b.qty * b.itemIds.length)) => {
    const saved = await importOk(payloadFor(b, files));
    const piId = await createInvoice(b, saved.id);
    await sendToBoss(piId);
    await bossApprove(b, piId);
    return { piId, planId: BigInt(saved.id) };
  };

  /** Lệnh đã duyệt, có lệnh sản xuất mà KHÔNG còn phương án cắt nào (bị bỏ lúc nạp lại định mức...). */
  const orphanInvoice = async (
    b: Batch,
    merged: boolean,
    withOrders = true,
    workshopId: bigint = wa.id,
  ) => {
    const pi = await prisma.productionInvoice.create({
      data: { code: w.code('NBCPI'), isMerged: merged },
    });
    w.ids.pis.push(pi.id);
    for (const [i, itemId] of b.itemIds.entries()) {
      await prisma.productionInvoiceItem.update({
        where: { id: itemId },
        data: {
          productionInvoiceId: pi.id,
          workshopId,
          prodApprovalStatus: withOrders ? 'APPROVED' : 'WAITING_BOSS',
          decidedAt: withOrders ? new Date(Date.now() - 3_600_000) : null,
        },
      });
      if (!withOrders) continue;
      await prisma.productionOrder.create({
        data: {
          poNumber: w.code('NBCPO'),
          productionInvoiceItemId: itemId,
          mfgProductId: b.skus[i].productId,
          bomRevisionId: b.skus[i].revId,
          quantity: b.qty,
        },
      });
    }
    return pi.id;
  };

  const orderIdsOf = async (piId: bigint): Promise<bigint[]> =>
    (
      await prisma.productionOrder.findMany({
        where: { productionInvoiceItem: { productionInvoiceId: piId } },
        orderBy: { productionInvoiceItemId: 'asc' },
        select: { id: true },
      })
    ).map((o) => o.id);

  // ---- đọc số thật ----
  const plansOf = (b: Batch) =>
    prisma.cuttingProposal.findMany({
      where: {
        OR: [
          { lines: { some: { materialId: b.materialId } } },
          { items: { some: { productionInvoiceItemId: { in: b.itemIds } } } },
        ],
      },
      orderBy: { id: 'asc' },
    });
  const planOf = (id: bigint | string) =>
    prisma.cuttingProposal.findUniqueOrThrow({
      where: { id: BigInt(id) },
      include: { lines: { include: { patterns: true } } },
    });
  const buyLines = async (materialId: bigint) =>
    (
      await prisma.purchaseProposalItem.findMany({
        where: { materialId },
        orderBy: { id: 'asc' },
      })
    )
      .filter((r) => r.buyQty.toNumber() > 0)
      .map((r) => ({ buy: r.buyQty.toNumber(), length: r.stockLengthMm }));
  const bought = async (materialId: bigint) =>
    (await buyLines(materialId)).reduce((s, r) => s + r.buy, 0);
  const holds = async (materialId: bigint) =>
    (
      await prisma.stockReservation.findMany({
        where: { materialId, status: 'ACTIVE' },
        orderBy: { id: 'asc' },
      })
    ).map((r) => ({ qty: r.quantity.toNumber(), length: r.stockLengthMm }));
  const markOf = async (piId: bigint) =>
    (await prisma.productionInvoice.findUniqueOrThrow({ where: { id: piId } })).cutReimportAt;
  const notices = (type: string, entityId: bigint | string) =>
    prisma.notification.findMany({
      where: { type, entityId: entityId.toString() },
      include: { recipients: true },
    });

  const cleanup = async (): Promise<void> => {
    try {
      await (cutting as unknown as { solveQueueTail: Promise<void> }).solveQueueTail;
      const { materials } = w.ids;
      const items = await prisma.productionInvoiceItem.findMany({
        where: { id: { in: w.ids.items } },
        select: { productionInvoiceId: true },
      });
      for (const it of items) {
        if (it.productionInvoiceId && !w.ids.pis.includes(it.productionInvoiceId)) {
          w.ids.pis.push(it.productionInvoiceId);
        }
      }
      const { pis } = w.ids;
      const orders = await prisma.productionOrder.findMany({
        where: { productionInvoiceItem: { id: { in: w.ids.items } } },
        select: { id: true },
      });
      w.ids.orders.push(...orders.map((o) => o.id));
      const planIds = (
        await prisma.cuttingProposal.findMany({
          where: {
            OR: [
              { requestedById: { in: w.ids.users } },
              { productionInvoiceId: { in: pis } },
              { productionOrderId: { in: w.ids.orders } },
              { lines: { some: { materialId: { in: materials } } } },
            ],
          },
          select: { id: true },
        })
      ).map((p) => p.id);
      const ppIds = (
        await prisma.purchaseProposal.findMany({
          where: { productionInvoiceId: { in: pis } },
          select: { id: true },
        })
      ).map((p) => p.id);
      // Phiếu xuất kho lập trong ca kiểm.
      const slipOf = { createdById: { in: w.ids.users } };
      await prisma.issueSlipLine.deleteMany({ where: { slip: slipOf } });
      await prisma.issueSlip.deleteMany({ where: slipOf });
      await prisma.notification.deleteMany({
        where: {
          OR: [
            { entityType: 'PRODUCTION_INVOICE', entityId: { in: pis.map(String) } },
            { entityType: 'CUTTING_PROPOSAL', entityId: { in: planIds.map(String) } },
            { entityType: 'PURCHASE_PROPOSAL', entityId: { in: ppIds.map(String) } },
            { entityType: 'PRODUCTION_ORDER', entityId: { in: w.ids.orders.map(String) } },
            { recipients: { some: { userId: { in: w.ids.users } } } },
          ],
        },
      });
      await prisma.bossDigestItem.deleteMany({ where: { entityId: { in: pis.map(String) } } });
      await prisma.productionOrderCancelRequest.deleteMany({
        where: { productionOrderId: { in: w.ids.orders } },
      });
      const ofMaterials = { materialId: { in: materials } };
      await prisma.purchaseReceiptLog.deleteMany({ where: { item: ofMaterials } });
      await prisma.purchaseReceipt.deleteMany({ where: ofMaterials });
      await prisma.reservedSlipCode.deleteMany({ where: { createdById: { in: w.ids.users } } });
      await prisma.purchaseProposalItem.deleteMany({
        where: { OR: [{ proposalId: { in: ppIds } }, ofMaterials] },
      });
      await prisma.purchaseProposal.deleteMany({ where: { id: { in: ppIds } } });
      await prisma.stockReservation.deleteMany({ where: { materialId: { in: materials } } });
      await prisma.segmentReservation.deleteMany({
        where: { segmentSpecId: { in: w.ids.specs } },
      });
      await prisma.cuttingPlanCoverage.deleteMany({
        where: { cuttingProposalId: { in: planIds } },
      });
      const ofPlans = { line: { cuttingProposalId: { in: planIds } } };
      await prisma.cuttingProposalPatternSegment.deleteMany({ where: { pattern: ofPlans } });
      await prisma.cuttingProposalPattern.deleteMany({ where: ofPlans });
      await prisma.cuttingProposalLine.deleteMany({
        where: { cuttingProposalId: { in: planIds } },
      });
      await prisma.cuttingProposalItem.deleteMany({
        where: { cuttingProposalId: { in: planIds } },
      });
      await prisma.cuttingProposal.deleteMany({ where: { id: { in: planIds } } });
      const ofWorkshops = { workshopId: { in: [wa.id, wb.id] } };
      await prisma.cutAllocationLog.deleteMany({ where: ofWorkshops });
      await prisma.cutAllocation.deleteMany({ where: ofWorkshops });
      await prisma.workstation.deleteMany({ where: ofWorkshops });
      // Bản định mức đang dùng / ngừng dùng bị trigger chặn sửa dòng con: trả về DRAFT trước khi dọn.
      await prisma.bomRevision.updateMany({
        where: { mfgProductId: { in: productIds } },
        data: { status: BomRevisionStatus.DRAFT },
      });
      await w.cleanup();
      await prisma.mfgProduct.deleteMany({ where: { id: { in: productIds } } });
      await purgeRoleRows(prisma, createdRoles);
    } finally {
      if (oldConfig) {
        await setConfig({
          cutPlanSourceByWorkshop: oldConfig.cutPlanSourceByWorkshop as Prisma.InputJsonValue,
          solverMaxWastePercentage: oldConfig.solverMaxWastePercentage,
          solverStockLengths: oldConfig.solverStockLengths as Prisma.InputJsonValue,
          solverMergeMaxSkus: oldConfig.solverMergeMaxSkus,
        });
      } else {
        await prisma.systemConfig.deleteMany({ where: { id: 1 } });
      }
      process.env.SEGMENT_STOCK_ENABLED = segmentFlag;
      await app.close();
    }
  };

  return {
    app,
    prisma,
    w,
    wa,
    wb,
    users,
    http,
    multipart,
    preview,
    save,
    importOk,
    mkBatch,
    mkRevision,
    opening,
    payloadFor,
    createInvoice,
    sendToBoss,
    bossApprove,
    approvedInvoice,
    orphanInvoice,
    orderIdsOf,
    piOfItem,
    plansOf,
    planOf,
    buyLines,
    bought,
    holds,
    markOf,
    notices,
    setConfig,
    resetConfig,
    codes,
    setSources,
    allImport,
    cutting,
    invoices,
    orders: get(ProductionOrdersService),
    cancellation: get(OrderCancellationService),
    reimport: get(CutReimportService),
    notifications: get(NotificationsService),
    solver: get(SolverClientService),
    cleanup,
  };
}

export type CutImportCtx = Awaited<ReturnType<typeof createCutImportCtx>>;
