/* eslint-disable @typescript-eslint/no-unsafe-assignment -- expect.objectContaining() trả any */
import { SegmentReservationLogKind, StockLedgerRefType } from '../../generated/prisma/client';
import { PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { SegmentStockService } from './segment-stock.service';

const dec = (n: number) => ({ toNumber: () => n });
const OLD = 10n;
const NEW = 20n;
const SPEC = 5n;
const PI = 100n;

/** Đổi xưởng: chuyển phần đoạn lệnh còn giữ ở kho Phôi cũ sang kho Phôi xưởng mới (nghiệp vụ 13/11 câu 8). */
function makeEnv(opts: {
  reserved: number;
  consumed: number;
  oldQty: number | null;
  destRow?: boolean;
  /** Dư của dòng phía cộng (SegmentProduction) đang ở kho cũ. */
  surplus?: number;
  /** Dòng dư đã để lại ở KHO MỚI từ lần đổi xưởng trước (đổi về lại). */
  backLeftover?: number;
  /** Lệnh KHÁC đang giữ cùng ô ở kho cũ (còn giữ = reserved - consumed). */
  othersReserved?: number;
  othersConsumed?: number;
}) {
  const res = {
    id: 1n,
    warehouseId: OLD,
    segmentSpecId: SPEC,
    segmentSteps: 'DAP',
    productionInvoiceId: PI,
  };
  const locks: string[] = [];
  const tx = {
    $executeRaw: jest.fn((_s: TemplateStringsArray, key: string) => {
      locks.push(key);
      return Promise.resolve(1);
    }),
    segmentProduction: {
      findMany: jest.fn(() =>
        Promise.resolve([
          {
            id: 3n,
            productionInvoiceId: PI,
            segmentSpecId: SPEC,
            segmentSteps: 'DAP',
            warehouseId: OLD,
            heldQty: dec(30),
            surplusQty: dec(opts.surplus ?? 0),
          },
        ]),
      ),
      update: jest.fn(() => Promise.resolve({})),
    },
    segmentProductionLeftover: {
      upsert: jest.fn(() => Promise.resolve({})),
      findUnique: jest.fn(() =>
        Promise.resolve(opts.backLeftover ? { id: 8n, surplusQty: dec(opts.backLeftover) } : null),
      ),
      delete: jest.fn(() => Promise.resolve({})),
    },
    segmentReservation: {
      findMany: jest.fn(() =>
        Promise.resolve([
          { ...res, reservedQty: dec(opts.reserved), consumedQty: dec(opts.consumed) },
        ]),
      ),
      findUnique: jest.fn((args: { where: { id?: bigint } }) =>
        Promise.resolve(
          args.where.id === 1n
            ? { reservedQty: dec(opts.reserved), consumedQty: dec(opts.consumed) }
            : opts.destRow
              ? { id: 2n }
              : null,
        ),
      ),
      update: jest.fn(() => Promise.resolve({ id: 2n })),
      create: jest.fn(() => Promise.resolve({ id: 2n })),
      aggregate: jest.fn(() =>
        Promise.resolve({
          _sum: {
            reservedQty: opts.othersReserved == null ? null : dec(opts.othersReserved),
            consumedQty: opts.othersConsumed == null ? null : dec(opts.othersConsumed),
          },
        }),
      ),
    },
    segmentReservationLog: { create: jest.fn(() => Promise.resolve({})) },
    stockQuant: {
      findFirst: jest.fn(() =>
        Promise.resolve(opts.oldQty === null ? null : { qty: dec(opts.oldQty) }),
      ),
    },
  };
  const ledger = { postEntry: jest.fn(() => Promise.resolve({})) };
  const service = new SegmentStockService(
    {} as unknown as PrismaServiceType,
    ledger as unknown as StockLedgerService,
  );
  const run = () =>
    service.transferOrderHoldings(tx as unknown as PrismaTx, {
      productionInvoiceId: PI,
      toWarehouseId: NEW,
      refId: PI.toString(),
      actorId: 'qlsx',
    });
  return { tx, ledger, run, locks };
}

describe('SegmentStockService.transferOrderHoldings', () => {
  it('chuyển phần còn giữ (giữ 30, đã dùng 12 → 18) sang kho mới: sổ kho + giữ ở kho mới + nhật ký 2 chiều', async () => {
    const { tx, ledger, run, locks } = makeEnv({ reserved: 30, consumed: 12, oldQty: 25 });
    const out = await run();
    expect(out).toEqual({ movedQty: 18, droppedQty: 0, reservationCount: 1 });
    expect(tx.segmentProduction.update).toHaveBeenCalledWith({
      where: { id: 3n },
      data: { warehouseId: NEW, surplusQty: 0 },
    });
    expect(tx.segmentProductionLeftover.upsert).not.toHaveBeenCalled(); // không có dư
    // Rà soát 14/11 TĐ6: khoá lệnh (cùng khoá "tính lại") trước, rồi 2 ô theo thứ tự kho.
    expect(locks).toEqual([
      'segment-production:100',
      'segment-stock:10:5:DAP',
      'segment-stock:20:5:DAP',
    ]);
    expect(tx.segmentReservation.update).toHaveBeenCalledWith({
      where: { id: 1n },
      data: { reservedQty: 12 },
    });
    expect(ledger.postEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        fromWarehouseId: OLD,
        toWarehouseId: NEW,
        segmentSpecId: SPEC,
        segmentSteps: 'DAP',
        qty: 18,
        refType: StockLedgerRefType.WAREHOUSE_TRANSFER,
      }),
      tx,
    );
    expect(tx.segmentReservation.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          warehouseId: NEW,
          productionInvoiceId: PI,
          reservedQty: 18,
        }),
      }),
    );
    const kinds = tx.segmentReservationLog.create.mock.calls.map(
      (c: unknown[]) => (c[0] as { data: { kind: string; qty: number } }).data,
    );
    expect(kinds).toEqual([
      expect.objectContaining({ kind: SegmentReservationLogKind.TRANSFER, qty: -18 }),
      expect.objectContaining({ kind: SegmentReservationLogKind.TRANSFER, qty: 18 }),
    ]);
  });

  it('kho cũ thiếu tồn thật (dữ liệu cũ): chỉ chuyển phần có, phần còn lại nhả', async () => {
    const { ledger, run, tx } = makeEnv({ reserved: 20, consumed: 0, oldQty: 5 });
    const out = await run();
    expect(out).toEqual({ movedQty: 5, droppedQty: 15, reservationCount: 1 });
    expect(ledger.postEntry).toHaveBeenCalledWith(expect.objectContaining({ qty: 5 }), tx);
    expect(tx.segmentReservationLog.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({ kind: SegmentReservationLogKind.RELEASE, qty: 15 }),
    });
  });

  // Rà soát 18/12 N1 (21/12/2026): ô DAP tồn 4, lệnh A (đổi xưởng) giữ 4, lệnh B giữ 4 -> A không được kéo 4 cây của B.
  it('lệnh khác giữ cùng ô, tồn ô thấp hơn tổng giữ -> chỉ mang phần không thuộc lệnh khác, phần thiếu nhả', async () => {
    const { ledger, run, tx } = makeEnv({
      reserved: 4,
      consumed: 0,
      oldQty: 4,
      othersReserved: 4,
      othersConsumed: 0,
    });
    const out = await run();
    expect(out).toEqual({ movedQty: 0, droppedQty: 4, reservationCount: 1 });
    expect(ledger.postEntry).not.toHaveBeenCalled();
    // Gồm cả phần giữ cho phương án tính trước (productionInvoiceId NULL) - Prisma `not` làm rơi NULL nên phải có nhánh riêng.
    expect(tx.segmentReservation.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ productionInvoiceId: null }, { productionInvoiceId: { not: PI } }],
        }) as unknown,
      }),
    );
  });

  it('lệnh khác giữ cùng ô, tồn đủ cho cả hai -> chuyển đủ', async () => {
    const { run } = makeEnv({
      reserved: 4,
      consumed: 0,
      oldQty: 9,
      othersReserved: 6,
      othersConsumed: 1,
    });
    const out = await run();
    expect(out).toEqual({ movedQty: 4, droppedQty: 0, reservationCount: 1 });
  });

  it('kho cũ tồn ≤ 0: không ghi sổ, nhả hết phần giữ', async () => {
    const { ledger, run, tx } = makeEnv({ reserved: 8, consumed: 2, oldQty: -4 });
    const out = await run();
    expect(out).toEqual({ movedQty: 0, droppedQty: 6, reservationCount: 1 });
    expect(ledger.postEntry).not.toHaveBeenCalled();
    expect(tx.segmentReservation.create).not.toHaveBeenCalled();
  });

  it('đã dùng hết phần giữ: không làm gì', async () => {
    const { ledger, run } = makeEnv({ reserved: 10, consumed: 10, oldQty: 30 });
    expect(await run()).toEqual({ movedQty: 0, droppedQty: 0, reservationCount: 0 });
    expect(ledger.postEntry).not.toHaveBeenCalled();
  });

  it('C4 17/11: dư 7 của lệnh ở lại kho cũ -> ghi vào dòng dư kho cũ, dòng chính sang kho mới với dư 0; không chuyển sổ phần dư', async () => {
    const { tx, ledger, run } = makeEnv({ reserved: 30, consumed: 12, oldQty: 25, surplus: 7 });
    await run();
    expect(tx.segmentProductionLeftover.upsert).toHaveBeenCalledWith({
      where: {
        productionInvoiceId_segmentSpecId_segmentSteps_warehouseId: {
          productionInvoiceId: PI,
          segmentSpecId: SPEC,
          segmentSteps: 'DAP',
          warehouseId: OLD,
        },
      },
      create: expect.objectContaining({ warehouseId: OLD, surplusQty: 7 }),
      update: { surplusQty: { increment: 7 } },
    });
    expect(tx.segmentProduction.update).toHaveBeenCalledWith({
      where: { id: 3n },
      data: { warehouseId: NEW, surplusQty: 0 },
    });
    // Sổ kho chỉ chuyển phần còn giữ (18), không chuyển dư.
    expect(ledger.postEntry).toHaveBeenCalledTimes(1);
    expect(ledger.postEntry).toHaveBeenCalledWith(expect.objectContaining({ qty: 18 }), tx);
  });

  it('C4 17/11: đổi về lại kho đã từng làm - dư để lại ở kho đó gộp ngược vào dòng chính, xoá dòng dư', async () => {
    const { tx, run } = makeEnv({
      reserved: 30,
      consumed: 30,
      oldQty: 25,
      surplus: 0,
      backLeftover: 5,
    });
    await run();
    expect(tx.segmentProductionLeftover.delete).toHaveBeenCalledWith({ where: { id: 8n } });
    expect(tx.segmentProduction.update).toHaveBeenCalledWith({
      where: { id: 3n },
      data: { warehouseId: NEW, surplusQty: 5 },
    });
  });
});
