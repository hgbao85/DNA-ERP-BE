import { CutBundleStatus, ProcessStep } from '../../src/generated/prisma/client';
import { QcReviewsService } from '../../src/modules/qc-reviews/qc-reviews.service';
import { SteelIssuesService } from '../../src/modules/steel-issues/steel-issues.service';
import { PrismaServiceType } from '../../src/prisma/prisma.service';
import {
  CutWorld,
  TkCtx,
  TkWho,
  createTkCtx,
  cutBody,
  dataOf,
  entryReport,
  floorRows,
  scanReport,
} from './thong-ke-nhap.fixture';

/**
 * IT5 - gói 2 (thống kê nhập thay), KCS + tin (kế hoạch test QA 08/12/2026, mục 4).
 *  AC17/AC32 `GET /floor/review`: đợt cả tổ = 1 thẻ "Cả tổ" có 2 lần nhập (người làm + người nhập), không có số đạt / lỗi theo người
 *  AC18 Uốn: 2 người -> 1 nhóm; KCS chốt nhóm cả tổ (isTeam: true, không gửi workerId) gom đủ; nhóm riêng + nhóm cả tổ không nuốt nhau
 *  AC20 KCS chấm thiếu / lỗi đợt cả tổ: đợt đạt / lỗi / thiếu đúng; số theo người (Σ dòng sổ theo workerId) không đổi, không dòng sổ mới
 *  AC21 thẻ riêng (dở lúc bật) + thẻ cả tổ cùng hiện
 *  AC31 tin QC_FAILED thật (realEmit): câu "thống kê nhập bù" (không "quét mã") + người nhận theo statsStages + xưởng; xưởng tắt như cũ
 * TÊN TRƯỜNG của hợp đồng thẻ (thiết kế mục 8 Q7a) gom ở hằng số FIELD ngay dưới - sửa 1 chỗ nếu Lead chốt tên khác.
 */
jest.setTimeout(120_000);

const FIELD = {
  isTeam: 'isTeam',
  ownerName: 'ownerName',
  reportWorker: 'workerName',
  reportEnteredBy: 'enteredByName',
} as const;
const TEAM_OWNER = 'Cả tổ';

interface ReviewReport {
  [k: string]: unknown;
}
interface ReviewCut {
  cutBundleId: string;
  reports: ReviewReport[];
  [k: string]: unknown;
}
interface ReviewStepGroup {
  pi: { productionInvoiceId: string; code: string };
  step: string;
  workerId: string | null;
  reports: ReviewReport[];
  [k: string]: unknown;
}
interface ReviewBody {
  cutBundles: ReviewCut[];
  stepGroups: ReviewStepGroup[];
}

