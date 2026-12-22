import {
  CancelledGoodsKind,
  CancelledGoodsReceiveStatus,
  TransferStatus,
} from '../../src/generated/prisma/client';
import { Dh1Builder, DAY, ago } from './data-health-dot1.fixture';
import {
  Row,
  assertNotNearVnMidnight,
  entityKeyOf,
  rowByKey,
  runCheck,
  vnDate,
  vnDayNumber,
} from './data-health-vong3.fixture';
import { P1Harness, P1World, World, createHarness } from './p1-kcs.fixture';

/**
 * Test tích hợp góp ý review IT phía B (22/12/2026), G1-a, trên Postgres TEST thật: phép kiểm STALE_PENDING_TRANSFER đọc thêm
 * bảng cancelled_goods_transfers (phiếu chuyển hàng đã đóng gói / khung đã đan của SKU huỷ, chờ kho nhận quá 2 ngày).
 * Dữ liệu ghi bằng Prisma trong beforeAll (lùi mốc thời gian), tự dọn ở afterAll; chỉ kết luận trên khoá của dòng do test tạo.
 */
jest.setTimeout(240_000);

const PACKED = CancelledGoodsKind.PACKED;
const WOVEN = CancelledGoodsKind.WOVEN;
const RS = CancelledGoodsReceiveStatus;

const LOAI_THUONG = 'Chuyển kho';
const LOAI_PACKED = 'Hàng đã đóng gói (SKU huỷ)';
const LOAI_WOVEN = 'Khung đã đan (SKU huỷ)';

