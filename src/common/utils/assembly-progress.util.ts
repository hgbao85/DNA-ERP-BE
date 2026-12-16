import type { PrismaTx } from '../../prisma/prisma.service';

/**
 * Hàng gỗ/sofa (11/12/2026): tiến độ lắp ráp do thủ kho báo (AssemblyRecord). Dòng đã huỷ (cancelledAt) không tính.
 */

/** Khoá advisory theo dòng lệnh - 2 lần báo lắp ráp cùng lúc không vượt số bộ. */
export const assemblyLockKey = (productionInvoiceItemId: bigint): string =>
  `assembly:${productionInvoiceItemId}`;

/** Tổng số bộ đã lắp ráp (chưa huỷ) của 1 dòng lệnh. */
export async function sumAssembledSets(
  db: Pick<PrismaTx, 'assemblyRecord'>,
  productionInvoiceItemId: bigint,
): Promise<number> {
  const r = await db.assemblyRecord.aggregate({
    where: { productionInvoiceItemId, cancelledAt: null },
    _sum: { setsAssembled: true },
  });
  return r._sum.setsAssembled ?? 0;
}

/** Bản định mức có ít nhất 1 mảnh gỗ (BomPiece.needsGo) = SKU có bước lắp ráp. */
export async function loadWoodRevisionIds(
  db: Pick<PrismaTx, 'bomPiece'>,
  bomRevisionIds: bigint[],
): Promise<Set<string>> {
  if (bomRevisionIds.length === 0) return new Set();
  const rows = await db.bomPiece.findMany({
    where: { bomRevisionId: { in: [...new Set(bomRevisionIds)] }, needsGo: true },
    select: { bomRevisionId: true, needsGo: true },
    distinct: ['bomRevisionId'],
  });
  // Lọc lại needsGo ở tầng ứng dụng (phòng hờ nguồn đọc không áp where - vd bản giả lập trong test).
  return new Set(rows.filter((r) => r.needsGo === true).map((r) => String(r.bomRevisionId)));
}

export interface AssemblyProgress {
  woodRevisionIds: Set<string>;
  /** itemId -> số bộ đã lắp (chưa huỷ). */
  setsByItem: Map<string, number>;
}

/** Số bộ đã lắp (chưa huỷ) theo dòng lệnh - khi người gọi đã có sẵn danh sách mảnh (tự biết SKU nào có mảnh gỗ). */
export async function loadAssembledSetsByItem(
  db: Pick<PrismaTx, 'assemblyRecord'>,
  productionInvoiceItemIds: bigint[],
): Promise<Map<string, number>> {
  if (productionInvoiceItemIds.length === 0) return new Map();
  const sums = await db.assemblyRecord.groupBy({
    by: ['productionInvoiceItemId'],
    where: { productionInvoiceItemId: { in: productionInvoiceItemIds }, cancelledAt: null },
    _sum: { setsAssembled: true },
  });
  return new Map(sums.map((s) => [String(s.productionInvoiceItemId), s._sum.setsAssembled ?? 0]));
}

export async function loadAssemblyProgress(
  db: Pick<PrismaTx, 'bomPiece' | 'assemblyRecord'>,
  productionInvoiceItemIds: bigint[],
  bomRevisionIds: bigint[],
): Promise<AssemblyProgress> {
  // Bọc async để lỗi ném ngay lúc gọi cũng thành promise bị từ chối - không để 1 nhánh của Promise.all bị bỏ rơi (unhandled).
  const sumsP = (async () =>
    productionInvoiceItemIds.length
      ? db.assemblyRecord.groupBy({
          by: ['productionInvoiceItemId'],
          where: { productionInvoiceItemId: { in: productionInvoiceItemIds }, cancelledAt: null },
          _sum: { setsAssembled: true },
        })
      : [])();
  const [woodRevisionIds, sums] = await Promise.all([
    loadWoodRevisionIds(db, bomRevisionIds),
    sumsP,
  ]);
  return {
    woodRevisionIds,
    setsByItem: new Map(
      sums.map((s) => [String(s.productionInvoiceItemId), s._sum.setsAssembled ?? 0]),
    ),
  };
}

/**
 * Hàng gỗ/sofa (12/12/2026, quản lý câu 6a): chuyền kiểm mỗi mảnh không vượt số bộ thủ kho đã báo LẮP XONG × số mảnh / bộ. Áp cho
 * MỌI mảnh (gỗ lẫn sắt) của SKU có mảnh gỗ. SKU không có mảnh gỗ: không chặn (Infinity).
 */
export function assemblyReadyCap(
  hasWood: boolean,
  assembledSets: number,
  qtyPerUnit: number,
): number {
  return hasWood ? assembledSets * qtyPerUnit : Number.POSITIVE_INFINITY;
}

/** "Hiện có" của chuyền kiểm sau khi chặn theo lắp ráp. */
export const capReadyByAssembly = (readyQty: number, cap: number): number =>
  Math.min(readyQty, cap);

/** Trần lắp ráp của 1 (SKU, mảnh) - đọc trong tx dưới khoá chuyền kiểm khi dùng để chặn. */
export async function loadAssemblyPieceCap(
  db: Pick<PrismaTx, 'bomPiece' | 'assemblyRecord'>,
  input: { itemId: bigint; bomRevisionId: bigint; pieceId: bigint },
): Promise<number> {
  const [wood, bp] = await Promise.all([
    db.bomPiece.findFirst({
      where: { bomRevisionId: input.bomRevisionId, needsGo: true },
      select: { id: true, needsGo: true },
    }),
    db.bomPiece.findUnique({
      where: {
        bomRevisionId_pieceId: { bomRevisionId: input.bomRevisionId, pieceId: input.pieceId },
      },
      select: { qtyPerUnit: true },
    }),
  ]);
  if (wood?.needsGo !== true || !bp) return Number.POSITIVE_INFINITY;
  return assemblyReadyCap(true, await sumAssembledSets(db, input.itemId), bp.qtyPerUnit);
}
