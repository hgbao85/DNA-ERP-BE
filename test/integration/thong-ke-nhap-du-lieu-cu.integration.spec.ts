import { execSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ProcessStep, MfgStage, PieceStepBundleStatus } from '../../src/generated/prisma/client';
import { FloorReviewService } from '../../src/modules/floor/floor-review.service';
import { PrismaServiceType } from '../../src/prisma/prisma.service';
import { TEST_DATABASE_URL } from '../test-db.constants';
import { TkCtx, createTkCtx } from './thong-ke-nhap.fixture';

/**
 * IT4 - gói 2, AC29 (D1 + Q11): câu điền "người làm" cho dữ liệu cũ. Đọc FILE migration thật (không chép câu SQL), chạy nguyên văn 2 lần
 * trên dữ liệu dựng như trước gói 2 (sổ báo kiểu cũ, workerId / paintedWorkerId = NULL):
 *  - dòng thường: workerId = người báo; dòng HUỶ (QLSX huỷ qua FloorReviewService.reverse): workerId = người làm của LẦN GỐC, không phải QLSX
 *  - pat / chân nhôm: workerId = người báo; pallet: paintedWorkerId = paintedById (NULL khi chưa sơn)
 *  - không đổi số (Σ qty), không đổi số dòng, đợt cũ isTeam = false, dòng đã có workerId không bị ghi đè
 *  - chạy lần 2: 0 dòng đổi (an toàn chạy lại); `prisma migrate status` báo hết việc
 * Lưu ý: câu UPDATE của migration không có điều kiện theo PI nên cũng chạm dòng của test khác còn sót trong DB test (chỉ điền cột trống).
 * Không áp luật "đỏ trên nền": đây là kiểm SQL của Bước 0.
 */
jest.setTimeout(120_000);

const FILL_DIR = '20261208130100_thong_ke_nhap_thay_dien_cu';
const COLS_DIR = '20261208130000_thong_ke_nhap_thay';

