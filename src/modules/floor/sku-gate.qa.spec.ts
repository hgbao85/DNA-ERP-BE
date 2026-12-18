import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ProcessStep, ProductionOrderFloorStage } from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { AccessoryIssuesService } from '../accessory-issues/accessory-issues.service';
import { MaterialIssuesService } from '../material-issues/material-issues.service';
import { MaterialYieldIssuesService } from '../material-yield-issues/material-yield-issues.service';
import { PackagingIssuesService } from '../packaging-issues/packaging-issues.service';
import { GoBatchesService } from '../production-batches/go-batches.service';
import { OutsourceBatchesService } from '../production-batches/outsource-batches.service';
import { ProductionBatchesService } from '../production-batches/production-batches.service';
import { AssemblyRecordsService } from '../production-invoices/assembly/assembly-records.service';
import { ProductionInvoicesService } from '../production-invoices/production-invoices.service';
import { QcReviewsService } from '../qc-reviews/qc-reviews.service';
import { SteelIssuesService } from '../steel-issues/steel-issues.service';
import { WeavingIssuesService } from '../weaving-issues/weaving-issues.service';

/**
 * QA 18/12/2026 - cổng theo SKU (lỗi 2): kiểm HÀNH VI THẬT của từng chỗ gọi cổng, dùng cổng THẬT của floor-gate.util với
 * prisma giả. Lệnh gộp 2 SKU: X đang PAUSED, Y đang ACTIVE (nên cổng cấp lệnh luôn qua; chỉ cổng theo SKU quyết định).
 *
 * - Đường MIỄN (KCS chấm, gửi KCS phần đã báo, nhập đan, ký nhận phiếu đã xuất): thao tác phải đi QUA cổng. Mỗi ca dừng ở một
 *   lỗi nghiệp vụ nằm SAU cổng (400 / 404) - nếu ai gỡ `{ skuGate: false }` thì cổng thật ném 409 "đang tạm dừng" và ca đỏ.
 *   (Gỡ tạm trong bộ nhớ không làm được, nên lập luận bằng mock: cổng mặc định + X PAUSED = 409.)
 * - Đường CHẶN (báo sản lượng, xuất vật tư mới, xuất đan, chuyền kiểm, đóng gói, lắp ráp...): X PAUSED -> 409 câu "đang tạm dừng",
 *   không ghi gì, không đọc tiếp dữ liệu sau cổng.
 */

const { PAUSED, ACTIVE } = ProductionOrderFloorStage;
const PI_ID = 6161n;
const X = { itemId: 4242n, orderId: 5151n, lsx: 'MY-313', sku: 'GHE-X' };
const Y = { itemId: 4343n, orderId: 5252n, lsx: 'MY-314', sku: 'GHE-Y' };
type Sku = typeof X;

interface Where {
  id?: bigint;
  productionInvoiceItemId?: bigint;
  floorStage?: string;
}
interface Args {
  where?: Where;
}

