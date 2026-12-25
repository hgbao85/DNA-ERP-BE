import { Inject, Injectable, Logger } from '@nestjs/common';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { MaterialsDueService } from '../materials-due/materials-due.service';
import type { MaterialsDueRow } from '../materials-due/materials-due.types';
import { MilestoneBoardService } from '../milestone-board/milestone-board.service';
import type { MilestoneRow } from '../milestone-board/milestone-board.service';
import {
  BOSS_OVERVIEW_ERROR_DELIVERY,
  BOSS_OVERVIEW_ERROR_MATERIALS,
  BossDelivery,
  BossDeliveryRow,
  BossMaterialsDue,
  BossOverview,
  BossPendingApprovals,
} from './boss-overview.types';

/** Bảng mốc + vật tư tới hạn chót giữ trong bộ nhớ chừng này (như materials-due); số việc chờ duyệt luôn đọc sống. */
export const BOSS_OVERVIEW_CACHE_MS = 60_000;
/** Số dòng tối đa mỗi thẻ. */
export const BOSS_OVERVIEW_MAX_ROWS = 20;

interface Cached<T> {
  at: number;
  value: T;
}

/**
 * "Xem nhanh" của Giám đốc (gói màn Sếp 10/12/2026, việc 3): 3 nhóm số - việc chờ Giám đốc duyệt (đọc sống, khớp badge menu), lệnh
 * trễ / sắp trễ hạn giao (Bảng mốc, đếm LỆNH theo trạng thái xấu nhất) và vật tư tới hạn chót chưa về đủ (materials-due). Dùng chung
 * cho route `GET /boss/overview` và tin 7 giờ sáng (`BossDigestService`). Chỉ đọc, không có tiền.
 */
