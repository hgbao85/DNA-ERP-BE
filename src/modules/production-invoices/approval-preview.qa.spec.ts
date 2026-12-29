import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { CuttingProposalsService } from '../cutting-proposals/cutting-proposals.service';
import { ProductionOrdersService } from '../production-orders/production-orders.service';
import { CloudinaryService } from '../uploads/cloudinary.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ConsumableMaterialPurchaseService } from './consumable-material-purchase.service';
import { MaterialYieldRecipePurchaseService } from './material-yield-recipe-purchase.service';
import { PieceMaterialYieldPurchaseService } from './piece-material-yield-purchase.service';
import { ProductionInvoicesService } from './production-invoices.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { ItemDeadlineWriter } from './item-deadline-writer.service';
import { DeadlineChangesService } from './deadline-changes/deadline-changes.service';
import { WorkshopScopeService } from '../../common/workshop-scope/workshop-scope.service';
import { lockBusinessKey, lockBusinessKeyShared } from '../../common/utils/advisory-lock.util';
import { lockPisForIssue } from '../../common/utils/pi-workshop-lock.util';

// Việc 1 (gói màn Sếp) - API-1 `getApprovalPreview(piId)`: xem trước vật tư ngoài sắt phải mua thêm nếu duyệt lệnh.
// CHỈ ĐỌC: không ghi, không khoá. Số liệu chi tiết (AC-1.1, 1.2, 1.12, 1.13) cần DB test -> tester-api; ở đây kiểm hợp đồng
// phản hồi, lỗi 404/409, lỗi theo nguồn không làm hỏng màn, không giá/tiền/NCC và KHÔNG gọi ghi / khoá.
jest.mock('../../common/utils/advisory-lock.util', () => ({
  lockBusinessKey: jest.fn().mockResolvedValue(undefined),
  lockBusinessKeyShared: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../common/utils/pi-workshop-lock.util', () => ({
  ...jest.requireActual<typeof import('../../common/utils/pi-workshop-lock.util')>(
    '../../common/utils/pi-workshop-lock.util',
  ),
  lockPisForIssue: jest.fn(() => Promise.resolve(new Map())),
  workshopsOfPis: jest.fn(() => Promise.resolve(new Map())),
  assertWorkshopUnchanged: jest.fn(),
}));

interface PreviewRow {
  materialId: string;
  materialCode: string;
  materialName: string;
  spec: string | null;
  unit: string;
  warehouseName: string;
  source: 'TIEU_HAO' | 'VAT_TU_TP' | 'TON_CHUNG';
  needQty: number;
  availableQty: number;
  buyQty: number;
  estimate: boolean;
  skuCodes: string[];
  otherPendingLenhCodes: string[];
}
interface Preview {
  piId: string;
  displayCode: string;
  computedAt: string;
  recheckWorkshopNote: string | null;
  nonSteel: {
    rows: PreviewRow[];
    errors: { skuCode: string | null; source: string | null; message: string }[];
    allEnough: boolean;
  };
}
type GetPreview = (piId: bigint) => Promise<Preview>;

type Fn = (...args: unknown[]) => unknown;
const WRITE_METHODS = new Set([
  'create',
  'createMany',
  'createManyAndReturn',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
]);

