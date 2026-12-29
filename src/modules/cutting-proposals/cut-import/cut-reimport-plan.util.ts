/**
 * Lệnh đã có cần nhập lại bảng cắt: bảng mới neo vào đâu và phần nào đã có bảng mới (thiết kế 8.1 mục 2). Màn nhập và bước duyệt
 * dùng chung để không lệch nhau về "lệnh đã đủ chưa".
 */
import {
  CuttingProposalStatus,
  IssueSlipLineKind,
  IssueSlipStatus,
  ProdApprovalStatus,
  ProductionInvoiceStatus,
  ProductionOrderFloorStage,
  TransferStatus,
} from '../../../generated/prisma/client';
import type { PrismaServiceType, PrismaTx } from '../../../prisma/prisma.service';
import { isCancelledOrder } from '../../../common/utils/cancelled-order.util';

export interface ReimportOrder {
  orderId: bigint;
  bomRevisionId: bigint;
  quantity: number;
  skuCode: string;
  skuName: string | null;
}

export type ReimportAnchor =
  | { productionInvoiceId: bigint; productionOrderId: null }
  | { productionOrderId: bigint; productionInvoiceId: null };

export interface ReimportRow {
  anchor: ReimportAnchor;
  /** Chỉ lệnh còn làm (chưa huỷ, chưa Kết thúc). */
  orders: ReimportOrder[];
  /** Đã có bảng cắt được duyệt sau lúc đánh dấu (nhập từ tool, hoặc ERP tính sau khi Admin gạt xưởng về ERP tự tính). */
  done: boolean;
  /** Tổng số cây của bảng đang dùng; null = chưa có bảng nào được duyệt. */
  currentBars: number | null;
}

export interface ReimportPlan {
  productionInvoiceId: bigint;
  status: ProductionInvoiceStatus;
  workshopId: bigint | null;
  steelIssues: number;
  /** Mã phiếu kho đang chờ ký có sắt của lệnh: chưa đổi bảng cắt được. */
  pendingSlips: string[];
  cutReimportAt: Date | null;
  /** Lệnh đã có lệnh sản xuất nào chưa. */
  hasOrders: boolean;
  /** Mã hàng đã duyệt mà tạo lệnh sản xuất lỗi: bảng cắt của cả lệnh sẽ thiếu sắt của các mã này. */
  skusWithoutOrder: string[];
  rows: ReimportRow[];
}

/** Lệnh giữ nguyên bảng cắt đang có, không nhập lại nữa: đã xuất sắt, đã huỷ / xong, hoặc không còn mã hàng nào đang làm. */
export function isReimportOver(plan: ReimportPlan): boolean {
  return (
    plan.steelIssues > 0 ||
    plan.status === ProductionInvoiceStatus.CANCELLED ||
    plan.status === ProductionInvoiceStatus.DONE ||
    (plan.hasOrders && plan.rows.length === 0)
  );
}

/** Phiếu xuất kho có sắt, và phiếu chuyển sắt sang xưởng khác, còn chờ kho ký: số cây trên phiếu theo bảng cắt đang dùng. */
export async function loadPendingSteelSlips(
  db: PrismaServiceType | PrismaTx,
  productionInvoiceId: bigint,
): Promise<string[]> {
  const slips = await db.issueSlip.findMany({
    where: {
      status: IssueSlipStatus.DRAFT,
      lines: { some: { kind: IssueSlipLineKind.STEEL, productionInvoiceId } },
    },
    orderBy: { id: 'asc' },
    select: { code: true },
  });
  const transfers = await db.warehouseTransfer.findMany({
    where: {
      productionInvoiceId,
      status: TransferStatus.PENDING,
      items: { some: { stockLengthMm: { gt: 0 } } },
    },
    orderBy: { id: 'asc' },
    select: { code: true },
  });
  return [...slips, ...transfers].map((s) => s.code);
}

export async function loadReimportPlan(
  db: PrismaServiceType | PrismaTx,
  productionInvoiceId: bigint,
): Promise<ReimportPlan | null> {
  const pi = await db.productionInvoice.findUnique({
    where: { id: productionInvoiceId },
    select: {
      status: true,
      isMerged: true,
      cutReimportAt: true,
      _count: { select: { steelIssues: true } },
      items: {
        orderBy: { id: 'asc' },
        select: {
          workshopId: true,
          cancelledAt: true,
          prodApprovalStatus: true,
          mfgProduct: { select: { factoryCode: true, name: true } },
          productionOrder: {
            select: {
              id: true,
              status: true,
              floorStage: true,
              bomRevisionId: true,
              quantity: true,
            },
          },
        },
      },
    },
  });
  if (!pi) return null;

  const proposals = await db.cuttingProposal.findMany({
    where: {
      status: { not: CuttingProposalStatus.SUPERSEDED },
      OR: [
        { productionInvoiceId },
        { productionOrder: { productionInvoiceItem: { productionInvoiceId } } },
      ],
    },
    select: {
      productionInvoiceId: true,
      productionOrderId: true,
      status: true,
      requestedAt: true,
      totalBarsAll: true,
    },
    orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }],
  });

  const orders: ReimportOrder[] = [];
  const skusWithoutOrder: string[] = [];
  let hasOrders = false;
  for (const item of pi.items) {
    const order = item.productionOrder;
    if (!order) {
      if (item.cancelledAt == null && item.prodApprovalStatus === ProdApprovalStatus.APPROVED) {
        skusWithoutOrder.push(item.mfgProduct.factoryCode);
      }
      continue;
    }
    hasOrders = true;
    if (
      item.cancelledAt != null ||
      isCancelledOrder(order) ||
      order.floorStage === ProductionOrderFloorStage.FINISHED
    ) {
      continue;
    }
    orders.push({
      orderId: order.id,
      bomRevisionId: order.bomRevisionId,
      quantity: order.quantity,
      skuCode: item.mfgProduct.factoryCode,
      skuName: item.mfgProduct.name,
    });
  }

  const row = (anchor: ReimportAnchor, own: ReimportOrder[]): ReimportRow => {
    const approved = proposals.filter(
      (p) =>
        p.status === CuttingProposalStatus.APPROVED &&
        (anchor.productionInvoiceId != null
          ? p.productionInvoiceId === anchor.productionInvoiceId
          : p.productionOrderId === anchor.productionOrderId),
    );
    const markedAt = pi.cutReimportAt;
    return {
      anchor,
      orders: own,
      done: markedAt != null && approved.some((p) => p.requestedAt >= markedAt),
      currentBars:
        approved.length > 0 ? approved.reduce((t, p) => t + (p.totalBarsAll ?? 0), 0) : null,
    };
  };
  const wholeInvoice = pi.isMerged || proposals.some((p) => p.productionInvoiceId != null);
  const rows = wholeInvoice
    ? orders.length > 0
      ? [row({ productionInvoiceId, productionOrderId: null }, orders)]
      : []
    : orders.map((o) => row({ productionOrderId: o.orderId, productionInvoiceId: null }, [o]));

  return {
    productionInvoiceId,
    status: pi.status,
    workshopId: pi.items.find((i) => i.workshopId != null)?.workshopId ?? null,
    steelIssues: pi._count.steelIssues,
    pendingSlips: await loadPendingSteelSlips(db, productionInvoiceId),
    cutReimportAt: pi.cutReimportAt,
    hasOrders,
    skusWithoutOrder,
    rows,
  };
}
