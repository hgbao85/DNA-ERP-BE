import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { warehouseNameOf } from '../../common/utils/warehouse-label.util';
import { ClsService } from 'nestjs-cls';
import { auditEvent } from '../../common/utils/audit-event.util';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import {
  AuditAction,
  IssueSlipLineKind,
  MaterialYieldIssueStatus,
  Prisma,
  ProductionOrder,
  StockLedgerRefType,
} from '../../generated/prisma/client';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import {
  DEFAULT_COUNTABLE_UNITS,
  isSteelBarMaterial,
  materialRoundsUp,
} from '../../common/utils/countable-unit.util';
import { fmtVnQty, issueCap, issueCapFromTotal } from '../../common/utils/count-qty.util';
import { draftSlipKey, loadDraftSlipQty } from '../../common/utils/issue-slip-draft.util';
import { Paginated } from '../../common/dto/paginated-response.dto';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import {
  assertItemPiHasActiveFloor,
  assertItemPiHasActiveFloorLocked,
  type FloorGateOptions,
} from '../../common/utils/floor-gate.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { isCancelledOrder } from '../../common/utils/cancelled-order.util';
import { paginate } from '../../common/utils/paginate.util';
import {
  loadSkuPriorityHoldback,
  SiblingOrder,
  skuHoldbackMessage,
} from '../stock/sku-priority.util';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { RealtimeEntity, RealtimeEntityAction } from '../../realtime/realtime.contract';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { WorkshopWarehouseResolver } from '../stock/workshop-warehouse.util';
import { CreateMaterialYieldIssueDto } from './dto/create-material-yield-issue.dto';
import { ListMaterialYieldIssuesQueryDto } from './dto/list-material-yield-issues-query.dto';
import { MaterialYieldIssuePlanItemResponseDto } from './dto/material-yield-issue-plan-item-response.dto';
import { MaterialYieldIssueResponseDto } from './dto/material-yield-issue-response.dto';
import { ReceiveMaterialYieldIssueDto } from './dto/receive-material-yield-issue.dto';

const MATERIAL_YIELD_ISSUE_INCLUDE = {
  productionOrder: {
    include: {
      productionInvoiceItem: {
        select: {
          salesOrder: { select: { orderCode: true } },
          productionInvoice: { select: { code: true } },
          productionInvoiceId: true,
        },
      },
    },
  },
  material: { include: { warehouse: true } },
} satisfies Prisma.MaterialYieldIssueInclude;

export type MaterialYieldIssueRow = Prisma.MaterialYieldIssueGetPayload<{
  include: typeof MATERIAL_YIELD_ISSUE_INCLUDE;
}>;

/// Kho ảo cố định (protected-warehouse-codes.constant.ts) - cùng điểm đến STEEL_ISSUE/
/// MATERIAL_ISSUE dùng cho mọi luồng "tiêu hao tại xưởng".
const PRODUCTION_WAREHOUSE_CODE = 'PRODUCTION';

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4 + 0;

/** Số còn lập phiếu trong kế hoạch: hàng đếm làm tròn lên PHẦN CÒN LẠI (base = định mức − đã xuất) TRƯỚC, rồi mới trừ phiếu chờ ký (23/12/2026); số âm (vượt thật) giữ nguyên để không giấu bất thường. Cùng cách với material-issues / packaging-issues. */
const planRemaining = (
  required: number,
  issued: number,
  pending: number,
  countable: boolean,
): number =>
  countable && round4(required - issued) > 0
    ? round4(issueCapFromTotal(required, issued, true) - pending)
    : round4(required - issued - pending);

/**
 * Xuất kho nguyên liệu thô Vật tư thành phẩm (Sắt La → Pat, Thanh nhôm → chân nhôm) cho Phôi -
 * thêm 2026-09-04, mirror MaterialIssuesService (KHÔNG mirror SteelIssuesService): xuất TỰ DO theo
 * định mức PieceMaterialYield, KHÔNG cần qua bước đề xuất/duyệt phương án trước (khác Sắt bắt buộc
 * CuttingProposal đã duyệt - Sắt La/thanh nhôm không có bài toán tối ưu cắt cần solver giải).
 *
 * KHÁC MaterialIssue: kho nguồn KHÔNG phải hằng số cố định (MATERIAL_WAREHOUSE_CODE) mà lấy TỪ
 * `Material.warehouseId` của chính material đó - mỗi material Vật tư thành phẩm tự có kho riêng
 * (đúng cách ProductionBatchesService.postMaterialYieldConsumeEntry() CŨ từng làm, nay đã xoá hàm
 * đó để tránh trừ tồn 2 lần - đây là điểm trừ tồn DUY NHẤT còn lại cho Vật tư thành phẩm).
 *
 * State machine chỉ ISSUED -> RECEIVED (không qua AWAITING_QC/QC_PASSED như SteelIssue) - KCS xảy
 * ra ở bước "Chốt & gửi KCS" (ProductionBatchesService.create(), đã có từ trước), không phải ở đây.
 */
