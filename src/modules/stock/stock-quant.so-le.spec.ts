import 'reflect-metadata';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import { StockQuantService } from './stock-quant.service';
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

// Số lẻ hàng đếm 22/12 - P3-AC12: danh sách tồn lẻ cho thủ kho kiểm đếm (GET /stock-quant/fractional).
const COUNT_UNITS = ['Cái', 'Con', 'Tấm', 'Cuộn', 'Hộp', 'Gói', 'Cây'];

type Where = { warehouse?: { isVirtual?: boolean; code?: string } } | undefined;

describe('StockQuantService.findFractional (P3-AC12)', () => {
  let service: StockQuantService;
  let prisma: { stockQuant: { findMany: jest.Mock } };
  let rows: ReturnType<typeof quant>[];

  function quant(o: {
    id: bigint;
    code: string;
    unit: string;
    qty: number;
    wh?: string;
    virtual?: boolean;
    stockLengthMm?: number;
    purchaseRoundUp?: boolean | null;
  }) {
    const warehouseId = o.wh === 'kho-b' ? 2n : o.virtual ? 9n : 1n;
    return {
      id: o.id,
      warehouseId,
      materialId: o.id * 10n,
      segmentSpecId: null,
      pieceId: null,
      productVariantId: null,
      qty: { toNumber: () => o.qty },
      spec: '',
      stockLengthMm: o.stockLengthMm ?? 0,
      updatedAt: new Date('2026-12-22T00:00:00Z'),
      warehouse: {
        id: warehouseId,
        code: o.virtual ? 'OPENING_BALANCE' : (o.wh ?? 'kho-a'),
        name: o.wh ?? 'Kho A',
        isVirtual: o.virtual ?? false,
      },
      material: {
        id: o.id * 10n,
        code: o.code,
        name: `Vật tư ${o.code}`,
        unit: o.unit,
        purchaseRoundUp: o.purchaseRoundUp ?? null,
        materialGroup: { systemKey: o.unit === 'Cây' ? 'STEEL_BAR' : 'OTHER' },
      },
      segmentSpec: null,
      piece: null,
      productVariant: null,
    };
  }

  beforeEach(() => {
    rows = [
      quant({ id: 1n, code: 'CAI-01', unit: 'Cái', qty: 2.5 }),
      quant({ id: 2n, code: 'CON-01', unit: 'Con', qty: 17.24 }),
      quant({ id: 3n, code: 'KG-01', unit: 'Kg', qty: 3.2 }),
      quant({ id: 4n, code: 'TAM-01', unit: 'Tấm', qty: 8 }),
      quant({ id: 5n, code: 'CAI-02', unit: 'Cái', qty: 4.5, virtual: true }),
    ];
    // Giả lập DB: lọc kho ảo / phạm vi kho nếu service đẩy xuống where (nếu lọc trong bộ nhớ thì cũng đúng).
    prisma = {
      stockQuant: {
        findMany: jest.fn(({ where }: { where?: Where }) =>
          Promise.resolve(
            rows.filter(
              (r) =>
                (where?.warehouse?.isVirtual === undefined ||
                  r.warehouse.isVirtual === where.warehouse.isVirtual) &&
                (where?.warehouse?.code === undefined || r.warehouse.code === where.warehouse.code),
            ),
          ),
        ),
      },
    };
    const reservations = { getReservedQtyMap: jest.fn().mockResolvedValue(new Map()) };
    const countableUnits = {
      list: jest.fn().mockResolvedValue(COUNT_UNITS),
      invalidate: jest.fn(),
    };
    // Service mới nhận thêm CountableUnitsService (contract mục 2) ở cuối danh sách phụ thuộc.
    service = build(
      StockQuantService,
      new Map<unknown, unknown>([
        [StockReservationsService, reservations],
        [CountableUnitsService, countableUnits],
      ]),
      prisma,
    );
  });

  const call = (scope: string | null) =>
    (
      service as unknown as {
        findFractional: (s: string | null) => Promise<Record<string, unknown>[]>;
      }
    ).findFractional(scope);

  it('P3-AC12: chỉ trả Cái 2,5 và Con 17,24 (gợi ý 3 và 17); loại Kg, Tấm nguyên, kho ảo', async () => {
    const res = await call(null);
    expect(res.map((r) => [r.materialCode, r.qty, r.suggestedQty])).toEqual([
      ['CAI-01', 2.5, 3],
      ['CON-01', 17.24, 17],
    ]);
    expect(res[0]).toEqual(
      expect.objectContaining({
        warehouseCode: 'kho-a',
        materialName: 'Vật tư CAI-01',
        unit: 'Cái',
        availableQty: 2.5,
      }),
    );
  });

  it('P3-AC12: thủ kho có warehouseScope chỉ thấy kho của mình', async () => {
    rows.push(quant({ id: 6n, code: 'CAI-03', unit: 'Cái', qty: 1.5, wh: 'kho-b' }));
    const res = await call('kho-b');
    expect(res.map((r) => r.materialCode)).toEqual(['CAI-03']);
  });

  it('quyết định mục 1: purchaseRoundUp=false ghi đè danh sách -> không vào danh sách lẻ; =true ép cả Kg', async () => {
    rows = [
      quant({ id: 1n, code: 'CAI-F', unit: 'Cái', qty: 2.5, purchaseRoundUp: false }),
      quant({ id: 3n, code: 'KG-T', unit: 'Kg', qty: 3.2, purchaseRoundUp: true }),
    ];
    const res = await call(null);
    expect(res.map((r) => r.materialCode)).toEqual(['KG-T']);
  });

  it('quyết định mục 1: sắt cây lẻ (0,36 cây) KHÔNG thuộc việc này -> không liệt kê', async () => {
    rows = [quant({ id: 7n, code: 'SAT-25', unit: 'Cây', qty: 0.36, stockLengthMm: 6000 })];
    expect(await call(null)).toEqual([]);
  });

  it('ca biên: không có tồn nào -> mảng rỗng', async () => {
    rows = [];
    expect(await call(null)).toEqual([]);
  });
});
