/**
 * Lỗi C phần 1 - Hàn (hoặc Sơn với mảnh không qua Hàn) báo mảnh → TỰ TRỪ tồn chung chốt, pat (spec 6.7, R7; quản lý xưởng 07/12 câu 1a).
 * Chạy TRONG transaction của lần báo / lần đảo. Không kiểm tồn, không chặn (tồn âm được, chỉ cảnh báo ở Thiếu theo ngày).
 *
 * Bút toán: kho tồn chung vật tư ra của XƯỞNG của lệnh → kho ảo PRODUCTION (cách các bút toán tiêu thụ khác ghi), refId = id lần
 * báo, ghi thẳng `stockLedger` (trigger DB cập nhật số dư) vì hàm chạy trong tx của nơi gọi, không có StockLedgerService.
 */
import { StockLedgerRefType } from '../../generated/prisma/client';
import type { PrismaTx } from '../../prisma/prisma.service';
import { TRON_SEGMENT_STEPS } from '../../common/utils/segment-code.util';
import { loadDefaultWorkshopId } from '../floor/floor-queue-workshop.util';
import {
  loadSharedPoolRecipes,
  sharedPoolWarehouseId,
} from '../material-yield-recipes/shared-pool-demand.util';
import { sharedPoolConsumeStage } from '../material-yield-recipes/shared-pool.util';

const PRODUCTION_WAREHOUSE_CODE = 'PRODUCTION';

export interface SharedPoolConsumeInput {
  /** Lần báo (FloorReport) vừa ghi. */
  floorReportId: bigint;
  productionInvoiceId: bigint;
  /** Công đoạn của lần báo ('HAN' | 'SON' ...). Chỉ trừ khi đúng sharedPoolConsumeStage(mảnh). */
  stage: string;
  /** Số mảnh báo theo từng mảnh (dòng FloorReportLine qty > 0). */
  lines: ReadonlyArray<{ pieceId: bigint; qty: number }>;
  /** Giờ của lần báo - trước `sharedPoolSince` của công thức thì không trừ (AC20). */
  reportedAt: Date;
  /** "Đầu kỳ Hàn" / hàng dở nhập đầu kỳ → true: không trừ (AC20). */
  openingBalance?: boolean;
}

/** Khoá chống ghi trùng bút toán trừ: `shared-pool-consume:<floorReportId>:<materialId>` (+ `:reverse` cho bút toán ngược). */
export function sharedPoolConsumeKey(
  floorReportId: bigint | string,
  materialId: bigint | string,
  reverse = false,
): string {
  return `shared-pool-consume:${floorReportId}:${materialId}${reverse ? ':reverse' : ''}`;
}

/** Làm tròn về 4 số lẻ (cột qty của sổ kho là Decimal(16,4)); tránh đuôi dấu phẩy động 0,1 × 3. */
function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

/**
 * Ghi bút toán `SHARED_POOL_CONSUME` từ kho tồn chung xưởng của lệnh → kho ảo PRODUCTION, qty = qtyPerPiece × số mảnh,
 * refId = floorReportId, idempotencyKey = `shared-pool-consume:<floorReportId>:<materialId>`. Trả số bút toán đã ghi.
 */
