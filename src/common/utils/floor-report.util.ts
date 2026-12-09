import { FloorReportKind, Prisma } from '../../generated/prisma/client';
import type { PrismaTx } from '../../prisma/prisma.service';
import { BadRequestException, UnprocessableEntityException } from '@nestjs/common';
import type { FloorActor } from '../../modules/floor/floor-actor';
import { workshopShortName } from '../../modules/floor/floor-entry-worker.util';
import { loadDefaultWorkshopId } from '../../modules/floor/floor-queue-workshop.util';
import { assertSameIdempotentRequest, IdempotencyKeyReusedException } from './idempotency.util';

/**
 * Gói 2 (08/12/2026, Q3): cùng Idempotency-Key mà khác người làm / nội dung ở họ route `/floor/entry` (thống kê nhập thay) - 422 câu
 * riêng của hợp đồng. Route cũ giữ `IdempotencyKeyReusedException`.
 */
export class StatsEntryKeyReusedException extends UnprocessableEntityException {
  constructor() {
    super('Mã gửi này đã dùng cho một lần nhập khác');
  }
}

/**
 * Sổ ghi từng lần báo sản lượng xưởng (`FloorReport`, 2026-10-12) - dùng chung cho Phôi (cắt + công
 * đoạn phụ, SteelIssuesService) và Phôi/Hàn/Sơn báo mảnh (ProductionBatchesService). Xem doc comment
 * model FloorReport (schema.prisma) và changelog-2026-10-08-ke-hoach-tem-qr-bo-sat-phoi.md mục 21.
 */
export interface FloorReportLineInput {
  segmentSpecId?: bigint;
  pieceId?: bigint;
  qty: number;
}

export interface FloorReportInput {
  kind: FloorReportKind;
  /** NGƯỜI NHẬP (tài khoản đăng nhập). */
  reportedById: string;
  /** NGƯỜI LÀM (Gói 2) - vắng = như người nhập (đường cũ); dòng huỷ truyền người làm của lần gốc. */
  workerId?: string;
  idempotencyKey?: string | null;
  cutBundleId?: bigint;
  stepBatchId?: bigint;
  productionBatchId?: bigint;
  reversalOfId?: bigint;
  /** Máy/điểm làm việc đã quét QR (2026-10-13) - vắng = báo từ màn thống kê cũ. */
  workstationId?: bigint;
  /** PI của lần báo - ghi thẳng vì đợt có thể bị xoá khi đảo hết (xem FloorReport.productionInvoiceId). */
  productionInvoiceId?: bigint | null;
  /** Lý do - dòng đảo do QLSX đảo 1 lần báo sai. */
  reason?: string;
  lines: FloorReportLineInput[];
}

/** Ngữ cảnh của 1 lần báo đi qua màn quét QR (FloorScanService) - các hàm báo cũ nhận thêm tham số này. */
export interface FloorReportContext {
  workstationId?: bigint;
  /**
   * Pallet Sơn (24/11/2026): việc ghi thêm trong CÙNG transaction của lần báo, SAU khi đợt + dòng sổ đã ghi (vd đánh dấu pallet
   * Sơn xong) - ném lỗi thì cả lần báo rollback. Hiện chỉ ProductionBatchesService.recordProductionBatch dùng.
   */
  afterWriteInTx?: (
    tx: PrismaTx,
    written: { productionBatchId: bigint; floorReportId: bigint },
  ) => Promise<void>;
}

/** Gửi lại cùng Idempotency-Key sau khi QLSX đã hủy hết lần báo đó (P1, 18/11/2026): 409, không ghi dòng sổ mới. */
export const FLOOR_REPORT_REVERSED_REPLAY_MESSAGE =
  'Lần báo này đã ghi nhận trước đó và đã bị QLSX hủy - xem lý do ở "Sản lượng của tôi", cần thì báo lại';

/** Ghi 1 lần báo - gọi TRONG cùng transaction với thay đổi số lượng, để không bao giờ có "đã cộng số
 *  mà không có dòng sổ" (hoặc ngược lại). Trùng idempotencyKey -> Prisma ném P2002, transaction rollback
 *  luôn phần cộng số -> bên gọi bắt bằng isIdempotencyConflict() rồi trả kết quả lần trước. */
export async function writeFloorReport(tx: PrismaTx, input: FloorReportInput) {
  return tx.floorReport.create({
    data: {
      kind: input.kind,
      reportedById: input.reportedById,
      workerId: input.workerId ?? input.reportedById,
      idempotencyKey: input.idempotencyKey ?? null,
      cutBundleId: input.cutBundleId,
      stepBatchId: input.stepBatchId,
      productionBatchId: input.productionBatchId,
      reversalOfId: input.reversalOfId,
      workstationId: input.workstationId,
      productionInvoiceId: input.productionInvoiceId ?? null,
      reason: input.reason,
      lines: {
        create: input.lines.map((l) => ({
          segmentSpecId: l.segmentSpecId,
          pieceId: l.pieceId,
          qty: l.qty,
        })),
      },
    },
  });
}

