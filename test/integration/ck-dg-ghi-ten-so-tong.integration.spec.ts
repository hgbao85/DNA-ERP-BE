import { randomUUID } from 'crypto';
import request from 'supertest';
import type { AuthenticatedUser } from '../../src/common/interfaces/jwt-payload.interface';
import { AccessoryItemKind, MfgStage, WorkstationKind } from '../../src/generated/prisma/client';
import { CkDgQrService } from '../../src/modules/ck-dg-qr/ck-dg-qr.service';
import { PackagingIssuesService } from '../../src/modules/packaging-issues/packaging-issues.service';
import { QcReviewsService } from '../../src/modules/qc-reviews/qc-reviews.service';
import { CkdgCtx, Lenh, bodyText, createCkdgCtx, dataOf, messageOf } from './ck-dg-ghi-ten.fixture';
import { CutWorld, TkCtx, createTkCtx, cutBody, entryReport } from './thong-ke-nhap.fixture';

/**
 * CK / ĐG ghi tên (09/12/2026) - SỐ TỔNG không đổi, tin không đổi, đường quét ghi người làm, đồng thời (kế hoạch QA: AC23, AC25, AC26,
 * AC46, R1). Chạy trên Postgres TEST thật qua app Nest (HTTP + service); dữ liệu tự dựng, tự dọn.
 */
jest.setTimeout(180_000);

const ok = (res: request.Response, status: number) =>
  expect({ status: res.status, body: bodyText(res).slice(0, 300) }).toMatchObject({ status });

