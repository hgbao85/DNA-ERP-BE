import { Logger } from '@nestjs/common';
import { BUSINESS_ROLES } from '../../common/constants/roles.constant';
import { RealtimeService } from '../../realtime/realtime.service';
import type { PrismaServiceType } from '../../prisma/prisma.service';
import { MaterialYieldRecipeProductionService } from '../material-yield-recipes/material-yield-recipe-production.service';
import {
  NOTIFICATION_TYPES,
  QcResultNotificationParams,
} from '../notifications/notification-types';
import { NotificationsService } from '../notifications/notifications.service';
import { ProductionBatchesService } from '../production-batches/production-batches.service';
import { SegmentProductionService } from '../segment-stock/segment-production.service';
import { SteelIssuesService } from '../steel-issues/steel-issues.service';
import { CloudinaryService } from '../uploads/cloudinary.service';
import { PaintTransferReminderService } from '../warehouse-transfers/paint-transfer-reminder.service';
import { QcReviewsService } from './qc-reviews.service';

// Lỗi C (07/12/2026): KCS ghi thiếu cộng lại tồn chung - ngoài phạm vi file này.
jest.mock('../production-batches/shared-pool-consume.util', () => ({
  restoreSharedPoolForShortage: jest.fn().mockResolvedValue(0),
}));

/**
 * UB10b (QA, gói 2, 08/12/2026) - KCS chấm lỗi ở xưởng bật "thống kê nhập thay": AC31 (câu việc cần làm đổi, người nhận
 * đúng), K12, Q6 (cả câu todo của Cắt / công đoạn phụ), R7 (xưởng tắt giữ như cũ).
 *
 * Kiểm theo KẾT QUẢ cuối: lấy đúng tham số mà service phát ra rồi đưa qua định nghĩa tin thật (`NOTIFICATION_TYPES.QC_FAILED`)
 * để đọc câu + người nhận, nên không phụ thuộc tên tham số nội bộ giữa service và định nghĩa tin.
 * Xưởng của đợt: lấy theo mã lệnh (lệnh -> dòng lệnh có xưởng) hoặc xưởng mặc định; công tắc đọc từ bảng xưởng.
 */
type Row = Record<string, unknown>;
const WA = 1n;
const WB = 2n;

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([k, cond]) => {
    if (k === 'OR') return (cond as Row[]).some((w) => matches(row, w));
    if (k === 'AND') return (cond as Row[]).every((w) => matches(row, w));
    const v = row[k];
    if (cond === null) return v == null;
    if (typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as Row;
      if ('in' in c) return (c.in as unknown[]).includes(v);
      if ('has' in c) return Array.isArray(v) && v.includes(c.has);
      if ('not' in c) return v !== c.not;
      return true;
    }
    return v === cond;
  });
}

const dec = (n: number) => ({ toNumber: () => n, toString: () => String(n) });
const SPECS = [
  { id: 30n, materialId: 30n, cutLengthMm: dec(441) },
  { id: 31n, materialId: 30n, cutLengthMm: dec(355) },
];
const MM: Record<string, number> = { '30': 441, '31': 355 };

const stat = (id: string, stages: string[], workshopId: bigint | null, over: Row = {}): Row => ({
  id,
  isActive: true,
  deletedAt: null,
  statsStages: stages,
  workshopId,
  ...over,
});
const STAFF: Row[] = [
  stat('tk-gop', ['PHOI', 'HAN'], null),
  stat('tk-son', ['SON'], null),
  stat('tk-wa', ['PHOI', 'HAN'], WA),
  stat('tk-wb', ['PHOI', 'HAN'], WB),
  stat('tk-nghi', ['PHOI', 'HAN'], null, { isActive: false }),
  stat('thu-kho', [], null),
];

