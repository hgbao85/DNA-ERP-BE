import { UnprocessableEntityException } from '@nestjs/common';
import { FloorReportKind } from '../../generated/prisma/client';
import type { PrismaTx } from '../../prisma/prisma.service';
import {
  assertFloorReportReplayMatches,
  writeFloorReport,
  type FloorReportInput,
  type FloorReportReplayExpected,
} from './floor-report.util';

/**
 * UB1 (QA, Gói 2 - thống kê nhập thay công nhân, 08/12/2026) - sổ `FloorReport` có NGƯỜI LÀM (`workerId`) tách khỏi NGƯỜI NHẬP
 * (`reportedById`), và vân tay chống trùng so CẢ HAI.
 * AC1 / AC10 (cột `workerId` được ghi), AC16 (gửi lại khoá: khác người làm hoặc khác người nhập thì 422).
 *
 * Kiểu "hợp đồng" (kế hoạch mục 2.2): `workerId` là trường MỚI của FloorReportInput / FloorReportReplayExpected / dòng sổ đã lưu.
 * Trên bản nền chưa có - ép kiểu MỘT chỗ (helper bên dưới) để test biên dịch được và đỏ vì HÀNH VI. Sau khi Dev nộp có thể đổi về kiểu thật.
 */

type Prev = Parameters<typeof assertFloorReportReplayMatches>[0];

/** Ép kiểu "hợp đồng" MỘT chỗ: trường mới của Gói 2 (workerId) chưa có trên bản nền. */
const asType = <T>(v: unknown): T => v as T;

/** Dòng sổ đã lưu: người nhập `reportedById`, người làm `workerId`. */
const storedPiece = (over: Record<string, unknown> = {}): Prev =>
  asType<Prev>({
    kind: FloorReportKind.PIECE,
    reportedById: 'tk-gop',
    workerId: 'cn-h1',
    workstationId: 7n,
    lines: [{ segmentSpecId: null, pieceId: 3n, qty: 2 }],
    stepBatch: null,
    cutBundle: null,
    productionBatch: { stage: 'HAN', productionOrderId: 11n, pieceId: 3n },
    ...over,
  });

/** Lần gửi lại: mặc định đúng nội dung dòng đã lưu. */
const replayPiece = (over: Record<string, unknown> = {}): FloorReportReplayExpected =>
  asType<FloorReportReplayExpected>({
    kind: FloorReportKind.PIECE,
    reportedById: 'tk-gop',
    workerId: 'cn-h1',
    workstationId: 7n,
    lines: [{ pieceId: 3n, qty: 2 }],
    batch: { stage: 'HAN', productionOrderId: 11n, pieceId: 3n },
    ...over,
  });

describe('UB1 writeFloorReport ghi người làm (AC1, AC10)', () => {
  const baseInput = {
    kind: FloorReportKind.CUT,
    reportedById: 'tk-gop',
    idempotencyKey: 'k-1',
    cutBundleId: 5n,
    workstationId: 7n,
    productionInvoiceId: 9n,
    lines: [{ segmentSpecId: 63n, qty: 6 }],
  };

  it('AC10: thống kê nhập thay -> dòng sổ có workerId = công nhân, reportedById = người nhập', async () => {
    const create = jest.fn().mockResolvedValue({ id: 1n });
    const tx = { floorReport: { create } } as unknown as PrismaTx;
    // `workerId` là trường mới của hợp đồng - ép kiểu một chỗ.
    const input = asType<FloorReportInput>({ ...baseInput, workerId: 'cn-a1' });

    await writeFloorReport(tx, input);

    const data = (create.mock.calls as { data: Record<string, unknown> }[][])[0][0].data;
    expect(data.workerId).toBe('cn-a1');
    expect(data.reportedById).toBe('tk-gop');
  });

  it('AC10: workerId khác người nhập thì KHÔNG bị ghi đè bằng người nhập', async () => {
    const create = jest.fn().mockResolvedValue({ id: 1n });
    const tx = { floorReport: { create } } as unknown as PrismaTx;
    await writeFloorReport(
      tx,
      asType<FloorReportInput>({ ...baseInput, reportedById: 'tk-gop', workerId: 'cn-a2' }),
    );
    const data = (create.mock.calls as { data: Record<string, unknown> }[][])[0][0].data;
    expect(data.workerId).toBe('cn-a2');
    expect(data.workerId).not.toBe(data.reportedById);
  });
});

describe('UB1 assertFloorReportReplayMatches so cả người làm lẫn người nhập (AC16)', () => {
  it('hồi quy: cùng người làm, cùng người nhập, cùng nội dung -> qua (trả kết quả cũ)', () => {
    expect(() => assertFloorReportReplayMatches(storedPiece(), replayPiece())).not.toThrow();
  });

  it('AC16: cùng khoá, cùng người nhập, KHÁC người làm -> 422, không trả kết quả của công nhân khác', () => {
    expect(() =>
      assertFloorReportReplayMatches(storedPiece(), replayPiece({ workerId: 'cn-h2' })),
    ).toThrow(UnprocessableEntityException);
  });

  it('AC16 (hồi quy): cùng người làm, KHÁC người nhập -> 422 (khoá dùng chéo giữa màn quét và /floor/entry)', () => {
    // Khoá đã dùng ở màn quét (công nhân tự báo: người làm = người nhập = cn-h1) rồi gửi lại ở /floor/entry (người nhập tk-gop).
    expect(() =>
      assertFloorReportReplayMatches(
        storedPiece({ reportedById: 'cn-h1', workerId: 'cn-h1' }),
        replayPiece({ reportedById: 'tk-gop', workerId: 'cn-h1' }),
      ),
    ).toThrow(UnprocessableEntityException);
  });

  it('AC16 (hồi quy): khác số lượng hoặc khác máy vẫn 422 như cũ khi người làm giống', () => {
    expect(() =>
      assertFloorReportReplayMatches(
        storedPiece(),
        replayPiece({ lines: [{ pieceId: 3n, qty: 3 }] }),
      ),
    ).toThrow(UnprocessableEntityException);
    expect(() =>
      assertFloorReportReplayMatches(storedPiece(), replayPiece({ workstationId: 8n })),
    ).toThrow(UnprocessableEntityException);
  });
});
