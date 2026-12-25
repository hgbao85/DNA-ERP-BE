import { MfgStage } from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { WeavingIssuesService } from './weaving-issues.service';

/**
 * Gói 2.2 (hiệu năng, 23/12/2026): getIssuePlanBatch KHÔNG được tra xưởng / kho lặp theo từng lệnh.
 * Đo trên bản sao DB: 60 lệnh = 249 truy vấn (~4 / lệnh). 3 lệnh con CÙNG 1 PI, cùng kiểu mảnh đan (cần Hàn + Sơn) thì:
 * - productionInvoiceItem.findUnique (đọc PI của dòng lệnh) tối đa 1 lần cho cả lô (0 nếu nạp sẵn trong truy vấn lệnh);
 * - tra xưởng của PI, tra "xưởng có kho Sơn", tra kho theo loại: mỗi thứ tối đa 1 lần cho (PI, kiểu mảnh);
 * - kết quả (kho nguồn, số đã xuất / nhận, canIssueQty) giống gọi từng lệnh một (ca so sánh, xanh cả trước lẫn sau khi sửa).
 */

type Where = Record<string, unknown>;
type Args = { where?: Where } | undefined;

const replacer = (_k: string, v: unknown): unknown => (typeof v === 'bigint' ? v.toString() : v);
const has = (list: unknown, v: bigint): boolean => Array.isArray(list) && list.includes(v);
const inOf = (w: unknown): unknown => (w as { in?: unknown } | undefined)?.in;

const PI = 500n;
const WORKSHOP = 1n;
const PIECE = 20n;
const REVISION = 5n;
const SON_WAREHOUSE = { id: 70n, code: 'phoi-son-han-son-pa', kind: 'SON', workshopId: WORKSHOP };
// 3 lệnh con cùng PI 500 (mỗi lệnh 1 dòng PI riêng 21..23), cùng bản định mức.
const ORDERS = [
  { id: 1n, itemId: 21n, quantity: 10 },
  { id: 2n, itemId: 22n, quantity: 20 },
  { id: 3n, itemId: 23n, quantity: 30 },
];

