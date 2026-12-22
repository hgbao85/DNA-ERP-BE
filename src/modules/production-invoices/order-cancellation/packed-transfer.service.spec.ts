import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { PackedTransferService } from './packed-transfer.service';
import { sumPackedInTransit } from './packed-transfer.util';

/** Phiếu chuyển hàng đã đóng gói giữa 2 kho thành phẩm (22/12/2026). */
describe('PackedTransferService', () => {
  const PHOTO = ['https://res.cloudinary.com/x/phieu.jpg'];
  function setup(
    o: {
      row?: Record<string, unknown> | null;
      soFar?: number;
      orderStatus?: string;
      afterLock?: Record<string, unknown>;
    } = {},
  ) {
    const row =
      o.row === null
        ? null
        : {
            id: 5n,
            kind: 'PACKED',
            slipCode: 'CK-PA.TP1-001',
            receiveStatus: 'PENDING',
            fromWarehouseCode: 'thanh-pham',
            toWarehouseCode: 'thanh-pham-2',
            sourceItemId: 105n,
            targetItemId: 106n,
            qty: 4,
            sentQty: 4,
            createdById: 'khsx',
            ...o.row,
          };
    const tx = {
      $executeRaw: jest.fn(),
      cancelledGoodsTransfer: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce(row)
          .mockResolvedValue(o.afterLock ? { ...row, ...o.afterLock } : row),
        update: jest.fn(),
      },
      productionOrder: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ quantity: 10, status: o.orderStatus ?? 'RELEASED' }),
      },
      packagingRecord: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { boxesPacked: o.soFar ?? 0 } }),
        create: jest.fn(),
      },
    };
    const prisma = {
      $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
      productionOrder: { findFirst: jest.fn().mockResolvedValue({ id: 70n }) },
    };
    const realtime = { publishEntityChanged: jest.fn() };
    const notifications = { emit: jest.fn(), resolve: jest.fn() };
    const svc = new PackedTransferService(
      prisma as never,
      realtime as never,
      notifications as never,
    );
    jest.spyOn(svc, 'listPending').mockResolvedValue([]);
    jest.spyOn(svc, 'findOne').mockResolvedValue({ id: '5', slipCode: 'CK-PA.TP1-001' } as never);
    return { svc, tx, realtime, notifications };
  }
  const recv = (receivedQty: number, reason?: string, signedSlipUrls = PHOTO) => ({
    receivedQty,
    reason,
    signedSlipUrls,
  });

  it('nhận đủ: cộng đóng gói cho dòng nhận đúng 1 lần, đóng thông báo, không báo thiếu', async () => {
    const { svc, tx, notifications, realtime } = setup();
    await svc.receive('tk2', '5', recv(4), 'thanh-pham-2');
    expect(tx.packagingRecord.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        productionInvoiceItemId: 106n,
        boxesPacked: 4,
        transferId: 5n,
      }) as unknown,
    });
    expect(tx.cancelledGoodsTransfer.update).toHaveBeenCalledWith({
      where: { id: 5n },
      data: expect.objectContaining({
        qty: 4,
        receiveStatus: 'RECEIVED',
        closeReason: null,
      }) as unknown,
    });
    expect(notifications.resolve).toHaveBeenCalledTimes(1);
    expect(notifications.emit).not.toHaveBeenCalled();
    expect(realtime.publishEntityChanged).toHaveBeenCalledTimes(1);
  });

  it('nhận thiếu: qty hạ về số thực nhận (phần thiếu về kho giao), bắt buộc lý do, báo người lập', async () => {
    await expect(setup().svc.receive('tk2', '5', recv(3), 'thanh-pham-2')).rejects.toThrow(
      'phải ghi lý do',
    );
    const { svc, tx, notifications } = setup();
    await svc.receive('tk2', '5', recv(3, 'móp 1 thùng'), 'thanh-pham-2');
    expect(tx.cancelledGoodsTransfer.update).toHaveBeenCalledWith({
      where: { id: 5n },
      data: expect.objectContaining({
        qty: 3,
        receiveStatus: 'RECEIVED',
        closeReason: 'móp 1 thùng',
      }) as unknown,
    });
    expect(notifications.emit).toHaveBeenCalledWith(
      'PACKED_TRANSFER_SHORT',
      expect.objectContaining({
        params: expect.objectContaining({ receivedQty: 3, qty: 4, createdById: 'khsx' }) as unknown,
      }),
    );
  });

  it('không nhận bộ nào: phiếu huỷ, không cần ảnh, không ghi đóng gói', async () => {
    const { svc, tx } = setup();
    await svc.receive('tk2', '5', recv(0, 'sai màu', []), 'thanh-pham-2');
    expect(tx.packagingRecord.create).not.toHaveBeenCalled();
    expect(tx.cancelledGoodsTransfer.update).toHaveBeenCalledWith({
      where: { id: 5n },
      data: expect.objectContaining({ qty: 0, receiveStatus: 'CANCELLED' }) as unknown,
    });
  });

  it('chặn: thiếu ảnh, vượt số phiếu, sai kho (kể cả kho giao), phiếu không phải hàng đóng gói', async () => {
    await expect(setup().svc.receive('t', '5', recv(4, undefined, []), null)).rejects.toThrow(
      'ảnh phiếu',
    );
    await expect(setup().svc.receive('t', '5', recv(5), null)).rejects.toThrow('không được vượt');
    await expect(setup().svc.receive('t', '5', recv(4), 'thanh-pham')).rejects.toThrow(
      ForbiddenException,
    );
    await expect(
      setup({ row: { kind: 'WOVEN', slipCode: null } }).svc.receive('t', '5', recv(4), null),
    ).rejects.toThrow(NotFoundException);
  });

  it('2 người bấm cùng lúc: đọc lại sau khoá thấy đã nhận / đã huỷ -> 409', async () => {
    const { svc, tx } = setup({ afterLock: { receiveStatus: 'RECEIVED' } });
    await expect(svc.receive('t', '5', recv(4), null)).rejects.toThrow('đã nhận rồi');
    expect(tx.packagingRecord.create).not.toHaveBeenCalled();
    await expect(
      setup({ afterLock: { receiveStatus: 'CANCELLED' } }).svc.cancel('k', '5', 'x'),
    ).rejects.toThrow('đã huỷ rồi');
  });

  it('dòng nhận không được vượt số lượng lệnh; lệnh nhận đã huỷ thì vẫn nhận (thành hàng SKU huỷ ở kho này)', async () => {
    await expect(setup({ soFar: 8 }).svc.receive('t', '5', recv(4), null)).rejects.toThrow(
      ConflictException,
    );
    const { svc, tx } = setup({ soFar: 8, orderStatus: 'CANCELLED' });
    await svc.receive('t', '5', recv(4), null);
    expect(tx.packagingRecord.create).toHaveBeenCalledTimes(1);
  });

  it('KHSX huỷ phiếu: qty 0, giữ dòng và số phiếu, đóng thông báo', async () => {
    const { svc, tx, notifications } = setup();
    await svc.cancel('k', '5', ' đổi ý ');
    expect(tx.cancelledGoodsTransfer.update).toHaveBeenCalledWith({
      where: { id: 5n },
      data: { qty: 0, receiveStatus: 'CANCELLED', closeReason: 'đổi ý' },
    });
    expect(notifications.resolve).toHaveBeenCalledTimes(1);
  });

  it('sumPackedInTransit chỉ đếm hàng đóng gói đang chờ nhận', async () => {
    const aggregate = jest.fn().mockResolvedValue({ _sum: { qty: null } });
    expect(await sumPackedInTransit({ cancelledGoodsTransfer: { aggregate } } as never, 1n)).toBe(
      0,
    );
    expect(aggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { targetItemId: 1n, kind: 'PACKED', receiveStatus: 'PENDING' },
      }),
    );
  });
});
