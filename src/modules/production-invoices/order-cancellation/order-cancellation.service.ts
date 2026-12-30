import {
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ForbiddenException,
} from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { MaterialYieldRecipePurchaseService } from '../material-yield-recipe-purchase.service';
import {
  AuditAction,
  BookingStatus,
  CutPlanSource,
  CuttingProposalStatus,
  Prisma,
  PrismaClient,
  ProductionInvoiceStatus,
  ProductionOrderCancelStatus,
  ProductionOrderCutDecision,
  ProductionOrderStatus,
  PurchaseProposalStatus,
  SteelIssueStatus,
  SteelReturnStatus,
  StockLedgerRefType,
} from '../../../generated/prisma/client';
import { AppClsStore } from '../../../common/interfaces/cls-store.interface';
import { lockBusinessKey } from '../../../common/utils/advisory-lock.util';
import { lockPiForPlan } from '../../../common/utils/pi-workshop-lock.util';
import { loadLenhDisplayCodes } from '../../../common/utils/lenh-code.util';
import { parseBigIntId } from '../../../common/utils/parse-bigint-id.util';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../../prisma/prisma.service';
import { writeAuditLog } from '../../../prisma/extensions/audit-log.extension';
import { RealtimeService } from '../../../realtime/realtime.service';
import { loadCutPlanSource } from '../../cutting-proposals/cut-import/cut-plan-source.util';
import { CutReimportService } from '../../cutting-proposals/cut-import/cut-reimport.service';
import { CuttingProposalsService } from '../../cutting-proposals/cutting-proposals.service';
import { SHARED_POOL_PURCHASE_FAILED_KEY } from '../../notifications/notification-types';
import { NotificationsService } from '../../notifications/notifications.service';
import { ProductionOrdersService } from '../../production-orders/production-orders.service';
import { supplierOrderCode } from '../../purchase-proposals/supplier-order-code.util';
import { ProductionInvoicesService } from '../production-invoices.service';
import { closePurchaseLinesOfCancelledInvoice } from '../close-cancelled-purchase-lines.util';
import { SegmentProductionService } from '../../segment-stock/segment-production.service';
import { StockLedgerService } from '../../stock/stock-ledger.service';
import { WovenStockService } from '../../woven-stock/woven-stock.service';
import { WorkshopWarehouseResolver } from '../../stock/workshop-warehouse.util';
import { loadManualCuts, loadSteelUsage } from '../../steel-issues/steel-usage.util';
import { DecideCutDto, PendingSteelReturnDto } from './order-cancellation.dto';
import { buildCutImpactRows, cancelLenhCode, CancelImpactRow } from './order-cancellation.util';
import {
  barsLeftCutTeamById,
  outstandingShortById,
  STEEL_RETURN_BARS_SELECT,
} from './steel-return.util';

/** Người gọi (KHSX / Admin / Sếp) - roles để biết có được thao tác đề nghị của người khác không. */
export interface CancelActor {
  id: string;
  roles: string[];
}

export interface OrderCancelRequestDto {
  id: string;
  productionOrderId: string;
  poNumber: string;
  productionInvoiceId: string | null;
  productionInvoiceCode: string | null;
  productionInvoiceItemId: string;
  lsxCode: string | null;
  /** Mã lệnh để hiện: số LSX của dòng; số đã chuyển sang dòng mới (chưa dùng) thì lấy ở dòng mới; không có số thì mã PI. */
  lenhCode: string;
  factoryCode: string;
  quantity: number;
  status: ProductionOrderCancelStatus;
  reason: string;
  requestedById: string;
  requestedByName: string;
  requestedAt: Date;
  decidedById: string | null;
  decidedByName: string | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  replacementItemId: string | null;
  wipSnapshot: unknown;
  /** Q3: QLSX quyết sắt chưa cắt - null = chưa quyết. */
  cutDecision: ProductionOrderCutDecision | null;
  cutDecidedAt: Date | null;
  cutDecisionNote: string | null;
}

/** Q3: 1 SKU đã huỷ còn sắt ở tổ cắt, theo loại sắt của lệnh. */
export interface CutSteelRowDto {
  request: OrderCancelRequestDto;
  isMergedInvoice: boolean;
  /** Lệnh còn SKU khác đang chạy (sắt còn lại có thể vẫn cần cho SKU đó). */
  otherSkuActive: boolean;
  materials: {
    materialId: string;
    materialCode: string;
    materialName: string;
    /** Các chiều dài cây đã xuất (cây nguyên trả về đúng chiều dài này). */
    barLengthsMm: number[];
    /** Cây đã xuất mà tổ cắt chưa xác nhận nhận. */
    unreceivedBars: number;
    /** Sắt đã nhận chưa cắt (mm, đã trừ phần nhập trả). */
    leftoverMm: number;
    /** Đã nhập trả (mm). */
    returnedMm: number;
  }[];
  /** bars = số QLSX ghi; confirmedBars = số thủ kho đếm (null = chờ xác nhận); lostBars = phần thiếu đã xác nhận mất. */
  returns: {
    id: string;
    materialCode: string;
    lengthMm: number;
    bars: number;
    confirmedBars: number | null;
    lostBars: number;
    makeupForId: string | null;
    createdAt: Date;
  }[];
  /** Nghiệp vụ 28/11 (phương án a): dòng thủ kho đếm thiếu còn treo - QLSX "Ghi trả thêm" hoặc "Xác nhận mất". */
  shortReturns: {
    id: string;
    materialCode: string;
    lengthMm: number;
    bars: number;
    confirmedBars: number;
    outstandingBars: number;
    confirmedAt: Date | null;
  }[];
}

/** Số hàng của SKU đang nằm ở từng công đoạn lúc Sếp duyệt huỷ - đợt 2 dùng để đưa vào tồn. Chỉ đọc, không đổi gì. */
export interface CancelWipSnapshot {
  takenAt: string;
  floorStage: string;
  floorStartedAt: string | null;
  /** Đoạn đã báo cắt cho SKU này, theo quy cách đoạn + trạng thái đợt cắt. */
  cutSegments: { segmentSpecId: string; status: string; qty: number }[];
  /**
   * 01/12/2026: lỗi / thiếu KCS đã ghi của các đợt cắt thuộc đúng lệnh SKU này, cộng theo cỡ. Không có (snapshot cũ) = hộp huỷ giữ
   * cách hiện cũ, không tính bù. Đợt cắt cũ không gắn lệnh (productionOrderId null) không gán được cho SKU nên không vào đây.
   */
  cutFailed?: { segmentSpecId: string; failedQty: number; shortQty: number }[];
  /** Mảnh đã báo Hàn/Sơn/... (ProductionBatch), theo công đoạn + mảnh + trạng thái. */
  pieceBatches: { stage: string; pieceId: string; status: string; qty: number }[];
  /** Mảnh vật tư thành phẩm (PieceStepBatch) đã báo. */
  pieceStepQty: { pieceId: string; qty: number }[];
  weavingIssued: { pieceId: string; qty: number }[];
  weavingReceived: { pieceId: string; qty: number }[];
  transferChecked: { pieceId: string; qty: number }[];
  boxesPacked: number;
  /** Phiếu XK sắt của CẢ lệnh (PI) - sắt xuất theo lệnh, không theo SKU. */
  steelIssuedForInvoice: {
    materialId: string;
    barLengthMm: number;
    bars: number;
    receivedBars: number;
  }[];
}

/**
 * Câu 8 (nghiệp vụ 24/11/2026): hộp duyệt huỷ của Sếp cần thấy đã xuất bao nhiêu sắt, dòng mua đã ký (kèm tiền) và hàng đã làm ở
 * từng công đoạn. Sắt và dòng mua đi theo CẢ lệnh (PI) - lệnh gộp thì gồm cả phần của SKU khác. Đề nghị đã duyệt thì số công đoạn
 * lấy từ wipSnapshot lúc duyệt; đề nghị chưa duyệt thì đếm ngay lúc xem.
 */
export interface CancelImpactDto {
  requestId: string;
  /** true = số công đoạn chụp lúc Sếp duyệt (wipSnapshot); false = đếm lúc xem. */
  fromSnapshot: boolean;
  takenAt: string;
  floorStage: string;
  isMergedInvoice: boolean;
  steelIssued: {
    materialCode: string;
    materialName: string;
    barLengthMm: number;
    bars: number;
    receivedBars: number;
  }[];
  signedPurchases: {
    itemId: string;
    /** Lỗi 4 (28/11): true = đã mua xong / đã nhập kho (PURCHASED); false = đang mua (đã ký NCC, chờ hàng). */
    purchased: boolean;
    materialCode: string;
    materialName: string;
    unit: string;
    /** Số đã ký với NCC (orderQty, chưa có thì buyQty). */
    signedQty: number;
    receivedQty: number;
    unitPrice: number | null;
    /** signedQty × đơn giá NCC đã chọn; null khi chưa có giá. */
    amount: number | null;
    supplierName: string | null;
    supplierOrderCode: string | null;
  }[];
  /** Tổng tiền các dòng có giá (dòng thiếu giá không cộng - xem missingPriceCount). */
  signedAmountTotal: number;
  /** Phần tiền của dòng đã mua xong (nằm trong signedAmountTotal). */
  purchasedAmountTotal: number;
  missingPriceCount: number;
  /** Hàng đã làm ra của SKU này theo công đoạn. */
  stages: { stage: string; label: string; rows: CancelImpactRow[] }[];
}

const REQUEST_INCLUDE = {
  requestedBy: { select: { firstName: true, lastName: true } },
  decidedBy: { select: { firstName: true, lastName: true } },
  replacementItem: { select: { lsxCode: true } },
  productionOrder: {
    select: {
      id: true,
      poNumber: true,
      quantity: true,
      productionInvoiceItem: {
        select: {
          id: true,
          lsxCode: true,
          productionInvoice: { select: { id: true, code: true } },
          mfgProduct: { select: { factoryCode: true } },
        },
      },
    },
  },
} satisfies Prisma.ProductionOrderCancelRequestInclude;

type RequestRow = Prisma.ProductionOrderCancelRequestGetPayload<{
  include: typeof REQUEST_INCLUDE;
}>;

const fullName = (u: { firstName: string; lastName: string } | null | undefined) =>
  u ? `${u.lastName} ${u.firstName}`.trim() : '';

/**
 * Huỷ lệnh theo SKU - đợt 1 (23/11/2026, nghiệp vụ trả lời 7 câu + user chốt):
 *  - câu 1: KHSX bấm "Đề nghị huỷ" kèm lý do, Sếp duyệt mới huỷ.
 *  - câu 2: huỷ theo TỪNG SKU (1 lệnh SX); SKU còn lại chạy tiếp. Lệnh gộp chưa xuất sắt thì tính lại phương án cắt cho phần còn
 *    lại; đã xuất sắt thì GIỮ phương án, tổ cắt cắt hết, phần của SKU huỷ thành dư (user chốt 23/11).
 *  - câu 3: dòng mua chưa ký tự giảm theo nhu cầu mới; dòng đã ký hạ "số cần" (buyQty) về nhu cầu mới, giữ số đã ký NCC - người
 *    mua liên hệ NCC: bớt được thì "Đóng phần thiếu" (không sinh dòng mua bù), không bớt được thì hàng về vào tồn chung.
 *  - câu 4: dòng đơn bán được cấp 1 dòng SKU MỚI "chưa lên lệnh" (ProductionOrder.productionInvoiceItemId @unique nên không lên
 *    lệnh lại trên dòng cũ được); số LSX chuyển sang dòng mới nếu chưa dùng.
 *  - câu 5: huỷ được bất kỳ lúc nào trước khi giao hàng (chưa có booking nào xuất SKU này).
 *  - câu 6/7: hàng đã làm ra GIỮ NGUYÊN tại kho công đoạn, chụp số lượng vào wipSnapshot - đợt 2 mới cho lệnh khác dùng lại.
 */
/** Khoá theo lệnh (PI) của luồng duyệt huỷ - mọi lượt duyệt huỷ SKU của cùng lệnh xếp hàng (lỗi Cao 1, review IT 23/11). */
export const orderCancelPiLockKey = (piId: bigint) => `order-cancel:pi:${piId}`;

