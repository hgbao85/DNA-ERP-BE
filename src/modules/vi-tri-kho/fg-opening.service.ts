import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { LocationMovementKind, ProductionOrderStatus } from '../../generated/prisma/client';
import { DEFAULT_ROLES } from '../../common/constants/roles.constant';
import type { AuthenticatedUser } from '../../common/interfaces/jwt-payload.interface';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { PRISMA_SERVICE, PrismaServiceType, type PrismaTx } from '../../prisma/prisma.service';
import { packagingLockKey } from '../ck-dg-qr/ck-dg-caps.util';
import { NotificationsService } from '../notifications/notifications.service';
import {
  addLocationStock,
  isUniqueViolationAny,
  lockTriplesAndLocations,
  takeLocationStock,
} from './location-stock.tx';
import { VI_TRI_KHO_DISABLED_MESSAGE, isViTriKhoEnabled } from './vi-tri-kho.config';
import {
  labelOf,
  loadItemOrThrow,
  loadItems,
  resolveFgWarehouse,
  resolveLocationByToken,
  tripleOf,
  type ItemRow,
  type LocationRow,
} from './vi-tri-kho.read';
import { ViTriKhoService } from './vi-tri-kho.service';
import { tripleText } from './vi-tri-kho.util';
import {
  canAssignForCustomer,
  mergeParts,
  roomOf,
  roomProblem,
  splitIntoLocation,
} from './fg-opening.util';
import type {
  AssignUnassignedDto,
  MoveUnassignedDto,
  OpeningCountDto,
  OpeningLookupQueryDto,
} from './dto/fg-opening.dto';

/** Thông báo "chưa rõ PO" theo (ô, SKU) - gán hết thì tự đóng. */
const unassignedEntityId = (locationId: bigint, mfgProductId: bigint): string =>
  `${locationId}:${mfgProductId}`;

const unassignedLockKey = (locationId: bigint, mfgProductId: bigint): string =>
  `fg-unassigned:${locationId}:${mfgProductId}`;

type Person = { firstName: string; lastName: string; username: string } | null;
const nameOf = (u: Person): string | null =>
  u ? `${u.lastName} ${u.firstName}`.trim() || u.username : null;
const PERSON = { select: { firstName: true, lastName: true, username: true } } as const;

const asc = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Đếm đầu kỳ kho Thành phẩm + hàng "chưa rõ PO" (lượt 6c, 02/12/2026 - Nhân 30/11 C17a, câu 10b; 02/12 câu 1-5). Công tắc chung
 * VI_TRI_KHO_ENABLED.
 *  - Thủ kho đếm (ô, SKU, số bộ): biết lệnh -> vào thẳng tồn ô (phần vượt số "đã đóng gói chưa cất ô" ghi "đóng gói đầu kỳ");
 *    không biết -> "chưa rõ PO" (FgUnassignedStock), báo Sales ngay (câu 4a). Nhập nhiều lần, "Chốt đầu kỳ" thì khoá kho.
 *  - Sales gán hàng "chưa rõ PO" của 1 ô cho 1 / nhiều PO cùng SKU (câu 2b), chỉ Sales phụ trách khách (câu 3b, khách chưa khai
 *    = mọi Sales). Chưa gán thì không load cont được (câu 1a - tồn ô của booking chỉ là tồn đã có lệnh).
 *  - Sửa gán nhầm: hàng còn ở ô (chưa load cont) thì trả về "chưa rõ PO" (câu 5b).
 */
@Injectable()
export class FgOpeningService {
  private readonly logger = new Logger(FgOpeningService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly viTriKho: ViTriKhoService,
    private readonly notifications: NotificationsService,
  ) {}

  private assertEnabled(): void {
    if (!isViTriKhoEnabled()) throw new BadRequestException(VI_TRI_KHO_DISABLED_MESSAGE);
  }

  // ─── Thủ kho: đếm đầu kỳ ─────────────────────────────────────────────────────────────────

  async overview(scope: string | null, warehouseCode?: string) {
    if (!isViTriKhoEnabled()) return { enabled: false as const };
    const wh = await resolveFgWarehouse(this.prisma, scope, warehouseCode);
    const [count, lines, unassigned] = await Promise.all([
      this.prisma.fgOpeningCount.findUnique({
        where: { warehouseId: wh.id },
        select: { closedAt: true, closedBy: PERSON },
      }),
      this.prisma.fgOpeningLine.findMany({
        where: { warehouseId: wh.id },
        orderBy: { id: 'desc' },
        take: 300,
        select: {
          id: true,
          qty: true,
          createdAt: true,
          productionInvoiceItemId: true,
          location: { select: { code: true } },
          mfgProduct: { select: { factoryCode: true, name: true } },
          packagingRecord: { select: { boxesPacked: true } },
          countedBy: PERSON,
        },
      }),
      this.unassignedRows({ location: { warehouseId: wh.id } }),
    ]);
    const items = await loadItems(
      this.prisma,
      lines.flatMap((l) => (l.productionInvoiceItemId ? [l.productionInvoiceItemId] : [])),
    );
    return {
      enabled: true as const,
      warehouse: { id: wh.id.toString(), code: wh.code, name: wh.name },
      closedAt: count?.closedAt?.toISOString() ?? null,
      closedByName: nameOf(count?.closedBy ?? null),
      lines: lines.map((l) => {
        const it = l.productionInvoiceItemId
          ? items.get(l.productionInvoiceItemId.toString())
          : undefined;
        return {
          id: l.id.toString(),
          locationCode: l.location.code,
          sku: l.mfgProduct.factoryCode,
          productName: l.mfgProduct.name,
          qty: l.qty,
          lenhCode: it ? labelOf(it).lenhCode : null,
          poCode: it ? labelOf(it).poCode : null,
          unassigned: l.productionInvoiceItemId == null,
          openingPackedQty: l.packagingRecord?.boxesPacked ?? 0,
          countedByName: nameOf(l.countedBy),
          createdAt: l.createdAt.toISOString(),
        };
      }),
      unassigned,
    };
  }

