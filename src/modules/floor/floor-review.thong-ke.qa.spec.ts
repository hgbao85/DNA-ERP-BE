import { ProcessStep } from '../../generated/prisma/client';
import { WorkshopScopeService } from '../../common/workshop-scope/workshop-scope.service';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { loadMaterialYieldNeed } from '../material-yield-recipes/material-yield-need.util';
import { MaterialYieldRecipeProductionService } from '../material-yield-recipes/material-yield-recipe-production.service';
import { ProductionBatchesService } from '../production-batches/production-batches.service';
import { SteelIssuesService } from '../steel-issues/steel-issues.service';
import { FloorReviewService } from './floor-review.service';
import { listKcsPendingItems } from './kcs-pending.util';

/**
 * UB5 (QA, Gói 2 - thống kê nhập thay công nhân, 08/12/2026) - màn đợt chờ KCS (`GET /floor/review` = `listOpen`) và KCS chốt nhóm:
 * AC17 (đợt cắt cả tổ = 1 thẻ "Cả tổ" có từng lần nhập), AC18 (nhóm công đoạn phụ cả tổ = 1 nhóm), AC19 (lô mảnh cả tổ),
 * AC32 (từng lần có người làm + "nhập bởi", không có số đạt / lỗi theo người), AC18-D7b (`closeStepGroup` nhóm cả tổ không gửi người làm).
 *
 * Hợp đồng thiết kế mục 8 Q7a: mỗi đợt thêm `isTeam`; đợt cả tổ có `ownerName = "Cả tổ"`; mỗi lần báo thêm `workerName`, `enteredByName`.
 * Q7b: `closeStepGroup` nhận `isTeam: true` (không `workerId`).
 * Tên trường gom ở 1 chỗ để sửa 1 lần nếu Lead đổi (D7 trong kế hoạch).
 */
const F = { team: 'isTeam', owner: 'ownerName', worker: 'workerName', enteredBy: 'enteredByName' };

jest.mock('./kcs-pending.util', () => ({
  ...jest.requireActual<Record<string, unknown>>('./kcs-pending.util'),
  listKcsPendingItems: jest.fn(),
}));
jest.mock('../material-yield-recipes/material-yield-need.util', () => ({
  loadMaterialYieldNeed: jest.fn(),
}));
const listKcsPendingMock = listKcsPendingItems as jest.Mock;
const yieldNeedMock = loadMaterialYieldNeed as jest.Mock;

const TEAM_LABEL = 'Cả tổ';

