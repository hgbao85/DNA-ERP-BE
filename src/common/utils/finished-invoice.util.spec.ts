import type { PrismaTx } from '../../prisma/prisma.service';
import { isInvoiceFinished } from './finished-invoice.util';

type Db = Pick<PrismaTx, 'productionOrder' | 'productionInvoiceItem'>;

/** Lệnh giả: `stages` = công đoạn từng lệnh sản xuất, `missing` = số SKU chưa huỷ chưa có lệnh sản xuất. */
function fakeDb(state: { stages: string[]; missing: number }, afterFirstRead?: () => void) {
  let reads = 0;
  const read = <T>(pick: () => T) =>
    jest.fn(() => {
      const value = pick();
      reads += 1;
      if (reads === 1) afterFirstRead?.();
      return Promise.resolve(value);
    });
  return {
    productionOrder: { findMany: read(() => state.stages.map((floorStage) => ({ floorStage }))) },
    productionInvoiceItem: { count: read(() => state.missing) },
  } as unknown as Db;
}

describe('isInvoiceFinished', () => {
  it.each([
    ['mọi lệnh sản xuất đã Kết thúc', ['FINISHED', 'FINISHED'], 0, true],
    ['còn lệnh sản xuất đang chạy', ['FINISHED', 'ACTIVE'], 0, false],
    ['còn lệnh sản xuất tạm dừng', ['FINISHED', 'PAUSED'], 0, false],
    ['còn SKU chưa huỷ chưa có lệnh sản xuất', ['FINISHED'], 1, false],
    ['chưa có lệnh sản xuất nào', [], 0, false],
  ])('%s', async (_name, stages, missing, expected) => {
    await expect(isInvoiceFinished(fakeDb({ stages, missing }), 1n)).resolves.toBe(expected);
  });

  it('Admin bấm "Tạo lại" chen giữa hai lần đọc (SKU thiếu lệnh vừa có lệnh mới): vẫn là chưa xong', async () => {
    const state = { stages: ['FINISHED'], missing: 1 };
    const db = fakeDb(state, () => {
      state.stages = ['FINISHED', 'PENDING'];
      state.missing = 0;
    });
    await expect(isInvoiceFinished(db, 1n)).resolves.toBe(false);
  });
});
