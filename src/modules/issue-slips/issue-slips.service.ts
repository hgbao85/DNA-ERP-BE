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
import { warehouseNameOf } from '../../common/utils/warehouse-label.util';
import {
  IssueSlipLineKind,
  IssueSlipStatus,
  MfgStage,
  Prisma,
  StockLedgerRefType,
} from '../../generated/prisma/client';
import { MATERIAL_GROUP_SYSTEM_KEYS } from '../../common/constants/material-group-system-keys.constant';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import { allocatePackCoverage, assertWholeQty, fmtVnQty } from '../../common/utils/count-qty.util';
import {
  DEFAULT_COUNTABLE_UNITS,
  isSteelBarMaterial,
  isWholeQty,
  materialRoundsUp,
} from '../../common/utils/countable-unit.util';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import {
  assertItemNotCancelled,
  assertOrderNotCancelled,
} from '../../common/utils/floor-gate.util';
import { loadLenhDisplayCodes } from '../../common/utils/lenh-code.util';
import { loadBomOptionExclusions } from '../bom-revisions/bom-option.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { isFamilyScope, warehouseFamilyOf } from '../../common/utils/warehouse-family.util';
import { WarehouseLike, WorkshopWarehouseResolver } from '../stock/workshop-warehouse.util';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/realtime.service';
import {
  MaterialIssueRow,
  MaterialIssuesService,
  PreparedMaterialIssue,
} from '../material-issues/material-issues.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { NotificationsService } from '../notifications/notifications.service';
import { FloorAlertsService } from '../floor/floor-alerts.service';
import {
  PackagingIssueRow,
  PackagingIssuesService,
  PreparedPackagingIssue,
} from '../packaging-issues/packaging-issues.service';
import {
  AccessoryIssueRow,
  AccessoryIssuesService,
  PreparedAccessoryIssue,
} from '../accessory-issues/accessory-issues.service';
import {
  MaterialYieldIssueRow,
  MaterialYieldIssuesService,
  PreparedMaterialYieldIssue,
} from '../material-yield-issues/material-yield-issues.service';
import {
  MaterialYieldRecipeIssueRow,
  MaterialYieldRecipeIssuesService,
  PreparedMaterialYieldRecipeIssue,
} from '../material-yield-recipes/material-yield-recipe-issues.service';
import {
  PreparedWeavingMaterial,
  PreparedWeavingPiece,
  WeavingIssueRow,
  WeavingIssuesService,
} from '../weaving-issues/weaving-issues.service';
import {
  PreparedSteelIssue,
  SteelIssueRow,
  SteelIssuesService,
} from '../steel-issues/steel-issues.service';
import { CreateIssueSlipDto, IssueSlipLineDto, ListIssueSlipsQueryDto } from './dto/issue-slip.dto';
import {
  PreparedFrameHandover,
  PreparedSegmentHandover,
  STAGE_HANDOVER_DISABLED_MESSAGE,
  StageHandoverService,
} from '../stage-handover/stage-handover.service';
import { segmentCodeLabel } from '../../common/utils/segment-code.util';
import { PalletsService, PreparedSlipPallets } from '../pallets/pallets.service';
import { PALLET_SON_DISABLED_MESSAGE } from '../pallets/pallet-son.config';
import { allocateSlipCode } from './slip-code.util';
import {
  assertWorkshopUnchanged,
  lockPisForIssue,
  workshopsOfPis,
} from '../../common/utils/pi-workshop-lock.util';

const PRODUCTION_WAREHOUSE_CODE = 'PRODUCTION';
const STEEL_FAMILY = 'phoi-son-han';
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
// Xác nhận phiếu đã lập = hoàn tất việc đã phát sinh: miễn kiểm SKU tạm dừng (18/12/2026), chỉ còn cổng cấp lệnh. LẬP phiếu mới vẫn chặn.
const CONFIRM_GATE = { skuGate: false } as const;
const cleanUrls = (urls: string[]) => [...new Set(urls.map((u) => u.trim()).filter(Boolean))];

const SLIP_INCLUDE = {
  warehouse: { select: { code: true, name: true } },
  createdBy: { select: { firstName: true, lastName: true } },
  issuedBy: { select: { firstName: true, lastName: true } },
  weavingPoint: { select: { code: true, fullName: true } },
  pairedSlip: { select: { id: true, code: true, status: true } },
  lines: {
    orderBy: { id: 'asc' },
    include: {
      material: { select: { code: true, name: true, unit: true, issuePackQty: true } },
      piece: { select: { code: true, name: true } },
      // Pallet Sơn (24/11/2026): pallet nguồn của dòng xuất đan - in / tra cứu.
      palletLoads: { select: { pallet: { select: { code: true } } }, orderBy: { palletId: 'asc' } },
    },
  },
} satisfies Prisma.IssueSlipInclude;

const WEAVING_KINDS: IssueSlipLineKind[] = [
  IssueSlipLineKind.WEAVING_PIECE,
  IssueSlipLineKind.WEAVING_MATERIAL,
];

type SlipRow = Prisma.IssueSlipGetPayload<{ include: typeof SLIP_INCLUDE }>;

/** 1 dòng đã kiểm xong trước transaction - đủ để ghi trong transaction xác nhận. */
type PreparedLine =
  | { lineId: bigint; kind: 'STEEL'; prepared: PreparedSteelIssue }
  | { lineId: bigint; kind: 'CONSUMABLE'; prepared: PreparedMaterialIssue }
  | {
      lineId: bigint;
      kind: 'SHARED';
      materialId: bigint;
      warehouseId: bigint;
      qty: number;
      /** Vật tư đánh dấu "Xuất dùng chung": lấy theo tồn thật, bỏ qua phần giữ theo lệnh. */
      fromPhysicalStock: boolean;
    }
  | { lineId: bigint; kind: 'WEAVING_PIECE'; prepared: PreparedWeavingPiece }
  | { lineId: bigint; kind: 'WEAVING_MATERIAL'; prepared: PreparedWeavingMaterial }
  | { lineId: bigint; kind: 'PACKAGING'; prepared: PreparedPackagingIssue }
  | { lineId: bigint; kind: 'ACCESSORY'; prepared: PreparedAccessoryIssue }
  | { lineId: bigint; kind: 'MATERIAL_YIELD'; prepared: PreparedMaterialYieldIssue }
  | { lineId: bigint; kind: 'MATERIAL_YIELD_RECIPE'; prepared: PreparedMaterialYieldRecipeIssue }
  | { lineId: bigint; kind: 'SEGMENT_HANDOVER'; prepared: PreparedSegmentHandover }
  | { lineId: bigint; kind: 'FRAME_HANDOVER'; prepared: PreparedFrameHandover };

/** Dòng phiếu sau khi kiểm (lúc tạo phiếu) - kèm kho thật của dòng để bắt "mỗi phiếu chỉ 1 kho". */
interface CheckedLine {
  dto: IssueSlipLineDto;
  materialId: bigint | null;
  pieceId: bigint | null;
  warehouseId: bigint;
  productionInvoiceId: bigint | null;
  productionOrderId: bigint | null;
  recipeId?: bigint | null;
  /** Dòng "Dùng chung" của vật tư đánh dấu "Xuất dùng chung" - kiểm tồn thật ngay lúc lập phiếu. */
  sharedFromPhysicalStock?: boolean;
  /** Dòng mảnh xuất đan - kiểm trần trong transaction tạo phiếu. */
  weavingPiece?: PreparedWeavingPiece;
  /** Dòng đóng gói / vật tư kèm đan - kiểm tồn khả dụng ngay lúc lập phiếu (RPK.2). */
  packaging?: PreparedPackagingIssue;
  /** Phụ kiện theo lệnh (12/12/2026) - kiểm tồn khả dụng ngay lúc lập phiếu như đóng gói. */
  accessory?: PreparedAccessoryIssue;
  /** Vật tư tiêu hao Hàn / Sơn theo lệnh - kiểm trần định mức trừ phiếu chờ ký lúc lập (rà soát 18/12/2026). */
  consumable?: PreparedMaterialIssue;
  /** Vật tư TP theo lệnh - kiểm trần định mức trừ phiếu chờ ký lúc lập (rà soát 18/12/2026). */
  materialYield?: PreparedMaterialYieldIssue;
  /** Vật tư TP theo công thức (chân nhôm) - kiểm trần định mức trừ phiếu chờ ký lúc lập (rà soát 18/12/2026, sau QA). */
  materialYieldRecipe?: PreparedMaterialYieldRecipeIssue;
  /** Sắt - kiểm trần giữ chỗ / chiều dài trừ phiếu chờ ký lúc lập (rà soát 19/12/2026). */
  steel?: PreparedSteelIssue;
  weavingMaterial?: PreparedWeavingMaterial;
  /** Giao nhận giữa tổ - kiểm trần trong transaction tạo phiếu. */
  segmentHandover?: PreparedSegmentHandover;
  frameHandover?: PreparedFrameHandover;
  /** Pallet Sơn: pallet Sơn xong của dòng xuất đan - gắn vào dòng trong transaction tạo phiếu. */
  slipPallets?: PreparedSlipPallets;
}

/** Phiếu xuất đan: điểm đan + (phiếu vật tư) phiếu mảnh cùng chuyến. */
interface WeavingHeader {
  weavingPointId: bigint;
  weavingPointName: string;
  pairedSlipId: bigint | null;
}

/** Rà soát 18/12/2026: trần định mức của 1 dòng phiếu XK (xem IssueSlipsService.slipQuotaOf). */
interface SlipQuota {
  key: string;
  materialId: bigint;
  /** Câu báo: "<vật tư>: <basis> còn xuất N" - mặc định "theo định mức" (sắt: theo giữ chỗ / theo chiều dài cây). */
  basis?: string;
  /** Câu thêm khi trần (chưa trừ phiếu chờ ký) đã về 0 - nói rõ vì sao không còn gì để lập. */
  emptyHint?: string;
  draftWhere: Prisma.IssueSlipLineWhereInput;
  /** onThisSlip: số đã lập ở các dòng trên của chính phiếu này, theo khoá trần. */
  remaining: (tx: PrismaTx, onThisSlip: ReadonlyMap<string, number>) => Promise<number>;
}

/** Làm tròn 4 số lẻ (số vật tư có thể lẻ) - tránh lệch dấu phẩy động khi cộng nhiều phiếu. */
const round4Qty = (n: number) => Math.round(n * 10_000) / 10_000;

const fullName = (u: { firstName: string; lastName: string } | null) =>
  u ? `${u.lastName} ${u.firstName}`.trim() : null;

/**
 * Phiếu xuất kho XK-yymmdd-NNN. Gồm xuất sắt cho Phôi và xuất vật tư tiêu hao
 * Hàn/Sơn, thêm dòng "Dùng chung" (không theo lệnh, chỉ lấy từ tồn chưa giữ).
 *
 * 2 bước: tạo phiếu (kiểm từng dòng, cấp số, CHƯA trừ tồn) -> in -> người nhận ký -> thủ kho tải
 * ảnh phiếu đã ký và "Xác nhận xuất" - lúc đó mới trừ tồn MỌI dòng trong 1 transaction (dùng lõi
 * createInTx của SteelIssuesService/MaterialIssuesService, giữ nguyên mọi chốt cũ: giữ chỗ, tồn khả
 * dụng, định mức, ưu tiên SKU sớm YC11). Một dòng hỏng thì cả phiếu không xuất. Khoá cứng: route
 * xuất từng dòng cũ đã gỡ, không còn đường xuất nào thiếu ảnh (V4-1).
 */
@Injectable()
export class IssueSlipsService {
  private readonly logger = new Logger(IssueSlipsService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly steelIssues: SteelIssuesService,
    private readonly materialIssues: MaterialIssuesService,
    private readonly stockLedger: StockLedgerService,
    private readonly reservations: StockReservationsService,
    private readonly realtime: RealtimeService,
    private readonly weaving: WeavingIssuesService,
    private readonly notifications: NotificationsService,
    private readonly packaging: PackagingIssuesService,
    private readonly materialYield: MaterialYieldIssuesService,
    private readonly materialYieldRecipe: MaterialYieldRecipeIssuesService,
    private readonly floorAlerts: FloorAlertsService,
    // Giao nhận giữa tổ (24/11/2026) - dòng SEGMENT_HANDOVER / FRAME_HANDOVER. @Optional: tắt công tắc thì không dùng tới.
    @Optional() private readonly stageHandover?: StageHandoverService,
    // Pallet Sơn (24/11/2026) - dòng xuất đan quét pallet. @Optional: tắt công tắc thì không gắn pallet nào.
    @Optional() private readonly pallets?: PalletsService,
    // Phụ kiện theo lệnh (12/12/2026) - dòng ACCESSORY. @Optional để test cũ dựng service không có vẫn chạy.
    @Optional() private readonly accessory?: AccessoryIssuesService,
    // Danh sách đơn vị đếm (22/12/2026) - kiểm số xuất nguyên. @Optional để test cũ dựng service không có vẫn chạy (dùng danh sách mặc định).
    @Optional() private readonly countableUnits?: CountableUnitsService,
  ) {}

