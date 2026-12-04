import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type {
  WorkshopScope,
  WorkshopScopeService,
} from '../../common/workshop-scope/workshop-scope.service';
import type { PrismaServiceType } from '../../prisma/prisma.service';
import { KcsPhoiStatsService } from './kcs-phoi-stats.service';

const vn = (ymd: string, hm: string) => new Date(`${ymd}T${hm}:00+07:00`);
const dayStart = (ymd: string) => new Date(`${ymd}T00:00:00+07:00`);

describe('KcsPhoiStatsService', () => {
  const PHU_AN = { id: 5n, name: 'Phú An', isActive: true };
  const unscoped: WorkshopScope = {
    workshopId: null,
    workshopName: null,
    visibleWorkshopIds: null,
  };
  const scopedPhuAn: WorkshopScope = {
    workshopId: 5n,
    workshopName: 'Phú An',
    visibleWorkshopIds: [5n],
  };

  let scope: WorkshopScope;
  let workshop: typeof PHU_AN | null;
  let cutReviews: Array<Record<string, unknown>>;
  let stepReviews: Array<Record<string, unknown>>;
  let itemWorkshopId: bigint;
  let db: {
    workshop: { findUnique: jest.Mock; findFirst: jest.Mock };
    warehouse: { findUnique: jest.Mock };
    productionInvoiceItem: { findMany: jest.Mock };
    qcReview: { findMany: jest.Mock };
  };
  let service: KcsPhoiStatsService;

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(vn('2026-11-14', '10:00'));
    scope = scopedPhuAn;
    workshop = PHU_AN;
    itemWorkshopId = 5n;
    cutReviews = [
      {
        reviewedAt: vn('2026-11-14', '09:00'),
        defectReasonId: 9n,
        defectReason: { label: 'Cắt lệch' },
        segments: [{ segmentSpecId: 7n, failedQty: 4, shortQty: 1 }],
        cutBundle: {
          steelIssue: { productionInvoiceId: 100n },
          floorReports: [
            { lines: [{ segmentSpecId: 7n, qty: 30 }] },
            { lines: [{ segmentSpecId: 7n, qty: 10 }] },
          ],
        },
      },
    ];
    stepReviews = [
      {
        reviewedAt: vn('2026-11-13', '16:00'),
        defectReasonId: null,
        defectReason: null,
        segments: [{ segmentSpecId: 7n, failedQty: 2, shortQty: 0 }],
        stepBundle: {
          productionInvoiceId: 100n,
          batches: [{ segments: [{ segmentSpecId: 7n, qty: 20 }] }],
        },
      },
    ];
    db = {
      workshop: {
        findUnique: jest.fn(() => Promise.resolve(workshop)),
        findFirst: jest.fn().mockResolvedValue({ id: 5n }),
      },
      warehouse: { findUnique: jest.fn().mockResolvedValue({ workshopId: 5n }) },
      productionInvoiceItem: {
        findMany: jest.fn(() =>
          Promise.resolve([{ productionInvoiceId: 100n, workshopId: itemWorkshopId }]),
        ),
      },
      qcReview: {
        findMany: jest.fn((args: { where: { cutBundleId?: unknown } }) =>
          Promise.resolve(args.where.cutBundleId ? cutReviews : stepReviews),
        ),
      },
    };
    service = new KcsPhoiStatsService(
      db as unknown as PrismaServiceType,
      { getScope: jest.fn(() => Promise.resolve(scope)) } as unknown as WorkshopScopeService,
    );
  });

  afterEach(() => jest.useRealTimers());

  it('QLSX gắn xưởng gửi xưởng khác -> 403; không gắn xưởng thiếu workshopId -> 400', async () => {
    await expect(service.getStats('u1', { workshopId: '9' })).rejects.toThrow(ForbiddenException);
    scope = unscoped;
    await expect(service.getStats('boss', {})).rejects.toThrow(
      new BadRequestException('Chọn xưởng để xem báo cáo lỗi KCS Phôi'),
    );
    expect(db.qcReview.findMany).not.toHaveBeenCalled();
  });

  it('xưởng không tồn tại hoặc đã ngừng -> 400', async () => {
    scope = unscoped;
    workshop = { ...PHU_AN, isActive: false };
    await expect(service.getStats('boss', { workshopId: '5' })).rejects.toThrow(
      'Xưởng không tồn tại hoặc đã ngừng hoạt động',
    );
  });

  it('khoảng ngày mặc định 14 ngày (giờ VN); sai ngày / quá 62 ngày -> 400', async () => {
    const r = await service.getStats('u1', {});
    expect(r.range).toEqual({ from: '2026-11-01', to: '2026-11-14' });
    const where = (db.qcReview.findMany.mock.calls[0] as [{ where: Record<string, unknown> }])[0]
      .where;
    expect(where).toEqual({
      cutBundleId: { not: null },
      reviewedAt: { gte: dayStart('2026-11-01'), lt: dayStart('2026-11-15') },
    });
    await expect(service.getStats('u1', { from: '2026-11-10', to: '2026-11-01' })).rejects.toThrow(
      'Ngày bắt đầu phải trước hoặc bằng ngày kết thúc',
    );
    await expect(service.getStats('u1', { from: '2026-09-01', to: '2026-11-14' })).rejects.toThrow(
      'Xem tối đa 62 ngày',
    );
  });

  it('trả đúng contract: mọi ngày (mới nhất trước), gộp đợt cắt + công đoạn phụ, lý do', async () => {
    const r = await service.getStats('u1', {});
    expect(r.workshop).toEqual({ id: '5', name: 'Phú An' });
    expect(r.days).toHaveLength(14);
    expect(r.days[0]).toEqual({
      date: '2026-11-14',
      checked: 40,
      failed: 4,
      short: 1,
      defect: 5,
      failPct: 12.5,
      reviews: 1,
    });
    expect(r.days[1]).toMatchObject({
      date: '2026-11-13',
      checked: 20,
      failed: 2,
      defect: 2,
      failPct: 10,
    });
    expect(r.days[13].date).toBe('2026-11-01');
    expect(r.days[2]).toMatchObject({ checked: 0, failPct: null, reviews: 0 });
    expect(r.totals).toEqual({
      checked: 60,
      failed: 6,
      short: 1,
      defect: 7,
      failPct: 11.7,
      reviews: 2,
    });
    expect(r.topReasons).toEqual([
      { reasonId: '9', label: 'Cắt lệch', qty: 4, pctOfDefect: 57.1 },
      { reasonId: null, label: 'Không ghi lý do', qty: 2, pctOfDefect: 28.6 },
      { reasonId: null, label: 'Thiếu số đoạn', qty: 1, pctOfDefect: 14.3 },
    ]);
    expect(typeof r.generatedAt).toBe('string');
  });

  it('đợt của xưởng khác bị loại', async () => {
    itemWorkshopId = 6n;
    const r = await service.getStats('u1', {});
    expect(r.totals.reviews).toBe(0);
    expect(r.topReasons).toEqual([]);
  });
});
