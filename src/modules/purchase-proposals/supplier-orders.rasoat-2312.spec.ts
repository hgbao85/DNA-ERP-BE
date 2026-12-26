import { Prisma, PurchaseProposalStatus, SupplierOrderStatus } from '../../generated/prisma/client';
import { DEFAULT_COUNTABLE_UNITS } from '../../common/utils/countable-unit.util';
import { SupplierOrdersService } from './supplier-orders.service';
import * as printModule from './supplier-order-print';

jest.mock('./supplier-order-print', () => {
  const actual =
    jest.requireActual<typeof import('./supplier-order-print')>('./supplier-order-print');
  return { ...actual, buildPrintRows: jest.fn(actual.buildPrintRows) };
});

const decimal = (n: number) => new Prisma.Decimal(n);
const { NEW, PURCHASING, PURCHASED } = PurchaseProposalStatus;

interface ItemView {
  id: string;
  purchaseQty: number;
  roundUpQty?: number;
  groupPurchaseQty?: number;
  groupKey?: string;
  warehouseCode?: string | null;
}

/**
 * Rà soát 23/12 (lỗi 1, 2, 4) ở mức service: approve ghi orderQty, đơn nháp (toDto), phiếu in.
 * Cách dựng mock theo supplier-orders.so-le.spec.ts.
 */
