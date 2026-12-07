import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request } from 'express';
import { PermissionAction, WarehouseKind } from '../../generated/prisma/client';
import { PERMISSION_MODULES } from '../../common/constants/permission-modules.constant';
import { BUSINESS_ROLES } from '../../common/constants/roles.constant';
import { AuthenticatedUser } from '../../common/interfaces/jwt-payload.interface';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';

/**
 * Quyền màn Tính cắt nháp (anh Nhân 07/12/2026, câu 7: "người được tính nháp: thủ kho Phôi, KHSX và QLSX").
 *
 * KHÔNG cấp CUTTING_PROPOSAL cho WAREHOUSE_STAFF: đó là vai nền của gần như mọi tài khoản văn phòng, và CUTTING_PROPOSAL:CREATE
 * còn mở "Tính lại" trên lệnh thật. Thay vào đó các route tính nháp dùng guard riêng này:
 * - VIEW: có CUTTING_PROPOSAL:VIEW (như trước), HOẶC là thủ kho Phôi.
 * - CREATE: (có CUTTING_PROPOSAL:CREATE VÀ là KHSX hoặc QLSX), HOẶC là thủ kho Phôi.
 * Thủ kho Phôi = WAREHOUSE_STAFF đang làm (warehouseScope) một kho loại PHOI; chỉ tính / xoá / huỷ được lượt của xưởng kho đó
 * (service kiểm theo `phoiWorkshopId` guard gắn vào request).
 */
export const CUTTING_DRAFT_ACCESS_KEY = 'cuttingDraftAccess';
export type CuttingDraftAction = 'VIEW' | 'CREATE';
export const CuttingDraftAccess = (action: CuttingDraftAction) =>
  SetMetadata(CUTTING_DRAFT_ACCESS_KEY, action);

export interface CuttingDraftScope {
  /** Có giá trị khi người gọi vào được NHỜ là thủ kho Phôi (không có quyền KHSX/QLSX) - chỉ làm việc với xưởng này. */
  phoiWorkshopId: string | null;
}
export type CuttingDraftRequest = Request & {
  user: AuthenticatedUser;
  cuttingDraftScope?: CuttingDraftScope;
};

const PLANNER_ROLES: string[] = [
  BUSINESS_ROLES.PRODUCTION_PLANNER,
  BUSINESS_ROLES.PRODUCTION_MANAGER,
];

@Injectable()
export class CuttingDraftAccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const action = this.reflector.getAllAndOverride<CuttingDraftAction | undefined>(
      CUTTING_DRAFT_ACCESS_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!action) return true;
    const req = context.switchToHttp().getRequest<CuttingDraftRequest>();
    const user = req.user;
    const perms = new Set(user?.permissions ?? []);
    const roles = user?.roles ?? [];
    const has = (a: PermissionAction) => perms.has(`${PERMISSION_MODULES.CUTTING_PROPOSAL}:${a}`);

    const plannerOk =
      action === 'VIEW'
        ? has(PermissionAction.VIEW)
        : has(PermissionAction.CREATE) && roles.some((r) => PLANNER_ROLES.includes(r));
    if (plannerOk) {
      req.cuttingDraftScope = { phoiWorkshopId: null };
      return true;
    }

    const phoiWorkshopId = await this.phoiKeeperWorkshopId(user);
    if (phoiWorkshopId) {
      req.cuttingDraftScope = { phoiWorkshopId };
      return true;
    }
    throw new ForbiddenException(
      'Chỉ thủ kho Phôi, KHSX và QLSX được dùng Tính cắt nháp. Thủ kho Phôi cần đang làm đúng kho Phôi (ô "Kho đang làm").',
    );
  }

  private async phoiKeeperWorkshopId(user: AuthenticatedUser | undefined): Promise<string | null> {
    if (!user?.warehouseScope || !user.roles.includes(BUSINESS_ROLES.WAREHOUSE_STAFF)) return null;
    const wh = await this.prisma.warehouse.findUnique({
      where: { code: user.warehouseScope },
      select: { kind: true, workshopId: true, isActive: true },
    });
    if (!wh || !wh.isActive || wh.kind !== WarehouseKind.PHOI || wh.workshopId == null) return null;
    return wh.workshopId.toString();
  }
}
