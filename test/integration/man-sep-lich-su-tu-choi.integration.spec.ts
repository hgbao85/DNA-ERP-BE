import { PlanFormStatus, ProdApprovalStatus } from '../../src/generated/prisma/client';
import { ManSepCtx, createManSepCtx } from './man-sep.fixture';
import { msg } from './p1-kcs.fixture';

/**
 * Gói màn Sếp việc 7 (AC-7.1 - 7.9) trên Postgres TEST thật: lịch sử "Giám đốc đã từ chối" ghi THẬT xuống `boss_rejections` cùng
 * transaction với lần từ chối; ghi lỗi thì ROLLBACK thật (trigger tạm trong DB chặn đúng dòng có lý do `ROLLBACK-...`, không phải mock -
 * bẫy loi-da-gap 2026-11-19); đọc `GET /boss/rejections` (mới + nhật ký cũ + phân trang keyset).
 */
describe('Gói màn Sếp - lịch sử từ chối (integration, real Postgres)', () => {
  let m: ManSepCtx;
  let bossId: string;
  let ws: bigint;
  const tag = `mslc-${Date.now()}`;
  const FN = 'man_sep_test_fail_boss_rejection';
  const TRG = 'man_sep_test_fail_boss_rejection_trg';

  beforeAll(async () => {
    m = await createManSepCtx(tag);
    bossId = m.c.ids.boss;
    ws = m.L.wsX.id;
    // Dựng bản lề sự cố: chỉ chặn dòng có lý do bắt đầu bằng ROLLBACK- (không ảnh hưởng dòng khác của DB test dùng chung).
    await m.c.prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION ${FN}() RETURNS trigger AS $$
      BEGIN
        IF NEW."reason" LIKE 'ROLLBACK-%' THEN
          RAISE EXCEPTION 'man-sep-test: ghi lich su tu choi loi';
        END IF;
        RETURN NEW;
      END; $$ LANGUAGE plpgsql`);
    await m.c.prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${TRG} ON "boss_rejections"`);
    await m.c.prisma.$executeRawUnsafe(
      `CREATE TRIGGER ${TRG} BEFORE INSERT ON "boss_rejections" FOR EACH ROW EXECUTE FUNCTION ${FN}()`,
    );
  }, 180_000);

  afterAll(async () => {
    if (!m) return;
    await m.c.prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${TRG} ON "boss_rejections"`);
    await m.c.prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${FN}()`);
    await m.cleanup();
  }, 180_000);

  const rejectionsOf = (where: object) =>
    m.c.prisma.bossRejection.findMany({ where, orderBy: { id: 'asc' } });

  const newLenh = (n: number, merged: boolean) =>
    m.mkLenh({
      workshopId: ws,
      merged,
      skus: Array.from({ length: n }, (_, i) => ({ qty: 5 + i })),
    });

  const call = async (path: string, who = 'boss') => m.c.call(who, 'get', path);
  const rowsOf = (res: { body: unknown }) =>
    (res.body as { data: { rows: Array<Record<string, unknown>>; nextCursor: string | null } })
      .data;

  // -------------------------------------------------------------------------------------------
  describe('Lệnh SX (kind LENH)', () => {
    it('AC-7.5: rejectItem lệnh thường 1 SKU -> đúng 1 dòng: mã lệnh chụp TRƯỚC khi lệnh bị xoá, SKU, lý do, người bấm, giờ', async () => {
      const l = await newLenh(1, false);
      const before = Date.now();

      await m.pis.rejectItem(l.piId.toString(), l.itemIds[0].toString(), 'Sai màu', bossId);

      const rows = await rejectionsOf({ productionInvoiceItemIds: { has: l.itemIds[0] } });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        kind: 'LENH',
        lenhDisplayCode: l.code,
        reason: 'Sai màu',
        rejectedById: bossId,
      });
      expect(rows[0].rejectedAt.getTime()).toBeGreaterThanOrEqual(before - 2000);
      expect(rows[0].skusSnapshot).toEqual([
        expect.objectContaining({ skuCode: l.skuCodes[0], quantity: 5 }),
      ]);
      // Lệnh đã bị xoá (hết SKU) nhưng lịch sử còn, đọc được qua HTTP bằng Giám đốc.
      expect(await m.c.prisma.productionInvoice.count({ where: { id: l.piId } })).toBe(0);
      const res = await call('/boss/rejections?kind=LENH');
      expect(res.status).toBe(200);
      const hit = rowsOf(res).rows.find((r) => r.lenhDisplayCode === l.code);
      expect(hit).toMatchObject({
        kind: 'LENH',
        reason: 'Sai màu',
        source: 'GHI_MOI',
        lenhDisplayCode: l.code,
      });
      expect(String(hit?.rejectedByName)).toContain('CKDG');
      expect(Number.isNaN(new Date(String(hit?.rejectedAt)).getTime())).toBe(false);
    });

    it('AC-7.5 + 7.6: rejectBatch đợt gộp 3 SKU -> đúng 1 dòng (3 SKU), mã lệnh các dòng nối " + "; KHSX gom lại (xoá lý do / ngày quyết định) -> dòng lịch sử không đổi', async () => {
      const l = await newLenh(3, true);
      const lsx = l.itemIds.map((_, i) => `T${Date.now() % 100000}${i}-${i + 1}`);
      for (const [i, id] of l.itemIds.entries()) {
        await m.c.prisma.productionInvoiceItem.update({ where: { id }, data: { lsxCode: lsx[i] } });
      }

      await m.pis.rejectBatch(l.piId.toString(), 'Thiếu thông tin', bossId);

      const rows = await rejectionsOf({ productionInvoiceItemIds: { hasSome: l.itemIds } });
      expect(rows).toHaveLength(1);
      expect(rows[0].lenhDisplayCode).toBe(lsx.join(' + '));
      expect((rows[0].skusSnapshot as unknown[]).length).toBe(3);
      expect(rows[0].reason).toBe('Thiếu thông tin');
      const snapshot = JSON.stringify(rows[0], (_k, v: unknown) =>
        typeof v === 'bigint' ? v.toString() : v,
      );
      // KHSX gom lại 3 SKU: các dòng trả về trạng thái "chưa gom".
      await m.c.prisma.productionInvoiceItem.updateMany({
        where: { id: { in: l.itemIds } },
        data: { rejectReason: null, decidedAt: null, decidedById: null, prodApprovalStatus: null },
      });
      const after = await rejectionsOf({ productionInvoiceItemIds: { hasSome: l.itemIds } });
      expect(after).toHaveLength(1);
      expect(
        JSON.stringify(after[0], (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)),
      ).toBe(snapshot);
    });

    it('AC-7.7 ROLLBACK THẬT: ghi lịch sử lỗi (trigger DB) -> rejectItem hỏng, SKU vẫn chờ Giám đốc + còn gắn lệnh, lệnh không bị xoá, không có dòng lịch sử, không phát tin "đã từ chối"', async () => {
      const l = await newLenh(1, false);
      m.c.emitSpy.mockClear();

      const err = await m.pis
        .rejectItem(l.piId.toString(), l.itemIds[0].toString(), 'ROLLBACK-1', bossId)
        .then(
          () => null,
          (e: unknown) => e,
        );

      expect(err).not.toBeNull();
      expect(msg(err)).toContain('man-sep-test');
      const item = await m.c.prisma.productionInvoiceItem.findUniqueOrThrow({
        where: { id: l.itemIds[0] },
      });
      expect(item).toMatchObject({
        prodApprovalStatus: ProdApprovalStatus.WAITING_BOSS,
        productionInvoiceId: l.piId,
        rejectReason: null,
        decidedAt: null,
      });
      expect(await m.c.prisma.productionInvoice.count({ where: { id: l.piId } })).toBe(1);
      expect(await rejectionsOf({ productionInvoiceItemIds: { has: l.itemIds[0] } })).toEqual([]);
      expect(m.c.emitted().filter((e) => e.type === 'PI_REJECTED_BY_BOSS')).toEqual([]);
    });

    it('AC-7.7 ROLLBACK THẬT (đợt gộp): rejectBatch hỏng -> cả 3 SKU còn chờ Giám đốc, đợt gộp còn nguyên, không dòng lịch sử', async () => {
      const l = await newLenh(3, true);

      const err = await m.pis.rejectBatch(l.piId.toString(), 'ROLLBACK-2', bossId).then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).not.toBeNull();
      const items = await m.c.prisma.productionInvoiceItem.findMany({
        where: { id: { in: l.itemIds } },
      });
      expect(items.map((i) => [i.prodApprovalStatus, i.productionInvoiceId])).toEqual(
        l.itemIds.map(() => [ProdApprovalStatus.WAITING_BOSS, l.piId]),
      );
      expect(await m.c.prisma.productionInvoice.count({ where: { id: l.piId } })).toBe(1);
      expect(await rejectionsOf({ productionInvoiceItemIds: { hasSome: l.itemIds } })).toEqual([]);
    });

    it('AC-7.9: QLSX từ chối (rejectItemByQlsx) -> KHÔNG ghi lịch sử của Giám đốc', async () => {
      const l = await newLenh(1, false);
      await m.c.prisma.productionInvoiceItem.update({
        where: { id: l.itemIds[0] },
        data: { prodApprovalStatus: ProdApprovalStatus.WAITING_QLSX },
      });
      const total = await m.c.prisma.bossRejection.count();

      await m.pis.rejectItemByQlsx(
        l.piId.toString(),
        l.itemIds[0].toString(),
        'Chưa đủ',
        m.c.ids.qlsx,
      );

      expect(await m.c.prisma.bossRejection.count()).toBe(total);
      expect(await rejectionsOf({ productionInvoiceItemIds: { has: l.itemIds[0] } })).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('SKU mới (kind SKU)', () => {
    it('AC-7.1: Giám đốc từ chối SKU chờ duyệt "Sai màu" -> 1 dòng: mã + tên SKU, lý do, người bấm, planFormId; SKU về đang làm', async () => {
      const pf = await m.mkPlanForm({
        status: PlanFormStatus.WAITING_BOSS_APPROVAL,
        manhForwarded: true,
        detailForwarded: true,
        loadContManual: 40,
      });

      await m.skus.rejectByBoss(pf.id.toString(), 'Sai màu', bossId);

      const rows = await rejectionsOf({ planFormId: pf.id });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        kind: 'SKU',
        reason: 'Sai màu',
        rejectedById: bossId,
        mfgProductId: pf.mfgProductId,
      });
      expect(rows[0].skusSnapshot).toEqual([
        expect.objectContaining({ skuCode: pf.skuCode, skuName: pf.skuName }),
      ]);
      const after = await m.c.prisma.planForm.findUniqueOrThrow({ where: { id: pf.id } });
      expect(after).toMatchObject({
        status: PlanFormStatus.IN_PROGRESS,
        manhForwardedAt: null,
        detailForwardedAt: null,
        bossRejectReason: 'Sai màu',
      });
      const res = await call('/boss/rejections?kind=SKU');
      const hit = rowsOf(res).rows.find(
        (r) => (r.skus as Array<{ skuCode: string }>)[0]?.skuCode === pf.skuCode,
      );
      expect(hit).toMatchObject({ kind: 'SKU', reason: 'Sai màu', source: 'GHI_MOI' });
    });

    it('AC-7.2 + 7.3 + 6.9: từ chối 2 lần (2 lý do) -> 2 dòng; sau từ chối xác nhận lại 2 nhánh cần load cont, rồi Giám đốc duyệt -> cả 2 dòng còn nguyên', async () => {
      const pf = await m.mkPlanForm({
        status: PlanFormStatus.WAITING_BOSS_APPROVAL,
        manhForwarded: true,
        detailForwarded: true,
        loadContManual: 40,
      });
      await m.skus.rejectByBoss(pf.id.toString(), 'Lý do một', bossId);
      // KHSX xác nhận lại 2 nhánh (các nhánh được duyệt lại).
      const reapprove = async () => {
        await m.c.prisma.planFormManhReview.updateMany({
          where: { planFormId: pf.id },
          data: { status: 'APPROVED' },
        });
        await m.c.prisma.planFormDetailReview.updateMany({
          where: { planFormId: pf.id },
          data: { status: 'APPROVED' },
        });
      };
      await reapprove();
      await m.skus.approveParts(pf.id.toString(), m.c.ids.khsx);
      await m.skus.approveDetail(pf.id.toString(), m.c.ids.khsx);
      expect((await m.c.prisma.planForm.findUniqueOrThrow({ where: { id: pf.id } })).status).toBe(
        PlanFormStatus.WAITING_BOSS_APPROVAL,
      );

      await m.skus.rejectByBoss(pf.id.toString(), 'Lý do hai', bossId);
      expect((await rejectionsOf({ planFormId: pf.id })).map((r) => r.reason)).toEqual([
        'Lý do một',
        'Lý do hai',
      ]);

      // 6.9: xoá load cont rồi xác nhận lại 2 nhánh -> 400, không sang Giám đốc.
      await m.c.prisma.mfgProduct.update({
        where: { id: pf.mfgProductId },
        data: { loadContManual: null, loadCont: null, loadContFormula: null },
      });
      await reapprove();
      await m.skus.approveParts(pf.id.toString(), m.c.ids.khsx);
      const blocked = await m.skus.approveDetail(pf.id.toString(), m.c.ids.khsx).then(
        () => null,
        (e: unknown) => e,
      );
      expect(msg(blocked)).toContain(`SKU ${pf.skuCode} chưa có số bộ / cont`);
      // Nhập load cont, xác nhận lại, Giám đốc duyệt.
      await m.c.prisma.mfgProduct.update({
        where: { id: pf.mfgProductId },
        data: { loadContManual: 40 },
      });
      await m.skus.approveDetail(pf.id.toString(), m.c.ids.khsx);
      await m.skus.approve(pf.id.toString(), `ms-${tag}-${pf.id}`, bossId);

      expect((await m.c.prisma.planForm.findUniqueOrThrow({ where: { id: pf.id } })).status).toBe(
        PlanFormStatus.APPROVED,
      );
      expect((await rejectionsOf({ planFormId: pf.id })).map((r) => r.reason)).toEqual([
        'Lý do một',
        'Lý do hai',
      ]);
    });

    it('AC-7.4: lý do bỏ trống / "" / "   " -> lưu null (hiển thị "Không ghi lý do" ở FE)', async () => {
      const reasons: Array<string | undefined> = [undefined, '', '   '];
      for (const reason of reasons) {
        const pf = await m.mkPlanForm({
          status: PlanFormStatus.WAITING_BOSS_APPROVAL,
          manhForwarded: true,
          detailForwarded: true,
        });
        await m.skus.rejectByBoss(pf.id.toString(), reason, bossId);
        const rows = await rejectionsOf({ planFormId: pf.id });
        expect(rows).toHaveLength(1);
        expect(rows[0].reason).toBeNull();
      }
    });

    it('AC-7.7 ROLLBACK THẬT (SKU): ghi lịch sử lỗi -> SKU vẫn chờ Giám đốc, mốc 2 nhánh + quyết định duyệt nhánh còn nguyên, không dòng lịch sử, không tin "bị từ chối"', async () => {
      const pf = await m.mkPlanForm({
        status: PlanFormStatus.WAITING_BOSS_APPROVAL,
        manhForwarded: true,
        detailForwarded: true,
      });
      m.c.emitSpy.mockClear();

      const err = await m.skus.rejectByBoss(pf.id.toString(), 'ROLLBACK-3', bossId).then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).not.toBeNull();
      const after = await m.c.prisma.planForm.findUniqueOrThrow({ where: { id: pf.id } });
      expect(after.status).toBe(PlanFormStatus.WAITING_BOSS_APPROVAL);
      expect(after.manhForwardedAt).not.toBeNull();
      expect(after.detailForwardedAt).not.toBeNull();
      expect(after.bossRejectReason).toBeNull();
      expect(
        await m.c.prisma.planFormManhReview.count({
          where: { planFormId: pf.id, status: 'APPROVED' },
        }),
      ).toBe(1);
      expect(await rejectionsOf({ planFormId: pf.id })).toEqual([]);
      expect(m.c.emitted().filter((e) => e.type === 'SKU_REJECTED_BY_BOSS')).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('Đọc lịch sử: phân trang + nhật ký cũ + lỗi đầu vào (AC-7.8)', () => {
    it('120 dòng cùng cửa sổ ngày (có dòng trùng giờ) -> trang 50 + nextCursor, trang 2 không trùng / không sót, trang cuối kết thúc, mới nhất trước', async () => {
      const base = new Date('2031-03-15T03:00:00+07:00').getTime();
      const data = Array.from({ length: 120 }, (_, i) => ({
        kind: 'SKU',
        skusSnapshot: [
          {
            skuCode: `PG-${tag}-${i}`,
            skuName: 'n',
            quantity: null,
            poCode: null,
            customerName: null,
          },
        ],
        reason: `pg-${i}`,
        rejectedAt: new Date(base + Math.floor(i / 3) * 1000),
        rejectedById: bossId,
      }));
      await m.c.prisma.bossRejection.createMany({ data });
      const seen: string[] = [];
      let cursor: string | null = null;
      const sizes: number[] = [];
      for (let page = 0; page < 5; page += 1) {
        const q = `/boss/rejections?kind=SKU&from=2031-03-15&to=2031-03-15${cursor ? `&cursor=${cursor}` : ''}`;
        const res = await call(q);
        expect(res.status).toBe(200);
        const d = rowsOf(res);
        sizes.push(d.rows.length);
        seen.push(...d.rows.map((r) => String(r.id)));
        cursor = d.nextCursor;
        if (!cursor) break;
      }

      expect(sizes).toEqual([50, 50, 20]);
      expect(new Set(seen).size).toBe(120);
      const db = await m.c.prisma.bossRejection.findMany({
        where: { rejectedAt: { gte: new Date(base - 1000), lte: new Date(base + 100_000) } },
        orderBy: [{ rejectedAt: 'desc' }, { id: 'desc' }],
        select: { id: true },
      });
      expect(seen).toEqual(db.map((r) => r.id.toString()));
    });

    it('nhật ký cũ: lần từ chối SKU / lệnh TRƯỚC khi có bảng mới được đọc lại từ audit_logs (SKU: sku.boss_rejected; lệnh: WAITING_BOSS -> REJECTED, 3 SKU cùng lần gom thành 1 dòng)', async () => {
      const pf = await m.mkPlanForm({});
      const day = new Date('2026-01-10T10:00:00+07:00');
      await m.c.prisma.auditLog.create({
        data: {
          userId: bossId,
          action: 'CREATE',
          tableName: 'SkuHistory',
          recordId: pf.id.toString(),
          newValue: { event: 'sku.boss_rejected', note: 'Lý do cũ' },
          createdAt: day,
        },
      });
      const l = await newLenh(3, true);
      const decidedAt = new Date('2026-01-10T11:00:00+07:00');
      for (const id of l.itemIds) {
        await m.c.prisma.auditLog.create({
          data: {
            userId: bossId,
            action: 'UPDATE',
            tableName: 'ProductionInvoiceItem',
            recordId: id.toString(),
            oldValue: { prodApprovalStatus: 'WAITING_BOSS' },
            newValue: {
              prodApprovalStatus: 'REJECTED',
              rejectReason: 'Cũ lệnh',
              decidedAt: decidedAt.toISOString(),
              decidedById: bossId,
            },
            createdAt: decidedAt,
          },
        });
      }

      const sku = rowsOf(await call('/boss/rejections?kind=SKU&from=2026-01-10&to=2026-01-10'));
      const lenh = rowsOf(await call('/boss/rejections?kind=LENH&from=2026-01-10&to=2026-01-10'));

      const skuHit = sku.rows.find(
        (r) => (r.skus as Array<{ skuCode: string }>)[0]?.skuCode === pf.skuCode,
      );
      expect(skuHit).toMatchObject({ source: 'NHAT_KY', reason: 'Lý do cũ', kind: 'SKU' });
      expect(String(skuHit?.rejectedByName)).toContain('CKDG');
      const lenhHit = lenh.rows.find((r) =>
        (r.skus as Array<{ skuCode: string }>).some((s) => s.skuCode === l.skuCodes[0]),
      );
      expect(lenhHit).toMatchObject({
        source: 'NHAT_KY',
        reason: 'Cũ lệnh',
        kind: 'LENH',
        lenhDisplayCode: null,
      });
      expect((lenhHit?.skus as unknown[]).length).toBe(3);
    });

    it('kind sai / thiếu, ngày sai, from > to -> 400 câu tiếng Việt', async () => {
      const bad = async (q: string) => {
        const res = await call(`/boss/rejections${q}`);
        const text = JSON.stringify(res.body);
        return { status: res.status, vi: /[À-ỹ]/.test(text), text };
      };
      expect((await bad('')).status).toBe(400);
      expect((await bad('?kind=XYZ')).status).toBe(400);
      expect((await bad('?kind=SKU&from=abc')).status).toBe(400);
      const range = await bad('?kind=SKU&from=2031-03-16&to=2031-03-15');
      expect(range.status).toBe(400);
      expect(range.vi).toBe(true);
    });
  });
});