  /** `q`: tìm SKU; `mfgProductId`: các lệnh / PO còn nhận được hàng của SKU đó (lệnh của kho đang làm lên đầu). */
  async lookup(scope: string | null, query: OpeningLookupQueryDto) {
    this.assertEnabled();
    const wh = await resolveFgWarehouse(this.prisma, scope, query.warehouseCode);
    if (query.mfgProductId) {
      const mfgProductId = parseBigIntId(query.mfgProductId);
      const rows = await this.prisma.productionInvoiceItem.findMany({
        where: {
          mfgProductId,
          cancelledAt: null,
          productionOrder: { is: { status: { not: ProductionOrderStatus.CANCELLED } } },
        },
        select: { id: true },
        orderBy: { id: 'desc' },
        take: 200,
      });
      const ids = rows.map((r) => r.id);
      const [items, flows] = await Promise.all([
        loadItems(this.prisma, ids),
        this.viTriKho.loadFlows(this.prisma, ids),
      ]);
      const out = ids
        .map((id) => items.get(id.toString()))
        .filter((it): it is ItemRow => it != null)
        .map((it) => {
          const label = labelOf(it);
          return {
            ...label,
            warehouseCode: it.warehouseCode,
            sameWarehouse: it.warehouseCode === wh.code,
            roomQty: roomOf(label.orderQty, flows.get(it.id.toString())),
          };
        })
        .filter((r) => r.roomQty > 0)
        .sort(
          (a, b) =>
            Number(b.sameWarehouse) - Number(a.sameWarehouse) ||
            a.lenhCode.localeCompare(b.lenhCode, 'en', { numeric: true }),
        );
      return { items: out };
    }
    const q = query.q?.trim() ?? '';
    if (q.length < 2) return { skus: [] };
    const skus = await this.prisma.mfgProduct.findMany({
      where: {
        OR: [
          { factoryCode: { contains: q, mode: 'insensitive' } },
          { name: { contains: q, mode: 'insensitive' } },
        ],
      },
      select: { id: true, factoryCode: true, name: true },
      orderBy: { factoryCode: 'asc' },
      take: 20,
    });
    return {
      skus: skus.map((s) => ({ id: s.id.toString(), sku: s.factoryCode, productName: s.name })),
    };
  }

  async count(dto: OpeningCountDto, user: AuthenticatedUser, idempotencyKey: string | undefined) {
    this.assertEnabled();
    if (!idempotencyKey) throw new BadRequestException('Header Idempotency-Key là bắt buộc');
    const replay = await this.prisma.fgOpeningLine.findUnique({
      where: { idempotencyKey },
      select: { id: true, countedById: true },
    });
    if (replay) {
      if (replay.countedById !== user.id) {
        throw new ConflictException('Khoá gửi lại (Idempotency-Key) đã được dùng cho lần khác');
      }
      return { replay: true, lineId: replay.id.toString() };
    }
    const loc = await resolveLocationByToken(this.prisma, dto.locationToken);
    this.assertLocationScope(loc, user.warehouseScope);
    const mfgProductId = parseBigIntId(dto.mfgProductId);
    const product = await this.prisma.mfgProduct.findUnique({
      where: { id: mfgProductId },
      select: { id: true, factoryCode: true, name: true },
    });
    if (!product) throw new NotFoundException(`Không có SKU ${dto.mfgProductId}`);
    const item = dto.itemId ? await this.loadOpenItem(parseBigIntId(dto.itemId)) : null;
    if (item && item.mfgProductId !== product.id) {
      throw new BadRequestException(
        `Lệnh ${labelOf(item).lenhCode} là SKU ${item.mfgProduct.factoryCode}, không phải ${product.factoryCode}`,
      );
    }

    try {
      const lineId = await this.prisma.$transaction(
        async (tx) => {
          await this.assertOpen(tx, loc.warehouseId);
          if (item) {
            await lockBusinessKey(tx, packagingLockKey(item.id));
            await lockTriplesAndLocations(tx, [item.id], [loc.id]);
          } else {
            await lockTriplesAndLocations(tx, [], [loc.id]);
            await lockBusinessKey(tx, unassignedLockKey(loc.id, product.id));
          }
          await this.assertLocationActive(tx, loc);
          let packagingRecordId: bigint | null = null;
          if (item) {
            packagingRecordId = await this.placeIntoItem(tx, {
              item,
              locationId: loc.id,
              qty: dto.qty,
              actorId: user.id,
              kind: LocationMovementKind.OPENING,
              note: 'Đếm đầu kỳ',
              idempotencyKey: `${idempotencyKey}:mv`,
            });
          } else {
            await this.addUnassigned(tx, loc.id, product.id, dto.qty);
          }
          const line = await tx.fgOpeningLine.create({
            data: {
              warehouseId: loc.warehouseId,
              locationId: loc.id,
              mfgProductId: product.id,
              qty: dto.qty,
              productionInvoiceItemId: item?.id ?? null,
              salesOrderItemId: item?.salesOrderItemId ?? null,
              packagingRecordId,
              countedById: user.id,
              idempotencyKey,
            },
            select: { id: true },
          });
          return line.id;
        },
        { timeout: 20_000 },
      );
      if (!item) {
        await this.notifyUnassigned({
          locationId: loc.id,
          warehouseName: loc.warehouse.name,
          locationCode: loc.code,
          mfgProductId: product.id,
          sku: product.factoryCode,
          qty: dto.qty,
          actorId: user.id,
        });
      }
      return { replay: false, lineId: lineId.toString() };
    } catch (e) {
      if (isUniqueViolationAny(e)) {
        const again = await this.prisma.fgOpeningLine.findUnique({
          where: { idempotencyKey },
          select: { id: true },
        });
        if (again) return { replay: true, lineId: again.id.toString() };
      }
      throw e;
    }
  }

