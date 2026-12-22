import {
  CuttingProposalStatus,
  IssueSlipLineKind,
  IssueSlipStatus,
  ProdApprovalStatus,
  ProductionInvoiceStatus,
  ProductionOrderFloorStage,
  PurchaseProposalStatus,
  TransferStatus,
} from '../../src/generated/prisma/client';
import { PrismaServiceType } from '../../src/prisma/prisma.service';
import { P1World, World } from './p1-kcs.fixture';

/**
 * Công cụ dựng dữ liệu cho test tích hợp "Kiểm tra dữ liệu" đợt 1 (21/12/2026). Mọi dòng ghi bằng Prisma (lùi mốc thời gian
 * trực tiếp), mã có tiền tố riêng của P1World (hậu tố `DH1...`), tự dọn ở `cleanup()` (gọi TRƯỚC `P1World.cleanup()`).
 */

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export const ago = (ms: number): Date => new Date(Date.now() - ms);

export interface SlipLineRef {
  orderId?: bigint;
  piId?: bigint;
}

export class Dh1Builder {
  private readonly slipIds: bigint[] = [];
  private readonly transferIds: bigint[] = [];
  private readonly cpIds: bigint[] = [];
  private readonly proposalIds: bigint[] = [];
  private readonly notifIds: string[] = [];
  private createdGroupId: bigint | null = null;

  constructor(
    private readonly prisma: PrismaServiceType,
    readonly w: P1World,
  ) {}

  /** PI + 1..n SKU; `stages[i]` = floorStage của lệnh SX thứ i (mặc định 1 SKU ACTIVE). */
  async pi(
    o: {
      stages?: ProductionOrderFloorStage[];
      status?: ProductionInvoiceStatus;
      workshopId?: bigint | null;
      bomRevisionId?: bigint;
      warehouseCode?: string | null;
    } = {},
  ): Promise<World> {
    const stages = o.stages ?? [ProductionOrderFloorStage.ACTIVE];
    const world = await this.w.newInvoice({
      quantities: stages.map(() => 1),
      workshopId: o.workshopId,
      ...(o.bomRevisionId ? { bomRevisionIds: stages.map(() => o.bomRevisionId as bigint) } : {}),
    });
    for (const [i, stage] of stages.entries()) {
      await this.prisma.productionOrder.update({
        where: { id: world.orderIds[i] },
        data: { floorStage: stage },
      });
    }
    if (o.warehouseCode !== undefined) {
      await this.prisma.productionInvoiceItem.updateMany({
        where: { id: { in: world.itemIds } },
        data: {
          warehouseCode: o.warehouseCode,
          warehouseName: o.warehouseCode === null ? null : `Kho TP ${o.warehouseCode}`,
        },
      });
    }
    if (o.status) {
      await this.prisma.productionInvoice.update({
        where: { id: world.piId },
        data: { status: o.status },
      });
    }
    return world;
  }

  /** Thêm 1 dòng lệnh (SKU) chưa huỷ nhưng CHƯA có lệnh SX vào PI. */
  async itemNoOrder(piId: bigint): Promise<bigint> {
    const item = await this.prisma.productionInvoiceItem.create({
      data: { productionInvoiceId: piId, mfgProductId: this.w.mfgProductId, quantity: 1 },
    });
    this.w.ids.items.push(item.id);
    return item.id;
  }

  async setItem(
    itemId: bigint,
    data: {
      prodApprovalStatus?: ProdApprovalStatus;
      qlsxAt?: Date;
      requestedAt?: Date;
      cancelledAt?: Date;
    },
  ): Promise<void> {
    await this.prisma.productionInvoiceItem.update({ where: { id: itemId }, data });
  }

  async slip(o: {
    status: IssueSlipStatus;
    createdAt: Date;
    lines?: SlipLineRef[];
  }): Promise<bigint> {
    const lines = o.lines ?? [{}];
    const s = await this.prisma.issueSlip.create({
      data: {
        code: this.w.code('DH1-PX'),
        warehouseId: this.w.ws.phoiWhId,
        status: o.status,
        createdById: this.w.admin,
        createdAt: o.createdAt,
        ...(o.status === IssueSlipStatus.ISSUED
          ? { issuedAt: o.createdAt, issuedById: this.w.admin }
          : {}),
        ...(o.status === IssueSlipStatus.CANCELLED ? { cancelledAt: o.createdAt } : {}),
        lines: {
          create: lines.map((l) => ({
            kind: IssueSlipLineKind.STEEL,
            qty: 1,
            productionOrderId: l.orderId ?? null,
            productionInvoiceId: l.piId ?? null,
          })),
        },
      },
    });
    this.slipIds.push(s.id);
    return s.id;
  }

