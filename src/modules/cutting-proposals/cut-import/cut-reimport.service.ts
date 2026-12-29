import { Inject, Injectable, Logger } from '@nestjs/common';
import { loadLenhDisplayCodes } from '../../../common/utils/lenh-code.util';
import {
  CutPlanSource,
  CuttingProposalStatus,
  MfgStage,
  ProductionInvoiceStatus,
} from '../../../generated/prisma/client';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../../prisma/prisma.service';
import { RealtimeService } from '../../../realtime/realtime.service';
import { NotificationsService } from '../../notifications/notifications.service';
import type { CutPlanSources } from './cut-plan-source.util';

export interface OpenReimport {
  productionInvoiceId: bigint;
  code: string;
  reason: string;
  at: Date;
}

/**
 * Dấu "cần nhập lại bảng cắt" của lệnh (26/12/2026). Lệnh ở xưởng nhập từ tool thì chỗ nào ERP vốn tự chạy bộ giải sẽ đánh dấu ở
 * đây. Đường làm bù: mục "Cần nhập lại" của màn Nhập bảng cắt, thống kê Phôi và Admin đều thấy.
 */
@Injectable()
export class CutReimportService {
  private readonly logger = new Logger(CutReimportService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly notifications: NotificationsService,
    private readonly realtime: RealtimeService,
  ) {}