/** Lần báo đã ghi với khoá này (client gửi lại vì mạng chập chờn / bấm Lưu 2 lần). Kèm dòng số và các trường
 *  để so vân tay (assertFloorReportReplayMatches). */
export async function findFloorReportByKey(
  client: Pick<PrismaTx, 'floorReport'>,
  idempotencyKey: string | null | undefined,
) {
  if (!idempotencyKey) return null;
  return client.floorReport.findUnique({
    where: { idempotencyKey },
    include: {
      lines: true,
      stepBatch: {
        select: {
          productionInvoiceId: true,
          materialId: true,
          step: true,
          productionOrderId: true,
        },
      },
      cutBundle: { select: { steelIssueId: true } },
      productionBatch: { select: { stage: true, productionOrderId: true, pieceId: true } },
    },
  });
}

/** Vân tay của lần gửi lại (T4-4, 20/11/2026) - xem quy ước ở idempotency.util.ts. */
export interface FloorReportReplayExpected {
  kind: FloorReportKind;
  reportedById: string;
  /** Người làm (Gói 2) - vắng = như người nhập. So cùng người nhập (cả 2 phải khớp). */
  workerId?: string;
  /** Lần gửi từ họ route `/floor/entry` (thống kê nhập thay): khác vân tay thì 422 câu riêng (Q3). */
  viaStats?: boolean;
  /** Máy đã quét QR - vắng = báo từ màn thống kê cũ. */
  workstationId?: bigint | null;
  lines: FloorReportLineInput[];
  /** Báo cắt: id phiếu xuất sắt trên route. */
  cutIssueId?: bigint;
  /** Báo công đoạn phụ: PI trên route + vật tư + công đoạn + SKU trong body. */
  step?: {
    productionInvoiceId: bigint;
    materialId: bigint;
    step: string;
    productionOrderId: bigint;
  };
  /** Báo mảnh: tổ + lệnh + mảnh. */
  batch?: { stage: string; productionOrderId: bigint; pieceId: bigint };
}

/**
 * Cùng khoá mà khác loại báo, khác người, khác máy, khác dòng số hay khác đợt/lô/công đoạn/SKU thì 422
 * (IdempotencyKeyReusedException), không trả kết quả của người/lần báo khác. Phần đợt/lô chỉ so khi lần báo
 * cũ còn gắn đợt - QLSX đã hủy hết thì để bên gọi báo câu 409 "đã bị hủy" (FLOOR_REPORT_REVERSED_REPLAY_MESSAGE).
 */
export function assertFloorReportReplayMatches(
  prev: NonNullable<Awaited<ReturnType<typeof findFloorReportByKey>>>,
  expected: FloorReportReplayExpected,
): void {
  const stored: Record<string, unknown> = {
    kind: prev.kind,
    reportedById: prev.reportedById,
    // Dòng cũ chưa điền workerId: coi như người nhập.
    workerId: prev.workerId ?? prev.reportedById,
    workstationId: prev.workstationId,
    lines: prev.lines.map((l) => ({
      segmentSpecId: l.segmentSpecId,
      pieceId: l.pieceId,
      qty: l.qty,
    })),
  };
  const incoming: Record<string, unknown> = {
    kind: expected.kind,
    reportedById: expected.reportedById,
    workerId: expected.workerId ?? expected.reportedById,
    workstationId: expected.workstationId,
    lines: expected.lines.map((l) => ({
      segmentSpecId: l.segmentSpecId,
      pieceId: l.pieceId,
      qty: l.qty,
    })),
  };
  if (prev.stepBatch && expected.step) {
    // 20/11/2026 (QA): không so SKU (productionOrderId) của đợt - QLSX có thể đổi SKU đợt rồi máy gửi lại cùng khoá,
    // không được 422 oan; vẫn so PI, vật tư, công đoạn (cộng với dòng, người, máy ở trên).
    const { productionOrderId: _storedOrder, ...storedStep } = prev.stepBatch;
    const { productionOrderId: _incomingOrder, ...incomingStep } = expected.step;
    void _storedOrder;
    void _incomingOrder;
    stored.step = storedStep;
    incoming.step = incomingStep;
  }
  if (prev.cutBundle && expected.cutIssueId !== undefined) {
    stored.cutIssueId = prev.cutBundle.steelIssueId;
    incoming.cutIssueId = expected.cutIssueId;
  }
  if (prev.productionBatch && expected.batch) {
    stored.batch = prev.productionBatch;
    incoming.batch = expected.batch;
  }
  try {
    assertSameIdempotentRequest(stored, incoming);
  } catch (e) {
    if (e instanceof IdempotencyKeyReusedException && expected.viaStats) {
      throw new StatsEntryKeyReusedException();
    }
    throw e;
  }
}

