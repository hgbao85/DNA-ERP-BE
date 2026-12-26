import { PURCHASE_TX_OPTIONS } from '../production-invoices/purchase-tx-options';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { Prisma, PurchaseProposalStatus, SupplierOrderStatus } from '../../generated/prisma/client';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import { DEFAULT_COUNTABLE_UNITS } from '../../common/utils/countable-unit.util';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { ProductionInvoicesService } from '../production-invoices/production-invoices.service';
import { PurchaseProposalsService } from './purchase-proposals.service';
import { SupplierOrdersService } from './supplier-orders.service';
import { vnYear } from './supplier-order-code.util';

const decimal = (n: number) => new Prisma.Decimal(n);

describe('SupplierOrdersService (bản v8 mục 4.10 - đơn đặt hàng NCC)', () => {
  let service: SupplierOrdersService;
  let prisma: {
    supplier: { findUnique: jest.Mock; findMany: jest.Mock };
    purchaseProposalItem: {
      findMany: jest.Mock;
      updateMany: jest.Mock;
      update: jest.Mock;
      count: jest.Mock;
      create: jest.Mock;
    };
    supplierOrder: {
      create: jest.Mock;
      findUnique: jest.Mock;
      findMany: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
      aggregate: jest.Mock;
      groupBy: jest.Mock;
    };
    supplierOrderCounter: { findUnique: jest.Mock; findMany: jest.Mock; upsert: jest.Mock };
    stockQuant: { groupBy: jest.Mock };
    productionInvoice: { findMany: jest.Mock };
    productionInvoiceItem: { findMany: jest.Mock };
    purchaseProposal: { update: jest.Mock };
    auditLog: { create: jest.Mock; findFirst: jest.Mock; findMany: jest.Mock };
    $queryRaw: jest.Mock;
    $executeRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let proposals: {
    prepareBossApprove: jest.Mock;
    applyBossApproveTx: jest.Mock;
    finishBossApprove: jest.Mock;
    notifyIfFullyPurchased: jest.Mock;
    refreshCreatedNotice: jest.Mock;
    refreshDemandDrops: jest.Mock;
    afterSupplierOrderRevised: jest.Mock;
    afterUnneededLinesClosed: jest.Mock;
  };

  const supplier = { id: 7n, name: 'Kim Phát', isActive: true, deletedAt: null };
  const pendingItem = (overrides: Record<string, unknown> = {}) => ({
    id: 400n,
    proposalId: 300n,
    status: PurchaseProposalStatus.NEW,
    supplierOrderId: null,
    buyQty: decimal(6),
    orderQty: null,
    actualStock: decimal(0),
    requiredQty: null,
    appliedWastePct: null,
    receivedQty: decimal(0),
    stockLengthMm: null,
    spec: null,
    materialId: 30n,
    material: { code: 'KHI-CO2', name: 'Khí CO2', unit: 'bình', buyerId: 'buyer-1', spec: null },
    proposal: { productionInvoiceId: 50n },
    ...overrides,
  });
  const order = (overrides: Record<string, unknown> = {}) => ({
    id: 90n,
    supplierId: 7n,
    year: 2026,
    seq: 53,
    status: SupplierOrderStatus.DRAFT,
    createdById: 'buyer-1',
    approvalFileUrl: null,
    approvedAt: null,
    cancelledAt: null,
    cancelReason: null,
    revision: 0,
    revisedAt: null,
    reviseReason: null,
    createdAt: new Date('2026-11-04T03:00:00Z'),
    supplier,
    createdBy: { firstName: 'A', lastName: 'Người mua' },
    items: [pendingItem({ supplierOrderId: 90n })],
    ...overrides,
  });

  const recomputeAfterShortClose = jest.fn();
  const recomputeBeforeRevise = jest.fn();

  beforeEach(() => {
    recomputeAfterShortClose.mockReset().mockResolvedValue(undefined);
    recomputeBeforeRevise.mockReset().mockResolvedValue(undefined);
    prisma = {
      supplier: { findUnique: jest.fn().mockResolvedValue(supplier), findMany: jest.fn() },
      purchaseProposalItem: {
        findMany: jest.fn().mockResolvedValue([pendingItem()]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn((args: { data: { reorderOfItemId: bigint } }) =>
          Promise.resolve({ id: args.data.reorderOfItemId + 1000n }),
        ),
      },
      supplierOrder: {
        create: jest.fn().mockResolvedValue({ id: 90n }),
        findUnique: jest.fn().mockResolvedValue(order()),
        findMany: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        aggregate: jest.fn().mockResolvedValue({ _max: { seq: 0 } }),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      // Bộ đếm đang ở 52 (đơn tiếp theo 53), chưa có mốc Admin nạp.
      supplierOrderCounter: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ supplierId: 7n, year: 2026, lastSeq: 52, reuseFromSeq: 0 }),
        findMany: jest.fn().mockResolvedValue([]),
        upsert: jest.fn(),
      },
      auditLog: {
        create: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      stockQuant: { groupBy: jest.fn().mockResolvedValue([]) },
      // Mã lệnh hiển thị (loadLenhDisplayCodes của người A): PI 50 có dòng mang số LSX MY-313.
      productionInvoice: {
        findMany: jest.fn().mockResolvedValue([{ id: 50n, code: 'PI-2026-031' }]),
      },
      productionInvoiceItem: {
        findMany: jest.fn().mockResolvedValue([{ productionInvoiceId: 50n, lsxCode: 'MY-313' }]),
      },
      // recomputeProposalStatus() sau THAY PHIẾU: đọc status mọi dòng rồi ghi rollup lên đề xuất.
      purchaseProposal: { update: jest.fn() },
      // Mặc định: không có số đơn huỷ nào để cấp lại (seq không có); khoá dòng đơn trả DRAFT.
      $queryRaw: jest.fn().mockResolvedValue([{ lastSeq: 53, status: SupplierOrderStatus.DRAFT }]),
      $executeRaw: jest.fn().mockResolvedValue(0),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
    };
    proposals = {
      prepareBossApprove: jest
        .fn()
        .mockImplementation((pid: string, _a: string, _r: string[], itemIds: bigint[]) =>
          Promise.resolve({ pid, itemIds }),
        ),
      applyBossApproveTx: jest.fn().mockResolvedValue(undefined),
      finishBossApprove: jest.fn().mockResolvedValue({}),
      notifyIfFullyPurchased: jest.fn().mockResolvedValue(undefined),
      refreshCreatedNotice: jest.fn().mockResolvedValue(undefined),
      refreshDemandDrops: jest.fn().mockResolvedValue(undefined),
      afterSupplierOrderRevised: jest.fn().mockResolvedValue(undefined),
      afterUnneededLinesClosed: jest.fn().mockResolvedValue(undefined),
    };
    const cls = { isActive: jest.fn().mockReturnValue(false), get: jest.fn(), getId: jest.fn() };
    service = new SupplierOrdersService(
      prisma as unknown as PrismaServiceType,
      proposals as unknown as PurchaseProposalsService,
      cls as unknown as ClsService<AppClsStore>,
      { publishEntityChanged: jest.fn() } as unknown as RealtimeService,
      {
        list: jest.fn().mockResolvedValue([...DEFAULT_COUNTABLE_UNITS]),
        invalidate: jest.fn(),
      } as unknown as CountableUnitsService,
      { recomputeAfterShortClose, recomputeBeforeRevise } as unknown as ProductionInvoicesService,
    );
  });

  describe('create', () => {
    it('cấp số đơn tiếp theo của NCC trong năm, gắn các dòng vào đơn', async () => {
      const res = await service.create({ supplierId: '7', itemIds: ['400'] }, 'buyer-1', [
        'PURCHASER',
      ]);

      expect(prisma.supplierOrder.create).toHaveBeenCalledWith({
        data: { supplierId: 7n, year: vnYear(), seq: 53, createdById: 'buyer-1' },
      });
      expect(prisma.purchaseProposalItem.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: [400n] },
          supplierOrderId: null,
          status: { in: expect.any(Array) as unknown },
          buyQty: { gt: 0 },
        },
        data: { supplierOrderId: 90n },
      });
      expect(res).toMatchObject({ code: '53/2026', supplierName: 'Kim Phát' });
      expect(res.items[0].orderCode).toBe('MY-313');
      expect(prisma.supplierOrderCounter.upsert).toHaveBeenCalledWith({
        where: { supplierId_year: { supplierId: 7n, year: vnYear() } },
        create: { supplierId: 7n, year: vnYear(), lastSeq: 53 },
        update: { lastSeq: 53 },
      });
    });

    describe('cấp lại số đơn huỷ (12/11/2026, nghiệp vụ - không nhảy cóc)', () => {
      it('có số đơn huỷ chưa từng ký thì đơn mới lấy lại số đó, bộ đếm không tăng', async () => {
        prisma.$queryRaw.mockResolvedValueOnce([{ seq: 50 }]);

        const res = await service.create({ supplierId: '7', itemIds: ['400'] }, 'buyer-1', [
          'PURCHASER',
        ]);

        expect(prisma.supplierOrder.create).toHaveBeenCalledWith({
          data: { supplierId: 7n, year: vnYear(), seq: 50, createdById: 'buyer-1' },
        });
        expect(prisma.supplierOrderCounter.upsert).not.toHaveBeenCalled();
        expect(res.code).toBeDefined();
      });

      it('chỉ tìm đơn CANCELLED revision 0, chưa có đơn khác dùng số, lớn hơn mốc Admin nạp', async () => {
        prisma.supplierOrderCounter.findUnique.mockResolvedValueOnce({
          supplierId: 7n,
          year: 2026,
          lastSeq: 60,
          reuseFromSeq: 52,
        });

        await service.create({ supplierId: '7', itemIds: ['400'] }, 'buyer-1', ['PURCHASER']);

        const call = prisma.$queryRaw.mock.calls.find((c: unknown[]) =>
          (c[0] as string[]).join('?').includes('"revision" = 0'),
        ) as unknown[];
        const sql = (call[0] as string[]).join('?');
        expect(sql).toContain(`c."status" = 'CANCELLED'`);
        expect(sql).toContain(`a."status" <> 'CANCELLED'`);
        expect(call.slice(1)).toEqual([7n, vnYear(), 52]);
        // Không có số trả lại -> lastSeq + 1.
        expect(prisma.supplierOrder.create).toHaveBeenCalledWith({
          data: { supplierId: 7n, year: vnYear(), seq: 61, createdById: 'buyer-1' },
        });
      });

      it('NCC chưa có bộ đếm: đơn đầu tiên số 1', async () => {
        prisma.supplierOrderCounter.findUnique.mockResolvedValueOnce(null);
        await service.create({ supplierId: '7', itemIds: ['400'] }, 'buyer-1', ['PURCHASER']);
        expect(prisma.supplierOrder.create).toHaveBeenCalledWith({
          data: { supplierId: 7n, year: vnYear(), seq: 1, createdById: 'buyer-1' },
        });
      });
    });

    it('bắt buộc NCC tồn tại và còn hợp tác', async () => {
      prisma.supplier.findUnique.mockResolvedValueOnce(null);
      await expect(
        service.create({ supplierId: '7', itemIds: ['400'] }, 'buyer-1', ['PURCHASER']),
      ).rejects.toThrow(NotFoundException);

      prisma.supplier.findUnique.mockResolvedValueOnce({ ...supplier, isActive: false });
      await expect(
        service.create({ supplierId: '7', itemIds: ['400'] }, 'buyer-1', ['PURCHASER']),
      ).rejects.toThrow(BadRequestException);
    });

    it('chặn dòng của người mua khác (403), dòng đã duyệt hoặc đã nằm trong đơn khác (409)', async () => {
      prisma.purchaseProposalItem.findMany.mockResolvedValueOnce([
        pendingItem({ material: { code: 'X', name: 'X', unit: 'c', buyerId: 'buyer-2' } }),
      ]);
      await expect(
        service.create({ supplierId: '7', itemIds: ['400'] }, 'buyer-1', ['PURCHASER']),
      ).rejects.toThrow(ForbiddenException);

      prisma.purchaseProposalItem.findMany.mockResolvedValueOnce([
        pendingItem({ status: PurchaseProposalStatus.PURCHASING }),
      ]);
      await expect(
        service.create({ supplierId: '7', itemIds: ['400'] }, 'buyer-1', ['PURCHASER']),
      ).rejects.toThrow(ConflictException);

      prisma.purchaseProposalItem.findMany.mockResolvedValueOnce([
        pendingItem({ supplierOrderId: 88n }),
      ]);
      await expect(
        service.create({ supplierId: '7', itemIds: ['400'] }, 'buyer-1', ['PURCHASER']),
      ).rejects.toThrow(ConflictException);
      expect(prisma.supplierOrder.create).not.toHaveBeenCalled();
    });

    it('409 nếu dòng vừa bị thao tác khác xử lý giữa lúc kiểm và lúc ghi (cả đơn rollback)', async () => {
      prisma.purchaseProposalItem.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(
        service.create({ supplierId: '7', itemIds: ['400'] }, 'buyer-1', ['PURCHASER']),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('approve', () => {
    it('duyệt đúng các dòng của đơn theo từng đề xuất, ghi chung 1 transaction rồi mới thông báo (13/11/2026)', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order({
          items: [
            pendingItem({ id: 400n, proposalId: 300n }),
            pendingItem({ id: 401n, proposalId: 301n }),
            pendingItem({ id: 402n, proposalId: 300n }),
          ],
        }),
      );

      await service.approve('90', 'https://file/ky.pdf', 'buyer-1', ['PURCHASER']);

      expect(proposals.prepareBossApprove).toHaveBeenCalledWith(
        '300',
        'buyer-1',
        ['PURCHASER'],
        [400n, 402n],
      );
      expect(proposals.prepareBossApprove).toHaveBeenCalledWith(
        '301',
        'buyer-1',
        ['PURCHASER'],
        [401n],
      );
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(proposals.applyBossApproveTx).toHaveBeenCalledWith(
        prisma,
        { pid: '300', itemIds: [400n, 402n] },
        'buyer-1',
        'https://file/ky.pdf',
        90n, // MUA4 19/11: dòng phải vẫn thuộc đơn này
      );
      // MUA3 19/11: theo thứ tự id đề xuất (300 trước 301) để không khoá chéo
      expect(proposals.prepareBossApprove.mock.calls.map((c: unknown[]) => c[0])).toEqual([
        '300',
        '301',
      ]);
      expect(proposals.applyBossApproveTx).toHaveBeenCalledTimes(2);
      expect(prisma.supplierOrder.updateMany).toHaveBeenCalledWith({
        where: { id: 90n, status: SupplierOrderStatus.DRAFT },
        data: expect.objectContaining({
          status: SupplierOrderStatus.APPROVED,
          approvalFileUrl: 'https://file/ky.pdf',
        }) as unknown,
      });
      expect(proposals.finishBossApprove).toHaveBeenCalledTimes(2);
    });

    it('lỗi khi ghi 1 đề xuất: không đổi đơn, không gửi thông báo nào (cả đơn rollback)', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order({
          items: [
            pendingItem({ id: 400n, proposalId: 300n }),
            pendingItem({ id: 401n, proposalId: 301n }),
          ],
        }),
      );
      proposals.applyBossApproveTx
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new ConflictException('race'));

      await expect(
        service.approve('90', 'https://file/ky.pdf', 'buyer-1', ['PURCHASER']),
      ).rejects.toThrow(ConflictException);
      expect(prisma.supplierOrder.updateMany).not.toHaveBeenCalled();
      expect(proposals.finishBossApprove).not.toHaveBeenCalled();
    });

    it('không duyệt lại đơn đã duyệt hoặc đã huỷ; người mua khác không duyệt hộ được', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValueOnce(
        order({ status: SupplierOrderStatus.APPROVED }),
      );
      await expect(service.approve('90', 'https://f', 'buyer-1', ['PURCHASER'])).rejects.toThrow(
        ConflictException,
      );

      await expect(service.approve('90', 'https://f', 'buyer-2', ['PURCHASER'])).rejects.toThrow(
        ForbiddenException,
      );
      expect(proposals.prepareBossApprove).not.toHaveBeenCalled();
    });
  });

  // Người khác đang đóng phần thiếu / tính lại cùng đề xuất giữ khoá tới 30 giây: chờ mặc định 5 giây thì báo lỗi oan (25/12/2026).
  describe('chờ khoá đề xuất đủ lâu', () => {
    it.each([
      [
        'lập đơn',
        () => service.create({ supplierId: '7', itemIds: ['400'] }, 'buyer-1', ['ADMIN']),
      ],
      ['gỡ dòng', () => service.removeItem('90', '400', 'buyer-1', ['ADMIN'])],
      ['huỷ đơn', () => service.cancel('90', 'x', 'buyer-1', ['ADMIN'])],
    ])('%s', async (_name, run) => {
      await run();
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), PURCHASE_TX_OPTIONS);
    });
  });

  describe('removeItem / cancel', () => {
    it('gỡ dòng cuối cùng thì đơn tự huỷ, số đơn giữ nguyên', async () => {
      await service.removeItem('90', '400', 'buyer-1', ['PURCHASER']);

      expect(prisma.purchaseProposalItem.updateMany).toHaveBeenCalledWith({
        where: { id: 400n, supplierOrderId: 90n },
        data: { supplierOrderId: null },
      });
      expect(prisma.supplierOrder.update).toHaveBeenCalledWith({
        where: { id: 90n },
        data: expect.objectContaining({ status: SupplierOrderStatus.CANCELLED }) as unknown,
      });
    });

    it('K4 16/11: "đơn rỗng" đếm lại SAU khoá - còn dòng thì không huỷ', async () => {
      prisma.purchaseProposalItem.count.mockResolvedValueOnce(1);
      await service.removeItem('90', '400', 'buyer-1', ['PURCHASER']);
      expect(prisma.supplierOrder.update).not.toHaveBeenCalled();
    });

    it('K4 16/11: 2 lần gỡ 2 dòng cuối chạy cùng lúc - lần sau đọc trước còn 2 dòng nhưng sau khoá còn 0 thì vẫn huỷ đơn', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValueOnce(
        order({
          items: [
            pendingItem({ supplierOrderId: 90n }),
            pendingItem({ id: 401n, supplierOrderId: 90n }),
          ],
        }),
      );
      await service.removeItem('90', '400', 'buyer-1', ['PURCHASER']);
      expect(prisma.supplierOrder.update).toHaveBeenCalledWith({
        where: { id: 90n },
        data: expect.objectContaining({ status: SupplierOrderStatus.CANCELLED }) as unknown,
      });
    });

    it('K4 16/11: dòng vừa bị gỡ ở nơi khác -> 409, không huỷ đơn', async () => {
      prisma.purchaseProposalItem.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(service.removeItem('90', '400', 'buyer-1', ['PURCHASER'])).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.supplierOrder.update).not.toHaveBeenCalled();
    });

    it('huỷ đơn: các dòng quay về chờ gom đơn', async () => {
      await service.cancel('90', 'Đổi NCC', 'buyer-1', ['PURCHASER']);

      expect(prisma.purchaseProposalItem.updateMany).toHaveBeenCalledWith({
        where: { supplierOrderId: 90n },
        data: { supplierOrderId: null },
      });
      expect(prisma.supplierOrder.update).toHaveBeenCalledWith({
        where: { id: 90n },
        data: expect.objectContaining({
          status: SupplierOrderStatus.CANCELLED,
          cancelReason: 'Đổi NCC',
        }) as unknown,
      });
    });

    // 25/12/2026: dòng đã ký bị hạ cần mua về 0, Thay phiếu rồi gỡ / huỷ đơn thì trước đây quay lại danh sách chờ với số mua cũ.
    describe('dòng hết nhu cầu (cần mua 0) rời đơn', () => {
      const unneeded = (overrides: Record<string, unknown> = {}) =>
        pendingItem({ buyQty: decimal(0), orderQty: decimal(1053.57), ...overrides });
      const closed = (ids: bigint[]) => ({
        where: { id: { in: ids }, supplierOrderId: null, buyQty: 0 },
        data: {
          status: PurchaseProposalStatus.PURCHASED,
          purchasedAt: expect.any(Date) as unknown,
          orderQty: null,
        },
      });
      const closeCalls = () =>
        (
          prisma.purchaseProposalItem.updateMany.mock.calls as [{ data: { status?: unknown } }][]
        ).filter(([args]) => args.data.status !== undefined);

      it('gỡ dòng: đóng dòng, tính lại trạng thái đề xuất, đóng tin "cần mua"', async () => {
        prisma.purchaseProposalItem.findMany.mockResolvedValue([unneeded()]);
        await service.removeItem('90', '400', 'buyer-1', ['PURCHASER']);

        expect(prisma.purchaseProposalItem.updateMany).toHaveBeenCalledWith(closed([400n]));
        expect(prisma.purchaseProposal.update).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 300n } }),
        );
        expect(proposals.afterUnneededLinesClosed).toHaveBeenCalledWith([300n], 'buyer-1');
        expect(JSON.stringify(prisma.auditLog.create.mock.calls)).toContain(
          '"closedItemIds":["400"]',
        );
      });

      it('huỷ đơn: chỉ đóng dòng cần 0, dòng còn cần giữ số mua', async () => {
        const items = [
          unneeded({ id: 400n, proposalId: 300n }),
          pendingItem({ id: 401n, proposalId: 301n, orderQty: decimal(9) }),
        ];
        prisma.supplierOrder.findUnique.mockResolvedValue(order({ items }));
        prisma.purchaseProposalItem.findMany.mockResolvedValue(items);
        await service.cancel('90', 'Đổi NCC', 'buyer-1', ['PURCHASER']);

        expect(closeCalls()).toEqual([[closed([400n])]]);
        expect(proposals.afterUnneededLinesClosed).toHaveBeenCalledWith([300n], 'buyer-1');
      });

      // Lượt mua gộp tồn chung ghi trạng thái đề xuất theo id tăng dần; huỷ đơn ghi ngược thứ tự thì hai bên chờ nhau.
      it('huỷ đơn nhiều đề xuất: ghi trạng thái đề xuất theo id tăng dần', async () => {
        const items = [
          unneeded({ id: 400n, proposalId: 302n }),
          unneeded({ id: 401n, proposalId: 301n }),
        ];
        prisma.supplierOrder.findUnique.mockResolvedValue(order({ items }));
        prisma.purchaseProposalItem.findMany.mockResolvedValue(items);
        await service.cancel('90', 'Đổi NCC', 'buyer-1', ['PURCHASER']);

        const calls = prisma.purchaseProposal.update.mock.calls as [{ where: { id: bigint } }][];
        expect(calls.map(([args]) => args.where.id)).toEqual([301n, 302n]);
      });

      it('nhật ký ghi trong cùng transaction: ghi lỗi thì cả lượt gỡ / huỷ không thành', async () => {
        let inTx = false;
        const auditInTx: boolean[] = [];
        prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => {
          inTx = true;
          try {
            return await cb(prisma);
          } finally {
            inTx = false;
          }
        });
        prisma.auditLog.create.mockImplementation(() => {
          auditInTx.push(inTx);
          return Promise.resolve({});
        });
        await service.removeItem('90', '400', 'buyer-1', ['PURCHASER']);
        await service.cancel('90', 'Đổi NCC', 'buyer-1', ['PURCHASER']);

        expect(auditInTx).toEqual([true, true]);
      });

      it('dòng còn cần mua: gỡ / huỷ như cũ, không đóng, không đụng tin', async () => {
        await service.removeItem('90', '400', 'buyer-1', ['PURCHASER']);
        await service.cancel('90', 'Đổi NCC', 'buyer-1', ['PURCHASER']);

        expect(closeCalls()).toEqual([]);
        expect(prisma.purchaseProposal.update).not.toHaveBeenCalled();
        expect(proposals.afterUnneededLinesClosed).not.toHaveBeenCalled();
      });

      it('lập đơn: từ chối dòng cần 0, nêu mã vật tư', async () => {
        prisma.purchaseProposalItem.findMany.mockResolvedValue([unneeded()]);
        await expect(
          service.create({ supplierId: '7', itemIds: ['400'] }, 'buyer-1', ['PURCHASER']),
        ).rejects.toThrow(/KHI-CO2 không còn cần mua/);
        expect(prisma.supplierOrder.create).not.toHaveBeenCalled();
      });
    });

    it('409 nếu đơn vừa được duyệt ở nơi khác lúc đang khoá', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([{ status: SupplierOrderStatus.APPROVED }]);
      await expect(service.cancel('90', 'x', 'buyer-1', ['PURCHASER'])).rejects.toThrow(
        ConflictException,
      );
    });
  });

  describe('setCounter (bản v8 mục 4.13 - nạp số cuối năm)', () => {
    it('nạp số đơn cuối cùng của NCC trong năm', async () => {
      prisma.supplier.findMany.mockResolvedValue([supplier]);
      prisma.supplierOrderCounter.findMany.mockResolvedValue([
        { supplierId: 7n, year: 2026, lastSeq: 52 },
      ]);

      const res = await service.setCounter('7', 2026, 52);

      expect(prisma.supplierOrderCounter.upsert).toHaveBeenCalledWith({
        where: { supplierId_year: { supplierId: 7n, year: 2026 } },
        create: { supplierId: 7n, year: 2026, lastSeq: 52, reuseFromSeq: 52 },
        update: { lastSeq: 52, reuseFromSeq: 52 },
      });
      expect(res).toMatchObject({ supplierName: 'Kim Phát', lastSeq: 52 });
    });

    it('không cho nạp thấp hơn số hệ thống đã cấp', async () => {
      prisma.supplierOrder.aggregate.mockResolvedValueOnce({ _max: { seq: 60 } });
      await expect(service.setCounter('7', 2026, 52)).rejects.toThrow(BadRequestException);
      expect(prisma.supplierOrderCounter.upsert).not.toHaveBeenCalled();
    });
  });

  describe('revise - THAY PHIẾU (bản v8 mục 7.2, 7.11)', () => {
    const approved = (items: unknown[]) =>
      order({ status: SupplierOrderStatus.APPROVED, approvalFileUrl: 'https://f/old.pdf', items });

    it('đơn đã ký về DRAFT, revision + 1; chỉ dòng chưa nhận quay về chờ duyệt', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        approved([
          pendingItem({ id: 400n, status: PurchaseProposalStatus.PURCHASING }),
          pendingItem({
            id: 401n,
            status: PurchaseProposalStatus.PURCHASING,
            receivedQty: decimal(2),
          }),
        ]),
      );
      // Lần đọc đầu = dòng vẫn chưa nhận gì sau khoá (MH5 14/11), các lần sau = trạng thái để tính lại đề xuất.
      prisma.purchaseProposalItem.findMany.mockResolvedValueOnce([{ id: 400n }]);
      prisma.purchaseProposalItem.findMany.mockResolvedValue([
        { status: PurchaseProposalStatus.NEW },
        { status: PurchaseProposalStatus.PURCHASING },
      ]);

      await service.revise('90', 'Bỏ bớt 1 dòng', 'buyer-1', ['PURCHASER']);
      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), PURCHASE_TX_OPTIONS);

      // MH5 14/11: đóng "chờ nhận kho" / mở lại "cần mua" cho đề xuất của đơn.
      // 04/12/2026: kèm các dòng vừa về chờ duyệt (lệnh, vật tư) để đóng "nhu cầu giảm so với số đã ký".
      expect(proposals.afterSupplierOrderRevised).toHaveBeenCalledWith(
        [expect.any(BigInt)],
        'buyer-1',
        [{ productionInvoiceId: 50n, materialId: 30n }],
      );

      expect(prisma.supplierOrder.updateMany).toHaveBeenCalledWith({
        where: { id: 90n, status: SupplierOrderStatus.APPROVED },
        data: expect.objectContaining({
          status: SupplierOrderStatus.DRAFT,
          revision: { increment: 1 },
          reviseReason: 'Bỏ bớt 1 dòng',
          approvalFileUrl: null,
        }) as unknown,
      });
      expect(prisma.purchaseProposalItem.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [400n] }, status: PurchaseProposalStatus.PURCHASING, receivedQty: 0 },
        data: expect.objectContaining({
          status: PurchaseProposalStatus.NEW,
          approvalFileUrl: null,
        }) as unknown,
      });
    });

    it('25/12/2026: tính lại số cần của dòng ngoài sắt sắp mở lại TRƯỚC khi đổi trạng thái, rồi đọc lại đơn', async () => {
      const signed = { status: PurchaseProposalStatus.PURCHASING };
      prisma.supplierOrder.findUnique.mockResolvedValue(
        approved([
          pendingItem({ ...signed, id: 400n }),
          pendingItem({ ...signed, id: 401n, receivedQty: decimal(2) }),
          pendingItem({ ...signed, id: 402n, stockLengthMm: 6000 }),
          pendingItem({ ...signed, id: 403n, sharedPool: true }),
        ]),
      );
      prisma.purchaseProposalItem.findMany.mockResolvedValue([{ id: 400n }]);

      await service.revise('90', 'x', 'buyer-1', ['PURCHASER']);

      expect(recomputeBeforeRevise.mock.calls).toEqual([
        [[{ itemId: 400n, productionInvoiceId: 50n, materialId: 30n }]],
      ]);
      const [recomputed] = recomputeBeforeRevise.mock.invocationCallOrder;
      expect(recomputed).toBeLessThan(prisma.$transaction.mock.invocationCallOrder[0]);
      const [first, second] = prisma.supplierOrder.findUnique.mock.invocationCallOrder;
      expect(first).toBeLessThan(recomputed);
      expect(second).toBeGreaterThan(recomputed);
    });

    it('25/12/2026: Kho nhận hết trong lúc tính lại số cần: báo lỗi trong transaction để đơn giữ phiếu ký', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        approved([pendingItem({ id: 400n, status: PurchaseProposalStatus.PURCHASING })]),
      );
      prisma.purchaseProposalItem.findMany.mockResolvedValue([]);
      await expect(service.revise('90', 'x', 'buyer-1', ['PURCHASER'])).rejects.toThrow(
        'Mọi vật tư trong đơn đã nhận hàng',
      );
      expect(recomputeBeforeRevise).toHaveBeenCalledTimes(1);
      expect(proposals.afterSupplierOrderRevised).not.toHaveBeenCalled();
    });

    it('đơn chưa ký thì không cần thay phiếu; mọi dòng đã nhận thì không còn gì để thay', async () => {
      await expect(service.revise('90', 'x', 'buyer-1', ['PURCHASER'])).rejects.toThrow(
        ConflictException,
      );

      prisma.supplierOrder.findUnique.mockResolvedValueOnce(
        approved([
          pendingItem({ status: PurchaseProposalStatus.PURCHASING, receivedQty: decimal(6) }),
        ]),
      );
      await expect(service.revise('90', 'x', 'buyer-1', ['PURCHASER'])).rejects.toThrow(
        ConflictException,
      );
      expect(recomputeBeforeRevise).not.toHaveBeenCalled();
    });

    it('sau thay phiếu: dòng đã nhận một phần không gỡ được, không huỷ được cả đơn', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order({
          revision: 1,
          items: [
            pendingItem({ id: 400n }),
            pendingItem({
              id: 401n,
              status: PurchaseProposalStatus.PURCHASING,
              receivedQty: decimal(2),
            }),
          ],
        }),
      );

      await expect(service.removeItem('90', '401', 'buyer-1', ['PURCHASER'])).rejects.toThrow(
        ConflictException,
      );
      await expect(service.cancel('90', 'x', 'buyer-1', ['PURCHASER'])).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
    });
  });

  describe('closeShortage - Đóng phần thiếu (bản v8 mục 7.13)', () => {
    // Đơn gộp đã ký: lệnh A cần 100, mua 110 (dư 10), đã nhận 60; lệnh B cần 50, chưa nhận gì.
    const approvedOrder = () =>
      order({
        status: SupplierOrderStatus.APPROVED,
        approvalFileUrl: 'https://f/ky.pdf',
        items: [
          pendingItem({
            id: 400n,
            proposalId: 300n,
            status: PurchaseProposalStatus.PURCHASING,
            buyQty: decimal(100),
            orderQty: decimal(110),
            receivedQty: decimal(60),
            receiveWarehouseCode: null,
          }),
          pendingItem({
            id: 401n,
            proposalId: 301n,
            status: PurchaseProposalStatus.PURCHASING,
            buyQty: decimal(50),
            receivedQty: decimal(0),
            receiveWarehouseCode: null,
          }),
        ],
      });
    const lockedRows = (rows: { buy: number; order: number | null; received: number }[]) => {
      for (const r of rows) {
        prisma.$queryRaw.mockResolvedValueOnce([
          {
            status: PurchaseProposalStatus.PURCHASING,
            buyQty: decimal(r.buy),
            orderQty: r.order == null ? null : decimal(r.order),
            receivedQty: decimal(r.received),
          },
        ]);
      }
    };

    it('đóng từng dòng (PURCHASED + lý do + số thiếu theo số đặt), phần CẦN mua còn thiếu tách thành dòng mới chưa vào đơn', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(approvedOrder());
      lockedRows([
        { buy: 100, order: 110, received: 60 },
        { buy: 50, order: null, received: 0 },
      ]);
      prisma.purchaseProposalItem.findMany.mockResolvedValue([
        { status: PurchaseProposalStatus.PURCHASED },
        { status: PurchaseProposalStatus.NEW },
      ]);

      await service.closeShortage('90', ['400', '401'], '  NCC hết hàng  ', 'buyer-1', [
        'PURCHASER',
      ]);
      // DB ở xa: đóng 50 dòng quá 5 giây mặc định của Prisma thì cả lượt bị từ chối.
      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), PURCHASE_TX_OPTIONS);

      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
        where: { id: 400n },
        data: expect.objectContaining({
          status: PurchaseProposalStatus.PURCHASED,
          shortClosedById: 'buyer-1',
          shortCloseReason: 'NCC hết hàng',
          shortClosedQty: 50,
        }) as unknown,
      });
      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
        where: { id: 401n },
        data: expect.objectContaining({ shortClosedQty: 50 }) as unknown,
      });
      // Phần dư 10 chưa về thì bỏ: lệnh A chỉ còn cần 100 − 60 = 40.
      expect(prisma.purchaseProposalItem.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          proposalId: 300n,
          materialId: 30n,
          buyQty: 40,
          actualStock: 0,
          reorderOfItemId: 400n,
        }) as unknown,
      });
      expect(prisma.purchaseProposalItem.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          proposalId: 301n,
          buyQty: 50,
          reorderOfItemId: 401n,
        }) as unknown,
      });
      const created = prisma.purchaseProposalItem.create.mock.calls as [
        { data: Record<string, unknown> },
      ][];
      expect(created.every(([a]) => !('supplierOrderId' in a.data))).toBe(true);
      // Rollup lại cả 2 đề xuất.
      expect(prisma.purchaseProposal.update).toHaveBeenCalledTimes(2);
    });

    it('đã nhận đủ số CẦN (chỉ thiếu phần mua dư) thì đóng mà không tạo dòng mua lại', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(approvedOrder());
      lockedRows([{ buy: 100, order: 110, received: 100 }]);
      prisma.purchaseProposalItem.findMany.mockResolvedValue([
        { status: PurchaseProposalStatus.PURCHASED },
      ]);
      await service.closeShortage('90', ['400'], 'NCC hết hàng', 'buyer-1', ['PURCHASER']);
      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
        where: { id: 400n },
        data: expect.objectContaining({ shortClosedQty: 10 }) as unknown,
      });
      expect(prisma.purchaseProposalItem.create).not.toHaveBeenCalled();
      // 13/11/2026: đề xuất đủ hàng nhờ đóng phần thiếu cũng phải báo "đủ hàng" (kiểm sau commit theo từng đề xuất).
      expect(proposals.notifyIfFullyPurchased).toHaveBeenCalledWith(300n, 'buyer-1');
      // E10 (26/12/2026): đóng phần thiếu xong thì xét lại số trong tin "n vật tư cần mua".
      expect(proposals.refreshCreatedNotice).toHaveBeenCalledWith(300n);
    });

    it('đóng xong tính lại các lệnh có dòng vừa đóng (trừ sắt cây), rồi mới báo "đủ hàng"', async () => {
      const line = (id: bigint, piId: bigint | null, stockLengthMm: number | null) =>
        pendingItem({
          id,
          supplierOrderId: 90n,
          status: PurchaseProposalStatus.PURCHASING,
          stockLengthMm,
          proposal: { productionInvoiceId: piId },
        });
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order({
          status: SupplierOrderStatus.APPROVED,
          items: [line(400n, 50n, null), line(401n, 51n, 6000), line(402n, null, null)],
        }),
      );
      const rows = [400, 401, 402].map(() => ({ buy: 100, order: null, received: 60 }));
      lockedRows(rows);
      prisma.purchaseProposalItem.findMany.mockResolvedValue([
        { status: PurchaseProposalStatus.NEW },
      ]);
      await service.closeShortage('90', ['400', '401', '402'], 'NCC hết hàng', 'buyer-1', [
        'PURCHASER',
      ]);
      expect(recomputeAfterShortClose.mock.calls).toEqual([
        [[{ productionInvoiceId: 50n, materialId: expect.any(BigInt) as bigint }]],
      ]);
      const [recomputed] = recomputeAfterShortClose.mock.invocationCallOrder;
      expect(recomputed).toBeGreaterThan(
        Math.max(...prisma.purchaseProposal.update.mock.invocationCallOrder),
      );
      expect(recomputed).toBeLessThan(proposals.notifyIfFullyPurchased.mock.invocationCallOrder[0]);
      // Tin "nhu cầu giảm" xét lại cho mọi dòng vừa đóng, kể cả sắt cây (không được tính lại).
      const [[closed]] = proposals.refreshDemandDrops.mock.calls as [
        [{ productionInvoiceId: bigint | null }[]],
      ];
      expect(closed.map((l) => l.productionInvoiceId)).toEqual([50n, 51n, null]);
    });

    it('ghi nhật ký cùng lượt đóng: lỗi thì cả lượt không đóng, không có chuyện đã đóng mà sót bước tính lại', async () => {
      const txAudit = jest.fn();
      prisma.$transaction.mockImplementation((cb: (tx: unknown) => unknown) =>
        cb({ ...prisma, auditLog: { create: txAudit } }),
      );
      const close = () => {
        prisma.supplierOrder.findUnique.mockResolvedValue(approvedOrder());
        lockedRows([{ buy: 100, order: 110, received: 60 }]);
        return service.closeShortage('90', ['400'], 'NCC hết hàng', 'buyer-1', ['PURCHASER']);
      };
      txAudit.mockRejectedValueOnce(new Error('mất kết nối'));
      await expect(close()).rejects.toThrow('mất kết nối');
      expect(recomputeAfterShortClose).not.toHaveBeenCalled();

      await close();
      expect(txAudit).toHaveBeenCalledTimes(2);
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
      expect(recomputeAfterShortClose).toHaveBeenCalledTimes(1);
    });

    it('chỉ đóng được đơn đã có phiếu ký, dòng của chính đơn, dòng còn chờ nhận; người mua khác không đóng hộ', async () => {
      await expect(
        service.closeShortage('90', ['400'], 'NCC hết hàng', 'buyer-1', ['PURCHASER']),
      ).rejects.toThrow(ConflictException);

      prisma.supplierOrder.findUnique.mockResolvedValue(approvedOrder());
      await expect(
        service.closeShortage('90', ['999'], 'NCC hết hàng', 'buyer-1', ['PURCHASER']),
      ).rejects.toThrow(NotFoundException);
      await expect(
        service.closeShortage('90', ['400'], 'NCC hết hàng', 'buyer-2', ['PURCHASER']),
      ).rejects.toThrow(ForbiddenException);

      // Kho vừa nhận nốt (đọc lại sau khoá đã đủ) hoặc dòng vừa đổi trạng thái -> 409, không ghi gì.
      lockedRows([{ buy: 100, order: 110, received: 110 }]);
      await expect(
        service.closeShortage('90', ['400'], 'NCC hết hàng', 'buyer-1', ['PURCHASER']),
      ).rejects.toThrow('đã nhận đủ');
      prisma.$queryRaw.mockResolvedValueOnce([{ status: PurchaseProposalStatus.PURCHASED }]);
      await expect(
        service.closeShortage('90', ['400'], 'NCC hết hàng', 'buyer-1', ['PURCHASER']),
      ).rejects.toThrow('không còn chờ nhận');
      expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
    });
  });

  describe('print', () => {
    it('trả file .xlsx (base64) đặt tên theo NCC + số đơn', async () => {
      const res = await service.print('90', 'buyer-1', ['PURCHASER']);

      expect(res.fileName).toBe('phieu-de-xuat-Kim Phát-53-2026.xlsx');
      expect(Buffer.from(res.base64, 'base64').subarray(0, 2).toString()).toBe('PK');
    });

    it('không in đơn đã huỷ', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValueOnce(
        order({ status: SupplierOrderStatus.CANCELLED }),
      );
      await expect(service.print('90', 'buyer-1', ['PURCHASER'])).rejects.toThrow(
        ConflictException,
      );
    });
  });

  describe('xem / in đơn của người khác (13/11/2026)', () => {
    it('người mua khác và thủ kho không xem, không in được đơn không phải mình tạo', async () => {
      await expect(service.print('90', 'buyer-2', ['PURCHASER'])).rejects.toThrow(
        ForbiddenException,
      );
      await expect(
        service.findOne('90', { userId: 'kho-1', roles: ['WAREHOUSE'] }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('người tạo đơn và Giám đốc/Admin xem, in được', async () => {
      await expect(
        service.findOne('90', { userId: 'buyer-1', roles: ['PURCHASER'] }),
      ).resolves.toBeDefined();
      await expect(
        service.findOne('90', { userId: 'boss-1', roles: ['BOSS'] }),
      ).resolves.toBeDefined();
      await expect(service.print('90', 'admin-1', ['ADMIN'])).resolves.toBeDefined();
    });
  });
});
