import { randomUUID } from 'crypto';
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
import {
  CutBundleStatus,
  CutMachineClass,
  CuttingProposalStatus,
  MfgRole,
  MfgStage,
  PermissionAction,
  ProcessStep,
  ProductionBatchStatus,
  SolverMachine,
  WorkstationKind,
} from '../../src/generated/prisma/client';
import { NotificationsService } from '../../src/modules/notifications/notifications.service';
import { StockLedgerService } from '../../src/modules/stock/stock-ledger.service';
import { PRISMA_SERVICE, PrismaServiceType } from '../../src/prisma/prisma.service';
import { RealtimeService } from '../../src/realtime/realtime.service';
import { ApiEnvelope } from '../api-envelope.type';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../test-db.constants';
import { P1World, WorkshopRef, World, ensureRoleRow, purgeRoleRows } from './p1-kcs.fixture';

/**
 * Dữ liệu + khung HTTP chung cho test tích hợp / API gói 2 "thống kê nhập sản lượng thay công nhân" (08/12/2026).
 * Kế hoạch test QA mục 7.1: app Nest THẬT (AppModule) + supertest trên DB test; xưởng WA (sẽ bật) / WB (tắt, sơn ở WA) do test tạo MỚI
 * (không đụng xưởng mặc định); vai tạo theo hằng số ROLE_GRANTS thật; mật khẩu thử sinh ngẫu nhiên lúc chạy, không ghi ở đâu.
 * Dọn đúng phần mình tạo (ở `cleanup()`).
 *
 * Tên trường / đường dẫn của hợp đồng mới (thiết kế mục 4 + 8) gom ở đầu file này để sửa 1 chỗ khi Lead đổi chữ.
 */
export const ENTRY = '/floor/entry';
export const SPEC_QTY = 10;

/** Câu hợp đồng (thiết kế mục 4 + 8). */
export const MSG = {
  workerBlocked: (workshopName: string) =>
    `Xưởng ${workshopName} đã chuyển sang thống kê nhập sản lượng; công nhân chỉ xem số của mình`,
  notStats: 'Tài khoản này không được nhập sản lượng thay công nhân',
  stageDenied: (stage: string) => `Tài khoản không được nhập cho tổ ${stage}`,
  notEnabled: (workshopName: string) => `Xưởng ${workshopName} chưa bật thống kê nhập thay`,
  pickWorker: 'Chọn công nhân đã làm',
  keyReused: 'Mã gửi này đã dùng cho một lần nhập khác',
} as const;

export type TkWho =
  | 'admin'
  | 'tkGop' // thủ kho gộp Phôi - Hàn: statsStages [PHOI, HAN], không xưởng
  | 'tkSon' // thủ kho Phụ kiện: statsStages [SON]
  | 'tkp2' // thống kê thứ 2: statsStages [PHOI]
  | 'thuKho' // thủ kho thường (WAREHOUSE_STAFF, không statsStages)
  | 'qlsxA' // QLSX gắn WA
  | 'qlsxB' // QLSX gắn WB
  | 'qlsx' // QLSX không xưởng
  | 'khsx'
  | 'kcs'
  | 'boss'
  | 'phoiStaff' // tài khoản tổ cũ (mfgRole PHOI, không xưởng)
  | 'hanStaff'
  | 'sonStaff'
  | 'A1'
  | 'A2'
  | 'A3' // isActive = false
  | 'A4' // lockedUntil tương lai
  | 'A5' // pinPending
  | 'H1'
  | 'H2'
  | 'S1'
  | 'B1' // Phôi, WB
  | 'HB1' // Hàn, WB
  | 'N1'; // Phôi, chưa gắn xưởng

interface UserSpec {
  role: string;
  mfg: MfgRole | null;
  ws: 'A' | 'B' | null;
  stats?: MfgStage[];
  inactive?: boolean;
  locked?: boolean;
  pinPending?: boolean;
}

