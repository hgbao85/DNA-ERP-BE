import {
  MaterialYieldIssueStatus,
  MfgStage,
  ProcessStep,
  ProductionBatchStatus,
} from '../../src/generated/prisma/client';
import { PrismaServiceType } from '../../src/prisma/prisma.service';
import {
  CutWorld,
  ENTRY,
  MSG,
  TkCtx,
  TkWho,
  createTkCtx,
  dataOf,
  floorRows,
  messageOf,
} from './thong-ke-nhap.fixture';

/**
 * IT3 - gói 2 (thống kê nhập thay), phần NHẬP TAY theo lệnh: pat, mảnh vật tư thành phẩm, chân nhôm (kế hoạch test QA 08/12/2026, mục 4).
 *  AC24 pat: xưởng bật thì bắt chọn công nhân (thiếu -> 400; công nhân tổ khác / xưởng khác -> 400; đúng -> 201, workerId = công nhân)
 *  AC25 mảnh vật tư TP "Lưu đợt": 2 công nhân -> 1 lô cả tổ, sổ có người làm từng lần; "Ghi nhận" cũ (create) ở xưởng bật -> 400 (Q5)
 *  AC26 chân nhôm: workerId bắt buộc ở xưởng bật; sổ chân nhôm ghi người làm
 *  AC28 lệnh xưởng TẮT (WB): route cũ không bắt chọn công nhân, người làm = người nhập (phoiStaff); route mỏng của TK gộp 400 "chưa bật"
 *  T4 (09/12): route nhập tay thiếu Idempotency-Key -> 400; cùng khoá khác công nhân / số -> 422 (pat, mảnh, chân nhôm)
 *  V2 (09/12): my-output + my-stats.doneByKind có dòng nhập tay của đúng công nhân
 *  Quyền route nhập tay: thủ kho thường / TK Sơn / KHSX / QLSX -> 403 (D4)
 * Dùng 2 bộ route: route CŨ (guard mfgRole PHOI, thêm `workerId?` trong body, tài khoản tổ Phôi cũ = phoiStaff) và route mỏng
 * `/floor/entry/manual/*` (thiết kế mục 8 Q4, cho tài khoản statsStages PHOI). ĐƯỜNG DẪN con của `/floor/entry/manual/*` CHƯA có trong
 * hợp đồng: giả định "đường dẫn route cũ đặt dưới /floor/entry/manual" - sửa 1 chỗ ở hằng số MANUAL ngay dưới nếu Lead chốt khác.
 * Chưa phủ ở file này: chốt / pat TỒN CHUNG (shared-pool, AC27) - cần dựng công thức tồn chung của LoiC.
 */
jest.setTimeout(120_000);

const MANUAL = {
  pieceStepBatch: (orderId: bigint) =>
    `${ENTRY}/manual/production-orders/${orderId}/piece-step-batches`,
  record: (orderId: bigint) =>
    `${ENTRY}/manual/production-orders/${orderId}/production-batches/record`,
  materialYield: (piId: bigint) =>
    `${ENTRY}/manual/production-invoices/${piId}/material-yield-step-batches`,
} as const;

const OLD = {
  pieceStepBatch: (orderId: bigint) => `/production-orders/${orderId}/piece-step-batches`,
  record: (orderId: bigint) => `/production-orders/${orderId}/production-batches/record`,
  create: (orderId: bigint) => `/production-orders/${orderId}/production-batches`,
  materialYield: (piId: bigint) => `/production-invoices/${piId}/material-yield-step-batches`,
} as const;

