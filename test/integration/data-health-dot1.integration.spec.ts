import {
  CuttingProposalStatus,
  IssueSlipStatus,
  MfgStage,
  ProdApprovalStatus,
  ProductionBatchStatus,
  ProductionInvoiceStatus,
  ProductionOrderFloorStage,
  PurchaseProposalStatus,
  TransferStatus,
  WorkshopCapacityMode,
} from '../../src/generated/prisma/client';
import { DATA_HEALTH_CHECKS } from '../../src/modules/data-health/data-health.checks';
import { SHARED_POOL_PURCHASE_FAILED_KEY } from '../../src/modules/notifications/notification-types';
import { Dh1Builder, DAY, HOUR, MIN, ago } from './data-health-dot1.fixture';
import { runCheck } from './data-health-vong3.fixture';
import { P1Harness, P1World, World, createHarness } from './p1-kcs.fixture';

/**
 * Test tích hợp các phép kiểm "Kiểm tra dữ liệu" đợt 1 (21/12/2026) trên Postgres TEST thật (12 mã; đợt chờ KCS STALE_AWAITING_QC
 * có file riêng data-health-vong3.integration.spec.ts vì đổi sang phép kiểm chạy bằng hàm, khoá `kcs:...`).
 * Mỗi mã: ca "bắt đúng" (dữ liệu bất thường -> phép kiểm trả dòng có đúng entity_key) và ca "không báo nhầm" (dữ liệu gần giống
 * nhưng bình thường -> KHÔNG có entity_key). Thiết kế: mục 3 của bản đề xuất đợt 1 (tài liệu nội bộ, không kèm trong repo).
 * Dữ liệu ghi bằng Prisma trong beforeAll (lùi mốc thời gian), tự dọn ở afterAll. Cách chạy một phép kiểm: có hàm `load` thì
 * `load(db, now)`, không thì prisma.$queryRaw(sql) (xem runCheck).
 */
jest.setTimeout(240_000);

type Row = Record<string, unknown>;

const CODES = [
  'STALE_DRAFT_SLIP',
  'STALE_PENDING_TRANSFER',
  'CUTTING_CALCULATING_STUCK',
  'STALE_WAITING_BOSS',
  'LEGACY_WAITING_QLSX',
  'QC_REVIEW_ANOMALY',
  'DRAFT_SLIP_DEAD_TARGET',
  'CANCELLED_PI_UNBOUGHT_PURCHASE',
  'PI_STATUS_MISMATCH',
  'ACTIVE_SKU_NO_APPROVED_CUT',
  'ACTIVE_SKU_NO_WORKSHOP_OR_FG_WAREHOUSE',
  'JOB_FAILURE_UNRESOLVED',
] as const;

