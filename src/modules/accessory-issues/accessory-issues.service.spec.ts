import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { BomOptionKind, StockLedgerRefType } from '../../generated/prisma/client';
import { PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { loadSkuPriorityHoldback } from '../stock/sku-priority.util';
import { AccessoryIssuesService, PreparedAccessoryIssue } from './accessory-issues.service';
import { accessoryPlanForOrder } from './accessory-plan.util';

// YC11: mặc định không có SKU sớm hơn cần chừa - ca riêng ở 'YC11' bên dưới.
jest.mock('../stock/sku-priority.util', () => ({
  ...jest.requireActual<Record<string, unknown>>('../stock/sku-priority.util'),
  loadSkuPriorityHoldback: jest.fn(() => Promise.resolve({ qty: 0, holders: [] })),
}));

const dec = (n: number) => ({ toNumber: () => n });

describe('accessoryPlanForOrder (định mức phụ kiện theo lệnh)', () => {
  const order = { bomRevisionId: 5n, quantity: 10 };

  it('phụ kiện theo bộ × số bộ + gỗ / vải / mút mảnh gỗ × số mảnh / bộ × số bộ, gộp theo vật tư', () => {
    const lines = accessoryPlanForOrder(
      order,
      new Set(),
      [
        { bomRevisionId: 5n, materialId: 30n, qtyPerUnit: 4 }, // ốc vít 4 / bộ
        { bomRevisionId: 5n, materialId: 31n, qtyPerUnit: 0.57 }, // số lẻ
        { bomRevisionId: 7n, materialId: 30n, qtyPerUnit: 99 }, // bản định mức khác - bỏ
      ],
      [
        { bomRevisionId: 5n, pieceId: 40n, qtyPerUnit: 2 }, // mặt gỗ 2 / bộ
        { bomRevisionId: 5n, pieceId: 41n, qtyPerUnit: 1 },
      ],
      [
        { bomRevisionId: 5n, pieceId: 40n, materialId: 50n, qtyPerPiece: 0.5 }, // gỗ 0,5 m3 / mảnh
        { bomRevisionId: 5n, pieceId: 41n, materialId: 50n, qtyPerPiece: 1.5 },
        { bomRevisionId: 5n, pieceId: 41n, materialId: 30n, qtyPerPiece: 2 }, // cùng vật tư với phụ kiện -> cộng
        { bomRevisionId: 5n, pieceId: 42n, materialId: 51n, qtyPerPiece: 9 }, // mảnh không phải mảnh gỗ - bỏ
      ],
    );
    expect(lines).toEqual([
      { materialId: 30n, plannedQty: 60, fromAccessory: true, fromWoodPiece: true },
      { materialId: 31n, plannedQty: 5.7, fromAccessory: true, fromWoodPiece: false },
      { materialId: 50n, plannedQty: 25, fromAccessory: false, fromWoodPiece: true },
    ]);
  });

  it('dòng lựa chọn (nệm / dây) lệnh không chọn thì bỏ; định mức 0 thì không hiện', () => {
    const lines = accessoryPlanForOrder(
      order,
      new Set(['60']),
      [
        { bomRevisionId: 5n, materialId: 60n, qtyPerUnit: 1 },
        { bomRevisionId: 5n, materialId: 61n, qtyPerUnit: 1 },
        { bomRevisionId: 5n, materialId: 62n, qtyPerUnit: 0 },
      ],
      [],
      [],
    );
    expect(lines.map((l) => l.materialId)).toEqual([61n]);
  });
});

describe('AccessoryIssuesService', () => {
  let service: AccessoryIssuesService;
  let stockLedger: { postEntry: jest.Mock };
  let reservations: { getAvailableQty: jest.Mock; drainPoolBestEffort: jest.Mock };
  let realtime: { publishEntityChanged: jest.Mock };
  let physicalStockQty: number;
  let issuedSoFar: number;
  let prisma: Record<string, Record<string, jest.Mock>> & {
    $queryRaw: jest.Mock;
    $executeRaw: jest.Mock;
  };

  const order = {
    id: 1n,
    bomRevisionId: 5n,
    quantity: 10,
    productionInvoiceItemId: 21n,
    wireMaterialId: null,
    cushionMaterialId: null,
  };
  const screw = {
    id: 30n,
    code: 'OC-01',
    name: 'Ốc vít M6',
    unit: 'con',
    warehouse: { id: 2n, code: 'vat-tu-tp' },
  };
  const wood = {
    id: 50n,
    code: 'GO-01',
    name: 'Gỗ thông',
    unit: 'm3',
    warehouse: { id: 2n, code: 'vat-tu-tp' },
  };
  const materials: Record<string, typeof screw> = { '30': screw, '50': wood };
  const production = { id: 99n, code: 'PRODUCTION' };

  beforeEach(() => {
    physicalStockQty = 9999;
    issuedSoFar = 0;
    prisma = {
      // Rà soát 18/12: kế hoạch xuất trừ phiếu chờ ký - mặc định không có phiếu chờ ký.
      issueSlipLine: { groupBy: jest.fn().mockResolvedValue([]) },
      productionOrder: {
        findUnique: jest.fn().mockResolvedValue(order),
        // assertItemPiHasActiveFloor: còn SKU đang chạy.
        findFirst: jest.fn().mockResolvedValue({ id: 9n }),
        findMany: jest.fn().mockResolvedValue([
          {
            ...order,
            poNumber: 'PO-31-1',
            mfgProduct: { name: 'Bàn gỗ' },
            productionInvoiceItem: {
              salesOrder: { orderCode: 'PO-31' },
              warehouseCode: 'thanh-pham',
              productionInvoiceId: 500n,
            },
          },
        ]),
      },
      productionInvoiceItem: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          productionInvoiceId: 500n,
          warehouseCode: 'thanh-pham',
          cancelledAt: null,
        }),
      },
      material: {
        findUnique: jest.fn(({ where }: { where: { id: bigint } }) =>
          Promise.resolve(materials[where.id.toString()] ?? null),
        ),
        findMany: jest.fn().mockResolvedValue([screw, wood]),
      },
      bomAccessoryItem: {
        // ốc vít 4 / bộ -> định mức 40.
        findMany: jest
          .fn()
          .mockResolvedValue([{ bomRevisionId: 5n, materialId: 30n, qtyPerUnit: dec(4) }]),
      },
      bomPiece: {
        findMany: jest.fn().mockResolvedValue([{ bomRevisionId: 5n, pieceId: 40n, qtyPerUnit: 2 }]),
      },
      pieceMaterialItem: {
        // gỗ 0,5 / mảnh × 2 mảnh / bộ × 10 bộ = 10.
        findMany: jest
          .fn()
          .mockResolvedValue([
            { bomRevisionId: 5n, pieceId: 40n, materialId: 50n, qtyPerPiece: dec(0.5) },
          ]),
      },
      bomOption: { findMany: jest.fn().mockResolvedValue([]) },
      accessoryIssue: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(({ data }: { data: { issuedQty: number } }) =>
          Promise.resolve({ id: 100n, ...data }),
        ),
        aggregate: jest.fn(() =>
          Promise.resolve({ _sum: { issuedQty: issuedSoFar ? dec(issuedSoFar) : null } }),
        ),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      warehouse: {
        findUnique: jest.fn().mockResolvedValue(null),
        findUniqueOrThrow: jest.fn().mockResolvedValue(production),
        findMany: jest.fn().mockResolvedValue([{ id: 2n, code: 'vat-tu-tp' }]),
      },
      stockQuant: {
        findMany: jest.fn().mockResolvedValue([{ warehouseId: 2n, materialId: 30n, qty: dec(25) }]),
      },
      $executeRaw: jest.fn().mockResolvedValue(0),
      $queryRaw: jest.fn((strings: TemplateStringsArray) =>
        strings.join('').includes('production_orders')
          ? Promise.resolve([{ floorStage: 'ACTIVE' }])
          : Promise.resolve([{ qty: dec(physicalStockQty) }]),
      ),
    } as never;
    stockLedger = { postEntry: jest.fn().mockResolvedValue(undefined) };
    reservations = {
      getAvailableQty: jest.fn((_tx, _wh, _mat, onHand: number) => Promise.resolve(onHand)),
      drainPoolBestEffort: jest.fn().mockResolvedValue(undefined),
    };
    realtime = { publishEntityChanged: jest.fn() };
    service = new AccessoryIssuesService(
      prisma as unknown as PrismaServiceType,
      stockLedger as unknown as StockLedgerService,
      reservations as unknown as StockReservationsService,
      realtime as unknown as RealtimeService,
    );
  });

  const tx = () => prisma as unknown as PrismaTx;
  const prepared = (materialBigId: bigint, issuedQty: number): PreparedAccessoryIssue => ({
    order,
    materialBigId,
    sourceWarehouse: { id: 2n, code: 'vat-tu-tp' },
    issuedQty,
  });

  describe('prepareIssue', () => {
    it('vật tư thuộc định mức + đúng kho thủ kho -> trả kho xuất của vật tư', async () => {
      const p = await service.prepareIssue('1', { materialId: '50', issuedQty: 3 }, 'vat-tu-tp');
      expect(p.sourceWarehouse).toEqual({ id: 2n, code: 'vat-tu-tp' });
      expect(p.materialBigId).toBe(50n);
      expect(p.issuedQty).toBe(3);
    });

    it('vật tư không thuộc định mức phụ kiện / mảnh gỗ -> 404', async () => {
      materials['77'] = { ...screw, id: 77n, code: 'LA' };
      await expect(
        service.prepareIssue('1', { materialId: '77', issuedQty: 1 }, 'vat-tu-tp'),
      ).rejects.toThrow(NotFoundException);
      delete materials['77'];
    });

    it('thủ kho khác kho của vật tư -> 403', async () => {
      await expect(
        service.prepareIssue('1', { materialId: '30', issuedQty: 1 }, 'thanh-pham'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('lệnh không tồn tại -> 404', async () => {
      prisma.productionOrder.findUnique.mockResolvedValueOnce(null);
      await expect(
        service.prepareIssue('9', { materialId: '30', issuedQty: 1 }, null),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('createInTx (xác nhận phiếu)', () => {
    it('happy path - ghi lần xuất + bút toán kho vật tư -> kho ảo Sản xuất, không cần Chuyền kiểm', async () => {
      const row = await service.createInTx(tx(), prepared(30n, 15), 'u-1', 'issue-slip:9:line:1');
      expect(row.id).toBe(100n);
      expect(prisma.accessoryIssue.create).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest mock typing
          data: expect.objectContaining({
            productionOrderId: 1n,
            materialId: 30n,
            issuedQty: 15,
            idempotencyKey: 'issue-slip:9:line:1',
          }),
        }),
      );
      expect(stockLedger.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          fromWarehouseId: 2n,
          toWarehouseId: 99n,
          materialId: 30n,
          qty: 15,
          refType: StockLedgerRefType.ACCESSORY_ISSUE,
          refId: '100',
          idempotencyKey: 'accessory-issue:100',
        }),
        expect.anything(),
      );
      expect(reservations.drainPoolBestEffort).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ productionInvoiceId: 500n, materialId: 30n, qty: 15 }),
      );
    });

    it('mảnh gỗ: trần = 0,5 × 2 mảnh × 10 bộ = 10', async () => {
      await expect(service.createInTx(tx(), prepared(50n, 10), 'u-1')).resolves.toBeDefined();
      await expect(service.createInTx(tx(), prepared(50n, 10.5), 'u-1')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('vượt định mức trừ đã xuất -> 400, không ghi gì', async () => {
      issuedSoFar = 30; // định mức 40, còn 10
      await expect(service.createInTx(tx(), prepared(30n, 11), 'u-1')).rejects.toThrow(
        /định mức 40, đã xuất 30, còn 10/,
      );
      expect(prisma.accessoryIssue.create).not.toHaveBeenCalled();
      expect(stockLedger.postEntry).not.toHaveBeenCalled();
    });

    it('tồn khả dụng (trừ giữ chỗ lệnh khác) không đủ -> 409', async () => {
      physicalStockQty = 20;
      reservations.getAvailableQty.mockResolvedValueOnce(8);
      await expect(service.createInTx(tx(), prepared(30n, 9), 'u-1')).rejects.toThrow(
        ConflictException,
      );
      expect(reservations.getAvailableQty).toHaveBeenCalledWith(
        expect.anything(),
        2n,
        30n,
        20,
        undefined,
        500n,
      );
      expect(prisma.accessoryIssue.create).not.toHaveBeenCalled();
    });

    it('YC11: phần SKU cần sớm hơn được chừa -> 409', async () => {
      physicalStockQty = 10;
      (loadSkuPriorityHoldback as jest.Mock).mockResolvedValueOnce({
        qty: 6,
        holders: [{ productionOrderId: '2', lenhCode: 'LSX-1', deadline: null, qty: 6 }],
        materialCode: 'OC-01',
      });
      await expect(service.createInTx(tx(), prepared(30n, 5), 'u-1')).rejects.toThrow(
        ConflictException,
      );
    });

    it('idempotency: khoá đã ghi thì trả bản cũ, không ghi lại, không trừ tồn lần 2', async () => {
      prisma.accessoryIssue.findUnique.mockResolvedValueOnce({ id: 55n });
      const row = await service.createInTx(tx(), prepared(30n, 15), 'u-1', 'issue-slip:9:line:1');
      expect(row).toEqual({ id: 55n });
      expect(prisma.accessoryIssue.create).not.toHaveBeenCalled();
      expect(stockLedger.postEntry).not.toHaveBeenCalled();
    });

    it('nệm lệnh không chọn (bom_option CUSHION) -> không thuộc định mức của lệnh -> 404', async () => {
      prisma.bomOption.findMany.mockResolvedValue([
        { bomRevisionId: 5n, kind: BomOptionKind.CUSHION, materialId: 30n },
        { bomRevisionId: 5n, kind: BomOptionKind.CUSHION, materialId: 31n },
      ]);
      const p = prepared(30n, 1);
      p.order = { ...order, cushionMaterialId: 31n };
      await expect(service.createInTx(tx(), p, 'u-1')).rejects.toThrow(NotFoundException);
    });
  });

  describe('assertStockForSlip (lúc lập phiếu)', () => {
    it('đủ tồn -> qua; thiếu -> 409', async () => {
      physicalStockQty = 5;
      await expect(service.assertStockForSlip(tx(), prepared(30n, 5))).resolves.toBeUndefined();
      await expect(service.assertStockForSlip(tx(), prepared(30n, 6))).rejects.toThrow(
        ConflictException,
      );
    });

    it('N3 (21/12/2026): trừ phần cùng (kho, vật tư) đã có ở dòng trên của phiếu', async () => {
      physicalStockQty = 5;
      await expect(service.assertStockForSlip(tx(), prepared(30n, 2), 3)).resolves.toBeUndefined();
      await expect(service.assertStockForSlip(tx(), prepared(30n, 3), 3)).rejects.toThrow(
        'đã có 3 ở dòng trên của phiếu này',
      );
    });
  });

  describe('getBulkPlan', () => {
    it('gộp phụ kiện + mảnh gỗ, trừ đã xuất, kèm kho xuất và tồn khả dụng', async () => {
      prisma.accessoryIssue.groupBy.mockResolvedValue([
        { productionOrderId: 1n, materialId: 30n, _sum: { issuedQty: dec(12) } },
      ]);
      const plan = await service.getBulkPlan(['1']);
      expect(plan).toEqual([
        expect.objectContaining({
          productionOrderId: '1',
          salesOrderCode: 'PO-31',
          productName: 'Bàn gỗ',
          materialId: '30',
          materialCode: 'OC-01',
          materialWarehouseCode: 'vat-tu-tp',
          fromWoodPiece: false,
          requiredQty: 40,
          issuedQty: 12,
          remainingToIssue: 28,
          availableQty: 25,
        }),
        expect.objectContaining({
          materialId: '50',
          fromWoodPiece: true,
          requiredQty: 10,
          issuedQty: 0,
          remainingToIssue: 10,
          availableQty: 0,
        }),
      ]);
      // Tồn khả dụng tính theo lệnh đang xuất (chỉ trừ giữ chỗ lệnh khác).
      expect(reservations.getAvailableQty).toHaveBeenCalledWith(
        undefined,
        2n,
        30n,
        25,
        undefined,
        500n,
      );
    });

    it('28/12: phụ kiện xuất dùng chung không hiện trong danh sách xuất theo lệnh', async () => {
      const before = await service.getBulkPlan(['1']);
      expect(before.some((r) => r.materialId === '30')).toBe(true);
      const rows = (await prisma.material.findMany.mock.results[0].value) as object[];
      prisma.material.findMany.mockResolvedValue(rows.map((m) => ({ ...m, sharedIssue: true })));
      const after = await service.getBulkPlan(['1']);
      expect(after.some((r) => r.materialId === '30')).toBe(false);
    });

    it('lệnh đã huỷ bị lọc ở truy vấn -> danh sách rỗng', async () => {
      prisma.productionOrder.findMany.mockResolvedValue([]);
      await expect(service.getBulkPlan(['1'])).resolves.toEqual([]);
    });

    it('không truyền lệnh nào -> 400', async () => {
      await expect(service.getBulkPlan([])).rejects.toThrow(BadRequestException);
    });
  });

  it('afterCreate phát realtime ACCESSORY_ISSUE', () => {
    service.afterCreate({ id: 100n } as never, 'u-1');
    expect(realtime.publishEntityChanged).toHaveBeenCalledWith({
      entity: 'ACCESSORY_ISSUE',
      entityId: 100n,
      action: 'CREATED',
      actorId: 'u-1',
    });
  });
});
