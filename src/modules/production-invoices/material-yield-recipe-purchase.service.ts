import {
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  PurchaseProposalSource,
  PurchaseProposalStatus,
  StockReservationRefType,
} from '../../generated/prisma/client';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { cancelEmptiedDraftOrders } from '../purchase-proposals/supplier-order-cleanup.util';
import { recomputeProposalStatus } from '../purchase-proposals/purchase-proposal-status.util';
import { notifyPurchaseProposalCreated } from '../purchase-proposals/purchase-proposal-notify.util';
import { effectiveOrderQty } from '../purchase-proposals/purchase-order-qty.util';
import { NotificationsService } from '../notifications/notifications.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { WorkshopWarehouseResolver } from '../stock/workshop-warehouse.util';
import { MaterialYieldRecipesService } from '../material-yield-recipes/material-yield-recipes.service';
import {
  SHARED_POOL_WASTE,
  sharedPoolInputNeed,
  sharedPoolShortfall,
  type SharedRecipeNeed,
} from '../material-yield-recipes/shared-pool.util';
import {
  loadSharedPoolDemand,
  loadSharedPoolOpenItems,
  loadSharedPoolRecipes,
  rootWorkshopId,
  sharedPoolIncomingQty,
  sharedPoolInputAvailable,
  sharedPoolStockQty,
  sharedPoolWarehouse,
  sharedPoolWarehouseId,
} from '../material-yield-recipes/shared-pool-demand.util';
import { MaterialYieldRecipePurchaseResultDto } from './dto/material-yield-recipe-purchase-result.dto';
import {
  DemandOrder,
  NonSteelSourcePreview,
  missingWarehousePreviewMessage,
  nonSteelBuyQty,
  nonSteelUsableQty,
  PreviewCellInput,
  PreviewContext,
  loadPreviewCells,
  previewCellKey,
  previewNewBuyQty,
  recipeOwnInputQty,
  recipeOwnRequiredOutput,
  virtualSharedPoolRemainingByOutput,
} from './non-steel-demand.util';
import { findOpenProposalForRecompute } from '../../common/utils/purchase-proposal-lock.util';
import {
  PurchaseRecomputeEvent,
  notifyPurchaseOrderQtyReset,
  emitPurchaseRecomputeNotifications,
  eventFromPlan,
  planPurchaseRecompute,
  sortItemsById,
  toRecomputeItem,
  applySignedLowering,
} from '../../common/utils/purchase-recompute.util';
import { PURCHASE_TX_OPTIONS } from './purchase-tx-options';

/**
 * Tính nhu cầu mua nguyên liệu ĐẦU VÀO (vd thanh nhôm) cho "vật tư thành phẩm KHÔNG gắn piece" (vd
 * chân nhôm, model MaterialYieldRecipe) cho 1 PI - phần "Mua hàng" còn thiếu của tính năng 2026-10-01
 * (field `MaterialYieldRecipe.inputMaterialId` đã được UI gắn nhãn "nguyên liệu mua" ngay từ đầu,
 * xem MaterialYieldRecipesPage.tsx, nhưng chưa từng được nối vào PurchaseProposal - Mua hàng không
 * có cách nào biết cần mua thêm). Mirror PieceMaterialYieldPurchaseService (dành cho piece CÓ
 * PieceMaterialYield như "pat") gần như 1-1, chỉ khác nguồn tính nhu cầu: đọc thẳng
 * MaterialYieldRecipesService.getProductionDemand() (đã gộp sẵn theo PieceMaterialItem.
 * includeInWeaving qua MỌI mảnh cần đan dùng outputMaterial này trong PI, KHÔNG qua BomPiece/pieceId
 * trực tiếp như PieceMaterialYield cũ) thay vì tự tính lại từ đầu.
 */
/** Dòng chưa có Giám đốc ký (còn sửa số được). */
const UNSIGNED_STATUSES: PurchaseProposalStatus[] = [
  PurchaseProposalStatus.NEW,
  PurchaseProposalStatus.QUOTING,
  PurchaseProposalStatus.SUBMITTED,
];

/** Kết quả tính mua gộp của 1 vật tư vào ở 1 xưởng. `added` > 0: đã thêm; < 0: đã hạ dòng chưa ký; 0: không đổi. */
export interface SharedPoolInputResult {
  materialCode: string;
  need: number;
  available: number;
  incoming: number;
  added: number;
}

/** Số mua của người mua bị đặt lại về số cần mua (gửi tin sau commit). */
interface SharedPoolOrderQtyReset {
  productionInvoiceId: bigint;
  materialId: bigint;
  oldOrderQty: number;
  newBuyQty: number;
  slipPrinted: boolean;
}

/** Trả về của Admin "Tính mua tồn chung". */
export interface SharedPoolRecomputeResult {
  workshops: { workshopName: string; inputs: SharedPoolInputResult[] }[];
}

@Injectable()
export class MaterialYieldRecipePurchaseService {
  private readonly logger = new Logger(MaterialYieldRecipePurchaseService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly materialYieldRecipesService: MaterialYieldRecipesService,
    private readonly stockReservationsService: StockReservationsService,
    private readonly notifications: NotificationsService,
  ) {}

