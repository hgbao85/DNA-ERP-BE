import { ConflictException } from '@nestjs/common';
import {
  Prisma,
  ProductionOrderFloorStage,
  ProductionOrderStatus,
} from '../../generated/prisma/client';
import { CUT_CONTINUED_ORDER, NOT_CANCELLED_ORDER } from './cancelled-order.util';
import type { PrismaTx } from '../../prisma/prisma.service';

/**
 * QLSX kiểm soát toàn chuỗi thực thi sản xuất qua nút "Bắt đầu"/"Kết thúc" ở Bảng thống kê
 * (2026-08-31) - MỌI hành động ghi trên xưởng (xuất sắt/vật tư, báo sản lượng, KCS duyệt, và các
 * công đoạn sau này như Đan/Chuyền kiểm/Đóng gói) đều phải qua gate này trước khi ghi bất cứ gì.
 *
 * Quy tắc 2 tầng (18/12/2026):
 *  - Tầng LỆNH (PI): PI phải có ÍT NHẤT 1 SKU đang ProductionOrder.floorStage=ACTIVE (QLSX đã bấm "Bắt đầu", chưa dừng / kết thúc).
 *  - Tầng SKU: việc ghi MỚI gắn với 1 SKU (production order) chỉ được làm khi chính SKU đó ACTIVE - tạm dừng 1 SKU của lệnh gộp
 *    thì xưởng không báo thêm cho SKU đó dù SKU khác của lệnh vẫn chạy. Các hàm đi từ SKU (assertItemPiHasActiveFloor / ...Locked /
 *    assertOrderPiHasActiveFloor) kiểm cả 2 tầng theo mặc định; chỗ gọi thuộc diện miễn (KCS chấm việc đã làm, trả / nhận lại vật
 *    tư, ký nhận phiếu đã xuất) truyền `{ skuGate: false }`. Nguyên tắc: chặn việc MỚI, cho HOÀN TẤT việc đã phát sinh.
 *  - Phôi cắt chung PI nhưng mỗi đợt cắt đã gắn đúng 1 SKU (CutBundle.productionOrderId từ 21/09/2026) nên báo cắt cũng chặn theo SKU
 *    (assertOrderSkuRunning).
 *
 * ĐỘC LẬP với ProductionOrder.status (vẫn RELEASED ngay khi Sếp duyệt như cũ, mua vật tư/xuất sắt
 * kích hoạt tự động không chờ QLSX) - xem enum ProductionOrderFloorStage (schema.prisma) tại sao 2
 * field này KHÔNG gộp làm 1.
 *
 * Được tách ra dùng chung (trước đó nhân bản y hệt ở SteelIssuesService/MaterialIssuesService/
 * ProductionBatchesService/QcReviewsService×2) vì đã lặp tới 5 lần và còn tiếp tục thêm (Đan/
 * Chuyền kiểm/Đóng gói) - qua ngưỡng "quy tắc đủ nhỏ để nhân bản rẻ hơn coupling" mà codebase này
 * thường áp dụng cho rule cục bộ 1 module. Cùng idiom hàm thuần nhận `prisma`/`tx` làm tham số đầu
 * như lockBusinessKey() (advisory-lock.util.ts) - không cần inject thêm service nào.
 */
/**
 * Câu báo khi lệnh đã huỷ hết SKU (10/12/2026): huỷ SKU đưa lệnh về "Kết thúc" nên trước đây rơi vào câu "chưa Bắt đầu" - người dùng đi
 * tìm QLSX bấm Bắt đầu oan. Dùng chung cho các cổng xưởng + xuất sắt.
 */
export function allCancelledMessage(actionLabel: string): string {
  return `Lệnh này đã huỷ hết SKU - không thể ${actionLabel} nữa. Phiếu / việc còn dở của lệnh thì huỷ đi.`;
}

/** Mọi lệnh SX của PI đã huỷ (và PI có ít nhất 1 lệnh). */
export const allOrdersCancelled = (
  statuses: (ProductionOrderStatus | null | undefined)[],
): boolean => statuses.length > 0 && statuses.every((s) => s === ProductionOrderStatus.CANCELLED);

