import { ConflictException } from '@nestjs/common';
import { PurchaseProposalSource } from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { MaterialYieldRecipesService } from '../material-yield-recipes/material-yield-recipes.service';
import { NotificationsService } from '../notifications/notifications.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { MaterialYieldRecipePurchaseService } from './material-yield-recipe-purchase.service';

/**
 * Lỗi C phần 1 - mua GỘP tồn chung chốt (AC4, AC5, AC9, R6, AC12). Mock prisma tối thiểu; số ví dụ giả định.
 * Công thức: sắt phi (61) -> chốt (60), 1 kg sắt = 1 kg chốt; hao hụt 1 % hằng số.
 */
const dec = (n: number) => ({ toNumber: () => n });

const OUT = 60n;
const IN = 61n;
const WH = { id: 3n, code: 'phoi-pa', kind: 'PHOI', workshopId: 1n };

interface OpenItem {
  id: bigint;
  proposalId: bigint;
  materialId: bigint;
  status: string;
  buyQty: ReturnType<typeof dec>;
  orderQty: ReturnType<typeof dec> | null;
  receivedQty: ReturnType<typeof dec>;
  supplierOrderId: bigint | null;
  proposal: { id: bigint; productionInvoiceId: bigint | null };
}

const openItem = (
  id: bigint,
  piId: bigint,
  status: string,
  qty: number,
  proposalId = piId + 1000n,
): OpenItem => ({
  id,
  proposalId,
  materialId: IN,
  status,
  buyQty: dec(qty),
  orderQty: null,
  receivedQty: dec(0),
  supplierOrderId: null,
  proposal: { id: proposalId, productionInvoiceId: piId },
});

interface Env {
  /** SKU lệnh chưa xong: [itemId, piId, workshopId, SL chốt cần (kg)] - 1 mảnh, 1 kg chốt / mảnh. */
  orders: [bigint, bigint, bigint, number][];
  outputStock: number;
  inputOnHand: number;
  openItems?: OpenItem[];
  /** Đề xuất đang mở sẵn của lệnh vừa duyệt. */
  foundProposal?: { id: bigint; items: OpenItem[] } | null;
  /** Xưởng không có kho Phôi riêng -> lỗi cấu hình. */
  workshopsWithoutWarehouse?: bigint[];
}

type FakePrisma = Record<string, Record<string, jest.Mock>> & {
  $transaction: jest.Mock;
  $executeRaw: jest.Mock;
  $queryRaw: jest.Mock;
};

