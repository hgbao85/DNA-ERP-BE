import { countKcsByStage, listKcsPendingItems } from './kcs-pending.util';

/**
 * Lỗi C phần 1 - AC15 (số đỏ KCS Phôi): đợt chốt / pat TỒN CHUNG không gắn PI (productionInvoiceId = null, có warehouseId).
 * Sổ lỗi 17/11: đợt này không được bị xám (LENH_DUNG), không rơi khỏi số đỏ, lọc xưởng theo kho (warehouse.workshopId), vào tin chờ lâu.
 */
type Db = Parameters<typeof listKcsPendingItems>[0];

const T0 = new Date('2026-12-07T01:00:00Z');

interface Fixture {
  yieldBatches?: unknown[];
  yieldBundles?: unknown[];
  activePiIds?: bigint[];
}

const dbOf = (f: Fixture = {}): Db => {
  const empty = () => ({ findMany: jest.fn().mockResolvedValue([]) });
  return {
    cutBundle: empty(),
    stepBatch: empty(),
    stepBundle: empty(),
    productionBatch: empty(),
    pieceStepBatch: empty(),
    pieceStepBundle: empty(),
    materialYieldStepBatch: { findMany: jest.fn().mockResolvedValue(f.yieldBatches ?? []) },
    materialYieldStepBundle: { findMany: jest.fn().mockResolvedValue(f.yieldBundles ?? []) },
    productionInvoice: {
      findMany: jest.fn().mockResolvedValue((f.activePiIds ?? []).map((id) => ({ id }))),
    },
    productionOrder: empty(),
  } as unknown as Db;
};

const poolBatch = (warehouseId: bigint, workshopId: bigint, recipeId = 7n, reportedAt = T0) => ({
  productionInvoiceId: null,
  warehouseId,
  warehouse: { workshopId },
  recipeId,
  step: 'CAT',
  reportedAt,
});

describe('listKcsPendingItems - đợt tồn chung PI null (QA lỗi C, AC15)', () => {
  it('AC15: đợt đang mở không PI có trong danh sách, không bị chặn, thuộc Phôi, mang xưởng của kho', async () => {
    const items = await listKcsPendingItems(dbOf({ yieldBatches: [poolBatch(3n, 9n)] }));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      stage: 'PHOI',
      kind: 'MATERIAL_YIELD',
      state: 'OPEN',
      productionInvoiceId: null,
      blockedReason: null,
      directWorkshopId: 9n,
    });
  });

  it('AC15: đợt đã chốt (bó AWAITING_QC) không PI cũng không bị chặn', async () => {
    const items = await listKcsPendingItems(
      dbOf({
        yieldBundles: [
          {
            productionInvoiceId: null,
            warehouse: { workshopId: 9n },
            submittedAt: T0,
            batches: [{ reportedAt: T0 }],
          },
        ],
      }),
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      state: 'AWAITING_QC',
      blockedReason: null,
      directWorkshopId: 9n,
    });
  });

  it('AC15: countKcsByStage đếm đợt tồn chung vào Phôi (số đỏ menu KCS)', async () => {
    const items = await listKcsPendingItems(dbOf({ yieldBatches: [poolBatch(3n, 9n)] }));
    expect(countKcsByStage(items)).toEqual({ phoi: 1, han: 0, son: 0 });
  });

  it('AC15: hai xưởng (hai kho) cùng công thức, cùng công đoạn không bị gộp thành một dòng', async () => {
    const items = await listKcsPendingItems(
      dbOf({ yieldBatches: [poolBatch(3n, 9n), poolBatch(4n, 10n)] }),
    );
    expect(items.map((i) => i.directWorkshopId).sort()).toEqual([10n, 9n].sort());
    expect(items).toHaveLength(2);
  });

  it('AC15: nhiều lần báo cùng (kho, công thức, công đoạn) gom 1 dòng, mốc chờ = lần báo sớm nhất', async () => {
    const earlier = new Date('2026-12-07T00:00:00Z');
    const items = await listKcsPendingItems(
      dbOf({ yieldBatches: [poolBatch(3n, 9n, 7n, T0), poolBatch(3n, 9n, 7n, earlier)] }),
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.waitingSince).toEqual(earlier);
  });

  it('AC15: tin chờ lâu (staleBefore) lấy đợt tồn chung chờ quá ngưỡng, bỏ đợt mới báo', async () => {
    const old = new Date('2026-12-06T20:00:00Z');
    const items = await listKcsPendingItems(
      dbOf({ yieldBatches: [poolBatch(3n, 9n, 7n, old), poolBatch(4n, 10n, 8n, T0)] }),
      { staleBefore: new Date('2026-12-07T00:00:00Z') },
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.directWorkshopId).toBe(9n);
  });

  it('AC3 đối chứng: đợt theo lệnh của PI không còn SKU ACTIVE vẫn bị chặn LENH_DUNG, đếm 0', async () => {
    const items = await listKcsPendingItems(
      dbOf({
        yieldBatches: [
          {
            productionInvoiceId: 500n,
            warehouseId: null,
            warehouse: null,
            recipeId: 7n,
            step: 'CAT',
            reportedAt: T0,
          },
        ],
        activePiIds: [],
      }),
    );
    expect(items[0]?.blockedReason).toBe('LENH_DUNG');
    expect(countKcsByStage(items).phoi).toBe(0);
  });
});