export async function assertPiHasActiveFloor(
  prisma: PrismaTx,
  productionInvoiceId: bigint,
  actionLabel: string,
): Promise<void> {
  const activeOrder = await prisma.productionOrder.findFirst({
    where: {
      productionInvoiceItem: { productionInvoiceId },
      floorStage: ProductionOrderFloorStage.ACTIVE,
    },
    select: { id: true },
  });
  if (!activeOrder) {
    // Chỉ đọc thêm khi đã bị chặn (đường hiếm) để báo đúng lý do.
    const orders = await prisma.productionOrder.findMany({
      where: { productionInvoiceItem: { productionInvoiceId } },
      select: { status: true },
    });
    if (allOrdersCancelled(orders.map((o) => o.status))) {
      throw new ConflictException(allCancelledMessage(actionLabel));
    }
    throw new ConflictException(
      `PI ${productionInvoiceId} chưa có SKU nào được QLSX bấm "Bắt đầu" (hoặc đã "Kết thúc") - chưa/không thể ${actionLabel}`,
    );
  }
}

/** Tuỳ chọn của các hàm cổng đi từ SKU. `skuGate: false` = chỗ gọi miễn kiểm riêng SKU (chỉ còn cổng cấp lệnh): KCS chấm việc đã làm,
 *  trả / nhận lại vật tư, ký nhận phiếu đã xuất, nhập đan đã giao. */
export interface FloorGateOptions {
  skuGate?: boolean;
}

/** Câu 409 khi SKU không ở trạng thái chạy (PAUSED / PENDING / FINISHED). Mã SKU = factoryCode, số LSX = lsxCode (không có thì mã PI). */
export function skuNotRunningMessage(
  stage: ProductionOrderFloorStage,
  skuCode: string,
  lsx: string,
): string {
  if (stage === ProductionOrderFloorStage.PAUSED) {
    return `SKU ${skuCode} của lệnh ${lsx} đang tạm dừng - QLSX bấm "Tiếp tục" rồi mới làm được.`;
  }
  if (stage === ProductionOrderFloorStage.PENDING) {
    return `SKU ${skuCode} của lệnh ${lsx} chưa được QLSX bấm "Bắt đầu" - chưa làm được.`;
  }
  return `SKU ${skuCode} của lệnh ${lsx} đã "Kết thúc" - không ghi thêm được.`;
}

function assertSkuStageRunning(
  stage: ProductionOrderFloorStage | null | undefined,
  skuCode: string | null | undefined,
  lsxCode: string | null | undefined,
  piCode: string | null | undefined,
): void {
  if (stage == null || stage === ProductionOrderFloorStage.ACTIVE) return;
  throw new ConflictException(
    skuNotRunningMessage(stage, skuCode ?? '?', lsxCode ?? piCode ?? '?'),
  );
}

/** Chỉ gọi khi SKU đã bị chặn (đường hiếm, giống assertPiHasActiveFloor): đọc nhãn (mã SKU, số LSX / mã PI) rồi ném 409. */
async function throwSkuNotRunning(
  prisma: PrismaTx,
  productionInvoiceItemId: bigint,
  stage: ProductionOrderFloorStage,
): Promise<never> {
  const item = await prisma.productionInvoiceItem.findUniqueOrThrow({
    where: { id: productionInvoiceItemId },
    select: {
      lsxCode: true,
      mfgProduct: { select: { factoryCode: true } },
      productionInvoice: { select: { code: true } },
    },
  });
  assertSkuStageRunning(
    stage,
    item.mfgProduct?.factoryCode,
    item.lsxCode,
    item.productionInvoice?.code,
  );
  throw new ConflictException('SKU này chưa chạy - chưa làm được.'); // không tới được (stage != ACTIVE)
}

/**
 * Cùng assertPiHasActiveFloor() nhưng đi từ productionInvoiceItemId (nơi gọi đã có sẵn
 * ProductionOrder trong tay - vd MaterialIssuesService/ProductionBatchesService.create() vừa
 * findOrderOrThrow() xong - dùng thẳng order.productionInvoiceItemId, KHÔNG fetch lại order) - tự
 * tra tiếp productionInvoiceItem -> PI rồi gọi hàm lõi ở trên.
 *
 * 18/12/2026: kiểm thêm CHÍNH SKU đó đang ACTIVE (cùng 1 truy vấn đọc dòng SKU) - xem `FloorGateOptions`.
 */
