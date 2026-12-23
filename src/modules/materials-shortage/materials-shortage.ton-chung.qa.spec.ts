import { DEFAULT_COUNTABLE_UNITS } from '../../common/utils/countable-unit.util';
import type { MaterialsShortageRow } from './materials-shortage.types';
import { MaterialsShortageService } from './materials-shortage.service';

/**
 * Lỗi C phần 1 - AC22..AC25, AC18: dòng "Thiếu theo ngày" cho tồn chung (chốt / pat theo xưởng, sắt phi / la tấm theo xưởng).
 * Dữ liệu tồn chung đọc qua shared-pool-demand.util (contract Lead) nên giả lập đúng 3 hàm đó; phần còn lại là prisma giả
 * LỌC theo where.warehouseId / materialId như Prisma. Spec do QA viết TRƯỚC khi Dev BE #3 làm: nếu Dev đọc dữ liệu bằng
 * truy vấn khác thì chỉnh lại fixture, không đổi số kỳ vọng.
 */
jest.mock('../material-yield-recipes/shared-pool-demand.util', () => ({
  loadSharedPoolRecipes: jest.fn(),
  loadSharedPoolDemand: jest.fn(),
  sharedPoolWarehouseId: jest.fn(),
}));

import {
  loadSharedPoolDemand,
  loadSharedPoolRecipes,
  sharedPoolWarehouseId,
} from '../material-yield-recipes/shared-pool-demand.util';

const NOW = new Date('2026-12-03T03:00:00.000Z'); // 03/12/2026 10:00 VN
const NOW_LATE = new Date('2026-12-10T03:00:00.000Z'); // 10/12 - đã qua hạn nhập 09/12
const at = (day: string) => new Date(`${day}T00:00:00+07:00`);

const CHOT = 60n; // vật tư ra: chốt Fi6 (kg)
const SAT_PHI = 61n; // vật tư vào: sắt phi 6 (kg)
const PAT = 62n; // vật tư ra: pat (cái)
const LA_TAM = 63n; // vật tư vào: la tấm (tấm)
const WS_X = 1n;
const WS_Y = 2n;

const mat = (id: bigint, code: string, name: string, unit: string) => ({
  id,
  code,
  name,
  unit,
  detailKind: null,
  materialGroup: { name: 'Sắt' },
});
const MATERIALS = [
  mat(CHOT, 'SAT-042', 'Chốt Fi6', 'kg'),
  mat(SAT_PHI, 'SAT-PHI-06', 'Sắt phi 6', 'kg'),
  mat(PAT, 'SAT-039', 'Pat', 'cái'),
  mat(LA_TAM, 'TAM-LA-01', 'La tấm', 'tấm'),
];

/** Kho tồn chung: (vật tư, xưởng) -> kho. Vật tư ra và vật tư vào ở kho khác nhau. */
const WAREHOUSE: Record<string, bigint> = {
  [`${CHOT}:${WS_X}`]: 30n,
  [`${SAT_PHI}:${WS_X}`]: 31n,
  [`${PAT}:${WS_X}`]: 32n,
  [`${LA_TAM}:${WS_X}`]: 33n,
  [`${CHOT}:${WS_Y}`]: 40n,
  [`${SAT_PHI}:${WS_Y}`]: 41n,
};

const recipe = (recipeId: bigint, out: bigint, inp: bigint, ppb: number) => ({
  recipeId,
  outputMaterialId: out,
  inputMaterialId: inp,
  piecesPerBar: ppb,
  sharedPoolSince: new Date('2026-12-01T00:00:00Z'),
});

const demandRow = (pi: bigint, itemId: bigint, out: bigint, remaining: number, ws = WS_X) => ({
  workshopId: ws,
  productionInvoiceId: pi,
  productionInvoiceItemId: itemId,
  outputMaterialId: out,
  recipeId: out === CHOT ? 7n : 8n,
  remaining,
});

const item = (
  id: bigint,
  pi: bigint,
  stages: { stageType: string; deadline: Date }[],
  materialDeadline: Date | null = null,
) => ({
  id,
  productionInvoiceId: pi,
  lsxCode: null,
  materialDeadline,
  finishedMaterialDeadline: null,
  wireMaterialId: null,
  cushionMaterialId: null,
  productionInvoice: { code: `PI-${pi}`, deadline: null },
  stages,
});

