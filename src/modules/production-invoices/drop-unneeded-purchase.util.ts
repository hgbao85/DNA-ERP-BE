import {
  Prisma,
  ProductionInvoiceStatus,
  PurchaseProposalStatus,
  ReservationStatus,
  StockReservationRefType,
} from '../../generated/prisma/client';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import { NOT_CANCELLED_ORDER } from '../../common/utils/cancelled-order.util';
import { findOpenProposalForRecompute } from '../../common/utils/purchase-proposal-lock.util';
import {
  applyOtherUnsignedWrites,
  applySignedLowering,
  emitPurchaseRecomputeNotifications,
  eventFromPlan,
  planPurchaseRecompute,
  PurchaseRecomputeEvent,
  toRecomputeItem,
} from '../../common/utils/purchase-recompute.util';
import { PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { cancelEmptiedDraftOrders } from '../purchase-proposals/supplier-order-cleanup.util';
import { recomputeProposalStatus } from '../purchase-proposals/purchase-proposal-status.util';
import {
  loadCuttingSteelIds,
  loadMaterialIdsUsedByOrders,
  NonSteelRecomputeOptions,
  shortClosedFilter,
  toDemandOrder,
} from './non-steel-demand.util';
import { PURCHASE_TX_OPTIONS } from './purchase-tx-options';

/**
 * Rà soát 18/12 V1 (21/12/2026): hạ dòng mua của vật tư lệnh KHÔNG còn dùng (bị bỏ khỏi định mức khi "Nạp lại định mức", hoặc chỉ SKU vừa
 * huỷ dùng). 3 hàm tính mua ngoài sắt chỉ ghi vật tư có trong phần mình tính, mà 1 lệnh chỉ có 1 đề xuất mở chung mọi nguồn (cả sắt) -
 * nên phải gom nhu cầu MỌI nguồn rồi mới biết vật tư nào thật sự hết cần:
 * - ngoài sắt: tiêu hao, vật tư TP theo mảnh, công thức theo lệnh, tồn chung (loadMaterialIdsUsedByOrders);
 * - sắt: mọi loại sắt từng nằm trên phương án cắt của lệnh (mọi trạng thái - phần sắt do luồng phương án cắt tự lo, không đụng).
 * Dòng tồn chung (sharedPool) không thuộc lệnh nào - bỏ qua. Mỗi vật tư hết cần: tính lại như nhu cầu 0 (planPurchaseRecompute) - dòng
 * chưa ký về 0 / đóng, dòng đã ký chỉ hạ khi `lowerSignedOnDrop`. Chỉ gọi khi cả 3 nguồn đã tính xong không lỗi.
 * 26/12/2026: vật tư hết cần còn được nhả phần giữ chỗ chưa xuất, kể cả khi không có đề xuất mở (xem releaseUnneededHolds).
 */
export async function dropUnneededNonSteelLines(
  prisma: PrismaServiceType,
  notifications: NotificationsService,
  productionInvoiceId: bigint,
  opts: NonSteelRecomputeOptions = {},
): Promise<string[]> {
  const events: PurchaseRecomputeEvent[] = [];
  const dropped = await prisma.$transaction(async (tx) => {
    // Cùng thứ tự khoá với 3 hàm tính mua và bước ghi dòng mua sắt của phương án cắt: merge theo lệnh -> đề xuất mở. Đọc "vật tư còn
    // dùng" SAU khoá - lượt duyệt phương án / tính mua chen giữa không làm hạ nhầm dòng vừa ghi.
    await lockBusinessKey(tx, `purchase-proposal-merge:${productionInvoiceId}`);
    const proposal = await findOpenProposalForRecompute(tx, productionInvoiceId);
    const holds = await loadUnissuedHolds(tx, productionInvoiceId);
    if (!proposal && holds.length === 0) return [];

    const orders = await tx.productionOrder.findMany({
      where: { productionInvoiceItem: { productionInvoiceId }, ...NOT_CANCELLED_ORDER },
      include: { productionInvoiceItem: { select: { warehouseCode: true } } },
    });
    const used = new Set<string>();
    if (orders.length > 0) {
      const byGroup = await loadMaterialIdsUsedByOrders(
        tx,
        new Map([['pi', orders.map(toDemandOrder)]]),
      );
      for (const id of byGroup.get('pi') ?? []) used.add(id);
    }
    for (const id of await loadCuttingSteelIds(tx, productionInvoiceId)) used.add(id);

    const inScope = shortClosedFilter(opts);
    await releaseHolds(
      tx,
      holds.filter((h) => {
        const materialId = h.materialId.toString();
        return !used.has(materialId) && inScope(materialId);
      }),
    );
    if (!proposal) return [];
    // Gom theo (vật tư, quy cách) như các nguồn tính mua: tin "nhu cầu giảm" so theo từng quy cách nệm.
    const byLine = new Map<string, (typeof proposal.items)[number][]>();
    for (const it of [...proposal.items].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      if (it.sharedPool) continue;
      const materialId = it.materialId.toString();
      if (used.has(materialId) || !inScope(materialId)) continue;
      const key = `${materialId}|${it.spec ?? ''}`;
      byLine.set(key, [...(byLine.get(key) ?? []), it]);
    }
    const detached: (bigint | null | undefined)[] = [];
    const out = new Set<string>();
    for (const group of byLine.values()) {
      const { materialId, spec } = group[0];
      const plan = planPurchaseRecompute(group.map(toRecomputeItem), 0, opts);
      await applySignedLowering(tx, plan.signedLower, {
        lines: group,
        computed: { actualStock: 0, appliedWastePct: 0, requiredQty: 0 },
      });
      detached.push(...(await applyOtherUnsignedWrites(tx, plan.otherUpdates, group)));
      if (plan.update) {
        const itemId = plan.update.itemId;
        if (plan.update.toPurchased)
          detached.push(group.find((i) => i.id === itemId)?.supplierOrderId);
        await tx.purchaseProposalItem.update({
          where: { id: itemId },
          data: {
            buyQty: plan.update.buyQty,
            requiredQty: 0,
            ...(plan.update.clearOrderQty ? { orderQty: null } : {}),
            ...(plan.update.toPurchased
              ? {
                  status: PurchaseProposalStatus.PURCHASED,
                  purchasedAt: new Date(),
                  supplierOrderId: null,
                }
              : {}),
          },
        });
      }
      if (plan.update || plan.signedLower.length > 0) out.add(materialId.toString());
      events.push({ ...eventFromPlan(materialId, plan), spec });
    }
    await cancelEmptiedDraftOrders(tx, detached);
    if (out.size > 0) await recomputeProposalStatus(tx, proposal.id);
    return [...out];
  }, PURCHASE_TX_OPTIONS);

  await emitPurchaseRecomputeNotifications(prisma, notifications, productionInvoiceId, events);
  return dropped;
}

/**
 * Giữ chỗ CHƯA xuất hết của lệnh ở các nguồn mua ngoài sắt. Ô có chiều dài cây là sắt (luồng phương án cắt lo). Lệnh đã huỷ: bước
 * huỷ lệnh tự nhả giữ chỗ, trả rỗng.
 */
async function loadUnissuedHolds(tx: PrismaTx, productionInvoiceId: bigint) {
  const holds = await tx.stockReservation.findMany({
    where: {
      productionInvoiceId,
      status: ReservationStatus.ACTIVE,
      stockLengthMm: 0,
      refType: {
        in: [
          StockReservationRefType.CONSUMABLE_MATERIAL_PURCHASE,
          StockReservationRefType.PIECE_MATERIAL_YIELD_PURCHASE,
          StockReservationRefType.MATERIAL_YIELD_RECIPE_PURCHASE,
          StockReservationRefType.PRODUCTION_INVOICE,
        ],
      },
    },
    select: {
      id: true,
      materialId: true,
      spec: true,
      warehouseId: true,
      quantity: true,
      consumedQty: true,
    },
  });
  const unissued = holds.filter((h) => h.quantity.toNumber() > h.consumedQty.toNumber());
  if (unissued.length === 0) return [];
  const pi = await tx.productionInvoice.findUnique({
    where: { id: productionInvoiceId },
    select: { status: true },
  });
  return pi?.status === ProductionInvoiceStatus.CANCELLED ? [] : unissued;
}

/**
 * H2 (26/12/2026): vật tư đủ tồn không có dòng mua mở, huỷ SKU xong phần giữ chỗ vẫn đứng tên lệnh nên lệnh khác mua thừa. Đưa giữ
 * chỗ về đúng phần đã xuất; không đổi trạng thái, không đụng consumedQty. Khoá stock_quant rồi mới tới dòng giữ chỗ - cùng thứ tự
 * với luồng xuất.
 */
async function releaseHolds(
  tx: PrismaTx,
  holds: Awaited<ReturnType<typeof loadUnissuedHolds>>,
): Promise<void> {
  if (holds.length === 0) return;
  const cmp = <T extends bigint | string>(a: T, b: T) => (a < b ? -1 : a > b ? 1 : 0);
  const cells = [...holds].sort(
    (a, b) =>
      cmp(a.materialId, b.materialId) || cmp(a.spec, b.spec) || cmp(a.warehouseId, b.warehouseId),
  );
  for (const c of cells) {
    await tx.$queryRaw`
      SELECT "id" FROM "stock_quant"
      WHERE "warehouseId" = ${c.warehouseId} AND "materialId" = ${c.materialId} AND "spec" = ${c.spec}
      FOR UPDATE`;
  }
  // Đọc lại SAU khoá: lượt xuất chen giữa vừa tăng phần đã xuất thì giữ đúng số mới.
  const rows = await tx.$queryRaw<
    { id: bigint; quantity: Prisma.Decimal; consumedQty: Prisma.Decimal; status: string }[]
  >`
    SELECT "id", "quantity", "consumedQty", "status"::text AS "status" FROM "stock_reservations"
    WHERE "id" IN (${Prisma.join(holds.map((h) => h.id))})
    ORDER BY "id"
    FOR UPDATE`;
  for (const r of rows) {
    if (r.status === ReservationStatus.RELEASED) continue;
    const consumed = r.consumedQty.toNumber();
    if (r.quantity.toNumber() <= consumed) continue;
    await tx.stockReservation.update({ where: { id: r.id }, data: { quantity: consumed } });
  }
}