describe('Thống kê nhập thay: nhập tay pat / mảnh vật tư TP / chân nhôm (IT3)', () => {
  let c: TkCtx;
  let prisma: PrismaServiceType;

  beforeAll(async () => {
    c = await createTkCtx('it3');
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
  }, 120_000);

  /** Lệnh có pat (tấm sắt la đã nhận) + chân nhôm (nguyên liệu đã nhận) ở xưởng `ws`. */
  const manualWorld = async (ws: 'A' | 'B'): Promise<CutWorld> => {
    const w = await c.newCutWorld({ ws, allocate: false, issues: 0 });
    await prisma.materialYieldIssue.create({
      data: {
        productionOrderId: w.orderId,
        materialId: c.w.plateId,
        issuedQty: 1000,
        receivedQty: 1000,
        status: MaterialYieldIssueStatus.RECEIVED,
        issuedById: c.w.admin,
        receivedAt: new Date(),
        receivedById: c.w.workerA,
      },
    });
    await prisma.materialYieldRecipeIssue.create({
      data: {
        productionInvoiceId: w.piId,
        recipeId: c.w.recipeId,
        issuedQty: 1000,
        receivedQty: 1000,
        status: MaterialYieldIssueStatus.RECEIVED,
        issuedById: c.w.admin,
        receivedAt: new Date(),
        receivedById: c.w.workerA,
      },
    });
    return w;
  };
  const post = (who: TkWho, path: string, body: object) =>
    c.call(who, 'post', path, body, { 'Idempotency-Key': c.key('m') });
  const patBody = (qty: number, workerId?: string) => ({
    stage: MfgStage.PHOI,
    pieceId: c.w.piecePat.toString(),
    step: ProcessStep.CAT,
    qty,
    ...(workerId ? { workerId } : {}),
  });
  const patRows = (w: CutWorld) =>
    prisma.pieceStepBatch.findMany({
      where: { productionOrderId: w.orderId },
      orderBy: { id: 'asc' },
    });

  // ===================================================================================
  it('AC24 (route cũ, tài khoản tổ Phôi): xưởng bật -> thiếu workerId 400 "Chọn công nhân đã làm"; công nhân Hàn / xưởng khác / bị khoá -> 400; A1 -> 201 với workerId = A1, người nhập = phoiStaff', async () => {
    const w = await manualWorld('A');
    await c.setSwitch('A', true);
    const missing = await post('phoiStaff', OLD.pieceStepBatch(w.orderId), patBody(2));
    expect(missing.status).toBe(400);
    expect(messageOf(missing)).toContain(MSG.pickWorker);
    for (const who of ['H1', 'B1'] as const) {
      const bad = await post(
        'phoiStaff',
        OLD.pieceStepBatch(w.orderId),
        patBody(2, c.userIds[who]),
      );
      expect([who, bad.status]).toEqual([who, 400]);
      expect(messageOf(bad)).toContain('không thuộc tổ Phôi');
    }
    const locked = await post('phoiStaff', OLD.pieceStepBatch(w.orderId), patBody(2, c.userIds.A3));
    expect(locked.status).toBe(400);
    expect(messageOf(locked)).toContain('đã bị khoá');
    expect(await patRows(w)).toHaveLength(0);
    const ok = await post('phoiStaff', OLD.pieceStepBatch(w.orderId), patBody(3, c.userIds.A1));
    expect(ok.status).toBe(201);
    const rows = await patRows(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      workerId: c.userIds.A1,
      reportedById: c.userIds.phoiStaff,
      qty: 3,
    });
  });

  it('AC24 (route mỏng /floor/entry/manual): TK gộp nhập pat cho A1 -> 201, workerId = A1, người nhập = TK gộp; không workerId -> 400', async () => {
    const w = await manualWorld('A');
    await c.setSwitch('A', true);
    const missing = await post('tkGop', MANUAL.pieceStepBatch(w.orderId), patBody(2));
    expect(missing.status).toBe(400);
    expect(messageOf(missing)).toContain(MSG.pickWorker);
    const ok = await post('tkGop', MANUAL.pieceStepBatch(w.orderId), patBody(2, c.userIds.A1));
    expect(ok.status).toBe(201);
    const rows = await patRows(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ workerId: c.userIds.A1, reportedById: c.userIds.tkGop });
  });

  it('AC24 (quyền, D4): route nhập tay /floor/entry/manual: thủ kho thường, TK Sơn, KHSX, QLSX -> 403; Admin dùng được (Q14)', async () => {
    const w = await manualWorld('A');
    await c.setSwitch('A', true);
    for (const who of ['thuKho', 'tkSon', 'khsx', 'qlsx', 'kcs', 'A1'] as const) {
      const res = await post(who, MANUAL.pieceStepBatch(w.orderId), patBody(1, c.userIds.A1));
      expect([who, res.status]).toEqual([who, 403]);
    }
    expect(await patRows(w)).toHaveLength(0);
    const admin = await post('admin', MANUAL.pieceStepBatch(w.orderId), patBody(1, c.userIds.A1));
    expect(admin.status).toBe(201);
  });

  it('AC25: "Lưu đợt" mảnh vật tư TP cho A1 rồi A2 -> 1 lô OPEN cả tổ, sổ workerId từng lần; "Ghi nhận" cũ (create) ở xưởng bật -> 400 dùng "Lưu đợt" (Q5)', async () => {
    const w = await manualWorld('A');
    await c.setSwitch('A', true);
    const rec = (workerId: string, qty: number) =>
      post('phoiStaff', OLD.record(w.orderId), {
        stage: MfgStage.PHOI,
        pieceId: c.w.piecePhoi.toString(),
        qty,
        workerId,
      });
    const missing = await post('phoiStaff', OLD.record(w.orderId), {
      stage: MfgStage.PHOI,
      pieceId: c.w.piecePhoi.toString(),
      qty: 1,
    });
    expect(missing.status).toBe(400);
    expect(messageOf(missing)).toContain(MSG.pickWorker);
    expect((await rec(c.userIds.A1, 2)).status).toBe(201);
    expect((await rec(c.userIds.A2, 3)).status).toBe(201);
    const batches = await prisma.productionBatch.findMany({
      where: { productionOrderId: w.orderId, pieceId: c.w.piecePhoi },
    });
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({
      isTeam: true,
      reportedQty: 5,
      status: ProductionBatchStatus.OPEN,
    });
    const rows = await floorRows(prisma, w.piId);
    expect(rows.map((r) => [r.workerId, r.reportedById])).toEqual([
      [c.userIds.A1, c.userIds.phoiStaff],
      [c.userIds.A2, c.userIds.phoiStaff],
    ]);
    const legacy = await post('phoiStaff', OLD.create(w.orderId), {
      stage: MfgStage.PHOI,
      pieceId: c.w.piecePhoi.toString(),
      reportedQty: 1,
    });
    expect(legacy.status).toBe(400);
    expect(messageOf(legacy)).toContain('dùng Lưu đợt');
    expect(await prisma.productionBatch.count({ where: { productionOrderId: w.orderId } })).toBe(1);
  });

  it('AC26: chân nhôm ở xưởng bật: thiếu workerId -> 400; A1 -> 201, sổ chân nhôm workerId = A1, người nhập = phoiStaff', async () => {
    const w = await manualWorld('A');
    await c.setSwitch('A', true);
    const body = (qty: number, workerId?: string) => ({
      recipeId: c.w.recipeId.toString(),
      step: ProcessStep.CAT,
      qty,
      ...(workerId ? { workerId } : {}),
    });
    const missing = await post('phoiStaff', OLD.materialYield(w.piId), body(2));
    expect(missing.status).toBe(400);
    expect(messageOf(missing)).toContain(MSG.pickWorker);
    const ok = await post('phoiStaff', OLD.materialYield(w.piId), body(2, c.userIds.A1));
    expect(ok.status).toBe(201);
    const rows = await prisma.materialYieldStepBatch.findMany({
      where: { productionInvoiceId: w.piId },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ workerId: c.userIds.A1, reportedById: c.userIds.phoiStaff });
    // route mỏng cho TK gộp
    const viaStats = await post('tkGop', MANUAL.materialYield(w.piId), body(1, c.userIds.A2));
    expect(viaStats.status).toBe(201);
    const after = await prisma.materialYieldStepBatch.findMany({
      where: { productionInvoiceId: w.piId },
      orderBy: { id: 'asc' },
    });
    expect(after.map((r) => [r.workerId, r.reportedById])).toEqual([
      [c.userIds.A1, c.userIds.phoiStaff],
      [c.userIds.A2, c.userIds.tkGop],
    ]);
  });

  // ===================================================================================
  // T4 (sửa sau review gói 2, 09/12/2026): route nhập tay bắt Idempotency-Key; cùng khoá khác công nhân / số -> 422.
  const MISSING_KEY = 'Thiếu mã chống gửi trùng - tải lại trang rồi nhập lại';
  const KEY_REUSED = 'Mã gửi này đã dùng cho một lần nhập khác';
  const SHARED_POOL = `${ENTRY}/manual/material-yield-recipes/shared-pool/step-batches`;
  const yieldBody = (qty: number, workerId?: string) => ({
    recipeId: c.w.recipeId.toString(),
    step: ProcessStep.CAT,
    qty,
    ...(workerId ? { workerId } : {}),
  });
  const recordBody = (qty: number, workerId?: string) => ({
    stage: MfgStage.PHOI,
    pieceId: c.w.piecePhoi.toString(),
    qty,
    ...(workerId ? { workerId } : {}),
  });
  const yieldRows = (w: CutWorld) =>
    prisma.materialYieldStepBatch.findMany({
      where: { productionInvoiceId: w.piId },
      orderBy: { id: 'asc' },
    });

  it('T4: 4 route nhập tay /floor/entry/manual thiếu Idempotency-Key -> 400 đúng câu, không ghi gì (kể cả Admin)', async () => {
    const w = await manualWorld('A');
    await c.setSwitch('A', true);
    const noKey = (who: TkWho, path: string, body: object) => c.call(who, 'post', path, body);
    const calls: Array<[string, string, object]> = [
      ['piece-step', MANUAL.pieceStepBatch(w.orderId), patBody(2, c.userIds.A1)],
      ['record', MANUAL.record(w.orderId), recordBody(2, c.userIds.A1)],
      ['material-yield', MANUAL.materialYield(w.piId), yieldBody(2, c.userIds.A1)],
      ['shared-pool', SHARED_POOL, yieldBody(2, c.userIds.A1)],
    ];
    for (const who of ['tkGop', 'admin'] as const) {
      for (const [name, path, body] of calls) {
        const res = await noKey(who, path, body);
        expect({ who, name, status: res.status }).toEqual({ who, name, status: 400 });
        expect(messageOf(res)).toContain(MISSING_KEY);
      }
    }
    expect(await patRows(w)).toHaveLength(0);
    expect(await yieldRows(w)).toHaveLength(0);
    expect(await prisma.productionBatch.count({ where: { productionOrderId: w.orderId } })).toBe(0);
    expect(await floorRows(prisma, w.piId)).toHaveLength(0);
    // có khoá thì vẫn ghi bình thường
    const ok = await post('tkGop', MANUAL.pieceStepBatch(w.orderId), patBody(2, c.userIds.A1));
    expect(ok.status).toBe(201);
  });

  it('T4: pat (piece-step) cùng khoá: cùng người + số -> trả lại 1 dòng; khác công nhân / khác số -> 422 "Mã gửi này đã dùng cho một lần nhập khác"', async () => {
    const w = await manualWorld('A');
    await c.setSwitch('A', true);
    const key = c.key('t4p');
    const send = (qty: number, workerId: string) =>
      c.call('tkGop', 'post', MANUAL.pieceStepBatch(w.orderId), patBody(qty, workerId), {
        'Idempotency-Key': key,
      });
    expect((await send(3, c.userIds.A1)).status).toBe(201);
    expect((await send(3, c.userIds.A1)).status).toBe(201); // gửi lại y hệt
    const otherWorker = await send(3, c.userIds.A2);
    expect(otherWorker.status).toBe(422);
    expect(messageOf(otherWorker)).toContain(KEY_REUSED);
    const otherQty = await send(5, c.userIds.A1);
    expect(otherQty.status).toBe(422);
    expect(messageOf(otherQty)).toContain(KEY_REUSED);
    const rows = await patRows(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ workerId: c.userIds.A1, qty: 3 });
  });

  it('T4: "Lưu đợt" mảnh vật tư TP (record) cùng khoá: khác công nhân / khác số -> 422; gửi lại y hệt -> không cộng lần 2', async () => {
    const w = await manualWorld('A');
    await c.setSwitch('A', true);
    const key = c.key('t4r');
    const send = (qty: number, workerId: string) =>
      c.call('tkGop', 'post', MANUAL.record(w.orderId), recordBody(qty, workerId), {
        'Idempotency-Key': key,
      });
    expect((await send(4, c.userIds.A1)).status).toBe(201);
    expect((await send(4, c.userIds.A1)).status).toBe(201);
    const otherWorker = await send(4, c.userIds.A2);
    expect(otherWorker.status).toBe(422);
    expect(messageOf(otherWorker)).toContain(KEY_REUSED);
    const otherQty = await send(9, c.userIds.A1);
    expect(otherQty.status).toBe(422);
    expect(messageOf(otherQty)).toContain(KEY_REUSED);
    const batches = await prisma.productionBatch.findMany({
      where: { productionOrderId: w.orderId, pieceId: c.w.piecePhoi },
    });
    expect(batches).toHaveLength(1);
    expect(batches[0].reportedQty).toBe(4);
    const rows = await floorRows(prisma, w.piId);
    expect(rows.map((r) => r.workerId)).toEqual([c.userIds.A1]);
  });

  it('T4: chân nhôm (material-yield) cùng khoá: khác công nhân / khác số -> 422, không trả kết quả cũ; gửi lại y hệt -> 1 dòng', async () => {
    const w = await manualWorld('A');
    await c.setSwitch('A', true);
    const key = c.key('t4y');
    const send = (qty: number, workerId: string) =>
      c.call('tkGop', 'post', MANUAL.materialYield(w.piId), yieldBody(qty, workerId), {
        'Idempotency-Key': key,
      });
    expect((await send(2, c.userIds.A1)).status).toBe(201);
    expect((await send(2, c.userIds.A1)).status).toBe(201);
    const otherWorker = await send(2, c.userIds.A2);
    expect(otherWorker.status).toBe(422);
    expect(messageOf(otherWorker)).toContain(KEY_REUSED);
    const otherQty = await send(7, c.userIds.A1);
    expect(otherQty.status).toBe(422);
    expect(messageOf(otherQty)).toContain(KEY_REUSED);
    const rows = await yieldRows(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ workerId: c.userIds.A1, qty: 2 });
  });

  // ===================================================================================
  // V2 (sửa sau review gói 2): công nhân thấy dòng nhập tay (pat, chân nhôm) của mình ở my-output + my-stats.
  it('V2: GET /floor/my-output + /floor/my-stats: A1 thấy pat + chân nhôm do TK gộp nhập cho mình, A2 không thấy của A1 và ngược lại', async () => {
    const w = await manualWorld('A');
    await c.setSwitch('A', true);
    type Row = {
      id: string;
      kind: string;
      piCode: string | null;
      step: string | null;
      enteredById: string;
      state: string;
      lines: Array<{
        qty: number;
        piece: { code: string } | null;
        material?: { code: string } | null;
      }>;
    };
    type Done = { kind: string; qty: number; unit: string };
    const mine = async (who: TkWho): Promise<Row[]> =>
      dataOf<Row[]>(await c.call(who, 'get', '/floor/my-output')).filter(
        (r) => r.piCode === w.code,
      );
    const done = async (who: TkWho, kind: string): Promise<number> =>
      dataOf<{ doneByKind: Done[] }>(await c.call(who, 'get', '/floor/my-stats'))
        .doneByKind.filter((d) => d.kind === kind)
        .reduce((n, d) => n + d.qty, 0);
    const before = {
      a1Piece: await done('A1', 'PIECE_STEP'),
      a1Yield: await done('A1', 'MATERIAL_YIELD'),
      a2Piece: await done('A2', 'PIECE_STEP'),
    };
    expect(
      (await post('tkGop', MANUAL.pieceStepBatch(w.orderId), patBody(3, c.userIds.A1))).status,
    ).toBe(201);
    expect(
      (await post('tkGop', MANUAL.materialYield(w.piId), yieldBody(2, c.userIds.A1))).status,
    ).toBe(201);
    expect(
      (await post('tkGop', MANUAL.pieceStepBatch(w.orderId), patBody(4, c.userIds.A2))).status,
    ).toBe(201);

    const a1 = await mine('A1');
    expect(a1).toHaveLength(2);
    const pat = a1.find((r) => r.kind === 'PIECE_STEP');
    const alu = a1.find((r) => r.kind === 'MATERIAL_YIELD');
    expect(pat).toMatchObject({ step: ProcessStep.CAT, enteredById: c.userIds.tkGop });
    expect(pat!.id).toMatch(/^PSB:\d+$/);
    expect(pat!.lines.map((l) => l.qty)).toEqual([3]);
    expect(alu).toMatchObject({ step: ProcessStep.CAT, enteredById: c.userIds.tkGop });
    expect(alu!.id).toMatch(/^MYB:\d+$/);
    expect(alu!.lines.map((l) => l.qty)).toEqual([2]);

    const a2 = await mine('A2');
    expect(a2).toHaveLength(1);
    expect(a2[0].kind).toBe('PIECE_STEP');
    expect(a2[0].lines.map((l) => l.qty)).toEqual([4]);
    // người nhập (TK gộp) không có số ở sổ của mình
    const gop = await c.call('tkGop', 'get', '/floor/my-output');
    if (gop.status === 200) {
      expect(dataOf<Row[]>(gop).filter((r) => r.piCode === w.code)).toHaveLength(0);
    }

    // my-stats.doneByKind: mỗi người chỉ cộng số của mình
    expect(await done('A1', 'PIECE_STEP')).toBe(before.a1Piece + 3);
    expect(await done('A1', 'MATERIAL_YIELD')).toBe(before.a1Yield + 2);
    expect(await done('A2', 'PIECE_STEP')).toBe(before.a2Piece + 4);
  });

  it('AC28: lệnh của xưởng TẮT (WB), WA bật: phoiStaff (route cũ) nhập pat / mảnh / chân nhôm KHÔNG cần workerId -> 201, người làm = người nhập; TK gộp (route mỏng) 400 "chưa bật"', async () => {
    const w = await manualWorld('B');
    await c.setSwitch('A', true);
    const pat = await post('phoiStaff', OLD.pieceStepBatch(w.orderId), patBody(2));
    expect(pat.status).toBe(201);
    const rec = await post('phoiStaff', OLD.record(w.orderId), {
      stage: MfgStage.PHOI,
      pieceId: c.w.piecePhoi.toString(),
      qty: 2,
    });
    expect(rec.status).toBe(201);
    const alu = await post('phoiStaff', OLD.materialYield(w.piId), {
      recipeId: c.w.recipeId.toString(),
      step: ProcessStep.CAT,
      qty: 2,
    });
    expect(alu.status).toBe(201);
    const patRowsNow = await patRows(w);
    expect(patRowsNow[0]).toMatchObject({
      workerId: c.userIds.phoiStaff,
      reportedById: c.userIds.phoiStaff,
    });
    const reports = await floorRows(prisma, w.piId);
    expect(reports.every((r) => r.workerId === r.reportedById)).toBe(true);
    // TK gộp (route mỏng `/floor/entry/manual/*`) ở lệnh xưởng TẮT: đúng hợp đồng /floor/entry (như máy WB ở thong-ke-nhap-quyen AC6) là
    // 400 "chưa bật thống kê nhập thay", không ghi gì. (Trước 09/12 ca này kỳ vọng 201; xưởng tắt giờ chỉ còn ở xưởng thử ghim tắt.)
    const before = (await patRows(w)).length;
    const viaStats = await post('tkGop', MANUAL.pieceStepBatch(w.orderId), patBody(1));
    expect(viaStats.status).toBe(400);
    expect(messageOf(viaStats)).toContain(MSG.notEnabled(c.wb.name));
    expect(await patRows(w)).toHaveLength(before);
  });
});
