import { CutPlanSource, ProductionInvoiceStatus } from '../../../generated/prisma/client';
import type { PrismaServiceType } from '../../../prisma/prisma.service';
import type { NotificationsService } from '../../notifications/notifications.service';
import type { RealtimeService } from '../../../realtime/realtime.service';
import type { CutPlanSources } from './cut-plan-source.util';
import { CutReimportService } from './cut-reimport.service';

const IMPORT_WORKSHOP = 7n;
const SOLVER_WORKSHOP = 8n;
const SOURCES = {
  of: (id) => (id === IMPORT_WORKSHOP ? CutPlanSource.IMPORT : CutPlanSource.SOLVER),
} as CutPlanSources;

type Row = {
  id: bigint;
  status: ProductionInvoiceStatus;
  cutReimportReason: string | null;
  cutReimportAt: Date;
  _count: { steelIssues: number };
  items: { workshopId: bigint }[];
};

const row = (id: number, over: Partial<Row> = {}): Row => ({
  id: BigInt(id),
  status: ProductionInvoiceStatus.PRODUCING,
  cutReimportReason: 'Định mức vừa đổi',
  cutReimportAt: new Date('2026-12-26T01:00:00Z'),
  _count: { steelIssues: 0 },
  items: [{ workshopId: IMPORT_WORKSHOP }],
  ...over,
});

