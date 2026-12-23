import 'reflect-metadata';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import { IssueSlipLineKind, IssueSlipStatus } from '../../generated/prisma/client';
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

const COUNT_UNITS = ['Cái', 'Con', 'Tấm', 'Cuộn', 'Hộp', 'Gói'];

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

/**
 * Số lẻ hàng đếm - lỗi QA 22/12: vật tư nhóm Sắt nhưng KHÔNG phải sắt cây (sắt tự tính, vật tư thành phẩm như chân nhôm)
 * theo đơn vị Cái thì phiếu XK phải bắt số nguyên. Trước sửa: cờ isSteelBar chỉ xét nhóm STEEL_BAR nên bỏ lọt.
 */
describe('IssueSlipsService.create - vật tư nhóm Sắt không phải sắt cây, đơn vị Cái', () => {
  let service: IssueSlipsService;
  let steelSubGroup: string | null;
  let prisma: Record<string, Record<string, jest.Mock>> & {
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  };

  const matRow = (id: bigint) => ({
    id,
    code: `VT-${id}`,
    name: 'Vật tư thử',
    unit: 'Cái',
    purchaseRoundUp: null,
    warehouseId: 6n,
    warehouse: { code: 'phoi-son-han' },
    steelSubGroup,
    materialGroup: { systemKey: 'STEEL_BAR' },
  });
  const slipRow = () => ({
    id: 9n,
    code: 'XK-261222-001',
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
    lines: [],
  });
  const orderMock = () => ({
    slipQuotaKey: jest.fn((p: { order: { id: bigint }; materialBigId: bigint }) => {
      return `k:${p.order.id}:${p.materialBigId}`;
    }),
    remainingQuotaInTx: jest.fn().mockResolvedValue(1e9),
    createInTx: jest.fn().mockResolvedValue({ id: 401n }),
    assertStockForSlip: jest.fn().mockResolvedValue(undefined),
    afterCreate: jest.fn(),
  });

  beforeEach(() => {
    steelSubGroup = 'SELF_CALC';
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
        findMany: jest.fn(() => Promise.resolve([33n, 60n].map(matRow))),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ code: 'VT' }),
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
    const yieldIssues = {
      ...orderMock(),
      prepareIssue: jest.fn((orderId: string, dto: { materialId: string }) =>
        Promise.resolve({
          order: { id: BigInt(orderId) },
          materialBigId: BigInt(dto.materialId),
          materialName: 'Chân nhôm',
          warehouse: { id: 6n, code: 'phoi-son-han' },
          dto,
        }),
      ),
    };
    const weaving = {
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
        [MaterialIssuesService, orderMock()],
        [StockLedgerService, { postEntry: jest.fn() }],
        [StockReservationsService, { getAvailableQty: jest.fn().mockResolvedValue(100) }],
        [RealtimeService, { publishEntityChanged: jest.fn() }],
        [WeavingIssuesService, weaving],
        [NotificationsService, { emit: jest.fn(), resolve: jest.fn() }],
        [PackagingIssuesService, orderMock()],
        [MaterialYieldIssuesService, yieldIssues],
        [MaterialYieldRecipeIssuesService, orderMock()],
        [FloorAlertsService, { requestEvaluate: jest.fn() }],
        [AccessoryIssuesService, orderMock()],
        [
          CountableUnitsService,
          { list: jest.fn().mockResolvedValue(COUNT_UNITS), invalidate: jest.fn() },
        ],
      ]),
      prisma as unknown as PrismaServiceType,
    );
  });

  const createYield = (qty: number) =>
    service.create(
      {
        recipientName: 'Tổ nhận',
        lines: [
          {
            kind: IssueSlipLineKind.MATERIAL_YIELD,
            materialId: '33',
            productionOrderId: '70',
            qty,
          },
        ],
      },
      'u',
      null,
    );

  const createWeaving = (qty: number) => {
    prisma.issueSlip.findUnique.mockImplementation(
      (args: { select?: { weavingPointId?: boolean } }) =>
        Promise.resolve(
          args.select?.weavingPointId
            ? {
                id: 9n,
                code: 'XK-261222-001',
                status: IssueSlipStatus.DRAFT,
                weavingPointId: 40n,
                weavingPoint: { code: 'DIEM-A', fullName: 'Điểm A' },
                lines: [
                  { kind: IssueSlipLineKind.WEAVING_PIECE, productionOrderId: 70n, pieceId: 20n },
                ],
              }
            : slipRow(),
        ),
    );
    return service.create(
      {
        recipientName: 'Tổ nhận',
        pairedSlipId: '9',
        lines: [
          {
            kind: IssueSlipLineKind.WEAVING_MATERIAL,
            materialId: '60',
            productionOrderId: '70',
            pieceId: '20',
            qty,
          },
        ],
      },
      'u',
      null,
    );
  };

  it.each(['SELF_CALC', 'FINISHED_COMPONENT'])(
    'MATERIAL_YIELD: STEEL_BAR / %s đơn vị Cái, qty 3,5 -> 400 "phải là số nguyên", không tạo phiếu',
    async (sub) => {
      steelSubGroup = sub;
      await expect(createYield(3.5)).rejects.toThrow(/phải là số nguyên/);
      expect(prisma.issueSlip.create).not.toHaveBeenCalled();
    },
  );

  it('WEAVING_MATERIAL: STEEL_BAR / SELF_CALC đơn vị Cái, qty 3,5 -> 400 "phải là số nguyên"', async () => {
    await expect(createWeaving(3.5)).rejects.toThrow(/phải là số nguyên/);
    expect(prisma.issueSlip.create).not.toHaveBeenCalled();
  });

  it('ca biên: cùng vật tư, qty nguyên 3 -> qua', async () => {
    await expect(createYield(3)).resolves.toBeDefined();
  });
});