export async function assertItemPiHasActiveFloor(
  prisma: PrismaTx,
  productionInvoiceItemId: bigint,
  actionLabel: string,
  opts: FloorGateOptions = {},
): Promise<void> {
  const item = await prisma.productionInvoiceItem.findUniqueOrThrow({
    where: { id: productionInvoiceItemId },
    select: {
      productionInvoiceId: true,
      cancelledAt: true,
      productionOrder: { select: { floorStage: true } },
    },
  });
  throwIfCancelled(item.cancelledAt, actionLabel);
  await assertPiHasActiveFloor(prisma, item.productionInvoiceId!, actionLabel);
  const stage = item.productionOrder?.floorStage;
  if (opts.skuGate !== false && stage != null && stage !== ProductionOrderFloorStage.ACTIVE) {
    await throwSkuNotRunning(prisma, productionInvoiceItemId, stage);
  }
}

/**
 * Cùng assertItemPiHasActiveFloor() nhưng đi từ productionOrderId (nơi gọi CHỈ biết order id, chưa
 * có sẵn order trong tay - vd QcReviewsService.reviewProductionBatch() chỉ có batch.productionOrderId)
 * - tự tra ngược order -> productionInvoiceItem -> PI. Nếu nơi gọi đã có sẵn order object rồi thì
 * dùng assertItemPiHasActiveFloor(order.productionInvoiceItemId) thẳng, tránh 1 query thừa.
 */
export async function assertOrderPiHasActiveFloor(
  prisma: PrismaTx,
  productionOrderId: bigint,
  actionLabel: string,
  opts: FloorGateOptions = {},
): Promise<void> {
  const order = await prisma.productionOrder.findUniqueOrThrow({
    where: { id: productionOrderId },
    select: { productionInvoiceItemId: true },
  });
  await assertItemPiHasActiveFloor(prisma, order.productionInvoiceItemId, actionLabel, opts);
}

/**
 * Chỉ kiểm CHÍNH SKU (lệnh sản xuất) đang ACTIVE, không kiểm cổng cấp lệnh - cho chỗ gọi đã có cổng PI riêng (steel-issues báo cắt /
 * công đoạn chi tiết, floor-scan, chuyền kiểm, đóng gói...) và nay phải chặn thêm theo SKU. `allowCutContinued`: SKU đã huỷ mà QLSX cho
 * cắt tiếp (isCutContinuedForOrder) vẫn qua.
 */
export async function assertOrderSkuRunning(
  prisma: PrismaTx,
  productionOrderId: bigint,
  opts: { allowCutContinued?: boolean } = {},
): Promise<void> {
  const order = await prisma.productionOrder.findUniqueOrThrow({
    where: { id: productionOrderId },
    select: { floorStage: true, productionInvoiceItemId: true },
  });
  if (order.floorStage === ProductionOrderFloorStage.ACTIVE) return;
  if (opts.allowCutContinued && (await isCutContinuedForOrder(prisma, productionOrderId))) return;
  await throwSkuNotRunning(prisma, order.productionInvoiceItemId, order.floorStage);
}

/** Như assertOrderSkuRunning() nhưng đi từ dòng SKU (productionInvoiceItemId) - cho nơi gọi đã có cổng cấp lệnh riêng. */
export async function assertItemSkuRunning(
  prisma: PrismaTx,
  productionInvoiceItemId: bigint,
): Promise<void> {
  const item = await prisma.productionInvoiceItem.findUniqueOrThrow({
    where: { id: productionInvoiceItemId },
    select: { productionOrder: { select: { floorStage: true } } },
  });
  const stage = item.productionOrder?.floorStage;
  if (stage != null && stage !== ProductionOrderFloorStage.ACTIVE) {
    await throwSkuNotRunning(prisma, productionInvoiceItemId, stage);
  }
}

