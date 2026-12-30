import { randomUUID } from 'crypto';
import { SteelIssueStatus } from '../../src/generated/prisma/client';
import { SteelIssuesService } from '../../src/modules/steel-issues/steel-issues.service';
import {
  Batch,
  CutImportCtx,
  createCutImportCtx,
  cutFiles,
  cutSheet,
  dataOf,
  exactFiles,
  messageOf,
} from './nhap-bang-cat.fixture';

/**
 * Đoạn V14 dưới 120 mm tool chừa ra khỏi bảng cắt (quản lý chốt 29/12/2026): người nhập khai "cắt tay từ phôi dư" thì lưu được, và
 * phép tính sắt ở Phôi không coi các đoạn đó là cắt từ cây đã xuất. App thật qua DB test.
 */
jest.setTimeout(180_000);

const SETS = 10;
/** 8 đoạn 100 mm mỗi bộ: 80 đoạn = 8 m, vượt hẳn dung sai 2% nếu tính nhầm vào 10 cây đã nhận. */
const HAND = { mm: 100, per: 8 };
const HAND_QTY = SETS * HAND.per;

interface Preview {
  checkHash: string;
  canSave: boolean;
  blocks: { code: string; message: string }[];
  segments: {
    cutLengthMm: number;
    manualCut: number;
    canCutByHand: boolean;
    delta: number;
    status: string;
  }[];
}

