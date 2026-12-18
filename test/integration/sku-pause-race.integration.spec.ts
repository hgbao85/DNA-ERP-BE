import { ConflictException } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ClsModule } from 'nestjs-cls';
import { Client } from 'pg';
import configuration from '../../src/config/configuration';
import { envValidationSchema } from '../../src/config/env.validation';
import {
  assertItemPiHasActiveFloorLocked,
  assertOrderSkuRunning,
  assertOrderSkuRunningLocked,
  assertPiHasActiveFloorLocked,
} from '../../src/common/utils/floor-gate.util';
import {
  BomRevisionStatus,
  FloorReportKind,
  ProcessStep,
  ProductionOrderFloorStage,
  SteelIssueStatus,
} from '../../src/generated/prisma/client';
import { NotificationsService } from '../../src/modules/notifications/notifications.service';
import { StockLedgerService } from '../../src/modules/stock/stock-ledger.service';
import { StockReservationsService } from '../../src/modules/stock/stock-reservations.service';
import { SteelIssuesService } from '../../src/modules/steel-issues/steel-issues.service';
import { PrismaModule } from '../../src/prisma/prisma.module';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../src/prisma/prisma.service';
import { RealtimeService } from '../../src/realtime/realtime.service';
import { TEST_DATABASE_URL } from '../test-db.constants';

/**
 * L2-6 (18/12/2026): QLSX "Tạm dừng" 1 SKU đúng lúc xưởng đang báo cho SKU đó thì KHÔNG lọt lần ghi nào sau khi tạm dừng đã ghi
 * xong - bản Locked đọc `floorStage` SAU `FOR UPDATE` dòng production_orders. Postgres TEST THẬT.
 *
 * Dựng xen kẽ chắc chắn (không dựa may rủi): transaction giữ khoá mở thật, "pauseFloor" chạy song song và được thấy đang CHỜ
 * khoá (pg_stat_activity wait_event_type = 'Lock') trước khi giữ-khoá commit. Thứ tự sự kiện ghi vào mảng `events` rồi so.
 *
 * "Tạm dừng" ở đây là đúng câu UPDATE của ProductionOrdersService.pauseFloor (updateMany floorStage -> PAUSED, 1 câu đơn); không
 * dựng cả service vì kéo theo nhiều phụ thuộc (quyền, thông báo, realtime) không liên quan tới khoá.
 *
 * Dữ liệu tự dựng, hậu tố riêng, dọn ở afterAll.
 */