  /**
   * Số lẻ hàng đếm (22/12/2026): dòng vật tư (trừ sắt, mảnh, giao nhận đoạn / khung) thuộc đơn vị đếm thì số xuất phải nguyên.
   * Chạy NGOÀI transaction (đơn vị vật tư đọc tĩnh), chỉ truy vấn khi có dòng lẻ. `confirm`: phiếu nháp lập trước quy định
   * còn số lẻ -> báo huỷ và lập lại (không xuất ra tồn lẻ mới). Không kiểm trong postEntry (dùng chung chuyển kho, đoạn, mảnh).
   */
  private async assertWholeIssueQuantities(
    lines: { kind: string; materialId: bigint | null; qty: number }[],
    mode: 'create' | 'confirm',
  ): Promise<void> {
    const SKIP: string[] = [
      IssueSlipLineKind.STEEL,
      IssueSlipLineKind.WEAVING_PIECE,
      IssueSlipLineKind.SEGMENT_HANDOVER,
      IssueSlipLineKind.FRAME_HANDOVER,
    ];
    const fractional = lines.filter(
      (l) => l.materialId != null && !SKIP.includes(l.kind) && !isWholeQty(l.qty),
    );
    if (fractional.length === 0) return;
    const list = this.countableUnits ? await this.countableUnits.list() : DEFAULT_COUNTABLE_UNITS;
    const materials = await this.prisma.material.findMany({
      where: { id: { in: [...new Set(fractional.map((l) => l.materialId as bigint))] } },
      select: {
        id: true,
        code: true,
        unit: true,
        purchaseRoundUp: true,
        steelSubGroup: true,
        materialGroup: { select: { systemKey: true } },
      },
    });
    const byId = new Map(materials.map((m) => [m.id.toString(), m]));
    for (const l of fractional) {
      const m = byId.get((l.materialId as bigint).toString());
      if (!m) continue;
      const countable = materialRoundsUp(
        {
          unit: m.unit,
          purchaseRoundUp: m.purchaseRoundUp,
          isSteelBar: isSteelBarMaterial({
            groupSystemKey: m.materialGroup?.systemKey,
            steelSubGroup: m.steelSubGroup,
          }),
        },
        list,
      );
      if (!countable) continue;
      if (mode === 'confirm') {
        throw new BadRequestException(
          `Phiếu lập trước khi áp quy định số nguyên: ${m.code} đang ghi ${fmtVnQty(l.qty)}. Huỷ phiếu và lập lại với số nguyên.`,
        );
      }
      assertWholeQty({ qty: l.qty, countable, label: m.code, unit: m.unit });
    }
  }