describe('SupplierOrdersService - rà soát 23/12 (lỗi 1, 2, 4)', () => {
  let service: SupplierOrdersService;
  let prisma: {
    supplier: { findUnique: jest.Mock };
    purchaseProposalItem: { findMany: jest.Mock; update: jest.Mock; create: jest.Mock };
    supplierOrder: { findUnique: jest.Mock; updateMany: jest.Mock };
    supplierOrderCounter: { findMany: jest.Mock };
    productionInvoice: { findMany: jest.Mock };
    productionInvoiceItem: { findMany: jest.Mock };
    purchaseProposal: { update: jest.Mock };
    systemConfig: { findUnique: jest.Mock };
    auditLog: { create: jest.Mock; findMany: jest.Mock };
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
  };

  const supplier = { id: 7n, name: 'Kim Phát', isActive: true, deletedAt: null };
  const material = (overrides: Record<string, unknown> = {}) => ({
    code: 'BI',
    name: 'Bì zipper',
    unit: 'Cái',
    buyerId: 'buyer-1',
    spec: null,
    purchaseRoundUp: null,
    purchaseWastePercentage: null,
    warehouse: { code: 'TP1' },
    ...overrides,
  });
  const item = (id: bigint, qty: number, overrides: Record<string, unknown> = {}) => ({
    id,
    proposalId: 300n,
    status: NEW,
    supplierOrderId: 90n,
    buyQty: decimal(qty),
    orderQty: null,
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
    material: material(),
    proposal: { productionInvoiceId: 50n },
    ...overrides,
  });
  const order = (items: unknown[], overrides: Record<string, unknown> = {}) => ({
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
    items,
    ...overrides,
  });
  /** Dòng đã nhận 1 phần / đủ rồi Đóng phần thiếu (PURCHASED + shortClosedAt). */
  const closed = (id: bigint, buy: number, received: number, overrides = {}) =>
    item(id, buy, {
      status: PURCHASED,
      receivedQty: decimal(received),
      shortClosedAt: new Date('2026-12-23T01:00:00Z'),
      shortClosedQty: decimal(buy - received),
      ...overrides,
    });

  beforeEach(() => {
    jest.clearAllMocks();
    prisma = {
      supplier: { findUnique: jest.fn().mockResolvedValue(supplier) },
      purchaseProposalItem: {
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
        create: jest.fn().mockResolvedValue({ id: 999n }),
      },
      supplierOrder: {
        findUnique: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      supplierOrderCounter: { findMany: jest.fn().mockResolvedValue([]) },
      productionInvoice: {
        findMany: jest.fn().mockResolvedValue([{ id: 50n, code: 'PI-2026-031' }]),
      },
      productionInvoiceItem: { findMany: jest.fn().mockResolvedValue([]) },
      purchaseProposal: { update: jest.fn() },
      systemConfig: {
        findUnique: jest.fn().mockResolvedValue({ countableUnits: [...DEFAULT_COUNTABLE_UNITS] }),
      },
      auditLog: { create: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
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
    };
    const countable = {
      list: jest.fn().mockResolvedValue([...DEFAULT_COUNTABLE_UNITS]),
      invalidate: jest.fn(),
    };
    const cls = { isActive: jest.fn().mockReturnValue(false), get: jest.fn(), getId: jest.fn() };
    const Ctor = SupplierOrdersService as unknown as new (...a: unknown[]) => SupplierOrdersService;
    service = new Ctor(prisma, proposals, cls, { publishEntityChanged: jest.fn() }, countable);
  });

  /** Các lần ghi orderQty (id, giá trị) trong approve. */
  const orderQtyWrites = () =>
    (
      prisma.purchaseProposalItem.update.mock.calls as {
        where: { id: bigint };
        data: { orderQty?: number };
      }[][]
    )
      .map((c) => c[0])
      .filter((a) => a.data.orderQty !== undefined)
      .map((a) => [a.where.id, Number(a.data.orderQty)] as const);

  const approve = () => service.approve('90', 'https://f/ky.pdf', 'buyer-1', ['PURCHASER']);

  describe('lỗi 1 - hàng về 2 kho thành phẩm: làm tròn riêng từng kho', () => {
    it('lỗi 1 approve: X(400n, 81,4, kho TP1) + Y(401n, 2.395,4, kho TP2) -> ghi 400n=82 và 401n=2396', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order([
          item(400n, 81.4, { receiveWarehouseCode: 'TP1' }),
          item(401n, 2395.4, { receiveWarehouseCode: 'TP2' }),
        ]),
      );
      prisma.purchaseProposalItem.findMany.mockResolvedValue([
        item(400n, 81.4, { status: PURCHASING, receiveWarehouseCode: 'TP1' }),
        item(401n, 2395.4, { status: PURCHASING, receiveWarehouseCode: 'TP2' }),
      ]);

      await approve();

      expect(orderQtyWrites()).toEqual([
        [400n, 82],
        [401n, 2396],
      ]);
    });

    it('không hồi quy: dòng receiveWarehouseCode null (kho mặc định TP1) + dòng ghi TP1 = cùng 1 kho -> ghi đúng 1 lần 401n=2.395,6', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order([item(400n, 81.4), item(401n, 2395.4, { receiveWarehouseCode: 'TP1' })]),
      );
      prisma.purchaseProposalItem.findMany.mockResolvedValue([
        item(400n, 81.4, { status: PURCHASING }),
        item(401n, 2395.4, { status: PURCHASING, receiveWarehouseCode: 'TP1' }),
      ]);

      await approve();

      const writes = orderQtyWrites();
      expect(writes).toHaveLength(1);
      expect(writes[0][0]).toBe(401n);
      expect(writes[0][1]).toBeCloseTo(2395.6, 4);
    });

    it('lỗi 1 toDto đơn nháp: roundUpQty 0,6 / purchaseQty 82 và 2396 / groupPurchaseQty từng kho / warehouseCode / groupKey khác nhau', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order([
          item(400n, 81.4, { receiveWarehouseCode: 'TP1' }),
          item(401n, 2395.4, { receiveWarehouseCode: 'TP2' }),
        ]),
      );
      const res = await service.findOne('90');
      const [x, y] = res.items as ItemView[];
      expect(x).toMatchObject({
        roundUpQty: 0.6,
        purchaseQty: 82,
        groupPurchaseQty: 82,
        warehouseCode: 'TP1',
      });
      expect(y).toMatchObject({
        roundUpQty: 0.6,
        purchaseQty: 2396,
        groupPurchaseQty: 2396,
        warehouseCode: 'TP2',
      });
      expect(x.groupKey).not.toBe(y.groupKey);
    });

    it('lỗi 1 print đơn nháp: phiếu gom theo vật tư, 1 dòng, đề xuất 2478, ghi chú "Làm tròn lên +1,2"', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order([
          item(400n, 81.4, { receiveWarehouseCode: 'TP1' }),
          item(401n, 2395.4, { receiveWarehouseCode: 'TP2' }),
        ]),
      );
      await service.print('90', 'buyer-1', ['PURCHASER']);
      const rows = (printModule.buildPrintRows as jest.Mock).mock.results[0].value as {
        proposedQty: number;
        note: string;
      }[];
      expect(rows).toHaveLength(1);
      expect(rows[0].proposedQty).toBe(2478);
      expect(rows[0].note).toMatch(/Làm tròn lên \+1[.,]2/);
    });
  });

  describe('lỗi 2 - dòng đã Đóng phần thiếu tính theo số đã nhận', () => {
    it('lỗi 2a approve: A PURCHASED (đặt 1,4, nhận 1, đã đóng) + B 1,6 -> B = 2', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order([closed(400n, 1.4, 1), item(401n, 1.6)]),
      );
      prisma.purchaseProposalItem.findMany.mockResolvedValue([
        closed(400n, 1.4, 1),
        item(401n, 1.6, { status: PURCHASING }),
      ]);
      await approve();
      expect(orderQtyWrites()).toEqual([[401n, 2]]);
    });

    it('lỗi 2b approve sau Thay phiếu (đã hoàn chênh cũ): A PURCHASED 1,4 nhận 1 + B 1,4 -> B = 2', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order([closed(400n, 1.4, 1), item(401n, 1.4)]),
      );
      prisma.purchaseProposalItem.findMany.mockResolvedValue([
        closed(400n, 1.4, 1),
        item(401n, 1.4, { status: PURCHASING }),
      ]);
      await approve();
      expect(orderQtyWrites()).toEqual([[401n, 2]]);
    });

    it('lỗi 2c approve: dòng đóng là dòng id lớn (B 401n PURCHASED nhận 1) + A 400n chưa ký 1,4 -> A = 2', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order([item(400n, 1.4), closed(401n, 1.4, 1, { orderQty: decimal(1.6) })]),
      );
      prisma.purchaseProposalItem.findMany.mockResolvedValue([
        item(400n, 1.4, { status: PURCHASING }),
        closed(401n, 1.4, 1, { orderQty: decimal(1.6) }),
      ]);
      await approve();
      expect(orderQtyWrites()).toEqual([[400n, 2]]);
    });

    it('lỗi 2d approve: dòng nhận vượt rồi xong (đặt 1,4, nhận 2) + B 1,6 -> B = 2', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order([closed(400n, 1.4, 2), item(401n, 1.6)]),
      );
      prisma.purchaseProposalItem.findMany.mockResolvedValue([
        closed(400n, 1.4, 2),
        item(401n, 1.6, { status: PURCHASING }),
      ]);
      await approve();
      expect(orderQtyWrites()).toEqual([[401n, 2]]);
    });

    it('không hồi quy: A PURCHASING đã ký, nhận 1 phần, không mở lại (1,4) + B 1,6 -> tổng 3 nguyên, không ghi gì', async () => {
      const a = item(400n, 1.4, { status: PURCHASING, receivedQty: decimal(1) });
      prisma.supplierOrder.findUnique.mockResolvedValue(order([a, item(401n, 1.6)]));
      prisma.purchaseProposalItem.findMany.mockResolvedValue([
        a,
        item(401n, 1.6, { status: PURCHASING }),
      ]);
      await approve();
      expect(orderQtyWrites()).toEqual([]);
    });

    it('lỗi 2 toDto đơn nháp sau Thay phiếu: A PURCHASED nhận 1 + B NEW 1,6 -> B roundUpQty 0,4 / purchaseQty 2; groupPurchaseQty 3 cả 2 dòng', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order([closed(400n, 1.4, 1), item(401n, 1.6)]),
      );
      const res = await service.findOne('90');
      const byId = new Map((res.items as ItemView[]).map((i) => [i.id, i]));
      expect(byId.get('401')).toMatchObject({ roundUpQty: 0.4, purchaseQty: 2 });
      expect(byId.get('400')?.groupPurchaseQty).toBe(3);
      expect(byId.get('401')?.groupPurchaseQty).toBe(3);
    });
  });

  describe('vòng 2 - T1: tổng nhóm theo số đã nhận chỉ khi đơn còn NHÁP', () => {
    const kg = { material: material({ unit: 'Kg' }) };

    it('T1: đơn APPROVED, dòng A PURCHASED nhận vượt (đặt 5, nhận 7) + B 3 -> groupPurchaseQty = tổng Số mua = 8 cả 2 dòng', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order(
          [
            item(400n, 5, { ...kg, status: PURCHASED, receivedQty: decimal(7) }),
            item(401n, 3, { ...kg, status: PURCHASING }),
          ],
          { status: SupplierOrderStatus.APPROVED },
        ),
      );
      const res = await service.findOne('90');
      for (const it of res.items as ItemView[]) {
        expect(it.groupPurchaseQty).toBe(8);
      }
    });

    it('T1: đơn APPROVED, dòng A đã Đóng phần thiếu (đặt 5, nhận 2) + B 3 -> groupPurchaseQty vẫn 8', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order([closed(400n, 5, 2, kg), item(401n, 3, { ...kg, status: PURCHASING })], {
          status: SupplierOrderStatus.APPROVED,
        }),
      );
      const res = await service.findOne('90');
      for (const it of res.items as ItemView[]) {
        expect(it.groupPurchaseQty).toBe(8);
      }
    });

    it('không hồi quy: đơn DRAFT, A đã Đóng phần thiếu (đặt 5, nhận 2) + B 3 -> groupPurchaseQty theo số đã nhận = 5', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order([closed(400n, 5, 2, kg), item(401n, 3, kg)]),
      );
      const res = await service.findOne('90');
      for (const it of res.items as ItemView[]) {
        expect(it.groupPurchaseQty).toBe(5);
      }
    });
  });

  describe('lỗi 4 - bỏ phần lố nhỏ khi làm tròn mua', () => {
    const three = () => [item(400n, 0.6667), item(401n, 0.6667), item(402n, 0.6667)];

    it('lỗi 4 approve: 3 dòng 0,6667 Cái (tổng 2,0001) -> không ghi orderQty', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(order(three()));
      prisma.purchaseProposalItem.findMany.mockResolvedValue(
        three().map((i) => ({ ...i, status: PURCHASING })),
      );
      await approve();
      expect(orderQtyWrites()).toEqual([]);
    });

    it('lỗi 4 toDto đơn nháp: 3 dòng 0,6667 -> roundUpQty 0, groupPurchaseQty 2', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(order(three()));
      const res = await service.findOne('90');
      for (const it of res.items as ItemView[]) {
        expect(it.roundUpQty).toBe(0);
        expect(it.groupPurchaseQty).toBe(2);
      }
    });

    it('lỗi 4 print: 3 dòng 0,6667 Cái -> proposedQty 2, không ghi chú làm tròn', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(order(three()));
      await service.print('90', 'buyer-1', ['PURCHASER']);
      const rows = (printModule.buildPrintRows as jest.Mock).mock.results[0].value as {
        proposedQty: number;
        note: string;
      }[];
      expect(rows[0].proposedQty).toBe(2);
      expect(rows[0].note).not.toMatch(/Làm tròn/);
    });
  });
});
