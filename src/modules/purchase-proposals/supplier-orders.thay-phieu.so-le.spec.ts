import { Prisma, PurchaseProposalStatus, SupplierOrderStatus } from '../../generated/prisma/client';
import { DEFAULT_COUNTABLE_UNITS } from '../../common/utils/countable-unit.util';
import { SupplierOrdersService } from './supplier-orders.service';

const decimal = (n: number) => new Prisma.Decimal(n);

/**
 * Số lẻ hàng đếm - lỗi QA 22/12: Thay phiếu rồi gỡ dòng thì phần chênh làm tròn cũ bị làm tròn chồng.
 * Hành vi sau sửa: revise trả orderQty của dòng mở lại về `before` của lần làm tròn gần nhất (audit
 * supplier-order-rounded); before = buyQty thì ghi null; chỉ trả khi orderQty hiện tại = after (người mua sửa tay thì giữ).
 */
describe('SupplierOrdersService.revise - trả phần chênh làm tròn cũ (Thay phiếu)', () => {
  let service: SupplierOrdersService;
  let prisma: {
    supplier: { findUnique: jest.Mock };
    purchaseProposalItem: { findMany: jest.Mock; update: jest.Mock; updateMany: jest.Mock };
    supplierOrder: { findUnique: jest.Mock; updateMany: jest.Mock };
    auditLog: { create: jest.Mock; findMany: jest.Mock; findFirst: jest.Mock };
    productionInvoice: { findMany: jest.Mock };
    productionInvoiceItem: { findMany: jest.Mock };
    purchaseProposal: { update: jest.Mock };
    systemConfig: { findUnique: jest.Mock };
    $queryRaw: jest.Mock;
    $executeRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let proposals: { afterSupplierOrderRevised: jest.Mock };

  const supplier = { id: 7n, name: 'Kim Phát', isActive: true, deletedAt: null };
  const item = (id: bigint, buyQty: number, orderQty: number | null) => ({
    id,
    proposalId: 300n,
    status: PurchaseProposalStatus.PURCHASING,
    supplierOrderId: 90n,
    buyQty: decimal(buyQty),
    orderQty: orderQty === null ? null : decimal(orderQty),
    actualStock: decimal(0),
    requiredQty: null,
    appliedWastePct: null,
    receivedQty: decimal(0),
    stockLengthMm: null,
    spec: null,
    materialId: 30n,
    receiveWarehouseCode: null,
    shortClosedQty: null,
    shortCloseReason: null,
    shortClosedAt: null,
    material: {
      code: 'GIAY-A4',
      name: 'Giấy A4',
      unit: 'Cái',
      buyerId: 'buyer-1',
      spec: null,
      purchaseRoundUp: null,
      purchaseWastePercentage: null,
    },
    proposal: { productionInvoiceId: 50n },
  });
  const approvedOrder = (items: unknown[]) => ({
    id: 90n,
    supplierId: 7n,
    year: 2026,
    seq: 53,
    status: SupplierOrderStatus.APPROVED,
    createdById: 'buyer-1',
    approvalFileUrl: 'https://f/ky.pdf',
    approvedAt: new Date('2026-12-01T03:00:00Z'),
    cancelledAt: null,
    cancelReason: null,
    revision: 0,
    revisedAt: null,
    reviseReason: null,
    createdAt: new Date('2026-11-04T03:00:00Z'),
    supplier,
    createdBy: { firstName: 'A', lastName: 'Người mua' },
    items,
  });

  /** Audit làm tròn lúc duyệt: B (id 11) từ 0,1 lên 1,05. */
  const roundedAudit = {
    id: 1n,
    action: 'UPDATE',
    tableName: 'SupplierOrder',
    recordId: '90',
    oldValue: null,
    newValue: {
      event: 'supplier-order-rounded',
      items: [{ itemId: '11', materialCode: 'GIAY-A4', delta: 0.95, before: 0.1, after: 1.05 }],
    },
    createdAt: new Date('2026-12-01T03:00:00Z'),
  };

  /** Mọi lần ghi orderQty = null cho dòng 11 (update hoặc updateMany). */
  const resetsOrderQtyOf11 = (): boolean => {
    const calls = [
      ...(prisma.purchaseProposalItem.update.mock.calls as unknown[][]),
      ...(prisma.purchaseProposalItem.updateMany.mock.calls as unknown[][]),
    ] as {
      where: { id?: bigint | { in: bigint[] } };
      data: { orderQty?: unknown };
    }[][];
    return calls.some(([a]) => {
      if (a.data.orderQty !== null) return false;
      const w = a.where.id;
      return typeof w === 'bigint' ? w === 11n : !!w && w.in.includes(11n);
    });
  };
  const touchesOrderQty = (): boolean =>
    (
      [
        ...(prisma.purchaseProposalItem.update.mock.calls as unknown[][]),
        ...(prisma.purchaseProposalItem.updateMany.mock.calls as unknown[][]),
      ] as { data: { orderQty?: unknown } }[][]
    ).some(([a]) => a.data.orderQty !== undefined);

  beforeEach(() => {
    jest.clearAllMocks();
    prisma = {
      supplier: { findUnique: jest.fn().mockResolvedValue(supplier) },
      purchaseProposalItem: {
        // Lần đọc "dòng vẫn chưa nhận sau khoá" (có where.id.in) trả cả 2 dòng; các lần khác (tính lại trạng thái) trả NEW.
        findMany: jest.fn((args: { where?: { id?: unknown } }) =>
          Promise.resolve(
            args.where?.id !== undefined
              ? [{ id: 10n }, { id: 11n }]
              : [{ status: PurchaseProposalStatus.NEW, purchasedAt: null }],
          ),
        ),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
      supplierOrder: {
        findUnique: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      auditLog: {
        create: jest.fn(),
        findMany: jest.fn().mockResolvedValue([roundedAudit]),
        findFirst: jest.fn().mockResolvedValue(roundedAudit),
      },
      productionInvoice: {
        findMany: jest.fn().mockResolvedValue([{ id: 50n, code: 'PI-2026-031' }]),
      },
      productionInvoiceItem: { findMany: jest.fn().mockResolvedValue([]) },
      purchaseProposal: { update: jest.fn() },
      systemConfig: {
        findUnique: jest.fn().mockResolvedValue({ countableUnits: [...DEFAULT_COUNTABLE_UNITS] }),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $executeRaw: jest.fn().mockResolvedValue(0),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
    };
    proposals = { afterSupplierOrderRevised: jest.fn().mockResolvedValue(undefined) };
    const countable = {
      list: jest.fn().mockResolvedValue([...DEFAULT_COUNTABLE_UNITS]),
      invalidate: jest.fn(),
    };
    const cls = { isActive: jest.fn().mockReturnValue(false), get: jest.fn(), getId: jest.fn() };
    const Ctor = SupplierOrdersService as unknown as new (...a: unknown[]) => SupplierOrdersService;
    service = new Ctor(prisma, proposals, cls, { publishEntityChanged: jest.fn() }, countable);
  });

  it('Thay phiếu: dòng B (before 0,1 = buyQty, after 1,05 = orderQty hiện tại) được đưa orderQty về null', async () => {
    prisma.supplierOrder.findUnique.mockResolvedValue(
      approvedOrder([item(10n, 0.95, null), item(11n, 0.1, 1.05)]),
    );

    await service.revise('90', 'Gỡ dòng A', 'buyer-1', ['PURCHASER']);

    expect(resetsOrderQtyOf11()).toBe(true);
  });

  it('25/12/2026: số cần vừa được nâng quá số trước khi làm tròn (0,1 -> 0,4): cũng về null, không ghi số mua thấp hơn số cần', async () => {
    prisma.supplierOrder.findUnique.mockResolvedValue(
      approvedOrder([item(10n, 0.95, null), item(11n, 0.4, 1.05)]),
    );

    await service.revise('90', 'Gỡ dòng A', 'buyer-1', ['PURCHASER']);

    expect(resetsOrderQtyOf11()).toBe(true);
  });

  it('người mua đã sửa tay orderQty (khác after trong audit): giữ nguyên, không ghi orderQty', async () => {
    prisma.supplierOrder.findUnique.mockResolvedValue(
      approvedOrder([item(10n, 0.95, null), item(11n, 0.1, 3)]),
    );

    await service.revise('90', 'Gỡ dòng A', 'buyer-1', ['PURCHASER']);

    expect(touchesOrderQty()).toBe(false);
  });
});
