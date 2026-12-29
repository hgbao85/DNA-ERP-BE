import { Prisma } from '../../generated/prisma/client';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  MaterialIssueStatus,
  MfgRole,
  MfgStage,
  StockLedgerRefType,
} from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { MaterialIssuesService } from './material-issues.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { loadSkuPriorityHoldback } from '../stock/sku-priority.util';

// YC11: mặc định không có SKU sớm hơn cần chừa - test riêng từng ca ở 'YC11' bên dưới; logic chừa thật test ở sku-priority.util.spec.
jest.mock('../stock/sku-priority.util', () => ({
  ...jest.requireActual<Record<string, unknown>>('../stock/sku-priority.util'),
  loadSkuPriorityHoldback: jest.fn(() => Promise.resolve({ qty: 0, holders: [] })),
}));

const ALREADY_RECEIVED_TEXT =
  'Vật tư hàn / sơn: kho xác nhận phiếu xuất có chữ ký người nhận là đã nhận, không cần xác nhận nữa';

describe('MaterialIssuesService', () => {
  let service: MaterialIssuesService;
  let realtimeStub: { publishEntityChanged: jest.Mock; publishNotificationCreated: jest.Mock };
  let stockLedgerService: { postEntry: jest.Mock };
  let stockReservationsService: { getAvailableQty: jest.Mock; drainPoolBestEffort: jest.Mock };
  let notificationsService: { emit: jest.Mock; resolve: jest.Mock };
  // Vấn đề #1 audit 26/08 - $queryRaw (khoá + đọc stock_quant) điều khiển bởi biến này, mặc định
  // dư dả để không ảnh hưởng các test có sẵn (chỉ quan tâm định mức BOM); test riêng cho check tồn
  // kho thật sẽ tự set lại giá trị thấp.
  let physicalStockQty: number;
  let prisma: {
    issueSlipLine: { groupBy: jest.Mock };
    materialIssue: {
      findUnique: jest.Mock;
      findUniqueOrThrow: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
      aggregate: jest.Mock;
    };
    productionOrder: { findUnique: jest.Mock; findFirst: jest.Mock };
    productionInvoiceItem: { findUniqueOrThrow: jest.Mock };
    material: { findUnique: jest.Mock };
    consumableBom: { findUnique: jest.Mock; findMany: jest.Mock };
    warehouse: { findUniqueOrThrow: jest.Mock; findUnique: jest.Mock };
    $executeRaw: jest.Mock;
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  };

  const order = {
    id: 1n,
    poNumber: 'PO-31-1',
    bomRevisionId: 5n,
    quantity: 10,
    productionInvoiceItemId: 20n,
    productionInvoiceItem: {
      salesOrder: { orderCode: 'PO-31' },
      productionInvoice: { code: 'PI-31' },
    },
  };
  // warehouseId/warehouse (2026-09-03): findMaterialWarehouseOrThrow() giờ đọc động Kho của vật
  // tư này thay vì hardcode literal 'vat-tu-tp' - mirror CuttingProposalsService.approve().
  const material = {
    id: 30n,
    code: 'CO2-25',
    name: 'Khí CO₂ (bình 25kg)',
    unit: 'bình',
    warehouseId: 2n,
    warehouse: { id: 2n, code: 'vat-tu-tp' },
  };
  const consumableBomRow = {
    id: 1n,
    bomRevisionId: 5n,
    stage: MfgStage.HAN,
    materialId: 30n,
    qtyPerUnit: { toNumber: () => 3 }, // plannedQty = 3*10 = 30
  };
  const vatTuTp = { id: 2n, code: 'vat-tu-tp', name: 'Kho Vật tư thành phẩm' };
  const production = { id: 9n, code: 'PRODUCTION', name: 'Đang sản xuất (ảo)' };

  const issueRow = {
    id: 100n,
    stage: MfgStage.HAN,
    productionOrderId: 1n,
    materialId: 30n,
    issuedQty: { toNumber: () => 5 },
    status: MaterialIssueStatus.ISSUED,
    idempotencyKey: null,
    issuedAt: new Date(),
    issuedById: 'user-1',
    receivedQty: null,
    receivedAt: null,
    receivedById: null,
    productionOrder: order,
    material,
  };

  beforeEach(() => {
    physicalStockQty = 9999;
    prisma = {
      // Rà soát 18/12: kế hoạch xuất trừ phiếu chờ ký - mặc định không có phiếu chờ ký.
      issueSlipLine: { groupBy: jest.fn().mockResolvedValue([]) },
      materialIssue: {
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        aggregate: jest.fn().mockResolvedValue({ _sum: { issuedQty: null } }),
      },
      // findFirst mặc định trả về 1 order ACTIVE - đa số test case không quan tâm gate
      // assertPiHasActiveFloor() (2026-08-31), xem mục riêng "QLSX Bắt đầu" bên dưới mới override.
      productionOrder: {
        findUnique: jest.fn().mockResolvedValue(order),
        findFirst: jest.fn().mockResolvedValue({ id: 9n }),
      },
      productionInvoiceItem: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ productionInvoiceId: 500n }),
      },
      material: { findUnique: jest.fn().mockResolvedValue(material) },
      consumableBom: {
        findUnique: jest.fn().mockResolvedValue(consumableBomRow),
        findMany: jest.fn().mockResolvedValue([]),
      },
      warehouse: {
        findUnique: jest.fn(({ where }: { where: { code: string } }) =>
          Promise.resolve({ name: where.code === 'thanh-pham' ? 'Kho Thành phẩm' : 'Kho Vật tư' }),
        ),
        findUniqueOrThrow: jest
          .fn()
          .mockImplementation(({ where }: { where: { code: string } }) =>
            Promise.resolve(where.code === 'vat-tu-tp' ? vatTuTp : production),
          ),
      },
      $executeRaw: jest.fn().mockResolvedValue(0),
      // 2026-09-03: assertItemPiHasActiveFloorLocked() (vá race TOCTOU) giờ cũng dùng $queryRaw
      // (FOR UPDATE lên production_orders) ngay dòng đầu transaction create() - phải phân nhánh
      // theo nội dung câu SQL, không còn chỉ có 1 loại câu raw duy nhất như trước.
      $queryRaw: jest.fn((strings: TemplateStringsArray) =>
        strings.join('').includes('production_orders')
          ? Promise.resolve([{ floorStage: 'ACTIVE' }])
          : Promise.resolve([{ qty: { toNumber: () => physicalStockQty } }]),
      ),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma))),
    };
    stockLedgerService = { postEntry: jest.fn().mockResolvedValue(undefined) };
    stockReservationsService = {
      getAvailableQty: jest.fn((_tx, _wh, _mat, onHand: number) => Promise.resolve(onHand)),
      drainPoolBestEffort: jest.fn().mockResolvedValue(undefined),
    };
    notificationsService = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue(undefined),
    };
    realtimeStub = { publishEntityChanged: jest.fn(), publishNotificationCreated: jest.fn() };
    service = new MaterialIssuesService(
      prisma as unknown as PrismaServiceType,
      stockLedgerService as unknown as StockLedgerService,
      stockReservationsService as unknown as StockReservationsService,
      notificationsService as unknown as NotificationsService,
      realtimeStub as unknown as RealtimeService,
    );
  });

  describe('create', () => {
    const dto = { stage: MfgStage.HAN, materialId: '30', issuedQty: 5 };

    it('happy path - tạo đợt xuất mới + ghi StockLedger', async () => {
      prisma.materialIssue.create.mockResolvedValue(issueRow);

      const result = await service.create('1', dto, 'user-1', null);

      expect(prisma.materialIssue.create).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest mock typing
          data: expect.objectContaining({
            stage: MfgStage.HAN,
            productionOrderId: 1n,
            materialId: 30n,
            issuedQty: 5,
            // P3: kho xuất là đã nhận.
            status: MaterialIssueStatus.RECEIVED,
            receivedQty: 5,
          }),
        }),
      );
      const created = (
        prisma.materialIssue.create.mock.calls[0] as [
          { data: { issuedAt: Date; receivedAt: Date; receivedById?: string } },
        ]
      )[0].data;
      expect(created.receivedAt).toBeInstanceOf(Date);
      expect(created.receivedAt).toBe(created.issuedAt);
      expect(created.receivedById).toBeUndefined();
      // ĐÍNH CHÍNH audit độc lập 28/08 (Nghiêm trọng): postEntry() giờ nhận `tx` (2 tham số) - phải
      // nằm TRONG CÙNG transaction đã khoá FOR UPDATE stock_quant, không còn gọi ngoài sau khi
      // transaction đã commit (khoá nhả trước khi stock_quant kịp đổi -> race giữa 2 lệnh SX khác
      // nhau, xem comment tại create()).
      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          fromWarehouseId: 2n,
          toWarehouseId: 9n,
          materialId: 30n,
          qty: 5,
          refType: StockLedgerRefType.MATERIAL_ISSUE,
          refId: '100',
          idempotencyKey: 'material-issue:100',
        }),
        expect.anything(),
      );
      expect(result.id).toBe('100');
    });

    // P3 (18/11/2026): kho xuất là đã nhận - không còn tin cho tổ, vẫn phát realtime.
    it('không emit MATERIAL_ISSUE_TO_TEAM sau khi xuất, vẫn phát realtime MATERIAL_ISSUE CREATED', async () => {
      prisma.materialIssue.create.mockResolvedValue(issueRow);

      await service.create('1', dto, 'user-1', null);

      expect(notificationsService.emit).not.toHaveBeenCalled();
      expect(realtimeStub.publishEntityChanged).toHaveBeenCalledWith(
        expect.objectContaining({
          entity: 'MATERIAL_ISSUE',
          entityId: 100n,
          action: 'CREATED',
          actorId: 'user-1',
        }),
      );
    });

    it('idempotency short-circuit - KHÔNG emit lại MATERIAL_ISSUE_TO_TEAM (chỉ notify đúng 1 lần lúc tạo thật)', async () => {
      prisma.materialIssue.findUnique.mockResolvedValue(issueRow);

      await service.create('1', dto, 'user-1', null, 'idem-key-1');

      expect(notificationsService.emit).not.toHaveBeenCalled();
    });

    it('idempotency short-circuit - trả về đợt cũ, không tạo mới, vẫn đảm bảo ledger đã ghi', async () => {
      prisma.materialIssue.findUnique.mockResolvedValue(issueRow);

      const result = await service.create('1', dto, 'user-1', null, 'idem-key-1');

      expect(prisma.materialIssue.create).not.toHaveBeenCalled();
      // Nhánh replay KHÔNG mở transaction mới (không còn quyết định tồn kho mới, an toàn nhờ
      // idempotencyKey riêng của postEntry) - tx là undefined.
      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({ idempotencyKey: 'material-issue:100' }),
        undefined,
      );
      expect(result.id).toBe('100');
    });

    it('chặn caller bị giới hạn ở kho khác kho vật tư-TP', async () => {
      await expect(service.create('1', dto, 'user-1', 'thanh-pham')).rejects.toThrow(
        ForbiddenException,
      );
      expect(prisma.materialIssue.create).not.toHaveBeenCalled();
    });

    it('T3-16: câu chặn kho ghi tên kho, không ghi mã kho', async () => {
      const err = await service.create('1', dto, 'user-1', 'thanh-pham').catch((e: Error) => e);
      expect((err as Error).message).toBe(
        "Bạn bị giới hạn ở kho 'Kho Thành phẩm', không được xuất vật tư tiêu hao từ kho 'Kho Vật tư'",
      );
    });

    it('cho phép caller không có warehouseScope (tổng kho)', async () => {
      prisma.materialIssue.create.mockResolvedValue(issueRow);
      await expect(service.create('1', dto, 'user-1', null)).resolves.toBeDefined();
    });

    it('2026-09-03: xuất/ghi ledger đúng kho vat-tu-tp PHỤ mà vật tư này thật sự nằm (không còn hardcode kho gốc) - đồng thời chỉ Thủ kho của ĐÚNG kho phụ đó mới xuất được, kho gốc vat-tu-tp bị chặn', async () => {
      const materialAtSubWarehouse = {
        ...material,
        warehouseId: 7n,
        warehouse: { id: 7n, code: 'vat-tu-tp-2' },
      };
      prisma.material.findUnique.mockResolvedValue(materialAtSubWarehouse);
      prisma.materialIssue.create.mockResolvedValue({
        ...issueRow,
        material: materialAtSubWarehouse,
      });

      await expect(service.create('1', dto, 'user-1', 'vat-tu-tp')).rejects.toThrow(
        ForbiddenException,
      );

      const result = await service.create('1', dto, 'user-1', 'vat-tu-tp-2');
      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({ fromWarehouseId: 7n, toWarehouseId: 9n }),
        expect.anything(),
      );
      expect(result.id).toBe('100');
    });

    it('ném BadRequestException khi vật tư chưa được Admin cấu hình Kho (Material.warehouseId null)', async () => {
      prisma.material.findUnique.mockResolvedValue({
        ...material,
        warehouseId: null,
        warehouse: null,
      });
      await expect(service.create('1', dto, 'user-1', null)).rejects.toThrow(BadRequestException);
      expect(prisma.materialIssue.create).not.toHaveBeenCalled();
    });

    it('ném BadRequestException khi stage không phải HAN/SON', async () => {
      await expect(
        service.create('1', { ...dto, stage: MfgStage.PHOI }, 'user-1', null),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.materialIssue.create).not.toHaveBeenCalled();
    });

    it('ném NotFoundException khi production order không tồn tại', async () => {
      prisma.productionOrder.findUnique.mockResolvedValue(null);
      await expect(service.create('1', dto, 'user-1', null)).rejects.toThrow(NotFoundException);
    });

    it('ném NotFoundException khi vật tư không tồn tại', async () => {
      prisma.material.findUnique.mockResolvedValue(null);
      await expect(service.create('1', dto, 'user-1', null)).rejects.toThrow(NotFoundException);
    });

    it('ném NotFoundException khi không có ConsumableBom cho (stage, material) này', async () => {
      prisma.consumableBom.findUnique.mockResolvedValue(null);
      await expect(service.create('1', dto, 'user-1', null)).rejects.toThrow(NotFoundException);
    });

    it('ném BadRequestException khi vượt quá số lượng còn có thể xuất', async () => {
      // plannedQty = 30, chưa xuất gì -> remaining = 30
      await expect(service.create('1', { ...dto, issuedQty: 31 }, 'user-1', null)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('cho phép xuất đúng bằng remaining (biên)', async () => {
      prisma.materialIssue.create.mockResolvedValue(issueRow);
      await expect(
        service.create('1', { ...dto, issuedQty: 30 }, 'user-1', null),
      ).resolves.toBeDefined();
    });

    it('rà soát 14/11 XK5: định mức lẻ 0,57 × 10 = 5,699999999999999 (số thực) - xuất đủ 5,7 vẫn được, không bị chặn oan', async () => {
      prisma.consumableBom.findUnique.mockResolvedValue({
        ...consumableBomRow,
        qtyPerUnit: { toNumber: () => 0.57 },
      });
      prisma.materialIssue.create.mockResolvedValue(issueRow);
      await expect(
        service.create('1', { ...dto, issuedQty: 5.7 }, 'user-1', null),
      ).resolves.toBeDefined();
    });

    it('cộng dồn đã xuất từ các đợt trước khi tính remaining', async () => {
      // đã xuất 27 -> remaining = 30 - 27 = 3
      prisma.materialIssue.aggregate.mockResolvedValue({
        _sum: { issuedQty: { toNumber: () => 27 } },
      });

      await expect(service.create('1', { ...dto, issuedQty: 4 }, 'user-1', null)).rejects.toThrow(
        BadRequestException,
      );

      prisma.materialIssue.create.mockResolvedValue(issueRow);
      await expect(
        service.create('1', { ...dto, issuedQty: 3 }, 'user-1', null),
      ).resolves.toBeDefined();
    });

    it('khoá advisory theo (order, stage, material) TRONG transaction trước khi đọc remaining (H2 fix - chặn race đọc-rồi-ghi)', async () => {
      prisma.materialIssue.create.mockResolvedValue(issueRow);

      await service.create('1', dto, 'user-1', null);

      expect(prisma.$transaction).toHaveBeenCalled();
      expect(prisma.$executeRaw).toHaveBeenCalled();
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- jest mock.calls typing
      const rawCall = prisma.$executeRaw.mock.calls[0][0] as TemplateStringsArray;
      expect(rawCall.join('')).toContain('pg_advisory_xact_lock');
    });

    // Vấn đề #1 audit 26/08 (Nghiêm trọng) - trước đây chỉ check định mức BOM, không đối chiếu
    // tồn kho vật lý, nên xuất vượt tồn thật vẫn được chấp nhận.
    it('ném ConflictException khi tồn kho thật không đủ dù trong định mức BOM (Vấn đề #1)', async () => {
      // định mức cho phép 30 (plannedQty), nhưng kho chỉ còn 2 - vẫn phải chặn.
      physicalStockQty = 2;
      await expect(service.create('1', { ...dto, issuedQty: 5 }, 'user-1', null)).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.materialIssue.create).not.toHaveBeenCalled();
    });

    it('cho phép xuất khi tồn kho thật đủ, đúng bằng số cần xuất', async () => {
      physicalStockQty = 5;
      prisma.materialIssue.create.mockResolvedValue(issueRow);
      await expect(
        service.create('1', { ...dto, issuedQty: 5 }, 'user-1', null),
      ).resolves.toBeDefined();
    });

    describe('YC11 - lệnh gộp ưu tiên SKU cần sớm hơn', () => {
      const holdback = {
        qty: 8,
        holders: [
          {
            productionOrderId: '2',
            lenhCode: 'MY-313',
            deadline: new Date('2026-11-10T00:00:00+07:00'),
            qty: 8,
          },
        ],
      };

      it('chặn khi tồn khả dụng trừ phần chừa cho SKU sớm hơn không đủ, báo rõ lệnh đang được chừa', async () => {
        stockReservationsService.getAvailableQty.mockResolvedValueOnce(10);
        (loadSkuPriorityHoldback as jest.Mock).mockResolvedValueOnce(holdback);
        const err = await service.create('1', dto, 'user-1', null).catch((e: Error) => e);
        expect(err).toBeInstanceOf(ConflictException);
        expect((err as Error).message).toContain('đang chừa 8 cho lệnh MY-313');
        expect((err as Error).message).toContain('chỉ còn xuất được 2');
        expect(prisma.materialIssue.create).not.toHaveBeenCalled();
      });

      it('cho xuất phần dư sau khi chừa, hỏi đúng PI + vật tư + lệnh đang xuất', async () => {
        stockReservationsService.getAvailableQty.mockResolvedValueOnce(10);
        (loadSkuPriorityHoldback as jest.Mock).mockResolvedValueOnce(holdback);
        prisma.materialIssue.create.mockResolvedValue(issueRow);
        await expect(
          service.create('1', { ...dto, issuedQty: 2 }, 'user-1', null),
        ).resolves.toBeDefined();
        expect(loadSkuPriorityHoldback).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({ productionInvoiceId: 500n, materialId: 30n }),
        );
      });
    });

    it('khoá dòng stock_quant bằng FOR UPDATE trước khi đọc tồn (chặn race giữa 2 lệnh SX khác nhau)', async () => {
      prisma.materialIssue.create.mockResolvedValue(issueRow);
      await service.create('1', dto, 'user-1', null);

      expect(prisma.$queryRaw).toHaveBeenCalled();
      // 2026-09-03: $queryRaw giờ cũng nhận call của assertItemPiHasActiveFloorLocked() (FOR UPDATE
      // lên production_orders) chạy TRƯỚC - lọc đúng call chứa "stock_quant" thay vì giả định [0].
      const rawCall = prisma.$queryRaw.mock.calls

        .map(([strings]) => strings as TemplateStringsArray)
        .find((strings) => strings.join('').includes('stock_quant'))!;
      expect(rawCall.join('')).toContain('FOR UPDATE');
      // K1 (16/11): chỉ đọc ô độ dài 0 / quy cách rỗng - cùng ô ghi sổ.
      expect(rawCall.join('')).toContain(`"stockLengthMm" = 0 AND "spec" = ''`);
      expect(rawCall.join('')).toContain('stock_quant');
    });

    it('dùng getAvailableQty() (trừ giữ chỗ chuyển kho) thay vì tồn thô - vật tư đang bị giữ chỗ vẫn bị chặn dù tồn thô đủ', async () => {
      physicalStockQty = 100; // tồn thô dư dả...
      stockReservationsService.getAvailableQty.mockResolvedValue(3); // ...nhưng khả dụng chỉ còn 3 (đang chuyển kho)
      await expect(service.create('1', { ...dto, issuedQty: 5 }, 'user-1', null)).rejects.toThrow(
        ConflictException,
      );
      expect(stockReservationsService.getAvailableQty).toHaveBeenCalledWith(
        expect.anything(),
        2n,
        30n,
        100,
        undefined,
        500n, // PI đang xuất - chỉ trừ giữ chỗ của PI KHÁC
      );
    });

    // 2026-09-23: ConsumableMaterialPurchaseService giờ giữ chỗ (StockReservation) phần tồn dùng để
    // che phủ demand lúc tính đề xuất mua - create() phải "trả nợ" giữ chỗ đó khi xưởng thực xuất,
    // nếu không phần chưa tiêu sẽ bị getAvailableQty() coi là "vẫn đang giữ" mãi mãi dù vật lý đã
    // rời kho. Best-effort (KHÔNG chặn ghi sổ) - xem doc comment drainPoolBestEffort().
    it('rút giữ chỗ (best-effort) sau khi ghi ledger, đúng productionInvoiceId tra từ productionInvoiceItem', async () => {
      prisma.materialIssue.create.mockResolvedValue(issueRow);

      await service.create('1', dto, 'user-1', null);

      expect(stockReservationsService.drainPoolBestEffort).toHaveBeenCalledWith(expect.anything(), {
        productionInvoiceId: 500n,
        materialId: 30n,
        qty: 5,
        warehouseId: 2n,
      });
    });

    it('không ném lỗi dù drainPoolBestEffort thất bại/pool rỗng - ghi sổ đã xong trước đó', async () => {
      prisma.materialIssue.create.mockResolvedValue(issueRow);
      stockReservationsService.drainPoolBestEffort.mockResolvedValue(undefined); // no-op, không throw

      await expect(service.create('1', dto, 'user-1', null)).resolves.toBeDefined();
    });
  });

  describe('create - QLSX "Bắt đầu" gate (assertPiHasActiveFloor, 2026-08-31)', () => {
    const dto = { stage: MfgStage.HAN, materialId: '30', issuedQty: 5 };

    it('ném ConflictException khi PI của order chưa có SKU nào ACTIVE', async () => {
      prisma.productionOrder.findFirst.mockResolvedValue(null);
      // 10/12/2026: cổng đọc thêm danh sách lệnh khi bị chặn (lệnh huỷ hết báo câu riêng).
      (prisma.productionOrder as unknown as { findMany?: jest.Mock }).findMany ??= jest
        .fn()
        .mockResolvedValue([]);

      await expect(service.create('1', dto, 'user-1', null)).rejects.toThrow(ConflictException);
      expect(prisma.productionInvoiceItem.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { id: 20n },
        select: expect.objectContaining({
          productionInvoiceId: true,
          cancelledAt: true,
        }) as unknown,
      });
      expect(prisma.materialIssue.create).not.toHaveBeenCalled();
    });

    // 18/12/2026 (B-P10-L4): lệnh gộp, PI còn SKU khác đang chạy nhưng CHÍNH SKU này tạm dừng -> chặn xuất vật tư mới.
    it('ném ConflictException câu "đang tạm dừng" khi SKU này PAUSED dù PI còn SKU khác ACTIVE', async () => {
      prisma.productionOrder.findFirst.mockResolvedValue({ id: 999n });
      prisma.productionInvoiceItem.findUniqueOrThrow.mockResolvedValue({
        productionInvoiceId: 500n,
        cancelledAt: null,
        lsxCode: 'MY-313',
        mfgProduct: { factoryCode: 'GHE-X' },
        productionInvoice: { code: 'PI-9' },
        productionOrder: { floorStage: 'PAUSED' },
      });

      await expect(service.create('1', dto, 'user-1', null)).rejects.toThrow(
        'SKU GHE-X của lệnh MY-313 đang tạm dừng - QLSX bấm "Tiếp tục" rồi mới làm được.',
      );
      expect(prisma.materialIssue.create).not.toHaveBeenCalled();
    });

    // 18/12/2026: xác nhận phiếu XK đã lập (IssueSlipsService) truyền skuGate:false; lập phiếu mới vẫn bị chặn (test trên).
    it('prepareIssue với { skuGate: false } cho SKU PAUSED thì qua; không truyền thì 409', async () => {
      prisma.productionOrder.findFirst.mockResolvedValue({ id: 999n });
      prisma.productionInvoiceItem.findUniqueOrThrow.mockResolvedValue({
        productionInvoiceId: 500n,
        cancelledAt: null,
        lsxCode: 'MY-313',
        mfgProduct: { factoryCode: 'GHE-X' },
        productionInvoice: { code: 'PI-9' },
        productionOrder: { floorStage: 'PAUSED' },
      });
      await expect(service.prepareIssue('1', dto, null)).rejects.toThrow('đang tạm dừng');
      await expect(service.prepareIssue('1', dto, null, { skuGate: false })).resolves.toBeDefined();
    });

    it('SKU PAUSED nhưng ký nhận phiếu ĐÃ xuất thì vẫn qua (miễn kiểm theo SKU)', async () => {
      prisma.productionOrder.findFirst.mockResolvedValue({ id: 999n });
      prisma.productionInvoiceItem.findUniqueOrThrow.mockResolvedValue({
        productionInvoiceId: 500n,
        cancelledAt: null,
        lsxCode: 'MY-313',
        mfgProduct: { factoryCode: 'GHE-X' },
        productionInvoice: { code: 'PI-9' },
        productionOrder: { floorStage: 'PAUSED' },
      });
      prisma.materialIssue.findUnique.mockResolvedValue(issueRow);
      prisma.materialIssue.findUniqueOrThrow.mockResolvedValue(issueRow);

      await expect(service.receive('100', {}, 'user-2', null)).resolves.toBeDefined();
    });

    it('cho phép xuất khi chính SKU ACTIVE (PI có thêm SKU khác cũng ACTIVE)', async () => {
      prisma.productionOrder.findFirst.mockResolvedValue({ id: 999n }); // SKU khác trong cùng PI
      prisma.productionInvoiceItem.findUniqueOrThrow.mockResolvedValue({
        productionInvoiceId: 500n,
        cancelledAt: null,
        productionOrder: { floorStage: 'ACTIVE' }, // chính SKU này đang chạy
      });
      prisma.materialIssue.create.mockResolvedValue(issueRow);

      await expect(service.create('1', dto, 'user-1', null)).resolves.toBeDefined();
    });

    // 2026-09-03: assertItemPiHasActiveFloor() ở trên đọc TRƯỚC khi mở transaction (fast-path) -
    // không tự chốt được race QLSX bấm "Tạm dừng" đúng lúc giữa đọc và ghi.
    // assertItemPiHasActiveFloorLocked() (FOR UPDATE, chạy NGAY ĐẦU transaction) mới là nguồn đúng
    // cuối cùng - test này giả lập đúng race đó: pre-check thấy ACTIVE (findFirst mock không đổi)
    // nhưng câu SELECT FOR UPDATE bên trong transaction đọc lại thấy PAUSED.
    it('ném ConflictException khi race: pre-check thấy ACTIVE nhưng SELECT FOR UPDATE trong transaction đọc lại thấy PAUSED (TOCTOU)', async () => {
      prisma.$queryRaw.mockImplementation((strings: TemplateStringsArray) =>
        strings.join('').includes('production_orders')
          ? Promise.resolve([{ floorStage: 'PAUSED' }])
          : Promise.resolve([{ qty: { toNumber: () => physicalStockQty } }]),
      );

      await expect(service.create('1', dto, 'user-1', null)).rejects.toThrow(ConflictException);
      expect(prisma.materialIssue.create).not.toHaveBeenCalled();
    });
  });

  describe('receive', () => {
    beforeEach(() => {
      prisma.materialIssue.findUnique.mockResolvedValue(issueRow);
    });

    it('happy path - mfgRole null (quản lý) xác nhận nhận đủ như xuất', async () => {
      prisma.materialIssue.findUniqueOrThrow.mockResolvedValue({
        ...issueRow,
        status: MaterialIssueStatus.RECEIVED,
        receivedQty: { toNumber: () => 5 },
        receivedAt: new Date(),
        receivedById: 'user-2',
      });

      const result = await service.receive('100', {}, 'user-2', null);

      expect(prisma.materialIssue.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 100n, status: MaterialIssueStatus.ISSUED },
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest mock typing
          data: expect.objectContaining({
            status: MaterialIssueStatus.RECEIVED,
            receivedQty: 5,
            receivedById: 'user-2',
          }),
        }),
      );
      expect(result.status).toBe(MaterialIssueStatus.RECEIVED);
    });

    // Phase 3b, nhóm 7.5-ii, changelog 2026-09-25 mục 22.
    it('resolve MATERIAL_ISSUE_TO_TEAM sau khi tổ nhận xác nhận', async () => {
      prisma.materialIssue.findUniqueOrThrow.mockResolvedValue({
        ...issueRow,
        status: MaterialIssueStatus.RECEIVED,
      });

      await service.receive('100', {}, 'user-2', null);

      expect(notificationsService.resolve).toHaveBeenCalledWith({
        entityType: 'MATERIAL_ISSUE',
        entityId: '100',
        types: ['MATERIAL_ISSUE_TO_TEAM'],
      });
    });

    it('cho phép mfgRole khớp đúng stage (HAN)', async () => {
      prisma.materialIssue.findUniqueOrThrow.mockResolvedValue(issueRow);
      await expect(service.receive('100', {}, 'user-2', MfgRole.HAN)).resolves.toBeDefined();
    });

    it('ném ForbiddenException khi mfgRole không khớp stage (SON xác nhận đợt HAN)', async () => {
      await expect(service.receive('100', {}, 'user-2', MfgRole.SON)).rejects.toThrow(
        ForbiddenException,
      );
      expect(prisma.materialIssue.update).not.toHaveBeenCalled();
    });

    it('ném ConflictException khi đợt không còn ở trạng thái ISSUED', async () => {
      prisma.materialIssue.findUnique.mockResolvedValue({
        ...issueRow,
        status: MaterialIssueStatus.RECEIVED,
      });
      const err = await service.receive('100', {}, 'user-2', null).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).message).toBe(ALREADY_RECEIVED_TEXT);
      expect(prisma.materialIssue.updateMany).not.toHaveBeenCalled();
    });

    // Trung bình, audit toàn diện 09/09/2026: trước đây update() ghi thẳng không kèm điều kiện
    // status - 2 request receive() gần như đồng thời cho cùng 1 đợt (double-click, mạng chập chờn
    // tự gửi lại) đều đọc thấy ISSUED rồi cùng "thắng", request sau ghi đè âm thầm receivedQty/
    // receivedAt/receivedById của request trước. Cùng idiom WarehouseTransfersService.confirm().
    it('ném ConflictException khi request khác đã xác nhận nhận trong lúc xử lý (race guard)', async () => {
      prisma.materialIssue.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('not found', {
          code: 'P2025',
          clientVersion: 'test',
        }),
      );

      await expect(service.receive('100', {}, 'user-2', null)).rejects.toThrow(
        ALREADY_RECEIVED_TEXT,
      );
      expect(prisma.materialIssue.findUniqueOrThrow).not.toHaveBeenCalled();
    });

    it('nhận thiếu (receivedQty < issuedQty) - hợp lệ', async () => {
      prisma.materialIssue.findUniqueOrThrow.mockResolvedValue(issueRow);
      await expect(
        service.receive('100', { receivedQty: 3 }, 'user-2', null),
      ).resolves.toBeDefined();
      expect(prisma.materialIssue.update).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest mock typing
          data: expect.objectContaining({ receivedQty: 3 }),
        }),
      );
    });

    it('ném BadRequestException khi receivedQty vượt quá issuedQty', async () => {
      await expect(service.receive('100', { receivedQty: 6 }, 'user-2', null)).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.materialIssue.update).not.toHaveBeenCalled();
    });

    it('ném ConflictException khi PI đã bị QLSX "Tạm dừng"/"Kết thúc" (assertItemPiHasActiveFloor, 2026-09-01)', async () => {
      prisma.productionOrder.findFirst.mockResolvedValue(null);
      // 10/12/2026: cổng đọc thêm danh sách lệnh khi bị chặn (lệnh huỷ hết báo câu riêng).
      (prisma.productionOrder as unknown as { findMany?: jest.Mock }).findMany ??= jest
        .fn()
        .mockResolvedValue([]);

      await expect(service.receive('100', {}, 'user-2', null)).rejects.toThrow(ConflictException);
      expect(prisma.materialIssue.update).not.toHaveBeenCalled();
    });
  });

  describe('getIssuePlan', () => {
    it('T3-05: thủ kho bị gắn 1 kho chỉ thấy vật tư kho đó xuất được; không gắn kho thấy hết', async () => {
      const other = { id: 31n, code: 'DAY-HAN', name: 'Dây hàn', warehouseId: 8n };
      prisma.consumableBom.findMany.mockResolvedValue([
        { ...consumableBomRow, material: { ...material, warehouseId: 2n } },
        {
          ...consumableBomRow,
          materialId: 31n,
          material: { ...other, warehouse: { id: 8n, code: 'kho-son' } },
        },
      ]);

      const scoped = await service.getIssuePlan('1', 'vat-tu-tp');
      expect(scoped.map((r) => r.materialId)).toEqual(['30']);
      expect(await service.getIssuePlan('1', null)).toHaveLength(2);
    });

    it('28/12: vật tư xuất dùng chung không hiện trong kế hoạch xuất theo lệnh', async () => {
      prisma.consumableBom.findMany.mockResolvedValue([
        { ...consumableBomRow, material: { ...material, sharedIssue: true } },
      ]);
      expect(await service.getIssuePlan('1')).toEqual([]);
    });

    it('chưa xuất gì vẫn trả về 1 dòng với remainingToIssue = requiredQty', async () => {
      prisma.consumableBom.findMany.mockResolvedValue([{ ...consumableBomRow, material }]);

      const result = await service.getIssuePlan('1');
      expect(result).toHaveLength(1);
      expect(result[0].requiredQty).toBe(30);
      expect(result[0].issuedQty).toBe(0);
      expect(result[0].remainingToIssue).toBe(30);
    });

    it('tính đúng issuedQty cộng dồn nhiều đợt cùng (stage, material)', async () => {
      prisma.consumableBom.findMany.mockResolvedValue([{ ...consumableBomRow, material }]);
      prisma.materialIssue.findMany.mockResolvedValue([
        { stage: MfgStage.HAN, materialId: 30n, issuedQty: { toNumber: () => 5 } },
        { stage: MfgStage.HAN, materialId: 30n, issuedQty: { toNumber: () => 8 } },
      ]);

      const result = await service.getIssuePlan('1');
      expect(result[0].issuedQty).toBe(13);
      expect(result[0].remainingToIssue).toBe(17);
    });

    it('tách riêng theo material khác nhau dù cùng stage', async () => {
      const material2 = { id: 31n, code: 'DAY-HAN', name: 'Dây hàn CO₂ Ø1.0' };
      prisma.consumableBom.findMany.mockResolvedValue([
        { ...consumableBomRow, material },
        { ...consumableBomRow, id: 2n, materialId: 31n, material: material2 },
      ]);
      prisma.materialIssue.findMany.mockResolvedValue([
        { stage: MfgStage.HAN, materialId: 30n, issuedQty: { toNumber: () => 5 } },
      ]);

      const result = await service.getIssuePlan('1');
      expect(result).toHaveLength(2);
      const row1 = result.find((r) => r.materialId === '30');
      const row2 = result.find((r) => r.materialId === '31');
      expect(row1?.issuedQty).toBe(5);
      expect(row2?.issuedQty).toBe(0);
    });
  });
});
