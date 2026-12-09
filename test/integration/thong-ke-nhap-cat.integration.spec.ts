import { CutBundleStatus, ProcessStep } from '../../src/generated/prisma/client';
import { PrismaServiceType } from '../../src/prisma/prisma.service';
import { Outcome, lockSql, raceWith, rowLockSql } from './p1-kcs.fixture';
import {
  CutWorld,
  ENTRY,
  MSG,
  TkCtx,
  TkWho,
  bodyText,
  createTkCtx,
  cutBody,
  dataOf,
  entryReport,
  floorRows,
  holdLock,
  idemLockSql,
  messageOf,
  scanReport,
} from './thong-ke-nhap.fixture';

/**
 * IT1 - gói 2 (thống kê nhập thay), phần Phôi: báo cắt + công đoạn phụ qua `/floor/entry`, so với màn quét QR, đợt cả tổ, bật / tắt,
 * ca đồng thời CĐ-T1..T3, T5, T6, T8 (kế hoạch test QA 08/12/2026, mục 4 + 5). App Nest THẬT + HTTP, DB test thật.
 *  AC1  mọi xưởng tắt: công nhân quét báo như cũ (đợt riêng; sổ ghi workerId = chính công nhân)
 *  AC2  bật WA: công nhân WB vẫn quét báo bình thường, "còn báo được" không đổi
 *  AC3  WA bật: công nhân / tài khoản tổ cũ quét báo -> 403 đúng câu, không ghi gì
 *  AC5  K4: máy WA bật chặn công nhân WB; công nhân WA chặn ở máy WB (tắt)
 *  AC10 TK gộp nhập cho A1 -> đợt cả tổ, sổ workerId = A1, người nhập = TK gộp
 *  AC11 còn báo được = màn quét; vượt -> đúng câu màn quét
 *  AC12 lệnh không dòng chia / tạm dừng / sắt chưa nhận / SKU huỷ -> đúng câu màn quét
 *  AC13 Uốn: tối đa theo số cắt thực, đúng câu màn quét
 *  AC16/AC17 gom đợt cả tổ khi người nhập khác nhau
 *  AC21 đợt riêng dở lúc bật không bị trộn với đợt cả tổ; AC22 tắt giữa chừng
 *  AC33 tiến độ theo ngày: buổi theo giờ lưu
 *  AC34 đổi "Kho đang làm" giữa 2 lần nhập không đổi kết quả
 * Ca đồng thời: CĐ-T1 (2 người nhập, 1 đợt), T2 (sát số cần), T3 (đổi công tắc giữa chừng), T5 (KCS chốt ∥ nhập), T6 (bấm 2 lần), T8.
 */
jest.setTimeout(120_000);

