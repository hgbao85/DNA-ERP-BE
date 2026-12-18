import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PRISMA_SERVICE, PrismaServiceType } from '../../../prisma/prisma.service';
import { lockBusinessKey } from '../../../common/utils/advisory-lock.util';
import {
  assemblyLockKey,
  loadAssemblyProgress,
  loadWoodRevisionIds,
  sumAssembledSets,
} from '../../../common/utils/assembly-progress.util';
import {
  assertItemNotCancelled,
  assertItemSkuRunning,
  assertPiHasActiveFloor,
} from '../../../common/utils/floor-gate.util';
import { vnDayKey, vnDayStart } from '../../../common/utils/floor-stats.util';
import { parseBigIntId } from '../../../common/utils/parse-bigint-id.util';
import { personName } from '../../floor/floor-entry-worker.util';
import { loadAssemblyPieceCapForOrder } from './assembly-piece-cap.util';
import { loadBatchReservations, transferCheckLockKey } from '../../ck-dg-qr/ck-dg-caps.util';
import { assertFinishedGoodsKeeper, FgKeeperActor, isFinishedGoodsKeeper } from '../fg-keeper.util';
import {
  AssemblyItemDto,
  AssemblyRecordDto,
  AssemblySummaryDto,
  CancelAssemblyDto,
  RecordAssemblyDto,
} from './assembly-records.dto';

const DAY_MS = 86_400_000;

/**
 * Hàng gỗ/sofa (11/12/2026, quản lý trả lời câu 2a ngày 11/12): THỦ KHO báo số bộ lắp ráp xong mỗi ngày; lắp xong mới sang chuyền
 * kiểm. Ghi theo dòng lệnh (ProductionInvoiceItem), trần = số bộ của lệnh xưởng. Chỉ SKU có mảnh gỗ (BomPiece.needsGo) mới báo.
 * 12/12/2026: thêm trần số bộ đủ mảnh đã về kho thành phẩm (assembly-piece-cap.util) - mảnh gỗ KCS đạt vào kho Gỗ rồi chuyển sang.
 */
@Injectable()
export class AssemblyRecordsService {
  constructor(@Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType) {}

  async getForItem(piId: string, itemId: string): Promise<AssemblyItemDto> {
    const item = await this.findItemOrThrow(piId, itemId);
    const [records, progress] = await Promise.all([
      this.prisma.assemblyRecord.findMany({
        where: { productionInvoiceItemId: item.id },
        orderBy: { assembledAt: 'desc' },
        include: { reportedBy: { select: { firstName: true, lastName: true, username: true } } },
      }),
      loadAssemblyProgress(
        this.prisma,
        [item.id],
        item.productionOrder ? [item.productionOrder.bomRevisionId] : [],
      ),
    ]);
    const order = item.productionOrder;
    const hasWood = !!order && progress.woodRevisionIds.has(String(order.bomRevisionId));
    const orderQty = order?.quantity ?? 0;
    const assembledSets = progress.setsByItem.get(item.id.toString()) ?? 0;
    const cap =
      order && hasWood
        ? await loadAssemblyPieceCapForOrder(this.prisma, {
            productionOrderId: order.id,
            bomRevisionId: order.bomRevisionId,
            itemId: item.id,
          })
        : { readySets: null, limiting: null };
    return {
      itemId: item.id.toString(),
      hasWood,
      orderQty,
      assembledSets,
      setsReadyByPieces: cap.readySets,
      limitingPieceName: cap.limiting?.pieceName ?? null,
      maxAssemblable: hasWood
        ? Math.max(0, Math.min(orderQty, cap.readySets ?? orderQty) - assembledSets)
        : 0,
      records: records.map((r): AssemblyRecordDto => ({
        id: r.id.toString(),
        setsAssembled: r.setsAssembled,
        assembledOn: vnDayKey(r.assembledAt),
        note: r.note,
        reportedByName: personName(r.reportedBy),
        createdAt: r.createdAt.toISOString(),
        cancelledAt: r.cancelledAt?.toISOString() ?? null,
        cancelReason: r.cancelReason,
      })),
    };
  }