  /** "Chốt đầu kỳ": khoá nhập đếm đầu kỳ của kho. Chốt rồi bấm lại không lỗi. */
  async close(scope: string | null, warehouseCode: string | undefined, user: AuthenticatedUser) {
    this.assertEnabled();
    const wh = await resolveFgWarehouse(this.prisma, scope, warehouseCode);
    await this.prisma.fgOpeningCount.upsert({
      where: { warehouseId: wh.id },
      create: { warehouseId: wh.id, closedAt: new Date(), closedById: user.id },
      update: { closedAt: new Date(), closedById: user.id },
    });
    return this.overview(scope, wh.code);
  }

  /** Admin mở lại đếm đầu kỳ (đếm sót / sai cần nhập thêm). */
  async reopen(warehouseCode: string | undefined) {
    this.assertEnabled();
    const wh = await resolveFgWarehouse(this.prisma, null, warehouseCode);
    await this.prisma.fgOpeningCount.updateMany({
      where: { warehouseId: wh.id },
      data: { closedAt: null, closedById: null },
    });
    return this.overview(null, wh.code);
  }

  // ─── Sales: hàng "chưa rõ PO" ────────────────────────────────────────────────────────────

  /** Danh sách hàng "chưa rõ PO" mọi kho + PO cùng SKU gán được + các lần gán gần đây (sửa gán được hay không). */
  async listForSales(user: AuthenticatedUser) {
    if (!isViTriKhoEnabled()) return { enabled: false as const };
    const isAdmin = user.roles.includes(DEFAULT_ROLES.ADMIN);
    const rows = await this.unassignedRows({});
    const skuIds = [...new Set(rows.map((r) => r.mfgProductId))].map((x) => BigInt(x));
    const candidates = await this.candidatePos(skuIds, user.id, isAdmin);
    const recent = await this.prisma.fgUnassignedAssignment.findMany({
      orderBy: { id: 'desc' },
      take: 100,
      select: {
        id: true,
        qty: true,
        assignedAt: true,
        revertedAt: true,
        locationId: true,
        productionInvoiceItemId: true,
        mfgProductId: true,
        salesOrderItemId: true,
        location: { select: { code: true, warehouse: { select: { name: true } } } },
        mfgProduct: { select: { factoryCode: true } },
        salesOrderItem: {
          select: {
            salesOrder: {
              select: { orderCode: true, customer: { select: { name: true, salesOwnerId: true } } },
            },
          },
        },
        assignedBy: PERSON,
        revertedBy: PERSON,
      },
    });
    const stillHere = await this.prisma.locationStock.findMany({
      where: {
        OR: recent
          .filter((a) => !a.revertedAt)
          .map((a) => ({
            locationId: a.locationId,
            productionInvoiceItemId: a.productionInvoiceItemId,
          })),
      },
      select: { locationId: true, productionInvoiceItemId: true, qty: true },
    });
    const hereQty = new Map(
      stillHere.map((s) => [`${s.locationId}:${s.productionInvoiceItemId}`, s.qty]),
    );
    // Góp ý Nhân 03/12: 2 lệnh cùng 1 PO (GG-11, GG-12 cùng US142) nhìn như nhau nếu chỉ ghi PO - kèm số lệnh.
    const items = await loadItems(
      this.prisma,
      recent.map((a) => a.productionInvoiceItemId),
    );
    return {
      enabled: true as const,
      rows: rows.map((r) => ({ ...r, candidates: candidates.get(r.mfgProductId) ?? [] })),
      recent: recent.map((a) => {
        const so = a.salesOrderItem.salesOrder;
        const canEdit = canAssignForCustomer({
          userId: user.id,
          isAdmin,
          salesOwnerId: so.customer.salesOwnerId,
        });
        const inPlace = hereQty.get(`${a.locationId}:${a.productionInvoiceItemId}`) ?? 0;
        return {
          id: a.id.toString(),
          warehouseName: a.location.warehouse.name,
          locationCode: a.location.code,
          sku: a.mfgProduct.factoryCode,
          poCode: so.orderCode,
          lenhCode: (() => {
            const it = items.get(a.productionInvoiceItemId.toString());
            return it ? labelOf(it).lenhCode : null;
          })(),
          customerName: so.customer.name,
          qty: a.qty,
          assignedAt: a.assignedAt.toISOString(),
          assignedByName: nameOf(a.assignedBy),
          revertedAt: a.revertedAt?.toISOString() ?? null,
          revertedByName: nameOf(a.revertedBy),
          canRevert: !a.revertedAt && canEdit && inPlace >= a.qty,
        };
      }),
    };
  }