@Injectable()
export class BossOverviewService {
  private readonly logger = new Logger(BossOverviewService.name);
  private deliveryCache: Cached<BossDelivery> | null = null;
  private materialsCache: Cached<BossMaterialsDue> | null = null;
  // Lần tính đang chạy (rà màn 23/12): Bảng mốc ~1.500 truy vấn / lần; 2 lần gọi lúc cache còn trống (FE mở màn) chờ chung
  // 1 lần tính thay vì cùng tính. Xong (được hay lỗi) thì xoá, lỗi không nhớ vào cache.
  private deliveryInflight: Promise<BossDelivery | null> | null = null;
  private materialsInflight: Promise<BossMaterialsDue | null> | null = null;

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly milestoneBoard: MilestoneBoardService,
    private readonly materialsDue: MaterialsDueService,
  ) {}

  async getOverview(now: Date = new Date()): Promise<BossOverview> {
    const errors: string[] = [];
    const [pendingApprovals, delivery, materialsDue] = await Promise.all([
      this.countPending(),
      this.loadDelivery(now),
      this.loadMaterialsDue(now),
    ]);
    if (delivery === null) errors.push(BOSS_OVERVIEW_ERROR_DELIVERY);
    if (materialsDue === null) errors.push(BOSS_OVERVIEW_ERROR_MATERIALS);
    return {
      generatedAt: now.toISOString(),
      pendingApprovals,
      delivery,
      materialsDue,
      errors,
    };
  }

  /** 4 câu đếm sống, cùng điều kiện với `/me/work-queue` của Giám đốc (bossSkuApproval / bossProductionApproval / ...). */
  private async countPending(): Promise<BossPendingApprovals> {
    const [skuNew, skuLines, lenhGroups, deadlineChange, orderCancel] = await Promise.all([
      this.prisma.planForm.count({ where: { status: 'WAITING_BOSS_APPROVAL' } }),
      this.prisma.productionInvoiceItem.count({ where: { prodApprovalStatus: 'WAITING_BOSS' } }),
      this.prisma.productionInvoiceItem.groupBy({
        by: ['productionInvoiceId'],
        where: { prodApprovalStatus: 'WAITING_BOSS', productionInvoiceId: { not: null } },
      }),
      this.prisma.deadlineChangeBatch.count({ where: { status: 'PENDING' } }),
      this.prisma.productionOrderCancelRequest.count({ where: { status: 'PENDING' } }),
    ]);
    return {
      skuNew,
      productionOrders: { lenh: lenhGroups.length, sku: skuLines },
      deadlineChange,
      orderCancel,
      total: skuNew + skuLines + deadlineChange + orderCancel,
    };
  }

  private loadDelivery(now: Date): Promise<BossDelivery | null> {
    const hit = this.deliveryCache;
    if (hit && now.getTime() - hit.at >= 0 && now.getTime() - hit.at < BOSS_OVERVIEW_CACHE_MS) {
      return Promise.resolve(hit.value);
    }
    if (!this.deliveryInflight) {
      this.deliveryInflight = this.computeDelivery(now).finally(() => {
        this.deliveryInflight = null;
      });
    }
    return this.deliveryInflight;
  }

  private async computeDelivery(now: Date): Promise<BossDelivery | null> {
    try {
      const board = await this.milestoneBoard.getBoard(now);
      const value = BossOverviewService.summarizeDelivery(board.rows);
      this.deliveryCache = { at: now.getTime(), value };
      return value;
    } catch (err) {
      this.logger.error(`Xem nhanh - Bảng mốc lỗi: ${(err as Error).message}`);
      return null;
    }
  }

  private loadMaterialsDue(now: Date): Promise<BossMaterialsDue | null> {
    const hit = this.materialsCache;
    if (hit && now.getTime() - hit.at >= 0 && now.getTime() - hit.at < BOSS_OVERVIEW_CACHE_MS) {
      return Promise.resolve(hit.value);
    }
    if (!this.materialsInflight) {
      this.materialsInflight = this.computeMaterialsDue(now).finally(() => {
        this.materialsInflight = null;
      });
    }
    return this.materialsInflight;
  }

  private async computeMaterialsDue(now: Date): Promise<BossMaterialsDue | null> {
    try {
      const { rows } = await this.materialsDue.listAllRows(now, false);
      const value = BossOverviewService.summarizeMaterialsDue(rows);
      this.materialsCache = { at: now.getTime(), value };
      return value;
    } catch (err) {
      this.logger.error(`Xem nhanh - vật tư tới hạn chót lỗi: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * Gom dòng Bảng mốc theo lệnh (`piId`): mỗi lệnh lấy trạng thái Hạn giao xấu nhất (LATE > DUE_SOON > UNKNOWN), đếm 1 lần.
   * Lệnh chỉ có dòng UNKNOWN (nguồn đóng gói lỗi) đếm riêng ở `unknown`. Danh sách: trễ trước (trễ nhiều ngày trước), rồi sắp trễ.
   */
  static summarizeDelivery(rows: MilestoneRow[]): BossDelivery {
    interface PerPi {
      piId: string;
      displayCode: string;
      risk: { skuCode: string; status: 'LATE' | 'DUE_SOON'; deadline: string; daysLeft: number }[];
      unknown: boolean;
    }
    const byPi = new Map<string, PerPi>();
    for (const row of rows) {
      const cell = row.milestones.find((m) => m.key === 'HAN_GIAO');
      if (!cell) continue;
      const entry = byPi.get(row.piId) ?? {
        piId: row.piId,
        displayCode: row.displayCode,
        risk: [],
        unknown: false,
      };
      byPi.set(row.piId, entry);
      if (cell.status === 'UNKNOWN') entry.unknown = true;
      if (
        (cell.status === 'LATE' || cell.status === 'DUE_SOON') &&
        cell.deadline !== null &&
        cell.daysLeft !== null
      ) {
        entry.risk.push({
          skuCode: row.skuCode,
          status: cell.status,
          deadline: cell.deadline,
          daysLeft: cell.daysLeft,
        });
      }
    }

    let late = 0;
    let dueSoon = 0;
    let unknown = 0;
    const out: BossDeliveryRow[] = [];
    for (const pi of byPi.values()) {
      if (pi.risk.length === 0) {
        if (pi.unknown) unknown += 1;
        continue;
      }
      const lateRows = pi.risk.filter((r) => r.status === 'LATE');
      const status: 'LATE' | 'DUE_SOON' = lateRows.length > 0 ? 'LATE' : 'DUE_SOON';
      // Dòng xấu nhất = trễ nhiều ngày nhất (LATE) hoặc gần hạn nhất (DUE_SOON).
      const pool = status === 'LATE' ? lateRows : pi.risk;
      const worstRow = pool.reduce((a, b) => (b.daysLeft < a.daysLeft ? b : a));
      if (status === 'LATE') late += 1;
      else dueSoon += 1;
      out.push({
        piId: pi.piId,
        displayCode: pi.displayCode,
        skuCodes: [...new Set(pi.risk.map((r) => r.skuCode))],
        deadline: worstRow.deadline,
        daysLeft: worstRow.daysLeft,
        status,
      });
    }
    out.sort(
      (a, b) =>
        (a.status === b.status ? 0 : a.status === 'LATE' ? -1 : 1) ||
        a.daysLeft - b.daysLeft ||
        a.displayCode.localeCompare(b.displayCode),
    );
    return { late, dueSoon, unknown, rows: out.slice(0, BOSS_OVERVIEW_MAX_ROWS) };
  }

  /** Đúng hàm lọc của materials-due: quá hạn (OVERDUE) + hạn chót hôm nay (DEADLINE_TODAY). */
  static summarizeMaterialsDue(rows: MaterialsDueRow[]): BossMaterialsDue {
    const due = rows.filter(
      (r) =>
        (r.state === 'OVERDUE' || r.state === 'DEADLINE_TODAY') &&
        r.deadline !== null &&
        r.daysLeft !== null,
    );
    due.sort(
      (a, b) =>
        (a.state === b.state ? 0 : a.state === 'OVERDUE' ? -1 : 1) ||
        (a.daysLeft ?? 0) - (b.daysLeft ?? 0) ||
        a.materialName.localeCompare(b.materialName),
    );
    return {
      overdue: due.filter((r) => r.state === 'OVERDUE').length,
      deadlineToday: due.filter((r) => r.state === 'DEADLINE_TODAY').length,
      rows: due.slice(0, BOSS_OVERVIEW_MAX_ROWS).map((r) => ({
        materialName: r.materialName,
        unit: r.unit,
        remainingQty: r.remainingQty,
        roundUp: r.roundUp,
        materialRemainingTotal: r.materialRemainingTotal,
        lenhCode: r.lenhCode,
        deadline: r.deadline as string,
        daysLeft: r.daysLeft as number,
        ordered: r.purchaseStatus === 'PURCHASING',
      })),
    };
  }
}