function makePrisma() {
  const counts = {
    itemFindUnique: 0,
    workshopOfPi: 0,
    hasPaint: 0,
    kindWarehouse: 0,
  };

  const orderRows = ORDERS.map((o) => ({
    id: o.id,
    bomRevisionId: REVISION,
    quantity: o.quantity,
    productionInvoiceItemId: o.itemId,
    // Có sẵn PI của dòng lệnh: bản sửa nạp luôn ở truy vấn lệnh thì không phải tra riêng.
    productionInvoiceItem: { productionInvoiceId: PI },
    wireMaterialId: null,
    cushionMaterialId: null,
  }));
  const piece = { id: PIECE, code: 'MANH-DAN', name: 'Mảnh Đan' };
  const point = { id: 40n, code: 'DIEM-A', fullName: 'Điểm đan A' };

  const forOrders = (args: Args, label: string): bigint[] => {
    const ids = inOf(args?.where?.productionOrderId);
    if (!Array.isArray(ids)) throw new Error(`${label}: where thiếu productionOrderId.in`);
    return ids as bigint[];
  };

  const models = {
    productionOrder: {
      findMany: jest.fn((args: Args) => {
        const ids = inOf(args?.where?.id);
        if (!Array.isArray(ids)) throw new Error('productionOrder.findMany: where thiếu id.in');
        return Promise.resolve(orderRows.filter((o) => has(ids, o.id)));
      }),
    },
    bomPiece: {
      findMany: jest.fn((args: Args) => {
        if (!has(inOf(args?.where?.bomRevisionId), REVISION)) {
          throw new Error(`bomPiece.findMany: sai where ${JSON.stringify(args, replacer)}`);
        }
        return Promise.resolve([
          {
            id: 1n,
            bomRevisionId: REVISION,
            pieceId: PIECE,
            qtyPerUnit: 4,
            isWoven: true,
            needsHan: true,
            needsSon: true,
            piece,
          },
        ]);
      }),
    },
    weavingIssue: {
      findMany: jest.fn((args: Args) => {
        const ids = forOrders(args, 'weavingIssue.findMany');
        return Promise.resolve(
          ORDERS.filter((o) => has(ids, o.id)).map((o) => ({
            productionOrderId: o.id,
            pieceId: PIECE,
            weavingPointId: 40n,
            qty: 10,
            weavingPoint: point,
          })),
        );
      }),
    },
    weavingReceipt: {
      findMany: jest.fn((args: Args) => {
        const ids = forOrders(args, 'weavingReceipt.findMany');
        return Promise.resolve(
          ORDERS.filter((o) => has(ids, o.id)).map((o) => ({
            productionOrderId: o.id,
            pieceId: PIECE,
            weavingPointId: 40n,
            qty: Number(o.id),
            weavingPoint: point,
          })),
        );
      }),
    },
    materialGroup: { findMany: jest.fn(() => Promise.resolve([])) },
    pieceMaterialItem: { findMany: jest.fn(() => Promise.resolve([])) },
    bomOption: { findMany: jest.fn(() => Promise.resolve([])) },
    weavingIssueMaterial: {
      findMany: jest.fn((args: Args) => {
        forOrders(args, 'weavingIssueMaterial.findMany');
        return Promise.resolve([]);
      }),
    },
    // Mảnh đã xong ở công đoạn cuối SƠN (QC_DONE): 25 / 30 / 35 theo lệnh.
    productionBatch: {
      findMany: jest.fn((args: Args) => {
        const ids = forOrders(args, 'productionBatch.findMany');
        return Promise.resolve(
          ORDERS.filter((o) => has(ids, o.id)).map((o) => ({
            productionOrderId: o.id,
            pieceId: PIECE,
            stage: MfgStage.SON,
            reportedQty: 20 + 5 * Number(o.id),
          })),
        );
      }),
    },
    warehouseTransferPieceItem: {
      findMany: jest.fn((args: Args) => {
        forOrders(args, 'warehouseTransferPieceItem.findMany');
        return Promise.resolve([]);
      }),
    },
    issueSlipLine: {
      findMany: jest.fn((args: Args) => {
        forOrders(args, 'issueSlipLine.findMany');
        return Promise.resolve([]);
      }),
    },
    cancelledGoodsTransfer: {
      groupBy: jest.fn((args: Args) => {
        if (!Array.isArray(inOf(args?.where?.targetItemId))) {
          throw new Error('cancelledGoodsTransfer.groupBy: where thiếu targetItemId.in');
        }
        return Promise.resolve([]);
      }),
    },
    productionInvoiceItem: {
      // Đường của weavingSourceOf: đọc PI của dòng lệnh.
      findUnique: jest.fn((args: Args) => {
        counts.itemFindUnique += 1;
        const id = args?.where?.id as bigint;
        const o = ORDERS.find((x) => x.itemId === id);
        if (!o) throw new Error(`productionInvoiceItem.findUnique: id lạ ${String(id)}`);
        return Promise.resolve({ productionInvoiceId: PI });
      }),
      // Đường của WorkshopWarehouseResolver.workshopIdOfPi: xưởng của PI.
      findFirst: jest.fn((args: Args) => {
        counts.workshopOfPi += 1;
        if (args?.where?.productionInvoiceId !== PI) {
          throw new Error(
            `productionInvoiceItem.findFirst: sai PI ${JSON.stringify(args, replacer)}`,
          );
        }
        return Promise.resolve({ workshopId: WORKSHOP });
      }),
      // Nạp gộp xưởng của PI: BẮT BUỘC lọc theo lô PI và dòng đã gán xưởng (workshopId: { not: null }), nếu không thì ném lỗi.
      findMany: jest.fn((args: Args) => {
        const w = args?.where ?? {};
        const ws = w.workshopId as { not?: unknown } | undefined;
        if (!has(inOf(w.productionInvoiceId), PI) || ws === undefined || ws.not !== null) {
          throw new Error(
            `productionInvoiceItem.findMany: thiếu productionInvoiceId.in / workshopId.not=null (${JSON.stringify(args, replacer)})`,
          );
        }
        return Promise.resolve([{ productionInvoiceId: PI, workshopId: WORKSHOP }]);
      }),
    },
    warehouse: {
      findFirst: jest.fn((args: Args) => {
        const w = args?.where ?? {};
        if (w.kind !== 'SON')
          throw new Error(`warehouse.findFirst: loại lạ ${JSON.stringify(args, replacer)}`);
        if ('workshopId' in w) {
          // workshopHasPaint(xưởng)
          counts.hasPaint += 1;
          if (w.workshopId !== WORKSHOP) throw new Error('warehouse.findFirst: sai xưởng');
          return Promise.resolve({ id: SON_WAREHOUSE.id });
        }
        // kindWarehouseOf(SON): kho Sơn dùng chung, lấy kho đầu tiên đang hoạt động.
        counts.kindWarehouse += 1;
        return Promise.resolve(SON_WAREHOUSE);
      }),
    },
  };

  // Bản giả ném lỗi khi gặp bảng không có trong danh sách (không nuốt lời gọi lạ).
  const bag: Record<string, unknown> = models;
  const strict = new Proxy(bag, {
    get(target, prop) {
      if (typeof prop === 'symbol' || prop in target) return target[prop as string];
      if (prop === 'then') return undefined;
      throw new Error(`prisma.${prop}: bảng không có trong bản giả - lời gọi lạ`);
    },
  });
  return { fake: strict as unknown as PrismaServiceType, counts };
}

