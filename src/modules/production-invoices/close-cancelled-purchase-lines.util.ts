import { PurchaseProposalStatus } from '../../generated/prisma/client';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import {
  applySignedLowering,
  isUnsignedStatus,
  planSignedLowering,
  toRecomputeItem,
} from '../../common/utils/purchase-recompute.util';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { cancelEmptiedDraftOrders } from '../purchase-proposals/supplier-order-cleanup.util';
import { recomputeProposalStatus } from '../purchase-proposals/purchase-proposal-status.util';
import { PURCHASE_TX_OPTIONS } from './purchase-tx-options';

/**
 * Cả lệnh huỷ: dòng mua chưa ký -> đóng (số mua 0, rời đơn đặt hàng nháp); dòng đã ký -> hạ "số cần" về số đã nhận (phần còn về
 * thành tồn chung, "Đóng phần thiếu" không sinh dòng mua bù) và giữ nguyên số đã ký với NCC. Trả số dòng đã ký còn chờ hàng.
 * Lỗi C: dòng mua tồn chung (sharedPool) KHÔNG đóng / hạ ở đây - lượt mua gộp chạy lại sau đó tự hạ phần thừa.
 * Khoá trước, đọc dòng sau (25/12/2026), cùng thứ tự với tính lại dòng mua và duyệt đơn: không ghi đè dòng vừa ký, không khoá chéo.
 * Tách khỏi OrderCancellationService (26/12/2026) để nút "Đóng nốt dòng mua" gọi lại được; chạy lần 2 không đổi gì.
 */
export async function closePurchaseLinesOfCancelledInvoice(
  prisma: PrismaServiceType,
  piId: bigint,
): Promise<number> {
  return prisma.$transaction(async (tx) => {
    await lockBusinessKey(tx, `purchase-proposal-merge:${piId}`);
    const proposals = await tx.purchaseProposal.findMany({
      where: { productionInvoiceId: piId },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    for (const { id } of proposals) await lockBusinessKey(tx, `purchase-proposal-mutate:${id}`);
    const items = await tx.purchaseProposalItem.findMany({
      where: {
        proposal: { productionInvoiceId: piId },
        status: { not: PurchaseProposalStatus.PURCHASED },
      },
      select: {
        id: true,
        proposalId: true,
        status: true,
        buyQty: true,
        orderQty: true,
        receivedQty: true,
        supplierOrderId: true,
        sharedPool: true,
      },
      orderBy: { id: 'asc' },
    });
    const detachedOrderIds: (bigint | null)[] = [];
    let signedPending = 0;
    const now = new Date();
    for (const it of items) {
      // Lỗi C: dòng mua tồn chung phủ nhu cầu CẢ XƯỞNG, không phải của riêng lệnh này - không đóng / hạ (chưa ký lẫn đã ký);
      // phần thừa do lệnh huỷ để lượt mua gộp (recomputeSharedPoolForCancelledInvoice) tự hạ.
      if (it.sharedPool) continue;
      if (isUnsignedStatus(it.status)) {
        detachedOrderIds.push(it.supplierOrderId);
        await tx.purchaseProposalItem.update({
          where: { id: it.id },
          data: {
            buyQty: 0,
            orderQty: null,
            status: PurchaseProposalStatus.PURCHASED,
            purchasedAt: now,
            supplierOrderId: null,
          },
        });
      } else if (it.status === PurchaseProposalStatus.PURCHASING) {
        const rec = toRecomputeItem(it);
        if (rec.receivedQty < (rec.orderQty ?? rec.buyQty)) signedPending += 1;
        await applySignedLowering(tx, planSignedLowering([rec], rec.receivedQty));
      }
    }
    await cancelEmptiedDraftOrders(tx, detachedOrderIds, 'Huỷ lệnh sản xuất: mọi dòng đã đóng');
    for (const { id } of proposals) {
      if (items.some((i) => i.proposalId === id)) await recomputeProposalStatus(tx, id);
    }
    return signedPending;
  }, PURCHASE_TX_OPTIONS);
}