  async assign(
    dto: AssignUnassignedDto,
    user: AuthenticatedUser,
    idempotencyKey: string | undefined,
  ) {
    this.assertEnabled();
    if (!idempotencyKey) throw new BadRequestException('Header Idempotency-Key là bắt buộc');
    const firstKey = `${idempotencyKey}:0`;
    const done = await this.prisma.fgUnassignedAssignment.findUnique({
      where: { idempotencyKey: firstKey },
      select: { assignedById: true },
    });
    if (done) {
      if (done.assignedById !== user.id) {
        throw new ConflictException('Khoá gửi lại (Idempotency-Key) đã được dùng cho lần khác');
      }
      return { replay: true };
    }
    const isAdmin = user.roles.includes(DEFAULT_ROLES.ADMIN);
    const stock = await this.prisma.fgUnassignedStock.findUnique({
      where: { id: parseBigIntId(dto.unassignedId) },
      select: {
        id: true,
        qty: true,
        locationId: true,
        mfgProductId: true,
        mfgProduct: { select: { factoryCode: true } },
        location: { select: { code: true } },
      },
    });
    if (!stock || stock.qty <= 0) {
      throw new ConflictException('Hàng "chưa rõ PO" này đã gán hết - tải lại danh sách');
    }
    const parts = mergeParts(dto.parts);
    if (parts.length === 0) throw new BadRequestException('Nhập số bộ gán cho ít nhất 1 PO');

    // Mỗi phần: dòng đơn cùng SKU -> lệnh đang chạy của dòng đơn; kiểm Sales phụ trách khách (câu 3b).
    const plan: Array<{ item: ItemRow; qty: number; poCode: string }> = [];
    for (const p of parts) {
      const soi = await this.prisma.salesOrderItem.findUnique({
        where: { id: parseBigIntId(p.salesOrderItemId) },
        select: {
          id: true,
          mfgProductId: true,
          salesOrder: {
            select: {
              orderCode: true,
              deletedAt: true,
              customer: { select: { name: true, salesOwnerId: true } },
            },
          },
        },
      });
      if (!soi || soi.salesOrder.deletedAt)
        throw new NotFoundException('Không tìm thấy PO đã chọn');
      if (soi.mfgProductId !== stock.mfgProductId) {
        throw new BadRequestException(
          `PO ${soi.salesOrder.orderCode} không phải SKU ${stock.mfgProduct.factoryCode}`,
        );
      }
      if (
        !canAssignForCustomer({
          userId: user.id,
          isAdmin,
          salesOwnerId: soi.salesOrder.customer.salesOwnerId,
        })
      ) {
        throw new ForbiddenException(
          `Khách ${soi.salesOrder.customer.name} có Sales phụ trách khác - chỉ Sales phụ trách gán được PO ${soi.salesOrder.orderCode}`,
        );
      }
      const item = await this.itemOfSalesOrderItem(soi.id, soi.salesOrder.orderCode);
      plan.push({ item, qty: p.qty, poCode: soi.salesOrder.orderCode });
    }
    const total = plan.reduce((s, x) => s + x.qty, 0);

    try {
      await this.prisma.$transaction(
        async (tx) => {
          const itemIds = [...new Set(plan.map((x) => x.item.id))].sort(asc);
          for (const id of itemIds) await lockBusinessKey(tx, packagingLockKey(id));
          await lockTriplesAndLocations(tx, itemIds, [stock.locationId]);
          await lockBusinessKey(tx, unassignedLockKey(stock.locationId, stock.mfgProductId));
          const live = await tx.fgUnassignedStock.findUnique({
            where: { id: stock.id },
            select: { qty: true },
          });
          if (!live || live.qty < total) {
            throw new ConflictException(
              `Ô ${stock.location.code} chỉ còn ${live?.qty ?? 0} bộ ${stock.mfgProduct.factoryCode} "chưa rõ PO" - không gán ${total} bộ`,
            );
          }
          for (const [i, x] of plan.entries()) {
            const packagingRecordId = await this.placeIntoItem(tx, {
              item: x.item,
              locationId: stock.locationId,
              qty: x.qty,
              actorId: user.id,
              kind: LocationMovementKind.ASSIGN,
              note: `Sales gán hàng "chưa rõ PO" cho PO ${x.poCode}`,
              idempotencyKey: `${idempotencyKey}:${i}:mv`,
            });
            await tx.fgUnassignedAssignment.create({
              data: {
                locationId: stock.locationId,
                mfgProductId: stock.mfgProductId,
                productionInvoiceItemId: x.item.id,
                salesOrderItemId: x.item.salesOrderItemId!,
                qty: x.qty,
                packagingRecordId,
                assignedById: user.id,
                idempotencyKey: `${idempotencyKey}:${i}`,
              },
            });
          }
          await this.takeUnassigned(tx, stock.id, total);
        },
        { timeout: 20_000 },
      );
    } catch (e) {
      if (isUniqueViolationAny(e)) {
        const again = await this.prisma.fgUnassignedAssignment.findUnique({
          where: { idempotencyKey: firstKey },
          select: { id: true },
        });
        if (again) return { replay: true };
      }
      throw e;
    }
    // Gán hết hàng "chưa rõ PO" của (ô, SKU) thì đóng thông báo cần làm của Sales.
    const left = await this.prisma.fgUnassignedStock.findUnique({
      where: { id: stock.id },
      select: { qty: true },
    });
    if (!left || left.qty <= 0) {
      try {
        await this.notifications.resolve({
          entityType: 'FG_UNASSIGNED_STOCK',
          entityId: unassignedEntityId(stock.locationId, stock.mfgProductId),
          types: ['FG_UNASSIGNED_STOCK'],
        });
      } catch (e) {
        this.logger.warn(`Đóng thông báo "chưa rõ PO" lỗi: ${(e as Error).message}`);
      }
    }
    return { replay: false };
  }

