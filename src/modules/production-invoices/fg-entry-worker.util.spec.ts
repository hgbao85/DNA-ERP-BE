import { BadRequestException } from '@nestjs/common';
import type { PrismaTx } from '../../prisma/prisma.service';
import {
  assertFgWorker,
  listFgWorkers,
  parseFgEntryKind,
  readFgEntrySwitch,
  resolveFgEntryWorker,
} from './fg-entry-worker.util';

describe('fg-entry-worker.util (CK / ĐG ghi tên)', () => {
  const W = '22222222-2222-4222-8222-222222222222';
  let db: {
    user: { findUnique: jest.Mock; findMany: jest.Mock };
    warehouse: { findUnique: jest.Mock };
  };
  const asDb = () => db as unknown as PrismaTx;
  const worker = (over: Record<string, unknown> = {}) => ({
    id: W,
    username: 'cn1',
    firstName: 'Binh',
    lastName: 'Tran',
    isActive: true,
    deletedAt: null,
    mfgRole: 'CHUYEN_KIEM',
    warehouseScope: 'tp-1',
    roles: [{ role: { name: 'FLOOR_WORKER' } }],
    ...over,
  });

  beforeEach(() => {
    db = {
      user: { findUnique: jest.fn(), findMany: jest.fn() },
      warehouse: { findUnique: jest.fn() },
    };
  });

  it('parseFgEntryKind: loại sai -> 400', () => {
    expect(parseFgEntryKind('PACKAGING')).toBe('PACKAGING');
    expect(() => parseFgEntryKind('X')).toThrow('Loại không hợp lệ (TRANSFER_CHECK / PACKAGING)');
  });

  it('readFgEntrySwitch: không có mã kho -> tắt, không truy vấn', async () => {
    expect(await readFgEntrySwitch(asDb(), null)).toEqual({ enabled: false, name: null });
    expect(db.warehouse.findUnique).not.toHaveBeenCalled();
  });

  it('assertFgWorker: đúng tổ + đúng kho -> trả tên', async () => {
    db.user.findUnique.mockResolvedValue(worker());
    await expect(assertFgWorker(asDb(), W, 'TRANSFER_CHECK', 'tp-1', 'Kho 1')).resolves.toEqual({
      id: W,
      name: 'Tran Binh',
    });
  });

  it.each([
    ['sai tổ', { mfgRole: 'DONG_GOI' }],
    ['sai kho', { warehouseScope: 'tp-2' }],
  ])('assertFgWorker: %s -> 400 nêu tên, tổ, kho', async (_n, over) => {
    db.user.findUnique.mockResolvedValue(worker(over));
    await expect(assertFgWorker(asDb(), W, 'TRANSFER_CHECK', 'tp-1', 'Kho 1')).rejects.toThrow(
      'Tran Binh không thuộc tổ Chuyền kiểm của Kho 1',
    );
  });

  it('assertFgWorker: đã khoá -> 400 "đã bị khoá" (cùng câu gói 2)', async () => {
    db.user.findUnique.mockResolvedValue(worker({ isActive: false }));
    await expect(assertFgWorker(asDb(), W, 'TRANSFER_CHECK', 'tp-1', 'Kho 1')).rejects.toThrow(
      'Công nhân Tran Binh đã bị khoá',
    );
  });

  it('assertFgWorker: không phải công nhân / đã xoá -> 400', async () => {
    db.user.findUnique.mockResolvedValue(worker({ roles: [] }));
    await expect(assertFgWorker(asDb(), W, 'PACKAGING', 'tp-1', 'Kho 1')).rejects.toThrow(
      BadRequestException,
    );
    db.user.findUnique.mockResolvedValue(null);
    await expect(assertFgWorker(asDb(), W, 'PACKAGING', 'tp-1', 'Kho 1')).rejects.toThrow(
      'Công nhân đã chọn không tồn tại',
    );
  });

  it('resolveFgEntryWorker: kho tắt + không chọn -> null', async () => {
    db.warehouse.findUnique.mockResolvedValue({ name: 'Kho 1', statsEntryEnabled: false });
    expect(
      await resolveFgEntryWorker(asDb(), {
        workerId: undefined,
        kind: 'PACKAGING',
        warehouseCode: 'tp-1',
      }),
    ).toBeNull();
  });

  it('resolveFgEntryWorker: kho bật + không chọn -> 400', async () => {
    db.warehouse.findUnique.mockResolvedValue({ name: 'Kho 1', statsEntryEnabled: true });
    await expect(
      resolveFgEntryWorker(asDb(), {
        workerId: undefined,
        kind: 'PACKAGING',
        warehouseCode: 'tp-1',
      }),
    ).rejects.toThrow('Chọn công nhân đã làm');
  });

  it('listFgWorkers: lọc theo tổ + kho, sắp theo tên', async () => {
    db.user.findMany.mockResolvedValue([
      { id: 'b', username: 'b', firstName: 'Z', lastName: 'B', pinPending: false },
      { id: 'a', username: 'a', firstName: 'A', lastName: 'A', pinPending: true },
    ]);
    const res = await listFgWorkers(asDb(), 'PACKAGING', 'tp-1');
    expect(res.map((r) => r.id)).toEqual(['a', 'b']);
    expect(db.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          mfgRole: 'DONG_GOI',
          warehouseScope: 'tp-1',
        }) as unknown,
      }),
    );
  });
});
