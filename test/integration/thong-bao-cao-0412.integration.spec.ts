import { HttpException } from '@nestjs/common';
import {
  NotificationCategory,
  NotificationSeverity,
  PurchaseProposalStatus,
} from '../../src/generated/prisma/client';
import { BUSINESS_ROLES } from '../../src/common/constants/roles.constant';
import { ListNotificationsQueryDto } from '../../src/modules/notifications/dto/list-notifications-query.dto';
import { NotificationsService } from '../../src/modules/notifications/notifications.service';
import { PurchaseProposalsService } from '../../src/modules/purchase-proposals/purchase-proposals.service';
import { notifyPurchaseDemandDropped } from '../../src/modules/purchase-proposals/purchase-proposal-notify.util';
import { notifyPurchaseOrderQtyReset } from '../../src/common/utils/purchase-recompute.util';
import { WorkQueueService } from '../../src/modules/work-queue/work-queue.service';
import { P1Harness, P1World, createHarness } from './p1-kcs.fixture';

/**
 * Sửa lỗi "thông báo / số đỏ" mức Cao (04/12/2026) trên Postgres TEST thật.
 *  (a) A: số đỏ Mua hàng (purchaserPending) theo người mua + số đỏ Spec Sắt / Spec Phụ kiện (origin NULL).
 *  (b) B: NotificationsService.resolveByDedupeKey.
 *  (c) C: NotificationsService.manualResolve + cờ manualResolvable của findMyNotifications.
 *  (d) D: tự đóng 4 loại ACTION_REQUIRED khi việc xong (ca dựng được: updateOrderQty, bossApprove, đề xuất sang PURCHASED).
 *
 * Số đỏ đếm TOÀN BẢNG nên mọi ca đo bằng CHÊNH LỆCH (trước / sau khi dựng dữ liệu của ca), không dùng số tuyệt đối.
 * Hàm chưa có trong code được gọi qua kiểu cấu trúc `NewApi`: code cũ đỏ với "is not a function", không vỡ biên dịch.
 */

interface NewApi {
  resolveByDedupeKey(type: string, dedupeKey: string): Promise<void>;
  manualResolve(id: string, userId: string): Promise<{ id: string; isResolved: boolean }>;
}

const MSG_NOT_MANUAL = 'Thông báo này tự đóng khi việc xong, không đóng tay được';
const MSG_NOT_FOUND = 'Không tìm thấy thông báo';
const FOUR_TYPES = [
  'PURCHASE_DEMAND_DROPPED',
  'PURCHASE_ORDER_QTY_RESET',
  'PURCHASE_RECEIVE_WAREHOUSE_CHANGED',
  'PO_CANCEL_REPLAN_KEPT',
] as const;

