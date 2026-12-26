import { DEFAULT_COUNTABLE_UNITS } from '../../common/utils/countable-unit.util';
import { MaterialsDueService } from './materials-due.service';
import type { MaterialsDueRow } from './materials-due.types';

// Hôm nay 05/11/2026 (10:00 giờ VN).
const NOW = new Date('2026-11-05T03:00:00.000Z');
const at = (day: string) => new Date(`${day}T00:00:00+07:00`);

/** Trường mới theo contract 22/12 - tuỳ chọn để spec biên dịch được trên code cũ. */
type DueRowView = MaterialsDueRow & { roundUp?: boolean; materialRemainingTotal?: number };

interface LineOpts {
  id: number;
  pi?: number;
  materialId?: number;
  buyQty: number;
  orderQty?: number | null;
  receivedQty?: number;
  unit?: string;
  name?: string;
  purchaseRoundUp?: boolean | null;
  stockLengthMm?: number | null;
  spec?: string | null;
  supplierOrderId?: number | null;
}

const line = (o: LineOpts) => ({
  id: BigInt(o.id),
  materialId: BigInt(o.materialId ?? 500),
  buyQty: o.buyQty,
  orderQty: o.orderQty ?? null,
  receivedQty: o.receivedQty ?? 0,
  status: 'PURCHASING',
  receiveWarehouseCode: null,
  stockLengthMm: o.stockLengthMm ?? null,
  spec: o.spec ?? null,
  proposal: { productionInvoiceId: BigInt(o.pi ?? 7) },
  material: {
    name: o.name ?? 'Sơn ABC',
    unit: o.unit ?? 'Cái',
    purchaseRoundUp: o.purchaseRoundUp ?? null,
    detailKind: null,
    buyerId: 'b1',
    buyer: { firstName: 'Lan', lastName: 'Nguyễn' },
    warehouse: { code: 'phoi-son-han', name: 'Kho Phôi Sơn Hàn' },
  },
  supplierOrder:
    o.supplierOrderId != null
      ? {
          id: BigInt(o.supplierOrderId),
          seq: 1,
          year: 2026,
          status: 'APPROVED',
          supplier: { name: 'NCC A' },
        }
      : null,
  quotes: [],
});

const item = (id: number, pi: number) => ({
  id: BigInt(id),
  productionInvoiceId: BigInt(pi),
  lsxCode: `MY-${300 + pi}`,
  materialDeadline: at('2026-11-10'),
  finishedMaterialDeadline: at('2026-11-10'),
  wireMaterialId: null,
  cushionMaterialId: null,
  productionInvoice: { code: `PI-2026-0${pi}`, deadline: null },
  mfgProduct: { factoryCode: `SKU-${pi}` },
  stages: [],
});

