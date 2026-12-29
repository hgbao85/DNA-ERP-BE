import { randomUUID } from 'crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import {
  AuditAction,
  BomOptionKind,
  BomRevisionStatus,
  BookingStatus,
  CutPlanSource,
  CuttingProposalStatus,
  Prisma,
  PrismaClient,
  ProductionOrderFloorStage,
  SalesOrderItemStatus,
} from '../../generated/prisma/client';
import { Paginated } from '../../common/dto/paginated-response.dto';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import { toMaterialChoiceRef } from '../../common/utils/material-choice-ref.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { paginate } from '../../common/utils/paginate.util';
import { sortOrderBy } from '../../common/utils/sort-order-by.util';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { CreateSalesOrderDto } from './dto/create-sales-order.dto';
import { CreateSalesOrderItemDto } from './dto/create-sales-order-item.dto';
import { SalesOrderResponseDto } from './dto/sales-order-response.dto';
import { toContainerLoadDto } from '../../common/dto/container-load.dto';
import {
  SalesOrderItemCancelHistoryDto,
  SalesOrderItemResponseDto,
} from './dto/sales-order-item-response.dto';
import { CUT_SCREEN_NAME } from '../cutting-proposals/cut-import/cut-plan-source.util';
import { cancelLenhCode } from '../production-invoices/order-cancellation/order-cancellation.util';
import { UpdateSalesOrderDto } from './dto/update-sales-order.dto';
import { UpdateSalesOrderItemDto } from './dto/update-sales-order-item.dto';
import { CancelSalesOrderItemDto } from './dto/cancel-sales-order-item.dto';
import { RealtimeService } from '../../realtime/realtime.service';
import { RealtimeEntityAction } from '../../realtime/realtime.contract';
import { writeAuditLog } from '../../prisma/extensions/audit-log.extension';
import {
  CancelledDraft,
  CuttingProposalsService,
} from '../cutting-proposals/cutting-proposals.service';

/**
 * Nhật ký dòng đơn hàng bán (19/11, test toàn hệ thống của IT): SalesOrder (đầu đơn) có trong AUDITED_MODELS nhưng dòng đơn
 * thì không - sửa số lượng / ngày giao / màu dây-nệm, thêm dòng SKU không để lại dấu vết ai làm. Ghi tay TRONG transaction
 * Nghiệp vụ (cùng commit / rollback với thay đổi), tên bảng theo tên model như extension để trang "Nhật ký hoạt động" lọc được.
 */
const ITEM_AUDIT_TABLE = 'SalesOrderItem';
const auditClient = (tx: PrismaTx) => tx as unknown as Pick<PrismaClient, 'auditLog'>;
function itemAuditSnapshot(it: {
  salesOrderId: bigint;
  mfgProductId: bigint;
  skuName: string | null;
  totalQty: number;
  status: SalesOrderItemStatus | null;
  deliveryDate: Date | null;
  wireMaterialId: bigint | null;
  cushionMaterialId: bigint | null;
}) {
  return {
    salesOrderId: it.salesOrderId.toString(),
    mfgProductId: it.mfgProductId.toString(),
    skuName: it.skuName,
    totalQty: it.totalQty,
    status: it.status,
    deliveryDate: it.deliveryDate?.toISOString() ?? null,
    wireMaterialId: it.wireMaterialId?.toString() ?? null,
    cushionMaterialId: it.cushionMaterialId?.toString() ?? null,
  };
}

/** Dòng đơn luôn kèm sản phẩm + loại dây/nệm Sales đã chọn (nếu có) để trả về FE. */
const ITEM_INCLUDE = {
  mfgProduct: true,
  wireMaterial: true,
  cushionMaterial: true,
} satisfies Prisma.SalesOrderItemInclude;

type SalesOrderWithItems = Prisma.SalesOrderGetPayload<{
  include: { customer: true; items: { include: typeof ITEM_INCLUDE } };
}>;
type SalesOrderItemWithProduct = Prisma.SalesOrderItemGetPayload<{
  include: typeof ITEM_INCLUDE;
}>;

const PI_ITEM_FOR_STAGE_SELECT = {
  id: true,
  productionInvoiceId: true,
  salesOrderId: true,
  salesOrderItemId: true,
  mfgProductId: true,
  productionInvoice: { select: { salesOrderId: true, code: true } },
  productionOrder: { select: { id: true, quantity: true, floorStage: true } },
} satisfies Prisma.ProductionInvoiceItemSelect;
type PiItemForStage = Prisma.ProductionInvoiceItemGetPayload<{
  select: typeof PI_ITEM_FOR_STAGE_SELECT;
}>;

/** Số dòng của đơn đang nằm trong lượt ERP tính cắt (`solver`) / bảng cắt đã nhập (`imported`) mà chưa tạo lệnh. */
interface SolveLock {
  solver: number;
  imported: number;
}

/** Thứ tự tiến trình - dùng để lấy mốc CHẬM NHẤT khi 1 dòng đơn khớp nhiều PI item. */
const STAGE_ORDER: SalesOrderItemStatus[] = [
  SalesOrderItemStatus.LEN_KE_HOACH,
  SalesOrderItemStatus.MUA_HANG,
  SalesOrderItemStatus.KHUNG_CO_KHI,
  SalesOrderItemStatus.DAN,
  SalesOrderItemStatus.CHUYEN_KIEM,
  SalesOrderItemStatus.DONG_GOI,
  SalesOrderItemStatus.HOAN_THANH,
];

/** Khoá tra cứu trạng thái đã suy cho dữ liệu CŨ chưa nối PI item với dòng đơn (salesOrderItemId
 *  null): 1 dòng đơn = (salesOrderId, mfgProductId), mirror updateItem(). */
const stageKey = (salesOrderId: bigint, mfgProductId: bigint) => `${salesOrderId}:${mfgProductId}`;
/** Khoá chính xác theo dòng đơn - dùng khi PI item đã ghi salesOrderItemId, để 2 dòng CÙNG SKU
 *  trong 1 đơn (khác loại dây/nệm) có trạng thái riêng thay vì dồn làm 1. */
const itemStageKey = (salesOrderItemId: bigint) => `item:${salesOrderItemId}`;

/** Trạng thái của 1 dòng đơn: ưu tiên khoá theo dòng, rơi về khoá (đơn, sản phẩm) cho PI item cũ. */
function stageOfItem(
  stages: Map<string, SalesOrderItemStatus>,
  item: { id: bigint; salesOrderId: bigint; mfgProductId: bigint },
): SalesOrderItemStatus {
  return (
    stages.get(itemStageKey(item.id)) ??
    stages.get(stageKey(item.salesOrderId, item.mfgProductId)) ??
    SalesOrderItemStatus.LEN_KE_HOACH
  );
}

/**
 * Hợp nhất "salesPOs" (Sales module) + "exportOrders" (Mfg module) của mock thành 1 bảng
 * duy nhất - 2 bảng đó trước chỉ khớp nhau qua so sánh chuỗi poNumber/code, không FK thật.
 * `code` sinh sau khi tạo (PO-{id}) vì id tự tăng chỉ có sau INSERT - dùng placeholder
 * UUID tạm thời để không đụng constraint unique khi vừa insert (xem create()).
 */
@Injectable()
export class SalesOrdersService {
  private readonly logger = new Logger(SalesOrdersService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly realtime: RealtimeService,
    private readonly cls: ClsService<AppClsStore>,
    /** Tính cắt nháp đợt 5: huỷ dòng / đổi số thì huỷ nháp chưa tạo lệnh không còn dùng được. */
    @Optional() private readonly cuttingProposals?: CuttingProposalsService,
  ) {}

  /** Sau commit: báo người bấm Tính các nháp vừa tự huỷ vì Sales (best-effort). */
  private async afterDraftsCancelled(cancelled: CancelledDraft[], reason: string): Promise<void> {
    if (cancelled.length === 0 || !this.cuttingProposals) return;
    await this.cuttingProposals.afterDraftsCancelled(
      cancelled,
      reason,
      this.cls.get('userId') ?? null,
    );
  }

  /** Phát realtime SAU KHI ghi thành công (xem RealtimeService). */
  private publishRealtime(
    entityId: bigint | string,
    action: RealtimeEntityAction,
    actorId: string | null = null,
  ): void {
    this.realtime.publishEntityChanged({ entity: 'SALES_ORDER', entityId, action, actorId });
  }

