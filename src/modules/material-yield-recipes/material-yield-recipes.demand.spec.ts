import { PrismaServiceType } from '../../prisma/prisma.service';
import { MaterialYieldRecipesService } from './material-yield-recipes.service';

/**
 * D11 (26/12/2026): số "còn thiếu / còn xuất" của vật tư ra theo lệnh (vd chân nhôm). Cần 120 chân, 1 thanh ra 12 chân (10 thanh).
 */
const OUT = 60n;
const IN = 61n;
const PI = 500n;
const dec = (n: number) => ({ toNumber: () => n });

interface Scenario {
  /** Đã xuất nguyên liệu cho (lệnh, công thức). */
  issued?: number;
  /** Lệnh đã làm ra. */
  made?: number;
  /** Đã xuất đan cho lệnh. */
  woven?: number;
  /** Tồn vật tư ra theo id kho. */
  stock?: Record<string, number>;
  /** Xưởng của lệnh (mặc định xưởng 1 = xưởng của kho gốc). */
  workshopId?: bigint;
  /** Lệnh khác đã nhập hàng vào kho gốc và còn cần số đó. */
  otherMade?: number;
  /** KCS đã chấm không đạt cho (lệnh, công thức). */
  failed?: number;
}

function build(s: Scenario) {
  const recipe = {
    id: 7n,
    outputMaterialId: OUT,
    inputMaterialId: IN,
    piecesPerBar: 12,
    processSteps: [],
    isActive: true,
    sharedPoolSince: null,
    outputMaterial: { id: OUT, code: 'CHAN', name: 'Chân', unit: 'cái', warehouseId: 3n },
    inputMaterial: { id: IN, code: 'NHOM', name: 'Nhôm', unit: 'cây', warehouseId: 3n },
  };
  const order = (pi: bigint) => ({
    id: pi,
    bomRevisionId: 10n,
    quantity: 120,
    productionInvoiceItem: { productionInvoiceId: pi },
  });
  const madeRows = [
    ...(s.made ? [{ materialId: OUT, warehouseId: 3n, piId: PI, qty: dec(s.made) }] : []),
    ...(s.otherMade ? [{ materialId: OUT, warehouseId: 3n, piId: 900n, qty: s.otherMade }] : []),
  ].map((r) => ({ ...r, qty: typeof r.qty === 'number' ? r.qty : r.qty.toNumber() }));
  const prisma = {
    materialYieldRecipe: { findMany: jest.fn().mockResolvedValue([recipe]) },
    productionOrder: {
      findMany: jest.fn(
        (a: { where: { productionInvoiceItem: { productionInvoiceId: unknown } } }) =>
          Promise.resolve(
            a.where.productionInvoiceItem.productionInvoiceId === PI ? [order(PI)] : [order(900n)],
          ),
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
      findMany: jest.fn().mockResolvedValue([{ bomRevisionId: 10n, pieceId: 20n, qtyPerUnit: 1 }]),
    },
    material: {
      findMany: jest
        .fn()
        .mockResolvedValue([
          { id: OUT, warehouse: { id: 3n, code: 'phoi', kind: 'PHOI', workshopId: 1n } },
        ]),
    },
    productionInvoiceItem: {
      findFirst: jest.fn().mockResolvedValue({ workshopId: s.workshopId ?? 1n }),
    },
    warehouse: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ id: 30n, code: 'phoi-2', kind: 'PHOI', workshopId: 2n }),
    },
    stockQuant: {
      findMany: jest.fn().mockResolvedValue(
        Object.entries(s.stock ?? {}).map(([warehouseId, qty]) => ({
          materialId: OUT,
          warehouseId: BigInt(warehouseId),
          qty: dec(qty),
        })),
      ),
    },
    materialYieldRecipeIssue: {
      aggregate: jest
        .fn()
        .mockResolvedValue({ _sum: { issuedQty: s.issued ? dec(s.issued) : null } }),
    },
    qcReview: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { failedQty: s.failed ?? null } }),
    },
    $queryRaw: jest.fn((strings: TemplateStringsArray) =>
      Promise.resolve(
        strings.join(' ').includes('weaving_issue_materials')
          ? s.woven
            ? [{ materialId: OUT, piId: PI, cancelled: false, finished: false, qty: s.woven }]
            : []
          : madeRows,
      ),
    ),
  };
  return new MaterialYieldRecipesService(prisma as unknown as PrismaServiceType);
}

const demandOf = async (s: Scenario) => (await build(s).getProductionDemand(PI.toString()))[0];

describe('MaterialYieldRecipesService.getProductionDemand (D11)', () => {
  it.each([
    // [tên ca, dữ liệu, còn xuất (thanh), thiếu, cần làm (đã gồm phần đã làm)]
    ['xuất 6, làm 72 còn trong kho', { issued: 6, made: 72, stock: { '3': 72 } }, 4, 48, 120],
    ['xuất 6, chưa làm', { issued: 6 }, 4, 120, 120],
    ['xuất đủ 10, làm 72', { issued: 10, made: 72, stock: { '3': 72 } }, 0, 48, 120],
    ['xuất 6, làm 72, đã đan 72', { issued: 6, made: 72, woven: 72 }, 4, 48, 120],
    ['làm đủ 120, đã đan hết', { issued: 10, made: 120, woven: 120 }, 0, 0, 120],
  ])('%s', async (_name, scenario, toIssue, missing, toMake) => {
    const d = await demandOf(scenario);
    expect(d).toMatchObject({
      requiredOutputQty: 120,
      shortfallOutputQty: missing,
      requiredInputQty: Math.ceil(missing / 12),
      inputToIssueQty: toIssue,
      outputToMakeQty: toMake,
    });
  });

  it('lệnh xưởng khác: đọc tồn ở kho của xưởng làm lệnh, không đọc kho gốc', async () => {
    const d = await demandOf({ workshopId: 2n, stock: { '3': 120, '30': 24 } });
    expect(d).toMatchObject({ onHandOutputQty: 24, shortfallOutputQty: 96 });
  });

  it('tồn là phần lệnh khác còn cần thì không tính cho lệnh này', async () => {
    const d = await demandOf({ otherMade: 50, stock: { '3': 50 } });
    expect(d).toMatchObject({ onHandOutputQty: 0, shortfallOutputQty: 120 });
  });
});

// B3 (vòng 2, 26/12/2026): thanh đã xuất mà chưa làm phải trừ vào số còn xuất, kể cả khi lệnh dùng được chân có sẵn trong kho.
describe('MaterialYieldRecipesService.getProductionDemand - số còn xuất khi kho có sẵn chân (B3)', () => {
  it.each([
    // [tên ca, dữ liệu, còn xuất (thanh)]
    ['kho sẵn 60, xuất 5 (đủ phần thiếu), chưa làm', { issued: 5, stock: { '3': 60 } }, 0],
    ['kho sẵn 60, xuất 2, chưa làm', { issued: 2, stock: { '3': 60 } }, 3],
    [
      'kho sẵn 60, xuất 5, làm 60 mà KCS loại 12: xuất bù 1',
      { issued: 5, made: 48, failed: 12, stock: { '3': 108 } },
      1,
    ],
    [
      'xuất đủ trần 10, KCS loại 12: không vượt trần',
      { issued: 10, made: 108, failed: 12, stock: { '3': 108 } },
      0,
    ],
  ])('%s', async (_name, scenario, toIssue) => {
    const d = await demandOf(scenario);
    expect(d.inputToIssueQty).toBe(toIssue);
  });
});