describe('Nhập bảng cắt: đoạn V14 ngắn cắt tay từ phôi dư', () => {
  let c: CutImportCtx;
  let issues: SteelIssuesService;
  const prevHandover = process.env.STAGE_HANDOVER_ENABLED;

  beforeAll(async () => {
    process.env.STAGE_HANDOVER_ENABLED = 'true';
    c = await createCutImportCtx('nbctay');
    issues = c.app.get(SteelIssuesService, { strict: false });
  });

  beforeEach(() => c.resetConfig());

  afterAll(async () => {
    if (prevHandover === undefined) delete process.env.STAGE_HANDOVER_ENABLED;
    else process.env.STAGE_HANDOVER_ENABLED = prevHandover;
    if (c) await c.cleanup();
  });

  const v14Files = (sets: number) =>
    cutFiles(cutSheet([{ a: 5, b: 6, bars: sets, offcut: 10 }], 6000, 'V14x0.6'));
  const manualCut = (b: Batch, qty: number) => ({
    edits: { manualCut: [{ segmentSpecId: b.specHand!.toString(), qty }] },
  });
  const look = async (b: Batch, extra = {}) => {
    const res = await c.preview('statsA', c.payloadFor(b, v14Files(SETS), extra));
    expect([res.status, res.status < 300 ? '' : messageOf(res)]).toEqual([expect.toBeOk(), '']);
    return dataOf<Preview>(res);
  };
  const shortRow = (p: Preview) => p.segments.find((s) => s.cutLengthMm === HAND.mm)!;

  /** Lệnh đã duyệt với đoạn cắt tay, xưởng đang chạy, Phôi đã nhận đủ 10 cây. */
  const runningInvoice = async () => {
    const b = await c.mkBatch({ qty: SETS, handCut: HAND });
    const saved = await c.importOk(c.payloadFor(b, v14Files(SETS), manualCut(b, HAND_QTY)));
    const piId = await c.createInvoice(b, saved.id);
    await c.sendToBoss(piId);
    await c.bossApprove(b, piId);
    const orderIds = await c.orderIdsOf(piId);
    await c.prisma.productionOrder.updateMany({
      where: { id: { in: orderIds } },
      data: { floorStage: 'ACTIVE', floorStartedAt: new Date() },
    });
    const issue = await c.prisma.steelIssue.create({
      data: {
        productionInvoiceId: piId,
        materialId: b.materialId,
        barLengthMm: 6000,
        barCount: SETS,
        issuedById: c.users.keeper,
        status: SteelIssueStatus.RECEIVED,
        receivedAt: new Date(),
        receivedById: c.users.worker,
        receivedBarCount: SETS,
      },
    });
    const cut = (specId: bigint, qty: number) =>
      issues.recordCutBatch(
        issue.id.toString(),
        {
          productionOrderId: orderIds[0].toString(),
          segments: [{ segmentSpecId: specId.toString(), qty }],
        },
        c.users.worker,
        randomUUID(),
      );
    return { b, piId, orderId: orderIds[0], planId: BigInt(saved.id), cut };
  };

  it('chưa khai thì chặn; khai thiếu vẫn chặn; khai đủ thì lưu, khai dư chỉ tính tới số cần', async () => {
    const b = await c.mkBatch({ qty: SETS, handCut: HAND });

    const before = await look(b);
    expect(before.blocks.map((x) => x.code)).toEqual(['SEGMENT_SHORT']);
    expect(shortRow(before)).toMatchObject({
      canCutByHand: true,
      manualCut: 0,
      delta: -HAND_QTY,
      status: 'SHORT',
    });
    expect(before.segments.filter((s) => s.canCutByHand)).toHaveLength(1);

    const partly = await look(b, manualCut(b, HAND_QTY - 1));
    expect([partly.canSave, shortRow(partly).delta]).toEqual([false, -1]);

    const full = await look(b, manualCut(b, HAND_QTY + 500));
    expect([full.canSave, full.blocks]).toEqual([true, []]);
    expect(shortRow(full)).toMatchObject({ manualCut: HAND_QTY, delta: 0, status: 'OK' });
    expect(full.checkHash).not.toBe(before.checkHash);

    // Lưu mà không khai thì máy chủ vẫn chặn, dù màn gửi mã kiểm của lần đã khai.
    const sneaky = await c.save('statsA', {
      ...c.payloadFor(b, v14Files(SETS)),
      checkHash: full.checkHash,
    });
    expect(sneaky.status).toBeGreaterThanOrEqual(400);
    expect(await c.plansOf(b)).toHaveLength(0);

    const saved = await c.importOk(c.payloadFor(b, v14Files(SETS), manualCut(b, HAND_QTY)));
    const plan = await c.planOf(saved.id);
    expect(plan.lines).toHaveLength(1);
    expect(plan.lines[0].pieceSummary).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          size: HAND.mm,
          demand: HAND_QTY,
          produced: 0,
          manualCut: HAND_QTY,
        }),
      ]),
    );
  });

  it('sắt V15 cùng cỡ không khai được: máy chủ bỏ qua số khai', async () => {
    const b = await c.mkBatch({ qty: SETS });
    const res = await c.preview(
      'statsA',
      c.payloadFor(b, exactFiles(SETS - 1), {
        edits: { manualCut: [{ segmentSpecId: b.specA.toString(), qty: 5 }] },
      }),
    );
    const p = dataOf<Preview>(res);
    expect(p.canSave).toBe(false);
    expect(p.segments.every((s) => !s.canCutByHand && s.manualCut === 0)).toBe(true);
  });

  it('Phôi báo cắt đủ mọi đoạn, kể cả đoạn cắt tay, không bị báo vượt sắt đã nhận', async () => {
    const { b, piId, cut } = await runningInvoice();
    await cut(b.specA, 5 * SETS);
    await cut(b.specB, 6 * SETS);
    await cut(b.specHand!, HAND_QTY);

    const progress = await issues.getPhoiProgress(piId.toString());
    const balances = progress.flatMap((i) => (i.steelBalance ? [i.steelBalance] : []));
    expect(balances.length).toBeGreaterThan(0);
    expect(balances.every((x) => x.overMm === 0)).toBe(true);
  });

  it('SKU đã huỷ, QLSX cho cắt tiếp: đoạn cắt tay không bị chặn vì hết sắt đã xuất', async () => {
    const { b, piId, orderId, cut } = await runningInvoice();
    await cut(b.specA, 5 * SETS);
    await cut(b.specB, 6 * SETS);
    await c.prisma.productionOrder.update({
      where: { id: orderId },
      data: { status: 'CANCELLED' },
    });
    await c.prisma.productionOrderCancelRequest.create({
      data: {
        productionOrderId: orderId,
        status: 'APPROVED',
        cutDecision: 'CONTINUE',
        reason: 'Thử huỷ rồi cắt tiếp',
        requestedById: c.users.worker,
      },
    });
    const maxNow = async () => {
      const segs = (await issues.getPhoiProgress(piId.toString())).flatMap((i) => i.segments);
      return segs.find((s) => s.cutLengthMm === HAND.mm)!.byOrder[0].maxNow;
    };
    expect(await maxNow()).toBe(HAND_QTY);
    await cut(b.specHand!, HAND_QTY);
    expect(await maxNow()).toBe(0);
  });

  it('đối chứng: bảng không ghi số cắt tay thì cùng số đoạn đó bị chặn vì vượt sắt đã nhận', async () => {
    const { b, planId, cut } = await runningInvoice();
    const [line] = (await c.planOf(planId)).lines;
    const summary = (line.pieceSummary as { manualCut?: number }[]).map((p) => ({
      ...p,
      manualCut: undefined,
    }));
    await c.prisma.cuttingProposalLine.update({
      where: { id: line.id },
      data: { pieceSummary: JSON.parse(JSON.stringify(summary)) as object[] },
    });
    await cut(b.specA, 5 * SETS);
    await cut(b.specB, 6 * SETS);
    await expect(cut(b.specHand!, HAND_QTY)).rejects.toThrow('đã báo cắt hết phần được phép');
  });
});
