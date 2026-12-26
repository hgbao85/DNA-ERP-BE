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
import {
  AuditAction,
  MaterialYieldIssueStatus,
  Prisma,
  StockLedgerRefType,
} from '../../generated/prisma/client';
import { warehouseNameOf } from '../../common/utils/warehouse-label.util';
import { ClsService } from 'nestjs-cls';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import {
  DEFAULT_COUNTABLE_UNITS,
  isSteelBarMaterial,
  materialRoundsUp,
} from '../../common/utils/countable-unit.util';
import { fmtVnQty, issueCap, issueCapFromTotal } from '../../common/utils/count-qty.util';
import { auditEvent } from '../../common/utils/audit-event.util';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { Paginated } from '../../common/dto/paginated-response.dto';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import {
  assertPiHasActiveFloor,
  assertPiHasActiveFloorLocked,
} from '../../common/utils/floor-gate.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { paginate } from '../../common/utils/paginate.util';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { WorkshopWarehouseResolver } from '../stock/workshop-warehouse.util';
import { CreateMaterialYieldRecipeIssueDto } from './dto/create-material-yield-recipe-issue.dto';
import { ListMaterialYieldRecipeIssuesQueryDto } from './dto/list-material-yield-recipe-issues-query.dto';
import { MaterialYieldRecipeIssueResponseDto } from './dto/material-yield-recipe-issue-response.dto';
import { ReceiveMaterialYieldRecipeIssueDto } from './dto/receive-material-yield-recipe-issue.dto';
import { NotificationsService } from '../notifications/notifications.service';
import { MaterialYieldRecipesService } from './material-yield-recipes.service';

const ISSUE_INCLUDE = {
  productionInvoice: { select: { code: true } },
  recipe: {
    include: {
      inputMaterial: {
        include: { warehouse: true, materialGroup: { select: { systemKey: true } } },
      },
    },
  },
} satisfies Prisma.MaterialYieldRecipeIssueInclude;
export type MaterialYieldRecipeIssueRow = Prisma.MaterialYieldRecipeIssueGetPayload<{
  include: typeof ISSUE_INCLUDE;
}>;
type IssueRow = MaterialYieldRecipeIssueRow;

/** Lần xuất theo công thức đã kiểm (ngoài transaction). */
export interface PreparedMaterialYieldRecipeIssue {
  piId: bigint;
  recipeBigId: bigint;
  inputMaterial: { id: bigint; name: string };
  warehouse: { id: bigint; code: string };
  issuedQty: number;
  /** Định mức nguyên liệu vào của công thức cho cả PI (rà soát 14/11 XK3) - xem plannedInputQtyForPi(). */
  plannedQty: number;
  /** Vật tư tính theo đơn vị đếm (22/12/2026): trần xuất = ceil(phần còn lại). Thiếu = false. */
  countable?: boolean;
}

const PRODUCTION_WAREHOUSE_CODE = 'PRODUCTION';

/**
 * Xuất kho inputMaterial (vd thanh nhôm) theo MaterialYieldRecipe - mirror MaterialYieldIssuesService
 * nhưng khoá theo (productionInvoiceId, recipeId) thay vì (productionOrderId, materialId), vì
 * outputMaterial (vd chân nhôm) không gắn 1 SKU/piece cụ thể nào (xem doc comment model
 * MaterialYieldRecipeIssue, schema.prisma).
 *
 * HS1 rà soát 18/11: nối StockReservationsService như MaterialYieldIssuesService - kiểm tồn KHẢ DỤNG (trừ giữ chỗ của PI
 * khác) và trả giữ chỗ của chính PI (drainPoolBestEffort) sau khi xuất. Trước đây (giản lược 01/10) so tồn thô và không trả
 * giữ chỗ: nguồn mua công thức (MaterialYieldRecipePurchaseService) giữ chỗ thật từ 02/10, nên hàng đã xuất vẫn đứng tên
 * giữ chỗ của PI -> PI khác thấy thiếu, mua dư; "Tạo lại" mua lại đúng phần đã xuất; xuất cho PI này lấy được hàng giữ cho PI khác.
 */
@Injectable()
export class MaterialYieldRecipeIssuesService {
  private readonly logger = new Logger(MaterialYieldRecipeIssuesService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly stockLedgerService: StockLedgerService,
    private readonly stockReservationsService: StockReservationsService,
    private readonly materialYieldRecipesService: MaterialYieldRecipesService,
    private readonly notifications: NotificationsService,
    private readonly cls: ClsService<AppClsStore>,
    // Danh sách đơn vị đếm (22/12/2026). @Optional để test cũ dựng service không có vẫn chạy (dùng danh sách mặc định).
    @Optional() private readonly countableUnits?: CountableUnitsService,
  ) {}