  async computeAndUpsertProposals(
    productionInvoiceId: string,
    /** Huỷ lệnh theo SKU (23/11/2026): hạ buyQty dòng đã ký xuống nhu cầu mới - xem planSignedLowering. */
    opts: { lowerSignedOnDrop?: boolean } = {},
  ): Promise<MaterialYieldRecipePurchaseResultDto[]> {
    // Lỗi C (07/12/2026): MUA GỘP cho tồn chung chốt, pat chạy TRƯỚC phần theo lệnh - phần theo lệnh trả [] sớm khi lệnh không
    // có chân nhôm... (R6), nếu đặt sau thì lệnh chỉ có chốt / pat không bao giờ mua tồn chung. Lỗi của lượt tồn chung không chặn
    // phần theo lệnh: chạy xong phần theo lệnh rồi mới ném lại để đường báo lỗi sẵn có (NON_STEEL_PURCHASE_FAILED) thấy.
    let sharedPoolError: Error | undefined;
    try {
      await this.computeSharedPoolForPi(parseBigIntId(productionInvoiceId));
    } catch (error) {
      sharedPoolError = error instanceof Error ? error : new Error(String(error));
    }
    let results: MaterialYieldRecipePurchaseResultDto[];
    try {
      results = await this.computeOwnProposals(productionInvoiceId, opts);
    } catch (error) {
      if (sharedPoolError) {
        this.logger.error(
          `Mua tồn chung chốt/pat cũng lỗi (PI ${productionInvoiceId}): ${sharedPoolError.message}`,
        );
      }
      throw error;
    }
    if (sharedPoolError) throw sharedPoolError;
    return results;
  }

  /** Lượt mua gộp tồn chung cho lệnh vừa duyệt: xưởng của lệnh, mọi vật tư vào của công thức đã bật. */
  private async computeSharedPoolForPi(piBigId: bigint): Promise<void> {
    if ((await loadSharedPoolRecipes(this.prisma)).length === 0) return;
    const resolver = new WorkshopWarehouseResolver(this.prisma);
    const workshopId =
      (await resolver.supplyWorkshopIdOfPi(piBigId)) ?? (await rootWorkshopId(this.prisma));
    if (workshopId == null) return;
    const { touchedProposalIds } = await this.applySharedPool(piBigId, workshopId);
    for (const proposalId of touchedProposalIds) {
      await notifyPurchaseProposalCreated(this.prisma, this.notifications, proposalId);
    }
  }

  /**
   * Admin "Tính mua tồn chung" (lúc bật, hoặc làm bù khi lượt tự động lỗi): chạy mua gộp cho MỌI (xưởng, vật tư vào) đang có nhu
   * cầu. Dòng đặt vào đề xuất đang mở của lệnh chưa xong duyệt gần nhất ở xưởng có nhu cầu vật tư đó (không có lệnh nào = nhu cầu
   * 0, bỏ qua). Idempotent: lần 2 thấy "đang về" của lần 1 nên không tạo dòng trùng. Xưởng lỗi ghi tiếp xưởng khác, cuối cùng 409.
   */
  async recomputeSharedPoolPurchase(): Promise<SharedPoolRecomputeResult> {
    const recipes = await loadSharedPoolRecipes(this.prisma);
    if (recipes.length === 0) return { workshops: [] };
    const demand = await loadSharedPoolDemand(this.prisma);
    if (demand.length === 0) return { workshops: [] };

    const items = await this.prisma.productionInvoiceItem.findMany({
      where: { id: { in: [...new Set(demand.map((d) => d.productionInvoiceItemId))] } },
      select: { id: true, decidedAt: true },
    });
    const decidedAtOf = new Map(items.map((i) => [i.id.toString(), i.decidedAt?.getTime() ?? 0]));
    const workshopIds = [...new Set(demand.map((d) => d.workshopId))].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const workshops = await this.prisma.workshop.findMany({
      where: { id: { in: workshopIds } },
      select: { id: true, name: true },
    });
    const nameOf = new Map(workshops.map((w) => [w.id.toString(), w.name]));
    const inputIds = [...new Set(recipes.map((r) => r.inputMaterialId))].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );

