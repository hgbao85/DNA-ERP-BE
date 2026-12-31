import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { BookingStatus } from '../../generated/prisma/client';
import { BookingShipmentsService } from './booking-shipments.service';

jest.mock('../../common/utils/advisory-lock.util', () => ({
  lockBusinessKey: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../common/utils/audit-event.util', () => ({
  auditEvent: jest.fn().mockResolvedValue(undefined),
}));

describe('BookingShipmentsService - kho thành phẩm xuất hàng theo booking (Đợt 10b)', () => {
  const line = (id: bigint, qty: number, shippedQty = 0, soi = 500n, pii = 900n) => ({
    id,
    qty,
    shippedQty,
    salesOrderItemId: soi,
    productionInvoiceItemId: pii,
    productionInvoiceItem: { mfgProduct: { factoryCode: `SKU-${id}` } },
  });
  const booking = (over: Record<string, unknown> = {}) => ({
    id: 1n,
    bookingNo: 'BK-1',
    status: BookingStatus.CONFIRMED,
    warehouseCode: 'thanh-pham',
    createdById: 'sales-1',
    customer: { name: 'MEIYING' },
    lines: [line(11n, 100), line(12n, 50, 0, 501n, 901n)],
    ...over,
  });

  let prisma: {
    booking: { findUnique: jest.Mock; update: jest.Mock; findMany: jest.Mock };
    user: { findMany: jest.Mock };
    warehouse: { findUnique: jest.Mock };
    bookingLine: { update: jest.Mock; groupBy: jest.Mock };
    productionInvoiceItem: { findMany: jest.Mock };
    salesOrderItem: { findMany: jest.Mock };
    packagingRecord: { groupBy: jest.Mock };
    reservedSlipCode: { updateMany: jest.Mock; findUnique: jest.Mock };
    $queryRaw: jest.Mock;
    $executeRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let bookings: { findAll: jest.Mock; findOne: jest.Mock };
  let notifications: { emit: jest.Mock; resolve: jest.Mock };
  let realtime: { publishEntityChanged: jest.Mock };
  let service: BookingShipmentsService;

  beforeEach(() => {
    prisma = {
      booking: {
        findUnique: jest.fn(({ where }: { where: { id?: bigint; shipKey?: string } }) =>
          Promise.resolve(where.shipKey ? null : booking()),
        ),
        update: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      warehouse: {
        findUnique: jest.fn(({ where }: { where: { code: string } }) =>
          Promise.resolve({
            name: where.code === 'thanh-pham' ? 'Kho Thành phẩm' : 'Kho Thành phẩm 2',
          }),
        ),
      },
      bookingLine: { update: jest.fn(), groupBy: jest.fn().mockResolvedValue([]) },
      productionInvoiceItem: { findMany: jest.fn().mockResolvedValue([]) },
      salesOrderItem: { findMany: jest.fn().mockResolvedValue([{ salesOrderId: 70n }]) },
      packagingRecord: {
        groupBy: jest.fn().mockResolvedValue([
          { productionInvoiceItemId: 900n, _sum: { boxesPacked: 120 } },
          { productionInvoiceItemId: 901n, _sum: { boxesPacked: 30 } },
        ]),
      },
      reservedSlipCode: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue(null),
      },
      $queryRaw: jest.fn().mockResolvedValue([
        { id: 500n, totalQty: 200, shippedQty: 0 },
        { id: 501n, totalQty: 50, shippedQty: 0 },
      ]),
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation((cb: (tx: unknown) => unknown) => cb(prisma));
    bookings = {
      findAll: jest.fn().mockResolvedValue([
        { id: '1', warehouseCode: 'thanh-pham' },
        { id: '2', warehouseCode: 'thanh-pham-2' },
      ]),
      findOne: jest.fn().mockResolvedValue({ id: '1', status: BookingStatus.SHIPPED }),
    };
    notifications = { emit: jest.fn(), resolve: jest.fn() };
    realtime = { publishEntityChanged: jest.fn() };
    service = new BookingShipmentsService(
      prisma as never,
      bookings as never,
      notifications as never,
      realtime as never,
      { get: jest.fn() } as never,
    );
  });

  const dto = (lines: { lineId: string; qty: number }[]) => ({
    slipCode: 'XK-261109-001',
    signedSlipUrls: ['https://x/phieu.jpg'],
    lines,
  });

  it('thủ kho chỉ thấy booking đã xác nhận của kho mình; tổng kho thấy hết', async () => {
    expect(await service.listToShip('thanh-pham')).toEqual([
      { id: '1', warehouseCode: 'thanh-pham' },
    ]);
    expect(await service.listToShip(null)).toHaveLength(2);
    expect(bookings.findAll).toHaveBeenCalledWith({ status: BookingStatus.CONFIRMED });
  });

  describe('V15: liệt kê phiếu booking đã xuất', () => {
    const shippedRow = (over: Record<string, unknown> = {}) => ({
      id: 7n,
      bookingNo: 'BK-7',
      warehouseCode: 'thanh-pham',
      shipSlipCode: 'XK-261109-007',
      shipSlipUrls: ['https://x/a.jpg'],
      shippedAt: new Date('2026-12-05T03:00:00Z'),
      shippedById: 'u1',
      customer: { name: 'MEIYING' },
      lines: [{ shippedQty: 30 }, { shippedQty: 12 }],
      ...over,
    });

    it('chỉ SHIPPED có số phiếu, scope kho lọc theo warehouseCode, sắp shippedAt giảm dần, limit mặc định 20', async () => {
      prisma.booking.findMany.mockResolvedValue([shippedRow()]);
      prisma.user.findMany.mockResolvedValue([{ id: 'u1', firstName: 'An', lastName: 'Nguyen' }]);

      const result = await service.listShipped('thanh-pham');

      expect(prisma.booking.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            status: BookingStatus.SHIPPED,
            shipSlipCode: { not: null },
            warehouseCode: 'thanh-pham',
          },
          orderBy: { shippedAt: 'desc' },
          take: 20,
        }),
      );
      expect(result).toEqual([
        {
          id: '7',
          bookingNo: 'BK-7',
          customerName: 'MEIYING',
          warehouseCode: 'thanh-pham',
          shipSlipCode: 'XK-261109-007',
          shipSlipUrls: ['https://x/a.jpg'],
          shippedAt: '2026-12-05T03:00:00.000Z',
          shippedByName: 'Nguyen An',
          totalQty: 42,
        },
      ]);
    });

    it('scope null: không lọc kho; limit truyền vào được dùng; người xuất không còn thì shippedByName null', async () => {
      prisma.booking.findMany.mockResolvedValue([shippedRow()]);

      const result = await service.listShipped(null, 5);

      expect(prisma.booking.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { status: BookingStatus.SHIPPED, shipSlipCode: { not: null } },
          take: 5,
        }),
      );
      expect(result[0].shippedByName).toBeNull();
    });
  });

  it('xác nhận xuất: cộng đã xuất dòng booking + dòng đơn, dùng số phiếu XK, booking SHIPPED, báo Sales + đóng việc chờ kho', async () => {
    await service.ship(
      '1',
      dto([
        { lineId: '11', qty: 100 },
        { lineId: '12', qty: 30 },
      ]),
      'kho-tp',
      'thanh-pham',
      'k1',
    );

    expect(prisma.bookingLine.update).toHaveBeenCalledWith({
      where: { id: 11n },
      data: { shippedQty: { increment: 100 } },
    });
    expect(prisma.bookingLine.update).toHaveBeenCalledWith({
      where: { id: 12n },
      data: { shippedQty: { increment: 30 } },
    });
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
    const [slipArg] = prisma.reservedSlipCode.updateMany.mock.calls[0] as [
      { where: Record<string, unknown>; data: { usedAt: unknown } },
    ];
    // KH2 19/11: số phải do chính người xuất in (giữ)
    expect(slipArg.where).toEqual({
      code: 'XK-261109-001',
      kind: 'XK',
      usedAt: null,
      createdById: 'kho-tp',
    });
    expect(slipArg.data.usedAt).toBeInstanceOf(Date);
    const [upd] = prisma.booking.update.mock.calls[0] as [{ data: Record<string, unknown> }];
    expect(upd.data).toMatchObject({
      status: BookingStatus.SHIPPED,
      shippedById: 'kho-tp',
      shipSlipCode: 'XK-261109-001',
      shipSlipUrls: ['https://x/phieu.jpg'],
      shipKey: 'k1',
    });
    expect(notifications.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ entityType: 'BOOKING', entityId: '1' }),
    );
    const [type, opts] = notifications.emit.mock.calls[0] as [
      string,
      { params: Record<string, unknown> },
    ];
    expect(type).toBe('BOOKING_SHIPPED');
    expect(opts.params).toMatchObject({ shippedQty: 130, bookedQty: 150, createdById: 'sales-1' });
    expect(realtime.publishEntityChanged).toHaveBeenCalledWith(
      expect.objectContaining({ entity: 'SALES_ORDER', entityId: '70' }),
    );
  });

  it('bấm lại cùng Idempotency-Key -> trả booking đã xuất, không ghi lần 2', async () => {
    prisma.booking.findUnique.mockImplementation(({ where }: { where: { shipKey?: string } }) =>
      Promise.resolve(where.shipKey ? { id: 1n } : booking()),
    );
    await service.ship('1', dto([{ lineId: '11', qty: 10 }]), 'kho-tp', 'thanh-pham', 'k1');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(bookings.findOne).toHaveBeenCalledWith('1');
  });

  it('thủ kho kho khác -> 403; booking chưa xác nhận / đã xuất -> 409', async () => {
    const call = service.ship('1', dto([{ lineId: '11', qty: 10 }]), 'u', 'thanh-pham-2', 'k1');
    await expect(call).rejects.toThrow(ForbiddenException);
    await expect(call).rejects.toThrow(
      "gom hàng ở kho 'Kho Thành phẩm', bạn phụ trách kho 'Kho Thành phẩm 2'",
    );
    prisma.booking.findUnique.mockImplementation(({ where }: { where: { shipKey?: string } }) =>
      Promise.resolve(where.shipKey ? null : booking({ status: BookingStatus.DRAFT })),
    );
    await expect(
      service.ship('1', dto([{ lineId: '11', qty: 10 }]), 'u', null, 'k2'),
    ).rejects.toThrow(ConflictException);
    prisma.booking.findUnique.mockImplementation(({ where }: { where: { shipKey?: string } }) =>
      Promise.resolve(where.shipKey ? null : booking({ status: BookingStatus.SHIPPED })),
    );
    await expect(
      service.ship('1', dto([{ lineId: '11', qty: 10 }]), 'u', null, 'k3'),
    ).rejects.toThrow(ConflictException);
    expect(prisma.bookingLine.update).not.toHaveBeenCalled();
  });

  it('không xuất vượt số còn của booking, không vượt hàng đã đóng gói chưa xuất', async () => {
    await expect(
      service.ship('1', dto([{ lineId: '12', qty: 51 }]), 'u', null, 'k1'),
    ).rejects.toThrow(BadRequestException);
    // dòng 12: đóng gói 30 bộ, chưa xuất -> xuất 40 bị chặn
    await expect(
      service.ship('1', dto([{ lineId: '12', qty: 40 }]), 'u', null, 'k2'),
    ).rejects.toThrow(/chỉ còn 30 bộ đã đóng gói/);
    expect(prisma.bookingLine.update).not.toHaveBeenCalled();
  });

  describe('dòng đơn tách ra hai lệnh (60 + 40)', () => {
    const packed = (a: number, b: number) =>
      prisma.packagingRecord.groupBy.mockResolvedValue([
        { productionInvoiceItemId: 900n, _sum: { boxesPacked: a } },
        { productionInvoiceItemId: 901n, _sum: { boxesPacked: b } },
      ]);
    const useLines = (lines: ReturnType<typeof line>[]) =>
      prisma.booking.findUnique.mockImplementation(({ where }: { where: { shipKey?: string } }) =>
        Promise.resolve(where.shipKey ? null : booking({ lines })),
      );
    const orderShipped = (shippedQty: number) =>
      prisma.$queryRaw.mockResolvedValue([{ id: 500n, totalQty: 100, shippedQty }]);
    const A = line(11n, 60, 0, 500n, 900n);
    const B = line(12n, 40, 0, 500n, 901n);

    it('lệnh trước xuất hết 60 thì lệnh sau vẫn xuất được 40', async () => {
      useLines([B]);
      packed(60, 40);
      orderShipped(60);
      prisma.bookingLine.groupBy.mockResolvedValue([
        { salesOrderItemId: 500n, productionInvoiceItemId: 900n, _sum: { shippedQty: 60 } },
      ]);
      await service.ship('1', dto([{ lineId: '12', qty: 40 }]), 'u', null, 'k1');
      expect(prisma.bookingLine.update).toHaveBeenCalledWith({
        where: { id: 12n },
        data: { shippedQty: { increment: 40 } },
      });
    });

    it('hai lệnh trong cùng một booking xuất được cả hai', async () => {
      useLines([A, B]);
      packed(60, 40);
      orderShipped(0);
      await service.ship(
        '1',
        dto([
          { lineId: '11', qty: 60 },
          { lineId: '12', qty: 40 },
        ]),
        'u',
        null,
        'k1',
      );
      expect(prisma.bookingLine.update).toHaveBeenCalledTimes(2);
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    });

    it('lệnh này thiếu thì không lấy hàng của lệnh kia', async () => {
      useLines([A, B]);
      packed(60, 25);
      orderShipped(0);
      await expect(
        service.ship('1', dto([{ lineId: '12', qty: 26 }]), 'u', null, 'k1'),
      ).rejects.toThrow(/chỉ còn 25 bộ đã đóng gói chưa xuất - không xuất được 26 bộ/);
      expect(prisma.bookingLine.update).not.toHaveBeenCalled();
    });

    it('từng xuất 30 bộ ngoài booking: trừ vào lệnh trước, cả booking chỉ xuất thêm được 70', async () => {
      useLines([A, B]);
      packed(60, 40);
      orderShipped(30);
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        { id: 900n, salesOrderItemId: 500n },
        { id: 901n, salesOrderItemId: 500n },
      ]);
      const ship = (a: number, key: string) =>
        service.ship(
          '1',
          dto([
            { lineId: '11', qty: a },
            { lineId: '12', qty: 40 },
          ]),
          'u',
          null,
          key,
        );
      await expect(ship(31, 'k1')).rejects.toThrow(/chỉ còn 30 bộ/);
      await ship(30, 'k2');
      expect(prisma.bookingLine.update).toHaveBeenCalledTimes(2);
    });
  });

  it('thiếu ảnh phiếu / số phiếu không hợp lệ / không nhập số nào -> chặn', async () => {
    await expect(
      service.ship(
        '1',
        { ...dto([{ lineId: '11', qty: 1 }]), signedSlipUrls: [' '] },
        'u',
        null,
        'k1',
      ),
    ).rejects.toThrow(/ảnh phiếu/);
    prisma.reservedSlipCode.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      service.ship('1', dto([{ lineId: '11', qty: 1 }]), 'u', null, 'k2'),
    ).rejects.toThrow(/Số phiếu/);
    await expect(
      service.ship('1', dto([{ lineId: '11', qty: 0 }]), 'u', null, 'k3'),
    ).rejects.toThrow(/ít nhất 1 dòng/);
  });

  it('KH2 19/11: số phiếu XK do thủ kho khác in (giữ) -> chặn, báo rõ "do người khác in"', async () => {
    prisma.reservedSlipCode.updateMany.mockResolvedValue({ count: 0 });
    prisma.reservedSlipCode.findUnique.mockResolvedValue({
      kind: 'XK',
      usedAt: null,
      createdById: 'kho-khac',
    });
    await expect(
      service.ship('1', dto([{ lineId: '11', qty: 1 }]), 'u', null, 'k4'),
    ).rejects.toThrow(/do người khác in/);
    expect(prisma.bookingLine.update).not.toHaveBeenCalled();
  });
});