const USER_SPECS: Record<TkWho, UserSpec> = {
  admin: { role: DEFAULT_ROLES.ADMIN, mfg: null, ws: null },
  tkGop: {
    role: BUSINESS_ROLES.WAREHOUSE_STAFF,
    mfg: null,
    ws: null,
    stats: [MfgStage.PHOI, MfgStage.HAN],
  },
  tkSon: { role: BUSINESS_ROLES.WAREHOUSE_STAFF, mfg: null, ws: null, stats: [MfgStage.SON] },
  tkp2: { role: BUSINESS_ROLES.WAREHOUSE_STAFF, mfg: null, ws: null, stats: [MfgStage.PHOI] },
  thuKho: { role: BUSINESS_ROLES.WAREHOUSE_STAFF, mfg: null, ws: null },
  qlsxA: { role: BUSINESS_ROLES.PRODUCTION_MANAGER, mfg: MfgRole.PRODUCTION_MANAGER, ws: 'A' },
  qlsxB: { role: BUSINESS_ROLES.PRODUCTION_MANAGER, mfg: MfgRole.PRODUCTION_MANAGER, ws: 'B' },
  qlsx: { role: BUSINESS_ROLES.PRODUCTION_MANAGER, mfg: MfgRole.PRODUCTION_MANAGER, ws: null },
  khsx: { role: BUSINESS_ROLES.PRODUCTION_PLANNER, mfg: null, ws: null },
  kcs: { role: BUSINESS_ROLES.KCS_STAFF, mfg: MfgRole.KCS, ws: null },
  boss: { role: BUSINESS_ROLES.BOSS, mfg: null, ws: null },
  phoiStaff: { role: BUSINESS_ROLES.PHOI_STAFF, mfg: MfgRole.PHOI, ws: null },
  hanStaff: { role: BUSINESS_ROLES.HAN_STAFF, mfg: MfgRole.HAN, ws: null },
  sonStaff: { role: BUSINESS_ROLES.SON_STAFF, mfg: MfgRole.SON, ws: null },
  A1: { role: BUSINESS_ROLES.FLOOR_WORKER, mfg: MfgRole.PHOI, ws: 'A' },
  A2: { role: BUSINESS_ROLES.FLOOR_WORKER, mfg: MfgRole.PHOI, ws: 'A' },
  A3: { role: BUSINESS_ROLES.FLOOR_WORKER, mfg: MfgRole.PHOI, ws: 'A', inactive: true },
  A4: { role: BUSINESS_ROLES.FLOOR_WORKER, mfg: MfgRole.PHOI, ws: 'A', locked: true },
  A5: { role: BUSINESS_ROLES.FLOOR_WORKER, mfg: MfgRole.PHOI, ws: 'A', pinPending: true },
  H1: { role: BUSINESS_ROLES.FLOOR_WORKER, mfg: MfgRole.HAN, ws: 'A' },
  H2: { role: BUSINESS_ROLES.FLOOR_WORKER, mfg: MfgRole.HAN, ws: 'A' },
  S1: { role: BUSINESS_ROLES.FLOOR_WORKER, mfg: MfgRole.SON, ws: 'A' },
  B1: { role: BUSINESS_ROLES.FLOOR_WORKER, mfg: MfgRole.PHOI, ws: 'B' },
  HB1: { role: BUSINESS_ROLES.FLOOR_WORKER, mfg: MfgRole.HAN, ws: 'B' },
  N1: { role: BUSINESS_ROLES.FLOOR_WORKER, mfg: MfgRole.PHOI, ws: null },
};

export type TkMachine = 'L1' | 'T1' | 'U1' | 'P1' | 'L2' | 'HA1' | 'SA1' | 'SR1' | 'LB1' | 'HB';

interface MachineSpec {
  ws: 'A' | 'B';
  stage: MfgStage;
  kind: WorkstationKind;
  step?: ProcessStep;
  cut?: SolverMachine;
  inactive?: boolean;
}

const MACHINE_SPECS: Record<TkMachine, MachineSpec> = {
  L1: { ws: 'A', stage: MfgStage.PHOI, kind: WorkstationKind.CUT, cut: SolverMachine.laser },
  T1: { ws: 'A', stage: MfgStage.PHOI, kind: WorkstationKind.CUT, cut: SolverMachine.tu_dong },
  U1: { ws: 'A', stage: MfgStage.PHOI, kind: WorkstationKind.STEP, step: ProcessStep.UON },
  P1: { ws: 'A', stage: MfgStage.PHOI, kind: WorkstationKind.PIECE },
  L2: {
    ws: 'A',
    stage: MfgStage.PHOI,
    kind: WorkstationKind.CUT,
    cut: SolverMachine.laser,
    inactive: true,
  },
  HA1: { ws: 'A', stage: MfgStage.HAN, kind: WorkstationKind.PIECE },
  SA1: { ws: 'A', stage: MfgStage.SON, kind: WorkstationKind.PIECE },
  SR1: { ws: 'A', stage: MfgStage.PHOI, kind: WorkstationKind.STEEL_RECEIVE },
  LB1: { ws: 'B', stage: MfgStage.PHOI, kind: WorkstationKind.CUT, cut: SolverMachine.laser },
  HB: { ws: 'B', stage: MfgStage.HAN, kind: WorkstationKind.PIECE },
};

