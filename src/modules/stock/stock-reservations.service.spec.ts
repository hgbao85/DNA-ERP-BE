import { BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { StockReservationsService } from './stock-reservations.service';

const decimal = (n: number) => ({ toNumber: () => n });

/** Dòng CuttingProposal fixture cho loadPool() - neo vào 1 PO có `deadline` (materialDeadline). */
const proposalWithDeadline = (id: bigint, deadline: Date | null) => ({
  id,
  productionOrder: {
    productionInvoiceItem: {
      materialDeadline: deadline,
      stages: [],
      productionInvoice: { deadline: null },
    },
  },
});

describe('StockReservationsService', () => {
  let service: StockReservationsService;
  let prisma: {
    stockReservation: {
      findUnique: jest.Mock;
      findMany: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
    cuttingProposal: { findMany: jest.Mock };
    warehouseTransferReservation: { findMany: jest.Mock };
    warehouse: { findMany: jest.Mock };
    productionOrder: { findMany: jest.Mock };
    productionInvoiceItem: { count: jest.Mock };
    material: { findUnique: jest.Mock };
    $queryRaw: jest.Mock;
  };

  beforeEach(() => {
    prisma = {
      stockReservation: {
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      // loadPool() chỉ gọi tới khi pool có >1 dòng (xem test riêng) - mặc định rỗng, vô hại cho
      // mọi test pool có 0-1 dòng.
      cuttingProposal: { findMany: jest.fn().mockResolvedValue([]) },
      warehouseTransferReservation: { findMany: jest.fn().mockResolvedValue([]) },
      warehouse: { findMany: jest.fn().mockResolvedValue([]) },
      productionOrder: { findMany: jest.fn().mockResolvedValue([{ floorStage: 'ACTIVE' }]) },
      // SKU chưa huỷ mà chưa có lệnh sản xuất.
      productionInvoiceItem: { count: jest.fn().mockResolvedValue(0) },
      material: { findUnique: jest.fn().mockResolvedValue({ code: 'SAT-30' }) },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    service = new StockReservationsService(prisma as unknown as PrismaServiceType);
  });

  describe('reserve', () => {
    it('tạo dòng giữ chỗ mới khi chưa từng gọi cho (refType, refId, materialId) này', async () => {
      prisma.stockReservation.create.mockResolvedValue({ id: 1n, quantity: decimal(5) });

      const result = await service.reserve(
        { warehouseId: 800n, materialId: 30n, qty: 5, refType: 'CUTTING_PROPOSAL', refId: '22' },
        prisma as unknown as PrismaTx,
      );

      expect(prisma.stockReservation.create).toHaveBeenCalledWith({
        data: {
          warehouseId: 800n,
          materialId: 30n,
          quantity: 5,
          refType: 'CUTTING_PROPOSAL',
          refId: '22',
          productionInvoiceId: undefined,
          note: undefined,
          createdById: undefined,
          idempotencyKey: 'CUTTING_PROPOSAL:22:material:30',
          stockLengthMm: 0,
          spec: '',
        },
      });
      expect(result.id).toBe(1n);
      expect(result.quantity.toNumber()).toBe(5);
    });

    // CS2 review IT 21/11: khoá không có chiều dài -> lần giữ chỗ thứ 2 cùng vật tư (cây lẻ + cây mua) trả lại dòng lần 1, mất phần giữ.
    it('lengthKeyed: cùng nguồn giữ 2 chiều dài cùng vật tư = 2 dòng riêng (cây mua giữ khoá cũ, cây lẻ có đuôi chiều dài)', async () => {
      const rows = new Map<
        string,
        { id: bigint; quantity: unknown; status: string; consumedQty: unknown }
      >();
      prisma.stockReservation.findUnique.mockImplementation(
        ({ where }: { where: { idempotencyKey: string } }) =>
          Promise.resolve(rows.get(where.idempotencyKey) ?? null),
      );
      let nextId = 1n;
      prisma.stockReservation.create.mockImplementation(
        ({ data }: { data: { idempotencyKey: string; quantity: number } }) => {
          const row = {
            id: nextId++,
            quantity: decimal(data.quantity),
            status: 'ACTIVE',
            consumedQty: decimal(0),
          };
          rows.set(data.idempotencyKey, row);
          return Promise.resolve(row);
        },
      );
      const base = {
        warehouseId: 6n,
        materialId: 33n,
        refType: 'CUTTING_PROPOSAL' as const,
        refId: '90',
      };

      const leftover = await service.reserve(
        { ...base, qty: 1, stockLengthMm: 5800, lengthKeyed: true },
        prisma as unknown as PrismaTx,
      );
      const purchase = await service.reserve(
        { ...base, qty: 2, stockLengthMm: 6000, lengthKeyed: false },
        prisma as unknown as PrismaTx,
      );

      expect(prisma.stockReservation.create).toHaveBeenCalledTimes(2);
      expect(leftover.id).not.toBe(purchase.id);
      expect([...rows.keys()]).toEqual([
        'CUTTING_PROPOSAL:90:material:33:len:5800',
        'CUTTING_PROPOSAL:90:material:33',
      ]);
      expect(purchase.quantity.toNumber()).toBe(2);
    });

    it('lưu đúng stockLengthMm khi caller truyền vào (audit chiều dài đã chốt)', async () => {
      prisma.stockReservation.create.mockResolvedValue({ id: 1n, quantity: decimal(5) });

      await service.reserve(
        {
          warehouseId: 800n,
          materialId: 30n,
          qty: 5,
          refType: 'CUTTING_PROPOSAL',
          refId: '22',
          stockLengthMm: 5900,
        },
        prisma as unknown as PrismaTx,
      );

      expect(prisma.stockReservation.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ stockLengthMm: 5900 }) as unknown,
      });
    });

    // L5 (2026-08-26): productionInvoiceId đi kèm dòng giữ chỗ ngay từ lúc tạo - đây là thứ
    // loadPool()/creditPool()/drainPool() dùng để gộp nhiều dòng CUTTING_PROPOSAL (nhiều SKU)
    // của CÙNG 1 PI thành 1 pool.
    it('lưu kèm productionInvoiceId khi caller truyền vào', async () => {
      prisma.stockReservation.create.mockResolvedValue({ id: 1n, quantity: decimal(5) });

      await service.reserve(
        {
          warehouseId: 800n,
          materialId: 30n,
          qty: 5,
          refType: 'CUTTING_PROPOSAL',
          refId: '22',
          productionInvoiceId: 50n,
        },
        prisma as unknown as PrismaTx,
      );

      expect(prisma.stockReservation.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ productionInvoiceId: 50n }) as unknown,
      });
    });

    // Idempotent - gọi lại (retry mất mạng) với đúng (refType, refId, materialId) phải trả về
    // dòng ĐÃ TẠO, không cộng dồn/tạo trùng - khác hẳn creditPool() (cố ý cộng dồn).
    it('idempotent - gọi lại không tạo trùng, trả về dòng cũ nguyên vẹn', async () => {
      prisma.stockReservation.findUnique.mockResolvedValue({ id: 1n, quantity: decimal(5) });

      const result = await service.reserve(
        { warehouseId: 800n, materialId: 30n, qty: 5, refType: 'CUTTING_PROPOSAL', refId: '22' },
        prisma as unknown as PrismaTx,
      );

      expect(prisma.stockReservation.create).not.toHaveBeenCalled();
      expect(prisma.stockReservation.update).not.toHaveBeenCalled();
      expect(result.id).toBe(1n);
      expect(result.quantity.toNumber()).toBe(5);
    });

    it('K2 16/11: dòng cùng khoá đã nhả -> mở lại ACTIVE với số mới (không thấp hơn phần đã tiêu), không trả dòng nhả như đang giữ', async () => {
      prisma.stockReservation.findUnique.mockResolvedValue({
        id: 1n,
        quantity: decimal(5),
        consumedQty: decimal(2),
        status: 'RELEASED',
      });
      prisma.stockReservation.update.mockResolvedValue({ id: 1n, quantity: decimal(8) });

      const result = await service.reserve(
        { warehouseId: 800n, materialId: 30n, qty: 8, refType: 'CUTTING_PROPOSAL', refId: '22' },
        prisma as unknown as PrismaTx,
      );

      expect(prisma.stockReservation.update).toHaveBeenCalledWith({
        where: { id: 1n },
        data: { quantity: 8, status: 'ACTIVE', releasedAt: null },
      });
      expect(prisma.stockReservation.create).not.toHaveBeenCalled();
      expect(result.quantity.toNumber()).toBe(8);

      // Số mới thấp hơn phần đã tiêu -> giữ đúng phần đã tiêu.
      prisma.stockReservation.update.mockClear();
      await service.reserve(
        { warehouseId: 800n, materialId: 30n, qty: 1, refType: 'CUTTING_PROPOSAL', refId: '22' },
        prisma as unknown as PrismaTx,
      );
      expect(prisma.stockReservation.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ quantity: 2 }) as unknown }),
      );
    });

    it('ném BadRequestException nếu qty <= 0', async () => {
      await expect(
        service.reserve(
          { warehouseId: 800n, materialId: 30n, qty: 0, refType: 'CUTTING_PROPOSAL', refId: '22' },
          prisma as unknown as PrismaTx,
        ),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.stockReservation.create).not.toHaveBeenCalled();
    });
  });

  describe('reserveOrAdjust (2026-09-23, ConsumableMaterialPurchaseService/PieceMaterialYieldPurchaseService - refId ỔN ĐỊNH qua nhiều lần gọi lại)', () => {
    it('chưa có dòng nào - tạo mới (giống reserve()), no-op nếu qty<=0', async () => {
      prisma.stockReservation.create.mockResolvedValue({ id: 1n, quantity: decimal(5) });

      await service.reserveOrAdjust(prisma as unknown as PrismaTx, {
        warehouseId: 800n,
        materialId: 30n,
        qty: 5,
        refType: 'CONSUMABLE_MATERIAL_PURCHASE',
        refId: '7',
      });

      expect(prisma.stockReservation.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ quantity: 5 }) as unknown,
      });
    });

    it('qty<=0 và chưa có dòng nào - không tạo gì cả', async () => {
      await service.reserveOrAdjust(prisma as unknown as PrismaTx, {
        warehouseId: 800n,
        materialId: 30n,
        qty: 0,
        refType: 'CONSUMABLE_MATERIAL_PURCHASE',
        refId: '7',
      });

      expect(prisma.stockReservation.create).not.toHaveBeenCalled();
    });

    it('đã có dòng - cập nhật quantity sang giá trị mới (KHÔNG cộng dồn như creditPool)', async () => {
      prisma.stockReservation.findUnique.mockResolvedValue({
        id: 900n,
        warehouseId: 800n,
        quantity: decimal(50),
        consumedQty: decimal(0),
      });

      await service.reserveOrAdjust(prisma as unknown as PrismaTx, {
        warehouseId: 800n,
        materialId: 30n,
        qty: 70,
        refType: 'CONSUMABLE_MATERIAL_PURCHASE',
        refId: '7',
      });

      expect(prisma.stockReservation.update).toHaveBeenCalledWith({
        where: { id: 900n },
        data: { quantity: 70 },
      });
      expect(prisma.stockReservation.create).not.toHaveBeenCalled();
    });

    it('rà soát 14/11 CK2: khoá có kho - lần tính ở kho khác KHÔNG chuyển dòng cũ, tạo dòng riêng ở kho đang tính', async () => {
      prisma.stockReservation.create.mockResolvedValue({ id: 2n, quantity: decimal(50) });

      await service.reserveOrAdjust(prisma as unknown as PrismaTx, {
        warehouseId: 800n,
        materialId: 30n,
        qty: 50,
        refType: 'CONSUMABLE_MATERIAL_PURCHASE',
        refId: '7',
      });

      expect(prisma.stockReservation.findUnique).toHaveBeenCalledWith({
        where: { idempotencyKey: 'CONSUMABLE_MATERIAL_PURCHASE:7:material:30:wh:800' },
      });
      expect(prisma.stockReservation.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          warehouseId: 800n,
          quantity: 50,
          idempotencyKey: 'CONSUMABLE_MATERIAL_PURCHASE:7:material:30:wh:800',
        }) as unknown,
      });
      expect(prisma.stockReservation.update).not.toHaveBeenCalled();
    });

    it('dòng cùng khoá đã nhả (PI xong rồi tính lại) mà cần giữ thêm - mở lại thay vì tạo trùng khoá', async () => {
      prisma.stockReservation.findUnique.mockResolvedValue({
        id: 900n,
        warehouseId: 800n,
        status: 'RELEASED',
        quantity: decimal(20),
        consumedQty: decimal(20),
      });

      await service.reserveOrAdjust(prisma as unknown as PrismaTx, {
        warehouseId: 800n,
        materialId: 30n,
        qty: 25,
        refType: 'CONSUMABLE_MATERIAL_PURCHASE',
        refId: '7',
      });

      expect(prisma.stockReservation.update).toHaveBeenCalledWith({
        where: { id: 900n },
        data: { quantity: 25, status: 'ACTIVE', releasedAt: null },
      });
      expect(prisma.stockReservation.create).not.toHaveBeenCalled();
    });

    it('KHÔNG BAO GIỜ đặt quantity thấp hơn consumedQty đã tiêu (demand giảm xuống dưới phần đã xuất thật)', async () => {
      prisma.stockReservation.findUnique.mockResolvedValue({
        id: 900n,
        warehouseId: 800n,
        quantity: decimal(50),
        consumedQty: decimal(30), // đã xuất thật 30
      });

      await service.reserveOrAdjust(prisma as unknown as PrismaTx, {
        warehouseId: 800n,
        materialId: 30n,
        qty: 10, // demand mới thấp hơn cả phần đã tiêu
        refType: 'CONSUMABLE_MATERIAL_PURCHASE',
        refId: '7',
      });

      expect(prisma.stockReservation.update).toHaveBeenCalledWith({
        where: { id: 900n },
        data: { quantity: 30 }, // clamp về floor=consumedQty, không phải 10
      });
    });

    it('quantity không đổi - không gọi update() thừa', async () => {
      prisma.stockReservation.findUnique.mockResolvedValue({
        id: 900n,
        warehouseId: 800n,
        quantity: decimal(50),
        consumedQty: decimal(0),
      });

      await service.reserveOrAdjust(prisma as unknown as PrismaTx, {
        warehouseId: 800n,
        materialId: 30n,
        qty: 50,
        refType: 'CONSUMABLE_MATERIAL_PURCHASE',
        refId: '7',
      });

      expect(prisma.stockReservation.update).not.toHaveBeenCalled();
    });
  });

  describe('releaseOwnHoldsForRecompute (rà soát 14/11 MH1) - co giữ chỗ của CHÍNH PI trước khi tính lại 1 nguồn mua', () => {
    const input = {
      refType: 'CONSUMABLE_MATERIAL_PURCHASE' as const,
      refId: '7',
      productionInvoiceId: 7n,
      materialId: 30n,
      warehouseId: 800n,
    };
    const row = (
      id: bigint,
      refType: string,
      refId: string,
      warehouseId: bigint,
      quantity: number,
      consumedQty: number,
      status = 'ACTIVE',
    ) => ({
      id,
      refType,
      refId,
      warehouseId,
      quantity: decimal(quantity),
      consumedQty: decimal(consumedQty),
      status,
    });

    it('dòng đã nhả lúc Kết thúc (RELEASED): phần đã xuất vẫn tính là đã có, không co, không tính đang chuyển', async () => {
      prisma.warehouse.findMany.mockResolvedValue([
        { id: 800n, kind: 'PHOI', workshopId: 2n },
        { id: 801n, kind: 'PHOI', workshopId: 1n },
      ]);
      prisma.$queryRaw.mockResolvedValue([
        row(900n, 'CONSUMABLE_MATERIAL_PURCHASE', '7', 800n, 50, 15, 'RELEASED'),
        row(901n, 'PRODUCTION_INVOICE', '7', 801n, 60, 5, 'RELEASED'),
      ]);

      const result = await service.releaseOwnHoldsForRecompute(
        prisma as unknown as PrismaTx,
        input,
      );

      expect(prisma.stockReservation.update).not.toHaveBeenCalled();
      expect(result).toEqual({ ownConsumedQty: 20, sourceConsumedQty: 15, inTransitQty: 0 });
    });

    it('chưa có dòng nào - no-op, đã tiêu = 0', async () => {
      const result = await service.releaseOwnHoldsForRecompute(
        prisma as unknown as PrismaTx,
        input,
      );

      expect(result).toEqual({ ownConsumedQty: 0, sourceConsumedQty: 0, inTransitQty: 0 });
      expect(prisma.stockReservation.update).not.toHaveBeenCalled();
    });

    it('co CẢ dòng của nguồn lẫn dòng "của cả lệnh" (hàng mua về) cùng kho về phần đã tiêu, trả tổng đã tiêu', async () => {
      prisma.$queryRaw.mockResolvedValue([
        row(900n, 'CONSUMABLE_MATERIAL_PURCHASE', '7', 800n, 50, 15),
        row(901n, 'PRODUCTION_INVOICE', '7', 800n, 60, 5),
      ]);

      const result = await service.releaseOwnHoldsForRecompute(
        prisma as unknown as PrismaTx,
        input,
      );

      expect(prisma.stockReservation.update).toHaveBeenCalledWith({
        where: { id: 900n },
        data: { quantity: 15 },
      });
      expect(prisma.stockReservation.update).toHaveBeenCalledWith({
        where: { id: 901n },
        data: { quantity: 5 },
      });
      expect(result).toEqual({ ownConsumedQty: 20, sourceConsumedQty: 15, inTransitQty: 0 });
    });

    it('dòng "của cả lệnh" ở KHO KHÁC (sau đổi xưởng) giữ nguyên, nhưng phần đã tiêu của nó vẫn tính là đã có', async () => {
      prisma.$queryRaw.mockResolvedValue([row(901n, 'PRODUCTION_INVOICE', '7', 801n, 60, 10)]);

      const result = await service.releaseOwnHoldsForRecompute(
        prisma as unknown as PrismaTx,
        input,
      );

      expect(prisma.stockReservation.update).not.toHaveBeenCalled();
      expect(result).toEqual({ ownConsumedQty: 10, sourceConsumedQty: 0, inTransitQty: 0 });
    });

    it('rà soát 14/11 CK2: hàng của PI giữ ở kho Phôi CÙNG LOẠI xưởng khác (lệnh vừa đổi xưởng) để nguyên, trả về là "đang chuyển tới"', async () => {
      prisma.warehouse.findMany.mockResolvedValue([
        { id: 800n, kind: 'PHOI', workshopId: 2n },
        { id: 801n, kind: 'PHOI', workshopId: 1n },
      ]);
      prisma.$queryRaw.mockResolvedValue([
        row(900n, 'CONSUMABLE_MATERIAL_PURCHASE', '7', 801n, 50, 10),
        row(901n, 'PRODUCTION_INVOICE', '7', 801n, 20, 0),
      ]);

      const result = await service.releaseOwnHoldsForRecompute(
        prisma as unknown as PrismaTx,
        input,
      );

      expect(prisma.stockReservation.update).not.toHaveBeenCalled();
      expect(result).toEqual({ ownConsumedQty: 10, sourceConsumedQty: 0, inTransitQty: 60 });
    });

    it('dòng của nguồn ở kho khác KHÔNG phải Phôi/Hàn cùng loại (vd đổi kho thành phẩm): co về đã tiêu như trước, không tính đang chuyển', async () => {
      prisma.warehouse.findMany.mockResolvedValue([
        { id: 800n, kind: 'THANH_PHAM', workshopId: null },
        { id: 802n, kind: 'THANH_PHAM', workshopId: null },
      ]);
      prisma.$queryRaw.mockResolvedValue([
        row(900n, 'CONSUMABLE_MATERIAL_PURCHASE', '7', 802n, 40, 5),
        row(901n, 'PRODUCTION_INVOICE', '7', 802n, 20, 0),
      ]);

      const result = await service.releaseOwnHoldsForRecompute(
        prisma as unknown as PrismaTx,
        input,
      );

      expect(prisma.stockReservation.update).toHaveBeenCalledTimes(1);
      expect(prisma.stockReservation.update).toHaveBeenCalledWith({
        where: { id: 900n },
        data: { quantity: 5 },
      });
      expect(result).toEqual({ ownConsumedQty: 5, sourceConsumedQty: 0, inTransitQty: 0 });
    });

    it('đã ở floor rồi - không gọi update() thừa', async () => {
      prisma.$queryRaw.mockResolvedValue([
        row(900n, 'CONSUMABLE_MATERIAL_PURCHASE', '7', 800n, 15, 15),
      ]);

      await service.releaseOwnHoldsForRecompute(prisma as unknown as PrismaTx, input);

      expect(prisma.stockReservation.update).not.toHaveBeenCalled();
    });
  });

  describe('getAvailableQty', () => {
    it('available = onHand khi không có gì đang giữ chỗ ở cả 2 bảng', async () => {
      const result = await service.getAvailableQty(prisma as unknown as PrismaTx, 800n, 30n, 20);
      expect(result).toBe(20);
    });

    it('trừ đúng phần CÒN GIỮ (quantity - consumedQty) của StockReservation ACTIVE, bỏ qua đã tiêu hết', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([
        { quantity: decimal(10), consumedQty: decimal(3) }, // còn giữ 7
        { quantity: decimal(5), consumedQty: decimal(5) }, // đã tiêu hết, không trừ thêm
      ]);
      const result = await service.getAvailableQty(prisma as unknown as PrismaTx, 800n, 30n, 20);
      expect(result).toBe(13); // 20 - 7
    });

    // Lỗ #6 (mục 13.4 changelog): PHẢI cộng cả 2 bảng, không chỉ StockReservation - nếu không,
    // cắt sắt và chuyển kho sẽ giành nhau cùng lô hàng mà không ai phát hiện.
    it('cộng CẢ HAI bảng giữ chỗ (StockReservation + WarehouseTransferReservation)', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([
        { quantity: decimal(10), consumedQty: decimal(0) },
      ]);
      prisma.warehouseTransferReservation.findMany.mockResolvedValue([{ quantity: decimal(4) }]);
      const result = await service.getAvailableQty(prisma as unknown as PrismaTx, 800n, 30n, 20);
      expect(result).toBe(6); // 20 - 10 - 4
    });

    it('không trả về âm khi giữ chỗ vượt quá onHand (ca dữ liệu lệch)', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([
        { quantity: decimal(30), consumedQty: decimal(0) },
      ]);
      const result = await service.getAvailableQty(prisma as unknown as PrismaTx, 800n, 30n, 20);
      expect(result).toBe(0);
    });

    // 2026-09-05: onHand do caller truyền vào đã tự khoá/lọc đúng bucket chiều dài rồi (xem
    // CuttingProposalsService.approve()) - phần trừ StockReservation ở đây PHẢI lọc khớp chiều dài
    // đó, không trộn giữ chỗ của chiều dài KHÁC vào (nếu không "available" sẽ bị trừ nhầm/thiếu).
    it('lọc StockReservation ĐÚNG bucket chiều dài truyền vào, không trộn chiều dài khác', async () => {
      await service.getAvailableQty(prisma as unknown as PrismaTx, 800n, 30n, 20, 6000);
      expect(prisma.stockReservation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ stockLengthMm: 6000 }) as unknown,
        }),
      );
    });

    it('không truyền stockLengthMm -> mặc định lọc bucket 0 (giữ nguyên hành vi cũ)', async () => {
      await service.getAvailableQty(prisma as unknown as PrismaTx, 800n, 30n, 20);
      expect(prisma.stockReservation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ stockLengthMm: 0 }) as unknown,
        }),
      );
    });

    // Chủ đích: warehouse-transfers chưa có input chiều dài (luôn ghi 0) - lọc riêng theo chiều dài
    // cụ thể sẽ làm ẩn mất phần nó đang giữ, cho cắt sắt và chuyển kho giành nhau cùng lô hàng.
    it('KHÔNG lọc WarehouseTransferReservation theo chiều dài dù gọi với stockLengthMm cụ thể', async () => {
      prisma.warehouseTransferReservation.findMany.mockResolvedValue([{ quantity: decimal(4) }]);
      const result = await service.getAvailableQty(
        prisma as unknown as PrismaTx,
        800n,
        30n,
        20,
        6000,
      );
      expect(result).toBe(16); // 20 - 4, vẫn trừ dù gọi với chiều dài 6000
      expect(prisma.warehouseTransferReservation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { warehouseId: 800n, materialId: 30n, status: 'ACTIVE', spec: '' },
        }),
      );
    });

    it('chỉ trừ giữ chỗ ĐÚNG quy cách đang tính (nệm khác quy cách là bucket riêng)', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([
        { quantity: decimal(6), consumedQty: decimal(0) },
      ]);
      prisma.warehouseTransferReservation.findMany.mockResolvedValue([{ quantity: decimal(1) }]);

      const result = await service.getAvailableQty(
        prisma as unknown as PrismaTx,
        800n,
        30n,
        10,
        undefined,
        undefined,
        'Đơn 450x450x50',
      );

      expect(result).toBe(3); // 10 - 6 - 1
      expect(prisma.stockReservation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ spec: 'Đơn 450x450x50' }) as unknown,
        }),
      );
      expect(prisma.warehouseTransferReservation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ spec: 'Đơn 450x450x50' }) as unknown,
        }),
      );
    });

    it('reserve với quy cách: khoá idempotency có đuôi quy cách (cùng nguồn+vật tư giữ được nhiều dòng)', async () => {
      prisma.stockReservation.create.mockResolvedValue({ id: 2n, quantity: decimal(3) });

      await service.reserve(
        {
          warehouseId: 800n,
          materialId: 30n,
          qty: 3,
          refType: 'CUTTING_PROPOSAL',
          refId: '22',
          spec: ' Đôi ',
        },
        prisma as unknown as PrismaTx,
      );

      expect(prisma.stockReservation.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          idempotencyKey: 'CUTTING_PROPOSAL:22:material:30:spec:Đôi',
          spec: 'Đôi',
        }) as unknown,
      });
    });

    // 2026-10-27: các luồng xuất vật tư (tiêu hao/đóng gói/vật tư thành phẩm/đan) truyền PI đang xuất -
    // chỉ giữ chỗ của PI KHÁC (hoặc không neo PI nào) bị trừ. Thay cho excludeRefTypes cũ (loại cả đề
    // xuất mua của MỌI PI nên PI khác lấy mất hàng; còn PRODUCTION_INVOICE không loại nên chính PI bị chặn).
    it('ownProductionInvoiceId - chỉ lọc giữ chỗ của PI KHÁC hoặc không neo PI nào (giữ chỗ của chính PI bị bỏ khỏi phép trừ)', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([
        { quantity: decimal(15), consumedQty: decimal(0) },
      ]);
      const result = await service.getAvailableQty(
        prisma as unknown as PrismaTx,
        800n,
        30n,
        20,
        undefined,
        500n,
      );
      expect(prisma.stockReservation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: [{ productionInvoiceId: null }, { productionInvoiceId: { not: 500n } }],
          }) as unknown,
        }),
      );
      // Mock không thực sự lọc theo where (giả lập DB thật) - phép trừ ở service dùng nguyên kết
      // quả mock trả về, test này chỉ xác nhận ĐÚNG where đã gửi đi cho Postgres tự lọc.
      expect(result).toBe(5); // 20 - 15
    });

    it('không truyền ownProductionInvoiceId -> KHÔNG thêm điều kiện PI (trừ MỌI giữ chỗ, giữ nguyên hành vi cũ)', async () => {
      await service.getAvailableQty(prisma as unknown as PrismaTx, 800n, 30n, 20);
      const [args] = prisma.stockReservation.findMany.mock.calls[0] as [
        { where: Record<string, unknown> },
      ];
      expect(args.where.OR).toBeUndefined();
      expect(args.where.productionInvoiceId).toBeUndefined();
    });
  });

  describe('getSharedIssueQty (28/12/2026 - vật tư xuất dùng chung)', () => {
    const txWith = (moving: number | null) => ({
      warehouseTransferReservation: {
        aggregate: jest.fn().mockResolvedValue({
          _sum: { quantity: moving == null ? null : { toNumber: () => moving } },
        }),
      },
    });
    it('chỉ trừ hàng đang trên phiếu chuyển kho, không đọc phần giữ theo lệnh', async () => {
      expect(await service.getSharedIssueQty(txWith(8) as never, 4n, 67n, 10)).toBe(2);
      expect(await service.getSharedIssueQty(txWith(null) as never, 4n, 67n, 10)).toBe(10);
      expect(await service.getSharedIssueQty(txWith(12) as never, 4n, 67n, 10)).toBe(0);
    });
  });

  describe('creditPool (L5, 2026-08-26 - thay topUpFromReceipt)', () => {
    // MUA1 rà soát 18/11: hàng nhận về LUÔN vào dòng PRODUCTION_INVOICE - dòng phương án cắt bị nhả cả khi "Tính lại" rồi
    // duyệt phương án mới, cộng vào đó thì mất luôn phần hàng vừa nhận (mua thiếu sắt).
    it('MUA1: pool có dòng phương án + dòng PI - cộng vào dòng PI, không đụng dòng phương án', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([
        {
          id: 900n,
          refType: 'CUTTING_PROPOSAL',
          refId: '22',
          warehouseId: 800n,
          quantity: decimal(30),
          consumedQty: decimal(0),
          stockLengthMm: 6000,
        },
        {
          id: 905n,
          refType: 'PRODUCTION_INVOICE',
          refId: '50',
          warehouseId: 800n,
          quantity: decimal(10),
          consumedQty: decimal(0),
          stockLengthMm: 6000,
        },
      ]);
      prisma.cuttingProposal.findMany.mockResolvedValue([]);

      await service.creditPool(prisma as unknown as PrismaTx, {
        productionInvoiceId: 50n,
        materialId: 30n,
        warehouseId: 800n,
        qty: 70,
      });

      expect(prisma.stockReservation.update).toHaveBeenCalledTimes(1);
      expect(prisma.stockReservation.update).toHaveBeenCalledWith({
        where: { id: 905n },
        data: { quantity: { increment: 70 } },
      });
      expect(prisma.stockReservation.create).not.toHaveBeenCalled();
    });

    it('MUA1: pool chỉ có dòng phương án - tạo dòng PI mới cùng ngăn chiều dài, KHÔNG cộng vào dòng phương án', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([
        {
          id: 900n,
          refType: 'CUTTING_PROPOSAL',
          refId: '22',
          warehouseId: 800n,
          quantity: decimal(30),
          consumedQty: decimal(0),
          stockLengthMm: 6000,
        },
      ]);
      prisma.cuttingProposal.findMany.mockResolvedValue([]);
      prisma.stockReservation.findUnique.mockResolvedValue(null);

      await service.creditPool(prisma as unknown as PrismaTx, {
        productionInvoiceId: 50n,
        materialId: 30n,
        warehouseId: 800n,
        qty: 70,
      });

      expect(prisma.stockReservation.update).not.toHaveBeenCalled();
      expect(prisma.stockReservation.create).toHaveBeenCalledWith({
        data: {
          warehouseId: 800n,
          materialId: 30n,
          productionInvoiceId: 50n,
          quantity: 70,
          refType: 'PRODUCTION_INVOICE',
          refId: '50',
          idempotencyKey: 'PRODUCTION_INVOICE:50:material:30:wh:800',
          stockLengthMm: 6000,
          spec: '',
        },
      });
    });

    // Ca hiếm: approve() không giữ chỗ gì cho vật tư này (consumeQty=0 lúc duyệt, phải mua 100%
    // nhu cầu) nên reserve() chưa từng chạy cho PI này - creditPool() phải tự tạo dòng mới, gắn
    // thẳng vào PI (không có cuttingProposalId cụ thể nào để gắn).
    it('pool rỗng - tạo dòng mới refType=PRODUCTION_INVOICE gắn thẳng vào PI', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([]);

      await service.creditPool(prisma as unknown as PrismaTx, {
        productionInvoiceId: 50n,
        materialId: 30n,
        warehouseId: 800n,
        qty: 5,
      });

      expect(prisma.stockReservation.create).toHaveBeenCalledWith({
        data: {
          warehouseId: 800n,
          materialId: 30n,
          productionInvoiceId: 50n,
          quantity: 5,
          refType: 'PRODUCTION_INVOICE',
          refId: '50',
          idempotencyKey: 'PRODUCTION_INVOICE:50:material:30:wh:800',
          stockLengthMm: 0,
          spec: '',
        },
      });
    });

    // Lỗi 2026-10-28: dòng tạo mới luôn rơi về ngăn chiều dài 0 dù hàng sắt về ngăn 5080 -> giữ chỗ không khớp tồn thật.
    it('pool rỗng + có stockLengthMm - dòng mới mang đúng chiều dài cây', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([]);

      await service.creditPool(prisma as unknown as PrismaTx, {
        productionInvoiceId: 50n,
        materialId: 30n,
        warehouseId: 800n,
        qty: 5,
        stockLengthMm: 5080,
      });

      expect(prisma.stockReservation.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ stockLengthMm: 5080 }) as unknown,
      });
    });

    it('pool rỗng + có quy cách - dòng mới mang quy cách và khoá idempotency riêng theo quy cách', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([]);

      await service.creditPool(prisma as unknown as PrismaTx, {
        productionInvoiceId: 50n,
        materialId: 30n,
        warehouseId: 800n,
        qty: 5,
        spec: 'Đôi 870x450x50',
      });

      expect(prisma.stockReservation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ spec: 'Đôi 870x450x50' }) as unknown,
        }),
      );
      expect(prisma.stockReservation.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          spec: 'Đôi 870x450x50',
          idempotencyKey: 'PRODUCTION_INVOICE:50:material:30:spec:Đôi 870x450x50:wh:800',
        }) as unknown,
      });
    });

    it('rà soát 14/11 CK1: chỉ cộng vào dòng ở ĐÚNG kho nhận (lọc pool theo kho)', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([]);

      await service.creditPool(prisma as unknown as PrismaTx, {
        productionInvoiceId: 50n,
        materialId: 30n,
        warehouseId: 801n,
        qty: 5,
      });

      expect(prisma.stockReservation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ warehouseId: 801n }) as unknown,
        }),
      );
      expect(prisma.stockReservation.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          warehouseId: 801n,
          idempotencyKey: 'PRODUCTION_INVOICE:50:material:30:wh:801',
        }) as unknown,
      });
    });

    // K2 danh sách 16/11 - phần chiều dài (sửa 23/11/2026): hàng về chỉ cộng vào dòng PI cùng chiều dài.
    const piRowOf = (id: bigint, stockLengthMm: number) => ({
      id,
      refType: 'PRODUCTION_INVOICE',
      refId: '50',
      warehouseId: 800n,
      quantity: decimal(4),
      consumedQty: decimal(0),
      stockLengthMm,
    });

    it('chiều dài: dòng PI cùng chiều dài -> cộng vào dòng đó', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([piRowOf(905n, 6000)]);
      await service.creditPool(prisma as unknown as PrismaTx, {
        productionInvoiceId: 50n,
        materialId: 30n,
        warehouseId: 800n,
        qty: 2,
        stockLengthMm: 6000,
      });
      expect(prisma.stockReservation.update).toHaveBeenCalledWith({
        where: { id: 905n },
        data: { quantity: { increment: 2 } },
      });
      expect(prisma.stockReservation.create).not.toHaveBeenCalled();
    });

    it('chiều dài: dòng PI đang giữ chiều dài KHÁC -> tạo dòng mới khoá :len:, không cộng / ghi đè dòng kia', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([piRowOf(905n, 6000)]);
      prisma.stockReservation.findUnique.mockImplementation(
        ({ where }: { where: { idempotencyKey: string } }) =>
          Promise.resolve(
            where.idempotencyKey === 'PRODUCTION_INVOICE:50:material:30:wh:800'
              ? {
                  id: 905n,
                  status: 'ACTIVE',
                  stockLengthMm: 6000,
                  quantity: decimal(4),
                  consumedQty: decimal(0),
                }
              : null,
          ),
      );
      await service.creditPool(prisma as unknown as PrismaTx, {
        productionInvoiceId: 50n,
        materialId: 30n,
        warehouseId: 800n,
        qty: 3,
        stockLengthMm: 5850,
      });
      expect(prisma.stockReservation.update).not.toHaveBeenCalled();
      expect(prisma.stockReservation.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          quantity: 3,
          stockLengthMm: 5850,
          idempotencyKey: 'PRODUCTION_INVOICE:50:material:30:len:5850:wh:800',
        }) as unknown,
      });
    });

    it('chiều dài: dòng PI chiều dài 0 (không phân chiều dài) nhận mọi hàng như cũ', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([piRowOf(906n, 0)]);
      await service.creditPool(prisma as unknown as PrismaTx, {
        productionInvoiceId: 50n,
        materialId: 30n,
        warehouseId: 800n,
        qty: 1,
        stockLengthMm: 6000,
      });
      expect(prisma.stockReservation.update).toHaveBeenCalledWith({
        where: { id: 906n },
        data: { quantity: { increment: 1 } },
      });
    });

    it('chiều dài: khoá chung đã nhả nhưng của chiều dài khác -> mở lại dòng khoá :len:, không mở dòng chiều dài kia', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([]);
      prisma.stockReservation.findUnique.mockImplementation(
        ({ where }: { where: { idempotencyKey: string } }) =>
          Promise.resolve(
            where.idempotencyKey === 'PRODUCTION_INVOICE:50:material:30:wh:800'
              ? {
                  id: 905n,
                  status: 'RELEASED',
                  stockLengthMm: 6000,
                  quantity: decimal(4),
                  consumedQty: decimal(4),
                }
              : {
                  id: 907n,
                  status: 'RELEASED',
                  stockLengthMm: 5850,
                  quantity: decimal(2),
                  consumedQty: decimal(1),
                },
          ),
      );
      await service.creditPool(prisma as unknown as PrismaTx, {
        productionInvoiceId: 50n,
        materialId: 30n,
        warehouseId: 800n,
        qty: 3,
        stockLengthMm: 5850,
      });
      expect(prisma.stockReservation.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 907n },
          data: expect.objectContaining({ quantity: 4 }) as unknown,
        }),
      );
      expect(prisma.stockReservation.create).not.toHaveBeenCalled();
    });

    it('kho nhận đã có dòng "của cả lệnh" bị nhả (PI xong rồi vẫn nhận) - mở lại dòng đó, không tạo trùng khoá', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([]);
      prisma.stockReservation.findUnique.mockResolvedValue({
        id: 950n,
        status: 'RELEASED',
        quantity: decimal(12),
        consumedQty: decimal(10),
      });

      await service.creditPool(prisma as unknown as PrismaTx, {
        productionInvoiceId: 50n,
        materialId: 30n,
        warehouseId: 800n,
        qty: 5,
      });

      expect(prisma.stockReservation.update).toHaveBeenCalledWith({
        where: { id: 950n },
        data: { quantity: 15, status: 'ACTIVE', releasedAt: null },
      });
      expect(prisma.stockReservation.create).not.toHaveBeenCalled();
    });

    it('ném BadRequestException nếu qty <= 0', async () => {
      await expect(
        service.creditPool(prisma as unknown as PrismaTx, {
          productionInvoiceId: 50n,
          materialId: 30n,
          warehouseId: 800n,
          qty: 0,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.stockReservation.update).not.toHaveBeenCalled();
      expect(prisma.stockReservation.create).not.toHaveBeenCalled();
    });
  });

  describe('drainPool (L5, 2026-08-26 - thay lookup 1-dòng cố định trong SteelIssuesService)', () => {
    // `$queryRaw` giả lập ĐÚNG khoá-rồi-đọc-lại thật (drainPool khoá TỪNG dòng bằng FOR UPDATE rồi
    // đọc lại quantity/consumedQty MỚI NHẤT, KHÔNG dùng số đã đọc ở loadPool - xem docstring). Mô
    // phỏng bằng cách tra lại đúng dòng theo id truyền vào template, dùng CHUNG dữ liệu với
    // findMany() vì test không mô phỏng ai khác ghi đè giữa 2 lần đọc.
    const mockRowLocks = (
      rows: {
        id: bigint;
        warehouseId: bigint;
        quantity: unknown;
        consumedQty: unknown;
        /** Trạng thái đọc lại SAU khoá (mặc định ACTIVE). */
        lockedStatus?: string;
      }[],
    ) => {
      const byId = new Map(rows.map((r) => [r.id, r]));
      prisma.$queryRaw.mockImplementation((..._args: unknown[]) => {
        const id = _args.find((a) => typeof a === 'bigint');
        const row = id != null ? byId.get(id) : undefined;
        return Promise.resolve(
          row
            ? [
                {
                  warehouseId: row.warehouseId,
                  quantity: row.quantity,
                  consumedQty: row.consumedQty,
                  status: row.lockedStatus ?? 'ACTIVE',
                },
              ]
            : [],
        );
      });
    };

    it('đua nhả giữ chỗ: loadPool thấy ACTIVE nhưng sau khoá dòng đã RELEASED -> coi còn 0, không rút vào dòng đã nhả', async () => {
      const rows = [
        {
          id: 901n,
          refType: 'CUTTING_PROPOSAL',
          refId: '23',
          warehouseId: 800n,
          quantity: decimal(10),
          consumedQty: decimal(2),
          lockedStatus: 'RELEASED',
        },
      ];
      prisma.stockReservation.findMany.mockResolvedValueOnce(rows).mockResolvedValue([]);
      mockRowLocks(rows);

      await expect(
        service.drainPool(prisma as unknown as PrismaTx, {
          productionInvoiceId: 50n,
          materialId: 30n,
          qty: 1,
          warehouseId: 800n,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.stockReservation.update).not.toHaveBeenCalled();
    });

    it('rút đủ từ 1 dòng duy nhất', async () => {
      const rows = [
        {
          id: 900n,
          refType: 'CUTTING_PROPOSAL',
          refId: '22',
          warehouseId: 800n,
          quantity: decimal(10),
          consumedQty: decimal(2),
        },
      ];
      prisma.stockReservation.findMany.mockResolvedValue(rows);
      mockRowLocks(rows);

      const result = await service.drainPool(prisma as unknown as PrismaTx, {
        productionInvoiceId: 50n,
        materialId: 30n,
        qty: 5,
        warehouseId: 800n,
      });

      expect(result.warehouseId).toBe(800n);
      expect(prisma.stockReservation.update).toHaveBeenCalledWith({
        where: { id: 900n },
        data: { consumedQty: { increment: 5 } },
      });
    });

    // CS2 review IT 21/11: xuất cây chiều dài mua không được ăn phần giữ cây lẻ (rút theo tổng thì dòng 5800 bị rút trước).
    describe('stockLengthMm (xuất sắt): chỉ rút dòng cùng chiều dài hoặc dòng chưa ghi chiều dài', () => {
      const pool = () => [
        {
          id: 910n,
          refType: 'CUTTING_PROPOSAL',
          refId: '90',
          warehouseId: 6n,
          quantity: decimal(1),
          consumedQty: decimal(0),
          stockLengthMm: 5800,
        },
        {
          id: 911n,
          refType: 'CUTTING_PROPOSAL',
          refId: '90',
          warehouseId: 6n,
          quantity: decimal(3),
          consumedQty: decimal(0),
          stockLengthMm: 6000,
        },
      ];

      it('xuất 3 cây 6000: rút dòng 6000, dòng cây lẻ 5800 giữ nguyên', async () => {
        const rows = pool();
        prisma.stockReservation.findMany.mockResolvedValue(rows);
        mockRowLocks(rows);

        await service.drainPool(prisma as unknown as PrismaTx, {
          productionInvoiceId: 85n,
          materialId: 33n,
          qty: 3,
          warehouseId: 6n,
          stockLengthMm: 6000,
        });

        expect(prisma.stockReservation.update).toHaveBeenCalledTimes(1);
        expect(prisma.stockReservation.update).toHaveBeenCalledWith({
          where: { id: 911n },
          data: { consumedQty: { increment: 3 } },
        });
      });

      it('xuất 4 cây 6000 khi chỉ giữ 3 cây 6000 (+1 cây lẻ 5800) -> chặn, không vét sang dòng 5800', async () => {
        const rows = pool();
        // lần 2 = tra giữ chỗ ở kho khác cho câu báo (không có)
        prisma.stockReservation.findMany.mockResolvedValueOnce(rows).mockResolvedValueOnce([]);
        mockRowLocks(rows);

        await expect(
          service.drainPool(prisma as unknown as PrismaTx, {
            productionInvoiceId: 85n,
            materialId: 33n,
            qty: 4,
            warehouseId: 6n,
            stockLengthMm: 6000,
          }),
        ).rejects.toThrow(/dài 6000mm/);
        expect(prisma.stockReservation.update).not.toHaveBeenCalled();
      });

      it('dòng chưa ghi chiều dài (0, giữ chỗ cũ) vẫn rút được', async () => {
        const rows = [{ ...pool()[1], id: 912n, stockLengthMm: 0 }];
        prisma.stockReservation.findMany.mockResolvedValue(rows);
        mockRowLocks(rows);

        await service.drainPool(prisma as unknown as PrismaTx, {
          productionInvoiceId: 85n,
          materialId: 33n,
          qty: 2,
          warehouseId: 6n,
          stockLengthMm: 6000,
        });
        expect(prisma.stockReservation.update).toHaveBeenCalledWith({
          where: { id: 912n },
          data: { consumedQty: { increment: 2 } },
        });
      });

      it('Rà soát 19/12 (L1): ô không ghi chiều dài đứng trước trong pool -> vẫn rút ô đúng chiều dài trước, ô 0 để dành chiều dài khác', async () => {
        const rows = [
          { ...pool()[1], id: 913n, stockLengthMm: 0, quantity: decimal(1) },
          { ...pool()[1], id: 911n, stockLengthMm: 6000, quantity: decimal(2) },
        ];
        prisma.stockReservation.findMany.mockResolvedValue(rows);
        mockRowLocks(rows);

        await service.drainPool(prisma as unknown as PrismaTx, {
          productionInvoiceId: 85n,
          materialId: 33n,
          qty: 2,
          warehouseId: 6n,
          stockLengthMm: 6000,
        });
        expect(prisma.stockReservation.update).toHaveBeenCalledTimes(1);
        expect(prisma.stockReservation.update).toHaveBeenCalledWith({
          where: { id: 911n },
          data: { consumedQty: { increment: 2 } },
        });
      });

      it('lệnh không giữ chiều dài đang xuất -> báo rõ các chiều dài đang giữ', async () => {
        const rows = [pool()[0]];
        prisma.stockReservation.findMany.mockResolvedValue(rows);
        mockRowLocks(rows);

        await expect(
          service.drainPool(prisma as unknown as PrismaTx, {
            productionInvoiceId: 85n,
            materialId: 33n,
            qty: 1,
            warehouseId: 6n,
            stockLengthMm: 6000,
          }),
        ).rejects.toThrow(/đang giữ cây 5800mm/);
      });
    });

    // Kịch bản chính của L5: dòng ưu tiên cao nhất (hạn gần) không đủ - phải RÚT VẮT sang dòng
    // tiếp theo trong pool thay vì chặn cứng dù tổng cả pool vẫn đủ.
    it('rút vắt qua nhiều dòng khi dòng ưu tiên cao nhất không đủ', async () => {
      const rows = [
        {
          id: 901n, // Bàn B - hạn gần hơn, chỉ còn giữ 3
          refType: 'CUTTING_PROPOSAL',
          refId: '11',
          warehouseId: 800n,
          quantity: decimal(3),
          consumedQty: decimal(0),
        },
        {
          id: 900n, // Ghế A - hạn xa hơn, còn giữ 20
          refType: 'CUTTING_PROPOSAL',
          refId: '10',
          warehouseId: 800n,
          quantity: decimal(20),
          consumedQty: decimal(0),
        },
      ];
      prisma.stockReservation.findMany.mockResolvedValue(rows);
      mockRowLocks(rows);
      prisma.cuttingProposal.findMany.mockResolvedValue([
        proposalWithDeadline(11n, new Date('2026-09-01')), // Bàn B - gần hơn, rút trước
        proposalWithDeadline(10n, new Date('2026-12-01')), // Ghế A - xa hơn, rút phần còn thiếu
      ]);

      const result = await service.drainPool(prisma as unknown as PrismaTx, {
        productionInvoiceId: 50n,
        materialId: 30n,
        qty: 8, // 3 (hết dòng 901) + 5 (lấy thêm từ dòng 900)
        warehouseId: 800n,
      });

      expect(result.warehouseId).toBe(800n);
      expect(prisma.stockReservation.update).toHaveBeenNthCalledWith(1, {
        where: { id: 901n },
        data: { consumedQty: { increment: 3 } },
      });
      expect(prisma.stockReservation.update).toHaveBeenNthCalledWith(2, {
        where: { id: 900n },
        data: { consumedQty: { increment: 5 } },
      });
    });

    it('ném ConflictException khi pool rỗng (chưa từng giữ chỗ, hoặc mọi phương án đã supersede/huỷ)', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([]);

      await expect(
        service.drainPool(prisma as unknown as PrismaTx, {
          productionInvoiceId: 50n,
          materialId: 30n,
          qty: 5,
          warehouseId: 800n,
        }),
      ).rejects.toThrow(
        new ConflictException(
          'Lệnh chưa có hàng giữ chỗ của SAT-30 - tồn kho và hàng mua về chưa đủ, hoặc phương án cắt vừa bị thay / huỷ',
        ),
      );
      expect(prisma.stockReservation.update).not.toHaveBeenCalled();
    });

    it('ném BadRequestException khi xuất vượt TỔNG còn giữ của cả pool (chặn cứng, không dung sai)', async () => {
      const rows = [
        {
          id: 900n,
          refType: 'CUTTING_PROPOSAL',
          refId: '10',
          warehouseId: 800n,
          quantity: decimal(5),
          consumedQty: decimal(0),
        },
      ];
      prisma.stockReservation.findMany.mockResolvedValueOnce(rows); // lần 2 (giữ ở kho khác) mặc định rỗng
      mockRowLocks(rows);

      await expect(
        service.drainPool(prisma as unknown as PrismaTx, {
          productionInvoiceId: 50n,
          materialId: 30n,
          qty: 6,
          warehouseId: 800n,
        }),
      ).rejects.toThrow(
        new BadRequestException(
          'Xuất 6 cây vượt quá phần đã giữ chỗ còn lại của lệnh (5 cây) cho SAT-30',
        ),
      );
      expect(prisma.stockReservation.update).not.toHaveBeenCalled();
    });

    it('ném BadRequestException nếu qty <= 0', async () => {
      await expect(
        service.drainPool(prisma as unknown as PrismaTx, {
          productionInvoiceId: 50n,
          materialId: 30n,
          qty: 0,
          warehouseId: 800n,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rà soát 14/11 CK3: chỉ rút pool ở kho đang xuất; kho này không có mà còn giữ ở kho khác thì báo cần phiếu chuyển', async () => {
      prisma.stockReservation.findMany
        .mockResolvedValueOnce([]) // pool ở kho 800
        .mockResolvedValueOnce([
          {
            quantity: decimal(8),
            consumedQty: decimal(0),
            warehouse: { code: 'phoi-son-han-phoi-pa', name: 'Kho Phôi Phú An' },
          },
        ]);

      await expect(
        service.drainPool(prisma as unknown as PrismaTx, {
          productionInvoiceId: 50n,
          materialId: 30n,
          qty: 5,
          warehouseId: 800n,
        }),
      ).rejects.toThrow('Lệnh còn giữ 8 ở Kho Phôi Phú An - cần phiếu chuyển hàng của lệnh');
      expect(prisma.stockReservation.findMany).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          where: expect.objectContaining({ warehouseId: 800n }) as unknown,
        }),
      );
      expect(prisma.stockReservation.update).not.toHaveBeenCalled();
    });
  });

  describe('drainPoolBestEffort (2026-09-23, MaterialIssuesService/MaterialYieldIssuesService - KHÔNG BAO GIỜ throw, khác drainPool())', () => {
    const mockRowLocks = (
      rows: { id: bigint; warehouseId: bigint; quantity: unknown; consumedQty: unknown }[],
    ) => {
      const byId = new Map(rows.map((r) => [r.id, r]));
      prisma.$queryRaw.mockImplementation((..._args: unknown[]) => {
        const id = _args.find((a) => typeof a === 'bigint');
        const row = id != null ? byId.get(id) : undefined;
        return Promise.resolve(
          row ? [{ quantity: row.quantity, consumedQty: row.consumedQty }] : [],
        );
      });
    };

    it('pool rỗng - no-op, KHÔNG throw (khác drainPool() ném ConflictException)', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([]);

      await expect(
        service.drainPoolBestEffort(prisma as unknown as PrismaTx, {
          productionInvoiceId: 50n,
          materialId: 30n,
          qty: 5,
          warehouseId: 800n,
        }),
      ).resolves.toBeUndefined();
      expect(prisma.stockReservation.update).not.toHaveBeenCalled();
    });

    it('pool có đủ - rút đúng qty, giống drainPool()', async () => {
      const rows = [
        {
          id: 900n,
          refType: 'CONSUMABLE_MATERIAL_PURCHASE',
          refId: '50',
          warehouseId: 800n,
          quantity: decimal(10),
          consumedQty: decimal(2),
        },
      ];
      prisma.stockReservation.findMany.mockResolvedValue(rows);
      mockRowLocks(rows);

      await service.drainPoolBestEffort(prisma as unknown as PrismaTx, {
        productionInvoiceId: 50n,
        materialId: 30n,
        qty: 5,
        warehouseId: 800n,
      });

      expect(prisma.stockReservation.update).toHaveBeenCalledWith({
        where: { id: 900n },
        data: { consumedQty: { increment: 5 } },
      });
    });

    it('pool KHÔNG đủ - rút hết phần còn lại, KHÔNG throw (khác drainPool() chặn cứng)', async () => {
      const rows = [
        {
          id: 900n,
          refType: 'CONSUMABLE_MATERIAL_PURCHASE',
          refId: '50',
          warehouseId: 800n,
          quantity: decimal(5),
          consumedQty: decimal(0),
        },
      ];
      prisma.stockReservation.findMany.mockResolvedValue(rows);
      mockRowLocks(rows);

      await expect(
        service.drainPoolBestEffort(prisma as unknown as PrismaTx, {
          productionInvoiceId: 50n,
          materialId: 30n,
          qty: 8, // vượt quá 5 còn giữ - vẫn không throw
          warehouseId: 800n,
        }),
      ).resolves.toBeUndefined();

      expect(prisma.stockReservation.update).toHaveBeenCalledWith({
        where: { id: 900n },
        data: { consumedQty: { increment: 5 } }, // chỉ rút được 5, phần dư 3 bỏ qua
      });
    });

    it('N2 (21/12/2026): dòng vừa bị nhả (RELEASED) lúc khoá - bỏ qua, rút dòng còn ACTIVE kế tiếp', async () => {
      const rows = [
        {
          id: 900n,
          refType: 'CONSUMABLE_MATERIAL_PURCHASE',
          refId: '50',
          warehouseId: 800n,
          quantity: decimal(10),
          consumedQty: decimal(0),
        },
        {
          id: 901n,
          refType: 'CONSUMABLE_MATERIAL_PURCHASE',
          refId: '50',
          warehouseId: 800n,
          quantity: decimal(10),
          consumedQty: decimal(0),
        },
      ];
      prisma.stockReservation.findMany.mockResolvedValue(rows);
      prisma.$queryRaw.mockImplementation((..._args: unknown[]) => {
        const id = _args.find((a) => typeof a === 'bigint');
        return Promise.resolve([
          {
            quantity: decimal(10),
            consumedQty: decimal(0),
            status: id === 900n ? 'RELEASED' : 'ACTIVE',
          },
        ]);
      });

      await service.drainPoolBestEffort(prisma as unknown as PrismaTx, {
        productionInvoiceId: 50n,
        materialId: 30n,
        qty: 4,
        warehouseId: 800n,
      });

      expect(prisma.stockReservation.update).toHaveBeenCalledTimes(1);
      expect(prisma.stockReservation.update).toHaveBeenCalledWith({
        where: { id: 901n },
        data: { consumedQty: { increment: 4 } },
      });
    });

    it('qty<=0 - no-op, không query pool', async () => {
      await service.drainPoolBestEffort(prisma as unknown as PrismaTx, {
        productionInvoiceId: 50n,
        materialId: 30n,
        qty: 0,
        warehouseId: 800n,
      });

      expect(prisma.stockReservation.findMany).not.toHaveBeenCalled();
    });
  });

  describe('releaseByRef', () => {
    // B4 Đợt 3b (lỗ #4): CuttingProposalsService.approve() gọi hàm này khi supersede anh em -
    // release MỌI dòng ACTIVE của phương án cũ, không chỉ 1 vật tư (updateMany theo refType/refId
    // thuần, không lọc materialId - 1 phương án có thể giữ chỗ nhiều loại sắt cùng lúc).
    it('đánh RELEASED mọi dòng ACTIVE khớp (refType, refId) - không lọc theo materialId', async () => {
      await service.releaseByRef(prisma as unknown as PrismaTx, {
        refType: 'CUTTING_PROPOSAL',
        refId: '18',
      });

      expect(prisma.stockReservation.updateMany).toHaveBeenCalledWith({
        where: { refType: 'CUTTING_PROPOSAL', refId: '18', status: 'ACTIVE' },
        data: { status: 'RELEASED', releasedAt: expect.any(Date) as Date },
      });
    });
  });
  describe('lệnh đã Kết thúc (26/12/2026 - hàng về vào tồn chung)', () => {
    const credit = () =>
      service.creditPool(prisma as unknown as PrismaTx, {
        productionInvoiceId: 50n,
        materialId: 30n,
        warehouseId: 800n,
        qty: 5,
      });

    it('mọi SKU đã Kết thúc: creditPool không giữ gì, không mở lại dòng đã nhả', async () => {
      prisma.productionOrder.findMany.mockResolvedValue([
        { floorStage: 'FINISHED' },
        { floorStage: 'FINISHED' },
      ]);
      prisma.stockReservation.findUnique.mockResolvedValue({
        id: 1n,
        status: 'RELEASED',
        consumedQty: decimal(0),
        stockLengthMm: 0,
      });

      await credit();

      expect(prisma.stockReservation.create).not.toHaveBeenCalled();
      expect(prisma.stockReservation.update).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: 'còn 1 SKU đang làm',
        orders: [{ floorStage: 'FINISHED' }, { floorStage: 'ACTIVE' }],
      },
      {
        name: 'còn 1 SKU tạm dừng',
        orders: [{ floorStage: 'FINISHED' }, { floorStage: 'PAUSED' }],
      },
      { name: 'chưa có lệnh sản xuất nào', orders: [] },
    ])('$name: vẫn giữ như thường, không nhả', async ({ orders }) => {
      prisma.productionOrder.findMany.mockResolvedValue(orders);

      await credit();
      expect(prisma.stockReservation.create).toHaveBeenCalledTimes(1);

      expect(await service.releaseIfProductionInvoiceFinished(50n)).toBe(0);
      expect(prisma.stockReservation.updateMany).not.toHaveBeenCalled();
    });

    it('lệnh SX đã Kết thúc hết nhưng còn SKU chưa huỷ chưa có lệnh SX: vẫn giữ, không nhả', async () => {
      prisma.productionOrder.findMany.mockResolvedValue([{ floorStage: 'FINISHED' }]);
      prisma.productionInvoiceItem.count.mockResolvedValue(1);

      await credit();
      expect(prisma.stockReservation.create).toHaveBeenCalledTimes(1);
      expect(prisma.productionInvoiceItem.count).toHaveBeenCalledWith({
        where: { productionInvoiceId: 50n, cancelledAt: null, productionOrder: { is: null } },
      });

      expect(await service.releaseIfProductionInvoiceFinished(50n)).toBe(0);
      expect(prisma.stockReservation.updateMany).not.toHaveBeenCalled();
    });

    it('releaseIfProductionInvoiceFinished: đã Kết thúc hết thì nhả phần còn dư', async () => {
      prisma.productionOrder.findMany.mockResolvedValue([{ floorStage: 'FINISHED' }]);
      prisma.stockReservation.findMany.mockResolvedValue([
        { id: 7n, quantity: decimal(5), consumedQty: decimal(0) },
      ]);
      prisma.stockReservation.updateMany.mockResolvedValue({ count: 1 });

      expect(await service.releaseIfProductionInvoiceFinished(50n)).toBe(1);
    });
  });
  describe('releaseByProductionInvoice (2026-10-28 - nhả phần dư của PI đã xong)', () => {
    it('chỉ nhả dòng ACTIVE còn dư (quantity > consumedQty), bỏ dòng đã tiêu hết', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([
        { id: 1n, quantity: decimal(105), consumedQty: decimal(100) }, // dư 5
        { id: 2n, quantity: decimal(50), consumedQty: decimal(50) }, // tiêu hết
        { id: 3n, quantity: decimal(10), consumedQty: decimal(0) }, // dư 10
      ]);
      prisma.stockReservation.updateMany.mockResolvedValue({ count: 2 });

      const released = await service.releaseByProductionInvoice(
        prisma as unknown as PrismaTx,
        500n,
      );

      expect(prisma.stockReservation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { productionInvoiceId: 500n, status: 'ACTIVE' } }),
      );
      expect(prisma.stockReservation.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [1n, 3n] }, status: 'ACTIVE' },
        data: { status: 'RELEASED', releasedAt: expect.any(Date) as Date },
      });
      expect(released).toBe(2);
    });

    it('không còn dòng nào dư -> không ghi gì, trả 0', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([
        { id: 2n, quantity: decimal(50), consumedQty: decimal(50) },
      ]);

      const released = await service.releaseByProductionInvoice(
        prisma as unknown as PrismaTx,
        500n,
      );

      expect(prisma.stockReservation.updateMany).not.toHaveBeenCalled();
      expect(released).toBe(0);
    });
  });
  // 17/11/2026 (lỗi C3 khả dụng sắt): getReservedQtyMap tách giữ chỗ cắt sắt theo chiều dài cây; giữ chỗ chuyển kho khoá riêng.
  describe('getReservedQtyMap + reservedFor', () => {
    it('gom 1 lần, tách theo (kho, vật tư, quy cách, chiều dài); trừ phần đã tiêu; chuyển kho cộng vào mọi ô', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([
        {
          warehouseId: 6n,
          materialId: 30n,
          spec: '',
          stockLengthMm: 6000,
          quantity: decimal(214),
          consumedQty: decimal(14),
        },
        {
          warehouseId: 6n,
          materialId: 30n,
          spec: '',
          stockLengthMm: 6000,
          quantity: decimal(100),
          consumedQty: decimal(0),
        },
        {
          warehouseId: 6n,
          materialId: 30n,
          spec: '',
          stockLengthMm: 0,
          quantity: decimal(4),
          consumedQty: decimal(0),
        },
        {
          warehouseId: 6n,
          materialId: 30n,
          spec: ' 20 ',
          stockLengthMm: 5450,
          quantity: decimal(29),
          consumedQty: decimal(30),
        },
      ]);
      prisma.warehouseTransferReservation.findMany.mockResolvedValue([
        { warehouseId: 6n, materialId: 30n, spec: '', quantity: decimal(5) },
      ]);

      const map = await service.getReservedQtyMap([
        { warehouseId: 6n, materialId: 30n },
        { warehouseId: 6n, materialId: 30n },
      ]);

      expect(prisma.stockReservation.findMany).toHaveBeenCalledTimes(1);
      // KHÔNG còn lọc stockLengthMm: 0 (lỗi C3)
      const firstCall = prisma.stockReservation.findMany.mock.calls[0] as [{ where: object }];
      expect(firstCall[0].where).not.toHaveProperty('stockLengthMm');
      expect(StockReservationsService.reservedFor(map, 6n, 30n, '', 6000)).toBe(305); // 200 + 100 + 5 chuyển kho
      expect(StockReservationsService.reservedFor(map, 6n, 30n, '', 0)).toBe(9); // 4 + 5 chuyển kho
      expect(StockReservationsService.reservedFor(map, 6n, 30n, '20', 5450)).toBe(0); // tiêu quá -> 0, quy cách trim
      expect(StockReservationsService.reservedFor(map, 6n, 30n, '', 5850)).toBe(5); // ô không giữ: chỉ chuyển kho
    });

    it('không có ô nào -> không truy vấn, map rỗng', async () => {
      const map = await service.getReservedQtyMap([]);
      expect(map.size).toBe(0);
      expect(prisma.stockReservation.findMany).not.toHaveBeenCalled();
    });
  });
});
