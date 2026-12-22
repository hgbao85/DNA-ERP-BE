import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  CancelledGoodsKind,
  CancelledGoodsReceiveStatus,
  CancelledGoodsTransfer,
  ProductionOrderStatus,
} from '../../../generated/prisma/client';
import { lockBusinessKey } from '../../../common/utils/advisory-lock.util';
import { loadLenhDisplayCodes } from '../../../common/utils/lenh-code.util';
import { parseBigIntId } from '../../../common/utils/parse-bigint-id.util';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../../prisma/prisma.service';
import { RealtimeService } from '../../../realtime/realtime.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { nextTransferCode } from '../../warehouse-transfers/transfer-code.util';
import { PackedTransferDto, ReceivePackedTransferDto } from './order-cancellation.dto';

/**
 * Phiếu chuyển hàng ĐÃ ĐÓNG GÓI giữa 2 kho thành phẩm (22/12/2026, nối câu 4 quản lý chốt 21/12). Phát sinh khi KHSX chuyển hàng của
 * SKU đã huỷ sang dòng SKU ở kho thành phẩm khác. Phiếu là 1 dòng CancelledGoodsTransfer PACKED có `slipCode`:
 *  - lập phiếu: kho giao trừ ngay (qty = số gửi), dòng nhận CHƯA được cộng, chỉ giữ chỗ;
 *  - kho nhận đếm + ảnh phiếu ký: qty = số thực nhận, lúc này mới ghi đóng gói cho dòng nhận; phần thiếu về lại kho giao;
 *  - không nhận bộ nào / KHSX huỷ: qty = 0, trạng thái CANCELLED - giữ dòng để số phiếu không bị dùng lại.
 */
@Injectable()
export class PackedTransferService {
  private readonly logger = new Logger(PackedTransferService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly realtime: RealtimeService,
    private readonly notifications: NotificationsService,
  ) {}

  async nextSlipCode(tx: PrismaTx, fromWarehouseCode: string): Promise<string> {
    const wh = await tx.warehouse.findUnique({ where: { code: fromWarehouseCode } });
    if (!wh) throw new NotFoundException(`Không tìm thấy kho ${fromWarehouseCode}`);
    return nextTransferCode(tx, wh);
  }

  /** Phiếu đang chờ nhận. Thủ kho thấy phiếu kho mình giao hoặc nhận; phạm vi null (Admin / Giám đốc) thấy hết. */
  async listPending(warehouseScope: string | null): Promise<PackedTransferDto[]> {
    const rows = await this.prisma.cancelledGoodsTransfer.findMany({
      where: {
        kind: CancelledGoodsKind.PACKED,
        receiveStatus: CancelledGoodsReceiveStatus.PENDING,
        ...(warehouseScope
          ? { OR: [{ toWarehouseCode: warehouseScope }, { fromWarehouseCode: warehouseScope }] }
          : {}),
      },
      orderBy: { id: 'asc' },
      take: 200,
    });
    return this.toDtos(rows);
  }

  async findOne(transferId: string): Promise<PackedTransferDto> {
    const row = await this.prisma.cancelledGoodsTransfer.findUnique({
      where: { id: parseBigIntId(transferId) },
    });
    if (!row || row.kind !== CancelledGoodsKind.PACKED || !row.slipCode) {
      throw new NotFoundException(`Không tìm thấy phiếu chuyển ${transferId}`);
    }
    return (await this.toDtos([row]))[0];
  }

