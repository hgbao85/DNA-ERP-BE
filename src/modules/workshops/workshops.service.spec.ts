import { WorkshopCapacityMode } from '../../generated/prisma/client';
import type { PrismaServiceType } from '../../prisma/prisma.service';
import { WorkshopsService } from './workshops.service';

describe('WorkshopsService', () => {
  let prisma: { workshop: { findMany: jest.Mock } };
  let service: WorkshopsService;

  beforeEach(() => {
    prisma = { workshop: { findMany: jest.fn() } };
    service = new WorkshopsService(prisma as unknown as PrismaServiceType);
  });

  it('chỉ lấy xưởng đang hoạt động, xếp sortOrder rồi id', async () => {
    prisma.workshop.findMany.mockResolvedValue([]);
    await service.findActive();
    expect(prisma.workshop.findMany).toHaveBeenCalledWith({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    });
  });

  it('đổi bigint thành chuỗi, giữ thứ tự DB trả và chỉ lộ đúng các trường khai báo', async () => {
    prisma.workshop.findMany.mockResolvedValue([
      {
        id: 1n,
        code: 'PHU_AN',
        name: 'Xưởng Phú An',
        capacityMode: WorkshopCapacityMode.CONT_PER_DAY,
        paintWorkshopId: null,
        sortOrder: 1,
        isActive: true,
        createdAt: new Date(),
      },
      {
        id: 2n,
        code: 'PHUOC_AN',
        name: 'Xưởng Phước An',
        capacityMode: WorkshopCapacityMode.DAYS_PER_CONT,
        paintWorkshopId: 1n,
        sortOrder: 2,
        isActive: true,
        updatedAt: new Date(),
      },
    ]);

    const r = await service.findActive();

    expect(r.map((w) => w.id)).toEqual(['1', '2']);
    expect(r[0].paintWorkshopId).toBeNull();
    expect(r[1].paintWorkshopId).toBe('1');
    expect(r[1].capacityMode).toBe(WorkshopCapacityMode.DAYS_PER_CONT);
    expect(Object.keys(r[0]).sort()).toEqual(
      [
        'capacityMode',
        'code',
        'id',
        'name',
        'paintWorkshopId',
        'sortOrder',
        'statsEntryChangedAt',
        'statsEntryChangedById',
        'statsEntryEnabled',
      ].sort(),
    );
    // dòng chưa có cột công tắc (dữ liệu cũ) = tắt
    expect(r[0].statsEntryEnabled).toBe(false);
  });
});

describe('WorkshopsService.setStatsEntry (gói 2)', () => {
  const row = (enabled: boolean) => ({
    id: 3n,
    code: 'PA',
    name: 'Xưởng Phú An',
    capacityMode: WorkshopCapacityMode.CONT_PER_DAY,
    paintWorkshopId: null,
    sortOrder: 1,
    isActive: true,
    statsEntryEnabled: enabled,
    statsEntryChangedAt: null,
    statsEntryChangedById: null,
  });
  let tx: {
    workshop: { findUnique: jest.Mock; update: jest.Mock };
    auditLog: { create: jest.Mock };
  };
  let service: WorkshopsService;

  beforeEach(() => {
    tx = {
      workshop: { findUnique: jest.fn(), update: jest.fn() },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = { $transaction: jest.fn((cb: (t: unknown) => unknown) => cb(tx)) };
    service = new WorkshopsService(prisma as unknown as PrismaServiceType);
  });

  it('bật: ghi cột công tắc + người / lúc đổi + 1 dòng nhật ký WORKSHOP_STATS_ENTRY_TOGGLE (cũ tắt, mới bật)', async () => {
    tx.workshop.findUnique.mockResolvedValue(row(false));
    tx.workshop.update.mockResolvedValue({
      ...row(true),
      statsEntryChangedAt: new Date(),
      statsEntryChangedById: 'admin-1',
    });

    const r = await service.setStatsEntry('3', true, 'admin-1');

    expect(tx.workshop.update).toHaveBeenCalledWith({
      where: { id: 3n },
      data: {
        statsEntryEnabled: true,
        statsEntryChangedAt: expect.any(Date) as Date,
        statsEntryChangedById: 'admin-1',
      },
    });
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'admin-1',
        tableName: 'Workshop',
        recordId: '3',
        oldValue: { action: 'WORKSHOP_STATS_ENTRY_TOGGLE', statsEntryEnabled: false },
        newValue: { action: 'WORKSHOP_STATS_ENTRY_TOGGLE', statsEntryEnabled: true },
      }) as object,
    });
    expect(r.statsEntryEnabled).toBe(true);
    expect(r.statsEntryChangedById).toBe('admin-1');
  });

  it('đặt lại đúng giá trị đang có: không ghi gì, không nhật ký', async () => {
    tx.workshop.findUnique.mockResolvedValue(row(true));
    const r = await service.setStatsEntry('3', true, 'admin-1');
    expect(tx.workshop.update).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(r.statsEntryEnabled).toBe(true);
  });

  it('09/12: tắt (enabled=false) -> 400, không đọc / ghi gì', async () => {
    await expect(service.setStatsEntry('3', false, 'admin-1')).rejects.toThrow(
      'Mọi xưởng đã chuyển sang thống kê nhập - không tắt được',
    );
    expect(tx.workshop.findUnique).not.toHaveBeenCalled();
    expect(tx.workshop.update).not.toHaveBeenCalled();
  });

  it('xưởng không có -> 404 tiếng Việt', async () => {
    tx.workshop.findUnique.mockResolvedValue(null);
    await expect(service.setStatsEntry('99', true, 'admin-1')).rejects.toThrow(
      'Không tìm thấy xưởng 99',
    );
  });
});
