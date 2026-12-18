import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../../common/constants/roles.constant';
import type { PrismaServiceType } from '../../../prisma/prisma.service';
import { assemblySetsFromArrivals } from './assembly-piece-cap.util';
import { AssemblyRecordsService } from './assembly-records.service';

jest.mock('../../../common/utils/floor-gate.util', () => ({
  assertItemNotCancelled: jest.fn().mockResolvedValue(undefined),
  assertItemSkuRunning: jest.fn().mockResolvedValue(undefined),
  assertPiHasActiveFloor: jest.fn().mockResolvedValue(undefined),
}));
import { lockBusinessKey } from '../../../common/utils/advisory-lock.util';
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
    productionOrder: { id: 90n, quantity: 10, bomRevisionId: 55n },
  };

  // Định mức: 1 mặt gỗ / bộ + 4 chân sắt / bộ.
  let bomPieces: {
    pieceId: bigint;
    qtyPerUnit: number;
    isWoven: boolean;
    piece: { name: string };
  }[];
  /** pieceId -> số mảnh đã về kho thành phẩm. */
  let arrived: Map<string, number>;
  let prisma: Record<string, Record<string, jest.Mock>> & { $transaction: jest.Mock };
  let service: AssemblyRecordsService;

  beforeEach(() => {
    bomPieces = [
      { pieceId: 1n, qtyPerUnit: 1, isWoven: false, piece: { name: 'Mặt gỗ' } },
      { pieceId: 2n, qtyPerUnit: 4, isWoven: false, piece: { name: 'Chân sắt' } },
    ];
    arrived = new Map([
      ['1', 10],
      ['2', 40],
    ]);
    prisma = {
      productionInvoiceItem: { findFirst: jest.fn().mockResolvedValue(item) },
      // loadWoodRevisionIds hỏi needsGo=true; loadPieceArrivals hỏi mọi mảnh của định mức.
      bomPiece: {
        findMany: jest.fn(({ where }: { where: { needsGo?: boolean } }) =>
          Promise.resolve(where.needsGo ? [{ bomRevisionId: 55n, needsGo: true }] : bomPieces),
        ),
      },
      // Mảnh không đan: số đã về kho thành phẩm theo phiếu chuyển mảnh CONFIRMED.
      warehouseTransferPieceItem: {
        aggregate: jest.fn(({ where }: { where: { pieceId: bigint } }) =>
          Promise.resolve({ _sum: { quantity: arrived.get(where.pieceId.toString()) ?? 0 } }),
        ),
      },
      weavingReceipt: {
        aggregate: jest.fn(({ where }: { where: { pieceId: bigint } }) =>
          Promise.resolve({ _sum: { qty: arrived.get(where.pieceId.toString()) ?? 0 } }),
        ),
      },
      cancelledGoodsTransfer: { aggregate: jest.fn().mockResolvedValue({ _sum: { qty: 2 } }) },
      assemblyRecord: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { setsAssembled: 4 } }),
        create: jest.fn().mockResolvedValue({ id: 1n }),
        findMany: jest.fn().mockResolvedValue([]),
        groupBy: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      warehouse: { findUnique: jest.fn().mockResolvedValue({ name: 'Kho thành phẩm' }) },
      // Rà soát 18/12: huỷ báo lắp ráp đọc lệnh + phần đã chuyền kiểm / đợt QR dưới khoá.
      productionOrder: { findFirst: jest.fn().mockResolvedValue({ bomRevisionId: 55n }) },
      transferCheckResult: { aggregate: jest.fn().mockResolvedValue({ _sum: { checkedQty: 0 } }) },
      transferCheckBatch: { aggregate: jest.fn().mockResolvedValue({ _sum: {} }) },
      $executeRaw: jest.fn().mockResolvedValue(1),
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

  describe('trần số bộ đủ mảnh ở kho thành phẩm (12/12/2026)', () => {
    it('chặn khi mảnh về chưa đủ - nêu tên mảnh giới hạn và số còn lắp thêm được', async () => {
      // Chân sắt mới về 22 = 5 bộ (4 / bộ); đã lắp 4 -> còn 1.
      arrived.set('2', 22);
      await expect(service.record('3', '7', { setsAssembled: 2 }, 'u1', keeper)).rejects.toThrow(
        'mảnh "Chân sắt" mới về 22 (cần 4 / bộ) - đủ cho 5 bộ, đã lắp 4, còn lắp thêm được tối đa 1 bộ',
      );
      expect(prisma.assemblyRecord.create).not.toHaveBeenCalled();
    });

    it('cho lắp đúng bằng số bộ đủ mảnh', async () => {
      arrived.set('2', 22);
      await service.record('3', '7', { setsAssembled: 1 }, 'u1', keeper);
      expect(prisma.assemblyRecord.create).toHaveBeenCalled();
    });

    it('chỉ đếm phiếu chuyển mảnh đã xác nhận của đúng lệnh (cùng nguồn chuyền kiểm)', async () => {
      await service.record('3', '7', { setsAssembled: 1 }, 'u1', keeper);
      const calls = prisma.warehouseTransferPieceItem.aggregate.mock.calls as [
        { where: Record<string, unknown> },
      ][];
      const wheres = calls.map((c) => c[0].where);
      expect(wheres).toContainEqual({
        productionOrderId: 90n,
        pieceId: 2n,
        transfer: {
          status: 'CONFIRMED',
          toWarehouse: { NOT: { code: { startsWith: 'phoi-son-han' } } },
        },
      });
    });

    it('mảnh đan: đếm nhập đan + khung đan lấy từ SKU huỷ', async () => {
      bomPieces[1].isWoven = true;
      // nhập đan 18 + từ SKU huỷ 2 = 20 = 5 bộ -> đã lắp 4, báo 2 bị chặn.
      arrived.set('2', 18);
      await expect(service.record('3', '7', { setsAssembled: 2 }, 'u1', keeper)).rejects.toThrow(
        'mới về 20',
      );
      expect(prisma.weavingReceipt.aggregate).toHaveBeenCalled();
    });

    it('getForItem trả số bộ đủ mảnh, mảnh giới hạn và số lắp thêm được tối đa', async () => {
      arrived.set('1', 7);
      const out = await service.getForItem('3', '7');
      expect(out).toMatchObject({
        orderQty: 10,
        assembledSets: 0,
        setsReadyByPieces: 7,
        limitingPieceName: 'Mặt gỗ',
        maxAssemblable: 7,
      });
    });

    it('assemblySetsFromArrivals: min floor(đã về / số mảnh mỗi bộ), định mức rỗng = không chặn', () => {
      expect(
        assemblySetsFromArrivals([
          { pieceId: 1n, pieceName: 'A', qtyPerUnit: 2, arrivedQty: 9 },
          { pieceId: 2n, pieceName: 'B', qtyPerUnit: 1, arrivedQty: 3 },
          { pieceId: 3n, pieceName: 'C', qtyPerUnit: 3, arrivedQty: 9 },
        ]),
      ).toMatchObject({ readySets: 3, limiting: { pieceName: 'B' } });
      expect(assemblySetsFromArrivals([])).toEqual({ readySets: null, limiting: null });
    });
  });

  describe('rà soát 18/12: huỷ báo lắp ráp không được nhỏ hơn phần đã chuyền kiểm', () => {
    const rec = {
      id: 1n,
      cancelledAt: null,
      productionInvoiceItem: { id: 7n, productionInvoiceId: 3n, warehouseCode: 'thanh-pham' },
    };
    beforeEach(() => {
      // Đã lắp 4 bộ; "Chân sắt" 4 / bộ đã chuyền kiểm 8 = cần 2 bộ.
      prisma.assemblyRecord.findUnique.mockImplementation(
        ({ select }: { select: Record<string, unknown> }) =>
          Promise.resolve(select.setsAssembled ? { cancelledAt: null, setsAssembled: 3 } : rec),
      );
      prisma.transferCheckResult.aggregate.mockImplementation(
        ({ where }: { where: { pieceId: bigint } }) =>
          Promise.resolve({ _sum: { checkedQty: where.pieceId === 2n ? 8 : 0 } }),
      );
    });

    it('huỷ 3/4 bộ khi "Chân sắt" đã chuyền kiểm đủ 2 bộ -> 409, không huỷ', async () => {
      await expect(service.cancel('1', { reason: 'báo nhầm' }, 'u1', keeper)).rejects.toThrow(
        /Chân sắt.*cần ít nhất 2 bộ/,
      );
      expect(prisma.assemblyRecord.updateMany).not.toHaveBeenCalled();
    });

    it('huỷ 2/4 bộ vẫn còn đủ 2 bộ cho phần đã chuyền kiểm -> huỷ được, giữ khoá lắp ráp + khoá chuyền kiểm', async () => {
      prisma.assemblyRecord.findUnique.mockImplementation(
        ({ select }: { select: Record<string, unknown> }) =>
          Promise.resolve(select.setsAssembled ? { cancelledAt: null, setsAssembled: 2 } : rec),
      );
      await service.cancel('1', { reason: 'báo nhầm' }, 'u1', keeper);
      expect(prisma.assemblyRecord.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 1n, cancelledAt: null } }),
      );
      expect(lockBusinessKey).toHaveBeenCalledWith(prisma, 'assembly:7');
      expect(lockBusinessKey).toHaveBeenCalledWith(prisma, 'transfer-check:7:1');
      expect(lockBusinessKey).toHaveBeenCalledWith(prisma, 'transfer-check:7:2');
    });

    it('đợt QR đang chờ KCS cũng tính là đã dùng', async () => {
      prisma.assemblyRecord.findUnique.mockImplementation(
        ({ select }: { select: Record<string, unknown> }) =>
          Promise.resolve(select.setsAssembled ? { cancelledAt: null, setsAssembled: 2 } : rec),
      );
      prisma.transferCheckBatch.aggregate.mockImplementation(
        ({ where }: { where: { pieceId: bigint; status: string } }) =>
          Promise.resolve({
            _sum:
              where.pieceId === 1n && where.status === 'AWAITING_KCS'
                ? { passedQty: 3, defectQty: 0 }
                : {},
          }),
      );
      await expect(service.cancel('1', { reason: 'báo nhầm' }, 'u1', keeper)).rejects.toThrow(
        /Mặt gỗ/,
      );
    });
  });
});