/** prisma giả: dữ liệu lệnh gộp nhất quán qua mọi đường đọc; model khác trả null / [] / 0 (chưa dùng tới nếu cổng chặn). */
function fakePrisma() {
  const stageOf = (s: Sku) => (s === X ? PAUSED : ACTIVE);
  const itemRow = (s: Sku) => ({
    id: s.itemId,
    productionInvoiceId: PI_ID,
    cancelledAt: null,
    lsxCode: s.lsx,
    warehouseCode: 'thanh-pham',
    workshopId: 1n,
    workshop: { isOutsourced: true },
    mfgProduct: { factoryCode: s.sku },
    productionInvoice: { code: 'PI-TEST' },
    productionOrder: { id: s.orderId, floorStage: stageOf(s), status: 'RELEASED' },
  });
  const orderRow = (s: Sku) => ({
    id: s.orderId,
    productionInvoiceItemId: s.itemId,
    floorStage: stageOf(s),
    status: 'RELEASED',
    quantity: 10,
    bomRevisionId: 1n,
    mfgProductId: 1n,
    productionInvoiceItem: itemRow(s),
  });
  const skuByItem = (w?: Where) => (w?.id === Y.itemId ? Y : X);
  const skuByOrder = (w?: Where) =>
    w?.id === Y.orderId || w?.productionInvoiceItemId === Y.itemId ? Y : X;

  const known: Record<string, unknown> = {
    productionInvoiceItem: {
      findUniqueOrThrow: jest.fn((a: Args) => Promise.resolve(itemRow(skuByItem(a.where)))),
      findUnique: jest.fn((a: Args) => Promise.resolve(itemRow(skuByItem(a.where)))),
      findFirst: jest.fn((a: Args) => Promise.resolve(itemRow(skuByItem(a.where)))),
    },
    productionOrder: {
      findFirst: jest.fn((a: Args) =>
        Promise.resolve(
          a.where?.floorStage === ACTIVE ? { id: Y.orderId } : orderRow(skuByOrder(a.where)),
        ),
      ),
      findUnique: jest.fn((a: Args) => Promise.resolve(orderRow(skuByOrder(a.where)))),
      findUniqueOrThrow: jest.fn((a: Args) => Promise.resolve(orderRow(skuByOrder(a.where)))),
      findMany: jest.fn(() => Promise.resolve([orderRow(X), orderRow(Y)])),
    },
    $queryRaw: jest.fn(() =>
      Promise.resolve(
        [X, Y].map((s) => ({
          id: s.orderId,
          productionInvoiceItemId: s.itemId,
          floorStage: stageOf(s),
          status: 'RELEASED',
          lsxCode: s.lsx,
          factoryCode: s.sku,
          code: 'PI-TEST',
        })),
      ),
    ),
    $executeRaw: jest.fn().mockResolvedValue(0),
    $transaction: jest.fn(),
  };
  const model = (): Record<string, jest.Mock> =>
    new Proxy({} as Record<string, jest.Mock>, {
      get: (target, prop: string) => {
        if (!(prop in target)) {
          target[prop] = jest
            .fn()
            .mockResolvedValue(prop === 'findMany' ? [] : prop === 'count' ? 0 : null);
        }
        return target[prop];
      },
    });
  const models: Record<string, Record<string, jest.Mock>> = {};
  const prisma: Record<string, unknown> = new Proxy(known, {
    get: (target, prop: string) => {
      if (prop in target) return target[prop];
      return (models[prop] ??= model());
    },
  });
  (known.$transaction as jest.Mock).mockImplementation((cb: (tx: unknown) => unknown) =>
    Promise.resolve(cb(prisma)),
  );
  return prisma;
}

const orderId = X.orderId.toString();
const admin = { roles: ['ADMIN'], warehouseScope: null };

const stubs = () => new Proxy({}, { get: () => jest.fn().mockResolvedValue(undefined) }) as never;

/** Bắt lỗi thật của thao tác (nuốt luôn lỗi "thiếu mock" ở bước sau cổng của ca MIỄN). */
async function errorOf(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (e) {
    return e;
  }
  return undefined;
}

/** Ca CHẶN: đúng 409 "đang tạm dừng" của SKU X (có mã SKU + số LSX, không lộ id), và không ghi gì. */
function expectBlocked(err: unknown, prisma: Record<string, unknown>): void {
  expect(err).toBeInstanceOf(ConflictException);
  const message = (err as ConflictException).message;
  expect(message).toContain('đang tạm dừng');
  expect(message).toContain(X.sku);
  expect(message).toContain(X.lsx);
  for (const id of [PI_ID, X.itemId, X.orderId]) expect(message).not.toContain(id.toString());
  // Không ghi gì: không mở transaction ghi.
  expect(prisma.$transaction).not.toHaveBeenCalled();
}

