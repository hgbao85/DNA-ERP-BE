import {
  Prisma,
  ProductionOrderFloorStage,
  StockLedgerRefType,
} from '../../generated/prisma/client';
import { NOT_CANCELLED_ORDER } from '../../common/utils/cancelled-order.util';
import {
  usableGoodsQty,
  type OtherHolder,
  type OwnGoodsSupply,
} from '../../common/utils/own-goods-supply.util';
import type { PrismaServiceType } from '../../prisma/prisma.service';
import { recipeOwnRequiredOutput } from '../production-invoices/non-steel-demand.util';
import { WorkshopWarehouseResolver } from '../stock/workshop-warehouse.util';

const add = (m: Map<string, number>, key: string, qty: number) =>
  m.set(key, (m.get(key) ?? 0) + qty);

/**
 * Vật tư ra của công thức theo lệnh (vd chân nhôm) nhìn từ lệnh `piId`: còn dùng được ở kho của xưởng làm lệnh, đã xuất đan cho lệnh,
 * lệnh đã làm ra (đợt KCS công đoạn cuối đã nhập kho). Khoá = id vật tư ra.
 */
export async function loadRecipeOutputSupply(
  db: PrismaServiceType,
  piId: bigint,
  outputMaterialIds: bigint[],
): Promise<Map<string, OwnGoodsSupply>> {
  const result = new Map<string, OwnGoodsSupply>();
  if (outputMaterialIds.length === 0) return result;

  const [materials, produced, issued] = await Promise.all([
    db.material.findMany({
      where: { id: { in: outputMaterialIds } },
      include: { warehouse: true },
    }),
    db.$queryRaw<{ materialId: bigint; warehouseId: bigint; piId: bigint; qty: Prisma.Decimal }[]>`
      SELECT l."materialId", l."toWarehouseId" AS "warehouseId", b."productionInvoiceId" AS "piId", SUM(l."qty") AS "qty"
      FROM "stock_ledger" l
      JOIN "material_yield_step_bundles" b ON b."id"::text = l."refId"
      WHERE l."refType"::text = ${StockLedgerRefType.MATERIAL_YIELD_RECIPE_OUTPUT}
        AND l."materialId" IN (${Prisma.join(outputMaterialIds)})
        AND b."productionInvoiceId" IS NOT NULL
      GROUP BY 1, 2, 3`,
    loadIssued(db, outputMaterialIds),
  ]);

  const warehouseOf = new Map<string, bigint>();
  const resolver = new WorkshopWarehouseResolver(db);
  for (const m of materials) {
    if (!m.warehouse) continue;
    // Xưởng của lệnh chưa có kho loại này (cấu hình thiếu): chưa thể có hàng ở đó, tính như tồn 0.
    const real = await resolver.resolveForPi(m.warehouse, piId).catch(() => null);
    if (real) warehouseOf.set(m.id.toString(), real.id);
  }
  const stock = new Map<string, number>();
  const quants = await db.stockQuant.findMany({
    where: {
      materialId: { in: outputMaterialIds },
      warehouseId: { in: [...new Set(warehouseOf.values())] },
    },
  });
  for (const q of quants) {
    const key = String(q.materialId);
    if (q.warehouseId === warehouseOf.get(key)) add(stock, key, q.qty.toNumber());
  }

  const made = new Map<string, number>();
  /** Lệnh khác đã nhập hàng vào đúng kho này, theo vật tư ra rồi theo PI. */
  const others = new Map<string, Map<bigint, OtherHolder>>();
  for (const p of produced) {
    const key = p.materialId.toString();
    const qty = Number(p.qty);
    if (p.piId === piId) {
      add(made, key, qty);
    } else if (p.warehouseId === warehouseOf.get(key)) {
      const byPi = others.get(key) ?? new Map<bigint, OtherHolder>();
      byPi.set(p.piId, { made: qty, taken: 0, stillNeeds: 0 });
      others.set(key, byPi);
    }
  }
  for (const r of issued) {
    const holder = others.get(r.materialId.toString())?.get(r.piId);
    if (!holder) continue;
    holder.taken += r.qty;
    // SKU đã Kết thúc không còn tính nhu cầu (addOtherInvoiceNeeds) nên phần nó đã lấy cũng không trừ vào SKU đang chạy.
    if (!r.cancelled && !r.finished) holder.stillNeeds -= r.qty;
  }
  await addOtherInvoiceNeeds(db, others);

  for (const id of outputMaterialIds) {
    const key = id.toString();
    result.set(key, {
      usable: usableGoodsQty(stock.get(key) ?? 0, others.get(key)?.values() ?? []),
      taken: issued
        .filter((r) => r.materialId === id && r.piId === piId && !r.cancelled)
        .reduce((sum, r) => sum + r.qty, 0),
      made: made.get(key) ?? 0,
    });
  }
  return result;
}

interface IssuedRow {
  materialId: bigint;
  piId: bigint;
  cancelled: boolean;
  finished: boolean;
  qty: number;
}

/** Đã xuất đan theo (vật tư, PI), tách phần của SKU đã huỷ và SKU đã Kết thúc. */
function loadIssued(db: PrismaServiceType, materialIds: bigint[]): Promise<IssuedRow[]> {
  return db.$queryRaw<IssuedRow[]>`
    SELECT w."materialId", i."productionInvoiceId" AS "piId", o."status"::text = 'CANCELLED' AS "cancelled",
           o."floorStage"::text = 'FINISHED' AS "finished", SUM(w."qty")::float8 AS "qty"
    FROM "weaving_issue_materials" w
    JOIN "production_orders" o ON o."id" = w."productionOrderId"
    JOIN "production_invoice_items" i ON i."id" = o."productionInvoiceItemId"
    WHERE w."materialId" IN (${Prisma.join(materialIds)})
      AND i."productionInvoiceId" IS NOT NULL
    GROUP BY 1, 2, 3, 4`;
}

/** Cộng nhu cầu theo định mức của các lệnh khác đang chạy vào `stillNeeds` (chỉ lệnh còn giữ hàng trong kho). */
async function addOtherInvoiceNeeds(
  db: PrismaServiceType,
  others: Map<string, Map<bigint, OtherHolder>>,
): Promise<void> {
  const piIds = new Set<bigint>();
  for (const byPi of others.values()) {
    for (const [id, holder] of byPi) if (holder.made > holder.taken) piIds.add(id);
  }
  if (piIds.size === 0) return;
  const orders = await db.productionOrder.findMany({
    where: {
      productionInvoiceItem: { productionInvoiceId: { in: [...piIds] } },
      floorStage: { not: ProductionOrderFloorStage.FINISHED },
      ...NOT_CANCELLED_ORDER,
    },
    select: {
      quantity: true,
      bomRevisionId: true,
      productionInvoiceItem: { select: { productionInvoiceId: true } },
    },
  });
  const bomRevisionId = { in: [...new Set(orders.map((o) => o.bomRevisionId))] };
  const [lines, bomPieces] = await Promise.all([
    db.pieceMaterialItem.findMany({
      where: {
        bomRevisionId,
        materialId: { in: [...others.keys()].map((k) => BigInt(k)) },
        includeInWeaving: true,
      },
    }),
    db.bomPiece.findMany({ where: { bomRevisionId } }),
  ]);
  for (const otherPiId of piIds) {
    const needs = recipeOwnRequiredOutput(
      orders.filter((o) => o.productionInvoiceItem.productionInvoiceId === otherPiId),
      lines,
      bomPieces,
    );
    for (const [key, qty] of needs) {
      const holder = others.get(key)?.get(otherPiId);
      if (holder) holder.stillNeeds += qty;
    }
  }
}
