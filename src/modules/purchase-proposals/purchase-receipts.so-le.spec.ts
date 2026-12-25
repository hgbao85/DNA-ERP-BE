import 'reflect-metadata';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import { PurchaseProposalStatus, Prisma, SupplierOrderStatus } from '../../generated/prisma/client';
import { NotificationsService } from '../notifications/notifications.service';
import { PurchaseProposalsService, ReceiveLine } from './purchase-proposals.service';
import { PurchaseReceiptsService } from './purchase-receipts.service';

// Số lẻ hàng đếm 22/12 - P3 nhận hàng mua (AC1-AC3). Lô có quy đổi (Ô2 != null) chỉ cảnh báo, không tự làm tròn.
const COUNT_UNITS = ['Cái', 'Con', 'Tấm', 'Cuộn', 'Hộp', 'Gói'];
const dec = (n: number) => new Prisma.Decimal(n);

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

const docs = {
  slipCode: 'NK-261222-001',
  supplierSlipUrls: ['https://cdn/giao.jpg'],
  receiptSlipUrls: ['https://cdn/nhap.jpg'],
  weighSlipUrls: [] as string[],
};

function line(unit: string, purchaseRoundUp: boolean | null = null): ReceiveLine {
  return {
    proposal: { id: 10n } as never,
    item: {
      id: 1n,
      materialId: 30n,
      spec: null,
      stockLengthMm: null,
      supplierOrderId: 50n,
      supplierOrder: {
        approvalFileUrl: 'https://cdn/ky.pdf',
        seq: 52,
        year: 2026,
        status: SupplierOrderStatus.APPROVED,
        supplier: { name: 'NCC thử' },
      },
      status: PurchaseProposalStatus.PURCHASING,
      buyQty: dec(5000),
      orderQty: null,
      receivedQty: dec(0),
      approvalFileUrl: null,
      material: {
        code: 'TAM-01',
        unit,
        purchaseRoundUp,
        buyerId: 'buyer-1',
        materialGroup: { systemKey: 'OTHER' },
      },
    } as never,
    deadline: null,
    approvedAt: null,
    lenhCode: 'MY-1',
    warehouseId: 800n,
    warehouseCode: 'kho-vat-tu',
  };
}

