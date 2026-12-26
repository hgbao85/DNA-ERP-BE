import { PurchaseProposalStatus } from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  notifyPurchaseProposalCreated,
  refreshPurchaseProposalCreatedNotice,
} from './purchase-proposal-notify.util';

/**
 * Vòng 2 (26/12/2026) B1 + B2: người mua đã bị đóng phần tin "n vật tư cần mua" thì phải thấy lại khi có dòng mới; người hết dòng
 * thì không bị bật lại "chưa đọc". Chạy NotificationsService THẬT trên prisma giả có trạng thái.
 */
interface Notice {
  id: string;
  type: string;
  dedupeKey: string | null;
  entityType: string | null;
  entityId: string | null;
  title: string;
  message: string;
  category: string;
  severity: string;
  link: unknown;
  data: unknown;
  createdAt: Date;
}

interface Recipient {
  notificationId: string;
  userId: string;
  readAt: Date | null;
  resolvedAt: Date | null;
}

interface RecipientWhere {
  notificationId?: string;
  userId?: string | { in?: string[]; notIn?: string[] };
  resolvedAt?: null | { not: null };
  notification?: {
    type?: string | { in: string[] };
    dedupeKey?: string;
    entityType?: string;
    entityId?: string;
  };
}

const SEEN = new Date('2026-12-20T00:00:00Z');

function build() {
  const notices: Notice[] = [];
  const recipients: Recipient[] = [];
  /** Dòng còn chờ: mỗi phần tử là người mua được giao (null = chưa giao ai). */
  const pending: (string | null)[] = [];

  const matches = (r: Recipient, where: RecipientWhere): boolean => {
    if (where.notificationId && r.notificationId !== where.notificationId) return false;
    if (typeof where.userId === 'string' && r.userId !== where.userId) return false;
    if (typeof where.userId === 'object') {
      if (where.userId.in && !where.userId.in.includes(r.userId)) return false;
      if (where.userId.notIn?.includes(r.userId)) return false;
    }
    if (where.resolvedAt === null && r.resolvedAt !== null) return false;
    if (where.resolvedAt && r.resolvedAt === null) return false;
    const n = where.notification;
    if (n) {
      const notice = notices.find((x) => x.id === r.notificationId)!;
      if (typeof n.type === 'string' && notice.type !== n.type) return false;
      if (typeof n.type === 'object' && !n.type.in.includes(notice.type)) return false;
      if (n.dedupeKey && notice.dedupeKey !== n.dedupeKey) return false;
      if (n.entityType && notice.entityType !== n.entityType) return false;
      if (n.entityId && notice.entityId !== n.entityId) return false;
    }
    return true;
  };

  const prisma = {
    notification: {
      findFirst: jest.fn(
        (a: {
          where: { type: string; dedupeKey: string; recipients?: { some: { resolvedAt: null } } };
        }) =>
          Promise.resolve(
            [...notices]
              .reverse()
              .find(
                (n) =>
                  n.type === a.where.type &&
                  n.dedupeKey === a.where.dedupeKey &&
                  (!a.where.recipients ||
                    recipients.some((r) => r.notificationId === n.id && r.resolvedAt === null)),
              ) ?? null,
          ),
      ),
      create: jest.fn((a: { data: Omit<Notice, 'id' | 'createdAt'> }) => {
        const notice = { ...a.data, id: `n${notices.length + 1}`, createdAt: new Date() };
        notices.push(notice);
        return Promise.resolve(notice);
      }),
      update: jest.fn((a: { where: { id: string }; data: Partial<Notice> }) => {
        const notice = notices.find((n) => n.id === a.where.id)!;
        Object.assign(notice, a.data);
        return Promise.resolve(notice);
      }),
    },
    notificationRecipient: {
      findMany: jest.fn((a: { where: RecipientWhere }) =>
        Promise.resolve(recipients.filter((r) => matches(r, a.where)).map((r) => ({ ...r }))),
      ),
      createMany: jest.fn((a: { data: { notificationId: string; userId: string }[] }) => {
        recipients.push(...a.data.map((d) => ({ ...d, readAt: null, resolvedAt: null })));
        return Promise.resolve({ count: a.data.length });
      }),
      updateMany: jest.fn((a: { where: RecipientWhere; data: Partial<Recipient> }) => {
        const hit = recipients.filter((r) => matches(r, a.where));
        for (const r of hit) Object.assign(r, a.data);
        return Promise.resolve({ count: hit.length });
      }),
    },
    purchaseProposalItem: {
      findMany: jest.fn(() =>
        Promise.resolve(pending.map((buyerId) => ({ material: { buyerId } }))),
      ),
    },
    purchaseProposal: {
      findUnique: jest.fn().mockResolvedValue({
        id: 7n,
        status: PurchaseProposalStatus.NEW,
        productionInvoice: { code: 'LENH-1' },
      }),
    },
  };
  const resolver = {
    resolve: jest.fn((criteria: { userIds?: string[] }, exclude: string[]) =>
      Promise.resolve((criteria.userIds ?? ['a', 'b']).filter((id) => !exclude.includes(id))),
    ),
    dropQlsxOfOtherWorkshops: jest.fn((ids: string[]) => Promise.resolve(ids)),
  };
  const realtime = {
    publishNotificationCreated: jest.fn(),
    publishNotificationChanged: jest.fn(),
  };
  const service = new NotificationsService(
    prisma as never,
    resolver as never,
    realtime as never,
    {} as never,
  );
  const db = prisma as unknown as PrismaServiceType;

  return {
    service,
    realtime,
    notices,
    recipients,
    waiting(...buyers: (string | null)[]) {
      pending.splice(0, pending.length, ...buyers);
    },
    notify: (actor?: string) => notifyPurchaseProposalCreated(db, service, 7n, actor),
    refresh: () => refreshPurchaseProposalCreatedNotice(db, service, 7n),
    of: (userId: string) => recipients.find((r) => r.userId === userId)!,
    /** Người thấy tin ở "Cần xử lý". */
    open: () =>
      recipients
        .filter((r) => r.resolvedAt === null)
        .map((r) => r.userId)
        .sort(),
    readAll() {
      for (const r of recipients) r.readAt = SEEN;
    },
    createdTo: () =>
      (realtime.publishNotificationCreated.mock.calls as [string[]][]).flatMap(([ids]) => ids),
  };
}

