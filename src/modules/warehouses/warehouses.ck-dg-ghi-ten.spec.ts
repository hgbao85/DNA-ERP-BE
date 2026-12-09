import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { WAREHOUSE_STATS_ENTRY_TOGGLE, WarehousesService } from './warehouses.service';

describe('WarehousesService.setStatsEntry (CK / ĐG ghi tên, 09/12/2026)', () => {
  let service: WarehousesService;
  let prisma: {
    warehouse: { findUnique: jest.Mock; update: jest.Mock };
    auditLog: { create: jest.Mock };
    $transaction: jest.Mock;
  };

  const base = {
    id: 5n,
    code: 'thanh-pham-2',
    name: 'Kho TP 2',
    isVirtual: false,
    note: null,
    isActive: true,
    kind: 'THANH_PHAM',
    workshopId: null,
    statsEntryEnabled: false,
    statsEntryChangedAt: null,
  };

  beforeEach(() => {
    prisma = {
      warehouse: { findUnique: jest.fn(), update: jest.fn() },
      auditLog: { create: jest.fn() },
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma))),
    };
    service = new WarehousesService(prisma as unknown as PrismaServiceType);
  });

  it('bật kho thành phẩm: ghi người + giờ đổi và AuditLog', async () => {
    prisma.warehouse.findUnique.mockResolvedValue(base);
    prisma.warehouse.update.mockResolvedValue({ ...base, statsEntryEnabled: true });

    const res = await service.setStatsEntry('5', true, 'admin-1');

    expect(prisma.warehouse.update).toHaveBeenCalledWith({
      where: { id: 5n },
      data: {
        statsEntryEnabled: true,
        statsEntryChangedAt: expect.any(Date) as unknown,
        statsEntryChangedById: 'admin-1',
      },
    });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'admin-1',
        tableName: 'Warehouse',
        recordId: '5',
        oldValue: { action: WAREHOUSE_STATS_ENTRY_TOGGLE, statsEntryEnabled: false },
        newValue: { action: WAREHOUSE_STATS_ENTRY_TOGGLE, statsEntryEnabled: true },
      }) as unknown,
    });
    expect(res.statsEntryEnabled).toBe(true);
  });

  it('đặt lại đúng giá trị đang có: không ghi gì', async () => {
    prisma.warehouse.findUnique.mockResolvedValue({ ...base, statsEntryEnabled: true });
    const res = await service.setStatsEntry('5', true, 'admin-1');
    expect(prisma.warehouse.update).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
    expect(res.statsEntryEnabled).toBe(true);
  });

  it('kho không phải thành phẩm: 400 câu tiếng Việt', async () => {
    prisma.warehouse.findUnique.mockResolvedValue({ ...base, kind: 'PHOI' });
    await expect(service.setStatsEntry('5', true, 'admin-1')).rejects.toThrow(
      'Chỉ kho thành phẩm có công tắc nhập thay công nhân',
    );
    await expect(service.setStatsEntry('5', true, 'admin-1')).rejects.toThrow(BadRequestException);
    expect(prisma.warehouse.update).not.toHaveBeenCalled();
  });

  it('kho không tồn tại: 404', async () => {
    prisma.warehouse.findUnique.mockResolvedValue(null);
    await expect(service.setStatsEntry('9', true, 'admin-1')).rejects.toThrow(NotFoundException);
  });
});
