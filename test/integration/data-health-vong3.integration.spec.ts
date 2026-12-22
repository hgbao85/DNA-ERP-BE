import { loadLenhDisplayCodes } from '../../src/common/utils/lenh-code.util';
import {
  CuttingProposalStatus,
  FloorReportKind,
  IssueSlipStatus,
  MfgStage,
  PieceStepBundleStatus,
  ProcessStep,
  ProdApprovalStatus,
  ProductionBatchStatus,
  ProductionInvoiceStatus,
  ProductionOrderFloorStage,
  PurchaseProposalStatus,
  StepBundleStatus,
  TransferStatus,
  WorkshopCapacityMode,
} from '../../src/generated/prisma/client';
import { DATA_HEALTH_CHECKS, ROW_LIMIT } from '../../src/modules/data-health/data-health.checks';
import { listKcsPendingItems } from '../../src/modules/floor/kcs-pending.util';
import { PrismaServiceType } from '../../src/prisma/prisma.service';
import { Dh1Builder, DAY, HOUR, MIN, ago } from './data-health-dot1.fixture';
import {
  Dh3Builder,
  Row,
  assertNotNearVnMidnight,
  dbNow,
  entityKeyOf,
  kcsRowsOfPi,
  rowByKey,
  runCheck,
  vnDate,
  vnDateTime,
  vnDayNumber,
} from './data-health-vong3.fixture';
import { P1Harness, P1World, World, createHarness } from './p1-kcs.fixture';

/**
 * Test tích hợp "Kiểm tra dữ liệu" vòng 3 (21/12/2026) trên Postgres TEST thật: đợt chờ KCS (khoá `kcs:<TỔ>:pi:<id>`, gom theo lệnh),
 * ngưỡng phiếu 2 ngày, mỗi phiếu một thẻ, mã lệnh đúng luật app, so giờ không phụ thuộc múi giờ phiên, và các ca bổ sung nhánh
 * (T2, T3, T5, T7, T8) cho phép kiểm đợt 1. Cách chạy một phép kiểm: có hàm `load` thì `load(db, now)`, không thì `db.$queryRaw(sql)`.
 * Mỗi ca "không báo nhầm" của đợt KCS có ca đối chứng DƯƠNG cùng khuôn (chỉ khác đúng 1 điều kiện) để không xanh giả khi đổi dạng khoá.
 * Dữ liệu ghi bằng Prisma trong beforeAll (lùi mốc thời gian), tự dọn ở afterAll; chỉ kết luận trên khoá của PI / xưởng do test tạo.
 */
jest.setTimeout(240_000);

const A = ProductionOrderFloorStage.ACTIVE;
const F = ProductionOrderFloorStage.FINISHED;
const PAUSED = ProductionOrderFloorStage.PAUSED;
const PENDING = ProductionOrderFloorStage.PENDING;
const PRODUCING = ProductionInvoiceStatus.PRODUCING;
const DONE = ProductionInvoiceStatus.DONE;
const CANCELLED = ProductionInvoiceStatus.CANCELLED;
const WAITING_BOSS = ProdApprovalStatus.WAITING_BOSS;

const piKey = (stage: 'PHOI' | 'HAN' | 'SON' | 'GO', piId: bigint): string =>
  `kcs:${stage}:pi:${piId}`;

