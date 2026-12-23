import { DEFAULT_COUNTABLE_UNITS } from '../../common/utils/countable-unit.util';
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

/**
 * N3: dòng 'LENH' của vật tư vào đã có dòng 'TON_CHUNG_VAO' ở xưởng W không lấy tồn của kho xưởng W làm cung
 * (phần đó đã thuộc dòng tồn chung của W) - tránh đếm 1 lần tồn ở 2 dòng.
 */
const NOW = new Date('2026-12-03T03:00:00.000Z');
const at = (day: string) => new Date(`${day}T00:00:00+07:00`);
const PAT = 62n;
const LA_TAM = 63n;
const WS_PHU_AN = 1n;
const WS_PHUOC_AN = 2n;
const WH_PHU_AN = 33n;
const WH_PHUOC_AN = 34n;

const mat = (id: bigint, code: string, name: string, unit: string) => ({
  id,
  code,
  name,
  unit,
  detailKind: null,
  materialGroup: { name: 'Sắt' },
});

describe('MaterialsShortageService - dòng theo lệnh không lấy lại tồn của kho đã thuộc dòng tồn chung (N3)', () => {
  const run = async (quants: { warehouseId: bigint; qty: number }[]) => {
    (loadSharedPoolRecipes as jest.Mock).mockResolvedValue([
      {
        recipeId: 8n,
        outputMaterialId: PAT,
        inputMaterialId: LA_TAM,
        piecesPerBar: 90,
        sharedPoolSince: new Date('2026-12-01T00:00:00Z'),
      },
    ]);
    (loadSharedPoolDemand as jest.Mock).mockResolvedValue([
      {
        workshopId: WS_PHU_AN,
        productionInvoiceId: 8n,
        productionInvoiceItemId: 12n,
        outputMaterialId: PAT,
        recipeId: 8n,
        remaining: 900,
      },
    ]);
    (sharedPoolWarehouseId as jest.Mock).mockImplementation((_db: unknown, materialId: bigint) =>
      Promise.resolve(materialId === PAT ? 32n : WH_PHU_AN),
    );
    const mk = (id: bigint, pi: bigint) => ({
      id,
      productionInvoiceId: pi,
      lsxCode: null,
      materialDeadline: null,
      finishedMaterialDeadline: null,
      wireMaterialId: null,
      cushionMaterialId: null,
      productionInvoice: { code: `PI-${pi}`, deadline: null },
      stages: [{ stageType: 'PHOI_START', deadline: at('2026-12-10') }],
    });
    const items = [mk(11n, 7n), mk(12n, 8n)];
    // Lệnh 7 (xưởng Phước An) giữ 3 tấm la tấm theo lệnh.
    const reservation = {
      materialId: LA_TAM,
      quantity: 3,
      consumedQty: 0,
      stockLengthMm: 0,
      spec: '',
      productionInvoiceId: 7n,
      warehouse: { workshopId: WS_PHUOC_AN },
      material: mat(LA_TAM, 'TAM-LA-01', 'La tấm', 'tấm'),
    };
    const prisma = {
      purchaseProposalItem: { findMany: jest.fn().mockResolvedValue([]) },
      stockReservation: { findMany: jest.fn().mockResolvedValue([reservation]) },
      productionInvoiceItem: { findMany: jest.fn().mockResolvedValue(items) },
      stockQuant: {
        findMany: jest.fn((a?: { where?: { warehouseId?: unknown } }) =>
          Promise.resolve(
            quants.map((q) => ({
              materialId: LA_TAM,
              warehouseId: q.warehouseId,
              stockLengthMm: 0,
              spec: '',
              qty: q.qty,
            })),
          ).then((all) => {
            const wh = a?.where?.warehouseId as { in?: bigint[] } | undefined;
            // Truy vấn của dòng tồn chung lọc theo kho; truy vấn dòng cũ lấy mọi kho.
            return wh?.in ? all.filter((q) => wh.in!.includes(q.warehouseId)) : all;
          }),
        ),
      },
      productionInvoice: { findMany: jest.fn().mockResolvedValue([]) },
      material: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            mat(PAT, 'SAT-039', 'Pat', 'cái'),
            mat(LA_TAM, 'TAM-LA-01', 'La tấm', 'tấm'),
          ]),
      },
      workshop: {
        findMany: jest.fn().mockResolvedValue([
          { id: WS_PHU_AN, name: 'Phú An' },
          { id: WS_PHUOC_AN, name: 'Phước An' },
        ]),
      },
      warehouse: { findMany: jest.fn().mockResolvedValue([]) },
    };
    return new MaterialsShortageService(
      prisma as never,
      {
        list: () => Promise.resolve([...DEFAULT_COUNTABLE_UNITS]),
        invalidate: () => undefined,
      } as never,
    ).get(14, NOW);
  };

  it('tồn 1,01 tấm ở kho Phú An: chỉ là cung của dòng tồn chung Phú An, dòng LENH (Phước An) không có', async () => {
    const r = await run([{ warehouseId: WH_PHU_AN, qty: 1.01 }]);
    const lenh = r.rows.find((x) => x.pool === 'LENH' && x.materialId === String(LA_TAM));
    const vao = r.rows.find((x) => x.pool === 'TON_CHUNG_VAO' && x.materialId === String(LA_TAM));
    expect(lenh?.onHand).toBe(0);
    expect(lenh?.shortQty).toBe(3);
    expect(vao?.onHand).toBe(1.01);
  });

  it('tồn ở kho khác (Phước An) vẫn là cung của dòng LENH', async () => {
    const r = await run([
      { warehouseId: WH_PHU_AN, qty: 1.01 },
      { warehouseId: WH_PHUOC_AN, qty: 2 },
    ]);
    const lenh = r.rows.find((x) => x.pool === 'LENH' && x.materialId === String(LA_TAM));
    expect(lenh?.onHand).toBe(2);
    expect(lenh?.shortQty).toBe(1);
  });
});
