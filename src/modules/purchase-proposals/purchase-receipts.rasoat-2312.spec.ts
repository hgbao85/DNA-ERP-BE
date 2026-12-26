import 'reflect-metadata';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import { PurchaseProposalStatus, Prisma, SupplierOrderStatus } from '../../generated/prisma/client';
import { NotificationsService } from '../notifications/notifications.service';
import { PurchaseProposalsService, ReceiveLine } from './purchase-proposals.service';
import { PurchaseReceiptsService } from './purchase-receipts.service';

// Rà soát 23/12 - lỗi 3 (quy đổi = 1 coi như không quy đổi, chặn lẻ) và lỗi 4 (đóng dòng kẹt phần lố nhỏ).
const COUNT_UNITS = ['Cái', 'Con', 'Tấm', 'Cuộn', 'Hộp', 'Gói'];
const dec = (n: number) => new Prisma.Decimal(n);

function build<T>(
  cls: new (...args: never[]) => T,
  byType: Map<unknown, unknown>,
  prismaMock: unknown,
): T {
  const types = (Reflect.getMetadata('design:paramtypes', cls) ?? []) as unknown[];
  const args = types.map((t) =>
    byType.has(t) ? byType.get(t) : t === Object ? prismaMock : undefined,
  );
  return Reflect.construct(cls, args) as T;
}

const docs = {
  slipCode: 'NK-261223-001',
  supplierSlipUrls: ['https://cdn/giao.jpg'],
  receiptSlipUrls: ['https://cdn/nhap.jpg'],
  weighSlipUrls: [] as string[],
};

function line(unit: string, id = 1n, buyQty = 5000): ReceiveLine {
  return {
    proposal: { id: 10n } as never,
    item: {
      id,
      materialId: 30n,
      spec: null,
      stockLengthMm: null,
      supplierOrderId: 50n,
      supplierOrder: {
        approvalFileUrl: 'https://cdn/ky.pdf',
        seq: 52,
        year: 2026,
        status: SupplierOrderStatus.APPROVED,
        supplier: { name: 'NCC thử' },
      },
      status: PurchaseProposalStatus.PURCHASING,
      buyQty: dec(buyQty),
      orderQty: null,
      receivedQty: dec(0),
      approvalFileUrl: null,
      material: {
        code: 'TAM-01',
        unit,
        purchaseRoundUp: null,
        buyerId: 'buyer-1',
        materialGroup: { systemKey: 'OTHER' },
      },
    } as never,
    deadline: null,
    approvedAt: null,
    lenhCode: 'MY-1',
    warehouseId: 800n,
    warehouseCode: 'kho-vat-tu',
  };
}

