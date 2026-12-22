import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import {
  AccessoryItemKind,
  BomRevision,
  BomRevisionStatus,
  MaterialDetailKind,
  PlanFormStatus,
  Prisma,
  SteelSubGroup,
} from '../../generated/prisma/client';
import {
  MATERIAL_GROUP_SYSTEM_KEYS,
  MaterialGroupSystemKey,
} from '../../common/constants/material-group-system-keys.constant';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { BomAccessoryItemResponseDto } from './dto/bom-accessory-item-response.dto';
import { BomPartResponseDto } from './dto/bom-part-response.dto';
import { BomPieceResponseDto } from './dto/bom-piece-response.dto';
import { BomRevisionResponseDto } from './dto/bom-revision-response.dto';
import { ConsumableBomResponseDto } from './dto/consumable-bom-response.dto';
import { CreateBomAccessoryItemDto } from './dto/create-bom-accessory-item.dto';
import { CreateBomPartDto } from './dto/create-bom-part.dto';
import { CreateBomPieceDto } from './dto/create-bom-piece.dto';
import { CreateConsumableBomDto } from './dto/create-consumable-bom.dto';
import { CreatePartBomDto } from './dto/create-part-bom.dto';
import { CreatePieceBomDto } from './dto/create-piece-bom.dto';
import { CreatePieceMaterialYieldDto } from './dto/create-piece-material-yield.dto';
import { PartBomResponseDto } from './dto/part-bom-response.dto';
import { PieceBomResponseDto } from './dto/piece-bom-response.dto';
import { PieceMaterialYieldResponseDto } from './dto/piece-material-yield-response.dto';
import { UpdateBomAccessoryItemDto } from './dto/update-bom-accessory-item.dto';
import { UpdateBomPartDto } from './dto/update-bom-part.dto';
import { UpdateBomPieceDto } from './dto/update-bom-piece.dto';
import { UpdateConsumableBomDto } from './dto/update-consumable-bom.dto';
import { UpdatePartBomDto } from './dto/update-part-bom.dto';
import { UpdatePieceBomDto } from './dto/update-piece-bom.dto';
import { UpdatePieceMaterialYieldDto } from './dto/update-piece-material-yield.dto';

type BomPieceWithPiece = Prisma.BomPieceGetPayload<{ include: { piece: true } }>;
type BomPartWithPart = Prisma.BomPartGetPayload<{ include: { part: true } }>;
type PieceBomWithRefs = Prisma.PieceBomGetPayload<{
  include: { piece: true; segmentSpec: { include: { material: true } } };
}>;
type PartBomWithRefs = Prisma.PartBomGetPayload<{
  include: { part: true; segmentSpec: { include: { material: true } } };
}>;
type PieceMaterialYieldWithRefs = Prisma.PieceMaterialYieldGetPayload<{
  include: { piece: true; material: true };
}>;
type ConsumableBomWithMaterial = Prisma.ConsumableBomGetPayload<{ include: { material: true } }>;
type BomAccessoryItemWithMaterial = Prisma.BomAccessoryItemGetPayload<{
  include: { material: true };
}>;

/** Mọi bảng dòng con có cột bomRevisionId của 1 bản định mức (8 bảng có trigger chỉ-DRAFT + bom_option) - sao chép
 *  nguyên khi Admin ghi đè (forkForAdminOverride). Thêm bảng dòng con mới thì PHẢI thêm vào đây. */
const BOM_CHILD_TABLES = [
  'bom_piece',
  'bom_part',
  'piece_bom',
  'part_bom',
  'piece_material_item',
  'piece_material_yield',
  'consumable_bom',
  'bom_accessory_items',
  'bom_option',
] as const;

/** Bảng dòng con theo nhánh định mức - dùng khi huỷ bản sửa của riêng 1 nhánh (restoreBranchFromActive). bom_option chung 2 nhánh:
 *  màu dây (WIRE) thuộc Định mức mảnh, màu vải nệm (CUSHION) thuộc Định mức chi tiết. */
export type QuotaBranch = 'manh' | 'detail';
const BOM_BRANCH_TABLES: Record<
  QuotaBranch,
  readonly { table: (typeof BOM_CHILD_TABLES)[number]; optionKind?: 'WIRE' | 'CUSHION' }[]
> = {
  manh: [
    { table: 'bom_piece' },
    { table: 'bom_part' },
    { table: 'piece_bom' },
    { table: 'part_bom' },
    { table: 'piece_material_item' },
    { table: 'piece_material_yield' },
    { table: 'bom_option', optionKind: 'WIRE' },
  ],
  detail: [
    { table: 'consumable_bom' },
    { table: 'bom_accessory_items' },
    { table: 'bom_option', optionKind: 'CUSHION' },
  ],
};

/** PrismaServiceType (client mở rộng qua $extends) có shape tx callback khác Prisma.TransactionClient
 *  gốc - suy ra đúng type từ chính $transaction của nó, đúng idiom SkusService dùng khi gọi
 *  activateInTransaction() chung 1 transaction với PlanForm.update() (xem SkusService.approve()). */
type PrismaTx = Parameters<Parameters<PrismaServiceType['$transaction']>[0]>[0];

/**
 * BomRevision + its 5 line-item collections (bom_piece/bom_part/piece_bom/part_bom/
 * consumable_bom) - docs/dna-erp-db-schema.html mục 1.2, the last and most complex piece
 * of Phase 2. Core rule enforced everywhere below: a revision's line items are only
 * mutable while status=DRAFT (assertDraft) - ACTIVE/RETIRED are permanent history that
 * production_order (P7) pins a bomRevisionId to.
 *
 * bom_piece/bom_part have no mfgProductId column at all, and piece_bom/part_bom's
 * composite FK to bom_revision(id, mfgProductId) only proves the *row* points at a real
 * revision - neither guarantees the referenced piece/part actually belongs to that
 * revision's product. That cross-check is done here (assertSameProduct) before every
 * insert, exactly the "ràng buộc chéo cha" the schema doc calls out for piece_bom.
 */
