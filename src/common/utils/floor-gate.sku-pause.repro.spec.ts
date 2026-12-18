import { ConflictException } from '@nestjs/common';
import { ProductionOrderFloorStage, ProductionOrderStatus } from '../../generated/prisma/client';
import type { PrismaTx } from '../../prisma/prisma.service';
import {
  assertItemPiHasActiveFloor,
  assertItemPiHasActiveFloorLocked,
  assertOrderPiHasActiveFloor,
} from './floor-gate.util';

/**
 * Test tái hiện lỗi 18/12/2026 (B-P10-L4): lệnh gộp 2 SKU, tạm dừng 1 SKU mà việc ghi cho SKU đó vẫn lọt vì cổng chỉ
 * kiểm "PI còn ít nhất 1 SKU ACTIVE". Contract: .claude/bao-cao/sua-loi-vua-1812/thiet-ke.md (L2-1, L2-4, L2-6).
 *
 * Mock đủ rộng để dev đổi cách đọc (item kèm order, hoặc order kèm item, findFirst / findUnique, hoặc $queryRaw ở bản khoá)
 * không làm test gãy vô lý: mọi đường đọc trả cùng một dữ liệu nhất quán.
 */

const { ACTIVE, PAUSED, PENDING, FINISHED } = ProductionOrderFloorStage;

// Id cố tình lạ để kiểm "câu lỗi không lộ id".
const PI_ID = 6161n;
const X = { itemId: 4242n, orderId: 5151n, lsx: 'MY-313', sku: 'GHE-X' };
const Y = { itemId: 4343n, orderId: 5252n, lsx: 'MY-314', sku: 'GHE-Y' };

type Sku = typeof X;
interface Where {
  id?: bigint;
  productionInvoiceItemId?: bigint;
  floorStage?: string;
  productionInvoiceItem?: { productionInvoiceId?: bigint };
}
interface Args {
  where?: Where;
}

function buildTx(stageX: ProductionOrderFloorStage, rawStageX: ProductionOrderFloorStage = stageX) {
  const stageOf = (s: Sku) => (s === X ? stageX : ACTIVE);
  const itemRow = (s: Sku) => ({
    id: s.itemId,
    productionInvoiceId: PI_ID,
    cancelledAt: null,
    lsxCode: s.lsx,
    mfgProduct: { factoryCode: s.sku, code: s.sku, name: s.sku },
    productionOrder: {
      id: s.orderId,
      floorStage: stageOf(s),
      status: ProductionOrderStatus.RELEASED,
    },
  });
  const orderRow = (s: Sku) => ({
    id: s.orderId,
    productionInvoiceItemId: s.itemId,
    floorStage: stageOf(s),
    status: ProductionOrderStatus.RELEASED,
    productionInvoiceItem: itemRow(s),
  });
  const skuByItem = (w?: Where) => (w?.id === Y.itemId ? Y : X);
  const skuByOrder = (w?: Where) =>
    w?.id === Y.orderId || w?.productionInvoiceItemId === Y.itemId ? Y : X;

  const tx = {
    productionInvoiceItem: {
      findUniqueOrThrow: jest.fn((a: Args) => Promise.resolve(itemRow(skuByItem(a.where)))),
      findUnique: jest.fn((a: Args) => Promise.resolve(itemRow(skuByItem(a.where)))),
      findFirst: jest.fn((a: Args) => Promise.resolve(itemRow(skuByItem(a.where)))),
    },
    productionOrder: {
      // Truy vấn cấp PI ("có SKU nào ACTIVE") -> Y đang chạy; truy vấn theo id / item -> đúng dòng lệnh đó.
      findFirst: jest.fn((a: Args) =>
        Promise.resolve(
          a.where?.floorStage === ACTIVE ? { id: Y.orderId } : orderRow(skuByOrder(a.where)),
        ),
      ),
      findUnique: jest.fn((a: Args) => Promise.resolve(orderRow(skuByOrder(a.where)))),
      findUniqueOrThrow: jest.fn((a: Args) => Promise.resolve(orderRow(skuByOrder(a.where)))),
      findMany: jest.fn(() => Promise.resolve([orderRow(X), orderRow(Y)])),
    },
    // Bản khoá: đọc các dòng lệnh của PI sau khi khoá (FOR UPDATE).
    $queryRaw: jest.fn(() =>
      Promise.resolve(
        [X, Y].map((s) => ({
          id: s.orderId,
          productionInvoiceItemId: s.itemId,
          floorStage: s === X ? rawStageX : ACTIVE,
          status: ProductionOrderStatus.RELEASED,
          lsxCode: s.lsx,
          factoryCode: s.sku,
          code: s.sku,
        })),
      ),
    ),
  };
  return tx as unknown as PrismaTx;
}

