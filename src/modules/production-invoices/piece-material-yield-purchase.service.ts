import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  Prisma,
  PurchaseProposalSource,
  PurchaseProposalStatus,
  StockReservationRefType,
} from '../../generated/prisma/client';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { cancelEmptiedDraftOrders } from '../purchase-proposals/supplier-order-cleanup.util';
import { recomputeProposalStatus } from '../purchase-proposals/purchase-proposal-status.util';
import { notifyPurchaseProposalCreated } from '../purchase-proposals/purchase-proposal-notify.util';
import { NotificationsService } from '../notifications/notifications.service';
import { ProductionBatchesService } from '../production-batches/production-batches.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { WorkshopWarehouseResolver } from '../stock/workshop-warehouse.util';
import { PieceMaterialYieldPurchaseResultDto } from './dto/piece-material-yield-purchase-result.dto';
import {
  DemandOrder,
  NonSteelSourcePreview,
  NonSteelRecomputeOptions,
  accumulatePieceBarsNeeded,
  groupPieceRequiredByRevision,
  missingWarehousePreviewMessage,
  neededWithOwnOutput,
  wastePctToBuy,
  nonSteelBuyQty,
  nonSteelUsableQty,
  PreviewCellInput,
  PreviewContext,
  loadPreviewCells,
  previewCellKey,
  previewNewBuyQty,
  shortClosedFilter,
  yieldBuysWholeUnits,
  toDemandOrder,
} from './non-steel-demand.util';
import { floorCountQty } from '../../common/utils/countable-unit.util';
import {
  findOpenProposalForRecompute,
  lockLiveInvoiceForRecompute,
} from '../../common/utils/purchase-proposal-lock.util';
import {
  PurchaseRecomputeEvent,
  emitPurchaseRecomputeNotifications,
  eventFromPlan,
  lineBasisOf,
  planPurchaseRecompute,
  sortItemsById,
  toRecomputeItem,
  applyOtherUnsignedWrites,
  applySignedLowering,
} from '../../common/utils/purchase-recompute.util';
import { NOT_CANCELLED_ORDER } from '../../common/utils/cancelled-order.util';
import { PURCHASE_TX_OPTIONS } from './purchase-tx-options';

/**
 * Tính nhu cầu mua nguyên liệu cho "vật tư thành phẩm" (piece có PieceMaterialYield - vd chân
 * nhôm needsHan=false, hoặc "pat" needsHan=true cắt từ tấm sắt lá) theo PieceMaterialYield, cho
 * 1 PI - KHÔNG qua CuttingProposal/SegmentSpec (pipeline đó khoá cứng materialGroup=STEEL_BAR và
 * giải bin-packing đa đoạn, sai tầm với tỷ lệ cố định 1 đơn vị→N cái, xem doc comment model
 * PieceMaterialYield). KHÔNG lọc theo needsHan (gỡ bỏ 2026-08-22) - piece nào có
 * PieceMaterialYield đều được tính, bất kể có cần Hàn sau đó hay không. "Kiểm tồn trước" đọc pool
 * ảo dùng CHUNG mọi PI (ProductionBatchesService.getPieceSupply - quyết định nghiệp vụ
 * 2026-08-22), không ghi StockLedger thật cho piece nào cả - chỉ ảnh hưởng tới SỐ LƯỢNG NGUYÊN
 * LIỆU đề xuất mua.
 */
