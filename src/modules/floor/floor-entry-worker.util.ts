import { BadRequestException } from '@nestjs/common';
import { MfgStage } from '../../generated/prisma/client';
import { BUSINESS_ROLES } from '../../common/constants/roles.constant';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import type { PrismaTx } from '../../prisma/prisma.service';
import { FloorActor, isStatsEntryEnabled } from './floor-actor';
import { loadDefaultWorkshopId, queueWorkshopIdOfPi } from './floor-queue-workshop.util';

/**
 * Gói 2 (08/12/2026): phần dùng chung để kiểm "người làm" khi thống kê nhập thay. Nằm ở file thuần (không phụ thuộc module) để cả
 * FloorEntryService, ProductionBatchesController và MaterialYieldRecipeProductionService dùng được mà không vòng import.
 */

export const STAGE_LABEL: Record<string, string> = { PHOI: 'Phôi', HAN: 'Hàn', SON: 'Sơn' };

export const CHOOSE_WORKER_MESSAGE = 'Chọn công nhân đã làm';

/** Tên xưởng bỏ chữ "Xưởng" ở đầu (nếu có) để ghép câu không bị lặp. */
export function workshopShortName(name: string | null | undefined): string {
  const trimmed = name?.trim() ?? '';
  return trimmed.replace(/^xưởng\s+/iu, '');
}

/** "Xưởng {tên}" - tên đã bắt đầu bằng chữ "Xưởng" thì giữ nguyên. */
export function workshopLabel(name: string | null | undefined): string {
  const short = workshopShortName(name);
  return short ? `Xưởng ${short}` : 'Xưởng';
}

export function personName(u: { firstName: string; lastName: string; username?: string }): string {
  return `${u.lastName} ${u.firstName}`.trim() || u.username || '';
}

type WorkerDb = Pick<PrismaTx, 'user' | 'workshop'>;

/**
 * Kiểm công nhân được chọn làm người làm: FLOOR_WORKER, đúng tổ + đúng xưởng (công nhân chưa gắn xưởng KHÔNG hợp lệ, K10 / Q8),
 * còn hoạt động. Khoá tạm đăng nhập (`lockedUntil`) và chưa đặt PIN vẫn được chọn (Q10). Trả tên để ghép vào kết quả.
 */
export async function assertStatsWorker(
  db: WorkerDb,
  workerIdRaw: string,
  stage: MfgStage,
  workshopId: bigint | null,
): Promise<{ id: string; name: string }> {
  const worker = await db.user.findUnique({
    where: { id: workerIdRaw },
    select: {
      id: true,
      username: true,
      firstName: true,
      lastName: true,
      isActive: true,
      deletedAt: true,
      mfgRole: true,
      workshopId: true,
      roles: { select: { role: { select: { name: true } } } },
    },
  });
  const isWorker = worker?.roles.some((r) => r.role.name === BUSINESS_ROLES.FLOOR_WORKER) ?? false;
  if (!worker || !isWorker) {
    throw new BadRequestException('Công nhân đã chọn không tồn tại');
  }
  const name = personName(worker);
  const wsName =
    workshopId != null
      ? ((await db.workshop.findUnique({ where: { id: workshopId }, select: { name: true } }))
          ?.name ?? '')
      : '';
  const sameStage = worker.mfgRole === stage;
  const sameWorkshop = workshopId != null && worker.workshopId === workshopId;
  if (!sameStage || !sameWorkshop) {
    throw new BadRequestException(
      `Công nhân ${name} không thuộc tổ ${STAGE_LABEL[stage] ?? stage} của xưởng ${workshopShortName(wsName)}`,
    );
  }
  if (!worker.isActive || worker.deletedAt != null) {
    throw new BadRequestException(`Công nhân ${name} đã bị khoá`);
  }
  return { id: worker.id, name };
}

/**
 * Nhập tay (pat, mảnh vật tư TP, chân nhôm, chốt / pat tồn chung) ở xưởng của `workshopId`:
 * - xưởng tắt: như hôm nay, trả undefined (người làm = người nhập, đợt riêng; `workerId` gửi lên bị bỏ qua);
 * - xưởng bật: bắt buộc `workerId` (400 "Chọn công nhân đã làm"), kiểm công nhân đúng tổ Phôi + xưởng, trả `FloorActor` đợt cả tổ.
 */
export async function resolveManualActor(
  db: Pick<PrismaTx, 'user' | 'workshop' | 'warehouse'>,
  args: { enteredById: string; workerId: string | undefined; workshopId: bigint | null },
): Promise<FloorActor | undefined> {
  const enabled = await isStatsEntryEnabled(db, args.workshopId);
  if (!enabled) return undefined;
  if (!args.workerId) throw new BadRequestException(CHOOSE_WORKER_MESSAGE);
  const workshopId = args.workshopId ?? (await loadDefaultWorkshopId(db));
  await assertStatsWorker(db, args.workerId, MfgStage.PHOI, workshopId);
  return { enteredById: args.enteredById, workerId: args.workerId, viaStats: true };
}

/** Xưởng Phôi của 1 lệnh sản xuất (SKU): xưởng của PI chứa nó, PI chưa có xưởng thì xưởng mặc định. */
export async function phoiWorkshopOfOrder(
  db: Pick<PrismaTx, 'warehouse' | 'workshop' | 'productionInvoiceItem' | 'productionOrder'>,
  productionOrderId: string,
): Promise<bigint | null> {
  const order = await db.productionOrder.findUnique({
    where: { id: parseBigIntId(productionOrderId) },
    select: { productionInvoiceItem: { select: { productionInvoiceId: true } } },
  });
  const piId = order?.productionInvoiceItem.productionInvoiceId;
  if (piId == null) return null;
  return queueWorkshopIdOfPi(db, MfgStage.PHOI, piId);
}