describe('CK / ĐG ghi tên: số tổng, tin, đường quét, đồng thời (integration, DB test thật)', () => {
  let c: CkdgCtx;
  const prevFlag = process.env.CK_DG_QR_ENABLED;

  beforeAll(async () => {
    c = await createCkdgCtx('f4');
  });

  afterAll(async () => {
    if (prevFlag === undefined) delete process.env.CK_DG_QR_ENABLED;
    else process.env.CK_DG_QR_ENABLED = prevFlag;
    if (c) await c.cleanup();
  });

  beforeEach(() => {
    process.env.CK_DG_QR_ENABLED = 'false';
  });

  const base = (l: Lenh) => `/production-invoices/${l.piId}/items/${l.itemId}`;
  const ckBody = (qty: number, workerId?: string, extra: Record<string, unknown> = {}) => ({
    pieceId: c.pieces.m1.toString(),
    checkedQty: qty,
    ...(workerId ? { workerId } : {}),
    ...extra,
  });
  const ck2Body = (qty: number, workerId?: string) => ({
    pieceId: c.pieces.m2.toString(),
    checkedQty: qty,
    ...(workerId ? { workerId } : {}),
  });
  const pkBody = (qty: number, workerId?: string) => ({
    boxesPacked: qty,
    ...(workerId ? { workerId } : {}),
  });
  const postCk = (who: string, l: Lenh, body: object) =>
    c.call(who, 'post', `${base(l)}/transfer-check`, body);
  const postPk = (who: string, l: Lenh, body: object) =>
    c.call(who, 'post', `${base(l)}/packaging`, body);

  /** Cặp SKU giống hệt: `off` ở kho TP2 (tắt, không ghi tên), `on` ở kho TP1 (bật, ghi tên). Cùng định mức, cùng số hiện có. */
  const twins = async () => {
    await c.setWh(c.wh.tp1, true);
    await c.setWh(c.wh.tp2, false);
    const off = await c.newLenh({ warehouseCode: c.wh.tp2.code, m1: 10, m2: 10 });
    const on = await c.newLenh({ warehouseCode: c.wh.tp1.code, m1: 10, m2: 10 });
    return { off, on };
  };

  // =============================================================================================
  describe('Số tổng trước = sau (AC23)', () => {
    it('AC23: cùng chuỗi nhập (CK 3 + 5 mảnh M1, 3 + 5 M2; ĐG 4 + 2 thùng) ở kho tắt không tên và kho bật có tên -> mọi số đọc ra GIỐNG HỆT', async () => {
      const { off, on } = await twins();
      const bomMaterial = await c.prisma.material.create({
        data: { code: c.w.code('BAOBI'), name: 'Thung', unit: 'cai' },
      });
      c.w.ids.materials.push(bomMaterial.id);
      const accessory = await c.prisma.bomAccessoryItem.create({
        data: {
          bomRevisionId: (
            await c.prisma.productionOrder.findUniqueOrThrow({ where: { id: off.orderId } })
          ).bomRevisionId,
          materialId: bomMaterial.id,
          kind: AccessoryItemKind.PACKAGING,
          qtyPerUnit: 1,
        },
      });
      c.onCleanup(async () => {
        await c.prisma.bomAccessoryItem.deleteMany({ where: { id: accessory.id } });
      });

      const chain = async (
        l: Lenh,
        keeper: string,
        ck: string | undefined,
        dg: string | undefined,
      ) => {
        for (const q of [3, 5]) {
          ok(await postCk(keeper, l, ckBody(q, ck)), 201);
          ok(await postCk(keeper, l, ck2Body(q, ck)), 201);
        }
        ok(await postPk(keeper, l, pkBody(4, dg)), 201);
        ok(await postPk(keeper, l, pkBody(2, dg)), 201);
      };
      await chain(off, 'tk2', undefined, undefined);
      await chain(on, 'tk1', c.ids.ckA, c.ids.dgA);
      // chỉ khác nhau ở cột người làm
      expect((await c.counts(off.itemId)).checks).toBe(4);
      expect(await c.counts(on.itemId)).toEqual(await c.counts(off.itemId));
      expect(
        await c.prisma.transferCheckResult.count({
          where: { productionInvoiceItemId: on.itemId, workerId: c.ids.ckA },
        }),
      ).toBe(4);
      expect(
        await c.prisma.transferCheckResult.count({
          where: { productionInvoiceItemId: off.itemId, workerId: null },
        }),
      ).toBe(4);

      // màn Chuyền kiểm / Đóng gói
      const piecesOf = async (l: Lenh) =>
        dataOf<unknown[]>(await c.call('admin', 'get', `${base(l)}/transfer-check`));
      expect(await piecesOf(on)).toEqual(await piecesOf(off));
      const packOf = async (l: Lenh) =>
        dataOf<unknown>(await c.call('admin', 'get', `${base(l)}/packaging`));
      expect(await packOf(on)).toEqual({
        totalQty: 20,
        packedQty: 6,
        remainingQty: 14,
        availableQty: 14,
        setsPassed: null,
        inTransitQty: 0,
      });
      expect(await packOf(on)).toEqual(await packOf(off));
      // bản gom nhiều SKU (bảng thống kê / tổng hợp lệnh)
      const batchPieces = async (l: Lenh) =>
        dataOf<Record<string, unknown>>(
          await c.call(
            'admin',
            'get',
            `/production-invoices/transfer-check/batch?itemIds=${l.itemId}`,
          ),
        )[l.itemId.toString()];
      expect(await batchPieces(on)).toEqual(await batchPieces(off));
      const batchPack = async (l: Lenh) =>
        dataOf<Record<string, unknown>>(
          await c.call('admin', 'get', `/production-invoices/packaging/batch?itemIds=${l.itemId}`),
        )[l.itemId.toString()];
      expect(await batchPack(on)).toEqual(await batchPack(off));
      // nguồn của sản lượng theo ngày, trần xuất hàng: tổng theo mảnh / theo SKU
      const sums = async (l: Lenh) => ({
        byPiece: (
          await c.prisma.transferCheckResult.groupBy({
            by: ['pieceId'],
            where: { productionInvoiceItemId: l.itemId },
            _sum: { checkedQty: true },
            orderBy: { pieceId: 'asc' },
          })
        ).map((r) => [r.pieceId.toString(), r._sum.checkedQty]),
        packed: (
          await c.prisma.packagingRecord.aggregate({
            where: { productionInvoiceItemId: l.itemId, isOpening: false, transferId: null },
            _sum: { boxesPacked: true },
          })
        )._sum.boxesPacked,
      });
      expect(await sums(on)).toEqual(await sums(off));
      expect((await sums(on)).packed).toBe(6);
      // trần xuất vật tư đóng gói = MIN(định mức, số bộ đã qua chuyền kiểm 8) - 0
      const plan = async (l: Lenh) =>
        (await c.app.get(PackagingIssuesService).getBulkPlan([l.orderId.toString()])).map((p) => ({
          required: p.requiredQty,
          issued: p.issuedQty,
          remaining: p.remainingToIssue,
        }));
      expect(await plan(on)).toEqual(await plan(off));
      expect(await plan(on)).toEqual([{ required: 20, issued: 0, remaining: 8 }]);
    });
  });

  // =============================================================================================
  describe('Tin không đổi (AC25)', () => {
    type Em = { type: string; params: Record<string, unknown> };
    /** Tin phát ra (loại + tham số) bỏ phần định danh theo lệnh; so 2 SKU giống hệt với nhau. */
    const noticesOf = async (run: () => Promise<void>): Promise<Em[]> => {
      c.emitSpy.mockClear();
      await run();
      return c
        .emitted()
        .map((e) => {
          const params = { ...((e.arg.params ?? {}) as Record<string, unknown>) };
          for (const k of ['piCode', 'piId', 'itemId']) delete params[k];
          return { type: e.type, params };
        })
        .sort((a, b) => a.type.localeCompare(b.type));
    };

    it('AC25: lỗi chuyền kiểm + đóng gói đủ số: loại tin, tham số, câu giống hệt giữa kho tắt (không tên) và kho bật (có tên)', async () => {
      const { off, on } = await twins();
      const steps = (l: Lenh, keeper: string, ck?: string, dg?: string) => async () => {
        ok(await postCk(keeper, l, ckBody(2, ck, { defects: [{ reason: 'Móp méo' }] })), 201);
        ok(await postPk(keeper, l, pkBody(20, dg)), 201);
      };
      const offNotices = await noticesOf(steps(off, 'tk2'));
      const onNotices = await noticesOf(steps(on, 'tk1', c.ids.ckA, c.ids.dgA));
      const types = offNotices.map((n) => n.type);
      expect(types).toContain('TRANSFER_CHECK_DEFECT_FOUND');
      expect(types).toContain('PI_ITEM_READY_TO_FINISH');
      expect(onNotices).toEqual(offNotices);
    });
  });

  // =============================================================================================
  describe('Đồng thời (R1)', () => {
    it('R1: kho bật, 2 yêu cầu đóng gói CÙNG LÚC (8 thùng, còn 15, 2 công nhân khác nhau) -> đúng 1 qua, 1 bị chặn câu vượt; tổng sổ <= số lượng lệnh', async () => {
      await c.setWh(c.wh.tp1, true);
      const l = await c.newLenh({ warehouseCode: c.wh.tp1.code });
      await c.prisma.packagingRecord.create({
        data: { productionInvoiceItemId: l.itemId, boxesPacked: 5, packedById: c.ids.admin },
      });
      const [a, b] = await Promise.all([
        postPk('tk1', l, pkBody(8, c.ids.dgA)),
        postPk('tk1', l, pkBody(8, c.ids.dgB)),
      ]);
      const statuses = [a.status, b.status].sort();
      expect({
        statuses,
        a: bodyText(a).slice(0, 200),
        b: bodyText(b).slice(0, 200),
      }).toMatchObject({
        statuses: [201, 400],
      });
      const loser = a.status === 400 ? a : b;
      expect(messageOf(loser)).toContain('vượt quá số còn có thể đóng');
      const total = (await c.counts(l.itemId)).packedQty;
      expect(total).toBe(13);
      expect(total).toBeLessThanOrEqual(20);
      expect(
        await c.prisma.packagingRecord.count({
          where: { productionInvoiceItemId: l.itemId, workerId: { not: null } },
        }),
      ).toBe(1);
    });

    it('R1: kho bật, 2 lần chuyền kiểm cùng lúc (5 mảnh M1, còn 8, 2 công nhân) -> đúng 1 qua; Σ đã kiểm <= Hiện có', async () => {
      await c.setWh(c.wh.tp1, true);
      const l = await c.newLenh({ warehouseCode: c.wh.tp1.code });
      await c.prisma.transferCheckResult.create({
        data: {
          productionInvoiceItemId: l.itemId,
          pieceId: c.pieces.m1,
          checkedQty: 2,
          checkedById: c.ids.admin,
        },
      });
      const [a, b] = await Promise.all([
        postCk('tk1', l, ckBody(5, c.ids.ckA)),
        postCk('tk1', l, ckBody(5, c.ids.ckB)),
      ]);
      expect([a.status, b.status].sort()).toEqual([201, 400]);
      const loser = a.status === 400 ? a : b;
      expect(messageOf(loser)).toContain('vượt quá số hiện có');
      expect((await c.counts(l.itemId)).checkedQty).toBe(7);
    });
  });

  // =============================================================================================
  describe('Đường quét QR (bật CK_DG_QR_ENABLED) ghi người làm (AC26)', () => {
    it('AC26: công nhân báo đóng gói -> dòng ĐG ghi workerId = công nhân; KCS chấm đợt CK -> dòng CK ghi workerId = người báo, người nhập = KCS; nhập tay ở kho bật KHÔNG còn bị chặn (thiếu công nhân -> "Chọn công nhân đã làm", có công nhân -> 201); 2 route quét báo của công nhân -> 403', async () => {
      const station = async (kind: WorkstationKind, stage: MfgStage, code: string) => {
        const token = randomUUID().replace(/-/g, '').slice(0, 20);
        const row = await c.prisma.workstation.create({
          data: {
            code: c.w.code(code),
            name: 'diem test',
            stage,
            kind,
            qrToken: token,
            warehouseId: c.wh.tp1.id,
          },
        });
        return { token, id: row.id };
      };
      const ckStation = await station(WorkstationKind.TRANSFER_CHECK, MfgStage.CHUYEN_KIEM, 'CKQ');
      const dgStation = await station(WorkstationKind.PACKING, MfgStage.DONG_GOI, 'DGQ');
      const kcsId = await c.addUser('kcsCk', {
        role: 'KCS_STAFF',
        mfg: 'KCS_CHUYEN_KIEM',
        noLogin: true,
      });
      const l = await c.newLenh({ warehouseCode: c.wh.tp1.code });
      c.onCleanup(async () => {
        const items = { in: c.w.ids.items };
        await c.prisma.packingReport.deleteMany({ where: { productionInvoiceItemId: items } });
        await c.prisma.transferCheckBatch.deleteMany({ where: { productionInvoiceItemId: items } });
        await c.prisma.workstation.deleteMany({
          where: { id: { in: [ckStation.id, dgStation.id] } },
        });
      });
      await c.setWh(c.wh.tp1, true);
      process.env.CK_DG_QR_ENABLED = 'true';

      const asWorker = (who: string, mfgRole: string): AuthenticatedUser => ({
        id: c.ids[who],
        username: who,
        email: null,
        roles: [],
        permissions: [],
        mfgRole,
        warehouseScope: null,
      });
      const svc = c.app.get(CkDgQrService);
      const itemId = l.itemId.toString();
      // CK báo đạt 6 mảnh cho từng mảnh; KCS chấm đạt hết
      for (const piece of [c.pieces.m1, c.pieces.m2]) {
        const reported = await svc.reportTransferCheck(
          ckStation.token,
          asWorker('ckA', 'CHUYEN_KIEM'),
          { itemId, pieceId: piece.toString(), passedQty: 6, defectQty: 0 },
          `ckdg-${randomUUID()}`,
        );
        await c.app
          .get(CkDgQrService)
          .gradeBatch(reported.batch.id, { passedQty: 6, reworkQty: 0, scrapQty: 0 }, kcsId);
      }
      const checks = await c.prisma.transferCheckResult.findMany({
        where: { productionInvoiceItemId: l.itemId },
      });
      expect(checks).toHaveLength(2);
      for (const row of checks) {
        expect(row).toMatchObject({
          checkedQty: 6,
          workerId: c.ids.ckA,
          checkedById: kcsId,
        });
      }
      // Công nhân đóng gói tự báo 4 bộ
      await svc.reportPacking(
        dgStation.token,
        asWorker('dgA', 'DONG_GOI'),
        { itemId, qty: 4 },
        `ckdg-${randomUUID()}`,
      );
      const packs = await c.prisma.packagingRecord.findMany({
        where: { productionInvoiceItemId: l.itemId },
      });
      expect(packs).toHaveLength(1);
      expect(packs[0]).toMatchObject({
        boxesPacked: 4,
        workerId: c.ids.dgA,
        packedById: c.ids.dgA,
      });

      // 09/12/2026: cờ QR bật KHÔNG còn khoá nhập tay của thủ kho; kho bật ghi tên thì thiếu công nhân -> "Chọn công nhân đã làm"
      for (const res of [await postPk('tk1', l, pkBody(1)), await postCk('tk1', l, ckBody(1))]) {
        expect(res.status).toBe(400);
        expect(messageOf(res)).toContain('Chọn công nhân đã làm');
        expect(messageOf(res)).not.toContain('không nhập tay');
      }
      expect((await c.counts(l.itemId)).packs).toBe(1);
      // có công nhân thì thủ kho thành phẩm nhập tay được, ghi đúng người làm + người nhập
      ok(await postPk('tk1', l, pkBody(1, c.ids.dgA)), 201);
      expect((await c.counts(l.itemId)).packs).toBe(2);
      const manual = await c.prisma.packagingRecord.findMany({
        where: { productionInvoiceItemId: l.itemId },
        orderBy: { id: 'desc' },
        take: 1,
      });
      expect(manual[0]).toMatchObject({
        boxesPacked: 1,
        workerId: c.ids.dgA,
        packedById: c.ids.tk1,
      });

      // 2 route công nhân tự báo bằng quét -> 403 câu mới, trước khi đụng dữ liệu (kể cả công nhân đúng tổ, tem đúng, cờ bật)
      const noSelf = 'Công nhân không tự báo nữa - thủ kho thành phẩm nhập ở màn kho';
      const before = await c.counts(l.itemId);
      const scanCk = await c.call(
        'ckA',
        'post',
        `/ck-dg/scan/${ckStation.token}/transfer-check`,
        { itemId, pieceId: c.pieces.m1.toString(), passedQty: 1, defectQty: 0 },
        { 'Idempotency-Key': `ckdg-${randomUUID()}` },
      );
      const scanDg = await c.call(
        'dgA',
        'post',
        `/ck-dg/scan/${dgStation.token}/packing`,
        { itemId, qty: 1 },
        { 'Idempotency-Key': `ckdg-${randomUUID()}` },
      );
      for (const res of [scanCk, scanDg]) {
        expect(res.status).toBe(403);
        expect(messageOf(res)).toContain(noSelf);
      }
      expect(await c.counts(l.itemId)).toEqual(before);
    });
  });
});