  /** Câu 5b: sửa gán nhầm - hàng còn nguyên ở ô (chưa load cont, chưa chuyển ô) thì trả về "chưa rõ PO". */
  async revert(idRaw: string, user: AuthenticatedUser) {
    this.assertEnabled();
    const isAdmin = user.roles.includes(DEFAULT_ROLES.ADMIN);
    const a = await this.prisma.fgUnassignedAssignment.findUnique({
      where: { id: parseBigIntId(idRaw) },
      select: {
        id: true,
        qty: true,
        revertedAt: true,
        locationId: true,
        mfgProductId: true,
        productionInvoiceItemId: true,
        packagingRecordId: true,
        location: { select: { code: true, warehouse: { select: { name: true } } } },
        salesOrderItem: {
          select: {
            salesOrder: {
              select: { orderCode: true, customer: { select: { name: true, salesOwnerId: true } } },
            },
          },
        },
      },
    });
    if (!a) throw new NotFoundException('Không tìm thấy lần gán này');
    if (a.revertedAt) throw new ConflictException('Lần gán này đã được trả về "chưa rõ PO"');
    const so = a.salesOrderItem.salesOrder;
    if (
      !canAssignForCustomer({ userId: user.id, isAdmin, salesOwnerId: so.customer.salesOwnerId })
    ) {
      throw new ForbiddenException(
        `Khách ${so.customer.name} có Sales phụ trách khác - chỉ Sales phụ trách sửa được`,
      );
    }
    const item = await loadItemOrThrow(this.prisma, a.productionInvoiceItemId);
    const t = tripleOf(item);
    const label = labelOf(item);
    await this.prisma.$transaction(
      async (tx) => {
        await lockBusinessKey(tx, packagingLockKey(item.id));
        await lockTriplesAndLocations(tx, [item.id], [a.locationId]);
        await lockBusinessKey(tx, unassignedLockKey(a.locationId, a.mfgProductId));
        const claimed = await tx.fgUnassignedAssignment.updateMany({
          where: { id: a.id, revertedAt: null },
          data: { revertedAt: new Date(), revertedById: user.id, packagingRecordId: null },
        });
        if (claimed.count !== 1) {
          throw new ConflictException('Lần gán này vừa được sửa - tải lại danh sách');
        }
        await takeLocationStock(tx, a.locationId, t, a.qty, (have) =>
          have > 0
            ? `Ô ${a.location.code} chỉ còn ${have} bộ ${tripleText(label)} (phần còn lại đã load cont hoặc chuyển ô) - không sửa gán được`
            : `Hàng đã gán ở ô ${a.location.code} đã load cont hoặc chuyển ô - không sửa gán được`,
        );
        if (a.packagingRecordId != null) {
          await tx.packagingRecord.delete({ where: { id: a.packagingRecordId } });
        }
        await this.addUnassigned(tx, a.locationId, a.mfgProductId, a.qty);
        await tx.locationStockMovement.create({
          data: {
            kind: LocationMovementKind.UNASSIGN,
            fromLocationId: a.locationId,
            productionInvoiceItemId: t.productionInvoiceItemId,
            mfgProductId: t.mfgProductId,
            salesOrderItemId: t.salesOrderItemId,
            qty: a.qty,
            actorId: user.id,
            note: `Sales sửa gán nhầm PO ${so.orderCode} - trả về "chưa rõ PO"`,
          },
        });
      },
      { timeout: 20_000 },
    );
    // Hàng về lại "chưa rõ PO" -> báo lại Sales cần gán (thông báo cũ đã đóng khi gán hết).
    await this.notifyUnassigned({
      locationId: a.locationId,
      warehouseName: a.location.warehouse.name,
      locationCode: a.location.code,
      mfgProductId: a.mfgProductId,
      sku: label.sku,
      qty: a.qty,
      actorId: user.id,
    });
    return { ok: true };
  }

