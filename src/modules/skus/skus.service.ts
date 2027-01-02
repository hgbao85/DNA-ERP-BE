import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import {
  AccessoryItemKind,
  AuditAction,
  BomOptionKind,
  BomRevisionStatus,
  DetailGroup,
  ManhGroup,
  MaterialDetailKind,
  MfgStage,
  PlanFormStatus,
  PieceMaterialKind,
  Prisma,
  PrismaClient,
  ProcessStep,
  ReviewDecision,
  SteelSubGroup,
} from '../../generated/prisma/client';
import {
  MATERIAL_GROUP_SYSTEM_KEYS,
  MaterialGroupSystemKey,
} from '../../common/constants/material-group-system-keys.constant';
import {
  ProcessStepValue,
  processStepLabel,
  sortProcessSteps,
} from '../../common/constants/process-steps.constant';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../common/constants/roles.constant';
import { Paginated } from '../../common/dto/paginated-response.dto';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { computeContainerLoad } from '../../common/utils/container-load.util';
import { ContainerLoadDto, toContainerLoadDto } from '../../common/dto/container-load.dto';
import { recordBossRejection } from '../../common/utils/boss-rejection.util';
import { nextProductionInvoiceCode } from '../../common/utils/production-invoice-code.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { paginate } from '../../common/utils/paginate.util';
import { sortOrderBy } from '../../common/utils/sort-order-by.util';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { writeAuditLog } from '../../prisma/extensions/audit-log.extension';
import { auditEvent } from '../../common/utils/audit-event.util';
import { SKU_HISTORY_TABLE, SkuHistoryEntryDto, SkuHistoryEvent } from './sku-history';
import { BomRevisionsService } from '../bom-revisions/bom-revisions.service';
import { NO_CUSHION_MATERIAL_CODE, loadWoodFabricIds } from '../bom-revisions/bom-option.util';
import type { QuotaBranch } from '../bom-revisions/bom-revisions.service';
import { CloudinaryService } from '../uploads/cloudinary.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType, SkuNotificationParams } from '../notifications/notification-types';
import { CreateSkuDto } from './dto/create-sku.dto';
import { UpdateSkuDto } from './dto/update-sku.dto';
import { UpdateContainerLoadDto } from './dto/update-container-load.dto';
import { SkuResponseDto } from './dto/sku-response.dto';
import { ReopenDiffDto, ReopenDiffLineDto } from './dto/sku-reopen-diff.dto';
import {
  SkuDetailReviewResponseDto,
  SkuManhReviewResponseDto,
} from './dto/sku-review-response.dto';
import {
  DetailLineGroup,
  QuotaMaterialLineDto,
  QuotaPieceDto,
  QuotaPieceMaterialLineDto,
  UpdateQuotaDto,
} from './dto/update-quota.dto';
import { ReviewQuotaDto } from './dto/review-quota.dto';
import { SaveQuotaDraftDto } from './dto/save-quota-draft.dto';

const PLAN_FORM_INCLUDE = {
  mfgProduct: true,
  manhReviews: true,
  detailReviews: true,
  salesOrder: { include: { customer: true } },
  productionInvoice: true,
} satisfies Prisma.PlanFormInclude;

type PlanFormWithRefs = Prisma.PlanFormGetPayload<{ include: typeof PLAN_FORM_INCLUDE }>;

/** PrismaServiceType (client mở rộng qua $extends) có shape tx callback khác Prisma.TransactionClient
 *  gốc - suy ra đúng type từ chính $transaction của nó thay vì dùng type generated thẳng. */
type PrismaTx = Parameters<Parameters<PrismaServiceType['$transaction']>[0]>[0];

// Mảnh giờ chứa cả 5 nhóm vật tư (Sắt/Dây/Đinh/Tán rút/Nút nhựa) trong 1 lần nhập/duyệt duy
// nhất - chỉ còn đúng 1 group SAT còn dùng, DAY/DINH (enum cũ) không còn được ghi tiếp.
const MANH_GROUPS: ManhGroup[] = [ManhGroup.SAT];
// Định mức chi tiết giờ chứa cả 3 nhóm (Sơn/Phụ kiện/Bao bì) trong 1 lần nhập/duyệt duy nhất -
// chỉ còn đúng 1 group DAY_SON còn dùng (sentinel), VAT_TU_PHU_KIEN/BAO_BI_DONG_GOI (enum cũ)
// không còn được ghi tiếp.
const DETAIL_GROUPS: DetailGroup[] = [DetailGroup.DAY_SON];

/** Lý do ghi vào review khi tài khoản định mức "Mở lại để sửa" mã đã duyệt (reopenForEdit) - FE hiện cạnh nhãn "Đang sửa lại". */
export const REOPEN_REASON =
  'Mở lại để sửa mã đã duyệt - bản đang dùng vẫn chạy tới khi Sếp duyệt bản mới';

/** Lưới an toàn cho $transaction ghi định mức (updateManhQuota/updateDetailQuota) - cao hơn
 *  mặc định 5000ms của Prisma vì replacePieces/replaceConsumableLines/replaceAccessoryItems
 *  vẫn còn round-trip theo số piece/segment dù đã batch phần đọc (xem fetchMaterialsOrThrow,
 *  resolveOrCreatePieces). Không phải fix chính - chỉ là biên độ dự phòng khi DB chậm bất
 *  thường; nếu timeout vẫn xảy ra thường xuyên, cần tối ưu round-trip tiếp chứ không tăng số
 *  này thêm. */
const QUOTA_TRANSACTION_TIMEOUT_MS = 15_000;

// ─── "Thay đổi so với bản đang dùng" của SKU mở lại để sửa (reopenDiff) ───────────────────────────
interface DiffEntry {
  branch: 'MANH' | 'DETAIL';
  group: string;
  item: string;
  unit: string | null;
  qty: number;
  pieceMaterialKind?: PieceMaterialKind | null;
}
interface QuotaLineLike {
  materialId?: string;
  materialCode?: string;
  materialName?: string;
  materialSpec?: string | null;
  materialUnit?: string;
  materialDetailKind?: string | null;
  withCushion?: boolean | null;
  qtyPerUnit?: number;
  qtyPerPiece?: number;
  cutLengthMm?: number;
  processSteps?: string[];
  pieceMaterialKind?: PieceMaterialKind | null;
}
interface QuotaPieceLike {
  pieceId?: string;
  name?: string;
  qtyPerUnit?: number;
  steel?: QuotaLineLike[];
  wire?: QuotaLineLike[];
  nail?: QuotaLineLike[];
  rivet?: QuotaLineLike[];
  plasticButton?: QuotaLineLike[];
  finishedComponent?: QuotaLineLike[];
  wood?: QuotaLineLike[];
  materialYields?: QuotaLineLike[];
}
const PIECE_MATERIAL_LISTS = [
  'wire',
  'nail',
  'rivet',
  'plasticButton',
  'finishedComponent',
  'wood',
] as const;

const QUOTA_BRANCH_LABEL: Record<QuotaBranch, string> = {
  manh: 'Định mức mảnh',
  detail: 'Định mức chi tiết',
};

/** Công đoạn theo thứ tự nghiệp vụ (thứ tự tick trong DB không ổn định - tránh báo đổi giả). */
const stepsText = (steps: string[] | undefined): string =>
  steps && steps.length
    ? sortProcessSteps(steps as ProcessStepValue[])
        .map((s) => processStepLabel(s))
        .join(' + ')
    : '';

/** "MÃ Tên vật tư" (+ quy cách nếu tên chưa có) - dòng đọc được cho bảng thay đổi. */
function materialText(l: QuotaLineLike): string {
  const base = `${l.materialCode ?? ''} ${l.materialName ?? ''}`.trim();
  const spec = l.materialSpec?.trim();
  return spec && !base.includes(spec) ? `${base} · ${spec}` : base;
}

/** Gom mọi dòng định mức (mảnh + chi tiết) của 1 phía thành map khoá -> dòng; cùng khoá thì cộng số lượng. */
function collectQuotaEntries(manhData: unknown, detailQuota: unknown): Map<string, DiffEntry> {
  const out = new Map<string, DiffEntry>();
  const put = (key: string, entry: DiffEntry) => {
    const cur = out.get(key);
    if (cur) cur.qty += entry.qty;
    else out.set(key, entry);
  };

  const pieces = (manhData as { pieces?: QuotaPieceLike[] } | null)?.pieces ?? [];
  for (const p of pieces) {
    const group = p.name ?? `Mảnh ${p.pieceId ?? ''}`.trim();
    const pk = `M|${p.pieceId}`;
    put(`${pk}|piece`, {
      branch: 'MANH',
      group,
      item: 'Số lượng mảnh trên 1 bộ',
      unit: 'mảnh',
      qty: Number(p.qtyPerUnit ?? 0),
    });
    for (const s of p.steel ?? []) {
      const steps = stepsText(s.processSteps) || 'Trơn';
      put(`${pk}|S|${s.materialId}|${s.cutLengthMm}|${steps}`, {
        branch: 'MANH',
        group,
        item: `${materialText(s)} · ${Number(s.cutLengthMm ?? 0).toLocaleString('vi-VN')} mm · ${steps}`,
        unit: s.materialUnit ?? null,
        qty: Number(s.qtyPerPiece ?? 0),
      });
    }
    for (const listName of PIECE_MATERIAL_LISTS) {
      for (const l of p[listName] ?? []) {
        const pieceMaterialKind = listName === 'wood' ? (l.pieceMaterialKind ?? null) : null;
        put(`${pk}|I|${listName}|${l.materialId}|${pieceMaterialKind ?? ''}`, {
          branch: 'MANH',
          group,
          item: materialText(l),
          unit: l.materialUnit ?? null,
          qty: Number(l.qtyPerPiece ?? 0),
          pieceMaterialKind,
        });
      }
    }
    for (const y of p.materialYields ?? []) {
      const steps = stepsText(y.processSteps);
      put(`${pk}|Y|${y.materialId}|${steps}`, {
        branch: 'MANH',
        group,
        item: steps ? `${materialText(y)} · ${steps}` : materialText(y),
        unit: y.materialUnit ?? null,
        qty: Number(y.qtyPerPiece ?? 0),
      });
    }
  }

  const detail = (detailQuota ?? {}) as {
    daySon?: QuotaLineLike[];
    vatTuPhuKien?: QuotaLineLike[];
    baoBiDongGoi?: QuotaLineLike[];
  };
  const putDetail = (lines: QuotaLineLike[] | undefined, defaultGroup: string) => {
    for (const l of lines ?? []) {
      const group = l.materialDetailKind === MaterialDetailKind.CUSHION ? 'Nệm' : defaultGroup;
      // Đổi "luôn dùng" <-> "chỉ khi có / không nệm" cũng là 1 thay đổi người duyệt phải thấy.
      const rule =
        typeof l.withCushion !== 'boolean'
          ? ''
          : l.withCushion
            ? ' · chỉ khi có nệm'
            : ' · chỉ khi không nệm';
      put(`D|${group}|${l.materialId}|${l.materialSpec ?? ''}${rule}`, {
        branch: 'DETAIL',
        group,
        item: `${materialText(l)}${rule}`,
        unit: l.materialUnit ?? null,
        qty: Number(l.qtyPerUnit ?? 0),
      });
    }
  };
  putDetail(detail.daySon, 'Sơn');
  putDetail(detail.vatTuPhuKien, 'Phụ kiện');
  putDetail(detail.baoBiDongGoi, 'Bao bì');
  return out;
}

/** So 2 phía: dòng thêm (oldQty null), dòng bỏ (newQty null), dòng đổi số lượng. MANH xếp trước DETAIL. */
function diffQuotaEntries(
  oldSide: Map<string, DiffEntry>,
  newSide: Map<string, DiffEntry>,
): ReopenDiffLineDto[] {
  const lines: ReopenDiffLineDto[] = [];
  const line = (e: DiffEntry, oldQty: number | null, newQty: number | null) => {
    const dto = new ReopenDiffLineDto({
      branch: e.branch,
      group: e.group,
      item: e.item,
      unit: e.unit,
      oldQty,
      newQty,
    });
    if (e.pieceMaterialKind) dto.pieceMaterialKind = e.pieceMaterialKind;
    return dto;
  };
  for (const [key, o] of oldSide) {
    const n = newSide.get(key);
    if (!n) lines.push(line(o, o.qty, null));
    else if (Math.abs(n.qty - o.qty) > 1e-9) lines.push(line(n, o.qty, n.qty));
  }
  for (const [key, n] of newSide) {
    if (!oldSide.has(key)) lines.push(line(n, null, n.qty));
  }
  return lines.sort((a, b) => (a.branch === b.branch ? 0 : a.branch === 'MANH' ? -1 : 1));
}

interface ReconstructedQuota {
  manhData: unknown;
  detailQuota: unknown;
  /** Đang sửa lại mã đã duyệt (xem SkusService.reopenForEdit / isReopened) - gán ở cuối reconstructQuotaBatch. */
  reopened?: boolean;
}

function groupBy<T>(items: T[], keyFn: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const key = keyFn(item);
    const arr = map.get(key);
    if (arr) arr.push(item);
    else map.set(key, [item]);
  }
  return map;
}

/**
 * SKU quota-approval pipeline (dịch ngược PlanFormService trong mock FE). Status rút gọn còn
 * 3 giá trị: IN_PROGRESS -> WAITING_BOSS_APPROVAL -> APPROVED (hoặc rewind về IN_PROGRESS qua
 * reject-boss). Mảnh và chi tiết là 2 NHÁNH ĐỘC LẬP tiến song song, không bắt buộc theo thứ
 * tự nào - tiến độ "KHSX đã chốt xong nhánh này chưa" nằm ở manhForwardedAt/detailForwardedAt
 * (set qua approveParts()/approveDetail()), không còn suy ra từ vị trí tuyến tính của status.
 * Khi CẢ HAI đã forwarded, status tự chuyển WAITING_BOSS_APPROVAL (xem advanceForwardedTrack).
 * Bước QLSX duyệt cục bộ (WAITING_QLSX_APPROVAL) đã bị loại khỏi pipeline từ trước - approveDetail()
 * chuyển thẳng KHSX -> Sếp (khi nhánh còn lại cũng đã xong). Quy tắc "từ chối chỉ xoá quyết định
 * duyệt, không xoá dữ liệu đã nhập" mirror đúng mock - xem plan file rippling-conjuring-cloud.md
 * mục "Sửa luôn 2 chỗ mock".
 *
 * Việc 2: `manhData`/`detailQuota` KHÔNG còn là nguồn sự thật - dữ liệu định mức thật nằm ở
 * Piece/SegmentSpec/BomRevision (+5 bảng dòng con) quan hệ thật, mỗi PlanForm sở hữu đúng 1
 * BomRevision (tạo lười ở lần ghi định mức đầu tiên, xem resolveDraftBomRevision). 2 cột
 * JSON trên PlanForm được TÁI DỰNG ở tầng đọc (reconstructQuotaBatch) từ dữ liệu quan hệ đó
 * để giữ đúng shape response cũ - cột JSON thật trên DB coi như đã chết, sẽ xoá ở migration
 * theo sau (xem plan). Sếp duyệt cuối (approve()) sẽ activate BomRevision DRAFT thành ACTIVE.
 */
@Injectable()
export class SkusService {
  private readonly logger = new Logger(SkusService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly bomRevisionsService: BomRevisionsService,
    private readonly cloudinaryService: CloudinaryService,
    private readonly notifications: NotificationsService,
    private readonly cls: ClsService<AppClsStore>,
  ) {}

  // ─── Notification (Phase 3a, mục 7.1 changelog 2026-09-25) ─────────────────────────────────
  // Best-effort NGOÀI transaction nghiệp vụ chính (giống notifyProductionManagers() bên
  // CuttingProposalsService) - KHÔNG dùng `tx` của updateManhQuota/updateDetailQuota/approve/
  // rejectByBoss dù các hàm đó có sẵn transaction: bắt lỗi rồi tiếp tục bên trong 1 interactive
  // transaction của Prisma không an toàn (transaction đã bị Postgres đánh dấu abort ở tầng kết
  // nối nếu 1 statement bên trong throw, catch ở tầng JS không cứu được) - xem changelog mục 14
  // (thảo luận tương tự cho cutting-proposals). Đánh đổi: 1 thông báo có thể lỡ tạo dù nghiệp vụ
  // chính đã ghi thành công (chấp nhận được, không phải dữ liệu tài chính/tồn kho).
  private async notifySku(
    type: NotificationType,
    planFormId: bigint,
    params: SkuNotificationParams,
    actorUserId?: string,
  ): Promise<void> {
    try {
      await this.notifications.emit(type, {
        entityId: planFormId.toString(),
        actorId: actorUserId,
        params: { ...params },
      });
    } catch (error) {
      this.logger.error(
        `Failed to create SKU notification (${type}, planForm ${planFormId}): ${(error as Error).message}`,
      );
    }
  }

  private async resolveSkuNotifications(
    planFormId: bigint,
    types: NotificationType[],
  ): Promise<void> {
    try {
      await this.notifications.resolve({
        entityType: 'SKU',
        entityId: planFormId.toString(),
        types,
      });
    } catch (error) {
      this.logger.error(
        `Failed to resolve SKU notifications (${types.join(',')}, planForm ${planFormId}): ${(error as Error).message}`,
      );
    }
  }

  /** `SkuNotificationParams` chung cho mọi type - đọc factoryCode/productName từ include sẵn có
   *  (PLAN_FORM_INCLUDE.mfgProduct), không cần query thêm. */
  private skuParams(pf: PlanFormWithRefs, extra?: { reason?: string }): SkuNotificationParams {
    return {
      factoryCode: pf.mfgProduct.factoryCode,
      productName: pf.mfgProduct.name,
      hasSalesOrder: pf.salesOrderId != null,
      ...extra,
    };
  }

  /** Ghi 1 bước vào lịch sử duyệt SKU (xem sku-history.ts). Gọi SAU KHI thao tác chính đã ghi xong;
   *  best-effort - lỗi ghi lịch sử chỉ log, không làm hỏng thao tác của người dùng. */
  private async recordHistory(
    planFormId: bigint | string,
    event: SkuHistoryEvent,
    note?: string | null,
  ): Promise<void> {
    await auditEvent(this.prisma, this.cls, this.logger, {
      action: AuditAction.CREATE,
      tableName: SKU_HISTORY_TABLE,
      recordId: planFormId,
      newValue: { event, note: note?.trim() || null },
    });
  }

