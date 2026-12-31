import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { warehouseNameOf } from '../../common/utils/warehouse-label.util';
import { ClsService } from 'nestjs-cls';
import { AuditAction, BookingStatus } from '../../generated/prisma/client';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import { auditEvent } from '../../common/utils/audit-event.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { allocateSlipCode } from '../issue-slips/slip-code.util';
import { NotificationsService } from '../notifications/notifications.service';
import { assertShipMatchesContainers } from '../vi-tri-kho/booking-ship-guard';
import { loadReadyStock } from './booking-ready.util';
import { BookingsService } from './bookings.service';
import { BookingResponseDto } from './dto/booking-response.dto';
import { ShipBookingDto } from './dto/ship-booking.dto';
import { ShippedBookingDto } from './dto/shipped-booking.dto';

const SHIP_SLIP_KIND = 'XK';
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const ddmmyyyy = (d: Date | string | null | undefined): string => {
  if (!d) return '-';
  const x =
    typeof d === 'string'
      ? new Date(`${d.slice(0, 10)}T00:00:00Z`)
      : new Date(d.getTime() + VN_OFFSET_MS);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(x.getUTCDate())}/${p(x.getUTCMonth() + 1)}/${x.getUTCFullYear()}`;
};

/**
 * Người B – Đợt 10b (YC5 5.5–5.8): kho thành phẩm xuất hàng theo booking. Booking Sales đã xác nhận (CONFIRMED) gom về 1 kho thành
 * phẩm (`Booking.warehouseCode`); thủ kho kho đó in phiếu xuất XK, người nhận ký, tải ảnh, nhập số THỰC XUẤT từng dòng rồi xác
 * nhận -> cộng "đã xuất" cho dòng booking + dòng đơn hàng (SalesOrderItem.shippedQty - nguồn `orderShippedQtyOf`), booking SHIPPED.
 *
 * - Không xuất vượt số còn của dòng booking, cũng không vượt "hàng sẵn" (đã đóng gói − đã xuất của dòng lệnh, 5.8 - xem
 *   booking-ready.util.ts).
 * - Thực xuất ít hơn số đã xếp: booking vẫn đóng, phần chưa xuất quay về "còn lại" của đơn (booking SHIPPED không còn giữ chỗ).
 * - Tồn thành phẩm không có sổ kho riêng: "tồn" = đã đóng gói − đã xuất, nên cộng đã xuất CHÍNH LÀ trừ tồn.
 * - Thay nút "Xuất giao" cũ (5.7) - route ship từng dòng đơn đã gỡ.
 */
@Injectable()
export class BookingShipmentsService {
  private readonly logger = new Logger(BookingShipmentsService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly bookings: BookingsService,
    private readonly notifications: NotificationsService,
    private readonly realtime: RealtimeService,
    private readonly cls: ClsService<AppClsStore>,
  ) {}

  /** Booking đã xác nhận cần đóng cont ở kho của thủ kho (tổng kho: mọi kho). */
  async listToShip(scope: string | null): Promise<BookingResponseDto[]> {
    const rows = await this.bookings.findAll({ status: BookingStatus.CONFIRMED });
    return scope ? rows.filter((b) => b.warehouseCode === scope) : rows;
  }

  /**
   * V15 (đợt 2 E2E 05/12): phiếu booking đã xuất gần đây - cho "Phiếu đã xuất gần đây". Thủ kho chỉ thấy booking của kho mình
   * (scope null = mọi kho); chỉ booking SHIPPED có số phiếu, mới xuất trước. `totalQty` = tổng số bộ THỰC XUẤT của các dòng.
   */
  async listShipped(scope: string | null, limit = 20): Promise<ShippedBookingDto[]> {
    const rows = await this.prisma.booking.findMany({
      where: {
        status: BookingStatus.SHIPPED,
        shipSlipCode: { not: null },
        ...(scope ? { warehouseCode: scope } : {}),
      },
      orderBy: { shippedAt: 'desc' },
      take: limit,
      select: {
        id: true,
        bookingNo: true,
        warehouseCode: true,
        shipSlipCode: true,
        shipSlipUrls: true,
        shippedAt: true,
        shippedById: true,
        customer: { select: { name: true } },
        lines: { select: { shippedQty: true } },
      },
    });
    const userIds = [...new Set(rows.map((r) => r.shippedById).filter((x): x is string => !!x))];
    const users =
      userIds.length > 0
        ? await this.prisma.user.findMany({
            where: { id: { in: userIds } },
            select: { id: true, firstName: true, lastName: true, username: true },
          })
        : [];
    const nameById = new Map(
      users.map((u) => [u.id, `${u.lastName} ${u.firstName}`.trim() || u.username]),
    );
    return rows.map((r) => ({
      id: r.id.toString(),
      bookingNo: r.bookingNo,
      customerName: r.customer.name,
      warehouseCode: r.warehouseCode,
      shipSlipCode: r.shipSlipCode ?? '',
      shipSlipUrls: r.shipSlipUrls,
      shippedAt: (r.shippedAt ?? new Date(0)).toISOString(),
      shippedByName: r.shippedById ? (nameById.get(r.shippedById) ?? null) : null,
      totalQty: r.lines.reduce((s, l) => s + l.shippedQty, 0),
    }));
  }

  /** Giữ số phiếu XK để in trước khi xác nhận (in lại giữ số cũ). Cùng bộ đếm XK với phiếu xuất vật tư. */
  async reserveSlipCode(userId: string, reuse?: string): Promise<{ code: string }> {
    if (reuse) {
      const old = await this.prisma.reservedSlipCode.findUnique({ where: { code: reuse } });
      if (old && old.kind === SHIP_SLIP_KIND && !old.usedAt && old.createdById === userId) {
        return { code: old.code };
      }
    }
    const code = await this.prisma.$transaction(async (tx) => {
      const c = await allocateSlipCode(tx, SHIP_SLIP_KIND);
      await tx.reservedSlipCode.create({
        data: { code: c, kind: SHIP_SLIP_KIND, createdById: userId },
      });
      return c;
    });
    return { code };
  }

  async ship(
    idRaw: string,
    dto: ShipBookingDto,
    userId: string,
    scope: string | null,
    idempotencyKey: string,
  ): Promise<BookingResponseDto> {
    const id = parseBigIntId(idRaw);
    const done = await this.prisma.booking.findUnique({ where: { shipKey: idempotencyKey } });
    if (done) return this.bookings.findOne(done.id.toString());

    const urls = dto.signedSlipUrls.map((u) => u.trim()).filter(Boolean);
    if (urls.length === 0) {
      throw new BadRequestException('Tải ảnh phiếu xuất đã ký trước khi xác nhận xuất');
    }

    const result = await this.prisma.$transaction(
      async (tx) => {
        await lockBusinessKey(tx, `booking:${id.toString()}`);
        const booking = await tx.booking.findUnique({
          where: { id },
          include: {
            customer: { select: { name: true } },
            lines: {
              include: {
                productionInvoiceItem: {
                  select: {
                    lsxCode: true,
                    productionInvoice: { select: { code: true } },
                    mfgProduct: { select: { factoryCode: true } },
                  },
                },
              },
            },
          },
        });
        if (!booking) throw new NotFoundException(`Không tìm thấy booking ${idRaw}`);
        if (booking.status === BookingStatus.SHIPPED) {
          throw new ConflictException(`Booking ${booking.bookingNo} đã xác nhận xuất rồi`);
        }
        if (booking.status !== BookingStatus.CONFIRMED) {
          throw new ConflictException(
            `Booking ${booking.bookingNo} chưa được Sales xác nhận (hoặc đã huỷ) - chưa xuất được`,
          );
        }
        if (!booking.warehouseCode) {
          throw new BadRequestException(
            `Booking ${booking.bookingNo} chưa có kho thành phẩm gom hàng`,
          );
        }
        if (scope && scope !== booking.warehouseCode) {
          throw new ForbiddenException(
            `Booking ${booking.bookingNo} gom hàng ở kho '${await warehouseNameOf(tx, booking.warehouseCode)}', bạn phụ trách kho '${await warehouseNameOf(tx, scope)}'`,
          );
        }

        const want = new Map<string, number>();
        for (const l of dto.lines) {
          if (!booking.lines.some((x) => x.id.toString() === l.lineId)) {
            throw new BadRequestException(
              `Dòng ${l.lineId} không thuộc booking ${booking.bookingNo}`,
            );
          }
          want.set(l.lineId, (want.get(l.lineId) ?? 0) + l.qty);
        }
        // Vị trí kho (25/11/2026, VI_TRI_KHO_ENABLED): mọi cont đã đóng + số thực xuất = hàng đã đóng cont. Tắt: bỏ qua.
        await assertShipMatchesContainers(tx, booking, want);
        const plan = booking.lines
          .map((l) => ({ line: l, qty: want.get(l.id.toString()) ?? 0 }))
          .filter((x) => x.qty > 0);
        if (plan.length === 0) throw new BadRequestException('Nhập số thực xuất ít nhất 1 dòng');

        // Khoá dòng đơn theo thứ tự id (2 booking cùng dòng đơn xuất gần nhau không khoá chéo) rồi kiểm "hàng sẵn".
        const soiIds = [...new Set(plan.map((x) => x.line.salesOrderItemId))].sort((a, b) =>
          a < b ? -1 : a > b ? 1 : 0,
        );
        const soiRows = await tx.$queryRaw<{ id: bigint; totalQty: number; shippedQty: number }[]>`
          SELECT "id", "totalQty", "shippedQty" FROM "sales_order_items"
          WHERE "id" = ANY(${soiIds}::bigint[]) ORDER BY "id" FOR UPDATE`;
        const stock = await loadReadyStock(
          tx,
          plan.map((x) => ({
            itemId: x.line.productionInvoiceItemId,
            salesOrderItemId: x.line.salesOrderItemId,
          })),
          new Map(soiRows.map((r) => [r.id.toString(), Number(r.shippedQty)])),
        );
        const shipBySoi = new Map<string, number>();
        for (const { line, qty } of plan) {
          const pii = line.productionInvoiceItem;
          const lenh = pii.lsxCode ?? pii.productionInvoice?.code;
          // Một booking có thể có 2 dòng cùng SKU khác lệnh nên câu lỗi phải ghi cả lệnh.
          const label = `SKU ${pii.mfgProduct.factoryCode}${lenh ? ` (lệnh ${lenh})` : ''}`;
          const remain = line.qty - line.shippedQty;
          if (qty > remain) {
            throw new BadRequestException(
              `${label}: xuất ${qty} bộ vượt số còn của booking (${remain} bộ)`,
            );
          }
          const soiKey = line.salesOrderItemId.toString();
          // Mỗi dòng lệnh chỉ có 1 dòng trong booking nên so thẳng, không phải cộng dồn.
          const ready = stock.readyOf(line.productionInvoiceItemId);
          if (qty > ready) {
            throw new ConflictException(
              `${label}: chỉ còn ${ready} bộ đã đóng gói chưa xuất - không xuất được ${qty} bộ`,
            );
          }
          shipBySoi.set(soiKey, (shipBySoi.get(soiKey) ?? 0) + qty);
        }

        // KH2 19/11: chỉ người đã in (giữ số) mới dùng được số đó - như phiếu nhập NK (L2 14/11). Trước đây thủ kho khác dùng
        // được số người kia đã in, lệch dấu vết ai in / ai xuất.
        const slip = await tx.reservedSlipCode.updateMany({
          where: { code: dto.slipCode, kind: SHIP_SLIP_KIND, usedAt: null, createdById: userId },
          data: { usedAt: new Date() },
        });
        if (slip.count !== 1) {
          const held = await tx.reservedSlipCode.findUnique({
            where: { code: dto.slipCode },
            select: { kind: true, usedAt: true, createdById: true },
          });
          throw new BadRequestException(
            held && held.kind === SHIP_SLIP_KIND && !held.usedAt && held.createdById !== userId
              ? `Số phiếu ${dto.slipCode} do người khác in - bấm "In phiếu xuất" để lấy số của mình`
              : `Số phiếu ${dto.slipCode} không hợp lệ hoặc đã dùng - bấm "In phiếu xuất" để lấy số`,
          );
        }

        for (const { line, qty } of plan) {
          await tx.bookingLine.update({
            where: { id: line.id },
            data: { shippedQty: { increment: qty } },
          });
        }
        for (const [soiKey, qty] of shipBySoi) {
          const n = await tx.$executeRaw`
            UPDATE "sales_order_items" SET "shippedQty" = "shippedQty" + ${qty}
            WHERE "id" = ${BigInt(soiKey)} AND "shippedQty" + ${qty} <= "totalQty"`;
          if (n !== 1) {
            throw new ConflictException(`Dòng đơn ${soiKey}: xuất vượt số lượng đơn hàng`);
          }
        }
        await tx.booking.update({
          where: { id },
          data: {
            status: BookingStatus.SHIPPED,
            shippedAt: new Date(),
            shippedById: userId,
            shipSlipCode: dto.slipCode,
            shipSlipUrls: urls,
            shipKey: idempotencyKey,
          },
        });

        const soiOrders = await tx.salesOrderItem.findMany({
          where: { id: { in: soiIds } },
          select: { salesOrderId: true },
        });
        return {
          booking,
          shippedQty: plan.reduce((s, x) => s + x.qty, 0),
          bookedQty: booking.lines.reduce((s, l) => s + (l.qty - l.shippedQty), 0),
          lines: plan.map((x) => ({ lineId: x.line.id.toString(), qty: x.qty })),
          salesOrderIds: [...new Set(soiOrders.map((s) => s.salesOrderId.toString()))],
        };
      },
      { timeout: 30_000 },
    );

    await auditEvent(this.prisma, this.cls, this.logger, {
      action: AuditAction.UPDATE,
      tableName: 'bookings',
      recordId: id,
      oldValue: { status: BookingStatus.CONFIRMED },
      newValue: {
        status: BookingStatus.SHIPPED,
        shipSlipCode: dto.slipCode,
        lines: result.lines,
      },
    });
    await this.afterShip(id, result, userId);
    return this.bookings.findOne(id.toString());
  }

  /** Báo Sales, đóng việc chờ của kho, làm mới màn đơn hàng. Lỗi chỉ ghi log (đã commit). */
  private async afterShip(
    id: bigint,
    r: {
      booking: { bookingNo: string; createdById: string; customer: { name: string } };
      shippedQty: number;
      bookedQty: number;
      salesOrderIds: string[];
    },
    userId: string,
  ): Promise<void> {
    try {
      await this.notifications.resolve({
        entityType: 'BOOKING',
        entityId: id.toString(),
        types: ['BOOKING_TO_SHIP', 'BOOKING_SHORT'],
      });
      await this.notifications.emit('BOOKING_SHIPPED', {
        entityId: id.toString(),
        actorId: userId,
        params: {
          bookingId: id.toString(),
          bookingNo: r.booking.bookingNo,
          customerName: r.booking.customer.name,
          shippedQty: r.shippedQty,
          bookedQty: r.bookedQty,
          createdById: r.booking.createdById,
        },
      });
    } catch (e) {
      this.logger.error(`Thông báo xuất booking ${id} lỗi: ${(e as Error).message}`);
    }
    for (const soId of r.salesOrderIds) {
      this.realtime.publishEntityChanged({
        entity: 'SALES_ORDER',
        entityId: soId,
        action: 'UPDATED',
        actorId: userId,
      });
    }
  }

  /** Booking huỷ -> đóng việc chờ đóng cont của kho. */
  async onCancelled(id: bigint): Promise<void> {
    try {
      await this.notifications.resolve({
        entityType: 'BOOKING',
        entityId: id.toString(),
        types: ['BOOKING_TO_SHIP'],
      });
    } catch (e) {
      this.logger.error(`Đóng thông báo booking huỷ ${id} lỗi: ${(e as Error).message}`);
    }
  }

  /** Gọi sau khi Sales xác nhận booking (BookingsService.confirm) - báo thủ kho thành phẩm của kho gom hàng. */
  async notifyToShip(id: bigint): Promise<void> {
    try {
      const b = await this.prisma.booking.findUnique({
        where: { id },
        include: { customer: { select: { name: true } }, lines: { select: { qty: true } } },
      });
      if (!b?.warehouseCode) return;
      await this.notifications.emit('BOOKING_TO_SHIP', {
        entityId: id.toString(),
        dedupeKey: `BOOKING_TO_SHIP:${id}`,
        params: {
          bookingId: id.toString(),
          bookingNo: b.bookingNo,
          customerName: b.customer.name,
          warehouseCode: b.warehouseCode,
          totalQty: b.lines.reduce((s, l) => s + l.qty, 0),
          pickupDate: ddmmyyyy(b.pickupDate ? b.pickupDate.toISOString() : null),
          cutOff: ddmmyyyy(b.cutOffAt),
        },
      });
    } catch (e) {
      this.logger.error(`Thông báo booking cần xuất ${id} lỗi: ${(e as Error).message}`);
    }
  }
}
