import { Logger } from '@nestjs/common';
import { PurchaseProposalStatus } from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { NotificationsService } from '../../modules/notifications/notifications.service';
import {
  notifyPurchaseDemandDropped,
  purchaseUnitLabel,
  PurchaseMaterialNoticeType,
  resolvePurchaseMaterialNotices,
} from '../../modules/purchase-proposals/purchase-proposal-notify.util';
import { effectiveOrderQty } from '../../modules/purchase-proposals/purchase-order-qty.util';
import { floorCountQty, isTinyShortage, roundUpQty } from './countable-unit.util';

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

export interface UnsignedLineWrite {
  itemId: bigint;
  buyQty: number;
  /** true = đặt orderQty về null. */
  clearOrderQty: boolean;
  /** true = dòng NEW mà số mới = 0 -> chuyển PURCHASED (luật cũ). */
  toPurchased: boolean;
}

export interface PurchaseRecomputePlan {
  /** Tổng còn phải mua trên các dòng CHƯA ký (đã trừ phần dòng đã ký chờ về) - đường xem trước hiện số này. */
  needQty: number;
  /** Dòng CHƯA ký nhận phần chênh: dòng cũ nhất chưa vào đơn và chưa bị nhập dư, xem `splitUnsigned`. */
  update: UnsignedLineWrite | null;
  /** Dòng CHƯA ký khác cùng vật tư phải đổi số (24/12/2026) để tổng = needQty; dòng không đổi thì không có ở đây. */
  otherUpdates: UnsignedLineWrite[];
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
 * "Đóng phần thiếu" tạo dòng mua bù = buyQty − đã nhận. Số ĐÃ ký với NCC (effectiveOrderQty) giữ nguyên: orderQty trống hoặc
 * nhỏ hơn số cần (nhu cầu tăng sau khi người mua nhập) thì ghi bằng số cũ. Hạ dòng mới ký trước, mỗi dòng không xuống dưới số đã nhận.
 */
export interface SignedLowering {
  itemId: bigint;
  buyQty: number;
  /** Ghi orderQty = số này (giữ nguyên số đã ký); null = orderQty đã có sẵn và là số đã ký, không đổi. */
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
      orderQty: it.orderQty == null || it.orderQty < it.buyQty ? it.buyQty : null,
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

/** 4 số lẻ - đúng scale cột số lượng, bỏ sai số phép cộng trừ số thực. */
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** Phần thiếu -> số cây / tấm phải mua: 0,73 -> 1. Thiếu < 0,001 là phần lố do quy đổi (3 × 33,3333), không phải thiếu 1 cây. */
function wholeShortageQty(shortage: number): number {
  return Math.round(shortage * 10_000) < 10 ? 0 : roundUpQty(shortage);
}

/** Dòng chưa ký nằm trong đơn đặt hàng nháp (hoặc SUBMITTED dữ liệu cũ) là phiếu có thể đã in - đổi số sau cùng. */
const maybePrinted = (i: PurchaseRecomputeItem): boolean =>
  i.inSupplierOrder === true || i.status === PurchaseProposalStatus.SUBMITTED;

/**
 * Chia `total` (tổng còn phải mua) cho các dòng CHƯA ký của 1 vật tư. Có từ 2 dòng khi lệnh thêm SKU rồi "Đóng phần thiếu"; trước
 * 24/12/2026 dồn cả `total` vào dòng đầu và giữ nguyên dòng kia nên mua gấp đôi phần đó. Thứ tự lấy, dừng khi đủ:
 *  1. dòng đã nằm trong đơn đặt hàng giữ số cần đang có (không phải in lại phiếu);
 *  2. dòng người mua đã nhập số mua: hàng đó đằng nào cũng về, ghi vào số cần để giữ chỗ đủ cho lệnh. Xét mọi dòng CÓ số mua, không
 *     chỉ dòng còn dư - dòng đã ghi đủ mà bị coi là dòng thường thì lượt tính lại sau chia khác đi và xoá số người mua đã nhập;
 *  3. dòng thường chưa vào đơn; dòng nhận phần chênh (`target`) lấy hết phần còn lại.
 * Hạ dưới số cần cũ thì số mua dư bị bỏ (planUnsignedWrite). Mua theo cây: mỗi dòng làm tròn lên trong phạm vi tổng.
 */
function splitUnsigned(
  unsigned: readonly PurchaseRecomputeItem[],
  total: number,
  wholeUnits: boolean,
): Pick<PurchaseRecomputePlan, 'update' | 'otherUpdates' | 'orderQtyReset'> {
  const whole = (qty: number): number => (wholeUnits ? roundUpQty(qty) : qty);
  const ordered = (i: PurchaseRecomputeItem): number =>
    whole(effectiveOrderQty(i.buyQty, i.orderQty));
  const printed = unsigned.filter(maybePrinted);
  const loose = unsigned.filter((i) => !maybePrinted(i));
  const buyerSet = loose.filter((i) => i.orderQty != null);
  const plain = loose.filter((i) => i.orderQty == null);
  const target = plain[0] ?? loose[0] ?? unsigned[0];

  const need = new Map(unsigned.map((i) => [i, 0]));
  let left = total;
  const give = (line: PurchaseRecomputeItem, upTo: number): void => {
    const current = need.get(line)!;
    const qty = Math.min(Math.max(0, upTo - current), left);
    need.set(line, round4(current + qty));
    left = Math.max(0, round4(left - qty));
  };
  for (const line of printed) give(line, whole(line.buyQty));
  for (const line of [...printed, ...buyerSet]) give(line, ordered(line));
  for (const line of plain) if (line !== target) give(line, whole(line.buyQty));
  give(target, Infinity);

  let orderQtyReset: PurchaseRecomputePlan['orderQtyReset'] = null;
  const write = (line: PurchaseRecomputeItem): UnsignedLineWrite => {
    const buyQty = need.get(line)!;
    const w = planUnsignedWrite(line, buyQty);
    orderQtyReset = w.orderQtyReset ?? orderQtyReset;
    return {
      itemId: line.id,
      buyQty,
      clearOrderQty: w.clearOrderQty,
      toPurchased: line.status === PurchaseProposalStatus.NEW && buyQty === 0,
    };
  };
  const otherUpdates = [...printed, ...loose]
    .filter((i) => i !== target && Math.abs(need.get(i)! - i.buyQty) > EPS)
    .map(write);
  return { update: write(target), otherUpdates, orderQtyReset };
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
   * wholeUnits (24/12/2026): vật tư mua theo cây / tấm NGUYÊN. Lúc này `newBuyQty` phải là phần thiếu CHƯA làm tròn (`shortQty` của
   * `nonSteelBuyQty`); hàm này trừ phần chờ về rồi mới làm tròn lên, đúng 1 lần. Làm tròn sớm ở bất kỳ số hạng nào (tồn, giữ chỗ
   * lệnh khác, đã xuất, đang chuyển, chờ về) đều sinh "thiếu giả": đã ký 100, nhận 40,27 -> mua thừa 1 cây.
   */
  opts: { lowerSignedOnDrop?: boolean; countable?: boolean; wholeUnits?: boolean } = {},
): PurchaseRecomputePlan {
  // Lỗi C: dòng mua tồn chung (sharedPool) không thuộc lệnh nào - lượt tính theo lệnh coi như không có chúng.
  const items = allItems.filter((i) => !i.sharedPool);
  const plan: PurchaseRecomputePlan = {
    needQty: 0,
    update: null,
    otherUpdates: [],
    create: null,
    orderQtyReset: null,
    demandDropped: null,
    signedLower: [],
  };
  const signed = items.filter((i) => i.status === PurchaseProposalStatus.PURCHASING);
  const unsigned = items.filter((i) => UNSIGNED.has(i.status));

  const toBuy = (qty: number): number => (opts.wholeUnits ? wholeShortageQty(qty) : qty);

  if (items.length === 0) {
    const buyQty = toBuy(newBuyQty);
    plan.needQty = buyQty;
    plan.create = { buyQty, toPurchased: buyQty === 0 };
    return plan;
  }

  // Chỉ còn dòng đã đóng hồ sơ: tách dòng NEW cho phần còn thiếu (luật cũ, lỗ #6 ngày 2026-08-26). Rà soát 14/11 MH2: số mới
  // ĐÃ trừ hàng đã nhận (còn trong kho hoặc đã xuất cho chính PI, xem releaseOwnHoldsForRecompute) nên thiếu bao nhiêu
  // mua bấy nhiêu - trước đây trừ thêm receivedQty của dòng ĐẦU lần nữa (mua thiếu) và bỏ quên các dòng đóng sau.
  if (signed.length === 0 && unsigned.length === 0) {
    const buyQty = toBuy(newBuyQty);
    plan.needQty = buyQty;
    if (buyQty > 0) plan.create = { buyQty, toPurchased: false };
    return plan;
  }

  // Phần còn chờ về của các dòng đã ký: hàng đó sẽ về nên không cần mua thêm trên dòng chưa ký.
  const pendingSigned = signed.reduce(
    (s, i) => s + Math.max(0, effectiveOrderQty(i.buyQty, i.orderQty) - i.receivedQty),
    0,
  );
  // Làm tròn 4 số lẻ (đúng scale cột) trước khi so với 0: 36,6 - (101,5 - 64,9) ra 7e-15, không chặn thì đẻ dòng mua số 0.
  const rest = signed.length > 0 ? Math.max(0, round4(newBuyQty - pendingSigned)) : newBuyQty;
  const need =
    opts.countable === true && isTinyShortage(rest, pendingSigned) && signed.length > 0
      ? 0
      : toBuy(rest);

  // "Nhu cầu giảm" so với số CẦN MUA lúc ký (buyQty), KHÔNG so với số thực mua (orderQty người mua làm tròn lên): cần 406, mua
  // tròn 450, tính lại vẫn cần 406 thì không phải nhu cầu giảm - so với 450 sẽ báo sai ở mọi lần tính lại. Số báo cho người mua
  // vẫn là số thực đã ký mua. Tồn khả dụng đã gồm hàng đã nhận của các dòng này nên cộng lại receivedQty để so cùng gốc.
  const receivedQty = signed.reduce((s, i) => s + i.receivedQty, 0);
  const signedNeed = signed.reduce((s, i) => s + i.buyQty, 0);
  const exactNeed = round4(newBuyQty + receivedQty);
  // Số báo cho người mua: còn phải mua thì là số nguyên (cần 89,4 -> 90 cây); đã đủ hàng thì đúng số đã nhận (40,27), không nâng lên 41.
  const neededQty = opts.wholeUnits && newBuyQty > 0 ? roundUpQty(exactNeed) : exactNeed;
  const dropped = opts.wholeUnits
    ? roundUpQty(neededQty) < floorCountQty(signedNeed)
    : neededQty < signedNeed - EPS;
  if (signed.length > 0 && dropped) {
    plan.demandDropped = {
      neededQty,
      signedQty: signed.reduce((s, i) => s + effectiveOrderQty(i.buyQty, i.orderQty), 0),
    };
  }
  // Hạ về số THẬT (89,4), kể cả khi giảm chưa tới 1 cây nên không báo: "Đóng phần thiếu" mua lại (buyQty - đã nhận) rồi mới làm tròn
  // lên. Hạ về 90 thì làm tròn 2 lần; không hạ (ký 100, nhận 99,3, chỉ còn cần 50) thì mua lại 0,7 - đều thừa 1 cây.
  if (opts.lowerSignedOnDrop) plan.signedLower = planSignedLowering(signed, exactNeed);

  plan.needQty = need;
  if (unsigned.length > 0) {
    Object.assign(plan, splitUnsigned(unsigned, need, opts.wholeUnits === true));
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

type LineBasis = { actualStock: number; appliedWastePct: number; requiredQty: number };

/**
 * "Tồn / % hao hụt / định mức lúc tính" ghi lên dòng mua (in ra phiếu đề xuất). Dòng mua lại phần thiếu giữ cách ghi đã chốt
 * 23/11/2026 (closeShortage): định mức = đúng phần mua lại, không cộng hao hụt lần 2.
 */
export function lineBasisOf(
  line: { reorderOfItemId?: bigint | null } | undefined,
  buyQty: number,
  computed: LineBasis,
): LineBasis {
  return line?.reorderOfItemId != null
    ? { actualStock: 0, appliedWastePct: 0, requiredQty: buyQty }
    : computed;
}

/**
 * Ghi `plan.otherUpdates` trong transaction tính lại của service gọi: chỉ đổi số mua. Trả id đơn nháp của các dòng vừa đóng "đủ
 * tồn" để caller dọn đơn rỗng (cancelEmptiedDraftOrders).
 */
export async function applyOtherUnsignedWrites(
  tx: { purchaseProposalItem: { update(args: object): Promise<unknown> } },
  writes: readonly UnsignedLineWrite[],
  lines: readonly {
    id: bigint;
    supplierOrderId?: bigint | null;
    reorderOfItemId?: bigint | null;
  }[],
): Promise<(bigint | null | undefined)[]> {
  const detached: (bigint | null | undefined)[] = [];
  for (const w of writes) {
    const line = lines.find((i) => i.id === w.itemId);
    if (w.toPurchased) detached.push(line?.supplierOrderId);
    await tx.purchaseProposalItem.update({
      where: { id: w.itemId },
      data: {
        buyQty: w.buyQty,
        ...(line?.reorderOfItemId != null ? { requiredQty: w.buyQty } : {}),
        ...(w.clearOrderQty ? { orderQty: null } : {}),
        ...(w.toPurchased
          ? {
              status: PurchaseProposalStatus.PURCHASED,
              purchasedAt: new Date(),
              supplierOrderId: null,
            }
          : {}),
      },
    });
  }
  return detached;
}

export interface PurchaseRecomputeEvent {
  materialId: bigint;
  /** Quy cách riêng của dòng (nệm) - 1 vật tư có thể có nhiều sự kiện. */
  spec?: string | null;
  orderQtyReset?: PurchaseRecomputePlan['orderQtyReset'];
  demandDropped?: PurchaseRecomputePlan['demandDropped'];
  /** Tổng còn phải mua ở dòng chưa ký. 0 = không còn số nào để nhập lại nên tin "nhập lại số mua" đang mở hết đúng. */
  needQty?: number;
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
    needQty: plan.needQty,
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
 * Trong các tin hết đúng (`stale`: loại tin -> vật tư), tin nào của lệnh còn đang mở (khoá `<loại>:<piId>:<materialId>`). 1 truy vấn cho cả lệnh, lượt tính lại thường
 * (không có gì mở) không phát sinh thêm truy vấn theo từng vật tư. Best-effort: lỗi thì ghi log, trả rỗng.
 */
async function findOpenNotices(
  prisma: PrismaServiceType,
  productionInvoiceId: bigint,
  stale: Record<PurchaseMaterialNoticeType, bigint[]>,
): Promise<[PurchaseMaterialNoticeType, bigint[]][]> {
  const wanted = (Object.entries(stale) as [PurchaseMaterialNoticeType, bigint[]][]).filter(
    ([, ids]) => ids.length > 0,
  );
  if (wanted.length === 0) return [];
  try {
    const open = await prisma.notification.findMany({
      where: {
        OR: wanted.map(([type]) => ({
          type,
          dedupeKey: { startsWith: `${type}:${productionInvoiceId}:` },
        })),
        recipients: { some: { resolvedAt: null } },
      },
      select: { dedupeKey: true },
    });
    const openKeys = new Set(open.map((n) => n.dedupeKey));
    return wanted
      .map(([type, ids]): [PurchaseMaterialNoticeType, bigint[]] => [
        type,
        ids.filter((id) => openKeys.has(`${type}:${productionInvoiceId}:${id}`)),
      ])
      .filter(([, ids]) => ids.length > 0);
  } catch (error) {
    logger.error(
      `Failed to read open recompute notices (PI ${productionInvoiceId}): ${(error as Error).message}`,
    );
    return [];
  }
}

/**
 * Vật tư không còn dòng chưa ký nào phải mua trong lệnh. Tin "nhập lại số mua" chung cho cả vật tư, trong khi 1 lượt tính chỉ thấy 1
 * phần (1 quy cách nệm, không thấy dòng tồn chung) nên phải xem mọi dòng trước khi đóng. Lỗi thì trả rỗng: giữ tin.
 */
async function withoutUnsignedLines(
  prisma: PrismaServiceType,
  productionInvoiceId: bigint,
  materialIds: bigint[],
): Promise<bigint[]> {
  try {
    const lines = await prisma.purchaseProposalItem.findMany({
      where: {
        materialId: { in: materialIds },
        proposal: { productionInvoiceId },
        status: { notIn: [PurchaseProposalStatus.PURCHASING, PurchaseProposalStatus.PURCHASED] },
        buyQty: { gt: 0 },
      },
      select: { materialId: true },
    });
    const buying = new Set(lines.map((l) => l.materialId));
    return materialIds.filter((id) => !buying.has(id));
  } catch (error) {
    logger.error(
      `Failed to read unsigned lines (PI ${productionInvoiceId}): ${(error as Error).message}`,
    );
    return [];
  }
}

/** Tin "nhu cầu giảm" chung cho cả vật tư: nhiều quy cách nệm cùng giảm thì gộp 1 tin, không thì tin sau đè tin trước. */
function demandDropsByMaterial(events: PurchaseRecomputeEvent[]) {
  const byMaterial = new Map<
    bigint,
    { spec?: string | null; neededQty: number; signedQty: number }[]
  >();
  for (const { materialId, spec, demandDropped } of events) {
    if (!demandDropped) continue;
    const list = byMaterial.get(materialId) ?? [];
    byMaterial.set(materialId, [...list, { spec, ...demandDropped }]);
  }
  return [...byMaterial].map(([materialId, drops]) => ({
    materialId,
    spec:
      drops.length === 1
        ? drops[0].spec
        : drops
            .map((d) => `${d.spec || 'để trống'}: cần ${d.neededQty}, đã ký ${d.signedQty}`)
            .join('; quy cách '),
    neededQty: round4(drops.reduce((sum, d) => sum + d.neededQty, 0)),
    signedQty: round4(drops.reduce((sum, d) => sum + d.signedQty, 0)),
  }));
}

export async function emitPurchaseRecomputeNotifications(
  prisma: PrismaServiceType,
  notifications: NotificationsService,
  productionInvoiceId: bigint,
  events: PurchaseRecomputeEvent[],
  actorUserId?: string | null,
): Promise<void> {
  // Tin cũ hết đúng thì đóng: vật tư không còn "nhu cầu giảm" dưới số đã ký; vật tư không còn dòng nào phải nhập lại số mua.
  // Tin chung cho cả vật tư: 1 quy cách còn giảm thì chưa đóng.
  const dropped = new Set(events.filter((ev) => ev.demandDropped).map((ev) => ev.materialId));
  const open = await findOpenNotices(prisma, productionInvoiceId, {
    PURCHASE_DEMAND_DROPPED: events.map((ev) => ev.materialId).filter((id) => !dropped.has(id)),
    PURCHASE_ORDER_QTY_RESET: events.filter((ev) => ev.needQty === 0).map((ev) => ev.materialId),
  });
  for (const [type, ids] of open) {
    const materialIds =
      type === 'PURCHASE_ORDER_QTY_RESET'
        ? await withoutUnsignedLines(prisma, productionInvoiceId, ids)
        : ids;
    await resolvePurchaseMaterialNotices(notifications, productionInvoiceId, materialIds, [type]);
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
  }
  for (const drop of demandDropsByMaterial(events)) {
    await notifyPurchaseDemandDropped(
      prisma,
      notifications,
      { productionInvoiceId, ...drop },
      actorUserId,
    );
  }
}