/** Như assertOrderSkuRunning() nhưng khoá dòng lệnh (FOR UPDATE) trong transaction ghi - QLSX bấm "Tạm dừng" đúng lúc không lọt. */
export async function assertOrderSkuRunningLocked(
  tx: PrismaTx,
  productionOrderId: bigint,
  opts: { allowCutContinued?: boolean } = {},
): Promise<void> {
  const rows = await tx.$queryRaw<
    {
      floorStage: ProductionOrderFloorStage;
      lsxCode: string | null;
      factoryCode: string | null;
      code: string | null;
    }[]
  >`
    SELECT po."floorStage", pii."lsxCode", mp."factoryCode", inv."code"
    FROM "production_orders" po
    JOIN "production_invoice_items" pii ON po."productionInvoiceItemId" = pii."id"
    JOIN "mfg_products" mp ON mp."id" = po."mfgProductId"
    LEFT JOIN "production_invoices" inv ON inv."id" = pii."productionInvoiceId"
    WHERE po."id" = ${productionOrderId}
    FOR UPDATE OF po
  `;
  const row = rows[0];
  if (!row || row.floorStage === ProductionOrderFloorStage.ACTIVE) return;
  if (opts.allowCutContinued && (await isCutContinuedForOrder(tx, productionOrderId))) return;
  assertSkuStageRunning(row.floorStage, row.factoryCode, row.lsxCode, row.code);
}

interface LockedOrderRow {
  id?: bigint;
  productionInvoiceItemId?: bigint;
  floorStage: ProductionOrderFloorStage;
  status: ProductionOrderStatus;
  lsxCode?: string | null;
  factoryCode?: string | null;
  code?: string | null;
}

/** Khoá (FOR UPDATE) mọi dòng lệnh của PI và kiểm cổng cấp lệnh; trả các dòng đã khoá để nơi gọi kiểm thêm theo SKU. */
async function lockPiOrdersAndAssertActive(
  tx: PrismaTx,
  productionInvoiceId: bigint,
  actionLabel: string,
): Promise<LockedOrderRow[]> {
  const rows = await tx.$queryRaw<LockedOrderRow[]>`
    SELECT po."id", po."productionInvoiceItemId", po."floorStage", po."status",
           pii."lsxCode", mp."factoryCode", inv."code"
    FROM "production_orders" po
    JOIN "production_invoice_items" pii ON po."productionInvoiceItemId" = pii."id"
    JOIN "mfg_products" mp ON mp."id" = po."mfgProductId"
    JOIN "production_invoices" inv ON inv."id" = pii."productionInvoiceId"
    WHERE pii."productionInvoiceId" = ${productionInvoiceId}
    FOR UPDATE OF po
  `;
  if (!rows.some((r) => r.floorStage === ProductionOrderFloorStage.ACTIVE)) {
    if (allOrdersCancelled(rows.map((r) => r.status))) {
      throw new ConflictException(allCancelledMessage(actionLabel));
    }
    throw new ConflictException(
      `PI ${productionInvoiceId} chưa có SKU nào được QLSX bấm "Bắt đầu" (hoặc đã "Kết thúc") - chưa/không thể ${actionLabel}`,
    );
  }
  return rows;
}

/**
 * Cùng assertPiHasActiveFloor() nhưng CHỐT được race hẹp giữa lúc đọc floorStage và lúc ghi thật
 * (TOCTOU) mà bản trên bỏ ngỏ - review 2026-09-03: QLSX bấm "Tạm dừng"/"Kết thúc" (production-
 * orders.service.ts pauseFloor/finishFloor/startFloor, mỗi hàm chỉ 1 UPDATE đơn) đúng lúc giữa 2
 * bước đọc-rồi-ghi của create() vẫn lọt được 1 lần ghi, dù gate "thấy" đúng ACTIVE lúc đọc.
 *
 * `SELECT ... FOR UPDATE` khoá đúng các dòng ProductionOrder của PI này NGAY TRONG transaction ghi
 * - 1 UPDATE đơn của pauseFloor/finishFloor/startFloor nhắm vào 1 trong các dòng đó sẽ tự BỊ CHẶN
 * (Postgres row lock) cho tới khi transaction này commit/rollback, thay vì chạy xen kẽ vô hại như
 * hiện nay. Ngược lại nếu UPDATE đó đã commit trước, câu SELECT FOR UPDATE này thấy đúng giá trị
 * mới nên vẫn ném lỗi bình thường - không có khe hở nào giữa 2 chiều.
 *
 * CHỈ dùng được trong `$transaction` (nhận `tx`, không phải `prisma` top-level) - gọi làm dòng ĐẦU
 * TIÊN trong callback, TRƯỚC bất kỳ ghi nào. Không thay thế assertPiHasActiveFloor()/
 * assertItemPiHasActiveFloor() ở trên - giữ nguyên bản không khoá đó làm fast-path early-exit
 * TRƯỚC khi mở transaction (khỏi tốn advisory lock/transaction cho ca đã biết chắc bị chặn), bản
 * có khoá này bổ sung làm nguồn đúng cuối cùng ngay trước khi ghi.
 */