  private async countableList(): Promise<readonly string[]> {
    return this.countableUnits ? await this.countableUnits.list() : DEFAULT_COUNTABLE_UNITS;
  }

  async create(
    productionInvoiceId: string,
    dto: CreateMaterialYieldRecipeIssueDto,
    issuedById: string,
    warehouseScope: string | null,
    idempotencyKey?: string,
  ): Promise<MaterialYieldRecipeIssueResponseDto> {
    if (idempotencyKey) {
      const existing = await this.prisma.materialYieldRecipeIssue.findUnique({
        where: { idempotencyKey },
        include: ISSUE_INCLUDE,
      });
      if (existing) {
        await this.postLedgerEntry(existing, issuedById);
        return this.toResponseDto(existing);
      }
    }

    const prepared = await this.prepareIssue(productionInvoiceId, dto, warehouseScope);
    const created = await this.prisma.$transaction(
      (tx) => this.createInTx(tx, prepared, issuedById, idempotencyKey),
      { timeout: 20000 },
    );
    this.logger.log(`recipe issue ${created.id} đã commit cùng ledger consume`);
    await this.afterCreate(created, issuedById);
    return this.toResponseDto(created);
  }

  /** Kiểm ngoài transaction - dùng chung cho phiếu XK (IssueSlipsService, 09/11/2026). */
  async prepareIssue(
    productionInvoiceId: string,
    dto: CreateMaterialYieldRecipeIssueDto,
    warehouseScope: string | null,
  ): Promise<PreparedMaterialYieldRecipeIssue> {
    const piId = parseBigIntId(productionInvoiceId);
    const recipe = await this.materialYieldRecipesService.findOneRowOrThrow(dto.recipeId);
    // Lỗi C: công thức đã bật tồn chung không xuất theo lệnh - kho xuất nguyên liệu bằng dòng "Dùng chung" trên phiếu xuất.
    if (recipe.sharedPoolSince) {
      throw new BadRequestException(
        `${recipe.outputMaterial.name} đã theo tồn chung - kho xuất ${recipe.inputMaterial.name} bằng dòng "Dùng chung" trên phiếu xuất`,
      );
    }
    await assertPiHasActiveFloor(this.prisma, piId, 'xuất vật tư');
    const recipeBigId = parseBigIntId(dto.recipeId);
    const inputMaterial = recipe.inputMaterial;
    if (!inputMaterial.warehouse || !inputMaterial.warehouseId) {
      throw new BadRequestException(
        `Vật tư ${inputMaterial.name} chưa được gán kho - báo Admin cấu hình trước khi xuất`,
      );
    }
    // Đợt 7 (chia 9 kho): vật tư Phôi của lệnh xưởng Phước An xuất từ kho Phôi Phước An.
    const realWarehouse = await new WorkshopWarehouseResolver(this.prisma).resolveIssueForPi(
      inputMaterial.warehouse,
      piId,
    );
    await this.assertWarehouseScope(warehouseScope, realWarehouse.code);
    return {
      piId,
      recipeBigId,
      inputMaterial: { id: inputMaterial.id, name: inputMaterial.name },
      warehouse: { id: realWarehouse.id, code: realWarehouse.code },
      issuedQty: dto.issuedQty,
      plannedQty: await this.materialYieldRecipesService.plannedInputQtyForPi(
        this.prisma,
        piId,
        recipe,
      ),
      countable: materialRoundsUp(
        {
          unit: inputMaterial.unit,
          purchaseRoundUp: inputMaterial.purchaseRoundUp,
          isSteelBar: isSteelBarMaterial({
            groupSystemKey: inputMaterial.materialGroup?.systemKey,
            steelSubGroup: inputMaterial.steelSubGroup,
          }),
        },
        await this.countableList(),
      ),
    };
  }

  /** Rà soát 18/12/2026: khoá của (lệnh, công thức) - cùng khoá createInTx() để lập phiếu và xác nhận phiếu đi tuần tự. */
  slipQuotaKey(p: PreparedMaterialYieldRecipeIssue): string {
    return `material-yield-recipe-issue:${p.piId}:${p.recipeBigId}`;
  }