export async function postSharedPoolConsume(
  tx: PrismaTx,
  input: SharedPoolConsumeInput,
): Promise<number> {
  if (input.openingBalance) return 0;
  const lines = input.lines.filter((l) => l.qty > 0);
  if (lines.length === 0) return 0;

  // Công thức đã bật VÀ lần báo từ giờ bật trở đi (trước giờ bật: không trừ, nhưng nhu cầu còn lại vẫn trừ số mảnh đã báo - AC20).
  const recipes = (await loadSharedPoolRecipes(tx)).filter(
    (r) => r.sharedPoolSince.getTime() <= input.reportedAt.getTime(),
  );
  if (recipes.length === 0) return 0;

  const report = await tx.floorReport.findUnique({
    where: { id: input.floorReportId },
    select: {
      reportedById: true,
      productionBatch: {
        select: {
          productionOrder: {
            select: {
              bomRevisionId: true,
              productionInvoiceItem: { select: { workshopId: true } },
            },
          },
        },
      },
    },
  });
  const order = report?.productionBatch?.productionOrder;
  if (!report || !order) return 0;

  const pieceIds = [...new Set(lines.map((l) => l.pieceId))];
  const outputIds = [...new Set(recipes.map((r) => r.outputMaterialId))];
  const [items, bomPieces] = await Promise.all([
    tx.pieceMaterialItem.findMany({
      where: {
        bomRevisionId: order.bomRevisionId,
        pieceId: { in: pieceIds },
        materialId: { in: outputIds },
      },
      select: { pieceId: true, materialId: true, qtyPerPiece: true },
    }),
    tx.bomPiece.findMany({
      where: { bomRevisionId: order.bomRevisionId, pieceId: { in: pieceIds } },
      select: { pieceId: true, needsHan: true, needsSon: true },
    }),
  ]);
  if (items.length === 0) return 0;

  const stageOfPiece = new Map(
    bomPieces.map((p) => [p.pieceId.toString(), sharedPoolConsumeStage(p)]),
  );
  const qtyByPiece = new Map<string, number>();
  for (const l of lines) {
    const k = l.pieceId.toString();
    qtyByPiece.set(k, (qtyByPiece.get(k) ?? 0) + l.qty);
  }

  // Σ qtyPerPiece × số mảnh theo vật tư ra - chỉ mảnh mà công đoạn báo này CHÍNH LÀ công đoạn trừ (HAN, hoặc SON khi không qua Hàn).
  const qtyByMaterial = new Map<string, number>();
  const outputSet = new Set(outputIds);
  for (const it of items) {
    if (!outputSet.has(it.materialId)) continue;
    const pieceKey = it.pieceId.toString();
    if (stageOfPiece.get(pieceKey) !== input.stage) continue;
    const pieces = qtyByPiece.get(pieceKey) ?? 0;
    const qty = it.qtyPerPiece.toNumber() * pieces;
    if (qty <= 0) continue;
    const k = it.materialId.toString();
    qtyByMaterial.set(k, (qtyByMaterial.get(k) ?? 0) + qty);
  }
  if (qtyByMaterial.size === 0) return 0;

  const workshopId = order.productionInvoiceItem?.workshopId ?? (await loadDefaultWorkshopId(tx));
  // Không suy ra được xưởng thì không biết trừ kho nào (nhu cầu tồn chung cũng bỏ SKU không có xưởng) - không trừ.
  if (workshopId == null) return 0;
  const production = await tx.warehouse.findUniqueOrThrow({
    where: { code: PRODUCTION_WAREHOUSE_CODE },
    select: { id: true },
  });

  let written = 0;
  for (const [materialKey, rawQty] of qtyByMaterial) {
    const materialId = BigInt(materialKey);
    const qty = round4(rawQty);
    if (qty <= 0) continue;
    const idempotencyKey = sharedPoolConsumeKey(input.floorReportId, materialId);
    const existing = await tx.stockLedger.findUnique({
      where: { idempotencyKey },
      select: { id: true },
    });
    if (existing) continue;
    const poolWarehouseId = await sharedPoolWarehouseId(tx, materialId, workshopId);
    await tx.stockLedger.create({
      data: {
        fromWarehouseId: poolWarehouseId,
        toWarehouseId: production.id,
        materialId,
        qty,
        refType: StockLedgerRefType.SHARED_POOL_CONSUME,
        refId: input.floorReportId.toString(),
        idempotencyKey,
        createdById: report.reportedById,
        stockLengthMm: 0,
        spec: '',
        segmentSteps: TRON_SEGMENT_STEPS,
      },
    });
    written += 1;
  }
  return written;
}

