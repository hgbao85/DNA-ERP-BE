import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  ProductionOrderFloorStage,
  TransferCheckDefectHandling,
} from '../../generated/prisma/client';
import type { PrismaServiceType } from '../../prisma/prisma.service';
import type { NotificationsService } from '../notifications/notifications.service';
import type { ProductionInvoicesService } from '../production-invoices/production-invoices.service';
import { KcsCkDefectsService } from './kcs-ck-defects.service';

/** Gói 1 đổi cách làm (08/12/2026): KCS chuyền kiểm ghi mảnh lỗi ở màn riêng (1a/2a/3a + bắt buộc ảnh + KCS tự huỷ dòng nhầm). */
describe('KcsCkDefectsService', () => {
  let prisma: Record<string, Record<string, jest.Mock>> & {
    $transaction: jest.Mock;
    $executeRaw: jest.Mock;
  };
  let pis: { listTransferCheckPiecesBatch: jest.Mock };
  let notifications: { emit: jest.Mock; resolveByDedupeKey: jest.Mock };
  let service: KcsCkDefectsService;

  const piece = (over: Record<string, unknown> = {}) => ({
    pieceId: '7',
    pieceName: 'Khung lưng',
    isWoven: true,
    totalQty: 10,
    readyQty: 6,
    checkedQty: 2,
    kcsDefectQty: 0,
    defectCount: 0,
    ...over,
  });
  const dto = (over: Record<string, unknown> = {}) => ({
    productionInvoiceItemId: '70',
    pieceId: '7',
    frameQty: 1,
    weaveQty: 1,
    bothQty: 0,
    handling: TransferCheckDefectHandling.REWORK,
    defectReasonId: '3',
    photoUrls: ['https://res.cloudinary.com/x/image/upload/v1/a.jpg'],
    ...over,
  });

  beforeEach(() => {
    prisma = {
      productionInvoiceItem: {
        findUnique: jest.fn().mockResolvedValue({
          id: 70n,
          productionInvoiceId: 9n,
          lsxCode: 'MY-313',
          mfgProduct: { factoryCode: 'GHE-1' },
          productionOrder: { bomRevisionId: 5n },
        }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ cancelledAt: null }),
      },
      productionOrder: {
        findFirst: jest.fn().mockResolvedValue({ id: 1n }),
        findMany: jest.fn(),
      },
      bomPiece: {
        findUnique: jest.fn().mockResolvedValue({ isWoven: true, piece: { name: 'Khung lưng' } }),
      },
      defectReason: { findUnique: jest.fn().mockResolvedValue({ id: 3n, label: 'Trầy sơn' }) },
      transferCheckKcsDefect: {
        create: jest.fn().mockResolvedValue({ id: 100n }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      $executeRaw: jest.fn(),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma))),
    } as never;
    pis = { listTransferCheckPiecesBatch: jest.fn().mockResolvedValue({ '70': [piece()] }) };
    notifications = { emit: jest.fn(), resolveByDedupeKey: jest.fn() };
    service = new KcsCkDefectsService(
      prisma as unknown as PrismaServiceType,
      pis as unknown as ProductionInvoicesService,
      notifications as unknown as NotificationsService,
    );
  });

  it('ghi lỗi: tách khung / đan, KHÔNG ghi vào số đạt, báo QLSX (TRANSFER_CHECK_DEFECT_FOUND)', async () => {
    const r = await service.record(dto(), 'u-kcs');
    expect(r).toEqual({ id: '100', qty: 2 });
    expect(prisma.transferCheckKcsDefect.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        productionInvoiceItemId: 70n,
        pieceId: 7n,
        qty: 2,
        frameQty: 1,
        weaveQty: 1,
        bothQty: 0,
        handling: TransferCheckDefectHandling.REWORK,
        defectReasonId: 3n,
        recordedById: 'u-kcs',
      }) as object,
    });
    expect(notifications.emit).toHaveBeenCalledWith(
      'TRANSFER_CHECK_DEFECT_FOUND',
      expect.objectContaining({
        params: expect.objectContaining({
          piCode: 'MY-313',
          defectQty: 2,
          reason: 'Trầy sơn',
        }) as object,
      }),
    );
  });

  it('chặn ghi quá số đã về chuyền kiểm mà chưa qua kiểm (Hiện có 6 − đạt 2 = 4)', async () => {
    await expect(service.record(dto({ frameQty: 5, weaveQty: 0 }), 'u')).rejects.toThrow(
      /chỉ còn 4 mảnh/,
    );
    expect(prisma.transferCheckKcsDefect.create).not.toHaveBeenCalled();
  });

  // Quản lý chốt 21/12/2026 (câu 2): ghi nhiều lần vẫn được, vượt số đang chờ thì phải xác nhận.
  it('tổng lỗi đã ghi + lần này vượt số chờ nhập đạt -> 409 đòi xác nhận; có confirmOver thì ghi', async () => {
    pis.listTransferCheckPiecesBatch.mockResolvedValue({ '70': [piece({ kcsDefectQty: 3 })] });
    await expect(service.record(dto(), 'u')).rejects.toThrow(
      'đã ghi 3 lỗi, thêm 2 là 5, nhiều hơn 4 mảnh đang chờ nhập đạt',
    );
    await expect(service.record(dto(), 'u')).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.transferCheckKcsDefect.create).not.toHaveBeenCalled();
    await service.record(dto({ confirmOver: true }), 'u');
    expect(prisma.transferCheckKcsDefect.create).toHaveBeenCalledTimes(1);
    // Xác nhận không vượt được trần của MỘT lần ghi.
    await expect(
      service.record(dto({ frameQty: 5, weaveQty: 0, confirmOver: true }), 'u'),
    ).rejects.toThrow(/chỉ còn 4 mảnh/);
  });

  it('tổng lỗi đúng bằng số chờ nhập đạt -> ghi thẳng, không hỏi', async () => {
    pis.listTransferCheckPiecesBatch.mockResolvedValue({ '70': [piece({ kcsDefectQty: 2 })] });
    await service.record(dto(), 'u');
    expect(prisma.transferCheckKcsDefect.create).toHaveBeenCalledTimes(1);
  });

  it('mảnh không đan: ghi lỗi đan -> 400; chỉ lỗi khung thì ghi frameQty = qty', async () => {
    prisma.bomPiece.findUnique.mockResolvedValue({ isWoven: false, piece: { name: 'Pat' } });
    await expect(service.record(dto(), 'u')).rejects.toThrow(BadRequestException);
    await service.record(dto({ frameQty: 2, weaveQty: 0 }), 'u');
    expect(prisma.transferCheckKcsDefect.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ qty: 2, frameQty: 2, weaveQty: 0, bothQty: 0 }) as object,
    });
  });

  it('số lỗi 0 -> 400', async () => {
    await expect(
      service.record(dto({ frameQty: 0, weaveQty: 0, bothQty: 0 }), 'u'),
    ).rejects.toThrow(/lớn hơn 0/);
  });

  it('huỷ dòng nhầm: ghi người huỷ + lý do; dòng đã huỷ -> 409', async () => {
    await service.cancel('100', { reason: ' Ghi nhầm mảnh ' }, 'u-kcs');
    expect(prisma.transferCheckKcsDefect.updateMany).toHaveBeenCalledWith({
      where: { id: 100n, cancelledAt: null },
      data: expect.objectContaining({
        cancelledById: 'u-kcs',
        cancelReason: 'Ghi nhầm mảnh',
      }) as object,
    });
    prisma.transferCheckKcsDefect.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.cancel('100', { reason: 'x' }, 'u')).rejects.toThrow(ConflictException);
  });

  it('danh sách lệnh cho KCS: chỉ lệnh đã Bắt đầu, bỏ SKU không còn mảnh chưa qua kiểm', async () => {
    prisma.productionOrder.findMany.mockResolvedValue([
      {
        productionInvoiceItem: {
          id: 70n,
          productionInvoiceId: 9n,
          lsxCode: 'MY-313',
          mfgProduct: { factoryCode: 'GHE-1', name: 'Ghế' },
          workshop: { name: 'Xưởng Phú An' },
          salesOrder: { orderCode: 'RP-1' },
        },
      },
      {
        productionInvoiceItem: {
          id: 71n,
          productionInvoiceId: 9n,
          lsxCode: 'MY-314',
          mfgProduct: { factoryCode: 'BAN-1', name: 'Bàn' },
          workshop: null,
          salesOrder: null,
        },
      },
    ]);
    pis.listTransferCheckPiecesBatch.mockResolvedValue({
      '70': [piece()],
      '71': [piece({ readyQty: 3, checkedQty: 3 })],
    });
    (prisma as unknown as { productionInvoice: unknown }).productionInvoice = {
      findMany: jest.fn().mockResolvedValue([{ id: 9n, code: 'PI-9' }]),
    };
    prisma.productionInvoiceItem.findMany = jest.fn().mockResolvedValue([]);
    const r = await service.listOpenItems();
    expect(prisma.productionOrder.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        // 18/12/2026: KCS chấm việc đã làm nên SKU tạm dừng vẫn hiện trong danh sách chọn.
        where: expect.objectContaining({
          floorStage: { in: [ProductionOrderFloorStage.ACTIVE, ProductionOrderFloorStage.PAUSED] },
        }) as object,
      }),
    );
    expect(r.map((i) => i.productionInvoiceItemId)).toEqual(['70']);
    expect(r[0].pieces[0].uncheckedQty).toBe(4);
  });

  it('T3-19: huỷ dòng ghi nhầm thì đóng tin báo lỗi của đúng dòng đó', async () => {
    await service.record(dto(), 'u1');
    const emitted = (notifications.emit.mock.calls[0] as [string, { dedupeKey?: string }])[1];

    await service.cancel('100', { reason: 'ghi nhầm' }, 'u1');

    expect(emitted.dedupeKey).toBe('KCS_CK_DEFECT:100');
    expect(notifications.resolveByDedupeKey).toHaveBeenCalledWith(
      'TRANSFER_CHECK_DEFECT_FOUND',
      'KCS_CK_DEFECT:100',
    );
  });
});
