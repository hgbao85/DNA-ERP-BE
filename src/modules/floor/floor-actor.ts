import type { PrismaTx } from '../../prisma/prisma.service';
import { loadDefaultWorkshopId } from './floor-queue-workshop.util';

/**
 * Gói 2 (08/12/2026): thống kê nhập sản lượng thay công nhân.
 *
 * Mỗi lần báo có 2 người: NGƯỜI LÀM (công nhân - số tính lương, "Sản lượng của tôi") và NGƯỜI NHẬP (tài khoản đăng nhập - ghi vào
 * `reportedById` / `openedById` như cũ). Công nhân tự báo thì 2 người trùng nhau. Thống kê / Admin nhập thay ở xưởng bật công tắc
 * (`Workshop.statsEntryEnabled`) thì khác nhau và số đi vào đợt CẢ TỔ (`isTeam`).
 *
 * Hàm báo cũ GIỮ tham số người báo như trước và nhận thêm `actor?: FloorActor` ở CUỐI: không truyền = như hôm nay
 * (người làm = người báo, đợt riêng theo người).
 */
export interface FloorActor {
  /** Người đăng nhập thực hiện lần nhập -> `reportedById` / `openedById` / `createdById`. */
  enteredById: string;
  /** Người làm (công nhân FLOOR_WORKER) -> `workerId`. */
  workerId: string;
  /** true = thống kê / Admin nhập thay -> đợt / lô cả tổ (`isTeam`), khoá gom đợt không theo người. */
  viaStats: boolean;
}

/** Người làm của 1 lần báo: có actor thì lấy actor, không thì chính người báo (đường cũ). */
export function workerIdOf(reportedById: string, actor?: FloorActor): string {
  return actor?.workerId ?? reportedById;
}

/** Đợt / lô cả tổ hay không. */
export function isTeamEntry(actor?: FloorActor): boolean {
  return actor?.viaStats === true;
}

type Db = Pick<PrismaTx, 'warehouse' | 'workshop'>;

/**
 * Công tắc "thống kê nhập thay" của 1 xưởng. `workshopId` null = xưởng mặc định (cùng quy tắc với hàng đợi, dùng cho MÁY chưa gắn
 * xưởng). KHÔNG dùng cho công nhân chưa gắn xưởng (thiết kế mục 8 Q8: công nhân NULL chỉ bị chặn theo xưởng của máy).
 */
export async function isStatsEntryEnabled(db: Db, workshopId: bigint | null): Promise<boolean> {
  const id = workshopId ?? (await loadDefaultWorkshopId(db));
  if (id == null) return false;
  const ws = await db.workshop.findUnique({ where: { id }, select: { statsEntryEnabled: true } });
  return ws?.statsEntryEnabled === true;
}

/** Tổ được nhập thay (thiết kế mục 1 K5): chỉ 3 tổ xưởng. */
export const STATS_ENTRY_STAGES = ['PHOI', 'HAN', 'SON'] as const;
export type StatsEntryStage = (typeof STATS_ENTRY_STAGES)[number];