/**
 * QLSX đảo lần báo: bút toán ngược đúng số đã trừ của `floorReportId`, idempotencyKey
 * `shared-pool-consume:<floorReportId>:<materialId>:reverse`. Lần báo không có bút toán trừ (trước giờ bật) → 0.
 */
export async function reverseSharedPoolConsume(
  tx: PrismaTx,
  input: { floorReportId: bigint; reversalReportId: bigint },
): Promise<number> {
  const prefix = `shared-pool-consume:${input.floorReportId}:`;
  const rows = await tx.stockLedger.findMany({
    where: {
      refType: StockLedgerRefType.SHARED_POOL_CONSUME,
      refId: input.floorReportId.toString(),
      idempotencyKey: { startsWith: prefix },
    },
    orderBy: { id: 'asc' },
  });
  const consumed = rows.filter((r) => !r.idempotencyKey?.endsWith(':reverse'));
  if (consumed.length === 0) return 0;
  const reversal = await tx.floorReport.findUnique({
    where: { id: input.reversalReportId },
    select: { reportedById: true },
  });

  let written = 0;
  for (const row of consumed) {
    if (row.materialId == null) continue;
    const idempotencyKey = sharedPoolConsumeKey(input.floorReportId, row.materialId, true);
    const existing = await tx.stockLedger.findUnique({
      where: { idempotencyKey },
      select: { id: true },
    });
    if (existing) continue;
    await tx.stockLedger.create({
      data: {
        // Ngược chiều bút toán trừ: từ kho ảo PRODUCTION trả về đúng kho tồn chung đã trừ.
        fromWarehouseId: row.toWarehouseId,
        toWarehouseId: row.fromWarehouseId,
        materialId: row.materialId,
        qty: row.qty,
        refType: StockLedgerRefType.SHARED_POOL_CONSUME,
        refId: input.floorReportId.toString(),
        idempotencyKey,
        note: `Đảo lần báo ${input.floorReportId}`,
        createdById: reversal?.reportedById ?? row.createdById,
        stockLengthMm: 0,
        spec: '',
        segmentSteps: TRON_SEGMENT_STEPS,
      },
    });
    written += 1;
  }
  return written;
}

/**
 * KCS ghi THIẾU ở lô Hàn (hoặc Sơn với mảnh không qua Hàn): phần mảnh thiếu CHƯA làm nên chốt / pat đã trừ lúc báo chưa dùng ->
 * cộng lại tồn chung (bút toán ngược `SHARED_POOL_CONSUME`, CÙNG transaction chấm KCS). Phần LỖI không cộng lại (mảnh hỏng, chốt đã
 * hàn vào). Số cộng lại = thiếu × qtyPerPiece theo định mức của lệnh, KHÔNG vượt tổng đã trừ thật cho lô (Σ trừ - Σ đã đảo -
 * Σ đã cộng lại ở lần chấm trước): lô có lần báo trước giờ bật thì không cộng phần chưa bị trừ. Chỉ áp khi công đoạn của lô là
 * `sharedPoolConsumeStage(mảnh)`. Khoá `shared-pool-consume:qc:<qcReviewId>:<materialId>`. Trả số bút toán đã ghi.
 */
