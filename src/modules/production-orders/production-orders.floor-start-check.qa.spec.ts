import { NotFoundException } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { WorkshopScopeService } from '../../common/workshop-scope/workshop-scope.service';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SegmentStockService } from '../segment-stock/segment-stock.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { ProductionOrdersService } from './production-orders.service';

/**
 * Lỗi C phần 1 - hộp nhắc "Bắt đầu sớm" (AC38-AC40, 4b-19). `floorStartCheck(id, now)`: warn khi lệnh PENDING, có PHOI_START
 * và (PHOI_START - hôm nay theo NGÀY VN) >= 4. Chỉ đọc. Spec viết trước Dev BE #3: dữ liệu lệnh được đặt ở mọi chỗ Dev có thể
 * đọc (productionOrder / productionInvoiceItem / bảng mốc theo SKU); các bảng khác (giữ chỗ, dòng mua) rỗng.
 */
const at = (day: string) => new Date(`${day}T00:00:00+07:00`); // 00:00 giờ VN của ngày đó

interface Setup {
  floorStage?: 'PENDING' | 'ACTIVE' | 'PAUSED' | 'FINISHED';
  stages?: { stageType: string; deadline: Date }[];
}

/** Bảng rỗng cho mọi truy vấn phụ (giữ chỗ, dòng mua...) - Dev dùng bảng nào cũng không vỡ. */
const emptyModel = () => ({
  findMany: jest.fn().mockResolvedValue([]),
  findFirst: jest.fn().mockResolvedValue(null),
  findUnique: jest.fn().mockResolvedValue(null),
  count: jest.fn().mockResolvedValue(0),
  groupBy: jest.fn().mockResolvedValue([]),
  aggregate: jest.fn().mockResolvedValue({ _sum: {} }),
});