describe('Việc 1 - ProductionInvoicesService.getApprovalPreview (xem trước vật tư ngoài sắt)', () => {
  let service: ProductionInvoicesService;
  let writes: string[];
  let rawSql: string[];
  let overrides: Record<string, Fn>;
  let prisma: Record<string, unknown>;
  let pieceSvc: Record<string, jest.Mock>;
  let consumableSvc: Record<string, jest.Mock>;
  let recipeSvc: Record<string, jest.Mock>;
  let cuttingProposalsService: Record<string, jest.Mock>;
  let notificationsService: { emit: jest.Mock; resolve: jest.Mock };

  const mfgProduct = { id: 2n, factoryCode: 'SKU-01', name: 'Ghe A' };
  const item = (id: bigint, over: Record<string, unknown> = {}) => ({
    id,
    productionInvoiceId: 7n,
    mfgProductId: 2n,
    mfgProduct,
    productVariantId: null,
    productVariant: null,
    wireMaterial: null,
    cushionMaterial: null,
    quantity: 10,
    prodApprovalStatus: 'WAITING_BOSS',
    lsxCode: 'MY-313',
    workshopId: 3n,
    workshop: { id: 3n, code: 'PA', name: 'Xưởng Phú An', isActive: true },
    stages: [],
    salesOrder: null,
    ...over,
  });
  const pi = (items: unknown[], over: Record<string, unknown> = {}) => ({
    id: 7n,
    code: 'PI-7',
    isMerged: false,
    salesOrderId: 1n,
    salesOrder: { orderCode: 'PO-1' },
    status: 'PLANNING',
    deadline: null,
    cuttingRecheckRequired: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    items,
    ...over,
  });

  /** Giả lập prisma "tự đọc rỗng": mọi truy vấn đọc trả rỗng / null / 0; mọi lệnh ghi và SQL thô được ghi lại để kiểm. */
  const buildPrisma = (): Record<string, unknown> => {
    const modelProxy = (model: string): unknown =>
      new Proxy(
        {},
        {
          get: (_t, method: string) => {
            const key = `${model}.${method}`;
            if (overrides[key]) return overrides[key];
            return (...args: unknown[]): Promise<unknown> => {
              if (WRITE_METHODS.has(method)) {
                writes.push(key);
                return Promise.resolve({ count: 0 });
              }
              void args;
              if (method === 'findMany' || method === 'groupBy') return Promise.resolve([]);
              if (method === 'count') return Promise.resolve(0);
              if (method === 'aggregate') return Promise.resolve({ _sum: {}, _count: 0 });
              return Promise.resolve(null);
            };
          },
        },
      );
    const sqlText = (args: unknown[]): string => {
      const first = args[0];
      if (Array.isArray(first)) return first.join('?');
      const maybe = first as { sql?: string; strings?: string[] } | undefined;
      return maybe?.sql ?? maybe?.strings?.join('?') ?? String(first);
    };
    const root: Record<string, unknown> = {};
    const proxy: unknown = new Proxy(root, {
      get: (_t, prop: string) => {
        if (prop === '$transaction') {
          return (cb: (tx: unknown) => unknown) => Promise.resolve(cb(proxy));
        }
        if (prop === '$queryRaw' || prop === '$queryRawUnsafe') {
          return (...args: unknown[]) => {
            rawSql.push(sqlText(args));
            return Promise.resolve([]);
          };
        }
        if (prop === '$executeRaw' || prop === '$executeRawUnsafe') {
          return (...args: unknown[]) => {
            rawSql.push(sqlText(args));
            writes.push(`${prop}`);
            return Promise.resolve(0);
          };
        }
        if (typeof prop === 'symbol' || prop === 'then') return undefined;
        return modelProxy(prop);
      },
    });
    return proxy as Record<string, unknown>;
  };

  const serviceFor = (p: Record<string, unknown>): ProductionInvoicesService => {
    const cls = { isActive: jest.fn().mockReturnValue(false), get: jest.fn(), getId: jest.fn() };
    const realtimeStub = { publishEntityChanged: jest.fn(), publishNotificationCreated: jest.fn() };
    const workshopScope = new WorkshopScopeService(p as unknown as PrismaServiceType);
    jest.spyOn(workshopScope, 'getScope').mockResolvedValue({
      workshopId: null,
      workshopName: null,
      visibleWorkshopIds: null,
    });
    return new ProductionInvoicesService(
      p as unknown as PrismaServiceType,
      {
        fetchActiveBomRevisionIds: jest.fn().mockResolvedValue(new Map()),
      } as unknown as ProductionOrdersService,
      cuttingProposalsService as unknown as CuttingProposalsService,
      pieceSvc as unknown as PieceMaterialYieldPurchaseService,
      consumableSvc as unknown as ConsumableMaterialPurchaseService,
      recipeSvc as unknown as MaterialYieldRecipePurchaseService,
      cls as unknown as ClsService<AppClsStore>,
      { deleteByUrl: jest.fn() } as unknown as CloudinaryService,
      notificationsService as unknown as NotificationsService,
      realtimeStub as unknown as RealtimeService,
      new ItemDeadlineWriter(
        p as unknown as PrismaServiceType,
        cls as unknown as ClsService<AppClsStore>,
        notificationsService as unknown as NotificationsService,
      ),
      {
        previewEntries: jest.fn(),
        saveEntries: jest.fn(),
        pendingByItem: jest.fn().mockResolvedValue(new Map()),
      } as unknown as DeadlineChangesService,
      { afterWorkshopChanged: jest.fn(), notifyOutsourceMovesNeeded: jest.fn() } as never,
      workshopScope,
    );
  };

  /** Service mua ngoài sắt: đường GHI (computeAndUpsertProposals) là jest.fn để kiểm "không được gọi"; mọi hàm đọc khác trả rỗng. */
  const emptyPreview = (): Promise<unknown> => Promise.resolve({ lines: [], errors: [] });
  const purchaseSvcStub = (
    readImpl: () => Promise<unknown> = emptyPreview,
  ): Record<string, jest.Mock> => {
    const write = jest.fn().mockResolvedValue([]);
    const cache: Record<string, jest.Mock> = { computeAndUpsertProposals: write };
    return new Proxy(cache, {
      get: (t, prop: string) => {
        if (typeof prop === 'symbol' || prop === 'then') return undefined;
        if (!(prop in t)) t[prop] = jest.fn(readImpl);
        return t[prop];
      },
    });
  };

  const preview = (piId = 7n): Promise<Preview> =>
    (service as unknown as { getApprovalPreview: GetPreview }).getApprovalPreview(piId);

  const loadPi = (piObj: unknown): void => {
    overrides['productionInvoice.findUnique'] = () => Promise.resolve(piObj);
  };

  const expectNoWriteNoLock = (): void => {
    expect(writes).toEqual([]);
    expect(rawSql.filter((s) => /for\s+update|advisory/i.test(s))).toEqual([]);
    expect(lockBusinessKey).not.toHaveBeenCalled();
    expect(lockBusinessKeyShared).not.toHaveBeenCalled();
    expect(lockPisForIssue).not.toHaveBeenCalled();
    expect(pieceSvc.computeAndUpsertProposals).not.toHaveBeenCalled();
    expect(consumableSvc.computeAndUpsertProposals).not.toHaveBeenCalled();
    expect(recipeSvc.computeAndUpsertProposals).not.toHaveBeenCalled();
    expect(cuttingProposalsService.approve).not.toHaveBeenCalled();
    expect(notificationsService.emit).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    jest.clearAllMocks();
    writes = [];
    rawSql = [];
    overrides = {};
    prisma = buildPrisma();
    // Bản định mức ACTIVE của SKU (không có phương án tính trước) -> dựng được lệnh ảo cho dòng chờ duyệt.
    overrides['bomRevision.findMany'] = () => Promise.resolve([{ id: 100n, mfgProductId: 2n }]);
    pieceSvc = purchaseSvcStub();
    consumableSvc = purchaseSvcStub();
    recipeSvc = purchaseSvcStub();
    cuttingProposalsService = {
      findPreSolvedForInvoice: jest.fn().mockResolvedValue(null),
      approve: jest.fn().mockResolvedValue({ id: '1' }),
      releaseForInvoice: jest.fn().mockResolvedValue(undefined),
      notifyImportsReturned: jest.fn().mockResolvedValue(undefined),
    };
    notificationsService = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue(undefined),
    };
    service = serviceFor(prisma);
  });

  // ─── AC-1.10: 404 / 409 ───────────────────────────────────────────────────────────────────────
  it('AC-1.10: lệnh đã bị xoá (bị từ chối hết SKU) -> 404 "Không tìm thấy lệnh sản xuất"', async () => {
    loadPi(null);

    const err = await preview(7n).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(NotFoundException);
    expect((err as NotFoundException).message).toBe('Không tìm thấy lệnh sản xuất');
  });

  it('AC-1.10: lệnh còn nhưng không còn dòng chờ Giám đốc (đã duyệt) -> 409 "Lệnh <mã lệnh> không còn chờ Giám đốc duyệt"', async () => {
    loadPi(pi([item(20n, { prodApprovalStatus: 'APPROVED' })]));

    const err = await preview(7n).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).message).toBe('Lệnh MY-313 không còn chờ Giám đốc duyệt');
  });

  it('AC-1.10: lệnh chỉ còn dòng chờ QLSX / đã bị từ chối cũng 409 (không phải chờ Giám đốc)', async () => {
    loadPi(
      pi([
        item(20n, { prodApprovalStatus: 'WAITING_QLSX' }),
        item(21n, { prodApprovalStatus: 'REJECTED' }),
      ]),
    );

    await expect(preview(7n)).rejects.toBeInstanceOf(ConflictException);
  });

  // ─── AC-1.3 / 1.5 / 1.14: hợp đồng phản hồi + chỉ đọc ──────────────────────────────────────────
  it('AC-1.3: phản hồi đủ trường API-1; allEnough = true CHỈ khi không dòng mua và không lỗi dữ liệu', async () => {
    loadPi(pi([item(20n), item(21n)]));

    const r = await preview(7n);

    expect(r.piId).toBe('7');
    expect(r.displayCode).toBe('MY-313');
    expect(Number.isNaN(Date.parse(r.computedAt))).toBe(false);
    expect(r.recheckWorkshopNote).toBeNull();
    expect(Array.isArray(r.nonSteel.rows)).toBe(true);
    expect(Array.isArray(r.nonSteel.errors)).toBe(true);
    expect(r.nonSteel.allEnough).toBe(
      r.nonSteel.rows.length === 0 && r.nonSteel.errors.length === 0,
    );
    // chỉ dòng phải mua thêm, xếp mua nhiều trước
    for (const row of r.nonSteel.rows) expect(row.buyQty).toBeGreaterThan(0);
    const buys = r.nonSteel.rows.map((x) => x.buyQty);
    expect(buys).toEqual([...buys].sort((a, b) => b - a));
  });

  const line = (buyQty: number, needQty: number, availableQty: number) => ({
    materialId: 1n,
    spec: null,
    source: 'TIEU_HAO',
    warehouseId: 1n,
    needQty,
    availableQty,
    buyQty,
    orderIds: ['-20'],
  });

  it('AC-1.3: mọi vật tư đủ tồn và SKU có định mức -> rows rỗng, errors rỗng, allEnough = true', async () => {
    loadPi(pi([item(20n)]));
    consumableSvc = purchaseSvcStub(() => Promise.resolve({ lines: [line(0, 5, 50)], errors: [] }));
    service = serviceFor(prisma);

    const r = await preview(7n);

    expect(r.nonSteel.rows).toEqual([]);
    expect(r.nonSteel.errors).toEqual([]);
    expect(r.nonSteel.allEnough).toBe(true);
  });

  it('AC-1.11: SKU không góp nhu cầu vào dòng nào -> câu "SKU <mã> chưa có định mức vật tư ngoài sắt", không ghi "đủ"', async () => {
    loadPi(pi([item(20n)]));

    const r = await preview(7n);

    expect(r.nonSteel.errors.map((e) => e.message)).toContain(
      'SKU SKU-01 chưa có định mức vật tư ngoài sắt',
    );
    expect(r.nonSteel.allEnough).toBe(false);
  });

  it('AC-1.11: SKU không có bản định mức đang dùng -> câu "SKU <mã> chưa có bản định mức đang dùng"', async () => {
    loadPi(pi([item(20n)]));
    overrides['bomRevision.findMany'] = () => Promise.resolve([]);

    const r = await preview(7n);

    expect(r.nonSteel.errors.map((e) => e.message)).toContain(
      'SKU SKU-01 chưa có bản định mức đang dùng',
    );
    expect(r.nonSteel.allEnough).toBe(false);
  });

  it('AC-1.5 (có dòng mua thật): rows khác rỗng, vật tư có giá / NCC trong DB nhưng phản hồi không có khoá giá, tiền, NCC', async () => {
    loadPi(pi([item(20n)]));
    consumableSvc = purchaseSvcStub(() =>
      Promise.resolve({ lines: [line(32, 40, 10)], errors: [] }),
    );
    service = serviceFor(prisma);
    overrides['material.findMany'] = () =>
      Promise.resolve([
        {
          id: 1n,
          code: 'D-01',
          name: 'Dây D',
          unit: 'm',
          spec: null,
          unitPrice: 12345,
          price: 12345,
          supplierId: 3n,
          supplierName: 'NCC X',
        },
      ]);
    overrides['warehouse.findMany'] = () => Promise.resolve([{ id: 1n, name: 'Kho phụ liệu' }]);

    const r = await preview(7n);

    expect(r.nonSteel.rows).toHaveLength(1);
    expect(r.nonSteel.rows[0]).toMatchObject({
      materialCode: 'D-01',
      materialName: 'Dây D',
      unit: 'm',
      warehouseName: 'Kho phụ liệu',
      source: 'TIEU_HAO',
      needQty: 40,
      availableQty: 10,
      buyQty: 32,
      estimate: true,
      skuCodes: ['SKU-01'],
    });
    expect(r.nonSteel.allEnough).toBe(false);
    const json = JSON.stringify(r, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
    expect(json).not.toMatch(
      /"[^"]*(price|amount|cost|supplier|vendor|currency|total|giá|tiền|ncc)[^"]*"\s*:/i,
    );
    expect(json).not.toContain('NCC X');
    expect(json).not.toContain('12345');
  });

  it('AC-1.5: phản hồi không có trường giá / thành tiền / nhà cung cấp', async () => {
    loadPi(pi([item(20n)]));

    const r = await preview(7n);

    const json = JSON.stringify(r, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
    expect(json).not.toMatch(
      /"[^"]*(price|amount|cost|supplier|vendor|currency|total|giá|tiền|ncc)[^"]*"\s*:/i,
    );
  });

  it('AC-1.14: gọi xem trước KHÔNG ghi bảng nào, không khoá advisory / FOR UPDATE, không gọi đường ghi 3 nguồn mua, không phát tin', async () => {
    loadPi(pi([item(20n), item(21n)]));

    await preview(7n);

    expectNoWriteNoLock();
  });

  it('AC-1.14: kể cả khi có lỗi theo nguồn vẫn không ghi / khoá', async () => {
    loadPi(pi([item(20n)]));
    consumableSvc = purchaseSvcStub(() => Promise.reject(new Error('boom')));
    service = serviceFor(prisma);

    await preview(7n).catch(() => undefined);

    expectNoWriteNoLock();
  });

  // ─── AC-1.4 / 1.11: lỗi theo nguồn không làm hỏng màn ─────────────────────────────────────────
  it('AC-1.4: vật tư chưa gắn Kho (400 từ 1 nguồn) -> màn vẫn trả 200, lỗi vào errors có mã vật tư bằng tiếng Việt, allEnough=false', async () => {
    loadPi(pi([item(20n)]));
    consumableSvc = purchaseSvcStub(() =>
      Promise.reject(new BadRequestException('Vật tư NL-01 chưa được cấu hình Kho')),
    );
    service = serviceFor(prisma);

    const r = await preview(7n);

    expect(r.nonSteel.errors.length).toBeGreaterThan(0);
    expect(r.nonSteel.errors.some((e) => e.message.includes('NL-01'))).toBe(true);
    expect(r.nonSteel.allEnough).toBe(false);
  });

  it('AC-1.11 / L15: lỗi lạ của 1 nguồn không lộ nguyên văn lỗi kỹ thuật ra người dùng, các nguồn khác vẫn được tính', async () => {
    loadPi(pi([item(20n)]));
    pieceSvc = purchaseSvcStub(() => Promise.reject(new Error('boom-secret-raw')));
    service = serviceFor(prisma);

    const r = await preview(7n);

    expect(r.nonSteel.errors.length).toBeGreaterThan(0);
    for (const e of r.nonSteel.errors) {
      expect(e.message).not.toContain('boom-secret-raw');
      expect(e.message.length).toBeGreaterThan(0);
    }
    expect(r.nonSteel.allEnough).toBe(false);
  });

  // ─── AC-1.15 ──────────────────────────────────────────────────────────────────────────────────
  it('AC-1.15: lệnh có cờ cần kiểm lại -> recheckWorkshopNote nêu tên xưởng hiện tại; không cờ -> null', async () => {
    loadPi(pi([item(20n)], { cuttingRecheckRequired: true }));

    const flagged = await preview(7n);

    expect(flagged.recheckWorkshopNote).toContain('vừa đổi xưởng');
    expect(flagged.recheckWorkshopNote).toContain('Xưởng Phú An');

    loadPi(pi([item(20n)], { cuttingRecheckRequired: false }));
    const normal = await preview(7n);
    expect(normal.recheckWorkshopNote).toBeNull();
  });
});