function statementsOf(dir: string): string[] {
  const sql = readFileSync(
    join(__dirname, '../../prisma/migrations', dir, 'migration.sql'),
    'utf8',
  );
  return sql
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

describe('Thống kê nhập thay: câu điền người làm cho dữ liệu cũ (IT4, AC29)', () => {
  let c: TkCtx;
  let prisma: PrismaServiceType;
  const palletIds: bigint[] = [];

  beforeAll(async () => {
    c = await createTkCtx('it4');
    prisma = c.prisma;
  }, 180_000);

  afterAll(async () => {
    if (c) {
      if (palletIds.length > 0) {
        await prisma.palletLoad.deleteMany({ where: { palletId: { in: palletIds } } });
        await prisma.pallet.deleteMany({ where: { id: { in: palletIds } } });
      }
      await c.cleanup();
    }
  }, 120_000);

  const runFill = async (): Promise<number[]> => {
    const counts: number[] = [];
    for (const st of statementsOf(FILL_DIR)) counts.push(await prisma.$executeRawUnsafe(st));
    return counts;
  };

  it('file migration thật: bản 1 chỉ có cột / cờ (không UPDATE), bản 2 chỉ có UPDATE điền cũ và mọi UPDATE có điều kiện "IS NULL"', () => {
    for (const st of statementsOf(COLS_DIR))
      expect(st.toUpperCase().startsWith('UPDATE')).toBe(false);
    const fill = statementsOf(FILL_DIR);
    expect(fill.length).toBeGreaterThanOrEqual(4);
    for (const st of fill) {
      expect(st).toMatch(/^UPDATE\b/i);
      expect(st).toMatch(/IS NULL/i);
    }
  });

  it('điền dữ liệu cũ: người làm đúng từng người (dòng huỷ về người làm lần gốc), không đổi số, chạy lần 2 không đổi gì', async () => {
    const A = c.w.workerA;
    const B = c.w.workerB;
    const world = await c.newCutWorld({ allocate: false, issues: 1 });
    const issue = world.issueIds[0];

    // dòng kiểu cũ: cắt (A 5), cắt (B 4 -> bị QLSX huỷ), công đoạn phụ (A 3), mảnh Hàn (B 7), pat (A), chân nhôm (A)
    const cutA = await c.w.seedCutBundle(issue, world, {
      segs: [{ specId: c.w.spec441, qty: 5 }],
      openedById: A,
    });
    const cutB = await c.w.seedCutBundle(issue, world, {
      segs: [{ specId: c.w.spec441, qty: 4 }],
      openedById: B,
    });
    await c.w.seedStepBatch(world, {
      step: ProcessStep.UON,
      segs: [{ specId: c.w.spec355, qty: 3 }],
      reportedById: A,
    });
    await c.w.seedPieceBatch(world, {
      pieceId: c.w.pieceHan,
      stage: MfgStage.HAN,
      qty: 7,
      reportedById: B,
    });
    await c.w.seedPieceStep(world, {
      step: ProcessStep.CAT,
      qty: 2,
      bundled: PieceStepBundleStatus.AWAITING_QC,
    });
    await c.w.seedMaterialYield(world, { step: ProcessStep.CAT, qty: 6 });
    // pallet: 1 lượt đã sơn (paintedById = B), 1 lượt chưa sơn
    const wh = c.w.ws.hanWhId;
    for (const painted of [true, false]) {
      const pallet = await prisma.pallet.create({
        data: {
          code: c.w.code('PL'),
          qrToken: c.w.code('plqr'),
          warehouseId: wh,
          createdById: c.w.admin,
        },
      });
      palletIds.push(pallet.id);
      await prisma.palletLoad.create({
        data: {
          palletId: pallet.id,
          productionInvoiceId: world.piId,
          productionOrderId: world.orderId,
          pieceId: c.w.pieceHan,
          qty: 2,
          loadedById: c.w.admin,
          ...(painted ? { paintedById: B, paintedQty: 2, paintedAt: new Date() } : {}),
        },
      });
    }
    // dòng huỷ do QLSX (qua service thật): ghi reportedById = QLSX, workerId phải = B sau khi điền
    await c.app.get(FloorReviewService).reverse(cutB.reportId!.toString(), 'sai số thử', c.w.qlsx);
    // dựng lại đúng trạng thái "trước gói 2": mọi cột người làm của dữ liệu test = NULL
    const piIn = { in: c.w.ids.pis };
    await prisma.floorReport.updateMany({
      where: { productionInvoiceId: piIn },
      data: { workerId: null },
    });
    await prisma.pieceStepBatch.updateMany({
      where: { productionOrderId: { in: c.w.ids.orders } },
      data: { workerId: null },
    });
    await prisma.materialYieldStepBatch.updateMany({
      where: { productionInvoiceId: piIn },
      data: { workerId: null },
    });
    await prisma.palletLoad.updateMany({
      where: { palletId: { in: palletIds } },
      data: { paintedWorkerId: null },
    });
    // 1 dòng đã có workerId sẵn (thống kê nhập thay, gói 2) - câu điền không được ghi đè
    const teamRow = await prisma.floorReport.create({
      data: {
        kind: 'CUT',
        reportedById: c.w.qlsx,
        workerId: A,
        productionInvoiceId: world.piId,
        lines: { create: [{ segmentSpecId: c.w.spec441, qty: 1 }] },
      },
    });

    const reportsBefore = await prisma.floorReport.findMany({
      where: { productionInvoiceId: piIn },
      include: { lines: true },
      orderBy: { id: 'asc' },
    });
    const sumBefore = reportsBefore.reduce((s, r) => s + r.lines.reduce((x, l) => x + l.qty, 0), 0);
    const bundlesBefore = await prisma.cutBundle.count({
      where: { steelIssue: { productionInvoiceId: world.piId } },
    });
    // "trước" theo D1: dòng huỷ quy về người báo của lần GỐC
    const originalOf = new Map(reportsBefore.map((r) => [r.id, r]));
    const expectedWorker = (r: (typeof reportsBefore)[number]): string =>
      r.id === teamRow.id
        ? A
        : r.reversalOfId
          ? originalOf.get(r.reversalOfId)!.reportedById
          : r.reportedById;
    const reversal = reportsBefore.find((r) => r.reversalOfId != null)!;
    expect(reversal.reportedById).toBe(c.w.qlsx);
    expect(expectedWorker(reversal)).toBe(B);

    await runFill();

    const after = await prisma.floorReport.findMany({
      where: { productionInvoiceId: piIn },
      include: { lines: true },
      orderBy: { id: 'asc' },
    });
    expect(after).toHaveLength(reportsBefore.length);
    expect(after.filter((r) => r.workerId == null)).toHaveLength(0);
    for (const r of after) expect([r.id, r.workerId]).toEqual([r.id, expectedWorker(r)]);
    expect(after.reduce((s, r) => s + r.lines.reduce((x, l) => x + l.qty, 0), 0)).toBe(sumBefore);
    // tổng theo người làm: A = 5 + 3 + 1 (dòng gói 2), B = 4 - 4 (huỷ) + 7
    const byWorker = (id: string) =>
      after
        .filter((r) => r.workerId === id)
        .reduce((s, r) => s + r.lines.reduce((x, l) => x + l.qty, 0), 0);
    expect(byWorker(A)).toBe(5 + 3 + 1);
    expect(byWorker(B)).toBe(4 - 4 + 7);
    expect(byWorker(c.w.qlsx)).toBe(0);
    expect(cutA.reportId).not.toBeNull();

    const pat = await prisma.pieceStepBatch.findMany({
      where: { productionOrderId: world.orderId },
    });
    expect(pat.map((r) => r.workerId)).toEqual(pat.map((r) => r.reportedById));
    expect(pat.length).toBeGreaterThan(0);
    const myield = await prisma.materialYieldStepBatch.findMany({
      where: { productionInvoiceId: world.piId },
    });
    expect(myield.map((r) => r.workerId)).toEqual(myield.map((r) => r.reportedById));
    expect(myield.length).toBeGreaterThan(0);
    const loads = await prisma.palletLoad.findMany({ where: { palletId: { in: palletIds } } });
    expect(loads).toHaveLength(2);
    for (const l of loads) expect(l.paintedWorkerId).toBe(l.paintedById);
    expect(loads.filter((l) => l.paintedById == null)).toHaveLength(1);
    expect(loads.find((l) => l.paintedById != null)?.paintedWorkerId).toBe(B);

    // không đổi đợt: số đợt giữ nguyên, đợt cũ isTeam = false
    const bundles = await prisma.cutBundle.findMany({
      where: { steelIssue: { productionInvoiceId: world.piId } },
    });
    expect(bundles.length).toBeLessThanOrEqual(bundlesBefore);
    expect(bundles.every((b) => b.isTeam === false)).toBe(true);
    expect(
      (
        await prisma.productionBatch.findMany({ where: { productionOrderId: world.orderId } })
      ).every((b) => b.isTeam === false),
    ).toBe(true);
    expect(
      (await prisma.stepBatch.findMany({ where: { productionInvoiceId: world.piId } })).every(
        (b) => b.isTeam === false,
      ),
    ).toBe(true);

    // chạy nguyên văn lần 2: không dòng nào đổi
    const second = await runFill();
    expect(second.every((n) => n === 0)).toBe(true);
    const again = await prisma.floorReport.findMany({
      where: { productionInvoiceId: piIn },
      orderBy: { id: 'asc' },
    });
    expect(again.map((r) => [r.id, r.workerId])).toEqual(after.map((r) => [r.id, r.workerId]));
  });

  it('prisma migrate status: không còn bản thay đổi chờ chạy', () => {
    const out = execSync('npx prisma migrate status', {
      env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL },
      stdio: 'pipe',
      encoding: 'utf8',
    });
    expect(out).toMatch(/Database schema is up to date/i);
  });
});