describe('QA cổng theo SKU - ĐƯỜNG MIỄN: SKU X PAUSED, SKU Y ACTIVE -> thao tác vẫn qua cổng', () => {
  const passedGate = (err: unknown) => {
    // Qua cổng = KHÔNG phải câu "đang tạm dừng"; lỗi (nếu có) là lỗi sau cổng.
    expect(err instanceof ConflictException ? err.message : '').not.toContain('đang tạm dừng');
  };

  it('KCS chấm lô Hàn / Sơn (qc-reviews reviewProductionBatch) vẫn qua; dừng ở 400 số không đạt vượt số báo', async () => {
    const prisma = fakePrisma();
    const batches = {
      findOneRowOrThrow: jest.fn().mockResolvedValue({
        status: 'AWAITING_QC',
        productionOrderId: X.orderId,
        reportedQty: 1,
      }),
    };
    const service = new QcReviewsService(
      prisma as unknown as PrismaServiceType,
      stubs(),
      batches as never,
      stubs(),
      stubs(),
      stubs(),
      stubs(),
      stubs(),
      stubs(),
    );
    const err = await errorOf(() => service.reviewProductionBatch('1', { failedQty: 99 }, 'kcs-1'));
    passedGate(err);
    expect(err).toBeInstanceOf(BadRequestException);
  });

  it('KCS chấm đợt gửi KCS theo công đoạn (reviewPieceStep) vẫn qua; dừng ở 400 số không đạt vượt số gửi', async () => {
    const prisma = fakePrisma();
    const batches = {
      findOnePieceStepBundleRowOrThrow: jest
        .fn()
        .mockResolvedValue({ status: 'AWAITING_QC', productionOrderId: X.orderId, qty: 1 }),
    };
    const service = new QcReviewsService(
      prisma as unknown as PrismaServiceType,
      stubs(),
      batches as never,
      stubs(),
      stubs(),
      stubs(),
      stubs(),
      stubs(),
      stubs(),
    );
    const err = await errorOf(() => service.reviewPieceStep('1', { failedQty: 99 }, 'kcs-1'));
    passedGate(err);
    expect(err).toBeInstanceOf(BadRequestException);
  });

  it('gửi KCS phần đã báo (finishProductionBatch) vẫn qua; dừng ở 400 "không còn số nào để chấm"', async () => {
    const prisma = fakePrisma();
    (prisma.productionBatch as Record<string, jest.Mock>).findUnique.mockResolvedValue({
      id: 9n,
      status: 'OPEN',
      stage: 'HAN',
      productionOrderId: X.orderId,
      productionOrder: { productionInvoiceItemId: X.itemId },
      reportedQty: 0,
    });
    const service = new ProductionBatchesService(
      prisma as unknown as PrismaServiceType,
      stubs(),
      stubs(),
      stubs(),
      stubs(),
      stubs(),
    );
    const err = await errorOf(() => service.finishProductionBatch('9', 'u1', null, null));
    passedGate(err);
    expect(err).toBeInstanceOf(BadRequestException);
  });

  it('gửi KCS công đoạn pat (submitPieceStep) vẫn qua cả cổng ngoài lẫn cổng khoá trong transaction', async () => {
    const prisma = fakePrisma();
    const service = new ProductionBatchesService(
      prisma as unknown as PrismaServiceType,
      stubs(),
      stubs(),
      stubs(),
      stubs(),
      stubs(),
    );
    const err = await errorOf(() =>
      service.submitPieceStep(
        X.orderId.toString(),
        { pieceId: '1', step: ProcessStep.UON },
        'u1',
        null,
      ),
    );
    passedGate(err);
    // Đã vào transaction và qua cổng khoá (FOR UPDATE) - tức cổng ngoài cũng đã qua.
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(prisma.$queryRaw).toHaveBeenCalled();
  });

  it('nhập đan (weaving receive) của mảnh đã giao đan trước khi dừng vẫn qua; dừng ở 404 mảnh (sau cổng)', async () => {
    const prisma = fakePrisma();
    const service = new WeavingIssuesService(
      prisma as unknown as PrismaServiceType,
      stubs(),
      stubs(),
      stubs(),
      stubs(),
      stubs(),
      stubs(),
    );
    const err = await errorOf(() =>
      service.receive(
        X.orderId.toString(),
        { pieceId: '1', weavingPointId: '1', qty: 1 },
        'u1',
        null,
      ),
    );
    passedGate(err);
    expect(err).toBeInstanceOf(NotFoundException);
  });

  it('ký nhận phiếu xuất quy đổi vật tư đã xuất (material-yield-issues receive) vẫn qua; dừng ở 400 nhận vượt xuất', async () => {
    const prisma = fakePrisma();
    (prisma.materialYieldIssue as Record<string, jest.Mock>).findUnique.mockResolvedValue({
      status: 'ISSUED',
      issuedQty: { toNumber: () => 1 },
      productionOrder: { productionInvoiceItemId: X.itemId },
    });
    const service = new MaterialYieldIssuesService(
      prisma as unknown as PrismaServiceType,
      stubs(),
      stubs(),
      stubs(),
      stubs(),
      stubs(),
    );
    const err = await errorOf(() => service.receive('1', { receivedQty: 5 }, 'u1', null));
    passedGate(err);
    expect(err).toBeInstanceOf(BadRequestException);
  });

  it('ký nhận phiếu xuất vật tư đã xuất (material-issues receive) vẫn qua; dừng ở 400 nhận vượt xuất', async () => {
    const prisma = fakePrisma();
    (prisma.materialIssue as Record<string, jest.Mock>).findUnique.mockResolvedValue({
      status: 'ISSUED',
      stage: 'HAN',
      issuedQty: { toNumber: () => 1 },
      productionOrder: { productionInvoiceItemId: X.itemId },
    });
    const service = new MaterialIssuesService(
      prisma as unknown as PrismaServiceType,
      stubs(),
      stubs(),
      stubs(),
      stubs(),
    );
    const err = await errorOf(() => service.receive('1', { receivedQty: 5 }, 'u1', null));
    passedGate(err);
    expect(err).toBeInstanceOf(BadRequestException);
  });

  it('nhập khung Phú Tài (outsource-batches report) vẫn qua; dừng ở 400 mảnh không có trong định mức khung (sau cổng)', async () => {
    const prisma = fakePrisma();
    const service = new OutsourceBatchesService(
      prisma as unknown as PrismaServiceType,
      stubs(),
      stubs(),
      stubs(),
      stubs(),
      stubs(),
    );
    const err = await errorOf(() => service.report(orderId, { pieceId: '1', qty: 1 }, 'u1', admin));
    passedGate(err);
    expect(err).toBeInstanceOf(BadRequestException);
  });
});