export interface MachineRef {
  id: bigint;
  token: string;
  code: string;
}

/** Lệnh cắt: PI có 1 SKU (quantity = SPEC_QTY mặc định), sắt đã nhận 2 lô, dòng chia trên máy. */
export interface CutWorld extends World {
  orderId: bigint;
  issueIds: bigint[];
}

type Method = 'get' | 'post' | 'patch' | 'delete';

export interface TkCtx {
  app: INestApplication;
  prisma: PrismaServiceType;
  w: P1World;
  wa: WorkshopRef;
  wb: WorkshopRef;
  notifications: NotificationsService;
  tokens: Partial<Record<TkWho, string>>;
  userIds: Record<TkWho, string>;
  userName: (who: TkWho) => string;
  machines: Record<TkMachine, MachineRef>;
  call: (
    who: TkWho,
    method: Method,
    path: string,
    body?: object,
    headers?: Record<string, string>,
  ) => request.Test;
  /** Bật / tắt công tắc xưởng bằng prisma (route Admin thử ở HT1). */
  setSwitch: (ws: 'A' | 'B', enabled: boolean) => Promise<void>;
  key: (tag?: string) => string;
  newCutWorld: (opts?: {
    ws?: 'A' | 'B';
    qty?: number;
    machines?: Array<'L1' | 'T1' | 'LB1'>;
    allocate?: boolean;
    issues?: number;
  }) => Promise<CutWorld>;
  /** Phôi đạt KCS (đợt cắt QC_PASSED, không phiếu chấm) -> Hàn thấy lệnh. */
  seedPhoiPass: (world: World, qty?: number) => Promise<void>;
  /** Khung Hàn đạt KCS (2 mảnh Hàn) -> Sơn thấy lệnh. */
  seedHanPass: (world: World, qty?: number) => Promise<void>;
  /** Ghi 1 dòng bất kỳ vào danh sách dọn (id user tạo thêm trong test). */
  trackUser: (id: string) => void;
  cleanup: () => Promise<void>;
}

/** Quyền (module:action) mà hằng số cấp cho 1 vai - cùng cách seed.ts dựng (chép từ bo-hang-doi.fixture.ts). */
function grantsOf(role: string): Array<{ module: string; action: PermissionAction }> {
  const allActions = Object.values(PermissionAction);
  if (role === BUSINESS_ROLES.BOSS || role === DEFAULT_ROLES.ADMIN) {
    return Object.values(PERMISSION_MODULES).flatMap((module) =>
      (role === DEFAULT_ROLES.ADMIN
        ? allActions
        : [PermissionAction.VIEW, PermissionAction.APPROVE]
      ).map((action) => ({ module, action })),
    );
  }
  const grants: ModuleGrant[] = [
    ...UNIVERSAL_BUSINESS_GRANTS,
    ...(ROLE_GRANTS[role as keyof typeof ROLE_GRANTS] ?? []),
  ];
  return grants.flatMap((g) =>
    (g.actions === 'ALL' ? allActions : g.actions).map((action) => ({ module: g.module, action })),
  );
}

export const dataOf = <T>(res: request.Response): T => (res.body as ApiEnvelope<T>).data;
export const bodyText = (res: request.Response): string => JSON.stringify(res.body);

/** Thông điệp lỗi của 1 response (chuỗi hoặc mảng). */
export function messageOf(res: request.Response): string {
  const m = (res.body as { message?: string | string[] }).message;
  return Array.isArray(m) ? m.join(' | ') : (m ?? bodyText(res));
}

