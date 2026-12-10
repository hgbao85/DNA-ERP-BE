import { ConflictException } from '@nestjs/common';
import { ProductionOrderFloorStage, ProductionOrderStatus } from '../../generated/prisma/client';
import type { PrismaTx } from '../../prisma/prisma.service';
import {
  allCancelledMessage,
  allOrdersCancelled,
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
