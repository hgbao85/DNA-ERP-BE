import { BadRequestException } from '@nestjs/common';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { FloorFgOutputService } from './floor-fg-output.service';

/** "Sản lượng của tôi" của công nhân chuyền kiểm / đóng gói (09/12/2026). */
describe('FloorFgOutputService.myFgOutput', () => {
  let prisma: {
    transferCheckResult: { findMany: jest.Mock; aggregate: jest.Mock };
    packagingRecord: { findMany: jest.Mock; aggregate: jest.Mock };
  };
  let service: FloorFgOutputService;

  const item = { mfgProduct: { factoryCode: 'J55' }, productionInvoice: { code: 'PI-1' } };

  beforeEach(() => {
    prisma = {
      transferCheckResult: {
        findMany: jest.fn().mockResolvedValue([
          {
            checkedQty: 5,
            checkedAt: new Date('2026-12-08T03:00:00Z'),
            piece: { name: 'Khung trái' },
            checkedBy: { firstName: 'Lan', lastName: 'Trần' },
            productionInvoiceItem: item,
          },
        ]),
        aggregate: jest.fn().mockResolvedValue({ _sum: { checkedQty: 5 } }),
      },
      packagingRecord: {
        findMany: jest.fn().mockResolvedValue([
          {
            boxesPacked: 2,
            packedAt: new Date('2026-12-09T03:00:00Z'),
            packedBy: { firstName: 'Lan', lastName: 'Trần' },
            productionInvoiceItem: item,
          },
        ]),
        aggregate: jest.fn().mockResolvedValue({ _sum: { boxesPacked: 2 } }),
      },
    };
    service = new FloorFgOutputService(prisma as unknown as PrismaServiceType);
  });

  it('chỉ đọc dòng của chính người đăng nhập, trả dòng mới nhất trước + tổng theo đơn vị', async () => {
    const r = await service.myFgOutput('u1', '2026-12-01', '2026-12-09');
    const where = (prisma.transferCheckResult.findMany.mock.calls[0] as [{ where: object }])[0]
      .where;
    expect(where).toMatchObject({ workerId: 'u1' });
    expect(
      (prisma.packagingRecord.findMany.mock.calls[0] as [{ where: object }])[0].where,
    ).toMatchObject({ workerId: 'u1' });
    expect(r.rows.map((x) => x.kind)).toEqual(['PACKAGING', 'TRANSFER_CHECK']);
    expect(r.rows[0]).toMatchObject({
      piCode: 'PI-1',
      sku: 'J55',
      pieceName: null,
      qty: 2,
      enteredByName: 'Trần Lan',
    });
    expect(r.rows[1]).toMatchObject({ pieceName: 'Khung trái', qty: 5 });
    expect(r.totals).toEqual([
      { kind: 'TRANSFER_CHECK', unit: 'mảnh', qty: 5 },
      { kind: 'PACKAGING', unit: 'thùng', qty: 2 },
    ]);
  });

  it('tổng = 0 khi không có dòng', async () => {
    prisma.transferCheckResult.aggregate.mockResolvedValue({ _sum: { checkedQty: null } });
    prisma.packagingRecord.aggregate.mockResolvedValue({ _sum: { boxesPacked: null } });
    prisma.transferCheckResult.findMany.mockResolvedValue([]);
    prisma.packagingRecord.findMany.mockResolvedValue([]);
    const r = await service.myFgOutput('u1');
    expect(r.rows).toEqual([]);
    expect(r.totals.map((t) => t.qty)).toEqual([0, 0]);
  });

  it('khoảng 62 ngày thì được, 63 ngày thì 400 "Chỉ xem tối đa 62 ngày"', async () => {
    await expect(service.myFgOutput('u1', '2026-10-09', '2026-12-09')).resolves.toBeDefined();
    await expect(service.myFgOutput('u1', '2026-10-08', '2026-12-09')).rejects.toThrow(
      new BadRequestException('Chỉ xem tối đa 62 ngày'),
    );
  });

  it('ngày sai định dạng / đảo ngược thì 400', async () => {
    await expect(service.myFgOutput('u1', '2026-13-40', '2026-12-09')).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.myFgOutput('u1', '2026-12-09', '2026-12-01')).rejects.toThrow(
      BadRequestException,
    );
  });

  it('mặc định 7 ngày gần nhất (gồm hôm nay)', async () => {
    await service.myFgOutput('u1');
    const w = (
      prisma.packagingRecord.findMany.mock.calls[0] as [
        { where: { packedAt: { gte: Date; lt: Date } } },
      ]
    )[0].where.packedAt;
    expect(Math.round((w.lt.getTime() - w.gte.getTime()) / 86_400_000)).toBe(7);
  });
});
