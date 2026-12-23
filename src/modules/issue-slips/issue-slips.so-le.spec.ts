import 'reflect-metadata';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import {
  IssueSlipLineKind,
  IssueSlipStatus,
  MfgStage,
  Prisma,
} from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { AccessoryIssuesService } from '../accessory-issues/accessory-issues.service';
import { FloorAlertsService } from '../floor/floor-alerts.service';
import { MaterialIssuesService } from '../material-issues/material-issues.service';
import { MaterialYieldIssuesService } from '../material-yield-issues/material-yield-issues.service';
import { MaterialYieldRecipeIssuesService } from '../material-yield-recipes/material-yield-recipe-issues.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PackagingIssuesService } from '../packaging-issues/packaging-issues.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { SteelIssuesService } from '../steel-issues/steel-issues.service';
import { WeavingIssuesService } from '../weaving-issues/weaving-issues.service';
import { IssueSlipsService } from './issue-slips.service';

jest.mock('../../common/utils/pi-workshop-lock.util', () => ({
  ...jest.requireActual<typeof import('../../common/utils/pi-workshop-lock.util')>(
    '../../common/utils/pi-workshop-lock.util',
  ),
  lockPisForIssue: jest.fn(() => Promise.resolve(new Map())),
  workshopsOfPis: jest.fn(() => Promise.resolve(new Map())),
  assertWorkshopUnchanged: jest.fn(),
}));

// Số lẻ hàng đếm 22/12 - P3 phiếu xuất XK: kiểm "số xuất phải nguyên" ở lập phiếu VÀ lúc xác nhận; trần ceil trừ phiếu chờ ký.
const COUNT_UNITS = ['Cái', 'Con', 'Tấm', 'Cuộn', 'Hộp', 'Gói'];
const dec = (n: number) => new Prisma.Decimal(n);
const MATERIAL_IDS = [20n, 30n, 33n, 44n, 50n, 60n];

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

