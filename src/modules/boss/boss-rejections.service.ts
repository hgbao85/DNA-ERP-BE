import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { vnDayStart } from '../../common/utils/floor-stats.util';
import { SKU_HISTORY_TABLE } from '../skus/sku-history';

export const BOSS_REJECTIONS_PAGE_SIZE = 50;
/** Chặn đọc nhật ký cũ quá lớn trong 1 lần (lịch sử từ chối cũ chỉ vài trăm dòng). */
const LEGACY_MAX_AUDIT_ROWS = 5000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface BossRejectionsQuery {
  kind?: string;
  from?: string;
  to?: string;
  cursor?: string;
}

export interface BossRejectionSkuDto {
  skuCode: string;
  skuName: string;
  quantity: number | null;
  poCode: string | null;
  customerName: string | null;
}

export interface BossRejectionRowDto {
  id: string;
  kind: 'SKU' | 'LENH';
  rejectedAt: string;
  reason: string | null;
  rejectedByName: string;
  /** Lệnh cũ lấy từ nhật ký không có mã lệnh (lệnh đã bị xoá khi hết SKU) -> null. */
  lenhDisplayCode: string | null;
  skus: BossRejectionSkuDto[];
  /** GHI_MOI = bảng lịch sử mới (từ lúc làm xong); NHAT_KY = lấy lại từ nhật ký hệ thống, chỉ bản ghi TRƯỚC mốc đó. */
  source: 'GHI_MOI' | 'NHAT_KY';
}

export interface BossRejectionsPage {
  rows: BossRejectionRowDto[];
  nextCursor: string | null;
}

type Cursor = { s: 'N' | 'O'; t?: string; i?: string };

interface LegacyEntry {
  id: string;
  at: Date;
  reason: string | null;
  byUserId: string | null;
  /** SKU: [planFormId]; LENH: id các dòng SKU của cùng lần từ chối. */
  refIds: string[];
}

const trimOrNull = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v.trim() : null;

/**
 * Xem lại cái Giám đốc đã từ chối (gói màn Sếp 10/12/2026, việc 7 phần ĐỌC). Mới nhất trước, 50 dòng / trang, keyset (không lệch khi
 * có dòng mới). Nguồn 1: bảng `boss_rejections` (ghi cùng transaction với lần từ chối). Nguồn 2 (Q7 = a): nhật ký hệ thống (audit_logs)
 * cho các lần từ chối TRƯỚC mốc deploy - mốc = giờ của dòng `boss_rejections` đầu tiên (chưa có dòng nào thì cả nhật ký đều là cũ).
 * Hai nguồn không giao nhau về thời gian nên trang đi hết nguồn mới rồi sang nguồn cũ, không bao giờ trùng một lần từ chối.
 */
@Injectable()
export class BossRejectionsService {
  constructor(@Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType) {}

