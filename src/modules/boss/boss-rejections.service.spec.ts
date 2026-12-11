import { BadRequestException } from '@nestjs/common';
import type { PrismaServiceType } from '../../prisma/prisma.service';
import { BossRejectionsService } from './boss-rejections.service';

const newRow = (id: number, at: string, over: Record<string, unknown> = {}) => ({
  id: BigInt(id),
  kind: 'SKU',
  rejectedAt: new Date(at),
  reason: 'Sai màu',
  lenhDisplayCode: null,
  skusSnapshot: [
    { skuCode: 'MY-313', skuName: 'Bàn', quantity: null, poCode: 'PO-1', customerName: 'KH' },
  ],
  rejectedBy: { firstName: 'An', lastName: 'Nguyễn' },
  ...over,
});

describe('BossRejectionsService', () => {
  let prisma: {
    bossRejection: { findMany: jest.Mock; findFirst: jest.Mock };
    auditLog: { findMany: jest.Mock };
    user: { findMany: jest.Mock };
    planForm: { findMany: jest.Mock };
    productionInvoiceItem: { findMany: jest.Mock };
  };
  let service: BossRejectionsService;

  beforeEach(() => {
    prisma = {
      bossRejection: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      auditLog: { findMany: jest.fn().mockResolvedValue([]) },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      planForm: { findMany: jest.fn().mockResolvedValue([]) },
      productionInvoiceItem: { findMany: jest.fn().mockResolvedValue([]) },
    };
    service = new BossRejectionsService(prisma as unknown as PrismaServiceType);
  });

  describe('đầu vào (AC-7.10)', () => {
    it.each([
      [{ kind: 'ABC' }, 'Loại phải là SKU hoặc LENH'],
      [{}, 'Loại phải là SKU hoặc LENH'],
      [{ kind: 'SKU', from: '2026-13-40' }, 'Ngày không hợp lệ (dạng YYYY-MM-DD)'],
      [{ kind: 'SKU', to: 'hôm qua' }, 'Ngày không hợp lệ (dạng YYYY-MM-DD)'],
      [
        { kind: 'SKU', from: '2026-12-10', to: '2026-12-01' },
        'Ngày bắt đầu phải trước ngày kết thúc',
      ],
      [{ kind: 'SKU', cursor: '###' }, 'Trang tiếp không hợp lệ - tải lại danh sách'],
      [
        { kind: 'SKU', cursor: Buffer.from('{"s":"N","t":"x","i":"1"}').toString('base64url') },
        'Trang tiếp không hợp lệ - tải lại danh sách',
      ],
    ])('400 %j', async (query, message) => {
      const err = await service.list(query).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).message).toBe(message);
    });

    it('from = to là hợp lệ (1 ngày VN)', async () => {
      await service.list({ kind: 'SKU', from: '2026-12-10', to: '2026-12-10' });
      const where = (prisma.bossRejection.findMany.mock.calls[0] as [{ where: unknown }])[0].where;
      expect(JSON.stringify(where)).toContain('2026-12-09T17:00:00.000Z');
      expect(JSON.stringify(where)).toContain('2026-12-10T17:00:00.000Z');
    });
  });

  describe('nguồn mới (GHI_MOI)', () => {
    it('trả dòng mới nhất trước kèm tên người bấm, lý do, SKU', async () => {
      prisma.bossRejection.findMany.mockResolvedValue([newRow(2, '2026-12-10T02:15:00Z')]);

      const page = await service.list({ kind: 'SKU' });

      expect(page.rows).toEqual([
        {
          id: '2',
          kind: 'SKU',
          rejectedAt: '2026-12-10T02:15:00.000Z',
          reason: 'Sai màu',
          rejectedByName: 'An Nguyễn',
          lenhDisplayCode: null,
          skus: [
            {
              skuCode: 'MY-313',
              skuName: 'Bàn',
              quantity: null,
              poCode: 'PO-1',
              customerName: 'KH',
            },
          ],
          source: 'GHI_MOI',
        },
      ]);
      expect(prisma.bossRejection.findMany.mock.calls[0]).toEqual([
        expect.objectContaining({ orderBy: [{ rejectedAt: 'desc' }, { id: 'desc' }], take: 51 }),
      ]);
    });

    it('lý do toàn dấu cách -> null', async () => {
      prisma.bossRejection.findMany.mockResolvedValue([
        newRow(1, '2026-12-10T02:15:00Z', { reason: '   ' }),
      ]);
      expect((await service.list({ kind: 'SKU' })).rows[0].reason).toBeNull();
    });

    it('120 dòng: trang đầu 50 dòng + nextCursor; trang sau theo con trỏ', async () => {
      const rows = Array.from({ length: 51 }, (_, i) =>
        newRow(120 - i, new Date(Date.UTC(2026, 11, 10, 3, 0) - i * 60_000).toISOString()),
      );
      prisma.bossRejection.findMany.mockResolvedValueOnce(rows);

      const first = await service.list({ kind: 'SKU' });

      expect(first.rows).toHaveLength(50);
      expect(first.nextCursor).not.toBeNull();

      prisma.bossRejection.findMany.mockResolvedValueOnce([]);
      await service.list({ kind: 'SKU', cursor: first.nextCursor as string });
      const where = JSON.stringify(
        (prisma.bossRejection.findMany.mock.calls[1] as [{ where: unknown }])[0].where,
        (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v),
      );
      expect(where).toContain('"id":{"lt"');
    });
  });

  describe('nguồn cũ từ nhật ký (NHAT_KY, Q7 = a)', () => {
    const cutoff = new Date('2026-12-10T05:00:00Z');

    it('SKU: chỉ bản ghi trước mốc = dòng lịch sử mới đầu tiên; lệnh cũ không có mã', async () => {
      prisma.bossRejection.findFirst.mockResolvedValue({ rejectedAt: cutoff });
      prisma.auditLog.findMany.mockResolvedValue([
        {
          id: 'a1',
          userId: 'u1',
          recordId: '7',
          newValue: { event: 'sku.boss_rejected', note: ' Sai quy cách ' },
          createdAt: new Date('2026-12-01T03:00:00Z'),
        },
      ]);
      prisma.user.findMany.mockResolvedValue([{ id: 'u1', firstName: 'Bình', lastName: 'Lê' }]);
      prisma.planForm.findMany.mockResolvedValue([
        {
          id: 7n,
          customerName: null,
          mfgProduct: { factoryCode: 'J55', name: 'Ghế' },
          salesOrder: { orderCode: 'PO-9', customer: { name: 'Khách A' } },
        },
      ]);

      const page = await service.list({ kind: 'SKU' });

      const where = (
        prisma.auditLog.findMany.mock.calls[0] as [{ where: Record<string, unknown> }]
      )[0].where;
      expect(where.tableName).toBe('SkuHistory');
      expect(where.createdAt).toEqual({ lt: cutoff });
      expect(page.rows).toEqual([
        {
          id: 'NK-a1',
          kind: 'SKU',
          rejectedAt: '2026-12-01T03:00:00.000Z',
          reason: 'Sai quy cách',
          rejectedByName: 'Bình Lê',
          lenhDisplayCode: null,
          skus: [
            {
              skuCode: 'J55',
              skuName: 'Ghế',
              quantity: null,
              poCode: 'PO-9',
              customerName: 'Khách A',
            },
          ],
          source: 'NHAT_KY',
        },
      ]);
      expect(page.nextCursor).toBeNull();
    });

    it('lệnh: các dòng SKU cùng người + giờ + lý do gộp thành 1 lần từ chối, lệnh không có mã', async () => {
      const decidedAt = '2026-12-02T03:00:00.000Z';
      const log = (id: string, recordId: string) => ({
        id,
        userId: 'u1',
        recordId,
        newValue: {
          prodApprovalStatus: 'REJECTED',
          decidedAt,
          decidedById: 'u1',
          rejectReason: 'Hao cao',
        },
        createdAt: new Date('2026-12-02T03:00:01Z'),
      });
      prisma.auditLog.findMany.mockResolvedValue([log('a3', '3'), log('a2', '2'), log('a1', '1')]);
      prisma.user.findMany.mockResolvedValue([{ id: 'u1', firstName: 'Bình', lastName: 'Lê' }]);
      prisma.productionInvoiceItem.findMany.mockResolvedValue(
        [1n, 2n, 3n].map((id) => ({
          id,
          quantity: 10,
          mfgProduct: { factoryCode: `S${id}`, name: 'x' },
          salesOrder: null,
        })),
      );

      const page = await service.list({ kind: 'LENH' });

      expect(page.rows).toHaveLength(1);
      expect(page.rows[0]).toMatchObject({
        source: 'NHAT_KY',
        kind: 'LENH',
        lenhDisplayCode: null,
        reason: 'Hao cao',
        rejectedAt: decidedAt,
      });
      expect(page.rows[0].skus.map((s) => s.skuCode).sort()).toEqual(['S1', 'S2', 'S3']);
      const where = (
        prisma.auditLog.findMany.mock.calls[0] as [{ where: Record<string, unknown> }]
      )[0].where;
      expect(where.oldValue).toEqual({ path: ['prodApprovalStatus'], equals: 'WAITING_BOSS' });
      expect(where.newValue).toEqual({ path: ['prodApprovalStatus'], equals: 'REJECTED' });
    });

    it('nguồn mới đầy 1 trang: trang kế chuyển sang nguồn cũ (không trùng)', async () => {
      prisma.bossRejection.findMany.mockResolvedValue(
        Array.from({ length: 50 }, (_, i) => newRow(100 - i, '2026-12-10T06:00:00Z')),
      );
      prisma.bossRejection.findFirst.mockResolvedValue({ rejectedAt: cutoff });
      prisma.auditLog.findMany.mockResolvedValue([
        {
          id: 'a1',
          userId: null,
          recordId: '7',
          newValue: { event: 'sku.boss_rejected' },
          createdAt: new Date('2026-12-01T03:00:00Z'),
        },
      ]);

      const page = await service.list({ kind: 'SKU' });

      expect(page.rows).toHaveLength(50);
      expect(page.rows.every((r) => r.source === 'GHI_MOI')).toBe(true);
      expect(page.nextCursor).not.toBeNull();
      const cur = JSON.parse(Buffer.from(page.nextCursor as string, 'base64url').toString()) as {
        s: string;
      };
      expect(cur.s).toBe('O');

      const next = await service.list({ kind: 'SKU', cursor: page.nextCursor as string });
      expect(next.rows).toHaveLength(1);
      expect(next.rows[0].source).toBe('NHAT_KY');
      expect(next.nextCursor).toBeNull();
    });
  });
});