describe('PurchaseReceiptsService.receive - số lẻ hàng đếm (P3 nhận)', () => {
  let service: PurchaseReceiptsService;
  let prisma: {
    purchaseReceipt: { findUnique: jest.Mock; create: jest.Mock };
    reservedSlipCode: { updateMany: jest.Mock; findUnique: jest.Mock };
    purchaseProposalItem: { findMany: jest.Mock };
    warehouse: { findUniqueOrThrow: jest.Mock };
    $executeRaw: jest.Mock;
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let proposals: {
    loadReceiveLines: jest.Mock;
    applyItemReceipt: jest.Mock;
    afterItemReceipt: jest.Mock;
    refreshDemandDrops: jest.Mock;
    resolveReceiptRejected: jest.Mock;
  };

  beforeEach(() => {
    prisma = {
      purchaseReceipt: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 900n }),
      },
      purchaseProposalItem: { findMany: jest.fn() },
      reservedSlipCode: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue(null),
      },
      $queryRaw: jest
        .fn()
        .mockResolvedValue([{ lastSeq: 4, status: 'APPROVED', seq: 52, year: 2026 }]),
      warehouse: { findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 700n }) },
      $executeRaw: jest.fn().mockResolvedValue(0),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
    };
    proposals = {
      loadReceiveLines: jest.fn(),
      applyItemReceipt: jest.fn((_tx: unknown, input: { line: ReceiveLine }) =>
        Promise.resolve({ id: input.line.item.id }),
      ),
      afterItemReceipt: jest.fn().mockResolvedValue(undefined),
      refreshDemandDrops: jest.fn().mockResolvedValue(undefined),
      resolveReceiptRejected: jest.fn().mockResolvedValue(undefined),
    };
    const countableUnits = {
      list: jest.fn().mockResolvedValue(COUNT_UNITS),
      invalidate: jest.fn(),
    };
    // Service mới nhận thêm CountableUnitsService (contract mục 2) ở cuối danh sách phụ thuộc.
    service = build(
      PurchaseReceiptsService,
      new Map<unknown, unknown>([
        [PurchaseProposalsService, proposals],
        [NotificationsService, { emit: jest.fn().mockResolvedValue(undefined) }],
        [CountableUnitsService, countableUnits],
      ]),
      prisma,
    );
  });

  const setup = (l: ReceiveLine) => {
    proposals.loadReceiveLines.mockResolvedValue([l]);
    prisma.purchaseProposalItem.findMany.mockResolvedValue([
      {
        id: l.item.id,
        buyQty: l.item.buyQty,
        orderQty: l.item.orderQty,
        receivedQty: l.item.receivedQty,
        status: l.item.status,
      },
    ]);
  };
  const receive = (dto: { unitRateQty: number; deliveredQty: number; supplierUnitQty?: number }) =>
    service.receive({ itemIds: ['1'], ...docs, ...dto }, 'kho-1', 'key-1', null);

  it('P3-AC1: Cái, không Ô2, nhận 4,06 -> 400 "phải là số nguyên (đang nhập 4,06)", không ghi sổ', async () => {
    setup(line('Cái'));
    await expect(receive({ unitRateQty: 4.06, deliveredQty: 4.06 })).rejects.toThrow(
      /số nhận phải là số nguyên \(đang nhập 4,06\)/,
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(proposals.applyItemReceipt).not.toHaveBeenCalled();
  });

  it('P3-AC1: câu lỗi lẻ hiện TRƯỚC lỗi "khác phiếu giao" (nhập 4,06, phiếu giao 4)', async () => {
    setup(line('Cái'));
    await expect(receive({ unitRateQty: 4.06, deliveredQty: 4 })).rejects.toThrow(
      /phải là số nguyên/,
    );
  });

  it('P3-AC2: Cái nhận 1053 (phiếu giao 1053) -> qua, warnings rỗng', async () => {
    setup(line('Cái'));
    const res = await receive({ unitRateQty: 1053, deliveredQty: 1053 });
    expect(res.receivedQty).toBe(1053);
    expect((res as unknown as { warnings: string[] }).warnings).toEqual([]);
  });

  it('P3-AC2: Kg nhận 12,5 -> qua, warnings rỗng', async () => {
    setup(line('Kg'));
    const res = await receive({ unitRateQty: 12.5, deliveredQty: 12.5 });
    expect(res.receivedQty).toBe(12.5);
    expect((res as unknown as { warnings: string[] }).warnings).toEqual([]);
  });

  it('P3-AC3: Hộp, Ô1 12,5 x Ô2 3 = 37,5 -> KHÔNG chặn, ghi 37,5, warnings có 1 câu nhắc kiểm đếm', async () => {
    setup(line('Hộp'));
    const res = await receive({ unitRateQty: 12.5, supplierUnitQty: 3, deliveredQty: 3 });
    expect(res.receivedQty).toBe(37.5);
    const warnings = (res as unknown as { warnings: string[] }).warnings;
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('không nguyên');
    expect(warnings[0]).toBe(
      'Số nhận quy ra 37,5 Hộp không nguyên (12,5 × 3). Hàng tính theo Hộp nên tồn kho phải là số nguyên: kiểm đếm lại hàng thật.',
    );
  });

  // 23/12 (rà soát lỗi 3): đổi kỳ vọng - Ô2 = 1 nhân không đổi gì nên KHÔNG phải quy đổi thật, hàng đếm lẻ bị chặn.
  it('P3-AC3: gõ Ô2 = 1 với Ô1 lẻ không phải quy đổi thật -> chặn 400 như không quy đổi', async () => {
    setup(line('Hộp'));
    await expect(
      receive({ unitRateQty: 4.5, supplierUnitQty: 1, deliveredQty: 1 }),
    ).rejects.toThrow(/số nhận phải là số nguyên/);
  });

  it('ca biên: có quy đổi mà tổng nguyên (Ô1 2,5 x Ô2 4 = 10) -> qua, không cảnh báo', async () => {
    setup(line('Hộp'));
    const res = await receive({ unitRateQty: 2.5, supplierUnitQty: 4, deliveredQty: 4 });
    expect(res.receivedQty).toBe(10);
    expect((res as unknown as { warnings: string[] }).warnings).toEqual([]);
  });

  it('quyết định mục 1: purchaseRoundUp=false ghi đè danh sách -> Cái vẫn nhận lẻ; =true ép cả Kg phải nguyên', async () => {
    setup(line('Cái', false));
    await expect(receive({ unitRateQty: 4.06, deliveredQty: 4.06 })).resolves.toBeDefined();
    setup(line('Kg', true));
    await expect(receive({ unitRateQty: 12.5, deliveredQty: 12.5 })).rejects.toThrow(
      /phải là số nguyên/,
    );
  });
});
