import { Logger } from '@nestjs/common';
import { PurchaseProposalStatus } from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { NotificationsService } from '../../modules/notifications/notifications.service';
import {
  notifyPurchaseDemandDropped,
  purchaseUnitLabel,
  resolvePurchaseMaterialNotices,
} from '../../modules/purchase-proposals/purchase-proposal-notify.util';
import { effectiveOrderQty } from '../../modules/purchase-proposals/purchase-order-qty.util';
import { isTinyShortage } from './countable-unit.util';

const logger = new Logger('PurchaseRecompute');

const EPS = 1e-9;

/**
 * Tính lại số mua khi nhu cầu 1 vật tư đổi (nghiệp vụ chốt 07/11, áp cho MỌI vật tư): ranh giới là "Giám đốc đã ký".
 *  - CHƯA ký = NEW / QUOTING / SUBMITTED / REJECTED: số mua người mua đã tăng (orderQty) bị bỏ khi nhu cầu GIẢM, quay về số mới
 *    tính và báo người mua nhập lại (dòng đã nằm trong đơn đặt hàng - hoặc SUBMITTED dữ liệu cũ - là phiếu đã in -> phiếu cần
 *    in lại). Nhu cầu TĂNG thì giữ orderQty. Số mới = 0 thì dòng tự đóng "đủ tồn" VÀ rời khỏi đơn nháp (caller ghi
 *    supplierOrderId = null) - để lại trong đơn thì đơn không huỷ/gỡ được và phiếu in ra dòng 0 (13/11/2026).
 *  - ĐÃ ký = PURCHASING (sau "Sếp đã duyệt"): KHÔNG sửa số nào trên dòng; nhu cầu mới thấp hơn số đã ký thì báo người mua + Giám đốc.
 *  - PURCHASED: chỉ tách dòng NEW cho phần còn thiếu (số mới đã trừ hàng đã nhận, rà soát 14/11 MH2).
 * Hàm thuần (không đụng DB) để test được; các service gọi rồi tự ghi DB trong transaction và gửi thông báo SAU commit.
 */
export interface PurchaseRecomputeItem {
  id: bigint;
  status: PurchaseProposalStatus;
  buyQty: number;
  orderQty: number | null;
  receivedQty: number;
  /** Dòng đang nằm trong 1 đơn đặt hàng (chưa ký thì là đơn nháp - phiếu có thể đã in). 13/11/2026: luồng đơn đặt hàng không
   *  còn đặt SUBMITTED nên "phiếu đã in" phải suy từ đây, nếu không cảnh báo "cần in lại" không bao giờ hiện. */
  inSupplierOrder?: boolean;
  /**
   * Lỗi C (07/12/2026): dòng mua GỘP cho tồn chung (chốt, pat) - không thuộc lệnh nào. Mọi lượt tính THEO LỆNH bỏ qua dòng này
   * (không ghi đè số, không tính là hàng đang về của lệnh, không hạ khi huỷ SKU - không áp L17); lượt tồn chung tự ghi riêng.
   */
  sharedPool?: boolean;
}

export interface PurchaseRecomputePlan {
  /** Dòng CHƯA ký được ghi số mới (chỉ 1 dòng, dòng đầu tiên trong danh sách; dòng chưa ký khác giữ nguyên). */
  update: {
    itemId: bigint;
    buyQty: number;
    /** true = đặt orderQty về null. */
    clearOrderQty: boolean;
    /** true = dòng NEW mà số mới = 0 -> chuyển PURCHASED (luật cũ). */
    toPurchased: boolean;
  } | null;
  /** Tạo dòng NEW mới (chưa có dòng chưa ký để ghi, mà vẫn còn phần cần mua). */
  create: { buyQty: number; toPurchased: boolean } | null;
  /** Dòng chưa ký bị bỏ orderQty (chỉ khi số mới > 0) -> báo người mua nhập lại. */
  orderQtyReset: {
    itemId: bigint;
    oldOrderQty: number;
    newBuyQty: number;
    slipPrinted: boolean;
  } | null;
  /** Nhu cầu mới thấp hơn số đã ký (PURCHASING) -> báo người mua + Giám đốc, KHÔNG sửa dòng đã ký. */
  demandDropped: { neededQty: number; signedQty: number } | null;
  /** CHỈ khi gọi với `lowerSignedOnDrop` (luồng huỷ lệnh theo SKU): hạ số CẦN MUA (buyQty) của dòng đã ký xuống nhu cầu mới, xem
   *  `planSignedLowering`. Rỗng khi không gọi với cờ hoặc nhu cầu không giảm. */
  signedLower: SignedLowering[];
}

