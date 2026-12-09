import { BadRequestException } from '@nestjs/common';
import { MfgRole } from '../../generated/prisma/client';
import { BUSINESS_ROLES } from '../../common/constants/roles.constant';
import type { PrismaTx } from '../../prisma/prisma.service';
import { personName } from '../floor/floor-entry-worker.util';

/**
 * CK / ĐG ghi tên (09/12/2026): thủ kho thành phẩm nhập chuyền kiểm / đóng gói THAY công nhân. Phần dùng chung để đọc công tắc
 * của kho và kiểm "người làm". File thuần (chỉ nhận db), không phụ thuộc service nào.
 */

export type FgEntryKind = 'TRANSFER_CHECK' | 'PACKAGING';

export const FG_ENTRY_KINDS: readonly FgEntryKind[] = ['TRANSFER_CHECK', 'PACKAGING'];

export const FG_CHOOSE_WORKER_MESSAGE = 'Chọn công nhân đã làm';

const KIND_ROLE: Record<FgEntryKind, MfgRole> = {
  TRANSFER_CHECK: MfgRole.CHUYEN_KIEM,
  PACKAGING: MfgRole.DONG_GOI,
};

const KIND_LABEL: Record<FgEntryKind, string> = {
  TRANSFER_CHECK: 'Chuyền kiểm',
  PACKAGING: 'Đóng gói',
};

type FgDb = Pick<PrismaTx, 'user' | 'warehouse'>;

export function parseFgEntryKind(raw: string | undefined): FgEntryKind {
  if (raw === 'TRANSFER_CHECK' || raw === 'PACKAGING') return raw;
  throw new BadRequestException('Loại không hợp lệ (TRANSFER_CHECK / PACKAGING)');
}

/** Công tắc + tên của kho thành phẩm có mã `warehouseCode` (đọc DB, không nhớ đệm). Kho không có / chưa mã: tắt. */
export async function readFgEntrySwitch(
  db: Pick<PrismaTx, 'warehouse'>,
  warehouseCode: string | null,
): Promise<{ enabled: boolean; name: string | null }> {
  if (warehouseCode == null) return { enabled: false, name: null };
  const wh = await db.warehouse.findUnique({
    where: { code: warehouseCode },
    select: { name: true, statsEntryEnabled: true },
  });
  return { enabled: wh?.statsEntryEnabled ?? false, name: wh?.name ?? null };
}

/**
 * Kiểm công nhân được chọn: chưa xoá, còn hoạt động, có vai FLOOR_WORKER, mfgRole đúng tổ, `warehouseScope` = mã kho của SKU.
 * Khoá tạm đăng nhập và chưa đặt PIN vẫn được chọn (như gói 2). Trả id + tên.
 */
export async function assertFgWorker(
  db: Pick<PrismaTx, 'user'>,
  workerId: string,
  kind: FgEntryKind,
  warehouseCode: string | null,
  warehouseName: string | null,
): Promise<{ id: string; name: string }> {
  const worker = await db.user.findUnique({
    where: { id: workerId },
    select: {
      id: true,
      username: true,
      firstName: true,
      lastName: true,
      isActive: true,
      deletedAt: true,
      mfgRole: true,
      warehouseScope: true,
      roles: { select: { role: { select: { name: true } } } },
    },
  });
  const isWorker = worker?.roles.some((r) => r.role.name === BUSINESS_ROLES.FLOOR_WORKER) ?? false;
  if (!worker || !isWorker || worker.deletedAt != null) {
    throw new BadRequestException('Công nhân đã chọn không tồn tại');
  }
  const name = personName(worker);
  // Cùng câu gói 2 (floor-entry-worker.util) cho tài khoản đã khoá - thủ kho biết phải chọn người khác, không nhầm là sai tổ.
  if (!worker.isActive) {
    throw new BadRequestException(`Công nhân ${name} đã bị khoá`);
  }
  const okGroup =
    worker.mfgRole === KIND_ROLE[kind] &&
    warehouseCode != null &&
    worker.warehouseScope === warehouseCode;
  if (!okGroup) {
    throw new BadRequestException(
      `${name} không thuộc tổ ${KIND_LABEL[kind]} của ${warehouseName ?? warehouseCode ?? 'kho này'}`,
    );
  }
  return { id: worker.id, name };
}

/**
 * Quy tắc K4 cho 1 lần nhập: kho bật thì bắt buộc `workerId` (400); có `workerId` (bật hoặc tắt) thì kiểm đúng tổ + đúng kho.
 * Trả `workerId` để lưu, hoặc null (kho tắt và không chọn).
 */
export async function resolveFgEntryWorker(
  db: FgDb,
  args: { workerId: string | undefined; kind: FgEntryKind; warehouseCode: string | null },
): Promise<string | null> {
  const sw = await readFgEntrySwitch(db, args.warehouseCode);
  if (!args.workerId) {
    if (sw.enabled) throw new BadRequestException(FG_CHOOSE_WORKER_MESSAGE);
    return null;
  }
  const w = await assertFgWorker(db, args.workerId, args.kind, args.warehouseCode, sw.name);
  return w.id;
}

/** Công nhân hợp lệ của 1 kho theo tổ, sắp theo tên. */
export async function listFgWorkers(
  db: Pick<PrismaTx, 'user'>,
  kind: FgEntryKind,
  warehouseCode: string,
): Promise<Array<{ id: string; name: string; username: string; pinPending: boolean }>> {
  const rows = await db.user.findMany({
    where: {
      deletedAt: null,
      isActive: true,
      mfgRole: KIND_ROLE[kind],
      warehouseScope: warehouseCode,
      roles: { some: { role: { name: BUSINESS_ROLES.FLOOR_WORKER } } },
    },
    select: { id: true, username: true, firstName: true, lastName: true, pinPending: true },
  });
  return rows
    .map((u) => ({
      id: u.id,
      name: personName(u),
      username: u.username,
      pinPending: u.pinPending,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'vi'));
}
