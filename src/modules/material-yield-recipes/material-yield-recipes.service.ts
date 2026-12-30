import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { BomRevisionStatus, Prisma, SteelSubGroup } from '../../generated/prisma/client';
import { SHARED_POOL_OPEN_STATUSES } from './shared-pool-demand.util';
import { MATERIAL_GROUP_SYSTEM_KEYS } from '../../common/constants/material-group-system-keys.constant';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import {
  DEFAULT_COUNTABLE_UNITS,
  isSteelBarMaterial,
  materialRoundsUp,
} from '../../common/utils/countable-unit.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { CreateMaterialYieldRecipeDto } from './dto/create-material-yield-recipe.dto';
import type { OwnGoodsSupply } from '../../common/utils/own-goods-supply.util';
import { loadRecipeOutputSupply } from './recipe-output-supply.util';
import { addBarNeed } from '../production-invoices/non-steel-demand.util';
import { MaterialYieldRecipeDemandItemResponseDto } from './dto/material-yield-recipe-demand-item-response.dto';
import { MaterialYieldRecipeResponseDto } from './dto/material-yield-recipe-response.dto';
import { MissingYieldRecipeResponseDto } from './dto/missing-yield-recipe-response.dto';
import { loadMissingYieldRecipes } from './missing-recipe.util';
import { UpdateMaterialYieldRecipeDto } from './dto/update-material-yield-recipe.dto';
import { NOT_CANCELLED_ORDER } from '../../common/utils/cancelled-order.util';

const RECIPE_INCLUDE = {
  outputMaterial: {
    include: { warehouse: true, materialGroup: { select: { systemKey: true } } },
  },
  inputMaterial: {
    include: { warehouse: true, materialGroup: { select: { systemKey: true } } },
  },
} satisfies Prisma.MaterialYieldRecipeInclude;
type RecipeWithRefs = Prisma.MaterialYieldRecipeGetPayload<{ include: typeof RECIPE_INCLUDE }>;

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

/** Số thanh nguyên liệu vào để ra `output` vật tư ra. */
const barsFor = (output: number, piecesPerBar: number): number =>
  piecesPerBar > 0 ? Math.ceil(output / piecesPerBar) : 0;

/**
 * Định mức "vật tư thành phẩm không gắn piece" (2026-10-01, nhóm con VTTP của Sắt - xem doc comment
 * model MaterialYieldRecipe, schema.prisma). Khác PieceMaterialYield (luôn gắn 1 pieceId/bomRevisionId
 * cụ thể): recipe này dùng CHUNG cho mọi mảnh cần đan có khai dòng PieceMaterialItem trỏ tới
 * outputMaterialId - xem getProductionDemand() và WeavingIssuesService.getWovenMaterialLinesByPiece
 * nhánh FINISHED_COMPONENT.
 */