/** Xưởng WA bật thống kê nhập, WB tắt; mọi lệnh của lần chấm thuộc xưởng `piWorkshop`. */
function build(piWorkshop: bigint, over: { stage?: 'HAN' | 'SON' } = {}) {
  const workshops: Row[] = [
    {
      id: WA,
      name: 'Xưởng Phú An',
      isActive: true,
      statsEntryEnabled: true,
      paintWorkshopId: null,
    },
    { id: WB, name: 'Phước An', isActive: true, statsEntryEnabled: false, paintWorkshopId: null },
  ];
  const state = { claimed: false };
  const claim = () =>
    jest.fn(() => {
      if (state.claimed) return Promise.resolve({ count: 0 });
      state.claimed = true;
      return Promise.resolve({ count: 1 });
    });
  const done = () => [30n, 31n].map((id) => ({ segmentSpecId: id, _sum: { qty: 500 } }));
  const piItem = { productionInvoiceId: 900n, workshopId: piWorkshop };
  const ref: { tx?: unknown } = {};
  const prisma = {
    qcReview: {
      create: jest.fn(
        (a: { data: { failedQty: number; shortQty?: number; segments?: { create: Row[] } } }) =>
          Promise.resolve({
            id: 501n,
            steelIssueId: null,
            productionBatchId: null,
            failedQty: a.data.failedQty,
            shortQty: a.data.shortQty ?? 0,
            defectReasonId: null,
            defectReason: null,
            reason: null,
            photoUrl: null,
            reviewedAt: new Date(),
            reviewedById: 'kcs-1',
            segments: (a.data.segments?.create ?? []).map((s) => ({
              ...s,
              shortQty: (s.shortQty as number | undefined) ?? 0,
              scrapQty: (s.scrapQty as number | undefined) ?? 0,
              segmentSpec: { cutLengthMm: dec(MM[String(s.segmentSpecId)]) },
            })),
          }),
      ),
    },
    defectReason: { findUnique: jest.fn().mockResolvedValue({ id: 9n }) },
    segmentSpec: { findMany: jest.fn().mockResolvedValue(SPECS) },
    cutPatternSegment: { groupBy: jest.fn(() => Promise.resolve(done())) },
    stepBatchSegment: { groupBy: jest.fn(() => Promise.resolve(done())) },
    steelIssue: { updateMany: claim(), findUnique: jest.fn() },
    cutBundle: {
      findUnique: jest.fn(),
      updateMany: claim(),
      count: jest.fn().mockResolvedValue(0),
    },
    stepBundle: { findUnique: jest.fn(), updateMany: claim() },
    productionBatch: { updateMany: claim(), update: jest.fn().mockResolvedValue({}) },
    productionOrder: {
      findFirst: jest.fn().mockResolvedValue({ id: 9n }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ productionInvoiceItemId: 20n }),
      findUnique: jest
        .fn()
        .mockResolvedValue({ productionInvoiceItem: { productionInvoiceId: 900n } }),
    },
    productionInvoiceItem: {
      findUniqueOrThrow: jest.fn().mockResolvedValue({ productionInvoiceId: 900n }),
      findFirst: jest.fn().mockResolvedValue({ workshopId: piWorkshop }),
      findMany: jest.fn().mockResolvedValue([piItem]),
    },
    productionInvoice: {
      findUnique: jest.fn().mockResolvedValue({ id: 900n, code: 'PI-900', workshopId: piWorkshop }),
      findFirst: jest.fn().mockResolvedValue({ id: 900n, code: 'PI-900', workshopId: piWorkshop }),
    },
    workshop: {
      findUnique: jest.fn(({ where }: { where: { id: bigint } }) =>
        Promise.resolve(workshops.find((w) => w.id === where.id) ?? null),
      ),
      findMany: jest.fn(({ where }: { where?: Row }) =>
        Promise.resolve(workshops.filter((w) => matches(w, where))),
      ),
      findFirst: jest.fn().mockResolvedValue({ id: WA }),
    },
    warehouse: { findUnique: jest.fn().mockResolvedValue(null) },
    user: {
      findMany: jest.fn(({ where }: { where?: Row }) =>
        Promise.resolve(STAFF.filter((u) => matches(u, where))),
      ),
    },
    $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(ref.tx)),
  };
  ref.tx = prisma;
  prisma.cutBundle.findUnique.mockResolvedValue({
    id: 1n,
    status: 'AWAITING_QC',
    steelIssueId: 100n,
    productionOrderId: 7n,
    steelIssue: {
      productionInvoiceId: 900n,
      materialId: 30n,
      material: { name: 'Sắt vuông', spec: '15' },
    },
  });
  prisma.stepBundle.findUnique.mockResolvedValue({
    id: 2n,
    status: 'AWAITING_QC',
    productionInvoiceId: 900n,
    materialId: 30n,
    step: 'UON',
    material: { name: 'Sắt vuông', spec: null },
  });
  const steel = {
    findOneRowOrThrow: jest.fn().mockResolvedValue({
      id: 100n,
      materialId: 30n,
      status: 'AWAITING_QC',
      productionInvoiceId: 900n,
    }),
    syncIssueStatusFromBundles: jest.fn().mockResolvedValue(undefined),
    stepOveruseAfterCutShortage: jest.fn().mockResolvedValue([]),
  };
  const pb = {
    findOneRowOrThrow: jest.fn().mockResolvedValue({
      id: 700n,
      stage: over.stage ?? 'HAN',
      productionOrderId: 1n,
      pieceId: 40n,
      reportedQty: 60,
      status: 'AWAITING_QC',
      productionOrder: { productionInvoiceItem: { productionInvoice: { code: 'PI-900' } } },
    }),
    autoFinalizePieceOutputIfLastStepComplete: jest.fn().mockResolvedValue(undefined),
    postPieceOutputIfFinal: jest.fn().mockResolvedValue(undefined),
    lockBatchKeysInTx: jest.fn().mockResolvedValue(undefined),
    consumeSegmentsAtReviewInTx: jest.fn().mockResolvedValue(undefined),
    afterReviewCommitted: jest.fn().mockResolvedValue(undefined),
  };
  const notif = {
    emit: jest.fn().mockResolvedValue(undefined),
    resolve: jest.fn().mockResolvedValue(undefined),
    resolveByDedupeKey: jest.fn().mockResolvedValue(undefined),
  };
  const service = new QcReviewsService(
    prisma as unknown as PrismaServiceType,
    steel as unknown as SteelIssuesService,
    pb as unknown as ProductionBatchesService,
    {} as unknown as MaterialYieldRecipeProductionService,
    { deleteByUrl: jest.fn() } as unknown as CloudinaryService,
    notif as unknown as NotificationsService,
    {
      publishEntityChanged: jest.fn(),
      publishNotificationCreated: jest.fn(),
    } as unknown as RealtimeService,
    {
      recomputeAfterQc: jest.fn().mockResolvedValue(undefined),
    } as unknown as SegmentProductionService,
    {
      refreshForOrder: jest.fn().mockResolvedValue(undefined),
    } as unknown as PaintTransferReminderService,
  );
  return { service, prisma, notif };
}