const label = 'báo sản lượng';

/** Bắt lỗi, trả ConflictException (hoặc làm test đỏ nếu hàm không throw). */
async function conflictOf(run: () => Promise<void>): Promise<string> {
  let caught: unknown;
  try {
    await run();
  } catch (e) {
    caught = e;
  }
  if (caught === undefined) {
    throw new Error(
      'Cổng không chặn: hàm chạy xong không ném ConflictException cho SKU không chạy',
    );
  }
  expect(caught).toBeInstanceOf(ConflictException);
  const message = (caught as ConflictException).message;
  for (const id of [PI_ID, X.itemId, X.orderId]) expect(message).not.toContain(id.toString());
  expect(message).toContain(X.sku);
  expect(message).toContain(X.lsx);
  return message;
}

describe('floor-gate - tạm dừng 1 SKU của lệnh gộp (lỗi 2, L2-1 / L2-4 / L2-6)', () => {
  const entryPoints: [string, (tx: PrismaTx, s: Sku) => Promise<void>][] = [
    ['assertItemPiHasActiveFloor', (tx, s) => assertItemPiHasActiveFloor(tx, s.itemId, label)],
    ['assertOrderPiHasActiveFloor', (tx, s) => assertOrderPiHasActiveFloor(tx, s.orderId, label)],
    [
      'assertItemPiHasActiveFloorLocked',
      (tx, s) => assertItemPiHasActiveFloorLocked(tx, s.itemId, label),
    ],
  ];

  describe.each(entryPoints)('%s', (_name, gate) => {
    it('L2-1: SKU X PAUSED, SKU Y ACTIVE -> 409 câu "đang tạm dừng" kèm SKU + số LSX, không lộ id', async () => {
      const tx = buildTx(PAUSED);
      const message = await conflictOf(() => gate(tx, X));
      expect(message).toContain('đang tạm dừng');
    });

    it('L2-1: cùng lệnh, SKU Y đang chạy -> qua', async () => {
      const tx = buildTx(PAUSED);
      await expect(gate(tx, Y)).resolves.toBeUndefined();
    });

    it('L2-4: SKU X PENDING (chưa Bắt đầu) trong lệnh có Y ACTIVE -> 409 câu "chưa được QLSX bấm"', async () => {
      const tx = buildTx(PENDING);
      const message = await conflictOf(() => gate(tx, X));
      expect(message).toContain('chưa được QLSX bấm');
    });

    it('L2-4: SKU X FINISHED (đã Kết thúc) trong lệnh có Y ACTIVE -> 409 câu "Kết thúc"', async () => {
      const tx = buildTx(FINISHED);
      const message = await conflictOf(() => gate(tx, X));
      expect(message).toContain('Kết thúc');
    });

    it('SKU X đang ACTIVE (không ai tạm dừng) -> qua như cũ', async () => {
      const tx = buildTx(ACTIVE);
      await expect(gate(tx, X)).resolves.toBeUndefined();
    });
  });

  it('L2-6: lần đọc thường thấy X ACTIVE nhưng câu khoá (FOR UPDATE) thấy X PAUSED -> bản Locked phải ném 409', async () => {
    const tx = buildTx(ACTIVE, PAUSED);
    await expect(assertItemPiHasActiveFloorLocked(tx, X.itemId, label)).rejects.toThrow(
      /đang tạm dừng/,
    );
  });

  it('L2-6: ngược lại, lần đọc thường thấy X PAUSED nhưng câu khoá thấy X ACTIVE (vừa Tiếp tục) -> qua', async () => {
    const tx = buildTx(PAUSED, ACTIVE);
    await expect(assertItemPiHasActiveFloorLocked(tx, X.itemId, label)).resolves.toBeUndefined();
  });

  it('L2-6: `skuGate: false` bỏ kiểm riêng SKU ở bản Locked (chỉ còn cổng cấp lệnh, Y vẫn ACTIVE)', async () => {
    const tx = buildTx(PAUSED);
    await expect(
      assertItemPiHasActiveFloorLocked(tx, X.itemId, label, { skuGate: false }),
    ).resolves.toBeUndefined();
  });
});