  /** Ghi dấu + báo thống kê Phôi của xưởng và Admin. Ghi dấu lỗi thì ném ra; báo tin lỗi chỉ ghi log (dấu vẫn hiện ở màn). */
  async mark(productionInvoiceId: bigint, reason: string): Promise<void> {
    await this.prisma.productionInvoice.update({
      where: { id: productionInvoiceId },
      data: { cutReimportReason: reason, cutReimportAt: new Date() },
    });
    this.refreshScreens(productionInvoiceId);
    try {
      // Tin giục thủ kho đang ghi số cây theo bảng cũ; có bảng mới thì lượt đối soát báo lại.
      await this.notifications.resolveByDedupeKey(
        'CUT_PULL_STEEL_TO_ISSUE',
        `cut-pull-steel:${productionInvoiceId}`,
      );
    } catch (error) {
      this.logger.error(
        `Không đóng được tin giục xuất sắt của lệnh ${productionInvoiceId}: ${(error as Error).message}`,
      );
    }
    try {
      const codes = await loadLenhDisplayCodes(this.prisma, [productionInvoiceId]);
      await this.notifications.emit('CUT_REIMPORT_NEEDED', {
        entityId: productionInvoiceId.toString(),
        dedupeKey: `CUT_REIMPORT_NEEDED:${productionInvoiceId}`,
        params: {
          piCode: codes.get(productionInvoiceId.toString()) ?? `#${productionInvoiceId}`,
          reason,
          statsUserIds: await this.statsUserIdsOf(productionInvoiceId),
        },
      });
    } catch (error) {
      this.logger.error(
        `Không báo được lệnh ${productionInvoiceId} cần nhập lại bảng cắt: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Bỏ dấu trong transaction của nơi gọi; trả true (đã bỏ) thì commit xong gọi `closeNotice`. `markedAt` = chỉ bỏ đúng dấu đó: lệnh vừa
   * bị đánh dấu lại vì lý do mới thì giữ.
   */
  async clear(tx: PrismaTx, productionInvoiceId: bigint, markedAt?: Date): Promise<boolean> {
    const { count } = await tx.productionInvoice.updateMany({
      where: { id: productionInvoiceId, cutReimportAt: markedAt ?? { not: null } },
      data: { cutReimportReason: null, cutReimportAt: null },
    });
    return count > 0;
  }

  /** Lệnh đã có bảng cắt dùng được: bỏ đúng dấu `markedAt` và đóng tin. Lỗi chỉ ghi log (dấu còn hiện ở màn). */
  async settle(productionInvoiceId: bigint, markedAt: Date): Promise<void> {
    try {
      const cleared = await this.prisma.$transaction((tx) =>
        this.clear(tx, productionInvoiceId, markedAt),
      );
      if (cleared) await this.closeNotice(productionInvoiceId);
    } catch (error) {
      this.logger.error(
        `Không bỏ được dấu cần nhập lại bảng cắt (lệnh ${productionInvoiceId}): ${(error as Error).message}`,
      );
    }
  }

  /** Lệnh đã xuất sắt / huỷ / xong thì giữ bảng cũ: bỏ dấu, bỏ bảng nhập lại chưa duyệt được (không ai dùng được nữa), đóng tin. */
  async closeFinished(productionInvoiceId: bigint): Promise<void> {
    const ofInvoice = {
      OR: [
        { productionInvoiceId },
        { productionOrder: { productionInvoiceItem: { productionInvoiceId } } },
      ],
    };
    const stuck = await this.prisma.$transaction(async (tx) => {
      await this.clear(tx, productionInvoiceId);
      await tx.cuttingProposal.updateMany({
        where: {
          source: CutPlanSource.IMPORT,
          status: CuttingProposalStatus.DRAFT,
          items: { none: {} },
          ...ofInvoice,
        },
        data: { status: CuttingProposalStatus.SUPERSEDED },
      });
      const plans = await tx.cuttingProposal.findMany({
        where: {
          ...ofInvoice,
          status: { in: [CuttingProposalStatus.DRAFT, CuttingProposalStatus.APPROVED] },
        },
        select: { status: true, productionOrderId: true },
      });
      const isDraft = (p: (typeof plans)[number]) => p.status === CuttingProposalStatus.DRAFT;
      const usable = new Set(plans.filter((p) => !isDraft(p)).map((p) => p.productionOrderId));
      return plans.some((p) => isDraft(p) && !usable.has(p.productionOrderId));
    });
    // Lệnh cắt riêng từng SKU: SKU khác chưa có phương án nào dùng được thì tin "chưa duyệt được" vẫn đúng.
    await this.closeNotice(
      productionInvoiceId,
      stuck ? [] : ['PRESOLVED_CUTTING_APPROVE_FAILED' as const],
    );
  }

  /** Đóng tin "cần nhập lại" (kèm loại tin khác nếu có) sau khi bỏ dấu. Lỗi chỉ ghi log. */
  async closeNotice(
    productionInvoiceId: bigint,
    alsoTypes: 'PRESOLVED_CUTTING_APPROVE_FAILED'[] = [],
  ): Promise<void> {
    this.refreshScreens(productionInvoiceId);
    try {
      await this.notifications.resolve({
        entityType: 'PRODUCTION_INVOICE',
        entityId: productionInvoiceId.toString(),
        types: ['CUT_REIMPORT_NEEDED', ...alsoTypes],
      });
    } catch (error) {
      this.logger.error(
        `Không đóng được tin cần nhập lại bảng cắt (lệnh ${productionInvoiceId}): ${(error as Error).message}`,
      );
    }
  }

  /**
   * Lệnh còn cần nhập lại của các xưởng đang nhập từ tool, cũ nhất trước. `workshopId` null = mọi xưởng. Xưởng đã về ERP tự tính thì
   * dấu còn nhưng không tính ở đây: Admin bấm "Tạo lại" là ERP tính.
   * Lệnh đã huỷ / xong / xuất sắt (ở xưởng nào cũng vậy) thì giữ bảng cũ: bỏ dấu và đóng tin luôn tại đây, không nơi nào khác biết lúc
   * đó để dọn.
   */
  async listOpen(sources: CutPlanSources, workshopId: bigint | null): Promise<OpenReimport[]> {
    const rows = await this.prisma.productionInvoice.findMany({
      where: {
        cutReimportAt: { not: null },
        ...(workshopId != null ? { items: { some: { workshopId } } } : {}),
      },
      orderBy: [{ cutReimportAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        status: true,
        cutReimportReason: true,
        cutReimportAt: true,
        _count: { select: { steelIssues: true } },
        items: {
          where: { workshopId: { not: null } },
          orderBy: { id: 'asc' },
          take: 1,
          select: { workshopId: true },
        },
      },
    });
    const ended: ProductionInvoiceStatus[] = [
      ProductionInvoiceStatus.CANCELLED,
      ProductionInvoiceStatus.DONE,
    ];
    const isOver = (r: (typeof rows)[number]) =>
      ended.includes(r.status) || r._count.steelIssues > 0;
    for (const row of rows.filter(isOver)) await this.closeFinished(row.id);
    const open = rows.filter(
      (r) => !isOver(r) && sources.of(r.items[0]?.workshopId ?? null) === CutPlanSource.IMPORT,
    );
    const codes = await loadLenhDisplayCodes(
      this.prisma,
      open.map((r) => r.id),
    );
    return open.map((r) => ({
      productionInvoiceId: r.id,
      code: codes.get(r.id.toString()) ?? `#${r.id}`,
      reason: r.cutReimportReason ?? '',
      at: r.cutReimportAt!,
    }));
  }

  /** Màn Lệnh sản xuất đang mở tự hiện / bỏ nhãn "Cần nhập lại bảng cắt". Gọi SAU khi đã ghi xong. */
  private refreshScreens(productionInvoiceId: bigint): void {
    this.realtime.publishEntityChanged({
      entity: 'PRODUCTION_INVOICE',
      entityId: productionInvoiceId,
      action: 'UPDATED',
    });
  }

  /** Thống kê có tổ Phôi: gắn đúng xưởng của lệnh, hoặc chưa gắn xưởng (lo mọi xưởng). */
  private async statsUserIdsOf(productionInvoiceId: bigint): Promise<string[]> {
    const items = await this.prisma.productionInvoiceItem.findMany({
      where: { productionInvoiceId, workshopId: { not: null } },
      select: { workshopId: true },
    });
    const users = await this.prisma.user.findMany({
      where: {
        isActive: true,
        deletedAt: null,
        statsStages: { has: MfgStage.PHOI },
        OR: [
          { workshopId: null },
          { workshopId: { in: [...new Set(items.map((i) => i.workshopId!))] } },
        ],
      },
      select: { id: true },
    });
    return users.map((u) => u.id);
  }
}