  /**
   * Thủ kho chuyển hàng "chưa rõ PO" sang ô khác cùng kho (03/12/2026) - trước đây chỉ chuyển được hàng đã có lệnh. Không cần
   * kho còn mở đầu kỳ (hàng đã nằm ở ô). Ghi vết ở fg_unassigned_moves (sổ dịch chuyển ô bắt buộc có lệnh). Ô đi hết hàng thì đóng
   * thông báo của ô đó; ô đến lần đầu có hàng chưa rõ PO của SKU thì báo Sales theo ô mới.
   */
  async moveUnassigned(
    dto: MoveUnassignedDto,
    user: AuthenticatedUser,
    idempotencyKey: string | undefined,
  ) {
    this.assertEnabled();
    if (!idempotencyKey) throw new BadRequestException('Header Idempotency-Key là bắt buộc');
    const done = await this.prisma.fgUnassignedMove.findUnique({
      where: { idempotencyKey },
      select: { id: true, movedById: true },
    });
    if (done) {
      if (done.movedById !== user.id) {
        throw new ConflictException('Khoá gửi lại (Idempotency-Key) đã được dùng cho lần khác');
      }
      return { replay: true, moveId: done.id.toString() };
    }
    const from = await resolveLocationByToken(this.prisma, dto.fromToken, { allowInactive: true });
    const to = await resolveLocationByToken(this.prisma, dto.toToken);
    if (from.id === to.id) throw new BadRequestException('Ô đi và ô đến trùng nhau - quét ô khác');
    if (from.warehouseId !== to.warehouseId) {
      throw new BadRequestException(
        `Ô ${from.code} và ô ${to.code} khác kho - chuyển kho Thành phẩm dùng phiếu chuyển kho`,
      );
    }
    this.assertLocationScope(from, user.warehouseScope);
    const mfgProductId = parseBigIntId(dto.mfgProductId);
    const product = await this.prisma.mfgProduct.findUnique({
      where: { id: mfgProductId },
      select: { id: true, factoryCode: true },
    });
    if (!product) throw new NotFoundException(`Không có SKU ${dto.mfgProductId}`);

    let toIsNew = false;
    let fromLeft = 0;
    let moveId: bigint;
    try {
      moveId = await this.prisma.$transaction(
        async (tx) => {
          await lockTriplesAndLocations(tx, [], [from.id, to.id]);
          // Khoá (ô, SKU) theo thứ tự id ô tăng dần - 2 người chuyển ngược chiều không chờ nhau.
          for (const locId of [from.id, to.id].sort(asc)) {
            await lockBusinessKey(tx, unassignedLockKey(locId, product.id));
          }
          await this.assertLocationActive(tx, to);
          const src = await tx.fgUnassignedStock.findUnique({
            where: { locationId_mfgProductId: { locationId: from.id, mfgProductId: product.id } },
            select: { id: true, qty: true },
          });
          if (!src || src.qty < dto.qty) {
            throw new ConflictException(
              `Ô ${from.code} chỉ có ${src?.qty ?? 0} bộ ${product.factoryCode} "chưa rõ PO" - không chuyển được ${dto.qty} bộ`,
            );
          }
          const dst = await tx.fgUnassignedStock.findUnique({
            where: { locationId_mfgProductId: { locationId: to.id, mfgProductId: product.id } },
            select: { qty: true },
          });
          toIsNew = !dst || dst.qty <= 0;
          fromLeft = src.qty - dto.qty;
          await this.takeUnassigned(tx, src.id, dto.qty);
          await this.addUnassigned(tx, to.id, product.id, dto.qty);
          const m = await tx.fgUnassignedMove.create({
            data: {
              fromLocationId: from.id,
              toLocationId: to.id,
              mfgProductId: product.id,
              qty: dto.qty,
              movedById: user.id,
              idempotencyKey,
            },
            select: { id: true },
          });
          return m.id;
        },
        { timeout: 20_000 },
      );
    } catch (e) {
      if (isUniqueViolationAny(e)) {
        const again = await this.prisma.fgUnassignedMove.findUnique({
          where: { idempotencyKey },
          select: { id: true },
        });
        if (again) return { replay: true, moveId: again.id.toString() };
      }
      throw e;
    }
    if (fromLeft <= 0) {
      try {
        await this.notifications.resolve({
          entityType: 'FG_UNASSIGNED_STOCK',
          entityId: unassignedEntityId(from.id, product.id),
          types: ['FG_UNASSIGNED_STOCK'],
        });
      } catch (e) {
        this.logger.warn(`Đóng thông báo "chưa rõ PO" lỗi: ${(e as Error).message}`);
      }
    }
    if (toIsNew) {
      await this.notifyUnassigned({
        locationId: to.id,
        warehouseName: to.warehouse.name,
        locationCode: to.code,
        mfgProductId: product.id,
        sku: product.factoryCode,
        qty: dto.qty,
        actorId: user.id,
      });
    }
    return { replay: false, moveId: moveId.toString() };
  }

  // ─── Nội bộ ──────────────────────────────────────────────────────────────────────────────

