import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import { AppConfig } from '../../config/configuration';
import {
  BomRevisionStatus,
  CuttingProposalLine,
  CuttingProposalStatus,
  Prisma,
  ProductionOrderFloorStage,
  ProductionOrderStatus,
  PurchaseProposalStatus,
  ProdApprovalStatus,
  ProdItemStageType,
  ReservationStatus,
  SolverMachine,
  StockReservationRefType,
  type SystemConfig,
  CutPlanSource,
} from '../../generated/prisma/client';
import { Paginated } from '../../common/dto/paginated-response.dto';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import { lockPiForPlan } from '../../common/utils/pi-workshop-lock.util';
import { isIdempotencyConflict } from '../../common/utils/floor-report.util';
import { findOpenProposalForRecompute } from '../../common/utils/purchase-proposal-lock.util';
import { cancelEmptiedDraftOrders } from '../purchase-proposals/supplier-order-cleanup.util';
import { recomputeProposalStatus } from '../purchase-proposals/purchase-proposal-status.util';
import { toMaterialChoiceRef } from '../../common/utils/material-choice-ref.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { paginate } from '../../common/utils/paginate.util';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { ExternalApiHttpError } from '../external/external-api.service';
import { SolverClientService } from './solver-client.service';
import {
  StockReservationsService,
  isInTransitWarehouse,
} from '../stock/stock-reservations.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { RealtimeEntity, RealtimeEntityAction } from '../../realtime/realtime.contract';
import { NotificationType } from '../notifications/notification-types';
import {
  DemandDropLine,
  notifyPurchaseProposalCreated,
} from '../purchase-proposals/purchase-proposal-notify.util';
import { effectiveOrderQty } from '../purchase-proposals/purchase-order-qty.util';
import { PURCHASE_TX_OPTIONS } from '../production-invoices/purchase-tx-options';
import {
  PurchaseRecomputeEvent,
  applyOtherUnsignedWrites,
  applySignedLowering,
  emitPurchaseRecomputeNotifications,
  isUnsignedStatus,
  lineBasisOf,
  planSignedLowering,
  planSignedRaising,
  sortItemsById,
  splitUnsigned,
  toRecomputeItem,
} from '../../common/utils/purchase-recompute.util';
import {
  CuttingProposalDisplayStatus,
  CuttingProposalInvoiceReadinessDto,
  CuttingProposalItemResponseDto,
  CuttingProposalPendingMaterialResponseDto,
  CuttingProposalBundleSummaryResponseDto,
  CuttingProposalPieceSummaryResponseDto,
  CuttingProposalResponseDto,
} from './dto/cutting-proposal-response.dto';
import { RequestCuttingBatchDto } from './dto/request-cutting-batch.dto';
import {
  classifyPatternMachines,
  resolvePatternGroups,
  type PatternMachineGroup,
} from './pattern-machine-class.util';
import { loadSegmentProcessInfo, resolveProposalBomEntries } from './proposal-segment-info.util';
import {
  buildSizesRelaxNote,
  loadAvailableStockLengths,
  parseMaxSizesPerBarByWorkshop,
  workshopLabel,
} from './steel-stock-lengths.util';
import { barsByStockLength } from './pattern-stock-length.util';
import {
  PARTIAL_QUANTITIES_KEY,
  isQuantityStale,
  parseWantedQuantities,
  partialQuantitiesOf,
} from './partial-quantity.util';
import {
  computeSteelNetRequirement,
  splitByBarLength,
  type SteelNetRequirement,
} from './steel-net-requirement.util';
import {
  bundleSpecMissingMessage,
  buildBundleFactorsByMaterial,
  findSteelSpecsOutsideBundleTable,
  parseBundleFactorsBySpec,
  parseMachineByWorkshop,
} from './steel-spec-key.util';
import {
  CuttingBatchLevelDto,
  CuttingBatchOrderDto,
  CuttingBatchOutcome,
  CuttingBatchSuggestionDto,
} from './dto/cutting-batch-suggestion.dto';
import {
  CandidateMaterialDto,
  CuttingBatchFixAddDto,
  CuttingBatchFixMaterialDto,
  CuttingBatchFixOptionsDto,
  CuttingBatchFixResultDto,
  CuttingBatchCandidateDto,
  CuttingBatchCandidateListDto,
  CuttingBatchPreviewDto,
  CuttingBatchPreviewLineDto,
  PreviewCuttingBatchDto,
} from './dto/cutting-batch-candidate.dto';
import { bestWasteAcrossStockLengths } from './best-fill.util';
import { resolveMaterialStockLengths } from './solver-ts/stock-length-grid';
import type { StockLengthsByMaterial } from '../../common/validators/stock-lengths-by-material.validator';
import { frameDeadlineOf } from '../../common/utils/frame-deadline.util';
import { NOT_CANCELLED_ORDER, isCancelledOrder } from '../../common/utils/cancelled-order.util';
import { WarehouseLike, WorkshopWarehouseResolver } from '../stock/workshop-warehouse.util';
import {
  CUTTING_PROPOSAL_SEGMENT_REF,
  SegmentStockService,
} from '../segment-stock/segment-stock.service';
import { isSegmentStockEnabled } from '../segment-stock/segment-stock.config';
import {
  normalizeSegmentSteps,
  segmentBucketLockKey,
  segmentCodeLabel,
} from '../../common/utils/segment-code.util';
import {
  checkMergeRules,
  mergeGroupKeyOf,
  ownSteelDeadlineOf,
  skuLabel,
} from '../../common/utils/merge-rules.util';
import {
  fallbackSolveLabel,
  isUsableSolveLabel,
  userFacingSolveFailure,
} from './solve-failure-message.util';
import { extraSegmentsOf, type CutImportInfo } from './cut-import/cut-import.types';
import { CutReimportService } from './cut-import/cut-reimport.service';
import {
  CHANGED_AFTER_IMPORT_MESSAGE,
  cutImportModeMessage,
  FINISHED_INVOICE_MESSAGE,
  ImportOutdatedException,
  ISSUED_MESSAGE,
  pendingSlipMessage,
  loadCutPlanSource,
  loadCutPlanSources,
  recutHint,
} from './cut-import/cut-plan-source.util';
import {
  isReimportOver,
  loadPendingSteelSlips,
  loadReimportPlan,
} from './cut-import/cut-reimport-plan.util';

const SYSTEM_CONFIG_ID = 1;

/** (30/11/2026) Số đoạn mỗi câu createMany lúc lưu kết quả (3 cột/dòng, dưới trần 32767 tham số của Postgres). */
const SEGMENT_INSERT_CHUNK = 5_000;
/** Gợi ý "gộp thêm đơn": ngoài số SKU còn trống, xét thêm tối đa chừng này đơn CÙNG MẪU (không tính thêm SKU) - mỗi đơn là 1 lần giải. */
const MAX_SAME_PRODUCT_SUGGEST = 3;
/** (30/11/2026) Lý do ghi vào errorMessage khi KHSX huỷ / máy chủ khởi động lại giữa lúc tính (không có trạng thái CANCELLED). */
export const SOLVE_CANCELLED_MESSAGE = 'Đã huỷ';
export const SOLVE_INTERRUPTED_MESSAGE = 'Máy chủ khởi động lại trong lúc tính';

/**
 * Xác minh chính xác "hao hụt khi cắt riêng" trên màn Tối ưu cắt sắt (verifyExactStandaloneWaste,
 * changelog 2026-09-24 mục 19) - gọi solver THẬT thay vì best-fill.util.ts ước tính, để chip
 * không còn "xanh" (đạt) trong khi solve thật lại auto-scan sang cây khác.
 *
 * Lượt tải bảng thường (getBatchCandidates) KHÔNG gọi solver nữa (2026-11-12: đo trên máy 0,1 CPU, 28 SKU/106 ô, lượt thường mất
 * 20 s mà chỉ xác minh được 1/106 ô) - chỉ điền ô đã có kết quả nhớ (RAM/DB), còn lại giữ ước tính (verified=false). Mọi việc giải
 * dồn sang lượt KIỂM BÙ nền (`deepVerify`): FE gọi ngay sau khi bảng hiện, ô chưa kiểm hiện xám rồi tự cập nhật.
 *
 * Lượt KIỂM BÙ: xác minh cả loại tới 12 cỡ đoạn. Đo 2026-10-24 (DB test, 78 bài): SAT-PHI-6 30 mm ×120 + 60 mm ×240 cần 7,7 s -
 * ngưỡng ngắn rơi về ước tính "≥0,17%" XANH trong khi cây 6m tốt nhất 19,67 % - bỏ sót cảnh báo. Loại 7–10 cỡ đoạn giải được trong
 * ~16–30 s; SAT-HOP-10X20 (7 cỡ) từng mất tới ~300 s vì sinh kiểu cắt nổ tổ hợp nên vẫn phải có trần số cỡ.
 * Mặc định bộ giải chỉ 1 luồng (SOLVER_TS_WORKERS=1) nên các lần gọi XẾP HÀNG - ngân sách tính cả hàng đợi.
 */
const EXACT_CHECK_DEEP_MAX_SIZES = 12;
/** Timeout HTTP tối đa cho MỖI lần gọi xác minh; thực tế còn bị cắt theo phần còn lại của ngân sách cả lượt (xem remainingCallMs). */
const EXACT_CHECK_DEEP_TIMEOUT_MS = 75_000;
/** 30 s/bài: SAT-PHI-6 GHE-J55 ×20 cần ~16 s (ngưỡng 1 % vô nghiệm rồi mới tìm "tốt nhất có thể") - 15 s chưa đủ (đo 2026-10-24). */
const EXACT_CHECK_DEEP_SOLVER_TIME_LIMIT_SEC = 30;
/** Ngân sách CẢ lượt kiểm bù, kể cả bài đang chạy (không chỉ việc nhận bài mới) - phải nhỏ hơn timeout 150 s của FE, nếu không FE bỏ cả kết quả
 *  (đo 2026-11-12: bài đang chạy vẫn được chờ tới 75 s sau mốc 120 s nên cả lượt mất 151 s). */
const EXACT_CHECK_DEEP_BATCH_BUDGET_MS = 120_000;
/** Timeout tối thiểu cho 1 lần gọi solver - còn ít hơn thì không gọi (bài nhỏ cũng cần vài giây, gọi ngắn hơn chỉ tốn công rồi rớt). */
const EXACT_CHECK_MIN_CALL_MS = 3_000;
/**
 * Nhớ kết quả xác minh QUA các lần tải trang, theo ĐÚNG mọi tham số dựng body gửi solver (loại sắt, nhu cầu, chiều dài, ngưỡng,
 * dư, tề, lưỡi, máy) - cùng khoá = cùng bài toán = cùng câu trả lời, nên lượt kiểm bù không giải lại các chip đã có, và lần mở
 * trang sau ra ngay. Chỉ nhớ kết quả THÀNH CÔNG (null = không kịp/lỗi thì lần sau thử lại). Lớp nhanh trong RAM: hết hạn sau 30 phút,
 * tối đa 3.000 khoá; mất khi BE khởi động lại nên có thêm lớp DB (bảng cutting_exact_checks, xem EXACT_CHECK_DB_TTL_MS).
 */
const EXACT_CHECK_CACHE_TTL_MS = 30 * 60_000;
/** Tăng số này khi đổi bộ giải/cách tính kết quả xác minh: khoá DB có băm kèm số phiên bản nên mọi
 * kết quả cũ tự bị bỏ qua.
 * v2 (13/11/2026): hao hụt chỉ tính CÙI (khúc thừa cuối cây), không còn tính tề đầu/lưỡi/đoạn dư;
 * MC Tự động tề đầu 10 mm; dò chiều dài
 *  từ cây chuẩn ra hai phía - kết quả kiểm nhanh tính theo luật cũ phải bị bỏ.
 * v3 (13/11/2026): luật laze "đoạn cuối > 10 cm" (laser_min_tail_mm) - kiểu cắt từng cây đổi nên
 * kết quả cũ phải bị bỏ.
 * v4 (17/12/2026): lỗi Q1 - ước tính (khối "Đợt đang chọn", kiểm bù chip) của MC Tự động chưa gửi số cây/bó RIÊNG theo loại sắt
 * (bundle_factors_by_material) nên chip/gợi ý đã lưu ép mua đủ 1 bó chung (hao 14-51 %) - phải bỏ.
 */
const EXACT_CHECK_CACHE_VERSION = 4;
/** TTL bản ghi DB: khoá đã gồm MỌI tham số bài toán nên kết quả không đổi theo thời gian - TTL chỉ để bảng không phình mãi. */
const EXACT_CHECK_DB_TTL_MS = 7 * 24 * 60 * 60_000;
/** Dọn bản ghi quá hạn tối đa mỗi chừng này (kèm lần ghi), khỏi thêm cron. */
const EXACT_CHECK_DB_CLEANUP_INTERVAL_MS = 6 * 60 * 60_000;
/** Khối "Đợt đang chọn" (getBatchFixOptions): tổng ngân sách 1 lần gọi + trần mỗi lượt solver phụ (đặt cây riêng / đơn gấp). */
const FIX_OPTIONS_BUDGET_MS = 60_000;
const FIX_OPTIONS_SOLVER_TIME_LIMIT_SEC = 15;
const FIX_OPTIONS_SOLVER_TIMEOUT_MS = 40_000;
const EXACT_CHECK_CACHE_MAX = 3_000;
/**
 * Màn "Tối ưu cắt sắt" khi mở gọi gần như cùng lúc 4-5 API đọc, mỗi API đều nạp lại cùng một bộ dữ liệu nền (loadBatchContext, ~6 truy
 * vấn). Máy chủ yếu CPU: gọi chồng nhau thì mỗi request tốn 200-450 ms dù lần lượt chỉ 10-60 ms. Nên các lần gọi trong khoảng ngắn dùng
 * CHUNG một lần đọc. TTL ngắn vì thay đổi từ module khác (duyệt SKU/định mức, cấu hình) không có sự kiện phía server để xoá bản nhớ -
 * chỉ chịu trễ tối đa ngần này; thao tác ghi của chính service này thì xoá ngay (invalidateBatchContext).
 */
const BATCH_CONTEXT_CACHE_TTL_MS = 3_000;

/** Kết quả xác minh 1 ô (verifyExactStandaloneWaste) - cũng là đúng object lưu ở cột `result` của cutting_exact_checks. */
interface ExactCheckResult {
  wastePct: number;
  bars: number;
  stockLengthMm: number;
  overThreshold: boolean;
  lengthSource: 'fixed' | 'scan';
}

interface SolverBomRow {
  part: string;
  qty_per_set: number;
  material: string;
  spec: string;
  cut_length: number;
  qty_per_part: number;
}

/** Mục 3.5: kết quả rỗng khi đoạn dư trong kho phủ hết nhu cầu (không có gì để cắt). */
export function emptySolverResponse(): SolverProposeResponse {
  return {
    status: 'success',
    summary: {
      total_bars_all: 0,
      total_waste_mm: 0,
      waste_percentage: 0,
      any_over_threshold: false,
      total_solve_seconds: 0,
    },
    purchase_plan: [],
  };
}

/**
 * Mục 3.5 (review IT 26/11): loại sắt mà đoạn dư lấy từ kho phủ HẾT (không còn trong bom gửi bộ giải) vẫn có 1 dòng feasible 0 cây,
 * pieces = các cỡ lấy từ kho (demand 0 - buildPieceSummary ghép "có sẵn"). 0 cây nên không mua / không xuất sắt.
 */
export function withStockOnlyLines(
  response: SolverProposeResponse,
  use: readonly SegmentStockUse[],
  segmentSpecLookup: Map<string, bigint>,
  /** Thiếu `thresholdPct` = bảng cắt nhập từ tool, không so ngưỡng hao hụt. */
  opts: { machine: 'laser' | 'tu_dong'; thresholdPct?: number },
): SolverProposeResponse {
  if (use.length === 0) return response;
  const keyOfSpec = new Map<string, string>();
  for (const [key, spec] of segmentSpecLookup) keyOfSpec.set(spec.toString(), key);
  const solvedMaterials = new Set(response.purchase_plan.map((p) => String(p.material)));
  const sizesByMaterial = new Map<string, Set<number>>();
  for (const u of use) {
    const key = keyOfSpec.get(u.segment_spec_id);
    if (!key || u.qty <= 0) continue;
    const [material, size] = key.split(':');
    if (solvedMaterials.has(material)) continue;
    const set = sizesByMaterial.get(material) ?? new Set<number>();
    set.add(Number(size));
    sizesByMaterial.set(material, set);
  }
  if (sizesByMaterial.size === 0) return response;
  const extra: SolverProposeResponse['purchase_plan'] = [...sizesByMaterial].map(
    ([material, sizes]) => ({
      material,
      feasible: true,
      total_bars: 0,
      total_waste_mm: 0,
      waste_percentage: 0,
      over_threshold: false,
      max_waste_pct_threshold: opts.thresholdPct,
      timeout_count: 0,
      solve_seconds: 0,
      length_comparison: [],
      pieces: [...sizes].map((size) => ({ size, demand: 0, produced: 0, surplus: 0 })),
      cutting_patterns: [],
      machine: opts.machine,
    }),
  );
  return { ...response, purchase_plan: [...response.purchase_plan, ...extra] };
}

export interface SolverProposeResponse {
  status: string;
  summary: {
    total_bars_all: number;
    total_waste_mm: number;
    waste_percentage: number;
    /// true nếu có ít nhất 1 loại sắt CẮT ĐƯỢC (feasible) nhưng vượt max_waste_percentage với
    /// các stock_lengths cố định - KHÔNG bao phủ ca "hoàn toàn không cắt được" (feasible=false).
    /// Thuần tổng hợp cho hiển thị nhanh; cổng chặn tự-duyệt đọc purchase_plan[].over_threshold
    /// (per-dòng) trực tiếp, không đọc field này (xem autoApproveBlockReason).
    any_over_threshold: boolean;
    /// Tổng thời gian giải THẬT cộng dồn mọi loại sắt (KHÔNG tính bung BOM/dựng response/network,
    /// xem solver-ts/propose.ts::total_solve_seconds, 2026-09-22) - hiện ở mức tổng quan
    /// (ngoài danh sách), tách bạch với solve_seconds riêng từng dòng bên dưới. Optional vì
    /// phương án tính TRƯỚC khi có field này (backfill cũ) không có.
    total_solve_seconds?: number;
  };
  purchase_plan: Array<{
    material: string;
    feasible: boolean;
    /// Thời gian giải THẬT của riêng loại sắt này (giây) - xem total_solve_seconds ở summary.
    /// Optional cùng lý do trên.
    solve_seconds?: number;
    /// true nếu loại này feasible nhưng vượt max_waste_percentage của CHÍNH nó (riêng hoặc mặc
    /// định). Từ 2026-08-18 (review sau khi bỏ auto_scan): CHẶN tự-duyệt (xem
    /// autoApproveBlockReason) - trước đó cờ này bị bỏ qua, hệ thống từng tự duyệt/trừ kho/tạo
    /// đề xuất mua cho các phương án vượt ngưỡng mà không ai biết. Chỉ có ở dòng feasible=true
    /// (solver không gắn field này cho dòng infeasible).
    over_threshold?: boolean;
    /// Ngưỡng hao hụt % ĐÃ ÁP DỤNG cho loại sắt này (riêng hoặc mặc định) - có ở CẢ 2 nhánh
    /// feasible/infeasible.
    max_waste_pct_threshold?: number | null;
    /// CHỈ có ở dòng feasible=false. true = HiGHS hết time_limit_seconds mà CHƯA kết luận được
    /// (chưa chứng minh được là vô nghiệm) - KHÁC hẳn infeasible THẬT (đã chứng minh vô nghiệm). Xem
    /// solver-ts/optimize-one-material.ts.
    timed_out?: boolean;
    /// CHỈ có ở dòng feasible=true: số chiều dài cây bị hết time_limit_seconds khi giải - > 0 nghĩa là kết quả CHƯA chắc tối ưu.
    timeout_count?: number;
    /// CHỈ có ở dòng feasible=false, và chỉ khi có giá trị (không phải mọi ca infeasible đều có -
    /// xem best_achievable ở solver-ts). "Tốt nhất có thể" nếu chấp nhận nới ngưỡng.
    best_achievable?: { length: number; waste_pct: number; bars: number } | null;
    /// CHỈ có ở dòng feasible=false. Lý do nguyên văn từ solver.
    reason?: string;
    best_stock_length?: number;
    /// "fixed" = 1 trong các chiều dài chuẩn (SystemConfig.solverStockLengths) đạt ngưỡng.
    /// "scan" = KHÔNG chiều dài chuẩn nào đạt, solver tự dò (auto_scan) ra 1 chiều dài đặt riêng
    /// trong dải min_length..max_length. CHỈ có ở dòng feasible=true (solver-ts/propose.ts::"length_source",
    /// mặc định "fixed" nếu solver không gửi - solver-ts luôn gửi field này khi feasible).
    length_source?: string;
    /// Luật xưởng "tối đa N cỡ đoạn/cây" (13/11/2026) - chỉ có khi request gửi
    /// max_sizes_per_bar_start:
    /// start = mức của xưởng, limit = mức ĐÃ DÙNG (null = đã bỏ giới hạn). limit ≠ start nghĩa là
    /// đã phải nới.
    sizes_per_bar_start?: number | null;
    sizes_per_bar_limit?: number | null;
    total_bars?: number;
    total_waste_mm?: number;
    waste_percentage?: number;
    /// So sánh hao hụt giữa các chiều dài chuẩn đã chấm - thuần hiển thị.
    length_comparison?: Array<{ length: number; bars: number; waste_pct: number }>;
    /// Nhu cầu vs thực cắt theo TỪNG cỡ đoạn (solver-ts/propose.ts gắn `item["pieces"]`). CHỈ có ở dòng
    /// feasible=true. `surplus` = produced - demand, không lưu lại (Sếp chốt 2026-08-25 bỏ cột
    /// Tồn kho khỏi bản in) - cần thì suy lại được. Trước 2026-08-25 field này bị bỏ qua hoàn
    /// toàn, "SL cần" không có chỗ nào lưu -> bản in thiếu hẳn bảng TỔNG KẾT.
    /// `manual_cut`: chỉ bảng nhập từ tool, số đoạn người nhập khai cắt tay từ phôi dư (vẫn nằm trong demand).
    /// `bar_mm`: chỉ bảng nhập từ tool, số mm 1 đoạn cắt xéo chiếm trên cây (chưa kể mạch cắt) khi xếp lồng.
    pieces?: Array<{
      size: number;
      demand: number;
      produced: number;
      surplus?: number;
      manual_cut?: number;
      bar_mm?: number;
    }>;
    cutting_patterns?: Array<{
      pattern_id: number;
      bars: number;
      /// Chiều dài cây của kiểu cắt (mm) - CS2: 1 loại sắt có thể vừa cây lẻ trong kho vừa chiều dài mua.
      stock_length?: number;
      waste_per_bar?: number;
      pieces_breakdown?: Array<{ size: number; count: number }>;
      /// CHỈ khi machine = 'tu_dong': { "<hệ số bó>": số bó, "1": số cây cắt tay }; bars = Σ hệ số × số bó.
      bundles?: Record<string, number>;
    }>;
    /// Máy cắt đã dùng để giải loại sắt này ('laser' | 'tu_dong'). Có ở dòng feasible=true.
    machine?: 'laser' | 'tu_dong';
    /// CHỈ khi machine = 'tu_dong' (snake_case của solver - saveSuccess map sang camelCase tường minh).
    bundle_summary?: {
      factors: number[];
      total_bundles: number;
      manual_bars: number;
      total_cuts: number;
      max_sizes_per_pattern: number;
      laser_bars?: number;
      laser_patterns?: number;
    };
  }>;
}

/**
 * Tham số theo MÁY CẮT gửi solver (2026-10-23). MC Laser giữ nguyên như trước (tề đầu/lưỡi
 * `solverTrimStartMm`/`solverBladeWidthMm`). MC Tự động dùng cặp lưỡi/tề RIÊNG (`solverMctd*`, mặc định
 * 2,5 mm / 0 theo app cat_sat_iea) cộng tham số bó. `trimStart/bladeWidth` trả riêng để đường ước
 * tính (best-fill) và đường xác minh dùng ĐÚNG cùng cặp số với lượt giải thật.
 */
export interface MachineSolverParams {
  /** 'laser_tu_dong' (01/12/2026): xưởng có đủ 2 máy - giải Laser rồi chia bó MC Tự động (solver-ts/machine-split.ts). */
  machine: SolverMachine | 'laser_tu_dong';
  trimStart: number;
  bladeWidth: number;
  /** Các trường machine/bundle_* gộp thẳng vào body gửi solver. */
  body: {
    machine: 'laser' | 'tu_dong' | 'laser_tu_dong';
    bundle_factors?: number[];
    max_manual_cuts?: number;
    max_sizes_per_pattern?: number;
    /**
     * Luật laze (13/11/2026): nhát cắt cuối phải ra đoạn dài hơn ngưỡng này (mm), tính cả cùi; 0 =
     * tắt. Bộ giải chỉ áp cho cắt từng cây.
     */
    laser_min_tail_mm?: number;
    /** Số cây/bó RIÊNG theo loại sắt (khoá = Material.id); null = cắt từng cây. Chỉ có ở MC Tự động / 2 máy. */
    bundle_factors_by_material?: Record<string, number[] | null>;
  };
}

/** C5 16/11 - dữ liệu dùng chung cho invoiceReadinessReason() khi kiểm nhiều phương án một lượt. */
type ReadinessContext = {
  currentById: Map<bigint, { id: bigint; quantity: number; productionInvoiceId: bigint | null }>;
  activeByProduct: Map<bigint, bigint>;
};

type BuiltBomRows = {
  bomRows: SolverBomRow[];
  segmentSpecLookup: Map<string, bigint>;
  segmentNames: Map<string, string[]>;
};

const LIST_INCLUDE = {
  requestedBy: { select: { firstName: true, lastName: true, username: true } },
  productionOrder: {
    include: {
      mfgProduct: true,
      productionInvoiceItem: {
        select: { workshopId: true, salesOrder: { select: { orderCode: true } } },
      },
    },
  },
  // Nhánh phương án cắt cấp nhóm (PI gộp): không có ProductionOrder đơn lẻ nào để lấy poNumber/
  // tên sản phẩm - đọc từ PI và các SKU bên trong nó. Xem toResponseDto.
  productionInvoice: {
    include: {
      items: {
        orderBy: { id: 'asc' },
        include: {
          mfgProduct: true,
          salesOrder: { select: { orderCode: true } },
          productionOrder: { select: { createdAt: true, floorStage: true } },
        },
      },
    },
  },
  // Ảnh chụp đầu vào của lượt tính chạy TRƯỚC PI (luồng "Solve trước → tạo PI", 2026-09-30): chưa
  // có PO/PI nào để lấy mã SKU - đọc từ đây. Rỗng với phương án neo PO/PI theo luồng cũ.
  items: {
    include: {
      productionInvoiceItem: {
        include: { mfgProduct: true, salesOrder: { select: { orderCode: true } } },
      },
    },
  },
} satisfies Prisma.CuttingProposalInclude;

/** Dòng SKU của lệnh, đủ để biết phương án tính trước còn nháp là kẹt hay đang chờ Sếp (26/12/2026). */
type PlanInvoiceItem = {
  cancelledAt: Date | null;
  productionOrder?: { createdAt: Date; floorStage: ProductionOrderFloorStage } | null;
};

const PLAN_INVOICE_ITEM_SELECT = {
  cancelledAt: true,
  productionOrder: { select: { createdAt: true, floorStage: true } },
} satisfies Prisma.ProductionInvoiceItemSelect;

/** Như `recutHint`, nhưng xưởng ERP tự tính thì dùng câu riêng của chỗ gọi. */
const recutHintOr = (source: CutPlanSource, solverHint: string): string =>
  source === CutPlanSource.IMPORT ? recutHint(source) : solverHint;

/** Phương án không còn là bản nháp nên không duyệt / tạo lệnh được. */
const notDraftMessage = (status: CuttingProposalStatus, source: CutPlanSource): string => {
  const name = source === CutPlanSource.IMPORT ? 'Bảng cắt này' : 'Phương án cắt này';
  switch (status) {
    case CuttingProposalStatus.APPROVED:
      return `${name} đã được duyệt rồi - tải lại trang`;
    case CuttingProposalStatus.CALCULATING:
      return `${name} đang tính - chờ tính xong`;
    case CuttingProposalStatus.FAILED:
      return `${name} tính bị lỗi, không dùng được`;
    default:
      return `${name} vừa bị xoá hoặc đã được thay - tải lại trang`;
  }
};

const barKey = (materialId: bigint, stockLengthMm: number) => `${materialId}:${stockLengthMm}`;

/** Số cây lệnh còn được giữ ở một loại sắt × dài cây. `warehouseIds`: các kho đã đếm vào phần đang giữ, null là kho nào cũng được. */
type HoldQuota = { left: number; warehouseIds: ReadonlySet<bigint> | null };

/** Màn Cắt sắt, phương án ERP hỏng mà xưởng nay nhập từ tool nên không còn nút "Tính lại" (29/12/2026): bước làm tiếp. */
const withImportStep = (reason: string, source: CutPlanSource, onInvoice: boolean): string => {
  if (source !== CutPlanSource.IMPORT) return reason;
  const step = onInvoice
    ? 'bấm "Tạo lại" ở Lệnh sản xuất để thống kê Phôi nhập bảng cắt'
    : 'thống kê Phôi nhập ở mục "Nhập bảng cắt"';
  return `${reason.replace(/\.$/, '')}. Cách làm tiếp: ${step}`;
};

/** Màn Cắt sắt: lệnh đủ lệnh sản xuất mà phương án còn nháp, chưa có câu lỗi cụ thể của lần duyệt (26/12/2026). */
const orderedButUnapprovedReason = (source: CutPlanSource): string =>
  `Lệnh đã duyệt nhưng phương án cắt này chưa duyệt được - bấm "Tạo lại" ở Lệnh sản xuất, vẫn báo lỗi thì ${recutHintOr(source, 'bấm "Tính lại"')}`;

/** Phương án cắt tính trước lúc một SKU của lệnh bị huỷ thì không duyệt được nữa (26/12/2026) - "Tạo lại" và màn Cắt sắt dùng chung. */
export const cutBeforeCancelMessage = (piCode: string, source: CutPlanSource): string =>
  `${piCode}: có SKU bị huỷ sau khi tính phương án cắt - ${recutHint(source)}`;

const DETAIL_INCLUDE = {
  ...LIST_INCLUDE,
  lines: {
    include: {
      material: true,
      patterns: { include: { segments: { include: { segmentSpec: true } } } },
    },
  },
} satisfies Prisma.CuttingProposalInclude;

/**
 * Đầu vào đã dựng xong của 1 lần gọi solver. Có 2 nguồn dựng ra nó (xem buildOrderJob/
 * buildInvoiceJob) nhưng phần gọi solver + lưu kết quả dùng chung hoàn toàn.
 */
/** Câu 14a: 1 ô đoạn dư phương án lấy từ kho Phôi (lưu trong requestParams.segment_stock_use, approve() giữ thật). */
export type SegmentStockUse = {
  warehouse_id: string;
  segment_spec_id: string;
  segment_steps: string;
  qty: number;
};

const segmentStockUseOf = (requestParams: Prisma.JsonValue | undefined): SegmentStockUse[] =>
  (requestParams as { segment_stock_use?: SegmentStockUse[] } | null | undefined)
    ?.segment_stock_use ?? [];

const segmentCellKey = (proposalId: bigint | string, u: SegmentStockUse): string =>
  `${proposalId}|${u.warehouse_id}|${u.segment_spec_id}|${u.segment_steps}`;

/** Thứ tự khoá ô như SegmentStockService (compareCells): kho rồi cỡ đoạn theo SỐ, rồi bộ công đoạn - khác thứ tự là chờ chéo. */
const compareSegmentUse = (a: SegmentStockUse, b: SegmentStockUse): number => {
  const byId = (x: string, y: string) => Number(BigInt(x) - BigInt(y));
  return (
    byId(a.warehouse_id, b.warehouse_id) ||
    byId(a.segment_spec_id, b.segment_spec_id) ||
    (a.segment_steps < b.segment_steps ? -1 : a.segment_steps > b.segment_steps ? 1 : 0)
  );
};

type SolverJob = {
  /** Nhãn cho log/thông báo QLSX: mã lệnh SX, hoặc mã PI khi cắt chung cả nhóm. */
  label: string;
  /**
   * Câu 14a + mục 2 (nghiệp vụ 24/11/2026): PI + các SKU (bản định mức, số bộ) để tính số cần theo (cỡ đoạn, bộ công đoạn) rồi trừ
   * đoạn dư đúng quy cách ở kho Phôi của xưởng. Thiếu (lượt tính trước PI) = không trừ (chưa có PI để giữ đoạn).
   */
  stockDemand?: {
    /** null = lượt tính TRƯỚC PI (gom đợt cắt): kho Phôi theo xưởng KHSX chọn, giữ đoạn lúc duyệt (khi đó đã có PI). */
    piId: bigint | null;
    workshopId?: bigint | null;
    entries: { bomRevisionId: bigint; quantity: number }[];
  };
  numSets: number;
  bomRows: SolverBomRow[];
  segmentSpecLookup: Map<string, bigint>;
  /** Tên các mảnh dùng tới từng cỡ đoạn - CÙNG khoá `"{materialId}:{cutLengthMm}"` với
   *  segmentSpecLookup (xem buildBomRows để biết vì sao khoá phải dựng đúng kiểu đó). Chỉ để in
   *  ra bảng TỔNG KẾT cho thợ cắt biết đoạn này là mảnh gì, không tham gia tính toán. 1 cỡ đoạn
   *  có thể thuộc nhiều mảnh (và nhiều SKU khác nhau khi cắt gộp cả PI) nên là mảng. */
  segmentNames: Map<string, string[]>;
  /** Ngưỡng hao hụt ĐẶC CÁCH (%) KHSX xin cho riêng đợt này và Sếp đã duyệt cùng lệnh sản xuất
   *  (`ProductionInvoice.solverMaxWastePctOverride`, 2026-09-14). null = không xin, chạy ngưỡng
   *  thường. Chỉ NÂNG ngưỡng, không bao giờ hạ - xem chỗ áp trong runSolverAndSave(). */
  maxWastePctOverride: number | null;
  /** `ProductionInvoice.solverAllowCustomLength` - có cho solver đặt cây ngoài chiều dài chuẩn
   *  không. null = KHSX không chọn, rơi về mặc định SystemConfig.solverAllowCustomLength. */
  allowCustomLength: boolean | null;
  /** `ProductionInvoice.solverStockLengthsByMaterial` - chiều dài cây KHSX chọn cho đợt này theo
   *  TỪNG QUY CÁCH (2026-09-16). null / thiếu khoá = loại sắt đó dùng
   *  SystemConfig.solverStockLengths như trước. */
  stockLengthsByMaterial: StockLengthsByMaterial | null;
  /** `ProductionInvoice.solverTimeLimitSecondsOverride` (2026-09-22) - số giây solver được giải
   *  CHO MỖI LOẠI SẮT, riêng cho đợt này. null = dùng SystemConfig.solverTimeLimitSeconds. */
  timeLimitSecondsOverride: number | null;
  /** `ProductionInvoice.solverMachine` (2026-10-23) - máy cắt KHSX chọn cho đợt này. null = theo mặc
   *  định công ty (SystemConfig.solverMachine). */
  machine: SolverMachine | null;
  /** Xưởng của lượt tính (13/11/2026) - quyết định luật "tối đa N cỡ đoạn/cây"
   * (SystemConfig.solverMaxSizesPerBarByWorkshop).
   * Lượt tính trước PI: xưởng KHSX chọn lúc bấm Tính; lệnh/PI: xưởng của các dòng lệnh. null = chưa
   * có xưởng (không áp luật số cỡ).
   */
  workshop: { id: string; code: string; name: string } | null;
};

/** Nhu cầu mua ròng của 1 (lệnh, loại sắt, chiều dài mua) kèm các số thành phần - xem loadSteelNetRequirement(). */
type SteelNetInfo = SteelNetRequirement & {
  gross: number;
  issued: number;
  held: number;
  onOrder: number;
  onOrderNeed: number;
  /** Hàng đang giữ cho lệnh ở kho xưởng cũ (chờ phiếu chuyển sang kho đang tính) - đã nằm trong `held`. */
  inTransit: number;
  /** Các dòng đã ký (PURCHASING), cả cỡ cây cũ: đã nhận, số thực mua, còn phải giao - để báo "nhu cầu giảm". */
  receivedOfSigned: number;
  signedEffective: number;
  signedDue: number;
  signedLines: DemandDropLine[];
  /** Phần nhu cầu còn lấy từ hàng đang về (chỉ dòng cùng cỡ cây). */
  neededFromSigned: number;
  purchaseLengthMm: number;
  /** Các kho đã đếm vào `held`: kho đang tính và kho xưởng cũ chờ chuyển sang. */
  heldWarehouseIds: ReadonlySet<bigint>;
};

/** Xưởng ghi trong solverOptions của lượt tính trước-PI (null = lượt cũ không ghi xưởng / không đọc được). */
export function draftWorkshopIdOf(solverOptions: unknown): bigint | null {
  const raw = (solverOptions as { workshopId?: unknown } | null)?.workshopId;
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}

/** Quan hệ phải đọc kèm (thêm vào `select` hoặc `include`) để `proposalWorkshopIdOf` biết xưởng. */
const PROPOSAL_WORKSHOP_RELATIONS = {
  productionOrder: { select: { productionInvoiceItem: { select: { workshopId: true } } } },
  productionInvoice: {
    select: { items: { orderBy: { id: 'asc' }, select: { workshopId: true } } },
  },
} satisfies Prisma.CuttingProposalSelect;

interface ProposalWorkshopFields {
  solverOptions: unknown;
  productionOrder: { productionInvoiceItem: { workshopId: bigint | null } } | null;
  productionInvoice: { items: { workshopId: bigint | null }[] } | null;
}

/**
 * Xưởng của một phương án cắt: đã lên lệnh thì theo dòng SKU đầu tiên có xưởng, chưa lên lệnh thì theo xưởng lúc tính / nhập. null = chưa
 * biết xưởng (MC Tự động, KHSX chưa chọn).
 */
export function proposalWorkshopIdOf(proposal: ProposalWorkshopFields): bigint | null {
  return (
    proposal.productionOrder?.productionInvoiceItem?.workshopId ??
    proposal.productionInvoice?.items?.find((item) => item.workshopId != null)?.workshopId ??
    draftWorkshopIdOf(proposal.solverOptions)
  );
}

/** Luồng mới 08/12/2026: QLSX chọn MC Laser khi tính thì phương án thuộc xưởng này (xưởng có máy Laser). */
export const LASER_WORKSHOP_CODE = 'PHU_AN';

/**
 * Người tính phương án gốc (QLSX) của một lượt: solverOptions.solverOwnerId (lượt "tính lại theo xưởng" do KHSX / Admin bấm,
 * 23/12/2026) nếu có, không thì người bấm (requestedById).
 */
export function solverOwnerIdOf(
  requestedById: string | null | undefined,
  solverOptions: unknown,
): string | null {
  const raw = (solverOptions as { solverOwnerId?: unknown } | null)?.solverOwnerId;
  if (typeof raw === 'string' && raw !== '') return raw;
  return requestedById ?? null;
}

/** Nháp bị huỷ vì Sales huỷ dòng / đổi số (cancelStaleDraftsForSalesInTx) hoặc bị trả lại (returnBatchSolve). */
export interface CancelledDraft {
  id: bigint;
  wasCalculating: boolean;
  /** Người nhận tin = người tính phương án gốc (solverOwnerIdOf), không nhất thiết người bấm của lượt này. */
  requestedById: string | null;
  label: string;
  /** Nháp do thống kê nhập bảng cắt (đổi người nhận / câu tin). */
  imported?: boolean;
}

/** Bảng cắt nhập từ tool bị gỡ vì lệnh bị trả / từ chối: người nhập phải nhập lại (29/12/2026). */
export type ReturnedImport = Omit<CancelledDraft, 'wasCalculating'> & {
  reason: string;
  returnedById: string;
};

type CuttingProposalRow = Prisma.CuttingProposalGetPayload<{ include: typeof LIST_INCLUDE }>;
type CuttingProposalDetail = Prisma.CuttingProposalGetPayload<{ include: typeof DETAIL_INCLUDE }>;

/**
 * 1 lần gọi bộ giải HiGHS (solver-ts, chạy trong BE) cho 1 ProductionOrder. Gọi tự động (fire-and-forget) ngay sau
 * khi ProductionOrder được tạo (xem ProductionInvoicesService.approveItem) - KHÔNG chặn
 * response, tạo ngay 1 dòng CALCULATING rồi cập nhật DRAFT/FAILED khi solver trả lời. Tính
 * THÀNH CÔNG là tự động duyệt (approve()) luôn ngay sau đó (Sếp chốt 2026-08-15 - không cần
 * QLSX bấm duyệt riêng), nên chỉ cần 1 lần Sếp duyệt PI item là đi thẳng tới Mua hàng, không
 * dừng lại chờ ai. Cũng dùng lại cho nút "Tính lại" thủ công (có Idempotency-Key).
 */
@Injectable()
export class CuttingProposalsService implements OnApplicationBootstrap {
  private readonly logger = new Logger(CuttingProposalsService.name);

  /** Đuôi hàng đợi FIFO cho MỌI lượt gọi solver thật (xem enqueueSolverRun) - CHỈ 1 lượt giải
   *  chạy tại 1 thời điểm, xếp hàng đúng theo THỨ TỰ Sếp duyệt (2026-09-24, theo yêu cầu người
   *  dùng: "vẫn phải xếp hàng theo lượt gửi khi boss duyệt... PI 2 sẽ vô hàng chờ solve PI 1
   *  xong"). Promise-chain trong tiến trình, KHÔNG cần Redis/queue ngoài - BE chạy đúng 1 instance
   *  (render.yaml: plan free, không scale ngang), lượt duyệt kế tiếp trong CÙNG process luôn thấy
   *  đúng đuôi hàng đợi mới nhất.
   *
   * Lý do cần: 2 lượt giải CHỒNG LÊN NHAU tranh CPU trong CÙNG 1 container solver (SOLVER_WORKERS
   * dùng chung) - cả 2 chậm lại, dễ chạm SOLVER_TIMEOUT_SECONDS hơn giải TUẦN TỰ (đo thật
   * 2026-09-24: 1 loại sắt phức tạp MỘT MÌNH đã mất 372s, gần bằng cả ngân sách/loại sắt lý
   * thuyết - 2 lượt tranh CPU cùng lúc chỉ khiến số đó tệ hơn). Xếp hàng KHÔNG đổi tính ĐÚNG của dữ
   * liệu (approve() đã tự khoá stock_quant FOR UPDATE, an toàn dù 2 lượt chạy song song thật - xem
   * dòng ~1125) - hàng đợi này chỉ đổi TỐC ĐỘ/thứ tự hoàn thành, không phải lưới an toàn dữ liệu.
   */
  private solveQueueTail: Promise<void> = Promise.resolve();

  /** (30/11/2026) Id phương án đang CHỜ trong hàng đợi (đã xếp, chưa tới lượt) - để giới hạn hàng đợi, huỷ lượt chờ và
   *  để màn "Kết quả đã tính" không coi lượt chờ lâu là "Nghi treo". Chỉ đúng trong 1 tiến trình (BE 1 instance). */
  private readonly queuedSolveIds = new Set<string>();
  /** (30/11/2026) Lượt đang chạy -> bộ huỷ (nút "Huỷ lượt tính" terminate worker giải). */
  private readonly runningSolves = new Map<string, AbortController>();
  /** (30/11/2026) Chỗ đã giữ trong hàng đợi cho lượt đang tạo dòng DB (chưa kịp xếp) - chống 2 lần bấm cùng lúc lọt trần. */
  private solveQueueReservations = 0;

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    /** Bộ giải HiGHS (WASM) chạy trong worker thread của BE - bộ giải duy nhất của ERP. */
    private readonly solverClient: SolverClientService,
    private readonly configService: ConfigService<AppConfig, true>,
    private readonly stockReservationsService: StockReservationsService,
    private readonly notifications: NotificationsService,
    private readonly realtime: RealtimeService,
    /** Câu 14a + mục 2 (24/11/2026): trừ đoạn dư trong kho Phôi trước khi tính cắt (chỉ khi SEGMENT_STOCK_ENABLED). */
    @Optional() private readonly segmentStock?: SegmentStockService,
    @Optional() private readonly cutReimport?: CutReimportService,
  ) {}

  /** Phát realtime SAU KHI transaction đã commit (xem RealtimeService). */
  private publishRealtime(
    entity: RealtimeEntity,
    entityId: bigint | string,
    action: RealtimeEntityAction,
    actorId: string | null,
  ): void {
    // Dữ liệu vừa đổi -> bản nhớ gộp đợt không còn đúng, lần đọc sau phải đọc tươi.
    this.invalidateBatchContext();
    this.realtime.publishEntityChanged({ entity, entityId, action, actorId });
  }

  /**
   * Xếp lượt giải (proposalId) vào ĐUÔI hàng đợi - trả về promise của ĐÚNG lượt này, callers giữ
   * nguyên `.catch()` log lỗi riêng của mình như khi gọi runSolverAndSave() trực tiếp (xem 2 nơi
   * gọi ở requestForOrder/requestForInvoice). `this.solveQueueTail` chỉ dùng để CHỐT THỨ TỰ chạy
   * kế tiếp - nuốt lỗi của lượt hiện tại ở ĐÂY (không phải ở `run`) để 1 lượt lỗi không làm vỡ
   * chuỗi, lượt sau vẫn được xếp hàng và chạy bình thường.
   */
  private enqueueSolverRun(
    proposalId: bigint,
    buildJob: () => Promise<SolverJob>,
    requestedById?: string,
    onComplete?: () => void | Promise<void>,
    preInvoice = false,
  ): Promise<void> {
    const key = proposalId.toString();
    this.queuedSolveIds.add(key);
    const run = this.solveQueueTail
      .catch(() => undefined)
      .then(async () => {
        // (30/11/2026) Tới lượt: chuyển từ "chờ" sang "đang chạy", gắn bộ huỷ cho nút "Huỷ lượt tính".
        this.queuedSolveIds.delete(key);
        // Tới lượt mà phương án không còn CALCULATING (KHSX đã huỷ lúc còn chờ, hoặc bị thay thế) thì bỏ qua, không tốn
        // 1 lượt giải. onComplete vẫn chạy ("xong" = không còn gì đang chờ, cùng nghĩa trong runSolverAndSave).
        if (!(await this.isStillCalculating(proposalId))) {
          this.logger.warn(
            `Cutting proposal ${proposalId}: không còn CALCULATING khi tới lượt - bỏ qua`,
          );
          if (onComplete) {
            try {
              await onComplete();
            } catch (error) {
              this.logger.error(
                `onComplete sau cutting proposal ${proposalId} thất bại: ${(error as Error).message}`,
              );
            }
          }
          return;
        }
        const controller = new AbortController();
        this.runningSolves.set(key, controller);
        try {
          await this.runSolverAndSave(
            proposalId,
            buildJob,
            requestedById,
            onComplete,
            preInvoice,
            controller.signal,
          );
        } finally {
          this.runningSolves.delete(key);
        }
      });
    this.solveQueueTail = run.catch(() => undefined);
    return run;
  }

  /** (30/11/2026) Đọc lại trạng thái lúc tới lượt. Lỗi đọc = cứ chạy như cũ (saveSuccess/saveFailure vẫn có chốt CALCULATING). */
  private async isStillCalculating(proposalId: bigint): Promise<boolean> {
    try {
      const row = await this.prisma.cuttingProposal.findUnique({
        where: { id: proposalId },
        select: { status: true },
      });
      return !row || row.status === CuttingProposalStatus.CALCULATING;
    } catch {
      return true;
    }
  }

  /** (30/11/2026) Phương án đang chờ/đang chạy trong hàng đợi của CHÍNH tiến trình này (không phải thẻ mồ côi). */
  private isSolveActive(proposalId: bigint): boolean {
    const key = proposalId.toString();
    return this.queuedSolveIds.has(key) || this.runningSolves.has(key);
  }

  /**
   * (22/12/2026) Id các lượt tính đang chờ + đang chạy trong hàng đợi của CHÍNH tiến trình này (chỉ đúng trong 1 tiến trình, như
   * isSolveActive) - màn "Kiểm tra dữ liệu" dùng để không coi lượt còn chờ trong hàng đợi là treo.
   */
  getActiveSolveIds(): string[] {
    return [...new Set([...this.queuedSolveIds, ...this.runningSolves.keys()])];
  }

  /** (30/11/2026) Vị trí chờ (1 = kế tiếp) của lượt đang chờ; null nếu không chờ. Set giữ thứ tự thêm = thứ tự xếp hàng. */
  private solveQueuePosition(proposalId: bigint): number | null {
    const key = proposalId.toString();
    if (!this.queuedSolveIds.has(key)) return null;
    return [...this.queuedSolveIds].indexOf(key) + 1;
  }

  /**
   * (30/11/2026) Giữ 1 chỗ trong hàng đợi trước khi tạo dòng CALCULATING; đầy thì 429. Trước đây hàng đợi không giới hạn:
   * tester bấm nhiều lượt MC Tự động trên Render free, các lượt sau treo hàng giờ rồi bị "Nghi treo". Trả hàm nhả chỗ -
   * gọi sau khi đã xếp lượt (hoặc khi lỗi). Chỉ áp cho lượt người bấm (KHSX/Tính lại), KHÔNG cho lượt tự động lúc Sếp duyệt.
   */
  private reserveSolverQueueSlot(): () => void {
    const maxQueued = this.configService.get('solver.maxQueued', { infer: true }) ?? 3;
    const waiting = this.queuedSolveIds.size + this.solveQueueReservations;
    const busy = waiting + this.runningSolves.size > 0;
    if (busy && waiting >= maxQueued) {
      throw new HttpException(
        `Máy chủ đang tính ${this.runningSolves.size} lượt và có ${waiting} lượt chờ (tối đa ${maxQueued} lượt chờ) - ` +
          'chờ các lượt đang tính xong (hoặc huỷ bớt ở "Kết quả đã tính") rồi bấm Tính lại.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    this.solveQueueReservations += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.solveQueueReservations -= 1;
    };
  }

  /**
   * C5 16/11: tạo phương án theo Idempotency-Key. Kiểm "đã có" ở trên chỉ là đường nhanh - 2 lời gọi cùng khoá chạy đồng thời
   * đều qua được kiểm đó rồi lời gọi sau vấp UNIQUE (P2002) thành lỗi 500. Nay lời gọi thua đọc lại phương án của lời gọi thắng
   * và trả về như gọi lại (`replayed`), không chạy solver lần 2.
   */
  private async createProposalIdempotent(data: {
    productionOrderId?: bigint;
    productionInvoiceId?: bigint;
    idempotencyKey?: string;
    requestedById?: string;
  }) {
    try {
      const proposal = await this.prisma.cuttingProposal.create({ data, include: LIST_INCLUDE });
      return { proposal, replayed: false };
    } catch (e) {
      if (data.idempotencyKey && isIdempotencyConflict(e)) {
        const existing = await this.prisma.cuttingProposal.findUnique({
          where: { idempotencyKey: data.idempotencyKey },
          include: LIST_INCLUDE,
        });
        if (existing) return { proposal: existing, replayed: true };
      }
      throw e;
    }
  }

  /**
   * 409 khi xưởng đang nhập bảng cắt từ tool: mọi đường ERP tự tính cho một xưởng đều phải dừng ở đây. Trừ khi các mã hàng
   * (`revisionIds` = bản định mức) không có đoạn sắt nào: không có gì để nhập nên ERP vẫn lập phương án 0 cây.
   */
  private async assertSolverSource(
    workshopId: bigint | null,
    revisionIds: () => Promise<bigint[]>,
    message: (workshopName: string) => string = cutImportModeMessage,
  ): Promise<void> {
    if (workshopId == null) return;
    if ((await loadCutPlanSource(this.prisma, workshopId)) !== CutPlanSource.IMPORT) return;
    if (!(await this.needsCutSteel(await revisionIds()))) return;
    const { name } = await this.prisma.workshop.findUniqueOrThrow({
      where: { id: workshopId },
      select: { name: true },
    });
    throw new ConflictException(message(name));
  }

  /** Các bản định mức này có đoạn sắt phải cắt không; chưa rõ bản nào thì coi như có. */
  private async needsCutSteel(bomRevisionIds: bigint[]): Promise<boolean> {
    if (bomRevisionIds.length === 0) return true;
    return (await this.buildPerSetDemandByRevision([...new Set(bomRevisionIds)])).size > 0;
  }

  /** Lệnh còn mã hàng nào có đoạn sắt phải cắt không. Không thì không có bảng nào để nhập từ tool, ERP tự lập (29/12/2026). */
  async invoiceNeedsCutSteel(productionInvoiceId: bigint): Promise<boolean> {
    return this.needsCutSteel(await this.liveRevisionIdsOf(productionInvoiceId));
  }

  /** Bản định mức của các lệnh sản xuất chưa huỷ. */
  private async liveRevisionIdsOf(productionInvoiceId: bigint): Promise<bigint[]> {
    const orders = await this.prisma.productionOrder.findMany({
      where: {
        productionInvoiceItem: { productionInvoiceId, cancelledAt: null },
        ...NOT_CANCELLED_ORDER,
      },
      select: { bomRevisionId: true },
    });
    return orders.map((o) => o.bomRevisionId);
  }

  /** Bản định mức đang dùng của các SKU chờ lên lệnh. */
  private async activeRevisionIdsOf(productionInvoiceItemIds: bigint[]): Promise<bigint[]> {
    const items = await this.prisma.productionInvoiceItem.findMany({
      where: { id: { in: productionInvoiceItemIds } },
      select: { mfgProductId: true },
    });
    const revisions = await this.prisma.bomRevision.findMany({
      where: {
        mfgProductId: { in: items.map((i) => i.mfgProductId) },
        status: BomRevisionStatus.ACTIVE,
      },
      select: { id: true },
    });
    return revisions.map((r) => r.id);
  }

  /** 409 khi xưởng nào cũng nhập bảng cắt từ tool: chưa gắn xưởng thì ERP chỉ tính khi còn xưởng để tính cho. */
  async assertAnySolverWorkshop(): Promise<void> {
    const { anySolver } = await loadCutPlanSources(this.prisma);
    if (!anySolver) throw new ConflictException(cutImportModeMessage(null));
  }

  /**
   * Nguồn bảng cắt dùng cho câu chỉ đường: theo công tắc HIỆN TẠI của xưởng (kể cả phương án là bảng nhập mà xưởng đã về ERP tự tính, vì
   * đường nhập đã đóng); chưa biết xưởng thì theo chính phương án. Đọc lỗi thì coi như ERP tự tính để không che lỗi chính.
   */
  private async hintSource(
    workshopId: bigint | null,
    proposalSource: CutPlanSource | null | undefined,
  ): Promise<CutPlanSource> {
    if (workshopId == null) return proposalSource ?? CutPlanSource.SOLVER;
    return loadCutPlanSource(this.prisma, workshopId).catch(() => CutPlanSource.SOLVER);
  }

  /** `hintSource` khi mới có id phương án. `workshopId`: xưởng sẽ làm lệnh (đổi xưởng), bỏ trống thì theo xưởng của phương án. */
  private async hintSourceById(
    proposalId: bigint,
    workshopId?: bigint | null,
  ): Promise<CutPlanSource> {
    const proposal = await this.prisma.cuttingProposal.findUnique({
      where: { id: proposalId },
      select: { source: true, solverOptions: true, ...PROPOSAL_WORKSHOP_RELATIONS },
    });
    return this.hintSource(
      workshopId ?? (proposal && proposalWorkshopIdOf(proposal)),
      proposal?.source,
    );
  }

  /** `hintSource` cho cả danh sách phương án: đọc cấu hình đúng 1 lần. */
  private async loadHintSources(): Promise<
    (proposal: ProposalWorkshopFields & { source: CutPlanSource }) => CutPlanSource
  > {
    const sources = await loadCutPlanSources(this.prisma).catch(() => null);
    return (proposal) => {
      const workshopId = proposalWorkshopIdOf(proposal);
      if (workshopId == null) return proposal.source;
      return sources?.of(workshopId) ?? CutPlanSource.SOLVER;
    };
  }

  async requestForOrder(
    productionOrderId: bigint,
    options: {
      idempotencyKey?: string;
      requestedById?: string;
      /** Chạy SAU KHI phương án cắt tính xong (thành công/chặn/lỗi đều tính là "xong") - dùng để
       *  hoãn các đề xuất mua khác của CÙNG PI (VTTP/tiêu hao) tới khi đề xuất mua sắt đã hiển thị
       *  xong, thay vì bắn song song và làm Mua hàng thấy phiếu xuất hiện rải rác không đồng bộ
       *  (2026-08-24, xem ProductionInvoicesService.approveItem()). */
      onComplete?: () => void | Promise<void>;
      /** (30/11/2026) true = lượt người bấm (route Tính lại) - chịu giới hạn hàng đợi SOLVER_MAX_QUEUED. */
      enforceQueueLimit?: boolean;
    } = {},
  ): Promise<CuttingProposalResponseDto> {
    if (options.idempotencyKey) {
      const existing = await this.prisma.cuttingProposal.findUnique({
        where: { idempotencyKey: options.idempotencyKey },
        include: LIST_INCLUDE,
      });
      if (existing) {
        return this.toSingleResponseDto(existing);
      }
    }
    // 26/12/2026: cùng luật với requestForInvoice - lệnh đã Kết thúc hoặc đang tính dở thì không tính thêm lượt nữa.
    const order = await this.prisma.productionOrder.findUnique({
      where: { id: productionOrderId },
      select: {
        poNumber: true,
        floorStage: true,
        bomRevisionId: true,
        ...PROPOSAL_WORKSHOP_RELATIONS.productionOrder.select,
      },
    });
    if (order?.floorStage === ProductionOrderFloorStage.FINISHED) {
      throw new ConflictException(
        `${order.poNumber}: lệnh sản xuất đã Kết thúc nên không tính lại phương án cắt`,
      );
    }
    await this.assertSolverSource(
      proposalWorkshopIdOf({
        solverOptions: null,
        productionOrder: order,
        productionInvoice: null,
      }),
      () => Promise.resolve(order ? [order.bomRevisionId] : []),
    );
    if (order && options.enforceQueueLimit) {
      await this.assertNotRecalculating({ productionOrderId }, order.poNumber);
    }

    const releaseSlot = options.enforceQueueLimit ? this.reserveSolverQueueSlot() : undefined;
    let createdResult: Awaited<ReturnType<CuttingProposalsService['createProposalIdempotent']>>;
    try {
      createdResult = await this.createProposalIdempotent({
        productionOrderId,
        idempotencyKey: options.idempotencyKey,
        requestedById: options.requestedById,
      });
    } catch (e) {
      releaseSlot?.();
      throw e;
    }
    // (30/11/2026) Nhả chỗ giữ ngay trước khi xếp lượt (đồng bộ, không có await xen giữa) - id đã vào hàng đợi.
    releaseSlot?.();
    const { proposal, replayed } = createdResult;
    if (replayed) return this.toSingleResponseDto(proposal);
    this.invalidateBatchContext();

    void this.enqueueSolverRun(
      proposal.id,
      () => this.buildOrderJob(productionOrderId),
      options.requestedById,
      options.onComplete,
    ).catch((error: unknown) => {
      this.logger.error(
        `Cutting proposal ${proposal.id} (production order ${productionOrderId}) failed: ${
          (error as Error).message
        }`,
      );
    });

    return this.toSingleResponseDto(proposal);
  }

  /**
   * Tính phương án cắt CHUNG cho cả một đợt gộp (PI.isMerged) - gọi tự động khi Sếp duyệt cả cụm
   * (ProductionInvoicesService.approveBatch). Từ 26/12/2026 nhận cả lệnh không gộp mà phương án đang neo cả lệnh (tính trước lệnh).
   *
   * Đây là lý do tồn tại của cả tính năng gộp: nhu cầu của mọi SKU trong nhóm được ném vào CÙNG
   * một bài toán, nên các đoạn khác cỡ của các sản phẩm khác nhau xếp chung được lên một cây sắt.
   * Tính riêng từng SKU rồi cộng lại cho ra kết quả y hệt lúc chưa gộp.
   */
  async requestForInvoice(
    productionInvoiceId: bigint,
    options: {
      idempotencyKey?: string;
      requestedById?: string;
      onComplete?: () => void | Promise<void>;
      /** (30/11/2026) xem requestForOrder. */
      enforceQueueLimit?: boolean;
      /** Nơi gọi tự duyệt thay bản đang dùng khi tính xong (29/12/2026): nhận cả lệnh không gộp mà bản neo cả lệnh đã được duyệt. */
      replacesApproved?: boolean;
    } = {},
  ): Promise<CuttingProposalResponseDto> {
    // L2 (2026-08-26): CHỈ PI gộp mới được lập kế hoạch cắt ở cấp cả cụm. PI thường lập kế hoạch
    // theo TỪNG SKU (requestForOrder, gọi từ approveItem) - cho đường này chạy trên PI thường sẽ
    // tạo phương án neo PI phủ chồng lên các phương án neo PO đã có, cùng nhu cầu bị lập kế hoạch
    // 2 lần (giữ chỗ tồn 2 lần + đề xuất mua trùng). Bất biến: mỗi SKU chỉ được phủ bởi ĐÚNG 1
    // phương án cắt đang hiệu lực - xem cổng đối xứng ở ProductionInvoicesService.approveItem().
    //
    // Kiểm ở service (không phải chỉ ở controller) vì đây là bất biến NGHIỆP VỤ: route thô
    // POST /production-invoices/:id/cutting-proposals gọi thẳng vào đây, và approveBatch() cũng
    // gọi vào đây - cả 2 đường phải cùng chịu một luật.
    const pi = await this.prisma.productionInvoice.findUnique({
      where: { id: productionInvoiceId },
      select: {
        code: true,
        isMerged: true,
        ...PROPOSAL_WORKSHOP_RELATIONS.productionInvoice.select,
      },
    });
    if (!pi) {
      throw new NotFoundException(`Không tìm thấy lệnh sản xuất ${productionInvoiceId}`);
    }
    // 26/12/2026: phương án tính trước neo CẢ LỆNH kể cả lệnh không gộp. Tính lại ở đúng cấp neo đó thì approve() mới thay được bản cũ;
    // tính theo từng lệnh sản xuất sẽ để lại bản nháp cũ kẹt mãi.
    if (
      !pi.isMerged &&
      !(await this.hasInvoicePlan(productionInvoiceId, !!options.replacesApproved))
    ) {
      throw new ConflictException(
        `${pi.code} không phải đợt gộp - phương án cắt tính riêng từng SKU, không tính chung cả lệnh`,
      );
    }
    // CS1 19/11: chỉ tính (lại) khi Sếp đã duyệt cả lệnh (mọi dòng đã có lệnh sản xuất) - cùng cổng với approve() phương án tính
    // trước. Trước đây gọi thẳng route trên lệnh gộp CHƯA duyệt thì phương án neo PI (không có dòng ghim SKU) lọt cổng, tự duyệt,
    // giữ chỗ sắt + tạo dòng mua; Sếp từ chối cả cụm thì lệnh bị xoá, giữ chỗ còn trừ tồn mãi và dòng mua mất lệnh.
    await this.assertInvoiceFullyApproved(productionInvoiceId, `Lệnh ${pi.code}`);
    // 26/12/2026: lệnh đã làm xong mà tính lại thì giữ / mua sắt cho việc không còn, và không còn lần Kết thúc nào để nhả.
    const running = await this.prisma.productionOrder.count({
      where: {
        productionInvoiceItem: { productionInvoiceId },
        floorStage: { not: ProductionOrderFloorStage.FINISHED },
        ...NOT_CANCELLED_ORDER,
      },
    });
    if (running === 0) {
      throw new ConflictException(
        `${pi.code}: mọi SKU còn lại đã Kết thúc nên không tính lại phương án cắt`,
      );
    }

    // idempotencyKey đối xứng với requestForOrder() - lời gọi tự động (duyệt cả cụm) không truyền
    // gì (options.idempotencyKey undefined -> luôn tạo mới), còn nút "Tính lại" thủ công cho
    // phiếu gộp (2026-08-19, xem route mới ở controller) gửi kèm để chặn double-click tạo trùng.
    if (options.idempotencyKey) {
      const existing = await this.prisma.cuttingProposal.findUnique({
        where: { idempotencyKey: options.idempotencyKey },
        include: LIST_INCLUDE,
      });
      if (existing) {
        return this.toSingleResponseDto(existing);
      }
    }
    await this.assertSolverSource(
      proposalWorkshopIdOf({ solverOptions: null, productionOrder: null, productionInvoice: pi }),
      () => this.liveRevisionIdsOf(productionInvoiceId),
    );
    // Người bấm: lượt thứ hai chạy song song chỉ để lại một bản nháp thừa kẹt ở "Cần xử lý" (26/12/2026).
    if (options.enforceQueueLimit) {
      await this.assertNotRecalculating({ productionInvoiceId }, pi.code);
    }

    const releaseSlot = options.enforceQueueLimit ? this.reserveSolverQueueSlot() : undefined;
    let createdResult: Awaited<ReturnType<CuttingProposalsService['createProposalIdempotent']>>;
    try {
      createdResult = await this.createProposalIdempotent({
        productionInvoiceId,
        idempotencyKey: options.idempotencyKey,
        requestedById: options.requestedById,
      });
    } catch (e) {
      releaseSlot?.();
      throw e;
    }
    // (30/11/2026) Nhả chỗ giữ ngay trước khi xếp lượt (đồng bộ, không có await xen giữa) - id đã vào hàng đợi.
    releaseSlot?.();
    const { proposal, replayed } = createdResult;
    if (replayed) return this.toSingleResponseDto(proposal);
    this.invalidateBatchContext();

    void this.enqueueSolverRun(
      proposal.id,
      () => this.buildInvoiceJob(productionInvoiceId),
      options.requestedById,
      options.onComplete,
    ).catch((error: unknown) => {
      this.logger.error(
        `Cutting proposal ${proposal.id} (merged PI ${productionInvoiceId}) failed: ${
          (error as Error).message
        }`,
      );
    });

    return this.toSingleResponseDto(proposal);
  }

  /** Lệnh có phương án neo cả lệnh chưa duyệt (nháp, lỗi, đang tính), hoặc cả bản đã duyệt - xem requestForInvoice. */
  private async hasInvoicePlan(
    productionInvoiceId: bigint,
    includeApproved: boolean,
  ): Promise<boolean> {
    const open = await this.prisma.cuttingProposal.count({
      where: {
        productionInvoiceId,
        status: {
          in: [
            CuttingProposalStatus.DRAFT,
            CuttingProposalStatus.FAILED,
            CuttingProposalStatus.CALCULATING,
            ...(includeApproved ? [CuttingProposalStatus.APPROVED] : []),
          ],
        },
      },
    });
    return open > 0;
  }

  /** Lệnh có phương án cắt nào chưa bị thay không, neo cả lệnh hoặc neo từng lệnh sản xuất (26/12/2026). */
  async hasCuttingPlan(productionInvoiceId: bigint): Promise<boolean> {
    const plans = await this.prisma.cuttingProposal.count({
      where: {
        status: { not: CuttingProposalStatus.SUPERSEDED },
        OR: this.liveAnchorsOf(productionInvoiceId),
      },
    });
    return plans > 0;
  }

  /**
   * Lệnh ở xưởng nhập bảng cắt từ tool, chưa có dấu "cần nhập lại" mà còn phần chưa có bảng nào được duyệt (29/12/2026): bảng cũ bị bỏ,
   * hoặc ERP tính lỗi / vượt hao trước khi Admin gạt xưởng sang nhập từ tool. "Tính lại" không chạy cho xưởng này nữa nên chỉ còn đường
   * nhập bảng cắt. ERP đang tính dở phần đó thì 409.
   */
  async lacksImportedPlan(productionInvoiceId: bigint, label: string): Promise<boolean> {
    const plan = await loadReimportPlan(this.prisma, productionInvoiceId);
    if (!plan || plan.cutReimportAt || isReimportOver(plan)) return false;
    const missing = plan.rows.filter((r) => r.currentBars == null);
    for (const { anchor } of missing) {
      await this.assertNotRecalculating(
        anchor.productionOrderId != null
          ? { productionOrderId: anchor.productionOrderId }
          : { productionInvoiceId: anchor.productionInvoiceId },
        label,
      );
    }
    return missing.length > 0;
  }

  /** 409 khi phương án cùng neo đang tính dở (26/12/2026). Lượt treo thì bỏ qua để còn bấm "Tính lại" được. */
  async assertNotRecalculating(
    anchor: { productionInvoiceId: bigint } | { productionOrderId: bigint },
    label: string,
  ): Promise<void> {
    const running = await this.prisma.cuttingProposal.findMany({
      where: { ...anchor, status: CuttingProposalStatus.CALCULATING },
      select: { id: true, requestedAt: true },
    });
    if (running.some((r) => !this.isCalculatingStale(r.requestedAt, r.id))) {
      throw new ConflictException(
        `${label}: phương án cắt đang được tính lại - đợi tính xong rồi xem kết quả ở Cắt sắt`,
      );
    }
  }

  /**
   * Duyệt phương án tính trước vừa lỗi (26/12/2026): ghi lý do vào bản nháp để màn Cắt sắt xếp "Cần xử lý" ngay, không đợi hết cửa sổ
   * duyệt (xem isOrderedButUnapproved). approve() xoá lại. Best-effort.
   */
  async markPreSolvedApproveFailed(id: bigint, error: unknown, actorUserId: string): Promise<void> {
    try {
      await this.prisma.cuttingProposal.updateMany({
        where: { id, status: CuttingProposalStatus.DRAFT },
        data: {
          errorMessage:
            error instanceof HttpException
              ? error.message
              : orderedButUnapprovedReason(await this.hintSourceById(id)),
        },
      });
      this.publishRealtime('CUTTING_PROPOSAL', id, 'UPDATED', actorUserId);
    } catch (e) {
      this.logger.error(`Không ghi được lỗi duyệt phương án ${id}: ${(e as Error).message}`);
    }
  }

  // ─── Solve trước → tạo PI (2026-09-30) ──────────────────────────────────────────────────────
  // KHSX bấm "Tính phương án cắt" ở màn "Tối ưu cắt sắt" -> solver chạy TRƯỚC khi có lệnh sản xuất
  // nào. Kết quả nằm DRAFT (KHÔNG tự duyệt, không đụng kho/mua), KHSX tạo PI từ đúng phương án đó
  // (ProductionInvoicesService.mergeItems/claimSolo -> assertReadyForInvoice + attachToInvoice), rồi
  // Sếp duyệt PI thì mới approve() phương án có sẵn (giữ chỗ tồn + đề xuất mua). Không gọi solver lần 2.

  /**
   * Tính phương án cắt cho đúng tổ hợp SKU KHSX đang tick (1 SKU = cắt riêng, từ 2 SKU = gộp).
   * Chụp lại BOM revision ACTIVE + số lượng của từng SKU TẠI THỜI ĐIỂM NÀY (CuttingProposalItem) để
   * sau đó phát hiện phương án "lỗi thời" và để ProductionOrder ghim đúng revision đã tính.
   */
  async requestForBatch(
    dto: RequestCuttingBatchDto,
    actorUserId: string,
    // Chỉ dùng nội bộ (reworkForWorkshop, 23/12/2026): QLSX đã tính phương án gốc - không có trong DTO / API.
    internal?: { solverOwnerId?: string | null },
  ): Promise<CuttingProposalResponseDto> {
    const itemIds = [...new Set(dto.productionInvoiceItemIds.map((id) => parseBigIntId(id)))].sort(
      (a, b) => (a < b ? -1 : a > b ? 1 : 0),
    );
    const options: Record<string, unknown> = {};
    if (dto.solverMaxWastePctOverride != null) {
      options.solverMaxWastePctOverride = dto.solverMaxWastePctOverride;
    }
    if (dto.solverAllowCustomLength != null) {
      options.solverAllowCustomLength = dto.solverAllowCustomLength;
    }
    if (dto.solverMachine != null) options.solverMachine = dto.solverMachine;
    if (dto.solverOverrideReason != null) options.solverOverrideReason = dto.solverOverrideReason;
    if (dto.solverStockLengthsByMaterial != null) {
      options.solverStockLengthsByMaterial = dto.solverStockLengthsByMaterial;
    }
    if (dto.solverTimeLimitSecondsOverride != null) {
      options.solverTimeLimitSecondsOverride = dto.solverTimeLimitSecondsOverride;
    }
    if (internal?.solverOwnerId) options.solverOwnerId = internal.solverOwnerId;
    const wantedQty = parseWantedQuantities(dto.quantities, itemIds);
    // Luồng mới 08/12/2026 (Quản lý 15:33 + 16:04): QLSX tính KHÔNG theo xưởng, ưu tiên MC Tự động cho cả 2 xưởng. QLSX chọn MC Laser
    // (trường hợp đặc biệt; hoặc để mặc định mà máy mặc định có Laser) thì phần mềm hiểu là Xưởng Phú An - xưởng có máy Laser - và tính
    // luôn theo xưởng đó (trừ tồn kho Phôi Phú An). Lượt KHSX "chọn xưởng -> tính lại" (reworkForWorkshop) gửi kèm workshopId.
    if (dto.workshopId == null) {
      const machine =
        dto.solverMachine ??
        (
          await this.prisma.systemConfig.findUniqueOrThrow({
            where: { id: SYSTEM_CONFIG_ID },
            select: { solverMachine: true },
          })
        ).solverMachine;
      if (machine !== SolverMachine.tu_dong) {
        const phuAn = await this.prisma.workshop.findUnique({
          where: { code: LASER_WORKSHOP_CODE },
          select: { id: true, isActive: true },
        });
        if (!phuAn?.isActive) {
          throw new BadRequestException(
            'Không tìm thấy Xưởng Phú An (xưởng có MC Laser) - báo Admin kiểm tra danh sách xưởng',
          );
        }
        dto = { ...dto, workshopId: phuAn.id.toString() };
      }
    }
    // Xưởng của lượt tính (13/11/2026): KHSX chọn TRƯỚC khi bấm Tính, lệnh tạo ra mang sẵn xưởng
    // này; cũng quyết định luật
    // "tối đa N cỡ đoạn/cây". Thiếu = vẫn tính được như cũ (FE cũ lúc deploy lệch) - chỉ kiểm khi
    // có gửi.
    let workshopCode: string | null = null;
    if (dto.workshopId != null) {
      const workshop = await this.prisma.workshop.findUnique({
        where: { id: parseBigIntId(dto.workshopId) },
        select: { id: true, code: true, isActive: true },
      });
      if (!workshop || !workshop.isActive) {
        throw new BadRequestException(
          `Xưởng ${dto.workshopId} không tồn tại hoặc đã ngừng hoạt động - chọn lại xưởng trước khi tính`,
        );
      }
      await this.assertSolverSource(workshop.id, () => this.activeRevisionIdsOf(itemIds));
      options.workshopId = workshop.id.toString();
      workshopCode = workshop.code ?? null;
    } else {
      await this.assertAnySolverWorkshop();
    }
    const timeoutSeconds = this.configService.get('solver.timeoutSeconds', { infer: true });

    // Tính cắt nháp (07/12/2026, câu 12 "không giới hạn số lượt tính, xếp hàng chạy lần lượt"): lượt nháp KHÔNG chịu giới hạn
    // SOLVER_MAX_QUEUED nữa - hàng đợi vẫn chạy từng lượt một (enqueueSolverRun) nên máy chủ không gánh nhiều lượt cùng lúc.
    const createdTx = this.prisma.$transaction(async (tx) => {
      const { items, activeByProduct } = await this.prepareBatchDraftInTx(tx, {
        itemIds,
        wantedQty,
        options,
        actorUserId,
        solverMachine: dto.solverMachine,
        workshopCode,
        source: CutPlanSource.SOLVER,
        timeoutSeconds,
      });

      return tx.cuttingProposal.create({
        data: {
          requestedById: actorUserId,
          solverOptions:
            Object.keys(options).length > 0 ? (options as Prisma.InputJsonValue) : undefined,
          items: {
            create: items.map((it) => ({
              productionInvoiceItemId: it.id,
              mfgProductId: it.mfgProductId,
              bomRevisionId: activeByProduct.get(it.mfgProductId)!,
              quantity: wantedQty.get(it.id) ?? it.quantity,
            })),
          },
        },
        include: LIST_INCLUDE,
      });
    });
    const created = await createdTx;

    this.invalidateBatchContext();
    void this.enqueueSolverRun(
      created.id,
      () => this.buildBatchJob(created.id),
      actorUserId,
      undefined,
      true,
    ).catch((error: unknown) => {
      this.logger.error(
        `Cutting proposal ${created.id} (tính trước PI, SKU ${itemIds.join(', ')}) failed: ${
          (error as Error).message
        }`,
      );
    });
    return this.toSingleResponseDto(created);
  }

  /**
   * Phần kiểm + dọn nháp cũ trong transaction, dùng chung cho lượt ERP tính và bảng cắt nhập (26/12/2026). Khoá từng SKU theo id tăng
   * dần; ghi thêm `partialQuantities` vào `options`.
   */
  async prepareBatchDraftInTx(
    tx: PrismaTx,
    input: {
      itemIds: bigint[];
      wantedQty: Map<bigint, number>;
      options: Record<string, unknown>;
      actorUserId: string;
      solverMachine?: SolverMachine | null;
      workshopCode: string | null;
      source: CutPlanSource;
      timeoutSeconds: number;
    },
  ): Promise<{
    items: Array<{ id: bigint; mfgProductId: bigint; quantity: number }>;
    activeByProduct: Map<bigint, bigint>;
  }> {
    const { itemIds, wantedQty, options, actorUserId, workshopCode, timeoutSeconds } = input;
    // Khoá theo TỪNG SKU (thứ tự id tăng dần, tránh deadlock): 2 lượt bấm Tính gần như đồng thời
    // trên tổ hợp chồng nhau xếp hàng, lượt sau thấy đúng kết quả của lượt trước.
    for (const id of itemIds) {
      await lockBusinessKey(tx, `cutting-batch-solve:${id}`);
    }
    const items = await tx.productionInvoiceItem.findMany({
      where: { id: { in: itemIds } },
      select: {
        id: true,
        mfgProductId: true,
        quantity: true,
        productionInvoiceId: true,
        prodApprovalStatus: true,
        materialDeadline: true,
        cancelledAt: true,
        salesOrderItemId: true,
        workshopId: true,
        stages: { select: { stageType: true, deadline: true } },
        mfgProduct: { select: { factoryCode: true } },
        salesOrder: { select: { orderCode: true } },
      },
    });
    if (items.length !== itemIds.length) {
      const found = new Set(items.map((i) => i.id));
      throw new NotFoundException(
        `Không tìm thấy SKU: ${itemIds.filter((id) => !found.has(id)).join(', ')}`,
      );
    }
    const cancelled = items.filter((i) => i.cancelledAt != null).map((i) => i.id.toString());
    if (cancelled.length > 0) {
      throw new ConflictException(
        `SKU đã huỷ (dòng đơn bị Sales huỷ hoặc dòng của lệnh đã huỷ), không lên lệnh được: ${cancelled.join(', ')}`,
      );
    }
    // Tính cắt nháp đợt 4: số bộ chọn phải ≤ số bộ của dòng; ít hơn thì ghi partialQuantities (tách dòng lúc tạo lệnh).
    const partial: Record<string, number> = {};
    for (const it of items) {
      const want = wantedQty.get(it.id);
      if (want === undefined) continue;
      if (want > it.quantity) {
        throw new BadRequestException(
          `${skuLabel(it.mfgProduct.factoryCode, it.salesOrder?.orderCode)}: chọn ${want} bộ nhưng dòng chỉ còn ${it.quantity} bộ`,
        );
      }
      if (want < it.quantity) partial[it.id.toString()] = want;
    }
    if (Object.keys(partial).length > 0) options[PARTIAL_QUANTITIES_KEY] = partial;
    await this.assertNoPendingSiblingPart(tx, items);
    // LUẬT GỘP (2026-10-24, quản lý: "chỉ được gom các lệnh cách nhau khoảng 3 ngày đổ lại", "sẽ kiểm soát lúc lên kế hoạch") -
    // chặn ngay lúc KHSX bấm Tính, trước khi tốn một lượt giải. Xem merge-rules.util.
    const mergeCfg = await tx.systemConfig.findUniqueOrThrow({
      where: { id: SYSTEM_CONFIG_ID },
      select: {
        solverMergeWindowDays: true,
        solverMergeMaxSkus: true,
        solverMachine: true,
        solverMachineByWorkshop: true,
        solverBundleFactorsBySpec: true,
      },
    });
    const rule = checkMergeRules(
      items.map((i) => ({
        materialDeadline: i.materialDeadline,
        stages: i.stages,
        label: skuLabel(i.mfgProduct.factoryCode, i.salesOrder?.orderCode),
        groupKey: mergeGroupKeyOf(i),
      })),
      { windowDays: mergeCfg.solverMergeWindowDays, maxSkus: mergeCfg.solverMergeMaxSkus },
    );
    if (!rule.ok) throw new BadRequestException(rule.reason);
    const gathered = items.filter(
      (i) => i.productionInvoiceId !== null || i.prodApprovalStatus === ProdApprovalStatus.APPROVED,
    );
    if (gathered.length > 0) {
      throw new ConflictException(
        `SKU đã được gom vào lệnh sản xuất (hoặc đã duyệt) thì không tính lại ở đây được: ${gathered
          .map((i) => i.id)
          .join(', ')}`,
      );
    }
    const revisions = await tx.bomRevision.findMany({
      where: {
        mfgProductId: { in: [...new Set(items.map((i) => i.mfgProductId))] },
        status: BomRevisionStatus.ACTIVE,
      },
      select: { id: true, mfgProductId: true },
    });
    const activeByProduct = new Map(revisions.map((r) => [r.mfgProductId, r.id]));
    const noBom = items.filter((i) => !activeByProduct.has(i.mfgProductId));
    if (noBom.length > 0) {
      throw new ConflictException(
        `SKU chưa có định mức ACTIVE nên không tính được: ${noBom.map((i) => i.id).join(', ')}`,
      );
    }

    // Chặn SỚM (13/11/2026, Sếp chốt câu 3): MC Tự động mà có quy cách ngoài bảng số cây/bó thì
    // không tính - hỏi Sếp số cây/bó trước.
    // Máy hiệu lực = khoá máy theo xưởng, rồi máy KHSX chọn cho đợt, rồi máy mặc định công ty
    // (cùng thứ tự runSolverAndSave).
    const effectiveMachine =
      (workshopCode
        ? (parseMachineByWorkshop(mergeCfg.solverMachineByWorkshop)[workshopCode] ?? null)
        : null) ??
      input.solverMachine ??
      mergeCfg.solverMachine ??
      SolverMachine.laser;
    // Bảng nhập từ tool lấy bó đúng theo file, không dùng bảng số cây/bó của ERP.
    if (
      input.source === CutPlanSource.SOLVER &&
      effectiveMachine === SolverMachine.tu_dong &&
      Object.keys(parseBundleFactorsBySpec(mergeCfg.solverBundleFactorsBySpec)).length > 0
    ) {
      const usedRows = await tx.pieceBom.findMany({
        where: { bomRevisionId: { in: [...activeByProduct.values()] } },
        select: { segmentSpec: { select: { materialId: true } } },
      });
      const usedMaterialIds = [...new Set(usedRows.map((r) => r.segmentSpec.materialId))];
      // 1 truy vấn vật tư cho cả lượt (không N+1).
      const usedMaterials =
        usedMaterialIds.length > 0
          ? await tx.material.findMany({
              where: { id: { in: usedMaterialIds } },
              select: { id: true, name: true, spec: true },
              orderBy: { id: 'asc' },
            })
          : [];
      this.assertSpecsInBundleTable(usedMaterials, mergeCfg.solverBundleFactorsBySpec);
    }

    // Lượt đang chạy (CALCULATING, chưa quá hạn timeout) chặn hẳn thay vì supersede: tiến trình nền
    // của nó vẫn sẽ ghi kết quả đè lên sau.
    //
    // "Tính lại theo chế độ khác" (2026-09-30): GIỮ các lượt cũ DÙNG ĐƯỢC (DRAFT, không có loại sắt vô
    // nghiệm) để KHSX so sánh và có đường lui nếu lượt mới tệ hơn - trước đây lượt cũ bị thay ngay nên
    // tính lại mà ra kết quả xấu là mất luôn kết quả tốt. Chỉ dọn: lượt lỗi, lượt vô nghiệm (không dùng
    // được), và lượt dùng được cũ hơn 2 lượt mới nhất (tối đa 3 thẻ/tổ hợp kể cả lượt sắp tạo). Các
    // lượt còn lại bị supersede khi 1 trong số chúng được dùng để tạo PI (xem attachToInvoice).
    // Mỗi nguồn đếm riêng: QLSX tính thử vài lần không được làm mất bảng cắt thống kê Phôi đã nhập, và ngược lại.
    const previous = await tx.cuttingProposal.findMany({
      where: {
        productionOrderId: null,
        productionInvoiceId: null,
        status: {
          in: [
            CuttingProposalStatus.CALCULATING,
            CuttingProposalStatus.DRAFT,
            CuttingProposalStatus.FAILED,
          ],
        },
        items: { some: { productionInvoiceItemId: { in: itemIds } } },
      },
      select: { id: true, status: true, requestedAt: true, hasInfeasibleLine: true, source: true },
    });
    // (30/11/2026) Lượt đang chờ/chạy trong hàng đợi của tiến trình này luôn tính là đang chạy dù đã chờ quá mốc timeout.
    const running = previous.find(
      (pr) =>
        pr.status === CuttingProposalStatus.CALCULATING &&
        (this.isSolveActive(pr.id) ||
          Date.now() - pr.requestedAt.getTime() <= (timeoutSeconds + 60) * 1000),
    );
    if (running) {
      throw new ConflictException(
        `Đang có lượt tính #${running.id} chứa cùng SKU - chờ nó xong rồi ${
          input.source === CutPlanSource.IMPORT ? 'lưu lại bảng cắt' : 'mới tính lại'
        }`,
      );
    }
    const usableOldest = previous
      .filter(
        (pr) =>
          pr.status === CuttingProposalStatus.DRAFT &&
          !pr.hasInfeasibleLine &&
          pr.source === input.source,
      )
      .sort((a, b) => b.requestedAt.getTime() - a.requestedAt.getTime())
      .slice(2);
    const toDrop = [
      ...previous.filter(
        (pr) =>
          pr.status !== CuttingProposalStatus.DRAFT ||
          (pr.status === CuttingProposalStatus.DRAFT && pr.hasInfeasibleLine),
      ),
      ...usableOldest,
    ];
    if (toDrop.length > 0) {
      await tx.cuttingProposal.updateMany({
        where: { id: { in: toDrop.map((pr) => pr.id) } },
        data: { status: CuttingProposalStatus.SUPERSEDED },
      });
      // Nghiệp vụ 26/11 câu 4: lượt tính trước bị bỏ trả đoạn dư đã giữ về kho.
      if (this.segmentStock) {
        for (const pr of toDrop) {
          await this.segmentStock.releaseProposalAllocations(tx, pr.id, actorUserId);
        }
      }
    }

    return { items, activeByProduct };
  }

  /**
   * Ném 400 (tiếng Việt) nếu có loại sắt có quy cách KHÔNG nằm trong bảng số cây/bó của MC Tự động
   * (Sếp chốt câu 3, 13/11/2026).
   * Chỉ gọi khi máy hiệu lực là MC Tự động và bảng có dữ liệu.
   */
  private assertSpecsInBundleTable(
    materials: Array<{ id: bigint; name: string; spec: string | null }>,
    rawBundleTable: unknown,
  ): void {
    const missing = findSteelSpecsOutsideBundleTable(
      materials,
      parseBundleFactorsBySpec(rawBundleTable),
    );
    if (missing.length > 0) throw new BadRequestException(bundleSpecMissingMessage(missing));
  }

  /** CALCULATING quá mốc timeout HTTP gọi solver + 60 s: không tiến trình BE nào còn chờ kết quả ("Nghi treo"). */
  private isCalculatingStale(requestedAt: Date, proposalId?: bigint): boolean {
    // (30/11/2026) Còn chờ/chạy trong hàng đợi của tiến trình này thì KHÔNG treo, dù chờ lâu hơn mốc timeout (hàng đợi
    // nhiều lượt). Mốc thời gian chỉ còn áp cho thẻ mồ côi (không tiến trình nào giữ).
    if (proposalId != null && this.isSolveActive(proposalId)) return false;
    const timeoutSeconds = this.configService.get('solver.timeoutSeconds', { infer: true });
    return Date.now() - requestedAt.getTime() > (timeoutSeconds + 60) * 1000;
  }

  /** Điều kiện truy vấn tương đương isCalculatingStale(). */
  private staleCalculatingWhere(): Prisma.CuttingProposalWhereInput {
    const timeoutSeconds = this.configService.get('solver.timeoutSeconds', { infer: true });
    const activeIds = [...this.queuedSolveIds, ...this.runningSolves.keys()].map((id) =>
      BigInt(id),
    );
    return {
      status: CuttingProposalStatus.CALCULATING,
      requestedAt: { lt: new Date(Date.now() - (timeoutSeconds + 60) * 1000) },
      // (30/11/2026) Trừ lượt còn chờ/chạy trong hàng đợi.
      ...(activeIds.length > 0 ? { id: { notIn: activeIds } } : {}),
    };
  }

  /**
   * KHSX xoá 1 đợt tính trước-PI khỏi "Kết quả đã tính" (2026-10-01: thử nhiều lần thì danh sách tràn lan). Chỉ xoá được
   * đợt CHƯA dùng (DRAFT/FAILED, chưa gắn lệnh sản xuất/PO). Đang tính (CALCULATING) không huỷ được vì solver đã chạy
   * nền - phải đợi xong. "Xoá" = gỡ dòng ghim SKU (CuttingProposalItem) + đánh SUPERSEDED: bản ghi phương án giữ lại làm
   * lịch sử/audit (bảng dòng cắt con không cascade), nhưng biến khỏi mọi danh sách và các SKU được thả để tính lại.
   */
  async discardBatchSolve(id: string, opts: { imported?: boolean } = {}): Promise<void> {
    const bigId = parseBigIntId(id);
    const proposal = await this.prisma.cuttingProposal.findUnique({
      where: { id: bigId },
      select: {
        id: true,
        status: true,
        requestedAt: true,
        source: true,
        productionOrderId: true,
        productionInvoiceId: true,
        solverOptions: true,
      },
    });
    if (!proposal) throw new NotFoundException(`Không tìm thấy phương án cắt ${id}`);
    if (proposal.source === CutPlanSource.IMPORT && !opts.imported) {
      throw new ConflictException(
        'Bảng cắt này nhập từ tool - người nhập hoặc Admin xoá ở mục "Nhập bảng cắt"',
      );
    }
    if (proposal.productionOrderId != null || proposal.productionInvoiceId != null) {
      throw new ConflictException(
        'Phương án này đã được dùng cho một lệnh sản xuất - không xoá ở đây được',
      );
    }
    // CS4 19/11: CALCULATING quá hạn ("Nghi treo" - BE dừng giữa lúc giải) xoá được như DRAFT/FAILED. Trước đây từ chối
    // mọi CALCULATING nên thẻ ma nằm mãi khi SKU đã được gom sang lượt khác (Tính lại cũng 409).
    // (30/11/2026) Thẻ mồ côi (CALCULATING mà không nằm trong hàng đợi của tiến trình này) xoá được ngay, không chờ quá hạn.
    const staleCalculating =
      proposal.status === CuttingProposalStatus.CALCULATING && !this.isSolveActive(proposal.id);
    if (proposal.status === CuttingProposalStatus.CALCULATING && !staleCalculating) {
      throw new ConflictException(
        'Đợt này đang tính - bấm "Huỷ lượt tính" trước (hoặc đợi tính xong) rồi mới xoá được',
      );
    }
    if (
      !staleCalculating &&
      proposal.status !== CuttingProposalStatus.DRAFT &&
      proposal.status !== CuttingProposalStatus.FAILED
    ) {
      throw new ConflictException('Đợt này không còn nằm trong danh sách kết quả đã tính');
    }
    await this.prisma.$transaction(async (tx) => {
      // Có điều kiện theo trạng thái đã đọc: lượt vừa tính xong / vừa gắn lệnh trong lúc đó thì không xoá nhầm.
      const { count } = await tx.cuttingProposal.updateMany({
        where: {
          id: bigId,
          status: proposal.status,
          productionOrderId: null,
          productionInvoiceId: null,
        },
        data: { status: CuttingProposalStatus.SUPERSEDED },
      });
      if (count !== 1) {
        throw new ConflictException(
          'Đợt này vừa thay đổi (tính xong hoặc đã được dùng) - tải lại rồi thử lại',
        );
      }
      await tx.cuttingProposalItem.deleteMany({ where: { cuttingProposalId: bigId } });
      // Nghiệp vụ 26/11 câu 4: phương án bị xoá trả đoạn dư đã giữ lúc tính về kho.
      if (this.segmentStock) await this.segmentStock.releaseProposalAllocations(tx, bigId);
    });
    this.invalidateBatchContext();
    await this.resolveDraftReady(bigId);
  }

  /**
   * (30/11/2026) KHSX bấm "Huỷ lượt tính" ở "Kết quả đã tính" cho 1 lượt trước-PI đang CALCULATING. Không có trạng thái
   * CANCELLED (không thêm migration): ghi FAILED + errorMessage "Đã huỷ". Lượt còn CHỜ: gỡ khỏi hàng đợi, khi tới lượt
   * enqueueSolverRun thấy không còn CALCULATING thì bỏ qua. Lượt đang CHẠY: abort -> worker giải bị terminate, nhánh lỗi
   * của runSolverAndSave trả đoạn dư đã giữ. Thẻ mồ côi (không tiến trình nào giữ): chỉ ghi FAILED + trả đoạn dư.
   */
  async cancelBatchSolve(id: string, actorUserId: string): Promise<void> {
    const bigId = parseBigIntId(id);
    const proposal = await this.prisma.cuttingProposal.findUnique({
      where: { id: bigId },
      select: {
        id: true,
        status: true,
        productionOrderId: true,
        productionInvoiceId: true,
        solverOptions: true,
      },
    });
    if (!proposal) throw new NotFoundException(`Không tìm thấy phương án cắt ${id}`);
    if (proposal.productionOrderId != null || proposal.productionInvoiceId != null) {
      throw new ConflictException(
        'Phương án này thuộc một lệnh sản xuất - không huỷ ở màn "Kết quả đã tính" được',
      );
    }
    if (proposal.status !== CuttingProposalStatus.CALCULATING) {
      throw new ConflictException('Lượt này không còn đang tính (đã xong hoặc đã huỷ) - tải lại');
    }
    const { count } = await this.prisma.cuttingProposal.updateMany({
      where: {
        id: bigId,
        status: CuttingProposalStatus.CALCULATING,
        productionOrderId: null,
        productionInvoiceId: null,
      },
      data: {
        status: CuttingProposalStatus.FAILED,
        errorMessage: SOLVE_CANCELLED_MESSAGE,
        completedAt: new Date(),
      },
    });
    if (count !== 1) {
      throw new ConflictException(
        'Lượt này vừa tính xong hoặc vừa được dùng - tải lại rồi thử lại',
      );
    }
    const key = bigId.toString();
    this.queuedSolveIds.delete(key);
    const running = this.runningSolves.get(key);
    if (running) {
      running.abort();
    } else {
      await this.releaseProposalHoldsSafe(bigId);
    }
    this.logger.log(
      `Phương án cắt ${id}: ${actorUserId} huỷ lượt tính (${running ? 'đang chạy' : 'chờ/mồ côi'})`,
    );
    this.publishRealtime('CUTTING_PROPOSAL', bigId, 'FINISHED', actorUserId);
  }

  /** Nháp CHƯA tạo lệnh (kể cả đang tính / tính lỗi) có ít nhất 1 dòng trong `productionInvoiceItemIds`. */
  private async findOpenDraftsInTx(tx: PrismaTx, productionInvoiceItemIds: bigint[]) {
    return tx.cuttingProposal.findMany({
      where: {
        status: {
          in: [
            CuttingProposalStatus.CALCULATING,
            CuttingProposalStatus.DRAFT,
            CuttingProposalStatus.FAILED,
          ],
        },
        productionOrderId: null,
        productionInvoiceId: null,
        items: { some: { productionInvoiceItemId: { in: productionInvoiceItemIds } } },
      },
      select: {
        id: true,
        status: true,
        requestedById: true,
        solverOptions: true,
        source: true,
        items: {
          select: {
            productionInvoiceItemId: true,
            quantity: true,
            productionInvoiceItem: {
              select: {
                quantity: true,
                cancelledAt: true,
                mfgProduct: { select: { factoryCode: true } },
              },
            },
          },
        },
      },
      orderBy: { id: 'asc' },
    });
  }

  /**
   * Huỷ 1 nháp chưa tạo lệnh trong tx của người gọi: SUPERSEDED + thả dòng SKU + trả đoạn nháp cũ (trước 08/12) còn giữ. Có điều
   * kiện: lượt đang tính vừa xong (CALCULATING -> DRAFT) vẫn huỷ; nháp vừa được gắn lệnh thì bỏ qua (trả null).
   * `extraOptions` ghi thêm vào solverOptions (vd lý do KHSX trả lại).
   */
  private async supersedeDraftInTx(
    tx: PrismaTx,
    d: Awaited<ReturnType<CuttingProposalsService['findOpenDraftsInTx']>>[number],
    extraOptions?: Record<string, unknown>,
  ): Promise<CancelledDraft | null> {
    const { count } = await tx.cuttingProposal.updateMany({
      where: {
        id: d.id,
        status: {
          in: [
            CuttingProposalStatus.CALCULATING,
            CuttingProposalStatus.DRAFT,
            CuttingProposalStatus.FAILED,
          ],
        },
        productionOrderId: null,
        productionInvoiceId: null,
      },
      data: {
        status: CuttingProposalStatus.SUPERSEDED,
        ...(extraOptions
          ? {
              solverOptions: {
                ...((d.solverOptions as Record<string, unknown> | null) ?? {}),
                ...extraOptions,
              } as Prisma.InputJsonValue,
            }
          : {}),
      },
    });
    if (count !== 1) return null;
    await tx.cuttingProposalItem.deleteMany({ where: { cuttingProposalId: d.id } });
    // Nháp tính trước 08/12/2026 còn giữ đoạn từ lúc tính - trả về kho.
    if (this.segmentStock) await this.segmentStock.releaseProposalAllocations(tx, d.id);
    return {
      ...(d.source === CutPlanSource.IMPORT ? { imported: true } : {}),
      id: d.id,
      wasCalculating: d.status === CuttingProposalStatus.CALCULATING,
      requestedById: solverOwnerIdOf(d.requestedById, d.solverOptions),
      label: [
        ...new Set(d.items.map((it) => it.productionInvoiceItem.mfgProduct.factoryCode)),
      ].join(' + '),
    };
  }

  /**
   * Tính cắt nháp đợt 5 (Quản lý 07/12/2026 câu 6; 08/12 câu 2 "đã duyệt" là QLSX duyệt): khách huỷ dòng đơn / đổi số bộ thì nháp CHƯA
   * tạo lệnh có dòng đó tự huỷ (kể cả lượt đang tính), thay vì bắt Sales nhờ QLSX xoá trước. Chỉ huỷ nháp không còn dùng được: dòng đã
   * huỷ, hoặc số bộ của dòng lệch phần đã tính (isQuantityStale - nháp làm ít hơn số bộ vẫn giữ khi dòng còn đủ phần đã tính).
   * Lệnh đã tạo nhưng Sếp chưa duyệt: Sales vẫn bị chặn như cũ; lệnh Sếp đã duyệt: Huỷ lệnh theo SKU rồi tạo lệnh mới.
   * Gọi TRONG tx của Sales, SAU khi đã ghi số mới / đánh huỷ dòng và đã khoá cutting-batch-solve:<id> từng dòng. Trả các nháp đã huỷ -
   * Sales gọi afterDraftsCancelled() SAU commit (gỡ hàng đợi, báo người bấm Tính).
   */
  async cancelStaleDraftsForSalesInTx(
    tx: PrismaTx,
    productionInvoiceItemIds: bigint[],
  ): Promise<CancelledDraft[]> {
    if (productionInvoiceItemIds.length === 0) return [];
    const cancelled: CancelledDraft[] = [];
    for (const d of await this.findOpenDraftsInTx(tx, productionInvoiceItemIds)) {
      const partial = partialQuantitiesOf(d.solverOptions);
      const stale = d.items.some(
        (it) =>
          it.productionInvoiceItem.cancelledAt != null ||
          isQuantityStale(
            it.productionInvoiceItem.quantity,
            it.quantity,
            partial.has(it.productionInvoiceItemId.toString()),
          ),
      );
      if (!stale) continue;
      const c = await this.supersedeDraftInTx(tx, d);
      if (c) cancelled.push(c);
    }
    return cancelled;
  }

  /**
   * Luồng mới 08/12/2026 (Quản lý 16:04, câu 2b): phương án QLSX tính bằng MC Tự động chưa có xưởng; KHSX chọn xưởng thì phần mềm
   * TÍNH LẠI đúng tổ hợp đó (cùng SKU, cùng số bộ, cùng chế độ cắt) theo xưởng KHSX chọn - trừ đoạn tồn + cây lẻ của kho Phôi xưởng đó,
   * không để mua dư. Phương án cũ (chưa có xưởng) bị thay. Chỉ phương án đã có xưởng mới tạo lệnh được (ProductionInvoicesService).
   * Lượt mới ghi requestedById = người bấm (KHSX / Admin); QLSX đã tính phương án gốc được ghi ở solverOptions.solverOwnerId
   * (23/12/2026) để các tin "chưa dùng được" / "trả lại" / "tự huỷ" tới đúng QLSX đó (xem solverOwnerIdOf).
   */
  async reworkForWorkshop(
    id: string,
    workshopId: string,
    actorUserId: string,
  ): Promise<CuttingProposalResponseDto> {
    const bigId = parseBigIntId(id);
    const p = await this.prisma.cuttingProposal.findUnique({
      where: { id: bigId },
      select: {
        status: true,
        productionOrderId: true,
        productionInvoiceId: true,
        requestedById: true,
        solverOptions: true,
        items: { select: { productionInvoiceItemId: true, quantity: true, bomRevisionId: true } },
      },
    });
    if (!p) throw new NotFoundException(`Không tìm thấy phương án cắt ${id}`);
    if (p.productionOrderId != null || p.productionInvoiceId != null) {
      throw new ConflictException('Phương án này đã được dùng tạo lệnh');
    }
    if (p.status !== CuttingProposalStatus.DRAFT) {
      throw new ConflictException(
        'Phương án này chưa tính xong hoặc không còn dùng được - tải lại',
      );
    }
    if (draftWorkshopIdOf(p.solverOptions) != null) {
      throw new ConflictException('Phương án này đã tính theo xưởng - tạo lệnh luôn được');
    }
    await this.assertSolverSource(
      parseBigIntId(workshopId),
      () => Promise.resolve(p.items.map((i) => i.bomRevisionId)),
      (name) =>
        `${workshopLabel(name)} đang nhập bảng cắt từ tool - bấm "Trả lại" để thống kê Phôi nhập cho xưởng này`,
    );
    const opts = (p.solverOptions as Record<string, unknown> | null) ?? {};
    const partial = partialQuantitiesOf(opts);
    const pick = <K extends keyof RequestCuttingBatchDto>(k: K) =>
      opts[k] != null ? { [k]: opts[k] as RequestCuttingBatchDto[K] } : {};
    const dto: RequestCuttingBatchDto = {
      productionInvoiceItemIds: p.items.map((i) => i.productionInvoiceItemId.toString()),
      workshopId,
      ...pick('solverMaxWastePctOverride'),
      ...pick('solverAllowCustomLength'),
      ...pick('solverMachine'),
      ...pick('solverOverrideReason'),
      ...pick('solverStockLengthsByMaterial'),
      ...pick('solverTimeLimitSecondsOverride'),
      ...(partial.size > 0
        ? {
            quantities: p.items
              .filter((i) => partial.has(i.productionInvoiceItemId.toString()))
              .map((i) => ({
                productionInvoiceItemId: i.productionInvoiceItemId.toString(),
                quantity: i.quantity,
              })),
          }
        : {}),
    };
    // Phương án cũ không ghi người tính (requestedById null) thì không truyền tham số nội bộ.
    const created = p.requestedById
      ? await this.requestForBatch(dto, actorUserId, { solverOwnerId: p.requestedById })
      : await this.requestForBatch(dto, actorUserId);
    // Phương án chưa có xưởng không dùng tạo lệnh được nữa - thay bằng lượt mới (lượt mới tính hỏng thì KHSX chọn xưởng lại trên
    // lượt cũ không được nữa: tin "chưa dùng được" báo QLSX đã tính phương án gốc, kèm người bấm tính lại - 23/12/2026).
    await this.prisma.$transaction(async (tx) => {
      const old = (
        await this.findOpenDraftsInTx(
          tx,
          p.items.map((i) => i.productionInvoiceItemId),
        )
      ).find((d) => d.id === bigId);
      if (old) await this.supersedeDraftInTx(tx, old, { reworkedAs: created.id });
    });
    await this.resolveDraftReady(bigId);
    this.invalidateBatchContext();
    return created;
  }

  /**
   * Gói 1 (Quản lý 08/12/2026, câu 2a): KHSX thấy phương án QLSX tính chưa ổn (hao cao, sai máy, sai chiều dài cây) thì bấm "Trả lại"
   * kèm lý do: nháp huỷ (SKU về danh sách chờ của QLSX), lý do ghi vào solverOptions.returnReason, QLSX đã tính nhận tin để tính lại.
   */
  async returnBatchSolve(id: string, reason: string, actorUserId: string): Promise<void> {
    const bigId = parseBigIntId(id);
    const why = reason.trim();
    if (!why) throw new BadRequestException('Cần ghi lý do trả lại');
    const cancelled = await this.prisma.$transaction(async (tx) => {
      const p = await tx.cuttingProposal.findUnique({
        where: { id: bigId },
        select: {
          status: true,
          productionOrderId: true,
          productionInvoiceId: true,
          items: { select: { productionInvoiceItemId: true } },
        },
      });
      if (!p) throw new NotFoundException(`Không tìm thấy phương án cắt ${id}`);
      if (p.productionOrderId != null || p.productionInvoiceId != null) {
        throw new ConflictException('Phương án này đã được dùng tạo lệnh - không trả lại được');
      }
      if (p.status === CuttingProposalStatus.CALCULATING) {
        throw new ConflictException('Lượt này đang tính - đợi tính xong rồi mới trả lại được');
      }
      if (p.status !== CuttingProposalStatus.DRAFT && p.status !== CuttingProposalStatus.FAILED) {
        throw new ConflictException('Phương án này không còn chờ tạo lệnh - tải lại');
      }
      const itemIds = p.items.map((i) => i.productionInvoiceItemId);
      const draft = (await this.findOpenDraftsInTx(tx, itemIds)).find((d) => d.id === bigId);
      const c = draft
        ? await this.supersedeDraftInTx(tx, draft, {
            returnReason: why,
            returnedById: actorUserId,
            returnedAt: new Date().toISOString(),
          })
        : null;
      if (!c) throw new ConflictException('Phương án này vừa thay đổi - tải lại rồi thử lại');
      return c;
    });
    this.invalidateBatchContext();
    this.publishRealtime('CUTTING_PROPOSAL', bigId, 'FINISHED', actorUserId);
    await this.resolveDraftReady(bigId);
    await this.emitDraftReturned({ ...cancelled, reason: why, returnedById: actorUserId });
  }

  /** Tin "bị trả lại" cho người đã tính / đã nhập. Best-effort. */
  private async emitDraftReturned(draft: ReturnedImport): Promise<void> {
    if (!draft.requestedById) return;
    const key = draft.id.toString();
    try {
      await this.notifications.emit('CUTTING_DRAFT_RETURNED', {
        entityId: key,
        actorId: draft.returnedById,
        dedupeKey: `CUTTING_DRAFT_RETURNED:${key}`,
        params: {
          label: draft.label,
          proposalId: key,
          requestedById: draft.requestedById,
          reason: draft.reason,
          ...(draft.imported ? { imported: true } : {}),
        },
      });
    } catch (error) {
      this.logger.error(`Không báo được phương án ${key} bị trả lại: ${(error as Error).message}`);
    }
  }

  /** Sau commit: báo người nhập các bảng cắt `releaseForInvoice` vừa gỡ. Phương án ERP tính thì KHSX / QLSX đã có tin từ chối lệnh. */
  async notifyImportsReturned(returned: ReturnedImport[]): Promise<void> {
    for (const draft of returned) {
      this.publishRealtime('CUTTING_PROPOSAL', draft.id, 'FINISHED', draft.returnedById);
      await this.emitDraftReturned(draft);
    }
  }

  /** Đóng tin "phương án chờ tạo lệnh" của KHSX khi nháp đã tạo lệnh / bị trả lại / bị huỷ / bị xoá. Best-effort. */
  private async resolveDraftReady(proposalId: bigint): Promise<void> {
    try {
      await this.notifications.resolve({
        entityType: 'CUTTING_PROPOSAL',
        entityId: proposalId.toString(),
        types: ['CUTTING_DRAFT_READY'],
      });
    } catch (error) {
      this.logger.error(
        `Không đóng được tin chờ tạo lệnh của phương án ${proposalId}: ${(error as Error).message}`,
      );
    }
  }

  /** Sau commit: gỡ lượt đang tính khỏi hàng đợi / dừng bộ giải, báo người bấm Tính. Best-effort - lỗi chỉ ghi log. */
  async afterDraftsCancelled(
    cancelled: CancelledDraft[],
    reason: string,
    actorUserId: string | null,
  ): Promise<void> {
    for (const c of cancelled) {
      const key = c.id.toString();
      if (c.wasCalculating) {
        this.queuedSolveIds.delete(key);
        this.runningSolves.get(key)?.abort();
      }
      this.logger.log(`Phương án cắt ${key}: huỷ nháp - ${reason}`);
      this.publishRealtime('CUTTING_PROPOSAL', c.id, 'FINISHED', actorUserId);
      await this.resolveDraftReady(c.id);
      if (!c.requestedById) continue;
      try {
        await this.notifications.emit('CUTTING_DRAFT_CANCELLED', {
          entityId: key,
          dedupeKey: `CUTTING_DRAFT_CANCELLED:${key}`,
          params: {
            label: c.label,
            proposalId: key,
            requestedById: c.requestedById,
            reason,
            ...(c.imported ? { imported: true } : {}),
          },
        });
      } catch (error) {
        this.logger.error(`Không báo được nháp ${key} bị huỷ: ${(error as Error).message}`);
      }
    }
  }

  /**
   * (30/11/2026) Khởi động lại (Render free tự restart khi tràn RAM/deploy) thì hàng đợi trong bộ nhớ mất hết - mọi phương
   * án còn CALCULATING là mồ côi, trước đây nằm "Đang tính" mãi tới khi quá mốc timeout. Đánh FAILED có lý do + báo người
   * bấm Tính (lượt trước-PI). Chạy nền, lỗi chỉ log - không chặn khởi động. Bỏ qua khi NODE_ENV=test.
   * Giả định BE chạy 1 instance (render.yaml) - nhiều instance dùng chung DB thì instance mới khởi động sẽ đánh FAILED lượt
   * instance khác đang chạy.
   */
  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test') return;
    // 30/11/2026: chỉ máy chủ chính (render.yaml đặt SOLVER_RECOVER_ON_BOOT=true) dọn lượt mồ côi lúc khởi động. BE chạy ở máy dev /
    // script dựng AppModule trỏ vào DB chung mà dọn thì đánh FAILED nhầm lượt Render đang tính thật.
    if ((process.env.SOLVER_RECOVER_ON_BOOT ?? '').trim().toLowerCase() !== 'true') return;
    void this.failInterruptedSolves().catch((error: unknown) => {
      this.logger.error(
        `Không dọn được phương án cắt CALCULATING sau khởi động: ${(error as Error).message}`,
      );
    });
  }

  /** Bước nối tiếp của lượt tính lệnh đã duyệt (bước tạo dòng mua ngoài sắt, nằm trong bộ nhớ nên mất khi khởi động lại) - do
   *  ProductionInvoicesService đăng ký lúc onModuleInit, chạy lại sau khi dọn lượt mồ côi (failInterruptedSolves). */
  private interruptedSolveFollowUp: ((productionInvoiceId: bigint) => Promise<void>) | null = null;

  registerInterruptedSolveFollowUp(fn: (productionInvoiceId: bigint) => Promise<void>): void {
    this.interruptedSolveFollowUp = fn;
  }

  private async failInterruptedSolves(): Promise<void> {
    const orphans = await this.prisma.cuttingProposal.findMany({
      where: { status: CuttingProposalStatus.CALCULATING },
      select: {
        id: true,
        requestedById: true,
        productionOrderId: true,
        productionInvoiceId: true,
        _count: { select: { items: true } },
      },
    });
    if (orphans.length === 0) return;
    const ids = orphans.map((o) => o.id);
    await this.prisma.cuttingProposal.updateMany({
      where: { id: { in: ids }, status: CuttingProposalStatus.CALCULATING },
      data: {
        status: CuttingProposalStatus.FAILED,
        errorMessage: SOLVE_INTERRUPTED_MESSAGE,
        completedAt: new Date(),
      },
    });
    this.logger.warn(
      `Khởi động lại: ${ids.length} phương án cắt CALCULATING -> FAILED (${ids.join(', ')})`,
    );
    const anchoredPiIds = new Set<bigint>();
    for (const o of orphans) {
      await this.releaseProposalHoldsSafe(o.id);
      this.publishRealtime('CUTTING_PROPOSAL', o.id, 'FINISHED', null);
      // Lượt trước-PI: báo người bấm Tính (cùng runSolverAndSave); notifySolveFinished tự nuốt lỗi.
      if (o._count.items > 0 && o.requestedById) {
        await this.notifySolveFinished(o.id, o.requestedById, `lượt tính #${o.id}`);
        continue;
      }
      // Lượt neo lệnh (lệnh đã duyệt): bước tạo dòng mua ngoài sắt nằm trong bộ nhớ nên mất theo - báo Admin + Kế hoạch (04/12/2026).
      const piId = await this.resolveOrphanInvoiceId(o);
      if (piId != null) anchoredPiIds.add(piId);
    }
    for (const piId of anchoredPiIds) {
      const recovery = await this.recoveryOfInvoice(piId);
      if (recovery === 'skip') continue;
      // Lệnh đã xong: không còn gì để Tính lại nên không báo, chỉ chạy bù bước hạ dòng mua.
      if (recovery === 'open') await this.notifySolveInterrupted(piId);
      if (!this.interruptedSolveFollowUp) continue;
      try {
        await this.interruptedSolveFollowUp(piId);
      } catch (error) {
        this.logger.error(
          `Không chạy lại được bước mua ngoài sắt sau khởi động lại (lệnh ${piId}): ${(error as Error).message}`,
        );
      }
    }
  }

  /** Lệnh (PI) của lượt tính neo lệnh sản xuất / lệnh gộp; null khi không tra được. Lỗi chỉ log. */
  private async resolveOrphanInvoiceId(o: {
    id: bigint;
    productionOrderId?: bigint | null;
    productionInvoiceId?: bigint | null;
  }): Promise<bigint | null> {
    if (o.productionInvoiceId != null) return o.productionInvoiceId;
    if (o.productionOrderId == null) return null;
    try {
      const order = await this.prisma.productionOrder.findUnique({
        where: { id: o.productionOrderId },
        select: { productionInvoiceItem: { select: { productionInvoiceId: true } } },
      });
      return order?.productionInvoiceItem?.productionInvoiceId ?? null;
    } catch (error) {
      this.logger.error(
        `Không tra được lệnh của phương án cắt #${o.id} bị ngắt: ${(error as Error).message}`,
      );
      return null;
    }
  }

  /**
   * Việc phải làm cho lệnh của lượt tính bị ngắt: 'open' = còn hiệu lực (báo + chạy bù); 'done' = đã xong mà có SKU huỷ (26/12/2026:
   * chỉ chạy bù, hàm chạy bù chỉ hạ, không sinh dòng); 'skip' = đã huỷ, hoặc đã xong và không SKU nào huỷ. Không đọc được thì coi là
   * còn mở (báo thừa còn hơn bỏ sót).
   */
  private async recoveryOfInvoice(productionInvoiceId: bigint): Promise<'open' | 'done' | 'skip'> {
    try {
      const pi = await this.prisma.productionInvoice.findUnique({
        where: { id: productionInvoiceId },
        select: { status: true },
      });
      if (pi?.status === 'CANCELLED') return 'skip';
      if (pi?.status !== 'DONE') return 'open';
      const cancelled = await this.prisma.productionOrder.count({
        where: {
          productionInvoiceItem: { productionInvoiceId },
          status: ProductionOrderStatus.CANCELLED,
        },
      });
      return cancelled > 0 ? 'done' : 'skip';
    } catch {
      return 'open';
    }
  }

  /** Báo Admin + Kế hoạch: lượt tính cắt sắt của lệnh bị ngắt do khởi động lại. Best-effort (lỗi chỉ log). */
  private async notifySolveInterrupted(productionInvoiceId: bigint): Promise<void> {
    try {
      const pi = await this.prisma.productionInvoice.findUnique({
        where: { id: productionInvoiceId },
        select: { code: true },
      });
      if (!pi) return;
      await this.notifications.emit('CUTTING_SOLVE_INTERRUPTED', {
        entityId: productionInvoiceId.toString(),
        dedupeKey: `CUTTING_SOLVE_INTERRUPTED:${productionInvoiceId}`,
        params: { piCode: pi.code, count: 0 },
      });
    } catch (error) {
      this.logger.error(
        `Không báo được CUTTING_SOLVE_INTERRUPTED (lệnh ${productionInvoiceId}): ${(error as Error).message}`,
      );
    }
  }

  /**
   * Các lượt tính trước-PI CHƯA được dùng để tạo lệnh sản xuất (mới nhất trước) - KHSX xem tiến
   * độ + kết quả ở "Tối ưu cắt sắt". Kèm `invoiceReadiness` cho phương án DRAFT: đủ điều kiện tạo
   * lệnh sản xuất chưa, hoặc vì sao chưa (vô nghiệm / vượt ngưỡng / lỗi thời).
   */
  async getBatchSolves(actorUserId?: string): Promise<CuttingProposalResponseDto[]> {
    const config = await this.prisma.systemConfig.findUniqueOrThrow({
      where: { id: SYSTEM_CONFIG_ID },
      select: { solverMaxWastePercentage: true },
    });
    void actorUserId; // luồng mới 08/12: mọi QLSX / KHSX thấy mọi lượt tính
    // Rà soát 19/12: lượt đang tính + nháp dùng được luôn trả đủ (số dòng tự giới hạn bởi luật 3 nháp / tổ hợp) - trước cắt
    // chung 30 dòng nên nháp cũ / lượt đang chờ biến khỏi màn mà vẫn sống (409 "Đang có lượt tính #id" với id không thấy).
    // Lượt lỗi chỉ để xem nên vẫn giữ 30 lượt mới nhất.
    const baseWhere = { productionOrderId: null, productionInvoiceId: null, items: { some: {} } };
    const [openRows, failedRows] = await Promise.all([
      this.prisma.cuttingProposal.findMany({
        where: {
          ...baseWhere,
          status: { in: [CuttingProposalStatus.CALCULATING, CuttingProposalStatus.DRAFT] },
        },
        include: DETAIL_INCLUDE,
        orderBy: { requestedAt: 'desc' },
      }),
      this.prisma.cuttingProposal.findMany({
        where: { ...baseWhere, status: CuttingProposalStatus.FAILED },
        include: DETAIL_INCLUDE,
        orderBy: { requestedAt: 'desc' },
        take: 30,
      }),
    ]);
    const rows = [...openRows, ...failedRows].sort(
      (x, y) => y.requestedAt.getTime() - x.requestedAt.getTime(),
    );
    // C5 16/11: dòng lệnh + định mức ACTIVE của MỌI phương án DRAFT đọc 1 lần (trước đây 2 câu mỗi phương án).
    const readinessCtx = await this.loadReadinessContext(
      rows.filter((r) => r.status === CuttingProposalStatus.DRAFT).flatMap((r) => r.items),
    );
    const cutSourceOf = await this.loadHintSources();
    const result: CuttingProposalResponseDto[] = [];
    for (const row of rows) {
      const cutSource = cutSourceOf(row);
      const dto = this.toDetailResponseDto(
        row,
        config.solverMaxWastePercentage.toNumber(),
        cutSource,
      );
      // Đang tính: nêu sẵn các loại sắt sẽ giải (đọc từ requestParams đã ghi sớm) - cùng findOne().
      if (dto.displayStatus === 'CALCULATING' && row.requestParams) {
        dto.pendingMaterials = await this.buildPendingMaterials(row.requestParams);
      }
      if (row.status === CuttingProposalStatus.DRAFT) {
        const reason = await this.invoiceReadinessReason(row, null, {
          ...readinessCtx,
          cutSource,
        });
        dto.invoiceReadiness = new CuttingProposalInvoiceReadinessDto({
          ready: reason === null,
          reason,
          warning: reason === null ? this.overThresholdWarning(row) : null,
        });
      }
      result.push(dto);
    }
    return result;
  }

  /** Cảnh báo (KHÔNG chặn) khi phương án có loại sắt cắt được nhưng vượt ngưỡng hao hụt - hiện cho
   *  KHSX lúc tạo lệnh và cho QLSX/Sếp lúc duyệt để họ quyết định (xem invoiceReadinessReason). */
  private overThresholdWarning(proposal: { hasOverThreshold: boolean }): string | null {
    // "cao hơn mức mặc định" (2026-10-24, UX-8): đúng cả đợt thường lẫn đợt đặc cách - đợt đặc cách các dòng của chính
    // phương án đã ghi "Cao hơn mức mặc định", để "vượt ngưỡng" ở đây là hai chỗ nói hai kiểu.
    return proposal.hasOverThreshold
      ? 'Có loại sắt hao hụt cao hơn mức mặc định - vẫn tạo được lệnh, nhưng QLSX/Sếp sẽ thấy cảnh báo này khi duyệt.'
      : null;
  }

  /**
   * Lời khuyên khi có loại sắt không có cách cắt nào, THEO CHẾ ĐỘ ĐANG DÙNG (2026-10-24): trước đây luôn bảo "chọn chế độ
   * Chấp nhận hao hụt cao hơn" kể cả khi KHSX đang ở chính chế độ đó (proposal 191) - lời khuyên vô nghĩa. Đã nới ngưỡng
   * mà vẫn vô nghiệm thì vật cản không còn là ngưỡng nữa: đoạn dài hơn cây, ràng buộc bó MC Tự động, hoặc hết giờ.
   * Trả 2 nửa câu: `head` (vì sao) và `tail` (nên làm gì).
   */
  private noPlanReason(solverOptions: unknown): { head: string; tail: string } {
    const o = (solverOptions ?? {}) as { solverMaxWastePctOverride?: number | null };
    if (o.solverMaxWastePctOverride == null) {
      return {
        head: 'đạt ngưỡng hao hụt hiện tại',
        tail: 'chọn chế độ “Chấp nhận hao hụt cao hơn” (Sếp duyệt riêng) hoặc gộp thêm SKU dùng chung loại sắt, rồi tính lại.',
      };
    }
    // Đơn gấp = chỉ cây đã định (6m), không trần hao hụt (2026-10-24, người dùng: bỏ ô tick "Giữ đúng chiều dài đã định" vì dò
    // chiều dài là việc của chế độ Bình thường) -> KHÔNG khuyên dò chiều dài nữa. Ở chế độ này chỉ còn vô nghiệm khi có đoạn dài
    // hơn cây, MC Tự động không ghép được bó (số lượng nhỏ/lệch), hoặc hết giờ - lý do cụ thể nằm ở từng loại sắt.
    return {
      head: 'dù đã chọn chế độ “Chấp nhận hao hụt cao hơn”',
      tail:
        'xem lý do ở từng loại sắt: đoạn dài hơn cây thì sửa định mức; MC Tự động không ghép được bó thì chọn MC Laser ' +
        'cho đợt này hoặc gộp thêm SKU dùng chung loại sắt; hết giờ thì tính lại.',
    };
  }

  /**
   * Vì sao phương án tính-trước này CHƯA được dùng để tạo/duyệt lệnh sản xuất - null nếu dùng được.
   * `expectedInvoiceId`: null khi kiểm lúc TẠO PI (SKU phải còn "chưa gom"), = id PI khi kiểm lúc
   * Sếp DUYỆT (SKU phải đang nằm đúng trong PI đó).
   *
   * 2 nhóm lý do: (1) kết quả solver không dùng được (vô nghiệm/hết giờ/lỗi) - nhánh (a) của
   * autoApproveBlockReason(), giờ chặn ở cổng "được tạo PI" thay vì im lặng sau khi Sếp đã duyệt (nhánh
   * (c) vượt ngưỡng chỉ còn là CẢNH BÁO, xem overThresholdWarning); (2) LỖI THỜI - SKU/số lượng/định mức đã đổi kể từ lúc tính, số cây không còn đúng.
   */
  private async invoiceReadinessReason(
    proposal: ProposalWorkshopFields & {
      status: CuttingProposalStatus;
      errorMessage: string | null;
      /** thông số cắt KHSX đã chọn cho lượt tính này - để lời khuyên khi vô nghiệm đúng theo chế độ ĐANG dùng */
      solverOptions: unknown;
      source: CutPlanSource;
      hasInfeasibleLine: boolean;
      hasOverThreshold: boolean;
      items: {
        productionInvoiceItemId: bigint;
        mfgProductId: bigint;
        bomRevisionId: bigint;
        quantity: number;
      }[];
    },
    expectedInvoiceId: bigint | null,
    /** Đã tải sẵn cho nhiều phương án (getBatchSolves); bỏ trống thì tự tải cho riêng phương án này. */
    preloaded?: ReadinessContext & { cutSource: CutPlanSource },
  ): Promise<string | null> {
    const redo = recutHintOr(
      preloaded?.cutSource ??
        (await this.hintSource(proposalWorkshopIdOf(proposal), proposal.source)),
      'tính lại',
    );
    if (proposal.status === CuttingProposalStatus.CALCULATING) {
      return 'Phương án đang tính - chờ tính xong.';
    }
    if (proposal.status === CuttingProposalStatus.FAILED) {
      return `Solver lỗi: ${proposal.errorMessage ?? 'không rõ nguyên nhân'} - ${redo}.`;
    }
    if (proposal.status !== CuttingProposalStatus.DRAFT) {
      return `${notDraftMessage(proposal.status, proposal.source)}.`;
    }
    // CHỈ chặn khi có loại sắt KHÔNG có phương án cắt nào (không có số cây để mua). Vượt ngưỡng hao
    // hụt KHÔNG chặn nữa (2026-09-30): KHSX đã tự nâng được ngưỡng mặc định nên chặn ở đây là rào giả
    // - nâng số là qua - mà QLSX/Sếp lại không thấy gì. Kiểm soát thật nằm ở người duyệt: phương án
    // vượt ngưỡng vẫn tạo được lệnh nhưng bị đánh CẢNH BÁO rõ (overThresholdWarning) cho QLSX/Sếp.
    if (proposal.hasInfeasibleLine) {
      const { head, tail } = this.noPlanReason(proposal.solverOptions);
      return `Có loại sắt không có cách cắt nào ${head} - ${tail}`;
    }

    const snapshot = proposal.items;
    const { currentById, activeByProduct } =
      preloaded ?? (await this.loadReadinessContext(snapshot));
    // Tính cắt nháp đợt 4: SKU làm ít hơn số bộ chỉ hỏng khi dòng còn ít hơn phần đã tính. Sau khi tạo lệnh dòng đã tách đúng
    // bằng phần đã tính nên kiểm khớp đúng vẫn đúng.
    const partial = partialQuantitiesOf(proposal.solverOptions);
    for (const snap of snapshot) {
      const cur = currentById.get(snap.productionInvoiceItemId);
      if (!cur) return `Có SKU đã bị xoá kể từ lúc tính - ${redo}.`;
      if ((cur.productionInvoiceId ?? null) !== expectedInvoiceId) {
        return `Có SKU đã được gom vào lệnh sản xuất khác kể từ lúc tính - ${redo}.`;
      }
      const isPartial = partial.has(snap.productionInvoiceItemId.toString());
      if (isQuantityStale(cur.quantity, snap.quantity, isPartial)) {
        return isPartial
          ? `Số lượng của 1 SKU đã giảm còn ${cur.quantity}, ít hơn ${snap.quantity} bộ đã chọn tính - ${redo}.`
          : `Số lượng của 1 SKU đã đổi từ ${snap.quantity} thành ${cur.quantity} kể từ lúc tính - ${redo}.`;
      }
      if (activeByProduct.get(snap.mfgProductId) !== snap.bomRevisionId) {
        return `Định mức của 1 SKU đã đổi kể từ lúc tính - số cây không còn đúng, ${redo}.`;
      }
    }
    return null;
  }

  /** Dòng lệnh hiện tại + bản định mức ACTIVE cho tập ảnh chụp SKU - 2 câu cho bao nhiêu phương án cũng được (C5 16/11). */
  private async loadReadinessContext(
    snapshot: { productionInvoiceItemId: bigint; mfgProductId: bigint }[],
  ): Promise<ReadinessContext> {
    if (snapshot.length === 0) return { currentById: new Map(), activeByProduct: new Map() };
    const [current, revisions] = await Promise.all([
      this.prisma.productionInvoiceItem.findMany({
        where: { id: { in: [...new Set(snapshot.map((i) => i.productionInvoiceItemId))] } },
        select: { id: true, quantity: true, productionInvoiceId: true },
      }),
      this.prisma.bomRevision.findMany({
        where: {
          mfgProductId: { in: [...new Set(snapshot.map((i) => i.mfgProductId))] },
          status: BomRevisionStatus.ACTIVE,
        },
        select: { id: true, mfgProductId: true },
      }),
    ]);
    return {
      currentById: new Map(current.map((c) => [c.id, c])),
      activeByProduct: new Map(revisions.map((r) => [r.mfgProductId, r.id])),
    };
  }

  /**
   * Cổng "được tạo lệnh sản xuất từ phương án này" - gọi bởi ProductionInvoicesService.mergeItems/
   * claimSolo TRƯỚC khi ghi gì. Ném 409 kèm lý do tiếng Việt nếu: phương án đã gắn PI khác, tập SKU
   * KHSX gửi lệch với tập đã tính, kết quả solver không dùng được, hoặc đã lỗi thời. Trả về thông số
   * cắt đã dùng để PI copy sang các cột `ProductionInvoice.solver*`.
   */
  async assertReadyForInvoice(
    cuttingProposalId: string,
    itemIds: bigint[],
  ): Promise<{
    id: bigint;
    solverOptions: Record<string, unknown>;
    usedMachine: SolverMachine | null;
  }> {
    const id = parseBigIntId(cuttingProposalId);
    const proposal = await this.prisma.cuttingProposal.findUnique({
      where: { id },
      include: { items: true, ...PROPOSAL_WORKSHOP_RELATIONS },
    });
    if (!proposal) {
      throw new NotFoundException(`Không tìm thấy phương án cắt ${cuttingProposalId}`);
    }
    if (proposal.items.length === 0) {
      throw new ConflictException(
        proposal.status === CuttingProposalStatus.SUPERSEDED
          ? notDraftMessage(proposal.status, proposal.source)
          : `Phương án ${cuttingProposalId} không phải lượt tính trước - không dùng để tạo lệnh sản xuất được`,
      );
    }
    const redo = recutHintOr(
      await this.hintSource(proposalWorkshopIdOf(proposal), proposal.source),
      'tính lại',
    );
    if (proposal.productionOrderId !== null || proposal.productionInvoiceId !== null) {
      throw new ConflictException(
        `Phương án ${cuttingProposalId} đã được dùng cho 1 lệnh sản xuất - ${redo} để tạo lệnh mới`,
      );
    }
    const snapshotIds = new Set(proposal.items.map((i) => i.productionInvoiceItemId));
    const same = snapshotIds.size === itemIds.length && itemIds.every((i) => snapshotIds.has(i));
    if (!same) {
      throw new ConflictException(
        `Tập SKU không khớp với tập đã tính - phương án chỉ dùng được cho ĐÚNG các SKU đã tính, ${redo} nếu đổi tổ hợp`,
      );
    }
    const reason = await this.invoiceReadinessReason(proposal, null);
    if (reason) {
      throw new ConflictException(`Chưa tạo được lệnh sản xuất từ phương án này: ${reason}`);
    }
    // Máy THỰC SỰ đã dùng: requestParams.machine là body đã resolve (đợt ?? mặc định công ty) lúc gọi solver.
    // PI phải ghi đúng máy này (chứ không chỉ máy KHSX chọn, vốn có thể null = theo mặc định) để "Tính lại"
    // sau khi Admin đổi mặc định công ty không âm thầm đổi máy của đợt đã duyệt.
    const used = (proposal.requestParams as { machine?: unknown } | null)?.machine;
    const usedMachine =
      used === SolverMachine.laser || used === SolverMachine.tu_dong ? used : null;
    return {
      id,
      solverOptions: (proposal.solverOptions ?? {}) as Record<string, unknown>,
      usedMachine,
    };
  }

  /**
   * Hao hụt THẬT (%) và cây đã chọn của từng loại sắt trong 1 phương án đã tính, theo mã vật tư. Dùng làm bằng
   * chứng cho lời xin ngưỡng đặc cách khi PI tạo từ phương án tính-trước (xem ProductionInvoicesService.
   * buildOverrideEvidence): ước tính best-fill chỉ là cận dưới theo 1 cây lý tưởng (SAT-VUONG-50X50: ước 0,55 % nhưng
   * phương án thật 55,83 % vì số lượng nhỏ + dư ≤ max_surplus), không được đưa cho Sếp như thể là số thật.
   * Dòng vô nghiệm (không có phương án) trả wastePct = null.
   */
  async getProposalLineWaste(
    cuttingProposalId: bigint,
  ): Promise<{ materialCode: string; wastePct: number | null; stockLengthMm: number | null }[]> {
    const lines = await this.prisma.cuttingProposalLine.findMany({
      where: { cuttingProposalId },
      select: {
        feasible: true,
        wastePercentage: true,
        bestStockLengthMm: true,
        material: { select: { code: true } },
      },
    });
    return lines.map((l) => ({
      materialCode: l.material.code,
      wastePct: l.feasible && l.wastePercentage !== null ? Number(l.wastePercentage) : null,
      stockLengthMm: l.feasible ? l.bestStockLengthMm : null,
    }));
  }

  /**
   * Tính cắt nháp đợt 4 (Quản lý 07/12/2026): "1 SKU chỉ ở 1 nháp chờ duyệt". Dòng đơn đã tách (làm ít hơn số bộ) thì phần
   * còn lại chỉ được tính / lên lệnh khi phần trước KHÔNG còn nằm ở lệnh chờ duyệt (đã duyệt, bị từ chối trả về, hoặc đã huỷ).
   * `ignoreInvoiceId`: lệnh đang tạo (các dòng vừa chuyển vào) - không tính là "phần khác".
   */
  private async assertNoPendingSiblingPart(
    tx: PrismaTx,
    items: {
      id: bigint;
      salesOrderItemId: bigint | null;
      mfgProduct: { factoryCode: string };
      salesOrder: { orderCode: string } | null;
    }[],
    ignoreInvoiceId: bigint | null = null,
  ): Promise<void> {
    const soiIds = [
      ...new Set(items.flatMap((i) => (i.salesOrderItemId != null ? [i.salesOrderItemId] : []))),
    ];
    if (soiIds.length === 0) return;
    const pending = await tx.productionInvoiceItem.findMany({
      where: {
        salesOrderItemId: { in: soiIds },
        id: { notIn: items.map((i) => i.id) },
        cancelledAt: null,
        productionOrder: { is: null },
        productionInvoiceId:
          ignoreInvoiceId != null ? { not: null, notIn: [ignoreInvoiceId] } : { not: null },
      },
      select: {
        salesOrderItemId: true,
        quantity: true,
        lsxCode: true,
        productionInvoice: { select: { code: true } },
      },
      orderBy: { id: 'asc' },
    });
    if (pending.length === 0) return;
    const first = pending[0];
    const owner = items.find((i) => i.salesOrderItemId === first.salesOrderItemId)!;
    const lenh = first.lsxCode ?? first.productionInvoice?.code ?? 'chưa có số';
    throw new ConflictException(
      `${skuLabel(owner.mfgProduct.factoryCode, owner.salesOrder?.orderCode)}: phần ${first.quantity} bộ trước của dòng đơn này đang ở lệnh ${lenh} chờ duyệt - duyệt (hoặc từ chối) lệnh đó xong mới tính phần còn lại`,
    );
  }

  /**
   * Tính cắt nháp đợt 4: lúc tạo lệnh từ phương án làm ÍT HƠN số bộ, dòng gốc (đã chuyển vào lệnh) giữ đúng số bộ đã tính,
   * phần còn lại thành 1 dòng MỚI chưa gom (cùng dòng đơn, dây/nệm, hạn, mốc kế hoạch) - hiện lại ở danh sách chờ lên lệnh.
   * Chạy trong CÙNG transaction tạo lệnh (gọi từ attachToInvoice). Cách cấp dòng mới giống "Huỷ lệnh theo SKU"
   * (order-cancellation: dòng thay thế mang cùng salesOrderItemId) - mọi chỗ gom theo dòng đơn đã chịu được nhiều dòng.
   */
  private async splitPartialItems(
    tx: PrismaTx,
    cuttingProposalId: bigint,
    invoiceId: bigint,
  ): Promise<void> {
    const proposal = await tx.cuttingProposal.findUnique({
      where: { id: cuttingProposalId },
      select: {
        source: true,
        solverOptions: true,
        items: { select: { productionInvoiceItemId: true, quantity: true } },
      },
    });
    if (!proposal) return;
    const partial = partialQuantitiesOf(proposal.solverOptions);
    const rows = await tx.productionInvoiceItem.findMany({
      where: { id: { in: proposal.items.map((i) => i.productionInvoiceItemId) } },
      include: {
        stages: { select: { stageType: true, deadline: true } },
        mfgProduct: { select: { factoryCode: true } },
        salesOrder: { select: { orderCode: true } },
      },
    });
    await this.assertNoPendingSiblingPart(tx, rows, invoiceId);
    if (partial.size === 0) return;
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const snap of proposal.items) {
      if (!partial.has(snap.productionInvoiceItemId.toString())) continue;
      const row = byId.get(snap.productionInvoiceItemId);
      if (!row) continue;
      const rest = row.quantity - snap.quantity;
      if (rest < 0) {
        throw new ConflictException(
          `${skuLabel(row.mfgProduct.factoryCode, row.salesOrder?.orderCode)}: dòng chỉ còn ${row.quantity} bộ, ít hơn ${snap.quantity} bộ đã tính - ${recutHintOr(
            await this.hintSource(
              row.workshopId ?? draftWorkshopIdOf(proposal.solverOptions),
              proposal.source,
            ),
            'tính lại',
          )}`,
        );
      }
      if (rest === 0) continue;
      // Có điều kiện theo số bộ vừa đọc: Sales sửa số chen giữa thì báo xung đột thay vì tách sai.
      const { count } = await tx.productionInvoiceItem.updateMany({
        where: { id: row.id, quantity: row.quantity, productionInvoiceId: invoiceId },
        data: { quantity: snap.quantity },
      });
      if (count !== 1) {
        throw new ConflictException(
          `${skuLabel(row.mfgProduct.factoryCode, row.salesOrder?.orderCode)}: số bộ của dòng vừa đổi - tải lại rồi thử lại`,
        );
      }
      await tx.productionInvoiceItem.create({
        data: {
          productionInvoiceId: null,
          salesOrderId: row.salesOrderId,
          salesOrderItemId: row.salesOrderItemId,
          mfgProductId: row.mfgProductId,
          productVariantId: row.productVariantId,
          wireMaterialId: row.wireMaterialId,
          cushionMaterialId: row.cushionMaterialId,
          quantity: rest,
          materialDeadline: row.materialDeadline,
          finishedMaterialDeadline: row.finishedMaterialDeadline,
          deliveryDeadline: row.deliveryDeadline,
          stages:
            row.stages.length > 0
              ? {
                  create: row.stages.map((s) => ({ stageType: s.stageType, deadline: s.deadline })),
                }
              : undefined,
        },
      });
    }
  }

  /** Gắn phương án tính-trước vào PI vừa tạo (trong CÙNG transaction tạo PI). updateMany có điều
   *  kiện + so count: 2 request tạo PI cùng lúc từ 1 phương án thì chỉ 1 thắng. */
  async attachToInvoice(tx: PrismaTx, cuttingProposalId: bigint, invoiceId: bigint): Promise<void> {
    const { count } = await tx.cuttingProposal.updateMany({
      where: {
        id: cuttingProposalId,
        productionOrderId: null,
        productionInvoiceId: null,
        status: CuttingProposalStatus.DRAFT,
      },
      data: { productionInvoiceId: invoiceId },
    });
    if (count !== 1) {
      throw new ConflictException(
        'Phương án cắt này vừa được dùng cho lệnh khác, bị xoá hoặc đã được thay - tải lại trang',
      );
    }
    await this.splitPartialItems(tx, cuttingProposalId, invoiceId);
    // Các lượt tính khác (chưa gắn PI) của CÙNG các SKU này thành vô nghĩa - SKU đã nằm trong PI. Đánh
    // SUPERSEDED để không còn hiện ở tab "Kết quả đã tính" với lý do "SKU đã được gom".
    const items = await tx.cuttingProposalItem.findMany({
      where: { cuttingProposalId },
      select: { productionInvoiceItemId: true },
    });
    if (items.length > 0) {
      const siblingWhere = {
        id: { not: cuttingProposalId },
        productionOrderId: null,
        productionInvoiceId: null,
        status: {
          in: [
            CuttingProposalStatus.CALCULATING,
            CuttingProposalStatus.DRAFT,
            CuttingProposalStatus.FAILED,
          ],
        },
        items: {
          some: { productionInvoiceItemId: { in: items.map((i) => i.productionInvoiceItemId) } },
        },
      };
      // Nghiệp vụ 26/11 câu 4: các lượt anh em bị thay trả đoạn dư đã giữ (trước khi phương án được chọn giữ thêm phần thiếu).
      if (this.segmentStock) {
        const siblings = await tx.cuttingProposal.findMany({
          where: siblingWhere,
          select: { id: true },
        });
        for (const sb of siblings) await this.segmentStock.releaseProposalAllocations(tx, sb.id);
      }
      await tx.cuttingProposal.updateMany({
        where: {
          id: { not: cuttingProposalId },
          productionOrderId: null,
          productionInvoiceId: null,
          // CS4 19/11: cả CALCULATING (đang chạy / "nghi treo") - SKU đã vào lệnh thì lượt đó vô nghĩa; bộ giải xong sau
          // chỉ ghi kết quả khi vẫn CALCULATING nên kết quả của nó tự bị bỏ.
          status: {
            in: [
              CuttingProposalStatus.CALCULATING,
              CuttingProposalStatus.DRAFT,
              CuttingProposalStatus.FAILED,
            ],
          },
          items: {
            some: { productionInvoiceItemId: { in: items.map((i) => i.productionInvoiceItemId) } },
          },
        },
        data: { status: CuttingProposalStatus.SUPERSEDED },
      });
    }
    // Nháp tính trước 08/12/2026 còn giữ đoạn từ lúc tính: gắn phần giữ đó sang PI. Tạo lệnh KHÔNG giữ thêm đoạn nào nữa (Quản lý
    // 08/12/2026 câu 1: giữ hết sắt MỘT lần lúc Sếp duyệt) - approve() -> allocateSegmentStockUse giữ phần còn thiếu.
    if (this.segmentStock && isSegmentStockEnabled()) {
      await this.segmentStock.attachProposalHolds(tx, cuttingProposalId, invoiceId);
    }
    // tx do caller giữ, chưa commit: xoá ở đây chỉ làm bản nhớ cũ không sống thêm; TTL ngắn lo phần còn lại.
    this.invalidateBatchContext();
    // Gói 1: KHSX đã tạo lệnh từ phương án này - đóng tin "chờ tạo lệnh" (best-effort; tx lỗi thì tin đóng sớm, không hại).
    await this.resolveDraftReady(cuttingProposalId);
  }

  /** Phương án tính-trước của 1 PI (null với PI theo luồng cũ) - ProductionInvoicesService dùng để
   *  chọn đường duyệt: có phương án -> approve() phương án đó, không có -> chạy solver như cũ. */
  async findPreSolvedForInvoice(
    invoiceId: bigint,
  ): Promise<{ id: bigint; status: CuttingProposalStatus; requestedAt: Date } | null> {
    return this.prisma.cuttingProposal.findFirst({
      where: {
        productionInvoiceId: invoiceId,
        items: { some: {} },
        status: { in: [CuttingProposalStatus.DRAFT, CuttingProposalStatus.APPROVED] },
      },
      orderBy: { requestedAt: 'desc' },
      select: { id: true, status: true, requestedAt: true },
    });
  }

  /** Cổng trước khi Sếp duyệt PI: phương án còn đúng (chưa lỗi thời) và mọi loại sắt đã có Kho -
   *  kiểm TRƯỚC khi ghi APPROVED/tạo PO, thay vì để approve() ném lỗi sau khi item đã APPROVED.
   *  Trả về BOM revision đã chụp của từng SKU để ProductionOrder ghim đúng revision đã tính. */
  async assertReadyForApproval(
    cuttingProposalId: bigint,
    invoiceId: bigint,
  ): Promise<{ revisionByItemId: Map<bigint, bigint> }> {
    const proposal = await this.prisma.cuttingProposal.findUnique({
      where: { id: cuttingProposalId },
      include: { items: true, lines: true, ...PROPOSAL_WORKSHOP_RELATIONS },
    });
    if (!proposal) {
      throw new NotFoundException(`Không tìm thấy phương án cắt ${cuttingProposalId}`);
    }
    const reason = await this.invoiceReadinessReason(proposal, invoiceId);
    if (reason) {
      throw new ConflictException(`Không duyệt được - phương án cắt của lệnh này: ${reason}`);
    }
    await this.assertLinesHaveWarehouse(proposal.lines);
    // Tính cắt nháp câu 4 (Quản lý 07/12/2026): tồn đổi trong lúc chờ duyệt thì CHẶN duyệt. Trước đây thiếu cây lẻ chỉ lộ ra
    // trong approve() SAU khi lệnh đã APPROVED (finalizePreSolvedProposal chỉ báo Admin).
    await this.assertPreSolvedStockStillAvailable(cuttingProposalId, invoiceId);
    return {
      revisionByItemId: new Map(
        proposal.items.map((i) => [i.productionInvoiceItemId, i.bomRevisionId]),
      ),
    };
  }

  /** Mọi loại sắt phương án phải mua đã có Kho chưa (400) - "Tạo lại" kiểm trước khi tạo lệnh, kể cả khi phương án đã cũ (26/12/2026). */
  async assertPlanMaterialsHaveWarehouse(cuttingProposalId: bigint): Promise<void> {
    await this.assertLinesHaveWarehouse(
      await this.prisma.cuttingProposalLine.findMany({ where: { cuttingProposalId } }),
    );
  }

  private async assertLinesHaveWarehouse(
    lines: Pick<CuttingProposalLine, 'feasible' | 'totalBars' | 'materialId'>[],
  ): Promise<void> {
    const buyableMaterialIds = [
      ...new Set(
        lines.filter((l) => l.feasible && (l.totalBars ?? 0) > 0).map((l) => l.materialId),
      ),
    ];
    if (buyableMaterialIds.length === 0) return;
    const materials = await this.prisma.material.findMany({
      where: { id: { in: buyableMaterialIds }, warehouseId: null },
      select: { code: true },
    });
    if (materials.length === 0) return;
    throw new BadRequestException(
      `Vật tư ${materials.map((m) => m.code).join(', ')} chưa được cấu hình Kho - vào Admin > Vật tư để gán Kho trước khi duyệt`,
    );
  }

  /**
   * Phương án tính trước lệch với lệnh sản xuất đã tạo (26/12/2026): SKU tạo lệnh theo định mức / số bộ khác lúc tính. Duyệt là giữ và
   * mua sai số cây. null = khớp. So với LỆNH chứ không với định mức đang dùng: lệnh đã ghim bản nào thì xưởng làm theo bản đó.
   */
  private async preSolvedOrderMismatch(
    snapshot: { productionInvoiceItemId: bigint; bomRevisionId: bigint; quantity: number }[],
    cutSource: CutPlanSource,
  ): Promise<string | null> {
    const orders = await this.prisma.productionOrder.findMany({
      where: {
        productionInvoiceItemId: { in: snapshot.map((i) => i.productionInvoiceItemId) },
        ...NOT_CANCELLED_ORDER,
      },
      select: {
        productionInvoiceItemId: true,
        bomRevisionId: true,
        quantity: true,
        mfgProduct: { select: { factoryCode: true } },
        productionInvoiceItem: { select: { productionInvoice: { select: { code: true } } } },
      },
    });
    const byItem = new Map(snapshot.map((i) => [i.productionInvoiceItemId, i]));
    const changed = orders.filter((o) => {
      const snap = byItem.get(o.productionInvoiceItemId);
      return snap && (snap.bomRevisionId !== o.bomRevisionId || snap.quantity !== o.quantity);
    });
    if (changed.length === 0) return null;
    const piCode = changed[0].productionInvoiceItem.productionInvoice?.code ?? 'Lệnh';
    const skus = changed.map((o) => o.mfgProduct.factoryCode).join(', ');
    return `${piCode}: định mức hoặc số bộ của SKU ${skus} đã đổi sau khi tính phương án cắt - ${recutHint(cutSource)}`;
  }

  /**
   * Tính cắt nháp câu 4 (Quản lý 07/12/2026: "tồn đổi trong lúc chờ duyệt: chặn duyệt, báo tính lại"). CHỈ ĐỌC, không khoá:
   * cây lẻ (chiều dài khác chiều dài mua) và đoạn tồn mà phương án tính trước đã dùng còn đủ ở kho Phôi của xưởng làm lệnh không.
   * Cùng công thức với approve() (barsByStockLength + getAvailableQty; đoạn = đã giữ cho phương án + dư chưa ai giữ). Cây chiều
   * dài mua không chặn - thiếu thì approve() mua thêm. Gọi khi QLSX gửi Sếp (truyền xưởng QLSX chọn) và trước khi Sếp duyệt.
   * Đây chỉ là cổng sớm: approve() vẫn khoá + kiểm lại lúc giữ thật.
   */
  async assertPreSolvedStockStillAvailable(
    cuttingProposalId: bigint,
    invoiceId: bigint,
    workshopId?: bigint | null,
  ): Promise<void> {
    const reason = await this.preSolvedStockShortReason(cuttingProposalId, invoiceId, workshopId);
    if (reason) {
      const next = recutHintOr(
        await this.hintSourceById(cuttingProposalId, workshopId),
        'QLSX tính lại nháp với tồn mới',
      );
      throw new ConflictException(
        `Tồn kho đã thay đổi từ lúc tính cắt nháp - ${reason}. Lệnh chưa gửi Sếp: KHSX bấm "Trả lệnh về" ở Lệnh sản xuất; lệnh đang chờ Sếp: Sếp từ chối. Sau đó ${next}.`,
      );
    }
  }

  /**
   * Lý do tồn nháp không còn đủ ở kho Phôi xưởng HIỆN TẠI của lệnh (null = đủ). Chỉ đọc, không khoá. Dùng cho "Đã kiểm" sau
   * đổi xưởng (23/12/2026): báo ngay thay vì để Giám đốc duyệt mới 409.
   */
  async preSolvedStockShortReasonFor(
    cuttingProposalId: bigint,
    invoiceId: bigint,
  ): Promise<string | null> {
    return this.preSolvedStockShortReason(cuttingProposalId, invoiceId);
  }

  /**
   * Cây lẻ (chiều dài khác chiều dài mua) mà phương án tính trước dùng, gom theo (kho thật, vật tư, chiều dài). Kho = kho Phôi của
   * xưởng làm lệnh (xưởng gia công ngoài -> xưởng cấp), cùng cách approve() giữ chỗ. Vật tư chưa có Kho thì bỏ qua (báo riêng).
   */
  private async preSolvedOddBarNeeds(
    db: PrismaTx | PrismaServiceType,
    proposal: { lines: CuttingProposalLine[] },
    ownWorkshopId: bigint | null,
  ): Promise<
    Array<{
      warehouseId: bigint;
      warehouseCode: string;
      warehouseName: string;
      materialId: bigint;
      materialCode: string;
      lengthMm: number;
      bars: number;
    }>
  > {
    const lines = proposal.lines.filter(
      (l) => l.feasible && l.totalBars != null && l.totalBars > 0,
    );
    if (lines.length === 0) return [];
    const resolver = new WorkshopWarehouseResolver(db);
    const workshopId = await resolver.supplyWorkshopIdOf(ownWorkshopId);
    const patterns = await db.cuttingProposalPattern.findMany({
      where: { lineId: { in: lines.map((l) => l.id) } },
      select: { lineId: true, stockLengthMm: true, barCount: true },
    });
    const materials = await db.material.findMany({
      where: { id: { in: [...new Set(lines.map((l) => l.materialId))] } },
      select: {
        id: true,
        code: true,
        warehouse: { select: { id: true, code: true, kind: true, workshopId: true } },
      },
    });
    const matById = new Map(materials.map((m) => [m.id, m]));
    // (vật tư, chiều dài cây lẻ) -> số cây phương án dùng
    const need = new Map<string, { materialId: bigint; lengthMm: number; bars: number }>();
    for (const line of lines) {
      const purchaseLengthMm = line.bestStockLengthMm ?? 0;
      const byLen = barsByStockLength(
        line,
        patterns.filter((p) => p.lineId === line.id),
      );
      for (const [lengthMm, bars] of byLen) {
        if (lengthMm === purchaseLengthMm || bars <= 0) continue;
        const k = `${line.materialId}:${lengthMm}`;
        const cur = need.get(k) ?? { materialId: line.materialId, lengthMm, bars: 0 };
        cur.bars += bars;
        need.set(k, cur);
      }
    }
    const out: Array<{
      warehouseId: bigint;
      warehouseCode: string;
      warehouseName: string;
      materialId: bigint;
      materialCode: string;
      lengthMm: number;
      bars: number;
    }> = [];
    for (const n of need.values()) {
      const m = matById.get(n.materialId);
      if (!m?.warehouse) continue; // thiếu Kho: assertReadyForApproval / approve() báo riêng
      const wh = await resolver.resolve(m.warehouse, workshopId ?? null);
      out.push({
        warehouseId: wh.id,
        warehouseCode: wh.code,
        warehouseName: `kho ${wh.code}`,
        materialId: n.materialId,
        materialCode: m.code,
        lengthMm: n.lengthMm,
        bars: n.bars,
      });
    }
    if (out.length > 0) {
      const whs = await db.warehouse.findMany({
        where: { id: { in: [...new Set(out.map((o) => o.warehouseId))] } },
        select: { id: true, name: true },
      });
      const nameById = new Map(whs.map((w) => [w.id, w.name]));
      for (const o of out) o.warehouseName = nameById.get(o.warehouseId) || o.warehouseName;
    }
    return out;
  }

  /**
   * Rà soát 18/12 mục 3 (21/12/2026): cổng cây lẻ CÓ KHOÁ, gọi trong CÙNG transaction ghi "Sếp đã duyệt" SKU. Cổng sớm
   * (assertPreSolvedStockStillAvailable) chỉ đọc: 2 lệnh dùng chung 1 cây lẻ được Sếp duyệt cùng lúc thì cả 2 qua, lệnh sau đã
   * APPROVED + có lệnh SX rồi approve() mới 409 (phương án kẹt DRAFT, "Tạo lại" 409 mãi). Ở đây khoá đúng dòng tồn approve() khoá
   * (stock_quant FOR UPDATE, chiều dài tăng dần) và trừ thêm cây lẻ của phương án tính trước KHÁC mà Sếp đã duyệt SKU nhưng
   * approve() chưa giữ chỗ xong (còn DRAFT) - lượt sau thấy phần đó và bị chặn TRƯỚC khi ghi APPROVED.
   */
  async assertPreSolvedOddBarsInTx(
    tx: PrismaTx,
    cuttingProposalId: bigint,
    invoiceId: bigint,
  ): Promise<void> {
    const proposal = await tx.cuttingProposal.findUnique({
      where: { id: cuttingProposalId },
      include: { lines: true },
    });
    if (!proposal) return;
    const ownWorkshopId = await new WorkshopWarehouseResolver(tx).workshopIdOfPi(invoiceId);
    const needs = await this.preSolvedOddBarNeeds(tx, proposal, ownWorkshopId);
    if (needs.length === 0) return;
    const ordered = [...needs].sort((x, y) =>
      x.warehouseId !== y.warehouseId
        ? x.warehouseId < y.warehouseId
          ? -1
          : 1
        : x.materialId !== y.materialId
          ? x.materialId < y.materialId
            ? -1
            : 1
          : x.lengthMm - y.lengthMm,
    );
    // Khoá HẾT rồi mới đọc lệnh khác vừa duyệt (30/12/2026): đọc trước khoá thì lượt đứng chờ khoá vẫn thấy "chưa ai duyệt" và lọt qua.
    const onHandOf = new Map<(typeof ordered)[number], number>();
    for (const n of ordered) {
      const locked = await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
        SELECT "qty" FROM "stock_quant"
        WHERE "warehouseId" = ${n.warehouseId} AND "materialId" = ${n.materialId}
          AND "stockLengthMm" = ${n.lengthMm} AND "spec" = ''
        FOR UPDATE
      `;
      onHandOf.set(n, Math.floor(locked[0]?.qty.toNumber() ?? 0));
    }
    // Phương án tính trước khác: Sếp đã duyệt SKU nhưng còn DRAFT (approve() đang chạy hoặc lỗi chờ Admin) - cây lẻ của nó chưa giữ chỗ.
    const inFlight = await tx.cuttingProposal.findMany({
      where: {
        id: { not: cuttingProposalId },
        status: CuttingProposalStatus.DRAFT,
        productionInvoiceId: { not: null },
        items: {
          some: { productionInvoiceItem: { prodApprovalStatus: ProdApprovalStatus.APPROVED } },
        },
      },
      include: { lines: true },
    });
    const inFlightNeeds: Array<Awaited<ReturnType<typeof this.preSolvedOddBarNeeds>>> = [];
    for (const other of inFlight) {
      const otherWorkshopId = await new WorkshopWarehouseResolver(tx).workshopIdOfPi(
        other.productionInvoiceId,
      );
      inFlightNeeds.push(await this.preSolvedOddBarNeeds(tx, other, otherWorkshopId));
    }
    const shorts: string[] = [];
    for (const n of ordered) {
      const onHand = onHandOf.get(n) ?? 0;
      const available = await this.stockReservationsService.getAvailableQty(
        tx,
        n.warehouseId,
        n.materialId,
        onHand,
        n.lengthMm,
      );
      const pending = inFlightNeeds
        .flat()
        .filter(
          (o) =>
            o.warehouseId === n.warehouseId &&
            o.materialId === n.materialId &&
            o.lengthMm === n.lengthMm,
        )
        .reduce((t, o) => t + o.bars, 0);
      const free = available - pending;
      if (free < n.bars) {
        shorts.push(
          `${n.materialCode} cây lẻ ${n.lengthMm} mm: nháp dùng ${n.bars} cây, ${n.warehouseName} còn ${Math.max(0, free)} cây chưa thuộc lệnh nào${pending > 0 ? ` (${pending} cây vừa được Sếp duyệt cho lệnh khác)` : ''}`,
        );
      }
    }
    if (shorts.length > 0) {
      const next = recutHintOr(
        await this.hintSource(ownWorkshopId, proposal.source),
        'QLSX tính lại nháp với tồn mới',
      );
      throw new ConflictException(
        `Tồn kho đã thay đổi từ lúc tính cắt nháp - ${shorts.join('; ')}. Sếp từ chối lệnh này để ${next}.`,
      );
    }
  }

  /**
   * Cổng ĐOẠN DƯ có khoá (30/12/2026), cặp với `assertPreSolvedOddBarsInTx`: hai lệnh cùng khai một ô đoạn dư được Sếp duyệt cùng lúc thì
   * cổng chỉ đọc cho cả hai qua, lệnh giữ chỗ sau thiếu đoạn mà không ai được báo. Khoá MỌI ô trước (cùng khoá, cùng thứ tự với lúc giữ
   * thật) rồi mới đọc số dư và phần các lệnh Sếp vừa duyệt chưa kịp giữ: đọc trước khoá thì lượt chờ khoá thấy số cũ. Nơi gọi phải chạy cổng này
   * TRƯỚC cổng cây lẻ - approve() cũng khoá ô đoạn trước, tồn sắt sau.
   */
  async assertPreSolvedSegmentsInTx(tx: PrismaTx, cuttingProposalId: bigint): Promise<void> {
    if (!this.segmentStock || !isSegmentStockEnabled()) return;
    const proposal = await tx.cuttingProposal.findUnique({
      where: { id: cuttingProposalId },
      select: { requestParams: true },
    });
    const use = segmentStockUseOf(proposal?.requestParams);
    if (use.length === 0) return;
    const cells = [...use].sort(compareSegmentUse);
    for (const u of cells) {
      await lockBusinessKey(
        tx,
        segmentBucketLockKey(BigInt(u.warehouse_id), BigInt(u.segment_spec_id), u.segment_steps),
      );
    }

    const inFlight = await tx.cuttingProposal.findMany({
      where: {
        id: { not: cuttingProposalId },
        status: CuttingProposalStatus.DRAFT,
        productionInvoiceId: { not: null },
        items: {
          some: { productionInvoiceItem: { prodApprovalStatus: ProdApprovalStatus.APPROVED } },
        },
      },
      select: { id: true, requestParams: true },
    });
    const held = await this.segmentHeldByProposals(tx, [
      cuttingProposalId,
      ...inFlight.map((o) => o.id),
    ]);
    /** Phần phương án còn phải giữ thêm ở từng ô. */
    const missing = (id: bigint, u: SegmentStockUse) =>
      Math.max(0, u.qty - Math.max(0, held.get(segmentCellKey(id, u)) ?? 0));
    const pending = new Map<string, number>();
    for (const other of inFlight) {
      for (const u of segmentStockUseOf(other.requestParams)) {
        const k = segmentCellKey('', u);
        pending.set(k, (pending.get(k) ?? 0) + missing(other.id, u));
      }
    }

    const free = new Map<string, number>();
    for (const warehouseId of new Set(cells.map((u) => u.warehouse_id))) {
      const surplus = await this.segmentStock.readSurplusMany(tx, BigInt(warehouseId), [
        ...new Set(
          cells.filter((u) => u.warehouse_id === warehouseId).map((u) => BigInt(u.segment_spec_id)),
        ),
      ]);
      for (const [k, qty] of surplus) free.set(`|${warehouseId}|${k}`, qty);
    }
    const shorts = cells.flatMap((u) => {
      const k = segmentCellKey('', u);
      const taken = pending.get(k) ?? 0;
      const want = missing(cuttingProposalId, u);
      const left = Math.max(0, (free.get(k) ?? 0) - taken);
      return want > left + 1e-9 ? [{ u, left: u.qty - want + left, taken }] : [];
    });
    if (shorts.length === 0) return;
    const label = await this.segmentCellLabeler(
      tx,
      shorts.map((x) => x.u),
    );
    const next = recutHintOr(
      await this.hintSourceById(cuttingProposalId),
      'QLSX tính lại nháp với tồn mới',
    );
    const detail = shorts.map(
      ({ u, left, taken }) =>
        `đoạn tồn ${label(u)}: nháp dùng ${u.qty}, nay còn ${Math.floor(left)}${taken > 0 ? ` (${Math.ceil(taken)} đoạn vừa được Sếp duyệt cho lệnh khác)` : ''}`,
    );
    throw new ConflictException(
      `Tồn kho đã thay đổi từ lúc tính cắt nháp - ${detail.join('; ')}. Sếp từ chối lệnh này để ${next}.`,
    );
  }

  /** Đoạn dư các phương án đang giữ, theo khoá `segmentCellKey(phương án, ô)`. */
  private async segmentHeldByProposals(
    db: PrismaTx | PrismaServiceType,
    proposalIds: bigint[],
  ): Promise<Map<string, number>> {
    const logs = await db.segmentReservationLog.findMany({
      where: {
        refType: CUTTING_PROPOSAL_SEGMENT_REF,
        refId: { in: proposalIds.map(String) },
        kind: { in: ['SURPLUS_IN', 'RELEASE'] },
      },
      select: {
        kind: true,
        qty: true,
        refId: true,
        reservation: { select: { warehouseId: true, segmentSpecId: true, segmentSteps: true } },
      },
    });
    const out = new Map<string, number>();
    for (const l of logs) {
      const { warehouseId, segmentSpecId, segmentSteps } = l.reservation;
      const k = `${l.refId}|${warehouseId}|${segmentSpecId}|${segmentSteps}`;
      out.set(k, (out.get(k) ?? 0) + (l.kind === 'SURPLUS_IN' ? 1 : -1) * l.qty.toNumber());
    }
    return out;
  }

  /** Nhãn ô đoạn cho câu lỗi. */
  private async segmentCellLabeler(
    db: PrismaTx | PrismaServiceType,
    use: SegmentStockUse[],
  ): Promise<(u: SegmentStockUse) => string> {
    const specs = await db.segmentSpec.findMany({
      where: { id: { in: [...new Set(use.map((u) => BigInt(u.segment_spec_id)))] } },
      select: { id: true, cutLengthMm: true, material: { select: { code: true } } },
    });
    const byId = new Map(specs.map((sp) => [sp.id.toString(), sp]));
    return (u) => {
      const sp = byId.get(u.segment_spec_id);
      return sp
        ? segmentCodeLabel(sp.material.code, sp.cutLengthMm.toNumber(), u.segment_steps)
        : `cỡ đoạn ${u.segment_spec_id}`;
    };
  }

  private async preSolvedStockShortReason(
    cuttingProposalId: bigint,
    invoiceId: bigint,
    workshopIdOverride?: bigint | null,
  ): Promise<string | null> {
    const proposal = await this.prisma.cuttingProposal.findUnique({
      where: { id: cuttingProposalId },
      include: { lines: true },
    });
    if (!proposal) return null;
    const resolver = new WorkshopWarehouseResolver(this.prisma);
    // Phú Tài (14/12/2026): cây lẻ / vật tư giữ cho lệnh xưởng gia công ngoài ở kho xưởng CẤP (Phú An) - kiểm đúng kho đó.
    const ownWorkshopId =
      workshopIdOverride !== undefined
        ? workshopIdOverride
        : await resolver.workshopIdOfPi(invoiceId);
    const shorts: string[] = [];

    // 1. Cây lẻ.
    const needs = await this.preSolvedOddBarNeeds(this.prisma, proposal, ownWorkshopId);
    for (const n of needs) {
      const quant = await this.prisma.stockQuant.findFirst({
        where: {
          warehouseId: n.warehouseId,
          materialId: n.materialId,
          stockLengthMm: n.lengthMm,
          spec: '',
        },
        select: { qty: true },
      });
      const onHand = Math.floor(quant?.qty.toNumber() ?? 0);
      const available = await this.stockReservationsService.getAvailableQty(
        undefined,
        n.warehouseId,
        n.materialId,
        onHand,
        n.lengthMm,
      );
      if (available < n.bars) {
        shorts.push(
          `${n.materialCode} cây lẻ ${n.lengthMm} mm: nháp dùng ${n.bars} cây, ${n.warehouseName} nay còn ${Math.max(0, available)} cây chưa bị giữ`,
        );
      }
    }

    // 2. Đoạn tồn (requestParams.segment_stock_use).
    const use = (proposal.requestParams as { segment_stock_use?: SegmentStockUse[] } | null)
      ?.segment_stock_use;
    if (use && use.length > 0 && this.segmentStock && isSegmentStockEnabled()) {
      // Đoạn tồn nằm ở kho Phôi xưởng CẮT (cả xưởng gia công ngoài) - như allocateSegmentStockUse.
      const phoi =
        ownWorkshopId != null
          ? await resolver.phoiWarehouseOf(ownWorkshopId).catch(() => null)
          : null;
      const heldByCell = await this.segmentHeldByProposals(this.prisma, [cuttingProposalId]);
      const byWarehouse = new Map<string, SegmentStockUse[]>();
      for (const u of use) {
        byWarehouse.set(u.warehouse_id, [...(byWarehouse.get(u.warehouse_id) ?? []), u]);
      }
      const cellLabel = await this.segmentCellLabeler(this.prisma, use);
      // Tên kho / xưởng cho câu lỗi (không in số id): chỉ tra khi thật sự có dòng lệch kho.
      const mismatchIds = phoi
        ? [...byWarehouse.keys()].filter((id) => phoi.id.toString() !== id)
        : [];
      let mismatchNames: Map<string, string> | null = null;
      let ownWorkshopName: string | null = null;
      if (mismatchIds.length > 0) {
        const whs = await this.prisma.warehouse.findMany({
          where: { id: { in: mismatchIds.map((id) => BigInt(id)) } },
          select: { id: true, name: true },
        });
        mismatchNames = new Map(whs.map((w) => [w.id.toString(), w.name]));
        if (ownWorkshopId != null) {
          const ws = await this.prisma.workshop.findUnique({
            where: { id: ownWorkshopId },
            select: { name: true },
          });
          ownWorkshopName = ws?.name ?? null;
        }
      }
      for (const [warehouseId, cells] of byWarehouse) {
        if (phoi && phoi.id.toString() !== warehouseId) {
          shorts.push(
            `nháp dùng đoạn tồn ở ${mismatchNames?.get(warehouseId) ?? 'kho Phôi của xưởng khác'}, lệnh nay làm ở ${ownWorkshopName ?? 'xưởng khác'}`,
          );
          continue;
        }
        const free = await this.segmentStock.readSurplusMany(this.prisma, BigInt(warehouseId), [
          ...new Set(cells.map((c) => BigInt(c.segment_spec_id))),
        ]);
        for (const c of cells) {
          const have =
            Math.max(0, heldByCell.get(segmentCellKey(cuttingProposalId, c)) ?? 0) +
            (free.get(`${c.segment_spec_id}|${c.segment_steps}`) ?? 0);
          if (have + 1e-9 < c.qty) {
            shorts.push(
              `đoạn tồn ${cellLabel(c)}: nháp dùng ${c.qty}, nay còn ${Math.max(0, Math.floor(have))}`,
            );
          }
        }
      }
    }
    return shorts.length > 0 ? shorts.join('; ') : null;
  }

  /** CS1 19/11: mọi dòng của lệnh đã có lệnh sản xuất (Sếp đã duyệt cả lệnh) - không thì 409. */
  private async assertInvoiceFullyApproved(invoiceId: bigint, label: string): Promise<void> {
    const [itemCount, poCount] = await Promise.all([
      this.prisma.productionInvoiceItem.count({ where: { productionInvoiceId: invoiceId } }),
      this.prisma.productionOrder.count({
        where: { productionInvoiceItem: { productionInvoiceId: invoiceId } },
      }),
    ]);
    if (itemCount === 0 || poCount < itemCount) {
      throw new ConflictException(
        `${label}: chỉ tính / duyệt phương án cắt sau khi Sếp duyệt lệnh sản xuất (${poCount}/${itemCount} SKU đã có lệnh)`,
      );
    }
  }

  /** PI bị từ chối/xoá: gỡ phương án tính-trước khỏi PI (đánh SUPERSEDED + productionInvoiceId
   *  null) TRƯỚC khi xoá PI - FK không cho xoá PI đang được phương án trỏ tới. SKU quay về "chưa
   *  gom" nên KHSX phải tính lại (phương án cũ giữ lại làm lịch sử).
   *  `returned` = lệnh bị trả / từ chối: bảng nhập từ tool ghi lại lý do; commit xong đưa kết quả cho `notifyImportsReturned`. */
  async releaseForInvoice(
    tx: PrismaTx,
    invoiceId: bigint,
    returned?: { reason: string; actorUserId: string },
  ): Promise<ReturnedImport[]> {
    const imports = returned ? await this.markImportsReturned(tx, invoiceId, returned) : [];
    // Nghiệp vụ 26/11 câu 4: lệnh không được duyệt / bị xoá -> trả đoạn dư phương án đã giữ (TRƯỚC khi xoá PI: dòng giữ xoá theo PI).
    if (this.segmentStock) {
      const gone = await tx.cuttingProposal.findMany({
        where: {
          productionInvoiceId: invoiceId,
          status: {
            in: [
              CuttingProposalStatus.DRAFT,
              CuttingProposalStatus.CALCULATING,
              CuttingProposalStatus.FAILED,
            ],
          },
        },
        select: { id: true },
      });
      for (const g of gone) await this.segmentStock.releaseProposalAllocations(tx, g.id);
    }
    await tx.cuttingProposal.updateMany({
      where: {
        productionInvoiceId: invoiceId,
        // CS1 19/11: gỡ cả phương án neo cả lệnh (không có dòng ghim SKU) chưa duyệt - trước đây chỉ gỡ phương án tính trước.
        status: {
          in: [
            CuttingProposalStatus.DRAFT,
            CuttingProposalStatus.CALCULATING,
            CuttingProposalStatus.FAILED,
          ],
        },
      },
      data: { status: CuttingProposalStatus.SUPERSEDED, productionInvoiceId: null },
    });
    this.invalidateBatchContext();
    return imports;
  }

  private async markImportsReturned(
    tx: PrismaTx,
    productionInvoiceId: bigint,
    { reason, actorUserId }: { reason: string; actorUserId: string },
  ): Promise<ReturnedImport[]> {
    const drafts = await tx.cuttingProposal.findMany({
      where: {
        productionInvoiceId,
        source: CutPlanSource.IMPORT,
        status: CuttingProposalStatus.DRAFT,
      },
      select: {
        id: true,
        requestedById: true,
        solverOptions: true,
        items: {
          select: {
            productionInvoiceItem: { select: { mfgProduct: { select: { factoryCode: true } } } },
          },
        },
      },
    });
    for (const d of drafts) {
      await tx.cuttingProposal.update({
        where: { id: d.id },
        data: {
          solverOptions: {
            ...((d.solverOptions as Record<string, unknown> | null) ?? {}),
            returnReason: reason,
            returnedById: actorUserId,
            returnedAt: new Date().toISOString(),
          } as Prisma.InputJsonValue,
        },
      });
    }
    return drafts.map((d) => ({
      id: d.id,
      requestedById: d.requestedById,
      label: [
        ...new Set(d.items.map((it) => it.productionInvoiceItem.mfgProduct.factoryCode)),
      ].join(' + '),
      imported: true,
      reason,
      returnedById: actorUserId,
    }));
  }

  /** Báo đích danh người bấm Tính khi lượt tính trước-PI xong: dùng được -> CUTTING_SOLVE_DONE,
   *  chưa dùng được (vô nghiệm/vượt ngưỡng/solver lỗi) -> CUTTING_SOLVE_FAILED kèm lý do. Best-
   *  effort: lỗi thông báo không được làm hỏng kết quả đã lưu. */
  private async notifySolveFinished(
    proposalId: bigint,
    requestedById: string | undefined,
    label: string,
  ): Promise<void> {
    if (!requestedById) return;
    try {
      const proposal = await this.prisma.cuttingProposal.findUniqueOrThrow({
        where: { id: proposalId },
        include: { items: true, ...PROPOSAL_WORKSHOP_RELATIONS },
      });
      const reason = await this.invoiceReadinessReason(proposal, null);
      // Nhãn "—" = lúc chưa dựng được lượt tính (lỗi ngay ở buildJob): dùng mã SKU của lượt, không thì "lượt tính #id".
      let shownLabel = label;
      if (!isUsableSolveLabel(label)) {
        const products =
          proposal.items.length > 0
            ? await this.prisma.mfgProduct.findMany({
                where: { id: { in: [...new Set(proposal.items.map((i) => i.mfgProductId))] } },
                select: { factoryCode: true },
              })
            : [];
        shownLabel = fallbackSolveLabel(
          proposalId,
          products.map((p) => p.factoryCode),
        );
      }
      const params = { label: shownLabel, proposalId: proposalId.toString(), requestedById };
      if (reason === null) {
        const bars = proposal.totalBarsAll;
        const pct = proposal.wastePercentage ? Number(proposal.wastePercentage) : null;
        const summary = `Tổng ${bars ?? '?'} cây${pct != null ? `, hao hụt ${pct}%` : ''}${
          proposal.hasOverThreshold ? ' (có loại sắt vượt ngưỡng hao hụt)' : ''
        }`;
        await this.notifications.emit('CUTTING_SOLVE_DONE', {
          entityId: proposalId.toString(),
          dedupeKey: `CUTTING_SOLVE_DONE:${proposalId}`,
          params: { ...params, summary },
        });
        // Gói 1 (08/12/2026): KHSX tạo lệnh từ phương án QLSX tính - báo mọi KHSX; tự đóng khi tạo lệnh / trả lại / huỷ nháp.
        await this.notifications.emit('CUTTING_DRAFT_READY', {
          entityId: proposalId.toString(),
          dedupeKey: `CUTTING_DRAFT_READY:${proposalId}`,
          params: { ...params, summary },
        });
      } else {
        // Chi tiết kỹ thuật chỉ ghi log; thông báo dùng câu tiếng Việt cho người dùng.
        this.logger.warn(
          `Lượt tính ${proposalId} chưa dùng được (${proposal.status}): ${proposal.errorMessage ?? reason}`,
        );
        // 23/12/2026: lượt "tính lại theo xưởng" báo QLSX đã tính phương án gốc, kèm người bấm tính lại.
        const owner = solverOwnerIdOf(requestedById, proposal.solverOptions) ?? requestedById;
        await this.notifications.emit('CUTTING_SOLVE_FAILED', {
          entityId: proposalId.toString(),
          dedupeKey: `CUTTING_SOLVE_FAILED:${proposalId}`,
          params: {
            ...params,
            requestedById: owner,
            ...(owner !== requestedById ? { alsoNotifyIds: [requestedById] } : {}),
            reason: userFacingSolveFailure(proposal.status, reason, proposal.errorMessage),
          },
        });
      }
    } catch (error) {
      this.logger.error(
        `Failed to notify solve result for proposal ${proposalId}: ${(error as Error).message}`,
      );
    }
  }

  private async toPageDto(
    page: Paginated<CuttingProposalRow>,
  ): Promise<Paginated<CuttingProposalResponseDto>> {
    const cutSourceOf = await this.loadHintSources();
    return { data: page.data.map((p) => this.toResponseDto(p, cutSourceOf(p))), meta: page.meta };
  }

  /** List toàn hệ thống (không lọc theo PO) - dùng cho màn Admin "Quản lý cắt sắt". */
  async findAll(query: PaginationQueryDto): Promise<Paginated<CuttingProposalResponseDto>> {
    const result = await paginate(
      {
        findMany: (args) =>
          this.prisma.cuttingProposal.findMany({ ...args, include: LIST_INCLUDE }),
        count: (args) => this.prisma.cuttingProposal.count(args),
      },
      query,
      undefined,
      { requestedAt: 'desc' as const },
    );
    return this.toPageDto(result);
  }

  async findAllForOrder(
    productionOrderId: string,
    query: PaginationQueryDto,
  ): Promise<Paginated<CuttingProposalResponseDto>> {
    const bigId = parseBigIntId(productionOrderId);
    const result = await paginate(
      {
        findMany: (args) =>
          this.prisma.cuttingProposal.findMany({ ...args, include: LIST_INCLUDE }),
        count: (args) => this.prisma.cuttingProposal.count(args),
      },
      query,
      { productionOrderId: bigId },
      { requestedAt: 'desc' as const },
    );
    return this.toPageDto(result);
  }

  /**
   * Mọi phương án cắt (mọi trạng thái) phủ 1 PI - gồm CẢ phương án neo thẳng vào PI (đợt gộp,
   * productionInvoiceId) LẪN phương án neo vào từng PO thành viên (SKU cắt riêng, đường mặc
   * định) - cùng logic OR đã dùng ở SteelIssuesService.assertMaterialInApprovedProposal (BE).
   * Dùng cho FE tra đúng pattern đã duyệt khi Phôi báo cắt xong (steel-issues-api.ts), từ khi
   * SteelIssue gộp theo cả PI thay vì theo 1 PO (changelog 2026-08-18-xuat-sat-po-pi-vat-tu.md).
   */
  async findAllForInvoice(
    productionInvoiceId: string,
    query: PaginationQueryDto,
  ): Promise<Paginated<CuttingProposalResponseDto>> {
    const bigId = parseBigIntId(productionInvoiceId);
    const orders = await this.prisma.productionOrder.findMany({
      where: { productionInvoiceItem: { productionInvoiceId: bigId } },
      select: { id: true },
    });
    const poIds = orders.map((o) => o.id);
    const result = await paginate(
      {
        findMany: (args) =>
          this.prisma.cuttingProposal.findMany({ ...args, include: LIST_INCLUDE }),
        count: (args) => this.prisma.cuttingProposal.count(args),
      },
      query,
      {
        OR: [
          { productionInvoiceId: bigId },
          ...(poIds.length > 0 ? [{ productionOrderId: { in: poIds } }] : []),
        ],
      },
      { requestedAt: 'desc' as const },
    );
    return this.toPageDto(result);
  }

  async findOne(id: string): Promise<CuttingProposalResponseDto> {
    const bigId = parseBigIntId(id);
    const proposal = await this.prisma.cuttingProposal.findUnique({
      where: { id: bigId },
      include: DETAIL_INCLUDE,
    });
    if (!proposal) {
      throw new NotFoundException(`Không tìm thấy phương án cắt ${id}`);
    }
    // Ngưỡng hao hụt THƯỜNG của hệ thống - cần để chỉ ra dòng nào chỉ đạt được nhờ ngưỡng đặc cách
    // của đợt (xem usedWasteOverride). KHÔNG đọc được từ chính dòng: `maxWastePctThreshold` lưu
    // ngưỡng ĐÃ NÂNG mà solver nhận, không phải ngưỡng thường.
    const config = await this.prisma.systemConfig.findUniqueOrThrow({
      where: { id: SYSTEM_CONFIG_ID },
      select: { solverMaxWastePercentage: true, solverMachineByWorkshop: true },
    });
    const dto = this.toDetailResponseDto(
      proposal,
      config.solverMaxWastePercentage.toNumber(),
      await this.hintSource(proposalWorkshopIdOf(proposal), proposal.source),
    );
    // Chia cây theo loại máy (13/11/2026) - chỉ đường chi tiết này; lỗi thì bỏ qua, KHÔNG hỏng
    // findOne.
    this.attachMachineClassification(dto, await this.classifyProposalMachines(proposal, config));
    // `lines` chỉ có khi solver đã trả lời (saveSuccess ghi cutting_proposal_lines) - trong lúc
    // CALCULATING, dựng danh sách "sẽ giải những loại nào" từ requestParams đã ghi sớm (xem
    // runSolverAndSave) thay vì để FE thấy màn trắng trơn (phản hồi UI/UX 2026-09-22).
    if (dto.displayStatus === 'CALCULATING' && proposal.requestParams) {
      dto.pendingMaterials = await this.buildPendingMaterials(proposal.requestParams);
    }
    return dto;
  }

  /**
   * Gắn kết quả phân loại máy vào response chi tiết (null = không tính được, xem
   * classifyProposalMachines).
   */
  private attachMachineClassification(
    dto: CuttingProposalResponseDto,
    result: {
      context: NonNullable<CuttingProposalResponseDto['machineContext']>;
      groupsByPatternId: Map<string, PatternMachineGroup[]>;
    } | null,
  ): void {
    if (!result) {
      dto.machineContext = null;
      for (const line of dto.lines ?? []) {
        for (const p of line.patterns) p.machineGroups = null;
      }
      return;
    }
    dto.machineContext = result.context;
    for (const line of dto.lines ?? []) {
      for (const p of line.patterns) {
        p.machineGroups = result.groupsByPatternId.get(p.id) ?? null;
      }
    }
  }

  /**
   * Phân loại máy cho từng kiểu cắt của phương án (13/11/2026, quy tắc chia sắt cho máy cắt mục 2):
   * đoạn nào phải DẬP (định mức mảnh) → gom vào ít cây nhất → cây đó cắt laze. Chỉ chạy ở
   * findOne (KHÔNG ở getBatchSolves). Nguồn định mức + số bộ giống buildOrderJob/buildInvoiceJob/
   * buildBatchJob; xưởng: xem proposalWorkshopIdOf.
   * Mọi lỗi → logger.warn rồi trả null (response không có 2 trường này), KHÔNG làm hỏng findOne.
   */
  private async classifyProposalMachines(
    proposal: CuttingProposalDetail,
    config: Pick<SystemConfig, 'solverMachineByWorkshop'>,
  ): Promise<{
    context: { workshopId: string | null; workshopName: string | null; laserAllowed: boolean };
    groupsByPatternId: Map<string, PatternMachineGroup[]>;
  } | null> {
    try {
      // 1) Nguồn định mức + số bộ (hàm dùng chung với bảng chia máy cắt), và xưởng.
      const proposalKey = proposal.id.toString();
      const entriesByKey = await resolveProposalBomEntries(this.prisma, [
        {
          id: proposal.id,
          productionInvoiceId: proposal.productionInvoiceId,
          productionOrder: proposal.productionOrder,
          items: proposal.items,
        },
      ]);
      const workshop = await this.loadWorkshopInfo(proposalWorkshopIdOf(proposal));
      const lockedMachine = workshop
        ? (parseMachineByWorkshop(config.solverMachineByWorkshop)[workshop.code] ?? null)
        : null;
      const context = {
        workshopId: workshop?.id ?? null,
        workshopName: workshop?.name ?? null,
        // Bảng nhập: file ghi máy nào thì đúng máy đó, kể cả xưởng không có laze (lúc nhập đã nhắc).
        laserAllowed: proposal.source === CutPlanSource.IMPORT || lockedMachine !== 'tu_dong',
      };

      // 2) Nhu cầu đoạn DẬP theo (loại sắt, chiều dài) = số mảnh/bộ × số đoạn/mảnh × số bộ.
      // Gộp truy vấn theo mọi định mức của phương án (2 truy vấn, không N+1).
      const withPatterns = proposal.lines.some((l) => l.feasible && l.patterns.length > 0);
      const processInfo = await loadSegmentProcessInfo(
        this.prisma,
        new Map([[proposalKey, withPatterns ? (entriesByKey.get(proposalKey) ?? []) : []]]),
      );
      const punchedByMaterial =
        processInfo.get(proposalKey)?.punchedByMaterial ??
        new Map<string, Map<string, { cutLengthMm: number; count: number }>>();

      // 3) Phân loại từng dòng khả thi có kiểu cắt.
      const groupsByPatternId = new Map<string, PatternMachineGroup[]>();
      for (const line of proposal.lines) {
        if (!line.feasible || line.patterns.length === 0) continue;
        const demand = [...(punchedByMaterial.get(line.materialId.toString())?.values() ?? [])];
        const classified = classifyPatternMachines({
          patterns: line.patterns.map((p) => ({
            key: p.id.toString(),
            barCount: p.barCount,
            segments: p.segments.map((s) => ({
              cutLengthMm: Number(s.segmentSpec.cutLengthMm),
              countPerBar: s.countPerBar,
            })),
          })),
          punchedDemand: demand,
        });
        for (const pattern of line.patterns) {
          const key = pattern.id.toString();
          groupsByPatternId.set(
            key,
            resolvePatternGroups(proposal.source, line, pattern.bundles, classified.get(key) ?? []),
          );
        }
      }
      return { context, groupsByPatternId };
    } catch (err) {
      this.logger.warn(
        `Không phân loại được máy cho phương án cắt ${proposal.id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
  }

  private async buildPendingMaterials(
    requestParams: Prisma.JsonValue,
  ): Promise<CuttingProposalPendingMaterialResponseDto[]> {
    const bom = (requestParams as { bom?: Array<{ material: string }> } | null)?.bom ?? [];
    const materialIds = [...new Set(bom.map((row) => BigInt(row.material)))];
    if (materialIds.length === 0) return [];
    const materials = await this.prisma.material.findMany({
      where: { id: { in: materialIds } },
      select: { id: true, code: true, name: true },
    });
    return materials
      .map(
        (m) =>
          new CuttingProposalPendingMaterialResponseDto({
            materialId: m.id.toString(),
            materialCode: m.code,
            materialName: m.name,
          }),
      )
      .sort((a, b) => a.materialCode.localeCompare(b.materialCode));
  }

  /**
   * Gợi ý gộp đợt cắt cho KHSX - CHỈ ĐỌC, không gọi solver, không ghi gì.
   *
   * Trả về từng LOẠI SẮT đang vượt ngưỡng hao hụt, kèm bậc thang "gộp thêm đơn thì xuống bao
   * nhiêu". Tính bằng quy hoạch động (best-fill.util.ts, ~0,2ms/lần) chứ không gọi solver -
   * chấm vài trăm tổ hợp vẫn dưới 100ms.
   *
   * Ứng viên là ProductionInvoiceItem CHƯA được Sếp duyệt. Lý do (chốt với Sếp 2026-08-12): duyệt
   * xong là ProductionOrder ra đời và solver tự chạy riêng cho đơn đó (xem
   * ProductionInvoicesService.approveItem) - gộp phải xong TRƯỚC thời điểm ấy mới có tác dụng.
   *
   * Lọc 1 CHIỀU: chỉ loại sắt vượt ngưỡng mới hiện ra, nhưng đơn được gộp VÀO thì không lọc -
   * chính đơn đang đạt ngưỡng mới là nguồn cỡ đoạn cứu đơn đang vượt. Lọc cả 2 đầu là tính năng
   * chết ngay vì không còn gì để gộp.
   */
  async getBatchSuggestions(
    chosenStockLengths?: StockLengthsByMaterial | null,
    chosenMachine?: SolverMachine | 'laser_tu_dong' | null,
    actorUserId?: string,
  ): Promise<CuttingBatchSuggestionDto[]> {
    const ctx = await this.scopedBatchContext(actorUserId);
    if (ctx === null) return [];
    const { byMaterial, materials, config } = ctx;
    const defaultStockLengths = config.solverStockLengths as number[];
    // Tề đầu/lưỡi theo MÁY KHSX đang chọn (2026-10-23) - mặc định máy của công ty.
    const { trimStart: trimMm, bladeWidth: kerfMm } = this.resolveMachineParams(
      config,
      chosenMachine,
    );

    const suggestions: CuttingBatchSuggestionDto[] = [];
    for (const material of materials) {
      const entries = byMaterial.get(material.id);
      if (!entries) continue;
      // Chiều dài KHSX đang chọn cho ĐÚNG quy cách này. Không chỉ đổi con số: nó đổi cả việc
      // loại sắt này CÓ vượt ngưỡng hay không, tức đổi luôn danh sách gợi ý hiện ra.
      const stockLengths = this.resolveStockLengths(
        material.id,
        chosenStockLengths,
        defaultStockLengths,
      );
      // Ngưỡng CHUNG do KHSX quyết (SystemConfig.solverMaxWastePercentage) - từ 2026-09-30 Sắt KHÔNG
      // còn ngưỡng riêng theo vật tư (Material.maxCuttingWastePercentage đã bỏ khỏi luồng cắt).
      const thresholdPct = config.solverMaxWastePercentage.toNumber();

      // Xếp theo hạn gần nhất trước; KHÔNG có hạn thì xuống cuối (không được để dữ liệu thiếu
      // đẩy 1 đơn lên làm mốc neo "gấp nhất").
      const sorted = [...entries].sort((a, b) => {
        const da = frameDeadlineOf(a.item);
        const db = frameDeadlineOf(b.item);
        if (da === null && db === null) return 0;
        if (da === null) return 1;
        if (db === null) return -1;
        return da.getTime() - db.getTime();
      });

      // Mốc neo = đơn GẤP NHẤT trong số các đơn TỰ NÓ đã vượt ngưỡng. Không lấy đơn gấp nhất nói
      // chung: đơn gấp nhất có thể đang đạt ngưỡng trong khi 1 đơn khác cùng loại sắt thì vượt -
      // lấy nhầm sẽ bỏ sót đúng vấn đề cần giải.
      const anchorIndex = sorted.findIndex(
        (e) =>
          (bestWasteAcrossStockLengths([...e.demand.keys()], stockLengths, trimMm, kerfMm)
            ?.minWastePct ?? Number.POSITIVE_INFINITY) > thresholdPct,
      );
      if (anchorIndex === -1) continue; // mọi đơn của loại sắt này đều đã đạt -> không hiện

      const anchor = sorted[anchorIndex];
      const members = [anchor, ...sorted.filter((_, idx) => idx !== anchorIndex)];

      const levels: CuttingBatchLevelDto[] = [];
      for (let n = 1; n <= members.length; n++) {
        const slice = members.slice(0, n);
        const level = this.buildBatchLevel(slice, stockLengths, trimMm, kerfMm, thresholdPct);
        if (level === null) continue;
        levels.push(level);
        // Dừng ngay khi đạt ngưỡng - gộp thêm chỉ tăng chi phí cắt sớm mà không cần thiết.
        if (level.meetsThreshold) break;
      }
      if (levels.length === 0) continue;

      suggestions.push(
        new CuttingBatchSuggestionDto({
          materialId: material.id.toString(),
          materialCode: material.code,
          materialName: material.name,
          thresholdPct,
          outcome: levels[levels.length - 1].meetsThreshold
            ? CuttingBatchOutcome.FIXED_BY_MERGE
            : CuttingBatchOutcome.UNFIXABLE_BY_MERGE,
          anchor: this.toBatchOrderDto(anchor.item),
          orders: members.map((m) => this.toBatchOrderDto(m.item)),
          levels,
        }),
      );
    }

    // Vấn đề gấp nhất lên đầu; loại "gộp không cứu được" xuống cuối vì không phải việc KHSX làm
    // ngay được (phải sửa thiết kế hoặc ngưỡng).
    return suggestions.sort((a, b) => {
      if (a.outcome !== b.outcome) {
        return a.outcome === CuttingBatchOutcome.FIXED_BY_MERGE ? -1 : 1;
      }
      const da = a.anchor.deadline;
      const db = b.anchor.deadline;
      if (da === null && db === null) return 0;
      if (da === null) return 1;
      if (db === null) return -1;
      return da.getTime() - db.getTime();
    });
  }

  /**
   * Khối "Đợt đang chọn" (2026-10-24): với ĐÚNG tổ hợp KHSX đang tick, từng loại sắt cắt chung ở cây chuẩn ra sao (bộ giải thật) và -
   * loại nào vượt ngưỡng - 3 cách xử lý: (1) gộp thêm đơn dùng chung loại sắt (ít hao hụt nhất, trong luật gộp: mốc cần sắt cả đợt cách
   * nhau ≤ solverMergeWindowDays, tổng ≤ solverMergeMaxSkus SKU), (2) không gộp - chế độ Bình thường tự đặt cây riêng, (3) đơn gấp -
   * vẫn mua cây chuẩn, không trần hao hụt. CHỈ ĐỌC. Ngân sách FIX_OPTIONS_BUDGET_MS; quá thì phần chưa tính để null + incomplete.
   *
   * Gợi ý gộp: đơn ứng viên (cùng loại sắt, chưa chọn) xếp theo mốc cần sắt GẦN đợt nhất (chưa có mốc xuống cuối), thêm dần từng đơn
   * miễn còn hợp luật, mỗi bậc giải thật; chọn bậc hao hụt thấp nhất trong các bậc đạt ngưỡng (hoà -> ít đơn hơn); không bậc nào đạt
   * thì trả bậc thấp nhất kèm meetsThreshold=false.
   */
  async getBatchFixOptions(
    dto: PreviewCuttingBatchDto,
    actorUserId?: string,
  ): Promise<CuttingBatchFixOptionsDto> {
    const started = Date.now();
    // Phần ngân sách còn lại: MỖI lần gọi solver bị cắt theo số này (bài đang chạy cũng không được chờ quá ngân sách cả lượt).
    const remainingMs = () => FIX_OPTIONS_BUDGET_MS - (Date.now() - started);
    const overBudget = () => remainingMs() < EXACT_CHECK_MIN_CALL_MS;
    // (30/11/2026) Bộ giải đang bận lượt tính chính thức (có khi vài phút): lượt chỉ-đọc gọi vào sẽ chờ hết ngân sách rồi vẫn trống -
    // màn hình treo "Đang tìm cách xử lý…" cả phút. Bận thì chỉ dùng kết quả đã nhớ, trả ngay, báo solverBusy. Đã bận 1 lần trong
    // lượt này thì giữ nguyên (không lúc tính lúc không).
    let solverBusy = false;
    const busyNow = () => (solverBusy ||= this.solverClient.isBusyWithMainSolve());
    const ctx = await this.scopedBatchContext(actorUserId);
    const config =
      ctx?.config ??
      (await this.prisma.systemConfig.findUniqueOrThrow({ where: { id: SYSTEM_CONFIG_ID } }));
    const windowDays = config.solverMergeWindowDays;
    const maxSkus = config.solverMergeMaxSkus;
    const selectedIds = new Set(dto.productionInvoiceItemIds);
    const selected = (ctx?.items ?? []).filter((i) => selectedIds.has(i.id.toString()));
    const label = (i: (typeof selected)[number]) =>
      skuLabel(i.mfgProduct.factoryCode, i.salesOrder?.orderCode);
    const ruleOf = (list: typeof selected) =>
      checkMergeRules(
        list.map((i) => ({
          materialDeadline: i.materialDeadline,
          stages: i.stages,
          label: label(i),
          groupKey: mergeGroupKeyOf(i),
        })),
        { windowDays, maxSkus },
      );
    const rule = ruleOf(selected);
    const empty = new CuttingBatchFixOptionsDto({
      windowDays,
      maxSkus,
      count: rule.count,
      spanDays: rule.spanDays,
      ruleOk: rule.ok,
      ruleReason: rule.reason,
      materials: [],
      addAllItemIds: null,
      addAllReason: null,
      incomplete: false,
      solverBusy: false,
    });
    if (!ctx || selected.length === 0) return empty;

    const { byMaterial, materials } = ctx;
    const materialById = new Map(materials.map((m) => [m.id, m]));
    const defaultStockLengths = config.solverStockLengths as number[];
    const machineParams = this.resolveMachineParams(config, dto.solverMachine);
    const { trimStart: trimMm, bladeWidth: kerfMm } = machineParams;
    const thresholdPct = config.solverMaxWastePercentage.toNumber();
    const sumDemand = (entries: { demand: Map<number, number> }[]) => {
      const out = new Map<number, number>();
      for (const e of entries)
        for (const [len, q] of e.demand) out.set(len, (out.get(len) ?? 0) + q);
      return new Map([...out.entries()].sort((a, b) => a[0] - b[0]));
    };
    const exact = async (
      materialId: bigint,
      demand: Map<number, number>,
      stockLengths: number[],
    ) => {
      const machineBody = this.estimateMachineBody(
        config,
        machineParams,
        materialById.get(materialId),
      );
      const key = this.exactCheckKey(
        materialId,
        demand,
        stockLengths,
        thresholdPct,
        config.solverMaxSurplus,
        trimMm,
        kerfMm,
        machineBody,
      );
      const known = (await this.lookupExactChecks([key])).get(key);
      if (known) return known;
      if (busyNow() || overBudget() || demand.size > EXACT_CHECK_DEEP_MAX_SIZES) return null;
      const v = await this.verifyExactStandaloneWaste(
        materialId,
        demand,
        stockLengths,
        thresholdPct,
        config.solverMaxSurplus,
        trimMm,
        kerfMm,
        machineBody,
        Math.min(EXACT_CHECK_DEEP_TIMEOUT_MS, remainingMs()),
      );
      // Chỉ lưu DB kết quả giải trọn (không hết giờ) - xem `complete` ở verifyExactStandaloneWaste.
      if (v) {
        const { complete, ...value } = v;
        this.rememberExactCheck(key, value, complete);
      }
      return v;
    };
    const selDated = selected
      .map((i) => ownSteelDeadlineOf(i)?.getTime())
      .filter((t): t is number => t !== undefined);
    const anchorAt = selDated.length ? Math.min(...selDated) : null;

    let incomplete = false;
    const out: CuttingBatchFixMaterialDto[] = [];
    for (const [materialId, entries] of byMaterial) {
      const inBatch = entries.filter((e) => selectedIds.has(e.item.id.toString()));
      if (inBatch.length === 0) continue;
      const material = materialById.get(materialId);
      if (!material) continue;
      const stockLengths = this.resolveStockLengths(
        materialId,
        dto.stockLengthsByMaterial,
        defaultStockLengths,
      );
      const demand = sumDemand(inBatch);
      const cur = await exact(materialId, demand, stockLengths);
      const status: 'ok' | 'over' | 'unknown' =
        cur === null ? 'unknown' : cur.overThreshold ? 'over' : 'ok';
      if (cur === null) incomplete = incomplete || overBudget() || solverBusy;
      const row = new CuttingBatchFixMaterialDto({
        materialId: materialId.toString(),
        materialCode: material.code,
        thresholdPct,
        stockLengthMm: stockLengths.length === 1 ? stockLengths[0] : null,
        status,
        wastePct: cur?.wastePct ?? null,
        bars: cur?.bars ?? null,
        verifiedLengthSource: cur?.lengthSource ?? null,
        itemIds: inBatch.map((e) => e.item.id.toString()),
        addSuggestion: null,
        addReason: null,
        customLength: null,
        urgent: null,
      });
      if (status === 'over') {
        // (1) gộp thêm đơn
        const capacity = maxSkus - rule.count;
        const pool = entries
          .filter((e) => !selectedIds.has(e.item.id.toString()))
          .map((e) => ({ e, at: ownSteelDeadlineOf(e.item)?.getTime() ?? null }))
          .sort((a, b) => {
            const ga =
              a.at === null
                ? Number.POSITIVE_INFINITY
                : anchorAt === null
                  ? a.at
                  : Math.abs(a.at - anchorAt);
            const gb =
              b.at === null
                ? Number.POSITIVE_INFINITY
                : anchorAt === null
                  ? b.at
                  : Math.abs(b.at - anchorAt);
            return ga - gb;
          });
        // 10/12/2026: đơn CÙNG MẪU với SKU đã có trong đợt không tính thêm SKU (mergeGroupKeyOf) - vẫn gộp thêm được khi đợt đã đủ trần.
        const usedKeys = new Set(selected.map((i) => mergeGroupKeyOf(i) ?? `i${i.id.toString()}`));
        const chain: typeof pool = [];
        if (capacity >= 0) {
          const keys = new Set(usedKeys);
          for (const c of pool) {
            if (chain.length >= Math.max(capacity, 0) + MAX_SAME_PRODUCT_SUGGEST) break;
            // 24/11/2026 (nghiệp vụ): không loại đơn ngoài khung N ngày nữa - pool đã xếp theo độ gần mốc cần sắt (ưu tiên gần).
            const key = mergeGroupKeyOf(c.e.item) ?? `i${c.e.item.id.toString()}`;
            if (!keys.has(key)) {
              if (keys.size >= maxSkus) continue;
              keys.add(key);
            }
            chain.push(c);
          }
        }
        if (capacity < 0) {
          row.addReason = `Đợt đang có ${rule.count} SKU, quá trần ${maxSkus} SKU - bỏ bớt SKU trước, chưa gộp thêm được.`;
        } else if (chain.length === 0 && capacity === 0) {
          row.addReason = `Đợt đã đủ ${maxSkus} SKU (tối đa mỗi đợt/lệnh gộp) - không gộp thêm được.`;
        } else {
          if (chain.length === 0) {
            row.addReason = `Không còn đơn nào dùng ${material.code} để gộp thêm với đợt này.`;
          } else {
            let best: CuttingBatchFixAddDto | null = null;
            for (let k = 1; k <= chain.length; k++) {
              const added = chain.slice(0, k);
              const v = await exact(
                materialId,
                sumDemand([...inBatch, ...added.map((x) => x.e)]),
                stockLengths,
              );
              if (!v) {
                incomplete = incomplete || overBudget() || solverBusy;
                continue;
              }
              const cand = new CuttingBatchFixAddDto({
                itemIds: added.map((x) => x.e.item.id.toString()),
                wastePct: v.wastePct,
                bars: v.bars,
                meetsThreshold: !v.overThreshold,
                spanDaysAfter: ruleOf([...selected, ...added.map((x) => x.e.item)]).spanDays,
              });
              const better =
                !best ||
                (cand.meetsThreshold && !best.meetsThreshold) ||
                (cand.meetsThreshold === best.meetsThreshold &&
                  cand.wastePct < best.wastePct - 1e-9);
              if (better) best = cand;
            }
            row.addSuggestion = best;
            if (!best)
              row.addReason = solverBusy
                ? 'Máy đang tính một lượt cắt chính thức - đợi lượt đó xong rồi bấm Tải lại.'
                : 'Bộ giải chưa kịp tính các cách gộp - bấm Tải lại để thử lại.';
          }
        }
        // (2) không gộp: chế độ Bình thường tự đặt cây riêng
        if (config.solverAllowCustomLength && !overBudget()) {
          const p = await this.solveSingleForFix(
            materialId,
            demand,
            stockLengths,
            {
              ...this.estimateMachineBody(config, machineParams, material),
              trim_start: trimMm,
              blade_width: kerfMm,
              max_waste_percentage: thresholdPct,
              max_surplus: config.solverMaxSurplus,
              // Câu 9-11 (24/11/2026): cây mua cuối cắt khúc thừa thành đoạn dư. Chỉ khi bật tồn đoạn - tắt thì đoạn dư không vào sổ
              // nào (review IT 26/11 mục 1.3).
              last_bar_fill: isSegmentStockEnabled(),
              auto_scan: true,
              stop_on_first: true,
              min_length: config.solverMinLengthMm,
              max_length: config.solverMaxLengthMm,
              length_step: config.solverLengthStepMm,
              time_limit_seconds: FIX_OPTIONS_SOLVER_TIME_LIMIT_SEC,
            },
            Math.min(FIX_OPTIONS_SOLVER_TIMEOUT_MS, remainingMs()),
            busyNow(),
          );
          if (p === null && solverBusy) incomplete = true;
          if (
            p?.feasible &&
            p.best_stock_length != null &&
            !stockLengths.includes(p.best_stock_length)
          ) {
            row.customLength = new CuttingBatchFixResultDto({
              wastePct: p.waste_percentage ?? 0,
              bars: p.total_bars ?? 0,
              lengthMm: p.best_stock_length,
            });
          }
        } else if (config.solverAllowCustomLength) incomplete = true;
        // (3) đơn gấp: vẫn mua cây chuẩn, không trần hao hụt
        if (!overBudget()) {
          const p = await this.solveSingleForFix(
            materialId,
            demand,
            stockLengths,
            {
              ...this.estimateMachineBody(config, machineParams, material),
              trim_start: trimMm,
              blade_width: kerfMm,
              max_waste_percentage: 100,
              max_surplus: config.solverMaxSurplus,
              // Câu 9-11 (24/11/2026): cây mua cuối cắt khúc thừa thành đoạn dư. Chỉ khi bật tồn đoạn - tắt thì đoạn dư không vào sổ
              // nào (review IT 26/11 mục 1.3).
              last_bar_fill: isSegmentStockEnabled(),
              auto_scan: false,
              time_limit_seconds: FIX_OPTIONS_SOLVER_TIME_LIMIT_SEC,
            },
            Math.min(FIX_OPTIONS_SOLVER_TIMEOUT_MS, remainingMs()),
            busyNow(),
          );
          if (p === null && solverBusy) incomplete = true;
          if (p?.feasible) {
            row.urgent = new CuttingBatchFixResultDto({
              wastePct: p.waste_percentage ?? 0,
              bars: p.total_bars ?? 0,
              lengthMm: p.best_stock_length ?? stockLengths[0],
            });
          }
        } else incomplete = true;
      }
      out.push(row);
    }
    out.sort(
      (a, b) =>
        Number(b.status === 'over') - Number(a.status === 'over') ||
        a.materialCode.localeCompare(b.materialCode),
    );

    // "Thêm tất cả đơn gợi ý": hợp các gợi ý ĐẠT ngưỡng, còn hợp luật khi thêm cùng lúc
    const addIds = [
      ...new Set(
        out.flatMap((m) => (m.addSuggestion?.meetsThreshold ? m.addSuggestion.itemIds : [])),
      ),
    ];
    let addAllItemIds: string[] | null = null;
    let addAllReason: string | null = null;
    if (addIds.length > 0) {
      const union = [...selected, ...ctx.items.filter((i) => addIds.includes(i.id.toString()))];
      const r = ruleOf(union);
      if (r.ok) addAllItemIds = addIds;
      else
        addAllReason = `Thêm cùng lúc mọi đơn gợi ý thì vượt luật gộp (${r.reason}) - chọn từng loại sắt.`;
    }
    return new CuttingBatchFixOptionsDto({
      ...empty,
      materials: out,
      addAllItemIds,
      addAllReason,
      incomplete,
      // Bận nhưng mọi thứ đều có sẵn trong bộ nhớ thì không cần báo.
      solverBusy: solverBusy && incomplete,
    });
  }

  /** 1 lượt solver cho 1 loại sắt với body tuỳ ý (đặt cây riêng / đơn gấp ở khối "Đợt đang chọn") - nhớ theo body, lỗi = null. */
  private async solveSingleForFix(
    materialId: bigint,
    demand: Map<number, number>,
    stockLengths: number[],
    body: Record<string, unknown>,
    /** Timeout HTTP của lần gọi - caller đã cắt theo phần còn lại của ngân sách (không nằm trong khoá nhớ vì không đổi kết quả). */
    timeoutMs: number = FIX_OPTIONS_SOLVER_TIMEOUT_MS,
    /** (30/11/2026) Bộ giải đang bận lượt chính thức: chỉ trả kết quả đã nhớ, không xếp hàng chờ. */
    cacheOnly = false,
  ): Promise<SolverProposeResponse['purchase_plan'][number] | null> {
    const key = `fix|${JSON.stringify([materialId.toString(), [...demand.entries()], stockLengths, body])}`;
    const hit = this.fixSolveCache.get(key);
    if (hit && Date.now() - hit.at < EXACT_CHECK_CACHE_TTL_MS) return hit.value;
    if (cacheOnly) return null;
    try {
      const res = await this.solverClient.propose<SolverProposeResponse>(
        {
          num_sets: 1,
          bom: [...demand.entries()].map(([size, qty]) => ({
            part: '',
            qty_per_set: 1,
            material: materialId.toString(),
            spec: '',
            cut_length: size,
            qty_per_part: qty,
          })),
          stock_lengths: stockLengths.join(' '),
          ...body,
        },
        timeoutMs,
        // C3 16/11: lượt chỉ-đọc (khối "cách sửa") xếp sau lượt giải chính thức.
        { priority: 'low' },
      );
      const item = res?.purchase_plan?.[0] ?? null;
      if (item) {
        this.fixSolveCache.set(key, { at: Date.now(), value: item });
        while (this.fixSolveCache.size > EXACT_CHECK_CACHE_MAX) {
          const oldest = this.fixSolveCache.keys().next().value;
          if (oldest === undefined) break;
          this.fixSolveCache.delete(oldest);
        }
      }
      return item;
    } catch {
      return null;
    }
  }

  private readonly fixSolveCache = new Map<
    string,
    { at: number; value: SolverProposeResponse['purchase_plan'][number] }
  >();

  /**
   * Bảng chọn của KHSX: MỌI SKU chưa được Sếp duyệt, kèm hao hụt từng loại sắt khi SKU đó cắt một
   * mình và cờ vượt ngưỡng.
   *
   * Khác getBatchSuggestions() ở chỗ KHÔNG lọc theo ngưỡng - KHSX cần nhìn toàn cảnh để tự ghép
   * bất kỳ SKU nào (yêu cầu Sếp 2026-08-13). Tổ hợp hệ thống tự đề xuất trả kèm ở
   * `recommendedItemIds` để FE tick sẵn.
   */
  async getBatchCandidates(
    chosenStockLengths?: StockLengthsByMaterial | null,
    chosenMachine?: SolverMachine | 'laser_tu_dong' | null,
    /** true = lượt KIỂM BÙ nền (xem EXACT_CHECK_DEEP_*): mới là lượt gọi solver; lượt thường chỉ điền ô đã có kết quả nhớ. */
    deepVerify = false,
    actorUserId?: string,
  ): Promise<CuttingBatchCandidateListDto> {
    const ctx = await this.scopedBatchContext(actorUserId);
    if (ctx === null) {
      // Không có SKU nào để gộp - vẫn trả 2 mốc thời gian để FE dựng gợi ý/giới hạn ô nhập nhất
      // quán, không phải xử lý riêng ca "danh sách rỗng" (2026-09-23).
      const emptyConfig = await this.prisma.systemConfig.findUniqueOrThrow({
        where: { id: SYSTEM_CONFIG_ID },
        select: { solverTimeLimitSeconds: true },
      });
      return new CuttingBatchCandidateListDto({
        items: [],
        recommendedItemIds: [],
        solverTimeoutSeconds: this.configService.get('solver.timeoutSeconds', { infer: true }),
        defaultTimeLimitSeconds: emptyConfig.solverTimeLimitSeconds,
      });
    }
    const { items, byMaterial, materials, config, itemsWithoutBom } = ctx;
    const defaultStockLengths = config.solverStockLengths as number[];
    // Cùng máy với đợt KHSX đang chọn (query `solverMachine`, mặc định máy công ty) để con số ước tính
    // lẫn số xác minh bằng solver khớp với lượt giải thật sau này.
    const machineParams = this.resolveMachineParams(config, chosenMachine);
    const trimMm = machineParams.trimStart;
    const kerfMm = machineParams.bladeWidth;
    const materialById = new Map(materials.map((m) => [m.id, m]));

    // itemId -> các loại sắt của nó (kèm nhu cầu) - đảo chiều byMaterial để dựng theo dòng SKU.
    const materialsByItem = new Map<
      bigint,
      { materialId: bigint; demand: Map<number, number> }[]
    >();
    for (const [materialId, entries] of byMaterial) {
      for (const e of entries) {
        const bucket = materialsByItem.get(e.item.id) ?? [];
        bucket.push({ materialId, demand: e.demand });
        materialsByItem.set(e.item.id, bucket);
      }
    }

    // Gom lại mọi (dto, nhu cầu, chiều dài, ngưỡng) CÓ THỂ xác minh chính xác - chạy SAU khi
    // dtoItems dựng xong (xem verifyExactStandaloneWasteBatch), không chặn vòng map bên dưới.
    const verifyTargets: {
      dto: CandidateMaterialDto;
      materialId: bigint;
      demand: Map<number, number>;
      stockLengths: number[];
      thresholdPct: number;
      machineBody: MachineSolverParams['body'];
    }[] = [];

    const dtoItems = items.map((item) => {
      const mats = materialsByItem.get(item.id) ?? [];
      return new CuttingBatchCandidateDto({
        productionInvoiceItemId: item.id.toString(),
        mfgProductCode: item.mfgProduct.factoryCode,
        mfgProductName: item.mfgProduct.name,
        wireMaterial: item.wireMaterial ? toMaterialChoiceRef(item.wireMaterial) : null,
        cushionMaterial: item.cushionMaterial ? toMaterialChoiceRef(item.cushionMaterial) : null,
        quantity: item.quantity,
        salesOrderItemId: item.salesOrderItemId?.toString() ?? null,
        mfgProductId: item.mfgProductId.toString(),
        salesOrderCode: item.salesOrder?.orderCode ?? null,
        productionInvoiceCode: item.productionInvoice?.code ?? null,
        deadline: frameDeadlineOf(item),
        deliveryDate: item.salesOrderItem?.deliveryDate ?? item.salesOrder?.deliveryDate ?? null,
        prodApprovalStatus: item.prodApprovalStatus,
        rejectReason: item.rejectReason,
        workshopId: item.workshopId?.toString() ?? null,
        workshopName: item.workshop?.name ?? null,
        hasActiveBom: !itemsWithoutBom.has(item.id),
        materials: mats
          .map(({ materialId, demand }) => {
            const material = materialById.get(materialId);
            if (!material) return null;
            const thresholdPct = config.solverMaxWastePercentage.toNumber();
            // Chip "hao hụt khi cắt riêng" PHẢI tính trên đúng cây KHSX đang chọn cho quy cách
            // này - đổi ô chọn mà chip đứng yên thì màn hình tự mâu thuẫn.
            const stockLengths = this.resolveStockLengths(
              materialId,
              chosenStockLengths,
              defaultStockLengths,
            );
            const best = bestWasteAcrossStockLengths(
              [...demand.keys()],
              stockLengths,
              trimMm,
              kerfMm,
            );
            // Không cắt nổi ở mọi chiều dài mua được -> coi như vượt ngưỡng tuyệt đối, KHÔNG ẩn đi.
            const wastePct = best?.minWastePct ?? 100;
            const dto = new CandidateMaterialDto({
              materialId: material.id.toString(),
              materialCode: material.code,
              materialName: material.name,
              materialSpec: material.spec?.trim() || null,
              standaloneWastePct: wastePct,
              stockLengthMm: stockLengths.length === 1 ? stockLengths[0] : null,
              standaloneMinBars: this.minBarsFor(demand, stockLengths, trimMm, kerfMm),
              thresholdPct,
              overThreshold: wastePct > thresholdPct,
              // Ước tính trước - verifyExactStandaloneWasteBatch() ghi đè thành true nếu đã có kết
              // quả xác minh nhớ (RAM/DB) hoặc (lượt kiểm bù) giải được bằng solver thật.
              verified: false,
              verifiedLengthSource: null,
              // Các SKU KHÁC cũng dùng loại sắt này - chính là danh sách "gộp được với ai".
              mergeableWithSkus: (byMaterial.get(materialId) ?? [])
                .filter((e) => e.item.id !== item.id)
                .map((e) => e.item.mfgProduct.factoryCode),
            });
            // Lượt thường cũng tra nhớ tới 12 cỡ: ô đã được kiểm bù trước đó phải hiện xanh/đỏ ngay.
            if (demand.size > 0 && demand.size <= EXACT_CHECK_DEEP_MAX_SIZES) {
              verifyTargets.push({
                dto,
                materialId,
                demand,
                stockLengths,
                thresholdPct,
                machineBody: this.estimateMachineBody(config, machineParams, material),
              });
            }
            return dto;
          })
          .filter((m): m is CandidateMaterialDto => m !== null)
          .sort((a, b) => b.standaloneWastePct - a.standaloneWastePct),
      });
    });

    // Xác minh chính xác các dòng đủ điều kiện (mục 19, xem verifyExactStandaloneWasteBatch) -
    // GHI ĐÈ trực tiếp lên các CandidateMaterialDto đã dựng ở trên (cùng tham chiếu object, xem
    // verifyTargets.dto), rồi sắp lại vì standaloneWastePct vừa đổi có thể đổi cả thứ tự trong
    // mảng .materials (sort ở trên chạy TRƯỚC khi có số thật).
    if (verifyTargets.length > 0) {
      await this.verifyExactStandaloneWasteBatch(
        verifyTargets,
        config.solverMaxSurplus,
        trimMm,
        kerfMm,
        deepVerify,
      );
      for (const dtoItem of dtoItems) {
        dtoItem.materials.sort((a, b) => b.standaloneWastePct - a.standaloneWastePct);
      }
    }

    // Tick sẵn (2026-10-24): ĐÚNG 1 SKU - đơn có mốc cần sắt SỚM NHẤT đang có chip đỏ ở cây chuẩn. Phần "gộp thêm đơn nào" là việc
    // của cutting-batch-fix-options (bộ giải thật, luật gộp ≤ N ngày / ≤ M SKU, ít hao hụt nhất): FE gọi cho đợt này rồi tự thêm. Trước
    // đó tick sẵn = hợp mọi nhóm gộp (mục 30) ra tới 45 SKU khi không có hạn giao - không ai cắt một đợt như vậy.
    const anchor = items
      .filter((it) =>
        dtoItems
          .find((d) => d.productionInvoiceItemId === it.id.toString())
          ?.materials.some((m) => m.overThreshold),
      )
      .map((it) => ({
        id: it.id.toString(),
        at: ownSteelDeadlineOf(it)?.getTime() ?? Number.POSITIVE_INFINITY,
      }))
      .sort((a, b) => a.at - b.at)[0];
    const recommended = new Set(anchor ? [anchor.id] : []);

    return new CuttingBatchCandidateListDto({
      items: dtoItems.sort((a, b) => {
        // SKU có loại sắt vượt ngưỡng lên đầu, rồi tới hạn gần nhất.
        const oa = a.materials.some((m) => m.overThreshold) ? 0 : 1;
        const ob = b.materials.some((m) => m.overThreshold) ? 0 : 1;
        if (oa !== ob) return oa - ob;
        // Không có hạn khung thì xếp theo hạn giao (dự phòng) - đơn gấp chưa có lệnh vẫn lên trước.
        const da = a.deadline ?? a.deliveryDate;
        const db = b.deadline ?? b.deliveryDate;
        if (da === null && db === null) return 0;
        if (da === null) return 1;
        if (db === null) return -1;
        return da.getTime() - db.getTime();
      }),
      recommendedItemIds: [...recommended],
      solverTimeoutSeconds: this.configService.get('solver.timeoutSeconds', { infer: true }),
      defaultTimeLimitSeconds: config.solverTimeLimitSeconds,
    });
  }

  /**
   * Tính thử cho ĐÚNG tổ hợp SKU mà KHSX đang tick - chỉ đọc, không gọi solver, không ghi gì.
   * Mỗi loại sắt 1 dòng; loại nào chỉ 1 SKU trong tổ hợp dùng thì vẫn hiện (bớt 0 cây) để KHSX
   * thấy gộp không giúp gì cho nó, thay vì tưởng đã tối ưu hết.
   */
  async previewBatch(
    dto: PreviewCuttingBatchDto,
    actorUserId?: string,
  ): Promise<CuttingBatchPreviewDto> {
    const selectedIds = new Set(dto.productionInvoiceItemIds.map((id) => parseBigIntId(id)));
    const ctx = await this.scopedBatchContext(actorUserId);
    // 20/11/2026 (T2-6): id không tồn tại -> 404 như requestForBatch (trước đây trả 201 rỗng / bỏ qua im lặng).
    // Id có thật nhưng không còn chờ tính (đã duyệt, đã gộp...) vẫn bỏ qua, tránh báo oan khi danh sách FE chậm một nhịp.
    const knownIds = new Set((ctx?.items ?? []).map((i) => i.id));
    const unknownIds = [...selectedIds].filter((id) => !knownIds.has(id));
    if (unknownIds.length > 0) {
      const existing = await this.prisma.productionInvoiceItem.findMany({
        where: { id: { in: unknownIds } },
        select: { id: true },
      });
      const existingIds = new Set(existing.map((r) => r.id));
      const missing = unknownIds.filter((id) => !existingIds.has(id));
      if (missing.length > 0) {
        throw new NotFoundException(`Không tìm thấy SKU: ${missing.join(', ')}`);
      }
    }
    if (ctx === null) {
      return new CuttingBatchPreviewDto({ lines: [], totalBarsSaved: 0, daysCutEarly: null });
    }
    const { byMaterial, materials, config } = ctx;
    const defaultStockLengths = config.solverStockLengths as number[];
    const { trimStart: trimMm, bladeWidth: kerfMm } = this.resolveMachineParams(
      config,
      dto.solverMachine,
    );

    const lines: CuttingBatchPreviewLineDto[] = [];
    for (const material of materials) {
      const members = (byMaterial.get(material.id) ?? []).filter((e) => selectedIds.has(e.item.id));
      if (members.length === 0) continue;
      const thresholdPct = config.solverMaxWastePercentage.toNumber();
      // Chiều dài KHSX đang chọn cho ĐÚNG quy cách này - phải dùng ở đây, nếu vẫn tính theo cây
      // chuẩn thì con số "Nếu gộp N SKU" nói 6m trong khi đợt sẽ thật sự cắt 5m85: lệch nhau
      // ngay trên cùng một màn.
      const stockLengths = this.resolveStockLengths(
        material.id,
        dto.stockLengthsByMaterial,
        defaultStockLengths,
      );
      const level = this.buildBatchLevel(members, stockLengths, trimMm, kerfMm, thresholdPct);
      if (level === null) continue;
      lines.push(
        new CuttingBatchPreviewLineDto({
          materialId: material.id.toString(),
          // Chiều dài THỰC SỰ dùng để tính dòng này - FE hiện lại để KHSX thấy con số đang nói
          // về cây nào (null = đang dò trong nhiều chiều dài chuẩn, không có 1 cây duy nhất).
          stockLengthMm: stockLengths.length === 1 ? stockLengths[0] : null,
          materialCode: material.code,
          materialName: material.name,
          thresholdPct,
          contributingSkus: members.map((m) => m.item.mfgProduct.factoryCode),
          cutSizesMm: level.cutSizesMm,
          minWastePct: level.minWastePct,
          minBars: level.minBars,
          barsSeparate: level.barsSeparate,
          barsSavedVsSeparate: level.barsSavedVsSeparate,
          meetsThreshold: level.meetsThreshold,
          daysCutEarly: level.daysCutEarly,
        }),
      );
    }

    // Độ lệch hạn tính trên TOÀN tổ hợp, không phải từng loại sắt: cả đợt cắt cùng một lúc.
    const deadlines = [...selectedIds]
      .map((id) => ctx.items.find((i) => i.id === id))
      .filter((i): i is (typeof ctx.items)[number] => i !== undefined)
      .map((i) => frameDeadlineOf(i))
      .filter((d): d is Date => d !== null)
      .map((d) => d.getTime());

    return new CuttingBatchPreviewDto({
      lines: lines.sort((a, b) => b.barsSavedVsSeparate - a.barsSavedVsSeparate),
      totalBarsSaved: lines.reduce((s, l) => s + l.barsSavedVsSeparate, 0),
      daysCutEarly:
        deadlines.length >= 2
          ? Math.round((Math.max(...deadlines) - Math.min(...deadlines)) / 86_400_000)
          : null,
    });
  }

  /**
   * Bản nhớ ngắn của loadBatchContextFresh CHỈ cho 4 hàm đọc (getBatchSuggestions/FixOptions/Candidates, previewBatch): gọi đồng thời chờ chung
   * 1 promise, xong giữ tới BATCH_CONTEXT_CACHE_TTL_MS. Bản nhớ được đăng ký NGAY khi bắt đầu đọc (không đợi đọc xong) nên
   * invalidateBatchContext() xoá được cả lần đọc đang chạy dở - đọc bắt đầu trước lúc xoá không bao giờ được dùng lại sau đó. Lỗi
   * thì không nhớ. Kết quả dùng chung nên 4 hàm đọc KHÔNG được sửa tại chỗ ctx (chỉ sort/ghi trên bản sao).
   */
  private cachedBatchContext: {
    at: number;
    promise: ReturnType<CuttingProposalsService['loadBatchContextFresh']>;
  } | null = null;

  /** SKU chờ lên lệnh + định mức (bản nhớ gộp đợt) cho màn Nhập bảng cắt. */
  loadWaitingItemsContext() {
    return this.loadBatchContextCached();
  }

  private loadBatchContextCached() {
    const hit = this.cachedBatchContext;
    if (hit && Date.now() - hit.at < BATCH_CONTEXT_CACHE_TTL_MS) return hit.promise;
    const entry = { at: Date.now(), promise: this.loadBatchContextFresh() };
    this.cachedBatchContext = entry;
    entry.promise.catch(() => {
      if (this.cachedBatchContext === entry) this.cachedBatchContext = null;
    });
    return entry.promise;
  }

  /** Luồng mới 08/12/2026: mọi QLSX thấy mọi SKU chưa lên lệnh (QLSX tính không theo xưởng). Giữ tham số để route không đổi. */
  private async scopedBatchContext(actorUserId?: string) {
    void actorUserId;
    return this.loadBatchContextCached();
  }

  /** Gọi sau mọi thao tác ghi của service (và khi phát realtime) để lần đọc kế tiếp không dùng bản nhớ cũ. */
  private invalidateBatchContext(): void {
    this.cachedBatchContext = null;
  }

  /**
   * Nạp dữ liệu nền dùng chung cho cả 3 endpoint gộp đợt cắt. Trả null khi không có SKU nào đang
   * chờ duyệt (khỏi bắn tiếp 4 truy vấn vô ích). Luôn đọc tươi - hàm đọc dùng loadBatchContextCached().
   */
  private async loadBatchContextFresh() {
    const items = await this.prisma.productionInvoiceItem.findMany({
      where: {
        // Huỷ lệnh câu 2 (24/11): dòng SKU đã huỷ (dòng đơn bị Sales huỷ) không hiện để gom nữa.
        cancelledAt: null,
        AND: [
          {
            // "Sếp chưa duyệt" = chưa APPROVED. PHẢI viết dạng OR có nhánh null: item vừa sinh từ
            // đơn hàng mang prodApprovalStatus = null (KHSX chưa gửi QLSX) và `notIn` của SQL
            // KHÔNG khớp NULL, dùng notIn sẽ loại mất đúng nhóm đơn mới nhất - tức nhóm cần gộp
            // nhất.
            //
            // REJECTED nằm trong danh sách có chủ đích: Sếp từ chối một đợt gộp thì các SKU trong
            // đó phải QUAY LẠI đây để KHSX gộp tổ hợp khác (yêu cầu Sếp 2026-08-14) - thiếu nhánh
            // này thì SKU bị từ chối biến mất khỏi hệ thống, không ai gộp lại được.
            OR: [
              { prodApprovalStatus: null },
              {
                prodApprovalStatus: {
                  in: [
                    ProdApprovalStatus.WAITING_QLSX,
                    ProdApprovalStatus.WAITING_BOSS,
                    ProdApprovalStatus.REJECTED,
                  ],
                },
              },
            ],
          },
          {
            // Chỉ hiện SKU thực sự CHƯA được gom vào PI nào (2026-08-20 - PI không còn tự sinh
            // lúc Sales tạo PO). Trước đây (tới 2026-08-24) còn hiện lại cả SKU đã "cắt riêng"
            // (đang nằm trong 1 PI thường, isMerged=false) để KHSX đổi ý gộp - bỏ vì gây nhầm lẫn
            // (SKU hiện đồng thời ở cả đây lẫn "Lệnh sản xuất mới") và khi gộp đi nơi khác sẽ để
            // lại PI cắt riêng cũ trống rỗng không ai dọn. Muốn đổi ý sau khi đã cắt riêng thì
            // Sếp từ chối SKU đó trước (rejectItem - tự trả về NULL + xoá PI cũ, xem
            // production-invoices.service.ts) rồi mới gộp lại được ở đây.
            productionInvoiceId: null,
          },
        ],
      },
      include: {
        mfgProduct: true,
        salesOrder: true,
        // Hạn giao của DÒNG đơn hàng (ưu tiên hơn hạn giao cả đơn) - hiện ở cột Hạn khi SKU chưa có hạn khung.
        salesOrderItem: { select: { deliveryDate: true } },
        stages: true,
        productionInvoice: { include: { salesOrder: true } },
        // Loại dây/nệm Sales chọn - chỉ để HIỂN THỊ phân biệt 2 dòng cùng SKU khác dây (không ảnh
        // hưởng cắt sắt, dây/nệm không phải sắt).
        wireMaterial: true,
        cushionMaterial: true,
        // Gói 1: KHSX chọn xưởng cho SKU trước khi QLSX tính.
        workshop: { select: { id: true, name: true } },
      },
    });
    if (items.length === 0) return null;

    // Chưa có ProductionOrder (chỉ sinh khi duyệt) nên chưa có bomRevisionId ghim sẵn -> lấy bản
    // định mức đang ACTIVE tại thời điểm chấm. Sản phẩm chưa có bản ACTIVE thì không tính được,
    // nhưng VẪN trả về dòng đó (cờ hasActiveBom=false) - im lặng bỏ sẽ khiến KHSX tưởng SKU đó
    // không có vấn đề gì.
    const mfgProductIds = [...new Set(items.map((i) => i.mfgProductId))];
    const activeRevisions = await this.prisma.bomRevision.findMany({
      where: { mfgProductId: { in: mfgProductIds }, status: BomRevisionStatus.ACTIVE },
      select: { id: true, mfgProductId: true },
    });
    const revisionByProduct = new Map(activeRevisions.map((r) => [r.mfgProductId, r.id]));
    const itemsWithoutBom = new Set(
      items.filter((i) => !revisionByProduct.has(i.mfgProductId)).map((i) => i.id),
    );
    if (itemsWithoutBom.size > 0) {
      this.logger.warn(
        `Gộp đợt cắt: ${itemsWithoutBom.size} item chưa có BomRevision ACTIVE nên không tính được ` +
          `(id: ${[...itemsWithoutBom].map((id) => id.toString()).join(', ')})`,
      );
    }

    const perSetByRevision = await this.buildPerSetDemandByRevision([
      ...revisionByProduct.values(),
    ]);
    const config = await this.prisma.systemConfig.findUniqueOrThrow({
      where: { id: SYSTEM_CONFIG_ID },
    });

    // Nhu cầu TUYỆT ĐỐI theo loại sắt: materialId -> danh sách (SKU, nhu cầu theo cỡ đoạn)
    const byMaterial = new Map<
      bigint,
      { item: (typeof items)[number]; demand: Map<number, number> }[]
    >();
    for (const item of items) {
      const revisionId = revisionByProduct.get(item.mfgProductId);
      if (revisionId === undefined) continue;
      const perSet = perSetByRevision.get(revisionId);
      if (!perSet) continue;
      for (const [materialId, byCutLength] of perSet) {
        const demand = new Map<number, number>();
        for (const [cutLengthMm, qtyPerSet] of byCutLength) {
          const total = qtyPerSet * item.quantity;
          if (total > 0) demand.set(cutLengthMm, total);
        }
        if (demand.size === 0) continue;
        const bucket = byMaterial.get(materialId) ?? [];
        bucket.push({ item, demand });
        byMaterial.set(materialId, bucket);
      }
    }
    // BUG đã sửa (2026-09-12, phát hiện qua test tay thật khi tạo 1 PO mới cho SKU không cần cắt
    // sắt - vd sản phẩm chỉ dùng PieceMaterialYield/phụ kiện, BomRevision không có dòng pieceBom
    // nào): trước đây có `if (byMaterial.size === 0) return null` ở đây - khiến TOÀN BỘ danh sách
    // ứng viên (kể cả các SKU không liên quan gì tới sắt) biến mất khỏi "Tối ưu cắt sắt" bất cứ khi
    // nào KHÔNG CÓ item nào đang chờ có nhu cầu cắt sắt (case rất phổ biến: 1 đơn mới đang chờ,
    // đúng SKU đó không cần cắt sắt). FE getBatchCandidates() là ĐƯỜNG DUY NHẤT hiện checkbox cho
    // KHSX bấm "Tạo lệnh sản xuất riêng" (claimSolo) hay "Xác nhận gộp" - claimSolo() ở
    // ProductionInvoicesService KHÔNG hề phụ thuộc byMaterial, nên khi danh sách rỗng, SKU đó bị
    // kẹt VĨNH VIỄN ở bước "Sales vừa tạo", không ai gộp/tạo lệnh sản xuất riêng được, dù BE có API
    // xử lý được - chỉ vì FE không có gì để bấm. `items` (đã build dtoItems từ đây, materials rỗng
    // -> mats rỗng -> DTO materials: [] - FE tự hiện đúng "không cần cắt sắt") vẫn cần trả về đầy
    // đủ bất kể byMaterial rỗng hay không - KHÔNG được thêm lại early-return này.
    const materials = await this.prisma.material.findMany({
      where: { id: { in: [...byMaterial.keys()] } },
      select: { id: true, code: true, name: true, spec: true },
    });

    return { items, byMaterial, materials, config, itemsWithoutBom };
  }

  /**
   * Duyệt phương án cắt cuối cùng - Phôi cắt theo pattern của bản này (7.2 doc gốc). Đồng thời
   * tự sinh 1 PurchaseProposal (Phase 8 - Mua hàng, rút gọn: chỉ vật tư sắt) cho các dòng khả
   * thi (feasible, totalBars > 0) - không có API tạo thủ công, Mua hàng chỉ tiêu thụ bản ghi
   * này. `buyQty` = phần THIẾU (totalBars - phần lấy được từ tồn khả dụng).
   *
   * B4 Đợt 2 (Sếp chốt 2026-08-17, xem changelog mục 13): bước này KHÔNG còn trừ tồn vật lý
   * thật (StockLedger) - chỉ GIỮ CHỖ (StockReservation, qua stockReservationsService). Tồn vật
   * lý chỉ giảm khi SteelIssuesService.create() ghi nhận Phôi thực sự lấy sắt. `actualStock` mỗi
   * dòng vẫn chụp tồn VẬT LÝ thật (stock_quant, có khoá FOR UPDATE chống đọc trùng số dư) để
   * hiển thị/audit - `consumeQty`/`buyQty` tính theo tồn KHẢ DỤNG (onHand trừ phần đã giữ chỗ),
   * 2 con số khác nhau, không được lẫn.
   *
   * Kho nguồn (tồn có sẵn) và kho xuất KHÔNG còn hardcode "phoi-son-han" (Sếp chốt 2026-08-15,
   * mục 2: mỗi vật tư nhập/xuất đúng theo Kho đã khai trên chính vật tư đó - Material.warehouseId,
   * xem MaterialsService.create()) - tra động theo TỪNG vật tư trong buyableLines, không còn giả
   * định cả phương án cắt chung 1 kho.
   *
   * `actorUserId` = null khi gọi TỰ ĐỘNG từ runSolverAndSave() (Sếp chốt 2026-08-15, mục 1: không
   * cần QLSX bấm duyệt riêng - tính xong là duyệt luôn); vẫn nhận string thật khi gọi qua endpoint
   * thủ công POST /:id/approve (dự phòng cho ca hiếm auto-duyệt lỗi, xem runSolverAndSave()).
   */
  /**
   * Phương án ĐÃ DUYỆT cùng neo (cùng lệnh SX đơn SKU, hoặc cùng lệnh gộp) với phương án proposalId - đúng tập approve() sẽ đánh
   * SUPERSEDED và nhả giữ chỗ. CS2 (review IT 21/11): đọc cây lẻ cho lượt tính lại phải coi giữ chỗ của các phương án này là của
   * chính lệnh (sắp nhả), không phải của lệnh khác. Phương án tính trước lệnh (chưa neo) -> rỗng.
   */
  private async siblingProposalIdsToSupersede(proposalId: bigint): Promise<bigint[]> {
    const p = await this.prisma.cuttingProposal.findUnique({
      where: { id: proposalId },
      select: { productionOrderId: true, productionInvoiceId: true },
    });
    const anchor = p?.productionOrderId
      ? { productionOrderId: p.productionOrderId }
      : p?.productionInvoiceId
        ? { productionInvoiceId: p.productionInvoiceId }
        : null;
    if (!anchor) return [];
    const rows = await this.prisma.cuttingProposal.findMany({
      where: { ...anchor, id: { not: proposalId }, status: CuttingProposalStatus.APPROVED },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  async approve(
    id: string,
    actorUserId: string | null,
    /** Huỷ lệnh câu 5 (nghiệp vụ 24/11): luồng huỷ SKU của lệnh gộp hạ "số cần" (buyQty) dòng SẮT đã ký NCC xuống nhu cầu mới,
     *  giữ số đã ký (orderQty) - như 3 nguồn mua ngoài sắt (planSignedLowering). Mặc định không.
     *  `keepIfIssued` (29/12/2026): duyệt thay bản đang dùng, lệnh đã xuất sắt thì 409 giữ bản cũ - xét dưới khoá dòng lệnh. */
    opts: { lowerSignedOnDrop?: boolean; keepIfIssued?: boolean } = {},
  ): Promise<CuttingProposalResponseDto> {
    const bigId = parseBigIntId(id);
    const proposal = await this.prisma.cuttingProposal.findUnique({
      where: { id: bigId },
      include: { lines: true, items: true, ...PROPOSAL_WORKSHOP_RELATIONS },
    });
    if (!proposal) {
      throw new NotFoundException(`Không tìm thấy phương án cắt ${id}`);
    }
    if (proposal.status !== CuttingProposalStatus.DRAFT) {
      throw new ConflictException(notDraftMessage(proposal.status, proposal.source));
    }
    // Cùng quy tắc với autoApproveBlockReason()/computeDisplayStatus() (2026-10-06, E2E): có loại sắt
    // KHÔNG có phương án cắt nào thì KHÔNG được duyệt tay. Trước đây approve() không kiểm tra cờ này nên
    // duyệt được và loại sắt đó biến mất khỏi kế hoạch xuất sắt mà không có cảnh báo nào.
    if (proposal.hasInfeasibleLine) {
      const { head, tail } = this.noPlanReason(proposal.solverOptions);
      throw new ConflictException(
        `Phương án ${id} có loại sắt không có cách cắt nào ${head} - không duyệt được. ` +
          `${tail.charAt(0).toUpperCase()}${tail.slice(1)}`,
      );
    }

    const recutSource = await this.hintSource(proposalWorkshopIdOf(proposal), proposal.source);

    // Phương án TÍNH TRƯỚC PI (luồng "Solve trước → tạo PI", 2026-09-30) chỉ được duyệt khi đã gắn
    // PI VÀ Sếp đã duyệt PI (mọi SKU đã có lệnh sản xuất): approve() giữ chỗ tồn + tạo đề xuất mua
    // + chốt quyền phủ theo từng lệnh sản xuất - duyệt sớm hơn thì các bước đó chạy trên nhu cầu
    // chưa được Sếp chấp thuận (và claimCuttingPlanCoverage không có lệnh nào để chốt).
    if (proposal.items?.length) {
      const poCount = proposal.productionInvoiceId
        ? await this.prisma.productionOrder.count({
            where: {
              productionInvoiceItem: { productionInvoiceId: proposal.productionInvoiceId },
            },
          })
        : 0;
      if (poCount < proposal.items.length) {
        throw new ConflictException(
          `Phương án ${id} tính trước lệnh sản xuất - chỉ duyệt được sau khi Sếp duyệt lệnh sản xuất (${poCount}/${proposal.items.length} SKU đã có lệnh)`,
        );
      }
      const mismatch = await this.preSolvedOrderMismatch(proposal.items, recutSource);
      if (mismatch) throw new ConflictException(mismatch);
    } else if (proposal.productionInvoiceId != null && proposal.productionOrderId == null) {
      // CS1 19/11: phương án neo cả lệnh gộp (không có dòng ghim SKU) - cũng chỉ duyệt khi mọi dòng của lệnh đã có lệnh sản xuất.
      await this.assertInvoiceFullyApproved(proposal.productionInvoiceId, `Phương án ${id}`);
    }

    const buyableLines = proposal.lines.filter(
      (line) => line.feasible && line.totalBars != null && line.totalBars > 0,
    );
    // CS2 (20/11): số cây theo TỪNG chiều dài kiểu cắt (cây lẻ kho Phôi + cây chiều dài mua) của mỗi dòng.
    const patternRows =
      buyableLines.length > 0
        ? await this.prisma.cuttingProposalPattern.findMany({
            where: { lineId: { in: buyableLines.map((l) => l.id) } },
            select: { lineId: true, stockLengthMm: true, barCount: true },
          })
        : [];
    const barsByLengthOfLine = new Map(
      buyableLines.map((l) => [
        l.id,
        barsByStockLength(
          l,
          patternRows.filter((p) => p.lineId === l.id),
        ),
      ]),
    );

    // materialId -> kho đã khai cho chính vật tư đó (Material.warehouseId) - nguồn xác thực duy
    // nhất cho "vật tư này tồn/nhập ở kho nào", KHÔNG còn 1 hằng số dùng chung cho cả phương án.
    const warehouseByMaterialId = new Map<
      bigint,
      { warehouseId: bigint; warehouseCode: string; receiveWarehouseCode: string | null }
    >();
    const baseWarehouseByMaterialId = new Map<bigint, WarehouseLike | null>();
    const materialCodeById = new Map<bigint, string>();
    const materialNameById = new Map<bigint, string>();
    const warehouseCodeById = new Map<bigint, string>();
    if (buyableLines.length > 0) {
      const materials = await this.prisma.material.findMany({
        where: { id: { in: [...new Set(buyableLines.map((l) => l.materialId))] } },
        select: {
          id: true,
          code: true,
          name: true,
          warehouseId: true,
          warehouse: { select: { id: true, code: true, kind: true, workshopId: true } },
        },
      });
      for (const m of materials) {
        baseWarehouseByMaterialId.set(
          m.id,
          m.warehouseId && m.warehouse
            ? {
                id: m.warehouseId,
                code: m.warehouse.code,
                kind: m.warehouse.kind,
                workshopId: m.warehouse.workshopId,
              }
            : null,
        );
        if (!m.warehouseId || !m.warehouse) {
          throw new BadRequestException(
            `Vật tư ${m.code} chưa được cấu hình Kho - vào Admin > Vật tư để gán Kho trước khi duyệt phương án cắt`,
          );
        }
        materialCodeById.set(m.id, m.code);
        materialNameById.set(m.id, m.name);
        warehouseCodeById.set(m.warehouseId, m.warehouse.code);
        warehouseByMaterialId.set(m.id, {
          warehouseId: m.warehouseId,
          warehouseCode: m.warehouse.code,
          receiveWarehouseCode: null,
        });
      }
    }

    // Tính 1 LẦN, dùng lại cả cho cổng chặn L7 dưới đây LẪN bước gộp PurchaseProposal trong
    // transaction (xem resolveTargetProductionInvoiceId) - tránh 2 câu SELECT giống hệt nhau.
    const targetProductionInvoiceId = await this.resolveTargetProductionInvoiceId(proposal);

    // Đợt 7 (chia 9 kho): sắt của lệnh xưởng Phước An tồn/giữ chỗ/nhập ở kho Phôi Phước An, không ở kho mặc định của vật tư.
    // Kho khác kho mặc định thì ghi vào receiveWarehouseCode của dòng mua để Nhập kho/Vật tư cần về đi đúng kho.
    if (warehouseByMaterialId.size > 0) {
      const resolver = new WorkshopWarehouseResolver(this.prisma);
      for (const [materialId, wh] of warehouseByMaterialId) {
        const base = baseWarehouseByMaterialId.get(materialId);
        if (!base) continue;
        // Phú Tài (14/12/2026): lệnh xưởng gia công ngoài mua / nhận / giữ chỗ ở kho xưởng cấp (Phú An); sắt sang bằng phiếu chuyển.
        const real = await resolver.resolveSupplyForPi(base, targetProductionInvoiceId);
        if (real.id !== wh.warehouseId) {
          warehouseCodeById.set(real.id, real.code);
          warehouseByMaterialId.set(materialId, {
            warehouseId: real.id,
            warehouseCode: real.code,
            receiveWarehouseCode: real.code,
          });
        }
      }
    }

    // L7 (2026-08-26): chặn CẢ đường duyệt thủ công này - autoApproveBlockReason() chỉ đứng gác
    // nhánh tự-duyệt (xem docstring hàm đó), không phải constraint DB. Không lặp lại logic, gọi
    // thẳng cùng 1 hàm để 2 đường luôn nhất quán 1 quy tắc duy nhất.
    const lengthConflictReason = await this.findConflictingStockLengthReason(
      bigId,
      targetProductionInvoiceId,
    );
    if (lengthConflictReason) {
      throw new ConflictException(`Không duyệt được phương án cắt ${id}: ${lengthConflictReason}`);
    }

    // "Anh em cùng nhóm" phải bám theo ĐÚNG cái neo của chính phương án này. CuttingProposal neo
    // vào đúng MỘT trong hai (productionOrderId cho SKU cắt riêng, productionInvoiceId cho đợt
    // gộp) - quy ước ở tầng service, không có CHECK constraint, nên phải tự phân nhánh ở đây.
    //
    // Lọc thẳng `productionOrderId: proposal.productionOrderId` như trước là BUG THẬT: với phương
    // án của PI gộp trường đó luôn null, Prisma dịch thành `WHERE "productionOrderId" IS NULL` và
    // khớp MỌI phương án gộp khác trong hệ thống - duyệt nhóm A đá bay phương án đang chờ của
    // nhóm B không liên quan (tái hiện được bằng 2 nhóm gộp độc lập chạy song song).
    const siblingAnchor = proposal.productionOrderId
      ? { productionOrderId: proposal.productionOrderId }
      : proposal.productionInvoiceId
        ? { productionInvoiceId: proposal.productionInvoiceId }
        : null;

    // Hoist để đọc được SAU KHI transaction dưới đây commit (mục 7.4 changelog 2026-09-25/26) -
    // set bên trong nhánh "existingProposal"/"created" của khối gộp PurchaseProposal, đọc lại ở
    // notifyPurchaseProposalCreated() (best-effort, ngoài transaction).
    let purchaseProposalIdForNotify: bigint | undefined;
    let supersededIds: bigint[] = [];
    // Sự kiện báo người mua sau commit (nghiệp vụ 07/11): bỏ số mua khi nhu cầu giảm / nhu cầu giảm dưới số đã ký.
    const recomputeEvents: PurchaseRecomputeEvent[] = [];
    let recomputePiId: bigint | null = null;
    // Phôi đã xuất nhiều hơn nhu cầu mới (04/12/2026): báo Kế hoạch + thủ kho Phôi sau commit (STEEL_OVER_ISSUED).
    const overIssuedEvents: {
      materialId: bigint;
      warehouseId: bigint;
      issuedQty: number;
      neededQty: number;
      overQty: number;
    }[] = [];

    const updated = await this.prisma.$transaction(
      async (tx) => {
        // MH3 (rà soát 14/11/2026): khoá đề xuất mua của PI TRƯỚC mọi khoá khác của lượt duyệt.
        // Bước gộp dòng mua sắt ở dưới ghi đè số của dòng chưa ký, nên phải giữ khoá ký đơn
        // `purchase-proposal-mutate:<đề xuất>` (chung với Giám đốc ký, đơn đặt hàng, nhận hàng, đóng
        // phần thiếu) từ lúc đọc tới lúc ghi. Trước đây chỉ có khoá merge, lấy SAU khoá stock_quant;
        // thêm mutate ở chỗ đó sẽ khoá chéo với nhận hàng (nhận hàng: mutate → stock_quant). Thứ tự
        // chung với 3 nguồn mua ngoài sắt: merge → mutate → stock_quant → giữ chỗ. Lấy ngay đầu
        // transaction nên 2 lượt duyệt cùng PI xếp hàng từ đầu, không khoá dòng phương án của nhau.
        // C1 (16/11): khoá theo PI LUÔN lấy khi có PI (kể cả phương án không có dòng mua) - 2 lượt duyệt 2 phương án khác nhau
        // của cùng PI xếp hàng ở đây, để bước kiểm chiều dài cây dưới đây thấy lượt trước đã commit.
        const piLockedProposal = targetProductionInvoiceId
          ? await this.lockOpenPurchaseProposal(tx, targetProductionInvoiceId)
          : null;
        // 26/12/2026: khoá dòng lệnh ngay sau khoá mua, cùng thứ tự với đổi xưởng. Trước đây lượt duyệt khoá giữ chỗ rồi mới chạm dòng lệnh
        // (khoá ngoại), xuất sắt thì ngược lại - 2 bên chờ chéo, thủ kho nhận lỗi hệ thống.
        if (targetProductionInvoiceId) await lockPiForPlan(tx, targetProductionInvoiceId);

        // Khoá chính dòng phương án rồi ĐỌC LẠI trạng thái: kiểm tra DRAFT ở trên nằm ngoài
        // transaction nên là đọc-rồi-ghi kinh điển - 2 request duyệt cùng lúc đều thấy DRAFT, đều đi
        // tiếp, tạo 2 PurchaseProposal cho cùng một nhu cầu và trừ kho 2 lần. Từ đây mọi lượt duyệt
        // cùng một phương án bị xếp hàng, và khoá chỉ nhả khi bút toán kho phía dưới đã ghi xong.
        const [locked] = await tx.$queryRaw<{ status: CuttingProposalStatus }[]>`
        SELECT "status" FROM "cutting_proposals" WHERE "id" = ${bigId} FOR UPDATE
      `;
        if (!locked) {
          throw new NotFoundException(`Không tìm thấy phương án cắt ${id}`);
        }
        if (locked.status !== CuttingProposalStatus.DRAFT) {
          throw new ConflictException(notDraftMessage(locked.status, proposal.source));
        }
        if (
          targetProductionInvoiceId &&
          proposal.source === CutPlanSource.IMPORT &&
          !proposal.items?.length
        ) {
          await this.assertReimportStillValid(tx, proposal, targetProductionInvoiceId, recutSource);
        }
        if (targetProductionInvoiceId && opts.keepIfIssued) {
          const { _count } = await tx.productionInvoice.findUniqueOrThrow({
            where: { id: targetProductionInvoiceId },
            select: { _count: { select: { steelIssues: true } } },
          });
          if (_count.steelIssues > 0) {
            throw new ConflictException(
              'lệnh đã xuất sắt trong lúc đang tính: tổ cắt cắt hết theo phương án cũ',
            );
          }
        }
        // C1 (16/11): kiểm LẠI xung đột chiều dài cây dưới khoá PI - lần kiểm ở trên nằm ngoài transaction, 2 SKU cùng PI duyệt
        // cùng lúc đều thấy "chưa ai chốt" rồi cùng chốt 2 cỡ cây khác nhau cho 1 loại sắt.
        const lengthConflictInTx = await this.findConflictingStockLengthReason(
          bigId,
          targetProductionInvoiceId,
          tx,
        );
        if (lengthConflictInTx) {
          throw new ConflictException(
            `Không duyệt được phương án cắt ${id}: ${lengthConflictInTx}`,
          );
        }

        // siblingAnchor null = phương án không neo vào đâu (dữ liệu hỏng, không sinh ra được qua
        // requestForOrder/requestForInvoice) - không có "anh em" nào để xác định, thà bỏ qua bước
        // supersede còn hơn quét trúng toàn bộ bảng.
        if (siblingAnchor) {
          // Cần biết ĐÚNG id của từng phương án bị supersede để giải phóng giữ chỗ của nó (B4 Đợt
          // 3b, lỗ #4) - updateMany() không trả lại danh sách id đã đổi, nên tách findMany trước.
          // Số lượng "anh em" thực tế gần như luôn 0-1, chi phí thêm 1 query không đáng kể.
          const superseded = await tx.cuttingProposal.findMany({
            where: {
              ...siblingAnchor,
              id: { not: bigId },
              // Cả lượt tính lỗi / treo (26/12/2026): để lại thì dòng đó nằm mãi ở "Cần xử lý" dù lệnh đã có phương án mới.
              OR: [
                {
                  status: {
                    in: [
                      CuttingProposalStatus.DRAFT,
                      CuttingProposalStatus.APPROVED,
                      CuttingProposalStatus.FAILED,
                    ],
                  },
                },
                // 29/12/2026: bảng nhập từ tool là ý mới nhất của người làm. Để lượt ERP đang tính chạy tiếp thì nó xong sau sẽ đè lên.
                proposal.source === CutPlanSource.IMPORT
                  ? { status: CuttingProposalStatus.CALCULATING }
                  : this.staleCalculatingWhere(),
              ],
            },
            select: { id: true },
          });
          if (superseded.length > 0) {
            await tx.cuttingProposal.updateMany({
              where: { id: { in: superseded.map((s) => s.id) } },
              data: { status: CuttingProposalStatus.SUPERSEDED },
            });
            supersededIds = superseded.map((s) => s.id);
            // PHẢI release TRƯỚC bước tính available của chính lượt duyệt đang chạy (dưới đây) -
            // nếu không, "Tính lại" sẽ không thấy được phần tồn/hàng-đang-chờ-về mà phương án cũ
            // đang giữ, báo thiếu và đi mua trùng oan (mục 13.4 lỗ #4). Không hoàn phần đã tiêu
            // (consumedQty) - sắt đã rời kho vật lý thật, không có gì để trả lại.
            for (const s of superseded) {
              await this.stockReservationsService.releaseByRef(tx, {
                refType: StockReservationRefType.CUTTING_PROPOSAL,
                refId: s.id.toString(),
              });
              // Câu 14a: đoạn dư phương án cũ đã lấy từ kho trả về phần dư chung (phương án mới lấy lại ở dưới nếu cần).
              if (this.segmentStock) {
                await this.segmentStock.releaseProposalAllocations(tx, s.id, actorUserId);
              }
            }
          }
        }

        // L2 mức 2 (2026-08-27): chốt quyền phủ các SKU trước khi ghi bất cứ gì có hệ quả tiền bạc
        // (giữ chỗ tồn / đề xuất mua). Chạy SAU bước supersede ở trên - "Tính lại" phải được phép
        // chuyển chủ từ phương án vừa bị đánh SUPERSEDED. Xem doc comment model CuttingPlanCoverage.
        await this.claimCuttingPlanCoverage(tx, bigId, proposal);

        // Câu 14a + mục 2 (nghiệp vụ 24/11/2026): giữ thật phần đoạn dư lượt tính đã trừ khỏi nhu cầu. Không còn đủ (lệnh khác vừa lấy)
        // thì không duyệt được - phải Tính lại (giống cây lẻ CS2).
        await this.allocateSegmentStockUse(
          tx,
          bigId,
          proposal.requestParams,
          targetProductionInvoiceId,
          actorUserId,
          recutSource,
        );

        const result = await tx.cuttingProposal.update({
          where: { id: bigId },
          data: {
            status: CuttingProposalStatus.APPROVED,
            approvedAt: new Date(),
            approvedById: actorUserId,
            errorMessage: null, // xem markPreSolvedApproveFailed
          },
          include: LIST_INCLUDE,
        });

        const consumptions: {
          materialId: bigint;
          consumeQty: number;
          warehouseId: bigint;
          bestStockLengthMm: number | null;
          /** CS2: dòng cây lẻ (khác chiều dài mua) - khoá giữ chỗ có chiều dài để không trùng dòng cây mua. */
          leftover: boolean;
        }[] = [];

        // 26/12/2026: loại sắt chỉ SKU bị huỷ dùng thì phương án mới không có dòng nào, dòng mua cũ không được tính lại.
        const droppedSteel =
          opts.lowerSignedOnDrop && piLockedProposal
            ? await this.droppedSteelGroups(tx, {
                productionInvoiceId: targetProductionInvoiceId!,
                items: piLockedProposal.items,
                plannedMaterialIds: new Set(buyableLines.map((l) => l.materialId)),
              })
            : [];
        for (const d of droppedSteel) {
          warehouseByMaterialId.set(d.materialId, d.warehouse);
          warehouseCodeById.set(d.warehouse.warehouseId, d.warehouse.warehouseCode);
          materialCodeById.set(d.materialId, d.code);
          materialNameById.set(d.materialId, d.name);
        }
        // Khoá giữ chỗ sắt của lệnh TRƯỚC vòng khoá stock_quant ở dưới: xuất sắt cũng khoá giữ chỗ rồi mới tới tồn.
        const steelHolds =
          opts.lowerSignedOnDrop && targetProductionInvoiceId != null
            ? await this.lockSteelHolds(tx, targetProductionInvoiceId)
            : [];
        const holdQuota = new Map<string, HoldQuota>();
        const plannedOf = new Map<bigint, ReadonlyMap<number, number>>();
        const hasSteelWork = buyableLines.length > 0 || droppedSteel.length > 0;
        const existingProposal = hasSteelWork ? piLockedProposal : null;

        if (hasSteelWork) {
          const netByMaterial = new Map<bigint, SteelNetInfo>();
          const items: {
            materialId: bigint;
            buyQty: number;
            actualStock: number;
            /** Số cây chiều dài mua theo phương án (in cột "Số lượng theo Định mức" của phiếu đề xuất, 23/11). */
            requiredQty: number;
            stockLengthMm: number | null;
            receiveWarehouseCode?: string;
          }[] = [];
          // Gộp dòng theo (vật tư, chiều dài mua): 1 phương án thường chỉ có 1 dòng / vật tư, nhưng nếu có >1 dòng cùng vật tư và
          // chiều dài mua thì nhu cầu ròng tính 1 LẦN cho cả nhóm (tính theo từng dòng sẽ trừ cùng phần đã xuất / đang giữ 2 lần).
          const lineGroups = new Map<
            string,
            { materialId: bigint; purchaseLengthMm: number; lines: typeof buyableLines }
          >();
          for (const line of buyableLines) {
            const purchaseLengthMm = line.bestStockLengthMm ?? 0;
            const key = `${line.materialId}:${purchaseLengthMm}`;
            const group = lineGroups.get(key) ?? {
              materialId: line.materialId,
              purchaseLengthMm,
              lines: [],
            };
            group.lines.push(line);
            lineGroups.set(key, group);
          }
          for (const { materialId, purchaseLengthMm } of droppedSteel) {
            lineGroups.set(`${materialId}:${purchaseLengthMm}`, {
              materialId,
              purchaseLengthMm,
              lines: [],
            });
          }
          // Khoá theo THỨ TỰ materialId tăng dần, không theo thứ tự dòng trong phương án: 2 phương
          // án gộp chạm cùng 2 loại sắt theo thứ tự ngược nhau sẽ khoá chéo và deadlock. Thứ tự
          // khoá nhất quán toàn hệ thống là cách chuẩn để loại hẳn ca đó.
          const orderedGroups = [...lineGroups.values()].sort((a, b) =>
            a.materialId < b.materialId
              ? -1
              : a.materialId > b.materialId
                ? 1
                : a.purchaseLengthMm - b.purchaseLengthMm,
          );
          for (const group of orderedGroups) {
            const { materialId, purchaseLengthMm } = group;
            const { warehouseId, receiveWarehouseCode } = warehouseByMaterialId.get(materialId)!;
            const plannedBars = targetProductionInvoiceId
              ? await this.loadPlannedBars(tx, targetProductionInvoiceId, materialId)
              : null;
            if (plannedBars) plannedOf.set(materialId, plannedBars);
            // Khoá dòng stock_quant liên quan trong lúc tính "tồn khả dụng" - chặn 2 phương án
            // cắt cùng vật tư được duyệt gần như đồng thời cùng đọc thấy 1 số dư (giống pattern
            // WarehouseTransfersService.createTransfer()). Khoá này CHỈ có tác dụng vì bút toán
            // trừ kho nằm trong cùng transaction ở dưới - trigger trg_sync_stock_quant cập nhật
            // stock_quant lúc INSERT stock_ledger, nên nếu bút toán ra ngoài transaction thì khoá
            // đã nhả trước khi số dư kịp đổi và lượt duyệt kế tiếp vẫn đọc thấy số cũ.
            // C2 (16/11): stock_quant là 1 dòng/(kho, vật tư, chiều dài, QUY CÁCH) - chỉ đọc đúng ô quy cách rỗng (sắt không
            // mang quy cách; xuất sắt / giữ chỗ cũng chỉ đi ô này).
            //
            // CS2 (nghiệp vụ 20/11/2026): dòng có thể cắt cả cây lẻ đang có ở kho Phôi (chiều dài khác chiều dài mua) lẫn cây
            // chiều dài mua - đọc tồn + giữ chỗ theo TỪNG chiều dài (khoá theo chiều dài tăng dần, thứ tự nhất quán).
            //   - Chiều dài mua (bestStockLengthMm): nhu cầu ròng theo từng cây (đã xuất / đang giữ / đang về / tồn tự do), thiếu thì mua.
            //   - Cây lẻ: bộ giải đã giới hạn đúng số cây đang có lúc tính; lúc duyệt không còn đủ (đã bị lệnh khác giữ /
            //     xuất mất) thì KHÔNG mua bù cây lẻ (Mua hàng chỉ mua 1 chiều dài/loại sắt) - báo KHSX tính lại. Cây lệnh đã mua ở
            //     dài đó (29/12/2026, nhập lại bảng đổi cây mua) đang giữ sẵn thì dùng, chỉ giữ thêm phần thiếu.
            const barsByLength = new Map<number, number>();
            for (const line of group.lines) {
              const own = new Map(barsByLengthOfLine.get(line.id) ?? []);
              // Phần cây chưa gán được chiều dài nào (dòng thiếu chiều dài mua / kiểu cắt) tính theo chiều dài mua như trước.
              const splitBars = [...own.values()].reduce((t, n) => t + n, 0);
              own.set(
                purchaseLengthMm,
                (own.get(purchaseLengthMm) ?? 0) + Math.max(0, line.totalBars! - splitBars),
              );
              for (const [lengthMm, n] of own) {
                barsByLength.set(lengthMm, (barsByLength.get(lengthMm) ?? 0) + n);
              }
            }
            // Loại sắt phương án mới không dùng: vẫn đọc ô chiều dài của dòng mua, nhu cầu lấy từ mọi phương án còn hiệu lực.
            if (!barsByLength.has(purchaseLengthMm)) barsByLength.set(purchaseLengthMm, 0);
            let onHand = 0;
            let buyQty = 0;
            const requiredBars = barsByLength.get(purchaseLengthMm) ?? 0;
            for (const [lengthMm, bars] of [...barsByLength].sort((x, y) => x[0] - y[0])) {
              const locked = await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
              SELECT "qty" FROM "stock_quant"
              WHERE "warehouseId" = ${warehouseId} AND "materialId" = ${materialId}
                AND "stockLengthMm" = ${lengthMm} AND "spec" = ''
              FOR UPDATE
            `;
              const lengthOnHand = Math.floor(locked[0]?.qty.toNumber() ?? 0);
              if (lengthMm === purchaseLengthMm) {
                onHand = lengthOnHand;
                // B4 Đợt 2: tồn tự do = onHand trừ phần đã giữ chỗ bởi phương án khác (kể cả từ luồng chuyển kho).
                const freeAvailable = await this.stockReservationsService.getAvailableQty(
                  tx,
                  warehouseId,
                  materialId,
                  lengthOnHand,
                  lengthMm,
                );
                const net = targetProductionInvoiceId
                  ? await this.loadSteelNetRequirement(tx, {
                      productionInvoiceId: targetProductionInvoiceId,
                      materialId,
                      warehouseId,
                      purchaseLengthMm,
                      plannedBars: plannedBars!,
                      freeAvailable,
                      useFreeBeforeOnOrder: !!opts.lowerSignedOnDrop,
                    })
                  : null;
                // Không neo PI nào (dữ liệu hỏng): không có "cả lệnh" để trừ, tính theo đúng số cây của lượt duyệt này.
                const takeFromFree = net ? net.takeFromFree : Math.min(bars, freeAvailable);
                buyQty = net ? net.toBuy : bars - takeFromFree;
                if (net) {
                  netByMaterial.set(materialId, net);
                  holdQuota.set(barKey(materialId, lengthMm), {
                    left: Math.max(0, net.gross - net.issued),
                    warehouseIds: net.heldWarehouseIds,
                  });
                }
                if (takeFromFree > 0) {
                  consumptions.push({
                    materialId,
                    consumeQty: takeFromFree,
                    warehouseId,
                    bestStockLengthMm: lengthMm,
                    leftover: false,
                  });
                }
                continue;
              }
              if (bars <= 0) continue;
              const cell = { materialId, warehouseId, lengthMm };
              const { need, held } = targetProductionInvoiceId
                ? await this.loadOddBarNeed(tx, {
                    ...cell,
                    productionInvoiceId: targetProductionInvoiceId,
                    planned: plannedBars!.get(lengthMm) ?? bars,
                  })
                : { need: bars, held: 0 };
              const usable = await this.stockReservationsService.getAvailableQty(
                tx,
                warehouseId,
                materialId,
                lengthOnHand,
                lengthMm,
                targetProductionInvoiceId ?? undefined,
              );
              if (need > usable) {
                const code = materialCodeById.get(materialId) ?? materialId.toString();
                throw new ConflictException(
                  `Phương án cần ${need} cây lẻ ${lengthMm} mm của ${code}, kho ${warehouseCodeById.get(warehouseId) ?? warehouseId} chỉ còn ${usable} cây lệnh này dùng được - ${recutHintOr(
                    recutSource,
                    'bấm Tính lại để bộ giải dùng đúng số cây lẻ đang có',
                  )}`,
                );
              }
              holdQuota.set(barKey(materialId, lengthMm), {
                left: need,
                warehouseIds: new Set([warehouseId]),
              });
              if (need > held) {
                consumptions.push({
                  materialId,
                  consumeQty: need - held,
                  warehouseId,
                  bestStockLengthMm: lengthMm,
                  leftover: true,
                });
              }
            }

            // actualStock vẫn là TỒN VẬT LÝ THẬT (onHand) - không đổi ý nghĩa field này sang
            // "khả dụng". Đây là số hiển thị cho người xem (audit "lúc duyệt kho có bao nhiêu cây
            // thật"); available chỉ dùng nội bộ để tính consumeQty/buyQty ở trên.
            //
            // stockLengthMm copy NGUYÊN VĂN từ chính dòng phương án - Mua hàng PHẢI biết đặt cây
            // dài bao nhiêu (2026-08-26, sau khi mở lại auto_scan: có thể ra chiều dài đặt riêng
            // khác 6000mm, xem lengthSource trên CuttingProposalLine để phân biệt fixed/scan).
            items.push({
              materialId,
              buyQty,
              actualStock: onHand,
              requiredQty: group.lines.length
                ? requiredBars
                : (netByMaterial.get(materialId)?.gross ?? 0),
              stockLengthMm: group.lines.length
                ? group.lines[0].bestStockLengthMm
                : purchaseLengthMm,
              // Chỉ ghi khi khác kho mặc định (Đợt 7: lệnh xưởng Phước An).
              ...(receiveWarehouseCode ? { receiveWarehouseCode } : {}),
            });
            // 04/12/2026: buyBars = số cây phải mua thêm tính ở LƯỢT DUYỆT NÀY (không còn là phần đóng góp cộng dồn giữa các
            // phương án - nhu cầu ròng tính lại từ số cây của mọi phương án, xem loadSteelNetRequirement). Dòng đầu của nhóm giữ số,
            // các dòng còn lại của nhóm 0.
            for (const [index, line] of group.lines.entries()) {
              await tx.cuttingProposalLine.update({
                where: { id: line.id },
                data: { buyBars: index === 0 ? buyQty : 0 },
              });
            }
          }

          // Nếu tồn hiện có đã đủ (buyQty=0) cho 1 dòng thì không có gì để mua dòng đó - tạo/set
          // thẳng item.status=PURCHASED thay vì NEW ngay từ đầu (không đợi receiveItem()), nếu
          // không dòng đó sẽ kẹt vĩnh viễn ở NEW chờ báo giá vô ích: NhapKhoPage tự hiện "Đã nhận
          // đủ" ngay (receivedQty 0 >= buyQty 0) nên không có nút xác nhận nào để bấm mà tự
          // receiveItem() lên PURCHASED được (phát hiện qua e2e/golden-path.spec.ts khi tồn kho
          // tích luỹ đủ qua nhiều lần chạy demo, D.p7-zero-buyqty-stuck).
          // warehouseCode cấp cả đề xuất giờ CHỈ mang tính tóm tắt/hiển thị (lấy theo dòng đầu tiên)
          // - nguồn xác thực thật để nhập hàng là PurchaseProposalItem.materialId -> Material.
          // warehouseId, xem PurchaseProposalsService.receiveItem(). Hiện luôn trùng 1 kho vì
          // bộ giải chỉ tính vật tư sắt, nhưng KHÔNG còn là giả định cứng của code.
          // Gộp vào ĐÚNG 1 PurchaseProposal/PI (2026-08-25, chốt lại yêu cầu thực tế "Sếp/PM"): cả 3
          // nguồn (sắt, VTTP, tiêu hao) CÙNG GHI vào 1 đề xuất duy nhất, Mua hàng chỉ thấy ĐÚNG 1 form
          // cho cả PI. `existingProposal` đã tìm + khoá ở ĐẦU transaction (MH3, xem trên), dưới khoá
          // merge theo PI dùng CHUNG với 3 nguồn mua ngoài sắt để không nguồn nào cùng lúc miss-tìm rồi
          // tạo trùng. Đề xuất "còn mở" = mọi trạng thái trừ PURCHASED, không chỉ NEW: rollup rời NEW
          // ngay khi 1 dòng được báo giá, lọc cứng NEW thì nguồn sau không thấy đề xuất vừa tạo và tự
          // tạo đề xuất thứ 2, phá "1 PI = 1 form".

          // 04/12/2026: nhu cầu mua RÒNG tính theo từng cây (steel-net-requirement.util) - mỗi cây sắt của lệnh nằm đúng 1 ngăn:
          // đã xuất / đang giữ / đang về / tồn tự do / phải mua (xem loadSteelNetRequirement). `buyQty` của từng dòng trong `items`
          // đã là số phải mua THÊM của lượt này; dòng đã ký (PURCHASING) và đã nhận không bị đụng.
          // Nhu cầu tụt xuống dưới số ĐÃ KÝ (PURCHASING): không sửa dòng đã ký, báo người mua + Giám đốc.
          recomputePiId = targetProductionInvoiceId ?? null;
          for (const [materialId, n] of netByMaterial) {
            if (n.demandDropped) {
              recomputeEvents.push({
                materialId,
                demandDropped: {
                  neededQty: n.neededFromSigned + n.receivedOfSigned,
                  signedQty: n.signedEffective,
                },
                signedLines: n.signedLines,
                needQty: n.toBuy,
              });
            } else {
              // Không còn "nhu cầu giảm" -> đóng thông báo cũ (04/12/2026), trừ khi hàng đã ký vẫn đang về thừa (25/12/2026).
              recomputeEvents.push({
                materialId,
                overSigned:
                  n.signedDue > n.neededFromSigned
                    ? {
                        neededQty: n.neededFromSigned + n.receivedOfSigned,
                        signedQty: n.signedEffective,
                        idle: n.needFromOrders === 0,
                      }
                    : null,
                signedLines: n.signedLines,
                needQty: n.toBuy,
              });
            }
            if (n.overIssued > 0) {
              overIssuedEvents.push({
                materialId,
                warehouseId: warehouseByMaterialId.get(materialId)!.warehouseId,
                issuedQty: n.issued,
                neededQty: n.gross,
                overQty: n.overIssued,
              });
            }
          }

          // Huỷ lệnh câu 5: hạ buyQty dòng sắt ĐÃ KÝ (PURCHASING) về nhu cầu mới (cộng phần đã nhận), không dưới số đã
          // nhận; hàng về vượt thành tồn chung, "Đóng phần thiếu" không mua bù. Chỉ khi luồng huỷ yêu cầu.
          // Lỗi C (07/12/2026): dòng mua GỘP tồn chung (sharedPool - chốt / pat của cả xưởng) nằm chung đề xuất của lệnh nhưng
          // không thuộc lệnh. Sắt phi vừa cắt đoạn vừa là nguyên liệu chốt (SAT-006/007/013) nên cùng materialId - lượt sắt theo
          // lệnh phải bỏ qua dòng đó, nếu không sẽ ghi đè số mua gộp hoặc tính nó là hàng đang về của lệnh.
          const ownItems = existingProposal
            ? existingProposal.items.filter((x) => !x.sharedPool)
            : [];
          if (existingProposal) {
            for (const [materialId, n] of netByMaterial) {
              const signedLines = ownItems.filter(
                (x) =>
                  x.materialId === materialId && x.status === PurchaseProposalStatus.PURCHASING,
              );
              if (signedLines.length === 0) continue;
              const [usable, oldLength] = splitByBarLength(signedLines, n.purchaseLengthMm).map(
                (part) => part.map((x) => toRecomputeItem(x)),
              );
              const receivedOf = (part: typeof usable) =>
                part.reduce((sum, x) => sum + x.receivedQty, 0);
              // Huỷ SKU: đích hạ = phần đơn đang về còn cần (sau khi dùng tồn tự do trước) + phần đã nhận.
              let writes = opts.lowerSignedOnDrop
                ? planSignedLowering(usable, n.onOrderKept + receivedOf(usable))
                : [];
              // 26/12/2026: nhu cầu tăng mà phần đặt dư đã đủ che thì ghi vào số cần, nếu không hàng về chỉ giữ cho lệnh tới số cũ.
              if (writes.length === 0) {
                writes = planSignedRaising(
                  usable,
                  opts.lowerSignedOnDrop ? n.onOrderKept : Math.min(n.remainingNeed, n.onOrder),
                );
              }
              if (opts.lowerSignedOnDrop) {
                writes.push(...planSignedLowering(oldLength, receivedOf(oldLength)));
              }
              await applySignedLowering(tx, writes);
            }
          }

          if (existingProposal) {
            // Đề xuất chung đã có sẵn (do VTTP/tiêu hao tạo trước, hoặc từ 1 lượt "Tính lại" cắt
            // sắt trước đó chưa bị Mua hàng xử lý) - ghi đúng các dòng sắt vào đó, không tạo bản ghi
            // mới. cuttingProposalId luôn trỏ về phương án cắt MỚI NHẤT vừa duyệt (ghi đè phương án
            // cũ nếu có - phương án cũ đã bị đánh SUPERSEDED ở trên rồi).
            const detachedOrderIds: (bigint | null)[] = [];
            for (const it of items) {
              const planned = it.buyQty;
              // Tách bạch ĐƠN KẾ HOẠCH (dòng NEW, chưa ai động vào - được phép ghi đè tự do) với
              // ĐƠN ĐÃ CHỐT (QUOTING trở đi - người mua đang báo giá/đã đặt tiền, TUYỆT ĐỐI không
              // sửa). `planned` (= số phải mua thêm, xem loadSteelNetRequirement) đã trừ sẵn phần đã xuất / đang giữ /
              // đang về, nên ở đây chỉ còn việc ghi nó vào đúng dòng kế hoạch. Mỗi vật tư tối đa 1 dòng NEW.
              // Dòng CHƯA ký (NEW/QUOTING/SUBMITTED/REJECTED) nhận phần kế hoạch; dòng ĐÃ ký (PURCHASING)/PURCHASED không đụng.
              // Nhiều dòng chưa ký cùng vật tư thì chia như hàng ngoài sắt (26/12/2026) để tổng đúng bằng phần kế hoạch.
              const unsignedLines = sortItemsById(ownItems).filter(
                (x) => x.materialId === it.materialId && isUnsignedStatus(x.status),
              );
              const split = splitUnsigned(
                unsignedLines.map((x) => toRecomputeItem(x)),
                planned,
                true,
              );
              const plannedLine = unsignedLines.find((x) => x.id === split.update?.itemId);
              // Cỡ cây / kho nhận theo phương án mới cho cả các dòng chưa ký khác còn phải mua.
              const lengthData = {
                stockLengthMm: it.stockLengthMm,
                ...(it.receiveWarehouseCode
                  ? { receiveWarehouseCode: it.receiveWarehouseCode }
                  : {}),
              };
              detachedOrderIds.push(
                ...(
                  await applyOtherUnsignedWrites(tx, split.otherUpdates, unsignedLines, (w) =>
                    w.buyQty > 0 ? lengthData : {},
                  )
                ).map((orderId) => orderId ?? null),
              );
              for (const x of unsignedLines) {
                const untouched =
                  x !== plannedLine && !split.otherUpdates.some((w) => w.itemId === x.id);
                const stale =
                  x.stockLengthMm !== it.stockLengthMm ||
                  (!!it.receiveWarehouseCode && x.receiveWarehouseCode !== it.receiveWarehouseCode);
                if (untouched && stale && toRecomputeItem(x).buyQty > 0) {
                  await tx.purchaseProposalItem.update({
                    where: { id: x.id },
                    data: lengthData,
                  });
                }
              }
              const anyLine = ownItems.find((x) => x.materialId === it.materialId);

              // L3 (2026-08-26): stockLengthMm PHẢI đi kèm mọi đường ghi - thiếu thì dòng sắt của
              // SKU thứ 2 trở đi mất cỡ cây và Mua hàng đặt nhầm về 6000mm mặc định. An toàn ghi
              // thẳng it.stockLengthMm vì approve() đã chặn từ trước (findConflictingStockLengthReason,
              // L7) mọi ca 2 SKU cùng loại sắt chốt 2 cỡ cây khác nhau.
              // Nhu cầu giảm mà người mua đã tăng số mua: bỏ orderQty, báo nhập lại (nghiệp vụ 07/11).
              if (split.orderQtyReset) {
                recomputeEvents.push({
                  materialId: it.materialId,
                  orderQtyReset: split.orderQtyReset,
                  needQty: planned,
                });
              }
              if (plannedLine) {
                const write = split.update!;
                const isCovered = write.toPurchased;
                if (isCovered) detachedOrderIds.push(plannedLine.supplierOrderId); // MUA5 19/11
                // Dòng mua lại phần thiếu giữ cách ghi định mức riêng (đúng phần của dòng).
                const basis = lineBasisOf(plannedLine, write.buyQty, {
                  actualStock: it.actualStock,
                  appliedWastePct: 0,
                  requiredQty: it.requiredQty,
                });
                await tx.purchaseProposalItem.update({
                  where: { id: plannedLine.id },
                  data: {
                    buyQty: write.buyQty,
                    ...(write.clearOrderQty ? { orderQty: null } : {}),
                    actualStock: basis.actualStock,
                    requiredQty: basis.requiredQty,
                    stockLengthMm: it.stockLengthMm,
                    ...(it.receiveWarehouseCode
                      ? { receiveWarehouseCode: it.receiveWarehouseCode }
                      : {}),
                    // Đủ tồn: đóng dòng và rời khỏi đơn đặt hàng nháp nếu đang nằm trong đơn (13/11/2026).
                    ...(isCovered
                      ? {
                          status: PurchaseProposalStatus.PURCHASED,
                          purchasedAt: new Date(),
                          supplierOrderId: null,
                        }
                      : {}),
                  },
                });
              } else if (!anyLine) {
                // Vật tư này chưa có dòng nào trong đề xuất - tạo mới. planned=0 vẫn tạo dòng (đóng
                // hồ sơ luôn) để Mua hàng THẤY được là vật tư này đã xét và không phải mua gì, thay
                // vì biến mất khỏi form không dấu vết. Đặt PURCHASED ngay thay vì NEW: dòng buyQty=0
                // để NEW sẽ kẹt vĩnh viễn chờ báo giá vô ích - NhapKhoPage tự hiện "Đã nhận đủ"
                // (receivedQty 0 >= buyQty 0) nên không có nút nào bấm để đẩy nó lên PURCHASED
                // (D.p7-zero-buyqty-stuck, phát hiện qua e2e/golden-path.spec.ts).
                const isCovered = planned === 0;
                await tx.purchaseProposalItem.create({
                  data: {
                    proposalId: existingProposal.id,
                    materialId: it.materialId,
                    buyQty: planned,
                    actualStock: it.actualStock,
                    requiredQty: it.requiredQty,
                    stockLengthMm: it.stockLengthMm,
                    ...(it.receiveWarehouseCode
                      ? { receiveWarehouseCode: it.receiveWarehouseCode }
                      : {}),
                    status: isCovered
                      ? PurchaseProposalStatus.PURCHASED
                      : PurchaseProposalStatus.NEW,
                    purchasedAt: isCovered ? new Date() : undefined,
                  },
                });
              } else if (planned > 0) {
                // Vật tư đã có dòng nhưng TẤT CẢ đều đã chốt (PURCHASED/QUOTING/...) mà vẫn còn
                // thiếu - tách dòng kế hoạch MỚI cho đúng phần thiếu, đi lại từ đầu quy trình báo
                // giá. KHÔNG âm thầm sửa số trên dòng đã chốt (2026-08-26, lỗ #6: ghi đè buyQty của
                // dòng PURCHASED làm phần thiếu biến mất khỏi hàng đợi vĩnh viễn vì activeOnly lọc
                // bỏ PURCHASED).
                await tx.purchaseProposalItem.create({
                  data: {
                    proposalId: existingProposal.id,
                    materialId: it.materialId,
                    buyQty: planned,
                    actualStock: it.actualStock,
                    requiredQty: it.requiredQty,
                    stockLengthMm: it.stockLengthMm,
                    ...(it.receiveWarehouseCode
                      ? { receiveWarehouseCode: it.receiveWarehouseCode }
                      : {}),
                    status: PurchaseProposalStatus.NEW,
                  },
                });
              }
              // planned === 0 và đã có dòng chốt phủ đủ -> không cần làm gì.
            }
            await cancelEmptiedDraftOrders(tx, detachedOrderIds);
            await tx.purchaseProposal.update({
              where: { id: existingProposal.id },
              data: { cuttingProposalId: bigId },
            });
            await recomputeProposalStatus(tx, existingProposal.id);
            purchaseProposalIdForNotify = existingProposal.id;
          } else {
            const created = await tx.purchaseProposal.create({
              data: {
                cuttingProposalId: bigId,
                productionInvoiceId: targetProductionInvoiceId ?? undefined,
                warehouseCode: warehouseByMaterialId.get(buyableLines[0].materialId)!.warehouseCode,
                items: {
                  create: items.map((it) => {
                    // Chưa có đề xuất "còn mở" nào, NHƯNG có thể đã có đề xuất ĐÃ ĐÓNG (PURCHASED)
                    // của cùng PI mua trước đó - `buyQty` đã trừ phần đó (hàng đã về nằm ở đang giữ / đã xuất / tồn
                    // tự do, netting soi MỌI đề xuất của PI), nếu không sẽ mua lại lần 2 đúng số đã mua.
                    const planned = it.buyQty;
                    const isCovered = planned === 0;
                    return {
                      ...it,
                      buyQty: planned,
                      status: isCovered
                        ? PurchaseProposalStatus.PURCHASED
                        : PurchaseProposalStatus.NEW,
                      purchasedAt: isCovered ? new Date() : undefined,
                    };
                  }),
                },
              },
            });
            await recomputeProposalStatus(tx, created.id);
            purchaseProposalIdForNotify = created.id;
          }
        }
        if (steelHolds.length > 0) {
          await this.releaseUnneededHolds(tx, {
            productionInvoiceId: targetProductionInvoiceId!,
            holds: steelHolds,
            quota: holdQuota,
            plannedOf,
            supplyOf: warehouseByMaterialId,
          });
        }

        // B4 Đợt 2 (mục 13 changelog 2026-08-15): approve() KHÔNG còn trừ tồn thật (StockLedger) -
        // chỉ GIỮ CHỖ. Tồn vật lý chỉ giảm khi SteelIssuesService.create() ghi nhận Phôi thực sự
        // lấy sắt (xem STEEL_ISSUE_RESERVATION_CUTOVER ở đó cho cách xử lý phương án đã duyệt
        // TRƯỚC mốc đổi này - những phương án đó đã bị trừ tồn theo cơ chế CŨ, không được trừ lần 2).
        // Việc đọc tồn - quyết định consumeQty - ghi giữ chỗ vẫn nằm trọn trong 1 khoá, 1 commit như
        // trước (lý do giữ FOR UPDATE ở trên không đổi: 2 phương án cùng vật tư duyệt gần nhau vẫn
        // phải xếp hàng, chỉ là phần "ăn" giờ là giữ chỗ thay vì trừ tồn thẳng).
        for (const {
          materialId,
          consumeQty,
          warehouseId,
          bestStockLengthMm,
          leftover,
        } of consumptions) {
          await this.stockReservationsService.reserve(
            {
              warehouseId,
              materialId,
              qty: consumeQty,
              refType: StockReservationRefType.CUTTING_PROPOSAL,
              refId: bigId.toString(),
              // L5 (2026-08-26): gắn PI thật lên dòng giữ chỗ - StockReservationsService dùng để
              // gộp dòng này vào đúng "pool" khi credit (hàng mua về)/drain (Phôi xuất), xem
              // loadPool(). undefined khi phương án không neo PI nào (dữ liệu hỏng, ca cực hiếm).
              productionInvoiceId: targetProductionInvoiceId ?? undefined,
              createdById: actorUserId ?? undefined,
              // Chiều dài cây của lần giữ chỗ này (2026-09-05; CS2 20/11: 1 dòng giữ chỗ / chiều dài - cây lẻ và cây mua tách
              // riêng). Pool vẫn rút theo tổng số cây (length-agnostic); xuất sắt tự chặn số cây theo từng chiều dài
              // (SteelIssuesService.prepareIssue).
              stockLengthMm: bestStockLengthMm ?? 0,
              // Review IT 21/11: cây lẻ cùng vật tư với cây mua -> khoá riêng theo chiều dài, nếu không reserve() trả lại dòng
              // của lần trước và phần giữ thứ 2 mất lặng lẽ. Dòng cây mua giữ khoá dạng cũ.
              lengthKeyed: leftover,
            },
            tx,
          );
        }

        return result;
      },
      // Mặc định 5s của Prisma là quá sát: FOR UPDATE có thể phải CHỜ transaction khác nhả khoá
      // (đúng ca ta vừa dựng ra), cộng thêm N bút toán + trigger stock_quant cho phương án gộp
      // nhiều loại sắt. Cùng mức với các thao tác mua hàng giữ chung khoá đề xuất (26/12/2026).
      PURCHASE_TX_OPTIONS,
    );

    if (recomputePiId != null && recomputeEvents.length > 0) {
      await emitPurchaseRecomputeNotifications(
        this.prisma,
        this.notifications,
        recomputePiId,
        recomputeEvents,
        actorUserId,
      );
    }
    if (purchaseProposalIdForNotify != null) {
      await notifyPurchaseProposalCreated(
        this.prisma,
        this.notifications,
        purchaseProposalIdForNotify,
        actorUserId,
      );
    }

    // Đã duyệt phương án cắt mới cho lệnh -> "giữ phương án cũ sau khi huỷ SKU" (cần KHSX xem) và "lượt tính bị ngắt do khởi động
    // lại" (Admin / KHSX bấm Tính lại) hết đúng (04/12/2026). Best-effort.
    if (targetProductionInvoiceId != null) {
      try {
        await this.notifications.resolve({
          entityType: 'PRODUCTION_INVOICE',
          entityId: targetProductionInvoiceId.toString(),
          types: ['PO_CANCEL_REPLAN_KEPT', 'CUTTING_SOLVE_INTERRUPTED'],
        });
      } catch (error) {
        this.logger.error(
          `Không đóng được PO_CANCEL_REPLAN_KEPT / CUTTING_SOLVE_INTERRUPTED (lệnh ${targetProductionInvoiceId}): ${(error as Error).message}`,
        );
      }
      await this.closeApproveFailedNotice({
        productionOrderId: null,
        productionInvoiceId: targetProductionInvoiceId,
      });
    }

    // Phôi đã xuất nhiều hơn nhu cầu mới: phần dư ở tổ Phôi, không mua thêm - báo Kế hoạch + thủ kho Phôi (04/12/2026). Best-effort.
    if (targetProductionInvoiceId != null && overIssuedEvents.length > 0) {
      try {
        const pi = await this.prisma.productionInvoice.findUnique({
          where: { id: targetProductionInvoiceId },
          select: { code: true },
        });
        if (pi) {
          for (const ev of overIssuedEvents) {
            const warehouseCode = warehouseCodeById.get(ev.warehouseId);
            await this.notifications.emit('STEEL_OVER_ISSUED', {
              entityId: targetProductionInvoiceId.toString(),
              actorId: actorUserId ?? undefined,
              dedupeKey: `STEEL_OVER_ISSUED:${targetProductionInvoiceId}:${ev.materialId}`,
              params: {
                piCode: pi.code,
                materialCode: materialCodeById.get(ev.materialId) ?? ev.materialId.toString(),
                // 05/12 (E04): tên vật tư + đơn vị cây (sắt cây xuất theo cây).
                materialName: materialNameById.get(ev.materialId),
                unitLabel: 'cây',
                issuedQty: ev.issuedQty,
                neededQty: ev.neededQty,
                overQty: ev.overQty,
                warehouseCodes: warehouseCode ? [warehouseCode] : [],
              },
            });
          }
        }
      } catch (error) {
        this.logger.error(
          `Không báo được STEEL_OVER_ISSUED (lệnh ${targetProductionInvoiceId}): ${(error as Error).message}`,
        );
      }
    }

    if (targetProductionInvoiceId != null) await this.settleReimport(targetProductionInvoiceId);

    // Lượt ERP đang tính vừa bị bảng nhập thay: dừng bộ giải, kết quả không dùng nữa.
    for (const supersededId of supersededIds) {
      this.runningSolves.get(supersededId.toString())?.abort();
    }

    // Duyệt đã commit (giữ chỗ tồn, đề xuất mua...) -> bản nhớ gộp đợt phải đọc lại.
    this.invalidateBatchContext();
    return this.toSingleResponseDto(updated);
  }

  /**
   * Loại sắt đang có dòng mua chưa đóng của lệnh mà phương án mới không dùng (huỷ SKU, 26/12/2026), kèm kho đọc tồn như approve().
   * Bỏ dòng mua chung và vật tư có dòng mua không theo cây (nguồn mua ngoài sắt cùng ghi).
   */
  private async droppedSteelGroups(
    tx: PrismaTx,
    input: {
      productionInvoiceId: bigint;
      items: readonly {
        materialId: bigint;
        status: PurchaseProposalStatus;
        stockLengthMm: number | null;
        sharedPool: boolean;
      }[];
      plannedMaterialIds: ReadonlySet<bigint>;
    },
  ) {
    const open = input.items.filter(
      (x) =>
        !x.sharedPool &&
        x.status !== PurchaseProposalStatus.PURCHASED &&
        !input.plannedMaterialIds.has(x.materialId),
    );
    const lengthOf = new Map<bigint, number>();
    for (const x of open) {
      if (x.stockLengthMm != null && !lengthOf.has(x.materialId)) {
        lengthOf.set(x.materialId, x.stockLengthMm);
      }
    }
    for (const x of open) if (x.stockLengthMm == null) lengthOf.delete(x.materialId);
    if (lengthOf.size === 0) return [];
    const materials = await tx.material.findMany({
      where: { id: { in: [...lengthOf.keys()] } },
      select: {
        id: true,
        code: true,
        name: true,
        warehouseId: true,
        warehouse: { select: { id: true, code: true, kind: true, workshopId: true } },
      },
    });
    const resolver = new WorkshopWarehouseResolver(tx);
    const groups: {
      materialId: bigint;
      code: string;
      name: string;
      purchaseLengthMm: number;
      warehouse: {
        warehouseId: bigint;
        warehouseCode: string;
        receiveWarehouseCode: string | null;
      };
    }[] = [];
    for (const m of materials) {
      const purchaseLengthMm = lengthOf.get(m.id);
      if (purchaseLengthMm == null || !m.warehouseId || !m.warehouse) continue;
      const base = {
        id: m.warehouseId,
        code: m.warehouse.code,
        kind: m.warehouse.kind,
        workshopId: m.warehouse.workshopId,
      };
      const real = await resolver.resolveSupplyForPi(base, input.productionInvoiceId);
      groups.push({
        materialId: m.id,
        code: m.code,
        name: m.name,
        purchaseLengthMm,
        warehouse: {
          warehouseId: real.id,
          warehouseCode: real.code,
          receiveWarehouseCode: real.id !== base.id ? real.code : null,
        },
      });
    }
    return groups;
  }

  /**
   * Khoá + đọc mọi giữ chỗ sắt đứng tên lệnh (26/12/2026) để releaseUnneededHolds() nhả phần không còn cần. Chỉ ô có chiều dài cây: ô không
   * ghi chiều dài còn có thể là của nguồn mua khác (công thức theo lệnh, mua chung).
   */
  private async lockSteelHolds(tx: PrismaTx, productionInvoiceId: bigint) {
    return tx.$queryRaw<
      {
        id: bigint;
        refType: string;
        warehouseId: bigint;
        materialId: bigint;
        stockLengthMm: number;
        quantity: Prisma.Decimal;
        consumedQty: Prisma.Decimal;
      }[]
    >`
      SELECT "id", "refType"::text AS "refType", "warehouseId", "materialId", "stockLengthMm", "quantity", "consumedQty"
      FROM "stock_reservations"
      WHERE "productionInvoiceId" = ${productionInvoiceId}
        AND "status"::text = ${ReservationStatus.ACTIVE}
        AND "stockLengthMm" > 0
        AND "refType"::text IN (${StockReservationRefType.CUTTING_PROPOSAL}, ${StockReservationRefType.PRODUCTION_INVOICE})
      ORDER BY "id"
      FOR UPDATE`;
  }

  /**
   * Nhả phần sắt lệnh giữ thừa sau khi đổi phương án (26/12/2026; 29/12/2026 tính theo số cây): mỗi loại sắt × dài cây chỉ giữ tiếp đúng số
   * cây mọi phương án đang dùng còn phải lấy, không còn ai cắt thì nhả hết phần chưa xuất. Không nhả thì lệnh khác mua thừa và kho xuất được
   * quá bảng cắt. `quota` là số approve() vừa tính cho phương án này; ô ngoài đó (chỉ phương án khác của lệnh cắt, hoặc không ai cắt) tính ở đây.
   * Giữ lại theo thứ tự: hàng ở kho đang tính, rồi kho xưởng cũ; mỗi kho thì dòng của phương án trước, hàng mua về sau.
   * Vật tư còn dòng mua không ghi chiều dài (nguồn khác) thì để nguyên hàng mua về: creditPool() cộng chung một chỗ, không tách được.
   */
  private async releaseUnneededHolds(
    tx: PrismaTx,
    input: {
      productionInvoiceId: bigint;
      holds: Awaited<ReturnType<CuttingProposalsService['lockSteelHolds']>>;
      quota: Map<string, HoldQuota>;
      /** Số cây theo từng dài của mọi phương án đang dùng, theo loại sắt - đã đọc cho phương án này. */
      plannedOf: Map<bigint, ReadonlyMap<number, number>>;
      supplyOf: ReadonlyMap<bigint, { warehouseId: bigint }>;
    },
  ): Promise<void> {
    const { productionInvoiceId, quota, plannedOf, supplyOf } = input;
    const otherSource = await tx.purchaseProposalItem.findMany({
      where: {
        proposal: { productionInvoiceId },
        materialId: { in: input.holds.map((h) => h.materialId) },
        stockLengthMm: null,
        sharedPool: false,
      },
      select: { materialId: true },
    });
    const mixed = new Set(otherSource.map((x) => x.materialId));
    const order = (h: (typeof input.holds)[number]) =>
      (h.warehouseId === supplyOf.get(h.materialId)?.warehouseId ? 0 : 2) +
      (h.refType === StockReservationRefType.CUTTING_PROPOSAL ? 0 : 1);
    const quotaOf = async (h: (typeof input.holds)[number]): Promise<HoldQuota> => {
      const { materialId, warehouseId, stockLengthMm: lengthMm } = h;
      const known = quota.get(barKey(materialId, lengthMm));
      if (known) return known;
      const bars =
        plannedOf.get(materialId) ??
        (await this.loadPlannedBars(tx, productionInvoiceId, materialId));
      plannedOf.set(materialId, bars);
      const planned = bars.get(lengthMm) ?? 0;
      const cell = { productionInvoiceId, materialId, warehouseId, lengthMm };
      const left = planned > 0 ? (await this.loadOddBarNeed(tx, { ...cell, planned })).need : 0;
      const made: HoldQuota = { left, warehouseIds: null };
      quota.set(barKey(materialId, lengthMm), made);
      return made;
    };
    for (const h of [...input.holds].sort((a, b) => order(a) - order(b))) {
      if (h.refType === StockReservationRefType.PRODUCTION_INVOICE && mixed.has(h.materialId)) {
        continue;
      }
      const consumed = h.consumedQty.toNumber();
      const held = h.quantity.toNumber() - consumed;
      if (held <= 0) continue;
      const slot = await quotaOf(h);
      const counted = !slot.warehouseIds || slot.warehouseIds.has(h.warehouseId);
      const keep = counted ? Math.min(held, slot.left) : 0;
      slot.left -= keep;
      if (keep === held) continue;
      await tx.stockReservation.update({
        where: { id: h.id },
        data: { quantity: consumed + keep },
      });
    }
  }

  /**
   * MH3 (rà soát 14/11/2026): khoá đề xuất mua của 1 PI cho bước gộp dòng mua sắt của approve() -
   * khoá merge `purchase-proposal-merge:<pi>` rồi findOpenProposalForRecompute() (khoá
   * `purchase-proposal-mutate:<đề xuất>`, đọc lại dòng SAU khoá). approve() gọi ở ĐẦU transaction,
   * trước khoá dòng phương án và stock_quant. Trả null khi PI chưa có đề xuất còn mở, kể cả khi đề
   * xuất vừa đóng hẳn (dòng cuối vừa nhận đủ) giữa lúc tìm và lúc khoá: caller tạo đề xuất mới như khi
   * không tìm thấy, không ghi dòng mới vào đề xuất đã đóng.
   */
  private async lockOpenPurchaseProposal(tx: PrismaTx, productionInvoiceId: bigint) {
    await lockBusinessKey(tx, `purchase-proposal-merge:${productionInvoiceId}`);
    const open = await findOpenProposalForRecompute(tx, productionInvoiceId);
    return open && open.status !== PurchaseProposalStatus.PURCHASED ? open : null;
  }

  /**
   * `buildJob` nhận vào dạng callback (không phải dữ liệu dựng sẵn) có chủ đích: dựng đầu vào cũng
   * là chỗ hay hỏng nhất (thiếu BomRevision, thiếu dòng định mức) và phải nằm TRONG try/catch này
   * để lỗi đó được ghi lại thành CuttingProposal FAILED có lý do, thay vì ném ra ngoài rồi mất dấu.
   */
  private async runSolverAndSave(
    proposalId: bigint,
    buildJob: () => Promise<SolverJob>,
    requestedById?: string,
    onComplete?: () => void | Promise<void>,
    /** true = lượt tính chạy TRƯỚC PI (luồng "Solve trước → tạo PI", 2026-09-30): chỉ lưu kết quả
     *  + báo người bấm Tính, KHÔNG tự duyệt - giữ chỗ tồn/đề xuất mua chỉ xảy ra khi Sếp duyệt PI
     *  (xem ProductionInvoicesService.approveItem/approveBatch gọi approve()). */
    preInvoice = false,
    /** (30/11/2026) Bộ huỷ của nút "Huỷ lượt tính" (xem enqueueSolverRun/cancelBatchSolve). */
    signal?: AbortSignal,
  ): Promise<void> {
    let poNumber: string | undefined;
    let batchLabel = '—';
    try {
      const job = await buildJob();
      poNumber = job.label;
      batchLabel = job.label;
      const { segmentSpecLookup, segmentNames } = job;
      let { bomRows } = job;
      let numSets = job.numSets;
      // Câu 14a + mục 2 (nghiệp vụ 24/11/2026): đoạn dư đúng quy cách trong kho Phôi của xưởng trừ khỏi nhu cầu TRƯỚC khi gửi bộ giải
      // (phần còn thiếu mới tính cắt + mua sắt). Lúc duyệt mới giữ thật (approve). Lỗi đọc không làm hỏng lượt tính.
      let segmentStockUse: SegmentStockUse[] = [];
      try {
        const r = await this.planSegmentStockUse(proposalId, job);
        if (r) {
          segmentStockUse = r.use;
          bomRows = r.bomRows;
          numSets = 1;
        }
      } catch (error) {
        this.logger.warn(
          `Cutting proposal ${proposalId}: không đọc được đoạn dư kho Phôi, tính như không có: ${(error as Error).message}`,
        );
        // Tính như không có đoạn dư -> trả phần lỡ giữ trước khi lỗi (lượt tính trước, nghiệp vụ 26/11 câu 4).
        await this.releaseProposalHoldsSafe(proposalId);
      }
      const config = await this.prisma.systemConfig.findUniqueOrThrow({
        where: { id: SYSTEM_CONFIG_ID },
      });
      // 2 trục ĐỘC LẬP KHSX đề nghị cho riêng đợt này lúc "Xác nhận gộp"/"Tiến hành cắt riêng",
      // Sếp chấp thuận bằng chính nút Duyệt lệnh sản xuất (2026-09-14). Tách đôi vì tổ hợp hay
      // dùng nhất của đơn gấp - "chỉ mua cây chuẩn 6m NHƯNG chịu hao vượt ngưỡng" - không diễn đạt
      // nổi bằng một thang leo tuyến tính (thiết kế enum 3 mức trước đó, đã bỏ):
      //   - allowCustomLength: có cho ĐẶT CÂY ngoài chiều dài chuẩn không (cây riêng phải chờ NCC
      //     cán, đơn gấp không chờ được). null = rơi về mặc định công ty.
      //   - maxWastePctOverride: TRẦN hao hụt Sếp đã duyệt cho đợt này. null = ngưỡng thường.
      const allowCustomLength = job.allowCustomLength ?? config.solverAllowCustomLength;
      const wasteOverride = job.maxWastePctOverride;
      // Trục thứ 3, ĐỘC LẬP với 2 trục trên (2026-10-23): MÁY CẮT. KHSX chọn theo đợt (job.machine), không
      // chọn thì theo SystemConfig.solverMachine. Máy đổi cặp tề đầu/lưỡi và (MC Tự động) thêm tham số bó -
      // 2 chế độ cây chuẩn ở trên giữ nguyên cho cả hai máy.
      // Máy BẮT BUỘC theo xưởng (13/11/2026, Phước An = MC Tự động): xưởng có khoá trong
      // SystemConfig.solverMachineByWorkshop thì mọi lượt
      // tính CHÍNH THỨC của xưởng đó dùng máy này, đè lựa chọn của KHSX/đợt. Không có khoá (hoặc
      // job không có xưởng) = như cũ.
      const lockedMachine = job.workshop
        ? (parseMachineByWorkshop(config.solverMachineByWorkshop)[job.workshop.code] ?? null)
        : null;
      const machineParams = this.resolveMachineParams(config, lockedMachine ?? job.machine);

      // KHÔNG còn ngưỡng riêng theo vật tư (2026-09-30): Sắt chỉ có MỘT ngưỡng chung do KHSX quyết
      // (SystemConfig.solverMaxWastePercentage, KHSX tự đổi ở "Tối ưu cắt sắt"), đặc cách của đợt chỉ
      // NÂNG ngưỡng đó (xem baseRequestBody.max_waste_percentage). Trước đây Admin cấp ngưỡng riêng
      // cho từng loại sắt (max_waste_percentage_by_material) - bỏ để KHSX toàn quyền, không còn con
      // số nào âm thầm ghi đè mà KHSX không thấy/không sửa được.
      const distinctMaterialIds = [...new Set(bomRows.map((row) => BigInt(row.material)))];

      // Ngân sách thời gian CHO MỖI LOẠI SẮT KHSX đề nghị riêng cho đợt này (2026-09-22, ô "Thời
      // gian chạy tối đa" ở "Tối ưu cắt sắt") - thay hẳn config.solverTimeLimitSeconds làm mẫu số
      // của request khi có.
      const requestedTimeLimitSeconds =
        job.timeLimitSecondsOverride ?? config.solverTimeLimitSeconds;
      const timeoutSeconds = this.configService.get('solver.timeoutSeconds', { infer: true });
      // TRẦN AN TOÀN TUYỆT ĐỐI, TỰ CO LẠI thay vì chặn cứng (2026-09-24, đổi từ throw Error cũ -
      // xem changelog mục 23). N × trần ≤ timeoutSeconds LUÔN đúng (phép chia nguyên, đúng công
      // thức FE đã dùng để tự tính ô "Thời gian chạy tối đa" - xem GomDotCatPage.tsx
      // autoTimeLimitSeconds). Lý do đổi: override giờ LUÔN do FE TỰ TÍNH và LƯU LẠI trên PI lúc
      // gộp/cắt riêng (không còn ô nhập tay cho KHSX từ 2026-09-23) - "KHSX tự chịu trách nhiệm với
      // số tự nhập" không còn đúng nữa, và số lưu lại có thể LỖI THỜI nếu BOM đổi thêm loại sắt sau
      // đó: nút "Tính lại" (retryCuttingProposal, gửi body rỗng, không gửi lại override) sẽ tái
      // dùng đúng số cũ mãi mãi, tính theo N loại sắt lúc lưu, không phải N THẬT bây giờ - từng
      // chặn oan PI-2026-008 (override=300 lưu từ lúc ít loại sắt hơn, sau đó BOM có 7 loại thì
      // 7×300=2100s > 1700s, bị chặn dù hoàn toàn có thể giải an toàn ở time_limit thấp hơn).
      const distinctMaterialCount = Math.max(1, distinctMaterialIds.length);
      const timeLimitSeconds = Math.min(
        requestedTimeLimitSeconds,
        Math.max(1, Math.floor(timeoutSeconds / distinctMaterialCount)),
      );
      if (timeLimitSeconds < requestedTimeLimitSeconds) {
        this.logger.warn(
          `Cutting proposal ${proposalId}: co ngân sách time_limit từ ${requestedTimeLimitSeconds}s ` +
            `xuống ${timeLimitSeconds}s/loại (${distinctMaterialCount} loại sắt × timeoutSeconds ` +
            `${timeoutSeconds}s) - số cũ (lưu trên PI hoặc SystemConfig) đã lỗi thời so với số loại ` +
            `sắt thật của lượt tính này.`,
        );
      }

      const standardLengths = config.solverStockLengths as number[];

      // CS2 (nghiệp vụ 20/11/2026): cây lẻ ở ĐÚNG kho Phôi của xưởng làm lệnh được dùng TRƯỚC (tối đa đúng số cây đang có), phần
      // còn thiếu cắt từ chiều dài MUA - 1 chiều dài / loại sắt: chiều dài KHSX chọn cho quy cách, không thì cây chuẩn. Áp cho MỌI
      // loại sắt, kể cả loại KHSX đã tự chọn chiều dài (câu 3). Trước 20/11 chiều dài tồn ở kho Phôi MỌI xưởng bị đưa vào danh
      // sách chiều dài mua, không giới hạn số cây. Lỗi đọc tồn KHÔNG được làm hỏng lượt tính - log rồi tính như không có cây lẻ.
      const typedLengths = job.stockLengthsByMaterial ?? {};
      const stockLengthsByMaterialBody: Record<string, number | number[]> = { ...typedLengths };
      const leftoverStockBody: Record<string, Array<{ length: number; count: number }>> = {};
      try {
        const leftovers = await loadAvailableStockLengths(
          this.prisma,
          distinctMaterialIds,
          { minMm: config.solverMinLengthMm, maxMm: config.solverMaxLengthMm, standardLengths: [] },
          // Phú Tài (14/12/2026): cây lẻ của lệnh xưởng gia công ngoài lấy ở kho Phôi xưởng cấp (Phú An).
          job.workshop
            ? await new WorkshopWarehouseResolver(this.prisma).supplyWorkshopIdOf(
                BigInt(job.workshop.id),
              )
            : null,
          // Review IT 21/11: cây lẻ lệnh này đang giữ qua phương án cũ (sẽ bị thay khi duyệt phương án này) vẫn tính là có.
          { excludeCuttingProposalIds: await this.siblingProposalIdsToSupersede(proposalId) },
        );
        for (const [id, rows] of leftovers) {
          const typed = typedLengths[id];
          const purchase = typed == null ? standardLengths : ([] as number[]).concat(typed);
          const usable = rows.filter((r) => !purchase.includes(r.length));
          if (usable.length > 0) leftoverStockBody[id] = usable;
        }
      } catch (error) {
        this.logger.warn(
          `Cutting proposal ${proposalId}: không đọc được cây lẻ kho Phôi, tính chỉ với chiều dài mua: ${
            (error as Error).message
          }`,
        );
      }

      // Luật xưởng "tối đa N cỡ đoạn/cây" (13/11/2026): xưởng có mức N thì bộ giải thử N cỡ trước,
      // không đạt ngưỡng mới nới.
      const maxSizesByWorkshop = parseMaxSizesPerBarByWorkshop(
        config.solverMaxSizesPerBarByWorkshop,
      );
      const workshopMaxSizes = job.workshop
        ? (maxSizesByWorkshop[job.workshop.code] ?? null)
        : null;

      // Số cây/bó THEO QUY CÁCH cho MC Tự động (13/11/2026, quy tắc chia sắt mục 4): mỗi loại sắt
      // suy mã quy cách từ Material.name + spec,
      // gửi các hệ số của quy cách. Quy cách NGOÀI bảng thì CHẶN (Sếp chốt câu 3, 13/11/2026): lượt
      // tính THẤT BẠI với câu hướng dẫn hỏi Sếp
      // số cây/bó - đã chặn sớm ở lúc xếp hàng, đây là phòng hờ cấu hình đổi giữa lúc xếp hàng và
      // lúc chạy. Bảng rỗng = không gửi
      // (mọi loại dùng `bundle_factors` chung như cũ).
      const bundleFactorsBySpec = parseBundleFactorsBySpec(config.solverBundleFactorsBySpec);
      const bundleFactorsByMaterialBody: Record<string, number[] | null> = {};
      const splitMode = machineParams.machine === 'laser_tu_dong';
      if (
        (machineParams.machine === SolverMachine.tu_dong || splitMode) &&
        Object.keys(bundleFactorsBySpec).length > 0 &&
        distinctMaterialIds.length > 0
      ) {
        const specMaterials = await this.prisma.material.findMany({
          where: { id: { in: distinctMaterialIds } },
          select: { id: true, name: true, spec: true },
        });
        // Chế độ 2 máy: quy cách ngoài bảng không chặn - loại sắt đó đi MC Laser hết (null = cắt từng cây).
        Object.assign(
          bundleFactorsByMaterialBody,
          buildBundleFactorsByMaterial(specMaterials, bundleFactorsBySpec, {
            splitMode,
            blockMissing: true,
          }),
        );
      }
      // Chế độ 2 máy: đoạn phải DẬP lỗ oval (định mức có bước DAP) của chính lượt này -> kiểu cắt có đoạn đó đi MC Laser nguyên
      // kiểu (Quản lý 01/12 câu 2a). Đục lỗ (bước khoan) không tính.
      const laserSizesByMaterialBody: Record<string, number[]> = {};
      if (splitMode && job.stockDemand && job.stockDemand.entries.length > 0) {
        const info = await loadSegmentProcessInfo(
          this.prisma,
          new Map([['job', job.stockDemand.entries]]),
        );
        for (const [materialId, byLen] of info.get('job')?.punchedByMaterial ?? []) {
          const sizes = [...byLen.values()].filter((v) => v.count > 0).map((v) => v.cutLengthMm);
          if (sizes.length > 0) laserSizesByMaterialBody[materialId] = sizes;
        }
      }

      const baseRequestBody = {
        num_sets: numSets,
        bom: bomRows,
        // Câu 14a: đoạn dư lấy từ kho (đã trừ khỏi bom). Bộ giải bỏ qua khoá này; approve() đọc lại để giữ đoạn.
        ...(segmentStockUse.length > 0 ? { segment_stock_use: segmentStockUse } : {}),
        // views.py đọc stock_lengths bằng str(...).replace(",", " ").split() - PHẢI gửi chuỗi
        // cách nhau bởi khoảng trắng, gửi mảng JSON sẽ bị solver parse sai (str([5850,6000]) ->
        // "[5850 6000]" -> phần tử đầu/cuối dính ký tự "[" "]" và bị loại bỏ, ra 0).
        stock_lengths: standardLengths.join(' '),
        // Tâm dò chiều dài (13/11/2026): dò từ cây chuẩn đầu tiên ra 2 phía; cũng phá hoà ở bước
        // thử các chiều dài cố định.
        ...(standardLengths.length > 0 ? { scan_center_length: standardLengths[0] } : {}),
        ...(workshopMaxSizes != null ? { max_sizes_per_bar_start: workshopMaxSizes } : {}),
        trim_start: machineParams.trimStart,
        blade_width: machineParams.bladeWidth,
        ...machineParams.body,
        ...(Object.keys(bundleFactorsByMaterialBody).length > 0
          ? { bundle_factors_by_material: bundleFactorsByMaterialBody }
          : {}),
        ...(Object.keys(laserSizesByMaterialBody).length > 0
          ? { laser_sizes_by_material: laserSizesByMaterialBody }
          : {}),
        max_waste_percentage:
          wasteOverride != null
            ? Math.max(config.solverMaxWastePercentage.toNumber(), wasteOverride)
            : config.solverMaxWastePercentage.toNumber(),
        // Chiều dài cây RIÊNG theo quy cách KHSX chọn cho đợt này (2026-09-16). Gửi DICT, không
        // phải chuỗi như stock_lengths ở trên: _parse_stock_lengths_by_material bên solver nhận
        // số/list/chuỗi cho TỪNG khoá. Khoá = Material.id dạng chuỗi, khớp đúng field `material`
        // trong bom[] - cùng luật khớp khoá với max_waste_percentage_by_material ở trên, và cùng
        // hệ quả: khoá không khớp thì solver BỎ QUA lặng lẽ (xem resolved_stock_lengths_by_group
        // trong input_echo để biết danh sách THỰC SỰ được áp cho từng loại).
        // Từ 13/11/2026 giá trị có thể là MẢNG (chiều dài chuẩn + chiều dài đang có tồn) cho loại
        // sắt KHSX không gõ.
        ...(Object.keys(stockLengthsByMaterialBody).length > 0
          ? { stock_lengths_by_material: stockLengthsByMaterialBody }
          : {}),
        // CS2: cây lẻ kho Phôi đúng xưởng, kèm số cây (xem leftoverStockBody ở trên).
        ...(Object.keys(leftoverStockBody).length > 0
          ? { leftover_stock_by_material: leftoverStockBody }
          : {}),
        max_surplus: config.solverMaxSurplus,
        // Câu 9-11 (24/11/2026): cây mua cuối cắt khúc thừa thành đoạn dư. Chỉ khi bật tồn đoạn - tắt thì đoạn dư không vào sổ
        // nào (review IT 26/11 mục 1.3).
        last_bar_fill: isSegmentStockEnabled(),
        min_length: config.solverMinLengthMm,
        max_length: config.solverMaxLengthMm,
        length_step: config.solverLengthStepMm,
        time_limit_seconds: timeLimitSeconds,
        // true (2026-09-22, đổi từ false): vét cạn DỪNG NGAY tại chiều dài ĐẦU TIÊN đạt ngưỡng
        // hao hụt, không quét hết dải để tìm chiều dài TỐT NHẤT - xem solver-ts/
        // optimize-one-material.ts (nhánh stop_on_first). Đo thật 2026-09-22 (GHE-J55 thật, 7 loại sắt,
        // dải 5000-6000/bước 50mm): false tốn 1302s (21+ phút) vì mỗi điểm quét đều chạy gần hết
        // time_limit_seconds dù đã có điểm đạt ngưỡng từ sớm - giảm mật độ quét (bước 10->50mm)
        // gần như không giúp gì vì nút thắt không phải SỐ điểm mà là MỖI điểm cứ chạy hết giờ.
        // Đánh đổi: chiều dài tìm được là "đạt yêu cầu" (≤ ngưỡng %), không còn đảm bảo là chiều
        // dài hao hụt THẤP NHẤT có thể trong dải - chấp nhận được vì ngưỡng % đã đủ chặt.
        stop_on_first: true,
      };

      // Ngân sách thời gian solver (`time_limit_seconds`) là CHO MỖI LOẠI SẮT, không phải cho cả
      // request - solver-ts/propose.ts truyền time_limit_sec vào optimize_one_material() BÊN TRONG vòng
      // lặp `for group in material_groups`. Ca xấu nhất của 1 request nhiều loại sắt (PI gộp) là
      // distinctMaterialIds.length × timeLimitSeconds - đã CHẶN Ở NGUỒN bằng cách tự co
      // timeLimitSeconds (xem chỗ tính ở trên), nên KHÔNG còn cần throw chặn ở đây nữa: N × trần
      // ≤ timeoutSeconds LUÔN đúng theo đúng phép chia nguyên đã dùng để tính trần đó.
      //
      // 2026-08-26 (mở lại auto_scan): công thức trên KHÔNG tính phần vét cạn - 1 loại sắt cần
      // scan gọi optimize_material() LẶP LẠI cho từng chiều dài trong dải min/max_length (mặc
      // định ~100 lần), mỗi lần vẫn giới hạn bởi CÙNG time_limit_seconds đó. Trần lý thuyết thật
      // sự cao hơn nhiều lần công thức trên, nhưng KHÔNG nâng multiplier lên (100×) vì bộ giải cho
      // bài toán nhỏ cỡ này hầu như luôn giải xong trong mili-giây tới vài giây - nâng multiplier
      // sẽ chặn nhầm mọi đợt gộp bình thường trước khi kịp thử. Đo thật 2026-08-26 (3 loại sắt, 1
      // loại phải vét cạn 101 chiều dài): 47s, timeoutSeconds mặc định 1700s vẫn dư nhiều. Rủi ro
      // còn lại là ca bộ giải thật sự bế tắc ở MỌI chiều dài (hiếm, thường do ngưỡng % đặt sai) -
      // khi đó request bị timeoutSeconds cắt ngang, lỗi báo ra sẽ là lỗi mạng chung chung, không
      // phải điều mới do đổi này gây ra (case đó vốn đã tệ y hệt trước đây, và hiếm tới mức không
      // đáng đánh đổi lấy 1 guard cứng chặn oan mọi lượt "Tính lại" có override lỗi thời).

      // Ghi requestParams NGAY TỪ ĐÂY (trước khi gọi solver), không đợi tới saveSuccess() -
      // 2026-09-22, theo phản hồi UI/UX: màn "Chi tiết đề xuất cắt sắt" trong lúc đang tính trước
      // đây trắng trơn "Chưa có dữ liệu (đang tính)" dù BE đã biết SẴN danh sách loại sắt cần giải
      // (bomRows dựng xong từ đầu hàm này). saveSuccess() vẫn ghi đè lại y hệt field này khi xong -
      // ghi 2 lần vô hại, KHÔNG đổi hành vi luồng thành công/thất bại nào khác.
      await this.prisma.cuttingProposal.update({
        where: { id: proposalId },
        data: { requestParams: baseRequestBody as unknown as Prisma.InputJsonValue },
      });

      const callSolver = (body: typeof baseRequestBody & { auto_scan: boolean }) =>
        signal
          ? this.solverClient.propose<SolverProposeResponse>(body, timeoutSeconds * 1000, {
              signal,
            })
          : this.solverClient.propose<SolverProposeResponse>(body, timeoutSeconds * 1000);

      // auto_scan = `allowCustomLength` (KHSX đề nghị riêng cho đợt này và Sếp đã duyệt, hoặc mặc
      // định SystemConfig khi KHSX không chọn - 2026-09-14, xem comment ở trên; trước đây LUÔN
      // true, xem lịch sử bên dưới). false = solver chỉ được thử đúng các chiều dài chuẩn
      // (`solverStockLengths`), không tự dò mở rộng dù không SKU nào đạt ngưỡng.
      //
      // Ngưỡng đặc cách của đợt KHÔNG đụng vào cờ này - nhưng thực tế hay làm nó thành vô nghĩa:
      // nới ngưỡng lên đủ cao thì cây chuẩn ĐẠT ngưỡng ngay, nên theo đúng cơ chế mô tả ngay dưới
      // đây solver chốt cây chuẩn và không bao giờ chạy tới nhánh vét cạn. Cờ này chỉ còn quyết
      // định ca hiếm: nới ngưỡng rồi mà VẪN không cây chuẩn nào đạt.
      //
      // MỘT LẦN GỌI DUY NHẤT khi bật, không có nhánh retry lần 2 (khác hẳn cơ chế "gọi lại" đã bỏ
      // 2026-08-18 mô tả bên dưới): solver TỰ quyết fixed-hay-scan bên trong 1 request
      // (solver-ts/optimize-one-material.ts) - chiều dài chuẩn nào đạt ngưỡng thì CHỐT LUÔN,
      // chỉ khi KHÔNG chiều dài chuẩn nào đạt mới vét cạn dải min/max_length. Tức là bật auto_scan
      // không hề đụng tới các dòng đã đạt sẵn trên 6000mm (đã đo thật: 2 dòng feasible trên 6000mm
      // ra CÙNG SỐ hệt như auto_scan=false, xem changelog 2026-08-26).
      //
      // Lịch sử: 2026-08-06 Sếp bật tính năng này (khi đó cài bằng 1 request GỌI LẦN 2 riêng, xem
      // đoạn "Bỏ hẳn 2026-08-18" cũ). Bỏ 2026-08-18 vì 2 lý do:
      //   (a) "Che tín hiệu cần gộp SKU" - PHẦN NÀY VẪN ĐÚNG nhưng Sếp chốt lại 2026-08-26: chỉ
      //       chấp nhận đánh đổi này cho ca THẬT SỰ không gộp được (1 SKU đứng riêng, hoặc gộp
      //       xong vẫn trượt ngưỡng) - những ca đó đằng nào QLSX cũng không còn đường gộp nào khác,
      //       không có tín hiệu gì để mất.
      //   (b) "Chiều dài KHÔNG chảy tới Mua hàng, % hao hụt hiện không thật" - ĐÃ VÁ 2026-08-26:
      //       PurchaseProposalItem.stockLengthMm giờ copy thẳng từ bestStockLengthMm lúc approve()
      //       (xem dưới), CuttingProposalLine.lengthSource ghi rõ "scan" để không ai đọc nhầm
      //       5900mm là cây chuẩn. Câu hỏi "NCC có bán được cây lẻ không" là quyết định thương mại
      //       của Sếp/Purchasing, không phải giới hạn kỹ thuật của hệ thống nữa.
      const requestBody: typeof baseRequestBody & { auto_scan: boolean } = {
        ...baseRequestBody,
        auto_scan: allowCustomLength,
      };
      // Mục 3.5 (review IT 26/11): đoạn dư phủ hết mọi cỡ -> không gọi bộ giải (không nhận bom rỗng). Loại sắt được phủ hết vẫn có
      // dòng "chỉ dùng kho" (0 cây) để Hướng dẫn cắt ghi "cần N, có sẵn N, cắt 0" và lúc duyệt giữ đoạn như thường.
      const solved: SolverProposeResponse =
        bomRows.length === 0 ? emptySolverResponse() : await callSolver(requestBody);
      const response = withStockOnlyLines(solved, segmentStockUse, segmentSpecLookup, {
        // Dòng "chỉ dùng kho" 0 cây: chế độ 2 máy ghi như Laser (không có bó).
        machine: (requestBody as { machine?: string }).machine === 'tu_dong' ? 'tu_dong' : 'laser',
        thresholdPct: requestBody.max_waste_percentage,
      });

      const saved = await this.saveSuccess(
        proposalId,
        requestBody,
        response,
        segmentSpecLookup,
        segmentNames,
        // Lượt tính TRƯỚC PI: "vượt ngưỡng" luôn xét theo mức MẶC ĐỊNH của công ty, không theo trần đã gửi solver.
        // Chế độ "Chấp nhận hao hụt cao hơn" gửi trần 100% (không đặt trần) nên solver không bao giờ tự đánh dấu
        // vượt - không đo lại thì QLSX/Sếp mất cảnh báo đúng ở đợt hao hụt cao nhất. Luồng cũ (có PI) giữ nguyên.
        preInvoice ? config.solverMaxWastePercentage.toNumber() : null,
        {
          standardLengths,
          workshopName: job.workshop?.name ?? null,
          thresholdPct: requestBody.max_waste_percentage,
        },
      );
      // Đã bị thay thế trong lúc tính: không báo, không tự duyệt.
      if (!saved) return;

      if (preInvoice) {
        // Không tự duyệt: phương án nằm DRAFT chờ KHSX tạo lệnh sản xuất từ nó. Báo đích danh người
        // bấm Tính - kể cả khi kết quả CHƯA dùng được (vô nghiệm/vượt ngưỡng), đây chính là chỗ luồng
        // cũ im lặng.
        await this.notifySolveFinished(proposalId, requestedById, batchLabel);
        return;
      }

      // Sếp chốt (2026-08-15): KHÔNG cần QLSX bấm duyệt riêng nữa - tính xong là tự động duyệt
      // luôn (approve()), tự trừ tồn + tự tạo đề xuất mua hàng ngay, không chờ ai thao tác thêm.
      // Tách try/catch RIÊNG với solve/save ở trên: approve() lỗi (hiếm - vd thiếu kho ảo) không
      // được phép biến 1 lần TÍNH THÀNH CÔNG thành FAILED (saveFailure sẽ đè mất kết quả DRAFT
      // vừa lưu) - chỉ log + báo QLSX tự vào duyệt tay qua API khi rơi vào ca hiếm này.
      //
      // NHƯNG "không bắt người bấm duyệt" KHÁC "mọi kết quả solver đều dùng được ngay": trước khi
      // tự duyệt phải qua cổng autoApproveBlockReason() - xem docstring hàm đó.
      const blockReason = await this.autoApproveBlockReason(proposalId, response);
      let autoApproved = false;
      if (blockReason) {
        this.logger.warn(`Không tự duyệt phương án cắt ${proposalId}: ${blockReason}`);
      } else {
        try {
          await this.assertNoSkuCancelledSince(proposalId);
          await this.approve(proposalId.toString(), requestedById ?? null);
          autoApproved = true;
        } catch (error) {
          this.logger.error(
            `Auto-duyệt phương án cắt ${proposalId} thất bại: ${(error as Error).message}`,
          );
          // 26/12/2026: chỉ ghi log thì lệnh không có giữ chỗ / dòng mua sắt mà không ai biết - báo Admin bấm "Tạo lại".
          await this.notifyAutoApproveFailed(proposalId, error);
        }
      }

      // 2026-09-26 (người dùng chốt): CHỈ báo QLSX khi tự duyệt thành công - quay lại flow cũ.
      // Trước đây còn báo cho "bị chặn tự duyệt" (blockReason) và "auto-duyệt lỗi" (approveError),
      // nhưng cả 2 luôn trỏ ý "còn việc cần QLSX làm" trong khi KHÔNG có màn nào cho QLSX làm việc
      // đó (mục 12.6 changelog 2026-09-25) - bỏ hẳn 2 nhánh này khỏi notifyProductionManagers().
      // logger.warn/logger.error ở trên vẫn giữ nguyên cho ai cần đọc log server.
      if (autoApproved) {
        await this.notifyProductionManagers(proposalId, 'CUTTING_PROPOSAL_AUTO_APPROVED', {
          poNumber: poNumber ?? '—',
        });
      }
    } catch (error) {
      // 2026-09-26 (người dùng chốt): solver lỗi/timeout cũng KHÔNG còn báo QLSX (trước đây là
      // CUTTING_PROPOSAL_CALCULATION_FAILED) - cùng lý do trên. saveFailure() vẫn lưu FAILED +
      // errorMessage vào chính CuttingProposal, và extractErrorMessage() vẫn được dùng ở đó.
      // (30/11/2026) KHSX đã huỷ: cancelBatchSolve đã ghi FAILED "Đã huỷ" (saveFailure chỉ ghi khi còn CALCULATING nên
      // không đè) - không báo "tính lỗi" cho chính người vừa bấm huỷ.
      const cancelled = signal?.aborted === true;
      await this.saveFailure(proposalId, error);
      // Nghiệp vụ 26/11 câu 4: lượt tính lỗi không dùng được - trả đoạn dư đã giữ lúc tính.
      await this.releaseProposalHoldsSafe(proposalId);
      if (preInvoice && !cancelled) {
        await this.notifySolveFinished(proposalId, requestedById, batchLabel);
      }
    } finally {
      // Chạy dù thành công/chặn/lỗi - "xong" ở đây nghĩa là đề xuất mua sắt (nếu có) đã hiển thị
      // ổn định, không phải "tính ra kết quả tốt". Tách try/catch riêng, best-effort như mọi
      // trigger khác trong luồng này - lỗi ở đây không được phép che mất kết quả cắt sắt vừa lưu.
      if (onComplete) {
        try {
          await onComplete();
        } catch (error) {
          this.logger.error(
            `onComplete sau cutting proposal ${proposalId} thất bại: ${(error as Error).message}`,
          );
        }
      }
    }
  }

  /**
   * Cổng chặn TỰ ĐỘNG duyệt (không chặn duyệt tay qua POST /cutting-proposals/:id/approve).
   * Trả lý do bằng tiếng Việt để bắn thẳng vào thông báo QLSX, hoặc null nếu được phép tự duyệt.
   *
   * Tồn tại vì auto-duyệt (Sếp chốt 2026-08-15) đã xoá mất bước QLSX ngồi nhìn bản DRAFT - mà
   * chính bước đó đang gánh 2 việc kiểm mà code chưa bao giờ tự làm:
   *
   * (a) Vật tư KHÔNG cắt được. approve() lọc buyableLines theo `feasible && totalBars > 0`, nên
   *     dòng infeasible bị bỏ khỏi đề xuất mua KHÔNG một lời cảnh báo. Ca hỗn hợp (4 vật tư ra, 1
   *     vật tư không) là tệ nhất: đề xuất mua trông vẫn bình thường, tới lúc Phôi ra xưởng mới lòi
   *     ra thiếu sắt. Ca toàn bộ infeasible còn tạo ra phương án APPROVED mà không có đề xuất mua
   *     nào cả. Từ 2026-08-18 (bỏ auto_scan, xem nơi gọi solver): infeasible ở đây nghĩa là không
   *     xếp nổi trong ngưỡng với cây 6000mm - hướng xử lý đúng là GỘP đợt cắt với SKU khác dùng
   *     chung loại sắt, cần người quyết định chứ không tự đi tìm cỡ cây khác nữa.
   *
   * (b) Nhu cầu này ĐÃ có phương án được duyệt trước đó. Nút "Tính lại" gửi Idempotency-Key mới
   *     mỗi lần bấm nên luôn sinh CuttingProposal MỚI; tự duyệt tiếp sẽ trừ tồn kho lần thứ hai
   *     (idempotencyKey của bút toán là `cutting-proposal:{id}:...` - khoá theo id phương án, id
   *     mới thì trừ lại từ đầu) và tạo PurchaseProposal trùng, trong khi phương án cũ chỉ bị đánh
   *     SUPERSEDED - trạng thái đó KHÔNG huỷ đề xuất mua cũ và KHÔNG hoàn lại tồn (grep: SUPERSEDED
   *     được ghi đúng 1 chỗ, không nơi nào đọc). Chặn ở đây để tiền thật không bị chi 2 lần; người
   *     thật vẫn duyệt tay được sau khi đã xử lý đề xuất mua cũ.
   *
   * (c) Vật tư CẮT ĐƯỢC nhưng VƯỢT ngưỡng hao hụt của chính nó (`over_threshold` /
   *     `any_over_threshold` trong response solver). Trước 2026-08-18 field này "thuần chẩn đoán,
   *     không kích hoạt hành động nào" - nghĩa là hệ thống ĐÃ VÀ ĐANG tự duyệt, tự trừ kho, tự đẩy
   *     đề xuất mua cho những phương án vượt ngưỡng, không một lời cảnh báo (phát hiện khi review
   *     lại luồng theo yêu cầu Sếp). Hướng xử lý đúng là gộp đợt cắt với SKU khác dùng chung loại
   *     sắt (xem getBatchSuggestions), hoặc - khi gộp cũng không cứu được mà đơn lại gấp - KHSX xin
   *     ngưỡng đặc cách cho đợt đó và Sếp duyệt (ProductionInvoice.solverMaxWastePctOverride).
   *
   *     Chặn này KHÔNG có ngoại lệ nào và cố ý không nhận tham số "cho phép vượt": ngưỡng đặc cách
   *     đã được cộng vào ngưỡng gửi solver TRƯỚC khi giải (xem runSolverAndSave), nên `over_
   *     threshold` trả về ở đây đã tính theo đúng cái trần Sếp duyệt. Vượt tới tận đây nghĩa là
   *     vượt CẢ trần đặc cách - phải quay lại xin, không được tự đi tiếp.
   */
  private async autoApproveBlockReason(
    proposalId: bigint,
    response: SolverProposeResponse,
    source: CutPlanSource = CutPlanSource.SOLVER,
  ): Promise<string | null> {
    if (source === CutPlanSource.IMPORT) return this.importBlockReason(proposalId, response);
    const qualityReason = await this.solutionQualityBlockReason(response);
    if (qualityReason) return qualityReason;
    return this.anchorBlockReason(proposalId);
  }

  /**
   * Cổng duyệt của bảng cắt nhập lại: không so ngưỡng hao hụt (29/12/2026, thống kê nhập sao thì lấy vậy) và được thay bảng đang dùng. Các
   * kiểm khác giữ như phương án ERP tính.
   */
  private async importBlockReason(
    proposalId: bigint,
    response: SolverProposeResponse,
  ): Promise<string | null> {
    const quality = await this.solutionQualityBlockReason(response, true);
    if (quality) return quality;
    const proposal = await this.prisma.cuttingProposal.findUniqueOrThrow({
      where: { id: proposalId },
      select: { productionOrderId: true, productionInvoiceId: true, requestedAt: true },
    });
    const piId = await this.resolveTargetProductionInvoiceId(proposal);
    if (piId != null) {
      const pi = await this.prisma.productionInvoice.findUnique({
        where: { id: piId },
        select: { cutReimportAt: true },
      });
      if (pi?.cutReimportAt != null && pi.cutReimportAt > proposal.requestedAt) {
        return 'lệnh vừa đổi sau khi nhập bảng cắt - thống kê Phôi nhập lại ở mục "Nhập bảng cắt"';
      }
    }
    return this.anchorBlockReason(proposalId, true);
  }

  /**
   * Huỷ lệnh theo SKU - đợt 1 (23/11/2026, nghiệp vụ câu 2 + user chốt): lệnh GỘP huỷ 1 SKU khi CHƯA xuất sắt thì tính lại phương
   * án cho các SKU còn lại (requestForInvoice) - phương án mới luôn bị cổng tự duyệt chặn vì lệnh đã có phương án APPROVED, nên
   * luồng huỷ gọi hàm này trong onComplete để duyệt thay. CHỈ duyệt khi phương án mới "sạch" (cắt được, không vượt ngưỡng hao
   * hụt - cùng 2 nhánh đầu của cổng tự duyệt); không sạch thì giữ phương án cũ (cắt hết, phần SKU huỷ thành dư) và trả lý do để
   * báo KHSX. approve() tự thay phương án cũ (SUPERSEDED + nhả giữ chỗ cũ + giữ chỗ / tính lại dòng mua sắt theo phương án mới).
   */
  async approveCancellationReplan(
    proposalId: bigint,
    actorUserId: string | null,
  ): Promise<{ approved: boolean; reason?: string; superseded?: boolean }> {
    const proposal = await this.prisma.cuttingProposal.findUnique({
      where: { id: proposalId },
      select: { status: true, rawResponse: true, errorMessage: true },
    });
    if (!proposal) return { approved: false, reason: `không tìm thấy phương án ${proposalId}` };
    // 29/12/2026: thống kê nhập bảng cắt xong trong lúc ERP tính - bảng đó đang dùng, bản này bỏ, không có gì phải báo.
    const superseded = { approved: false, superseded: true, reason: 'lệnh đã có bảng cắt mới hơn' };
    if (proposal.status === CuttingProposalStatus.SUPERSEDED) return superseded;
    if (proposal.status !== CuttingProposalStatus.DRAFT) {
      return {
        approved: false,
        reason:
          proposal.status === CuttingProposalStatus.FAILED
            ? `tính lại lỗi: ${proposal.errorMessage ?? 'không rõ'}`
            : `phương án mới ở trạng thái ${proposal.status}`,
      };
    }
    const response = proposal.rawResponse as unknown as SolverProposeResponse | null;
    if (!response?.purchase_plan) {
      return { approved: false, reason: 'phương án mới không có kết quả solver' };
    }
    const qualityReason = await this.solutionQualityBlockReason(response);
    if (qualityReason) return { approved: false, reason: qualityReason };
    try {
      await this.approve(proposalId.toString(), actorUserId, {
        lowerSignedOnDrop: true,
        keepIfIssued: true,
      });
    } catch (error) {
      const now = await this.prisma.cuttingProposal.findUnique({
        where: { id: proposalId },
        select: { status: true },
      });
      if (now?.status === CuttingProposalStatus.SUPERSEDED) return superseded;
      throw error;
    }
    return { approved: true };
  }

  /**
   * Làm bù cho tự duyệt lỗi (26/12/2026), nút "Tạo lại" ở Module nghiệp vụ > Lệnh sản xuất gọi: duyệt các phương án DRAFT của lệnh theo luồng
   * cũ và bảng cắt nhập lại (phương án tính trước lệnh có đường riêng), qua cùng cổng tự duyệt. Lệnh cắt riêng từng SKU có thể kẹt nhiều
   * phương án: đi hết, mới nhất trước - duyệt xong thì bản nháp cũ hơn cùng neo đã bị thay, bỏ qua. Trả false khi không duyệt gì; duyệt
   * lỗi thì ném lỗi.
   */
  async approveStuckAutoDraft(productionInvoiceId: bigint, actorUserId: string): Promise<boolean> {
    let drafts = await this.prisma.cuttingProposal.findMany({
      where: {
        status: CuttingProposalStatus.DRAFT,
        items: { none: {} },
        OR: this.liveAnchorsOf(productionInvoiceId),
      },
      orderBy: { requestedAt: 'desc' },
      select: { id: true, rawResponse: true, productionOrderId: true, source: true },
    });
    const isImport = (draft: { source: CutPlanSource }) => draft.source === CutPlanSource.IMPORT;
    const reimport = drafts.some(isImport)
      ? await loadReimportPlan(this.prisma, productionInvoiceId)
      : null;
    // Lệnh đã xuất sắt / đã xong thì giữ bảng cũ: bỏ bảng nhập lại còn nháp và dấu, không thì lần bấm nào cũng báo lỗi vì nó.
    if (reimport && isReimportOver(reimport)) {
      await this.cutReimport?.closeFinished(productionInvoiceId);
      drafts = drafts.filter((draft) => !isImport(draft));
    }
    // Neo đã duyệt xong trong lượt này: id lệnh sản xuất, null = cả lệnh.
    const settled = new Set<bigint | null>();
    let importBlocked: string | null = null;
    for (const draft of drafts) {
      const response = draft.rawResponse as unknown as SolverProposeResponse | null;
      if (!response?.purchase_plan || settled.has(draft.productionOrderId)) continue;
      const blocked = await this.autoApproveBlockReason(draft.id, response, draft.source);
      if (blocked) {
        if (isImport(draft)) importBlocked ??= blocked;
        continue;
      }
      // Lượt mới đang chạy: duyệt bản này thì lượt mới xong thành bản nháp thừa.
      await this.assertNotRecalculating(
        draft.productionOrderId != null
          ? { productionOrderId: draft.productionOrderId }
          : { productionInvoiceId },
        await this.invoiceCodeOf(productionInvoiceId),
      );
      await this.assertNoSkuCancelledSince(draft.id);
      try {
        await this.approve(draft.id.toString(), actorUserId, {
          // Bảng nhập lại: hạ cả dòng mua đã ký, như lúc lưu.
          lowerSignedOnDrop: isImport(draft),
        });
        settled.add(draft.productionOrderId);
      } catch (error) {
        // Thủ kho xuất sắt / lệnh xong đúng lúc đang duyệt: dọn luôn, không để dấu và bản nháp nằm lại tới lần bấm sau.
        if (error instanceof ImportOutdatedException) {
          const now = await loadReimportPlan(this.prisma, productionInvoiceId);
          if (now && isReimportOver(now)) {
            await this.cutReimport?.closeFinished(productionInvoiceId);
          }
        }
        if (error instanceof HttpException) throw error;
        this.logger.error(
          `Duyệt lại phương án cắt ${draft.id} thất bại: ${(error as Error).message}`,
        );
        throw new ConflictException(
          'Chưa duyệt được phương án cắt sắt của lệnh - đợi một lát rồi bấm "Tạo lại" lần nữa',
        );
      }
    }
    // Bảng nhập bị cổng chặn mà im lặng thì người bấm tưởng đã xong.
    if (settled.size === 0 && importBlocked) {
      throw new ConflictException(`Bảng cắt đã nhập chưa dùng được: ${importBlocked}`);
    }
    return settled.size > 0;
  }

  /** Lệnh đã đủ bảng cắt mới cho mọi phần cần nhập lại thì bỏ dấu và đóng tin. Lỗi chỉ ghi log (dấu còn hiện ở màn). */
  private async settleReimport(productionInvoiceId: bigint): Promise<void> {
    if (!this.cutReimport) return;
    try {
      const plan = await loadReimportPlan(this.prisma, productionInvoiceId);
      const markedAt = plan?.cutReimportAt;
      if (!markedAt || !plan.hasOrders || plan.rows.some((r) => !r.done)) return;
      await this.cutReimport.settle(productionInvoiceId, markedAt);
    } catch (error) {
      this.logger.error(
        `Không xét được dấu cần nhập lại bảng cắt (lệnh ${productionInvoiceId}): ${(error as Error).message}`,
      );
    }
  }

  /** 409 khi phương án neo cả lệnh còn tính số cây của SKU bị huỷ sau lúc tính (26/12/2026) - duyệt là giữ / mua dư sắt. */
  private async assertNoSkuCancelledSince(proposalId: bigint): Promise<void> {
    const proposal = await this.prisma.cuttingProposal.findUnique({
      where: { id: proposalId },
      select: {
        productionInvoiceId: true,
        requestedAt: true,
        source: true,
        solverOptions: true,
        ...PROPOSAL_WORKSHOP_RELATIONS,
      },
    });
    if (proposal?.productionInvoiceId == null) return;
    const cancelled = await this.prisma.productionInvoiceItem.count({
      where: {
        productionInvoiceId: proposal.productionInvoiceId,
        cancelledAt: { gt: proposal.requestedAt },
      },
    });
    if (cancelled === 0) return;
    throw new ConflictException(
      cutBeforeCancelMessage(
        await this.invoiceCodeOf(proposal.productionInvoiceId),
        await this.hintSource(proposalWorkshopIdOf(proposal), proposal.source),
      ),
    );
  }

  /**
   * Bảng cắt nhập lại, kiểm SAU khi khoá dòng lệnh: chưa xuất sắt, lệnh chưa đổi xưởng, không SKU nào bị huỷ và lệnh không bị đánh dấu
   * lại từ lúc nhập.
   */
  private async assertReimportStillValid(
    tx: PrismaTx,
    proposal: { productionOrderId: bigint | null; requestedAt: Date; solverOptions: unknown },
    productionInvoiceId: bigint,
    source: CutPlanSource,
  ): Promise<void> {
    const pi = await tx.productionInvoice.findUniqueOrThrow({
      where: { id: productionInvoiceId },
      select: {
        code: true,
        cutReimportAt: true,
        _count: { select: { steelIssues: true } },
        items: {
          where: { workshopId: { not: null } },
          orderBy: { id: 'asc' },
          take: 1,
          select: { workshopId: true },
        },
      },
    });
    if (pi._count.steelIssues > 0) throw new ImportOutdatedException(ISSUED_MESSAGE);
    // Kho nhận sắt đã tra theo xưởng lúc nhập.
    const importedFor = draftWorkshopIdOf(proposal.solverOptions);
    if (importedFor != null && pi.items[0]?.workshopId !== importedFor) {
      throw new ImportOutdatedException(CHANGED_AFTER_IMPORT_MESSAGE);
    }
    // Huỷ phiếu là duyệt lại được nên bảng còn đó, không phải ImportOutdatedException.
    const slips = await loadPendingSteelSlips(tx, productionInvoiceId);
    if (slips.length > 0) throw new ConflictException(pendingSlipMessage(slips));
    const running = await tx.productionOrder.count({
      where: {
        ...(proposal.productionOrderId != null ? { id: proposal.productionOrderId } : {}),
        productionInvoiceItem: { productionInvoiceId, cancelledAt: null },
        floorStage: { not: ProductionOrderFloorStage.FINISHED },
        ...NOT_CANCELLED_ORDER,
      },
    });
    if (running === 0) throw new ImportOutdatedException(FINISHED_INVOICE_MESSAGE);
    const cancelled = await tx.productionInvoiceItem.count({
      where: {
        productionInvoiceId,
        cancelledAt: { gt: proposal.requestedAt },
        ...(proposal.productionOrderId != null
          ? { productionOrder: { id: proposal.productionOrderId } }
          : {}),
      },
    });
    if (cancelled > 0) {
      throw new ImportOutdatedException(cutBeforeCancelMessage(pi.code, source));
    }
    if (pi.cutReimportAt != null && pi.cutReimportAt > proposal.requestedAt) {
      throw new ImportOutdatedException(CHANGED_AFTER_IMPORT_MESSAGE);
    }
  }

  private async invoiceCodeOf(productionInvoiceId: bigint): Promise<string> {
    const pi = await this.prisma.productionInvoice.findUnique({
      where: { id: productionInvoiceId },
      select: { code: true },
    });
    return pi?.code ?? `#${productionInvoiceId}`;
  }

  /**
   * Lý do phương án "Tính lại" mới nhất của cả lệnh không tự duyệt được: không cắt được / vượt ngưỡng hao hụt (26/12/2026). Còn lý do này
   * thì tính lại lần nữa cũng ra như vậy. null khi không có bản nào, hoặc có SKU huỷ sau lúc tính (tính lại sẽ khác).
   */
  async recalcRejectedReason(productionInvoiceId: bigint): Promise<string | null> {
    const latest = await this.prisma.cuttingProposal.findFirst({
      where: { productionInvoiceId, status: CuttingProposalStatus.DRAFT, items: { none: {} } },
      orderBy: { requestedAt: 'desc' },
      select: {
        requestedAt: true,
        rawResponse: true,
        source: true,
        productionInvoice: { select: { items: { select: PLAN_INVOICE_ITEM_SELECT } } },
      },
    });
    const response = latest?.rawResponse as unknown as SolverProposeResponse | null | undefined;
    if (!latest || !response?.purchase_plan) return null;
    if (this.hasCancelledAfter(latest.productionInvoice?.items ?? [], latest.requestedAt)) {
      return null;
    }
    return this.solutionQualityBlockReason(response, latest.source === CutPlanSource.IMPORT);
  }

  /** Neo phương án còn hiệu lực của lệnh: cả lệnh, hoặc lệnh sản xuất của SKU chưa huỷ (26/12/2026). */
  private liveAnchorsOf(productionInvoiceId: bigint): Prisma.CuttingProposalWhereInput[] {
    return [
      { productionInvoiceId },
      {
        productionOrder: {
          ...NOT_CANCELLED_ORDER,
          productionInvoiceItem: { productionInvoiceId, cancelledAt: null },
        },
      },
    ];
  }

  /**
   * Lệnh còn phương án nháp đang kẹt không (26/12/2026): phương án tính trước còn nháp, hoặc phương án đường cũ qua được cổng tự duyệt.
   * Còn thì giữ tin "phương án cắt chưa duyệt được".
   */
  async hasStuckDraft(productionInvoiceId: bigint): Promise<boolean> {
    const drafts = await this.prisma.cuttingProposal.findMany({
      where: { status: CuttingProposalStatus.DRAFT, OR: this.liveAnchorsOf(productionInvoiceId) },
      select: { id: true, rawResponse: true, source: true, _count: { select: { items: true } } },
    });
    for (const draft of drafts) {
      if ((draft._count?.items ?? 0) > 0) return true;
      const response = draft.rawResponse as unknown as SolverProposeResponse | null;
      if (!response?.purchase_plan) continue;
      if (!(await this.autoApproveBlockReason(draft.id, response, draft.source))) return true;
    }
    return false;
  }

  /**
   * Lệnh của phương án này hết bản nháp kẹt (vừa duyệt, "Tính lại", thống kê xoá bảng nhập) thì tin "phương án cắt chưa duyệt được" hết
   * đúng. Best-effort.
   */
  async closeApproveFailedNotice(proposal: {
    productionOrderId: bigint | null;
    productionInvoiceId: bigint | null;
  }): Promise<void> {
    try {
      const piId = await this.resolveTargetProductionInvoiceId(proposal);
      if (piId == null || (await this.hasStuckDraft(piId))) return;
      await this.notifications.resolve({
        entityType: 'PRODUCTION_INVOICE',
        entityId: piId.toString(),
        types: ['PRESOLVED_CUTTING_APPROVE_FAILED'],
      });
    } catch (error) {
      this.logger.error(
        `Không đóng được PRESOLVED_CUTTING_APPROVE_FAILED: ${(error as Error).message}`,
      );
    }
  }

  /** Tin cho Admin khi tự duyệt lỗi - cùng loại tin và khoá gộp với đường phương án tính trước. Best-effort. */
  async notifyAutoApproveFailed(
    proposalId: bigint,
    error: unknown,
    options: { oldPlanKept?: boolean } = {},
  ): Promise<void> {
    try {
      const proposal = await this.prisma.cuttingProposal.findUnique({
        where: { id: proposalId },
        select: {
          status: true,
          source: true,
          productionOrderId: true,
          productionInvoiceId: true,
        },
      });
      // Người khác vừa duyệt / thay phương án này thì không còn gì kẹt.
      if (proposal?.status !== CuttingProposalStatus.DRAFT) return;
      const piId = await this.resolveTargetProductionInvoiceId(proposal);
      if (piId == null) return;
      const pi = await this.prisma.productionInvoice.findUnique({
        where: { id: piId },
        select: { code: true },
      });
      await this.notifications.emit('PRESOLVED_CUTTING_APPROVE_FAILED', {
        entityId: piId.toString(),
        dedupeKey: `PRESOLVED_CUTTING_APPROVE_FAILED:${piId}`,
        params: {
          piCode: pi?.code ?? `#${piId}`,
          count: 1,
          errorMessage: (error as Error).message,
          importedPlan: proposal.source === CutPlanSource.IMPORT,
          ...(options.oldPlanKept
            ? {
                oldPlanKeptReason:
                  error instanceof HttpException ? error.message : 'duyệt bị lỗi hệ thống',
              }
            : {}),
        },
      });
    } catch (e) {
      this.logger.error(
        `Không báo được lỗi duyệt phương án cắt ${proposalId}: ${(e as Error).message}`,
      );
    }
  }

  /** 2 nhánh đầu của cổng tự duyệt: vật tư vô nghiệm / vượt ngưỡng hao hụt. */
  private async solutionQualityBlockReason(
    response: SolverProposeResponse,
    /** Bảng nhập từ tool không so ngưỡng hao hụt. */
    skipWaste = false,
  ): Promise<string | null> {
    const infeasibleIds = response.purchase_plan
      .filter((line) => !line.feasible)
      .map((line) => line.material);
    if (infeasibleIds.length > 0) {
      // Đổi id -> mã vật tư: thông báo này QLSX đọc, "vật tư 12" không giúp được gì.
      const materials = await this.prisma.material.findMany({
        where: { id: { in: infeasibleIds.map((id) => BigInt(id)) } },
        select: { code: true },
      });
      const labels = materials.length > 0 ? materials.map((m) => m.code) : infeasibleIds;
      // Vô nghiệm thật thì không thông số nào của đợt cứu được: ngưỡng đặc cách đã được cộng vào
      // trước khi giải, và nếu có bật cho đặt cây ngoài chuẩn thì solver cũng đã dò hết dải chiều
      // dài rồi vẫn không xếp nổi. Gợi ý hướng xử lý ngay trong thông báo: cách duy nhất là GỘP với
      // SKU khác dùng chung loại sắt (thêm cỡ đoạn để lấp đầy cây) - xem getBatchSuggestions/màn
      // "Gợi ý gộp đợt cắt".
      return (
        `vật tư ${labels.join(', ')} không cắt được trong ngưỡng hao hụt dù đã thử mọi chiều dài ` +
        `cho phép - thử gộp đợt cắt với SKU khác dùng chung loại sắt này`
      );
    }

    // (c) Xem docstring - vượt ngưỡng KHÔNG được tự duyệt, kể cả feasible=true (`over_threshold`
    // chỉ có mặt trên dòng feasible, xem type SolverProposeResponse nên không trùng nhánh trên).
    // Ngưỡng ở đây đã bao gồm đặc cách của đợt (nếu Sếp duyệt) nên vượt tới đây là vượt cả trần đó.
    if (!skipWaste) {
      const overThresholdIds = response.purchase_plan
        .filter((line) => line.feasible && line.over_threshold)
        .map((line) => line.material);
      if (overThresholdIds.length > 0) {
        const materials = await this.prisma.material.findMany({
          where: { id: { in: overThresholdIds.map((id) => BigInt(id)) } },
          select: { code: true },
        });
        const labels = materials.length > 0 ? materials.map((m) => m.code) : overThresholdIds;
        return (
          `vật tư ${labels.join(', ')} cắt được nhưng vượt ngưỡng hao hụt cho phép - ` +
          `thử gộp đợt cắt với SKU khác dùng chung loại sắt này (KHÔNG tự nới ngưỡng)`
        );
      }
    }
    return null;
  }

  /** Các nhánh còn lại của cổng tự duyệt: neo hỏng / lệnh đã xong / đã có phương án duyệt / chiều dài cây xung đột. */
  private async anchorBlockReason(
    proposalId: bigint,
    /** Bảng cắt nhập lại được phép thay bảng đã duyệt. */
    allowReplace = false,
  ): Promise<string | null> {
    const proposal = await this.prisma.cuttingProposal.findUniqueOrThrow({
      where: { id: proposalId },
      select: {
        productionOrderId: true,
        productionInvoiceId: true,
        productionOrder: { select: { floorStage: true } },
        productionInvoice: { select: { items: { select: PLAN_INVOICE_ITEM_SELECT } } },
      },
    });
    const anchor = proposal.productionOrderId
      ? { productionOrderId: proposal.productionOrderId }
      : proposal.productionInvoiceId
        ? { productionInvoiceId: proposal.productionInvoiceId }
        : null;
    if (!anchor) {
      return 'phương án không neo vào lệnh sản xuất hay đợt gộp nào (dữ liệu hỏng)';
    }
    // 26/12/2026: Kết thúc trong lúc đang tính - duyệt là giữ / mua sắt cho việc không còn, không còn lần Kết thúc nào để nhả.
    if (this.isAnchorDone(proposal)) {
      return 'lệnh đã Kết thúc trong lúc tính nên không cần phương án cắt này nữa';
    }

    const priorApproved = allowReplace
      ? 0
      : await this.prisma.cuttingProposal.count({
          where: { ...anchor, id: { not: proposalId }, status: CuttingProposalStatus.APPROVED },
        });
    if (priorApproved > 0) {
      return 'nhu cầu này đã có phương án được duyệt trước đó (đã trừ tồn kho, đã đẩy đề xuất mua hàng) - duyệt tiếp sẽ trừ kho và mua trùng';
    }

    const targetProductionInvoiceId = await this.resolveTargetProductionInvoiceId(proposal);
    return this.findConflictingStockLengthReason(proposalId, targetProductionInvoiceId);
  }

  /**
   * PI thật của 1 phương án cắt - trực tiếp (neo PI, đợt gộp) hoặc suy qua PO thành viên (neo PO,
   * SKU cắt riêng). Tách riêng khỏi findConflictingStockLengthReason() (L7) vì approve() CŨNG cần
   * đúng giá trị này cho bước gộp PurchaseProposal (xem "Gộp vào ĐÚNG 1 PurchaseProposal/PI") -
   * gọi 1 LẦN DUY NHẤT rồi dùng lại (closure) thay vì mỗi nơi tự query lại `productionOrder`
   * (rẻ nhưng thừa, và với PO đã có Mua hàng gán nhiều dòng thì 2 câu SELECT giống hệt nhau chạy
   * 2 lần trong CÙNG 1 request là dấu hiệu thiết kế sai, không phải hiệu năng).
   */
  private async resolveTargetProductionInvoiceId(proposal: {
    productionOrderId: bigint | null;
    productionInvoiceId: bigint | null;
  }): Promise<bigint | null> {
    if (proposal.productionInvoiceId) return proposal.productionInvoiceId;
    if (!proposal.productionOrderId) return null;
    const order = await this.prisma.productionOrder.findUniqueOrThrow({
      where: { id: proposal.productionOrderId },
      select: { productionInvoiceItem: { select: { productionInvoiceId: true } } },
    });
    return order.productionInvoiceItem.productionInvoiceId;
  }

  /**
   * L2 mức 2 (2026-08-27) - chốt quyền phủ: đánh dấu phương án `cuttingProposalId` là kế hoạch cắt
   * DUY NHẤT đang hiệu lực của từng SKU nó phủ. Xem doc comment model CuttingPlanCoverage cho lý do
   * tồn tại (ép bất biến ở tầng DB thay vì chỉ tin cổng chặn ở service).
   *
   * Phương án neo PO phủ ĐÚNG 1 SKU; phương án neo PI (đợt gộp) phủ MỌI SKU thành viên. Không neo
   * vào đâu = dữ liệu hỏng (không sinh ra được qua requestForOrder/requestForInvoice) - bỏ qua,
   * cùng cách xử lý với bước supersede ở approve().
   *
   * 3 ca khi SKU đã có chủ:
   *   1. Chủ cũ CHÍNH LÀ phương án này  -> gọi lại (retry/idempotent), không có gì để làm.
   *   2. Chủ cũ đã chết (SUPERSEDED/...) -> CHUYỂN CHỦ hợp lệ, đây là đường đi của "Tính lại".
   *   3. Chủ cũ còn APPROVED             -> PHỦ CHỒNG, chặn. Đây đúng là ca mà 2 cổng ở service
   *      (approveItem/requestForInvoice, chặn theo isMerged) lẽ ra đã lọc - tới được đây nghĩa là
   *      có đường nào đó đi vòng qua chúng, phải nổ to chứ không im lặng ghi đè.
   */
  private async claimCuttingPlanCoverage(
    tx: PrismaTx,
    cuttingProposalId: bigint,
    proposal: { productionOrderId: bigint | null; productionInvoiceId: bigint | null },
  ): Promise<void> {
    const coveredOrderIds = proposal.productionOrderId
      ? [proposal.productionOrderId]
      : proposal.productionInvoiceId
        ? (
            await tx.productionOrder.findMany({
              where: {
                productionInvoiceItem: { productionInvoiceId: proposal.productionInvoiceId },
                // Huỷ lệnh theo SKU (23/11/2026): lệnh đã huỷ không nhận quyền phủ của phương án mới.
                ...NOT_CANCELLED_ORDER,
              },
              select: { id: true },
            })
          ).map((o) => o.id)
        : [];
    if (coveredOrderIds.length === 0) return;

    for (const productionOrderId of coveredOrderIds) {
      // Khoá dòng phủ hiện có rồi đọc lại trong cùng câu - đọc-rồi-ghi không khoá sẽ cho 2 lượt
      // duyệt đồng thời cùng thấy "chủ cũ đã chết" và cùng chuyển chủ. Dòng CHƯA tồn tại thì
      // FOR UPDATE không khoá được gì, nhưng lúc đó chính PRIMARY KEY chặn: 2 lượt cùng INSERT thì
      // 1 lượt ăn lỗi trùng khoá - đúng hành vi mong muốn (nổ, không âm thầm đè).
      const [existing] = await tx.$queryRaw<{ cuttingProposalId: bigint }[]>`
        SELECT "cuttingProposalId" FROM "cutting_plan_coverage"
        WHERE "productionOrderId" = ${productionOrderId} FOR UPDATE
      `;

      if (existing) {
        if (existing.cuttingProposalId === cuttingProposalId) continue; // ca 1
        const owner = await tx.cuttingProposal.findUnique({
          where: { id: existing.cuttingProposalId },
          select: { status: true },
        });
        if (owner?.status === CuttingProposalStatus.APPROVED) {
          // ca 3
          const order = await tx.productionOrder.findUnique({
            where: { id: productionOrderId },
            select: { poNumber: true },
          });
          throw new ConflictException(
            `Lệnh sản xuất ${order?.poNumber ?? productionOrderId} đã được phương án cắt ` +
              `${existing.cuttingProposalId} (đang hiệu lực) lập kế hoạch rồi - duyệt tiếp sẽ lập kế ` +
              `hoạch 2 lần cho cùng một nhu cầu (giữ chỗ tồn 2 lần, mua trùng). Xử lý phương án cũ trước.`,
          );
        }
        // ca 2 - chuyển chủ
        await tx.cuttingPlanCoverage.update({
          where: { productionOrderId },
          data: { cuttingProposalId, assignedAt: new Date() },
        });
        continue;
      }

      await tx.cuttingPlanCoverage.create({
        data: { productionOrderId, cuttingProposalId },
      });
    }
  }

  /**
   * NHU CẦU MUA RÒNG của 1 lệnh (PI) cho 1 loại sắt ở chiều dài mua, theo từng CÂY (04/12/2026; thay cho công thức cũ trừ
   * theo "số đã chốt" làm tồn tự do bị trừ 2 lần và bỏ quên phần Phôi đã xuất). Nguyên tắc: mỗi cây sắt của lệnh nằm đúng
   * MỘT ngăn, cùng nguyên tắc với 3 nguồn mua ngoài sắt (StockReservationsService.releaseOwnHoldsForRecompute):
   *
   *   gross       Σ số cây chiều dài mua của MỌI dòng phương án APPROVED phủ PI này (gồm phương án đang duyệt)
   *   issued      Σ consumedQty giữ chỗ của PI (mọi trạng thái, kể cả dòng đã nhả, mọi kho) - đã rời kho cho Phôi
   *   held        phần còn giữ (quantity - consumedQty) dòng ACTIVE của PI ở kho đang tính - gồm hàng mua đã về (creditPool)
   *   onOrder     dòng mua đã ký (PURCHASING) cùng dài cây còn chờ về, theo số thực mua; onOrderNeed theo số cần lúc ký
   *   freeAvailable  tồn tự do khả dụng (getAvailableQty: tồn trừ mọi giữ chỗ nên không trừ lại held)
   *
   * Công thức thuần ở steel-net-requirement.util. Caller PHẢI đã khoá FOR UPDATE stock_quant của ô chiều dài mua (đọc giữ chỗ
   * sau khoá nên thấy số mới nhất của lượt xuất / nhận hàng đã commit).
   *
   * Soi MỌI đề xuất mua của PI (không chỉ đề xuất đang mở). Chỉ dòng đã ký (PURCHASING) tính là "đang về": dòng chưa ký bị
   * ghi đè bằng số phải mua mới, dòng đã nhận (PURCHASED) đã nằm trong đang giữ / đã xuất / tồn tự do.
   */
  private async loadSteelNetRequirement(
    tx: PrismaTx,
    input: {
      productionInvoiceId: bigint;
      materialId: bigint;
      warehouseId: bigint;
      purchaseLengthMm: number;
      /** Số cây theo từng dài của mọi phương án đang dùng (xem loadPlannedBars). */
      plannedBars: ReadonlyMap<number, number>;
      freeAvailable: number;
      /** Luồng huỷ SKU: dùng tồn tự do trước dòng đang về (xem computeSteelNetRequirement). */
      useFreeBeforeOnOrder?: boolean;
    },
  ): Promise<SteelNetInfo> {
    const { productionInvoiceId, materialId, warehouseId, purchaseLengthMm, plannedBars } = input;
    const [reservations, purchaseItems, steelReturns] = await Promise.all([
      tx.stockReservation.findMany({
        where: {
          productionInvoiceId,
          materialId,
          spec: '',
          stockLengthMm: { in: [purchaseLengthMm, 0] },
        },
        select: {
          status: true,
          warehouseId: true,
          stockLengthMm: true,
          quantity: true,
          consumedQty: true,
        },
      }),
      tx.purchaseProposalItem.findMany({
        where: {
          materialId,
          status: PurchaseProposalStatus.PURCHASING,
          proposal: { productionInvoiceId },
          // Lỗi C: dòng mua gộp tồn chung (chốt) cùng vật tư sắt phi không phải hàng đang về của lệnh.
          sharedPool: false,
        },
        select: {
          id: true,
          buyQty: true,
          orderQty: true,
          receivedQty: true,
          stockLengthMm: true,
        },
        orderBy: { id: 'asc' },
      }),
      // Sắt tổ cắt trả về kho (thủ kho đã xác nhận): không còn là "đã xuất" - hàng đã vào tồn tự do qua sổ kho.
      tx.steelReturn.findMany({
        where: {
          productionInvoiceId,
          materialId,
          lengthMm: { in: [purchaseLengthMm, 0] },
          status: 'CONFIRMED',
        },
        select: { bars: true, confirmedBars: true },
      }),
    ]);

    const gross = plannedBars.get(purchaseLengthMm) ?? 0;
    const returned = steelReturns.reduce((sum, r) => sum + (r.confirmedBars ?? r.bars), 0);
    const issued = Math.max(
      0,
      reservations.reduce((sum, r) => sum + r.consumedQty.toNumber(), 0) - returned,
    );
    // Dòng giữ chỗ chiều dài 0 (không phân chiều dài) không bị getAvailableQty trừ khỏi ô chiều dài mua nên hàng của nó đã nằm
    // trong tồn tự do - chỉ đếm dòng đúng chiều dài mua ở đây để mỗi cây chỉ đếm một lần.
    const held = reservations
      .filter(
        (r) =>
          r.status === ReservationStatus.ACTIVE &&
          r.warehouseId === warehouseId &&
          r.stockLengthMm === purchaseLengthMm,
      )
      .reduce((sum, r) => sum + Math.max(0, r.quantity.toNumber() - r.consumedQty.toNumber()), 0);
    // Đổi xưởng rồi Tính lại: hàng đã về nằm ở kho Phôi / Hàn xưởng cũ (giữ chỗ ACTIVE của lệnh ở kho KHÁC cùng loại, khác xưởng),
    // sẽ sang kho này bằng phiếu chuyển - tính là "đang giữ", không mua lại. Hàng đó không nằm trong tồn tự do của kho đang tính
    // nên không đếm trùng; đếm cả dòng chiều dài 0 (chưa phân chiều dài).
    const otherActive = reservations.filter(
      (r) => r.status === ReservationStatus.ACTIVE && r.warehouseId !== warehouseId,
    );
    let inTransit = 0;
    const heldWarehouseIds = new Set([warehouseId]);
    if (otherActive.length > 0) {
      const warehouses = await tx.warehouse.findMany({
        where: {
          id: { in: [...new Set([warehouseId, ...otherActive.map((r) => r.warehouseId)])] },
        },
        select: { id: true, kind: true, workshopId: true },
      });
      const byId = new Map((warehouses ?? []).map((w) => [w.id, w]));
      const here = byId.get(warehouseId);
      const moving = otherActive.filter((r) => isInTransitWarehouse(here, byId.get(r.warehouseId)));
      for (const r of moving) heldWarehouseIds.add(r.warehouseId);
      inTransit = moving.reduce(
        (sum, r) => sum + Math.max(0, r.quantity.toNumber() - r.consumedQty.toNumber()),
        0,
      );
    }
    type SignedLine = (typeof purchaseItems)[number];
    const ordered = (p: SignedLine) =>
      effectiveOrderQty(p.buyQty.toNumber(), p.orderQty?.toNumber());
    const due = (p: SignedLine) => Math.max(0, ordered(p) - p.receivedQty.toNumber());
    const needDue = (p: SignedLine) => Math.max(0, p.buyQty.toNumber() - p.receivedQty.toNumber());
    const sumOf = (items: SignedLine[], qty: (p: SignedLine) => number) =>
      items.reduce((sum, p) => sum + qty(p), 0);
    const [usable, oldLength] = splitByBarLength(purchaseItems, purchaseLengthMm);
    const onOrder = sumOf(usable, due);
    const onOrderNeed = sumOf(usable, needDue);
    const oldLengthNeed = sumOf(oldLength, needDue);
    const net = computeSteelNetRequirement({
      gross,
      issued,
      held: held + inTransit,
      onOrder,
      onOrderNeed,
      freeAvailable: input.freeAvailable,
      useFreeBeforeOnOrder: input.useFreeBeforeOnOrder,
    });
    const demandDropped = net.demandDropped || oldLengthNeed > 0;
    if (demandDropped) {
      this.logger.warn(
        `PI ${productionInvoiceId} vật tư ${materialId}: nhu cầu còn ${net.remainingNeed} cây ${purchaseLengthMm}mm nhưng đang chờ về ` +
          `${onOrder} cây (cần lúc ký ${onOrderNeed}) và ${oldLengthNeed} cây cỡ khác. KHÔNG tự sửa số đã ký với NCC, Mua hàng cần xem lại.`,
      );
    }
    return {
      ...net,
      demandDropped,
      gross,
      issued,
      held: held + inTransit,
      onOrder,
      onOrderNeed,
      inTransit,
      receivedOfSigned: sumOf(purchaseItems, (p) => p.receivedQty.toNumber()),
      signedEffective: sumOf(purchaseItems, ordered),
      signedDue: sumOf(purchaseItems, due),
      signedLines: purchaseItems.map((p) => ({ id: p.id.toString(), need: p.buyQty.toNumber() })),
      neededFromSigned: Math.min(net.needFromOrders, onOrder),
      purchaseLengthMm,
      heldWarehouseIds,
    };
  }

  /**
   * Số cây theo từng dài mà MỌI phương án đang dùng của lệnh cần cho 1 loại sắt. Cùng điều kiện "phủ đúng PI này" với
   * findConflictingStockLengthReason / SteelIssuesService: phương án neo thẳng PI (đợt gộp) HOẶC neo PO thành viên (SKU cắt riêng). Chỉ
   * APPROVED: DRAFT chưa phải nhu cầu thật, SUPERSEDED đã bị thay.
   */
  private async loadPlannedBars(
    tx: PrismaTx,
    productionInvoiceId: bigint,
    materialId: bigint,
  ): Promise<Map<number, number>> {
    const lines = await tx.cuttingProposalLine.findMany({
      where: {
        materialId,
        feasible: true,
        cuttingProposal: {
          status: CuttingProposalStatus.APPROVED,
          OR: [
            { productionInvoiceId },
            { productionOrder: { productionInvoiceItem: { productionInvoiceId } } },
          ],
        },
      },
      select: {
        bestStockLengthMm: true,
        totalBars: true,
        patterns: { select: { stockLengthMm: true, barCount: true } },
      },
    });
    const planned = new Map<number, number>();
    for (const l of lines) {
      const own = barsByStockLength(
        { bestStockLengthMm: l.bestStockLengthMm ?? 0, totalBars: l.totalBars },
        l.patterns,
      );
      for (const [lengthMm, bars] of own) {
        planned.set(lengthMm, (planned.get(lengthMm) ?? 0) + bars);
      }
    }
    return planned;
  }

  /**
   * Cây lẻ ở 1 dài (29/12/2026): cả lệnh còn phải lấy bao nhiêu cây ở kho (`need` = theo mọi phương án đang dùng, trừ số đã xuất) và đang giữ
   * sẵn bao nhiêu ở đúng kho này (`held`, gồm hàng lệnh đã mua về từ lúc còn dùng dài đó). Caller đã khoá stock_quant của ô.
   */
  private async loadOddBarNeed(
    tx: PrismaTx,
    input: {
      productionInvoiceId: bigint;
      materialId: bigint;
      warehouseId: bigint;
      lengthMm: number;
      planned: number;
    },
  ): Promise<{ need: number; held: number }> {
    const { productionInvoiceId, materialId, warehouseId, lengthMm } = input;
    const [holds, returns] = await Promise.all([
      tx.stockReservation.findMany({
        where: { productionInvoiceId, materialId, spec: '', stockLengthMm: lengthMm },
        select: { status: true, warehouseId: true, quantity: true, consumedQty: true },
      }),
      tx.steelReturn.findMany({
        where: { productionInvoiceId, materialId, lengthMm, status: 'CONFIRMED' },
        select: { bars: true, confirmedBars: true },
      }),
    ]);
    const returned = returns.reduce((sum, r) => sum + (r.confirmedBars ?? r.bars), 0);
    const consumed = holds.reduce((sum, h) => sum + h.consumedQty.toNumber(), 0);
    return {
      need: Math.max(0, input.planned - Math.max(0, consumed - returned)),
      held: holds
        .filter((h) => h.status === ReservationStatus.ACTIVE && h.warehouseId === warehouseId)
        .reduce((sum, h) => sum + Math.max(0, h.quantity.toNumber() - h.consumedQty.toNumber()), 0),
    };
  }

  /**
   * L7 (2026-08-26, rà soát sau khi mở lại auto_scan): cùng 1 loại sắt trong CÙNG 1 PI phải mua
   * chung ĐÚNG 1 cỡ cây - solver chạy RIÊNG cho từng SKU (requestForOrder gọi 1 lần/PO), nên 2 SKU
   * dùng chung loại sắt hoàn toàn có thể ra 2 "chiều dài tối ưu" khác nhau (vd Ghế A ra 5900mm,
   * Bàn B ra 6200mm) mà KHÔNG có bước nào đối chiếu hai kết quả với nhau. Không chặn ở đây thì
   * bước gộp PurchaseProposalItem bên dưới (approve()) gộp 2 nhu cầu thành 1 dòng và ÂM THẦM giữ
   * chiều dài của SKU duyệt TRƯỚC - SKU sau bị đặt sai cỡ cây, hao hụt thật cao hơn hẳn số solver
   * đã báo cho chính SKU đó (xem changelog rà soát 2026-08-26).
   *
   * KHÔNG cần tính năng "gộp đợt cắt" nào để bấm tới đây: 1 PI có ≥2 SKU dùng chung 1 loại sắt,
   * duyệt riêng từng cái - thao tác hoàn toàn bình thường - là đủ điều kiện.
   *
   * Gọi từ CẢ autoApproveBlockReason() (chặn SỚM ngay khi tự-duyệt, hiện lý do rõ trên displayReason)
   * LẪN approve() (chặn cả đường thủ công POST .../approve - cổng autoApproveBlockReason() KHÔNG
   * bảo vệ đường đó, xem docstring hàm này).
   *
   * 23/11/2026 (bắt được khi thử sống huỷ lệnh theo SKU): bỏ qua phương án APPROVED CÙNG NEO với phương án đang xét - đó là bản
   * cũ mà approve() sắp đánh SUPERSEDED (cùng transaction), không phải "SKU khác". Trước đây "Tính lại" lệnh gộp ra cỡ cây khác
   * với bản cũ luôn bị chặn ở đây.
   */
  private async findConflictingStockLengthReason(
    proposalId: bigint,
    targetProductionInvoiceId: bigint | null,
    db: Pick<PrismaServiceType, 'cuttingProposalLine' | 'material' | 'cuttingProposal'> = this
      .prisma,
  ): Promise<string | null> {
    // Không neo PI nào - không có "SKU khác cùng đợt" nào để đối chiếu.
    if (!targetProductionInvoiceId) return null;

    const self = await db.cuttingProposal.findUnique({
      where: { id: proposalId },
      select: { productionOrderId: true, productionInvoiceId: true },
    });
    // Rà soát 18/12 N3 (21/12/2026): loại phương án CÙNG neo. Neo lệnh SX: KHÔNG viết NOT { productionOrderId: X } - Prisma dịch ra
    // NOT ("productionOrderId" = X), phương án neo PI (productionOrderId NULL) bị rơi khỏi so cỡ cây. Giữ nhánh NULL tường minh.
    const notSameAnchor: Prisma.CuttingProposalWhereInput | null = self?.productionOrderId
      ? {
          OR: [{ productionOrderId: null }, { productionOrderId: { not: self.productionOrderId } }],
        }
      : self?.productionInvoiceId
        ? { NOT: { productionInvoiceId: self.productionInvoiceId, productionOrderId: null } }
        : null;

    const myLines = await db.cuttingProposalLine.findMany({
      where: { cuttingProposalId: proposalId, bestStockLengthMm: { not: null } },
      select: { materialId: true, bestStockLengthMm: true },
    });
    if (myLines.length === 0) return null;

    // Đối chiếu với CuttingProposalLine (KHÔNG phải PurchaseProposalItem) của mọi phương án KHÁC
    // còn APPROVED, neo vào CÙNG PI (trực tiếp hoặc qua PO thành viên) - đây là nguồn xác thực
    // duy nhất cho "SKU khác trong cùng PI đã chốt cây bao nhiêu". PurchaseProposalItem không dùng
    // được: dòng đó bị ghi đè khi "Tính lại" supersede, không còn giữ lịch sử từng SKU.
    const siblingLines = await db.cuttingProposalLine.findMany({
      where: {
        materialId: { in: [...new Set(myLines.map((l) => l.materialId))] },
        bestStockLengthMm: { not: null },
        cuttingProposalId: { not: proposalId },
        cuttingProposal: {
          status: CuttingProposalStatus.APPROVED,
          OR: [
            { productionInvoiceId: targetProductionInvoiceId },
            {
              productionOrder: {
                productionInvoiceItem: { productionInvoiceId: targetProductionInvoiceId },
              },
            },
          ],
          ...(notSameAnchor ? { AND: [notSameAnchor] } : {}),
        },
      },
      select: { materialId: true, bestStockLengthMm: true },
    });
    if (siblingLines.length === 0) return null;

    const conflictMaterialIds = new Set(
      myLines
        .filter((mine) =>
          siblingLines.some(
            (s) =>
              s.materialId === mine.materialId && s.bestStockLengthMm !== mine.bestStockLengthMm,
          ),
        )
        .map((l) => l.materialId),
    );
    if (conflictMaterialIds.size === 0) return null;

    const materials = await db.material.findMany({
      where: { id: { in: [...conflictMaterialIds] } },
      select: { code: true },
    });
    const labels =
      materials.length > 0
        ? materials.map((m) => m.code)
        : [...conflictMaterialIds].map((id) => id.toString());
    return (
      `vật tư ${labels.join(', ')} đã được SKU khác trong cùng đợt sản xuất này chốt cây dài ` +
      `khác - phải gộp đợt cắt các SKU dùng chung loại sắt này lại với nhau (KHÔNG được mua 2 cỡ ` +
      `cây cho cùng 1 loại sắt trong 1 đợt sản xuất)`
    );
  }

  /** Báo QLSX khi 1 CuttingProposal tự duyệt xong - im lặng, không chặn gì cả; lỗi bắn thông báo
   * (nếu có) chỉ log lại, không được làm hỏng luồng chính. Đi qua NotificationsService.emit()
   * (2026-09-25) thay vì ghi thẳng prisma.notification - xem NOTIFICATION_TYPES cho title/message/
   * người nhận. dedupeKey theo proposalId: tính lại NHIỀU LẦN cho cùng 1 CuttingProposal (hiếm - vd
   * retry lỗi mạng) gộp vào 1 dòng thay vì spam, nhưng KHÔNG gộp qua các lượt "Tính lại" tạo
   * proposal MỚI (mỗi phương án là 1 quyết định khác nhau, đáng có thông báo riêng).
   *
   * 2026-09-26 (người dùng chốt): CHỈ còn gọi cho `CUTTING_PROPOSAL_AUTO_APPROVED` - 3 nhánh
   * "không thành công" trước đây đã bị bỏ hẳn ở call site (xem comment trong luồng gọi), giữ
   * `type: NotificationType` chung chung ở đây (thay vì hardcode) để không phải sửa lại chữ ký hàm
   * nếu Phase 3 thêm type cắt sắt khác. */
  private async notifyProductionManagers(
    proposalId: bigint,
    type: NotificationType,
    params: { poNumber: string },
  ): Promise<void> {
    try {
      await this.notifications.emit(type, {
        entityId: proposalId.toString(),
        dedupeKey: `${type}:${proposalId}`,
        params: { ...params, proposalId: proposalId.toString() },
      });
    } catch (error) {
      this.logger.error(
        `Failed to create cutting-proposal notification: ${(error as Error).message}`,
      );
    }
  }

  /**
   * 1 dòng bom[] / piece_bom row - nhánh "chi tiết" (bom_part/part_bom) chưa có dữ liệu (chưa
   * xây bên admin) nên chưa gộp vào đây; mở rộng khi có.
   */
  /**
   * Nhu cầu MỖI BỘ theo (bomRevision -> materialId -> chiều dài đoạn) cho NHIỀU bản định mức
   * trong ĐÚNG 2 truy vấn.
   *
   * CỐ Ý không dùng lại buildBomRows(): hàm đó nhận 1 bomRevisionId và trả shape của solver
   * (kèm tên mảnh + segmentSpecId). Sửa nó thành nhận mảng sẽ đổi `where` từ `{ bomRevisionId }`
   * sang `{ in: [...] }`, mà cutting-proposals.service.spec.ts assert nguyên văn where cũ - phá
   * test của đường solver đang chạy tốt để tiết kiệm 6 dòng query là đánh đổi tồi. Trùng lặp ở
   * đây là có chủ ý.
   *
   * Gộp truy vấn là BẮT BUỘC: gọi theo vòng lặp từng đơn sẽ thành N+1 query - đây là chỗ tốn duy
   * nhất của getBatchSuggestions (phần tính toán chỉ ~0,2ms/lần).
   */
  async buildPerSetDemandByRevision(
    bomRevisionIds: bigint[],
  ): Promise<Map<bigint, Map<bigint, Map<number, number>>>> {
    const result = new Map<bigint, Map<bigint, Map<number, number>>>();
    if (bomRevisionIds.length === 0) return result;

    const [pieceBoms, bomPieces] = await Promise.all([
      this.prisma.pieceBom.findMany({
        where: { bomRevisionId: { in: bomRevisionIds } },
        include: { segmentSpec: true },
      }),
      this.prisma.bomPiece.findMany({ where: { bomRevisionId: { in: bomRevisionIds } } }),
    ]);

    const qtyPerUnitByKey = new Map(
      bomPieces.map((bp) => [`${bp.bomRevisionId}:${bp.pieceId}`, bp.qtyPerUnit]),
    );

    for (const row of pieceBoms) {
      const qtyPerUnit = qtyPerUnitByKey.get(`${row.bomRevisionId}:${row.pieceId}`) ?? 0;
      const qtyPerSet = qtyPerUnit * row.qtyPerPiece;
      // cutLengthMm là Decimal (2026-08-19, xem SegmentSpec) - PHẢI .toNumber() TRƯỚC khi dùng
      // làm khoá Map: 2 Decimal cùng giá trị không === nhau, dùng thẳng làm khoá sẽ gộp/tách
      // NHẦM các cỡ đoạn thay vì cộng dồn đúng 1 nhóm.
      const cutLengthMm = row.segmentSpec.cutLengthMm.toNumber();
      if (qtyPerSet <= 0 || cutLengthMm <= 0) continue;

      const byMaterial = result.get(row.bomRevisionId) ?? new Map<bigint, Map<number, number>>();
      const byCutLength = byMaterial.get(row.segmentSpec.materialId) ?? new Map<number, number>();
      // Cộng dồn: nhiều mảnh khác nhau có thể cùng dùng 1 (vật tư, chiều dài đoạn) - đúng cách
      // explode_bom của solver gom nhóm (solver-ts/propose.ts: groups[key][cut_len] += demand).
      byCutLength.set(cutLengthMm, (byCutLength.get(cutLengthMm) ?? 0) + qtyPerSet);
      byMaterial.set(row.segmentSpec.materialId, byCutLength);
      result.set(row.bomRevisionId, byMaterial);
    }
    return result;
  }

  /** `salesOrder` đọc trực tiếp ở CẤP ITEM, không suy qua `productionInvoice.salesOrder` - item
   *  chưa được gom (`productionInvoice: null`) vẫn phải hiện đúng PO gốc của nó. */
  private toBatchOrderDto(item: {
    id: bigint;
    quantity: number;
    prodApprovalStatus: ProdApprovalStatus | null;
    materialDeadline: Date | null;
    mfgProduct: { factoryCode: string; name: string | null };
    salesOrder: { orderCode: string } | null;
    stages: { stageType: ProdItemStageType; deadline: Date }[];
    productionInvoice: { code: string; deadline: Date | null } | null;
  }): CuttingBatchOrderDto {
    return new CuttingBatchOrderDto({
      productionInvoiceItemId: item.id.toString(),
      salesOrderCode: item.salesOrder?.orderCode ?? null,
      productionInvoiceCode: item.productionInvoice?.code ?? null,
      mfgProductCode: item.mfgProduct.factoryCode,
      mfgProductName: item.mfgProduct.name,
      quantity: item.quantity,
      prodApprovalStatus: item.prodApprovalStatus,
      deadline: frameDeadlineOf(item),
    });
  }

  /** Chấm 1 mức gộp (n đơn đầu tiên) - trả null nếu không chiều dài cây nào cắt nổi. */
  private buildBatchLevel(
    members: {
      item: Parameters<CuttingProposalsService['toBatchOrderDto']>[0];
      demand: Map<number, number>;
    }[],
    stockLengthsMm: number[],
    trimMm: number,
    kerfMm: number,
    thresholdPct: number,
  ): CuttingBatchLevelDto | null {
    const merged = new Map<number, number>();
    for (const m of members) {
      for (const [cutLengthMm, qty] of m.demand) {
        merged.set(cutLengthMm, (merged.get(cutLengthMm) ?? 0) + qty);
      }
    }
    const cutSizesMm = [...merged.keys()].sort((a, b) => b - a);
    const best = bestWasteAcrossStockLengths(cutSizesMm, stockLengthsMm, trimMm, kerfMm);
    if (best === null) return null;

    const minBars = this.minBarsFor(merged, stockLengthsMm, trimMm, kerfMm);
    // Lợi ích THẬT = cùng từng ấy đơn, cắt RIÊNG tốn mấy cây so với cắt CHUNG tốn mấy cây.
    // KHÔNG so số cây mức này với số cây mức 1: mức sau gồm nhiều đơn hơn nên đương nhiên cần
    // nhiều cây hơn, so như vậy luôn ra số âm và vô nghĩa.
    const barsSeparate = members.reduce(
      (sum, m) => sum + this.minBarsFor(m.demand, stockLengthsMm, trimMm, kerfMm),
      0,
    );

    // Cả đợt cắt cùng một lúc, và không được trễ hạn của đơn gấp nhất -> đơn có hạn xa nhất bị
    // cắt sớm đúng bằng độ chênh. Chỉ tính khi có >= 2 đơn CÓ hạn.
    const deadlines = members
      .map((m) => frameDeadlineOf(m.item))
      .filter((d): d is Date => d !== null)
      .map((d) => d.getTime());
    const daysCutEarly =
      deadlines.length >= 2
        ? Math.round((Math.max(...deadlines) - Math.min(...deadlines)) / 86_400_000)
        : null;

    return new CuttingBatchLevelDto({
      orderCount: members.length,
      // Nhãn theo MÃ SKU (factoryCode), không theo mã đơn hàng: hệ thống vận hành theo SKU, và 2
      // SKU của cùng 1 đơn sẽ cho ra nhãn trùng nhau y hệt nếu lấy mã đơn.
      orderLabels: members.map((m) => m.item.mfgProduct.factoryCode),
      cutSizesMm,
      stockLengthMm: best.stockLengthMm,
      minWastePct: best.minWastePct,
      minWastePerBarMm: best.minWastePerBarMm,
      minBars,
      barsSeparate,
      barsSavedVsSeparate: barsSeparate - minBars,
      daysCutEarly,
      meetsThreshold: best.minWastePct <= thresholdPct,
    });
  }

  /**
   * Cận dưới số cây phải mua cho một tập nhu cầu (chiều dài đoạn -> số lượng).
   *
   * Dùng `bestUsed` (tổng sắt+lưỡi lớn nhất nhét vừa 1 cây) làm mẫu số chứ KHÔNG dùng `usable`:
   * không cây nào chở nổi quá bestUsed, nên `ceil(cần / bestUsed)` vừa là cận dưới HỢP LỆ vừa
   * CHẶT HƠN ràng buộc `ceil(cần / usable)` của solver (solver-ts/optimize-material.ts) - vốn giả định
   * lấp đầy hoàn hảo nên không phản ánh được phần phí do không lấp kín được cây.
   */
  private minBarsFor(
    demand: Map<number, number>,
    stockLengthsMm: number[],
    trimMm: number,
    kerfMm: number,
  ): number {
    const sizes = [...demand.keys()];
    const best = bestWasteAcrossStockLengths(sizes, stockLengthsMm, trimMm, kerfMm);
    if (best === null || best.bestUsedMm <= 0) return 0;
    let neededMm = 0;
    for (const [cutLengthMm, qty] of demand) neededMm += qty * (cutLengthMm + kerfMm);
    return Math.ceil(neededMm / best.bestUsedMm);
  }

  /** Khoá nhớ kết quả xác minh = đúng mọi tham số dựng body solver (nhu cầu xếp theo cỡ để 2 cách cộng dồn ra cùng khoá). */
  private exactCheckKey(
    materialId: bigint,
    demand: Map<number, number>,
    stockLengths: number[],
    thresholdPct: number,
    maxSurplus: number,
    trimMm: number,
    kerfMm: number,
    machineBody: MachineSolverParams['body'],
  ): string {
    return JSON.stringify([
      materialId.toString(),
      [...demand.entries()].sort((a, b) => a[0] - b[0]),
      stockLengths,
      thresholdPct,
      maxSurplus,
      trimMm,
      kerfMm,
      machineBody,
    ]);
  }

  /** Kết quả xác minh chip đã có, giữ qua các lần tải trang - xem EXACT_CHECK_CACHE_TTL_MS. */
  private readonly exactCheckCache = new Map<string, { at: number; value: ExactCheckResult }>();

  /** Mốc lần dọn bản ghi DB quá hạn gần nhất (xem persistExactCheck). */
  private lastExactCheckCleanupAt = 0;

  /** Khoá DB = băm sha256 (khoá thật dài, chứa cả body máy) + số phiên bản bộ giải: đổi EXACT_CHECK_CACHE_VERSION là bỏ hết kết quả cũ. */
  private exactCheckDbKey(key: string): string {
    return createHash('sha256').update(`${EXACT_CHECK_CACHE_VERSION}|${key}`).digest('hex');
  }

  /**
   * Chỉ nhớ trong RAM; `persist` = true thì ghi nền thêm xuống DB (kết quả vừa giải xong). Nạp từ DB lên RAM thì truyền false.
   */
  private rememberExactCheck(key: string, value: ExactCheckResult, persist = true): void {
    this.exactCheckCache.delete(key);
    this.exactCheckCache.set(key, { at: Date.now(), value });
    // Map giữ thứ tự chèn -> khoá đầu là khoá cũ nhất.
    while (this.exactCheckCache.size > EXACT_CHECK_CACHE_MAX) {
      const oldest = this.exactCheckCache.keys().next().value;
      if (oldest === undefined) break;
      this.exactCheckCache.delete(oldest);
    }
    if (persist) void this.persistExactCheck(key, value);
  }

  /**
   * Ghi kết quả xác minh THÀNH CÔNG xuống DB để sống qua lần khởi động lại/ngủ của BE (Render free ngủ sau 15 phút). Lỗi chỉ log -
   * mất bản nhớ DB thì lần sau giải lại, không được làm hỏng request. Tiện thể dọn bản ghi quá hạn, tối đa 1 lần/EXACT_CHECK_DB_CLEANUP_INTERVAL_MS.
   */
  private async persistExactCheck(key: string, value: ExactCheckResult): Promise<void> {
    try {
      const dbKey = this.exactCheckDbKey(key);
      const result = value as unknown as Prisma.InputJsonObject;
      await this.prisma.cuttingExactCheck.upsert({
        where: { key: dbKey },
        create: { key: dbKey, result },
        update: { result, createdAt: new Date() },
      });
      if (Date.now() - this.lastExactCheckCleanupAt > EXACT_CHECK_DB_CLEANUP_INTERVAL_MS) {
        this.lastExactCheckCleanupAt = Date.now();
        await this.prisma.cuttingExactCheck.deleteMany({
          where: { createdAt: { lt: new Date(Date.now() - EXACT_CHECK_DB_TTL_MS) } },
        });
      }
    } catch (err) {
      this.logger.warn(
        `Không ghi được kết quả xác minh vào DB: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Tra kết quả xác minh đã nhớ cho nhiều khoá: RAM trước, khoá thiếu thì tra DB MỘT truy vấn cho cả lượt (có thì nạp lên RAM).
   * Dùng chung cho getBatchCandidates (cả 2 lượt) và getBatchFixOptions. Khoá không có trong kết quả = chưa từng giải. Lỗi DB chỉ log,
   * coi như chưa có.
   */
  private async lookupExactChecks(keys: string[]): Promise<Map<string, ExactCheckResult>> {
    const found = new Map<string, ExactCheckResult>();
    const missing: string[] = [];
    const now = Date.now();
    for (const key of new Set(keys)) {
      const cached = this.exactCheckCache.get(key);
      if (cached && now - cached.at < EXACT_CHECK_CACHE_TTL_MS) found.set(key, cached.value);
      else missing.push(key);
    }
    if (missing.length === 0) return found;
    try {
      const keyByDbKey = new Map(missing.map((k) => [this.exactCheckDbKey(k), k]));
      const rows = await this.prisma.cuttingExactCheck.findMany({
        where: {
          key: { in: [...keyByDbKey.keys()] },
          createdAt: { gt: new Date(now - EXACT_CHECK_DB_TTL_MS) },
        },
        select: { key: true, result: true },
      });
      for (const row of rows) {
        const key = keyByDbKey.get(row.key);
        const value = row.result as unknown as Partial<ExactCheckResult> | null;
        // Phòng bản ghi sai dạng (đổi cấu trúc kết quả mà quên tăng EXACT_CHECK_CACHE_VERSION) - bỏ qua, để giải lại.
        if (!key || !value || typeof value.wastePct !== 'number' || typeof value.bars !== 'number')
          continue;
        found.set(key, value as ExactCheckResult);
        this.rememberExactCheck(key, value as ExactCheckResult, false);
      }
    } catch (err) {
      this.logger.warn(
        `Không đọc được kết quả xác minh từ DB: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return found;
  }

  /**
   * Điền kết quả xác minh vào từng dòng đủ điều kiện (2026-09-24, mục 19).
   *
   * Lượt thường (deep=false): CHỈ tra nhớ RAM/DB (lookupExactChecks) rồi điền ô nào đã có - KHÔNG gọi solver, bảng trả ngay; ô chưa có
   * giữ ước tính (verified=false).
   *
   * Lượt kiểm bù (deep=true): ô chưa có thì giải bằng solver, theo thứ tự: ô ước tính CHƯA vượt ngưỡng trước (ước tính là cận dưới - đã
   * vượt thì chắc chắn vượt, giải chỉ để ra số chính xác; còn chưa vượt thì mới cần biết có "xanh giả" không), trong mỗi nhóm thì ít cỡ
   * đoạn trước (bài nhỏ nhanh, được nhiều ô hơn trong ngân sách). Mỗi lần gọi bị cắt timeout theo phần còn lại của EXACT_CHECK_DEEP_BATCH_BUDGET_MS
   * và hết ngân sách thì không gọi nữa - cả lượt trả về trong khoảng ngân sách, kịp trước timeout của FE.
   *
   * GHI ĐÈ TRỰC TIẾP lên `target.dto` (cùng tham chiếu object đã đưa vào response) - không trả
   * về gì, gọi nơi phải tự sort lại sau khi hàm này resolve (standaloneWastePct có thể đã đổi).
   */
  private async verifyExactStandaloneWasteBatch(
    targets: {
      dto: CandidateMaterialDto;
      materialId: bigint;
      demand: Map<number, number>;
      stockLengths: number[];
      thresholdPct: number;
      /** Thân máy của RIÊNG loại sắt này (kèm số cây/bó theo quy cách) - xem estimateMachineBody. */
      machineBody: MachineSolverParams['body'];
    }[],
    maxSurplus: number,
    trimMm: number,
    kerfMm: number,
    deep = false,
  ): Promise<void> {
    const deadline = Date.now() + EXACT_CHECK_DEEP_BATCH_BUDGET_MS;
    const keyed = targets.map((target) => ({
      target,
      key: this.exactCheckKey(
        target.materialId,
        target.demand,
        target.stockLengths,
        target.thresholdPct,
        maxSurplus,
        trimMm,
        kerfMm,
        target.machineBody,
      ),
    }));
    const apply = (target: (typeof targets)[number], result: ExactCheckResult) => {
      target.dto.standaloneWastePct = result.wastePct;
      target.dto.standaloneMinBars = result.bars;
      target.dto.stockLengthMm = result.stockLengthMm;
      target.dto.overThreshold = result.overThreshold;
      target.dto.verifiedLengthSource = result.lengthSource;
      target.dto.verified = true;
    };
    const known = await this.lookupExactChecks(keyed.map((k) => k.key));
    const todo: typeof keyed = [];
    for (const k of keyed) {
      const hit = known.get(k.key);
      if (hit) apply(k.target, hit);
      else todo.push(k);
    }
    if (!deep || todo.length === 0) return;

    // Sort ổn định: chưa vượt ngưỡng (ước tính) trước, rồi ít cỡ đoạn trước.
    todo.sort(
      (a, b) =>
        Number(a.target.dto.overThreshold) - Number(b.target.dto.overThreshold) ||
        a.target.demand.size - b.target.demand.size,
    );
    // Nhớ tạm theo ĐÚNG tham số dựng body gửi solver, CHỈ trong 1 lần gọi hàm này (1 lần tải trang):
    // cùng 1 loại sắt với cùng nhu cầu thường lặp ở nhiều SKU (đo 2026-10-21: [30×120, 60×240] lặp 11 SKU,
    // chiếm 73/79 s giải tuần tự) - cùng khoá = cùng body = cùng câu trả lời, nên giải 1 lần, mọi dòng
    // dùng chung. Lưu cả promise đang chạy để lời gọi trùng ĐỒNG THỜI cũng chờ chung, không bắn thêm.
    const memo = new Map<string, Promise<ExactCheckResult | null>>();
    let cursor = 0;
    const worker = async () => {
      while (cursor < todo.length) {
        const { target, key } = todo[cursor++];
        let pending = memo.get(key);
        if (!pending) {
          // Timeout cắt theo ngân sách còn lại: bài đang chạy cũng không được chờ quá mốc deadline.
          const timeoutMs = Math.min(EXACT_CHECK_DEEP_TIMEOUT_MS, deadline - Date.now());
          if (timeoutMs < EXACT_CHECK_MIN_CALL_MS) continue; // hết ngân sách chung - bỏ qua, giữ verified=false
          pending = this.verifyExactStandaloneWaste(
            target.materialId,
            target.demand,
            target.stockLengths,
            target.thresholdPct,
            maxSurplus,
            trimMm,
            kerfMm,
            target.machineBody,
            timeoutMs,
          ).then((r) => {
            // Chỉ lưu DB kết quả giải trọn (không hết giờ) - xem `complete` ở verifyExactStandaloneWaste.
            if (r) {
              const { complete, ...value } = r;
              this.rememberExactCheck(key, value, complete);
            }
            return r;
          });
          memo.set(key, pending);
        }
        const result = await pending;
        if (result === null) continue; // không xác minh được - giữ nguyên ước tính cũ
        apply(target, result);
      }
    };
    await Promise.all(
      // Song song ĐÚNG bằng số luồng bộ giải (mặc định 1) - gửi nhiều bài cùng lúc vào 1 luồng thì bài cuối hàng chờ
      // quá timeout rồi bị bỏ (đo 2026-10-24: 4 bài 0,1–16 s vẫn "chưa kiểm" vì xếp hàng).
      Array.from(
        {
          length: Math.min(
            Math.max(1, this.configService.get('solver.ts.workers', { infer: true }) ?? 1),
            todo.length,
          ),
        },
        worker,
      ),
    );
  }

  /**
   * Gọi THẲNG solver để biết CHÍNH XÁC (không phải cận dưới lý tưởng) 1 loại sắt của 1 SKU có cắt
   * được ở đúng `stockLengths` hay không, với ĐÚNG nhu cầu thật - xem changelog 2026-09-24 mục 19:
   * best-fill.util.ts giả định nguồn đoạn vô hạn nên có thể báo "xanh" (đạt ngưỡng) trong khi
   * solver thật auto-scan sang cây khác vì nhu cầu thật không tile gọn vào cây chuẩn.
   *
   * Dùng LẠI đúng endpoint /de_xuat/propose/ (không thêm route mới bên solver) - gửi 1 bom TỐI
   * GIẢN chỉ đúng loại sắt này: mỗi cỡ đoạn 1 dòng, `qty_per_part` = ĐÚNG số lượng cần,
   * `qty_per_set=1, num_sets=1` (explode_bom() nhân 3 số này lại nên viết cách nào cũng ra đúng
   * demand, không cần giữ cấu trúc BOM gốc). `auto_scan=false`: CHỈ chấm đúng stockLengths, không
   * cho solver tự dò - câu hỏi ở đây là "cây chuẩn có ăn hay không", không phải "cây nào ăn".
   *
   * Trả về null khi KHÔNG xác minh được (solver lỗi/timeout, hoặc feasible=false mà không có
   * best_achievable tức đoạn dài hơn cả cây) - gọi nơi PHẢI rơi về ước tính cũ, không được coi
   * null là "đạt" hay "không đạt".
   */
  private async verifyExactStandaloneWaste(
    materialId: bigint,
    demand: Map<number, number>,
    stockLengths: number[],
    thresholdPct: number,
    maxSurplus: number,
    trimMm: number,
    kerfMm: number,
    machineBody: MachineSolverParams['body'],
    /** Timeout HTTP của lần gọi - caller đã cắt theo phần còn lại của ngân sách cả lượt. */
    timeoutMs: number = EXACT_CHECK_DEEP_TIMEOUT_MS,
  ): Promise<(ExactCheckResult & { complete: boolean }) | null> {
    const bom: SolverBomRow[] = [...demand.entries()].map(([size, qty]) => ({
      part: '',
      qty_per_set: 1,
      material: materialId.toString(),
      spec: '',
      cut_length: size,
      qty_per_part: qty,
    }));
    let res: SolverProposeResponse;
    try {
      res = await this.solverClient.propose<SolverProposeResponse>(
        {
          num_sets: 1,
          bom,
          stock_lengths: stockLengths.join(' '),
          trim_start: trimMm,
          blade_width: kerfMm,
          // Cùng máy với đợt (2026-10-23): MC Tự động cắt theo bó nên cùng nhu cầu ra số cây khác MC Laser.
          ...machineBody,
          max_waste_percentage: thresholdPct,
          max_surplus: maxSurplus,
          // Câu 9-11 (24/11/2026): cây mua cuối cắt khúc thừa thành đoạn dư. Chỉ khi bật tồn đoạn - tắt thì đoạn dư không vào sổ
          // nào (review IT 26/11 mục 1.3).
          last_bar_fill: isSegmentStockEnabled(),
          auto_scan: false,
          // Còn ít thời gian thì bảo solver tự dừng sớm hơn timeout HTTP (trả "tốt nhất đang có" thay vì bị ngắt giữa chừng).
          time_limit_seconds: Math.min(
            EXACT_CHECK_DEEP_SOLVER_TIME_LIMIT_SEC,
            Math.max(1, Math.floor(timeoutMs / 1000) - 2),
          ),
        },
        timeoutMs,
        // C3 16/11: chỉ gọi từ màn gom đợt (getBatchCandidates / getBatchFixOptions) - xếp sau lượt giải chính thức.
        { priority: 'low' },
      );
    } catch {
      // Lỗi mạng/timeout/solver quá tải - KHÔNG được để 1 loại sắt xác minh hỏng làm sập cả
      // trang candidate list, rơi về ước tính cũ cho đúng loại này thôi.
      return null;
    }
    // res?. (không chỉ purchase_plan?.) - phòng cả ca response rỗng/không đúng dạng JSON kỳ vọng
    // (đã thấy khi test: mock externalApiService.post (qua SolverClientService) trả undefined mặc định cho các test KHÁC
    // không liên quan tới xác minh này, chưa từng gọi qua nhánh này trước 2026-09-24).
    const item = res?.purchase_plan?.[0];
    if (!item) return null;
    if (item.feasible) {
      // feasible=true KHÔNG đồng nghĩa đạt ngưỡng - pattern generation chỉ lọc hao hụt TỪNG CÂY,
      // tổng cả loại vẫn có thể vượt (over_threshold riêng, xem SolverProposeResponse doc).
      return {
        wastePct: item.waste_percentage ?? 0,
        bars: item.total_bars ?? 0,
        stockLengthMm: item.best_stock_length ?? stockLengths[0],
        overThreshold: item.over_threshold ?? false,
        // "fixed" = ĐÃ cắt được ở đúng stockLengths, mọi cây đều ≤ ngưỡng/cây (bộ lọc pattern).
        lengthSource: 'fixed' as const,
        // Có chiều dài bị hết giờ (timeout bị cắt theo ngân sách còn lại) -> số có thể chưa tối ưu: dùng cho lượt này, KHÔNG lưu DB.
        complete: (item.timeout_count ?? 0) === 0,
      };
    }
    if (item.best_achievable) {
      // ĐÃ THỬ nhưng vô nghiệm ở stockLengths với luật "MỌI cây đều ≤ ngưỡng/cây" (bộ lọc pattern
      // generation) - tức KHÔNG có cách nào cắt đúng số lượng thật mà cây nào cũng ≤ ngưỡng riêng.
      //
      // SUY LUẬN CHẶT (không phải phỏng đoán): generate_patterns() đã liệt kê HẾT các kiểu cắt ≤
      // ngưỡng/cây rồi thử phủ đúng nhu cầu CHỈ bằng các kiểu đó - thất bại. Vậy MỌI phương án cắt
      // hợp lệ khác (phủ đúng nhu cầu, dù bằng kiểu nào) BẮT BUỘC phải dùng ít nhất 1 kiểu KHÔNG ≤
      // ngưỡng - tức có sẵn ít nhất 1 cây tự nó vượt ngưỡng. Đây là sự thật toán học, không phải
      // ước tính: hao hụt ở cây chuẩn CHẮC CHẮN > ngưỡng (2026-09-24, theo đúng yêu cầu người dùng
      // sau khi chỉ ra bản trước "bịp bợm" vì trưng con số < ngưỡng cho 1 ca vốn KHÔNG đạt ngưỡng).
      //
      // waste_pct từ best_achievable (ratio=1.0, nới lỏng HẲN luật mỗi cây) KHÔNG dùng làm số
      // hiển thị chính nữa - nó chỉ là "tốt nhất có thể NẾU chấp nhận phá luật", một phương án
      // solver thật sự sẽ KHÔNG BAO GIỜ tự chọn (pattern generation loại nó ngay từ đầu). Giữ lại
      // trong response làm dữ liệu PHỤ (FE đưa vào tooltip), không phải con số "hao hụt sẽ đạt".
      return {
        wastePct: item.best_achievable.waste_pct,
        bars: item.best_achievable.bars,
        stockLengthMm: item.best_achievable.length,
        // LUÔN true - chứng minh chặt ở trên, không phải so sánh với wastePct (xem lý do KHÔNG so
        // sánh trực tiếp ngay phía trên).
        overThreshold: true,
        lengthSource: 'scan' as const,
        complete: !item.timed_out,
      };
    }
    return null;
  }

  /**
   * Xưởng (id + mã + tên) của 1 lượt tính. null/không tìm thấy = không áp luật số cỡ theo xưởng.
   */
  private async loadWorkshopInfo(
    workshopId: bigint | string | null | undefined,
  ): Promise<SolverJob['workshop']> {
    if (workshopId == null) return null;
    const workshop = await this.prisma.workshop.findUnique({
      where: { id: BigInt(workshopId) },
      select: { id: true, code: true, name: true },
    });
    return workshop
      ? { id: workshop.id.toString(), code: workshop.code, name: workshop.name }
      : null;
  }

  /** 1 lệnh SX cắt riêng: đúng 1 định mức, số bộ để solver tự nhân - hành vi có từ Phase 7. */
  /**
   * Số cần và số đoạn dư "có sẵn" theo ô (cỡ đoạn, bộ công đoạn) ở kho Phôi của lệnh / xưởng, sắp theo khoá. "Có sẵn" = dư dùng được
   * + phần PI đang giữ từ phương án sẽ bị thay. null = không xác định được kho.
   */
  async loadSegmentStockAvailability(
    input: {
      piId: bigint | null | undefined;
      workshopId: bigint | null | undefined;
      entries: { bomRevisionId: bigint; quantity: number }[];
      specIds: bigint[];
      selfProposalId?: bigint;
      /** Phương án chưa tạo: neo sẽ dùng. */
      anchor?: { productionOrderId: bigint | null; productionInvoiceId: bigint | null };
    },
    db: PrismaTx | PrismaServiceType = this.prisma,
  ): Promise<{
    warehouseId: bigint;
    cells: Array<{ segmentSpecId: string; steps: string; need: number; have: number }>;
  } | null> {
    if (!isSegmentStockEnabled() || !this.segmentStock) return null;
    const { piId, entries, specIds } = input;
    if (entries.length === 0 || specIds.length === 0) return null;
    const revIds = [...new Set(entries.map((e) => e.bomRevisionId))];
    const [bomPieces, pieceBoms] = await Promise.all([
      db.bomPiece.findMany({
        where: { bomRevisionId: { in: revIds } },
        select: { bomRevisionId: true, pieceId: true, qtyPerUnit: true },
      }),
      db.pieceBom.findMany({
        where: { bomRevisionId: { in: revIds }, segmentSpecId: { in: specIds } },
        select: {
          bomRevisionId: true,
          pieceId: true,
          segmentSpecId: true,
          qtyPerPiece: true,
          processSteps: true,
        },
      }),
    ]);
    const qpu = new Map(bomPieces.map((b) => [`${b.bomRevisionId}:${b.pieceId}`, b.qtyPerUnit]));
    const need = new Map<string, number>(); // `${spec}|${steps}`
    for (const e of entries) {
      for (const pb of pieceBoms) {
        if (pb.bomRevisionId !== e.bomRevisionId) continue;
        const qty =
          pb.qtyPerPiece * (qpu.get(`${pb.bomRevisionId}:${pb.pieceId}`) ?? 0) * e.quantity;
        if (qty <= 0) continue;
        const k = `${pb.segmentSpecId}|${normalizeSegmentSteps(pb.processSteps)}`;
        need.set(k, (need.get(k) ?? 0) + qty);
      }
    }
    const resolver = new WorkshopWarehouseResolver(db);
    const warehouse =
      piId != null
        ? await resolver.phoiWarehouseOfPi(piId)
        : input.workshopId != null
          ? await resolver.phoiWarehouseOf(input.workshopId)
          : null;
    if (!warehouse) return null;
    // Review IT 26/11 mục 3.2: "có sẵn" chỉ cộng phần đoạn dư mà các phương án SẼ BỊ THAY lúc duyệt phương án này (cùng neo SKU /
    // PI, như bước supersede của approve) đang giữ. Cộng cả phần của phương án SKU khác cùng PI thì lúc duyệt không nhả ra được, báo
    // "bấm Tính lại" mãi.
    const self =
      input.selfProposalId != null
        ? await db.cuttingProposal.findUnique({
            where: { id: input.selfProposalId },
            select: { productionOrderId: true, productionInvoiceId: true },
          })
        : (input.anchor ?? null);
    const anchor = self?.productionOrderId
      ? { productionOrderId: self.productionOrderId }
      : self?.productionInvoiceId
        ? { productionInvoiceId: self.productionInvoiceId }
        : null;
    const siblingIds =
      piId != null && anchor
        ? (
            await db.cuttingProposal.findMany({
              where: {
                ...anchor,
                ...(input.selfProposalId != null ? { id: { not: input.selfProposalId } } : {}),
                status: { in: [CuttingProposalStatus.DRAFT, CuttingProposalStatus.APPROVED] },
              },
              select: { id: true },
            })
          ).map((p) => p.id)
        : [];
    const [surplus, own] = await Promise.all([
      this.segmentStock.readSurplusMany(db, warehouse.id, specIds),
      piId != null && siblingIds.length > 0
        ? this.segmentStock.allocatedFromStockByPi(db, piId, siblingIds)
        : Promise.resolve(new Map<string, { warehouseId: bigint; qty: number }>()),
    ]);
    const cells = [...need.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, n]) => {
        const ownQty = own.get(k);
        const have =
          (surplus.get(k) ?? 0) + (ownQty && ownQty.warehouseId === warehouse.id ? ownQty.qty : 0);
        const [segmentSpecId, steps] = k.split('|');
        return { segmentSpecId, steps, need: n, have };
      });
    return { warehouseId: warehouse.id, cells };
  }

  /**
   * Câu 14a + mục 2 (nghiệp vụ 24/11/2026): "kho Phôi có 5 đoạn dư 1.990 mm, lệnh mới cần 30 -> dùng 5 đoạn dư trước, chỉ cắt 25".
   * Số cần theo (cỡ đoạn, bộ công đoạn) của các SKU trong job; đoạn dư chỉ dùng cho đúng bộ công đoạn (câu 12b: đoạn dư đã làm đủ
   * công đoạn như đoạn của lệnh). Có sẵn = dư dùng được của ô + phần chính PI này đang giữ từ phương án cũ (sẽ nhả khi phương án này
   * thay). Trả bom tuyệt đối (num_sets = 1) đã trừ; null khi tắt / không có gì để trừ.
   */
  private async planSegmentStockUse(
    proposalId: bigint,
    job: SolverJob,
  ): Promise<{ use: SegmentStockUse[]; bomRows: SolverBomRow[] } | null> {
    if (!isSegmentStockEnabled() || !this.segmentStock || !job.stockDemand) return null;
    const { piId, entries } = job.stockDemand;
    if (entries.length === 0) return null;
    const specIds = [...new Set([...job.segmentSpecLookup.values()].map((v) => v.toString()))].map(
      (v) => BigInt(v),
    );
    if (specIds.length === 0) return null;
    const stock = await this.loadSegmentStockAvailability({
      piId,
      workshopId: job.stockDemand.workshopId,
      entries,
      specIds,
      selfProposalId: proposalId,
    });
    if (!stock) return null;
    const use: SegmentStockUse[] = [];
    const usedBySpec = new Map<string, number>();
    // Tính cắt nháp (Quản lý 08/12/2026, câu 1): lượt tính TRƯỚC khi có lệnh KHÔNG giữ đoạn dư nữa (trước đây giữ ngay lúc tính -
    // nghiệp vụ 26/11 câu 4). Chỉ đọc số dư để trừ vào phương án; đoạn được giữ MỘT lần lúc Sếp duyệt (allocateSegmentStockUse). Hai
    // nháp cùng thấy một số dư: nháp nào Sếp duyệt trước lấy, nháp sau bị chặn gửi Sếp / duyệt (assertPreSolvedStockStillAvailable).
    for (const { segmentSpecId: spec, steps, need: n, have } of stock.cells) {
      const take = Math.floor(Math.min(n, have) + 1e-9);
      if (take <= 0) continue;
      use.push({
        warehouse_id: stock.warehouseId.toString(),
        segment_spec_id: spec,
        segment_steps: steps,
        qty: take,
      });
      usedBySpec.set(spec, (usedBySpec.get(spec) ?? 0) + take);
    }
    if (use.length === 0) return null;
    // Bom tuyệt đối rồi trừ theo cỡ đoạn (khoá material:cut_length -> segmentSpecId như segmentSpecLookup).
    const left = new Map(usedBySpec);
    const rows: SolverBomRow[] = [];
    for (const row of job.bomRows) {
      let qty = row.qty_per_set * row.qty_per_part * job.numSets;
      const spec = job.segmentSpecLookup.get(`${row.material}:${row.cut_length}`)?.toString();
      const l = spec ? (left.get(spec) ?? 0) : 0;
      if (l > 0) {
        const cut = Math.min(l, qty);
        qty -= cut;
        left.set(spec!, l - cut);
      }
      if (qty > 0) rows.push({ ...row, qty_per_set: 1, qty_per_part: qty });
    }
    // Đoạn dư phủ hết mọi cỡ: bom rỗng - nơi gọi không gọi bộ giải, lưu phương án "chỉ dùng kho" (review IT 26/11 mục 3.5; trước
    // đây trả null rồi cắt + mua đủ, trái quyết định "bắt buộc trừ đoạn tồn").
    this.logger.log(
      `Cutting proposal ${proposalId}: dùng ${use.reduce((t, u) => t + u.qty, 0)} đoạn dư kho Phôi ${stock.warehouseId} trước khi tính cắt`,
    );
    return { use, bomRows: rows };
  }

  /** approve(): giữ đoạn dư đã trừ lúc tính (requestParams.segment_stock_use) cho PI của phương án. */
  private async allocateSegmentStockUse(
    tx: PrismaTx,
    proposalId: bigint,
    requestParams: Prisma.JsonValue,
    piId: bigint | null | undefined,
    actorUserId: string | null,
    source: CutPlanSource,
  ): Promise<void> {
    const use = (requestParams as { segment_stock_use?: SegmentStockUse[] } | null)
      ?.segment_stock_use;
    if (!use || use.length === 0) return;
    // Review IT 26/11 mục 3.6: phương án tính TRƯỚC PI không được "Tính lại" (luật 23/11) - thiếu đoạn dư lúc duyệt thì giữ phần còn
    // lại, phần thiếu thành số cần cắt thêm ở tổ Phôi (số cần đọc theo nhật ký giữ đoạn thật), ghi lại số đã giữ vào requestParams.
    // Phương án thường vẫn báo "Tính lại" để ra phương án cắt đủ.
    const precomputed =
      (await tx.cuttingProposalItem.count({ where: { cuttingProposalId: proposalId } })) > 0;
    const fail = (msg: string, redo: string) =>
      new ConflictException(`${msg} - ${recutHintOr(source, redo)}.`);
    if (!this.segmentStock || !piId) {
      throw fail(
        `Phương án cắt ${proposalId} đã trừ đoạn dư trong kho nhưng không giữ được đoạn (chưa có lệnh sản xuất)`,
        'bấm "Tính lại"',
      );
    }
    // Mục 3.7: tồn đoạn đã tắt, hoặc kho đã tính khác kho Phôi thật của lệnh -> không giữ được đúng.
    let skipAll = false;
    if (!isSegmentStockEnabled()) {
      if (!precomputed) {
        throw fail(
          `Tồn đoạn theo lệnh đang tắt nhưng phương án cắt ${proposalId} đã trừ đoạn dư trong kho`,
          'bấm "Tính lại"',
        );
      }
      skipAll = true;
    }
    const phoi = skipAll
      ? null
      : await new WorkshopWarehouseResolver(tx).phoiWarehouseOfPi(piId).catch(() => null);
    const kept: SegmentStockUse[] = [];
    let short = 0;
    // Nháp tính trước 08/12/2026 đã giữ đoạn ngay lúc tính (gắn sang PI khi tạo lệnh) - chỉ giữ thêm phần còn thiếu. Nháp từ 08/12
    // không giữ gì lúc tính (Quản lý câu 1) nên ở đây giữ toàn bộ.
    const heldLogs = await tx.segmentReservationLog.findMany({
      where: {
        refType: CUTTING_PROPOSAL_SEGMENT_REF,
        refId: proposalId.toString(),
        kind: { in: ['SURPLUS_IN', 'RELEASE'] },
        reservation: { productionInvoiceId: piId },
      },
      select: {
        kind: true,
        qty: true,
        reservation: { select: { warehouseId: true, segmentSpecId: true, segmentSteps: true } },
      },
    });
    const heldByCell = new Map<string, number>();
    for (const l of heldLogs) {
      const k = `${l.reservation.warehouseId}|${l.reservation.segmentSpecId}|${l.reservation.segmentSteps}`;
      heldByCell.set(
        k,
        (heldByCell.get(k) ?? 0) + (l.kind === 'SURPLUS_IN' ? 1 : -1) * l.qty.toNumber(),
      );
    }
    // Sắp theo chữ thì id khác số chữ số (9 / 10) khoá ngược chiều, có thể deadlock (review IT 26/11 mục 3.7).
    for (const u of [...use].sort(compareSegmentUse)) {
      if (skipAll || !phoi || phoi.id.toString() !== u.warehouse_id) {
        if (!precomputed) {
          throw fail(
            `Phương án cắt ${proposalId} trừ đoạn dư ở kho khác kho Phôi của lệnh`,
            'bấm "Tính lại" để tính với kho đúng',
          );
        }
        short += u.qty;
        continue;
      }
      const already = Math.max(
        0,
        heldByCell.get(`${u.warehouse_id}|${u.segment_spec_id}|${u.segment_steps}`) ?? 0,
      );
      const want = Math.max(0, u.qty - already);
      const r =
        want > 1e-9
          ? await this.segmentStock.allocateSurplusToOrder(tx, {
              warehouseId: BigInt(u.warehouse_id),
              segmentSpecId: BigInt(u.segment_spec_id),
              segmentSteps: u.segment_steps,
              productionInvoiceId: piId,
              qty: want,
              refType: CUTTING_PROPOSAL_SEGMENT_REF,
              refId: proposalId.toString(),
              note: 'Phương án cắt dùng đoạn dư trong kho trước khi cắt',
              actorId: actorUserId ?? undefined,
            })
          : { allocatedQty: 0 };
      const got = Math.min(u.qty, already + r.allocatedQty);
      if (got + 1e-9 < u.qty) {
        if (!precomputed) {
          throw fail(
            `Đoạn dư trong kho Phôi đã bị lệnh khác dùng (cần ${u.qty}, còn ${got})`,
            'bấm "Tính lại" để tính với số dư mới',
          );
        }
        short += u.qty - got;
      }
      if (got > 0) kept.push({ ...u, qty: got });
    }
    if (short > 0) {
      // Hướng dẫn cắt đọc segment_stock_use: ghi đúng số đã giữ để "có sẵn" khớp thật.
      await tx.cuttingProposal.update({
        where: { id: proposalId },
        data: {
          requestParams: {
            ...(requestParams as Record<string, unknown>),
            segment_stock_use: kept,
            segment_stock_short: short,
          } as Prisma.InputJsonValue,
        },
      });
      this.logger.warn(
        `Phương án cắt tính trước ${proposalId}: thiếu ${short} đoạn dư lúc duyệt - giữ phần còn lại, phần thiếu thành số cần cắt thêm`,
      );
    }
  }

  private async buildOrderJob(productionOrderId: bigint): Promise<SolverJob> {
    const order = await this.prisma.productionOrder.findUniqueOrThrow({
      where: { id: productionOrderId },
      include: {
        productionInvoiceItem: {
          select: {
            workshopId: true,
            productionInvoiceId: true,
            salesOrder: { select: { orderCode: true } },
            productionInvoice: {
              select: {
                solverMaxWastePctOverride: true,
                solverAllowCustomLength: true,
                solverMachine: true,
                solverStockLengthsByMaterial: true,
                solverTimeLimitSecondsOverride: true,
              },
            },
          },
        },
      },
    });
    const { bomRows, segmentSpecLookup, segmentNames } = await this.buildBomRows(
      order.bomRevisionId,
    );
    // Nhãn hiện trong thông báo cho Sếp/QLSX ("Đề xuất cắt sắt cho ... đã tính xong") - ưu tiên mã
    // đơn Sales gốc (xem trao đổi 2026-08-18), fallback poNumber nội bộ khi SKU không gắn đơn nào.
    const label = order.productionInvoiceItem.salesOrder?.orderCode ?? order.poNumber;
    return {
      label,
      ...(order.productionInvoiceItem.productionInvoiceId
        ? {
            stockDemand: {
              piId: order.productionInvoiceItem.productionInvoiceId,
              entries: [{ bomRevisionId: order.bomRevisionId, quantity: order.quantity }],
            },
          }
        : {}),
      numSets: order.quantity,
      bomRows,
      segmentSpecLookup,
      segmentNames,
      // `?.` phòng hờ - tại thời điểm ProductionOrder tồn tại, item LUÔN đã có productionInvoice
      // (không thể lên PO mà chưa được gom vào PI nào), nhưng quan hệ vẫn khai nullable ở schema.
      maxWastePctOverride:
        order.productionInvoiceItem.productionInvoice?.solverMaxWastePctOverride?.toNumber() ??
        null,
      allowCustomLength:
        order.productionInvoiceItem.productionInvoice?.solverAllowCustomLength ?? null,
      stockLengthsByMaterial:
        (order.productionInvoiceItem.productionInvoice
          ?.solverStockLengthsByMaterial as StockLengthsByMaterial | null) ?? null,
      timeLimitSecondsOverride:
        order.productionInvoiceItem.productionInvoice?.solverTimeLimitSecondsOverride ?? null,
      machine: order.productionInvoiceItem.productionInvoice?.solverMachine ?? null,
      workshop: await this.loadWorkshopInfo(order.productionInvoiceItem.workshopId),
    };
  }

  /**
   * Cả một đợt gộp: nhiều sản phẩm, mỗi cái một định mức và một số lượng khác nhau.
   *
   * `num_sets` của solver là hệ số nhân DÙNG CHUNG cho toàn bộ bom[] nên không diễn tả được
   * "SKU A làm 10 bộ, SKU B làm 25 bộ". Cách duy nhất đúng là quy về NHU CẦU TUYỆT ĐỐI:
   * nhân sẵn số lượng vào từng dòng rồi gửi `num_sets = 1`.
   *
   *   qty tuyệt đối = qty_per_set (số mảnh/bộ) × qty_per_part (số đoạn/mảnh) × số bộ của lệnh SX
   *
   * Cách này đã chạy thật và đo được trên dữ liệu J55 + Ghế tình yêu trước khi viết plan.
   */
  private async buildInvoiceJob(productionInvoiceId: bigint): Promise<SolverJob> {
    const pi = await this.prisma.productionInvoice.findUniqueOrThrow({
      where: { id: productionInvoiceId },
      include: { items: { include: { productionOrder: true, mfgProduct: true } } },
    });

    const orders = pi.items
      .map((it) => ({ order: it.productionOrder, code: it.mfgProduct.factoryCode }))
      .filter((x): x is { order: NonNullable<typeof x.order>; code: string } => x.order !== null)
      // Huỷ lệnh theo SKU (23/11/2026): tính lại phương án sau khi huỷ chỉ gồm các SKU còn chạy.
      .filter(({ order }) => !isCancelledOrder(order));
    if (orders.length === 0) {
      throw new NotFoundException(
        `Đợt gộp ${pi.code} chưa có lệnh sản xuất nào (SKU phải được duyệt trước khi tính phương án cắt)`,
      );
    }

    const { bomRows, segmentSpecLookup, segmentNames } = await this.aggregateDemand(
      orders.map(({ order, code }) => ({
        code,
        bomRevisionId: order.bomRevisionId,
        quantity: order.quantity,
      })),
    );

    return {
      label: pi.code,
      stockDemand: {
        piId: pi.id,
        entries: orders.map(({ order }) => ({
          bomRevisionId: order.bomRevisionId,
          quantity: order.quantity,
        })),
      },
      numSets: 1,
      bomRows,
      segmentSpecLookup,
      segmentNames,
      maxWastePctOverride: pi.solverMaxWastePctOverride?.toNumber() ?? null,
      allowCustomLength: pi.solverAllowCustomLength,
      stockLengthsByMaterial:
        (pi.solverStockLengthsByMaterial as StockLengthsByMaterial | null) ?? null,
      timeLimitSecondsOverride: pi.solverTimeLimitSecondsOverride ?? null,
      machine: pi.solverMachine,
      // Mọi dòng lệnh của 1 PI cùng 1 xưởng - lấy dòng đầu tiên đã có xưởng (chưa có thì null).
      workshop: await this.loadWorkshopInfo(
        pi.items.find((it) => it.workshopId != null)?.workshopId ?? null,
      ),
    };
  }

  /**
   * Gộp nhu cầu của NHIỀU sản phẩm (mỗi cái một định mức + một số lượng) thành 1 bom[] tuyệt đối cho
   * solver - lõi dùng chung của buildInvoiceJob (PI gộp đã có lệnh SX) và buildBatchJob (lượt tính
   * TRƯỚC PI, đọc từ ảnh chụp CuttingProposalItem).
   *
   * Gom theo (materialId, cutLengthMm): 2 sản phẩm khác nhau dùng CÙNG cỡ đoạn của CÙNG loại sắt
   * thì với solver chỉ là một nhu cầu duy nhất - đây chính là chỗ gộp sinh ra lợi ích.
   */
  async aggregateDemand(
    entries: { code: string; bomRevisionId: bigint; quantity: number }[],
    /** Đang trong transaction thì truyền vào, khỏi xin thêm kết nối. */
    db: PrismaServiceType | PrismaTx = this.prisma,
  ): Promise<{
    bomRows: SolverBomRow[];
    segmentSpecLookup: Map<string, bigint>;
    segmentNames: Map<string, string[]>;
  }> {
    const demand = new Map<string, SolverBomRow>();
    const segmentSpecLookup = new Map<string, bigint>();
    const segmentNames = new Map<string, string[]>();
    // C5 16/11: định mức của MỌI SKU đọc 1 lần (2 câu) thay vì 2 câu mỗi SKU.
    const builtByRevision = await this.buildBomRowsMany(
      entries.map((e) => e.bomRevisionId),
      db,
    );
    for (const { code, bomRevisionId, quantity } of entries) {
      const built = builtByRevision.get(bomRevisionId)!;
      for (const [key, specId] of built.segmentSpecLookup) {
        segmentSpecLookup.set(key, specId);
      }
      // Gộp tên mảnh qua CÁC SKU: cùng 1 cỡ đoạn của cùng loại sắt có thể là "chân bàn" của SKU
      // này và "chân ghế" của SKU kia - bản in phải hiện đủ cả hai thì thợ mới biết đoạn cắt ra
      // đi về đâu.
      for (const [key, names] of built.segmentNames) {
        const merged = segmentNames.get(key);
        if (merged) {
          for (const n of names) if (!merged.includes(n)) merged.push(n);
        } else {
          segmentNames.set(key, [...names]);
        }
      }
      for (const row of built.bomRows) {
        const key = `${row.material}:${row.cut_length}`;
        const absoluteQty = row.qty_per_set * row.qty_per_part * quantity;
        const existing = demand.get(key);
        if (existing) {
          existing.qty_per_part += absoluteQty;
        } else {
          demand.set(key, {
            // Tên gộp để đọc log/rawResponse còn biết đoạn này của sản phẩm nào.
            part: `${code}·${row.part}`,
            qty_per_set: 1,
            material: row.material,
            spec: '',
            cut_length: row.cut_length,
            qty_per_part: absoluteQty,
          });
        }
      }
    }
    return { bomRows: [...demand.values()], segmentSpecLookup, segmentNames };
  }

  /**
   * Đầu vào solver cho lượt tính TRƯỚC PI (luồng "Solve trước → tạo PI", 2026-09-30): đọc từ ảnh
   * chụp CuttingProposalItem (BOM revision + số lượng TẠI THỜI ĐIỂM bấm Tính) và thông số cắt lưu
   * ở CuttingProposal.solverOptions - chưa có PO/PI nào để đọc. Cùng lõi gộp nhu cầu với
   * buildInvoiceJob nên 1 SKU hay N SKU đều ra bom[] tuyệt đối với num_sets = 1.
   */
  private async buildBatchJob(proposalId: bigint): Promise<SolverJob> {
    const proposal = await this.prisma.cuttingProposal.findUniqueOrThrow({
      where: { id: proposalId },
      include: { items: { include: { productionInvoiceItem: { include: { mfgProduct: true } } } } },
    });
    if (proposal.items.length === 0) {
      throw new NotFoundException(
        `Phương án cắt ${proposalId} không có SKU nào trong ảnh chụp đầu vào`,
      );
    }
    const options = (proposal.solverOptions ?? {}) as {
      solverMaxWastePctOverride?: number;
      solverAllowCustomLength?: boolean;
      solverMachine?: SolverMachine;
      solverStockLengthsByMaterial?: StockLengthsByMaterial;
      solverTimeLimitSecondsOverride?: number;
      workshopId?: string;
    };
    const codes = proposal.items.map((it) => it.productionInvoiceItem.mfgProduct.factoryCode);
    // Câu 14a + mục 2: lượt "Tính" ở gom đợt cắt là luồng chính của KHSX - cũng trừ đoạn dư kho Phôi của xưởng đã chọn (thử sống 25/11).
    const stockDemand = options.workshopId
      ? {
          piId: null,
          workshopId: BigInt(options.workshopId),
          entries: proposal.items.map((it) => ({
            bomRevisionId: it.bomRevisionId,
            quantity: it.quantity,
          })),
        }
      : undefined;
    const { bomRows, segmentSpecLookup, segmentNames } = await this.aggregateDemand(
      proposal.items.map((it) => ({
        code: it.productionInvoiceItem.mfgProduct.factoryCode,
        bomRevisionId: it.bomRevisionId,
        quantity: it.quantity,
      })),
    );
    return {
      label: [...new Set(codes)].join(', '),
      ...(stockDemand ? { stockDemand } : {}),
      numSets: 1,
      bomRows,
      segmentSpecLookup,
      segmentNames,
      maxWastePctOverride: options.solverMaxWastePctOverride ?? null,
      allowCustomLength: options.solverAllowCustomLength ?? null,
      stockLengthsByMaterial: options.solverStockLengthsByMaterial ?? null,
      timeLimitSecondsOverride: options.solverTimeLimitSecondsOverride ?? null,
      machine: options.solverMachine ?? null,
      workshop: await this.loadWorkshopInfo(options.workshopId ?? null),
    };
  }

  /**
   * LƯU Ý cho đường ƯỚC TÍNH NHANH (best-fill trong previewBatch/getBatchSuggestions/getBatchCandidates):
   * với MC Tự động nó chỉ đổi tề đầu/lưỡi sang cặp Mctd, KHÔNG tính ràng buộc bó (hệ số bó, cắt tay tối đa,
   * số cỡ đoạn/kiểu cắt) nên LẠC QUAN hơn thực tế. Số chính thức là lượt solver (và số xác minh bằng
   * solver ở getBatchCandidates, đã gửi đủ tham số bó).
   *
   * Máy cắt áp cho một lượt tính: `chosen` (KHSX chọn cho đợt) ưu tiên, không có thì
   * `SystemConfig.solverMachine`. Thiếu cả hai (cấu hình cũ/spec mock) = MC Laser - đúng hành vi trước
   * khi có tính năng, nên đường laser KHÔNG đổi gì ngoài việc gửi thêm `machine:'laser'` tường minh.
   *
   * MC Tự động: tề đầu/lưỡi lấy từ cặp `solverMctd*` (KHÔNG dùng `solverTrimStartMm`/`solverBladeWidthMm`
   * của MC Laser), kèm hệ số bó + giới hạn cắt tay + số cỡ đoạn tối đa/kiểu cắt.
   */
  private resolveMachineParams(
    config: Pick<
      SystemConfig,
      | 'solverMachine'
      | 'solverTrimStartMm'
      | 'solverBladeWidthMm'
      | 'solverMctdTrimStartMm'
      | 'solverMctdBladeWidthMm'
      | 'solverBundleFactors'
      | 'solverMaxManualCuts'
      | 'solverMaxSizesPerPattern'
      | 'solverLaserMinTailMm'
    >,
    chosen: SolverMachine | 'laser_tu_dong' | null | undefined,
  ): MachineSolverParams {
    const machine = chosen ?? config.solverMachine ?? SolverMachine.laser;
    // Chế độ 2 máy (Quản lý 01/12 câu 7a): mọi kiểu cắt tính theo lưỡi / tề đầu MC Tự động, kèm tham số bó để
    // bộ giải chia kiểu cắt sang bó / cắt tay / Laser sau khi giải.
    if (machine === SolverMachine.tu_dong || machine === 'laser_tu_dong') {
      return {
        machine,
        trimStart: config.solverMctdTrimStartMm,
        bladeWidth: config.solverMctdBladeWidthMm.toNumber(),
        body: {
          machine,
          bundle_factors: config.solverBundleFactors as number[],
          max_manual_cuts: config.solverMaxManualCuts,
          max_sizes_per_pattern: config.solverMaxSizesPerPattern,
          laser_min_tail_mm: config.solverLaserMinTailMm,
        },
      };
    }
    return {
      machine,
      trimStart: config.solverTrimStartMm,
      bladeWidth: config.solverBladeWidthMm.toNumber(),
      body: { machine: 'laser', laser_min_tail_mm: config.solverLaserMinTailMm },
    };
  }

  /**
   * Thân máy cho lượt ƯỚC TÍNH 1 loại sắt (17/12/2026, lỗi Q1): `machineParams.body` + số cây/bó RIÊNG của đúng loại sắt này
   * (`bundle_factors_by_material`, chỉ MC Tự động / 2 máy và khi bảng theo quy cách có dữ liệu) - giống lượt tính thật để ước tính
   * không ép mua đủ 1 bó chung. Quy cách ngoài bảng KHÔNG chặn: MC Tự động thuần không gửi khoá, 2 máy gửi null.
   */
  private estimateMachineBody(
    config: Pick<SystemConfig, 'solverBundleFactorsBySpec'>,
    machineParams: MachineSolverParams,
    material: { id: bigint; name: string | null; spec: string | null } | undefined,
  ): MachineSolverParams['body'] {
    const splitMode = machineParams.machine === 'laser_tu_dong';
    if (!material || (machineParams.machine !== SolverMachine.tu_dong && !splitMode)) {
      return machineParams.body;
    }
    const factors = buildBundleFactorsByMaterial(
      [material],
      parseBundleFactorsBySpec(config.solverBundleFactorsBySpec),
      { splitMode, blockMissing: false },
    );
    return Object.keys(factors).length > 0
      ? { ...machineParams.body, bundle_factors_by_material: factors }
      : machineParams.body;
  }

  /**
   * Chiều dài cây áp cho MỘT quy cách: ưu tiên lựa chọn của đợt (KHSX chọn trên màn "Tối ưu cắt
   * sắt", `ProductionInvoice.solverStockLengthsByMaterial`), không có thì rơi về chiều dài chuẩn
   * của công ty (`SystemConfig.solverStockLengths`).
   *
   * Trả về MẢNG dù lựa chọn chỉ là 1 số: cả `bestWasteAcrossStockLengths()` lẫn solver đều nhận
   * danh sách rồi tự chọn cây tốt nhất trong đó - "chọn 1 cây" nghĩa là danh sách chỉ có đúng nó.
   */
  private resolveStockLengths(
    materialId: bigint,
    chosen: StockLengthsByMaterial | null | undefined,
    defaults: number[],
  ): number[] {
    return resolveMaterialStockLengths(chosen?.[materialId.toString()], defaults);
  }

  private async buildBomRows(bomRevisionId: bigint): Promise<BuiltBomRows> {
    return (await this.buildBomRowsMany([bomRevisionId])).get(bomRevisionId)!;
  }

  /** buildBomRows() cho nhiều bản định mức trong 2 câu truy vấn (C5 16/11). Bản nào không có dòng định mức -> 404 như cũ. */
  private async buildBomRowsMany(
    bomRevisionIds: bigint[],
    db: PrismaServiceType | PrismaTx = this.prisma,
  ): Promise<Map<bigint, BuiltBomRows>> {
    const ids = [...new Set(bomRevisionIds)];
    // 1 bản định mức: giữ đúng câu truy vấn cũ (bằng nhau), không cần chia theo bản.
    const single = ids.length === 1;
    const where = single ? { bomRevisionId: ids[0] } : { bomRevisionId: { in: ids } };
    const [allPieceBoms, allBomPieces] = await Promise.all([
      db.pieceBom.findMany({ where, include: { piece: true, segmentSpec: true } }),
      db.bomPiece.findMany({ where }),
    ]);
    const out = new Map<bigint, BuiltBomRows>();
    for (const id of ids) {
      out.set(
        id,
        this.toBomRows(
          id,
          single ? allPieceBoms : allPieceBoms.filter((r) => r.bomRevisionId === id),
          single ? allBomPieces : allBomPieces.filter((r) => r.bomRevisionId === id),
        ),
      );
    }
    return out;
  }

  private toBomRows(
    bomRevisionId: bigint,
    pieceBoms: Prisma.PieceBomGetPayload<{ include: { piece: true; segmentSpec: true } }>[],
    bomPieces: { pieceId: bigint; qtyPerUnit: number }[],
  ): BuiltBomRows {
    // Hàng gỗ/sofa (11/12/2026): mảnh không có đoạn sắt nào (mặt bàn gỗ, nệm...) là hợp lệ - SKU
    // không cắt sắt ra 0 dòng, đi tiếp emptySolverResponse(). Chỉ chặn khi bản định mức không có
    // MẢNH nào (định mức trống thật).
    if (pieceBoms.length === 0 && bomPieces.length === 0) {
      throw new NotFoundException(
        `Bản định mức ${bomRevisionId} không có dòng định mức mảnh nào để tính đề xuất`,
      );
    }

    const qtyPerUnitByPieceId = new Map(bomPieces.map((bp) => [bp.pieceId, bp.qtyPerUnit]));
    const segmentSpecLookup = new Map<string, bigint>();
    const segmentNames = new Map<string, string[]>();
    const bomRows: SolverBomRow[] = pieceBoms.map((row) => {
      // cutLengthMm là Decimal (2026-08-19, xem SegmentSpec) - .toNumber() TRƯỚC khi ghép khoá
      // Map, KHÔNG ghép thẳng Decimal vào template string: Decimal.toString() giữ nguyên số 0
      // ở cuối (vd "930.0"), trong khi phía tra cứu (dòng dưới, đọc segment.size từ JSON response
      // solver) luôn là number thường ("930", không ".0") - ghép sai định dạng làm 2 khoá
      // KHÔNG khớp nhau, tra cứu miss âm thầm (continue ở nhánh "shouldn't happen").
      const cutLengthMm = row.segmentSpec.cutLengthMm.toNumber();
      const key = `${row.segmentSpec.materialId}:${cutLengthMm}`;
      segmentSpecLookup.set(key, row.segmentSpecId);
      // Tên mảnh cho bảng TỔNG KẾT khi in (2026-08-25) - đọc ngay từ `piece` đã include sẵn ở
      // query trên, KHÔNG thêm truy vấn nào. Khử trùng vì 2 dòng PieceBom khác nhau của CÙNG một
      // mảnh vẫn có thể trỏ về cùng cỡ đoạn.
      const names = segmentNames.get(key);
      if (names) {
        if (!names.includes(row.piece.name)) names.push(row.piece.name);
      } else {
        segmentNames.set(key, [row.piece.name]);
      }
      return {
        part: row.piece.name,
        qty_per_set: qtyPerUnitByPieceId.get(row.pieceId) ?? 0,
        // material = materialId thô (KHÔNG kèm spec thật) - solver gom nhóm theo
        // `"{material} {normalize_spec(spec)}"` (xem solver-ts/propose.ts, bản port explode_bom).
        // Nếu gửi spec thật, response trả lại material="<id> <spec>" thay vì "<id>" và
        // BigInt(item.material) ở saveSuccess() sẽ throw - giữ spec rỗng để round-trip
        // đúng nguyên vẹn materialId.
        material: row.segmentSpec.materialId.toString(),
        spec: '',
        cut_length: cutLengthMm,
        qty_per_part: row.qtyPerPiece,
      };
    });

    return { bomRows, segmentSpecLookup, segmentNames };
  }

  /**
   * Tổng kết theo cỡ đoạn cho bản in "TỔNG KẾT CẮT" (layout MC Laser) - xem
   * CuttingProposalLine.pieceSummary trong schema.prisma.
   *
   * Trả `undefined` khi solver không gửi `pieces` (dòng infeasible) để Prisma bỏ qua cột. Sort
   * `size` GIẢM DẦN cho khớp thứ tự cột của bảng cắt chi tiết ở FE (buildCuttingGuideTable sắp
   * cỡ dài trước - thợ cắt cỡ dài trước để phần đuôi còn lại đủ cho cỡ ngắn), để 2 bảng trong
   * cùng một tờ giấy đọc cùng một chiều.
   */
  private buildPieceSummary(
    item: SolverProposeResponse['purchase_plan'][number],
    segmentNames: Map<string, string[]>,
    /** Câu 14a: đoạn dư lấy từ kho theo khoá `${materialId}:${size}` (đã trừ khỏi demand gửi bộ giải). */
    fromStockByKey: Map<string, number> = new Map(),
  ): Prisma.InputJsonValue | undefined {
    if (!item.pieces?.length) return undefined;
    const pieces = [...item.pieces];
    // Cỡ được đoạn dư trong kho phủ hết không còn trong bài giải - vẫn hiện trên Hướng dẫn cắt ("có sẵn N, cắt 0").
    for (const [key, qty] of fromStockByKey) {
      const [material, size] = key.split(':');
      if (material !== String(item.material) || qty <= 0) continue;
      if (!pieces.some((p) => p.size === Number(size)))
        pieces.push({ size: Number(size), demand: 0, produced: 0, surplus: 0 });
    }
    return pieces
      .sort((a, b) => b.size - a.size)
      .map((p) => ({
        size: p.size,
        demand: p.demand,
        produced: p.produced,
        ...(fromStockByKey.get(`${item.material}:${p.size}`)
          ? { fromStock: fromStockByKey.get(`${item.material}:${p.size}`) }
          : {}),
        ...(p.manual_cut ? { manualCut: p.manual_cut } : {}),
        ...(p.bar_mm ? { barMm: p.bar_mm } : {}),
        // Khoá tra cứu dựng y hệt segmentSpecLookup ở dòng lưu pattern bên dưới - `item.material`
        // là materialId thô, `p.size` là number thường từ JSON (xem buildBomRows để biết vì sao
        // KHÔNG được ghép thẳng Decimal vào đây).
        names: segmentNames.get(`${item.material}:${p.size}`) ?? [],
      }));
  }

  /** `bundle_summary` snake_case của solver -> camelCase tường minh để lưu/trả FE. undefined = MC Laser. */
  private buildBundleSummary(
    summary:
      NonNullable<SolverProposeResponse['purchase_plan'][number]['bundle_summary']> | undefined,
  ): Prisma.InputJsonValue | undefined {
    if (!summary) return undefined;
    return {
      factors: summary.factors,
      totalBundles: summary.total_bundles,
      manualBars: summary.manual_bars,
      totalCuts: summary.total_cuts,
      maxSizesPerPattern: summary.max_sizes_per_pattern,
      ...(summary.laser_bars !== undefined
        ? { laserBars: summary.laser_bars, laserPatterns: summary.laser_patterns ?? 0 }
        : {}),
    };
  }

  /**
   * "fixed" -> "stock" khi chiều dài tốt nhất không phải chiều dài chuẩn mà nằm trong danh sách tồn
   * đã gửi (xem saveSuccess).
   */
  private resolveLineLengthSource(
    item: SolverProposeResponse['purchase_plan'][number],
    ctx: { standardLengths?: number[]; stockLengthsByMaterialId?: Map<string, number[]> },
  ): string | null {
    const source = item.length_source ?? null;
    if (source !== 'fixed' || item.best_stock_length == null) return source;
    const best = item.best_stock_length;
    if (ctx.standardLengths?.includes(best)) return source;
    const sent = ctx.stockLengthsByMaterialId?.get(String(item.material)) ?? [];
    return sent.includes(best) ? 'stock' : source;
  }

  private async saveSuccess(
    proposalId: bigint,
    requestBody: unknown,
    response: SolverProposeResponse,
    segmentSpecLookup: Map<string, bigint>,
    segmentNames: Map<string, string[]>,
    defaultWastePct: number | null = null,
    /**
     * Ngữ cảnh lượt tính chính thức (13/11/2026): để đổi `fixed` -> `stock` và dựng ghi chú nới số
     * cỡ. Thiếu = như cũ.
     */
    ctx: {
      standardLengths?: number[];
      /** materialId (chuỗi) -> các chiều dài tồn đã gửi bộ giải cho loại sắt đó. */
      stockLengthsByMaterialId?: Map<string, number[]>;
      workshopName?: string | null;
      thresholdPct?: number | null;
    } = {},
  ): Promise<boolean> {
    const saved = await this.prisma.$transaction(
      (tx) =>
        this.saveSuccessInTx(
          tx,
          proposalId,
          requestBody,
          response,
          segmentSpecLookup,
          segmentNames,
          defaultWastePct,
          ctx,
        ),
      // (30/11/2026) 30 s -> 120 s: lượt lớn trên DB chậm (Render free) vẫn lưu được; maxWait 10 s chờ lấy kết nối.
      { timeout: 120_000, maxWait: 10_000 },
    );
    if (!saved) {
      this.logger.warn(
        `Phương án cắt ${proposalId} không còn CALCULATING khi bộ giải xong (đã bị thay thế) - bỏ kết quả`,
      );
      return false;
    }
    this.publishRealtime('CUTTING_PROPOSAL', proposalId, 'FINISHED', null);
    return true;
  }

  /** Ghi kết quả vào phương án đang CALCULATING trong transaction của nơi gọi (ERP tính và bảng cắt nhập dùng chung). */
  async saveSuccessInTx(
    tx: PrismaTx,
    proposalId: bigint,
    requestBody: unknown,
    response: SolverProposeResponse,
    segmentSpecLookup: Map<string, bigint>,
    segmentNames: Map<string, string[]>,
    defaultWastePct: number | null = null,
    /**
     * Ngữ cảnh lượt tính chính thức (13/11/2026): để đổi `fixed` -> `stock` và dựng ghi chú nới số
     * cỡ. Thiếu = như cũ.
     */
    ctx: {
      standardLengths?: number[];
      /** materialId (chuỗi) -> các chiều dài tồn đã gửi bộ giải cho loại sắt đó. */
      stockLengthsByMaterialId?: Map<string, number[]>;
      workshopName?: string | null;
      thresholdPct?: number | null;
    } = {},
  ): Promise<boolean> {
    // Câu 14a: đoạn dư lấy từ kho theo cỡ (khoá như segmentSpecLookup) để Hướng dẫn cắt ghi "cần / có sẵn / cắt".
    const fromStockByKey = new Map<string, number>();
    const stockUse = (requestBody as { segment_stock_use?: SegmentStockUse[] } | null)
      ?.segment_stock_use;
    if (stockUse?.length) {
      for (const [key, specId] of segmentSpecLookup) {
        const qty = stockUse
          .filter((u) => u.segment_spec_id === specId.toString())
          .reduce((t, u) => t + u.qty, 0);
        if (qty > 0) fromStockByKey.set(key, qty);
      }
    }
    // Suy 2 cờ tổng hợp TỪ response gốc trước khi lưu - lý do tồn tại xem comment schema.prisma
    // (hasInfeasibleLine/hasOverThreshold): để màn Cắt sắt lọc/đếm được BẰNG SQL khi poll định kỳ,
    // không phải kéo lines[] về rồi lọc ở code (xem changelog 2026-08-15 mục 15 - đợt 2 sẽ dùng).
    const hasInfeasibleLine = response.purchase_plan.some((item) => !item.feasible);
    const hasOverThreshold = response.purchase_plan.some(
      (item) =>
        item.feasible &&
        (item.over_threshold === true ||
          (defaultWastePct != null && (item.waste_percentage ?? 0) > defaultWastePct)),
    );

    // Chỉ ghi kết quả khi phương án VẪN đang CALCULATING: trong lúc chờ bộ giải, nó có thể đã bị
    // SUPERSEDED (requestForBatch bỏ bản "kẹt", releaseForInvoice...). Ghi DRAFT vô điều kiện sẽ
    // làm phương án đã huỷ sống lại.
    const claimed = await tx.cuttingProposal.updateMany({
      where: { id: proposalId, status: CuttingProposalStatus.CALCULATING },
      data: {
        status: CuttingProposalStatus.DRAFT,
        requestParams: requestBody as Prisma.InputJsonValue,
        rawResponse: response as unknown as Prisma.InputJsonValue,
        totalBarsAll: response.summary.total_bars_all,
        totalWasteMm: response.summary.total_waste_mm,
        wastePercentage: response.summary.waste_percentage,
        totalSolveSeconds: response.summary.total_solve_seconds ?? null,
        completedAt: new Date(),
        hasInfeasibleLine,
        hasOverThreshold,
      },
    });
    if (claimed.count === 0) return false;

    for (const item of response.purchase_plan) {
      const line = await tx.cuttingProposalLine.create({
        data: {
          cuttingProposalId: proposalId,
          materialId: BigInt(item.material),
          feasible: item.feasible,
          bestStockLengthMm: item.best_stock_length,
          // "fixed" | "scan" - null với dòng infeasible (solver không gửi length_source khi
          // feasible=false), xem doc comment schema.prisma.
          // Bộ giải vẫn trả "fixed" cho chiều dài đang có tồn (nó chỉ là 1 chiều dài trong danh
          // sách cố định): chiều dài
          // KHÔNG chuẩn mà nằm trong danh sách tồn đã gửi -> "stock" (khi mua hàng vẫn như cây
          // có chiều dài cụ thể).
          lengthSource: this.resolveLineLengthSource(item, ctx),
          // Phải nới "tối đa N cỡ đoạn/cây" của xưởng thì ghi lý do (null = không nới / không
          // có luật).
          sizesRelaxNote: buildSizesRelaxNote({
            workshopName: ctx.workshopName,
            start: item.sizes_per_bar_start,
            limit: item.sizes_per_bar_limit,
            thresholdPct: item.max_waste_pct_threshold ?? ctx.thresholdPct,
          }),
          // Máy đã giải dòng này + tổng kết theo bó (chỉ MC Tự động) - 2026-10-23. camelCase
          // TƯỜNG MINH, không dump snake_case của solver (xem cảnh báo ở schema pieceSummary).
          machine: item.machine ?? null,
          bundleSummary: this.buildBundleSummary(item.bundle_summary),
          totalBars: item.total_bars,
          totalWasteMm: item.total_waste_mm,
          wastePercentage: item.waste_percentage,
          lengthComparison: item.length_comparison as Prisma.InputJsonValue,
          // Bảng TỔNG KẾT khi in hướng dẫn cắt (2026-08-25) - ghép `pieces[]` của solver với
          // tên mảnh dựng từ chính bomRevision vừa gửi đi. undefined (không phải null) khi
          // solver không trả pieces: dòng infeasible - để Prisma bỏ qua cột thay vì ghi JSON
          // null, phân biệt được "không có dữ liệu" với "đã tính, rỗng".
          pieceSummary: this.buildPieceSummary(item, segmentNames, fromStockByKey),
          // 5 field mới (2026-08-19) - lưu NGUYÊN VĂN những gì solver trả, không diễn giải lại
          // ở đây (xem lý do "luôn dùng bản solver" - changelog 2026-08-15 mục 15.5-(d)). Câu
          // tiếng Việt hiển thị cho người dùng sẽ dựng ở tầng response DTO/FE (đợt sau), không
          // phải ở đây.
          reason: item.reason,
          bestAchievable: (item.best_achievable ?? undefined) as Prisma.InputJsonValue | undefined,
          timedOut: item.timed_out,
          maxWastePctThreshold: item.max_waste_pct_threshold,
          overThreshold: item.over_threshold,
          solveSeconds: item.solve_seconds ?? null,
        },
      });

      // (30/11/2026) Ghi hàng loạt thay vì create() từng kiểu cắt / từng đoạn: MC Tự động ra hàng trăm kiểu cắt x
      // nhiều đoạn = hàng nghìn lượt khứ hồi DB trong 1 transaction, trên Render free vượt 30 s ("expired
      // transaction" ở cuttingProposalPatternSegment.create). Giữ đúng cột/giá trị/thứ tự như trước.
      const patterns = item.cutting_patterns ?? [];
      if (patterns.length === 0) continue;
      const createdPatterns = await tx.cuttingProposalPattern.createManyAndReturn({
        data: patterns.map((pattern, index) => ({
          lineId: line.id,
          patternIndex: pattern.pattern_id ?? index,
          barCount: pattern.bars,
          // CS2 (20/11): chiều dài cây của TỪNG kiểu cắt (cây lẻ trong kho khác chiều dài mua của dòng).
          stockLengthMm: pattern.stock_length ?? null,
          wastePerBarMm: pattern.waste_per_bar,
          // { "<hệ số>": số bó, "1": số cây cắt tay } - chỉ MC Tự động; undefined (không phải null)
          // với MC Laser để Prisma bỏ qua cột Json?.
          bundles: pattern.bundles ?? undefined,
        })),
        select: { id: true },
      });
      // 1 câu INSERT nhiều dòng: id (sequence) cấp theo đúng thứ tự VALUES - sắp id tăng dần để ghép lại với
      // `patterns` theo vị trí, không dựa vào thứ tự RETURNING (SQL không cam kết).
      const patternIds = createdPatterns
        .map((p) => p.id)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      if (patternIds.length !== patterns.length) {
        throw new Error(
          `Lưu kiểu cắt lệch số dòng (${patternIds.length}/${patterns.length}) - phương án ${proposalId}`,
        );
      }
      const segmentRows: Prisma.CuttingProposalPatternSegmentCreateManyInput[] = [];
      for (const [index, pattern] of patterns.entries()) {
        for (const segment of pattern.pieces_breakdown ?? []) {
          // Đoạn 0 chiếc/cây (17/12/2026, lỗi Q3) không phải đoạn của kiểu cắt - không lưu, khỏi hiện "× 0" ở màn/phiếu.
          if (!(segment.count > 0)) continue;
          const segmentSpecId = segmentSpecLookup.get(`${item.material}:${segment.size}`);
          if (!segmentSpecId) {
            continue; // shouldn't happen - solver only ever echoes sizes we sent it
          }
          segmentRows.push({
            patternId: patternIds[index],
            segmentSpecId,
            countPerBar: segment.count,
          });
        }
      }
      for (let i = 0; i < segmentRows.length; i += SEGMENT_INSERT_CHUNK) {
        await tx.cuttingProposalPatternSegment.createMany({
          data: segmentRows.slice(i, i + SEGMENT_INSERT_CHUNK),
        });
      }
    }
    return true;
  }

  /** Bảng cắt nhập vừa commit: báo màn hình và bỏ bản nhớ gộp đợt. */
  publishImportSaved(proposalId: bigint, actorUserId: string): void {
    this.publishRealtime('CUTTING_PROPOSAL', proposalId, 'FINISHED', actorUserId);
  }

  /** Trả đoạn dư phương án đang giữ (phương án chưa gắn lệnh). Best-effort - lỗi chỉ log. */
  private async releaseProposalHoldsSafe(proposalId: bigint): Promise<void> {
    if (!this.segmentStock) return;
    const segmentStock = this.segmentStock;
    try {
      await this.prisma.$transaction((tx) =>
        segmentStock.releaseProposalAllocations(tx, proposalId),
      );
    } catch (e) {
      this.logger.error(
        `Không trả được đoạn dư phương án cắt ${proposalId} đang giữ: ${(e as Error).message}`,
      );
    }
  }

  private async saveFailure(proposalId: bigint, error: unknown): Promise<void> {
    // Cùng lý do saveSuccess(): không đè FAILED lên phương án đã bị thay thế.
    const { count } = await this.prisma.cuttingProposal.updateMany({
      where: { id: proposalId, status: CuttingProposalStatus.CALCULATING },
      data: {
        status: CuttingProposalStatus.FAILED,
        errorMessage: this.extractErrorMessage(error),
        completedAt: new Date(),
      },
    });
    if (count === 0) return;
    this.publishRealtime('CUTTING_PROPOSAL', proposalId, 'FINISHED', null);
  }

  private extractErrorMessage(error: unknown): string {
    if (error instanceof ExternalApiHttpError) {
      const body = error.body as { message?: string; failing_materials?: string[] } | undefined;
      const failing = body?.failing_materials?.length
        ? ` (${body.failing_materials.join(', ')})`
        : '';
      return `${body?.message ?? error.message}${failing}`;
    }
    return error instanceof Error ? error.message : 'Unknown error';
  }

  /// Cửa sổ coi 1 bản DRAFT "vừa tính xong, đang chờ tự-duyệt" là CALCULATING thay vì NEEDS_ACTION
  /// - giữa saveSuccess() ghi DRAFT và approve() ghi APPROVED có 1 khoảng ngắn (transaction trừ
  /// kho + tạo đề xuất mua). Không có cửa sổ này, FE poll đúng lúc đó sẽ thấy "Cần xử lý" rồi 1-2s
  /// sau nhảy "Đạt" - xem changelog 2026-08-15 mục 15.6-5 (nháy trạng thái).
  private static readonly FINALIZING_WINDOW_MS = 60_000;

  /**
   * Đếm số đề xuất cắt sắt đang "cần QLSX xử lý" (Phase 4 "việc chờ tôi", mục 6.3) - tái dùng
   * ĐÚNG `computeDisplayStatus()` (list-level) thay vì tự viết lại điều kiện `status IN (DRAFT,
   * FAILED)` như bảng plan gốc mục 6.3 ghi - bảng đó SAI/THIẾU: bỏ qua `CALCULATING` quá hạn (nghi
   * treo), và đếm nhầm cả `DRAFT` đang trong cửa sổ tự-duyệt `FINALIZING_WINDOW_MS` (60s, chưa kịp
   * chuyển `APPROVED`) như thể cần xử lý - double-count so với thực tế trong đúng khung 60s đó.
   * Chỉ query 3 status có khả năng ra `NEEDS_ACTION` (`APPROVED`/`SUPERSEDED` không bao giờ ra
   * nhánh này, xem computeDisplayStatus() - loại trước ở WHERE cho rẻ hơn lọc hết trong JS).
   */
  async countNeedsAction(): Promise<number> {
    // C5 16/11: đếm thẳng bằng COUNT với điều kiện tương đương computeDisplayStatus() (list-level) = NEEDS_ACTION - trước đây
    // tải MỌI phương án CALCULATING/DRAFT/FAILED (không giới hạn, tăng dần theo thời gian) rồi lọc trong JS. Đổi nhánh nào ở
    // computeDisplayStatus() thì phải đổi theo ở đây (test so 2 cách trên cùng bộ dữ liệu).
    const now = Date.now();
    // Ngoại lệ (26/12/2026): phương án tính trước đã gắn lệnh mà có SKU huỷ SAU lúc tính, hoặc lệnh đã có đủ lệnh sản xuất mà phương án
    // vẫn chưa duyệt. So cột khác bảng nên lọc ở đây; chỉ đọc bản nháp của lệnh đã qua Sếp duyệt nên chỉ vài dòng.
    const preSolvedDrafts = await this.prisma.cuttingProposal.findMany({
      where: {
        status: CuttingProposalStatus.DRAFT,
        items: { some: {} },
        productionInvoice: {
          items: {
            some: { OR: [{ cancelledAt: { not: null } }, { productionOrder: { isNot: null } }] },
          },
        },
      },
      select: {
        requestedAt: true,
        errorMessage: true,
        productionInvoice: {
          select: {
            items: { select: PLAN_INVOICE_ITEM_SELECT },
          },
        },
      },
    });
    const outdated = preSolvedDrafts.filter((p) => {
      const items = p.productionInvoice?.items ?? [];
      return (
        this.hasCancelledAfter(items, p.requestedAt) ||
        this.isOrderedButUnapproved(items, p.errorMessage)
      );
    }).length;
    const waiting = await this.prisma.cuttingProposal.count({
      where: {
        NOT: [
          // Lượt tính trước PI là việc của KHSX (thông báo riêng), không phải "việc chờ QLSX".
          { items: { some: {} } },
          // Lệnh đã xong - cùng isAnchorDone().
          { productionOrder: { floorStage: ProductionOrderFloorStage.FINISHED } },
          {
            productionInvoice: {
              items: {
                some: {},
                every: {
                  OR: [
                    { cancelledAt: { not: null } },
                    { productionOrder: { floorStage: ProductionOrderFloorStage.FINISHED } },
                  ],
                },
              },
            },
          },
        ],
        OR: [
          // (30/11/2026) Lượt KHSX tự huỷ (errorMessage = SOLVE_CANCELLED_MESSAGE) là CANCELLED, không phải việc cần xử lý.
          // Prisma `not` loại cả NULL nên giữ riêng nhánh errorMessage null.
          {
            status: CuttingProposalStatus.FAILED,
            OR: [{ errorMessage: null }, { errorMessage: { not: SOLVE_CANCELLED_MESSAGE } }],
          },
          // Nghi treo: tính quá hạn gọi solver + biên an toàn.
          this.staleCalculatingWhere(),
          {
            status: CuttingProposalStatus.DRAFT,
            OR: [
              { hasInfeasibleLine: true },
              { hasOverThreshold: true },
              // Hết cửa sổ tự-duyệt (chưa có completedAt = coi như đã quá cửa sổ).
              { completedAt: null },
              {
                completedAt: {
                  lte: new Date(now - CuttingProposalsService.FINALIZING_WINDOW_MS),
                },
              },
            ],
          },
        ],
      },
    });
    return waiting + outdated;
  }

  /** Mọi SKU của lệnh đã huỷ hoặc Kết thúc: không còn gì để tính lại (requestForInvoice cũng từ chối). */
  private isInvoiceDone(items: PlanInvoiceItem[]): boolean {
    return (
      items.length > 0 &&
      items.every(
        (i) =>
          i.cancelledAt != null ||
          i.productionOrder?.floorStage === ProductionOrderFloorStage.FINISHED,
      )
    );
  }

  /** Lệnh (hoặc lệnh sản xuất) mà phương án neo vào đã xong. Đổi điều kiện thì đổi theo ở countNeedsAction(). */
  private isAnchorDone(proposal: {
    productionOrder?: { floorStage: ProductionOrderFloorStage } | null;
    productionInvoice?: { items: PlanInvoiceItem[] } | null;
  }): boolean {
    return (
      proposal.productionOrder?.floorStage === ProductionOrderFloorStage.FINISHED ||
      this.isInvoiceDone(proposal.productionInvoice?.items ?? [])
    );
  }

  /** Lệnh có SKU bị huỷ sau lúc tính phương án (26/12/2026) - số cây của phương án không còn đúng. */
  private hasCancelledAfter(items: PlanInvoiceItem[], requestedAt: Date): boolean {
    return (
      items.some((i) => i.cancelledAt != null && i.cancelledAt > requestedAt) &&
      !this.isInvoiceDone(items)
    );
  }

  /**
   * Mọi SKU chưa huỷ đã có lệnh sản xuất mà phương án tính trước vẫn còn nháp (26/12/2026): bước duyệt đã lỗi, không phải đang chờ Sếp.
   * `approveError` là lý do lần duyệt lỗi gần nhất (markPreSolvedApproveFailed); chưa có thì đợi hết cửa sổ duyệt mới kết luận.
   */
  private isOrderedButUnapproved(items: PlanInvoiceItem[], approveError: string | null): boolean {
    const latest = Date.now() - CuttingProposalsService.FINALIZING_WINDOW_MS;
    const orders = items.filter((i) => i.cancelledAt == null).map((i) => i.productionOrder);
    return (
      orders.length > 0 &&
      orders.every((o) => o != null && (approveError != null || o.createdAt.getTime() <= latest)) &&
      !this.isInvoiceDone(items)
    );
  }

  /**
   * Dẫn xuất `displayStatus`/`displayReason` (list-level) từ `status` + 2 cờ tổng hợp đã lưu sẵn
   * lúc saveSuccess() - KHÔNG đọc lines[] (tốn 1 query nữa, và list response không load lines).
   * Xem CuttingProposalDisplayStatus (dto) cho định nghĩa từng nhánh.
   */
  private computeDisplayStatus(proposal: {
    /** (30/11/2026) để biết lượt còn trong hàng đợi (không "Nghi treo"); thiếu = chỉ xét mốc thời gian như cũ. */
    id?: bigint;
    status: CuttingProposalStatus;
    hasInfeasibleLine: boolean;
    hasOverThreshold: boolean;
    completedAt: Date | null;
    errorMessage: string | null;
    requestedAt: Date;
    /** Phương án tính TRƯỚC PI (có ảnh chụp đầu vào) - DRAFT là trạng thái BÌNH THƯỜNG (chờ tạo/duyệt
     *  lệnh sản xuất), không phải "đang chờ tự-duyệt" hay "đã có phương án khác duyệt" như luồng cũ. */
    preSolved?: boolean;
    /** (26/12/2026) Lệnh có SKU bị huỷ sau lúc tính phương án này. */
    cancelledAfter?: boolean;
    /** (26/12/2026) xem isOrderedButUnapproved - chỉ xét với phương án tính trước. */
    orderedButUnapproved?: boolean;
    /** (26/12/2026) xem isAnchorDone. */
    anchorDone?: boolean;
    source?: CutPlanSource;
    /** Xưởng của phương án HIỆN lấy bảng cắt từ đâu: chọn câu "Tính lại" hay "nhập lại". */
    cutSource: CutPlanSource;
    productionOrderId?: bigint | null;
    productionInvoiceId?: bigint | null;
  }): { displayStatus: CuttingProposalDisplayStatus; displayReason: string | null } {
    const onInvoice = proposal.productionOrderId != null || proposal.productionInvoiceId != null;
    const nextStep = (reason: string) => withImportStep(reason, proposal.cutSource, onInvoice);
    if (proposal.status === CuttingProposalStatus.CALCULATING) {
      // Chống treo vĩnh viễn: đường DUY NHẤT kẹt CALCULATING mãi mãi là tiến trình BE chết giữa
      // lúc solve (fire-and-forget - không cron nào quét dọn, xem phantich/page.tsx cảnh báo cũ).
      // TTL neo vào chính cấu hình timeout HTTP client gọi solver (`solver.timeoutSeconds`) +
      // biên an toàn - đó CHÍNH XÁC là mốc mà không tiến trình BE nào còn có thể đang thật sự chờ
      // solver trả lời, nên không cần cron riêng: tính lại mỗi lần map response là đủ.
      if (this.isCalculatingStale(proposal.requestedAt, proposal.id)) {
        if (proposal.anchorDone) return { displayStatus: 'SUPERSEDED', displayReason: null };
        return {
          displayStatus: 'NEEDS_ACTION',
          displayReason: nextStep(
            `Nghi treo - đã tính quá lâu (tiến trình có thể đã dừng giữa chừng).${
              proposal.cutSource === CutPlanSource.IMPORT ? '' : ' Bấm "Tính lại".'
            }`,
          ),
        };
      }
      return { displayStatus: 'CALCULATING', displayReason: null };
    }
    // Lệnh đã xong mà bản này chưa duyệt: không dùng tới nữa, "Tính lại" cũng bị từ chối nên không được bảo bấm.
    if (
      proposal.status === CuttingProposalStatus.SUPERSEDED ||
      (proposal.anchorDone && proposal.status !== CuttingProposalStatus.APPROVED)
    ) {
      return { displayStatus: 'SUPERSEDED', displayReason: null };
    }
    if (proposal.status === CuttingProposalStatus.FAILED) {
      // (30/11/2026) KHSX tự huỷ lượt tính: trạng thái trung tính, không phải lỗi solver / "cần xử lý".
      if (proposal.errorMessage === SOLVE_CANCELLED_MESSAGE) {
        return { displayStatus: 'CANCELLED', displayReason: null };
      }
      return {
        displayStatus: 'NEEDS_ACTION',
        displayReason: nextStep(proposal.errorMessage ?? 'Lỗi kỹ thuật khi tính - xem chi tiết'),
      };
    }
    if (proposal.status === CuttingProposalStatus.APPROVED) {
      return { displayStatus: 'OK', displayReason: null };
    }
    // status === DRAFT: đã tính xong, đang ở cổng autoApproveBlockReason() hoặc đã bị chặn.
    if (proposal.hasInfeasibleLine) {
      return {
        displayStatus: 'NEEDS_ACTION',
        displayReason: nextStep('Có vật tư không cắt được trong ngưỡng hao hụt - xem chi tiết'),
      };
    }
    // Màn Admin chỉ có nút "Tính lại" ở dòng "Cần xử lý" - phương án này không duyệt được nữa (xem approveStuckAutoDraft).
    if (proposal.cancelledAfter) {
      return {
        displayStatus: 'NEEDS_ACTION',
        displayReason: `Có SKU bị huỷ sau khi tính phương án cắt - ${recutHintOr(
          proposal.cutSource,
          'bấm "Tính lại"',
        )}`,
      };
    }
    if (proposal.preSolved && proposal.orderedButUnapproved) {
      return {
        displayStatus: 'NEEDS_ACTION',
        displayReason: proposal.errorMessage ?? orderedButUnapprovedReason(proposal.cutSource),
      };
    }
    if (proposal.preSolved) {
      // Tính trước PI: vượt ngưỡng chỉ là cảnh báo cho người duyệt, không phải "cần xử lý" của KHSX.
      return {
        displayStatus: 'OK',
        displayReason: proposal.hasOverThreshold
          ? 'Đã tính xong - CÓ loại sắt vượt ngưỡng hao hụt (QLSX/Sếp sẽ thấy cảnh báo)'
          : 'Đã tính xong - chờ tạo lệnh sản xuất / chờ Sếp duyệt',
      };
    }
    if (proposal.hasOverThreshold) {
      return {
        displayStatus: 'NEEDS_ACTION',
        displayReason: nextStep('Có vật tư cắt được nhưng vượt ngưỡng hao hụt - xem chi tiết'),
      };
    }
    const ageMs = proposal.completedAt ? Date.now() - proposal.completedAt.getTime() : Infinity;
    if (ageMs < CuttingProposalsService.FINALIZING_WINDOW_MS) {
      return { displayStatus: 'CALCULATING', displayReason: null };
    }
    // Bảng nhập lại lưu xong là duyệt luôn: còn nháp tới đây nghĩa là lần duyệt đó đã lỗi.
    if (proposal.source === CutPlanSource.IMPORT) {
      return {
        displayStatus: 'NEEDS_ACTION',
        displayReason: 'Bảng cắt đã nhập nhưng chưa duyệt được - bấm "Tạo lại" ở Lệnh sản xuất',
      };
    }
    // Không infeasible, không over_threshold, đã hoàn tất quá lâu để còn là "đang tự-duyệt" ->
    // ca hiếm còn lại của autoApproveBlockReason(): nhu cầu đã có phương án APPROVED khác.
    return {
      displayStatus: 'NEEDS_ACTION',
      displayReason: 'Nhu cầu này đã có phương án khác được duyệt trước đó - xem chi tiết',
    };
  }

  /**
   * Câu tiếng Việt cho 1 dòng vật tư trong chi tiết phương án - null nếu dòng này không cần xử lý
   * (feasible & không vượt ngưỡng). Ưu tiên `timedOut` trước "vô nghiệm thật": 2 ca này KHÔNG được
   * gộp chung 1 câu (xem changelog 2026-08-15 mục 15.5-(b) - lý do tách bạch).
   */
  private lineDisplayReason(line: {
    feasible: boolean;
    timedOut: boolean | null;
    bestAchievable: unknown;
    reason: string | null;
    overThreshold: boolean | null;
    maxWastePctThreshold: unknown;
  }): string | null {
    if (!line.feasible) {
      if (line.timedOut) {
        // 2026-10-30 (changelog 2026-10-21 mục 33–38): câu cũ bảo "tăng SystemConfig.solverTimeLimitSeconds" - vô tác dụng với PI
        // tạo từ "Tối ưu cắt sắt" (override lưu trên PI thắng SystemConfig). KHÔNG nói "đã tự tính lại": optimize-one-material chỉ
        // giải lại ×3/×6 (`FIXED_RETRY_FACTORS`) khi chiều dài CHUẨN hết giờ - nhánh cây chuẩn không đạt ngưỡng rồi dò chiều dài
        // hết giờ thì không giải lại. Nguyên nhân thường là máy chủ đang bận / CPU yếu.
        return (
          'Chưa kết luận được - hết thời gian tính mà chưa tìm ra cách cắt. Thường do máy chủ đang bận hoặc loại sắt có ' +
          'nhiều cỡ đoạn: thử tính lại lúc ít người dùng.'
        );
      }
      const hint = line.bestAchievable as
        { length: number; waste_pct: number; bars: number } | null | undefined;
      if (hint) {
        return (
          `Không đạt ngưỡng hao hụt - tốt nhất đạt ${hint.waste_pct.toFixed(2)}% ` +
          `(${hint.length}mm × ${hint.bars} cây). Thử gộp đợt cắt với SKU khác dùng chung loại ` +
          `sắt này để lấp đầy cây hơn.`
        );
      }
      return line.reason ?? 'Không có cách cắt nào khả thi - xem lại thiết kế đoạn cắt.';
    }
    if (line.overThreshold) {
      const threshold = line.maxWastePctThreshold as number | { toNumber(): number } | null;
      const thresholdPct =
        threshold == null ? null : typeof threshold === 'number' ? threshold : threshold.toNumber();
      return (
        `Cắt được nhưng vượt ngưỡng hao hụt${thresholdPct != null ? ` (${thresholdPct}%)` : ''} - ` +
        `thử gộp đợt cắt với SKU khác dùng chung loại sắt này (KHÔNG tự nới ngưỡng).`
      );
    }
    return null;
  }

  /** `toResponseDto` cho đường trả đúng 1 phương án; trả cả danh sách thì dùng `loadHintSources` để đọc cấu hình 1 lần. */
  private async toSingleResponseDto(
    proposal: CuttingProposalRow,
  ): Promise<CuttingProposalResponseDto> {
    return this.toResponseDto(
      proposal,
      await this.hintSource(proposalWorkshopIdOf(proposal), proposal.source),
    );
  }

  private toResponseDto(
    proposal: CuttingProposalRow,
    cutSource: CutPlanSource,
  ): CuttingProposalResponseDto {
    // 2 nhánh neo (xem comment model CuttingProposal): 1 lệnh SX cắt riêng, hoặc cả 1 PI gộp cắt
    // chung. Nhánh gộp không có sản phẩm "duy nhất" nào - hiện mã PI và liệt kê các SKU trong đó
    // thay vì cố nặn ra 1 cái tên (chọn đại 1 SKU sẽ khiến người đọc tưởng phương án chỉ cho SKU đó).
    const order = proposal.productionOrder;
    const pi = proposal.productionInvoice;
    // Ảnh chụp đầu vào (lượt tính trước PI): chưa có PO/PI thì đây là nguồn DUY NHẤT cho mã SKU.
    const snapshotItems = proposal.items ?? [];
    const preSolved = snapshotItems.length > 0;
    // Mã hàng huỷ TRƯỚC lúc tính không có trong phương án này (29/12/2026); cả lệnh đã huỷ thì vẫn hiện tên.
    const cutItems = pi?.items.filter(
      (it) => it.cancelledAt == null || it.cancelledAt > proposal.requestedAt,
    );
    const planItems = cutItems?.length
      ? cutItems
      : (pi?.items ?? snapshotItems.map((it) => it.productionInvoiceItem));
    const mergedSkus = planItems.map((it) => it.mfgProduct.factoryCode);
    // Mã đơn Sales gốc - đây mới là mã "PO" người dùng cần thấy (poNumber nội bộ chỉ để hệ thống
    // tra cứu, xem trao đổi 2026-08-18). Nhánh gộp có thể trộn nhiều đơn Sales khác nhau - gộp
    // danh sách mã duy nhất, không có "1 mã đại diện" nào đúng cả.
    const salesOrderCode = order
      ? (order.productionInvoiceItem.salesOrder?.orderCode ?? null)
      : planItems
          .map((it) => it.salesOrder?.orderCode)
          .filter((c): c is string => !!c)
          .filter((c, i, arr) => arr.indexOf(c) === i)
          .join(', ') || null;
    const { displayStatus, displayReason } = this.computeDisplayStatus({
      ...proposal,
      preSolved,
      cancelledAfter: !!pi && this.hasCancelledAfter(pi.items, proposal.requestedAt),
      orderedButUnapproved: !!pi && this.isOrderedButUnapproved(pi.items, proposal.errorMessage),
      anchorDone: this.isAnchorDone(proposal),
      cutSource,
    });
    const imported = proposal.source === CutPlanSource.IMPORT;
    const importer = imported ? proposal.requestedBy : null;
    return new CuttingProposalResponseDto({
      source: proposal.source ?? CutPlanSource.SOLVER,
      cutSource,
      importedByName: importer
        ? `${importer.lastName} ${importer.firstName}`.trim() || importer.username
        : null,
      importFileNames: imported
        ? ((proposal.importInfo as { fileNames?: string[] } | null)?.fileNames ?? [])
        : [],
      importExtraSegments: extraSegmentsOf(proposal.importInfo),
      id: proposal.id.toString(),
      productionOrderId: proposal.productionOrderId?.toString() ?? null,
      productionInvoiceId: proposal.productionInvoiceId?.toString() ?? null,
      poNumber: order?.poNumber ?? pi?.code ?? (preSolved ? `Tính #${proposal.id}` : '—'),
      salesOrderCode,
      mfgProductCode: order?.mfgProduct.factoryCode ?? mergedSkus.join(', '),
      mfgProductName:
        order?.mfgProduct.name ?? (planItems.length > 1 ? `${planItems.length} SKU gộp` : null),
      status: proposal.status,
      displayStatus,
      displayReason,
      queuePosition:
        proposal.status === CuttingProposalStatus.CALCULATING
          ? this.solveQueuePosition(proposal.id)
          : null,
      totalBarsAll: proposal.totalBarsAll,
      totalWasteMm: proposal.totalWasteMm ? Number(proposal.totalWasteMm) : null,
      wastePercentage: proposal.wastePercentage ? Number(proposal.wastePercentage) : null,
      totalSolveSeconds: proposal.totalSolveSeconds ? Number(proposal.totalSolveSeconds) : null,
      errorMessage: proposal.errorMessage,
      requestedAt: proposal.requestedAt,
      completedAt: proposal.completedAt,
      approvedAt: proposal.approvedAt,
      preSolved,
      items: preSolved
        ? snapshotItems.map(
            (it) =>
              new CuttingProposalItemResponseDto({
                productionInvoiceItemId: it.productionInvoiceItemId.toString(),
                mfgProductCode: it.productionInvoiceItem.mfgProduct.factoryCode,
                mfgProductName: it.productionInvoiceItem.mfgProduct.name,
                salesOrderCode: it.productionInvoiceItem.salesOrder?.orderCode ?? null,
                quantity: it.quantity,
              }),
          )
        : undefined,
      solverOptions: preSolved
        ? ((proposal.solverOptions as Record<string, unknown>) ?? null)
        : undefined,
    });
  }

  private toDetailResponseDto(
    proposal: CuttingProposalDetail,
    defaultWastePct: number,
    cutSource: CutPlanSource,
  ): CuttingProposalResponseDto {
    const dto = this.toResponseDto(proposal, cutSource);
    const imported = proposal.source === CutPlanSource.IMPORT;
    const info = (imported ? proposal.importInfo : null) as Partial<CutImportInfo> | null;
    dto.importPins = info?.pins ?? [];
    dto.importChanges = info?.changes ?? [];
    dto.lines = proposal.lines.map((line) => {
      // Ngưỡng THƯỜNG (mặc định chung do KHSX quyết) - khác hẳn `maxWastePctThreshold` phía dưới
      // (ngưỡng đã cộng đặc cách, chính là số gửi solver). Bảng nhập từ tool không so ngưỡng nào.
      const normalWastePctThreshold = imported ? null : defaultWastePct;
      const wastePercentage = line.wastePercentage ? Number(line.wastePercentage) : null;
      return {
        materialId: line.materialId.toString(),
        materialCode: line.material.code,
        materialName: line.material.name,
        materialSpec: line.material.spec?.trim() || null,
        unit: line.material.unit,
        feasible: line.feasible,
        bestStockLengthMm: line.bestStockLengthMm,
        lengthSource: line.lengthSource as 'fixed' | 'scan' | 'stock' | null,
        sizesRelaxNote: line.sizesRelaxNote ?? null,
        machine: line.machine,
        bundleSummary: line.bundleSummary as CuttingProposalBundleSummaryResponseDto | null,
        totalBars: line.totalBars,
        totalWasteMm: line.totalWasteMm ? Number(line.totalWasteMm) : null,
        wastePercentage,
        normalWastePctThreshold,
        // Dòng này chỉ lọt được nhờ ngưỡng đặc cách của đợt: hao hụt thật đã vượt ngưỡng THƯỜNG
        // nhưng vẫn không bị chặn. Đây là chỗ tiền sắt thật sự bị chi thêm so với lệ thường - phải
        // chỉ đích danh, vì một con số đặc cách áp cho CẢ đợt có thể vô tình bao luôn loại sắt mà
        // người xin không hề nghĩ tới.
        usedWasteOverride:
          line.feasible &&
          normalWastePctThreshold != null &&
          wastePercentage != null &&
          wastePercentage > normalWastePctThreshold,
        lengthComparison: line.lengthComparison as
          { length: number; bars: number; wastePct: number }[] | null,
        pieceSummary: line.pieceSummary as CuttingProposalPieceSummaryResponseDto[] | null,
        reason: line.reason,
        bestAchievable: line.bestAchievable as {
          length: number;
          waste_pct: number;
          bars: number;
        } | null,
        timedOut: line.timedOut,
        maxWastePctThreshold: line.maxWastePctThreshold ? Number(line.maxWastePctThreshold) : null,
        overThreshold: line.overThreshold,
        solveSeconds: line.solveSeconds ? Number(line.solveSeconds) : null,
        displayReason: this.lineDisplayReason(line),
        patterns: line.patterns.map((pattern) => ({
          id: pattern.id.toString(),
          patternIndex: pattern.patternIndex,
          barCount: pattern.barCount,
          wastePerBarMm: pattern.wastePerBarMm ? Number(pattern.wastePerBarMm) : null,
          stockLengthMm: pattern.stockLengthMm ?? line.bestStockLengthMm ?? null,
          bundles: pattern.bundles as Record<string, number> | null,
          segments: pattern.segments.map((segment) => ({
            segmentSpecId: segment.segmentSpecId.toString(),
            cutLengthMm: Number(segment.segmentSpec.cutLengthMm),
            countPerBar: segment.countPerBar,
          })),
        })),
      };
    });
    return dto;
  }
}