function build(env: Env) {
  const prisma: FakePrisma = {
    productionInvoice: { findUnique: jest.fn().mockResolvedValue({ id: 1n }) },
    productionInvoiceItem: {
      findFirst: jest.fn(({ where }: { where: { productionInvoiceId: bigint } }) => {
        const o = env.orders.find((x) => x[1] === where.productionInvoiceId);
        return Promise.resolve(o ? { workshopId: o[2] } : null);
      }),
      findMany: jest
        .fn()
        .mockResolvedValue(
          env.orders.map((o) => ({ id: o[0], decidedAt: new Date(2026, 11, Number(o[0])) })),
        ),
    },
    materialYieldRecipe: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 7n,
          outputMaterialId: OUT,
          inputMaterialId: IN,
          piecesPerBar: 1,
          sharedPoolSince: new Date('2026-12-05T00:00:00Z'),
        },
      ]),
    },
    productionOrder: {
      findMany: jest.fn().mockResolvedValue(
        env.orders.map((o) => ({
          id: o[0] + 100n,
          quantity: o[3],
          bomRevisionId: 10n,
          productionInvoiceItem: { id: o[0], productionInvoiceId: o[1], workshopId: o[2] },
        })),
      ),
    },
    pieceMaterialItem: {
      findMany: jest
        .fn()
        .mockResolvedValue([
          { bomRevisionId: 10n, pieceId: 20n, materialId: OUT, qtyPerPiece: dec(1) },
        ]),
    },
    bomPiece: {
      findMany: jest
        .fn()
        .mockResolvedValue([
          { bomRevisionId: 10n, pieceId: 20n, qtyPerUnit: 1, needsHan: true, needsSon: true },
        ]),
    },
    productionBatch: { groupBy: jest.fn().mockResolvedValue([]) },
    workshop: {
      findMany: jest.fn().mockResolvedValue([
        { id: 1n, name: 'Xưởng A' },
        { id: 2n, name: 'Xưởng B' },
      ]),
    },
    warehouse: {
      findUnique: jest.fn().mockResolvedValue({ workshopId: 1n }),
      findFirst: jest.fn(({ where }: { where: { workshopId: bigint } }) =>
        Promise.resolve(
          env.workshopsWithoutWarehouse?.includes(where.workshopId)
            ? null
            : {
                ...WH,
                id: 30n + where.workshopId,
                code: `phoi-${where.workshopId}`,
                workshopId: where.workshopId,
              },
        ),
      ),
    },
    material: {
      findUnique: jest.fn(({ where }: { where: { id: bigint } }) =>
        Promise.resolve({ code: where.id === OUT ? 'SAT-042' : 'SAT-006', warehouse: WH }),
      ),
      findMany: jest.fn().mockResolvedValue([{ id: IN, code: 'SAT-006' }]),
    },
    stockQuant: {
      aggregate: jest.fn(({ where }: { where: { materialId: bigint } }) =>
        Promise.resolve({
          _sum: { qty: dec(where.materialId === OUT ? env.outputStock : env.inputOnHand) },
        }),
      ),
    },
    stockReservation: { findMany: jest.fn().mockResolvedValue([]) },
    warehouseTransferReservation: { findMany: jest.fn().mockResolvedValue([]) },
    purchaseProposal: {
      findFirst: jest.fn().mockResolvedValue(env.foundProposal ?? null),
      create: jest.fn().mockResolvedValue({ id: 900n }),
      update: jest.fn().mockResolvedValue({}),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    purchaseProposalItem: {
      findMany: jest.fn((args: { select?: { receiveWarehouseCode?: true } }) => {
        if (args.select?.receiveWarehouseCode) return Promise.resolve([]);
        return Promise.resolve(args.select ? [{ status: 'NEW' }] : (env.openItems ?? []));
      }),
      create: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(0),
    },
    $executeRaw: jest.fn().mockResolvedValue(0),
    $queryRaw: jest.fn().mockResolvedValue([]),
    $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
  } as unknown as FakePrisma;
  const recipesService = { getProductionDemand: jest.fn().mockResolvedValue([]) };
  const notifications = {
    emit: jest.fn(),
    resolve: jest.fn(),
    resolveByDedupeKey: jest.fn().mockResolvedValue(undefined),
  };
  const service = new MaterialYieldRecipePurchaseService(
    prisma as unknown as PrismaServiceType,
    recipesService as unknown as MaterialYieldRecipesService,
    {} as unknown as StockReservationsService,
    notifications as unknown as NotificationsService,
  );
  return { prisma, service, recipesService, notifications };
}

