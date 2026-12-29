import type { PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';

/** Mã vật tư cho câu lỗi người dùng đọc (id nội bộ không giúp được gì). */
export async function materialCodeOf(
  db: PrismaServiceType | PrismaTx,
  materialId: bigint,
): Promise<string> {
  const material = await db.material.findUnique({
    where: { id: materialId },
    select: { code: true },
  });
  return material?.code ?? 'vật tư này';
}

/** "Sắt hộp 6zem · 20x20": một tên sắt có nhiều cỡ nên câu báo phải kèm quy cách. */
export function materialLabel(m: { name: string; spec?: string | null }): string {
  const spec = m.spec?.trim();
  return spec ? `${m.name} · ${spec}` : m.name;
}