describe('IssueSlipsService - số lẻ hàng đếm (P3)', () => {
  let service: IssueSlipsService;
  let matUnit: string;
  let matRoundUp: boolean | null;
  let prisma: Record<string, Record<string, jest.Mock>> & {
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let consumable: Record<string, jest.Mock>;
  let packaging: Record<string, jest.Mock>;
  let accessory: Record<string, jest.Mock>;
  let yieldIssues: Record<string, jest.Mock>;
  let recipeIssues: Record<string, jest.Mock>;
  let weaving: Record<string, jest.Mock>;

  const matRow = (id: bigint) => ({
    id,
    code: `VT-${id}`,
    name: 'Vật tư thử',
    unit: matUnit,
    purchaseRoundUp: matRoundUp,
    warehouseId: 6n,
    warehouse: { code: 'phoi-son-han' },
    materialGroup: { systemKey: null },
  });
  const slipRow = (qty = 5, unit = 'Cái') => ({
    id: 9n,
    code: 'XK-261106-001',
    status: IssueSlipStatus.DRAFT,
    warehouseId: 6n,
    warehouse: { code: 'phoi-son-han', name: 'Phôi Sơn Hàn' },
    recipientName: 'Tổ',
    note: null,
    signedSlipUrls: [],
    createdBy: { firstName: 'A', lastName: 'Kho' },
    createdAt: new Date(),
    issuedBy: null,
    issuedAt: null,
    cancelledAt: null,
    cancelReason: null,
    confirmKey: null,
    lines: [
      {
        id: 12n,
        kind: IssueSlipLineKind.CONSUMABLE,
        materialId: 20n,
        productionInvoiceId: null,
        productionOrderId: 70n,
        stage: MfgStage.SON,
        barLengthMm: null,
        qty: dec(qty),
        note: null,
        material: { code: 'VT-20', name: 'Vật tư thử', unit },
      },
    ],
  });
  const quotaKey = (p: { order: { id: bigint }; materialBigId: bigint }) =>
    `k:${p.order.id}:${p.materialBigId}`;
  const orderMock = () => ({
    slipQuotaKey: jest.fn(quotaKey),
    remainingQuotaInTx: jest.fn().mockResolvedValue(1e9),
    createInTx: jest.fn().mockResolvedValue({ id: 401n }),
    assertStockForSlip: jest.fn().mockResolvedValue(undefined),
    afterCreate: jest.fn(),
  });

  beforeEach(() => {
    matUnit = 'Cái';
    matRoundUp = null;
    prisma = {
      issueSlip: {
        create: jest.fn().mockResolvedValue({ id: 9n }),
        findUnique: jest.fn(() => Promise.resolve(slipRow())),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      issueSlipLine: {
        update: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      material: {
        findUnique: jest.fn(({ where }: { where: { id: bigint } }) =>
          Promise.resolve(matRow(where.id)),
        ),
        findMany: jest.fn(() => Promise.resolve(MATERIAL_IDS.map(matRow))),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ code: 'GAS-01' }),
      },
      warehouse: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 99n }),
        findUnique: jest.fn(({ where }: { where: { code: string } }) =>
          Promise.resolve({ id: 11n, code: where.code }),
        ),
      },
      materialYieldRecipe: { findFirst: jest.fn().mockResolvedValue(null) },
      weavingPoint: {
        findUnique: jest.fn().mockResolvedValue({ id: 40n, code: 'DIEM-A', fullName: 'Điểm A' }),
      },
      productionOrder: {
        findMany: jest.fn().mockResolvedValue([]),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ status: 'RELEASED' }),
      },
      productionInvoice: { findMany: jest.fn().mockResolvedValue([]) },
      productionInvoiceItem: {
        findMany: jest.fn().mockResolvedValue([]),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ cancelledAt: null }),
      },
      $queryRaw: jest.fn().mockResolvedValue([{ lastSeq: 1, status: IssueSlipStatus.DRAFT }]),
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
    } as never;
    consumable = {
      ...orderMock(),
      prepareIssue: jest.fn((orderId: string, dto: { materialId: string }) =>
        Promise.resolve({
          order: { id: BigInt(orderId) },
          materialBigId: BigInt(dto.materialId),
          warehouse: { id: 6n, code: 'phoi-son-han' },
          dto,
        }),
      ),
    };
    packaging = {
      ...orderMock(),
      prepareIssue: jest.fn((orderId: string, dto: { materialId: string }) =>
        Promise.resolve({
          order: { id: BigInt(orderId) },
          materialBigId: BigInt(dto.materialId),
          sourceWarehouse: { id: 900n, code: 'vat-tu-tp' },
          dto,
        }),
      ),
    };
    accessory = {
      ...orderMock(),
      prepareIssue: jest.fn((orderId: string, dto: { materialId: string; issuedQty: number }) =>
        Promise.resolve({
          order: { id: BigInt(orderId) },
          materialBigId: BigInt(dto.materialId),
          sourceWarehouse: { id: 900n, code: 'vat-tu-tp' },
          issuedQty: dto.issuedQty,
        }),
      ),
    };
    yieldIssues = {
      ...orderMock(),
      prepareIssue: jest.fn((orderId: string, dto: { materialId: string }) =>
        Promise.resolve({
          order: { id: BigInt(orderId) },
          materialBigId: BigInt(dto.materialId),
          materialName: 'Sắt la',
          warehouse: { id: 6n, code: 'phoi-son-han' },
          dto,
        }),
      ),
    };
    recipeIssues = {
      slipQuotaKey: jest.fn(
        (p: { piId: bigint; recipeBigId: bigint }) => `r:${p.piId}:${p.recipeBigId}`,
      ),
      remainingQuotaInTx: jest.fn().mockResolvedValue(1e9),
      createInTx: jest.fn().mockResolvedValue({ id: 703n }),
      afterCreate: jest.fn(),
      prepareIssue: jest.fn((piId: string, dto: { recipeId: string; issuedQty: number }) =>
        Promise.resolve({
          piId: BigInt(piId),
          recipeBigId: BigInt(dto.recipeId),
          inputMaterial: { id: 44n, name: 'Thanh nhôm' },
          warehouse: { id: 6n, code: 'phoi-son-han' },
          issuedQty: dto.issuedQty,
        }),
      ),
    };
    weaving = {
      prepareWeavingMaterial: jest.fn(
        (
          orderId: string,
          pieceId: string,
          materialId: string,
          weavingPointId: bigint,
          qty: number,
        ) =>
          Promise.resolve({
            order: { id: BigInt(orderId) },
            productionInvoiceId: 500n,
            pieceId: BigInt(pieceId),
            weavingPointId,
            materialId: BigInt(materialId),
            materialCode: 'DAY-2LY',
            warehouseId: 900n,
            qty,
          }),
      ),
      assertMaterialCapInTx: jest.fn().mockResolvedValue(undefined),
      assertMaterialStockForSlip: jest.fn().mockResolvedValue(undefined),
      createMaterialIssueInTx: jest.fn().mockResolvedValue({ id: 600n }),
      getWovenMaterialLinesByPiece: jest.fn().mockResolvedValue(new Map()),
    };
    const countableUnits = {
      list: jest.fn().mockResolvedValue(COUNT_UNITS),
      invalidate: jest.fn(),
    };
    service = build(
      IssueSlipsService,
      new Map<unknown, unknown>([
        [
          SteelIssuesService,
          {
            assertWarehouseScope: jest.fn(),
            assertStockForSlip: jest.fn(),
            afterCreateForSlip: jest.fn(),
          },
        ],
        [MaterialIssuesService, consumable],
        [StockLedgerService, { postEntry: jest.fn() }],
        [StockReservationsService, { getAvailableQty: jest.fn().mockResolvedValue(100) }],
        [RealtimeService, { publishEntityChanged: jest.fn() }],
        [WeavingIssuesService, weaving],
        [NotificationsService, { emit: jest.fn(), resolve: jest.fn() }],
        [PackagingIssuesService, packaging],
        [MaterialYieldIssuesService, yieldIssues],
        [MaterialYieldRecipeIssuesService, recipeIssues],
        [FloorAlertsService, { requestEvaluate: jest.fn() }],
        [AccessoryIssuesService, accessory],
        [CountableUnitsService, countableUnits],
      ]),
      prisma as unknown as PrismaServiceType,
    );
  });

  const pairedSlip = () => ({
    id: 9n,
    code: 'XK-261222-001',
    status: IssueSlipStatus.DRAFT,
    weavingPointId: 40n,
    weavingPoint: { code: 'DIEM-A', fullName: 'Điểm A' },
    lines: [{ kind: IssueSlipLineKind.WEAVING_PIECE, productionOrderId: 70n, pieceId: 20n }],
  });

  const lineOf = (kind: IssueSlipLineKind, qty: number) => {
    switch (kind) {
      case IssueSlipLineKind.CONSUMABLE:
        return { kind, materialId: '20', productionOrderId: '70', stage: MfgStage.SON, qty };
      case IssueSlipLineKind.PACKAGING:
      case IssueSlipLineKind.ACCESSORY:
      case IssueSlipLineKind.MATERIAL_YIELD:
        return { kind, materialId: '33', productionOrderId: '70', qty };
      case IssueSlipLineKind.MATERIAL_YIELD_RECIPE:
        return { kind, productionInvoiceId: '500', recipeId: '9', qty };
      case IssueSlipLineKind.WEAVING_MATERIAL:
        return { kind, materialId: '60', productionOrderId: '70', pieceId: '20', qty };
      default:
        return { kind, materialId: '50', qty };
    }
  };
  const createWith = (kind: IssueSlipLineKind, qty: number) => {
    if (kind === IssueSlipLineKind.WEAVING_MATERIAL) {
      // Lần đọc phiếu mảnh đi cùng (có select weavingPointId) trả phiếu mảnh; lần đọc phiếu vừa tạo trả phiếu thường.
      prisma.issueSlip.findUnique.mockImplementation(
        (args: { select?: { weavingPointId?: boolean } }) =>
          Promise.resolve(args.select?.weavingPointId ? pairedSlip() : slipRow()),
      );
    }
    return service.create(
      {
        recipientName: 'Tổ nhận',
        ...(kind === IssueSlipLineKind.WEAVING_MATERIAL ? { pairedSlipId: '9' } : {}),
        lines: [lineOf(kind, qty)],
      },
      'u',
      null,
    );
  };

  const KINDS = [
    IssueSlipLineKind.CONSUMABLE,
    IssueSlipLineKind.PACKAGING,
    IssueSlipLineKind.ACCESSORY,
    IssueSlipLineKind.SHARED,
    IssueSlipLineKind.MATERIAL_YIELD,
    IssueSlipLineKind.MATERIAL_YIELD_RECIPE,
    IssueSlipLineKind.WEAVING_MATERIAL,
  ];

  describe('P3-AC5 - lập phiếu: số xuất hàng đếm phải nguyên', () => {
    it.each(KINDS)(
      'P3-AC5: dòng %s, vật tư Cái, qty 0,5 -> 400 "số xuất phải là số nguyên", không tạo phiếu',
      async (kind) => {
        await expect(createWith(kind, 0.5)).rejects.toThrow(/số xuất phải là số nguyên/);
        expect(prisma.issueSlip.create).not.toHaveBeenCalled();
      },
    );

    it.each(KINDS)('P3-AC5: dòng %s, vật tư Kg, qty 0,5 -> qua', async (kind) => {
      matUnit = 'Kg';
      await expect(createWith(kind, 0.5)).resolves.toBeDefined();
      expect(prisma.issueSlip.create).toHaveBeenCalledTimes(1);
    });

    it.each(KINDS)('ca biên: dòng %s, vật tư Cái, qty nguyên 2 -> qua', async (kind) => {
      await expect(createWith(kind, 2)).resolves.toBeDefined();
    });

    it('câu lỗi nêu mã vật tư, đơn vị và số kiểu Việt (đang nhập 1,5)', async () => {
      await expect(createWith(IssueSlipLineKind.CONSUMABLE, 1.5)).rejects.toThrow(
        /tính theo Cái, số xuất phải là số nguyên \(đang nhập 1,5\)/,
      );
    });

    it('quyết định mục 1: purchaseRoundUp=false ghi đè -> Cái xuất lẻ được; =true ép Kg phải nguyên', async () => {
      matRoundUp = false;
      await expect(createWith(IssueSlipLineKind.SHARED, 0.5)).resolves.toBeDefined();
      matUnit = 'Kg';
      matRoundUp = true;
      await expect(createWith(IssueSlipLineKind.SHARED, 0.5)).rejects.toThrow(
        /số xuất phải là số nguyên/,
      );
    });

    it('quyết định mục 1: vật tư thành phẩm đơn vị đếm (MATERIAL_YIELD) cũng bắt nguyên', async () => {
      await expect(createWith(IssueSlipLineKind.MATERIAL_YIELD, 3.2)).rejects.toThrow(
        /phải là số nguyên/,
      );
    });
  });

  describe('P3-AC7 - trần ceil trừ phiếu chờ ký (remaining do service xuất trả đã ceil)', () => {
    const dto = (qty: number) => ({
      recipientName: 'Tổ nhận',
      lines: [lineOf(IssueSlipLineKind.PACKAGING, qty)],
    });

    it('định mức 0,24 (remaining đã ceil = 1), phiếu chờ ký XK-A đã có 1: lập thêm 1 -> 409, không cấp số', async () => {
      packaging.remainingQuotaInTx.mockResolvedValue(1);
      prisma.issueSlipLine.findMany.mockResolvedValue([{ qty: dec(1), slip: { code: 'XK-A' } }]);
      const err = (await service
        .create(dto(1) as never, 'u', null)
        .catch((e: unknown) => e)) as Error;
      expect(err.message).toContain('XK-A');
      expect(err.message).toContain('tối đa 0');
      expect(prisma.issueSlip.create).not.toHaveBeenCalled();
    });

    it('chưa có phiếu chờ ký: lập 1 trên định mức 0,24 (remaining = 1) -> qua', async () => {
      packaging.remainingQuotaInTx.mockResolvedValue(1);
      await expect(service.create(dto(1) as never, 'u', null)).resolves.toBeDefined();
    });
  });

  describe('xác nhận phiếu nháp cũ còn lẻ (lập trước khi áp quy định)', () => {
    it('hàng đếm lẻ trên phiếu nháp -> 400 "Phiếu lập trước khi áp quy định số nguyên", không trừ tồn', async () => {
      prisma.issueSlip.findUnique.mockResolvedValue(slipRow(0.5));
      await expect(
        service.confirm('9', ['https://cdn/ky.jpg'], 'u', null, 'key-1'),
      ).rejects.toThrow(/Phiếu lập trước khi áp quy định số nguyên/);
      expect(consumable.createInTx).not.toHaveBeenCalled();
    });

    it('cùng phiếu nhưng vật tư Kg -> không chặn vì lẻ', async () => {
      matUnit = 'Kg';
      prisma.issueSlip.findUnique.mockResolvedValue(slipRow(0.5, 'Kg'));
      // confirm có thể chạy xong (Kg không bị chặn) hoặc dừng vì phần mock khác; chỉ khẳng định KHÔNG bị chặn vì số lẻ.
      const err = await service.confirm('9', ['https://cdn/ky.jpg'], 'u', null, 'key-1').then(
        () => null,
        (e: unknown) => e,
      );
      expect(err instanceof Error ? err.message : '').not.toMatch(
        /Phiếu lập trước khi áp quy định số nguyên/,
      );
    });
  });
});
