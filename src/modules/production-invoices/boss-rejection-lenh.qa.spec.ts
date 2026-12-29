import { ConflictException } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { CuttingProposalsService } from '../cutting-proposals/cutting-proposals.service';
import { ProductionOrdersService } from '../production-orders/production-orders.service';
import { CloudinaryService } from '../uploads/cloudinary.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ConsumableMaterialPurchaseService } from './consumable-material-purchase.service';
import { MaterialYieldRecipePurchaseService } from './material-yield-recipe-purchase.service';
import { PieceMaterialYieldPurchaseService } from './piece-material-yield-purchase.service';
import { ProductionInvoicesService } from './production-invoices.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { ItemDeadlineWriter } from './item-deadline-writer.service';
import { DeadlineChangesService } from './deadline-changes/deadline-changes.service';
import { WorkshopScopeService } from '../../common/workshop-scope/workshop-scope.service';
import {
  RecordBossRejectionInput,
  recordBossRejection,
} from '../../common/utils/boss-rejection.util';

// Việc 7 (gói màn Sếp) - lịch sử "Giám đốc đã từ chối" phần LỆNH. Hàm ghi dùng chung được giả lập ở mức module:
// ở đây chỉ kiểm service GỌI đúng lúc, đúng dữ liệu (chụp trước khi xoá lệnh), trong transaction.
jest.mock('../../common/utils/boss-rejection.util', () => ({
  recordBossRejection: jest.fn(),
}));

const recordMock = recordBossRejection as jest.MockedFunction<typeof recordBossRejection>;

