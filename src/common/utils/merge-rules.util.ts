import { ProdItemStageType } from '../../generated/prisma/client';

/**
 * LUẬT GỘP (2026-10-24, quản lý: "chỉ được gom các lệnh cách nhau khoảng 3 ngày đổ lại", "không được gộp 2 lệnh cách nhau quá xa",
 * "sẽ kiểm soát lúc lên kế hoạch"; người dùng: "giới hạn chỉ được gộp tối đa bao nhiêu đó SKU"). Áp ở mọi chỗ KHSX tạo/giữ một đợt cắt
 * chung: cutting-batch-solve, merge PI, lưu hạn lệnh gộp. Cùng một hàm để 3 chỗ không nói 3 kiểu.
 *
 * Mốc so sánh = MỐC CẦN SẮT RIÊNG của SKU: hạn mua hàng (`materialDeadline`), không có thì hạn Khung cơ khí (người dùng chốt
 * 2026-10-24). KHÔNG rơi về hạn của PI như frameDeadlineOf: lệnh gộp lấy hạn PI = hạn sớm nhất của nhóm, rơi về đó thì SKU chưa có mốc
 * bị tính như đang ở mốc sớm nhất -> báo vi phạm oan. SKU chưa có mốc riêng: bỏ qua (không chặn - không biết thì không kết luận).
 *
 * KHUNG N NGÀY TÍNH CẢ NGÀY ĐẦU (quản lý 2026-10-24: "ngày 1 gộp được ngày 3, ngày 1 ko được gộp với ngày 4", "bắt buộc chỉ được gộp
 * tối đa 2 lệnh"): windowDays nghĩa là mốc sớm nhất và muộn nhất CHÊNH tối đa windowDays − 1 ngày.
 * 13/11/2026: Sếp nâng khung mặc định từ 3 lên 5 ngày - mốc ngày 10 gộp được ngày 14 (chênh 4),
 * không gộp được ngày 15 (chênh 5).
 */
/** Chênh lệch tối đa (ngày) giữa mốc sớm nhất và muộn nhất với khung `windowDays` ngày tính cả ngày đầu. */
export function maxGapDays(windowDays: number): number {
  return Math.max(0, windowDays - 1);
}
export interface MergeRuleItem {
  materialDeadline: Date | null;
  stages: { stageType: ProdItemStageType; deadline: Date }[];
  /** tên hiện trong câu báo, vd mã SKU */
  label: string;
  /**
   * Khoá đếm SKU - lấy bằng `mergeGroupKeyOf`. Các dòng chung khoá chỉ tính 1 SKU trong luật "tối đa N SKU". Trống = mỗi dòng là 1 SKU.
   * - 09/12/2026: các phần chưa gom của cùng một dòng đơn (tách khi tính ít hơn số bộ) tính 1;
   * - 10/12/2026 (quản lý xưởng trả lời): CÙNG MẪU khác màu tính 1, kể cả khác đơn, khác khách (GP-214, GP-214-2, GP-214-3)
   *   -> khoá = mẫu sản phẩm (mfgProductId); màu dây / vải nệm nằm ở dòng đơn nên không làm khác mẫu.
   */
  groupKey?: string | null;
}

/** Khoá đếm SKU của 1 dòng: mẫu sản phẩm; thiếu mẫu thì dòng đơn; thiếu cả hai -> null (tính riêng). */
export function mergeGroupKeyOf(item: {
  mfgProductId?: bigint | string | number | null;
  salesOrderItemId?: bigint | string | number | null;
}): string | null {
  if (item.mfgProductId != null) return `p${String(item.mfgProductId)}`;
  if (item.salesOrderItemId != null) return `d${String(item.salesOrderItemId)}`;
  return null;
}

/** Số SKU theo luật gộp: các dòng cùng `groupKey` (cùng mẫu) tính 1. */
export function mergeSkuCount(items: Pick<MergeRuleItem, 'groupKey'>[]): number {
  const keys = new Set<string>();
  let loose = 0;
  for (const i of items) {
    if (i.groupKey) keys.add(i.groupKey);
    else loose++;
  }
  return keys.size + loose;
}

export interface MergeRuleResult {
  ok: boolean;
  count: number;
  /** ngày giữa mốc sớm nhất và muộn nhất (làm tròn), null khi < 2 SKU có mốc */
  spanDays: number | null;
  windowDays: number;
  maxSkus: number;
  /** câu báo tiếng Việt khi vi phạm (gộp cả 2 lý do nếu có), null khi ok */
  reason: string | null;
}

const DAY_MS = 86_400_000;

/** Nhãn trong câu báo: "GHE-J55 (PO RP-…633975)" - nhiều đơn cùng SKU thì chỉ mã SKU không phân biệt được đơn nào. */
export function skuLabel(factoryCode: string, orderCode?: string | null): string {
  return orderCode ? `${factoryCode} (${orderCode})` : factoryCode;
}

export function ownSteelDeadlineOf(
  item: Pick<MergeRuleItem, 'materialDeadline' | 'stages'>,
): Date | null {
  return (
    item.materialDeadline ??
    item.stages.find((s) => s.stageType === ProdItemStageType.FRAME)?.deadline ??
    null
  );
}

/**
 * `context` đổi chủ ngữ câu báo: 'batch' = đợt đang tính/gộp, 'invoice' = lệnh gộp đang sửa hạn. Số SKU chỉ kiểm khi 'batch' (sửa hạn
 * không đổi số SKU của lệnh).
 */
export function checkMergeRules(
  items: MergeRuleItem[],
  cfg: { windowDays: number; maxSkus: number },
  context: 'batch' | 'invoice' = 'batch',
): MergeRuleResult {
  const reasons: string[] = [];
  const count = mergeSkuCount(items);
  if (context === 'batch' && count > cfg.maxSkus) {
    reasons.push(`Đợt gồm ${count} SKU, tối đa ${cfg.maxSkus} SKU mỗi đợt/lệnh gộp.`);
  }
  const dated = items
    .map((i) => ({ label: i.label, at: ownSteelDeadlineOf(i) }))
    .filter((x): x is { label: string; at: Date } => x.at !== null)
    .sort((a, b) => a.at.getTime() - b.at.getTime());
  let spanDays: number | null = null;
  if (dated.length >= 2) {
    const first = dated[0];
    const last = dated[dated.length - 1];
    // 24/11/2026 (nghiệp vụ, file huỷ lệnh câu 3 "Thêm"): BỎ chặn "chênh tối đa N ngày" khi gộp - không chặn nữa, chỉ ưu tiên gộp
    // các lệnh có mốc gần nhau (gợi ý gộp xếp theo độ chênh). spanDays vẫn trả để màn hiện độ chênh; luật số SKU tối đa giữ nguyên.
    spanDays = Math.round((last.at.getTime() - first.at.getTime()) / DAY_MS);
  }
  return {
    ok: reasons.length === 0,
    count,
    spanDays,
    windowDays: cfg.windowDays,
    maxSkus: cfg.maxSkus,
    reason: reasons.length ? reasons.join(' ') : null,
  };
}
