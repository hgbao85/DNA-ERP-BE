import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  AccessoryItemKind,
  IssueSlipLineKind,
  Prisma,
  StockLedgerRefType,
} from '../../generated/prisma/client';
import { warehouseNameOf } from '../../common/utils/warehouse-label.util';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import {
  DEFAULT_COUNTABLE_UNITS,
  isSteelBarMaterial,
  materialRoundsUp,
} from '../../common/utils/countable-unit.util';
import { fmtVnQty, issueCap, issueCapFromTotal } from '../../common/utils/count-qty.util';
import { draftSlipKey, loadDraftSlipQty } from '../../common/utils/issue-slip-draft.util';
import { MATERIAL_GROUP_SYSTEM_KEYS } from '../../common/constants/material-group-system-keys.constant';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import {
  assertItemPiHasActiveFloor,
  assertItemPiHasActiveFloorLocked,
  type FloorGateOptions,
} from '../../common/utils/floor-gate.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { NOT_CANCELLED_ORDER } from '../../common/utils/cancelled-order.util';
import { excludedMaterialIds, loadBomOptionExclusions } from '../bom-revisions/bom-option.util';
import { packagingSourceWarehouseCode } from '../packaging-issues/packaging-issues.service';
import {
  loadSkuPriorityHoldback,
  SiblingOrder,
  skuHoldbackMessage,
} from '../stock/sku-priority.util';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { AccessoryIssuePlanItemResponseDto } from './dto/accessory-issue-plan-item-response.dto';
import {
  accessoryPlanForOrder,
  AccessoryPlanLine,
  round4,
  WoodMaterialRow,
  WoodPieceRow,
  AccessoryPlanItemRow,
} from './accessory-plan.util';

const ACCESSORY_ISSUE_INCLUDE = {
  productionOrder: {
    include: {
      productionInvoiceItem: {
        select: {
          salesOrder: { select: { orderCode: true } },
          warehouseCode: true,
          productionInvoiceId: true,
          productionInvoice: { select: { code: true } },
        },
      },
    },
  },
  material: true,
} satisfies Prisma.AccessoryIssueInclude;

export type AccessoryIssueRow = Prisma.AccessoryIssueGetPayload<{
  include: typeof ACCESSORY_ISSUE_INCLUDE;
}>;

/** Phụ kiện xuất ra là DÙNG HẾT cho sản xuất (ốc vít bắt vào hàng, gỗ / vải / mút vào tổ gỗ) - ghi sang kho ảo Sản xuất. */
const PRODUCTION_WAREHOUSE_CODE = 'PRODUCTION';

/** Trường lệnh SX cần để tính định mức + kiểm. */
interface AccessoryOrder {
  id: bigint;
  bomRevisionId: bigint;
  quantity: number;
  productionInvoiceItemId: bigint;
  wireMaterialId: bigint | null;
  cushionMaterialId: bigint | null;
}

export interface PreparedAccessoryIssue {
  order: AccessoryOrder;
  materialBigId: bigint;
  sourceWarehouse: { id: bigint; code: string };
  issuedQty: number;
  note?: string;
  /** Vật tư tính theo đơn vị đếm (22/12/2026): trần xuất = ceil(phần còn lại). Thiếu = false. */
  countable?: boolean;
}

/** Nguồn định mức của nhiều bản định mức, nạp 1 lần. */
interface PlanSources {
  accessoryItems: AccessoryPlanItemRow[];
  woodPieces: WoodPieceRow[];
  woodMaterials: WoodMaterialRow[];
}

