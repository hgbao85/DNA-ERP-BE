import {
  IssueSlipLineKind,
  MfgStage,
  ProductionBatchStatus,
  ProcessStep,
  StockLedgerRefType,
  StockReservationRefType,
} from '../../src/generated/prisma/client';
import { IssueSlipsService } from '../../src/modules/issue-slips/issue-slips.service';
import { MaterialYieldRecipeIssuesService } from '../../src/modules/material-yield-recipes/material-yield-recipe-issues.service';
import { MaterialYieldRecipeProductionService } from '../../src/modules/material-yield-recipes/material-yield-recipe-production.service';
import { LoiC, LenhRef, RecipeRef, URL_IMG } from './loi-c.fixture';
import { P1Harness, P1World, createHarness, httpStatus, msg } from './p1-kcs.fixture';

/**
 * Lỗi C phần 1 (07/12/2026) - phía XƯỞNG của tồn chung chốt / pat trên Postgres TEST thật (AC13, AC14, AC16-AC21):
 * phiếu xuất "Dùng chung" sắt phi / la tấm, route theo lệnh bị chặn khi công thức đã bật, KCS chấm đợt đã gửi trước giờ bật,
 * Hàn / Sơn báo mảnh TỰ TRỪ tồn chung (cùng giao dịch, gửi lại không trừ 2 lần), đảo lần báo.
 * AC15 (Phôi báo cắt không chọn lệnh -> KCS đạt -> tồn kho xưởng) đi qua HTTP: xem test/loi-c-ton-chung.e2e-spec.ts.
 */
