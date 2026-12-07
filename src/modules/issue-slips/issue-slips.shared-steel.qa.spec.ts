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
 * Lỗi C phần 1 - AC13 / AC14: dòng "Dùng chung" cho sắt phi / la tấm (nhóm Sắt) khi là VẬT TƯ VÀO của công thức đã bật tồn chung.
 * Sắt khác (sắt cây, sắt phi của công thức chưa bật) giữ câu cũ "Sắt (...) xuất theo lệnh, không xuất dùng chung".
 */
const dec = (n: number) => new Prisma.Decimal(n);

interface RecipeRow {
  inputMaterialId: bigint;
  sharedPoolSince: Date | null;
}

describe('IssueSlipsService - xuất Dùng chung sắt phi / la tấm (QA lỗi C)', () => {
  let service: IssueSlipsService;
  let recipes: RecipeRow[];
  let prisma: Record<string, Record<string, jest.Mock>> & {
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let ledger: { postEntry: jest.Mock };
  let reservations: { getAvailableQty: jest.Mock };
  let steel: { createInTx: jest.Mock };

  const SHEET_ID = 71n;

  const matchRecipes = (a?: {
    where?: { inputMaterialId?: unknown; sharedPoolSince?: unknown };
  }): RecipeRow[] =>
    recipes.filter((r) => {
      const w = a?.where ?? {};
      if (typeof w.inputMaterialId === 'bigint' && r.inputMaterialId !== w.inputMaterialId) {
        return false;
      }
      if (
        w.inputMaterialId != null &&
        typeof w.inputMaterialId === 'object' &&
        'in' in w.inputMaterialId &&
        !(w.inputMaterialId as { in: bigint[] }).in.includes(r.inputMaterialId)
      ) {
        return false;
      }
      if (w.sharedPoolSince === null && r.sharedPoolSince !== null) return false;
      if (
        w.sharedPoolSince != null &&
        typeof w.sharedPoolSince === 'object' &&
        'not' in w.sharedPoolSince &&
        r.sharedPoolSince === null
      ) {
        return false;
      }
      return true;
    });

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
    material: { code: 'TAM-LA-01', name: 'La tấm', unit: 'tấm' },
  });

  const slipWith = (lines: unknown[]) => ({
    id: 9n,
    code: 'XK-261207-001',
    status: IssueSlipStatus.DRAFT,
    warehouseId: 6n,
    warehouse: { code: 'phoi-son-han', name: 'Phôi Sơn Hàn' },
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
    recipes = [];
    const fakeRecipeModel = {
      findMany: jest.fn((a?: unknown) => Promise.resolve(matchRecipes(a as never))),
      findFirst: jest.fn((a?: unknown) => Promise.resolve(matchRecipes(a as never)[0] ?? null)),
      findUnique: jest.fn((a?: unknown) => Promise.resolve(matchRecipes(a as never)[0] ?? null)),
      count: jest.fn((a?: unknown) => Promise.resolve(matchRecipes(a as never).length)),
    };
    prisma = {
      issueSlip: {
        create: jest.fn().mockResolvedValue({ id: 9n }),
        findUnique: jest.fn().mockResolvedValue(slipWith([sharedLine(SHEET_ID, 25)])),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      issueSlipLine: { update: jest.fn() },
      // Vật tư sắt (nhóm STEEL_BAR), đơn vị đặt ở kho mặc định kho Phôi.
      material: {
        findUnique: jest.fn().mockResolvedValue({
          code: 'TAM-LA-01',
          warehouseId: 6n,
          warehouse: { id: 6n, code: 'phoi-son-han', kind: 'PHOI', workshopId: null },
          materialGroup: { systemKey: 'STEEL_BAR' },
        }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ code: 'TAM-LA-01' }),
      },
      materialYieldRecipe: fakeRecipeModel,
      warehouse: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 99n }),
        findUnique: jest.fn(({ where }: { where: { code: string } }) =>
          Promise.resolve({ id: 6n, code: where.code }),
        ),
      },
      productionOrder: { findMany: jest.fn().mockResolvedValue([]) },
      productionInvoice: { findMany: jest.fn().mockResolvedValue([]) },
      productionInvoiceItem: { findMany: jest.fn().mockResolvedValue([]) },
      $queryRaw: jest.fn().mockResolvedValue([{ lastSeq: 1, status: IssueSlipStatus.DRAFT }]),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
    } as never;
    ledger = { postEntry: jest.fn() };
    reservations = { getAvailableQty: jest.fn().mockResolvedValue(100) };
    steel = { createInTx: jest.fn() };
    service = new IssueSlipsService(
      prisma as unknown as PrismaServiceType,
      {
        prepareIssue: jest.fn(),
        createInTx: steel.createInTx,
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

  const createShared = (materialId: string, qty: number) =>
    service.create(
      {
        recipientName: 'Tổ nhận',
        lines: [{ kind: IssueSlipLineKind.SHARED, materialId, qty }],
      },
      'kho-1',
      null,
    );

  it('AC13: sắt phi / la tấm là vật tư vào của công thức đã bật -> dòng Dùng chung được tạo', async () => {
    recipes = [{ inputMaterialId: SHEET_ID, sharedPoolSince: new Date('2026-12-05T02:00:00Z') }];
    await createShared('71', 25);
    const data = (
      prisma.issueSlip.create.mock.calls[0] as [{ data: { lines: { create: unknown[] } } }]
    )[0].data;
    expect(data.lines.create).toEqual([
      expect.objectContaining({
        kind: 'SHARED',
        productionInvoiceId: null,
        productionOrderId: null,
      }),
    ]);
  });

  it('AC13: sắt của công thức CHƯA bật (hoặc sắt cây, không có công thức) -> 400 "xuất theo lệnh"', async () => {
    recipes = [{ inputMaterialId: SHEET_ID, sharedPoolSince: null }];
    await expect(createShared('71', 25)).rejects.toThrow(/xuất theo lệnh, không xuất dùng chung/);
    recipes = [];
    await expect(createShared('71', 25)).rejects.toThrow(/xuất theo lệnh, không xuất dùng chung/);
  });

  it('AC13: công thức đã bật của vật tư KHÁC không mở cho sắt này', async () => {
    recipes = [{ inputMaterialId: 999n, sharedPoolSince: new Date('2026-12-05T02:00:00Z') }];
    await expect(createShared('71', 25)).rejects.toThrow(/xuất theo lệnh, không xuất dùng chung/);
  });

  it('AC14: la tấm tồn 50, giữ 30 cho pat kiểu (i) -> xuất 25 bị 409 "chỉ còn 20"', async () => {
    recipes = [{ inputMaterialId: SHEET_ID, sharedPoolSince: new Date('2026-12-05T02:00:00Z') }];
    prisma.$queryRaw
      .mockResolvedValueOnce([{ status: IssueSlipStatus.DRAFT }])
      .mockResolvedValueOnce([{ qty: dec(50) }]);
    reservations.getAvailableQty.mockResolvedValueOnce(20);
    const err = await service.confirm('9', ['u'], 'kho-1', null, 'k1').then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).message).toContain('chỉ còn 20');
    expect(ledger.postEntry).not.toHaveBeenCalled();
  });

  it('AC13/AC14: đủ tồn khả dụng -> ghi sổ ISSUE_SLIP_SHARED, không PI, không phiếu xuất sắt theo lệnh', async () => {
    recipes = [{ inputMaterialId: SHEET_ID, sharedPoolSince: new Date('2026-12-05T02:00:00Z') }];
    prisma.$queryRaw
      .mockResolvedValueOnce([{ status: IssueSlipStatus.DRAFT }])
      .mockResolvedValueOnce([{ qty: dec(50) }]);
    reservations.getAvailableQty.mockResolvedValueOnce(20);
    prisma.issueSlip.findUnique.mockResolvedValue(slipWith([sharedLine(SHEET_ID, 15)]));
    await service.confirm('9', ['u'], 'kho-1', null, 'k2');
    expect(ledger.postEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        materialId: SHEET_ID,
        qty: 15,
        refType: 'ISSUE_SLIP_SHARED',
        refId: '13',
      }),
      prisma,
    );
    expect(steel.createInTx).not.toHaveBeenCalled();
  });
});
