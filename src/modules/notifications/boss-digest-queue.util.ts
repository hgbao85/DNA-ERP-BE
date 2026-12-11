import { PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';

/** Mục vào hàng chờ tin sáng Giám đốc (bảng `boss_digest_items`, gói màn Sếp việc 4). */
export interface BossDigestQueueInput {
  type: string;
  /** Khoá gộp: cùng (type, dedupeKey) khi CHƯA gom thì chỉ còn 1 mục (count tăng, nội dung mới nhất). */
  dedupeKey: string;
  entityType?: string | null;
  entityId?: string | null;
  title: string;
  message: string;
  /** Tham số gốc của tin (dùng để dựng tin sáng; BE-D tra theo entityType / entityId). */
  data?: unknown;
  actorId?: string | null;
  /** Thời điểm sự kiện (mặc định now). */
  at?: Date;
}

/**
 * Ghi 1 mục "để biết" vào hàng chờ tin sáng Giám đốc. Upsert theo (type, dedupeKey) với mục CHƯA gom
 * (`digestKey IS NULL` - index một phần `boss_digest_items_type_dedupeKey_pending_key`): trùng thì tăng `count`, giữ `firstAt`,
 * cập nhật `lastAt` / tiêu đề / nội dung / data mới nhất. Mục đã gom thì tạo mục mới. Lỗi ghi được NÉM ra: nơi gọi tự quyết định
 * (trong `tx` thì làm hỏng transaction - không mất mục; ngoài `tx` thì gửi lẻ cho Giám đốc).
 */
export async function enqueueBossDigestItem(
  client: PrismaServiceType | PrismaTx,
  input: BossDigestQueueInput,
): Promise<void> {
  const at = input.at ?? new Date();
  const data = input.data === undefined || input.data === null ? null : JSON.stringify(input.data);
  await client.$executeRaw`
    INSERT INTO "boss_digest_items"
      ("type", "dedupeKey", "entityType", "entityId", "title", "message", "data", "actorId", "firstAt", "lastAt", "count")
    VALUES
      (${input.type}, ${input.dedupeKey}, ${input.entityType ?? null}, ${input.entityId ?? null}, ${input.title},
       ${input.message}, ${data}::jsonb, ${input.actorId ?? null}, ${at}, ${at}, 1)
    ON CONFLICT ("type", "dedupeKey") WHERE "digestKey" IS NULL
    DO UPDATE SET
      "count" = "boss_digest_items"."count" + 1,
      "lastAt" = EXCLUDED."lastAt",
      "title" = EXCLUDED."title",
      "message" = EXCLUDED."message",
      "data" = EXCLUDED."data",
      "entityType" = EXCLUDED."entityType",
      "entityId" = EXCLUDED."entityId",
      "actorId" = EXCLUDED."actorId"`;
}
