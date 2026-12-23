import { DEFAULT_COUNTABLE_UNITS } from '../../common/utils/countable-unit.util';
import { MaterialsShortageService } from './materials-shortage.service';

// Hôm nay 03/12/2026 (10:00 giờ VN).
const NOW = new Date('2026-12-03T03:00:00.000Z');
const at = (day: string) => new Date(`${day}T00:00:00+07:00`);

const material = (over: Record<string, unknown> = {}) => ({
  code: 'SAT-01',
  name: 'Sắt hộp',
  unit: 'kg',
  detailKind: null,
  materialGroup: { name: 'Sắt' },
  ...over,
});

const line = (o: {
  pi?: number;
  materialId?: number;
  buyQty?: number;
  orderQty?: number | null;
  receivedQty?: number;
  status?: string;
  len?: number | null;
  spec?: string | null;
}) => ({
  materialId: BigInt(o.materialId ?? 500),
  buyQty: o.buyQty ?? 100,
  orderQty: o.orderQty ?? null,
  receivedQty: o.receivedQty ?? 0,
  status: o.status ?? 'PURCHASING',
  stockLengthMm: o.len ?? null,
  spec: o.spec ?? null,
  proposal: { productionInvoiceId: BigInt(o.pi ?? 7) },
  material: material(),
});

const reservation = (o: {
  pi?: number;
  materialId?: number;
  qty?: number;
  consumed?: number;
  len?: number;
}) => ({
  materialId: BigInt(o.materialId ?? 500),
  quantity: o.qty ?? 50,
  consumedQty: o.consumed ?? 0,
  stockLengthMm: o.len ?? 0,
  spec: '',
  productionInvoiceId: BigInt(o.pi ?? 7),
  material: material(),
});

const item = (o: { id?: number; pi?: number; deadline?: string | null; wire?: number | null }) => ({
  id: BigInt(o.id ?? 1),
  productionInvoiceId: BigInt(o.pi ?? 7),
  lsxCode: null,
  materialDeadline: o.deadline ? at(o.deadline) : null,
  finishedMaterialDeadline: null,
  wireMaterialId: o.wire == null ? null : BigInt(o.wire),
  cushionMaterialId: null,
  productionInvoice: { code: `PI-${o.pi ?? 7}`, deadline: null },
  stages: [],
});

