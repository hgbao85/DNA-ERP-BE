import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { PrismaServiceType } from '../../prisma/prisma.service';
import type { MaterialYieldRecipeProductionService } from '../material-yield-recipes/material-yield-recipe-production.service';
import type { ProductionBatchesService } from '../production-batches/production-batches.service';
import { FloorEntryService } from './floor-entry.service';
import { FloorScanService } from './floor-scan.service';

/** Tra mã tem QR của máy ra máy + xưởng để mở nhanh màn Nhập sản lượng. */
describe('FloorEntryService - resolveByToken', () => {
  type Row = Record<string, unknown>;
  const users = new Map<string, Row>();
  const stations = new Map<string, Row>();
  let prisma: {
    user: { findUnique: jest.Mock };
    workstation: { findUnique: jest.Mock };
    warehouse: { findUnique: jest.Mock };
    workshop: { findFirst: jest.Mock };
  };
  let service: FloorEntryService;

  const account = (over: Row = {}): Row => ({
    statsStages: ['PHOI'],
    workshopId: null,
    workshop: null,
    roles: [{ role: { name: 'WAREHOUSE_STAFF' } }],
    ...over,
  });
  const station = (over: Row = {}): Row => ({
    id: 7n,
    name: 'Laser 1',
    stage: 'PHOI',
    kind: 'CUT',
    isActive: true,
    workshopId: 3n,
    qrToken: 'tok-cut',
    ...over,
  });

  beforeEach(() => {
    users.clear();
    stations.clear();
    users.set('phoi', account());
    users.set('han', account({ statsStages: ['HAN'] }));
    users.set('admin', account({ statsStages: [], roles: [{ role: { name: 'ADMIN' } }] }));
    users.set('phoi-x2', account({ workshopId: 2n, workshop: { name: 'Xưởng 2' } }));
    stations.set('tok-cut', station());
    stations.set('tok-off', station({ qrToken: 'tok-off', isActive: false }));
    stations.set('tok-tc', station({ qrToken: 'tok-tc', kind: 'TRANSFER_CHECK' }));
    stations.set('tok-pk', station({ qrToken: 'tok-pk', kind: 'PACKING' }));
    stations.set(
      'tok-steel',
      station({ qrToken: 'tok-steel', kind: 'STEEL_RECEIVE', name: 'Khu nhận sắt' }),
    );
    prisma = {
      user: {
        findUnique: jest.fn(({ where }: { where: { id: string } }) =>
          Promise.resolve(users.get(where.id) ?? null),
        ),
      },
      workstation: {
        findUnique: jest.fn(({ where }: { where: { qrToken: string } }) =>
          Promise.resolve(stations.get(where.qrToken) ?? null),
        ),
      },
      warehouse: { findUnique: jest.fn().mockResolvedValue({ workshopId: 1n }) },
      workshop: { findFirst: jest.fn().mockResolvedValue({ id: 1n }) },
    };
    service = new FloorEntryService(
      prisma as unknown as PrismaServiceType,
      {} as FloorScanService,
      {} as ProductionBatchesService,
      {} as MaterialYieldRecipeProductionService,
    );
  });

  it('mã đúng máy cắt -> 200 đủ trường', async () => {
    await expect(service.resolveByToken('phoi', 'tok-cut')).resolves.toEqual({
      workstationId: '7',
      workshopId: '3',
      stage: 'PHOI',
      kind: 'CUT',
      name: 'Laser 1',
    });
  });

  it('máy chưa gắn xưởng -> dùng xưởng mặc định', async () => {
    stations.set('tok-cut', station({ workshopId: null }));
    await expect(service.resolveByToken('phoi', 'tok-cut')).resolves.toMatchObject({
      workshopId: '1',
    });
  });

  it('Admin -> 200', async () => {
    await expect(service.resolveByToken('admin', 'tok-cut')).resolves.toMatchObject({
      workstationId: '7',
    });
  });

  it('mã sai / máy đã tắt -> 404 câu in lại tem', async () => {
    await expect(service.resolveByToken('phoi', 'khong-co')).rejects.toThrow(NotFoundException);
    await expect(service.resolveByToken('phoi', 'tok-off')).rejects.toThrow(
      'Mã QR không còn dùng - báo QLSX in lại tem',
    );
  });

  it('tem chuyền kiểm / đóng gói -> 400', async () => {
    for (const t of ['tok-tc', 'tok-pk']) {
      await expect(service.resolveByToken('phoi', t)).rejects.toThrow(BadRequestException);
    }
    await expect(service.resolveByToken('phoi', 'tok-tc')).rejects.toThrow(
      'Tem chuyền kiểm / đóng gói không dùng ở Nhập sản lượng - thủ kho nhập ở màn kho thành phẩm',
    );
  });

  it('tài khoản tổ Hàn quét tem Phôi -> 403', async () => {
    await expect(service.resolveByToken('han', 'tok-cut')).rejects.toThrow(ForbiddenException);
  });

  it('thống kê gắn xưởng khác quét máy xưởng này -> 403', async () => {
    await expect(service.resolveByToken('phoi-x2', 'tok-cut')).rejects.toThrow(ForbiddenException);
  });

  it('tem Khu nhận sắt: tổ Phôi -> 200 STEEL_RECEIVE, tổ Hàn -> 403', async () => {
    await expect(service.resolveByToken('phoi', 'tok-steel')).resolves.toMatchObject({
      kind: 'STEEL_RECEIVE',
      stage: 'PHOI',
    });
    await expect(service.resolveByToken('han', 'tok-steel')).rejects.toThrow(ForbiddenException);
  });
});
