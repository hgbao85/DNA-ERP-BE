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

  const BLOCK_MSG =
    'Chuyền kiểm / đóng gói không ghi tên công nhân (chốt 09/12) - không bật nhập thay theo kho thành phẩm';

  it('BẬT kho thành phẩm (đang tắt hay đang bật): 400 câu chốt 09/12, không ghi gì', async () => {
    for (const statsEntryEnabled of [false, true]) {
      prisma.warehouse.findUnique.mockResolvedValue({ ...base, statsEntryEnabled });
      const p = service.setStatsEntry('5', true, 'admin-1');
      await expect(p).rejects.toThrow(BadRequestException);
      await expect(p).rejects.toThrow(BLOCK_MSG);
    }
    expect(prisma.warehouse.update).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('TẮT kho đang bật: ghi người + giờ đổi và AuditLog', async () => {
    prisma.warehouse.findUnique.mockResolvedValue({ ...base, statsEntryEnabled: true });
    prisma.warehouse.update.mockResolvedValue({ ...base, statsEntryEnabled: false });

    const res = await service.setStatsEntry('5', false, 'admin-1');

    expect(prisma.warehouse.update).toHaveBeenCalledWith({
      where: { id: 5n },
      data: {
        statsEntryEnabled: false,
        statsEntryChangedAt: expect.any(Date) as unknown,
        statsEntryChangedById: 'admin-1',
      },
    });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'admin-1',
        tableName: 'Warehouse',
        recordId: '5',
        oldValue: { action: WAREHOUSE_STATS_ENTRY_TOGGLE, statsEntryEnabled: true },
        newValue: { action: WAREHOUSE_STATS_ENTRY_TOGGLE, statsEntryEnabled: false },
      }) as unknown,
    });
    expect(res.statsEntryEnabled).toBe(false);
  });

  it('TẮT kho đang tắt rồi: không ghi gì', async () => {
    prisma.warehouse.findUnique.mockResolvedValue(base);
    const res = await service.setStatsEntry('5', false, 'admin-1');
    expect(prisma.warehouse.update).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
    expect(res.statsEntryEnabled).toBe(false);
  });

  it('kho không phải thành phẩm: 400 câu tiếng Việt (kiểm trước chặn bật)', async () => {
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
