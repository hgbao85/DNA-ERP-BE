import { PurchaseProposalStatus, StockReservationRefType } from '../../src/generated/prisma/client';
import { DailyJobsService } from '../../src/modules/daily-jobs/daily-jobs.service';
import { MaterialsShortageService } from '../../src/modules/materials-shortage/materials-shortage.service';
import type { MaterialsShortageRow } from '../../src/modules/materials-shortage/materials-shortage.types';
import { LoiC, LenhRef, RecipeRef, vnNoon } from './loi-c.fixture';
import { P1Harness, P1World, createHarness } from './p1-kcs.fixture';

/**
 * Lỗi C phần 1 (07/12/2026) - "Thiếu theo ngày" + tin sáng có dòng tồn chung trên Postgres TEST thật (AC18, AC22-AC26).
 * Dựng bằng Prisma: công thức đã bật, lệnh đã duyệt có mốc PHOI_START, tồn, dòng mua; rồi gọi MaterialsShortageService.get(horizon, now)
 * với `now` cố định. Ngày cần của tồn chung = PHOI_START + 1 (ngày bắt đầu Hàn). Hao hụt 1 % hằng số.
 *
 * Số AC22: xưởng X, tồn chốt 5; L1 30 kg (PHOI_START 10/12 -> Hàn 11/12), L2 20 kg (PHOI_START 14/12 -> Hàn 15/12);
 * sắt phi tồn 10, không hàng về -> dòng chốt: tồn 5, cầu 50; dòng sắt phi: cầu 25,25 (11/12) + 20,2 (15/12), thiếu 35,45 từ 11/12.
 */