/**
 * Huỷ lệnh theo SKU (đợt 1, 23/11/2026 - nghiệp vụ câu 3): dòng mua ĐÃ ký NCC mà nhu cầu giảm vì huỷ SKU thì người mua liên hệ NCC
 * - bớt được thì "Đóng phần thiếu", không bớt được thì hàng về vào TỒN CHUNG. Hai việc đó chỉ đúng khi buyQty (số CẦN cho lệnh) của
 * dòng đã ký hạ xuống nhu cầu mới: phân bổ nhận hàng chỉ cộng vào giữ chỗ của lệnh tới buyQty (phần vượt thành tồn chung), và
 * "Đóng phần thiếu" tạo dòng mua bù = buyQty − đã nhận. Số ĐÃ ký với NCC (effectiveOrderQty) giữ nguyên: orderQty trống thì ghi
 * bằng số cũ. Hạ dòng mới ký trước, mỗi dòng không xuống dưới số đã nhận.
 */
export interface SignedLowering {
  itemId: bigint;
  buyQty: number;
  /** Ghi orderQty = số này (giữ nguyên số đã ký); null = orderQty đã có sẵn, không đổi. */
  orderQty: number | null;
}

export function planSignedLowering(
  signed: readonly PurchaseRecomputeItem[],
  neededQty: number,
): SignedLowering[] {
  // Dòng tồn chung đã ký không hạ khi huỷ SKU (hàng dùng chung, thừa vào tồn chung - L11; không áp L17).
  const ownSigned = signed.filter((i) => !i.sharedPool);
  let excess = ownSigned.reduce((s, i) => s + i.buyQty, 0) - neededQty;
  if (excess <= EPS) return [];
  const out: SignedLowering[] = [];
  for (const it of sortItemsById(ownSigned).reverse()) {
    if (excess <= EPS) break;
    const cut = Math.min(excess, Math.max(0, it.buyQty - it.receivedQty));
    if (cut <= EPS) continue;
    excess -= cut;
    out.push({
      itemId: it.id,
      buyQty: Math.round((it.buyQty - cut) * 1e4) / 1e4,
      orderQty: it.orderQty == null ? it.buyQty : null,
    });
  }
  return out;
}

type NumLike = number | { toNumber(): number };
const num = (v: NumLike): number => (typeof v === 'number' ? v : v.toNumber());

/** Đổi dòng Prisma (Decimal) sang dạng số cho `planPurchaseRecompute`. */
export function toRecomputeItem(it: {
  id: bigint;
  status?: PurchaseProposalStatus | null;
  buyQty?: NumLike | null;
  orderQty?: NumLike | null;
  receivedQty?: NumLike | null;
  supplierOrderId?: bigint | null;
  sharedPool?: boolean | null;
}): PurchaseRecomputeItem {
  return {
    id: it.id,
    // Dòng không rõ trạng thái coi như NEW (chưa ký) - an toàn: không bao giờ coi là đã ký.
    status: it.status ?? PurchaseProposalStatus.NEW,
    buyQty: it.buyQty == null ? 0 : num(it.buyQty),
    orderQty: it.orderQty == null ? null : num(it.orderQty),
    receivedQty: it.receivedQty == null ? 0 : num(it.receivedQty),
    inSupplierOrder: it.supplierOrderId != null,
    ...(it.sharedPool === true ? { sharedPool: true } : {}),
  };
}

/** Sắp theo id tăng để chọn dòng ghi ổn định (dòng cũ nhất trước). */
export function sortItemsById<T extends { id: bigint }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const UNSIGNED: ReadonlySet<PurchaseProposalStatus> = new Set([
  PurchaseProposalStatus.NEW,
  PurchaseProposalStatus.QUOTING,
  PurchaseProposalStatus.SUBMITTED,
  PurchaseProposalStatus.REJECTED,
]);

