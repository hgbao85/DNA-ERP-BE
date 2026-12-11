import { PrismaTx } from '../../prisma/prisma.service';
import { BUSINESS_ROLES } from '../constants/roles.constant';

/** Phần của PrismaClient / PrismaTx mà hàm cần (để test không phải dựng cả client). */
type UserReader = Pick<PrismaTx, 'user'>;

/**
 * Người nhận tin sáng Giám đốc (việc 4 gói màn Sếp, chốt Q8 = a): tài khoản đang hoạt động có vai BOSS và KHÔNG có mfgRole - đúng
 * người mở được phân hệ Giám đốc trên app. Tài khoản BOSS có mfgRole vẫn nhận tin lẻ như cũ, không nhận tin sáng.
 * Dùng chung cho `emit()` (bỏ khỏi tin lẻ của 5 loại "để biết") và cho dựng / gửi tin sáng.
 */
export async function findBossDigestRecipientIds(client: UserReader): Promise<string[]> {
  const users = await client.user.findMany({
    where: {
      isActive: true,
      deletedAt: null,
      mfgRole: null,
      roles: { some: { role: { name: BUSINESS_ROLES.BOSS } } },
    },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  return users.map((u) => u.id);
}
