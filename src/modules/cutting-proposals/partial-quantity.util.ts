import { BadRequestException } from '@nestjs/common';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';

/**
 * Tính cắt nháp đợt 4 (07/12/2026, anh Nhân câu 3 "cho chọn ít hơn số bộ"): lượt tính có thể làm ÍT HƠN số bộ của dòng lệnh
 * chưa gom. Số bộ chọn nằm ở CuttingProposalItem.quantity (bộ giải đọc từ đó); SKU làm ít hơn được ghi thêm vào
 * CuttingProposal.solverOptions.partialQuantities ({ [ProductionInvoiceItem.id]: số bộ }) để:
 *   - cổng "lỗi thời" không coi chênh số bộ (dòng 100, nháp 60) là Sales đã sửa số;
 *   - lúc tạo lệnh (attachToInvoice) tách dòng: dòng gốc còn đúng số bộ đã tính, phần còn lại thành dòng mới chưa gom.
 */
export const PARTIAL_QUANTITIES_KEY = 'partialQuantities';

/** Số bộ KHSX chọn theo id dòng; kiểm id phải nằm trong tập đang tính và không lặp. */
export function parseWantedQuantities(
  quantities: { productionInvoiceItemId: string; quantity: number }[] | undefined,
  itemIds: bigint[],
): Map<bigint, number> {
  const out = new Map<bigint, number>();
  if (!quantities || quantities.length === 0) return out;
  const inBatch = new Set(itemIds);
  for (const q of quantities) {
    const id = parseBigIntId(q.productionInvoiceItemId);
    if (!inBatch.has(id)) {
      throw new BadRequestException(
        `Số bộ gửi cho dòng ${q.productionInvoiceItemId} nhưng dòng này không nằm trong lượt tính`,
      );
    }
    if (out.has(id)) {
      throw new BadRequestException(`Số bộ của dòng ${q.productionInvoiceItemId} bị gửi 2 lần`);
    }
    out.set(id, q.quantity);
  }
  return out;
}

/** Đọc partialQuantities từ solverOptions (JSON) - id dòng (chuỗi) -> số bộ đã tính. */
export function partialQuantitiesOf(solverOptions: unknown): Map<string, number> {
  const raw = (solverOptions as Record<string, unknown> | null | undefined)?.[
    PARTIAL_QUANTITIES_KEY
  ];
  const out = new Map<string, number>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isInteger(v) && v > 0) out.set(k, v);
  }
  return out;
}

/**
 * Số bộ của dòng đã đổi tới mức phương án không dùng được nữa?
 *   - làm đủ: phải khớp đúng như trước (Sales sửa số -> tính lại);
 *   - làm ít hơn: chỉ hỏng khi dòng còn ÍT hơn số đã tính (Sales giảm dưới phần đã chọn). Dòng tăng hoặc bằng: phần còn lại
 *     lớn hơn / bằng 0, vẫn tách được.
 */
export function isQuantityStale(current: number, snapshot: number, partial: boolean): boolean {
  return partial ? current < snapshot : current !== snapshot;
}
