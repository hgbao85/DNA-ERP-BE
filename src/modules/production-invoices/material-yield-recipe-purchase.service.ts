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
  ReservationStatus,
  StockReservationRefType,
} from '../../generated/prisma/client';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import { NOT_CANCELLED_ORDER } from '../../common/utils/cancelled-order.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { cancelEmptiedDraftOrders } from '../purchase-proposals/supplier-order-cleanup.util';
import { recomputeProposalStatus } from '../purchase-proposals/purchase-proposal-status.util';
import {
  closeFinishedProposalNotices,
  notifyPurchaseProposalCreated,
  resolvePurchaseMaterialNotices,
} from '../purchase-proposals/purchase-proposal-notify.util';
import { effectiveOrderQty } from '../purchase-proposals/purchase-order-qty.util';
import { SHARED_POOL_PURCHASE_FAILED_KEY } from '../notifications/notification-types';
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
  NonSteelRecomputeOptions,
  NonSteelSourcePreview,
  BarNeed,
  missingWarehousePreviewMessage,
  neededWithOwnOutput,
  wastePctToBuy,
  nonSteelBuyQty,
  nonSteelUsableQty,
  PreviewCellInput,
  PreviewContext,
  loadCuttingSteelIds,
  loadMaterialIdsUsedByOrders,
  loadPreviewCells,
  previewCellKey,
  previewNewBuyQty,
  shortClosedFilter,
  yieldBuysWholeUnits,
  recipeInputNeeds,
  recipeOwnRequiredOutput,
  toDemandOrder,
  virtualSharedPoolRemainingByOutput,
} from './non-steel-demand.util';
import { floorCountQty } from '../../common/utils/countable-unit.util';
import {
  findOpenProposalForRecompute,
  lockLiveInvoiceForRecompute,
} from '../../common/utils/purchase-proposal-lock.util';
import {
  PurchaseRecomputeEvent,
  notifyPurchaseOrderQtyReset,
  emitPurchaseRecomputeNotifications,
  eventFromPlan,
  lineBasisOf,
  planPurchaseRecompute,
  sortItemsById,
  toRecomputeItem,
  applyOtherUnsignedWrites,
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

/** Đề xuất mua / đơn nháp mà 1 lượt tính tồn chung đã đụng, gom lại để cập nhật ở cuối giao dịch. */
interface SharedPoolTouched {
  proposalIds: Set<bigint>;
  draftOrderIds: (bigint | null | undefined)[];
  /** Dòng vừa bị hạ về 0: xét đóng tin "nhập lại số mua" của (lệnh, vật tư). */
  zeroed: { productionInvoiceId: bigint; materialId: bigint }[];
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
    opts: NonSteelRecomputeOptions = {},
  ): Promise<MaterialYieldRecipePurchaseResultDto[]> {
    // Lỗi C (07/12/2026): MUA GỘP cho tồn chung chốt, pat chạy TRƯỚC phần theo lệnh - phần theo lệnh trả [] sớm khi lệnh không
    // có chân nhôm... (R6), nếu đặt sau thì lệnh chỉ có chốt / pat không bao giờ mua tồn chung. Lỗi của lượt tồn chung không chặn
    // phần theo lệnh: chạy xong phần theo lệnh rồi mới ném lại để đường báo lỗi sẵn có (NON_STEEL_PURCHASE_FAILED) thấy.
    let sharedPoolError: Error | undefined;
    try {
      if (!opts.lowerOnly) {
        await this.computeSharedPoolForPi(
          parseBigIntId(productionInvoiceId),
          opts.shortClosedMaterialIds,
        );
      }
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

  /**
   * Lượt mua gộp tồn chung cho lệnh vừa duyệt: xưởng của lệnh, mọi vật tư vào của công thức đã bật (`shortClosed`: chỉ các vật tư
   * vừa đóng phần thiếu).
   */
  private async computeSharedPoolForPi(
    piBigId: bigint,
    shortClosed?: readonly bigint[],
  ): Promise<void> {
    const recipes = await loadSharedPoolRecipes(this.prisma);
    if (!recipes.some((r) => !shortClosed || shortClosed.includes(r.inputMaterialId))) return;
    const resolver = new WorkshopWarehouseResolver(this.prisma);
    const workshopId =
      (await resolver.supplyWorkshopIdOfPi(piBigId)) ?? (await rootWorkshopId(this.prisma));
    if (workshopId == null) return;
    const { touchedProposalIds, createdProposalId } = await this.applySharedPool(
      piBigId,
      workshopId,
      shortClosed,
    );
    for (const proposalId of touchedProposalIds) {
      if (shortClosed && proposalId !== createdProposalId) continue;
      await notifyPurchaseProposalCreated(this.prisma, this.notifications, proposalId);
    }
  }

  /**
   * Admin "Tính mua tồn chung" (lúc bật, hoặc làm bù khi lượt tự động lỗi): chạy mua gộp cho MỌI (xưởng, vật tư vào) đang có nhu
   * cầu. Dòng đặt vào đề xuất đang mở của lệnh chưa xong duyệt gần nhất ở xưởng có nhu cầu vật tư đó. Không lệnh nào còn cần thì
   * chỉ hạ dòng thừa chưa ký. Idempotent: lần 2 thấy "đang về" của lần 1 nên không tạo dòng trùng. Xưởng lỗi ghi tiếp xưởng khác,
   * cuối cùng 409; xong hết thì đóng tin báo lỗi mua gộp.
   */
  async recomputeSharedPoolPurchase(): Promise<SharedPoolRecomputeResult> {
    const result = await this.recomputeAllSharedPools();
    try {
      await this.notifications.resolveByDedupeKey(
        'NON_STEEL_PURCHASE_FAILED',
        SHARED_POOL_PURCHASE_FAILED_KEY,
      );
    } catch (error) {
      this.logger.error(`Đóng tin mua gộp tồn chung lỗi: ${(error as Error).message}`);
    }
    return result;
  }

  private async recomputeAllSharedPools(): Promise<SharedPoolRecomputeResult> {
    const recipes = await loadSharedPoolRecipes(this.prisma);
    if (recipes.length === 0) return { workshops: [] };
    const demand = await loadSharedPoolDemand(this.prisma);
    const idle = await this.idleSharedPoolLines(recipes, demand);
    if (demand.length === 0 && idle.length === 0) return { workshops: [] };

    const items = await this.prisma.productionInvoiceItem.findMany({
      where: { id: { in: [...new Set(demand.map((d) => d.productionInvoiceItemId))] } },
      select: { id: true, decidedAt: true },
    });
    const decidedAtOf = new Map(items.map((i) => [i.id.toString(), i.decidedAt?.getTime() ?? 0]));
    const workshopIds = [...new Set([...demand, ...idle].map((d) => d.workshopId))].sort((a, b) =>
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
          // Lệnh duyệt gần nhất (giờ duyệt lớn nhất; hoà thì SKU lập sau); không lệnh nào còn cần thì lệnh đang chứa dòng thừa.
          const target =
            rows.length > 0
              ? rows.reduce((best, d) => {
                  const a = decidedAtOf.get(d.productionInvoiceItemId.toString()) ?? 0;
                  const b = decidedAtOf.get(best.productionInvoiceItemId.toString()) ?? 0;
                  return a > b ||
                    (a === b && d.productionInvoiceItemId > best.productionInvoiceItemId)
                    ? d
                    : best;
                })
              : idle.find((i) => i.workshopId === workshopId && i.inputMaterialId === inputId);
          if (!target) continue;
          const applied = await this.applySharedPool(
            target.productionInvoiceId,
            workshopId,
            [inputId],
            { onlyLowerWithoutDemand: true },
          );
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
   * Dòng tồn chung chưa ký mà xưởng của kho nhận không còn lệnh nào cần (lệnh huỷ / Kết thúc, lượt tự động lỗi). Kho dùng chung
   * nhiều xưởng: còn xưởng nào cần vật tư thì lượt của xưởng đó lo, không coi là thừa.
   */
  private async idleSharedPoolLines(
    recipes: Awaited<ReturnType<typeof loadSharedPoolRecipes>>,
    demand: Awaited<ReturnType<typeof loadSharedPoolDemand>>,
  ): Promise<{ workshopId: bigint; inputMaterialId: bigint; productionInvoiceId: bigint }[]> {
    const inputOfRecipe = new Map(recipes.map((r) => [r.recipeId, r.inputMaterialId]));
    const needed = new Set(
      demand.flatMap((d) => {
        const inputId = inputOfRecipe.get(d.recipeId);
        return [`${inputId}`, `${d.workshopId}:${inputId}`];
      }),
    );
    const lines = await this.prisma.purchaseProposalItem.findMany({
      where: {
        sharedPool: true,
        materialId: { in: [...new Set(inputOfRecipe.values())] },
        status: { in: UNSIGNED_STATUSES },
        buyQty: { gt: 0 },
      },
      select: {
        materialId: true,
        receiveWarehouseCode: true,
        material: { select: { warehouse: { select: { workshopId: true } } } },
        proposal: { select: { productionInvoiceId: true } },
      },
      orderBy: { id: 'asc' },
    });
    if (lines.length === 0) return [];
    const warehouses = await this.prisma.warehouse.findMany({
      where: { code: { in: lines.flatMap((l) => l.receiveWarehouseCode ?? []) } },
      select: { code: true, workshopId: true },
    });
    const workshopOfWarehouse = new Map(warehouses.map((wh) => [wh.code, wh.workshopId]));
    const rootId = await rootWorkshopId(this.prisma);
    return lines.flatMap((l) => {
      const boundTo =
        l.receiveWarehouseCode == null
          ? l.material.warehouse?.workshopId
          : workshopOfWarehouse.get(l.receiveWarehouseCode);
      const workshopId = boundTo ?? rootId;
      const productionInvoiceId = l.proposal.productionInvoiceId;
      const key = boundTo == null ? `${l.materialId}` : `${boundTo}:${l.materialId}`;
      return workshopId == null || productionInvoiceId == null || needed.has(key)
        ? []
        : [{ workshopId, inputMaterialId: l.materialId, productionInvoiceId }];
    });
  }

  /**
   * Cả lệnh vừa huỷ (OrderCancellationService): nhu cầu chốt / pat của lệnh không còn -> chạy lại mua gộp cho xưởng của lệnh để hạ
   * phần thừa chưa ký. Dòng đặt thêm (nếu còn thiếu) vào lệnh chưa xong duyệt gần nhất của xưởng; không còn lệnh nào thì dùng lệnh
   * huỷ làm chỗ giữ khoá và chỉ hạ, không thêm (kể cả khi tồn chốt / pat âm).
   * Cũng dùng khi đóng phần thiếu dòng tồn chung của lệnh đã huỷ / Kết thúc: chỉ tính các vật tư vừa đóng (`onlyInputIds`).
   */
  async recomputeSharedPoolForCancelledInvoice(
    piId: bigint,
    onlyInputIds?: readonly bigint[],
  ): Promise<void> {
    const recipes = (await loadSharedPoolRecipes(this.prisma)).filter(
      (r) => !onlyInputIds || onlyInputIds.includes(r.inputMaterialId),
    );
    if (recipes.length === 0) return;
    const workshopId =
      (await new WorkshopWarehouseResolver(this.prisma).supplyWorkshopIdOfPi(piId)) ??
      (await rootWorkshopId(this.prisma));
    if (workshopId == null) return;
    const demand = await loadSharedPoolDemand(this.prisma, {
      workshopIds: [workshopId],
      outputMaterialIds: recipes.map((r) => r.outputMaterialId),
    });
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
    const { touchedProposalIds } = await this.applySharedPool(targetPi, workshopId, onlyInputIds, {
      onlyLowerWithoutDemand: true,
    });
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
   * `onlyLowerWithoutDemand`: vật tư không lệnh nào của xưởng còn cần thì không mua thêm dù tồn chốt / pat âm; lệnh duyệt sau tính bù.
   */
  private async applySharedPool(
    piId: bigint,
    workshopId: bigint,
    onlyInputIds?: readonly bigint[],
    { onlyLowerWithoutDemand = false } = {},
  ): Promise<{
    results: SharedPoolInputResult[];
    touchedProposalIds: bigint[];
    createdProposalId: bigint | null;
  }> {
    const results: SharedPoolInputResult[] = [];
    let createdProposalId: bigint | null = null;
    const touched = new Set<bigint>();
    const resets: SharedPoolOrderQtyReset[] = [];
    // Đề xuất / đơn nháp bị đụng của MỌI vật tư, cập nhật 1 lần ở cuối theo id tăng dần: 2 lượt chạy cùng lúc cập nhật ngay từng
    // vật tư thì khoá đề xuất ngược thứ tự nhau và chờ nhau mãi (24/12/2026).
    const changed: SharedPoolTouched = { proposalIds: new Set(), draftOrderIds: [], zeroed: [] };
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
      const lockedOrders = await this.lockSharedPoolDraftOrders(tx, inputIds);
      await this.lockUnsignedSharedPoolLines(tx, inputIds);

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
        const canAdd = !onlyLowerWithoutDemand || perRecipe.some((r) => r.outputNeed > 0);

        if (shortfall > 0 && canAdd) {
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
              createdProposalId = created.id;
            } else {
              await tx.purchaseProposalItem.create({ data: { proposalId, ...itemData } });
            }
            added = shortfall;
            touched.add(proposalId);
          }
          if (proposalId != null) changed.proposalIds.add(proposalId);
        } else if (surplus > 0) {
          // Dòng vừa vào đơn mới lập sau lúc khoá đơn nháp: bỏ qua, khoá thêm đơn lúc này là ngược thứ tự với duyệt đơn.
          const lowerable = openItems.filter(
            (i) => i.supplierOrderId == null || lockedOrders.has(i.supplierOrderId),
          );
          added = -(await this.lowerSharedPoolLines(tx, lowerable, surplus, resets, changed));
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
      for (const id of [...changed.proposalIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
        await recomputeProposalStatus(tx, id);
      }
      await cancelEmptiedDraftOrders(tx, changed.draftOrderIds);
    }, PURCHASE_TX_OPTIONS);
    // Số mua của người mua bị đặt lại (nhu cầu giảm xuống dưới số mua) -> báo nhập lại, cùng loại tin các nguồn mua khác dùng.
    for (const r of resets) {
      await notifyPurchaseOrderQtyReset(this.prisma, this.notifications, r);
    }
    await this.closeObsoleteOrderQtyResets(changed.zeroed);
    if (changed.proposalIds.size > 0) {
      await closeFinishedProposalNotices(this.prisma, this.notifications, {
        id: { in: [...changed.proposalIds] },
      });
    }
    return { results, touchedProposalIds: [...touched], createdProposalId };
  }

  /**
   * E11 (26/12/2026): dòng tồn chung về 0 thì tin "nhập lại số mua" đang mở hết đúng, trừ khi lệnh còn dòng chưa ký khác của vật tư
   * phải mua. Best-effort, gọi SAU commit; lỗi thì giữ tin.
   */
  private async closeObsoleteOrderQtyResets(zeroed: SharedPoolTouched['zeroed']): Promise<void> {
    for (const { productionInvoiceId, materialId } of zeroed) {
      try {
        const buying = await this.prisma.purchaseProposalItem.count({
          where: {
            materialId,
            proposal: { productionInvoiceId },
            status: {
              notIn: [PurchaseProposalStatus.PURCHASING, PurchaseProposalStatus.PURCHASED],
            },
            buyQty: { gt: 0 },
          },
        });
        if (buying > 0) continue;
        await resolvePurchaseMaterialNotices(
          this.notifications,
          productionInvoiceId,
          [materialId],
          ['PURCHASE_ORDER_QTY_RESET'],
        );
      } catch (error) {
        this.logger.error(
          `Đóng tin nhập lại số mua lỗi (PI ${productionInvoiceId}, vật tư ${materialId}): ${(error as Error).message}`,
        );
      }
    }
  }

  /**
   * Khoá các đơn nháp đang chứa dòng tồn chung chưa ký của các vật tư này (id tăng dần) TRƯỚC khi ghi dòng nào: Giám đốc duyệt / người
   * mua sửa đơn cũng khoá đơn rồi mới ghi dòng. Ghi dòng trước rồi mới khoá đơn (cancelEmptiedDraftOrders) thì 2 bên chờ nhau.
   * Khoá xong tìm lại: trong lúc chờ khoá, người mua có thể vừa đưa dòng khác vào một đơn mới. Trả các đơn đã khoá.
   */
  private async lockSharedPoolDraftOrders(tx: PrismaTx, inputIds: bigint[]): Promise<Set<bigint>> {
    const locked = new Set<bigint>();
    for (;;) {
      const rows = await tx.purchaseProposalItem.findMany({
        where: {
          sharedPool: true,
          materialId: { in: inputIds },
          status: { in: UNSIGNED_STATUSES },
          supplierOrderId: { not: null },
        },
        select: { supplierOrderId: true },
        distinct: ['supplierOrderId'],
      });
      const ids = rows.flatMap(({ supplierOrderId: id }) =>
        id == null || locked.has(id) ? [] : [id],
      );
      if (ids.length === 0) return locked;
      await tx.$queryRaw`
        SELECT "id" FROM "supplier_orders"
        WHERE "id" IN (${Prisma.join(ids)})
        ORDER BY "id" FOR UPDATE`;
      for (const id of ids) locked.add(id);
    }
  }

  /**
   * Khoá mọi dòng tồn chung chưa ký theo id tăng dần rồi mới đọc số: hạ dòng đi từ mới về cũ nên khoá dần sẽ chờ chéo với lượt lập
   * đơn; đọc trước khoá thì bỏ sót số mua người mua vừa nhập.
   */
  private async lockUnsignedSharedPoolLines(tx: PrismaTx, inputIds: bigint[]): Promise<void> {
    await tx.$queryRaw`
      SELECT "id" FROM "purchase_proposal_items"
      WHERE "sharedPool" AND "materialId" IN (${Prisma.join(inputIds)})
        AND "status"::text IN (${Prisma.join(UNSIGNED_STATUSES)})
      ORDER BY "id" FOR UPDATE`;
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
    changed: SharedPoolTouched,
  ): Promise<number> {
    let remaining = excess;
    let lowered = 0;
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
        // Dòng vừa đổi trạng thái / vừa vào đơn khác sau lúc đọc: bỏ qua, lượt tính sau xử lý.
        where: {
          id: it.id,
          status: it.status,
          sharedPool: true,
          supplierOrderId: it.supplierOrderId,
        },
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
      changed.proposalIds.add(it.proposalId);
      if (toPurchased) changed.draftOrderIds.push(it.supplierOrderId);
      if (newBuy === 0 && it.proposal.productionInvoiceId != null) {
        changed.zeroed.push({
          productionInvoiceId: it.proposal.productionInvoiceId,
          materialId: it.materialId,
        });
      }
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
    return lowered;
  }

  /**
   * Số nguyên liệu vào cần theo từng vật tư vào. Lấy MỌI công thức cắt từ các vật tư đó, không chỉ công thức lệnh còn cần: cây đã cắt
   * cho SKU đã huỷ không phủ được SKU còn lại.
   */
  private async inputNeeds(
    piId: bigint,
    requiredOutput: ReadonlyMap<string, number>,
    inputMaterialIds: bigint[],
  ) {
    const recipes = await this.prisma.materialYieldRecipe.findMany({
      where: { inputMaterialId: { in: inputMaterialIds } },
    });
    const supply = await this.materialYieldRecipesService.getOutputSupply(
      piId,
      recipes.map((r) => r.outputMaterialId),
    );
    return { recipes, needs: recipeInputNeeds(requiredOutput, recipes, supply) };
  }

  /**
   * Nguyên liệu vào không cần cắt thêm cây nào (vật tư ra đã đủ) mà lệnh còn dòng mua mở hoặc còn giữ chỗ chưa xuất: vẫn phải tính để
   * đưa dòng về 0 và nhả hàng (25/12/2026 - huỷ 1 SKU khi SKU còn lại đã làm đủ). Nguyên liệu còn dùng cho phần theo mảnh / tiêu hao
   * hoặc là sắt trong phương án cắt của lệnh thì số trên dòng là của phần đó, không đụng.
   */
  private async idleInputsToLower(piId: bigint, inputIds: string[]): Promise<Set<string>> {
    if (inputIds.length === 0) return new Set();
    const materialId = { in: inputIds.map((id) => BigInt(id)) };
    const [lines, holds] = await Promise.all([
      this.prisma.purchaseProposalItem.findMany({
        where: {
          materialId,
          sharedPool: false,
          buyQty: { gt: 0 },
          status: { not: PurchaseProposalStatus.PURCHASED },
          proposal: { productionInvoiceId: piId },
        },
        select: { materialId: true },
      }),
      this.prisma.stockReservation.findMany({
        where: {
          productionInvoiceId: piId,
          materialId,
          status: ReservationStatus.ACTIVE,
          refType: {
            in: [
              StockReservationRefType.MATERIAL_YIELD_RECIPE_PURCHASE,
              StockReservationRefType.PRODUCTION_INVOICE,
            ],
          },
        },
        select: { materialId: true, quantity: true, consumedQty: true },
      }),
    ]);
    const open = new Set([
      ...lines.map((l) => l.materialId.toString()),
      ...holds
        .filter((h) => h.quantity.toNumber() > h.consumedQty.toNumber())
        .map((h) => h.materialId.toString()),
    ]);
    if (open.size === 0) return open;
    const orders = await this.prisma.productionOrder.findMany({
      where: { productionInvoiceItem: { productionInvoiceId: piId }, ...NOT_CANCELLED_ORDER },
      include: { productionInvoiceItem: { select: { warehouseCode: true } } },
    });
    const [used, steel] = await Promise.all([
      loadMaterialIdsUsedByOrders(this.prisma, new Map([['pi', orders.map(toDemandOrder)]]), {
        withRecipes: false,
      }),
      loadCuttingSteelIds(this.prisma, piId),
    ]);
    for (const id of [...(used.get('pi') ?? []), ...steel]) open.delete(id);
    return open;
  }

  /** Phần THEO LỆNH (chân nhôm...): công thức đã bật tồn chung bị bỏ qua ở `getProductionDemand`. */
  private async computeOwnProposals(
    productionInvoiceId: string,
    opts: NonSteelRecomputeOptions,
  ): Promise<MaterialYieldRecipePurchaseResultDto[]> {
    const piBigId = parseBigIntId(productionInvoiceId);
    const pi = await this.prisma.productionInvoice.findUnique({ where: { id: piBigId } });
    if (!pi) {
      throw new NotFoundException(`Không tìm thấy lệnh sản xuất ${productionInvoiceId}`);
    }

    const demand = await this.materialYieldRecipesService.getProductionDemand(productionInvoiceId);
    const inScope = shortClosedFilter(opts);
    const scoped = demand.filter((d) => inScope(d.inputMaterialId));
    if (scoped.length === 0) return [];
    const { needs, recipes } = await this.inputNeeds(
      piBigId,
      new Map(scoped.map((d) => [d.outputMaterialId, d.requiredOutputQty])),
      scoped.map((d) => BigInt(d.inputMaterialId)),
    );

    // Gộp theo inputMaterialId - 2 recipe khác nhau (2 outputMaterial khác nhau) vẫn có thể dùng
    // chung 1 nguyên liệu đầu vào (vd 2 loại vật tư thành phẩm cùng cắt từ 1 loại thanh nhôm).
    const neededByMaterial = new Map<
      string,
      BarNeed & { recipeId: string; outputMaterialCode: string }
    >();
    for (const d of scoped) {
      const need = needs.get(d.inputMaterialId);
      if (!need || neededByMaterial.has(d.inputMaterialId)) continue;
      neededByMaterial.set(d.inputMaterialId, {
        ...need,
        recipeId: d.recipeId,
        outputMaterialCode: d.outputMaterialCode,
      });
    }
    // Vật tư ra đã đủ (xét TỔNG mọi công thức chung nguyên liệu): chỉ tính tiếp ở lượt có thể phải hạ (NonSteelRecomputeOptions
    // .dropUnneeded) và khi còn gì để hạ / nhả, không đẻ dòng số 0.
    const isIdle = (inputMaterialId: string) => neededByMaterial.get(inputMaterialId)!.bars === 0;
    const idle = [...neededByMaterial.keys()].filter(isIdle);
    const mayLower =
      opts.lowerSignedOnDrop || opts.dropUnneeded || opts.shortClosedMaterialIds !== undefined;
    const toLower = await this.idleInputsToLower(piBigId, mayLower ? idle : []);
    for (const id of idle) if (!toLower.has(id)) neededByMaterial.delete(id);
    if (neededByMaterial.size === 0) return [];

    const inputMaterialIds = [...neededByMaterial.keys()].map((id) => BigInt(id));
    const materials = await this.prisma.material.findMany({
      where: { id: { in: inputMaterialIds } },
      include: { warehouse: true },
    });
    const materialById = new Map(materials.map((m) => [m.id.toString(), m]));

    // piecesPerBar chỉ để hiển thị (đã tính SẴN vào số cây cần) - đọc thẳng từ recipe gốc.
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
        const acc = neededByMaterial.get(materialIdStr)!;
        const { warehouseId } = warehouseByMaterial.get(materialIdStr)!;
        const locked = await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
          SELECT "qty" FROM "stock_quant"
          WHERE "warehouseId" = ${warehouseId} AND "materialId" = ${materialId}
          FOR UPDATE
        `;
        const materialForWaste = materialById.get(materialIdStr)!;
        const rawStock = locked.reduce((sum, r) => sum + r.qty.toNumber(), 0);
        // Chỉ để ghi / hiển thị trên dòng mua. Phép tính bên dưới dùng rawStock còn nguyên phần lẻ (24/12/2026): bỏ phần lẻ của
        // tồn trước khi trừ giữ chỗ lẻ của lệnh khác thì mua thừa 1 cây.
        const actualStock = yieldBuysWholeUnits(materialForWaste.purchaseRoundUp)
          ? floorCountQty(rawStock)
          : rawStock;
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
          rawStock,
        );
        // % hao hụt khi mua (Material.purchaseWastePercentage) - 2026-11-04 (V3-3) đệm trên TOÀN BỘ
        // nhu cầu rồi mới trừ tồn khả dụng (nonSteelBuyQty, dùng chung với xem trước). Đơn vị ở đây
        // MẶC ĐỊNH là cây/tấm NGUYÊN (Int) nên ceil lại sau khi nhân - không mua lẻ cây/tấm.
        // 2026-10-10: ngoại lệ vật tư mua theo tấm LẺ - Admin ép giữ thập phân qua Material.purchaseRoundUp=false.
        // Tri-state: null/true đều ceil (mặc định gốc của luồng này), chỉ false mới giữ thập phân.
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
          refType: StockReservationRefType.MATERIAL_YIELD_RECIPE_PURCHASE,
          refId: piBigId.toString(),
          productionInvoiceId: piBigId,
        });
      }

      // Đề xuất "còn mở" (khác PURCHASED) đã tìm + khoá ở đầu transaction (`found`) - cùng idiom 3 service kia.
      if (!found) {
        if (opts.lowerOnly) return;
        if (opts.shortClosedMaterialIds && computed.every((c) => c.buyQty === 0)) return;
        const lines = computed.filter((c) => c.buyQty > 0 || !isIdle(c.materialIdStr));
        if (lines.length === 0) return;
        const firstMaterialIdStr = lines[0].materialIdStr;
        createdProposal = true;
        found = await tx.purchaseProposal.create({
          data: {
            sourceType: PurchaseProposalSource.MATERIAL_YIELD_RECIPE,
            productionInvoiceId: piBigId,
            warehouseCode: warehouseByMaterial.get(firstMaterialIdStr)!.warehouseCode,
            items: {
              create: lines.map((c) => ({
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
            wholeUnits: yieldBuysWholeUnits(materialById.get(c.materialIdStr)!.purchaseRoundUp),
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
          if (plan.create && !(plan.create.toPurchased && isIdle(c.materialIdStr))) {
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
    // null = không còn đề xuất mở và không phải mua gì.
    const proposal = written as { id: bigint; status: PurchaseProposalStatus } | null;
    if (!proposal) return [];

    const results: MaterialYieldRecipePurchaseResultDto[] = [];
    for (const c of computed) {
      const acc = neededByMaterial.get(c.materialIdStr)!;
      const material = materialById.get(c.materialIdStr)!;
      results.push(
        new MaterialYieldRecipePurchaseResultDto({
          recipeId: acc.recipeId,
          outputMaterialCode: acc.outputMaterialCode,
          materialId: c.materialIdStr,
          materialCode: material.code,
          piecesPerBar: piecesPerBarByRecipe.get(acc.recipeId) ?? 0,
          requiredInputQty: c.requiredQty,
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

  /**
   * XEM TRƯỚC (việc 1 gói màn Sếp), CHỈ ĐỌC: phần THEO LỆNH (chân nhôm...) nếu `orders` (lệnh thật + lệnh ảo của dòng chờ duyệt)
   * được tính. Nhu cầu vật tư ra tính bằng recipeOwnRequiredOutput (lệnh ảo chưa có ProductionOrder nên không qua
   * getProductionDemand); phần quy ra nguyên liệu vào + số mua dùng inputNeeds / nonSteelBuyQty / planPurchaseRecompute.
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

    const demanded = recipes.filter((r) => requiredOutput.has(r.outputMaterialId.toString()));
    if (demanded.length === 0) return out;
    const { needs } = await this.inputNeeds(
      piBigId,
      requiredOutput,
      demanded.map((r) => r.inputMaterialId),
    );
    const neededByInput = new Map<string, BarNeed & { orderIds: Set<string> }>();
    for (const recipe of demanded) {
      const inputKey = recipe.inputMaterialId.toString();
      const need = needs.get(inputKey);
      if (!need) continue;
      // Vẫn ghi nhận lệnh góp vào (kể cả phần đã đủ tồn vật tư ra) để xem trước biết SKU có định mức này.
      const acc = neededByInput.get(inputKey) ?? { ...need, orderIds: new Set<string>() };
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

    const materials = await this.prisma.material.findMany({
      where: { id: { in: [...neededByInput.keys()].map((id) => BigInt(id)) } },
      include: { warehouse: true },
    });
    const materialById = new Map(materials.map((m) => [m.id.toString(), m]));
    for (const [inputKey, acc] of neededByInput) {
      const material = materialById.get(inputKey);
      if (!material?.warehouse && acc.bars > 0) {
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
      },
    );
    for (const cell of cells) {
      const acc = neededByInput.get(cell.materialId.toString())!;
      const material = materialById.get(cell.materialId.toString())!;
      const state = states.get(previewCellKey(cell))!;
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