describe('ProductionOrdersService.floorStartCheck (QA lỗi C, AC38-AC40)', () => {
  let service: ProductionOrdersService;
  let order: Record<string, unknown> | null;

  const build = (s: Setup = {}) => {
    const stages = s.stages ?? [];
    const itemRow = {
      id: 20n,
      productionInvoiceId: 500n,
      mfgProductId: 2n,
      workshopId: 1n,
      lsxCode: 'L-001',
      quantity: 60,
      stages,
      productionInvoice: { id: 500n, code: 'PI-2026-001' },
      salesOrder: { orderCode: 'PO-31' },
    };
    order = {
      id: 9n,
      poNumber: 'PO-31-1',
      productionInvoiceItemId: 20n,
      mfgProductId: 2n,
      bomRevisionId: 5n,
      quantity: 60,
      status: 'RELEASED',
      floorStage: s.floorStage ?? 'PENDING',
      productionInvoiceItem: itemRow,
    };
    const base = {
      productionOrder: {
        ...emptyModel(),
        findUnique: jest.fn(() => Promise.resolve(order)),
        findFirst: jest.fn(() => Promise.resolve(order)),
        findUniqueOrThrow: jest.fn(() => Promise.resolve(order)),
      },
      productionInvoiceItem: {
        ...emptyModel(),
        findUnique: jest.fn(() => Promise.resolve(order ? itemRow : null)),
        findFirst: jest.fn(() => Promise.resolve(order ? itemRow : null)),
        findUniqueOrThrow: jest.fn(() => Promise.resolve(itemRow)),
        findMany: jest.fn().mockResolvedValue([itemRow]),
      },
      productionInvoiceItemStage: {
        ...emptyModel(),
        findFirst: jest.fn((a?: { where?: { stageType?: string } }) =>
          Promise.resolve(
            stages.find((x) => !a?.where?.stageType || x.stageType === a.where.stageType) ?? null,
          ),
        ),
        findMany: jest.fn().mockResolvedValue(stages),
      },
    };
    // Mọi model khác Dev có thể chạm tới -> bảng rỗng (không TypeError).
    const prisma = new Proxy<Record<string, unknown>>(base, {
      get: (t, k: string) => {
        if (k in t) return t[k];
        if (k === '$transaction') return (cb: (x: unknown) => unknown) => cb(prisma);
        if (k === '$queryRaw') return jest.fn().mockResolvedValue([]);
        if (k.startsWith('$')) return jest.fn();
        t[k] = emptyModel();
        return t[k];
      },
    });
    const scope = new WorkshopScopeService({
      user: { findUnique: jest.fn().mockResolvedValue({ workshopId: null, workshop: null }) },
    } as never);
    service = new ProductionOrdersService(
      prisma as unknown as PrismaServiceType,
      {
        isActive: jest.fn().mockReturnValue(false),
        get: jest.fn(),
        getId: jest.fn(),
      } as unknown as ClsService<AppClsStore>,
      { emit: jest.fn(), resolve: jest.fn() } as unknown as NotificationsService,
      { releaseByProductionInvoice: jest.fn() } as unknown as StockReservationsService,
      scope,
      { releaseOrderHoldings: jest.fn() } as unknown as SegmentStockService,
      { publishEntityChanged: jest.fn() } as unknown as RealtimeService,
    );
  };

  // Hôm nay 07/12/2026 10:00 giờ VN.
  const NOW = new Date('2026-12-07T03:00:00.000Z');

  const check = (phoiStartDay: string | null, s: Setup = {}, now: Date = NOW) => {
    build({
      ...s,
      stages: phoiStartDay ? [{ stageType: 'PHOI_START', deadline: at(phoiStartDay) }] : [],
    });
    return service.floorStartCheck('9', now);
  };

  it('AC38: PHOI_START = hôm nay + 4 (11/12) -> warn, daysEarly 4, phoiStart 2026-12-11', async () => {
    const r = await check('2026-12-11');
    expect(r).toMatchObject({ phoiStart: '2026-12-11', daysEarly: 4, warn: true });
  });

  it('AC38: PHOI_START = hôm nay + 3 (10/12) -> không warn, steel / heldForEarlier rỗng', async () => {
    const r = await check('2026-12-10');
    expect(r).toMatchObject({ phoiStart: '2026-12-10', daysEarly: 3, warn: false });
    expect(r.steel).toEqual([]);
    expect(r.heldForEarlier).toEqual([]);
  });

  it('4b-19: sớm 10 ngày -> hộp ghi đúng số ngày (daysEarly 10)', async () => {
    const r = await check('2026-12-17');
    expect(r).toMatchObject({ daysEarly: 10, warn: true });
  });

  it('AC38: lệnh không có PHOI_START -> không warn, phoiStart / daysEarly null', async () => {
    const r = await check(null);
    expect(r).toMatchObject({ phoiStart: null, daysEarly: null, warn: false });
  });

  it('AC38: lệnh đang chạy (ACTIVE) hoặc tạm dừng (PAUSED) -> không warn dù PHOI_START còn xa', async () => {
    expect((await check('2026-12-20', { floorStage: 'ACTIVE' })).warn).toBe(false);
    expect((await check('2026-12-20', { floorStage: 'PAUSED' })).warn).toBe(false);
  });

  it('AC38: tính theo NGÀY VN - 00:30 VN ngày 08/12 (17:30 UTC ngày 07/12), PHOI_START 11/12 -> chỉ sớm 3 ngày, không warn', async () => {
    const r = await check('2026-12-11', {}, new Date('2026-12-07T17:30:00.000Z'));
    expect(r).toMatchObject({ daysEarly: 3, warn: false });
  });

  it('AC38: 23:59 VN ngày 07/12 (16:59 UTC), PHOI_START 11/12 -> sớm 4 ngày, warn', async () => {
    const r = await check('2026-12-11', {}, new Date('2026-12-07T16:59:00.000Z'));
    expect(r).toMatchObject({ daysEarly: 4, warn: true });
  });

  it('AC38: PHOI_START đã qua hoặc là hôm nay -> không warn', async () => {
    expect((await check('2026-12-07')).warn).toBe(false);
    expect((await check('2026-12-05')).warn).toBe(false);
  });

  it('lệnh không tồn tại -> 404 (câu tiếng Việt), không ném lỗi khác', async () => {
    build({});
    order = null;
    await expect(service.floorStartCheck('999', NOW)).rejects.toThrow(NotFoundException);
  });

  it('AC40: kết quả chỉ có phoiStart / daysEarly / warn / steel / heldForEarlier - không có dữ liệu chốt, pat', async () => {
    const r = await check('2026-12-11');
    expect(Object.keys(r).sort()).toEqual(
      [
        'cuttingRecheckRequired',
        'daysEarly',
        'heldForEarlier',
        'pendingPurchase',
        'phoiStart',
        'steel',
        'warn',
      ].sort(),
    );
  });
});