  /** Vật tư đánh dấu "Xuất dùng chung" (28/12/2026) không xuất theo lệnh nữa - chặn ở lúc LẬP; phiếu chờ ký lập trước đó vẫn xác nhận được. */
  private async assertNotSharedIssueMaterials(
    lines: { kind: string; materialId: bigint | null }[],
  ): Promise<void> {
    const PER_ORDER: string[] = [
      IssueSlipLineKind.PACKAGING,
      IssueSlipLineKind.ACCESSORY,
      IssueSlipLineKind.CONSUMABLE,
    ];
    const ids = lines
      .filter((l) => l.materialId != null && PER_ORDER.includes(l.kind))
      .map((l) => l.materialId as bigint);
    if (ids.length === 0) return;
    const materials = await this.prisma.material.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { code: true, sharedIssue: true },
    });
    const shared = materials.filter((m) => m.sharedIssue);
    if (shared.length > 0) {
      throw new BadRequestException(
        `Vật tư ${shared.map((m) => m.code).join(', ')} xuất dùng chung, không xuất theo lệnh - thêm bằng dòng "Dùng chung"`,
      );
    }
  }

  async create(dto: CreateIssueSlipDto, userId: string, scope: string | null) {
    const header = await this.checkWeavingHeader(dto);
    // Người nhận bắt buộc (chạy thử 04/12): phiếu xuất đan lấy tên điểm đan, phiếu khác phải nhập. Chặn trước khi cấp số.
    const recipientName = dto.recipientName?.trim() || header?.weavingPointName?.trim() || '';
    if (!recipientName) throw new BadRequestException('Nhập người nhận');
    const checked: CheckedLine[] = [];
    for (const line of dto.lines) checked.push(await this.checkLine(line, scope, header));
    await this.assertWholeIssueQuantities(
      checked.map((c) => ({ kind: c.dto.kind, materialId: c.materialId, qty: c.dto.qty })),
      'create',
    );
    await this.assertNotSharedIssueMaterials(
      checked.map((c) => ({ kind: c.dto.kind, materialId: c.materialId })),
    );
    if (header) this.assertNoDuplicateWeavingLines(checked);
    this.assertNoDuplicateHandoverLines(checked);
    const warehouseIds = new Set(checked.map((c) => c.warehouseId.toString()));
    if (warehouseIds.size > 1) {
      throw new BadRequestException(
        'Mỗi phiếu xuất chỉ cho một kho - các vật tư đã chọn nằm ở nhiều kho khác nhau, tách thành nhiều phiếu',
      );
    }

    const slipId = await this.prisma.$transaction(
      async (tx) => {
        // Phiếu mảnh xuất đan: chặn vượt định mức / số mảnh còn ở kho ngay lúc cấp số (tính cả
        // phiếu chờ ký khác).
        // Giao nhận giữa tổ: trần giao (tồn kho Phôi / Hàn trừ phiếu chờ ký khác) - khoá ô / dòng tồn theo thứ
        // tự cố định giữa các dòng để 2 phiếu lập cùng lúc không khoá chéo.
        for (const c of [...checked].sort((a, b) =>
          this.handoverSortKey(a).localeCompare(this.handoverSortKey(b)),
        )) {
          if (c.segmentHandover) {
            await this.handover().assertSegmentCapInTx(tx, c.segmentHandover, null);
          }
          if (c.frameHandover) await this.handover().assertFrameCapInTx(tx, c.frameHandover, null);
        }
        // Rà soát 18/12/2026: đóng gói / phụ kiện / vật tư tiêu hao / vật tư TP - trần định mức trừ phiếu chờ ký khác (trước chỉ
        // kiểm lúc xác nhận nên lập được 2 phiếu cho cùng 1 số, phiếu sau ký giấy rồi mới bị chặn).
        await this.assertSlipQuotasInTx(tx, checked);
        const steelOnSlip = new Map<string, number>();
        const otherOnSlip = new Map<string, number>();
        const packOnSlip = new Map<string, number>();
        for (const c of checked) {
          if (c.steel) {
            const k = `${c.steel.warehouse.id}:${c.steel.materialId}:${c.steel.barLengthMm}`;
            await this.steelIssues.assertStockForSlip(
              tx,
              c.steel,
              c.dto.qty,
              steelOnSlip.get(k) ?? 0,
            );
            steelOnSlip.set(k, (steelOnSlip.get(k) ?? 0) + c.dto.qty);
          }
          // Vật tư xuất dùng chung: báo thiếu tồn ngay lúc lập, khỏi in và ký phiếu rồi mới bị chặn.
          if (c.sharedFromPhysicalStock && c.materialId != null) {
            const k = `${c.warehouseId}:${c.materialId}`;
            const before = otherOnSlip.get(k) ?? 0;
            const left = round4(
              (await this.physicalStockLeft(tx, c.warehouseId, c.materialId)) - before,
            );
            if (c.dto.qty > left) await this.throwSharedShort(tx, c.materialId, left, c.dto.qty);
            otherOnSlip.set(k, before + c.dto.qty);
          }
          if (c.weavingPiece) await this.weaving.assertPieceCapInTx(tx, c.weavingPiece, null);
          // RPK.2: đóng gói + vật tư kèm đan kiểm tồn cả lúc lập (trước đây chỉ lúc xác nhận - lập
          // được phiếu khi kho = 0).
          // Rà soát 18/12 N3 (21/12/2026): 2 dòng cùng (kho, vật tư) trên 1 phiếu (2 SKU, hoặc đóng gói + phụ kiện) dùng chung
          // 1 ô tồn - cộng dồn như dòng sắt, không thì lập được phiếu tổng vượt tồn rồi mới 409 lúc xác nhận.
          if (c.packaging) {
            const k = `${c.packaging.sourceWarehouse.id}:${c.packaging.materialBigId}`;
            await this.packaging.assertStockForSlip(tx, c.packaging, otherOnSlip.get(k) ?? 0);
            otherOnSlip.set(k, (otherOnSlip.get(k) ?? 0) + c.packaging.dto.issuedQty);
          }
          if (c.accessory) {
            const k = `${c.accessory.sourceWarehouse.id}:${c.accessory.materialBigId}`;
            await this.accessoryOrThrow().assertStockForSlip(
              tx,
              c.accessory,
              otherOnSlip.get(k) ?? 0,
            );
            otherOnSlip.set(k, (otherOnSlip.get(k) ?? 0) + c.accessory.issuedQty);
          }
          if (c.weavingMaterial) {
            const m = c.weavingMaterial;
            const k = `${m.order.id}:${m.materialId}`;
            const before = m.packQty ? (packOnSlip.get(k) ?? 0) : 0;
            await this.weaving.assertMaterialCapInTx(tx, m, null, before);
            packOnSlip.set(k, before + m.qty);
            await this.weaving.assertMaterialStockForSlip(tx, c.weavingMaterial);
          }
        }
        const code = await allocateSlipCode(tx, 'XK');
        const slip = await tx.issueSlip.create({
          data: {
            code,
            warehouseId: checked[0].warehouseId,
            recipientName,
            note: dto.note?.trim() || null,
            createdById: userId,
            weavingPointId: header?.weavingPointId ?? null,
            pairedSlipId: header?.pairedSlipId ?? null,
            lines: {
              create: checked.map((c) => ({
                kind: c.dto.kind,
                materialId: c.materialId,
                pieceId: c.pieceId,
                recipeId: c.recipeId ?? null,
                productionInvoiceId: c.productionInvoiceId,
                productionOrderId: c.productionOrderId,
                stage: c.dto.kind === IssueSlipLineKind.CONSUMABLE ? c.dto.stage : null,
                barLengthMm: c.dto.kind === IssueSlipLineKind.STEEL ? c.dto.barLengthMm : null,
                qty: c.dto.qty,
                note: c.dto.note?.trim() || null,
                ...(c.segmentHandover
                  ? {
                      stage: c.segmentHandover.stage,
                      segmentSpecId: c.segmentHandover.segmentSpecId,
                      segmentSteps: c.segmentHandover.segmentSteps,
                    }
                  : {}),
                ...(c.frameHandover ? { stage: MfgStage.SON } : {}),
              })),
            },
          },
        });
        // Pallet Sơn: gắn pallet vào dòng xuất đan (1 dòng / SKU + mảnh trên phiếu - assertNoDuplicateWeavingLines) - khoá dòng
        // pallet SAU các khoá trần ở trên.
        const palletLines = checked.filter((c) => c.slipPallets);
        if (palletLines.length > 0) {
          const lines = await tx.issueSlipLine.findMany({
            where: { slipId: slip.id, kind: IssueSlipLineKind.WEAVING_PIECE },
            select: { id: true, productionOrderId: true, pieceId: true },
          });
          await this.palletsOrThrow().attachToLinesInTx(
            tx,
            palletLines.map((c) => {
              const line = lines.find(
                (l) => l.productionOrderId === c.productionOrderId && l.pieceId === c.pieceId,
              );
              if (!line) throw new ConflictException('Không tìm thấy dòng xuất đan vừa tạo');
              return { prepared: c.slipPallets!, lineId: line.id };
            }),
          );
        }
        return slip.id;
      },
      { timeout: 20_000 },
    );
    this.publish(slipId, 'CREATED', userId);
    if (header) {
      await this.syncWeavingNotices(header.pairedSlipId ?? slipId);
      this.publishWeaving(slipId, userId);
    }
    return this.findOne(slipId.toString());
  }

  /**
   * Rà soát 18/12/2026: dòng theo định mức (đóng gói, phụ kiện, vật tư tiêu hao Hàn / Sơn, vật tư TP) - số lập phiếu không vượt số
   * còn xuất theo định mức trừ số đang nằm trên phiếu chờ ký khác (và dòng trước của chính phiếu này). Giữ đúng khoá của bước xác
   * nhận (createInTx) theo thứ tự khoá tăng dần để 2 phiếu lập cùng lúc không khoá chéo. Trần ở bước xác nhận giữ nguyên.
   */
  /**
   * Rà soát 18/12/2026: trần định mức của 1 dòng phiếu theo loại (đóng gói, phụ kiện, tiêu hao Hàn / Sơn, vật tư TP, vật tư TP theo công
   * thức) - khoá nghiệp vụ (cùng khoá createInTx), vật tư (để xếp thứ tự khoá), điều kiện tìm dòng chờ ký cùng trần, và số còn xuất.
   * Dòng không theo định mức -> null.
   */
  private slipQuotaOf(kind: string, prepared: unknown): SlipQuota[] {
    const DRAFT = { status: IssueSlipStatus.DRAFT };
    if (kind === IssueSlipLineKind.STEEL) {
      // Rà soát 19/12/2026 (phiếu sắt lập trùng): (1) tổng giữ chỗ còn lại của (lệnh, loại sắt) - phương án duyệt trước mốc giữ chỗ
      // thì không có; (2) số cây từng chiều dài khi phương án có cây lẻ / nhiều chiều dài (cùng assertLengthCap của bước xác nhận).
      const p = prepared as PreparedSteelIssue;
      const base = {
        kind,
        productionInvoiceId: p.productionInvoiceId,
        materialId: p.materialId,
        slip: DRAFT,
      };
      const out: SlipQuota[] = [];
      if (p.isPostCutover) {
        out.push({
          key: `steel-slip:${p.productionInvoiceId}:${p.materialId}`,
          materialId: p.materialId,
          basis: 'theo giữ chỗ của lệnh',
          // Rà soát 19/12 (L3): lệnh chưa có giữ chỗ nào thì nói rõ vì sao, không chỉ 'còn xuất 0 - tối đa 0'.
          emptyHint:
            'Lệnh chưa có sắt loại này giữ chỗ (chưa mua về, hoặc đang giữ ở kho xưởng khác) - hàng về rồi mới lập phiếu.',
          draftWhere: base,
          remaining: (tx) =>
            this.steelIssues.slipRemainingByReservationInTx(
              tx,
              p.productionInvoiceId,
              p.materialId,
            ),
        });
        // 19/12 (thử sống): giữ chỗ dùng được cho ĐÚNG chiều dài cây ở kho xuất (cùng drainPool lúc xác nhận) - chiều dài chưa mua
        // về / giữ ở kho khác thì chặn ngay lúc lập, không để phiếu treo không xác nhận được mà còn chiếm tổng giữ chỗ.
        out.push({
          key: `steel-slip:${p.productionInvoiceId}:${p.materialId}:res:${p.barLengthMm}`,
          materialId: p.materialId,
          basis: `theo giữ chỗ cây ${p.barLengthMm}mm ở ${p.warehouse.code}`,
          emptyHint: `Kho chưa có cây ${p.barLengthMm}mm giữ cho lệnh này (chưa mua về, đang giữ ở kho xưởng khác, hoặc phần giữ chỗ chung đã dành cho phiếu chờ ký chiều dài khác) - hàng về hoặc xác nhận / huỷ phiếu chờ ký kia rồi mới lập phiếu.`,
          draftWhere: { ...base, barLengthMm: p.barLengthMm },
          remaining: async (tx, onThisSlip) => {
            // Rà soát 19/12 (L1): cây chờ ký của chiều dài khác ở cùng kho (phiếu khác + dòng trên của phiếu này).
            const others = await tx.issueSlipLine.groupBy({
              by: ['barLengthMm'],
              where: {
                ...base,
                slip: { ...DRAFT, warehouseId: p.warehouse.id },
                barLengthMm: { not: p.barLengthMm },
              },
              _sum: { qty: true },
            });
            const pendingOtherByLength = new Map<number, number>();
            for (const o of others) {
              if (o.barLengthMm != null)
                pendingOtherByLength.set(o.barLengthMm, o._sum.qty?.toNumber() ?? 0);
            }
            const prefix = `steel-slip:${p.productionInvoiceId}:${p.materialId}:res:`;
            for (const [k, v] of onThisSlip) {
              if (!k.startsWith(prefix)) continue;
              const len = Number(k.slice(prefix.length));
              if (len !== p.barLengthMm)
                pendingOtherByLength.set(len, (pendingOtherByLength.get(len) ?? 0) + v);
            }
            return this.steelIssues.slipRemainingByReservationInTx(
              tx,
              p.productionInvoiceId,
              p.materialId,
              { stockLengthMm: p.barLengthMm, warehouseId: p.warehouse.id, pendingOtherByLength },
            );
          },
        });
      }
      if (p.lengthCap) {
        const cap = p.lengthCap;
        out.push({
          key: `steel-slip:${p.productionInvoiceId}:${p.materialId}:${p.barLengthMm}`,
          materialId: p.materialId,
          basis: `cây ${p.barLengthMm}mm theo phương án cắt`,
          draftWhere: { ...base, barLengthMm: p.barLengthMm },
          remaining: (tx) =>
            this.steelIssues.slipRemainingByLengthInTx(
              tx,
              p.productionInvoiceId,
              p.materialId,
              p.barLengthMm,
              cap,
            ),
        });
      }
      return out;
    }
    if (kind === IssueSlipLineKind.PACKAGING) {
      const p = prepared as PreparedPackagingIssue;
      return [
        {
          key: this.packaging.slipQuotaKey(p),
          materialId: p.materialBigId,
          draftWhere: {
            kind,
            productionOrderId: p.order.id,
            materialId: p.materialBigId,
            slip: DRAFT,
          },
          remaining: (tx) => this.packaging.remainingQuotaInTx(tx, p),
        },
      ];
    }
    if (kind === IssueSlipLineKind.ACCESSORY) {
      const p = prepared as PreparedAccessoryIssue;
      const svc = this.accessoryOrThrow();
      return [
        {
          key: svc.slipQuotaKey(p),
          materialId: p.materialBigId,
          draftWhere: {
            kind,
            productionOrderId: p.order.id,
            materialId: p.materialBigId,
            slip: DRAFT,
          },
          remaining: (tx) => svc.remainingQuotaInTx(tx, p),
        },
      ];
    }
    if (kind === IssueSlipLineKind.CONSUMABLE) {
      const p = prepared as PreparedMaterialIssue;
      return [
        {
          key: this.materialIssues.slipQuotaKey(p),
          materialId: p.materialBigId,
          draftWhere: {
            kind,
            productionOrderId: p.order.id,
            materialId: p.materialBigId,
            stage: p.dto.stage,
            slip: DRAFT,
          },
          remaining: (tx) => this.materialIssues.remainingQuotaInTx(tx, p),
        },
      ];
    }
    if (kind === IssueSlipLineKind.MATERIAL_YIELD) {
      const p = prepared as PreparedMaterialYieldIssue;
      return [
        {
          key: this.materialYield.slipQuotaKey(p),
          materialId: p.materialBigId,
          draftWhere: {
            kind,
            productionOrderId: p.order.id,
            materialId: p.materialBigId,
            slip: DRAFT,
          },
          remaining: (tx) => this.materialYield.remainingQuotaInTx(tx, p),
        },
      ];
    }
    if (kind === IssueSlipLineKind.MATERIAL_YIELD_RECIPE) {
      const p = prepared as PreparedMaterialYieldRecipeIssue;
      return [
        {
          key: this.materialYieldRecipe.slipQuotaKey(p),
          materialId: p.inputMaterial.id,
          draftWhere: { kind, productionInvoiceId: p.piId, recipeId: p.recipeBigId, slip: DRAFT },
          remaining: (tx) => this.materialYieldRecipe.remainingQuotaInTx(tx, p),
        },
      ];
    }
    return [];
  }

  /**
   * Rà soát 18/12/2026 (sau QA): khoá trần định mức theo MỘT thứ tự chung cho bước lập phiếu và bước xác nhận - theo vật tư rồi theo
   * khoá (cùng thứ tự vật tư mà xác nhận dùng để ghi dòng). Trước đây lập phiếu xếp theo chuỗi khoá, xác nhận theo vật tư -> 2 phiếu
   * chạm cùng vật tư có thể khoá chéo (Postgres báo deadlock, người lập nhận lỗi 500).
   */
  /**
   * Rà soát 18/12 (21/12/2026): dòng xuất đan chỉ kiểm "SKU đã huỷ" lúc chuẩn bị (ngoài transaction). Sếp duyệt huỷ SKU đúng khe giữa
   * chuẩn bị và xác nhận thì vẫn xuất mảnh / vật tư kèm cho SKU vừa huỷ. Khoá dòng lệnh SX (lượt duyệt huỷ khoá cùng dòng, FOR UPDATE)
   * rồi đọc lại trong transaction - cùng cách assertItemPiHasActiveFloorLocked của các loại dòng khác.
   */
  private async assertWeavingOrderNotCancelledInTx(
    tx: PrismaTx,
    order: { id: bigint; productionInvoiceItemId: bigint },
  ): Promise<void> {
    await tx.$queryRaw`SELECT "id" FROM "production_orders" WHERE "id" = ${order.id} FOR UPDATE`;
    await assertOrderNotCancelled(tx, order.id, 'xuất đan');
    await assertItemNotCancelled(tx, order.productionInvoiceItemId, 'xuất đan');
  }

  private async lockSlipQuotasInTx(tx: PrismaTx, quotas: readonly SlipQuota[]): Promise<void> {
    const seen = new Set<string>();
    const sorted = [...quotas].sort((a, b) => {
      const ma = a.materialId.toString().padStart(20, '0');
      const mb = b.materialId.toString().padStart(20, '0');
      if (ma !== mb) return ma < mb ? -1 : 1;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
    for (const q of sorted) {
      if (seen.has(q.key)) continue;
      seen.add(q.key);
      await lockBusinessKey(tx, q.key);
    }
  }

  /**
   * Rà soát 18/12/2026: dòng theo định mức - số lập phiếu không vượt số còn xuất theo định mức trừ số đang nằm trên phiếu chờ ký khác
   * (và dòng trước của chính phiếu này). Giữ đúng khoá của bước xác nhận (createInTx), xếp theo lockSlipQuotasInTx. Trần ở bước xác
   * nhận giữ nguyên.
   */
  private async assertSlipQuotasInTx(tx: PrismaTx, checked: CheckedLine[]): Promise<void> {
    const quotas: (SlipQuota & { c: CheckedLine })[] = [];
    for (const c of checked) {
      const prepared =
        c.packaging ?? c.accessory ?? c.consumable ?? c.materialYield ?? c.materialYieldRecipe;
      // Rà soát 19/12/2026: dòng sắt dùng prepared riêng (steel) - có thể có 2 trần (giữ chỗ + chiều dài).
      for (const q of this.slipQuotaOf(c.dto.kind, prepared ?? c.steel)) quotas.push({ ...q, c });
    }
    if (quotas.length === 0) return;
    await this.lockSlipQuotasInTx(tx, quotas);
    const onThisSlip = new Map<string, number>();
    for (const q of quotas) {
      const qty = q.c.dto.qty;
      const drafts = await tx.issueSlipLine.findMany({
        where: q.draftWhere,
        select: { qty: true, slip: { select: { code: true } } },
      });
      const onDraft = round4Qty(drafts.reduce((s, d) => s + d.qty.toNumber(), 0));
      const earlierOnSlip = round4Qty(onThisSlip.get(q.key) ?? 0);
      const remaining = round4Qty(await q.remaining(tx, onThisSlip));
      const max = round4Qty(Math.max(0, remaining - onDraft - earlierOnSlip));
      if (qty > max) {
        const m = await tx.material.findUnique({
          where: { id: q.materialId },
          select: { code: true },
        });
        const codes = [...new Set(drafts.map((d) => d.slip.code))];
        const parts = [
          onDraft > 0 ? `đang có ${onDraft} trên phiếu chờ ký ${codes.join(', ')}` : null,
          earlierOnSlip > 0 ? `${earlierOnSlip} ở dòng trên của chính phiếu này` : null,
        ].filter(Boolean);
        throw new ConflictException(
          `Vật tư ${m?.code ?? q.materialId}: ${q.basis ?? 'theo định mức'} còn xuất ${Math.max(0, remaining)}` +
            (parts.length ? `, ${parts.join(', ')}` : '') +
            ` - dòng này lập được tối đa ${max}, bạn nhập ${qty}.` +
            (codes.length ? ' Xác nhận hoặc huỷ phiếu chờ ký trước khi lập thêm.' : '') +
            (remaining <= 0 && q.emptyHint ? ` ${q.emptyHint}` : ''),
        );
      }
      onThisSlip.set(q.key, (onThisSlip.get(q.key) ?? 0) + qty);
    }
  }

  /**
   * Phiếu xuất đan: phiếu mảnh cần điểm đan; phiếu vật tư kèm cần phiếu mảnh cùng chuyến (lấy điểm
   * đan của phiếu đó). Phiếu không có dòng xuất đan trả null.
   */
  private async checkWeavingHeader(dto: CreateIssueSlipDto): Promise<WeavingHeader | null> {
    const kinds = new Set(dto.lines.map((l) => l.kind));
    const weavingKinds = WEAVING_KINDS.filter((k) => kinds.has(k));
    if (weavingKinds.length === 0) return null;
    if (kinds.size > 1) {
      throw new BadRequestException(
        'Phiếu xuất đan chỉ gồm 1 loại dòng: mảnh (kho giữ mảnh) hoặc vật tư kèm (kho Phụ kiện) - không trộn',
      );
    }
    if (kinds.has(IssueSlipLineKind.WEAVING_PIECE)) {
      if (!dto.weavingPointId) throw new BadRequestException('Phiếu xuất đan cần chọn điểm đan');
      const point = await this.prisma.weavingPoint.findUnique({
        where: { id: parseBigIntId(dto.weavingPointId) },
        select: { id: true, code: true, fullName: true },
      });
      if (!point) throw new NotFoundException(`Không tìm thấy điểm đan ${dto.weavingPointId}`);
      return {
        weavingPointId: point.id,
        weavingPointName: point.fullName?.trim() || point.code,
        pairedSlipId: null,
      };
    }
    if (!dto.pairedSlipId) {
      throw new BadRequestException('Phiếu vật tư kèm đan cần chọn phiếu mảnh đi cùng chuyến');
    }
    const paired = await this.prisma.issueSlip.findUnique({
      where: { id: parseBigIntId(dto.pairedSlipId) },
      select: {
        id: true,
        code: true,
        status: true,
        weavingPointId: true,
        weavingPoint: { select: { code: true, fullName: true } },
        lines: { select: { kind: true, productionOrderId: true, pieceId: true } },
      },
    });
    if (
      !paired?.weavingPointId ||
      !paired.weavingPoint ||
      !paired.lines.some((l) => l.kind === IssueSlipLineKind.WEAVING_PIECE)
    ) {
      throw new BadRequestException(`Phiếu ${dto.pairedSlipId} không phải phiếu mảnh xuất đan`);
    }
    if (paired.status === IssueSlipStatus.CANCELLED) {
      throw new ConflictException(`Phiếu mảnh ${paired.code} đã huỷ`);
    }
    const pieceKeys = new Set(
      paired.lines
        .filter((l) => l.kind === IssueSlipLineKind.WEAVING_PIECE)
        .map((l) => `${l.productionOrderId}:${l.pieceId}`),
    );
    for (const l of dto.lines) {
      const key = `${l.productionOrderId ? parseBigIntId(l.productionOrderId) : ''}:${l.pieceId ? parseBigIntId(l.pieceId) : ''}`;
      if (!pieceKeys.has(key)) {
        throw new BadRequestException(
          `Vật tư kèm phải theo đúng mảnh có trên phiếu ${paired.code}`,
        );
      }
    }
    return {
      weavingPointId: paired.weavingPointId,
      weavingPointName: paired.weavingPoint.fullName?.trim() || paired.weavingPoint.code,
      pairedSlipId: paired.id,
    };
  }

  private assertNoDuplicateWeavingLines(checked: CheckedLine[]): void {
    const seen = new Set<string>();
    for (const c of checked) {
      const key = `${c.productionOrderId}:${c.pieceId}:${c.materialId ?? ''}`;
      if (seen.has(key)) {
        throw new BadRequestException(
          'Phiếu có 2 dòng trùng cùng mảnh / vật tư của cùng SKU - gộp lại',
        );
      }
      seen.add(key);
    }
  }

  /**
   * Vật tư cần cấp kèm đan (phần mềm báo kho Phụ kiện số vật tư cần cấp kèm): theo từng phiếu mảnh
   * còn hiệu lực (chờ ký hoặc đã xuất, 90 ngày gần nhất) = định mức vật tư / mảnh × số mảnh trên
   * phiếu − đã nằm trên phiếu vật tư cùng chuyến (chưa huỷ). Thủ kho chỉ thấy vật tư thuộc kho
   * mình. Chỉ trả phiếu còn thiếu.
   */
  async getWeavingMaterialDemand(scope: string | null) {
    const since = new Date(Date.now() - 90 * 24 * 3600 * 1000);
    const slips = await this.prisma.issueSlip.findMany({
      where: {
        status: { in: [IssueSlipStatus.DRAFT, IssueSlipStatus.ISSUED] },
        createdAt: { gte: since },
        lines: { some: { kind: IssueSlipLineKind.WEAVING_PIECE } },
      },
      include: {
        ...SLIP_INCLUDE,
        pairedBy: {
          where: { status: { not: IssueSlipStatus.CANCELLED } },
          select: {
            code: true,
            status: true,
            lines: {
              select: { productionOrderId: true, pieceId: true, materialId: true, qty: true },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    const demand = await this.computeWeavingDemand(slips);
    const codes = await this.lenhCodesOf(...slips);
    const result = [];
    for (const slip of slips) {
      const lines = (demand.get(slip.id.toString()) ?? []).filter(
        (d) => d.remainingQty > 0 && (!scope || d.warehouseCode === scope),
      );
      if (lines.length === 0) continue;
      result.push({
        slipId: slip.id.toString(),
        slipCode: slip.code,
        slipStatus: slip.status,
        warehouseName: slip.warehouse.name,
        weavingPointId: slip.weavingPointId?.toString() ?? null,
        weavingPointName: slip.weavingPoint
          ? slip.weavingPoint.fullName?.trim() || slip.weavingPoint.code
          : null,
        createdAt: slip.createdAt,
        pairedSlipCodes: slip.pairedBy.map((p) => p.code),
        lines: lines.map((d) => {
          const order = codes.byOrder.get(d.productionOrderId);
          return { ...d, lenhCode: order?.lenhCode ?? null, sku: order?.sku ?? null };
        }),
      });
    }
    return result;
  }

  /** Nhu cầu vật tư kèm theo từng phiếu mảnh (key = id phiếu mảnh). */
  private async computeWeavingDemand(
    slips: (SlipRow & {
      pairedBy: {
        lines: {
          productionOrderId: bigint | null;
          pieceId: bigint | null;
          materialId: bigint | null;
          qty: Prisma.Decimal;
        }[];
      }[];
    })[],
  ) {
    const pieceLines = slips.flatMap((s) =>
      s.lines.filter((l) => l.kind === IssueSlipLineKind.WEAVING_PIECE && l.productionOrderId),
    );
    const orderIds = [...new Set(pieceLines.map((l) => l.productionOrderId!))];
    const orders =
      orderIds.length > 0
        ? await this.prisma.productionOrder.findMany({
            where: { id: { in: orderIds } },
            select: {
              id: true,
              bomRevisionId: true,
              wireMaterialId: true,
              cushionMaterialId: true,
            },
          })
        : [];
    const orderById = new Map(orders.map((o) => [o.id.toString(), o]));
    const [linesByPiece, exclusions] = await Promise.all([
      this.weaving.getWovenMaterialLinesByPiece([...new Set(orders.map((o) => o.bomRevisionId))]),
      loadBomOptionExclusions(this.prisma, orders),
    ]);
    const materialIds = new Set<bigint>();
    for (const v of linesByPiece.values()) {
      for (const l of [...v.wire, ...v.nail, ...v.plasticButton, ...v.finishedComponent]) {
        materialIds.add(BigInt(l.materialId));
      }
    }
    const materials =
      materialIds.size > 0
        ? await this.prisma.material.findMany({
            where: { id: { in: [...materialIds] } },
            select: {
              id: true,
              unit: true,
              purchaseRoundUp: true,
              issuePackQty: true,
              warehouse: { select: { code: true } },
              steelSubGroup: true,
              materialGroup: { select: { systemKey: true } },
            },
          })
        : [];
    const whOf = new Map(materials.map((m) => [m.id.toString(), m.warehouse?.code ?? null]));
    // Cờ hàng đếm (22/12/2026): FE nhập số nguyên cho dòng này.
    const countableList = this.countableUnits
      ? await this.countableUnits.list()
      : DEFAULT_COUNTABLE_UNITS;
    const countableOf = new Map(
      materials.map((m) => [
        m.id.toString(),
        materialRoundsUp(
          {
            unit: m.unit,
            purchaseRoundUp: m.purchaseRoundUp,
            isSteelBar: isSteelBarMaterial({
              groupSystemKey: m.materialGroup?.systemKey,
              steelSubGroup: m.steelSubGroup,
            }),
          },
          countableList,
        ),
      ]),
    );

    const packOf = new Map<string, number>();
    for (const m of materials) if (m.issuePackQty) packOf.set(m.id.toString(), m.issuePackQty);
    const packCovered = await this.packCoverageBySlip(orderById, linesByPiece, packOf);

    const out = new Map<
      string,
      {
        productionOrderId: string;
        pieceId: string;
        pieceCode: string;
        pieceName: string;
        pieceQty: number;
        materialId: string;
        materialCode: string;
        materialName: string;
        unit: string;
        warehouseCode: string | null;
        qtyPerPiece: number;
        demandQty: number;
        coveredQty: number;
        remainingQty: number;
        onHandQty: number;
        countable: boolean;
        /** Cấp theo hộp (26/12/2026): số đơn vị / hộp; dòng này gộp mọi mảnh của lệnh trên phiếu. */
        issuePackQty: number | null;
        pieces: { name: string; qty: number }[];
      }[]
    >();
    for (const slip of slips) {
      const covered = new Map<string, number>();
      for (const p of slip.pairedBy) {
        for (const l of p.lines) {
          const k = `${l.productionOrderId}:${l.pieceId}:${l.materialId}`;
          covered.set(k, (covered.get(k) ?? 0) + l.qty.toNumber());
        }
      }
      const rows: NonNullable<ReturnType<typeof out.get>> = [];
      const packRows = new Map<string, (typeof rows)[number]>();
      for (const l of slip.lines) {
        if (l.kind !== IssueSlipLineKind.WEAVING_PIECE || !l.productionOrderId || !l.pieceId)
          continue;
        const order = orderById.get(l.productionOrderId.toString());
        if (!order) continue;
        const excluded = exclusions.get(order.id.toString()) ?? new Set<string>();
        const v = linesByPiece.get(`${order.bomRevisionId}:${l.pieceId}`);
        if (!v) continue;
        const pieceQty = l.qty.toNumber();
        for (const m of [...v.wire, ...v.nail, ...v.plasticButton, ...v.finishedComponent]) {
          if (excluded.has(m.materialId)) continue;
          const demandQty = round4(m.qtyPerPiece * pieceQty);
          const packQty = packOf.get(m.materialId) ?? null;
          const packKey = `${l.productionOrderId}:${m.materialId}`;
          const pieceRef = { name: l.piece?.name ?? '', qty: pieceQty };
          const packRow = packQty ? packRows.get(packKey) : undefined;
          if (packRow) {
            packRow.demandQty = round4(packRow.demandQty + demandQty);
            packRow.remainingQty = round4(Math.max(0, packRow.demandQty - packRow.coveredQty));
            if (packRow.pieceId !== l.pieceId.toString()) packRow.pieces.push(pieceRef);
            continue;
          }
          const coveredQty = round4(
            packQty
              ? (packCovered.get(`${slip.id}:${packKey}`) ?? 0)
              : (covered.get(`${l.productionOrderId}:${l.pieceId}:${m.materialId}`) ?? 0),
          );
          const row = {
            productionOrderId: l.productionOrderId.toString(),
            pieceId: l.pieceId.toString(),
            pieceCode: l.piece?.code ?? '',
            pieceName: l.piece?.name ?? '',
            pieceQty,
            materialId: m.materialId,
            materialCode: m.materialCode,
            materialName: m.materialName,
            unit: m.materialUnit,
            warehouseCode: whOf.get(m.materialId) ?? null,
            qtyPerPiece: m.qtyPerPiece,
            demandQty,
            coveredQty,
            remainingQty: round4(Math.max(0, demandQty - coveredQty)),
            onHandQty: m.onHandQty,
            countable: countableOf.get(m.materialId) ?? false,
            issuePackQty: packQty,
            pieces: [pieceRef],
          };
          rows.push(row);
          if (packQty) packRows.set(packKey, row);
        }
      }
      out.set(slip.id.toString(), rows);
    }
    return out;
  }

  /**
   * Vật tư cấp theo hộp (26/12/2026): phần đã cấp của từng phiếu mảnh, khoá "phiếu:lệnh:vật tư". Đọc MỌI phiếu còn hiệu lực của lệnh
   * (không chỉ phiếu đang hỏi) vì hộp cấp cho chuyến trước còn dư thì dùng cho chuyến sau.
   */
  private async packCoverageBySlip(
    orderById: Map<string, { id: bigint; bomRevisionId: bigint }>,
    linesByPiece: Awaited<ReturnType<WeavingIssuesService['getWovenMaterialLinesByPiece']>>,
    packOf: Map<string, number>,
  ): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (packOf.size === 0 || orderById.size === 0) return out;
    const orderIds = [...orderById.values()].map((o) => o.id);
    const slip = { status: { in: [IssueSlipStatus.DRAFT, IssueSlipStatus.ISSUED] } };
    const [pieceLines, materialLines] = await Promise.all([
      this.prisma.issueSlipLine.findMany({
        where: { kind: IssueSlipLineKind.WEAVING_PIECE, productionOrderId: { in: orderIds }, slip },
        select: { slipId: true, productionOrderId: true, pieceId: true, qty: true },
        orderBy: [{ slipId: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.issueSlipLine.findMany({
        where: {
          kind: IssueSlipLineKind.WEAVING_MATERIAL,
          productionOrderId: { in: orderIds },
          materialId: { in: [...packOf.keys()].map(BigInt) },
          slip,
        },
        select: {
          productionOrderId: true,
          materialId: true,
          qty: true,
          slip: { select: { pairedSlipId: true } },
        },
      }),
    ]);
    // "lệnh:vật tư" -> (phiếu mảnh -> nhu cầu), giữ thứ tự phiếu lập trước.
    const demands = new Map<string, Map<string, number>>();
    for (const l of pieceLines) {
      const order = orderById.get(l.productionOrderId!.toString());
      const v = order && linesByPiece.get(`${order.bomRevisionId}:${l.pieceId}`);
      if (!v) continue;
      for (const m of [...v.wire, ...v.nail, ...v.plasticButton, ...v.finishedComponent]) {
        if (!packOf.has(m.materialId)) continue;
        const key = `${l.productionOrderId}:${m.materialId}`;
        const bySlip = demands.get(key) ?? new Map<string, number>();
        const slipKey = l.slipId.toString();
        bySlip.set(slipKey, round4((bySlip.get(slipKey) ?? 0) + m.qtyPerPiece * l.qty.toNumber()));
        demands.set(key, bySlip);
      }
    }
    for (const [key, bySlip] of demands) {
      const issued = materialLines
        .filter((l) => `${l.productionOrderId}:${l.materialId}` === key)
        .map((l) => ({
          slipId: l.slip.pairedSlipId?.toString() ?? null,
          qty: l.qty.toNumber(),
        }));
      const covered = allocatePackCoverage(
        [...bySlip].map(([slipId, qty]) => ({ slipId, qty })),
        issued,
      );
      for (const [slipId, qty] of covered) out.set(`${slipId}:${key}`, qty);
    }
    return out;
  }

  /**
   * Hộp cấp cho 1 phiếu mảnh có thể đủ luôn cho phiếu mảnh khác của cùng lệnh (26/12/2026) - cập nhật thông báo của các phiếu đó.
   * Chỉ chạy khi phiếu có vật tư cấp theo hộp.
   */
  private async syncWeavingNotices(pieceSlipId: bigint): Promise<void> {
    await this.syncWeavingMaterialNotice(pieceSlipId);
    try {
      const own = await this.prisma.issueSlipLine.findMany({
        where: {
          slipId: pieceSlipId,
          kind: IssueSlipLineKind.WEAVING_PIECE,
          piece: { pieceMaterialItems: { some: { material: { issuePackQty: { not: null } } } } },
        },
        select: { productionOrderId: true },
      });
      const orderIds = [...new Set(own.flatMap((l) => l.productionOrderId ?? []))];
      if (orderIds.length === 0) return;
      const siblings = await this.prisma.issueSlip.findMany({
        where: {
          id: { not: pieceSlipId },
          status: { in: [IssueSlipStatus.DRAFT, IssueSlipStatus.ISSUED] },
          createdAt: { gte: new Date(Date.now() - 90 * 24 * 3600 * 1000) },
          lines: {
            some: { kind: IssueSlipLineKind.WEAVING_PIECE, productionOrderId: { in: orderIds } },
          },
        },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      for (const s of siblings) await this.syncWeavingMaterialNotice(s.id);
    } catch (error) {
      this.logger.error(
        `Không cập nhật được thông báo vật tư kèm đan của phiếu cùng lệnh (phiếu ${pieceSlipId}): ${(error as Error).message}`,
      );
    }
  }

  /**
   * Báo kho giữ vật tư kèm (thường kho Phụ kiện) khi phiếu mảnh còn thiếu phiếu vật tư; tự đóng khi
   * đã đủ hoặc phiếu mảnh huỷ. Best-effort sau commit - lỗi chỉ ghi log.
   */
  private async syncWeavingMaterialNotice(pieceSlipId: bigint): Promise<void> {
    try {
      const slip = await this.prisma.issueSlip.findUnique({
        where: { id: pieceSlipId },
        include: {
          ...SLIP_INCLUDE,
          pairedBy: {
            where: { status: { not: IssueSlipStatus.CANCELLED } },
            select: {
              lines: {
                select: { productionOrderId: true, pieceId: true, materialId: true, qty: true },
              },
            },
          },
        },
      });
      if (!slip) return;
      const entityId = slip.id.toString();
      const lines =
        slip.status === IssueSlipStatus.CANCELLED
          ? []
          : ((await this.computeWeavingDemand([slip])).get(entityId) ?? []).filter(
              (d) => d.remainingQty > 0 && d.warehouseCode,
            );
      if (lines.length === 0) {
        await this.notifications.resolve({
          entityType: 'ISSUE_SLIP',
          entityId,
          types: ['WEAVING_MATERIALS_NEEDED'],
        });
        return;
      }
      const pieces = new Map<string, string>();
      for (const l of slip.lines) {
        if (l.kind === IssueSlipLineKind.WEAVING_PIECE) {
          pieces.set(
            `${l.productionOrderId}:${l.pieceId}`,
            `${l.piece?.name ?? ''} ×${l.qty.toNumber()}`,
          );
        }
      }
      await this.notifications.emit('WEAVING_MATERIALS_NEEDED', {
        entityId,
        actorId: slip.createdById,
        dedupeKey: `WEAVING_MATERIALS_NEEDED:${entityId}`,
        params: {
          slipCode: slip.code,
          weavingPointName: slip.weavingPoint
            ? slip.weavingPoint.fullName?.trim() || slip.weavingPoint.code
            : '',
          pieceSummary: [...pieces.values()].join(', '),
          warehouseCodes: [...new Set(lines.map((l) => l.warehouseCode!))],
        },
      });
    } catch (error) {
      this.logger.error(
        `Không cập nhật được thông báo vật tư kèm đan (phiếu ${pieceSlipId}): ${(error as Error).message}`,
      );
    }
  }

  /**
   * Bước 2: ảnh phiếu đã ký -> trừ tồn mọi dòng trong 1 transaction. Gửi lại cùng Idempotency-Key
   * trả kết quả cũ.
   */
  async confirm(
    id: string,
    signedSlipUrls: string[],
    userId: string,
    scope: string | null,
    idempotencyKey: string,
  ) {
    const slip = await this.findRowOrThrow(id);
    if (slip.status === IssueSlipStatus.ISSUED && slip.confirmKey === idempotencyKey) {
      return this.toDto(slip, await this.lenhCodesOf(slip));
    }
    this.assertDraft(slip);
    // Rà soát 14/11 XK1: thủ kho chỉ xác nhận phiếu của kho mình (trước đây chỉ huỷ phiếu mới kiểm).
    this.assertSlipScope(slip, scope);
    const urls = cleanUrls(signedSlipUrls);
    if (urls.length === 0) {
      throw new BadRequestException('Cần ảnh phiếu xuất đã có chữ ký người nhận');
    }

    // Kiểm lại từng dòng (trạng thái lệnh/định mức có thể đã đổi từ lúc in phiếu) - đọc ngoài
    // transaction như luồng cũ.
    if (slip.pairedSlip?.status === IssueSlipStatus.CANCELLED) {
      throw new ConflictException(
        `Phiếu mảnh ${slip.pairedSlip.code} đi cùng chuyến đã huỷ - huỷ phiếu vật tư kèm này`,
      );
    }
    await this.assertWholeIssueQuantities(
      slip.lines.map((l) => ({ kind: l.kind, materialId: l.materialId, qty: l.qty.toNumber() })),
      'confirm',
    );
    const prepared: PreparedLine[] = [];
    const slipWarehouse = { id: slip.warehouseId, code: slip.warehouse.code };
    // Rà soát 14/11 CK6: chụp xưởng của các lệnh TRƯỚC khi tra kho từng dòng; trong transaction khoá dòng lệnh (chung với đổi
    // xưởng) rồi so lại - đổi xưởng chen giữa thì 409, không xuất ở kho xưởng cũ.
    const piIds = await this.piIdsOfLines(slip.lines);
    const workshopsAtPrepare = await workshopsOfPis(this.prisma, piIds);
    for (const line of slip.lines) {
      const p = await this.prepareLine(line, scope, slipWarehouse, slip.weavingPointId);
      this.assertLineInSlipWarehouse(p, slip);
      prepared.push(p);
    }
    // Thứ tự ghi cố định theo vật tư/mảnh rồi dòng - 2 phiếu chạm cùng hàng khoá cùng thứ tự, không
    // khoá chéo.
    const order = [...prepared].sort((a, b) => {
      const ma = this.sortKeyOf(a);
      const mb = this.sortKeyOf(b);
      if (ma !== mb) return ma < mb ? -1 : 1;
      return a.lineId < b.lineId ? -1 : 1;
    });

    const done = await this.prisma.$transaction(
      async (tx) => {
        const [row] = await tx.$queryRaw<{ status: IssueSlipStatus }[]>`
          SELECT "status" FROM "issue_slips" WHERE "id" = ${slip.id} FOR UPDATE
        `;
        if (row?.status !== IssueSlipStatus.DRAFT) {
          throw new ConflictException(
            `Phiếu ${slip.code} vừa được xuất hoặc huỷ ở nơi khác - tải lại trang`,
          );
        }
        const lockedPis = await lockPisForIssue(tx, piIds);
        for (const id of piIds) {
          assertWorkshopUnchanged(
            lockedPis.get(id.toString()),
            workshopsAtPrepare.get(id.toString()) ?? null,
          );
        }
        // Giao nhận giữa tổ: khoá phía cộng của lệnh + mọi ô đoạn của phiếu theo thứ tự cố định TRƯỚC khi ghi dòng nào.
        const segmentLines = order.flatMap((p) =>
          p.kind === 'SEGMENT_HANDOVER' ? [p.prepared] : [],
        );
        if (segmentLines.length > 0) await this.handover().lockForConfirmInTx(tx, segmentLines);
        // Rà soát 18/12/2026 (sau QA): khoá trước mọi khoá trần định mức của phiếu theo cùng thứ tự với bước lập phiếu - createInTx
        // khoá lại cùng khoá thì không chờ (khoá giao dịch của Postgres cho phép giữ lại).
        await this.lockSlipQuotasInTx(
          tx,
          order.flatMap((p) => {
            return p.kind === 'SHARED' ? [] : this.slipQuotaOf(p.kind, p.prepared);
          }),
        );
        const steel: SteelIssueRow[] = [];
        const consumables: MaterialIssueRow[] = [];
        const weavingPieces: WeavingIssueRow[] = [];
        const packagings: PackagingIssueRow[] = [];
        const accessories: AccessoryIssueRow[] = [];
        const yields: MaterialYieldIssueRow[] = [];
        const recipeIssues: MaterialYieldRecipeIssueRow[] = [];
        for (const p of order) {
          const key = `issue-slip:${slip.id}:line:${p.lineId}`;
          if (p.kind === 'SEGMENT_HANDOVER') {
            await this.handover().confirmSegmentInTx(
              tx,
              p.prepared,
              p.lineId,
              slip.id,
              userId,
              key,
            );
            continue;
          }
          if (p.kind === 'FRAME_HANDOVER') {
            await this.handover().confirmFrameInTx(tx, p.prepared, p.lineId, slip.id, userId, key);
            continue;
          }
          if (p.kind === 'PACKAGING') {
            const issue = await this.packaging.createInTx(
              tx,
              p.prepared,
              userId,
              key,
              CONFIRM_GATE,
            );
            await tx.issueSlipLine.update({
              where: { id: p.lineId },
              data: { packagingIssueId: issue.id },
            });
            packagings.push(issue);
            continue;
          }
          if (p.kind === 'ACCESSORY') {
            const issue = await this.accessoryOrThrow().createInTx(
              tx,
              p.prepared,
              userId,
              key,
              CONFIRM_GATE,
            );
            await tx.issueSlipLine.update({
              where: { id: p.lineId },
              data: { accessoryIssueId: issue.id },
            });
            accessories.push(issue);
            continue;
          }
          if (p.kind === 'MATERIAL_YIELD') {
            const issue = await this.materialYield.createInTx(
              tx,
              p.prepared,
              userId,
              key,
              CONFIRM_GATE,
            );
            await tx.issueSlipLine.update({
              where: { id: p.lineId },
              data: { materialYieldIssueId: issue.id },
            });
            yields.push(issue);
            continue;
          }
          if (p.kind === 'MATERIAL_YIELD_RECIPE') {
            const issue = await this.materialYieldRecipe.createInTx(tx, p.prepared, userId, key);
            await tx.issueSlipLine.update({
              where: { id: p.lineId },
              data: { materialYieldRecipeIssueId: issue.id },
            });
            recipeIssues.push(issue);
            continue;
          }
          if (p.kind === 'WEAVING_PIECE') {
            await this.assertWeavingOrderNotCancelledInTx(tx, p.prepared.order);
            await this.weaving.assertPieceCapInTx(tx, p.prepared, slip.id);
            const issue = await this.weaving.createPieceIssueInTx(tx, p.prepared, userId, key);
            await tx.issueSlipLine.update({
              where: { id: p.lineId },
              data: { weavingIssueId: issue.id },
            });
            weavingPieces.push(issue);
            continue;
          }
          if (p.kind === 'WEAVING_MATERIAL') {
            await this.assertWeavingOrderNotCancelledInTx(tx, p.prepared.order);
            const row = await this.weaving.createMaterialIssueInTx(
              tx,
              p.prepared,
              userId,
              key,
              slip.id,
            );
            await tx.issueSlipLine.update({
              where: { id: p.lineId },
              data: { weavingIssueMaterialId: row.id },
            });
            continue;
          }
          if (p.kind === 'STEEL') {
            // 07/12/2026 (Quản lý chốt gộp xuất + nhận sắt): phiếu đã có ảnh chữ ký người nhận -> sắt ghi nhận luôn, Phôi cắt ngay.
            const issue = await this.steelIssues.createInTx(tx, p.prepared, userId, key, {
              receivedOnIssue: true,
            });
            await tx.issueSlipLine.update({
              where: { id: p.lineId },
              data: { steelIssueId: issue.id },
            });
            steel.push(issue);
          } else if (p.kind === 'CONSUMABLE') {
            const issue = await this.materialIssues.createInTx(
              tx,
              p.prepared,
              userId,
              key,
              CONFIRM_GATE,
            );
            await tx.issueSlipLine.update({
              where: { id: p.lineId },
              data: { materialIssueId: issue.id },
            });
            consumables.push(issue);
          } else {
            await this.issueShared(tx, p, userId, slip.code);
          }
        }
        // Pallet Sơn (P5): hàng đã rời pallet -> pallet về Trống, lượt xếp giữ lịch sử (gắn dòng phiếu).
        if (this.pallets) await this.pallets.releaseForSlipInTx(tx, slip.id, 'ISSUED', userId);
        await tx.issueSlip.update({
          where: { id: slip.id },
          data: {
            status: IssueSlipStatus.ISSUED,
            signedSlipUrls: urls,
            issuedById: userId,
            issuedAt: new Date(),
            confirmKey: idempotencyKey,
          },
        });
        return {
          steel,
          consumables,
          weavingPieces,
          packagings,
          accessories,
          yields,
          recipeIssues,
        };
      },
      { timeout: 60_000 },
    );

    // 05/12 (E04): 1 phiếu = 1 tin "sắt đã xuất" cho Phôi (không còn mỗi loại sắt 1 tin).
    await this.steelIssues.afterCreateForSlip(done.steel, userId, { id: slip.id, code: slip.code });
    for (const issue of done.consumables) await this.materialIssues.afterCreate(issue, userId);
    for (const issue of done.weavingPieces) await this.weaving.afterPieceIssue(issue, userId);
    for (const issue of done.packagings) await this.packaging.afterCreate(issue, userId);
    for (const issue of done.accessories) this.accessory?.afterCreate(issue, userId);
    for (const issue of done.yields) await this.materialYield.afterCreate(issue, userId);
    for (const issue of done.recipeIssues)
      await this.materialYieldRecipe.afterCreate(issue, userId);
    // XK9 (rà soát 14/11): xuất theo công thức qua phiếu XK trước đây chỉ phát ISSUE_SLIP - màn Phôi nghe 'material-yield-recipes'
    // (cùng sự kiện route xuất thẳng phát qua @RealtimeEntityOn) nên không tự tải lại.
    for (const issue of done.recipeIssues) {
      this.publishEntity('MATERIAL_YIELD_RECIPE', issue.id, 'CREATED', userId);
    }
    if (slip.weavingPointId) this.publishWeaving(slip.id, userId);
    this.publish(slip.id, 'UPDATED', userId);
    if (done.steel.length > 0) this.requestFloorAlertsCheck(slip.code);
    return this.findOne(id);
  }

  /**
   * Phiếu có dòng sắt vừa xuất: nhờ FloorAlertsService quét sớm để tin "Xuất sắt ..." tự đóng
   * ngay thay vì đợi lượt định kỳ. Là phần phụ: lỗi chỉ ghi log, không làm hỏng xác nhận phiếu.
   */
  private requestFloorAlertsCheck(slipCode: string): void {
    try {
      this.floorAlerts.requestEvaluate({ urgent: true });
    } catch (error) {
      this.logger.warn(
        `Không yêu cầu được quét nhắc việc sau khi xuất sắt (phiếu ${slipCode}): ${(error as Error).message}`,
      );
    }
  }

  /** Huỷ phiếu CHƯA xuất (in sai, người nhận không nhận...). Số phiếu giữ nguyên, không cấp lại. */
  async cancel(id: string, reason: string, userId: string, scope: string | null) {
    const slip = await this.findRowOrThrow(id);
    this.assertDraft(slip);
    this.assertSlipScope(slip, scope);
    // XK8 (rà soát 14/11): update có điều kiện - IssueSlip nay trong danh sách audit-log nên nhật ký ghi được AI huỷ (bảng không
    // có cột người huỷ); updateMany trước đây không được ghi.
    const data = {
      status: IssueSlipStatus.CANCELLED,
      cancelledAt: new Date(),
      cancelReason: reason.trim(),
    };
    try {
      const pallets = this.pallets;
      if (pallets && slip.lines.some((l) => l.kind === IssueSlipLineKind.WEAVING_PIECE)) {
        // Pallet Sơn: huỷ phiếu chờ ký -> pallet trên phiếu về Sơn xong (quét được vào phiếu khác), cùng transaction với huỷ.
        await this.prisma.$transaction(async (tx) => {
          await tx.issueSlip.update({
            where: { id: slip.id, status: IssueSlipStatus.DRAFT },
            data,
          });
          await pallets.releaseForSlipInTx(tx, slip.id, 'CANCELLED', userId);
        });
      } else {
        await this.prisma.issueSlip.update({
          where: { id: slip.id, status: IssueSlipStatus.DRAFT },
          data,
        });
      }
    } catch (e) {
      // Không còn dòng đúng trạng thái (P2025) = 1 yêu cầu khác vừa xử lý.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') {
        throw new ConflictException(
          `Phiếu ${slip.code} vừa được xuất hoặc huỷ ở nơi khác - tải lại trang`,
        );
      }
      throw e;
    }
    this.publish(slip.id, 'UPDATED', userId);
    if (slip.weavingPointId) {
      await this.syncWeavingNotices(slip.pairedSlipId ?? slip.id);
      this.publishWeaving(slip.id, userId);
    }
    return this.findOne(id);
  }

  async findAll(query: ListIssueSlipsQueryDto, scope: string | null) {
    const rows = await this.prisma.issueSlip.findMany({
      where: {
        // Thủ kho chỉ thấy phiếu kho mình (đúng mã kho, cùng inScope()); tổng kho (null) thấy hết. K5 16/11: lọc ngay trong câu
        // truy vấn - trước đây lấy 200 phiếu mới nhất của MỌI kho rồi mới lọc, kho ít phiếu bị phiếu kho khác đẩy ra ngoài 200.
        ...(scope ? { warehouse: { code: scope } } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(query.productionInvoiceId
          ? {
              lines: {
                some: {
                  OR: [
                    { productionInvoiceId: parseBigIntId(query.productionInvoiceId) },
                    {
                      productionOrderId: {
                        in: await this.orderIdsOfPi(parseBigIntId(query.productionInvoiceId)),
                      },
                    },
                  ],
                },
              },
            }
          : {}),
      },
      include: SLIP_INCLUDE,
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    const codes = await this.lenhCodesOf(...rows);
    return rows.map((r) => this.toDto(r, codes));
  }

  /** scope bỏ trống = gọi nội bộ sau khi đã kiểm phạm vi (create/confirm/cancel). */
  async findOne(id: string, scope?: string | null) {
    const slip = await this.findRowOrThrow(id);
    // K5 16/11: trước đây xem được phiếu kho khác qua id.
    if (scope) this.assertSlipScope(slip, scope);
    return this.toDto(slip, await this.lenhCodesOf(slip));
  }

  // ─── kiểm dòng ──────────────────────────────────────────────────────────────────────────────

  private async checkLine(
    line: IssueSlipLineDto,
    scope: string | null,
    header: WeavingHeader | null,
  ): Promise<CheckedLine> {
    if (line.kind === IssueSlipLineKind.SEGMENT_HANDOVER) {
      const prepared = await this.handover().prepareSegmentHandover(line, scope);
      return {
        dto: line,
        materialId: null,
        pieceId: null,
        warehouseId: prepared.warehouse.id,
        productionInvoiceId: prepared.productionInvoiceId,
        productionOrderId: null,
        segmentHandover: prepared,
      };
    }
    if (line.kind === IssueSlipLineKind.FRAME_HANDOVER) {
      const prepared = await this.handover().prepareFrameHandover(line, scope);
      return {
        dto: line,
        materialId: null,
        pieceId: prepared.pieceId,
        warehouseId: prepared.warehouse.id,
        productionInvoiceId: prepared.productionInvoiceId,
        productionOrderId: prepared.productionOrderId,
        frameHandover: prepared,
      };
    }
    if (line.palletIds?.length && line.kind !== IssueSlipLineKind.WEAVING_PIECE) {
      throw new BadRequestException('Chỉ dòng mảnh xuất đan mới quét pallet');
    }
    if (line.kind === IssueSlipLineKind.WEAVING_PIECE) {
      if (!line.productionOrderId || !line.pieceId) {
        throw new BadRequestException('Dòng mảnh xuất đan cần SKU (lệnh sản xuất) và mảnh');
      }
      const prepared = await this.weaving.prepareWeavingPiece(
        line.productionOrderId,
        line.pieceId,
        header!.weavingPointId,
        line.qty,
        scope,
      );
      // Pallet Sơn (P4): dòng quét từ pallet Sơn xong - số mặc định = số trên pallet, chỉ sửa giảm. Trần xuất đan cũ giữ nguyên.
      const slipPallets = line.palletIds?.length
        ? await this.palletsOrThrow().prepareSlipPallets(line.palletIds, {
            productionOrderId: prepared.order.id,
            pieceId: prepared.pieceId,
            qty: line.qty,
            warehouseId: prepared.warehouse.id,
          })
        : undefined;
      return {
        dto: line,
        materialId: null,
        pieceId: prepared.pieceId,
        warehouseId: prepared.warehouse.id,
        productionInvoiceId: null,
        productionOrderId: prepared.order.id,
        weavingPiece: prepared,
        ...(slipPallets ? { slipPallets } : {}),
      };
    }
    if (line.kind === IssueSlipLineKind.MATERIAL_YIELD_RECIPE) {
      if (!line.productionInvoiceId || !line.recipeId) {
        throw new BadRequestException('Dòng vật tư TP theo công thức cần lệnh và công thức');
      }
      const prepared = await this.materialYieldRecipe.prepareIssue(
        line.productionInvoiceId,
        { recipeId: line.recipeId, issuedQty: line.qty },
        scope,
      );
      return {
        dto: line,
        materialId: prepared.inputMaterial.id,
        pieceId: null,
        warehouseId: prepared.warehouse.id,
        productionInvoiceId: prepared.piId,
        productionOrderId: null,
        recipeId: prepared.recipeBigId,
        materialYieldRecipe: prepared,
      };
    }
    if (!line.materialId) throw new BadRequestException('Dòng phiếu xuất cần vật tư');
    if (line.kind === IssueSlipLineKind.PACKAGING) {
      if (!line.productionOrderId) {
        throw new BadRequestException('Dòng vật tư đóng gói cần SKU (lệnh sản xuất)');
      }
      const prepared = await this.packaging.prepareIssue(
        line.productionOrderId,
        { materialId: line.materialId, issuedQty: line.qty, note: line.note?.trim() || undefined },
        scope,
      );
      return {
        dto: line,
        materialId: prepared.materialBigId,
        pieceId: null,
        warehouseId: prepared.sourceWarehouse.id,
        productionInvoiceId: null,
        productionOrderId: prepared.order.id,
        packaging: prepared,
      };
    }
    if (line.kind === IssueSlipLineKind.ACCESSORY) {
      if (!line.productionOrderId) {
        throw new BadRequestException('Dòng phụ kiện cần SKU (lệnh sản xuất)');
      }
      const prepared = await this.accessoryOrThrow().prepareIssue(
        line.productionOrderId,
        { materialId: line.materialId, issuedQty: line.qty, note: line.note?.trim() || undefined },
        scope,
      );
      return {
        dto: line,
        materialId: prepared.materialBigId,
        pieceId: null,
        warehouseId: prepared.sourceWarehouse.id,
        productionInvoiceId: null,
        productionOrderId: prepared.order.id,
        accessory: prepared,
      };
    }
    if (line.kind === IssueSlipLineKind.MATERIAL_YIELD) {
      if (!line.productionOrderId) {
        throw new BadRequestException('Dòng vật tư TP cần SKU (lệnh sản xuất)');
      }
      const prepared = await this.materialYield.prepareIssue(
        line.productionOrderId,
        { materialId: line.materialId, issuedQty: line.qty },
        scope,
      );
      return {
        dto: line,
        materialId: prepared.materialBigId,
        pieceId: null,
        warehouseId: prepared.warehouse.id,
        productionInvoiceId: null,
        productionOrderId: prepared.order.id,
        materialYield: prepared,
      };
    }
    if (line.kind === IssueSlipLineKind.WEAVING_MATERIAL) {
      if (!line.productionOrderId || !line.pieceId) {
        throw new BadRequestException('Dòng vật tư kèm đan cần SKU (lệnh sản xuất) và mảnh');
      }
      const prepared = await this.weaving.prepareWeavingMaterial(
        line.productionOrderId,
        line.pieceId,
        line.materialId,
        header!.weavingPointId,
        line.qty,
        scope,
      );
      return {
        dto: line,
        materialId: prepared.materialId,
        pieceId: prepared.pieceId,
        warehouseId: prepared.warehouseId,
        productionInvoiceId: null,
        productionOrderId: prepared.order.id,
        weavingMaterial: prepared,
      };
    }
    const materialId = parseBigIntId(line.materialId);
    if (line.kind === IssueSlipLineKind.STEEL) {
      if (!line.productionInvoiceId || !line.barLengthMm) {
        throw new BadRequestException('Dòng sắt cần lệnh và chiều dài cây');
      }
      if (!Number.isInteger(line.qty)) {
        throw new BadRequestException('Số cây sắt phải là số nguyên');
      }
      await this.assertSteelScope(scope);
      const prepared = await this.steelIssues.prepareIssue(line.productionInvoiceId, {
        materialId: line.materialId,
        barLengthMm: line.barLengthMm,
        barCount: line.qty,
      });
      await this.steelIssues.assertWarehouseScope(prepared, scope);
      return {
        dto: line,
        materialId,
        pieceId: null,
        warehouseId: prepared.warehouse.id,
        productionInvoiceId: prepared.productionInvoiceId,
        productionOrderId: null,
        steel: prepared,
      };
    }
    if (line.kind === IssueSlipLineKind.CONSUMABLE) {
      if (!line.productionOrderId || !line.stage) {
        throw new BadRequestException('Dòng vật tư tiêu hao cần SKU (lệnh sản xuất) và công đoạn');
      }
      const prepared = await this.materialIssues.prepareIssue(
        line.productionOrderId,
        { stage: line.stage, materialId: line.materialId, issuedQty: line.qty },
        scope,
      );
      return {
        dto: line,
        materialId,
        pieceId: null,
        warehouseId: prepared.warehouse.id,
        productionInvoiceId: null,
        productionOrderId: prepared.order.id,
        consumable: prepared,
      };
    }
    const material = await this.loadSharedMaterial(materialId, scope, null);
    return {
      dto: line,
      materialId,
      pieceId: null,
      warehouseId: material.warehouseId,
      productionInvoiceId: null,
      productionOrderId: null,
      sharedFromPhysicalStock: material.sharedIssue,
    };
  }

  private async prepareLine(
    line: SlipRow['lines'][number],
    scope: string | null,
    slipWarehouse: WarehouseLike,
    weavingPointId: bigint | null,
  ): Promise<PreparedLine> {
    const qty = line.qty.toNumber();
    if (line.kind === IssueSlipLineKind.SEGMENT_HANDOVER) {
      const prepared = await this.handover().prepareSegmentHandover(
        {
          productionInvoiceId: line.productionInvoiceId?.toString(),
          segmentSpecId: line.segmentSpecId?.toString(),
          segmentSteps: line.segmentSteps,
          stage: line.stage ?? undefined,
          qty,
        },
        scope,
      );
      return { lineId: line.id, kind: 'SEGMENT_HANDOVER', prepared };
    }
    if (line.kind === IssueSlipLineKind.FRAME_HANDOVER) {
      const prepared = await this.handover().prepareFrameHandover(
        {
          productionOrderId: line.productionOrderId?.toString(),
          pieceId: line.pieceId?.toString(),
          qty,
        },
        scope,
      );
      return { lineId: line.id, kind: 'FRAME_HANDOVER', prepared };
    }
    if (line.kind === IssueSlipLineKind.WEAVING_PIECE) {
      const prepared = await this.weaving.prepareWeavingPiece(
        line.productionOrderId!.toString(),
        line.pieceId!.toString(),
        weavingPointId!,
        qty,
        scope,
        CONFIRM_GATE,
      );
      return { lineId: line.id, kind: 'WEAVING_PIECE', prepared };
    }
    if (line.kind === IssueSlipLineKind.MATERIAL_YIELD_RECIPE) {
      const prepared = await this.materialYieldRecipe.prepareIssue(
        line.productionInvoiceId!.toString(),
        { recipeId: line.recipeId!.toString(), issuedQty: qty },
        scope,
      );
      return { lineId: line.id, kind: 'MATERIAL_YIELD_RECIPE', prepared };
    }
    const materialId = line.materialId!;
    if (line.kind === IssueSlipLineKind.PACKAGING) {
      const prepared = await this.packaging.prepareIssue(
        line.productionOrderId!.toString(),
        { materialId: materialId.toString(), issuedQty: qty, note: line.note ?? undefined },
        scope,
        CONFIRM_GATE,
      );
      return { lineId: line.id, kind: 'PACKAGING', prepared };
    }
    if (line.kind === IssueSlipLineKind.ACCESSORY) {
      const prepared = await this.accessoryOrThrow().prepareIssue(
        line.productionOrderId!.toString(),
        { materialId: materialId.toString(), issuedQty: qty, note: line.note ?? undefined },
        scope,
        CONFIRM_GATE,
      );
      return { lineId: line.id, kind: 'ACCESSORY', prepared };
    }
    if (line.kind === IssueSlipLineKind.MATERIAL_YIELD) {
      const prepared = await this.materialYield.prepareIssue(
        line.productionOrderId!.toString(),
        { materialId: materialId.toString(), issuedQty: qty },
        scope,
        CONFIRM_GATE,
      );
      return { lineId: line.id, kind: 'MATERIAL_YIELD', prepared };
    }
    if (line.kind === IssueSlipLineKind.WEAVING_MATERIAL) {
      const prepared = await this.weaving.prepareWeavingMaterial(
        line.productionOrderId!.toString(),
        line.pieceId!.toString(),
        materialId.toString(),
        weavingPointId!,
        qty,
        scope,
        CONFIRM_GATE,
      );
      return { lineId: line.id, kind: 'WEAVING_MATERIAL', prepared };
    }
    if (line.kind === IssueSlipLineKind.STEEL) {
      await this.assertSteelScope(scope);
      const prepared = await this.steelIssues.prepareIssue(line.productionInvoiceId!.toString(), {
        materialId: materialId.toString(),
        barLengthMm: line.barLengthMm!,
        barCount: qty,
      });
      await this.steelIssues.assertWarehouseScope(prepared, scope);
      return { lineId: line.id, kind: 'STEEL', prepared };
    }
    if (line.kind === IssueSlipLineKind.CONSUMABLE) {
      const prepared = await this.materialIssues.prepareIssue(
        line.productionOrderId!.toString(),
        { stage: line.stage!, materialId: materialId.toString(), issuedQty: qty },
        scope,
        CONFIRM_GATE,
      );
      return { lineId: line.id, kind: 'CONSUMABLE', prepared };
    }
    const material = await this.loadSharedMaterial(materialId, scope, slipWarehouse);
    return {
      lineId: line.id,
      kind: 'SHARED',
      materialId,
      warehouseId: material.warehouseId,
      qty,
      fromPhysicalStock: material.sharedIssue,
    };
  }

  /**
   * Dòng "Dùng chung" (4.9): không trừ định mức lệnh nào, chỉ lấy từ tồn CHƯA giữ cho lệnh nào -
   * tồn khả dụng trừ MỌI giữ chỗ (không loại trừ PI nào, khác luồng xuất theo lệnh).
   * Vật tư đánh dấu "Xuất dùng chung" (28/12/2026): hàng mua về đều giữ theo lệnh nên lấy theo tồn THẬT, chỉ trừ hàng đang nằm trên
   * phiếu chuyển kho.
   */
  private async issueShared(
    tx: PrismaTx,
    p: Extract<PreparedLine, { kind: 'SHARED' }>,
    userId: string,
    slipCode: string,
  ): Promise<void> {
    const [stockRow] = await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
      SELECT "qty" FROM "stock_quant"
      WHERE "warehouseId" = ${p.warehouseId} AND "materialId" = ${p.materialId}
        AND "stockLengthMm" = 0 AND "spec" = ''
      FOR UPDATE
    `;
    const onHand = stockRow?.qty.toNumber() ?? 0;
    if (p.fromPhysicalStock) {
      const left = await this.physicalStockLeft(tx, p.warehouseId, p.materialId, onHand);
      if (p.qty > left) await this.throwSharedShort(tx, p.materialId, left, p.qty, slipCode);
    }
    const available = p.fromPhysicalStock
      ? Number.POSITIVE_INFINITY
      : await this.reservations.getAvailableQty(tx, p.warehouseId, p.materialId, onHand);
    if (p.qty > available) {
      const material = await tx.material.findUniqueOrThrow({
        where: { id: p.materialId },
        select: { code: true },
      });
      throw new ConflictException(
        `Phiếu ${slipCode}: tồn chưa giữ cho lệnh nào của ${material.code} chỉ còn ${round4(Math.max(0, available))} - không đủ xuất dùng chung ${p.qty}`,
      );
    }
    const production = await tx.warehouse.findUniqueOrThrow({
      where: { code: PRODUCTION_WAREHOUSE_CODE },
    });
    await this.stockLedger.postEntry(
      {
        fromWarehouseId: p.warehouseId,
        toWarehouseId: production.id,
        materialId: p.materialId,
        qty: p.qty,
        refType: StockLedgerRefType.ISSUE_SLIP_SHARED,
        refId: p.lineId.toString(),
        createdById: userId,
        idempotencyKey: `issue-slip-line:${p.lineId}:shared`,
      },
      tx,
    );
  }

  /** Tồn thật trừ hàng đang nằm trên phiếu chuyển kho chờ nhận (KHÔNG trừ phần giữ theo lệnh). */
  private async physicalStockLeft(
    tx: PrismaTx,
    warehouseId: bigint,
    materialId: bigint,
    lockedOnHand?: number,
  ): Promise<number> {
    const onHand =
      lockedOnHand ??
      (
        await tx.stockQuant.findFirst({
          where: { warehouseId, materialId, stockLengthMm: 0, spec: '' },
          select: { qty: true },
        })
      )?.qty.toNumber() ??
      0;
    return this.reservations.getSharedIssueQty(tx, warehouseId, materialId, onHand);
  }

  private async throwSharedShort(
    tx: PrismaTx,
    materialId: bigint,
    left: number,
    qty: number,
    slipCode?: string,
  ): Promise<never> {
    const material = await tx.material.findUniqueOrThrow({
      where: { id: materialId },
      select: { code: true },
    });
    throw new ConflictException(
      `${slipCode ? `Phiếu ${slipCode}: k` : 'K'}ho chỉ còn ${fmtVnQty(Math.max(0, left))} ${material.code} - không đủ xuất dùng chung ${fmtVnQty(qty)}`,
    );
  }

  /**
   * Dòng "Dùng chung" lấy ở kho CÙNG LOẠI với kho mặc định của vật tư, thuộc xưởng của thủ kho (thủ
   * kho Hàn Phước An lấy dây hàn ở kho mình). Lúc xác nhận dùng đúng kho đã ghi trên phiếu
   * (`slipWarehouseId`), không suy lại.
   */
  private async loadSharedMaterial(
    materialId: bigint,
    scope: string | null,
    slipWarehouse: WarehouseLike | null,
  ) {
    const m = await this.prisma.material.findUnique({
      where: { id: materialId },
      select: {
        code: true,
        warehouseId: true,
        sharedIssue: true,
        warehouse: { select: { id: true, code: true, kind: true, workshopId: true } },
        materialGroup: { select: { systemKey: true } },
      },
    });
    if (!m) throw new NotFoundException(`Không tìm thấy vật tư ${materialId}`);
    if (!m.warehouseId || !m.warehouse) {
      throw new BadRequestException(`Vật tư ${m.code} chưa được gán kho`);
    }
    // Lỗi C: sắt phi / la tấm là vật tư VÀO của công thức đã bật tồn chung thì xuất "Dùng chung" được; sắt khác vẫn theo lệnh.
    if (
      m.materialGroup?.systemKey === MATERIAL_GROUP_SYSTEM_KEYS.STEEL_BAR &&
      !(await this.prisma.materialYieldRecipe.findFirst({
        where: { inputMaterialId: materialId, isActive: true, sharedPoolSince: { not: null } },
        select: { id: true },
      }))
    ) {
      throw new BadRequestException(`Sắt (${m.code}) xuất theo lệnh, không xuất dùng chung`);
    }
    // Thủ kho Phôi/Hàn/Sơn xuất "Dùng chung" từ CHÍNH kho mình (vd đá cắt kho mặc định kho Phôi, đã
    // chuyển một phần sang kho Hàn bằng phiếu chuyển kho) - đủ hay không do bước xác nhận kiểm tồn
    // khả dụng của kho đó. Vật tư "Xuất dùng chung" (28/12/2026): kho nào cũng vậy (vật tư chỉ khai 1 kho mặc định, vd màng PE
    // khai kho Thành phẩm Phú An nhưng kho Tây Xuân cũng dùng).
    const scopeWarehouse =
      !slipWarehouse && scope && (m.sharedIssue || warehouseFamilyOf(scope) === STEEL_FAMILY)
        ? await this.prisma.warehouse.findUnique({
            where: { code: scope },
            select: { id: true, code: true },
          })
        : null;
    const real =
      slipWarehouse ??
      scopeWarehouse ??
      (await new WorkshopWarehouseResolver(this.prisma).sameKindAs(
        {
          id: m.warehouseId,
          code: m.warehouse.code,
          kind: m.warehouse.kind,
          workshopId: m.warehouse.workshopId,
        },
        scope,
      ));
    if (scope && real.code !== scope) {
      throw new ForbiddenException(
        `Bạn không phụ trách kho '${await warehouseNameOf(this.prisma, real.code)}' của vật tư ${m.code}`,
      );
    }
    return { warehouseId: real.id, sharedIssue: m.sharedIssue === true };
  }

  private async assertSteelScope(scope: string | null): Promise<void> {
    if (scope && !isFamilyScope(scope, STEEL_FAMILY)) {
      throw new ForbiddenException(
        `Bạn phụ trách kho '${await warehouseNameOf(this.prisma, scope)}', không xuất sắt được`,
      );
    }
  }

  /** Các lệnh (PI) mà dòng phiếu xuất cho: dòng sắt / công thức ghi thẳng PI, dòng theo lệnh SX suy qua SKU. Dòng dùng chung không có. */
  private async piIdsOfLines(
    lines: { productionInvoiceId: bigint | null; productionOrderId: bigint | null }[],
  ): Promise<bigint[]> {
    const ids = new Set<string>();
    for (const l of lines)
      if (l.productionInvoiceId != null) ids.add(l.productionInvoiceId.toString());
    const orderIds = [
      ...new Set(
        lines
          .filter((l) => l.productionOrderId != null)
          .map((l) => l.productionOrderId!.toString()),
      ),
    ].map((s) => BigInt(s));
    if (orderIds.length > 0) {
      const orders = await this.prisma.productionOrder.findMany({
        where: { id: { in: orderIds } },
        select: { productionInvoiceItem: { select: { productionInvoiceId: true } } },
      });
      for (const o of orders) {
        const pi = o.productionInvoiceItem.productionInvoiceId;
        if (pi != null) ids.add(pi.toString());
      }
    }
    return [...ids].map((s) => BigInt(s));
  }

  /** Kho thật mà dòng sẽ trừ tồn - cùng trường checkLine() dùng lúc lập phiếu. */
  private warehouseIdOfPrepared(p: PreparedLine): bigint {
    switch (p.kind) {
      case 'SHARED':
        return p.warehouseId;
      case 'WEAVING_MATERIAL':
        return p.prepared.warehouseId;
      case 'PACKAGING':
      case 'ACCESSORY':
        return p.prepared.sourceWarehouse.id;
      default:
        return p.prepared.warehouse.id;
    }
  }

  /**
   * Rà soát 14/11 XK1: lúc xác nhận, kho tra lại của mỗi dòng phải đúng kho in trên phiếu (người nhận ký phiếu của kho đó) -
   * lệnh đổi xưởng / vật tư đổi kho sau khi in thì huỷ phiếu và lập lại, không trừ tồn ở kho khác.
   */
  private assertLineInSlipWarehouse(p: PreparedLine, slip: SlipRow): void {
    if (this.warehouseIdOfPrepared(p) === slip.warehouseId) return;
    const what =
      p.kind === 'WEAVING_PIECE' || p.kind === 'FRAME_HANDOVER'
        ? `Mảnh ${p.prepared.pieceName}`
        : p.kind === 'MATERIAL_YIELD_RECIPE'
          ? 'Nguyên liệu theo công thức'
          : p.kind === 'SEGMENT_HANDOVER'
            ? `Đoạn ${p.prepared.label}`
            : 'Vật tư';
    throw new ConflictException(
      `${what} trên phiếu ${slip.code} nay xuất từ kho khác kho ${slip.warehouse.code} của phiếu - huỷ phiếu và lập lại`,
    );
  }

  private assertSlipScope(slip: SlipRow, scope: string | null): void {
    if (scope && !this.inScope(slip.warehouse.code, scope)) {
      throw new ForbiddenException(`Phiếu ${slip.code} thuộc kho ${slip.warehouse.code}`);
    }
  }

  /**
   * Kho của phiếu thuộc phạm vi thủ kho: đúng kho (mỗi kho Phôi/Hàn/Sơn có thủ kho riêng, không còn
   * xem chung cả họ).
   */
  private inScope(warehouseCode: string, scope: string): boolean {
    return warehouseCode === scope;
  }

  private assertDraft(slip: SlipRow): void {
    if (slip.status !== IssueSlipStatus.DRAFT) {
      throw new ConflictException(
        slip.status === IssueSlipStatus.ISSUED
          ? `Phiếu ${slip.code} đã xuất`
          : `Phiếu ${slip.code} đã huỷ`,
      );
    }
  }

  /** Khoá sắp thứ tự ghi: vật tư theo id, mảnh theo (lệnh, mảnh) - chuỗi đệm số để so được. */
  private sortKeyOf(p: PreparedLine): string {
    const pad = (n: bigint) => n.toString().padStart(20, '0');
    if (p.kind === 'WEAVING_PIECE') {
      return `p:${pad(p.prepared.order.id)}:${pad(p.prepared.pieceId)}`;
    }
    if (p.kind === 'FRAME_HANDOVER') {
      return `p:${pad(p.prepared.productionOrderId)}:${pad(p.prepared.pieceId)}`;
    }
    if (p.kind === 'SEGMENT_HANDOVER') {
      const h = p.prepared;
      return `s:${pad(h.warehouse.id)}:${pad(h.segmentSpecId)}:${h.segmentSteps}`;
    }
    if (p.kind === 'STEEL') return `m:${pad(p.prepared.materialId)}`;
    if (p.kind === 'CONSUMABLE') return `m:${pad(p.prepared.materialBigId)}`;
    if (p.kind === 'WEAVING_MATERIAL') return `m:${pad(p.prepared.materialId)}`;
    if (p.kind === 'PACKAGING' || p.kind === 'ACCESSORY' || p.kind === 'MATERIAL_YIELD') {
      return `m:${pad(p.prepared.materialBigId)}`;
    }
    if (p.kind === 'MATERIAL_YIELD_RECIPE') return `m:${pad(p.prepared.inputMaterial.id)}`;
    return `m:${pad(p.materialId)}`;
  }

  /** Giao nhận giữa tổ: service giao nhận (chỉ có khi module nạp - luôn có trong app; test cũ dựng service không có). */
  /** Pallet Sơn - chỉ gọi khi dòng có palletIds. Tắt công tắc / thiếu service -> 400. */
  private palletsOrThrow(): PalletsService {
    if (!this.pallets) throw new BadRequestException(PALLET_SON_DISABLED_MESSAGE);
    this.pallets.assertEnabled();
    return this.pallets;
  }

  /** Phụ kiện theo lệnh - luôn có trong app (AccessoryIssuesModule); test cũ dựng service không có thì báo rõ. */
  private accessoryOrThrow(): AccessoryIssuesService {
    if (!this.accessory)
      throw new BadRequestException('Chưa nạp chức năng xuất phụ kiện theo lệnh');
    return this.accessory;
  }

  private handover(): StageHandoverService {
    if (!this.stageHandover) throw new BadRequestException(STAGE_HANDOVER_DISABLED_MESSAGE);
    return this.stageHandover;
  }

  /** Thứ tự kiểm trần các dòng giao lúc lập phiếu (cùng khoá sắp xếp lúc xác nhận); dòng khác ra sau. */
  private handoverSortKey(c: CheckedLine): string {
    const pad = (n: bigint) => n.toString().padStart(20, '0');
    if (c.segmentHandover) {
      const h = c.segmentHandover;
      return `0s:${pad(h.warehouse.id)}:${pad(h.segmentSpecId)}:${h.segmentSteps}`;
    }
    if (c.frameHandover) {
      return `0p:${pad(c.frameHandover.productionOrderId)}:${pad(c.frameHandover.pieceId)}`;
    }
    return '1';
  }

  /** Phiếu giao: 1 phiếu không 2 dòng cùng (lệnh, mã đoạn) / cùng (SKU, mảnh) - trần kiểm theo từng dòng, trùng dòng sẽ lọt. */
  private assertNoDuplicateHandoverLines(checked: CheckedLine[]): void {
    const seen = new Set<string>();
    for (const c of checked) {
      const h = c.segmentHandover;
      const f = c.frameHandover;
      const key = h
        ? `s:${h.productionInvoiceId}:${h.segmentSpecId}:${h.segmentSteps}`
        : f
          ? `f:${f.productionOrderId}:${f.pieceId}`
          : null;
      if (!key) continue;
      if (seen.has(key)) {
        throw new BadRequestException(
          'Phiếu có 2 dòng giao trùng cùng mã đoạn của 1 lệnh / cùng mảnh của 1 SKU - gộp lại',
        );
      }
      seen.add(key);
    }
  }

  private async orderIdsOfPi(piId: bigint): Promise<bigint[]> {
    const orders = await this.prisma.productionOrder.findMany({
      where: { productionInvoiceItem: { productionInvoiceId: piId } },
      select: { id: true },
    });
    return orders.map((o) => o.id);
  }

  private async findRowOrThrow(id: string): Promise<SlipRow> {
    const slip = await this.prisma.issueSlip.findUnique({
      where: { id: parseBigIntId(id) },
      include: SLIP_INCLUDE,
    });
    if (!slip) throw new NotFoundException(`Không tìm thấy phiếu xuất ${id}`);
    return slip;
  }

  // ─── hiển thị ───────────────────────────────────────────────────────────────────────────────

  /** Mã lệnh hiển thị (số LSX) của từng dòng: dòng sắt theo PI, dòng tiêu hao theo đúng SKU đó. */
  private async lenhCodesOf(...slips: SlipRow[]) {
    const lines = slips.flatMap((s) => s.lines);
    const piIds = lines.map((l) => l.productionInvoiceId).filter((x): x is bigint => x != null);
    const orderIds = lines.map((l) => l.productionOrderId).filter((x): x is bigint => x != null);
    const [byPi, orders] = await Promise.all([
      loadLenhDisplayCodes(this.prisma, piIds),
      orderIds.length > 0
        ? this.prisma.productionOrder.findMany({
            where: { id: { in: orderIds } },
            select: {
              id: true,
              poNumber: true,
              mfgProduct: { select: { factoryCode: true } },
              productionInvoiceItem: {
                select: {
                  lsxCode: true,
                  productionInvoiceId: true,
                  productionInvoice: { select: { code: true } },
                },
              },
            },
          })
        : Promise.resolve([]),
    ]);
    // Giao nhận giữa tổ: nhãn mã đoạn của dòng giao đoạn (chỉ đọc khi phiếu có dòng đó).
    const specIds = [
      ...new Set(
        lines.flatMap((l) => (l.segmentSpecId != null ? [l.segmentSpecId.toString()] : [])),
      ),
    ].map((id) => BigInt(id));
    const specs =
      specIds.length > 0
        ? await this.prisma.segmentSpec.findMany({
            where: { id: { in: specIds } },
            select: { id: true, cutLengthMm: true, material: { select: { code: true } } },
          })
        : [];
    const segmentSpecs = new Map(
      specs.map((sp) => [
        sp.id.toString(),
        { materialCode: sp.material.code, cutLengthMm: sp.cutLengthMm.toNumber() },
      ]),
    );
    const byOrder = new Map(
      orders.map((o) => [
        o.id.toString(),
        {
          lenhCode:
            o.productionInvoiceItem.lsxCode?.trim() ||
            o.productionInvoiceItem.productionInvoice?.code ||
            o.poNumber,
          sku: o.mfgProduct.factoryCode,
          productionInvoiceId: o.productionInvoiceItem.productionInvoiceId?.toString() ?? null,
        },
      ]),
    );
    return { byPi, byOrder, segmentSpecs };
  }

  private toDto(slip: SlipRow, codes: Awaited<ReturnType<IssueSlipsService['lenhCodesOf']>>) {
    return {
      id: slip.id.toString(),
      code: slip.code,
      status: slip.status,
      warehouseCode: slip.warehouse.code,
      warehouseName: slip.warehouse.name,
      recipientName: slip.recipientName,
      note: slip.note,
      signedSlipUrls: slip.signedSlipUrls,
      createdByName: fullName(slip.createdBy),
      createdAt: slip.createdAt,
      issuedByName: fullName(slip.issuedBy),
      issuedAt: slip.issuedAt,
      cancelledAt: slip.cancelledAt,
      cancelReason: slip.cancelReason,
      weavingPointId: slip.weavingPointId?.toString() ?? null,
      weavingPointName: slip.weavingPoint
        ? slip.weavingPoint.fullName?.trim() || slip.weavingPoint.code
        : null,
      pairedSlipId: slip.pairedSlip?.id.toString() ?? null,
      pairedSlipCode: slip.pairedSlip?.code ?? null,
      lines: slip.lines.map((l) => {
        const order = l.productionOrderId
          ? codes.byOrder.get(l.productionOrderId.toString())
          : null;
        const spec =
          l.kind === IssueSlipLineKind.SEGMENT_HANDOVER && l.segmentSpecId != null
            ? codes.segmentSpecs.get(l.segmentSpecId.toString())
            : undefined;
        const segmentLabel = spec
          ? segmentCodeLabel(spec.materialCode, spec.cutLengthMm, l.segmentSteps)
          : null;
        return {
          id: l.id.toString(),
          kind: l.kind,
          materialId: l.materialId?.toString() ?? null,
          // Dòng mảnh: mã/tên hàng là mã/tên mảnh (phiếu in cùng cột "Mã vật tư").
          materialCode: l.material?.code ?? l.piece?.code ?? spec?.materialCode ?? '',
          materialName: l.material?.name ?? l.piece?.name ?? segmentLabel ?? '',
          unit:
            l.kind === IssueSlipLineKind.STEEL
              ? 'cây'
              : l.kind === IssueSlipLineKind.WEAVING_PIECE ||
                  l.kind === IssueSlipLineKind.FRAME_HANDOVER
                ? 'mảnh'
                : l.kind === IssueSlipLineKind.SEGMENT_HANDOVER
                  ? 'đoạn'
                  : (l.material?.unit ?? ''),
          pieceId: l.pieceId?.toString() ?? null,
          pieceName: l.piece?.name ?? null,
          // Cấp kèm đan theo hộp (26/12/2026): phiếu in ghi thêm số hộp.
          issuePackQty:
            l.kind === IssueSlipLineKind.WEAVING_MATERIAL
              ? (l.material?.issuePackQty ?? null)
              : null,
          // Pallet Sơn: pallet nguồn của dòng xuất đan (rỗng = không theo pallet).
          palletCodes: (l.palletLoads ?? []).map((x) => x.pallet.code),
          recipeId: l.recipeId?.toString() ?? null,
          productionInvoiceId:
            l.productionInvoiceId?.toString() ?? order?.productionInvoiceId ?? null,
          productionOrderId: l.productionOrderId?.toString() ?? null,
          lenhCode: l.productionInvoiceId
            ? (codes.byPi.get(l.productionInvoiceId.toString()) ?? null)
            : (order?.lenhCode ?? null),
          sku: order?.sku ?? null,
          stage: l.stage,
          barLengthMm: l.barLengthMm,
          qty: l.qty.toNumber(),
          note: l.note,
          // Giao nhận giữa tổ: mã đoạn của dòng giao đoạn (phiếu in cột "Mã đoạn / Mảnh").
          ...(l.kind === IssueSlipLineKind.SEGMENT_HANDOVER
            ? {
                segmentSpecId: l.segmentSpecId?.toString() ?? null,
                segmentSteps: l.segmentSteps,
                segmentLabel,
                cutLengthMm: spec?.cutLengthMm ?? null,
              }
            : {}),
        };
      }),
    };
  }

  /** Màn xuất đan / vật tư kèm nghe topic 'weaving-issues'. */
  private publishWeaving(id: bigint, actorId: string): void {
    try {
      this.realtime.publishEntityChanged({
        entity: 'WEAVING_ISSUE',
        entityId: id,
        action: 'UPDATED',
        actorId,
      });
    } catch (error) {
      this.logger.error(`Không phát realtime xuất đan (phiếu ${id}): ${(error as Error).message}`);
    }
  }

  private publishEntity(
    entity: 'MATERIAL_YIELD_RECIPE',
    id: bigint,
    action: 'CREATED',
    actorId: string,
  ): void {
    try {
      this.realtime.publishEntityChanged({ entity, entityId: id, action, actorId });
    } catch (error) {
      this.logger.error(`Không phát realtime ${entity} ${id}: ${(error as Error).message}`);
    }
  }

  private publish(id: bigint, action: 'CREATED' | 'UPDATED', actorId: string): void {
    try {
      this.realtime.publishEntityChanged({ entity: 'ISSUE_SLIP', entityId: id, action, actorId });
    } catch (error) {
      this.logger.error(`Không phát realtime phiếu xuất ${id}: ${(error as Error).message}`);
    }
  }
}