describe('Thống kê nhập thay: KCS thẻ cả tổ + tin QC_FAILED (IT5)', () => {
  let c: TkCtx;
  let prisma: PrismaServiceType;

  beforeAll(async () => {
    c = await createTkCtx('it5', { realEmit: true });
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

  const review = async (w: CutWorld): Promise<ReviewBody> =>
    dataOf<ReviewBody>(
      await c
        .call('kcs', 'get', `/floor/review?stage=PHOI&productionInvoiceId=${w.piId}`)
        .expect(200),
    );
  const bundlesOf = (w: CutWorld) =>
    prisma.cutBundle.findMany({
      where: { steelIssue: { productionInvoiceId: w.piId } },
      orderBy: { id: 'asc' },
      include: { segments: true },
    });
  const nameOf = (who: TkWho) => c.userName(who);
  const idsAll = (): string[] => Object.values(c.userIds);

  // ===================================================================================
  it('AC17 + AC32: A1 (TK gộp) và A2 (TKP2) cùng lô -> GET /floor/review có đúng 1 thẻ "Cả tổ" với 2 lần nhập: người làm, máy, số, người nhập; thẻ không có số đạt / lỗi theo người', async () => {
    const w = await c.newCutWorld({ issues: 1 });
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
    const body = await review(w);
    expect(body.cutBundles).toHaveLength(1);
    const card = body.cutBundles[0] as ReviewCut & Record<string, unknown>;
    expect(card[FIELD.isTeam]).toBe(true);
    expect(card[FIELD.ownerName]).toBe(TEAM_OWNER);
    expect(card.reports).toHaveLength(2);
    const byWorker = card.reports.map((r) => [r[FIELD.reportWorker], r[FIELD.reportEnteredBy]]);
    expect(JSON.stringify(byWorker)).toContain(c.userName('A1').replace('TK ', ''));
    expect(JSON.stringify(card.reports[0][FIELD.reportEnteredBy])).toContain(
      nameOf('tkGop').replace('TK ', ''),
    );
    expect(JSON.stringify(card.reports[1][FIELD.reportEnteredBy])).toContain(
      nameOf('tkp2').replace('TK ', ''),
    );
    expect(JSON.stringify(card.reports[1][FIELD.reportWorker])).toContain(
      nameOf('A2').replace('TK ', ''),
    );
    for (const r of card.reports) {
      expect(Object.keys(r)).not.toEqual(expect.arrayContaining(['passedQty']));
      expect(Object.keys(r)).not.toEqual(expect.arrayContaining(['failedQty']));
    }
    // KCS chốt -> cả 2 lần vào cùng đợt chấm
    const bundles = await bundlesOf(w);
    expect(bundles).toHaveLength(1);
    await c.call('kcs', 'post', `/floor/kcs/cut-bundles/${bundles[0].id}/close`).expect(201);
    const closed = await prisma.cutBundle.findUniqueOrThrow({ where: { id: bundles[0].id } });
    expect(closed.status).toBe(CutBundleStatus.AWAITING_QC);
  });

  it('AC21: đợt riêng của A1 (dở lúc WA tắt) + đợt cả tổ cùng lô -> GET /floor/review hiện 2 thẻ: thẻ riêng ghi tên A1, thẻ cả tổ "Cả tổ"', async () => {
    const w = await c.newCutWorld({ issues: 1 });
    await scanReport(c, 'A1', 'L1', cutBody(c, w, [{ spec: 'spec441', qty: 3 }])).expect(201);
    await c.setSwitch('A', true);
    await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 2 }], c.userIds.A1),
    ).expect(201);
    const body = await review(w);
    expect(body.cutBundles).toHaveLength(2);
    const team = body.cutBundles.find((b) => b[FIELD.isTeam] === true);
    const own = body.cutBundles.find((b) => b[FIELD.isTeam] === false);
    expect(team?.[FIELD.ownerName]).toBe(TEAM_OWNER);
    expect(String(own?.[FIELD.ownerName])).toContain(nameOf('A1').replace('TK ', ''));
  });

  it('AC18: Uốn cho A1 + A2 (cùng lệnh, sắt, Uốn, SKU) -> 1 nhóm cả tổ; KCS chốt nhóm (isTeam: true, không workerId) gom đủ 2 lần; nhóm riêng của A1 (lúc tắt) vẫn là nhóm riêng', async () => {
    const w = await c.newCutWorld({ issues: 1 });
    await c.w.seedCutDone(w.issueIds[0], w, c.w.spec355, 10, w.orderId);
    await scanReport(c, 'A1', 'U1', cutBody(c, w, [{ spec: 'spec355', qty: 1 }])).expect(201);
    await c.setSwitch('A', true);
    await entryReport(
      c,
      'tkGop',
      'U1',
      cutBody(c, w, [{ spec: 'spec355', qty: 2 }], c.userIds.A1),
    ).expect(201);
    await entryReport(
      c,
      'tkp2',
      'U1',
      cutBody(c, w, [{ spec: 'spec355', qty: 3 }], c.userIds.A2),
    ).expect(201);
    const body = await review(w);
    const groups = body.stepGroups.filter(
      (g) => g.pi.code === w.code && g.step === ProcessStep.UON,
    );
    expect(groups).toHaveLength(2); // nhóm riêng của A1 + nhóm cả tổ
    const team = groups.find((g) => g[FIELD.isTeam] === true)!;
    expect(team.reports).toHaveLength(2);
    const group = {
      productionInvoiceId: w.piId.toString(),
      materialId: c.w.steelId.toString(),
      step: ProcessStep.UON,
      productionOrderId: w.orderId.toString(),
      isTeam: true,
    };
    const res = await c.call('kcs', 'post', '/floor/kcs/step-groups/close', group);
    expect(res.status).toBeLessThan(300);
    const batches = await prisma.stepBatch.findMany({
      where: { productionInvoiceId: w.piId },
      orderBy: { id: 'asc' },
    });
    expect(batches).toHaveLength(3);
    const teamBatches = batches.filter((b) => b.isTeam);
    expect(teamBatches).toHaveLength(2);
    expect(new Set(teamBatches.map((b) => b.stepBundleId)).size).toBe(1);
    expect(teamBatches[0].stepBundleId).not.toBeNull();
    const own = batches.find((b) => !b.isTeam)!;
    expect(own.stepBundleId).toBeNull(); // nhóm riêng chưa bị nuốt
  });

  it('AC20: đợt cả tổ A1 6 + A2 4; KCS chấm Thực có 8, lỗi 1 -> đạt 7, lỗi 1, thiếu 2; Σ sổ theo workerId (A1 = 6, A2 = 4) trước = sau, không dòng sổ mới / dòng âm', async () => {
    const w = await c.newCutWorld({ issues: 1 });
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
    const bundle = (await bundlesOf(w))[0];
    const sums = async () => {
      const rows = await floorRows(prisma, w.piId);
      return {
        count: rows.length,
        negative: rows.filter((r) => r.qty < 0).length,
        a1: rows.filter((r) => r.workerId === c.userIds.A1).reduce((s, r) => s + r.qty, 0),
        a2: rows.filter((r) => r.workerId === c.userIds.A2).reduce((s, r) => s + r.qty, 0),
      };
    };
    const before = await sums();
    expect(before).toEqual({ count: 2, negative: 0, a1: 6, a2: 4 });
    await c.call('kcs', 'post', `/floor/kcs/cut-bundles/${bundle.id}/close`).expect(201);
    await c.app.get(QcReviewsService).reviewCutBundle(
      bundle.id.toString(),
      {
        defectReasonId: c.w.defectReasonId.toString(),
        segments: [{ segmentSpecId: c.w.spec441.toString(), failedQty: 1, shortQty: 2 }],
        reason: 'thử gói 2',
      },
      c.userIds.kcs,
    );
    expect(await sums()).toEqual(before);
    const progress = await c.app.get(SteelIssuesService).getPhoiProgress(w.piId.toString());
    const seg = progress[0].segments.find((s) => s.segmentSpecId === c.w.spec441.toString())!;
    expect(seg.reportedQty).toBe(10);
    expect(seg.failed).toBe(1);
    expect(seg.shortQty).toBe(2);
    expect((seg.done ?? 0) - (seg.failed ?? 0)).toBe(7);
  });

  // ===================================================================================
  const failedNotices = async (w: CutWorld) => {
    const rows = await prisma.notification.findMany({
      where: {
        type: 'QC_FAILED',
        title: { contains: w.code },
        recipients: { some: { userId: { in: idsAll() } } },
      },
      include: { recipients: true },
    });
    return rows;
  };
  const failTwo = async (w: CutWorld, bundleId: bigint) => {
    await c.call('kcs', 'post', `/floor/kcs/cut-bundles/${bundleId}/close`).expect(201);
    await c.app.get(QcReviewsService).reviewCutBundle(
      bundleId.toString(),
      {
        defectReasonId: c.w.defectReasonId.toString(),
        segments: [{ segmentSpecId: c.w.spec441.toString(), failedQty: 2 }],
        reason: 'thử gói 2',
      },
      c.userIds.kcs,
    );
    return failedNotices(w);
  };

  it('AC31: KCS chấm lỗi 2 đoạn đợt cả tổ WA -> câu "thống kê nhập bù" (không "quét mã"); người nhận có TK gộp, QLSX WA, QLSX không xưởng; KHÔNG có TK Sơn, QLSX WB', async () => {
    const w = await c.newCutWorld({ issues: 1 });
    await c.setSwitch('A', true);
    await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 6 }], c.userIds.A1),
    ).expect(201);
    const bundle = (await bundlesOf(w))[0];
    const notices = await failTwo(w, bundle.id);
    expect(notices.length).toBeGreaterThan(0);
    const text = notices.map((n) => `${n.title} ${n.message}`).join(' ');
    expect(text).toMatch(/thống kê nhập (cắt )?bù/);
    expect(text).not.toMatch(/quét mã/i);
    const recipients = new Set(notices.flatMap((n) => n.recipients.map((r) => r.userId)));
    expect(recipients.has(c.userIds.tkGop)).toBe(true);
    expect(recipients.has(c.userIds.qlsxA)).toBe(true);
    expect(recipients.has(c.userIds.qlsx)).toBe(true);
    expect(recipients.has(c.userIds.tkSon)).toBe(false);
    expect(recipients.has(c.userIds.qlsxB)).toBe(false);
  });

  it('AC31 (hồi quy, R7): đợt của xưởng WB (tắt) chấm lỗi -> câu cũ "quét mã", người nhận như cũ (tài khoản tổ Phôi + QLSX WB), KHÔNG có TK gộp', async () => {
    const w = await c.newCutWorld({ ws: 'B', issues: 1 });
    await c.setSwitch('A', true); // WA bật không ảnh hưởng lệnh WB
    await scanReport(c, 'B1', 'LB1', cutBody(c, w, [{ spec: 'spec441', qty: 6 }])).expect(201);
    const bundle = (await bundlesOf(w))[0];
    const notices = await failTwo(w, bundle.id);
    expect(notices.length).toBeGreaterThan(0);
    const text = notices.map((n) => `${n.title} ${n.message}`).join(' ');
    expect(text).toMatch(/quét mã/i);
    expect(text).not.toMatch(/thống kê nhập/);
    const recipients = new Set(notices.flatMap((n) => n.recipients.map((r) => r.userId)));
    expect(recipients.has(c.userIds.qlsxB)).toBe(true);
    expect(recipients.has(c.userIds.tkGop)).toBe(false);
  });
});