/**
 * Ghi số mới `need` vào 1 dòng CHƯA ký: nhu cầu giảm (need < buyQty cũ) mà người mua đã tăng số mua (orderQty) thì bỏ orderQty
 * và báo nhập lại (chỉ báo khi need > 0; về 0 thì dòng tự đóng, không còn gì để nhập). Nhu cầu tăng/giữ nguyên thì giữ orderQty.
 * Dùng chung cho `planPurchaseRecompute` và luồng sắt (CuttingProposalsService.approve()).
 */
export function planUnsignedWrite(
  target: PurchaseRecomputeItem,
  need: number,
): { clearOrderQty: boolean; orderQtyReset: PurchaseRecomputePlan['orderQtyReset'] } {
  const clearOrderQty = target.orderQty != null && need < target.buyQty - EPS;
  return {
    clearOrderQty,
    orderQtyReset:
      clearOrderQty && need > 0
        ? {
            itemId: target.id,
            oldOrderQty: target.orderQty as number,
            newBuyQty: need,
            slipPrinted:
              target.status === PurchaseProposalStatus.SUBMITTED || target.inSupplierOrder === true,
          }
        : null,
  };
}

/** Dòng chưa có Giám đốc ký (còn sửa số được). */
export function isUnsignedStatus(status: PurchaseProposalStatus): boolean {
  return UNSIGNED.has(status);
}

/**
 * @param items mọi dòng hiện có của 1 khoá (PI, vật tư, quy cách) - theo thứ tự ưu tiên chọn dòng ghi.
 * @param newBuyQty số cần mua vừa tính: nhu cầu×(1+%) − (tồn khả dụng + phần đã xuất cho chính PI); tồn khả dụng đã gồm hàng
 *   đã nhận còn trong kho của chính PI (rà soát 14/11 MH1).
 */
export function planPurchaseRecompute(
  allItems: PurchaseRecomputeItem[],
  newBuyQty: number,
  /**
   * lowerSignedOnDrop: luồng huỷ lệnh theo SKU - hạ buyQty dòng đã ký xuống nhu cầu mới (xem `planSignedLowering`), mặc định không.
   * countable (23/12/2026): hàng đếm - hàng đã ký chờ về đủ, chỉ hụt phần lố < 0,001 thì không tách thêm dòng mua.
   */
  opts: { lowerSignedOnDrop?: boolean; countable?: boolean } = {},
): PurchaseRecomputePlan {
  // Lỗi C: dòng mua tồn chung (sharedPool) không thuộc lệnh nào - lượt tính theo lệnh coi như không có chúng.
  const items = allItems.filter((i) => !i.sharedPool);
  const plan: PurchaseRecomputePlan = {
    update: null,
    create: null,
    orderQtyReset: null,
    demandDropped: null,
    signedLower: [],
  };
  const signed = items.filter((i) => i.status === PurchaseProposalStatus.PURCHASING);
  const unsigned = items.filter((i) => UNSIGNED.has(i.status));

  if (items.length === 0) {
    plan.create = { buyQty: newBuyQty, toPurchased: newBuyQty === 0 };
    return plan;
  }

  // Chỉ còn dòng đã đóng hồ sơ: tách dòng NEW cho phần còn thiếu (luật cũ, lỗ #6 ngày 2026-08-26). Rà soát 14/11 MH2: số mới
  // ĐÃ trừ hàng đã nhận (còn trong kho hoặc đã xuất cho chính PI, xem releaseOwnHoldsForRecompute) nên thiếu bao nhiêu
  // mua bấy nhiêu - trước đây trừ thêm receivedQty của dòng ĐẦU lần nữa (mua thiếu) và bỏ quên các dòng đóng sau.
  if (signed.length === 0 && unsigned.length === 0) {
    if (newBuyQty > 0) plan.create = { buyQty: newBuyQty, toPurchased: false };
    return plan;
  }

  // Phần còn chờ về của các dòng đã ký: hàng đó sẽ về nên không cần mua thêm trên dòng chưa ký.
  const pendingSigned = signed.reduce(
    (s, i) => s + Math.max(0, effectiveOrderQty(i.buyQty, i.orderQty) - i.receivedQty),
    0,
  );
  const rest = signed.length > 0 ? Math.max(0, newBuyQty - pendingSigned) : newBuyQty;
  const need =
    opts.countable === true && isTinyShortage(rest, pendingSigned) && signed.length > 0 ? 0 : rest;

  // "Nhu cầu giảm" so với số CẦN MUA lúc ký (buyQty), KHÔNG so với số thực mua (orderQty người mua làm tròn lên): cần 406, mua
  // tròn 450, tính lại vẫn cần 406 thì không phải nhu cầu giảm - so với 450 sẽ báo sai ở mọi lần tính lại. Số báo cho người mua
  // vẫn là số thực đã ký mua. Tồn khả dụng đã gồm hàng đã nhận của các dòng này nên cộng lại receivedQty để so cùng gốc.
  const neededQty = newBuyQty + signed.reduce((s, i) => s + i.receivedQty, 0);
  const signedNeed = signed.reduce((s, i) => s + i.buyQty, 0);
  if (signed.length > 0 && neededQty < signedNeed - EPS) {
    plan.demandDropped = {
      neededQty,
      signedQty: signed.reduce((s, i) => s + effectiveOrderQty(i.buyQty, i.orderQty), 0),
    };
    if (opts.lowerSignedOnDrop) plan.signedLower = planSignedLowering(signed, neededQty);
  }

  const target = unsigned[0];
  if (target) {
    const w = planUnsignedWrite(target, need);
    plan.update = {
      itemId: target.id,
      buyQty: need,
      clearOrderQty: w.clearOrderQty,
      toPurchased: target.status === PurchaseProposalStatus.NEW && need === 0,
    };
    plan.orderQtyReset = w.orderQtyReset;
  } else if (need > 0) {
    plan.create = { buyQty: need, toPurchased: false };
  }
  return plan;
}

