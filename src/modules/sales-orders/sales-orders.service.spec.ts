import { RealtimeService } from '../../realtime/realtime.service';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { Prisma, SalesOrderItemStatus } from '../../generated/prisma/client';
import { ClsService } from 'nestjs-cls';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { SalesOrdersService } from './sales-orders.service';
import { CuttingProposalsService } from '../cutting-proposals/cutting-proposals.service';

describe('SalesOrdersService', () => {
  let service: SalesOrdersService;
  let prisma: {
    productionOrderCancelRequest: { findMany: jest.Mock };
    customer: { findUnique: jest.Mock };
    mfgProduct: { findUnique: jest.Mock };
    salesOrder: {
      create: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
      findUnique: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
    };
    salesOrderItem: {
      create: jest.Mock;
      update: jest.Mock;
      findUnique: jest.Mock;
      findMany: jest.Mock;
      deleteMany: jest.Mock;
    };
    productionInvoice: {
      create: jest.Mock;
      update: jest.Mock;
      findMany: jest.Mock;
      deleteMany: jest.Mock;
    };
    productionInvoiceItem: {
      findFirst: jest.Mock;
      findMany: jest.Mock;
      create: jest.Mock;
      createMany: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
      count: jest.Mock;
      deleteMany: jest.Mock;
    };
    bomOption: { findMany: jest.Mock };
    planForm: { findFirst: jest.Mock; findMany: jest.Mock; update: jest.Mock };
    productionBatch: { groupBy: jest.Mock };
    cutBundle: { groupBy: jest.Mock };
    weavingIssue: { groupBy: jest.Mock };
    weavingReceipt: { groupBy: jest.Mock };
    transferCheckResult: { groupBy: jest.Mock };
    packagingRecord: { groupBy: jest.Mock };
    // Phần A – Đợt 10a
    bookingLine: { findFirst: jest.Mock; deleteMany: jest.Mock };
    packagingIssue: { groupBy: jest.Mock };
    $queryRaw: jest.Mock;
    $executeRaw: jest.Mock;
    cuttingProposalItem: { findMany: jest.Mock; findFirst: jest.Mock; deleteMany: jest.Mock };
    auditLog: { create: jest.Mock };
    $transaction: jest.Mock;
  };

  const customer = { id: 1n, name: 'Khach A' };
  const product = { id: 2n, factoryCode: 'SKU-01', name: 'Ghe A' };
  const orderWithItems = (overrides: Record<string, unknown> = {}) => ({
    id: 10n,
    code: 'PO-10',
    orderCode: 'DH-KHACH-A-01',
    customerId: 1n,
    customer,
    orderDate: new Date('2026-01-01'),
    deliveryDate: null,
    depositAmount: { toNumber: () => 0 },
    depositConfirmed: false,
    paidAmount: { toNumber: () => 0 },
    attachmentName: null,
    attachmentUrl: null,
    note: null,
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    items: [],
    ...overrides,
  });

  beforeEach(() => {
    prisma = {
      customer: { findUnique: jest.fn() },
      mfgProduct: { findUnique: jest.fn() },
      salesOrder: {
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
        // Dùng chung cho cả "tìm theo id" (findOneOrThrow, các test khác tự override) LẪN pre-check
        // "orderCode đã tồn tại chưa" trong create() (10/09) - mặc định null = orderCode chưa dùng,
        // test tạo trùng orderCode tự override thành 1 order giả.
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn(),
        count: jest.fn(),
      },
      salesOrderItem: {
        create: jest.fn(),
        update: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn(),
        deleteMany: jest.fn(),
      },

      productionInvoice: {
        create: jest.fn(),
        update: jest.fn(),
        findMany: jest.fn(),
        // 10/09: remove() xoá luôn vỏ PI rỗng (nếu có) gắn riêng cho đơn - mặc định không có vỏ
        // nào để xoá (deleteMany no-op an toàn khi where không khớp gì).
        deleteMany: jest.fn(),
      },
      // Medium fix "chặn sửa totalQty khi đã ghim PI/PO" - mặc định chưa ghim gì (null), test nào
      // cần mô phỏng đã ghim PI tự override.
      productionInvoiceItem: {
        findFirst: jest.fn().mockResolvedValue(null),
        // 10/09: findAll() gộp check "đã gộp PI" qua 1 query findMany duy nhất cho cả trang -
        // mặc định chưa có order nào gộp PI (mảng rỗng), test nào cần mô phỏng đã gộp tự override.
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        createMany: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        // Medium fix "chặn xoá đơn đã gộp PI" (remove()) - mặc định chưa gộp PI nào (0).
        count: jest.fn().mockResolvedValue(0),
        deleteMany: jest.fn(),
      },

      // Tick loại dây/nệm của định mức ACTIVE - mặc định SKU không có tick nào (không bắt chọn gì).
      bomOption: { findMany: jest.fn().mockResolvedValue([]) },

      // 10/09: remove() gỡ liên kết (KHÔNG xoá) mọi PlanForm/SKU còn gắn vào đơn - mặc định chưa
      // gắn SKU nào (mảng rỗng), test nào cần mô phỏng đã gắn tự override.
      planForm: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
      },
      // 2026-09-24: resolveStages() suy "Chi tiết sản xuất" từ dấu vết sản xuất thật - mặc định
      // chưa có dấu vết nào, test nào cần mô phỏng tiến độ tự override.
      productionBatch: { groupBy: jest.fn().mockResolvedValue([]) },
      cutBundle: { groupBy: jest.fn().mockResolvedValue([]) },
      weavingIssue: { groupBy: jest.fn().mockResolvedValue([]) },
      weavingReceipt: { groupBy: jest.fn().mockResolvedValue([]) },
      transferCheckResult: { groupBy: jest.fn().mockResolvedValue([]) },
      packagingRecord: { groupBy: jest.fn().mockResolvedValue([]) },
      // Phần A – Đợt 10a: remove() kiểm hàng trong booking chưa huỷ rồi xoá dòng booking của booking đã huỷ.
      bookingLine: {
        findFirst: jest.fn().mockResolvedValue(null),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      packagingIssue: { groupBy: jest.fn().mockResolvedValue([]) },
      // 01/12/2026: lịch sử Sếp duyệt huỷ lệnh của từng dòng đơn - mặc định chưa có.
      productionOrderCancelRequest: { findMany: jest.fn().mockResolvedValue([]) },
      $queryRaw: jest.fn(),
      // 20/11/2026 (T2-2): khoá nghiệp vụ theo từng dòng PI + dòng ghim của lượt tính phương án cắt.
      $executeRaw: jest.fn().mockResolvedValue(1),
      cuttingProposalItem: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      auditLog: { create: jest.fn() },
      // 10/09: remove() giờ bọc xoá cascade (productionInvoiceItem/salesOrderItem) +
      // salesOrder.delete() trong 1 $transaction - test chạy callback thẳng với `prisma` (đủ vì
      // các mock ở trên dùng chung namespace, không tách tx riêng).
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
    };
    service = new SalesOrdersService(
      prisma as unknown as PrismaServiceType,
      { publishEntityChanged: jest.fn() } as unknown as RealtimeService,
      {
        isActive: jest.fn().mockReturnValue(false),
        get: jest.fn(),
        getId: jest.fn(),
      } as unknown as ClsService<AppClsStore>,
    );
  });

  describe('create', () => {
    it('creates an order with items, creating ProductionInvoiceItem rows with no PI yet (2026-08-20)', async () => {
      prisma.customer.findUnique.mockResolvedValue(customer);
      prisma.mfgProduct.findUnique.mockResolvedValue(product);
      prisma.salesOrder.create.mockResolvedValue(orderWithItems({ code: 'PO-TMP-x' }));
      prisma.salesOrder.update.mockResolvedValue(
        orderWithItems({
          code: 'PO-10',
          items: [
            {
              id: 100n,
              salesOrderId: 10n,
              mfgProductId: 2n,
              mfgProduct: product,
              totalQty: 5,
              shippedQty: 0,
              skuName: null,
              deliveryDate: null,
            },
          ],
        }),
      );
      prisma.productionInvoiceItem.createMany.mockResolvedValue({ count: 1 });
      prisma.planForm.findFirst.mockResolvedValue(null);

      const result = await service.create({
        orderCode: 'DH-KHACH-A-01',
        customerId: '1',
        orderDate: '2026-01-01',
        items: [{ mfgProductId: '2', totalQty: 5, deliveryDate: '2026-10-25' }],
      });

      expect(result.code).toBe('PO-10');
      expect(prisma.salesOrder.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { code: 'PO-10' } }),
      );
      // PI KHÔNG còn tự sinh ngay lúc tạo PO (2026-08-20) - chỉ item được tạo, productionInvoiceId
      // để null cho tới khi KHSX chủ động gom (GomDotCatPage - "Xác nhận gộp"/"Tiến hành cắt riêng").
      expect(prisma.productionInvoiceItem.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: [
            expect.objectContaining({
              productionInvoiceId: null,
              mfgProductId: 2n,
              salesOrderId: 10n,
              quantity: 5,
            }),
          ],
        }),
      );
      expect(prisma.planForm.update).not.toHaveBeenCalled();
    });

    it('links an existing unlinked SKU for the same product to the new PO/PI', async () => {
      prisma.customer.findUnique.mockResolvedValue(customer);
      prisma.mfgProduct.findUnique.mockResolvedValue(product);
      prisma.salesOrder.create.mockResolvedValue(orderWithItems({ code: 'PO-TMP-x' }));
      prisma.salesOrder.update.mockResolvedValue(
        orderWithItems({
          code: 'PO-10',
          items: [
            {
              id: 100n,
              salesOrderId: 10n,
              mfgProductId: 2n,
              mfgProduct: product,
              skuName: null,
              totalQty: 5,
              shippedQty: 0,
              status: 'LEN_KE_HOACH',
              deliveryDate: null,
            },
          ],
        }),
      );
      prisma.productionInvoiceItem.createMany.mockResolvedValue({ count: 1 });
      prisma.planForm.findFirst.mockResolvedValue({ id: 7n });

      await service.create({
        orderCode: 'DH-KHACH-A-01',
        customerId: '1',
        orderDate: '2026-01-01',
        items: [{ mfgProductId: '2', totalQty: 5, deliveryDate: '2026-10-25' }],
      });

      expect(prisma.planForm.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { mfgProductId: 2n, salesOrderId: null } }),
      );
      // productionInvoiceId null (2026-08-20) - PI chưa tồn tại lúc tạo PO, gắn sau lúc KHSX gom.
      expect(prisma.planForm.update).toHaveBeenCalledWith({
        where: { id: 7n },
        data: { salesOrderId: 10n, productionInvoiceId: null },
      });
    });

    it('rejects when the customer does not exist', async () => {
      prisma.customer.findUnique.mockResolvedValue(null);

      await expect(
        service.create({
          orderCode: 'DH-KHACH-A-01',
          customerId: '999',
          orderDate: '2026-01-01',
          items: [{ mfgProductId: '2', totalQty: 1, deliveryDate: '2026-10-25' }],
        }),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.salesOrder.create).not.toHaveBeenCalled();
    });

    it('rejects when an item references a non-existent product', async () => {
      prisma.customer.findUnique.mockResolvedValue(customer);
      prisma.mfgProduct.findUnique.mockResolvedValue(null);

      await expect(
        service.create({
          orderCode: 'DH-KHACH-A-01',
          customerId: '1',
          orderDate: '2026-01-01',
          items: [{ mfgProductId: '999', totalQty: 1, deliveryDate: '2026-10-25' }],
        }),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.salesOrder.create).not.toHaveBeenCalled();
    });

    // 10/09: orderCode (Sales tự gõ tay) bắt buộc + unique - đây là lần đầu SalesOrder có thể
    // trùng mã lúc tạo (code cũ luôn tự sinh, không bao giờ trùng).
    it('rejects when orderCode is already used by another order (pre-check)', async () => {
      prisma.customer.findUnique.mockResolvedValue(customer);
      prisma.mfgProduct.findUnique.mockResolvedValue(product);
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems({ id: 99n }));

      await expect(
        service.create({
          orderCode: 'DH-KHACH-A-01',
          customerId: '1',
          orderDate: '2026-01-01',
          items: [{ mfgProductId: '2', totalQty: 1, deliveryDate: '2026-10-25' }],
        }),
      ).rejects.toThrow(
        new ConflictException('Mã đơn hàng "DH-KHACH-A-01" đã được dùng cho đơn khác'),
      );
      expect(prisma.salesOrder.create).not.toHaveBeenCalled();
    });

    // Race: 2 request tạo cùng orderCode gần như đồng thời đều qua được pre-check (đọc "chưa tồn
    // tại"), request thua bị DB unique constraint chặn thật (P2002) - phải bắt lại thành lỗi
    // Nghiệp vụ rõ ràng, không để lọt ra AllExceptionsFilter thành "Duplicate value for: ...".
    it('race: rejects with the friendly orderCode-conflict 409 when create() loses on unique constraint (P2002)', async () => {
      prisma.customer.findUnique.mockResolvedValue(customer);
      prisma.mfgProduct.findUnique.mockResolvedValue(product);
      prisma.salesOrder.findUnique.mockResolvedValue(null); // pre-check "chưa thấy"
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '7.9.0',
        meta: { target: ['orderCode'] },
      });
      prisma.salesOrder.create.mockRejectedValue(p2002);

      await expect(
        service.create({
          orderCode: 'DH-KHACH-A-01',
          customerId: '1',
          orderDate: '2026-01-01',
          items: [{ mfgProductId: '2', totalQty: 1, deliveryDate: '2026-10-25' }],
        }),
      ).rejects.toThrow(
        new ConflictException('Mã đơn hàng "DH-KHACH-A-01" đã được dùng cho đơn khác'),
      );
    });
  });

  describe('update', () => {
    // 10/09: update() cũng trả deleteBlockedReason đúng (không hardcode null) dù chỉ sửa
    // attachmentName/note/depositConfirmed/isActive - các field này không ảnh hưởng gộp PI/giao
    // hàng, nhưng response vẫn phải phản ánh đúng trạng thái deletable hiện tại của order.
    it('deleteBlockedReason phản ánh đúng trạng thái đã gộp PI, không hardcode null', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.salesOrder.update.mockResolvedValue(orderWithItems());
      prisma.productionInvoiceItem.count.mockResolvedValue(1);

      const result = await service.update('10', { note: 'x' });
      expect(result.deleteBlockedReason).toContain('gộp vào Phiếu sản xuất');
    });

    describe('K6 16/11 - sửa đơn kèm nhiều dòng trong 1 transaction', () => {
      const line = (id: bigint) => ({
        id,
        salesOrderId: 10n,
        mfgProductId: 2n,
        totalQty: 10,
        mfgProduct: product,
      });

      it('ghi mọi dòng rồi mới ghi đơn, tất cả trong 1 transaction', async () => {
        prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
        prisma.salesOrderItem.findUnique.mockImplementation(
          ({ where }: { where: { id: bigint } }) => Promise.resolve(line(where.id)),
        );
        prisma.productionInvoiceItem.findFirst.mockResolvedValue(null);
        prisma.salesOrderItem.update.mockImplementation(({ where }: { where: { id: bigint } }) =>
          Promise.resolve(line(where.id)),
        );
        prisma.salesOrder.update.mockResolvedValue(orderWithItems());

        await service.update('10', {
          note: 'x',
          items: [
            { id: '5', totalQty: 20 },
            { id: '6', skuName: 'B' },
          ],
        });

        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(prisma.salesOrderItem.update).toHaveBeenCalledTimes(2);
        expect(prisma.salesOrder.update).toHaveBeenCalledTimes(1);
      });

      it('1 dòng lỗi (đã ghim lệnh) -> ném lỗi, không ghi dòng sau cũng không ghi đơn (transaction huỷ cả)', async () => {
        prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
        prisma.salesOrderItem.findUnique.mockImplementation(
          ({ where }: { where: { id: bigint } }) => Promise.resolve(line(where.id)),
        );
        prisma.productionInvoiceItem.findFirst.mockResolvedValue({ id: 77n });

        await expect(
          service.update('10', {
            note: 'x',
            items: [
              { id: '5', totalQty: 20 },
              { id: '6', skuName: 'B' },
            ],
          }),
        ).rejects.toThrow(ConflictException);
        expect(prisma.salesOrderItem.update).not.toHaveBeenCalled();
        expect(prisma.salesOrder.update).not.toHaveBeenCalled();
      });
    });
  });

  describe('findOne', () => {
    it('throws 404 for a non-existent id', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(null);

      await expect(service.findOne('999')).rejects.toThrow(NotFoundException);
    });

    // 10/09: disable nút Xoá khi biết trước sẽ bị chặn - findOne() giờ trả deleteBlockedReason,
    // dùng chung buildDeleteBlockReason() với remove() để không lệch nội dung/logic.
    it('deleteBlockedReason = null khi chưa gộp PI và chưa giao hàng gì', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.productionInvoiceItem.count.mockResolvedValue(0);

      const result = await service.findOne('10');
      expect(result.deleteBlockedReason).toBeNull();
    });

    it('deleteBlockedReason có giá trị khi đã gộp vào 1 PI', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.productionInvoiceItem.count.mockResolvedValue(2);

      const result = await service.findOne('10');
      expect(result.deleteBlockedReason).toContain('gộp vào Phiếu sản xuất');
    });

    it('deleteBlockedReason có giá trị khi đã giao hàng một phần', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(
        orderWithItems({
          items: [
            {
              id: 100n,
              salesOrderId: 10n,
              mfgProductId: 2n,
              mfgProduct: product,
              skuName: 'Ghe A',
              totalQty: 10,
              shippedQty: 3,
            },
          ],
        }),
      );
      prisma.productionInvoiceItem.count.mockResolvedValue(0);

      const result = await service.findOne('10');
      expect(result.deleteBlockedReason).toContain('đã giao hàng một phần');
    });
  });

  describe('trạng thái sản xuất suy từ dữ liệu thật (resolveStages)', () => {
    const soItem = {
      id: 100n,
      salesOrderId: 10n,
      mfgProductId: 2n,
      mfgProduct: product,
      skuName: 'Ghe A',
      totalQty: 10,
      shippedQty: 0,
      // Cột DB cũ luôn kẹt ở đây - không được dùng làm nguồn hiển thị nữa.
      status: SalesOrderItemStatus.LEN_KE_HOACH,
      deliveryDate: null,
    };
    const piItem = (productionOrder: unknown) => ({
      id: 78n,
      salesOrderId: 10n,
      mfgProductId: 2n,
      productionInvoice: { salesOrderId: null },
      productionOrder,
    });
    const po = { id: 62n, quantity: 10, floorStage: 'PENDING' };
    const stageOf = async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems({ items: [soItem] }));
      const result = await service.findOne('10');
      return result.items[0].status;
    };

    it('LEN_KE_HOACH khi chưa có lệnh sản xuất (Sếp chưa duyệt)', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([piItem(null)]);
      expect(await stageOf()).toBe('LEN_KE_HOACH');
    });

    it('MUA_HANG khi đã có lệnh SX nhưng xưởng chưa làm gì (case thật đơn 5/PI 71)', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([piItem(po)]);
      expect(await stageOf()).toBe('MUA_HANG');
    });

    it('KHUNG_CO_KHI khi QLSX đã bấm Bắt đầu', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        piItem({ ...po, floorStage: 'ACTIVE' }),
      ]);
      expect(await stageOf()).toBe('KHUNG_CO_KHI');
    });

    it('KHUNG_CO_KHI khi đã có bó cắt Phôi theo lệnh', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([piItem(po)]);
      prisma.cutBundle.groupBy.mockResolvedValue([{ productionOrderId: 62n }]);
      expect(await stageOf()).toBe('KHUNG_CO_KHI');
    });

    it('DAN khi đã giao đan', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        piItem({ ...po, floorStage: 'ACTIVE' }),
      ]);
      prisma.weavingIssue.groupBy.mockResolvedValue([{ productionOrderId: 62n }]);
      expect(await stageOf()).toBe('DAN');
    });

    it('CHUYEN_KIEM khi đã có kết quả chuyền kiểm', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        piItem({ ...po, floorStage: 'ACTIVE' }),
      ]);
      prisma.transferCheckResult.groupBy.mockResolvedValue([{ productionInvoiceItemId: 78n }]);
      expect(await stageOf()).toBe('CHUYEN_KIEM');
    });

    it('DONG_GOI khi đóng gói một phần', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        piItem({ ...po, floorStage: 'ACTIVE' }),
      ]);
      prisma.packagingRecord.groupBy.mockResolvedValue([
        { productionInvoiceItemId: 78n, _sum: { boxesPacked: 4 } },
      ]);
      expect(await stageOf()).toBe('DONG_GOI');
    });

    // Quyết định nghiệp vụ 24/09: HOAN_THANH cần ĐỦ CẢ đóng gói đủ số lượng VÀ QLSX bấm Kết thúc.
    it('HOAN_THANH khi đã đóng gói đủ số lượng lệnh VÀ QLSX đã bấm Kết thúc', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        piItem({ ...po, floorStage: 'FINISHED' }),
      ]);
      prisma.packagingRecord.groupBy.mockResolvedValue([
        { productionInvoiceItemId: 78n, _sum: { boxesPacked: 10 } },
      ]);
      expect(await stageOf()).toBe('HOAN_THANH');
    });

    it('vẫn DONG_GOI khi đóng gói đủ nhưng QLSX CHƯA bấm Kết thúc', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        piItem({ ...po, floorStage: 'ACTIVE' }),
      ]);
      prisma.packagingRecord.groupBy.mockResolvedValue([
        { productionInvoiceItemId: 78n, _sum: { boxesPacked: 10 } },
      ]);
      expect(await stageOf()).toBe('DONG_GOI');
    });

    it('bấm Kết thúc khi chưa đóng gói đủ KHÔNG tính là HOAN_THANH, giữ mốc đang làm', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        piItem({ ...po, floorStage: 'FINISHED' }),
      ]);
      prisma.weavingIssue.groupBy.mockResolvedValue([{ productionOrderId: 62n }]);
      expect(await stageOf()).toBe('DAN');
    });

    it('1 dòng đơn khớp nhiều PI item thì lấy mốc CHẬM NHẤT', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        piItem({ ...po, floorStage: 'ACTIVE' }),
        { ...piItem(null), id: 79n },
      ]);
      expect(await stageOf()).toBe('LEN_KE_HOACH');
    });

    it('2 dòng CÙNG SKU trong 1 đơn (khác loại dây) có mốc riêng nhờ PI item nối đúng salesOrderItemId', async () => {
      const lineA = { ...soItem, id: 100n };
      const lineB = { ...soItem, id: 101n };
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        { ...piItem({ ...po, floorStage: 'ACTIVE' }), id: 78n, salesOrderItemId: 100n },
        { ...piItem(null), id: 79n, salesOrderItemId: 101n },
      ]);
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems({ items: [lineA, lineB] }));

      const result = await service.findOne('10');

      expect(result.items.map((i) => i.status)).toEqual(['KHUNG_CO_KHI', 'LEN_KE_HOACH']);
    });
  });

  // Loại dây (mã SHT) / loại nệm Sales chọn cho từng dòng - phải nằm trong tick của định mức
  // ACTIVE (bom_option), được chép xuống PI item và khoá sau khi lệnh sản xuất đã duyệt.
  describe('countReadyToShip - số ĐƠN có dòng sẵn sàng giao (badge Bán hàng)', () => {
    const soItem = (id: bigint, orderId: bigint, productId: bigint, shippedQty = 0) => ({
      id,
      salesOrderId: orderId,
      mfgProductId: productId,
      totalQty: 10,
      shippedQty,
    });
    const piPacking = (id: bigint, orderId: bigint, productId: bigint) => ({
      id,
      salesOrderId: orderId,
      mfgProductId: productId,
      salesOrderItemId: null,
      productionInvoice: { salesOrderId: null },
      productionOrder: { id: id + 1000n, quantity: 10, floorStage: 'ACTIVE' },
    });

    it('lọc dòng đã huỷ + đơn đã tắt/xoá ngay ở truy vấn', async () => {
      prisma.salesOrderItem.findMany.mockResolvedValue([]);
      expect(await service.countReadyToShip()).toBe(0);
      expect(prisma.salesOrderItem.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { cancelledAt: null, salesOrder: { is: { isActive: true, deletedAt: null } } },
        }),
      );
    });

    it('đếm ĐƠN khác nhau: 2 dòng sẵn sàng cùng 1 đơn chỉ tính 1; dòng chưa tới đóng gói / đã giao hết không tính', async () => {
      prisma.salesOrderItem.findMany.mockResolvedValue([
        soItem(1n, 10n, 2n),
        soItem(2n, 10n, 3n),
        soItem(3n, 11n, 2n),
        soItem(4n, 12n, 2n, 10),
      ]);
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        piPacking(78n, 10n, 2n),
        piPacking(79n, 10n, 3n),
        // Đơn 11: lệnh chưa làm gì (MUA_HANG) - chưa tới Đóng gói.
        {
          ...piPacking(80n, 11n, 2n),
          productionOrder: { id: 1080n, quantity: 10, floorStage: 'PENDING' },
        },
      ]);
      prisma.packagingRecord.groupBy.mockResolvedValue([
        { productionInvoiceItemId: 78n, _sum: { boxesPacked: 3 } },
        { productionInvoiceItemId: 79n, _sum: { boxesPacked: 5 } },
      ]);

      expect(await service.countReadyToShip()).toBe(1);
    });
  });

  describe('piCodes - mã PI mà đơn đã được gộp vào', () => {
    const piItem = (over: Record<string, unknown>) => ({
      id: 78n,
      salesOrderId: 10n,
      salesOrderItemId: null,
      mfgProductId: 2n,
      productionInvoiceId: 5n,
      productionInvoice: { salesOrderId: null, code: 'PI-2026-005' },
      productionOrder: null,
      ...over,
    });
    const piCodesOf = async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems({ items: [] }));
      return (await service.findOne('10')).piCodes;
    };

    it('rỗng khi chưa có PI item nào hoặc PI item chưa gộp vào PI (productionInvoiceId = null)', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        piItem({ productionInvoiceId: null, productionInvoice: null }),
      ]);
      expect(await piCodesOf()).toEqual([]);
    });

    it('trả mã PI của PI item đã gộp', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([piItem({})]);
      expect(await piCodesOf()).toEqual(['PI-2026-005']);
    });

    it('đơn nằm trong nhiều PI -> đủ các mã, không trùng, sắp theo mã', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        piItem({
          id: 1n,
          productionInvoice: { salesOrderId: null, code: 'PI-2026-009' },
          productionInvoiceId: 9n,
        }),
        piItem({ id: 2n }),
        piItem({ id: 3n }),
      ]);
      expect(await piCodesOf()).toEqual(['PI-2026-005', 'PI-2026-009']);
    });

    it('PI vỏ 1-1 (item không ghi salesOrderId) vẫn gán đúng đơn qua productionInvoice.salesOrderId', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        piItem({
          salesOrderId: null,
          productionInvoice: { salesOrderId: 10n, code: 'PI-2026-010' },
        }),
      ]);
      expect(await piCodesOf()).toEqual(['PI-2026-010']);
    });

    it('không lẫn PI của đơn khác (PI gộp chứa SKU của nhiều đơn)', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        piItem({ id: 1n }),
        piItem({
          id: 2n,
          salesOrderId: 99n,
          productionInvoice: { salesOrderId: null, code: 'PI-2026-777' },
        }),
      ]);
      expect(await piCodesOf()).toEqual(['PI-2026-005']);
    });
  });

  describe('loại dây / loại nệm theo dòng đơn', () => {
    const option = (kind: 'WIRE' | 'CUSHION', materialId: bigint) => ({
      kind,
      materialId,
      bomRevision: { mfgProductId: 2n },
    });
    const wireMaterial = { id: 60n, code: 'SHT08', name: 'Day nau', imageUrl: null };
    const cushionMaterial = {
      id: 90n,
      code: 'NEM-A',
      name: 'Nem A',
      imageUrl: 'https://img/n.jpg',
    };
    const createDto = (item: Record<string, unknown> = {}) => ({
      orderCode: 'DH-01',
      customerId: '1',
      orderDate: '2026-01-01',
      items: [{ mfgProductId: '2', totalQty: 5, deliveryDate: '2026-10-25', ...item }],
    });
    const arrangeCreate = (items: unknown[] = []) => {
      prisma.customer.findUnique.mockResolvedValue(customer);
      prisma.mfgProduct.findUnique.mockResolvedValue(product);
      prisma.salesOrder.create.mockResolvedValue(orderWithItems({ code: 'PO-TMP-x' }));
      prisma.salesOrder.update.mockResolvedValue(orderWithItems({ code: 'PO-10', items }));
      prisma.productionInvoiceItem.createMany.mockResolvedValue({ count: items.length });
      prisma.planForm.findFirst.mockResolvedValue(null);
    };

    it('SKU có tick dây mà dòng không chọn dây -> 400, không tạo đơn', async () => {
      arrangeCreate();
      prisma.bomOption.findMany.mockResolvedValue([option('WIRE', 60n), option('WIRE', 61n)]);

      await expect(service.create(createDto())).rejects.toThrow(
        /^SKU SKU-01: bắt buộc chọn màu dây/,
      );
      expect(prisma.salesOrder.create).not.toHaveBeenCalled();
    });

    it('dây chọn không nằm trong tick của định mức -> 400', async () => {
      arrangeCreate();
      prisma.bomOption.findMany.mockResolvedValue([option('WIRE', 60n)]);

      await expect(service.create(createDto({ wireMaterialId: '99' }))).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.salesOrder.create).not.toHaveBeenCalled();
    });

    it('SKU không có tick loại nào mà dòng vẫn gửi dây -> 400', async () => {
      arrangeCreate();

      await expect(service.create(createDto({ wireMaterialId: '60' }))).rejects.toThrow(
        /^SKU SKU-01 không có lựa chọn màu dây/,
      );
    });

    it('chỉ tick nệm: không bắt chọn dây, bắt chọn nệm', async () => {
      arrangeCreate();
      prisma.bomOption.findMany.mockResolvedValue([option('CUSHION', 90n)]);

      await expect(service.create(createDto())).rejects.toThrow(/bắt buộc chọn màu vải nệm/);
    });

    it('chỉ xét tick của bản định mức ACTIVE của đúng sản phẩm đang đặt', async () => {
      arrangeCreate();
      prisma.bomOption.findMany.mockResolvedValue([]);

      await service.create(createDto());

      expect(prisma.bomOption.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { bomRevision: { mfgProductId: { in: [2n] }, status: 'ACTIVE' } },
        }),
      );
    });

    it('lưu lựa chọn trên dòng đơn và chép xuống PI item kèm salesOrderItemId', async () => {
      arrangeCreate([
        {
          id: 100n,
          salesOrderId: 10n,
          mfgProductId: 2n,
          mfgProduct: product,
          skuName: null,
          totalQty: 5,
          shippedQty: 0,
          deliveryDate: null,
          wireMaterialId: 60n,
          cushionMaterialId: 90n,
          wireMaterial,
          cushionMaterial,
        },
      ]);
      prisma.bomOption.findMany.mockResolvedValue([option('WIRE', 60n), option('CUSHION', 90n)]);

      const result = await service.create(
        createDto({ wireMaterialId: '60', cushionMaterialId: '90' }),
      );

      expect(prisma.salesOrder.create).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
          data: expect.objectContaining({
            items: {
              create: [
                expect.objectContaining({
                  mfgProductId: 2n,
                  wireMaterialId: 60n,
                  cushionMaterialId: 90n,
                }),
              ],
            },
          }),
        }),
      );
      expect(prisma.productionInvoiceItem.createMany).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            salesOrderItemId: 100n,
            wireMaterialId: 60n,
            cushionMaterialId: 90n,
          }),
        ],
      });
      expect(result.items[0].wireMaterial).toEqual({
        materialId: '60',
        materialCode: 'SHT08',
        materialName: 'Day nau',
        imageUrl: null,
      });
      expect(result.items[0].cushionMaterial?.materialCode).toBe('NEM-A');
    });

    describe('updateItem đổi loại dây/nệm', () => {
      const item = {
        id: 5n,
        salesOrderId: 10n,
        mfgProductId: 2n,
        totalQty: 10,
        shippedQty: 0,
        mfgProduct: product,
        wireMaterialId: 60n,
        cushionMaterialId: null,
      };

      it('đổi dây hợp lệ khi lệnh chưa duyệt: cập nhật dòng đơn và đồng bộ PI item', async () => {
        prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
        prisma.salesOrderItem.findUnique.mockResolvedValue(item);
        prisma.bomOption.findMany.mockResolvedValue([option('WIRE', 60n), option('WIRE', 61n)]);
        prisma.productionInvoiceItem.findFirst.mockResolvedValue(null); // chưa có lệnh sản xuất
        prisma.salesOrderItem.update.mockResolvedValue({ ...item, wireMaterialId: 61n });

        await service.updateItem('10', '5', { wireMaterialId: '61' });

        expect(prisma.salesOrderItem.update).toHaveBeenCalledWith(
          expect.objectContaining({
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
            data: expect.objectContaining({ wireMaterialId: 61n }),
          }),
        );
        expect(prisma.productionInvoiceItem.updateMany).toHaveBeenCalledWith({
          where: { salesOrderItemId: 5n, cancelledAt: null },
          data: { wireMaterialId: 61n, cushionMaterialId: undefined },
        });
      });

      it('chặn đổi khi lệnh sản xuất của dòng đã được duyệt (409)', async () => {
        prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
        prisma.salesOrderItem.findUnique.mockResolvedValue(item);
        prisma.bomOption.findMany.mockResolvedValue([option('WIRE', 60n), option('WIRE', 61n)]);
        prisma.productionInvoiceItem.findFirst.mockResolvedValue({ id: 77n }); // đã có lệnh sản xuất

        await expect(service.updateItem('10', '5', { wireMaterialId: '61' })).rejects.toThrow(
          ConflictException,
        );
        expect(prisma.salesOrderItem.update).not.toHaveBeenCalled();
        expect(prisma.productionInvoiceItem.findFirst).toHaveBeenCalledWith({
          where: { salesOrderItemId: 5n, productionOrder: { isNot: null }, cancelledAt: null },
          select: { id: true },
        });
      });

      it('dây mới không nằm trong tick -> 400, không đụng dữ liệu', async () => {
        prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
        prisma.salesOrderItem.findUnique.mockResolvedValue(item);
        prisma.bomOption.findMany.mockResolvedValue([option('WIRE', 60n)]);

        await expect(service.updateItem('10', '5', { wireMaterialId: '99' })).rejects.toThrow(
          BadRequestException,
        );
        expect(prisma.salesOrderItem.update).not.toHaveBeenCalled();
      });

      it('LS2: bản định mức bỏ hết tick dây -> gửi null bỏ chọn, ghi NULL vào dòng đơn và PI item', async () => {
        prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
        prisma.salesOrderItem.findUnique.mockResolvedValue(item);
        prisma.bomOption.findMany.mockResolvedValue([]); // bản ACTIVE không còn tick nào
        prisma.productionInvoiceItem.findFirst.mockResolvedValue(null);
        prisma.salesOrderItem.update.mockResolvedValue({ ...item, wireMaterialId: null });

        await service.updateItem('10', '5', { wireMaterialId: null });

        expect(prisma.salesOrderItem.update).toHaveBeenCalledWith(
          expect.objectContaining({
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
            data: expect.objectContaining({ wireMaterialId: null }),
          }),
        );
        expect(prisma.productionInvoiceItem.updateMany).toHaveBeenCalledWith({
          where: { salesOrderItemId: 5n, cancelledAt: null },
          data: { wireMaterialId: null, cushionMaterialId: undefined },
        });
      });

      it('LS2: bỏ chọn dây khi định mức vẫn có tick dây -> 400 bắt buộc chọn', async () => {
        prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
        prisma.salesOrderItem.findUnique.mockResolvedValue(item);
        prisma.bomOption.findMany.mockResolvedValue([option('WIRE', 60n)]);

        await expect(service.updateItem('10', '5', { wireMaterialId: '' })).rejects.toThrow(
          BadRequestException,
        );
        expect(prisma.salesOrderItem.update).not.toHaveBeenCalled();
      });
    });
  });

  // 20/11/2026 (T2-2): đơn có dòng nằm trong lượt tính phương án cắt chưa dùng thì báo trước + chặn xoá.
  describe('lượt tính phương án cắt chưa dùng chặn xoá đơn', () => {
    const openSolveRow = {
      productionInvoiceItemId: 7n,
      productionInvoiceItem: { salesOrderId: 10n },
      cuttingProposal: { source: 'SOLVER' },
    };

    it('findOne: deleteBlockedReason nêu lượt tính chưa dùng và màn Tối ưu cắt sắt', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.cuttingProposalItem.findMany.mockResolvedValue([openSolveRow]);

      const result = await service.findOne('10');
      expect(result.deleteBlockedReason).toContain('lượt tính phương án cắt chưa dùng');
      expect(result.deleteBlockedReason).toContain('màn Tối ưu cắt sắt');
      expect(prisma.cuttingProposalItem.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            cuttingProposal: {
              status: { in: ['CALCULATING', 'DRAFT', 'FAILED'] },
              productionOrderId: null,
              productionInvoiceId: null,
            },
            productionInvoiceItem: { salesOrderId: { in: [10n] }, productionInvoiceId: null },
          },
        }),
      );
    });

    it('dòng nằm trong bảng cắt nhập từ tool: chỉ sang chỗ thống kê Phôi xoá bảng', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.cuttingProposalItem.findMany.mockResolvedValue([
        { ...openSolveRow, cuttingProposal: { source: 'IMPORT' } },
      ]);

      const { deleteBlockedReason } = await service.findOne('10');
      expect(deleteBlockedReason).toContain('1 dòng đang nằm trong bảng cắt đã nhập');
      expect(deleteBlockedReason).toContain('"Nhập bảng cắt" > "Đã nhập"');
      expect(deleteBlockedReason).not.toContain('Tối ưu cắt sắt');
    });

    it('đơn có cả dòng ERP tính lẫn dòng trong bảng đã nhập: chỉ đếm dòng của bảng đang báo', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.cuttingProposalItem.findMany.mockResolvedValue([
        openSolveRow,
        { ...openSolveRow, productionInvoiceItemId: 8n },
        { ...openSolveRow, productionInvoiceItemId: 9n, cuttingProposal: { source: 'IMPORT' } },
      ]);

      const { deleteBlockedReason } = await service.findOne('10');
      expect(deleteBlockedReason).toContain('có 1 dòng đang nằm trong bảng cắt đã nhập');
    });

    it('findAll: 1 truy vấn cho cả trang, chỉ đơn có lượt tính mới bị báo', async () => {
      prisma.salesOrder.findMany.mockResolvedValue([
        orderWithItems({ id: 10n }),
        orderWithItems({ id: 20n }),
      ]);
      prisma.salesOrder.count.mockResolvedValue(2);
      prisma.cuttingProposalItem.findMany.mockResolvedValue([openSolveRow]);

      const result = await service.findAll({ page: 1, limit: 20, sortOrder: 'desc' } as never);
      expect(result.data.find((o) => o.id === '10')?.deleteBlockedReason).toContain(
        'lượt tính phương án cắt chưa dùng',
      );
      expect(result.data.find((o) => o.id === '20')?.deleteBlockedReason).toBeNull();
      expect(prisma.cuttingProposalItem.findMany).toHaveBeenCalledTimes(1);
    });

    it('remove: 409 đúng câu đó, đơn và lượt tính còn nguyên', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.cuttingProposalItem.findMany.mockResolvedValue([openSolveRow]);

      const p = service.remove('10');
      await expect(p).rejects.toThrow(ConflictException);
      await expect(p).rejects.toThrow(/lượt tính phương án cắt chưa dùng/);
      expect(prisma.cuttingProposalItem.deleteMany).not.toHaveBeenCalled();
      expect(prisma.salesOrder.delete).not.toHaveBeenCalled();
    });

    it('remove: lượt tính được mở ra giữa chừng (đếm lại trong transaction) vẫn 409', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.productionInvoiceItem.findMany.mockResolvedValue([{ id: 7n }]);
      prisma.cuttingProposalItem.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([openSolveRow]);

      await expect(service.remove('10')).rejects.toThrow(/lượt tính phương án cắt chưa dùng/);
      expect(prisma.salesOrder.delete).not.toHaveBeenCalled();
    });

    it('remove: khoá từng dòng PI theo id tăng dần rồi dọn dòng ghim của lượt SUPERSEDED trước khi xoá dòng PI', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.productionInvoiceItem.findMany.mockResolvedValue([{ id: 7n }, { id: 9n }]);

      await service.remove('10');

      expect(prisma.productionInvoiceItem.findMany).toHaveBeenCalledWith({
        where: { salesOrderId: 10n },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
      expect(prisma.cuttingProposalItem.deleteMany).toHaveBeenCalledWith({
        where: {
          productionInvoiceItemId: { in: [7n, 9n] },
          cuttingProposal: { status: 'SUPERSEDED' },
        },
      });
      expect(prisma.cuttingProposalItem.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.productionInvoiceItem.deleteMany.mock.invocationCallOrder[0],
      );
      expect(prisma.salesOrder.delete).toHaveBeenCalled();
    });

    it('remove: P2003 lúc xoá -> 409 "đang được dùng ở chứng từ khác"', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.salesOrder.delete.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('fk', { code: 'P2003', clientVersion: 'x' }),
      );

      await expect(service.remove('10')).rejects.toThrow(
        'Đơn hàng đang được dùng ở chứng từ khác - không xoá được',
      );
    });
  });

  describe('findAll', () => {
    it('gộp deleteBlockedReason cho nhiều order qua đúng 1 query findMany, không count() riêng từng order (N+1)', async () => {
      prisma.salesOrder.findMany.mockResolvedValue([
        orderWithItems({ id: 10n, code: 'PO-10' }),
        orderWithItems({ id: 20n, code: 'PO-20' }),
      ]);
      prisma.salesOrder.count.mockResolvedValue(2);
      // 24/09: query giờ tải MỌI PI item của trang (dùng chung cho resolveStages()), lọc "đã gộp"
      // (productionInvoiceId != null) trong bộ nhớ - dòng của PO-20 chưa gộp không được tính.
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        {
          id: 1n,
          productionInvoiceId: 71n,
          salesOrderId: 10n,
          mfgProductId: 2n,
          productionInvoice: null,
          productionOrder: null,
        },
        {
          id: 2n,
          productionInvoiceId: null,
          salesOrderId: 20n,
          mfgProductId: 2n,
          productionInvoice: null,
          productionOrder: null,
        },
      ]);

      const result = await service.findAll({ page: 1, limit: 20, sortOrder: 'desc' } as never);

      expect(result.data.find((o) => o.id === '10')?.deleteBlockedReason).toContain(
        'gộp vào Phiếu sản xuất',
      );
      expect(result.data.find((o) => o.id === '20')?.deleteBlockedReason).toBeNull();
      expect(prisma.productionInvoiceItem.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.productionInvoiceItem.count).not.toHaveBeenCalled();
    });
  });

  describe('cancelHistory - các lần Sếp duyệt huỷ lệnh của dòng đơn (01/12/2026)', () => {
    const soItem = (id: bigint) => ({
      id,
      salesOrderId: 10n,
      mfgProductId: 2n,
      mfgProduct: product,
      skuName: 'Ghe A',
      totalQty: 10,
      shippedQty: 0,
      status: 'LEN_KE_HOACH',
      deliveryDate: null,
      wireMaterial: null,
      cushionMaterial: null,
      cancelledAt: null,
      cancelReason: null,
    });
    const req = (over: Record<string, unknown>) => ({
      id: 1n,
      reason: 'Khách đổi mẫu',
      decisionNote: null,
      decidedAt: new Date('2026-11-30T10:00:00Z'),
      replacementItem: { lsxCode: null },
      productionOrder: {
        poNumber: 'PO-1',
        quantity: 12,
        productionInvoiceItem: {
          salesOrderItemId: 100n,
          lsxCode: 'LSX-1',
          productionInvoice: { code: 'PI-1' },
        },
      },
      ...over,
    });

    it('dòng huỷ 2 lần: mới nhất đứng đầu; lenhCode lấy lsxCode của dòng thay thế khi lsxCode đã chuyển; dòng chưa huỷ = []', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(
        orderWithItems({ items: [soItem(100n), soItem(101n)] }),
      );
      // query đã orderBy decidedAt desc ở DB - mock trả đúng thứ tự đó
      prisma.productionOrderCancelRequest.findMany.mockResolvedValue([
        req({
          id: 2n,
          decidedAt: new Date('2026-12-01T08:00:00Z'),
          decisionNote: 'Làm lại đi',
          replacementItem: { lsxCode: 'LSX-2' },
          productionOrder: {
            poNumber: 'PO-2',
            quantity: 12,
            productionInvoiceItem: {
              salesOrderItemId: 100n,
              lsxCode: null,
              productionInvoice: { code: 'PI-1' },
            },
          },
        }),
        req({ id: 1n }),
      ]);

      const result = await service.findOne('10');
      const [a, b] = result.items;
      expect(a.cancelHistory.map((h) => h.requestId)).toEqual(['2', '1']);
      expect(a.cancelHistory[0]).toEqual({
        requestId: '2',
        lenhCode: 'LSX-2',
        cancelledAt: new Date('2026-12-01T08:00:00Z'),
        reason: 'Khách đổi mẫu',
        decisionNote: 'Làm lại đi',
        quantity: 12,
      });
      expect(a.cancelHistory[1].lenhCode).toBe('LSX-1');
      expect(a.cancelHistory[1].decisionNote).toBeNull();
      expect(b.cancelHistory).toEqual([]);
    });

    it('chỉ hỏi request APPROVED, đúng các dòng đơn của đơn', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems({ items: [soItem(100n)] }));
      await service.findOne('10');
      expect(prisma.productionOrderCancelRequest.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            status: 'APPROVED',
            productionOrder: { productionInvoiceItem: { salesOrderItemId: { in: [100n] } } },
          },
          orderBy: { decidedAt: 'desc' },
        }),
      );
    });

    it('findAll nhiều đơn: chỉ MỘT truy vấn lịch sử cho cả trang (không N+1)', async () => {
      prisma.salesOrder.findMany.mockResolvedValue([
        orderWithItems({ id: 10n, items: [soItem(100n)] }),
        orderWithItems({ id: 20n, items: [{ ...soItem(200n), salesOrderId: 20n }] }),
      ]);
      prisma.salesOrder.count.mockResolvedValue(2);
      prisma.productionOrderCancelRequest.findMany.mockResolvedValue([req({})]);

      const result = await service.findAll({ page: 1, limit: 20, sortOrder: 'desc' } as never);

      expect(prisma.productionOrderCancelRequest.findMany).toHaveBeenCalledTimes(1);
      expect(result.data[0].items[0].cancelHistory).toHaveLength(1);
      expect(result.data[1].items[0].cancelHistory).toEqual([]);
    });

    it('đơn không có dòng nào -> không truy vấn', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      await service.findOne('10');
      expect(prisma.productionOrderCancelRequest.findMany).not.toHaveBeenCalled();
    });
  });

  // Đính chính audit toàn diện 09/09 (Trung bình/Bán hàng): remove() trước đây không kiểm tra gì -
  // xoá được đơn đã gộp PI/đã giao hàng một phần, "biến mất" khỏi Sales trong khi nhà máy vẫn sản
  // xuất/giao hàng theo đơn đó.
  describe('remove', () => {
    it('ném ConflictException khi đơn có dòng đã gộp vào 1 PI (productionInvoiceId != null)', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.productionInvoiceItem.count.mockResolvedValue(1);

      await expect(service.remove('10')).rejects.toThrow(ConflictException);
      expect(prisma.salesOrder.delete).not.toHaveBeenCalled();
    });

    it('ném ConflictException khi đơn có dòng đã giao hàng một phần (shippedQty > 0)', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(
        orderWithItems({
          items: [
            {
              id: 100n,
              salesOrderId: 10n,
              mfgProductId: 2n,
              mfgProduct: product,
              skuName: 'Ghe A',
              totalQty: 10,
              shippedQty: 3,
            },
          ],
        }),
      );

      await expect(service.remove('10')).rejects.toThrow(ConflictException);
      expect(prisma.salesOrder.delete).not.toHaveBeenCalled();
    });

    // 10/09: người dùng yêu cầu xoá PO phải cascade luôn ProductionInvoiceItem/SalesOrderItem sinh
    // cùng lúc tạo PO - không để lại "dữ liệu sản xuất mồ côi không có PO đứng sau". An toàn vì
    // guard ở trên đã đảm bảo productionInvoiceId = null cho mọi item (chưa gộp PI thật).
    it('xoá bình thường: cascade xoá productionInvoiceItem + salesOrderItem + vỏ ProductionInvoice rỗng TRONG transaction trước khi hard-delete order thật', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(
        orderWithItems({
          items: [
            {
              id: 100n,
              salesOrderId: 10n,
              mfgProductId: 2n,
              mfgProduct: product,
              skuName: 'Ghe A',
              totalQty: 10,
              shippedQty: 0,
            },
          ],
        }),
      );

      await service.remove('10');

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.productionInvoice.deleteMany).toHaveBeenCalledWith({
        where: { salesOrderId: 10n },
      });
      expect(prisma.productionInvoiceItem.deleteMany).toHaveBeenCalledWith({
        where: { salesOrderId: 10n },
      });
      expect(prisma.salesOrderItem.deleteMany).toHaveBeenCalledWith({
        where: { salesOrderId: 10n },
      });
      expect(prisma.salesOrder.delete).toHaveBeenCalledWith({ where: { id: 10n } });

      // Thứ tự: mọi deleteMany PHẢI chạy trước salesOrder.delete (con trước cha).
      const deleteOrderCallOrder = prisma.salesOrder.delete.mock.invocationCallOrder[0];
      const piDeleteCallOrder = prisma.productionInvoice.deleteMany.mock.invocationCallOrder[0];
      const piItemDeleteCallOrder =
        prisma.productionInvoiceItem.deleteMany.mock.invocationCallOrder[0];
      const orderItemDeleteCallOrder = prisma.salesOrderItem.deleteMany.mock.invocationCallOrder[0];
      expect(piDeleteCallOrder).toBeLessThan(deleteOrderCallOrder);
      expect(piItemDeleteCallOrder).toBeLessThan(deleteOrderCallOrder);
      expect(orderItemDeleteCallOrder).toBeLessThan(deleteOrderCallOrder);
    });

    // Phần A – Đợt 10a
    it('ném ConflictException khi đơn có hàng trong booking chưa huỷ, không xoá gì', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.bookingLine.findFirst.mockResolvedValue({ booking: { bookingNo: 'BK0000123' } });

      await expect(service.remove('10')).rejects.toThrow(/booking BK0000123/);
      expect(prisma.bookingLine.deleteMany).not.toHaveBeenCalled();
      expect(prisma.salesOrderItem.deleteMany).not.toHaveBeenCalled();
      expect(prisma.salesOrder.delete).not.toHaveBeenCalled();
    });

    it('xoá đơn: dọn dòng booking của booking đã huỷ TRƯỚC khi xoá dòng đơn / dòng lệnh', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());

      await service.remove('10');

      expect(prisma.bookingLine.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            booking: { status: { in: ['DRAFT', 'CONFIRMED', 'SHIPPED'] } },
          }) as unknown,
        }),
      );
      expect(prisma.bookingLine.deleteMany).toHaveBeenCalledWith({
        where: { salesOrderItem: { salesOrderId: 10n } },
      });
      const bl = prisma.bookingLine.deleteMany.mock.invocationCallOrder[0];
      expect(bl).toBeLessThan(prisma.productionInvoiceItem.deleteMany.mock.invocationCallOrder[0]);
      expect(bl).toBeLessThan(prisma.salesOrderItem.deleteMany.mock.invocationCallOrder[0]);
    });

    // 10/09: SKU (PlanForm) gắn sẵn vào đơn qua linkExistingSkus() KHÔNG bị xoá khi xoá PO - chỉ
    // gỡ liên kết (salesOrderId = null), giữ nguyên dữ liệu độc lập của KHSX (định mức, lịch sử
    // duyệt...). Bắt buộc phải gỡ vì SalesOrder giờ hard-delete thật - nếu không gỡ, Postgres sẽ
    // chặn bởi lỗi khoá ngoại (PlanForm.salesOrderId vẫn trỏ về đơn sắp bị xoá).
    it('gỡ liên kết (KHÔNG xoá) PlanForm/SKU còn gắn vào đơn trước khi hard-delete order', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.planForm.findMany.mockResolvedValue([{ id: 500n, salesOrderId: 10n }]);

      await service.remove('10');

      expect(prisma.planForm.update).toHaveBeenCalledWith({
        where: { id: 500n },
        data: { salesOrderId: null },
      });
      const skuUnlinkCallOrder = prisma.planForm.update.mock.invocationCallOrder[0];
      const deleteOrderCallOrder = prisma.salesOrder.delete.mock.invocationCallOrder[0];
      expect(skuUnlinkCallOrder).toBeLessThan(deleteOrderCallOrder);
    });
  });

  describe('updateItem', () => {
    it('throws 404 when the item does not belong to the order', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.salesOrderItem.findUnique.mockResolvedValue({ id: 5n, salesOrderId: 999n });

      await expect(service.updateItem('10', '5', { totalQty: 2 })).rejects.toThrow(
        NotFoundException,
      );
    });

    // Medium fix: totalQty trước đây sửa được vô hạn định kể cả sau khi đã ghim vào
    // ProductionInvoiceItem.quantity (chỉ ghim 1 lần lúc PI tạo, không tự đồng bộ lại) - sản xuất
    // làm theo số cũ trong khi đơn hàng thực tế đã đổi, không ai được cảnh báo.
    const linkedItem = {
      id: 5n,
      salesOrderId: 10n,
      mfgProductId: 2n,
      totalQty: 10,
      mfgProduct: product,
    };

    it('chặn sửa totalQty khi sản phẩm đã ghim vào 1 ProductionInvoiceItem (PI gộp - salesOrderId ghim thẳng trên item)', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.salesOrderItem.findUnique.mockResolvedValue(linkedItem);
      prisma.productionInvoiceItem.findFirst.mockResolvedValue({ id: 77n });

      await expect(service.updateItem('10', '5', { totalQty: 20 })).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.salesOrderItem.update).not.toHaveBeenCalled();
      expect(prisma.productionInvoiceItem.findFirst).toHaveBeenCalledWith({
        where: {
          mfgProductId: 2n,
          productionInvoiceId: { not: null },
          cancelledAt: null,
          OR: [
            { salesOrderItemId: 5n },
            { salesOrderItemId: null, salesOrderId: 10n },
            { salesOrderItemId: null, productionInvoice: { salesOrderId: 10n } },
          ],
        },
      });
    });

    it('cho phép sửa totalQty khi chưa ghim PI nào; L6 16/11: dòng sản xuất chưa gom đi theo số mới', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.salesOrderItem.findUnique.mockResolvedValue(linkedItem);
      prisma.productionInvoiceItem.findFirst.mockResolvedValue(null);
      prisma.salesOrderItem.update.mockResolvedValue({ ...linkedItem, totalQty: 20 });

      const result = await service.updateItem('10', '5', { totalQty: 20 });
      expect(result.totalQty).toBe(20);
      expect(prisma.productionInvoiceItem.updateMany).toHaveBeenCalledWith({
        where: { salesOrderItemId: 5n, productionInvoiceId: null },
        data: { quantity: 20 },
      });
    });

    it('Tính cắt nháp đợt 4: dòng đơn đang chia 2 phần chờ lên lệnh -> chỉ cộng phần chênh vào phần sau cùng (không nhân đôi)', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.salesOrderItem.findUnique.mockResolvedValue(linkedItem);
      prisma.productionInvoiceItem.findFirst.mockResolvedValue(null);
      prisma.productionInvoiceItem.findMany.mockResolvedValueOnce([
        { id: 30n, quantity: 6 },
        { id: 31n, quantity: 4 },
      ]);
      prisma.salesOrderItem.update.mockResolvedValue({ ...linkedItem, totalQty: 13 });

      await service.updateItem('10', '5', { totalQty: 13 });
      expect(prisma.productionInvoiceItem.findMany).toHaveBeenCalledWith({
        where: { salesOrderItemId: 5n, productionInvoiceId: null, cancelledAt: null },
        select: { id: true, quantity: true },
        orderBy: { id: 'asc' },
      });
      expect(prisma.productionInvoiceItem.update).toHaveBeenCalledWith({
        where: { id: 31n },
        data: { quantity: 7 },
      });
      expect(prisma.productionInvoiceItem.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: { quantity: 13 } }),
      );
    });

    it('Tính cắt nháp đợt 5: đổi số -> khoá dòng như lúc tính, ghi số mới rồi mới huỷ nháp lệch số; báo sau commit', async () => {
      const drafts = [{ id: 81n, wasCalculating: true, requestedById: 'u-qlsx', label: 'GHE-1' }];
      const cutting = {
        cancelStaleDraftsForSalesInTx: jest.fn().mockResolvedValue(drafts),
        afterDraftsCancelled: jest.fn().mockResolvedValue(undefined),
      };
      const svc = new SalesOrdersService(
        prisma as unknown as PrismaServiceType,
        { publishEntityChanged: jest.fn() } as unknown as RealtimeService,
        service['cls'],
        cutting as unknown as CuttingProposalsService,
      );
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.salesOrderItem.findUnique.mockResolvedValue(linkedItem);
      prisma.productionInvoiceItem.findFirst.mockResolvedValue(null);
      prisma.productionInvoiceItem.findMany.mockResolvedValueOnce([{ id: 30n, quantity: 10 }]);
      prisma.salesOrderItem.update.mockResolvedValue({ ...linkedItem, totalQty: 8 });

      await svc.updateItem('10', '5', { totalQty: 8 });
      expect(cutting.cancelStaleDraftsForSalesInTx).toHaveBeenCalledWith(prisma, [30n]);
      expect(prisma.productionInvoiceItem.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        cutting.cancelStaleDraftsForSalesInTx.mock.invocationCallOrder[0],
      );
      expect(cutting.afterDraftsCancelled).toHaveBeenCalledWith(
        drafts,
        expect.stringContaining('Sales đổi số bộ'),
        null,
      );
    });

    it('Tính cắt nháp đợt 4: giảm quá phần sau cùng của dòng đang chia nhiều phần -> 409, không ghi', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.salesOrderItem.findUnique.mockResolvedValue(linkedItem);
      prisma.productionInvoiceItem.findFirst.mockResolvedValue(null);
      prisma.productionInvoiceItem.findMany.mockResolvedValueOnce([
        { id: 30n, quantity: 6 },
        { id: 31n, quantity: 4 },
      ]);
      prisma.salesOrderItem.update.mockResolvedValue({ ...linkedItem, totalQty: 5 });

      await expect(service.updateItem('10', '5', { totalQty: 5 })).rejects.toThrow(/chia 2 phần/);
      expect(prisma.productionInvoiceItem.update).not.toHaveBeenCalled();
    });

    it('L6 16/11: KHSX gom dòng này đúng lúc Sales sửa số (đọc lại thấy đã gom) -> 409', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.salesOrderItem.findUnique.mockResolvedValue(linkedItem);
      prisma.productionInvoiceItem.findFirst
        .mockResolvedValueOnce(null) // lúc kiểm trước: chưa gom
        .mockResolvedValueOnce({ id: 77n }); // đọc lại trong transaction: vừa gom
      prisma.salesOrderItem.update.mockResolvedValue({ ...linkedItem, totalQty: 20 });

      await expect(service.updateItem('10', '5', { totalQty: 20 })).rejects.toThrow(
        /vừa được KHSX gom/,
      );
    });

    it('vẫn cho sửa field KHÁC (vd status) dù đã ghim PI, miễn không đổi totalQty', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.salesOrderItem.findUnique.mockResolvedValue(linkedItem);
      prisma.productionInvoiceItem.findFirst.mockResolvedValue({ id: 77n });
      prisma.salesOrderItem.update.mockResolvedValue({
        ...linkedItem,
        status: SalesOrderItemStatus.DONG_GOI,
      });

      await service.updateItem('10', '5', { status: SalesOrderItemStatus.DONG_GOI, totalQty: 10 });
      expect(prisma.salesOrderItem.update).toHaveBeenCalled();
    });
  });

  describe('addItem', () => {
    it('L6 16/11: thêm dòng vào đơn có sẵn cũng tạo dòng sản xuất chưa gom (cùng transaction)', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.mfgProduct.findUnique.mockResolvedValue(product);
      prisma.salesOrderItem.findMany.mockResolvedValue([]);
      const deliveryDate = new Date('2026-12-20');
      prisma.salesOrderItem.create.mockResolvedValue({
        id: 6n,
        salesOrderId: 10n,
        mfgProductId: 2n,
        totalQty: 15,
        deliveryDate,
        wireMaterialId: null,
        cushionMaterialId: null,
        mfgProduct: product,
      });

      await service.addItem('10', {
        mfgProductId: '2',
        totalQty: 15,
        deliveryDate: '2026-12-20',
      });

      expect(prisma.$transaction).toHaveBeenCalled();
      expect(prisma.productionInvoiceItem.create).toHaveBeenCalledWith({
        data: {
          productionInvoiceId: null,
          mfgProductId: 2n,
          salesOrderId: 10n,
          salesOrderItemId: 6n,
          wireMaterialId: null,
          cushionMaterialId: null,
          quantity: 15,
          deliveryDeadline: deliveryDate,
        },
      });
      // Nhật ký dòng đơn 19/11: thêm dòng ghi 1 dòng CREATE trong cùng transaction
      expect(prisma.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'CREATE',
          tableName: 'SalesOrderItem',
          recordId: '6',
          newValue: expect.objectContaining({ totalQty: 15, mfgProductId: '2' }) as unknown,
        }) as unknown,
      });
    });
  });

  describe('nhật ký dòng đơn (19/11)', () => {
    const base = {
      id: 5n,
      salesOrderId: 10n,
      mfgProductId: 2n,
      skuName: null,
      totalQty: 10,
      status: null,
      deliveryDate: new Date('2026-12-20'),
      wireMaterialId: null,
      cushionMaterialId: null,
      mfgProduct: product,
    };

    it('sửa số lượng -> ghi UPDATE kèm giá trị cũ / mới', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.salesOrderItem.findUnique.mockResolvedValue(base);
      prisma.productionInvoiceItem.findFirst.mockResolvedValue(null);
      prisma.salesOrderItem.update.mockResolvedValue({ ...base, totalQty: 12 });

      await service.updateItem('10', '5', { totalQty: 12 });

      expect(prisma.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'UPDATE',
          tableName: 'SalesOrderItem',
          recordId: '5',
          oldValue: expect.objectContaining({ totalQty: 10 }) as unknown,
          newValue: expect.objectContaining({ totalQty: 12 }) as unknown,
        }) as unknown,
      });
    });

    it('lưu mà không đổi gì -> không ghi nhật ký', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.salesOrderItem.findUnique.mockResolvedValue(base);
      prisma.salesOrderItem.update.mockResolvedValue(base);

      await service.updateItem('10', '5', {});

      expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });
  });
  // Huỷ lệnh câu 2 (nghiệp vụ 24/11/2026): Sales huỷ 1 dòng đơn khi khách huỷ hẳn.
  describe('cancelItem', () => {
    const line = (overrides: Record<string, unknown> = {}) => ({
      id: 5n,
      salesOrderId: 10n,
      mfgProductId: 2n,
      totalQty: 10,
      shippedQty: 0,
      cancelledAt: null,
      cancelReason: null,
      mfgProduct: product,
      wireMaterial: null,
      cushionMaterial: null,
      ...overrides,
    });
    beforeEach(() => {
      (service['cls'].get as jest.Mock).mockReturnValue('u-sales');
      prisma.salesOrder.findUnique.mockResolvedValue(orderWithItems());
      prisma.salesOrderItem.findMany.mockResolvedValue([]);
    });

    it('huỷ dòng chưa lên lệnh: gắn cancelledAt cho dòng SKU chưa gom + ghi lý do', async () => {
      prisma.salesOrderItem.findUnique.mockResolvedValue(line());
      prisma.productionInvoiceItem.findMany.mockResolvedValueOnce([
        { id: 70n, productionInvoiceId: null, cancelledAt: null },
      ]);
      prisma.salesOrderItem.update.mockImplementation(
        ({ data }: { data: Record<string, unknown> }) => Promise.resolve(line(data)),
      );
      const res = await service.cancelItem('10', '5', { reason: ' Khách huỷ ' });
      expect(prisma.productionInvoiceItem.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [70n] }, productionInvoiceId: null },
        data: { cancelledAt: expect.any(Date) as Date },
      });
      expect(prisma.salesOrderItem.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            cancelledById: 'u-sales',
            cancelReason: 'Khách huỷ',
          }) as object,
        }),
      );
      expect(res.cancelReason).toBe('Khách huỷ');
    });

    it('chặn khi dòng còn lệnh sản xuất sống (KHSX phải đề nghị huỷ lệnh trước)', async () => {
      prisma.salesOrderItem.findUnique.mockResolvedValue(line());
      prisma.productionInvoiceItem.findMany.mockResolvedValueOnce([
        { id: 70n, productionInvoiceId: 3n, cancelledAt: null },
      ]);
      await expect(service.cancelItem('10', '5', { reason: 'x' })).rejects.toThrow(
        /đề nghị huỷ lệnh/,
      );
      expect(prisma.salesOrderItem.update).not.toHaveBeenCalled();
    });

    it('cho huỷ khi lệnh cũ đã huỷ (dòng SKU cũ cancelledAt) - không đụng dòng đã huỷ', async () => {
      prisma.salesOrderItem.findUnique.mockResolvedValue(line());
      prisma.productionInvoiceItem.findMany.mockResolvedValueOnce([
        { id: 70n, productionInvoiceId: 3n, cancelledAt: new Date() },
        { id: 71n, productionInvoiceId: null, cancelledAt: null },
      ]);
      prisma.salesOrderItem.update.mockResolvedValue(line({ cancelledAt: new Date() }));
      await service.cancelItem('10', '5', { reason: 'x' });
      expect(prisma.productionInvoiceItem.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: { in: [71n] }, productionInvoiceId: null } }),
      );
    });

    it('chặn khi đã xuất, đã huỷ, hoặc đang trong booking', async () => {
      prisma.salesOrderItem.findUnique.mockResolvedValueOnce(line({ shippedQty: 2 }));
      await expect(service.cancelItem('10', '5', { reason: 'x' })).rejects.toThrow(/đã xuất 2 bộ/);
      prisma.salesOrderItem.findUnique.mockResolvedValueOnce(line({ cancelledAt: new Date() }));
      await expect(service.cancelItem('10', '5', { reason: 'x' })).rejects.toThrow(/đã huỷ rồi/);
      prisma.salesOrderItem.findUnique.mockResolvedValueOnce(line());
      prisma.bookingLine.findFirst.mockResolvedValueOnce({ booking: { bookingNo: 'BK1' } });
      await expect(service.cancelItem('10', '5', { reason: 'x' })).rejects.toThrow(/booking BK1/);
      expect(prisma.salesOrderItem.update).not.toHaveBeenCalled();
    });

    it('Tính cắt nháp đợt 5 (07/12/2026 câu 6): dòng đang nằm trong nháp -> vẫn huỷ được, nháp tự huỷ rồi báo người bấm Tính', async () => {
      const drafts = [{ id: 80n, wasCalculating: false, requestedById: 'u-qlsx', label: 'GHE-1' }];
      const cutting = {
        cancelStaleDraftsForSalesInTx: jest.fn().mockResolvedValue(drafts),
        afterDraftsCancelled: jest.fn().mockResolvedValue(undefined),
      };
      const svc = new SalesOrdersService(
        prisma as unknown as PrismaServiceType,
        { publishEntityChanged: jest.fn() } as unknown as RealtimeService,
        service['cls'],
        cutting as unknown as CuttingProposalsService,
      );
      prisma.salesOrderItem.findUnique.mockResolvedValue(line());
      prisma.productionInvoiceItem.findMany.mockResolvedValueOnce([
        { id: 70n, productionInvoiceId: null, cancelledAt: null },
      ]);
      prisma.salesOrderItem.update.mockResolvedValue(line({ cancelledAt: new Date() }));
      await svc.cancelItem('10', '5', { reason: 'x' });
      // Gọi SAU khi đã gắn cancelledAt cho dòng SKU (nháp đọc dòng đã huỷ -> không còn dùng được).
      expect(cutting.cancelStaleDraftsForSalesInTx).toHaveBeenCalledWith(prisma, [70n]);
      expect(prisma.productionInvoiceItem.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        cutting.cancelStaleDraftsForSalesInTx.mock.invocationCallOrder[0],
      );
      expect(cutting.afterDraftsCancelled).toHaveBeenCalledWith(
        drafts,
        expect.stringContaining('Sales huỷ dòng'),
        'u-sales',
      );
    });

    it('updateItem chặn sửa dòng đã huỷ', async () => {
      prisma.salesOrderItem.findUnique.mockResolvedValue(line({ cancelledAt: new Date() }));
      await expect(service.updateItem('10', '5', { totalQty: 3 })).rejects.toThrow(/đã huỷ/);
    });
  });
});