describe('Kiểm tra dữ liệu đợt 1 - 13 phép kiểm (SQL thật trên DB test)', () => {
  let h: P1Harness;
  let w: P1World;
  let b: Dh1Builder;
  /** tên ca -> entity_key mong đợi (điền ở beforeAll) */
  const K: Record<string, string> = {};
  const tag = `DH1${Date.now()}`;

  const run = async (code: string): Promise<Row[]> => runCheck(h.prisma, code);
  const keysOf = (rows: Row[]): Set<string> => new Set(rows.map((r) => String(r.entity_key)));
  /** Khoá của ca; ca gõ sai tên (undefined) phải ném lỗi, không để ca âm xanh giả (`ks.has(undefined)` = false). */
  const keyOf = (n: string): string => {
    const k = K[n];
    if (k === undefined) throw new Error(`Ca "${n}" chưa có khoá trong K (gõ sai tên ca?)`);
    return k;
  };

  /** Mọi ca trong `names` PHẢI có entity_key tương ứng trong kết quả của `code`. */
  const expectCaught = async (code: string, names: string[]): Promise<Row[]> => {
    const rows = await run(code);
    const ks = keysOf(rows);
    for (const n of names) {
      expect({ ca: n, key: keyOf(n), bat: ks.has(keyOf(n)) }).toEqual({
        ca: n,
        key: keyOf(n),
        bat: true,
      });
    }
    return rows;
  };
  /** Mọi ca trong `names` KHÔNG được có entity_key trong kết quả của `code`. */
  const expectNotCaught = async (code: string, names: string[]): Promise<void> => {
    const rows = await run(code);
    const ks = keysOf(rows);
    for (const n of names) {
      expect({ ca: n, key: keyOf(n), bat: ks.has(keyOf(n)) }).toEqual({
        ca: n,
        key: keyOf(n),
        bat: false,
      });
    }
  };
  const countOf = (rows: Row[], name: string): number =>
    rows.filter((r) => String(r.entity_key) === keyOf(name)).length;

  beforeAll(async () => {
    h = await createHarness();
    w = new P1World(h, tag);
    await w.init();
    b = new Dh1Builder(h.prisma, w);
    const p = h.prisma;

    // ---------- A1 STALE_DRAFT_SLIP ----------
    K.slipDraft4d = `slip:${await b.slip({ status: IssueSlipStatus.DRAFT, createdAt: ago(4 * DAY) })}`;
    K.slipDraft47h = `slip:${await b.slip({ status: IssueSlipStatus.DRAFT, createdAt: ago(47 * HOUR) })}`;
    K.slipIssued4d = `slip:${await b.slip({ status: IssueSlipStatus.ISSUED, createdAt: ago(4 * DAY) })}`;
    K.slipCancelled4d = `slip:${await b.slip({ status: IssueSlipStatus.CANCELLED, createdAt: ago(4 * DAY) })}`;

    // ---------- A2 STALE_PENDING_TRANSFER ----------
    K.trPending4d = `transfer:${await b.transfer(TransferStatus.PENDING, ago(4 * DAY))}`;
    K.trPending47h = `transfer:${await b.transfer(TransferStatus.PENDING, ago(47 * HOUR))}`;
    K.trConfirmed4d = `transfer:${await b.transfer(TransferStatus.CONFIRMED, ago(4 * DAY))}`;
    K.trRejected4d = `transfer:${await b.transfer(TransferStatus.REJECTED, ago(4 * DAY))}`;

    // ---------- B1 QC_REVIEW_ANOMALY: dùng chung 1 PI / 1 lệnh SX (đợt STALE_AWAITING_QC đã chuyển sang file vòng 3) ----------
    const qc = await b.pi();
    const batch = async (
      status: ProductionBatchStatus,
      qty: number,
      hoursAgo: number,
      world: World = qc,
    ) =>
      (
        await w.seedPieceBatch(world, {
          pieceId: w.piecePhoi,
          stage: MfgStage.PHOI,
          qty,
          status,
          withReport: false,
          reportAt: ago(hoursAgo * HOUR),
        })
      ).batchId;

    // ---------- A4 CUTTING_CALCULATING_STUCK ----------
    const cpPi = await b.pi();
    // lượt tính TRƯỚC khi tạo lệnh: chưa gắn lệnh SX lẫn PI
    K.cpPreOrder40m = `cp:${await b.cuttingProposal({
      status: CuttingProposalStatus.CALCULATING,
      requestedAt: ago(40 * MIN),
      requestedById: w.qlsx,
    })}`;
    const cp = (status: CuttingProposalStatus, ms: number) =>
      b.cuttingProposal({ status, requestedAt: ago(ms), productionInvoiceId: cpPi.piId });
    K.cpCalc40m = `cp:${await cp(CuttingProposalStatus.CALCULATING, 40 * MIN)}`;
    K.cpCalc10m = `cp:${await cp(CuttingProposalStatus.CALCULATING, 10 * MIN)}`;
    K.cpDraft2h = `cp:${await cp(CuttingProposalStatus.DRAFT, 2 * HOUR)}`;

    // ---------- A5 STALE_WAITING_BOSS (1 dòng / lệnh dù 2 SKU chờ) ----------
    const boss = async (
      items: { status: ProdApprovalStatus; daysAgo: number; cancelled?: boolean }[],
    ) => {
      const pi = await b.pi({ stages: items.map(() => ProductionOrderFloorStage.PENDING) });
      for (const [i, it] of items.entries()) {
        await b.setItem(pi.itemIds[i], {
          prodApprovalStatus: it.status,
          qlsxAt: ago(it.daysAgo * DAY),
          requestedAt: ago(it.daysAgo * DAY),
          ...(it.cancelled ? { cancelledAt: new Date() } : {}),
        });
      }
      return `pi-wait-boss:${pi.piId}`;
    };
    const B = ProdApprovalStatus.WAITING_BOSS;
    K.boss4d2sku = await boss([
      { status: B, daysAgo: 4 },
      { status: B, daysAgo: 4 },
    ]);
    K.boss2d = await boss([{ status: B, daysAgo: 2 }]);
    K.bossCancelledOnly = await boss([{ status: B, daysAgo: 4, cancelled: true }]);
    K.bossCancelledOld = await boss([
      { status: B, daysAgo: 2 },
      { status: B, daysAgo: 4, cancelled: true },
    ]);
    K.bossApproved4d = await boss([{ status: ProdApprovalStatus.APPROVED, daysAgo: 4 }]);

    // ---------- A6 LEGACY_WAITING_QLSX ----------
    const legacy = await b.pi({ stages: [0, 1, 2].map(() => ProductionOrderFloorStage.PENDING) });
    await b.setItem(legacy.itemIds[0], {
      prodApprovalStatus: ProdApprovalStatus.WAITING_QLSX,
      requestedAt: new Date(),
    });
    await b.setItem(legacy.itemIds[1], {
      prodApprovalStatus: ProdApprovalStatus.WAITING_QLSX,
      requestedAt: new Date(),
      cancelledAt: new Date(),
    });
    await b.setItem(legacy.itemIds[2], {
      prodApprovalStatus: ProdApprovalStatus.WAITING_BOSS,
      requestedAt: new Date(),
      qlsxAt: new Date(),
    });
    K.qlsxLegacy = `item-wait-qlsx:${legacy.itemIds[0]}`;
    K.qlsxCancelled = `item-wait-qlsx:${legacy.itemIds[1]}`;
    K.qlsxToBoss = `item-wait-qlsx:${legacy.itemIds[2]}`;

    // ---------- B1 QC_REVIEW_ANOMALY (đợt QC_DONE nên không dính A3) ----------
    const overBatch = async (qty: number, reviews: { failed: number; short: number }[]) => {
      const id = await batch(ProductionBatchStatus.QC_DONE, qty, 1);
      for (const r of reviews) {
        await p.qcReview.create({
          data: {
            productionBatchId: id,
            failedQty: r.failed,
            shortQty: r.short,
            reviewedById: w.kcsA,
          },
        });
      }
      return `batch:${id}`;
    };
    // sau khi chấm, reportedQty bị ghi đè thành số ĐẠT: báo 3, lỗi 2 -> reportedQty = 1 (KHÔNG phải bất thường)
    K.anomOkFailedMoreThanPassed = await overBatch(1, [{ failed: 2, short: 0 }]);
    K.anomOkFailedShort = await overBatch(1, [{ failed: 1, short: 1 }]);
    K.anomMultiReviews = await overBatch(2, [
      { failed: 0, short: 0 },
      { failed: 1, short: 0 },
    ]);
    K.anomNegativeQty = await overBatch(-1, [{ failed: 0, short: 0 }]);

    // ---------- C1 DRAFT_SLIP_DEAD_TARGET ----------
    // MỌI SKU chưa huỷ của PI đã FINISHED (PI vẫn PRODUCING)
    const finished = await b.pi({
      status: ProductionInvoiceStatus.PRODUCING,
      stages: [ProductionOrderFloorStage.FINISHED, ProductionOrderFloorStage.FINISHED],
    });
    // PI gộp còn 1 SKU ACTIVE; phiếu chờ ký thuộc SKU đã FINISHED
    const merged = await b.pi({
      status: ProductionInvoiceStatus.PRODUCING,
      stages: [ProductionOrderFloorStage.FINISHED, ProductionOrderFloorStage.ACTIVE],
    });
    // PI gộp 2 SKU (PRODUCING): SKU1 đã huỷ dòng lệnh, SKU2 ACTIVE
    const mergedCancel = await b.pi({
      status: ProductionInvoiceStatus.PRODUCING,
      stages: [ProductionOrderFloorStage.ACTIVE, ProductionOrderFloorStage.ACTIVE],
    });
    await b.setItem(mergedCancel.itemIds[0], { cancelledAt: new Date() });
    K.deadCancelledSku = `slip:${await b.slip({
      status: IssueSlipStatus.DRAFT,
      createdAt: new Date(),
      lines: [{ orderId: mergedCancel.orderIds[0], piId: mergedCancel.piId }],
    })}`;
    K.deadSiblingActiveSku = `slip:${await b.slip({
      status: IssueSlipStatus.DRAFT,
      createdAt: new Date(),
      lines: [{ orderId: mergedCancel.orderIds[1], piId: mergedCancel.piId }],
    })}`;
    K.deadMergedOneActive = `slip:${await b.slip({
      status: IssueSlipStatus.DRAFT,
      createdAt: new Date(),
      lines: [{ orderId: merged.orderIds[0], piId: merged.piId }],
    })}`;
    const cancelled1 = await b.pi({ status: ProductionInvoiceStatus.CANCELLED });
    const cancelled2 = await b.pi({ status: ProductionInvoiceStatus.CANCELLED });
    const live = await b.pi();
    const finishedLines = finished.orderIds.map((orderId) => ({ orderId, piId: finished.piId }));
    K.deadFinished2Lines = `slip:${await b.slip({
      status: IssueSlipStatus.DRAFT,
      createdAt: new Date(),
      lines: finishedLines,
    })}`;
    K.deadCancelled2Pi = `slip:${await b.slip({
      status: IssueSlipStatus.DRAFT,
      createdAt: new Date(),
      lines: [
        { orderId: cancelled1.orderIds[0], piId: cancelled1.piId },
        { orderId: cancelled2.orderIds[0], piId: cancelled2.piId },
      ],
    })}`;
    K.deadLive = `slip:${await b.slip({
      status: IssueSlipStatus.DRAFT,
      createdAt: new Date(),
      lines: [{ orderId: live.orderIds[0], piId: live.piId }],
    })}`;
    K.deadIssuedFinished = `slip:${await b.slip({
      status: IssueSlipStatus.ISSUED,
      createdAt: new Date(),
      lines: finishedLines,
    })}`;

    // ---------- C3 CANCELLED_PI_UNBOUGHT_PURCHASE ----------
    const cancelledBuy = await b.pi({ status: ProductionInvoiceStatus.CANCELLED });
    const PS = PurchaseProposalStatus;
    const buyIds = await b.purchase(cancelledBuy.piId, [
      { status: PS.NEW, buyQty: 3 },
      { status: PS.NEW, buyQty: 0 },
      { status: PS.PURCHASED, buyQty: 3 },
      { status: PS.NEW, buyQty: 3, sharedPool: true },
      { status: PS.SUBMITTED, buyQty: 3 },
      { status: PS.REJECTED, buyQty: 3 },
    ]);
    const producingBuy = await b.pi({ status: ProductionInvoiceStatus.PRODUCING });
    const [producingItem] = await b.purchase(producingBuy.piId, [{ status: PS.NEW, buyQty: 3 }]);
    K.buyNew3 = `ppi:${buyIds[0]}`;
    K.buyNew0 = `ppi:${buyIds[1]}`;
    K.buyPurchased = `ppi:${buyIds[2]}`;
    K.buySharedPool = `ppi:${buyIds[3]}`;
    K.buySubmitted3 = `ppi:${buyIds[4]}`;
    K.buyRejected3 = `ppi:${buyIds[5]}`;
    K.buyPiProducing = `ppi:${producingItem}`;

    // ---------- C4 PI_STATUS_MISMATCH ----------
    const F = ProductionOrderFloorStage.FINISHED;
    const A = ProductionOrderFloorStage.ACTIVE;
    const PRODUCING = ProductionInvoiceStatus.PRODUCING;
    const DONE = ProductionInvoiceStatus.DONE;
    K.piProducingAllFinished = `pi:${(await b.pi({ status: PRODUCING, stages: [F, F] })).piId}`;
    K.piDoneOneActive = `pi:${(await b.pi({ status: DONE, stages: [F, A] })).piId}`;
    K.piProducingOneActive = `pi:${(await b.pi({ status: PRODUCING, stages: [F, A] })).piId}`;
    K.piDoneAllFinished = `pi:${(await b.pi({ status: DONE, stages: [F, F] })).piId}`;
    const doneCancelledSku = await b.pi({ status: DONE, stages: [F, A] });
    await b.setItem(doneCancelledSku.itemIds[1], { cancelledAt: new Date() });
    K.piDoneActiveSkuCancelled = `pi:${doneCancelledSku.piId}`;
    // dòng lệnh chưa huỷ mà chưa có lệnh SX
    const doneNoOrder = await b.pi({ status: DONE, stages: [F] });
    await b.itemNoOrder(doneNoOrder.piId);
    K.piDoneItemNoOrder = `pi:${doneNoOrder.piId}`;
    const producingNoOrder = await b.pi({ status: PRODUCING, stages: [F] });
    await b.itemNoOrder(producingNoOrder.piId);
    K.piProducingItemNoOrder = `pi:${producingNoOrder.piId}`;

    // ---------- C5 ACTIVE_SKU_NO_APPROVED_CUT ----------
    const steelGroupId = await b.steelGroupId();
    const steelMat = await p.material.create({
      data: {
        code: w.code('DH1-SATCAY'),
        name: 'Sat cay DH1',
        unit: 'cay',
        materialGroupId: steelGroupId,
      },
    });
    w.ids.materials.push(steelMat.id);
    const steelSpec = await p.segmentSpec.create({
      data: { materialId: steelMat.id, cutLengthMm: 777 },
    });
    w.ids.specs.push(steelSpec.id);
    const steelRev = await w.makeBomRevision(2, [{ specId: steelSpec.id, steps: [] }]);
    const outsourced = await p.workshop.create({
      data: {
        code: w.code('DH1-WSOUT'),
        name: `Xuong ngoai DH1 ${tag}`,
        capacityMode: WorkshopCapacityMode.CONT_PER_DAY,
        isOutsourced: true,
      },
    });
    w.ids.workshops.push(outsourced.id);

    const noCut = await b.pi({ bomRevisionId: steelRev });
    await b.cuttingProposal({
      status: CuttingProposalStatus.DRAFT,
      productionOrderId: noCut.orderIds[0],
      productionInvoiceId: noCut.piId,
    });
    K.cutNone = `order:${noCut.orderIds[0]}`;
    const cutByOrder = await b.pi({ bomRevisionId: steelRev });
    await b.cuttingProposal({
      status: CuttingProposalStatus.APPROVED,
      productionOrderId: cutByOrder.orderIds[0],
    });
    K.cutApprovedByOrder = `order:${cutByOrder.orderIds[0]}`;
    const cutByPi = await b.pi({ bomRevisionId: steelRev });
    await b.cuttingProposal({
      status: CuttingProposalStatus.APPROVED,
      productionInvoiceId: cutByPi.piId,
    });
    K.cutApprovedByPi = `order:${cutByPi.orderIds[0]}`;
    K.cutOutsourced = `order:${
      (await b.pi({ bomRevisionId: steelRev, workshopId: outsourced.id })).orderIds[0]
    }`;
    // định mức mặc định của world không có vật tư nhóm Sắt (STEEL_BAR)
    K.cutNoSteelBom = `order:${(await b.pi()).orderIds[0]}`;
    K.cutPending = `order:${
      (await b.pi({ bomRevisionId: steelRev, stages: [ProductionOrderFloorStage.PENDING] }))
        .orderIds[0]
    }`;

    // ---------- C6 ACTIVE_SKU_NO_WORKSHOP_OR_FG_WAREHOUSE ----------
    K.noWorkshop = `order:${(await b.pi({ workshopId: null, warehouseCode: w.code('DH1-TP') })).orderIds[0]}`;
    K.noFgWarehouse = `order:${(await b.pi({ warehouseCode: null })).orderIds[0]}`;
    K.workshopAndWarehouse = `order:${(await b.pi({ warehouseCode: w.code('DH1-TP') })).orderIds[0]}`;
    K.noWorkshopPending = `order:${
      (
        await b.pi({
          workshopId: null,
          warehouseCode: null,
          stages: [ProductionOrderFloorStage.PENDING],
        })
      ).orderIds[0]
    }`;

    // ---------- C7 JOB_FAILURE_UNRESOLVED ----------
    const failed = 'NON_STEEL_PURCHASE_FAILED';
    K.jobUnresolved2d = `notif:${await b.notification({
      type: failed,
      createdAt: ago(2 * DAY),
      recipients: [{ userId: w.admin }],
      entity: { type: 'PRODUCTION_INVOICE', id: live.piId },
    })}`;
    // tin lỗi nền của PI đã huỷ: không còn việc để làm bù
    K.jobCancelledPi = `notif:${await b.notification({
      type: failed,
      createdAt: ago(2 * DAY),
      recipients: [{ userId: w.admin }],
      entity: { type: 'PRODUCTION_INVOICE', id: cancelledBuy.piId },
    })}`;
    // tin mua gộp tồn chung: dòng mua là của cả xưởng, lệnh huỷ rồi vẫn còn nút làm bù
    const sharedPoolNotice = await b.notification({
      type: failed,
      createdAt: ago(2 * DAY),
      recipients: [{ userId: w.admin }],
      entity: { type: 'PRODUCTION_INVOICE', id: cancelledBuy.piId },
    });
    await h.prisma.notification.update({
      where: { id: sharedPoolNotice },
      data: { dedupeKey: SHARED_POOL_PURCHASE_FAILED_KEY },
    });
    K.jobSharedPoolCancelledPi = `notif:${sharedPoolNotice}`;
    // tin PRESOLVED_CUTTING_APPROVE_FAILED gắn PI: PI đã huỷ thì không báo; PI còn PRODUCING thì báo
    K.jobPresolvedCancelledPi = `notif:${await b.notification({
      type: 'PRESOLVED_CUTTING_APPROVE_FAILED',
      createdAt: ago(2 * DAY),
      recipients: [{ userId: w.admin }],
      entity: { type: 'PRODUCTION_INVOICE', id: cancelledBuy.piId },
    })}`;
    K.jobPresolvedLivePi = `notif:${await b.notification({
      type: 'PRESOLVED_CUTTING_APPROVE_FAILED',
      createdAt: ago(2 * DAY),
      recipients: [{ userId: w.admin }],
      entity: { type: 'PRODUCTION_INVOICE', id: producingBuy.piId },
    })}`;
    // 2 loại bỏ khỏi danh sách (không phải lỗi hệ thống cần Admin xử lý)
    K.jobCuttingSolveFailed = `notif:${await b.notification({
      type: 'CUTTING_SOLVE_FAILED',
      createdAt: ago(2 * DAY),
      recipients: [{ userId: w.admin }],
    })}`;
    K.jobBossDigestQueueFailed = `notif:${await b.notification({
      type: 'BOSS_DIGEST_QUEUE_FAILED',
      createdAt: ago(2 * DAY),
      recipients: [{ userId: w.admin }],
    })}`;
    // 1 loại còn trong danh sách 7 loại, để chắc phép kiểm không bị thu hẹp quá tay
    K.jobInterrupted2d = `notif:${await b.notification({
      type: 'CUTTING_SOLVE_INTERRUPTED',
      createdAt: ago(2 * DAY),
      recipients: [{ userId: w.admin }],
    })}`;
    K.jobResolved2d = `notif:${await b.notification({
      type: failed,
      createdAt: ago(2 * DAY),
      recipients: [{ userId: w.admin, resolvedAt: new Date() }],
    })}`;
    K.jobOneOfTwoResolved = `notif:${await b.notification({
      type: failed,
      createdAt: ago(2 * DAY),
      recipients: [{ userId: w.admin }, { userId: w.qlsx, resolvedAt: new Date() }],
    })}`;
    K.jobFresh2h = `notif:${await b.notification({
      type: failed,
      createdAt: ago(2 * HOUR),
      recipients: [{ userId: w.admin }],
    })}`;
    K.jobQcFailed2d = `notif:${await b.notification({
      type: 'QC_FAILED',
      createdAt: ago(2 * DAY),
      recipients: [{ userId: w.admin }],
    })}`;
  }, 240_000);

  afterAll(async () => {
    // Mỗi bước dọn bọc riêng: 1 bước lỗi không được chặn các bước sau và `h.close()` luôn chạy; lỗi đầu tiên ném lại ở cuối.
    const errors: unknown[] = [];
    const step = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (e) {
        errors.push(e);
      }
    };
    try {
      if (h && w) {
        if (b) await step(() => b.cleanup());
        await step(() => w.cleanup());
        // P1World xoá người dùng bằng deleteMany = xoá mềm: xoá cứng đúng các tài khoản do bộ này tạo (không để rác trên DB test)
        await step(
          () =>
            h.prisma
              .$executeRaw`DELETE FROM "users" WHERE "id" = ANY(${w.ids.users}::text[]) AND "deletedAt" IS NOT NULL`,
        );
        if (b) await step(() => b.cleanupGroup());
      }
    } finally {
      if (h) await h.close();
    }
    if (errors.length) throw errors[0];
  }, 120_000);

  // ---------------------------------------------------------------------------------------------
  // Ca chung
  // ---------------------------------------------------------------------------------------------

  describe('Ca chung', () => {
    it('12 mã (trừ STALE_AWAITING_QC, ở file vòng 3) đều có trong DATA_HEALTH_CHECKS', () => {
      const have = new Set(DATA_HEALTH_CHECKS.map((c) => c.code));
      const missing = CODES.filter((c) => !have.has(c));
      expect(missing).toEqual([]);
    });

    it('không mã nào bị khai trùng trong DATA_HEALTH_CHECKS', () => {
      const codes = DATA_HEALTH_CHECKS.map((c) => c.code);
      expect(codes.length).toBe(new Set(codes).size);
    });

    it.each(CODES)('%s: không có 2 dòng trùng entity_key', async (code) => {
      const rows = await run(code);
      expect(rows.length).toBeGreaterThan(0);
      const seen = new Map<string, number>();
      for (const r of rows) {
        const k = String(r.entity_key);
        seen.set(k, (seen.get(k) ?? 0) + 1);
      }
      const dup = [...seen.entries()].filter(([, n]) => n > 1).map(([k]) => k);
      expect(dup).toEqual([]);
    });

    it.each(CODES)('%s: dòng trả về có đủ các key trong columns', async (code) => {
      const check = DATA_HEALTH_CHECKS.find((c) => c.code === code);
      if (!check) throw new Error(`Không tìm thấy mã ${code} trong DATA_HEALTH_CHECKS`);
      const rows = await run(code);
      expect(rows.length).toBeGreaterThan(0);
      const need = ['entity_key', ...check.columns.map((c) => c.key)];
      for (const r of rows) {
        expect(need.filter((k) => !(k in r))).toEqual([]);
      }
    });
  });

  // ---------------------------------------------------------------------------------------------
  // A1 - A6
  // ---------------------------------------------------------------------------------------------

  describe('STALE_DRAFT_SLIP', () => {
    it('bắt đúng: phiếu XK DRAFT lập 4 ngày trước', async () => {
      await expectCaught('STALE_DRAFT_SLIP', ['slipDraft4d']);
    });
    it('không báo nhầm: DRAFT 47 giờ (dưới ngưỡng 2 ngày); ISSUED / CANCELLED 4 ngày', async () => {
      await expectNotCaught('STALE_DRAFT_SLIP', [
        'slipDraft47h',
        'slipIssued4d',
        'slipCancelled4d',
      ]);
    });
  });

  describe('STALE_PENDING_TRANSFER', () => {
    it('bắt đúng: phiếu chuyển PENDING 4 ngày trước', async () => {
      await expectCaught('STALE_PENDING_TRANSFER', ['trPending4d']);
    });
    it('không báo nhầm: PENDING 47 giờ (dưới ngưỡng 2 ngày); CONFIRMED / REJECTED 4 ngày', async () => {
      await expectNotCaught('STALE_PENDING_TRANSFER', [
        'trPending47h',
        'trConfirmed4d',
        'trRejected4d',
      ]);
    });
  });

  describe('CUTTING_CALCULATING_STUCK', () => {
    it('bắt đúng: CALCULATING 40 phút trước', async () => {
      await expectCaught('CUTTING_CALCULATING_STUCK', ['cpCalc40m']);
    });
    it('bắt đúng: lượt tính TRƯỚC khi tạo lệnh (chưa có lệnh SX lẫn PI) -> loai_luot "Trước khi tạo lệnh"', async () => {
      const rows = await expectCaught('CUTTING_CALCULATING_STUCK', ['cpPreOrder40m']);
      const row = rows.find((r) => String(r.entity_key) === K.cpPreOrder40m);
      expect(row?.loai_luot).toBe('Trước khi tạo lệnh');
      expect(row).toHaveProperty('nguoi_tinh');
    });
    it('không báo nhầm: CALCULATING 10 phút; DRAFT 2 giờ', async () => {
      await expectNotCaught('CUTTING_CALCULATING_STUCK', ['cpCalc10m', 'cpDraft2h']);
    });
  });

  describe('STALE_WAITING_BOSS', () => {
    it('bắt đúng: WAITING_BOSS 4 ngày; lệnh 2 SKU chờ chỉ ra ĐÚNG 1 dòng', async () => {
      const rows = await expectCaught('STALE_WAITING_BOSS', ['boss4d2sku']);
      expect(countOf(rows, 'boss4d2sku')).toBe(1);
    });
    it('không báo nhầm: 2 ngày; dòng đã huỷ (kể cả lệnh còn 1 SKU mới); APPROVED', async () => {
      await expectNotCaught('STALE_WAITING_BOSS', [
        'boss2d',
        'bossCancelledOnly',
        'bossCancelledOld',
        'bossApproved4d',
      ]);
    });
  });

  describe('LEGACY_WAITING_QLSX', () => {
    it('bắt đúng: dòng lệnh WAITING_QLSX chưa huỷ', async () => {
      await expectCaught('LEGACY_WAITING_QLSX', ['qlsxLegacy']);
    });
    it('không báo nhầm: WAITING_QLSX đã huỷ; WAITING_BOSS', async () => {
      await expectNotCaught('LEGACY_WAITING_QLSX', ['qlsxCancelled', 'qlsxToBoss']);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // B1 - C7
  // ---------------------------------------------------------------------------------------------

  describe('QC_REVIEW_ANOMALY', () => {
    it('bắt đúng: đợt có 2 lần chấm; đợt QC_DONE có reportedQty < 0', async () => {
      const rows = await expectCaught('QC_REVIEW_ANOMALY', ['anomMultiReviews', 'anomNegativeQty']);
      const multi = rows.find((r) => String(r.entity_key) === K.anomMultiReviews);
      expect(Number(multi?.so_lan_cham)).toBe(2);
      const neg = rows.find((r) => String(r.entity_key) === K.anomNegativeQty);
      expect(Number(neg?.so_dat)).toBe(-1);
    });
    it('không báo nhầm: đợt QC_DONE 1 lần chấm, lỗi nhiều hơn số đạt còn lại', async () => {
      await expectNotCaught('QC_REVIEW_ANOMALY', [
        'anomOkFailedMoreThanPassed',
        'anomOkFailedShort',
      ]);
    });
  });

  describe('DRAFT_SLIP_DEAD_TARGET', () => {
    it('bắt đúng: phiếu DRAFT có dòng thuộc lệnh SX FINISHED (2 dòng -> đúng 1 dòng kết quả)', async () => {
      const rows = await expectCaught('DRAFT_SLIP_DEAD_TARGET', ['deadFinished2Lines']);
      expect(countOf(rows, 'deadFinished2Lines')).toBe(1);
      const row = rows.find((r) => String(r.entity_key) === K.deadFinished2Lines);
      expect(row?.ly_do).toBe('Mọi SKU của lệnh đã Kết thúc');
    });
    it('bắt đúng: phiếu DRAFT 2 dòng thuộc 2 lệnh đã huỷ -> vẫn đúng 1 dòng / phiếu', async () => {
      const rows = await expectCaught('DRAFT_SLIP_DEAD_TARGET', ['deadCancelled2Pi']);
      expect(countOf(rows, 'deadCancelled2Pi')).toBe(1);
    });
    it('không báo nhầm: phiếu DRAFT của SKU ACTIVE; phiếu ISSUED của SKU FINISHED', async () => {
      await expectNotCaught('DRAFT_SLIP_DEAD_TARGET', ['deadLive', 'deadIssuedFinished']);
    });
    it('bắt đúng: PI gộp PRODUCING, phiếu DRAFT thuộc SKU đã huỷ dòng lệnh -> 1 dòng, ly_do chứa "SKU đã huỷ"', async () => {
      const rows = await expectCaught('DRAFT_SLIP_DEAD_TARGET', ['deadCancelledSku']);
      expect(countOf(rows, 'deadCancelledSku')).toBe(1);
      const row = rows.find((r) => String(r.entity_key) === K.deadCancelledSku);
      expect(String(row?.ly_do)).toContain('SKU đã huỷ');
    });
    it('không báo nhầm: phiếu DRAFT thuộc SKU ACTIVE cùng PI có SKU đã huỷ', async () => {
      await expectNotCaught('DRAFT_SLIP_DEAD_TARGET', ['deadSiblingActiveSku']);
    });
    it('không báo nhầm: PI gộp còn 1 SKU ACTIVE, phiếu chờ ký thuộc SKU đã FINISHED', async () => {
      await expectNotCaught('DRAFT_SLIP_DEAD_TARGET', ['deadMergedOneActive']);
    });
  });

  describe('CANCELLED_PI_UNBOUGHT_PURCHASE', () => {
    it('bắt đúng: PI CANCELLED, dòng mua NEW buyQty 3, không sharedPool (và SUBMITTED)', async () => {
      await expectCaught('CANCELLED_PI_UNBOUGHT_PURCHASE', [
        'buyNew3',
        'buySubmitted3',
        'buyRejected3',
      ]);
    });
    it('không báo nhầm: buyQty 0; PURCHASED; sharedPool; PI PRODUCING', async () => {
      await expectNotCaught('CANCELLED_PI_UNBOUGHT_PURCHASE', [
        'buyNew0',
        'buyPurchased',
        'buySharedPool',
        'buyPiProducing',
      ]);
    });
  });

  describe('PI_STATUS_MISMATCH', () => {
    it('bắt đúng: (a) PI PRODUCING mà mọi SKU FINISHED; (b) PI DONE còn 1 SKU ACTIVE', async () => {
      await expectCaught('PI_STATUS_MISMATCH', ['piProducingAllFinished', 'piDoneOneActive']);
    });
    it('bắt đúng: PI DONE còn 1 dòng lệnh chưa huỷ mà chưa có lệnh SX', async () => {
      await expectCaught('PI_STATUS_MISMATCH', ['piDoneItemNoOrder']);
    });
    it('không báo nhầm: PI PRODUCING có 1 SKU FINISHED + 1 dòng chưa có lệnh SX', async () => {
      await expectNotCaught('PI_STATUS_MISMATCH', ['piProducingItemNoOrder']);
    });
    it('không báo nhầm: PRODUCING còn 1 ACTIVE; DONE mọi SKU FINISHED; SKU ACTIVE đã huỷ không tính', async () => {
      await expectNotCaught('PI_STATUS_MISMATCH', [
        'piProducingOneActive',
        'piDoneAllFinished',
        'piDoneActiveSkuCancelled',
      ]);
    });
  });

  describe('ACTIVE_SKU_NO_APPROVED_CUT', () => {
    it('bắt đúng: SKU ACTIVE, xưởng thường, định mức có sắt STEEL_BAR, không có phương án APPROVED', async () => {
      await expectCaught('ACTIVE_SKU_NO_APPROVED_CUT', ['cutNone']);
    });
    it('không báo nhầm: APPROVED neo lệnh SX / neo PI; xưởng gia công ngoài; không có sắt; SKU PENDING', async () => {
      await expectNotCaught('ACTIVE_SKU_NO_APPROVED_CUT', [
        'cutApprovedByOrder',
        'cutApprovedByPi',
        'cutOutsourced',
        'cutNoSteelBom',
        'cutPending',
      ]);
    });
  });

  describe('ACTIVE_SKU_NO_WORKSHOP_OR_FG_WAREHOUSE', () => {
    it('bắt đúng: SKU ACTIVE thiếu workshopId; SKU ACTIVE thiếu warehouseCode', async () => {
      await expectCaught('ACTIVE_SKU_NO_WORKSHOP_OR_FG_WAREHOUSE', ['noWorkshop', 'noFgWarehouse']);
    });
    it('cột xuong / kho_thanh_pham: tên (có) hoặc "Chưa có"', async () => {
      const rows = await run('ACTIVE_SKU_NO_WORKSHOP_OR_FG_WAREHOUSE');
      const noWs = rows.find((r) => String(r.entity_key) === K.noWorkshop);
      expect(noWs?.xuong).toBe('Chưa có');
      expect(noWs?.kho_thanh_pham).toMatch(/^Kho TP DH1/);
      const noFg = rows.find((r) => String(r.entity_key) === K.noFgWarehouse);
      expect(noFg?.xuong).toBe(w.ws.name);
      expect(noFg?.kho_thanh_pham).toBe('Chưa có');
    });
    it('không báo nhầm: đủ cả hai; SKU PENDING thiếu cả hai', async () => {
      await expectNotCaught('ACTIVE_SKU_NO_WORKSHOP_OR_FG_WAREHOUSE', [
        'workshopAndWarehouse',
        'noWorkshopPending',
      ]);
    });
  });

  describe('JOB_FAILURE_UNRESOLVED', () => {
    it('bắt đúng: tin NON_STEEL_PURCHASE_FAILED 2 ngày trước, có người nhận chưa resolvedAt', async () => {
      await expectCaught('JOB_FAILURE_UNRESOLVED', ['jobUnresolved2d']);
    });
    it('bắt đúng: tin CUTTING_SOLVE_INTERRUPTED (loại còn trong 7 loại) và có cột loai', async () => {
      const rows = await expectCaught('JOB_FAILURE_UNRESOLVED', ['jobInterrupted2d']);
      const row = rows.find((r) => String(r.entity_key) === K.jobInterrupted2d);
      expect(row).toHaveProperty('loai');
    });
    it('không báo nhầm: CUTTING_SOLVE_FAILED và BOSS_DIGEST_QUEUE_FAILED (2 ngày, chưa đóng) đã bỏ khỏi danh sách', async () => {
      await expectNotCaught('JOB_FAILURE_UNRESOLVED', [
        'jobCuttingSolveFailed',
        'jobBossDigestQueueFailed',
      ]);
    });
    it('bắt đối chứng: tin PRESOLVED_CUTTING_APPROVE_FAILED của PI còn PRODUCING', async () => {
      await expectCaught('JOB_FAILURE_UNRESOLVED', ['jobPresolvedLivePi']);
    });
    it('không báo nhầm: tin PRESOLVED_CUTTING_APPROVE_FAILED của PI đã huỷ', async () => {
      await expectNotCaught('JOB_FAILURE_UNRESOLVED', ['jobPresolvedCancelledPi']);
    });
    it('không báo nhầm: tin NON_STEEL_PURCHASE_FAILED của PI đã huỷ', async () => {
      await expectNotCaught('JOB_FAILURE_UNRESOLVED', ['jobCancelledPi']);
    });
    it('bắt đúng: tin mua gộp tồn chung chưa xong của PI đã huỷ', async () => {
      await expectCaught('JOB_FAILURE_UNRESOLVED', ['jobSharedPoolCancelledPi']);
    });
    it('không báo nhầm: đã có người nhận resolvedAt (kể cả khi người kia chưa); tin 2 giờ; QC_FAILED 2 ngày', async () => {
      await expectNotCaught('JOB_FAILURE_UNRESOLVED', [
        'jobResolved2d',
        'jobOneOfTwoResolved',
        'jobFresh2h',
        'jobQcFailed2d',
      ]);
    });
  });
});
