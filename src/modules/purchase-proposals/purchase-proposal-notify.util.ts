import { Logger } from '@nestjs/common';
import { fmtVnQty } from '../../common/utils/count-qty.util';
import { materialLabel } from '../../common/utils/material-code.util';
import { PurchaseProposalStatus } from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';

const logger = new Logger('PurchaseProposalNotify');

/**
 * 05/12 (E04): đơn vị hiển thị của vật tư trong lệnh - dòng mua có chiều dài cây (sắt cây) thì 'cây', còn lại đơn vị của vật tư
 * (cùng luật supplier-orders.service). Lỗi đọc thì dùng đơn vị của vật tư.
 */
export async function purchaseUnitLabel(
  prisma: PrismaServiceType,
  productionInvoiceId: bigint,
  materialId: bigint,
  unit: string | null | undefined,
): Promise<string | undefined> {
  try {
    const bar = await prisma.purchaseProposalItem.findFirst({
      where: {
        materialId,
        stockLengthMm: { not: null },
        proposal: { productionInvoiceId },
      },
      select: { id: true },
    });
    return bar ? 'cây' : (unit ?? undefined);
  } catch {
    return unit ?? undefined;
  }
}

/**
 * " (cây 6.000 mm)" - chiều dài các dòng đã ký ghi trong tin (29/12/2026): cùng loại sắt có thể đặt 2 cỡ cây, đổi cỡ thì chỉ cỡ cũ thừa.
 * Không phải sắt cây hoặc lỗi đọc thì để trống.
 */
async function signedBarLengths(prisma: PrismaServiceType, drops: DemandDrop[]): Promise<string> {
  const ids = drops.flatMap((d) => d.lines ?? []).map((l) => BigInt(l.id));
  if (ids.length === 0) return '';
  try {
    const rows = await prisma.purchaseProposalItem.findMany({
      where: { id: { in: ids } },
      select: { stockLengthMm: true },
    });
    const lengths = [...new Set(rows.flatMap((r) => r.stockLengthMm ?? []))].sort((a, b) => a - b);
    return lengths.length > 0 ? ` (cây ${lengths.map(fmtVnQty).join(' và ')} mm)` : '';
  } catch {
    return '';
  }
}

/** Dòng người mua không còn phải làm gì: đã ký NCC hoặc đã đóng. */
const NOT_WAITING = [PurchaseProposalStatus.PURCHASING, PurchaseProposalStatus.PURCHASED];

const closeCreatedNotice = (notifications: NotificationsService, proposalId: bigint) =>
  notifications.resolve({
    entityType: 'PURCHASE_PROPOSAL',
    entityId: proposalId.toString(),
    types: ['PURCHASE_PROPOSAL_CREATED'],
  });

/**
 * Best-effort NGOÀI transaction (cùng lý do đã ghi ở SkusService.notifySku()/
 * ProductionInvoicesService.notifyPi() - mục 14/15.2/16.2 changelog 2026-09-25/26: catch bên trong
 * 1 Prisma interactive transaction không cứu được transaction đó) - gọi SAU KHI 1 trong 3 nguồn
 * (CuttingProposalsService.approve(), ConsumableMaterialPurchaseService,
 * PieceMaterialYieldPurchaseService) đã commit xong việc tìm-hoặc-tạo `PurchaseProposal` CHUNG cho
 * 1 PI. Đứng ở đây (hàm thuần, không phải method riêng của từng service) vì 3 nguồn thuộc 3 class
 * khác nhau, không tiện inject chéo chỉ để gọi 1 hàm - cùng lý do `recomputeProposalStatus()` đứng
 * riêng `purchase-proposal-status.util.ts` thay vì là method của `PurchaseProposalsService`.
 *
 * Chỉ emit khi CÒN dòng cần Mua hàng xử lý (khác PURCHASING/PURCHASED), hết thì đóng tin cũ (25/12/2026) - tính lại nhiều lần (mỗi SKU mới trong PI được Sếp duyệt, hoặc bấm
 * "Tính lại") không spam nhờ `dedupeKey` theo proposalId (xem `NotificationsService.emit()`), chỉ
 * cập nhật lại "n vật tư" trên cùng 1 dòng thông báo.
 */
