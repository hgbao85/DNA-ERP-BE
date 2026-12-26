import { Logger } from '@nestjs/common';
import { PurchaseProposalStatus } from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { NotificationsService } from '../../modules/notifications/notifications.service';
import {
  DemandDrop,
  DemandDropLine,
  noticedDrops,
  notifyPurchaseDemandDropped,
  OpenDemandDrop,
  purchaseUnitLabel,
  PurchaseMaterialNoticeType,
  resolvePurchaseMaterialNotices,
  sameSpec,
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
  /**
   * NCC còn giao nhiều hơn phần còn thiếu, kể cả do người mua mua tròn lên. `idle`: không còn thiếu gì, hàng đang về đều thừa (số cần
   * lúc đó chỉ biết là không quá `neededQty`).
   */
  overSigned: { neededQty: number; signedQty: number; idle: boolean } | null;
  /** Các dòng đang ký (trước lượt này), để tin "nhu cầu giảm" nhớ số cần lúc ký của từng dòng. */
  signedLines: DemandDropLine[];
  /** CHỈ khi gọi với `lowerSignedOnDrop` (luồng huỷ lệnh theo SKU): hạ số CẦN MUA (buyQty) của dòng đã ký xuống nhu cầu mới, xem
   *  `planSignedLowering`. Rỗng khi không gọi với cờ hoặc nhu cầu không giảm. "Thay phiếu" (`reopenItemIds`): mọi dòng sắp mở lại.
   *  Lượt tính thường: dòng được NÂNG số cần, xem `planSignedRaising`. */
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
  /**
   * "Thay phiếu": phiếu sắp in lại nên ghi cả tồn / định mức. 'all' = dòng duy nhất của vật tư, ghi số của lượt vừa tính; 'part' = còn
   * dòng khác cùng gánh nhu cầu, định mức = đúng phần của dòng (như dòng mua lại phần thiếu).
   */
  basis?: 'all' | 'part';
}

/** Số mua phải ghi vào orderQty để giữ số đã ký khi đổi buyQty; null = orderQty đang là số đã ký. */
const keptSignedQty = (it: PurchaseRecomputeItem): number | null =>
  it.orderQty == null || it.orderQty < it.buyQty ? it.buyQty : null;

export function planSignedLowering(
  signed: readonly PurchaseRecomputeItem[],
  neededQty: number,
): SignedLowering[] {
  // Dòng tồn chung đã ký không hạ khi huỷ SKU (hàng dùng chung, thừa vào tồn chung - L11; không áp L17).
  const ownSigned = signed.filter((i) => !i.sharedPool);
  // Dòng nhận vượt số cần thì phần vượt cũng đang giữ cho lệnh (26/12/2026) - tính theo số lớn hơn, nếu không các dòng khác bị hạ thiếu.
  let excess = ownSigned.reduce((s, i) => s + Math.max(i.buyQty, i.receivedQty), 0) - neededQty;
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
      orderQty: keptSignedQty(it),
    });
  }
  return out;
}

/**
 * Hàng đang về được tính là đủ cho lệnh (kể cả phần đặt dư, phần của SKU đã huỷ) thì số cần của dòng đã ký phải ghi cả phần đó
 * (25/12/2026): nhận hàng chỉ giữ cho lệnh tới buyQty, phần vượt vào tồn chung cho lệnh khác lấy - lệnh này thiếu mà không còn dòng
 * mua nào. Nâng dòng ký trước, không quá số đã đặt nên số mua không đổi. Lệch dưới 0,001 là phần lố, bỏ qua.
 * `canRaise`: chỉ nâng các dòng này (sắt cùng cỡ cây), nhưng phần còn thiếu vẫn tính trên MỌI dòng đã ký - nếu không, tổng số cần
 * vượt nhu cầu và lượt sau báo "nhu cầu giảm" oan.
 */