export async function assertPiHasActiveFloorLocked(
  tx: PrismaTx,
  productionInvoiceId: bigint,
  actionLabel: string,
  /** 18/12/2026: có `skuOrderId` thì kiểm thêm đúng SKU đó đang ACTIVE trên dòng vừa khoá (không đọc thêm). */
  opts: { skuOrderId?: bigint } = {},
): Promise<void> {
  const rows = await lockPiOrdersAndAssertActive(tx, productionInvoiceId, actionLabel);
  if (opts.skuOrderId != null) {
    const row = rows.find((r) => r.id === opts.skuOrderId);
    if (row) assertSkuStageRunning(row.floorStage, row.factoryCode, row.lsxCode, row.code);
  }
}

/** Cùng assertItemPiHasActiveFloorLocked() nhưng đi từ productionInvoiceItemId - xem
 *  assertItemPiHasActiveFloor() (bản không khoá) để biết khi nào dùng dạng nào.
 *  18/12/2026: kiểm thêm CHÍNH SKU ACTIVE trên dòng lệnh vừa khoá (cùng truy vấn khoá, không đọc thêm). */
export async function assertItemPiHasActiveFloorLocked(
  tx: PrismaTx,
  productionInvoiceItemId: bigint,
  actionLabel: string,
  opts: FloorGateOptions = {},
): Promise<void> {
  const item = await tx.productionInvoiceItem.findUniqueOrThrow({
    where: { id: productionInvoiceItemId },
    select: { productionInvoiceId: true },
  });
  const rows = await lockPiOrdersAndAssertActive(tx, item.productionInvoiceId!, actionLabel);
  // Đọc lại SAU khi đã khoá dòng lệnh: lượt duyệt huỷ khoá cùng dòng (FOR UPDATE) nên tới đây đã thấy kết quả huỷ nếu có.
  await assertItemNotCancelled(tx, productionInvoiceItemId, actionLabel);
  if (opts.skuGate !== false) {
    const row = rows.find((r) => r.productionInvoiceItemId === productionInvoiceItemId);
    if (row) assertSkuStageRunning(row.floorStage, row.factoryCode, row.lsxCode, row.code);
  }
}

// ─── Huỷ lệnh theo SKU - đợt 1 (23/11/2026) ─────────────────────────────────────────────────────────────────────────────
// Cổng trên là theo PI (chỉ cần 1 SKU ACTIVE) nên KHÔNG chặn được ghi vào CHÍNH SKU đã huỷ khi SKU khác của lệnh còn chạy. Các bản
// đi từ dòng SKU / lệnh SX ở trên đã tự kiểm; nơi gọi bản theo PI mà vẫn ghi cho 1 SKU cụ thể (báo cắt, KCS, chuyền kiểm, đóng gói)
// gọi thêm 2 hàm dưới.

function throwIfCancelled(cancelledAt: Date | null, actionLabel: string): void {
  if (cancelledAt != null) {
    throw new ConflictException(
      `SKU này đã bị huỷ (Sếp duyệt huỷ lệnh) - không ${actionLabel} được nữa`,
    );
  }
}

export async function assertItemNotCancelled(
  prisma: PrismaTx,
  productionInvoiceItemId: bigint,
  actionLabel: string,
): Promise<void> {
  const item = await prisma.productionInvoiceItem.findUniqueOrThrow({
    where: { id: productionInvoiceItemId },
    select: { cancelledAt: true },
  });
  throwIfCancelled(item.cancelledAt, actionLabel);
}