/** Ghi `plan.signedLower` (luồng huỷ lệnh theo SKU) trong transaction tính lại của service gọi. */
export async function applySignedLowering(
  tx: { purchaseProposalItem: { update(args: object): Promise<unknown> } },
  lowerings: readonly SignedLowering[],
): Promise<void> {
  for (const l of lowerings) {
    await tx.purchaseProposalItem.update({
      where: { id: l.itemId },
      data: { buyQty: l.buyQty, ...(l.orderQty != null ? { orderQty: l.orderQty } : {}) },
    });
  }
}

export interface PurchaseRecomputeEvent {
  materialId: bigint;
  orderQtyReset?: PurchaseRecomputePlan['orderQtyReset'];
  demandDropped?: PurchaseRecomputePlan['demandDropped'];
}

/**
 * Gom kết quả tính lại của 1 vật tư để service gửi / đóng thông báo sau commit. Luôn trả sự kiện (04/12/2026): plan không có
 * "số mua bị đặt lại" / "nhu cầu giảm" cũng là tin cần biết - "nhu cầu giảm" đang mở của vật tư này đã hết đúng (nhu cầu
 * tăng lại), `emitPurchaseRecomputeNotifications` sẽ đóng nó.
 */
export function eventFromPlan(
  materialId: bigint,
  plan: PurchaseRecomputePlan,
): PurchaseRecomputeEvent {
  return {
    materialId,
    orderQtyReset: plan.orderQtyReset,
    demandDropped: plan.demandDropped,
  };
}

/** Best-effort, gọi SAU khi transaction tính lại đã commit. Cùng (lệnh, vật tư) gộp 1 thông báo (dedupe). */
export async function notifyPurchaseOrderQtyReset(
  prisma: PrismaServiceType,
  notifications: NotificationsService,
  input: {
    productionInvoiceId: bigint;
    materialId: bigint;
    oldOrderQty: number;
    newBuyQty: number;
    slipPrinted: boolean;
  },
  actorUserId?: string | null,
): Promise<void> {
  try {
    const [pi, material] = await Promise.all([
      prisma.productionInvoice.findUnique({
        where: { id: input.productionInvoiceId },
        select: { code: true },
      }),
      prisma.material.findUnique({
        where: { id: input.materialId },
        select: { code: true, name: true, unit: true, buyerId: true },
      }),
    ]);
    if (!pi || !material) return;
    const unitLabel = await purchaseUnitLabel(
      prisma,
      input.productionInvoiceId,
      input.materialId,
      material.unit,
    );
    await notifications.emit('PURCHASE_ORDER_QTY_RESET', {
      entityId: input.productionInvoiceId.toString(),
      actorId: actorUserId ?? undefined,
      dedupeKey: `PURCHASE_ORDER_QTY_RESET:${input.productionInvoiceId}:${input.materialId}`,
      params: {
        piCode: pi.code,
        materialCode: material.code,
        materialName: material.name,
        unit: material.unit ?? undefined,
        unitLabel,
        oldOrderQty: input.oldOrderQty,
        newBuyQty: input.newBuyQty,
        slipPrinted: input.slipPrinted,
        buyerIds: material.buyerId ? [material.buyerId] : [],
      },
    });
  } catch (error) {
    logger.error(
      `Failed to notify order-qty reset (PI ${input.productionInvoiceId}, material ${input.materialId}): ${(error as Error).message}`,
    );
  }
}

