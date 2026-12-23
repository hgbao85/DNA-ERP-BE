import { ConflictException } from '@nestjs/common';
import {
  MilestoneBoard,
  MilestoneCell,
  MilestoneRow,
} from '../milestone-board/milestone-board.service';
import type { MaterialsDueRow } from '../materials-due/materials-due.types';
import {
  MILESTONES,
  MilestoneKey,
  MilestoneStatus,
} from '../milestone-board/milestone-board.rules';
import { addDays } from '../../common/utils/timeline-suggest.util';
import type { DailyOutputAlert } from '../production-capacity/production-capacity.types';
import type { PieceSyncBoard, PieceSyncRow } from '../piece-sync-board/piece-sync-board.types';
import type {
  MaterialsShortageResponse,
  MaterialsShortageRow,
} from '../materials-shortage/materials-shortage.types';
import { DailyJobsService, vnHour } from './daily-jobs.service';

const cell = (
  key: MilestoneKey,
  status: MilestoneStatus,
  daysLeft: number | null,
  extra: Partial<MilestoneCell> = {},
): MilestoneCell => ({
  key,
  label: MILESTONES.find((m) => m.key === key)!.label,
  // Hạn = hôm nay (29/10) + daysLeft, để so ngày (M2 rơi về hạn Phôi) khớp daysLeft.
  deadline: daysLeft === null ? null : addDays('2026-10-29', daysLeft),
  status,
  daysLeft,
  percent: 0,
  need: 0,
  done: 0,
  reason: null,
  ...extra,
});

const row = (
  itemId: string,
  cells: MilestoneCell[],
  extra: Partial<MilestoneRow> = {},
): MilestoneRow => ({
  itemId,
  piId: '7',
  piCode: 'PI-2026-001',
  lsxCode: null, // Phần A – Đợt 2
  displayCode: 'PI-2026-001',
  productionOrderId: `${itemId}0`,
  skuCode: `SKU-${itemId}`,
  skuName: null,
  quantity: 50,
  floorStage: 'ACTIVE',
  phoiStart: null, // Phần A – Đợt 3
  packagingStart: null,
  milestones: MILESTONES.map(
    (m) => cells.find((c) => c.key === m.key) ?? cell(m.key, 'NO_DEADLINE', null),
  ),
  worst: 'LATE',
  missing: { MUA_VT_KHUNG: [], MUA_VT_CON_LAI: [] },
  ...extra,
});

// Phần A – Đợt 4 (YC6): dòng "Vật tư cần về". Hôm nay 29/10; daysLeft âm = quá hạn.
const dueRow = (over: Partial<MaterialsDueRow> = {}): MaterialsDueRow => {
  const state = over.state ?? 'OVERDUE';
  const daysLeft =
    over.daysLeft !== undefined
      ? over.daysLeft
      : state === 'OVERDUE'
        ? -2
        : state === 'DEADLINE_TODAY'
          ? 0
          : 2;
  const deadline = daysLeft === null ? null : addDays('2026-10-29', daysLeft);
  return {
    lineId: 'l1',
    piId: '7',
    lenhCode: 'MY-313',
    materialId: '31',
    materialName: 'Sơn ABC',
    unit: 'kg',
    group: 'FRAME',
    needQty: 100,
    orderQty: 100,
    receivedQty: 80,
    remainingQty: 20,
    purchaseStatus: 'PURCHASING',
    deadline,
    earliestArrival: deadline ? addDays(deadline, -4) : null,
    daysLeft,
    state,
    skus: [{ itemId: '1', lenhCode: 'MY-313', skuCode: 'SKU-1', deadline }],
    supplierName: null,
    supplierOrderCode: null,
    buyerId: 'b1',
    buyerName: 'Lan',
    warehouseCode: 'phoi-son-han',
    warehouseName: 'Kho Phôi',
    roundUp: false,
    materialRemainingTotal: 20,
    ...over,
  };
};

const boardOf = (rows: MilestoneRow[]): MilestoneBoard => ({
  today: '2026-10-29',
  generatedAt: '',
  failedSources: [],
  rows,
});

// nghiệp vụ 4c (03/12): dòng bảng Đồng bộ Phôi – Hàn.
const syncRow = (over: Partial<PieceSyncRow> = {}): PieceSyncRow => ({
  productionInvoiceId: '7',
  piCode: 'PI-1',
  productionOrderId: '100',
  skuCode: 'PB-SP1',
  skuName: null,
  orderQuantity: 10,
  pieceId: '1',
  pieceCode: 'M1',
  pieceName: 'PB mảnh đan',
  qtyPerUnit: 1,
  requiredQty: 10,
  phoiSyncedQty: 0,
  phoiPendingQcQty: 0,
  syncPercent: 0,
  hanDoneQty: 0,
  hanTodayQty: 0,
  notWeldedQty: 0,
  phoiNotSyncedQty: 10,
  hanAheadOfPhoi: false,
  selfCalcPieceQty: null,
  lines: [],
  waitingTag: 'CHUA_CO_PHOI',
  workshopId: '1',
  lsxCode: 'PBG-1',
  ...over,
});
const pieceBoardOf = (rows: PieceSyncRow[], failedSources: string[] = []): PieceSyncBoard => ({
  today: '2026-10-29',
  generatedAt: '',
  failedSources,
  unassignedPhoiPiIds: [],
  rows,
});

const shortRow = (over: Partial<MaterialsShortageRow> = {}): MaterialsShortageRow => ({
  key: '500|0|',
  materialId: '500',
  code: 'SAT-01',
  name: 'Sắt hộp',
  unit: 'kg',
  stockLengthMm: null,
  spec: null,
  groupName: null,
  onHand: 0,
  incomingOrdered: 0,
  incomingNotOrdered: 0,
  demandInHorizon: 10,
  firstShortDay: '2026-10-31',
  shortQty: 10,
  overdueOrdered: 0,
  timeline: [],
  lenhs: [],
  pool: 'LENH',
  warehouseName: null,
  negativeStock: false,
  roundUp: false,
  ...over,
});
const shortageOf = (rows: MaterialsShortageRow[]): MaterialsShortageResponse => ({
  today: '2026-10-29',
  horizonDays: 14,
  rows,
  notes: [],
});
const lenhOf = (lenhCode: string, shortQty: number) => ({
  lenhCode,
  piId: lenhCode,
  needDay: '2026-10-31',
  needQty: 10,
  shortQty,
});