export async function createTkCtx(tag: string, opts: { realEmit?: boolean } = {}): Promise<TkCtx> {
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
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.init();
  const prisma: PrismaServiceType = app.get(PRISMA_SERVICE);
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
  const wa = w.ws; // xưởng A của world = WA (bật công tắc trong từng ca)
  const wb = await w.makeWorkshop('B');
  // 09/12/2026: xưởng mới mặc định BẬT thống kê nhập; fixture ghim cả 2 xưởng TẮT để các ca tự bật / tắt bằng `setSwitch` như trước.
  await prisma.workshop.updateMany({
    where: { id: { in: [wa.id, wb.id] } },
    data: { statsEntryEnabled: false },
  });
  await prisma.workshop.update({ where: { id: wb.id }, data: { paintWorkshopId: wa.id } });

  const password = `Pw-${randomUUID()}`;
  const createdRoleIds: string[] = [];
  const extraUserIds: string[] = [];
  const userIds = {} as Record<TkWho, string>;
  const names = {} as Record<TkWho, string>;
  const tokens: Partial<Record<TkWho, string>> = {};
  const server = () => app.getHttpServer() as Parameters<typeof request>[0];
  const wsId = (k: 'A' | 'B' | null): bigint | undefined =>
    k === 'A' ? wa.id : k === 'B' ? wb.id : undefined;

  const ensureRole = async (name: string): Promise<string> => {
    const { id, created } = await ensureRoleRow(prisma, name);
    if (!created) return id;
    createdRoleIds.push(id);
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
    return id;
  };

  const hash = await argon2.hash(password);
  for (const who of Object.keys(USER_SPECS) as TkWho[]) {
    const s = USER_SPECS[who];
    const roleId = await ensureRole(s.role);
    const username = `tk-${who}-${sfx}`;
    const workshopId = wsId(s.ws);
    const first = `${who}x${randomUUID().slice(0, 4)}`;
    const u = await prisma.user.create({
      data: {
        username,
        password: hash,
        firstName: first,
        lastName: 'TK',
        mfgRole: s.mfg,
        warehouseScope: 'phoi-son-han',
        statsStages: s.stats ?? [],
        isActive: !s.inactive,
        pinPending: s.pinPending === true,
        lockedUntil: s.locked ? new Date(Date.now() + 3_600_000) : null,
        ...(workshopId ? { workshopId } : {}),
        roles: { create: [{ roleId }] },
      },
    });
    userIds[who] = u.id;
    names[who] = `TK ${first}`;
    if (s.inactive || s.locked || s.pinPending) continue;
    const res = await request(server()).post('/api/v1/auth/login').send({ username, password });
    if (res.status !== 200) throw new Error(`Đăng nhập thử thất bại (${who}): ${res.status}`);
    tokens[who] = (res.body as ApiEnvelope<{ accessToken: string }>).data.accessToken;
  }

  const call: TkCtx['call'] = (who, method, path, body, headers) => {
    const req = request(server())[method](`/api/v1${path}`);
    req.set('Authorization', `Bearer ${tokens[who]}`);
    for (const [k, v] of Object.entries(headers ?? {})) req.set(k, v);
    return body ? req.send(body) : req;
  };

  // ---- máy ----
  const machines = {} as Record<TkMachine, MachineRef>;
  const machineIds: bigint[] = [];
  for (const m of Object.keys(MACHINE_SPECS) as TkMachine[]) {
    const s = MACHINE_SPECS[m];
    const token = `tk-${sfx}-${randomUUID()}`;
    const st = await prisma.workstation.create({
      data: {
        code: w.code(`TKMC-${m}`),
        name: `May ${m}`,
        stage: s.stage,
        kind: s.kind,
        qrToken: token,
        workshopId: s.ws === 'A' ? wa.id : wb.id,
        isActive: !s.inactive,
        ...(s.step ? { processStep: s.step } : {}),
        ...(s.cut ? { cutMachineType: s.cut } : {}),
      },
    });
    machineIds.push(st.id);
    machines[m] = { id: st.id, token, code: st.code };
  }

  const setSwitch: TkCtx['setSwitch'] = async (k, enabled) => {
    await prisma.workshop.update({
      where: { id: k === 'A' ? wa.id : wb.id },
      data: { statsEntryEnabled: enabled },
    });
  };

  let keySeq = 0;
  const key = (t = 'k'): string =>
    `tk-${t}-${Date.now()}-${(keySeq += 1)}-${randomUUID().slice(0, 6)}`;

  // ---- lệnh cắt + dòng chia ----
  const proposalIds: bigint[] = [];
  const allocatedWorkshopIds = new Set<bigint>();
  const newCutWorld: TkCtx['newCutWorld'] = async (o = {}) => {
    const which = o.ws ?? 'A';
    const wsRef = which === 'A' ? wa : wb;
    const qty = o.qty ?? SPEC_QTY;
    const world = await w.newInvoice({ quantities: [qty], workshopId: wsRef.id });
    const issueIds: bigint[] = [];
    for (let i = 0; i < (o.issues ?? 2); i += 1) issueIds.push(await w.newIssue(world.piId));
    if (o.allocate !== false) {
      const onMachines = o.machines ?? (which === 'A' ? ['L1', 'T1'] : ['LB1']);
      const proposal = await prisma.cuttingProposal.create({
        data: { productionInvoiceId: world.piId, status: CuttingProposalStatus.APPROVED },
      });
      proposalIds.push(proposal.id);
      const line = await prisma.cuttingProposalLine.create({
        data: {
          cuttingProposalId: proposal.id,
          materialId: w.steelId,
          bestStockLengthMm: 6000,
          totalBars: 10 * onMachines.length,
          machine: SolverMachine.laser,
        },
      });
      let seq = 1;
      for (const m of onMachines) {
        const pattern = await prisma.cuttingProposalPattern.create({
          data: {
            lineId: line.id,
            patternIndex: seq,
            barCount: 10,
            segments: {
              create: [
                { segmentSpecId: w.spec441, countPerBar: 1 },
                { segmentSpecId: w.spec355, countPerBar: 1 },
              ],
            },
          },
        });
        const wsOfMachine = wsRef.id;
        allocatedWorkshopIds.add(wsOfMachine);
        await prisma.cutAllocation.create({
          data: {
            workshopId: wsOfMachine,
            workstationId: machines[m].id,
            productionInvoiceId: world.piId,
            cuttingProposalId: proposal.id,
            patternId: pattern.id,
            machineClass: m === 'L1' ? CutMachineClass.LASER : CutMachineClass.TU_DONG,
            barCount: 10,
            seq,
          },
        });
        seq += 1;
      }
    }
    return { ...world, orderId: world.orderIds[0], issueIds };
  };

  const seedPhoiPass: TkCtx['seedPhoiPass'] = async (world, qty = 6) => {
    const issue = await w.newIssue(world.piId);
    await w.seedCutBundle(issue, world, {
      segs: [{ specId: w.spec441, qty }],
      status: CutBundleStatus.QC_PASSED,
      withReport: false,
    });
  };

  const seedHanPass: TkCtx['seedHanPass'] = async (world, qty = SPEC_QTY) => {
    for (const pieceId of [w.pieceHan, w.pieceHan4]) {
      await w.seedPieceBatch(world, {
        pieceId,
        stage: MfgStage.HAN,
        qty,
        status: ProductionBatchStatus.QC_DONE,
        withReport: false,
      });
    }
  };

  const cleanup = async (): Promise<void> => {
    const piIds = w.ids.pis;
    const mineUsers = [...Object.values(userIds), ...extraUserIds];
    if (piIds.length > 0) {
      await prisma.floorReportLine.deleteMany({
        where: { floorReport: { productionInvoiceId: { in: piIds } } },
      });
      await prisma.floorReport.deleteMany({ where: { productionInvoiceId: { in: piIds } } });
      await prisma.cutAllocationLog.deleteMany({ where: { productionInvoiceId: { in: piIds } } });
      await prisma.cutAllocation.deleteMany({ where: { productionInvoiceId: { in: piIds } } });
    }
    if (proposalIds.length > 0) {
      await prisma.cuttingProposalPatternSegment.deleteMany({
        where: { pattern: { line: { cuttingProposalId: { in: proposalIds } } } },
      });
      await prisma.cuttingProposalPattern.deleteMany({
        where: { line: { cuttingProposalId: { in: proposalIds } } },
      });
      await prisma.cuttingProposalLine.deleteMany({
        where: { cuttingProposalId: { in: proposalIds } },
      });
      await prisma.cuttingProposal.deleteMany({ where: { id: { in: proposalIds } } });
    }
    if (machineIds.length > 0) {
      await prisma.floorReport.deleteMany({ where: { workstationId: { in: machineIds } } });
      await prisma.workstation.deleteMany({ where: { id: { in: machineIds } } });
    }
    if (mineUsers.length > 0) {
      await prisma.notification.deleteMany({
        where: { recipients: { some: { userId: { in: mineUsers } } } },
      });
      await prisma.auditLog.deleteMany({ where: { userId: { in: mineUsers } } });
      await prisma.floorReport.deleteMany({
        where: { OR: [{ reportedById: { in: mineUsers } }, { workerId: { in: mineUsers } }] },
      });
    }
    await prisma.workshop.update({ where: { id: wb.id }, data: { paintWorkshopId: null } });
    await w.cleanup();
    if (mineUsers.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: mineUsers } } });
    }
    if (createdRoleIds.length > 0) await purgeRoleRows(prisma, createdRoleIds);
    emitSpy.mockRestore();
    await app.close();
  };

  return {
    app,
    prisma,
    w,
    wa,
    wb,
    notifications,
    tokens,
    userIds,
    userName: (who) => names[who],
    machines,
    call,
    setSwitch,
    key,
    newCutWorld,
    seedPhoiPass,
    seedHanPass,
    trackUser: (id) => extraUserIds.push(id),
    cleanup,
  };
}

