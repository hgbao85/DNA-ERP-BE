import 'reflect-metadata';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import { MfgStage } from '../../generated/prisma/client';
import { RealtimeService } from '../../realtime/realtime.service';
import { NotificationsService } from '../notifications/notifications.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { MaterialIssuesService } from './material-issues.service';

// YC11 mặc định không chừa - ca YC11 có test riêng ở material-issues.service.spec.
jest.mock('../stock/sku-priority.util', () => ({
  ...jest.requireActual<Record<string, unknown>>('../stock/sku-priority.util'),
  loadSkuPriorityHoldback: jest.fn(() => Promise.resolve({ qty: 0, holders: [] })),
}));

// Số lẻ hàng đếm 22/12 - P3 xuất vật tư tiêu hao: trần định mức = ceil(phần còn lại) ở lập phiếu + xác nhận + kế hoạch xuất.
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

describe('MaterialIssuesService - số lẻ hàng đếm (P3)', () => {
  let service: MaterialIssuesService;
  let physicalStockQty: number;
  let availableQty: number | null;
  let issuedSoFar: number;
  let bomQtyPerUnit: number;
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
    productionInvoiceItemId: 20n,
    productionInvoiceItem: {
      salesOrder: { orderCode: 'PO-31' },
      productionInvoice: { code: 'PI-31' },
    },
  };
  const issueRow = () => ({
    id: 100n,
    stage: MfgStage.HAN,
    productionOrderId: 1n,
    materialId: 30n,
    issuedQty: { toNumber: () => 1 },
    status: 'RECEIVED',
    idempotencyKey: null,
    issuedAt: new Date(),
    issuedById: 'user-1',
    receivedQty: null,
    receivedAt: null,
    receivedById: null,
    productionOrder: order,
    material,
  });

  beforeEach(() => {
    physicalStockQty = 9999;
    availableQty = null; // null = khả dụng bằng tồn thật
    issuedSoFar = 0;
    bomQtyPerUnit = 0.024; // x 10 = định mức 0,24
    material = {
      id: 30n,
      code: 'MUT-01',
      name: 'Cuộn thử',
      unit: 'Cuộn',
      purchaseRoundUp: null,
      warehouseId: 2n,
      warehouse: { id: 2n, code: 'vat-tu-tp' },
    };
    prisma = {
      issueSlipLine: { groupBy: jest.fn().mockResolvedValue([]) },
      materialIssue: {
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(() => Promise.resolve(issueRow())),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        aggregate: jest.fn(() =>
          Promise.resolve({ _sum: { issuedQty: { toNumber: () => issuedSoFar } } }),
        ),
      },
      productionOrder: {
        findUnique: jest.fn().mockResolvedValue(order),
        findFirst: jest.fn().mockResolvedValue({ id: 9n }),
      },
      productionInvoiceItem: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ productionInvoiceId: 500n }),
      },
      material: { findUnique: jest.fn(() => Promise.resolve(material)) },
      consumableBom: {
        findUnique: jest.fn(() =>
          Promise.resolve({
            id: 1n,
            bomRevisionId: 5n,
            stage: MfgStage.HAN,
            materialId: 30n,
            qtyPerUnit: { toNumber: () => bomQtyPerUnit },
          }),
        ),
        findMany: jest.fn(() =>
          Promise.resolve([
            {
              id: 1n,
              bomRevisionId: 5n,
              stage: MfgStage.HAN,
              materialId: 30n,
              qtyPerUnit: { toNumber: () => bomQtyPerUnit },
              material,
            },
          ]),
        ),
      },
      warehouse: {
        findUniqueOrThrow: jest.fn(({ where }: { where: { code: string } }) =>
          Promise.resolve(
            where.code === 'vat-tu-tp'
              ? { id: 2n, code: 'vat-tu-tp', name: 'Kho' }
              : { id: 9n, code: 'PRODUCTION', name: 'SX' },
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
      MaterialIssuesService,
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
    service.create('1', { stage: MfgStage.HAN, materialId: '30', issuedQty }, 'user-1', null);

  describe('P3-AC6 - trần xuất = ceil(phần còn lại) khi xác nhận (createInTx)', () => {
    it('định mức 0,24 Cuộn, chưa xuất: xuất 1 Cuộn qua', async () => {
      await expect(create(1)).resolves.toBeDefined();
      expect(prisma.materialIssue.create).toHaveBeenCalledTimes(1);
    });

    it('định mức 0,24 Cuộn: xuất 2 Cuộn vẫn bị chặn (trần = 1)', async () => {
      await expect(create(2)).rejects.toThrow(/vượt quá/);
      expect(prisma.materialIssue.create).not.toHaveBeenCalled();
    });

    it('định mức 10,4, đã xuất 10: xuất 1 qua; đã xuất 11 thì xuất thêm 1 bị chặn', async () => {
      bomQtyPerUnit = 1.04;
      issuedSoFar = 10;
      await expect(create(1)).resolves.toBeDefined();
      issuedSoFar = 11;
      await expect(create(1)).rejects.toThrow(/vượt quá/);
    });

    it('kg vẫn giữ trần lẻ: định mức 0,24 Kg, xuất 1 bị chặn', async () => {
      material.unit = 'Kg';
      await expect(create(1)).rejects.toThrow(/vượt quá/);
    });

    it('câu lỗi vượt trần của hàng đếm nêu số đã làm tròn lên kèm (định mức ..., được xuất làm tròn lên)', async () => {
      await expect(create(2)).rejects.toThrow(/được xuất làm tròn lên/);
    });
  });

  it('D13a: còn xuất được 0 (định mức 2,0001 đã xuất 2) thì câu lỗi không có ngoặc "phần còn lại"', async () => {
    bomQtyPerUnit = 0.20001;
    issuedSoFar = 2;
    const err = await create(1).catch((e: Error) => e);
    expect((err as Error).message).toContain('còn 0)');
    expect((err as Error).message).not.toContain('phần còn lại');
  });

  describe('P3-AC6 - remainingQuotaInTx (lập phiếu XK) cùng trần ceil', () => {
    const remaining = async () => {
      const prepared = await service.prepareIssue(
        '1',
        { stage: MfgStage.HAN, materialId: '30', issuedQty: 1 },
        null,
      );
      return service.remainingQuotaInTx(prisma as never, prepared);
    };

    it('còn 0,24 Cuộn -> 1; còn 10,4 (đã xuất 10 của 10,4 -> 0,4) -> 1', async () => {
      expect(await remaining()).toBe(1);
      bomQtyPerUnit = 1.04;
      issuedSoFar = 10;
      expect(await remaining()).toBe(1);
    });

    it('đã xuất đủ ceil (1 trên 0,24) -> còn 0, không âm; Kg 0,24 -> giữ 0,24', async () => {
      issuedSoFar = 1;
      expect(await remaining()).toBe(0);
      issuedSoFar = 0;
      material.unit = 'Kg';
      expect(await remaining()).toBe(0.24);
    });
  });

  describe('khả dụng hàng đếm so ceil(khả dụng) VÀ tồn thật (quyết định mục 1)', () => {
    it('tồn 3, giữ chỗ lệnh khác làm khả dụng 0,84 (định mức còn dư): xuất 1 qua', async () => {
      bomQtyPerUnit = 1.04;
      physicalStockQty = 3;
      availableQty = 0.84;
      await expect(create(1)).resolves.toBeDefined();
    });

    it('khả dụng 0,84 nhưng tồn thật chỉ 0,9: xuất 1 vượt tồn thật -> 409', async () => {
      bomQtyPerUnit = 1.04;
      physicalStockQty = 0.9;
      availableQty = 0.84;
      await expect(create(1)).rejects.toThrow(/Tồn kho/);
    });

    it('vật tư Kg: khả dụng 0,84 thì xuất 1 vẫn bị chặn như cũ (không ceil)', async () => {
      material.unit = 'Kg';
      bomQtyPerUnit = 1; // định mức 10
      physicalStockQty = 3;
      availableQty = 0.84;
      await expect(create(1)).rejects.toThrow(/Tồn kho/);
    });
  });

  describe('P3-AC9 - kế hoạch xuất', () => {
    it('Cuộn còn 0,24 -> remainingToIssue 1, countable true; Kg còn 0,24 -> 0,24, countable false', async () => {
      const cuon = await service.getIssuePlan('1');
      expect(cuon[0].remainingToIssue).toBe(1);
      expect((cuon[0] as unknown as { countable: boolean }).countable).toBe(true);
      material.unit = 'Kg';
      const kg = await service.getIssuePlan('1');
      expect(kg[0].remainingToIssue).toBe(0.24);
      expect((kg[0] as unknown as { countable: boolean }).countable).toBe(false);
    });

    it('còn 10,4 -> 11; trừ phiếu chờ ký: còn 10,4 mà phiếu chờ có 10 -> ceil(0,4) = 1', async () => {
      bomQtyPerUnit = 1.04;
      expect((await service.getIssuePlan('1'))[0].remainingToIssue).toBe(11);
      prisma.issueSlipLine.groupBy.mockResolvedValue([
        {
          productionOrderId: 1n,
          materialId: 30n,
          stage: MfgStage.HAN,
          _sum: { qty: { toNumber: () => 10 } },
        },
      ]);
      expect((await service.getIssuePlan('1'))[0].remainingToIssue).toBe(1);
    });
  });

  describe('Rà soát 23/12 - kế hoạch xuất: làm tròn lên phần còn lại TRƯỚC, rồi mới trừ phiếu chờ ký', () => {
    const pending = (qty: number) =>
      prisma.issueSlipLine.groupBy.mockResolvedValue([
        {
          productionOrderId: 1n,
          materialId: 30n,
          stage: MfgStage.HAN,
          _sum: { qty: { toNumber: () => qty } },
        },
      ]);

    it('hàng đếm: định mức 0,24 Cuộn, phiếu chờ ký 1 (đúng luật, = trần ceil) -> remainingToIssue 0, không báo vượt', async () => {
      pending(1);
      expect((await service.getIssuePlan('1'))[0].remainingToIssue).toBe(0);
    });

    it('hàng đếm: định mức 0,24 Cuộn, phiếu chờ ký 2 (vượt thật) -> remainingToIssue -1', async () => {
      pending(2);
      expect((await service.getIssuePlan('1'))[0].remainingToIssue).toBe(-1);
    });

    it('hàng không đếm: 0,24 Kg, phiếu chờ ký 0,1 -> 0,14 (giữ cách cũ)', async () => {
      material.unit = 'Kg';
      pending(0.1);
      expect((await service.getIssuePlan('1'))[0].remainingToIssue).toBe(0.14);
    });
  });

  describe('Rà soát 23/12 vòng 2 - V2: định mức 2,0001 Cái đã xuất 2 thì hết, không treo "còn 1"', () => {
    beforeEach(() => {
      bomQtyPerUnit = 0.20001; // x 10 = 2,0001
      issuedSoFar = 2;
    });

    it('V2: kế hoạch xuất -> remainingToIssue 0', async () => {
      prisma.materialIssue.findMany.mockResolvedValue([
        { stage: MfgStage.HAN, materialId: 30n, issuedQty: { toNumber: () => 2 } },
      ]);
      expect((await service.getIssuePlan('1'))[0].remainingToIssue).toBe(0);
    });

    it('V2: lập phiếu xuất thêm 1 bị chặn (vượt quá)', async () => {
      await expect(create(1)).rejects.toThrow(/vượt quá/);
      expect(prisma.materialIssue.create).not.toHaveBeenCalled();
    });
  });
});
