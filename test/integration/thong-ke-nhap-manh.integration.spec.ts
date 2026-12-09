import { ProductionBatchStatus } from '../../src/generated/prisma/client';
import { QcReviewsService } from '../../src/modules/qc-reviews/qc-reviews.service';
import { PrismaServiceType } from '../../src/prisma/prisma.service';
import { Outcome, lockSql, raceWith } from './p1-kcs.fixture';
import {
  CutWorld,
  ENTRY,
  MSG,
  TkCtx,
  TkMachine,
  TkWho,
  createTkCtx,
  entryReport,
  floorRows,
  messageOf,
  pieceBody,
  scanReport,
} from './thong-ke-nhap.fixture';

/**
 * IT2 - gói 2 (thống kê nhập thay), phần mảnh Phôi / Hàn / Sơn (kế hoạch test QA 08/12/2026, mục 4 + 5).
 *  AC3  WA bật: công nhân Hàn / Sơn quét báo mảnh + 2 route pallet -> 403 đúng câu, không ghi gì
 *  AC14 Hàn: lệnh làm được = lệnh có Phôi đạt; "còn báo được" bằng màn quét; vượt -> đúng câu màn quét; lô cả tổ có người làm
 *  AC15 Sơn: lệnh Phước An sơn ở Phú An hiện ở điểm sơn của WA
 *  AC19 mảnh Hàn / Phôi: 2 người làm cùng mảnh -> 1 lô cả tổ, KCS chốt + chấm 1 lần
 *  AC21 lô riêng dở lúc bật không bị trộn với lô cả tổ
 * Ca đồng thời CĐ-T4: 2 lần nhập Hàn cùng mảnh.
 * Chưa phủ ở file này (xem báo cáo): tồn chung chốt / pat tự trừ khi báo Hàn (AC14), cờ palletOnly (AC15), SEGMENT_STOCK_ENABLED (R11).
 */
jest.setTimeout(120_000);