export async function notifyPurchaseProposalCreated(
  prisma: PrismaServiceType,
  notifications: NotificationsService,
  proposalId: bigint,
  actorUserId?: string | null,
): Promise<void> {
  try {
    const pending = await pendingNoticeOf(prisma, proposalId);
    if (pending === null) return;
    if (pending === 'done') {
      await closeCreatedNotice(notifications, proposalId);
      return;
    }
    const key = createdNoticeKey(proposalId);
    await notifications.emit('PURCHASE_PROPOSAL_CREATED', {
      entityId: proposalId.toString(),
      actorId: actorUserId ?? undefined,
      dedupeKey: key,
      params: pending.params,
      reopenResolved: true,
    });
    // Vòng 2 (26/12/2026): người vừa thao tác bị emit loại khỏi người nhận vẫn phải thấy lại phần việc của mình; người không còn
    // dòng nào thì đóng phần tin.
    if (pending.buyers) await syncOpenNotice(notifications, key, pending, false);
  } catch (error) {
    logger.error(
      `Failed to create purchase-proposal notification (proposal ${proposalId}): ${(error as Error).message}`,
    );
  }
}

const createdNoticeKey = (proposalId: bigint): string => `PURCHASE_PROPOSAL_CREATED:${proposalId}`;

/** Nội dung tin "n vật tư cần mua" theo số dòng còn chờ. 'done' = không còn dòng nào; null = không thấy đề xuất. */
async function pendingNoticeOf(prisma: PrismaServiceType, proposalId: bigint) {
  const pendingItems = await prisma.purchaseProposalItem.findMany({
    where: { proposalId, status: { notIn: NOT_WAITING } },
    select: { material: { select: { buyerId: true } } },
  });
  if (pendingItems.length === 0) return 'done' as const;
  const proposal = await prisma.purchaseProposal.findUnique({
    where: { id: proposalId },
    include: { productionInvoice: { select: { code: true } } },
  });
  if (!proposal) return null;
  // N-4 (báo cáo 07/10): chỉ báo NGƯỜI MUA được giao các vật tư còn chờ (Material.buyerId) - trước đây báo mọi
  // PURCHASER nên muatp nhận "4 vật tư cần mua" dù đề xuất không có vật tư kho nào của họ. Có vật tư chưa giao
  // người mua (buyerId null) thì ai cũng xử lý được -> giữ nhóm PURCHASER như cũ.
  const buyerIds = pendingItems.map((i) => i.material.buyerId);
  const targeted = buyerIds.every((id): id is string => !!id);
  const buyers = targeted ? [...new Set(buyerIds)] : undefined;
  return {
    buyers,
    params: {
      piCode: proposal.productionInvoice?.code ?? `#${proposalId}`,
      count: pendingItems.length,
      ...(buyers ? { buyerIds: buyers } : {}),
    },
  };
}

/** Đưa tin đang có về đúng số còn chờ: mở lại người có dòng, sửa số (không bật chưa đọc), đóng phần người hết dòng. */
async function syncOpenNotice(
  notifications: NotificationsService,
  key: string,
  pending: { buyers?: string[]; params: Record<string, unknown> },
  addMissing: boolean,
): Promise<void> {
  const type = 'PURCHASE_PROPOSAL_CREATED';
  await notifications.reopenByDedupeKey(type, key, pending.params, { addMissing });
  const open = await notifications.updateOpenContent(type, key, pending.params);
  if (open && pending.buyers) {
    await notifications.resolveByDedupeKeyExcept(type, key, pending.buyers);
  }
}

/**
 * E10 (26/12/2026): người mua vừa làm xong phần mình (duyệt, dòng hết nhu cầu, đóng phần thiếu) -> sửa số trong tin đang mở,
 * KHÔNG bật lại chưa đọc; người không còn dòng nào thì đóng phần tin của họ. Còn vật tư chưa giao ai thì giữ mọi người nhận.
 * Người có dòng mua lại mà phần tin đã đóng thì mở lại. Best-effort, gọi sau commit; không phát tin mới.
 */
export async function refreshPurchaseProposalCreatedNotice(
  prisma: PrismaServiceType,
  notifications: NotificationsService,
  proposalId: bigint,
): Promise<void> {
  try {
    const pending = await pendingNoticeOf(prisma, proposalId);
    if (pending === null) return;
    if (pending === 'done') {
      await closeCreatedNotice(notifications, proposalId);
      return;
    }
    await syncOpenNotice(notifications, createdNoticeKey(proposalId), pending, true);
  } catch (error) {
    logger.error(
      `Failed to refresh purchase-proposal notification (proposal ${proposalId}): ${(error as Error).message}`,
    );
  }
}