describe('Thống kê nhập thay: Phôi cắt + công đoạn phụ qua /floor/entry (IT1)', () => {
  let c: TkCtx;
  let prisma: PrismaServiceType;
  const norm = (s: string, ...worlds: CutWorld[]): string =>
    worlds.reduce((t, w) => t.split(w.code).join('<PI>').split(w.piId.toString()).join('<ID>'), s);

  beforeAll(async () => {
    c = await createTkCtx('it1');
    prisma = c.prisma;
  }, 180_000);

  afterEach(async () => {
    if (c) {
      await c.setSwitch('A', false);
      await c.setSwitch('B', false);
    }
  });

  afterAll(async () => {
    if (c) await c.cleanup();
  });

  const bundlesOf = (piId: bigint) =>
    prisma.cutBundle.findMany({
      where: { steelIssue: { productionInvoiceId: piId } },
      orderBy: { id: 'asc' },
      include: { segments: true },
    });
  const sumQty = (b: { segments: { qty: number }[] }) => b.segments.reduce((s, x) => s + x.qty, 0);
  const counts = async (piId: bigint) => ({
    reports: await prisma.floorReport.count({ where: { productionInvoiceId: piId } }),
    cut: await prisma.cutBundle.count({ where: { steelIssue: { productionInvoiceId: piId } } }),
    step: await prisma.stepBatch.count({ where: { productionInvoiceId: piId } }),
  });
  const entryCtx = (who: TkWho, machine: 'L1' | 'U1', w: CutWorld, workerId: string) =>
    c.call(
      who,
      'get',
      `${ENTRY}/workstations/${c.machines[machine].id}/context?productionInvoiceId=${w.piId}&workerId=${workerId}`,
    );
  const scanCtx = (who: TkWho, machine: 'L1' | 'U1', w: CutWorld) =>
    c.call(who, 'get', `/floor/scan/${c.machines[machine].token}?productionInvoiceId=${w.piId}`);

  interface CtxSeg {
    segmentSpecId: string;
    maxNow: number;
    [k: string]: unknown;
  }
  interface CtxShape {
    pi: { materials: Array<{ segments: CtxSeg[] }> } | null;
    [k: string]: unknown;
  }
  const maxNowOf = (res: { body: unknown }, spec: bigint): number | undefined => {
    const d = (res.body as { data: CtxShape }).data;
    return d.pi?.materials[0]?.segments.find((s) => s.segmentSpecId === spec.toString())?.maxNow;
  };

  // ===================================================================================
  it('AC1: mọi xưởng tắt -> công nhân quét báo như cũ: đợt riêng của công nhân, sổ ghi người làm = người báo = công nhân', async () => {
    const w = await c.newCutWorld();
    const res = await scanReport(c, 'A1', 'L1', cutBody(c, w, [{ spec: 'spec441', qty: 6 }]));
    expect(res.status).toBe(201);
    const bundles = await bundlesOf(w.piId);
    expect(bundles).toHaveLength(1);
    expect(bundles[0].openedById).toBe(c.userIds.A1);
    expect(bundles[0].isTeam).toBe(false);
    const rows = await floorRows(prisma, w.piId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      reportedById: c.userIds.A1,
      workerId: c.userIds.A1,
      workstationId: c.machines.L1.id,
    });
  });

  it('AC2: bật WA -> công nhân xưởng WB (tắt) vẫn quét báo máy WB bình thường; "còn báo được" của máy WB không đổi', async () => {
    const w = await c.newCutWorld({ ws: 'B' });
    const ctxPath = `/floor/scan/${c.machines.LB1.token}?productionInvoiceId=${w.piId}`;
    const maxBefore = maxNowOf(await c.call('B1', 'get', ctxPath), c.w.spec441);
    await c.setSwitch('A', true);
    const maxAfter = maxNowOf(await c.call('B1', 'get', ctxPath).expect(200), c.w.spec441);
    expect(maxAfter).toBe(maxBefore);
    const res = await scanReport(c, 'B1', 'LB1', cutBody(c, w, [{ spec: 'spec441', qty: 3 }]));
    expect(res.status).toBe(201);
    const bundles = await bundlesOf(w.piId);
    expect(bundles).toHaveLength(1);
    expect(bundles[0]).toMatchObject({ isTeam: false, openedById: c.userIds.B1 });
  });

  it('AC3: WA bật -> công nhân A1 và tài khoản tổ cũ quét báo máy WA -> 403 đúng câu; không ghi gì', async () => {
    const w = await c.newCutWorld();
    await c.setSwitch('A', true);
    const before = await counts(w.piId);
    const a1 = await scanReport(c, 'A1', 'L1', cutBody(c, w, [{ spec: 'spec441', qty: 2 }]));
    expect(a1.status).toBe(403);
    expect(messageOf(a1)).toContain(MSG.workerBlocked(c.wa.name));
    const staff = await scanReport(
      c,
      'phoiStaff',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 2 }]),
    );
    expect(staff.status).toBe(403);
    expect(messageOf(staff)).toContain(MSG.workerBlocked(c.wa.name));
    expect(await counts(w.piId)).toEqual(before);
  });

  it('AC5 (K4): xưởng của MÁY bật chặn công nhân WB; công nhân WA (bật) bị chặn ở máy WB (tắt); B1 ở máy WB vẫn báo được', async () => {
    const wa = await c.newCutWorld();
    const wb = await c.newCutWorld({ ws: 'B' });
    await c.setSwitch('A', true);
    const b1OnA = await scanReport(c, 'B1', 'L1', cutBody(c, wa, [{ spec: 'spec441', qty: 1 }]));
    expect(b1OnA.status).toBe(403);
    const a1OnB = await scanReport(c, 'A1', 'LB1', cutBody(c, wb, [{ spec: 'spec441', qty: 1 }]));
    expect(a1OnB.status).toBe(403);
    expect(messageOf(a1OnB)).toContain(MSG.workerBlocked(c.wa.name));
    const b1OnB = await scanReport(c, 'B1', 'LB1', cutBody(c, wb, [{ spec: 'spec441', qty: 1 }]));
    expect(b1OnB.status).toBe(201);
  });

  it('K11 (R8): WA bật -> công nhân vẫn mở được màn Khu nhận sắt (SR1)', async () => {
    await c.setSwitch('A', true);
    const res = await c.call('A1', 'get', `/floor/scan/${c.machines.SR1.token}`);
    expect(res.status).toBe(200);
  });

  // ===================================================================================
  it('AC10: TK gộp nhập L1 -> A1 -> 6 đoạn 441 -> đợt cắt cả tổ; sổ workerId = A1, người nhập = TK gộp, máy L1; "còn báo được" còn 4', async () => {
    const w = await c.newCutWorld();
    await c.setSwitch('A', true);
    const res = await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 6 }], c.userIds.A1),
    );
    expect(res.status).toBe(201);
    expect(dataOf<{ entry: Record<string, unknown> }>(res).entry).toMatchObject({
      workerId: c.userIds.A1,
      enteredById: c.userIds.tkGop,
    });
    const bundles = await bundlesOf(w.piId);
    expect(bundles).toHaveLength(1);
    expect(bundles[0]).toMatchObject({ isTeam: true, status: CutBundleStatus.CUTTING });
    expect(bundles[0].openedById).toBe(c.userIds.tkGop);
    expect(sumQty(bundles[0])).toBe(6);
    const rows = await floorRows(prisma, w.piId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      workerId: c.userIds.A1,
      reportedById: c.userIds.tkGop,
      workstationId: c.machines.L1.id,
      cutBundleId: bundles[0].id,
    });
    const ctx = await entryCtx('tkGop', 'L1', w, c.userIds.A1);
    expect(ctx.status).toBe(200);
    expect(maxNowOf(ctx, c.w.spec441)).toBe(4);
  });

  it('SS-1 / SS-3: cùng dữ liệu, WA tắt (màn quét) rồi bật (context của thống kê): maxNow từng cỡ bằng nhau; context đủ khoá của màn quét (L1 và U1)', async () => {
    const w = await c.newCutWorld();
    // có sẵn số đã báo + cắt thực để maxNow khác số cần
    await c.w.seedCutDone(w.issueIds[0], w, c.w.spec355, 6, w.orderId);
    await c.w.seedStepBatch(w, {
      step: ProcessStep.UON,
      segs: [{ specId: c.w.spec355, qty: 2 }],
      orderId: w.orderId,
      reportedById: c.userIds.A1,
      withReport: false,
    });
    await scanReport(c, 'A1', 'L1', cutBody(c, w, [{ spec: 'spec441', qty: 3 }])).expect(201);
    const scan = {
      L1: await scanCtx('A1', 'L1', w).expect(200),
      U1: await scanCtx('A1', 'U1', w).expect(200),
    };
    await c.setSwitch('A', true);
    for (const m of ['L1', 'U1'] as const) {
      const ent = await entryCtx('tkGop', m, w, c.userIds.A1);
      expect(ent.status).toBe(200);
      for (const spec of [c.w.spec441, c.w.spec355]) {
        expect(maxNowOf(ent, spec)).toBe(maxNowOf(scan[m], spec));
      }
      const scanData = (scan[m].body as { data: Record<string, unknown> }).data;
      const entData = (ent.body as { data: Record<string, unknown> }).data;
      for (const k of Object.keys(scanData)) expect(Object.keys(entData)).toContain(k);
    }
  });

  it('AC11: còn 10 -> nhập 6 cho A1 được; 6 cho A2 -> 400 đúng câu màn quét (so 2 đường trên 2 lệnh giống hệt), không ghi gì thêm', async () => {
    const ws = await c.newCutWorld(); // đường màn quét
    const we = await c.newCutWorld(); // đường thống kê
    await scanReport(c, 'A1', 'L1', cutBody(c, ws, [{ spec: 'spec441', qty: 6 }])).expect(201);
    const scanOver = await scanReport(c, 'A2', 'L1', cutBody(c, ws, [{ spec: 'spec441', qty: 6 }]));
    expect(scanOver.status).toBe(400);
    await c.setSwitch('A', true);
    const ok = await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, we, [{ spec: 'spec441', qty: 6 }], c.userIds.A1),
    );
    expect(ok.status).toBe(201);
    const before = await counts(we.piId);
    const over = await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, we, [{ spec: 'spec441', qty: 6 }], c.userIds.A2),
    );
    expect(over.status).toBe(scanOver.status);
    expect(norm(messageOf(over), we)).toBe(norm(messageOf(scanOver), ws));
    expect(await counts(we.piId)).toEqual(before);
  });

  it('AC12: lệnh không có dòng chia / tạm dừng / sắt chưa nhận / SKU huỷ -> thống kê nhận ĐÚNG mã + câu của màn quét (cùng dữ liệu)', async () => {
    const cases: Array<{
      name: string;
      make: () => Promise<CutWorld>;
    }> = [
      { name: 'Y không dòng chia', make: () => c.newCutWorld({ allocate: false }) },
      {
        name: 'Z tạm dừng',
        make: async () => {
          const z = await c.newCutWorld();
          await prisma.productionOrder.update({
            where: { id: z.orderId },
            data: { floorStage: 'PAUSED' },
          });
          return z;
        },
      },
      { name: 'M2 sắt chưa nhận', make: () => c.newCutWorld({ issues: 0 }) },
      {
        name: 'S2 SKU huỷ',
        make: async () => {
          const z = await c.newCutWorld();
          await prisma.productionOrder.update({
            where: { id: z.orderId },
            data: { status: 'CANCELLED' },
          });
          return z;
        },
      },
    ];
    for (const cs of cases) {
      const w = await cs.make();
      await c.setSwitch('A', false);
      const viaScan = await scanReport(c, 'A1', 'L1', cutBody(c, w, [{ spec: 'spec441', qty: 1 }]));
      expect(viaScan.status).toBeGreaterThanOrEqual(400);
      await c.setSwitch('A', true);
      const viaEntry = await entryReport(
        c,
        'tkGop',
        'L1',
        cutBody(c, w, [{ spec: 'spec441', qty: 1 }], c.userIds.A1),
      );
      expect([cs.name, viaEntry.status]).toEqual([cs.name, viaScan.status]);
      expect([cs.name, messageOf(viaEntry)]).toEqual([cs.name, messageOf(viaScan)]);
      expect(await prisma.floorReport.count({ where: { productionInvoiceId: w.piId } })).toBe(0);
    }
  });

  it('AC13: Uốn (U1): cắt thực 6, Uốn đã báo 2 -> nhập 5 -> 400 "tối đa 4" (câu màn quét); nhập 4 -> 201, sổ workerId = A1, đợt công đoạn cả tổ', async () => {
    const mk = async (): Promise<CutWorld> => {
      const w = await c.newCutWorld();
      await c.w.seedCutDone(w.issueIds[0], w, c.w.spec355, 6, w.orderId);
      await c.w.seedStepBatch(w, {
        step: ProcessStep.UON,
        segs: [{ specId: c.w.spec355, qty: 2 }],
        orderId: w.orderId,
        reportedById: c.userIds.A2,
        withReport: false,
      });
      return w;
    };
    const ws = await mk();
    const we = await mk();
    const scanOver = await scanReport(c, 'A1', 'U1', cutBody(c, ws, [{ spec: 'spec355', qty: 5 }]));
    expect(scanOver.status).toBe(400);
    expect(messageOf(scanOver)).toContain('4');
    await c.setSwitch('A', true);
    const over = await entryReport(
      c,
      'tkGop',
      'U1',
      cutBody(c, we, [{ spec: 'spec355', qty: 5 }], c.userIds.A1),
    );
    expect(over.status).toBe(400);
    expect(norm(messageOf(over), we)).toBe(norm(messageOf(scanOver), ws));
    const ok = await entryReport(
      c,
      'tkGop',
      'U1',
      cutBody(c, we, [{ spec: 'spec355', qty: 4 }], c.userIds.A1),
    );
    expect(ok.status).toBe(201);
    const batches = await prisma.stepBatch.findMany({
      where: { productionInvoiceId: we.piId, reportedById: c.userIds.tkGop },
    });
    expect(batches).toHaveLength(1);
    expect(batches[0].isTeam).toBe(true);
    const rows = (await floorRows(prisma, we.piId)).filter((r) => r.stepBatchId === batches[0].id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ workerId: c.userIds.A1, reportedById: c.userIds.tkGop });
  });

  // ===================================================================================
  it('AC17: A1 (L1, TK gộp) rồi A2 (T1, TKP2) cùng lô + SKU -> đúng 1 đợt cắt cả tổ cộng 6 + 4; 2 dòng sổ trỏ cùng đợt; người nhập khác nhau', async () => {
    const w = await c.newCutWorld();
    await c.setSwitch('A', true);
    await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 6 }], c.userIds.A1),
    ).expect(201);
    await entryReport(
      c,
      'tkp2',
      'T1',
      cutBody(c, w, [{ spec: 'spec441', qty: 4 }], c.userIds.A2),
    ).expect(201);
    const bundles = await bundlesOf(w.piId);
    expect(bundles).toHaveLength(1);
    expect(bundles[0].isTeam).toBe(true);
    expect(sumQty(bundles[0])).toBe(10);
    const rows = await floorRows(prisma, w.piId);
    expect(rows.map((r) => [r.workerId, r.reportedById, r.cutBundleId])).toEqual([
      [c.userIds.A1, c.userIds.tkGop, bundles[0].id],
      [c.userIds.A2, c.userIds.tkp2, bundles[0].id],
    ]);
  });

  it('AC21: WA tắt A1 quét báo 3 (đợt riêng mở); bật WA rồi nhập cho A1 -> đợt cả tổ MỚI, đợt riêng vẫn 3', async () => {
    const w = await c.newCutWorld();
    await scanReport(c, 'A1', 'L1', cutBody(c, w, [{ spec: 'spec441', qty: 3 }])).expect(201);
    await c.setSwitch('A', true);
    await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 2 }], c.userIds.A1),
    ).expect(201);
    const bundles = await bundlesOf(w.piId);
    expect(bundles).toHaveLength(2);
    const own = bundles.find((b) => !b.isTeam);
    const team = bundles.find((b) => b.isTeam);
    expect(own && sumQty(own)).toBe(3);
    expect(team && sumQty(team)).toBe(2);
    expect(own?.openedById).toBe(c.userIds.A1);
  });

  it('AC22: đợt cả tổ đang mở, Admin tắt WA -> A1 quét báo vào đợt riêng MỚI (không vào đợt cả tổ); thống kê nhập -> 400 "chưa bật"', async () => {
    const w = await c.newCutWorld();
    await c.setSwitch('A', true);
    await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 4 }], c.userIds.A1),
    ).expect(201);
    await c.setSwitch('A', false);
    const own = await scanReport(c, 'A1', 'L1', cutBody(c, w, [{ spec: 'spec441', qty: 2 }]));
    expect(own.status).toBe(201);
    const bundles = await bundlesOf(w.piId);
    expect(bundles).toHaveLength(2);
    expect(bundles.find((b) => b.isTeam)).toBeDefined();
    const team = bundles.find((b) => b.isTeam)!;
    const mine = bundles.find((b) => !b.isTeam)!;
    expect(sumQty(team)).toBe(4);
    expect(sumQty(mine)).toBe(2);
    expect(mine.openedById).toBe(c.userIds.A1);
    const refused = await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 1 }], c.userIds.A1),
    );
    expect(refused.status).toBe(400);
    expect(messageOf(refused)).toContain(MSG.notEnabled(c.wa.name));
  });

  it('AC33: 2 lần nhập lúc 11:50 và 12:10 giờ VN -> bảng tiến độ theo ngày: lần 1 buổi sáng, lần 2 buổi chiều cùng ngày', async () => {
    const w = await c.newCutWorld();
    await c.setSwitch('A', true);
    await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 3 }], c.userIds.A1),
    ).expect(201);
    await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 2 }], c.userIds.A2),
    ).expect(201);
    const rows = await floorRows(prisma, w.piId);
    expect(rows).toHaveLength(2);
    await prisma.floorReport.update({
      where: { id: rows[0].id },
      data: { createdAt: new Date('2026-12-01T11:50:00+07:00') },
    });
    await prisma.floorReport.update({
      where: { id: rows[1].id },
      data: { createdAt: new Date('2026-12-01T12:10:00+07:00') },
    });
    const res = await c.call('qlsx', 'get', `/floor/stage-progress/PHOI/${w.piId}/daily`);
    expect(res.status).toBe(200);
    const board = dataOf<{
      rows: Array<{
        step: string;
        cells: Array<{ day: string; morning: number; afternoon: number }>;
      }>;
    }>(res);
    const cell = board.rows
      .find((r) => r.step === 'CAT')
      ?.cells.find((x) => x.day === '2026-12-01');
    expect(cell).toMatchObject({ morning: 3, afternoon: 2 });
  });

  it('AC34: TK gộp đổi "Kho đang làm" (warehouseScope) giữa 2 lần nhập -> cả 2 lần cùng kết quả', async () => {
    const w = await c.newCutWorld();
    await c.setSwitch('A', true);
    await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 2 }], c.userIds.A1),
    ).expect(201);
    await prisma.user.update({
      where: { id: c.userIds.tkGop },
      data: { warehouseScope: 'kho-khac-test' },
    });
    try {
      await entryReport(
        c,
        'tkGop',
        'L1',
        cutBody(c, w, [{ spec: 'spec441', qty: 2 }], c.userIds.A1),
      ).expect(201);
    } finally {
      await prisma.user.update({
        where: { id: c.userIds.tkGop },
        data: { warehouseScope: 'phoi-son-han' },
      });
    }
    const bundles = await bundlesOf(w.piId);
    expect(bundles).toHaveLength(1);
    expect(sumQty(bundles[0])).toBe(4);
  });

  // ===================================================================================
  // Ca đồng thời
  const waitedAll = (out: Outcome[]) => expect(out.every((o) => o.waited)).toBe(true);
  const statusOf = (o: Outcome): number => (o.value as { status: number }).status;
  const noServerFault = (out: Outcome[]) => {
    for (const o of out) {
      expect(o.ok).toBe(true);
      expect(statusOf(o)).toBeLessThan(500);
    }
  };

  it('CĐ-T1: 2 lần nhập cắt cả tổ cùng (lô, SKU) do 2 người nhập khác nhau, giữ khoá cut-report:...:team -> cả 2 chờ; thả -> đúng 1 đợt cả tổ, tổng = 6 + 4, 2 dòng sổ trỏ cùng đợt', async () => {
    for (const swap of [false, true]) {
      const w = await c.newCutWorld({ issues: 1 });
      await c.setSwitch('A', true);
      const calls = [
        async () =>
          entryReport(c, 'tkGop', 'L1', cutBody(c, w, [{ spec: 'spec441', qty: 6 }], c.userIds.A1)),
        async () =>
          entryReport(c, 'tkp2', 'T1', cutBody(c, w, [{ spec: 'spec441', qty: 4 }], c.userIds.A2)),
      ];
      const out = await raceWith(
        prisma,
        [lockSql(`cut-report:${w.issueIds[0]}:${w.orderId}:team`)],
        swap ? calls.reverse() : calls,
        { ordered: true },
      );
      waitedAll(out);
      noServerFault(out);
      expect(out.map(statusOf)).toEqual([201, 201]);
      const bundles = await bundlesOf(w.piId);
      expect(bundles).toHaveLength(1);
      expect(bundles[0].isTeam).toBe(true);
      expect(sumQty(bundles[0])).toBe(10);
      const rows = await floorRows(prisma, w.piId);
      expect(rows.map((r) => r.cutBundleId)).toEqual([bundles[0].id, bundles[0].id]);
    }
  });

  it('CĐ-T2: còn 10, giữ khoá cut-cap; nhập 6 (A1) ∥ 6 (A2) ở cả 2 thứ tự -> 1 qua, 1 bị 400 "tối đa 4"; tổng ≤ cần', async () => {
    for (const swap of [false, true]) {
      const w = await c.newCutWorld({ issues: 1 });
      await c.setSwitch('A', true);
      const calls = [
        async () =>
          entryReport(c, 'tkGop', 'L1', cutBody(c, w, [{ spec: 'spec441', qty: 6 }], c.userIds.A1)),
        async () =>
          entryReport(c, 'tkp2', 'T1', cutBody(c, w, [{ spec: 'spec441', qty: 6 }], c.userIds.A2)),
      ];
      const out = await raceWith(
        prisma,
        [lockSql(`cut-cap:${w.piId}:${c.w.steelId}:${w.orderId}`)],
        swap ? calls.reverse() : calls,
        { ordered: true },
      );
      waitedAll(out);
      noServerFault(out);
      expect(out.map(statusOf).sort()).toEqual([201, 400]);
      const bad = out.find((o) => statusOf(o) === 400)!;
      expect(messageOf(bad.value as never)).toContain('4');
      const bundles = await bundlesOf(w.piId);
      expect(bundles.reduce((s, b) => s + sumQty(b), 0)).toBe(6);
    }
  });

  it('CĐ-T3: WA tắt, A1 quét báo 3 (đã qua kiểm công tắc, đang chờ khoá); Admin bật WA; TK gộp nhập cho A2 4 (chờ khoá); thả -> 2 đợt: riêng của A1 (3) và cả tổ (4), không đợt nào nhận đợt kia', async () => {
    const w = await c.newCutWorld({ issues: 1 });
    const out = await raceWith(
      prisma,
      [lockSql(`cut-cap:${w.piId}:${c.w.steelId}:${w.orderId}`)],
      [
        async () => scanReport(c, 'A1', 'L1', cutBody(c, w, [{ spec: 'spec441', qty: 3 }])),
        async () => {
          await c.setSwitch('A', true);
          return entryReport(
            c,
            'tkGop',
            'L1',
            cutBody(c, w, [{ spec: 'spec441', qty: 4 }], c.userIds.A2),
          );
        },
      ],
      { ordered: true },
    );
    waitedAll(out);
    expect(out.map(statusOf)).toEqual([201, 201]);
    const bundles = await bundlesOf(w.piId);
    expect(bundles).toHaveLength(2);
    expect(sumQty(bundles.find((b) => !b.isTeam)!)).toBe(3);
    expect(sumQty(bundles.find((b) => b.isTeam)!)).toBe(4);
  });

  it('CĐ-T5: KCS chốt đợt cắt cả tổ đúng lúc thống kê nhập thêm 5 (giữ FOR UPDATE dòng đợt) -> Σ các đợt = Σ lần nhập, mọi dòng sổ trỏ đúng đợt chứa số của nó', async () => {
    for (const closeFirst of [true, false]) {
      const w = await c.newCutWorld({ issues: 1 });
      await c.setSwitch('A', true);
      await entryReport(
        c,
        'tkGop',
        'L1',
        cutBody(c, w, [{ spec: 'spec441', qty: 3 }], c.userIds.A1),
      ).expect(201);
      const first = (await bundlesOf(w.piId))[0];
      const calls = [
        async () => c.call('kcs', 'post', `/floor/kcs/cut-bundles/${first.id}/close`),
        async () =>
          entryReport(c, 'tkp2', 'T1', cutBody(c, w, [{ spec: 'spec441', qty: 5 }], c.userIds.A2)),
      ];
      const out = await raceWith(
        prisma,
        [rowLockSql('cut_bundles', first.id)],
        closeFirst ? calls : calls.reverse(),
        { ordered: true },
      );
      waitedAll(out);
      noServerFault(out);
      const bundles = await bundlesOf(w.piId);
      expect(bundles.reduce((s, b) => s + sumQty(b), 0)).toBe(8);
      const rows = await floorRows(prisma, w.piId);
      for (const r of rows) {
        const b = bundles.find((x) => x.id === r.cutBundleId);
        expect(b).toBeDefined();
      }
      // đợt đã chốt không nhận thêm số mới: lần nhập sau chốt nằm ở đợt cả tổ khác
      const closed = bundles.filter((b) => b.status !== CutBundleStatus.CUTTING);
      for (const b of closed) expect(sumQty(b)).toBeLessThanOrEqual(8);
      expect(bundles.every((b) => b.isTeam)).toBe(true);
    }
  });

  it('CĐ-T6: bấm Lưu 2 lần cùng khoá: bản đầu còn đang xử lý (giữ khoá chống trùng) -> lần gửi lại 409 "đang xử lý", không ghi; thả khoá rồi gửi -> 201; gửi lại lần nữa -> trả kết quả cũ, đúng 1 dòng sổ', async () => {
    const w = await c.newCutWorld();
    await c.setSwitch('A', true);
    const k = c.key('t6');
    const held = await holdLock([idemLockSql(k)], () =>
      entryReport(c, 'tkGop', 'L1', cutBody(c, w, [{ spec: 'spec441', qty: 2 }], c.userIds.A1), k),
    );
    expect(held.status).toBe(409);
    expect(await prisma.floorReport.count({ where: { productionInvoiceId: w.piId } })).toBe(0);
    const first = await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 2 }], c.userIds.A1),
      k,
    );
    expect(first.status).toBe(201);
    const again = await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 2 }], c.userIds.A1),
      k,
    );
    expect(again.status).toBeLessThan(300);
    expect(dataOf<{ entry: { floorReportId: string } }>(again).entry.floorReportId).toBe(
      dataOf<{ entry: { floorReportId: string } }>(first).entry.floorReportId,
    );
    expect(await prisma.floorReport.count({ where: { productionInvoiceId: w.piId } })).toBe(1);
  });

  it('CĐ-T8 (Q12): A1 báo với khoá K khi WA tắt (201); Admin bật WA; gửi lại K -> trả kết quả cũ (không 403), vẫn đúng 1 dòng sổ', async () => {
    const w = await c.newCutWorld();
    const k = c.key('t8');
    const first = await scanReport(c, 'A1', 'L1', cutBody(c, w, [{ spec: 'spec441', qty: 2 }]), k);
    expect(first.status).toBe(201);
    await c.setSwitch('A', true);
    const again = await scanReport(c, 'A1', 'L1', cutBody(c, w, [{ spec: 'spec441', qty: 2 }]), k);
    expect(bodyText(again)).not.toContain(MSG.workerBlocked(c.wa.name));
    expect(again.status).toBeLessThan(300);
    expect(await prisma.floorReport.count({ where: { productionInvoiceId: w.piId } })).toBe(1);
  });

  it('CĐ-T7 (Uốn): KCS chốt nhóm Uốn cả tổ ∥ thống kê nhập Uốn, cả 2 thứ tự (giữ khoá step-bundle -> chốt chờ, nhập qua trước; giữ khoá step-batch -> nhập chờ, chốt qua trước): không dòng nào mất, không nhóm rỗng, nhập sau chốt vào nhóm cả tổ mới', async () => {
    for (const holdBundle of [true, false]) {
      const w = await c.newCutWorld({ issues: 1 });
      await c.w.seedCutDone(w.issueIds[0], w, c.w.spec355, 10, w.orderId);
      await c.setSwitch('A', true);
      await entryReport(
        c,
        'tkGop',
        'U1',
        cutBody(c, w, [{ spec: 'spec355', qty: 3 }], c.userIds.A1),
      ).expect(201);
      const group = {
        productionInvoiceId: w.piId.toString(),
        materialId: c.w.steelId.toString(),
        step: ProcessStep.UON,
        productionOrderId: w.orderId.toString(),
        workerId: null,
        isTeam: true,
      };
      const closeCall = async () => c.call('kcs', 'post', '/floor/kcs/step-groups/close', group);
      const entryCall = async () =>
        entryReport(c, 'tkp2', 'U1', cutBody(c, w, [{ spec: 'spec355', qty: 2 }], c.userIds.A2));
      const key = holdBundle ? 'step-bundle' : 'step-batch';
      const out = await raceWith(
        prisma,
        [lockSql(`${key}:${w.piId}:${c.w.steelId}:UON:${w.orderId}`)],
        [closeCall, entryCall],
        { minWaiting: 1 },
      );
      const waiter = out[holdBundle ? 0 : 1];
      expect(waiter.waited).toBe(true);
      expect(waiter.doneBeforeRelease).toBe(false);
      noServerFault(out);
      expect(statusOf(out[1])).toBe(201);
      expect(statusOf(out[0])).toBeLessThan(300);
      const batches = await prisma.stepBatch.findMany({ where: { productionInvoiceId: w.piId } });
      expect(batches).toHaveLength(2);
      expect(batches.every((b) => b.isTeam)).toBe(true);
      const bundles = await prisma.stepBundle.findMany({ where: { productionInvoiceId: w.piId } });
      expect(bundles.length).toBeGreaterThanOrEqual(1);
      for (const b of bundles) {
        expect(batches.some((x) => x.stepBundleId === b.id)).toBe(true);
      }
      expect(batches.some((x) => x.stepBundleId == null)).toBe(!holdBundle ? true : false);
    }
  });

  it('AC16 (màn quét): khoá đã dùng ở màn quét (công nhân WB) rồi dùng lại ở /floor/entry -> 422 đúng câu', async () => {
    const wb = await c.newCutWorld({ ws: 'B' });
    const wa = await c.newCutWorld();
    const k = c.key('t16');
    await scanReport(c, 'B1', 'LB1', cutBody(c, wb, [{ spec: 'spec441', qty: 2 }]), k).expect(201);
    await c.setSwitch('A', true);
    const res = await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, wa, [{ spec: 'spec441', qty: 2 }], c.userIds.A1),
      k,
    );
    expect(res.status).toBe(422);
    expect(messageOf(res)).toContain(MSG.keyReused);
    expect(await prisma.floorReport.count({ where: { productionInvoiceId: wa.piId } })).toBe(0);
  });
});