export async function restoreSharedPoolForShortage(
  tx: PrismaTx,
  input: {
    productionBatchId: bigint;
    qcReviewId: bigint;
    shortQty: number;
    reviewedById: string;
  },
): Promise<number> {
  if (!(input.shortQty > 0)) return 0;
  const batch = await tx.productionBatch.findUnique({
    where: { id: input.productionBatchId },
    select: {
      stage: true,
      pieceId: true,
      productionOrder: { select: { bomRevisionId: true } },
    },
  });
  if (!batch) return 0;
  const bomRevisionId = batch.productionOrder.bomRevisionId;

  const bomPiece = await tx.bomPiece.findMany({
    where: { bomRevisionId, pieceId: batch.pieceId },
    select: { pieceId: true, needsHan: true, needsSon: true },
  });
  if (bomPiece.length === 0 || sharedPoolConsumeStage(bomPiece[0]) !== batch.stage) return 0;

  const recipes = await loadSharedPoolRecipes(tx);
  if (recipes.length === 0) return 0;
  const outputSet = new Set(recipes.map((r) => r.outputMaterialId));
  const items = (
    await tx.pieceMaterialItem.findMany({
      where: { bomRevisionId, pieceId: batch.pieceId, materialId: { in: [...outputSet] } },
      select: { pieceId: true, materialId: true, qtyPerPiece: true },
    })
  ).filter((it) => outputSet.has(it.materialId));
  if (items.length === 0) return 0;

  // Sổ của lô: các lần báo (kể cả dòng đảo) + các lần chấm KCS khác của lô (đã cộng lại).
  const [reports, otherReviews] = await Promise.all([
    tx.floorReport.findMany({
      where: { productionBatchId: input.productionBatchId },
      select: { id: true },
    }),
    tx.qcReview.findMany({
      where: { productionBatchId: input.productionBatchId, id: { not: input.qcReviewId } },
      select: { id: true },
    }),
  ]);
  const refIds = [...reports.map((r) => r.id.toString()), ...otherReviews.map((r) => `qc:${r.id}`)];
  const rows =
    refIds.length === 0
      ? []
      : await tx.stockLedger.findMany({
          where: {
            refType: StockLedgerRefType.SHARED_POOL_CONSUME,
            refId: { in: refIds },
            materialId: { in: items.map((i) => i.materialId) },
          },
          orderBy: { id: 'asc' },
        });

  const net = new Map<string, number>();
  const poolWarehouse = new Map<string, { from: bigint; to: bigint }>();
  for (const r of rows) {
    if (r.materialId == null) continue;
    const key = r.materialId.toString();
    const q = r.qty.toNumber();
    const isRestoreOrReverse =
      (r.idempotencyKey ?? '').endsWith(':reverse') ||
      (r.idempotencyKey ?? '').startsWith('shared-pool-consume:qc:');
    net.set(key, (net.get(key) ?? 0) + (isRestoreOrReverse ? -q : q));
    if (!isRestoreOrReverse && !poolWarehouse.has(key)) {
      poolWarehouse.set(key, { from: r.fromWarehouseId, to: r.toWarehouseId });
    }
  }

  let written = 0;
  for (const it of items) {
    const key = it.materialId.toString();
    const wh = poolWarehouse.get(key);
    if (!wh) continue;
    const cap = round4(Math.max(0, net.get(key) ?? 0));
    const qty = round4(Math.min(it.qtyPerPiece.toNumber() * input.shortQty, cap));
    if (qty <= 0) continue;
    const idempotencyKey = `shared-pool-consume:qc:${input.qcReviewId}:${key}`;
    const existing = await tx.stockLedger.findUnique({
      where: { idempotencyKey },
      select: { id: true },
    });
    if (existing) continue;
    await tx.stockLedger.create({
      data: {
        // Ngược chiều bút toán trừ: từ kho ảo PRODUCTION trả về kho tồn chung đã trừ.
        fromWarehouseId: wh.to,
        toWarehouseId: wh.from,
        materialId: it.materialId,
        qty,
        refType: StockLedgerRefType.SHARED_POOL_CONSUME,
        refId: `qc:${input.qcReviewId}`,
        idempotencyKey,
        note: `KCS ghi thiếu ${input.shortQty} mảnh - cộng lại tồn chung`,
        createdById: input.reviewedById,
        stockLengthMm: 0,
        spec: '',
        segmentSteps: TRON_SEGMENT_STEPS,
      },
    });
    written += 1;
  }
  return written;
}
