import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { PrismaServiceType } from '../../prisma/prisma.service';
import type { MaterialYieldRecipeProductionService } from '../material-yield-recipes/material-yield-recipe-production.service';
import type { ProductionBatchesService } from '../production-batches/production-batches.service';
import { FloorEntryService, NOT_STATS_ACCOUNT_MESSAGE } from './floor-entry.service';
import { queueWorkshopIdOfPi } from './floor-queue-workshop.util';
import { FloorScanService } from './floor-scan.service';

jest.mock('./floor-queue-workshop.util', () => ({
  ...jest.requireActual<object>('./floor-queue-workshop.util'),
  queueWorkshopIdOfPi: jest.fn(),
}));

/** Thống kê nhận sắt trên web (thay tem "Khu nhận sắt"). */
describe('FloorEntryService - nhận sắt', () => {
  type Row = Record<string, unknown>;
  const users = new Map<string, Row>();
  let prisma: {
    user: { findUnique: jest.Mock };
    workshop: { findUnique: jest.Mock };
    steelIssue: { findUnique: jest.Mock };
  };
  let scan: { listSteelToReceive: jest.Mock; receiveSteelForWorkshop: jest.Mock };
  let service: FloorEntryService;

  const account = (over: Row = {}): Row => ({
    statsStages: ['PHOI'],
    workshopId: null,
    workshop: null,
    roles: [{ role: { name: 'WAREHOUSE_STAFF' } }],
    ...over,
  });

  beforeEach(() => {
    users.clear();
    users.set('tk', account());
    users.set('han', account({ statsStages: ['HAN'] }));
    users.set('admin', account({ statsStages: [], roles: [{ role: { name: 'ADMIN' } }] }));
    users.set('tk-x2', account({ workshopId: 2n, workshop: { name: 'Xưởng 2' } }));
    prisma = {
      user: {
        findUnique: jest.fn(({ where }: { where: { id: string } }) =>
          Promise.resolve(users.get(where.id) ?? null),
        ),
      },
      workshop: {
        findUnique: jest.fn().mockResolvedValue({ id: 3n, name: 'X', isActive: true }),
      },
      steelIssue: { findUnique: jest.fn() },
    };
    scan = {
      listSteelToReceive: jest.fn().mockResolvedValue([{ steelIssueId: '5' }]),
      receiveSteelForWorkshop: jest.fn().mockResolvedValue({ id: '5' }),
    };
    service = new FloorEntryService(
      prisma as unknown as PrismaServiceType,
      scan as unknown as FloorScanService,
      {} as ProductionBatchesService,
      {} as MaterialYieldRecipeProductionService,
    );
  });

  it('danh sách: tổ Phôi xem được, gọi đúng xưởng', async () => {
    await expect(service.listSteelToReceive('tk', { workshopId: '3' })).resolves.toEqual([
      { steelIssueId: '5' },
    ]);
    expect(scan.listSteelToReceive).toHaveBeenCalledWith(3n);
  });

  it('Admin được; tổ Hàn / thủ kho thường bị 403', async () => {
    await expect(service.listSteelToReceive('admin', { workshopId: '3' })).resolves.toBeDefined();
    await expect(service.listSteelToReceive('han', { workshopId: '3' })).rejects.toThrow(
      ForbiddenException,
    );
    users.set('kho', account({ statsStages: [] }));
    await expect(service.listSteelToReceive('kho', { workshopId: '3' })).rejects.toThrow(
      NOT_STATS_ACCOUNT_MESSAGE,
    );
  });

  it('tài khoản gắn xưởng khác -> 403, không gọi nhận', async () => {
    await expect(
      service.receiveSteel('tk-x2', '5', { workshopId: '3', receivedBarCount: 4 }),
    ).rejects.toThrow(ForbiddenException);
    expect(scan.receiveSteelForWorkshop).not.toHaveBeenCalled();
  });

  it('nhận: chuyển xưởng, người nhận và số cây xuống tầng quét', async () => {
    await service.receiveSteel('tk', '5', { workshopId: '3', receivedBarCount: 4 });
    expect(scan.receiveSteelForWorkshop).toHaveBeenCalledWith(3n, 'tk', '5', 4);
  });

  describe('FloorScanService.receiveSteelForWorkshop', () => {
    const steelIssues = { receive: jest.fn().mockResolvedValue({ ok: true }) };
    const real = Object.create(FloorScanService.prototype) as FloorScanService;
    beforeEach(() => {
      Object.assign(real, { prisma, steelIssues });
      steelIssues.receive.mockClear();
      prisma.steelIssue.findUnique.mockResolvedValue({ productionInvoiceId: 9n });
    });

    it('lô của xưởng khác -> 409 câu hợp đồng, không nhận', async () => {
      (queueWorkshopIdOfPi as jest.Mock).mockResolvedValue(4n);
      await expect(real.receiveSteelForWorkshop(3n, 'tk', '5', 2)).rejects.toThrow(
        new ConflictException('Lô sắt này của xưởng khác - chọn đúng xưởng hoặc báo thủ kho'),
      );
      expect(steelIssues.receive).not.toHaveBeenCalled();
    });

    it('đúng xưởng -> gọi SteelIssuesService.receive(id, userId, số cây)', async () => {
      (queueWorkshopIdOfPi as jest.Mock).mockResolvedValue(3n);
      await real.receiveSteelForWorkshop(3n, 'tk', '5', 2);
      expect(steelIssues.receive).toHaveBeenCalledWith('5', 'tk', 2);
    });
  });
});
