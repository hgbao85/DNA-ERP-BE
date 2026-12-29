/**
 * Nhập bảng cắt từ tool ngoài (26/12/2026): ERP đọc file, kiểm, lưu thành phương án `source = IMPORT`; từ đó đi tiếp y như phương án
 * ERP tự tính.
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../../config/configuration';
import { lockBusinessKey } from '../../../common/utils/advisory-lock.util';
import { lockPiForPlan } from '../../../common/utils/pi-workshop-lock.util';
import { loadLenhDisplayCodes } from '../../../common/utils/lenh-code.util';
import { checkMergeRules, mergeGroupKeyOf } from '../../../common/utils/merge-rules.util';
import { parseBigIntId } from '../../../common/utils/parse-bigint-id.util';
import { loadPhoiStatsAccess, PhoiStatsAccess } from '../../../common/utils/phoi-stats-access.util';
import {
  BomRevisionStatus,
  CutPlanSource,
  CuttingProposalStatus,
  Prisma,
  ProdApprovalStatus,
  ProductionInvoiceStatus,
} from '../../../generated/prisma/client';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../../prisma/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { CuttingProposalsService } from '../cutting-proposals.service';
import type { CuttingProposalResponseDto } from '../dto/cutting-proposal-response.dto';
import { parseWantedQuantities } from '../partial-quantity.util';
import { workshopLabel } from '../steel-stock-lengths.util';
import { checkCutImport } from './cut-check.util';
import {
  CutImportContextService,
  hasLaser,
  ImportContext,
  ImportContextInput,
  ImportWorkshop,
} from './cut-import-context.service';
import { readCutImportEdits, readCutImportFiles } from './cut-import-input.util';
import {
  buildImportInfo,
  buildImportResponse,
  buildStockUse,
  machineOfTable,
} from './cut-import-response.util';
import type {
  CutCheckResult,
  CutImportEdits,
  CutImportFileInput,
  CutImportHistoryRow,
  CutImportHistoryStatus,
  CutImportInfo,
  CutImportOptionsDto,
  CutImportReimportOption,
  CutImportSaveResult,
  CutImportStatusDto,
  CutImportTarget,
  CutMatchCandidate,
  CutMatchResult,
} from './cut-import.types';
import { extraSegmentsOf } from './cut-import.types';
import { matchCutItems } from './cut-item-match.util';
import {
  type CutPlanSources,
  type CutSourceWorkshop,
  ImportOutdatedException,
  ISSUED_MESSAGE,
  pendingSlipMessage,
  loadCutPlanSource,
  loadCutPlanSources,
} from './cut-plan-source.util';
import {
  isReimportOver,
  loadReimportPlan,
  ReimportPlan,
  ReimportRow,
} from './cut-reimport-plan.util';
import { CutReimportService, type OpenReimport } from './cut-reimport.service';

const SYSTEM_CONFIG_ID = 1;
const MAX_ITEMS = 100;
const MAX_KEY_CHARS = 200;
const HISTORY_LIMIT = 30;
const SAVE_TX_OPTIONS = { timeout: 120_000, maxWait: 10_000 };

export const IMPORT_FORBIDDEN_MESSAGE = 'Chỉ thống kê tổ Phôi hoặc Admin được nhập bảng cắt';
export const STALE_PREVIEW_MESSAGE = 'Số liệu vừa thay đổi, xem lại rồi lưu';

/** 409 khi nhập cho xưởng đang để ERP tự tính cắt; `null` = không xưởng nào đang nhập từ tool. */
function solverModeMessage(workshopName: string | null): string {
  return workshopName == null
    ? 'Các xưởng đều đang để ERP tự tính cắt - bật "Nhập từ tool" cho xưởng cần nhập ở Cấu hình hệ thống'
    : `${workshopLabel(workshopName)} đang để ERP tự tính cắt - bật "Nhập từ tool" cho xưởng này ở Cấu hình hệ thống`;
}

/** `importInfo` còn giữ tên SKU + xưởng: dòng ảnh chụp bị xoá khi nháp bị trả lại / thay. */
type StoredImportInfo = CutImportInfo & {
  workshopName?: string;
  items?: CutImportHistoryRow['items'];
};

interface PreviewInput {
  target: CutImportTarget;
  workshopId: string;
  files: CutImportFileInput[];
  edits: CutImportEdits;
}

const ITEM_SELECT = {
  id: true,
  mfgProductId: true,
  quantity: true,
  productionInvoiceId: true,
  prodApprovalStatus: true,
  materialDeadline: true,
  cancelledAt: true,
  salesOrderItemId: true,
  stages: { select: { stageType: true, deadline: true } },
  mfgProduct: { select: { factoryCode: true, name: true } },
  salesOrder: { select: { orderCode: true } },
} satisfies Prisma.ProductionInvoiceItemSelect;

type ItemRow = Prisma.ProductionInvoiceItemGetPayload<{ select: typeof ITEM_SELECT }>;

const skuLabelOf = (item: ItemRow) =>
  item.salesOrder?.orderCode
    ? `${item.mfgProduct.factoryCode} (${item.salesOrder.orderCode})`
    : item.mfgProduct.factoryCode;

const personName = (user: { firstName: string; lastName: string; username: string } | null) =>
  user ? `${user.lastName} ${user.firstName}`.trim() || user.username : '';

function bad(): never {
  throw new BadRequestException('Dữ liệu gửi lên sai định dạng, tải lại file');
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : bad();
}

const idText = (value: unknown): string => {
  if (typeof value !== 'string') return bad();
  parseBigIntId(value);
  return value;
};

