import { BUSINESS_ROLES } from '../../src/common/constants/roles.constant';
import { MfgRole, MfgStage } from '../../src/generated/prisma/client';
import { StageHandoverService } from '../../src/modules/stage-handover/stage-handover.service';
import { BossDigestService } from '../../src/modules/boss/boss-digest.service';
import { BossOverviewService } from '../../src/modules/boss/boss-overview.service';
import { enqueueBossDigestItem } from '../../src/modules/notifications/boss-digest-queue.util';
import { ManSepCtx, createManSepCtx } from './man-sep.fixture';
import { raceWith, rowLockSql } from './p1-kcs.fixture';

/**
 * Gói màn Sếp việc 4 (tin 7 giờ sáng + hàng chờ "để biết") bằng SQL THẬT trên Postgres TEST: ON CONFLICT hàng chờ, FOR UPDATE SKIP LOCKED
 * gom 1 lần / ngày, mỗi Giám đốc đúng 1 tin / ngày, lỗi dựng tin -> báo Admin + thử lại + tự đóng, emit() chuyển 5 loại "để biết" vào
 * hàng chờ (kể cả rollback cùng transaction và lỗi ghi hàng chờ -> gửi lẻ + báo Admin). Giờ chạy truyền `now` (tác vụ nền tắt khi NODE_ENV=test).
 * Mỗi ca dùng 1 ngày VN riêng ở năm 2031 để không đụng lượt gom nào khác.
 */