/** Dòng sổ báo của 1 PI (kèm số dòng) - đọc bằng prisma, dùng so khớp "ai làm / ai nhập". */
export async function floorRows(prisma: PrismaServiceType, piId: bigint) {
  const rows = await prisma.floorReport.findMany({
    where: { productionInvoiceId: piId },
    orderBy: { id: 'asc' },
    include: { lines: true },
  });
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    reportedById: r.reportedById,
    workerId: r.workerId,
    workstationId: r.workstationId,
    cutBundleId: r.cutBundleId,
    stepBatchId: r.stepBatchId,
    productionBatchId: r.productionBatchId,
    reversalOfId: r.reversalOfId,
    qty: r.lines.reduce((s, l) => s + l.qty, 0),
  }));
}

/** Body báo cắt: SKU + sắt + số theo cỡ (mm 441 / 355). */
export function cutBody(
  c: TkCtx,
  world: CutWorld,
  lines: Array<{ spec: 'spec441' | 'spec355'; qty: number }>,
  workerId?: string,
): Record<string, unknown> {
  return {
    productionInvoiceId: world.piId.toString(),
    productionOrderId: world.orderId.toString(),
    materialId: c.w.steelId.toString(),
    segments: lines.map((l) => ({ segmentSpecId: c.w[l.spec].toString(), qty: l.qty })),
    ...(workerId ? { workerId } : {}),
  };
}

