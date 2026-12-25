import type { PrismaServiceType } from '../../prisma/prisma.service';
import type { MaterialsDueRow } from '../materials-due/materials-due.types';
import type { MilestoneRow } from '../milestone-board/milestone-board.service';
import { BossOverviewService } from './boss-overview.service';

const NOW = new Date('2026-12-10T01:00:00Z');

const handanRow = (
  piId: string,
  displayCode: string,
  skuCode: string,
  status: 'LATE' | 'DUE_SOON' | 'DONE' | 'UNKNOWN' | 'NO_DEADLINE' | 'ON_TRACK',
  daysLeft: number | null,
): MilestoneRow =>
  ({
    itemId: `${piId}-${skuCode}`,
    piId,
    displayCode,
    skuCode,
    milestones: [
      {
        key: 'HAN_GIAO',
        status,
        daysLeft,
        deadline: daysLeft === null ? null : `2026-12-${String(10 + daysLeft).padStart(2, '0')}`,
      },
    ],
  }) as unknown as MilestoneRow;

const dueRow = (over: Partial<MaterialsDueRow>): MaterialsDueRow =>
  ({
    materialName: 'Dây D',
    unit: 'm',
    remainingQty: 5,
    lenhCode: 'LSX-1',
    deadline: '2026-12-10',
    daysLeft: 0,
    state: 'DEADLINE_TODAY',
    purchaseStatus: 'NEW',
    ...over,
  }) as MaterialsDueRow;

