/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return -- gọi hàm private qua prototype, tx mock */
import { BadRequestException } from '@nestjs/common';
import { SteelReturnStatus } from '../../generated/prisma/client';
import { SteelIssuesService } from './steel-issues.service';
import { loadSteelUsage, ManualCuts } from './steel-usage.util';

jest.mock('./steel-usage.util', () => {
  const actual = jest.requireActual('./steel-usage.util');
  return {
    ...actual,
    // 2 cây 6000 đã nhận, tề đầu 0 -> dùng được 12000 mm; đã báo 0; mạch cưa 0.
    loadSteelUsage: jest.fn().mockResolvedValue({
      receivedBarCount: 2,
      usableMm: 12000,
      reportedMm: 0,
      trimMm: 0,
      kerfMm: 0,
      manualLeft: new actual.ManualCuts(),
    }),
  };
});

/**
 * Chặn báo cắt vượt 102% sắt (giao nhận giữa tổ) - 28/11: phải trừ cây tổ cắt đã nhập trả (SKU huỷ ngưng cắt). Trước đây giới hạn
 * vẫn tính cả cây đã trả nên báo vượt lọt.
 */
describe('assertCutWithinSteelInTx - trừ cây đã nhập trả', () => {
  const call = (returns: any[], qty: number) => {
    const tx: any = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      stageHandoverOverride: { aggregate: jest.fn().mockResolvedValue({ _sum: { qty: null } }) },
      steelReturn: { findMany: jest.fn().mockResolvedValue(returns) },
      material: {
        findUnique: jest.fn().mockResolvedValue({ code: 'SAT-001', name: 'V20x40' }),
      },
    };
    const self: any = { logger: { warn: jest.fn() } };
    return (SteelIssuesService.prototype as any).assertCutWithinSteelInTx.call(self, tx, {
      piId: 1n,
      materialId: 2n,
      lines: [{ qty, cutLengthMm: 1000 }],
    });
  };
  const ret = (over: Record<string, unknown> = {}) => ({
    id: 5n,
    status: SteelReturnStatus.CONFIRMED,
    bars: 1,
    confirmedBars: 1,
    makeupForId: null,
    shortLostAt: null,
    lengthMm: 6000,
    ...over,
  });

  it('không trả cây: báo 12 đoạn 1000 mm trong 12000 mm -> cho', async () => {
    await expect(call([], 12)).resolves.toBeUndefined();
  });

  it('đã trả 1 cây 6000: còn 6000 (+2%) -> 7 đoạn bị chặn, 6 đoạn cho', async () => {
    await expect(call([ret()], 7)).rejects.toBeInstanceOf(BadRequestException);
    await expect(call([ret()], 6)).resolves.toBeUndefined();
  });

  it('đoạn khai cắt tay từ phôi dư không tính vào sắt đã nhận: 12 đoạn từ cây + 5 cắt tay -> cho 17, chặn 18', async () => {
    const withManual = () =>
      jest.mocked(loadSteelUsage).mockResolvedValueOnce({
        receivedBarCount: 2,
        usableMm: 12000,
        reportedMm: 0,
        trimMm: 0,
        kerfMm: 0,
        manualLeft: new ManualCuts([
          { materialId: 2n, pieceSummary: [{ size: 1000, manualCut: 5 }] },
        ]),
      });
    withManual();
    await expect(call([], 17)).resolves.toBeUndefined();
    withManual();
    await expect(call([], 18)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('đoạn cắt xéo tính theo số mm thật chiếm trên cây: 13 đoạn 1000 mm chiếm 900 mm -> cho, 14 đoạn chặn', async () => {
    const mitered = () =>
      jest.mocked(loadSteelUsage).mockResolvedValueOnce({
        receivedBarCount: 2,
        usableMm: 12000,
        reportedMm: 0,
        trimMm: 0,
        kerfMm: 0,
        manualLeft: new ManualCuts([
          { materialId: 2n, pieceSummary: [{ size: 1000, produced: 13, barMm: 900 }] },
        ]),
      });
    mitered();
    await expect(call([], 13)).resolves.toBeUndefined();
    mitered();
    await expect(call([], 14)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('V16: câu chặn ngắn, dùng tên vật tư, không lộ mã thô / số mm', async () => {
    const err: Error = await call([], 13).then(
      () => new Error('không chặn'),
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toBe(
      'Sắt V20x40 của lệnh này đã báo cắt hết phần được phép (theo sắt đã nhận). Đếm lại số đoạn; đúng rồi thì báo QLSX mở chặn rồi báo lại.',
    );
    expect(err.message).not.toMatch(/SAT-001|\d+ mm/);
  });

  it('thủ kho đếm thiếu (0/1, phương án a): cây vẫn ở tổ -> không trừ', async () => {
    await expect(call([ret({ confirmedBars: 0 })], 12)).resolves.toBeUndefined();
  });
});