  async receive(
    actorId: string,
    transferId: string,
    dto: ReceivePackedTransferDto,
    warehouseScope: string | null,
  ): Promise<PackedTransferDto[]> {
    const id = parseBigIntId(transferId);
    const got = dto.receivedQty;
    const urls = dto.signedSlipUrls.map((u) => u.trim()).filter(Boolean);
    const reason = dto.reason?.trim() || null;
    if (got > 0 && urls.length === 0) {
      throw new BadRequestException('Phải tải lên ít nhất 1 ảnh phiếu chuyển đã ký');
    }
    const row = await this.prisma.$transaction(async (tx) => {
      const r = await this.lockPending(tx, id);
      if (warehouseScope && warehouseScope !== r.toWarehouseCode) {
        throw new ForbiddenException('Bạn chỉ xác nhận được hàng chuyển về kho mình phụ trách');
      }
      if (got > r.qty) {
        throw new BadRequestException(
          `Số thực nhận (${got}) không được vượt số trên phiếu (${r.qty})`,
        );
      }
      if (got < r.qty && !reason) {
        throw new BadRequestException('Nhận ít hơn số trên phiếu thì phải ghi lý do');
      }
      if (got > 0) {
        const order = await tx.productionOrder.findFirst({
          where: { productionInvoiceItemId: r.targetItemId },
          select: { quantity: true, status: true },
        });
        const packed = await tx.packagingRecord.aggregate({
          where: { productionInvoiceItemId: r.targetItemId },
          _sum: { boxesPacked: true },
        });
        const soFar = packed._sum.boxesPacked ?? 0;
        // Lệnh nhận đã huỷ: hàng nhận về thành hàng của SKU đã huỷ ở kho này (KHSX chuyển tiếp được) nên không so số lượng lệnh.
        if (
          order &&
          order.status !== ProductionOrderStatus.CANCELLED &&
          soFar + got > order.quantity
        ) {
          throw new ConflictException(
            `Lệnh nhận cần ${order.quantity} bộ, đã đóng ${soFar} - chỉ nhận thêm được ${Math.max(0, order.quantity - soFar)} bộ`,
          );
        }
        await tx.packagingRecord.create({
          data: {
            productionInvoiceItemId: r.targetItemId,
            boxesPacked: got,
            note: `Nhận từ kho khác theo phiếu ${r.slipCode} (hàng của SKU đã huỷ)`,
            packedById: actorId,
            transferId: id,
          },
        });
      }
      await tx.cancelledGoodsTransfer.update({
        where: { id },
        data: {
          qty: got,
          receiveStatus:
            got > 0 ? CancelledGoodsReceiveStatus.RECEIVED : CancelledGoodsReceiveStatus.CANCELLED,
          receivedById: actorId,
          receivedAt: new Date(),
          signedSlipUrls: urls,
          closeReason: got < r.qty ? reason : null,
        },
      });
      return r;
    });
    await this.closeNotice(id);
    if (got < row.qty) await this.notifyShort(actorId, row, got, reason ?? '');
    await this.publish(row, actorId);
    return this.listPending(warehouseScope);
  }

  /** KHSX huỷ phiếu chưa nhận. */
  async cancel(actorId: string, transferId: string, reason: string): Promise<PackedTransferDto> {
    const id = parseBigIntId(transferId);
    const text = reason.trim();
    if (!text) throw new BadRequestException('Phải ghi lý do huỷ phiếu');
    const row = await this.prisma.$transaction(async (tx) => {
      const r = await this.lockPending(tx, id);
      await tx.cancelledGoodsTransfer.update({
        where: { id },
        data: { qty: 0, receiveStatus: CancelledGoodsReceiveStatus.CANCELLED, closeReason: text },
      });
      return r;
    });
    await this.closeNotice(id);
    await this.publish(row, actorId);
    return this.findOne(transferId);
  }

  async notifyCreated(actorId: string, id: bigint): Promise<void> {
    try {
      const t = await this.findOne(id.toString());
      await this.notifications.emit('PACKED_TRANSFER_CREATED', {
        entityId: t.id,
        actorId,
        params: {
          slipCode: t.slipCode,
          factoryCode: t.factoryCode,
          qty: t.sentQty,
          targetLenhCode: t.targetLenhCode,
          fromWarehouseName: t.fromWarehouseName,
          toWarehouseName: t.toWarehouseName,
          fromWarehouseCode: t.fromWarehouseCode,
          toWarehouseCode: t.toWarehouseCode,
        },
      });
    } catch (e) {
      this.logger.error(`Không báo được phiếu chuyển ${id}: ${(e as Error).message}`);
    }
  }

  /**
   * Khoá nguồn rồi khoá đích (cùng thứ tự với CancelledGoodsService.transfer và tổ đóng gói) rồi đọc lại phiếu: nhận / huỷ / chuyển
   * thêm cùng lúc không tính 2 lần.
   */
  private async lockPending(tx: PrismaTx, id: bigint): Promise<CancelledGoodsTransfer> {
    const notFound = () => new NotFoundException(`Không tìm thấy phiếu chuyển ${id}`);
    const head = await tx.cancelledGoodsTransfer.findUnique({ where: { id } });
    if (!head || head.kind !== CancelledGoodsKind.PACKED || !head.slipCode) throw notFound();
    await lockBusinessKey(tx, `cancelled-goods:${head.sourceItemId}`);
    await lockBusinessKey(tx, `packaging:${head.targetItemId}`);
    const row = await tx.cancelledGoodsTransfer.findUnique({ where: { id } });
    if (!row) throw notFound();
    if (row.receiveStatus !== CancelledGoodsReceiveStatus.PENDING) {
      throw new ConflictException(
        `Phiếu ${row.slipCode} ${row.receiveStatus === CancelledGoodsReceiveStatus.RECEIVED ? 'đã nhận' : 'đã huỷ'} rồi`,
      );
    }
    return row;
  }

