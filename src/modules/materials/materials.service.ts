import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { warehouseNameOf } from '../../common/utils/warehouse-label.util';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../common/constants/roles.constant';
import { NO_ASSIGNED_WAREHOUSE_MESSAGE } from '../../common/guards/warehouse-scope.guard';
import {
  MaterialDetailKind,
  PieceMaterialKind,
  Prisma,
  StockLedgerRefType,
  SteelSubGroup,
} from '../../generated/prisma/client';
import { Paginated } from '../../common/dto/paginated-response.dto';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { MATERIAL_CODE_FALLBACK_PREFIX } from '../../common/constants/material-group-code-prefix.constant';
import { MATERIAL_GROUP_SYSTEM_KEYS } from '../../common/constants/material-group-system-keys.constant';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import {
  DEFAULT_COUNTABLE_UNITS,
  isSteelBarMaterial,
  materialRoundsUp,
} from '../../common/utils/countable-unit.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { paginate } from '../../common/utils/paginate.util';
import { sortOrderBy } from '../../common/utils/sort-order-by.util';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { NO_CUSHION_MATERIAL_CODE } from '../bom-revisions/bom-option.util';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { CloudinaryService } from '../uploads/cloudinary.service';
import { BulkUpdateWasteDto } from './dto/bulk-update-waste.dto';
import { CreateMaterialDto } from './dto/create-material.dto';
import { CreateMaterialSupplierDto } from './dto/create-material-supplier.dto';
import { MaterialResponseDto } from './dto/material-response.dto';
import { MaterialSupplierResponseDto } from './dto/material-supplier-response.dto';
import { UpdateMaterialDto } from './dto/update-material.dto';
import { UpdateMaterialSupplierDto } from './dto/update-material-supplier.dto';

type MaterialSupplierWithSupplier = Prisma.MaterialSupplierGetPayload<{
  include: { supplier: true };
}>;

/** Material + tên Nhóm vật tư/Kho denormalized (xem comment MaterialResponseDto) - dùng chung
 *  cho create/update/findAll/findOne để mọi response đều có sẵn 2 field này. */
type MaterialWithRelations = Prisma.MaterialGetPayload<{
  include: { materialGroup: true; warehouse: true };
}>;
const MATERIAL_RELATIONS_INCLUDE = { materialGroup: true, warehouse: true } as const;

/// Kho ảo cố định (protected-warehouse-codes.constant.ts) - nguồn của bút toán "khai báo tồn
/// kho ban đầu" khi tạo vật tư kèm openingQty (xem create()).
const OPENING_BALANCE_WAREHOUSE_CODE = 'OPENING_BALANCE';

/**
 * Materials + MaterialSuppliers (docs/dna-erp-db-schema.html "materials" / "material_suppliers").
 * `remove()` is a real hard delete (as originally built) - soft-delete for this model is
 * pending, see CONTRIBUTING.md "0. Ưu tiên". `isActive` is a separate, independent flag.
 * Prereq for SegmentSpec (P2 step 5, validates materialGroup.systemKey='STEEL_BAR' - not
 * enforced here, that check belongs to the SegmentSpec module that consumes this one).
 */