function readTarget(raw: unknown): CutImportTarget {
  const t = record(raw);
  if (t.productionInvoiceId !== undefined) {
    return { productionInvoiceId: idText(t.productionInvoiceId) };
  }
  if (t.productionOrderId !== undefined) return { productionOrderId: idText(t.productionOrderId) };
  const ids = t.productionInvoiceItemIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_ITEMS) {
    throw new BadRequestException('Chọn mã hàng cho bảng cắt');
  }
  if (t.quantities !== undefined && !Array.isArray(t.quantities)) bad();
  const quantities = (t.quantities as unknown[] | undefined)?.map((value) => {
    const q = record(value);
    if (typeof q.quantity !== 'number' || !Number.isInteger(q.quantity) || q.quantity < 1) {
      throw new BadRequestException('Số bộ phải là số nguyên từ 1');
    }
    return {
      productionInvoiceItemId: idText(q.productionInvoiceItemId),
      quantity: q.quantity,
    };
  });
  return { productionInvoiceItemIds: (ids as unknown[]).map(idText), quantities };
}

export function readPreviewInput(raw: unknown): PreviewInput {
  const body = record(raw);
  return {
    target: readTarget(body.target),
    workshopId: idText(body.workshopId),
    files: readCutImportFiles(body.files),
    edits: readCutImportEdits(body.edits),
  };
}

const returnReasonOf = (solverOptions: Prisma.JsonValue): string | null =>
  (solverOptions as { returnReason?: string } | null)?.returnReason ?? null;

/** Bảng đã nhập mà tài khoản được xem: thống kê theo xưởng của mình, Admin thấy hết. */
const importedBy = (access: PhoiStatsAccess): Prisma.CuttingProposalWhereInput => ({
  source: CutPlanSource.IMPORT,
  ...(access.workshopId != null
    ? { solverOptions: { path: ['workshopId'], equals: access.workshopId.toString() } }
    : {}),
});

/** Trạng thái hiện cho thống kê của 1 bảng đã lưu. */
export function historyStatus(row: {
  status: CuttingProposalStatus;
  productionOrderId: bigint | null;
  productionInvoiceId: bigint | null;
  solverOptions: Prisma.JsonValue;
  _count: { items: number };
}): CutImportHistoryStatus {
  if (row.status === CuttingProposalStatus.APPROVED) return 'ORDERED';
  if (row.status === CuttingProposalStatus.DRAFT) {
    if (row.productionOrderId == null && row.productionInvoiceId == null) return 'WAITING';
    // Bảng tạo lệnh mới giữ dòng SKU và chờ Sếp duyệt lệnh; bảng nhập lại không có, còn nháp là chưa duyệt được.
    return row._count.items > 0 ? 'ORDERED' : 'NOT_APPLIED';
  }
  return returnReasonOf(row.solverOptions) ? 'RETURNED' : 'REPLACED';
}

/** Phần sẽ nhập lại ứng với `target` người nhập chọn. */
export function selectReimportRow(plan: ReimportPlan, target: CutImportTarget): ReimportRow {
  const row = plan.rows.find((r) =>
    'productionInvoiceId' in target
      ? r.anchor.productionInvoiceId?.toString() === target.productionInvoiceId
      : 'productionOrderId' in target &&
        r.anchor.productionOrderId?.toString() === target.productionOrderId,
  );
  if (!row) {
    throw new BadRequestException(
      'Lệnh này không nhập lại theo cách đã chọn - tải lại danh sách "Cần nhập lại"',
    );
  }
  if (row.done) throw new ConflictException('Phần này đã có bảng cắt mới - tải lại danh sách');
  if (row.anchor.productionInvoiceId != null && plan.skusWithoutOrder.length > 0) {
    throw new ConflictException(
      `Mã hàng ${plan.skusWithoutOrder.join(', ')} đã duyệt nhưng chưa có lệnh sản xuất - Admin bấm "Tạo lại" ở Lệnh sản xuất trước, rồi mới nhập lại bảng cắt`,
    );
  }
  return row;
}

/** Xưởng đang nhập bảng cắt từ tool, trong phạm vi tài khoản. */
function importWorkshops(sources: CutPlanSources, access: PhoiStatsAccess): CutSourceWorkshop[] {
  return sources.workshops.filter(
    (w) =>
      w.source === CutPlanSource.IMPORT &&
      (access.workshopId == null || w.id === access.workshopId),
  );
}

/** Tài khoản gắn xưởng chỉ làm cho xưởng mình. */
export function assertWorkshopScope(access: PhoiStatsAccess, workshopId: bigint | null): void {
  if (access.workshopId != null && workshopId !== access.workshopId) {
    throw new ForbiddenException(
      `Bạn chỉ được nhập bảng cắt cho ${access.workshopName ?? 'xưởng của mình'}`,
    );
  }
}

export function storedKey(userId: string, header: string | undefined): string {
  const key = header?.trim();
  if (!key || key.length > MAX_KEY_CHARS) {
    throw new BadRequestException('Thiếu mã chống gửi trùng (Idempotency-Key) - tải lại trang');
  }
  // Gắn theo người: mã của người khác không bao giờ tra ra bảng của họ.
  return `import:${userId}:${key}`;
}