describe('Gói màn Sếp - tin sáng Giám đốc + hàng chờ (integration, real Postgres)', () => {
  let m: ManSepCtx;
  let digest: BossDigestService;
  let overview: BossOverviewService;
  let boss: string;
  let boss2: string;
  const tag = `msts-${Date.now()}`;
  const FN = 'man_sep_test_fail_digest_queue';
  const TRG = 'man_sep_test_fail_digest_queue_trg';
  let seq = 0;

  beforeAll(async () => {
    m = await createManSepCtx(tag, { realEmit: true });
    digest = m.c.app.get(BossDigestService, { strict: false });
    overview = m.c.app.get(BossOverviewService, { strict: false });
    boss = m.c.ids.boss;
    boss2 = m.c.ids.boss2;
    await m.c.prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION ${FN}() RETURNS trigger AS $$
      BEGIN
        IF NEW."dedupeKey" LIKE 'FAILQ-%' THEN
          RAISE EXCEPTION 'man-sep-test: ghi hang cho loi';
        END IF;
        RETURN NEW;
      END; $$ LANGUAGE plpgsql`);
    await m.c.prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${TRG} ON "boss_digest_items"`);
    await m.c.prisma.$executeRawUnsafe(
      `CREATE TRIGGER ${TRG} BEFORE INSERT ON "boss_digest_items" FOR EACH ROW EXECUTE FUNCTION ${FN}()`,
    );
  }, 180_000);

  afterAll(async () => {
    if (!m) return;
    const p = m.c.prisma;
    await p.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${TRG} ON "boss_digest_items"`);
    await p.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${FN}()`);
    await p.bossDigestItem.deleteMany({ where: { dedupeKey: { contains: tag } } });
    // Mục hàng chờ do nơi phát THẬT (changeWorkshop / createOverride / áp file) sinh ra: khoá ngẫu nhiên, nhận ra bằng mã lệnh / tên file chứa `tag`.
    await p.bossDigestItem.deleteMany({
      where: { OR: [{ title: { contains: tag } }, { message: { contains: tag } }] },
    });
    await p.stageHandoverOverride.deleteMany({ where: { reason: { contains: tag } } });
    await p.notification.deleteMany({
      where: {
        OR: [
          { type: 'MORNING_BOSS_DIGEST_FAILED' },
          { type: 'BOSS_DIGEST_QUEUE_FAILED' },
          { type: 'CUTTING_WASTE_DEFAULT_CHANGED', recipients: { some: { userId: m.c.ids.qlsx } } },
        ],
        recipients: { some: { userId: { in: Object.values(m.c.ids) } } },
      },
    });
    await m.cleanup();
  }, 180_000);

  /** Mỗi ca 1 ngày riêng (2031-05-DD) + giờ giả 07:10 giờ VN. */
  const mkDay = (): { day: string; now: Date } => {
    seq += 1;
    const day = `2031-05-${String(seq).padStart(2, '0')}`;
    m.trackBossDigestDay(day);
    return { day, now: new Date(`${day}T07:10:00+07:00`) };
  };

  const enqueue = (key: string, title: string, type = 'PI_WORKSHOP_CHANGED') =>
    enqueueBossDigestItem(m.c.prisma, {
      type,
      dedupeKey: `${tag}-${key}`,
      entityType: 'PRODUCTION_INVOICE',
      entityId: key,
      title,
      message: `nội dung ${title}`,
    });

  const itemsOf = (key: string) =>
    m.c.prisma.bossDigestItem.findMany({
      where: { dedupeKey: `${tag}-${key}` },
      orderBy: { id: 'asc' },
    });

  const digestNotes = (day: string) =>
    m.c.prisma.notification.findMany({
      where: {
        type: 'MORNING_BOSS_DIGEST',
        dedupeKey: { startsWith: `MORNING_BOSS_DIGEST:${day}:` },
      },
      include: { recipients: true },
    });

  const recipientsOf = (notes: Awaited<ReturnType<typeof digestNotes>>, userId: string) =>
    notes.filter((n) => n.recipients.some((r) => r.userId === userId));

  // -------------------------------------------------------------------------------------------
  describe('Hàng chờ (ON CONFLICT ... WHERE digestKey IS NULL)', () => {
    it('AC-4.4: cùng (loại, khoá) khi CHƯA gom -> còn 1 mục, count tăng, firstAt giữ, nội dung mới nhất; mục ĐÃ gom thì tạo mục mới', async () => {
      const { day, now } = mkDay();
      await enqueue('conf1', 'Đổi xưởng lần 1');
      const first = (await itemsOf('conf1'))[0];
      await enqueue('conf1', 'Đổi xưởng lần 2');

      const merged = await itemsOf('conf1');
      expect(merged).toHaveLength(1);
      expect(merged[0]).toMatchObject({ count: 2, title: 'Đổi xưởng lần 2', digestKey: null });
      expect(merged[0].firstAt.getTime()).toBe(first.firstAt.getTime());
      expect(merged[0].lastAt.getTime()).toBeGreaterThanOrEqual(first.lastAt.getTime());

      await digest.buildAndSend(day, { now });
      expect((await itemsOf('conf1'))[0].digestKey).toBe(day);
      await enqueue('conf1', 'Đổi xưởng lần 3');

      const after = await itemsOf('conf1');
      expect(after).toHaveLength(2);
      expect(after.map((x) => [x.digestKey, x.count, x.title])).toEqual([
        [day, 2, 'Đổi xưởng lần 2'],
        [null, 1, 'Đổi xưởng lần 3'],
      ]);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('Gom + gửi (FOR UPDATE SKIP LOCKED, khoá boss-digest)', () => {
    it('AC-4.1 / 4.5: 2 Giám đốc -> mỗi người ĐÚNG 1 tin có đủ mục "để biết"; chạy lại cùng ngày không thêm tin; mục tạo SAU lượt gom vào tin hôm sau, không sửa tin hôm nay', async () => {
      const { day, now } = mkDay();
      const next = mkDay();
      await enqueue('d1', 'Đổi xưởng LSX-D1 (A → B)');
      await enqueue('d2', 'Áp file kế hoạch D2');

      const r1 = await digest.buildAndSend(day, { now });
      const r2 = await digest.buildAndSend(day, { now });

      expect(r1).toMatchObject({ locked: true, sent: true });
      expect(r1.recipients).toBeGreaterThanOrEqual(2);
      expect(r2.recipients).toBe(0);
      const notes = await digestNotes(day);
      for (const u of [boss, boss2]) {
        const mine = recipientsOf(notes, u);
        expect(mine).toHaveLength(1);
        expect(mine[0].message).toContain('Đổi xưởng LSX-D1 (A → B)');
        expect(mine[0].message).toContain('Áp file kế hoạch D2');
      }
      expect((await itemsOf('d1'))[0]).toMatchObject({ digestKey: day });
      expect((await itemsOf('d1'))[0].digestedAt).not.toBeNull();
      expect(await m.c.prisma.bossDigestRun.count({ where: { dayKey: day } })).toBe(1);

      // Mục tạo 07:30 (sau lượt gom hôm nay).
      await enqueue('d3', 'Mục muộn D3');
      await digest.buildAndSend(day, { now: new Date(`${day}T07:30:00+07:00`) });
      expect((await itemsOf('d3'))[0].digestKey).toBeNull();
      const today = recipientsOf(await digestNotes(day), boss);
      expect(today).toHaveLength(1);
      expect(today[0].message).not.toContain('Mục muộn D3');

      await digest.buildAndSend(next.day, { now: next.now });
      expect((await itemsOf('d3'))[0].digestKey).toBe(next.day);
      expect(recipientsOf(await digestNotes(next.day), boss)[0].message).toContain('Mục muộn D3');
    });

    it('SKIP LOCKED: mục đang bị giao dịch khác giữ khoá dòng thì bỏ qua (không chờ), mục còn lại vẫn gom; mục bị giữ vẫn chờ lượt sau', async () => {
      const { day, now } = mkDay();
      const after = mkDay();
      await enqueue('s1', 'Mục bị khoá S1');
      await enqueue('s2', 'Mục tự do S2');
      const locked = (await itemsOf('s1'))[0];

      const out = await raceWith(
        m.c.prisma,
        [rowLockSql('boss_digest_items', locked.id)],
        [() => digest.buildAndSend(day, { now })],
        { minWaiting: 0 },
      );

      expect(out[0].ok).toBe(true);
      expect(out[0].doneBeforeRelease).toBe(true);
      expect((await itemsOf('s1'))[0].digestKey).toBeNull();
      expect((await itemsOf('s2'))[0].digestKey).toBe(day);
      await digest.buildAndSend(after.day, { now: after.now });
      expect((await itemsOf('s1'))[0].digestKey).toBe(after.day);
    });

    it('2 lượt cùng lúc cùng ngày -> không mục nào gom 2 lần, mỗi Giám đốc vẫn đúng 1 tin, 1 dòng lượt chạy', async () => {
      const { day, now } = mkDay();
      await enqueue('c1', 'Mục đồng thời C1');

      const out = await Promise.allSettled([
        digest.buildAndSend(day, { now }),
        digest.buildAndSend(day, { now }),
      ]);

      expect(out.every((o) => o.status === 'fulfilled')).toBe(true);
      expect(await itemsOf('c1')).toHaveLength(1);
      const notes = await digestNotes(day);
      expect(recipientsOf(notes, boss)).toHaveLength(1);
      expect(recipientsOf(notes, boss2)).toHaveLength(1);
      expect(await m.c.prisma.bossDigestRun.count({ where: { dayKey: day } })).toBe(1);
    });

    it('Admin gửi lại (resend): dựng lại cho mọi Giám đốc, KHÔNG ra tin thứ 2, mục đã gom ở tin trước vẫn còn đủ (bẫy dedupe ghi đè 2026-11-18)', async () => {
      const { day, now } = mkDay();
      await enqueue('r1', 'Mục trước gửi lại R1');
      await digest.buildAndSend(day, { now });

      const res = await digest.resend(now);

      expect(res.sent).toBe(true);
      const notes = await digestNotes(day);
      for (const u of [boss, boss2]) {
        const mine = recipientsOf(notes, u);
        expect(mine).toHaveLength(1);
        expect(mine[0].message).toContain('Mục trước gửi lại R1');
      }
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('Lỗi dựng tin (AC-4.8)', () => {
    it('dựng lỗi -> mục KHÔNG bị đánh dấu đã gửi, Admin nhận đúng 1 tin lỗi; chưa tới 60 phút thì không thử lại; sau 60 phút gửi được, tin lỗi tự đóng, mục "để biết" đủ', async () => {
      const { day } = mkDay();
      const t0 = new Date(`${day}T07:10:00+07:00`);
      await enqueue('f1', 'Mục chờ lỗi F1');
      const spy = jest
        .spyOn(overview, 'getOverview')
        .mockRejectedValueOnce(new Error('loi gia lap man-sep'));

      const failed = await digest.runOnce(t0);
      const again = await digest.runOnce(new Date(t0.getTime() + 10 * 60_000));

      expect(failed).toBeNull();
      expect(again).toBeNull();
      expect(spy).toHaveBeenCalledTimes(1);
      expect((await itemsOf('f1'))[0].digestKey).toBeNull();
      expect(await m.c.prisma.bossDigestRun.count({ where: { dayKey: day } })).toBe(0);
      const adminNotes = await m.c.prisma.notification.findMany({
        where: {
          type: 'MORNING_BOSS_DIGEST_FAILED',
          dedupeKey: `MORNING_BOSS_DIGEST_FAILED:${day}`,
        },
        include: { recipients: true },
      });
      expect(adminNotes).toHaveLength(1);
      expect(adminNotes[0].message).toContain('loi gia lap man-sep');
      const adminOpen = () =>
        adminNotes[0].recipients.filter((r) => r.userId === m.c.ids.admin && r.resolvedAt === null);
      expect(adminOpen()).toHaveLength(1);

      const ok = await digest.runOnce(new Date(t0.getTime() + 61 * 60_000));

      expect(ok).toMatchObject({ locked: true, sent: true });
      expect((await itemsOf('f1'))[0].digestKey).toBe(day);
      expect(recipientsOf(await digestNotes(day), boss)[0].message).toContain('Mục chờ lỗi F1');
      const closed = await m.c.prisma.notificationRecipient.findFirst({
        where: { notificationId: adminNotes[0].id, userId: m.c.ids.admin },
      });
      expect(closed?.resolvedAt).not.toBeNull();
    });

    it('06:59 giờ VN không chạy; 07:00 chạy', async () => {
      const { day } = mkDay();
      await enqueue('h1', 'Mục giờ H1');

      const early = await digest.runOnce(new Date(`${day}T06:59:00+07:00`));
      expect(early).toBeNull();
      expect((await itemsOf('h1'))[0].digestKey).toBeNull();

      const onTime = await digest.runOnce(new Date(`${day}T07:00:00+07:00`));
      expect(onTime).toMatchObject({ locked: true, sent: true });
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('emit(): 5 loại "để biết" vào hàng chờ, không gửi lẻ cho Giám đốc (AC-4.3 / 4.4)', () => {
    const recipientsNote = async (type: string, userId: string, since: Date) =>
      m.c.prisma.notification.count({
        where: { type, createdAt: { gte: since }, recipients: { some: { userId } } },
      });

    it('CUTTING_WASTE_DEFAULT_CHANGED: QLSX vẫn nhận tin lẻ, cả 2 Giám đốc KHÔNG nhận lẻ; có đúng 1 mục hàng chờ', async () => {
      const since = new Date(Date.now() - 1000);
      const key = `${tag}-cw`;

      await m.c.notifications.emit('CUTTING_WASTE_DEFAULT_CHANGED', {
        params: { actorName: 'KHSX thu', previous: 1, next: 2 },
        dedupeKey: key,
        entityId: 'cw',
        actorId: m.c.ids.khsx,
      });

      expect(await recipientsNote('CUTTING_WASTE_DEFAULT_CHANGED', m.c.ids.qlsx, since)).toBe(1);
      expect(await recipientsNote('CUTTING_WASTE_DEFAULT_CHANGED', boss, since)).toBe(0);
      expect(await recipientsNote('CUTTING_WASTE_DEFAULT_CHANGED', boss2, since)).toBe(0);
      const q = await m.c.prisma.bossDigestItem.findMany({ where: { dedupeKey: key } });
      expect(q).toHaveLength(1);
      expect(q[0]).toMatchObject({ type: 'CUTTING_WASTE_DEFAULT_CHANGED', digestKey: null });
      // Phát lại cùng khoá -> vẫn 1 mục, count 2 (không gửi lẻ lần 2).
      await m.c.notifications.emit('CUTTING_WASTE_DEFAULT_CHANGED', {
        params: { actorName: 'KHSX thu', previous: 2, next: 3 },
        dedupeKey: key,
        entityId: 'cw',
        actorId: m.c.ids.khsx,
      });
      const q2 = await m.c.prisma.bossDigestItem.findMany({ where: { dedupeKey: key } });
      expect(q2).toHaveLength(1);
      expect(q2[0].count).toBe(2);
    });

    it('ghi hàng chờ CÙNG transaction: rollback thao tác chính thì không còn mục (không mất, không thừa)', async () => {
      const key = `${tag}-rb`;

      const err = await m.c.prisma
        .$transaction(async (tx) => {
          await m.c.notifications.emit('CUTTING_WASTE_DEFAULT_CHANGED', {
            params: { actorName: 'KHSX thu', previous: 1, next: 2 },
            dedupeKey: key,
            entityId: 'rb',
            tx,
          });
          expect(await tx.bossDigestItem.count({ where: { dedupeKey: key } })).toBe(1);
          throw new Error('huy thao tac chinh');
        })
        .then(
          () => null,
          (e: unknown) => e,
        );

      expect(err).not.toBeNull();
      expect(await m.c.prisma.bossDigestItem.count({ where: { dedupeKey: key } })).toBe(0);
    });

    it('ghi hàng chờ LỖI (ngoài tx) -> không nuốt im: Giám đốc nhận tin lẻ như cũ + Admin nhận BOSS_DIGEST_QUEUE_FAILED', async () => {
      const since = new Date(Date.now() - 1000);

      await m.c.notifications.emit('CUTTING_WASTE_DEFAULT_CHANGED', {
        params: { actorName: 'KHSX thu', previous: 1, next: 2 },
        dedupeKey: `FAILQ-${tag}`,
        entityId: 'fq',
        actorId: m.c.ids.khsx,
      });

      expect(await recipientsNote('CUTTING_WASTE_DEFAULT_CHANGED', boss, since)).toBe(1);
      expect(await recipientsNote('CUTTING_WASTE_DEFAULT_CHANGED', boss2, since)).toBe(1);
      expect(await recipientsNote('BOSS_DIGEST_QUEUE_FAILED', m.c.ids.admin, since)).toBe(1);
      expect(await m.c.prisma.bossDigestItem.count({ where: { dedupeKey: `FAILQ-${tag}` } })).toBe(
        0,
      );
    });

    it('PURCHASE_DEMAND_DROPPED: người mua vẫn nhận tin lẻ, Giám đốc vào hàng chờ', async () => {
      const since = new Date(Date.now() - 1000);
      const key = `${tag}-pd`;

      await m.c.notifications.emit('PURCHASE_DEMAND_DROPPED', {
        params: {
          piCode: 'LSX-PD',
          materialCode: 'VT-PD',
          materialName: 'Day thu',
          neededQty: 5,
          signedQty: 8,
          buyerIds: [m.c.ids.mua],
        },
        dedupeKey: key,
        entityId: 'pd',
      });

      expect(await recipientsNote('PURCHASE_DEMAND_DROPPED', m.c.ids.mua, since)).toBe(1);
      expect(await recipientsNote('PURCHASE_DEMAND_DROPPED', boss, since)).toBe(0);
      expect(await m.c.prisma.bossDigestItem.count({ where: { dedupeKey: key } })).toBe(1);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('Xem nhanh: số việc chờ duyệt (AC-3.2)', () => {
    it('2 SKU chờ + 1 đợt gộp 3 SKU + 1 lệnh thường 1 SKU chờ -> tăng đúng: skuNew +2, lệnh +2, SKU +4, tổng +6; khớp 3 khoá work-queue', async () => {
      const base = (await overview.getOverview()).pendingApprovals;
      for (let i = 0; i < 2; i += 1) {
        await m.mkPlanForm({
          status: 'WAITING_BOSS_APPROVAL',
          manhForwarded: true,
          detailForwarded: true,
        });
      }
      await m.mkLenh({
        workshopId: m.L.wsX.id,
        merged: true,
        skus: [{ qty: 1 }, { qty: 1 }, { qty: 1 }],
      });
      await m.mkLenh({ workshopId: m.L.wsX.id, skus: [{ qty: 1 }] });

      const now = (await overview.getOverview()).pendingApprovals;

      expect({
        skuNew: now.skuNew - base.skuNew,
        lenh: now.productionOrders.lenh - base.productionOrders.lenh,
        sku: now.productionOrders.sku - base.productionOrders.sku,
        total: now.total - base.total,
      }).toEqual({ skuNew: 2, lenh: 2, sku: 4, total: 6 });
      expect(now.total).toBe(
        now.skuNew + now.productionOrders.sku + now.deadlineChange + now.orderCancel,
      );
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('Nơi phát THẬT của tin "để biết" (AC-4.3 / 4.4 / 4.16): ai nhận lẻ, mục hàng chờ, tin sáng hôm sau', () => {
    let khsx2: string;
    let bossMfg: string;
    let qlsx2: string;

    beforeAll(async () => {
      // QLSX thứ 2 cùng xưởng: người mở chặn (actor) không nhận tin của chính mình, QLSX khác nhận.
      qlsx2 = await m.c.addUser('qlsx2', {
        role: BUSINESS_ROLES.PRODUCTION_MANAGER,
        mfg: MfgRole.PRODUCTION_MANAGER,
        ws: true,
      });
      khsx2 = await m.c.addUser('khsx2', { role: BUSINESS_ROLES.PRODUCTION_PLANNER });
      // Giám đốc CÓ mfgRole: không mở được phân hệ Giám đốc nên không thuộc tập nhận tin sáng -> vẫn nhận tin lẻ như cũ (AC-4.16).
      bossMfg = await m.c.addUser('bossMfg', { role: BUSINESS_ROLES.BOSS, mfg: MfgRole.PHOI });
    });

    const got = (type: string, userId: string, since: Date) =>
      m.c.prisma.notification.count({
        where: { type, createdAt: { gte: since }, recipients: { some: { userId } } },
      });

    /** Chạy 1 lượt tin sáng ngày riêng và trả tin của 1 người. */
    const morningOf = async (userId: string) => {
      const { day, now } = mkDay();
      await digest.buildAndSend(day, { now });
      return recipientsOf(await digestNotes(day), userId);
    };

    it('AC-4.3: KHSX đổi xưởng THẬT (changeWorkshop) -> Giám đốc không nhận lẻ, KHSX khác + QLSX xưởng cũ nhận, người bấm không nhận, BOSS có mfgRole vẫn nhận lẻ; có đúng 1 mục hàng chờ nêu mã lệnh + xưởng cũ -> mới; tin sáng hôm sau có dòng "Đổi xưởng"', async () => {
      const since = new Date(Date.now() - 1000);
      const l = await m.mkLenh({ workshopId: m.L.wsX.id, skus: [{ qty: 3 }] });

      await m.pis.changeWorkshop(
        l.piId.toString(),
        m.L.wsY.id.toString(),
        `Ly do ${tag}`,
        m.c.ids.khsx,
      );

      expect(await got('PI_WORKSHOP_CHANGED', khsx2, since)).toBe(1);
      expect(await got('PI_WORKSHOP_CHANGED', m.c.ids.qlsx, since)).toBe(1);
      expect(await got('PI_WORKSHOP_CHANGED', m.c.ids.khsx, since)).toBe(0);
      expect(await got('PI_WORKSHOP_CHANGED', boss, since)).toBe(0);
      expect(await got('PI_WORKSHOP_CHANGED', boss2, since)).toBe(0);
      expect(await got('PI_WORKSHOP_CHANGED', bossMfg, since)).toBe(1);
      const q = await m.c.prisma.bossDigestItem.findMany({
        where: { type: 'PI_WORKSHOP_CHANGED', entityId: l.piId.toString() },
      });
      expect(q).toHaveLength(1);
      expect(q[0].title).toBe(`${l.code}: đổi xưởng ${m.L.wsX.name} → ${m.L.wsY.name}`);
      expect(q[0].digestKey).toBeNull();

      const mine = await morningOf(boss);
      expect(mine).toHaveLength(1);
      expect(mine[0].message).toContain('Đổi xưởng');
      expect(mine[0].message).toContain(l.code);
      // BOSS có mfgRole không nhận tin sáng.
      expect(
        await m.c.prisma.notification.count({
          where: {
            type: 'MORNING_BOSS_DIGEST',
            dedupeKey: { endsWith: `:${bossMfg}` },
          },
        }),
      ).toBe(0);
    });

    it('AC-4.4 STAGE_HANDOVER_OVERRIDE: QLSX mở chặn THẬT (createOverride tổ Phôi) -> QLSX khác nhận lẻ (người mở chặn không), Giám đốc không, BOSS có mfgRole vẫn nhận; có 1 mục hàng chờ mang mã lệnh', async () => {
      const prevSeg = process.env.SEGMENT_STOCK_ENABLED;
      const prevHand = process.env.STAGE_HANDOVER_ENABLED;
      process.env.SEGMENT_STOCK_ENABLED = 'true';
      process.env.STAGE_HANDOVER_ENABLED = 'true';
      try {
        const handover = m.c.app.get(StageHandoverService, { strict: false });
        const l = await m.mkLenh({ workshopId: m.L.wsX.id, skus: [{ qty: 3 }] });
        const mat = await m.mkMaterial('SH', 'mm');
        const since = new Date(Date.now() - 1000);

        await handover.createOverride(
          {
            productionInvoiceId: l.piId.toString(),
            stage: MfgStage.PHOI,
            materialId: mat.id.toString(),
            qty: 500,
            reason: `Mo chan ${tag}`,
          },
          { id: m.c.ids.qlsx, roles: ['PRODUCTION_MANAGER'] },
        );

        expect(await got('STAGE_HANDOVER_OVERRIDE', qlsx2, since)).toBe(1);
        expect(await got('STAGE_HANDOVER_OVERRIDE', m.c.ids.qlsx, since)).toBe(0);
        expect(await got('STAGE_HANDOVER_OVERRIDE', boss, since)).toBe(0);
        expect(await got('STAGE_HANDOVER_OVERRIDE', boss2, since)).toBe(0);
        expect(await got('STAGE_HANDOVER_OVERRIDE', bossMfg, since)).toBe(1);
        const q = await m.c.prisma.bossDigestItem.findMany({
          where: { type: 'STAGE_HANDOVER_OVERRIDE', entityId: l.piId.toString() },
        });
        expect(q).toHaveLength(1);
        expect(q[0].title).toContain(l.code);
      } finally {
        process.env.SEGMENT_STOCK_ENABLED = prevSeg ?? 'false';
        process.env.STAGE_HANDOVER_ENABLED = prevHand ?? 'false';
      }
    });

    it('AC-4.4 PLAN_FILE_APPLIED (đúng tham số nơi phát của plan-file-import): không Giám đốc nào nhận lẻ, BOSS có mfgRole vẫn nhận, mục hàng chờ có trong tin sáng của Giám đốc', async () => {
      const since = new Date(Date.now() - 1000);
      const fileName = `ke-hoach-${tag}.xlsx`;

      await m.c.notifications.emit('PLAN_FILE_APPLIED', {
        actorId: m.c.ids.khsx,
        params: {
          fileName,
          actorName: 'KHSX thu',
          lenhCount: 2,
          skuCount: 3,
          late: [{ lenhCode: 'LSX-AF1', days: 4 }],
        },
      });

      expect(await got('PLAN_FILE_APPLIED', boss, since)).toBe(0);
      expect(await got('PLAN_FILE_APPLIED', boss2, since)).toBe(0);
      expect(await got('PLAN_FILE_APPLIED', m.c.ids.khsx, since)).toBe(0);
      expect(await got('PLAN_FILE_APPLIED', bossMfg, since)).toBe(1);
      const q = await m.c.prisma.bossDigestItem.findMany({
        where: { type: 'PLAN_FILE_APPLIED', message: { contains: fileName } },
      });
      expect(q).toHaveLength(1);
      expect(q[0].digestKey).toBeNull();

      const mine = await morningOf(boss2);
      expect(mine).toHaveLength(1);
      expect(mine[0].message).toContain('Áp file Kế hoạch SX');
    });
  });
});
