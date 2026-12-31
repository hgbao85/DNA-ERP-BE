import { StockLedgerRefType, StockReservationRefType } from '../../src/generated/prisma/client';
import { OutsourceBatchesService } from '../../src/modules/production-batches/outsource-batches.service';
import {
  PreparedSteelIssue,
  SteelIssuesService,
} from '../../src/modules/steel-issues/steel-issues.service';
import { StockReservationsService } from '../../src/modules/stock/stock-reservations.service';
import { lockPisForIssue } from '../../src/common/utils/pi-workshop-lock.util';
import type { PrismaTx } from '../../src/prisma/prisma.service';
import {
  P1Harness,
  P1World,
  WorkshopRef,
  createHarness,
  httpStatus,
  msg,
  raceWith,
  rowLockSql,
} from './p1-kcs.fixture';

/**
 * "Kết thúc lệnh" ở xưởng gia công ngoài (closeSteel) chạy CHEN với việc khác đang ghi cùng ô tồn sắt, trên Postgres TEST thật
 * (docs/loi-da-gap.md 30/12/2026: tồn 10 thành -4 mà cả hai bên đều báo thành công).
 * Ca (5), (6) xanh cả trên code cũ: giữ hành vi, chặn cách sửa khoá sai thứ tự.
 * Cách ép: giao dịch thứ nhất ghi xong nhưng CHƯA commit, gọi closeSteel, đợi thấy nó chờ khoá thật rồi mới cho commit.
 */
jest.setTimeout(120_000);

const LEN = 6000;
const SHORT = 4000;
const PLANNER = ['PRODUCTION_PLANNER'];