describe('Kiểm tra dữ liệu - góp ý 22/12 G1-a: STALE_PENDING_TRANSFER gồm phiếu chuyển hàng của SKU huỷ', () => {
  let h: P1Harness;
  let w: P1World;
  let b: Dh1Builder;
  let world: World;
  let cancelRequestId: bigint;
  const cgtIds: bigint[] = [];
  const tag = `DH12${Date.now()}`;
  /** tên ca -> entity_key mong đợi */
  const K: Record<string, string> = {};
  const T: Record<string, Date> = {};
  const SLIP: Record<string, string> = {};
  let rows: Row[];

  const need = (name: string): string => {
    const v = K[name];
    if (v === undefined) throw new Error(`Khoá của ca "${name}" chưa khai trong beforeAll`);
    return v;
  };
  const rowOf = (name: string): Row => {
    const r = rowByKey(rows, need(name));
    if (!r) throw new Error(`Không có dòng của ca "${name}" (khoá ${need(name)}) trong kết quả`);
    return r;
  };
  const has = (name: string): boolean => rowByKey(rows, need(name)) !== undefined;

  /** Ghi 1 dòng cancelled_goods_transfers; mã kho gửi = kho Phôi, kho nhận = kho Hàn của xưởng thử. */
  const cgt = async (
    name: string,
    o: {
      kind: CancelledGoodsKind;
      receiveStatus: CancelledGoodsReceiveStatus | null;
      createdAt: Date;
      withSlip?: boolean;
    },
  ): Promise<void> => {
    const slipCode = o.withSlip ? w.code(`DH12-CK-${name}`) : null;
    const row = await h.prisma.cancelledGoodsTransfer.create({
      data: {
        cancelRequestId,
        kind: o.kind,
        sourceItemId: world.itemIds[0],
        targetItemId: world.itemIds[0],
        qty: 1,
        createdById: w.admin,
        createdAt: o.createdAt,
        fromWarehouseCode: w.ws.phoiWhCode,
        toWarehouseCode: o.receiveStatus === null ? w.ws.phoiWhCode : w.ws.hanWhCode,
        receiveStatus: o.receiveStatus,
        slipCode,
        sentQty: o.kind === PACKED ? 1 : null,
      },
    });
    cgtIds.push(row.id);
    K[name] = `cgt:${row.id}`;
    if (slipCode) SLIP[name] = slipCode;
  };

  beforeAll(async () => {
    assertNotNearVnMidnight();
    h = await createHarness();
    w = new P1World(h, tag);
    await w.init();
    b = new Dh1Builder(h.prisma, w);
    world = await b.pi();
    const req = await h.prisma.productionOrderCancelRequest.create({
      data: {
        productionOrderId: world.orderIds[0],
        reason: 'Thử kiểm tra dữ liệu góp ý 22/12',
        requestedById: w.admin,
      },
    });
    cancelRequestId = req.id;

    T.packed3 = ago(3 * DAY);
    T.woven3 = ago(3 * DAY);
    T.tr3 = ago(3 * DAY);
    await cgt('packed3', {
      kind: PACKED,
      receiveStatus: RS.PENDING,
      createdAt: T.packed3,
      withSlip: true,
    });
    await cgt('packed1', {
      kind: PACKED,
      receiveStatus: RS.PENDING,
      createdAt: ago(1 * DAY),
      withSlip: true,
    });
    await cgt('received', {
      kind: PACKED,
      receiveStatus: RS.RECEIVED,
      createdAt: ago(3 * DAY),
      withSlip: true,
    });
    await cgt('cancelled', {
      kind: PACKED,
      receiveStatus: RS.CANCELLED,
      createdAt: ago(3 * DAY),
      withSlip: true,
    });
    await cgt('sameWh', { kind: PACKED, receiveStatus: null, createdAt: ago(3 * DAY) });
    await cgt('woven3', { kind: WOVEN, receiveStatus: RS.PENDING, createdAt: T.woven3 });
    K.tr3 = `transfer:${await b.transfer(TransferStatus.PENDING, T.tr3)}`;

    rows = await runCheck(h.prisma, 'STALE_PENDING_TRANSFER');
  }, 240_000);

  afterAll(async () => {
    const steps: Array<() => Promise<unknown>> = [
      async () =>
        cgtIds.length &&
        h.prisma.cancelledGoodsTransfer.deleteMany({ where: { id: { in: cgtIds } } }),
      async () =>
        cancelRequestId &&
        h.prisma.productionOrderCancelRequest.deleteMany({ where: { id: cancelRequestId } }),
      async () => b && (await b.cleanup()),
      async () => w && (await w.cleanup()),
      // P1World xoá người dùng bằng deleteMany = xoá mềm: xoá cứng đúng các tài khoản do bộ này tạo để không để rác trên DB test
      async () =>
        w &&
        h.prisma
          .$executeRaw`DELETE FROM "users" WHERE "id" = ANY(${w.ids.users}::text[]) AND "deletedAt" IS NOT NULL`,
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

  it('G1-a-1: phiếu PACKED PENDING 3 ngày trước -> 1 dòng cgt:<id>, loại "Hàng đã đóng gói (SKU huỷ)", phiếu = slipCode, tên kho đúng, ngày lập + số ngày', () => {
    const r = rowOf('packed3');
    expect(rows.filter((x) => entityKeyOf(x) === need('packed3'))).toHaveLength(1);
    expect(entityKeyOf(r)).toMatch(/^cgt:\d+$/);
    expect(r.loai).toBe(LOAI_PACKED);
    expect(r.phieu).toBe(SLIP.packed3);
    expect(r.kho_gui).toBe(`Kho Phoi A`);
    expect(r.kho_nhan).toBe(`Kho Han A`);
    expect(r.ngay_lap).toBe(vnDate(T.packed3));
    expect(Number(r.so_ngay)).toBe(vnDayNumber(new Date()) - vnDayNumber(T.packed3));
  });

  it('G1-a-2: PACKED PENDING 1 ngày trước, RECEIVED, CANCELLED, cùng kho (receiveStatus null) -> không có dòng', () => {
    const co = ['packed1', 'received', 'cancelled', 'sameWh'].map((n) => ({ ca: n, bat: has(n) }));
    expect(co).toEqual([
      { ca: 'packed1', bat: false },
      { ca: 'received', bat: false },
      { ca: 'cancelled', bat: false },
      { ca: 'sameWh', bat: false },
    ]);
  });

  it('G1-a-3: WOVEN PENDING 3 ngày trước -> 1 dòng loại "Khung đã đan (SKU huỷ)", phiếu "Khung đan #<id>"', () => {
    const r = rowOf('woven3');
    const id = need('woven3').replace('cgt:', '');
    expect(r.loai).toBe(LOAI_WOVEN);
    expect(r.phieu).toBe(`Khung đan #${id}`);
    expect(r.kho_gui).toBe('Kho Phoi A');
    expect(r.kho_nhan).toBe('Kho Han A');
    expect(r.ngay_lap).toBe(vnDate(T.woven3));
  });

  it('G1-a-4: phiếu chuyển kho thường PENDING 3 ngày vẫn ra như cũ (transfer:<id>) và có loại "Chuyển kho"', () => {
    const r = rowOf('tr3');
    expect(entityKeyOf(r)).toMatch(/^transfer:\d+$/);
    expect(r.loai).toBe(LOAI_THUONG);
    expect(r.kho_gui).toBe('Kho Phoi A');
    expect(r.kho_nhan).toBe('Kho Han A');
    expect(r.ngay_lap).toBe(vnDate(T.tr3));
    expect(Number(r.so_ngay)).toBe(vnDayNumber(new Date()) - vnDayNumber(T.tr3));
  });

  it('G1-a-5: mọi dòng có đủ cột phieu, loai, kho_gui, kho_nhan, ngay_lap, so_ngay; khoá không trùng; không lộ cột sắp xếp', () => {
    const need6 = ['entity_key', 'phieu', 'loai', 'kho_gui', 'kho_nhan', 'ngay_lap', 'so_ngay'];
    const mine = ['packed3', 'woven3', 'tr3'].map((n) => rowOf(n));
    for (const r of mine) expect(Object.keys(r).sort()).toEqual([...need6].sort());
    const keys = rows.map(entityKeyOf);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