describe('PurchaseReceiptsService.receive - rà soát 23/12', () => {
  let service: PurchaseReceiptsService;
  let prisma: {
    purchaseReceipt: { findUnique: jest.Mock; create: jest.Mock };
    reservedSlipCode: { updateMany: jest.Mock; findUnique: jest.Mock };
    purchaseProposalItem: { findMany: jest.Mock; updateMany: jest.Mock };
    purchaseProposal: { update: jest.Mock };
    warehouse: { findUniqueOrThrow: jest.Mock };
    $executeRaw: jest.Mock;
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let proposals: {
    loadReceiveLines: jest.Mock;
    applyItemReceipt: jest.Mock;
    afterItemReceipt: jest.Mock;
    refreshDemandDrops: jest.Mock;
    resolveReceiptRejected: jest.Mock;
    recomputeProposalStatus: jest.Mock;
    notifyIfFullyPurchased: jest.Mock;
  };

  beforeEach(() => {
    prisma = {
      purchaseReceipt: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 900n }),
      },
      purchaseProposalItem: { findMany: jest.fn(), updateMany: jest.fn() },
      purchaseProposal: { update: jest.fn().mockResolvedValue({ purchasedAt: new Date() }) },
      reservedSlipCode: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue(null),
      },
      $queryRaw: jest
        .fn()
        .mockResolvedValue([{ lastSeq: 4, status: 'APPROVED', seq: 52, year: 2026 }]),
      warehouse: { findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 700n }) },
      $executeRaw: jest.fn().mockResolvedValue(0),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
    };
    proposals = {
      loadReceiveLines: jest.fn(),
      applyItemReceipt: jest.fn((_tx: unknown, input: { line: ReceiveLine }) =>
        Promise.resolve({ id: input.line.item.id }),
      ),
      afterItemReceipt: jest.fn().mockResolvedValue(undefined),
      refreshDemandDrops: jest.fn().mockResolvedValue(undefined),
      resolveReceiptRejected: jest.fn().mockResolvedValue(undefined),
      recomputeProposalStatus: jest.fn().mockResolvedValue(undefined),
      notifyIfFullyPurchased: jest.fn().mockResolvedValue(undefined),
    };
    service = build(
      PurchaseReceiptsService,
      new Map<unknown, unknown>([
        [PurchaseProposalsService, proposals],
        [NotificationsService, { emit: jest.fn().mockResolvedValue(undefined) }],
        [
          CountableUnitsService,
          { list: jest.fn().mockResolvedValue(COUNT_UNITS), invalidate: jest.fn() },
        ],
      ]),
      prisma,
    );
  });

  const setup = (lines: ReceiveLine[]) => {
    proposals.loadReceiveLines.mockResolvedValue(lines);
    prisma.purchaseProposalItem.findMany.mockResolvedValue(
      lines.map((l) => ({
        id: l.item.id,
        buyQty: l.item.buyQty,
        orderQty: l.item.orderQty,
        receivedQty: l.item.receivedQty,
        status: l.item.status,
      })),
    );
  };
  const receive = (
    dto: { unitRateQty: number; deliveredQty: number; supplierUnitQty?: number },
    itemIds = ['1'],
  ) => service.receive({ itemIds, ...docs, ...dto }, 'kho-1', 'key-1', null);
  const warningsOf = (res: unknown) => (res as { warnings: string[] }).warnings;

  describe('lỗi 3 - quy đổi = 1 coi như không quy đổi: hàng đếm lẻ bị chặn', () => {
    it('lỗi 3: Cái, Ô1 4,06 x Ô2 1, phiếu giao 1 -> 400 "(đang nhập 4,06)", không ghi sổ', async () => {
      setup([line('Cái')]);
      await expect(
        receive({ unitRateQty: 4.06, supplierUnitQty: 1, deliveredQty: 1 }),
      ).rejects.toThrow(/số nhận phải là số nguyên \(đang nhập 4,06\)/);
      expect(prisma.purchaseReceipt.create).not.toHaveBeenCalled();
      expect(proposals.applyItemReceipt).not.toHaveBeenCalled();
    });

    it('lỗi 3: Cái, Ô1 1 x Ô2 4,06, phiếu giao 4,06 -> 400 (đang nhập 4,06)', async () => {
      setup([line('Cái')]);
      await expect(
        receive({ unitRateQty: 1, supplierUnitQty: 4.06, deliveredQty: 4.06 }),
      ).rejects.toThrow(/số nhận phải là số nguyên \(đang nhập 4,06\)/);
      expect(proposals.applyItemReceipt).not.toHaveBeenCalled();
    });

    it('lỗi 3: Ô2 = 1,00001 (round4 = 1) với Ô1 4,5 -> 400', async () => {
      setup([line('Cái')]);
      await expect(
        receive({ unitRateQty: 4.5, supplierUnitQty: 1.00001, deliveredQty: 1.00001 }),
      ).rejects.toThrow(/phải là số nguyên/);
      expect(proposals.applyItemReceipt).not.toHaveBeenCalled();
    });

    it('lỗi 3 (test cũ so-le :179 phải đổi): Hộp Ô1 4,5 x Ô2 1, phiếu giao 1 -> 400 thay vì cảnh báo', async () => {
      setup([line('Hộp')]);
      await expect(
        receive({ unitRateQty: 4.5, supplierUnitQty: 1, deliveredQty: 1 }),
      ).rejects.toThrow(/phải là số nguyên/);
    });

    it('không hồi quy: quy đổi thật Hộp 12,5 x 3 -> qua, 1 cảnh báo', async () => {
      setup([line('Hộp')]);
      const res = await receive({ unitRateQty: 12.5, supplierUnitQty: 3, deliveredQty: 3 });
      expect(res.receivedQty).toBe(37.5);
      expect(warningsOf(res)).toHaveLength(1);
      expect(warningsOf(res)[0]).toContain('không nguyên');
    });

    it('không hồi quy: Ô1 1 x Ô2 5 -> qua, không cảnh báo; Ô1 4 x Ô2 1 -> qua', async () => {
      setup([line('Cái')]);
      const a = await receive({ unitRateQty: 1, supplierUnitQty: 5, deliveredQty: 5 });
      expect(a.receivedQty).toBe(5);
      expect(warningsOf(a)).toEqual([]);
      const b = await receive({ unitRateQty: 4, supplierUnitQty: 1, deliveredQty: 1 });
      expect(b.receivedQty).toBe(4);
      expect(warningsOf(b)).toEqual([]);
    });

    it('không hồi quy: Kg Ô1 4,06 x Ô2 1 -> qua, không cảnh báo (hàng không đếm)', async () => {
      setup([line('Kg')]);
      const res = await receive({ unitRateQty: 4.06, supplierUnitQty: 1, deliveredQty: 1 });
      expect(res.receivedQty).toBe(4.06);
      expect(warningsOf(res)).toEqual([]);
    });
  });

  describe('lỗi 4 - nhận xong còn phần lố < 0,001 thì đóng dòng', () => {
    const three = () => [line('Cái', 1n, 0.6667), line('Cái', 2n, 0.6667), line('Cái', 3n, 0.6667)];

    it('lỗi 4: 3 dòng 0,6667 Cái, nhận 2 -> overQty 0; updateMany chuyển 3 dòng PURCHASING sang PURCHASED', async () => {
      setup(three());
      const res = await receive({ unitRateQty: 2, deliveredQty: 2 }, ['1', '2', '3']);
      expect(res.overQty).toBe(0);
      expect(prisma.purchaseProposalItem.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: { in: [1n, 2n, 3n] },
            status: PurchaseProposalStatus.PURCHASING,
          }) as unknown,
          data: expect.objectContaining({ status: PurchaseProposalStatus.PURCHASED }) as unknown,
        }),
      );
    });

    it('lỗi 4: dòng chia 0 (A 2 hạn sớm + B 0,0005) nhận 2 -> B cũng được đóng', async () => {
      setup([line('Cái', 1n, 2), line('Cái', 2n, 0.0005)]);
      await receive({ unitRateQty: 2, deliveredQty: 2 }, ['1', '2']);
      expect(prisma.purchaseProposalItem.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: { in: [1n, 2n] } }) as unknown,
        }),
      );
    });

    it('không hồi quy: Kg cùng số (3 x 0,6667, nhận 2) -> không đóng dòng nào', async () => {
      setup([line('Kg', 1n, 0.6667), line('Kg', 2n, 0.6667), line('Kg', 3n, 0.6667)]);
      await receive({ unitRateQty: 2, deliveredQty: 2 }, ['1', '2', '3']);
      expect(prisma.purchaseProposalItem.updateMany).not.toHaveBeenCalled();
    });

    it('không hồi quy: nhóm còn 2,0001 mà nhận 1 -> không đóng', async () => {
      setup(three());
      await receive({ unitRateQty: 1, deliveredQty: 1 }, ['1', '2', '3']);
      expect(prisma.purchaseProposalItem.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('vòng 2 - V1/T4: tính lại trạng thái đề xuất TRONG transaction, tin đủ hàng đúng 1 lần', () => {
    let order: string[];
    let proposalStatus: PurchaseProposalStatus;
    let sent: number;
    let txUpdate: jest.Mock;
    let prismaUpdate: jest.Mock;

    /**
     * tx KHÁC this.prisma để phân biệt nơi tính lại. Đọc dòng theo đề xuất (where.proposalId) trả "mọi dòng PURCHASED"
     * (sau khi đóng phần lố). notifyIfFullyPurchased giả lập như thật: chỉ báo khi trạng thái đề xuất đang PURCHASED.
     */
    const useDistinctTx = () => {
      order = [];
      proposalStatus = PurchaseProposalStatus.PURCHASING;
      sent = 0;
      const base = prisma.purchaseProposalItem.findMany;
      const findMany = jest.fn((args: { where?: { proposalId?: bigint } }) =>
        args?.where?.proposalId !== undefined
          ? Promise.resolve([{ status: PurchaseProposalStatus.PURCHASED, purchasedAt: new Date() }])
          : (base(args) as Promise<unknown>),
      );
      const makeUpdate = (label: string) =>
        jest.fn((args: { data: { status?: PurchaseProposalStatus } }) => {
          order.push(label);
          if (args.data.status) proposalStatus = args.data.status;
          return Promise.resolve({ purchasedAt: new Date() });
        });
      txUpdate = makeUpdate('tx-recompute');
      prismaUpdate = makeUpdate('prisma-recompute');
      prisma.purchaseProposalItem.findMany = findMany;
      prisma.purchaseProposal.update = prismaUpdate;
      const tx = {
        ...prisma,
        purchaseProposalItem: { findMany, updateMany: prisma.purchaseProposalItem.updateMany },
        purchaseProposal: { update: txUpdate },
      };
      prisma.$transaction = jest.fn(async (cb: (t: unknown) => Promise<unknown>) => {
        const result = await cb(tx);
        order.push('commit');
        return result;
      });
      proposals.notifyIfFullyPurchased.mockImplementation(() => {
        order.push('notify');
        if (proposalStatus === PurchaseProposalStatus.PURCHASED) sent += 1;
        return Promise.resolve();
      });
      // afterItemReceipt thật: dòng vừa nhận thành PURCHASED thì gọi notifyIfFullyPurchased.
      proposals.afterItemReceipt.mockImplementation(
        (
          l: ReceiveLine,
          _q: number,
          saved: { status?: PurchaseProposalStatus },
          _u: string,
          notifyFull = true,
        ) =>
          notifyFull && saved.status === PurchaseProposalStatus.PURCHASED
            ? (proposals.notifyIfFullyPurchased(l.proposal.id, 'u') as Promise<void>)
            : Promise.resolve(),
      );
    };

    it('V1: đóng dòng kẹt phần lố -> recomputeProposalStatus chạy trên tx (trước commit), không chạy trên this.prisma', async () => {
      setup([line('Cái', 1n, 0.6667), line('Cái', 2n, 0.6667), line('Cái', 3n, 0.6667)]);
      useDistinctTx();
      await receive({ unitRateQty: 2, deliveredQty: 2 }, ['1', '2', '3']);
      expect(txUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 10n },
          data: { status: PurchaseProposalStatus.PURCHASED },
        }),
      );
      expect(prismaUpdate).not.toHaveBeenCalled();
      const recomputeAt = order.indexOf('tx-recompute');
      expect(recomputeAt).toBeGreaterThanOrEqual(0);
      expect(recomputeAt).toBeLessThan(order.indexOf('commit'));
    });

    it('E17: 1 phiếu nhận đủ 2 dòng cùng đề xuất -> tin "đủ hàng" đúng 1 lần', async () => {
      setup([line('Cái', 1n, 2), line('Cái', 2n, 2)]);
      useDistinctTx();
      proposals.applyItemReceipt.mockImplementation((_tx: unknown, input: { line: ReceiveLine }) =>
        Promise.resolve({ id: input.line.item.id, status: PurchaseProposalStatus.PURCHASED }),
      );
      proposalStatus = PurchaseProposalStatus.PURCHASED;
      await receive({ unitRateQty: 4, deliveredQty: 4 }, ['1', '2']);
      expect(proposals.notifyIfFullyPurchased).toHaveBeenCalledTimes(1);
      expect(order.indexOf('notify')).toBeGreaterThan(order.indexOf('commit'));
    });

    it('V1: tin "đủ hàng" gửi sau commit, đúng 1 lần (đề xuất 3 dòng cùng đóng phần lố)', async () => {
      setup([line('Cái', 1n, 0.6667), line('Cái', 2n, 0.6667), line('Cái', 3n, 0.6667)]);
      useDistinctTx();
      await receive({ unitRateQty: 2, deliveredQty: 2 }, ['1', '2', '3']);
      expect(sent).toBe(1);
      expect(proposals.notifyIfFullyPurchased).toHaveBeenCalledTimes(1);
      expect(order.indexOf('notify')).toBeGreaterThan(order.indexOf('commit'));
    });

    it('T4: đề xuất 2 dòng (A xong thường + B đóng phần lố 0,0005) -> tin "đủ hàng" đúng 1 lần có hiệu lực', async () => {
      setup([line('Cái', 1n, 2), line('Cái', 2n, 0.0005)]);
      useDistinctTx();
      proposals.applyItemReceipt.mockImplementation(
        (_tx: unknown, input: { line: ReceiveLine; qty: number }) =>
          Promise.resolve({
            id: input.line.item.id,
            status:
              input.qty >= input.line.item.buyQty.toNumber()
                ? PurchaseProposalStatus.PURCHASED
                : PurchaseProposalStatus.PURCHASING,
          }),
      );
      await receive({ unitRateQty: 2, deliveredQty: 2 }, ['1', '2']);
      expect(sent).toBe(1);
    });
  });

  describe('vòng 2 - T3: chỉ đóng dòng mà phần còn lại của CHÍNH dòng đó < 0,001', () => {
    it('T3: 3 dòng 0,6667, nhận 2, thủ kho chỉnh tay A 1, B 1, C 0 -> C (còn thiếu thật 0,6667) không bị đóng', async () => {
      setup([line('Cái', 1n, 0.6667), line('Cái', 2n, 0.6667), line('Cái', 3n, 0.6667)]);
      await service.receive(
        {
          itemIds: ['1', '2', '3'],
          ...docs,
          unitRateQty: 2,
          deliveredQty: 2,
          allocation: [
            { itemId: '1', qty: 1 },
            { itemId: '2', qty: 1 },
            { itemId: '3', qty: 0 },
          ],
        },
        'kho-1',
        'key-1',
        null,
      );
      const closedIds = (
        prisma.purchaseProposalItem.updateMany.mock.calls as { where: { id: { in: bigint[] } } }[][]
      ).flatMap((c) => c[0].where.id.in);
      expect(closedIds).not.toContain(3n);
    });
  });
});