@Injectable()
export class BomRevisionsService {
  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly cls: ClsService<AppClsStore>,
  ) {}

  // ─── BomRevision ────────────────────────────────────────────────────────────

  async create(productId: string, sourcePlanFormId?: string): Promise<BomRevisionResponseDto> {
    const productBigId = parseBigIntId(productId);
    const product = await this.prisma.mfgProduct.findUnique({ where: { id: productBigId } });
    if (!product) {
      throw new NotFoundException(`Không tìm thấy sản phẩm ${productId}`);
    }

    const last = await this.prisma.bomRevision.findFirst({
      where: { mfgProductId: productBigId },
      orderBy: { revNo: 'desc' },
    });

    const revision = await this.prisma.bomRevision.create({
      data: {
        mfgProductId: productBigId,
        revNo: (last?.revNo ?? 0) + 1,
        sourcePlanFormId: sourcePlanFormId ? parseBigIntId(sourcePlanFormId) : undefined,
      },
    });
    return this.toResponseDto(revision);
  }

  async findAllForProduct(productId: string): Promise<BomRevisionResponseDto[]> {
    const productBigId = parseBigIntId(productId);
    const revisions = await this.prisma.bomRevision.findMany({
      where: { mfgProductId: productBigId },
      orderBy: { revNo: 'desc' },
    });
    return revisions.map((r) => this.toResponseDto(r));
  }

  async findOne(id: string): Promise<BomRevisionResponseDto> {
    return this.toResponseDto(await this.findOneOrThrow(id));
  }

  /**
   * Retire whatever is currently ACTIVE for this product, then activate this one, in a
   * single transaction. The actual concurrency guard is the partial unique index
   * `bom_revision_one_active_per_product` (see prisma/migrations/20260730000000_.../
   * migration.sql) - if two activate() calls for the same product race, the DB rejects
   * whichever commits second with a unique-violation (surfaced as 409 by the global
   * Prisma exception filter), not a lock held here.
   */
  async activate(id: string): Promise<BomRevisionResponseDto> {
    const activated = await this.prisma.$transaction((tx) => this.activateInTransaction(tx, id));
    return this.toResponseDto(activated);
  }

  /**
   * Lõi của activate() tách riêng theo `tx` truyền vào, để SkusService.approve() chạy được
   * chung 1 transaction với việc cập nhật PlanForm.status - boss-approve phải atomic toàn phần
   * (activate BomRevision + PlanForm -> APPROVED cùng thành công hoặc cùng rollback), không
   * phải 2 write rời nhau như trước (crash giữa chừng để lại BomRevision đã ACTIVE nhưng
   * PlanForm vẫn kẹt ở WAITING_BOSS_APPROVAL).
   *
   * Bắt buộc revision phải có sourcePlanFormId trỏ tới 1 PlanForm đang WAITING_BOSS_APPROVAL -
   * đúng bằng bất biến mà SkusService.approve() đã assert (assertStatus) NGAY TRƯỚC khi gọi
   * hàm này, trong cùng transaction, trước khi PlanForm chuyển sang APPROVED. Sự cố thật
   * 2026-08-22: revision không có sourcePlanFormId (tạo qua ProductBomRevisionsController.create()
   * - route thô theo product, không qua màn sửa định mức) bị activate thẳng qua
   * POST /bom-revisions/:id/activate, âm thầm đè lên bản định mức đầy đủ đang ACTIVE của 1 SKU
   * khách hàng thật ("Ghế J55") mà không qua bất kỳ xác nhận nào của người dùng. Check này chặn
   * đường vòng đó tận gốc, không chỉ ở endpoint đơn lẻ - cả 2 caller (activate() lẫn
   * SkusService.approve()) đi qua đúng 1 chỗ.
   */
  async activateInTransaction(tx: PrismaTx, id: string): Promise<BomRevision> {
    const bigId = parseBigIntId(id);
    const revision = await tx.bomRevision.findUnique({ where: { id: bigId } });
    if (!revision) {
      throw new NotFoundException(`Không tìm thấy bản định mức ${id}`);
    }
    if (revision.status !== BomRevisionStatus.DRAFT) {
      throw new ConflictException(
        `Chỉ kích hoạt được bản định mức ở trạng thái DRAFT (bản ${id} đang ở trạng thái ${revision.status})`,
      );
    }
    if (revision.sourcePlanFormId === null) {
      throw new ConflictException(
        `Bản định mức ${id} không có phiếu kế hoạch nguồn - không kích hoạt trực tiếp được (phải sửa và duyệt qua luồng định mức SKU)`,
      );
    }
    const sourcePlanForm = await tx.planForm.findUnique({
      where: { id: revision.sourcePlanFormId },
    });
    if (!sourcePlanForm || sourcePlanForm.status !== PlanFormStatus.WAITING_BOSS_APPROVAL) {
      throw new ConflictException(
        `Phiếu kế hoạch nguồn của bản định mức ${id} phải ở trạng thái WAITING_BOSS_APPROVAL mới kích hoạt được (đang là ${sourcePlanForm?.status ?? 'không có'})`,
      );
    }
    return this.retireActiveAndActivate(tx, revision);
  }

  /**
   * L7 danh sách lỗi 16/11 (user chốt 18/11): Admin ghi đè định mức của SKU ĐÃ DUYỆT không được đổi định mức của lệnh
   * đang chạy. Trước đây ghi đè sửa THẲNG bản ACTIVE (mở `dna.bom_maintenance`) - mọi ProductionOrder ghim bản đó đổi
   * theo ngay (số cây sắt, đoạn phải cắt, vật tư xuất, đề xuất mua) dù đã cắt / mua một phần theo số cũ.
   *
   * Nay ghi đè đi qua 1 bản MỚI: sao chép NGUYÊN bản ACTIVE (9 bảng dòng con, kể cả bom_option) sang 1 bản DRAFT mới,
   * chuyển quyền sở hữu PlanForm (sourcePlanFormId, @unique) sang bản mới - caller ghi định mức lên bản mới (DRAFT,
   * trigger cho ghi bình thường, KHÔNG cần escape hatch) rồi gọi activateForAdminOverride() trong CÙNG transaction.
   * Bản cũ thành RETIRED, giữ nguyên nội dung - lệnh đang ghim vẫn đọc đúng số cũ; lệnh duyệt SAU dùng bản mới; lệnh chưa
   * bắt đầu muốn theo số mới thì QLSX bấm "Nạp lại định mức" (ProductionOrdersService.resyncBom, đã hiện nhờ bomOutOfDate).
   *
   * Chỉ cho ghi đè khi bản PlanForm sở hữu đang ACTIVE: bản đã RETIRED (SKU khác cùng sản phẩm đã duyệt bản mới hơn) mà
   * sao chép + kích hoạt thì sẽ đè mất bản đang dùng thật - 409. Khoá theo sản phẩm để 2 lần ghi đè cùng lúc không cùng sao
   * chép 1 bản rồi cùng kích hoạt.
   *
   * Trả về id bản mới.
   */
  async forkForAdminOverride(
    tx: PrismaTx,
    revisionId: bigint,
    planFormId: bigint,
  ): Promise<bigint> {
    const head = await tx.bomRevision.findUnique({ where: { id: revisionId } });
    if (!head) {
      throw new NotFoundException(`Không tìm thấy bản định mức ${revisionId}`);
    }
    await lockBusinessKey(tx, `bom-revision:product:${head.mfgProductId}`);
    // Đọc lại SAU khi giữ khoá - lần ghi đè chạy trước có thể vừa chuyển quyền sở hữu sang bản mới hơn.
    const old = await tx.bomRevision.findUniqueOrThrow({ where: { id: revisionId } });
    if (old.sourcePlanFormId !== planFormId || old.status !== BomRevisionStatus.ACTIVE) {
      throw new ConflictException(
        old.sourcePlanFormId !== planFormId
          ? `Định mức của SKU vừa được 1 lần ghi đè khác đổi sang bản mới - tải lại rồi sửa tiếp`
          : `Bản định mức ${old.id} đang ở trạng thái ${old.status} (đã có bản mới hơn của sản phẩm này đang dùng) - không ghi đè được`,
      );
    }
    const last = await tx.bomRevision.findFirstOrThrow({
      where: { mfgProductId: old.mfgProductId },
      orderBy: { revNo: 'desc' },
    });
    // sourcePlanFormId @unique: nhả ở bản cũ trước rồi mới gán cho bản mới.
    await tx.bomRevision.update({ where: { id: old.id }, data: { sourcePlanFormId: null } });
    const created = await tx.bomRevision.create({
      data: { mfgProductId: old.mfgProductId, revNo: last.revNo + 1, sourcePlanFormId: planFormId },
    });

    await this.copyChildRows(
      tx,
      BOM_CHILD_TABLES.map((table) => ({ table })),
      old.id,
      created.id,
    );
    return created.id;
  }

  /**
   * Sao chép dòng con giữa 2 bản, theo cột thật của từng bảng (information_schema) - thêm cột mới sau này vẫn chép đủ, không phải
   * sửa ở đây. Tên bảng / loại tuỳ chọn là hằng trong code, tên cột lấy từ catalog Postgres - không có giá trị người dùng nào ghép
   * vào SQL.
   */
  private async copyChildRows(
    tx: PrismaTx,
    tables: readonly { table: string; optionKind?: 'WIRE' | 'CUSHION' }[],
    fromId: bigint,
    toId: bigint,
  ): Promise<void> {
    const cols = await tx.$queryRaw<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ANY(${[...BOM_CHILD_TABLES]}::text[])
        AND column_name NOT IN ('id', 'bomRevisionId')
      ORDER BY table_name, ordinal_position`;
    for (const { table, optionKind } of tables) {
      const list = cols
        .filter((c) => c.table_name === table)
        .map((c) => `"${c.column_name}"`)
        .join(', ');
      if (!list) {
        throw new Error(`Không đọc được cột của bảng ${table} để sao chép định mức`);
      }
      await tx.$executeRawUnsafe(
        `INSERT INTO "${table}" (${list}, "bomRevisionId") SELECT ${list}, $1 FROM "${table}" WHERE "bomRevisionId" = $2${optionKind ? ` AND "kind" = '${optionKind}'` : ''} ORDER BY id`,
        toId,
        fromId,
      );
    }
  }

  /** Kích hoạt bản do forkForAdminOverride() tạo, sau khi Admin đã ghi xong lên nó - khác activateInTransaction() ở chỗ
   *  PlanForm nguồn phải ĐÃ DUYỆT (APPROVED), không phải đang chờ Sếp duyệt. */
  async activateForAdminOverride(tx: PrismaTx, revisionId: bigint): Promise<BomRevision> {
    const revision = await tx.bomRevision.findUniqueOrThrow({ where: { id: revisionId } });
    const sourcePlanForm = revision.sourcePlanFormId
      ? await tx.planForm.findUnique({ where: { id: revision.sourcePlanFormId } })
      : null;
    if (
      revision.status !== BomRevisionStatus.DRAFT ||
      sourcePlanForm?.status !== PlanFormStatus.APPROVED
    ) {
      throw new ConflictException(
        `Bản định mức ${revisionId} không phải bản ghi đè hợp lệ (trạng thái ${revision.status}, phiếu kế hoạch ${sourcePlanForm?.status ?? 'không có'})`,
      );
    }
    return this.retireActiveAndActivate(tx, revision);
  }

  /**
   * "Huỷ sửa lại" một SKU đã duyệt (15/12/2026, SkusService.cancelReopen): bỏ bản DRAFT mà lần "Mở lại để sửa" đã sao ra
   * (forkForAdminOverride) và trả quyền sở hữu PlanForm (sourcePlanFormId) về bản ACTIVE đang dùng - như chưa từng mở lại.
   * Bản ACTIVE chưa từng bị đụng (lệnh, mua hàng, bán hàng vẫn đọc nó suốt lúc sửa) nên không có gì phải khôi phục ở đó.
   * Khoá theo sản phẩm như forkForAdminOverride. Mảnh (Piece) mới tạo trong lúc sửa nằm ở cấp sản phẩm, không thuộc bản
   * nào - để lại (bản ACTIVE không trỏ tới nên không hiện ở đâu).
   */
  async discardReopenDraft(tx: PrismaTx, planFormId: bigint, mfgProductId: bigint): Promise<void> {
    await lockBusinessKey(tx, `bom-revision:product:${mfgProductId}`);
    const draft = await tx.bomRevision.findFirst({
      where: { sourcePlanFormId: planFormId, status: BomRevisionStatus.DRAFT },
    });
    const active = await tx.bomRevision.findFirst({
      where: { mfgProductId, status: BomRevisionStatus.ACTIVE },
    });
    if (!draft || !active || active.sourcePlanFormId !== null) {
      throw new ConflictException(
        'SKU này không ở trạng thái "đang sửa lại mã đã duyệt" (không có bản nháp sửa lại hoặc bản đang dùng) - không huỷ được',
      );
    }
    // Xoá dòng con theo thứ tự ngược BOM_CHILD_TABLES (bảng tham chiếu bảng khác xoá trước). Tên bảng là hằng trong code.
    for (const table of [...BOM_CHILD_TABLES].reverse()) {
      await tx.$executeRawUnsafe(`DELETE FROM "${table}" WHERE "bomRevisionId" = $1`, draft.id);
    }
    await tx.bomRevision.delete({ where: { id: draft.id } });
    await tx.bomRevision.update({
      where: { id: active.id },
      data: { sourcePlanFormId: planFormId },
    });
  }

  /**
   * Huỷ bản sửa của RIÊNG 1 nhánh (Quản lý chốt 21/12/2026, câu 7) khi nhánh kia còn đang sửa: thay dòng của nhánh này trong bản DRAFT
   * bằng đúng dòng của bản ACTIVE đang dùng, không đụng nhánh kia, bản DRAFT vẫn giữ. Trả id 2 bản để nơi gọi đồng bộ tick vải sofa.
   */
  async restoreBranchFromActive(
    tx: PrismaTx,
    planFormId: bigint,
    mfgProductId: bigint,
    branch: QuotaBranch,
  ): Promise<{ draftId: bigint; activeId: bigint }> {
    await lockBusinessKey(tx, `bom-revision:product:${mfgProductId}`);
    const draft = await tx.bomRevision.findFirst({
      where: { sourcePlanFormId: planFormId, status: BomRevisionStatus.DRAFT },
    });
    const active = await tx.bomRevision.findFirst({
      where: { mfgProductId, status: BomRevisionStatus.ACTIVE },
    });
    if (!draft || !active || active.sourcePlanFormId !== null) {
      throw new ConflictException(
        'SKU này không ở trạng thái "đang sửa lại mã đã duyệt" (không có bản nháp sửa lại hoặc bản đang dùng) - không huỷ được',
      );
    }
    const tables = BOM_BRANCH_TABLES[branch];
    for (const { table, optionKind } of [...tables].reverse()) {
      await tx.$executeRawUnsafe(
        `DELETE FROM "${table}" WHERE "bomRevisionId" = $1${optionKind ? ` AND "kind" = '${optionKind}'` : ''}`,
        draft.id,
      );
    }
    await this.copyChildRows(tx, tables, active.id, draft.id);
    return { draftId: draft.id, activeId: active.id };
  }

  private async retireActiveAndActivate(tx: PrismaTx, revision: BomRevision): Promise<BomRevision> {
    await tx.bomRevision.updateMany({
      where: { mfgProductId: revision.mfgProductId, status: BomRevisionStatus.ACTIVE },
      data: { status: BomRevisionStatus.RETIRED },
    });
    return tx.bomRevision.update({
      where: { id: revision.id },
      data: { status: BomRevisionStatus.ACTIVE },
    });
  }

  /** Only a DRAFT revision can be deleted - ACTIVE/RETIRED are permanent history. */
  async remove(id: string): Promise<void> {
    const revision = await this.findOneOrThrow(id);
    if (revision.status !== BomRevisionStatus.DRAFT) {
      throw new ConflictException(
        `Chỉ xoá được bản định mức ở trạng thái DRAFT (bản ${id} đang ở trạng thái ${revision.status})`,
      );
    }
    await this.prisma.bomRevision.delete({ where: { id: revision.id } });
  }

  // ─── BomPiece (SL mảnh/SKU) ─────────────────────────────────────────────────

  async createBomPiece(
    bomRevisionId: string,
    dto: CreateBomPieceDto,
  ): Promise<BomPieceResponseDto> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);

    const pieceBigId = parseBigIntId(dto.pieceId);
    const piece = await this.prisma.piece.findUnique({ where: { id: pieceBigId } });
    if (!piece) {
      throw new NotFoundException(`Không tìm thấy mảnh ${dto.pieceId}`);
    }
    this.assertSameProduct(piece.mfgProductId, revision.mfgProductId, 'Mảnh', dto.pieceId);

    const existing = await this.prisma.bomPiece.findUnique({
      where: { bomRevisionId_pieceId: { bomRevisionId: revision.id, pieceId: pieceBigId } },
    });
    if (existing) {
      throw new ConflictException(
        `Mảnh ${dto.pieceId} đã có dòng số lượng mảnh trên bản định mức này`,
      );
    }

    const row = await this.prisma.bomPiece.create({
      data: {
        bomRevisionId: revision.id,
        pieceId: pieceBigId,
        qtyPerUnit: dto.qtyPerUnit,
        needsHan: dto.needsHan,
        needsSon: dto.needsSon,
      },
      include: { piece: true },
    });
    return this.toBomPieceResponseDto(row);
  }

  async listBomPieces(bomRevisionId: string): Promise<BomPieceResponseDto[]> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    const rows = await this.prisma.bomPiece.findMany({
      where: { bomRevisionId: revision.id },
      include: { piece: true },
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => this.toBomPieceResponseDto(r));
  }

  async updateBomPiece(
    bomRevisionId: string,
    id: string,
    dto: UpdateBomPieceDto,
  ): Promise<BomPieceResponseDto> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);
    const row = await this.findBomPieceOrThrow(revision.id, id);

    const updated = await this.prisma.bomPiece.update({
      where: { id: row.id },
      data: { qtyPerUnit: dto.qtyPerUnit, needsHan: dto.needsHan, needsSon: dto.needsSon },
      include: { piece: true },
    });
    const responseDto = this.toBomPieceResponseDto(updated);
    return responseDto;
  }

  async removeBomPiece(bomRevisionId: string, id: string): Promise<void> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);
    const row = await this.findBomPieceOrThrow(revision.id, id);
    await this.prisma.bomPiece.delete({ where: { id: row.id } });
  }

  // ─── BomPart (SL chi tiết/SKU) ──────────────────────────────────────────────

  async createBomPart(bomRevisionId: string, dto: CreateBomPartDto): Promise<BomPartResponseDto> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);

    const partBigId = parseBigIntId(dto.partId);
    const part = await this.prisma.part.findUnique({ where: { id: partBigId } });
    if (!part) {
      throw new NotFoundException(`Không tìm thấy chi tiết ${dto.partId}`);
    }
    this.assertSameProduct(part.mfgProductId, revision.mfgProductId, 'Chi tiết', dto.partId);

    const existing = await this.prisma.bomPart.findUnique({
      where: { bomRevisionId_partId: { bomRevisionId: revision.id, partId: partBigId } },
    });
    if (existing) {
      throw new ConflictException(
        `Chi tiết ${dto.partId} đã có dòng định mức trên bản định mức này`,
      );
    }

    const row = await this.prisma.bomPart.create({
      data: { bomRevisionId: revision.id, partId: partBigId, qtyPerUnit: dto.qtyPerUnit },
      include: { part: true },
    });
    return this.toBomPartResponseDto(row);
  }

  async listBomParts(bomRevisionId: string): Promise<BomPartResponseDto[]> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    const rows = await this.prisma.bomPart.findMany({
      where: { bomRevisionId: revision.id },
      include: { part: true },
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => this.toBomPartResponseDto(r));
  }

  async updateBomPart(
    bomRevisionId: string,
    id: string,
    dto: UpdateBomPartDto,
  ): Promise<BomPartResponseDto> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);
    const row = await this.findBomPartOrThrow(revision.id, id);

    const updated = await this.prisma.bomPart.update({
      where: { id: row.id },
      data: { qtyPerUnit: dto.qtyPerUnit },
      include: { part: true },
    });
    const responseDto = this.toBomPartResponseDto(updated);
    return responseDto;
  }

  async removeBomPart(bomRevisionId: string, id: string): Promise<void> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);
    const row = await this.findBomPartOrThrow(revision.id, id);
    await this.prisma.bomPart.delete({ where: { id: row.id } });
  }

  // ─── PieceBom (đoạn cấu thành 1 mảnh) ───────────────────────────────────────

  async createPieceBom(
    bomRevisionId: string,
    dto: CreatePieceBomDto,
  ): Promise<PieceBomResponseDto> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);

    const pieceBigId = parseBigIntId(dto.pieceId);
    const piece = await this.prisma.piece.findUnique({ where: { id: pieceBigId } });
    if (!piece) {
      throw new NotFoundException(`Không tìm thấy mảnh ${dto.pieceId}`);
    }
    this.assertSameProduct(piece.mfgProductId, revision.mfgProductId, 'Mảnh', dto.pieceId);

    const segmentSpecBigId = parseBigIntId(dto.segmentSpecId);
    const segmentSpec = await this.prisma.segmentSpec.findUnique({
      where: { id: segmentSpecBigId },
    });
    if (!segmentSpec) {
      throw new NotFoundException(`Không tìm thấy cỡ đoạn ${dto.segmentSpecId}`);
    }

    const existing = await this.prisma.pieceBom.findUnique({
      where: {
        // processSteps vào khoá duy nhất (2026-10-19, xem schema.prisma PieceBom) - DTO này
        // không nhận processSteps nên luôn tạo với mảng rỗng, check trùng cũng phải khớp đúng [].
        bomRevisionId_pieceId_segmentSpecId_processSteps: {
          bomRevisionId: revision.id,
          pieceId: pieceBigId,
          segmentSpecId: segmentSpecBigId,
          processSteps: [],
        },
      },
    });
    if (existing) {
      throw new ConflictException(
        `Mảnh ${dto.pieceId} với cỡ đoạn ${dto.segmentSpecId} đã có dòng định mức trên bản định mức này`,
      );
    }

    // mfgProductId is always derived from the revision, never taken from the client - it
    // only exists on this row to satisfy the composite FK back to bom_revision(id, mfgProductId).
    const row = await this.prisma.pieceBom.create({
      data: {
        bomRevisionId: revision.id,
        mfgProductId: revision.mfgProductId,
        pieceId: pieceBigId,
        segmentSpecId: segmentSpecBigId,
        qtyPerPiece: dto.qtyPerPiece,
        note: dto.note,
      },
      include: { piece: true, segmentSpec: { include: { material: true } } },
    });
    return this.toPieceBomResponseDto(row);
  }

  async listPieceBoms(bomRevisionId: string): Promise<PieceBomResponseDto[]> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    const rows = await this.prisma.pieceBom.findMany({
      where: { bomRevisionId: revision.id },
      include: { piece: true, segmentSpec: { include: { material: true } } },
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => this.toPieceBomResponseDto(r));
  }

  async updatePieceBom(
    bomRevisionId: string,
    id: string,
    dto: UpdatePieceBomDto,
  ): Promise<PieceBomResponseDto> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);
    const row = await this.findPieceBomOrThrow(revision.id, id);

    const updated = await this.prisma.pieceBom.update({
      where: { id: row.id },
      data: {
        qtyPerPiece: dto.qtyPerPiece,
        note: dto.note,
      },
      include: { piece: true, segmentSpec: { include: { material: true } } },
    });
    const responseDto = this.toPieceBomResponseDto(updated);
    return responseDto;
  }

  async removePieceBom(bomRevisionId: string, id: string): Promise<void> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);
    const row = await this.findPieceBomOrThrow(revision.id, id);
    await this.prisma.pieceBom.delete({ where: { id: row.id } });
  }

  // ─── PieceMaterialYield (định mức "1 cây nguyên liệu cắt ra N vật tư thành phẩm", vd thanh
  // nhôm → chân nhôm) - tách biệt PieceBom/SegmentSpec, xem doc comment model trong schema.prisma.

  async createPieceMaterialYield(
    bomRevisionId: string,
    dto: CreatePieceMaterialYieldDto,
  ): Promise<PieceMaterialYieldResponseDto> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);

    const pieceBigId = parseBigIntId(dto.pieceId);
    const piece = await this.prisma.piece.findUnique({ where: { id: pieceBigId } });
    if (!piece) {
      throw new NotFoundException(`Không tìm thấy mảnh ${dto.pieceId}`);
    }
    this.assertSameProduct(piece.mfgProductId, revision.mfgProductId, 'Mảnh', dto.pieceId);
    await this.assertPieceHasBomPiece(revision.id, pieceBigId, dto.pieceId);

    const materialBigId = parseBigIntId(dto.materialId);
    const material = await this.prisma.material.findUnique({ where: { id: materialBigId } });
    if (!material) {
      throw new NotFoundException(`Không tìm thấy vật tư ${dto.materialId}`);
    }
    // 2026-10-01: PieceMaterialYield là cơ chế "tỷ lệ cắt cố định" của nhóm con Tự tính (SELF_CALC,
    // vd sắt lá -> Pat) - chặn gán nhầm vật tư nhóm con Phần mềm (đi solver/CuttingProposal, dùng
    // SegmentSpec) vào đây. Vật tư KHÔNG thuộc nhóm Sắt (vd vẫn còn ở nhóm VTTP cũ, admin chưa kịp
    // migrate) vẫn được chấp nhận như trước - chỉ chặn đúng trường hợp Sắt + SOFTWARE.
    if (
      material.materialGroupId &&
      (await this.isSoftwareSteel(material.materialGroupId, material.steelSubGroup))
    ) {
      throw new BadRequestException(
        `Vật tư "${material.code}" thuộc nhóm con Phần mềm - phải dùng PieceBom/SegmentSpec (cắt qua solver), không dùng PieceMaterialYield`,
      );
    }

    // 2026-10-03: 1 piece có thể có NHIỀU dòng Tự tính (khác material) - chỉ còn chặn trùng ĐÚNG 1
    // material trên cùng piece (@@unique đổi sang bomRevisionId+pieceId+materialId).
    const existing = await this.prisma.pieceMaterialYield.findUnique({
      where: {
        bomRevisionId_pieceId_materialId: {
          bomRevisionId: revision.id,
          pieceId: pieceBigId,
          materialId: materialBigId,
        },
      },
    });
    if (existing) {
      throw new ConflictException(
        `Mảnh ${dto.pieceId} đã có dòng định mức vật tư ${dto.materialId} trên bản định mức này`,
      );
    }

    const row = await this.prisma.pieceMaterialYield.create({
      data: {
        bomRevisionId: revision.id,
        mfgProductId: revision.mfgProductId,
        pieceId: pieceBigId,
        materialId: materialBigId,
        piecesPerBar: dto.piecesPerBar,
      },
      include: { piece: true, material: true },
    });
    return this.toPieceMaterialYieldResponseDto(row);
  }

  /** Mirror MaterialsService.resolveWasteFields's isSoftwareSteel - material thuộc nhóm Sắt
   *  (STEEL_BAR) VÀ nhóm con SOFTWARE (mặc định khi null). */
  private async isSoftwareSteel(
    materialGroupId: bigint,
    steelSubGroup: SteelSubGroup | null,
  ): Promise<boolean> {
    const group = await this.prisma.materialGroup.findUnique({ where: { id: materialGroupId } });
    return (
      group?.systemKey === MATERIAL_GROUP_SYSTEM_KEYS.STEEL_BAR &&
      (steelSubGroup ?? SteelSubGroup.SOFTWARE) === SteelSubGroup.SOFTWARE
    );
  }

  async listPieceMaterialYields(bomRevisionId: string): Promise<PieceMaterialYieldResponseDto[]> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    const rows = await this.prisma.pieceMaterialYield.findMany({
      where: { bomRevisionId: revision.id },
      include: { piece: true, material: true },
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => this.toPieceMaterialYieldResponseDto(r));
  }

  async updatePieceMaterialYield(
    bomRevisionId: string,
    id: string,
    dto: UpdatePieceMaterialYieldDto,
  ): Promise<PieceMaterialYieldResponseDto> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);
    const row = await this.findPieceMaterialYieldOrThrow(revision.id, id);

    const updated = await this.prisma.pieceMaterialYield.update({
      where: { id: row.id },
      data: { piecesPerBar: dto.piecesPerBar },
      include: { piece: true, material: true },
    });
    const responseDto = this.toPieceMaterialYieldResponseDto(updated);
    return responseDto;
  }

  async removePieceMaterialYield(bomRevisionId: string, id: string): Promise<void> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);
    const row = await this.findPieceMaterialYieldOrThrow(revision.id, id);
    await this.prisma.pieceMaterialYield.delete({ where: { id: row.id } });
  }

  // ─── PartBom (đoạn cấu thành 1 chi tiết hàn) ────────────────────────────────

  async createPartBom(bomRevisionId: string, dto: CreatePartBomDto): Promise<PartBomResponseDto> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);

    const partBigId = parseBigIntId(dto.partId);
    const part = await this.prisma.part.findUnique({ where: { id: partBigId } });
    if (!part) {
      throw new NotFoundException(`Không tìm thấy chi tiết ${dto.partId}`);
    }
    this.assertSameProduct(part.mfgProductId, revision.mfgProductId, 'Chi tiết', dto.partId);

    const segmentSpecBigId = parseBigIntId(dto.segmentSpecId);
    const segmentSpec = await this.prisma.segmentSpec.findUnique({
      where: { id: segmentSpecBigId },
    });
    if (!segmentSpec) {
      throw new NotFoundException(`Không tìm thấy cỡ đoạn ${dto.segmentSpecId}`);
    }

    const existing = await this.prisma.partBom.findUnique({
      where: {
        bomRevisionId_partId_segmentSpecId: {
          bomRevisionId: revision.id,
          partId: partBigId,
          segmentSpecId: segmentSpecBigId,
        },
      },
    });
    if (existing) {
      throw new ConflictException(
        `Chi tiết ${dto.partId} với cỡ đoạn ${dto.segmentSpecId} đã có dòng định mức trên bản định mức này`,
      );
    }

    const row = await this.prisma.partBom.create({
      data: {
        bomRevisionId: revision.id,
        mfgProductId: revision.mfgProductId,
        partId: partBigId,
        segmentSpecId: segmentSpecBigId,
        qtyPerPart: dto.qtyPerPart,
      },
      include: { part: true, segmentSpec: { include: { material: true } } },
    });
    return this.toPartBomResponseDto(row);
  }

  async listPartBoms(bomRevisionId: string): Promise<PartBomResponseDto[]> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    const rows = await this.prisma.partBom.findMany({
      where: { bomRevisionId: revision.id },
      include: { part: true, segmentSpec: { include: { material: true } } },
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => this.toPartBomResponseDto(r));
  }

  async updatePartBom(
    bomRevisionId: string,
    id: string,
    dto: UpdatePartBomDto,
  ): Promise<PartBomResponseDto> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);
    const row = await this.findPartBomOrThrow(revision.id, id);

    const updated = await this.prisma.partBom.update({
      where: { id: row.id },
      data: { qtyPerPart: dto.qtyPerPart },
      include: { part: true, segmentSpec: { include: { material: true } } },
    });
    const responseDto = this.toPartBomResponseDto(updated);
    return responseDto;
  }

  async removePartBom(bomRevisionId: string, id: string): Promise<void> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);
    const row = await this.findPartBomOrThrow(revision.id, id);
    await this.prisma.partBom.delete({ where: { id: row.id } });
  }

  // ─── ConsumableBom (định mức vật tư tiêu hao Hàn/Sơn) ───────────────────────

  async createConsumableBom(
    bomRevisionId: string,
    dto: CreateConsumableBomDto,
  ): Promise<ConsumableBomResponseDto> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);

    const materialBigId = parseBigIntId(dto.materialId);
    const material = await this.assertMaterialInSystemGroups(
      materialBigId,
      [
        MATERIAL_GROUP_SYSTEM_KEYS.WIRE,
        MATERIAL_GROUP_SYSTEM_KEYS.NAIL,
        MATERIAL_GROUP_SYSTEM_KEYS.OTHER,
      ],
      'consumable_bom',
    );
    // consumable_bom qua nhóm OTHER chỉ dùng cho Sơn (Dây/Đinh đi qua nhóm riêng của chúng,
    // không cần kiểm detailKind).
    if (material.systemKey === MATERIAL_GROUP_SYSTEM_KEYS.OTHER) {
      this.assertMaterialDetailKind(material, MaterialDetailKind.PAINT, 'consumable_bom (Sơn)');
    }

    const existing = await this.prisma.consumableBom.findUnique({
      where: {
        bomRevisionId_stage_materialId: {
          bomRevisionId: revision.id,
          stage: dto.stage,
          materialId: materialBigId,
        },
      },
    });
    if (existing) {
      throw new ConflictException(
        `Công đoạn ${dto.stage} với vật tư ${dto.materialId} đã có dòng định mức vật tư tiêu hao trên bản định mức này`,
      );
    }

    const row = await this.prisma.consumableBom.create({
      data: {
        bomRevisionId: revision.id,
        stage: dto.stage,
        materialId: materialBigId,
        qtyPerUnit: dto.qtyPerUnit,
      },
      include: { material: true },
    });
    return this.toConsumableBomResponseDto(row);
  }

  async listConsumableBoms(bomRevisionId: string): Promise<ConsumableBomResponseDto[]> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    const rows = await this.prisma.consumableBom.findMany({
      where: { bomRevisionId: revision.id },
      include: { material: true },
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => this.toConsumableBomResponseDto(r));
  }

  async updateConsumableBom(
    bomRevisionId: string,
    id: string,
    dto: UpdateConsumableBomDto,
  ): Promise<ConsumableBomResponseDto> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);
    const row = await this.findConsumableBomOrThrow(revision.id, id);

    const updated = await this.prisma.consumableBom.update({
      where: { id: row.id },
      data: { qtyPerUnit: dto.qtyPerUnit },
      include: { material: true },
    });
    const responseDto = this.toConsumableBomResponseDto(updated);
    return responseDto;
  }

  async removeConsumableBom(bomRevisionId: string, id: string): Promise<void> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);
    const row = await this.findConsumableBomOrThrow(revision.id, id);
    await this.prisma.consumableBom.delete({ where: { id: row.id } });
  }

  // ─── BomAccessoryItem (Phụ kiện/Bao bì tiêu hao, không gắn công đoạn) ───────

  async createBomAccessoryItem(
    bomRevisionId: string,
    dto: CreateBomAccessoryItemDto,
  ): Promise<BomAccessoryItemResponseDto> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);

    const materialBigId = parseBigIntId(dto.materialId);
    const material = await this.assertMaterialInSystemGroups(
      materialBigId,
      [MATERIAL_GROUP_SYSTEM_KEYS.OTHER],
      'bom_accessory_items',
    );
    // Nệm vẫn là phụ kiện (BomAccessoryItem kind ACCESSORY) nên chấp nhận cả phân loại Phụ kiện lẫn Nệm.
    const expectedDetailKind =
      dto.kind === AccessoryItemKind.ACCESSORY
        ? [MaterialDetailKind.ACCESSORY, MaterialDetailKind.CUSHION]
        : MaterialDetailKind.PACKAGING;
    this.assertMaterialDetailKind(
      material,
      expectedDetailKind,
      `bom_accessory_items (${dto.kind})`,
    );

    // API này không nhận quy cách nên chỉ chặn trùng với dòng CHƯA có quy cách riêng của cùng vật tư.
    const existing = await this.prisma.bomAccessoryItem.findFirst({
      where: { bomRevisionId: revision.id, materialId: materialBigId, spec: null },
    });
    if (existing) {
      throw new ConflictException(
        `Vật tư ${dto.materialId} đã có dòng phụ kiện trên bản định mức này`,
      );
    }

    const row = await this.prisma.bomAccessoryItem.create({
      data: {
        bomRevisionId: revision.id,
        materialId: materialBigId,
        kind: dto.kind,
        qtyPerUnit: dto.qtyPerUnit,
      },
      include: { material: true },
    });
    return this.toBomAccessoryItemResponseDto(row);
  }

  async listBomAccessoryItems(bomRevisionId: string): Promise<BomAccessoryItemResponseDto[]> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    const rows = await this.prisma.bomAccessoryItem.findMany({
      where: { bomRevisionId: revision.id },
      include: { material: true },
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => this.toBomAccessoryItemResponseDto(r));
  }

  async updateBomAccessoryItem(
    bomRevisionId: string,
    id: string,
    dto: UpdateBomAccessoryItemDto,
  ): Promise<BomAccessoryItemResponseDto> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);
    const row = await this.findBomAccessoryItemOrThrow(revision.id, id);

    const updated = await this.prisma.bomAccessoryItem.update({
      where: { id: row.id },
      data: { qtyPerUnit: dto.qtyPerUnit },
      include: { material: true },
    });
    const responseDto = this.toBomAccessoryItemResponseDto(updated);
    return responseDto;
  }

  async removeBomAccessoryItem(bomRevisionId: string, id: string): Promise<void> {
    const revision = await this.findOneOrThrow(bomRevisionId);
    this.assertDraft(revision);
    const row = await this.findBomAccessoryItemOrThrow(revision.id, id);
    await this.prisma.bomAccessoryItem.delete({ where: { id: row.id } });
  }

  // ─── Shared lookups / guards ──────────────────────────────────────────────

  private async findOneOrThrow(id: string): Promise<BomRevision> {
    const bigId = parseBigIntId(id);
    const revision = await this.prisma.bomRevision.findUnique({ where: { id: bigId } });
    if (!revision) {
      throw new NotFoundException(`Không tìm thấy bản định mức ${id}`);
    }
    return revision;
  }

  private assertDraft(revision: BomRevision): void {
    if (revision.status !== BomRevisionStatus.DRAFT) {
      throw new ConflictException(
        `Không sửa được dòng định mức của bản ${revision.id} - đang ở trạng thái ${revision.status}, chỉ bản DRAFT mới sửa được`,
      );
    }
  }

  /** Vật tư phải thuộc 1 trong các nhóm hệ thống cho phép (vd Dây/Đinh/Vật tư khác cho
   *  consumable_bom, Vật tư khác cho bom_accessory_items - Phụ kiện vs Bao bì tách qua
   *  `kind` chứ không phải nhóm vật tư). Reject cứng, không tự gán nhóm - đây là API CRUD
   *  cấp thấp, side-effect ngầm ở đây sẽ bất ngờ với người gọi. Trả về material (kèm
   *  detailKind + systemKey đã resolve) để caller tự kiểm thêm phân loại Sơn/Phụ kiện/Bao bì
   *  khi nhóm là OTHER, không phải query lại. */
  private async assertMaterialInSystemGroups(
    materialId: bigint,
    allowed: MaterialGroupSystemKey[],
    label: string,
  ): Promise<{ code: string; detailKind: MaterialDetailKind | null; systemKey: string }> {
    const material = await this.prisma.material.findUnique({
      where: { id: materialId },
      include: { materialGroup: true },
    });
    if (!material) {
      throw new NotFoundException(`Không tìm thấy vật tư ${materialId}`);
    }
    const systemKey = material.materialGroup?.systemKey;
    if (!systemKey || !allowed.includes(systemKey as MaterialGroupSystemKey)) {
      throw new BadRequestException(
        `Vật tư "${material.code}" phải thuộc nhóm vật tư hệ thống [${allowed.join(', ')}] cho ${label} (đang thuộc nhóm systemKey=${systemKey ?? 'null'})`,
      );
    }
    return { code: material.code, detailKind: material.detailKind, systemKey };
  }

  /** Sơn/Phụ kiện/Bao bì dùng chung nhóm vật tư OTHER nên phải kiểm thêm material.detailKind
   *  mới biết đúng vật tư đó dành cho mục đích nào (xem assertMaterialInSystemGroups). */
  private assertMaterialDetailKind(
    material: { code: string; detailKind: MaterialDetailKind | null },
    expected: MaterialDetailKind | MaterialDetailKind[],
    label: string,
  ): void {
    const accepted = Array.isArray(expected) ? expected : [expected];
    if (!material.detailKind || !accepted.includes(material.detailKind)) {
      throw new BadRequestException(
        `Vật tư "${material.code}" chưa được phân loại đúng cho ${label} - vào Admin > Vật tư gán Phân loại = ${accepted.join(' hoặc ')} cho vật tư này trước`,
      );
    }
  }

  private assertSameProduct(
    entityMfgProductId: bigint,
    revisionMfgProductId: bigint,
    entityLabel: string,
    entityId: string,
  ): void {
    if (entityMfgProductId !== revisionMfgProductId) {
      throw new BadRequestException(
        `${entityLabel} ${entityId} thuộc sản phẩm khác với bản định mức này`,
      );
    }
  }

  private async findBomPieceOrThrow(revisionId: bigint, id: string): Promise<BomPieceWithPiece> {
    const idBigId = parseBigIntId(id);
    const row = await this.prisma.bomPiece.findUnique({
      where: { id: idBigId },
      include: { piece: true },
    });
    if (!row || row.bomRevisionId !== revisionId) {
      throw new NotFoundException(`Không tìm thấy dòng số lượng mảnh ${id} trên bản định mức này`);
    }
    return row;
  }

  private async findBomPartOrThrow(revisionId: bigint, id: string): Promise<BomPartWithPart> {
    const idBigId = parseBigIntId(id);
    const row = await this.prisma.bomPart.findUnique({
      where: { id: idBigId },
      include: { part: true },
    });
    if (!row || row.bomRevisionId !== revisionId) {
      throw new NotFoundException(
        `Không tìm thấy dòng định mức chi tiết ${id} trên bản định mức này`,
      );
    }
    return row;
  }

  private async findPieceBomOrThrow(revisionId: bigint, id: string): Promise<PieceBomWithRefs> {
    const idBigId = parseBigIntId(id);
    const row = await this.prisma.pieceBom.findUnique({
      where: { id: idBigId },
      include: { piece: true, segmentSpec: { include: { material: true } } },
    });
    if (!row || row.bomRevisionId !== revisionId) {
      throw new NotFoundException(`Không tìm thấy dòng định mức mảnh ${id} trên bản định mức này`);
    }
    return row;
  }

  /** Đòi hỏi bom_piece đã tồn tại trước (Sếp khai SL mảnh/SKU trước, rồi mới gắn định mức
   *  nguyên liệu) - cùng thứ tự nghiệp vụ createPieceBom/createPartBom đang giả định.
   *
   *  KHÔNG còn ràng buộc needsHan=false (gỡ bỏ 2026-08-22): piece_material_yield áp dụng cho MỌI
   *  piece cắt từ nguyên liệu theo tỷ lệ cố định "1 đơn vị material → N cái", bất kể có cần Hàn
   *  sau đó hay không - vd "chân nhôm" (needsHan=false, cắt xong là hết) VÀ "pat" (needsHan=true,
   *  cắt từ tấm sắt lá xong vẫn phải qua Hàn riêng - PHOI báo cắt, HAN báo hàn, 2 bước độc lập,
   *  xem ProductionBatchesService.findPhoiEligibleBomPieces()). needsHan chỉ còn quyết định piece
   *  đó có cần báo thêm ở HAN hay không, không còn quyết định piece có dùng PieceMaterialYield
   *  được hay không. */
  private async assertPieceHasBomPiece(
    bomRevisionId: bigint,
    pieceId: bigint,
    pieceIdLabel: string,
  ): Promise<void> {
    const bomPiece = await this.prisma.bomPiece.findUnique({
      where: { bomRevisionId_pieceId: { bomRevisionId, pieceId } },
    });
    if (!bomPiece) {
      throw new BadRequestException(
        `Mảnh ${pieceIdLabel} chưa có dòng số lượng mảnh trên bản định mức này - khai SL mảnh/SKU trước khi gắn định mức nguyên liệu`,
      );
    }
  }

  private async findPieceMaterialYieldOrThrow(
    revisionId: bigint,
    id: string,
  ): Promise<PieceMaterialYieldWithRefs> {
    const idBigId = parseBigIntId(id);
    const row = await this.prisma.pieceMaterialYield.findUnique({
      where: { id: idBigId },
      include: { piece: true, material: true },
    });
    if (!row || row.bomRevisionId !== revisionId) {
      throw new NotFoundException(
        `Không tìm thấy dòng định mức vật tư của mảnh ${id} trên bản định mức này`,
      );
    }
    return row;
  }

  private async findPartBomOrThrow(revisionId: bigint, id: string): Promise<PartBomWithRefs> {
    const idBigId = parseBigIntId(id);
    const row = await this.prisma.partBom.findUnique({
      where: { id: idBigId },
      include: { part: true, segmentSpec: { include: { material: true } } },
    });
    if (!row || row.bomRevisionId !== revisionId) {
      throw new NotFoundException(
        `Không tìm thấy dòng định mức chi tiết ${id} trên bản định mức này`,
      );
    }
    return row;
  }

  private async findConsumableBomOrThrow(
    revisionId: bigint,
    id: string,
  ): Promise<ConsumableBomWithMaterial> {
    const idBigId = parseBigIntId(id);
    const row = await this.prisma.consumableBom.findUnique({
      where: { id: idBigId },
      include: { material: true },
    });
    if (!row || row.bomRevisionId !== revisionId) {
      throw new NotFoundException(
        `Không tìm thấy dòng định mức vật tư tiêu hao ${id} trên bản định mức này`,
      );
    }
    return row;
  }

  private async findBomAccessoryItemOrThrow(
    revisionId: bigint,
    id: string,
  ): Promise<BomAccessoryItemWithMaterial> {
    const idBigId = parseBigIntId(id);
    const row = await this.prisma.bomAccessoryItem.findUnique({
      where: { id: idBigId },
      include: { material: true },
    });
    if (!row || row.bomRevisionId !== revisionId) {
      throw new NotFoundException(`Không tìm thấy dòng phụ kiện ${id} trên bản định mức này`);
    }
    return row;
  }

  // ─── Mappers ────────────────────────────────────────────────────────────────

  private toResponseDto(revision: BomRevision): BomRevisionResponseDto {
    return new BomRevisionResponseDto({
      id: revision.id.toString(),
      mfgProductId: revision.mfgProductId.toString(),
      revNo: revision.revNo,
      status: revision.status,
      sourcePlanFormId: revision.sourcePlanFormId?.toString() ?? null,
      createdAt: revision.createdAt,
    });
  }

  private toBomPieceResponseDto(row: BomPieceWithPiece): BomPieceResponseDto {
    return new BomPieceResponseDto({
      id: row.id.toString(),
      bomRevisionId: row.bomRevisionId.toString(),
      pieceId: row.pieceId.toString(),
      pieceCode: row.piece.code,
      qtyPerUnit: row.qtyPerUnit,
      needsHan: row.needsHan,
      needsSon: row.needsSon,
      needsGo: row.needsGo,
    });
  }

  private toBomPartResponseDto(row: BomPartWithPart): BomPartResponseDto {
    return new BomPartResponseDto({
      id: row.id.toString(),
      bomRevisionId: row.bomRevisionId.toString(),
      partId: row.partId.toString(),
      partCode: row.part.code,
      qtyPerUnit: row.qtyPerUnit,
    });
  }

  private toPieceBomResponseDto(row: PieceBomWithRefs): PieceBomResponseDto {
    return new PieceBomResponseDto({
      id: row.id.toString(),
      bomRevisionId: row.bomRevisionId.toString(),
      pieceId: row.pieceId.toString(),
      pieceCode: row.piece.code,
      segmentSpecId: row.segmentSpecId.toString(),
      segmentSpecLabel: `${row.segmentSpec.material.code} @ ${Number(row.segmentSpec.cutLengthMm)}mm`,
      qtyPerPiece: row.qtyPerPiece,
      note: row.note,
    });
  }

  private toPieceMaterialYieldResponseDto(
    row: PieceMaterialYieldWithRefs,
  ): PieceMaterialYieldResponseDto {
    return new PieceMaterialYieldResponseDto({
      id: row.id.toString(),
      bomRevisionId: row.bomRevisionId.toString(),
      pieceId: row.pieceId.toString(),
      pieceCode: row.piece.code,
      materialId: row.materialId.toString(),
      materialCode: row.material.code,
      piecesPerBar: row.piecesPerBar,
    });
  }

  private toPartBomResponseDto(row: PartBomWithRefs): PartBomResponseDto {
    return new PartBomResponseDto({
      id: row.id.toString(),
      bomRevisionId: row.bomRevisionId.toString(),
      partId: row.partId.toString(),
      partCode: row.part.code,
      segmentSpecId: row.segmentSpecId.toString(),
      segmentSpecLabel: `${row.segmentSpec.material.code} @ ${Number(row.segmentSpec.cutLengthMm)}mm`,
      qtyPerPart: row.qtyPerPart,
    });
  }

  private toConsumableBomResponseDto(row: ConsumableBomWithMaterial): ConsumableBomResponseDto {
    return new ConsumableBomResponseDto({
      id: row.id.toString(),
      bomRevisionId: row.bomRevisionId.toString(),
      stage: row.stage,
      materialId: row.materialId.toString(),
      materialCode: row.material.code,
      qtyPerUnit: row.qtyPerUnit.toNumber(),
    });
  }

  private toBomAccessoryItemResponseDto(
    row: BomAccessoryItemWithMaterial,
  ): BomAccessoryItemResponseDto {
    return new BomAccessoryItemResponseDto({
      id: row.id.toString(),
      bomRevisionId: row.bomRevisionId.toString(),
      materialId: row.materialId.toString(),
      materialCode: row.material.code,
      kind: row.kind,
      qtyPerUnit: row.qtyPerUnit.toNumber(),
    });
  }
}