describe('Lỗi C - Thiếu theo ngày + tin sáng, tồn chung (integration, real Postgres)', () => {
  let h: P1Harness;
  let w: P1World;
  let L: LoiC;
  let shortage: MaterialsShortageService;
  const tag = `lct-${Date.now()}`;
  /** 01/12/2026 10:00 giờ VN */
  const NOW = new Date('2026-12-01T03:00:00Z');
  /** 10/12/2026 10:00 giờ VN - sau hạn nhập 09/12 */
  const NOW_LATE = new Date('2026-12-10T03:00:00Z');

  beforeAll(async () => {
    h = await createHarness({ realEmit: true });
    w = new P1World(h, tag);
    await w.init();
    L = new LoiC(h, w, tag);
    await L.init();
    shortage = h.moduleRef.get(MaterialsShortageService, { strict: false });
  }, 120_000);

  afterAll(async () => {
    if (!h) return;
    if (L) await L.cleanup();
    await h.close();
  }, 120_000);

  const rowsOf = async (materialId: bigint, now: Date = NOW) => {
    const resp = await shortage.get(30, now);
    const mine = resp.rows.filter((r) => r.materialId === materialId.toString());
    return { resp, rows: mine };
  };
  const pool = (rows: MaterialsShortageRow[], p: MaterialsShortageRow['pool']) =>
    rows.find((r) => r.pool === p);

  /** Dựng đúng số AC22 (+ `withOrdered36`: dòng tồn chung 36 kg ĐÃ ĐẶT, hạn nhập 09/12 theo SKU của L2). */
  const setupAc22 = async (
    t: string,
    o: { withOrdered36?: boolean } = {},
  ): Promise<{ rc: RecipeRef; l1: LenhRef; l2: LenhRef }> => {
    const rc = await L.mkRecipe(t, { ppb: 1 });
    await L.stock(rc.outputId, L.wsX.phoiWhId, 5);
    await L.stock(rc.inputId, L.wsX.phoiWhId, 10);
    const l1 = await L.mkLenh({
      recipes: [{ outputId: rc.outputId, qtyPerPiece: 1 }],
      qty: 30,
      phoiStart: vnNoon('2026-12-10'),
    });
    const l2 = await L.mkLenh({
      recipes: [{ outputId: rc.outputId, qtyPerPiece: 1 }],
      qty: 20,
      phoiStart: vnNoon('2026-12-14'),
      materialDeadline: vnNoon('2026-12-09'),
    });
    if (o.withOrdered36) {
      const proposal = await h.prisma.purchaseProposal.create({
        data: {
          productionInvoiceId: l2.piId,
          sourceType: 'MATERIAL_YIELD_RECIPE',
          warehouseCode: L.wsX.phoiWhCode,
          status: PurchaseProposalStatus.PURCHASING,
        },
      });
      await h.prisma.purchaseProposalItem.create({
        data: {
          proposalId: proposal.id,
          materialId: rc.inputId,
          buyQty: 36,
          orderQty: 36,
          requiredQty: 36,
          status: PurchaseProposalStatus.PURCHASING,
          sharedPool: true,
        },
      });
    }
    return { rc, l1, l2 };
  };

  it('AC22: dòng "Chốt · tồn chung · xưởng X": tồn 5, cầu 50, L1 thiếu từ 11/12, L2 từ 15/12; đơn vị cái / kg theo vật tư', async () => {
    const { rc, l1, l2 } = await setupAc22('T22A');

    const { rows } = await rowsOf(rc.outputId);

    const ra = pool(rows, 'TON_CHUNG_RA');
    expect(ra).toBeDefined();
    expect(rows).toHaveLength(1);
    expect({
      warehouseName: ra?.warehouseName,
      negativeStock: ra?.negativeStock,
      onHand: ra?.onHand,
      demandInHorizon: ra?.demandInHorizon,
      firstShortDay: ra?.firstShortDay,
      shortQty: ra?.shortQty,
    }).toEqual({
      warehouseName: L.wsX.name,
      negativeStock: false,
      onHand: 5,
      demandInHorizon: 50,
      firstShortDay: '2026-12-11',
      shortQty: 45,
    });
    expect(ra?.lenhs.map((l) => [l.piId, l.needDay, l.shortQty])).toEqual([
      [l1.piId.toString(), '2026-12-11', 25],
      [l2.piId.toString(), '2026-12-15', 20],
    ]);
  });

  it('AC22: dòng "Sắt phi 6 · xưởng X": cầu 25,25 (11/12) + 20,2 (15/12), cung 10, thiếu 35,45 từ 11/12', async () => {
    const { rc, l1, l2 } = await setupAc22('T22B');

    const { rows } = await rowsOf(rc.inputId);

    const vao = pool(rows, 'TON_CHUNG_VAO');
    expect(vao).toBeDefined();
    expect({
      soDong: rows.length,
      warehouseName: vao?.warehouseName,
      onHand: vao?.onHand,
      firstShortDay: vao?.firstShortDay,
    }).toEqual({ soDong: 1, warehouseName: L.wsX.name, onHand: 10, firstShortDay: '2026-12-11' });
    expect(vao?.demandInHorizon).toBeCloseTo(45.45, 3);
    expect(vao?.shortQty).toBeCloseTo(35.45, 3);
    expect(vao?.lenhs.map((l) => [l.piId, l.needDay])).toEqual([
      [l1.piId.toString(), '2026-12-11'],
      [l2.piId.toString(), '2026-12-15'],
    ]);
    expect(vao?.lenhs[0]?.needQty).toBeCloseTo(25.25, 3);
    expect(vao?.lenhs[1]?.needQty).toBeCloseTo(20.2, 3);
  });

  it('AC23: 36 kg tồn chung ĐÃ ĐẶT, hạn nhập 09/12 chưa tới -> sắt phi không thiếu; dòng tồn chung không thành nhu cầu theo lệnh của L2', async () => {
    const { rc } = await setupAc22('T23A', { withOrdered36: true });

    const { rows } = await rowsOf(rc.inputId, NOW);

    expect(rows.map((r) => r.pool)).toEqual(['TON_CHUNG_VAO']);
    expect({ shortQty: rows[0]?.shortQty, firstShortDay: rows[0]?.firstShortDay }).toEqual({
      shortQty: 0,
      firstShortDay: null,
    });
    expect(rows[0]?.incomingOrdered).toBe(36);
  });

  it('AC23: tới / quá hạn nhập 09/12 mà chưa nhập -> không tính là sẽ về, báo thiếu như AC22 (36 kg quá hạn ghi riêng)', async () => {
    const { rc } = await setupAc22('T23B', { withOrdered36: true });

    const { rows } = await rowsOf(rc.inputId, NOW_LATE);

    const vao = pool(rows, 'TON_CHUNG_VAO');
    expect(vao).toBeDefined();
    expect(vao?.shortQty).toBeCloseTo(35.45, 3);
    expect(vao?.firstShortDay).toBe('2026-12-11');
    expect(vao?.overdueOrdered).toBe(36);
  });

  it('AC24: la tấm của xưởng X có giữ chỗ pat kiểu (i) của lệnh A + nhu cầu pat tồn chung của lệnh B -> 1 dòng gộp, lenhs có cả A và B', async () => {
    const rc = await L.mkRecipe('T24', { ppb: 90, inUnit: 'tam', outUnit: 'cai' });
    await L.stock(rc.inputId, L.wsX.phoiWhId, 20);
    const a = await L.mkLenh({
      recipes: [],
      legacyYield: [{ materialId: rc.inputId, piecesPerBar: 10, qtyPerPiece: 1 }],
      qty: 30,
      phoiStart: vnNoon('2026-12-10'),
    });
    await h.prisma.stockReservation.create({
      data: {
        warehouseId: L.wsX.phoiWhId,
        materialId: rc.inputId,
        productionInvoiceId: a.piId,
        quantity: 30,
        refType: StockReservationRefType.PRODUCTION_INVOICE,
        refId: a.piId.toString(),
        idempotencyKey: `${tag}-t24-giu`,
        stockLengthMm: 0,
        spec: '',
      },
    });
    const b = await L.mkLenh({
      recipes: [{ outputId: rc.outputId, qtyPerPiece: 1 }],
      qty: 90,
      phoiStart: vnNoon('2026-12-10'),
    });

    const { rows } = await rowsOf(rc.inputId);

    expect(rows).toHaveLength(1);
    expect(rows[0]?.pool).toBe('TON_CHUNG_VAO');
    expect(rows[0]?.warehouseName).toBe(L.wsX.name);
    expect(rows[0]?.lenhs.map((l) => l.piId).sort()).toEqual(
      [a.piId.toString(), b.piId.toString()].sort(),
    );
    // cầu = 30 (giữ chỗ pat kiểu i) + 90 / 90 x 1,01 (pat tồn chung) = 31,01; tồn 20 -> thiếu 11,01
    expect(rows[0]?.demandInHorizon).toBeCloseTo(31.01, 3);
    expect(rows[0]?.shortQty).toBeCloseTo(11.01, 3);
  });

  it('AC25: lệnh không PHOI_START / FRAME_HAN / hạn PI -> không vào dòng thời gian; PHOI_START trống nhưng có FRAME_HAN -> ngày cần = FRAME_HAN', async () => {
    const noDay = await L.mkRecipe('T25A', { ppb: 1 });
    await L.mkLenh({ recipes: [{ outputId: noDay.outputId, qtyPerPiece: 1 }], qty: 10 });
    const withFrame = await L.mkRecipe('T25B', { ppb: 1 });
    await L.mkLenh({
      recipes: [{ outputId: withFrame.outputId, qtyPerPiece: 1 }],
      qty: 10,
      frameHan: vnNoon('2026-12-12'),
    });

    const none = await rowsOf(noDay.outputId);
    const frame = await rowsOf(withFrame.outputId);

    expect(none.rows).toHaveLength(0);
    expect(none.resp.notes.some((n) => n.includes('chưa có ngày'))).toBe(true);
    const ra = pool(frame.rows, 'TON_CHUNG_RA');
    expect(ra?.lenhs.map((l) => l.needDay)).toEqual(['2026-12-12']);
    expect(ra?.firstShortDay).toBe('2026-12-12');
  });

  it('AC18: tồn pat ÂM (-70) -> dòng pat negativeStock = true, onHand -70', async () => {
    const rc = await L.mkRecipe('T18', { ppb: 90, inUnit: 'tam', outUnit: 'cai' });
    await L.stock(rc.outputId, L.wsX.phoiWhId, -70);
    await L.mkLenh({
      recipes: [{ outputId: rc.outputId, qtyPerPiece: 1 }],
      qty: 100,
      phoiStart: vnNoon('2026-12-10'),
    });

    const { rows } = await rowsOf(rc.outputId);

    const ra = pool(rows, 'TON_CHUNG_RA');
    expect({ negativeStock: ra?.negativeStock, onHand: ra?.onHand }).toEqual({
      negativeStock: true,
      onHand: -70,
    });
  });

  it('2 xưởng không lẫn số: X (tồn 5) và Y (tồn 0) mỗi xưởng 1 dòng chốt riêng, tên xưởng đúng', async () => {
    const rc = await L.mkRecipe('T2X', { ppb: 1 });
    await L.stock(rc.outputId, L.wsX.phoiWhId, 5);
    await L.mkLenh({
      recipes: [{ outputId: rc.outputId, qtyPerPiece: 1 }],
      qty: 20,
      phoiStart: vnNoon('2026-12-10'),
    });
    await L.mkLenh({
      recipes: [{ outputId: rc.outputId, qtyPerPiece: 1 }],
      qty: 20,
      workshopId: L.wsY.id,
      phoiStart: vnNoon('2026-12-10'),
    });

    const { rows } = await rowsOf(rc.outputId);

    expect(
      rows
        .map((r) => [r.pool, r.warehouseName, r.onHand, r.demandInHorizon])
        .sort((a, b) => String(a[1]).localeCompare(String(b[1]))),
    ).toEqual(
      [
        ['TON_CHUNG_RA', L.wsX.name, 5, 20],
        ['TON_CHUNG_RA', L.wsY.name, 0, 20],
      ].sort((a, b) => String(a[1]).localeCompare(String(b[1]))),
    );
  });

  it('AC26: tin sáng (DailyJobsService.shortageDigest) có câu cho dòng chốt và dòng sắt phi, câu có tên xưởng; không thêm loại tin', async () => {
    const { rc } = await setupAc22('T26');
    const resp = await shortage.get(30, NOW);

    // Tin sáng cắt còn tối đa MAX_LINES câu; các ca khác trong file để lại dòng thiếu -> chỉ đưa vào dòng của ca này.
    const mine = new Set([rc.outputId.toString(), rc.inputId.toString()]);
    const digest = DailyJobsService.shortageDigest({
      ...resp,
      rows: resp.rows.filter((r) => mine.has(r.materialId)),
    });

    expect(digest).not.toBeNull();
    const text = JSON.stringify(digest?.lines ?? '');
    expect(text).toContain(rc.outputName);
    expect(text).toContain(rc.inputName);
    expect(text).toContain(L.wsX.name);
    expect(Object.keys(digest ?? {}).sort()).toEqual(
      ['horizonDays', 'lines', 'overdueOrderedCount', 'shortCount'].sort(),
    );
  });
});