function sortedIds(ids: string[]): bigint[] {
  return [...new Set(ids.map((id) => parseBigIntId(id)))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
}

function anchorWhere(anchor: ReimportRow['anchor']) {
  return anchor.productionInvoiceId != null
    ? { productionInvoiceId: anchor.productionInvoiceId }
    : { productionOrderId: anchor.productionOrderId };
}

function reimportContext(
  plan: ReimportPlan,
  row: ReimportRow,
  workshop: ImportWorkshop,
): ImportContextInput {
  return {
    entries: row.orders.map((o) => ({
      code: o.skuCode,
      bomRevisionId: o.bomRevisionId,
      quantity: o.quantity,
    })),
    workshop,
    piId: plan.productionInvoiceId,
    anchor: row.anchor,
    itemIds: [],
  };
}

@Injectable()
export class CutImportService {
  private readonly logger = new Logger(CutImportService.name);

  /** Lượt lưu đang chạy theo khoá gửi lại. Lưu xong mới tới duyệt: lượt bấm lại chen giữa phải chờ đúng kết quả của lượt đầu. */
  private readonly saving = new Map<string, Promise<CutImportSaveResult>>();

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly proposals: CuttingProposalsService,
    private readonly contexts: CutImportContextService,
    private readonly cutReimport: CutReimportService,
    private readonly notifications: NotificationsService,
    private readonly configService: ConfigService<AppConfig, true>,
  ) {}

  private async requireAccess(userId: string): Promise<PhoiStatsAccess> {
    const access = await loadPhoiStatsAccess(this.prisma, userId);
    if (!access) throw new ForbiddenException(IMPORT_FORBIDDEN_MESSAGE);
    return access;
  }

  /** Mọi tài khoản đăng nhập gọi được: màn KHSX, QLSX cũng cần biết xưởng nào nhập từ tool. */
  async status(userId: string): Promise<CutImportStatusDto> {
    const [sources, access] = await Promise.all([
      loadCutPlanSources(this.prisma),
      loadPhoiStatsAccess(this.prisma, userId),
    ]);
    return {
      workshops: sources.workshops.map((w) => ({ ...w, id: w.id.toString() })),
      canImport: access != null && importWorkshops(sources, access).length > 0,
      reimportCount: access ? (await this.openReimports(sources, access)).length : 0,
      // WAITING và NOT_APPLIED của `historyStatus`.
      openCount: access
        ? await this.prisma.cuttingProposal.count({
            where: {
              ...importedBy(access),
              status: CuttingProposalStatus.DRAFT,
              OR: [{ productionOrderId: null, productionInvoiceId: null }, { items: { none: {} } }],
            },
          })
        : 0,
    };
  }

  async options(userId: string): Promise<CutImportOptionsDto> {
    const access = await this.requireAccess(userId);
    const sources = await loadCutPlanSources(this.prisma);
    const workshops = importWorkshops(sources, access);
    const config = await this.prisma.systemConfig.findUniqueOrThrow({
      where: { id: SYSTEM_CONFIG_ID },
      select: { solverMachineByWorkshop: true, solverMergeMaxSkus: true },
    });
    return {
      workshops: workshops.map((w) => ({
        id: w.id.toString(),
        name: w.name,
        hasLaser: hasLaser(config.solverMachineByWorkshop, w.code),
      })),
      items: workshops.length > 0 ? await this.itemOptions() : [],
      reimports: await this.reimportOptions(sources, access),
      maxSkus: config.solverMergeMaxSkus,
    };
  }

  /**
   * SKU chờ lên lệnh, xưởng nào cũng nhập được: `workshopId` của SKU chưa có lệnh chỉ là xưởng của lệnh cũ đã bị trả lại, tạo lệnh mới thì
   * ghi đè.
   */
  private async waitingItems() {
    const ctx = await this.proposals.loadWaitingItemsContext();
    return { items: ctx?.items ?? [], withoutBom: ctx?.itemsWithoutBom ?? new Set<bigint>() };
  }

  private async itemOptions(): Promise<CutImportOptionsDto['items']> {
    const { items, withoutBom } = await this.waitingItems();
    if (items.length === 0) return [];
    const drafts = await this.prisma.cuttingProposalItem.findMany({
      where: {
        productionInvoiceItemId: { in: items.map((i) => i.id) },
        cuttingProposal: {
          status: CuttingProposalStatus.DRAFT,
          productionOrderId: null,
          productionInvoiceId: null,
        },
      },
      select: { productionInvoiceItemId: true },
    });
    const drafted = new Set(drafts.map((d) => d.productionInvoiceItemId));
    return items.map((i) => ({
      productionInvoiceItemId: i.id.toString(),
      skuCode: i.mfgProduct.factoryCode,
      skuName: i.mfgProduct.name,
      orderCode: i.salesOrder?.orderCode ?? null,
      quantity: i.quantity,
      steelNeedDate: i.materialDeadline?.toISOString().slice(0, 10) ?? null,
      blockedReason: withoutBom.has(i.id) ? 'Chưa có định mức' : null,
      hasDraft: drafted.has(i.id),
      mergeKey: mergeGroupKeyOf(i) ?? `i${i.id}`,
    }));
  }

  /** Bảng cắt còn phải nhập lại, mỗi phần của lệnh 1 dòng. */
  private async openReimports(sources: CutPlanSources, access: PhoiStatsAccess) {
    const result: { mark: OpenReimport; plan: ReimportPlan; row: ReimportRow }[] = [];
    for (const mark of await this.cutReimport.listOpen(sources, access.workshopId)) {
      const plan = await loadReimportPlan(this.prisma, mark.productionInvoiceId);
      for (const row of plan?.rows ?? []) if (!row.done) result.push({ mark, plan: plan!, row });
    }
    return result;
  }

  private async reimportOptions(
    sources: CutPlanSources,
    access: PhoiStatsAccess,
  ): Promise<CutImportReimportOption[]> {
    const workshopName = new Map(sources.workshops.map((w) => [w.id, w.name]));
    const open = await this.openReimports(sources, access);
    return open.map(({ mark, plan, row }) => ({
      target:
        row.anchor.productionInvoiceId != null
          ? { productionInvoiceId: row.anchor.productionInvoiceId.toString() }
          : { productionOrderId: row.anchor.productionOrderId.toString() },
      code: plan.rows.length > 1 ? `${mark.code} · ${row.orders[0].skuCode}` : mark.code,
      workshopId: plan.workshopId?.toString() ?? '',
      workshopName: (plan.workshopId && workshopName.get(plan.workshopId)) || '',
      items: row.orders.map((o) => ({
        skuCode: o.skuCode,
        skuName: o.skuName,
        quantity: o.quantity,
      })),
      reason: mark.reason,
      at: mark.at.toISOString(),
      currentBars: row.currentBars,
      pendingSlips: plan.pendingSlips,
    }));
  }

  async match(userId: string, raw: unknown): Promise<CutMatchResult> {
    const access = await this.requireAccess(userId);
    const workshops = importWorkshops(await loadCutPlanSources(this.prisma), access);
    if (workshops.length === 0) throw new ConflictException(solverModeMessage(access.workshopName));
    const files = readCutImportFiles(record(raw).files);
    const { items, withoutBom } = await this.waitingItems();
    const usable = items.filter((i) => !withoutBom.has(i.id));
    const revisions = await this.prisma.bomRevision.findMany({
      where: {
        mfgProductId: { in: [...new Set(usable.map((i) => i.mfgProductId))] },
        status: BomRevisionStatus.ACTIVE,
      },
      select: { id: true, mfgProductId: true },
    });
    const revisionOf = new Map(revisions.map((r) => [r.mfgProductId, r.id]));
    const perSet = await this.proposals.buildPerSetDemandByRevision([...revisionOf.values()]);
    const materialIds = new Set<bigint>();
    const candidates: CutMatchCandidate[] = usable.map((item) => {
      const demandPerSet: CutMatchCandidate['demandPerSet'] = [];
      for (const [materialId, byLength] of perSet.get(revisionOf.get(item.mfgProductId)!) ?? []) {
        materialIds.add(materialId);
        for (const [cutLengthMm, qty] of byLength) {
          demandPerSet.push({ materialId: materialId.toString(), cutLengthMm, perSet: qty });
        }
      }
      return {
        productionInvoiceItemId: item.id.toString(),
        skuCode: item.mfgProduct.factoryCode,
        skuName: item.mfgProduct.name,
        quantity: item.quantity,
        mergeKey: mergeGroupKeyOf(item) ?? `i${item.id}`,
        demandPerSet,
      };
    });
    const config = await this.prisma.systemConfig.findUniqueOrThrow({
      where: { id: SYSTEM_CONFIG_ID },
      select: { solverMergeMaxSkus: true },
    });
    return matchCutItems({
      files,
      steels: await this.contexts.loadSteels([...materialIds]),
      candidates,
      maxSkus: config.solverMergeMaxSkus,
    });
  }

  async preview(userId: string, raw: unknown): Promise<CutCheckResult> {
    const access = await this.requireAccess(userId);
    const input = readPreviewInput(raw);
    const contextInput =
      'productionInvoiceItemIds' in input.target
        ? await this.previewItems(access, input, input.target)
        : (await this.resolveReimport(access, input)).contextInput;
    const { context } = await this.contexts.build(contextInput);
    return checkCutImport({ files: input.files, edits: input.edits, context });
  }

  async save(userId: string, key: string | undefined, raw: unknown): Promise<CutImportSaveResult> {
    const access = await this.requireAccess(userId);
    const idempotencyKey = storedKey(userId, key);
    const running = this.saving.get(idempotencyKey);
    if (running) return running;
    const run = this.saveOnce(userId, access, idempotencyKey, raw).finally(() =>
      this.saving.delete(idempotencyKey),
    );
    this.saving.set(idempotencyKey, run);
    return run;
  }

  private async saveOnce(
    userId: string,
    access: PhoiStatsAccess,
    idempotencyKey: string,
    raw: unknown,
  ): Promise<CutImportSaveResult> {
    const replay = await this.findSaved(idempotencyKey);
    if (replay) return replay;
    const input = readPreviewInput(raw);
    const checkHash = record(raw).checkHash;
    if (typeof checkHash !== 'string' || !checkHash) bad();
    const request = { idempotencyKey, checkHash: checkHash };
    try {
      return 'productionInvoiceItemIds' in input.target
        ? await this.saveForItems(userId, access, input, input.target, request)
        : await this.saveForInvoice(userId, access, input, request);
    } catch (error) {
      // Lỗi duyệt sau khi đã lưu phải tới người dùng.
      if (error instanceof SavedButNotApproved) throw error;
      // Bấm 2 lần gần như cùng lúc: lần kia đã lưu thì trả đúng bảng đó thay vì báo lỗi.
      const saved = await this.findSaved(idempotencyKey);
      if (saved) return saved;
      throw error;
    }
  }

  private async findSaved(idempotencyKey: string): Promise<CutImportSaveResult | null> {
    const row = await this.prisma.cuttingProposal.findUnique({
      where: { idempotencyKey },
      select: {
        id: true,
        status: true,
        productionOrderId: true,
        productionInvoiceId: true,
        solverOptions: true,
        _count: { select: { items: true } },
      },
    });
    return row && { id: row.id.toString(), status: historyStatus(row) };
  }

  /** Xưởng người nhập chọn: đang dùng, trong phạm vi tài khoản, đang nhập bảng cắt từ tool. */
  private async loadWorkshop(access: PhoiStatsAccess, workshopId: string): Promise<ImportWorkshop> {
    const workshop = await this.prisma.workshop.findUnique({
      where: { id: parseBigIntId(workshopId) },
      select: { id: true, code: true, name: true, isActive: true },
    });
    if (!workshop?.isActive) {
      throw new BadRequestException('Xưởng không tồn tại hoặc đã ngừng hoạt động - chọn lại xưởng');
    }
    assertWorkshopScope(access, workshop.id);
    if ((await loadCutPlanSource(this.prisma, workshop.id)) !== CutPlanSource.IMPORT) {
      throw new ConflictException(solverModeMessage(workshop.name));
    }
    return workshop;
  }

  /** Cùng các kiểm chính với lúc lưu (không khoá, không dọn nháp cũ) để xem trước báo sớm. */
  private async previewItems(
    access: PhoiStatsAccess,
    input: PreviewInput,
    target: Extract<CutImportTarget, { productionInvoiceItemIds: string[] }>,
  ): Promise<ImportContextInput> {
    const workshop = await this.loadWorkshop(access, input.workshopId);
    const itemIds = sortedIds(target.productionInvoiceItemIds);
    const wanted = parseWantedQuantities(target.quantities, itemIds);
    const items = await this.prisma.productionInvoiceItem.findMany({
      where: { id: { in: itemIds } },
      select: ITEM_SELECT,
    });
    if (items.length !== itemIds.length) {
      throw new NotFoundException('Có mã hàng không còn nữa - tải lại danh sách');
    }
    for (const item of items) {
      if (item.cancelledAt != null) {
        throw new ConflictException(`${skuLabelOf(item)}: đã huỷ, không lên lệnh được`);
      }
      if (
        item.productionInvoiceId != null ||
        item.prodApprovalStatus === ProdApprovalStatus.APPROVED
      ) {
        throw new ConflictException(`${skuLabelOf(item)}: đã được gom vào lệnh sản xuất`);
      }
      const want = wanted.get(item.id);
      if (want !== undefined && want > item.quantity) {
        throw new BadRequestException(
          `${skuLabelOf(item)}: chọn ${want} bộ nhưng dòng chỉ còn ${item.quantity} bộ`,
        );
      }
    }
    const config = await this.prisma.systemConfig.findUniqueOrThrow({
      where: { id: SYSTEM_CONFIG_ID },
      select: { solverMergeWindowDays: true, solverMergeMaxSkus: true },
    });
    const rule = checkMergeRules(
      items.map((i) => ({
        materialDeadline: i.materialDeadline,
        stages: i.stages,
        label: skuLabelOf(i),
        groupKey: mergeGroupKeyOf(i),
      })),
      { windowDays: config.solverMergeWindowDays, maxSkus: config.solverMergeMaxSkus },
    );
    if (!rule.ok) throw new BadRequestException(rule.reason);
    const revisions = await this.prisma.bomRevision.findMany({
      where: {
        mfgProductId: { in: [...new Set(items.map((i) => i.mfgProductId))] },
        status: BomRevisionStatus.ACTIVE,
      },
      select: { id: true, mfgProductId: true },
    });
    const revisionOf = new Map(revisions.map((r) => [r.mfgProductId, r.id]));
    return {
      entries: items.map((item) => {
        const bomRevisionId = revisionOf.get(item.mfgProductId);
        if (bomRevisionId === undefined) {
          throw new ConflictException(`${skuLabelOf(item)}: chưa có định mức`);
        }
        return {
          code: item.mfgProduct.factoryCode,
          bomRevisionId,
          quantity: wanted.get(item.id) ?? item.quantity,
        };
      }),
      workshop,
      piId: null,
      itemIds,
    };
  }

  /** Dựng ngữ cảnh + kiểm lại trong transaction; khác bản người nhập đang xem hoặc còn chỗ chặn thì không lưu. */
  private async checkForSave(
    tx: PrismaTx,
    contextInput: ImportContextInput,
    input: PreviewInput,
    checkHash: string,
  ): Promise<{ built: ImportContext; check: CutCheckResult }> {
    const built = await this.contexts.build(contextInput, tx);
    const check = checkCutImport({
      files: input.files,
      edits: input.edits,
      context: built.context,
    });
    if (check.checkHash !== checkHash) throw new ConflictException(STALE_PREVIEW_MESSAGE);
    if (!check.canSave) {
      const reasons = check.blocks.map((b) => b.message).join('; ');
      throw new BadRequestException(
        `Bảng cắt còn chỗ phải xử lý: ${reasons || 'file không có lệnh cắt nào'}`,
      );
    }
    return { built, check };
  }

  private async writeResult(
    tx: PrismaTx,
    proposalId: bigint,
    built: ImportContext,
    check: CutCheckResult,
  ): Promise<void> {
    const stockUse = buildStockUse(check.segments, built.stockCells, built.stockWarehouseId);
    const response = buildImportResponse({
      check,
      segmentSpecLookup: built.segmentSpecLookup,
      standardLengths: built.standardLengths,
      stockUse,
    });
    await this.proposals.saveSuccessInTx(
      tx,
      proposalId,
      {
        source: CutPlanSource.IMPORT,
        machine: machineOfTable(check.lines),
        ...(stockUse.length > 0 ? { segment_stock_use: stockUse } : {}),
      },
      response,
      built.segmentSpecLookup,
      built.segmentNames,
      null,
      { standardLengths: built.standardLengths },
    );
  }

  private importInfo(
    input: PreviewInput,
    check: CutCheckResult,
    workshop: ImportWorkshop,
    items: CutImportHistoryRow['items'],
  ): Prisma.InputJsonValue {
    const info: StoredImportInfo = {
      ...buildImportInfo(
        check,
        input.files.map((f) => f.fileName),
        input.edits.bars,
      ),
      workshopName: workshop.name,
      items,
    };
    return info as unknown as Prisma.InputJsonValue;
  }

  private async saveForItems(
    userId: string,
    access: PhoiStatsAccess,
    input: PreviewInput,
    target: Extract<CutImportTarget, { productionInvoiceItemIds: string[] }>,
    save: { idempotencyKey: string; checkHash: string },
  ): Promise<CutImportSaveResult> {
    const workshop = await this.loadWorkshop(access, input.workshopId);
    const itemIds = sortedIds(target.productionInvoiceItemIds);
    const wanted = parseWantedQuantities(target.quantities, itemIds);
    const timeoutSeconds = this.configService.get('solver.timeoutSeconds', { infer: true });
    const saved = await this.prisma.$transaction(async (tx) => {
      const options: Record<string, unknown> = { workshopId: workshop.id.toString() };
      const prepared = await this.proposals.prepareBatchDraftInTx(tx, {
        itemIds,
        wantedQty: wanted,
        options,
        actorUserId: userId,
        workshopCode: workshop.code,
        source: CutPlanSource.IMPORT,
        timeoutSeconds,
      });
      const items = await tx.productionInvoiceItem.findMany({
        where: { id: { in: itemIds } },
        select: ITEM_SELECT,
      });
      const quantityOf = (item: { id: bigint; quantity: number }) =>
        wanted.get(item.id) ?? item.quantity;
      const { built, check } = await this.checkForSave(
        tx,
        {
          entries: items.map((item) => ({
            code: item.mfgProduct.factoryCode,
            bomRevisionId: prepared.activeByProduct.get(item.mfgProductId)!,
            quantity: quantityOf(item),
          })),
          workshop,
          piId: null,
          itemIds,
        },
        input,
        save.checkHash,
      );
      const created = await tx.cuttingProposal.create({
        data: {
          requestedById: userId,
          requestedAt: new Date(),
          idempotencyKey: save.idempotencyKey,
          source: CutPlanSource.IMPORT,
          importInfo: this.importInfo(
            input,
            check,
            workshop,
            items.map((item) => ({
              skuCode: item.mfgProduct.factoryCode,
              skuName: item.mfgProduct.name,
              quantity: quantityOf(item),
            })),
          ),
          solverOptions: options as Prisma.InputJsonValue,
          items: {
            create: prepared.items.map((it) => ({
              productionInvoiceItemId: it.id,
              mfgProductId: it.mfgProductId,
              bomRevisionId: prepared.activeByProduct.get(it.mfgProductId)!,
              quantity: quantityOf(it),
            })),
          },
        },
        select: { id: true },
      });
      await this.writeResult(tx, created.id, built, check);
      return {
        id: created.id,
        label: items.map((i) => i.mfgProduct.factoryCode).join(', '),
        summary: `Tổng ${check.summary.bars} cây, hao hụt ${check.summary.wastePct.toFixed(2)}%`,
      };
    }, SAVE_TX_OPTIONS);

    this.proposals.publishImportSaved(saved.id, userId);
    try {
      await this.notifications.emit('CUTTING_DRAFT_READY', {
        entityId: saved.id.toString(),
        actorId: userId,
        dedupeKey: `CUTTING_DRAFT_READY:${saved.id}`,
        params: {
          label: saved.label,
          proposalId: saved.id.toString(),
          requestedById: userId,
          summary: saved.summary,
          imported: true,
        },
      });
    } catch (error) {
      this.logger.error(`Không báo được bảng cắt ${saved.id}: ${(error as Error).message}`);
    }
    return { id: saved.id.toString(), status: 'WAITING' };
  }

  /** Lệnh của `target` nhập lại: kiểm dấu, trạng thái lệnh, xưởng. Lệnh đã xuất sắt thì bỏ dấu luôn. */
  private async resolveReimport(
    access: PhoiStatsAccess,
    input: PreviewInput,
  ): Promise<{ plan: ReimportPlan; row: ReimportRow; contextInput: ImportContextInput }> {
    const target = input.target;
    let piId: bigint;
    if ('productionInvoiceId' in target) {
      piId = parseBigIntId(target.productionInvoiceId);
    } else if ('productionOrderId' in target) {
      const order = await this.prisma.productionOrder.findUnique({
        where: { id: parseBigIntId(target.productionOrderId) },
        select: { productionInvoiceItem: { select: { productionInvoiceId: true } } },
      });
      const found = order?.productionInvoiceItem.productionInvoiceId;
      if (found == null) throw new NotFoundException('Không tìm thấy lệnh sản xuất');
      piId = found;
    } else {
      return bad();
    }
    const plan = await loadReimportPlan(this.prisma, piId);
    if (!plan) throw new NotFoundException('Không tìm thấy lệnh sản xuất');
    assertWorkshopScope(access, plan.workshopId);
    this.assertReimportOpen(plan);
    if (plan.steelIssues > 0) await this.rejectIssued(piId);
    assertNoPendingSlip(plan);
    const row = selectReimportRow(plan, target);
    const workshop = await this.loadWorkshop(access, input.workshopId);
    if (plan.workshopId != null && plan.workshopId !== workshop.id) {
      throw new BadRequestException('Lệnh này làm ở xưởng khác - chọn đúng xưởng của lệnh');
    }
    return { plan, row, contextInput: reimportContext(plan, row, workshop) };
  }

  private assertReimportOpen(plan: ReimportPlan): void {
    if (
      plan.status === ProductionInvoiceStatus.CANCELLED ||
      plan.status === ProductionInvoiceStatus.DONE
    ) {
      throw new ConflictException('Lệnh đã huỷ hoặc đã xong, không nhập lại bảng cắt được');
    }
    if (plan.steelIssues === 0 && plan.cutReimportAt == null) {
      throw new ConflictException('Lệnh này không còn cần nhập lại bảng cắt - tải lại danh sách');
    }
  }

  private async rejectIssued(productionInvoiceId: bigint): Promise<never> {
    await this.cutReimport.closeFinished(productionInvoiceId);
    throw new ConflictException(ISSUED_MESSAGE);
  }

  private async saveForInvoice(
    userId: string,
    access: PhoiStatsAccess,
    input: PreviewInput,
    save: { idempotencyKey: string; checkHash: string },
  ): Promise<CutImportSaveResult> {
    const { plan, row, contextInput } = await this.resolveReimport(access, input);
    const piId = plan.productionInvoiceId;
    const anchor = row.anchor;
    const saved = await this.prisma.$transaction(async (tx) => {
      await lockBusinessKey(tx, `cut-import:pi:${piId}`);
      const again = await tx.cuttingProposal.findUnique({
        where: { idempotencyKey: save.idempotencyKey },
        select: { id: true },
      });
      if (again) return { id: again.id, replay: true };
      // Đọc lại sau khi khoá: người khác vừa lưu, vừa xuất sắt hoặc lệnh vừa đổi. Giờ của bảng lấy TRƯỚC khi đọc: lệnh đổi trong lúc
      // đang lưu thì dấu "cần nhập lại" mới hơn bảng, bảng không được coi là đã nhập xong.
      await lockPiForPlan(tx, piId);
      const requestedAt = new Date();
      const fresh = await loadReimportPlan(tx, piId);
      if (!fresh) throw new NotFoundException('Không tìm thấy lệnh sản xuất');
      this.assertReimportOpen(fresh);
      if (fresh.steelIssues > 0) throw new ConflictException(ISSUED_MESSAGE);
      assertNoPendingSlip(fresh);
      const freshRow = selectReimportRow(fresh, input.target);
      const { built, check } = await this.checkForSave(
        tx,
        reimportContext(fresh, freshRow, contextInput.workshop),
        input,
        save.checkHash,
      );
      // Bảng nhập lại trước đó chưa duyệt được thì bảng này thay.
      await tx.cuttingProposal.updateMany({
        where: {
          ...anchorWhere(anchor),
          source: CutPlanSource.IMPORT,
          status: CuttingProposalStatus.DRAFT,
          items: { none: {} },
        },
        data: { status: CuttingProposalStatus.SUPERSEDED },
      });
      const created = await tx.cuttingProposal.create({
        data: {
          productionInvoiceId: anchor.productionInvoiceId,
          productionOrderId: anchor.productionOrderId,
          requestedById: userId,
          requestedAt,
          idempotencyKey: save.idempotencyKey,
          source: CutPlanSource.IMPORT,
          importInfo: this.importInfo(
            input,
            check,
            contextInput.workshop,
            freshRow.orders.map((o) => ({
              skuCode: o.skuCode,
              skuName: o.skuName,
              quantity: o.quantity,
            })),
          ),
          solverOptions: { workshopId: contextInput.workshop.id.toString() },
        },
        select: { id: true },
      });
      await this.writeResult(tx, created.id, built, check);
      return { id: created.id, replay: false };
    }, SAVE_TX_OPTIONS);

    if (saved.replay) return (await this.findSaved(save.idempotencyKey))!;
    this.proposals.publishImportSaved(saved.id, userId);
    const approvedBefore = await this.prisma.cuttingProposal.count({
      where: {
        ...anchorWhere(anchor),
        id: { not: saved.id },
        status: CuttingProposalStatus.APPROVED,
      },
    });
    try {
      // Hạ cả dòng mua đã ký theo bảng cũ, kể cả khi bảng đó đã bị thay từ trước (lệnh đang không còn bảng nào).
      await this.proposals.approve(saved.id.toString(), userId, { lowerSignedOnDrop: true });
    } catch (error) {
      if (error instanceof ImportOutdatedException) {
        await this.dropOutdated(saved.id, piId, userId);
        throw error;
      }
      const now = await this.prisma.cuttingProposal.findUnique({
        where: { id: saved.id },
        select: { status: true },
      });
      if (now?.status === CuttingProposalStatus.SUPERSEDED) {
        await this.dropOutdated(saved.id, piId, userId);
        throw new ConflictException(REPLACED_WHILE_SAVING_MESSAGE);
      }
      this.logger.error(`Duyệt bảng cắt ${saved.id} thất bại: ${(error as Error).message}`);
      await this.proposals.notifyAutoApproveFailed(saved.id, error, {
        oldPlanKept: approvedBefore > 0,
      });
      // Lỗi có câu rõ (đoạn dư vừa bị lệnh khác lấy, lẫn dài cây...): duyệt lại y bảng này thường vẫn lỗi. Lỗi hệ thống thì duyệt lại là được.
      throw new SavedButNotApproved(
        error instanceof HttpException
          ? `Đã lưu bảng cắt nhưng chưa duyệt được: ${error.message}. Sửa rồi nhập lại bảng cắt, hoặc xử lý xong thì Admin bấm "Tạo lại" ở Lệnh sản xuất`
          : 'Đã lưu bảng cắt nhưng chưa duyệt được do lỗi hệ thống. Không cần nhập lại - Admin bấm "Tạo lại" ở Lệnh sản xuất để duyệt',
      );
    }
    return { id: saved.id.toString(), status: 'ORDERED' };
  }

  /**
   * Bảng vừa lưu đã cũ ngay lúc duyệt: bỏ bảng và mã gửi lại (gửi lại cùng mã không được trả về bảng đã bỏ). Lệnh đã xuất sắt / đã xong
   * thì bỏ luôn dấu cần nhập lại.
   */
  private async dropOutdated(id: bigint, piId: bigint, userId: string): Promise<void> {
    await this.prisma.cuttingProposal.updateMany({
      where: {
        id,
        status: { in: [CuttingProposalStatus.DRAFT, CuttingProposalStatus.SUPERSEDED] },
      },
      data: { status: CuttingProposalStatus.SUPERSEDED, idempotencyKey: null },
    });
    this.proposals.publishImportSaved(id, userId);
    const plan = await loadReimportPlan(this.prisma, piId);
    if (plan && isReimportOver(plan)) await this.cutReimport.closeFinished(piId);
  }

  async list(userId: string): Promise<CutImportHistoryRow[]> {
    const access = await this.requireAccess(userId);
    const rows = await this.prisma.cuttingProposal.findMany({
      where: importedBy(access),
      orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }],
      take: HISTORY_LIMIT,
      select: {
        id: true,
        status: true,
        requestedAt: true,
        requestedById: true,
        requestedBy: { select: { firstName: true, lastName: true, username: true } },
        productionOrderId: true,
        productionInvoiceId: true,
        productionOrder: {
          select: { productionInvoiceItem: { select: { productionInvoiceId: true } } },
        },
        solverOptions: true,
        importInfo: true,
        totalBarsAll: true,
        wastePercentage: true,
        _count: { select: { items: true } },
      },
    });
    const piOf = (r: (typeof rows)[number]) =>
      r.productionInvoiceId ?? r.productionOrder?.productionInvoiceItem.productionInvoiceId ?? null;
    const codes = await loadLenhDisplayCodes(
      this.prisma,
      rows.map(piOf).filter((id): id is bigint => id != null),
    );
    return rows.map((row) => {
      const info = row.importInfo as unknown as StoredImportInfo | null;
      const status = historyStatus(row);
      const piId = piOf(row);
      return {
        id: row.id.toString(),
        createdAt: row.requestedAt.toISOString(),
        createdByName: personName(row.requestedBy),
        workshopName: info?.workshopName ?? '',
        items: info?.items ?? [],
        fileNames: info?.fileNames ?? [],
        totalBars: row.totalBarsAll ?? 0,
        wastePct: row.wastePercentage?.toNumber() ?? 0,
        extraSegments: extraSegmentsOf(info),
        status,
        invoiceCode: piId != null ? (codes.get(piId.toString()) ?? null) : null,
        returnReason: returnReasonOf(row.solverOptions),
        canDelete:
          (access.isAdmin || row.requestedById === userId) &&
          (status === 'WAITING' || status === 'NOT_APPLIED'),
      };
    });
  }

  /** Xem lại 1 bảng đã nhập, kể cả bảng đã lên lệnh / bị trả lại. Thống kê không có quyền xem phương án cắt nên đi đường này. */
  async detail(userId: string, id: string): Promise<CuttingProposalResponseDto> {
    const access = await this.requireAccess(userId);
    const row = await this.loadImported(id);
    const workshopId = (row.solverOptions as { workshopId?: string } | null)?.workshopId;
    assertWorkshopScope(access, workshopId ? BigInt(workshopId) : null);
    return this.proposals.findOne(id);
  }

  async remove(userId: string, id: string): Promise<void> {
    const access = await this.requireAccess(userId);
    const row = await this.loadImported(id);
    const workshopId = (row.solverOptions as { workshopId?: string } | null)?.workshopId;
    assertWorkshopScope(access, workshopId ? BigInt(workshopId) : null);
    if (!access.isAdmin && row.requestedById !== userId) {
      throw new ForbiddenException('Chỉ người nhập hoặc Admin được xoá bảng cắt này');
    }
    if (row.productionOrderId == null && row.productionInvoiceId == null) {
      await this.proposals.discardBatchSolve(id, { imported: true });
      return;
    }
    const { count } =
      row._count.items === 0
        ? await this.prisma.cuttingProposal.updateMany({
            where: { id: row.id, status: CuttingProposalStatus.DRAFT },
            data: { status: CuttingProposalStatus.SUPERSEDED },
          })
        : { count: 0 };
    if (count === 0) {
      throw new ConflictException('Bảng cắt đã lên lệnh hoặc đã được thay - không xoá được');
    }
    await this.proposals.closeApproveFailedNotice(row);
    this.proposals.publishImportSaved(row.id, userId);
  }

  private async loadImported(id: string) {
    const row = await this.prisma.cuttingProposal.findUnique({
      where: { id: parseBigIntId(id) },
      select: {
        id: true,
        source: true,
        requestedById: true,
        productionOrderId: true,
        productionInvoiceId: true,
        solverOptions: true,
        _count: { select: { items: true } },
      },
    });
    if (!row || row.source !== CutPlanSource.IMPORT) {
      throw new NotFoundException('Không tìm thấy bảng cắt');
    }
    return row;
  }
}

function assertNoPendingSlip(plan: ReimportPlan): void {
  if (plan.pendingSlips.length > 0) {
    throw new ConflictException(pendingSlipMessage(plan.pendingSlips));
  }
}

/** Nạp lại định mức, hoặc người khác lưu bảng mới hơn, chen giữa lúc lưu và lúc duyệt. */
const REPLACED_WHILE_SAVING_MESSAGE =
  'Bảng cắt vừa lưu đã bị bỏ vì lệnh đổi hoặc có bảng mới hơn - tải lại rồi xem lệnh còn cần nhập lại không';

/** Đã lưu nhưng duyệt lỗi: không được thay bằng kết quả "gửi lại". */
class SavedButNotApproved extends ConflictException {}