describe('MaterialsDueService - cờ roundUp + tổng theo vật tư (P0-AC7, P2-AC3)', () => {
  let lines: ReturnType<typeof line>[];
  let service: MaterialsDueService;

  beforeEach(() => {
    lines = [];
    const items = [7, 8, 9].map((pi) => item(pi, pi));
    const prisma = {
      purchaseProposalItem: {
        findMany: jest.fn().mockImplementation(() => Promise.resolve(lines)),
      },
      productionInvoiceItem: { findMany: jest.fn().mockResolvedValue(items) },
      productionInvoice: {
        findMany: jest.fn().mockResolvedValue([
          { id: 7n, code: 'PI-2026-007' },
          { id: 8n, code: 'PI-2026-008' },
          { id: 9n, code: 'PI-2026-009' },
        ]),
      },
      warehouse: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue({ name: 'Kho' }),
      },
      systemConfig: {
        findUnique: jest.fn().mockResolvedValue({
          materialEarliestArrivalDays: 4,
          finishedMaterialEarliestArrivalDays: 6,
          countableUnits: [...DEFAULT_COUNTABLE_UNITS],
        }),
      },
    };
    const countable = {
      list: jest.fn().mockResolvedValue([...DEFAULT_COUNTABLE_UNITS]),
      invalidate: jest.fn(),
    };
    const Ctor = MaterialsDueService as unknown as new (...a: unknown[]) => MaterialsDueService;
    service = new Ctor(prisma, countable);
  });

  const rowsOf = async () => (await service.listAllRows(NOW)).rows as DueRowView[];

  it('P0-AC7: vật tư Cái ô trống roundUp=true, Kg ô trống false, sắt cây (đơn vị cây) false; remainingQty không đổi', async () => {
    lines = [
      line({ id: 1, materialId: 501, unit: 'Cái', buyQty: 0.24 }),
      line({ id: 2, materialId: 502, unit: 'Kg', buyQty: 12.4 }),
      line({ id: 3, materialId: 503, unit: 'Cây', buyQty: 1.5, stockLengthMm: 6000 }),
    ];
    const rows = await rowsOf();
    const byLine = new Map(rows.map((r) => [r.lineId, r]));

    expect(byLine.get('1')).toMatchObject({ roundUp: true, remainingQty: 0.24 });
    expect(byLine.get('2')).toMatchObject({ roundUp: false, remainingQty: 12.4 });
    expect(byLine.get('3')).toMatchObject({ roundUp: false, remainingQty: 1.5 });
  });

  it('P0-AC7/P2-AC5: ô Làm tròn khi mua ghi đè danh sách (Cái + false = giữ lẻ; Kg + true = tròn)', async () => {
    lines = [
      line({ id: 1, materialId: 501, unit: 'Cái', buyQty: 0.4, purchaseRoundUp: false }),
      line({ id: 2, materialId: 502, unit: 'Kg', buyQty: 0.4, purchaseRoundUp: true }),
    ];
    const byLine = new Map((await rowsOf()).map((r) => [r.lineId, r]));
    expect(byLine.get('1')?.roundUp).toBe(false);
    expect(byLine.get('2')?.roundUp).toBe(true);
  });

  it('P2-AC3: 3 dòng Cuộn của 3 lệnh, mỗi dòng còn 0,4: giữ lẻ từng dòng, cả 3 mang materialRemainingTotal 1,2 và roundUp', async () => {
    lines = [
      line({ id: 1, pi: 7, unit: 'Cuộn', buyQty: 0.4 }),
      line({ id: 2, pi: 8, unit: 'Cuộn', buyQty: 0.4 }),
      line({ id: 3, pi: 9, unit: 'Cuộn', buyQty: 0.4 }),
    ];
    const rows = await rowsOf();
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      expect(r.remainingQty).toBe(0.4);
      expect(r.roundUp).toBe(true);
      expect(r.materialRemainingTotal).toBeCloseTo(1.2, 4);
    }
  });

  it('P2-AC3: số còn lại trừ đã nhận (orderQty - received), tổng cộng theo remaining, không theo số mua', async () => {
    lines = [
      line({ id: 1, pi: 7, unit: 'Cuộn', buyQty: 1, orderQty: 1.5, receivedQty: 1 }),
      line({ id: 2, pi: 8, unit: 'Cuộn', buyQty: 0.4 }),
    ];
    const rows = await rowsOf();
    for (const r of rows) expect(r.materialRemainingTotal).toBeCloseTo(0.9, 4);
  });

  it('P2 (khoá tổng): cùng vật tư nhưng khác đơn NCC thì tổng tính riêng; dòng chưa vào đơn gom riêng', async () => {
    lines = [
      line({ id: 1, pi: 7, unit: 'Cuộn', buyQty: 0.4, supplierOrderId: 90 }),
      line({ id: 2, pi: 8, unit: 'Cuộn', buyQty: 0.4, supplierOrderId: 90 }),
      line({ id: 3, pi: 9, unit: 'Cuộn', buyQty: 0.3, supplierOrderId: 91 }),
    ];
    const byLine = new Map((await rowsOf()).map((r) => [r.lineId, r]));
    expect(byLine.get('1')?.materialRemainingTotal).toBeCloseTo(0.8, 4);
    expect(byLine.get('2')?.materialRemainingTotal).toBeCloseTo(0.8, 4);
    expect(byLine.get('3')?.materialRemainingTotal).toBeCloseTo(0.3, 4);
  });

  it('P2 (khoá tổng): khác quy cách (spec) cùng mã vật tư thì không cộng chung', async () => {
    lines = [
      line({ id: 1, pi: 7, unit: 'Cuộn', buyQty: 0.4, spec: 'A' }),
      line({ id: 2, pi: 8, unit: 'Cuộn', buyQty: 0.4, spec: 'B' }),
    ];
    for (const r of await rowsOf()) expect(r.materialRemainingTotal).toBeCloseTo(0.4, 4);
  });

  it('D13: cùng vật tư nhưng về 2 kho thì tổng tính riêng từng kho (đơn làm tròn theo kho)', async () => {
    const kho2 = line({ id: 2, pi: 8, unit: 'Cuộn', buyQty: 0.5 });
    lines = [
      line({ id: 1, pi: 7, unit: 'Cuộn', buyQty: 0.5 }),
      { ...kho2, material: { ...kho2.material, warehouse: { code: 'kho-2', name: 'Kho 2' } } },
    ];
    for (const r of await rowsOf()) expect(r.materialRemainingTotal).toBeCloseTo(0.5, 4);
  });
});