/** P2002 trên floor_reports.idempotencyKey - 2 request cùng khoá chạy song song, request thứ 2 thua.
 *  Prisma 7 + driver adapter (adapter-pg) KHÔNG có `meta.target` - tên cột nằm ở
 *  `meta.driverAdapterError.cause.constraint.fields` (vd `["\"idempotencyKey\""]`, đã thử trên DB thật
 *  2026-10-13). Đọc cả 2 chỗ: chỉ đọc `meta.target` thì hàm này luôn false và request thua nhận 500. */
export function isIdempotencyConflict(e: unknown): boolean {
  if (!(e instanceof Prisma.PrismaClientKnownRequestError) || e.code !== 'P2002') return false;
  const meta = e.meta as
    | {
        target?: unknown;
        driverAdapterError?: { cause?: { constraint?: { fields?: unknown } } };
      }
    | undefined;
  const raw = [meta?.target, meta?.driverAdapterError?.cause?.constraint?.fields].flat();
  return raw.some((f) => typeof f === 'string' && f.includes('idempotencyKey'));
}

// ─── Gói 2 (08/12/2026): công tắc xưởng + kiểm công nhân cho đường nhập thay ──────────────────────────────

const STAGE_LABEL_VI: Record<string, string> = { PHOI: 'Phôi', HAN: 'Hàn', SON: 'Sơn' };

type StatsDb = Pick<PrismaTx, 'user' | 'workshop' | 'warehouse'>;

/** Xưởng + công tắc "thống kê nhập thay"; `workshopId` null = xưởng mặc định (như hàng đợi). null = không có xưởng nào. */
export async function loadStatsWorkshop(
  db: StatsDb,
  workshopId: bigint | null,
): Promise<{ id: bigint; name: string; enabled: boolean } | null> {
  const id = workshopId ?? (await loadDefaultWorkshopId(db));
  if (id == null) return null;
  const ws = await db.workshop.findUnique({
    where: { id },
    select: { name: true, statsEntryEnabled: true },
  });
  return ws ? { id, name: ws.name, enabled: ws.statsEntryEnabled } : null;
}

/**
 * Người làm trong lần nhập thay phải là công nhân đang hoạt động, đúng tổ và đúng xưởng của dòng (AC8). Câu lỗi theo hợp đồng.
 * Người đang bị khoá đăng nhập tạm (lockedUntil) hoặc chưa đặt PIN vẫn được chọn (Q10).
 * Đây là lần kiểm THỨ HAI ở tầng service: mọi đường gọi (route cũ production-batches, họ /floor/entry) đã kiểm trước bằng
 * `assertStatsWorker` của `floor-entry-worker.util` (bản đó kiểm thêm vai FLOOR_WORKER).
 */
export async function assertStatsWorker(
  db: StatsDb,
  workerId: string,
  stage: string,
  workshop: { id: bigint; name: string },
): Promise<void> {
  const u = await db.user.findUnique({
    where: { id: workerId },
    select: {
      firstName: true,
      lastName: true,
      username: true,
      isActive: true,
      deletedAt: true,
      mfgRole: true,
      workshopId: true,
    },
  });
  if (!u) throw new BadRequestException('Công nhân đã chọn không tồn tại');
  const name = `${u.lastName} ${u.firstName}`.trim() || u.username;
  if (!u.isActive || u.deletedAt) throw new BadRequestException(`Công nhân ${name} đã bị khoá`);
  if (u.mfgRole !== stage || u.workshopId !== workshop.id) {
    throw new BadRequestException(
      `Công nhân ${name} không thuộc tổ ${STAGE_LABEL_VI[stage] ?? stage} của xưởng ${workshopShortName(workshop.name)}`,
    );
  }
}

/**
 * Nhập tay theo lệnh (pat, mảnh vật tư TP, ...): công tắc của xưởng quyết định. Xưởng TẮT -> undefined (như hôm nay, người làm =
 * người nhập, bỏ qua workerId nếu có). Xưởng BẬT -> bắt buộc có người làm (400 `Chọn công nhân đã làm`), kiểm công nhân, trả actor cả tổ.
 */
export async function resolveManualStatsActor(
  db: StatsDb,
  p: { workshopId: bigint | null; stage: string; enteredById: string; actor?: FloorActor },
): Promise<FloorActor | undefined> {
  const ws = await loadStatsWorkshop(db, p.workshopId);
  if (!ws?.enabled) return undefined;
  if (!p.actor?.workerId) throw new BadRequestException('Chọn công nhân đã làm');
  await assertStatsWorker(db, p.actor.workerId, p.stage, ws);
  return { enteredById: p.enteredById, workerId: p.actor.workerId, viaStats: true };
}
