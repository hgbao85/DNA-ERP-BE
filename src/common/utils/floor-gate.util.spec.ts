import { ConflictException } from '@nestjs/common';
import { ProductionOrderFloorStage, ProductionOrderStatus } from '../../generated/prisma/client';
import type { PrismaTx } from '../../prisma/prisma.service';
import {
  allCancelledMessage,
  allOrdersCancelled,
  assertItemPiHasActiveFloor,
  assertItemSkuRunning,
  assertOrderSkuRunning,
  assertPiHasActiveFloor,
  assertPiHasActiveFloorLocked,
} from './floor-gate.util';

// 10/12/2026: lệnh huỷ hết SKU (huỷ = Kết thúc) báo đúng "đã huỷ", không bảo đi tìm QLSX bấm "Bắt đầu".
describe('floor-gate.util - lệnh đã huỷ hết SKU', () => {
  const { CANCELLED, RELEASED } = ProductionOrderStatus;
  const { ACTIVE, FINISHED } = ProductionOrderFloorStage;

  it('allOrdersCancelled: chỉ đúng khi có lệnh và mọi lệnh đã huỷ', () => {
    expect(allOrdersCancelled([CANCELLED, CANCELLED])).toBe(true);
    expect(allOrdersCancelled([CANCELLED, RELEASED])).toBe(false);
    expect(allOrdersCancelled([])).toBe(false);
    expect(allOrdersCancelled([undefined])).toBe(false);
  });

  const prismaWith = (active: boolean, statuses: ProductionOrderStatus[]) => {
    const findMany = jest.fn().mockResolvedValue(statuses.map((status) => ({ status })));
    const db = {
      productionOrder: {
        findFirst: jest.fn().mockResolvedValue(active ? { id: 1n } : null),
        findMany,
      },
    } as unknown as PrismaTx;
    return { db, findMany };
  };

  it('assertPiHasActiveFloor: mọi lệnh đã huỷ -> câu "đã huỷ hết SKU"', async () => {
    const { db } = prismaWith(false, [CANCELLED, CANCELLED]);
    await expect(assertPiHasActiveFloor(db, 7n, 'xuất vật tư')).rejects.toThrow(
      new ConflictException(allCancelledMessage('xuất vật tư')),
    );
  });

  it('assertPiHasActiveFloor: còn lệnh chưa huỷ -> câu "chưa Bắt đầu" như cũ', async () => {
    const { db } = prismaWith(false, [CANCELLED, RELEASED]);
    await expect(assertPiHasActiveFloor(db, 7n, 'xuất vật tư')).rejects.toThrow(
      /chưa có SKU nào được QLSX bấm "Bắt đầu"/,
    );
  });

  it('assertPiHasActiveFloor: có lệnh đang chạy -> qua, không đọc thêm', async () => {
    const { db, findMany } = prismaWith(true, []);
    await expect(assertPiHasActiveFloor(db, 7n, 'xuất vật tư')).resolves.toBeUndefined();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('assertPiHasActiveFloorLocked: đọc status cùng dòng khoá, huỷ hết -> câu "đã huỷ"', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([
        { floorStage: FINISHED, status: CANCELLED },
        { floorStage: FINISHED, status: CANCELLED },
      ]),
    } as unknown as PrismaTx;
    await expect(assertPiHasActiveFloorLocked(tx, 7n, 'báo sản lượng')).rejects.toThrow(
      new ConflictException(allCancelledMessage('báo sản lượng')),
    );
    const ok = {
      $queryRaw: jest.fn().mockResolvedValue([{ floorStage: ACTIVE, status: RELEASED }]),
    } as unknown as PrismaTx;
    await expect(assertPiHasActiveFloorLocked(ok, 7n, 'báo sản lượng')).resolves.toBeUndefined();
  });
});

