import {
  PlanFormStatus,
  ProductionInvoiceStatus,
  ProductionOrderFloorStage,
  ProductionOrderStatus,
} from '../../src/generated/prisma/client';
import { ApiEnvelope } from '../api-envelope.type';
import { ManSepCtx, PlanFormRef, createManSepCtx } from './man-sep.fixture';
import { httpStatus, msg } from './p1-kcs.fixture';

/**
 * Gói màn Sếp việc 6 (AC-6.1 - 6.9, ca đồng thời) trên Postgres TEST thật: SKU mới phải có số bộ / cont trước khi gửi Giám đốc.
 * Chặn nằm trong transaction `advanceForwardedTrack` (nhánh xác nhận SAU = nhánh làm đủ 2 nhánh): ném lỗi thì mốc nhánh vừa ghi
 * cũng bị huỷ, không có nhật ký / tin gửi Giám đốc.
 */
describe('Gói màn Sếp - bắt buộc số bộ / cont (integration, real Postgres)', () => {
  let m: ManSepCtx;
  let khsx: string;
  const tag = `msl-${Date.now()}`;
  const NO_LOAD = (code: string) => `SKU ${code} chưa có số bộ / cont`;

  beforeAll(async () => {
    m = await createManSepCtx(tag);
    khsx = m.c.ids.khsx;
  }, 180_000);

  afterAll(async () => {
    if (m) await m.cleanup();
  }, 180_000);

  const events = async (pf: PlanFormRef): Promise<string[]> =>
    (
      await m.c.prisma.auditLog.findMany({
        where: { tableName: 'SkuHistory', recordId: pf.id.toString() },
        orderBy: { createdAt: 'asc' },
      })
    ).map((r) => (r.newValue as { event: string }).event);

  const state = (pf: PlanFormRef) =>
    m.c.prisma.planForm.findUniqueOrThrow({ where: { id: pf.id } });

  const fail = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: unknown) => e,
    );

  const sentToBoss = () => m.c.emitted().filter((e) => e.type === 'SKU_SENT_TO_BOSS').length;

  /** SKU đã xác nhận nhánh mảnh, chỉ còn nhánh chi tiết (nhánh SAU = bị chặn). */
  const lastBranchPending = (o: Parameters<ManSepCtx['mkPlanForm']>[0] = {}) =>
    m.mkPlanForm({ manhForwarded: true, ...o });

  it('AC-6.1: nhánh xác nhận sau cùng + load cont trống -> 400 đúng câu có MÃ SKU (không id); SKU vẫn đang làm, nhánh kia còn xác nhận, không nhật ký "gửi Giám đốc", không tin SKU_SENT_TO_BOSS', async () => {
    const pf = await lastBranchPending();
    const sent = sentToBoss();

    const err = await fail(m.skus.approveDetail(pf.id.toString(), khsx));

    expect(httpStatus(err)).toBe(400);
    expect(msg(err)).toContain(NO_LOAD(pf.skuCode));
    expect(msg(err)).not.toContain(pf.id.toString() + ' ');
    const after = await state(pf);
    expect(after.status).toBe(PlanFormStatus.IN_PROGRESS);
    expect(after.detailForwardedAt).toBeNull();
    expect(after.manhForwardedAt).not.toBeNull();
    const ev = await events(pf);
    expect(ev).not.toContain('sku.detail_approved');
    expect(ev).not.toContain('sku.sent_for_boss_approval');
    expect(sentToBoss()).toBe(sent);
  });

  it('AC-6.1 (thứ tự ngược): chi tiết xác nhận trước, mảnh sau cùng -> mảnh bị chặn 400', async () => {
    const pf = await m.mkPlanForm({ detailForwarded: true });

    const err = await fail(m.skus.approveParts(pf.id.toString(), khsx));

    expect(msg(err)).toContain(NO_LOAD(pf.skuCode));
    const after = await state(pf);
    expect(after.status).toBe(PlanFormStatus.IN_PROGRESS);
    expect(after.manhForwardedAt).toBeNull();
    expect(after.detailForwardedAt).not.toBeNull();
  });

  it('AC-6.5: nhánh xác nhận TRƯỚC (chưa đủ 2 nhánh) qua được khi load cont trống', async () => {
    const pf = await m.mkPlanForm({});

    await m.skus.approveParts(pf.id.toString(), khsx);

    const after = await state(pf);
    expect(after.status).toBe(PlanFormStatus.IN_PROGRESS);
    expect(after.manhForwardedAt).not.toBeNull();
  });

  it('AC-6.2: nhập tay 40 -> xác nhận lại qua, SKU sang chờ Giám đốc + có tin SKU_SENT_TO_BOSS + nhật ký', async () => {
    const pf = await lastBranchPending({ loadContManual: 40 });
    const sent = sentToBoss();

    await m.skus.approveDetail(pf.id.toString(), khsx);

    expect((await state(pf)).status).toBe(PlanFormStatus.WAITING_BOSS_APPROVAL);
    expect(sentToBoss()).toBe(sent + 1);
    expect(await events(pf)).toEqual(
      expect.arrayContaining(['sku.detail_approved', 'sku.sent_for_boss_approval']),
    );
    expect(
      (await m.c.prisma.mfgProduct.findUniqueOrThrow({ where: { id: pf.mfgProductId } })).loadCont,
    ).toBe(40);
  });

  it('AC-6.3: đủ 3 kích thước thùng nhưng load cont chưa lưu (cấu hình thể tích cont có sau) -> chặn tính lại thấy đủ, qua được và LƯU số bộ / cont', async () => {
    const pf = await lastBranchPending({ box: { l: 100, w: 100, h: 100 } });
    const cfg = await m.c.prisma.systemConfig.findUniqueOrThrow({ where: { id: 1 } });
    const vol = cfg.containerVolumeM3.toNumber();
    expect(vol).toBeGreaterThan(1);

    await m.skus.approveDetail(pf.id.toString(), khsx);

    expect((await state(pf)).status).toBe(PlanFormStatus.WAITING_BOSS_APPROVAL);
    const mp = await m.c.prisma.mfgProduct.findUniqueOrThrow({ where: { id: pf.mfgProductId } });
    expect(mp.loadCont).toBe(Math.floor(vol / 1));
  });

  it('AC-6.4: thiếu chiều cao -> 400; số thùng / bộ mặc định 1 không đủ để tính', async () => {
    const pf = await m.mkPlanForm({ manhForwarded: true });
    await m.c.prisma.mfgProduct.update({
      where: { id: pf.mfgProductId },
      data: { boxLengthCm: 100, boxWidthCm: 100, boxesPerSet: 1 },
    });

    const err = await fail(m.skus.approveDetail(pf.id.toString(), khsx));

    expect(msg(err)).toContain(NO_LOAD(pf.skuCode));
    expect((await state(pf)).status).toBe(PlanFormStatus.IN_PROGRESS);
  });

  it('AC-6.4 (biên): thùng to hơn 1 cont -> 400 câu riêng "lớn hơn 1 cont"; nhập tay 0 -> 400 "phải từ 1 trở lên"', async () => {
    const big = await lastBranchPending({ box: { l: 500, w: 500, h: 500 } });
    const zero = await lastBranchPending({ loadContManual: 0 });

    const e1 = await fail(m.skus.approveDetail(big.id.toString(), khsx));
    const e2 = await fail(m.skus.approveDetail(zero.id.toString(), khsx));

    expect(httpStatus(e1)).toBe(400);
    expect(msg(e1)).toContain(`SKU ${big.skuCode}`);
    expect(msg(e1)).toContain('lớn hơn 1 cont');
    expect(httpStatus(e2)).toBe(400);
    expect(msg(e2)).toContain(`SKU ${zero.skuCode}: Load cont nhập tay phải từ 1 trở lên`);
    expect((await state(big)).status).toBe(PlanFormStatus.IN_PROGRESS);
    expect((await state(zero)).status).toBe(PlanFormStatus.IN_PROGRESS);
  });

  it('AC-6.4 (biên): cấu hình thể tích cont = 0 + đủ 3 kích thước -> 400 câu nói rõ thiếu thể tích cont (Admin nhập)', async () => {
    const pf = await lastBranchPending({ box: { l: 100, w: 100, h: 100 } });
    const prev = (await m.c.prisma.systemConfig.findUniqueOrThrow({ where: { id: 1 } }))
      .containerVolumeM3;
    await m.c.prisma.systemConfig.update({ where: { id: 1 }, data: { containerVolumeM3: 0 } });
    let err: unknown;
    try {
      err = await fail(m.skus.approveDetail(pf.id.toString(), khsx));
    } finally {
      await m.c.prisma.systemConfig.update({ where: { id: 1 }, data: { containerVolumeM3: prev } });
    }

    expect(httpStatus(err)).toBe(400);
    expect(msg(err)).toContain('thể tích cont');
    expect((await state(pf)).status).toBe(PlanFormStatus.IN_PROGRESS);
  });

  it('AC-6.7: SKU đã duyệt mà load cont trống -> lệnh SX vẫn tạo, gửi Giám đốc và Giám đốc duyệt, không bước nào 400 vì load cont', async () => {
    const l = await m.mkLenh({ workshopId: m.L.wsX.id, skus: [{ qty: 3 }] });
    expect(
      (await m.c.prisma.mfgProduct.findUniqueOrThrow({ where: { id: l.mfgProductIds[0] } }))
        .loadCont,
    ).toBeNull();

    await m.approve(l, m.c.ids.boss);

    const item = await m.c.prisma.productionInvoiceItem.findUniqueOrThrow({
      where: { id: l.itemIds[0] },
    });
    expect(item.prodApprovalStatus).toBe('APPROVED');
  });

  it('Đồng thời: xác nhận mảnh + chi tiết CÙNG LÚC trên SKU trống load cont -> không sang chờ Giám đốc; đúng 1 lời gọi bị 400, không 500', async () => {
    const pf = await m.mkPlanForm({});

    const out = await Promise.all([
      fail(m.skus.approveParts(pf.id.toString(), khsx)),
      fail(m.skus.approveDetail(pf.id.toString(), khsx)),
    ]);

    const after = await state(pf);
    expect(after.status).toBe(PlanFormStatus.IN_PROGRESS);
    const failed = out.filter((e) => e !== null);
    expect(failed).toHaveLength(1);
    expect(httpStatus(failed[0])).toBe(400);
    // Một nhánh đã ghi mốc (lời gọi thắng), nhánh bị chặn thì huỷ mốc: không đủ 2 mốc.
    expect([after.manhForwardedAt, after.detailForwardedAt].filter((x) => x !== null)).toHaveLength(
      1,
    );
    expect(await events(pf)).not.toContain('sku.sent_for_boss_approval');
  });

  // -------------------------------------------------------------------------------------------
  // AC-6.8: khoá work-queue `specMissingLoadCont` (nhắc nhập bù số bộ / cont cho SKU ĐÃ DUYỆT còn trống mà đang có lệnh chưa xong).
  describe('AC-6.8: khoá work-queue specMissingLoadCont', () => {
    interface LenhOpt {
      piStatus?: ProductionInvoiceStatus;
      itemCancelled?: boolean;
      /** null = dòng chưa duyệt, chưa có lệnh sản xuất. */
      order: { status: ProductionOrderStatus; floorStage: ProductionOrderFloorStage } | null;
    }

    /** Thêm 1 lệnh (PI + dòng + lệnh sản xuất tuỳ chọn) cho mã hàng của `pf`; dọn theo thế giới của fixture. */
    const addLenh = async (pf: PlanFormRef, o: LenhOpt) => {
      const p = m.c.prisma;
      const w = m.c.w;
      const pi = await p.productionInvoice.create({
        data: { code: w.code('MSWQ'), status: o.piStatus ?? ProductionInvoiceStatus.PLANNING },
      });
      w.ids.pis.push(pi.id);
      const item = await p.productionInvoiceItem.create({
        data: {
          productionInvoiceId: pi.id,
          mfgProductId: pf.mfgProductId,
          quantity: 1,
          prodApprovalStatus: o.order ? 'APPROVED' : 'WAITING_BOSS',
          ...(o.itemCancelled ? { cancelledAt: new Date() } : {}),
        },
      });
      w.ids.items.push(item.id);
      if (o.order) {
        // Mỗi mã hàng 1 bản định mức (khoá duy nhất mã hàng + số bản): dùng lại cho lệnh thứ 2 của cùng mã.
        let rev = await p.bomRevision.findFirst({ where: { mfgProductId: pf.mfgProductId } });
        if (!rev) {
          rev = await p.bomRevision.create({
            data: { mfgProductId: pf.mfgProductId, revNo: 1, status: 'DRAFT' },
          });
          w.extraBomRevisionIds.push(rev.id);
        }
        const order = await p.productionOrder.create({
          data: {
            poNumber: w.code('MSWQPO'),
            productionInvoiceItemId: item.id,
            mfgProductId: pf.mfgProductId,
            bomRevisionId: rev.id,
            quantity: 1,
            status: o.order.status,
            floorStage: o.order.floorStage,
          },
        });
        w.ids.orders.push(order.id);
      }
    };

    const RUN = {
      status: ProductionOrderStatus.RELEASED,
      floorStage: ProductionOrderFloorStage.ACTIVE,
    };

    /** Mã hàng ĐÃ DUYỆT, `loadCont` đặt thẳng (null / số). */
    const approvedSku = async (loadCont: number | null, o: { origin?: string } = {}) => {
      const pf = await m.mkPlanForm({ status: PlanFormStatus.APPROVED });
      await m.c.prisma.mfgProduct.update({ where: { id: pf.mfgProductId }, data: { loadCont } });
      if (o.origin) {
        await m.c.prisma.planForm.update({ where: { id: pf.id }, data: { origin: o.origin } });
      }
      return pf;
    };

    const counts = async (who: string): Promise<Record<string, number>> => {
      const res = await m.c.call(who, 'get', '/me/work-queue');
      expect(res.status).toBe(200);
      return (res.body as ApiEnvelope<{ counts: Record<string, number> }>).data.counts;
    };
    const missing = async (): Promise<number> => (await counts('spec')).specMissingLoadCont;

    it('đếm đúng tập: SKU đã duyệt trống số bộ / cont MÀ có lệnh chưa xong / chưa huỷ (+4); lệnh xong / huỷ / kết thúc / dòng huỷ / PI xong, SKU có số, SKU chưa duyệt, SKU không lệnh, SKU xác nhận từ sản xuất thì KHÔNG đếm; chỉ người làm định mức nhận khoá', async () => {
      const base = await missing();

      const counted: PlanFormRef[] = [];
      // (1) trống null + lệnh đang chạy
      counted.push(await approvedSku(null));
      await addLenh(counted[0], { order: RUN });
      // (2) số = 0 (< 1) + dòng chưa duyệt chưa có lệnh sản xuất
      counted.push(await approvedSku(0));
      await addLenh(counted[1], { order: null });
      // (3) lệnh tạm dừng (floorStage PAUSED) vẫn là chưa xong
      counted.push(await approvedSku(null));
      await addLenh(counted[2], {
        order: {
          status: ProductionOrderStatus.IN_PROGRESS,
          floorStage: ProductionOrderFloorStage.PAUSED,
        },
      });
      // (4) 1 SKU có 2 lệnh (1 xong, 1 chạy) -> đếm 1 lần (đếm mã hàng, không đếm lệnh)
      counted.push(await approvedSku(null));
      await addLenh(counted[3], { order: RUN });
      await addLenh(counted[3], {
        order: {
          status: ProductionOrderStatus.DONE,
          floorStage: ProductionOrderFloorStage.FINISHED,
        },
      });
      expect(await missing()).toBe(base + 4);

      const notCounted: Array<() => Promise<void>> = [
        async () => {
          const pf = await approvedSku(null);
          await addLenh(pf, {
            order: {
              status: ProductionOrderStatus.DONE,
              floorStage: ProductionOrderFloorStage.ACTIVE,
            },
          });
        },
        async () => {
          const pf = await approvedSku(null);
          await addLenh(pf, {
            order: {
              status: ProductionOrderStatus.CANCELLED,
              floorStage: ProductionOrderFloorStage.ACTIVE,
            },
          });
        },
        async () => {
          const pf = await approvedSku(null);
          await addLenh(pf, {
            order: {
              status: ProductionOrderStatus.RELEASED,
              floorStage: ProductionOrderFloorStage.FINISHED,
            },
          });
        },
        async () => {
          const pf = await approvedSku(null);
          await addLenh(pf, { order: RUN, itemCancelled: true });
        },
        async () => {
          const pf = await approvedSku(null);
          await addLenh(pf, { order: RUN, piStatus: ProductionInvoiceStatus.DONE });
        },
        async () => {
          const pf = await approvedSku(40);
          await addLenh(pf, { order: RUN });
        },
        async () => {
          await approvedSku(null); // không lệnh nào
        },
        async () => {
          const pf = await m.mkPlanForm({ status: PlanFormStatus.WAITING_BOSS_APPROVAL });
          await addLenh(pf, { order: RUN }); // SKU chưa duyệt
        },
        async () => {
          const pf = await approvedSku(null, { origin: 'PRODUCTION_CONFIRM' });
          await addLenh(pf, { order: RUN });
        },
      ];
      for (const make of notCounted) await make();
      expect(await missing()).toBe(base + 4);

      // Vai khác không có khoá này.
      expect('specMissingLoadCont' in (await counts('khsx'))).toBe(false);
      expect('specMissingLoadCont' in (await counts('sales'))).toBe(false);
      expect('specMissingLoadCont' in (await counts('boss'))).toBe(false);

      // Nhập xong 1 mã (người làm định mức, qua API thật) -> số giảm đúng 1.
      const set = await m.c.call('spec', 'patch', `/skus/${counted[0].id}/container-load`, {
        loadContManual: 40,
      });
      expect(set.status).toBe(200);
      expect(await missing()).toBe(base + 3);

      // Lệnh của 1 mã làm xong (lệnh sản xuất DONE) -> hết nhắc mã đó.
      await m.c.prisma.productionOrder.updateMany({
        where: { mfgProductId: counted[2].mfgProductId },
        data: { status: ProductionOrderStatus.DONE },
      });
      expect(await missing()).toBe(base + 2);
    });
  });
});
