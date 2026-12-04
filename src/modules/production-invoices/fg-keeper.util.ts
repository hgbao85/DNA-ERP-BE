import { ForbiddenException } from '@nestjs/common';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../common/constants/roles.constant';

export interface FgKeeperActor {
  roles: string[];
  warehouseScope: string | null;
}

/**
 * Lỗi C3 (04/12): ghi chuyền kiểm / đóng gói chỉ đòi quyền chung PRODUCTION_INVOICE:UPDATE (nằm trong vai nền của mọi tài khoản
 * văn phòng). Luật đúng: chỉ Admin hoặc thủ kho Thành phẩm của ĐÚNG kho chứa SKU (item.warehouseCode).
 */
export function isFinishedGoodsKeeper(
  actor: FgKeeperActor,
  item: { warehouseCode: string | null },
): boolean {
  if (actor.roles.includes(DEFAULT_ROLES.ADMIN)) return true;
  return (
    actor.roles.includes(BUSINESS_ROLES.WAREHOUSE_STAFF) &&
    item.warehouseCode != null &&
    actor.warehouseScope === item.warehouseCode
  );
}

/** Ném 403 (tiếng Việt) khi người thao tác không phải Admin / thủ kho Thành phẩm của kho chứa SKU. */
export function assertFinishedGoodsKeeper(
  actor: FgKeeperActor,
  item: { warehouseCode: string | null },
  warehouseName: string | null,
  action: string,
): void {
  if (isFinishedGoodsKeeper(actor, item)) return;
  if (item.warehouseCode == null) {
    throw new ForbiddenException(
      `SKU này chưa chọn kho thành phẩm - chỉ Admin được ${action}; nhờ QLSX chọn kho thành phẩm cho SKU`,
    );
  }
  const label = warehouseName ?? `kho '${item.warehouseCode}'`;
  throw new ForbiddenException(
    `Chỉ thủ kho của ${label} hoặc Admin được ${action} cho SKU này (nếu bạn phụ trách kho đó, đổi kho đang làm sang kho đó rồi thử lại)`,
  );
}