/**
 * Lượt chỉ HẠ dòng mua (huỷ SKU khi các SKU còn lại đã Kết thúc, hạ phần mua chung của xưởng) không báo "n vật tư cần mua" (25/12/2026):
 * đề xuất nào không còn dòng chờ thì đóng tin đó. Best-effort, gọi sau khi đã ghi xong.
 */
export async function closeFinishedProposalNotices(
  prisma: PrismaServiceType,
  notifications: NotificationsService,
  which: { productionInvoiceId: bigint } | { id: { in: bigint[] } },
): Promise<void> {
  try {
    const done = await prisma.purchaseProposal.findMany({
      where: { ...which, items: { every: { status: { in: NOT_WAITING } } } },
      select: { id: true },
    });
    for (const { id } of done) await closeCreatedNotice(notifications, id);
  } catch (error) {
    logger.error(`Failed to close purchase-proposal notifications: ${(error as Error).message}`);
  }
}

/** 1 dòng đã ký tính trong tin "nhu cầu giảm". */
export interface DemandDropLine {
  id: string;
  /** Số cần lúc ký (huỷ SKU hạ `buyQty` rồi thì vẫn giữ số cũ): nhu cầu về lại tổng các số này là hết "giảm". */
  need: number;
}

/** Phần "nhu cầu giảm" của 1 quy cách nệm (vật tư khác: `spec` để trống). */
export interface DemandDrop {
  spec?: string | null;
  neededQty: number;
  signedQty: number;
  /** Các dòng gộp trong `signedQty`; `neededQty` gồm cả hàng đã nhận của chúng. Tin gửi trước 25/12/2026 không có. */
  lines?: DemandDropLine[];
}

/** Phần đã lưu của tin "nhu cầu giảm" đang mở. */
export interface OpenDemandDrop {
  neededQty?: number;
  signedQty?: number;
  drops?: DemandDrop[];
  buyerIds?: string[];
}

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

export const sameSpec = (a: { spec?: string | null }, b: { spec?: string | null }): boolean =>
  (a.spec ?? '') === (b.spec ?? '');

const sameLines = (a: DemandDropLine[] = [], b: DemandDropLine[] = []): boolean =>
  a.length === b.length && a.every((l, i) => l.id === b[i].id && l.need === b[i].need);

/** Số ghi trong tin theo từng quy cách; tin cũ chỉ có tổng. */
export const noticedDrops = ({ drops, neededQty, signedQty = 0 }: OpenDemandDrop): DemandDrop[] =>
  drops ?? (neededQty == null ? [] : [{ neededQty, signedQty }]);

/**
 * Câu 3 với người A (nghiệp vụ chốt 07/11, câu 2b): phần TÍNH LẠI đề xuất mua (người A) gọi hàm này khi nhu cầu 1 vật tư của lệnh
 * giảm XUỐNG DƯỚI số đã có phiếu Giám đốc ký (`gross < firmed` trong CuttingProposalsService.computeNetRequirementByMaterial và
 * các luồng tính lại vật tư khác). Không sửa gì - chỉ báo người mua phụ trách vật tư + Giám đốc. Gọi SAU khi transaction tính lại
 * đã commit (best-effort, lỗi chỉ ghi log). Cùng (lệnh, vật tư) gộp vào 1 thông báo (dedupe), nhiều quy cách nệm cũng 1 tin.
 * `open`: phần đã lưu của tin đang mở (25/12/2026) - số và người mua không đổi thì thôi; phần thừa không tăng thì chỉ sửa số trong
 * tin, không bật lại "chưa đọc". `onlyIfOpen`: chỉ xét lại tin sẵn có - lượt khác vừa đóng tin thì không mở lại.
 */