/** Tin cho a + b, a xong phần mình (tin chỉ còn b). */
async function aDone() {
  const t = build();
  t.waiting('a', 'b');
  await t.notify();
  t.waiting('b');
  await t.refresh();
  t.readAll();
  t.realtime.publishNotificationCreated.mockClear();
  expect(t.open()).toEqual(['b']);
  return t;
}

describe('Tin "n vật tư cần mua" - mở lại cho người mua có dòng mới (B1)', () => {
  it('tính lại sinh dòng mới cho người đã đóng: thấy lại tin, chưa đọc, realtime tới đúng người', async () => {
    const t = await aDone();
    t.waiting('a', 'b');
    await t.notify();
    expect(t.open()).toEqual(['a', 'b']);
    expect(t.of('a').readAt).toBeNull();
    expect(t.createdTo()).toContain('a');
    expect(t.notices).toHaveLength(1);
    expect(t.notices[0].title).toBe('LENH-1: 2 vật tư cần mua');
  });

  it('chạy lại đúng lượt đó lần 2: không đổi người nhận, không đẻ tin mới', async () => {
    const t = await aDone();
    t.waiting('a', 'b');
    await t.notify();
    await t.notify();
    expect(t.open()).toEqual(['a', 'b']);
    expect(t.recipients).toHaveLength(2);
    expect(t.notices).toHaveLength(1);
  });

  it('đóng phần thiếu sinh dòng mua lại: mở lại phần đã đóng, giữ nguyên trạng thái đã đọc', async () => {
    const t = await aDone();
    t.waiting('a', 'b');
    await t.refresh();
    expect(t.open()).toEqual(['a', 'b']);
    expect(t.of('a').readAt).toEqual(SEEN);
    expect(t.of('b').readAt).toEqual(SEEN);
    expect(t.createdTo()).toEqual(['a']);
    await t.refresh();
    expect(t.createdTo()).toEqual(['a']);
  });

  it('vật tư vừa giao sang người mua khác: thêm người chưa có vào tin', async () => {
    const t = await aDone();
    t.waiting('b', 'c');
    await t.refresh();
    expect(t.open()).toEqual(['b', 'c']);
    expect(t.of('c').readAt).toBeNull();
    expect(t.createdTo()).toEqual(['c']);
  });

  it('tin đã đóng cả nhóm rồi có dòng mua lại: mở lại cho đúng người có dòng', async () => {
    const t = await aDone();
    t.waiting();
    await t.service.resolve({ entityType: 'PURCHASE_PROPOSAL', entityId: '7' });
    expect(t.open()).toEqual([]);
    t.waiting('a');
    await t.refresh();
    expect(t.open()).toEqual(['a']);
    expect(t.notices[0].title).toBe('LENH-1: 1 vật tư cần mua');
  });

  it('người thao tác là người mua của dòng mới (thay phiếu): mở lại, không bật chưa đọc', async () => {
    const t = await aDone();
    t.waiting('a', 'b');
    await t.notify('a');
    expect(t.open()).toEqual(['a', 'b']);
    expect(t.of('a').readAt).toEqual(SEEN);
  });
});

describe('Tin "n vật tư cần mua" - người hết dòng (B2)', () => {
  it('tính lại làm người a hết dòng: đóng phần của a, không bật lại chưa đọc', async () => {
    const t = build();
    t.waiting('a', 'b');
    await t.notify();
    t.readAll();
    t.realtime.publishNotificationCreated.mockClear();
    t.waiting('b');
    await t.notify();
    expect(t.open()).toEqual(['b']);
    expect(t.of('a').readAt).toEqual(SEEN);
    expect(t.of('b').readAt).toBeNull();
    expect(t.createdTo()).toEqual(['b']);
  });

  it('còn vật tư chưa giao ai: giữ mọi người nhận', async () => {
    const t = build();
    t.waiting('a', 'b');
    await t.notify();
    t.waiting('b', null);
    await t.notify();
    expect(t.open()).toEqual(['a', 'b']);
  });
});