// 18/12/2026 (B-P10-L4): cổng theo SKU - bản đầy đủ ở floor-gate.sku-pause.repro.spec.ts; ở đây khoá phần miễn + hàm đi từ lệnh / dòng SKU.
describe('floor-gate.util - kiểm theo SKU (tuỳ chọn miễn, hàm đi từ lệnh)', () => {
  const { ACTIVE, PAUSED } = ProductionOrderFloorStage;
  const itemRow = (floorStage: ProductionOrderFloorStage) => ({
    productionInvoiceId: 7n,
    cancelledAt: null,
    lsxCode: null,
    mfgProduct: { factoryCode: 'GHE-X' },
    productionInvoice: { code: 'PI-9' },
    productionOrder: { floorStage },
  });
  const txOf = (floorStage: ProductionOrderFloorStage) =>
    ({
      productionInvoiceItem: {
        findUniqueOrThrow: jest.fn().mockResolvedValue(itemRow(floorStage)),
      },
      productionOrder: {
        findFirst: jest.fn().mockResolvedValue({ id: 1n }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          floorStage,
          productionInvoiceItem: { lsxCode: 'MY-1', mfgProduct: { factoryCode: 'GHE-X' } },
        }),
      },
      productionOrderCancelRequest: { findFirst: jest.fn().mockResolvedValue(null) },
    }) as unknown as PrismaTx;

  it('skuGate: false -> SKU PAUSED vẫn qua (KCS chấm, trả / nhận lại vật tư)', async () => {
    await expect(
      assertItemPiHasActiveFloor(txOf(PAUSED), 1n, 'duyệt KCS', { skuGate: false }),
    ).resolves.toBeUndefined();
    await expect(assertItemPiHasActiveFloor(txOf(PAUSED), 1n, 'xuất vật tư')).rejects.toThrow(
      'SKU GHE-X của lệnh PI-9 đang tạm dừng',
    );
  });

  it('assertItemSkuRunning: không có số LSX thì dùng mã PI trong câu lỗi', async () => {
    await expect(assertItemSkuRunning(txOf(PAUSED), 1n)).rejects.toThrow(
      new ConflictException(
        'SKU GHE-X của lệnh PI-9 đang tạm dừng - QLSX bấm "Tiếp tục" rồi mới làm được.',
      ),
    );
    await expect(assertItemSkuRunning(txOf(ACTIVE), 1n)).resolves.toBeUndefined();
  });

  it('assertOrderSkuRunning: SKU huỷ được cắt tiếp vẫn qua khi allowCutContinued', async () => {
    const tx = txOf(ProductionOrderFloorStage.FINISHED);
    await expect(assertOrderSkuRunning(tx, 1n)).rejects.toThrow('đã "Kết thúc"');
    (
      tx as unknown as { productionOrderCancelRequest: { findFirst: jest.Mock } }
    ).productionOrderCancelRequest.findFirst.mockResolvedValue({ id: 5n });
    await expect(
      assertOrderSkuRunning(tx, 1n, { allowCutContinued: true }),
    ).resolves.toBeUndefined();
  });

  it('assertPiHasActiveFloorLocked: skuOrderId -> kiểm SKU trên dòng vừa khoá', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([
        {
          id: 1n,
          floorStage: PAUSED,
          status: ProductionOrderStatus.RELEASED,
          factoryCode: 'GHE-X',
          lsxCode: 'MY-1',
          code: 'PI-9',
        },
        {
          id: 2n,
          floorStage: ACTIVE,
          status: ProductionOrderStatus.RELEASED,
          factoryCode: 'GHE-Y',
          lsxCode: 'MY-2',
          code: 'PI-9',
        },
      ]),
    } as unknown as PrismaTx;
    await expect(assertPiHasActiveFloorLocked(tx, 7n, 'báo', { skuOrderId: 1n })).rejects.toThrow(
      'SKU GHE-X của lệnh MY-1 đang tạm dừng',
    );
    await expect(
      assertPiHasActiveFloorLocked(tx, 7n, 'báo', { skuOrderId: 2n }),
    ).resolves.toBeUndefined();
  });
});