describe('Kiểm tra dữ liệu vòng 3 (SQL + hàm thật trên DB test)', () => {
  let h: P1Harness;
  let w: P1World;
  let b: Dh1Builder;
  let d: Dh3Builder;
  const tag = `DH3${Date.now()}`;
  const W: Record<string, World> = {};
  /** tên ca -> entity_key mong đợi */
  const K: Record<string, string> = {};
  /** mốc giờ đã ghi (để so giá trị cột ngày / giờ) */
  const T: Record<string, Date> = {};
  let sku = '';
  let sx1: { id: bigint; name: string };
  let sx2: { id: bigint; name: string };

  const need = (name: string): string => {
    const v = K[name];
    if (v === undefined) throw new Error(`Khoá của ca "${name}" chưa khai trong beforeAll`);
    return v;
  };
  const has = (rows: Row[], name: string): boolean => rowByKey(rows, need(name)) !== undefined;
  const rowOf = (rows: Row[], name: string): Row => {
    const r = rowByKey(rows, need(name));
    if (!r) throw new Error(`Không có dòng của ca "${name}" (khoá ${need(name)}) trong kết quả`);
    return r;
  };
  const expectIn = (rows: Row[], names: string[]) => {
    for (const n of names)
      expect({ ca: n, key: need(n), bat: has(rows, n) }).toMatchObject({ bat: true });
  };
  const expectNotIn = (rows: Row[], names: string[]) => {
    for (const n of names)
      expect({ ca: n, key: need(n), bat: has(rows, n) }).toMatchObject({ bat: false });
  };
  const run = (code: string, now?: Date) => runCheck(h.prisma, code, now);
  const num = (v: unknown): number => Number(v);

  beforeAll(async () => {
    assertNotNearVnMidnight();
    h = await createHarness();
    w = new P1World(h, tag);
    await w.init();
    b = new Dh1Builder(h.prisma, w);
    d = new Dh3Builder(h.prisma, w, b);
    const p = h.prisma;
    const mfg = await p.mfgProduct.findUniqueOrThrow({ where: { id: w.mfgProductId } });
    sku = mfg.factoryCode;

    // ---------- A3: đợt chờ KCS ----------
    W.a31 = await b.pi();
    await d.pieceBatch(W.a31, 25); // lô Hàn ĐANG MỞ 25 giờ
    K.a31 = piKey('HAN', W.a31.piId);

    W.a32 = await b.pi();
    await d.cutOpen(W.a32, 25); // đợt cắt CUTTING 25 giờ
    K.a32 = piKey('PHOI', W.a32.piId);

    W.a33 = await b.pi();
    await d.cutOpen(W.a33, 25);
    await d.stepOpen(W.a33, 25); // nhóm công đoạn phụ chưa gom 25 giờ
    K.a33 = piKey('PHOI', W.a33.piId);

    W.a34a = await b.pi();
    await w.seedPieceStep(W.a34a, { step: ProcessStep.DAP, qty: 1, createdAt: ago(25 * HOUR) });
    K.a34a = piKey('PHOI', W.a34a.piId);
    W.a34b = await b.pi();
    await d.pieceStepBundle(W.a34b, 25, PieceStepBundleStatus.AWAITING_QC);
    K.a34b = piKey('PHOI', W.a34b.piId);

    // tồn chung (PI trống): kho Phôi gắn xưởng của world; kho đầu ra không gắn xưởng
    await d.poolYieldOpen(w.ws.phoiWhId, 25);
    await d.poolYieldBundle(w.ws.phoiWhId, 25);
    K.a35pool = `kcs:PHOI:pool:${w.ws.id}`;
    await d.poolYieldOpen(w.outWhId, 25);
    K.a35none = 'kcs:PHOI:pool:none';

    // SKU đã huỷ (lệnh SX CANCELLED) trong PI không còn SKU đang chạy: VẪN bắt
    W.a36 = await d.cancelledSkuPi();
    await d.pieceBatch(W.a36, 25);
    K.a36 = piKey('HAN', W.a36.piId);

    // ca âm + đối chứng dương (A3-1) cùng khuôn
    W.a37a = await b.pi({ stages: [PAUSED] });
    await d.pieceBatch(W.a37a, 25);
    K.a37a = piKey('HAN', W.a37a.piId);
    W.a37b = await b.pi();
    await d.pieceBatch(W.a37b, 23);
    K.a37b = piKey('HAN', W.a37b.piId);
    W.a37c = await b.pi(); // mọi đợt đã chấm xong, 25 giờ
    await d.pieceBatch(W.a37c, 25, { status: ProductionBatchStatus.QC_DONE });
    await d.cutPassed(W.a37c, 25);
    await d.stepBundle(W.a37c, 25, StepBundleStatus.QC_PASSED);
    await w.seedPieceStep(W.a37c, {
      step: ProcessStep.DAP,
      qty: 1,
      bundled: PieceStepBundleStatus.QC_PASSED,
      createdAt: ago(25 * HOUR),
    });
    await w.seedMaterialYield(W.a37c, {
      step: ProcessStep.CAT,
      qty: 1,
      bundled: PieceStepBundleStatus.QC_PASSED,
      createdAt: ago(25 * HOUR),
    });
    W.a37d = await b.pi({ stages: [A, A] }); // PI 2 SKU, nhóm phụ chưa gắn SKU
    await d.stepOpen(W.a37d, 25, null);
    W.a37dc = await b.pi(); // đối chứng: cùng khuôn nhưng PI 1 SKU
    await d.stepOpen(W.a37dc, 25, null);
    K.a37dc = piKey('PHOI', W.a37dc.piId);

    // lô Gỗ
    W.a38 = await b.pi();
    await d.goBatch(W.a38, 25);
    K.a38 = piKey('GO', W.a38.piId);
    W.a38n = await b.pi();
    await d.goBatch(W.a38n, 23);
    K.a38n = piKey('GO', W.a38n.piId);
    W.a38d = await b.pi();
    await d.goBatch(W.a38d, 25, ProductionBatchStatus.QC_DONE);
    K.a38d = piKey('GO', W.a38d.piId);
    W.a38p = await b.pi({ stages: [PAUSED] }); // mọi SKU Tạm dừng: lô Gỗ VẪN bắt (như số đỏ tab KCS Gỗ)
    await d.goBatch(W.a38p, 25);
    K.a38p = piKey('GO', W.a38p.piId);
    W.a38c = await d.cancelledSkuPi();
    await d.goBatch(W.a38c, 25);
    K.a38c = piKey('GO', W.a38c.piId);

    // mốc "Chờ từ"
    W.a310a = await b.pi();
    T.cut30 = ago(30 * HOUR);
    await d.cutOpen(W.a310a, 30, T.cut30);
    await d.stepOpen(W.a310a, 26);
    K.a310a = piKey('PHOI', W.a310a.piId);
    W.a310b = await b.pi();
    const lateBatch = await w.seedPieceBatch(W.a310b, {
      pieceId: w.pieceHan,
      stage: MfgStage.HAN,
      qty: 1,
      status: ProductionBatchStatus.OPEN,
      withReport: false,
      reportAt: ago(31 * HOUR),
    });
    const report = (at: Date, reversalOfId?: bigint) =>
      p.floorReport.create({
        data: {
          kind: FloorReportKind.PIECE,
          reportedById: w.workerA,
          productionBatchId: lateBatch.batchId,
          productionInvoiceId: W.a310b.piId,
          createdAt: at,
          ...(reversalOfId ? { reversalOfId } : {}),
        },
      });
    const r1 = await report(ago(30 * HOUR));
    await report(ago(29 * HOUR), r1.id); // dòng đảo của lần báo 30 giờ
    T.live26 = ago(26 * HOUR);
    await report(T.live26);
    K.a310b = piKey('HAN', W.a310b.piId);

    // biên 24 giờ (mốc chờ chính xác M, `load(db, now)` với now tự đặt)
    W.a312 = await b.pi();
    T.m = new Date(Math.floor((Date.now() - 30 * HOUR) / 1000) * 1000);
    await d.pieceBatch(W.a312, 0, { at: T.m });
    K.a312 = piKey('HAN', W.a312.piId);

    // xưởng nhờ sơn (cặp xưởng MỚI, không sửa xưởng dùng chung của world)
    const mkWs = async (n: string) => {
      const ws = await p.workshop.create({
        data: {
          code: w.code(`DH3WS${n}`),
          name: `Xuong DH3 ${n} ${tag}`,
          capacityMode: WorkshopCapacityMode.CONT_PER_DAY,
        },
      });
      w.ids.workshops.push(ws.id);
      return ws;
    };
    sx1 = await mkWs('1');
    sx2 = await mkWs('2');
    await d.setPaintWorkshop(sx1.id, sx2.id);
    W.a313 = await b.pi({ workshopId: sx1.id });
    await d.pieceBatch(W.a313, 25, { stage: MfgStage.SON, pieceId: w.piecePhoi });
    await d.pieceBatch(W.a313, 25);
    K.a313son = piKey('SON', W.a313.piId);
    K.a313han = piKey('HAN', W.a313.piId);

    W.a314 = await b.pi();
    await d.pieceBatch(W.a314, 25);
    K.a314 = piKey('HAN', W.a314.piId);

    W.a316 = await b.pi(); // 3 tổ cùng 1 PI
    await d.pieceBatch(W.a316, 25);
    await d.pieceBatch(W.a316, 25, { stage: MfgStage.SON, pieceId: w.piecePhoi });
    await d.cutOpen(W.a316, 25);
    K.a316han = piKey('HAN', W.a316.piId);
    K.a316son = piKey('SON', W.a316.piId);
    K.a316phoi = piKey('PHOI', W.a316.piId);

    // ---------- A1 / A2 / S2: phiếu ----------
    W.live = await b.pi();
    const liveLine = { orderId: W.live.orderIds[0], piId: W.live.piId };
    T.slip49 = ago(49 * HOUR);
    K.slip49 = `slip:${await b.slip({
      status: IssueSlipStatus.DRAFT,
      createdAt: T.slip49,
      lines: [liveLine, liveLine],
    })}`;
    K.slip47 = `slip:${await b.slip({
      status: IssueSlipStatus.DRAFT,
      createdAt: ago(47 * HOUR),
      lines: [liveLine],
    })}`;
    K.slip45 = `slip:${await b.slip({
      status: IssueSlipStatus.DRAFT,
      createdAt: ago(45 * HOUR),
      lines: [liveLine],
    })}`;
    T.tr49 = ago(49 * HOUR);
    K.tr49 = `transfer:${await b.transfer(TransferStatus.PENDING, T.tr49)}`;
    K.tr47 = `transfer:${await b.transfer(TransferStatus.PENDING, ago(47 * HOUR))}`;
    // T5: giá trị cột đọc trên dòng 4 ngày (bị bắt ở cả ngưỡng cũ 3 ngày lẫn mới 2 ngày)
    T.slipVal = ago(4 * DAY);
    K.slipVal = `slip:${await b.slip({
      status: IssueSlipStatus.DRAFT,
      createdAt: T.slipVal,
      lines: [liveLine, liveLine],
    })}`;
    T.trVal = ago(4 * DAY);
    K.trVal = `transfer:${await b.transfer(TransferStatus.PENDING, T.trVal)}`;
    K.tr45 = `transfer:${await b.transfer(TransferStatus.PENDING, ago(45 * HOUR))}`;

    K.s2Live = `slip:${await b.slip({
      status: IssueSlipStatus.DRAFT,
      createdAt: ago(5 * DAY),
      lines: [liveLine],
    })}`;
    W.s2Dead = await d.cancelledSkuPi();
    K.s2Dead = `slip:${await b.slip({
      status: IssueSlipStatus.DRAFT,
      createdAt: ago(5 * DAY),
      lines: [{ orderId: W.s2Dead.orderIds[0], piId: W.s2Dead.piId }],
    })}`;
    W.s2Mix = await b.pi({ status: PRODUCING, stages: [A, A] });
    await b.setItem(W.s2Mix.itemIds[0], { cancelledAt: new Date() });
    K.s2Mix = `slip:${await b.slip({
      status: IssueSlipStatus.DRAFT,
      createdAt: ago(5 * DAY),
      lines: [
        { orderId: W.s2Mix.orderIds[0], piId: W.s2Mix.piId },
        { orderId: W.s2Mix.orderIds[1], piId: W.s2Mix.piId },
      ],
    })}`;

    // ---------- Mã lệnh (F6, T4) qua PI_STATUS_MISMATCH / CANCELLED_PI_UNBOUGHT_PURCHASE ----------
    const lp = w.code('DH3L');
    W.l1 = await b.pi({ status: PRODUCING, stages: [F, F] });
    await d.setLsx(W.l1.itemIds[0], `${lp}A`);
    await d.setLsx(W.l1.itemIds[1], `${lp}B`);
    K.l1 = `pi:${W.l1.piId}`;
    W.l2 = await b.pi({ status: CANCELLED });
    await b.setItem(W.l2.itemIds[0], { cancelledAt: new Date() });
    await d.setLsx(W.l2.itemIds[0], `${lp}C`);
    const [l2Item] = await b.purchase(W.l2.piId, [
      { status: PurchaseProposalStatus.NEW, buyQty: 3 },
    ]);
    K.l2 = `ppi:${l2Item}`;
    W.l3 = await b.pi({ status: PRODUCING, stages: [F, F] });
    await d.setLsx(W.l3.itemIds[0], `${lp}D`);
    await d.setLsx(W.l3.itemIds[1], `${lp}D `); // khác khoảng trắng (lsxCode unique)
    K.l3 = `pi:${W.l3.piId}`;
    W.l3n = await b.pi({ status: PRODUCING, stages: [F] }); // không dòng nào có LSX
    K.l3n = `pi:${W.l3n.piId}`;
    W.l4 = await b.pi({ status: PRODUCING, stages: [F, F, F] });
    await d.setLsx(W.l4.itemIds[0], `${lp}F`);
    await d.setLsx(W.l4.itemIds[1], `${lp}E`);
    await d.setLsx(W.l4.itemIds[2], `${lp}F `);
    K.l4 = `pi:${W.l4.piId}`;
    W.l5 = await b.pi({ status: PRODUCING, stages: [F, F] });
    await b.setItem(W.l5.itemIds[0], { cancelledAt: new Date() }); // dòng đã huỷ vẫn nằm trong mã lệnh
    await d.setLsx(W.l5.itemIds[0], `${lp}G`);
    await d.setLsx(W.l5.itemIds[1], `${lp}H`);
    K.l5 = `pi:${W.l5.piId}`;
    K.lp = lp;

    // ---------- T2: DRAFT_SLIP_DEAD_TARGET ----------
    W.t2a = await b.pi({ status: DONE, stages: [F] });
    K.t2PiOnly = `slip:${await b.slip({
      status: IssueSlipStatus.DRAFT,
      createdAt: new Date(),
      lines: [{ piId: W.t2a.piId }],
    })}`;
    W.t2b = await b.pi({ status: DONE, stages: [F] });
    K.t2OrderOnly = `slip:${await b.slip({
      status: IssueSlipStatus.DRAFT,
      createdAt: new Date(),
      lines: [{ orderId: W.t2b.orderIds[0] }],
    })}`;
    // nhãn lý do (T5) + ngày lập
    T.deadSlip = ago(3 * DAY);
    W.c1Cancelled = await b.pi({ status: CANCELLED });
    K.c1Cancelled = `slip:${await b.slip({
      status: IssueSlipStatus.DRAFT,
      createdAt: T.deadSlip,
      lines: [{ orderId: W.c1Cancelled.orderIds[0], piId: W.c1Cancelled.piId }],
    })}`;
    K.c1Done = `slip:${await b.slip({
      status: IssueSlipStatus.DRAFT,
      createdAt: T.deadSlip,
      lines: [{ piId: W.t2a.piId }],
    })}`;
    W.c1Fin = await b.pi({ status: PRODUCING, stages: [F, F] });
    K.c1Fin = `slip:${await b.slip({
      status: IssueSlipStatus.DRAFT,
      createdAt: T.deadSlip,
      lines: [{ orderId: W.c1Fin.orderIds[0], piId: W.c1Fin.piId }],
    })}`;
    K.c1SkuCancelled = `slip:${await b.slip({
      status: IssueSlipStatus.DRAFT,
      createdAt: T.deadSlip,
      lines: [{ orderId: W.s2Dead.orderIds[0], piId: W.s2Dead.piId }],
    })}`;

    // ---------- T3 / T5: JOB_FAILURE_UNRESOLVED ----------
    T.job = ago(2 * DAY);
    const jobTypes = [
      'PI_PRODUCTION_ORDER_FAILED',
      'NON_STEEL_PURCHASE_FAILED',
      'PRESOLVED_CUTTING_APPROVE_FAILED',
      'CUTTING_SOLVE_INTERRUPTED',
      'MORNING_PHOI_DIGEST_FAILED',
      'MORNING_BOSS_DIGEST_FAILED',
      'MORNING_SHORTAGE_DIGEST_FAILED',
    ];
    for (const type of jobTypes) {
      const gan =
        type === 'NON_STEEL_PURCHASE_FAILED' || type === 'PRESOLVED_CUTTING_APPROVE_FAILED';
      K[`job:${type}`] = `notif:${await b.notification({
        type,
        createdAt: T.job,
        recipients: [{ userId: w.admin }],
        ...(gan ? { entity: { type: 'PRODUCTION_INVOICE', id: W.live.piId } } : {}),
      })}`;
    }

    // ---------- T5 / T7: các phép kiểm khác ----------
    // A4 CUTTING_CALCULATING_STUCK
    T.cp40 = ago(40 * MIN);
    K.cp40 = `cp:${await b.cuttingProposal({
      status: CuttingProposalStatus.CALCULATING,
      requestedAt: T.cp40,
      productionInvoiceId: W.live.piId,
      requestedById: w.qlsx,
    })}`;
    K.cp10 = `cp:${await b.cuttingProposal({
      status: CuttingProposalStatus.CALCULATING,
      requestedAt: ago(10 * MIN),
      productionInvoiceId: W.live.piId,
      requestedById: w.qlsx,
    })}`;
    K.cp40NoUser = `cp:${await b.cuttingProposal({
      status: CuttingProposalStatus.CALCULATING,
      requestedAt: ago(40 * MIN),
      productionInvoiceId: W.live.piId,
    })}`;
    K.cp40ByOrder = `cp:${await b.cuttingProposal({
      status: CuttingProposalStatus.CALCULATING,
      requestedAt: ago(40 * MIN),
      productionOrderId: W.live.orderIds[0],
    })}`;

    // A5 STALE_WAITING_BOSS
    const bossPi = async (items: { requested?: Date; qlsx?: Date }[]) => {
      const pi = await b.pi({ stages: items.map(() => PENDING) });
      for (const [i, it] of items.entries()) {
        await b.setItem(pi.itemIds[i], {
          prodApprovalStatus: WAITING_BOSS,
          ...(it.requested ? { requestedAt: it.requested } : {}),
          ...(it.qlsx ? { qlsxAt: it.qlsx } : {}),
        });
      }
      return pi;
    };
    T.boss4 = ago(4 * DAY);
    T.boss5 = ago(5 * DAY);
    W.bossVal = await bossPi([
      { qlsx: T.boss4, requested: T.boss4 },
      { qlsx: T.boss5, requested: T.boss5 },
    ]);
    K.bossVal = `pi-wait-boss:${W.bossVal.piId}`;
    W.bossQlsxRecent = await bossPi([{ qlsx: ago(2 * DAY), requested: ago(5 * DAY) }]);
    K.bossQlsxRecent = `pi-wait-boss:${W.bossQlsxRecent.piId}`;
    T.bossReq = ago(4 * DAY);
    W.bossReqOnly = await bossPi([{ requested: T.bossReq }]);
    K.bossReqOnly = `pi-wait-boss:${W.bossReqOnly.piId}`;
    T.bossQlsxWins = ago(4 * DAY);
    W.bossQlsxWins = await bossPi([{ qlsx: T.bossQlsxWins, requested: ago(1 * DAY) }]);
    K.bossQlsxWins = `pi-wait-boss:${W.bossQlsxWins.piId}`;
    W.boss69 = await bossPi([{ qlsx: ago(69 * HOUR), requested: ago(69 * HOUR) }]);
    K.boss69 = `pi-wait-boss:${W.boss69.piId}`;
    W.boss76 = await bossPi([{ qlsx: ago(76 * HOUR), requested: ago(76 * HOUR) }]);
    K.boss76 = `pi-wait-boss:${W.boss76.piId}`;

    // A6 LEGACY_WAITING_QLSX
    T.legacy = ago(3 * DAY);
    W.legacy = await b.pi({ stages: [PENDING] });
    await b.setItem(W.legacy.itemIds[0], {
      prodApprovalStatus: ProdApprovalStatus.WAITING_QLSX,
      requestedAt: T.legacy,
    });
    K.legacy = `item-wait-qlsx:${W.legacy.itemIds[0]}`;

    // B1 QC_REVIEW_ANOMALY: số đạt âm khi CHƯA chấm xong + 1 lần chấm -> không bắt
    W.b1 = await b.pi();
    const negBatch = async (status: ProductionBatchStatus) => {
      const id = (
        await w.seedPieceBatch(W.b1, {
          pieceId: w.piecePhoi,
          stage: MfgStage.PHOI,
          qty: -1,
          status,
          withReport: false,
          reportAt: ago(1 * HOUR),
        })
      ).batchId;
      await p.qcReview.create({
        data: { productionBatchId: id, failedQty: 0, shortQty: 0, reviewedById: w.kcsA },
      });
      return `batch:${id}`;
    };
    K.b1Await = await negBatch(ProductionBatchStatus.AWAITING_QC);
    K.b1Open = await negBatch(ProductionBatchStatus.OPEN);
    K.b1Done = await negBatch(ProductionBatchStatus.QC_DONE);

    // C3 CANCELLED_PI_UNBOUGHT_PURCHASE: 4 nhãn trạng thái (QUOTING là ca mới)
    W.c3 = await b.pi({ status: CANCELLED });
    const PS = PurchaseProposalStatus;
    const c3 = await b.purchase(W.c3.piId, [
      { status: PS.NEW, buyQty: 3 },
      { status: PS.QUOTING, buyQty: 3 },
      { status: PS.SUBMITTED, buyQty: 3 },
      { status: PS.REJECTED, buyQty: 3 },
    ]);
    K.c3New = `ppi:${c3[0]}`;
    K.c3Quoting = `ppi:${c3[1]}`;
    K.c3Submitted = `ppi:${c3[2]}`;
    K.c3Rejected = `ppi:${c3[3]}`;

    // C4 PI_STATUS_MISMATCH: giá trị cột
    W.c4Done = await b.pi({ status: DONE, stages: [F, A] });
    K.c4Done = `pi:${W.c4Done.piId}`;
    W.c4Prod = await b.pi({ status: PRODUCING, stages: [F, F] });
    K.c4Prod = `pi:${W.c4Prod.piId}`;

    // C5 ACTIVE_SKU_NO_APPROVED_CUT (T5 bat_dau, T7 PAUSED / đã huỷ)
    const steelMat = await p.material.create({
      data: {
        code: w.code('DH3-SATCAY'),
        name: 'Sat cay DH3',
        unit: 'cay',
        materialGroupId: await b.steelGroupId(),
      },
    });
    w.ids.materials.push(steelMat.id);
    const steelSpec = await p.segmentSpec.create({
      data: { materialId: steelMat.id, cutLengthMm: 778 },
    });
    w.ids.specs.push(steelSpec.id);
    const steelRev = await w.makeBomRevision(3, [{ specId: steelSpec.id, steps: [] }]);
    T.start = ago(3 * DAY);
    W.c5Active = await b.pi({ bomRevisionId: steelRev });
    await p.productionOrder.update({
      where: { id: W.c5Active.orderIds[0] },
      data: { floorStartedAt: T.start },
    });
    K.c5Active = `order:${W.c5Active.orderIds[0]}`;
    W.c5Paused = await b.pi({ bomRevisionId: steelRev, stages: [PAUSED] });
    K.c5Paused = `order:${W.c5Paused.orderIds[0]}`;
    W.c5Cancelled = await b.pi({ bomRevisionId: steelRev });
    await b.setItem(W.c5Cancelled.itemIds[0], { cancelledAt: new Date() });
    K.c5Cancelled = `order:${W.c5Cancelled.orderIds[0]}`;

    // C6 ACTIVE_SKU_NO_WORKSHOP_OR_FG_WAREHOUSE (T7)
    W.c6Paused = await b.pi({
      workshopId: null,
      warehouseCode: w.code('DH3-TP'),
      stages: [PAUSED],
    });
    K.c6Paused = `order:${W.c6Paused.orderIds[0]}`;
    W.c6Cancelled = await b.pi({ workshopId: null, warehouseCode: w.code('DH3-TP') });
    await b.setItem(W.c6Cancelled.itemIds[0], { cancelledAt: new Date() });
    K.c6Cancelled = `order:${W.c6Cancelled.orderIds[0]}`;

    // T-2: dữ liệu sát ngưỡng (dưới ngưỡng < 7 giờ để lệch múi giờ làm vượt)
    K.job21 = `notif:${await b.notification({
      type: 'MORNING_BOSS_DIGEST_FAILED',
      createdAt: ago(21 * HOUR),
      recipients: [{ userId: w.admin }],
    })}`;
    K.job25 = `notif:${await b.notification({
      type: 'MORNING_BOSS_DIGEST_FAILED',
      createdAt: ago(25 * HOUR),
      recipients: [{ userId: w.admin }],
    })}`;
    W.t2k21 = await b.pi();
    await d.pieceBatch(W.t2k21, 21);
    K.t2k21 = piKey('HAN', W.t2k21.piId);
    W.t2k25 = await b.pi();
    await d.pieceBatch(W.t2k25, 25);
    K.t2k25 = piKey('HAN', W.t2k25.piId);
  }, 240_000);

  afterAll(async () => {
    const steps: Array<() => Promise<unknown>> = [
      async () => d && (await d.cleanup()),
      async () => b && (await b.cleanup()),
      async () => w && (await w.cleanup()),
      // P1World xoá người dùng bằng deleteMany = xoá mềm: xoá cứng đúng các tài khoản do bộ này tạo để không để rác trên DB test
      async () =>
        w &&
        h.prisma
          .$executeRaw`DELETE FROM "users" WHERE "id" = ANY(${w.ids.users}::text[]) AND "deletedAt" IS NOT NULL`,
      async () => b && (await b.cleanupGroup()),
    ];
    const errors: unknown[] = [];
    try {
      if (h && w) {
        for (const s of steps) {
          try {
            await s();
          } catch (e) {
            errors.push(e);
          }
        }
      }
    } finally {
      if (h) await h.close();
    }
    if (errors.length) throw errors[0];
  }, 120_000);

  // ---------------------------------------------------------------------------------------------
  // A3 - đợt chờ KCS (STALE_AWAITING_QC)
  // ---------------------------------------------------------------------------------------------

  describe('A3 STALE_AWAITING_QC', () => {
    let rows: Row[];
    let now: Date;
    beforeAll(async () => {
      now = new Date();
      rows = await run('STALE_AWAITING_QC', now);
    });

    it('Ca chung: dòng có entity_key + đủ cột to_sx, xuong, lenh, so_dot, cho_tu; khoá không trùng; ≤ ROW_LIMIT', () => {
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.length).toBeLessThanOrEqual(ROW_LIMIT);
      const need = ['entity_key', 'to_sx', 'xuong', 'lenh', 'so_dot', 'cho_tu'];
      const thieu = rows.filter((r) => need.some((k) => !(k in r))).map(entityKeyOf);
      expect(thieu.slice(0, 3)).toEqual([]);
      const keys = rows.map(entityKeyOf);
      expect(new Set(keys).size).toBe(keys.length);
      expect(rows.every((r) => typeof r.so_dot === 'number' && typeof r.cho_tu === 'string')).toBe(
        true,
      );
    });

    it('A3-1: lô Hàn ĐANG MỞ báo 25 giờ -> kcs:HAN:pi, Tổ Hàn, so_dot 1, lenh = mã PI, xuong = tên xưởng', () => {
      const r = rowOf(rows, 'a31');
      expect(r.to_sx).toBe('Hàn');
      expect(num(r.so_dot)).toBe(1);
      expect(r.lenh).toBe(W.a31.code);
      expect(r.xuong).toBe(w.ws.name);
    });

    it('A3-2: đợt cắt CUTTING báo 25 giờ -> kcs:PHOI:pi, Tổ Phôi', () => {
      expect(rowOf(rows, 'a32').to_sx).toBe('Phôi');
    });

    it('A3-3: PI có cắt CUTTING 25 giờ + nhóm công đoạn phụ chưa gom 25 giờ -> 1 dòng Phôi, so_dot 2', () => {
      const r = rowOf(rows, 'a33');
      expect(r.to_sx).toBe('Phôi');
      expect(num(r.so_dot)).toBe(2);
      expect(kcsRowsOfPi(rows, W.a33.piId)).toHaveLength(1);
    });

    it('A3-4a: nhóm pat chưa gom 25 giờ -> Tổ Phôi', () => {
      expect(rowOf(rows, 'a34a').to_sx).toBe('Phôi');
    });

    it('A3-4b: nhóm pat AWAITING_QC 25 giờ -> Tổ Phôi (không phải "Mảnh (Dập)")', () => {
      const r = rowOf(rows, 'a34b');
      expect(r.to_sx).toBe('Phôi');
      expect(String(r.to_sx)).not.toMatch(/Mảnh/);
    });

    it('A3-5a: tồn chung (kho Phôi gắn xưởng) chưa gom + AWAITING_QC 25 giờ -> kcs:PHOI:pool:<xưởng>, Lệnh "Tồn chung", Xưởng = tên xưởng, so_dot 2', () => {
      const r = rowOf(rows, 'a35pool');
      expect(r.to_sx).toBe('Phôi');
      expect(r.lenh).toBe('Tồn chung');
      expect(r.xuong).toBe(w.ws.name);
      expect(num(r.so_dot)).toBe(2);
    });

    it('A3-5b: tồn chung của kho không gắn xưởng -> kcs:PHOI:pool:none, Xưởng "-", so_dot ≥ 1', () => {
      const r = rowOf(rows, 'a35none');
      expect(r.xuong).toBe('-');
      expect(r.lenh).toBe('Tồn chung');
      expect(num(r.so_dot)).toBeGreaterThanOrEqual(1);
    });

    it('A3-6: SKU đã huỷ (lệnh SX CANCELLED), PI không còn SKU chạy, lô Hàn mở 25 giờ -> VẪN bắt', () => {
      expect(rowOf(rows, 'a36').to_sx).toBe('Hàn');
    });

    it('A3-7a: PI mọi SKU Tạm dừng, lô Hàn mở 25 giờ -> không dòng (đối chứng dương: A3-1)', () => {
      expectNotIn(rows, ['a37a']);
      expect(kcsRowsOfPi(rows, W.a37a.piId)).toEqual([]);
    });

    it('A3-7b: lô Hàn mở 23 giờ -> không dòng (đối chứng dương: A3-1)', () => {
      expectNotIn(rows, ['a37b']);
      expect(kcsRowsOfPi(rows, W.a37b.piId)).toEqual([]);
    });

    it('A3-7c: đợt đã chấm xong (lô QC_DONE, cắt / nhóm phụ / pat / chân nhôm QC_PASSED, 25 giờ) -> không dòng nào của PI', () => {
      expect(kcsRowsOfPi(rows, W.a37c.piId)).toEqual([]);
    });

    it('A3-7d: PI 2 SKU, nhóm phụ chưa gắn SKU 25 giờ (CHUA_GAN_SKU) -> không dòng; đối chứng PI 1 SKU cùng khuôn -> CÓ dòng Phôi', () => {
      expect(rowOf(rows, 'a37dc').to_sx).toBe('Phôi');
      expect(kcsRowsOfPi(rows, W.a37d.piId)).toEqual([]);
    });

    it('A3-8: lô Gỗ AWAITING_QC 25 giờ -> kcs:GO:pi, Tổ Gỗ, Xưởng = xưởng SKU; 23 giờ / QC_DONE -> không', () => {
      const r = rowOf(rows, 'a38');
      expect(r.to_sx).toBe('Gỗ');
      expect(r.xuong).toBe(w.ws.name);
      expectNotIn(rows, ['a38n', 'a38d']);
    });

    it('A3-8 (câu 5): lô Gỗ của lệnh mọi SKU Tạm dừng, hoặc SKU đã huỷ -> VẪN bắt (như số đỏ tab KCS Gỗ)', () => {
      expectIn(rows, ['a38p', 'a38c']);
    });

    it('A3-9: tổng so_dot dòng Phôi / Hàn / Sơn = số dòng listKcsPendingItems(staleBefore = now - 24 giờ) không bị chặn', async () => {
      if (rows.length >= ROW_LIMIT) {
        throw new Error('DB test ≥ 500 nhóm (chạm ROW_LIMIT), không so được tổng so_dot');
      }
      const items = (
        await listKcsPendingItems(h.prisma, { staleBefore: new Date(now.getTime() - 24 * HOUR) })
      ).filter((i) => !i.blockedReason);
      const sum = rows
        .filter((r) => ['Phôi', 'Hàn', 'Sơn'].includes(String(r.to_sx)))
        .reduce((s, r) => s + num(r.so_dot), 0);
      expect(sum).toBe(items.length);
    });

    it('A3-9: so_dot của từng PI thử (3 tổ) = số đợt của PI đó trong listKcsPendingItems', async () => {
      const items = (
        await listKcsPendingItems(h.prisma, { staleBefore: new Date(now.getTime() - 24 * HOUR) })
      ).filter((i) => !i.blockedReason);
      const count = (stage: string, piId: bigint) =>
        items.filter((i) => i.stage === stage && i.productionInvoiceId === piId).length;
      expect({
        han: num(rowOf(rows, 'a316han').so_dot),
        son: num(rowOf(rows, 'a316son').so_dot),
        phoi: num(rowOf(rows, 'a316phoi').so_dot),
        phoi33: num(rowOf(rows, 'a33').so_dot),
      }).toEqual({
        han: count('HAN', W.a316.piId),
        son: count('SON', W.a316.piId),
        phoi: count('PHOI', W.a316.piId),
        phoi33: count('PHOI', W.a33.piId),
      });
    });

    it('A3-10a: nhóm cắt 30 giờ + nhóm phụ 26 giờ -> cho_tu = giờ VN của mốc 30 giờ, dạng DD/MM/YYYY HH:mm', () => {
      const r = rowOf(rows, 'a310a');
      expect(String(r.cho_tu)).toMatch(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/);
      expect(r.cho_tu).toBe(vnDateTime(T.cut30));
    });

    it('A3-10b: lô Hàn mở có lần báo 30 giờ BỊ ĐẢO + lần báo 26 giờ còn hiệu lực (reportedAt lô 31 giờ) -> cho_tu = mốc 26 giờ', () => {
      expect(rowOf(rows, 'a310b').cho_tu).toBe(vnDateTime(T.live26));
    });

    it('A3-13: PI ở xưởng 1, xưởng 1 nhờ xưởng 2 sơn -> lô Sơn Xưởng = tên xưởng 2; lô Hàn Xưởng = tên xưởng 1', () => {
      expect(rowOf(rows, 'a313son').xuong).toBe(sx2.name);
      expect(rowOf(rows, 'a313han').xuong).toBe(sx1.name);
    });

    it('A3-16: PI có lô Hàn + lô Sơn + cắt quá 24 giờ -> 3 dòng kcs:HAN / SON / PHOI cùng PI, mỗi dòng so_dot 1', () => {
      const own = kcsRowsOfPi(rows, W.a316.piId);
      expect(own.map(entityKeyOf).sort()).toEqual(
        [need('a316han'), need('a316phoi'), need('a316son')].sort(),
      );
      expect(own.map((r) => num(r.so_dot))).toEqual([1, 1, 1]);
    });

    it('A3-12: biên 24 giờ - mốc chờ M, now = M + 24 giờ -> không bắt; now = M + 24 giờ + 1 phút -> bắt (so < chặt)', async () => {
      const onBoundary = await run('STALE_AWAITING_QC', new Date(T.m.getTime() + 24 * HOUR));
      expect(rowByKey(onBoundary, need('a312'))).toBeUndefined();
      const after = await run('STALE_AWAITING_QC', new Date(T.m.getTime() + 24 * HOUR + MIN));
      expect(rowOf(after, 'a312').to_sx).toBe('Hàn');
    });

    it('A3-14: thêm 1 đợt vào PI đã có dòng -> entity_key giữ nguyên, so_dot + 1 (không thành phát hiện "mới")', async () => {
      const before = rowOf(await run('STALE_AWAITING_QC'), 'a314');
      expect(num(before.so_dot)).toBe(1);
      await d.pieceBatch(W.a314, 26);
      const afterRows = await run('STALE_AWAITING_QC');
      const after = rowOf(afterRows, 'a314');
      expect(num(after.so_dot)).toBe(2);
      expect(kcsRowsOfPi(afterRows, W.a314.piId).map(entityKeyOf)).toEqual([need('a314')]);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // A1 / A2 / S2 - ngưỡng 2 ngày, mỗi phiếu một thẻ
  // ---------------------------------------------------------------------------------------------

  describe('A1 / A2 / S2 ngưỡng 2 ngày', () => {
    it('A1-1: phiếu XK DRAFT lập 49 giờ -> bắt; 47 giờ -> không', async () => {
      const rows = await run('STALE_DRAFT_SLIP');
      expectIn(rows, ['slip49']);
      expectNotIn(rows, ['slip47']);
    });

    it('A2-1: phiếu chuyển kho PENDING 49 giờ -> bắt; 47 giờ -> không', async () => {
      const rows = await run('STALE_PENDING_TRANSFER');
      expectIn(rows, ['tr49']);
      expectNotIn(rows, ['tr47']);
    });

    it('S2-1: phiếu DRAFT 5 ngày của SKU đã huỷ -> có ở DRAFT_SLIP_DEAD_TARGET, KHÔNG có ở STALE_DRAFT_SLIP', async () => {
      const dead = await run('DRAFT_SLIP_DEAD_TARGET');
      const stale = await run('STALE_DRAFT_SLIP');
      expectIn(dead, ['s2Dead']);
      expectNotIn(stale, ['s2Dead']);
    });

    it('S2-1 đối chứng: phiếu DRAFT 5 ngày của lệnh còn chạy -> có ở STALE_DRAFT_SLIP, không có ở DRAFT_SLIP_DEAD_TARGET', async () => {
      expectIn(await run('STALE_DRAFT_SLIP'), ['s2Live']);
      expectNotIn(await run('DRAFT_SLIP_DEAD_TARGET'), ['s2Live']);
    });

    it('S2-2 (câu 6): phiếu 5 ngày trộn dòng SKU huỷ + dòng SKU còn chạy -> chỉ ở thẻ DRAFT_SLIP_DEAD_TARGET', async () => {
      expectIn(await run('DRAFT_SLIP_DEAD_TARGET'), ['s2Mix']);
      expectNotIn(await run('STALE_DRAFT_SLIP'), ['s2Mix']);
    });

    it('S2-3: phiếu chết quá 2 ngày (PI huỷ / lệnh hoàn thành / mọi SKU Kết thúc) -> KHÔNG có ở STALE_DRAFT_SLIP', async () => {
      const dead = await run('DRAFT_SLIP_DEAD_TARGET');
      expectIn(dead, ['c1Cancelled', 'c1Done', 'c1Fin']);
      expectNotIn(await run('STALE_DRAFT_SLIP'), ['c1Cancelled', 'c1Done', 'c1Fin']);
    });

    it('S2-4 (toàn cục): tập khoá STALE_DRAFT_SLIP giao DRAFT_SLIP_DEAD_TARGET = rỗng', async () => {
      const stale = new Set((await run('STALE_DRAFT_SLIP')).map(entityKeyOf));
      const both = (await run('DRAFT_SLIP_DEAD_TARGET'))
        .map(entityKeyOf)
        .filter((k) => stale.has(k));
      expect(both).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // F6 / T4 - mã lệnh đúng luật app
  // ---------------------------------------------------------------------------------------------

  describe('Mã lệnh (cột Lệnh) đúng luật lenhDisplayCode', () => {
    const lenhOf = async (code: string, name: string, world: World): Promise<unknown> => {
      const r = rowOf(await run(code), name);
      expect(r.lenh).toBe(
        (await loadLenhDisplayCodes(h.prisma, [world.piId])).get(String(world.piId)),
      );
      return r.lenh;
    };

    it('L-1: dòng 1 LSX "A", dòng 2 LSX "B" -> "A + B"', async () => {
      expect(await lenhOf('PI_STATUS_MISMATCH', 'l1', W.l1)).toBe(`${K.lp}A + ${K.lp}B`);
    });

    it('L-2: PI đã huỷ, mọi dòng đã huỷ nhưng còn LSX -> cột Lệnh hiện LSX (không phải mã PI)', async () => {
      expect(await lenhOf('CANCELLED_PI_UNBOUGHT_PURCHASE', 'l2', W.l2)).toBe(`${K.lp}C`);
    });

    it('L-3: dòng "A" và "A " (khác khoảng trắng) -> "A" không lặp', async () => {
      expect(await lenhOf('PI_STATUS_MISMATCH', 'l3', W.l3)).toBe(`${K.lp}D`);
    });

    it('L-3: PI không dòng nào có LSX -> mã PI', async () => {
      expect(await lenhOf('PI_STATUS_MISMATCH', 'l3n', W.l3n)).toBe(W.l3n.code);
    });

    it('L-4: dòng "F", "E", "F " -> "F + E" (giữ lần xuất hiện đầu)', async () => {
      expect(await lenhOf('PI_STATUS_MISMATCH', 'l4', W.l4)).toBe(`${K.lp}F + ${K.lp}E`);
    });

    it('L-5: dòng 1 đã huỷ "G", dòng 2 "H" -> "G + H"', async () => {
      expect(await lenhOf('PI_STATUS_MISMATCH', 'l5', W.l5)).toBe(`${K.lp}G + ${K.lp}H`);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // F8 - so giờ không phụ thuộc múi giờ phiên DB
  // ---------------------------------------------------------------------------------------------

  describe('T-2 múi giờ phiên DB', () => {
    type Sessions = Record<string, Record<string, Row[]>>;
    let sessions: Sessions;
    const UTC = 'UTC';
    const VN = 'Asia/Ho_Chi_Minh';

    beforeAll(async () => {
      const at = new Date();
      sessions = await h.prisma.$transaction(
        async (tx) => {
          const db = tx as unknown as Pick<PrismaServiceType, '$queryRaw'>;
          const out: Sessions = {};
          for (const tz of [UTC, VN]) {
            await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${tz}'`);
            const cur = await tx.$queryRaw<
              { tz: string }[]
            >`SELECT current_setting('TimeZone') AS tz`;
            expect(cur[0].tz).toBe(tz);
            out[tz] = {};
            for (const c of DATA_HEALTH_CHECKS) out[tz][c.code] = await runCheck(db, c.code, at);
          }
          return out;
        },
        { timeout: 120_000, maxWait: 10_000 },
      );
    });

    const caught = (tz: string, code: string, name: string) =>
      sessions[tz][code].some((r) => entityKeyOf(r) === need(name));

    it('T-2a: lượt tính 10 phút không bị bắt, 40 phút bị bắt (so_phut ≈ 40) ở CẢ phiên UTC lẫn phiên giờ VN', () => {
      for (const tz of [UTC, VN]) {
        expect({ tz, cp10: caught(tz, 'CUTTING_CALCULATING_STUCK', 'cp10') }).toEqual({
          tz,
          cp10: false,
        });
        const row = sessions[tz].CUTTING_CALCULATING_STUCK.find(
          (r) => entityKeyOf(r) === need('cp40'),
        );
        expect({ tz, bat: row !== undefined }).toEqual({ tz, bat: true });
        const phut = num(row?.so_phut);
        expect({ tz, trongKhoang: phut >= 40 && phut <= 50, phut }).toMatchObject({
          tz,
          trongKhoang: true,
        });
      }
    });

    const PAIRS: Array<[string, string, boolean]> = [
      ['STALE_DRAFT_SLIP', 'slip45', false],
      ['STALE_DRAFT_SLIP', 'slip49', true],
      ['STALE_PENDING_TRANSFER', 'tr45', false],
      ['STALE_PENDING_TRANSFER', 'tr49', true],
      ['STALE_WAITING_BOSS', 'boss69', false],
      ['STALE_WAITING_BOSS', 'boss76', true],
      ['JOB_FAILURE_UNRESOLVED', 'job21', false],
      ['JOB_FAILURE_UNRESOLVED', 'job25', true],
    ];

    it('T-2b: phiếu XK / chuyển kho 45 và 49 giờ, chờ Sếp 69 và 76 giờ, tin lỗi 21 và 25 giờ: phiên giờ VN cho kết quả y như phiên UTC', () => {
      const lech = PAIRS.filter(
        ([code, name]) => caught(UTC, code, name) !== caught(VN, code, name),
      ).map(
        ([code, name]) =>
          `${code}/${name}: UTC ${caught(UTC, code, name)}, VN ${caught(VN, code, name)}`,
      );
      expect(lech).toEqual([]);
    });

    it('T-2e: đúng ngưỡng ở cả 2 phiên - phiếu 2 ngày (45 giờ không / 49 giờ bắt), chờ Sếp 3 ngày (69 / 76 giờ), tin lỗi 1 ngày (21 / 25 giờ)', () => {
      const got = [UTC, VN].flatMap((tz) =>
        PAIRS.map(([code, name]) => ({ tz, code, name, bat: caught(tz, code, name) })),
      );
      const expected = [UTC, VN].flatMap((tz) =>
        PAIRS.map(([code, name, bat]) => ({ tz, code, name, bat })),
      );
      expect(got).toEqual(expected);
    });

    it('T-2c: đợt chờ KCS 21 giờ không bắt, 25 giờ bắt - ở cả 2 phiên', () => {
      for (const tz of [UTC, VN]) {
        expect({ tz, k21: caught(tz, 'STALE_AWAITING_QC', 't2k21') }).toEqual({ tz, k21: false });
        expect({ tz, k25: caught(tz, 'STALE_AWAITING_QC', 't2k25') }).toEqual({ tz, k25: true });
      }
    });

    it('T-2d: MỌI phép kiểm trả kết quả y hệt nhau ở phiên UTC và phiên giờ VN (cùng tập khoá, cùng giá trị cột)', () => {
      const json = (rows: Row[]): Map<string, string> =>
        new Map(
          rows.map((r) => [
            entityKeyOf(r),
            JSON.stringify(r, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)),
          ]),
        );
      const lech: string[] = [];
      for (const c of DATA_HEALTH_CHECKS) {
        const a = json(sessions[UTC][c.code]);
        const v = json(sessions[VN][c.code]);
        const onlyUtc = [...a.keys()].filter((k) => !v.has(k));
        const onlyVn = [...v.keys()].filter((k) => !a.has(k));
        const khac = [...a.keys()].filter((k) => v.has(k) && v.get(k) !== a.get(k));
        if (onlyUtc.length || onlyVn.length || khac.length) {
          lech.push(
            `${c.code}: chỉ UTC ${onlyUtc.length}, chỉ VN ${onlyVn.length}, khác giá trị ${khac.length} (vd ${[...onlyUtc, ...onlyVn, ...khac][0]})`,
          );
        }
      }
      expect(lech).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // T2, T3, T5, T7, T8 - ca bổ sung cho phép kiểm đợt 1 (code đã đúng: xanh ngay là bình thường)
  // ---------------------------------------------------------------------------------------------

  describe('T2 DRAFT_SLIP_DEAD_TARGET: dòng phiếu chỉ gắn lệnh / chỉ gắn lệnh SX', () => {
    it('dòng chỉ gắn PI (phụ kiện, không lệnh SX), PI DONE -> bắt "Lệnh đã hoàn thành"', async () => {
      expect(rowOf(await run('DRAFT_SLIP_DEAD_TARGET'), 't2PiOnly').ly_do).toBe(
        'Lệnh đã hoàn thành',
      );
    });
    it('dòng chỉ gắn lệnh SX (không PI), lệnh của PI DONE -> bắt "Lệnh đã hoàn thành"', async () => {
      expect(rowOf(await run('DRAFT_SLIP_DEAD_TARGET'), 't2OrderOnly').ly_do).toBe(
        'Lệnh đã hoàn thành',
      );
    });
  });

  describe('T3 JOB_FAILURE_UNRESOLVED: đủ 7 loại tin', () => {
    it('mỗi loại 1 tin 2 ngày chưa xử lý (2 loại gắn PI còn chạy) -> bắt cả 7, cột loai đúng nhãn', async () => {
      const rows = await run('JOB_FAILURE_UNRESOLVED');
      const nhan: Record<string, string> = {
        PI_PRODUCTION_ORDER_FAILED: 'Tạo lệnh sản xuất lỗi',
        NON_STEEL_PURCHASE_FAILED: 'Tạo dòng mua ngoài sắt lỗi',
        PRESOLVED_CUTTING_APPROVE_FAILED: 'Duyệt phương án cắt tính sẵn lỗi',
        CUTTING_SOLVE_INTERRUPTED: 'Tính cắt bị gián đoạn',
        MORNING_PHOI_DIGEST_FAILED: 'Tin sáng tổ Phôi không gửi được',
        MORNING_BOSS_DIGEST_FAILED: 'Tin sáng Giám đốc không gửi được',
        MORNING_SHORTAGE_DIGEST_FAILED: 'Tin sáng vật tư sắp thiếu không gửi được',
      };
      const got: Record<string, unknown> = {};
      for (const type of Object.keys(nhan)) got[type] = rowOf(rows, `job:${type}`).loai;
      expect(got).toEqual(nhan);
    });
  });

  describe('T5 giá trị cột (ngày / số ngày / số phút / nhãn)', () => {
    it('A1 STALE_DRAFT_SLIP: ngay_lap, so_ngay, so_dong', async () => {
      const rows = await run('STALE_DRAFT_SLIP');
      const now = await dbNow(h.prisma);
      const r = rowOf(rows, 'slipVal');
      expect(r.ngay_lap).toBe(vnDate(T.slipVal));
      expect(num(r.so_ngay)).toBe(vnDayNumber(now) - vnDayNumber(T.slipVal));
      expect(num(r.so_dong)).toBe(2);
    });

    it('A2 STALE_PENDING_TRANSFER: ngay_lap, so_ngay, tên kho gửi / nhận', async () => {
      const rows = await run('STALE_PENDING_TRANSFER');
      const now = await dbNow(h.prisma);
      const r = rowOf(rows, 'trVal');
      expect(r.ngay_lap).toBe(vnDate(T.trVal));
      expect(num(r.so_ngay)).toBe(vnDayNumber(now) - vnDayNumber(T.trVal));
      expect([r.kho_gui, r.kho_nhan]).toEqual(['Kho Phoi A', 'Kho Han A']);
    });

    it('A4 CUTTING_CALCULATING_STUCK: bat_dau_tinh, so_phut, loai_luot "Của lệnh" (gắn PI và gắn lệnh SX), nguoi_tinh', async () => {
      const before = await dbNow(h.prisma);
      const rows = await run('CUTTING_CALCULATING_STUCK');
      const after = await dbNow(h.prisma);
      const r = rowOf(rows, 'cp40');
      expect(r.bat_dau_tinh).toBe(vnDateTime(T.cp40));
      expect(r.loai_luot).toBe('Của lệnh');
      expect(r.nguoi_tinh).toBe('qlsx P1'); // họ + tên của người bấm tính (lastName = tag, firstName = "P1")
      expect(r.lenh).toBe(W.live.code);
      const phut = num(r.so_phut);
      expect(phut).toBeGreaterThanOrEqual(Math.floor((before.getTime() - T.cp40.getTime()) / MIN));
      expect(phut).toBeLessThanOrEqual(Math.floor((after.getTime() - T.cp40.getTime()) / MIN));
      expect(rowOf(rows, 'cp40NoUser').nguoi_tinh).toBe('-');
      const byOrder = rowOf(rows, 'cp40ByOrder');
      expect([byOrder.loai_luot, byOrder.lenh]).toEqual(['Của lệnh', W.live.code]);
    });

    it('A5 STALE_WAITING_BOSS: so_sku, gui_tu (mốc sớm nhất), so_ngay', async () => {
      const rows = await run('STALE_WAITING_BOSS');
      const now = await dbNow(h.prisma);
      const r = rowOf(rows, 'bossVal');
      expect(num(r.so_sku)).toBe(2);
      expect(r.gui_tu).toBe(vnDate(T.boss5));
      expect(num(r.so_ngay)).toBe(vnDayNumber(now) - vnDayNumber(T.boss5));
    });

    it('A6 LEGACY_WAITING_QLSX: lenh, sku, gui_tu', async () => {
      const r = rowOf(await run('LEGACY_WAITING_QLSX'), 'legacy');
      expect([r.lenh, r.sku, r.gui_tu]).toEqual([W.legacy.code, sku, vnDate(T.legacy)]);
    });

    it('C1 DRAFT_SLIP_DEAD_TARGET: 4 nhãn lý do + ngay_lap', async () => {
      const rows = await run('DRAFT_SLIP_DEAD_TARGET');
      expect({
        huy: rowOf(rows, 'c1SkuCancelled').ly_do,
        pi_huy: rowOf(rows, 'c1Cancelled').ly_do,
        xong: rowOf(rows, 'c1Done').ly_do,
        ketThuc: rowOf(rows, 'c1Fin').ly_do,
      }).toEqual({
        huy: 'SKU đã huỷ',
        pi_huy: 'Lệnh đã huỷ',
        xong: 'Lệnh đã hoàn thành',
        ketThuc: 'Mọi SKU của lệnh đã Kết thúc',
      });
      expect(rowOf(rows, 'c1Cancelled').ngay_lap).toBe(vnDate(T.deadSlip));
    });

    it('C3 CANCELLED_PI_UNBOUGHT_PURCHASE: 4 nhãn trạng thái dòng mua (kể cả QUOTING)', async () => {
      const rows = await run('CANCELLED_PI_UNBOUGHT_PURCHASE');
      expect({
        moi: rowOf(rows, 'c3New').trang_thai,
        bao: rowOf(rows, 'c3Quoting').trang_thai,
        gui: rowOf(rows, 'c3Submitted').trang_thai,
        tuChoi: rowOf(rows, 'c3Rejected').trang_thai,
      }).toEqual({
        moi: 'Mới tạo',
        bao: 'Đang báo giá',
        gui: 'Đã gửi duyệt',
        tuChoi: 'Bị từ chối',
      });
    });

    it('C4 PI_STATUS_MISMATCH: trang_thai_lenh + 2 số đếm', async () => {
      const rows = await run('PI_STATUS_MISMATCH');
      const done = rowOf(rows, 'c4Done');
      const prod = rowOf(rows, 'c4Prod');
      expect([done.trang_thai_lenh, num(done.sku_da_ket_thuc), num(done.tong_sku)]).toEqual([
        'Hoàn thành',
        1,
        2,
      ]);
      expect([prod.trang_thai_lenh, num(prod.sku_da_ket_thuc), num(prod.tong_sku)]).toEqual([
        'Đang sản xuất',
        2,
        2,
      ]);
    });

    it('C5 ACTIVE_SKU_NO_APPROVED_CUT: bat_dau theo floorStartedAt (ngày VN)', async () => {
      expect(rowOf(await run('ACTIVE_SKU_NO_APPROVED_CUT'), 'c5Active').bat_dau).toBe(
        vnDate(T.start),
      );
    });

    it('C7 JOB_FAILURE_UNRESOLVED: luc_loi, so_ngay (số ngày lịch VN), tin', async () => {
      const rows = await run('JOB_FAILURE_UNRESOLVED');
      const now = await dbNow(h.prisma);
      const r = rowOf(rows, 'job:PI_PRODUCTION_ORDER_FAILED');
      expect(r.luc_loi).toBe(vnDateTime(T.job));
      expect(num(r.so_ngay)).toBe(vnDayNumber(now) - vnDayNumber(T.job));
      expect(r.tin).toBe('DH1 PI_PRODUCTION_ORDER_FAILED');
    });
  });

  describe('T7 nhánh còn thiếu', () => {
    it('C5: SKU PAUSED -> bắt; SKU đã huỷ -> không', async () => {
      const rows = await run('ACTIVE_SKU_NO_APPROVED_CUT');
      expectIn(rows, ['c5Active', 'c5Paused']);
      expectNotIn(rows, ['c5Cancelled']);
    });

    it('C6: SKU PAUSED thiếu xưởng / kho TP -> bắt; SKU đã huỷ -> không', async () => {
      const rows = await run('ACTIVE_SKU_NO_WORKSHOP_OR_FG_WAREHOUSE');
      expectIn(rows, ['c6Paused']);
      expectNotIn(rows, ['c6Cancelled']);
    });

    it('C3: dòng mua QUOTING của lệnh đã huỷ -> bắt', async () => {
      expectIn(await run('CANCELLED_PI_UNBOUGHT_PURCHASE'), ['c3Quoting']);
    });

    it('B1: lô AWAITING_QC / OPEN số đạt âm với 1 lần chấm -> không bắt (đối chứng: QC_DONE số đạt âm -> bắt)', async () => {
      const rows = await run('QC_REVIEW_ANOMALY');
      expectIn(rows, ['b1Done']);
      expectNotIn(rows, ['b1Await', 'b1Open']);
    });

    it('A5: qlsxAt 2 ngày / requestedAt 5 ngày -> không bắt; chỉ có requestedAt 4 ngày -> bắt; qlsxAt 4 ngày / requestedAt 1 ngày -> bắt, gui_tu theo qlsxAt', async () => {
      const rows = await run('STALE_WAITING_BOSS');
      expectNotIn(rows, ['bossQlsxRecent']);
      expectIn(rows, ['bossReqOnly', 'bossQlsxWins']);
      expect(rowOf(rows, 'bossReqOnly').gui_tu).toBe(vnDate(T.bossReq));
      expect(rowOf(rows, 'bossQlsxWins').gui_tu).toBe(vnDate(T.bossQlsxWins));
    });
  });
});