@Injectable()
export class MaterialYieldRecipesService {
  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    // Danh sách đơn vị đếm (22/12/2026). @Optional để test dựng service không có vẫn chạy; module là @Global nên app thật luôn có.
    @Optional() private readonly countableUnits?: CountableUnitsService,
  ) {}

  async create(dto: CreateMaterialYieldRecipeDto): Promise<MaterialYieldRecipeResponseDto> {
    const outputMaterialId = parseBigIntId(dto.outputMaterialId);
    const inputMaterialId = parseBigIntId(dto.inputMaterialId);
    if (outputMaterialId === inputMaterialId) {
      throw new BadRequestException('Vật tư ra và vật tư vào không được trùng nhau');
    }

    const outputMaterial = await this.assertFinishedComponentSteel(outputMaterialId);
    await this.findMaterialOrThrow(inputMaterialId);

    const existing = await this.prisma.materialYieldRecipe.findUnique({
      where: { outputMaterialId },
    });
    if (existing) {
      throw new ConflictException(
        `Vật tư "${outputMaterial.code}" đã có công thức quy đổi - mỗi vật tư ra chỉ có đúng 1 công thức`,
      );
    }

    const recipe = await this.prisma.materialYieldRecipe.create({
      data: {
        outputMaterialId,
        inputMaterialId,
        piecesPerBar: dto.piecesPerBar,
        processSteps: dto.processSteps ?? [],
      },
      include: RECIPE_INCLUDE,
    });
    return this.toResponseDto(recipe);
  }

  async findAll(): Promise<MaterialYieldRecipeResponseDto[]> {
    const rows = await this.prisma.materialYieldRecipe.findMany({
      include: RECIPE_INCLUDE,
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => this.toResponseDto(r));
  }

  /** Vật tư tự làm đang dùng mà nguyên liệu cắt chưa được tính mua - dải cảnh báo ở màn Định mức vật tư thành phẩm. */
  async findMissing(): Promise<MissingYieldRecipeResponseDto[]> {
    const rows = await loadMissingYieldRecipes(this.prisma);
    return rows.map(
      (r) =>
        new MissingYieldRecipeResponseDto({
          materialId: r.materialId.toString(),
          materialCode: r.code,
          materialName: r.name,
          unit: r.unit,
          hasInactiveRecipe: r.hasInactiveRecipe,
          needsSharedPool: r.needsSharedPool,
          products: r.products,
          lenhCodes: r.lenhCodes,
          requiredQty: r.requiredQty,
        }),
    );
  }

  async findOne(id: string): Promise<MaterialYieldRecipeResponseDto> {
    return this.toResponseDto(await this.findOneOrThrow(id));
  }

  async update(
    id: string,
    dto: UpdateMaterialYieldRecipeDto,
  ): Promise<MaterialYieldRecipeResponseDto> {
    const bigId = parseBigIntId(id);
    const current = await this.findOneOrThrow(id);

    const outputMaterialId =
      dto.outputMaterialId !== undefined ? parseBigIntId(dto.outputMaterialId) : undefined;
    const inputMaterialId =
      dto.inputMaterialId !== undefined ? parseBigIntId(dto.inputMaterialId) : undefined;
    if (outputMaterialId) await this.assertFinishedComponentSteel(outputMaterialId);
    if (inputMaterialId) await this.findMaterialOrThrow(inputMaterialId);

    // Lỗi C: bật / tắt "Theo tồn chung" (chỉ Admin - controller kiểm vai).
    let sharedPoolSince: Date | null | undefined;
    if (dto.sharedPool === true) {
      // Đã bật thì giữ giờ cũ (mốc "lần báo trước giờ bật không trừ" không dịch chuyển).
      if (current.sharedPoolSince) {
        sharedPoolSince = current.sharedPoolSince;
      } else {
        await this.assertNoWeavingTick(outputMaterialId ?? current.outputMaterialId, current);
        sharedPoolSince = new Date();
      }
    } else if (dto.sharedPool === false) {
      if (current.sharedPoolSince) await this.assertCanDisableSharedPool(current);
      sharedPoolSince = null;
    }

    const recipe = await this.prisma.materialYieldRecipe.update({
      where: { id: bigId },
      data: {
        outputMaterialId,
        inputMaterialId,
        piecesPerBar: dto.piecesPerBar,
        processSteps: dto.processSteps,
        isActive: dto.isActive,
        sharedPoolSince,
      },
      include: RECIPE_INCLUDE,
    });
    return this.toResponseDto(recipe);
  }

  /** Bật tồn chung: vật tư ra không được còn dòng định mức tick "đi kèm đan" ở SKU nào (2 luồng không trộn trên 1 vật tư). */
  private async assertNoWeavingTick(outputMaterialId: bigint, recipe: RecipeWithRefs) {
    const ticked = await this.prisma.pieceMaterialItem.findMany({
      where: {
        materialId: outputMaterialId,
        includeInWeaving: true,
        bomRevision: { status: { not: BomRevisionStatus.RETIRED } },
      },
      select: { bomRevision: { select: { mfgProduct: { select: { factoryCode: true } } } } },
    });
    if (ticked.length === 0) return;
    const products = ticked.map((t) => t.bomRevision.mfgProduct);
    const skuCodes = [...new Set(products.map((p) => p.factoryCode))].sort();
    throw new BadRequestException(
      `Không bật tồn chung được: ${recipe.outputMaterial.code} đang tick "đi kèm đan" ở SKU ${skuCodes.join(', ')}`,
    );
  }

  /**
   * Tắt tồn chung: không được khi còn tồn chung ≠ 0 (chỉ kho thật - kho ảo như đầu kỳ / nhà cung cấp / sản xuất ghi số âm là bình thường) hoặc còn dòng mua tồn chung mở của vật tư
   * vào. Vật tư vào còn được công thức khác đã bật dùng chung (vd 1 la tấm cho nhiều loại pat) thì dòng mua mở không tính -
   * dòng đó vẫn phục vụ công thức kia.
   */
  private async assertCanDisableSharedPool(recipe: RecipeWithRefs): Promise<void> {
    const stock = await this.prisma.stockQuant.findMany({
      where: { materialId: recipe.outputMaterialId, warehouse: { isVirtual: false } },
      select: { qty: true },
    });
    const hasStock = stock.some((s) => Math.abs(s.qty.toNumber()) > 1e-9);
    const sameInput = await this.prisma.materialYieldRecipe.findMany({
      where: { inputMaterialId: recipe.inputMaterialId, isActive: true },
      select: { id: true, inputMaterialId: true, sharedPoolSince: true },
    });
    const othersUseInput = sameInput.filter(
      (r) =>
        r.id !== recipe.id && r.inputMaterialId === recipe.inputMaterialId && r.sharedPoolSince,
    ).length;
    const openLines =
      othersUseInput > 0
        ? 0
        : await this.prisma.purchaseProposalItem.count({
            where: {
              sharedPool: true,
              materialId: recipe.inputMaterialId,
              status: { in: SHARED_POOL_OPEN_STATUSES },
            },
          });
    if (hasStock || openLines > 0) {
      throw new BadRequestException(
        `Không tắt tồn chung được: ${recipe.outputMaterial.code} còn tồn hoặc còn dòng mua tồn chung chưa xong`,
      );
    }
  }

  async remove(id: string): Promise<void> {
    const bigId = parseBigIntId(id);
    await this.findOneOrThrow(id);
    await this.prisma.materialYieldRecipe.delete({ where: { id: bigId } });
  }

  /**
   * "Cần sản xuất/xuất bao nhiêu" cho MỌI recipe đang dùng trong 1 PI - gộp theo
   * (PI -> mọi order -> mọi BomPiece có PieceMaterialItem.materialId = outputMaterialId), KHÔNG qua
   * pieceId cụ thể (khác MaterialYieldIssuesService.resolveRequiredQty) - mirror cách
   * WeavingIssuesService tính nhu cầu Dây/Đinh (Σ qtyPerPiece × order.quantity qua mọi piece dùng
   * material này trong PI).
   */
  async getProductionDemand(
    productionInvoiceId: string,
  ): Promise<MaterialYieldRecipeDemandItemResponseDto[]> {
    const piId = parseBigIntId(productionInvoiceId);
    // Lỗi C: công thức đã bật tồn chung (chốt, pat) KHÔNG đi luồng theo lệnh - nhu cầu của nó tính ở lượt mua gộp.
    const recipes = await this.prisma.materialYieldRecipe.findMany({
      where: { isActive: true, sharedPoolSince: null },
      include: RECIPE_INCLUDE,
    });
    if (recipes.length === 0) return [];
    const outputMaterialIds = recipes.map((r) => r.outputMaterialId);
    const requiredByMaterial = await this.requiredOutputByMaterial(
      this.prisma,
      piId,
      outputMaterialIds,
    );
    if (requiredByMaterial.size === 0) return [];

    // 26/12/2026 (D11): cùng nguồn đọc với luồng mua - kho theo xưởng của lệnh, chừa phần lệnh khác còn cần, biết phần đã đan.
    const supplyByMaterial = await this.getOutputSupply(piId, [
      ...new Set(
        recipes
          .filter((r) => requiredByMaterial.has(String(r.outputMaterialId)))
          .map((r) => r.outputMaterialId),
      ),
    ]);

    const countableList = this.countableUnits
      ? await this.countableUnits.list()
      : DEFAULT_COUNTABLE_UNITS;
    const result: MaterialYieldRecipeDemandItemResponseDto[] = [];
    for (const recipe of recipes) {
      const key = recipe.outputMaterialId.toString();
      const requiredOutputQty = requiredByMaterial.get(key);
      if (requiredOutputQty == null) continue;
      const supply = supplyByMaterial.get(key);
      const onHandOutputQty = supply?.usable ?? 0;
      // Làm tròn 4 số lẻ: sai số cộng tồn không được đẻ thêm 1 thanh khi làm tròn lên.
      const shortfallOutputQty = round4(
        Math.max(0, requiredOutputQty - (supply?.taken ?? 0) - onHandOutputQty),
      );
      const requiredInputQty = barsFor(shortfallOutputQty, recipe.piecesPerBar);
      // Trần cả lệnh trừ đã xuất - đúng công thức lúc bấm xuất (remainingQuotaInTx), nên không trừ 2 lần ở màn hình.
      const issued = await this.prisma.materialYieldRecipeIssue.aggregate({
        where: { productionInvoiceId: piId, recipeId: recipe.id },
        _sum: { issuedQty: true },
      });
      const issuedQty = issued._sum.issuedQty?.toNumber() ?? 0;
      const quotaLeft = round4(barsFor(requiredOutputQty, recipe.piecesPerBar) - issuedQty);
      // Vòng 2 (26/12/2026): thanh đã xuất mà chưa làm cũng phủ phần còn thiếu (lệnh dùng được chân có sẵn trong kho thì không mời
      // xuất thêm). Chân KCS loại đã tốn thanh như chân đạt, tính vào phần đã làm để còn xuất bù được.
      const scrapped = await this.prisma.qcReview.aggregate({
        where: { materialYieldStepBundle: { productionInvoiceId: piId, recipeId: recipe.id } },
        _sum: { failedQty: true },
      });
      const need = { bars: 0, lifetimeBars: 0 };
      addBarNeed(need, {
        missing: shortfallOutputQty,
        made: (supply?.made ?? 0) + (scrapped._sum.failedQty ?? 0),
        perBar: recipe.piecesPerBar,
      });
      const barsLeft = round4(need.lifetimeBars - issuedQty);
      result.push(
        new MaterialYieldRecipeDemandItemResponseDto({
          recipeId: recipe.id.toString(),
          outputMaterialId: recipe.outputMaterialId.toString(),
          outputMaterialCode: recipe.outputMaterial.code,
          outputMaterialName: recipe.outputMaterial.name,
          requiredOutputQty,
          onHandOutputQty,
          shortfallOutputQty,
          inputMaterialId: recipe.inputMaterialId.toString(),
          inputMaterialCode: recipe.inputMaterial.code,
          inputMaterialName: recipe.inputMaterial.name,
          inputMaterialUnit: recipe.inputMaterial.unit,
          requiredInputQty,
          outputToMakeQty: round4(shortfallOutputQty + (supply?.made ?? 0)),
          inputToIssueQty: Math.max(0, Math.min(requiredInputQty, barsLeft, quotaLeft)),
          countable: materialRoundsUp(
            {
              unit: recipe.outputMaterial.unit,
              purchaseRoundUp: recipe.outputMaterial.purchaseRoundUp,
              isSteelBar: isSteelBarMaterial({
                groupSystemKey: recipe.outputMaterial.materialGroup?.systemKey,
                steelSubGroup: recipe.outputMaterial.steelSubGroup,
              }),
            },
            countableList,
          ),
        }),
      );
    }
    return result;
  }

  /** Vật tư ra đã có / đã làm nhìn từ lệnh `piId` (theo id vật tư ra), để tính số nguyên liệu vào còn phải mua. */
  getOutputSupply(piId: bigint, outputMaterialIds: bigint[]): Promise<Map<string, OwnGoodsSupply>> {
    return loadRecipeOutputSupply(this.prisma, piId, outputMaterialIds);
  }

  /**
   * Định mức nguyên liệu vào của 1 công thức cho cả PI (rà soát 14/11 XK3): ⌈Σ vật tư ra theo định mức các SKU của PI ÷ số
   * thanh ra/cây⌉ - số GỘP, không trừ tồn vật tư ra như getProductionDemand() (tồn vật tư ra tăng dần khi Phôi gia công chính
   * nguyên liệu đã xuất, trừ vào sẽ đếm 2 lần). Dùng làm trần xuất theo công thức.
   */
  async plannedInputQtyForPi(
    db: PrismaServiceType | PrismaTx,
    piId: bigint,
    recipe: { outputMaterialId: bigint; piecesPerBar: number; sharedPoolSince?: Date | null },
  ): Promise<number> {
    // Công thức đã bật tồn chung: không có định mức theo lệnh (xuất theo lệnh đã bị chặn ở nơi gọi).
    if (recipe.sharedPoolSince) return 0;
    const required = await this.requiredOutputByMaterial(db, piId, [recipe.outputMaterialId]);
    const output = required.get(recipe.outputMaterialId.toString()) ?? 0;
    return barsFor(output, recipe.piecesPerBar);
  }

  /** Σ vật tư ra (theo định mức, includeInWeaving) của mọi lệnh SX thuộc PI, theo vật tư. */
  private async requiredOutputByMaterial(
    db: PrismaServiceType | PrismaTx,
    piId: bigint,
    outputMaterialIds: bigint[],
  ): Promise<Map<string, number>> {
    const requiredByMaterial = new Map<string, number>();
    if (outputMaterialIds.length === 0) return requiredByMaterial;
    const orders = await db.productionOrder.findMany({
      where: { productionInvoiceItem: { productionInvoiceId: piId }, ...NOT_CANCELLED_ORDER },
      select: { id: true, bomRevisionId: true, quantity: true },
    });
    if (orders.length === 0) return requiredByMaterial;

    const bomRevisionIds = [...new Set(orders.map((o) => o.bomRevisionId))];
    const lines = await db.pieceMaterialItem.findMany({
      where: {
        bomRevisionId: { in: bomRevisionIds },
        materialId: { in: outputMaterialIds },
        includeInWeaving: true,
      },
    });
    if (lines.length === 0) return requiredByMaterial;

    const bomPieces = await db.bomPiece.findMany({
      where: { bomRevisionId: { in: bomRevisionIds } },
    });
    const qtyPerUnitByRevisionPiece = new Map(
      bomPieces.map((bp) => [`${bp.bomRevisionId}:${bp.pieceId}`, bp.qtyPerUnit]),
    );
    const ordersByRevision = new Map<string, { quantity: number }[]>();
    for (const o of orders) {
      const key = o.bomRevisionId.toString();
      const arr = ordersByRevision.get(key) ?? [];
      arr.push({ quantity: o.quantity });
      ordersByRevision.set(key, arr);
    }

    for (const line of lines) {
      const qtyPerUnit = qtyPerUnitByRevisionPiece.get(`${line.bomRevisionId}:${line.pieceId}`);
      if (qtyPerUnit == null) continue;
      const ordersForRevision = ordersByRevision.get(line.bomRevisionId.toString()) ?? [];
      const totalQtyPerUnit = qtyPerUnit * line.qtyPerPiece.toNumber();
      const required = ordersForRevision.reduce((s, o) => s + totalQtyPerUnit * o.quantity, 0);
      const key = line.materialId.toString();
      requiredByMaterial.set(key, (requiredByMaterial.get(key) ?? 0) + required);
    }
    return requiredByMaterial;
  }

  /** Dùng bởi MaterialYieldRecipeIssuesService/MaterialYieldRecipeProductionService - tránh query
   *  lặp lại cùng logic include. */
  async findOneRowOrThrow(id: string): Promise<RecipeWithRefs> {
    return this.findOneOrThrow(id);
  }

  private async findOneOrThrow(id: string): Promise<RecipeWithRefs> {
    const bigId = parseBigIntId(id);
    const recipe = await this.prisma.materialYieldRecipe.findUnique({
      where: { id: bigId },
      include: RECIPE_INCLUDE,
    });
    if (!recipe) {
      throw new NotFoundException(`Không tìm thấy công thức quy đổi vật tư ${id}`);
    }
    return recipe;
  }

  private async findMaterialOrThrow(id: bigint) {
    const material = await this.prisma.material.findUnique({ where: { id } });
    if (!material) {
      throw new NotFoundException(`Không tìm thấy vật tư ${id}`);
    }
    return material;
  }

  /** outputMaterial PHẢI thuộc nhóm Sắt + nhóm con FINISHED_COMPONENT (VTTP) - mirror
   *  SegmentSpecsService.assertSteelGroup(), đảo điều kiện ngược lại (SegmentSpec chặn FINISHED_
   *  COMPONENT/SELF_CALC, ở đây chặn ngược lại SOFTWARE/SELF_CALC). */
  private async assertFinishedComponentSteel(materialId: bigint) {
    const material = await this.prisma.material.findUnique({
      where: { id: materialId },
      include: { materialGroup: true },
    });
    if (!material) {
      throw new NotFoundException(`Không tìm thấy vật tư ${materialId}`);
    }
    if (
      material.materialGroup?.systemKey !== MATERIAL_GROUP_SYSTEM_KEYS.STEEL_BAR ||
      material.steelSubGroup !== SteelSubGroup.FINISHED_COMPONENT
    ) {
      throw new BadRequestException(
        `Vật tư "${material.code}" phải thuộc nhóm Sắt, nhóm con Vật tư thành phẩm (FINISHED_COMPONENT) để gán làm vật tư ra của công thức quy đổi`,
      );
    }
    return material;
  }

  private toResponseDto(recipe: RecipeWithRefs): MaterialYieldRecipeResponseDto {
    return new MaterialYieldRecipeResponseDto({
      id: recipe.id.toString(),
      outputMaterialId: recipe.outputMaterialId.toString(),
      outputMaterialCode: recipe.outputMaterial.code,
      outputMaterialName: recipe.outputMaterial.name,
      inputMaterialId: recipe.inputMaterialId.toString(),
      inputMaterialCode: recipe.inputMaterial.code,
      inputMaterialName: recipe.inputMaterial.name,
      piecesPerBar: recipe.piecesPerBar,
      processSteps: recipe.processSteps,
      isActive: recipe.isActive,
      sharedPoolSince: recipe.sharedPoolSince ? recipe.sharedPoolSince.toISOString() : null,
      createdAt: recipe.createdAt,
      updatedAt: recipe.updatedAt,
    });
  }
}