export interface PreparedMaterialYieldIssue {
  order: ProductionOrder;
  materialBigId: bigint;
  materialName: string;
  /** Kho thật (đã đổi theo xưởng của lệnh). */
  warehouse: { id: bigint; code: string };
  dto: CreateMaterialYieldIssueDto;
  /** Vật tư tính theo đơn vị đếm (22/12/2026): trần xuất = ceil(phần còn lại). Thiếu = false. */
  countable?: boolean;
}

@Injectable()
export class MaterialYieldIssuesService {
  private readonly logger = new Logger(MaterialYieldIssuesService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly stockLedgerService: StockLedgerService,
    private readonly stockReservationsService: StockReservationsService,
    private readonly notifications: NotificationsService,
    private readonly realtime: RealtimeService,
    private readonly cls: ClsService<AppClsStore>,
    // Danh sách đơn vị đếm (22/12/2026). @Optional để test cũ dựng service không có vẫn chạy (dùng danh sách mặc định).
    @Optional() private readonly countableUnits?: CountableUnitsService,
  ) {}

  private async countableList(): Promise<readonly string[]> {
    return this.countableUnits ? await this.countableUnits.list() : DEFAULT_COUNTABLE_UNITS;
  }

  /** Phát realtime SAU KHI transaction đã commit (xem RealtimeService). */
  private publishRealtime(
    entity: RealtimeEntity,
    entityId: bigint | string,
    action: RealtimeEntityAction,
    actorId: string | null,
  ): void {
    this.realtime.publishEntityChanged({ entity, entityId, action, actorId });
  }

