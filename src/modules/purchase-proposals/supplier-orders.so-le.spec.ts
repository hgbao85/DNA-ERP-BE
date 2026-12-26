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

/** Dòng DTO nhìn theo contract mới (trường mới tuỳ chọn để spec chạy được cả trên code cũ). */
interface ItemView {
  id: string;
  purchaseQty: number;
  roundUpQty?: number;
  groupPurchaseQty?: number;
}

/**
 * Số lẻ hàng đếm - P1 (gom đơn NCC, làm tròn khi duyệt). Cách dựng mock theo supplier-orders.service.spec.ts.
 * Danh sách đơn vị đếm: mock cả CountableUnitsService (đối số cuối) lẫn systemConfig.findUnique để dev chọn đường đọc nào cũng chạy.
 */
describe('SupplierOrdersService - làm tròn gom đơn (P1, 22/12)', () => {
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
    code: 'GIAY-A4',
    name: 'Giấy A4',
    unit: 'Cái',
    buyerId: 'buyer-1',
    spec: null,
    purchaseRoundUp: null,
    purchaseWastePercentage: null,
    ...overrides,
  });
  const item = (id: bigint, qty: number, overrides: Record<string, unknown> = {}) => ({
    id,
    proposalId: 300n,
    status: PurchaseProposalStatus.NEW,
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

  describe('P1-AC3 hiện số đã tròn trên đơn nháp (không ghi DB)', () => {
    it('3 dòng Cái 0,4 + 0,4 + 0,4: dòng id lớn nhất mang chênh 0,8, nhóm = 2, DB không bị ghi', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order([item(400n, 0.4), item(401n, 0.4), item(402n, 0.4)]),
      );

      const res = await service.findOne('90');
      const byId = new Map((res.items as ItemView[]).map((i) => [i.id, i]));

      expect(byId.get('402')).toMatchObject({
        purchaseQty: 1.2,
        roundUpQty: 0.8,
        groupPurchaseQty: 2,
      });
      expect(byId.get('400')).toMatchObject({ purchaseQty: 0.4, roundUpQty: 0 });
      expect(byId.get('401')).toMatchObject({ purchaseQty: 0.4, roundUpQty: 0 });
      expect(byId.get('400')?.groupPurchaseQty).toBe(2);
      expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
      expect(prisma.supplierOrder.updateMany).not.toHaveBeenCalled();
    });

    it('P1-AC2 (qua toDto): Kg, ô ghi đè false, sắt cây giữ lẻ, roundUpQty = 0', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order([
          item(400n, 0.4, { material: material({ code: 'SON', unit: 'Kg' }) }),
          item(401n, 0.4, { material: material({ code: 'SON', unit: 'Kg' }) }),
          item(402n, 0.4, { material: material({ code: 'BUT', purchaseRoundUp: false }) }),
          item(403n, 0.4, { material: material({ code: 'BUT', purchaseRoundUp: false }) }),
          item(404n, 0.4, {
            stockLengthMm: 6000,
            material: material({ code: 'SAT', unit: 'Cây' }),
          }),
          item(405n, 0.4, {
            stockLengthMm: 6000,
            material: material({ code: 'SAT', unit: 'Cây' }),
          }),
        ]),
      );
      const res = await service.findOne('90');
      for (const it of res.items as ItemView[]) {
        expect(it.roundUpQty).toBe(0);
        expect(it.purchaseQty).toBe(0.4);
      }
    });

    it('P1-AC7 (hồi quy đơn cũ): đơn APPROVED trước deploy, dòng PURCHASING lẻ: không hiện chênh', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order(
          [
            item(400n, 0.4, { status: PurchaseProposalStatus.PURCHASING }),
            item(401n, 0.4, { status: PurchaseProposalStatus.PURCHASING }),
          ],
          { status: SupplierOrderStatus.APPROVED },
        ),
      );
      const res = await service.findOne('90');
      expect((res.items as ItemView[]).map((i) => [i.purchaseQty, i.roundUpQty])).toEqual([
        [0.4, 0],
        [0.4, 0],
      ]);
    });

    it('T2 (22/12): đơn APPROVED có audit làm tròn: dòng orderQty = after thì roundUpQty = delta; dòng khác / đã sửa tay = 0', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order(
          [
            item(400n, 0.66, { status: PurchaseProposalStatus.PURCHASING, orderQty: decimal(1) }),
            item(401n, 0.4, { status: PurchaseProposalStatus.PURCHASING, orderQty: decimal(5) }),
            item(402n, 0.4, { status: PurchaseProposalStatus.PURCHASING }),
          ],
          { status: SupplierOrderStatus.APPROVED },
        ),
      );
      prisma.auditLog.findMany.mockResolvedValue([
        {
          recordId: '90',
          newValue: {
            event: 'supplier-order-rounded',
            items: [
              { itemId: '400', delta: 0.34, before: 0.66, after: 1 },
              { itemId: '401', delta: 0.6, before: 0.4, after: 1 },
            ],
          },
        },
        {
          // bản cũ hơn của cùng đơn: bị bỏ qua
          recordId: '90',
          newValue: {
            event: 'supplier-order-rounded',
            items: [{ itemId: '402', delta: 0.9, before: 0.4, after: 1.3 }],
          },
        },
      ]);
      const res = await service.findOne('90');
      expect((res.items as ItemView[]).map((i) => i.roundUpQty)).toEqual([0.34, 0, 0]);
      expect(prisma.auditLog.findMany).toHaveBeenCalledTimes(1);
    });

    it('T2: đơn nháp không đọc audit', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(order([item(400n, 0.4)]));
      await service.findOne('90');
      expect(prisma.auditLog.findMany).not.toHaveBeenCalled();
    });
  });

  describe('P1-AC4 phiếu in đơn nháp', () => {
    it('3 dòng Cái tổng 1.053,57: purchaseQty dòng mang chênh đã cộng 0,43, proposedQty = 1.054, ghi chú "Làm tròn lên +0,43"', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order([item(400n, 500.1), item(401n, 300.2), item(402n, 253.27)]),
      );

      await service.print('90', 'buyer-1', ['PURCHASER']);

      const spy = printModule.buildPrintRows as jest.Mock;
      expect(spy).toHaveBeenCalledTimes(1);
      const inputs = (spy.mock.calls as [{ purchaseQty: number }[]][])[0][0];
      expect(inputs.map((i) => i.purchaseQty)).toEqual([500.1, 300.2, 253.7]);
      const rows = spy.mock.results[0].value as { proposedQty: number; note: string }[];
      expect(rows).toHaveLength(1);
      expect(rows[0].proposedQty).toBe(1054);
      expect(rows[0].note).toMatch(/Làm tròn lên \+0[.,]43/);
    });

    it('đơn đã APPROVED: in không làm tròn thêm, không ghi chú làm tròn', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order([item(400n, 0.4), item(401n, 0.4)], { status: SupplierOrderStatus.APPROVED }),
      );
      await service.print('90', 'buyer-1', ['PURCHASER']);
      const rows = (printModule.buildPrintRows as jest.Mock).mock.results[0].value as {
        proposedQty: number;
        note: string;
      }[];
      expect(rows[0].proposedQty).toBe(0.8);
      expect(rows[0].note).not.toMatch(/Làm tròn/);
    });
  });

  describe('P1-AC5 (mức unit) approve ghi orderQty trong transaction', () => {
    const lockedItems = (qtys: number[], material_ = material()) =>
      qtys.map((q, i) =>
        item(400n + BigInt(i), q, {
          status: PurchaseProposalStatus.PURCHASING,
          material: material_,
        }),
      );

    it('đúng 1 dòng (id lớn nhất) được ghi orderQty = số mua + chênh, SAU applyBossApproveTx và TRƯỚC supplierOrder.updateMany', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order([item(400n, 0.4), item(401n, 0.4), item(402n, 0.4)]),
      );
      // Trong transaction, sau khi applyBossApproveTx đã chuyển dòng sang PURCHASING.
      prisma.purchaseProposalItem.findMany.mockResolvedValue(lockedItems([0.4, 0.4, 0.4]));

      await service.approve('90', 'https://f/ky.pdf', 'buyer-1', ['PURCHASER']);

      const writes = (
        prisma.purchaseProposalItem.update.mock.calls as {
          where: { id: bigint };
          data: { orderQty?: number };
        }[][]
      )
        .map((c) => c[0])
        .filter((a) => a.data.orderQty !== undefined);
      expect(writes).toHaveLength(1);
      expect(writes[0].where).toEqual({ id: 402n });
      expect(writes[0].data.orderQty).toBeCloseTo(1.2, 4);

      const applyOrder = proposals.applyBossApproveTx.mock.invocationCallOrder[0];
      const updateOrder = prisma.purchaseProposalItem.update.mock.invocationCallOrder[0];
      const approveOrder = prisma.supplierOrder.updateMany.mock.invocationCallOrder[0];
      expect(applyOrder).toBeLessThan(updateOrder);
      expect(updateOrder).toBeLessThan(approveOrder);
    });

    it('P1-AC6: vật tư Kg không bị ghi orderQty (giữ lẻ)', async () => {
      const kg = material({ code: 'SON', unit: 'Kg' });
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order([item(400n, 0.4, { material: kg }), item(401n, 0.4, { material: kg })]),
      );
      prisma.purchaseProposalItem.findMany.mockResolvedValue(lockedItems([0.4, 0.4], kg));

      await service.approve('90', 'https://f/ky.pdf', 'buyer-1', ['PURCHASER']);

      const calls = prisma.purchaseProposalItem.update.mock.calls as {
        data: { orderQty?: number };
      }[][];
      expect(calls.filter((c) => c[0].data.orderQty !== undefined)).toHaveLength(0);
    });

    it('nhóm đã nguyên (0,5 + 0,5 = 1) thì không ghi gì', async () => {
      prisma.supplierOrder.findUnique.mockResolvedValue(order([item(400n, 0.5), item(401n, 0.5)]));
      prisma.purchaseProposalItem.findMany.mockResolvedValue(lockedItems([0.5, 0.5]));
      await service.approve('90', 'https://f/ky.pdf', 'buyer-1', ['PURCHASER']);
      expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
    });
  });

  describe('P1-AC10 closeShortage dòng mang chênh (hồi quy, xanh trên code cũ)', () => {
    it('đóng dòng đã nhận 0: reorderQty = buyQty (không cộng chênh), closedQty = số đặt gồm chênh', async () => {
      const carrier = item(400n, 100, {
        status: PurchaseProposalStatus.PURCHASING,
        orderQty: decimal(100.43),
        receivedQty: decimal(0),
      });
      prisma.supplierOrder.findUnique.mockResolvedValue(
        order([carrier], { status: SupplierOrderStatus.APPROVED, approvalFileUrl: 'https://f/k' }),
      );
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          status: PurchaseProposalStatus.PURCHASING,
          buyQty: decimal(100),
          orderQty: decimal(100.43),
          receivedQty: decimal(0),
        },
      ]);
      prisma.purchaseProposalItem.findMany.mockResolvedValue([
        { status: PurchaseProposalStatus.PURCHASED },
      ]);

      await service.closeShortage('90', ['400'], 'NCC hết hàng', 'buyer-1', ['PURCHASER']);

      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
        where: { id: 400n },
        data: expect.objectContaining({ shortClosedQty: 100.43 }) as unknown,
      });
      expect(prisma.purchaseProposalItem.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ buyQty: 100, reorderOfItemId: 400n }) as unknown,
      });
    });
  });
});