describe('Lỗi C - tồn chung phía xưởng (integration, real Postgres)', () => {
  let h: P1Harness;
  let w: P1World;
  let L: LoiC;
  let slips: IssueSlipsService;
  let issues: MaterialYieldRecipeIssuesService;
  let myield: MaterialYieldRecipeProductionService;
  const tag = `lcx-${Date.now()}`;
  let keySeq = 0;
  const key = (p: string) => `${tag}-${p}-${(keySeq += 1)}`;

  beforeAll(async () => {
    h = await createHarness({ realEmit: true });
    w = new P1World(h, tag);
    await w.init();
    L = new LoiC(h, w, tag);
    await L.init();
    slips = h.moduleRef.get(IssueSlipsService, { strict: false });
    issues = h.moduleRef.get(MaterialYieldRecipeIssuesService, { strict: false });
    myield = h.moduleRef.get(MaterialYieldRecipeProductionService, { strict: false });
  }, 120_000);

  afterAll(async () => {
    if (!h) return;
    if (L) await L.cleanup();
    await h.close();
  }, 120_000);

  // -------------------------------------------------------------------------------------------
  // Phiếu xuất "Dùng chung" (AC13, AC14)
  // -------------------------------------------------------------------------------------------
  describe('Phiếu xuất Dùng chung sắt phi / la tấm', () => {
    const sharedSlip = async (materialId: bigint, qty: number) => {
      const slip = await slips.create(
        {
          recipientName: 'Nguoi nhan thu',
          lines: [{ kind: IssueSlipLineKind.SHARED, materialId: materialId.toString(), qty }],
        },
        w.admin,
        null,
      );
      return slips.confirm(slip.id, [URL_IMG], w.admin, null, key('xk'));
    };

    it('AC13: sắt phi 6 là nguyên liệu của công thức đã bật, tồn 40 -> xuất Dùng chung 25 kg: tồn 15, phiếu không gắn lệnh', async () => {
      const steel = await L.steelGroupId();
      const rc = await L.mkRecipe('X13', { ppb: 1, steelGroupId: steel });
      await L.stock(rc.inputId, L.wsX.phoiWhId, 40);

      await sharedSlip(rc.inputId, 25);

      expect(await L.onHand(rc.inputId, L.wsX.phoiWhId)).toBe(15);
      const lines = await h.prisma.issueSlipLine.findMany({ where: { materialId: rc.inputId } });
      expect(
        lines.map((l) => ({ kind: l.kind, pi: l.productionInvoiceId, order: l.productionOrderId })),
      ).toEqual([{ kind: IssueSlipLineKind.SHARED, pi: null, order: null }]);
      expect(
        await h.prisma.stockLedger.count({
          where: { materialId: rc.inputId, refType: StockLedgerRefType.ISSUE_SLIP_SHARED },
        }),
      ).toBe(1);
    });

    it('AC13 (đối chứng, xanh trước và sau): sắt cây hoặc sắt phi của công thức CHƯA bật xuất Dùng chung -> 400 "xuất theo lệnh"', async () => {
      const steel = await L.steelGroupId();
      const off = await L.mkRecipe('X13B', { ppb: 1, steelGroupId: steel, since: null });
      await L.stock(off.inputId, L.wsX.phoiWhId, 40);
      const bar = await L.mkMaterial('X13CAY', 'cay', { steelGroupId: steel });
      await L.stock(bar.id, L.wsX.phoiWhId, 40);

      const errOff = await sharedSlip(off.inputId, 5).then(
        () => null,
        (e: unknown) => e,
      );
      const errBar = await sharedSlip(bar.id, 5).then(
        () => null,
        (e: unknown) => e,
      );

      expect(msg(errOff)).toContain('xuất theo lệnh');
      expect(msg(errBar)).toContain('xuất theo lệnh');
      expect(await L.onHand(off.inputId, L.wsX.phoiWhId)).toBe(40);
    });

    it('AC14: la tấm tồn 50, 30 đang giữ cho pat kiểu (i) của lệnh A -> xuất Dùng chung 30 bị 409 "chỉ còn 20"; xuất 20 được', async () => {
      const steel = await L.steelGroupId();
      const rc = await L.mkRecipe('X14', {
        ppb: 90,
        inUnit: 'tam',
        outUnit: 'cai',
        steelGroupId: steel,
      });
      await L.stock(rc.inputId, L.wsX.phoiWhId, 50);
      const a = await L.mkLenh({ recipes: [], qty: 5 });
      await h.prisma.stockReservation.create({
        data: {
          warehouseId: L.wsX.phoiWhId,
          materialId: rc.inputId,
          productionInvoiceId: a.piId,
          quantity: 30,
          refType: StockReservationRefType.PRODUCTION_INVOICE,
          refId: a.piId.toString(),
          idempotencyKey: key('giu'),
          stockLengthMm: 0,
          spec: '',
        },
      });

      const err = await sharedSlip(rc.inputId, 30).then(
        () => null,
        (e: unknown) => e,
      );

      expect(httpStatus(err)).toBe(409);
      expect(msg(err)).toContain('chỉ còn 20');
      await sharedSlip(rc.inputId, 20);
      expect(await L.onHand(rc.inputId, L.wsX.phoiWhId)).toBe(30);
    });
  });

  // -------------------------------------------------------------------------------------------
  // Luồng theo lệnh bị chặn / đợt cũ (AC1, AC16, 4b-18)
  // -------------------------------------------------------------------------------------------
  describe('Công thức đã bật: luồng theo lệnh', () => {
    it('AC16: báo cắt THEO LỆNH cho công thức đã bật -> 400 chỉ sang khối "Chốt, pat - tồn chung"', async () => {
      const rc = await L.mkRecipe('X16', { ppb: 1 });
      const l = await L.mkLenh({ recipes: [{ outputId: rc.outputId, qtyPerPiece: 1 }], qty: 10 });

      const err = await myield
        .recordStepBatch(
          l.piId.toString(),
          { recipeId: rc.recipeId.toString(), step: ProcessStep.CAT, qty: 5 },
          w.workerA,
          'PHOI',
          key('batch'),
        )
        .then(
          () => null,
          (e: unknown) => e,
        );

      expect(httpStatus(err)).toBe(400);
      expect(msg(err)).toContain('tồn chung');
      expect(
        await h.prisma.materialYieldStepBatch.count({ where: { recipeId: rc.recipeId } }),
      ).toBe(0);
    });

    it('AC1: xuất sắt phi THEO LỆNH (dòng công thức) cho công thức đã bật -> 400 chỉ sang "Dùng chung"', async () => {
      const steel = await L.steelGroupId();
      const rc = await L.mkRecipe('X1X', { ppb: 1, steelGroupId: steel });
      await L.stock(rc.inputId, L.wsX.phoiWhId, 40);
      const l = await L.mkLenh({ recipes: [{ outputId: rc.outputId, qtyPerPiece: 1 }], qty: 10 });

      const err = await issues
        .create(
          l.piId.toString(),
          { recipeId: rc.recipeId.toString(), issuedQty: 5 },
          w.admin,
          null,
          key('rx'),
        )
        .then(
          () => null,
          (e: unknown) => e,
        );

      expect(httpStatus(err)).toBe(400);
      expect(msg(err)).toContain('Dùng chung');
      expect(await L.onHand(rc.inputId, L.wsX.phoiWhId)).toBe(40);
    });

    it('4b-18: đợt THEO LỆNH (lệnh xưởng Y) đã gửi KCS trước giờ bật vẫn chấm xong, đạt vào kho Phôi của xưởng Y (không phải kho gốc X)', async () => {
      const rc = await L.mkRecipe('X18', { ppb: 1, processSteps: [ProcessStep.CAT] });
      const l = await L.mkLenh({
        recipes: [{ outputId: rc.outputId, qtyPerPiece: 1 }],
        qty: 10,
        workshopId: L.wsY.id,
      });
      const bundle = await h.prisma.materialYieldStepBundle.create({
        data: {
          productionInvoiceId: l.piId,
          recipeId: rc.recipeId,
          step: ProcessStep.CAT,
          qty: 10,
          status: 'AWAITING_QC',
          submittedById: w.qlsx,
        },
      });
      await h.prisma.materialYieldStepBatch.create({
        data: {
          productionInvoiceId: l.piId,
          recipeId: rc.recipeId,
          step: ProcessStep.CAT,
          qty: 10,
          materialYieldStepBundleId: bundle.id,
          reportedById: w.workerA,
        },
      });

      await h.api.reviewMaterialYieldStep(bundle.id.toString(), { failedQty: 0 }, w.kcsA);

      expect({
        khoY: await L.onHand(rc.outputId, L.wsY.phoiWhId),
        khoX: await L.onHand(rc.outputId, L.wsX.phoiWhId),
      }).toEqual({ khoY: 10, khoX: 0 });
    });
  });

  // -------------------------------------------------------------------------------------------
  // Hàn / Sơn báo mảnh tự trừ (AC17-AC21)
  // -------------------------------------------------------------------------------------------
  describe('Báo mảnh tự trừ tồn chung', () => {
    interface Setup {
      chot: RecipeRef;
      pat: RecipeRef;
      lenh: LenhRef;
    }

    /** Mảnh "Khung lưng": 0,1 kg chốt + 2 pat / mảnh; lệnh 100 mảnh. Tồn chốt `chotStock`, pat `patStock` ở kho Phôi của xưởng lệnh. */
    const mkKhung = async (
      t: string,
      o: {
        workshopId?: bigint;
        chotStock?: number;
        patStock?: number;
        needsHan?: boolean;
        needsSon?: boolean;
        since?: Date;
        /** Giờ bật riêng của công thức pat (mặc định như `since`). */
        patSince?: Date;
        qtyChot?: number;
      } = {},
    ): Promise<Setup> => {
      const wsId = o.workshopId ?? L.wsX.id;
      const whId = wsId === L.wsY.id ? L.wsY.phoiWhId : L.wsX.phoiWhId;
      const chot = await L.mkRecipe(`${t}C`, { ppb: 1, since: o.since });
      const pat = await L.mkRecipe(`${t}P`, {
        ppb: 90,
        outUnit: 'cai',
        inUnit: 'tam',
        since: o.patSince ?? o.since,
      });
      if (o.chotStock) await L.stock(chot.outputId, whId, o.chotStock);
      if (o.patStock) await L.stock(pat.outputId, whId, o.patStock);
      const lenh = await L.mkLenh({
        recipes: [
          { outputId: chot.outputId, qtyPerPiece: o.qtyChot ?? 0.1 },
          { outputId: pat.outputId, qtyPerPiece: 2 },
        ],
        qty: 100,
        workshopId: wsId,
        needsHan: o.needsHan ?? true,
        needsSon: o.needsSon ?? false,
      });
      return { chot, pat, lenh };
    };

    const report = (s: Setup, stage: MfgStage, qty: number, idem: string) =>
      h.batches.recordProductionBatch(
        s.lenh.orderIds[0].toString(),
        { pieceId: s.lenh.pieceId.toString(), qty, stage },
        w.workerA,
        stage === MfgStage.HAN ? 'HAN' : 'SON',
        idem,
      );

    const reportIdOf = async (idem: string) =>
      (await h.prisma.floorReport.findFirstOrThrow({ where: { idempotencyKey: idem } })).id;

    const consumeEntries = (materialId: bigint) =>
      h.prisma.stockLedger.findMany({
        where: { materialId, refType: StockLedgerRefType.SHARED_POOL_CONSUME },
        orderBy: { id: 'asc' },
      });

    it('AC17: Hàn báo 50 mảnh (0,1 kg chốt + 2 pat) -> chốt -5, pat -100, bút toán SHARED_POOL_CONSUME theo lần báo; gửi lại cùng khoá không trừ lần 2', async () => {
      const s = await mkKhung('X17', { chotStock: 20, patStock: 300 });
      const idem = key('han');

      await report(s, MfgStage.HAN, 50, idem);
      await report(s, MfgStage.HAN, 50, idem);

      const reportId = await reportIdOf(idem);
      expect({
        chot: await L.onHand(s.chot.outputId, L.wsX.phoiWhId),
        pat: await L.onHand(s.pat.outputId, L.wsX.phoiWhId),
        butToanChot: (await consumeEntries(s.chot.outputId)).map((e) => [
          e.refId,
          e.qty.toNumber(),
        ]),
        butToanPat: (await consumeEntries(s.pat.outputId)).map((e) => [e.refId, e.qty.toNumber()]),
      }).toEqual({
        chot: 15,
        pat: 200,
        butToanChot: [[reportId.toString(), 5]],
        butToanPat: [[reportId.toString(), 100]],
      });
    });

    it('AC17: 0,1 kg x 3 mảnh -> sổ ghi đúng 0,3 (không 0,30000000000000004)', async () => {
      const s = await mkKhung('X17B', { chotStock: 20, patStock: 300 });

      await report(s, MfgStage.HAN, 3, key('han'));

      const entries = await consumeEntries(s.chot.outputId);
      expect(entries.map((e) => e.qty.toString())).toEqual(['0.3']);
    });

    it('AC17: Hàn lệnh xưởng Y trừ kho Phôi Y, không trừ kho X', async () => {
      const s = await mkKhung('X17C', { workshopId: L.wsY.id, chotStock: 20, patStock: 300 });
      await L.stock(s.chot.outputId, L.wsX.phoiWhId, 20);

      await report(s, MfgStage.HAN, 50, key('han'));

      expect({
        chotY: await L.onHand(s.chot.outputId, L.wsY.phoiWhId),
        chotX: await L.onHand(s.chot.outputId, L.wsX.phoiWhId),
      }).toEqual({ chotY: 15, chotX: 20 });
    });

    it('AC18: tồn pat 30, Hàn báo 50 mảnh (cần 100) -> lần báo thành công, tồn pat = -70', async () => {
      const s = await mkKhung('X18N', { chotStock: 20, patStock: 30 });

      await report(s, MfgStage.HAN, 50, key('han'));

      expect(await L.onHand(s.pat.outputId, L.wsX.phoiWhId)).toBe(-70);
      expect(
        await h.prisma.productionBatch.count({ where: { productionOrderId: s.lenh.orderIds[0] } }),
      ).toBe(1);
    });

    it('AC19: QLSX đảo lần báo -> chốt +5, pat +100 (bút toán ngược); đảo lần 2 -> 409 và không cộng thêm', async () => {
      const s = await mkKhung('X19', { chotStock: 20, patStock: 300 });
      const idem = key('han');
      await report(s, MfgStage.HAN, 50, idem);
      const reportId = (await reportIdOf(idem)).toString();
      const truocDao = {
        chot: await L.onHand(s.chot.outputId, L.wsX.phoiWhId),
        pat: await L.onHand(s.pat.outputId, L.wsX.phoiWhId),
      };

      await h.review.reverse(reportId, 'bao nham', w.admin);
      const second = await h.review.reverse(reportId, 'bao nham lan 2', w.admin).then(
        () => null,
        (e: unknown) => e,
      );

      expect(truocDao).toEqual({ chot: 15, pat: 200 });
      expect({
        chot: await L.onHand(s.chot.outputId, L.wsX.phoiWhId),
        pat: await L.onHand(s.pat.outputId, L.wsX.phoiWhId),
        lan2: httpStatus(second),
      }).toEqual({ chot: 20, pat: 300, lan2: 409 });
    });

    it('AC19 (4b-9): đảo sau khi đợt đã chốt -> 409 như cũ, tồn không đổi', async () => {
      const s = await mkKhung('X19B', { chotStock: 20, patStock: 300 });
      const idem = key('han');
      await report(s, MfgStage.HAN, 50, idem);
      const reportId = (await reportIdOf(idem)).toString();
      await h.prisma.productionBatch.updateMany({
        where: { productionOrderId: s.lenh.orderIds[0] },
        data: { status: ProductionBatchStatus.QC_DONE },
      });

      const err = await h.review.reverse(reportId, 'muon', w.admin).then(
        () => null,
        (e: unknown) => e,
      );

      expect(httpStatus(err)).toBe(409);
      expect(await L.onHand(s.chot.outputId, L.wsX.phoiWhId)).toBe(15);
    });

    it('AC20 (4b-9): công thức pat bật SAU lần báo (giờ bật ở tương lai) -> không trừ pat; chốt (đã bật) vẫn trừ; đảo lần báo chỉ cộng lại chốt', async () => {
      const future = new Date(Date.now() + 3_600_000);
      const s = await mkKhung('X20', { chotStock: 20, patStock: 300, patSince: future });
      const idem = key('han');

      await report(s, MfgStage.HAN, 50, idem);
      const afterReport = {
        chot: await L.onHand(s.chot.outputId, L.wsX.phoiWhId),
        pat: await L.onHand(s.pat.outputId, L.wsX.phoiWhId),
        butToanPat: (await consumeEntries(s.pat.outputId)).length,
      };
      await h.review.reverse((await reportIdOf(idem)).toString(), 'bao nham', w.admin);

      expect(afterReport).toEqual({ chot: 15, pat: 300, butToanPat: 0 });
      expect({
        chot: await L.onHand(s.chot.outputId, L.wsX.phoiWhId),
        pat: await L.onHand(s.pat.outputId, L.wsX.phoiWhId),
      }).toEqual({ chot: 20, pat: 300 });
    });

    it('AC21: mảnh KHÔNG qua Hàn (đi thẳng Sơn): Sơn báo 50 mảnh -> trừ như AC17', async () => {
      const s = await mkKhung('X21', {
        chotStock: 20,
        patStock: 300,
        needsHan: false,
        needsSon: true,
      });

      await report(s, MfgStage.SON, 50, key('son'));

      expect({
        chot: await L.onHand(s.chot.outputId, L.wsX.phoiWhId),
        pat: await L.onHand(s.pat.outputId, L.wsX.phoiWhId),
      }).toEqual({ chot: 15, pat: 200 });
    });

    it('AC21 (4b-8): mảnh qua Hàn rồi qua Sơn: trừ ở Hàn, báo Sơn KHÔNG trừ lần 2', async () => {
      const s = await mkKhung('X21B', {
        chotStock: 20,
        patStock: 300,
        needsHan: true,
        needsSon: true,
      });

      await report(s, MfgStage.HAN, 50, key('han'));
      await report(s, MfgStage.SON, 50, key('son'));

      expect(await L.onHand(s.chot.outputId, L.wsX.phoiWhId)).toBe(15);
      expect(await L.onHand(s.pat.outputId, L.wsX.phoiWhId)).toBe(200);
      expect((await consumeEntries(s.chot.outputId)).length).toBe(1);
    });
    it('V2: Hàn báo 100 mảnh (trừ 5 kg chốt 0,05), KCS ghi thực có 90 (thiếu 10, lỗi 0) -> chốt +0,5, pat +20', async () => {
      const s = await mkKhung('X22', { chotStock: 20, patStock: 300, qtyChot: 0.05 });
      await report(s, MfgStage.HAN, 100, key('han'));
      expect(await L.onHand(s.chot.outputId, L.wsX.phoiWhId)).toBeCloseTo(15, 6);

      const batch = await h.prisma.productionBatch.findFirstOrThrow({
        where: { productionOrderId: s.lenh.orderIds[0] },
      });
      await h.api.closeProductionBatch(batch.id.toString(), w.kcsA);
      await h.api.reviewProductionBatch(
        batch.id.toString(),
        { failedQty: 0, shortQty: 10, reason: 'thieu' },
        w.kcsA,
      );

      expect(await L.onHand(s.chot.outputId, L.wsX.phoiWhId)).toBeCloseTo(15.5, 6);
      expect(await L.onHand(s.pat.outputId, L.wsX.phoiWhId)).toBeCloseTo(120, 6);
    });

    it('V2: lỗi 5 + thiếu 5 -> chỉ cộng lại phần THIẾU: chốt +0,25, pat +10 (phần lỗi không cộng)', async () => {
      const s = await mkKhung('X22B', { chotStock: 20, patStock: 300, qtyChot: 0.05 });
      await report(s, MfgStage.HAN, 100, key('han'));
      const batch = await h.prisma.productionBatch.findFirstOrThrow({
        where: { productionOrderId: s.lenh.orderIds[0] },
      });
      await h.api.closeProductionBatch(batch.id.toString(), w.kcsA);

      await h.api.reviewProductionBatch(
        batch.id.toString(),
        {
          failedQty: 5,
          shortQty: 5,
          reason: 'loi thu',
          defectReasonId: w.defectReasonId.toString(),
        },
        w.kcsA,
      );

      expect(await L.onHand(s.chot.outputId, L.wsX.phoiWhId)).toBeCloseTo(15.25, 6);
      expect(await L.onHand(s.pat.outputId, L.wsX.phoiWhId)).toBeCloseTo(110, 6);
    });

    it('V2 (trần): công thức pat bật SAU lần báo (chưa bị trừ) -> KCS ghi thiếu không cộng lại pat; chốt vẫn cộng', async () => {
      const future = new Date(Date.now() + 3_600_000);
      const s = await mkKhung('X22C', {
        chotStock: 20,
        patStock: 300,
        qtyChot: 0.05,
        patSince: future,
      });
      await report(s, MfgStage.HAN, 100, key('han'));
      const batch = await h.prisma.productionBatch.findFirstOrThrow({
        where: { productionOrderId: s.lenh.orderIds[0] },
      });
      await h.api.closeProductionBatch(batch.id.toString(), w.kcsA);

      await h.api.reviewProductionBatch(
        batch.id.toString(),
        { failedQty: 0, shortQty: 10, reason: 'thieu' },
        w.kcsA,
      );

      expect(await L.onHand(s.pat.outputId, L.wsX.phoiWhId)).toBe(300);
      expect(await L.onHand(s.chot.outputId, L.wsX.phoiWhId)).toBeCloseTo(15.5, 6);
    });
  });
});