  async create(dto: CreateSalesOrderDto): Promise<SalesOrderResponseDto> {
    const customerBigId = parseBigIntId(dto.customerId);
    const customer = await this.prisma.customer.findUnique({ where: { id: customerBigId } });
    if (!customer) {
      throw new NotFoundException(`Không tìm thấy khách hàng ${dto.customerId}`);
    }
    await this.assertProductsExist(dto.items);
    await this.assertOptionChoices(dto.items);

    const orderCode = dto.orderCode.trim();
    const existingOrderCode = await this.prisma.salesOrder.findUnique({ where: { orderCode } });
    if (existingOrderCode) {
      throw new ConflictException(`Mã đơn hàng "${orderCode}" đã được dùng cho đơn khác`);
    }

    const deliveryDate = this.maxDeliveryDate(dto.items);
    const placeholderCode = `PO-TMP-${randomUUID()}`;

    // Pre-check ở trên chỉ chặn được trường hợp thường - 2 request tạo cùng orderCode gần như
    // đồng thời đều có thể đọc thấy "chưa tồn tại" rồi cùng tới create(), request thua bị unique
    // constraint ở DB chặn (nguồn chặn thật) nhưng ném Prisma P2002 thô nếu không bắt lại - cùng
    // mẫu material-groups.service.ts:43-62.
    let created: SalesOrderWithItems;
    try {
      created = await this.prisma.salesOrder.create({
        data: {
          code: placeholderCode,
          orderCode,
          customerId: customerBigId,
          orderDate: new Date(dto.orderDate),
          deliveryDate,
          attachmentName: dto.attachmentName,
          attachmentUrl: dto.attachmentUrl,
          note: dto.note,
          items: {
            create: dto.items.map((it) => ({
              mfgProductId: parseBigIntId(it.mfgProductId),
              skuName: it.skuName,
              totalQty: it.totalQty,
              deliveryDate: it.deliveryDate ? new Date(it.deliveryDate) : undefined,
              wireMaterialId: it.wireMaterialId ? parseBigIntId(it.wireMaterialId) : undefined,
              cushionMaterialId: it.cushionMaterialId
                ? parseBigIntId(it.cushionMaterialId)
                : undefined,
            })),
          },
        },
        include: { customer: true, items: { include: ITEM_INCLUDE } },
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException(`Mã đơn hàng "${orderCode}" đã được dùng cho đơn khác`);
      }
      throw e;
    }

    const withCode = await this.prisma.salesOrder.update({
      where: { id: created.id },
      data: { code: `PO-${created.id}` },
      include: { customer: true, items: { include: ITEM_INCLUDE } },
    });

    await this.createProductionInvoiceItems(withCode);
    await this.linkExistingSkus(withCode);

    // Vừa tạo xong trong chính lệnh gọi này - không thể đã gộp PI/đã giao hàng, khỏi cần query.
    this.publishRealtime(withCode.id, 'CREATED');
    return this.toResponseDto(withCode, null, new Map());
  }

  async findAll(query: PaginationQueryDto): Promise<Paginated<SalesOrderResponseDto>> {
    // orderCode (mã Sales tự nhập) là thứ người dùng thực sự gõ/nhớ - tìm cả code nội bộ cũ (PO-id)
    // để không phá luồng ai còn quen tra theo mã cũ.
    const where: Prisma.SalesOrderWhereInput | undefined = query.search
      ? {
          OR: [
            { code: { contains: query.search, mode: 'insensitive' } },
            { orderCode: { contains: query.search, mode: 'insensitive' } },
          ],
        }
      : undefined;

    const result = await paginate(
      {
        findMany: (args) =>
          this.prisma.salesOrder.findMany({
            ...args,
            include: { customer: true, items: { include: ITEM_INCLUDE } },
          }),
        count: (args) => this.prisma.salesOrder.count(args),
      },
      query,
      where,
      sortOrderBy(query, ['id', 'code', 'orderCode', 'createdAt', 'updatedAt'], {
        id: query.sortOrder,
      }),
    );

    // Đính chính audit toàn diện 10/09 (disable nút Xoá khi biết trước sẽ bị chặn): 1 query gộp
    // theo TOÀN BỘ orderIds của trang hiện tại thay vì count() riêng từng order (N+1) - chỉ cần
    // biết CÓ gộp PI hay không cho danh sách, không cần đúng số lượng (số chính xác chỉ quan
    // trọng ở remove()/findOne(), nơi đã count() riêng cho đúng 1 order).
    // 24/09: cùng 1 lần tải PI item dùng luôn cho resolveStages() - không thêm query thứ 2.
    const orderIds = result.data.map((o) => o.id);
    const piItems = await this.loadPiItems(orderIds);
    const mergedIds = new Set(
      piItems
        .filter((m) => m.productionInvoiceId != null)
        .flatMap((m) =>
          [m.salesOrderId, m.productionInvoice?.salesOrderId].filter((x): x is bigint => x != null),
        ),
    );

    const stages = await this.resolveStages(piItems);
    const piCodes = this.resolvePiCodes(piItems);
    const solveLocked = await this.loadSolveLockedCounts(orderIds);
    const cancelHistory = await this.loadCancelHistory(
      result.data.flatMap((o) => o.items.map((i) => i.id)),
    );

    return {
      data: result.data.map((o) =>
        this.toResponseDto(
          o,
          this.buildDeleteBlockReason(
            o.orderCode,
            o.items,
            mergedIds.has(o.id) ? 1 : 0,
            solveLocked.get(o.id),
          ),
          stages,
          piCodes,
          cancelHistory,
        ),
      ),
      meta: result.meta,
    };
  }

  async findOne(id: string): Promise<SalesOrderResponseDto> {
    const order = await this.findOneOrThrow(id);
    const mergedCount = await this.countMergedProductionInvoiceItems(order.id);
    const piItems = await this.loadPiItems([order.id]);
    const solveLocked = await this.loadSolveLockedCounts([order.id]);
    const cancelHistory = await this.loadCancelHistory(order.items.map((i) => i.id));
    return this.toResponseDto(
      order,
      this.buildDeleteBlockReason(
        order.orderCode,
        order.items,
        mergedCount,
        solveLocked.get(order.id),
      ),
      await this.resolveStages(piItems),
      this.resolvePiCodes(piItems),
      cancelHistory,
    );
  }

  async update(id: string, dto: UpdateSalesOrderDto): Promise<SalesOrderResponseDto> {
    const bigId = parseBigIntId(id);
    const order = await this.findOneOrThrow(id);

    // K6 16/11: thông tin đơn + mọi dòng sửa cùng lúc trong 1 transaction - trước đây FE patch từng dòng lần lượt, 1 dòng lỗi
    // (vd đã ghim vào lệnh sản xuất) thì các dòng trước đã lưu, đơn sửa nửa vời.
    const cancelledDrafts: CancelledDraft[] = [];
    const updated = await this.prisma.$transaction(async (tx) => {
      for (const it of dto.items ?? [])
        await this.updateItemInTx(tx, order, it.id, it, cancelledDrafts);
      return tx.salesOrder.update({
        where: { id: bigId },
        data: {
          attachmentName: dto.attachmentName,
          attachmentUrl: dto.attachmentUrl,
          note: dto.note,
          depositConfirmed: dto.depositConfirmed,
          isActive: dto.isActive,
        },
        include: { customer: true, items: { include: ITEM_INCLUDE } },
      });
    });
    this.publishRealtime(bigId, 'UPDATED');
    await this.afterDraftsCancelled(cancelledDrafts, `Sales đổi số bộ đơn ${updated.orderCode}`);
    const mergedCount = await this.countMergedProductionInvoiceItems(bigId);
    const piItems = await this.loadPiItems([bigId]);
    const solveLocked = await this.loadSolveLockedCounts([bigId]);
    return this.toResponseDto(
      updated,
      this.buildDeleteBlockReason(
        updated.orderCode,
        updated.items,
        mergedCount,
        solveLocked.get(bigId),
      ),
      await this.resolveStages(piItems),
      this.resolvePiCodes(piItems),
    );
  }

  /**
   * Đính chính audit toàn diện 09/09 (Trung bình/Bán hàng): trước đây xoá không kiểm tra gì cả -
   * đơn hàng "biến mất" khỏi mọi danh sách Sales (soft-delete lọc deletedAt) nhưng
   * ProductionInvoiceItem/PlanForm/ProductionInvoice liên quan vẫn còn nguyên, mất khả năng tra
   * "định mức/lệnh sản xuất này của khách nào" trong khi nhà máy vẫn sản xuất/giao hàng thật.
   * Ngưỡng "đã đưa vào sản xuất" = đã gộp vào 1 PI (productionInvoiceId != null, qua
   * mergeItems()/claimSolo()) - KHÔNG dùng "tồn tại ProductionInvoiceItem" làm mốc vì
   * createProductionInvoiceItems() (create(), dòng ~70) đã tạo sẵn 1 dòng cho MỌI item ngay lúc
   * Sales lưu đơn (productionInvoiceId=null lúc đầu) - dùng "tồn tại" sẽ chặn xoá mọi đơn hàng kể
   * cả vừa tạo xong.
   *
   * 10/09: gom logic chặn vào buildDeleteBlockReason() (dùng chung với findAll()/findOne()/update()
   * để hiển thị TRƯỚC qua deleteBlockedReason, cho FE disable nút Xoá thay vì để bấm rồi mới báo
   * lỗi) - hành vi/message ném ra ở đây không đổi so với trước.
   */
  async remove(id: string): Promise<void> {
    const bigId = parseBigIntId(id);
    const order = await this.findOneOrThrow(id);

    const mergedCount = await this.countMergedProductionInvoiceItems(bigId);
    const solveLocked = await this.loadSolveLockedCounts([bigId]);
    const reason = this.buildDeleteBlockReason(
      order.orderCode,
      order.items,
      mergedCount,
      solveLocked.get(bigId),
    );
    if (reason) {
      throw new ConflictException(reason);
    }

    // Guard trên đã đảm bảo MỌI ProductionInvoiceItem của đơn có productionInvoiceId = null (chưa
    // gộp PI) - 4 bảng con của nó (stages/productionOrder/transferCheckResults/packagingRecords)
    // đều bắt buộc PI thật mới ghi được (xem production-invoices.service.ts
    // findItemOrThrow()/findProductionOrderOrThrow()) nên chắc chắn rỗng, xoá thẳng không vi phạm
    // FK (Prisma default Restrict, không Cascade, cho các FK đó). Cùng lý do, bất kỳ
    // ProductionInvoice (vỏ PI, tạo qua POST /production-invoices) nào còn salesOrderId trỏ về đơn
    // này chắc chắn 0 item - an toàn xoá thẳng.
    //
    // 10/09: SalesOrder đã bỏ khỏi SOFT_DELETE_MODELS theo yêu cầu người dùng - salesOrder.delete()
    // dưới đây giờ là hard delete THẬT (không còn tự rewrite thành update deletedAt). Vì vậy phải
    // dọn/gỡ hết các bảng còn FK trỏ tới trước khi xoá, nếu không Postgres sẽ chặn (FK Restrict).
    // PlanForm/Sku đã gắn qua linkExistingSkus() (nếu có) KHÔNG bị xoá - dữ liệu độc lập của KHSX
    // (định mức, lịch sử duyệt...), có trước cả PO này - chỉ GỠ LIÊN KẾT (salesOrderId = null) để
    // hết trỏ tới đơn sắp xoá, SKU đó vẫn còn nguyên, sẵn sàng gắn cho đơn khác sau này.
    try {
      await this.prisma.$transaction(async (tx) => {
        // 20/11/2026 (T2-2): khoá từng dòng PI (id tăng dần, cùng khoá và thứ tự với Tính phương án cắt - không khoá chéo)
        // rồi đếm lại lượt tính đang mở; lượt đã bị "Tính lại" thay (SUPERSEDED) thì dọn dòng ghim để đơn xoá được.
        const piItemIds = (
          await tx.productionInvoiceItem.findMany({
            where: { salesOrderId: bigId },
            select: { id: true },
            orderBy: { id: 'asc' },
          })
        ).map((r) => r.id);
        for (const piItemId of piItemIds)
          await lockBusinessKey(tx, `cutting-batch-solve:${piItemId}`);
        const openSolves = (await this.loadSolveLockedCounts([bigId], tx)).get(bigId);
        if (openSolves) {
          throw new ConflictException(
            this.buildDeleteBlockReason(order.orderCode, order.items, 0, openSolves),
          );
        }
        await tx.cuttingProposalItem.deleteMany({
          where: {
            productionInvoiceItemId: { in: piItemIds },
            cuttingProposal: { status: CuttingProposalStatus.SUPERSEDED },
          },
        });

        // Phần A – Đợt 10a: đơn có hàng nằm trong booking chưa huỷ thì không xoá (gỡ hàng khỏi booking hoặc huỷ booking trước).
        const inBooking = await tx.bookingLine.findFirst({
          where: {
            salesOrderItem: { salesOrderId: bigId },
            booking: {
              status: { in: [BookingStatus.DRAFT, BookingStatus.CONFIRMED, BookingStatus.SHIPPED] },
            },
          },
          select: { booking: { select: { bookingNo: true } } },
        });
        if (inBooking) {
          throw new ConflictException(
            `Đơn hàng ${order.orderCode} đang có hàng trong booking ${inBooking.booking.bookingNo} - gỡ hàng khỏi booking (hoặc huỷ booking) trước khi xoá đơn.`,
          );
        }
        // Còn lại chỉ là dòng của booking đã huỷ - FK Restrict sẽ chặn xoá dòng đơn nếu không dọn trước.
        await tx.bookingLine.deleteMany({ where: { salesOrderItem: { salesOrderId: bigId } } });

        const linkedSkus = await tx.planForm.findMany({ where: { salesOrderId: bigId } });
        for (const sku of linkedSkus) {
          await tx.planForm.update({ where: { id: sku.id }, data: { salesOrderId: null } });
        }

        await tx.productionInvoice.deleteMany({ where: { salesOrderId: bigId } });
        await tx.productionInvoiceItem.deleteMany({ where: { salesOrderId: bigId } });
        for (const it of order.items) {
          await writeAuditLog(auditClient(tx), this.cls, {
            action: AuditAction.DELETE,
            tableName: ITEM_AUDIT_TABLE,
            recordId: it.id.toString(),
            oldValue: itemAuditSnapshot(it),
          });
        }
        await tx.salesOrderItem.deleteMany({ where: { salesOrderId: bigId } });
        await tx.salesOrder.delete({ where: { id: bigId } }); // hard delete thật
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2003') {
        throw new ConflictException('Đơn hàng đang được dùng ở chứng từ khác - không xoá được');
      }
      throw e;
    }
    this.publishRealtime(bigId, 'DELETED');
  }

  /**
   * OR: [{salesOrderId}, {productionInvoice:{salesOrderId}}] mirror đúng updateItem() (dòng
   * 199-204) - ProductionInvoiceItem.salesOrderId ghim thẳng PO gốc (PI gộp), còn
   * productionInvoice.salesOrderId phủ trường hợp PI không-gộp 1-1.
   */
  private async countMergedProductionInvoiceItems(bigId: bigint): Promise<number> {
    return this.prisma.productionInvoiceItem.count({
      where: {
        productionInvoiceId: { not: null },
        OR: [{ salesOrderId: bigId }, { productionInvoice: { salesOrderId: bigId } }],
      },
    });
  }

  /**
   * Message lý do chặn xoá - dùng chung cho remove() (ném ConflictException) và
   * findAll()/findOne()/update() (hiển thị TRƯỚC qua deleteBlockedReason) để không lệch nội
   * dung/logic giữa "báo trước" và "chặn thật lúc xoá". `mergedCount` truyền `1` (không cần đúng
   * số) khi gọi từ findAll() - xem chỗ gọi.
   */
  private buildDeleteBlockReason(
    orderCode: string,
    items: { shippedQty: number; totalQty: number; skuName: string | null; mfgProductId: bigint }[],
    mergedCount: number,
    solveLock?: SolveLock,
  ): string | null {
    if (mergedCount > 0) {
      return (
        `Đơn hàng ${orderCode} có ${mergedCount} dòng đã được KHSX gộp vào Phiếu sản xuất - ` +
        `không thể xoá, sẽ mất dấu vết trong khi nhà máy vẫn đang sản xuất theo đơn này.`
      );
    }
    const shippedItem = items.find((it) => it.shippedQty > 0);
    if (shippedItem) {
      return (
        `Đơn hàng ${orderCode} đã giao ${shippedItem.shippedQty}/${shippedItem.totalQty} cho ` +
        `dòng "${shippedItem.skuName ?? shippedItem.mfgProductId}" - không thể xoá đơn đã giao hàng một phần.`
      );
    }
    if (solveLock?.imported) {
      return (
        `Đơn hàng ${orderCode} có ${solveLock.imported} dòng đang nằm trong bảng cắt đã nhập, chưa tạo lệnh - ` +
        `nhờ thống kê Phôi xoá bảng cắt đó ở "Nhập bảng cắt" > "Đã nhập" trước rồi mới xoá được đơn.`
      );
    }
    if (solveLock?.solver) {
      return (
        `Đơn hàng ${orderCode} có ${solveLock.solver} dòng đang nằm trong lượt tính phương án cắt chưa dùng - ` +
        `vào màn ${CUT_SCREEN_NAME} xoá lượt tính đó trước rồi mới xoá được đơn.`
      );
    }
    return null;
  }

  /**
   * 20/11/2026 (T2-2): số dòng PI CHƯA gộp của mỗi đơn đang nằm trong lượt tính phương án cắt còn mở
   * (CALCULATING / DRAFT / FAILED, chưa gắn lệnh sản xuất / PI). 1 truy vấn cho cả trang.
   * 28/12/2026: kể cả bảng cắt nhập từ tool - lý do chặn ghi đúng nơi bỏ được nó.
   */
  private async loadSolveLockedCounts(
    orderIds: bigint[],
    db: Pick<PrismaTx, 'cuttingProposalItem'> = this.prisma,
  ): Promise<Map<bigint, SolveLock>> {
    const result = new Map<bigint, SolveLock>();
    if (orderIds.length === 0) return result;
    const rows = await db.cuttingProposalItem.findMany({
      where: {
        cuttingProposal: {
          status: {
            in: [
              CuttingProposalStatus.CALCULATING,
              CuttingProposalStatus.DRAFT,
              CuttingProposalStatus.FAILED,
            ],
          },
          productionOrderId: null,
          productionInvoiceId: null,
        },
        productionInvoiceItem: { salesOrderId: { in: orderIds }, productionInvoiceId: null },
      },
      select: {
        productionInvoiceItemId: true,
        productionInvoiceItem: { select: { salesOrderId: true } },
        cuttingProposal: { select: { source: true } },
      },
    });
    const seen = new Set<bigint>();
    for (const r of rows) {
      const orderId = r.productionInvoiceItem.salesOrderId;
      if (orderId == null || seen.has(r.productionInvoiceItemId)) continue;
      seen.add(r.productionInvoiceItemId);
      const lock = result.get(orderId) ?? { solver: 0, imported: 0 };
      if (r.cuttingProposal.source === CutPlanSource.IMPORT) lock.imported += 1;
      else lock.solver += 1;
      result.set(orderId, lock);
    }
    return result;
  }

  // ─── Items ──────────────────────────────────────────────────────────────────

  async addItem(
    salesOrderId: string,
    dto: CreateSalesOrderItemDto,
  ): Promise<SalesOrderItemResponseDto> {
    const order = await this.findOneOrThrow(salesOrderId);
    await this.assertProductsExist([dto]);
    await this.assertOptionChoices([dto]);

    // L6 16/11: dòng thêm sau cũng phải có dòng sản xuất (chưa gom) như dòng tạo cùng đơn - trước đây chỉ tạo dòng đơn nên
    // dòng này không bao giờ hiện ở "Tối ưu cắt sắt", không xuống sản xuất được.
    const item = await this.prisma.$transaction(async (tx) => {
      const created = await tx.salesOrderItem.create({
        data: {
          salesOrderId: order.id,
          mfgProductId: parseBigIntId(dto.mfgProductId),
          skuName: dto.skuName,
          totalQty: dto.totalQty,
          deliveryDate: dto.deliveryDate ? new Date(dto.deliveryDate) : undefined,
          wireMaterialId: dto.wireMaterialId ? parseBigIntId(dto.wireMaterialId) : undefined,
          cushionMaterialId: dto.cushionMaterialId
            ? parseBigIntId(dto.cushionMaterialId)
            : undefined,
        },
        include: ITEM_INCLUDE,
      });
      await tx.productionInvoiceItem.create({
        data: this.productionInvoiceItemData(order.id, created),
      });
      await writeAuditLog(auditClient(tx), this.cls, {
        action: AuditAction.CREATE,
        tableName: ITEM_AUDIT_TABLE,
        recordId: created.id.toString(),
        newValue: itemAuditSnapshot(created),
      });
      return created;
    });
    await this.recomputeDeliveryDate(order.id);
    this.publishRealtime(item.salesOrderId, 'UPDATED');
    return this.toItemResponseDto(item, await this.resolveItemStage(item));
  }

  async updateItem(
    salesOrderId: string,
    id: string,
    dto: UpdateSalesOrderItemDto,
  ): Promise<SalesOrderItemResponseDto> {
    const order = await this.findOneOrThrow(salesOrderId);
    const cancelledDrafts: CancelledDraft[] = [];
    const updated = await this.prisma.$transaction((tx) =>
      this.updateItemInTx(tx, order, id, dto, cancelledDrafts),
    );
    this.publishRealtime(updated.salesOrderId, 'UPDATED');
    await this.afterDraftsCancelled(
      cancelledDrafts,
      `Sales đổi số bộ dòng ${updated.mfgProduct.factoryCode} của đơn ${order.orderCode}`,
    );
    return this.toItemResponseDto(updated, await this.resolveItemStage(updated));
  }

  /**
   * Huỷ lệnh câu 2 (nghiệp vụ 24/11/2026): khách huỷ hẳn thì Sales tự huỷ dòng đơn (huỷ lệnh SX chỉ huỷ phần sản xuất, đơn bán
   * vẫn sinh dòng SKU mới). Chỉ huỷ được khi: chưa xuất bộ nào, không còn lệnh sản xuất sống (có thì KHSX đề nghị huỷ lệnh
   * trước, Sếp duyệt), không nằm trong booking chưa huỷ. Dòng SKU chưa gom của dòng này gắn cancelledAt để KHSX hết thấy ở Gom
   * đợt cắt. Tính cắt nháp đợt 5 (Quản lý 07/12/2026 câu 6): dòng đang nằm trong nháp chưa tạo lệnh thì nháp tự huỷ (trước đây
   * chặn, bắt KHSX bỏ lượt tính trước).
   */
  async cancelItem(
    salesOrderId: string,
    id: string,
    dto: CancelSalesOrderItemDto,
  ): Promise<SalesOrderItemResponseDto> {
    const order = await this.findOneOrThrow(salesOrderId);
    const userId = this.cls.get('userId');
    if (!userId) throw new BadRequestException('Không xác định được người dùng');
    const reason = dto.reason.trim();
    if (!reason) throw new BadRequestException('Cần ghi lý do huỷ dòng');
    const cancelledDrafts: CancelledDraft[] = [];
    const updated = await this.prisma.$transaction(async (tx) => {
      const item = await this.findItemOrThrow(order.id, id, tx);
      const label = `Dòng ${item.mfgProduct.factoryCode} của đơn ${order.orderCode}`;
      if (item.cancelledAt) throw new ConflictException(`${label} đã huỷ rồi`);
      if (item.shippedQty > 0) {
        throw new ConflictException(`${label} đã xuất ${item.shippedQty} bộ - không huỷ được`);
      }
      const piItems = await tx.productionInvoiceItem.findMany({
        where: { salesOrderItemId: item.id },
        select: { id: true, productionInvoiceId: true, cancelledAt: true },
        orderBy: { id: 'asc' },
      });
      // Cùng khoá với Tính phương án cắt (cutting-batch-solve) - không để 1 lượt tính đang chạy giữ dòng sắp huỷ.
      for (const p of piItems) await lockBusinessKey(tx, `cutting-batch-solve:${p.id}`);
      if (piItems.some((p) => p.productionInvoiceId !== null && p.cancelledAt === null)) {
        throw new ConflictException(
          `${label} đang có lệnh sản xuất - KHSX đề nghị huỷ lệnh (Sếp duyệt) trước, rồi mới huỷ dòng đơn`,
        );
      }
      const openIds = piItems.filter((p) => p.cancelledAt === null).map((p) => p.id);
      const booked = await tx.bookingLine.findFirst({
        where: { salesOrderItemId: item.id, booking: { status: { not: BookingStatus.CANCELLED } } },
        select: { booking: { select: { bookingNo: true } } },
      });
      if (booked) {
        throw new ConflictException(
          `${label} đang nằm trong booking ${booked.booking.bookingNo} - bỏ khỏi booking trước`,
        );
      }
      const now = new Date();
      if (openIds.length > 0) {
        await tx.productionInvoiceItem.updateMany({
          where: { id: { in: openIds }, productionInvoiceId: null },
          data: { cancelledAt: now },
        });
        if (this.cuttingProposals) {
          cancelledDrafts.push(
            ...(await this.cuttingProposals.cancelStaleDraftsForSalesInTx(tx, openIds)),
          );
        }
      }
      const row = await tx.salesOrderItem.update({
        where: { id: item.id },
        data: { cancelledAt: now, cancelledById: userId, cancelReason: reason },
        include: ITEM_INCLUDE,
      });
      // KHSX vừa gom dòng này trong lúc Sales huỷ -> huỷ cả lần huỷ, để KHSX đề nghị huỷ lệnh theo đường chuẩn.
      const pinned = await tx.productionInvoiceItem.findFirst({
        where: { salesOrderItemId: item.id, productionInvoiceId: { not: null }, cancelledAt: null },
        select: { id: true },
      });
      if (pinned) {
        throw new ConflictException(
          `${label} vừa được KHSX gom vào lệnh sản xuất - không huỷ được nữa`,
        );
      }
      await writeAuditLog(auditClient(tx), this.cls, {
        action: AuditAction.UPDATE,
        tableName: ITEM_AUDIT_TABLE,
        recordId: item.id.toString(),
        oldValue: { cancelledAt: null },
        newValue: { cancelledAt: now.toISOString(), cancelReason: reason },
      });
      return row;
    });
    await this.recomputeDeliveryDate(order.id);
    this.publishRealtime(updated.salesOrderId, 'UPDATED');
    await this.afterDraftsCancelled(
      cancelledDrafts,
      `Sales huỷ dòng ${updated.mfgProduct.factoryCode} của đơn ${order.orderCode}`,
    );
    return this.toItemResponseDto(updated, await this.resolveItemStage(updated));
  }

  /** Kiểm + ghi 1 dòng trong transaction của caller (updateItem 1 dòng, update nhiều dòng - K6 16/11). */
  private async updateItemInTx(
    tx: PrismaTx,
    order: { id: bigint; code: string },
    id: string,
    dto: UpdateSalesOrderItemDto,
    cancelledDrafts: CancelledDraft[] = [],
  ): Promise<SalesOrderItemWithProduct> {
    const item = await this.findItemOrThrow(order.id, id, tx);
    if (item.cancelledAt) {
      throw new ConflictException(`Dòng ${item.mfgProduct.factoryCode} đã huỷ - không sửa được`);
    }

    // Medium fix: totalQty trước đây sửa được vô hạn định, kể cả sau khi đã ghim vào
    // ProductionInvoiceItem.quantity (chỉ ghim 1 lần lúc PI được tạo, không tự đồng bộ lại) -
    // sản xuất làm theo số cũ trong khi đơn hàng thực tế đã đổi, không ai được cảnh báo. Join
    // qua CẢ item.salesOrderId (PI gộp, ghim thẳng) LẪN productionInvoice.salesOrderId (PI
    // thường tạo qua resolveProductionInvoice() - xem skus.service.ts, không set field trên item)
    // vì tuỳ đường tạo mà field nào có giá trị.
    const qtyChanged = dto.totalQty !== undefined && dto.totalQty !== item.totalQty;
    if (qtyChanged) {
      // PI item đã nối đúng dòng này (salesOrderItemId) thì chỉ item đó tính; PI item cũ chưa nối
      // dòng nào (salesOrderItemId null) giữ cách dò cũ theo (đơn, sản phẩm).
      // L6 16/11: chỉ chặn khi KHSX ĐÃ gom vào lệnh (productionInvoiceId khác null). Dòng sản xuất tạo sẵn lúc lưu đơn
      // (chưa gom) luôn có, nên chặn theo "có dòng" như trước làm Sales không bao giờ sửa được số lượng.
      const linked = await tx.productionInvoiceItem.findFirst({
        where: {
          mfgProductId: item.mfgProductId,
          productionInvoiceId: { not: null },
          // Huỷ lệnh theo SKU (23/11/2026): dòng SKU đã huỷ chỉ còn là lịch sử của lệnh cũ - không tính.
          cancelledAt: null,
          OR: [
            { salesOrderItemId: item.id },
            { salesOrderItemId: null, salesOrderId: order.id },
            { salesOrderItemId: null, productionInvoice: { salesOrderId: order.id } },
          ],
        },
      });
      if (linked) {
        throw new ConflictException(
          `Sản phẩm ${item.mfgProduct.factoryCode} của đơn hàng ${order.id} đã ghim vào lệnh sản xuất (dòng PI ${linked.id}) - không thể tự sửa số lượng, liên hệ KHSX để xử lý qua quy trình khác`,
        );
      }
    }

    const choiceChanged = dto.wireMaterialId !== undefined || dto.cushionMaterialId !== undefined;
    // LS2 19/11: undefined = giữ nguyên; null/'' = bỏ chọn (ghi NULL); còn lại = id mới.
    const nextChoice = (sent: string | null | undefined, current: bigint | null) =>
      sent === undefined ? (current?.toString() ?? undefined) : sent || undefined;
    if (choiceChanged) {
      await this.assertOptionChoices([
        {
          mfgProductId: item.mfgProductId.toString(),
          wireMaterialId: nextChoice(dto.wireMaterialId, item.wireMaterialId),
          cushionMaterialId: nextChoice(dto.cushionMaterialId, item.cushionMaterialId),
        },
      ]);
      // Sếp đã duyệt lệnh sản xuất của dòng này thì lệnh đã chốt dây/nệm - đổi ở đây không còn tác
      // dụng (mua hàng/xuất đan đọc từ lệnh), nên chặn thay vì để đơn hàng và lệnh lệch nhau.
      const approved = await tx.productionInvoiceItem.findFirst({
        where: { salesOrderItemId: item.id, productionOrder: { isNot: null }, cancelledAt: null },
        select: { id: true },
      });
      if (approved) {
        throw new ConflictException(
          `Dòng ${item.mfgProduct.factoryCode} của đơn hàng ${order.code} đã được duyệt sản xuất - không thể đổi màu dây/vải nệm`,
        );
      }
    }

    const toWrite = (sent: string | null | undefined) =>
      sent === undefined ? undefined : sent ? parseBigIntId(sent) : null;
    const wireMaterialId = toWrite(dto.wireMaterialId);
    const cushionMaterialId = toWrite(dto.cushionMaterialId);
    const updated = await tx.salesOrderItem.update({
      where: { id: item.id },
      data: {
        skuName: dto.skuName,
        totalQty: dto.totalQty,
        status: dto.status,
        deliveryDate: dto.deliveryDate ? new Date(dto.deliveryDate) : undefined,
        wireMaterialId,
        cushionMaterialId,
      },
      include: ITEM_INCLUDE,
    });
    const before = itemAuditSnapshot(item);
    const after = itemAuditSnapshot(updated);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      await writeAuditLog(auditClient(tx), this.cls, {
        action: AuditAction.UPDATE,
        tableName: ITEM_AUDIT_TABLE,
        recordId: item.id.toString(),
        oldValue: before,
        newValue: after,
      });
    }
    if (qtyChanged) {
      // L6 16/11: dòng sản xuất chưa gom đi theo số mới (khi gom, KHSX lấy quantity từ đây).
      // Tính cắt nháp đợt 4 (07/12/2026): dòng đơn có thể đang chia NHIỀU phần chưa gom (phần trước bị từ chối trả về, phần
      // còn lại) - ghi số mới vào mọi phần là nhân đôi số bộ. Khi đó chỉ cộng/trừ phần chênh vào phần sau cùng.
      const open = await tx.productionInvoiceItem.findMany({
        where: { salesOrderItemId: item.id, productionInvoiceId: null, cancelledAt: null },
        select: { id: true, quantity: true },
        orderBy: { id: 'asc' },
      });
      // Cùng khoá với Tính phương án cắt (cutting-batch-solve) - lượt tính không ghim số cũ giữa lúc Sales đổi số.
      for (const o of open) await lockBusinessKey(tx, `cutting-batch-solve:${o.id}`);
      if (open.length > 1) {
        const last = open[open.length - 1];
        const next = last.quantity + (dto.totalQty! - item.totalQty);
        if (next < 1) {
          throw new ConflictException(
            `Dòng ${item.mfgProduct.factoryCode} đang chia ${open.length} phần chờ lên lệnh - giảm ${item.totalQty - dto.totalQty!} bộ thì phần sau cùng (${last.quantity} bộ) không đủ trừ, nhờ KHSX xử lý`,
          );
        }
        await tx.productionInvoiceItem.update({
          where: { id: last.id },
          data: { quantity: next },
        });
      } else {
        await tx.productionInvoiceItem.updateMany({
          where: { salesOrderItemId: item.id, productionInvoiceId: null },
          data: { quantity: dto.totalQty },
        });
      }
      // KHSX vừa gom dòng này trong lúc Sales sửa -> huỷ cả lần sửa, không để đơn và lệnh lệch số.
      const pinned = await tx.productionInvoiceItem.findFirst({
        where: { salesOrderItemId: item.id, productionInvoiceId: { not: null }, cancelledAt: null },
        select: { id: true },
      });
      if (pinned) {
        throw new ConflictException(
          `Dòng ${item.mfgProduct.factoryCode} vừa được KHSX gom vào lệnh sản xuất - không thể sửa số lượng nữa`,
        );
      }
      // Tính cắt nháp đợt 5 (Quản lý 07/12/2026 câu 6): nháp chưa tạo lệnh không còn khớp số mới thì tự huỷ.
      if (this.cuttingProposals) {
        cancelledDrafts.push(
          ...(await this.cuttingProposals.cancelStaleDraftsForSalesInTx(
            tx,
            open.map((o) => o.id),
          )),
        );
      }
    }
    if (choiceChanged) {
      // Giữ bản sao ở dòng lệnh sản xuất (chưa duyệt) khớp với dòng đơn - lệnh chốt từ đó khi duyệt.
      await tx.productionInvoiceItem.updateMany({
        where: { salesOrderItemId: item.id, cancelledAt: null },
        data: { wireMaterialId, cushionMaterialId },
      });
    }
    if (dto.deliveryDate) await this.recomputeDeliveryDate(order.id, tx);
    return updated;
  }

  /**
   * Tạo sẵn ProductionInvoiceItem cho từng dòng PO ngay lúc Sales lưu đơn - GIỮ nguyên mọi máy
   * theo dõi nghiệp vụ (prodApprovalStatus, stages, BOM preview ở "Tối ưu cắt sắt"...) vốn neo
   * trên bảng này. KHÁC trước (2026-08-20): KHÔNG còn bọc sẵn trong 1 ProductionInvoice -
   * productionInvoiceId để NULL. PI tự sinh ngay lúc tạo PO khiến "Lệnh sản xuất mới" của KHSX lộ
   * ra cả đơn hàng chưa xác nhận cọc, chưa chắc chắn về mặt thương mại. Từ nay PI chỉ sinh khi
   * KHSX chủ động gom qua GomDotCatPage ("Xác nhận gộp" gọi mergeItems(), "Tiến hành cắt riêng"
   * gọi claimSolo() - xem production-invoices.service.ts).
   */
  private async createProductionInvoiceItems(order: SalesOrderWithItems): Promise<void> {
    await this.prisma.productionInvoiceItem.createMany({
      data: order.items.map((it) => this.productionInvoiceItemData(order.id, it)),
    });
  }

  /** Dòng sản xuất "chưa gom" cho 1 dòng đơn - dùng chung lúc tạo đơn và lúc thêm dòng (addItem). */
  private productionInvoiceItemData(
    salesOrderId: bigint,
    it: {
      id: bigint;
      mfgProductId: bigint;
      wireMaterialId: bigint | null;
      cushionMaterialId: bigint | null;
      totalQty: number;
      deliveryDate: Date | null;
    },
  ) {
    return {
      productionInvoiceId: null,
      mfgProductId: it.mfgProductId,
      salesOrderId,
      // Nối đúng dòng đơn - 2 dòng cùng SKU khác dây/nệm không còn bị lẫn (xem schema).
      salesOrderItemId: it.id,
      wireMaterialId: it.wireMaterialId,
      cushionMaterialId: it.cushionMaterialId,
      quantity: it.totalQty,
      deliveryDeadline: it.deliveryDate,
    };
  }

  /**
   * Gắn PO vừa tạo vào SKU (PlanForm) đã có sẵn cho đúng sản phẩm này - trường hợp KHSX tạo
   * SKU trước ("Tạo SKU mới"), Sales tham chiếu tới sau khi lên PO (xem PlanForm.salesOrderId
   * doc: "KHSX tạo trước, đơn hàng tham chiếu tới sau"). Chỉ có tác dụng với SKU CHƯA gắn đơn
   * hàng nào (salesOrderId null) - không được ghi đè PO đã gắn từ trước. Nhiều SKU cùng sản
   * phẩm, cùng chưa gắn đơn thì lấy SKU tạo sớm nhất (id nhỏ nhất) - đơn giản, tất định, mirror
   * "SKU độc lập với Sales Order" (skus.service.ts create) - PO chỉ gắn khi có ai đó chủ động
   * chọn, không tự suy luận theo tên khách hàng. productionInvoiceId để NULL (2026-08-20, cùng
   * lý do createProductionInvoiceItems()) - PI gắn sau, lúc KHSX gom.
   */
  private async linkExistingSkus(order: SalesOrderWithItems): Promise<void> {
    for (const item of order.items) {
      const candidate = await this.prisma.planForm.findFirst({
        where: { mfgProductId: item.mfgProductId, salesOrderId: null },
        orderBy: { id: 'asc' },
      });
      if (!candidate) continue;
      await this.prisma.planForm.update({
        where: { id: candidate.id },
        data: { salesOrderId: order.id, productionInvoiceId: null },
      });
    }
  }

  // ─── Shared lookups ─────────────────────────────────────────────────────────

  private async findOneOrThrow(id: string): Promise<SalesOrderWithItems> {
    const bigId = parseBigIntId(id);
    const order = await this.prisma.salesOrder.findUnique({
      where: { id: bigId },
      include: { customer: true, items: { include: ITEM_INCLUDE } },
    });
    if (!order) {
      throw new NotFoundException(`Không tìm thấy đơn hàng ${id}`);
    }
    return order;
  }

  private async findItemOrThrow(
    salesOrderId: bigint,
    id: string,
    db: PrismaServiceType | PrismaTx = this.prisma,
  ): Promise<SalesOrderItemWithProduct> {
    const idBigId = parseBigIntId(id);
    const item = await db.salesOrderItem.findUnique({
      where: { id: idBigId },
      include: ITEM_INCLUDE,
    });
    if (!item || item.salesOrderId !== salesOrderId) {
      throw new NotFoundException(`Không tìm thấy dòng ${id} của đơn hàng ${salesOrderId}`);
    }
    return item;
  }

  private async assertProductsExist(items: { mfgProductId: string }[]): Promise<void> {
    for (const it of items) {
      const bigId = parseBigIntId(it.mfgProductId);
      const product = await this.prisma.mfgProduct.findUnique({ where: { id: bigId } });
      if (!product) {
        throw new NotFoundException(`Không tìm thấy sản phẩm ${it.mfgProductId}`);
      }
    }
  }

  /**
   * Loại dây/nệm của từng dòng phải khớp danh sách tick trong định mức ĐÃ DUYỆT (BomRevision
   * ACTIVE) của sản phẩm: SKU có tick loại nào thì bắt buộc chọn đúng 1 trong số đó; SKU không có
   * tick loại nào thì không được gửi. Đơn không chọn gì (SKU chưa khai tick) chạy như trước.
   */
  private async assertOptionChoices(
    items: { mfgProductId: string; wireMaterialId?: string; cushionMaterialId?: string }[],
  ): Promise<void> {
    const productIds = [...new Set(items.map((it) => parseBigIntId(it.mfgProductId)))];
    const rows = await this.prisma.bomOption.findMany({
      where: {
        bomRevision: { mfgProductId: { in: productIds }, status: BomRevisionStatus.ACTIVE },
      },
      select: { kind: true, materialId: true, bomRevision: { select: { mfgProductId: true } } },
    });
    const optionsOf = (productId: bigint, kind: BomOptionKind) =>
      new Set(
        rows
          .filter((r) => r.kind === kind && r.bomRevision.mfgProductId === productId)
          .map((r) => r.materialId.toString()),
      );

    for (const it of items) {
      const productId = parseBigIntId(it.mfgProductId);
      // Trả phần đuôi câu lỗi (null = hợp lệ); mã SKU tra lúc cần ném lỗi, không lộ id số.
      const check = (
        label: string,
        options: Set<string>,
        chosen: string | undefined,
      ): string | null => {
        if (options.size === 0) {
          return chosen ? ` không có lựa chọn ${label} trong định mức - bỏ trống ${label}` : null;
        }
        if (!chosen) return `: bắt buộc chọn ${label}`;
        if (!options.has(parseBigIntId(chosen).toString())) {
          return `: ${label} đã chọn không nằm trong định mức đã duyệt của sản phẩm`;
        }
        return null;
      };
      const problem =
        check('màu dây', optionsOf(productId, BomOptionKind.WIRE), it.wireMaterialId) ??
        check(
          'màu vải nệm / vải sofa',
          optionsOf(productId, BomOptionKind.CUSHION),
          it.cushionMaterialId,
        );
      if (problem) {
        const product = await this.prisma.mfgProduct.findUnique({
          where: { id: productId },
          select: { factoryCode: true },
        });
        throw new BadRequestException(`SKU ${product?.factoryCode ?? 'này'}${problem}`);
      }
    }
  }

  /** deliveryDate của đơn = deliveryDate xa nhất trong các dòng SKU - mirror SalesPO mock. */
  private maxDeliveryDate(items: { deliveryDate?: string }[]): Date | undefined {
    const dates = items.map((it) => it.deliveryDate).filter((d): d is string => !!d);
    if (dates.length === 0) return undefined;
    return new Date(dates.sort().at(-1)!);
  }

  private async recomputeDeliveryDate(
    salesOrderId: bigint,
    db: PrismaServiceType | PrismaTx = this.prisma,
  ): Promise<void> {
    const items = await db.salesOrderItem.findMany({
      // Huỷ lệnh câu 2: dòng Sales đã huỷ không còn quyết định hạn giao của đơn.
      where: { salesOrderId, cancelledAt: null },
      select: { deliveryDate: true },
    });
    const dates = items.map((it) => it.deliveryDate).filter((d): d is Date => !!d);
    if (dates.length === 0) return;
    const deliveryDate = new Date(Math.max(...dates.map((d) => d.getTime())));
    await db.salesOrder.update({ where: { id: salesOrderId }, data: { deliveryDate } });
  }

  /**
   * Suy "Chi tiết sản xuất" của từng dòng đơn từ dữ liệu sản xuất THẬT (2026-09-24). Trước đây
   * trả thẳng cột SalesOrderItem.status - cột này chỉ được set LEN_KE_HOACH lúc tạo đơn, không
   * luồng nghiệp vụ nào (duyệt lệnh SX, Phôi/Hàn/Sơn, Đan, Chuyền kiểm, Đóng gói) ghi lại nên mọi
   * đơn hiện "Lên kế hoạch" vĩnh viễn. Cột vẫn giữ trong DB nhưng KHÔNG còn là nguồn hiển thị.
   *
   * Mốc của 1 PI item (lấy mốc cao nhất đã có dấu vết):
   * - chưa có ProductionOrder (Sếp chưa duyệt)                     -> LEN_KE_HOACH
   * - có ProductionOrder, xưởng chưa làm gì                        -> MUA_HANG
   * - floorStage != PENDING hoặc có CutBundle/ProductionBatch      -> KHUNG_CO_KHI
   * - có WeavingIssue/WeavingReceipt                               -> DAN
   * - có TransferCheckResult                                       -> CHUYEN_KIEM
   * - có PackagingRecord/PackagingIssue                            -> DONG_GOI
   * - SUM(PackagingRecord.boxesPacked) >= ProductionOrder.quantity
   *   VÀ floorStage = FINISHED (QLSX bấm "Kết thúc")              -> HOAN_THANH
   * Quyết định nghiệp vụ 2026-09-24: cần ĐỦ CẢ HAI - đóng gói đủ mà QLSX chưa bấm Kết thúc vẫn
   * là DONG_GOI; bấm Kết thúc mà chưa đóng gói đủ thì giữ mốc đang làm (Kết thúc không kiểm tra
   * tiến độ, xem enum ProductionOrderFloorStage).
   * 1 dòng đơn khớp nhiều PI item (hiếm) thì lấy mốc CHẬM NHẤT. Batch theo cả trang, không N+1.
   */
  private async resolveStages(
    piItems: PiItemForStage[],
  ): Promise<Map<string, SalesOrderItemStatus>> {
    const result = new Map<string, SalesOrderItemStatus>();
    if (piItems.length === 0) return result;

    const piItemIds = piItems.map((it) => it.id);
    const poIds = piItems.flatMap((it) => (it.productionOrder ? [it.productionOrder.id] : []));
    const byPo = { productionOrderId: { in: poIds } };
    const [batches, bundles, weavingIssues, weavingReceipts, checks, packed, packIssues] =
      await Promise.all([
        this.prisma.productionBatch.groupBy({ by: ['productionOrderId'], where: byPo }),
        this.prisma.cutBundle.groupBy({ by: ['productionOrderId'], where: byPo }),
        this.prisma.weavingIssue.groupBy({ by: ['productionOrderId'], where: byPo }),
        this.prisma.weavingReceipt.groupBy({ by: ['productionOrderId'], where: byPo }),
        this.prisma.transferCheckResult.groupBy({
          by: ['productionInvoiceItemId'],
          where: { productionInvoiceItemId: { in: piItemIds } },
        }),
        this.prisma.packagingRecord.groupBy({
          by: ['productionInvoiceItemId'],
          where: { productionInvoiceItemId: { in: piItemIds } },
          _sum: { boxesPacked: true },
        }),
        this.prisma.packagingIssue.groupBy({ by: ['productionOrderId'], where: byPo }),
      ]);
    const poSet = (...groups: { productionOrderId: bigint | null }[][]) =>
      new Set(groups.flat().map((r) => String(r.productionOrderId)));
    const framePo = poSet(batches, bundles);
    const weavingPo = poSet(weavingIssues, weavingReceipts);
    const packIssuePo = poSet(packIssues);
    const checkedItem = new Set(checks.map((c) => String(c.productionInvoiceItemId)));
    const packedByItem = new Map(
      packed.map((p) => [String(p.productionInvoiceItemId), p._sum.boxesPacked ?? 0]),
    );

    for (const it of piItems) {
      const orderId = it.salesOrderId ?? it.productionInvoice?.salesOrderId;
      if (orderId == null) continue;
      const po = it.productionOrder;
      let stage: SalesOrderItemStatus = SalesOrderItemStatus.LEN_KE_HOACH;
      if (po) {
        const poId = String(po.id);
        const itemId = String(it.id);
        const packedQty = packedByItem.get(itemId) ?? 0;
        const packedFull = po.quantity > 0 && packedQty >= po.quantity;
        if (packedFull && po.floorStage === ProductionOrderFloorStage.FINISHED) {
          stage = SalesOrderItemStatus.HOAN_THANH;
        } else if (packedQty > 0 || packIssuePo.has(poId)) stage = SalesOrderItemStatus.DONG_GOI;
        else if (checkedItem.has(itemId)) stage = SalesOrderItemStatus.CHUYEN_KIEM;
        else if (weavingPo.has(poId)) stage = SalesOrderItemStatus.DAN;
        else if (po.floorStage !== ProductionOrderFloorStage.PENDING || framePo.has(poId)) {
          stage = SalesOrderItemStatus.KHUNG_CO_KHI;
        } else stage = SalesOrderItemStatus.MUA_HANG;
      }
      // PI item đã nối dòng đơn thì khoá theo dòng; chưa nối (dữ liệu cũ) mới dồn theo (đơn, sản phẩm).
      const key =
        it.salesOrderItemId != null
          ? itemStageKey(it.salesOrderItemId)
          : stageKey(orderId, it.mfgProductId);
      const prev = result.get(key);
      if (!prev || STAGE_ORDER.indexOf(stage) < STAGE_ORDER.indexOf(prev)) result.set(key, stage);
    }
    return result;
  }

  /**
   * Mã PI (đã gộp vào PI thật - productionInvoiceId != null) của từng đơn, khoá theo id đơn. Cùng cách
   * xác định đơn của PI item với resolveStages() (salesOrderId của item, rơi về PI vỏ 1-1). 1 đơn có thể
   * nằm trong NHIỀU PI (PI gộp, hoặc các SKU tách PI khác nhau) nên trả về danh sách, sắp theo mã.
   */
  private resolvePiCodes(piItems: PiItemForStage[]): Map<string, string[]> {
    const byOrder = new Map<string, Set<string>>();
    for (const it of piItems) {
      if (it.productionInvoiceId == null || !it.productionInvoice) continue;
      const orderId = it.salesOrderId ?? it.productionInvoice.salesOrderId;
      if (orderId == null) continue;
      const key = orderId.toString();
      const codes = byOrder.get(key) ?? new Set<string>();
      codes.add(it.productionInvoice.code);
      byOrder.set(key, codes);
    }
    return new Map([...byOrder].map(([k, v]) => [k, [...v].sort()]));
  }

  /** PI item của các đơn - OR 2 đường nối, mirror updateItem()/countMergedProductionInvoiceItems(). */
  private async loadPiItems(orderIds: bigint[]): Promise<PiItemForStage[]> {
    if (orderIds.length === 0) return [];
    return this.prisma.productionInvoiceItem.findMany({
      where: {
        // Huỷ lệnh theo SKU (23/11/2026): giai đoạn dòng đơn đọc từ dòng SKU đang chạy (dòng mới cấp sau huỷ), bỏ dòng đã huỷ.
        cancelledAt: null,
        OR: [
          { salesOrderId: { in: orderIds } },
          { productionInvoice: { salesOrderId: { in: orderIds } } },
        ],
      },
      select: PI_ITEM_FOR_STAGE_SELECT,
    });
  }

  private async resolveItemStage(item: SalesOrderItemWithProduct): Promise<SalesOrderItemStatus> {
    const stages = await this.resolveStages(await this.loadPiItems([item.salesOrderId]));
    return stageOfItem(stages, item);
  }

  /**
   * Đếm số ĐƠN (khác nhau) "sẵn sàng giao nhưng chưa giao" (Phase 4 "việc chờ tôi", mục 6.3, badge Sales
   * "Quản lí đơn hàng"; khớp chip lọc "Sẵn sàng giao" theo đơn trên màn): đơn còn hoạt động (chưa xoá mềm,
   * `isActive` = true) có ít nhất 1 dòng SKU chưa huỷ (`cancelledAt` null), chưa giao hết và đang ở giai đoạn
   * Đóng gói / Hoàn thành. PHẢI tái dùng `resolveStages()`/`loadPiItems()` ở trên, KHÔNG được lọc thẳng
   * `SalesOrderItem.status` (cột đó đứng yên ở LEN_KE_HOACH vĩnh viễn - xem doc comment
   * resolveStages(), sẽ luôn trả về 0 nếu lọc theo cột đó). "Chưa giao" = `shippedQty < totalQty`
   * (cột thật, cập nhật bởi shipItem() - so sánh field-vs-field nên lọc ở tầng ứng dụng thay vì
   * Prisma `where`, quy mô dữ liệu đơn hàng của nhà máy này đủ nhỏ để không cần raw SQL riêng).
   */
  async countReadyToShip(): Promise<number> {
    const items = await this.prisma.salesOrderItem.findMany({
      where: { cancelledAt: null, salesOrder: { is: { isActive: true, deletedAt: null } } },
      select: {
        id: true,
        salesOrderId: true,
        mfgProductId: true,
        totalQty: true,
        shippedQty: true,
      },
    });
    const pending = items.filter((it) => it.shippedQty < it.totalQty);
    if (pending.length === 0) return 0;

    const orderIds = [...new Set(pending.map((it) => it.salesOrderId))];
    const stages = await this.resolveStages(await this.loadPiItems(orderIds));
    const readyOrders = new Set<string>();
    for (const it of pending) {
      const stage = stageOfItem(stages, it);
      if (stage === SalesOrderItemStatus.DONG_GOI || stage === SalesOrderItemStatus.HOAN_THANH) {
        readyOrders.add(it.salesOrderId.toString());
      }
    }
    return readyOrders.size;
  }

  private toResponseDto(
    order: SalesOrderWithItems,
    deleteBlockedReason: string | null,
    stages: Map<string, SalesOrderItemStatus>,
    piCodes: Map<string, string[]> = new Map(),
    cancelHistory: Map<string, SalesOrderItemCancelHistoryDto[]> = new Map(),
  ): SalesOrderResponseDto {
    return new SalesOrderResponseDto({
      id: order.id.toString(),
      code: order.code,
      orderCode: order.orderCode,
      customerId: order.customerId.toString(),
      customerName: order.customer.name,
      orderDate: order.orderDate,
      deliveryDate: order.deliveryDate,
      depositAmount: order.depositAmount.toNumber(),
      depositConfirmed: order.depositConfirmed,
      paidAmount: order.paidAmount.toNumber(),
      attachmentName: order.attachmentName,
      attachmentUrl: order.attachmentUrl,
      note: order.note,
      isActive: order.isActive,
      deleteBlockedReason,
      piCodes: piCodes.get(order.id.toString()) ?? [],
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
      items: order.items.map((it) =>
        this.toItemResponseDto(it, stageOfItem(stages, it), cancelHistory.get(it.id.toString())),
      ),
    });
  }

  private toItemResponseDto(
    item: SalesOrderItemWithProduct,
    status: SalesOrderItemStatus,
    cancelHistory: SalesOrderItemCancelHistoryDto[] = [],
  ): SalesOrderItemResponseDto {
    return new SalesOrderItemResponseDto({
      id: item.id.toString(),
      salesOrderId: item.salesOrderId.toString(),
      mfgProductId: item.mfgProductId.toString(),
      factoryCode: item.mfgProduct.factoryCode,
      skuName: item.skuName,
      containerLoad: toContainerLoadDto(item.mfgProduct),
      totalQty: item.totalQty,
      shippedQty: item.shippedQty,
      status,
      deliveryDate: item.deliveryDate,
      wireMaterial: item.wireMaterial ? toMaterialChoiceRef(item.wireMaterial) : null,
      cushionMaterial: item.cushionMaterial ? toMaterialChoiceRef(item.cushionMaterial) : null,
      cancelledAt: item.cancelledAt,
      cancelReason: item.cancelReason,
      cancelHistory,
    });
  }

  /**
   * 01/12/2026 (quản lý trả lời QA 30/11): các lần Sếp duyệt huỷ LỆNH của từng dòng đơn (khác "Sales huỷ dòng"), để Sales thấy dòng
   * từng bị huỷ lệnh và vì sao. Đường nối: dòng đơn -> dòng SKU (salesOrderItemId) -> lệnh SX -> đề nghị huỷ APPROVED; dòng thay
   * thế vẫn mang cùng salesOrderItemId nên một dòng đơn có thể có nhiều lần. MỘT truy vấn cho cả trang (không N+1), mới nhất
   * đứng đầu. Không cần cột mới.
   */
  private async loadCancelHistory(
    itemIds: bigint[],
  ): Promise<Map<string, SalesOrderItemCancelHistoryDto[]>> {
    const result = new Map<string, SalesOrderItemCancelHistoryDto[]>();
    if (itemIds.length === 0) return result;
    const rows = await this.prisma.productionOrderCancelRequest.findMany({
      where: {
        status: 'APPROVED',
        productionOrder: { productionInvoiceItem: { salesOrderItemId: { in: itemIds } } },
      },
      select: {
        id: true,
        reason: true,
        decisionNote: true,
        decidedAt: true,
        replacementItem: { select: { lsxCode: true } },
        productionOrder: {
          select: {
            poNumber: true,
            quantity: true,
            productionInvoiceItem: {
              select: {
                salesOrderItemId: true,
                lsxCode: true,
                productionInvoice: { select: { code: true } },
              },
            },
          },
        },
      },
      orderBy: { decidedAt: 'desc' },
    });
    for (const r of rows) {
      const pii = r.productionOrder.productionInvoiceItem;
      if (pii.salesOrderItemId == null || r.decidedAt == null) continue;
      const key = pii.salesOrderItemId.toString();
      const list = result.get(key) ?? [];
      list.push({
        requestId: r.id.toString(),
        lenhCode: cancelLenhCode({
          lsxCode: pii.lsxCode,
          replacementLsxCode: r.replacementItem?.lsxCode,
          invoiceCode: pii.productionInvoice?.code,
          poNumber: r.productionOrder.poNumber,
        }),
        cancelledAt: r.decidedAt,
        reason: r.reason,
        decisionNote: r.decisionNote ?? null,
        quantity: r.productionOrder.quantity,
      });
      result.set(key, list);
    }
    return result;
  }
}