  /** Rà soát 18/12/2026: số còn xuất theo định mức lúc LẬP phiếu XK = định mức - đã xuất (cùng cách tính createInTx()). */
  async remainingQuotaInTx(tx: PrismaTx, p: PreparedMaterialYieldRecipeIssue): Promise<number> {
    const issued = await tx.materialYieldRecipeIssue.aggregate({
      where: { productionInvoiceId: p.piId, recipeId: p.recipeBigId },
      _sum: { issuedQty: true },
    });
    const remaining =
      Math.round((p.plannedQty - (issued._sum.issuedQty?.toNumber() ?? 0)) * 10_000) / 10_000;
    // Hàng đếm (22/12/2026): xuất tới ceil(phần còn lại); trần này dùng cho cả lập phiếu XK (assertSlipQuotasInTx).
    return p.countable
      ? issueCapFromTotal(p.plannedQty, issued._sum.issuedQty?.toNumber() ?? 0, true)
      : remaining;
  }

  /** Ghi 1 lần xuất TRONG transaction của người gọi. */
  async createInTx(
    tx: PrismaTx,
    p: PreparedMaterialYieldRecipeIssue,
    issuedById: string,
    idempotencyKey?: string,
  ): Promise<MaterialYieldRecipeIssueRow> {
    const { piId, recipeBigId, inputMaterial } = p;
    const materialWarehouseId = p.warehouse.id;
    const dto = { issuedQty: p.issuedQty };
    {
      {
        await lockBusinessKey(tx, `material-yield-recipe-issue:${piId}:${recipeBigId}`);
        await assertPiHasActiveFloorLocked(tx, piId, 'xuất vật tư');

        // Rà soát 14/11 XK3: chặn vượt định mức như các luồng tiêu hao / vật tư thành phẩm / đóng gói (dưới cùng khoá
        // theo PI + công thức ở trên).
        const issued = await tx.materialYieldRecipeIssue.aggregate({
          where: { productionInvoiceId: piId, recipeId: recipeBigId },
          _sum: { issuedQty: true },
        });
        const issuedSoFar = issued._sum.issuedQty?.toNumber() ?? 0;
        const remaining = Math.round((p.plannedQty - issuedSoFar) * 10_000) / 10_000;
        const countable = p.countable ?? false;
        const cap = countable ? issueCapFromTotal(p.plannedQty, issuedSoFar, true) : remaining;
        if (dto.issuedQty > cap) {
          throw new BadRequestException(
            `Số lượng xuất (${fmtVnQty(dto.issuedQty)}) vượt quá số lượng còn có thể xuất cho vật tư ${inputMaterial.name} ` +
              `(định mức ${fmtVnQty(p.plannedQty)}, đã xuất ${fmtVnQty(issuedSoFar)}, còn ${fmtVnQty(Math.max(0, cap))}` +
              (countable && cap !== remaining && cap > 0
                ? ` (phần còn lại theo định mức ${fmtVnQty(remaining)}, được xuất làm tròn lên)`
                : '') +
              ')',
          );
        }

        // HS3 rà soát 18/11: đúng ô bút toán ghi (chiều dài 0, quy cách rỗng) - cùng K1 16/11.
        const [stockRow] = await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
        SELECT "qty" FROM "stock_quant"
        WHERE "warehouseId" = ${materialWarehouseId} AND "materialId" = ${inputMaterial.id}
          AND "stockLengthMm" = 0 AND "spec" = ''
        FOR UPDATE
      `;
        const onHand = stockRow?.qty.toNumber() ?? 0;
        // HS1: chỉ trừ giữ chỗ của PI KHÁC (phần giữ cho chính PI này được dùng) - cùng MaterialYieldIssuesService.
        const availableQty = await this.stockReservationsService.getAvailableQty(
          tx,
          materialWarehouseId,
          inputMaterial.id,
          onHand,
          undefined,
          piId,
        );
        // Hàng đếm: so ceil(khả dụng) VÀ tồn thật (22/12/2026).
        const availableCap = countable
          ? Math.min(issueCap(availableQty, true), onHand)
          : availableQty;
        if (dto.issuedQty > availableCap) {
          throw new ConflictException(
            `Tồn kho khả dụng (${fmtVnQty(availableQty)}) không đủ xuất ${fmtVnQty(dto.issuedQty)} cho vật tư ${inputMaterial.name} - kiểm tra lại tồn kho thực tế trước khi xuất`,
          );
        }

        const issue = await tx.materialYieldRecipeIssue.create({
          data: {
            productionInvoiceId: piId,
            recipeId: recipeBigId,
            issuedQty: dto.issuedQty,
            issuedById,
            idempotencyKey,
            // 07/12/2026 (gộp xuất + nhận): phiếu XK có ảnh chữ ký -> ghi ĐÃ NHẬN ngay, cùng MaterialYieldIssuesService.createInTx.
            status: MaterialYieldIssueStatus.RECEIVED,
            receivedQty: dto.issuedQty,
            receivedAt: new Date(),
          },
          include: ISSUE_INCLUDE,
        });
        await this.postLedgerEntry(issue, issuedById, tx);
        // HS1: "trả nợ" giữ chỗ của chính PI mà nguồn mua công thức đã tạo - hàng rời kho thì giữ chỗ phải giảm theo.
        await this.stockReservationsService.drainPoolBestEffort(tx, {
          productionInvoiceId: piId,
          materialId: inputMaterial.id,
          qty: dto.issuedQty,
          warehouseId: materialWarehouseId,
        });
        this.logger.log(
          `recipe issue ${issue.id} (pi ${piId}, recipe ${recipeBigId}, qty ${dto.issuedQty}) ghi ledger, chờ commit`,
        );
        return issue;
      }
    }
  }

  /** Sau commit: nhật ký (+ báo Phôi nhận nếu đợt còn chờ nhận - từ 07/12/2026 đợt mới đã ghi nhận luôn nên không báo). */
  async afterCreate(created: MaterialYieldRecipeIssueRow, issuedById: string): Promise<void> {
    void issuedById;
    await auditEvent(this.prisma, this.cls, this.logger, {
      action: AuditAction.CREATE,
      tableName: 'MaterialYieldRecipeIssue',
      recordId: created.id,
      newValue: {
        productionInvoiceId: created.productionInvoiceId.toString(),
        recipeId: created.recipeId.toString(),
        issuedQty: created.issuedQty,
      },
    });
    if (created.status === MaterialYieldIssueStatus.ISSUED) await this.notifyIssuedToPhoi(created);
  }

  private async postLedgerEntry(
    issue: IssueRow,
    createdById: string,
    tx?: PrismaTx,
  ): Promise<void> {
    const db = tx ?? this.prisma;
    const productionWarehouse = await db.warehouse.findUniqueOrThrow({
      where: { code: PRODUCTION_WAREHOUSE_CODE },
    });
    await this.stockLedgerService.postEntry(
      {
        fromWarehouseId: (
          await new WorkshopWarehouseResolver(db).resolveIssueForPi(
            issue.recipe.inputMaterial.warehouse ?? {
              id: issue.recipe.inputMaterial.warehouseId!,
              code: '',
            },
            issue.productionInvoiceId,
          )
        ).id,
        toWarehouseId: productionWarehouse.id,
        materialId: issue.recipe.inputMaterialId,
        qty: issue.issuedQty.toNumber(),
        refType: StockLedgerRefType.MATERIAL_YIELD_CONSUME,
        refId: issue.id.toString(),
        createdById,
        idempotencyKey: `material-yield-recipe-issue:${issue.id}`,
      },
      tx,
    );
  }

  async receive(
    id: string,
    dto: ReceiveMaterialYieldRecipeIssueDto,
    receivedById: string,
    callerMfgRole: string | null,
  ): Promise<MaterialYieldRecipeIssueResponseDto> {
    const issue = await this.findOneOrThrow(id);
    if (issue.status !== MaterialYieldIssueStatus.ISSUED) {
      throw new ConflictException(
        `Phiếu xuất của công thức quy đổi ${id} đang ở trạng thái ${issue.status} - chỉ ISSUED mới xác nhận nhận được`,
      );
    }
    this.assertMfgRoleIsPhoi(callerMfgRole);
    await assertPiHasActiveFloor(this.prisma, issue.productionInvoiceId, 'xác nhận nhận vật tư');

    const issuedQty = issue.issuedQty.toNumber();
    const receivedQty = dto.receivedQty ?? issuedQty;
    if (receivedQty > issuedQty) {
      throw new BadRequestException(
        `Số lượng nhận (${receivedQty}) vượt quá số lượng đã xuất (${issuedQty}) của đợt ${id}`,
      );
    }

    const { count } = await this.prisma.materialYieldRecipeIssue.updateMany({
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
        `Phiếu xuất của công thức quy đổi ${id} đã được xác nhận nhận bởi 1 yêu cầu khác trong lúc xử lý - không ghi đè`,
      );
    }

    const updated = await this.prisma.materialYieldRecipeIssue.findUniqueOrThrow({
      where: { id: issue.id },
      include: ISSUE_INCLUDE,
    });
    await auditEvent(this.prisma, this.cls, this.logger, {
      action: AuditAction.UPDATE,
      tableName: 'MaterialYieldRecipeIssue',
      recordId: issue.id,
      oldValue: { status: issue.status },
      newValue: { status: MaterialYieldIssueStatus.RECEIVED, receivedQty, issuedQty },
    });
    await this.resolveIssuedToPhoi(issue.id);
    return this.toResponseDto(updated);
  }

  /** Best-effort NGOÀI transaction (cùng lý do kỹ thuật như MaterialYieldIssuesService) - báo Phôi có nguyên liệu
   *  thành phẩm (thanh nhôm...) chờ nhận; trước đây nhánh này im lặng hoàn toàn (N-1 báo cáo 07/10). */
  private async notifyIssuedToPhoi(issue: IssueRow): Promise<void> {
    try {
      await this.notifications.emit('MATERIAL_YIELD_RECIPE_ISSUE_TO_PHOI', {
        entityId: issue.id.toString(),
        params: {
          piCode: issue.productionInvoice.code,
          materialCode: issue.recipe.inputMaterial.code,
          materialName: issue.recipe.inputMaterial.name,
          qty: issue.issuedQty.toNumber(),
          unit: issue.recipe.inputMaterial.unit,
          unitLabel: issue.recipe.inputMaterial.unit,
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to create MATERIAL_YIELD_RECIPE_ISSUE_TO_PHOI notification (issue ${issue.id}): ${(error as Error).message}`,
      );
    }
  }