  /** Best-effort NGOÀI transaction - cùng lý do kỹ thuật đã ghi ở nhiều nơi khác (mục 15.2/16.2/
   *  17.2/19.2/22.2 changelog notification). */
  private async notifyMaterialYieldIssueToPhoi(
    issue: MaterialYieldIssueRow,
    piCode: string,
  ): Promise<void> {
    try {
      await this.notifications.emit('MATERIAL_YIELD_ISSUE_TO_PHOI', {
        entityId: issue.id.toString(),
        params: {
          piCode,
          materialCode: issue.material.code,
          materialName: issue.material.name,
          qty: issue.issuedQty.toNumber(),
          unit: issue.material.unit,
          unitLabel: issue.material.unit,
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to create MATERIAL_YIELD_ISSUE_TO_PHOI notification (entity ${issue.id}): ${(error as Error).message}`,
      );
    }
  }

  private async resolveMaterialYieldIssueToPhoi(entityId: bigint): Promise<void> {
    try {
      await this.notifications.resolve({
        entityType: 'MATERIAL_YIELD_ISSUE',
        entityId: entityId.toString(),
        types: ['MATERIAL_YIELD_ISSUE_TO_PHOI'],
      });
    } catch (error) {
      this.logger.error(
        `Failed to resolve MATERIAL_YIELD_ISSUE_TO_PHOI (entity ${entityId}): ${(error as Error).message}`,
      );
    }
  }

  async create(
    productionOrderId: string,
    dto: CreateMaterialYieldIssueDto,
    issuedById: string,
    warehouseScope: string | null,
    idempotencyKey?: string,
  ): Promise<MaterialYieldIssueResponseDto> {
    if (idempotencyKey) {
      const existing = await this.prisma.materialYieldIssue.findUnique({
        where: { idempotencyKey },
        include: MATERIAL_YIELD_ISSUE_INCLUDE,
      });
      if (existing) {
        // Vẫn gọi lại postLedgerEntry() (retry-safety, cùng idiom MaterialIssuesService.create()) -
        // postEntry() tự resolve-or-return theo idempotencyKey riêng, an toàn gọi lại nhiều lần.
        // Nếu KHÔNG gọi lại: request đầu tạo materialYieldIssue thành công nhưng lỡ mất mạng TRƯỚC
        // khi ghi StockLedger, request retry sau sẽ thấy `existing` và trả về luôn - StockLedger
        // vĩnh viễn không bao giờ được ghi cho đợt đó.
        await this.postLedgerEntry(existing, issuedById);
        return this.toResponseDto(existing);
      }
    }

    const prepared = await this.prepareIssue(productionOrderId, dto, warehouseScope);
    const created = await this.prisma.$transaction((tx) =>
      this.createInTx(tx, prepared, issuedById, idempotencyKey),
    );
    await this.afterCreate(created, issuedById);
    return this.toResponseDto(created);
  }

  /** Kiểm ngoài transaction - dùng chung cho phiếu XK (IssueSlipsService, 09/11/2026). */
  async prepareIssue(
    productionOrderId: string,
    dto: CreateMaterialYieldIssueDto,
    warehouseScope: string | null,
    gate: FloorGateOptions = {},
  ): Promise<PreparedMaterialYieldIssue> {
    const order = await this.findOrderOrThrow(productionOrderId);
    await assertItemPiHasActiveFloor(
      this.prisma,
      order.productionInvoiceItemId,
      'xuất vật tư',
      gate,
    );
    const materialBigId = parseBigIntId(dto.materialId);
    const material = await this.prisma.material.findUnique({
      where: { id: materialBigId },
      include: { warehouse: true, materialGroup: { select: { systemKey: true } } },
    });
    if (!material) {
      throw new NotFoundException(`Không tìm thấy vật tư ${dto.materialId}`);
    }
    if (!material.warehouse || !material.warehouseId) {
      throw new BadRequestException(
        `Vật tư ${material.name} chưa được gán kho - báo Admin cấu hình trước khi xuất`,
      );
    }
    // Đợt 7 (chia 9 kho): vật tư Phôi của lệnh xưởng Phước An xuất từ kho Phôi Phước An.
    const orderPi = await this.prisma.productionInvoiceItem.findUniqueOrThrow({
      where: { id: order.productionInvoiceItemId },
      select: { productionInvoiceId: true },
    });
    const realWarehouse = await new WorkshopWarehouseResolver(this.prisma).resolveIssueForPi(
      material.warehouse,
      orderPi.productionInvoiceId,
    );
    await this.assertWarehouseScope(warehouseScope, realWarehouse.code);
    return {
      order,
      materialBigId,
      materialName: material.name,
      warehouse: { id: realWarehouse.id, code: realWarehouse.code },
      dto,
      countable: materialRoundsUp(
        {
          unit: material.unit,
          purchaseRoundUp: material.purchaseRoundUp,
          isSteelBar: isSteelBarMaterial({
            groupSystemKey: material.materialGroup?.systemKey,
            steelSubGroup: material.steelSubGroup,
          }),
        },
        await this.countableList(),
      ),
    };
  }

  /** Rà soát 18/12/2026: khoá của (lệnh, vật tư) - cùng khoá createInTx() để lập phiếu và xác nhận phiếu đi tuần tự. */
  slipQuotaKey(p: PreparedMaterialYieldIssue): string {
    return `material-yield-issue:${p.order.id}:${p.materialBigId}`;
  }

  /** Rà soát 18/12/2026: số còn xuất theo định mức lúc LẬP phiếu XK = định mức - đã xuất (cùng cách tính createInTx()). */
  async remainingQuotaInTx(tx: PrismaTx, p: PreparedMaterialYieldIssue): Promise<number> {
    const requiredQty = await this.resolveRequiredQty(
      tx,
      p.order.bomRevisionId,
      p.materialBigId,
      p.order.quantity,
    );
    const issuedSoFar = await this.sumIssued(tx, p.order.id, p.materialBigId);
    // Hàng đếm (22/12/2026): xuất tới ceil(phần còn lại); trần này dùng cho cả lập phiếu XK (assertSlipQuotasInTx).
    return issueCapFromTotal(requiredQty, issuedSoFar, p.countable ?? false);
  }

  /** Ghi 1 lần xuất TRONG transaction của người gọi. */
  async createInTx(
    tx: PrismaTx,
    p: PreparedMaterialYieldIssue,
    issuedById: string,
    idempotencyKey?: string,
    gate: FloorGateOptions = {},
  ): Promise<MaterialYieldIssueRow> {
    const { order, materialBigId, dto } = p;
    const material = { name: p.materialName };
    const materialWarehouseId = p.warehouse.id;
    {
      // Khoá advisory theo (order, material) - đọc-rồi-ghi (plannedQty/sumIssued) không transaction/
      // lock sẽ có khe TOCTOU khi 2 người cùng xuất gần đồng thời, cùng idiom
      // MaterialIssuesService.create() (lockBusinessKey ở đó).
      await lockBusinessKey(tx, `material-yield-issue:${order.id}:${materialBigId}`);
      await assertItemPiHasActiveFloorLocked(
        tx,
        order.productionInvoiceItemId,
        'xuất vật tư',
        gate,
      );

      const requiredQty = await this.resolveRequiredQty(
        tx,
        order.bomRevisionId,
        materialBigId,
        order.quantity,
      );
      const issuedSoFar = await this.sumIssued(tx, order.id, materialBigId);
      const remaining = requiredQty - issuedSoFar;
      const countable = p.countable ?? false;
      const cap = issueCapFromTotal(requiredQty, issuedSoFar, countable);
      if (dto.issuedQty > cap) {
        throw new BadRequestException(
          `Số lượng xuất (${fmtVnQty(dto.issuedQty)}) vượt quá số lượng còn có thể xuất cho vật tư ${material.name} ` +
            `(định mức ${fmtVnQty(requiredQty)}, đã xuất ${fmtVnQty(issuedSoFar)}, còn ${fmtVnQty(cap)}` +
            (countable && cap !== remaining && cap > 0
              ? ` (phần còn lại theo định mức ${fmtVnQty(remaining)}, được xuất làm tròn lên)`
              : '') +
            ')',
        );
      }

      // Đính chính audit độc lập 28/08 (Nghiêm trọng #4) - trước đây hàm này chỉ so với định mức
      // BOM (requiredQty) ở trên, KHÔNG hề đọc stock_quant: chỉ cần định mức còn "chưa xuất đủ" là
      // ghi sổ vô điều kiện dù kho vật lý = 0 (vd hàng đặt mua chưa kịp về). Cùng lớp kiểm tra + cùng
      // khoá FOR UPDATE mà MaterialIssuesService.create() đã có (Vấn đề #1 audit 26/08) - module này
      // ra đời sau (2026-09-04) nhưng bị bỏ sót không mirror lại phần đó. getAvailableQty() (không
      // tự trừ tay) để không giành tồn với chuyển kho nội bộ đang giữ chỗ vật tư này.
      const [stockRow] = await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
        SELECT "qty" FROM "stock_quant"
        WHERE "warehouseId" = ${materialWarehouseId} AND "materialId" = ${materialBigId}
          AND "stockLengthMm" = 0 AND "spec" = ''
        FOR UPDATE
      `;
      // HS3 rà soát 18/11: đọc đúng ô bút toán ghi (chiều dài 0, quy cách rỗng) - cùng K1 16/11 (vật tư có thêm ô chiều dài
      // khác, vd 6000 = 50 và ô 0 = 0: trước đây kiểm thấy 50 rồi cho xuất, ô 0 âm).
      const onHand = stockRow?.qty.toNumber() ?? 0;
      // Chỉ trừ giữ chỗ của PI KHÁC (2026-10-27, thay cho ownPiRemaining cộng-lại cũ chỉ phủ
      // PRODUCTION_INVOICE và loại cả đề xuất mua của PI khác) - cùng lý do MaterialIssuesService.
      // create(). Xem doc comment getAvailableQty().
      const piItem = await tx.productionInvoiceItem.findUniqueOrThrow({
        where: { id: order.productionInvoiceItemId },
        select: { productionInvoiceId: true },
      });
      const availableQty = await this.stockReservationsService.getAvailableQty(
        tx,
        materialWarehouseId,
        materialBigId,
        onHand,
        undefined,
        piItem.productionInvoiceId!,
      );
      // Hàng đếm: so ceil(khả dụng) VÀ tồn thật (22/12/2026).
      const availableCap = countable
        ? Math.min(issueCap(availableQty, true), onHand)
        : availableQty;
      if (dto.issuedQty > availableCap) {
        throw new ConflictException(
          `Tồn kho khả dụng (${fmtVnQty(availableQty)}) không đủ xuất ${fmtVnQty(dto.issuedQty)} cho vật tư ${material.name} - kiểm tra lại tồn kho thực tế trước khi xuất`,
        );
      }
      // YC11: chừa phần SKU cần sớm hơn trong cùng lệnh gộp còn cần - xem sku-priority.util.ts.
      const holdback = await loadSkuPriorityHoldback(tx, {
        orderId: order.id,
        productionInvoiceItemId: order.productionInvoiceItemId,
        productionInvoiceId: piItem.productionInvoiceId!,
        materialId: materialBigId,
        remainingOf: (sib) => this.remainingForSibling(tx, sib, materialBigId),
      });
      if (holdback.qty > 0 && dto.issuedQty > availableQty - holdback.qty) {
        throw new ConflictException(
          skuHoldbackMessage(holdback, availableQty, dto.issuedQty, material.name),
        );
      }

      // 07/12/2026 (Quản lý chốt gộp xuất + nhận, cả Sắt La / thanh nhôm): chỉ còn xuất qua phiếu XK có ảnh chữ ký người
      // nhận -> ghi ĐÃ NHẬN ngay, số nhận = số xuất, không người nhận riêng (receivedById trống) - cùng cách vật tư Hàn/Sơn
      // (MaterialIssuesService, 18/11). Ai ký nhận trên phiếu chịu trách nhiệm khi thiếu. Đợt cũ còn ISSUED vẫn nhận bằng receive().
      const issue = await tx.materialYieldIssue.create({
        data: {
          productionOrderId: order.id,
          materialId: materialBigId,
          issuedQty: dto.issuedQty,
          issuedById,
          idempotencyKey,
          status: MaterialYieldIssueStatus.RECEIVED,
          receivedQty: dto.issuedQty,
          receivedAt: new Date(),
        },
        include: MATERIAL_YIELD_ISSUE_INCLUDE,
      });
      // Bút toán TRONG CÙNG transaction đã khoá FOR UPDATE stock_quant ở trên - mirror
      // MaterialIssuesService/PackagingIssuesService.create() (đính chính cùng đợt audit): gọi
      // ngoài sau khi transaction commit sẽ nhả khoá trước khi stock_quant kịp đổi, tái tạo lại
      // đúng race đã vá ở 2 module kia.
      await this.postLedgerEntry(issue, issuedById, tx);

      // Best-effort: "trả nợ" giữ chỗ mà PieceMaterialYieldPurchaseService đã tạo lúc tính đề xuất
      // mua (2026-09-23) - cùng lý do/cùng idiom MaterialIssuesService.create() (xem doc comment
      // StockReservationsService.drainPoolBestEffort()). Dùng lại idiom findUniqueOrThrow() của
      // assertItemPiHasActiveFloor()/assertItemPiHasActiveFloorLocked (floor-gate.util.ts).
      await this.stockReservationsService.drainPoolBestEffort(tx, {
        productionInvoiceId: piItem.productionInvoiceId!,
        materialId: materialBigId,
        qty: dto.issuedQty,
        warehouseId: materialWarehouseId,
      });

      return issue;
    }
  }

  /** Sau commit: nhật ký, realtime. 07/12/2026: đợt xuất đã ghi nhận luôn nên không còn tin "vào xác nhận nhận" cho Phôi. */
  async afterCreate(created: MaterialYieldIssueRow, issuedById: string): Promise<void> {
    if (created.status === MaterialYieldIssueStatus.ISSUED) {
      await this.notifyMaterialYieldIssueToPhoi(
        created,
        created.productionOrder.productionInvoiceItem.productionInvoice?.code ?? '?',
      );
    }
    await auditEvent(this.prisma, this.cls, this.logger, {
      action: AuditAction.CREATE,
      tableName: 'MaterialYieldIssue',
      recordId: created.id,
      newValue: {
        productionOrderId: created.productionOrderId.toString(),
        materialId: created.materialId.toString(),
        issuedQty: created.issuedQty,
      },
    });
    this.publishRealtime('MATERIAL_YIELD_ISSUE', created.id, 'CREATED', issuedById);
  }

  private async postLedgerEntry(
    issue: MaterialYieldIssueRow,
    createdById: string,
    tx?: PrismaTx,
  ): Promise<void> {
    if (!issue.material.warehouseId) return;
    const db = tx ?? this.prisma;
    const productionWarehouse = await db.warehouse.findUniqueOrThrow({
      where: { code: PRODUCTION_WAREHOUSE_CODE },
    });
    const fromWarehouse = await new WorkshopWarehouseResolver(db).resolveIssueForPi(
      issue.material.warehouse ?? { id: issue.material.warehouseId, code: '' },
      issue.productionOrder.productionInvoiceItem.productionInvoiceId,
    );
    await this.stockLedgerService.postEntry(
      {
        fromWarehouseId: fromWarehouse.id,
        toWarehouseId: productionWarehouse.id,
        materialId: issue.materialId,
        qty: issue.issuedQty.toNumber(),
        refType: StockLedgerRefType.MATERIAL_YIELD_CONSUME,
        refId: issue.id.toString(),
        createdById,
        idempotencyKey: `material-yield-issue:${issue.id}`,
      },
      tx,
    );
  }

  async receive(
    id: string,
    dto: ReceiveMaterialYieldIssueDto,
    receivedById: string,
    callerMfgRole: string | null,
  ): Promise<MaterialYieldIssueResponseDto> {
    const issue = await this.findOneOrThrow(id);
    if (issue.status !== MaterialYieldIssueStatus.ISSUED) {
      throw new ConflictException(
        `Phiếu xuất quy đổi vật tư ${id} đang ở trạng thái ${issue.status} - chỉ ISSUED mới xác nhận nhận được`,
      );
    }
    this.assertMfgRoleIsPhoi(callerMfgRole);
    await assertItemPiHasActiveFloor(
      this.prisma,
      issue.productionOrder.productionInvoiceItemId,
      'xác nhận nhận vật tư',
      { skuGate: false }, // ký nhận phiếu ĐÃ xuất trước khi dừng - không chặn theo SKU (18/12/2026)
    );

    const issuedQty = issue.issuedQty.toNumber();
    const receivedQty = dto.receivedQty ?? issuedQty;
    if (receivedQty > issuedQty) {
      throw new BadRequestException(
        `Số lượng nhận (${receivedQty}) vượt quá số lượng đã xuất (${issuedQty}) của đợt ${id}`,
      );
    }

    // updateMany guard theo (id, status:ISSUED) - cùng idiom WarehouseTransfersService.confirm() -
    // 2 lượt xác nhận nhận gần như đồng thời (double-click, mạng chập chờn tự gửi lại) tự serialize
    // qua khoá hàng của UPDATE trong Postgres: request thua chỉ thấy count=0, không còn ghi đè âm
    // thầm receivedQty/receivedAt/receivedById của lượt đã "thắng" (Trung bình, audit 09/09/2026).
    const { count } = await this.prisma.materialYieldIssue.updateMany({
      where: { id: issue.id, status: MaterialYieldIssueStatus.ISSUED },
      data: {
        status: MaterialYieldIssueStatus.RECEIVED,
        receivedQty,
        receivedAt: new Date(),
        receivedById,
      },
    });
    if (count === 0) {
      throw new ConflictException(
        `Phiếu xuất quy đổi vật tư ${id} đã được xác nhận nhận bởi 1 yêu cầu khác trong lúc xử lý - không ghi đè`,
      );
    }

    const updated = await this.prisma.materialYieldIssue.findUniqueOrThrow({
      where: { id: issue.id },
      include: MATERIAL_YIELD_ISSUE_INCLUDE,
    });
    await auditEvent(this.prisma, this.cls, this.logger, {
      action: AuditAction.UPDATE,
      tableName: 'MaterialYieldIssue',
      recordId: updated.id,
      oldValue: { status: issue.status },
      newValue: { status: updated.status, receivedQty: updated.receivedQty?.toNumber() ?? null },
    });
    await this.resolveMaterialYieldIssueToPhoi(updated.id);
    this.publishRealtime('MATERIAL_YIELD_ISSUE', updated.id, 'RECEIVED', receivedById);
    return this.toResponseDto(updated);
  }

  /** "Cần xuất bao nhiêu" theo material - dùng công thức PieceMaterialYieldPurchaseService.compute
   *  (Σ ceil(plannedQty(piece) × qtyPerPiece / piecesPerBar)), KHÔNG trừ tồn kho hiện có (khác ngữ
   *  cảnh "cần mua thêm") - giống MaterialIssuePlanItemResponseDto chỉ so với BOM, không so tồn. */
  async getIssuePlan(productionOrderId: string): Promise<MaterialYieldIssuePlanItemResponseDto[]> {
    const order = await this.findOrderOrThrow(productionOrderId);
    // Huỷ lệnh theo SKU (23/11/2026): SKU đã huỷ không còn gì để xuất (ghi đã bị chặn).
    if (isCancelledOrder(order)) return [];

    const [yieldRows, issues] = await Promise.all([
      this.prisma.pieceMaterialYield.findMany({
        where: { bomRevisionId: order.bomRevisionId },
        include: { material: true },
      }),
      this.prisma.materialYieldIssue.findMany({
        where: { productionOrderId: order.id },
        select: { materialId: true, issuedQty: true },
      }),
    ]);
    if (yieldRows.length === 0) return [];

    const pieceIds = [...new Set(yieldRows.map((y) => y.pieceId))];
    const bomPieces = await this.prisma.bomPiece.findMany({
      where: { bomRevisionId: order.bomRevisionId, pieceId: { in: pieceIds } },
    });
    const qtyPerUnitByPiece = new Map(
      bomPieces.map((bp) => [bp.pieceId.toString(), bp.qtyPerUnit]),
    );

    const issuedByMaterial = new Map<string, number>();
    for (const i of issues) {
      const key = i.materialId.toString();
      issuedByMaterial.set(key, (issuedByMaterial.get(key) ?? 0) + i.issuedQty.toNumber());
    }

    const requiredByMaterial = new Map<
      string,
      { code: string; name: string; unit: string; required: number }
    >();
    for (const y of yieldRows) {
      const qtyPerUnit = qtyPerUnitByPiece.get(y.pieceId.toString());
      if (qtyPerUnit == null) continue;
      const plannedQty = qtyPerUnit * order.quantity;
      const neededMaterial = Math.ceil((plannedQty * (y.qtyPerPiece ?? 1)) / y.piecesPerBar);
      const key = y.materialId.toString();
      const acc = requiredByMaterial.get(key) ?? {
        code: y.material.code,
        name: y.material.name,
        unit: y.material.unit,
        required: 0,
      };
      acc.required += neededMaterial;
      requiredByMaterial.set(key, acc);
    }

    const drafts = await loadDraftSlipQty(this.prisma, IssueSlipLineKind.MATERIAL_YIELD, [
      order.id,
    ]);
    const countableList = await this.countableList();
    return [...requiredByMaterial.entries()].map(([materialId, v]) => {
      const yieldMaterial = yieldRows.find((y) => y.materialId.toString() === materialId)?.material;
      const countable = yieldMaterial
        ? materialRoundsUp(
            {
              unit: yieldMaterial.unit,
              purchaseRoundUp: yieldMaterial.purchaseRoundUp,
              isSteelBar: false,
            },
            countableList,
          )
        : false;
      const issuedQty = issuedByMaterial.get(materialId) ?? 0;
      const pendingSlipQty = drafts.get(draftSlipKey(order.id, materialId)) ?? 0;
      return new MaterialYieldIssuePlanItemResponseDto({
        materialId,
        materialCode: v.code,
        materialName: v.name,
        unit: v.unit,
        requiredQty: v.required,
        issuedQty,
        // Rà soát 18/12/2026: trừ cả phần đang trên phiếu chờ ký.
        // Hàng đếm: làm tròn lên phần còn lại TRƯỚC, rồi mới trừ phiếu chờ ký (23/12/2026).
        remainingToIssue: planRemaining(v.required, issuedQty, pendingSlipQty, countable),
        pendingSlipQty,
        countable,
      });
    });
  }

  /** Flat, KHÔNG cần productionOrderId - xem ListMaterialYieldIssuesQueryDto. */
  async findAll(
    query: ListMaterialYieldIssuesQueryDto,
  ): Promise<Paginated<MaterialYieldIssueResponseDto>> {
    const where: Prisma.MaterialYieldIssueWhereInput = {
      ...(query.status ? { status: query.status } : {}),
    };
    const result = await paginate(
      {
        findMany: (args) =>
          this.prisma.materialYieldIssue.findMany({
            ...args,
            include: MATERIAL_YIELD_ISSUE_INCLUDE,
          }),
        count: (args) => this.prisma.materialYieldIssue.count(args),
      },
      query,
      where,
      { issuedAt: 'desc' as const },
    );
    return { data: result.data.map((r) => this.toResponseDto(r)), meta: result.meta };
  }

  async findAllForOrder(
    productionOrderId: string,
    query: PaginationQueryDto,
  ): Promise<Paginated<MaterialYieldIssueResponseDto>> {
    const bigId = parseBigIntId(productionOrderId);
    const result = await paginate(
      {
        findMany: (args) =>
          this.prisma.materialYieldIssue.findMany({
            ...args,
            include: MATERIAL_YIELD_ISSUE_INCLUDE,
          }),
        count: (args) => this.prisma.materialYieldIssue.count(args),
      },
      query,
      { productionOrderId: bigId },
      { issuedAt: 'desc' as const },
    );
    return { data: result.data.map((r) => this.toResponseDto(r)), meta: result.meta };
  }

  async findOne(id: string): Promise<MaterialYieldIssueResponseDto> {
    return this.toResponseDto(await this.findOneOrThrow(id));
  }

  /** Tổng đã RECEIVED cho (order, material) - dùng bởi ProductionBatchesService để chặn "chưa
   *  nhận thì chưa báo được" (recordPieceStepBatch()/create()). Export public vì gọi chéo module. */
  async sumReceived(productionOrderId: bigint, materialId: bigint): Promise<number> {
    const result = await this.prisma.materialYieldIssue.aggregate({
      where: { productionOrderId, materialId, status: MaterialYieldIssueStatus.RECEIVED },
      _sum: { receivedQty: true },
    });
    return result._sum.receivedQty?.toNumber() ?? 0;
  }

  /** Phần SKU khác trong cùng PI còn cần vật tư thành phẩm này - định mức − đã xuất (YC11). Không thuộc định mức = 0. */
  private async remainingForSibling(
    tx: PrismaTx,
    sib: SiblingOrder,
    materialId: bigint,
  ): Promise<number> {
    const hasYield = await tx.pieceMaterialYield.count({
      where: { bomRevisionId: sib.bomRevisionId, materialId },
    });
    if (hasYield === 0) return 0;
    const [required, issued] = await Promise.all([
      this.resolveRequiredQty(tx, sib.bomRevisionId, materialId, sib.quantity),
      this.sumIssued(tx, sib.id, materialId),
    ]);
    return required - issued;
  }

  private async resolveRequiredQty(
    tx: PrismaTx,
    bomRevisionId: bigint,
    materialId: bigint,
    orderQuantity: number,
  ): Promise<number> {
    const yieldRows = await tx.pieceMaterialYield.findMany({
      where: { bomRevisionId, materialId },
    });
    if (yieldRows.length === 0) {
      throw new NotFoundException(
        `Vật tư ${materialId} không thuộc định mức vật tư thành phẩm (PieceMaterialYield) của lệnh sản xuất này`,
      );
    }
    const pieceIds = yieldRows.map((y) => y.pieceId);
    const bomPieces = await tx.bomPiece.findMany({
      where: { bomRevisionId, pieceId: { in: pieceIds } },
    });
    const qtyPerUnitByPiece = new Map(
      bomPieces.map((bp) => [bp.pieceId.toString(), bp.qtyPerUnit]),
    );

    let required = 0;
    for (const y of yieldRows) {
      const qtyPerUnit = qtyPerUnitByPiece.get(y.pieceId.toString());
      if (qtyPerUnit == null) continue;
      const plannedQty = qtyPerUnit * orderQuantity;
      required += Math.ceil((plannedQty * (y.qtyPerPiece ?? 1)) / y.piecesPerBar);
    }
    return required;
  }

  private async sumIssued(
    tx: PrismaTx,
    productionOrderId: bigint,
    materialId: bigint,
  ): Promise<number> {
    const result = await tx.materialYieldIssue.aggregate({
      where: { productionOrderId, materialId },
      _sum: { issuedQty: true },
    });
    return result._sum.issuedQty?.toNumber() ?? 0;
  }

  /** null = tổng kho (BOSS/ADMIN) - không có gì để chặn, cùng idiom SteelIssuesService/
   *  MaterialIssuesService.assertWarehouseScope(). Khác 2 nơi đó: kho không phải hằng số cố định
   *  mà lấy TỪ material.warehouse.code (mỗi material tự có kho riêng). */
  private async assertWarehouseScope(
    warehouseScope: string | null,
    materialWarehouseCode: string,
  ): Promise<void> {
    if (warehouseScope && warehouseScope !== materialWarehouseCode) {
      throw new ForbiddenException(
        `Bạn bị giới hạn ở kho '${await warehouseNameOf(this.prisma, warehouseScope)}', không được xuất vật tư từ kho '${await warehouseNameOf(this.prisma, materialWarehouseCode)}'`,
      );
    }
  }

  private assertMfgRoleIsPhoi(mfgRole: string | null): void {
    if (!mfgRole) return;
    if (mfgRole !== 'PHOI') {
      throw new ForbiddenException(
        `Bạn có vai trò xưởng '${mfgRole}', không được xác nhận nhận vật tư thành phẩm (chỉ Phôi)`,
      );
    }
  }

  private async findOrderOrThrow(id: string): Promise<ProductionOrder> {
    const bigId = parseBigIntId(id);
    const order = await this.prisma.productionOrder.findUnique({ where: { id: bigId } });
    if (!order) {
      throw new NotFoundException(`Không tìm thấy lệnh xưởng ${id}`);
    }
    return order;
  }

  private async findOneOrThrow(id: string): Promise<MaterialYieldIssueRow> {
    const bigId = parseBigIntId(id);
    const issue = await this.prisma.materialYieldIssue.findUnique({
      where: { id: bigId },
      include: MATERIAL_YIELD_ISSUE_INCLUDE,
    });
    if (!issue) {
      throw new NotFoundException(`Không tìm thấy phiếu xuất quy đổi vật tư ${id}`);
    }
    return issue;
  }

  private toResponseDto(issue: MaterialYieldIssueRow): MaterialYieldIssueResponseDto {
    return new MaterialYieldIssueResponseDto({
      id: issue.id.toString(),
      productionOrderId: issue.productionOrderId.toString(),
      poNumber: issue.productionOrder.poNumber,
      salesOrderCode: issue.productionOrder.productionInvoiceItem.salesOrder?.orderCode ?? null,
      materialId: issue.materialId.toString(),
      materialCode: issue.material.code,
      materialName: issue.material.name,
      issuedQty: issue.issuedQty.toNumber(),
      status: issue.status,
      issuedAt: issue.issuedAt,
      issuedById: issue.issuedById,
      receivedQty: issue.receivedQty?.toNumber() ?? null,
      receivedAt: issue.receivedAt,
      receivedById: issue.receivedById,
    });
  }
}