describe('Thống kê nhập thay: mảnh Phôi / Hàn / Sơn qua /floor/entry (IT2)', () => {
  let c: TkCtx;
  let prisma: PrismaServiceType;
  const prevPallet = process.env.PALLET_SON_ENABLED;

  beforeAll(async () => {
    c = await createTkCtx('it2');
    prisma = c.prisma;
  }, 180_000);

  afterEach(async () => {
    process.env.PALLET_SON_ENABLED = 'false';
    if (c) {
      await c.setSwitch('A', false);
      await c.setSwitch('B', false);
    }
  });

  afterAll(async () => {
    if (prevPallet === undefined) delete process.env.PALLET_SON_ENABLED;
    else process.env.PALLET_SON_ENABLED = prevPallet;
    if (c) await c.cleanup();
  }, 120_000);

  /** Lệnh Hàn làm được: có Phôi đạt KCS (xưởng WA hoặc WB). */
  const hanWorld = async (ws: 'A' | 'B' = 'A'): Promise<CutWorld> => {
    const w = await c.newCutWorld({ ws, allocate: false });
    await c.seedPhoiPass(w);
    return w;
  };
  const norm = (s: string, ...worlds: CutWorld[]): string =>
    worlds.reduce((t, w) => t.split(w.code).join('<PI>').split(w.piId.toString()).join('<ID>'), s);
  const batchesOf = (w: CutWorld, pieceId: bigint, stage: 'HAN' | 'PHOI') =>
    prisma.productionBatch.findMany({
      where: { productionOrderId: w.orderId, pieceId, stage },
      orderBy: { id: 'asc' },
    });
  const entryContext = (who: TkWho, machine: TkMachine, w: CutWorld | null, workerId: string) =>
    c.call(
      who,
      'get',
      `${ENTRY}/workstations/${c.machines[machine].id}/context?workerId=${workerId}${
        w ? `&productionInvoiceId=${w.piId}` : ''
      }`,
    );
  interface Ctx {
    stagePis?: Array<{ productionInvoiceId: string; code: string }>;
    pi?: {
      piecePlans?: Record<string, { items: Array<{ pieceId: string; maxNow: number }> }>;
    } | null;
  }
  const maxNowPieces = (body: unknown): Array<[string, number]> => {
    const d = (body as { data: Ctx }).data;
    const out: Array<[string, number]> = [];
    for (const plan of Object.values(d.pi?.piecePlans ?? {})) {
      for (const it of plan.items) out.push([it.pieceId, it.maxNow]);
    }
    return out.sort((a, b) => a[0].localeCompare(b[0]));
  };

  // ===================================================================================
  it('AC3: WA bật -> H1 quét báo mảnh Hàn và S1 quét báo / 2 route pallet Sơn -> 403 đúng câu; không ghi thêm dòng nào', async () => {
    process.env.PALLET_SON_ENABLED = 'true';
    const w = await hanWorld();
    await c.setSwitch('A', true);
    const before = {
      reports: await prisma.floorReport.count({ where: { productionInvoiceId: w.piId } }),
      batches: await prisma.productionBatch.count({ where: { productionOrderId: w.orderId } }),
    };
    const han = await scanReport(c, 'H1', 'HA1', pieceBody(w, c.w.pieceHan, 1));
    expect(han.status).toBe(403);
    expect(messageOf(han)).toContain(MSG.workerBlocked(c.wa.name));
    const hanStaff = await scanReport(c, 'hanStaff', 'HA1', pieceBody(w, c.w.pieceHan, 1));
    expect(hanStaff.status).toBe(403);
    expect(messageOf(hanStaff)).toContain(MSG.workerBlocked(c.wa.name));
    const son = await scanReport(c, 'S1', 'SA1', pieceBody(w, c.w.pieceHan, 1));
    expect(son.status).toBe(403);
    expect(messageOf(son)).toContain(MSG.workerBlocked(c.wa.name));
    const body = { qty: 1 };
    const viaPoint = await c.call(
      'S1',
      'post',
      `/floor/scan/${c.machines.SA1.token}/pallets/KHONG-CO-PALLET/paint`,
      body,
      { 'Idempotency-Key': c.key('p1') },
    );
    expect(viaPoint.status).toBe(403);
    expect(messageOf(viaPoint)).toContain(MSG.workerBlocked(c.wa.name));
    const direct = await c.call('S1', 'post', '/floor/pallets/KHONG-CO-PALLET/paint', body, {
      'Idempotency-Key': c.key('p2'),
    });
    expect(direct.status).toBe(403);
    expect(messageOf(direct)).toContain(MSG.workerBlocked(c.wa.name));
    expect({
      reports: await prisma.floorReport.count({ where: { productionInvoiceId: w.piId } }),
      batches: await prisma.productionBatch.count({ where: { productionOrderId: w.orderId } }),
    }).toEqual(before);
  });

  it('AC14: HA1 -> lệnh X (có Phôi đạt) hiện, lệnh W (chưa có Phôi đạt) không hiện; "còn báo được" từng mảnh = màn quét (SS-1)', async () => {
    const x = await hanWorld();
    const wNo = await c.newCutWorld({ allocate: false }); // chưa có Phôi đạt
    await scanReport(c, 'H1', 'HA1', pieceBody(x, c.w.pieceHan, 3)).expect(201);
    const scan = await c
      .call('H1', 'get', `/floor/scan/${c.machines.HA1.token}?productionInvoiceId=${x.piId}`)
      .expect(200);
    const scanLists = (scan.body as { data: Ctx }).data.stagePis ?? [];
    expect(scanLists.map((p) => p.code)).toContain(x.code);
    await c.setSwitch('A', true);
    const ent = await entryContext('tkGop', 'HA1', x, c.userIds.H1);
    expect(ent.status).toBe(200);
    const codes = ((ent.body as { data: Ctx }).data.stagePis ?? []).map((p) => p.code);
    expect(codes).toContain(x.code);
    expect(codes).not.toContain(wNo.code);
    expect(maxNowPieces(ent.body)).toEqual(maxNowPieces(scan.body));
    expect(maxNowPieces(ent.body).length).toBeGreaterThan(0);
  });

  it('AC14: nhập mảnh Hàn cho H1 -> lô cả tổ, sổ workerId = H1 / người nhập = TK gộp / máy HA1; nhập vượt -> 400 đúng câu màn quét', async () => {
    const ws = await hanWorld(); // đường màn quét
    const we = await hanWorld(); // đường thống kê
    await scanReport(c, 'H1', 'HA1', pieceBody(ws, c.w.pieceHan, 4)).expect(201);
    const scanOver = await scanReport(c, 'H1', 'HA1', pieceBody(ws, c.w.pieceHan, 11));
    expect(scanOver.status).toBe(400);
    await c.setSwitch('A', true);
    const ok = await entryReport(c, 'tkGop', 'HA1', pieceBody(we, c.w.pieceHan, 4, c.userIds.H1));
    expect(ok.status).toBe(201);
    const batches = await batchesOf(we, c.w.pieceHan, 'HAN');
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({
      isTeam: true,
      reportedQty: 4,
      reportedById: c.userIds.tkGop,
      status: ProductionBatchStatus.OPEN,
    });
    const rows = await floorRows(prisma, we.piId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      workerId: c.userIds.H1,
      reportedById: c.userIds.tkGop,
      workstationId: c.machines.HA1.id,
      productionBatchId: batches[0].id,
    });
    const over = await entryReport(
      c,
      'tkGop',
      'HA1',
      pieceBody(we, c.w.pieceHan, 11, c.userIds.H1),
    );
    expect(over.status).toBe(scanOver.status);
    expect(norm(messageOf(over), we)).toBe(norm(messageOf(scanOver), ws));
    expect(await prisma.floorReport.count({ where: { productionInvoiceId: we.piId } })).toBe(1);
  });

  it('AC15: lệnh XP của WB (sơn ở WA, khung Hàn đạt) hiện ở điểm sơn SA1 của WA (màn quét lúc tắt; context của TK Sơn lúc bật)', async () => {
    const xp = await c.newCutWorld({ ws: 'B', allocate: false });
    await c.seedHanPass(xp);
    const scan = await c.call('S1', 'get', `/floor/scan/${c.machines.SA1.token}`).expect(200);
    expect(((scan.body as { data: Ctx }).data.stagePis ?? []).map((p) => p.code)).toContain(
      xp.code,
    );
    await c.setSwitch('A', true);
    const ent = await entryContext('tkSon', 'SA1', null, c.userIds.S1);
    expect(ent.status).toBe(200);
    expect(((ent.body as { data: Ctx }).data.stagePis ?? []).map((p) => p.code)).toContain(xp.code);
  });

  // ===================================================================================
  it('AC19: H1 rồi H2 cùng mảnh Hàn -> đúng 1 lô OPEN cả tổ, reportedQty = tổng, người nhập mở lô = TK gộp; KCS chốt rồi chấm 1 lần', async () => {
    const w = await hanWorld();
    await c.setSwitch('A', true);
    await entryReport(c, 'tkGop', 'HA1', pieceBody(w, c.w.pieceHan, 3, c.userIds.H1)).expect(201);
    await entryReport(c, 'tkGop', 'HA1', pieceBody(w, c.w.pieceHan, 4, c.userIds.H2)).expect(201);
    const batches = await batchesOf(w, c.w.pieceHan, 'HAN');
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({
      isTeam: true,
      reportedQty: 7,
      reportedById: c.userIds.tkGop,
    });
    const rows = await floorRows(prisma, w.piId);
    expect(rows.map((r) => [r.workerId, r.productionBatchId])).toEqual([
      [c.userIds.H1, batches[0].id],
      [c.userIds.H2, batches[0].id],
    ]);
    const closed = await c.call(
      'kcs',
      'post',
      `/floor/kcs/production-batches/${batches[0].id}/close`,
    );
    expect(closed.status).toBeLessThan(300);
    const mid = await prisma.productionBatch.findUniqueOrThrow({ where: { id: batches[0].id } });
    expect(mid.status).toBe(ProductionBatchStatus.AWAITING_QC);
    await c.app
      .get(QcReviewsService)
      .reviewProductionBatch(batches[0].id.toString(), { failedQty: 0 }, c.userIds.kcs);
    const done = await prisma.productionBatch.findUniqueOrThrow({ where: { id: batches[0].id } });
    expect(done.status).toBe(ProductionBatchStatus.QC_DONE);
    // số theo người giữ nguyên sau khi chấm (không dòng sổ mới)
    expect((await floorRows(prisma, w.piId)).map((r) => [r.workerId, r.qty])).toEqual([
      [c.userIds.H1, 3],
      [c.userIds.H2, 4],
    ]);
  });

  it('AC19: mảnh Phôi (điểm P1): A1 rồi A2 -> đúng 1 lô OPEN cả tổ, sổ có người làm từng lần', async () => {
    const w = await c.newCutWorld();
    await c.setSwitch('A', true);
    const r1 = await entryReport(c, 'tkGop', 'P1', pieceBody(w, c.w.piecePhoi, 2, c.userIds.A1));
    expect(r1.status).toBe(201);
    await entryReport(c, 'tkp2', 'P1', pieceBody(w, c.w.piecePhoi, 3, c.userIds.A2)).expect(201);
    const batches = await batchesOf(w, c.w.piecePhoi, 'PHOI');
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({ isTeam: true, reportedQty: 5 });
    const rows = await floorRows(prisma, w.piId);
    expect(rows.map((r) => [r.workerId, r.reportedById])).toEqual([
      [c.userIds.A1, c.userIds.tkGop],
      [c.userIds.A2, c.userIds.tkp2],
    ]);
  });

  it('AC21: WA tắt H1 quét báo 2 mảnh (lô riêng mở); bật WA rồi nhập cho H1 -> lô cả tổ MỚI, lô riêng vẫn 2', async () => {
    const w = await hanWorld();
    await scanReport(c, 'H1', 'HA1', pieceBody(w, c.w.pieceHan, 2)).expect(201);
    await c.setSwitch('A', true);
    await entryReport(c, 'tkGop', 'HA1', pieceBody(w, c.w.pieceHan, 3, c.userIds.H1)).expect(201);
    const batches = await batchesOf(w, c.w.pieceHan, 'HAN');
    expect(batches).toHaveLength(2);
    const own = batches.find((b) => !b.isTeam);
    const team = batches.find((b) => b.isTeam);
    expect(own).toMatchObject({ reportedQty: 2, reportedById: c.userIds.H1 });
    expect(team).toMatchObject({ reportedQty: 3, reportedById: c.userIds.tkGop });
  });

  // ===================================================================================
  it('CĐ-T4: 2 lần nhập Hàn cùng mảnh, giữ khoá production-batch-open -> cả 2 chờ; thả -> đúng 1 lô OPEN cả tổ, reportedQty = tổng, 2 dòng sổ trỏ cùng lô (cả 2 thứ tự)', async () => {
    for (const swap of [false, true]) {
      const w = await hanWorld();
      await c.setSwitch('A', true);
      const calls = [
        async () => entryReport(c, 'tkGop', 'HA1', pieceBody(w, c.w.pieceHan, 3, c.userIds.H1)),
        async () => entryReport(c, 'tkGop', 'HA1', pieceBody(w, c.w.pieceHan, 4, c.userIds.H2)),
      ];
      const out: Outcome[] = await raceWith(
        prisma,
        [lockSql(`production-batch-open:${w.orderId}:${c.w.pieceHan}:HAN`)],
        swap ? calls.reverse() : calls,
        { ordered: true },
      );
      expect(out.every((o) => o.waited)).toBe(true);
      expect(out.map((o) => (o.value as { status: number }).status)).toEqual([201, 201]);
      const batches = await batchesOf(w, c.w.pieceHan, 'HAN');
      expect(batches).toHaveLength(1);
      expect(batches[0]).toMatchObject({ isTeam: true, reportedQty: 7 });
      const rows = await floorRows(prisma, w.piId);
      expect(rows.map((r) => r.productionBatchId)).toEqual([batches[0].id, batches[0].id]);
      expect(new Set(rows.map((r) => r.workerId))).toEqual(new Set([c.userIds.H1, c.userIds.H2]));
    }
  });

  it('AC1 (Hàn): mọi xưởng tắt -> công nhân Hàn quét báo như cũ: lô riêng, sổ ghi workerId = chính công nhân', async () => {
    const w = await hanWorld();
    await scanReport(c, 'H1', 'HA1', pieceBody(w, c.w.pieceHan, 2)).expect(201);
    const batches = await batchesOf(w, c.w.pieceHan, 'HAN');
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({ isTeam: false, reportedById: c.userIds.H1 });
    const rows = await floorRows(prisma, w.piId);
    expect(rows[0]).toMatchObject({ reportedById: c.userIds.H1, workerId: c.userIds.H1 });
  });
});