  async transfer(status: TransferStatus, createdAt: Date): Promise<bigint> {
    const t = await this.prisma.warehouseTransfer.create({
      data: {
        code: this.w.code('DH1-CK'),
        fromWarehouseId: this.w.ws.phoiWhId,
        toWarehouseId: this.w.ws.hanWhId,
        status,
        createdAt,
      },
    });
    this.transferIds.push(t.id);
    return t.id;
  }

  async cuttingProposal(o: {
    status: CuttingProposalStatus;
    requestedAt?: Date;
    productionInvoiceId?: bigint;
    productionOrderId?: bigint;
    requestedById?: string;
  }): Promise<bigint> {
    const cp = await this.prisma.cuttingProposal.create({
      data: {
        requestedById: o.requestedById ?? null,
        status: o.status,
        ...(o.requestedAt ? { requestedAt: o.requestedAt } : {}),
        productionInvoiceId: o.productionInvoiceId ?? null,
        productionOrderId: o.productionOrderId ?? null,
        ...(o.status === CuttingProposalStatus.APPROVED ? { approvedAt: new Date() } : {}),
      },
    });
    this.cpIds.push(cp.id);
    return cp.id;
  }

  /** Đề xuất mua của PI với các dòng cho trước; trả id từng dòng theo thứ tự. */
  async purchase(
    piId: bigint,
    items: { status: PurchaseProposalStatus; buyQty: number; sharedPool?: boolean }[],
  ): Promise<bigint[]> {
    const pp = await this.prisma.purchaseProposal.create({
      data: { productionInvoiceId: piId, warehouseCode: this.w.code('DH1-KHO') },
    });
    this.proposalIds.push(pp.id);
    const ids: bigint[] = [];
    for (const it of items) {
      const row = await this.prisma.purchaseProposalItem.create({
        data: {
          proposalId: pp.id,
          materialId: this.w.steelId,
          buyQty: it.buyQty,
          status: it.status,
          sharedPool: it.sharedPool ?? false,
        },
      });
      ids.push(row.id);
    }
    return ids;
  }

  async notification(o: {
    type: string;
    createdAt: Date;
    recipients: { userId: string; resolvedAt?: Date }[];
    /** Đối tượng của tin (vd PRODUCTION_INVOICE + id PI). */
    entity?: { type: string; id: bigint };
  }): Promise<string> {
    const n = await this.prisma.notification.create({
      data: {
        type: o.type,
        ...(o.entity ? { entityType: o.entity.type, entityId: o.entity.id.toString() } : {}),
        title: `DH1 ${o.type}`,
        message: 'Tin thử kiểm tra dữ liệu đợt 1',
        createdAt: o.createdAt,
        recipients: {
          create: o.recipients.map((r) => ({ userId: r.userId, resolvedAt: r.resolvedAt ?? null })),
        },
      },
    });
    this.notifIds.push(n.id);
    return n.id;
  }

  /** Nhóm vật tư "Sắt" hệ thống (STEEL_BAR); DB test chưa có thì tạo (và dọn ở `cleanupGroup`). */
  async steelGroupId(): Promise<bigint> {
    const found = await this.prisma.materialGroup.findUnique({ where: { systemKey: 'STEEL_BAR' } });
    if (found) return found.id;
    const created = await this.prisma.materialGroup.create({
      data: {
        name: this.w.code('DH1-NHOM-SAT'),
        systemKey: 'STEEL_BAR',
        codePrefix: this.w.code('DH1X'),
      },
    });
    this.createdGroupId = created.id;
    return created.id;
  }

  /** Dọn phần của builder; gọi TRƯỚC `P1World.cleanup()`. */
  async cleanup(): Promise<void> {
    const p = this.prisma;
    if (this.slipIds.length) {
      await p.issueSlipLine.deleteMany({ where: { slipId: { in: this.slipIds } } });
      await p.issueSlip.deleteMany({ where: { id: { in: this.slipIds } } });
    }
    if (this.transferIds.length) {
      await p.warehouseTransfer.deleteMany({ where: { id: { in: this.transferIds } } });
    }
    if (this.proposalIds.length) {
      await p.purchaseProposalItem.deleteMany({ where: { proposalId: { in: this.proposalIds } } });
      await p.purchaseProposal.deleteMany({ where: { id: { in: this.proposalIds } } });
    }
    if (this.cpIds.length) {
      await p.cuttingProposal.deleteMany({ where: { id: { in: this.cpIds } } });
    }
    if (this.notifIds.length) {
      await p.notification.deleteMany({ where: { id: { in: this.notifIds } } });
    }
  }

  /** Dọn nhóm Sắt do builder tạo; gọi SAU `P1World.cleanup()` (vật tư đã xoá). */
  async cleanupGroup(): Promise<void> {
    if (this.createdGroupId) {
      await this.prisma.materialGroup.deleteMany({ where: { id: this.createdGroupId } });
    }
  }
}