@Injectable()
export class PieceMaterialYieldPurchaseService {
  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly productionBatchesService: ProductionBatchesService,
    private readonly stockReservationsService: StockReservationsService,
    private readonly notifications: NotificationsService,
  ) {}

  async computeAndUpsertProposals(
    productionInvoiceId: string,
    opts: NonSteelRecomputeOptions = {},
  ): Promise<PieceMaterialYieldPurchaseResultDto[]> {
    const piBigId = parseBigIntId(productionInvoiceId);
    const pi = await this.prisma.productionInvoice.findUnique({ where: { id: piBigId } });
    if (!pi) {
      throw new NotFoundException(`Không tìm thấy lệnh sản xuất ${productionInvoiceId}`);
    }

    // Mọi ProductionOrder (1 SKU/PO đã duyệt) thuộc PI này - 1 PI có thể có nhiều SKU/nhiều PO
    // (xem memory project_pi_multi_sku_multi_po), KHÔNG có sẵn hàm gộp nhu cầu piece nào ở tầng
    // PI trước tính năng này (chỉ có getPieceTransferPlan/listTransferCheckPieces, cả 2 đều theo
    // từng productionOrderId riêng lẻ).
    const orders = await this.prisma.productionOrder.findMany({
      where: { productionInvoiceItem: { productionInvoiceId: piBigId }, ...NOT_CANCELLED_ORDER },
    });
    if (orders.length === 0) {
      return [];
    }
    const demandOrders = orders.map(toDemandOrder);
    const bomRevisionIds = [...new Set(orders.map((o) => o.bomRevisionId))];

    const { bomPieces, yields, yieldsByRevisionPiece } = await this.loadYieldData(bomRevisionIds);
    const inScope = shortClosedFilter(opts);
    if (!yields.some((y) => inScope(y.materialId))) return [];

    // Gộp required theo (bản định mức, mảnh) qua mọi order/SKU của PI rồi tính số cây / tấm cần: phần ĐỌC SỐ dùng chung với đường
    // xem trước của màn duyệt lệnh (non-steel-demand.util.ts). L7 (danh sách lỗi 16/11, 18/11): mỗi (bản, mảnh) tra định mức của
    // CHÍNH bản đó.
    const groups = groupPieceRequiredByRevision(demandOrders, bomPieces);
    if (groups.length === 0) {
      return [];
    }

    const pieceIds = [...new Set(groups.map((g) => g.pieceKey))].map((k) => BigInt(k));
    const { supply, allYields } = await this.loadSupply(piBigId, pieceIds, yieldsByRevisionPiece);
    // Mảnh đã có (pool theo MẢNH, không theo bản định mức) chia lần lượt cho từng nhóm (bản, mảnh) theo thứ tự id bản - không đếm
    // 1 mảnh có sẵn 2 lần khi mảnh đó có ở 2 bản.
    const results: PieceMaterialYieldPurchaseResultDto[] = [];
    // Gộp theo materialId - nhiều piece có thể dùng chung 1 material (dù hiện luôn 1-1
    // piece↔material, khác material có thể phục vụ nhiều piece khác nhau).
    const barsNeededByMaterial = accumulatePieceBarsNeeded(groups, allYields, supply);

    for (const key of [...barsNeededByMaterial.keys()]) {
      if (!inScope(key)) barsNeededByMaterial.delete(key);
    }
    if (barsNeededByMaterial.size === 0) {
      return results;
    }

    // materialId đã khai Kho cho từng dòng - kiểm trước khi mở transaction (bất biến, không cần
    // nằm trong khoá), cùng idiom ConsumableMaterialPurchaseService.
    const warehouseByMaterial = new Map<
      string,
      { warehouseId: bigint; warehouseCode: string; receiveWarehouseCode: string | null }
    >();
    // Đợt 7 (chia 9 kho): vật tư Phôi của lệnh xưởng Phước An tồn/giữ chỗ/nhập ở kho Phôi Phước An.
    const resolver = new WorkshopWarehouseResolver(this.prisma);
    for (const materialIdStr of barsNeededByMaterial.keys()) {
      const materialId = BigInt(materialIdStr);
      const yieldRow = yields.find((y) => y.materialId === materialId);
      if (!yieldRow?.material.warehouse) {
        throw new BadRequestException(
          `Vật tư ${yieldRow?.material.code ?? materialIdStr} chưa được cấu hình Kho - vào Admin > Vật tư để gán Kho trước khi tính đề xuất mua`,
        );
      }
      const real = await resolver.resolveSupplyForPi(yieldRow.material.warehouse, piBigId);
      warehouseByMaterial.set(materialIdStr, {
        warehouseId: real.id,
        warehouseCode: real.code,
        receiveWarehouseCode: real.id !== yieldRow.material.warehouse.id ? real.code : null,
      });
    }

    // MỘT transaction cho CẢ PI (2026-08-25, thay vì mỗi vật tư 1 transaction/1 proposal riêng
    // như trước) - lý do kép: (1) tránh 1 PI có N vật tư "vật tư thành phẩm" thì tự vỡ thành N
    // PurchaseProposal (mỗi cái chỉ 1 dòng, tìm theo `items.some({materialId})` cũ không bao giờ
    // gộp lại được với nhau); (2) gộp chung được với đề xuất do CuttingProposalsService/
    // ConsumableMaterialPurchaseService tạo cho cùng PI - xem khoá "purchase-proposal-merge:<piId>"
    // dùng CHUNG ở cả 3 nơi. Khoá theo THỨ TỰ materialId tăng dần khi lock stock_quant, cùng lý do
    // tránh deadlock đã áp dụng ở 2 service kia.
    // Chỉ ghi kho nhận khi khác kho mặc định (Đợt 7) - giữ nguyên dữ liệu ghi của mọi lệnh Phú An.
    const receiveWarehouseOf = (materialIdStr: string) => {
      const code = warehouseByMaterial.get(materialIdStr)?.receiveWarehouseCode;
      return code ? { receiveWarehouseCode: code } : {};
    };

    const orderedMaterialIds = [...barsNeededByMaterial.keys()].sort();

    const computed: {
      materialId: bigint;
      materialIdStr: string;
      actualStock: number;
      buyQty: number;
      /** Phần thiếu chưa làm tròn, cho planPurchaseRecompute. */
      shortQty: number;
      appliedWastePct: number;
      requiredQty: number;
    }[] = [];

    let written: { id: bigint; status: PurchaseProposalStatus } | null = null;
    let createdProposal = false;

    const recomputeEvents: PurchaseRecomputeEvent[] = [];
    await this.prisma.$transaction(async (tx) => {
      if (!(await lockLiveInvoiceForRecompute(tx, piBigId))) return;
      // Rà soát 14/11 MH3: khoá đề xuất còn mở bằng CÙNG khoá với bước Giám đốc ký đơn, ở ĐẦU transaction (trước khoá
      // stock_quant / giữ chỗ - cùng thứ tự với luồng nhận hàng), xem findOpenProposalForRecompute().
      let found = await findOpenProposalForRecompute(tx, piBigId);

      for (const materialIdStr of orderedMaterialIds) {
        const materialId = BigInt(materialIdStr);
        const acc = barsNeededByMaterial.get(materialIdStr)!;
        const { warehouseId } = warehouseByMaterial.get(materialIdStr)!;
        const locked = await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
          SELECT "qty" FROM "stock_quant"
          WHERE "warehouseId" = ${warehouseId} AND "materialId" = ${materialId}
          FOR UPDATE
        `;
        // Đính chính audit độc lập 09/09 (rà soát nốt nhánh fixbug-28-08) - cùng lý do/cùng fix
        // ConsumableMaterialPurchaseService: `locked[0]` bỏ sót các dòng khác nếu vật tư có ≥2
        // bucket stockLengthMm, tính thiếu tồn thực có. Vật tư thành phẩm (chân nhôm/"pat") vĩnh
        // viễn chỉ nên có bucket 0, nhưng cộng dồn mọi dòng trả về để đúng bất kể vi phạm giả định
        // đó có xảy ra hay không.
        const materialForWaste = yields.find((y) => y.materialId === materialId)!.material;
        const rawStock = locked.reduce((sum, r) => sum + r.qty.toNumber(), 0);
        // Chỉ để ghi / hiển thị trên dòng mua. Phép tính bên dưới dùng rawStock còn nguyên phần lẻ (24/12/2026): bỏ phần lẻ của
        // tồn trước khi trừ giữ chỗ lẻ của lệnh khác thì mua thừa 1 cây.
        const actualStock = yieldBuysWholeUnits(materialForWaste.purchaseRoundUp)
          ? floorCountQty(rawStock)
          : rawStock;
        // Co giữ chỗ của CHÍNH PI (dòng của nguồn + dòng "của cả lệnh") về phần đã tiêu, SAU khoá stock_quant - cùng lý
        // do/cùng fix ConsumableMaterialPurchaseService (rà soát 14/11 MH1, xem releaseOwnHoldsForRecompute()).
        const own = await this.stockReservationsService.releaseOwnHoldsForRecompute(tx, {
          refType: StockReservationRefType.PIECE_MATERIAL_YIELD_PURCHASE,
          refId: piBigId.toString(),
          productionInvoiceId: piBigId,
          materialId,
          warehouseId,
        });
        // 2026-09-23 - cùng vá race đã áp dụng ở ConsumableMaterialPurchaseService: buyQty tính
        // theo tồn KHẢ DỤNG (trừ phần PI/luồng khác đã giữ chỗ), actualStock vẫn là tồn vật lý thật
        // để hiển thị/audit, không đổi ý nghĩa.
        const available = await this.stockReservationsService.getAvailableQty(
          tx,
          warehouseId,
          materialId,
          rawStock,
        );
        // % hao hụt khi mua (Material.purchaseWastePercentage) - 2026-11-04 (V3-3) đệm trên TOÀN BỘ
        // nhu cầu rồi mới trừ tồn khả dụng (nonSteelBuyQty, dùng chung với xem trước). Đơn vị ở đây
        // MẶC ĐỊNH là cây/tấm NGUYÊN (Int) nên ceil lại sau khi nhân - không mua lẻ cây/tấm.
        // 2026-10-10: ngoại lệ cho vật tư mua theo tấm LẺ (vd Tấm sắt la) - Admin ép giữ thập phân qua
        // Material.purchaseRoundUp=false. Tri-state: null/true đều ceil, chỉ false mới giữ thập phân.
        const wastePct = wastePctToBuy(
          acc,
          materialForWaste.purchaseWastePercentage?.toNumber() ?? 0,
        );
        const required = neededWithOwnOutput(acc, own.ownConsumedQty);
        const { consumeQty, buyQty, shortQty } = nonSteelBuyQty({
          required,
          available,
          ownConsumedQty: own.ownConsumedQty,
          inTransitQty: own.inTransitQty,
          wastePct,
          purchaseRoundUp: materialForWaste.purchaseRoundUp,
          defaultRoundUp: true,
        });
        computed.push({
          materialId,
          materialIdStr,
          actualStock,
          buyQty,
          shortQty,
          appliedWastePct: wastePct,
          requiredQty: required,
        });
        if (opts.lowerOnly) continue;
        await this.stockReservationsService.reserveOrAdjust(tx, {
          warehouseId,
          materialId,
          qty: own.sourceConsumedQty + consumeQty,
          refType: StockReservationRefType.PIECE_MATERIAL_YIELD_PURCHASE,
          refId: piBigId.toString(),
          productionInvoiceId: piBigId,
        });
      }

      // Đề xuất "còn mở" (khác PURCHASED, không lọc NEW - 2026-08-25) đã tìm + khoá ở đầu transaction (`found`).
      if (!found) {
        if (opts.lowerOnly) return;
        if (opts.shortClosedMaterialIds && computed.every((c) => c.buyQty === 0)) return;
        const firstMaterialIdStr = computed[0].materialIdStr;
        createdProposal = true;
        found = await tx.purchaseProposal.create({
          data: {
            sourceType: PurchaseProposalSource.PIECE_MATERIAL_YIELD,
            productionInvoiceId: piBigId,
            warehouseCode: warehouseByMaterial.get(firstMaterialIdStr)!.warehouseCode,
            items: {
              create: computed.map((c) => ({
                materialId: c.materialId,
                buyQty: c.buyQty,
                actualStock: c.actualStock,
                appliedWastePct: c.appliedWastePct,
                requiredQty: c.requiredQty,
                ...receiveWarehouseOf(c.materialIdStr),
                status: c.buyQty === 0 ? PurchaseProposalStatus.PURCHASED : undefined,
                purchasedAt: c.buyQty === 0 ? new Date() : undefined,
              })),
            },
          },
          include: { items: true },
        });
      } else {
        // Gom MỌI dòng của cùng vật tư; `planPurchaseRecompute` quyết định ghi dòng nào (nghiệp vụ 07/11): dòng ĐÃ ký
        // (PURCHASING) giữ nguyên, dòng chưa ký bỏ orderQty khi nhu cầu giảm, dòng PURCHASED chỉ tách phần thiếu.
        const itemsByMaterial = new Map<string, (typeof found.items)[number][]>();
        for (const it of sortItemsById(found.items)) {
          const key = it.materialId.toString();
          const list = itemsByMaterial.get(key);
          if (list) list.push(it);
          else itemsByMaterial.set(key, [it]);
        }
        const detachedOrderIds: (bigint | null | undefined)[] = []; // MUA5 19/11
        for (const c of computed) {
          const group = itemsByMaterial.get(c.materialIdStr) ?? [];
          const plan = planPurchaseRecompute(group.map(toRecomputeItem), c.shortQty, {
            ...opts,
            wholeUnits: yieldBuysWholeUnits(
              yields.find((y) => y.materialId === c.materialId)!.material.purchaseRoundUp,
            ),
          });
          await applySignedLowering(tx, plan.signedLower, {
            lines: group,
            computed: {
              actualStock: c.actualStock,
              appliedWastePct: c.appliedWastePct,
              requiredQty: c.requiredQty,
            },
          });
          detachedOrderIds.push(...(await applyOtherUnsignedWrites(tx, plan.otherUpdates, group)));
          if (plan.update) {
            const updateItemId = plan.update.itemId;
            const line = group.find((i) => i.id === updateItemId);
            if (plan.update.toPurchased) detachedOrderIds.push(line?.supplierOrderId);
            await tx.purchaseProposalItem.update({
              where: { id: plan.update.itemId },
              data: {
                buyQty: plan.update.buyQty,
                ...lineBasisOf(line, plan.update.buyQty, {
                  actualStock: c.actualStock,
                  appliedWastePct: c.appliedWastePct,
                  requiredQty: c.requiredQty,
                }),
                ...receiveWarehouseOf(c.materialIdStr),
                ...(plan.update.clearOrderQty ? { orderQty: null } : {}),
                // Đủ tồn: đóng dòng và rời khỏi đơn đặt hàng nháp nếu đang nằm trong đơn (13/11/2026).
                ...(plan.update.toPurchased
                  ? {
                      status: PurchaseProposalStatus.PURCHASED,
                      purchasedAt: new Date(),
                      supplierOrderId: null,
                    }
                  : {}),
              },
            });
          }
          if (plan.create) {
            await tx.purchaseProposalItem.create({
              data: {
                proposalId: found.id,
                materialId: c.materialId,
                buyQty: plan.create.buyQty,
                actualStock: c.actualStock,
                appliedWastePct: c.appliedWastePct,
                requiredQty: c.requiredQty,
                ...receiveWarehouseOf(c.materialIdStr),
                status: plan.create.toPurchased ? PurchaseProposalStatus.PURCHASED : undefined,
                purchasedAt: plan.create.toPurchased ? new Date() : undefined,
              },
            });
          }
          const ev = eventFromPlan(c.materialId, plan);
          if (ev) recomputeEvents.push(ev);
        }
        await cancelEmptiedDraftOrders(tx, detachedOrderIds);
      }

      await recomputeProposalStatus(tx, found.id);
      found = await tx.purchaseProposal.findUniqueOrThrow({
        where: { id: found.id },
        include: { items: true },
      });
      written = found;
    }, PURCHASE_TX_OPTIONS);
    // null = không còn đề xuất mở và không phải mua gì (shortClosedMaterialIds).
    const proposal = written as { id: bigint; status: PurchaseProposalStatus } | null;
    if (!proposal) return [];

    for (const c of computed) {
      const acc = barsNeededByMaterial.get(c.materialIdStr)!;
      const yieldRow = yields.find((y) => y.materialId === c.materialId)!;
      results.push(
        new PieceMaterialYieldPurchaseResultDto({
          materialId: c.materialIdStr,
          materialCode: yieldRow.material.code,
          requiredPieces: acc.requiredPieces,
          onHandPieces: acc.onHandPieces,
          piecesPerBar: acc.piecesPerBar,
          barsNeeded: c.requiredQty,
          actualStock: c.actualStock,
          buyQty: c.buyQty,
          purchaseProposalId: proposal.id.toString(),
          purchaseProposalStatus: proposal.status,
        }),
      );
    }

    await emitPurchaseRecomputeNotifications(
      this.prisma,
      this.notifications,
      piBigId,
      recomputeEvents,
    );
    if ((createdProposal || !opts.shortClosedMaterialIds) && !opts.lowerOnly) {
      await notifyPurchaseProposalCreated(this.prisma, this.notifications, proposal.id);
    }

    return results;
  }

  /** Mảnh đã có / đã làm của lệnh, kèm định mức của cả các bản chỉ SKU đã huỷ dùng (đường ghi và xem trước dùng chung). */
  private async loadSupply(
    piId: bigint,
    pieceIds: bigint[],
    yieldsByRevisionPiece: Awaited<ReturnType<typeof this.loadYieldData>>['yieldsByRevisionPiece'],
  ) {
    const supply = await this.productionBatchesService.getPieceSupply(piId, pieceIds);
    const missing = [...supply.made.keys()].filter((key) => !yieldsByRevisionPiece.has(key));
    if (missing.length === 0) return { supply, allYields: yieldsByRevisionPiece };
    const extra = await this.loadYieldData([
      ...new Set(missing.map((key) => BigInt(key.split(':')[0]))),
    ]);
    return {
      supply,
      allYields: new Map([...extra.yieldsByRevisionPiece, ...yieldsByRevisionPiece]),
    };
  }

  /** Định mức vật tư thành phẩm theo mảnh của các bản định mức (đường ghi và xem trước dùng chung). */
  private async loadYieldData(bomRevisionIds: bigint[]) {
    const [bomPieces, yields] = await Promise.all([
      // Không lọc needsHan - piece nào không có PieceMaterialYield sẽ tự bị bỏ qua bên dưới
      // (`if (!yieldRows.length) continue`), không cần lọc trước ở đây.
      this.prisma.bomPiece.findMany({
        where: { bomRevisionId: { in: bomRevisionIds } },
      }),
      this.prisma.pieceMaterialYield.findMany({
        where: { bomRevisionId: { in: bomRevisionIds } },
        include: { material: { include: { warehouse: true } } },
      }),
    ]);
    // 2026-10-03: 1 piece giờ có thể có NHIỀU dòng Tự tính (vd Pat vừa Tấm sắt la vừa Sắt phi) -
    // gộp theo mảng thay vì 1 dòng duy nhất (trước đây @@unique(bomRevisionId,pieceId) đảm bảo tối
    // đa 1 dòng, nay đã bỏ ràng buộc đó, @@unique thêm materialId).
    const yieldsByRevisionPiece = new Map<string, typeof yields>();
    for (const y of yields) {
      const key = `${y.bomRevisionId}:${y.pieceId}`;
      const arr = yieldsByRevisionPiece.get(key);
      if (arr) arr.push(y);
      else yieldsByRevisionPiece.set(key, [y]);
    }
    return { bomPieces, yields, yieldsByRevisionPiece };
  }

  /**
   * XEM TRƯỚC (việc 1 gói màn Sếp), CHỈ ĐỌC: dòng mua nguồn "vật tư thành phẩm theo mảnh" nếu `orders` (lệnh thật + lệnh ảo của dòng
   * chờ duyệt) được tính. Dùng đúng groupPieceRequiredByRevision / accumulatePieceBarsNeeded / nonSteelBuyQty / planPurchaseRecompute
   * của đường ghi, không khoá, không ghi. Nguồn ĐẦU TIÊN của đường ghi nên `ctx` chưa có giữ chỗ ảo. Vật tư chưa gắn kho -> cả
   * nguồn thành lỗi.
   */
  async previewDemand(
    piBigId: bigint,
    orders: DemandOrder[],
    ctx: PreviewContext,
  ): Promise<NonSteelSourcePreview> {
    const out: NonSteelSourcePreview = { lines: [], errors: [] };
    if (orders.length === 0) return out;
    const bomRevisionIds = [...new Set(orders.map((o) => o.bomRevisionId))];
    const { bomPieces, yields, yieldsByRevisionPiece } = await this.loadYieldData(bomRevisionIds);
    const groups = groupPieceRequiredByRevision(orders, bomPieces);
    if (groups.length === 0) return out;
    const pieceIds = [...new Set(groups.map((g) => g.pieceKey))].map((k) => BigInt(k));
    const { supply, allYields } = await this.loadSupply(piBigId, pieceIds, yieldsByRevisionPiece);
    const barsNeededByMaterial = accumulatePieceBarsNeeded(groups, allYields, supply);
    if (barsNeededByMaterial.size === 0) return out;

    const resolver = new WorkshopWarehouseResolver(this.prisma);
    const cells: PreviewCellInput[] = [];
    for (const materialIdStr of [...barsNeededByMaterial.keys()].sort()) {
      const acc = barsNeededByMaterial.get(materialIdStr)!;
      const yieldRow = yields.find((y) => y.materialId === BigInt(materialIdStr));
      if (!yieldRow?.material.warehouse) {
        out.errors.push({
          source: 'VAT_TU_TP',
          message: missingWarehousePreviewMessage(yieldRow?.material.code, 'VAT_TU_TP'),
          orderIds: [...acc.orderIds],
        });
        continue;
      }
      cells.push({
        warehouseId: (await resolver.resolveSupplyForPi(yieldRow.material.warehouse, piBigId)).id,
        materialId: BigInt(materialIdStr),
        spec: '',
      });
    }
    if (out.errors.length > 0) return out;

    const states = await loadPreviewCells(
      { db: this.prisma, stockReservations: this.stockReservationsService },
      ctx,
      {
        refType: StockReservationRefType.PIECE_MATERIAL_YIELD_PURCHASE,
        productionInvoiceId: piBigId,
        cells,
        sumAllSpecs: true,
      },
    );
    for (const cell of cells) {
      const acc = barsNeededByMaterial.get(cell.materialId.toString())!;
      const state = states.get(previewCellKey(cell))!;
      const material = yields.find((y) => y.materialId === cell.materialId)!.material;
      const required = neededWithOwnOutput(acc, state.ownConsumedQty);
      const { consumeQty, shortQty } = nonSteelBuyQty({
        required,
        available: state.available,
        ownConsumedQty: state.ownConsumedQty,
        inTransitQty: state.inTransitQty,
        wastePct: wastePctToBuy(acc, material.purchaseWastePercentage?.toNumber() ?? 0),
        purchaseRoundUp: material.purchaseRoundUp,
        defaultRoundUp: true,
      });
      ctx.hold(cell.warehouseId, cell.materialId, '', consumeQty);
      out.lines.push({
        materialId: cell.materialId,
        spec: null,
        source: 'VAT_TU_TP',
        warehouseId: cell.warehouseId,
        needQty: required,
        availableQty: nonSteelUsableQty(state),
        buyQty: previewNewBuyQty(ctx, cell.materialId, undefined, shortQty, {
          wholeUnits: yieldBuysWholeUnits(material.purchaseRoundUp),
        }),
        orderIds: [...acc.orderIds],
        note: null,
      });
    }
    return out;
  }
}
