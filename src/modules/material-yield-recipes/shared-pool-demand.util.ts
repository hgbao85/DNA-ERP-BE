/**
 * Lỗi C phần 1 - đọc DB cho tồn chung chốt, pat (spec 6.2, 6.3). Dùng chung cho: mua gộp (MaterialYieldRecipePurchaseService),
 * "Thiếu theo ngày" (MaterialsShortageService), khối Phôi `GET /material-yield-recipes/shared-pool/summary`.
 */
import { BadRequestException } from '@nestjs/common';
import {
  MfgStage,
  ProdApprovalStatus,
  ProductionInvoiceStatus,
  ProductionOrderFloorStage,
  PurchaseProposalStatus,
  ReservationStatus,
} from '../../generated/prisma/client';
import { NOT_CANCELLED_ORDER } from '../../common/utils/cancelled-order.util';
import type { PrismaTx } from '../../prisma/prisma.service';
import { effectiveOrderQty } from '../purchase-proposals/purchase-order-qty.util';
import { WorkshopWarehouseResolver } from '../stock/workshop-warehouse.util';
import {
  remainingSharedDemand,
  sharedPoolConsumeStage,
  type SharedPieceLine,
} from './shared-pool.util';

type Db = PrismaTx;

/** Công thức đã bật tồn chung (`sharedPoolSince` khác null). */
export interface SharedPoolRecipe {
  recipeId: bigint;
  outputMaterialId: bigint;
  inputMaterialId: bigint;
  piecesPerBar: number;
  sharedPoolSince: Date;
}

/** Công thức đang dùng đã bật tồn chung. Công thức tắt (isActive = false) không tính. */
export async function loadSharedPoolRecipes(db: Db): Promise<SharedPoolRecipe[]> {
  const rows = await db.materialYieldRecipe.findMany({
    where: { isActive: true, sharedPoolSince: { not: null } },
    select: {
      id: true,
      outputMaterialId: true,
      inputMaterialId: true,
      piecesPerBar: true,
      sharedPoolSince: true,
    },
    orderBy: { id: 'asc' },
  });
  return rows
    .filter((r) => r.sharedPoolSince != null)
    .map((r) => ({
      recipeId: r.id,
      outputMaterialId: r.outputMaterialId,
      inputMaterialId: r.inputMaterialId,
      piecesPerBar: r.piecesPerBar,
      sharedPoolSince: r.sharedPoolSince as Date,
    }));
}

/** Nhu cầu còn lại của 1 SKU lệnh với 1 vật tư ra đã bật (đơn vị định mức). Chỉ dòng remaining > 0. */
export interface SharedPoolDemandRow {
  workshopId: bigint;
  productionInvoiceId: bigint;
  productionInvoiceItemId: bigint;
  outputMaterialId: bigint;
  recipeId: bigint;
  remaining: number;
}

/** Xưởng của kho gốc 'phoi-son-han' (Phú An) - lệnh chưa chọn xưởng coi như làm ở đây (cùng WorkshopWarehouseResolver). */
export async function rootWorkshopId(db: Db): Promise<bigint | null> {
  const root = await db.warehouse.findUnique({
    where: { code: 'phoi-son-han' },
    select: { workshopId: true },
  });
  return root?.workshopId ?? null;
}

/**
 * Lệnh "chưa xong" (spec 6.3): SKU đã được Giám đốc duyệt, lệnh SX không huỷ, floorStage ≠ FINISHED, PI không huỷ, SKU có
 * xưởng. Định mức theo bản định mức (bomRevisionId) hiện tại của SKU lệnh. "Đã tính" = số mảnh đã báo ở công đoạn trừ
 * (sharedPoolConsumeStage) − lỗi − thiếu KCS, kể cả lần báo trước giờ bật và "Đầu kỳ Hàn" (AC20).
 *
 * SKU chưa chọn xưởng (dữ liệu cũ) tính vào xưởng của kho gốc 'phoi-son-han'; không có thì bỏ qua.
 * Mảnh có dòng chốt / pat mà không qua Hàn lẫn Sơn: không có công đoạn trừ nên "đã tính" = 0 (nhu cầu giữ tới khi lệnh xong).
 */