describe('Thông báo / số đỏ mức Cao 04/12 (integration, real Postgres)', () => {
  let h: P1Harness;
  let w: P1World;
  let queue: WorkQueueService;
  let proposals: PurchaseProposalsService;
  let api: NewApi;
  let notifications: NotificationsService;
  const tag = `tbc-${Date.now()}`;
  let seq = 0;
  const key = (t: string) => `${tag}-${t}-${(seq += 1)}`;
  const proposalIds: bigint[] = [];
  const planFormIds: bigint[] = [];

  const attempt = async (fn: () => Promise<unknown>): Promise<unknown> => {
    try {
      await fn();
      return null;
    } catch (e) {
      return e;
    }
  };
  const expectHttp = (err: unknown, status: number, message: string) => {
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(status);
    expect((err as HttpException).message).toBe(message);
  };

  const mkMaterial = async (t: string, buyerId: string | null) => {
    const m = await h.prisma.material.create({
      data: { code: w.code(`TBC-${t}`), name: `VT ${t}`, unit: 'cai', buyerId },
    });
    w.ids.materials.push(m.id);
    return m.id;
  };

  /** Đề xuất mua dựng thẳng bằng Prisma: mỗi phần tử `lines` = 1 dòng (vật tư, trạng thái). */
  const mkProposal = async (
    lines: Array<{ materialId: bigint; status: PurchaseProposalStatus; buyQty?: number }>,
    opts: { status?: PurchaseProposalStatus; piId?: bigint } = {},
  ) => {
    const p = await h.prisma.purchaseProposal.create({
      data: {
        warehouseCode: tag,
        status: opts.status ?? PurchaseProposalStatus.NEW,
        ...(opts.piId ? { productionInvoiceId: opts.piId } : {}),
        items: {
          create: lines.map((l) => ({
            materialId: l.materialId,
            buyQty: l.buyQty ?? 5,
            status: l.status,
          })),
        },
      },
      include: { items: { orderBy: { id: 'asc' } } },
    });
    proposalIds.push(p.id);
    return p;
  };

  const queueCount = async (
    user: { id: string; roles: string[] },
    keyName: string,
  ): Promise<number> => {
    const res = await queue.getWorkQueue({ ...user, warehouseScope: null });
    return res.counts[keyName] ?? 0;
  };

  /** Dòng Notification dựng thẳng bằng Prisma (không qua emit) - cho ca cần loại / người nhận tuỳ ý. */
  const mkNotif = async (
    type: string,
    userIds: string[],
    opts: { dedupeKey?: string; entityId?: string; entityType?: string } = {},
  ) => {
    const n = await h.prisma.notification.create({
      data: {
        type,
        category: NotificationCategory.ACTION_REQUIRED,
        severity: NotificationSeverity.WARNING,
        title: `tieu de ${type}`,
        message: 'noi dung',
        entityType: opts.entityType ?? 'PRODUCTION_INVOICE',
        entityId: opts.entityId ?? '1',
        dedupeKey: opts.dedupeKey ?? null,
        recipients: { create: userIds.map((userId) => ({ userId })) },
      },
    });
    return n.id;
  };

  const recipients = (notificationId: string) =>
    h.prisma.notificationRecipient.findMany({
      where: { notificationId },
      orderBy: { userId: 'asc' },
    });
  const openCount = async (notificationId: string) =>
    (await recipients(notificationId)).filter((r) => r.resolvedAt === null).length;
  const idByKey = async (type: string, dedupeKey: string): Promise<string> => {
    const n = await h.prisma.notification.findFirst({ where: { type, dedupeKey } });
    if (!n) throw new Error(`Không thấy thông báo ${type} / ${dedupeKey}`);
    return n.id;
  };

  beforeAll(async () => {
    h = await createHarness({ realEmit: true });
    w = new P1World(h, tag);
    await w.init();
    queue = h.moduleRef.get(WorkQueueService, { strict: false });
    proposals = h.moduleRef.get(PurchaseProposalsService, { strict: false });
    notifications = h.moduleRef.get(NotificationsService, { strict: false });
    api = notifications;
  }, 120_000);

  afterAll(async () => {
    if (!h) return;
    const p = h.prisma;
    if (w) {
      const idStrings = proposalIds.map((i) => i.toString());
      await p.notification.deleteMany({
        where: { entityType: 'PURCHASE_PROPOSAL', entityId: { in: idStrings } },
      });
      await p.auditLog.deleteMany({ where: { recordId: { in: idStrings } } });
      await p.purchaseProposalItem.deleteMany({ where: { proposalId: { in: proposalIds } } });
      await p.purchaseProposal.deleteMany({ where: { id: { in: proposalIds } } });
      await p.planFormManhReview.deleteMany({ where: { planFormId: { in: planFormIds } } });
      await p.planFormDetailReview.deleteMany({ where: { planFormId: { in: planFormIds } } });
      await p.planForm.deleteMany({ where: { id: { in: planFormIds } } });
      await w.cleanup();
    }
    await h.close();
  }, 120_000);

  // =====================================================================================
  describe('A1. purchaserPending = số đề xuất có dòng chờ của MÌNH (hoặc dòng chưa gán người mua)', () => {
    it('2 người mua + dòng chưa gán + đề xuất PURCHASED + đề xuất nhiều dòng', async () => {
      const buyerA = await w.makeUser('buyA');
      const buyerB = await w.makeUser('buyB');
      const a = { id: buyerA, roles: [BUSINESS_ROLES.PURCHASER] };
      const b = { id: buyerB, roles: [BUSINESS_ROLES.PURCHASER] };
      const before = {
        a: await queueCount(a, 'purchaserPending'),
        b: await queueCount(b, 'purchaserPending'),
      };
      const matA1 = await mkMaterial('A1', buyerA);
      const matA2 = await mkMaterial('A2', buyerA);
      const matA3 = await mkMaterial('A3', buyerA);
      const matB1 = await mkMaterial('B1', buyerB);
      const matFree = await mkMaterial('FREE', null);
      const S = PurchaseProposalStatus;
      // Đề xuất 1: 3 dòng chờ của A (NEW / QUOTING / SUBMITTED) -> tính 1 cho A, 0 cho B.
      await mkProposal([
        { materialId: matA1, status: S.NEW },
        { materialId: matA2, status: S.QUOTING },
        { materialId: matA3, status: S.SUBMITTED },
      ]);
      // Đề xuất 2: 1 dòng REJECTED của B -> 1 cho B, 0 cho A.
      await mkProposal([{ materialId: matB1, status: S.REJECTED }]);
      // Đề xuất 3: dòng vật tư chưa gán người mua -> ai cũng xử lý được: +1 cho cả A và B.
      await mkProposal([{ materialId: matFree, status: S.NEW }]);
      // Đề xuất 4: PURCHASED (dòng PURCHASED của A) -> không tính.
      await mkProposal([{ materialId: matA1, status: S.PURCHASED }], { status: S.PURCHASED });
      // Đề xuất 5: chỉ dòng PURCHASING (đã duyệt, chờ nhận) của A -> không tính.
      await mkProposal([{ materialId: matA2, status: S.PURCHASING }], { status: S.PURCHASING });

      const after = {
        a: await queueCount(a, 'purchaserPending'),
        b: await queueCount(b, 'purchaserPending'),
      };
      // Người A: đề xuất 1 + 3 = 2. Người B: đề xuất 2 + 3 = 2. (Code cũ đếm DÒNG của mọi người: 5 / 5.)
      expect(after.a - before.a).toBe(2);
      expect(after.b - before.b).toBe(2);
    });

    it('dòng của người mua khác không tính cho mình', async () => {
      const mine = await w.makeUser('buyMine');
      const other = await w.makeUser('buyOther');
      const user = { id: mine, roles: [BUSINESS_ROLES.PURCHASER] };
      const before = await queueCount(user, 'purchaserPending');
      const matOther = await mkMaterial('OTH', other);
      await mkProposal([{ materialId: matOther, status: PurchaseProposalStatus.NEW }]);
      expect((await queueCount(user, 'purchaserPending')) - before).toBe(0);
    });
  });

  // =====================================================================================
  describe('A2. specSteelQuota / specDetailQuota đếm cả SKU origin NULL', () => {
    type Kind = 'SAT' | 'DAY_SON';
    type Case = {
      name: string;
      origin: string | null;
      review?: 'none' | 'submitted' | 'REJECTED' | 'APPROVED';
      expected: 0 | 1;
    };
    const cases: Case[] = [
      { name: 'origin NULL, chưa có review', origin: null, expected: 1 },
      {
        name: 'origin NULL, review đã nộp chờ duyệt (status null)',
        origin: null,
        review: 'submitted',
        expected: 0,
      },
      {
        name: 'origin NULL, review REJECTED',
        origin: null,
        review: 'REJECTED',
        expected: 1,
      },
      { name: 'origin NULL, review APPROVED', origin: null, review: 'APPROVED', expected: 0 },
      {
        name: "origin 'PRODUCTION_CONFIRM', chưa có review",
        origin: 'PRODUCTION_CONFIRM',
        expected: 0,
      },
      {
        name: "origin 'PRODUCTION_CONFIRM', review REJECTED",
        origin: 'PRODUCTION_CONFIRM',
        review: 'REJECTED',
        expected: 0,
      },
      { name: "origin khác ('KHAC'), chưa có review", origin: 'KHAC', expected: 1 },
    ];

    const run = async (kind: Kind, c: Case) => {
      const role =
        kind === 'SAT'
          ? BUSINESS_ROLES.SPEC_STEEL_STAFF
          : BUSINESS_ROLES.SPEC_ACCESSORY_PACKAGING_STAFF;
      const queueKey = kind === 'SAT' ? 'specSteelQuota' : 'specDetailQuota';
      const user = { id: w.admin, roles: [role] };
      const before = await queueCount(user, queueKey);
      const pf = await h.prisma.planForm.create({
        data: { mfgProductId: w.mfgProductId, createdById: w.admin, origin: c.origin },
      });
      planFormIds.push(pf.id);
      if (c.review && c.review !== 'none') {
        const status = c.review === 'submitted' ? null : c.review;
        if (kind === 'SAT') {
          await h.prisma.planFormManhReview.create({
            data: { planFormId: pf.id, group: 'SAT', status },
          });
        } else {
          await h.prisma.planFormDetailReview.create({
            data: { planFormId: pf.id, group: 'DAY_SON', status },
          });
        }
      }
      const after = await queueCount(user, queueKey);
      return after - before;
    };

    it.each(cases)('Spec Sắt (SAT): $name -> +$expected', async (c) => {
      expect(await run('SAT', c)).toBe(c.expected);
    });
    it.each(cases)('Spec Phụ kiện (DAY_SON): $name -> +$expected', async (c) => {
      expect(await run('DAY_SON', c)).toBe(c.expected);
    });

    it('review của nhóm khác (DAY / VAT_TU_PHU_KIEN) không che số đỏ nhóm mình', async () => {
      const pf = await h.prisma.planForm.create({
        data: { mfgProductId: w.mfgProductId, createdById: w.admin, origin: null },
      });
      planFormIds.push(pf.id);
      const steel = { id: w.admin, roles: [BUSINESS_ROLES.SPEC_STEEL_STAFF] };
      const detail = { id: w.admin, roles: [BUSINESS_ROLES.SPEC_ACCESSORY_PACKAGING_STAFF] };
      const s0 = await queueCount(steel, 'specSteelQuota');
      const d0 = await queueCount(detail, 'specDetailQuota');
      await h.prisma.planFormManhReview.create({
        data: { planFormId: pf.id, group: 'DAY', status: 'APPROVED' },
      });
      await h.prisma.planFormDetailReview.create({
        data: { planFormId: pf.id, group: 'VAT_TU_PHU_KIEN', status: 'APPROVED' },
      });
      // Thêm review nhóm khác không đổi số đếm của PlanForm (vẫn chưa có review SAT / DAY_SON).
      expect(await queueCount(steel, 'specSteelQuota')).toBe(s0);
      expect(await queueCount(detail, 'specDetailQuota')).toBe(d0);
      expect(s0).toBeGreaterThanOrEqual(1);
      expect(d0).toBeGreaterThanOrEqual(1);
    });
  });

  // =====================================================================================
  describe('B. resolveByDedupeKey', () => {
    it('đóng đúng (type, dedupeKey): thông báo cùng type khác khoá và cùng khoá khác type vẫn mở', async () => {
      const u1 = await w.makeUser('rk1');
      const u2 = await w.makeUser('rk2');
      const k1 = key('k1');
      const k2 = key('k2');
      const n1 = await mkNotif('PURCHASE_ORDER_QTY_RESET', [u1, u2], { dedupeKey: k1 });
      const n2 = await mkNotif('PURCHASE_ORDER_QTY_RESET', [u1, u2], { dedupeKey: k2 });
      const n3 = await mkNotif('PURCHASE_DEMAND_DROPPED', [u1], { dedupeKey: k1 });

      await api.resolveByDedupeKey('PURCHASE_ORDER_QTY_RESET', k1);

      expect(await openCount(n1)).toBe(0);
      expect((await recipients(n1)).every((r) => r.resolvedAt instanceof Date)).toBe(true);
      expect(await openCount(n2)).toBe(2);
      expect(await openCount(n3)).toBe(1);
    });

    it('không có thông báo khớp thì không lỗi; gọi lại lần 2 không lỗi', async () => {
      const u1 = await w.makeUser('rk3');
      const k = key('k3');
      const n = await mkNotif('PURCHASE_ORDER_QTY_RESET', [u1], { dedupeKey: k });
      await expect(
        Promise.resolve().then(() =>
          api.resolveByDedupeKey('PURCHASE_ORDER_QTY_RESET', key('none')),
        ),
      ).resolves.toBeUndefined();
      await api.resolveByDedupeKey('PURCHASE_ORDER_QTY_RESET', k);
      await expect(
        Promise.resolve().then(() => api.resolveByDedupeKey('PURCHASE_ORDER_QTY_RESET', k)),
      ).resolves.toBeUndefined();
      expect(await openCount(n)).toBe(0);
    });

    it('dùng được trong transaction của caller (tx)', async () => {
      const u1 = await w.makeUser('rk4');
      const k = key('k4');
      const n = await mkNotif('PURCHASE_ORDER_QTY_RESET', [u1], { dedupeKey: k });
      await h.prisma.$transaction(async (tx) => {
        await (
          notifications as unknown as {
            resolveByDedupeKey(type: string, k: string, tx: unknown): Promise<void>;
          }
        ).resolveByDedupeKey('PURCHASE_ORDER_QTY_RESET', k, tx);
      });
      expect(await openCount(n)).toBe(0);
    });
  });

  // =====================================================================================
  describe('C. manualResolve (service) + manualResolvable', () => {
    let u1: string;
    let u2: string;
    let outsider: string;

    beforeAll(async () => {
      u1 = await w.makeUser('mr1');
      u2 = await w.makeUser('mr2');
      outsider = await w.makeUser('mr3');
    });

    /** Phát thông báo thật bằng emit tới 2 người nhận (userIds qua buyerIds). */
    const emitQtyReset = async (dedupeKey: string) => {
      await notifications.emit('PURCHASE_ORDER_QTY_RESET', {
        entityId: '987654',
        dedupeKey,
        params: {
          piCode: 'P1PI-X',
          materialCode: 'VT-X',
          oldOrderQty: 10,
          newBuyQty: 4,
          slipPrinted: false,
          buyerIds: [u1, u2],
        },
      });
      return idByKey('PURCHASE_ORDER_QTY_RESET', dedupeKey);
    };

    it('người nhận đóng tay: trả DTO của mình isResolved=true, đóng cho MỌI người nhận; lần 2 vẫn OK', async () => {
      const id = await emitQtyReset(key('c1'));
      expect(await openCount(id)).toBe(2);

      const dto = await api.manualResolve(id, u1);
      expect(dto.id).toBe(id);
      expect(dto.isResolved).toBe(true);
      const rows = await recipients(id);
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.resolvedAt instanceof Date)).toBe(true);
      const firstStamp = rows.map((r) => r.resolvedAt?.getTime());

      const again = await api.manualResolve(id, u1);
      expect(again.isResolved).toBe(true);
      // Người nhận còn lại (u2) gọi sau cũng OK, không đổi mốc đóng.
      expect((await api.manualResolve(id, u2)).isResolved).toBe(true);
      expect((await recipients(id)).map((r) => r.resolvedAt?.getTime())).toEqual(firstStamp);
    });

    it('người nhận đã lưu trữ (archivedAt) vẫn đóng tay được', async () => {
      const id = await emitQtyReset(key('c2'));
      await h.prisma.notificationRecipient.update({
        where: { notificationId_userId: { notificationId: id, userId: u2 } },
        data: { archivedAt: new Date() },
      });
      const dto = await api.manualResolve(id, u2);
      expect(dto.isResolved).toBe(true);
      expect(await openCount(id)).toBe(0);
    });

    it.each(FOUR_TYPES)('%s: đóng tay được', async (type) => {
      const id = await mkNotif(type, [u1, u2], { dedupeKey: key(`c-${type}`) });
      expect((await api.manualResolve(id, u1)).isResolved).toBe(true);
      expect(await openCount(id)).toBe(0);
    });

    it('loại khác (tự đóng khi việc xong): 400 đúng câu, dữ liệu không đổi', async () => {
      const id = await mkNotif('PURCHASE_PROPOSAL_CREATED', [u1, u2], {
        entityType: 'PURCHASE_PROPOSAL',
      });
      const err = await attempt(() => api.manualResolve(id, u1));
      expectHttp(err, 400, MSG_NOT_MANUAL);
      expect(await openCount(id)).toBe(2);
    });

    it('người ngoài danh sách nhận: 404 đúng câu, dữ liệu không đổi', async () => {
      const id = await emitQtyReset(key('c4'));
      const err = await attempt(() => api.manualResolve(id, outsider));
      expectHttp(err, 404, MSG_NOT_FOUND);
      expect(await openCount(id)).toBe(2);
    });

    it('id không tồn tại: 404 đúng câu', async () => {
      const err = await attempt(() => api.manualResolve('khong-co-id-nay', u1));
      expectHttp(err, 404, MSG_NOT_FOUND);
    });

    it('findMyNotifications: manualResolvable true cho 4 loại chưa đóng, false khi đã đóng hoặc loại khác', async () => {
      const user = await w.makeUser('mr4');
      const open = await mkNotif('PURCHASE_DEMAND_DROPPED', [user], { dedupeKey: key('l1') });
      const closed = await mkNotif('PO_CANCEL_REPLAN_KEPT', [user], { dedupeKey: key('l2') });
      const other = await mkNotif('PURCHASE_PROPOSAL_CREATED', [user], {
        entityType: 'PURCHASE_PROPOSAL',
      });
      await h.prisma.notificationRecipient.update({
        where: { notificationId_userId: { notificationId: closed, userId: user } },
        data: { resolvedAt: new Date() },
      });
      const page = await notifications.findMyNotifications(
        Object.assign(new ListNotificationsQueryDto(), { page: 1, limit: 50 }),
        user,
      );
      const flag = (id: string) =>
        (page.data.find((d) => d.id === id) as unknown as { manualResolvable?: boolean })
          ?.manualResolvable;
      expect(flag(open)).toBe(true);
      expect(flag(closed)).toBe(false);
      expect(flag(other)).toBe(false);
    });
  });

  // =====================================================================================
  describe('D. tự đóng khi việc xong', () => {
    /** 1 lệnh + 2 vật tư của cùng 1 người mua; thông báo QTY_RESET cho cả 2 vật tư (khoá thật của code). */
    const setup = async (t: string) => {
      const buyer = await w.makeUser(`buy${t}`);
      const world = await w.newInvoice({ quantities: [10] });
      const matA = await mkMaterial(`${t}A`, buyer);
      const matB = await mkMaterial(`${t}B`, buyer);
      const proposal = await mkProposal(
        [
          { materialId: matA, status: PurchaseProposalStatus.NEW, buyQty: 5 },
          { materialId: matB, status: PurchaseProposalStatus.NEW, buyQty: 5 },
        ],
        { piId: world.piId },
      );
      for (const m of [matA, matB]) {
        await notifyPurchaseOrderQtyReset(h.prisma, notifications, {
          productionInvoiceId: world.piId,
          materialId: m,
          oldOrderQty: 9,
          newBuyQty: 5,
          slipPrinted: false,
        });
      }
      const keyOf = (type: string, m: bigint) => `${type}:${world.piId}:${m}`;
      const resetA = await idByKey(
        'PURCHASE_ORDER_QTY_RESET',
        keyOf('PURCHASE_ORDER_QTY_RESET', matA),
      );
      const resetB = await idByKey(
        'PURCHASE_ORDER_QTY_RESET',
        keyOf('PURCHASE_ORDER_QTY_RESET', matB),
      );
      expect(await openCount(resetA)).toBe(1);
      expect(await openCount(resetB)).toBe(1);
      return { buyer, world, matA, matB, proposal, resetA, resetB, keyOf };
    };

    it('updateOrderQty đóng QTY_RESET của đúng (lệnh, vật tư) của dòng, vật tư khác cùng lệnh vẫn mở', async () => {
      const s = await setup('uq');
      await proposals.updateOrderQty(
        s.proposal.id.toString(),
        s.proposal.items[0].id.toString(),
        { orderQty: 8 },
        s.buyer,
        [],
      );
      expect(await openCount(s.resetA)).toBe(0);
      expect(await openCount(s.resetB)).toBe(1);
    });

    it('updateOrderQty vào dòng B không đụng thông báo của vật tư A', async () => {
      const s = await setup('uq2');
      await proposals.updateOrderQty(
        s.proposal.id.toString(),
        s.proposal.items[1].id.toString(),
        { orderQty: 8 },
        s.buyer,
        [],
      );
      expect(await openCount(s.resetA)).toBe(1);
      expect(await openCount(s.resetB)).toBe(0);
    });

    it('bossApprove (duyệt dòng A sang PURCHASING) đóng QTY_RESET của A, B vẫn mở', async () => {
      const s = await setup('ba');
      await proposals.bossApprove(
        s.proposal.id.toString(),
        s.buyer,
        [],
        { approvalFileUrl: 'https://res.cloudinary.com/demo/image/upload/phieu.jpg' },
        [s.proposal.items[0].id],
      );
      const item = await h.prisma.purchaseProposalItem.findUniqueOrThrow({
        where: { id: s.proposal.items[0].id },
      });
      expect(item.status).toBe(PurchaseProposalStatus.PURCHASING);
      expect(await openCount(s.resetA)).toBe(0);
      expect(await openCount(s.resetB)).toBe(1);
    });

    it('bossApprove không đóng DEMAND_DROPPED (phiếu mới ký, người mua vẫn phải xử lý)', async () => {
      const s = await setup('bd');
      await notifyPurchaseDemandDropped(h.prisma, notifications, {
        productionInvoiceId: s.world.piId,
        materialId: s.matA,
        drops: [{ neededQty: 2, signedQty: 5 }],
      });
      const dropped = await idByKey(
        'PURCHASE_DEMAND_DROPPED',
        s.keyOf('PURCHASE_DEMAND_DROPPED', s.matA),
      );
      await proposals.bossApprove(
        s.proposal.id.toString(),
        s.buyer,
        [],
        { approvalFileUrl: 'https://res.cloudinary.com/demo/image/upload/phieu.jpg' },
        [s.proposal.items[0].id],
      );
      expect(await openCount(dropped)).toBeGreaterThan(0);
    });

    it('đề xuất sang PURCHASED (notifyIfFullyPurchased) đóng DEMAND_DROPPED của vật tư trong đề xuất, vật tư ngoài đề xuất vẫn mở', async () => {
      const buyer = await w.makeUser('pur1');
      const world = await w.newInvoice({ quantities: [10] });
      const matIn = await mkMaterial('PIN', buyer);
      const matOut = await mkMaterial('POUT', buyer);
      const S = PurchaseProposalStatus;
      const proposal = await mkProposal([{ materialId: matIn, status: S.PURCHASED }], {
        status: S.PURCHASED,
        piId: world.piId,
      });
      for (const m of [matIn, matOut]) {
        await notifyPurchaseDemandDropped(h.prisma, notifications, {
          productionInvoiceId: world.piId,
          materialId: m,
          drops: [{ neededQty: 2, signedQty: 5 }],
        });
      }
      const kIn = `PURCHASE_DEMAND_DROPPED:${world.piId}:${matIn}`;
      const kOut = `PURCHASE_DEMAND_DROPPED:${world.piId}:${matOut}`;
      const nIn = await idByKey('PURCHASE_DEMAND_DROPPED', kIn);
      const nOut = await idByKey('PURCHASE_DEMAND_DROPPED', kOut);
      expect(await openCount(nIn)).toBe(1);

      await proposals.notifyIfFullyPurchased(proposal.id, buyer);

      expect(await openCount(nIn)).toBe(0);
      expect(await openCount(nOut)).toBe(1);
    });

    it('RECEIVE_WAREHOUSE_CHANGED (khoá :<lệnh>) đóng khi mọi dòng mua của lệnh đã PURCHASED', async () => {
      const buyer = await w.makeUser('pur2');
      const world = await w.newInvoice({ quantities: [10] });
      const mat = await mkMaterial('RW', buyer);
      const S = PurchaseProposalStatus;
      const proposal = await mkProposal([{ materialId: mat, status: S.PURCHASED }], {
        status: S.PURCHASED,
        piId: world.piId,
      });
      const k = `PURCHASE_RECEIVE_WAREHOUSE_CHANGED:${world.piId}`;
      await notifications.emit('PURCHASE_RECEIVE_WAREHOUSE_CHANGED', {
        entityId: world.piId.toString(),
        dedupeKey: k,
        params: { lenhCode: world.code, count: 1, summary: 'VT -> Kho', buyerIds: [buyer] },
      });
      const n = await idByKey('PURCHASE_RECEIVE_WAREHOUSE_CHANGED', k);
      expect(await openCount(n)).toBe(1);

      await proposals.notifyIfFullyPurchased(proposal.id, buyer);

      expect(await openCount(n)).toBe(0);
    });

    it('RECEIVE_WAREHOUSE_CHANGED vẫn mở khi lệnh còn dòng mua chưa PURCHASED', async () => {
      const buyer = await w.makeUser('pur3');
      const world = await w.newInvoice({ quantities: [10] });
      const matDone = await mkMaterial('RD', buyer);
      const matOpen = await mkMaterial('RO', buyer);
      const S = PurchaseProposalStatus;
      const done = await mkProposal([{ materialId: matDone, status: S.PURCHASED }], {
        status: S.PURCHASED,
        piId: world.piId,
      });
      await mkProposal([{ materialId: matOpen, status: S.PURCHASING }], {
        status: S.PURCHASING,
        piId: world.piId,
      });
      const k = `PURCHASE_RECEIVE_WAREHOUSE_CHANGED:${world.piId}`;
      await notifications.emit('PURCHASE_RECEIVE_WAREHOUSE_CHANGED', {
        entityId: world.piId.toString(),
        dedupeKey: k,
        params: { lenhCode: world.code, count: 1, summary: 'VT -> Kho', buyerIds: [buyer] },
      });
      const n = await idByKey('PURCHASE_RECEIVE_WAREHOUSE_CHANGED', k);

      await proposals.notifyIfFullyPurchased(done.id, buyer);

      expect(await openCount(n)).toBe(1);
    });
  });
});