/**
 * Trong `materialIds`, vật tư nào của lệnh đang có thông báo "nhu cầu giảm dưới số đã ký" còn mở (khoá dedupe
 * `PURCHASE_DEMAND_DROPPED:<piId>:<materialId>`). 1 truy vấn cho cả lệnh. Best-effort: lỗi thì ghi log, trả rỗng.
 */
async function findOpenDemandDroppedMaterialIds(
  prisma: PrismaServiceType,
  productionInvoiceId: bigint,
  materialIds: bigint[],
): Promise<bigint[]> {
  if (materialIds.length === 0) return [];
  const prefix = `PURCHASE_DEMAND_DROPPED:${productionInvoiceId}:`;
  try {
    const open = await prisma.notification.findMany({
      where: {
        type: 'PURCHASE_DEMAND_DROPPED',
        dedupeKey: { startsWith: prefix },
        recipients: { some: { resolvedAt: null } },
      },
      select: { dedupeKey: true },
    });
    const openKeys = new Set(open.map((n) => n.dedupeKey));
    return materialIds.filter((id) => openKeys.has(`${prefix}${id}`));
  } catch (error) {
    logger.error(
      `Failed to read open demand-dropped notices (PI ${productionInvoiceId}): ${(error as Error).message}`,
    );
    return [];
  }
}

export async function emitPurchaseRecomputeNotifications(
  prisma: PrismaServiceType,
  notifications: NotificationsService,
  productionInvoiceId: bigint,
  events: PurchaseRecomputeEvent[],
  actorUserId?: string | null,
): Promise<void> {
  // Vật tư vừa tính lại mà KHÔNG còn "nhu cầu giảm" dưới số đã ký: "nhu cầu giảm" cũ (nếu còn mở) hết đúng, đóng lại. Đọc 1 lần
  // các thông báo đang mở của lệnh rồi chỉ đóng vật tư có thông báo - lượt tính lại thường (không có gì mở) không phát sinh
  // thêm truy vấn theo từng vật tư.
  const quietMaterialIds = events.filter((ev) => !ev.demandDropped).map((ev) => ev.materialId);
  const openDropMaterialIds = await findOpenDemandDroppedMaterialIds(
    prisma,
    productionInvoiceId,
    quietMaterialIds,
  );
  if (openDropMaterialIds.length > 0) {
    await resolvePurchaseMaterialNotices(notifications, productionInvoiceId, openDropMaterialIds, [
      'PURCHASE_DEMAND_DROPPED',
    ]);
  }
  for (const ev of events) {
    if (ev.orderQtyReset) {
      await notifyPurchaseOrderQtyReset(
        prisma,
        notifications,
        {
          productionInvoiceId,
          materialId: ev.materialId,
          oldOrderQty: ev.orderQtyReset.oldOrderQty,
          newBuyQty: ev.orderQtyReset.newBuyQty,
          slipPrinted: ev.orderQtyReset.slipPrinted,
        },
        actorUserId,
      );
    }
    if (ev.demandDropped) {
      await notifyPurchaseDemandDropped(
        prisma,
        notifications,
        {
          productionInvoiceId,
          materialId: ev.materialId,
          neededQty: ev.demandDropped.neededQty,
          signedQty: ev.demandDropped.signedQty,
        },
        actorUserId,
      );
    }
  }
}