/** Body báo mảnh (Hàn / Sơn / Phôi PIECE). */
export function pieceBody(
  world: World,
  pieceId: bigint,
  qty: number,
  workerId?: string,
): Record<string, unknown> {
  return {
    productionInvoiceId: world.piId.toString(),
    productionOrderId: world.orderIds[0].toString(),
    pieceId: pieceId.toString(),
    qty,
    ...(workerId ? { workerId } : {}),
  };
}

/** Gọi route nhập (thống kê) cho 1 máy. */
export function entryReport(
  c: TkCtx,
  who: TkWho,
  machine: TkMachine,
  body: Record<string, unknown>,
  key?: string,
): request.Test {
  return c.call(who, 'post', `${ENTRY}/workstations/${c.machines[machine].id}/reports`, body, {
    'Idempotency-Key': key ?? c.key('e'),
  });
}

/** Gọi route báo QR cũ cho 1 máy. */
export function scanReport(
  c: TkCtx,
  who: TkWho,
  machine: TkMachine,
  body: Record<string, unknown>,
  key?: string,
): request.Test {
  return c.call(who, 'post', `/floor/scan/${c.machines[machine].token}/reports`, body, {
    'Idempotency-Key': key ?? c.key('s'),
  });
}

/**
 * Giữ các câu khoá (BEGIN + câu SQL) ở kết nối thứ hai trong lúc chạy `fn`, rồi COMMIT. Khác `raceWith`: không đợi lời gọi "chờ khoá" -
 * dùng cho khoá try-lock (lời gọi không chờ mà báo 409 ngay).
 */
export async function holdLock<T>(holdSql: string[], fn: () => Promise<T>): Promise<T> {
  const u = new URL(TEST_DATABASE_URL);
  u.search = '';
  const client = new Client({ connectionString: u.toString() });
  await client.connect();
  let committed = false;
  try {
    await client.query('BEGIN');
    for (const sql of holdSql) await client.query(sql);
    const out = await fn();
    await client.query('COMMIT');
    committed = true;
    return out;
  } finally {
    if (!committed) await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  }
}

/** Khoá chống trùng (try-lock) của 1 Idempotency-Key trong phạm vi floor_reports. */
export const idemLockSql = (k: string): string =>
  `SELECT pg_advisory_xact_lock(hashtext('idem:floor_reports'), hashtext('${k}'))`;
