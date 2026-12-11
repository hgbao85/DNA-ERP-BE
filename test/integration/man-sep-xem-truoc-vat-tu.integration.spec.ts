import { ConflictException, NotFoundException } from '@nestjs/common';
import {
  AccessoryItemKind,
  BomOptionKind,
  BomRevisionStatus,
  CuttingProposalStatus,
  MaterialDetailKind,
} from '../../src/generated/prisma/client';
import { ApprovalPreviewResponse } from '../../src/modules/production-invoices/dto/approval-preview-response.dto';
import { WaitingLenh, ManSepCtx, createManSepCtx } from './man-sep.fixture';
import { lockSql, msg, raceWith, rowLockSql } from './p1-kcs.fixture';

/**
 * Gói màn Sếp việc 1 (AC-1.1 - 1.4, 1.11, 1.13, 1.14, AC-1.2 PARITY) trên Postgres TEST thật: số "Mua thêm" của xem trước phải BẰNG
 * số dòng mua thật sau khi Giám đốc duyệt (service thật approveItem / approveBatch; bộ giải thay bằng "xong ngay" + chạy onComplete),
 * đủ 3 nguồn TIEU_HAO / VAT_TU_TP / TON_CHUNG. Xem trước không ghi gì, không chờ khoá.
 */
describe('Gói màn Sếp - xem trước vật tư ngoài sắt (integration, real Postgres)', () => {
  let m: ManSepCtx;
  let bossId: string;
  let ws: bigint;
  let whId: bigint;
  const tag = `mst-${Date.now()}`;
  /** Bản định mức đã thêm lựa chọn dây / dòng nệm + phương án cắt dựng thẳng: xoá trước khi fixture dọn. */
  const touchedRevisionIds: bigint[] = [];
  const touchedPiIds: bigint[] = [];

  beforeAll(async () => {
    m = await createManSepCtx(tag, { realEmit: false });
    bossId = m.c.ids.boss;
    ws = m.L.wsX.id;
    whId = m.L.wsX.phoiWhId;
  }, 180_000);

  afterAll(async () => {
    if (!m) return;
    const p = m.c.prisma;
    await p.cuttingProposal.deleteMany({ where: { productionInvoiceId: { in: touchedPiIds } } });
    await p.bomRevision.updateMany({
      where: { id: { in: touchedRevisionIds } },
      data: { status: BomRevisionStatus.DRAFT },
    });
    await p.bomOption.deleteMany({ where: { bomRevisionId: { in: touchedRevisionIds } } });
    await p.bomAccessoryItem.deleteMany({ where: { bomRevisionId: { in: touchedRevisionIds } } });
    await m.cleanup();
  }, 180_000);

  /** Sửa định mức của bản ACTIVE: trả về DRAFT, chạy `fn`, rồi bật ACTIVE lại (bản ACTIVE bị khoá sửa dòng con). */
  const withDraft = async (revisionIds: bigint[], fn: () => Promise<void>) => {
    touchedRevisionIds.push(...revisionIds);
    const p = m.c.prisma;
    await p.bomRevision.updateMany({
      where: { id: { in: revisionIds } },
      data: { status: BomRevisionStatus.DRAFT },
    });
    try {
      await fn();
    } finally {
      await p.bomRevision.updateMany({
        where: { id: { in: revisionIds } },
        data: { status: BomRevisionStatus.ACTIVE },
      });
    }
  };

  const preview = (l: WaitingLenh): Promise<ApprovalPreviewResponse> =>
    m.pis.getApprovalPreview(l.piId);

  /** Số mua thật (dòng theo lệnh, không phải tồn chung) của 1 vật tư trong lệnh. */
  const actualBuy = async (l: WaitingLenh, materialId: bigint): Promise<number> =>
    (await m.L.itemsOf(materialId))
      .filter((i) => !i.sharedPool && i.proposal.productionInvoiceId === l.piId)
      .reduce((s, i) => s + i.buyQty.toNumber(), 0);

  const counts = async (materialIds: bigint[], l: WaitingLenh) => {
    const p = m.c.prisma;
    return {
      reservations: await p.stockReservation.count({ where: { materialId: { in: materialIds } } }),
      proposalItems: await p.purchaseProposalItem.count({
        where: { materialId: { in: materialIds } },
      }),
      proposals: await p.purchaseProposal.count({ where: { productionInvoiceId: l.piId } }),
      orders: await p.productionOrder.count({
        where: { productionInvoiceItem: { productionInvoiceId: l.piId } },
      }),
    };
  };

  // -------------------------------------------------------------------------------------------
  it('AC-1.1: dây cần 40 m, hao mua 5 %, khả dụng 10 m -> đúng 1 dòng: Cần 40, Có thể dùng 10, Mua thêm 32; số ước tính', async () => {
    const wire = await m.mkMaterial('D11', 'm', { wastePct: 5 });
    await m.L.stock(wire.id, whId, 10);
    const l = await m.mkLenh({
      workshopId: ws,
      skus: [{ qty: 40, consumables: [{ materialId: wire.id, qtyPerPiece: 1 }] }],
    });

    const r = await preview(l);

    expect(r.nonSteel.errors).toEqual([]);
    expect(r.nonSteel.rows).toHaveLength(1);
    expect(r.nonSteel.rows[0]).toMatchObject({
      materialCode: wire.code,
      unit: 'm',
      source: 'TIEU_HAO',
      needQty: 40,
      availableQty: 10,
      buyQty: 32,
      estimate: true,
      skuCodes: l.skuCodes,
    });
    expect(r.nonSteel.allEnough).toBe(false);
    expect(r.displayCode).toBe(l.code);
    expect(Number.isNaN(new Date(r.computedAt).getTime())).toBe(false);
  });

  it('AC-1.2 PARITY (1 lệnh, đủ 3 nguồn): "Mua thêm" của xem trước = dòng mua thật sau khi Giám đốc duyệt (TIEU_HAO, VAT_TU_TP kiểu cũ + công thức theo lệnh, chênh lệch dòng gộp TON_CHUNG)', async () => {
    const wire = await m.mkMaterial('PW', 'm', { wastePct: 5 });
    await m.L.stock(wire.id, whId, 10);
    const plate = await m.mkMaterial('PP', 'cay');
    await m.L.stock(plate.id, whId, 1);
    const own = await m.L.mkRecipe('PO', { ppb: 5, since: null });
    await m.L.stock(own.inputId, whId, 3);
    const shared = await m.L.mkRecipe('PS', { ppb: 4 });
    await m.L.stock(shared.outputId, whId, 5);
    await m.L.stock(shared.inputId, whId, 2);
    const l = await m.mkLenh({
      workshopId: ws,
      skus: [
        {
          qty: 40,
          consumables: [{ materialId: wire.id, qtyPerPiece: 1 }],
          legacyYield: [{ materialId: plate.id, piecesPerBar: 10, qtyPerPiece: 1 }],
          recipeOutputs: [
            { outputId: own.outputId, qtyPerPiece: 1, includeInWeaving: true },
            { outputId: shared.outputId, qtyPerPiece: 1 },
          ],
        },
      ],
    });
    const allMaterials = [
      wire.id,
      plate.id,
      own.inputId,
      own.outputId,
      shared.inputId,
      shared.outputId,
    ];
    const sharedBefore = await m.L.openSharedTotal(shared.inputId);
    const before = await counts(allMaterials, l);

    const r = await preview(l);
    const afterPreview = await counts(allMaterials, l);
    const byMat = new Map(r.nonSteel.rows.map((x) => [x.materialId, x]));
    expect(r.nonSteel.errors).toEqual([]);
    expect(byMat.get(wire.id.toString())).toMatchObject({ source: 'TIEU_HAO', buyQty: 32 });
    expect(byMat.get(plate.id.toString())?.source).toBe('VAT_TU_TP');
    expect(byMat.get(own.inputId.toString())?.source).toBe('VAT_TU_TP');
    expect(byMat.get(shared.inputId.toString())?.source).toBe('TON_CHUNG');
    const snap = new Map(r.nonSteel.rows.map((x) => [x.materialId, x.buyQty]));
    // Không so 0 = 0: mỗi nguồn phải có số mua thật > 0 thì phép so mới có nghĩa.
    for (const mat of [plate.id, own.inputId, shared.inputId]) {
      expect(snap.get(mat.toString())).toBeGreaterThan(0);
    }

    // Xem trước KHÔNG ghi gì (AC-1.14, ca biên c): đếm giữ chỗ / dòng mua / đề xuất / lệnh trước = sau.
    expect(afterPreview).toEqual(before);

    await m.approve(l, bossId);

    const sharedDelta = (await m.L.openSharedTotal(shared.inputId)) - sharedBefore;
    const actual = {
      wire: await actualBuy(l, wire.id),
      plate: await actualBuy(l, plate.id),
      own: await actualBuy(l, own.inputId),
      shared: sharedDelta,
    };
    expect(actual).toEqual({
      wire: snap.get(wire.id.toString()) ?? 0,
      plate: snap.get(plate.id.toString()) ?? 0,
      own: snap.get(own.inputId.toString()) ?? 0,
      shared: snap.get(shared.inputId.toString()) ?? 0,
    });
    // Mọi dòng mua thật (> 0) của lệnh đều có trong xem trước: không có nguồn bị bỏ sót.
    for (const mat of [wire.id, plate.id, own.inputId]) {
      const real = await actualBuy(l, mat);
      if (real > 0) expect(snap.get(mat.toString())).toBe(real);
    }
  });

  it('AC-1.2 PARITY (đợt gộp 2 SKU cùng vật tư): nhu cầu cộng đúng 1 dòng, bằng dòng mua thật sau approveBatch', async () => {
    const wire = await m.mkMaterial('GW', 'm', { wastePct: 5 });
    await m.L.stock(wire.id, whId, 20);
    const shared = await m.L.mkRecipe('GS', { ppb: 4 });
    await m.L.stock(shared.inputId, whId, 1);
    const l = await m.mkLenh({
      workshopId: ws,
      merged: true,
      skus: [
        {
          qty: 30,
          consumables: [{ materialId: wire.id, qtyPerPiece: 1 }],
          recipeOutputs: [{ outputId: shared.outputId, qtyPerPiece: 1 }],
        },
        {
          qty: 25,
          consumables: [{ materialId: wire.id, qtyPerPiece: 2 }],
          recipeOutputs: [{ outputId: shared.outputId, qtyPerPiece: 1 }],
        },
      ],
    });
    const sharedBefore = await m.L.openSharedTotal(shared.inputId);

    const r = await preview(l);

    // 30 x 1 + 25 x 2 = 80 m dây: một dòng, cả 2 SKU góp.
    const wireRows = r.nonSteel.rows.filter((x) => x.materialId === wire.id.toString());
    expect(wireRows).toHaveLength(1);
    expect(wireRows[0]).toMatchObject({ needQty: 80, availableQty: 20, source: 'TIEU_HAO' });
    expect([...wireRows[0].skuCodes].sort()).toEqual([...l.skuCodes].sort());
    const sharedRow = r.nonSteel.rows.find((x) => x.materialId === shared.inputId.toString());

    await m.approve(l, bossId);

    expect(await actualBuy(l, wire.id)).toBe(wireRows[0].buyQty);
    expect((await m.L.openSharedTotal(shared.inputId)) - sharedBefore).toBe(sharedRow?.buyQty ?? 0);
  });

  it('AC-1.2 + AC-1.11: ca tồn chung có sẵn dòng gộp của lệnh khác - xem trước so CHÊNH LỆCH dòng gộp (không phải "dòng của lệnh")', async () => {
    const shared = await m.L.mkRecipe('GC', { ppb: 5 });
    await m.L.stock(shared.inputId, whId, 2);
    const first = await m.mkLenh({
      workshopId: ws,
      skus: [{ qty: 30, recipeOutputs: [{ outputId: shared.outputId, qtyPerPiece: 1 }] }],
    });
    await m.approve(first, bossId);
    const afterFirst = await m.L.openSharedTotal(shared.inputId);
    expect(afterFirst).toBeGreaterThan(0);
    const second = await m.mkLenh({
      workshopId: ws,
      skus: [{ qty: 20, recipeOutputs: [{ outputId: shared.outputId, qtyPerPiece: 1 }] }],
    });

    const r = await preview(second);
    const row = r.nonSteel.rows.find((x) => x.materialId === shared.inputId.toString());
    await m.approve(second, bossId);

    expect(row?.source).toBe('TON_CHUNG');
    expect((await m.L.openSharedTotal(shared.inputId)) - afterFirst).toBe(row?.buyQty);
  });

  it('AC-1.3: mọi vật tư ngoài sắt đủ tồn -> rows rỗng, errors rỗng, allEnough', async () => {
    const wire = await m.mkMaterial('EN', 'm', { wastePct: 0 });
    await m.L.stock(wire.id, whId, 500);
    const l = await m.mkLenh({
      workshopId: ws,
      skus: [{ qty: 10, consumables: [{ materialId: wire.id, qtyPerPiece: 1 }] }],
    });

    const r = await preview(l);

    expect(r.nonSteel).toEqual({ rows: [], errors: [], allEnough: true });
  });

  it('AC-1.4: 1 vật tư chưa gắn kho -> dòng lỗi tiếng Việt theo nguồn + mã vật tư, các nguồn khác vẫn có dòng, không ném lỗi', async () => {
    const noWh = await m.mkMaterial('NW', 'm', { warehouseId: null });
    const plate = await m.mkMaterial('NP', 'cay');
    const l = await m.mkLenh({
      workshopId: ws,
      skus: [
        {
          qty: 20,
          consumables: [{ materialId: noWh.id, qtyPerPiece: 1 }],
          legacyYield: [{ materialId: plate.id, piecesPerBar: 10, qtyPerPiece: 1 }],
        },
      ],
    });

    const r = await preview(l);

    expect(r.nonSteel.errors.length).toBeGreaterThanOrEqual(1);
    const err = r.nonSteel.errors.find((e) => e.message.includes(noWh.code));
    expect(err?.message).toMatch(/chưa được cấu hình Kho/);
    expect(err?.source).toBe('TIEU_HAO');
    expect(r.nonSteel.rows.some((x) => x.materialId === plate.id.toString())).toBe(true);
    expect(r.nonSteel.allEnough).toBe(false);
  });

  it('AC-1.11: SKU không có dòng định mức ngoài sắt -> câu riêng theo mã SKU (không ghi "đủ"); SKU còn lại vẫn có dòng', async () => {
    const wire = await m.mkMaterial('NS', 'm', { wastePct: 0 });
    const l = await m.mkLenh({
      workshopId: ws,
      skus: [{ qty: 10, consumables: [{ materialId: wire.id, qtyPerPiece: 1 }] }, { qty: 10 }],
    });

    const r = await preview(l);

    expect(r.nonSteel.rows.map((x) => x.materialId)).toContain(wire.id.toString());
    const bare = r.nonSteel.errors.find((e) => e.skuCode === l.skuCodes[1]);
    expect(bare?.message).toBe(`SKU ${l.skuCodes[1]} chưa có định mức vật tư ngoài sắt`);
    expect(r.nonSteel.allEnough).toBe(false);
  });

  it('AC-1.13: 2 lệnh cùng chờ, cùng dây: mỗi lệnh tính riêng và dòng nêu mã lệnh kia ở otherPendingLenhCodes', async () => {
    const wire = await m.mkMaterial('TW', 'm', { wastePct: 0 });
    await m.L.stock(wire.id, whId, 10);
    const a = await m.mkLenh({
      workshopId: ws,
      skus: [{ qty: 40, consumables: [{ materialId: wire.id, qtyPerPiece: 1 }] }],
    });
    const b = await m.mkLenh({
      workshopId: ws,
      skus: [{ qty: 40, consumables: [{ materialId: wire.id, qtyPerPiece: 1 }] }],
    });
    const ra = await preview(a);
    const rb = await preview(b);
    expect(ra.nonSteel.rows[0]).toMatchObject({ buyQty: 30, otherPendingLenhCodes: [b.code] });
    expect(rb.nonSteel.rows[0]).toMatchObject({ buyQty: 30, otherPendingLenhCodes: [a.code] });
  });

  it('AC-1.14: xem trước không chờ khoá - giữ khoá `purchase-proposal-merge:<lệnh>` + khoá dòng tồn kho ở kết nối khác, lời gọi vẫn xong trước khi nhả', async () => {
    const wire = await m.mkMaterial('LK', 'm', { wastePct: 5 });
    await m.L.stock(wire.id, whId, 10);
    const l = await m.mkLenh({
      workshopId: ws,
      skus: [{ qty: 40, consumables: [{ materialId: wire.id, qtyPerPiece: 1 }] }],
    });
    const quant = await m.c.prisma.stockQuant.findFirstOrThrow({
      where: { materialId: wire.id, warehouseId: whId },
    });
    const base = await counts([wire.id], l);

    const out = await raceWith(
      m.c.prisma,
      [lockSql(`purchase-proposal-merge:${l.piId}`), rowLockSql('stock_quant', quant.id)],
      [() => preview(l)],
      { minWaiting: 0 },
    );

    expect(out[0].ok).toBe(true);
    expect(out[0].doneBeforeRelease).toBe(true);
    expect((out[0].value as ApprovalPreviewResponse).nonSteel.rows[0].buyQty).toBe(32);
    expect(await counts([wire.id], l)).toEqual(base);
  });

  it('AC-1.10 (service): lệnh đã duyệt hết -> 409 đúng câu có mã lệnh; id không có -> 404 "Không tìm thấy lệnh sản xuất"', async () => {
    const wire = await m.mkMaterial('E9', 'm', { wastePct: 0 });
    await m.L.stock(wire.id, whId, 100);
    const l = await m.mkLenh({
      workshopId: ws,
      skus: [{ qty: 5, consumables: [{ materialId: wire.id, qtyPerPiece: 1 }] }],
    });
    await m.approve(l, bossId);

    const done = await preview(l).then(
      () => null,
      (e: unknown) => e,
    );
    const gone = await m.pis.getApprovalPreview(9_000_000_000_000n).then(
      () => null,
      (e: unknown) => e,
    );

    expect(done).toBeInstanceOf(ConflictException);
    expect(msg(done)).toBe(`Lệnh ${l.code} không còn chờ Giám đốc duyệt`);
    expect(gone).toBeInstanceOf(NotFoundException);
    expect(msg(gone)).toBe('Không tìm thấy lệnh sản xuất');
  });

  it('AC-1.5: phản hồi không có khoá giá / tiền / nhà cung cấp ở bất kỳ tầng nào', async () => {
    const wire = await m.mkMaterial('NG', 'm', { wastePct: 5 });
    await m.L.stock(wire.id, whId, 10);
    const l = await m.mkLenh({
      workshopId: ws,
      skus: [{ qty: 40, consumables: [{ materialId: wire.id, qtyPerPiece: 1 }] }],
    });

    const r = await preview(l);

    const keys: string[] = [];
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') {
        for (const [k, x] of Object.entries(v)) {
          keys.push(k);
          walk(x);
        }
      }
    };
    walk(r);
    expect(keys.filter((k) => /price|amount|cost|supplier|ncc|total|gia|tien/i.test(k))).toEqual(
      [],
    );
  });

  it('AC-1.2 (a): SKU1 đã duyệt có dòng mua ĐÃ KÝ chưa về + SKU2 chờ -> xem trước = phần MUA MỚI tạo thêm sau khi duyệt SKU2', async () => {
    const wire = await m.mkMaterial('SG', 'm', { wastePct: 0 });
    await m.L.stock(wire.id, whId, 10);
    const l = await m.mkLenh({
      workshopId: ws,
      skus: [
        { qty: 40, consumables: [{ materialId: wire.id, qtyPerPiece: 1 }] },
        { qty: 20, consumables: [{ materialId: wire.id, qtyPerPiece: 1 }] },
      ],
    });
    await m.pis.approveItem(l.piId.toString(), l.itemIds[0].toString(), bossId);
    const orders = await m.c.prisma.productionOrder.findMany({
      where: { productionInvoiceItem: { productionInvoiceId: l.piId } },
      select: { id: true },
    });
    for (const o of orders) m.c.w.ids.orders.push(o.id);
    expect(await actualBuy(l, wire.id)).toBe(30);
    await m.L.signAll(wire.id);
    const signedTotal = await actualBuy(l, wire.id);

    const r = await preview(l);
    const row = r.nonSteel.rows.find((x) => x.materialId === wire.id.toString());
    await m.pis.approveItem(l.piId.toString(), l.itemIds[1].toString(), bossId);

    expect(row?.buyQty).toBeGreaterThan(0);
    expect((await actualBuy(l, wire.id)) - signedTotal).toBe(row?.buyQty);
  });

  it('AC-1.2 (b): 1 vật tư dùng ở 2 nguồn (theo mảnh + đầu vào tồn chung) -> tổng xem trước = tổng mua thật (dòng theo lệnh + chênh dòng gộp)', async () => {
    const shared = await m.L.mkRecipe('X2', { ppb: 4 });
    await m.L.stock(shared.inputId, whId, 5);
    const l = await m.mkLenh({
      workshopId: ws,
      skus: [
        {
          qty: 40,
          consumables: [{ materialId: shared.inputId, qtyPerPiece: 1 }],
          recipeOutputs: [{ outputId: shared.outputId, qtyPerPiece: 1 }],
        },
      ],
    });
    const sharedBefore = await m.L.openSharedTotal(shared.inputId);

    const r = await preview(l);
    const rows = r.nonSteel.rows.filter((x) => x.materialId === shared.inputId.toString());
    const previewTotal = rows.reduce((t, x) => t + x.buyQty, 0);
    await m.approve(l, bossId);

    const actual =
      (await actualBuy(l, shared.inputId)) +
      ((await m.L.openSharedTotal(shared.inputId)) - sharedBefore);
    expect(rows.map((x) => x.source).sort()).toEqual(['TIEU_HAO', 'TON_CHUNG']);
    expect(actual).toBe(previewTotal);
  });

  it('AC-1.14 (đo thời gian): lệnh 10 SKU, mỗi SKU 3 vật tư -> 1 lần xem trước (không cache) <= 3 s', async () => {
    const mats: bigint[] = [];
    for (let i = 0; i < 6; i += 1) {
      const mt = await m.mkMaterial('TM' + i, 'm', { wastePct: 5 });
      await m.L.stock(mt.id, whId, 7);
      mats.push(mt.id);
    }
    const l = await m.mkLenh({
      workshopId: ws,
      skus: Array.from({ length: 10 }, (_, i) => ({
        qty: 20 + i,
        consumables: [0, 1, 2].map((k) => ({ materialId: mats[(i + k) % 6], qtyPerPiece: 1 + k })),
      })),
    });
    const t0 = Date.now();
    const r = await preview(l);
    const ms = Date.now() - t0;
    process.stdout.write(
      'DO-THOI-GIAN xem-truoc 10 SKU: ' +
        ms +
        ' ms, rows=' +
        r.nonSteel.rows.length +
        String.fromCharCode(10),
    );
    expect(r.nonSteel.rows.length).toBeGreaterThan(0);
    expect(ms).toBeLessThanOrEqual(3000);
  });

  // -------------------------------------------------------------------------------------------
  it('AC-1.12 (dây): SKU có 2 loại dây trong định mức, dòng lệnh chọn loại 1 -> khối 1 chỉ có loại 1; lệnh khác chọn loại 2 -> chỉ loại 2; số khớp dòng mua thật sau duyệt (loại không chọn không có dòng mua)', async () => {
    const w1 = await m.mkMaterial('W1', 'm', { wastePct: 0 });
    const w2 = await m.mkMaterial('W2', 'm', { wastePct: 0 });
    const mk = async (choice: bigint) => {
      const l = await m.mkLenh({
        workshopId: ws,
        skus: [
          {
            qty: 10,
            consumables: [
              { materialId: w1.id, qtyPerPiece: 1 },
              { materialId: w2.id, qtyPerPiece: 2 },
            ],
          },
        ],
      });
      await withDraft(l.revisionIds, async () => {
        for (const mid of [w1.id, w2.id]) {
          await m.c.prisma.bomOption.create({
            data: { bomRevisionId: l.revisionIds[0], kind: BomOptionKind.WIRE, materialId: mid },
          });
        }
      });
      await m.c.prisma.productionInvoiceItem.update({
        where: { id: l.itemIds[0] },
        data: { wireMaterialId: choice },
      });
      return l;
    };
    const l1 = await mk(w1.id);
    const l2 = await mk(w2.id);

    const r1 = await preview(l1);
    const r2 = await preview(l2);

    expect(r1.nonSteel.rows.map((x) => [x.materialId, x.buyQty])).toEqual([[w1.id.toString(), 10]]);
    expect(r2.nonSteel.rows.map((x) => [x.materialId, x.buyQty])).toEqual([[w2.id.toString(), 20]]);
    await m.approve(l1, bossId);
    expect(await actualBuy(l1, w1.id)).toBe(10);
    expect(await actualBuy(l1, w2.id)).toBe(0);
  });

  it('AC-1.12 (nệm 2 quy cách): cùng 1 nệm, SKU có 2 quy cách -> khối 1 có 2 dòng riêng (khoá = vật tư + quy cách), mỗi dòng bằng dòng mua cùng quy cách sau duyệt', async () => {
    const cushion = await m.mkMaterial('CU', 'cai', { wastePct: 0 });
    await m.c.prisma.material.update({
      where: { id: cushion.id },
      data: { detailKind: MaterialDetailKind.CUSHION },
    });
    const l = await m.mkLenh({ workshopId: ws, skus: [{ qty: 10 }] });
    await withDraft(l.revisionIds, async () => {
      for (const [spec, qtyPerUnit] of [
        ['QC-A 120x60', 1],
        ['QC-B 80x40', 2],
      ] as const) {
        await m.c.prisma.bomAccessoryItem.create({
          data: {
            bomRevisionId: l.revisionIds[0],
            materialId: cushion.id,
            kind: AccessoryItemKind.ACCESSORY,
            qtyPerUnit,
            spec,
          },
        });
      }
    });

    const r = await preview(l);

    const byMat = r.nonSteel.rows.filter((x) => x.materialId === cushion.id.toString());
    expect(byMat.map((x) => [x.spec, x.needQty, x.buyQty])).toEqual([
      ['QC-B 80x40', 20, 20],
      ['QC-A 120x60', 10, 10],
    ]);
    await m.approve(l, bossId);
    const real = (await m.L.itemsOf(cushion.id))
      .filter((i) => !i.sharedPool && i.proposal.productionInvoiceId === l.piId)
      .map((i) => [i.spec, i.buyQty.toNumber()])
      .sort();
    expect(real).toEqual([
      ['QC-A 120x60', 10],
      ['QC-B 80x40', 20],
    ]);
  });

  it('AC-1.15: lệnh vừa đổi xưởng (cờ cần kiểm lại phương án cắt bật thật qua changeWorkshop) -> khối 1 tính theo tồn của XƯỞNG MỚI + có câu ghi chú; Giám đốc vẫn không duyệt được (409 chờ KHSX kiểm lại)', async () => {
    const wire = await m.mkMaterial('RW', 'm', { wastePct: 0 });
    await m.L.stock(wire.id, m.L.wsX.phoiWhId, 50);
    await m.L.stock(wire.id, m.L.wsY.phoiWhId, 10);
    const l = await m.mkLenh({
      workshopId: ws,
      skus: [{ qty: 40, consumables: [{ materialId: wire.id, qtyPerPiece: 1 }] }],
    });
    // Trước khi đổi: kho xưởng cũ có 50 -> đủ, không phải mua.
    expect((await preview(l)).nonSteel.rows).toEqual([]);
    // Phương án cắt đã tính xong (nháp) neo lệnh -> changeWorkshop bật cờ "cần kiểm lại".
    await m.c.prisma.cuttingProposal.create({
      data: { productionInvoiceId: l.piId, status: CuttingProposalStatus.DRAFT },
    });
    touchedPiIds.push(l.piId);

    await m.pis.changeWorkshop(
      l.piId.toString(),
      m.L.wsY.id.toString(),
      'Doi xuong thu',
      m.c.ids.khsx,
    );

    expect(
      (await m.c.prisma.productionInvoice.findUniqueOrThrow({ where: { id: l.piId } }))
        .cuttingRecheckRequired,
    ).toBe(true);
    const r = await preview(l);
    expect(r.recheckWorkshopNote).toBe(`Lệnh vừa đổi xưởng - vật tư tính theo ${m.L.wsY.name}`);
    expect(r.nonSteel.rows).toHaveLength(1);
    expect(r.nonSteel.rows[0]).toMatchObject({
      materialId: wire.id.toString(),
      needQty: 40,
      availableQty: 10,
      buyQty: 30,
    });
    const blocked = await m.pis
      .approveItem(l.piId.toString(), l.itemIds[0].toString(), bossId)
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(blocked).toBeInstanceOf(ConflictException);
    expect(msg(blocked)).toContain('chờ KHSX kiểm lại phương án cắt');
  });
});