  async list(query: BossRejectionsQuery): Promise<BossRejectionsPage> {
    const kind = this.parseKind(query.kind);
    const range = this.parseRange(query.from, query.to);
    const cursor = this.parseCursor(query.cursor);
    const limit = BOSS_REJECTIONS_PAGE_SIZE;

    const rows: BossRejectionRowDto[] = [];

    if (!cursor || cursor.s === 'N') {
      const where: Record<string, unknown>[] = [{ kind }];
      if (range.start || range.end) {
        where.push({
          rejectedAt: {
            ...(range.start ? { gte: range.start } : {}),
            ...(range.end ? { lt: range.end } : {}),
          },
        });
      }
      if (cursor) {
        const t = new Date(cursor.t as string);
        const id = BigInt(cursor.i as string);
        where.push({ OR: [{ rejectedAt: { lt: t } }, { rejectedAt: t, id: { lt: id } }] });
      }
      const found = await this.prisma.bossRejection.findMany({
        where: { AND: where },
        orderBy: [{ rejectedAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        include: { rejectedBy: { select: { firstName: true, lastName: true } } },
      });
      const page = found.slice(0, limit);
      for (const r of page) {
        rows.push({
          id: r.id.toString(),
          kind: r.kind === 'SKU' ? 'SKU' : 'LENH',
          rejectedAt: r.rejectedAt.toISOString(),
          reason: trimOrNull(r.reason),
          rejectedByName: this.fullName(r.rejectedBy),
          lenhDisplayCode: r.lenhDisplayCode,
          skus: this.parseSnapshot(r.skusSnapshot),
          source: 'GHI_MOI',
        });
      }
      if (found.length > limit) {
        const last = page[page.length - 1];
        return {
          rows,
          nextCursor: this.encode({
            s: 'N',
            t: last.rejectedAt.toISOString(),
            i: last.id.toString(),
          }),
        };
      }
    }

    const need = limit - rows.length;
    const legacy = await this.loadLegacy(kind, range, cursor?.s === 'O' ? cursor : null);
    const taken = legacy.slice(0, need);
    if (taken.length > 0) rows.push(...(await this.enrichLegacy(kind, taken)));
    if (legacy.length > need) {
      const last = taken[taken.length - 1];
      // need = 0: nguồn mới vừa đủ 1 trang, trang kế bắt đầu từ nguồn cũ.
      return {
        rows,
        nextCursor: this.encode(
          last ? { s: 'O', t: last.at.toISOString(), i: last.id } : { s: 'O' },
        ),
      };
    }
    return { rows, nextCursor: null };
  }

  // ─── Kiểm đầu vào (câu lỗi tiếng Việt, API-7) ──────────────────────────────────────────────────

  private parseKind(kind: string | undefined): 'SKU' | 'LENH' {
    if (kind === 'SKU' || kind === 'LENH') return kind;
    throw new BadRequestException('Loại phải là SKU hoặc LENH');
  }

  /** `from` / `to` là ngày VN, gồm cả hai đầu: [00:00 from, 00:00 (to + 1)). */
  private parseRange(
    from: string | undefined,
    to: string | undefined,
  ): { start: Date | null; end: Date | null } {
    const start = from ? vnDayStart(from) : null;
    const toStart = to ? vnDayStart(to) : null;
    if ((from && !start) || (to && !toStart)) {
      throw new BadRequestException('Ngày không hợp lệ (dạng YYYY-MM-DD)');
    }
    if (start && toStart && start.getTime() > toStart.getTime()) {
      throw new BadRequestException('Ngày bắt đầu phải trước ngày kết thúc');
    }
    return { start, end: toStart ? new Date(toStart.getTime() + DAY_MS) : null };
  }

  private encode(c: Cursor): string {
    return Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
  }

  private parseCursor(raw: string | undefined): Cursor | null {
    if (!raw) return null;
    const bad = () => new BadRequestException('Trang tiếp không hợp lệ - tải lại danh sách');
    try {
      const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Cursor;
      if (c.s === 'N') {
        if (typeof c.t !== 'string' || Number.isNaN(new Date(c.t).getTime())) throw bad();
        if (typeof c.i !== 'string' || !/^\d+$/.test(c.i)) throw bad();
        return c;
      }
      if (c.s === 'O') {
        if (c.t !== undefined && (typeof c.t !== 'string' || Number.isNaN(new Date(c.t).getTime())))
          throw bad();
        if (c.i !== undefined && typeof c.i !== 'string') throw bad();
        return c;
      }
      throw bad();
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      throw bad();
    }
  }

  // ─── Nguồn cũ: nhật ký hệ thống ────────────────────────────────────────────────────────────────

  /** Mốc deploy = giờ dòng lịch sử mới đầu tiên; chưa có dòng nào -> null (không giới hạn). */
  private async legacyCutoff(): Promise<Date | null> {
    const first = await this.prisma.bossRejection.findFirst({
      orderBy: [{ rejectedAt: 'asc' }, { id: 'asc' }],
      select: { rejectedAt: true },
    });
    return first?.rejectedAt ?? null;
  }

  /**
   * Danh sách lần từ chối cũ (đã gom theo lần), mới nhất trước, đã bỏ phần trước con trỏ. SKU: mỗi bản ghi nhật ký `sku.boss_rejected`
   * là 1 lần. Lệnh: các dòng SKU chuyển WAITING_BOSS -> REJECTED cùng người + cùng giờ + cùng lý do là 1 lần (đợt gộp từ chối cả cụm).
   */
  private async loadLegacy(
    kind: 'SKU' | 'LENH',
    range: { start: Date | null; end: Date | null },
    cursor: Cursor | null,
  ): Promise<LegacyEntry[]> {
    const cutoff = await this.legacyCutoff();
    const createdAt = {
      ...(range.start ? { gte: range.start } : {}),
      lt:
        cutoff && (!range.end || cutoff.getTime() < range.end.getTime())
          ? cutoff
          : (range.end ?? undefined),
    };
    let entries: LegacyEntry[];
    if (kind === 'SKU') {
      const logs = await this.prisma.auditLog.findMany({
        where: {
          tableName: SKU_HISTORY_TABLE,
          newValue: { path: ['event'], equals: 'sku.boss_rejected' },
          createdAt,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: LEGACY_MAX_AUDIT_ROWS,
        select: { id: true, userId: true, recordId: true, newValue: true, createdAt: true },
      });
      entries = logs.map((l) => ({
        id: l.id,
        at: l.createdAt,
        reason: trimOrNull((l.newValue as { note?: unknown } | null)?.note),
        byUserId: l.userId,
        refIds: [l.recordId],
      }));
    } else {
      const logs = await this.prisma.auditLog.findMany({
        where: {
          tableName: 'ProductionInvoiceItem',
          action: 'UPDATE',
          oldValue: { path: ['prodApprovalStatus'], equals: 'WAITING_BOSS' },
          newValue: { path: ['prodApprovalStatus'], equals: 'REJECTED' },
          createdAt,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: LEGACY_MAX_AUDIT_ROWS,
        select: { id: true, userId: true, recordId: true, newValue: true, createdAt: true },
      });
      const groups = new Map<string, LegacyEntry>();
      for (const l of logs) {
        const nv = (l.newValue ?? {}) as {
          decidedAt?: unknown;
          decidedById?: unknown;
          rejectReason?: unknown;
        };
        const decidedAt =
          typeof nv.decidedAt === 'string' && !Number.isNaN(new Date(nv.decidedAt).getTime())
            ? new Date(nv.decidedAt)
            : l.createdAt;
        const by = typeof nv.decidedById === 'string' ? nv.decidedById : l.userId;
        const reason = trimOrNull(nv.rejectReason);
        const key = `${decidedAt.toISOString()}|${by ?? ''}|${reason ?? ''}`;
        const g = groups.get(key);
        if (g) g.refIds.push(l.recordId);
        else
          groups.set(key, { id: l.id, at: decidedAt, reason, byUserId: by, refIds: [l.recordId] });
      }
      entries = [...groups.values()];
    }
    entries.sort(
      (a, b) => b.at.getTime() - a.at.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
    );
    if (cursor?.t) {
      const t = new Date(cursor.t).getTime();
      const id = cursor.i ?? '';
      entries = entries.filter((e) => e.at.getTime() < t || (e.at.getTime() === t && e.id < id));
    }
    return entries;
  }

  private async enrichLegacy(
    kind: 'SKU' | 'LENH',
    entries: LegacyEntry[],
  ): Promise<BossRejectionRowDto[]> {
    const userIds = [...new Set(entries.map((e) => e.byUserId).filter((u): u is string => !!u))];
    const users = userIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, firstName: true, lastName: true },
        })
      : [];
    const nameOf = new Map(users.map((u) => [u.id, this.fullName(u)]));
    const refs = [...new Set(entries.flatMap((e) => e.refIds))]
      .filter((r) => /^\d+$/.test(r))
      .map((r) => BigInt(r));
    const skuOf = new Map<string, BossRejectionSkuDto>();
    if (refs.length > 0) {
      if (kind === 'SKU') {
        const pfs = await this.prisma.planForm.findMany({
          where: { id: { in: refs } },
          select: {
            id: true,
            customerName: true,
            mfgProduct: { select: { factoryCode: true, name: true } },
            salesOrder: { select: { orderCode: true, customer: { select: { name: true } } } },
          },
        });
        for (const p of pfs) {
          skuOf.set(p.id.toString(), {
            skuCode: p.mfgProduct.factoryCode,
            skuName: p.mfgProduct.name,
            quantity: null,
            poCode: p.salesOrder?.orderCode ?? null,
            customerName: p.customerName ?? p.salesOrder?.customer?.name ?? null,
          });
        }
      } else {
        const items = await this.prisma.productionInvoiceItem.findMany({
          where: { id: { in: refs } },
          select: {
            id: true,
            quantity: true,
            mfgProduct: { select: { factoryCode: true, name: true } },
            salesOrder: { select: { orderCode: true, customer: { select: { name: true } } } },
          },
        });
        for (const it of items) {
          skuOf.set(it.id.toString(), {
            skuCode: it.mfgProduct.factoryCode,
            skuName: it.mfgProduct.name,
            quantity: it.quantity ?? null,
            poCode: it.salesOrder?.orderCode ?? null,
            customerName: it.salesOrder?.customer?.name ?? null,
          });
        }
      }
    }
    return entries.map((e) => ({
      id: `NK-${e.id}`,
      kind,
      rejectedAt: e.at.toISOString(),
      reason: e.reason,
      rejectedByName: (e.byUserId && nameOf.get(e.byUserId)) || '',
      lenhDisplayCode: null,
      skus: e.refIds.flatMap((r) => {
        const s = skuOf.get(r);
        return s ? [s] : [];
      }),
      source: 'NHAT_KY' as const,
    }));
  }

  // ─── Chung ────────────────────────────────────────────────────────────────────────────────────

  private fullName(u: { firstName: string | null; lastName: string | null } | null): string {
    if (!u) return '';
    return [u.firstName, u.lastName].filter(Boolean).join(' ').trim();
  }

  private parseSnapshot(raw: unknown): BossRejectionSkuDto[] {
    if (!Array.isArray(raw)) return [];
    return raw.map((s) => {
      const o = (s ?? {}) as Record<string, unknown>;
      return {
        skuCode: typeof o.skuCode === 'string' ? o.skuCode : '',
        skuName: typeof o.skuName === 'string' ? o.skuName : '',
        quantity: typeof o.quantity === 'number' ? o.quantity : null,
        poCode: typeof o.poCode === 'string' ? o.poCode : null,
        customerName: typeof o.customerName === 'string' ? o.customerName : null,
      };
    });
  }
}