function makeService(fake: PrismaServiceType): WeavingIssuesService {
  return new WeavingIssuesService(
    fake,
    {} as never,
    {} as never,
    {} as never,
    {} as unknown as RealtimeService,
    {} as never,
    {} as never,
  );
}

describe('WeavingIssuesService.getIssuePlanBatch - tra xưởng / kho gộp, không lặp theo lệnh (Gói 2.2)', () => {
  const ids = ORDERS.map((o) => String(o.id));

  it('AC 2.2-a: 3 lệnh cùng PI -> productionInvoiceItem.findUnique không gọi mỗi lệnh (tối đa 1 lần cho cả lô)', async () => {
    const { fake, counts } = makePrisma();
    const result = await makeService(fake).getIssuePlanBatch(ids);

    expect(Object.keys(result).sort()).toEqual(ids);
    expect(counts.itemFindUnique).toBeLessThanOrEqual(1);
  });

  it('AC 2.2-b: tra xưởng của PI / xưởng có kho Sơn / kho Sơn theo loại, mỗi thứ tối đa 1 lần cho (PI, kiểu mảnh)', async () => {
    const { fake, counts } = makePrisma();
    await makeService(fake).getIssuePlanBatch(ids);

    expect(counts.workshopOfPi).toBeLessThanOrEqual(1);
    expect(counts.hasPaint).toBeLessThanOrEqual(1);
    expect(counts.kindWarehouse).toBeLessThanOrEqual(1);
  });

  it('AC 2.2-c: kết quả từng lệnh trong lô == gọi riêng 1 lệnh (kho nguồn, đã xuất / nhận, canIssueQty)', async () => {
    const batch = await makeService(makePrisma().fake).getIssuePlanBatch(ids);

    for (const id of ids) {
      const single = await makeService(makePrisma().fake).getIssuePlanBatch([id]);
      expect(batch[id]).toEqual(single[id]);
    }
    // Có số thật để so (không so rỗng với rỗng): kho nguồn là kho Sơn, đã xuất 10, còn lại theo số mảnh xong ở Sơn.
    const first = batch['1'][0];
    expect(first.sourceWarehouseCode).toBe('phoi-son-han-son-pa');
    expect(first.issuedQty).toBe(10);
    expect(first.totalQty).toBe(40);
    // byPlan = 40 - 10 = 30; byStock = (20 + 5 x 1) = 25 -> min = 25
    expect(first.canIssueQty).toBe(25);
    expect(first.allocations[0].receivedQty).toBe(1);
    // Lệnh 3: totalQty 120, byPlan = 110, byStock = 20 + 15 = 35 -> 35
    expect(batch['3'][0].canIssueQty).toBe(35);
  });
});

