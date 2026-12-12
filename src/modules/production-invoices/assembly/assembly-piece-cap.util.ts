import type { PrismaTx } from '../../../prisma/prisma.service';
import { loadReadyQty } from '../../ck-dg-qr/ck-dg-caps.util';

/**
 * Hàng gỗ/sofa (12/12/2026): lắp ráp không vượt số mảnh ĐÃ VỀ kho thành phẩm. Mảnh về kho thành phẩm theo phiếu chuyển mảnh đã xác
 * nhận (mảnh gỗ từ kho Gỗ, mảnh sắt từ Sơn / Hàn - PIECE_TRANSFER_LEAVES_FRAME) hoặc nhập đan (mảnh có đan) - cùng nguồn "Hiện có"
 * của chuyền kiểm (loadReadyQty) nhưng KHÔNG chặn theo lắp ráp (chính lắp ráp đang được tính trần ở đây).
 */

export interface PieceArrival {
  pieceId: bigint;
  pieceName: string;
  /** Số mảnh / bộ (BomPiece.qtyPerUnit). */
  qtyPerUnit: number;
  /** Số mảnh đã về kho thành phẩm. */
  arrivedQty: number;
}

export interface AssemblyPieceCap {
  /** Số bộ đủ mảnh = min theo mảnh của floor(đã về / số mảnh mỗi bộ). null = định mức không có mảnh (không chặn). */
  readySets: number | null;
  /** Mảnh giới hạn số bộ (mảnh đầu tiên đạt min). */
  limiting: PieceArrival | null;
}

/** Phần thuần: số bộ đủ mảnh + mảnh giới hạn. Mảnh qtyPerUnit ≤ 0 (dữ liệu lỗi) bỏ qua. */
export function assemblySetsFromArrivals(arrivals: readonly PieceArrival[]): AssemblyPieceCap {
  let readySets: number | null = null;
  let limiting: PieceArrival | null = null;
  for (const a of arrivals) {
    if (a.qtyPerUnit <= 0) continue;
    const sets = Math.floor(Math.max(0, a.arrivedQty) / a.qtyPerUnit);
    if (readySets == null || sets < readySets) {
      readySets = sets;
      limiting = a;
    }
  }
  return { readySets, limiting };
}

type Db = Pick<
  PrismaTx,
  'bomPiece' | 'weavingReceipt' | 'warehouseTransferPieceItem' | 'cancelledGoodsTransfer'
>;

/** Số mảnh đã về kho thành phẩm của từng mảnh trong định mức đã ghim của lệnh. */
export async function loadPieceArrivals(
  db: Db,
  input: { productionOrderId: bigint; bomRevisionId: bigint; itemId: bigint },
): Promise<PieceArrival[]> {
  const bomPieces = await db.bomPiece.findMany({
    where: { bomRevisionId: input.bomRevisionId },
    select: {
      pieceId: true,
      qtyPerUnit: true,
      isWoven: true,
      piece: { select: { name: true } },
    },
    orderBy: { pieceId: 'asc' },
  });
  return Promise.all(
    bomPieces.map(async (bp) => ({
      pieceId: bp.pieceId,
      pieceName: bp.piece.name,
      qtyPerUnit: bp.qtyPerUnit,
      arrivedQty: await loadReadyQty(
        db,
        input.productionOrderId,
        bp.pieceId,
        bp.isWoven,
        input.itemId,
      ),
    })),
  );
}

export async function loadAssemblyPieceCapForOrder(
  db: Db,
  input: { productionOrderId: bigint; bomRevisionId: bigint; itemId: bigint },
): Promise<AssemblyPieceCap> {
  return assemblySetsFromArrivals(await loadPieceArrivals(db, input));
}
