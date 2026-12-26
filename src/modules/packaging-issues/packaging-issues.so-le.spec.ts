import 'reflect-metadata';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import { AccessoryItemKind } from '../../generated/prisma/client';
import { RealtimeService } from '../../realtime/realtime.service';
import { NotificationsService } from '../notifications/notifications.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { PackagingIssuesService } from './packaging-issues.service';

jest.mock('../stock/sku-priority.util', () => ({
  ...jest.requireActual<Record<string, unknown>>('../stock/sku-priority.util'),
  loadSkuPriorityHoldback: jest.fn(() => Promise.resolve({ qty: 0, holders: [] })),
}));

// Số lẻ hàng đếm 22/12 - P3 đóng gói (AC8): trần = ceil(min(định mức, Chuyền kiểm) - đã xuất), tính một lần.
const COUNT_UNITS = ['Cái', 'Con', 'Tấm', 'Cuộn', 'Hộp', 'Gói'];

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

describe('PackagingIssuesService - số lẻ hàng đếm (P3-AC8)', () => {
  let service: PackagingIssuesService;
  let qtyPerUnit: number;
  let checkedQty: number;
  let issuedSoFar: number;
  let physicalStockQty: number;
  let availableQty: number | null;
  let material: Record<string, unknown>;
  let prisma: Record<string, Record<string, jest.Mock>> & {
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  };

  const order = {
    id: 1n,
    poNumber: 'PO-31-1',
    bomRevisionId: 5n,
    quantity: 10,
    productionInvoiceItemId: 21n,
    mfgProduct: { name: 'Ghế demo' },
    productionInvoiceItem: {
      salesOrder: { orderCode: 'PO-31' },
      productionInvoice: { code: 'PI-31' },
      warehouseCode: 'thanh-pham',
    },
  };
  const vatTuTp = { id: 2n, code: 'vat-tu-tp', name: 'Kho VT' };
  const thanhPham = { id: 6n, code: 'thanh-pham', name: 'Kho TP' };
  const production = { id: 99n, code: 'PRODUCTION', name: 'SX' };

  beforeEach(() => {
    qtyPerUnit = 0.55; // x 10 = định mức 5,5
    checkedQty = 999; // số sản phẩm đã qua Chuyền kiểm (mỗi sản phẩm 1 mảnh)
    issuedSoFar = 0;
    physicalStockQty = 9999;
    availableQty = null;
    material = {
      id: 30n,
      code: 'HOP-01',
      name: 'Hộp thử',
      unit: 'Hộp',
      purchaseRoundUp: null,
      warehouseId: 2n,
      warehouse: { id: 2n, code: 'vat-tu-tp' },
    };
    const accessoryRow = () => ({
      id: 1n,
      bomRevisionId: 5n,
      materialId: 30n,
      kind: AccessoryItemKind.PACKAGING,
      qtyPerUnit: { toNumber: () => qtyPerUnit },
    });
    prisma = {
      issueSlipLine: { groupBy: jest.fn().mockResolvedValue([]) },
      packagingIssue: {
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(() =>
          Promise.resolve({
            id: 100n,
            productionOrderId: 1n,
            materialId: 30n,
            issuedQty: { toNumber: () => 1 },
            idempotencyKey: null,
            issuedAt: new Date(),
            issuedById: 'user-1',
            note: null,
            productionOrder: order,
            material,
          }),
        ),
        aggregate: jest.fn(() =>
          Promise.resolve({ _sum: { issuedQty: { toNumber: () => issuedSoFar } } }),
        ),
      },
      productionOrder: {
        findUnique: jest.fn().mockResolvedValue(order),
        findMany: jest.fn().mockResolvedValue([order]),
        findFirst: jest.fn().mockResolvedValue({ id: 9n }),
      },
      productionInvoiceItem: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ productionInvoiceId: 500n }),
      },
      material: { findUnique: jest.fn(() => Promise.resolve(material)) },
      bomOption: { findMany: jest.fn().mockResolvedValue([]) },
      bomAccessoryItem: {
        findFirst: jest.fn(() => Promise.resolve(accessoryRow())),
        findMany: jest.fn(() => Promise.resolve([{ ...accessoryRow(), material }])),
      },
      bomPiece: {
        findMany: jest.fn().mockResolvedValue([{ bomRevisionId: 5n, pieceId: 40n, qtyPerUnit: 1 }]),
      },
      transferCheckResult: {
        groupBy: jest.fn(() =>
          Promise.resolve([{ productionInvoiceItemId: 21n, pieceId: 40n, _sum: { checkedQty } }]),
        ),
      },
      warehouse: {
        findUnique: jest.fn(({ where }: { where: { code: string } }) =>
          Promise.resolve(
            { 'vat-tu-tp': vatTuTp, 'thanh-pham': thanhPham, PRODUCTION: production }[where.code] ??
              null,
          ),
        ),
        findUniqueOrThrow: jest.fn(({ where }: { where: { code: string } }) =>
          Promise.resolve(
            where.code === 'vat-tu-tp'
              ? vatTuTp
              : where.code === 'PRODUCTION'
                ? production
                : thanhPham,
          ),
        ),
      },
      $executeRaw: jest.fn().mockResolvedValue(0),
      $queryRaw: jest.fn((strings: TemplateStringsArray) =>
        strings.join('').includes('production_orders')
          ? Promise.resolve([{ floorStage: 'ACTIVE' }])
          : Promise.resolve([{ qty: { toNumber: () => physicalStockQty } }]),
      ),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma))),
    } as never;
    const reservations = {
      getAvailableQty: jest.fn((_tx: unknown, _wh: unknown, _m: unknown, onHand: number) =>
        Promise.resolve(availableQty ?? onHand),
      ),
      drainPoolBestEffort: jest.fn().mockResolvedValue(undefined),
    };
    const countableUnits = {
      list: jest.fn().mockResolvedValue(COUNT_UNITS),
      invalidate: jest.fn(),
    };
    service = build(
      PackagingIssuesService,
      new Map<unknown, unknown>([
        [StockLedgerService, { postEntry: jest.fn().mockResolvedValue(undefined) }],
        [StockReservationsService, reservations],
        [
          NotificationsService,
          { emit: jest.fn().mockResolvedValue(undefined), resolve: jest.fn() },
        ],
        [
          RealtimeService,
          { publishEntityChanged: jest.fn(), publishNotificationCreated: jest.fn() },
        ],
        [CountableUnitsService, countableUnits],
      ]),
      prisma,
    );
  });

  const create = (issuedQty: number) =>
    service.create('1', { materialId: '30', issuedQty }, 'user-1', null);

  it('P3-AC8: định mức 5,5 Hộp, Chuyền kiểm đủ: xuất 6 qua (trần 6), xuất 7 bị chặn (400 định mức)', async () => {
    await expect(create(6)).resolves.toBeDefined();
    await expect(create(7)).rejects.toThrow(/vượt quá/);
  });

  it('P3-AC8: Chuyền kiểm mới cho 4,95 (9 sản phẩm) -> xuất 5 qua; xuất 6 bị chặn bởi Chuyền kiểm (409)', async () => {
    checkedQty = 9;
    await expect(create(5)).resolves.toBeDefined();
    await expect(create(6)).rejects.toThrow(/Chuyền kiểm/);
  });

  it('P3-AC8: đã xuất 5 trên định mức 5,5 -> còn ceil(0,5) = 1: xuất 1 qua, xuất 2 chặn', async () => {
    issuedSoFar = 5;
    await expect(create(1)).resolves.toBeDefined();
    await expect(create(2)).rejects.toThrow(/vượt quá/);
  });

  it('D13a: còn xuất được 0 (định mức 2,0001 đã xuất 2) thì câu lỗi không có ngoặc "phần còn lại"', async () => {
    qtyPerUnit = 0.20001;
    issuedSoFar = 2;
    const err = await create(1).catch((e: Error) => e);
    expect((err as Error).message).toContain('còn 0');
    expect((err as Error).message).not.toContain('phần còn lại');
  });

  it('vật tư Kg giữ trần lẻ: định mức 5,5 Kg, xuất 6 bị chặn', async () => {
    material.unit = 'Kg';
    await expect(create(6)).rejects.toThrow(/vượt quá/);
  });

  it('khả dụng lẻ: tồn 3, khả dụng 0,84 -> xuất 1 qua (ceil khả dụng); tồn thật 0,9 -> 409', async () => {
    physicalStockQty = 3;
    availableQty = 0.84;
    await expect(create(1)).resolves.toBeDefined();
    physicalStockQty = 0.9;
    await expect(create(1)).rejects.toThrow(/Tồn kho/);
  });

  it('remainingQuotaInTx (lập phiếu): min(5,5; 4,95) = 4,95 -> 5; Chuyền kiểm đủ -> 6; đã xuất 6 -> 0', async () => {
    const remaining = async () => {
      const prepared = await service.prepareIssue('1', { materialId: '30', issuedQty: 1 }, null);
      return service.remainingQuotaInTx(prisma as never, prepared);
    };
    checkedQty = 9;
    expect(await remaining()).toBe(5);
    checkedQty = 999;
    expect(await remaining()).toBe(6);
    issuedSoFar = 6;
    expect(await remaining()).toBe(0);
  });

  it('kế hoạch xuất: remainingToIssue của hàng đếm đã ceil một lần + countable; Kg giữ lẻ', async () => {
    checkedQty = 9;
    const hop = await service.getBulkPlan(['1']);
    expect(hop[0].remainingToIssue).toBe(5);
    expect((hop[0] as unknown as { countable: boolean }).countable).toBe(true);
    material.unit = 'Kg';
    const kg = await service.getBulkPlan(['1']);
    expect(kg[0].remainingToIssue).toBe(4.95);
    expect((kg[0] as unknown as { countable: boolean }).countable).toBe(false);
  });

  describe('Rà soát 23/12 - kế hoạch xuất: làm tròn lên phần còn lại TRƯỚC, rồi mới trừ phiếu chờ ký', () => {
    const pending = (qty: number) =>
      prisma.issueSlipLine.groupBy.mockResolvedValue([
        {
          productionOrderId: 1n,
          materialId: 30n,
          stage: null,
          _sum: { qty: { toNumber: () => qty } },
        },
      ]);
    const issued = (qty: number) =>
      prisma.packagingIssue.findMany.mockResolvedValue([
        { productionOrderId: 1n, materialId: 30n, issuedQty: { toNumber: () => qty } },
      ]);
    const remaining = async () => (await service.getBulkPlan(['1']))[0].remainingToIssue;

    beforeEach(() => {
      qtyPerUnit = 0.15; // x 10 = định mức 1,5 Hộp, Chuyền kiểm đủ
    });

    it('hàng đếm: định mức 1,5 Hộp, phiếu chờ ký 2 (= trần ceil) -> remainingToIssue 0, không báo vượt', async () => {
      pending(2);
      expect(await remaining()).toBe(0);
    });

    it('hàng đếm: định mức 1,5 Hộp, phiếu chờ ký 3 (vượt thật) -> -1', async () => {
      pending(3);
      expect(await remaining()).toBe(-1);
    });

    it('hàng đếm: định mức 1,5, đã xuất 1, phiếu chờ ký 1 -> 0', async () => {
      issued(1);
      pending(1);
      expect(await remaining()).toBe(0);
    });

    it('hàng đếm: Chuyền kiểm mới cho 0,45 (3 sản phẩm), phiếu chờ ký 1 -> 0 (base = min(định mức, kiểm))', async () => {
      checkedQty = 3;
      pending(1);
      expect(await remaining()).toBe(0);
    });

    it('hàng không đếm: 1,5 Kg, phiếu chờ ký 0,5 -> 1 (giữ cách cũ)', async () => {
      material.unit = 'Kg';
      pending(0.5);
      expect(await remaining()).toBe(1);
    });
  });
});
