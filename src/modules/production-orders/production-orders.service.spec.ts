import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { BomRevisionStatus, CuttingProposalStatus } from '../../generated/prisma/client';
import { NotificationsService } from '../notifications/notifications.service';
import { SegmentStockService } from '../segment-stock/segment-stock.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { WorkshopScopeService } from '../../common/workshop-scope/workshop-scope.service';
import { ProductionOrdersService } from './production-orders.service';

/** WorkshopScopeService thật, chỉ giả lập bảng users: 'qlsx-pa' = Phước An (id 2), 'qlsx-phu' = Phú An (id 1, sơn cho Phước An). */
const makeScope = () => {
  const users: Record<string, unknown> = {
    'qlsx-pa': { workshopId: 2n, workshop: { name: 'Xưởng Phước An', paintsFor: [] } },
    'qlsx-phu': { workshopId: 1n, workshop: { name: 'Xưởng Phú An', paintsFor: [{ id: 2n }] } },
  };
  return new WorkshopScopeService({
    user: {
      findUnique: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(users[where.id] ?? null),
      ),
    },
  } as never);
};

describe('ProductionOrdersService', () => {
  let service: ProductionOrdersService;
  let prisma: {
    bomRevision: { findFirst: jest.Mock; findMany: jest.Mock };
    bomOption: { findMany: jest.Mock };
    productionInvoiceItem: { findUniqueOrThrow: jest.Mock; count: jest.Mock };
    productionInvoice: { updateMany: jest.Mock };
    productionOrder: {
      create: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
      findUnique: jest.Mock;
      findUniqueOrThrow: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
    };
    cuttingProposal: { findFirst: jest.Mock; findMany: jest.Mock; updateMany: jest.Mock };
    auditLog: { create: jest.Mock };
    $executeRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let cls: { isActive: jest.Mock; get: jest.Mock; getId: jest.Mock };
  let notifications: { emit: jest.Mock; resolve: jest.Mock };
  let stockReservationsService: { releaseByProductionInvoice: jest.Mock; releaseByRef: jest.Mock };
  let segmentStockService: { releaseOrderHoldings: jest.Mock };
  let realtime: { publishEntityChanged: jest.Mock };
  const tx = { tag: 'tx' };

  const activeRevision = { id: 5n, mfgProductId: 2n, status: BomRevisionStatus.ACTIVE };
  const order = (overrides: Record<string, unknown> = {}) => ({
    id: 9n,
    poNumber: 'PO-31-1',
    productionInvoiceItemId: 20n,
    mfgProductId: 2n,
    bomRevisionId: 5n,
    quantity: 60,
    status: 'RELEASED',
    floorStage: 'PENDING',
    releasedAt: new Date(),
    createdAt: new Date(),
    productionInvoiceItem: {
      salesOrder: { orderCode: 'PO-31' },
      productionInvoice: { id: 500n, code: 'PI-2026-001' },
      productionInvoiceId: 500n,
      deliveryDeadline: new Date('2026-09-01'),
      stages: [],
    },
    ...overrides,
  });

  beforeEach(() => {
    prisma = {
      bomRevision: { findFirst: jest.fn(), findMany: jest.fn() },
      // Mặc định bản định mức không có tick dây/nệm nào - test riêng tự override.
      bomOption: { findMany: jest.fn().mockResolvedValue([]) },
      productionInvoiceItem: {
        findUniqueOrThrow: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
      },
      productionInvoice: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      productionOrder: {
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn(),
        // LS1 18/11: start/pause ghi bằng updateMany rồi đọc lại - mặc định trả đúng giá trị test cũ đặt cho `update`
        // (không ghi nhận thành 1 lần gọi update).
        findUniqueOrThrow: jest.fn((...args: unknown[]) => {
          const impl = prisma.productionOrder.update.getMockImplementation() as
            ((...a: unknown[]) => unknown) | undefined;
          return impl ? impl(...args) : Promise.resolve(undefined);
        }),
        findMany: jest.fn(),
        count: jest.fn(),
      },
      cuttingProposal: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn(),
      },
      auditLog: { create: jest.fn() },
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn((cb: (t: unknown) => unknown) => cb(tx)),
    };
    cls = { isActive: jest.fn().mockReturnValue(false), get: jest.fn(), getId: jest.fn() };
    notifications = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue(undefined),
    };
    stockReservationsService = {
      releaseByProductionInvoice: jest.fn().mockResolvedValue(0),
      releaseByRef: jest.fn().mockResolvedValue(undefined),
    };
    segmentStockService = {
      releaseOrderHoldings: jest.fn().mockResolvedValue({ releasedQty: 0, reservationCount: 0 }),
    };
    realtime = { publishEntityChanged: jest.fn() };
    // Mặc định mọi lệnh của PI đã Kết thúc và không SKU nào thiếu lệnh - test riêng của nhả giữ chỗ tự override.
    prisma.productionOrder.findMany.mockResolvedValue([{ floorStage: 'FINISHED' }]);
    prisma.productionInvoiceItem.findUniqueOrThrow.mockResolvedValue({ productionInvoiceId: 500n });
    service = new ProductionOrdersService(
      prisma as unknown as PrismaServiceType,
      cls as unknown as ClsService<AppClsStore>,
      notifications as unknown as NotificationsService,
      stockReservationsService as unknown as StockReservationsService,
      makeScope(),
      segmentStockService as unknown as SegmentStockService,
      realtime as unknown as RealtimeService,
    );
    // Mặc định không có bản ACTIVE nào khớp -> bomOutOfDate=false, không phá các test không quan
    // tâm field này - test riêng của bomOutOfDate tự override lại mock này.
    prisma.bomRevision.findMany.mockResolvedValue([]);
  });

  // Loại dây/nệm Sales chọn phải khớp tick của bản định mức sắp ghim (bom_option) - kiểm TRƯỚC khi
  // ghi APPROVED để sai lệch chặn đúng hành động duyệt (409).
  describe('assertChoiceMatchesRevision', () => {
    const opt = (kind: 'WIRE' | 'CUSHION', materialId: bigint) => ({ kind, materialId });

    it('bản không có tick và dòng không chọn gì: qua (SKU không dùng tính năng này)', async () => {
      prisma.bomRevision.findFirst.mockResolvedValue(activeRevision);

      await expect(
        service.assertChoiceMatchesRevision(2n, undefined, { wireMaterialId: null }, 'Dòng 1'),
      ).resolves.toBeUndefined();
    });

    it('bản có tick dây mà dòng chưa chọn dây -> 409', async () => {
      prisma.bomRevision.findFirst.mockResolvedValue(activeRevision);
      prisma.bomOption.findMany.mockResolvedValue([opt('WIRE', 60n), opt('WIRE', 61n)]);

      await expect(
        service.assertChoiceMatchesRevision(2n, undefined, {}, 'Dòng 1'),
      ).rejects.toThrow(/chưa chọn màu dây/);
    });

    it('dây đã chọn không nằm trong tick của bản ghim -> 409', async () => {
      prisma.bomOption.findMany.mockResolvedValue([opt('WIRE', 60n)]);

      await expect(
        service.assertChoiceMatchesRevision(2n, 7n, { wireMaterialId: 99n }, 'Dòng 1'),
      ).rejects.toThrow(ConflictException);
      // Bản ghim sẵn (phương án cắt tính sẵn): đối chiếu ĐÚNG bản đó, không tra lại bản ACTIVE.
      expect(prisma.bomRevision.findFirst).not.toHaveBeenCalled();
      expect(prisma.bomOption.findMany).toHaveBeenCalledWith({
        where: { bomRevisionId: 7n },
        select: { kind: true, materialId: true },
      });
    });

    it('bản không có tick mà dòng vẫn mang lựa chọn -> 409', async () => {
      prisma.bomOption.findMany.mockResolvedValue([]);

      await expect(
        service.assertChoiceMatchesRevision(2n, 7n, { cushionMaterialId: 90n }, 'Dòng 1'),
      ).rejects.toThrow(/không có lựa chọn màu vải nệm/);
    });

    it('dây và nệm đều đúng tick: qua', async () => {
      prisma.bomOption.findMany.mockResolvedValue([opt('WIRE', 60n), opt('CUSHION', 90n)]);

      await expect(
        service.assertChoiceMatchesRevision(
          2n,
          7n,
          { wireMaterialId: 60n, cushionMaterialId: 90n },
          'Dòng 1',
        ),
      ).resolves.toBeUndefined();
    });

    it('không tìm thấy bản ACTIVE thì bỏ qua (assertActiveBomRevisionExists chặn riêng)', async () => {
      prisma.bomRevision.findFirst.mockResolvedValue(null);

      await expect(
        service.assertChoiceMatchesRevision(2n, undefined, { wireMaterialId: 60n }, 'Dòng 1'),
      ).resolves.toBeUndefined();
      expect(prisma.bomOption.findMany).not.toHaveBeenCalled();
    });
  });

  describe('createFromApproval', () => {
    it('derives poNumber from the sales order code + SKU sequence when the item is linked to one', async () => {
      prisma.bomRevision.findFirst.mockResolvedValue(activeRevision);
      prisma.productionInvoiceItem.findUniqueOrThrow.mockResolvedValue({
        salesOrderId: 31n,
        salesOrder: { orderCode: 'PO-31' },
      });
      const txOrder = {
        // 1 SKU của đơn này đã có PO trước đó
        findMany: jest.fn().mockResolvedValue([{ poNumber: 'PO-31-1' }]),
        create: jest.fn().mockResolvedValue(order({ poNumber: 'PO-31-2' })),
      };
      const lockTx = { productionOrder: txOrder, $executeRaw: jest.fn() };
      prisma.$transaction.mockImplementationOnce((cb: (t: unknown) => unknown) => cb(lockTx));

      const result = await service.createFromApproval(20n, 2n, 60);

      expect(prisma.bomRevision.findFirst).toHaveBeenCalledWith({
        where: { mfgProductId: 2n, status: BomRevisionStatus.ACTIVE },
      });
      // L1 16/11: khoá theo đơn bán TRƯỚC khi đọc số đã cấp.
      expect(lockTx.$executeRaw).toHaveBeenCalled();
      expect(lockTx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        txOrder.findMany.mock.invocationCallOrder[0],
      );
      expect(txOrder.findMany).toHaveBeenCalledWith({
        where: { productionInvoiceItem: { salesOrderId: 31n } },
        select: { poNumber: true },
      });
      expect(txOrder.create).toHaveBeenCalledWith({
        data: {
          poNumber: 'PO-31-2',
          productionInvoiceItemId: 20n,
          mfgProductId: 2n,
          bomRevisionId: 5n,
          quantity: 60,
          wireMaterialId: null,
          cushionMaterialId: null,
        },
      });
      expect(result.quantity).toBe(60);
    });

    it('L1 16/11: số thứ tự = số lớn nhất đã cấp + 1, không phải số lệnh đếm được + 1 (lệnh giữa bị xoá)', async () => {
      prisma.bomRevision.findFirst.mockResolvedValue(activeRevision);
      prisma.productionInvoiceItem.findUniqueOrThrow.mockResolvedValue({
        salesOrderId: 31n,
        salesOrder: { orderCode: 'PO-31' },
      });
      // Còn -1 và -3 (-2 đã bị xoá): đếm +1 cũ ra -3 -> trùng; đúng phải là -4.
      const txOrder = {
        findMany: jest.fn().mockResolvedValue([{ poNumber: 'PO-31-1' }, { poNumber: 'PO-31-3' }]),
        create: jest.fn().mockResolvedValue(order({ poNumber: 'PO-31-4' })),
      };
      prisma.$transaction.mockImplementationOnce((cb: (t: unknown) => unknown) =>
        cb({ productionOrder: txOrder, $executeRaw: jest.fn() }),
      );

      await service.createFromApproval(20n, 2n, 60);

      expect(txOrder.create).toHaveBeenCalledWith({
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
        data: expect.objectContaining({ poNumber: 'PO-31-4' }),
      });
    });

    it('falls back to "NB-{itemId}" when the item has no sales order', async () => {
      prisma.bomRevision.findFirst.mockResolvedValue(activeRevision);
      prisma.productionInvoiceItem.findUniqueOrThrow.mockResolvedValue({
        salesOrderId: null,
        salesOrder: null,
      });
      prisma.productionOrder.create.mockResolvedValue(order({ poNumber: 'NB-20' }));

      await service.createFromApproval(20n, 2n, 60);

      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.productionOrder.create).toHaveBeenCalledWith({
        data: {
          poNumber: 'NB-20',
          productionInvoiceItemId: 20n,
          mfgProductId: 2n,
          bomRevisionId: 5n,
          quantity: 60,
          wireMaterialId: null,
          cushionMaterialId: null,
        },
      });
    });

    it('chốt (snapshot) loại dây/nệm của dòng lệnh sản xuất vào ProductionOrder', async () => {
      prisma.bomRevision.findFirst.mockResolvedValue(activeRevision);
      prisma.productionInvoiceItem.findUniqueOrThrow.mockResolvedValue({
        salesOrderId: null,
        salesOrder: null,
        wireMaterialId: 60n,
        cushionMaterialId: 90n,
      });
      prisma.productionOrder.create.mockResolvedValue(order({ poNumber: 'NB-20' }));

      await service.createFromApproval(20n, 2n, 60);

      expect(prisma.productionOrder.create).toHaveBeenCalledWith({
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
        data: expect.objectContaining({ wireMaterialId: 60n, cushionMaterialId: 90n }),
      });
    });

    it('throws NotFoundException when the product has no ACTIVE bom revision', async () => {
      prisma.bomRevision.findFirst.mockResolvedValue(null);

      await expect(service.createFromApproval(20n, 2n, 60)).rejects.toThrow(NotFoundException);
      expect(prisma.productionOrder.create).not.toHaveBeenCalled();
    });
  });

  describe('assertActiveBomRevisionExists — D.p1-bom-check', () => {
    it('resolves silently when an ACTIVE bom revision exists', async () => {
      prisma.bomRevision.findFirst.mockResolvedValue(activeRevision);

      await expect(service.assertActiveBomRevisionExists(2n)).resolves.toBeUndefined();
    });

    it('throws ConflictException (not NotFoundException) when no ACTIVE bom revision exists', async () => {
      prisma.bomRevision.findFirst.mockResolvedValue(null);

      await expect(service.assertActiveBomRevisionExists(2n)).rejects.toThrow(ConflictException);
      expect(prisma.bomRevision.findFirst).toHaveBeenCalledWith({
        where: { mfgProductId: 2n, status: BomRevisionStatus.ACTIVE },
      });
    });
  });

  describe('findOne', () => {
    it('returns the mapped response dto, including the sales order code', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order());
      prisma.bomRevision.findMany.mockResolvedValue([{ id: 5n, mfgProductId: 2n }]);

      const result = await service.findOne('9');

      expect(result.id).toBe('9');
      expect(result.poNumber).toBe('PO-31-1');
      expect(result.salesOrderCode).toBe('PO-31');
      expect(result.productionInvoiceId).toBe('500');
      expect(result.piCode).toBe('PI-2026-001');
      expect(result.mfgProductId).toBe('2');
    });

    it('returns null salesOrderCode when the item has no sales order', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(
        order({
          productionInvoiceItem: {
            salesOrder: null,
            productionInvoice: { id: 500n, code: 'PI-2026-001' },
            deliveryDeadline: null,
            stages: [],
          },
        }),
      );
      prisma.bomRevision.findMany.mockResolvedValue([{ id: 5n, mfgProductId: 2n }]);

      const result = await service.findOne('9');

      expect(result.salesOrderCode).toBeNull();
    });

    it('throws NotFoundException when not found', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(null);

      await expect(service.findOne('999')).rejects.toThrow(NotFoundException);
    });

    // 2026-09-12: FE (core.tsx fetchHanSonRows()) đọc field này để hiện "Deadline" thật ở màn
    // Hàn/Sơn (trước đây hard-code '—' vì ProductionOrder tự nó không có cột deadline).
    it('maps productionInvoiceItem.stages through unchanged (FE tự lọc đúng stageType cần dùng)', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(
        order({
          productionInvoiceItem: {
            salesOrder: { orderCode: 'PO-31' },
            productionInvoice: { id: 500n, code: 'PI-2026-001' },
            deliveryDeadline: new Date('2026-09-01'),
            stages: [
              { stageType: 'FRAME_HAN', deadline: new Date('2026-06-25') },
              { stageType: 'FRAME_SON', deadline: new Date('2026-06-28') },
            ],
          },
        }),
      );
      prisma.bomRevision.findMany.mockResolvedValue([{ id: 5n, mfgProductId: 2n }]);

      const result = await service.findOne('9');

      expect(result.stages).toEqual([
        { stageType: 'FRAME_HAN', deadline: new Date('2026-06-25') },
        { stageType: 'FRAME_SON', deadline: new Date('2026-06-28') },
      ]);
    });

    // 2026-09-11: ProductionOrder.bomRevisionId ghim tại thời điểm duyệt - nếu sản phẩm có bản
    // BOM mới hơn được duyệt SAU đó (mfgProduct dùng chung cho nhiều PlanForm/lệnh sản xuất),
    // lệnh cũ không tự đồng bộ theo (xem changelog-2026-09-11-bom-revision-ghim-cu-canh-bao.md).
    // `bomOutOfDate` chỉ để FE cảnh báo, KHÔNG tự đổi bomRevisionId nào.
    it('bomOutOfDate = true khi bomRevisionId đã ghim KHÁC bản ACTIVE hiện tại của sản phẩm', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ bomRevisionId: 5n }));
      // Bản ACTIVE hiện tại của mfgProductId=2 giờ là revision 9 (khác 5 đã ghim).
      prisma.bomRevision.findMany.mockResolvedValue([{ id: 9n, mfgProductId: 2n }]);

      const result = await service.findOne('9');

      expect(result.bomOutOfDate).toBe(true);
    });

    it('bomOutOfDate = false khi bomRevisionId đã ghim vẫn đúng bản ACTIVE hiện tại', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ bomRevisionId: 5n }));
      prisma.bomRevision.findMany.mockResolvedValue([{ id: 5n, mfgProductId: 2n }]);

      const result = await service.findOne('9');

      expect(result.bomOutOfDate).toBe(false);
    });

    it('bomOutOfDate = false khi sản phẩm không còn bản ACTIVE nào (không có gì để so sánh)', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ bomRevisionId: 5n }));
      prisma.bomRevision.findMany.mockResolvedValue([]);

      const result = await service.findOne('9');

      expect(result.bomOutOfDate).toBe(false);
    });
  });

  // Đọc data đã truyền vào update() qua ép kiểu tường minh (không đọc thẳng .mock.calls[0][0]
  // dạng any) - cùng idiom tránh no-unsafe-assignment/no-unsafe-member-access của eslint dự án.
  function updateDataArg(): Record<string, unknown> {
    const call = prisma.productionOrder.update.mock.calls[0] as [{ data: Record<string, unknown> }];
    return call[0].data;
  }

  function updateManyArg(): { where: Record<string, unknown>; data: Record<string, unknown> } {
    const call = prisma.productionOrder.updateMany.mock.calls[0] as [
      { where: Record<string, unknown>; data: Record<string, unknown> },
    ];
    return call[0];
  }

  describe('startFloor — QLSX "Bắt đầu" (2026-08-31, floorStage độc lập với status)', () => {
    it('moves PENDING to ACTIVE and stamps floorStartedAt the first time (ghi có điều kiện PENDING)', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'PENDING' }));
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValue(
        order({ floorStage: 'ACTIVE', floorStartedAt: new Date() }),
      );

      const result = await service.startFloor('9');

      const { where, data } = updateManyArg();
      expect(where).toStrictEqual({ id: 9n, floorStage: 'PENDING' });
      expect(data.floorStage).toBe('ACTIVE');
      expect(data.floorStartedAt).toBeInstanceOf(Date);
      expect(result.floorStage).toBe('ACTIVE');
    });

    it('is idempotent - re-starting an already ACTIVE order does not overwrite floorStartedAt', async () => {
      const startedAt = new Date('2026-08-30T00:00:00Z');
      prisma.productionOrder.findUnique.mockResolvedValue(
        order({ floorStage: 'ACTIVE', floorStartedAt: startedAt }),
      );
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValue(
        order({ floorStage: 'ACTIVE', floorStartedAt: startedAt }),
      );

      await service.startFloor('9');

      expect(updateManyArg()).toStrictEqual({
        where: { id: 9n, floorStage: { in: ['PAUSED', 'ACTIVE'] } },
        data: { floorStage: 'ACTIVE' },
      });
    });

    it('does NOT touch `status` (mua vật tư/xuất sắt vẫn phụ thuộc status, không phụ thuộc floorStage)', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'PENDING' }));
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValue(order({ floorStage: 'ACTIVE' }));

      await service.startFloor('9');

      expect(updateManyArg().data).not.toHaveProperty('status');
    });

    it('LS1 18/11: lệnh đã Kết thúc KHÔNG mở lại được -> 409, không đụng PI', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'FINISHED' }));
      prisma.productionOrder.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.startFloor('9')).rejects.toThrow(/đã Kết thúc/);
      expect(prisma.productionInvoice.updateMany).not.toHaveBeenCalled();
    });

    it('LS1 18/11: tab khác vừa Kết thúc giữa lúc đọc và ghi (đọc PAUSED, ghi 0 dòng) -> 409', async () => {
      prisma.productionOrder.findUnique
        .mockResolvedValueOnce(order({ floorStage: 'PAUSED' }))
        .mockResolvedValueOnce({ floorStage: 'FINISHED' });
      prisma.productionOrder.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.startFloor('9')).rejects.toThrow(ConflictException);
    });

    it('throws NotFoundException when the order does not exist', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(null);

      await expect(service.startFloor('999')).rejects.toThrow(NotFoundException);
      expect(prisma.productionOrder.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('pauseFloor — QLSX "Tạm dừng" (chỉ từ ACTIVE, LS1 18/11)', () => {
    it('moves ACTIVE to PAUSED (ghi có điều kiện ACTIVE/PAUSED)', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'ACTIVE' }));
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValue(order({ floorStage: 'PAUSED' }));

      const result = await service.pauseFloor('9');

      expect(updateManyArg()).toStrictEqual({
        where: { id: 9n, floorStage: { in: ['ACTIVE', 'PAUSED'] } },
        data: { floorStage: 'PAUSED' },
      });
      expect(result.floorStage).toBe('PAUSED');
    });

    it('LS1 18/11: tab cũ bấm Tạm dừng lệnh đã Kết thúc -> 409, KHÔNG kéo về PAUSED', async () => {
      prisma.productionOrder.findUnique
        .mockResolvedValueOnce(order({ floorStage: 'ACTIVE' }))
        .mockResolvedValueOnce({ floorStage: 'FINISHED' });
      prisma.productionOrder.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.pauseFloor('9')).rejects.toThrow(/đã Kết thúc/);
      expect(prisma.productionOrder.findUniqueOrThrow).not.toHaveBeenCalled();
    });

    it('lệnh chưa bắt đầu (PENDING) không tạm dừng được -> 409', async () => {
      prisma.productionOrder.findUnique
        .mockResolvedValueOnce(order({ floorStage: 'PENDING' }))
        .mockResolvedValueOnce({ floorStage: 'PENDING' });
      prisma.productionOrder.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.pauseFloor('9')).rejects.toThrow(ConflictException);
    });

    it('throws NotFoundException when the order does not exist', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(null);

      await expect(service.pauseFloor('999')).rejects.toThrow(NotFoundException);
      expect(prisma.productionOrder.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('finishFloor — QLSX "Kết thúc" (bấm tự do, không kiểm tra tiến độ)', () => {
    it('moves any floorStage to FINISHED and stamps floorFinishedAt the first time', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(
        order({ floorStage: 'ACTIVE', floorFinishedAt: null }),
      );
      prisma.productionOrder.update.mockResolvedValue(
        order({ floorStage: 'FINISHED', floorFinishedAt: new Date() }),
      );

      const result = await service.finishFloor('9');

      const data = updateDataArg();
      expect(data.floorStage).toBe('FINISHED');
      expect(data.floorFinishedAt).toBeInstanceOf(Date);
      expect(result.floorStage).toBe('FINISHED');
    });

    it('allows finishing directly from PENDING (chưa từng Bắt đầu vẫn Kết thúc được tự do)', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(
        order({ floorStage: 'PENDING', floorFinishedAt: null }),
      );
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'FINISHED' }));

      await expect(service.finishFloor('9')).resolves.toBeDefined();
    });

    it('is idempotent - re-finishing does not overwrite floorFinishedAt', async () => {
      const finishedAt = new Date('2026-08-30T00:00:00Z');
      prisma.productionOrder.findUnique.mockResolvedValue(
        order({ floorStage: 'FINISHED', floorFinishedAt: finishedAt }),
      );
      prisma.productionOrder.update.mockResolvedValue(
        order({ floorStage: 'FINISHED', floorFinishedAt: finishedAt }),
      );

      await service.finishFloor('9');

      const data = updateDataArg();
      expect(data).toStrictEqual({ floorStage: 'FINISHED' });
    });

    // N1 (18/11/2026): tin nhắc "đã đóng gói đủ - bấm Kết thúc" tự đóng khi Kết thúc đúng SKU đó.
    it('Kết thúc -> resolve PI_ITEM_READY_TO_FINISH của đúng id SKU', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'ACTIVE' }));
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'FINISHED' }));

      await service.finishFloor('9');

      expect(notifications.resolve).toHaveBeenCalledWith({
        entityType: 'PRODUCTION_INVOICE_ITEM',
        entityId: '20',
        types: ['PI_ITEM_READY_TO_FINISH'],
      });
    });

    it('resolve tin lỗi -> vẫn Kết thúc được (best-effort, chỉ log)', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'ACTIVE' }));
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'FINISHED' }));
      notifications.resolve.mockRejectedValue(new Error('db down'));

      const result = await service.finishFloor('9');

      expect(result.floorStage).toBe('FINISHED');
    });

    it('throws NotFoundException when the order does not exist', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(null);

      await expect(service.finishFloor('999')).rejects.toThrow(NotFoundException);
      expect(prisma.productionOrder.update).not.toHaveBeenCalled();
      expect(stockReservationsService.releaseByProductionInvoice).not.toHaveBeenCalled();
    });

    // 2026-10-28: phần giữ chỗ dư của PI đã xong chặn oan PI khác -> nhả khi MỌI lệnh của PI đã Kết thúc.
    it('mọi lệnh của PI đã Kết thúc -> nhả giữ chỗ còn dư của PI đó', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'ACTIVE' }));
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'FINISHED' }));

      await service.finishFloor('9');

      expect(prisma.productionOrder.findMany).toHaveBeenCalledWith({
        where: { productionInvoiceItem: { productionInvoiceId: 500n } },
        select: { floorStage: true },
      });
      expect(stockReservationsService.releaseByProductionInvoice).toHaveBeenCalledWith(
        prisma,
        500n,
      );
    });

    it('PI còn lệnh chưa Kết thúc (vd PI gộp) -> CHƯA nhả giữ chỗ', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'ACTIVE' }));
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'FINISHED' }));
      prisma.productionOrder.findMany.mockResolvedValue([
        { floorStage: 'FINISHED' },
        { floorStage: 'PENDING' },
      ]);

      await service.finishFloor('9');

      expect(stockReservationsService.releaseByProductionInvoice).not.toHaveBeenCalled();
      expect(prisma.productionInvoice.updateMany).not.toHaveBeenCalled();
    });

    // 26/12/2026: SKU kia duyệt rồi mà tạo lệnh lỗi - ghi DONE là tổ Hàn / Sơn không thấy lệnh nữa, không nút nào đưa về được.
    it('còn SKU chưa huỷ chưa có lệnh sản xuất -> CHƯA nhả giữ chỗ, giữ đoạn, CHƯA ghi DONE', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'ACTIVE' }));
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'FINISHED' }));
      prisma.productionInvoiceItem.count.mockResolvedValue(1);

      await service.finishFloor('9');

      expect(prisma.productionInvoiceItem.count).toHaveBeenCalledWith({
        where: { productionInvoiceId: 500n, cancelledAt: null, productionOrder: { is: null } },
      });
      expect(stockReservationsService.releaseByProductionInvoice).not.toHaveBeenCalled();
      expect(segmentStockService.releaseOrderHoldings).not.toHaveBeenCalled();
      expect(prisma.productionInvoice.updateMany).not.toHaveBeenCalled();
    });

    it('mọi lệnh của PI đã Kết thúc -> PI PRODUCING chuyển DONE (16/11/2026)', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'ACTIVE' }));
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'FINISHED' }));

      await service.finishFloor('9');

      expect(prisma.productionInvoice.updateMany).toHaveBeenCalledWith({
        where: { id: 500n, status: 'PRODUCING' },
        data: { status: 'DONE' },
      });
    });

    it('ghi PI DONE lỗi -> vẫn nhả giữ chỗ (best-effort, chỉ log)', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'ACTIVE' }));
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'FINISHED' }));
      prisma.productionInvoice.updateMany.mockRejectedValue(new Error('db down'));

      await service.finishFloor('9');

      expect(stockReservationsService.releaseByProductionInvoice).toHaveBeenCalledWith(
        prisma,
        500n,
      );
    });

    it('nhả giữ chỗ lỗi -> vẫn Kết thúc bình thường (best-effort, chỉ log)', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'ACTIVE' }));
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'FINISHED' }));
      stockReservationsService.releaseByProductionInvoice.mockRejectedValue(new Error('db down'));

      const result = await service.finishFloor('9');

      expect(result.floorStage).toBe('FINISHED');
    });

    // 13/11/2026: giữ đoạn kho Phôi theo lệnh cũng nhả về dư khi lệnh kết thúc.
    it('mọi lệnh của PI đã Kết thúc -> nhả giữ đoạn đúng PI (trong 1 transaction)', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'ACTIVE' }));
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'FINISHED' }));

      await service.finishFloor('9');

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(segmentStockService.releaseOrderHoldings).toHaveBeenCalledWith(tx, {
        productionInvoiceId: 500n,
        actorId: null,
        reason: 'PI_FINISHED',
      });
    });

    it('PI còn lệnh chưa Kết thúc -> CHƯA nhả giữ đoạn', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'ACTIVE' }));
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'FINISHED' }));
      prisma.productionOrder.findMany.mockResolvedValue([
        { floorStage: 'FINISHED' },
        { floorStage: 'PENDING' },
      ]);

      await service.finishFloor('9');

      expect(segmentStockService.releaseOrderHoldings).not.toHaveBeenCalled();
    });

    it('nhả giữ đoạn lỗi -> vẫn Kết thúc và vẫn nhả giữ chỗ vật tư', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'ACTIVE' }));
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'FINISHED' }));
      segmentStockService.releaseOrderHoldings.mockRejectedValue(new Error('db down'));

      const result = await service.finishFloor('9');

      expect(result.floorStage).toBe('FINISHED');
      expect(stockReservationsService.releaseByProductionInvoice).toHaveBeenCalledWith(
        prisma,
        500n,
      );
    });

    it('nhả giữ chỗ vật tư lỗi -> vẫn nhả giữ đoạn', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'ACTIVE' }));
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'FINISHED' }));
      stockReservationsService.releaseByProductionInvoice.mockRejectedValue(new Error('db down'));

      await service.finishFloor('9');

      expect(segmentStockService.releaseOrderHoldings).toHaveBeenCalledTimes(1);
    });

    it('Tạm dừng/Bắt đầu KHÔNG nhả giữ chỗ (chỉ Kết thúc)', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'ACTIVE' }));
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'PAUSED' }));

      await service.pauseFloor('9');

      expect(stockReservationsService.releaseByProductionInvoice).not.toHaveBeenCalled();
    });
  });

  describe('đổi floorStage -> audit + thông báo tổ xưởng (P1 mục 31)', () => {
    const auditCalls = () => prisma.auditLog.create.mock.calls as unknown[][];

    it('Bắt đầu (PENDING -> ACTIVE): ghi audit và báo STARTED, đóng thông báo Tạm dừng cũ', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'PENDING' }));
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'ACTIVE' }));

      await service.startFloor('9');

      expect(auditCalls()).toHaveLength(1);
      expect(notifications.emit).toHaveBeenCalledWith('PRODUCTION_ORDER_FLOOR_STARTED', {
        entityId: '9',
        params: { piCode: 'PI-2026-001', poNumber: 'PO-31-1' },
      });
      expect(notifications.resolve).toHaveBeenCalledWith(
        expect.objectContaining({ types: ['PRODUCTION_ORDER_FLOOR_PAUSED'] }),
      );
    });

    it('Tiếp tục (PAUSED -> ACTIVE): báo RESUMED, không phải STARTED', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'PAUSED' }));
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'ACTIVE' }));

      await service.startFloor('9');

      expect(notifications.emit).toHaveBeenCalledWith(
        'PRODUCTION_ORDER_FLOOR_RESUMED',
        expect.anything(),
      );
    });

    it('Tạm dừng: báo PAUSED và KHÔNG đóng thông báo Tạm dừng', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'ACTIVE' }));
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'PAUSED' }));

      await service.pauseFloor('9');

      expect(notifications.emit).toHaveBeenCalledWith(
        'PRODUCTION_ORDER_FLOOR_PAUSED',
        expect.anything(),
      );
      expect(notifications.resolve).not.toHaveBeenCalled();
      expect(auditCalls()).toHaveLength(1);
    });

    it('Kết thúc: báo FINISHED và đóng thông báo Tạm dừng', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'ACTIVE' }));
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'FINISHED' }));

      await service.finishFloor('9');

      expect(notifications.emit).toHaveBeenCalledWith(
        'PRODUCTION_ORDER_FLOOR_FINISHED',
        expect.anything(),
      );
      expect(notifications.resolve).toHaveBeenCalled();
    });

    it('bấm lại cùng trạng thái (idempotent) KHÔNG ghi audit, KHÔNG báo', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'ACTIVE' }));
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'ACTIVE' }));

      await service.startFloor('9');

      expect(auditCalls()).toHaveLength(0);
      expect(notifications.emit).not.toHaveBeenCalled();
      expect(realtime.publishEntityChanged).not.toHaveBeenCalled();
    });

    // P1 (19/11): KCS không có PRODUCTION_ORDER:VIEW nên không nhận topic 'production-orders' -> đổi trạng thái xưởng phát
    // thêm FLOOR_REPORT (topic 'floor') để màn KCS tô xám / mở lại đợt của lệnh ngay.
    it.each([
      ['Tạm dừng', 'ACTIVE', 'PAUSED', (id: string) => service.pauseFloor(id)],
      ['Tiếp tục', 'PAUSED', 'ACTIVE', (id: string) => service.startFloor(id)],
      ['Kết thúc', 'ACTIVE', 'FINISHED', (id: string) => service.finishFloor(id)],
    ] as const)(
      'P1: %s phát FLOOR_REPORT (topic floor) cho màn KCS',
      async (_label, from, to, call) => {
        prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: from }));
        prisma.productionOrder.update.mockResolvedValue(order({ floorStage: to }));

        await call('9');

        expect(realtime.publishEntityChanged).toHaveBeenCalledWith(
          expect.objectContaining({ entity: 'FLOOR_REPORT', entityId: '9', action: 'UPDATED' }),
        );
      },
    );

    it('lỗi phát thông báo KHÔNG làm hỏng việc đổi trạng thái đã ghi', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'ACTIVE' }));
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'PAUSED' }));
      notifications.emit.mockRejectedValue(new Error('boom'));

      await expect(service.pauseFloor('9')).resolves.toMatchObject({ floorStage: 'PAUSED' });
    });
  });

  describe('resyncBom — "Nạp lại định mức" (2026-09-21, Việc 3b)', () => {
    const dto = { reason: 'Định mức sắt tròn Ø4 sửa lại đúng 60mm' };
    const newActiveRevision = { id: 7n, mfgProductId: 2n, status: BomRevisionStatus.ACTIVE };

    /** Tổ hợp mock cho ca ĐƯỢC PHÉP: 4 điều kiện đều qua. Test riêng từng điều kiện tự override
     *  lại đúng 1 mock để trượt, giữ nguyên phần còn lại. */
    function mockAllConditionsPass() {
      prisma.productionOrder.findUnique.mockResolvedValue(
        order({ status: 'RELEASED', floorStage: 'PENDING', bomRevisionId: 5n }),
      );
      prisma.cuttingProposal.findFirst.mockResolvedValue(null);
      // Rà soát 18/12 V1: ghi trong transaction.
      prisma.$transaction.mockImplementation((cb: (t: unknown) => unknown) => cb(prisma));
      prisma.bomRevision.findFirst.mockResolvedValue(newActiveRevision);
      prisma.productionOrder.updateMany.mockResolvedValue({ count: 1 });
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValue(
        order({ bomRevisionId: newActiveRevision.id }),
      );
    }

    it('rà soát 19/12: bấm "Bắt đầu" chen giữa lúc kiểm và lúc ghi (ghi có điều kiện trúng 0 dòng) -> 409, không ghi audit', async () => {
      mockAllConditionsPass();
      prisma.productionOrder.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.resyncBom('9', dto)).rejects.toThrow('vừa đổi');
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });

    it('26/12: khoá dòng lệnh TRƯỚC khi đổi định mức (xếp hàng với lượt lưu / duyệt bảng cắt nhập)', async () => {
      mockAllConditionsPass();
      await service.resyncBom('9', dto);
      const calls = prisma.$executeRaw.mock.calls as [TemplateStringsArray][];
      const lock = calls.findIndex(([sql]) => sql.join('').includes('"production_invoices"'));
      expect(lock).toBeGreaterThanOrEqual(0);
      expect(prisma.$executeRaw.mock.invocationCallOrder[lock]).toBeLessThan(
        prisma.productionOrder.updateMany.mock.invocationCallOrder[0],
      );
    });

    it('rà soát 18/12 V1: đang có lượt tính phương án cắt -> 409 chờ tính xong, không ghi', async () => {
      mockAllConditionsPass();
      prisma.cuttingProposal.findFirst
        .mockResolvedValueOnce(null) // APPROVED
        .mockResolvedValueOnce({ id: 77n }); // CALCULATING
      await expect(service.resyncBom('9', dto)).rejects.toThrow(
        'đang tính phương án cắt (lượt 77)',
      );
      expect(prisma.productionOrder.updateMany).not.toHaveBeenCalled();
    });

    it('rà soát 18/12 V1: bỏ phương án nháp tính theo bản cũ + nhả giữ chỗ, rồi gọi việc tính lại (có tính lại phương án)', async () => {
      mockAllConditionsPass();
      prisma.cuttingProposal.findMany.mockResolvedValue([{ id: 61n }]);
      const follow = jest.fn().mockResolvedValue(undefined);
      service.registerBomResyncedFollowUp(follow);
      await service.resyncBom('9', dto, 'u1');
      expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [61n] } },
        data: { status: CuttingProposalStatus.SUPERSEDED },
      });
      expect(stockReservationsService.releaseByRef).toHaveBeenCalledWith(prisma, {
        refType: 'CUTTING_PROPOSAL',
        refId: '61',
      });
      expect(follow).toHaveBeenCalledWith({
        productionOrderId: 9n,
        productionInvoiceId: 500n,
        recalcCutting: true,
        actorUserId: 'u1',
      });
    });

    it('rà soát 18/12 V1: phương án vừa được duyệt chen vào trước lúc ghi -> 409 trong transaction, không bỏ phương án nào', async () => {
      mockAllConditionsPass();
      prisma.cuttingProposal.findFirst
        .mockResolvedValueOnce(null) // APPROVED (ngoài transaction)
        .mockResolvedValueOnce(null) // CALCULATING
        .mockResolvedValueOnce({ id: 88n }); // APPROVED (trong transaction)
      await expect(service.resyncBom('9', dto)).rejects.toThrow(
        'vừa có phương án cắt 88 được duyệt',
      );
      expect(prisma.cuttingProposal.updateMany).not.toHaveBeenCalled();
    });

    it('rà soát 18/12 V1: việc tính lại lỗi -> lệnh vẫn đổi xong (không ném)', async () => {
      mockAllConditionsPass();
      service.registerBomResyncedFollowUp(jest.fn().mockRejectedValue(new Error('x')));
      await expect(service.resyncBom('9', dto)).resolves.toBeDefined();
    });

    it('đổi bomRevisionId sang bản ACTIVE mới và ghi audit log khi đủ cả 4 điều kiện', async () => {
      mockAllConditionsPass();

      const result = await service.resyncBom('9', dto);

      // Rà soát 19/12: ghi có điều kiện (vẫn RELEASED + PENDING + đúng bản cũ).
      expect(prisma.productionOrder.updateMany).toHaveBeenCalledWith({
        where: { id: 9n, status: 'RELEASED', floorStage: 'PENDING', bomRevisionId: 5n },
        data: { bomRevisionId: newActiveRevision.id },
      });
      expect(prisma.auditLog.create).toHaveBeenCalledWith({
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
        data: expect.objectContaining({
          tableName: 'ProductionOrder',
          recordId: '9',
          oldValue: { bomRevisionId: '5' },
          newValue: { bomRevisionId: '7', reason: dto.reason },
        }),
      });
      expect(result).toBeDefined();
    });

    it('chặn khi bản ACTIVE mới không còn loại dây lệnh đã chốt (không đổi ngầm làm mất định mức)', async () => {
      mockAllConditionsPass();
      prisma.productionOrder.findUnique.mockResolvedValue(order({ wireMaterialId: 60n }));
      // Bản mới chỉ còn tick dây 61 - dây 60 lệnh đã chọn biến mất.
      prisma.bomOption.findMany.mockResolvedValue([{ kind: 'WIRE', materialId: 61n }]);

      await expect(service.resyncBom('9', dto)).rejects.toThrow(/màu dây đã chọn không nằm/);
      expect(prisma.productionOrder.updateMany).not.toHaveBeenCalled();
    });

    it('chặn khi status không còn RELEASED', async () => {
      mockAllConditionsPass();
      prisma.productionOrder.findUnique.mockResolvedValue(order({ status: 'DONE' }));

      await expect(service.resyncBom('9', dto)).rejects.toThrow(ConflictException);
      expect(prisma.productionOrder.updateMany).not.toHaveBeenCalled();
    });

    it('chặn khi floorStage đã rời PENDING (xưởng đã bấm Bắt đầu)', async () => {
      mockAllConditionsPass();
      prisma.productionOrder.findUnique.mockResolvedValue(order({ floorStage: 'ACTIVE' }));

      await expect(service.resyncBom('9', dto)).rejects.toThrow(ConflictException);
      expect(prisma.productionOrder.updateMany).not.toHaveBeenCalled();
    });

    it('chặn khi đã có CuttingProposal APPROVED neo trực tiếp vào lệnh này (solo)', async () => {
      mockAllConditionsPass();
      prisma.cuttingProposal.findFirst.mockResolvedValue({ id: 42n });

      await expect(service.resyncBom('9', dto)).rejects.toThrow(ConflictException);
      expect(prisma.productionOrder.updateMany).not.toHaveBeenCalled();
    });

    it('kiểm cả 2 nhánh neo CuttingProposal (solo + PI gộp), không chỉ productionOrderId', async () => {
      mockAllConditionsPass();
      await service.resyncBom('9', dto);
      const call = prisma.cuttingProposal.findFirst.mock.calls[0] as unknown as [
        {
          where: {
            status: CuttingProposalStatus;
            OR: Array<{ productionOrderId?: bigint; productionInvoiceId?: bigint }>;
          };
        },
      ];
      expect(call[0].where.status).toBe(CuttingProposalStatus.APPROVED);
      expect(call[0].where.OR).toEqual(
        expect.arrayContaining([{ productionOrderId: 9n }, { productionInvoiceId: 500n }]),
      );
    });

    it('chặn khi sản phẩm không có bản ACTIVE nào', async () => {
      mockAllConditionsPass();
      prisma.bomRevision.findFirst.mockResolvedValue(null);

      await expect(service.resyncBom('9', dto)).rejects.toThrow(ConflictException);
      expect(prisma.productionOrder.updateMany).not.toHaveBeenCalled();
    });

    it('chặn khi lệnh đã bám đúng bản ACTIVE hiện tại (không có gì để nạp)', async () => {
      mockAllConditionsPass();
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 5n, mfgProductId: 2n });

      await expect(service.resyncBom('9', dto)).rejects.toThrow(ConflictException);
      expect(prisma.productionOrder.updateMany).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when the order does not exist', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(null);

      await expect(service.resyncBom('999', dto)).rejects.toThrow(NotFoundException);
      expect(prisma.productionOrder.updateMany).not.toHaveBeenCalled();
    });
  });

  // QLSX theo xưởng (2026-11-12): cổng xưởng chặn lệnh của xưởng khác.
  describe('cổng xưởng - QLSX chỉ thao tác lệnh của xưởng mình', () => {
    const phuAnOrder = (overrides: Record<string, unknown> = {}) =>
      order({
        productionInvoiceItem: { ...order().productionInvoiceItem, workshopId: 1n },
        ...overrides,
      });
    const phuocAnOrder = (overrides: Record<string, unknown> = {}) =>
      order({
        productionInvoiceItem: { ...order().productionInvoiceItem, workshopId: 2n },
        ...overrides,
      });

    it.each(['startFloor', 'pauseFloor', 'finishFloor'] as const)(
      '%s: QLSX Phước An bấm lệnh Phú An -> 403, không ghi gì',
      async (fn) => {
        prisma.productionOrder.findUnique.mockResolvedValue(phuAnOrder());

        await expect(service[fn]('9', 'qlsx-pa')).rejects.toThrow(ForbiddenException);
        expect(prisma.productionOrder.update).not.toHaveBeenCalled();
      },
    );

    it('QLSX Phú An cũng không bấm được lệnh Phước An (chỉ xem vì sơn nhờ)', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(phuocAnOrder());

      await expect(service.startFloor('9', 'qlsx-phu')).rejects.toThrow(ForbiddenException);
    });

    it('QLSX Phước An bấm lệnh Phước An -> được', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(phuocAnOrder());
      prisma.productionOrder.update.mockResolvedValue(phuocAnOrder({ floorStage: 'ACTIVE' }));

      const result = await service.startFloor('9', 'qlsx-pa');

      expect(result.floorStage).toBe('ACTIVE');
    });

    it('lệnh chưa có xưởng (dữ liệu cũ): QLSX có xưởng vẫn thao tác được', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(order());
      prisma.productionOrder.update.mockResolvedValue(order({ floorStage: 'PAUSED' }));

      await expect(service.pauseFloor('9', 'qlsx-pa')).resolves.toMatchObject({
        floorStage: 'PAUSED',
      });
    });

    it('user không giới hạn (không truyền userId / không gắn xưởng): thao tác mọi lệnh như cũ', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(phuAnOrder());
      prisma.productionOrder.update.mockResolvedValue(phuAnOrder({ floorStage: 'ACTIVE' }));

      await expect(service.startFloor('9')).resolves.toBeDefined();
      await expect(service.startFloor('9', 'khsx-khong-gan-xuong')).resolves.toBeDefined();
    });

    it('resyncBom: QLSX Phước An nạp lại định mức lệnh Phú An -> 403 trước khi kiểm điều kiện khác', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(phuAnOrder());

      await expect(
        service.resyncBom('9', { reason: 'Định mức sửa lại' }, 'qlsx-pa'),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.cuttingProposal.findFirst).not.toHaveBeenCalled();
      expect(prisma.productionOrder.update).not.toHaveBeenCalled();
    });
  });
});