    const out: SharedPoolRecomputeResult = { workshops: [] };
    const failures: { workshopName: string; message: string }[] = [];
    for (const workshopId of workshopIds) {
      const workshopName = nameOf.get(workshopId.toString()) ?? `xưởng ${workshopId}`;
      const entry: SharedPoolRecomputeResult['workshops'][number] = { workshopName, inputs: [] };
      try {
        for (const inputId of inputIds) {
          const outputIds = new Set(
            recipes
              .filter((r) => r.inputMaterialId === inputId)
              .map((r) => r.outputMaterialId.toString()),
          );
          const rows = demand.filter(
            (d) => d.workshopId === workshopId && outputIds.has(d.outputMaterialId.toString()),
          );
          if (rows.length === 0) continue;
          // Lệnh duyệt gần nhất (giờ duyệt lớn nhất; hoà thì SKU lập sau).
          const latest = rows.reduce((best, d) => {
            const a = decidedAtOf.get(d.productionInvoiceItemId.toString()) ?? 0;
            const b = decidedAtOf.get(best.productionInvoiceItemId.toString()) ?? 0;
            return a > b || (a === b && d.productionInvoiceItemId > best.productionInvoiceItemId)
              ? d
              : best;
          });
          const applied = await this.applySharedPool(latest.productionInvoiceId, workshopId, [
            inputId,
          ]);
          for (const r of applied.results) {
            entry.inputs.push({
              materialCode: r.materialCode,
              need: r.need,
              available: r.available,
              incoming: r.incoming,
              added: r.added,
            });
          }
          for (const proposalId of applied.touchedProposalIds) {
            await notifyPurchaseProposalCreated(this.prisma, this.notifications, proposalId);
          }
        }
      } catch (error) {
        // Câu tiếng Việt của mình (HttpException) giữ nguyên; lỗi khác (Prisma / hệ thống, tiếng Anh) chỉ vào log.
        failures.push({
          workshopName,
          message: error instanceof HttpException ? error.message : 'lỗi hệ thống - xem log',
        });
        this.logger.error(
          `Tính mua tồn chung lỗi ở ${workshopName}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
        );
      }
      out.workshops.push(entry);
    }
    if (failures.length > 0) {
      throw new ConflictException(
        failures
          .map(
            (f) =>
              `Tính mua tồn chung chưa xong ở ${f.workshopName}: ${f.message} - các xưởng khác đã ghi`,
          )
          .join('; '),
      );
    }
    return out;
  }

  /**
   * Cả lệnh vừa huỷ (OrderCancellationService): nhu cầu chốt / pat của lệnh không còn -> chạy lại mua gộp cho xưởng của lệnh để hạ
   * phần thừa chưa ký. Dòng đặt thêm (nếu còn thiếu) vào lệnh chưa xong duyệt gần nhất của xưởng; không còn lệnh nào thì dùng lệnh
   * huỷ làm chỗ giữ khoá (nhu cầu = 0 nên chỉ hạ, không thêm).
   */
  async recomputeSharedPoolForCancelledInvoice(piId: bigint): Promise<void> {
    if ((await loadSharedPoolRecipes(this.prisma)).length === 0) return;
    const workshopId =
      (await new WorkshopWarehouseResolver(this.prisma).supplyWorkshopIdOfPi(piId)) ??
      (await rootWorkshopId(this.prisma));
    if (workshopId == null) return;
    const demand = await loadSharedPoolDemand(this.prisma, { workshopIds: [workshopId] });
    let targetPi = piId;
    if (demand.length > 0) {
      const items = await this.prisma.productionInvoiceItem.findMany({
        where: { id: { in: demand.map((d) => d.productionInvoiceItemId) } },
        select: { id: true, decidedAt: true },
      });
      const at = new Map(items.map((i) => [i.id, i.decidedAt?.getTime() ?? 0]));
      targetPi = demand.reduce((best, d) =>
        (at.get(d.productionInvoiceItemId) ?? 0) > (at.get(best.productionInvoiceItemId) ?? 0)
          ? d
          : best,
      ).productionInvoiceId;
    }
    const { touchedProposalIds } = await this.applySharedPool(targetPi, workshopId);
    for (const proposalId of touchedProposalIds) {
      await notifyPurchaseProposalCreated(this.prisma, this.notifications, proposalId);
    }
  }

  /**
   * Mua gộp tồn chung cho (xưởng, vật tư vào) trong 1 transaction, đặt dòng vào đề xuất đang mở của `piId`.
   * Khoá: `purchase-proposal-merge:<pi>` (cùng mọi nguồn mua của lệnh) RỒI `shared-pool-purchase:<xưởng>:<vật tư vào>` (theo thứ
   * tự id tăng) - 2 lần duyệt cùng lúc không cùng thấy "đang về" cũ nên không mua 2 lần (R1).
   *  - thiếu > 0: tăng dòng sharedPool chưa ký của đề xuất đang mở của lệnh (không có thì tạo dòng / đề xuất).
   *  - thiếu < 0: hạ dòng sharedPool chưa ký nhận ở xưởng (mọi lệnh), mới nhất trước; dòng đã ký không đụng (L5, không áp L17).
   */
  private async applySharedPool(
    piId: bigint,
    workshopId: bigint,
    onlyInputIds?: bigint[],
  ): Promise<{ results: SharedPoolInputResult[]; touchedProposalIds: bigint[] }> {
    const results: SharedPoolInputResult[] = [];
    const touched = new Set<bigint>();
    const resets: SharedPoolOrderQtyReset[] = [];
    await this.prisma.$transaction(async (tx) => {
      await lockBusinessKey(tx, `purchase-proposal-merge:${piId}`);
      const found = await findOpenProposalForRecompute(tx, piId);
      let proposalId: bigint | null = found?.id ?? null;

      const allRecipes = await loadSharedPoolRecipes(tx);
      const recipes = onlyInputIds
        ? allRecipes.filter((r) => onlyInputIds.includes(r.inputMaterialId))
        : allRecipes;
      if (recipes.length === 0) return;
      const inputIds = [...new Set(recipes.map((r) => r.inputMaterialId))].sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      for (const inputId of inputIds) {
        await lockBusinessKey(tx, `shared-pool-purchase:${workshopId}:${inputId}`);
      }

      // Đọc SAU khoá: nhu cầu mọi lệnh chưa xong của xưởng + tồn + đang về.
      const demand = await loadSharedPoolDemand(tx, {
        workshopIds: [workshopId],
        outputMaterialIds: recipes.map((r) => r.outputMaterialId),
      });
      const demandByOutput = new Map<string, number>();
      for (const d of demand) {
        const key = d.outputMaterialId.toString();
        demandByOutput.set(key, (demandByOutput.get(key) ?? 0) + d.remaining);
      }
      const materials = await tx.material.findMany({
        where: { id: { in: inputIds } },
        select: { id: true, code: true },
      });
      const codeOf = new Map(materials.map((m) => [m.id.toString(), m.code]));

      for (const inputId of inputIds) {
        const perRecipe: SharedRecipeNeed[] = [];
        for (const recipe of recipes.filter((r) => r.inputMaterialId === inputId)) {
          const outputWarehouseId = await sharedPoolWarehouseId(
            tx,
            recipe.outputMaterialId,
            workshopId,
          );
          perRecipe.push({
            outputNeed: demandByOutput.get(recipe.outputMaterialId.toString()) ?? 0,
            outputStock: await sharedPoolStockQty(tx, outputWarehouseId, recipe.outputMaterialId),
            piecesPerBar: recipe.piecesPerBar,
          });
        }
        const need = sharedPoolInputNeed(perRecipe);
        const wh = await sharedPoolWarehouse(tx, inputId, workshopId);
        const onHand = await sharedPoolStockQty(tx, wh.id, inputId);
        const available = await sharedPoolInputAvailable(tx, wh.id, inputId);
        const openItems = await loadSharedPoolOpenItems(tx, { materialId: inputId, warehouse: wh });
        // 2 lần tính (N1): TĂNG theo số THỰC MUA (người mua mua dư thì phần dư đã phủ nhu cầu); HẠ theo số CẦN MUA (buyQty, số phần
        // mềm tự tính) - người mua cố ý mua dư (số mua > cần mua) mà nhu cầu không đổi thì không bị hạ về.
        const incoming = sharedPoolIncomingQty(openItems);
        const shortfall = sharedPoolShortfall({ need, available, incoming });
        const surplus = -sharedPoolShortfall({
          need,
          available,
          incoming: sharedPoolIncomingQty(openItems, 'buy'),
        });
        let added = 0;

        if (shortfall > 0) {
          const own = openItems.find(
            (i) => i.proposal.productionInvoiceId === piId && UNSIGNED_STATUSES.includes(i.status),
          );
          const base = {
            actualStock: onHand,
            appliedWastePct: SHARED_POOL_WASTE * 100,
          };
          if (own) {
            // "Đang về" tính theo SỐ THỰC MUA (người mua có thể đã nhập số mua > cần mua): số mới = thực mua + thiếu, bỏ
            // orderQty vì nó nhỏ hơn số mới.
            const effective = effectiveOrderQty(
              own.buyQty.toNumber(),
              own.orderQty?.toNumber() ?? null,
            );
            const newBuy = effective + shortfall;
            const { count } = await tx.purchaseProposalItem.updateMany({
              where: { id: own.id, status: own.status },
              data: {
                buyQty: newBuy,
                requiredQty: newBuy,
                ...(own.orderQty != null ? { orderQty: null } : {}),
                ...base,
              },
            });
            if (count > 0) {
              added = shortfall;
              proposalId = own.proposalId;
              touched.add(own.proposalId);
            }
          } else {
            const itemData = {
              materialId: inputId,
              buyQty: shortfall,
              requiredQty: shortfall,
              sharedPool: true,
              ...base,
              ...(wh.isDefault ? {} : { receiveWarehouseCode: wh.code }),
            };
            if (proposalId == null) {
              const created = await tx.purchaseProposal.create({
                data: {
                  sourceType: PurchaseProposalSource.MATERIAL_YIELD_RECIPE,
                  productionInvoiceId: piId,
                  warehouseCode: wh.code,
                  items: { create: [itemData] },
                },
                select: { id: true },
              });
              proposalId = created.id;
            } else {
              await tx.purchaseProposalItem.create({ data: { proposalId, ...itemData } });
            }
            added = shortfall;
            touched.add(proposalId);
          }
          if (proposalId != null) await recomputeProposalStatus(tx, proposalId);
        } else if (surplus > 0) {
          added = -(await this.lowerSharedPoolLines(tx, openItems, surplus, resets));
        }

        // Làm tròn 4 số lẻ chỉ ở kết quả trả về (không đổi cách tính).
        const r4 = (n: number) => Math.round(n * 1e4) / 1e4;
        results.push({
          materialCode: codeOf.get(inputId.toString()) ?? inputId.toString(),
          need: r4(need),
          available: r4(available),
          incoming: r4(incoming),
          added,
        });
      }
    }, PURCHASE_TX_OPTIONS);
    // Số mua của người mua bị đặt lại (nhu cầu giảm xuống dưới số mua) -> báo nhập lại, cùng loại tin các nguồn mua khác dùng.
    for (const r of resets) {
      await notifyPurchaseOrderQtyReset(this.prisma, this.notifications, r);
    }
    return { results, touchedProposalIds: [...touched] };
  }

  /**
   * Hạ các dòng sharedPool CHƯA ký (mới nhất trước) tổng cộng `excess`, tính theo số CẦN MUA (buyQty - đã nhận). `updateMany` có
   * điều kiện trạng thái: dòng vừa được ký giữa chừng thì bỏ qua (không ghi đè dòng đã ký, L5). Dòng về 0 thì đóng "đủ tồn" và rời
   * đơn nháp như các nguồn khác. Số mua (orderQty) lớn hơn số cần mua mới thì bỏ và ghi vào `resets` để báo người mua nhập lại.
   * Không lấy khoá `purchase-proposal-mutate` của đề xuất lệnh khác (đảo thứ tự khoá với luồng duyệt của lệnh đó).
   */
  private async lowerSharedPoolLines(
    tx: PrismaTx,
    openItems: Awaited<ReturnType<typeof loadSharedPoolOpenItems>>,
    excess: number,
    resets: SharedPoolOrderQtyReset[],
  ): Promise<number> {
    let remaining = excess;
    let lowered = 0;
    const touchedProposals = new Set<bigint>();
    const detachedOrderIds: (bigint | null | undefined)[] = [];
    const unsigned = openItems.filter((i) => UNSIGNED_STATUSES.includes(i.status));
    for (const it of [...unsigned].reverse()) {
      if (remaining <= 1e-9) break;
      const buy = it.buyQty.toNumber();
      const order = it.orderQty?.toNumber() ?? null;
      const cut = Math.min(remaining, Math.max(0, buy - it.receivedQty.toNumber()));
      if (cut <= 1e-9) continue;
      const newBuy = Math.max(0, buy - cut);
      const clearOrder = order != null && order > newBuy;
      const toPurchased = newBuy === 0 && it.status === PurchaseProposalStatus.NEW;
      const { count } = await tx.purchaseProposalItem.updateMany({
        where: { id: it.id, status: it.status, sharedPool: true },
        data: {
          buyQty: newBuy,
          requiredQty: newBuy,
          ...(clearOrder ? { orderQty: null } : {}),
          ...(toPurchased
            ? {
                status: PurchaseProposalStatus.PURCHASED,
                purchasedAt: new Date(),
                supplierOrderId: null,
              }
            : {}),
        },
      });
      if (count === 0) continue;
      remaining -= cut;
      lowered += cut;
      touchedProposals.add(it.proposalId);
      if (toPurchased) detachedOrderIds.push(it.supplierOrderId);
      if (clearOrder && newBuy > 0 && it.proposal.productionInvoiceId != null) {
        resets.push({
          productionInvoiceId: it.proposal.productionInvoiceId,
          materialId: it.materialId,
          oldOrderQty: order,
          newBuyQty: newBuy,
          slipPrinted: it.status === PurchaseProposalStatus.SUBMITTED || it.supplierOrderId != null,
        });
      }
    }
    for (const proposalId of touchedProposals) await recomputeProposalStatus(tx, proposalId);
    await cancelEmptiedDraftOrders(tx, detachedOrderIds);
    return lowered;
  }

  /** Phần THEO LỆNH (chân nhôm...): công thức đã bật tồn chung bị bỏ qua ở `getProductionDemand`. */
  private async computeOwnProposals(
    productionInvoiceId: string,
    opts: { lowerSignedOnDrop?: boolean },
  ): Promise<MaterialYieldRecipePurchaseResultDto[]> {
    const piBigId = parseBigIntId(productionInvoiceId);
    const pi = await this.prisma.productionInvoice.findUnique({ where: { id: piBigId } });
    if (!pi) {
      throw new NotFoundException(`Không tìm thấy lệnh sản xuất ${productionInvoiceId}`);
    }

    const demand = await this.materialYieldRecipesService.getProductionDemand(productionInvoiceId);
    const needed = demand.filter((d) => d.requiredInputQty > 0);
    if (needed.length === 0) {
      return [];
    }

    // Gộp theo inputMaterialId - 2 recipe khác nhau (2 outputMaterial khác nhau) vẫn có thể dùng
    // chung 1 nguyên liệu đầu vào (vd 2 loại vật tư thành phẩm cùng cắt từ 1 loại thanh nhôm).
    const neededByMaterial = new Map<
      string,
      { requiredInputQty: number; recipeIds: string[]; outputMaterialCode: string }
    >();
    for (const d of needed) {
      const acc = neededByMaterial.get(d.inputMaterialId) ?? {
        requiredInputQty: 0,
        recipeIds: [],
        outputMaterialCode: d.outputMaterialCode,
      };
      acc.requiredInputQty += d.requiredInputQty;
      acc.recipeIds.push(d.recipeId);
      neededByMaterial.set(d.inputMaterialId, acc);
    }

    const inputMaterialIds = [...neededByMaterial.keys()].map((id) => BigInt(id));
    const materials = await this.prisma.material.findMany({
      where: { id: { in: inputMaterialIds } },
      include: { warehouse: true },
    });
    const materialById = new Map(materials.map((m) => [m.id.toString(), m]));

    // piecesPerBar chỉ để hiển thị (đã tính SẴN vào requiredInputQty qua getProductionDemand) - đọc
    // thẳng từ recipe gốc thay vì back-tính lại từ required/shortfall (sai đơn vị khi nhiều recipe
    // gộp chung 1 material).
    const recipeIds = needed.map((d) => BigInt(d.recipeId));
    const recipes = await this.prisma.materialYieldRecipe.findMany({
      where: { id: { in: recipeIds } },
    });
    const piecesPerBarByRecipe = new Map(recipes.map((r) => [r.id.toString(), r.piecesPerBar]));

    // materialId đã khai Kho cho từng dòng - kiểm trước khi mở transaction (bất biến, không cần
    // nằm trong khoá), cùng idiom PieceMaterialYieldPurchaseService/ConsumableMaterialPurchaseService.
    const warehouseByMaterial = new Map<
      string,
      { warehouseId: bigint; warehouseCode: string; receiveWarehouseCode: string | null }
    >();
    // Đợt 7 (chia 9 kho): vật tư Phôi của lệnh xưởng Phước An tồn/giữ chỗ/nhập ở kho Phôi Phước An.
    const resolver = new WorkshopWarehouseResolver(this.prisma);
    for (const materialIdStr of neededByMaterial.keys()) {
      const material = materialById.get(materialIdStr);
      if (!material?.warehouse) {
        throw new BadRequestException(
          `Vật tư ${material?.code ?? materialIdStr} chưa được cấu hình Kho - vào Admin > Vật tư để gán Kho trước khi tính đề xuất mua`,
        );
      }
      const real = await resolver.resolveSupplyForPi(material.warehouse, piBigId);
      warehouseByMaterial.set(materialIdStr, {
        warehouseId: real.id,
        warehouseCode: real.code,
        receiveWarehouseCode: real.id !== material.warehouse.id ? real.code : null,
      });
    }

    // MỘT transaction cho CẢ PI, cùng khoá merge "purchase-proposal-merge:<piId>" DÙNG CHUNG với
    // CuttingProposalsService/ConsumableMaterialPurchaseService/PieceMaterialYieldPurchaseService -
    // để 1 PI có nhiều nguồn đề xuất mua (sắt/vật tư tiêu hao/pat/vật tư thành phẩm) đều gộp lại
    // thành đúng 1 PurchaseProposal, không vỡ thành nhiều bản rời rạc.
    // Chỉ ghi kho nhận khi khác kho mặc định (Đợt 7) - giữ nguyên dữ liệu ghi của mọi lệnh Phú An.
    const receiveWarehouseOf = (materialIdStr: string) => {
      const code = warehouseByMaterial.get(materialIdStr)?.receiveWarehouseCode;
      return code ? { receiveWarehouseCode: code } : {};
    };

    const orderedMaterialIds = [...neededByMaterial.keys()].sort();

    const computed: {
      materialId: bigint;
      materialIdStr: string;
      actualStock: number;
      buyQty: number;
      appliedWastePct: number;
      requiredQty: number;
    }[] = [];

    let proposal!: { id: bigint; status: PurchaseProposalStatus };

    const recomputeEvents: PurchaseRecomputeEvent[] = [];
    await this.prisma.$transaction(async (tx) => {
      await lockBusinessKey(tx, `purchase-proposal-merge:${piBigId}`);
      // Rà soát 14/11 MH3: khoá đề xuất còn mở bằng CÙNG khoá với bước Giám đốc ký đơn, ở ĐẦU transaction (trước khoá
      // stock_quant / giữ chỗ - cùng thứ tự với luồng nhận hàng), xem findOpenProposalForRecompute().
      let found = await findOpenProposalForRecompute(tx, piBigId);

      for (const materialIdStr of orderedMaterialIds) {
        const materialId = BigInt(materialIdStr);
        const acc = neededByMaterial.get(materialIdStr)!;
        const { warehouseId } = warehouseByMaterial.get(materialIdStr)!;
        const locked = await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
          SELECT "qty" FROM "stock_quant"
          WHERE "warehouseId" = ${warehouseId} AND "materialId" = ${materialId}
          FOR UPDATE
        `;
        const actualStock = Math.floor(locked.reduce((sum, r) => sum + r.qty.toNumber(), 0));
        // Co giữ chỗ của CHÍNH PI (dòng của nguồn + dòng "của cả lệnh") về phần đã tiêu, SAU khoá stock_quant - cùng lý
        // do/cùng fix ConsumableMaterialPurchaseService (rà soát 14/11 MH1, xem releaseOwnHoldsForRecompute()).
        const own = await this.stockReservationsService.releaseOwnHoldsForRecompute(tx, {
          refType: StockReservationRefType.MATERIAL_YIELD_RECIPE_PURCHASE,
          refId: piBigId.toString(),
          productionInvoiceId: piBigId,
          materialId,
          warehouseId,
        });
        const available = await this.stockReservationsService.getAvailableQty(
          tx,
          warehouseId,
          materialId,
          actualStock,
        );
        // % hao hụt khi mua (Material.purchaseWastePercentage) - 2026-11-04 (V3-3) đệm trên TOÀN BỘ
        // nhu cầu rồi mới trừ tồn khả dụng (nonSteelBuyQty, dùng chung với xem trước). Đơn vị ở đây
        // MẶC ĐỊNH là cây/tấm NGUYÊN (Int) nên ceil lại sau khi nhân - không mua lẻ cây/tấm.
        // 2026-10-10: ngoại lệ vật tư mua theo tấm LẺ - Admin ép giữ thập phân qua Material.purchaseRoundUp=false.
        // Tri-state: null/true đều ceil (mặc định gốc của luồng này), chỉ false mới giữ thập phân.
        const materialForWaste = materialById.get(materialIdStr)!;
        const wastePct = materialForWaste.purchaseWastePercentage?.toNumber() ?? 0;
        const { consumeQty, buyQty } = nonSteelBuyQty({
          required: acc.requiredInputQty,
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
          appliedWastePct: wastePct,
          requiredQty: acc.requiredInputQty,
        });
        await this.stockReservationsService.reserveOrAdjust(tx, {
          warehouseId,
          materialId,
          qty: own.sourceConsumedQty + consumeQty,
          refType: StockReservationRefType.MATERIAL_YIELD_RECIPE_PURCHASE,
          refId: piBigId.toString(),
          productionInvoiceId: piBigId,
        });
      }

      // Đề xuất "còn mở" (khác PURCHASED) đã tìm + khoá ở đầu transaction (`found`) - cùng idiom 3 service kia.
      if (!found) {
        const firstMaterialIdStr = computed[0].materialIdStr;
        found = await tx.purchaseProposal.create({
          data: {
            sourceType: PurchaseProposalSource.MATERIAL_YIELD_RECIPE,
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
          const plan = planPurchaseRecompute(group.map(toRecomputeItem), c.buyQty, opts);
          await applySignedLowering(tx, plan.signedLower);
          if (plan.update) {
            const updateItemId = plan.update.itemId;
            if (plan.update.toPurchased) {
              detachedOrderIds.push(group.find((i) => i.id === updateItemId)?.supplierOrderId);
            }
            await tx.purchaseProposalItem.update({
              where: { id: plan.update.itemId },
              data: {
                buyQty: plan.update.buyQty,
                actualStock: c.actualStock,
                appliedWastePct: c.appliedWastePct,
                requiredQty: c.requiredQty,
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
      proposal = found;
    }, PURCHASE_TX_OPTIONS);

    const results: MaterialYieldRecipePurchaseResultDto[] = [];
    for (const c of computed) {
      const acc = neededByMaterial.get(c.materialIdStr)!;
      const material = materialById.get(c.materialIdStr)!;
      results.push(
        new MaterialYieldRecipePurchaseResultDto({
          recipeId: acc.recipeIds[0],
          outputMaterialCode: acc.outputMaterialCode,
          materialId: c.materialIdStr,
          materialCode: material.code,
          piecesPerBar: piecesPerBarByRecipe.get(acc.recipeIds[0]) ?? 0,
          requiredInputQty: acc.requiredInputQty,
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
    if (proposal) {
      await notifyPurchaseProposalCreated(this.prisma, this.notifications, proposal.id);
    }

    return results;
  }

  /**
   * XEM TRƯỚC (việc 1 gói màn Sếp), CHỈ ĐỌC: phần THEO LỆNH (chân nhôm...) nếu `orders` (lệnh thật + lệnh ảo của dòng chờ duyệt)
   * được tính. Nhu cầu vật tư ra tính bằng recipeOwnRequiredOutput (lệnh ảo chưa có ProductionOrder nên không qua
   * getProductionDemand); phần quy ra nguyên liệu vào + số mua dùng recipeOwnInputQty / nonSteelBuyQty / planPurchaseRecompute.
   * Chạy SAU previewSharedPool (đúng thứ tự đường ghi). Không khoá, không ghi.
   */
  async previewOwnDemand(
    piBigId: bigint,
    orders: DemandOrder[],
    ctx: PreviewContext,
  ): Promise<NonSteelSourcePreview> {
    const out: NonSteelSourcePreview = { lines: [], errors: [] };
    if (orders.length === 0) return out;
    const recipes = await this.prisma.materialYieldRecipe.findMany({
      where: { isActive: true, sharedPoolSince: null },
      include: { outputMaterial: true, inputMaterial: true },
    });
    if (recipes.length === 0) return out;
    const outputIds = recipes.map((r) => r.outputMaterialId);
    const bomRevisionIds = [...new Set(orders.map((o) => o.bomRevisionId))];
    const lines = await this.prisma.pieceMaterialItem.findMany({
      where: {
        bomRevisionId: { in: bomRevisionIds },
        materialId: { in: outputIds },
        includeInWeaving: true,
      },
    });
    if (lines.length === 0) return out;
    const bomPieces = await this.prisma.bomPiece.findMany({
      where: { bomRevisionId: { in: bomRevisionIds } },
    });
    const requiredOutput = recipeOwnRequiredOutput(orders, lines, bomPieces);
    if (requiredOutput.size === 0) return out;

    const stockRows = await this.prisma.stockQuant.findMany({
      where: { materialId: { in: outputIds } },
    });
    const onHandByMaterialWarehouse = new Map<string, number>();
    for (const row of stockRows) {
      if (row.materialId == null) continue;
      const key = `${row.materialId}:${row.warehouseId}`;
      onHandByMaterialWarehouse.set(
        key,
        (onHandByMaterialWarehouse.get(key) ?? 0) + row.qty.toNumber(),
      );
    }
    const neededByInput = new Map<string, { requiredInputQty: number; orderIds: Set<string> }>();
    for (const recipe of recipes) {
      const key = recipe.outputMaterialId.toString();
      const requiredOutputQty = requiredOutput.get(key);
      if (requiredOutputQty == null) continue;
      const ownWarehouseId = recipe.outputMaterial.warehouseId;
      const onHandOutputQty =
        (ownWarehouseId != null && onHandByMaterialWarehouse.get(`${key}:${ownWarehouseId}`)) || 0;
      const requiredInputQty = recipeOwnInputQty(
        Math.max(0, requiredOutputQty - onHandOutputQty),
        recipe.piecesPerBar,
      );
      // Vẫn ghi nhận lệnh góp vào (kể cả phần đã đủ tồn vật tư ra) để xem trước biết SKU có định mức này.
      const inputKey = recipe.inputMaterialId.toString();
      const acc = neededByInput.get(inputKey) ?? {
        requiredInputQty: 0,
        orderIds: new Set<string>(),
      };
      acc.requiredInputQty += requiredInputQty;
      for (const o of orders) {
        if (
          lines.some(
            (l) => l.bomRevisionId === o.bomRevisionId && l.materialId === recipe.outputMaterialId,
          )
        ) {
          acc.orderIds.add(o.id.toString());
        }
      }
      neededByInput.set(inputKey, acc);
    }
    if (neededByInput.size === 0) return out;

    const materials = await this.prisma.material.findMany({
      where: { id: { in: [...neededByInput.keys()].map((id) => BigInt(id)) } },
      include: { warehouse: true },
    });
    const materialById = new Map(materials.map((m) => [m.id.toString(), m]));
    for (const [inputKey, acc] of neededByInput) {
      const material = materialById.get(inputKey);
      if (!material?.warehouse && acc.requiredInputQty > 0) {
        out.errors.push({
          source: 'VAT_TU_TP',
          message: missingWarehousePreviewMessage(material?.code, 'VAT_TU_TP'),
          orderIds: [...acc.orderIds],
        });
      }
    }
    if (out.errors.length > 0) return out;

    const resolver = new WorkshopWarehouseResolver(this.prisma);
    const cells: PreviewCellInput[] = [];
    for (const inputKey of [...neededByInput.keys()].sort()) {
      const material = materialById.get(inputKey);
      if (!material?.warehouse) continue; // chỉ xảy ra khi nhu cầu 0 (không báo lỗi)
      cells.push({
        warehouseId: (await resolver.resolveSupplyForPi(material.warehouse, piBigId)).id,
        materialId: BigInt(inputKey),
        spec: '',
      });
    }
    const states = await loadPreviewCells(
      { db: this.prisma, stockReservations: this.stockReservationsService },
      ctx,
      {
        refType: StockReservationRefType.MATERIAL_YIELD_RECIPE_PURCHASE,
        productionInvoiceId: piBigId,
        cells,
        sumAllSpecs: true,
        floorOnHand: true,
      },
    );
    for (const cell of cells) {
      const acc = neededByInput.get(cell.materialId.toString())!;
      const material = materialById.get(cell.materialId.toString())!;
      const state = states.get(previewCellKey(cell))!;
      const { consumeQty, buyQty } = nonSteelBuyQty({
        required: acc.requiredInputQty,
        available: state.available,
        ownConsumedQty: state.ownConsumedQty,
        inTransitQty: state.inTransitQty,
        wastePct: material.purchaseWastePercentage?.toNumber() ?? 0,
        purchaseRoundUp: material.purchaseRoundUp,
        defaultRoundUp: true,
      });
      ctx.hold(cell.warehouseId, cell.materialId, '', consumeQty);
      out.lines.push({
        materialId: cell.materialId,
        spec: null,
        source: 'VAT_TU_TP',
        warehouseId: cell.warehouseId,
        needQty: acc.requiredInputQty,
        availableQty: nonSteelUsableQty(state),
        buyQty: previewNewBuyQty(ctx, cell.materialId, undefined, buyQty),
        orderIds: [...acc.orderIds],
        note: null,
      });
    }
    return out;
  }

  /**
   * XEM TRƯỚC (việc 1 gói màn Sếp), CHỈ ĐỌC: phần TỒN CHUNG (chốt, pat). `virtualOrders` = lệnh ảo của dòng chờ duyệt (lệnh thật đã
   * duyệt nằm sẵn trong loadSharedPoolDemand). Dùng đúng sharedPoolInputNeed / sharedPoolShortfall của applySharedPool: "Mua thêm" =
   * phần thiếu khi cộng nhu cầu của lệnh này (có trừ tồn khả dụng + hàng đang về) = số dòng tồn chung sẽ được cộng khi duyệt. Chỉ
   * xét vật tư vào mà lệnh này có dùng. Tồn khả dụng cộng giữ chỗ ảo của nguồn piece / tiêu hao chạy trước (`ctx`). Vật tư vào nào
   * chưa gắn kho thì cả nguồn thành lỗi (đường ghi huỷ cả lượt). Không khoá, không ghi.
   */
  async previewSharedPool(
    piBigId: bigint,
    virtualOrders: DemandOrder[],
    ctx: PreviewContext,
  ): Promise<NonSteelSourcePreview> {
    const out: NonSteelSourcePreview = { lines: [], errors: [] };
    if (virtualOrders.length === 0) return out;
    const recipes = await loadSharedPoolRecipes(this.prisma);
    if (recipes.length === 0) return out;
    const resolver = new WorkshopWarehouseResolver(this.prisma);
    const workshopId =
      (await resolver.supplyWorkshopIdOfPi(piBigId)) ?? (await rootWorkshopId(this.prisma));
    if (workshopId == null) return out;

    const outputIds = recipes.map((r) => r.outputMaterialId);
    const bomRevisionIds = [...new Set(virtualOrders.map((o) => o.bomRevisionId))];
    const [lines, bomPieces] = await Promise.all([
      this.prisma.pieceMaterialItem.findMany({
        where: { bomRevisionId: { in: bomRevisionIds }, materialId: { in: outputIds } },
        select: { bomRevisionId: true, pieceId: true, materialId: true, qtyPerPiece: true },
      }),
      this.prisma.bomPiece.findMany({
        where: { bomRevisionId: { in: bomRevisionIds } },
        select: { bomRevisionId: true, pieceId: true, qtyPerUnit: true },
      }),
    ]);
    const virtualByOutput = virtualSharedPoolRemainingByOutput(virtualOrders, lines, bomPieces);
    if (virtualByOutput.size === 0) return out;

    const inputIds = [
      ...new Set(
        recipes
          .filter((r) => virtualByOutput.has(r.outputMaterialId.toString()))
          .map((r) => r.inputMaterialId),
      ),
    ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const materials = await this.prisma.material.findMany({
      where: { id: { in: inputIds } },
      select: { id: true, code: true, warehouseId: true },
    });
    const materialOf = new Map(materials.map((m) => [m.id.toString(), m]));
    const orderIdsOf = (inputId: bigint): string[] => {
      const outputsOfInput = recipes
        .filter((r) => r.inputMaterialId === inputId)
        .map((r) => r.outputMaterialId);
      return virtualOrders
        .filter((o) =>
          lines.some(
            (l) => l.bomRevisionId === o.bomRevisionId && outputsOfInput.includes(l.materialId),
          ),
        )
        .map((o) => o.id.toString());
    };
    for (const inputId of inputIds) {
      const material = materialOf.get(inputId.toString());
      if (material?.warehouseId == null) {
        out.errors.push({
          source: 'TON_CHUNG',
          message: missingWarehousePreviewMessage(material?.code, 'TON_CHUNG'),
          orderIds: orderIdsOf(inputId),
        });
      }
    }
    if (out.errors.length > 0) return out;

    const demand = await loadSharedPoolDemand(this.prisma, {
      workshopIds: [workshopId],
      outputMaterialIds: outputIds,
    });
    const demandByOutput = new Map<string, number>();
    for (const d of demand) {
      const key = d.outputMaterialId.toString();
      demandByOutput.set(key, (demandByOutput.get(key) ?? 0) + d.remaining);
    }
    for (const [key, qty] of virtualByOutput) {
      demandByOutput.set(key, (demandByOutput.get(key) ?? 0) + qty);
    }

    for (const inputId of inputIds) {
      const perRecipe: SharedRecipeNeed[] = [];
      for (const recipe of recipes.filter((r) => r.inputMaterialId === inputId)) {
        const outputWarehouseId = await sharedPoolWarehouseId(
          this.prisma,
          recipe.outputMaterialId,
          workshopId,
        );
        perRecipe.push({
          outputNeed: demandByOutput.get(recipe.outputMaterialId.toString()) ?? 0,
          outputStock: await sharedPoolStockQty(
            this.prisma,
            outputWarehouseId,
            recipe.outputMaterialId,
          ),
          piecesPerBar: recipe.piecesPerBar,
        });
      }
      const need = sharedPoolInputNeed(perRecipe);
      const wh = await sharedPoolWarehouse(this.prisma, inputId, workshopId);
      // sharedPoolInputAvailable kẹp về 0 (tồn trừ MỌI giữ chỗ ở kho); cộng phần giữ chỗ ảo / phần co của các nguồn chạy trước.
      const availableDb = await sharedPoolInputAvailable(this.prisma, wh.id, inputId);
      const available = Math.max(0, availableDb - ctx.reservedDelta(wh.id, inputId));
      const openItems = await loadSharedPoolOpenItems(this.prisma, {
        materialId: inputId,
        warehouse: wh,
      });
      const incoming = sharedPoolIncomingQty(openItems);
      const shortfall = sharedPoolShortfall({ need, available, incoming });
      out.lines.push({
        materialId: inputId,
        spec: null,
        source: 'TON_CHUNG',
        warehouseId: wh.id,
        needQty: need,
        availableQty: available + incoming,
        buyQty: Math.max(0, shortfall),
        orderIds: orderIdsOf(inputId),
        note: 'Cần / Có thể dùng là số của cả xưởng (chốt / pat tồn chung)',
      });
    }
    return out;
  }
}