type Ctx = ReturnType<typeof build>;
type Emit = [string, { params: QcResultNotificationParams }];

/** Tin QC_FAILED đã phát -> câu + người nhận đọc qua định nghĩa tin thật. */
function failedTin(c: Ctx) {
  const e = (c.notif.emit.mock.calls as unknown as Emit[]).find((x) => x[0] === 'QC_FAILED');
  if (!e) throw new Error('Không phát tin QC_FAILED');
  const params = e[1].params;
  const def = NOTIFICATION_TYPES.QC_FAILED;
  return { params, message: def.message(params), recipients: def.recipients(params) };
}

const seg = (id: string, failedQty: number, shortQty = 0, scrapQty = 0) => ({
  segmentSpecId: id,
  failedQty,
  shortQty,
  scrapQty,
});
const review = { defectReasonId: '9' };
const NO_SCAN = /quét mã|QR/iu;

describe('UB10b QC_FAILED - xưởng BẬT thống kê nhập (AC31, K12, Q6)', () => {
  let errLog: jest.SpyInstance;
  beforeEach(() => {
    errLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => errLog.mockRestore());

  it('AC31 / Q6: Cắt - câu "việc cần làm" là thống kê nhập bù, không còn "quét mã máy cắt"', async () => {
    const c = build(WA);
    await c.service.reviewCutBundle('1', { ...review, segments: [seg('30', 3)] }, 'kcs-1');
    const t = failedTin(c);
    expect(t.message).toMatch(/thống kê nhập/u);
    expect(t.message).not.toMatch(NO_SCAN);
    expect(t.message).toContain('3 đoạn 441mm');
  });

  it('AC31 / Q6: công đoạn phụ (Uốn) - bỏ và làm lại đều đổi sang thống kê nhập bù, giữ đủ 2 ý', async () => {
    const c = build(WA);
    await c.service.reviewStepBundle('2', { ...review, segments: [seg('31', 8, 0, 5)] }, 'kcs-1');
    const t = failedTin(c);
    expect(t.message).toMatch(/Bỏ 5 đoạn 355mm/u);
    expect(t.message).toMatch(/Làm lại 3 đoạn 355mm/u);
    expect(t.message).toMatch(/thống kê nhập/u);
    expect(t.message).not.toMatch(NO_SCAN);
  });

  it('AC31: Hàn (câu mặc định) - thống kê nhập bù, không còn "quét mã QR"', async () => {
    const c = build(WA);
    await c.service.reviewProductionBatch('700', { ...review, failedQty: 5 }, 'kcs-1');
    const t = failedTin(c);
    expect(t.message).toMatch(/thống kê nhập/u);
    expect(t.message).not.toMatch(NO_SCAN);
  });

  it('K12: người nhận thêm TK gộp (tổ Phôi, không xưởng) + TK thống kê gắn đúng xưởng; KHÔNG có TK Sơn, TK gắn xưởng khác, TK đã nghỉ, thủ kho thường', async () => {
    const c = build(WA);
    await c.service.reviewCutBundle('1', { ...review, segments: [seg('30', 3)] }, 'kcs-1');
    const ids = failedTin(c).recipients.userIds ?? [];
    expect(ids).toEqual(expect.arrayContaining(['tk-gop', 'tk-wa']));
    for (const no of ['tk-son', 'tk-wb', 'tk-nghi', 'thu-kho']) expect(ids).not.toContain(no);
  });

  it('K12: tổ Hàn -> TK có HAN nhận; vẫn giữ tổ gửi + QLSX trong danh sách vai', async () => {
    const c = build(WA);
    await c.service.reviewProductionBatch('700', { ...review, failedQty: 5 }, 'kcs-1');
    const rec = failedTin(c).recipients;
    expect(rec.userIds ?? []).toEqual(expect.arrayContaining(['tk-gop', 'tk-wa']));
    expect(rec.roles).toEqual(
      expect.arrayContaining([BUSINESS_ROLES.HAN_STAFF, BUSINESS_ROLES.PRODUCTION_MANAGER]),
    );
  });

  it('K12: tổ Sơn -> chỉ TK có SON nhận (TK gộp Phôi / Hàn không nhận)', async () => {
    const c = build(WA, { stage: 'SON' });
    await c.service.reviewProductionBatch('700', { ...review, failedQty: 5 }, 'kcs-1');
    const ids = failedTin(c).recipients.userIds ?? [];
    expect(ids).toContain('tk-son');
    for (const no of ['tk-gop', 'tk-wa', 'tk-wb']) expect(ids).not.toContain(no);
  });

  it('bền: tra người nhận thống kê lỗi -> việc chấm vẫn xong và tin vẫn phát (chỉ ghi log)', async () => {
    const c = build(WA);
    c.prisma.user.findMany.mockRejectedValue(new Error('db'));
    await expect(
      c.service.reviewCutBundle('1', { ...review, segments: [seg('30', 3)] }, 'kcs-1'),
    ).resolves.toBeDefined();
    expect(() => failedTin(c)).not.toThrow();
  });
});

describe('UB10b QC_FAILED - xưởng TẮT giữ như cũ (R7)', () => {
  it('Cắt: câu cũ "quét mã máy cắt báo cắt bù", người nhận không có TK thống kê nào', async () => {
    const c = build(WB);
    await c.service.reviewCutBundle('1', { ...review, segments: [seg('30', 3)] }, 'kcs-1');
    const t = failedTin(c);
    expect(t.message).toContain('quét mã máy cắt báo cắt bù');
    expect(t.recipients.userIds ?? []).toEqual([]);
  });

  it('công đoạn phụ: vẫn "Bỏ ... / Làm lại ..." với câu báo bù cũ', async () => {
    const c = build(WB);
    await c.service.reviewStepBundle('2', { ...review, segments: [seg('31', 8, 0, 5)] }, 'kcs-1');
    const t = failedTin(c);
    expect(t.message).toMatch(/Bỏ 5 đoạn 355mm: cắt lại/u);
    expect(t.message).not.toMatch(/thống kê nhập/u);
  });

  it('Hàn: câu mặc định cũ "quét mã QR báo bù", người nhận không có TK thống kê', async () => {
    const c = build(WB);
    await c.service.reviewProductionBatch('700', { ...review, failedQty: 5 }, 'kcs-1');
    const t = failedTin(c);
    expect(t.message).toContain('quét mã QR báo bù');
    expect(t.recipients.userIds ?? []).toEqual([]);
  });
});
