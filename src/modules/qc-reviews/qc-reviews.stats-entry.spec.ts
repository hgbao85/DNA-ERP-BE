import { BUSINESS_ROLES } from '../../common/constants/roles.constant';
import type { PrismaServiceType } from '../../prisma/prisma.service';
import { QcReviewsService } from './qc-reviews.service';

/**
 * Gói 2 (08/12/2026): tin QC_FAILED ở xưởng bật "thống kê nhập sản lượng" - câu "thống kê nhập bù" + người nhận thêm tài khoản có
 * `statsStages` chứa tổ đó (gắn xưởng thì đúng xưởng; chưa gắn xưởng thì mọi xưởng).
 */
describe('QcReviewsService - tin QC_FAILED theo công tắc thống kê nhập (gói 2)', () => {
  interface Internals {
    notifyQcResult: (
      piCode: string,
      failedQty: number,
      senderRole: string,
      opts?: Record<string, unknown>,
    ) => Promise<void>;
    buildFailureText: (
      step: string,
      material: string | undefined,
      failed: { mm: string; qty: number; scrap?: number }[],
    ) => { detail: string; todo: string; statsTodo: string };
    withShortText: (
      failedQty: number,
      shortQty: number,
      unit: string,
      base?: Record<string, string>,
      notes?: string[],
    ) => Record<string, string>;
  }

  let prisma: {
    productionInvoiceItem: { findFirst: jest.Mock };
    workshop: { findUnique: jest.Mock };
    warehouse: { findUnique: jest.Mock };
    user: { findMany: jest.Mock };
  };
  let notifications: { emit: jest.Mock; resolveByDedupeKey: jest.Mock };
  let internals: Internals;
  /** xưởng 3 bật; xưởng 4 tắt, xưởng 3 sơn nhờ ở xưởng 5 (bật). */
  const enabled = new Map<bigint, boolean>([
    [3n, true],
    [4n, false],
    [5n, true],
  ]);
  const paintOf = new Map<bigint, bigint | null>([[3n, 5n]]);

  const params = () => (notifications.emit.mock.calls[0] as [string, { params: object }])[1].params;

  beforeEach(() => {
    prisma = {
      productionInvoiceItem: { findFirst: jest.fn().mockResolvedValue({ workshopId: 3n }) },
      workshop: {
        findUnique: jest.fn(
          ({ where, select }: { where: { id: bigint }; select: Record<string, boolean> }) =>
            Promise.resolve(
              select.paintWorkshopId
                ? { paintWorkshopId: paintOf.get(where.id) ?? null }
                : { statsEntryEnabled: enabled.get(where.id) ?? false },
            ),
        ),
      },
      warehouse: { findUnique: jest.fn().mockResolvedValue({ workshopId: 4n }) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 'tk1' }, { id: 'tk2' }]) },
    };
    notifications = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolveByDedupeKey: jest.fn().mockResolvedValue(undefined),
    };
    const svc = new QcReviewsService(
      prisma as unknown as PrismaServiceType,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      notifications as never,
      {} as never,
      {} as never,
      {} as never,
    );
    internals = svc as unknown as Internals;
  });

  it('xưởng bật: tin có statsEntry + statsUserIds, câu việc = statsTodo; tra thống kê đúng tổ, đúng xưởng hoặc chưa gắn xưởng', async () => {
    await internals.notifyQcResult('PI-1', 2, BUSINESS_ROLES.PHOI_STAFF, {
      todo: 'câu cũ',
      statsTodo: 'câu thống kê',
    });
    expect(params()).toMatchObject({
      piCode: 'PI-1',
      failedQty: 2,
      senderRole: BUSINESS_ROLES.PHOI_STAFF,
      todo: 'câu thống kê',
      statsEntry: true,
      statsUserIds: ['tk1', 'tk2'],
    });
    expect(prisma.user.findMany).toHaveBeenCalledWith({
      where: {
        isActive: true,
        deletedAt: null,
        statsStages: { has: 'PHOI' },
        OR: [{ workshopId: null }, { workshopId: 3n }],
      },
      select: { id: true },
    });
  });

  it('xưởng tắt: giữ nguyên tin cũ (todo cũ, không statsEntry / statsUserIds), không tra tài khoản thống kê', async () => {
    prisma.productionInvoiceItem.findFirst.mockResolvedValue({ workshopId: 4n });
    await internals.notifyQcResult('PI-1', 2, BUSINESS_ROLES.PHOI_STAFF, {
      todo: 'câu cũ',
      statsTodo: 'câu thống kê',
    });
    const p = params();
    expect(p).toMatchObject({ todo: 'câu cũ' });
    expect(p).not.toHaveProperty('statsEntry');
    expect(p).not.toHaveProperty('statsUserIds');
    expect(prisma.user.findMany).not.toHaveBeenCalled();
  });

  it('PI chưa có xưởng: lấy xưởng mặc định (kho phoi-son-han)', async () => {
    prisma.productionInvoiceItem.findFirst.mockResolvedValue(null);
    prisma.warehouse.findUnique.mockResolvedValue({ workshopId: 3n });
    await internals.notifyQcResult('PI-1', 1, BUSINESS_ROLES.HAN_STAFF, {});
    expect(params()).toMatchObject({ statsEntry: true });
    expect(prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ statsStages: { has: 'HAN' } }) as object,
      }),
    );
  });

  it('tổ Sơn: theo xưởng sơn nhờ (xưởng 3 sơn ở xưởng 5)', async () => {
    await internals.notifyQcResult('PI-1', 1, BUSINESS_ROLES.SON_STAFF, {});
    const where = (prisma.user.findMany.mock.calls[0] as [{ where: { OR: unknown[] } }])[0].where;
    expect(where.OR).toEqual([{ workshopId: null }, { workshopId: 5n }]);
  });

  it('lô Sơn có workshopId của đợt thì dùng thẳng, không tra PI', async () => {
    await internals.notifyQcResult('PI-1', 1, BUSINESS_ROLES.SON_STAFF, { workshopId: '3' });
    expect(prisma.productionInvoiceItem.findFirst).not.toHaveBeenCalled();
    expect(params()).toMatchObject({ statsEntry: true, workshopId: '3' });
  });

  it('chấm đạt (failedQty = 0) hoặc vai không phải tổ Phôi / Hàn / Sơn: không tra gì thêm', async () => {
    await internals.notifyQcResult('PI-1', 0, BUSINESS_ROLES.PHOI_STAFF, {});
    await internals.notifyQcResult('PI-1', 3, BUSINESS_ROLES.KCS_STAFF, {});
    expect(prisma.productionInvoiceItem.findFirst).not.toHaveBeenCalled();
    expect(prisma.user.findMany).not.toHaveBeenCalled();
  });

  it('lỗi tra cứu chỉ ghi log, tin vẫn phát như cũ', async () => {
    prisma.productionInvoiceItem.findFirst.mockRejectedValue(new Error('db chết'));
    await internals.notifyQcResult('PI-1', 2, BUSINESS_ROLES.PHOI_STAFF, { todo: 'câu cũ' });
    expect(notifications.emit).toHaveBeenCalledTimes(1);
    expect(params()).toMatchObject({ todo: 'câu cũ' });
    expect(params()).not.toHaveProperty('statsEntry');
  });

  describe('câu việc cần làm của Cắt / công đoạn phụ', () => {
    it('Cắt: statsTodo là "thống kê nhập cắt bù", todo cũ giữ "quét mã máy cắt"', () => {
      const r = internals.buildFailureText('CAT', 'Sắt phi 10', [{ mm: '500', qty: 2 }]);
      expect(r.todo).toContain('quét mã máy cắt báo cắt bù');
      expect(r.statsTodo).toBe(
        'Tổ cắt lại 2 đoạn 500mm rồi thống kê nhập cắt bù; KCS tự chấm đợt mới.',
      );
      expect(r.statsTodo).not.toMatch(/quét mã/);
    });

    it('công đoạn phụ: tách "Bỏ" / "Làm lại", đều là "thống kê nhập … bù"', () => {
      const r = internals.buildFailureText('UON', 'Sắt phi 10', [{ mm: '500', qty: 5, scrap: 2 }]);
      expect(r.statsTodo).toContain('Bỏ 2 đoạn 500mm');
      expect(r.statsTodo).toContain('thống kê nhập Uốn bù');
      expect(r.statsTodo).toContain('Làm lại 3 đoạn 500mm');
      expect(r.statsTodo).toContain('thống kê nhập bù (không cần cắt)');
      expect(r.statsTodo).not.toMatch(/quét mã|báo Uốn bù|báo bù/);
    });

    it('thêm câu thiếu: đuôi ghi chú nối vào cả todo lẫn statsTodo', () => {
      const base = internals.buildFailureText('CAT', undefined, [{ mm: '500', qty: 2 }]);
      const r = internals.withShortText(2, 1, 'đoạn', base, ['ghi chú']);
      expect(r.todo.endsWith(' ghi chú.')).toBe(true);
      expect(r.statsTodo.endsWith(' ghi chú.')).toBe(true);
    });
  });
});