describe('MaterialYieldRecipePurchaseService - mua gộp tồn chung (lỗi C)', () => {
  it('khoá mọi đơn nháp (kể cả đơn vừa lập trong lúc chờ khoá), rồi khoá dòng, rồi mới ghi', async () => {
    const { prisma, service } = build({
      orders: [[1n, 501n, 1n, 30]],
      outputStock: 0,
      inputOnHand: 0,
    });
    const steps: string[] = [];
    const draftOrders = [[11n], [11n, 12n], [11n, 12n]];
    const { findMany, create } = prisma.purchaseProposalItem;
    const fallback = findMany.getMockImplementation() as (a: unknown) => Promise<unknown>;
    findMany.mockImplementation((args: { select?: { supplierOrderId?: true } }) =>
      args.select?.supplierOrderId
        ? Promise.resolve((draftOrders.shift() ?? []).map((id) => ({ supplierOrderId: id })))
        : fallback(args),
    );
    prisma.$queryRaw.mockImplementation((sql: readonly string[], ids: { values: bigint[] }) => {
      const table = sql.join('').includes('"supplier_orders"') ? 'đơn' : 'dòng của vật tư';
      steps.push(`khoá ${table} ${ids.values.join(',')}`);
      return Promise.resolve([]);
    });
    const write = () => {
      steps.push('ghi dòng');
      return Promise.resolve({ id: 900n });
    };
    prisma.purchaseProposal.create.mockImplementation(write);
    create.mockImplementation(write);

    await service.computeAndUpsertProposals('501');
    expect(steps).toEqual(['khoá đơn 11', 'khoá đơn 12', `khoá dòng của vật tư ${IN}`, 'ghi dòng']);
  });

  it('AC4 + R6: lệnh không có nhu cầu theo lệnh vẫn mua gộp = ⌈(50 − 5) × 1,01 − 10⌉ = 36, dòng sharedPool, không giữ chỗ', async () => {
    const { prisma, service } = build({
      orders: [
        [1n, 501n, 1n, 30],
        [2n, 502n, 1n, 20],
      ],
      outputStock: 5,
      inputOnHand: 10,
    });
    const res = await service.computeAndUpsertProposals('502');
    expect(res).toEqual([]); // phần theo lệnh trả [] như cũ
    expect(prisma.purchaseProposal.create).toHaveBeenCalledTimes(1);
    const data = (
      prisma.purchaseProposal.create.mock.calls[0] as [
        {
          data: {
            sourceType: string;
            productionInvoiceId: bigint;
            warehouseCode: string;
            items: { create: Record<string, unknown>[] };
          };
        },
      ]
    )[0].data;
    expect(data.sourceType).toBe(PurchaseProposalSource.MATERIAL_YIELD_RECIPE);
    expect(data.productionInvoiceId).toBe(502n);
    expect(data.items.create).toEqual([
      expect.objectContaining({
        materialId: IN,
        buyQty: 36,
        requiredQty: 36,
        sharedPool: true,
        appliedWastePct: 1,
        actualStock: 10,
      }),
    ]);
    // khoá theo thứ tự: merge của lệnh rồi khoá (xưởng, vật tư vào)
    const locks = prisma.$executeRaw.mock.calls.map((c: unknown) => (c as unknown[]).slice(1));
    expect(locks).toEqual([['purchase-proposal-merge:502'], ['shared-pool-purchase:1:61']]);
  });

  it('AC5: dòng 36 đã ký đang về -> lệnh mới cần thêm 10 kg, tạo dòng sharedPool 10 trong đề xuất của lệnh mới', async () => {
    const { prisma, service } = build({
      orders: [
        [1n, 501n, 1n, 30],
        [2n, 502n, 1n, 20],
        [4n, 504n, 1n, 10],
      ],
      outputStock: 5,
      inputOnHand: 10,
      openItems: [openItem(1n, 502n, 'PURCHASING', 36)],
    });
    await service.computeAndUpsertProposals('504');
    const data = (
      prisma.purchaseProposal.create.mock.calls[0] as [
        { data: { items: { create: Record<string, unknown>[] } } },
      ]
    )[0].data;
    expect(data.items.create[0]).toMatchObject({ buyQty: 10, sharedPool: true });
  });

  it('AC5: lệnh không có chốt (thiếu = 0) -> không thêm / sửa dòng nào', async () => {
    const { prisma, service } = build({
      orders: [
        [1n, 501n, 1n, 30],
        [2n, 502n, 1n, 20],
        [3n, 503n, 1n, 0],
      ],
      outputStock: 5,
      inputOnHand: 10,
      openItems: [openItem(1n, 502n, 'PURCHASING', 36)],
    });
    // 50 − 5 = 45 × 1,01 = 45,45; − 10 − 36 = −0,55 -> ⌈⌉ = 0
    await service.computeAndUpsertProposals('503');
    expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
    expect(prisma.purchaseProposalItem.create).not.toHaveBeenCalled();
    expect(prisma.purchaseProposalItem.updateMany).not.toHaveBeenCalled();
  });

  it('đã có dòng sharedPool chưa ký của lệnh: tăng đúng phần thiếu, requiredQty = số dòng sau khi tăng', async () => {
    const own = openItem(5n, 502n, 'NEW', 20);
    const { prisma, service } = build({
      orders: [[2n, 502n, 1n, 70]],
      outputStock: 0,
      inputOnHand: 0,
      openItems: [own],
      foundProposal: { id: own.proposalId, items: [own] },
    });
    // need = 70 × 1,01 = 70,7; incoming 20 -> thiếu ⌈50,7⌉ = 51 -> dòng 20 + 51 = 71
    await service.computeAndUpsertProposals('502');
    expect(prisma.purchaseProposalItem.updateMany).toHaveBeenCalledWith({
      where: { id: 5n, status: 'NEW' },
      data: expect.objectContaining({ buyQty: 71, requiredQty: 71 }) as unknown,
    });
  });

  it('AC9: nhu cầu giảm -> hạ dòng sharedPool CHƯA ký (mới nhất trước) bằng updateMany có điều kiện trạng thái, dòng đã ký không đụng', async () => {
    const { prisma, service } = build({
      orders: [[2n, 502n, 1n, 40]],
      outputStock: 5,
      inputOnHand: 10,
      openItems: [openItem(1n, 502n, 'PURCHASING', 36), openItem(2n, 504n, 'NEW', 10)],
    });
    // need = 35 × 1,01 = 35,35; − 10 − 46 = −20,65 -> thừa 20; dòng NEW 10 về 0 (đóng đủ tồn), 10 thừa còn lại do dòng đã ký giữ
    await service.computeAndUpsertProposals('502');
    const calls = prisma.purchaseProposalItem.updateMany.mock.calls as [
      { where: Record<string, unknown>; data: Record<string, unknown> },
    ][];
    expect(calls).toHaveLength(1);
    expect(calls[0][0].where).toEqual({
      id: 2n,
      status: 'NEW',
      sharedPool: true,
      supplierOrderId: null,
    });
    expect(calls[0][0].data).toMatchObject({
      buyQty: 0,
      requiredQty: 0,
      status: 'PURCHASED',
      supplierOrderId: null,
    });
  });

  it('V3: dòng chưa ký có số mua (orderQty) > cần mua: tăng tính từ SỐ THỰC MUA - cần 10, số mua 20, thiếu 5 -> thực mua 25', async () => {
    const own = { ...openItem(5n, 502n, 'NEW', 10), orderQty: dec(20) };
    const { prisma, service } = build({
      orders: [[2n, 502n, 1n, 25]],
      outputStock: 0,
      inputOnHand: 0.25,
      openItems: [own],
      foundProposal: { id: own.proposalId, items: [own] },
    });
    // need = 25 × 1,01 = 25,25; − 0,25 − 20 (thực mua) = 5
    await service.computeAndUpsertProposals('502');
    expect(prisma.purchaseProposalItem.updateMany).toHaveBeenCalledWith({
      where: { id: 5n, status: 'NEW' },
      data: expect.objectContaining({ buyQty: 25, requiredQty: 25, orderQty: null }) as unknown,
    });
  });

  it('N1 (a): cần 50, số mua 60, nhu cầu không đổi -> không đổi gì, orderQty giữ 60, không tin', async () => {
    const own = { ...openItem(5n, 502n, 'NEW', 50), orderQty: dec(60) };
    const { prisma, service, notifications } = build({
      orders: [[2n, 502n, 1n, 50 / 1.01]],
      outputStock: 0,
      inputOnHand: 0,
      openItems: [own],
      foundProposal: { id: own.proposalId, items: [own] },
    });
    // need = 50 (đúng bằng cần mua); thực mua 60 phủ dư, cần mua 50 vừa đủ
    await service.computeAndUpsertProposals('502');
    expect(prisma.purchaseProposalItem.updateMany).not.toHaveBeenCalled();
    expect(prisma.purchaseProposalItem.create).not.toHaveBeenCalled();
    expect(notifications.emit).not.toHaveBeenCalled();
  });

  it('N1 (b): cần 50, số mua 60, nhu cầu giảm còn 40 -> buyQty 40, bỏ orderQty, báo người mua nhập lại', async () => {
    const own = { ...openItem(5n, 502n, 'NEW', 50), orderQty: dec(60) };
    const { prisma, service, notifications } = build({
      orders: [[2n, 502n, 1n, 40 / 1.01]],
      outputStock: 0,
      inputOnHand: 0,
      openItems: [own],
    });
    await service.computeAndUpsertProposals('502');
    const calls = prisma.purchaseProposalItem.updateMany.mock.calls as [
      { data: Record<string, unknown> },
    ][];
    expect(calls).toHaveLength(1);
    expect(calls[0][0].data).toMatchObject({ buyQty: 40, requiredQty: 40, orderQty: null });
    expect(notifications.emit).toHaveBeenCalledWith(
      'PURCHASE_ORDER_QTY_RESET',
      expect.objectContaining({
        params: expect.objectContaining({ oldOrderQty: 60, newBuyQty: 40 }) as unknown,
      }),
    );
  });

  it('N6: kết quả Admin làm tròn 4 số lẻ', async () => {
    const { service } = build({
      orders: [[2n, 502n, 1n, 1.2041]],
      outputStock: 0,
      inputOnHand: 0,
    });
    const res = await service.recomputeSharedPoolPurchase();
    expect(res.workshops[0].inputs[0].need).toBe(1.2161);
  });

  it('T5: lỗi hệ thống (không phải câu tiếng Việt của mình) không lọt vào 409 của Admin', async () => {
    const { prisma, service } = build({
      orders: [[1n, 501n, 1n, 30]],
      outputStock: 0,
      inputOnHand: 0,
    });
    prisma.stockQuant.aggregate.mockRejectedValue(
      new Error('Invalid `prisma.stockQuant.aggregate()` invocation: connection reset'),
    );
    let err: unknown;
    try {
      await service.recomputeSharedPoolPurchase();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConflictException);
    const msg = (err as ConflictException).message;
    expect(msg).toBe(
      'Tính mua tồn chung chưa xong ở Xưởng A: lỗi hệ thống - xem log - các xưởng khác đã ghi',
    );
    expect(msg).not.toContain('Invalid');
  });

  it('không có công thức đã bật -> không mở transaction, không đọc nhu cầu', async () => {
    const { prisma, service } = build({ orders: [], outputStock: 0, inputOnHand: 0 });
    prisma.materialYieldRecipe.findMany.mockResolvedValue([]);
    await service.computeAndUpsertProposals('502');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('lượt tồn chung lỗi: vẫn chạy phần theo lệnh rồi ném lại lỗi (đường NON_STEEL_PURCHASE_FAILED thấy)', async () => {
    const { service, recipesService } = build({
      orders: [[2n, 502n, 2n, 20]],
      outputStock: 0,
      inputOnHand: 0,
      workshopsWithoutWarehouse: [2n],
    });
    await expect(service.computeAndUpsertProposals('502')).rejects.toThrow(
      'Xưởng của lệnh chưa có kho',
    );
    expect(recipesService.getProductionDemand).toHaveBeenCalled();
  });
});

describe('MaterialYieldRecipePurchaseService - tin "nhập lại số mua" của dòng tồn chung (E11, 26/12/2026)', () => {
  const env = (openItems: OpenItem[]) =>
    build({ orders: [[1n, 501n, 1n, 30]], outputStock: 30, inputOnHand: 0, openItems });

  it('lượt mua chung đưa dòng về 0 và không còn dòng chưa ký nào phải mua: đóng tin đang mở', async () => {
    const { service, notifications } = env([openItem(5n, 501n, 'NEW', 8)]);
    await service.computeAndUpsertProposals('501');
    expect(notifications.resolveByDedupeKey).toHaveBeenCalledWith(
      'PURCHASE_ORDER_QTY_RESET',
      `PURCHASE_ORDER_QTY_RESET:501:${IN}`,
    );
  });

  it('còn dòng chưa ký khác của lệnh phải mua: giữ tin', async () => {
    const { prisma, service, notifications } = env([openItem(5n, 501n, 'NEW', 8)]);
    prisma.purchaseProposalItem.count.mockResolvedValue(1);
    await service.computeAndUpsertProposals('501');
    expect(notifications.resolveByDedupeKey).not.toHaveBeenCalledWith(
      'PURCHASE_ORDER_QTY_RESET',
      expect.anything(),
    );
  });
});

describe('MaterialYieldRecipePurchaseService.recomputeSharedPoolPurchase (Admin)', () => {
  it('đặt dòng vào lệnh duyệt gần nhất ở xưởng có nhu cầu; trả need / available / incoming / added', async () => {
    const { prisma, service } = build({
      orders: [
        [1n, 501n, 1n, 30],
        [2n, 502n, 1n, 20],
      ],
      outputStock: 5,
      inputOnHand: 10,
    });
    const res = await service.recomputeSharedPoolPurchase();
    expect(res.workshops).toHaveLength(1);
    expect(res.workshops[0].workshopName).toBe('Xưởng A');
    expect(res.workshops[0].inputs[0]).toMatchObject({
      materialCode: 'SAT-006',
      available: 10,
      incoming: 0,
      added: 36,
    });
    expect(res.workshops[0].inputs[0].need).toBeCloseTo(45.45 + 0, 6);
    // lệnh duyệt gần nhất = SKU 2 (decidedAt lớn hơn) -> PI 502
    expect(
      (
        prisma.purchaseProposal.create.mock.calls[0] as [{ data: { productionInvoiceId: bigint } }]
      )[0].data.productionInvoiceId,
    ).toBe(502n);
  });

  it('xưởng lỗi -> 409 nêu tên xưởng + "các xưởng khác đã ghi"; xưởng tốt vẫn ghi', async () => {
    const { prisma, service } = build({
      orders: [
        [1n, 501n, 1n, 30],
        [2n, 502n, 2n, 20],
      ],
      outputStock: 0,
      inputOnHand: 0,
      workshopsWithoutWarehouse: [2n],
    });
    let err: unknown;
    try {
      await service.recomputeSharedPoolPurchase();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).message).toContain(
      'Tính mua tồn chung chưa xong ở Xưởng B: Xưởng của lệnh chưa có kho Phôi',
    );
    expect((err as ConflictException).message).toContain('các xưởng khác đã ghi');
    // xưởng A (tốt) đã ghi
    expect(prisma.purchaseProposal.create).toHaveBeenCalledTimes(1);
  });

  it('không công thức nào bật / không lệnh nào có nhu cầu -> rỗng, không ghi', async () => {
    const { prisma, service } = build({ orders: [], outputStock: 0, inputOnHand: 0 });
    expect(await service.recomputeSharedPoolPurchase()).toEqual({ workshops: [] });
    expect(prisma.purchaseProposal.create).not.toHaveBeenCalled();
  });

  it('tính xong mọi xưởng thì đóng tin "mua gộp tồn chung chưa xong"; còn xưởng lỗi thì giữ tin', async () => {
    const env: Env = { orders: [[1n, 501n, 1n, 30]], outputStock: 0, inputOnHand: 0 };
    const ok = build(env);
    await ok.service.recomputeSharedPoolPurchase();
    expect(ok.notifications.resolveByDedupeKey).toHaveBeenCalledWith(
      'NON_STEEL_PURCHASE_FAILED',
      'NON_STEEL_PURCHASE_FAILED:shared-pool',
    );

    const failing = build({
      ...env,
      workshopsWithoutWarehouse: [1n, 2n],
      orders: [[1n, 501n, 2n, 30]],
    });
    await expect(failing.service.recomputeSharedPoolPurchase()).rejects.toThrow(ConflictException);
    expect(failing.notifications.resolveByDedupeKey).not.toHaveBeenCalled();
  });

  it('đóng tin lỗi thì vẫn trả kết quả đã ghi', async () => {
    const { service, notifications } = build({
      orders: [[1n, 501n, 1n, 30]],
      outputStock: 0,
      inputOnHand: 0,
    });
    notifications.resolveByDedupeKey.mockRejectedValue(new Error('db'));
    await expect(service.recomputeSharedPoolPurchase()).resolves.toMatchObject({
      workshops: [{ workshopName: 'Xưởng A' }],
    });
  });
});