export async function notifyPurchaseDemandDropped(
  prisma: PrismaServiceType,
  notifications: NotificationsService,
  input: {
    productionInvoiceId: bigint;
    materialId: bigint;
    drops: DemandDrop[];
  },
  {
    open,
    onlyIfOpen = false,
    actorUserId,
  }: { open?: OpenDemandDrop; onlyIfOpen?: boolean; actorUserId?: string | null } = {},
): Promise<void> {
  const { drops } = input;
  const neededQty = round4(drops.reduce((sum, d) => sum + d.neededQty, 0));
  const signedQty = round4(drops.reduce((sum, d) => sum + d.signedQty, 0));
  if (neededQty >= signedQty) return;
  try {
    const [pi, material] = await Promise.all([
      prisma.productionInvoice.findUnique({
        where: { id: input.productionInvoiceId },
        select: { code: true },
      }),
      prisma.material.findUnique({
        where: { id: input.materialId },
        select: { code: true, name: true, spec: true, unit: true, buyerId: true },
      }),
    ]);
    if (!pi || !material) return;
    const buyerIds = material.buyerId ? [material.buyerId] : [];
    // Vật tư vừa giao cho người mua khác: phải gửi để người mới nhận được tin.
    const sameBuyer = open != null && (open.buyerIds ?? []).join() === buyerIds.join();
    const before = open ? noticedDrops(open) : [];
    const known = drops.map((d) => ({ now: d, was: before.find((b) => sameSpec(b, d)) }));
    if (
      sameBuyer &&
      before.length === drops.length &&
      known.every(
        ({ now, was }) =>
          was?.neededQty === now.neededQty &&
          was.signedQty === now.signedQty &&
          sameLines(was.lines, now.lines),
      )
    ) {
      return;
    }
    const spec =
      drops.length === 1
        ? drops[0].spec
        : drops
            .map((d) => `${d.spec || 'để trống'}: cần ${d.neededQty}, đã ký ${d.signedQty}`)
            .join('; quy cách ');
    const unitLabel = await purchaseUnitLabel(
      prisma,
      input.productionInvoiceId,
      input.materialId,
      material.unit,
    );
    const params = {
      piCode: pi.code,
      materialCode: material.code,
      materialName: spec
        ? `${material.name} (quy cách ${spec})`
        : materialLabel(material) + (await signedBarLengths(prisma, drops)),
      unit: material.unit ?? undefined,
      unitLabel,
      neededQty,
      signedQty,
      drops,
      buyerIds,
    };
    const dedupeKey = `PURCHASE_DEMAND_DROPPED:${input.productionInvoiceId}:${input.materialId}`;
    const surplus = (d: DemandDrop): number => round4(d.signedQty - d.neededQty);
    const more = known.some(({ now, was }) => !was || surplus(now) > surplus(was));
    const inPlace = sameBuyer && !more;
    if (inPlace || onlyIfOpen) {
      const updated = await notifications.updateOpenContent(
        'PURCHASE_DEMAND_DROPPED',
        dedupeKey,
        params,
      );
      if (updated ? inPlace : onlyIfOpen) return;
    }
    await notifications.emit('PURCHASE_DEMAND_DROPPED', {
      entityId: input.productionInvoiceId.toString(),
      actorId: actorUserId ?? undefined,
      dedupeKey,
      params,
    });
  } catch (error) {
    logger.error(
      `Failed to notify demand drop (PI ${input.productionInvoiceId}, material ${input.materialId}): ${(error as Error).message}`,
    );
  }
}

export type PurchaseMaterialNoticeType = 'PURCHASE_DEMAND_DROPPED' | 'PURCHASE_ORDER_QTY_RESET';

/**
 * Đóng thông báo "cần xử lý" theo cặp (lệnh, vật tư) khi việc đã xong (04/12/2026): khoá dedupe đúng như lúc phát
 * (`<LOẠI>:<piId>:<materialId>`). Gọi SAU commit. Best-effort: không bao giờ ném lỗi ra ngoài (chỉ ghi log), thao tác chính
 * không được hỏng vì việc đóng thông báo. Người nhận vẫn đóng tay được (POST /notifications/:id/resolve).
 */
export async function resolvePurchaseMaterialNotices(
  notifications: NotificationsService,
  productionInvoiceId: bigint | null | undefined,
  materialIds: bigint[],
  types: PurchaseMaterialNoticeType[],
): Promise<void> {
  if (productionInvoiceId == null || materialIds.length === 0) return;
  try {
    for (const materialId of new Set(materialIds)) {
      for (const type of types) {
        await notifications.resolveByDedupeKey(
          type,
          `${type}:${productionInvoiceId}:${materialId}`,
        );
      }
    }
  } catch (error) {
    logger.error(
      `Failed to resolve ${types.join('/')} (PI ${productionInvoiceId}): ${(error as Error).message}`,
    );
  }
}

/** Khoá dedupe của "Lệnh đổi xưởng, dòng mua đổi nơi nhận" - 1 thông báo cho cả lệnh. */
export const purchaseReceiveWarehouseChangedKey = (productionInvoiceId: bigint | string): string =>
  `PURCHASE_RECEIVE_WAREHOUSE_CHANGED:${productionInvoiceId}`;