// =================================================================================================
describe('Tin KCS lỗi đợt cắt: mọi xưởng đều "thống kê nhập bù" (AC46)', () => {
  let t: TkCtx;

  beforeAll(async () => {
    t = await createTkCtx('f4k', { realEmit: true });
    await t.setSwitch('A', true);
    await t.setSwitch('B', true);
  });

  afterAll(async () => {
    if (t) await t.cleanup();
  });

  it('AC46: KCS chấm lỗi đợt cắt ở xưởng A và xưởng B (mặc định bật) -> tin nói "thống kê nhập bù", không bảo quét mã', async () => {
    const idsAll = Object.values(t.userIds);
    for (const ws of ['A', 'B'] as const) {
      const w: CutWorld = await t.newCutWorld({ ws, issues: 1 });
      const machine = ws === 'A' ? 'L1' : 'LB1';
      ok(
        await entryReport(
          t,
          'tkGop',
          machine,
          cutBody(t, w, [{ spec: 'spec441', qty: 6 }], ws === 'A' ? t.userIds.A1 : t.userIds.B1),
        ),
        201,
      );
      const bundle = await t.prisma.cutBundle.findFirstOrThrow({
        where: { steelIssue: { productionInvoiceId: w.piId } },
        orderBy: { id: 'asc' },
      });
      ok(await t.call('kcs', 'post', `/floor/kcs/cut-bundles/${bundle.id}/close`), 201);
      await t.app.get(QcReviewsService).reviewCutBundle(
        bundle.id.toString(),
        {
          defectReasonId: t.w.defectReasonId.toString(),
          segments: [{ segmentSpecId: t.w.spec441.toString(), failedQty: 2 }],
          reason: 'thử ghi tên',
        },
        t.userIds.kcs,
      );
      const notices = await t.prisma.notification.findMany({
        where: {
          type: 'QC_FAILED',
          title: { contains: w.code },
          recipients: { some: { userId: { in: idsAll } } },
        },
      });
      expect({ ws, n: notices.length > 0 }).toEqual({ ws, n: true });
      const text = notices.map((n) => `${n.title} ${n.message}`).join(' ');
      expect({ ws, ok: /thống kê nhập (cắt )?bù/.test(text) }).toEqual({ ws, ok: true });
      expect(text).not.toMatch(/quét mã/i);
    }
  });
});