describe('BossOverviewService', () => {
  let prisma: {
    planForm: { count: jest.Mock };
    productionInvoiceItem: { count: jest.Mock; groupBy: jest.Mock };
    deadlineChangeBatch: { count: jest.Mock };
    productionOrderCancelRequest: { count: jest.Mock };
  };
  let board: { getBoard: jest.Mock };
  let due: { listAllRows: jest.Mock };
  let service: BossOverviewService;

  beforeEach(() => {
    prisma = {
      planForm: { count: jest.fn().mockResolvedValue(2) },
      productionInvoiceItem: {
        count: jest.fn().mockResolvedValue(4),
        groupBy: jest
          .fn()
          .mockResolvedValue([{ productionInvoiceId: 1n }, { productionInvoiceId: 2n }]),
      },
      deadlineChangeBatch: { count: jest.fn().mockResolvedValue(1) },
      productionOrderCancelRequest: { count: jest.fn().mockResolvedValue(0) },
    };
    board = { getBoard: jest.fn().mockResolvedValue({ rows: [] }) };
    due = { listAllRows: jest.fn().mockResolvedValue({ rows: [], today: '2026-12-10' }) };
    service = new BossOverviewService(
      prisma as unknown as PrismaServiceType,
      board as never,
      due as never,
    );
  });

  it('việc chờ duyệt: 2 SKU + 2 lệnh (4 SKU) + 1 đổi mốc + 0 huỷ = tổng 7 (khớp badge)', async () => {
    const o = await service.getOverview(NOW);

    expect(o.pendingApprovals).toEqual({
      skuNew: 2,
      productionOrders: { lenh: 2, sku: 4 },
      deadlineChange: 1,
      orderCancel: 0,
      total: 7,
    });
    expect(prisma.planForm.count).toHaveBeenCalledWith({
      where: { status: 'WAITING_BOSS_APPROVAL' },
    });
    expect(prisma.productionInvoiceItem.count).toHaveBeenCalledWith({
      where: { prodApprovalStatus: 'WAITING_BOSS' },
    });
    expect(o.errors).toEqual([]);
  });

  it('lệnh trễ / sắp trễ: đếm theo LỆNH, trạng thái xấu nhất, trễ trước; UNKNOWN đếm riêng', () => {
    const d = BossOverviewService.summarizeDelivery([
      handanRow('A', 'LSX-A', 'A1', 'LATE', -1),
      handanRow('B', 'LSX-B', 'B1', 'DUE_SOON', 2),
      handanRow('C', 'LSX-C', 'C1', 'ON_TRACK', 3),
      handanRow('D', 'LSX-D', 'D1', 'DONE', -1),
      handanRow('E', 'LSX-E', 'E1', 'NO_DEADLINE', null),
      handanRow('F', 'LSX-F', 'F1', 'LATE', -3),
      handanRow('F', 'LSX-F', 'F2', 'DUE_SOON', 1),
      handanRow('G', 'LSX-G', 'G1', 'UNKNOWN', null),
    ]);

    expect(d.late).toBe(2);
    expect(d.dueSoon).toBe(1);
    expect(d.unknown).toBe(1);
    expect(d.rows.map((r) => r.displayCode)).toEqual(['LSX-F', 'LSX-A', 'LSX-B']);
    const f = d.rows[0];
    expect(f.status).toBe('LATE');
    expect(f.daysLeft).toBe(-3);
    expect(f.skuCodes.sort()).toEqual(['F1', 'F2']);
  });

  it('tối đa 20 dòng nhưng số đếm vẫn đủ', () => {
    const rows = Array.from({ length: 25 }, (_, i) =>
      handanRow(`P${i}`, `LSX-${i}`, `S${i}`, 'LATE', -1),
    );
    const d = BossOverviewService.summarizeDelivery(rows);
    expect(d.late).toBe(25);
    expect(d.rows).toHaveLength(20);
  });

  it('vật tư tới hạn: chỉ OVERDUE + DEADLINE_TODAY, quá hạn trước; còn 3 ngày không tính; ordered theo PURCHASING', () => {
    const m = BossOverviewService.summarizeMaterialsDue([
      dueRow({ materialName: 'Hôm nay', state: 'DEADLINE_TODAY', daysLeft: 0 }),
      dueRow({
        materialName: 'Quá hạn',
        state: 'OVERDUE',
        daysLeft: -2,
        purchaseStatus: 'PURCHASING',
      }),
      dueRow({ materialName: 'Còn 3 ngày', state: 'IN_WINDOW', daysLeft: 3 }),
    ]);

    expect(m.overdue).toBe(1);
    expect(m.deadlineToday).toBe(1);
    expect(m.rows.map((r) => r.materialName)).toEqual(['Quá hạn', 'Hôm nay']);
    expect(m.rows[0].ordered).toBe(true);
    expect(m.rows[1].ordered).toBe(false);
  });

  it('gọi lại trong 60 giây không tính lại Bảng mốc / vật tư nhưng việc chờ duyệt vẫn đọc lại', async () => {
    await service.getOverview(NOW);
    await service.getOverview(new Date(NOW.getTime() + 30_000));

    expect(board.getBoard).toHaveBeenCalledTimes(1);
    expect(due.listAllRows).toHaveBeenCalledTimes(1);
    expect(prisma.planForm.count).toHaveBeenCalledTimes(2);

    await service.getOverview(new Date(NOW.getTime() + 61_000));
    expect(board.getBoard).toHaveBeenCalledTimes(2);
  });

  it('Bảng mốc lỗi: delivery = null + câu lỗi; 2 phần còn lại vẫn đúng', async () => {
    board.getBoard.mockRejectedValue(new Error('nguồn lỗi'));
    due.listAllRows.mockResolvedValue({ rows: [dueRow({})], today: '2026-12-10' });

    const o = await service.getOverview(NOW);

    expect(o.delivery).toBeNull();
    expect(o.errors).toEqual(['Chưa lấy được lệnh trễ / sắp trễ hạn giao']);
    expect(o.pendingApprovals.total).toBe(7);
    expect(o.materialsDue?.deadlineToday).toBe(1);
  });

  it('2 lần gọi cùng lúc khi cache còn trống: Bảng mốc / vật tư chỉ tính 1 lần (chờ chung, rà màn 23/12)', async () => {
    let releaseBoard!: (v: { rows: [] }) => void;
    let releaseDue!: (v: { rows: []; today: string }) => void;
    board.getBoard.mockReturnValue(new Promise((r) => (releaseBoard = r)));
    due.listAllRows.mockReturnValue(new Promise((r) => (releaseDue = r)));

    const first = service.getOverview(NOW);
    const second = service.getOverview(new Date(NOW.getTime() + 300));
    releaseBoard({ rows: [] });
    releaseDue({ rows: [], today: '2026-12-10' });
    const [a, b] = await Promise.all([first, second]);

    expect(board.getBoard).toHaveBeenCalledTimes(1);
    expect(due.listAllRows).toHaveBeenCalledTimes(1);
    expect(a.delivery).toEqual(b.delivery);
    expect(a.materialsDue).toEqual(b.materialsDue);
    // Việc chờ duyệt vẫn đọc sống cho từng lần gọi.
    expect(prisma.planForm.count).toHaveBeenCalledTimes(2);
  });

  it('lần tính đang chờ chung bị lỗi: cả 2 lần gọi nhận null, lần sau tính lại', async () => {
    let failBoard!: (e: Error) => void;
    board.getBoard
      .mockReturnValueOnce(new Promise((_, rej) => (failBoard = rej)))
      .mockResolvedValue({ rows: [] });

    const first = service.getOverview(NOW);
    const second = service.getOverview(NOW);
    failBoard(new Error('lỗi tạm'));
    const [a, b] = await Promise.all([first, second]);

    expect(board.getBoard).toHaveBeenCalledTimes(1);
    expect(a.delivery).toBeNull();
    expect(b.delivery).toBeNull();
    expect((await service.getOverview(NOW)).delivery).not.toBeNull();
    expect(board.getBoard).toHaveBeenCalledTimes(2);
  });

  it('lỗi không được nhớ vào cache: lần sau thử lại', async () => {
    board.getBoard.mockRejectedValueOnce(new Error('lỗi tạm')).mockResolvedValue({ rows: [] });

    expect((await service.getOverview(NOW)).delivery).toBeNull();
    expect((await service.getOverview(new Date(NOW.getTime() + 1000))).delivery).toEqual({
      late: 0,
      dueSoon: 0,
      unknown: 0,
      rows: [],
    });
  });
});
