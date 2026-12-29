import { ConflictException } from '@nestjs/common';
import { IssueSlipLineKind, IssueSlipStatus, Prisma } from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { MaterialIssuesService } from '../material-issues/material-issues.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { SteelIssuesService } from '../steel-issues/steel-issues.service';
import { IssueSlipsService } from './issue-slips.service';

jest.mock('../../common/utils/pi-workshop-lock.util', () => ({
  ...jest.requireActual<typeof import('../../common/utils/pi-workshop-lock.util')>(
    '../../common/utils/pi-workshop-lock.util',
  ),
  lockPisForIssue: jest.fn(() => Promise.resolve(new Map())),
  workshopsOfPis: jest.fn(() => Promise.resolve(new Map())),
  assertWorkshopUnchanged: jest.fn(),
}));

/**
 * Vật tư đánh dấu "Xuất dùng chung" (28/12/2026): thủ kho kho nào cũng xuất được từ tồn thật của kho mình, không bị phần giữ theo lệnh
 * chặn; lập phiếu theo lệnh thì bị từ chối.
 */
const dec = (n: number) => new Prisma.Decimal(n);

describe('IssueSlipsService - vật tư xuất dùng chung', () => {
  let service: IssueSlipsService;
  let prisma: Record<string, Record<string, jest.Mock>> & {
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let ledger: { postEntry: jest.Mock };
  let reservations: { getAvailableQty: jest.Mock; getSharedIssueQty: jest.Mock };

  const PE_ID = 71n;

  const sharedLine = (materialId: bigint, qty: number) => ({
    id: 13n,
    kind: IssueSlipLineKind.SHARED,
    materialId,
    productionInvoiceId: null,
    productionOrderId: null,
    stage: null,
    barLengthMm: null,
    qty: dec(qty),
    note: null,
    material: { code: 'MANG-PE', name: 'Màng PE', unit: 'Cuộn' },
  });

  const slipWith = (lines: unknown[]) => ({
    id: 9n,
    code: 'XK-261207-001',
    status: IssueSlipStatus.DRAFT,
    warehouseId: 6n,
    warehouse: { code: 'thanh-pham', name: 'TP Phú An' },
    recipientName: 'Tổ nhận',
    note: null,
    signedSlipUrls: [],
    createdBy: { firstName: 'A', lastName: 'Kho' },
    createdAt: new Date(),
    issuedBy: null,
    issuedAt: null,
    cancelledAt: null,
    cancelReason: null,
    confirmKey: null,
    lines,
  });

  beforeEach(() => {
    prisma = {
      issueSlip: {
        create: jest.fn().mockResolvedValue({ id: 9n }),
        findUnique: jest.fn().mockResolvedValue(slipWith([sharedLine(PE_ID, 25)])),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      stockQuant: { findFirst: jest.fn().mockResolvedValue({ qty: dec(10) }) },
      issueSlipLine: { update: jest.fn() },
      material: {
        findUnique: jest.fn().mockResolvedValue({
          code: 'MANG-PE',
          warehouseId: 6n,
          warehouse: { id: 6n, code: 'thanh-pham', kind: 'THANH_PHAM', workshopId: null },
          materialGroup: { systemKey: 'OTHER' },
        }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ code: 'MANG-PE' }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      materialYieldRecipe: { findFirst: jest.fn().mockResolvedValue(null) },
      warehouse: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 99n }),
        findUnique: jest.fn(({ where }: { where: { code: string } }) =>
          Promise.resolve({ id: where.code === 'thanh-pham' ? 6n : 212n, code: where.code }),
        ),
      },
      productionOrder: { findMany: jest.fn().mockResolvedValue([]) },
      productionInvoice: { findMany: jest.fn().mockResolvedValue([]) },
      productionInvoiceItem: { findMany: jest.fn().mockResolvedValue([]) },
      $queryRaw: jest.fn().mockResolvedValue([{ lastSeq: 1, status: IssueSlipStatus.DRAFT }]),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
    } as never;
    ledger = { postEntry: jest.fn() };
    reservations = {
      getAvailableQty: jest.fn().mockResolvedValue(0),
      getSharedIssueQty: jest.fn((_tx, _wh, _mat, onHand: number) => Promise.resolve(onHand)),
    };
    service = new IssueSlipsService(
      prisma as unknown as PrismaServiceType,
      {
        prepareIssue: jest.fn(),
        createInTx: jest.fn(),
        afterCreateForSlip: jest.fn(),
        assertWarehouseScope: jest.fn(),
      } as unknown as SteelIssuesService,
      {
        prepareIssue: jest.fn(),
        createInTx: jest.fn(),
        afterCreate: jest.fn(),
      } as unknown as MaterialIssuesService,
      ledger as unknown as StockLedgerService,
      reservations as unknown as StockReservationsService,
      { publishEntityChanged: jest.fn() } as unknown as RealtimeService,
      {} as never,
      { emit: jest.fn(), resolve: jest.fn() } as never,
      {} as never,
      {} as never,
      {} as never,
      { requestEvaluate: jest.fn() } as never,
    );
  });

  const mark = (sharedIssue: boolean) =>
    prisma.material.findUnique.mockResolvedValue({
      code: 'MANG-PE',
      warehouseId: 6n,
      sharedIssue,
      warehouse: { id: 6n, code: 'thanh-pham', kind: 'THANH_PHAM', workshopId: null },
      materialGroup: { systemKey: 'OTHER' },
    });

  const createShared = (qty: number, scope: string | null) =>
    service.create(
      {
        recipientName: 'Tổ đóng gói',
        lines: [{ kind: IssueSlipLineKind.SHARED, materialId: '71', qty }],
      },
      'kho-1',
      scope,
    );

  const slipWarehouseOf = () =>
    (prisma.issueSlip.create.mock.calls[0] as [{ data: { warehouseId: bigint } }])[0].data
      .warehouseId;

  const confirmWith = (qty: number, onHand: number) => {
    prisma.$queryRaw
      .mockResolvedValueOnce([{ status: IssueSlipStatus.DRAFT }])
      .mockResolvedValueOnce([{ qty: dec(onHand) }]);
    prisma.issueSlip.findUnique.mockResolvedValue(slipWith([sharedLine(PE_ID, qty)]));
    return service.confirm('9', ['u'], 'kho-1', null, 'k1');
  };

  it('đã đánh dấu: thủ kho Tây Xuân lập phiếu từ kho của mình dù vật tư khai kho Phú An', async () => {
    mark(true);
    await createShared(3, 'thanh-pham-tx');
    expect(slipWarehouseOf()).toBe(212n);
  });

  it('chưa đánh dấu: thủ kho Tây Xuân vẫn bị từ chối như cũ', async () => {
    mark(false);
    await expect(createShared(3, 'thanh-pham-tx')).rejects.toThrow(/không phụ trách kho/);
  });

  it('đã đánh dấu: thiếu tồn thật thì báo ngay lúc lập phiếu', async () => {
    mark(true);
    await expect(createShared(11, 'thanh-pham')).rejects.toThrow(/Kho chỉ còn 10 MANG-PE/);
    expect(prisma.issueSlip.create).not.toHaveBeenCalled();
  });

  it('đã đánh dấu: hàng đang trên phiếu chuyển kho không tính là còn', async () => {
    mark(true);
    reservations.getSharedIssueQty.mockResolvedValue(2);
    await expect(createShared(3, 'thanh-pham')).rejects.toThrow(/Kho chỉ còn 2 MANG-PE/);
  });

  it('đã đánh dấu: xác nhận được dù toàn bộ tồn đang giữ cho lệnh', async () => {
    mark(true);
    await confirmWith(4, 10);
    expect(reservations.getAvailableQty).not.toHaveBeenCalled();
    expect(ledger.postEntry).toHaveBeenCalledWith(
      expect.objectContaining({ refType: 'ISSUE_SLIP_SHARED', qty: 4, fromWarehouseId: 6n }),
      expect.anything(),
    );
  });

  it('đã đánh dấu: xác nhận vượt tồn thật thì 409, không ghi sổ', async () => {
    mark(true);
    await expect(confirmWith(11, 10)).rejects.toThrow(ConflictException);
    expect(ledger.postEntry).not.toHaveBeenCalled();
  });

  it('chưa đánh dấu: phần giữ theo lệnh vẫn chặn như cũ', async () => {
    mark(false);
    await expect(confirmWith(4, 10)).rejects.toThrow(/tồn chưa giữ cho lệnh nào/);
    expect(ledger.postEntry).not.toHaveBeenCalled();
  });

  it.each([IssueSlipLineKind.PACKAGING, IssueSlipLineKind.ACCESSORY, IssueSlipLineKind.CONSUMABLE])(
    'dòng %s theo lệnh của vật tư đã đánh dấu bị từ chối lúc lập',
    async (kind) => {
      prisma.material.findMany.mockResolvedValue([{ code: 'MANG-PE', sharedIssue: true }]);
      const guard = service as unknown as {
        assertNotSharedIssueMaterials(l: { kind: string; materialId: bigint }[]): Promise<void>;
      };
      await expect(
        guard.assertNotSharedIssueMaterials([{ kind, materialId: PE_ID }]),
      ).rejects.toThrow(/MANG-PE xuất dùng chung, không xuất theo lệnh/);
    },
  );
});
