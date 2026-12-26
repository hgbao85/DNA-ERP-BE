import type { PrismaTx } from '../../prisma/prisma.service';

/** Tên kho để đưa vào câu cho người dùng (26/12/2026: người dùng không đọc được mã kho). Không thấy kho thì trả mã. */
export async function warehouseNameOf(
  db: Pick<PrismaTx, 'warehouse'>,
  code: string,
): Promise<string> {
  const warehouse = await db.warehouse.findUnique({ where: { code }, select: { name: true } });
  return warehouse?.name ?? code;
}