describe('DailyJobsService', () => {
  // 08:00 sáng 29/10 giờ VN = 01:00 UTC.
  const MORNING = new Date('2026-10-29T01:00:00.000Z');
  // 06:30 sáng giờ VN.
  const EARLY = new Date('2026-10-28T23:30:00.000Z');
  let tx: { $queryRaw: jest.Mock };
  let prisma: {
    $transaction: jest.Mock;
    dataHealthRun: { findFirst: jest.Mock };
    user: { findMany: jest.Mock };
    notification: { findMany: jest.Mock; findFirst: jest.Mock };
  };
  let dataHealth: { run: jest.Mock; checks: { code: string }[] };
  let board: { getBoard: jest.Mock };
  let notifications: { emit: jest.Mock; resolve: jest.Mock };
  let dailyOutput: { alertsForDay: jest.Mock };
  let bookingAlerts: { syncShortAlerts: jest.Mock };
  let materialsDue: { listAllRows: jest.Mock };
  let pieceSync: { getBoard: jest.Mock };
  let shortage: { get: jest.Mock };
  let service: DailyJobsService;

  beforeEach(() => {
    tx = { $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]) };
    prisma = {
      $transaction: jest
        .fn()
        .mockImplementation((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
      dataHealthRun: { findFirst: jest.fn().mockResolvedValue(null) },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      notification: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    dataHealth = { run: jest.fn().mockResolvedValue({}), checks: [{ code: 'A' }, { code: 'B' }] };
    board = { getBoard: jest.fn().mockResolvedValue(boardOf([])) };
    notifications = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue(undefined),
    };
    dailyOutput = { alertsForDay: jest.fn().mockResolvedValue([]) };
    bookingAlerts = { syncShortAlerts: jest.fn().mockResolvedValue(undefined) };
    materialsDue = { listAllRows: jest.fn().mockResolvedValue({ rows: [], today: '2026-10-29' }) };
    pieceSync = { getBoard: jest.fn().mockResolvedValue(pieceBoardOf([])) };
    shortage = { get: jest.fn().mockResolvedValue(shortageOf([])) };
    service = new DailyJobsService(
      prisma as never,
      dataHealth as never,
      board as never,
      notifications as never,
      dailyOutput as never,
      bookingAlerts as never,
      materialsDue as never,
      pieceSync as never,
      shortage as never,
    );
  });

  it('vnHour theo giờ VN', () => {
    expect(vnHour(MORNING)).toBe(8);
    expect(vnHour(EARLY)).toBe(6);
  });

  describe('tick', () => {
    it('lấy được khoá -> chạy đủ các bước; 1 bước lỗi không chặn bước sau', async () => {
      prisma.dataHealthRun.findFirst.mockRejectedValue(new Error('db'));
      await service.tick(MORNING);
      expect(board.getBoard).toHaveBeenCalled();
    });

    // Phần A – Đợt 10a
    it('có bước cảnh báo booking; bước đó lỗi không chặn bước sau', async () => {
      bookingAlerts.syncShortAlerts.mockRejectedValue(new Error('boom'));
      await service.tick(MORNING);
      expect(bookingAlerts.syncShortAlerts).toHaveBeenCalledWith(MORNING);
      expect(board.getBoard).toHaveBeenCalled();
    });

    // Phần A – Đợt 4 (YC6)
    it('bước cảnh báo vật tư tới hạn chót lỗi không chặn Bảng mốc / tin sáng', async () => {
      materialsDue.listAllRows.mockRejectedValue(new Error('boom'));
      await service.tick(MORNING);
      expect(board.getBoard).toHaveBeenCalled();
    });

    it('tiến trình khác đang giữ khoá (deploy chồng / nhiều instance) -> bỏ qua lần này', async () => {
      tx.$queryRaw.mockResolvedValue([{ locked: false }]);
      await service.tick(MORNING);
      expect(prisma.dataHealthRun.findFirst).not.toHaveBeenCalled();
      expect(dataHealth.run).not.toHaveBeenCalled();
      expect(board.getBoard).not.toHaveBeenCalled();
    });

    it('lỗi mở transaction không làm sập tiến trình', async () => {
      prisma.$transaction.mockRejectedValue(new Error('pool timeout'));
      await expect(service.tick(MORNING)).resolves.toBeUndefined();
    });
  });

  describe('kiểm tra dữ liệu 2 lần/ngày (0h + 12h giờ VN) - vòng 3', () => {
    type FakeRun = {
      trigger: 'CRON' | 'MANUAL';
      startedAt: Date;
      finishedAt: Date | null;
      summary: Record<string, number> | null;
    };
    const FULL = { A: 0, B: 3 };
    // 29/10/2026 giờ VN = UTC + 7. Mốc giờ VN của ngày 29/10.
    const vn = (hhmm: string, day = '29') => {
      const [h, m] = hhmm.split(':').map(Number);
      return new Date(Date.UTC(2026, 9, Number(day), h - 7, m));
    };
    const run = (
      trigger: 'CRON' | 'MANUAL',
      start: Date,
      over: Partial<FakeRun> = {},
    ): FakeRun => ({
      trigger,
      startedAt: start,
      finishedAt: new Date(start.getTime() + 60_000),
      summary: FULL,
      ...over,
    });
    /**
     * Giả `dataHealthRun.findFirst` đúng 2 truy vấn đã chốt (1.11 câu 3): (a) CRON + startedAt.gte + finishedAt not null;
     * (b) finishedAt not null, startedAt giảm dần. Điều kiện lạ -> ném lỗi (không để test xanh giả).
     */
    const fakeRuns = (runs: FakeRun[]) => {
      prisma.dataHealthRun.findFirst.mockImplementation(
        (args: {
          where: {
            trigger?: string;
            startedAt?: { gte: Date };
            finishedAt?: { not: null };
          };
          orderBy?: unknown;
        }) => {
          const w = args.where;
          if (w.finishedAt?.not !== null) throw new Error('truy vấn lạ: thiếu finishedAt not null');
          const done = runs.filter((r) => r.finishedAt !== null);
          if (w.trigger === 'CRON') {
            if (!w.startedAt?.gte) throw new Error('truy vấn (a) thiếu startedAt.gte');
            const hit = done.find(
              (r) => r.trigger === 'CRON' && r.startedAt.getTime() >= w.startedAt!.gte.getTime(),
            );
            return Promise.resolve(hit ? { id: 1n } : null);
          }
          if (w.trigger === undefined && w.startedAt === undefined) {
            // Truy vấn (b) PHẢI lấy lần mới nhất: orderBy startedAt giảm dần (thiếu / 'asc' = đọc nhầm lần cũ nhất).
            if (JSON.stringify(args.orderBy) !== JSON.stringify({ startedAt: 'desc' })) {
              throw new Error('truy vấn lạ: (b) thiếu orderBy { startedAt: "desc" }');
            }
            const latest = [...done].sort(
              (x, y) => y.startedAt.getTime() - x.startedAt.getTime(),
            )[0];
            return Promise.resolve(latest ? { summary: latest.summary } : null);
          }
          throw new Error('truy vấn lạ');
        },
      );
    };

    it('hôm nay chưa có lần tự chạy ĐÃ XONG -> chạy, tra theo 00:00 giờ VN (trước 12h)', async () => {
      await service.runDataHealthIfDue(MORNING);
      expect(prisma.dataHealthRun.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            trigger: 'CRON',
            startedAt: { gte: new Date('2026-10-28T17:00:00.000Z') },
            finishedAt: { not: null },
          },
        }),
      );
      expect(dataHealth.run).toHaveBeenCalledWith('CRON');
    });

    it('AC-J-1: 11:00 VN, đã có CRON xong lúc 00:05 hôm nay, summary đủ mã -> không chạy', async () => {
      fakeRuns([run('CRON', vn('00:05'))]);
      await service.runDataHealthIfDue(vn('11:00'));
      expect(dataHealth.run).not.toHaveBeenCalled();
    });

    it('AC-J-2: 12:10 VN, CRON xong gần nhất lúc 00:05 -> chạy (mốc lượt 12:00), tra theo 12:00 giờ VN', async () => {
      fakeRuns([run('CRON', vn('00:05'))]);
      await service.runDataHealthIfDue(vn('12:10'));
      expect(prisma.dataHealthRun.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            trigger: 'CRON',
            startedAt: { gte: vn('12:00') },
            finishedAt: { not: null },
          },
        }),
      );
      expect(dataHealth.run).toHaveBeenCalledWith('CRON');
    });

    it('AC-J-3: 12:30 VN, đã có CRON xong lúc 12:05, summary đủ mã -> không chạy', async () => {
      fakeRuns([run('CRON', vn('00:05')), run('CRON', vn('12:05'))]);
      await service.runDataHealthIfDue(vn('12:30'));
      expect(dataHealth.run).not.toHaveBeenCalled();
    });

    it('AC-J-4: 15:00 VN, có CRON xong 12:05 nhưng summary thiếu 1 mã đang khai -> chạy lại', async () => {
      fakeRuns([run('CRON', vn('12:05'), { summary: { A: 0 } })]);
      await service.runDataHealthIfDue(vn('15:00'));
      expect(dataHealth.run).toHaveBeenCalledWith('CRON');
    });

    it('AC-J-5: 00:05 ngày mới, lần gần nhất 12:05 hôm qua -> chạy; 409 từ run bị nuốt, không ném', async () => {
      fakeRuns([run('CRON', vn('12:05', '29'))]);
      dataHealth.run.mockRejectedValue(new ConflictException());
      await expect(service.runDataHealthIfDue(vn('00:05', '30'))).resolves.toBeUndefined();
      expect(dataHealth.run).toHaveBeenCalledWith('CRON');
    });

    it('lỗi khác 409 từ run -> vẫn ném ra (không nuốt lỗi lạ)', async () => {
      fakeRuns([]);
      dataHealth.run.mockRejectedValue(new Error('boom'));
      await expect(service.runDataHealthIfDue(vn('12:10'))).rejects.toThrow('boom');
    });

    it('AC-J-6 biên: 12:00:00.000 VN đúng, CRON xong 00:05 -> chạy (tính vào lượt 12h)', async () => {
      fakeRuns([run('CRON', vn('00:05'))]);
      await service.runDataHealthIfDue(vn('12:00'));
      expect(dataHealth.run).toHaveBeenCalledWith('CRON');
    });

    it('AC-J-6 biên: 11:59:59.999 VN, CRON xong 00:05 -> không chạy (còn lượt 0h)', async () => {
      fakeRuns([run('CRON', vn('00:05'))]);
      await service.runDataHealthIfDue(new Date(vn('12:00').getTime() - 1));
      expect(dataHealth.run).not.toHaveBeenCalled();
    });

    it('AC-J-7: CRON bắt đầu 11:59 xong 12:01, lúc 12:10 -> chạy (mốc theo startedAt, không theo finishedAt)', async () => {
      fakeRuns([run('CRON', vn('11:59'), { finishedAt: vn('12:01') })]);
      await service.runDataHealthIfDue(vn('12:10'));
      expect(dataHealth.run).toHaveBeenCalledWith('CRON');
    });

    it('AC-J-8: summary đủ mã nhưng 1 mã = -1 (phép kiểm lỗi hoài) -> không chạy lại mỗi 10 phút', async () => {
      fakeRuns([run('CRON', vn('12:05'), { summary: { A: -1, B: 3 } })]);
      await service.runDataHealthIfDue(vn('15:00'));
      expect(dataHealth.run).not.toHaveBeenCalled();
    });

    it('AC-J-9: MANUAL xong 12:05 đủ mã nhưng chưa có CRON sau 12:00 -> vẫn chạy CRON ("Kiểm ngay" không thay lượt)', async () => {
      fakeRuns([run('CRON', vn('00:05')), run('MANUAL', vn('12:05'))]);
      await service.runDataHealthIfDue(vn('12:30'));
      expect(dataHealth.run).toHaveBeenCalledWith('CRON');
    });

    it('AC-J-10: CRON 12:05 chưa xong (finishedAt null) -> chạy', async () => {
      fakeRuns([run('CRON', vn('00:05')), run('CRON', vn('12:05'), { finishedAt: null })]);
      await service.runDataHealthIfDue(vn('12:30'));
      expect(dataHealth.run).toHaveBeenCalledWith('CRON');
    });

    it('lần chạy xong gần nhất là MANUAL thiếu mã (dù CRON hôm nay đủ) -> chạy lại: xét summary của lần xong gần nhất', async () => {
      fakeRuns([run('CRON', vn('12:05')), run('MANUAL', vn('13:00'), { summary: { A: 0 } })]);
      await service.runDataHealthIfDue(vn('15:00'));
      expect(dataHealth.run).toHaveBeenCalledWith('CRON');
    });
  });

  describe('tin sáng tổ Phôi (nghiệp vụ 4c)', () => {
    const phoiUsers = [
      { id: 'p-all', workshopId: null },
      { id: 'p-x1', workshopId: 1n },
      { id: 'p-x2', workshopId: 2n },
    ];
    const emitted = () =>
      notifications.emit.mock.calls.filter(
        (c: unknown[]) => c[0] === 'MORNING_PHOI_WAITING_DIGEST',
      ) as [string, { dedupeKey: string; entityId: string; params: Record<string, unknown> }][];

    beforeEach(() => {
      prisma.user.findMany.mockResolvedValue(phoiUsers);
    });

    it('gửi đúng người theo xưởng: có xưởng chỉ thấy xưởng mình, không xưởng thấy hết', async () => {
      pieceSync.getBoard.mockResolvedValue(
        pieceBoardOf([
          syncRow({ productionOrderId: '100', workshopId: '1' }),
          syncRow({ productionOrderId: '200', workshopId: '2', lsxCode: 'PBG-2' }),
        ]),
      );
      await service.sendPhoiWaitingDigestIfDue(MORNING);
      const byKey = new Map(emitted().map((c) => [c[1].dedupeKey, c[1]]));
      expect(byKey.size).toBe(3);
      expect(byKey.get('MORNING_PHOI_WAITING_DIGEST:2026-10-29:p-all')!.params).toMatchObject({
        pieceCount: 2,
        orderCount: 2,
        recipientIds: ['p-all'],
      });
      expect(byKey.get('MORNING_PHOI_WAITING_DIGEST:2026-10-29:p-x1')!.params).toMatchObject({
        pieceCount: 1,
        orderCount: 1,
        lines: 'PBG-1 · PB-SP1: PB mảnh đan (thiếu 10)',
      });
      expect(byKey.get('MORNING_PHOI_WAITING_DIGEST:2026-10-29:p-x2')!.params).toMatchObject({
        lines: 'PBG-2 · PB-SP1: PB mảnh đan (thiếu 10)',
      });
      expect(emitted()[0][1].entityId).toBe('phoi-waiting');
      // lần gửi đầu trong ngày: đóng tin hôm trước
      expect(notifications.resolve).toHaveBeenCalledWith(
        expect.objectContaining({ entityType: 'MORNING_DIGEST', entityId: 'phoi-waiting' }),
      );
    });

    it('lệnh có nhiều mảnh gộp 1 dòng; thiếu = cần − Hàn đã báo; lsxCode null thì dùng mã PI', async () => {
      pieceSync.getBoard.mockResolvedValue(
        pieceBoardOf([
          syncRow({ lsxCode: null, piCode: 'PI-9', hanDoneQty: 4, phoiSyncedQty: 4 }),
          syncRow({ pieceId: '2', pieceName: 'PB mảnh pat', requiredQty: 40 }),
        ]),
      );
      prisma.user.findMany.mockResolvedValue([{ id: 'p-all', workshopId: null }]);
      await service.sendPhoiWaitingDigestIfDue(MORNING);
      expect(emitted()[0][1].params.lines).toBe(
        'PI-9 · PB-SP1: PB mảnh đan (thiếu 6), PB mảnh pat (thiếu 40)',
      );
    });

    it('không có dòng nào -> không gửi', async () => {
      await service.sendPhoiWaitingDigestIfDue(MORNING);
      expect(emitted()).toHaveLength(0);
    });

    it('chỉ lấy CHUA_CO_PHOI, không lấy CHO_KCS', async () => {
      pieceSync.getBoard.mockResolvedValue(
        pieceBoardOf([syncRow({ waitingTag: 'CHO_KCS' }), syncRow({ waitingTag: null })]),
      );
      await service.sendPhoiWaitingDigestIfDue(MORNING);
      expect(emitted()).toHaveLength(0);
    });

    it('trước 07:00 giờ VN không gửi', async () => {
      pieceSync.getBoard.mockResolvedValue(pieceBoardOf([syncRow()]));
      await service.sendPhoiWaitingDigestIfDue(EARLY);
      expect(emitted()).toHaveLength(0);
      expect(pieceSync.getBoard).not.toHaveBeenCalled();
    });

    it('không gửi lần 2 cùng ngày (đã nhớ trong bộ nhớ, và đã có tin trong DB)', async () => {
      pieceSync.getBoard.mockResolvedValue(pieceBoardOf([syncRow()]));
      await service.sendPhoiWaitingDigestIfDue(MORNING);
      const first = emitted().length;
      expect(first).toBe(2);
      await service.sendPhoiWaitingDigestIfDue(new Date('2026-10-29T05:00:00.000Z'));
      expect(emitted()).toHaveLength(first);

      // khởi động lại giữa ngày: tra DB, người đã có tin thì bỏ qua, không đóng nhầm tin hôm nay
      notifications.emit.mockClear();
      notifications.resolve.mockClear();
      const fresh = new DailyJobsService(
        prisma as never,
        dataHealth as never,
        board as never,
        notifications as never,
        dailyOutput as never,
        bookingAlerts as never,
        materialsDue as never,
        pieceSync as never,
        shortage as never,
      );
      prisma.notification.findMany.mockResolvedValue([
        { dedupeKey: 'MORNING_PHOI_WAITING_DIGEST:2026-10-29:p-all' },
      ]);
      await fresh.sendPhoiWaitingDigestIfDue(MORNING);
      // Không đóng lại tin sáng (đã gửi hôm nay); đóng thông báo lỗi 'phoi-waiting-failed' (nếu còn mở) thì được.
      expect(notifications.resolve).not.toHaveBeenCalledWith(
        expect.objectContaining({ entityId: 'phoi-waiting' }),
      );
      expect(emitted().map((c) => c[1].dedupeKey)).toEqual([
        'MORNING_PHOI_WAITING_DIGEST:2026-10-29:p-x1',
      ]);
    });

    it('lỗi nguồn không chặn bước khác và để lần sau thử lại', async () => {
      pieceSync.getBoard.mockRejectedValueOnce(new Error('boom'));
      await service.tick(MORNING);
      expect(board.getBoard).toHaveBeenCalled(); // Bảng mốc vẫn chạy
      expect(emitted()).toHaveLength(0);
      pieceSync.getBoard.mockResolvedValue(pieceBoardOf([syncRow()]));
      await service.sendPhoiWaitingDigestIfDue(new Date(MORNING.getTime() + 61 * 60_000));
      expect(emitted()).toHaveLength(2);
    });

    const failedEmits = () =>
      notifications.emit.mock.calls.filter(
        (c: unknown[]) => c[0] === 'MORNING_PHOI_DIGEST_FAILED',
      ) as [string, { dedupeKey: string; params: { reason: string } }][];

    it('nguồn phoi-progress / PHOI / floor-reports lỗi: vẫn gửi phần còn lại, không báo Admin', async () => {
      pieceSync.getBoard.mockResolvedValue(
        pieceBoardOf(
          [syncRow(), syncRow({ productionOrderId: '300', waitingTag: null, phoiSyncedQty: null })],
          ['phoi-progress', 'production-batch-plan(PHOI)', 'floor-reports'],
        ),
      );
      await service.sendPhoiWaitingDigestIfDue(MORNING);
      expect(emitted()).toHaveLength(2);
      expect(failedEmits()).toHaveLength(0);
    });

    it('nguồn HAN lỗi: không gửi, báo Admin 1 lần/ngày, thử lại sau 60 phút; gửi được thì đóng thông báo lỗi', async () => {
      pieceSync.getBoard.mockResolvedValue(
        pieceBoardOf([syncRow()], ['production-batch-plan(HAN)']),
      );
      await expect(service.sendPhoiWaitingDigestIfDue(MORNING)).rejects.toThrow();
      expect(emitted()).toHaveLength(0);
      expect(failedEmits()).toHaveLength(1);
      expect(failedEmits()[0][1].dedupeKey).toBe('MORNING_PHOI_DIGEST_FAILED:2026-10-29');
      expect(failedEmits()[0][1].params.reason).toContain('Hàn');

      // 30 phút sau: chưa thử lại (không tải lại bảng)
      pieceSync.getBoard.mockClear();
      await service.sendPhoiWaitingDigestIfDue(new Date(MORNING.getTime() + 30 * 60_000));
      expect(pieceSync.getBoard).not.toHaveBeenCalled();

      // 61 phút sau vẫn lỗi: thử lại, báo lại (dedupeKey cũ nên không thành tin thứ 2 ở DB)
      await expect(
        service.sendPhoiWaitingDigestIfDue(new Date(MORNING.getTime() + 61 * 60_000)),
      ).rejects.toThrow();
      expect(pieceSync.getBoard).toHaveBeenCalledTimes(1);
      expect(new Set(failedEmits().map((c) => c[1].dedupeKey)).size).toBe(1);

      // 2 giờ sau nguồn hết lỗi: gửi + đóng thông báo lỗi
      pieceSync.getBoard.mockResolvedValue(pieceBoardOf([syncRow()]));
      await service.sendPhoiWaitingDigestIfDue(new Date(MORNING.getTime() + 125 * 60_000));
      expect(emitted()).toHaveLength(2);
      expect(notifications.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          entityId: 'phoi-waiting-failed',
          types: ['MORNING_PHOI_DIGEST_FAILED'],
        }),
      );
    });

    it('bước ném lỗi bất kỳ (vd DB) cũng báo Admin', async () => {
      pieceSync.getBoard.mockRejectedValue(new Error('db sập'));
      await expect(service.sendPhoiWaitingDigestIfDue(MORNING)).rejects.toThrow('db sập');
      expect(failedEmits()).toHaveLength(1);
    });

    it('where tìm người nhận: PHOI_STAFF, loại FLOOR_WORKER, đang hoạt động, chưa xoá', async () => {
      pieceSync.getBoard.mockResolvedValue(pieceBoardOf([syncRow()]));
      await service.sendPhoiWaitingDigestIfDue(MORNING);
      expect(prisma.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            isActive: true,
            deletedAt: null,
            roles: { some: { role: { name: 'PHOI_STAFF' } } },
            NOT: { roles: { some: { role: { name: 'FLOOR_WORKER' } } } },
          },
        }),
      );
    });

    it('dòng chưa gắn xưởng gửi cả người đã gắn xưởng', () => {
      const [d] = DailyJobsService.phoiWaitingDigests(
        [syncRow({ workshopId: null })],
        [{ id: 'u', workshopId: '2' }],
      );
      expect(d.params.pieceCount).toBe(1);
    });

    it('bỏ dòng của PI nằm trong unassignedPhoiPiIds', async () => {
      pieceSync.getBoard.mockResolvedValue({
        ...pieceBoardOf([
          syncRow({ productionInvoiceId: '7' }),
          syncRow({ productionInvoiceId: '8', productionOrderId: '200', lsxCode: 'PBG-2' }),
        ]),
        unassignedPhoiPiIds: ['7'],
      });
      prisma.user.findMany.mockResolvedValue([{ id: 'p-all', workshopId: null }]);
      await service.sendPhoiWaitingDigestIfDue(MORNING);
      expect(emitted()).toHaveLength(1);
      expect(emitted()[0][1].params).toMatchObject({
        pieceCount: 1,
        lines: expect.stringContaining('PBG-2') as unknown,
      });
    });

    it('xếp lệnh theo mã số tự nhiên; mỗi lệnh tối đa 4 mảnh, dư "… +N mảnh khác"', () => {
      const rows = [
        syncRow({ productionOrderId: '10', lsxCode: 'PBG-10' }),
        syncRow({ productionOrderId: '2', lsxCode: 'PBG-2' }),
        ...Array.from({ length: 6 }, (_, i) =>
          syncRow({
            productionOrderId: '2',
            lsxCode: 'PBG-2',
            pieceId: `p${i}`,
            pieceName: `M${i}`,
          }),
        ),
      ];
      const [d] = DailyJobsService.phoiWaitingDigests(rows, [{ id: 'u', workshopId: null }]);
      const lines = d.params.lines.split('\n');
      expect(lines[0].startsWith('PBG-2 ')).toBe(true);
      expect(lines[1].startsWith('PBG-10 ')).toBe(true);
      expect(lines[0]).toBe(
        'PBG-2 · PB-SP1: PB mảnh đan (thiếu 10), M0 (thiếu 10), M1 (thiếu 10), M2 (thiếu 10), … +3 mảnh khác',
      );
    });

    it('Bảng mốc lỗi vẫn gửi được tin tổ Phôi', async () => {
      board.getBoard.mockRejectedValue(new Error('db'));
      pieceSync.getBoard.mockResolvedValue(pieceBoardOf([syncRow()]));
      await service.tick(MORNING);
      expect(emitted()).toHaveLength(2);
    });

    it('cắt 5 lệnh, thêm "… và K lệnh khác"', () => {
      const rows = Array.from({ length: 7 }, (_, i) =>
        syncRow({ productionOrderId: String(i), lsxCode: `PBG-${i + 1}` }),
      );
      const [d] = DailyJobsService.phoiWaitingDigests(rows, [{ id: 'u', workshopId: null }]);
      const lines = d.params.lines.split('\n');
      expect(lines).toHaveLength(6);
      expect(lines[0]).toBe('PBG-1 · PB-SP1: PB mảnh đan (thiếu 10)');
      expect(lines[5]).toBe('… và 2 lệnh khác');
      expect(d.params.orderCount).toBe(7);
      expect(d.params.pieceCount).toBe(7);
    });
  });

  describe('tin sáng', () => {
    // Phần A – Đợt 4 (YC6): nguồn vật tư là màn "Vật tư cần về".
    const lateBoard = boardOf([row('1', [cell('PHOI', 'DUE_SOON', 1), cell('KHUNG', 'LATE', -1)])]);
    const lateRows = [dueRow({ state: 'OVERDUE' })];

    it('trước 07:00 giờ VN không gửi', async () => {
      materialsDue.listAllRows.mockResolvedValue({ rows: lateRows, today: '2026-10-29' });
      await service.sendDigestsIfDue(lateBoard, EARLY);
      expect(notifications.emit).not.toHaveBeenCalled();
    });

    it('sau 07:00: tin vật tư riêng cho NV mua và cho kho, tin tiến độ cho KHSX+QLSX; không gửi lại trong ngày', async () => {
      materialsDue.listAllRows.mockResolvedValue({ rows: lateRows, today: '2026-10-29' });
      await service.sendDigestsIfDue(lateBoard, MORNING);
      expect(notifications.resolve).toHaveBeenCalledWith(
        expect.objectContaining({ entityType: 'MORNING_DIGEST', entityId: 'materials' }),
      );
      expect(notifications.emit).toHaveBeenCalledWith(
        'MORNING_MATERIALS_DIGEST',
        expect.objectContaining({
          dedupeKey: 'MORNING_MATERIALS_DIGEST:2026-10-29:u:b1',
          params: expect.objectContaining({
            overdue: 1,
            deadlineToday: 0,
            inWindow: 0,
            buyerIds: ['b1'],
            warehouseCodes: [],
          }) as unknown,
        }),
      );
      expect(notifications.emit).toHaveBeenCalledWith(
        'MORNING_MATERIALS_DIGEST',
        expect.objectContaining({
          dedupeKey: 'MORNING_MATERIALS_DIGEST:2026-10-29:w:phoi-son-han',
          params: expect.objectContaining({
            buyerIds: [],
            warehouseCodes: ['phoi-son-han'],
          }) as unknown,
        }),
      );
      expect(notifications.emit).toHaveBeenCalledWith(
        'MORNING_PRODUCTION_DIGEST',
        expect.objectContaining({
          params: expect.objectContaining({ late: 1, dueSoon: 1, notStarted: 0 }) as unknown,
        }),
      );
      notifications.emit.mockClear();
      await service.sendDigestsIfDue(lateBoard, new Date('2026-10-29T05:00:00.000Z'));
      expect(notifications.emit).not.toHaveBeenCalled();
    });

    it('khởi động lại trong ngày: chỉ gửi tin người nhận nào CHƯA có, không đóng nhầm tin hôm nay đã gửi', async () => {
      materialsDue.listAllRows.mockResolvedValue({ rows: lateRows, today: '2026-10-29' });
      prisma.notification.findMany.mockResolvedValue([
        { dedupeKey: 'MORNING_MATERIALS_DIGEST:2026-10-29:u:b1' },
        { dedupeKey: 'MORNING_PRODUCTION_DIGEST:2026-10-29' },
      ]);
      await service.sendDigestsIfDue(lateBoard, MORNING);
      expect(notifications.resolve).not.toHaveBeenCalled();
      expect(notifications.emit).toHaveBeenCalledTimes(1);
      expect(
        (notifications.emit.mock.calls[0] as [string, { dedupeKey: string }])[1].dedupeKey,
      ).toBe('MORNING_MATERIALS_DIGEST:2026-10-29:w:phoi-son-han');
    });

    it('không có gì để báo thì không gửi', async () => {
      await service.sendDigestsIfDue(boardOf([row('1', [cell('PHOI', 'ON_TRACK', 5)])]), MORNING);
      expect(notifications.emit).not.toHaveBeenCalled();
    });

    it('nguồn vật tư lỗi: vẫn gửi tin tiến độ, không đánh dấu xong ngày (lần kiểm sau thử lại vật tư)', async () => {
      materialsDue.listAllRows.mockRejectedValueOnce(new Error('db'));
      await service.sendDigestsIfDue(lateBoard, MORNING);
      expect(notifications.emit).toHaveBeenCalledWith(
        'MORNING_PRODUCTION_DIGEST',
        expect.anything(),
      );
      notifications.emit.mockClear();
      materialsDue.listAllRows.mockResolvedValue({ rows: lateRows, today: '2026-10-29' });
      prisma.notification.findMany.mockResolvedValue([
        { dedupeKey: 'MORNING_PRODUCTION_DIGEST:2026-10-29' },
      ]);
      await service.sendDigestsIfDue(lateBoard, MORNING);
      expect(notifications.emit).toHaveBeenCalledWith(
        'MORNING_MATERIALS_DIGEST',
        expect.anything(),
      );
    });

    it('materialsDigests: chỉ OVERDUE / DEADLINE_TODAY / IN_WINDOW; đếm đúng 3 loại', () => {
      const rows = [
        dueRow({ lineId: 'a', state: 'OVERDUE' }),
        dueRow({ lineId: 'b', state: 'OVERDUE' }),
        dueRow({ lineId: 'c', state: 'DEADLINE_TODAY' }),
        dueRow({ lineId: 'd', state: 'IN_WINDOW' }),
        dueRow({ lineId: 'e', state: 'UPCOMING' }),
        dueRow({ lineId: 'f', state: 'NO_DEADLINE', daysLeft: null }),
      ];
      const buyer = DailyJobsService.materialsDigests(rows).find((d) => d.recipientKey === 'u:b1')!;
      expect(buyer.params).toMatchObject({ overdue: 2, deadlineToday: 1, inWindow: 1 });
      expect(DailyJobsService.materialsDigests([rows[4], rows[5]])).toEqual([]);
    });

    it('câu theo MÃ LỆNH (không mã PI): quá hạn / HẠN CHÓT HÔM NAY / còn N ngày', () => {
      const rows = [
        dueRow({ lineId: 'a', state: 'OVERDUE', daysLeft: -2 }),
        dueRow({
          lineId: 'b',
          state: 'DEADLINE_TODAY',
          lenhCode: 'MY-314',
          materialName: 'Đinh',
          unit: 'kg',
          remainingQty: 5,
          skus: [{ itemId: '2', lenhCode: 'MY-314', skuCode: 'SKU-2', deadline: '2026-10-29' }],
        }),
        dueRow({
          lineId: 'c',
          state: 'IN_WINDOW',
          daysLeft: 3,
          lenhCode: 'MY-315',
          materialName: 'Nệm',
          unit: 'cái',
          remainingQty: 7,
          skus: [{ itemId: '3', lenhCode: 'MY-315', skuCode: 'SKU-3', deadline: '2026-11-01' }],
        }),
      ];
      const lines = DailyJobsService.materialsDigests(rows).find((d) => d.recipientKey === 'u:b1')!
        .params.lines;
      expect(lines).toBe(
        'MY-313 (quá hạn 2 ngày): Sơn ABC còn thiếu 20 kg; ' +
          'MY-314 (HẠN CHÓT HÔM NAY): Đinh còn thiếu 5 kg; ' +
          'MY-315 (còn 3 ngày tới hạn chót): Nệm còn thiếu 7 cái.',
      );
      expect(lines).not.toContain('PI-');
    });

    it('lệnh gộp 2 SKU 2 hạn: câu nêu lệnh của SKU có hạn sớm nhất', () => {
      const r = dueRow({
        state: 'OVERDUE',
        daysLeft: -1,
        lenhCode: 'MY-313 + MY-314',
        skus: [
          { itemId: '1', lenhCode: 'MY-313', skuCode: 'A', deadline: '2026-10-28' },
          { itemId: '2', lenhCode: 'MY-314', skuCode: 'B', deadline: '2026-11-05' },
        ],
      });
      const lines = DailyJobsService.materialsDigests([r])[0].params.lines;
      expect(lines.startsWith('MY-313 (quá hạn 1 ngày)')).toBe(true);
      expect(lines).not.toContain('MY-314');
    });

    it('tối đa 5 câu, phần còn lại ghi "+k dòng khác"', () => {
      const rows = Array.from({ length: 7 }, (_, i) =>
        dueRow({
          lineId: `x${i}`,
          lenhCode: `MY-${300 + i}`,
          skus: [
            { itemId: String(i), lenhCode: `MY-${300 + i}`, skuCode: 'S', deadline: '2026-10-27' },
          ],
        }),
      );
      const lines = DailyJobsService.materialsDigests(rows).find((d) => d.recipientKey === 'u:b1')!
        .params.lines;
      expect(lines.split('; ')).toHaveLength(6);
      expect(lines.endsWith('+2 dòng khác.')).toBe(true);
    });

    it('mỗi NV mua và mỗi kho chỉ thấy dòng của mình', () => {
      const rows = [
        dueRow({ lineId: 'a', buyerId: 'b1', warehouseCode: 'phoi-son-han', materialName: 'Sắt' }),
        dueRow({ lineId: 'b', buyerId: 'b2', warehouseCode: 'vat-tu-tp', materialName: 'Dây' }),
        dueRow({ lineId: 'c', buyerId: null, warehouseCode: null, materialName: 'Lạ' }),
      ];
      const digests = DailyJobsService.materialsDigests(rows);
      expect(digests.map((d) => d.recipientKey).sort()).toEqual([
        'u:b1',
        'u:b2',
        'w:phoi-son-han',
        'w:vat-tu-tp',
      ]);
      expect(digests.find((d) => d.recipientKey === 'u:b2')!.params.lines).not.toContain('Sắt');
      expect(digests.find((d) => d.recipientKey === 'w:vat-tu-tp')!.params.lines).toContain('Dây');
    });

    it('lệnh tới ngày Phôi mà QLSX chưa bấm Bắt đầu', () => {
      const b = boardOf([row('1', [cell('PHOI', 'DUE_SOON', 0)], { floorStage: 'PENDING' })]);
      expect(DailyJobsService.productionDigest(b)).toMatchObject({ notStarted: 1, dueSoon: 1 });
      expect(DailyJobsService.productionDigest(b)!.lines).toContain('chưa bấm Bắt đầu');
    });

    it('tin sáng sản xuất hiện số LSX (displayCode) thay mã PI; chưa có LSX thì giữ mã PI', () => {
      const withLsx = boardOf([
        row('1', [cell('PHOI', 'DUE_SOON', 0)], { floorStage: 'PENDING', displayCode: 'MY-313' }),
      ]);
      const lines = DailyJobsService.productionDigest(withLsx)!.lines;
      expect(lines).toContain('MY-313 · SKU-1');
      expect(lines).not.toContain('PI-2026-001');

      const noLsx = boardOf([row('1', [cell('PHOI', 'DUE_SOON', 0)], { floorStage: 'PENDING' })]);
      expect(DailyJobsService.productionDigest(noLsx)!.lines).toContain('PI-2026-001 · SKU-1');
    });
  });

  // Phần A – Đợt 3 (YC10): M2/M4 + sản lượng ngày gộp vào tin sáng.
  describe('tin sáng - mốc neo M2/M4 và sản lượng ngày', () => {
    const alert = (message: string): DailyOutputAlert => ({
      groupKind: 'WORKSHOP',
      groupCode: 'PHU_AN',
      groupName: 'Xưởng Phú An',
      stage: 'HAN',
      stageLabel: 'Hàn',
      day: '2026-10-28',
      mode: 'CONT_PER_DAY',
      doneCont: 0.6,
      thresholdCont: 1,
      estimated: false,
      itemIds: ['1'],
      displayCodes: ['MY-313'],
      message,
    });

    it('chưa bắt đầu Phôi: tới M2 (phoiStart) dù hạn Phôi còn xa', () => {
      const b = boardOf([
        row('1', [cell('PHOI', 'ON_TRACK', 5)], { floorStage: 'PENDING', phoiStart: '2026-10-29' }),
        row('2', [cell('PHOI', 'ON_TRACK', 5)], { floorStage: 'PENDING', phoiStart: '2026-10-30' }),
      ]);
      const p = DailyJobsService.productionDigest(b)!;
      expect(p).toMatchObject({ notStarted: 1, late: 0, dueSoon: 0 });
      expect(p.lines).toBe('PI-2026-001 · SKU-1: chưa bấm Bắt đầu.');
    });

    it('chưa có M2 thì rơi về hạn Phôi như cũ; Phôi đã xong thì không báo', () => {
      const b = boardOf([
        row('1', [cell('PHOI', 'LATE', -1)], { floorStage: 'PENDING' }),
        row('2', [cell('PHOI', 'DONE', -1)], { floorStage: 'PENDING', phoiStart: '2026-10-20' }),
        row('3', [cell('PHOI', 'LATE', -1)], { floorStage: 'ACTIVE', phoiStart: '2026-10-20' }),
      ]);
      expect(DailyJobsService.productionDigest(b)).toMatchObject({ notStarted: 1 });
    });

    it('tới M4 mà chưa đóng thùng nào -> packagingNotStarted + câu "chưa bắt đầu Đóng gói"', () => {
      const b = boardOf([
        row('1', [cell('DONG_GOI', 'ON_TRACK', 8, { need: 50, done: 0 })], {
          packagingStart: '2026-10-29',
        }),
        row('2', [cell('DONG_GOI', 'ON_TRACK', 8, { need: 50, done: 5 })], {
          packagingStart: '2026-10-28',
        }),
        row('3', [cell('DONG_GOI', 'ON_TRACK', 8, { need: 50, done: 0 })], {
          packagingStart: '2026-10-31',
        }),
        row('4', [cell('DONG_GOI', 'UNKNOWN', 8, { need: null, done: null })], {
          packagingStart: '2026-10-28',
        }),
        row('5', [cell('DONG_GOI', 'NA', 8, { need: 0, done: 0 })], {
          packagingStart: '2026-10-28',
        }),
      ]);
      const p = DailyJobsService.productionDigest(b)!;
      expect(p).toMatchObject({ packagingNotStarted: 1, notStarted: 0 });
      expect(p.lines).toBe('PI-2026-001 · SKU-1: chưa bắt đầu Đóng gói.');
    });

    it('lowOutput: câu cảnh báo vào lines (sau các dòng theo lệnh) + đếm; chỉ có lowOutput vẫn có tin', () => {
      const msg = 'Hàn · Xưởng Phú An 28/10: làm 0,6/1 cont - MY-313';
      expect(DailyJobsService.productionDigest(boardOf([]), [alert(msg)])).toEqual({
        late: 0,
        dueSoon: 0,
        notStarted: 0,
        packagingNotStarted: 0,
        lowOutput: 1,
        lines: `${msg}.`,
      });
      const b = boardOf([row('1', [cell('PHOI', 'LATE', -1)])]);
      const p = DailyJobsService.productionDigest(b, [alert(msg)])!;
      expect(p.lines).toBe(`PI-2026-001 · SKU-1: Phôi trễ 1 ngày; ${msg}.`);
      expect(p.late).toBe(1);
    });

    it('joinLines vẫn cắt 5 dòng khi có nhiều cảnh báo sản lượng', () => {
      const alerts = Array.from({ length: 7 }, (_, i) => alert(`cảnh báo ${i + 1}`));
      const p = DailyJobsService.productionDigest(boardOf([]), alerts)!;
      expect(p.lowOutput).toBe(7);
      expect(p.lines).toBe(
        'cảnh báo 1; cảnh báo 2; cảnh báo 3; cảnh báo 4; cảnh báo 5; +2 dòng khác.',
      );
    });

    it('sendDigestsIfDue chấm sản lượng đúng ngày HÔM QUA giờ VN và đưa vào tin tiến độ', async () => {
      dailyOutput.alertsForDay.mockResolvedValue([alert('Hàn · cảnh báo')]);
      await service.sendDigestsIfDue(boardOf([]), MORNING);
      expect(dailyOutput.alertsForDay).toHaveBeenCalledWith('2026-10-28');
      expect(notifications.emit).toHaveBeenCalledWith(
        'MORNING_PRODUCTION_DIGEST',
        expect.objectContaining({
          params: expect.objectContaining({ lowOutput: 1, lines: 'Hàn · cảnh báo.' }) as unknown,
        }),
      );
    });

    it('08:00 VN ngày 1 tháng: hôm qua là ngày cuối tháng trước', async () => {
      await service.sendDigestsIfDue(boardOf([]), new Date('2026-10-31T23:30:00.000Z')); // 06:30 1/11 VN - chưa tới giờ
      expect(dailyOutput.alertsForDay).not.toHaveBeenCalled();
      await service.sendDigestsIfDue(boardOf([]), new Date('2026-11-01T01:00:00.000Z'));
      expect(dailyOutput.alertsForDay).toHaveBeenCalledWith('2026-10-31');
    });

    it('alertsForDay lỗi -> vẫn gửi tin tiến độ (không có cảnh báo sản lượng)', async () => {
      dailyOutput.alertsForDay.mockRejectedValue(new Error('db'));
      const lateOnly = boardOf([row('1', [cell('PHOI', 'LATE', -1)])]);
      await service.sendDigestsIfDue(lateOnly, MORNING);
      expect(notifications.emit).toHaveBeenCalledWith(
        'MORNING_PRODUCTION_DIGEST',
        expect.objectContaining({
          params: expect.objectContaining({ late: 1, lowOutput: 0 }) as unknown,
        }),
      );
    });

    it('tin tiến độ hôm nay đã gửi -> không chấm lại sản lượng', async () => {
      prisma.notification.findMany.mockResolvedValue([
        { dedupeKey: 'MORNING_PRODUCTION_DIGEST:2026-10-29' },
      ]);
      await service.sendDigestsIfDue(boardOf([]), MORNING);
      expect(dailyOutput.alertsForDay).not.toHaveBeenCalled();
    });
  });

  // Phần A – Đợt 4 (YC6, Sếp câu 1)
  describe('cảnh báo vật tư tới hạn chót chưa về đủ', () => {
    const critical = [
      dueRow({ lineId: 'a', state: 'OVERDUE', daysLeft: -2 }),
      dueRow({
        lineId: 'b',
        state: 'DEADLINE_TODAY',
        lenhCode: 'MY-314',
        materialName: 'Đinh',
        remainingQty: 5,
        buyerName: 'Mai',
        skus: [{ itemId: '2', lenhCode: 'MY-314', skuCode: 'S', deadline: '2026-10-29' }],
      }),
    ];
    const withRows = (rows: MaterialsDueRow[]) =>
      materialsDue.listAllRows.mockResolvedValue({ rows, today: '2026-10-29' });

    it('trước 07:00 không gửi, không đọc nguồn', async () => {
      withRows(critical);
      await service.syncMaterialsDeadlineAlert(EARLY);
      expect(notifications.emit).not.toHaveBeenCalled();
      expect(materialsDue.listAllRows).not.toHaveBeenCalled();
    });

    it('có dòng quá hạn / hạn chót hôm nay: gửi 1 tin CRITICAL theo ngày, đóng tin các ngày trước', async () => {
      withRows(critical);
      await service.syncMaterialsDeadlineAlert(MORNING);
      expect(notifications.resolve).toHaveBeenCalledWith({
        entityType: 'MATERIALS_DUE',
        entityId: 'deadline',
        types: ['MATERIALS_DEADLINE_ALERT'],
      });
      expect(notifications.emit).toHaveBeenCalledTimes(1);
      const [type, opts] = notifications.emit.mock.calls[0] as [
        string,
        { dedupeKey: string; entityId: string; params: Record<string, unknown> },
      ];
      expect(type).toBe('MATERIALS_DEADLINE_ALERT');
      expect(opts.dedupeKey).toBe('MATERIALS_DEADLINE_ALERT:2026-10-29');
      expect(opts.entityId).toBe('deadline');
      expect(opts.params).toMatchObject({ overdue: 1, deadlineToday: 1 });
      expect(opts.params.lines).toBe(
        'MY-313 · quá hạn 2 ngày: Sơn ABC còn thiếu 20 kg (Lan); ' +
          'MY-314 · hạn chót hôm nay: Đinh còn thiếu 5 kg (Mai).',
      );
    });

    it('chỉ IN_WINDOW / UPCOMING (chưa tới hạn chót) thì không gửi', async () => {
      withRows([dueRow({ state: 'IN_WINDOW' }), dueRow({ state: 'UPCOMING' })]);
      await service.syncMaterialsDeadlineAlert(MORNING);
      expect(notifications.emit).not.toHaveBeenCalled();
    });

    it('đã có tin hôm nay (còn mở) và vẫn còn dòng: không gửi lại', async () => {
      withRows(critical);
      prisma.notification.findFirst.mockResolvedValue({ id: 'n1', recipients: [{ userId: 'u' }] });
      await service.syncMaterialsDeadlineAlert(MORNING);
      expect(notifications.emit).not.toHaveBeenCalled();
      expect(notifications.resolve).not.toHaveBeenCalled();
    });

    it('tin hôm nay đang mở mà hàng đã về hết (0 dòng) -> đóng tin', async () => {
      withRows([]);
      prisma.notification.findFirst.mockResolvedValue({ id: 'n1', recipients: [{ userId: 'u' }] });
      await service.syncMaterialsDeadlineAlert(MORNING);
      expect(notifications.resolve).toHaveBeenCalledWith(
        expect.objectContaining({ entityType: 'MATERIALS_DUE', entityId: 'deadline' }),
      );
      expect(notifications.emit).not.toHaveBeenCalled();
    });

    it('0 dòng và tin hôm nay đã đóng / chưa từng gửi -> không làm gì', async () => {
      withRows([]);
      prisma.notification.findFirst.mockResolvedValue({ id: 'n1', recipients: [] });
      await service.syncMaterialsDeadlineAlert(MORNING);
      prisma.notification.findFirst.mockResolvedValue(null);
      await service.syncMaterialsDeadlineAlert(MORNING);
      expect(notifications.resolve).not.toHaveBeenCalled();
      expect(notifications.emit).not.toHaveBeenCalled();
    });

    it('đã đóng vì hàng về, sau đó lại có dòng quá hạn: không gửi lại trong ngày', async () => {
      withRows(critical);
      prisma.notification.findFirst.mockResolvedValue({ id: 'n1', recipients: [] });
      await service.syncMaterialsDeadlineAlert(MORNING);
      expect(notifications.emit).not.toHaveBeenCalled();
    });

    it('tin cho KHSX, tự thêm Sếp (CRITICAL), link sang màn Vật tư cần về', async () => {
      const { NOTIFICATION_TYPES } = await import('../notifications/notification-types');
      const def = NOTIFICATION_TYPES.MATERIALS_DEADLINE_ALERT;
      const p = { deadlineToday: 1, overdue: 2, lines: 'x.' };
      expect(def.severity).toBe('CRITICAL');
      expect(def.category).toBe('ALERT');
      expect(def.recipients(p)).toEqual({ roles: ['PRODUCTION_PLANNER'] });
      expect(def.title(p)).toBe('Vật tư tới hạn chót chưa về đủ: 1 hạn chót hôm nay, 2 quá hạn');
      expect(def.title({ ...p, deadlineToday: 0 })).toBe(
        'Vật tư tới hạn chót chưa về đủ: 2 quá hạn',
      );
      expect(def.link!(p)).toMatchObject({
        module: 'production_plan',
        page: 'vat-tu-can-ve',
        params: { view: 'all' },
      });
    });

    it('tiêu đề / link tin sáng vật tư theo hợp đồng Đợt 4', async () => {
      const { NOTIFICATION_TYPES } = await import('../notifications/notification-types');
      const def = NOTIFICATION_TYPES.MORNING_MATERIALS_DIGEST;
      const p = {
        overdue: 2,
        deadlineToday: 1,
        inWindow: 5,
        lines: 'x',
        buyerIds: [],
        warehouseCodes: [],
      };
      expect(def.title(p)).toBe('Vật tư cần về: 2 quá hạn, 1 hạn chót hôm nay, 5 trong hạn về');
      expect(def.title({ ...p, overdue: 0, inWindow: 0 })).toBe(
        'Vật tư cần về: 1 hạn chót hôm nay',
      );
      expect(def.link!(p)).toEqual({
        module: 'purchasing',
        page: 'vat-tu-can-ve',
        params: { view: 'today' },
        alternatives: [
          { module: 'inbound_warehouse', page: 'vat-tu-can-ve', params: { view: 'today' } },
        ],
      });
    });
  });

  describe('cảnh báo nguy cơ trễ hạn giao', () => {
    const risky = boardOf([
      row('1', [
        cell('HAN_GIAO', 'DUE_SOON', 1),
        cell('DONG_GOI', 'ON_TRACK', 20, { need: 50, done: 10 }),
      ]),
      row('2', [cell('HAN_GIAO', 'UNKNOWN', 1)]),
    ]);

    it('dòng mới có nguy cơ -> phát CRITICAL theo dòng', async () => {
      await service.syncDeliveryAlerts(risky);
      expect(notifications.emit).toHaveBeenCalledTimes(1);
      expect(notifications.emit).toHaveBeenCalledWith(
        'DELIVERY_AT_RISK',
        expect.objectContaining({
          entityId: '1',
          dedupeKey: 'DELIVERY_AT_RISK:1',
          params: expect.objectContaining({
            daysLeft: 1,
            packed: 10,
            total: 50,
            deliveryDate: '30/10/2026',
          }) as unknown,
        }),
      );
    });

    it('đang mở cùng số ngày -> không phát lại, kể cả khi vừa đóng thêm thùng (không đặt lại "chưa đọc" mỗi 10 phút)', async () => {
      prisma.notification.findMany.mockResolvedValue([
        { entityId: '1', data: { daysLeft: 1, packed: 5 } },
      ]);
      await service.syncDeliveryAlerts(risky);
      expect(notifications.emit).not.toHaveBeenCalled();
      expect(notifications.resolve).not.toHaveBeenCalled();
    });

    it('sang ngày mới (số ngày đổi) -> phát lại 1 lần', async () => {
      prisma.notification.findMany.mockResolvedValue([
        { entityId: '1', data: { daysLeft: 2, packed: 10 } },
      ]);
      await service.syncDeliveryAlerts(risky);
      expect(notifications.emit).toHaveBeenCalledTimes(1);
    });

    it('hết nguy cơ / lệnh Kết thúc -> đóng; "Chưa biết" thì giữ', async () => {
      prisma.notification.findMany.mockResolvedValue([
        { entityId: '2', data: {} },
        { entityId: '9', data: {} },
      ]);
      await service.syncDeliveryAlerts(boardOf([row('2', [cell('HAN_GIAO', 'UNKNOWN', 1)])]));
      expect(notifications.resolve).toHaveBeenCalledTimes(1);
      expect(notifications.resolve).toHaveBeenCalledWith({
        entityType: 'PRODUCTION_INVOICE_ITEM',
        entityId: '9',
        types: ['DELIVERY_AT_RISK'],
      });
    });
  });

  describe('tin sáng vật tư sắp thiếu (03/12)', () => {
    describe('shortageDigest', () => {
      it('không có dòng thiếu -> null', () => {
        expect(DailyJobsService.shortageDigest(shortageOf([]))).toBeNull();
        expect(
          DailyJobsService.shortageDigest(
            shortageOf([shortRow({ firstShortDay: null, shortQty: 0 })]),
          ),
        ).toBeNull();
      });

      it('đếm dòng thiếu / dòng có hàng quá hạn; câu có quy cách, cây, quá hạn, mã lệnh', () => {
        const r = DailyJobsService.shortageDigest(
          shortageOf([
            shortRow({
              name: 'Sắt V',
              spec: '30x30',
              stockLengthMm: 6000,
              shortQty: 1234.5,
              overdueOrdered: 20,
              firstShortDay: '2026-11-05',
              unit: 'cây',
              lenhs: [lenhOf('L1', 5), lenhOf('L2', 0), lenhOf('L1', 3)],
            }),
            shortRow({ firstShortDay: null, shortQty: 0 }),
            shortRow({ name: 'Bìa', unit: 'tờ', shortQty: 3 }),
          ]),
        )!;
        expect(r).toMatchObject({ shortCount: 2, overdueOrderedCount: 1, horizonDays: 14 });
        expect(r.lines).toBe(
          'Sắt V 30x30 (cây 6000): thiếu 1.234,5 cây từ 05/11 (20 cây đã đặt, quá hạn nhập chưa về) · L1' +
            '; Bìa: thiếu 3 tờ từ 31/10.',
        );
      });

      it('tối đa 3 mã lệnh mỗi câu, dư thì " +N lệnh"', () => {
        const r = DailyJobsService.shortageDigest(
          shortageOf([shortRow({ lenhs: ['A', 'B', 'C', 'D', 'E'].map((c) => lenhOf(c, 1)) })]),
        )!;
        expect(r.lines).toBe('Sắt hộp: thiếu 10 kg từ 31/10 · A, B, C +2 lệnh.');
      });

      it('tối đa 5 câu, dư thì "; +N dòng khác"', () => {
        const rows = Array.from({ length: 7 }, (_, i) => shortRow({ name: `V${i + 1}` }));
        const r = DailyJobsService.shortageDigest(shortageOf(rows))!;
        expect(r.shortCount).toBe(7);
        expect(r.lines).toBe(
          [1, 2, 3, 4, 5].map((n) => `V${n}: thiếu 10 kg từ 31/10`).join('; ') + '; +2 dòng khác.',
        );
      });
    });

    describe('sendShortageDigestIfDue', () => {
      const emits = () =>
        notifications.emit.mock.calls.filter(
          (c: unknown[]) => c[0] === 'MORNING_SHORTAGE_DIGEST',
        ) as [string, { dedupeKey: string; entityId: string; params: Record<string, unknown> }][];
      const failedEmits = () =>
        notifications.emit.mock.calls.filter(
          (c: unknown[]) => c[0] === 'MORNING_SHORTAGE_DIGEST_FAILED',
        ) as [string, { dedupeKey: string; params: { reason: string } }][];

      it('trước 07:00 giờ VN: không làm gì', async () => {
        await service.sendShortageDigestIfDue(EARLY);
        expect(shortage.get).not.toHaveBeenCalled();
        expect(notifications.emit).not.toHaveBeenCalled();
        expect(notifications.resolve).not.toHaveBeenCalled();
      });

      it('lần đầu trong ngày: đóng tin cũ, tải 14 ngày, có dòng thiếu thì gửi đúng dedupeKey', async () => {
        shortage.get.mockResolvedValue(shortageOf([shortRow({ overdueOrdered: 4 })]));
        await service.sendShortageDigestIfDue(MORNING);
        expect(notifications.resolve).toHaveBeenCalledWith({
          entityType: 'MORNING_DIGEST',
          entityId: 'shortage',
          types: ['MORNING_SHORTAGE_DIGEST'],
        });
        expect(shortage.get).toHaveBeenCalledWith(14, MORNING);
        expect(emits()).toHaveLength(1);
        expect(emits()[0][1]).toMatchObject({
          entityId: 'shortage',
          dedupeKey: 'MORNING_SHORTAGE_DIGEST:2026-10-29',
          params: { shortCount: 1, overdueOrderedCount: 1, horizonDays: 14 },
        });
      });

      it('không có dòng thiếu: không gửi', async () => {
        await service.sendShortageDigestIfDue(MORNING);
        expect(shortage.get).toHaveBeenCalled();
        expect(emits()).toHaveLength(0);
      });

      it('đã có thông báo hôm nay trong DB: không gửi thêm', async () => {
        prisma.notification.findFirst.mockResolvedValue({ id: 'n1' });
        prisma.notification.findMany.mockResolvedValue([
          { dedupeKey: 'MORNING_SHORTAGE_DIGEST:2026-10-29' },
        ]);
        shortage.get.mockResolvedValue(shortageOf([shortRow()]));
        await service.sendShortageDigestIfDue(MORNING);
        expect(emits()).toHaveLength(0);
      });

      it('gọi lần 2 cùng ngày sau khi xong: không gọi nguồn nữa', async () => {
        shortage.get.mockResolvedValue(shortageOf([shortRow()]));
        await service.sendShortageDigestIfDue(MORNING);
        await service.sendShortageDigestIfDue(new Date(MORNING.getTime() + 3 * 3_600_000));
        expect(shortage.get).toHaveBeenCalledTimes(1);
        expect(emits()).toHaveLength(1);
      });

      it('nguồn lỗi: báo Admin, ném lại; trong 60 phút không chạy lại, sau 60 phút chạy lại', async () => {
        shortage.get.mockRejectedValue(new Error('db sập'));
        await expect(service.sendShortageDigestIfDue(MORNING)).rejects.toThrow('db sập');
        expect(failedEmits()).toHaveLength(1);
        expect(failedEmits()[0][1]).toMatchObject({
          dedupeKey: 'MORNING_SHORTAGE_DIGEST_FAILED:2026-10-29',
          params: { reason: 'db sập' },
        });

        shortage.get.mockClear();
        await service.sendShortageDigestIfDue(new Date(MORNING.getTime() + 30 * 60_000));
        expect(shortage.get).not.toHaveBeenCalled();

        shortage.get.mockResolvedValue(shortageOf([shortRow()]));
        await service.sendShortageDigestIfDue(new Date(MORNING.getTime() + 61 * 60_000));
        expect(shortage.get).toHaveBeenCalledTimes(1);
        expect(emits()).toHaveLength(1);
      });

      it('thành công: đóng thông báo lỗi còn mở', async () => {
        await service.sendShortageDigestIfDue(MORNING);
        expect(notifications.resolve).toHaveBeenCalledWith({
          entityType: 'MORNING_DIGEST',
          entityId: 'shortage-failed',
          types: ['MORNING_SHORTAGE_DIGEST_FAILED'],
        });
        expect(failedEmits()).toHaveLength(0);
      });
    });
  });
});