  private async resolveIssuedToPhoi(issueId: bigint): Promise<void> {
    try {
      await this.notifications.resolve({
        entityType: 'MATERIAL_YIELD_RECIPE_ISSUE',
        entityId: issueId.toString(),
        types: ['MATERIAL_YIELD_RECIPE_ISSUE_TO_PHOI'],
      });
    } catch (error) {
      this.logger.error(
        `Failed to resolve MATERIAL_YIELD_RECIPE_ISSUE_TO_PHOI (issue ${issueId}): ${(error as Error).message}`,
      );
    }
  }

  /** Dùng bởi MaterialYieldRecipeProductionService để chặn "chưa nhận thì chưa báo được". */
  async sumReceived(productionInvoiceId: bigint, recipeId: bigint): Promise<number> {
    const result = await this.prisma.materialYieldRecipeIssue.aggregate({
      where: { productionInvoiceId, recipeId, status: MaterialYieldIssueStatus.RECEIVED },
      _sum: { receivedQty: true },
    });
    return result._sum.receivedQty?.toNumber() ?? 0;
  }

  async findAll(
    query: ListMaterialYieldRecipeIssuesQueryDto,
  ): Promise<Paginated<MaterialYieldRecipeIssueResponseDto>> {
    const where: Prisma.MaterialYieldRecipeIssueWhereInput = {
      ...(query.status ? { status: query.status } : {}),
    };
    const result = await paginate(
      {
        findMany: (args) =>
          this.prisma.materialYieldRecipeIssue.findMany({ ...args, include: ISSUE_INCLUDE }),
        count: (args) => this.prisma.materialYieldRecipeIssue.count(args),
      },
      query,
      where,
      { issuedAt: 'desc' as const },
    );
    return { data: result.data.map((r) => this.toResponseDto(r)), meta: result.meta };
  }

