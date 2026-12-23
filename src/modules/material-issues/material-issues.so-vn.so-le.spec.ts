import 'reflect-metadata';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import { MfgStage } from '../../generated/prisma/client';
import { RealtimeService } from '../../realtime/realtime.service';
import { NotificationsService } from '../notifications/notifications.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { MaterialIssuesService } from './material-issues.service';

jest.mock('../stock/sku-priority.util', () => ({
  ...jest.requireActual<Record<string, unknown>>('../stock/sku-priority.util'),
  loadSkuPriorityHoldback: jest.fn(() => Promise.resolve({ qty: 0, holders: [] })),
}));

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

/** Số lẻ hàng đếm - lỗi QA 22/12: số trong câu lỗi vượt trần của hàng đếm viết kiểu Việt (10,4 chứ không phải 10.4). */
describe('MaterialIssuesService - câu lỗi vượt trần hàng đếm viết số kiểu Việt', () => {
  let service: MaterialIssuesService;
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
  const material = {
    id: 30n,
    code: 'MUT-01',
    name: 'Cuộn thử',
    unit: 'Cuộn',
    purchaseRoundUp: null,
    warehouseId: 2n,
    warehouse: { id: 2n, code: 'vat-tu-tp' },
  };

  beforeEach(() => {
    prisma = {
      issueSlipLine: { groupBy: jest.fn().mockResolvedValue([]) },
      materialIssue: {
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        aggregate: jest.fn(() => Promise.resolve({ _sum: { issuedQty: { toNumber: () => 6 } } })),
      },
      productionOrder: {
        findUnique: jest.fn().mockResolvedValue(order),
        findFirst: jest.fn().mockResolvedValue({ id: 9n }),
      },
      productionInvoiceItem: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ productionInvoiceId: 500n }),
      },
      material: { findUnique: jest.fn().mockResolvedValue(material) },
      consumableBom: {
        findUnique: jest.fn().mockResolvedValue({
          id: 1n,
          bomRevisionId: 5n,
          stage: MfgStage.HAN,
          materialId: 30n,
          qtyPerUnit: { toNumber: () => 1.04 }, // x 10 = định mức 10,4
        }),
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
          : Promise.resolve([{ qty: { toNumber: () => 9999 } }]),
      ),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma))),
    } as never;
    service = build(
      MaterialIssuesService,
      new Map<unknown, unknown>([
        [StockLedgerService, { postEntry: jest.fn().mockResolvedValue(undefined) }],
        [
          StockReservationsService,
          {
            getAvailableQty: jest.fn((_t: unknown, _w: unknown, _m: unknown, onHand: number) =>
              Promise.resolve(onHand),
            ),
            drainPoolBestEffort: jest.fn().mockResolvedValue(undefined),
          },
        ],
        [
          NotificationsService,
          { emit: jest.fn().mockResolvedValue(undefined), resolve: jest.fn() },
        ],
        [
          RealtimeService,
          { publishEntityChanged: jest.fn(), publishNotificationCreated: jest.fn() },
        ],
        [
          CountableUnitsService,
          { list: jest.fn().mockResolvedValue(COUNT_UNITS), invalidate: jest.fn() },
        ],
      ]),
      prisma,
    );
  });

  it('định mức 10,4, đã xuất 6, xuất 6 (còn 4,4 -> trần 5): câu lỗi chứa "10,4" và không chứa "10.4"', async () => {
    const err = (await service
      .create('1', { stage: MfgStage.HAN, materialId: '30', issuedQty: 6 }, 'user-1', null)
      .catch((e: unknown) => e)) as Error;

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/vượt quá/);
    expect(err.message).toContain('10,4');
    expect(err.message).not.toContain('10.4');
    expect(err.message).not.toMatch(/\d\.\d/);
  });
});
