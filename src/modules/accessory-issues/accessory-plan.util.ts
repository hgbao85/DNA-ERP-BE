/**
 * Định mức "phụ kiện theo lệnh" (12/12/2026) - hàm thuần, dùng chung cho kế hoạch (GET plan) lẫn trần lúc ghi
 * (AccessoryIssuesService.createInTx) để 2 nơi không tính lệch nhau.
 *
 * Gồm 2 nguồn, gộp theo vật tư:
 *  - BomAccessoryItem kind=ACCESSORY (ốc vít, bulon, nệm... khai theo BỘ): qtyPerUnit × số bộ của lệnh.
 *  - Vật tư của mảnh gỗ (BomPiece.needsGo, PieceMaterialItem có vật tư nhóm OTHER = "Gỗ / vải / mút" ở định mức):
 *    qtyPerPiece × số mảnh / bộ × số bộ của lệnh.
 * Dòng "chọn một" (loại dây / loại nệm Sales chọn - bom_option) mà lệnh không chọn thì bỏ (`excluded`, xem bom-option.util).
 */

export interface AccessoryPlanItemRow {
  bomRevisionId: bigint;
  materialId: bigint;
  qtyPerUnit: number;
}

export interface WoodPieceRow {
  bomRevisionId: bigint;
  pieceId: bigint;
  qtyPerUnit: number;
}

export interface WoodMaterialRow {
  bomRevisionId: bigint;
  pieceId: bigint;
  materialId: bigint;
  qtyPerPiece: number;
}

export interface AccessoryPlanOrder {
  bomRevisionId: bigint;
  quantity: number;
}

export interface AccessoryPlanLine {
  materialId: bigint;
  plannedQty: number;
  /** Có phần từ mảnh gỗ (gỗ / vải / mút) - FE ghi chú nguồn. */
  fromWoodPiece: boolean;
  /** Có phần từ phụ kiện khai theo bộ. */
  fromAccessory: boolean;
}

/** Làm tròn 4 số lẻ (Decimal(14,4)) - cùng lý do round4 ở PackagingIssuesService (0,57 × 100 = 56,99999999999999). */
export const round4 = (n: number): number => Math.round(n * 1e4) / 1e4 + 0;

/** Định mức phụ kiện của 1 lệnh, gộp theo vật tư (giữ thứ tự gặp đầu tiên: phụ kiện trước, mảnh gỗ sau). */
export function accessoryPlanForOrder(
  order: AccessoryPlanOrder,
  excluded: Set<string>,
  accessoryItems: AccessoryPlanItemRow[],
  woodPieces: WoodPieceRow[],
  woodMaterials: WoodMaterialRow[],
): AccessoryPlanLine[] {
  const byMaterial = new Map<string, AccessoryPlanLine>();
  const add = (materialId: bigint, qty: number, wood: boolean) => {
    const key = materialId.toString();
    if (excluded.has(key)) return;
    const line = byMaterial.get(key) ?? {
      materialId,
      plannedQty: 0,
      fromWoodPiece: false,
      fromAccessory: false,
    };
    line.plannedQty += qty;
    if (wood) line.fromWoodPiece = true;
    else line.fromAccessory = true;
    byMaterial.set(key, line);
  };
  for (const item of accessoryItems) {
    if (item.bomRevisionId !== order.bomRevisionId) continue;
    add(item.materialId, item.qtyPerUnit * order.quantity, false);
  }
  const piecesPerSet = new Map<string, number>();
  for (const bp of woodPieces) {
    if (bp.bomRevisionId !== order.bomRevisionId) continue;
    piecesPerSet.set(bp.pieceId.toString(), bp.qtyPerUnit);
  }
  for (const m of woodMaterials) {
    if (m.bomRevisionId !== order.bomRevisionId) continue;
    // Chỉ mảnh gỗ của đúng bản định mức này - vật tư nhóm OTHER khai ở mảnh sắt (nếu có) không thuộc luồng này.
    const perSet = piecesPerSet.get(m.pieceId.toString());
    if (perSet == null) continue;
    add(m.materialId, m.qtyPerPiece * perSet * order.quantity, true);
  }
  return [...byMaterial.values()]
    .map((l) => ({ ...l, plannedQty: round4(l.plannedQty) }))
    .filter((l) => l.plannedQty > 0);
}
