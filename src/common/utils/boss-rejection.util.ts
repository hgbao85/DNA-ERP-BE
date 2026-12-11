import { PrismaTx } from '../../prisma/prisma.service';

/** Một SKU trong ảnh chụp lịch sử từ chối (chụp lúc từ chối vì lệnh / dòng có thể bị xoá sau đó). */
export interface BossRejectionSkuSnapshot {
  skuCode: string;
  skuName: string;
  quantity: number | null;
  poCode: string | null;
  customerName: string | null;
}

export interface RecordBossRejectionInput {
  /** 'SKU' = mã hàng mới bị từ chối; 'LENH' = lệnh SX / đợt gộp bị từ chối. */
  kind: 'SKU' | 'LENH';
  planFormId?: bigint | null;
  mfgProductId?: bigint | null;
  productionInvoiceItemIds?: bigint[];
  /** Mã lệnh hiển thị (LSX, đợt gộp ghép bằng " + ") chụp TRƯỚC khi lệnh bị xoá. */
  lenhDisplayCode?: string | null;
  skus: BossRejectionSkuSnapshot[];
  /** Lý do Giám đốc ghi; cắt khoảng trắng 2 đầu, rỗng thì lưu null. */
  reason?: string | null;
  rejectedById: string;
  /** Mặc định = giờ hiện tại. */
  rejectedAt?: Date;
}

/**
 * Ghi 1 dòng lịch sử "Giám đốc đã từ chối" (việc 7 gói màn Sếp). Phải gọi TRONG transaction của lần từ chối (truyền `tx`):
 * ghi lỗi thì cả lần từ chối bị huỷ, không có chuyện đã từ chối mà thiếu lịch sử. Chỉ dùng cho Giám đốc từ chối - không gọi cho
 * QLSX từ chối, KHSX trả lệnh về hay huỷ lệnh.
 */
export async function recordBossRejection(
  tx: PrismaTx,
  input: RecordBossRejectionInput,
): Promise<bigint> {
  const reason = input.reason?.trim() ? input.reason.trim() : null;
  const row = await tx.bossRejection.create({
    data: {
      kind: input.kind,
      planFormId: input.planFormId ?? null,
      mfgProductId: input.mfgProductId ?? null,
      productionInvoiceItemIds: input.productionInvoiceItemIds ?? [],
      lenhDisplayCode: input.lenhDisplayCode?.trim() || null,
      skusSnapshot: input.skus.map((s) => ({
        skuCode: s.skuCode,
        skuName: s.skuName,
        quantity: s.quantity,
        poCode: s.poCode,
        customerName: s.customerName,
      })),
      reason,
      rejectedById: input.rejectedById,
      ...(input.rejectedAt ? { rejectedAt: input.rejectedAt } : {}),
    },
    select: { id: true },
  });
  return row.id;
}