// ───────────────────────────────────────────────────────────────────────────────────────────────
// Nhiều PI ở nhiều xưởng: PI 500 (xưởng 1, có kho Sơn), PI 600 (xưởng 2, KHÔNG có kho Sơn), PI 700 (dòng thuộc 2 xưởng - dữ liệu cũ).
// Mảnh 20 cần Hàn + Sơn (kho nguồn = kho Sơn dùng chung); mảnh 21 chỉ Hàn (kho nguồn = kho Hàn RIÊNG của xưởng -> phân biệt được xưởng).
// ───────────────────────────────────────────────────────────────────────────────────────────────
const MULTI_ITEMS = [
  { id: 21n, pi: 500n, ws: 1n },
  { id: 22n, pi: 500n, ws: 1n },
  { id: 23n, pi: 600n, ws: 2n },
  { id: 24n, pi: 600n, ws: 2n },
  { id: 25n, pi: 700n, ws: 1n },
  { id: 26n, pi: 700n, ws: 2n },
];
const MULTI_ORDERS = MULTI_ITEMS.map((it, i) => ({
  id: BigInt(i + 1),
  itemId: it.id,
  pi: it.pi,
  quantity: 10 * (i + 1),
}));
const HAN_PIECE = 21n;

function makeMultiPrisma() {
  const counts = { itemFindUnique: 0, workshopOfPi: 0, workshopBatch: 0 };
  const orderRows = MULTI_ORDERS.map((o) => ({
    id: o.id,
    bomRevisionId: REVISION,
    quantity: o.quantity,
    productionInvoiceItemId: o.itemId,
    productionInvoiceItem: { productionInvoiceId: o.pi },
    wireMaterialId: null,
    cushionMaterialId: null,
  }));
  const piece = (id: bigint) => ({ id, code: `MANH-${id}`, name: `Mảnh ${id}` });
  const orderIds = (args: Args, label: string): bigint[] => {
    const ids = inOf(args?.where?.productionOrderId);
    if (!Array.isArray(ids)) throw new Error(`${label}: where thiếu productionOrderId.in`);
    return ids as bigint[];
  };
  const withWorkshop = MULTI_ITEMS.filter((it) => it.ws != null);

  const models = {
    productionOrder: {
      findMany: jest.fn((args: Args) => {
        const ids = inOf(args?.where?.id);
        if (!Array.isArray(ids)) throw new Error('productionOrder.findMany: where thiếu id.in');
        return Promise.resolve(orderRows.filter((o) => has(ids, o.id)));
      }),
    },
    bomPiece: {
      findMany: jest.fn(() =>
        Promise.resolve([
          {
            id: 1n,
            bomRevisionId: REVISION,
            pieceId: PIECE,
            qtyPerUnit: 4,
            isWoven: true,
            needsHan: true,
            needsSon: true,
            piece: piece(PIECE),
          },
          {
            id: 2n,
            bomRevisionId: REVISION,
            pieceId: HAN_PIECE,
            qtyPerUnit: 2,
            isWoven: true,
            needsHan: true,
            needsSon: false,
            piece: piece(HAN_PIECE),
          },
        ]),
      ),
    },
    weavingIssue: {
      findMany: jest.fn((args: Args) => {
        orderIds(args, 'weavingIssue.findMany');
        return Promise.resolve([]);
      }),
    },
    weavingReceipt: {
      findMany: jest.fn((args: Args) => {
        orderIds(args, 'weavingReceipt.findMany');
        return Promise.resolve([]);
      }),
    },
    materialGroup: { findMany: jest.fn(() => Promise.resolve([])) },
    pieceMaterialItem: { findMany: jest.fn(() => Promise.resolve([])) },
    bomOption: { findMany: jest.fn(() => Promise.resolve([])) },
    weavingIssueMaterial: {
      findMany: jest.fn((args: Args) => {
        orderIds(args, 'weavingIssueMaterial.findMany');
        return Promise.resolve([]);
      }),
    },
    // Mảnh 20 xong ở SƠN, mảnh 21 xong ở HÀN: 20 + 5 x id lệnh.
    productionBatch: {
      findMany: jest.fn((args: Args) => {
        const ids = orderIds(args, 'productionBatch.findMany');
        return Promise.resolve(
          MULTI_ORDERS.filter((o) => has(ids, o.id)).flatMap((o) => [
            {
              productionOrderId: o.id,
              pieceId: PIECE,
              stage: MfgStage.SON,
              reportedQty: 20 + 5 * Number(o.id),
            },
            {
              productionOrderId: o.id,
              pieceId: HAN_PIECE,
              stage: MfgStage.HAN,
              reportedQty: 7 + Number(o.id),
            },
          ]),
        );
      }),
    },
    warehouseTransferPieceItem: {
      findMany: jest.fn((args: Args) => {
        orderIds(args, 'warehouseTransferPieceItem.findMany');
        return Promise.resolve([]);
      }),
    },
    issueSlipLine: {
      findMany: jest.fn((args: Args) => {
        orderIds(args, 'issueSlipLine.findMany');
        return Promise.resolve([]);
      }),
    },
    cancelledGoodsTransfer: {
      groupBy: jest.fn((args: Args) => {
        if (!Array.isArray(inOf(args?.where?.targetItemId))) {
          throw new Error('cancelledGoodsTransfer.groupBy: where thiếu targetItemId.in');
        }
        return Promise.resolve([]);
      }),
    },
    productionInvoiceItem: {
      findUnique: jest.fn((args: Args) => {
        counts.itemFindUnique += 1;
        const it = MULTI_ITEMS.find((x) => x.id === (args?.where?.id as bigint));
        if (!it) throw new Error('productionInvoiceItem.findUnique: id lạ');
        return Promise.resolve({ productionInvoiceId: it.pi });
      }),
      // WorkshopWarehouseResolver.workshopIdOfPi (đường 1 lệnh): PI có dòng thuộc 2 xưởng -> lấy dòng đầu như cũ.
      findFirst: jest.fn((args: Args) => {
        counts.workshopOfPi += 1;
        const w = args?.where ?? {};
        if (typeof w.productionInvoiceId !== 'bigint' || !('workshopId' in w)) {
          throw new Error(
            `productionInvoiceItem.findFirst: sai where ${JSON.stringify(args, replacer)}`,
          );
        }
        const row = withWorkshop.find((it) => it.pi === w.productionInvoiceId);
        return Promise.resolve(row ? { workshopId: row.ws } : null);
      }),
      // preloadWorkshopOfPis: BẮT BUỘC lọc dòng đã gán xưởng + theo lô PI, nếu không thì ném lỗi.
      findMany: jest.fn((args: Args) => {
        counts.workshopBatch += 1;
        const w = args?.where ?? {};
        const pis = inOf(w.productionInvoiceId);
        const ws = w.workshopId as { not?: unknown } | undefined;
        if (!Array.isArray(pis) || ws === undefined || ws.not !== null) {
          throw new Error(
            `productionInvoiceItem.findMany: thiếu productionInvoiceId.in / workshopId.not=null (${JSON.stringify(args, replacer)})`,
          );
        }
        return Promise.resolve(
          withWorkshop
            .filter((it) => has(pis, it.pi))
            .map((it) => ({ productionInvoiceId: it.pi, workshopId: it.ws })),
        );
      }),
    },
    warehouse: {
      findFirst: jest.fn((args: Args) => {
        const w = args?.where ?? {};
        if (w.kind === 'SON' && 'workshopId' in w) {
          // workshopHasPaint: chỉ xưởng 1 có kho Sơn.
          return Promise.resolve(w.workshopId === 1n ? { id: SON_WAREHOUSE.id } : null);
        }
        if (w.kind === 'SON') return Promise.resolve(SON_WAREHOUSE);
        if (w.kind === 'HAN' && typeof w.workshopId === 'bigint') {
          return Promise.resolve({
            id: 80n + w.workshopId,
            code: `han-xuong-${w.workshopId}`,
            kind: 'HAN',
            workshopId: w.workshopId,
          });
        }
        throw new Error(`warehouse.findFirst: lời gọi lạ ${JSON.stringify(args, replacer)}`);
      }),
    },
  };

  const bag: Record<string, unknown> = models;
  const strict = new Proxy(bag, {
    get(target, prop) {
      if (typeof prop === 'symbol' || prop in target) return target[prop as string];
      if (prop === 'then') return undefined;
      throw new Error(`prisma.${prop}: bảng không có trong bản giả - lời gọi lạ`);
    },
  });
  return { fake: strict as unknown as PrismaServiceType, counts };
}

