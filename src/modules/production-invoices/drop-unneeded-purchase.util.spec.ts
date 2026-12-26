import { PurchaseProposalStatus } from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { dropUnneededNonSteelLines } from './drop-unneeded-purchase.util';
import * as demand from './non-steel-demand.util';

const dec = (n: number) => ({ toNumber: () => n });
const item = (
  id: bigint,
  materialId: bigint,
  status: PurchaseProposalStatus,
  buyQty: number,
  extra: Record<string, unknown> = {},
) => ({
  id,
  materialId,
  status,
  buyQty: dec(buyQty),
  orderQty: null,
  receivedQty: dec(0),
  supplierOrderId: null,
  sharedPool: false,
  ...extra,
});

const hold = (id: bigint, materialId: bigint, quantity: number, consumedQty = 0) => ({
  id,
  materialId,
  spec: '',
  warehouseId: 3n,
  status: 'ACTIVE',
  quantity: dec(quantity),
  consumedQty: dec(consumedQty),
});

describe('dropUnneededNonSteelLines (rà soát 18/12 V1, 21/12/2026)', () => {
  const make = (
    items: ReturnType<typeof item>[],
    steelMaterialIds: bigint[] = [],
    holds: ReturnType<typeof hold>[] = [],
  ) => {
    const tx = {
      productionInvoice: { findUnique: jest.fn().mockResolvedValue({ status: 'IN_PRODUCTION' }) },
      stockReservation: { findMany: jest.fn().mockResolvedValue(holds), update: jest.fn() },
      // Khoá stock_quant trả rỗng; khoá + đọc lại dòng giữ chỗ trả đúng các dòng đang có.
      $queryRaw: jest.fn((sql: readonly string[]) =>
        Promise.resolve(sql.join('').includes('"stock_reservations"') ? holds : []),
      ),
      productionOrder: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 9n, productionInvoiceItem: { warehouseCode: null } }]),
      },
      cuttingProposalLine: {
        findMany: jest
          .fn()
          .mockResolvedValue(steelMaterialIds.map((materialId) => ({ materialId }))),
      },
      $executeRaw: jest.fn().mockResolvedValue(1),
      purchaseProposal: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({ id: 7n })
          .mockResolvedValueOnce({ id: 7n, status: PurchaseProposalStatus.NEW, items }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 7n, items }),
        update: jest.fn(),
      },
      purchaseProposalItem: {
        update: jest.fn(),
        findMany: jest.fn().mockResolvedValue(items),
        count: jest.fn().mockResolvedValue(0),
      },
      supplierOrder: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() },
    };
    const prisma = {
      notification: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((cb: (t: unknown) => unknown) => cb(tx)),
    };
    return { prisma, tx };
  };
  const notifications = { emit: jest.fn(), resolve: jest.fn() } as unknown as NotificationsService;

  beforeEach(() => {
    jest.spyOn(demand, 'toDemandOrder').mockImplementation((o) => o as never);
    // Lệnh còn dùng vật tư 40 (ngoài sắt); 33 là sắt trên phương án cắt.
    jest
      .spyOn(demand, 'loadMaterialIdsUsedByOrders')
      .mockResolvedValue(new Map([['pi', new Set(['40'])]]));
  });
  afterEach(() => jest.restoreAllMocks());

  it('vật tư không nguồn nào còn dùng (chưa ký) -> hạ về 0 và đóng; vật tư còn dùng / sắt / tồn chung giữ nguyên', async () => {
    const items = [
      item(1n, 40n, PurchaseProposalStatus.NEW, 16), // còn dùng
      item(2n, 95n, PurchaseProposalStatus.NEW, 2), // bị bỏ khỏi định mức
      item(3n, 33n, PurchaseProposalStatus.NEW, 4), // sắt
      item(4n, 77n, PurchaseProposalStatus.NEW, 5, { sharedPool: true }), // tồn chung
    ];
    const { prisma, tx } = make(items, [33n]);
    const dropped = await dropUnneededNonSteelLines(
      prisma as unknown as PrismaServiceType,
      notifications,
      144n,
    );
    expect(dropped).toEqual(['95']);
    expect(tx.purchaseProposalItem.update).toHaveBeenCalledTimes(1);
    expect(tx.purchaseProposalItem.update).toHaveBeenCalledWith({
      where: { id: 2n },
      data: expect.objectContaining({ buyQty: 0, requiredQty: 0 }) as unknown,
    });
  });

  it('vật tư hết cần có 2 dòng chưa ký: đóng cả 2, không để sót dòng thứ hai', async () => {
    const { prisma, tx } = make([
      item(2n, 95n, PurchaseProposalStatus.NEW, 20),
      item(3n, 95n, PurchaseProposalStatus.NEW, 60),
    ]);
    await dropUnneededNonSteelLines(prisma as unknown as PrismaServiceType, notifications, 144n);
    const calls = tx.purchaseProposalItem.update.mock.calls as unknown as [
      { where: { id: bigint }; data: { buyQty: number; status: string } },
    ][];
    expect(
      calls
        .map(([c]) => [Number(c.where.id), c.data.buyQty, c.data.status])
        .sort((x, y) => Number(x[0]) - Number(y[0])),
    ).toEqual([
      [2, 0, PurchaseProposalStatus.PURCHASED],
      [3, 0, PurchaseProposalStatus.PURCHASED],
    ]);
  });

  it('dòng đã ký (PURCHASING) chỉ hạ khi lowerSignedOnDrop', async () => {
    const signed = [item(5n, 95n, PurchaseProposalStatus.PURCHASING, 3)];
    const a = make(signed);
    await dropUnneededNonSteelLines(a.prisma as unknown as PrismaServiceType, notifications, 144n);
    expect(a.tx.purchaseProposalItem.update).not.toHaveBeenCalled();

    const b = make(signed);
    await dropUnneededNonSteelLines(b.prisma as unknown as PrismaServiceType, notifications, 144n, {
      lowerSignedOnDrop: true,
    });
    expect(b.tx.purchaseProposalItem.update).toHaveBeenCalledWith({
      where: { id: 5n },
      data: expect.objectContaining({ buyQty: 0 }) as unknown,
    });
  });

  it('nệm 2 quy cách cùng hết cần: tin "nhu cầu giảm" ghi riêng từng quy cách', async () => {
    const { prisma } = make([
      item(5n, 95n, PurchaseProposalStatus.PURCHASING, 100, { spec: 'X' }),
      item(6n, 95n, PurchaseProposalStatus.PURCHASING, 80, { spec: 'Y' }),
    ]);
    Object.assign(prisma, {
      productionInvoice: { findUnique: jest.fn().mockResolvedValue({ code: 'PI-1' }) },
      material: { findUnique: jest.fn().mockResolvedValue({ name: 'Nệm', buyerId: null }) },
    });
    const emit = jest.fn();
    await expect(
      dropUnneededNonSteelLines(
        prisma as unknown as PrismaServiceType,
        { emit } as unknown as NotificationsService,
        144n,
      ),
    ).resolves.toEqual([]);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(
      (emit.mock.calls as [string, { params: { drops: unknown } }][])[0][1].params.drops,
    ).toEqual([
      { spec: 'X', neededQty: 0, signedQty: 100, lines: [{ id: '5', need: 100 }] },
      { spec: 'Y', neededQty: 0, signedQty: 80, lines: [{ id: '6', need: 80 }] },
    ]);
  });

  it('không có đề xuất mở -> không làm gì', async () => {
    const { prisma, tx } = make([]);
    tx.purchaseProposal.findFirst.mockReset().mockResolvedValue(null);
    await expect(
      dropUnneededNonSteelLines(prisma as unknown as PrismaServiceType, notifications, 144n),
    ).resolves.toEqual([]);
  });

  // H2 (26/12/2026): vật tư đủ tồn nên không có dòng mua mở, huỷ SKU xong hàng vẫn đứng tên lệnh và lệnh khác mua thừa.
  it('H2: không có đề xuất mở vẫn nhả giữ chỗ của vật tư hết cần về phần đã xuất; vật tư còn dùng / sắt giữ nguyên', async () => {
    const holds = [
      hold(11n, 95n, 50, 20), // hết cần: giữ 50 đã xuất 20 -> về 20
      hold(12n, 40n, 30), // còn dùng
      hold(13n, 33n, 40), // sắt trên phương án cắt
    ];
    const { prisma, tx } = make([], [33n], holds);
    tx.purchaseProposal.findFirst.mockReset().mockResolvedValue(null);
    tx.$queryRaw.mockImplementation((sql: readonly string[]) =>
      Promise.resolve(sql.join('').includes('"stock_reservations"') ? [holds[0]] : []),
    );

    await dropUnneededNonSteelLines(prisma as unknown as PrismaServiceType, notifications, 144n);

    expect(tx.stockReservation.update.mock.calls).toEqual([
      [{ where: { id: 11n }, data: { quantity: 20 } }],
    ]);
    // Chỉ các nguồn mua ngoài sắt, không đụng ô có chiều dài cây (sắt).
    expect(tx.stockReservation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ productionInvoiceId: 144n, stockLengthMm: 0 }) as unknown,
      }),
    );
  });

  it('H2: chạy lần 2 (phần giữ đã bằng phần đã xuất) không đổi gì', async () => {
    const { prisma, tx } = make([], [], [hold(11n, 95n, 20, 20)]);
    await dropUnneededNonSteelLines(prisma as unknown as PrismaServiceType, notifications, 144n);
    expect(tx.stockReservation.update).not.toHaveBeenCalled();
  });
});