@Injectable()
export class MaterialsService {
  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly cloudinaryService: CloudinaryService,
    private readonly stockLedgerService: StockLedgerService,
    // Danh sách đơn vị đếm (22/12/2026). @Optional để test dựng service không có vẫn chạy; module là @Global nên app thật luôn có.
    @Optional() private readonly countableUnits?: CountableUnitsService,
  ) {}

  private async countableList(): Promise<readonly string[]> {
    return this.countableUnits ? await this.countableUnits.list() : DEFAULT_COUNTABLE_UNITS;
  }

  async create(
    dto: CreateMaterialDto,
    actor?: { id?: string; roles: string[]; warehouseScope: string | null },
  ): Promise<MaterialResponseDto> {
    // name/unit là cột NOT NULL ở DB - không thể bỏ qua được (không phải "validate form" chặn
    // nhập liệu, chỉ là guard tránh PrismaClientValidationError raw -> 500 khó hiểu khi thiếu
    // field mà lẽ ra DB sẽ từ chối). `code` KHÔNG còn bắt buộc - để trống thì tự sinh theo nhóm
    // vật tư (generateMaterialCode), theo yêu cầu "đỡ phải nghĩ mã tay mà vẫn có unique".
    if (!dto.name || !dto.unit) {
      throw new BadRequestException(
        'Thiếu Tên vật tư / Đơn vị tính - đây là 2 trường bắt buộc ở DB, không thể để trống',
      );
    }
    if (dto.openingQty && dto.openingQty > 0 && !dto.warehouseId) {
      throw new BadRequestException('Phải chọn Kho trước khi nhập Tồn kho ban đầu');
    }
    if (dto.openingQty && dto.openingQty > 0 && dto.warehouseId && actor) {
      await this.assertCanWriteOpeningStock(actor, parseBigIntId(dto.warehouseId));
    }

    const materialGroupId = dto.materialGroupId ? parseBigIntId(dto.materialGroupId) : undefined;
    // .trim() bắt buộc trước khi coi là "có nhập code" - '   ' (chỉ khoảng trắng) là truthy
    // trong JS, không trim thì lọt qua nhánh tự sinh và ghi thẳng chuỗi trắng vào DB.
    const trimmedCode = dto.code?.trim();
    const code = trimmedCode || (await this.generateMaterialCode(materialGroupId));
    // 1 lần fetch group dùng chung cho cả resolveDetailKind lẫn resolveWasteFields (KHÔNG fetch
    // riêng từng cái) - materials.service.spec.ts assert materialGroup.findUnique không được
    // gọi khi tạo vật tư không chọn nhóm, thêm fetch thứ 2 sẽ vỡ assertion đó.
    const systemKey = await this.resolveGroupSystemKey(materialGroupId);
    const detailKind = this.resolveDetailKind(systemKey, dto.detailKind, null);
    const steelSubGroup = this.resolveSteelSubGroup(systemKey, dto.steelSubGroup, null);
    const pieceMaterialKind = this.resolvePieceMaterialKind(systemKey, dto.pieceMaterialKind, null);
    const wasteFields = this.resolveWasteFields(systemKey, steelSubGroup, dto);
    this.assertSharedIssueAllowed(systemKey, dto.sharedIssue);

    const existing = await this.prisma.material.findUnique({ where: { code } });
    if (existing) {
      throw new ConflictException(`Vật tư "${code}" đã tồn tại`);
    }

    // Trung bình, audit toàn diện 09/09/2026: findUnique() ở trên chỉ chặn được trường hợp thường -
    // 2 request tạo cùng `code` gần như đồng thời đều có thể đọc thấy "chưa tồn tại" rồi cùng tới
    // create(), request thua bị unique constraint ở DB chặn (nguồn chặn thật, không phải check ở
    // trên) nhưng ném ra Prisma P2002 thô, rơi vào AllExceptionsFilter thành thông báo chung chung
    // "Duplicate value for: code" thay vì lỗi nghiệp vụ rõ ràng như nhánh pre-check phía trên.
    // 20/11 (IT báo): tạo vật tư + ghi dòng tồn đầu trong CÙNG 1 transaction (trước đây 2 bước rời - ghi tồn lỗi thì còn vật
    // tư không tồn đầu), dòng tồn đầu ghi người tạo (sổ kho trước đây hiện "Người sửa: —").
    const writeOpening = !!(dto.openingQty && dto.openingQty > 0 && dto.warehouseId);
    let material: MaterialWithRelations;
    try {
      material = await this.prisma.$transaction(async (tx) => {
        const created = await tx.material.create({
          data: {
            code,
            name: dto.name,
            unit: dto.unit,
            spec: dto.spec,
            materialGroupId,
            detailKind,
            steelSubGroup,
            pieceMaterialKind,
            warehouseId: dto.warehouseId ? parseBigIntId(dto.warehouseId) : undefined,
            buyerId: dto.buyerId || undefined,
            maxCuttingWastePercentage: wasteFields.maxCuttingWastePercentage,
            purchaseWastePercentage: wasteFields.purchaseWastePercentage,
            purchaseRoundUp: dto.purchaseRoundUp,
            issuePackQty: dto.issuePackQty,
            sharedIssue: dto.sharedIssue ?? undefined,
            imageUrl: dto.imageUrl,
          },
          include: MATERIAL_RELATIONS_INCLUDE,
        });
        if (writeOpening) {
          const openingWarehouse = await tx.warehouse.findUniqueOrThrow({
            where: { code: OPENING_BALANCE_WAREHOUSE_CODE },
          });
          await this.stockLedgerService.postEntry(
            {
              fromWarehouseId: openingWarehouse.id,
              toWarehouseId: parseBigIntId(dto.warehouseId!),
              materialId: created.id,
              qty: dto.openingQty!,
              refType: StockLedgerRefType.OPENING_BALANCE,
              refId: created.id.toString(),
              note: 'Tồn kho ban đầu lúc tạo vật tư',
              createdById: actor?.id,
            },
            tx,
          );
        }
        return created;
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException(`Vật tư "${code}" đã tồn tại`);
      }
      throw e;
    }

    return this.toResponseDto(material, await this.countableList());
  }

  /**
   * Test toàn hệ thống 19/11 (việc chia lại trong IT): tồn đầu lúc tạo vật tư là 1 bút toán ghi tồn (đối ứng kho ảo Cân đối tồn
   * kho) như "Sửa nhanh tồn" - cùng luật phạm vi: Admin / Giám đốc ghi được mọi kho, còn lại phải đang phụ trách ĐÚNG kho đó.
   * Trước đây quyền tạo vật tư đi theo vai nền "Nhân viên" của mọi tài khoản văn phòng nên ai cũng ghi tồn vào kho bất kỳ.
   * Tạo vật tư KHÔNG kèm tồn đầu không đổi.
   */
  private async assertCanWriteOpeningStock(
    actor: { roles: string[]; warehouseScope: string | null },
    warehouseId: bigint,
  ): Promise<void> {
    const isTop =
      actor.roles.includes(DEFAULT_ROLES.ADMIN) || actor.roles.includes(BUSINESS_ROLES.BOSS);
    if (isTop) return;
    if (!actor.warehouseScope) throw new ForbiddenException(NO_ASSIGNED_WAREHOUSE_MESSAGE);
    const wh = await this.prisma.warehouse.findUnique({
      where: { id: warehouseId },
      select: { code: true, name: true },
    });
    if (!wh) throw new NotFoundException(`Không tìm thấy kho ${warehouseId}`);
    if (wh.code !== actor.warehouseScope) {
      throw new ForbiddenException(
        `Bạn phụ trách kho '${await warehouseNameOf(this.prisma, actor.warehouseScope)}', không ghi tồn kho ban đầu vào "${wh.name}" được - bỏ trống số tồn ban đầu hoặc nhờ thủ kho kho đó / Admin`,
      );
    }
  }

  /** 1 lần fetch group dùng chung cho mọi resolver phụ thuộc systemKey (resolveDetailKind,
   *  resolveWasteFields) - xem 2 hàm đó, và comment ở nơi gọi giải thích lý do KHÔNG fetch
   *  riêng từng cái (vỡ test "không chọn nhóm thì không fetch materialGroup"). */
  private async resolveGroupSystemKey(effectiveGroupId?: bigint): Promise<string | null> {
    if (!effectiveGroupId) return null;
    const group = await this.prisma.materialGroup.findUnique({ where: { id: effectiveGroupId } });
    return group?.systemKey ?? null;
  }

  /**
   * Sơn/Phụ kiện/Bao bì (trang Định mức chi tiết) giờ dùng chung 1 nhóm vật tư hệ thống
   * ("Vật tư khác", systemKey OTHER) nên không còn phân biệt được vật tư nào dành cho tab nào
   * qua materialGroupId nữa - `detailKind` trên chính Material đảm nhận việc đó. Bắt buộc chọn
   * khi nhóm hiệu lực (effective, tính cả trường hợp không đổi ở PATCH) là OTHER; mọi nhóm
   * khác thì LUÔN dọn về null (kể cả nếu request có gửi) - tránh rác còn sót khi 1 vật tư từng
   * thuộc "Vật tư khác" rồi bị đổi sang nhóm khác.
   */
  private resolveDetailKind(
    systemKey: string | null,
    incomingDetailKind: MaterialDetailKind | undefined,
    previousDetailKind: MaterialDetailKind | null,
  ): MaterialDetailKind | null {
    if (systemKey !== MATERIAL_GROUP_SYSTEM_KEYS.OTHER) {
      return null;
    }

    const candidate = incomingDetailKind !== undefined ? incomingDetailKind : previousDetailKind;
    if (!candidate) {
      throw new BadRequestException(
        'Vật tư thuộc nhóm "Vật tư khác" phải chọn Phân loại (Sơn/Phụ kiện/Nệm/Bao bì)',
      );
    }
    return candidate;
  }

  /**
   * Nhóm con của Sắt (2026-10-01, xem enum SteelSubGroup) - mirror resolveDetailKind: bắt buộc
   * chọn khi nhóm hiệu lực là STEEL_BAR, LUÔN dọn về null với mọi nhóm khác (kể cả nếu request
   * có gửi) - tránh rác còn sót khi 1 vật tư từng thuộc Sắt rồi bị đổi sang nhóm khác.
   */
  private resolveSteelSubGroup(
    systemKey: string | null,
    incomingSteelSubGroup: SteelSubGroup | undefined,
    previousSteelSubGroup: SteelSubGroup | null,
  ): SteelSubGroup | null {
    if (systemKey !== MATERIAL_GROUP_SYSTEM_KEYS.STEEL_BAR) {
      return null;
    }

    const candidate =
      incomingSteelSubGroup !== undefined ? incomingSteelSubGroup : previousSteelSubGroup;
    if (!candidate) {
      throw new BadRequestException(
        'Vật tư thuộc nhóm "Sắt" phải chọn nhóm con (Phần mềm/Tự tính/Vật tư thành phẩm)',
      );
    }
    return candidate;
  }

  private resolvePieceMaterialKind(
    systemKey: string | null,
    incomingPieceMaterialKind: PieceMaterialKind | null | undefined,
    previousPieceMaterialKind: PieceMaterialKind | null,
  ): PieceMaterialKind | null {
    if (systemKey !== MATERIAL_GROUP_SYSTEM_KEYS.OTHER) {
      return null;
    }
    return incomingPieceMaterialKind !== undefined
      ? incomingPieceMaterialKind
      : previousPieceMaterialKind;
  }

  private assertSharedIssueAllowed(systemKey: string | null, sharedIssue?: boolean | null): void {
    if (sharedIssue && systemKey === MATERIAL_GROUP_SYSTEM_KEYS.STEEL_BAR) {
      throw new BadRequestException(
        'Vật tư nhóm Sắt xuất theo lệnh, không đánh dấu "Xuất dùng chung" được',
      );
    }
  }

  /**
   * % hao hụt mang 2 NGHĨA NGƯỢC CHIỀU tuỳ nhóm vật tư (xem comment schema.prisma) nên PHẢI
   * tách theo đúng nhóm hiệu lực - mirror resolveDetailKind ở trên, cùng lý do "LUÔN dọn về
   * null kể cả nếu request có gửi": đây là invariant duy nhất chặn % dự trù mua bị nuốt nhầm
   * thành ràng buộc cắt khi runSolverAndSave() đọc maxCuttingWastePercentage mà không tự kiểm
   * tra lại nhóm (xem cutting-proposals.service.ts). Không cần previous value như
   * resolveDetailKind vì 2 field này KHÔNG bắt buộc - nhánh "không phải nhóm này" luôn ép
   * null bất kể trước đó là gì, nhánh còn lại truyền thẳng dto (undefined = không đụng lúc
   * PATCH, giữ đúng semantics update() hiện có).
   *
   * 2026-10-01: Sắt giờ có 3 nhóm con - CHỈ nhóm con SOFTWARE (Phần mềm, mặc định khi null) mới
   * null hoá purchaseWastePercentage như hành vi gốc. SELF_CALC/FINISHED_COMPONENT (Tự tính/VTTP)
   * vẫn là vật tư MUA về như nhóm thường, nên giữ purchaseWastePercentage bình thường.
   */
  private resolveWasteFields(
    systemKey: string | null,
    steelSubGroup: SteelSubGroup | null,
    dto: { maxCuttingWastePercentage?: number; purchaseWastePercentage?: number },
  ): {
    maxCuttingWastePercentage: number | null | undefined;
    purchaseWastePercentage: number | null | undefined;
  } {
    const isSoftwareSteel =
      systemKey === MATERIAL_GROUP_SYSTEM_KEYS.STEEL_BAR &&
      (steelSubGroup ?? SteelSubGroup.SOFTWARE) === SteelSubGroup.SOFTWARE;
    return {
      // Sắt phần mềm (STEEL_BAR + SOFTWARE) KHÔNG còn nhập % hao hụt (2026-09-30): ngưỡng cắt do
      // KHSX quyết ở "Tối ưu cắt sắt" (SystemConfig.solverMaxWastePercentage). dto.maxCuttingWastePercentage
      // bị BỎ QUA hoàn toàn (undefined = không ghi cột) - cột giữ nguyên dữ liệu cũ nhưng không
      // code nào còn đọc. Nhóm khác (kể cả Tự tính/VTTP) vẫn ép null như cũ.
      maxCuttingWastePercentage: isSoftwareSteel ? undefined : null,
      purchaseWastePercentage: isSoftwareSteel ? null : dto.purchaseWastePercentage,
    };
  }

  /**
   * Sinh mã dạng `PREFIX-NNN` khi tạo vật tư không nhập `code` - PREFIX đọc thẳng
   * MaterialGroup.codePrefix (cột NOT NULL + unique, xem schema.prisma - mỗi nhóm luôn có
   * đúng 1 tiền tố cố định của riêng nó, không suy từ `name` nên 2 nhóm không bao giờ đụng
   * tiền tố dù tên gần giống nhau). Chưa chọn nhóm nào thì dùng PREFIX chung
   * (MATERIAL_CODE_FALLBACK_PREFIX). NNN = số lớn nhất đã dùng cho đúng PREFIX đó +1 (không
   * phải COUNT) - để không sinh trùng mã khi có vật tư ở giữa đã bị xoá (remove() là hard
   * delete thật, xem comment class).
   */
  private async generateMaterialCode(materialGroupId?: bigint): Promise<string> {
    const prefix = await this.resolveCodePrefix(materialGroupId);

    const existing = await this.prisma.material.findMany({
      where: { code: { startsWith: `${prefix}-` } },
      select: { code: true },
    });
    const usedSeqs = existing
      .map((m) => Number(m.code.slice(prefix.length + 1)))
      .filter((n) => Number.isInteger(n) && n > 0);
    const nextSeq = (usedSeqs.length ? Math.max(...usedSeqs) : 0) + 1;

    return `${prefix}-${String(nextSeq).padStart(3, '0')}`;
  }

  private async resolveCodePrefix(materialGroupId?: bigint): Promise<string> {
    if (!materialGroupId) return MATERIAL_CODE_FALLBACK_PREFIX;

    const group = await this.prisma.materialGroup.findUnique({ where: { id: materialGroupId } });
    return group?.codePrefix ?? MATERIAL_CODE_FALLBACK_PREFIX;
  }

  async findAll(query: PaginationQueryDto): Promise<Paginated<MaterialResponseDto>> {
    const where: Prisma.MaterialWhereInput = {
      ...(query.search
        ? {
            OR: [
              { code: { contains: query.search, mode: 'insensitive' as const } },
              { name: { contains: query.search, mode: 'insensitive' as const } },
            ],
          }
        : {}),
      ...(query.pieceMaterialKind ? { pieceMaterialKind: query.pieceMaterialKind } : {}),
    };

    const result = await paginate(
      {
        findMany: (args) =>
          this.prisma.material.findMany({ ...args, include: MATERIAL_RELATIONS_INCLUDE }),
        count: (args) => this.prisma.material.count(args),
      },
      query,
      where,
      sortOrderBy(query, ['id', 'code', 'name', 'createdAt', 'updatedAt'], { id: query.sortOrder }),
    );

    const countableList = await this.countableList();
    return {
      data: result.data.map((m) => this.toResponseDto(m, countableList)),
      meta: result.meta,
    };
  }

  async findOne(id: string): Promise<MaterialResponseDto> {
    return this.toResponseDto(await this.findOneOrThrow(id), await this.countableList());
  }

  async update(id: string, dto: UpdateMaterialDto): Promise<MaterialResponseDto> {
    const bigId = parseBigIntId(id);
    const previous = await this.findOneOrThrow(id);
    this.assertNotNoCushion(previous.code);

    // .trim() cùng lý do đã áp cho create() - '   ' là truthy trong JS, không trim thì ghi
    // thẳng chuỗi trắng đè lên code cũ khi PATCH.
    const trimmedCode = dto.code?.trim() || undefined;
    if (trimmedCode) {
      const existing = await this.prisma.material.findUnique({ where: { code: trimmedCode } });
      if (existing && existing.id !== bigId) {
        throw new ConflictException(`Vật tư "${trimmedCode}" đã tồn tại`);
      }
    }

    // materialGroupId không có trong dto (PATCH không đụng field này) -> giữ nhóm hiện tại để
    // tính đúng "nhóm hiệu lực" cho resolveDetailKind (khác hẳn "đổi sang không nhóm nào").
    const effectiveGroupId =
      dto.materialGroupId !== undefined
        ? dto.materialGroupId
          ? parseBigIntId(dto.materialGroupId)
          : undefined
        : (previous.materialGroupId ?? undefined);
    // 1 lần fetch group dùng chung - xem comment ở create().
    const systemKey = await this.resolveGroupSystemKey(effectiveGroupId);
    const detailKind = this.resolveDetailKind(systemKey, dto.detailKind, previous.detailKind);
    const steelSubGroup = this.resolveSteelSubGroup(
      systemKey,
      dto.steelSubGroup,
      previous.steelSubGroup,
    );
    const pieceMaterialKind = this.resolvePieceMaterialKind(
      systemKey,
      dto.pieceMaterialKind,
      previous.pieceMaterialKind,
    );
    const wasteFields = this.resolveWasteFields(systemKey, steelSubGroup, dto);
    this.assertSharedIssueAllowed(systemKey, dto.sharedIssue ?? previous.sharedIssue);

    // Đính chính audit độc lập 09/09 (Cao/H1): PHẢI phân biệt "field không có trong body"
    // (undefined - giữ nguyên) với "field có trong body nhưng rỗng/null" (chủ động gỡ gán - ghi
    // null thật vào DB) - trước đây cả 2 ternary dưới đây coi null/'' cũng falsy như undefined,
    // luôn ghi undefined (Prisma hiểu là "không đụng field") nên gỡ gán qua Admin > Vật tư không
    // bao giờ có tác dụng dù báo lưu thành công. `!== undefined` xét ĐÚNG field có mặt trong body
    // hay không (FE giờ gửi null tường minh khi người dùng chọn "— Không —" lúc sửa, xem
    // AdminEntityPage.tsx).
    const material = await this.prisma.material.update({
      where: { id: bigId },
      data: {
        code: trimmedCode,
        name: dto.name,
        unit: dto.unit,
        spec: dto.spec,
        materialGroupId:
          dto.materialGroupId !== undefined
            ? dto.materialGroupId
              ? parseBigIntId(dto.materialGroupId)
              : null
            : undefined,
        detailKind,
        steelSubGroup,
        pieceMaterialKind,
        warehouseId:
          dto.warehouseId !== undefined
            ? dto.warehouseId
              ? parseBigIntId(dto.warehouseId)
              : null
            : undefined,
        buyerId: dto.buyerId !== undefined ? dto.buyerId || null : undefined,
        maxCuttingWastePercentage: wasteFields.maxCuttingWastePercentage,
        purchaseWastePercentage: wasteFields.purchaseWastePercentage,
        purchaseRoundUp: dto.purchaseRoundUp,
        issuePackQty: dto.issuePackQty,
        sharedIssue: dto.sharedIssue ?? undefined,
        imageUrl: dto.imageUrl,
        isActive: dto.isActive,
      },
      include: MATERIAL_RELATIONS_INCLUDE,
    });

    // dto.imageUrl === undefined nghĩa là request không đụng tới field này (giữ nguyên) - CHỈ
    // xóa ảnh cũ trên Cloudinary khi nó thật sự bị thay/gỡ (khác giá trị mới, kể cả gỡ về null).
    if (dto.imageUrl !== undefined && previous.imageUrl && previous.imageUrl !== dto.imageUrl) {
      await this.cloudinaryService.deleteByUrl(previous.imageUrl);
    }

    return this.toResponseDto(material, await this.countableList());
  }

  /**
   * Sửa % hao hụt hàng loạt - đúng 1 trong 2 phạm vi (dto.materialIds XOR dto.materialGroupId,
   * xem BulkUpdateWasteDto). Field thật sự ghi (maxCuttingWastePercentage/purchaseWastePercentage)
   * tuỳ THEO NHÓM CỦA TỪNG VẬT TƯ - chọn tay nhiều vật tư khác nhóm nhau vẫn ra đúng field cho
   * từng dòng, không giả định cả lô cùng 1 nhóm. 2 updateMany (Sắt/không-Sắt) trong 1 transaction
   * thay vì update() từng dòng - tránh N round-trip DB không cần thiết cho thao tác vốn chỉ có 1
   * giá trị áp dụng chung.
   */
  async bulkUpdateWaste(
    dto: BulkUpdateWasteDto,
  ): Promise<{ updated: number; skippedSteel: number }> {
    const hasIds = !!dto.materialIds?.length;
    const hasGroup = !!dto.materialGroupId;
    if (hasIds === hasGroup) {
      throw new BadRequestException(
        'Phải chọn đúng 1 trong 2: danh sách vật tư cụ thể hoặc 1 nhóm vật tư',
      );
    }
    if (dto.value === undefined) {
      throw new BadRequestException('Thiếu % hao hụt (dùng null nếu muốn xoá % hao hụt hiện có)');
    }

    const materials = hasGroup
      ? await this.prisma.material.findMany({
          where: { materialGroupId: parseBigIntId(dto.materialGroupId!) },
          select: { id: true, materialGroupId: true, steelSubGroup: true },
        })
      : await this.prisma.material.findMany({
          where: { id: { in: dto.materialIds!.map((id) => parseBigIntId(id)) } },
          select: { id: true, materialGroupId: true, steelSubGroup: true },
        });
    if (materials.length === 0) {
      throw new BadRequestException('Không tìm thấy vật tư nào để cập nhật');
    }

    // 1 lần fetch nhóm / systemKey cho MỌI nhóm liên quan (không phải 1 lần / vật tư) - materials
    // chọn tay có thể trải nhiều nhóm khác nhau, materials theo 1 nhóm thì chỉ ra đúng 1 nhóm.
    const groupIds = [
      ...new Set(materials.map((m) => m.materialGroupId).filter((id): id is bigint => id != null)),
    ];
    const groups = await this.prisma.materialGroup.findMany({ where: { id: { in: groupIds } } });
    const systemKeyByGroupId = new Map(groups.map((g) => [g.id.toString(), g.systemKey]));

    const steelIds: bigint[] = [];
    const otherIds: bigint[] = [];
    for (const m of materials) {
      const systemKey = m.materialGroupId
        ? (systemKeyByGroupId.get(m.materialGroupId.toString()) ?? null)
        : null;
      // 2026-10-01: chỉ nhóm con SOFTWARE (Phần mềm, mặc định khi null) không có % hao hụt để sửa -
      // SELF_CALC/FINISHED_COMPONENT (Tự tính/VTTP) là vật tư MUA về như nhóm thường, sửa bình thường.
      const isSoftwareSteel =
        systemKey === MATERIAL_GROUP_SYSTEM_KEYS.STEEL_BAR &&
        (m.steelSubGroup ?? SteelSubGroup.SOFTWARE) === SteelSubGroup.SOFTWARE;
      (isSoftwareSteel ? steelIds : otherIds).push(m.id);
    }

    // Sắt phần mềm KHÔNG còn % hao hụt để sửa (KHSX quyết ngưỡng cắt ở "Tối ưu cắt sắt", 2026-09-30)
    // -> loại khỏi thao tác hàng loạt. Chọn nguyên nhóm Sắt thì báo rõ thay vì "cập nhật 0 vật tư" khó
    // hiểu; chọn tay lẫn Sắt phần mềm thì bỏ qua và trả số đã bỏ qua (skippedSteel) để FE nói lại.
    if (otherIds.length === 0) {
      throw new BadRequestException(
        'Vật tư nhóm Sắt không có % hao hụt để sửa - ngưỡng hao hụt khi cắt là một mức chung, không đặt theo từng vật tư',
      );
    }

    await this.prisma.$transaction([
      ...(otherIds.length > 0
        ? [
            this.prisma.material.updateMany({
              where: { id: { in: otherIds } },
              data: { purchaseWastePercentage: dto.value, maxCuttingWastePercentage: null },
            }),
          ]
        : []),
    ]);

    return { updated: otherIds.length, skippedSteel: steelIds.length };
  }

  /** "Không nệm" là lựa chọn của phần mềm (tra theo mã), không phải vật tư thật: đổi mã / phân loại / xoá là hỏng việc chọn nệm. */
  private assertNotNoCushion(code: string): void {
    if (code !== NO_CUSHION_MATERIAL_CODE) return;
    throw new ConflictException(
      '"Không nệm" là lựa chọn có sẵn của phần mềm (Sales chọn khi lên đơn hàng không kèm nệm) - không sửa / xoá được',
    );
  }

  async remove(id: string): Promise<void> {
    const bigId = parseBigIntId(id);
    const material = await this.findOneOrThrow(id);
    this.assertNotNoCushion(material.code);

    // Vật tư còn nằm trong định mức -> báo rõ SKU/mảnh nào, thay vì để FK chặn rồi rơi xuống
    // AllExceptionsFilter thành "Invalid reference to a related record" không ai hiểu.
    const bomUsages = await this.findBomUsages(bigId);
    if (bomUsages.length > 0) {
      const shown = bomUsages.slice(0, 5).join('; ');
      const more = bomUsages.length > 5 ? ` và ${bomUsages.length - 5} chỗ khác` : '';
      throw new ConflictException(
        `Không xoá được: vật tư "${material.name}" đang dùng trong định mức ${shown}${more}. Gỡ vật tư khỏi các định mức này trước.`,
      );
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        // Đoạn cắt (segment_spec) và bảng giá NCC là dữ liệu phụ của chính vật tư - dọn cùng.
        // Đoạn cắt chỉ dọn khi KHÔNG còn bảng nào trỏ tới (định mức cũ đã sửa hay để lại rác).
        await tx.segmentSpec.deleteMany({
          where: {
            materialId: bigId,
            pieceBoms: { none: {} },
            partBoms: { none: {} },
            cuttingProposalPatternSegments: { none: {} },
            qcReviewSegments: { none: {} },
            stockLedgerEntries: { none: {} },
            stockQuants: { none: {} },
            cutPatternSegments: { none: {} },
            stepBatchSegments: { none: {} },
          },
        });
        await tx.materialSupplier.deleteMany({ where: { materialId: bigId } });
        await tx.material.delete({ where: { id: bigId } });
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2003') {
        throw new ConflictException(
          `Không xoá được: vật tư "${material.name}" đã phát sinh dữ liệu (tồn kho, phiếu kho, đề xuất mua hoặc sản xuất).`,
        );
      }
      throw e;
    }

    if (material.imageUrl) {
      await this.cloudinaryService.deleteByUrl(material.imageUrl);
    }
  }

  // ─── MaterialSupplier sub-resource ────────────────────────────────────────

  async addSupplier(
    materialId: string,
    dto: CreateMaterialSupplierDto,
  ): Promise<MaterialSupplierResponseDto> {
    const materialBigId = parseBigIntId(materialId);
    await this.findOneOrThrow(materialId);
    const supplierBigId = parseBigIntId(dto.supplierId);

    const existing = await this.prisma.materialSupplier.findUnique({
      where: { materialId_supplierId: { materialId: materialBigId, supplierId: supplierBigId } },
    });
    if (existing) {
      throw new ConflictException(
        `Nhà cung cấp ${dto.supplierId} đã được gán cho vật tư ${materialId}`,
      );
    }

    const link = await this.prisma.materialSupplier.create({
      data: {
        materialId: materialBigId,
        supplierId: supplierBigId,
        price: dto.price,
        leadTimeDays: dto.leadTimeDays,
      },
      include: { supplier: true },
    });
    return this.toSupplierResponseDto(link);
  }

  async listSuppliers(materialId: string): Promise<MaterialSupplierResponseDto[]> {
    const materialBigId = parseBigIntId(materialId);
    await this.findOneOrThrow(materialId);

    const links = await this.prisma.materialSupplier.findMany({
      where: { materialId: materialBigId },
      include: { supplier: true },
      orderBy: { price: 'asc' },
    });
    return links.map((link) => this.toSupplierResponseDto(link));
  }

  async updateSupplier(
    materialId: string,
    id: string,
    dto: UpdateMaterialSupplierDto,
  ): Promise<MaterialSupplierResponseDto> {
    const linkBigId = parseBigIntId(id);
    await this.findSupplierLinkOrThrow(materialId, id);

    const link = await this.prisma.materialSupplier.update({
      where: { id: linkBigId },
      data: { price: dto.price, leadTimeDays: dto.leadTimeDays },
      include: { supplier: true },
    });
    return this.toSupplierResponseDto(link);
  }

  async removeSupplier(materialId: string, id: string): Promise<void> {
    const linkBigId = parseBigIntId(id);
    await this.findSupplierLinkOrThrow(materialId, id);
    await this.prisma.materialSupplier.delete({ where: { id: linkBigId } });
  }

  private async findSupplierLinkOrThrow(
    materialId: string,
    id: string,
  ): Promise<MaterialSupplierWithSupplier> {
    const materialBigId = parseBigIntId(materialId);
    const linkBigId = parseBigIntId(id);
    const link = await this.prisma.materialSupplier.findUnique({
      where: { id: linkBigId },
      include: { supplier: true },
    });
    if (!link || link.materialId !== materialBigId) {
      throw new NotFoundException(
        `Không tìm thấy liên kết nhà cung cấp ${id} của vật tư ${materialId}`,
      );
    }
    return link;
  }

  /** Nhãn "SKU (rev N, mảnh X)" cho mọi dòng định mức đang dùng vật tư - trực tiếp hoặc qua
   *  đoạn cắt (segment_spec). Đã bỏ trùng. */
  private async findBomUsages(materialId: bigint): Promise<string[]> {
    const rev = { select: { revNo: true, mfgProduct: { select: { factoryCode: true } } } };
    const viaSegment = { segmentSpec: { materialId } };
    const [pieceBoms, partBoms, pieceItems, pieceYields, consumables, accessories, options] =
      await Promise.all([
        this.prisma.pieceBom.findMany({
          where: viaSegment,
          select: { bomRevision: rev, piece: { select: { code: true } } },
        }),
        this.prisma.partBom.findMany({
          where: viaSegment,
          select: { bomRevision: rev, part: { select: { code: true } } },
        }),
        this.prisma.pieceMaterialItem.findMany({
          where: { materialId },
          select: { bomRevision: rev, piece: { select: { code: true } } },
        }),
        this.prisma.pieceMaterialYield.findMany({
          where: { materialId },
          select: { bomRevision: rev, piece: { select: { code: true } } },
        }),
        this.prisma.consumableBom.findMany({ where: { materialId }, select: { bomRevision: rev } }),
        this.prisma.bomAccessoryItem.findMany({
          where: { materialId },
          select: { bomRevision: rev },
        }),
        // Tick loại dây/nệm Sales được chọn - vật tư đang được tick cũng là "đang dùng trong định mức".
        this.prisma.bomOption.findMany({ where: { materialId }, select: { bomRevision: rev } }),
      ]);

    const label = (r: { revNo: number; mfgProduct: { factoryCode: string } }, where?: string) =>
      `"${r.mfgProduct.factoryCode}" (rev ${r.revNo}${where ? `, ${where}` : ''})`;
    return [
      ...new Set([
        ...pieceBoms.map((b) => label(b.bomRevision, `mảnh ${b.piece.code}`)),
        ...partBoms.map((b) => label(b.bomRevision, `chi tiết ${b.part.code}`)),
        ...pieceItems.map((b) => label(b.bomRevision, `mảnh ${b.piece.code}`)),
        ...pieceYields.map((b) => label(b.bomRevision, `mảnh ${b.piece.code}`)),
        ...consumables.map((b) => label(b.bomRevision, 'vật tư tiêu hao')),
        ...accessories.map((b) => label(b.bomRevision, 'phụ kiện')),
        ...options.map((b) => label(b.bomRevision, 'lựa chọn dây/vải nệm')),
      ]),
    ];
  }

  private async findOneOrThrow(id: string): Promise<MaterialWithRelations> {
    const bigId = parseBigIntId(id);
    const material = await this.prisma.material.findUnique({
      where: { id: bigId },
      include: MATERIAL_RELATIONS_INCLUDE,
    });
    if (!material) {
      throw new NotFoundException(`Không tìm thấy vật tư ${id}`);
    }
    return material;
  }

  private toResponseDto(
    material: MaterialWithRelations,
    countableList: readonly string[],
  ): MaterialResponseDto {
    return new MaterialResponseDto({
      id: material.id.toString(),
      code: material.code,
      name: material.name,
      unit: material.unit,
      spec: material.spec ?? null,
      materialGroupId: material.materialGroupId?.toString() ?? null,
      materialGroupName: material.materialGroup?.name ?? null,
      detailKind: material.detailKind ?? null,
      steelSubGroup: material.steelSubGroup ?? null,
      pieceMaterialKind: material.pieceMaterialKind ?? null,
      warehouseId: material.warehouseId?.toString() ?? null,
      warehouseCode: material.warehouse?.code ?? null,
      warehouseName: material.warehouse?.name ?? null,
      buyerId: material.buyerId ?? null,
      // Luôn null: ngưỡng cắt không còn theo vật tư (2026-09-30, KHSX quyết ở "Tối ưu cắt sắt"). Cột DB
      // còn dữ liệu cũ nhưng không code nào đọc - trả null để UI/API không hiện con số đã vô hiệu.
      maxCuttingWastePercentage: null,
      purchaseWastePercentage: material.purchaseWastePercentage?.toNumber() ?? null,
      purchaseRoundUp: material.purchaseRoundUp ?? null,
      issuePackQty: material.issuePackQty ?? null,
      sharedIssue: material.sharedIssue ?? false,
      // Hàng đếm (22/12/2026): FE nhập / hiện số nguyên. Sắt cây luôn false.
      countable: materialRoundsUp(
        {
          unit: material.unit,
          purchaseRoundUp: material.purchaseRoundUp,
          isSteelBar: isSteelBarMaterial({
            groupSystemKey: material.materialGroup?.systemKey,
            steelSubGroup: material.steelSubGroup,
          }),
        },
        countableList,
      ),
      imageUrl: material.imageUrl ?? null,
      isActive: material.isActive,
      createdAt: material.createdAt,
      updatedAt: material.updatedAt,
    });
  }

  private toSupplierResponseDto(link: MaterialSupplierWithSupplier): MaterialSupplierResponseDto {
    return new MaterialSupplierResponseDto({
      id: link.id.toString(),
      materialId: link.materialId.toString(),
      supplierId: link.supplierId.toString(),
      supplierName: link.supplier.name,
      price: link.price.toNumber(),
      leadTimeDays: link.leadTimeDays,
    });
  }
}