describe('getIssuePlanBatch - nhiều PI nhiều xưởng (nạp sẵn xưởng của PI)', () => {
  const sourcesOf = (
    plan: Record<string, { pieceId: string; sourceWarehouseCode: string | null }[]>,
    id: bigint,
  ) =>
    Object.fromEntries(plan[String(id)].map((p) => [p.pieceId, p.sourceWarehouseCode])) as Record<
      string,
      string | null
    >;

  it('AC 2.2-d: 2 PI ở 2 xưởng (1 có kho Sơn, 1 không): kho nguồn từng lệnh đúng theo xưởng của PI và giống weavingSourceOf gọi riêng', async () => {
    const { fake, counts } = makeMultiPrisma();
    const service = makeService(fake);
    const orders = MULTI_ORDERS.filter((o) => o.pi === 500n || o.pi === 600n);
    const plan = await service.getIssuePlanBatch(orders.map((o) => String(o.id)));

    for (const o of orders) {
      const ws = o.pi === 500n ? 1n : 2n;
      const src = sourcesOf(plan, o.id);
      // Mảnh Hàn + Sơn: kho Sơn dùng chung (xưởng 2 không có kho Sơn riêng -> sơn nhờ), mảnh chỉ Hàn: kho Hàn của chính xưởng.
      expect(src[String(PIECE)]).toBe(SON_WAREHOUSE.code);
      expect(src[String(HAN_PIECE)]).toBe(`han-xuong-${ws}`);
      // Đường 1 lệnh: weavingSourceOf gọi riêng cho từng (lệnh, kiểu mảnh) trên 1 bộ tra mới.
      const solo = makeService(makeMultiPrisma().fake);
      const son = await solo.weavingSourceOf(
        makeMultiPrisma().fake,
        { productionInvoiceItemId: o.itemId },
        { needsHan: true, needsSon: true },
      );
      const han = await solo.weavingSourceOf(
        makeMultiPrisma().fake,
        { productionInvoiceItemId: o.itemId },
        { needsHan: true, needsSon: false },
      );
      expect(src[String(PIECE)]).toBe(son?.warehouse.code);
      expect(src[String(HAN_PIECE)]).toBe(han?.warehouse.code);
    }
    // Xưởng của 2 PI nạp bằng 1 truy vấn gộp (bản giả đã kiểm where), không tra từng PI / từng lệnh.
    expect(counts.workshopBatch).toBe(1);
    expect(counts.workshopOfPi).toBe(0);
    expect(counts.itemFindUnique).toBeLessThanOrEqual(1);
  });

  it('AC 2.2-e: PI có dòng thuộc 2 xưởng (không nạp sẵn): kết quả từng lệnh == gọi 1 lệnh', async () => {
    const orders = MULTI_ORDERS.filter((o) => o.pi === 700n).map((o) => String(o.id));
    const batch = await makeService(makeMultiPrisma().fake).getIssuePlanBatch(orders);

    for (const id of orders) {
      const single = await makeService(makeMultiPrisma().fake).getIssuePlanBatch([id]);
      expect(batch[id]).toEqual(single[id]);
    }
    // Có số thật để so: kho Hàn là kho của xưởng 1 (dòng đầu của PI), cả 2 lệnh.
    expect(batch[orders[0]].map((p) => p.sourceWarehouseCode).sort()).toEqual([
      'han-xuong-1',
      SON_WAREHOUSE.code,
    ]);
    expect(batch[orders[1]].map((p) => p.sourceWarehouseCode).sort()).toEqual([
      'han-xuong-1',
      SON_WAREHOUSE.code,
    ]);
  });
});