  /** Gộp nhiều dòng (màn danh sách) - chỉ số tổng, không kèm lịch sử. */
  async getBatch(itemIds: string[]): Promise<Record<string, AssemblySummaryDto>> {
    const ids = itemIds.map((id) => parseBigIntId(id));
    if (ids.length === 0) return {};
    const items = await this.prisma.productionInvoiceItem.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        productionOrder: { select: { quantity: true, bomRevisionId: true } },
      },
    });
    const progress = await loadAssemblyProgress(
      this.prisma,
      items.map((i) => i.id),
      items.flatMap((i) => (i.productionOrder ? [i.productionOrder.bomRevisionId] : [])),
    );
    const out: Record<string, AssemblySummaryDto> = {};
    for (const i of items) {
      const key = i.id.toString();
      out[key] = {
        itemId: key,
        hasWood:
          !!i.productionOrder &&
          progress.woodRevisionIds.has(String(i.productionOrder.bomRevisionId)),
        orderQty: i.productionOrder?.quantity ?? 0,
        assembledSets: progress.setsByItem.get(key) ?? 0,
      };
    }
    return out;
  }

  async record(
    piId: string,
    itemId: string,
    dto: RecordAssemblyDto,
    actorUserId: string,
    actor: FgKeeperActor,
  ): Promise<AssemblyItemDto> {
    const item = await this.findItemOrThrow(piId, itemId);
    await this.assertKeeper(actor, item, 'báo lắp ráp');
    const order = item.productionOrder;
    if (!order) {
      throw new ConflictException(
        `SKU ${item.mfgProduct.factoryCode} chưa có lệnh xưởng (chưa được Sếp duyệt) - chưa báo lắp ráp được`,
      );
    }
    const wood = await loadWoodRevisionIds(this.prisma, [order.bomRevisionId]);
    if (!wood.has(String(order.bomRevisionId))) {
      throw new BadRequestException(
        `SKU ${item.mfgProduct.factoryCode} không có mảnh gỗ trong định mức - không có bước lắp ráp`,
      );
    }
    await assertItemNotCancelled(this.prisma, item.id, 'báo lắp ráp');
    await assertPiHasActiveFloor(this.prisma, item.productionInvoiceId!, 'báo lắp ráp');
    await assertItemSkuRunning(this.prisma, item.id); // 18/12/2026: chặn theo SKU
    const assembledAt = this.resolveAssembledAt(dto.assembledOn);

    await this.prisma.$transaction(async (tx) => {
      await lockBusinessKey(tx, assemblyLockKey(item.id));
      const soFar = await sumAssembledSets(tx, item.id);
      if (soFar + dto.setsAssembled > order.quantity) {
        throw new BadRequestException(
          `Số bộ lắp ráp (${dto.setsAssembled}) vượt số còn lại của SKU ${item.mfgProduct.factoryCode} ` +
            `(tổng ${order.quantity}, đã lắp ${soFar}, còn ${order.quantity - soFar})`,
        );
      }
      // 12/12/2026: không lắp quá số bộ đủ mảnh đã về kho thành phẩm (mảnh gỗ từ kho Gỗ, mảnh sắt từ Sơn / Hàn, mảnh đan nhập về).
      const cap = await loadAssemblyPieceCapForOrder(tx, {
        productionOrderId: order.id,
        bomRevisionId: order.bomRevisionId,
        itemId: item.id,
      });
      if (cap.readySets != null && soFar + dto.setsAssembled > cap.readySets) {
        const lim = cap.limiting!;
        const more = Math.max(0, cap.readySets - soFar);
        throw new BadRequestException(
          `Chưa đủ mảnh ở kho thành phẩm để lắp ${dto.setsAssembled} bộ SKU ${item.mfgProduct.factoryCode}: ` +
            `mảnh "${lim.pieceName}" mới về ${lim.arrivedQty} (cần ${lim.qtyPerUnit} / bộ) - đủ cho ${cap.readySets} bộ, ` +
            `đã lắp ${soFar}, còn lắp thêm được tối đa ${more} bộ`,
        );
      }
      await tx.assemblyRecord.create({
        data: {
          productionInvoiceItemId: item.id,
          setsAssembled: dto.setsAssembled,
          note: dto.note?.trim() || null,
          reportedById: actorUserId,
          ...(assembledAt ? { assembledAt } : {}),
        },
      });
    });
    return this.getForItem(piId, itemId);
  }

  async cancel(
    recordId: string,
    dto: CancelAssemblyDto,
    actorUserId: string,
    actor: FgKeeperActor,
  ): Promise<AssemblyItemDto> {
    const rec = await this.prisma.assemblyRecord.findUnique({
      where: { id: parseBigIntId(recordId) },
      select: {
        id: true,
        cancelledAt: true,
        productionInvoiceItem: {
          select: { id: true, productionInvoiceId: true, warehouseCode: true },
        },
      },
    });
    if (!rec) throw new NotFoundException(`Không tìm thấy lần báo lắp ráp ${recordId}`);
    await this.assertKeeper(actor, rec.productionInvoiceItem, 'huỷ báo lắp ráp');
    if (rec.cancelledAt) throw new ConflictException('Lần báo lắp ráp này đã huỷ rồi');
    const itemId = rec.productionInvoiceItem.id;
    const order = await this.prisma.productionOrder.findFirst({
      where: { productionInvoiceItemId: itemId },
      select: { bomRevisionId: true },
    });
    // Rà soát 18/12/2026: huỷ dưới khoá lắp ráp + khoá chuyền kiểm của từng mảnh (cùng khoá recordTransferCheck / đợt QR), và chỉ
    // cho huỷ khi số bộ còn lại vẫn đủ cho phần đã chuyền kiểm / đang chờ KCS / KCS bỏ - trước đây huỷ thẳng, ra "lắp 0/5 mà đóng
    // gói 5/5".
    await this.prisma.$transaction(async (tx) => {
      await lockBusinessKey(tx, assemblyLockKey(itemId));
      const cur = await tx.assemblyRecord.findUnique({
        where: { id: rec.id },
        select: { cancelledAt: true, setsAssembled: true },
      });
      if (!cur || cur.cancelledAt) throw new ConflictException('Lần báo lắp ráp này đã huỷ rồi');
      if (order) {
        const pieces = await tx.bomPiece.findMany({
          where: { bomRevisionId: order.bomRevisionId },
          select: { pieceId: true, qtyPerUnit: true, piece: { select: { name: true } } },
          orderBy: { pieceId: 'asc' },
        });
        const soFar = await sumAssembledSets(tx, itemId);
        const after = soFar - cur.setsAssembled;
        let minSetsNeeded = 0;
        let limiting: { name: string; used: number } | null = null;
        for (const bp of pieces) {
          await lockBusinessKey(tx, transferCheckLockKey(itemId, bp.pieceId));
          const [checked, reserved] = await Promise.all([
            tx.transferCheckResult.aggregate({
              where: { productionInvoiceItemId: itemId, pieceId: bp.pieceId },
              _sum: { checkedQty: true },
            }),
            loadBatchReservations(tx, itemId, bp.pieceId),
          ]);
          const used = (checked._sum.checkedQty ?? 0) + reserved.pendingQty + reserved.scrapQty;
          const sets = bp.qtyPerUnit > 0 ? Math.ceil(used / bp.qtyPerUnit) : 0;
          if (sets > minSetsNeeded) {
            minSetsNeeded = sets;
            limiting = { name: bp.piece.name, used };
          }
        }
        if (after < minSetsNeeded) {
          throw new ConflictException(
            `Không huỷ được: mảnh "${limiting!.name}" đã chuyền kiểm (hoặc đang chờ KCS) ${limiting!.used}, cần ít nhất ` +
              `${minSetsNeeded} bộ đã lắp; huỷ lần này (${cur.setsAssembled} bộ) chỉ còn ${after} bộ. Huỷ phần chuyền kiểm ` +
              `trước, hoặc báo lại số lắp đúng.`,
          );
        }
      }
      const updated = await tx.assemblyRecord.updateMany({
        where: { id: rec.id, cancelledAt: null },
        data: {
          cancelledAt: new Date(),
          cancelledById: actorUserId,
          cancelReason: dto.reason.trim(),
        },
      });
      if (updated.count === 0) throw new ConflictException('Lần báo lắp ráp này đã huỷ rồi');
    });
    return this.getForItem(
      String(rec.productionInvoiceItem.productionInvoiceId),
      String(rec.productionInvoiceItem.id),
    );
  }

  /** Ngày báo bù: không ở tương lai, không quá 7 ngày trước. Bỏ trống = lúc báo. */
  private resolveAssembledAt(day: string | undefined): Date | null {
    if (!day) return null;
    const start = vnDayStart(day);
    if (!start) throw new BadRequestException(`Ngày lắp ráp '${day}' không hợp lệ`);
    const today = vnDayKey(new Date());
    if (day > today) throw new BadRequestException('Ngày lắp ráp không được sau hôm nay');
    const todayStart = vnDayStart(today)!;
    if (todayStart.getTime() - start.getTime() > 7 * DAY_MS) {
      throw new BadRequestException('Chỉ báo bù lắp ráp trong 7 ngày gần nhất');
    }
    if (day === today) return null;
    // Giữa ngày VN để mọi phép đổi múi giờ vẫn rơi đúng ngày.
    return new Date(start.getTime() + 12 * 3_600_000);
  }

  private async assertKeeper(
    actor: FgKeeperActor,
    item: { warehouseCode: string | null },
    action: string,
  ): Promise<void> {
    if (isFinishedGoodsKeeper(actor, item)) return;
    const wh = item.warehouseCode
      ? await this.prisma.warehouse.findUnique({
          where: { code: item.warehouseCode },
          select: { name: true },
        })
      : null;
    assertFinishedGoodsKeeper(actor, item, wh?.name ?? null, action);
  }

  private async findItemOrThrow(piId: string, itemId: string) {
    const item = await this.prisma.productionInvoiceItem.findFirst({
      where: { id: parseBigIntId(itemId), productionInvoiceId: parseBigIntId(piId) },
      select: {
        id: true,
        productionInvoiceId: true,
        warehouseCode: true,
        mfgProduct: { select: { factoryCode: true } },
        productionOrder: { select: { id: true, quantity: true, bomRevisionId: true } },
      },
    });
    if (!item) throw new NotFoundException(`Không tìm thấy dòng ${itemId} của lệnh ${piId}`);
    return item;
  }
}