interface Quant {
  materialId: bigint;
  warehouseId: bigint;
  stockLengthMm: number;
  spec: string;
  qty: number;
}
const quant = (materialId: bigint, warehouseId: bigint, qty: number): Quant => ({
  materialId,
  warehouseId,
  stockLengthMm: 0,
  spec: '',
  qty,
});

describe('MaterialsShortageService - tồn chung (QA lỗi C, AC22-AC25, AC18)', () => {
  let lines: unknown[];
  let items: ReturnType<typeof item>[];
  let quants: Quant[];
  let service: MaterialsShortageService;

  const inFilter = (v: unknown, x: bigint): boolean =>
    v == null ||
    (typeof v === 'bigint'
      ? v === x
      : Array.isArray((v as { in?: bigint[] }).in)
        ? (v as { in: bigint[] }).in.includes(x)
        : true);

  beforeEach(() => {
    lines = [];
    items = [];
    quants = [];
    (loadSharedPoolRecipes as jest.Mock).mockResolvedValue([
      recipe(7n, CHOT, SAT_PHI, 1),
      recipe(8n, PAT, LA_TAM, 90),
    ]);
    (sharedPoolWarehouseId as jest.Mock).mockImplementation(
      (_db: unknown, materialId: bigint, workshopId: bigint) =>
        Promise.resolve(WAREHOUSE[`${materialId}:${workshopId}`]),
    );
    (loadSharedPoolDemand as jest.Mock).mockResolvedValue([]);
    const prisma = {
      purchaseProposalItem: { findMany: jest.fn(() => Promise.resolve(lines)) },
      stockReservation: { findMany: jest.fn().mockResolvedValue([]) },
      productionInvoiceItem: { findMany: jest.fn(() => Promise.resolve(items)) },
      stockQuant: {
        findMany: jest.fn((a?: { where?: { materialId?: unknown; warehouseId?: unknown } }) =>
          Promise.resolve(
            quants.filter(
              (q) =>
                inFilter(a?.where?.materialId, q.materialId) &&
                inFilter(a?.where?.warehouseId, q.warehouseId),
            ),
          ),
        ),
      },
      productionInvoice: {
        findMany: jest.fn().mockResolvedValue([
          { id: 7n, code: 'PI-7' },
          { id: 8n, code: 'PI-8' },
        ]),
      },
      material: { findMany: jest.fn().mockResolvedValue(MATERIALS) },
      workshop: {
        findMany: jest.fn().mockResolvedValue([
          { id: WS_X, name: 'Xưởng X' },
          { id: WS_Y, name: 'Xưởng Y' },
        ]),
      },
      warehouse: { findMany: jest.fn().mockResolvedValue([]) },
    };
    service = new MaterialsShortageService(
      prisma as never,
      {
        list: () => Promise.resolve([...DEFAULT_COUNTABLE_UNITS]),
        invalidate: () => undefined,
      } as never,
    );
  });

  /** AC22: L1 30 kg chốt (PHOI_START 10/12), L2 20 kg (PHOI_START 14/12); tồn chốt 5; sắt phi tồn 10, không hàng về. */
  const setupAc22 = () => {
    (loadSharedPoolDemand as jest.Mock).mockResolvedValue([
      demandRow(7n, 11n, CHOT, 30),
      demandRow(8n, 12n, CHOT, 20),
    ]);
    items = [
      item(11n, 7n, [{ stageType: 'PHOI_START', deadline: at('2026-12-10') }]),
      item(12n, 8n, [{ stageType: 'PHOI_START', deadline: at('2026-12-14') }], at('2026-12-09')),
    ];
    quants = [quant(CHOT, 30n, 5), quant(SAT_PHI, 31n, 10)];
  };

  const sharedRows = async (now: Date = NOW) => {
    const r = await service.get(14, now);
    return {
      r,
      ra: r.rows.find((x) => x.pool === 'TON_CHUNG_RA' && x.materialId === String(CHOT)),
      vao: r.rows.find((x) => x.pool === 'TON_CHUNG_VAO' && x.materialId === String(SAT_PHI)),
    };
  };

  it('AC22: dòng chốt theo xưởng: tồn 5, cầu 50, L1 thiếu từ 11/12, L2 từ 15/12', async () => {
    setupAc22();
    const { ra } = await sharedRows();
    expect(ra).toBeDefined();
    expect(ra).toMatchObject({
      pool: 'TON_CHUNG_RA',
      warehouseName: 'Xưởng X',
      negativeStock: false,
      onHand: 5,
      demandInHorizon: 50,
      firstShortDay: '2026-12-11',
      shortQty: 45,
    });
    expect(ra?.lenhs.map((l) => [l.piId, l.needDay, l.needQty, l.shortQty])).toEqual([
      ['7', '2026-12-11', 30, 25],
      ['8', '2026-12-15', 20, 20],
    ]);
  });

  it('AC22: dòng sắt phi theo xưởng: cầu 25,25 (11/12) + 20,2 (15/12), cung 10, thiếu 35,45 từ 11/12', async () => {
    setupAc22();
    const { vao } = await sharedRows();
    expect(vao).toBeDefined();
    expect(vao).toMatchObject({
      pool: 'TON_CHUNG_VAO',
      warehouseName: 'Xưởng X',
      onHand: 10,
      firstShortDay: '2026-12-11',
    });
    expect(vao?.demandInHorizon).toBeCloseTo(45.45, 4);
    expect(vao?.shortQty).toBeCloseTo(35.45, 4);
    expect(vao?.lenhs.map((l) => [l.piId, l.needDay])).toEqual([
      ['7', '2026-12-11'],
      ['8', '2026-12-15'],
    ]);
    expect(vao?.lenhs[0]?.needQty).toBeCloseTo(25.25, 4);
    expect(vao?.lenhs[1]?.needQty).toBeCloseTo(20.2, 4);
  });

  const lineSharedPool36 = () => ({
    materialId: SAT_PHI,
    buyQty: 36,
    orderQty: null,
    receivedQty: 0,
    status: 'PURCHASING',
    stockLengthMm: null,
    spec: null,
    sharedPool: true,
    receiveWarehouseCode: null,
    proposal: { productionInvoiceId: 8n },
    material: mat(SAT_PHI, 'SAT-PHI-06', 'Sắt phi 6', 'kg'),
  });

  it('AC23: 36 kg tồn chung đã đặt, hạn nhập 09/12 chưa tới -> không thiếu sắt phi; không thành nhu cầu của L2', async () => {
    setupAc22();
    lines = [lineSharedPool36()];
    const { r, vao } = await sharedRows(NOW);
    expect(vao).toBeDefined();
    expect(vao?.shortQty).toBe(0);
    expect(vao?.firstShortDay).toBeNull();
    // R4: dòng sharedPool không được cộng thành nhu cầu theo lệnh của L2 (không có dòng 'LENH' cho sắt phi).
    expect(r.rows.some((x) => x.pool === 'LENH' && x.materialId === String(SAT_PHI))).toBe(false);
  });

  it('AC23: tới / quá hạn nhập 09/12 mà chưa nhập -> không tính là sẽ về, báo thiếu lại', async () => {
    setupAc22();
    lines = [lineSharedPool36()];
    const { vao } = await sharedRows(NOW_LATE);
    expect(vao).toBeDefined();
    expect(vao?.shortQty).toBeGreaterThan(0);
    expect(vao?.firstShortDay).toBe('2026-12-11');
  });

  it('AC24: la tấm của xưởng X gộp pat tồn chung với giữ chỗ pat kiểu (i) của lệnh A trong 1 dòng, lenhs có cả A', async () => {
    (loadSharedPoolDemand as jest.Mock).mockResolvedValue([demandRow(8n, 12n, PAT, 900)]);
    items = [
      item(11n, 7n, [{ stageType: 'PHOI_START', deadline: at('2026-12-08') }]),
      item(12n, 8n, [{ stageType: 'PHOI_START', deadline: at('2026-12-10') }]),
    ];
    quants = [quant(LA_TAM, 33n, 2)];
    // Lệnh A (PI 7) giữ la tấm cho pat kiểu (i): giữ chỗ ACTIVE 3 tấm ở kho 33.
    const prismaReservation = {
      materialId: LA_TAM,
      quantity: 3,
      consumedQty: 0,
      stockLengthMm: 0,
      spec: '',
      productionInvoiceId: 7n,
      material: mat(LA_TAM, 'TAM-LA-01', 'La tấm', 'tấm'),
    };
    (
      service as unknown as { prisma: { stockReservation: { findMany: jest.Mock } } }
    ).prisma.stockReservation.findMany.mockResolvedValue([prismaReservation]);
    const r = await service.get(14, NOW);
    const laRows = r.rows.filter((x) => x.materialId === String(LA_TAM));
    expect(laRows).toHaveLength(1);
    expect(laRows[0]).toMatchObject({ pool: 'TON_CHUNG_VAO', warehouseName: 'Xưởng X' });
    const pis = laRows[0]?.lenhs.map((l) => l.piId).sort();
    expect(pis).toEqual(['7', '8']);
  });

  it('AC18: tồn pat -70 (Hàn báo vượt tồn) -> dòng pat negativeStock = true, onHand -70', async () => {
    (loadSharedPoolDemand as jest.Mock).mockResolvedValue([demandRow(7n, 11n, PAT, 100)]);
    items = [item(11n, 7n, [{ stageType: 'PHOI_START', deadline: at('2026-12-10') }])];
    quants = [quant(PAT, 32n, -70)];
    const r = await service.get(14, NOW);
    const pat = r.rows.find((x) => x.pool === 'TON_CHUNG_RA' && x.materialId === String(PAT));
    expect(pat).toBeDefined();
    expect(pat?.negativeStock).toBe(true);
    expect(pat?.onHand).toBe(-70);
  });

  it('hai xưởng không lẫn số: chốt của X và Y là hai dòng riêng, mỗi dòng theo kho của xưởng mình', async () => {
    (loadSharedPoolDemand as jest.Mock).mockResolvedValue([
      demandRow(7n, 11n, CHOT, 30, WS_X),
      demandRow(8n, 12n, CHOT, 10, WS_Y),
    ]);
    items = [
      item(11n, 7n, [{ stageType: 'PHOI_START', deadline: at('2026-12-10') }]),
      item(12n, 8n, [{ stageType: 'PHOI_START', deadline: at('2026-12-10') }]),
    ];
    quants = [quant(CHOT, 30n, 5), quant(CHOT, 40n, 100)];
    const r = await service.get(14, NOW);
    const chot = r.rows.filter((x) => x.pool === 'TON_CHUNG_RA' && x.materialId === String(CHOT));
    expect(chot).toHaveLength(2);
    const byName: Record<string, MaterialsShortageRow | undefined> = {};
    for (const x of chot) byName[x.warehouseName ?? ''] = x;
    expect(byName['Xưởng X']).toMatchObject({ onHand: 5, demandInHorizon: 30, shortQty: 25 });
    expect(byName['Xưởng Y']).toMatchObject({ onHand: 100, demandInHorizon: 10, shortQty: 0 });
  });

  it('AC25: PHOI_START trống nhưng có FRAME_HAN -> ngày cần = FRAME_HAN', async () => {
    (loadSharedPoolDemand as jest.Mock).mockResolvedValue([demandRow(7n, 11n, CHOT, 30)]);
    items = [item(11n, 7n, [{ stageType: 'FRAME_HAN', deadline: at('2026-12-12') }])];
    quants = [quant(CHOT, 30n, 0)];
    const r = await service.get(14, NOW);
    const ra = r.rows.find((x) => x.pool === 'TON_CHUNG_RA' && x.materialId === String(CHOT));
    expect(ra?.lenhs[0]?.needDay).toBe('2026-12-12');
  });

  it('AC25: lệnh không có PHOI_START, FRAME_HAN lẫn hạn PI -> không vào dòng thời gian, ghi chú "chưa có ngày cần"', async () => {
    (loadSharedPoolDemand as jest.Mock).mockResolvedValue([demandRow(7n, 11n, CHOT, 30)]);
    items = [item(11n, 7n, [])];
    quants = [quant(CHOT, 30n, 0)];
    const r = await service.get(14, NOW);
    expect(r.rows.filter((x) => x.pool === 'TON_CHUNG_RA')).toEqual([]);
    expect(r.notes.join(' ')).toContain('chưa có ngày cần');
  });
});