  /**
   * Cho `qty` bộ vào ô theo bộ 3 của lệnh: kiểm còn chỗ trong số lệnh, phần vượt "đã đóng gói chưa cất ô" ghi "đóng gói đầu kỳ",
   * cộng tồn ô, ghi dịch chuyển. Trả id phiếu đóng gói đầu kỳ (null nếu không cần). Người gọi đã khoá packaging -> bộ 3 -> ô.
   */
  private async placeIntoItem(
    tx: PrismaTx,
    input: {
      item: ItemRow;
      locationId: bigint;
      qty: number;
      actorId: string;
      kind: LocationMovementKind;
      note: string;
      idempotencyKey: string;
    },
  ): Promise<bigint | null> {
    const { item, qty } = input;
    const label = labelOf(item);
    const flow = (await this.viTriKho.loadFlows(tx, [item.id])).get(item.id.toString());
    const problem = roomProblem(qty, label.orderQty, flow, tripleText(label));
    if (problem) throw new BadRequestException(problem);
    const { openingPacked } = splitIntoLocation(qty, flow);
    let packagingRecordId: bigint | null = null;
    if (openingPacked > 0) {
      const rec = await tx.packagingRecord.create({
        data: {
          productionInvoiceItemId: item.id,
          boxesPacked: openingPacked,
          note: `Đóng gói đầu kỳ - ${input.note}`,
          packedById: input.actorId,
          isOpening: true,
        },
        select: { id: true },
      });
      packagingRecordId = rec.id;
    }
    const t = tripleOf(item);
    await addLocationStock(tx, input.locationId, t, qty);
    await tx.locationStockMovement.create({
      data: {
        kind: input.kind,
        toLocationId: input.locationId,
        productionInvoiceItemId: t.productionInvoiceItemId,
        mfgProductId: t.mfgProductId,
        salesOrderItemId: t.salesOrderItemId,
        qty,
        actorId: input.actorId,
        note: input.note,
        idempotencyKey: input.idempotencyKey,
      },
    });
    return packagingRecordId;
  }

  private async addUnassigned(tx: PrismaTx, locationId: bigint, mfgProductId: bigint, qty: number) {
    await tx.fgUnassignedStock.upsert({
      where: { locationId_mfgProductId: { locationId, mfgProductId } },
      create: { locationId, mfgProductId, qty },
      update: { qty: { increment: qty } },
    });
  }

  private async takeUnassigned(tx: PrismaTx, id: bigint, qty: number) {
    const left = await tx.fgUnassignedStock.update({
      where: { id },
      data: { qty: { decrement: qty } },
      select: { qty: true },
    });
    if (left.qty < 0)
      throw new ConflictException('Số hàng "chưa rõ PO" vừa đổi - tải lại danh sách');
    if (left.qty === 0) await tx.fgUnassignedStock.delete({ where: { id } });
  }

  private async assertOpen(tx: PrismaTx, warehouseId: bigint) {
    const c = await tx.fgOpeningCount.upsert({
      where: { warehouseId },
      create: { warehouseId },
      update: {},
      select: { closedAt: true },
    });
    if (c.closedAt) {
      throw new ConflictException(
        'Kho này đã chốt đầu kỳ - hàng mới vào ô qua đóng gói / cất hàng; cần nhập thêm đầu kỳ thì nhờ Admin mở lại',
      );
    }
  }

  private assertLocationScope(loc: LocationRow, scope: string | null) {
    if (scope && loc.warehouse.code !== scope) {
      throw new ForbiddenException(
        `Ô ${loc.code} thuộc ${loc.warehouse.name} - bạn đang làm kho ${scope}`,
      );
    }
  }

  private async assertLocationActive(tx: PrismaTx, loc: { id: bigint; code: string }) {
    const live = await tx.warehouseLocation.findUnique({
      where: { id: loc.id },
      select: { isActive: true },
    });
    if (!live?.isActive) throw new ConflictException(`Ô ${loc.code} đang tắt - chọn ô khác`);
  }

  /** Dòng SKU đang chạy (chưa huỷ) của lệnh `id`. */
  private async loadOpenItem(id: bigint): Promise<ItemRow> {
    const item = await loadItemOrThrow(this.prisma, id);
    if (item.cancelledAt || item.productionOrder?.status === ProductionOrderStatus.CANCELLED) {
      throw new ConflictException(`Lệnh ${labelOf(item).lenhCode} đã huỷ - chọn lệnh khác`);
    }
    return item;
  }

  /** Lệnh đang chạy của 1 dòng đơn (sau huỷ - cấp lại có thể có nhiều dòng; lấy dòng chưa huỷ mới nhất). */
  private async itemOfSalesOrderItem(salesOrderItemId: bigint, poCode: string): Promise<ItemRow> {
    const row = await this.prisma.productionInvoiceItem.findFirst({
      where: {
        salesOrderItemId,
        cancelledAt: null,
        productionOrder: { is: { status: { not: ProductionOrderStatus.CANCELLED } } },
      },
      select: { id: true },
      orderBy: { id: 'desc' },
    });
    if (!row) {
      throw new ConflictException(
        `PO ${poCode} chưa có lệnh sản xuất đang chạy cho SKU này - chưa gán được`,
      );
    }
    return loadItemOrThrow(this.prisma, row.id);
  }

