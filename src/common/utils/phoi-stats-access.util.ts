import { MfgStage } from '../../generated/prisma/client';
import type { PrismaServiceType } from '../../prisma/prisma.service';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../constants/roles.constant';

export interface PhoiStatsAccess {
  isAdmin: boolean;
  /** Chỉ được làm cho xưởng này; null = mọi xưởng. */
  workshopId: bigint | null;
  workshopName: string | null;
}

/** Thống kê có tổ Phôi (`statsStages`) hoặc Admin; không phải thì null. Đọc DB mỗi lần nên Admin gỡ tổ là có hiệu lực ngay. */
export async function loadPhoiStatsAccess(
  prisma: Pick<PrismaServiceType, 'user'>,
  userId: string,
): Promise<PhoiStatsAccess | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      statsStages: true,
      workshopId: true,
      workshop: { select: { name: true } },
      roles: { select: { role: { select: { name: true } } } },
    },
  });
  if (!user) return null;
  const roles = user.roles.map((r) => r.role.name);
  if (roles.includes(DEFAULT_ROLES.ADMIN)) {
    return { isAdmin: true, workshopId: null, workshopName: null };
  }
  // Công nhân không bao giờ được, dù dữ liệu có lỡ gán tổ.
  if (roles.includes(BUSINESS_ROLES.FLOOR_WORKER) || !user.statsStages.includes(MfgStage.PHOI)) {
    return null;
  }
  return {
    isAdmin: false,
    workshopId: user.workshopId,
    workshopName: user.workshop?.name ?? null,
  };
}