  private async closeNotice(id: bigint): Promise<void> {
    try {
      await this.notifications.resolve({
        entityType: 'CANCELLED_GOODS_TRANSFER',
        entityId: id.toString(),
        types: ['PACKED_TRANSFER_CREATED'],
      });
    } catch (e) {
      this.logger.error(`Không đóng được thông báo phiếu chuyển ${id}: ${(e as Error).message}`);
    }
  }

  private async notifyShort(
    actorId: string,
    row: CancelledGoodsTransfer,
    receivedQty: number,
    reason: string,
  ): Promise<void> {
    try {
      const t = await this.findOne(row.id.toString());
      await this.notifications.emit('PACKED_TRANSFER_SHORT', {
        entityId: t.id,
        actorId,
        params: {
          slipCode: t.slipCode,
          factoryCode: t.factoryCode,
          qty: row.qty,
          targetLenhCode: t.targetLenhCode,
          fromWarehouseName: t.fromWarehouseName,
          toWarehouseName: t.toWarehouseName,
          receivedQty,
          reason,
          createdById: row.createdById,
        },
      });
    } catch (e) {
      this.logger.error(`Không báo được phiếu nhận thiếu ${row.id}: ${(e as Error).message}`);
    }
  }

  private async publish(row: CancelledGoodsTransfer, actorId: string): Promise<void> {
    const order = await this.prisma.productionOrder.findFirst({
      where: { productionInvoiceItemId: row.targetItemId },
      select: { id: true },
    });
    if (!order) return;
    this.realtime.publishEntityChanged({
      entity: 'PRODUCTION_ORDER',
      entityId: order.id,
      action: 'UPDATED',
      actorId,
    });
  }

  private async toDtos(rows: CancelledGoodsTransfer[]): Promise<PackedTransferDto[]> {
    if (rows.length === 0) return [];
    const codes = [...new Set(rows.flatMap((r) => [r.fromWarehouseCode, r.toWarehouseCode]))];
    const [items, warehouses, users] = await Promise.all([
      this.prisma.productionInvoiceItem.findMany({
        where: { id: { in: [...new Set(rows.flatMap((r) => [r.targetItemId, r.sourceItemId]))] } },
        select: {
          id: true,
          productionInvoiceId: true,
          lsxCode: true,
          mfgProduct: { select: { factoryCode: true, name: true } },
          wireMaterial: { select: { name: true } },
          cushionMaterial: { select: { name: true } },
          productionOrder: { select: { status: true } },
        },
      }),
      this.prisma.warehouse.findMany({
        where: { code: { in: codes.filter((c): c is string => !!c) } },
        select: { code: true, name: true },
      }),
      this.prisma.user.findMany({
        where: { id: { in: [...new Set(rows.map((r) => r.createdById))] } },
        select: { id: true, firstName: true, lastName: true, username: true },
      }),
    ]);
    const itemById = new Map(items.map((i) => [i.id.toString(), i]));
    const whName = new Map(warehouses.map((w) => [w.code, w.name]));
    const userName = new Map(
      users.map((u) => [
        u.id,
        [u.lastName, u.firstName].filter(Boolean).join(' ') || (u.username ?? ''),
      ]),
    );
    const lenh = await loadLenhDisplayCodes(this.prisma, [
      ...new Set(items.map((i) => i.productionInvoiceId).filter((x): x is bigint => x != null)),
    ]);
    const lenhOf = (id: bigint) => {
      const it = itemById.get(id.toString());
      return (
        it?.lsxCode ??
        (it?.productionInvoiceId != null ? lenh.get(it.productionInvoiceId.toString()) : null) ??
        `#${id}`
      );
    };
    return rows.map((r) => {
      const src = itemById.get(r.sourceItemId.toString());
      const from = r.fromWarehouseCode ?? '';
      const to = r.toWarehouseCode ?? '';
      return {
        id: r.id.toString(),
        slipCode: r.slipCode ?? '',
        status: r.receiveStatus ?? CancelledGoodsReceiveStatus.RECEIVED,
        sentQty: r.sentQty ?? r.qty,
        qty: r.qty,
        factoryCode: src?.mfgProduct.factoryCode ?? '',
        productName: src?.mfgProduct.name ?? '',
        wireName: src?.wireMaterial?.name ?? null,
        cushionName: src?.cushionMaterial?.name ?? null,
        sourceLenhCode: lenhOf(r.sourceItemId),
        targetLenhCode: lenhOf(r.targetItemId),
        fromWarehouseCode: from,
        fromWarehouseName: whName.get(from) ?? from,
        toWarehouseCode: to,
        toWarehouseName: whName.get(to) ?? to,
        note: r.note,
        createdByName: userName.get(r.createdById) ?? '',
        createdAt: r.createdAt.toISOString(),
        targetCancelled:
          itemById.get(r.targetItemId.toString())?.productionOrder?.status ===
          ProductionOrderStatus.CANCELLED,
      };
    });
  }
}
