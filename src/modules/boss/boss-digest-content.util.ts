import { VN_OFFSET_MS } from '../../common/utils/floor-stats.util';
import type { BossOverview } from './boss-overview.types';
import { BOSS_OVERVIEW_ERROR_DELIVERY } from './boss-overview.types';

/** Số mã lệnh nêu trong dòng "trễ / sắp trễ". */
export const DIGEST_MAX_LENH = 5;
/** Số mục tối đa mỗi loại "để biết"; dư ghi "và N mục khác". */
export const DIGEST_MAX_ITEMS_PER_TYPE = 5;

/** Mục "để biết" đã gom (cột của `boss_digest_items` mà tin sáng cần). */
export interface DigestItemView {
  type: string;
  /** Tiêu đề mới nhất của tin gốc - đã đổi sang số LSX. */
  title: string;
  lastAt: Date;
  /** Chỉ PURCHASE_DEMAND_DROPPED: người mua đã xử lý xong tin gốc (Q10) -> ghi thêm "(người mua đã xử lý)". */
  handled?: boolean;
}

/** Tên loại "để biết" trong tin sáng, theo thứ tự hiện. Loại lạ (sau này thêm) hiện bằng mã loại ở cuối. */
const TYPE_LABELS: Record<string, string> = {
  PI_WORKSHOP_CHANGED: 'Đổi xưởng',
  PURCHASE_DEMAND_DROPPED: 'Số cần mua giảm',
  CUTTING_WASTE_DEFAULT_CHANGED: 'Đổi mức hao hụt mặc định',
  PLAN_FILE_APPLIED: 'Áp file Kế hoạch SX',
  STAGE_HANDOVER_OVERRIDE: 'QLSX mở chặn cho tổ báo thêm',
};
const TYPE_ORDER = Object.keys(TYPE_LABELS);

export interface BossDigestContent {
  /** Tóm tắt ngắn cho tiêu đề, vd "3 việc chờ duyệt, 1 lệnh trễ". */
  summary: string;
  /** 4 phần, nối bằng xuống dòng. */
  lines: string;
  /** Cả 4 phần rỗng -> không gửi (dòng "Chưa lấy được..." không tính là việc). */
  empty: boolean;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** 'Để biết từ 07:05 09/12' theo giờ VN của lượt gom gần nhất có gửi. */
export function digestSinceLabel(ranAt: Date | null): string {
  if (!ranAt) return 'Để biết';
  const t = new Date(ranAt.getTime() + VN_OFFSET_MS);
  return `Để biết từ ${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())} ${pad(t.getUTCDate())}/${pad(t.getUTCMonth() + 1)}`;
}

/**
 * Dựng nội dung tin sáng Giám đốc (việc 4): (1) chờ duyệt, (2) lệnh trễ / sắp trễ hạn giao, (3) vật tư tới hạn chót, (4) các mục
 * "để biết" đã gom. Phần không có gì thì bỏ; Bảng mốc lỗi thì phần 2 thành 1 dòng báo lỗi, các phần khác vẫn có. Thuần, không đọc DB.
 */
export function buildBossDigestContent(
  overview: BossOverview,
  items: DigestItemView[],
  sinceLabel: string,
): BossDigestContent {
  const lines: string[] = [];
  const summary: string[] = [];
  let empty = true;

  const p = overview.pendingApprovals;
  if (p.total > 0) {
    empty = false;
    summary.push(`${p.total} việc chờ duyệt`);
    lines.push(
      `Chờ Giám đốc duyệt: SKU mới ${p.skuNew} · Lệnh SX ${p.productionOrders.lenh} lệnh (${p.productionOrders.sku} SKU) · Đổi mốc ${p.deadlineChange} · Huỷ lệnh ${p.orderCancel}`,
    );
  }

  const d = overview.delivery;
  if (d === null) {
    lines.push(BOSS_OVERVIEW_ERROR_DELIVERY);
  } else if (d.late + d.dueSoon > 0 || d.unknown > 0) {
    const parts: string[] = [];
    if (d.late + d.dueSoon > 0) {
      empty = false;
      if (d.late > 0) summary.push(`${d.late} lệnh trễ`);
      if (d.dueSoon > 0) summary.push(`${d.dueSoon} lệnh sắp trễ`);
      parts.push(`Trễ ${d.late} lệnh · Sắp trễ ${d.dueSoon} lệnh`);
      const codes = d.rows.map((r) => r.displayCode).slice(0, DIGEST_MAX_LENH);
      if (codes.length > 0) {
        const more = d.late + d.dueSoon - codes.length;
        parts.push(`(${codes.join(', ')}${more > 0 ? ` và ${more} lệnh khác` : ''})`);
      }
    }
    let line = d.late + d.dueSoon > 0 ? `Hạn giao: ${parts.join(' ')}` : '';
    if (d.unknown > 0) {
      const unk = `Chưa biết tình trạng đóng gói của ${d.unknown} lệnh`;
      line = line ? `${line} · ${unk}` : unk;
    }
    lines.push(line);
  }

  const m = overview.materialsDue;
  if (m !== null && m.overdue + m.deadlineToday > 0) {
    empty = false;
    summary.push(`${m.overdue + m.deadlineToday} vật tư tới hạn chót`);
    lines.push(`Vật tư tới hạn chót: Vật tư quá hạn ${m.overdue} · hạn hôm nay ${m.deadlineToday}`);
  }

  if (items.length > 0) {
    empty = false;
    summary.push(`${items.length} tin để biết`);
    lines.push(`${sinceLabel}:`);
    const byType = new Map<string, DigestItemView[]>();
    for (const it of items) byType.set(it.type, [...(byType.get(it.type) ?? []), it]);
    const types = [...byType.keys()].sort((a, b) => {
      const ia = TYPE_ORDER.indexOf(a);
      const ib = TYPE_ORDER.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
    });
    for (const type of types) {
      const list = (byType.get(type) ?? []).sort((a, b) => b.lastAt.getTime() - a.lastAt.getTime());
      const shown = list
        .slice(0, DIGEST_MAX_ITEMS_PER_TYPE)
        .map((it) => (it.handled ? `${it.title} (người mua đã xử lý)` : it.title));
      const more = list.length - shown.length;
      lines.push(
        `- ${TYPE_LABELS[type] ?? type} (${list.length}): ${shown.join('; ')}${more > 0 ? `; và ${more} mục khác` : ''}`,
      );
    }
  }

  return { summary: summary.join(', '), lines: lines.join('\n'), empty };
}