export function planSignedRaising(
  signed: readonly PurchaseRecomputeItem[],
  covered: number,
  canRaise: (item: PurchaseRecomputeItem) => boolean = () => true,
): SignedLowering[] {
  let short = covered - signed.reduce((s, i) => s + Math.max(0, i.buyQty - i.receivedQty), 0);
  const out: SignedLowering[] = [];
  for (const it of sortItemsById(signed)) {
    if (short < 0.001) break;
    if (!canRaise(it)) continue;
    const kept = Math.max(it.buyQty, it.receivedQty);
    const add = Math.min(short, effectiveOrderQty(it.buyQty, it.orderQty) - kept);
    if (add <= EPS) continue;
    short -= add;
    out.push({ itemId: it.id, buyQty: round4(kept + add), orderQty: null });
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
 *
 * `reopening` ("Thay phiếu", 25/12/2026): dòng đã ký sắp về chờ duyệt, chia như dòng đã nằm trong đơn nhưng giữ số đã ký và không nhận
 * quá số đó - phần cần thêm thành dòng mới (`rest`), đơn đang sửa không tự tăng số mua.
 * Sắt cây (CuttingProposalsService.approve()) dùng chung từ 26/12/2026.
 */
export function splitUnsigned(
  unsigned: readonly PurchaseRecomputeItem[],
  total: number,
  wholeUnits: boolean,
  reopening: readonly PurchaseRecomputeItem[] = [],
): Pick<PurchaseRecomputePlan, 'update' | 'otherUpdates' | 'orderQtyReset' | 'signedLower'> & {
  rest: number;
} {
  const whole = (qty: number): number => (wholeUnits ? roundUpQty(qty) : qty);
  const ordered = (i: PurchaseRecomputeItem): number =>
    whole(effectiveOrderQty(i.buyQty, i.orderQty));
  const printed = [...reopening, ...unsigned.filter(maybePrinted)];
  const loose = unsigned.filter((i) => !maybePrinted(i));
  const buyerSet = loose.filter((i) => i.orderQty != null);
  const plain = loose.filter((i) => i.orderQty == null);
  const target: PurchaseRecomputeItem | undefined = plain[0] ?? loose[0] ?? unsigned[0];

  const need = new Map([...unsigned, ...reopening].map((i) => [i, 0]));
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
  if (target) give(target, Infinity);

  let orderQtyReset: PurchaseRecomputePlan['orderQtyReset'] = null;
  const write = (line: PurchaseRecomputeItem): UnsignedLineWrite => {
    const buyQty = need.get(line)!;
    const w = planUnsignedWrite(line, buyQty);
    orderQtyReset = w.orderQtyReset ?? orderQtyReset;
    const toPurchased = line.status === PurchaseProposalStatus.NEW && buyQty === 0;
    return {
      itemId: line.id,
      buyQty,
      // Dòng về 0 từ trước mà còn số mua đã ký (Thay phiếu): đóng thì bỏ luôn, để lại là hồ sơ ghi đã mua cả lô.
      clearOrderQty: w.clearOrderQty || (toPurchased && line.orderQty != null),
      toPurchased,
    };
  };
  const changed = (i: PurchaseRecomputeItem): boolean => Math.abs(need.get(i)! - i.buyQty) > EPS;
  // Dòng NEW cần 0 mà còn số mua thì đóng ngay (26/12/2026), không đợi lượt sau - chạy lần 2 phải ra y nguyên.
  const closes = (i: PurchaseRecomputeItem): boolean =>
    i.status === PurchaseProposalStatus.NEW && i.orderQty != null && need.get(i) === 0;
  const otherUpdates = [...printed, ...loose]
    .filter((i) => i !== target && !reopening.includes(i) && (changed(i) || closes(i)))
    .map(write);
  const signedLower = reopening.map((i) => ({
    itemId: i.id,
    buyQty: need.get(i)!,
    orderQty: changed(i) ? keptSignedQty(i) : null,
  }));
  return {
    update: target ? write(target) : null,
    otherUpdates,
    orderQtyReset,
    signedLower,
    rest: left,
  };
}

/** Tổng số thực mua của các dòng. */
const signedTotal = (lines: readonly { buyQty: number; orderQty: number | null }[]): number =>
  round4(lines.reduce((s, i) => s + effectiveOrderQty(i.buyQty, i.orderQty), 0));

/** Phần NCC còn phải giao của các dòng đã ký. */
const pendingOf = (lines: readonly PurchaseRecomputeItem[]): number =>
  lines.reduce(
    (s, i) => s + Math.max(0, effectiveOrderQty(i.buyQty, i.orderQty) - i.receivedQty),
    0,
  );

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
   * shortQty (25/12/2026): `newBuyQty` đã làm tròn lên (vật tư tiêu hao) thì truyền thêm số chưa làm tròn, để không coi phần làm tròn
   * là lệnh cần thêm mà nâng số cần của dòng đã ký.
   * reopenItemIds, lowerOnly (25/12/2026): xem NonSteelRecomputeOptions.
   */
  opts: {
    lowerSignedOnDrop?: boolean;
    reopenItemIds?: readonly bigint[];
    lowerOnly?: boolean;
    countable?: boolean;
    wholeUnits?: boolean;
    shortQty?: number;
  } = {},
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
    overSigned: null,
    signedLines: [],
    signedLower: [],
  };
  const signed = items.filter((i) => i.status === PurchaseProposalStatus.PURCHASING);
  plan.signedLines = sortItemsById(signed).map((i) => ({ id: i.id.toString(), need: i.buyQty }));
  // "Thay phiếu": dòng của đơn đang sửa sắp hết là dòng đã ký, tính như dòng chưa ký; `staying` = dòng đã ký còn lại.
  // Kho vừa nhận xen giữa thì dòng không mở lại nữa (SupplierOrdersService.revise) - để nguyên.
  const reopening = signed.filter((i) => opts.reopenItemIds?.includes(i.id) && !i.receivedQty);
  const staying = signed.filter((i) => !reopening.includes(i));
  const unsigned = items.filter((i) => UNSIGNED.has(i.status));

  const unsignedQty = unsigned.reduce((s, i) => s + i.buyQty, 0);
  const toBuy = (qty: number): number => {
    const buyQty = opts.wholeUnits ? wholeShortageQty(qty) : qty;
    return opts.lowerOnly ? Math.min(buyQty, unsignedQty) : buyQty;
  };

  if (items.length === 0) {
    if (opts.lowerOnly) return plan;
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
  const pendingSigned = pendingOf(staying);
  // Làm tròn 4 số lẻ (đúng scale cột) trước khi so với 0: 36,6 - (101,5 - 64,9) ra 7e-15, không chặn thì đẻ dòng mua số 0.
  const rest = staying.length > 0 ? Math.max(0, round4(newBuyQty - pendingSigned)) : newBuyQty;
  const need =
    opts.countable === true && isTinyShortage(rest, pendingSigned) && staying.length > 0
      ? 0
      : toBuy(rest);

  // "Nhu cầu giảm" so với số CẦN MUA lúc ký (buyQty), KHÔNG so với số thực mua (orderQty người mua làm tròn lên): cần 406, mua
  // tròn 450, tính lại vẫn cần 406 thì không phải nhu cầu giảm - so với 450 sẽ báo sai ở mọi lần tính lại. Số báo cho người mua
  // vẫn là số thực đã ký mua. Tồn khả dụng đã gồm hàng đã nhận của các dòng này nên cộng lại receivedQty để so cùng gốc.
  const receivedQty = signed.reduce((s, i) => s + i.receivedQty, 0);
  // "Thay phiếu": dòng sắp mở lại vẫn còn là dòng đã ký tới khi ghi xong nên tin tính cả chúng - ghi lỗi thì tin vẫn đúng; ghi xong
  // refreshDemandDropNotices mới trừ ra.
  const signedNeed = round4(signed.reduce((s, i) => s + i.buyQty, 0));
  const signedQty = signedTotal(signed);
  const exactNeed = round4(newBuyQty + receivedQty);
  // Số báo cho người mua: còn phải mua thì là số nguyên (cần 89,4 -> 90 cây); đã đủ hàng thì đúng số đã nhận (40,27), không nâng lên 41.
  const neededQty = opts.wholeUnits && newBuyQty > 0 ? roundUpQty(exactNeed) : exactNeed;
  if (pendingOf(signed) > newBuyQty + EPS) {
    plan.overSigned = { neededQty, signedQty, idle: newBuyQty <= EPS };
  }
  const dropped = opts.wholeUnits
    ? roundUpQty(neededQty) < floorCountQty(signedNeed)
    : neededQty < signedNeed - EPS;
  if (signed.length > 0 && dropped) plan.demandDropped = { neededQty, signedQty };
  // Hạ về số THẬT (89,4), kể cả khi giảm chưa tới 1 cây nên không báo: "Đóng phần thiếu" mua lại (buyQty - đã nhận) rồi mới làm tròn
  // lên. Hạ về 90 thì làm tròn 2 lần; không hạ (ký 100, nhận 99,3, chỉ còn cần 50) thì mua lại 0,7 - đều thừa 1 cây.
  if (opts.lowerSignedOnDrop) plan.signedLower = planSignedLowering(staying, exactNeed);
  if (plan.signedLower.length === 0 && !opts.lowerOnly) {
    plan.signedLower = planSignedRaising(
      staying,
      Math.min(opts.shortQty ?? newBuyQty, pendingSigned),
    );
  }

  plan.needQty = need;
  const split = splitUnsigned(unsigned, need, opts.wholeUnits === true, reopening);
  plan.update = split.update;
  plan.otherUpdates = split.otherUpdates;
  plan.orderQtyReset = split.orderQtyReset;
  const tinyRest = opts.countable === true && isTinyShortage(split.rest, need - split.rest);
  if (split.rest > 0 && !tinyRest) plan.create = { buyQty: split.rest, toPurchased: false };
  if (reopening.length > 0) {
    const alone = items.length === 1 && plan.create === null;
    plan.signedLower.push(
      ...split.signedLower
        .map((l): SignedLowering => ({ ...l, basis: alone ? 'all' : 'part' }))
        // Còn dòng khác mà số cần không đổi thì tồn / định mức lúc ký vẫn khớp.
        .filter(
          (l) =>
            alone ||
            l.orderQty != null ||
            l.buyQty !== items.find((i) => i.id === l.itemId)!.buyQty,
        ),
    );
  }
  return plan;
}

type LineBasis = { actualStock: number; appliedWastePct: number; requiredQty: number };

/**
 * Ghi `plan.signedLower` trong transaction tính lại của service gọi. `printed`: tồn / định mức lượt vừa tính cùng các dòng của vật tư,
 * cho dòng sắp in lại phiếu ("Thay phiếu").
 */
export async function applySignedLowering(
  tx: { purchaseProposalItem: { update(args: object): Promise<unknown> } },
  lowerings: readonly SignedLowering[],
  printed?: {
    lines: readonly { id: bigint; reorderOfItemId?: bigint | null }[];
    computed: LineBasis;
  },
): Promise<void> {
  for (const l of lowerings) {
    const part = { actualStock: 0, appliedWastePct: 0, requiredQty: l.buyQty };
    const basis =
      l.basis === 'part'
        ? part
        : lineBasisOf(
            printed?.lines.find((i) => i.id === l.itemId),
            l.buyQty,
            printed?.computed ?? part,
          );
    await tx.purchaseProposalItem.update({
      where: { id: l.itemId },
      data: {
        buyQty: l.buyQty,
        ...(l.orderQty != null ? { orderQty: l.orderQty } : {}),
        ...(l.basis && printed ? basis : {}),
      },
    });
  }
}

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
  /** Cột ghi kèm cùng lượt cho dòng còn phải mua (sắt cây: cỡ cây, kho nhận). */
  extraData?: (write: UnsignedLineWrite) => object,
): Promise<(bigint | null | undefined)[]> {
  const detached: (bigint | null | undefined)[] = [];
  for (const w of writes) {
    const line = lines.find((i) => i.id === w.itemId);
    if (w.toPurchased) detached.push(line?.supplierOrderId);
    await tx.purchaseProposalItem.update({
      where: { id: w.itemId },
      data: {
        buyQty: w.buyQty,
        ...extraData?.(w),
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
  /** NCC còn giao thừa: tin "nhu cầu giảm" đang mở chỉ đóng khi nhu cầu đã tăng lại bằng số cần lúc ký. */
  overSigned?: PurchaseRecomputePlan['overSigned'];
  signedLines?: PurchaseRecomputePlan['signedLines'];
  /** Tổng còn phải mua ở dòng chưa ký. 0 = không còn số nào để nhập lại nên tin "nhập lại số mua" đang mở hết đúng. */
  needQty?: number;
}

/**
 * Gom kết quả tính lại của 1 vật tư để service gửi / đóng thông báo sau commit. Luôn trả sự kiện (04/12/2026): plan không có
 * "số mua bị đặt lại" / "nhu cầu giảm" cũng là tin cần biết - "nhu cầu giảm" đang mở của vật tư này đã hết đúng (nhu cầu
 * tăng lại), `emitPurchaseRecomputeNotifications` sẽ đóng nó. Trừ khi NCC vẫn đang giao thừa (25/12/2026): huỷ SKU hạ số cần của dòng
 * đã ký xong thì lượt sau so số cần với số cần sẽ thấy "không giảm", trong khi người mua chưa làm việc với NCC.
 */
export function eventFromPlan(
  materialId: bigint,
  plan: PurchaseRecomputePlan,
): PurchaseRecomputeEvent {
  return {
    materialId,
    orderQtyReset: plan.orderQtyReset,
    demandDropped: plan.demandDropped,
    overSigned: plan.overSigned,
    signedLines: plan.signedLines,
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

const noticeKey = (type: PurchaseMaterialNoticeType, piId: bigint, materialId: bigint): string =>
  `${type}:${piId}:${materialId}`;

/**
 * Các tin của lệnh còn đang mở, theo khoá dedupe. 1 truy vấn cho cả lệnh, lượt tính lại thường (không có gì mở) không phát sinh thêm
 * truy vấn theo từng vật tư. Best-effort: lỗi thì ghi log, trả rỗng.
 */
async function findOpenNotices(
  prisma: PrismaServiceType,
  productionInvoiceId: bigint,
  types: PurchaseMaterialNoticeType[],
): Promise<Map<string | null, OpenDemandDrop>> {
  if (types.length === 0) return new Map();
  try {
    const open = await prisma.notification.findMany({
      where: {
        OR: types.map((type) => ({
          type,
          dedupeKey: { startsWith: `${type}:${productionInvoiceId}:` },
        })),
        recipients: { some: { resolvedAt: null } },
      },
      select: { dedupeKey: true, data: true },
    });
    return new Map(open.map((n) => [n.dedupeKey, (n.data ?? {}) as OpenDemandDrop]));
  } catch (error) {
    logger.error(
      `Failed to read open recompute notices (PI ${productionInvoiceId}): ${(error as Error).message}`,
    );
    return new Map();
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

/**
 * Các dòng đang ký kèm số cần lúc ký. `buyQty` của dòng đã ký còn bị hạ (huỷ SKU) hoặc nâng (nhu cầu tăng trong phần đặt dư), nên dòng
 * đã ghi trong tin thì giữ số trong tin; Thay phiếu đưa dòng ra khỏi tin, ký lại mới ghi số mới.
 */
const withSignedNeed = (
  signed: readonly DemandDropLine[] = [],
  was: readonly DemandDropLine[] = [],
): DemandDropLine[] =>
  signed.map(({ id, need }) => ({
    id,
    need: was.find((l) => l.id === id)?.need ?? need,
  }));

/**
 * Tin đang mở còn đúng với quy cách này: NCC vẫn giao thừa mà nhu cầu chưa về lại số cần lúc ký của các dòng đang ký. Tới mức đó thì
 * phần thừa chỉ còn là người mua mua tròn lên. Tin gửi trước 25/12/2026 không ghi dòng: chỉ giữ khi nhu cầu không tăng.
 */
function stillDropped(ev: PurchaseRecomputeEvent, was: DemandDrop | undefined): DemandDrop | null {
  const over = ev.overSigned;
  if (!was || !over) return null;
  const lines = was.lines && withSignedNeed(ev.signedLines, was.lines);
  const recovered = lines
    ? over.neededQty >= lines.reduce((sum, l) => sum + l.need, 0) - EPS
    : over.neededQty > was.neededQty + EPS;
  if (!over.idle && recovered) return null;
  return {
    spec: ev.spec,
    neededQty: over.idle ? Math.min(was.neededQty, over.neededQty) : over.neededQty,
    signedQty: over.signedQty,
    lines,
  };
}

/** Còn quy cách nào giao thừa thì ghi tin (chung cho cả vật tư), hết thì đóng tin đang mở. */
async function syncDemandDropNotice(
  prisma: PrismaServiceType,
  notifications: NotificationsService,
  key: { productionInvoiceId: bigint; materialId: bigint },
  drops: DemandDrop[],
  opts: { open?: OpenDemandDrop; onlyIfOpen?: boolean; actorUserId?: string | null },
): Promise<void> {
  if (drops.length > 0) {
    await notifyPurchaseDemandDropped(prisma, notifications, { ...key, drops }, opts);
  } else if (opts.open) {
    await resolvePurchaseMaterialNotices(
      notifications,
      key.productionInvoiceId,
      [key.materialId],
      ['PURCHASE_DEMAND_DROPPED'],
    );
  }
}

export async function emitPurchaseRecomputeNotifications(
  prisma: PrismaServiceType,
  notifications: NotificationsService,
  productionInvoiceId: bigint,
  events: PurchaseRecomputeEvent[],
  actorUserId?: string | null,
): Promise<void> {
  // Tin cũ hết đúng thì đóng: vật tư không còn "nhu cầu giảm" dưới số đã ký; vật tư không còn dòng nào phải nhập lại số mua.
  const resetDone = events.filter((ev) => ev.needQty === 0).map((ev) => ev.materialId);
  const open = await findOpenNotices(prisma, productionInvoiceId, [
    ...(events.length > 0 ? (['PURCHASE_DEMAND_DROPPED'] as const) : []),
    ...(resetDone.length > 0 ? (['PURCHASE_ORDER_QTY_RESET'] as const) : []),
  ]);
  const openReset = resetDone.filter((id) =>
    open.has(noticeKey('PURCHASE_ORDER_QTY_RESET', productionInvoiceId, id)),
  );
  if (openReset.length > 0) {
    await resolvePurchaseMaterialNotices(
      notifications,
      productionInvoiceId,
      await withoutUnsignedLines(prisma, productionInvoiceId, openReset),
      ['PURCHASE_ORDER_QTY_RESET'],
    );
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
  for (const materialId of new Set(events.map((ev) => ev.materialId))) {
    const notice = open.get(noticeKey('PURCHASE_DEMAND_DROPPED', productionInvoiceId, materialId));
    const drops = events.flatMap((ev): DemandDrop[] => {
      if (ev.materialId !== materialId) return [];
      const was = notice && noticedDrops(notice).find((d) => sameSpec(d, ev));
      const drop = ev.demandDropped
        ? {
            spec: ev.spec,
            ...ev.demandDropped,
            lines: withSignedNeed(ev.signedLines, was?.lines),
          }
        : stillDropped(ev, was);
      return drop ? [drop] : [];
    });
    await syncDemandDropNotice(prisma, notifications, { productionInvoiceId, materialId }, drops, {
      open: notice,
      actorUserId,
    });
  }
}

/**
 * Xét lại tin "nhu cầu giảm" đang mở theo các dòng ĐANG ký của vật tư (25/12/2026), sau khi có dòng vào / rời nhóm đã ký (duyệt đơn,
 * Thay phiếu, Đóng phần thiếu, nhận đủ hàng): hết thừa thì đóng, còn thừa thì ghi số mới. Số cần trong tin gồm cả hàng đã nhận của các
 * dòng ghi trong tin, dòng nào đã rời nhóm thì trừ phần của nó - gọi lại bao nhiêu lần cũng ra cùng số. Tin gửi trước 25/12/2026
 * không ghi dòng nên không biết phải trừ gì: để nguyên tới lượt tính lại, chỉ đóng khi không còn dòng nào đang ký. Best-effort: lỗi thì
 * ghi log, để nguyên tin.
 */
export async function refreshDemandDropNotices(
  prisma: PrismaServiceType,
  notifications: NotificationsService,
  productionInvoiceId: bigint,
  materialIds: readonly bigint[],
): Promise<void> {
  const open = await findOpenNotices(prisma, productionInvoiceId, ['PURCHASE_DEMAND_DROPPED']);
  const notices = [...new Set(materialIds)].flatMap((materialId) => {
    const notice = open.get(noticeKey('PURCHASE_DEMAND_DROPPED', productionInvoiceId, materialId));
    return notice ? [{ materialId, notice, was: noticedDrops(notice) }] : [];
  });
  if (notices.length === 0) return;
  try {
    const noticed = notices.flatMap(({ was }) => was.flatMap((d) => d.lines ?? []));
    const rows = await prisma.purchaseProposalItem.findMany({
      where: {
        OR: [
          { id: { in: noticed.map((l) => BigInt(l.id)) } },
          {
            materialId: { in: notices.map((n) => n.materialId) },
            sharedPool: false,
            proposal: { productionInvoiceId },
            status: PurchaseProposalStatus.PURCHASING,
          },
        ],
      },
      select: {
        id: true,
        materialId: true,
        spec: true,
        status: true,
        buyQty: true,
        orderQty: true,
        receivedQty: true,
      },
      orderBy: { id: 'asc' },
    });
    const receivedOf = (lines: typeof rows): number =>
      lines.reduce((sum, r) => sum + r.receivedQty.toNumber(), 0);
    for (const { materialId, notice, was } of notices) {
      const signedRows = rows.filter(
        (r) => r.status === PurchaseProposalStatus.PURCHASING && r.materialId === materialId,
      );
      if (signedRows.length > 0 && was.some((d) => !d.lines)) continue;
      const drops = was.flatMap((d): DemandDrop[] => {
        const signed = signedRows.filter((r) => sameSpec(r, d));
        const left = rows.filter(
          (r) =>
            r.status !== PurchaseProposalStatus.PURCHASING &&
            d.lines?.some((l) => l.id === r.id.toString()),
        );
        const neededQty = round4(Math.max(0, d.neededQty - receivedOf(left)));
        const signedQty = signedTotal(
          signed.map((r) => ({
            buyQty: r.buyQty.toNumber(),
            orderQty: r.orderQty?.toNumber() ?? null,
          })),
        );
        const lines = withSignedNeed(
          signed.map((r) => ({ id: r.id.toString(), need: r.buyQty.toNumber() })),
          d.lines,
        );
        // Còn thiếu ít nhất bằng số cần lúc ký chưa về: phần thừa chỉ là người mua mua tròn lên (xem stillDropped).
        const short = neededQty - receivedOf(signed);
        const signedShort = lines.reduce(
          (sum, l, i) => sum + Math.max(0, l.need - signed[i].receivedQty.toNumber()),
          0,
        );
        const roundedUpOnly = short > EPS && short >= signedShort - EPS;
        if (signedQty <= neededQty + EPS || roundedUpOnly) return [];
        return [{ spec: d.spec, neededQty, signedQty, lines }];
      });
      await syncDemandDropNotice(
        prisma,
        notifications,
        { productionInvoiceId, materialId },
        drops,
        { open: notice, onlyIfOpen: true },
      );
    }
  } catch (error) {
    logger.error(
      `Failed to refresh demand-drop notices (PI ${productionInvoiceId}): ${(error as Error).message}`,
    );
  }
}