describe('MaterialsShortageService', () => {
  let lines: ReturnType<typeof line>[];
  let reservations: ReturnType<typeof reservation>[];
  let items: ReturnType<typeof item>[];
  let quants: { materialId: bigint; stockLengthMm: number; spec: string; qty: number }[];
  let prisma: Record<string, { findMany: jest.Mock }>;
  let service: MaterialsShortageService;

  beforeEach(() => {
    lines = [];
    reservations = [];
    items = [];
    quants = [];
    prisma = {
      purchaseProposalItem: {
        findMany: jest.fn().mockImplementation(() => Promise.resolve(lines)),
      },
      stockReservation: {
        findMany: jest.fn().mockImplementation(() => Promise.resolve(reservations)),
      },
      productionInvoiceItem: {
        findMany: jest.fn().mockImplementation(() => Promise.resolve(items)),
      },
      stockQuant: { findMany: jest.fn().mockImplementation(() => Promise.resolve(quants)) },
      // Không công thức nào bật tồn chung -> đường cũ.
      materialYieldRecipe: { findMany: jest.fn().mockResolvedValue([]) },
      productionInvoice: {
        findMany: jest.fn().mockResolvedValue([
          { id: 7n, code: 'PI-7' },
          { id: 8n, code: 'PI-8' },
        ]),
      },
    };
    service = new MaterialsShortageService(
      prisma as never,
      {
        list: () => Promise.resolve([...DEFAULT_COUNTABLE_UNITS]),
        invalidate: () => undefined,
      } as never,
    );
  });

  it('không có nhu cầu: rows rỗng, vẫn có ghi chú giả định', async () => {
    const r = await service.get(14, NOW);
    expect(r).toMatchObject({ today: '2026-12-03', horizonDays: 14, rows: [] });
    expect(r.notes.length).toBeGreaterThan(0);
  });

  it('nhu cầu = giữ chỗ còn lại + mua còn thiếu; tồn ảo không tính (chỉ lấy kho thật)', async () => {
    reservations = [reservation({ qty: 50, consumed: 10 })];
    lines = [line({ buyQty: 100, receivedQty: 30, status: 'NEW' })];
    items = [item({ deadline: '2026-12-06' })];
    quants = [{ materialId: 500n, stockLengthMm: 0, spec: '', qty: 20 }];
    const r = await service.get(14, NOW);
    expect(r.rows).toHaveLength(1);
    const row = r.rows[0];
    expect(row).toMatchObject({
      key: '500|0|',
      code: 'SAT-01',
      groupName: 'Sắt',
      stockLengthMm: null,
      spec: null,
      onHand: 20,
      incomingOrdered: 0,
      incomingNotOrdered: 70,
      demandInHorizon: 110,
      firstShortDay: '2026-12-06',
      shortQty: 90,
    });
    expect(row.lenhs).toEqual([
      { lenhCode: 'PI-7', piId: '7', needDay: '2026-12-06', needQty: 110, shortQty: 90 },
    ]);
    // Truy vấn tồn chỉ lấy kho thật
    expect(prisma.stockQuant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ warehouse: { isVirtual: false } }) as unknown,
      }),
    );
  });

  it('hàng đã đặt (PURCHASING) tính là về đúng ngày cần; chưa đặt thì không', async () => {
    lines = [
      line({ buyQty: 40, status: 'PURCHASING' }),
      line({ pi: 8, buyQty: 40, status: 'SUBMITTED' }),
    ];
    items = [
      item({ id: 1, pi: 7, deadline: '2026-12-05' }),
      item({ id: 2, pi: 8, deadline: '2026-12-09' }),
    ];
    const r = await service.get(14, NOW);
    const row = r.rows[0];
    expect(row).toMatchObject({
      incomingOrdered: 40,
      incomingNotOrdered: 40,
      firstShortDay: '2026-12-09',
      shortQty: 40,
    });
    expect(row.lenhs.map((l) => [l.piId, l.shortQty])).toEqual([
      ['7', 0],
      ['8', 40],
    ]);
  });

  it('hàng đã đặt mà hạn nhập kho đã qua / hôm nay: không là cung, vào overdueOrdered của dòng', async () => {
    lines = [
      line({ buyQty: 40, status: 'PURCHASING' }),
      line({ pi: 8, buyQty: 15, status: 'PURCHASING' }),
    ];
    items = [
      item({ id: 1, pi: 7, deadline: '2026-12-01' }), // đã qua
      item({ id: 2, pi: 8, deadline: '2026-12-03' }), // hôm nay
    ];
    const r = await service.get(14, NOW);
    const row = r.rows[0];
    expect(row.incomingOrdered).toBe(55);
    expect(row.overdueOrdered).toBe(55);
    expect(row.firstShortDay).toBe('2026-12-03');
    expect(row.shortQty).toBe(55);
    expect(row.timeline.every((t) => t.supply === 0)).toBe(true);
  });

  it('mọi dòng đều có overdueOrdered (0 khi hạn nhập kho còn ở tương lai)', async () => {
    lines = [line({ buyQty: 40, status: 'PURCHASING' })];
    items = [item({ deadline: '2026-12-05' })];
    const r = await service.get(14, NOW);
    expect(r.rows[0].overdueOrdered).toBe(0);
    expect(r.rows[0].shortQty).toBe(0);
  });

  it('ghi chú giả định cung: hàng đã đặt tính là về đúng hạn nhập kho', async () => {
    const r = await service.get(14, NOW);
    expect(
      r.notes.some((n) =>
        n.startsWith(
          'Cung = tồn hiện có ở mọi kho thật + hàng đã đặt mua chưa về, tính là về đúng hạn nhập kho',
        ),
      ),
    ).toBe(true);
  });

  it('sắt tách khoá theo chiều dài cây, đơn vị cây', async () => {
    lines = [line({ buyQty: 10, len: 6000 }), line({ buyQty: 5, len: 3000 })];
    items = [item({ deadline: '2026-12-05' })];
    const r = await service.get(14, NOW);
    expect(r.rows.map((x) => [x.key, x.unit, x.stockLengthMm]).sort()).toEqual([
      ['500|3000|', 'cây', 3000],
      ['500|6000|', 'cây', 6000],
    ]);
  });

  it('dây riêng của dòng SKU khác trong PI không tính cho lệnh này', async () => {
    // Vật tư 500 là dây mà dòng 2 chọn -> dòng 1 không dùng; dòng 2 dùng.
    lines = [line({ buyQty: 10 })];
    items = [
      item({ id: 1, deadline: '2026-12-04' }),
      item({ id: 2, deadline: '2026-12-10', wire: 500 }),
    ];
    const r = await service.get(14, NOW);
    expect(r.rows[0].lenhs[0].needDay).toBe('2026-12-10');
  });

  it('chưa có ngày cần: không vào bảng, ghi chú số dòng', async () => {
    lines = [line({ buyQty: 10 })];
    items = [item({ deadline: null })];
    const r = await service.get(14, NOW);
    expect(r.rows).toEqual([]);
    expect(r.notes.join(' ')).toContain('1 dòng nhu cầu chưa có ngày cần');
  });

  it('bỏ dòng mua đã về đủ, giữ chỗ đã xuất hết, và PI không còn SKU chạy', async () => {
    lines = [line({ buyQty: 10, receivedQty: 10 }), line({ pi: 8, buyQty: 10 })];
    reservations = [reservation({ qty: 5, consumed: 5 })];
    items = [item({ pi: 7, deadline: '2026-12-05' })]; // PI 8 không còn SKU chạy
    const r = await service.get(14, NOW);
    expect(r.rows).toEqual([]);
  });

  it('sắp xếp: thiếu trước (ngày thiếu sớm trước), không thiếu sau', async () => {
    lines = [
      line({ materialId: 501, buyQty: 10, status: 'PURCHASING' }),
      line({ materialId: 502, buyQty: 10, status: 'NEW' }),
      line({ materialId: 503, buyQty: 10, status: 'NEW' }),
    ];
    items = [item({ id: 1, pi: 7, deadline: '2026-12-08' })];
    const r = await service.get(14, NOW);
    expect(r.rows.map((x) => x.materialId)).toEqual(['502', '503', '501']);
  });
});