describe('Việc 7 - ghi lịch sử Giám đốc từ chối lệnh (rejectItem / rejectBatch)', () => {
  let service: ProductionInvoicesService;
  let events: string[];
  let prisma: {
    productionInvoice: { findUnique: jest.Mock; delete: jest.Mock };
    productionInvoiceItem: { updateMany: jest.Mock; findUnique: jest.Mock; count: jest.Mock };
    auditLog: { create: jest.Mock };
    $transaction: jest.Mock;
  };
  let cuttingProposalsService: { releaseForInvoice: jest.Mock; notifyImportsReturned: jest.Mock };
  let notificationsService: { emit: jest.Mock; resolve: jest.Mock };

  const customer = { name: 'Khách A' };
  const sku = (id: bigint, code: string, name: string) => ({
    id,
    factoryCode: code,
    name,
  });
  const item = (id: bigint, over: Record<string, unknown> = {}) => ({
    id,
    productionInvoiceId: 50n,
    mfgProductId: id,
    mfgProduct: sku(id, `SKU-${id}`, `Tên ${id}`),
    productVariantId: null,
    productVariant: null,
    quantity: 10,
    materialDeadline: null,
    finishedMaterialDeadline: null,
    deliveryDeadline: null,
    prodApprovalStatus: 'WAITING_BOSS',
    requestedAt: null,
    requestedById: null,
    warehouseCode: null,
    warehouseName: null,
    qlsxAt: null,
    qlsxById: null,
    decidedAt: null,
    decidedById: null,
    rejectReason: null,
    lsxCode: null,
    workshopId: null,
    workshop: null,
    stages: [],
    salesOrder: { orderCode: 'PO-1', customer },
    ...over,
  });
  const pi = (items: unknown[], over: Record<string, unknown> = {}) => ({
    id: 50n,
    code: 'PI-50',
    isMerged: true,
    salesOrderId: null,
    salesOrder: null,
    status: 'PLANNING',
    deadline: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    items,
    ...over,
  });

  const lastRecordInput = (): RecordBossRejectionInput => {
    const call = recordMock.mock.calls[0];
    return call[1];
  };

  beforeEach(() => {
    events = [];
    recordMock.mockReset();
    recordMock.mockImplementation(() => {
      events.push('record');
      return Promise.resolve(1n);
    });
    prisma = {
      productionInvoice: {
        findUnique: jest.fn(),
        delete: jest.fn().mockImplementation(() => {
          events.push('delete');
          return Promise.resolve({});
        }),
      },
      productionInvoiceItem: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
      },
      auditLog: { create: jest.fn() },
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma))),
    };
    cuttingProposalsService = {
      releaseForInvoice: jest.fn().mockResolvedValue([]),
      notifyImportsReturned: jest.fn().mockResolvedValue(undefined),
    };
    notificationsService = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue(undefined),
    };
    const cls = { isActive: jest.fn().mockReturnValue(false), get: jest.fn(), getId: jest.fn() };
    const realtimeStub = { publishEntityChanged: jest.fn(), publishNotificationCreated: jest.fn() };
    const workshopScope = new WorkshopScopeService(prisma as unknown as PrismaServiceType);
    jest.spyOn(workshopScope, 'getScope').mockResolvedValue({
      workshopId: null,
      workshopName: null,
      visibleWorkshopIds: null,
    });
    service = new ProductionInvoicesService(
      prisma as unknown as PrismaServiceType,
      {} as unknown as ProductionOrdersService,
      cuttingProposalsService as unknown as CuttingProposalsService,
      {} as unknown as PieceMaterialYieldPurchaseService,
      {} as unknown as ConsumableMaterialPurchaseService,
      {} as unknown as MaterialYieldRecipePurchaseService,
      cls as unknown as ClsService<AppClsStore>,
      { deleteByUrl: jest.fn() } as unknown as CloudinaryService,
      notificationsService as unknown as NotificationsService,
      realtimeStub as unknown as RealtimeService,
      new ItemDeadlineWriter(
        prisma as unknown as PrismaServiceType,
        cls as unknown as ClsService<AppClsStore>,
        notificationsService as unknown as NotificationsService,
      ),
      {
        previewEntries: jest.fn(),
        saveEntries: jest.fn(),
        pendingByItem: jest.fn().mockResolvedValue(new Map()),
      } as unknown as DeadlineChangesService,
      { afterWorkshopChanged: jest.fn(), notifyOutsourceMovesNeeded: jest.fn() } as never,
      workshopScope,
    );
  });

  it('AC-7.5: rejectBatch đợt gộp 3 SKU ghi ĐÚNG 1 dòng LENH, mã "LSX-A + LSX-B", đủ 3 SKU, chụp TRƯỚC khi xoá lệnh', async () => {
    prisma.productionInvoice.findUnique.mockResolvedValue(
      pi([
        item(20n, { lsxCode: 'LSX-A', quantity: 5 }),
        item(21n, { lsxCode: 'LSX-A', quantity: 7 }),
        item(22n, { lsxCode: 'LSX-B', quantity: 9 }),
      ]),
    );
    prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 3 });

    await service.rejectBatch('50', 'Hao cao', 'boss-1');

    expect(recordMock).toHaveBeenCalledTimes(1);
    const [txArg, input] = recordMock.mock.calls[0];
    expect(txArg).toBe(prisma); // cùng transaction với lần từ chối
    expect(input.kind).toBe('LENH');
    expect(input.lenhDisplayCode).toBe('LSX-A + LSX-B');
    expect(input.rejectedById).toBe('boss-1');
    expect(input.reason).toBe('Hao cao');
    expect(input.skus.map((s) => [s.skuCode, s.quantity])).toEqual([
      ['SKU-20', 5],
      ['SKU-21', 7],
      ['SKU-22', 9],
    ]);
    expect(input.skus[0]).toMatchObject({ skuName: 'Tên 20', poCode: 'PO-1' });
    expect(input.productionInvoiceItemIds).toEqual([20n, 21n, 22n]);
    // chụp trước khi lệnh bị xoá
    expect(events).toEqual(['record', 'delete']);
  });

  it('AC-7.5 (lý do): lý do có khoảng trắng 2 đầu vẫn ghi đúng sau khi cắt', async () => {
    prisma.productionInvoice.findUnique.mockResolvedValue(
      pi([item(20n, { lsxCode: 'LSX-A' }), item(21n, { lsxCode: 'LSX-B' })]),
    );
    prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 2 });

    await service.rejectBatch('50', '  Hao cao  ', 'boss-1');

    // Hàm ghi dùng chung trim (đã có spec riêng); service không được làm mất lý do.
    expect(String(lastRecordInput().reason).trim()).toBe('Hao cao');
  });

  it('AC-7.5b: rejectItem 1 SKU của lệnh thường còn SKU khác -> 1 dòng LENH mã LSX-C, đúng 1 SKU', async () => {
    const rejected = item(20n, {
      productionInvoiceId: 7n,
      lsxCode: 'LSX-C',
      salesOrder: { orderCode: 'PO-9', customer },
    });
    const other = item(21n, { productionInvoiceId: 7n, lsxCode: 'LSX-C' });
    prisma.productionInvoice.findUnique.mockResolvedValue(
      pi([rejected, other], { id: 7n, code: 'PI-7', isMerged: false, salesOrderId: 1n }),
    );
    prisma.productionInvoiceItem.findUnique.mockResolvedValue(rejected);
    prisma.productionInvoiceItem.count.mockResolvedValue(1); // lệnh còn SKU khác

    await service.rejectItem('7', '20', 'Sai PO', 'boss-1');

    expect(recordMock).toHaveBeenCalledTimes(1);
    const input = lastRecordInput();
    expect(input.kind).toBe('LENH');
    expect(input.lenhDisplayCode).toBe('LSX-C');
    expect(input.reason).toBe('Sai PO');
    expect(input.rejectedById).toBe('boss-1');
    expect(input.skus).toHaveLength(1);
    expect(input.skus[0]).toMatchObject({ skuCode: 'SKU-20', quantity: 10, poCode: 'PO-9' });
    expect(input.productionInvoiceItemIds).toEqual([20n]);
  });

  it('AC-7.5/7.6: rejectItem SKU cuối cùng (lệnh bị xoá) - dòng lịch sử ghi TRƯỚC khi xoá lệnh', async () => {
    const only = item(20n, { productionInvoiceId: 7n, lsxCode: 'LSX-D' });
    prisma.productionInvoice.findUnique.mockResolvedValue(
      pi([only], { id: 7n, code: 'PI-7', isMerged: false, salesOrderId: 1n }),
    );
    prisma.productionInvoiceItem.findUnique.mockResolvedValue(only);
    prisma.productionInvoiceItem.count.mockResolvedValue(0);

    await service.rejectItem('7', '20', 'Thiếu vật tư', 'boss-1');

    expect(lastRecordInput().lenhDisplayCode).toBe('LSX-D');
    expect(events).toEqual(['record', 'delete']);
  });

  it('AC-7.7: ghi lịch sử lỗi -> cả lần từ chối bị huỷ (lỗi nổi lên), không phát tin "Giám đốc từ chối"', async () => {
    prisma.productionInvoice.findUnique.mockResolvedValue(
      pi([item(20n, { lsxCode: 'LSX-A' }), item(21n, { lsxCode: 'LSX-B' })]),
    );
    prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 2 });
    recordMock.mockRejectedValue(new Error('insert lỗi'));

    await expect(service.rejectBatch('50', 'Hao cao', 'boss-1')).rejects.toThrow('insert lỗi');

    expect(prisma.$transaction).toHaveBeenCalled();
    expect(notificationsService.emit).not.toHaveBeenCalledWith(
      'PI_REJECTED_BY_BOSS',
      expect.anything(),
    );
  });

  it('AC-7.7 (rejectItem): ghi lịch sử lỗi -> lỗi nổi lên, không phát tin từ chối', async () => {
    const only = item(20n, { productionInvoiceId: 7n, lsxCode: 'LSX-D' });
    prisma.productionInvoice.findUnique.mockResolvedValue(
      pi([only], { id: 7n, code: 'PI-7', isMerged: false, salesOrderId: 1n }),
    );
    prisma.productionInvoiceItem.findUnique.mockResolvedValue(only);
    recordMock.mockRejectedValue(new Error('insert lỗi'));

    await expect(service.rejectItem('7', '20', 'x', 'boss-1')).rejects.toThrow('insert lỗi');
    expect(notificationsService.emit).not.toHaveBeenCalledWith(
      'PI_REJECTED_BY_BOSS',
      expect.anything(),
    );
  });

  it('AC-7.7 (race): từ chối bị 409 vì dòng đã bị xử lý -> KHÔNG có dòng lịch sử nào', async () => {
    prisma.productionInvoice.findUnique.mockResolvedValue(
      pi([item(20n, { lsxCode: 'LSX-A' }), item(21n, { lsxCode: 'LSX-B' })]),
    );
    prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 1 }); // chỉ 1/2 dòng còn chờ

    await expect(service.rejectBatch('50', 'Hao cao', 'boss-1')).rejects.toThrow(ConflictException);
    expect(recordMock).not.toHaveBeenCalled();
  });

  it('AC-7.9: QLSX từ chối cả phiếu (rejectBatchByQlsx) KHÔNG ghi lịch sử Giám đốc từ chối', async () => {
    prisma.productionInvoice.findUnique.mockResolvedValue(
      pi(
        [
          item(20n, { prodApprovalStatus: 'WAITING_QLSX', lsxCode: 'LSX-A' }),
          item(21n, { prodApprovalStatus: 'WAITING_QLSX', lsxCode: 'LSX-A' }),
        ],
        { isMerged: false },
      ),
    );
    prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 2 });

    await service.rejectBatchByQlsx('50', 'Không đủ kho', 'qlsx-1');

    expect(prisma.productionInvoice.delete).toHaveBeenCalled();
    expect(recordMock).not.toHaveBeenCalled();
  });

  it('AC-7.9: QLSX từ chối 1 SKU (rejectItemByQlsx) KHÔNG ghi lịch sử', async () => {
    const it20 = item(20n, {
      productionInvoiceId: 7n,
      prodApprovalStatus: 'WAITING_QLSX',
      lsxCode: 'LSX-A',
    });
    prisma.productionInvoice.findUnique.mockResolvedValue(
      pi([it20], { id: 7n, code: 'PI-7', isMerged: false, salesOrderId: 1n }),
    );
    prisma.productionInvoiceItem.findUnique.mockResolvedValue(it20);

    await service.rejectItemByQlsx('7', '20', 'Không đủ kho', 'qlsx-1');

    expect(recordMock).not.toHaveBeenCalled();
  });

  it('AC-7.9: KHSX trả lệnh về (returnUnsentByPlanner) KHÔNG ghi lịch sử', async () => {
    prisma.productionInvoice.findUnique.mockResolvedValue(
      pi([item(20n, { prodApprovalStatus: null }), item(21n, { prodApprovalStatus: 'REJECTED' })]),
    );
    prisma.productionInvoiceItem.updateMany.mockResolvedValue({ count: 2 });
    prisma.productionInvoiceItem.count.mockResolvedValue(0);

    await service.returnUnsentByPlanner('50', 'Đổi tổ hợp', 'khsx-1');

    expect(prisma.productionInvoice.delete).toHaveBeenCalled();
    expect(recordMock).not.toHaveBeenCalled();
  });
});