export async function loadSharedPoolDemand(
  db: Db,
  opts: { workshopIds?: bigint[]; outputMaterialIds?: bigint[] } = {},
): Promise<SharedPoolDemandRow[]> {
  const recipes = (await loadSharedPoolRecipes(db)).filter(
    (r) => !opts.outputMaterialIds || opts.outputMaterialIds.includes(r.outputMaterialId),
  );
  if (recipes.length === 0) return [];
  const recipeByOutput = new Map(recipes.map((r) => [r.outputMaterialId.toString(), r]));
  const outputIds = recipes.map((r) => r.outputMaterialId);

  const orders = await db.productionOrder.findMany({
    where: {
      ...NOT_CANCELLED_ORDER,
      floorStage: { not: ProductionOrderFloorStage.FINISHED },
      productionInvoiceItem: {
        prodApprovalStatus: ProdApprovalStatus.APPROVED,
        cancelledAt: null,
        productionInvoiceId: { not: null },
        productionInvoice: { status: { not: ProductionInvoiceStatus.CANCELLED } },
      },
    },
    select: {
      id: true,
      quantity: true,
      bomRevisionId: true,
      productionInvoiceItem: { select: { id: true, productionInvoiceId: true, workshopId: true } },
    },
    orderBy: { id: 'asc' },
  });
  if (orders.length === 0) return [];

  let fallbackWorkshop: bigint | null | undefined;
  // Phú Tài (14/12/2026): lệnh xưởng gia công ngoài dùng tồn chung của xưởng cấp (Phú An), không lập nhóm tồn riêng.
  const supplyResolver = new WorkshopWarehouseResolver(db);
  const workshopOf = async (itemWorkshopId: bigint | null): Promise<bigint | null> => {
    if (itemWorkshopId != null) return supplyResolver.supplyWorkshopIdOf(itemWorkshopId);
    if (fallbackWorkshop === undefined) fallbackWorkshop = await rootWorkshopId(db);
    return fallbackWorkshop;
  };
  const workshopFilter = opts.workshopIds ? new Set(opts.workshopIds.map(String)) : null;
  const inScope: {
    orderId: bigint;
    quantity: number;
    bomRevisionId: bigint;
    itemId: bigint;
    piId: bigint;
    workshopId: bigint;
  }[] = [];
  for (const o of orders) {
    const workshopId = await workshopOf(o.productionInvoiceItem.workshopId);
    if (workshopId == null) continue;
    if (workshopFilter && !workshopFilter.has(workshopId.toString())) continue;
    inScope.push({
      orderId: o.id,
      quantity: o.quantity,
      bomRevisionId: o.bomRevisionId,
      itemId: o.productionInvoiceItem.id,
      piId: o.productionInvoiceItem.productionInvoiceId as bigint,
      workshopId,
    });
  }
  if (inScope.length === 0) return [];

  const revisionIds = [...new Set(inScope.map((o) => o.bomRevisionId))];
  const [lines, bomPieces] = await Promise.all([
    db.pieceMaterialItem.findMany({
      where: { bomRevisionId: { in: revisionIds }, materialId: { in: outputIds } },
      select: { bomRevisionId: true, pieceId: true, materialId: true, qtyPerPiece: true },
    }),
    db.bomPiece.findMany({
      where: { bomRevisionId: { in: revisionIds } },
      select: {
        bomRevisionId: true,
        pieceId: true,
        qtyPerUnit: true,
        needsHan: true,
        needsSon: true,
      },
    }),
  ]);
  if (lines.length === 0) return [];
  const bomPieceByKey = new Map(bomPieces.map((b) => [`${b.bomRevisionId}:${b.pieceId}`, b]));
  const linesByRevision = new Map<string, typeof lines>();
  for (const l of lines) {
    const key = l.bomRevisionId.toString();
    const arr = linesByRevision.get(key) ?? [];
    arr.push(l);
    linesByRevision.set(key, arr);
  }

  // Số mảnh đã báo theo (lệnh, mảnh, công đoạn): đợt KCS xong đã ghi đè bằng số ĐẠT, nên lỗi / thiếu tự được trừ
  // (cùng cách đếm assertPieceReportWithinPlanInTx).
  const batchSums = await db.productionBatch.groupBy({
    by: ['productionOrderId', 'pieceId', 'stage'],
    where: {
      productionOrderId: { in: inScope.map((o) => o.orderId) },
      stage: { in: [MfgStage.HAN, MfgStage.SON] },
    },
    _sum: { reportedQty: true },
  });
  const countedByKey = new Map<string, number>();
  for (const b of batchSums) {
    countedByKey.set(`${b.productionOrderId}:${b.pieceId}:${b.stage}`, b._sum.reportedQty ?? 0);
  }

  const out: SharedPoolDemandRow[] = [];
  for (const o of inScope) {
    const byMaterial = new Map<string, SharedPieceLine[]>();
    for (const l of linesByRevision.get(o.bomRevisionId.toString()) ?? []) {
      const bp = bomPieceByKey.get(`${l.bomRevisionId}:${l.pieceId}`);
      if (!bp) continue;
      const stage = sharedPoolConsumeStage(bp);
      const counted = stage ? (countedByKey.get(`${o.orderId}:${l.pieceId}:${stage}`) ?? 0) : 0;
      const key = l.materialId.toString();
      const arr = byMaterial.get(key) ?? [];
      arr.push({
        qtyPerPiece: l.qtyPerPiece.toNumber(),
        piecesPlanned: bp.qtyPerUnit * o.quantity,
        piecesCounted: counted,
      });
      byMaterial.set(key, arr);
    }
    for (const [materialKey, pieceLines] of byMaterial) {
      const remaining = remainingSharedDemand(pieceLines);
      if (remaining <= 0) continue;
      const recipe = recipeByOutput.get(materialKey);
      if (!recipe) continue;
      out.push({
        workshopId: o.workshopId,
        productionInvoiceId: o.piId,
        productionInvoiceItemId: o.itemId,
        outputMaterialId: recipe.outputMaterialId,
        recipeId: recipe.recipeId,
        remaining,
      });
    }
  }
  return out;
}