export async function assertOrderNotCancelled(
  prisma: PrismaTx,
  productionOrderId: bigint,
  actionLabel: string,
): Promise<void> {
  const order = await prisma.productionOrder.findUniqueOrThrow({
    where: { id: productionOrderId },
    select: { status: true },
  });
  if (order.status === 'CANCELLED') throwIfCancelled(new Date(0), actionLabel);
}

/**
 * Câu 4 (nghiệp vụ 24/11/2026): KCS chấm nốt (và chốt để chấm) đợt của SKU đã huỷ - hàng đạt vào kho công đoạn như thường. Lệnh
 * đã huỷ luôn ở FINISHED (lệnh 1 SKU thì PI không còn SKU nào ACTIVE) nên cổng xưởng chặn mất - nơi gọi của KCS bỏ qua cổng khi
 * hàm này trả true. Huỷ không đảo lại được nên kiểm ngoài transaction là đủ. Công nhân vẫn không báo thêm được (cổng cũ).
 */
export async function isOrderCancelledById(
  prisma: PrismaTx,
  productionOrderId: bigint | null | undefined,
): Promise<boolean> {
  if (productionOrderId == null) return false;
  const order = await prisma.productionOrder.findUnique({
    where: { id: productionOrderId },
    select: { status: true },
  });
  return order?.status === 'CANCELLED';
}

/**
 * Huỷ lệnh đợt 2 - Q3 (nghiệp vụ 24/11/2026): QLSX cho tổ cắt "cắt tiếp" sắt đã xuất của SKU đã huỷ - đề nghị huỷ đã duyệt mang
 * cutDecision = CONTINUE. Khi đó báo cắt / báo cắt xong / xác nhận nhận sắt của SKU này được qua cổng xưởng; đoạn ra vào dư kho Phôi.
 */
export async function isCutContinuedForOrder(
  prisma: PrismaTx,
  productionOrderId: bigint,
): Promise<boolean> {
  const row = await prisma.productionOrderCancelRequest.findFirst({
    where: { productionOrderId, status: 'APPROVED', cutDecision: 'CONTINUE' },
    select: { id: true },
  });
  return row != null;
}

/**
 * Q3 theo PI: tổ cắt xác nhận nhận sắt đã xuất được dù PI không có SKU nào đang chạy (chưa Bắt đầu / đã Tạm dừng / đã huỷ hết) khi:
 * PI có SKU huỷ mà QLSX cho cắt tiếp, hoặc PI đã huỷ hết SKU (cắt tiếp hay nhập trả đều cần sắt đã về tổ). Review IT 26/11 mục 2.4:
 * trước đây chỉ cần 1 SKU huỷ là bỏ cổng cho cả lệnh, kể cả SKU còn lại đang tạm dừng.
 */
export function steelReceiveExemptPiWhere() {
  return {
    OR: [
      { items: { some: { productionOrder: CUT_CONTINUED_ORDER } } },
      {
        AND: [
          { items: { some: { productionOrder: { status: ProductionOrderStatus.CANCELLED } } } },
          { items: { none: { productionOrder: NOT_CANCELLED_ORDER } } },
        ],
      },
    ],
  } satisfies Prisma.ProductionInvoiceWhereInput;
}

export async function piSteelReceiveExempt(
  prisma: PrismaTx,
  productionInvoiceId: bigint,
): Promise<boolean> {
  const row = await prisma.productionInvoice.findFirst({
    where: { id: productionInvoiceId, ...steelReceiveExemptPiWhere() },
    select: { id: true },
  });
  return row != null;
}

/** Cùng assertOrderNotCancelled nhưng trên lệnh nơi gọi đã đọc sẵn (khỏi 1 truy vấn). Thiếu status (dữ liệu cũ) = chưa huỷ. */
export function assertLoadedOrderNotCancelled(
  order: { status?: string | null },
  actionLabel: string,
): void {
  if (order.status === 'CANCELLED') throwIfCancelled(new Date(0), actionLabel);
}