@Injectable()
export class OrderCancellationService {
  private readonly logger = new Logger(OrderCancellationService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly cls: ClsService<AppClsStore>,
    private readonly notifications: NotificationsService,
    private readonly realtime: RealtimeService,
    private readonly cuttingProposals: CuttingProposalsService,
    private readonly productionOrders: ProductionOrdersService,
    private readonly productionInvoices: ProductionInvoicesService,
    private readonly segmentProduction: SegmentProductionService,
    private readonly stockLedger: StockLedgerService,
    @Optional() private readonly wovenStock?: WovenStockService,
    /** Lỗi C: mua gộp tồn chung chốt / pat - chạy lại cho xưởng sau khi cả lệnh huỷ (Optional để spec cũ không phải truyền). */
    @Optional() private readonly sharedPoolPurchase?: MaterialYieldRecipePurchaseService,
    private readonly cutReimport?: CutReimportService,
  ) {}

  // ─── Đọc ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  async list(filter: {
    status?: ProductionOrderCancelStatus;
    productionInvoiceId?: string;
    productionOrderId?: string;
  }): Promise<OrderCancelRequestDto[]> {
    const where: Prisma.ProductionOrderCancelRequestWhereInput = {};
    if (filter.status) where.status = filter.status;
    if (filter.productionOrderId) {
      where.productionOrderId = parseBigIntId(filter.productionOrderId);
    }
    if (filter.productionInvoiceId) {
      where.productionOrder = {
        productionInvoiceItem: { productionInvoiceId: parseBigIntId(filter.productionInvoiceId) },
      };
    }
    const rows = await this.prisma.productionOrderCancelRequest.findMany({
      where,
      include: REQUEST_INCLUDE,
      orderBy: { id: 'desc' },
      take: 200,
    });
    return rows.map((r) => this.toDto(r));
  }

  /** Câu 8: số liệu cho hộp duyệt huỷ của Sếp - chỉ đọc. */
  async impact(requestId: string): Promise<CancelImpactDto> {
    const id = parseBigIntId(requestId);
    const req = await this.prisma.productionOrderCancelRequest.findUnique({
      where: { id },
      select: {
        id: true,
        wipSnapshot: true,
        productionOrder: {
          select: {
            id: true,
            floorStage: true,
            floorStartedAt: true,
            productionInvoiceItemId: true,
            productionInvoiceItem: {
              select: {
                productionInvoiceId: true,
                productionInvoice: { select: { isMerged: true } },
              },
            },
          },
        },
      },
    });
    if (!req) throw new NotFoundException(`Không tìm thấy đề nghị huỷ ${requestId}`);
    const order = req.productionOrder;
    const piId = order.productionInvoiceItem.productionInvoiceId;
    const saved = req.wipSnapshot as CancelWipSnapshot | null;
    const snap =
      saved ?? (await this.prisma.$transaction((tx) => this.snapshotWip(tx, order, piId)));

    const purchases =
      piId == null
        ? []
        : await this.prisma.purchaseProposalItem.findMany({
            where: {
              proposal: { productionInvoiceId: piId },
              // Lỗi 4 (nghiệp vụ báo 28/11): cả dòng đã mua xong / đã nhập kho (PURCHASED) - trước chỉ đếm dòng đang mua nên Sếp không
              // thấy tiền đã bỏ ra cho sắt / vật tư đã về.
              status: { in: [PurchaseProposalStatus.PURCHASING, PurchaseProposalStatus.PURCHASED] },
            },
            select: {
              id: true,
              status: true,
              buyQty: true,
              orderQty: true,
              receivedQty: true,
              material: { select: { code: true, name: true, unit: true } },
              quotes: {
                where: { isChosen: true },
                select: { unitPrice: true, supplierName: true },
                take: 1,
              },
              supplierOrder: {
                select: { seq: true, year: true, supplier: { select: { name: true } } },
              },
            },
            orderBy: { id: 'asc' },
          });

    const steelMaterialIds = [
      ...new Set(snap.steelIssuedForInvoice.map((s) => BigInt(s.materialId))),
    ];
    const pieceIds = [
      ...new Set(
        [
          ...snap.pieceBatches,
          ...snap.pieceStepQty,
          ...snap.weavingIssued,
          ...snap.weavingReceived,
          ...snap.transferChecked,
        ].map((p) => BigInt(p.pieceId)),
      ),
    ];
    const specIds = [
      ...new Set(
        [...snap.cutSegments, ...(snap.cutFailed ?? [])].map((c) => BigInt(c.segmentSpecId)),
      ),
    ];
    const [materials, pieces, specs] = await Promise.all([
      steelMaterialIds.length
        ? this.prisma.material.findMany({
            where: { id: { in: steelMaterialIds } },
            select: { id: true, code: true, name: true },
          })
        : Promise.resolve([]),
      pieceIds.length
        ? this.prisma.piece.findMany({
            where: { id: { in: pieceIds } },
            select: { id: true, code: true, name: true },
          })
        : Promise.resolve([]),
      specIds.length
        ? this.prisma.segmentSpec.findMany({
            where: { id: { in: specIds } },
            select: { id: true, cutLengthMm: true, material: { select: { code: true } } },
          })
        : Promise.resolve([]),
    ]);
    const matById = new Map(materials.map((m) => [m.id.toString(), m]));
    const pieceName = new Map(pieces.map((p) => [p.id.toString(), `${p.code} ${p.name}`.trim()]));
    const specName = new Map(
      specs.map((s) => [s.id.toString(), `${s.material.code} ${s.cutLengthMm.toString()} mm`]),
    );

    const sumBy = (rows: { key: string; qty: number }[]) => {
      const m = new Map<string, number>();
      for (const r of rows) if (r.qty) m.set(r.key, (m.get(r.key) ?? 0) + r.qty);
      return [...m.entries()].map(([name, qty]) => ({ name, qty }));
    };
    const byPiece = (rows: { pieceId: string; qty: number }[]) =>
      sumBy(
        rows.map((r) => ({ key: pieceName.get(r.pieceId) ?? `Mảnh #${r.pieceId}`, qty: r.qty })),
      );
    const stages: CancelImpactDto['stages'] = [
      {
        stage: 'CUT',
        label: 'Cắt sắt (đoạn)',
        // 01/12/2026: "KCS đạt" = số đạt thật; lỗi / thiếu ghi dòng riêng (xem buildCutImpactRows).
        rows: buildCutImpactRows(
          snap.cutSegments,
          snap.cutFailed,
          (id) => specName.get(id) ?? `Đoạn #${id}`,
        ),
      },
      ...(['PHOI', 'HAN', 'SON'] as const).map((st) => ({
        stage: st,
        label: { PHOI: 'Phôi', HAN: 'Hàn', SON: 'Sơn' }[st],
        rows: byPiece(snap.pieceBatches.filter((b) => b.stage === st)),
      })),
      { stage: 'PIECE_STEP', label: 'Vật tư thành phẩm', rows: byPiece(snap.pieceStepQty) },
      { stage: 'DAN_OUT', label: 'Đã xuất đan', rows: byPiece(snap.weavingIssued) },
      { stage: 'DAN_IN', label: 'Đan đã nhận về', rows: byPiece(snap.weavingReceived) },
      { stage: 'CHECK', label: 'Kiểm chuyền', rows: byPiece(snap.transferChecked) },
      {
        stage: 'PACK',
        label: 'Đóng gói (thùng)',
        rows: snap.boxesPacked ? [{ name: 'Thùng đã đóng', qty: snap.boxesPacked }] : [],
      },
    ].filter((s) => s.rows.length > 0);

    const signedPurchases = purchases
      .map((p) => {
        const signedQty = (p.orderQty ?? p.buyQty).toNumber();
        const price = p.quotes[0]?.unitPrice?.toNumber() ?? null;
        return {
          itemId: p.id.toString(),
          purchased: p.status === PurchaseProposalStatus.PURCHASED,
          materialCode: p.material.code,
          materialName: p.material.name,
          unit: p.material.unit,
          signedQty,
          receivedQty: p.receivedQty.toNumber(),
          unitPrice: price,
          amount: price == null ? null : Math.round(signedQty * price),
          supplierName: p.supplierOrder?.supplier.name ?? p.quotes[0]?.supplierName ?? null,
          supplierOrderCode: p.supplierOrder
            ? supplierOrderCode(p.supplierOrder.seq, p.supplierOrder.year)
            : null,
        };
      })
      // Dòng đã đóng về 0 (huỷ lệnh đóng dòng chưa ký) không có tiền - bỏ.
      .filter((p) => p.signedQty > 0 || p.receivedQty > 0);
    return {
      requestId: req.id.toString(),
      fromSnapshot: saved != null,
      takenAt: snap.takenAt,
      floorStage: snap.floorStage,
      isMergedInvoice: order.productionInvoiceItem.productionInvoice?.isMerged ?? false,
      steelIssued: snap.steelIssuedForInvoice.map((s) => ({
        materialCode: matById.get(s.materialId)?.code ?? `#${s.materialId}`,
        materialName: matById.get(s.materialId)?.name ?? '',
        barLengthMm: s.barLengthMm,
        bars: s.bars,
        receivedBars: s.receivedBars,
      })),
      signedPurchases,
      signedAmountTotal: signedPurchases.reduce((sum, p) => sum + (p.amount ?? 0), 0),
      purchasedAmountTotal: signedPurchases
        .filter((p) => p.purchased)
        .reduce((sum, p) => sum + (p.amount ?? 0), 0),
      missingPriceCount: signedPurchases.filter((p) => p.amount == null).length,
      stages,
    };
  }

  /**
   * Q3: sắt tổ cắt đã nhận mà chưa cắt, theo loại sắt (mm) = Σ cây đã nhận × dài cây - Σ đoạn đã báo cắt (mọi SKU, kể cả SKU đã
   * huỷ) × dài đoạn - Σ đã nhập trả. Không trừ tề đầu / mạch cưa (cận trên, dễ hiểu cho QLSX). Tự tính vì tiến độ Phôi bỏ SKU đã huỷ
   * khỏi lệnh - lệnh huỷ hết không còn dòng nào.
   */
  private async steelLeftoverMm(db: PrismaTx, piId: bigint): Promise<Map<string, number>> {
    const [manualLeft, issues, cuts, returns] = await Promise.all([
      loadManualCuts(db, piId),
      db.steelIssue.findMany({
        where: { productionInvoiceId: piId, status: { not: SteelIssueStatus.ISSUED } },
        select: { materialId: true, barLengthMm: true, barCount: true, receivedBarCount: true },
      }),
      db.cutPatternSegment.findMany({
        where: { cutBundle: { steelIssue: { productionInvoiceId: piId } } },
        select: {
          qty: true,
          segmentSpec: { select: { cutLengthMm: true } },
          cutBundle: { select: { steelIssue: { select: { materialId: true } } } },
        },
      }),
      db.steelReturn.findMany({
        where: { productionInvoiceId: piId },
        select: { ...STEEL_RETURN_BARS_SELECT, materialId: true, lengthMm: true },
      }),
    ]);
    const m = new Map<string, number>();
    const add = (k: string, v: number) => m.set(k, (m.get(k) ?? 0) + v);
    for (const i of issues)
      add(i.materialId.toString(), (i.receivedBarCount ?? i.barCount) * i.barLengthMm);
    for (const c of cuts) {
      const materialId = c.cutBundle.steelIssue.materialId.toString();
      const cutLengthMm = c.segmentSpec.cutLengthMm.toNumber();
      // Đoạn cắt tay từ phôi dư không tốn cây đã nhận.
      const barMm = manualLeft.barMmOf(materialId, cutLengthMm);
      add(materialId, -manualLeft.takeFrom(materialId, cutLengthMm, c.qty) * barMm);
    }
    // Nghiệp vụ 28/11 (phương án a): trừ số cây đã rời tổ cắt (thủ kho đếm thiếu thì phần chênh còn ở tổ), không trừ số QLSX ghi.
    const left = barsLeftCutTeamById(returns);
    for (const r of returns) {
      add(r.materialId.toString(), -r.lengthMm * (left.get(r.id.toString()) ?? r.bars));
    }
    for (const [k, v] of m) m.set(k, Math.max(0, Math.round(v)));
    return m;
  }

  // ─── Q3: sắt đã xuất chưa cắt của SKU đã huỷ (QLSX quyết) ──────────────────────────────────────────────────────────────

  /**
   * Đề nghị đã duyệt mà lệnh có phiếu xuất sắt, chưa "Ngưng" - QLSX cần quyết (hoặc đang cho cắt tiếp). Nghiệp vụ 28/11 (phương án
   * a): đã "Ngưng" mà thủ kho đếm thiếu cây trả về, phần thiếu chưa xử lý -> vẫn hiện để QLSX "Ghi trả thêm" / "Xác nhận mất".
   */
  async listCutSteel(): Promise<CutSteelRowDto[]> {
    const rows = await this.prisma.productionOrderCancelRequest.findMany({
      where: {
        status: ProductionOrderCancelStatus.APPROVED,
        OR: [
          { cutDecision: null },
          { cutDecision: ProductionOrderCutDecision.CONTINUE },
          {
            cutDecision: ProductionOrderCutDecision.STOP,
            steelReturns: {
              some: {
                status: SteelReturnStatus.CONFIRMED,
                shortLostAt: null,
                confirmedBars: { lt: this.prisma.steelReturn.fields.bars },
              },
            },
          },
        ],
        productionOrder: {
          productionInvoiceItem: { productionInvoice: { steelIssues: { some: {} } } },
        },
      },
      include: REQUEST_INCLUDE,
      orderBy: { id: 'desc' },
      take: 100,
    });
    const out: CutSteelRowDto[] = [];
    for (const r of rows) {
      const piId = r.productionOrder.productionInvoiceItem.productionInvoice?.id;
      if (piId == null) continue;
      const row = await this.cutSteelRow(r, piId);
      // Đã ngưng: chỉ hiện khi còn phần thiếu treo (dòng thiếu đã ghi trả thêm đủ thì thôi).
      if (r.cutDecision === ProductionOrderCutDecision.STOP && row.shortReturns.length === 0)
        continue;
      out.push(row);
    }
    return out;
  }

  private async cutSteelRow(r: RequestRow, piId: bigint): Promise<CutSteelRowDto> {
    const [pi, issues, returns, otherActive] = await Promise.all([
      this.prisma.productionInvoice.findUnique({ where: { id: piId }, select: { isMerged: true } }),
      this.prisma.steelIssue.findMany({
        where: { productionInvoiceId: piId },
        select: {
          materialId: true,
          barLengthMm: true,
          barCount: true,
          status: true,
          material: { select: { code: true, name: true } },
        },
      }),
      this.prisma.steelReturn.findMany({
        where: { productionInvoiceId: piId },
        select: {
          ...STEEL_RETURN_BARS_SELECT,
          cancelRequestId: true,
          materialId: true,
          lengthMm: true,
          createdAt: true,
          confirmedAt: true,
          material: { select: { code: true } },
        },
        orderBy: { id: 'asc' },
      }),
      this.prisma.productionOrder.count({
        where: {
          productionInvoiceItem: { productionInvoiceId: piId },
          status: { not: ProductionOrderStatus.CANCELLED },
          floorStage: { not: 'FINISHED' },
        },
      }),
    ]);
    const byMat = new Map<string, CutSteelRowDto['materials'][number]>();
    for (const i of issues) {
      const k = i.materialId.toString();
      const m = byMat.get(k) ?? {
        materialId: k,
        materialCode: i.material.code,
        materialName: i.material.name,
        barLengthsMm: [],
        unreceivedBars: 0,
        leftoverMm: 0,
        returnedMm: 0,
      };
      if (!m.barLengthsMm.includes(i.barLengthMm)) m.barLengthsMm.push(i.barLengthMm);
      if (i.status === SteelIssueStatus.ISSUED) m.unreceivedBars += i.barCount;
      byMat.set(k, m);
    }
    // Nghiệp vụ 28/11 (phương án a): "đã nhập trả" = số cây đã rời tổ cắt (thủ kho đếm thiếu thì phần chênh còn ở tổ).
    const left = barsLeftCutTeamById(returns);
    // Lỗi 3 (nghiệp vụ báo 28/11): "Tổ cắt còn" hiện cùng công thức với lúc báo cắt / cho cắt tiếp (sắt dùng được sau tề đầu - đoạn đã
    // báo kể cả mạch cưa - đã nhập trả) - trước hiện cận trên không trừ tề đầu / mạch cưa nên lệch với số báo cắt (3.010 / 2.998).
    // Phép chặn "Ngưng - nhập trả" vẫn dùng cận trên (steelLeftoverMm) để trả được cây nguyên chưa cắt.
    for (const materialId of byMat.keys()) {
      const usage = await loadSteelUsage(this.prisma, piId, BigInt(materialId));
      const returnedMm = returns
        .filter((x) => x.materialId.toString() === materialId)
        .reduce((t, x) => t + x.lengthMm * (left.get(x.id.toString()) ?? x.bars), 0);
      byMat.get(materialId)!.leftoverMm = Math.max(
        0,
        Math.floor(usage.usableMm - usage.reportedMm - returnedMm),
      );
    }
    const outstanding = outstandingShortById(returns);
    for (const ret of returns) {
      const m = byMat.get(ret.materialId.toString());
      if (m) m.returnedMm += ret.lengthMm * (left.get(ret.id.toString()) ?? ret.bars);
    }
    return {
      request: this.toDto(r),
      isMergedInvoice: pi?.isMerged ?? false,
      otherSkuActive: otherActive > 0,
      materials: [...byMat.values()].map((m) => ({
        ...m,
        barLengthsMm: m.barLengthsMm.sort((a, b) => b - a),
      })),
      returns: returns.map((x) => ({
        id: x.id.toString(),
        materialCode: x.material.code,
        lengthMm: x.lengthMm,
        bars: x.bars,
        confirmedBars:
          x.status === SteelReturnStatus.CONFIRMED ? (x.confirmedBars ?? x.bars) : null,
        lostBars: x.shortLostAt
          ? Math.max(0, (left.get(x.id.toString()) ?? 0) - (x.confirmedBars ?? x.bars))
          : 0,
        makeupForId: x.makeupForId?.toString() ?? null,
        createdAt: x.createdAt,
      })),
      // Chỉ dòng của chính đề nghị này (lệnh gộp có thể có nhiều SKU huỷ cùng PI).
      shortReturns: returns
        .filter((x) => x.cancelRequestId === r.id && outstanding.has(x.id.toString()))
        .map((x) => ({
          id: x.id.toString(),
          materialCode: x.material.code,
          lengthMm: x.lengthMm,
          bars: x.bars,
          confirmedBars: x.confirmedBars ?? x.bars,
          outstandingBars: outstanding.get(x.id.toString())!,
          confirmedAt: x.confirmedAt,
        })),
    };
  }

  /**
   * Q3 (nghiệp vụ 24/11/2026): QLSX quyết từng trường hợp. CONTINUE = tổ cắt cắt tiếp cho SKU đã huỷ (tới số cần cũ), đoạn vào dư
   * kho Phôi (Q2). STOP = ngưng; cây còn lại (nguyên hoặc lẻ) nhập trả kho Phôi của xưởng làm lệnh - vào tồn đúng chiều dài, lệnh sau
   * dùng cây lẻ trước (CS2). Tổng mm trả không vượt sắt tổ cắt đã nhận chưa cắt. STOP là quyết định cuối.
   */
  async decideCut(
    actor: CancelActor,
    requestId: string,
    dto: DecideCutDto,
  ): Promise<CutSteelRowDto> {
    const id = parseBigIntId(requestId);
    const returns = dto.decision === ProductionOrderCutDecision.STOP ? (dto.returns ?? []) : [];
    if (dto.decision === ProductionOrderCutDecision.CONTINUE && (dto.returns?.length ?? 0) > 0) {
      throw new BadRequestException('Cho cắt tiếp thì không nhập trả cây');
    }
    const head = await this.prisma.productionOrderCancelRequest.findUnique({
      where: { id },
      select: {
        status: true,
        productionOrder: {
          select: { productionInvoiceItem: { select: { productionInvoiceId: true } } },
        },
      },
    });
    if (!head) throw new NotFoundException(`Không tìm thấy đề nghị huỷ ${requestId}`);
    if (head.status !== ProductionOrderCancelStatus.APPROVED) {
      throw new ConflictException('Chỉ quyết sắt của SKU Sếp đã duyệt huỷ');
    }
    const piId = head.productionOrder.productionInvoiceItem.productionInvoiceId;
    if (piId == null)
      throw new ConflictException('SKU này chưa thuộc lệnh nào - không có sắt để quyết');

    await this.prisma.$transaction(async (tx) => {
      await lockBusinessKey(tx, `steel-return:${piId}`);
      const fresh = await tx.productionOrderCancelRequest.findUniqueOrThrow({
        where: { id },
        select: { cutDecision: true },
      });
      if (fresh.cutDecision === ProductionOrderCutDecision.STOP) {
        throw new ConflictException('Đã ngưng cắt SKU này rồi - không đổi được');
      }
      if (returns.length > 0) {
        const issues = await tx.steelIssue.findMany({
          where: { productionInvoiceId: piId },
          select: { materialId: true, barLengthMm: true, status: true },
        });
        // Đọc trong khoá steel-return:{PI} - 2 lần trả cùng lúc không vượt.
        const leftoverByMat = await this.steelLeftoverMm(tx, piId);
        const mmByMat = new Map<string, number>();
        for (const line of returns) {
          const mine = issues.filter((i) => i.materialId.toString() === line.materialId);
          if (mine.length === 0) {
            throw new BadRequestException(`Loại sắt ${line.materialId} không xuất cho lệnh này`);
          }
          if (mine.some((i) => i.status === SteelIssueStatus.ISSUED)) {
            throw new ConflictException(
              'Còn phiếu xuất sắt loại này tổ cắt chưa xác nhận nhận - xác nhận nhận trước rồi mới nhập trả',
            );
          }
          const maxLen = Math.max(...mine.map((i) => i.barLengthMm));
          if (line.lengthMm > maxLen) {
            throw new BadRequestException(
              `Cây trả dài ${line.lengthMm} mm - dài hơn cây đã xuất (${maxLen} mm)`,
            );
          }
          mmByMat.set(
            line.materialId,
            (mmByMat.get(line.materialId) ?? 0) + line.lengthMm * line.bars,
          );
        }
        for (const [materialId, mm] of mmByMat) {
          const left = leftoverByMat.get(materialId) ?? 0;
          if (mm > left) {
            throw new BadRequestException(
              `Trả ${mm.toLocaleString('vi-VN')} mm sắt - vượt sắt tổ cắt đã nhận chưa cắt (${left.toLocaleString('vi-VN')} mm)`,
            );
          }
        }
        const phoi = await new WorkshopWarehouseResolver(tx).phoiWarehouseOfPi(piId);
        // Nghiệp vụ 26/11 câu 2: QLSX chỉ ghi số cây trả (chờ xác nhận); thủ kho Phôi đếm + xác nhận thì mới ghi sổ kho
        // (confirmSteelReturn). Cây đã rời tổ cắt nên vẫn trừ khỏi sắt tổ cắt còn (steelLeftoverMm / tiến độ Phôi).
        for (const line of returns) {
          await tx.steelReturn.create({
            data: {
              cancelRequestId: id,
              productionInvoiceId: piId,
              materialId: parseBigIntId(line.materialId),
              lengthMm: line.lengthMm,
              bars: line.bars,
              warehouseId: phoi.id,
              createdById: actor.id,
              status: SteelReturnStatus.PENDING,
            },
          });
        }
      }
      await tx.productionOrderCancelRequest.update({
        where: { id },
        data: {
          cutDecision: dto.decision,
          cutDecidedById: actor.id,
          cutDecidedAt: new Date(),
          cutDecisionNote: dto.note?.trim() || null,
        },
      });
    });
    const row = await this.prisma.productionOrderCancelRequest.findUniqueOrThrow({
      where: { id },
      include: REQUEST_INCLUDE,
    });
    this.publish(row.productionOrderId, actor.id);
    return this.cutSteelRow(row, piId);
  }

  // ─── nghiệp vụ 26/11 câu 2: thủ kho Phôi xác nhận sắt tổ cắt trả về ─────────────────────────────────────────────────────────────

  /** Dòng trả sắt chờ thủ kho xác nhận (phạm vi kho của người xem; trống = mọi kho Phôi). */
  async listPendingSteelReturns(warehouseScope: string | null): Promise<PendingSteelReturnDto[]> {
    const rows = await this.prisma.steelReturn.findMany({
      where: { status: SteelReturnStatus.PENDING },
      orderBy: { id: 'asc' },
      take: 200,
      select: {
        id: true,
        productionInvoiceId: true,
        lengthMm: true,
        bars: true,
        createdAt: true,
        createdById: true,
        warehouseId: true,
        material: { select: { code: true, name: true } },
        cancelRequest: {
          select: {
            productionOrder: {
              select: {
                productionInvoiceItem: {
                  select: { lsxCode: true, mfgProduct: { select: { factoryCode: true } } },
                },
              },
            },
          },
        },
      },
    });
    const whIds = [...new Set(rows.map((r) => r.warehouseId))];
    const userIds = [...new Set(rows.map((r) => r.createdById))];
    const [warehouses, users] = await Promise.all([
      this.prisma.warehouse.findMany({
        where: { id: { in: whIds } },
        select: { id: true, code: true, name: true },
      }),
      this.prisma.user.findMany({
        where: { id: { in: userIds } },
        select: { id: true, firstName: true, lastName: true, username: true },
      }),
    ]);
    const whById = new Map(warehouses.map((w) => [w.id.toString(), w]));
    const userById = new Map(users.map((u) => [u.id, u]));
    return rows
      .filter(
        (r) => !warehouseScope || whById.get(r.warehouseId.toString())?.code === warehouseScope,
      )
      .map((r) => {
        const item = r.cancelRequest.productionOrder.productionInvoiceItem;
        const u = userById.get(r.createdById);
        const wh = whById.get(r.warehouseId.toString());
        return {
          id: r.id.toString(),
          productionInvoiceId: r.productionInvoiceId.toString(),
          lenhCode: item.lsxCode ?? '',
          factoryCode: item.mfgProduct.factoryCode,
          materialCode: r.material.code,
          materialName: r.material.name,
          lengthMm: r.lengthMm,
          bars: r.bars,
          warehouseName: wh?.name ?? '',
          createdByName: u ? [u.lastName, u.firstName].filter(Boolean).join(' ') || u.username : '',
          createdAt: r.createdAt.toISOString(),
        };
      });
  }

  /**
   * Thủ kho Phôi xác nhận số cây thực nhận (≤ số QLSX ghi) -> ghi sổ kho từ Sản xuất vào kho Phôi đúng chiều dài (cây lẻ CS2).
   * Đếm ít hơn: chỉ ghi số đếm được, phần chênh ghi lại để đối chiếu. Xác nhận 2 lần -> 409.
   */
  async confirmSteelReturn(
    actor: CancelActor,
    returnId: string,
    countedBars: number,
    warehouseScope: string | null,
  ): Promise<PendingSteelReturnDto[]> {
    const id = parseBigIntId(returnId);
    if (!Number.isInteger(countedBars) || countedBars < 0) {
      throw new BadRequestException('Số cây đếm được phải là số nguyên không âm');
    }
    const confirmed = await this.prisma.$transaction(async (tx) => {
      await lockBusinessKey(tx, `steel-return-confirm:${id}`);
      const row = await tx.steelReturn.findUnique({ where: { id } });
      if (!row) throw new NotFoundException(`Không tìm thấy dòng trả sắt ${returnId}`);
      if (row.status !== SteelReturnStatus.PENDING) {
        throw new ConflictException('Dòng trả sắt này đã được xác nhận rồi');
      }
      const wh = await tx.warehouse.findUniqueOrThrow({
        where: { id: row.warehouseId },
        select: { id: true, code: true },
      });
      if (warehouseScope && warehouseScope !== wh.code) {
        throw new ForbiddenException('Bạn chỉ xác nhận được sắt trả về kho mình phụ trách');
      }
      if (countedBars > row.bars) {
        throw new BadRequestException(
          `Đếm được ${countedBars} cây - nhiều hơn số QLSX ghi trả (${row.bars} cây). Báo QLSX ghi lại.`,
        );
      }
      await tx.steelReturn.update({
        where: { id },
        data: {
          status: SteelReturnStatus.CONFIRMED,
          confirmedBars: countedBars,
          confirmedById: actor.id,
          confirmedAt: new Date(),
        },
      });
      if (countedBars > 0) {
        const production = await tx.warehouse.findUniqueOrThrow({ where: { code: 'PRODUCTION' } });
        await this.stockLedger.postEntry(
          {
            fromWarehouseId: production.id,
            toWarehouseId: wh.id,
            materialId: row.materialId,
            qty: countedBars,
            refType: StockLedgerRefType.STEEL_RETURN,
            refId: row.id.toString(),
            createdById: actor.id,
            idempotencyKey: `steel-return:${row.id}`,
            stockLengthMm: row.lengthMm,
            note:
              `Tổ cắt trả cây - ngưng cắt SKU đã huỷ (đề nghị ${row.cancelRequestId}), thủ kho xác nhận` +
              (countedBars < row.bars ? ` ${countedBars}/${row.bars} cây` : ''),
          },
          tx,
        );
      }
      return row;
    });
    // Nghiệp vụ 28/11 (phương án a): đếm thiếu -> phần chênh vẫn tính còn ở tổ cắt, báo QLSX đi tìm (sau commit, lỗi không chặn).
    if (countedBars < confirmed.bars) await this.emitSteelReturnShort(confirmed, countedBars);
    return this.listPendingSteelReturns(warehouseScope);
  }

  private async emitSteelReturnShort(
    row: {
      id: bigint;
      productionInvoiceId: bigint;
      materialId: bigint;
      lengthMm: number;
      bars: number;
      cancelRequestId: bigint;
    },
    countedBars: number,
  ): Promise<void> {
    try {
      const [codes, material, req] = await Promise.all([
        loadLenhDisplayCodes(this.prisma, [row.productionInvoiceId]),
        this.prisma.material.findUnique({
          where: { id: row.materialId },
          select: { code: true, name: true },
        }),
        this.prisma.productionOrderCancelRequest.findUnique({
          where: { id: row.cancelRequestId },
          select: {
            productionOrder: { select: { mfgProduct: { select: { factoryCode: true } } } },
          },
        }),
      ]);
      await this.notifications.emit('STEEL_RETURN_SHORT', {
        entityId: row.id.toString(),
        dedupeKey: `STEEL_RETURN_SHORT:${row.id}`,
        params: {
          lenhCode: codes.get(row.productionInvoiceId.toString()) ?? `#${row.productionInvoiceId}`,
          factoryCode: req?.productionOrder.mfgProduct.factoryCode ?? '',
          materialCode: material?.code ?? '',
          // 05/12 (E04): tên vật tư (tin dùng thay mã) + đơn vị cây.
          materialName: material?.name,
          unitLabel: 'cây',
          lengthMm: row.lengthMm,
          recordedBars: row.bars,
          countedBars,
        },
      });
    } catch (error) {
      this.logger.error(
        `Không báo được thiếu cây sắt trả về (dòng ${row.id}): ${(error as Error).message}`,
      );
    }
  }

  /**
   * Nghiệp vụ 28/11 (phương án a): QLSX tìm thấy cây thủ kho đếm thiếu -> ghi trả thêm `bars` cây (≤ phần thiếu còn treo) thành 1
   * dòng mới chờ thủ kho Phôi xác nhận, trỏ về dòng thiếu. Khoá steel-return:{PI} (cùng khoá "Ngưng cắt").
   */
  async makeupSteelReturn(
    actor: CancelActor,
    returnId: string,
    bars: number,
  ): Promise<CutSteelRowDto[]> {
    const id = parseBigIntId(returnId);
    if (!Number.isInteger(bars) || bars < 1) {
      throw new BadRequestException('Số cây ghi trả thêm phải là số nguyên từ 1');
    }
    const row = await this.prisma.steelReturn.findUnique({ where: { id } });
    if (!row) throw new NotFoundException(`Không tìm thấy dòng trả sắt ${returnId}`);
    const done = await this.prisma.$transaction(async (tx) => {
      await lockBusinessKey(tx, `steel-return:${row.productionInvoiceId}`);
      const outstanding = await this.outstandingShortInTx(tx, row.productionInvoiceId, id);
      if (bars > outstanding) {
        throw new BadRequestException(
          outstanding === 0
            ? 'Dòng này không còn thiếu cây nào để ghi trả thêm'
            : `Chỉ còn thiếu ${outstanding} cây - không ghi trả thêm ${bars} cây được`,
        );
      }
      await tx.steelReturn.create({
        data: {
          cancelRequestId: row.cancelRequestId,
          productionInvoiceId: row.productionInvoiceId,
          materialId: row.materialId,
          lengthMm: row.lengthMm,
          bars,
          warehouseId: row.warehouseId,
          createdById: actor.id,
          status: SteelReturnStatus.PENDING,
          makeupForId: id,
        },
      });
      return outstanding - bars === 0;
    });
    if (done) await this.resolveSteelReturnShort(id);
    return this.listCutSteel();
  }

  /**
   * Nghiệp vụ 28/11 (phương án a): QLSX không tìm thấy -> xác nhận mất phần thiếu còn treo. Phần đó rời tổ cắt (hao hụt), không ghi
   * sổ kho. Bắt buộc ghi lý do.
   */
  async markSteelReturnLost(
    actor: CancelActor,
    returnId: string,
    note: string,
  ): Promise<CutSteelRowDto[]> {
    const id = parseBigIntId(returnId);
    const reason = note?.trim();
    if (!reason) throw new BadRequestException('Phải ghi lý do xác nhận mất');
    const row = await this.prisma.steelReturn.findUnique({ where: { id } });
    if (!row) throw new NotFoundException(`Không tìm thấy dòng trả sắt ${returnId}`);
    await this.prisma.$transaction(async (tx) => {
      await lockBusinessKey(tx, `steel-return:${row.productionInvoiceId}`);
      const outstanding = await this.outstandingShortInTx(tx, row.productionInvoiceId, id);
      if (outstanding === 0) {
        throw new ConflictException(
          'Dòng này không còn thiếu cây nào (đã ghi trả thêm đủ hoặc đã xác nhận mất)',
        );
      }
      await tx.steelReturn.update({
        where: { id },
        data: { shortLostAt: new Date(), shortLostById: actor.id, shortLostNote: reason },
      });
    });
    await this.resolveSteelReturnShort(id);
    return this.listCutSteel();
  }

  /** Phần thiếu còn treo của 1 dòng (đọc trong khoá steel-return:{PI}). */
  private async outstandingShortInTx(tx: PrismaTx, piId: bigint, rowId: bigint): Promise<number> {
    const rows = await tx.steelReturn.findMany({
      where: { productionInvoiceId: piId },
      select: STEEL_RETURN_BARS_SELECT,
    });
    if (!rows.some((r) => r.id === rowId)) {
      throw new NotFoundException(`Không tìm thấy dòng trả sắt ${rowId}`);
    }
    return outstandingShortById(rows).get(rowId.toString()) ?? 0;
  }

  private async resolveSteelReturnShort(rowId: bigint): Promise<void> {
    try {
      await this.notifications.resolve({
        entityType: 'STEEL_RETURN',
        entityId: rowId.toString(),
        types: ['STEEL_RETURN_SHORT'],
      });
    } catch (error) {
      this.logger.error(
        `Không đóng được thông báo thiếu cây (dòng ${rowId}): ${(error as Error).message}`,
      );
    }
  }

  // ─── KHSX đề nghị / rút lại ─────────────────────────────────────────────────────────────────────────────────────────────

  async request(
    actor: CancelActor,
    input: { productionOrderId: string; reason: string },
  ): Promise<OrderCancelRequestDto> {
    const reason = input.reason?.trim();
    if (!reason) throw new BadRequestException('Phải ghi lý do huỷ');
    const orderId = parseBigIntId(input.productionOrderId);
    const order = await this.prisma.productionOrder.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        status: true,
        floorStage: true,
        productionInvoiceItemId: true,
        productionInvoiceItem: {
          select: {
            lsxCode: true,
            productionInvoice: { select: { code: true } },
            mfgProduct: { select: { factoryCode: true } },
          },
        },
      },
    });
    if (!order)
      throw new NotFoundException(`Không tìm thấy lệnh sản xuất ${input.productionOrderId}`);
    if (order.status === ProductionOrderStatus.CANCELLED) {
      throw new ConflictException('Lệnh này đã huỷ');
    }
    this.assertNotFinished(order.floorStage);
    await this.assertNotShipped(this.prisma, order.productionInvoiceItemId);

    let created: RequestRow;
    try {
      created = await this.prisma.productionOrderCancelRequest.create({
        data: { productionOrderId: orderId, reason, requestedById: actor.id },
        include: REQUEST_INCLUDE,
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('Lệnh này đã có đề nghị huỷ đang chờ Sếp duyệt');
      }
      throw error;
    }

    const item = order.productionInvoiceItem;
    try {
      await this.notifications.emit('PO_CANCEL_PENDING', {
        entityId: orderId.toString(),
        actorId: actor.id,
        dedupeKey: `PO_CANCEL_PENDING:${created.id}`,
        params: {
          lenhCode: item.lsxCode ?? item.productionInvoice?.code ?? `#${orderId}`,
          factoryCode: item.mfgProduct.factoryCode,
          requestedByName: fullName(created.requestedBy),
          reason,
        },
      });
    } catch (error) {
      this.logger.error(`Không báo được đề nghị huỷ ${created.id}: ${(error as Error).message}`);
    }
    this.publish(orderId, actor.id);
    return this.toDto(created);
  }

  async withdraw(actor: CancelActor, requestId: string): Promise<OrderCancelRequestDto> {
    const id = parseBigIntId(requestId);
    const row = await this.prisma.productionOrderCancelRequest.findUnique({ where: { id } });
    if (!row) throw new NotFoundException(`Không tìm thấy đề nghị huỷ ${requestId}`);
    if (row.requestedById !== actor.id && !actor.roles.includes('ADMIN')) {
      throw new ConflictException('Chỉ người đề nghị (hoặc Admin) được rút lại đề nghị huỷ');
    }
    const { count } = await this.prisma.productionOrderCancelRequest.updateMany({
      where: { id, status: ProductionOrderCancelStatus.PENDING },
      data: { status: ProductionOrderCancelStatus.WITHDRAWN, decidedAt: new Date() },
    });
    if (count === 0) throw new ConflictException('Đề nghị huỷ không còn chờ duyệt - tải lại trang');
    await this.resolvePending(row.productionOrderId, id);
    this.publish(row.productionOrderId, actor.id);
    return this.toDto(
      await this.prisma.productionOrderCancelRequest.findUniqueOrThrow({
        where: { id },
        include: REQUEST_INCLUDE,
      }),
    );
  }

  // ─── Sếp quyết ─────────────────────────────────────────────────────────────────────────────────────────────────────────

  async decide(
    actor: CancelActor,
    requestId: string,
    input: { approve: boolean; note?: string },
  ): Promise<OrderCancelRequestDto> {
    const id = parseBigIntId(requestId);
    const note = input.note?.trim() || undefined;
    const row = await this.prisma.productionOrderCancelRequest.findUnique({
      where: { id },
      include: REQUEST_INCLUDE,
    });
    if (!row) throw new NotFoundException(`Không tìm thấy đề nghị huỷ ${requestId}`);
    if (row.status !== ProductionOrderCancelStatus.PENDING) {
      throw new ConflictException(`Đề nghị huỷ đã ở trạng thái ${row.status} - tải lại trang`);
    }
    const item = row.productionOrder.productionInvoiceItem;
    const lenhCode = item.lsxCode ?? item.productionInvoice?.code ?? row.productionOrder.poNumber;
    const factoryCode = item.mfgProduct.factoryCode;

    if (!input.approve) {
      if (!note) throw new BadRequestException('Từ chối phải ghi lý do');
      const { count } = await this.prisma.productionOrderCancelRequest.updateMany({
        where: { id, status: ProductionOrderCancelStatus.PENDING },
        data: {
          status: ProductionOrderCancelStatus.REJECTED,
          decidedById: actor.id,
          decidedAt: new Date(),
          decisionNote: note,
        },
      });
      if (count === 0)
        throw new ConflictException('Đề nghị huỷ vừa được xử lý ở nơi khác - tải lại trang');
      await this.resolvePending(row.productionOrderId, id);
      await this.emitSafe('PO_CANCEL_DECIDED', row.productionOrderId, actor.id, {
        lenhCode,
        factoryCode,
        approved: false,
        note,
        requestedById: row.requestedById,
      });
      this.publish(row.productionOrderId, actor.id);
      return this.toDto(
        await this.prisma.productionOrderCancelRequest.findUniqueOrThrow({
          where: { id },
          include: REQUEST_INCLUDE,
        }),
      );
    }

    const outcome = await this.prisma.$transaction(
      async (tx) => this.approveInTx(tx, actor, id, row.productionOrderId, note),
      { timeout: 30_000 },
    );

    // Sau commit, best-effort (cùng kiểu Kết thúc lệnh): lỗi ở đây chỉ log, không làm hỏng việc huỷ đã ghi.
    await this.afterApproved(outcome, actor.id);
    // Q6 (nghiệp vụ 26/11/2026): khung đã đan của SKU vừa huỷ thành tồn khung đan kho thành phẩm - cấp ngay cho lệnh đang chạy cần
    // đúng mảnh + màu dây (best-effort, lỗi chỉ log).
    // Khung đang chuyển tới lệnh vừa huỷ (chưa nhận) vẫn chờ thủ kho nơi nhận nhập số thực nhận; chưa tính vào tồn của lệnh
    // huỷ này cho tới khi xác nhận.
    await this.wovenStock?.allocateAll(actor.id);

    await this.resolvePending(row.productionOrderId, id);
    for (const batchId of outcome.closedDeadlineBatchIds) {
      await this.step('đóng thông báo đổi mốc', () =>
        this.notifications.resolve({
          entityType: 'DEADLINE_CHANGE_BATCH',
          entityId: batchId.toString(),
          types: ['DEADLINE_CHANGE_PENDING'],
        }),
      );
    }
    await this.emitSafe('PO_CANCEL_DECIDED', row.productionOrderId, actor.id, {
      lenhCode,
      factoryCode,
      approved: true,
      note: [note, outcome.replanNote].filter(Boolean).join('. ') || undefined,
      requestedById: row.requestedById,
    });
    await this.emitSafe('PO_CANCELLED', row.productionOrderId, actor.id, {
      lenhCode,
      factoryCode,
      reason: row.reason,
      signedLineCount: outcome.signedLineCount,
    });
    // 01/12/2026 (quản lý trả lời QA 30/11): Sales cũng phải biết đơn của mình vừa bị huỷ lệnh + lý do.
    await this.emitSalesCancelled(outcome, row.id, actor.id, {
      factoryCode,
      lenhCode,
      quantity: row.productionOrder.quantity,
      reason: row.reason,
      note,
    });
    this.publish(row.productionOrderId, actor.id);
    if (outcome.salesOrderId != null) {
      this.realtime.publishEntityChanged({
        entity: 'SALES_ORDER',
        entityId: outcome.salesOrderId,
        action: 'UPDATED',
        actorId: actor.id,
      });
    }
    if (outcome.productionInvoiceId != null) {
      this.realtime.publishEntityChanged({
        entity: 'PRODUCTION_INVOICE',
        entityId: outcome.productionInvoiceId,
        action: 'UPDATED',
        actorId: actor.id,
      });
    }
    return this.toDto(
      await this.prisma.productionOrderCancelRequest.findUniqueOrThrow({
        where: { id },
        include: REQUEST_INCLUDE,
      }),
    );
  }

  /** Phần ghi trong 1 transaction: đổi trạng thái lệnh/dòng, cấp dòng SKU mới, chụp số hàng từng công đoạn. */
  private async approveInTx(
    tx: PrismaTx,
    actor: CancelActor,
    requestId: bigint,
    orderId: bigint,
    note: string | undefined,
  ): Promise<ApproveOutcome> {
    // Lỗi Cao 1 (review IT 23/11, còn ở 02016a3): khoá theo CẢ LỆNH (PI) trước - 2 lượt duyệt huỷ 2 SKU của cùng lệnh gộp gần như
    // cùng lúc trước đây mỗi lượt chỉ khoá dòng SKU của mình, đếm "SKU còn chạy" đều thấy SKU kia nên không lượt nào chuyển lệnh
    // sang CANCELLED (lệnh thành DONE, dòng mua vẫn mở, phương án cũ vẫn APPROVED). Thứ tự khoá: PI -> dòng lệnh.
    const head = await tx.productionOrder.findUniqueOrThrow({
      where: { id: orderId },
      select: { productionInvoiceItem: { select: { productionInvoiceId: true } } },
    });
    const lockPiId = head.productionInvoiceItem.productionInvoiceId;
    if (lockPiId != null) {
      await lockBusinessKey(tx, orderCancelPiLockKey(lockPiId));
      // 26/12/2026: xếp hàng với lượt lưu / duyệt bảng cắt của lệnh - chen giữa lúc bảng đọc SKU và lúc ghi thì bảng còn tính SKU vừa huỷ.
      await lockPiForPlan(tx, lockPiId);
    }
    // Khoá dòng lệnh: chặn 2 lượt duyệt / Kết thúc / Bắt đầu chen giữa lúc đang huỷ.
    await tx.$queryRaw`SELECT "id" FROM "production_orders" WHERE "id" = ${orderId} FOR UPDATE`;
    const order = await tx.productionOrder.findUniqueOrThrow({
      where: { id: orderId },
      include: { productionInvoiceItem: true },
    });
    if (order.status === ProductionOrderStatus.CANCELLED) {
      throw new ConflictException('Lệnh này đã huỷ');
    }
    this.assertNotFinished(order.floorStage);
    const item = order.productionInvoiceItem;
    await this.assertNotShipped(tx, item.id);
    await this.assertNoOpenBookingLines(tx, item.id);

    const { count } = await tx.productionOrderCancelRequest.updateMany({
      where: { id: requestId, status: ProductionOrderCancelStatus.PENDING },
      data: {
        status: ProductionOrderCancelStatus.APPROVED,
        decidedById: actor.id,
        decidedAt: new Date(),
        decisionNote: note ?? null,
      },
    });
    if (count === 0)
      throw new ConflictException('Đề nghị huỷ vừa được xử lý ở nơi khác - tải lại trang');

    const snapshot = await this.snapshotWip(tx, order, item.productionInvoiceId);
    const lsxUsed =
      order.floorStartedAt != null ||
      snapshot.steelIssuedForInvoice.length > 0 ||
      snapshot.cutSegments.length > 0 ||
      snapshot.pieceBatches.length > 0 ||
      snapshot.boxesPacked > 0;
    const moveLsx = item.lsxCode != null && !lsxUsed;

    await tx.productionOrder.update({
      where: { id: orderId },
      data: {
        status: ProductionOrderStatus.CANCELLED,
        floorStage: 'FINISHED',
        ...(order.floorFinishedAt == null ? { floorFinishedAt: new Date() } : {}),
      },
    });
    await tx.productionInvoiceItem.update({
      where: { id: item.id },
      data: { cancelledAt: new Date(), ...(moveLsx ? { lsxCode: null } : {}) },
    });

    // Dòng SKU mới cho dòng đơn bán - "chưa lên lệnh" (productionInvoiceId NULL, chưa gửi QLSX). Dòng tạo tay (không gắn dòng
    // đơn) thì không cấp: không có đơn nào chờ hàng.
    let replacementItemId: bigint | null = null;
    if (item.salesOrderItemId != null) {
      const replacement = await tx.productionInvoiceItem.create({
        data: {
          salesOrderId: item.salesOrderId,
          salesOrderItemId: item.salesOrderItemId,
          mfgProductId: item.mfgProductId,
          productVariantId: item.productVariantId,
          wireMaterialId: item.wireMaterialId,
          cushionMaterialId: item.cushionMaterialId,
          // Câu 3 (nghiệp vụ 24/11): giữ đủ số lượng cũ (KHSX tự bớt nếu hàng đã làm vẫn dùng được); BỎ mốc cũ - lên lệnh lại KHSX
          // đặt mốc mới. Hạn giao là của dòng đơn bán (Sales), giữ nguyên.
          quantity: item.quantity,
          materialDeadline: null,
          finishedMaterialDeadline: null,
          deliveryDeadline: item.deliveryDeadline,
          // Quản lý chốt 21/12/2026 (câu 1): làm lại vẫn giữ số LSX cũ (giấy tờ nhà máy và file Kế hoạch SX đi theo số này). Đã làm dở
          // thì dòng huỷ giữ số để tra lịch sử, dòng mới mang cùng số (unique chỉ tính dòng chưa huỷ).
          lsxCode: item.lsxCode,
        },
      });
      replacementItemId = replacement.id;
    }

    await tx.productionOrderCancelRequest.update({
      where: { id: requestId },
      data: {
        wipSnapshot: snapshot as unknown as Prisma.InputJsonValue,
        replacementItemId,
      },
    });

    const closedDeadlineBatchIds = await this.cancelPendingDeadlineChanges(tx, item.id);

    // Lệnh không còn dòng SKU nào chạy -> cả lệnh Huỷ.
    let invoiceCancelled = false;
    if (item.productionInvoiceId != null) {
      const live = await tx.productionInvoiceItem.count({
        where: { productionInvoiceId: item.productionInvoiceId, cancelledAt: null },
      });
      if (live === 0) {
        await tx.productionInvoice.update({
          where: { id: item.productionInvoiceId },
          data: { status: ProductionInvoiceStatus.CANCELLED },
        });
        invoiceCancelled = true;
      }
    }

    const auditClient = tx as unknown as Pick<PrismaClient, 'auditLog'>;
    await writeAuditLog(auditClient, this.cls, {
      action: AuditAction.UPDATE,
      tableName: 'ProductionOrder',
      recordId: orderId.toString(),
      oldValue: { status: order.status, floorStage: order.floorStage },
      newValue: {
        status: ProductionOrderStatus.CANCELLED,
        floorStage: 'FINISHED',
        cancelRequestId: requestId.toString(),
        replacementItemId: replacementItemId?.toString() ?? null,
        lsxMoved: moveLsx,
      },
    });

    return {
      orderId,
      itemId: item.id,
      productionInvoiceId: item.productionInvoiceId,
      salesOrderId: item.salesOrderId,
      salesOrderItemId: item.salesOrderItemId,
      invoiceCancelled,
      steelIssued: snapshot.steelIssuedForInvoice.length > 0,
      signedLineCount: 0,
      replanNote: undefined,
      closedDeadlineBatchIds,
    };
  }

  /**
   * Yêu cầu đổi mốc còn chờ Sếp của dòng vừa huỷ hết ý nghĩa -> huỷ theo (cùng cách DeadlineChangesService.cancelRequest: khoá lô,
   * lô hết yêu cầu chờ thì đóng). Thử sống 23/11: dòng đã huỷ vẫn hiện "Chờ Sếp duyệt lại". Trả id lô vừa đóng để đóng thông báo.
   */
  private async cancelPendingDeadlineChanges(tx: PrismaTx, itemId: bigint): Promise<bigint[]> {
    const pending = await tx.deadlineChangeRequest.findMany({
      where: { productionInvoiceItemId: itemId, status: 'PENDING' },
      select: { id: true, batchId: true },
    });
    const closed: bigint[] = [];
    for (const req of pending) {
      await lockBusinessKey(tx, `deadline-change:batch:${req.batchId.toString()}`);
      await tx.deadlineChangeRequest.updateMany({
        where: { id: req.id, status: 'PENDING' },
        data: { status: 'CANCELLED', decidedAt: new Date() },
      });
      const siblings = await tx.deadlineChangeRequest.findMany({
        where: { batchId: req.batchId },
        select: { status: true },
      });
      if (!siblings.some((s) => s.status === 'PENDING')) {
        const anyDecided = siblings.some((s) => s.status === 'APPROVED' || s.status === 'REJECTED');
        await tx.deadlineChangeBatch.update({
          where: { id: req.batchId },
          data: { status: anyDecided ? 'DECIDED' : 'CANCELLED' },
        });
        closed.push(req.batchId);
      }
    }
    return closed;
  }

  /**
   * Sau commit: nhả / tính lại phần của lệnh. Mỗi bước try/catch riêng (cùng kiểu releaseReservationsIfPiFinished) - bước sau
   * vẫn chạy khi bước trước lỗi; mọi bước idempotent.
   */
  private async afterApproved(outcome: ApproveOutcome, actorId: string): Promise<void> {
    const piId = outcome.productionInvoiceId;
    if (piId == null) return;
    // Lỗi Cao 1: lượt duyệt huỷ SKU khác của cùng lệnh có thể đã chuyển cả lệnh sang CANCELLED sau khi lượt này commit - đọc lại để
    // đi đúng nhánh "cả lệnh huỷ" (idempotent), không tính lại phương án / mua cho lệnh đã huỷ hẳn.
    if (!outcome.invoiceCancelled && (await this.isInvoiceCancelled(piId))) {
      outcome.invoiceCancelled = true;
    }

    // Mọi lệnh SX còn lại của PI đã Kết thúc (hoặc cả lệnh huỷ) -> nhả giữ chỗ vật tư + giữ đoạn như luồng Kết thúc.
    await this.productionOrders.releaseReservationsIfPiFinished(outcome.itemId);
    // Đợt 2 - Q2 (nghiệp vụ 24/11/2026): đoạn đã cắt + KCS đạt của SKU huỷ tự vào dư kho Phôi (tính lại ngay, không chờ lần KCS sau).
    // Công tắc SEGMENT_STOCK_ENABLED tắt thì không làm gì; lỗi chỉ log.
    await this.segmentProduction.recomputeAfterQc(piId, actorId, `PO_CANCELLED:${outcome.orderId}`);

    if (outcome.invoiceCancelled) {
      // Lỗi Cao 1: báo rõ cho KHSX - tin của lượt duyệt trước (SKU khác) có thể ghi "đang tính lại phương án".
      outcome.replanNote =
        'Lệnh không còn SKU nào chạy nên cả lệnh đã huỷ; phương án cắt đang tính lại (nếu có) đã bỏ, dòng mua của lệnh đã đóng';
      await this.step('gỡ phương án cắt chưa duyệt', () =>
        this.prisma.$transaction((tx) => this.cuttingProposals.releaseForInvoice(tx, piId)),
      );
      // 26/12/2026: bước này lỗi mà chỉ ghi log thì người mua vẫn đặt hàng cho lệnh đã huỷ - báo Admin bấm làm bù.
      try {
        outcome.signedLineCount = await this.closePurchaseLinesOfCancelledInvoice(piId);
      } catch (error) {
        this.logger.error(`Huỷ lệnh - đóng dòng mua lỗi (PI ${piId}): ${(error as Error).message}`);
        outcome.replanNote =
          'Lệnh không còn SKU nào chạy nên cả lệnh đã huỷ; dòng mua của lệnh chưa đóng xong, Admin đã được báo để đóng nốt';
        await this.step('báo Admin dòng mua chưa đóng', () => this.emitCancelledCloseFailed(piId));
      }
      // Nhả lần nữa: lượt tính lại dòng mua đang chạy lúc huỷ có thể vừa giữ chỗ sau lần nhả ở trên (25/12/2026). Bước đóng dòng mua đã
      // chờ khoá của lượt đó, và từ đây lượt tính lại nào cũng thấy lệnh đã huỷ.
      await this.productionOrders.releaseReservationsIfPiFinished(outcome.itemId);
      // Lỗi C: nhu cầu chốt / pat của lệnh huỷ không còn -> tính lại mua gộp cho xưởng (hạ phần thừa chưa ký, đặt lại chỗ mua).
      await this.recomputeSharedPoolAfterCancel(piId);
      await this.step('đóng thông báo cần xử lý của lệnh huỷ', () =>
        this.resolveNoticesOfCancelledInvoice(piId),
      );
      return;
    }

    // Lỗi Cao 2 (review IT 23/11): mọi SKU còn lại đã Kết thúc (xưởng làm xong) -> giữ chỗ vừa nhả ở trên, KHÔNG tính lại phương
    // án, dòng mua chỉ hạ phần của SKU huỷ (tính lại như thường thì giữ chỗ trở lại và có thể mua thêm cho lệnh đã xong, không còn
    // lần Kết thúc nào để nhả).
    if (!(await this.hasUnfinishedLiveOrder(piId))) {
      const finishedNote =
        'Các SKU còn lại của lệnh đã Kết thúc hoặc chưa có lệnh sản xuất nên không tính lại phương án cắt';
      outcome.replanNote = `${finishedNote}; chưa hạ xong dòng mua ngoài sắt của SKU huỷ`;
      await this.step('hạ dòng mua ngoài sắt của SKU huỷ', async () => {
        const failed = await this.productionInvoices.lowerPurchasesAfterCancel(
          piId,
          `huỷ lệnh ${outcome.orderId}`,
        );
        if (failed.length === 0) {
          outcome.replanNote = `${finishedNote}; dòng mua ngoài sắt chỉ hạ phần của SKU huỷ`;
        }
      });
      // Nhả lần nữa, cùng lý do với nhánh huỷ cả lệnh ở trên.
      await this.productionOrders.releaseReservationsIfPiFinished(outcome.itemId);
      await this.step('đếm dòng mua đã ký', async () => {
        outcome.signedLineCount = await this.prisma.purchaseProposalItem.count({
          where: {
            proposal: { productionInvoiceId: piId },
            status: PurchaseProposalStatus.PURCHASING,
          },
        });
      });
      // Lỗi C: SKU huỷ bỏ nhu cầu chốt / pat của nó khỏi tồn chung xưởng -> hạ phần mua gộp thừa chưa ký (không đụng dòng theo lệnh).
      await this.recomputeSharedPoolAfterCancel(piId);
      return;
    }

    // Còn SKU chạy tiếp: tính lại phương án cắt (lệnh gộp, chưa xuất sắt) rồi mới tính lại 3 nguồn mua ngoài sắt - cùng thứ tự
    // với lúc duyệt (sắt trước, ngoài sắt trong onComplete).
    const replan = await this.replanSteelIfPossible(piId, actorId, outcome);
    if (!replan) {
      await this.step('tính lại dòng mua ngoài sắt', async () => {
        // Lỗi Cao 1: kiểm lại ngay trước khi ghi - lượt duyệt huỷ SKU cuối có thể vừa huỷ cả lệnh (nhánh đó tự đóng dòng mua).
        if (await this.isInvoiceCancelled(piId)) return;
        await this.productionInvoices.computeNonSteelPurchaseProposals(
          piId,
          `huỷ lệnh ${outcome.orderId}`,
          {
            lowerSignedOnDrop: true,
            dropUnneeded: true,
          },
        );
      });
    }
    await this.step('đếm dòng mua đã ký', async () => {
      outcome.signedLineCount = await this.prisma.purchaseProposalItem.count({
        where: {
          proposal: { productionInvoiceId: piId },
          status: PurchaseProposalStatus.PURCHASING,
        },
      });
    });
  }

  /**
   * Lệnh GỘP chưa xuất sắt: tính lại phương án cho các SKU còn lại (requestForInvoice bỏ lệnh đã huỷ - xem buildInvoiceJob), xong
   * thì duyệt thay nếu sạch rồi tính lại mua ngoài sắt. Đã xuất sắt / không phải lệnh gộp: giữ phương án (user chốt 23/11). Trả
   * true khi đã giao việc tính lại mua ngoài sắt cho onComplete.
   */
  private async replanSteelIfPossible(
    piId: bigint,
    actorId: string,
    outcome: ApproveOutcome,
  ): Promise<boolean> {
    if (outcome.steelIssued) {
      outcome.replanNote =
        'Lệnh đã xuất sắt nên giữ phương án cắt: tổ cắt cắt hết, phần của SKU huỷ thành dư';
      return false;
    }
    const pi = await this.prisma.productionInvoice.findUnique({
      where: { id: piId },
      select: { isMerged: true },
    });
    const approved = await this.prisma.cuttingProposal.count({
      where: { productionInvoiceId: piId, status: CuttingProposalStatus.APPROVED },
    });
    if (!pi?.isMerged || approved === 0) {
      if (!pi?.isMerged) {
        outcome.replanNote = 'Lệnh không gộp nên giữ phương án cắt của các SKU còn lại';
      }
      return false;
    }
    if (await this.usesImportedCut(piId)) {
      outcome.replanNote = {
        MARKED: 'Giữ bảng cắt cũ; thống kê Phôi cần nhập lại bảng cắt ở mục "Nhập bảng cắt"',
        NOT_NEEDED: 'Thống kê Phôi đã nhập bảng cắt mới cho các SKU còn lại',
        FAILED: 'Giữ bảng cắt cũ; chưa đánh dấu được lệnh cần nhập lại bảng cắt - báo Admin',
      }[await this.markCutReimportAfterCancel(piId)];
      return false;
    }
    try {
      const context = `huỷ lệnh ${outcome.orderId}`;
      let proposalId: bigint | null = null;
      const created = await this.cuttingProposals.requestForInvoice(piId, {
        requestedById: actorId,
        onComplete: async () => {
          try {
            // Lỗi Cao 1: trong lúc tính, lượt duyệt huỷ SKU cuối của lệnh có thể đã huỷ cả lệnh - không duyệt thay, không tính mua.
            if (await this.isInvoiceCancelled(piId)) {
              this.logger.warn(`Bỏ duyệt thay phương án sau ${context}: lệnh ${piId} đã huỷ hẳn`);
              return;
            }
            if (proposalId != null) await this.applyCancellationReplan(piId, proposalId, actorId);
            // 26/12/2026: các SKU còn lại có thể đã Kết thúc trong lúc tính - chỉ hạ phần của SKU huỷ, không mua thêm.
            if (await this.hasUnfinishedLiveOrder(piId)) {
              await this.productionInvoices.computeNonSteelPurchaseProposals(piId, context, {
                lowerSignedOnDrop: true,
                dropUnneeded: true,
              });
            } else {
              await this.productionInvoices.lowerPurchasesAfterCancel(piId, context);
              await this.recomputeSharedPoolAfterCancel(piId);
            }
          } finally {
            // Nút Kết thúc bấm đúng lúc đang duyệt thay thì giữ chỗ vừa ghi không còn ai nhả (hàm tự đếm SKU chưa Kết thúc).
            await this.productionOrders.releaseReservationsIfPiFinished(outcome.itemId);
          }
        },
      });
      proposalId = BigInt(created.id);
      outcome.replanNote = 'Đang tính lại phương án cắt cho các SKU còn lại của lệnh gộp';
      return true;
    } catch (error) {
      this.logger.error(
        `Không tính lại được phương án cắt (PI ${piId}): ${(error as Error).message}`,
      );
      outcome.replanNote = `Chưa tính lại được phương án cắt (${(error as Error).message}) - giữ phương án cũ`;
      return false;
    }
  }

  /**
   * Duyệt thay phương án tính lại sau huỷ SKU. Không thay được (kể cả lỗi ném ra, vd xung đột chiều dài cây - thử sống 23/11) thì giữ
   * phương án cũ và báo KHSX; không ném lỗi để bước mua ngoài sắt vẫn chạy.
   */
  private async applyCancellationReplan(
    piId: bigint,
    proposalId: bigint,
    actorId: string,
  ): Promise<void> {
    let res: Awaited<ReturnType<CuttingProposalsService['approveCancellationReplan']>>;
    try {
      // 26/12/2026: thủ kho xuất sắt trong lúc máy đang tính -> giữ phương án cũ, cùng luật với lúc bắt đầu huỷ (đã xuất thì giữ).
      const issued = await this.prisma.steelIssue.count({ where: { productionInvoiceId: piId } });
      res =
        issued > 0
          ? {
              approved: false,
              reason:
                'lệnh đã xuất sắt trong lúc đang tính: tổ cắt cắt hết theo phương án cũ, phần của SKU huỷ thành dư',
            }
          : await this.cuttingProposals.approveCancellationReplan(proposalId, actorId);
    } catch (error) {
      res = { approved: false, reason: (error as Error).message };
    }
    if (!res.approved && !res.superseded) {
      this.logger.warn(`Không thay phương án cắt sau huỷ SKU (PI ${piId}): ${res.reason}`);
      await this.emitReplanKept(piId, res.reason ?? 'không rõ');
      // Xưởng chuyển sang nhập bảng cắt trong lúc đang tính: không còn nút "Tính lại", phải có đường nhập lại.
      if (await this.usesImportedCut(piId)) {
        await this.markCutReimportAfterCancel(piId);
      }
    }
  }

  /** Xưởng của lệnh nhập bảng cắt từ tool, và mã hàng còn lại có đoạn sắt để nhập (không có thì ERP thay bằng phương án 0 cây). */
  private async usesImportedCut(piId: bigint): Promise<boolean> {
    const item = await this.prisma.productionInvoiceItem.findFirst({
      where: { productionInvoiceId: piId, workshopId: { not: null } },
      orderBy: { id: 'asc' },
      select: { workshopId: true },
    });
    const source = await loadCutPlanSource(this.prisma, item?.workshopId ?? null);
    return (
      source === CutPlanSource.IMPORT && (await this.cuttingProposals.invoiceNeedsCutSteel(piId))
    );
  }

  /**
   * Đánh dấu cần nhập lại, nêu mọi mã hàng huỷ từ sau bảng cắt đang dùng. NOT_NEEDED = bảng đang dùng nhập sau lúc huỷ (thống kê Phôi
   * nhập xong trước khi bước này chạy tới). FAILED = đánh dấu lỗi (đã ghi log).
   */
  private async markCutReimportAfterCancel(
    piId: bigint,
  ): Promise<'MARKED' | 'NOT_NEEDED' | 'FAILED'> {
    try {
      const plan = await this.prisma.cuttingProposal.findFirst({
        where: { productionInvoiceId: piId, status: CuttingProposalStatus.APPROVED },
        orderBy: { requestedAt: 'desc' },
        select: { requestedAt: true },
      });
      const cancelled = await this.prisma.productionInvoiceItem.findMany({
        where: {
          productionInvoiceId: piId,
          cancelledAt: plan ? { gt: plan.requestedAt } : { not: null },
        },
        orderBy: { cancelledAt: 'asc' },
        select: { mfgProduct: { select: { factoryCode: true } } },
      });
      if (cancelled.length === 0) return 'NOT_NEEDED';
      const codes = [...new Set(cancelled.map((i) => i.mfgProduct.factoryCode))];
      await this.cutReimport!.mark(piId, `Vừa huỷ mã hàng ${codes.join(', ')}`);
      return 'MARKED';
    } catch (error) {
      this.logger.error(
        `Không đánh dấu được lệnh ${piId} cần nhập lại bảng cắt sau huỷ SKU: ${(error as Error).message}`,
      );
      return 'FAILED';
    }
  }

  /** Cả lệnh huỷ mà bước đóng dòng mua lỗi: báo Admin bấm "Đóng nốt dòng mua" (đóng tin khi làm bù xong). */
  private async emitCancelledCloseFailed(piId: bigint): Promise<void> {
    const pi = await this.prisma.productionInvoice.findUnique({
      where: { id: piId },
      select: { code: true },
    });
    await this.notifications.emit('NON_STEEL_PURCHASE_FAILED', {
      entityId: piId.toString(),
      dedupeKey: `NON_STEEL_PURCHASE_FAILED:${piId}`,
      params: { piCode: pi?.code ?? `#${piId}`, count: 1, cancelledInvoice: true },
    });
  }

  private async isInvoiceCancelled(piId: bigint): Promise<boolean> {
    const pi = await this.prisma.productionInvoice.findUnique({
      where: { id: piId },
      select: { status: true },
    });
    return pi?.status === ProductionInvoiceStatus.CANCELLED;
  }

  /** Còn lệnh SX chưa huỷ, chưa Kết thúc trong PI không. */
  private async hasUnfinishedLiveOrder(piId: bigint): Promise<boolean> {
    const n = await this.prisma.productionOrder.count({
      where: {
        productionInvoiceItem: { productionInvoiceId: piId },
        status: { not: ProductionOrderStatus.CANCELLED },
        floorStage: { not: 'FINISHED' },
      },
    });
    return n > 0;
  }

  /** Phương án mới không sạch (vượt ngưỡng / vô nghiệm / lỗi) -> giữ phương án cũ, báo KHSX tự quyết "Tính lại" hay giữ. */
  private async emitReplanKept(piId: bigint, reason: string): Promise<void> {
    try {
      const codes = await loadLenhDisplayCodes(this.prisma, [piId]);
      await this.notifications.emit('PO_CANCEL_REPLAN_KEPT', {
        entityId: piId.toString(),
        dedupeKey: `PO_CANCEL_REPLAN_KEPT:${piId}`,
        params: { lenhCode: codes.get(piId.toString()) ?? `#${piId}`, reason },
      });
    } catch (error) {
      this.logger.error(
        `Không báo được giữ phương án cũ (PI ${piId}): ${(error as Error).message}`,
      );
    }
  }

  /**
   * Lệnh huỷ cả lệnh (04/12/2026): 4 loại thông báo "cần xử lý" gắn lệnh hết việc để làm - nhu cầu giảm / số mua đặt lại (khai
   * entityType PURCHASE_PROPOSAL nhưng entityId là id lệnh), đổi nơi nhận dòng mua, giữ phương án cắt cũ. Gọi sau commit; lỗi do
   * `step()` ghi log.
   */
  private async resolveNoticesOfCancelledInvoice(piId: bigint): Promise<void> {
    const entityId = piId.toString();
    await this.notifications.resolve({
      entityType: 'PURCHASE_PROPOSAL',
      entityId,
      types: ['PURCHASE_DEMAND_DROPPED', 'PURCHASE_ORDER_QTY_RESET'],
    });
    // 05/12 (E09): đề xuất mua của lệnh huỷ - "n vật tư cần mua" / "sắp về" / "đã duyệt" gắn id ĐỀ XUẤT (không phải id lệnh).
    const proposals = await this.prisma.purchaseProposal.findMany({
      where: { productionInvoiceId: piId },
      select: { id: true },
    });
    for (const proposal of proposals) {
      await this.notifications.resolve({
        entityType: 'PURCHASE_PROPOSAL',
        entityId: proposal.id.toString(),
        types: [
          'PURCHASE_PROPOSAL_CREATED',
          'PURCHASE_PROPOSAL_READY_TO_RECEIVE',
          'PURCHASE_PROPOSAL_APPROVED',
        ],
      });
    }
    await this.notifications.resolve({
      entityType: 'PRODUCTION_INVOICE',
      entityId,
      types: [
        'PURCHASE_RECEIVE_WAREHOUSE_CHANGED',
        'PO_CANCEL_REPLAN_KEPT',
        'CUTTING_SOLVE_INTERRUPTED',
        'PRESOLVED_CUTTING_APPROVE_FAILED',
      ],
    });
    // Lệnh huỷ hẳn: bỏ dấu "cần nhập lại bảng cắt" và đóng tin của nó.
    await this.prisma.$transaction((tx) => this.cutReimport!.clear(tx, piId));
    await this.cutReimport!.closeNotice(piId);
  }

  /**
   * Lỗi C: chạy lại mua gộp tồn chung cho xưởng của lệnh vừa huỷ. Lỗi thì ghi log + báo Admin (loại tin NON_STEEL_PURCHASE_FAILED
   * sẵn có); Admin làm bù bằng nút "Tính mua tồn chung".
   */
  private async recomputeSharedPoolAfterCancel(piId: bigint): Promise<void> {
    if (!this.sharedPoolPurchase) return;
    try {
      await this.sharedPoolPurchase.recomputeSharedPoolForCancelledInvoice(piId);
    } catch (error) {
      const message = error instanceof HttpException ? error.message : 'lỗi hệ thống - xem log';
      this.logger.error(
        `Huỷ lệnh - mua gộp tồn chung lỗi (PI ${piId}): ${(error as Error).message}`,
      );
      try {
        const pi = await this.prisma.productionInvoice.findUnique({
          where: { id: piId },
          select: { code: true },
        });
        await this.notifications.emit('NON_STEEL_PURCHASE_FAILED', {
          entityId: piId.toString(),
          dedupeKey: SHARED_POOL_PURCHASE_FAILED_KEY,
          params: {
            piCode: pi?.code ?? `#${piId}`,
            count: 1,
            sharedPoolOnly: true,
            errorMessage: `mua gộp tồn chung chốt/pat: ${message}`,
          },
        });
      } catch (notifyError) {
        this.logger.error(
          `Không báo được lỗi mua gộp tồn chung (PI ${piId}): ${(notifyError as Error).message}`,
        );
      }
    }
  }

  /** Đóng / hạ dòng mua của lệnh huỷ - xem close-cancelled-purchase-lines.util (nút "Đóng nốt dòng mua" gọi cùng hàm). */
  private closePurchaseLinesOfCancelledInvoice(piId: bigint): Promise<number> {
    return closePurchaseLinesOfCancelledInvoice(this.prisma, piId);
  }

  // ─── Kiểm ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

  /** Câu 1 file 24/11 (IT chốt, nghiệp vụ đồng ý): lệnh đã Kết thúc (xưởng làm xong) thì không huỷ - tránh cấp dòng mới rồi làm lại. */
  private assertNotFinished(floorStage: string): void {
    if (floorStage === 'FINISHED') {
      throw new ConflictException('Lệnh đã Kết thúc (xưởng làm xong) - không huỷ được');
    }
  }

  /** Câu 5: đã giao (booking đã xuất dòng của SKU này) thì không huỷ. */
  private async assertNotShipped(
    db: PrismaServiceType | PrismaTx,
    productionInvoiceItemId: bigint,
  ): Promise<void> {
    const shipped = await db.bookingLine.aggregate({
      where: { productionInvoiceItemId },
      _sum: { shippedQty: true },
    });
    if ((shipped._sum.shippedQty ?? 0) > 0) {
      throw new ConflictException(
        `SKU này đã xuất ${shipped._sum.shippedQty} cái theo booking - không huỷ được sau khi đã giao hàng`,
      );
    }
  }

  /** Booking chưa xuất còn dòng của SKU này -> phải gỡ dòng khỏi booking trước (không tự gỡ: booking là việc của Sales). */
  private async assertNoOpenBookingLines(
    tx: PrismaTx,
    productionInvoiceItemId: bigint,
  ): Promise<void> {
    const lines = await tx.bookingLine.findMany({
      where: {
        productionInvoiceItemId,
        qty: { gt: 0 },
        booking: { status: { in: [BookingStatus.DRAFT, BookingStatus.CONFIRMED] } },
      },
      select: { booking: { select: { bookingNo: true } } },
    });
    if (lines.length > 0) {
      const nos = [...new Set(lines.map((l) => l.booking.bookingNo))].join(', ');
      throw new ConflictException(
        `SKU này còn nằm trong booking ${nos} - gỡ SKU khỏi booking trước rồi duyệt huỷ`,
      );
    }
  }

  // ─── Chụp số hàng từng công đoạn (đợt 2 dùng) ──────────────────────────────────────────────────────────────────────────

  private async snapshotWip(
    tx: PrismaTx,
    order: {
      id: bigint;
      floorStage: string;
      floorStartedAt: Date | null;
      productionInvoiceItemId: bigint;
    },
    productionInvoiceId: bigint | null,
  ): Promise<CancelWipSnapshot> {
    const orderId = order.id;
    const [cut, cutQc, batches, steps, weaveOut, weaveIn, checks, packed, steel] =
      await Promise.all([
        tx.cutPatternSegment.findMany({
          where: { cutBundle: { productionOrderId: orderId } },
          select: { segmentSpecId: true, qty: true, cutBundle: { select: { status: true } } },
        }),
        // 01/12/2026: lỗi / thiếu KCS của các đợt cắt thuộc lệnh SKU này (cutSegments.qty vẫn là số đã báo - đợt 2 dựa vào).
        tx.qcReviewSegment.groupBy({
          by: ['segmentSpecId'],
          where: { qcReview: { cutBundle: { productionOrderId: orderId } } },
          _sum: { failedQty: true, shortQty: true },
        }),
        tx.productionBatch.groupBy({
          by: ['stage', 'pieceId', 'status'],
          where: { productionOrderId: orderId },
          _sum: { reportedQty: true },
        }),
        tx.pieceStepBatch.groupBy({
          by: ['pieceId'],
          where: { productionOrderId: orderId },
          _sum: { qty: true },
        }),
        tx.weavingIssue.groupBy({
          by: ['pieceId'],
          where: { productionOrderId: orderId },
          _sum: { qty: true },
        }),
        tx.weavingReceipt.groupBy({
          by: ['pieceId'],
          where: { productionOrderId: orderId },
          _sum: { qty: true },
        }),
        tx.transferCheckResult.groupBy({
          by: ['pieceId'],
          where: { productionInvoiceItemId: order.productionInvoiceItemId },
          _sum: { checkedQty: true },
        }),
        tx.packagingRecord.aggregate({
          where: { productionInvoiceItemId: order.productionInvoiceItemId },
          _sum: { boxesPacked: true },
        }),
        productionInvoiceId == null
          ? Promise.resolve([])
          : tx.steelIssue.groupBy({
              by: ['materialId', 'barLengthMm'],
              where: { productionInvoiceId },
              _sum: { barCount: true, receivedBarCount: true },
            }),
      ]);

    const cutAgg = new Map<string, { segmentSpecId: string; status: string; qty: number }>();
    for (const c of cut) {
      const key = `${c.segmentSpecId}|${c.cutBundle.status}`;
      const prev = cutAgg.get(key);
      if (prev) prev.qty += c.qty;
      else
        cutAgg.set(key, {
          segmentSpecId: c.segmentSpecId.toString(),
          status: c.cutBundle.status,
          qty: c.qty,
        });
    }
    return {
      takenAt: new Date().toISOString(),
      floorStage: order.floorStage,
      floorStartedAt: order.floorStartedAt?.toISOString() ?? null,
      cutSegments: [...cutAgg.values()],
      cutFailed: cutQc
        .map((q) => ({
          segmentSpecId: q.segmentSpecId.toString(),
          failedQty: q._sum.failedQty ?? 0,
          shortQty: q._sum.shortQty ?? 0,
        }))
        .filter((q) => q.failedQty > 0 || q.shortQty > 0),
      pieceBatches: batches.map((b) => ({
        stage: b.stage,
        pieceId: b.pieceId.toString(),
        status: b.status,
        qty: b._sum.reportedQty ?? 0,
      })),
      pieceStepQty: steps.map((s) => ({ pieceId: s.pieceId.toString(), qty: s._sum.qty ?? 0 })),
      weavingIssued: weaveOut.map((w) => ({ pieceId: w.pieceId.toString(), qty: w._sum.qty ?? 0 })),
      weavingReceived: weaveIn.map((w) => ({
        pieceId: w.pieceId.toString(),
        qty: w._sum.qty ?? 0,
      })),
      transferChecked: checks.map((c) => ({
        pieceId: c.pieceId.toString(),
        qty: c._sum.checkedQty ?? 0,
      })),
      boxesPacked: packed._sum.boxesPacked ?? 0,
      steelIssuedForInvoice: steel.map((s) => ({
        materialId: s.materialId.toString(),
        barLengthMm: s.barLengthMm,
        bars: s._sum.barCount ?? 0,
        receivedBars: s._sum.receivedBarCount ?? 0,
      })),
    };
  }

  // ─── Phụ ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

  private async step(label: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      this.logger.error(`Huỷ lệnh - bước "${label}" lỗi: ${(error as Error).message}`);
    }
  }

  private async resolvePending(orderId: bigint, requestId: bigint): Promise<void> {
    try {
      await this.notifications.resolve({
        entityType: 'PRODUCTION_ORDER',
        entityId: orderId.toString(),
        types: ['PO_CANCEL_PENDING'],
      });
    } catch (error) {
      this.logger.error(
        `Không đóng được thông báo đề nghị huỷ ${requestId}: ${(error as Error).message}`,
      );
    }
  }

  private async emitSafe(
    type: 'PO_CANCEL_DECIDED' | 'PO_CANCELLED',
    orderId: bigint,
    actorId: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.notifications.emit(type, { entityId: orderId.toString(), actorId, params });
    } catch (error) {
      this.logger.error(`Không gửi được ${type} (lệnh ${orderId}): ${(error as Error).message}`);
    }
  }

  /**
   * 01/12/2026: báo cả vai SALES_STAFF (đơn bán không lưu người tạo) khi Sếp duyệt huỷ lệnh của dòng gắn đơn bán. Best-effort:
   * lỗi chỉ log, không làm hỏng việc huỷ đã ghi. Dòng tạo tay (không gắn dòng đơn) thì không gửi.
   */
  private async emitSalesCancelled(
    outcome: ApproveOutcome,
    requestId: bigint,
    actorId: string,
    p: { factoryCode: string; lenhCode: string; quantity: number; reason: string; note?: string },
  ): Promise<void> {
    if (outcome.salesOrderItemId == null || outcome.salesOrderId == null) return;
    try {
      const so = await this.prisma.salesOrder.findUnique({
        where: { id: outcome.salesOrderId },
        select: { orderCode: true },
      });
      if (!so) return;
      await this.notifications.emit('PO_CANCELLED_SALES', {
        entityId: outcome.orderId.toString(),
        actorId,
        dedupeKey: `PO_CANCELLED_SALES:${requestId.toString()}`,
        params: { salesOrderCode: so.orderCode, ...p },
      });
    } catch (error) {
      this.logger.error(
        `Không gửi được PO_CANCELLED_SALES (đề nghị ${requestId}): ${(error as Error).message}`,
      );
    }
  }

  private publish(orderId: bigint, actorId: string): void {
    this.realtime.publishEntityChanged({
      entity: 'PRODUCTION_ORDER',
      entityId: orderId,
      action: 'UPDATED',
      actorId,
    });
    // Xưởng (KCS / Sản lượng xưởng) tự tải lại - cùng kiểu recordFloorChange.
    this.realtime.publishEntityChanged({
      entity: 'FLOOR_REPORT',
      entityId: orderId,
      action: 'UPDATED',
      actorId: null,
    });
  }

  private toDto(r: RequestRow): OrderCancelRequestDto {
    const item = r.productionOrder.productionInvoiceItem;
    return {
      id: r.id.toString(),
      productionOrderId: r.productionOrderId.toString(),
      poNumber: r.productionOrder.poNumber,
      productionInvoiceId: item.productionInvoice?.id.toString() ?? null,
      productionInvoiceCode: item.productionInvoice?.code ?? null,
      productionInvoiceItemId: item.id.toString(),
      lsxCode: item.lsxCode,
      lenhCode: cancelLenhCode({
        lsxCode: item.lsxCode,
        replacementLsxCode: r.replacementItem?.lsxCode,
        invoiceCode: item.productionInvoice?.code,
        poNumber: r.productionOrder.poNumber,
      }),
      factoryCode: item.mfgProduct.factoryCode,
      quantity: r.productionOrder.quantity,
      status: r.status,
      reason: r.reason,
      requestedById: r.requestedById,
      requestedByName: fullName(r.requestedBy),
      requestedAt: r.requestedAt,
      decidedById: r.decidedById,
      decidedByName: r.decidedBy ? fullName(r.decidedBy) : null,
      decidedAt: r.decidedAt,
      decisionNote: r.decisionNote,
      replacementItemId: r.replacementItemId?.toString() ?? null,
      wipSnapshot: r.wipSnapshot,
      cutDecision: r.cutDecision,
      cutDecidedAt: r.cutDecidedAt,
      cutDecisionNote: r.cutDecisionNote,
    };
  }
}

interface ApproveOutcome {
  orderId: bigint;
  itemId: bigint;
  productionInvoiceId: bigint | null;
  /** 01/12/2026: dòng đơn bán của SKU (null = dòng tạo tay) - để báo Sales sau commit. */
  salesOrderId: bigint | null;
  salesOrderItemId: bigint | null;
  invoiceCancelled: boolean;
  steelIssued: boolean;
  /** Ghi sau commit (afterApproved) - số dòng mua đã ký NCC còn chờ hàng, để báo Mua hàng. */
  signedLineCount: number;
  /** Ghi chú về phương án cắt (giữ / đang tính lại) - gửi kèm thông báo cho KHSX. */
  replanNote: string | undefined;
  /** Lô đổi mốc vừa đóng vì dòng huỷ - đóng thông báo chờ Sếp sau commit. */
  closedDeadlineBatchIds: bigint[];
}
