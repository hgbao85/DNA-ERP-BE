import { DEFAULT_COUNTABLE_UNITS } from '../../common/utils/countable-unit.util';
import type { MaterialsShortageRow } from './materials-shortage.types';
import { MaterialsShortageService } from './materials-shortage.service';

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

/** Trường mới theo contract 22/12 - tuỳ chọn để spec biên dịch được trên code cũ. */
type ShortRowView = MaterialsShortageRow & { roundUp?: boolean };

const NOW = new Date('2026-12-03T03:00:00.000Z');
const at = (day: string) => new Date(`${day}T00:00:00+07:00`);

interface MatOpts {
  id: bigint;
  code: string;
  unit: string;
  purchaseRoundUp?: boolean | null;
}
const mat = (o: MatOpts) => ({
  id: o.id,
  code: o.code,
  name: `Vật tư ${o.code}`,
  unit: o.unit,
  purchaseRoundUp: o.purchaseRoundUp ?? null,
  detailKind: null,
  warehouseId: null,
  warehouse: null,
  materialGroup: { name: 'Nhóm', systemKey: null },
});

/** Mỗi vật tư giữ chỗ cho 1 lệnh, tồn 0, nên dòng "thiếu" = đúng số giữ chỗ. */
const run = async (
  demands: { material: MatOpts; qty: number; stockLengthMm?: number }[],
  shared?: { patId: bigint; laTamId: bigint },
) => {
  (loadSharedPoolRecipes as jest.Mock).mockResolvedValue(
    shared
      ? [
          {
            recipeId: 8n,
            outputMaterialId: shared.patId,
            inputMaterialId: shared.laTamId,
            piecesPerBar: 90,
            sharedPoolSince: new Date('2026-12-01T00:00:00Z'),
          },
        ]
      : [],
  );
  (loadSharedPoolDemand as jest.Mock).mockResolvedValue(
    shared
      ? [
          {
            workshopId: 1n,
            productionInvoiceId: 8n,
            productionInvoiceItemId: 12n,
            outputMaterialId: shared.patId,
            recipeId: 8n,
            remaining: 905,
          },
        ]
      : [],
  );
  (sharedPoolWarehouseId as jest.Mock).mockImplementation((_db: unknown, materialId: bigint) =>
    Promise.resolve(shared && materialId === shared.patId ? 32n : 33n),
  );

  const mats = demands.map((d) => mat(d.material));
  const extra = shared
    ? [
        mat({ id: shared.patId, code: 'SAT-039', unit: 'cái' }),
        mat({ id: shared.laTamId, code: 'TAM-LA-01', unit: 'tấm' }),
      ]
    : [];
  const piItem = {
    id: 11n,
    productionInvoiceId: 7n,
    lsxCode: null,
    materialDeadline: null,
    finishedMaterialDeadline: null,
    wireMaterialId: null,
    cushionMaterialId: null,
    productionInvoice: { code: 'PI-7', deadline: null },
    stages: [{ stageType: 'PHOI_START', deadline: at('2026-12-10') }],
  };
  const prisma = {
    purchaseProposalItem: { findMany: jest.fn().mockResolvedValue([]) },
    stockReservation: {
      findMany: jest.fn().mockResolvedValue(
        mats.map((m, i) => ({
          materialId: m.id,
          quantity: demands[i].qty,
          consumedQty: 0,
          stockLengthMm: demands[i].stockLengthMm ?? 0,
          spec: '',
          productionInvoiceId: 7n,
          warehouse: { workshopId: 2n },
          material: m,
        })),
      ),
    },
    productionInvoiceItem: {
      findMany: jest.fn().mockResolvedValue([
        piItem,
        {
          ...piItem,
          id: 12n,
          productionInvoiceId: 8n,
          productionInvoice: { code: 'PI-8', deadline: null },
        },
      ]),
    },
    stockQuant: { findMany: jest.fn().mockResolvedValue([]) },
    productionInvoice: { findMany: jest.fn().mockResolvedValue([]) },
    material: { findMany: jest.fn().mockResolvedValue([...mats, ...extra]) },
    workshop: {
      findMany: jest.fn().mockResolvedValue([
        { id: 1n, name: 'Phú An' },
        { id: 2n, name: 'Phước An' },
      ]),
    },
    warehouse: { findMany: jest.fn().mockResolvedValue([]) },
    systemConfig: {
      findUnique: jest.fn().mockResolvedValue({ countableUnits: [...DEFAULT_COUNTABLE_UNITS] }),
    },
  };
  const countable = {
    list: jest.fn().mockResolvedValue([...DEFAULT_COUNTABLE_UNITS]),
    invalidate: jest.fn(),
  };
  const Ctor = MaterialsShortageService as unknown as new (
    ...a: unknown[]
  ) => MaterialsShortageService;
  const res = await new Ctor(prisma, countable).get(14, NOW);
  return res.rows as ShortRowView[];
};

describe('MaterialsShortageService - cờ roundUp (P2-AC4, P2-AC5)', () => {
  it('P2-AC5: vật tư Cái ô trống roundUp=true; Cái + purchaseRoundUp=false thì false; Kg + true thì true; Kg ô trống false', async () => {
    const rows = await run([
      { material: { id: 1n, code: 'CAI-TRONG', unit: 'Cái' }, qty: 1053.57 },
      { material: { id: 2n, code: 'CAI-FALSE', unit: 'Cái', purchaseRoundUp: false }, qty: 3.4 },
      { material: { id: 3n, code: 'KG-TRUE', unit: 'Kg', purchaseRoundUp: true }, qty: 2.2 },
      { material: { id: 4n, code: 'KG-TRONG', unit: 'Kg' }, qty: 12.4 },
    ]);
    const by = (code: string) => rows.find((r) => r.code === code);
    expect(by('CAI-TRONG')).toMatchObject({ roundUp: true, shortQty: 1053.57 });
    expect(by('CAI-FALSE')).toMatchObject({ roundUp: false, shortQty: 3.4 });
    expect(by('KG-TRUE')).toMatchObject({ roundUp: true, shortQty: 2.2 });
    expect(by('KG-TRONG')).toMatchObject({ roundUp: false, shortQty: 12.4 });
  });

  it('P2-AC2: sắt cây (stockLengthMm 6000, đơn vị "cây" nằm trong danh sách) roundUp=false, shortQty giữ nguyên', async () => {
    const rows = await run([
      { material: { id: 5n, code: 'SAT-V', unit: 'Cây' }, qty: 1234.5, stockLengthMm: 6000 },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ unit: 'cây', roundUp: false, shortQty: 1234.5 });
  });

  it('P2-AC4: dòng tồn chung (TON_CHUNG_RA đơn vị cái, TON_CHUNG_VAO đơn vị tấm) roundUp=false, số giữ lẻ', async () => {
    const rows = await run([], { patId: 62n, laTamId: 63n });
    const ra = rows.find((r) => r.pool === 'TON_CHUNG_RA');
    const vao = rows.find((r) => r.pool === 'TON_CHUNG_VAO');
    expect(ra).toBeDefined();
    expect(vao).toBeDefined();
    expect(ra?.roundUp).toBe(false);
    expect(vao?.roundUp).toBe(false);
  });
});