/** Kho tồn chung của 1 vật tư ở 1 xưởng (kho cùng loại với kho mặc định của vật tư, qua WorkshopWarehouseResolver). */
export async function sharedPoolWarehouseId(
  db: Db,
  materialId: bigint,
  workshopId: bigint,
): Promise<bigint> {
  return (await sharedPoolWarehouse(db, materialId, workshopId)).id;
}

/** Như `sharedPoolWarehouseId` nhưng trả cả mã kho (dùng cho `receiveWarehouseCode` của dòng mua). */
export async function sharedPoolWarehouse(
  db: Db,
  materialId: bigint,
  workshopId: bigint,
): Promise<{ id: bigint; code: string; isDefault: boolean }> {
  const material = await db.material.findUnique({
    where: { id: materialId },
    select: {
      code: true,
      warehouse: { select: { id: true, code: true, kind: true, workshopId: true } },
    },
  });
  if (!material?.warehouse) {
    throw new BadRequestException(
      `Vật tư ${material?.code ?? materialId} chưa được cấu hình Kho - vào Admin > Vật tư để gán Kho trước khi tính tồn chung`,
    );
  }
  const real = await new WorkshopWarehouseResolver(db).resolve(material.warehouse, workshopId);
  return { id: real.id, code: real.code, isDefault: real.id === material.warehouse.id };
}

/** Tồn (mọi ô chiều dài / quy cách) của 1 vật tư ở 1 kho - có thể âm (tồn chung chốt, pat cho phép âm). */
export async function sharedPoolStockQty(
  db: Db,
  warehouseId: bigint,
  materialId: bigint,
): Promise<number> {
  const agg = await db.stockQuant.aggregate({
    where: { warehouseId, materialId },
    _sum: { qty: true },
  });
  return agg._sum.qty?.toNumber() ?? 0;
}