function setup(rows: Row[] = []) {
  const prisma = {
    productionInvoice: {
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findMany: jest.fn(({ select }: { select: Record<string, unknown> }) =>
        Promise.resolve(
          'cutReimportAt' in select ? rows : rows.map((r) => ({ id: r.id, code: `PI-${r.id}` })),
        ),
      ),
    },
    // Hai truy vấn: mã LSX (chưa có) và xưởng của lệnh.
    productionInvoiceItem: {
      findMany: jest.fn(({ select }: { select: Record<string, unknown> }) =>
        Promise.resolve('workshopId' in select ? [{ workshopId: 7n }] : []),
      ),
    },
    user: { findMany: jest.fn().mockResolvedValue([{ id: 'thong-ke' }]) },
    cuttingProposal: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
  const $transaction = (fn: (tx: unknown) => Promise<unknown>) => fn(prisma);
  const notifications = {
    emit: jest.fn().mockResolvedValue(undefined),
    resolve: jest.fn().mockResolvedValue(undefined),
    resolveByDedupeKey: jest.fn().mockResolvedValue(undefined),
  };
  const realtime = { publishEntityChanged: jest.fn() };
  const service = new CutReimportService(
    { ...prisma, $transaction } as unknown as PrismaServiceType,
    notifications as unknown as NotificationsService,
    realtime as unknown as RealtimeService,
  );
  return { prisma, notifications, realtime, service };
}

const clearedIds = ({ productionInvoice }: ReturnType<typeof setup>['prisma']) =>
  (productionInvoice.updateMany.mock.calls as [{ where: { id: bigint } }][]).map(
    ([arg]) => arg.where.id,
  );

describe('CutReimportService', () => {
  it('đánh dấu lệnh và báo thống kê Phôi của đúng xưởng', async () => {
    const { prisma, notifications, service } = setup();
    await service.mark(5n, 'Vừa huỷ mã hàng X');
    expect(prisma.productionInvoice.update).toHaveBeenCalledWith({
      where: { id: 5n },
      data: { cutReimportReason: 'Vừa huỷ mã hàng X', cutReimportAt: expect.any(Date) as Date },
    });
    // Tin giục thủ kho xuất sắt đang theo bảng cũ.
    expect(notifications.resolveByDedupeKey).toHaveBeenCalledWith(
      'CUT_PULL_STEEL_TO_ISSUE',
      'cut-pull-steel:5',
    );
    const where = (prisma.user.findMany.mock.calls[0] as [{ where: { OR: unknown } }])[0].where;
    expect(where.OR).toEqual([{ workshopId: null }, { workshopId: { in: [7n] } }]);
    expect(notifications.emit).toHaveBeenCalledWith(
      'CUT_REIMPORT_NEEDED',
      expect.objectContaining({
        entityId: '5',
        params: expect.objectContaining({ statsUserIds: ['thong-ke'] }) as unknown,
      }),
    );
  });

  it.each<[string, (s: CutReimportService) => Promise<void>]>([
    ['đánh dấu', (s) => s.mark(5n, 'Định mức vừa đổi')],
    ['lệnh có bảng cắt mới', (s) => s.settle(5n, new Date())],
    ['lệnh đã xuất sắt / huỷ / xong', (s) => s.closeFinished(5n)],
  ])('%s thì màn Lệnh sản xuất đang mở tự hiện / bỏ nhãn', async (_label, run) => {
    const { notifications, realtime, service } = setup();
    // Báo tin hỏng cũng không được làm màn hình đứng ở nhãn cũ.
    notifications.emit.mockRejectedValue(new Error('mất kết nối'));
    notifications.resolve.mockRejectedValue(new Error('mất kết nối'));
    await run(service);
    expect(realtime.publishEntityChanged.mock.calls).toEqual([
      [{ entity: 'PRODUCTION_INVOICE', entityId: 5n, action: 'UPDATED' }],
    ]);
  });

  it('báo tin lỗi thì dấu vẫn còn, không ném lỗi', async () => {
    const { notifications, service } = setup();
    notifications.emit.mockRejectedValueOnce(new Error('mất kết nối'));
    await expect(service.mark(5n, 'Định mức vừa đổi')).resolves.toBeUndefined();
  });

  it('ghi dấu lỗi thì ném ra để nơi gọi biết', async () => {
    const { prisma, service } = setup();
    prisma.productionInvoice.update.mockRejectedValueOnce(new Error('mất kết nối'));
    await expect(service.mark(5n, 'Định mức vừa đổi')).rejects.toThrow('mất kết nối');
  });

  it('chỉ trả lệnh còn nhập được; lệnh đã xuất sắt / xong / huỷ thì bỏ dấu và đóng tin', async () => {
    const { prisma, notifications, service } = setup([
      row(1),
      row(2, { _count: { steelIssues: 1 } }),
      row(3, { status: ProductionInvoiceStatus.CANCELLED }),
      row(4, { status: ProductionInvoiceStatus.DONE }),
    ]);
    const open = await service.listOpen(SOURCES, null);
    expect(open.map((o) => o.productionInvoiceId)).toEqual([1n]);
    expect(clearedIds(prisma)).toEqual([2n, 3n, 4n]);
    expect(notifications.resolve).toHaveBeenCalledTimes(3);
  });

  it('xưởng đã về ERP tự tính (hoặc lệnh chưa có xưởng): không còn trong danh sách, dấu vẫn giữ', async () => {
    const { prisma, service } = setup([
      row(1),
      row(2, { items: [{ workshopId: SOLVER_WORKSHOP }] }),
      row(3, { items: [] }),
    ]);
    const open = await service.listOpen(SOURCES, null);
    expect(open.map((o) => o.productionInvoiceId)).toEqual([1n]);
    expect(clearedIds(prisma)).toEqual([]);
  });

  it('lệnh đã xuất sắt ở xưởng ERP tự tính vẫn được bỏ dấu', async () => {
    const { prisma, service } = setup([
      row(2, { items: [{ workshopId: SOLVER_WORKSHOP }], _count: { steelIssues: 1 } }),
    ]);
    await expect(service.listOpen(SOURCES, null)).resolves.toEqual([]);
    expect(clearedIds(prisma)).toEqual([2n]);
  });

  it('xưởng của lệnh là xưởng của dòng SKU đầu tiên đã gắn xưởng', async () => {
    const { prisma, service } = setup();
    await service.listOpen(SOURCES, null);
    expect(prisma.productionInvoice.findMany.mock.calls[0][0].select.items).toEqual({
      where: { workshopId: { not: null } },
      orderBy: { id: 'asc' },
      take: 1,
      select: { workshopId: true },
    });
  });

  it('lệnh đã xuất sắt / huỷ / xong: bỏ luôn bảng nhập lại chưa duyệt được', async () => {
    const { prisma, notifications, service } = setup();
    await service.closeFinished(5n);
    expect(clearedIds(prisma)).toEqual([5n]);
    expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith({
      where: {
        source: 'IMPORT',
        status: 'DRAFT',
        items: { none: {} },
        OR: [
          { productionInvoiceId: 5n },
          { productionOrder: { productionInvoiceItem: { productionInvoiceId: 5n } } },
        ],
      },
      data: { status: 'SUPERSEDED' },
    });
    expect(notifications.resolve).toHaveBeenCalledTimes(1);
  });

  const plan = (status: string, productionOrderId: bigint | null = null) => ({
    status,
    productionOrderId,
  });
  it.each([
    ['không còn bảng nháp nào', [plan('APPROVED')], true],
    ['nháp còn lại ở phần đã có bảng đang dùng', [plan('APPROVED', 1n), plan('DRAFT', 1n)], true],
    ['SKU khác chưa có bảng nào dùng được', [plan('APPROVED', 1n), plan('DRAFT', 2n)], false],
  ])('đóng tin khi dọn dấu - %s', async (_n, plans, closesFailed) => {
    const { prisma, notifications, service } = setup();
    prisma.cuttingProposal.findMany.mockResolvedValue(plans);
    await service.closeFinished(5n);
    expect(notifications.resolve.mock.calls).toEqual([
      [
        {
          entityType: 'PRODUCTION_INVOICE',
          entityId: '5',
          types: [
            'CUT_REIMPORT_NEEDED',
            ...(closesFailed ? ['PRESOLVED_CUTTING_APPROVE_FAILED'] : []),
          ],
        },
      ],
    ]);
  });

  it('bỏ dấu theo giờ đánh dấu: lệnh vừa bị đánh dấu lại thì giữ dấu mới', async () => {
    const { prisma, service } = setup();
    const at = new Date('2026-12-26T08:00:00Z');
    prisma.productionInvoice.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(service.clear(prisma as never, 5n, at)).resolves.toBe(false);
    expect(prisma.productionInvoice.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 5n, cutReimportAt: at } }),
    );
  });

  it('xong việc nhập lại: bỏ đúng dấu đã đọc và đóng tin; lệnh vừa bị đánh dấu lại thì giữ cả tin', async () => {
    const { prisma, notifications, service } = setup();
    const at = new Date('2026-12-26T08:00:00Z');
    await service.settle(5n, at);
    expect(prisma.productionInvoice.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 5n, cutReimportAt: at } }),
    );
    expect(notifications.resolve).toHaveBeenCalledTimes(1);

    prisma.productionInvoice.updateMany.mockResolvedValueOnce({ count: 0 });
    await service.settle(5n, at);
    expect(notifications.resolve).toHaveBeenCalledTimes(1);
  });

  it('bỏ dấu lỗi thì không ném: bảng cắt đã duyệt rồi, dấu còn hiện ở màn', async () => {
    const { prisma, notifications, service } = setup();
    prisma.productionInvoice.updateMany.mockRejectedValueOnce(new Error('mất kết nối'));
    await expect(service.settle(5n, new Date())).resolves.toBeUndefined();
    expect(notifications.resolve).not.toHaveBeenCalled();
  });

  it('tài khoản gắn xưởng chỉ đọc lệnh của xưởng đó', async () => {
    const { prisma, service } = setup();
    await service.listOpen(SOURCES, IMPORT_WORKSHOP);
    const [arg] = prisma.productionInvoice.findMany.mock.calls[0] as unknown as [
      { where: { items?: unknown } },
    ];
    expect(arg.where.items).toEqual({ some: { workshopId: IMPORT_WORKSHOP } });
  });
});