  async findAllForInvoice(
    productionInvoiceId: string,
  ): Promise<MaterialYieldRecipeIssueResponseDto[]> {
    const piId = parseBigIntId(productionInvoiceId);
    const rows = await this.prisma.materialYieldRecipeIssue.findMany({
      where: { productionInvoiceId: piId },
      include: ISSUE_INCLUDE,
      orderBy: { issuedAt: 'desc' },
    });
    return rows.map((r) => this.toResponseDto(r));
  }

  async findOne(id: string): Promise<MaterialYieldRecipeIssueResponseDto> {
    return this.toResponseDto(await this.findOneOrThrow(id));
  }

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

  private async findOneOrThrow(id: string): Promise<IssueRow> {
    const bigId = parseBigIntId(id);
    const issue = await this.prisma.materialYieldRecipeIssue.findUnique({
      where: { id: bigId },
      include: ISSUE_INCLUDE,
    });
    if (!issue) {
      throw new NotFoundException(`Không tìm thấy phiếu xuất của công thức quy đổi ${id}`);
    }
    return issue;
  }

  private toResponseDto(issue: IssueRow): MaterialYieldRecipeIssueResponseDto {
    return new MaterialYieldRecipeIssueResponseDto({
      id: issue.id.toString(),
      productionInvoiceId: issue.productionInvoiceId.toString(),
      piCode: issue.productionInvoice.code,
      recipeId: issue.recipeId.toString(),
      inputMaterialId: issue.recipe.inputMaterialId.toString(),
      inputMaterialCode: issue.recipe.inputMaterial.code,
      inputMaterialName: issue.recipe.inputMaterial.name,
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