/**
 * Khả dụng cho tồn chung của vật tư vào = tồn − MỌI giữ chỗ ACTIVE ở kho đó (vd la tấm giữ cho pat kiểu mảnh tỷ lệ của lệnh).
 * Không làm tròn xuống; không âm. Chỉ đếm ô "không chiều dài, không quy cách" - đúng ô mà dòng phiếu xuất "Dùng chung"
 * (IssueSlipsService.issueShared) lấy hàng, để số mua không tính cả hàng Dùng chung không xuất được (R13).
 */
export async function sharedPoolInputAvailable(
  db: Db,
  warehouseId: bigint,
  materialId: bigint,
): Promise<number> {
  const [quant, reservations, transferReservations] = await Promise.all([
    db.stockQuant.aggregate({
      where: { warehouseId, materialId, stockLengthMm: 0, spec: '' },
      _sum: { qty: true },
    }),
    db.stockReservation.findMany({
      where: { warehouseId, materialId, status: ReservationStatus.ACTIVE },
      select: { quantity: true, consumedQty: true },
    }),
    db.warehouseTransferReservation.findMany({
      where: { warehouseId, materialId, status: ReservationStatus.ACTIVE },
      select: { quantity: true },
    }),
  ]);
  const onHand = quant._sum.qty?.toNumber() ?? 0;
  const reserved =
    reservations.reduce(
      (s, r) => s + Math.max(0, r.quantity.toNumber() - r.consumedQty.toNumber()),
      0,
    ) + transferReservations.reduce((s, r) => s + r.quantity.toNumber(), 0);
  return Math.max(0, Math.round((onHand - reserved) * 1e4) / 1e4 + 0);
}

/** Dòng mua tồn chung còn mở (chưa ký + đã ký, chưa huỷ / từ chối, chưa nhận đủ) nhận ở kho `warehouse`. */
export const SHARED_POOL_OPEN_STATUSES: PurchaseProposalStatus[] = [
  PurchaseProposalStatus.NEW,
  PurchaseProposalStatus.QUOTING,
  PurchaseProposalStatus.SUBMITTED,
  PurchaseProposalStatus.PURCHASING,
];

/**
 * Dòng sharedPool còn mở của vật tư vào `materialId` nhận ở kho `warehouse` (R9: `receiveWarehouseCode` null = kho mặc định
 * của vật tư, nên chỉ tính khi kho đó chính là kho mặc định). Sắp theo id tăng.
 */
export async function loadSharedPoolOpenItems(
  db: Db,
  args: { materialId: bigint; warehouse: { code: string; isDefault: boolean } },
) {
  const items = await db.purchaseProposalItem.findMany({
    where: {
      sharedPool: true,
      materialId: args.materialId,
      status: { in: SHARED_POOL_OPEN_STATUSES },
      OR: [
        { receiveWarehouseCode: args.warehouse.code },
        ...(args.warehouse.isDefault ? [{ receiveWarehouseCode: null }] : []),
      ],
    },
    include: { proposal: { select: { id: true, productionInvoiceId: true } } },
    orderBy: { id: 'asc' },
  });
  return items;
}

/**
 * Số đang về = Σ (số thực mua − đã nhận) của các dòng đã lấy từ `loadSharedPoolOpenItems`. `basis = 'buy'`: tính theo số CẦN MUA
 * (buyQty, số phần mềm tự tính) - bỏ phần người mua cố ý mua dư (orderQty > buyQty); dùng để quyết định HẠ dòng.
 */
export function sharedPoolIncomingQty(
  items: ReadonlyArray<{
    buyQty: { toNumber(): number };
    orderQty: { toNumber(): number } | null;
    receivedQty: { toNumber(): number };
  }>,
  basis: 'order' | 'buy' = 'order',
): number {
  return items.reduce((s, i) => {
    const buy = i.buyQty.toNumber();
    const planned = basis === 'buy' ? buy : effectiveOrderQty(buy, i.orderQty?.toNumber() ?? null);
    return s + Math.max(0, planned - i.receivedQty.toNumber());
  }, 0);
}
