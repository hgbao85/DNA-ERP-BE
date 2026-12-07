import { ClsService } from 'nestjs-cls';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { WorkshopScopeService } from '../../common/workshop-scope/workshop-scope.service';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SegmentStockService } from '../segment-stock/segment-stock.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { ProductionOrdersService } from './production-orders.service';

/** Hộp nhắc "Bắt đầu" sớm - phần sắt cây (AC40): chỉ đọc giữ chỗ + dòng mua, không có id số trong câu. */
const at = (day: string) => new Date(`${day}T00:00:00+07:00`);
const NOW = new Date('2026-12-07T03:00:00.000Z'); // 07/12 10:00 VN
const SAT = 5n;

const skuItem = (id: bigint, pi: bigint, phoi: string, lsx: string) => ({
  id,
  productionInvoiceId: pi,
  lsxCode: lsx,
  wireMaterialId: null,
  cushionMaterialId: null,
  stages: [{ stageType: 'PHOI_START', deadline: at(phoi) }],
});

describe('ProductionOrdersService.floorStartCheck - sắt cây (AC40)', () => {
  const mine = skuItem(20n, 500n, '2026-12-11', 'MY-1');
  const piItems = [
    mine,
    skuItem(30n, 600n, '2026-12-10', 'MY-2'), // lệnh A: bắt đầu Phôi sớm hơn
    skuItem(40n, 700n, '2026-12-20', 'MY-3'), // lệnh C: cần muộn nhất
  ];
  const buy = (pi: bigint, qty: number) => ({
    materialId: SAT,
    buyQty: qty,
    orderQty: null,
    receivedQty: 0,
    stockLengthMm: 6000,
    spec: null,
    proposal: { productionInvoiceId: pi },
  });
  const hold = (pi: bigint, qty: number) => ({
    materialId: SAT,
    quantity: qty,
    consumedQty: 0,
    stockLengthMm: 6000,
    spec: '',
    productionInvoiceId: pi,
  });

  const build = (opts: { buyLines: unknown[]; holds: unknown[] }) => {
    const order = {
      id: 9n,
      floorStage: 'PENDING',
      productionInvoiceItem: { ...mine, workshopId: 1n },
    };
    const model = (rows: unknown[]) => ({ findMany: jest.fn().mockResolvedValue(rows) });
    const prisma = {
      productionOrder: { findUnique: jest.fn().mockResolvedValue(order) },
      productionInvoiceItem: model(piItems),
      productionInvoice: model([
        { id: 500n, code: 'PI-500' },
        { id: 600n, code: 'PI-600' },
        { id: 700n, code: 'PI-700' },
      ]),
      purchaseProposalItem: model(opts.buyLines),
      stockReservation: model(opts.holds),
      material: model([{ id: SAT, code: 'SAT-HOP', name: 'Sắt hộp 20x20' }]),
    };
    const scope = new WorkshopScopeService({
      user: { findUnique: jest.fn().mockResolvedValue({ workshopId: null, workshop: null }) },
    } as never);
    return new ProductionOrdersService(
      prisma as unknown as PrismaServiceType,
      {
        isActive: jest.fn(),
        get: jest.fn(),
        getId: jest.fn(),
      } as unknown as ClsService<AppClsStore>,
      {} as NotificationsService,
      {} as StockReservationsService,
      scope,
      {} as SegmentStockService,
      {} as RealtimeService,
    );
  };

  it('lệnh còn chờ về 25 cây, 40 cây đang giữ cho lệnh A và 10 cho lệnh C: C (cần muộn) đứng trước A', async () => {
    const svc = build({
      buyLines: [buy(500n, 25)],
      holds: [hold(600n, 40), hold(700n, 10)],
    });
    const r = await svc.floorStartCheck('9', NOW);
    expect(r.warn).toBe(true);
    expect(r.steel).toEqual([
      {
        materialCode: 'SAT-HOP',
        materialName: 'Sắt hộp 20x20',
        stockLengthMm: 6000,
        waitingQty: 25,
        heldFor: [
          { lenhCode: 'MY-3', qty: 10, needDay: '2026-12-20' },
          { lenhCode: 'MY-2', qty: 40, needDay: '2026-12-10' },
        ],
      },
    ]);
    expect(r.heldForEarlier).toEqual([]);
    expect(JSON.stringify(r)).not.toMatch(/\b(500|600|700)\b/); // không lộ id PI
  });

  it('lệnh này đang giữ 5 cây mà lệnh có PHOI_START sớm hơn còn chờ về 10 cây -> heldForEarlier', async () => {
    const svc = build({ buyLines: [buy(600n, 10)], holds: [hold(500n, 5)] });
    const r = await svc.floorStartCheck('9', NOW);
    expect(r.steel).toEqual([]);
    expect(r.heldForEarlier).toEqual([
      {
        lenhCode: 'MY-2',
        materialCode: 'SAT-HOP',
        materialName: 'Sắt hộp 20x20',
        stockLengthMm: 6000,
        heldQty: 5,
        waitingQty: 10,
        phoiStart: '2026-12-10',
      },
    ]);
  });

  it('lệnh chờ về nhưng không ai khác giữ ở ô đó -> không có dòng steel', async () => {
    const svc = build({ buyLines: [buy(500n, 25)], holds: [] });
    expect((await svc.floorStartCheck('9', NOW)).steel).toEqual([]);
  });
});