/**
 * Phụ kiện theo lệnh (12/12/2026, quản lý: "phụ kiện của hàng sắt (ốc vít, bulon…) cũng lập phiếu xuất theo lệnh"; hàng
 * gỗ / sofa thủ kho Phụ kiện xuất gỗ / vải / mút theo lệnh). Cùng khuôn PackagingIssuesService - chỉ ghi qua phiếu XK (dòng
 * ACCESSORY, IssueSlipsService: prepareIssue lúc lập + assertStockForSlip; createInTx lúc xác nhận có ảnh ký).
 *
 * Khác đóng gói: KHÔNG có trần "số bộ đã qua Chuyền kiểm" (phụ kiện cấp trước cho chuyền / tổ gỗ); đích ghi sổ là kho ảo
 * Sản xuất (dùng hết). Định mức xem accessory-plan.util.ts. Trần: đã xuất ≤ định mức, tồn khả dụng (trừ giữ chỗ lệnh khác),
 * chừa phần SKU cần sớm hơn trong cùng lệnh gộp (YC11).
 */
@Injectable()
export class AccessoryIssuesService {
  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly stockLedgerService: StockLedgerService,
    private readonly stockReservationsService: StockReservationsService,
    private readonly realtime: RealtimeService,
    // Danh sách đơn vị đếm (22/12/2026). @Optional để test cũ dựng service không có vẫn chạy (dùng danh sách mặc định).
    @Optional() private readonly countableUnits?: CountableUnitsService,
  ) {}

  private async countableList(): Promise<readonly string[]> {
    return this.countableUnits ? await this.countableUnits.list() : DEFAULT_COUNTABLE_UNITS;
  }

  /** Vật tư này tính theo đơn vị đếm không (đọc đơn vị + ô làm tròn của vật tư). */
  private async isCountableMaterial(
    materialId: bigint,
    countableList: readonly string[],
  ): Promise<boolean> {
    const m = await this.prisma.material.findUnique({
      where: { id: materialId },
      select: {
        unit: true,
        purchaseRoundUp: true,
        steelSubGroup: true,
        materialGroup: { select: { systemKey: true } },
      },
    });
    if (!m) return false;
    return materialRoundsUp(
      {
        unit: m.unit,
        purchaseRoundUp: m.purchaseRoundUp,
        isSteelBar: isSteelBarMaterial({
          groupSystemKey: m.materialGroup?.systemKey,
          steelSubGroup: m.steelSubGroup,
        }),
      },
      countableList,
    );
  }

  /** Kiểm ngoài transaction (lệnh, QLSX đã "Bắt đầu", vật tư thuộc định mức, kho của vật tư, phạm vi thủ kho). */
  async prepareIssue(
    productionOrderId: string,
    dto: { materialId: string; issuedQty: number; note?: string },
    warehouseScope: string | null,
    gate: FloorGateOptions = {},
  ): Promise<PreparedAccessoryIssue> {
    const order = await this.findOrderOrThrow(productionOrderId);
    await assertItemPiHasActiveFloor(
      this.prisma,
      order.productionInvoiceItemId,
      'xuất phụ kiện',
      gate,
    );
    const materialBigId = parseBigIntId(dto.materialId);
    // Báo sớm lúc lập phiếu nếu vật tư không thuộc định mức phụ kiện của lệnh (trần số lượng kiểm lại lúc xác nhận).
    await this.plannedQtyOrThrow(this.prisma, order, materialBigId);
    const piItem = await this.prisma.productionInvoiceItem.findUniqueOrThrow({
      where: { id: order.productionInvoiceItemId },
      select: { warehouseCode: true },
    });
    const sourceWarehouse = await this.resolveSourceWarehouse(
      this.prisma,
      materialBigId,
      piItem.warehouseCode,
    );
    if (warehouseScope && warehouseScope !== sourceWarehouse.code) {
      throw new ForbiddenException(
        `Bạn bị giới hạn ở kho '${await warehouseNameOf(this.prisma, warehouseScope)}', không được xuất phụ kiện từ kho '${await warehouseNameOf(this.prisma, sourceWarehouse.code)}'`,
      );
    }
    const countable = await this.isCountableMaterial(materialBigId, await this.countableList());
    return {
      order,
      materialBigId,
      sourceWarehouse,
      issuedQty: dto.issuedQty,
      note: dto.note,
      countable,
    };
  }

  /** Tồn khả dụng lúc LẬP phiếu (RPK.2) - cùng cách tính createInTx() nhưng không khoá. */
  /** `earlierOnSlip`: số cùng (kho, vật tư) đã nằm ở dòng trên của chính phiếu đang lập (rà soát 18/12 N3, 21/12/2026). */
  async assertStockForSlip(
    tx: PrismaTx,
    p: PreparedAccessoryIssue,
    earlierOnSlip = 0,
  ): Promise<void> {
    const onHand = await this.readOnHand(tx, p.sourceWarehouse.id, p.materialBigId, false);
    const availableQty = await this.stockReservationsService.getAvailableQty(
      tx,
      p.sourceWarehouse.id,
      p.materialBigId,
      onHand,
      undefined,
      await this.piIdOf(tx, p.order),
    );
    // Hàng đếm: khả dụng lẻ vì giữ chỗ lệnh khác lẻ -> so ceil(khả dụng) VÀ tồn thật (22/12/2026).
    const left = p.countable
      ? Math.min(issueCap(round4(availableQty - earlierOnSlip), true), onHand - earlierOnSlip)
      : round4(availableQty - earlierOnSlip);
    if (p.issuedQty > left) {
      throw new ConflictException(
        `Tồn kho khả dụng (${fmtVnQty(availableQty)}${earlierOnSlip > 0 ? `, đã có ${fmtVnQty(earlierOnSlip)} ở dòng trên của phiếu này` : ''}) không đủ xuất ${fmtVnQty(p.issuedQty)} cho vật tư ${await this.materialLabel(tx, p.materialBigId)} - kiểm tra lại tồn kho thực tế trước khi lập phiếu`,
      );
    }
  }

  /** Rà soát 18/12/2026: khoá của (lệnh, vật tư) - cùng khoá createInTx() để lập phiếu và xác nhận phiếu đi tuần tự. */
  slipQuotaKey(p: PreparedAccessoryIssue): string {
    return `accessory-issue:${p.order.id}:${p.materialBigId}`;
  }

  /** Rà soát 18/12/2026: số còn xuất theo định mức lúc LẬP phiếu XK = định mức - đã xuất (cùng cách tính createInTx()). */
  async remainingQuotaInTx(tx: PrismaTx, p: PreparedAccessoryIssue): Promise<number> {
    const plannedQty = await this.plannedQtyOrThrow(tx, p.order, p.materialBigId);
    const issuedSoFar = round4(await this.sumIssued(tx, p.order.id, p.materialBigId));
    // Hàng đếm (22/12/2026): xuất tới ceil(phần còn lại); trần này dùng cho cả lập phiếu XK (assertSlipQuotasInTx).
    return issueCapFromTotal(plannedQty, issuedSoFar, p.countable ?? false);
  }

  /** Ghi 1 lần xuất TRONG transaction của người gọi (xác nhận phiếu XK): khoá, định mức, tồn khả dụng, YC11, bút toán. */
  async createInTx(
    tx: PrismaTx,
    p: PreparedAccessoryIssue,
    issuedById: string,
    idempotencyKey?: string,
    gate: FloorGateOptions = {},
  ): Promise<AccessoryIssueRow> {
    const { order, materialBigId, sourceWarehouse, issuedQty } = p;
    if (idempotencyKey) {
      const existing = await tx.accessoryIssue.findUnique({
        where: { idempotencyKey },
        include: ACCESSORY_ISSUE_INCLUDE,
      });
      if (existing) return existing;
    }
    // Lần xuất đầu tiên của (lệnh, vật tư) chưa có dòng nào để FOR UPDATE - khoá advisory như đóng gói.
    await lockBusinessKey(tx, `accessory-issue:${order.id}:${materialBigId}`);
    await assertItemPiHasActiveFloorLocked(
      tx,
      order.productionInvoiceItemId,
      'xuất phụ kiện',
      gate,
    );

    const plannedQty = await this.plannedQtyOrThrow(tx, order, materialBigId);
    const issuedSoFar = round4(await this.sumIssued(tx, order.id, materialBigId));
    const remaining = round4(plannedQty - issuedSoFar);
    const countable = p.countable ?? false;
    const cap = issueCapFromTotal(plannedQty, issuedSoFar, countable);
    if (issuedQty > cap) {
      throw new BadRequestException(
        `Số lượng xuất (${fmtVnQty(issuedQty)}) vượt quá số còn có thể xuất cho vật tư ${await this.materialLabel(tx, materialBigId)} ` +
          `(định mức ${fmtVnQty(plannedQty)}, đã xuất ${fmtVnQty(issuedSoFar)}, còn ${fmtVnQty(cap)}` +
          (countable && cap !== remaining && cap > 0
            ? ` (phần còn lại theo định mức ${fmtVnQty(remaining)}, được xuất làm tròn lên)`
            : '') +
          ')',
      );
    }

    // Tồn vật lý ô độ dài 0 / quy cách rỗng (cùng ô ghi sổ), khoá FOR UPDATE chặn 2 lệnh cùng lấy 1 vật tư.
    const onHand = await this.readOnHand(tx, sourceWarehouse.id, materialBigId, true);
    const piId = await this.piIdOf(tx, order);
    const availableQty = await this.stockReservationsService.getAvailableQty(
      tx,
      sourceWarehouse.id,
      materialBigId,
      onHand,
      undefined,
      piId,
    );
    // Hàng đếm: so ceil(khả dụng) VÀ tồn thật (22/12/2026).
    const availableCap = countable ? Math.min(issueCap(availableQty, true), onHand) : availableQty;
    if (issuedQty > availableCap) {
      throw new ConflictException(
        `Tồn kho khả dụng (${fmtVnQty(availableQty)}) không đủ xuất ${fmtVnQty(issuedQty)} cho vật tư ${await this.materialLabel(tx, materialBigId)} - kiểm tra lại tồn kho thực tế trước khi xuất`,
      );
    }
    // YC11: chừa phần SKU cần sớm hơn trong cùng lệnh gộp còn cần - xem sku-priority.util.ts.
    const holdback = await loadSkuPriorityHoldback(tx, {
      orderId: order.id,
      productionInvoiceItemId: order.productionInvoiceItemId,
      productionInvoiceId: piId,
      materialId: materialBigId,
      remainingOf: (sib) => this.remainingForSibling(tx, sib, materialBigId),
    });
    if (holdback.qty > 0 && issuedQty > availableQty - holdback.qty) {
      throw new ConflictException(
        skuHoldbackMessage(
          holdback,
          availableQty,
          issuedQty,
          holdback.materialCode ?? materialBigId.toString(),
        ),
      );
    }

    const issue = await tx.accessoryIssue.create({
      data: {
        productionOrderId: order.id,
        materialId: materialBigId,
        issuedQty,
        issuedById,
        idempotencyKey,
        note: p.note,
      },
      include: ACCESSORY_ISSUE_INCLUDE,
    });
    const production = await tx.warehouse.findUniqueOrThrow({
      where: { code: PRODUCTION_WAREHOUSE_CODE },
    });
    // Bút toán trong CÙNG transaction đã khoá stock_quant (cùng lý do PackagingIssuesService.createInTx).
    await this.stockLedgerService.postEntry(
      {
        fromWarehouseId: sourceWarehouse.id,
        toWarehouseId: production.id,
        materialId: materialBigId,
        qty: issuedQty,
        refType: StockLedgerRefType.ACCESSORY_ISSUE,
        refId: issue.id.toString(),
        createdById: issuedById,
        idempotencyKey: `accessory-issue:${issue.id}`,
      },
      tx,
    );
    // Best-effort "trả nợ" giữ chỗ đã tạo lúc tính đề xuất mua (cùng idiom đóng gói / vật tư tiêu hao).
    await this.stockReservationsService.drainPoolBestEffort(tx, {
      productionInvoiceId: piId,
      materialId: materialBigId,
      qty: issuedQty,
      warehouseId: sourceWarehouse.id,
    });
    return issue;
  }

  /** Sau commit: realtime (màn "Xuất theo đơn hàng" tải lại kế hoạch). */
  afterCreate(created: AccessoryIssueRow, issuedById: string): void {
    this.realtime.publishEntityChanged({
      entity: 'ACCESSORY_ISSUE',
      entityId: created.id,
      action: 'CREATED',
      actorId: issuedById,
    });
  }

  /** "Cần xuất bao nhiêu phụ kiện" theo (lệnh SX, vật tư), gộp nhiều lệnh 1 lần - cùng mẫu PackagingIssuesService.getBulkPlan(). */
  async getBulkPlan(productionOrderIds: string[]): Promise<AccessoryIssuePlanItemResponseDto[]> {
    if (productionOrderIds.length === 0) {
      throw new BadRequestException('Phải truyền ít nhất 1 productionOrderId');
    }
    const orderBigIds = productionOrderIds.map((id) => parseBigIntId(id));
    // Huỷ lệnh theo SKU: SKU đã huỷ không còn "cần xuất".
    const orders = await this.prisma.productionOrder.findMany({
      where: { id: { in: orderBigIds }, ...NOT_CANCELLED_ORDER },
      include: {
        mfgProduct: true,
        productionInvoiceItem: {
          select: {
            salesOrder: { select: { orderCode: true } },
            warehouseCode: true,
            productionInvoiceId: true,
          },
        },
      },
    });
    if (orders.length === 0) return [];

    const bomRevisionIds = [...new Set(orders.map((o) => o.bomRevisionId))];
    const [sources, issues, exclusions] = await Promise.all([
      this.loadPlanSources(this.prisma, bomRevisionIds),
      this.prisma.accessoryIssue.groupBy({
        by: ['productionOrderId', 'materialId'],
        where: { productionOrderId: { in: orders.map((o) => o.id) } },
        _sum: { issuedQty: true },
      }),
      loadBomOptionExclusions(this.prisma, orders),
    ]);
    const issuedByKey = new Map<string, number>();
    for (const i of issues) {
      issuedByKey.set(`${i.productionOrderId}:${i.materialId}`, i._sum.issuedQty?.toNumber() ?? 0);
    }

    const planByOrder = new Map<string, AccessoryPlanLine[]>();
    const materialIds = new Set<string>();
    for (const order of orders) {
      const lines = accessoryPlanForOrder(
        order,
        exclusions.get(order.id.toString()) ?? new Set(),
        sources.accessoryItems,
        sources.woodPieces,
        sources.woodMaterials,
      );
      planByOrder.set(order.id.toString(), lines);
      for (const l of lines) materialIds.add(l.materialId.toString());
    }
    if (materialIds.size === 0) return [];

    const materials = await this.prisma.material.findMany({
      where: { id: { in: [...materialIds].map((id) => BigInt(id)) } },
      select: {
        id: true,
        code: true,
        name: true,
        unit: true,
        purchaseRoundUp: true,
        sharedIssue: true,
        steelSubGroup: true,
        materialGroup: { select: { systemKey: true } },
        warehouse: { select: { id: true, code: true } },
      },
    });
    const countableList = await this.countableList();
    const materialById = new Map(materials.map((m) => [m.id.toString(), m]));

    // Kho xuất thật của từng dòng (vật tư họ thành phẩm -> kho thành phẩm của lệnh, như đóng gói).
    const sourceCodeOf = (
      m: (typeof materials)[number],
      piWarehouseCode: string | null,
    ): string | null =>
      m.warehouse ? packagingSourceWarehouseCode(m.warehouse.code, piWarehouseCode) : null;
    const sourceCodes = new Set<string>();
    for (const order of orders) {
      for (const l of planByOrder.get(order.id.toString()) ?? []) {
        const m = materialById.get(l.materialId.toString());
        const code = m ? sourceCodeOf(m, order.productionInvoiceItem.warehouseCode) : null;
        if (code) sourceCodes.add(code);
      }
    }
    const warehouses = sourceCodes.size
      ? await this.prisma.warehouse.findMany({
          where: { code: { in: [...sourceCodes] } },
          select: { id: true, code: true },
        })
      : [];
    const warehouseIdByCode = new Map(warehouses.map((w) => [w.code, w.id]));
    const quants = warehouses.length
      ? await this.prisma.stockQuant.findMany({
          where: {
            warehouseId: { in: warehouses.map((w) => w.id) },
            materialId: { in: materials.map((m) => m.id) },
            stockLengthMm: 0,
            spec: '',
          },
          select: { warehouseId: true, materialId: true, qty: true },
        })
      : [];
    const onHandByKey = new Map(
      quants.map((q) => [`${q.warehouseId}:${q.materialId}`, q.qty.toNumber()]),
    );
    // Tồn khả dụng theo (kho, vật tư, lệnh) - nhớ lại để không hỏi lặp cho cùng bộ khoá.
    const availableCache = new Map<string, Promise<number>>();
    const availableOf = (warehouseId: bigint, materialId: bigint, piId: bigint | null) => {
      const key = `${warehouseId}:${materialId}:${piId ?? ''}`;
      let hit = availableCache.get(key);
      if (!hit) {
        hit = this.stockReservationsService.getAvailableQty(
          undefined,
          warehouseId,
          materialId,
          onHandByKey.get(`${warehouseId}:${materialId}`) ?? 0,
          undefined,
          piId ?? undefined,
        );
        availableCache.set(key, hit);
      }
      return hit;
    };

    const drafts = await loadDraftSlipQty(
      this.prisma,
      IssueSlipLineKind.ACCESSORY,
      orders.map((o) => o.id),
    );
    const result: AccessoryIssuePlanItemResponseDto[] = [];
    for (const order of orders) {
      for (const line of planByOrder.get(order.id.toString()) ?? []) {
        const m = materialById.get(line.materialId.toString());
        // Vật tư xuất dùng chung (28/12/2026) đi dòng "Dùng chung", không xuất theo lệnh.
        if (!m || m.sharedIssue) continue;
        const sourceCode = sourceCodeOf(m, order.productionInvoiceItem.warehouseCode);
        const sourceId = sourceCode ? warehouseIdByCode.get(sourceCode) : undefined;
        const countable = materialRoundsUp(
          {
            unit: m.unit,
            purchaseRoundUp: m.purchaseRoundUp,
            isSteelBar: isSteelBarMaterial({
              groupSystemKey: m.materialGroup?.systemKey,
              steelSubGroup: m.steelSubGroup,
            }),
          },
          countableList,
        );
        const issuedQty = round4(issuedByKey.get(`${order.id}:${line.materialId}`) ?? 0);
        const pendingSlipQty = round4(drafts.get(draftSlipKey(order.id, line.materialId)) ?? 0);
        result.push(
          new AccessoryIssuePlanItemResponseDto({
            productionOrderId: order.id.toString(),
            poNumber: order.poNumber,
            salesOrderCode: order.productionInvoiceItem.salesOrder?.orderCode ?? null,
            productName: order.mfgProduct.name,
            materialId: m.id.toString(),
            materialCode: m.code,
            materialName: m.name,
            materialUnit: m.unit,
            materialWarehouseCode: sourceCode,
            fromWoodPiece: line.fromWoodPiece,
            requiredQty: line.plannedQty,
            issuedQty,
            // Rà soát 18/12/2026: trừ cả phần đang trên phiếu chờ ký.
            remainingToIssue: countable
              ? Math.max(
                  0,
                  round4(issueCapFromTotal(line.plannedQty, issuedQty, true) - pendingSlipQty),
                )
              : issueCap(round4(line.plannedQty - issuedQty - pendingSlipQty), false),
            pendingSlipQty,
            countable,
            availableQty:
              sourceId != null
                ? round4(
                    await availableOf(
                      sourceId,
                      m.id,
                      order.productionInvoiceItem.productionInvoiceId,
                    ),
                  )
                : null,
          }),
        );
      }
    }
    return result;
  }

  // ─── nội bộ ──────────────────────────────────────────────────────────────────────────────

  /** Nạp định mức phụ kiện + mảnh gỗ của các bản định mức. */
  private async loadPlanSources(
    db: PrismaServiceType | PrismaTx,
    bomRevisionIds: bigint[],
  ): Promise<PlanSources> {
    const [accessoryItems, woodPieces, woodMaterials] = await Promise.all([
      db.bomAccessoryItem.findMany({
        where: { bomRevisionId: { in: bomRevisionIds }, kind: AccessoryItemKind.ACCESSORY },
        select: { bomRevisionId: true, materialId: true, qtyPerUnit: true },
      }),
      db.bomPiece.findMany({
        where: { bomRevisionId: { in: bomRevisionIds }, needsGo: true },
        select: { bomRevisionId: true, pieceId: true, qtyPerUnit: true },
      }),
      // Gỗ / vải / mút khai ở mảnh gỗ = vật tư nhóm OTHER (SkusService: nhóm định mức 'WOOD').
      db.pieceMaterialItem.findMany({
        where: {
          bomRevisionId: { in: bomRevisionIds },
          material: { materialGroup: { systemKey: MATERIAL_GROUP_SYSTEM_KEYS.OTHER } },
        },
        select: { bomRevisionId: true, pieceId: true, materialId: true, qtyPerPiece: true },
      }),
    ]);
    return {
      accessoryItems: accessoryItems.map((a) => ({ ...a, qtyPerUnit: a.qtyPerUnit.toNumber() })),
      woodPieces,
      woodMaterials: woodMaterials.map((w) => ({ ...w, qtyPerPiece: w.qtyPerPiece.toNumber() })),
    };
  }

  /** Định mức của 1 vật tư cho 1 lệnh - 404 nếu vật tư không thuộc phụ kiện / mảnh gỗ của lệnh (hoặc là lựa chọn lệnh không chọn). */
  private async plannedQtyOrThrow(
    db: PrismaServiceType | PrismaTx,
    order: SiblingOrder,
    materialId: bigint,
  ): Promise<number> {
    const planned = await this.plannedQty(db, order, materialId);
    if (planned == null) {
      throw new NotFoundException(
        `Vật tư ${await this.materialLabel(db, materialId)} không thuộc định mức phụ kiện / mảnh gỗ của lệnh sản xuất này`,
      );
    }
    return planned;
  }

  private async plannedQty(
    db: PrismaServiceType | PrismaTx,
    order: SiblingOrder,
    materialId: bigint,
  ): Promise<number | null> {
    const [sources, options] = await Promise.all([
      this.loadPlanSources(db, [order.bomRevisionId]),
      db.bomOption.findMany({
        where: { bomRevisionId: order.bomRevisionId },
        select: { bomRevisionId: true, kind: true, materialId: true },
      }),
    ]);
    const line = accessoryPlanForOrder(
      order,
      excludedMaterialIds(options, order),
      sources.accessoryItems,
      sources.woodPieces,
      sources.woodMaterials,
    ).find((l) => l.materialId === materialId);
    return line ? line.plannedQty : null;
  }

  /** Phần SKU khác trong cùng PI còn cần vật tư này - định mức − đã xuất (YC11). */
  private async remainingForSibling(
    tx: PrismaTx,
    sib: SiblingOrder,
    materialId: bigint,
  ): Promise<number> {
    const [planned, issued] = await Promise.all([
      this.plannedQty(tx, sib, materialId),
      this.sumIssued(tx, sib.id, materialId),
    ]);
    return (planned ?? 0) - issued;
  }

  private async sumIssued(
    tx: PrismaServiceType | PrismaTx,
    productionOrderId: bigint,
    materialId: bigint,
  ): Promise<number> {
    const result = await tx.accessoryIssue.aggregate({
      where: { productionOrderId, materialId },
      _sum: { issuedQty: true },
    });
    return result._sum.issuedQty?.toNumber() ?? 0;
  }

  private async readOnHand(
    tx: PrismaTx,
    warehouseId: bigint,
    materialId: bigint,
    lock: boolean,
  ): Promise<number> {
    const [stockRow] = lock
      ? await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
          SELECT "qty" FROM "stock_quant"
          WHERE "warehouseId" = ${warehouseId} AND "materialId" = ${materialId}
            AND "stockLengthMm" = 0 AND "spec" = ''
          FOR UPDATE
        `
      : await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
          SELECT "qty" FROM "stock_quant"
          WHERE "warehouseId" = ${warehouseId} AND "materialId" = ${materialId}
            AND "stockLengthMm" = 0 AND "spec" = ''
        `;
    return stockRow?.qty.toNumber() ?? 0;
  }

  private async piIdOf(tx: PrismaTx, order: AccessoryOrder): Promise<bigint> {
    const piItem = await tx.productionInvoiceItem.findUniqueOrThrow({
      where: { id: order.productionInvoiceItemId },
      select: { productionInvoiceId: true },
    });
    return piItem.productionInvoiceId!;
  }

  private async materialLabel(
    db: PrismaServiceType | PrismaTx,
    materialId: bigint,
  ): Promise<string> {
    const m = await db.material.findUnique({ where: { id: materialId }, select: { code: true } });
    return m?.code ?? materialId.toString();
  }

  /** Kho thật để xuất - cùng cách đóng gói (packagingSourceWarehouseCode): vật tư khai ở họ kho thành phẩm thì lấy kho
   *  thành phẩm QLSX chọn cho lệnh, còn lại lấy Material.warehouseId. */
  private async resolveSourceWarehouse(
    client: PrismaServiceType | PrismaTx,
    materialId: bigint,
    piWarehouseCode: string | null,
  ): Promise<{ id: bigint; code: string }> {
    const material = await client.material.findUnique({
      where: { id: materialId },
      select: { code: true, warehouse: { select: { id: true, code: true } } },
    });
    if (!material) throw new NotFoundException(`Không tìm thấy vật tư ${materialId}`);
    if (!material.warehouse) {
      throw new BadRequestException(
        `Vật tư ${material.code} chưa được cấu hình Kho - vào Admin > Vật tư để gán Kho trước khi xuất`,
      );
    }
    const code = packagingSourceWarehouseCode(material.warehouse.code, piWarehouseCode);
    if (code === material.warehouse.code) return material.warehouse;
    const real = await client.warehouse.findUnique({
      where: { code },
      select: { id: true, code: true },
    });
    if (!real) {
      throw new BadRequestException(
        `Kho thành phẩm "${code}" (QLSX đã chọn cho lệnh) không còn tồn tại - báo Admin kiểm tra lại`,
      );
    }
    return real;
  }

  private async findOrderOrThrow(id: string): Promise<AccessoryOrder> {
    const order = await this.prisma.productionOrder.findUnique({
      where: { id: parseBigIntId(id) },
      select: {
        id: true,
        bomRevisionId: true,
        quantity: true,
        productionInvoiceItemId: true,
        wireMaterialId: true,
        cushionMaterialId: true,
      },
    });
    if (!order) throw new NotFoundException(`Không tìm thấy lệnh xưởng ${id}`);
    return order;
  }
}