describe('UB5 FloorReviewService: thẻ đợt cả tổ + KCS chốt nhóm cả tổ (Gói 2)', () => {
  let prisma: {
    productionBatch: { findMany: jest.Mock; groupBy: jest.Mock; findUnique: jest.Mock };
    cutBundle: { findMany: jest.Mock };
    stepBatch: { findMany: jest.Mock };
    stepBundle: { findMany: jest.Mock };
    pieceStepBatch: { findMany: jest.Mock };
    materialYieldStepBatch: { findMany: jest.Mock };
    productionInvoice: { findMany: jest.Mock };
    productionOrder: { findMany: jest.Mock };
  };
  let steelIssues: {
    getPhoiProgress: jest.Mock;
    getStepProgress: jest.Mock;
    submitStepBundle: jest.Mock;
  };
  let productionBatches: { getBatchPlanBatch: jest.Mock };
  let service: FloorReviewService;

  const user = (n: string) => ({ firstName: n, lastName: 'Họ', username: n.toLowerCase() });
  const at = (iso: string) => new Date(iso);
  const material = { id: 7n, code: 'SAT-12', name: 'Sắt 12' };
  const pi = { id: 45n, code: 'PI-45' };
  const order = { id: 41n, poNumber: 'PO-41', mfgProduct: { factoryCode: 'GHE' } };
  const spec = (cutLengthMm: number) => ({ cutLengthMm: { toString: () => String(cutLengthMm) } });

  /** Dòng sổ: NGƯỜI NHẬP `reportedBy`, NGƯỜI LÀM `worker`. */
  const report = (id: number, createdAt: string, worker: string, enteredBy: string, qty = 5) => ({
    id: BigInt(id),
    createdAt: at(createdAt),
    reversalOfId: null,
    reportedBy: user(enteredBy),
    workerId: `cn-${worker.toLowerCase()}`,
    worker: user(worker),
    workstation: { code: 'M1', name: 'Máy 1' },
    lines: [{ qty, segmentSpec: spec(441), piece: null }],
    reversedBy: null,
  });

  const stepBatch = (
    id: number,
    isTeam: boolean,
    reportedById: string | null,
    rep: ReturnType<typeof report>,
    qty: number,
  ) => ({
    id: BigInt(id),
    productionInvoiceId: 45n,
    materialId: 7n,
    step: 'UON',
    productionOrderId: 41n,
    createdAt: rep.createdAt,
    reportedById,
    isTeam,
    reportedBy: reportedById ? rep.reportedBy : null,
    material,
    productionInvoice: pi,
    productionOrder: order,
    segments: [{ segmentSpecId: 63n, qty, segmentSpec: spec(441) }],
    floorReports: [rep],
  });

  const cutBundle = (id: number, isTeam: boolean, openedBy: string, reports: unknown[]) => ({
    id: BigInt(id),
    productionOrderId: 41n,
    createdAt: at('2026-12-08T01:00:00Z'),
    isTeam,
    openedById: `id-${openedBy.toLowerCase()}`,
    openedBy: user(openedBy),
    segments: [{ segmentSpecId: 63n, qty: 10, segmentSpec: spec(441) }],
    steelIssue: { material, productionInvoice: pi },
    productionOrder: order,
    floorReports: reports,
  });

  const get = (o: unknown, k: string): unknown => (o as Record<string, unknown>)[k];

  beforeEach(() => {
    prisma = {
      productionBatch: {
        findMany: jest.fn().mockResolvedValue([]),
        groupBy: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue({ stage: 'HAN' }),
      },
      cutBundle: { findMany: jest.fn().mockResolvedValue([]) },
      stepBatch: { findMany: jest.fn().mockResolvedValue([]) },
      stepBundle: { findMany: jest.fn().mockResolvedValue([]) },
      pieceStepBatch: { findMany: jest.fn().mockResolvedValue([]) },
      materialYieldStepBatch: { findMany: jest.fn().mockResolvedValue([]) },
      productionInvoice: { findMany: jest.fn().mockResolvedValue([{ id: 45n }]) },
      productionOrder: {
        findMany: jest.fn((args?: { where?: { status?: string } }) =>
          Promise.resolve(
            args?.where?.status === 'CANCELLED'
              ? []
              : [{ ...order, productionInvoiceItem: { productionInvoiceId: 45n } }],
          ),
        ),
      },
    };
    steelIssues = {
      getPhoiProgress: jest.fn().mockResolvedValue([]),
      getStepProgress: jest.fn().mockResolvedValue([]),
      submitStepBundle: jest.fn().mockResolvedValue({ id: '1' }),
    };
    productionBatches = { getBatchPlanBatch: jest.fn().mockResolvedValue({}) };
    listKcsPendingMock.mockReset().mockResolvedValue([]);
    yieldNeedMock.mockReset().mockResolvedValue(new Map());
    service = new FloorReviewService(
      prisma as unknown as PrismaServiceType,
      steelIssues as unknown as SteelIssuesService,
      productionBatches as unknown as ProductionBatchesService,
      {
        getScope: jest
          .fn()
          .mockResolvedValue({ workshopId: null, workshopName: null, visibleWorkshopIds: null }),
      } as unknown as WorkshopScopeService,
      {} as MaterialYieldRecipeProductionService,
    );
  });

  describe('AC17 / AC32: đợt cắt cả tổ', () => {
    it('AC17: đợt cắt cả tổ = 1 thẻ "Cả tổ" (không ghi tên tài khoản nhập), có isTeam = true', async () => {
      prisma.cutBundle.findMany.mockResolvedValue([
        cutBundle(52, true, 'TKGop', [
          report(1, '2026-12-08T01:10:00Z', 'An', 'TKGop', 6),
          report(2, '2026-12-08T01:40:00Z', 'Binh', 'TKP2', 4),
        ]),
      ]);

      const r = await service.listOpen('PHOI');

      expect(r.cutBundles).toHaveLength(1);
      const b = r.cutBundles[0];
      expect(get(b, F.team)).toBe(true);
      expect(get(b, F.owner)).toBe(TEAM_LABEL);
    });

    it('AC32: từng lần nhập của đợt cả tổ có người làm + người nhập (2 người nhập khác nhau)', async () => {
      prisma.cutBundle.findMany.mockResolvedValue([
        cutBundle(52, true, 'TKGop', [
          report(1, '2026-12-08T01:10:00Z', 'An', 'TKGop', 6),
          report(2, '2026-12-08T01:40:00Z', 'Binh', 'TKP2', 4),
        ]),
      ]);

      const r = await service.listOpen('PHOI');

      const reps = r.cutBundles[0].reports;
      expect(reps).toHaveLength(2);
      expect(reps.map((x) => get(x, F.worker))).toEqual(['Họ An', 'Họ Binh']);
      expect(reps.map((x) => get(x, F.enteredBy))).toEqual(['Họ TKGop', 'Họ TKP2']);
    });

    it('AC32 (hồi quy, giữ khi thêm trường mới): lần nhập trong thẻ KHÔNG mang số đạt / lỗi theo người (KCS chấm cả đợt)', async () => {
      prisma.cutBundle.findMany.mockResolvedValue([
        cutBundle(52, true, 'TKGop', [report(1, '2026-12-08T01:10:00Z', 'An', 'TKGop', 6)]),
      ]);

      const r = await service.listOpen('PHOI');

      const keys = Object.keys(r.cutBundles[0].reports[0]);
      expect(keys.filter((k) => /passed|failed|good|reviewed|qc/i.test(k))).toEqual([]);
    });

    it('AC17: đợt cắt riêng của công nhân (xưởng tắt) báo isTeam = false và vẫn ghi tên người mở', async () => {
      prisma.cutBundle.findMany.mockResolvedValue([
        cutBundle(50, false, 'An', [report(1, '2026-12-08T01:10:00Z', 'An', 'An', 6)]),
      ]);

      const r = await service.listOpen('PHOI');

      const b = r.cutBundles[0];
      expect(get(b, F.team)).toBe(false);
      expect(b.openedByName).toBe('Họ An');
    });
  });

  describe('AC18: nhóm công đoạn phụ cả tổ', () => {
    it('AC18: 2 công nhân, 2 người nhập, cùng (PI, sắt, công đoạn, SKU) -> 1 nhóm "Cả tổ" cộng dồn số + 2 lần nhập', async () => {
      prisma.stepBatch.findMany.mockResolvedValue([
        stepBatch(1, true, 'tk-gop', report(1, '2026-12-08T01:00:00Z', 'An', 'TKGop'), 5),
        stepBatch(2, true, 'tkp2', report(2, '2026-12-08T02:00:00Z', 'Binh', 'TKP2'), 3),
      ]);

      const r = await service.listOpen('PHOI');

      expect(r.stepGroups).toHaveLength(1);
      const g = r.stepGroups[0];
      expect(get(g, F.team)).toBe(true);
      expect(get(g, F.owner)).toBe(TEAM_LABEL);
      expect(g.segments).toEqual([{ cutLengthMm: 441, qty: 8 }]);
      expect(g.reports.map((x) => get(x, F.worker))).toEqual(['Họ An', 'Họ Binh']);
    });

    it('AC18 (ca trộn): nhóm riêng của A1 (trước khi bật) + nhóm cả tổ cùng khoá -> 2 nhóm, số không lẫn', async () => {
      prisma.stepBatch.findMany.mockResolvedValue([
        stepBatch(1, false, 'cn-an', report(1, '2026-12-08T00:00:00Z', 'An', 'An'), 2),
        stepBatch(2, true, 'tk-gop', report(2, '2026-12-08T01:00:00Z', 'An', 'TKGop'), 5),
        stepBatch(3, true, 'tkp2', report(3, '2026-12-08T02:00:00Z', 'Binh', 'TKP2'), 3),
      ]);

      const r = await service.listOpen('PHOI');

      expect(r.stepGroups).toHaveLength(2);
      const team = r.stepGroups.find((g) => get(g, F.team) === true)!;
      const own = r.stepGroups.find((g) => get(g, F.team) === false)!;
      expect(team.segments).toEqual([{ cutLengthMm: 441, qty: 8 }]);
      expect(own.segments).toEqual([{ cutLengthMm: 441, qty: 2 }]);
      expect(own.workerId).toBe('cn-an');
    });

    it('AC18: KCS chốt nhóm cả tổ (isTeam: true, KHÔNG workerId) -> gom đủ nhóm cả tổ, không lọc "chưa biết người" (D7b)', async () => {
      const dto = {
        productionInvoiceId: '45',
        materialId: '7',
        step: 'UON',
        productionOrderId: '41',
        isTeam: true,
      };
      await (
        service as unknown as {
          closeStepGroup: (d: typeof dto, actorId: string) => Promise<unknown>;
        }
      ).closeStepGroup(dto, 'kcs-1');

      expect(steelIssues.submitStepBundle).toHaveBeenCalledTimes(1);
      const call = steelIssues.submitStepBundle.mock.calls[0] as unknown[];
      // Hôm nay thiếu workerId -> worker = { id: null } = lọc "dòng cũ chưa biết người" -> nhóm cả tổ báo "không còn lần báo nào".
      expect(JSON.stringify(call)).toContain('"isTeam":true');
      const worker = call[5] as { id?: string | null } | undefined;
      expect(worker?.id ?? undefined).toBeUndefined();
    });

    it('hồi quy: KCS chốt nhóm riêng của công nhân (có workerId) -> vẫn lọc đúng người, không đánh dấu cả tổ', async () => {
      await service.closeStepGroup(
        {
          productionInvoiceId: '45',
          materialId: '7',
          step: ProcessStep.UON,
          productionOrderId: '41',
          workerId: 'cn-an',
        },
        'kcs-1',
      );
      const call = steelIssues.submitStepBundle.mock.calls[0] as unknown[];
      expect(call[5]).toEqual({ id: 'cn-an' });
      expect(JSON.stringify(call)).not.toContain('"isTeam":true');
    });
  });

  describe('AC19: lô mảnh cả tổ', () => {
    it('AC19: lô Hàn cả tổ -> thẻ "Cả tổ" + từng lần nhập có người làm, người nhập', async () => {
      prisma.productionBatch.findMany.mockResolvedValue([
        {
          id: 106n,
          stage: 'HAN',
          productionOrderId: 41n,
          pieceId: 73n,
          reportedQty: 7,
          reportedAt: at('2026-12-08T01:00:00Z'),
          isTeam: true,
          reportedBy: user('TKGop'),
          piece: { code: 'KT', name: 'Khung tựa' },
          productionOrder: { ...order, productionInvoiceItem: { productionInvoice: pi } },
          floorReports: [
            {
              ...report(5, '2026-12-08T01:20:00Z', 'Hai', 'TKGop', 4),
              lines: [{ qty: 4, segmentSpec: null, piece: { code: 'KT', name: 'Khung tựa' } }],
            },
            {
              ...report(6, '2026-12-08T01:50:00Z', 'Ba', 'TKP2', 3),
              lines: [{ qty: 3, segmentSpec: null, piece: { code: 'KT', name: 'Khung tựa' } }],
            },
          ],
        },
      ]);
      productionBatches.getBatchPlanBatch.mockResolvedValue({
        '41': { items: [{ pieceId: '73', plannedQty: 60, passedQty: 0, awaitingQcQty: 0 }] },
      });

      const r = await service.listOpen('HAN');

      expect(r.pieceBatches).toHaveLength(1);
      const b = r.pieceBatches[0];
      expect(get(b, F.team)).toBe(true);
      expect(get(b, F.owner)).toBe(TEAM_LABEL);
      expect(b.reports.map((x) => get(x, F.worker))).toEqual(['Họ Hai', 'Họ Ba']);
      expect(b.reports.map((x) => get(x, F.enteredBy))).toEqual(['Họ TKGop', 'Họ TKP2']);
    });
  });

  describe('AC32 / V-1: đợt, nhóm, lô cả tổ đã chốt / đã chấm nằm trong closedTeam', () => {
    type Row = { status: string; isTeam: boolean } & Record<string, unknown>;
    type Where = { isTeam?: boolean; status?: string | { in: string[] } };
    /** Mock lọc theo where.isTeam + where.status như DB (đợt mở: status chuỗi; đợt đã chốt: { in }). */
    const dbOf = (rows: Row[]) => (a: { where?: Where }) => {
      const w = a.where ?? {};
      return Promise.resolve(
        rows.filter(
          (r) =>
            (w.isTeam === undefined || r.isTeam === w.isTeam) &&
            (w.status === undefined ||
              (typeof w.status === 'string'
                ? r.status === w.status
                : w.status.in.includes(r.status))),
        ),
      );
    };
    const reversal = (id: number, worker: string, enteredBy: string) => ({
      ...report(id, '2026-12-08T02:00:00Z', worker, enteredBy, -3),
      reversalOfId: 1n,
    });
    const teamCut = (status: string, isTeam = true): Row => ({
      ...cutBundle(52, isTeam, 'TKGop', [
        report(1, '2026-12-08T01:10:00Z', 'An', 'TKGop', 6),
        report(2, '2026-12-08T01:40:00Z', 'Binh', 'TKP2', 4),
        reversal(3, 'An', 'TKGop'),
      ]),
      status,
    });
    const teamStepBundle = (status: string, isTeam = true): Row => ({
      id: 80n,
      status,
      isTeam,
      productionInvoiceId: 45n,
      submittedAt: at('2026-12-08T03:00:00Z'),
      productionInvoice: pi,
      batches: [
        { floorReports: [report(11, '2026-12-08T01:00:00Z', 'An', 'TKGop', 5)] },
        { floorReports: [report(12, '2026-12-08T02:00:00Z', 'Binh', 'TKP2', 3)] },
      ],
    });
    const teamBatch = (status: string, isTeam = true): Row => ({
      id: 106n,
      stage: 'HAN',
      status,
      isTeam,
      productionOrderId: 41n,
      pieceId: 73n,
      reportedQty: 7,
      reportedAt: at('2026-12-08T01:00:00Z'),
      reportedBy: user('TKGop'),
      piece: { code: 'KT', name: 'Khung tựa' },
      productionOrder: { ...order, productionInvoiceItem: { productionInvoice: pi } },
      floorReports: [
        report(5, '2026-12-08T01:20:00Z', 'Hai', 'TKGop', 4),
        report(6, '2026-12-08T01:50:00Z', 'Ba', 'TKP2', 3),
      ],
    });

    type Closed = {
      cutBundles: Record<string, unknown>[];
      stepBundles: Record<string, unknown>[];
      pieceBatches: Record<string, unknown>[];
    };
    const closedOf = (r: unknown) => (r as { closedTeam: Closed }).closedTeam;
    const workers = (reports: unknown) =>
      (reports as Record<string, unknown>[]).map((x) => [x[F.worker], x[F.enteredBy]]);

    it('AC32 (a): đợt cắt AWAITING_QC + nhóm Uốn QC_PASSED cả tổ -> trong closedTeam, "Cả tổ", từng lần có người làm + người nhập', async () => {
      prisma.cutBundle.findMany.mockImplementation(dbOf([teamCut('AWAITING_QC')]));
      prisma.stepBundle.findMany.mockImplementation(dbOf([teamStepBundle('QC_PASSED')]));
      const c = closedOf(await service.listOpen('PHOI'));
      expect(c.cutBundles).toHaveLength(1);
      expect(c.cutBundles[0]).toMatchObject({
        status: 'AWAITING_QC',
        [F.owner]: TEAM_LABEL,
        [F.team]: true,
      });
      expect(workers(c.cutBundles[0].reports)).toEqual([
        ['Họ An', 'Họ TKGop'],
        ['Họ Binh', 'Họ TKP2'],
      ]);
      expect(c.stepBundles).toHaveLength(1);
      expect(c.stepBundles[0]).toMatchObject({ status: 'QC_PASSED', [F.owner]: TEAM_LABEL });
      expect(workers(c.stepBundles[0].reports)).toEqual([
        ['Họ An', 'Họ TKGop'],
        ['Họ Binh', 'Họ TKP2'],
      ]);
    });

    it('AC32 (a): lô Hàn cả tổ QC_DONE -> trong closedTeam, "Cả tổ", từng lần có người làm + người nhập', async () => {
      prisma.productionBatch.findMany.mockImplementation(dbOf([teamBatch('QC_DONE')]));
      const c = closedOf(await service.listOpen('HAN'));
      expect(c.pieceBatches).toHaveLength(1);
      expect(c.pieceBatches[0]).toMatchObject({ status: 'QC_DONE', [F.owner]: TEAM_LABEL });
      expect(workers(c.pieceBatches[0].reports)).toEqual([
        ['Họ Hai', 'Họ TKGop'],
        ['Họ Ba', 'Họ TKP2'],
      ]);
    });

    it('AC32 (b): đợt / nhóm / lô RIÊNG đã chốt KHÔNG nằm trong closedTeam', async () => {
      prisma.cutBundle.findMany.mockImplementation(dbOf([teamCut('AWAITING_QC', false)]));
      prisma.stepBundle.findMany.mockImplementation(dbOf([teamStepBundle('QC_PASSED', false)]));
      prisma.productionBatch.findMany.mockImplementation(dbOf([teamBatch('QC_DONE', false)]));
      const phoi = closedOf(await service.listOpen('PHOI'));
      expect(phoi.cutBundles).toEqual([]);
      expect(phoi.stepBundles).toEqual([]);
      const han = closedOf(await service.listOpen('HAN'));
      expect(han.pieceBatches).toEqual([]);
    });

    it('AC32 (c): dòng huỷ không nằm trong reports của đợt đã chốt', async () => {
      prisma.cutBundle.findMany.mockImplementation(dbOf([teamCut('AWAITING_QC')]));
      const c = closedOf(await service.listOpen('PHOI'));
      expect(c.cutBundles[0].reports as unknown[]).toHaveLength(2);
      expect(
        (c.cutBundles[0].reports as { floorReportId: string }[]).map((x) => x.floorReportId),
      ).not.toContain('3');
    });
  });
});