describe('ProductionOrdersService.floorStartCheck - V18: KHSX chưa "Đã kiểm" + hàng mua chưa về', () => {
  const mine = skuItem(20n, 500n, '2026-12-09', 'MY-1'); // sớm 2 ngày: không warn
  const line = (over: Record<string, unknown> = {}) => ({
    materialId: SAT,
    buyQty: 10,
    orderQty: null,
    receivedQty: 0,
    stockLengthMm: 6000,
    spec: null,
    proposal: { productionInvoiceId: 500n },
    material: { name: 'Sắt hộp 20x20', unit: 'kg' },
    ...over,
  });

  const build = (opts: { floorStage?: string; recheck?: boolean; buyLines?: unknown[] }) => {
    const order = {
      id: 9n,
      floorStage: opts.floorStage ?? 'PENDING',
      productionInvoiceItem: {
        ...mine,
        workshopId: 1n,
        productionInvoice: { cuttingRecheckRequired: opts.recheck ?? false },
      },
    };
    const model = (rows: unknown[]) => ({ findMany: jest.fn().mockResolvedValue(rows) });
    const prisma = {
      productionOrder: { findUnique: jest.fn().mockResolvedValue(order) },
      productionInvoiceItem: model([mine]),
      productionInvoice: model([]),
      purchaseProposalItem: model(opts.buyLines ?? []),
      stockReservation: model([]),
      material: model([]),
    };
    const scope = new WorkshopScopeService({
      user: { findUnique: jest.fn().mockResolvedValue({ workshopId: null, workshop: null }) },
    } as never);
    return new ProductionOrdersService(
      prisma as unknown as PrismaServiceType,
      {
        isActive: jest.fn(),
        get: jest.fn(),
        getId: jest.fn(),
      } as unknown as ClsService<AppClsStore>,
      {} as NotificationsService,
      {} as StockReservationsService,
      scope,
      {} as SegmentStockService,
      {} as RealtimeService,
    );
  };

  it('chưa Đã kiểm: cuttingRecheckRequired true dù không warn; đã kiểm thì false', async () => {
    const a = await build({ recheck: true }).floorStartCheck('9', NOW);
    expect(a).toMatchObject({ warn: false, cuttingRecheckRequired: true, pendingPurchase: [] });
    const b = await build({ recheck: false }).floorStartCheck('9', NOW);
    expect(b.cuttingRecheckRequired).toBe(false);
  });

  it('lệnh không PENDING: recheck false, pendingPurchase rỗng', async () => {
    const r = await build({
      floorStage: 'ACTIVE',
      recheck: true,
      buyLines: [line()],
    }).floorStartCheck('9', NOW);
    expect(r.cuttingRecheckRequired).toBe(false);
    expect(r.pendingPurchase).toEqual([]);
  });

  it('gộp theo (vật tư, chiều dài), tính theo số đặt - đã nhận, bỏ dòng đã nhận đủ, sắp theo tên', async () => {
    const r = await build({
      buyLines: [
        line({ buyQty: 10, receivedQty: 4 }),
        line({ buyQty: 5, orderQty: 8 }), // đặt 8 (effectiveOrderQty) chưa nhận
        line({ stockLengthMm: 5000, buyQty: 2 }), // chiều dài khác -> dòng riêng
        line({ buyQty: 3, receivedQty: 3 }), // đã nhận đủ -> bỏ
        line({
          materialId: 6n,
          stockLengthMm: null,
          buyQty: 7,
          receivedQty: 2,
          material: { name: 'Bì zip', unit: 'cái' },
        }),
      ],
    }).floorStartCheck('9', NOW);
    expect(r.warn).toBe(false);
    expect(r.pendingPurchase).toEqual([
      { materialName: 'Bì zip', unit: 'cái', stockLengthMm: null, waitingQty: 5 },
      { materialName: 'Sắt hộp 20x20', unit: 'cây', stockLengthMm: 5000, waitingQty: 2 },
      { materialName: 'Sắt hộp 20x20', unit: 'cây', stockLengthMm: 6000, waitingQty: 14 },
    ]);
  });
});
