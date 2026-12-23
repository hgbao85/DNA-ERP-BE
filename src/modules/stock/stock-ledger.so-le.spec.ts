import 'reflect-metadata';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import { Prisma } from '../../generated/prisma/client';
import { RealtimeService } from '../../realtime/realtime.service';
import { StockLedgerService } from './stock-ledger.service';
import { StockReservationsService } from './stock-reservations.service';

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

// Số lẻ hàng đếm 22/12 - P3 chỉnh tồn: kiểm TỒN SAU CHỈNH nguyên (không kiểm phần chênh), kiểm sau khoá FOR UPDATE.
const COUNT_UNITS = ['Cái', 'Con', 'Tấm', 'Cuộn', 'Hộp', 'Gói'];

describe('StockLedgerService.adjust - tồn sau chỉnh của hàng đếm phải nguyên (P3-AC10)', () => {
  let service: StockLedgerService;
  let prisma: {
    stockLedger: { findUnique: jest.Mock; create: jest.Mock };
    warehouse: { findMany: jest.Mock };
    material: { findUnique: jest.Mock };
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let materialRow: Record<string, unknown>;

  const real = { id: 1n, code: 'kho-vat-tu', name: 'Kho vật tư', isVirtual: false };
  const virtual = { id: 2n, code: 'OPENING_BALANCE', name: 'Cân đối tồn kho', isVirtual: true };
  const ledgerRow = {
    id: 100n,
    fromWarehouseId: 1n,
    toWarehouseId: 2n,
    materialId: 10n,
    qty: { toNumber: () => 0.24 } as unknown as Prisma.Decimal,
    refType: 'ADJUST',
    createdAt: new Date('2026-12-22T00:00:00Z'),
    createdById: 'user-1',
    stockLengthMm: 0,
    fromWarehouse: real,
    toWarehouse: virtual,
    material: { id: 10n, code: 'VT-01', name: 'Vật tư', unit: 'Con' },
  };

  // Tồn hiện có 17,24 Con (hoặc 12 Kg); thủ kho gửi phần chênh + tồn lúc mở form.
  const adjust = (o: { qty: number; increase: boolean; expected: number; key: string }) =>
    service.adjust(
      {
        fromWarehouseId: o.increase ? '2' : '1',
        toWarehouseId: o.increase ? '1' : '2',
        materialId: '10',
        qty: o.qty,
        note: 'kiểm đếm',
        expectedWarehouseId: '1',
        expectedCurrentQty: o.expected,
      },
      o.key,
      'user-1',
      null,
    );

  beforeEach(() => {
    materialRow = {
      id: 10n,
      code: 'VT-01',
      unit: 'Con',
      purchaseRoundUp: null,
      stockLengthMm: null,
      materialGroup: { systemKey: 'OTHER' },
    };
    prisma = {
      stockLedger: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(ledgerRow),
      },
      warehouse: { findMany: jest.fn().mockResolvedValue([real, virtual]) },
      material: { findUnique: jest.fn(() => Promise.resolve(materialRow)) },
      $queryRaw: jest.fn().mockResolvedValue([{ qty: { toNumber: () => 17.24 } }]),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma))),
    };
    const realtime = { publishEntityChanged: jest.fn(), publishNotificationCreated: jest.fn() };
    const reservations = { getReservedQty: jest.fn().mockResolvedValue(0) };
    const countableUnits = {
      list: jest.fn().mockResolvedValue(COUNT_UNITS),
      invalidate: jest.fn(),
    };
    // Service mới nhận thêm CountableUnitsService (contract mục 2): dựng theo kiểu tham số, không phụ thuộc vị trí.
    service = build(
      StockLedgerService,
      new Map<unknown, unknown>([
        [RealtimeService, realtime],
        [StockReservationsService, reservations],
        [CountableUnitsService, countableUnits],
      ]),
      prisma,
    );
  });

  it('P3-AC10: tồn Con 17,24 chỉnh về 17 (chênh 0,24, giảm) -> qua, có ghi sổ', async () => {
    await expect(
      adjust({ qty: 0.24, increase: false, expected: 17.24, key: 'k-ac10-a' }),
    ).resolves.toBeDefined();
    expect(prisma.stockLedger.create).toHaveBeenCalledTimes(1);
  });

  it('P3-AC10: tồn Con 17,24 chỉnh về 17,5 -> 400 "sau khi chỉnh phải là số nguyên", không ghi sổ', async () => {
    await expect(
      adjust({ qty: 0.26, increase: true, expected: 17.24, key: 'k-ac10-b' }),
    ).rejects.toThrow(/sau khi chỉnh phải là số nguyên/);
    expect(prisma.stockLedger.create).not.toHaveBeenCalled();
  });

  it('P3-AC10 (không expectedCurrentQty): tồn nguyên 10 chỉnh +0,5 -> 400, chỉnh -3 về 7 -> qua', async () => {
    prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 10 } }]);
    const noExpected = (qty: number, increase: boolean, key: string) =>
      service.adjust(
        {
          fromWarehouseId: increase ? '2' : '1',
          toWarehouseId: increase ? '1' : '2',
          materialId: '10',
          qty,
          note: 'kiểm đếm',
        },
        key,
        'user-1',
        null,
      );
    await expect(noExpected(0.5, true, 'k-ac10-c')).rejects.toThrow(/phải là số nguyên/);
    expect(prisma.stockLedger.create).not.toHaveBeenCalled();
    await expect(noExpected(3, false, 'k-ac10-d')).resolves.toBeDefined();
    expect(prisma.stockLedger.create).toHaveBeenCalledTimes(1);
  });

  it('P3-AC10: vật tư Kg (không phải hàng đếm) chỉnh từ 12 về 12,3 -> qua', async () => {
    materialRow.unit = 'Kg';
    prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 12 } }]);
    await expect(
      adjust({ qty: 0.3, increase: true, expected: 12, key: 'k-ac10-e' }),
    ).resolves.toBeDefined();
    expect(prisma.stockLedger.create).toHaveBeenCalledTimes(1);
  });

  it('quyết định mục 1: purchaseRoundUp=false ghi đè danh sách -> hàng đơn vị Con vẫn được chỉnh lẻ', async () => {
    materialRow.purchaseRoundUp = false;
    await expect(
      adjust({ qty: 0.26, increase: true, expected: 17.24, key: 'k-ac10-f' }),
    ).resolves.toBeDefined();
  });

  it('quyết định mục 1: purchaseRoundUp=true ghi đè -> vật tư Kg bị bắt nguyên', async () => {
    materialRow.unit = 'Kg';
    materialRow.purchaseRoundUp = true;
    prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 12 } }]);
    await expect(
      adjust({ qty: 0.3, increase: true, expected: 12, key: 'k-ac10-g' }),
    ).rejects.toThrow(/phải là số nguyên/);
  });
});