  private async unassignedRows(where: { location?: { warehouseId: bigint } }) {
    const rows = await this.prisma.fgUnassignedStock.findMany({
      where: { qty: { gt: 0 }, ...where },
      select: {
        id: true,
        qty: true,
        mfgProductId: true,
        updatedAt: true,
        location: {
          select: { id: true, code: true, warehouse: { select: { code: true, name: true } } },
        },
        mfgProduct: { select: { factoryCode: true, name: true } },
      },
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => ({
      id: r.id.toString(),
      warehouseCode: r.location.warehouse.code,
      warehouseName: r.location.warehouse.name,
      locationId: r.location.id.toString(),
      locationCode: r.location.code,
      mfgProductId: r.mfgProductId.toString(),
      sku: r.mfgProduct.factoryCode,
      productName: r.mfgProduct.name,
      qty: r.qty,
      updatedAt: r.updatedAt.toISOString(),
    }));
  }

  /** PO (dòng đơn) cùng SKU còn nhận hàng được, theo SKU; `canAssign` theo Sales phụ trách khách. */
  private async candidatePos(skuIds: bigint[], userId: string, isAdmin: boolean) {
    const out = new Map<
      string,
      Array<{
        salesOrderItemId: string;
        poCode: string;
        customerName: string;
        salesOwnerName: string | null;
        lenhCode: string;
        deliveryDate: string | null;
        roomQty: number;
        canAssign: boolean;
      }>
    >();
    if (skuIds.length === 0) return out;
    const items = await this.prisma.productionInvoiceItem.findMany({
      where: {
        mfgProductId: { in: skuIds },
        salesOrderItemId: { not: null },
        cancelledAt: null,
        productionOrder: { is: { status: { not: ProductionOrderStatus.CANCELLED } } },
        salesOrder: { is: { deletedAt: null } },
      },
      select: {
        id: true,
        salesOrderItem: {
          select: {
            id: true,
            deliveryDate: true,
            salesOrder: {
              select: {
                orderCode: true,
                customer: { select: { name: true, salesOwnerId: true, salesOwner: PERSON } },
              },
            },
          },
        },
      },
      orderBy: { id: 'desc' },
      take: 500,
    });
    const [rows, flows] = await Promise.all([
      loadItems(
        this.prisma,
        items.map((i) => i.id),
      ),
      this.viTriKho.loadFlows(
        this.prisma,
        items.map((i) => i.id),
      ),
    ]);
    for (const i of items) {
      const it = rows.get(i.id.toString());
      const soi = i.salesOrderItem;
      if (!it || !soi) continue;
      const label = labelOf(it);
      const room = roomOf(label.orderQty, flows.get(i.id.toString()));
      if (room <= 0) continue;
      const key = it.mfgProductId.toString();
      const list = out.get(key) ?? [];
      list.push({
        salesOrderItemId: soi.id.toString(),
        poCode: soi.salesOrder.orderCode,
        customerName: soi.salesOrder.customer.name,
        salesOwnerName: nameOf(soi.salesOrder.customer.salesOwner),
        lenhCode: label.lenhCode,
        deliveryDate: soi.deliveryDate?.toISOString() ?? null,
        roomQty: room,
        canAssign: canAssignForCustomer({
          userId,
          isAdmin,
          salesOwnerId: soi.salesOrder.customer.salesOwnerId,
        }),
      });
      out.set(key, list);
    }
    for (const list of out.values()) {
      list.sort(
        (a, b) =>
          (a.deliveryDate ?? '9999').localeCompare(b.deliveryDate ?? '9999') ||
          a.poCode.localeCompare(b.poCode),
      );
    }
    return out;
  }

  /**
   * Câu 4a: báo Sales ngay khi đếm ra hàng "chưa rõ PO". Người nhận: Sales phụ trách các khách đang có PO mở của SKU; có khách chưa
   * khai Sales phụ trách (hoặc không tìm được ai) thì báo cả nhóm Sales.
   */
  private async notifyUnassigned(input: {
    locationId: bigint;
    warehouseName: string;
    locationCode: string;
    mfgProductId: bigint;
    sku: string;
    qty: number;
    actorId: string;
  }) {
    try {
      const customers = await this.prisma.customer.findMany({
        where: {
          salesOrders: {
            some: {
              deletedAt: null,
              items: { some: { mfgProductId: input.mfgProductId } },
            },
          },
        },
        select: { salesOwnerId: true },
      });
      const owners = [
        ...new Set(customers.flatMap((c) => (c.salesOwnerId ? [c.salesOwnerId] : []))),
      ];
      const allSales = owners.length === 0 || customers.some((c) => c.salesOwnerId == null);
      await this.notifications.emit('FG_UNASSIGNED_STOCK', {
        entityId: unassignedEntityId(input.locationId, input.mfgProductId),
        actorId: input.actorId,
        params: {
          warehouseName: input.warehouseName,
          locationCode: input.locationCode,
          sku: input.sku,
          qty: input.qty,
          ownerIds: owners,
          allSales,
        },
      });
    } catch (e) {
      this.logger.error(`Báo hàng "chưa rõ PO" lỗi: ${(e as Error).message}`);
    }
  }
}