describe('Tạm dừng SKU đúng lúc xưởng báo (integration, real Postgres)', () => {
  let prisma: PrismaServiceType;
  let steel: SteelIssuesService;
  const sfx = Date.now();
  const TAG = `pauserace-${sfx}`;

  let workerId: string;
  let issuerId: string;
  let materialId: bigint;
  let mfgProductId: bigint;
  let bomRevisionId: bigint;
  let pieceId: bigint;
  let specId: bigint;
  let invoiceId: bigint;
  let itemX: bigint;
  let itemY: bigint;
  let orderX: bigint;
  let orderY: bigint;
  let issueId: bigint;

  const lsxX = `LSX-X-${sfx}`;
  const pausedMessage = `SKU PAUSERACE-${sfx} của lệnh ${lsxX} đang tạm dừng - QLSX bấm "Tiếp tục" rồi mới làm được.`;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [configuration],
          validationSchema: envValidationSchema,
        }),
        ClsModule.forRoot({ global: true }),
        PrismaModule,
      ],
      providers: [
        SteelIssuesService,
        { provide: StockLedgerService, useValue: {} },
        { provide: StockReservationsService, useValue: {} },
        {
          provide: NotificationsService,
          useValue: { emit: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: RealtimeService, useValue: { publishEntityChanged: jest.fn() } },
      ],
    }).compile();
    prisma = moduleRef.get(PRISMA_SERVICE);
    steel = moduleRef.get(SteelIssuesService);

    workerId = (
      await prisma.user.create({
        data: { username: `${TAG}-w`, password: 'x', firstName: 'Pause', lastName: 'W' },
      })
    ).id;
    issuerId = (
      await prisma.user.create({
        data: { username: `${TAG}-i`, password: 'x', firstName: 'Pause', lastName: 'I' },
      })
    ).id;
    materialId = (
      await prisma.material.create({
        data: { code: `PAUSERACE-SAT-${sfx}`, name: 'Sắt test tạm dừng', unit: 'cây' },
      })
    ).id;
    mfgProductId = (
      await prisma.mfgProduct.create({
        data: { factoryCode: `PAUSERACE-${sfx}`, name: 'SP tạm dừng' },
      })
    ).id;
    bomRevisionId = (
      await prisma.bomRevision.create({
        data: { mfgProductId, revNo: 1, status: BomRevisionStatus.DRAFT },
      })
    ).id;
    pieceId = (
      await prisma.piece.create({
        data: { mfgProductId, code: 'P1', groupNumber: 1, pieceNumber: 1, name: 'Mảnh test' },
      })
    ).id;
    // Số cần đủ lớn để các lần báo của test không vướng chặn "vượt số cần".
    await prisma.bomPiece.create({ data: { bomRevisionId, pieceId, qtyPerUnit: 1000 } });
    specId = (await prisma.segmentSpec.create({ data: { materialId, cutLengthMm: 1000 } })).id;
    await prisma.pieceBom.create({
      data: {
        bomRevisionId,
        mfgProductId,
        pieceId,
        segmentSpecId: specId,
        qtyPerPiece: 1,
        processSteps: [ProcessStep.CAT],
      },
    });
    invoiceId = (await prisma.productionInvoice.create({ data: { code: `PAUSERACE-PI-${sfx}` } }))
      .id;
    itemX = (
      await prisma.productionInvoiceItem.create({
        data: { productionInvoiceId: invoiceId, mfgProductId, quantity: 1, lsxCode: lsxX },
      })
    ).id;
    itemY = (
      await prisma.productionInvoiceItem.create({
        data: {
          productionInvoiceId: invoiceId,
          mfgProductId,
          quantity: 1,
          lsxCode: `LSX-Y-${sfx}`,
        },
      })
    ).id;
    const mkOrder = async (poNumber: string, productionInvoiceItemId: bigint) =>
      (
        await prisma.productionOrder.create({
          data: {
            poNumber,
            productionInvoiceItemId,
            mfgProductId,
            bomRevisionId,
            quantity: 1,
            floorStage: ProductionOrderFloorStage.ACTIVE,
          },
        })
      ).id;
    orderX = await mkOrder(`PAUSERACE-POX-${sfx}`, itemX);
    orderY = await mkOrder(`PAUSERACE-POY-${sfx}`, itemY);
    issueId = (
      await prisma.steelIssue.create({
        data: {
          productionInvoiceId: invoiceId,
          materialId,
          barLengthMm: 6000,
          barCount: 10,
          issuedById: issuerId,
          status: SteelIssueStatus.RECEIVED,
          receivedAt: new Date(),
          receivedById: workerId,
          receivedBarCount: 10,
        },
      })
    ).id;
  });

  /** Dọn: chỉ xoá khi đã có id (Prisma coi `{ id: undefined }` là không lọc -> xoá cả bảng DB test chung). */
  afterAll(async () => {
    if (!prisma) return;
    const has = <T>(v: T | undefined | null): v is T => v !== undefined && v !== null;
    if (has(invoiceId)) {
      await prisma.floorReportLine.deleteMany({
        where: { floorReport: { productionInvoiceId: invoiceId } },
      });
      await prisma.floorReport.deleteMany({ where: { productionInvoiceId: invoiceId } });
    }
    if (has(issueId)) {
      await prisma.cutPatternSegment.deleteMany({
        where: { cutBundle: { steelIssueId: issueId } },
      });
      await prisma.cutBundle.deleteMany({ where: { steelIssueId: issueId } });
      await prisma.steelIssue.deleteMany({ where: { id: issueId } });
    }
    const orderIds = [orderX, orderY].filter(has);
    if (orderIds.length > 0) {
      await prisma.productionOrder.deleteMany({ where: { id: { in: orderIds } } });
    }
    const itemIds = [itemX, itemY].filter(has);
    if (itemIds.length > 0) {
      await prisma.productionInvoiceItem.deleteMany({ where: { id: { in: itemIds } } });
    }
    if (has(invoiceId)) await prisma.productionInvoice.deleteMany({ where: { id: invoiceId } });
    if (has(bomRevisionId)) await prisma.pieceBom.deleteMany({ where: { bomRevisionId } });
    if (has(bomRevisionId)) await prisma.bomPiece.deleteMany({ where: { bomRevisionId } });
    if (has(pieceId)) await prisma.piece.deleteMany({ where: { id: pieceId } });
    if (has(materialId)) await prisma.segmentSpec.deleteMany({ where: { materialId } });
    if (has(bomRevisionId)) await prisma.bomRevision.deleteMany({ where: { id: bomRevisionId } });
    if (has(mfgProductId)) await prisma.mfgProduct.deleteMany({ where: { id: mfgProductId } });
    if (has(materialId)) await prisma.material.deleteMany({ where: { id: materialId } });
    const userIds = [workerId, issuerId].filter(has);
    if (userIds.length > 0) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  /** Mỗi ca bắt đầu với cả 2 SKU ACTIVE, chưa có lần ghi / đợt cắt nào. */
  beforeEach(async () => {
    await prisma.floorReportLine.deleteMany({
      where: { floorReport: { productionInvoiceId: invoiceId } },
    });
    await prisma.floorReport.deleteMany({ where: { productionInvoiceId: invoiceId } });
    await prisma.cutPatternSegment.deleteMany({ where: { cutBundle: { steelIssueId: issueId } } });
    await prisma.cutBundle.deleteMany({ where: { steelIssueId: issueId } });
    await prisma.productionOrder.updateMany({
      where: { id: { in: [orderX, orderY] } },
      data: { floorStage: ProductionOrderFloorStage.ACTIVE },
    });
  });

  // ---------- trợ giúp ----------

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** Đúng câu UPDATE của pauseFloor: 1 câu đơn nhắm 1 dòng lệnh. */
  const pauseFloor = (orderId: bigint) =>
    prisma.productionOrder.updateMany({
      where: { id: orderId, floorStage: { in: ['ACTIVE', 'PAUSED'] } },
      data: { floorStage: 'PAUSED' },
    });

  /** Có ít nhất 1 phiên của DB này đang chờ khoá (wait_event_type = 'Lock') trong `timeoutMs` không. */
  async function sawLockWaiter(timeoutMs = 5000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const rows = await prisma.$queryRaw<{ n: bigint }[]>`
        SELECT count(*)::bigint AS n FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock'`;
      if (rows[0] && rows[0].n >= 1n) return true;
      await sleep(25);
    }
    return false;
  }

  /** Lần ghi của xưởng gắn SKU X: 1 dòng floor_reports (reason = TAG để đếm). */
  const writeMarker = (tx: PrismaTx) =>
    tx.floorReport.create({
      data: {
        kind: FloorReportKind.CUT,
        reportedById: workerId,
        productionInvoiceId: invoiceId,
        reason: TAG,
      },
    });
  const countMarkers = () =>
    prisma.floorReport.count({ where: { productionInvoiceId: invoiceId, reason: TAG } });

  const stageOf = async (orderId: bigint) =>
    (await prisma.productionOrder.findUniqueOrThrow({ where: { id: orderId } })).floorStage;

  async function expectPausedConflict(p: Promise<unknown>) {
    const err = await p.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).message).toBe(pausedMessage);
  }

  // ---------- L2-6 ở mức hàm cổng ----------

  type Gate = (tx: PrismaTx, which: 'X' | 'Y') => Promise<void>;
  const gates: [string, Gate][] = [
    [
      'assertOrderSkuRunningLocked',
      (tx, w) => assertOrderSkuRunningLocked(tx, w === 'X' ? orderX : orderY),
    ],
    [
      'assertPiHasActiveFloorLocked({ skuOrderId })',
      (tx, w) =>
        assertPiHasActiveFloorLocked(tx, invoiceId, 'ghi thử', {
          skuOrderId: w === 'X' ? orderX : orderY,
        }),
    ],
    [
      'assertItemPiHasActiveFloorLocked',
      (tx, w) => assertItemPiHasActiveFloorLocked(tx, w === 'X' ? itemX : itemY, 'ghi thử'),
    ],
  ];

  it.each(gates)(
    'L2-6 %s: tạm dừng X phải chờ lần ghi đang giữ khoá; sau đó gọi lại -> 409, không ghi; Y vẫn qua',
    async (_name, gate) => {
      const events: string[] = [];
      let release!: () => void;
      const gateHeld = new Promise<void>((r) => (release = r));
      let holding!: () => void;
      const acquired = new Promise<void>((r) => (holding = r));

      // Việc 1: giữ khoá bằng bản Locked cho X, chờ, rồi ghi.
      const job1 = prisma.$transaction(
        async (tx) => {
          await gate(tx, 'X');
          events.push('job1-gate-ok');
          holding();
          await gateHeld;
          await writeMarker(tx);
          events.push('job1-write');
        },
        { timeout: 20000, maxWait: 20000 },
      );
      await acquired;

      // Việc 2: tạm dừng X - phải bị chặn cho tới khi việc 1 commit.
      const job2 = pauseFloor(orderX).then((r) => {
        events.push('pause-done');
        return r;
      });
      const waited = await sawLockWaiter();
      expect(waited).toBe(true);
      await sleep(150);
      expect(events).toEqual(['job1-gate-ok']); // pause chưa xong khi việc 1 còn giữ khoá
      expect(await stageOf(orderX)).toBe(ProductionOrderFloorStage.ACTIVE);

      release();
      await job1;
      await job2;
      expect(events).toEqual(['job1-gate-ok', 'job1-write', 'pause-done']);
      expect(await stageOf(orderX)).toBe(ProductionOrderFloorStage.PAUSED);
      expect(await countMarkers()).toBe(1);

      // Việc 3: sau khi tạm dừng đã ghi xong -> 409 câu "đang tạm dừng", không ghi thêm.
      await expectPausedConflict(
        prisma.$transaction(async (tx) => {
          await gate(tx, 'X');
          await writeMarker(tx);
        }),
      );
      expect(await countMarkers()).toBe(1);

      // Ca Y: SKU kia của lệnh gộp vẫn ACTIVE, qua cổng và ghi được.
      await prisma.$transaction(async (tx) => {
        await gate(tx, 'Y');
        await writeMarker(tx);
      });
      expect(await countMarkers()).toBe(2);
      expect(await stageOf(orderY)).toBe(ProductionOrderFloorStage.ACTIVE);
    },
    60000,
  );

  it('L2-6 Y qua cổng NGAY trong lúc X đang bị giữ khoá (khoá chỉ theo dòng SKU)', async () => {
    let release!: () => void;
    const gateHeld = new Promise<void>((r) => (release = r));
    let holding!: () => void;
    const acquired = new Promise<void>((r) => (holding = r));
    const job1 = prisma.$transaction(
      async (tx) => {
        await assertOrderSkuRunningLocked(tx, orderX);
        holding();
        await gateHeld;
      },
      { timeout: 20000, maxWait: 20000 },
    );
    await acquired;
    try {
      await prisma.$transaction(async (tx) => {
        await assertOrderSkuRunningLocked(tx, orderY);
        await writeMarker(tx);
      });
      expect(await countMarkers()).toBe(1); // xong khi việc 1 còn giữ X
    } finally {
      release();
      await job1;
    }
  }, 60000);

  // ---------- L2-6 đi qua recordCutBatch thật ----------

  /**
   * "Tạm dừng" ở kết nối pg riêng, CHƯA commit: bản đọc không khoá của recordCutBatch (ngoài transaction) vẫn thấy ACTIVE nên đi
   * tiếp tới bản Locked trong transaction ghi -> phải CHỜ khoá, rồi sau commit thấy PAUSED -> 409, không ghi đợt cắt.
   */
  it('L2-6 recordCutBatch: đọc sớm thấy ACTIVE nhưng Tạm dừng commit trước khi ghi -> 409, không tạo đợt / dòng báo; Y báo được', async () => {
    const u = new URL(TEST_DATABASE_URL);
    u.search = '';
    const client = new Client({ connectionString: u.toString() });
    await client.connect();
    let committed = false;
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE "production_orders" SET "floorStage" = 'PAUSED' WHERE "id" = ${orderX.toString()}`,
      );
      const pending = steel
        .recordCutBatch(
          issueId.toString(),
          {
            productionOrderId: orderX.toString(),
            segments: [{ segmentSpecId: specId.toString(), qty: 5 }],
          },
          workerId,
        )
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      const waited = await sawLockWaiter();
      await client.query('COMMIT');
      committed = true;
      const err = await pending;
      expect(waited).toBe(true);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).message).toBe(pausedMessage);
    } finally {
      if (!committed) await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    }
    expect(await prisma.cutBundle.count({ where: { steelIssueId: issueId } })).toBe(0);
    expect(await prisma.floorReport.count({ where: { productionInvoiceId: invoiceId } })).toBe(0);

    // Gọi lại sau khi đã tạm dừng xong: vẫn 409 (đường đọc sớm cũng chặn).
    await expectPausedConflict(
      steel.recordCutBatch(
        issueId.toString(),
        {
          productionOrderId: orderX.toString(),
          segments: [{ segmentSpecId: specId.toString(), qty: 5 }],
        },
        workerId,
      ),
    );
    expect(await prisma.cutBundle.count({ where: { steelIssueId: issueId } })).toBe(0);

    // Y vẫn báo cắt được.
    await steel.recordCutBatch(
      issueId.toString(),
      {
        productionOrderId: orderY.toString(),
        segments: [{ segmentSpecId: specId.toString(), qty: 5 }],
      },
      workerId,
    );
    const bundles = await prisma.cutBundle.findMany({ where: { steelIssueId: issueId } });
    expect(bundles).toHaveLength(1);
    expect(bundles[0].productionOrderId).toBe(orderY);
  }, 60000);

  // ---------- đối chứng: bản KHÔNG khoá có thể lọt ----------

  it('ĐỐI CHỨNG assertOrderSkuRunning (không khoá): Tạm dừng commit giữa lúc đọc và ghi -> lần ghi LỌT sau khi đã tạm dừng', async () => {
    const events: string[] = [];
    let release!: () => void;
    const gateHeld = new Promise<void>((r) => (release = r));
    let checked!: () => void;
    const acquired = new Promise<void>((r) => (checked = r));

    const job1 = prisma.$transaction(
      async (tx) => {
        await assertOrderSkuRunning(tx, orderX); // đọc ACTIVE, không giữ khoá
        events.push('job1-gate-ok');
        checked();
        await gateHeld;
        await writeMarker(tx);
        events.push('job1-write');
      },
      { timeout: 20000, maxWait: 20000 },
    );
    await acquired;

    // Không có khoá nào để chờ: tạm dừng xong ngay trong lúc việc 1 còn đang mở.
    await pauseFloor(orderX);
    events.push('pause-done');
    expect(await stageOf(orderX)).toBe(ProductionOrderFloorStage.PAUSED);

    release();
    await job1;
    // Lần ghi nằm SAU tạm dừng nhưng vẫn vào sổ -> đây chính là khe hở bản Locked bịt.
    expect(events).toEqual(['job1-gate-ok', 'pause-done', 'job1-write']);
    expect(await countMarkers()).toBe(1);
    expect(await stageOf(orderX)).toBe(ProductionOrderFloorStage.PAUSED);
  }, 60000);
});