describe('Kết thúc lệnh gia công ngoài chen với xuất sắt / nhận hàng (integration, real Postgres)', () => {
  let h: P1Harness;
  let w: P1World;
  let outsource: OutsourceBatchesService;
  let steel: SteelIssuesService;
  let reservations: StockReservationsService;
  let ws: WorkshopRef;
  let seq = 0;
  const tag = `ktgc-${Date.now()}`;

  beforeAll(async () => {
    h = await createHarness();
    outsource = h.moduleRef.get(OutsourceBatchesService, { strict: false });
    steel = h.moduleRef.get(SteelIssuesService, { strict: false });
    reservations = h.moduleRef.get(StockReservationsService, { strict: false });
    w = new P1World(h, tag);
    await w.init();
    ws = await w.makeWorkshop('GC');
    await h.prisma.workshop.update({ where: { id: ws.id }, data: { isOutsourced: true } });
  }, 120_000);

  afterAll(async () => {
    if (h && w) {
      await h.prisma.stockReservation.deleteMany({
        where: { materialId: { in: w.ids.materials } },
      });
      await w.cleanup();
    }
    if (h) await h.close();
  }, 120_000);

  // ---------- dựng dữ liệu ----------

  /** Loại sắt mới (mỗi ca một loại, không dính tồn ca khác) với `qty` cây ở kho Phôi của xưởng gia công ngoài. */
  const newSteel = async (qty: number): Promise<bigint> => {
    const m = await h.prisma.material.create({
      data: { code: w.code('KTGC'), name: 'Sat thu', unit: 'cay', warehouseId: ws.phoiWhId },
    });
    w.ids.materials.push(m.id);
    await receive(m.id, qty);
    return m.id;
  };

  const receive = async (materialId: bigint, qty: number, tx?: PrismaTx, len = LEN) => {
    seq += 1;
    await h.ledger.postEntry(
      {
        fromWarehouseId: w.supplierWhId,
        toWarehouseId: ws.phoiWhId,
        materialId,
        qty,
        refType: StockLedgerRefType.OPENING_BALANCE,
        refId: `${tag}-${seq}`,
        idempotencyKey: `${tag}-${seq}`,
        stockLengthMm: len,
      },
      tx,
    );
  };

  /** Lệnh đang chạy ở xưởng gia công ngoài, giữ `held` cây của loại sắt. */
  const newOrder = async (materialId: bigint, held: number): Promise<bigint> => {
    const { piId } = await w.newInvoice({ quantities: [10], workshopId: ws.id });
    await hold(piId, materialId, held, LEN);
    return piId;
  };

  const hold = (piId: bigint, materialId: bigint, qty: number, len: number) =>
    reservations.reserve({
      refType: StockReservationRefType.PRODUCTION_INVOICE,
      refId: piId.toString(),
      productionInvoiceId: piId,
      materialId,
      warehouseId: ws.phoiWhId,
      qty,
      stockLengthMm: len,
      lengthKeyed: true,
    });

  const onHand = async (materialId: bigint, len = LEN): Promise<number> =>
    (
      await h.prisma.stockQuant.findFirst({
        where: { warehouseId: ws.phoiWhId, materialId, stockLengthMm: len },
      })
    )?.qty.toNumber() ?? 0;

  const heldOf = async (piId: bigint): Promise<number> => {
    const rows = await h.prisma.stockReservation.findMany({
      where: { productionInvoiceId: piId, status: 'ACTIVE' },
    });
    return rows.reduce((n, r) => n + r.quantity.toNumber() - r.consumedQty.toNumber(), 0);
  };

  const issueInTx = (tx: PrismaTx, piId: bigint, materialId: bigint, barCount: number) => {
    const prepared: PreparedSteelIssue = {
      productionInvoiceId: piId,
      materialId,
      barLengthMm: LEN,
      barCount,
      isPostCutover: true,
      warehouse: { id: ws.phoiWhId, code: ws.phoiWhCode },
      workshopId: ws.id,
    };
    return steel.createInTx(tx, prepared, w.admin, undefined, { receivedOnIssue: true });
  };

  const close = (piId: bigint) => outsource.closeSteel(piId.toString(), w.admin, PLANNER);

  // ---------- ép chen ----------

  /** Có kết nối nào đang chờ khoá do ĐÚNG giao dịch `holderPid` giữ (không đếm nhầm phiên khác trên cùng DB). */
  const blockedBy = async (holderPid: number): Promise<boolean> => {
    const [row] = await h.prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*)::bigint AS n FROM pg_stat_activity
      WHERE datname = current_database() AND ${holderPid}::int = ANY(pg_blocking_pids(pid))`;
    return Number(row.n) > 0;
  };

  /**
   * `first` ghi trong giao dịch chưa commit; `second` bắt đầu và phải CHỜ khoá; rồi `first` làm nốt `finish` và commit.
   * Trả kết quả của `second`; `first` hoặc `second` lỗi thì ném ra.
   */
  const interleave = async <T>(
    first: (tx: PrismaTx) => Promise<unknown>,
    second: () => Promise<T>,
    finish?: (tx: PrismaTx) => Promise<unknown>,
  ): Promise<T> => {
    let written!: () => void;
    let release!: () => void;
    let holderPid = 0;
    const hasWritten = new Promise<void>((r) => (written = r));
    const canFinish = new Promise<void>((r) => (release = r));
    const a = h.prisma.$transaction(
      async (tx) => {
        const [me] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        holderPid = me.pid;
        await first(tx);
        written();
        await canFinish;
        await finish?.(tx);
      },
      { timeout: 30_000 },
    );
    await Promise.race([hasWritten, a]);
    const b = second();
    const settled = Promise.allSettled([a, b]);
    const deadline = Date.now() + 10_000;
    let waited = false;
    while (!waited && Date.now() < deadline) {
      waited = await blockedBy(holderPid);
      if (!waited) await new Promise((r) => setTimeout(r, 25));
    }
    release();
    await settled;
    await a;
    const result = await b;
    expect(waited).toBe(true);
    return result;
  };

  // ---------- các ca ----------

  it('(1) phiếu xuất 4 của chính lệnh chưa ghi xong, tồn 10 giữ 10: Kết thúc chỉ trừ 6, tồn về 0', async () => {
    const mat = await newSteel(10);
    const pi = await newOrder(mat, 10);
    const r = await interleave(
      (tx) => issueInTx(tx, pi, mat, 4),
      () => close(pi),
    );
    expect(await onHand(mat)).toBe(0);
    expect(await heldOf(pi)).toBe(0);
    expect(r.lines.map((l) => [l.heldQty, l.writtenOffQty])).toEqual([[6, 6]]);
  });

  it('(2) kho còn sắt của lệnh khác (tồn 20, mỗi lệnh giữ 10): không trừ lố sang phần lệnh khác', async () => {
    const mat = await newSteel(20);
    const pi = await newOrder(mat, 10);
    const other = await newOrder(mat, 10);
    await interleave(
      (tx) => issueInTx(tx, pi, mat, 4),
      () => close(pi),
    );
    expect(await onHand(mat)).toBe(10);
    expect(await heldOf(other)).toBe(10);
    expect(await heldOf(pi)).toBe(0);
  });

  it('(3) lệnh KHÁC đang xuất cùng loại sắt mà kho thật thiếu so với giữ chỗ (tồn 10, giữ 10 + 6): không âm', async () => {
    const mat = await newSteel(10);
    const pi = await newOrder(mat, 10);
    const other = await newOrder(mat, 6);
    const r = await interleave(
      (tx) => issueInTx(tx, other, mat, 6),
      () => close(pi),
    );
    expect(await onHand(mat)).toBe(0);
    expect(r.lines.map((l) => [l.heldQty, l.writtenOffQty])).toEqual([[10, 4]]);
    expect(await heldOf(pi)).toBe(0);
  });

  it('(4) Kết thúc chạy trước, phiếu xuất tới sau: phiếu bị chặn vì hết giữ chỗ, tồn 0, không lỗi khoá chéo', async () => {
    const mat = await newSteel(10);
    const pi = await newOrder(mat, 10);
    const [closed, issued] = await raceWith(
      h.prisma,
      [
        `SELECT 1 FROM "stock_quant" WHERE "warehouseId" = ${ws.phoiWhId} AND "materialId" = ${mat} FOR UPDATE`,
      ],
      [() => close(pi), () => h.prisma.$transaction((tx) => issueInTx(tx, pi, mat, 4))],
      { ordered: true },
    );
    expect(closed.waited).toBe(true);
    expect(closed.ok ? 'ok' : msg(closed.error)).toBe('ok');
    expect(issued.ok).toBe(false);
    expect(msg(issued.error)).toMatch(/giữ chỗ/);
    expect(httpStatus(issued.error)).toBe(400);
    expect(await onHand(mat)).toBe(0);
    expect(await heldOf(pi)).toBe(0);
  });

  it('(5) hàng mua của lệnh đang về (ghi tồn trước, cộng giữ chỗ sau): cả hai xong, không khoá chéo', async () => {
    const mat = await newSteel(10);
    const pi = await newOrder(mat, 10);
    await interleave(
      (tx) => receive(mat, 5, tx),
      () => close(pi),
      (tx) =>
        reservations.creditPool(tx, {
          productionInvoiceId: pi,
          materialId: mat,
          warehouseId: ws.phoiWhId,
          qty: 5,
          stockLengthMm: LEN,
        }),
    );
    // Hàng về sau lúc Kết thúc đọc giữ chỗ: 5 cây mới còn nguyên trong kho và vẫn đứng tên lệnh.
    expect(await onHand(mat)).toBe(5);
    expect(await heldOf(pi)).toBe(5);
  });

  it('(6) bấm Kết thúc 2 lần cùng lúc: chỉ trừ một lần', async () => {
    const mat = await newSteel(15);
    const pi = await newOrder(mat, 10);
    const out = await raceWith(
      h.prisma,
      [rowLockSql('production_invoices', pi)],
      [() => close(pi), () => close(pi)],
    );
    expect(out.every((o) => o.waited && o.ok)).toBe(true);
    expect(await onHand(mat)).toBe(5);
    const lines = out.map((o) => (o.value as Awaited<ReturnType<typeof close>>).lines.length);
    expect(lines.sort()).toEqual([0, 1]);
  });

  it('(7) lệnh giữ 2 chiều dài cùng loại sắt, hàng chiều dài thứ hai đang về: cả hai xong, không khoá chéo', async () => {
    const mat = await newSteel(10);
    await receive(mat, 3, undefined, SHORT);
    const pi = await newOrder(mat, 10);
    await hold(pi, mat, 3, SHORT);
    const r = await interleave(
      (tx) => receive(mat, 5, tx),
      () => close(pi),
      (tx) =>
        reservations.creditPool(tx, {
          productionInvoiceId: pi,
          materialId: mat,
          warehouseId: ws.phoiWhId,
          qty: 5,
          stockLengthMm: LEN,
        }),
    );
    expect(r.lines.map((l) => [l.stockLengthMm, l.writtenOffQty])).toEqual([
      [SHORT, 3],
      [LEN, 10],
    ]);
    expect([await onHand(mat, SHORT), await onHand(mat)]).toEqual([0, 5]);
    expect(await heldOf(pi)).toBe(5);
  });

  it('(8) lệnh vừa đổi sang xưởng nhà: Kết thúc bị chặn, sắt và giữ chỗ còn nguyên', async () => {
    const mat = await newSteel(10);
    const pi = await newOrder(mat, 10);
    const error = await interleave(
      async (tx) => {
        await lockPisForIssue(tx, [pi]);
        await tx.productionInvoiceItem.updateMany({
          where: { productionInvoiceId: pi },
          data: { workshopId: w.ws.id },
        });
      },
      () =>
        close(pi).then(
          () => null,
          (e: unknown) => e,
        ),
    );
    expect(error).not.toBeNull();
    expect(msg(error)).toContain('không làm ở xưởng gia công ngoài');
    expect(await onHand(mat)).toBe(10);
    expect(await heldOf(pi)).toBe(10);
  });
});
