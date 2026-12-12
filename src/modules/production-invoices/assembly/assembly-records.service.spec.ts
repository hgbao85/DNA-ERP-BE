import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../../common/constants/roles.constant';
import type { PrismaServiceType } from '../../../prisma/prisma.service';
import { AssemblyRecordsService } from './assembly-records.service';

jest.mock('../../../common/utils/floor-gate.util', () => ({
  assertItemNotCancelled: jest.fn().mockResolvedValue(undefined),
  assertPiHasActiveFloor: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../../common/utils/advisory-lock.util', () => ({
  lockBusinessKey: jest.fn().mockResolvedValue(undefined),
}));

/** Hàng gỗ/sofa (11/12/2026): thủ kho báo số bộ lắp ráp. */
describe('AssemblyRecordsService', () => {
  const keeper = { roles: [BUSINESS_ROLES.WAREHOUSE_STAFF], warehouseScope: 'thanh-pham' };
  const admin = { roles: [DEFAULT_ROLES.ADMIN], warehouseScope: null };
  const item = {
    id: 7n,
    productionInvoiceId: 3n,
    warehouseCode: 'thanh-pham',
    mfgProduct: { factoryCode: 'I38' },
    productionOrder: { quantity: 10, bomRevisionId: 55n },
  };

  let prisma: Record<string, Record<string, jest.Mock>> & { $transaction: jest.Mock };
  let service: AssemblyRecordsService;

  beforeEach(() => {
    prisma = {
      productionInvoiceItem: { findFirst: jest.fn().mockResolvedValue(item) },
      bomPiece: { findMany: jest.fn().mockResolvedValue([{ bomRevisionId: 55n, needsGo: true }]) },
      assemblyRecord: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { setsAssembled: 4 } }),
        create: jest.fn().mockResolvedValue({ id: 1n }),
        findMany: jest.fn().mockResolvedValue([]),
        groupBy: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      warehouse: { findUnique: jest.fn().mockResolvedValue({ name: 'Kho thành phẩm' }) },
      $transaction: jest.fn(),
    } as never;
    prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma));
    service = new AssemblyRecordsService(prisma as unknown as PrismaServiceType);
  });

  it('ghi 1 dòng khi còn trong số bộ của lệnh', async () => {
    await service.record('3', '7', { setsAssembled: 6 }, 'u1', keeper);
    expect(prisma.assemblyRecord.create).toHaveBeenCalledWith({
      data: { productionInvoiceItemId: 7n, setsAssembled: 6, note: null, reportedById: 'u1' },
    });
  });

  it('chặn vượt số bộ còn lại (đã lắp 4/10, báo 7)', async () => {
    await expect(service.record('3', '7', { setsAssembled: 7 }, 'u1', keeper)).rejects.toThrow(
      /còn 6/,
    );
    expect(prisma.assemblyRecord.create).not.toHaveBeenCalled();
  });

  it('SKU không có mảnh gỗ thì không có bước lắp ráp', async () => {
    prisma.bomPiece.findMany.mockResolvedValue([]);
    await expect(service.record('3', '7', { setsAssembled: 1 }, 'u1', admin)).rejects.toThrow(
      BadRequestException,
    );
  });

  it('SKU chưa có lệnh xưởng thì chưa báo được', async () => {
    prisma.productionInvoiceItem.findFirst.mockResolvedValue({ ...item, productionOrder: null });
    await expect(service.record('3', '7', { setsAssembled: 1 }, 'u1', admin)).rejects.toThrow(
      ConflictException,
    );
  });

  it('thủ kho khác kho bị chặn 403', async () => {
    await expect(
      service.record('3', '7', { setsAssembled: 1 }, 'u1', {
        roles: [BUSINESS_ROLES.WAREHOUSE_STAFF],
        warehouseScope: 'thanh-pham-2',
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('ngày báo bù sau hôm nay bị chặn', async () => {
    await expect(
      service.record('3', '7', { setsAssembled: 1, assembledOn: '2999-01-01' }, 'u1', keeper),
    ).rejects.toThrow(/sau hôm nay/);
  });

  it('huỷ dòng đã huỷ báo 409', async () => {
    prisma.assemblyRecord.findUnique.mockResolvedValue({
      id: 1n,
      cancelledAt: new Date(),
      productionInvoiceItem: { id: 7n, productionInvoiceId: 3n, warehouseCode: 'thanh-pham' },
    });
    await expect(service.cancel('1', { reason: 'báo nhầm' }, 'u1', keeper)).rejects.toThrow(
      ConflictException,
    );
  });

  it('getBatch: chỉ dòng có mảnh gỗ mới hasWood, cộng số đã lắp', async () => {
    prisma.productionInvoiceItem.findMany = jest.fn().mockResolvedValue([
      { id: 7n, productionOrder: { quantity: 10, bomRevisionId: 55n } },
      { id: 8n, productionOrder: { quantity: 5, bomRevisionId: 56n } },
    ]);
    prisma.assemblyRecord.groupBy.mockResolvedValue([
      { productionInvoiceItemId: 7n, _sum: { setsAssembled: 3 } },
    ]);
    const out = await service.getBatch(['7', '8']);
    expect(out['7']).toEqual({ itemId: '7', hasWood: true, orderQty: 10, assembledSets: 3 });
    expect(out['8'].hasWood).toBe(false);
  });
});
