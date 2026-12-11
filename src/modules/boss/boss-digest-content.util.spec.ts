import {
  DigestItemView,
  buildBossDigestContent,
  digestSinceLabel,
} from './boss-digest-content.util';
import type { BossOverview } from './boss-overview.types';

const overview = (over: Partial<BossOverview> = {}): BossOverview => ({
  generatedAt: '2026-12-10T00:05:00.000Z',
  pendingApprovals: {
    skuNew: 2,
    productionOrders: { lenh: 2, sku: 4 },
    deadlineChange: 1,
    orderCancel: 0,
    total: 7,
  },
  delivery: {
    late: 1,
    dueSoon: 1,
    unknown: 0,
    rows: [
      {
        piId: '1',
        displayCode: 'LSX-A',
        skuCodes: ['A1'],
        deadline: '2026-12-09',
        daysLeft: -1,
        status: 'LATE',
      },
      {
        piId: '2',
        displayCode: 'LSX-B',
        skuCodes: ['B1'],
        deadline: '2026-12-12',
        daysLeft: 2,
        status: 'DUE_SOON',
      },
    ],
  },
  materialsDue: { overdue: 1, deadlineToday: 1, rows: [] },
  errors: [],
  ...over,
});

const emptyOverview = (): BossOverview =>
  overview({
    pendingApprovals: {
      skuNew: 0,
      productionOrders: { lenh: 0, sku: 0 },
      deadlineChange: 0,
      orderCancel: 0,
      total: 0,
    },
    delivery: { late: 0, dueSoon: 0, unknown: 0, rows: [] },
    materialsDue: { overdue: 0, deadlineToday: 0, rows: [] },
  });

const item = (over: Partial<DigestItemView> = {}): DigestItemView => ({
  type: 'PI_WORKSHOP_CHANGED',
  title: 'LSX-1: đổi xưởng A → B',
  lastAt: new Date('2026-12-09T03:00:00Z'),
  ...over,
});

describe('buildBossDigestContent', () => {
  it('nêu đúng 3 nhóm số như Xem nhanh (AC-4.2)', () => {
    const c = buildBossDigestContent(overview(), [], 'Để biết');

    expect(c.empty).toBe(false);
    expect(c.lines).toContain('SKU mới 2 · Lệnh SX 2 lệnh (4 SKU) · Đổi mốc 1 · Huỷ lệnh 0');
    expect(c.lines).toContain('Trễ 1 lệnh · Sắp trễ 1 lệnh');
    expect(c.lines).toContain('LSX-A, LSX-B');
    expect(c.lines).toContain('Vật tư quá hạn 1 · hạn hôm nay 1');
    expect(c.summary).toContain('7 việc chờ duyệt');
  });

  it('cả 4 phần rỗng -> empty (không gửi), kể cả khi Bảng mốc lỗi chỉ có dòng báo lỗi', () => {
    expect(buildBossDigestContent(emptyOverview(), [], 'Để biết').empty).toBe(true);
    const err = buildBossDigestContent(emptyOverview(), [], 'Để biết');
    expect(err.empty).toBe(true);
    const failed = buildBossDigestContent(
      { ...emptyOverview(), delivery: null, errors: ['x'] },
      [],
      'Để biết',
    );
    expect(failed.empty).toBe(true);
  });

  it('chỉ có mục "để biết" vẫn gửi (AC-4.7 ngược lại)', () => {
    const c = buildBossDigestContent(emptyOverview(), [item()], 'Để biết');
    expect(c.empty).toBe(false);
    expect(c.lines).toContain('- Đổi xưởng (1): LSX-1: đổi xưởng A → B');
  });

  it('Bảng mốc lỗi: vẫn có chờ duyệt + vật tư + để biết, kèm dòng báo lỗi (AC-4.14)', () => {
    const c = buildBossDigestContent(overview({ delivery: null }), [item()], 'Để biết');

    expect(c.lines).toContain('Chưa lấy được lệnh trễ / sắp trễ hạn giao');
    expect(c.lines).toContain('Chờ Giám đốc duyệt');
    expect(c.lines).toContain('Vật tư quá hạn 1');
    expect(c.lines).toContain('Đổi xưởng');
  });

  it('20 mục đổi xưởng -> 5 mục + "và 15 mục khác" (AC-4.9)', () => {
    const items = Array.from({ length: 20 }, (_, i) =>
      item({ title: `LSX-${i}: đổi xưởng`, lastAt: new Date(2026, 11, 9, 0, i) }),
    );
    const c = buildBossDigestContent(emptyOverview(), items, 'Để biết');

    const line = c.lines.split('\n').find((l) => l.startsWith('- Đổi xưởng'));
    expect(line).toContain('(20)');
    expect(line).toContain('và 15 mục khác');
    expect(line?.split('; ').length).toBe(6);
  });

  it('PURCHASE_DEMAND_DROPPED đã xử lý thì ghi "(người mua đã xử lý)" (Q10)', () => {
    const c = buildBossDigestContent(
      emptyOverview(),
      [
        item({
          type: 'PURCHASE_DEMAND_DROPPED',
          title: 'LSX-9: Dây chỉ còn cần 10',
          handled: true,
        }),
        item({
          type: 'PURCHASE_DEMAND_DROPPED',
          title: 'LSX-8: Nệm chỉ còn cần 3',
          handled: false,
        }),
      ],
      'Để biết',
    );
    expect(c.lines).toContain('LSX-9: Dây chỉ còn cần 10 (người mua đã xử lý)');
    expect(c.lines).not.toContain('LSX-8: Nệm chỉ còn cần 3 (người mua');
  });

  it('nhãn "Để biết từ" theo giờ VN của lượt gom gần nhất', () => {
    expect(digestSinceLabel(new Date('2026-12-09T00:05:00Z'))).toBe('Để biết từ 07:05 09/12');
    expect(digestSinceLabel(null)).toBe('Để biết');
  });

  it('lệnh chưa biết đóng gói được ghi riêng', () => {
    const c = buildBossDigestContent(
      overview({ delivery: { late: 0, dueSoon: 0, unknown: 2, rows: [] } }),
      [],
      'Để biết',
    );
    expect(c.lines).toContain('Chưa biết tình trạng đóng gói của 2 lệnh');
  });
});