describe('QA cổng theo SKU - ĐƯỜNG CHẶN: SKU X PAUSED, SKU Y ACTIVE -> 409 "đang tạm dừng", không ghi gì', () => {
  it('công đoạn chi tiết sau cắt (steel-issues recordStepBatch)', async () => {
    const prisma = fakePrisma();
    (prisma.productionInvoice as Record<string, jest.Mock>).findUnique.mockResolvedValue({
      id: PI_ID,
    });
    const service = new SteelIssuesService(
      prisma as unknown as PrismaServiceType,
      stubs(),
      stubs(),
      stubs(),
      stubs(),
    );
    const err = await errorOf(() =>
      service.recordStepBatch(
        PI_ID.toString(),
        {
          step: ProcessStep.UON,
          materialId: '1',
          productionOrderId: orderId,
          segments: [],
        },
        'u1',
      ),
    );
    expectBlocked(err, prisma);
  });

  it('mảnh gỗ (go-batches report)', async () => {
    const prisma = fakePrisma();
    const service = new GoBatchesService(
      prisma as unknown as PrismaServiceType,
      stubs(),
      stubs(),
      stubs(),
    );
    const err = await errorOf(() => service.report(orderId, { pieceId: '1', qty: 1 }, 'u1', admin));
    expectBlocked(err, prisma);
  });

  it('xuất phụ kiện (accessory-issues prepareIssue)', async () => {
    const prisma = fakePrisma();
    const service = new AccessoryIssuesService(
      prisma as unknown as PrismaServiceType,
      stubs(),
      stubs(),
      stubs(),
    );
    const err = await errorOf(() =>
      service.prepareIssue(orderId, { materialId: '1', issuedQty: 1 }, null),
    );
    expectBlocked(err, prisma);
  });

  it('xuất bao bì đóng gói (packaging-issues prepareIssue)', async () => {
    const prisma = fakePrisma();
    const service = new PackagingIssuesService(
      prisma as unknown as PrismaServiceType,
      stubs(),
      stubs(),
      stubs(),
      stubs(),
    );
    const err = await errorOf(() =>
      service.prepareIssue(orderId, { materialId: '1', issuedQty: 1 }, null),
    );
    expectBlocked(err, prisma);
  });

  it('xuất theo định mức quy đổi (material-yield-issues create / prepareIssue)', async () => {
    const prisma = fakePrisma();
    const service = new MaterialYieldIssuesService(
      prisma as unknown as PrismaServiceType,
      stubs(),
      stubs(),
      stubs(),
      stubs(),
      stubs(),
    );
    const err = await errorOf(() =>
      service.create(orderId, { materialId: '1', issuedQty: 1 }, 'u1', null),
    );
    expectBlocked(err, prisma);
  });

  it('xuất đan: phiếu mảnh (prepareWeavingPiece) và phiếu vật tư kèm (prepareWeavingMaterial)', async () => {
    for (const run of [
      (s: WeavingIssuesService) => s.prepareWeavingPiece(orderId, '1', 1n, 1, null),
      (s: WeavingIssuesService) => s.prepareWeavingMaterial(orderId, '1', '1', 1n, 1, null),
    ]) {
      const prisma = fakePrisma();
      const service = new WeavingIssuesService(
        prisma as unknown as PrismaServiceType,
        stubs(),
        stubs(),
        stubs(),
        stubs(),
        stubs(),
        stubs(),
      );
      expectBlocked(await errorOf(() => run(service)), prisma);
    }
  });

  describe('chuyền kiểm / đóng gói / lắp ráp theo SKU (assertItemSkuRunning thật)', () => {
    type Privates = Record<string, jest.Mock>;
    const item = {
      id: X.itemId,
      productionInvoiceId: PI_ID,
      warehouseCode: 'thanh-pham',
      mfgProduct: { factoryCode: X.sku, code: X.sku, name: X.sku },
    };
    const order = { id: X.orderId, bomRevisionId: 1n, quantity: 10 };

    function piService(prisma: Record<string, unknown>) {
      const service = new ProductionInvoicesService(
        prisma as unknown as PrismaServiceType,
        stubs(),
        stubs(),
        stubs(),
        stubs(),
        stubs(),
        stubs(),
        stubs(),
        stubs(),
        stubs(),
        stubs(),
        stubs(),
        stubs(),
        stubs(),
      );
      const priv = service as unknown as Privates;
      jest.spyOn(priv, 'findOneOrThrow').mockResolvedValue({ id: PI_ID });
      jest.spyOn(priv, 'findItemOrThrow').mockResolvedValue(item);
      jest.spyOn(priv, 'assertFgKeeper').mockResolvedValue(undefined);
      jest.spyOn(priv, 'findProductionOrderOrThrow').mockResolvedValue(order);
      return service;
    }

    it('ghi nhận chuyền kiểm nhập tay (recordTransferCheck)', async () => {
      const prisma = fakePrisma();
      const err = await errorOf(() =>
        piService(prisma).recordTransferCheck(
          PI_ID.toString(),
          X.itemId.toString(),
          { pieceId: '1', checkedQty: 1 },
          'u1',
          admin,
        ),
      );
      expectBlocked(err, prisma);
    });

    it('ghi nhận đóng gói (recordPackagingEntry)', async () => {
      const prisma = fakePrisma();
      const err = await errorOf(() =>
        piService(prisma).recordPackagingEntry({
          piId: PI_ID.toString(),
          itemId: X.itemId.toString(),
          boxesPacked: 1,
          actorUserId: 'u1',
        }),
      );
      expectBlocked(err, prisma);
    });

    it('báo lắp ráp (assembly-records record): gọi cổng SKU thật, không chỉ mock resolve', async () => {
      const prisma = fakePrisma();
      const service = new AssemblyRecordsService(prisma as unknown as PrismaServiceType);
      const priv = service as unknown as Privates;
      jest.spyOn(priv, 'findItemOrThrow').mockResolvedValue({
        ...item,
        productionOrder: order,
      });
      jest.spyOn(priv, 'assertKeeper').mockResolvedValue(undefined);
      // Có mảnh gỗ trong định mức: loadWoodRevisionIds đọc bomPiece.findMany.
      (prisma.bomPiece as Record<string, jest.Mock>).findMany.mockResolvedValue([
        { bomRevisionId: 1n, needsGo: true },
      ]);
      const err = await errorOf(() =>
        service.record(PI_ID.toString(), X.itemId.toString(), { setsAssembled: 1 }, 'u1', admin),
      );
      expectBlocked(err, prisma);
    });
  });
});