  /** Lịch sử duyệt của 1 SKU, cũ trước (đúng thứ tự timeline FE), kèm tên người thực hiện. */
  async getHistory(id: string): Promise<SkuHistoryEntryDto[]> {
    const pf = await this.findOneOrThrow(id);
    const rows = await this.prisma.auditLog.findMany({
      where: { tableName: SKU_HISTORY_TABLE, recordId: pf.id.toString() },
      orderBy: { createdAt: 'asc' },
      take: 500,
    });
    const userIds = [...new Set(rows.map((r) => r.userId).filter((u): u is string => !!u))];
    const users = userIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, firstName: true, lastName: true, username: true },
        })
      : [];
    const nameOf = new Map(
      users.map((u) => [u.id, `${u.lastName} ${u.firstName}`.trim() || u.username]),
    );
    return rows.map((r) => {
      const value = (r.newValue ?? {}) as { event?: unknown; note?: unknown };
      return {
        id: r.id,
        event: typeof value.event === 'string' ? value.event : 'unknown',
        note: typeof value.note === 'string' ? value.note : null,
        actorId: r.userId,
        actorName: r.userId ? (nameOf.get(r.userId) ?? 'Không rõ') : 'Hệ thống',
        at: r.createdAt.toISOString(),
      };
    });
  }

  async create(dto: CreateSkuDto, actorUserId: string): Promise<SkuResponseDto> {
    // BM1 19/11: KHÔNG còn xoá dto.imageUrl khi tạo lỗi - URL do client gửi, có thể là file của người khác (kể cả
    // file vừa tải lên chưa kịp lưu, chưa bản ghi nào trỏ tới). Ảnh mồ côi vô hại hơn mất chứng từ.
    return this.createPlanForm(dto, actorUserId);
  }

  private async createPlanForm(dto: CreateSkuDto, actorUserId: string): Promise<SkuResponseDto> {
    const mfgProductBigId = parseBigIntId(dto.mfgProductId);
    const product = await this.prisma.mfgProduct.findUnique({ where: { id: mfgProductBigId } });
    if (!product) {
      throw new NotFoundException(`Không tìm thấy sản phẩm ${dto.mfgProductId}`);
    }

    // SKU độc lập với Sales Order: salesOrderId chỉ được gắn khi FE thật sự truyền lên (không
    // còn tự động mượn Sales Order đầu tiên trong hệ thống như trước - xem SKUReviewPage cũ).
    // Chỉ khi có salesOrderId mới cần PI (Production Invoice) đi kèm.
    let salesOrderBigId: bigint | undefined;
    let productionInvoiceId: bigint | undefined;
    let customerName = dto.customerName?.trim() || undefined;
    if (dto.salesOrderId) {
      salesOrderBigId = parseBigIntId(dto.salesOrderId);
      const salesOrder = await this.prisma.salesOrder.findUnique({
        where: { id: salesOrderBigId },
        include: { customer: true },
      });
      if (!salesOrder) {
        throw new NotFoundException(`Không tìm thấy đơn hàng ${dto.salesOrderId}`);
      }
      customerName = customerName ?? salesOrder.customer.name;
      productionInvoiceId = await this.resolveProductionInvoice(
        salesOrderBigId,
        mfgProductBigId,
        dto.salesOrderItemId,
      );
    }

    const created = await this.prisma.planForm.create({
      data: {
        salesOrderId: salesOrderBigId,
        mfgProductId: mfgProductBigId,
        productionInvoiceId,
        customerName,
        imageUrl: dto.imageUrl,
        note: dto.note,
        createdById: actorUserId,
      },
      include: PLAN_FORM_INCLUDE,
    });
    await this.recordHistory(created.id, 'sku.created', created.mfgProduct.factoryCode);
    // origin='PRODUCTION_CONFIRM' (tạo nội bộ khi Sếp duyệt PI item, ẩn khỏi mọi màn KHSX - xem
    // doc comment PlanForm.origin) KHÔNG đi qua nhánh này (createPlanForm() không set origin) nên
    // guard dưới đây hiện không bao giờ đúng - giữ lại phòng thủ nếu sau này có API khác tái dùng
    // createPlanForm() cho luồng đó, tránh báo Spec về 1 SKU họ không hề thấy trên màn hình.
    if (created.origin !== 'PRODUCTION_CONFIRM') {
      const params = this.skuParams(created);
      await this.notifySku('SKU_NEEDS_MANH_QUOTA', created.id, params, actorUserId);
      await this.notifySku('SKU_NEEDS_DETAIL_QUOTA', created.id, params, actorUserId);
    }
    return this.toResponseDtoWithQuota(created);
  }

  async findAll(query: PaginationQueryDto): Promise<Paginated<SkuResponseDto>> {
    const result = await paginate(
      {
        findMany: (args) =>
          this.prisma.planForm.findMany({
            ...args,
            include: PLAN_FORM_INCLUDE,
          }),
        count: (args) => this.prisma.planForm.count(args),
      },
      query,
      undefined,
      sortOrderBy(query, ['id', 'createdAt', 'updatedAt'], { id: query.sortOrder }),
    );
    const quotas = await this.reconstructQuotaBatch(result.data);
    return {
      data: result.data.map((pf) => this.toResponseDto(pf, quotas.get(pf.id.toString())!)),
      meta: result.meta,
    };
  }

  async findOne(id: string): Promise<SkuResponseDto> {
    const pf = await this.findOneOrThrow(id);
    const quota = (await this.reconstructQuotaBatch([pf])).get(pf.id.toString())!;
    const dto = this.toResponseDto(pf, quota);
    // Bảng "thay đổi so với bản đang dùng" chỉ ở chi tiết (không thêm vào danh sách - tốn thêm truy vấn mỗi SKU).
    dto.reopenDiff = quota.reopened ? await this.buildReopenDiff(pf, quota) : null;
    return dto;
  }

  /**
   * So bản ACTIVE (đang dùng) với bản DRAFT (bản sửa) của SKU đang mở lại để sửa. Dùng lại reconstructQuotaBatch để dựng 2 phía
   * (cùng 1 bộ đọc với màn định mức) rồi so theo khoá dòng: đổi thuộc tính khác số lượng = bỏ dòng cũ + thêm dòng mới.
   * `draftQuota` đã dựng sẵn thì truyền vào để khỏi đọc lại.
   */
  private async buildReopenDiff(
    pf: PlanFormWithRefs,
    draftQuota?: ReconstructedQuota,
  ): Promise<ReopenDiffDto> {
    const [draft, active] = await Promise.all([
      this.prisma.bomRevision.findFirst({
        where: { sourcePlanFormId: pf.id, status: BomRevisionStatus.DRAFT },
        select: { id: true },
      }),
      this.prisma.bomRevision.findFirst({
        where: { mfgProductId: pf.mfgProductId, status: BomRevisionStatus.ACTIVE },
        select: { id: true },
      }),
    ]);
    if (!draft || !active) {
      return new ReopenDiffDto({
        activeRevisionId: active?.id.toString() ?? null,
        draftRevisionId: draft?.id.toString() ?? null,
        lines: [],
      });
    }
    const pfKey = pf.id.toString();
    const newQuota = draftQuota ?? (await this.reconstructQuotaBatch([pf])).get(pfKey)!;
    const oldQuota = (await this.reconstructQuotaBatch([pf], new Map([[pfKey, active]]))).get(
      pfKey,
    )!;
    return new ReopenDiffDto({
      activeRevisionId: active.id.toString(),
      draftRevisionId: draft.id.toString(),
      lines: diffQuotaEntries(
        collectQuotaEntries(oldQuota.manhData, oldQuota.detailQuota),
        collectQuotaEntries(newQuota.manhData, newQuota.detailQuota),
      ),
    });
  }

  /**
   * Phần A – Đợt 1 (YC9): ghi kích thước thùng / số thùng-bộ / load cont nhập tay của SKU (MfgProduct) và tính + LƯU SẴN
   * boxVolumeM3, loadContFormula, loadCont (mapper chỉ đọc cột, không đọc SystemConfig). undefined = giữ, null = xoá. KHÔNG chặn
   * theo trạng thái PlanForm/BOM - thùng không thuộc BOM nên trigger khoá BOM không đụng tới.
   */
  async updateContainerLoad(
    id: string,
    dto: UpdateContainerLoadDto,
    actorUserId: string,
  ): Promise<ContainerLoadDto> {
    const pf = await this.findOneOrThrow(id);
    const cur = pf.mfgProduct;
    const merged = {
      boxLengthCm:
        dto.boxLengthCm === undefined ? (cur.boxLengthCm?.toNumber() ?? null) : dto.boxLengthCm,
      boxWidthCm:
        dto.boxWidthCm === undefined ? (cur.boxWidthCm?.toNumber() ?? null) : dto.boxWidthCm,
      boxHeightCm:
        dto.boxHeightCm === undefined ? (cur.boxHeightCm?.toNumber() ?? null) : dto.boxHeightCm,
      boxesPerSet: dto.boxesPerSet ?? cur.boxesPerSet,
      loadContManual: dto.loadContManual === undefined ? cur.loadContManual : dto.loadContManual,
    };
    const config = await this.prisma.systemConfig.findUniqueOrThrow({ where: { id: 1 } });
    const calc = computeContainerLoad(merged, config.containerVolumeM3.toNumber());

    // Lịch sử sửa: MfgProduct nằm trong AUDITED_MODELS của audit extension Prisma (src/prisma/extensions/
    // audit-log.extension.ts) - lệnh update dưới TỰ ghi AuditLog cũ/mới; không gọi auditEvent tay (sẽ thành 2 dòng).
    const updated = await this.prisma.mfgProduct.update({
      where: { id: pf.mfgProductId },
      data: {
        ...merged,
        boxVolumeM3: calc.boxVolumeM3,
        loadContFormula: calc.loadContFormula,
        loadCont: calc.loadCont,
        containerLoadUpdatedAt: new Date(),
        containerLoadUpdatedById: actorUserId,
      },
    });
    // Hợp đồng với FE (src/types/containerLoad.ts): route trả đúng khối ContainerLoad, không trả cả SKU.
    return toContainerLoadDto(updated);
  }

  /**
   * Sửa tên/mã SKU + khách hàng - chỉ cho phép khi PlanForm còn IN_PROGRESS (chưa forward sang
   * Sếp duyệt, chưa APPROVED) - status khác thì coi như dữ liệu đã "chốt", không cho mutate.
   * `customerName` là field riêng trên PlanForm (an toàn, không dùng chung). `factoryCode`/`name`
   * lại nằm trên MfgProduct - bảng DÙNG CHUNG (SalesOrderItem/ProductionInvoiceItem/
   * ProductionOrder/ProductVariant/PlanForm khác đều tham chiếu qua mfgProductId, không copy tên),
   * nên đổi tên chỉ được phép khi sản phẩm này CHƯA bị bất kỳ bản ghi nào khác dùng - nếu không,
   * đổi tên sẽ "lộ" ra ở PO/PI/đơn hàng khác đang thực thi cùng sản phẩm.
   */
  async update(id: string, dto: UpdateSkuDto): Promise<SkuResponseDto> {
    const pf = await this.findOneOrThrow(id);
    if (pf.status !== PlanFormStatus.IN_PROGRESS) {
      throw new ConflictException(
        `Phiếu kế hoạch ${pf.id} đang ở trạng thái ${pf.status} - chỉ có thể sửa khi đang làm định mức (chưa gửi Sếp duyệt)`,
      );
    }

    const wantsNameChange = dto.factoryCode !== undefined || dto.name !== undefined;
    if (wantsNameChange) {
      await this.assertMfgProductNotSharedElsewhere(pf);
      await this.prisma.mfgProduct.update({
        where: { id: pf.mfgProductId },
        data: { factoryCode: dto.factoryCode, name: dto.name },
      });
    }

    const updated = await this.prisma.planForm.update({
      where: { id: pf.id },
      data: { customerName: dto.customerName },
      include: PLAN_FORM_INCLUDE,
    });
    await this.recordHistory(updated.id, 'sku.updated', updated.mfgProduct.factoryCode);
    return this.toResponseDtoWithQuota(updated);
  }

  /** Chặn đổi tên/mã MfgProduct khi sản phẩm đã bị dùng ở nơi khác ngoài chính PlanForm này -
   *  xem ghi chú ở update(). Không tính Piece/Part (tên riêng của mảnh, không phụ thuộc tên
   *  MfgProduct) - chỉ tính các bảng mà đổi tên sẽ làm lộ ra chỗ khác đang thực thi. */
  private async assertMfgProductNotSharedElsewhere(pf: PlanFormWithRefs): Promise<void> {
    const [
      otherPlanForms,
      salesOrderItems,
      productionInvoiceItems,
      productionOrders,
      otherBomRevisions,
      productVariants,
    ] = await Promise.all([
      this.prisma.planForm.count({ where: { mfgProductId: pf.mfgProductId, id: { not: pf.id } } }),
      this.prisma.salesOrderItem.count({ where: { mfgProductId: pf.mfgProductId } }),
      this.prisma.productionInvoiceItem.count({ where: { mfgProductId: pf.mfgProductId } }),
      this.prisma.productionOrder.count({ where: { mfgProductId: pf.mfgProductId } }),
      this.prisma.bomRevision.count({
        where: { mfgProductId: pf.mfgProductId, sourcePlanFormId: { not: pf.id } },
      }),
      this.prisma.productVariant.count({ where: { mfgProductId: pf.mfgProductId } }),
    ]);
    const totalOther =
      otherPlanForms +
      salesOrderItems +
      productionInvoiceItems +
      productionOrders +
      otherBomRevisions +
      productVariants;
    if (totalOther > 0) {
      throw new ConflictException(
        `Không thể sửa tên/mã SKU vì sản phẩm này đang được dùng chung bởi dữ liệu khác (SKU/đơn hàng/PI/lệnh sản xuất khác) - đổi tên sẽ ảnh hưởng tới các nơi đó. Vẫn có thể sửa khách hàng.`,
      );
    }
  }

  /** Xoá SKU (dọn dẹp quản trị, vd tạo nhầm) - hard delete, mirror deletePlanForms() trong mock. */
  async remove(id: string): Promise<void> {
    const pf = await this.findOneOrThrow(id);
    try {
      // 20/11/2026: kiểm tham chiếu trong transaction trước khi xoá (mẫu "xoá dữ liệu đang được dùng").
      // PlanForm không thuộc SOFT_DELETE_MODELS nên dùng tx.planForm.* an toàn.
      await this.prisma.$transaction(async (tx) => {
        const inspections = await tx.materialInspectionRequest.count({
          where: { planFormId: pf.id },
        });
        if (inspections > 0) {
          throw new ConflictException(
            `SKU "${pf.mfgProduct.factoryCode}" còn ${inspections} lệnh kiểm tra vật tư - không xoá được`,
          );
        }
        await tx.planFormManhReview.deleteMany({ where: { planFormId: pf.id } });
        await tx.planFormDetailReview.deleteMany({ where: { planFormId: pf.id } });
        await tx.planForm.delete({ where: { id: pf.id } });
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2003') {
        throw new ConflictException('SKU đang được dùng ở chứng từ khác - không xoá được');
      }
      throw e;
    }
    if (pf.imageUrl) await this.cloudinaryService.deleteByUrl(pf.imageUrl);
  }

  // ─── Manh quota (mảnh - Sắt/Dây/Đinh/Tán rút/Nút nhựa, 1 lần nhập/duyệt duy nhất) ───────────

  async updateManhQuota(
    id: string,
    dto: UpdateQuotaDto,
    actorUserId?: string,
    actorRoles: string[] = [],
  ): Promise<SkuResponseDto> {
    // 20/11/2026: chặn mảnh rỗng ngay đầu hàm - trước khi resolveDraftBomRevision kịp tạo bản nháp mồ côi.
    const pieces = dto.pieces;
    if (!pieces?.length) throw new BadRequestException('Cần ít nhất 1 mảnh');
    const pf = await this.findOneOrThrow(id);
    const revision = await this.resolveDraftBomRevision(pf, actorRoles);
    // Chỉ cần snapshot "trước" khi Admin ghi đè (đường DRAFT bình thường không audit) - tránh
    // round-trip reconstructQuotaBatch thừa cho mọi lần nhập quota bình thường.
    const beforeManhData = revision.isAdminOverride
      ? (await this.toResponseDtoWithQuota(pf)).manhData
      : undefined;
    const enteredAt = new Date();
    // Ảnh (Dây, xem PieceMaterialItem.photoUrl) bị "mồ côi" khi 1 dòng đổi/mất ảnh trong lần
    // full-replace này - dọn best-effort SAU KHI transaction đã commit (xem cuối hàm), không
    // được để lỗi Cloudinary chặn việc ghi định mức chính.
    let orphanedPhotoUrls: string[] = [];
    let overrideRevisionId: bigint | undefined;

    const updated = await this.prisma.$transaction(
      async (tx) => {
        await this.assertNotWaitingBoss(tx, pf, actorRoles);
        // L7 16/11: Admin ghi đè không sửa thẳng bản ACTIVE nữa - ghi lên 1 bản sao mới rồi kích hoạt (cuối transaction),
        // lệnh đang chạy giữ bản cũ. Xem BomRevisionsService.forkForAdminOverride.
        const targetRevisionId = revision.isAdminOverride
          ? (overrideRevisionId = await this.bomRevisionsService.forkForAdminOverride(
              tx,
              revision.id,
              pf.id,
            ))
          : revision.id;
        await this.assertWireLinesAreTicked(tx, targetRevisionId, pieces, dto.wireOptions);
        // Vải sofa (12/12/2026): nhớ vải đang khai ở mảnh gỗ TRƯỚC khi ghi đè, để gỡ tick màu không còn dòng nào dùng.
        const prevWoodFabric = await loadWoodFabricIds(tx, targetRevisionId);
        ({ orphanedPhotoUrls } = await this.replacePieces(
          tx,
          targetRevisionId,
          pf.mfgProductId,
          pieces,
        ));
        // Tick loại dây Sales được chọn (field bỏ trống = giữ nguyên, [] = xoá hết tick).
        if (dto.wireOptions) {
          await this.replaceBomOptions(
            tx,
            targetRevisionId,
            pf.mfgProductId,
            BomOptionKind.WIRE,
            dto.wireOptions,
          );
        }
        await this.syncWoodFabricOptions(tx, targetRevisionId, pf.mfgProductId, prevWoodFabric);

        // Nộp thật thành công - nháp tạm lưu (nếu có) đã lỗi thời, xoá luôn để GET không còn
        // hiện banner "khôi phục nháp" bằng dữ liệu cũ hơn những gì vừa nộp. Không xoá thì nháp
        // mồ côi nằm lại vĩnh viễn trong DB VÀ có thể "sống lại" đè lên dữ liệu mới hơn ở lần mở
        // trang sau (draftSavedAt > entryAt cũ) - xem comment ở updateManhQuota ban đầu, lỗi
        // thật phát hiện 2026-10-16.
        const clearManhDraft = {
          manhDraft: Prisma.JsonNull,
          manhDraftSavedAt: null,
          manhDraftSavedBy: null,
        };

        if (revision.isAdminOverride) {
          // SKU vẫn APPROVED - không có vòng duyệt nào để "nộp lại" cho KHSX, nên không đụng
          // PlanFormManhReview/forward/status (khác hẳn nhánh DRAFT bên dưới). CỐ Ý không gọi
          // tx.planForm.update() (xem test "Không đụng PlanForm/review") - update() đi qua
          // extension audit-log, sẽ tự ghi 1 bản ghi AuditLog TRÙNG với writeAdminOverrideAudit()
          // gọi tay bên dưới. Dùng $executeRaw xoá thẳng 2 cột nháp - không qua extension, không
          // tạo audit log thừa, vẫn giữ đúng tinh thần "không đụng workflow" của nhánh này.
          await tx.$executeRawUnsafe(
            `UPDATE "plan_forms" SET "manhDraft" = NULL, "manhDraftSavedAt" = NULL, "manhDraftSavedBy" = NULL WHERE id = $1`,
            pf.id,
          );
          await this.bomRevisionsService.activateForAdminOverride(tx, targetRevisionId);
          return tx.planForm.findUniqueOrThrow({
            where: { id: pf.id },
            include: PLAN_FORM_INCLUDE,
          });
        }

        // Nhập lại (kể cả sau khi bị từ chối) coi như đã sửa xong - xoá quyết định duyệt cũ
        // (status/reason/reviewedAt về null), giữ enteredBy/enteredAt mới.
        await tx.planFormManhReview.upsert({
          where: { planFormId_group: { planFormId: pf.id, group: ManhGroup.SAT } },
          create: { planFormId: pf.id, group: ManhGroup.SAT, enteredBy: dto.enteredBy, enteredAt },
          update: {
            enteredBy: dto.enteredBy,
            enteredAt,
            status: null,
            reason: null,
            reviewedAt: null,
          },
        });
        // Nhập lại sau khi nhánh mảnh đã forward (KHSX đã "chốt xong") coi như bung lại - KHSX
        // phải duyệt + forward lại nhánh này. Nếu cả 2 nhánh đã từng forward xong (status đang
        // WAITING_BOSS_APPROVAL), lùi về IN_PROGRESS - không để Sếp duyệt nhầm dữ liệu cũ.
        return tx.planForm.update({
          where: { id: pf.id },
          data: {
            manhForwardedAt: null,
            ...clearManhDraft,
            ...(pf.status === PlanFormStatus.WAITING_BOSS_APPROVAL
              ? { status: PlanFormStatus.IN_PROGRESS }
              : {}),
          },
          include: PLAN_FORM_INCLUDE,
        });
      },
      { timeout: QUOTA_TRANSACTION_TIMEOUT_MS },
    );
    // Ảnh còn được dòng của bản định mức khác dùng thì KHÔNG xoá - ghi đè sao chép nguyên bản cũ (RETIRED, lệnh đang chạy
    // vẫn đọc) nên ảnh "mất" khỏi bản mới vẫn là ảnh của bản cũ.
    const stillUsed = orphanedPhotoUrls.length
      ? new Set(
          (
            await this.prisma.pieceMaterialItem.findMany({
              where: { photoUrl: { in: orphanedPhotoUrls } },
              select: { photoUrl: true },
            })
          ).map((r) => r.photoUrl),
        )
      : new Set<string | null>();
    await Promise.all(
      orphanedPhotoUrls
        .filter((url) => !stillUsed.has(url))
        .map((url) => this.cloudinaryService.deleteByUrl(url)),
    );
    if (revision.isAdminOverride) {
      await this.writeAdminOverrideAudit(pf.id, 'manh', beforeManhData, dto, {
        from: revision.id,
        to: overrideRevisionId,
      });
      await this.recordHistory(pf.id, 'sku.admin_override', 'Định mức mảnh');
      // Admin sửa thẳng cũng là "đã có định mức": đóng việc chờ Spec (SKU mới / bị trả lại), như nhánh nộp thường.
      await this.resolveSkuNotifications(pf.id, [
        'SKU_NEEDS_MANH_QUOTA',
        'SKU_MANH_QUOTA_REJECTED',
      ]);
    } else {
      await this.recordHistory(pf.id, 'sku.manh_submitted', `${pieces.length} mảnh`);
      // Nộp (kể cả nộp lại) đóng cả 2 việc chờ Spec: "SKU mới cần nhập" (lần đầu) và "bị KHSX trả
      // lại" (nộp lại sau reject) - cả 2 resolve() đều an toàn gọi thừa (idempotent, không match
      // thì không làm gì). Rồi báo KHSX vào review.
      await this.resolveSkuNotifications(pf.id, [
        'SKU_NEEDS_MANH_QUOTA',
        'SKU_MANH_QUOTA_REJECTED',
      ]);
      await this.notifySku('SKU_MANH_QUOTA_SUBMITTED', pf.id, this.skuParams(updated), actorUserId);
    }
    return this.toResponseDtoWithQuota(updated);
  }

  async reviewManhQuota(
    id: string,
    dto: ReviewQuotaDto,
    actorUserId?: string,
  ): Promise<SkuResponseDto> {
    const pf = await this.findOneOrThrow(id);
    // L5 16/11: chỉ duyệt/từ chối nhánh khi SKU còn đang làm - SKU đã gửi Sếp/đã duyệt không bị đổi quyết định nhánh nữa.
    this.assertStatus(pf, PlanFormStatus.IN_PROGRESS);
    const bigId = parseBigIntId(id);
    await this.prisma.planFormManhReview.upsert({
      where: { planFormId_group: { planFormId: bigId, group: ManhGroup.SAT } },
      create: {
        planFormId: bigId,
        group: ManhGroup.SAT,
        status: dto.status,
        reason: dto.reason,
        reviewedAt: new Date(),
      },
      update: { status: dto.status, reason: dto.reason, reviewedAt: new Date() },
    });
    await this.recordHistory(
      bigId,
      dto.status === ReviewDecision.REJECTED
        ? 'sku.parts_section_rejected'
        : 'sku.parts_section_approved',
      dto.reason ? `Định mức mảnh — ${dto.reason}` : 'Định mức mảnh',
    );
    // KHSX vừa ra quyết định (duyệt HAY từ chối đều tính) - việc "cần review" đã xong.
    await this.resolveSkuNotifications(bigId, ['SKU_MANH_QUOTA_SUBMITTED']);
    if (dto.status === ReviewDecision.REJECTED) {
      await this.notifySku(
        'SKU_MANH_QUOTA_REJECTED',
        bigId,
        this.skuParams(pf, { reason: dto.reason }),
        actorUserId,
      );
    }
    return this.findOne(id);
  }

  /** KHSX xác nhận mảnh đã duyệt xong (nhánh độc lập với chi tiết - xem advanceForwardedTrack). */
  async approveParts(id: string, actorUserId?: string): Promise<SkuResponseDto> {
    const pf = await this.findOneOrThrow(id);
    // L5 16/11: SKU đã gửi Sếp / đã duyệt mà gọi lại thì trước đây bị kéo ngược về "Chờ Sếp duyệt".
    this.assertStatus(pf, PlanFormStatus.IN_PROGRESS);
    this.assertAllApproved(pf.manhReviews, MANH_GROUPS, 'mảnh');
    return this.advanceForwardedTrack(pf, 'manh', actorUserId);
  }

  // ─── Detail quota (chi tiết - Sơn/Phụ kiện/Bao bì, 1 lần nhập/duyệt duy nhất) ───────────────

  async updateDetailQuota(
    id: string,
    dto: UpdateQuotaDto,
    actorUserId?: string,
    actorRoles: string[] = [],
  ): Promise<SkuResponseDto> {
    const pf = await this.findOneOrThrow(id);
    const revision = await this.resolveDraftBomRevision(pf, actorRoles);
    const beforeDetailQuota = revision.isAdminOverride
      ? (await this.toResponseDtoWithQuota(pf)).detailQuota
      : undefined;
    const enteredAt = new Date();
    let overrideRevisionId: bigint | undefined;

    const updated = await this.prisma.$transaction(
      async (tx) => {
        if (!dto.detailLines) {
          throw new BadRequestException('detail-quota yêu cầu field "detailLines"');
        }
        await this.assertNotWaitingBoss(tx, pf, actorRoles);
        // L7 16/11: cùng cách với updateManhQuota - ghi đè lên bản sao mới, lệnh đang chạy giữ bản cũ.
        const targetRevisionId = revision.isAdminOverride
          ? (overrideRevisionId = await this.bomRevisionsService.forkForAdminOverride(
              tx,
              revision.id,
              pf.id,
            ))
          : revision.id;
        const linesOf = (g: DetailLineGroup): QuotaMaterialLineDto[] =>
          dto
            .detailLines!.filter((l) => l.group === g)
            .map((l) => ({
              materialId: l.materialId,
              qtyPerUnit: l.qtyPerUnit,
              spec: l.spec,
              withCushion: l.withCushion,
            }));

        // Sơn/Phụ kiện/Bao bì đều dùng chung 1 nhóm vật tư hệ thống ("Vật tư khác", OTHER) -
        // Sơn tách qua stage=SON, Phụ kiện/Bao bì tách qua AccessoryItemKind (xem
        // replaceAccessoryItems). Material.detailKind (gán ở Admin > Vật tư, xem
        // MaterialsService.resolveDetailKind) khoá cứng 1 material vào ĐÚNG 1 trong 3 mục đích
        // này - assertMaterialDetailKind ở replaceConsumableLines/replaceAccessoryItems chặn
        // material sai phân loại, nên cũng tự động chặn luôn trường hợp 1 material vừa được
        // gửi làm Phụ kiện vừa làm Bao bì trong cùng 1 lần nhập (không cần check riêng nữa).
        const otherGroupId = await this.resolveSystemGroupId(tx, MATERIAL_GROUP_SYSTEM_KEYS.OTHER);
        // Vải sofa (12/12/2026): màu vải khai ở mảnh gỗ (Định mức mảnh) luôn nằm trong danh sách tick - màn này không hiện / không
        // gửi chúng (xem reconstructQuotaBatch), nên gộp lại để lưu danh sách vải nệm không gỡ mất màu vải sofa.
        const woodFabric = await loadWoodFabricIds(tx, targetRevisionId);
        const cushionOptions = dto.cushionOptions
          ? [...new Set([...dto.cushionOptions, ...woodFabric])]
          : undefined;
        await this.assertCushionLinesAreTicked(
          tx,
          targetRevisionId,
          linesOf('VAT_TU_PHU_KIEN'),
          cushionOptions,
        );
        await this.assertPackagingCushionRules(
          tx,
          targetRevisionId,
          linesOf('BAO_BI_DONG_GOI'),
          cushionOptions,
        );
        await this.replaceConsumableLines(
          tx,
          targetRevisionId,
          MfgStage.SON,
          linesOf('DAY_SON'),
          otherGroupId,
          MaterialDetailKind.PAINT,
          'Sơn',
        );
        await this.replaceAccessoryItems(
          tx,
          targetRevisionId,
          otherGroupId,
          AccessoryItemKind.ACCESSORY,
          // Nệm vẫn là phụ kiện: dòng nệm (tick tự thêm) nằm ở nhóm Phụ kiện nên chấp nhận cả 2 phân loại.
          [MaterialDetailKind.ACCESSORY, MaterialDetailKind.CUSHION],
          'Phụ kiện',
          linesOf('VAT_TU_PHU_KIEN'),
        );
        await this.replaceAccessoryItems(
          tx,
          targetRevisionId,
          otherGroupId,
          AccessoryItemKind.PACKAGING,
          MaterialDetailKind.PACKAGING,
          'Bao bì',
          linesOf('BAO_BI_DONG_GOI'),
        );
        // Tick loại nệm Sales được chọn (field bỏ trống = giữ nguyên, [] = xoá hết tick).
        if (cushionOptions) {
          await this.replaceBomOptions(
            tx,
            targetRevisionId,
            pf.mfgProductId,
            BomOptionKind.CUSHION,
            cushionOptions,
          );
        }

        // Cùng lý do với updateManhQuota - nộp thật thành công thì nháp tạm lưu đã lỗi thời, xoá
        // luôn (không xoá sẽ mồ côi vĩnh viễn + có thể "sống lại" đè dữ liệu mới hơn sau này).
        const clearDetailDraft = {
          detailDraft: Prisma.JsonNull,
          detailDraftSavedAt: null,
          detailDraftSavedBy: null,
        };

        if (revision.isAdminOverride) {
          // SKU vẫn APPROVED - không có vòng duyệt nào để "nộp lại" cho KHSX, nên không đụng
          // PlanFormDetailReview/forward/status (khác hẳn nhánh DRAFT bên dưới). Dùng $executeRaw
          // để xoá nháp mà không gọi planForm.update() (tránh audit-log extension tự ghi trùng
          // với writeAdminOverrideAudit() - xem comment đầy đủ ở updateManhQuota).
          await tx.$executeRawUnsafe(
            `UPDATE "plan_forms" SET "detailDraft" = NULL, "detailDraftSavedAt" = NULL, "detailDraftSavedBy" = NULL WHERE id = $1`,
            pf.id,
          );
          await this.bomRevisionsService.activateForAdminOverride(tx, targetRevisionId);
          return tx.planForm.findUniqueOrThrow({
            where: { id: pf.id },
            include: PLAN_FORM_INCLUDE,
          });
        }

        // Nhập lại (kể cả sau khi bị từ chối) coi như đã sửa xong - xoá quyết định duyệt cũ
        // (status/reason/reviewedAt về null), giữ enteredBy/enteredAt mới.
        await tx.planFormDetailReview.upsert({
          where: { planFormId_group: { planFormId: pf.id, group: DetailGroup.DAY_SON } },
          create: {
            planFormId: pf.id,
            group: DetailGroup.DAY_SON,
            enteredBy: dto.enteredBy,
            enteredAt,
          },
          update: {
            enteredBy: dto.enteredBy,
            enteredAt,
            status: null,
            reason: null,
            reviewedAt: null,
          },
        });
        // Cùng lý do với updateManhQuota - nhập lại sau khi nhánh chi tiết đã forward thì bung
        // lại, và lùi status về IN_PROGRESS nếu cả 2 nhánh đã từng forward xong.
        return tx.planForm.update({
          where: { id: pf.id },
          data: {
            detailForwardedAt: null,
            ...clearDetailDraft,
            ...(pf.status === PlanFormStatus.WAITING_BOSS_APPROVAL
              ? { status: PlanFormStatus.IN_PROGRESS }
              : {}),
          },
          include: PLAN_FORM_INCLUDE,
        });
      },
      { timeout: QUOTA_TRANSACTION_TIMEOUT_MS },
    );
    if (revision.isAdminOverride) {
      await this.writeAdminOverrideAudit(pf.id, 'detail', beforeDetailQuota, dto, {
        from: revision.id,
        to: overrideRevisionId,
      });
      await this.recordHistory(pf.id, 'sku.admin_override', 'Định mức chi tiết');
      await this.resolveSkuNotifications(pf.id, [
        'SKU_NEEDS_DETAIL_QUOTA',
        'SKU_DETAIL_QUOTA_REJECTED',
      ]);
    } else {
      await this.recordHistory(
        pf.id,
        'sku.detail_submitted',
        `${dto.detailLines?.length ?? 0} vật tư (Sơn/Phụ kiện/Bao bì)`,
      );
      await this.resolveSkuNotifications(pf.id, [
        'SKU_NEEDS_DETAIL_QUOTA',
        'SKU_DETAIL_QUOTA_REJECTED',
      ]);
      await this.notifySku(
        'SKU_DETAIL_QUOTA_SUBMITTED',
        pf.id,
        this.skuParams(updated),
        actorUserId,
      );
    }
    return this.toResponseDtoWithQuota(updated);
  }

  // ─── Nháp tạm lưu (CHƯA gửi phê duyệt) ───────────────────────────────────────────────────
  // Ghi thẳng 1 cột JSON trên PlanForm, KHÔNG qua $transaction/replacePieces/BomRevision như
  // updateManhQuota/updateDetailQuota ở trên - đây chỉ là chỗ giữ tạm form đang nhập dở (có
  // thể nửa vời) để khôi phục khi đổi máy/mất mạng/sập nguồn, không phải dữ liệu BOM thật, nên
  // không cần transaction/validate nặng. Dọn khi nộp thật thành công (xem 2 hàm trên) hoặc khi
  // FE tự gọi xoá (người dùng bấm "Bỏ bản nháp").

  async saveManhDraft(id: string, dto: SaveQuotaDraftDto): Promise<SkuResponseDto> {
    await this.findOneOrThrow(id);
    const updated = await this.prisma.planForm.update({
      where: { id: parseBigIntId(id) },
      data: {
        manhDraft: dto.data as Prisma.InputJsonValue,
        manhDraftSavedAt: new Date(),
        manhDraftSavedBy: dto.savedBy,
      },
      include: PLAN_FORM_INCLUDE,
    });
    return this.toResponseDtoWithQuota(updated);
  }

  async clearManhDraft(id: string): Promise<SkuResponseDto> {
    await this.findOneOrThrow(id);
    const updated = await this.prisma.planForm.update({
      where: { id: parseBigIntId(id) },
      data: { manhDraft: Prisma.JsonNull, manhDraftSavedAt: null, manhDraftSavedBy: null },
      include: PLAN_FORM_INCLUDE,
    });
    return this.toResponseDtoWithQuota(updated);
  }

  async saveDetailDraft(id: string, dto: SaveQuotaDraftDto): Promise<SkuResponseDto> {
    await this.findOneOrThrow(id);
    const updated = await this.prisma.planForm.update({
      where: { id: parseBigIntId(id) },
      data: {
        detailDraft: dto.data as Prisma.InputJsonValue,
        detailDraftSavedAt: new Date(),
        detailDraftSavedBy: dto.savedBy,
      },
      include: PLAN_FORM_INCLUDE,
    });
    return this.toResponseDtoWithQuota(updated);
  }

  async clearDetailDraft(id: string): Promise<SkuResponseDto> {
    await this.findOneOrThrow(id);
    const updated = await this.prisma.planForm.update({
      where: { id: parseBigIntId(id) },
      data: { detailDraft: Prisma.JsonNull, detailDraftSavedAt: null, detailDraftSavedBy: null },
      include: PLAN_FORM_INCLUDE,
    });
    return this.toResponseDtoWithQuota(updated);
  }

  async reviewDetailQuota(
    id: string,
    dto: ReviewQuotaDto,
    actorUserId?: string,
  ): Promise<SkuResponseDto> {
    const pf = await this.findOneOrThrow(id);
    this.assertStatus(pf, PlanFormStatus.IN_PROGRESS);
    const bigId = parseBigIntId(id);
    await this.prisma.planFormDetailReview.upsert({
      where: { planFormId_group: { planFormId: bigId, group: DetailGroup.DAY_SON } },
      create: {
        planFormId: bigId,
        group: DetailGroup.DAY_SON,
        status: dto.status,
        reason: dto.reason,
        reviewedAt: new Date(),
      },
      update: { status: dto.status, reason: dto.reason, reviewedAt: new Date() },
    });
    await this.recordHistory(
      bigId,
      dto.status === ReviewDecision.REJECTED
        ? 'sku.detail_section_rejected'
        : 'sku.detail_section_approved',
      dto.reason ? `Định mức chi tiết — ${dto.reason}` : 'Định mức chi tiết',
    );
    await this.resolveSkuNotifications(bigId, ['SKU_DETAIL_QUOTA_SUBMITTED']);
    if (dto.status === ReviewDecision.REJECTED) {
      await this.notifySku(
        'SKU_DETAIL_QUOTA_REJECTED',
        bigId,
        this.skuParams(pf, { reason: dto.reason }),
        actorUserId,
      );
    }
    return this.findOne(id);
  }

  /** KHSX xác nhận chi tiết đã duyệt xong (nhánh độc lập với mảnh - xem advanceForwardedTrack).
   *  KHÔNG còn đòi hỏi mảnh phải xong trước - 2 nhánh tiến song song, ai xong trước forward
   *  trước; khi cả 2 đã forwarded, advanceForwardedTrack tự chuyển thẳng sang Sếp duyệt (bước
   *  QLSX duyệt cục bộ đã bị loại khỏi pipeline từ trước). */
  async approveDetail(id: string, actorUserId?: string): Promise<SkuResponseDto> {
    const pf = await this.findOneOrThrow(id);
    this.assertStatus(pf, PlanFormStatus.IN_PROGRESS);
    this.assertAllApproved(pf.detailReviews, DETAIL_GROUPS, 'chi tiết');
    return this.advanceForwardedTrack(pf, 'detail', actorUserId);
  }

  /**
   * Set đúng 1 mốc forwarded (manh/detail) của nhánh vừa được KHSX xác nhận xong; nếu SAU đó cả
   * 2 mốc đều khác null (nhánh còn lại đã forward từ trước) thì chuyển thẳng
   * WAITING_BOSS_APPROVAL trong cùng 1 lệnh ghi - không cần biết nhánh nào forward trước. Báo Sếp
   * (SKU_SENT_TO_BOSS) ĐÚNG 1 LẦN, khi bothForwarded chuyển từ false -> true trong lệnh ghi này
   * (không báo lại nếu 1 nhánh đã forward từ trước và nhánh kia forward lần 2 - không xảy ra
   * trong thực tế vì forward lại đòi hỏi nộp+duyệt lại từ đầu, nhưng viết rõ điều kiện cho chắc).
   */
  private async advanceForwardedTrack(
    pf: PlanFormWithRefs,
    track: 'manh' | 'detail',
    actorUserId?: string,
  ): Promise<SkuResponseDto> {
    const now = new Date();
    // L5 16/11: ghi mốc của nhánh này có điều kiện "còn IN_PROGRESS" (cũng khoá dòng tới hết transaction), rồi đọc LẠI cả 2
    // mốc mới nhất. Trước đây tính "đủ 2 nhánh" theo bản đọc từ trước: xác nhận mảnh và chi tiết cùng lúc thì cả 2 đều
    // thấy nhánh kia trống -> SKU kẹt IN_PROGRESS dù đã xong cả 2; gọi trên SKU đã duyệt thì bị kéo về chờ Sếp.
    const { updated, justCompleted } = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.planForm.updateMany({
        where: { id: pf.id, status: PlanFormStatus.IN_PROGRESS },
        data: track === 'manh' ? { manhForwardedAt: now } : { detailForwardedAt: now },
      });
      if (count === 0) {
        throw new ConflictException(
          `Phiếu kế hoạch ${pf.id} đã được xử lý bởi 1 yêu cầu khác (không còn ở trạng thái đang làm) - tải lại trang`,
        );
      }
      const fresh = await tx.planForm.findUniqueOrThrow({
        where: { id: pf.id },
        select: { manhForwardedAt: true, detailForwardedAt: true },
      });
      const both = fresh.manhForwardedAt != null && fresh.detailForwardedAt != null;
      // Việc 6 (gói màn Sếp): đủ 2 nhánh = gửi Giám đốc -> bắt buộc có số bộ / cont. Ném trong transaction nên mốc nhánh
      // vừa ghi cũng bị huỷ (SKU vẫn đang làm định mức). Nhánh xác nhận trước (chưa đủ 2 nhánh) không bị chặn.
      if (both) await this.assertContainerLoadReady(tx, pf);
      return {
        justCompleted: both,
        updated: both
          ? await tx.planForm.update({
              where: { id: pf.id },
              data: { status: PlanFormStatus.WAITING_BOSS_APPROVAL },
              include: PLAN_FORM_INCLUDE,
            })
          : await tx.planForm.findUniqueOrThrow({
              where: { id: pf.id },
              include: PLAN_FORM_INCLUDE,
            }),
      };
    });
    await this.recordHistory(
      pf.id,
      track === 'manh' ? 'sku.parts_approved' : 'sku.detail_approved',
    );
    if (justCompleted) {
      await this.recordHistory(pf.id, 'sku.sent_for_boss_approval');
      // 05/12 (E02): KHSX duyệt lại xong 2 nhánh = đã xử lý việc "Sếp từ chối" -> đóng tin cũ.
      await this.resolveSkuNotifications(pf.id, ['SKU_REJECTED_BY_BOSS']);
      await this.notifySku('SKU_SENT_TO_BOSS', pf.id, this.skuParams(updated), actorUserId);
    }
    return this.toResponseDtoWithQuota(updated);
  }

  /**
   * Việc 6 (AC-6.1, 6.10-6.13): SKU phải có số bộ / cont >= 1 trước khi gửi Giám đốc. Đọc MfgProduct + thể tích cont hiện hành
   * TRONG transaction, tính lại bằng computeContainerLoad; số tính lại >= 1 mà khác số lưu thì ghi lại (vd Admin nhập thể tích
   * cont sau khi KHSX nhập kích thước). Không đạt thì 400 theo ca. Chỉ gọi từ advanceForwardedTrack (nơi duy nhất đặt
   * WAITING_BOSS_APPROVAL); duyệt của Giám đốc và lệnh SX không gọi hàm này.
   */
  private async assertContainerLoadReady(tx: PrismaTx, pf: PlanFormWithRefs): Promise<void> {
    const code = pf.mfgProduct.factoryCode;
    const mp = await tx.mfgProduct.findUniqueOrThrow({ where: { id: pf.mfgProductId } });
    // Nhập tay có giá trị (kể cả 0 do làm tròn 0,4) mà < 1: báo riêng, không rơi sang công thức.
    if (mp.loadContManual != null && mp.loadContManual < 1) {
      throw new BadRequestException(`SKU ${code}: Load cont nhập tay phải từ 1 trở lên.`);
    }
    const config = await tx.systemConfig.findUniqueOrThrow({ where: { id: 1 } });
    const containerVolumeM3 = config.containerVolumeM3.toNumber();
    const calc = computeContainerLoad(
      {
        boxLengthCm: mp.boxLengthCm?.toNumber() ?? null,
        boxWidthCm: mp.boxWidthCm?.toNumber() ?? null,
        boxHeightCm: mp.boxHeightCm?.toNumber() ?? null,
        boxesPerSet: mp.boxesPerSet,
        loadContManual: mp.loadContManual,
      },
      containerVolumeM3,
    );
    if (calc.loadCont == null || calc.loadCont < 1) {
      const hasAllDims = calc.boxVolumeM3 != null;
      if (!hasAllDims) {
        throw new BadRequestException(
          `SKU ${code} chưa có số bộ / cont. Nhập "Load cont nhập tay" hoặc đủ dài, rộng, cao thùng ở mục Thùng & load cont rồi bấm xác nhận lại.`,
        );
      }
      if (!(containerVolumeM3 > 0)) {
        throw new BadRequestException(
          `SKU ${code} chưa tính được số bộ / cont vì phần mềm chưa có thể tích cont - nhờ Admin nhập thể tích cont ở Cấu hình hệ thống, hoặc nhập "Load cont nhập tay".`,
        );
      }
      throw new BadRequestException(
        `SKU ${code}: thùng × số thùng / bộ lớn hơn 1 cont nên số bộ / cont ra 0 - kiểm lại kích thước thùng hoặc nhập "Load cont nhập tay".`,
      );
    }
    if (calc.loadCont !== mp.loadCont || calc.loadContFormula !== mp.loadContFormula) {
      await tx.mfgProduct.update({
        where: { id: mp.id },
        data: { loadContFormula: calc.loadContFormula, loadCont: calc.loadCont },
      });
    }
  }

  // ─── Sếp (Boss) ─────────────────────────────────────────────────────────────

  /**
   * Duyệt cuối - nếu PlanForm sở hữu 1 BomRevision DRAFT (đã nhập định mức), activate nó (bản
   * ACTIVE trước đó của cùng SKU tự chuyển RETIRED, xem BomRevisionsService.activateInTransaction).
   * Toàn bộ chạy trong 1 transaction - trước đây activate() và update status là 2 write rời
   * nhau, crash giữa chừng để lại BomRevision đã ACTIVE nhưng PlanForm vẫn kẹt ở
   * WAITING_BOSS_APPROVAL, không cách nào tự phục hồi. Update status dùng updateMany + đếm
   * count thay vì update() trực tiếp: WHERE guard đúng status hiện tại ngay trong câu lệnh ghi,
   * không phải đọc-rồi-ghi (assertStatus ở trên chỉ fail-fast cho request rõ ràng sai trạng
   * thái, không đủ chặn 2 request cùng đọc thấy WAITING_BOSS_APPROVAL rồi cùng ghi APPROVED khi
   * PlanForm không có BomRevision DRAFT nào để tận dụng lock của activateInTransaction).
   *
   * idempotencyKey lưu vào bossApproveIdempotencyKey khi commit thành công - client mất kết nối
   * ngay sau khi server đã commit, retry cùng key sẽ được trả lại đúng response cũ (short-circuit
   * dưới) thay vì 409 do status không còn WAITING_BOSS_APPROVAL nữa. Trùng key với 1 PlanForm
   * KHÁC là lỗi client thật (unique constraint), không phải replay hợp lệ - để nguyên cho
   * AllExceptionsFilter map P2002 thành 409, không cần bắt riêng ở đây.
   */
  async approve(id: string, idempotencyKey: string, actorUserId?: string): Promise<SkuResponseDto> {
    const pf = await this.findOneOrThrow(id);

    if (pf.bossApproveIdempotencyKey === idempotencyKey) {
      return this.toResponseDtoWithQuota(pf);
    }
    this.assertStatus(pf, PlanFormStatus.WAITING_BOSS_APPROVAL);

    const updated = await this.prisma.$transaction(async (tx) => {
      const draft = await tx.bomRevision.findFirst({
        where: { sourcePlanFormId: pf.id, status: BomRevisionStatus.DRAFT },
      });
      if (draft) {
        await this.bomRevisionsService.activateInTransaction(tx, draft.id.toString());
      }

      const { count } = await tx.planForm.updateMany({
        where: { id: pf.id, status: PlanFormStatus.WAITING_BOSS_APPROVAL },
        data: {
          status: PlanFormStatus.APPROVED,
          bossApproveIdempotencyKey: idempotencyKey,
          bossRejectReason: null,
        },
      });
      if (count === 0) {
        throw new ConflictException(
          `Phiếu kế hoạch ${pf.id} đã được xử lý bởi 1 yêu cầu khác trong lúc chờ duyệt - không ghi đè`,
        );
      }

      return tx.planForm.findUniqueOrThrow({ where: { id: pf.id }, include: PLAN_FORM_INCLUDE });
    });

    await this.recordHistory(pf.id, 'sku.boss_approved');
    // 05/12 (E02): thêm SKU_REJECTED_BY_BOSS (tin RESULT/WARNING, phải truyền types tường minh).
    await this.resolveSkuNotifications(pf.id, ['SKU_SENT_TO_BOSS', 'SKU_REJECTED_BY_BOSS']);
    await this.notifySku('SKU_APPROVED', pf.id, this.skuParams(updated), actorUserId);
    return this.toResponseDtoWithQuota(updated);
  }

  async rejectByBoss(id: string, reason?: string, actorUserId?: string): Promise<SkuResponseDto> {
    const pf = await this.findOneOrThrow(id);
    this.assertStatus(pf, PlanFormStatus.WAITING_BOSS_APPROVAL);
    return this.rewindToDetailReview(pf, reason, actorUserId);
  }

  /**
   * Rewind về IN_PROGRESS, xoá SẠCH quyết định duyệt lẫn 2 mốc forwarded (không đụng dữ liệu
   * định mức đã nhập - BomRevision DRAFT vẫn giữ nguyên nội dung) - KHSX phải duyệt + forward lại
   * CẢ 2 nhánh nhưng account chuyên trách không phải nhập lại gì, mirror đúng
   * rejectToDetailReview() trong mock. `reason` (nếu Sếp có nhập) lưu vào
   * PlanForm.bossRejectReason - khác lý do KHSX từ chối từng nhánh (ManhReview/DetailReview.reason,
   * đã bị xoá ở trên) nên phải giữ riêng ở tầng PlanForm.
   */
  private async rewindToDetailReview(
    pf: PlanFormWithRefs,
    reason?: string,
    actorUserId?: string,
  ): Promise<SkuResponseDto> {
    const updated = await this.prisma.$transaction(async (tx) => {
      // L5 16/11: chỉ rewind khi VẪN chờ Sếp duyệt - Sếp duyệt chạy cùng lúc đã kích hoạt định mức thì từ chối này 409,
      // không đè SKU về IN_PROGRESS sau khi revision đã ACTIVE.
      const { count } = await tx.planForm.updateMany({
        where: { id: pf.id, status: PlanFormStatus.WAITING_BOSS_APPROVAL },
        data: {
          status: PlanFormStatus.IN_PROGRESS,
          manhForwardedAt: null,
          detailForwardedAt: null,
          bossRejectReason: reason ?? null,
        },
      });
      if (count === 0) {
        throw new ConflictException(
          `Phiếu kế hoạch ${pf.id} đã được xử lý bởi 1 yêu cầu khác trong lúc Sếp từ chối - không ghi đè`,
        );
      }
      // Việc 7 (AC-7.7): lịch sử "Giám đốc đã từ chối" ghi CÙNG transaction - ghi lỗi thì cả lần từ chối bị huỷ.
      const rejectedById = actorUserId ?? this.cls.get('userId');
      if (!rejectedById) {
        throw new InternalServerErrorException(
          `Không xác định được người từ chối SKU ${pf.mfgProduct.factoryCode} - đăng nhập lại rồi thử lại`,
        );
      }
      await recordBossRejection(tx, {
        kind: 'SKU',
        planFormId: pf.id,
        mfgProductId: pf.mfgProductId,
        skus: [
          {
            skuCode: pf.mfgProduct.factoryCode,
            skuName: pf.mfgProduct.name,
            quantity: null,
            poCode: pf.salesOrder?.orderCode ?? null,
            customerName: pf.customerName ?? pf.salesOrder?.customer?.name ?? null,
          },
        ],
        reason,
        rejectedById,
      });
      // 05/12 (E01): KHÔNG xoá review (xoá làm số đỏ Spec +1 và số đỏ KHSX = 0). Chỉ đặt lại quyết định
      // về null (KHSX duyệt lại cả 2 nhánh); giữ enteredBy/enteredAt vì số liệu định mức không mất.
      await tx.planFormManhReview.updateMany({
        where: { planFormId: pf.id },
        data: { status: null, reason: null, reviewedAt: null },
      });
      await tx.planFormDetailReview.updateMany({
        where: { planFormId: pf.id },
        data: { status: null, reason: null, reviewedAt: null },
      });
      return tx.planForm.findUniqueOrThrow({ where: { id: pf.id }, include: PLAN_FORM_INCLUDE });
    });
    await this.recordHistory(pf.id, 'sku.boss_rejected', reason);
    await this.resolveSkuNotifications(pf.id, ['SKU_SENT_TO_BOSS']);
    await this.notifySku(
      'SKU_REJECTED_BY_BOSS',
      pf.id,
      this.skuParams(updated, { reason }),
      actorUserId,
    );
    return this.toResponseDtoWithQuota(updated);
  }

  // ─── Mở lại SKU đã duyệt để sửa, duyệt lại từ đầu (15/12/2026) ──────────────────────────

  /**
   * Quản lý giao người nhập định mức (tài khoản định mức) thêm màu / sửa định mức mã ĐÃ DUYỆT. Trước đây chỉ Admin ghi đè được (không
   * qua duyệt). Nay tài khoản định mức tự "Mở lại để sửa" 1 nhánh (mảnh hoặc chi tiết), sửa, rồi KHSX + Sếp duyệt lại:
   * - Lần mở đầu (SKU đang APPROVED): sao bản ACTIVE sang 1 bản DRAFT mới (forkForAdminOverride - bản cũ VẪN ACTIVE tới khi
   *   Sếp duyệt), SKU về IN_PROGRESS. Mọi nơi dùng định mức (lệnh SX, mua hàng, cắt sắt, bán hàng) đọc bản ACTIVE theo sản
   *   phẩm nên vẫn chạy số cũ suốt lúc sửa. Sếp duyệt -> approve() kích hoạt bản DRAFT, bản cũ RETIRED (lệnh đang ghim giữ
   *   số cũ, QLSX "Nạp lại định mức" nếu muốn số mới) - đúng đường SKU mới.
   * - Nhánh được mở: quyết định duyệt -> REJECTED (lý do REOPEN_REASON) + bỏ mốc forward. Đây đúng là trạng thái màn định
   *   mức đã cho sửa + nộp lại (như bị KHSX trả về), nên FE không cần luồng nhập mới. Nhánh kia giữ APPROVED + forward -
   *   không phải duyệt lại thứ không đổi; KHSX duyệt + xác nhận lại nhánh vừa sửa là đủ 2 nhánh -> gửi Sếp.
   * - Đang sửa lại rồi (bản DRAFT sao ra còn đó) mà muốn mở nốt nhánh kia: chỉ đổi review nhánh đó, không sao thêm bản.
   */
  async reopenForEdit(id: string, track: 'manh' | 'detail'): Promise<SkuResponseDto> {
    const pf = await this.findOneOrThrow(id);
    const label = track === 'manh' ? 'Định mức mảnh' : 'Định mức chi tiết';
    if (pf.origin === 'PRODUCTION_CONFIRM') {
      throw new BadRequestException('SKU tự tạo khi duyệt lệnh không mở lại được - mở lại SKU gốc');
    }
    const reviews = track === 'manh' ? pf.manhReviews : pf.detailReviews;
    if (!this.isAllApproved(reviews, track === 'manh' ? MANH_GROUPS : DETAIL_GROUPS)) {
      throw new ConflictException(
        `${label} của SKU ${pf.mfgProduct.factoryCode} chưa ở trạng thái đã duyệt - sửa thẳng ở màn định mức, không cần mở lại`,
      );
    }
    const wasApproved = pf.status === PlanFormStatus.APPROVED;
    if (!wasApproved && !(await this.isReopened(pf))) {
      throw new ConflictException(
        `SKU ${pf.mfgProduct.factoryCode} chưa duyệt xong lần nào - nhờ KHSX từ chối nhánh cần sửa thay vì mở lại`,
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      // Guard đúng trạng thái vừa đọc ngay trong câu ghi (2 lần mở cùng lúc / Sếp duyệt cùng lúc -> 1 bên 409).
      const { count } = await tx.planForm.updateMany({
        where: { id: pf.id, status: pf.status },
        data: {
          status: PlanFormStatus.IN_PROGRESS,
          ...(track === 'manh' ? { manhForwardedAt: null } : { detailForwardedAt: null }),
        },
      });
      if (count === 0) {
        throw new ConflictException(
          `SKU ${pf.mfgProduct.factoryCode} vừa được 1 thao tác khác đổi trạng thái - tải lại trang rồi thử lại`,
        );
      }
      if (wasApproved) {
        const own = await tx.bomRevision.findFirst({ where: { sourcePlanFormId: pf.id } });
        if (!own || own.status !== BomRevisionStatus.ACTIVE) {
          throw new ConflictException(
            `SKU ${pf.mfgProduct.factoryCode} đã duyệt nhưng bản định mức của nó không còn là bản đang dùng (${own?.status ?? 'không có'}) - không mở lại được, nhờ IT kiểm tra`,
          );
        }
        await this.bomRevisionsService.forkForAdminOverride(tx, own.id, pf.id);
      }
      const decision = {
        status: ReviewDecision.REJECTED,
        reason: REOPEN_REASON,
        reviewedAt: new Date(),
      };
      if (track === 'manh') {
        await tx.planFormManhReview.updateMany({ where: { planFormId: pf.id }, data: decision });
      } else {
        await tx.planFormDetailReview.updateMany({ where: { planFormId: pf.id }, data: decision });
      }
      return tx.planForm.findUniqueOrThrow({ where: { id: pf.id }, include: PLAN_FORM_INCLUDE });
    });
    await this.recordHistory(pf.id, 'sku.reopened', label);
    // Sếp đang có việc "duyệt SKU" của mã này (mở lại lúc đang chờ Sếp) thì việc đó không còn.
    if (!wasApproved) await this.resolveSkuNotifications(pf.id, ['SKU_SENT_TO_BOSS']);
    return this.toResponseDtoWithQuota(updated);
  }

  /**
   * "Huỷ sửa lại": bỏ bản DRAFT sao ra lúc mở lại, SKU về APPROVED với đúng định mức đang dùng (bản ACTIVE chưa từng bị
   * đụng). Cả 2 nhánh về APPROVED + có mốc forward. Gọi được lúc đang sửa hoặc đang chờ Sếp duyệt bản sửa.
   *
   * Quản lý chốt 21/12/2026 (câu 7): tài khoản định mức sắt / chi tiết chỉ huỷ được bản sửa của PHẦN MÌNH; phần kia còn bản sửa thì
   * giữ nguyên, SKU vẫn ở trạng thái đang sửa lại (cancelReopenBranch). Admin (hoặc người giữ cả 2 vai) huỷ cả SKU.
   */
  async cancelReopen(
    id: string,
    actorUserId: string,
    actorRoles: string[],
  ): Promise<SkuResponseDto> {
    const pf = await this.findOneOrThrow(id);
    if (pf.status === PlanFormStatus.APPROVED || !(await this.isReopened(pf))) {
      throw new ConflictException(
        `SKU ${pf.mfgProduct.factoryCode} không ở trạng thái đang sửa lại mã đã duyệt - không có gì để huỷ`,
      );
    }
    const isAdmin = actorRoles.includes(DEFAULT_ROLES.ADMIN);
    const mine: QuotaBranch[] = isAdmin
      ? ['manh', 'detail']
      : [
          ...(actorRoles.includes(BUSINESS_ROLES.SPEC_STEEL_STAFF) ? (['manh'] as const) : []),
          ...(actorRoles.includes(BUSINESS_ROLES.SPEC_ACCESSORY_PACKAGING_STAFF)
            ? (['detail'] as const)
            : []),
        ];
    if (mine.length < 2) {
      const own = mine[0];
      if (!own) throw new ForbiddenException('Chỉ người nhập định mức hoặc Admin huỷ được bản sửa');
      const other: QuotaBranch = own === 'manh' ? 'detail' : 'manh';
      const changed = await this.changedReopenBranches(pf);
      if (!changed.has(own)) {
        throw new ConflictException(
          `${QUOTA_BRANCH_LABEL[own]} của SKU ${pf.mfgProduct.factoryCode} không có bản sửa để huỷ - ${QUOTA_BRANCH_LABEL[other].toLowerCase()} do người khác mở, người đó hoặc Admin mới huỷ được`,
        );
      }
      if (changed.has(other)) return this.cancelReopenBranch(pf, own, other, actorUserId);
    }
    // Quyết định người nhận tin "đã rút bản sửa" TRƯỚC khi bỏ bản nháp (bản nháp còn mới so được nhánh nào bị sửa).
    const notice = await this.reopenCancelNotice(pf);
    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      // Ghi trạng thái TRƯỚC (khoá dòng) - Sếp duyệt bản sửa cùng lúc thì 1 trong 2 bên 409.
      const { count } = await tx.planForm.updateMany({
        where: { id: pf.id, status: pf.status },
        data: {
          status: PlanFormStatus.APPROVED,
          manhForwardedAt: pf.manhForwardedAt ?? now,
          detailForwardedAt: pf.detailForwardedAt ?? now,
          manhDraft: Prisma.JsonNull,
          manhDraftSavedAt: null,
          manhDraftSavedBy: null,
          detailDraft: Prisma.JsonNull,
          detailDraftSavedAt: null,
          detailDraftSavedBy: null,
        },
      });
      if (count === 0) {
        throw new ConflictException(
          `SKU ${pf.mfgProduct.factoryCode} vừa được 1 thao tác khác đổi trạng thái - tải lại trang rồi thử lại`,
        );
      }
      await this.bomRevisionsService.discardReopenDraft(tx, pf.id, pf.mfgProductId);
      const approved = { status: ReviewDecision.APPROVED, reason: null, reviewedAt: now };
      await tx.planFormManhReview.updateMany({ where: { planFormId: pf.id }, data: approved });
      await tx.planFormDetailReview.updateMany({ where: { planFormId: pf.id }, data: approved });
      return tx.planForm.findUniqueOrThrow({ where: { id: pf.id }, include: PLAN_FORM_INCLUDE });
    });
    await this.recordHistory(pf.id, 'sku.reopen_cancelled');
    await this.resolveSkuNotifications(pf.id, [
      'SKU_MANH_QUOTA_SUBMITTED',
      'SKU_DETAIL_QUOTA_SUBMITTED',
      'SKU_SENT_TO_BOSS',
      'SKU_REJECTED_BY_BOSS',
    ]);
    if (notice) {
      await this.notifySku(
        'SKU_REOPEN_CANCELLED',
        pf.id,
        { ...this.skuParams(pf), ...notice },
        actorUserId,
      );
    }
    return this.toResponseDtoWithQuota(updated);
  }

  /**
   * Nhánh nào của SKU đang sửa lại CÒN bản sửa: nhánh chưa được KHSX duyệt lại (vừa mở, đã nộp, bị trả về), hoặc đã duyệt mà nội dung
   * khác bản đang dùng (dòng định mức, danh sách màu Sales được chọn).
   */
  private async changedReopenBranches(pf: PlanFormWithRefs): Promise<Set<QuotaBranch>> {
    const out = new Set<QuotaBranch>();
    if (!this.isAllApproved(pf.manhReviews, MANH_GROUPS)) out.add('manh');
    if (!this.isAllApproved(pf.detailReviews, DETAIL_GROUPS)) out.add('detail');
    if (out.size === 2) return out;
    const diff = await this.buildReopenDiff(pf);
    for (const l of diff.lines) out.add(l.branch === 'MANH' ? 'manh' : 'detail');
    if (out.size === 2 || !diff.activeRevisionId || !diff.draftRevisionId) return out;
    const [activeId, draftId] = [BigInt(diff.activeRevisionId), BigInt(diff.draftRevisionId)];
    const [options, woodOld, woodNew] = await Promise.all([
      this.prisma.bomOption.findMany({
        where: { bomRevisionId: { in: [activeId, draftId] } },
        select: { bomRevisionId: true, kind: true, materialId: true },
      }),
      loadWoodFabricIds(this.prisma, activeId),
      loadWoodFabricIds(this.prisma, draftId),
    ]);
    // Vải sofa nằm chung tick CUSHION nhưng do Định mức mảnh quyết (syncWoodFabricOptions) - không tính là chi tiết bị sửa.
    const keysOf = (rev: bigint, kind: BomOptionKind) =>
      options
        .filter((o) => o.bomRevisionId === rev && o.kind === kind)
        .map((o) => o.materialId.toString())
        .filter((m) => kind === BomOptionKind.WIRE || (!woodOld.has(m) && !woodNew.has(m)))
        .sort()
        .join(',');
    if (keysOf(activeId, BomOptionKind.WIRE) !== keysOf(draftId, BomOptionKind.WIRE)) {
      out.add('manh');
    }
    if (keysOf(activeId, BomOptionKind.CUSHION) !== keysOf(draftId, BomOptionKind.CUSHION)) {
      out.add('detail');
    }
    return out;
  }

  /**
   * Huỷ bản sửa của riêng nhánh `own`, nhánh `other` còn bản sửa nên giữ: dòng nhánh này trong bản nháp trở về như bản đang dùng, review
   * về đã duyệt + có mốc xác nhận. Đang chờ Sếp thì vẫn chờ (Sếp duyệt phần còn lại); đang sửa mà nhánh kia đã được KHSX xác nhận xong
   * thì đủ 2 nhánh -> gửi Sếp luôn, không để SKU kẹt "đang làm" mà không còn ai có việc.
   */
  private async cancelReopenBranch(
    pf: PlanFormWithRefs,
    own: QuotaBranch,
    other: QuotaBranch,
    actorUserId: string,
  ): Promise<SkuResponseDto> {
    const now = new Date();
    const submitted = (own === 'manh' ? pf.manhReviews : pf.detailReviews).some(
      (r) => r.status == null,
    );
    const { updated, sentToBoss } = await this.prisma.$transaction(
      async (tx) => {
        const { count } = await tx.planForm.updateMany({
          where: { id: pf.id, status: pf.status },
          data:
            own === 'manh'
              ? {
                  manhForwardedAt: pf.manhForwardedAt ?? now,
                  manhDraft: Prisma.JsonNull,
                  manhDraftSavedAt: null,
                  manhDraftSavedBy: null,
                }
              : {
                  detailForwardedAt: pf.detailForwardedAt ?? now,
                  detailDraft: Prisma.JsonNull,
                  detailDraftSavedAt: null,
                  detailDraftSavedBy: null,
                },
        });
        if (count === 0) {
          throw new ConflictException(
            `SKU ${pf.mfgProduct.factoryCode} vừa được 1 thao tác khác đổi trạng thái - tải lại trang rồi thử lại`,
          );
        }
        // Vải sofa đang khai ở mảnh gỗ của bản nháp TRƯỚC khi trả lại - để gỡ tick màu chỉ có ở bản sửa.
        const draftBefore = await tx.bomRevision.findFirst({
          where: { sourcePlanFormId: pf.id, status: BomRevisionStatus.DRAFT },
          select: { id: true },
        });
        const draftWood = draftBefore
          ? await loadWoodFabricIds(tx, draftBefore.id)
          : new Set<string>();
        const { draftId, activeId } = await this.bomRevisionsService.restoreBranchFromActive(
          tx,
          pf.id,
          pf.mfgProductId,
          own,
        );
        // Vải sofa khai ở mảnh gỗ phải luôn có trong tick CUSHION của bản nháp, và chỉ những màu còn khai.
        await this.syncWoodFabricOptions(
          tx,
          draftId,
          pf.mfgProductId,
          own === 'manh' ? draftWood : await loadWoodFabricIds(tx, activeId),
        );
        const approved = { status: ReviewDecision.APPROVED, reason: null, reviewedAt: now };
        if (own === 'manh') {
          await tx.planFormManhReview.updateMany({ where: { planFormId: pf.id }, data: approved });
        } else {
          await tx.planFormDetailReview.updateMany({
            where: { planFormId: pf.id },
            data: approved,
          });
        }
        const fresh = await tx.planForm.findUniqueOrThrow({
          where: { id: pf.id },
          include: PLAN_FORM_INCLUDE,
        });
        const both = fresh.manhForwardedAt != null && fresh.detailForwardedAt != null;
        if (fresh.status !== PlanFormStatus.IN_PROGRESS || !both) {
          return { updated: fresh, sentToBoss: false };
        }
        await this.assertContainerLoadReady(tx, pf);
        return {
          sentToBoss: true,
          updated: await tx.planForm.update({
            where: { id: pf.id },
            data: { status: PlanFormStatus.WAITING_BOSS_APPROVAL },
            include: PLAN_FORM_INCLUDE,
          }),
        };
      },
      { timeout: QUOTA_TRANSACTION_TIMEOUT_MS },
    );
    await this.recordHistory(pf.id, 'sku.reopen_cancelled', QUOTA_BRANCH_LABEL[own]);
    await this.resolveSkuNotifications(
      pf.id,
      own === 'manh'
        ? ['SKU_MANH_QUOTA_SUBMITTED', 'SKU_MANH_QUOTA_REJECTED']
        : ['SKU_DETAIL_QUOTA_SUBMITTED', 'SKU_DETAIL_QUOTA_REJECTED'],
    );
    if (sentToBoss) {
      await this.recordHistory(pf.id, 'sku.sent_for_boss_approval');
      await this.resolveSkuNotifications(pf.id, ['SKU_REJECTED_BY_BOSS']);
      await this.notifySku('SKU_SENT_TO_BOSS', pf.id, this.skuParams(updated), actorUserId);
    }
    // Đang chờ Sếp: Giám đốc + KHSX biết bản sửa bớt 1 phần. Đang sửa mà nhánh này đã nộp: chỉ KHSX (việc duyệt nhánh biến mất).
    const wasWaitingBoss = pf.status === PlanFormStatus.WAITING_BOSS_APPROVAL;
    if (wasWaitingBoss || submitted) {
      await this.notifySku(
        'SKU_REOPEN_CANCELLED',
        pf.id,
        {
          ...this.skuParams(pf),
          trackLabel: QUOTA_BRANCH_LABEL[own],
          otherTrackLabel: QUOTA_BRANCH_LABEL[other],
          ...(wasWaitingBoss ? {} : { skipBoss: true }),
        },
        actorUserId,
      );
    }
    return this.toResponseDtoWithQuota(updated);
  }

  /**
   * Ai cần biết bản sửa bị rút (việc duyệt của họ tự biến mất):
   * - Đang chờ Sếp (WAITING_BOSS_APPROVAL): Giám đốc + KHSX.
   * - Đang sửa (IN_PROGRESS) mà có nhánh đã nộp cho KHSX duyệt (review chưa có quyết định): chỉ KHSX.
   * - Chưa gửi ai: không báo (null).
   * `trackLabel` = nhánh bị sửa; chờ Sếp thì suy từ bảng thay đổi (cả 2 nhánh / không suy được -> "Định mức").
   */
  private async reopenCancelNotice(
    pf: PlanFormWithRefs,
  ): Promise<Pick<SkuNotificationParams, 'trackLabel' | 'skipBoss'> | null> {
    const manhSent = pf.manhReviews.some((r) => r.status == null);
    const detailSent = pf.detailReviews.some((r) => r.status == null);
    const labelOf = (manh: boolean, detail: boolean) =>
      manh && !detail ? 'Định mức mảnh' : detail && !manh ? 'Định mức chi tiết' : 'Định mức';
    if (pf.status === PlanFormStatus.IN_PROGRESS) {
      if (!manhSent && !detailSent) return null;
      return { trackLabel: labelOf(manhSent, detailSent), skipBoss: true };
    }
    if (pf.status !== PlanFormStatus.WAITING_BOSS_APPROVAL) return null;
    try {
      const diff = await this.buildReopenDiff(pf);
      return {
        trackLabel: labelOf(
          diff.lines.some((l) => l.branch === 'MANH'),
          diff.lines.some((l) => l.branch === 'DETAIL'),
        ),
      };
    } catch (error) {
      // Tin chỉ là thông tin: lỗi so bảng thay đổi không được chặn việc huỷ.
      this.logger.error(
        `Failed to build reopen diff for notice (planForm ${pf.id}): ${(error as Error).message}`,
      );
      return {};
    }
  }

  /** Đang "sửa lại mã đã duyệt": SKU chưa APPROVED, sở hữu 1 bản DRAFT, và sản phẩm vẫn có bản ACTIVE (bản đang dùng -
   *  SKU mới chưa duyệt lần nào thì không có). Bản ACTIVE lúc đó không thuộc PlanForm nào (fork đã chuyển quyền sở hữu). */
  private async isReopened(pf: PlanFormWithRefs): Promise<boolean> {
    if (pf.status === PlanFormStatus.APPROVED) return false;
    const [draft, active] = await Promise.all([
      this.prisma.bomRevision.findFirst({
        where: { sourcePlanFormId: pf.id, status: BomRevisionStatus.DRAFT },
        select: { id: true },
      }),
      this.prisma.bomRevision.findFirst({
        where: { mfgProductId: pf.mfgProductId, status: BomRevisionStatus.ACTIVE },
        select: { id: true },
      }),
    ]);
    return draft != null && active != null;
  }

  // ─── Ghi định mức quan hệ thật (Việc 2) ──────────────────────────────────────

  /**
   * T3-08 (26/12/2026, quản lý đã chốt 20/11): phiếu đang chờ Giám đốc duyệt thì người không phải Admin không nộp lại định mức
   * được - trước đây nộp lại kéo phiếu về đang làm, Giám đốc đang xem bấm duyệt thì báo lỗi. Gọi TRONG transaction, khoá dòng
   * phiếu để không chen với lúc gửi Giám đốc / Giám đốc duyệt.
   */
  private async assertNotWaitingBoss(
    tx: PrismaTx,
    pf: PlanFormWithRefs,
    actorRoles: string[],
  ): Promise<void> {
    if (actorRoles.includes(DEFAULT_ROLES.ADMIN)) return;
    const [row] = await tx.$queryRaw<{ status: PlanFormStatus }[]>`
      SELECT "status"::text AS "status" FROM "plan_forms" WHERE "id" = ${pf.id} FOR UPDATE`;
    if (row?.status === PlanFormStatus.WAITING_BOSS_APPROVAL) {
      throw new ConflictException(
        `SKU ${pf.mfgProduct.factoryCode} đang chờ Giám đốc duyệt - nhờ Giám đốc từ chối rồi mới sửa`,
      );
    }
  }

  /**
   * 1 PlanForm sở hữu đúng 1 BomRevision (sourcePlanFormId @unique) - tạo lười ở lần ghi
   * định mức đầu tiên. Bắt lỗi P2002 (đua race 2 request ghi gần như đồng thời) và fetch lại
   * thay vì để lỗi 409 giả lộ ra ngoài. Nếu revision đã có nhưng KHÔNG còn DRAFT (đã
   * ACTIVE/RETIRED - PlanForm đã qua duyệt cuối), từ chối sửa tiếp thay vì âm thầm mutate
   * lịch sử đã chốt.
   */
  private async resolveDraftBomRevision(
    pf: PlanFormWithRefs,
    actorRoles: string[] = [],
  ): Promise<{ id: bigint; isAdminOverride: boolean }> {
    const existing = await this.prisma.bomRevision.findFirst({
      where: { sourcePlanFormId: pf.id },
    });
    if (existing) {
      return this.resolveNonDraftOrAdminOverride(pf, existing, actorRoles);
    }

    try {
      const created = await this.bomRevisionsService.create(
        pf.mfgProductId.toString(),
        pf.id.toString(),
      );
      return { id: parseBigIntId(created.id), isAdminOverride: false };
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const raced = await this.prisma.bomRevision.findFirst({
          where: { sourcePlanFormId: pf.id },
        });
        if (raced) {
          return this.resolveNonDraftOrAdminOverride(pf, raced, actorRoles);
        }
      }
      throw e;
    }
  }

  /**
   * Admin override (2026-10-15, theo yêu cầu "sửa định mức SKU đã duyệt, không cần duyệt lại"):
   * nếu revision đã có nhưng không còn DRAFT (PlanForm đã qua Sếp duyệt cuối - xem doc comment
   * resolveDraftBomRevision), CHỈ role ADMIN mới được trả về chính revision đó để ghi tiếp; mọi
   * role khác vẫn bị chặn tuyệt đối như trước (không đổi hành vi cho KHSX/account chuyên trách).
   * `isAdminOverride=true` báo cho updateManhQuota/updateDetailQuota biết phải: (1) ghi lên 1 bản
   * định mức MỚI thay vì bản trả về ở đây (xem dưới), (2) KHÔNG đụng PlanFormManhReview/DetailReview
   * hay forward lại PlanForm - SKU vẫn APPROVED, không có vòng duyệt nào để "nộp lại", và (3) ghi
   * AuditLog TAY thay cho luồng notify KHSX bình thường (xem writeAdminOverrideAudit).
   *
   * L7 danh sách lỗi 16/11 (user chốt 18/11, ĐÃ SỬA 18/11): trước đây ghi đè sửa THẲNG bản ACTIVE mà mọi
   * lệnh sản xuất của SKU đã ghim (ProductionOrder.bomRevisionId) - lệnh ĐANG CHẠY đổi định mức ngay. Nay
   * ghi đè sao chép bản ACTIVE sang bản mới, ghi lên bản mới rồi kích hoạt (BomRevisionsService.
   * forkForAdminOverride + activateForAdminOverride, cùng 1 transaction ghi) - bản cũ RETIRED, lệnh đang
   * ghim giữ số cũ; lệnh duyệt sau dùng số mới; lệnh chưa bắt đầu muốn theo số mới thì QLSX "Nạp lại định
   * mức" (resyncBom). Không còn mở `dna.bom_maintenance` ở luồng này.
   */
  private resolveNonDraftOrAdminOverride(
    pf: PlanFormWithRefs,
    revision: { id: bigint; status: BomRevisionStatus },
    actorRoles: string[],
  ): { id: bigint; isAdminOverride: boolean } {
    if (revision.status === BomRevisionStatus.DRAFT) {
      return { id: revision.id, isAdminOverride: false };
    }
    if (!actorRoles.includes(DEFAULT_ROLES.ADMIN)) {
      throw new ConflictException(
        `Phiếu kế hoạch ${pf.id} đã có bản định mức ở trạng thái ${revision.status} - không thể sửa định mức sau khi đã duyệt (chỉ Admin mới ghi đè được)`,
      );
    }
    return { id: revision.id, isAdminOverride: true };
  }

  /** Ghi AuditLog TAY cho 1 lần Admin ghi đè định mức của 1 SKU đã APPROVED - 5 bảng dòng con
   *  (bom_piece/piece_bom/piece_material_item/piece_material_yield/consumable_bom/
   *  bom_accessory_items) KHÔNG nằm trong AUDITED_MODELS (đổi liên tục lúc DRAFT, xem
   *  audit-log.extension.ts) nên không có gì tự ghi giúp; ghi 1 dòng trên PlanForm thay vì dò
   *  từng bảng con - trước/sau lấy nguyên state đã reconstruct qua toResponseDtoWithQuota (cùng
   *  shape dto FE gửi lên) để dễ so sánh, đủ cho mục đích truy vết "ai đổi gì, lúc nào". */
  private async writeAdminOverrideAudit(
    planFormId: bigint,
    quotaType: 'manh' | 'detail',
    oldValue: unknown,
    newValue: unknown,
    revisions: { from: bigint; to?: bigint },
  ): Promise<void> {
    const auditLogClient = this.prisma as unknown as Pick<PrismaClient, 'auditLog'>;
    await writeAuditLog(auditLogClient, this.cls, {
      action: AuditAction.UPDATE,
      tableName: 'PlanForm',
      recordId: planFormId.toString(),
      oldValue: {
        quotaType,
        adminOverrideOnApprovedSku: true,
        bomRevisionId: revisions.from.toString(),
        data: oldValue,
      },
      newValue: { quotaType, bomRevisionId: revisions.to?.toString() ?? null, data: newValue },
    });
  }

  /** Batch resolve-or-create Piece theo tên (không phân biệt hoa/thường) trong phạm vi 1 sản
   *  phẩm - 1 findMany cho toàn bộ `names` thay vì 1 findFirst + vòng lặp findUnique mỗi tên
   *  (bản cũ, nguồn round-trip chính gây timeout transaction khi nhập nhiều mảnh cùng lúc).
   *  Vẫn `create` riêng từng piece MỚI (không createMany) để giữ đúng audit log CREATE trên
   *  Piece (Piece nằm trong AUDITED_MODELS, createMany không đi qua extension). Trả về map
   *  tên đã chuẩn hoá (trim + lowercase) -> pieceId. */
  private async resolveOrCreatePieces(
    tx: PrismaTx,
    mfgProductId: bigint,
    names: string[],
  ): Promise<Map<string, bigint>> {
    const existing = await tx.piece.findMany({ where: { mfgProductId } });
    const byName = new Map(existing.map((p) => [p.name.trim().toLowerCase(), p.id]));
    const codes = new Set(existing.map((p) => p.code));

    const result = new Map<string, bigint>();
    for (const rawName of names) {
      const trimmed = rawName.trim();
      const key = trimmed.toLowerCase();
      if (result.has(key)) continue;

      const existingId = byName.get(key);
      if (existingId !== undefined) {
        result.set(key, existingId);
        continue;
      }

      const base = this.slugify(trimmed) || 'MANH';
      let code = base;
      let suffix = 1;
      while (codes.has(code)) {
        suffix += 1;
        code = `${base}-${suffix}`;
      }
      codes.add(code);

      const piece = await tx.piece.create({
        data: { mfgProductId, code, name: trimmed, groupNumber: 1 },
      });
      result.set(key, piece.id);
    }
    return result;
  }

  /** Batch fetch Material theo id, ném NotFoundException (dùng `display` gốc từ DTO trong
   *  message) nếu thiếu id nào - 1 findMany thay vì 1 findUnique mỗi material, dùng chung cho
   *  replacePieces/replaceConsumableLines/replaceAccessoryItems. */
  private async fetchMaterialsOrThrow(
    tx: PrismaTx,
    refs: { display: string; id: bigint }[],
  ): Promise<
    Map<
      string,
      {
        id: bigint;
        code: string;
        materialGroupId: bigint | null;
        detailKind: MaterialDetailKind | null;
        steelSubGroup: SteelSubGroup | null;
        pieceMaterialKind?: PieceMaterialKind | null;
      }
    >
  > {
    const uniqueIds = [...new Map(refs.map((r) => [r.id.toString(), r.id])).values()];
    const materials = uniqueIds.length
      ? await tx.material.findMany({ where: { id: { in: uniqueIds } } })
      : [];
    const byId = new Map(materials.map((m) => [m.id.toString(), m]));
    for (const ref of refs) {
      if (!byId.has(ref.id.toString())) {
        throw new NotFoundException(`Không tìm thấy vật tư ${ref.display}`);
      }
    }
    return byId;
  }

  private slugify(value: string): string {
    return (
      value
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/gi, 'd')
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 36) || 'MANH'
    );
  }

  /** resolve-or-create SegmentSpec theo (materialId, cutLengthMm) - material phải thuộc
   *  nhóm vật tư Sắt (steelGroupId, xem resolveSystemGroupId) VÀ nhóm con SOFTWARE (2026-10-01 -
   *  SegmentSpec/PieceBom là đoạn cắt qua solver bin-packing, chỉ nhóm con này mới dùng cơ chế
   *  đó, xem enum SteelSubGroup). Nhận `material` đã fetch sẵn (xem fetchMaterialsOrThrow) thay vì
   *  tự findUnique - tránh N round-trip khi có nhiều segment. */
  private async resolveOrCreateSegmentSpec(
    tx: PrismaTx,
    material: {
      id: bigint;
      code: string;
      materialGroupId: bigint | null;
      steelSubGroup: SteelSubGroup | null;
    },
    cutLengthMm: number,
    steelGroupId: bigint,
  ): Promise<{ id: bigint }> {
    await this.assertOrAssignSteelSubGroup(
      tx,
      material,
      steelGroupId,
      SteelSubGroup.SOFTWARE,
      'Sắt (Phần mềm - đoạn cắt qua solver)',
    );
    return tx.segmentSpec.upsert({
      where: { materialId_cutLengthMm: { materialId: material.id, cutLengthMm } },
      create: { materialId: material.id, cutLengthMm },
      update: {},
    });
  }

  /** Id của 1 nhóm vật tư hệ thống (seed sẵn ở prisma/seed.ts - xem
   *  material-group-system-keys.constant.ts). KHÔNG tự tạo nếu thiếu như
   *  resolveMaterialGroupId cũ (đã xoá) - thiếu nghĩa là deploy hỏng/chưa chạy seed, không
   *  phải "lần dùng đầu tiên". */
  private async resolveSystemGroupId(
    tx: PrismaTx,
    systemKey: MaterialGroupSystemKey,
  ): Promise<bigint> {
    const group = await tx.materialGroup.findUnique({ where: { systemKey } });
    if (!group) {
      throw new InternalServerErrorException(
        `Nhóm vật tư hệ thống "${systemKey}" chưa được seed - chạy "npm run seed" ở BE`,
      );
    }
    return group.id;
  }

  /** Sơn/Phụ kiện/Bao bì dùng chung nhóm vật tư OTHER nên materialGroupId không còn phân biệt
   *  được material nào dành cho mục đích nào - material.detailKind (gán ở Admin > Vật tư,
   *  xem MaterialsService.resolveDetailKind) đảm nhận việc đó. Không tự gán như
   *  assertOrAssignMaterialGroup (detailKind là lựa chọn nghiệp vụ của admin, không có "lần
   *  dùng đầu tiên" nào hợp lý để suy luận) - thiếu hoặc sai thì từ chối rõ ràng. */
  private assertMaterialDetailKind(
    material: { code: string; detailKind: MaterialDetailKind | null },
    expected: MaterialDetailKind | MaterialDetailKind[],
    groupLabel: string,
  ): void {
    const accepted = Array.isArray(expected) ? expected : [expected];
    if (!material.detailKind || !accepted.includes(material.detailKind)) {
      throw new BadRequestException(
        `Vật tư "${material.code}" chưa được phân loại đúng cho ${groupLabel} - vào Admin > Vật tư gán Phân loại = ${groupLabel} cho vật tư này trước`,
      );
    }
  }

  /** Vật tư chưa thuộc nhóm nào -> tự gán vào nhóm đang nhập (lần dùng đầu tiên); đã thuộc
   *  nhóm khác -> từ chối (1 vật tư không thể vừa là Dây vừa là Đinh, vừa Sắt vừa Sơn...). */
  private async assertOrAssignMaterialGroup(
    tx: PrismaTx,
    material: { id: bigint; code: string; materialGroupId: bigint | null },
    materialGroupId: bigint,
    groupLabel: string,
  ): Promise<void> {
    if (material.materialGroupId == null) {
      await tx.material.update({ where: { id: material.id }, data: { materialGroupId } });
    } else if (material.materialGroupId !== materialGroupId) {
      throw new BadRequestException(
        `Vật tư "${material.code}" đã thuộc nhóm vật tư khác - không thể dùng cho nhóm ${groupLabel} này`,
      );
    }
  }

  /** Id nhóm vật tư hệ thống ứng với 1 `PieceMaterialLineDto.group` (WIRE/NAIL/RIVET/PLASTIC_BUTTON).
   *  KHÔNG gọi cho group=FINISHED_COMPONENT (Vật tư thành phẩm Sắt) - nhóm đó KHÔNG có systemKey
   *  riêng (nằm lồng trong Sắt qua Material.steelSubGroup), xem assertOrAssignSteelSubGroup. */
  private async resolvePieceMaterialLineGroupId(
    tx: PrismaTx,
    group: Exclude<QuotaPieceMaterialLineDto['group'], 'FINISHED_COMPONENT'>,
  ): Promise<bigint> {
    // Gỗ / vải / mút (hàng gỗ/sofa) là vật tư nhóm "Vật tư khác".
    const systemKey =
      group === 'WOOD' ? MATERIAL_GROUP_SYSTEM_KEYS.OTHER : MATERIAL_GROUP_SYSTEM_KEYS[group];
    return this.resolveSystemGroupId(tx, systemKey);
  }

  /**
   * resolve-or-assign CẢ materialGroupId (Sắt) LẪN steelSubGroup cho material dùng ở 1 trong 3
   * nhánh nằm trong nhóm Sắt (segments=SOFTWARE, materialYields=SELF_CALC, materialLines group
   * FINISHED_COMPONENT=FINISHED_COMPONENT) - mirror assertOrAssignMaterialGroup (lần dùng đầu
   * tiên thì tự gán, đã gán nhóm con khác thì từ chối rõ ràng thay vì âm thầm lẫn lộn 3 nhóm con
   * có hành vi hoàn toàn khác nhau - xem enum SteelSubGroup).
   */
  private async assertOrAssignSteelSubGroup(
    tx: PrismaTx,
    material: {
      id: bigint;
      code: string;
      materialGroupId: bigint | null;
      steelSubGroup: SteelSubGroup | null;
    },
    steelGroupId: bigint,
    expected: SteelSubGroup,
    label: string,
  ): Promise<void> {
    await this.assertOrAssignMaterialGroup(tx, material, steelGroupId, 'Sắt');
    const current = material.steelSubGroup ?? null;
    if (current == null) {
      await tx.material.update({ where: { id: material.id }, data: { steelSubGroup: expected } });
    } else if (current !== expected) {
      throw new BadRequestException(
        `Vật tư "${material.code}" đã thuộc nhóm con Sắt khác - không thể dùng cho ${label}. Vào Admin > Vật tư kiểm tra lại "Nhóm con Sắt" của vật tư này.`,
      );
    }
  }

  /**
   * Thay toàn bộ mảnh + vật tư con (5 nhóm: Sắt/Dây/Đinh/Tán rút/Nút nhựa) trên revision
   * (xoá hết rồi tạo lại theo đúng `pieces` gửi lên) - full-replace, đúng UX "gửi lại là ghi
   * đè toàn bộ" hiện tại (không patch từng dòng). bomRevisionId đã xác định duy nhất 1 sản
   * phẩm nên không cần lọc thêm theo mfgProductId khi xoá. Sắt đi qua PieceBom/SegmentSpec
   * (khái niệm "đoạn cắt", cutting-proposals phụ thuộc vào bảng này); 4 nhóm còn lại đi qua
   * PieceMaterialItem (phẳng, không có khái niệm cắt) - KHÔNG được trộn lẫn 2 bảng này.
   */
  private async replacePieces(
    tx: PrismaTx,
    bomRevisionId: bigint,
    mfgProductId: bigint,
    pieces: QuotaPieceDto[],
  ): Promise<{ orphanedPhotoUrls: string[] }> {
    // 19/11/2026 (T4-9): 2 mảnh cùng tên (so sau trim, không phân biệt hoa thường) sẽ vỡ khoá
    // duy nhất (P2002) ở bước ghi - chặn sớm bằng câu rõ ràng, trước mọi lần xoá/ghi.
    const seenPieceNames = new Map<string, string>();
    for (const p of pieces) {
      const key = p.name.trim().toLowerCase();
      const first = seenPieceNames.get(key);
      if (first !== undefined) {
        throw new BadRequestException(`Hai mảnh trùng tên: ${first}`);
      }
      seenPieceNames.set(key, p.name.trim());
    }
    const steelGroupId = await this.resolveSystemGroupId(tx, MATERIAL_GROUP_SYSTEM_KEYS.STEEL_BAR);
    // Ảnh (Dây, xem PieceMaterialItem.photoUrl) không có bảng riêng để "cascade xoá theo dõi" -
    // full-replace bên dưới xoá sạch rồi tạo lại, nên phải chụp URL đang có TRƯỚC khi xoá để biết
    // ảnh nào bị bỏ rơi (đổi ảnh khác/xoá dòng) sau khi so với URL còn dùng ở dữ liệu mới.
    const oldPhotoUrls = (
      await tx.pieceMaterialItem.findMany({
        where: { bomRevisionId, photoUrl: { not: null } },
        select: { photoUrl: true },
      })
    ).map((r) => r.photoUrl!);
    await tx.pieceBom.deleteMany({ where: { bomRevisionId } });
    await tx.pieceMaterialItem.deleteMany({ where: { bomRevisionId } });
    await tx.pieceMaterialYield.deleteMany({ where: { bomRevisionId } });
    await tx.bomPiece.deleteMany({ where: { bomRevisionId } });

    // Batch trước 2 nguồn round-trip chính (Piece + Material) thay vì query lại cho từng
    // piece/segment/materialLine - đây là phần từng vượt quá timeout mặc định 5s của
    // interactive transaction khi nhập nhiều mảnh cùng lúc.
    const materialRefs: { display: string; id: bigint }[] = [];
    for (const p of pieces) {
      for (const seg of p.segments) {
        materialRefs.push({ display: seg.materialId, id: parseBigIntId(seg.materialId) });
      }
      for (const line of p.materialLines ?? []) {
        materialRefs.push({ display: line.materialId, id: parseBigIntId(line.materialId) });
      }
      for (const y of p.materialYields ?? []) {
        materialRefs.push({ display: y.materialId, id: parseBigIntId(y.materialId) });
      }
    }
    const materialsById = await this.fetchMaterialsOrThrow(tx, materialRefs);
    this.assertWoodPiecesHaveNoSteel(pieces);
    await this.assertNoWeavingTickOnSharedPool(tx, mfgProductId, pieces, materialsById);
    const pieceIds = await this.resolveOrCreatePieces(
      tx,
      mfgProductId,
      pieces.map((p) => p.name),
    );
    const pieceIdOf = (name: string) => pieceIds.get(name.trim().toLowerCase())!;

    const bomPieceRows = pieces.map((p) => ({
      bomRevisionId,
      pieceId: pieceIdOf(p.name),
      qtyPerUnit: p.qtyPerUnit,
      isWoven: this.isPieceWoven(p),
      // Mảnh gỗ (tổ gỗ làm) không qua Hàn/Sơn - ép false bất kể FE gửi gì.
      needsHan: p.needsGo ? false : (p.needsHan ?? true),
      needsSon: p.needsGo ? false : (p.needsSon ?? true),
      needsGo: p.needsGo ?? false,
    }));
    if (bomPieceRows.length) {
      await tx.bomPiece.createMany({ data: bomPieceRows });
    }

    const pieceBomRows: {
      bomRevisionId: bigint;
      mfgProductId: bigint;
      pieceId: bigint;
      segmentSpecId: bigint;
      qtyPerPiece: number;
      processSteps: ProcessStep[];
      note: string | null;
    }[] = [];
    const pieceMaterialRows: {
      bomRevisionId: bigint;
      mfgProductId: bigint;
      pieceId: bigint;
      materialId: bigint;
      qtyPerPiece: number;
      note: string | null;
      photoUrl: string | null;
      includeInWeaving: boolean;
      pieceMaterialKind?: PieceMaterialKind | null;
    }[] = [];
    const pieceMaterialYieldRows: {
      bomRevisionId: bigint;
      mfgProductId: bigint;
      pieceId: bigint;
      materialId: bigint;
      piecesPerBar: number;
      qtyPerPiece: number;
      processSteps: ProcessStep[];
    }[] = [];

    for (const p of pieces) {
      const pieceId = pieceIdOf(p.name);
      for (const seg of p.segments) {
        const material = materialsById.get(parseBigIntId(seg.materialId).toString())!;
        const spec = await this.resolveOrCreateSegmentSpec(
          tx,
          material,
          seg.cutLengthMm,
          steelGroupId,
        );
        pieceBomRows.push({
          bomRevisionId,
          mfgProductId,
          pieceId,
          segmentSpecId: spec.id,
          qtyPerPiece: seg.qtyPerPiece,
          processSteps: seg.processSteps ?? [],
          note: seg.note ?? null,
        });
      }
      for (const line of p.materialLines ?? []) {
        const materialId = parseBigIntId(line.materialId);
        const material = materialsById.get(materialId.toString())!;
        if (line.group === 'WOOD') {
          if (!line.pieceMaterialKind) {
            throw new BadRequestException(
              `Dòng Gỗ / Vải / Mút thiếu pieceMaterialKind: ${material.code}`,
            );
          }
          if (material.pieceMaterialKind !== line.pieceMaterialKind) {
            throw new BadRequestException(
              `${material.code} không thuộc loại ${line.pieceMaterialKind}`,
            );
          }
        }
        // Vật tư thành phẩm (2026-10-01) KHÔNG có MaterialGroup riêng (nằm lồng trong Sắt qua
        // steelSubGroup=FINISHED_COMPONENT) - khác 4 nhóm WIRE/NAIL/RIVET/PLASTIC_BUTTON đều có
        // systemKey riêng (resolvePieceMaterialLineGroupId).
        if (line.group === 'FINISHED_COMPONENT') {
          await this.assertOrAssignSteelSubGroup(
            tx,
            material,
            steelGroupId,
            SteelSubGroup.FINISHED_COMPONENT,
            'Sắt (Vật tư thành phẩm)',
          );
        } else {
          if (material.code === NO_CUSHION_MATERIAL_CODE) {
            throw new BadRequestException(
              '"Không nệm" chỉ để tick cho Sales chọn, không khai làm vật tư của mảnh',
            );
          }
          const materialGroupId = await this.resolvePieceMaterialLineGroupId(tx, line.group);
          await this.assertOrAssignMaterialGroup(
            tx,
            material,
            materialGroupId,
            line.group === 'WOOD' ? 'Gỗ / vải / mút' : line.group,
          );
        }
        pieceMaterialRows.push({
          bomRevisionId,
          mfgProductId,
          pieceId,
          materialId,
          qtyPerPiece: line.qtyPerPiece,
          note: line.note ?? null,
          photoUrl: line.photoUrl ?? null,
          ...(line.group === 'WOOD' ? { pieceMaterialKind: line.pieceMaterialKind! } : {}),
          // Ép về false với mọi nhóm khác Nút nhựa/Vật tư thành phẩm - checkbox "đi kèm xuất đan"
          // chỉ có ở UI của 2 nhóm đó, không tin field FE gửi lên cho Dây/Đinh/Tán rút dù client
          // cũ/lạ có lỡ gửi kèm.
          includeInWeaving:
            line.group === 'PLASTIC_BUTTON' || line.group === 'FINISHED_COMPONENT'
              ? (line.includeInWeaving ?? false)
              : false,
        });
      }
      for (const y of p.materialYields ?? []) {
        const materialId = parseBigIntId(y.materialId);
        const material = materialsById.get(materialId.toString())!;
        // 2026-10-01: PieceMaterialYield là cơ chế "tỷ lệ cắt cố định" của nhóm con Tự tính
        // (SELF_CALC, vd sắt lá -> Pat) - trước đây không ràng buộc nhóm vật tư gì cả (comment cũ
        // ở QuotaPieceMaterialYieldDto), nay chặn nhầm nhóm con Phần mềm/Vật tư thành phẩm.
        await this.assertOrAssignSteelSubGroup(
          tx,
          material,
          steelGroupId,
          SteelSubGroup.SELF_CALC,
          'Sắt (Tự tính - tỷ lệ cắt cố định)',
        );
        pieceMaterialYieldRows.push({
          bomRevisionId,
          mfgProductId,
          pieceId,
          materialId,
          piecesPerBar: y.piecesPerBar,
          qtyPerPiece: y.qtyPerPiece ?? 1,
          processSteps: y.processSteps ?? [],
        });
      }
    }

    if (pieceBomRows.length) {
      await tx.pieceBom.createMany({ data: pieceBomRows });
    }
    if (pieceMaterialRows.length) {
      await tx.pieceMaterialItem.createMany({ data: pieceMaterialRows });
    }
    if (pieceMaterialYieldRows.length) {
      await tx.pieceMaterialYield.createMany({ data: pieceMaterialYieldRows });
    }

    await this.syncIsWoven(tx, pieces, pieceIdOf);

    const newPhotoUrls = new Set(
      pieceMaterialRows.map((r) => r.photoUrl).filter((u): u is string => !!u),
    );
    return { orphanedPhotoUrls: oldPhotoUrls.filter((u) => !newPhotoUrls.has(u)) };
  }

  /**
   * Lỗi C (07/12/2026): vật tư ra đã bật "Theo tồn chung" (chốt, pat) KHÔNG được tick "đi kèm đan" - 2 luồng (theo lệnh / tồn
   * chung) không trộn trên cùng 1 vật tư. Chỉ kiểm khi có dòng Vật tư thành phẩm tick (đường thường không tốn truy vấn).
   */
  private async assertNoWeavingTickOnSharedPool(
    tx: PrismaTx,
    mfgProductId: bigint,
    pieces: QuotaPieceDto[],
    materialsById: Map<string, { code: string }>,
  ): Promise<void> {
    const tickedIds = new Set<bigint>();
    for (const p of pieces) {
      for (const line of p.materialLines ?? []) {
        if (line.group === 'FINISHED_COMPONENT' && line.includeInWeaving === true) {
          tickedIds.add(parseBigIntId(line.materialId));
        }
      }
    }
    if (tickedIds.size === 0) return;
    const shared = await tx.materialYieldRecipe.findMany({
      where: { outputMaterialId: { in: [...tickedIds] }, sharedPoolSince: { not: null } },
      select: { outputMaterialId: true },
    });
    if (shared.length === 0) return;
    const product = await tx.mfgProduct.findUnique({
      where: { id: mfgProductId },
      select: { factoryCode: true },
    });
    const code = materialsById.get(shared[0].outputMaterialId.toString())?.code ?? '';
    throw new BadRequestException(
      `${code} đã theo tồn chung - không tick "đi kèm đan" được (SKU ${product?.factoryCode ?? mfgProductId})`,
    );
  }

  /** Mảnh "có đan" = có ÍT NHẤT 1 dòng vật tư nhóm Dây (WIRE) VÀ ÍT NHẤT 1 dòng nhóm Đinh (NAIL)
   *  trong materialLines - khôi phục lại điều kiện bắt buộc cả 2 (đổi 2026-09-11, sau khi từng nới
   *  lỏng chỉ cần Dây ở 2026-09-04/09-05, DEC-11). Nguồn sự thật CHÍNH là snapshot `BomPiece.isWoven`
   *  (ghi theo đúng bomRevisionId ở bomPieceRows trên) - weaving-issues module đọc từ đó, không đọc
   *  field này. */
  /** Hàng gỗ/sofa (11/12/2026): mảnh tổ gỗ làm không có đoạn sắt / vật tư Tự tính - khai sắt thì phải bỏ tick "Mảnh gỗ" (mảnh
   *  sắt của mẫu gỗ có ít sắt khai thành mảnh riêng, đi Phôi/Hàn/Sơn bình thường). */
  private assertWoodPiecesHaveNoSteel(pieces: QuotaPieceDto[]): void {
    // Gỗ / vải / mút (nhóm WOOD) chỉ khai ở mảnh gỗ.
    const woodOnSteel = pieces.filter(
      (p) => !p.needsGo && (p.materialLines ?? []).some((l) => l.group === 'WOOD'),
    );
    if (woodOnSteel.length) {
      throw new BadRequestException(
        `Gỗ / vải / mút chỉ khai ở mảnh gỗ: ${woodOnSteel.map((p) => p.name).join(', ')} - tick "Mảnh gỗ" cho mảnh này`,
      );
    }
    const bad = pieces.filter(
      (p) => p.needsGo && (p.segments.length > 0 || (p.materialYields ?? []).length > 0),
    );
    if (bad.length) {
      throw new BadRequestException(
        `Mảnh gỗ không khai đoạn sắt / vật tư tự tính: ${bad.map((p) => p.name).join(', ')} - phần sắt khai thành mảnh riêng`,
      );
    }
  }

  private isPieceWoven(p: QuotaPieceDto): boolean {
    // Chỉ tính dòng có qtyPerPiece > 0 (2026-10-06, E2E): dòng Dây/Đinh qty 0 không tiêu hao gì,
    // không được làm mảnh thành "có đan" dù đã khai báo dòng.
    const lines = (p.materialLines ?? []).filter((l) => l.qtyPerPiece > 0);
    return lines.some((l) => l.group === 'WIRE') && lines.some((l) => l.group === 'NAIL');
  }

  /** Piece.isWoven là master data dùng chung giữa các revision (KHÔNG dùng để quyết định hiển
   *  thị xuất/nhập đan - xem BomPiece.isWoven) nhưng vẫn đồng bộ lại mỗi lần replacePieces để
   *  không lệch với snapshot mới nhất, phòng khi có consumer khác đọc field này (vd module
   *  products cũ). Chỉ update piece thực sự đổi giá trị để không làm nhiễu AuditLog (Piece nằm
   *  trong AUDITED_MODELS). */
  private async syncIsWoven(
    tx: PrismaTx,
    pieces: QuotaPieceDto[],
    pieceIdOf: (name: string) => bigint,
  ): Promise<void> {
    const desiredById = new Map<bigint, boolean>();
    for (const p of pieces) {
      desiredById.set(pieceIdOf(p.name), this.isPieceWoven(p));
    }
    if (!desiredById.size) return;

    const current = await tx.piece.findMany({
      where: { id: { in: [...desiredById.keys()] } },
      select: { id: true, isWoven: true },
    });
    const toUpdate = current.filter((p) => desiredById.get(p.id) !== p.isWoven);
    await Promise.all(
      toUpdate.map((p) =>
        tx.piece.update({ where: { id: p.id }, data: { isWoven: desiredById.get(p.id)! } }),
      ),
    );
  }

  /**
   * Thay toàn bộ ConsumableBom của 1 nhóm trên revision. `materialGroupId` (Dây/Đinh/Sơn -
   * xem resolveSystemGroupId) quyết định chỉ xoá/ghi đè đúng các dòng thuộc nhóm vật tư đó
   * (không đụng nhóm còn lại cùng stage, vd Dây/Đinh cùng stage=DAN); vật tư chọn vào lần
   * đầu sẽ tự gán vào đúng nhóm (materialGroupId hiện null), lần sau nếu material đã thuộc
   * nhóm khác thì từ chối (tránh 1 material vừa là Dây vừa là Đinh). Gán-nhóm chạy TRƯỚC
   * deleteMany (không phải sau như trước) để dòng gửi lại của vật tư chưa có nhóm không bị
   * xoá sót rồi đụng unique constraint (bomRevisionId, stage, materialId) khi tạo lại.
   * Riêng nhóm OTHER (Sơn) còn kiểm thêm `expectedDetailKind` - xem assertMaterialDetailKind.
   */
  private async replaceConsumableLines(
    tx: PrismaTx,
    bomRevisionId: bigint,
    stage: MfgStage,
    items: QuotaMaterialLineDto[],
    materialGroupId: bigint,
    expectedDetailKind: MaterialDetailKind,
    groupLabel: string,
  ): Promise<void> {
    const materialIds = items.map((it) => parseBigIntId(it.materialId));
    const materialsById = await this.fetchMaterialsOrThrow(
      tx,
      items.map((it, i) => ({ display: it.materialId, id: materialIds[i] })),
    );
    for (const materialId of materialIds) {
      const material = materialsById.get(materialId.toString())!;
      await this.assertOrAssignMaterialGroup(tx, material, materialGroupId, groupLabel);
      this.assertMaterialDetailKind(material, expectedDetailKind, groupLabel);
    }

    await tx.consumableBom.deleteMany({
      where: { bomRevisionId, stage, material: { materialGroupId } },
    });

    if (items.length) {
      await tx.consumableBom.createMany({
        data: items.map((it, i) => ({
          bomRevisionId,
          stage,
          materialId: materialIds[i],
          qtyPerUnit: it.qtyPerUnit,
        })),
      });
    }
  }

  /** Thay toàn bộ BomAccessoryItem của 1 "kind" (Phụ kiện/Bao bì - cột `kind` phân biệt trực
   *  tiếp, KHÔNG còn qua material.materialGroupId vì 2 tab này giờ dùng chung 1 nhóm vật tư
   *  "Vật tư khác"). `materialGroupId` vẫn được gán/kiểm cho material (assertOrAssignMaterialGroup)
   *  để đảm bảo vật tư chọn ở đây thuộc đúng nhóm hệ thống, không lẫn Sắt/Dây/Đinh...
   *  `expectedDetailKind` kiểm thêm material.detailKind khớp đúng Phụ kiện/Bao bì (xem
   *  assertMaterialDetailKind) - đây cũng là thứ chặn 1 material bị gửi vừa làm Phụ kiện vừa
   *  làm Bao bì trong cùng 1 lần nhập, vì detailKind chỉ có thể khớp ĐÚNG 1 trong 2 kind. */
  private async replaceAccessoryItems(
    tx: PrismaTx,
    bomRevisionId: bigint,
    materialGroupId: bigint,
    kind: AccessoryItemKind,
    expectedDetailKind: MaterialDetailKind | MaterialDetailKind[],
    groupLabel: string,
    items: QuotaMaterialLineDto[],
  ): Promise<void> {
    const materialIds = items.map((it) => parseBigIntId(it.materialId));
    const materialsById = await this.fetchMaterialsOrThrow(
      tx,
      items.map((it, i) => ({ display: it.materialId, id: materialIds[i] })),
    );
    for (const materialId of materialIds) {
      const material = materialsById.get(materialId.toString())!;
      await this.assertOrAssignMaterialGroup(tx, material, materialGroupId, groupLabel);
      this.assertMaterialDetailKind(material, expectedDetailKind, groupLabel);
    }

    // Quy cách riêng theo SKU CHỈ có ở nệm; vật tư khác luôn dùng Material.spec nên bỏ qua giá trị gửi lên. Chuỗi rỗng
    // = không có. 1 SKU có thể có NHIỀU dòng cùng 1 nệm nếu khác quy cách (vd nệm đôi + nệm đơn cùng màu).
    const rows = items.map((it, i) => ({
      bomRevisionId,
      materialId: materialIds[i],
      kind,
      qtyPerUnit: it.qtyPerUnit,
      spec:
        materialsById.get(materialIds[i].toString())!.detailKind === MaterialDetailKind.CUSHION
          ? it.spec?.trim() || null
          : null,
      ...(kind === AccessoryItemKind.PACKAGING ? { withCushion: it.withCushion ?? null } : {}),
    }));
    const seen = new Set<string>();
    for (const r of rows) {
      const key = `${r.materialId}|${r.spec ?? ''}`;
      if (seen.has(key)) {
        const code = materialsById.get(r.materialId.toString())!.code;
        throw new BadRequestException(
          r.spec
            ? `${groupLabel}: vật tư ${code} bị nhập trùng cùng quy cách "${r.spec}" - gộp số lượng vào 1 dòng`
            : `${groupLabel}: vật tư ${code} bị nhập trùng - vải nệm cùng loại chỉ được nhiều dòng khi khác quy cách`,
        );
      }
      seen.add(key);
    }

    await tx.bomAccessoryItem.deleteMany({ where: { bomRevisionId, kind } });

    if (rows.length) {
      await tx.bomAccessoryItem.createMany({ data: rows });
    }
  }

  /**
   * Mọi dòng Dây của định mức mảnh PHẢI là 1 màu dây đã tick (bom_option WIRE) - không có "dây cố
   * định" nằm ngoài danh sách (quyết định 2026-10-24). Dòng dây không tick sẽ bị coi là "luôn tính"
   * ở mua hàng/xuất đan (xem bom-option.util) nên cộng thêm dây ngoài màu khách chọn. `wireOptions`
   * bỏ trống = giữ danh sách tick đang có của bản định mức (cùng ngữ nghĩa với replaceBomOptions).
   */
  private async assertWireLinesAreTicked(
    tx: PrismaTx,
    bomRevisionId: bigint,
    pieces: QuotaPieceDto[],
    wireOptions: string[] | undefined,
  ): Promise<void> {
    const wireIds = new Set<string>();
    for (const piece of pieces) {
      for (const line of piece.materialLines ?? []) {
        if (line.group === 'WIRE') wireIds.add(parseBigIntId(line.materialId).toString());
      }
    }
    if (wireIds.size === 0) return;

    const ticked = wireOptions
      ? new Set(wireOptions.map((id) => parseBigIntId(id).toString()))
      : new Set(
          (
            await tx.bomOption.findMany({
              where: { bomRevisionId, kind: BomOptionKind.WIRE },
              select: { materialId: true },
            })
          ).map((o) => o.materialId.toString()),
        );
    const notTicked = [...wireIds].filter((id) => !ticked.has(id));
    if (notTicked.length === 0) return;

    const materials = await tx.material.findMany({
      where: { id: { in: notTicked.map((id) => BigInt(id)) } },
      select: { id: true, code: true, name: true },
    });
    const names = notTicked
      .map((id) => materials.find((m) => m.id.toString() === id))
      .map((m, i) => (m ? `${m.code} (${m.name})` : notTicked[i]))
      .join(', ');
    throw new BadRequestException(
      `Dây ${names} chưa nằm trong danh sách màu dây của SKU - tick màu đó ở "Danh sách màu dây SKU" trước; dây không tick không được nhập vào định mức`,
    );
  }

  /**
   * Bao bì "chỉ khi có nệm" / "chỉ khi không nệm" (26/12/2026) chỉ có nghĩa khi Sales chọn được "Không nệm": thiếu tick đó thì thùng
   * của bản không nệm không bao giờ được mua mà không ai biết.
   */
  private async assertPackagingCushionRules(
    tx: PrismaTx,
    bomRevisionId: bigint,
    packagingLines: QuotaMaterialLineDto[],
    cushionOptions: string[] | undefined,
  ): Promise<void> {
    if (!packagingLines.some((l) => typeof l.withCushion === 'boolean')) return;
    const tickedIds = cushionOptions
      ? cushionOptions.map((id) => parseBigIntId(id))
      : (
          await tx.bomOption.findMany({
            where: { bomRevisionId, kind: BomOptionKind.CUSHION },
            select: { materialId: true },
          })
        ).map((o) => o.materialId);
    const ticked = await tx.material.findMany({
      where: { id: { in: tickedIds } },
      select: { code: true },
    });
    if (ticked.some((m) => m.code === NO_CUSHION_MATERIAL_CODE)) return;
    throw new BadRequestException(
      'Có dòng bao bì đang đặt "Chỉ khi có nệm" / "Chỉ khi không nệm" nhưng SKU chưa tick "Không nệm" ở "Danh sách màu vải nệm SKU" - tick thêm, hoặc đổi dòng bao bì về "Luôn dùng"',
    );
  }

  /**
   * Mọi dòng NỆM (Phụ kiện có Material.detailKind=CUSHION) PHẢI là 1 màu nệm đã tick (bom_option
   * CUSHION) - cùng quy tắc với dây, không có "nệm cố định" nằm ngoài danh sách (2026-10-24). Một màu
   * đã tick vẫn được có NHIỀU dòng nếu khác quy cách (vd nệm đôi + nệm đơn). `cushionOptions` bỏ trống
   * = giữ danh sách tick đang có của bản định mức (cùng ngữ nghĩa với replaceBomOptions).
   */
  private async assertCushionLinesAreTicked(
    tx: PrismaTx,
    bomRevisionId: bigint,
    accessoryLines: QuotaMaterialLineDto[],
    cushionOptions: string[] | undefined,
  ): Promise<void> {
    const lineIds = [...new Set(accessoryLines.map((l) => parseBigIntId(l.materialId).toString()))];
    if (lineIds.length === 0) return;
    const cushions = (
      await tx.material.findMany({
        where: { id: { in: lineIds.map((id) => BigInt(id)) } },
        select: { id: true, code: true, name: true, detailKind: true },
      })
    )
      .filter((m) => m.detailKind === MaterialDetailKind.CUSHION)
      .map((m) => ({ ...m, key: m.id.toString() }));
    if (cushions.length === 0) return;
    if (cushions.some((m) => m.code === NO_CUSHION_MATERIAL_CODE)) {
      throw new BadRequestException(
        '"Không nệm" chỉ để tick cho Sales chọn, không nhập thành dòng định mức - xoá dòng này rồi gửi lại',
      );
    }

    const ticked = cushionOptions
      ? new Set(cushionOptions.map((id) => parseBigIntId(id).toString()))
      : new Set(
          (
            await tx.bomOption.findMany({
              where: { bomRevisionId, kind: BomOptionKind.CUSHION },
              select: { materialId: true },
            })
          ).map((o) => o.materialId.toString()),
        );
    const notTicked = cushions.filter((m) => !ticked.has(m.key));
    if (notTicked.length === 0) return;
    throw new BadRequestException(
      `Vải nệm ${notTicked.map((m) => `${m.code} (${m.name})`).join(', ')} chưa nằm trong danh sách màu vải nệm của SKU - tick màu đó ở "Danh sách màu vải nệm SKU" trước; vải nệm không tick không được nhập vào định mức`,
    );
  }

  /**
   * Vải sofa (12/12/2026, quản lý: "màu vải sofa chọn theo từng dòng đơn, như vải nệm"): mỗi màu vải khai thành 1 dòng "Gỗ / vải / mút"
   * ở mảnh gỗ (vật tư phân loại Vải nệm). Sau khi ghi đè mảnh: màu vải mới tự thêm vào tick CUSHION (Sales chọn 1 màu / dòng đơn,
   * màu khác bị loại ở mua hàng / xuất phụ kiện - bom-option.util); màu vừa bị xoá khỏi mọi dòng mảnh (và không là dòng nệm ở Phụ
   * kiện) thì gỡ tick - cùng chặn gỡ màu đang nằm trên dòng đơn chưa giao xong như replaceBomOptions. Không đụng tick vải nệm
   * do người định mức chi tiết chọn.
   */
  private async syncWoodFabricOptions(
    tx: PrismaTx,
    bomRevisionId: bigint,
    mfgProductId: bigint,
    prevWoodFabric: Set<string>,
  ): Promise<void> {
    const [nextWoodFabric, ticks, accessoryCushions] = await Promise.all([
      loadWoodFabricIds(tx, bomRevisionId),
      tx.bomOption.findMany({
        where: { bomRevisionId, kind: BomOptionKind.CUSHION },
        select: { materialId: true },
      }),
      tx.bomAccessoryItem.findMany({
        where: { bomRevisionId, material: { detailKind: MaterialDetailKind.CUSHION } },
        select: { materialId: true },
      }),
    ]);
    const ticked = new Set(ticks.map((t) => t.materialId.toString()));
    const onAccessory = new Set(accessoryCushions.map((a) => a.materialId.toString()));
    const toAdd = [...nextWoodFabric].filter((id) => !ticked.has(id));
    const toRemove = [...prevWoodFabric].filter(
      (id) => ticked.has(id) && !nextWoodFabric.has(id) && !onAccessory.has(id),
    );
    if (toRemove.length) {
      const removeIds = toRemove.map((id) => BigInt(id));
      const inUse = await tx.salesOrderItem.findMany({
        // Rà soát 19/12: dòng đơn đã huỷ không còn "đang dùng".
        where: { mfgProductId, cancelledAt: null, cushionMaterialId: { in: removeIds } },
        select: {
          shippedQty: true,
          totalQty: true,
          salesOrder: { select: { orderCode: true } },
          cushionMaterial: { select: { code: true } },
        },
      });
      const blocking = inUse.filter((row) => row.shippedQty < row.totalQty);
      if (blocking.length) {
        const sample = blocking
          .slice(0, 3)
          .map((row) => `${row.cushionMaterial?.code ?? '?'} (đơn ${row.salesOrder.orderCode})`)
          .join(', ');
        throw new ConflictException(
          `Không thể bỏ màu vải sofa đang được đơn hàng chưa giao xong chọn: ${sample}${
            blocking.length > 3 ? ` và ${blocking.length - 3} dòng khác` : ''
          } - giữ dòng vải đó ở mảnh gỗ`,
        );
      }
      await tx.bomOption.deleteMany({
        where: { bomRevisionId, kind: BomOptionKind.CUSHION, materialId: { in: removeIds } },
      });
    }
    if (toAdd.length) {
      // Vải nệm phải thuộc nhóm "Vật tư khác" - dòng WOOD đã ép nhóm này ở replacePieces nên không kiểm lại.
      await tx.bomOption.createMany({
        data: toAdd.map((id) => ({
          bomRevisionId,
          kind: BomOptionKind.CUSHION,
          materialId: BigInt(id),
        })),
      });
    }
  }

  /**
   * Thay toàn bộ tick (bom_option) của 1 loại (dây/nệm) trên revision. Dây phải thuộc nhóm Dây;
   * nệm là vật tư nhóm "Vật tư khác" phân loại Phụ kiện (nệm là phụ kiện - xem BomAccessoryItem).
   * Không cho gỡ tick của loại đang nằm trên dòng đơn hàng chưa giao hết của cùng sản phẩm: dòng
   * đơn đó sẽ mất định mức tương ứng ở Mua hàng/Xuất đan.
   */
  private async replaceBomOptions(
    tx: PrismaTx,
    bomRevisionId: bigint,
    mfgProductId: bigint,
    kind: BomOptionKind,
    materialIdsRaw: string[],
  ): Promise<void> {
    const materialIds = [...new Set(materialIdsRaw.map((id) => parseBigIntId(id).toString()))].map(
      (id) => BigInt(id),
    );
    const isWire = kind === BomOptionKind.WIRE;
    const label = isWire ? 'Dây' : 'Nệm (Phụ kiện)';
    const materialsById = await this.fetchMaterialsOrThrow(
      tx,
      materialIds.map((id) => ({ display: id.toString(), id })),
    );
    const groupId = await this.resolveSystemGroupId(
      tx,
      isWire ? MATERIAL_GROUP_SYSTEM_KEYS.WIRE : MATERIAL_GROUP_SYSTEM_KEYS.OTHER,
    );
    for (const materialId of materialIds) {
      const material = materialsById.get(materialId.toString())!;
      await this.assertOrAssignMaterialGroup(tx, material, groupId, label);
      if (!isWire) this.assertMaterialDetailKind(material, MaterialDetailKind.CUSHION, 'Nệm');
    }

    // Dòng đơn đang dùng 1 loại KHÔNG còn nằm trong danh sách mới -> chặn. notIn trên cột nullable
    // tự loại dòng NULL (chưa chọn) - đúng ý ở đây, không phải bẫy.
    const inUse = await tx.salesOrderItem.findMany({
      // Rà soát 19/12: dòng đơn đã huỷ không còn "đang dùng".
      where: isWire
        ? { mfgProductId, cancelledAt: null, wireMaterialId: { notIn: materialIds } }
        : { mfgProductId, cancelledAt: null, cushionMaterialId: { notIn: materialIds } },
      select: {
        shippedQty: true,
        totalQty: true,
        salesOrder: { select: { orderCode: true } },
        wireMaterial: { select: { code: true } },
        cushionMaterial: { select: { code: true } },
      },
    });
    const blocking = inUse.filter(
      (row) => row.shippedQty < row.totalQty && (isWire ? row.wireMaterial : row.cushionMaterial),
    );
    if (blocking.length > 0) {
      const sample = blocking
        .slice(0, 3)
        .map(
          (row) =>
            `${(isWire ? row.wireMaterial : row.cushionMaterial)!.code} (đơn ${row.salesOrder.orderCode})`,
        )
        .join(', ');
      throw new ConflictException(
        `Không thể gỡ tick ${label.toLowerCase()} đang được đơn hàng chưa giao xong sử dụng: ${sample}${
          blocking.length > 3 ? ` và ${blocking.length - 3} dòng khác` : ''
        }`,
      );
    }

    await tx.bomOption.deleteMany({ where: { bomRevisionId, kind } });
    if (materialIds.length) {
      await tx.bomOption.createMany({
        data: materialIds.map((materialId) => ({ bomRevisionId, kind, materialId })),
      });
    }
  }

  /**
   * Loại dây/nệm Sales được chọn cho 1 sản phẩm - lấy từ BomRevision ACTIVE (SKU chưa duyệt định
   * mức thì chưa có revision ACTIVE nên trả rỗng). Rỗng ở 1 loại nghĩa là SKU không có lựa chọn
   * loại đó: dòng đơn không được (và không cần) chọn.
   */
  async getOrderOptions(mfgProductIdRaw: string) {
    const mfgProductId = parseBigIntId(mfgProductIdRaw);
    const revision = await this.prisma.bomRevision.findFirst({
      where: { mfgProductId, status: BomRevisionStatus.ACTIVE },
      select: { id: true },
    });
    if (!revision) return { bomRevisionId: null, wireOptions: [], cushionOptions: [] };
    const rows = await this.prisma.bomOption.findMany({
      where: { bomRevisionId: revision.id },
      include: { material: true },
      orderBy: { materialId: 'asc' },
    });
    const toRef = (r: (typeof rows)[number]) => this.toOptionRef(r.material);
    return {
      bomRevisionId: revision.id.toString(),
      wireOptions: rows.filter((r) => r.kind === BomOptionKind.WIRE).map(toRef),
      cushionOptions: rows.filter((r) => r.kind === BomOptionKind.CUSHION).map(toRef),
    };
  }

  private toOptionRef(material: {
    id: bigint;
    code: string;
    name: string;
    spec: string | null;
    unit: string;
    imageUrl: string | null;
  }) {
    return {
      materialId: material.id.toString(),
      materialCode: material.code,
      materialName: material.name,
      materialSpec: material.spec,
      materialUnit: material.unit,
      imageUrl: material.imageUrl,
    };
  }

  /**
   * Dựng lại manhData/detailQuota từ dữ liệu quan hệ thật cho 1 lô PlanForm - batch (1 query
   * mỗi bảng dòng con trên toàn bộ revisionId liên quan, gom nhóm trong bộ nhớ) để tránh N+1
   * khi `findAll()` liệt kê tới 100 bản ghi/trang (mỗi trang Spec đều quét toàn bộ list).
   * Revision dùng để đọc = revision PlanForm đó sở hữu (sourcePlanFormId, DRAFT khi đang làm/
   * ACTIVE khi đã duyệt xong); PlanForm origin=PRODUCTION_CONFIRM chưa từng nhập gì thì fallback
   * sang BomRevision ACTIVE hiện tại của sản phẩm. PlanForm bình thường CHƯA nhập gì (không sở
   * hữu revision, không phải PRODUCTION_CONFIRM) trả về null - KHÔNG "mượn" dữ liệu của bản
   * khác, tránh hiện sai "đã có dữ liệu" cho 1 PlanForm mới toanh.
   */
  private async reconstructQuotaBatch(
    pfs: PlanFormWithRefs[],
    /** Ép đọc đúng 1 bản định mức cho PlanForm (key = id PlanForm) thay vì bản nó sở hữu - dùng đọc bản ACTIVE để so (reopenDiff). */
    revisionOverride?: Map<string, { id: bigint }>,
  ): Promise<Map<string, ReconstructedQuota>> {
    const result = new Map<string, ReconstructedQuota>();
    if (pfs.length === 0) return result;

    const ownRevisions = await this.prisma.bomRevision.findMany({
      where: { sourcePlanFormId: { in: pfs.map((p) => p.id) } },
    });
    const ownByPlanFormId = new Map(ownRevisions.map((r) => [r.sourcePlanFormId!.toString(), r]));

    // Đang sửa lại mã đã duyệt = SKU chưa APPROVED sở hữu bản DRAFT trong khi sản phẩm vẫn có bản ACTIVE (bản đang dùng).
    const reopenCandidates = pfs.filter(
      (p) =>
        p.status !== PlanFormStatus.APPROVED &&
        ownByPlanFormId.get(p.id.toString())?.status === BomRevisionStatus.DRAFT,
    );
    const reopenedIds = new Set<string>();
    if (reopenCandidates.length) {
      const actives = await this.prisma.bomRevision.findMany({
        where: {
          mfgProductId: { in: [...new Set(reopenCandidates.map((p) => p.mfgProductId))] },
          status: BomRevisionStatus.ACTIVE,
        },
        select: { mfgProductId: true },
      });
      const activeProducts = new Set(actives.map((r) => r.mfgProductId.toString()));
      for (const p of reopenCandidates) {
        if (activeProducts.has(p.mfgProductId.toString())) reopenedIds.add(p.id.toString());
      }
    }

    const fallbackCandidates = pfs.filter(
      (p) => !ownByPlanFormId.has(p.id.toString()) && p.origin === 'PRODUCTION_CONFIRM',
    );
    const fallbackProductIds = [...new Set(fallbackCandidates.map((p) => p.mfgProductId))];
    const activeRevisions = fallbackProductIds.length
      ? await this.prisma.bomRevision.findMany({
          where: { mfgProductId: { in: fallbackProductIds }, status: BomRevisionStatus.ACTIVE },
        })
      : [];
    const activeByProductId = new Map(activeRevisions.map((r) => [r.mfgProductId.toString(), r]));

    const revisionByPlanFormId = new Map<string, { id: bigint } | undefined>();
    for (const pf of pfs) {
      const own = revisionOverride?.get(pf.id.toString()) ?? ownByPlanFormId.get(pf.id.toString());
      if (own) {
        revisionByPlanFormId.set(pf.id.toString(), own);
      } else if (pf.origin === 'PRODUCTION_CONFIRM') {
        revisionByPlanFormId.set(
          pf.id.toString(),
          activeByProductId.get(pf.mfgProductId.toString()),
        );
      } else {
        revisionByPlanFormId.set(pf.id.toString(), undefined);
      }
    }

    const revisionIds = [
      ...new Set(
        [...revisionByPlanFormId.values()].filter((r): r is { id: bigint } => !!r).map((r) => r.id),
      ),
    ];
    if (revisionIds.length === 0) {
      for (const pf of pfs) result.set(pf.id.toString(), { manhData: null, detailQuota: null });
      return result;
    }

    const [
      systemGroups,
      bomPieces,
      pieceBoms,
      pieceMaterialItems,
      pieceMaterialYields,
      consumableBoms,
      accessoryItems,
      bomOptions,
    ] = await Promise.all([
      this.prisma.materialGroup.findMany({
        where: { systemKey: { in: Object.values(MATERIAL_GROUP_SYSTEM_KEYS) } },
      }),
      this.prisma.bomPiece.findMany({
        where: { bomRevisionId: { in: revisionIds } },
        include: { piece: true },
      }),
      this.prisma.pieceBom.findMany({
        where: { bomRevisionId: { in: revisionIds } },
        include: { segmentSpec: { include: { material: true } } },
      }),
      this.prisma.pieceMaterialItem.findMany({
        where: { bomRevisionId: { in: revisionIds } },
        include: { material: true },
      }),
      this.prisma.pieceMaterialYield.findMany({
        where: { bomRevisionId: { in: revisionIds } },
        include: { material: true },
      }),
      this.prisma.consumableBom.findMany({
        where: { bomRevisionId: { in: revisionIds } },
        include: { material: true },
      }),
      this.prisma.bomAccessoryItem.findMany({
        where: { bomRevisionId: { in: revisionIds } },
        include: { material: true },
      }),
      this.prisma.bomOption.findMany({
        where: { bomRevisionId: { in: revisionIds } },
        include: { material: true },
        orderBy: { materialId: 'asc' },
      }),
    ]);

    const optionsByRev = groupBy(bomOptions, (r) => r.bomRevisionId.toString());
    const bomPiecesByRev = groupBy(bomPieces, (r) => r.bomRevisionId.toString());
    const pieceBomsByRevPiece = new Map<string, typeof pieceBoms>();
    for (const row of pieceBoms) {
      const key = `${row.bomRevisionId}:${row.pieceId}`;
      const arr = pieceBomsByRevPiece.get(key);
      if (arr) arr.push(row);
      else pieceBomsByRevPiece.set(key, [row]);
    }
    const pieceMaterialItemsByRevPiece = new Map<string, typeof pieceMaterialItems>();
    for (const row of pieceMaterialItems) {
      const key = `${row.bomRevisionId}:${row.pieceId}`;
      const arr = pieceMaterialItemsByRevPiece.get(key);
      if (arr) arr.push(row);
      else pieceMaterialItemsByRevPiece.set(key, [row]);
    }
    const pieceMaterialYieldsByRevPiece = new Map<string, typeof pieceMaterialYields>();
    for (const row of pieceMaterialYields) {
      const key = `${row.bomRevisionId}:${row.pieceId}`;
      const arr = pieceMaterialYieldsByRevPiece.get(key);
      if (arr) arr.push(row);
      else pieceMaterialYieldsByRevPiece.set(key, [row]);
    }
    const consumableByRev = groupBy(consumableBoms, (r) => r.bomRevisionId.toString());
    const accessoryByRev = groupBy(accessoryItems, (r) => r.bomRevisionId.toString());
    // Đọc lại không throw khi thiếu nhóm (khác đường ghi qua resolveSystemGroupId) - thiếu
    // thì filter dưới đây rỗng, trang vẫn hiển thị được (không vỡ) thay vì 500 cả danh sách.
    const groupIdByKey = new Map(systemGroups.map((g) => [g.systemKey!, g.id]));

    const toMaterialLine = (r: (typeof consumableBoms)[number]) => ({
      id: Number(r.id),
      materialId: r.materialId.toString(),
      materialCode: r.material.code,
      materialName: r.material.name,
      materialSpec: r.material.spec,
      materialUnit: r.material.unit,
      qtyPerUnit: r.qtyPerUnit.toNumber(),
    });
    const toAccessoryLine = (r: (typeof accessoryItems)[number]) => ({
      id: Number(r.id),
      materialId: r.materialId.toString(),
      materialCode: r.material.code,
      materialName: r.material.name,
      // Nệm: quy cách riêng của SKU (BomAccessoryItem.spec) thay cho Material.spec; vật tư khác không có.
      materialSpec: r.spec ?? r.material.spec,
      materialDetailKind: r.material.detailKind,
      materialUnit: r.material.unit,
      qtyPerUnit: r.qtyPerUnit.toNumber(),
      withCushion: r.withCushion ?? null,
    });
    const toPieceMaterialLine = (r: (typeof pieceMaterialItems)[number]) => ({
      id: Number(r.id),
      materialId: r.materialId.toString(),
      materialCode: r.material.code,
      materialName: r.material.name,
      materialSpec: r.material.spec,
      materialUnit: r.material.unit,
      qtyPerPiece: r.qtyPerPiece.toNumber(),
      note: r.note,
      photoUrl: r.photoUrl,
      includeInWeaving: r.includeInWeaving,
      pieceMaterialKind: r.pieceMaterialKind,
    });
    const toPieceMaterialYieldLine = (r: (typeof pieceMaterialYields)[number]) => ({
      id: Number(r.id),
      materialId: r.materialId.toString(),
      materialCode: r.material.code,
      materialName: r.material.name,
      materialSpec: r.material.spec,
      materialUnit: r.material.unit,
      piecesPerBar: r.piecesPerBar,
      qtyPerPiece: r.qtyPerPiece,
      processSteps: r.processSteps,
    });

    for (const pf of pfs) {
      const revision = revisionByPlanFormId.get(pf.id.toString());
      if (!revision) {
        result.set(pf.id.toString(), { manhData: null, detailQuota: null });
        continue;
      }
      const revKey = revision.id.toString();

      const wireGroupId = groupIdByKey.get(MATERIAL_GROUP_SYSTEM_KEYS.WIRE);
      const nailGroupId = groupIdByKey.get(MATERIAL_GROUP_SYSTEM_KEYS.NAIL);
      const rivetGroupId = groupIdByKey.get(MATERIAL_GROUP_SYSTEM_KEYS.RIVET);
      const plasticButtonGroupId = groupIdByKey.get(MATERIAL_GROUP_SYSTEM_KEYS.PLASTIC_BUTTON);
      const steelGroupIdForRead = groupIdByKey.get(MATERIAL_GROUP_SYSTEM_KEYS.STEEL_BAR);
      const otherGroupIdForRead = groupIdByKey.get(MATERIAL_GROUP_SYSTEM_KEYS.OTHER);

      // Mảnh giờ chứa cả 5 nhóm vật tư: steel (segments, phân cấp đoạn cắt - PieceBom/
      // SegmentSpec) và wire/nail/rivet/plasticButton (phẳng theo mảnh - PieceMaterialItem),
      // mỗi nhóm SCOPE THEO TỪNG PIECE (khác day/dinh cũ vốn phẳng toàn revision).
      const pieces = (bomPiecesByRev.get(revKey) ?? []).map((bp) => {
        const lineItems =
          pieceMaterialItemsByRevPiece.get(`${bp.bomRevisionId}:${bp.pieceId}`) ?? [];
        return {
          id: Number(bp.id),
          pieceId: bp.pieceId.toString(),
          name: bp.piece.name,
          qtyPerUnit: bp.qtyPerUnit,
          needsHan: bp.needsHan,
          needsSon: bp.needsSon,
          needsGo: bp.needsGo,
          steel: (pieceBomsByRevPiece.get(`${bp.bomRevisionId}:${bp.pieceId}`) ?? []).map((sg) => ({
            id: Number(sg.id),
            segmentSpecId: sg.segmentSpecId.toString(),
            materialId: sg.segmentSpec.materialId.toString(),
            materialCode: sg.segmentSpec.material.code,
            materialName: sg.segmentSpec.material.name,
            materialSpec: sg.segmentSpec.material.spec,
            materialUnit: sg.segmentSpec.material.unit,
            // cutLengthMm là Decimal (2026-08-19, xem SegmentSpec) - PHẢI Number() ở đây: field
            // này chảy vào manhData (kiểu unknown, xem ReconstructedQuota) nên tsc KHÔNG bắt được
            // nếu bỏ sót. Không đổi thì JSON.stringify gọi Decimal.toJSON() trả về CHUỖI thay vì
            // số, phá FE đang mong đợi number ở field này.
            cutLengthMm: Number(sg.segmentSpec.cutLengthMm),
            qtyPerPiece: sg.qtyPerPiece,
            processSteps: sg.processSteps,
            note: sg.note,
          })),
          wire: lineItems
            .filter((r) => wireGroupId != null && r.material.materialGroupId === wireGroupId)
            .map(toPieceMaterialLine),
          nail: lineItems
            .filter((r) => nailGroupId != null && r.material.materialGroupId === nailGroupId)
            .map(toPieceMaterialLine),
          rivet: lineItems
            .filter((r) => rivetGroupId != null && r.material.materialGroupId === rivetGroupId)
            .map(toPieceMaterialLine),
          plasticButton: lineItems
            .filter(
              (r) =>
                plasticButtonGroupId != null && r.material.materialGroupId === plasticButtonGroupId,
            )
            .map(toPieceMaterialLine),
          // Vật tư thành phẩm (2026-10-01, vd chân nhôm) - nhóm con FINISHED_COMPONENT của Sắt,
          // KHÔNG có materialGroupId riêng như wire/nail/rivet/plasticButton ở trên.
          finishedComponent: lineItems
            .filter(
              (r) =>
                steelGroupIdForRead != null &&
                r.material.materialGroupId === steelGroupIdForRead &&
                r.material.steelSubGroup === SteelSubGroup.FINISHED_COMPONENT,
            )
            .map(toPieceMaterialLine),
          // Hàng gỗ/sofa (12/12/2026): gỗ / vải / mút khai theo mảnh gỗ - vật tư nhóm "Vật tư khác".
          wood: lineItems
            .filter(
              (r) =>
                otherGroupIdForRead != null && r.material.materialGroupId === otherGroupIdForRead,
            )
            .map(toPieceMaterialLine),
          materialYields: (
            pieceMaterialYieldsByRevPiece.get(`${bp.bomRevisionId}:${bp.pieceId}`) ?? []
          ).map(toPieceMaterialYieldLine),
        };
      });

      // stage=SON là đủ để nhận diện Sơn - không nhóm vật tư nào khác dùng stage này trên
      // ConsumableBom (xem comment model trong schema.prisma).
      const daySon = (consumableByRev.get(revKey) ?? [])
        .filter((r) => r.stage === MfgStage.SON)
        .map(toMaterialLine);

      const accessoryRows = accessoryByRev.get(revKey) ?? [];
      const vatTuPhuKien = accessoryRows
        .filter((r) => r.kind === AccessoryItemKind.ACCESSORY)
        .map(toAccessoryLine);
      const baoBiDongGoi = accessoryRows
        .filter((r) => r.kind === AccessoryItemKind.PACKAGING)
        .map(toAccessoryLine);

      const optionRows = optionsByRev.get(revKey) ?? [];
      const optionRefs = (kind: BomOptionKind) =>
        optionRows.filter((r) => r.kind === kind).map((r) => this.toOptionRef(r.material));
      // Vải sofa (12/12/2026): tick CUSHION đến từ dòng vải ở mảnh gỗ (không phải dòng nệm ở Phụ kiện) tách riêng - màn định mức
      // chi tiết chỉ quản danh sách vải nệm của nó (mỗi màu tick phải có dòng Phụ kiện), vải sofa do Định mức mảnh tự đồng bộ.
      const accessoryCushionIds = new Set(
        accessoryRows
          .filter((r) => r.material.detailKind === MaterialDetailKind.CUSHION)
          .map((r) => r.materialId.toString()),
      );
      const woodFabricIds = new Set(
        pieceMaterialItems
          .filter(
            (r) =>
              r.bomRevisionId.toString() === revKey &&
              r.pieceMaterialKind === PieceMaterialKind.FABRIC &&
              !accessoryCushionIds.has(r.materialId.toString()),
          )
          .map((r) => r.materialId.toString()),
      );
      const cushionRows = optionRows.filter((r) => r.kind === BomOptionKind.CUSHION);

      result.set(pf.id.toString(), {
        manhData: { pieces, wireOptions: optionRefs(BomOptionKind.WIRE) },
        detailQuota: {
          daySon,
          vatTuPhuKien,
          baoBiDongGoi,
          cushionOptions: cushionRows
            .filter((r) => !woodFabricIds.has(r.materialId.toString()))
            .map((r) => this.toOptionRef(r.material)),
          woodFabricOptions: cushionRows
            .filter((r) => woodFabricIds.has(r.materialId.toString()))
            .map((r) => this.toOptionRef(r.material)),
        },
      });
    }

    for (const id of reopenedIds) {
      const q = result.get(id);
      if (q) q.reopened = true;
    }
    return result;
  }

  private async toResponseDtoWithQuota(pf: PlanFormWithRefs): Promise<SkuResponseDto> {
    const quotas = await this.reconstructQuotaBatch([pf]);
    return this.toResponseDto(pf, quotas.get(pf.id.toString())!);
  }

  // ─── Shared lookups / guards ──────────────────────────────────────────────

  private async findOneOrThrow(id: string): Promise<PlanFormWithRefs> {
    const bigId = parseBigIntId(id);
    const pf = await this.prisma.planForm.findUnique({
      where: { id: bigId },
      include: PLAN_FORM_INCLUDE,
    });
    if (!pf) {
      throw new NotFoundException(`Không tìm thấy phiếu kế hoạch ${id}`);
    }
    return pf;
  }

  private assertStatus(pf: PlanFormWithRefs, expected: PlanFormStatus): void {
    if (pf.status !== expected) {
      throw new ConflictException(
        `Phiếu kế hoạch ${pf.id} phải ở trạng thái ${expected} (đang là ${pf.status})`,
      );
    }
  }

  private isAllApproved(
    reviews: { group: string; status: ReviewDecision | null }[],
    requiredGroups: string[],
  ): boolean {
    const approvedGroups = new Set(
      reviews.filter((r) => r.status === ReviewDecision.APPROVED).map((r) => r.group),
    );
    return requiredGroups.every((g) => approvedGroups.has(g));
  }

  private assertAllApproved(
    reviews: { group: string; status: ReviewDecision | null }[],
    requiredGroups: string[],
    label: string,
  ): void {
    if (!this.isAllApproved(reviews, requiredGroups)) {
      const approvedGroups = new Set(
        reviews.filter((r) => r.status === ReviewDecision.APPROVED).map((r) => r.group),
      );
      const missing = requiredGroups.filter((g) => !approvedGroups.has(g));
      throw new ConflictException(`Chưa duyệt đủ nhóm ${label}: còn thiếu ${missing.join(', ')}`);
    }
  }

  /**
   * "1 SKU (salesOrderId+mfgProductId) chỉ có đúng 1 PI" - tìm PI đã có cho đúng cặp này
   * (qua PlanForm khác cùng cặp), không có thì tạo mới. Mirror resolveProductionInvoice()
   * trong mock (dùng exportOrderId+mfgProduct.factoryCode).
   */
  private async resolveProductionInvoice(
    salesOrderId: bigint,
    mfgProductId: bigint,
    salesOrderItemId?: string,
  ): Promise<bigint> {
    const existingPf = await this.prisma.planForm.findFirst({
      where: { salesOrderId, mfgProductId, productionInvoiceId: { not: null } },
      select: { productionInvoiceId: true },
    });
    if (existingPf?.productionInvoiceId) {
      return existingPf.productionInvoiceId;
    }

    // Xác nhận với nghiệp vụ (audit 2026-08-20, mục Medium): 1 Sales Order CÓ THỂ có 2 dòng cùng
    // mfgProductId (vd giao 2 đợt khác ngày) - tự dò theo (salesOrderId, mfgProductId) không đủ
    // để biết đúng dòng nào. Ưu tiên salesOrderItemId nếu caller truyền tường minh (validate đúng
    // salesOrderId + mfgProductId, không cho ghim nhầm dòng của đơn/sản phẩm khác); chỉ tự dò
    // (orderBy id asc, deterministic nhưng KHÔNG đảm bảo đúng dòng) khi không có.
    const salesOrderItem = salesOrderItemId
      ? await this.findSalesOrderItemOrThrow(salesOrderId, mfgProductId, salesOrderItemId)
      : await this.prisma.salesOrderItem.findFirst({
          where: { salesOrderId, mfgProductId },
          orderBy: { id: 'asc' },
        });
    // status bỏ qua - mặc định PLANNING qua @default trong schema (mirror mock: PI mới luôn PLANNING).
    const code = await nextProductionInvoiceCode(this.prisma);
    const pi = await this.prisma.productionInvoice.create({
      data: { code, salesOrderId },
    });
    if (salesOrderItem) {
      await this.prisma.productionInvoiceItem.create({
        data: {
          productionInvoiceId: pi.id,
          mfgProductId,
          quantity: salesOrderItem.totalQty,
          deliveryDeadline: salesOrderItem.deliveryDate,
        },
      });
    }
    return pi.id;
  }

  /** salesOrderItemId truyền tường minh PHẢI thuộc đúng salesOrderId + mfgProductId đang tạo SKU
   *  - chặn ghim nhầm dòng của đơn hàng/sản phẩm khác qua id đoán mò. */
  private async findSalesOrderItemOrThrow(
    salesOrderId: bigint,
    mfgProductId: bigint,
    salesOrderItemId: string,
  ) {
    const item = await this.prisma.salesOrderItem.findUnique({
      where: { id: parseBigIntId(salesOrderItemId) },
    });
    if (!item || item.salesOrderId !== salesOrderId || item.mfgProductId !== mfgProductId) {
      throw new BadRequestException(
        `salesOrderItemId ${salesOrderItemId} không thuộc đơn hàng/sản phẩm đang tạo SKU`,
      );
    }
    return item;
  }

  private toResponseDto(pf: PlanFormWithRefs, quota: ReconstructedQuota): SkuResponseDto {
    return new SkuResponseDto({
      id: pf.id.toString(),
      salesOrderId: pf.salesOrderId?.toString() ?? null,
      salesOrderCode: pf.salesOrder?.orderCode ?? null,
      salesOrderDeliveryDate: pf.salesOrder?.deliveryDate ?? null,
      mfgProductId: pf.mfgProductId.toString(),
      factoryCode: pf.mfgProduct.factoryCode,
      productName: pf.mfgProduct.name,
      containerLoad: toContainerLoadDto(pf.mfgProduct),
      customerName: pf.customerName ?? pf.salesOrder?.customer.name ?? null,
      imageUrl: pf.imageUrl,
      productionInvoiceId: pf.productionInvoiceId?.toString() ?? null,
      piCode: pf.productionInvoice?.code ?? null,
      status: pf.status,
      note: pf.note,
      origin: pf.origin,
      manhData: quota.manhData,
      detailQuota: quota.detailQuota,
      reopened: quota.reopened ?? false,
      manhDraft: pf.manhDraft,
      manhDraftSavedAt: pf.manhDraftSavedAt,
      manhDraftSavedBy: pf.manhDraftSavedBy,
      detailDraft: pf.detailDraft,
      detailDraftSavedAt: pf.detailDraftSavedAt,
      detailDraftSavedBy: pf.detailDraftSavedBy,
      manhForwardedAt: pf.manhForwardedAt,
      detailForwardedAt: pf.detailForwardedAt,
      bossRejectReason: pf.bossRejectReason,
      createdById: pf.createdById,
      createdAt: pf.createdAt,
      updatedAt: pf.updatedAt,
      manhReviews: pf.manhReviews.map(
        (r) =>
          new SkuManhReviewResponseDto({
            group: r.group,
            status: r.status,
            reason: r.reason,
            enteredBy: r.enteredBy,
            enteredAt: r.enteredAt,
            reviewedAt: r.reviewedAt,
          }),
      ),
      detailReviews: pf.detailReviews.map(
        (r) =>
          new SkuDetailReviewResponseDto({
            group: r.group,
            status: r.status,
            reason: r.reason,
            enteredBy: r.enteredBy,
            enteredAt: r.enteredAt,
            reviewedAt: r.reviewedAt,
          }),
      ),
    });
  }
}
