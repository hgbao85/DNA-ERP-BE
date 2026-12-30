import {
  BomRevisionStatus,
  ProductionOrderFloorStage,
  SteelSubGroup,
} from '../../generated/prisma/client';
import { NOT_CANCELLED_ORDER } from '../../common/utils/cancelled-order.util';
import { loadLenhDisplayCodes } from '../../common/utils/lenh-code.util';
import type { PrismaServiceType } from '../../prisma/prisma.service';

/** Vật tư tự làm (pat, chân nhôm...) đang dùng mà nguyên liệu để cắt ra nó chưa được tính mua. */
export interface MissingYieldRecipe {
  materialId: bigint;
  code: string;
  name: string;
  unit: string;
  /** Có công thức nhưng đang tắt "Hoạt động" - chỉ cần bật lại, không khai mới được (mỗi vật tư ra 1 công thức). */
  hasInactiveRecipe: boolean;
  /** Đã có công thức đang bật nhưng chưa bật "Theo tồn chung", và có dòng định mức không đi kèm mảnh khi xuất đan. */
  needsSharedPool: boolean;
  /** Tên SKU dùng vật tư này (định mức đang dùng hoặc của lệnh đang mở), xếp theo tên. */
  products: string[];
  /** Mã lệnh đang mở (chưa huỷ, chưa Kết thúc) có dùng, theo thứ tự lệnh. */
  lenhCodes: string[];
  /** Tổng số cái theo định mức của các lệnh đang mở (cả lệnh, không trừ phần đã làm). */
  requiredQty: number;
}

/**
 * Vật tư nhóm con "Vật tư thành phẩm" có trong định mức đang dùng hoặc định mức của lệnh đang mở mà không có công thức cắt đang bật
 * (29/12/2026). Thiếu công thức thì lượt tính mua bỏ qua hẳn, không báo gì: nguyên liệu để cắt ra nó không bao giờ vào đề xuất mua.
 * Công thức đang bật mà chưa bật "Theo tồn chung" cũng trả ra (`needsSharedPool`): đường mua theo lệnh chỉ đọc dòng "đi kèm mảnh khi
 * xuất đan" (includeInWeaving), đường mua tồn chung chỉ đọc công thức đã bật, nên dòng còn lại không đường nào tính.
 * Bản định mức nháp không tính. Chưa có công thức đứng trước, rồi tới nhiều lệnh nhất. CHỈ ĐỌC.
 */
export async function loadMissingYieldRecipes(
  db: PrismaServiceType,
): Promise<MissingYieldRecipe[]> {
  const materials = await db.material.findMany({
    where: { steelSubGroup: SteelSubGroup.FINISHED_COMPONENT },
    select: { id: true, code: true, name: true, unit: true },
  });
  if (materials.length === 0) return [];
  const recipes = await db.materialYieldRecipe.findMany({
    where: { outputMaterialId: { in: materials.map((m) => m.id) } },
    select: { outputMaterialId: true, isActive: true, sharedPoolSince: true },
  });
  const recipeByOutput = new Map(recipes.map((r) => [r.outputMaterialId.toString(), r]));
  const missing = materials.filter((m) => {
    const recipe = recipeByOutput.get(m.id.toString());
    return !recipe?.isActive || recipe.sharedPoolSince == null;
  });
  if (missing.length === 0) return [];

  const lines = await db.pieceMaterialItem.findMany({
    where: { materialId: { in: missing.map((m) => m.id) } },
    select: {
      bomRevisionId: true,
      pieceId: true,
      materialId: true,
      qtyPerPiece: true,
      includeInWeaving: true,
    },
  });
  if (lines.length === 0) return [];
  const revisionIds = [...new Set(lines.map((l) => l.bomRevisionId))];
  const [revisions, bomPieces, orders] = await Promise.all([
    db.bomRevision.findMany({
      where: { id: { in: revisionIds } },
      select: { id: true, status: true, mfgProduct: { select: { name: true } } },
    }),
    db.bomPiece.findMany({
      where: { bomRevisionId: { in: revisionIds } },
      select: { bomRevisionId: true, pieceId: true, qtyPerUnit: true },
    }),
    db.productionOrder.findMany({
      where: {
        bomRevisionId: { in: revisionIds },
        floorStage: { not: ProductionOrderFloorStage.FINISHED },
        ...NOT_CANCELLED_ORDER,
      },
      orderBy: { id: 'asc' },
      select: {
        bomRevisionId: true,
        quantity: true,
        productionInvoiceItem: { select: { productionInvoiceId: true } },
      },
    }),
  ]);
  const lenhByPi = await loadLenhDisplayCodes(
    db,
    orders.flatMap((o) =>
      o.productionInvoiceItem.productionInvoiceId != null
        ? [o.productionInvoiceItem.productionInvoiceId]
        : [],
    ),
  );
  const revisionById = new Map(revisions.map((r) => [r.id.toString(), r]));
  const perUnit = new Map(
    bomPieces.map((bp) => [`${bp.bomRevisionId}:${bp.pieceId}`, bp.qtyPerUnit]),
  );

  const result: MissingYieldRecipe[] = [];
  for (const m of missing) {
    const recipe = recipeByOutput.get(m.id.toString());
    const needsSharedPool = recipe?.isActive === true;
    const products = new Set<string>();
    const lenhCodes = new Set<string>();
    let requiredQty = 0;
    for (const line of lines) {
      if (line.materialId !== m.id) continue;
      if (needsSharedPool && line.includeInWeaving) continue;
      const revision = revisionById.get(line.bomRevisionId.toString());
      const openOrders = orders.filter((o) => o.bomRevisionId === line.bomRevisionId);
      if (revision?.status !== BomRevisionStatus.ACTIVE && openOrders.length === 0) continue;
      if (revision) products.add(revision.mfgProduct.name);
      const qty =
        (perUnit.get(`${line.bomRevisionId}:${line.pieceId}`) ?? 0) * line.qtyPerPiece.toNumber();
      for (const o of openOrders) {
        requiredQty += qty * o.quantity;
        const piId = o.productionInvoiceItem.productionInvoiceId;
        const lenh = piId != null ? lenhByPi.get(piId.toString()) : undefined;
        if (lenh) lenhCodes.add(lenh);
      }
    }
    if (products.size === 0) continue;
    result.push({
      materialId: m.id,
      code: m.code,
      name: m.name,
      unit: m.unit,
      hasInactiveRecipe: recipe != null && !recipe.isActive,
      needsSharedPool,
      products: [...products].sort((a, b) => a.localeCompare(b, 'vi')),
      lenhCodes: [...lenhCodes],
      requiredQty: Math.round(requiredQty * 10_000) / 10_000,
    });
  }
  return result.sort(
    (a, b) =>
      Number(a.needsSharedPool) - Number(b.needsSharedPool) ||
      b.lenhCodes.length - a.lenhCodes.length ||
      a.code.localeCompare(b.code),
  );
}
