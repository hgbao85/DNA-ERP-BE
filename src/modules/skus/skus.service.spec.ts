import {
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { Prisma, ReviewDecision } from '../../generated/prisma/client';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { BomRevisionsService } from '../bom-revisions/bom-revisions.service';
import { CloudinaryService } from '../uploads/cloudinary.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { REOPEN_REASON, SkusService } from './skus.service';

/** Id giả lập cho các nhóm vật tư hệ thống (seed sẵn ở prisma/seed.ts) - dùng xuyên suốt các
 *  test dưới đây thay cho MaterialKind đã xoá. Sơn/Phụ kiện/Bao bì đều dùng chung OTHER. */
const SYSTEM_GROUP_IDS = {
  STEEL_BAR: 901n,
  WIRE: 902n,
  NAIL: 903n,
  OTHER: 904n,
  PLASTIC_BUTTON: 905n,
  RIVET: 906n,
} as const;

/** Đọc `{ data }` từ 1 lệnh gọi `prisma.auditLog.create.mock.calls[n]` không qua `any` - jest.Mock
 *  không giữ type tham số thật của hàm giả lập, nên tự khai type tối thiểu cần dùng ở test dưới. */
interface AuditLogCreateData {
  tableName: string;
  recordId: string;
  oldValue: Record<string, unknown>;
  newValue: Record<string, unknown>;
}

function auditLogCreateData(call: unknown): AuditLogCreateData {
  return (call as [{ data: AuditLogCreateData }])[0].data;
}

describe('SkusService', () => {
  let service: SkusService;
  let bomRevisionsService: {
    create: jest.Mock;
    activateInTransaction: jest.Mock;
    forkForAdminOverride: jest.Mock;
    activateForAdminOverride: jest.Mock;
    discardReopenDraft: jest.Mock;
    restoreBranchFromActive: jest.Mock;
  };
  let cloudinaryService: { deleteByUrl: jest.Mock };
  let notificationsService: { emit: jest.Mock; resolve: jest.Mock };
  let prisma: {
    salesOrder: { findUnique: jest.Mock };
    mfgProduct: { findUnique: jest.Mock; findUniqueOrThrow: jest.Mock; update: jest.Mock };
    bossRejection: { create: jest.Mock };
    systemConfig: { findUniqueOrThrow: jest.Mock };
    salesOrderItem: {
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
    };
    bomOption: { deleteMany: jest.Mock; createMany: jest.Mock; findMany: jest.Mock };
    planForm: {
      create: jest.Mock;
      delete: jest.Mock;
      findUnique: jest.Mock;
      findFirst: jest.Mock;
      findMany: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
      findUniqueOrThrow: jest.Mock;
      count: jest.Mock;
    };
    planFormManhReview: { upsert: jest.Mock; deleteMany: jest.Mock; updateMany: jest.Mock };
    planFormDetailReview: { upsert: jest.Mock; deleteMany: jest.Mock; updateMany: jest.Mock };
    productionInvoice: { create: jest.Mock; update: jest.Mock; findMany: jest.Mock };
    productionInvoiceItem: { create: jest.Mock; count: jest.Mock };
    productionOrder: { count: jest.Mock };
    materialInspectionRequest: { count: jest.Mock };
    productVariant: { count: jest.Mock };
    bomRevision: { findFirst: jest.Mock; findMany: jest.Mock; count: jest.Mock };
    piece: { findMany: jest.Mock; create: jest.Mock; update: jest.Mock };
    segmentSpec: { upsert: jest.Mock };
    material: { findMany: jest.Mock; update: jest.Mock };
    materialGroup: { findUnique: jest.Mock; findMany: jest.Mock };
    bomPiece: { deleteMany: jest.Mock; createMany: jest.Mock; findMany: jest.Mock };
    pieceBom: { deleteMany: jest.Mock; createMany: jest.Mock; findMany: jest.Mock };
    pieceMaterialItem: { deleteMany: jest.Mock; createMany: jest.Mock; findMany: jest.Mock };
    pieceMaterialYield: { deleteMany: jest.Mock; createMany: jest.Mock; findMany: jest.Mock };
    materialYieldRecipe: { findMany: jest.Mock };
    consumableBom: { deleteMany: jest.Mock; createMany: jest.Mock; findMany: jest.Mock };
    bomAccessoryItem: { deleteMany: jest.Mock; createMany: jest.Mock; findMany: jest.Mock };
    auditLog: { create: jest.Mock; findMany: jest.Mock };
    user: { findMany: jest.Mock };
    $transaction: jest.Mock;
    $executeRawUnsafe: jest.Mock;
    $queryRaw: jest.Mock;
  };

  const mfgProduct = { id: 2n, factoryCode: 'SKU-01', name: 'Ghe A' };
  const planForm = (overrides: Record<string, unknown> = {}) => ({
    id: 5n,
    salesOrderId: 1n,
    mfgProductId: 2n,
    productionInvoiceId: null,
    status: 'IN_PROGRESS',
    note: null,
    origin: null,
    bossApproveIdempotencyKey: null,
    bossRejectReason: null,
    manhForwardedAt: null,
    detailForwardedAt: null,
    createdById: 'user-1',
    createdAt: new Date(),
    updatedAt: new Date(),
    mfgProduct,
    salesOrder: { customer: { name: 'Khach A' } },
    productionInvoice: null,
    manhReviews: [],
    detailReviews: [],
    ...overrides,
  });

  beforeEach(() => {
    prisma = {
      salesOrder: { findUnique: jest.fn() },
      mfgProduct: {
        findUnique: jest.fn(),
        // Việc 6: cổng số bộ / cont khi gửi Giám đốc đọc lại MfgProduct trong transaction - mặc định đã có load cont nhập tay 40.
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 2n,
          boxLengthCm: null,
          boxWidthCm: null,
          boxHeightCm: null,
          boxesPerSet: 1,
          loadContManual: 40,
          loadContFormula: null,
          loadCont: 40,
        }),
        update: jest.fn(),
      },
      bossRejection: { create: jest.fn().mockResolvedValue({ id: 1n }) },
      systemConfig: {
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ containerVolumeM3: { toNumber: () => 68 } }),
      },
      salesOrderItem: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      bomOption: {
        deleteMany: jest.fn(),
        createMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      planForm: {
        create: jest.fn(),
        delete: jest.fn(),
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
      },
      planFormManhReview: { upsert: jest.fn(), deleteMany: jest.fn(), updateMany: jest.fn() },
      planFormDetailReview: { upsert: jest.fn(), deleteMany: jest.fn(), updateMany: jest.fn() },
      productionInvoice: {
        create: jest.fn(),
        update: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      productionInvoiceItem: { create: jest.fn(), count: jest.fn().mockResolvedValue(0) },
      productionOrder: { count: jest.fn().mockResolvedValue(0) },
      materialInspectionRequest: { count: jest.fn().mockResolvedValue(0) },
      productVariant: { count: jest.fn().mockResolvedValue(0) },
      // Mặc định "chưa có BomRevision nào" (reconstructQuotaBatch trả manhData/detailQuota
      // null nhanh, không chạm tới các bảng dòng con) - test nào cần dữ liệu thật sẽ override.
      bomRevision: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      piece: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        update: jest.fn(),
      },
      segmentSpec: { upsert: jest.fn() },
      material: { findMany: jest.fn().mockResolvedValue([]), update: jest.fn() },
      // Mặc định: mọi lookup theo systemKey trả đúng nhóm hệ thống giả lập (mirror seed.ts
      // thật) - test nào muốn giả lập "seed chưa chạy" tự override findUnique -> null.
      materialGroup: {
        findUnique: jest.fn((args: { where: { systemKey?: string } }) => {
          const key = args.where.systemKey as keyof typeof SYSTEM_GROUP_IDS | undefined;
          const id = key ? SYSTEM_GROUP_IDS[key] : undefined;
          return Promise.resolve(id != null ? { id, name: key, systemKey: key } : null);
        }),
        findMany: jest.fn().mockResolvedValue(
          Object.entries(SYSTEM_GROUP_IDS).map(([systemKey, id]) => ({
            id,
            name: systemKey,
            systemKey,
          })),
        ),
      },
      bomPiece: {
        deleteMany: jest.fn(),
        createMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      pieceBom: {
        deleteMany: jest.fn(),
        createMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      pieceMaterialItem: {
        deleteMany: jest.fn(),
        createMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      pieceMaterialYield: {
        deleteMany: jest.fn(),
        createMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      // Lỗi C: kiểm "vật tư ra đã bật tồn chung thì không tick đi kèm đan" (mặc định: chưa công thức nào bật).
      materialYieldRecipe: { findMany: jest.fn().mockResolvedValue([]) },
      consumableBom: {
        deleteMany: jest.fn(),
        createMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      bomAccessoryItem: {
        deleteMany: jest.fn(),
        createMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      auditLog: { create: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma))),
      $executeRawUnsafe: jest.fn(),
      // T3-08: trạng thái đọc lại (khoá dòng) lúc nộp định mức.
      $queryRaw: jest.fn().mockResolvedValue([{ status: 'IN_PROGRESS' }]),
    };
    bomRevisionsService = {
      create: jest.fn(),
      activateInTransaction: jest.fn(),
      forkForAdminOverride: jest.fn().mockResolvedValue(11n),
      activateForAdminOverride: jest.fn(),
      discardReopenDraft: jest.fn(),
      restoreBranchFromActive: jest.fn().mockResolvedValue({ draftId: 11n, activeId: 10n }),
    };
    cloudinaryService = { deleteByUrl: jest.fn().mockResolvedValue(undefined) };
    notificationsService = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue(undefined),
    };
    const cls = { isActive: jest.fn().mockReturnValue(false), get: jest.fn(), getId: jest.fn() };
    service = new SkusService(
      prisma as unknown as PrismaServiceType,
      bomRevisionsService as unknown as BomRevisionsService,
      cloudinaryService as unknown as CloudinaryService,
      notificationsService as unknown as NotificationsService,
      cls as unknown as ClsService<AppClsStore>,
    );
  });

  describe('create', () => {
    it('resolves an existing PI for the (salesOrder, product) pair instead of creating a new one', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue({ id: 1n, customer: { name: 'Khach A' } });
      prisma.mfgProduct.findUnique.mockResolvedValue(mfgProduct);
      prisma.planForm.findFirst.mockResolvedValue({ productionInvoiceId: 99n });
      prisma.planForm.create.mockResolvedValue(planForm({ productionInvoiceId: 99n }));

      const result = await service.create({ salesOrderId: '1', mfgProductId: '2' }, 'user-1');

      expect(result.productionInvoiceId).toBe('99');
      expect(prisma.productionInvoice.create).not.toHaveBeenCalled();
    });

    it('throws 404 when the sales order does not exist', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue(null);

      await expect(
        service.create({ salesOrderId: '999', mfgProductId: '2' }, 'user-1'),
      ).rejects.toThrow(NotFoundException);
    });

    // Audit 2026-08-20 (Medium "resolveProductionInvoice lấy dòng đầu tiên") - xác nhận với
    // Nghiệp vụ: 1 Sales Order CÓ THỂ có 2 dòng cùng mfgProductId (vd giao 2 đợt khác ngày), nên
    // tự dò findFirst không đủ tin cậy khi ghim quantity/deliveryDeadline vào PI mới. Caller biết
    // chắc dòng nào (vd FE truyền salesOrderItemId tường minh) phải ghim ĐÚNG dòng đó, không phải
    // dòng đầu tiên tìm thấy.
    it('dùng đúng salesOrderItemId tường minh để ghim PI mới, không tự dò findFirst khi có sẵn', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue({ id: 1n, customer: { name: 'Khach A' } });
      prisma.mfgProduct.findUnique.mockResolvedValue(mfgProduct);
      prisma.planForm.findFirst.mockResolvedValue(null); // chưa có PI nào cho cặp này
      prisma.salesOrderItem.findUnique.mockResolvedValue({
        id: 77n,
        salesOrderId: 1n,
        mfgProductId: 2n,
        totalQty: 60,
        deliveryDate: new Date('2026-09-01'),
      });
      prisma.productionInvoice.create.mockResolvedValue({ id: 500n });
      prisma.planForm.create.mockResolvedValue(planForm({ productionInvoiceId: 500n }));

      await service.create(
        { salesOrderId: '1', mfgProductId: '2', salesOrderItemId: '77' },
        'user-1',
      );

      expect(prisma.salesOrderItem.findFirst).not.toHaveBeenCalled();
      expect(prisma.salesOrderItem.findUnique).toHaveBeenCalledWith({ where: { id: 77n } });
      expect(prisma.productionInvoiceItem.create).toHaveBeenCalledWith({
        data: {
          productionInvoiceId: 500n,
          mfgProductId: 2n,
          quantity: 60,
          deliveryDeadline: new Date('2026-09-01'),
        },
      });
    });

    it('từ chối salesOrderItemId không thuộc đúng đơn hàng/sản phẩm đang tạo SKU', async () => {
      prisma.salesOrder.findUnique.mockResolvedValue({ id: 1n, customer: { name: 'Khach A' } });
      prisma.mfgProduct.findUnique.mockResolvedValue(mfgProduct);
      prisma.planForm.findFirst.mockResolvedValue(null);
      // Dòng này thuộc salesOrderId=2 (khác đơn đang tạo SKU, id=1) - phải bị từ chối.
      prisma.salesOrderItem.findUnique.mockResolvedValue({
        id: 77n,
        salesOrderId: 2n,
        mfgProductId: 2n,
        totalQty: 60,
        deliveryDate: null,
      });

      await expect(
        service.create({ salesOrderId: '1', mfgProductId: '2', salesOrderItemId: '77' }, 'user-1'),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.productionInvoice.create).not.toHaveBeenCalled();
    });
  });

  describe('update (sửa tên/mã SKU + khách hàng)', () => {
    it('cho sửa customerName khi IN_PROGRESS, không đụng MfgProduct', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.planForm.update.mockResolvedValue(planForm({ customerName: 'Khach moi' }));

      const result = await service.update('5', { customerName: 'Khach moi' });

      expect(prisma.planForm.update).toHaveBeenCalledWith({
        where: { id: 5n },
        data: { customerName: 'Khach moi' },
        include: expect.anything() as unknown,
      });
      expect(prisma.mfgProduct.update).not.toHaveBeenCalled();
      expect(result.customerName).toBe('Khach moi');
    });

    it('từ chối sửa (kể cả customerName) khi không còn IN_PROGRESS', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'WAITING_BOSS_APPROVAL' }));

      await expect(service.update('5', { customerName: 'Khach moi' })).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.planForm.update).not.toHaveBeenCalled();
    });

    it('cho sửa tên/mã SKU khi MfgProduct chưa bị bất kỳ bảng nào khác dùng', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.planForm.update.mockResolvedValue(
        planForm({ mfgProduct: { id: 2n, factoryCode: 'SKU-02', name: 'Ghe B' } }),
      );

      await service.update('5', { factoryCode: 'SKU-02', name: 'Ghe B' });

      expect(prisma.mfgProduct.update).toHaveBeenCalledWith({
        where: { id: 2n },
        data: { factoryCode: 'SKU-02', name: 'Ghe B' },
      });
    });

    it.each([
      ['SalesOrderItem (PO)', 'salesOrderItem'],
      ['ProductionInvoiceItem (PI)', 'productionInvoiceItem'],
      ['ProductionOrder', 'productionOrder'],
      ['ProductVariant', 'productVariant'],
    ] as const)('chặn sửa tên/mã khi sản phẩm đang dùng chung bởi %s', async (_label, key) => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma[key].count.mockResolvedValue(1);

      await expect(service.update('5', { factoryCode: 'SKU-02' })).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.mfgProduct.update).not.toHaveBeenCalled();
    });

    it('chặn sửa tên/mã khi còn PlanForm khác (khác id) dùng chung sản phẩm', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.planForm.count.mockResolvedValue(1);

      await expect(service.update('5', { name: 'Ghe B' })).rejects.toThrow(ConflictException);
      expect(prisma.mfgProduct.update).not.toHaveBeenCalled();
    });

    it('chặn sửa tên/mã khi sản phẩm có BomRevision khác (không phải revision của chính SKU này)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.count.mockResolvedValue(1);

      await expect(service.update('5', { name: 'Ghe B' })).rejects.toThrow(ConflictException);
      expect(prisma.mfgProduct.update).not.toHaveBeenCalled();
    });

    it('cho đổi factoryCode trùng với sản phẩm khác (2 khách có thể dùng cùng mã SKU)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.mfgProduct.findUnique.mockResolvedValue({ id: 999n, factoryCode: 'SKU-99' });
      prisma.planForm.update.mockResolvedValue(
        planForm({ mfgProduct: { id: 2n, factoryCode: 'SKU-99', name: 'Ghe A' } }),
      );

      await service.update('5', { factoryCode: 'SKU-99' });

      expect(prisma.mfgProduct.update).toHaveBeenCalledWith({
        where: { id: 2n },
        data: { factoryCode: 'SKU-99', name: undefined },
      });
    });
  });

  // 20/11/2026 (T4-7): mảnh rỗng bị chặn từ đầu hàm, trước khi tạo bản nháp.
  describe('updateManhQuota - pieces rỗng (T4-7)', () => {
    it.each([[{ pieces: [] }], [{}]])(
      '400 "Cần ít nhất 1 mảnh" và không tạo bản nháp: %j',
      async (extra) => {
        prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
        prisma.bomRevision.findFirst.mockResolvedValue(null);

        await expect(service.updateManhQuota('5', { enteredBy: 'x', ...extra })).rejects.toThrow(
          new BadRequestException('Cần ít nhất 1 mảnh'),
        );
        expect(bomRevisionsService.create).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
      },
    );

    it('Admin ghi đè trên SKU APPROVED mà gửi rỗng: 400, không fork bản mới', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'APPROVED' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'ACTIVE' });

      await expect(
        service.updateManhQuota('5', { pieces: [], enteredBy: 'a' }, 'admin-1', ['ADMIN']),
      ).rejects.toThrow('Cần ít nhất 1 mảnh');
      expect(bomRevisionsService.forkForAdminOverride).not.toHaveBeenCalled();
    });
  });

  // 20/11/2026 (XOA-SKU phần A): xoá SKU kiểm tham chiếu trong transaction, câu 409 rõ ràng.
  describe('remove (XOA-SKU)', () => {
    it('409 "lệnh kiểm tra vật tư" khi SKU còn lệnh kiểm tra; không xoá gì', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm());
      prisma.materialInspectionRequest.count.mockResolvedValue(1);

      const p = service.remove('5');
      await expect(p).rejects.toThrow(ConflictException);
      await expect(p).rejects.toThrow(/1 lệnh kiểm tra vật tư.*không xoá được/);
      expect(prisma.planForm.delete).not.toHaveBeenCalled();
      expect(prisma.planFormManhReview.deleteMany).not.toHaveBeenCalled();
    });

    it('xoá được khi không có tham chiếu: dọn review + planForm rồi xoá ảnh', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ imageUrl: 'https://x/y.png' }));

      await service.remove('5');
      expect(prisma.planFormManhReview.deleteMany).toHaveBeenCalledWith({
        where: { planFormId: 5n },
      });
      expect(prisma.planFormDetailReview.deleteMany).toHaveBeenCalledWith({
        where: { planFormId: 5n },
      });
      expect(prisma.planForm.delete).toHaveBeenCalledWith({ where: { id: 5n } });
      expect(cloudinaryService.deleteByUrl).toHaveBeenCalledWith('https://x/y.png');
    });

    it('P2003 lúc xoá -> 409 "đang được dùng ở chứng từ khác"', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm());
      prisma.planForm.delete.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('fk', { code: 'P2003', clientVersion: 'x' }),
      );

      const p = service.remove('5');
      await expect(p).rejects.toThrow(ConflictException);
      await expect(p).rejects.toThrow('SKU đang được dùng ở chứng từ khác - không xoá được');
      expect(cloudinaryService.deleteByUrl).not.toHaveBeenCalled();
    });
  });

  describe('mảnh gỗ (needsGo, 11/12/2026)', () => {
    const check = (pieces: unknown[]) =>
      (
        service as unknown as { assertWoodPiecesHaveNoSteel: (p: unknown[]) => void }
      ).assertWoodPiecesHaveNoSteel(pieces);

    it('chặn mảnh gỗ có khai đoạn sắt', () => {
      expect(() =>
        check([{ name: 'Mặt bàn gỗ', needsGo: true, segments: [{ materialId: '1' }] }]),
      ).toThrow(/Mặt bàn gỗ/);
    });

    it('cho mảnh gỗ không sắt và mảnh sắt thường cùng SKU', () => {
      expect(() =>
        check([
          { name: 'Mặt bàn gỗ', needsGo: true, segments: [] },
          { name: 'Khung chân', segments: [{ materialId: '1' }] },
        ]),
      ).not.toThrow();
    });
  });

  describe('updateManhQuota (segments Sắt)', () => {
    it('resolves-or-creates Piece + SegmentSpec and writes BomPiece/PieceBom on a lazily-created DRAFT revision', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue(null); // chưa có revision nào
      bomRevisionsService.create.mockResolvedValue({ id: '10' });
      prisma.piece.findMany.mockResolvedValue([]); // Piece chưa tồn tại -> tạo mới
      prisma.piece.create.mockResolvedValue({ id: 20n });
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-25', materialGroupId: null },
      ]);
      prisma.segmentSpec.upsert.mockResolvedValue({ id: 40n });
      // Không còn auto-advance status khi nhập liệu (2 nhánh giờ độc lập) - status giữ IN_PROGRESS.
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      const result = await service.updateManhQuota('5', {
        pieces: [
          {
            name: 'Manh tua',
            qtyPerUnit: 2,
            segments: [{ materialId: '30', cutLengthMm: 930, qtyPerPiece: 4 }],
          },
        ],
        enteredBy: 'NV Sat',
      });

      expect(result.status).toBe('IN_PROGRESS');
      expect(bomRevisionsService.create).toHaveBeenCalledWith('2', '5');
      // Vật tư chưa thuộc nhóm nào (materialGroupId: null) -> tự gán vào nhóm Sắt hệ thống.
      expect(prisma.material.update).toHaveBeenCalledWith({
        where: { id: 30n },
        data: { materialGroupId: SYSTEM_GROUP_IDS.STEEL_BAR },
      });
      expect(prisma.pieceBom.deleteMany).toHaveBeenCalledWith({ where: { bomRevisionId: 10n } });
      expect(prisma.bomPiece.deleteMany).toHaveBeenCalledWith({ where: { bomRevisionId: 10n } });
      expect(prisma.bomPiece.createMany).toHaveBeenCalledWith({
        data: [
          {
            bomRevisionId: 10n,
            pieceId: 20n,
            qtyPerUnit: 2,
            isWoven: false,
            needsHan: true,
            needsSon: true,
            needsGo: false,
          },
        ],
      });
      expect(prisma.pieceBom.createMany).toHaveBeenCalledWith({
        data: [
          {
            bomRevisionId: 10n,
            mfgProductId: 2n,
            pieceId: 20n,
            segmentSpecId: 40n,
            qtyPerPiece: 4,
            processSteps: [],
            note: null,
          },
        ],
      });
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- jest.Mock.calls typing
      const upsertCall = prisma.planFormManhReview.upsert.mock.calls[0][0] as { update: unknown };
      expect(upsertCall.update).toEqual(
        expect.objectContaining({ status: null, reason: null, reviewedAt: null }),
      );
    });

    it('clears manhForwardedAt (and reverts WAITING_BOSS_APPROVAL back to IN_PROGRESS) when the manh track is re-submitted after already having been forwarded', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({
          status: 'WAITING_BOSS_APPROVAL',
          manhForwardedAt: new Date(),
          detailForwardedAt: new Date(),
        }),
      );
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.piece.findMany.mockResolvedValue([]);
      prisma.piece.create.mockResolvedValue({ id: 20n });
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-25', materialGroupId: SYSTEM_GROUP_IDS.STEEL_BAR },
      ]);
      prisma.segmentSpec.upsert.mockResolvedValue({ id: 40n });
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      await service.updateManhQuota(
        '5',
        {
          pieces: [
            {
              name: 'Manh tua',
              qtyPerUnit: 2,
              segments: [{ materialId: '30', cutLengthMm: 930, qtyPerPiece: 4 }],
            },
          ],
          enteredBy: 'NV Sat',
        },
        'admin-1',
        ['ADMIN'],
      );

      expect(prisma.planForm.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            manhForwardedAt: null,
            manhDraft: Prisma.JsonNull,
            manhDraftSavedAt: null,
            manhDraftSavedBy: null,
            status: 'IN_PROGRESS',
          },
        }),
      );
    });

    it.each(['manh', 'detail'] as const)(
      'T3-08: đang chờ Giám đốc duyệt thì người không phải Admin nộp lại định mức %s bị 409, không ghi',
      async (track) => {
        prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'WAITING_BOSS_APPROVAL' }));
        prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
        prisma.$queryRaw.mockResolvedValue([{ status: 'WAITING_BOSS_APPROVAL' }]);
        prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
        const submit =
          track === 'manh'
            ? service.updateManhQuota('5', {
                pieces: [{ name: 'Manh tua', qtyPerUnit: 2, segments: [] }],
                enteredBy: 'NV Sat',
              })
            : service.updateDetailQuota('5', { detailLines: [], enteredBy: 'NV Son' });

        await expect(submit).rejects.toThrow('đang chờ Giám đốc duyệt');
        expect(prisma.planForm.update).not.toHaveBeenCalled();
      },
    );

    it('rejects a segment whose material belongs to a different group', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.piece.findMany.mockResolvedValue([{ id: 20n, name: 'Manh tua', code: 'MANH-TUA' }]);
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SON-01', materialGroupId: SYSTEM_GROUP_IDS.OTHER },
      ]);

      await expect(
        service.updateManhQuota('5', {
          pieces: [
            {
              name: 'Manh tua',
              qtyPerUnit: 2,
              segments: [{ materialId: '30', cutLengthMm: 930, qtyPerPiece: 4 }],
            },
          ],
          enteredBy: 'NV Sat',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('T4-9 (19/11/2026): 2 mảnh trùng tên (sau trim, không phân biệt hoa thường) -> 400 "Hai mảnh trùng tên", không xoá/ghi gì', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      const seg = [{ materialId: '30', cutLengthMm: 930, qtyPerPiece: 4 }];

      await expect(
        service.updateManhQuota('5', {
          pieces: [
            { name: 'Manh tua', qtyPerUnit: 2, segments: seg },
            { name: '  MANH TUA ', qtyPerUnit: 1, segments: seg },
          ],
          enteredBy: 'NV Sat',
        }),
      ).rejects.toThrow('Hai mảnh trùng tên: Manh tua');
      expect(prisma.bomPiece.deleteMany).not.toHaveBeenCalled();
      expect(prisma.bomPiece.createMany).not.toHaveBeenCalled();
    });

    it('rejects editing quota once the owned revision is no longer DRAFT (already approved)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'ACTIVE' });

      await expect(
        service.updateManhQuota('5', {
          pieces: [{ name: 'Manh tua', qtyPerUnit: 1, segments: [] }],
          enteredBy: 'NV Sat',
        }),
      ).rejects.toThrow(ConflictException);
    });

    // 2026-10-01: Sắt chia 3 nhóm con (Phần mềm/Tự tính/Vật tư thành phẩm) - segments (PieceBom/
    // SegmentSpec) chỉ nhận material nhóm con SOFTWARE.
    it('rejects a segment whose material is already classified as a different Sắt sub-group (SELF_CALC)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.piece.findMany.mockResolvedValue([{ id: 20n, name: 'Manh tua', code: 'MANH-TUA' }]);
      prisma.material.findMany.mockResolvedValue([
        {
          id: 31n,
          code: 'SAT-LA-01',
          materialGroupId: SYSTEM_GROUP_IDS.STEEL_BAR,
          steelSubGroup: 'SELF_CALC',
        },
      ]);

      await expect(
        service.updateManhQuota('5', {
          pieces: [
            {
              name: 'Manh tua',
              qtyPerUnit: 2,
              segments: [{ materialId: '31', cutLengthMm: 930, qtyPerPiece: 4 }],
            },
          ],
          enteredBy: 'NV Sat',
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('updateManhQuota (materialLines Dây/Đinh/Tán rút/Nút nhựa trong mảnh)', () => {
    /** Các lần hỏi ảnh của dòng mảnh lần lượt trả `responses`; lần hỏi vải sofa (where.pieceMaterialKind) trả rỗng. */
    const mockPhotoQueries = (...responses: unknown[][]) => {
      let i = 0;
      prisma.pieceMaterialItem.findMany.mockImplementation(
        (args: { where?: { pieceMaterialKind?: unknown } }) =>
          Promise.resolve(
            args?.where?.pieceMaterialKind ? [] : responses[Math.min(i++, responses.length - 1)],
          ),
      );
    };
    // 2026-10-24: mọi dòng Dây PHẢI là màu dây đã tick (không có "dây cố định"). Các test dưới đây dùng
    // vật tư Dây id 60, nên mặc định bản định mức đã tick đúng màu đó (wireOptions bỏ trống = giữ tick sẵn có).
    beforeEach(() => {
      prisma.bomOption.findMany.mockResolvedValue([{ materialId: 60n }]);
    });

    it('chặn dòng Dây không nằm trong danh sách màu dây đã tick (không có "dây cố định")', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.bomOption.findMany.mockResolvedValue([{ materialId: 61n }]); // chỉ tick màu 61, KHÔNG có 60
      prisma.material.findMany.mockResolvedValue([
        { id: 60n, code: 'DAY-2LY', name: 'Dây 2 ly', materialGroupId: null },
      ]);

      const attempt = service.updateManhQuota('5', {
        pieces: [
          {
            name: 'Manh tua',
            qtyPerUnit: 2,
            segments: [],
            materialLines: [{ group: 'WIRE', materialId: '60', qtyPerPiece: 3 }],
          },
        ],
        enteredBy: 'NV Day',
      });

      await expect(attempt).rejects.toThrow(BadRequestException);
      await expect(attempt).rejects.toThrow(/DAY-2LY.*chưa nằm trong danh sách màu dây/);
      expect(prisma.pieceMaterialItem.createMany).not.toHaveBeenCalled();
    });

    it('wireOptions gửi kèm là danh sách quyết định: dây ngoài danh sách mới bị chặn dù tick cũ có nó', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.material.findMany.mockResolvedValue([
        { id: 60n, code: 'DAY-2LY', name: 'Dây 2 ly', materialGroupId: null },
      ]);

      await expect(
        service.updateManhQuota('5', {
          pieces: [
            {
              name: 'Manh tua',
              qtyPerUnit: 2,
              segments: [],
              materialLines: [{ group: 'WIRE', materialId: '60', qtyPerPiece: 3 }],
            },
          ],
          wireOptions: ['61'], // tick mới không còn 60 (dù tick cũ trong DB có 60)
          enteredBy: 'NV Day',
        }),
      ).rejects.toThrow(/DAY-2LY.*chưa nằm trong danh sách màu dây/);
      expect(prisma.bomOption.findMany).not.toHaveBeenCalled();
    });

    it('resolves the "Dây" system MaterialGroup and writes PieceMaterialItem for a WIRE line', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.piece.findMany.mockResolvedValue([{ id: 20n, name: 'Manh tua', code: 'MANH-TUA' }]);
      prisma.material.findMany.mockResolvedValue([
        { id: 60n, code: 'DAY-2LY', materialGroupId: null },
      ]);
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      await service.updateManhQuota('5', {
        pieces: [
          {
            name: 'Manh tua',
            qtyPerUnit: 2,
            segments: [],
            materialLines: [{ group: 'WIRE', materialId: '60', qtyPerPiece: 3 }],
          },
        ],
        enteredBy: 'NV Day',
      });

      expect(prisma.material.update).toHaveBeenCalledWith({
        where: { id: 60n },
        data: { materialGroupId: SYSTEM_GROUP_IDS.WIRE },
      });
      expect(prisma.pieceMaterialItem.createMany).toHaveBeenCalledWith({
        data: [
          {
            bomRevisionId: 10n,
            mfgProductId: 2n,
            pieceId: 20n,
            materialId: 60n,
            qtyPerPiece: 3,
            note: null,
            photoUrl: null,
            includeInWeaving: false,
          },
        ],
      });
    });

    it('2026-09-11: giữ includeInWeaving=true cho dòng PLASTIC_BUTTON (Nút nhựa) khi client gửi true', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.piece.findMany.mockResolvedValue([
        { id: 20n, name: 'Manh tua', code: 'MANH-TUA', isWoven: false },
      ]);
      prisma.material.findMany.mockResolvedValue([
        { id: 62n, code: 'NUT-01', materialGroupId: SYSTEM_GROUP_IDS.PLASTIC_BUTTON },
      ]);
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      await service.updateManhQuota('5', {
        pieces: [
          {
            name: 'Manh tua',
            qtyPerUnit: 2,
            segments: [],
            materialLines: [
              { group: 'PLASTIC_BUTTON', materialId: '62', qtyPerPiece: 4, includeInWeaving: true },
            ],
          },
        ],
        enteredBy: 'NV Nut',
      });

      expect(prisma.pieceMaterialItem.createMany).toHaveBeenCalledWith({
        data: [expect.objectContaining({ materialId: 62n, includeInWeaving: true })],
      });
    });

    it('2026-09-11: ép includeInWeaving=false cho nhóm khác PLASTIC_BUTTON dù client gửi true (vd WIRE)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.piece.findMany.mockResolvedValue([
        { id: 20n, name: 'Manh tua', code: 'MANH-TUA', isWoven: false },
      ]);
      prisma.material.findMany.mockResolvedValue([
        { id: 60n, code: 'DAY-2LY', materialGroupId: SYSTEM_GROUP_IDS.WIRE },
      ]);
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      await service.updateManhQuota('5', {
        pieces: [
          {
            name: 'Manh tua',
            qtyPerUnit: 2,
            segments: [],
            materialLines: [
              // includeInWeaving:true không hợp lệ cho WIRE (client cũ/lạ lỡ gửi) - phải bị ép false.
              { group: 'WIRE', materialId: '60', qtyPerPiece: 3, includeInWeaving: true },
            ],
          },
        ],
        enteredBy: 'NV Day',
      });

      expect(prisma.pieceMaterialItem.createMany).toHaveBeenCalledWith({
        data: [expect.objectContaining({ materialId: 60n, includeInWeaving: false })],
      });
    });

    it('xoá ảnh Cloudinary mồ côi khi dòng Dây đổi sang ảnh khác (full-replace)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.piece.findMany.mockResolvedValue([{ id: 20n, name: 'Manh tua', code: 'MANH-TUA' }]);
      prisma.material.findMany.mockResolvedValue([
        { id: 60n, code: 'DAY-2LY', materialGroupId: SYSTEM_GROUP_IDS.WIRE },
      ]);
      // Lần 1: ảnh cũ của bản đang ghi; lần 2 (sau commit): ảnh đó không còn dòng định mức nào dùng.
      mockPhotoQueries(
        [{ photoUrl: 'https://res.cloudinary.com/demo/image/upload/v1/old.jpg' }],
        [],
      );
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      await service.updateManhQuota('5', {
        pieces: [
          {
            name: 'Manh tua',
            qtyPerUnit: 2,
            segments: [],
            materialLines: [
              {
                group: 'WIRE',
                materialId: '60',
                qtyPerPiece: 3,
                photoUrl: 'https://res.cloudinary.com/demo/image/upload/v1/new.jpg',
              },
            ],
          },
        ],
        enteredBy: 'NV Day',
      });

      expect(cloudinaryService.deleteByUrl).toHaveBeenCalledTimes(1);
      expect(cloudinaryService.deleteByUrl).toHaveBeenCalledWith(
        'https://res.cloudinary.com/demo/image/upload/v1/old.jpg',
      );
    });

    it('L7 16/11: KHÔNG xoá ảnh "mồ côi" nếu bản định mức khác (bản cũ lệnh đang ghim) vẫn dùng ảnh đó', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.piece.findMany.mockResolvedValue([{ id: 20n, name: 'Manh tua', code: 'MANH-TUA' }]);
      prisma.material.findMany.mockResolvedValue([
        { id: 60n, code: 'DAY-2LY', materialGroupId: SYSTEM_GROUP_IDS.WIRE },
      ]);
      const oldUrl = 'https://res.cloudinary.com/demo/image/upload/v1/old.jpg';
      mockPhotoQueries([{ photoUrl: oldUrl }], [{ photoUrl: oldUrl }]);
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      await service.updateManhQuota('5', {
        pieces: [
          {
            name: 'Manh tua',
            qtyPerUnit: 2,
            segments: [],
            materialLines: [
              {
                group: 'WIRE',
                materialId: '60',
                qtyPerPiece: 3,
                photoUrl: 'https://res.cloudinary.com/demo/image/upload/v1/new.jpg',
              },
            ],
          },
        ],
        enteredBy: 'NV Day',
      });

      expect(prisma.pieceMaterialItem.findMany).toHaveBeenLastCalledWith({
        where: { photoUrl: { in: [oldUrl] } },
        select: { photoUrl: true },
      });
      expect(cloudinaryService.deleteByUrl).not.toHaveBeenCalled();
    });

    it('KHÔNG xoá ảnh khi dòng Dây gửi lại đúng photoUrl cũ (không đổi)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.piece.findMany.mockResolvedValue([{ id: 20n, name: 'Manh tua', code: 'MANH-TUA' }]);
      prisma.material.findMany.mockResolvedValue([
        { id: 60n, code: 'DAY-2LY', materialGroupId: SYSTEM_GROUP_IDS.WIRE },
      ]);
      const sameUrl = 'https://res.cloudinary.com/demo/image/upload/v1/same.jpg';
      mockPhotoQueries([{ photoUrl: sameUrl }]);
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      await service.updateManhQuota('5', {
        pieces: [
          {
            name: 'Manh tua',
            qtyPerUnit: 2,
            segments: [],
            materialLines: [{ group: 'WIRE', materialId: '60', qtyPerPiece: 3, photoUrl: sameUrl }],
          },
        ],
        enteredBy: 'NV Day',
      });

      expect(cloudinaryService.deleteByUrl).not.toHaveBeenCalled();
    });

    it('sets Piece.isWoven = true once a piece has both a Dây line and a Đinh line', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.piece.findMany.mockResolvedValue([
        { id: 20n, name: 'Manh tua', code: 'MANH-TUA', isWoven: false },
      ]);
      prisma.material.findMany.mockResolvedValue([
        { id: 60n, code: 'DAY-2LY', materialGroupId: SYSTEM_GROUP_IDS.WIRE },
        { id: 61n, code: 'DINH-01', materialGroupId: SYSTEM_GROUP_IDS.NAIL },
      ]);
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      await service.updateManhQuota('5', {
        pieces: [
          {
            name: 'Manh tua',
            qtyPerUnit: 2,
            segments: [],
            materialLines: [
              { group: 'WIRE', materialId: '60', qtyPerPiece: 3 },
              { group: 'NAIL', materialId: '61', qtyPerPiece: 4 },
            ],
          },
        ],
        enteredBy: 'NV Day',
      });

      expect(prisma.piece.update).toHaveBeenCalledWith({
        where: { id: 20n },
        data: { isWoven: true },
      });
    });

    it('resets Piece.isWoven = false once a previously-woven piece loses its Dây line, even though it still has Đinh', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.piece.findMany.mockResolvedValue([
        { id: 20n, name: 'Manh tua', code: 'MANH-TUA', isWoven: true },
      ]);
      prisma.material.findMany.mockResolvedValue([
        { id: 61n, code: 'DINH-01', materialGroupId: SYSTEM_GROUP_IDS.NAIL },
      ]);
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      await service.updateManhQuota('5', {
        pieces: [
          {
            name: 'Manh tua',
            qtyPerUnit: 2,
            segments: [],
            materialLines: [{ group: 'NAIL', materialId: '61', qtyPerPiece: 4 }],
          },
        ],
        enteredBy: 'NV Day',
      });

      expect(prisma.piece.update).toHaveBeenCalledWith({
        where: { id: 20n },
        data: { isWoven: false },
      });
    });

    it('resets Piece.isWoven = false once a previously-woven piece loses its Đinh line, even though it still has Dây', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.piece.findMany.mockResolvedValue([
        { id: 20n, name: 'Manh tua', code: 'MANH-TUA', isWoven: true },
      ]);
      prisma.material.findMany.mockResolvedValue([
        { id: 60n, code: 'DAY-2LY', materialGroupId: SYSTEM_GROUP_IDS.WIRE },
      ]);
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      await service.updateManhQuota('5', {
        pieces: [
          {
            name: 'Manh tua',
            qtyPerUnit: 2,
            segments: [],
            materialLines: [{ group: 'WIRE', materialId: '60', qtyPerPiece: 3 }],
          },
        ],
        enteredBy: 'NV Day',
      });

      expect(prisma.piece.update).toHaveBeenCalledWith({
        where: { id: 20n },
        data: { isWoven: false },
      });
    });

    it('does not touch Piece.isWoven when the desired value already matches', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.piece.findMany.mockResolvedValue([
        { id: 20n, name: 'Manh tua', code: 'MANH-TUA', isWoven: true },
      ]);
      prisma.material.findMany.mockResolvedValue([
        { id: 60n, code: 'DAY-2LY', materialGroupId: SYSTEM_GROUP_IDS.WIRE },
        { id: 61n, code: 'DINH-01', materialGroupId: SYSTEM_GROUP_IDS.NAIL },
      ]);
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      await service.updateManhQuota('5', {
        pieces: [
          {
            name: 'Manh tua',
            qtyPerUnit: 2,
            segments: [],
            materialLines: [
              { group: 'WIRE', materialId: '60', qtyPerPiece: 3 },
              { group: 'NAIL', materialId: '61', qtyPerPiece: 4 },
            ],
          },
        ],
        enteredBy: 'NV Day',
      });

      expect(prisma.piece.update).not.toHaveBeenCalled();
    });
  });

  // 2026-10-01: Vật tư thành phẩm (vd chân nhôm) hạ cấp từ PieceMaterialYield xuống
  // PieceMaterialItem (group=FINISHED_COMPONENT) - dùng chung cơ chế includeInWeaving với Nút
  // nhựa, nhưng KHÔNG có MaterialGroup riêng (nằm lồng trong Sắt qua steelSubGroup).
  describe('updateManhQuota (materialLines Vật tư thành phẩm - vd chân nhôm, 2026-10-01)', () => {
    it('viết PieceMaterialItem cho group=FINISHED_COMPONENT, tự gán material vào Sắt + nhóm con FINISHED_COMPONENT, giữ includeInWeaving=true', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.piece.findMany.mockResolvedValue([{ id: 20n, name: 'Tay trai', code: 'TAY-TRAI' }]);
      prisma.material.findMany.mockResolvedValue([
        { id: 95n, code: 'NHOM-02', materialGroupId: null, steelSubGroup: null },
      ]);
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      await service.updateManhQuota('5', {
        pieces: [
          {
            name: 'Tay trai',
            qtyPerUnit: 2,
            segments: [],
            materialLines: [
              {
                group: 'FINISHED_COMPONENT',
                materialId: '95',
                qtyPerPiece: 2,
                includeInWeaving: true,
              },
            ],
          },
        ],
        enteredBy: 'NV Sat',
      });

      expect(prisma.material.update).toHaveBeenCalledWith({
        where: { id: 95n },
        data: { materialGroupId: SYSTEM_GROUP_IDS.STEEL_BAR },
      });
      expect(prisma.material.update).toHaveBeenCalledWith({
        where: { id: 95n },
        data: { steelSubGroup: 'FINISHED_COMPONENT' },
      });
      expect(prisma.pieceMaterialItem.createMany).toHaveBeenCalledWith({
        data: [
          {
            bomRevisionId: 10n,
            mfgProductId: 2n,
            pieceId: 20n,
            materialId: 95n,
            qtyPerPiece: 2,
            note: null,
            photoUrl: null,
            includeInWeaving: true,
          },
        ],
      });
    });

    it('rejects a FINISHED_COMPONENT line whose material is already classified SOFTWARE (nhóm con Phần mềm)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.piece.findMany.mockResolvedValue([{ id: 20n, name: 'Tay trai', code: 'TAY-TRAI' }]);
      prisma.material.findMany.mockResolvedValue([
        {
          id: 32n,
          code: 'SAT-VUONG',
          materialGroupId: SYSTEM_GROUP_IDS.STEEL_BAR,
          steelSubGroup: 'SOFTWARE',
        },
      ]);

      await expect(
        service.updateManhQuota('5', {
          pieces: [
            {
              name: 'Tay trai',
              qtyPerUnit: 2,
              segments: [],
              materialLines: [{ group: 'FINISHED_COMPONENT', materialId: '32', qtyPerPiece: 2 }],
            },
          ],
          enteredBy: 'NV Sat',
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('updateManhQuota (materialYields - vật tư thành phẩm, vd chân nhôm)', () => {
    it('viết PieceMaterialYield cho piece needsHan=false, tự gán material vào Sắt + nhóm con SELF_CALC (lần dùng đầu tiên)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.piece.findMany.mockResolvedValue([{ id: 20n, name: 'Chan nhom', code: 'CHAN-NHOM' }]);
      prisma.material.findMany.mockResolvedValue([
        { id: 80n, code: 'NHOM-01', materialGroupId: null, steelSubGroup: null },
      ]);
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      await service.updateManhQuota('5', {
        pieces: [
          {
            name: 'Chan nhom',
            qtyPerUnit: 4,
            needsHan: false,
            needsSon: false,
            segments: [],
            materialYields: [{ materialId: '80', piecesPerBar: 12 }],
          },
        ],
        enteredBy: 'NV Sat',
      });

      // 2026-10-01: materialYields giờ PHẢI thuộc nhóm Sắt + nhóm con SELF_CALC (Tự tính) - lần
      // dùng đầu tiên (material chưa có nhóm/nhóm con nào) thì tự gán, mirror materialLines.
      expect(prisma.material.update).toHaveBeenCalledWith({
        where: { id: 80n },
        data: { materialGroupId: SYSTEM_GROUP_IDS.STEEL_BAR },
      });
      expect(prisma.material.update).toHaveBeenCalledWith({
        where: { id: 80n },
        data: { steelSubGroup: 'SELF_CALC' },
      });
      // qtyPerPiece không truyền -> mặc định 1, giữ nguyên hành vi trước 2026-09-03 (lúc đó
      // PieceMaterialYieldPurchaseService ngầm định 1 piece = 1 miếng vật tư thành phẩm).
      expect(prisma.pieceMaterialYield.createMany).toHaveBeenCalledWith({
        data: [
          {
            bomRevisionId: 10n,
            mfgProductId: 2n,
            pieceId: 20n,
            materialId: 80n,
            piecesPerBar: 12,
            qtyPerPiece: 1,
            processSteps: [],
          },
        ],
      });
    });

    // 2026-08-22: needsHan=true KHÔNG còn bị chặn - "pat" (cắt từ tấm sắt lá theo tỷ lệ cố định,
    // vẫn cần Hàn sau khi cắt) là vd thật. needsHan chỉ còn quyết định piece có báo thêm ở HAN
    // hay không, không còn quyết định piece có dùng materialYields được hay không.
    it('cho phép materialYields gắn cho piece needsHan=true ("pat", cắt từ tấm sắt lá nhưng vẫn cần Hàn)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.piece.findMany.mockResolvedValue([{ id: 21n, name: 'Pat', code: 'PAT-01' }]);
      prisma.material.findMany.mockResolvedValue([
        { id: 81n, code: 'TAM-SAT-LA-01', materialGroupId: null },
      ]);
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      // 2026-09-03: qtyPerPiece=3 - "1 pat gồm 3 miếng sắt lá" (tỷ lệ LẮP RÁP cho Sản xuất),
      // độc lập với piecesPerBar=6 - "1 tấm sắt lá cắt được 6 miếng" (tỷ lệ CẮT cho Mua hàng).
      await service.updateManhQuota('5', {
        pieces: [
          {
            name: 'Pat',
            qtyPerUnit: 2,
            needsHan: true,
            segments: [],
            materialYields: [
              { materialId: '81', piecesPerBar: 6, qtyPerPiece: 3, processSteps: ['CAT', 'UON'] },
            ],
          },
        ],
        enteredBy: 'NV Sat',
      });

      expect(prisma.pieceMaterialYield.createMany).toHaveBeenCalledWith({
        data: [
          {
            bomRevisionId: 10n,
            mfgProductId: 2n,
            pieceId: 21n,
            materialId: 81n,
            piecesPerBar: 6,
            qtyPerPiece: 3,
            processSteps: ['CAT', 'UON'],
          },
        ],
      });
    });
  });

  // Admin override (2026-10-15): sửa định mức của 1 SKU đã APPROVED (BomRevision ACTIVE) mà
  // không cần quay lại luồng duyệt KHSX/Sếp - xem SkusService.resolveNonDraftOrAdminOverride().
  // L7 16/11: ghi lên bản sao MỚI (forkForAdminOverride -> 11n) rồi kích hoạt, KHÔNG sửa bản 10n lệnh đang ghim.
  describe('updateManhQuota / updateDetailQuota (admin override trên SKU đã APPROVED)', () => {
    it('updateManhQuota: rejects khi BomRevision đã ACTIVE và actor KHÔNG phải ADMIN', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'APPROVED' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'ACTIVE' });

      await expect(
        service.updateManhQuota(
          '5',
          { pieces: [{ name: 'Manh tua', qtyPerUnit: 1, segments: [] }], enteredBy: 'NV Sat' },
          'user-1',
          ['PRODUCTION_PLANNER'],
        ),
      ).rejects.toThrow(ConflictException);
      expect(prisma.bomPiece.deleteMany).not.toHaveBeenCalled();
      expect(bomRevisionsService.forkForAdminOverride).not.toHaveBeenCalled();
    });

    it('updateManhQuota: vẫn rejects khi KHÔNG truyền actorRoles (mặc định [])', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'APPROVED' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'ACTIVE' });

      await expect(
        service.updateManhQuota(
          '5',
          { pieces: [{ name: 'Manh tua', qtyPerUnit: 1, segments: [] }], enteredBy: 'NV Sat' },
          'user-1',
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('updateManhQuota: ADMIN ghi đè được - ghi lên bản mới rồi kích hoạt, không đụng PlanForm/review, ghi AuditLog tay, không báo KHSX', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'APPROVED' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'ACTIVE' });
      prisma.piece.findMany.mockResolvedValue([{ id: 20n, name: 'Manh tua', isWoven: false }]);
      prisma.material.findMany.mockResolvedValue([
        { id: 30n, code: 'SAT-25', materialGroupId: SYSTEM_GROUP_IDS.STEEL_BAR },
      ]);
      prisma.segmentSpec.upsert.mockResolvedValue({ id: 40n });
      prisma.planForm.findUniqueOrThrow.mockResolvedValue(planForm({ status: 'APPROVED' }));

      const result = await service.updateManhQuota(
        '5',
        {
          pieces: [
            {
              name: 'Manh tua',
              qtyPerUnit: 9,
              segments: [{ materialId: '30', cutLengthMm: 930, qtyPerPiece: 4 }],
            },
          ],
          enteredBy: 'Admin',
        },
        'admin-1',
        ['ADMIN'],
      );

      expect(result.status).toBe('APPROVED');
      // Không còn mở escape hatch - ghi lên bản DRAFT mới.
      expect(prisma.$executeRawUnsafe).not.toHaveBeenCalledWith(
        `SET LOCAL "dna.bom_maintenance" = 'on'`,
      );
      expect(bomRevisionsService.forkForAdminOverride).toHaveBeenCalledWith(prisma, 10n, 5n);
      expect(prisma.bomPiece.createMany).toHaveBeenCalledWith({
        data: [expect.objectContaining({ bomRevisionId: 11n, pieceId: 20n, qtyPerUnit: 9 })],
      });
      expect(prisma.bomPiece.deleteMany).not.toHaveBeenCalledWith({
        where: { bomRevisionId: 10n },
      });
      expect(bomRevisionsService.activateForAdminOverride).toHaveBeenCalledWith(prisma, 11n);
      // Nháp tạm lưu (nếu có) phải được dọn qua $executeRawUnsafe (KHÔNG qua planForm.update() -
      // xem comment updateManhQuota), tránh mồ côi vĩnh viễn hoặc "sống lại" đè dữ liệu mới hơn.
      expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith(
        expect.stringContaining('"manhDraft" = NULL'),
        5n,
      );
      // Không đụng workflow duyệt của PlanForm đã chốt xong.
      expect(prisma.planFormManhReview.upsert).not.toHaveBeenCalled();
      expect(prisma.planForm.update).not.toHaveBeenCalled();
      // Không spam KHSX "cần duyệt lại" cho 1 SKU đã xong việc.
      expect(notificationsService.emit).not.toHaveBeenCalled();
      // Admin ghi đè cũng đóng việc chờ Spec (SKU mới / bị trả lại).
      expect(notificationsService.resolve).toHaveBeenCalledWith({
        entityType: 'SKU',
        entityId: '5',
        types: ['SKU_NEEDS_MANH_QUOTA', 'SKU_MANH_QUOTA_REJECTED'],
      });
      // AuditLog tay - bom_piece/piece_bom không nằm trong AUDITED_MODELS tự động - rồi 1 dòng lịch
      // sử duyệt SKU "Admin ghi đè" (xem sku-history.ts).
      expect(prisma.auditLog.create).toHaveBeenCalledTimes(2);
      const auditArgs = auditLogCreateData(prisma.auditLog.create.mock.calls[0]);
      expect(auditArgs.tableName).toBe('PlanForm');
      expect(auditArgs.recordId).toBe('5');
      expect(auditArgs.oldValue.adminOverrideOnApprovedSku).toBe(true);
      expect(auditArgs.oldValue.quotaType).toBe('manh');
      expect(auditArgs.oldValue.bomRevisionId).toBe('10');
      expect(auditArgs.newValue.bomRevisionId).toBe('11');
      const historyArgs = auditLogCreateData(prisma.auditLog.create.mock.calls[1]);
      expect(historyArgs.tableName).toBe('SkuHistory');
      expect(historyArgs.recordId).toBe('5');
      expect(historyArgs.newValue).toEqual({ event: 'sku.admin_override', note: 'Định mức mảnh' });
    });

    it('updateDetailQuota: ADMIN ghi đè được trên 1 SKU đã APPROVED, không báo KHSX', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'APPROVED' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'ACTIVE' });
      prisma.material.findMany.mockResolvedValue([
        { id: 70n, code: 'SON-01', materialGroupId: SYSTEM_GROUP_IDS.OTHER, detailKind: 'PAINT' },
      ]);
      prisma.planForm.findUniqueOrThrow.mockResolvedValue(planForm({ status: 'APPROVED' }));

      const result = await service.updateDetailQuota(
        '5',
        {
          detailLines: [{ group: 'DAY_SON', materialId: '70', qtyPerUnit: 1.5 }],
          enteredBy: 'Admin',
        },
        'admin-1',
        ['ADMIN'],
      );

      expect(result.status).toBe('APPROVED');
      expect(prisma.$executeRawUnsafe).not.toHaveBeenCalledWith(
        `SET LOCAL "dna.bom_maintenance" = 'on'`,
      );
      expect(bomRevisionsService.forkForAdminOverride).toHaveBeenCalledWith(prisma, 10n, 5n);
      const consumableDeletes = prisma.consumableBom.deleteMany.mock.calls as [
        { where: { bomRevisionId: bigint } },
      ][];
      expect(consumableDeletes.some(([arg]) => arg.where.bomRevisionId === 10n)).toBe(false);
      expect(bomRevisionsService.activateForAdminOverride).toHaveBeenCalledWith(prisma, 11n);
      expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith(
        expect.stringContaining('"detailDraft" = NULL'),
        5n,
      );
      expect(prisma.planFormDetailReview.upsert).not.toHaveBeenCalled();
      expect(notificationsService.emit).not.toHaveBeenCalled();
      expect(notificationsService.resolve).toHaveBeenCalledWith({
        entityType: 'SKU',
        entityId: '5',
        types: ['SKU_NEEDS_DETAIL_QUOTA', 'SKU_DETAIL_QUOTA_REJECTED'],
      });
      expect(prisma.auditLog.create).toHaveBeenCalledTimes(2);
      expect(auditLogCreateData(prisma.auditLog.create.mock.calls[0]).oldValue.quotaType).toBe(
        'detail',
      );
      expect(auditLogCreateData(prisma.auditLog.create.mock.calls[1]).newValue).toEqual({
        event: 'sku.admin_override',
        note: 'Định mức chi tiết',
      });
    });
  });

  // Tick loại dây (manh-quota) / loại nệm (detail-quota) Sales được chọn khi lên đơn - bảng
  // bom_option, xem schema.prisma BomOption.
  describe('bom_option - tick loại dây / loại nệm', () => {
    const wirePiece = {
      name: 'Manh tua',
      qtyPerUnit: 1,
      segments: [],
      materialLines: [],
    };

    function arrangeManh() {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.piece.findMany.mockResolvedValue([{ id: 20n, name: 'Manh tua', code: 'MANH-TUA' }]);
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
    }

    it('ghi tick dây: thay toàn bộ bom_option kind WIRE và tự gán nhóm Dây cho vật tư chưa có nhóm', async () => {
      arrangeManh();
      prisma.material.findMany.mockResolvedValue([
        { id: 60n, code: 'SHT08', materialGroupId: null },
        { id: 61n, code: 'SHT29', materialGroupId: SYSTEM_GROUP_IDS.WIRE },
      ]);

      await service.updateManhQuota('5', {
        pieces: [wirePiece],
        wireOptions: ['60', '61', '60'],
        enteredBy: 'NV Day',
      });

      expect(prisma.material.update).toHaveBeenCalledWith({
        where: { id: 60n },
        data: { materialGroupId: SYSTEM_GROUP_IDS.WIRE },
      });
      expect(prisma.bomOption.deleteMany).toHaveBeenCalledWith({
        where: { bomRevisionId: 10n, kind: 'WIRE' },
      });
      // trùng id ('60' hai lần) chỉ ghi 1 dòng
      expect(prisma.bomOption.createMany).toHaveBeenCalledWith({
        data: [
          { bomRevisionId: 10n, kind: 'WIRE', materialId: 60n },
          { bomRevisionId: 10n, kind: 'WIRE', materialId: 61n },
        ],
      });
    });

    it('wireOptions=[] xoá hết tick; bỏ trống field thì KHÔNG đụng bom_option', async () => {
      arrangeManh();

      await service.updateManhQuota('5', {
        pieces: [wirePiece],
        wireOptions: [],
        enteredBy: 'NV Day',
      });
      expect(prisma.bomOption.deleteMany).toHaveBeenCalledWith({
        where: { bomRevisionId: 10n, kind: 'WIRE' },
      });
      expect(prisma.bomOption.createMany).not.toHaveBeenCalled();

      prisma.bomOption.deleteMany.mockClear();
      await service.updateManhQuota('5', { pieces: [wirePiece], enteredBy: 'NV Day' });
      expect(prisma.bomOption.deleteMany).not.toHaveBeenCalled();
    });

    it('từ chối tick một vật tư đã thuộc nhóm khác Dây', async () => {
      arrangeManh();
      prisma.material.findMany.mockResolvedValue([
        { id: 62n, code: 'DINH-01', materialGroupId: SYSTEM_GROUP_IDS.NAIL },
      ]);

      await expect(
        service.updateManhQuota('5', {
          pieces: [wirePiece],
          wireOptions: ['62'],
          enteredBy: 'NV Day',
        }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.bomOption.createMany).not.toHaveBeenCalled();
    });

    it('chặn gỡ tick loại dây đang nằm trên dòng đơn chưa giao hết (409, nêu mã đơn Sales nhập)', async () => {
      arrangeManh();
      prisma.material.findMany.mockResolvedValue([
        { id: 61n, code: 'SHT29', materialGroupId: SYSTEM_GROUP_IDS.WIRE },
      ]);
      prisma.salesOrderItem.findMany.mockResolvedValue([
        {
          shippedQty: 10,
          totalQty: 50,
          salesOrder: { orderCode: 'KH-0007' },
          wireMaterial: { code: 'SHT08' },
          cushionMaterial: null,
        },
      ]);

      const attempt = service.updateManhQuota('5', {
        pieces: [wirePiece],
        wireOptions: ['61'], // bỏ SHT08 đang được PO-7 dùng
        enteredBy: 'NV Day',
      });
      await expect(attempt).rejects.toThrow(ConflictException);
      // Mã hiển thị Sales nhập (orderCode), KHÔNG phải mã nội bộ PO-{id}.
      await expect(attempt).rejects.toThrow(/SHT08.*KH-0007/);
      expect(prisma.salesOrderItem.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { mfgProductId: 2n, cancelledAt: null, wireMaterialId: { notIn: [61n] } },
        }),
      );
      expect(prisma.bomOption.deleteMany).not.toHaveBeenCalled();
    });

    it('cho gỡ tick khi dòng đơn đã giao đủ (shippedQty = totalQty)', async () => {
      arrangeManh();
      prisma.material.findMany.mockResolvedValue([
        { id: 61n, code: 'SHT29', materialGroupId: SYSTEM_GROUP_IDS.WIRE },
      ]);
      prisma.salesOrderItem.findMany.mockResolvedValue([
        {
          shippedQty: 50,
          totalQty: 50,
          salesOrder: { orderCode: 'KH-0007' },
          wireMaterial: { code: 'SHT08' },
          cushionMaterial: null,
        },
      ]);

      await service.updateManhQuota('5', {
        pieces: [wirePiece],
        wireOptions: ['61'],
        enteredBy: 'NV Day',
      });

      expect(prisma.bomOption.createMany).toHaveBeenCalled();
    });

    describe('vải sofa ở mảnh gỗ (12/12/2026) - tự đồng bộ thành tick CUSHION', () => {
      const woodPiece = (materialIds: string[]) => ({
        name: 'Manh tua',
        qtyPerUnit: 1,
        needsGo: true,
        segments: [],
        materialLines: materialIds.map((materialId) => ({
          group: 'WOOD' as const,
          pieceMaterialKind: 'FABRIC' as const,
          materialId,
          qtyPerPiece: 2,
        })),
      });
      /** Lần hỏi vải sofa đầu (trước ghi đè) trả `prev`, lần sau trả `next`. */
      const arrangeWoodFabric = (prev: bigint[], next: bigint[]) => {
        let n = 0;
        prisma.pieceMaterialItem.findMany.mockImplementation(
          (args: { where?: { pieceMaterialKind?: unknown } }) =>
            Promise.resolve(
              args?.where?.pieceMaterialKind
                ? (n++ === 0 ? prev : next).map((materialId) => ({ materialId }))
                : [],
            ),
        );
      };

      beforeEach(() => {
        arrangeManh();
        prisma.material.findMany.mockResolvedValue([
          {
            id: 71n,
            code: 'VAI-XAM',
            materialGroupId: SYSTEM_GROUP_IDS.OTHER,
            detailKind: 'CUSHION',
            pieceMaterialKind: 'FABRIC',
          },
          {
            id: 72n,
            code: 'VAI-BE',
            materialGroupId: SYSTEM_GROUP_IDS.OTHER,
            detailKind: 'CUSHION',
            pieceMaterialKind: 'FABRIC',
          },
        ]);
      });

      it('màu vải mới khai ở mảnh gỗ tự thêm vào tick CUSHION (Sales chọn theo dòng đơn)', async () => {
        arrangeWoodFabric([], [71n, 72n]);

        await service.updateManhQuota('5', {
          pieces: [woodPiece(['71', '72'])],
          enteredBy: 'NV Dinh muc',
        });

        expect(prisma.bomOption.createMany).toHaveBeenCalledWith({
          data: [
            { bomRevisionId: 10n, kind: 'CUSHION', materialId: 71n },
            { bomRevisionId: 10n, kind: 'CUSHION', materialId: 72n },
          ],
        });
        expect(prisma.bomOption.deleteMany).not.toHaveBeenCalled();
      });

      it('màu đã tick thì không thêm lại; bỏ 1 màu khỏi mảnh gỗ thì gỡ tick màu đó', async () => {
        arrangeWoodFabric([71n, 72n], [71n]);
        prisma.bomOption.findMany.mockResolvedValue([{ materialId: 71n }, { materialId: 72n }]);

        await service.updateManhQuota('5', {
          pieces: [woodPiece(['71'])],
          enteredBy: 'NV Dinh muc',
        });

        expect(prisma.bomOption.createMany).not.toHaveBeenCalled();
        expect(prisma.bomOption.deleteMany).toHaveBeenCalledWith({
          where: { bomRevisionId: 10n, kind: 'CUSHION', materialId: { in: [72n] } },
        });
      });

      it('không gỡ tick màu vải còn là dòng nệm ở Phụ kiện (do định mức chi tiết quản)', async () => {
        arrangeWoodFabric([71n, 72n], [71n]);
        prisma.bomOption.findMany.mockResolvedValue([{ materialId: 71n }, { materialId: 72n }]);
        prisma.bomAccessoryItem.findMany.mockResolvedValue([{ materialId: 72n }]);

        await service.updateManhQuota('5', {
          pieces: [woodPiece(['71'])],
          enteredBy: 'NV Dinh muc',
        });

        expect(prisma.bomOption.deleteMany).not.toHaveBeenCalled();
      });

      it('chặn bỏ màu vải sofa đang nằm trên dòng đơn chưa giao xong (409, nêu mã đơn)', async () => {
        arrangeWoodFabric([71n, 72n], [71n]);
        prisma.bomOption.findMany.mockResolvedValue([{ materialId: 71n }, { materialId: 72n }]);
        prisma.salesOrderItem.findMany.mockResolvedValue([
          {
            shippedQty: 0,
            totalQty: 20,
            salesOrder: { orderCode: 'KH-0099' },
            cushionMaterial: { code: 'VAI-BE' },
          },
        ]);

        await expect(
          service.updateManhQuota('5', { pieces: [woodPiece(['71'])], enteredBy: 'NV Dinh muc' }),
        ).rejects.toThrow(/VAI-BE \(đơn KH-0099\)/);
        expect(prisma.bomOption.deleteMany).not.toHaveBeenCalled();
      });

      it('định mức chi tiết lưu danh sách vải nệm KHÔNG gỡ mất vải sofa của mảnh gỗ', async () => {
        arrangeDetail();
        arrangeWoodFabric([71n], [71n]);
        prisma.material.findMany.mockResolvedValue([
          {
            id: 90n,
            code: 'NEM-A',
            materialGroupId: SYSTEM_GROUP_IDS.OTHER,
            detailKind: 'CUSHION',
          },
          {
            id: 71n,
            code: 'VAI-XAM',
            materialGroupId: SYSTEM_GROUP_IDS.OTHER,
            detailKind: 'CUSHION',
          },
        ]);

        await service.updateDetailQuota('5', {
          detailLines: [],
          cushionOptions: ['90'],
          enteredBy: 'NV PK',
        });

        expect(prisma.bomOption.createMany).toHaveBeenCalledWith({
          data: [
            { bomRevisionId: 10n, kind: 'CUSHION', materialId: 90n },
            { bomRevisionId: 10n, kind: 'CUSHION', materialId: 71n },
          ],
        });
      });
    });

    function arrangeDetail() {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      // 2026-10-24: mọi dòng nệm PHẢI là màu nệm đã tick (như dây). Các ca dưới dùng nệm id 90, nên mặc
      // định bản định mức đã tick đúng màu đó (cushionOptions bỏ trống = giữ tick sẵn có).
      prisma.bomOption.findMany.mockResolvedValue([{ materialId: 90n }]);
    }

    it('chặn dòng nệm không nằm trong danh sách màu nệm đã tick (không có "nệm cố định")', async () => {
      arrangeDetail();
      prisma.bomOption.findMany.mockResolvedValue([{ materialId: 91n }]); // chỉ tick màu 91, KHÔNG có 90
      prisma.material.findMany.mockResolvedValue([
        {
          id: 90n,
          code: 'NEM-A',
          name: 'Nệm màu be',
          materialGroupId: SYSTEM_GROUP_IDS.OTHER,
          detailKind: 'CUSHION',
        },
      ]);

      const attempt = service.updateDetailQuota('5', {
        detailLines: [{ group: 'VAT_TU_PHU_KIEN', materialId: '90', qtyPerUnit: 1 }],
        enteredBy: 'NV PK',
      });

      await expect(attempt).rejects.toThrow(BadRequestException);
      await expect(attempt).rejects.toThrow(/NEM-A.*chưa nằm trong danh sách màu vải nệm/);
      expect(prisma.bomAccessoryItem.createMany).not.toHaveBeenCalled();
    });

    it('cushionOptions gửi kèm là danh sách quyết định: nệm ngoài danh sách mới bị chặn dù tick cũ có nó', async () => {
      arrangeDetail();
      prisma.material.findMany.mockResolvedValue([
        {
          id: 90n,
          code: 'NEM-A',
          name: 'Nệm màu be',
          materialGroupId: SYSTEM_GROUP_IDS.OTHER,
          detailKind: 'CUSHION',
        },
      ]);

      await expect(
        service.updateDetailQuota('5', {
          detailLines: [{ group: 'VAT_TU_PHU_KIEN', materialId: '90', qtyPerUnit: 1 }],
          cushionOptions: ['91'], // tick mới không còn 90 (dù tick cũ trong DB có 90)
          enteredBy: 'NV PK',
        }),
      ).rejects.toThrow(/NEM-A.*chưa nằm trong danh sách màu vải nệm/);
      expect(prisma.bomOption.findMany).not.toHaveBeenCalled();
    });

    describe('"Không nệm" + bao bì theo nệm (26/12/2026)', () => {
      const mat = (id: bigint, code: string, detailKind: string) => ({
        id,
        code,
        name: code,
        materialGroupId: SYSTEM_GROUP_IDS.OTHER,
        detailKind,
      });
      const none = mat(500n, 'KHONG-NEM', 'CUSHION');
      const box = mat(80n, 'THUNG', 'PACKAGING');
      const byId = (rows: ReturnType<typeof mat>[]) =>
        prisma.material.findMany.mockImplementation(
          ({ where }: { where: { id: { in: bigint[] } } }) =>
            Promise.resolve(rows.filter((r) => where.id.in.includes(r.id))),
        );
      const boxLine = {
        group: 'BAO_BI_DONG_GOI' as const,
        materialId: '80',
        qtyPerUnit: 1,
        withCushion: false,
      };

      it('có tick "Không nệm": lưu dòng thùng kèm withCushion', async () => {
        arrangeDetail();
        byId([none, box]);
        await service.updateDetailQuota('5', {
          detailLines: [boxLine],
          cushionOptions: ['500'],
          enteredBy: 'NV PK',
        });
        expect(prisma.bomAccessoryItem.createMany).toHaveBeenCalledWith({
          data: [expect.objectContaining({ materialId: 80n, withCushion: false })],
        });
      });

      it('chưa tick "Không nệm" mà thùng đặt theo nệm: chặn', async () => {
        arrangeDetail();
        byId([mat(90n, 'NEM-A', 'CUSHION'), box]);
        await expect(
          service.updateDetailQuota('5', {
            detailLines: [boxLine],
            cushionOptions: ['90'],
            enteredBy: 'NV PK',
          }),
        ).rejects.toThrow(/chưa tick "Không nệm"/);
      });

      it('nhập "Không nệm" thành dòng định mức: chặn', async () => {
        arrangeDetail();
        byId([none]);
        await expect(
          service.updateDetailQuota('5', {
            detailLines: [{ group: 'VAT_TU_PHU_KIEN', materialId: '500', qtyPerUnit: 1 }],
            cushionOptions: ['500'],
            enteredBy: 'NV PK',
          }),
        ).rejects.toThrow(/chỉ để tick/);
      });
    });

    it('phụ kiện thường (không phải nệm) KHÔNG cần tick', async () => {
      arrangeDetail();
      prisma.bomOption.findMany.mockResolvedValue([]); // không tick gì
      prisma.material.findMany.mockResolvedValue([
        {
          id: 80n,
          code: 'PK-01',
          name: 'Vít',
          materialGroupId: SYSTEM_GROUP_IDS.OTHER,
          detailKind: 'ACCESSORY',
        },
      ]);

      await service.updateDetailQuota('5', {
        detailLines: [{ group: 'VAT_TU_PHU_KIEN', materialId: '80', qtyPerUnit: 4 }],
        enteredBy: 'NV PK',
      });

      expect(prisma.bomAccessoryItem.createMany).toHaveBeenCalled();
    });

    it('ghi tick nệm: vật tư nhóm Vật tư khác phân loại Nệm, bom_option kind CUSHION', async () => {
      arrangeDetail();
      prisma.material.findMany.mockResolvedValue([
        {
          id: 90n,
          code: 'NEM-A',
          materialGroupId: SYSTEM_GROUP_IDS.OTHER,
          detailKind: 'CUSHION',
        },
      ]);

      await service.updateDetailQuota('5', {
        detailLines: [],
        cushionOptions: ['90'],
        enteredBy: 'NV PK',
      });

      expect(prisma.bomOption.deleteMany).toHaveBeenCalledWith({
        where: { bomRevisionId: 10n, kind: 'CUSHION' },
      });
      expect(prisma.bomOption.createMany).toHaveBeenCalledWith({
        data: [{ bomRevisionId: 10n, kind: 'CUSHION', materialId: 90n }],
      });
    });

    it.each(['PACKAGING', 'ACCESSORY', 'PAINT'])(
      'từ chối tick nệm có phân loại %s (chỉ nhận phân loại Nệm)',
      async (detailKind) => {
        arrangeDetail();
        prisma.material.findMany.mockResolvedValue([
          {
            id: 91n,
            code: 'KHAC-1',
            materialGroupId: SYSTEM_GROUP_IDS.OTHER,
            detailKind,
          },
        ]);

        await expect(
          service.updateDetailQuota('5', {
            detailLines: [],
            cushionOptions: ['91'],
            enteredBy: 'NV PK',
          }),
        ).rejects.toThrow(/Nệm/);
        expect(prisma.bomOption.createMany).not.toHaveBeenCalled();
      },
    );

    it('dòng Phụ kiện nhận cả vật tư phân loại Nệm (nệm tick xong nằm ở nhóm Phụ kiện)', async () => {
      arrangeDetail();
      prisma.material.findMany.mockResolvedValue([
        {
          id: 90n,
          code: 'NEM-A',
          materialGroupId: SYSTEM_GROUP_IDS.OTHER,
          detailKind: 'CUSHION',
        },
      ]);

      await service.updateDetailQuota('5', {
        detailLines: [{ group: 'VAT_TU_PHU_KIEN', materialId: '90', qtyPerUnit: 1 }],
        enteredBy: 'NV PK',
      });

      expect(prisma.bomAccessoryItem.createMany).toHaveBeenCalledWith({
        data: [
          { bomRevisionId: 10n, materialId: 90n, kind: 'ACCESSORY', qtyPerUnit: 1, spec: null },
        ],
      });
    });

    it('nệm: quy cách riêng theo SKU được lưu vào dòng định mức (cắt khoảng trắng), không lưu vào vật tư', async () => {
      arrangeDetail();
      prisma.material.findMany.mockResolvedValue([
        { id: 90n, code: 'NEM-A', materialGroupId: SYSTEM_GROUP_IDS.OTHER, detailKind: 'CUSHION' },
      ]);

      await service.updateDetailQuota('5', {
        detailLines: [
          { group: 'VAT_TU_PHU_KIEN', materialId: '90', qtyPerUnit: 1, spec: '  50x50x5 ' },
        ],
        enteredBy: 'NV PK',
      });

      expect(prisma.bomAccessoryItem.createMany).toHaveBeenCalledWith({
        data: [
          {
            bomRevisionId: 10n,
            materialId: 90n,
            kind: 'ACCESSORY',
            qtyPerUnit: 1,
            spec: '50x50x5',
          },
        ],
      });
    });

    it.each(['', '   ', undefined])(
      'nệm: quy cách %p = không có quy cách riêng (null)',
      async (spec) => {
        arrangeDetail();
        prisma.material.findMany.mockResolvedValue([
          {
            id: 90n,
            code: 'NEM-A',
            materialGroupId: SYSTEM_GROUP_IDS.OTHER,
            detailKind: 'CUSHION',
          },
        ]);

        await service.updateDetailQuota('5', {
          detailLines: [{ group: 'VAT_TU_PHU_KIEN', materialId: '90', qtyPerUnit: 1, spec }],
          enteredBy: 'NV PK',
        });

        expect(prisma.bomAccessoryItem.createMany).toHaveBeenCalledWith({
          data: [
            { bomRevisionId: 10n, materialId: 90n, kind: 'ACCESSORY', qtyPerUnit: 1, spec: null },
          ],
        });
      },
    );

    it('phụ kiện thường (không phải nệm) bỏ qua quy cách gửi lên - quy cách của chúng luôn lấy từ vật tư', async () => {
      arrangeDetail();
      prisma.material.findMany.mockResolvedValue([
        {
          id: 80n,
          code: 'PK-01',
          materialGroupId: SYSTEM_GROUP_IDS.OTHER,
          detailKind: 'ACCESSORY',
        },
      ]);

      await service.updateDetailQuota('5', {
        detailLines: [{ group: 'VAT_TU_PHU_KIEN', materialId: '80', qtyPerUnit: 2, spec: '10x10' }],
        enteredBy: 'NV PK',
      });

      expect(prisma.bomAccessoryItem.createMany).toHaveBeenCalledWith({
        data: [
          { bomRevisionId: 10n, materialId: 80n, kind: 'ACCESSORY', qtyPerUnit: 2, spec: null },
        ],
      });
    });

    it('1 SKU có nhiều dòng cùng 1 nệm khi khác quy cách (nệm đôi + nệm đơn cùng màu)', async () => {
      arrangeDetail();
      prisma.material.findMany.mockResolvedValue([
        { id: 90n, code: 'NEM-A', materialGroupId: SYSTEM_GROUP_IDS.OTHER, detailKind: 'CUSHION' },
      ]);

      await service.updateDetailQuota('5', {
        detailLines: [
          { group: 'VAT_TU_PHU_KIEN', materialId: '90', qtyPerUnit: 1, spec: 'Đôi 870x450x50' },
          { group: 'VAT_TU_PHU_KIEN', materialId: '90', qtyPerUnit: 2, spec: 'Đơn 450x450x50' },
        ],
        enteredBy: 'NV PK',
      });

      expect(prisma.bomAccessoryItem.createMany).toHaveBeenCalledWith({
        data: [
          {
            bomRevisionId: 10n,
            materialId: 90n,
            kind: 'ACCESSORY',
            qtyPerUnit: 1,
            spec: 'Đôi 870x450x50',
          },
          {
            bomRevisionId: 10n,
            materialId: 90n,
            kind: 'ACCESSORY',
            qtyPerUnit: 2,
            spec: 'Đơn 450x450x50',
          },
        ],
      });
    });

    it.each([
      ['cùng nệm cùng quy cách', 'A', 'A'],
      ['cùng nệm đều không có quy cách', undefined, ''],
    ])(
      'chặn 2 dòng trùng (%s) bằng thông báo rõ ràng, không ghi gì',
      async (_label, specA, specB) => {
        arrangeDetail();
        prisma.material.findMany.mockResolvedValue([
          {
            id: 90n,
            code: 'NEM-A',
            materialGroupId: SYSTEM_GROUP_IDS.OTHER,
            detailKind: 'CUSHION',
          },
        ]);

        await expect(
          service.updateDetailQuota('5', {
            detailLines: [
              { group: 'VAT_TU_PHU_KIEN', materialId: '90', qtyPerUnit: 1, spec: specA },
              { group: 'VAT_TU_PHU_KIEN', materialId: '90', qtyPerUnit: 2, spec: specB },
            ],
            enteredBy: 'NV PK',
          }),
        ).rejects.toThrow(/NEM-A.*trùng/);
        expect(prisma.bomAccessoryItem.createMany).not.toHaveBeenCalled();
      },
    );

    it('dòng Bao bì vẫn KHÔNG nhận vật tư phân loại Nệm', async () => {
      arrangeDetail();
      prisma.material.findMany.mockResolvedValue([
        {
          id: 90n,
          code: 'NEM-A',
          materialGroupId: SYSTEM_GROUP_IDS.OTHER,
          detailKind: 'CUSHION',
        },
      ]);

      await expect(
        service.updateDetailQuota('5', {
          detailLines: [{ group: 'BAO_BI_DONG_GOI', materialId: '90', qtyPerUnit: 1 }],
          enteredBy: 'NV PK',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('getOrderOptions: sản phẩm chưa có bản định mức ACTIVE trả rỗng', async () => {
      prisma.bomRevision.findFirst.mockResolvedValue(null);

      await expect(service.getOrderOptions('2')).resolves.toEqual({
        bomRevisionId: null,
        wireOptions: [],
        cushionOptions: [],
      });
      expect(prisma.bomOption.findMany).not.toHaveBeenCalled();
    });

    it('getOrderOptions: tách dây/nệm của bản ACTIVE, kèm ảnh mẫu', async () => {
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n });
      const material = (id: bigint, code: string, imageUrl: string | null) => ({
        id,
        code,
        name: `Vat tu ${code}`,
        spec: 'D 1-1,05',
        unit: 'KG',
        imageUrl,
      });
      prisma.bomOption.findMany.mockResolvedValue([
        { kind: 'WIRE', material: material(60n, 'SHT08', 'https://img/sht08.jpg') },
        { kind: 'CUSHION', material: material(90n, 'NEM-A', null) },
      ]);

      const result = await service.getOrderOptions('2');

      expect(prisma.bomRevision.findFirst).toHaveBeenCalledWith({
        where: { mfgProductId: 2n, status: 'ACTIVE' },
        select: { id: true },
      });
      expect(result.bomRevisionId).toBe('10');
      expect(result.wireOptions).toEqual([
        {
          materialId: '60',
          materialCode: 'SHT08',
          materialName: 'Vat tu SHT08',
          materialSpec: 'D 1-1,05',
          materialUnit: 'KG',
          imageUrl: 'https://img/sht08.jpg',
        },
      ]);
      expect(result.cushionOptions).toHaveLength(1);
      expect(result.cushionOptions[0].materialCode).toBe('NEM-A');
    });
  });

  describe('updateDetailQuota', () => {
    it('rejects a DAY_SON material that belongs to a different group', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.material.findMany.mockResolvedValue([
        { id: 70n, code: 'DAY-01', materialGroupId: SYSTEM_GROUP_IDS.WIRE },
      ]);

      await expect(
        service.updateDetailQuota('5', {
          detailLines: [{ group: 'DAY_SON', materialId: '70', qtyPerUnit: 1 }],
          enteredBy: 'NV Son',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('writes BomAccessoryItem for VAT_TU_PHU_KIEN without touching status (nhập liệu không còn auto-advance)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.material.findMany.mockResolvedValue([
        {
          id: 80n,
          code: 'PK-01',
          materialGroupId: SYSTEM_GROUP_IDS.OTHER,
          detailKind: 'ACCESSORY',
        },
      ]);
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      const result = await service.updateDetailQuota('5', {
        detailLines: [{ group: 'VAT_TU_PHU_KIEN', materialId: '80', qtyPerUnit: 5 }],
        enteredBy: 'NV PK',
      });

      expect(result.status).toBe('IN_PROGRESS');
      expect(prisma.bomAccessoryItem.deleteMany).toHaveBeenCalledWith({
        where: { bomRevisionId: 10n, kind: 'ACCESSORY' },
      });
      expect(prisma.bomAccessoryItem.createMany).toHaveBeenCalledWith({
        data: [
          { bomRevisionId: 10n, materialId: 80n, kind: 'ACCESSORY', qtyPerUnit: 5, spec: null },
        ],
      });
    });

    it('clears detailForwardedAt (and reverts WAITING_BOSS_APPROVAL back to IN_PROGRESS) when the detail track is re-submitted after already having been forwarded', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({
          status: 'WAITING_BOSS_APPROVAL',
          manhForwardedAt: new Date(),
          detailForwardedAt: new Date(),
        }),
      );
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.material.findMany.mockResolvedValue([
        {
          id: 80n,
          code: 'PK-01',
          materialGroupId: SYSTEM_GROUP_IDS.OTHER,
          detailKind: 'ACCESSORY',
        },
      ]);
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      await service.updateDetailQuota('5', {
        detailLines: [{ group: 'VAT_TU_PHU_KIEN', materialId: '80', qtyPerUnit: 5 }],
        enteredBy: 'NV PK',
      });

      expect(prisma.planForm.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            detailForwardedAt: null,
            detailDraft: Prisma.JsonNull,
            detailDraftSavedAt: null,
            detailDraftSavedBy: null,
            status: 'IN_PROGRESS',
          },
        }),
      );
    });

    it('rejects a material submitted as Bao bì whose detailKind is actually Phụ kiện (also covers "same material in both lists" - detailKind can only match one)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.material.findMany.mockResolvedValue([
        {
          id: 80n,
          code: 'PK-01',
          materialGroupId: SYSTEM_GROUP_IDS.OTHER,
          detailKind: 'ACCESSORY',
        },
      ]);

      await expect(
        service.updateDetailQuota('5', {
          detailLines: [{ group: 'BAO_BI_DONG_GOI', materialId: '80', qtyPerUnit: 2 }],
          enteredBy: 'NV PK',
        }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.bomAccessoryItem.createMany).not.toHaveBeenCalled();
    });
  });

  describe('missing system material group (seed chưa chạy)', () => {
    it('throws 500 với thông báo rõ ràng thay vì âm thầm tạo nhóm mới (khác resolveMaterialGroupId cũ)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.materialGroup.findUnique.mockResolvedValue(null);

      await expect(
        service.updateManhQuota('5', {
          pieces: [{ name: 'Manh tua', qtyPerUnit: 1, segments: [] }],
          enteredBy: 'NV Day',
        }),
      ).rejects.toThrow(InternalServerErrorException);
    });
  });

  describe('reconstructQuotaBatch - Phụ kiện vs Bao bì (read-back regression guard)', () => {
    it('tách đúng dòng kind ACCESSORY vào vatTuPhuKien và kind PACKAGING vào baoBiDongGoi', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ origin: null }));
      prisma.bomRevision.findMany.mockResolvedValueOnce([
        { id: 10n, mfgProductId: 2n, sourcePlanFormId: 5n, status: 'DRAFT' },
      ]);
      prisma.bomAccessoryItem.findMany.mockResolvedValue([
        {
          id: 1n,
          bomRevisionId: 10n,
          materialId: 80n,
          kind: 'ACCESSORY',
          qtyPerUnit: { toNumber: () => 5 },
          material: {
            code: 'PK-01',
            name: 'Phu kien A',
            unit: 'cai',
            materialGroupId: SYSTEM_GROUP_IDS.OTHER,
          },
        },
        {
          id: 2n,
          bomRevisionId: 10n,
          materialId: 81n,
          kind: 'PACKAGING',
          qtyPerUnit: { toNumber: () => 2 },
          material: {
            code: 'BB-01',
            name: 'Bao bi A',
            unit: 'cai',
            materialGroupId: SYSTEM_GROUP_IDS.OTHER,
          },
        },
      ]);

      const result = await service.findOne('5');

      expect(result.detailQuota).toMatchObject({
        vatTuPhuKien: [expect.objectContaining({ materialCode: 'PK-01' })],
        baoBiDongGoi: [expect.objectContaining({ materialCode: 'BB-01' })],
      });
    });
  });

  /**
   * L5 16/11: xác nhận nhánh = updateMany có điều kiện IN_PROGRESS, đọc lại 2 mốc mới nhất (select), rồi trả dòng (đủ 2 nhánh
   * thì update status). `row` là dòng DB sau thao tác; 2 mốc đọc lại suy từ row (WAITING_BOSS_APPROVAL = đủ cả 2).
   */
  const mockAfterForward = (row: ReturnType<typeof planForm>) => {
    const both = row.status === 'WAITING_BOSS_APPROVAL';
    prisma.planForm.findUniqueOrThrow.mockImplementation((args: { select?: unknown }) =>
      Promise.resolve(
        args.select
          ? {
              manhForwardedAt: both ? new Date() : row.manhForwardedAt,
              detailForwardedAt: both ? new Date() : row.detailForwardedAt,
            }
          : row,
      ),
    );
    prisma.planForm.update.mockResolvedValue(row);
  };

  describe('approveParts', () => {
    it('rejects when the (single) manh group SAT is not approved yet', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ manhReviews: [] }));

      await expect(service.approveParts('5')).rejects.toThrow(ConflictException);
      expect(prisma.planForm.updateMany).not.toHaveBeenCalled();
    });

    it('sets manhForwardedAt but keeps IN_PROGRESS when detail has not been forwarded yet (2 nhánh độc lập)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({ manhReviews: [{ group: 'SAT', status: 'APPROVED' }] }),
      );
      mockAfterForward(planForm({ status: 'IN_PROGRESS', manhForwardedAt: new Date() }));

      const result = await service.approveParts('5');

      expect(result.status).toBe('IN_PROGRESS');
      expect(result.manhForwardedAt).not.toBeNull();
      expect(prisma.planForm.updateMany).toHaveBeenCalledWith({
        where: { id: 5n, status: 'IN_PROGRESS' },
        data: { manhForwardedAt: expect.any(Date) as Date },
      });
      expect(prisma.planForm.update).not.toHaveBeenCalled();
    });

    it('advances straight to WAITING_BOSS_APPROVAL when the detail track had already been forwarded earlier (thứ tự ngược: chi tiết trước, mảnh sau)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({
          manhReviews: [{ group: 'SAT', status: 'APPROVED' }],
          detailForwardedAt: new Date(),
        }),
      );
      mockAfterForward(planForm({ status: 'WAITING_BOSS_APPROVAL' }));

      const result = await service.approveParts('5');

      expect(result.status).toBe('WAITING_BOSS_APPROVAL');
      expect(prisma.planForm.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: 'WAITING_BOSS_APPROVAL' } }),
      );
    });

    it('L5 16/11: SKU đã gửi Sếp / đã duyệt -> 409, không bị kéo ngược về "Chờ Sếp duyệt"', async () => {
      for (const status of ['WAITING_BOSS_APPROVAL', 'APPROVED']) {
        prisma.planForm.findUnique.mockResolvedValue(
          planForm({ status, manhReviews: [{ group: 'SAT', status: 'APPROVED' }] }),
        );
        await expect(service.approveParts('5')).rejects.toThrow(ConflictException);
      }
      expect(prisma.planForm.updateMany).not.toHaveBeenCalled();
    });

    it('L5 16/11: dòng vừa bị yêu cầu khác đổi trạng thái (updateMany count 0) -> 409', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({ manhReviews: [{ group: 'SAT', status: 'APPROVED' }] }),
      );
      prisma.planForm.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(service.approveParts('5')).rejects.toThrow(ConflictException);
      expect(prisma.planForm.update).not.toHaveBeenCalled();
    });

    it('L5 16/11: mảnh và chi tiết xác nhận cùng lúc - bản đọc ban đầu thấy chi tiết TRỐNG nhưng đọc lại thấy đã có -> vẫn lên chờ Sếp', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({ manhReviews: [{ group: 'SAT', status: 'APPROVED' }], detailForwardedAt: null }),
      );
      mockAfterForward(planForm({ status: 'WAITING_BOSS_APPROVAL' }));

      const result = await service.approveParts('5');

      expect(result.status).toBe('WAITING_BOSS_APPROVAL');
    });
  });

  describe('approveDetail', () => {
    it('rejects when the (single) detail group DAY_SON is not approved yet - regardless of manh state', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({ manhReviews: [], detailReviews: [] }),
      );

      await expect(service.approveDetail('5')).rejects.toThrow(ConflictException);
      expect(prisma.planForm.updateMany).not.toHaveBeenCalled();
    });

    it('forwards the detail track even when manh has not been touched at all (order-independent - đây là hành vi chính cần thêm)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({ manhReviews: [], detailReviews: [{ group: 'DAY_SON', status: 'APPROVED' }] }),
      );
      mockAfterForward(planForm({ status: 'IN_PROGRESS', detailForwardedAt: new Date() }));

      const result = await service.approveDetail('5');

      expect(result.status).toBe('IN_PROGRESS');
      expect(result.detailForwardedAt).not.toBeNull();
      expect(prisma.planForm.updateMany).toHaveBeenCalledWith({
        where: { id: 5n, status: 'IN_PROGRESS' },
        data: { detailForwardedAt: expect.any(Date) as Date },
      });
    });

    it('advances straight to WAITING_BOSS_APPROVAL once BOTH tracks have been forwarded (bước QLSX đã bỏ) - thuận thứ tự: mảnh trước, chi tiết sau', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({
          manhForwardedAt: new Date(),
          detailReviews: [{ group: 'DAY_SON', status: 'APPROVED' }],
        }),
      );
      mockAfterForward(planForm({ status: 'WAITING_BOSS_APPROVAL' }));

      const result = await service.approveDetail('5');

      expect(result.status).toBe('WAITING_BOSS_APPROVAL');
      expect(prisma.planForm.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: 'WAITING_BOSS_APPROVAL' } }),
      );
    });

    it('L5 16/11: SKU đã duyệt -> 409', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({ status: 'APPROVED', detailReviews: [{ group: 'DAY_SON', status: 'APPROVED' }] }),
      );
      await expect(service.approveDetail('5')).rejects.toThrow(ConflictException);
      expect(prisma.planForm.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('L5 16/11: KHSX duyệt/từ chối nhánh chỉ khi SKU còn đang làm', () => {
    it.each(['WAITING_BOSS_APPROVAL', 'APPROVED'])(
      '%s -> 409, không ghi quyết định nhánh',
      async (status) => {
        prisma.planForm.findUnique.mockResolvedValue(planForm({ status }));
        await expect(
          service.reviewManhQuota('5', { status: 'REJECTED', reason: 'x' } as never),
        ).rejects.toThrow(ConflictException);
        await expect(
          service.reviewDetailQuota('5', { status: 'REJECTED', reason: 'x' } as never),
        ).rejects.toThrow(ConflictException);
        expect(prisma.planFormManhReview.upsert).not.toHaveBeenCalled();
        expect(prisma.planFormDetailReview.upsert).not.toHaveBeenCalled();
      },
    );
  });

  describe('approve', () => {
    it('activates the owned DRAFT revision when the boss gives final approval, in 1 transaction', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'WAITING_BOSS_APPROVAL' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.planForm.updateMany.mockResolvedValue({ count: 1 });
      prisma.planForm.findUniqueOrThrow.mockResolvedValue(planForm({ status: 'APPROVED' }));

      const result = await service.approve('5', 'key-1');

      expect(result.status).toBe('APPROVED');
      expect(bomRevisionsService.activateInTransaction).toHaveBeenCalledWith(prisma, '10');
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.planForm.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
          data: expect.objectContaining({ bossApproveIdempotencyKey: 'key-1' }),
        }),
      );
    });

    it('does not call activateInTransaction when the plan form never had any quota entered', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'WAITING_BOSS_APPROVAL' }));
      prisma.bomRevision.findFirst.mockResolvedValue(null);
      prisma.planForm.updateMany.mockResolvedValue({ count: 1 });
      prisma.planForm.findUniqueOrThrow.mockResolvedValue(planForm({ status: 'APPROVED' }));

      await service.approve('5', 'key-1');

      expect(bomRevisionsService.activateInTransaction).not.toHaveBeenCalled();
    });

    it('rolls back the whole approve (never touches PlanForm.status) when activating the BOM revision fails midway', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'WAITING_BOSS_APPROVAL' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      // Ví dụ lỗi giữa chừng: 1 yêu cầu khác vừa activate xong đúng lúc này, draft không còn
      // ở trạng thái DRAFT nữa - activateInTransaction() (chạy trong cùng transaction) throw.
      bomRevisionsService.activateInTransaction.mockRejectedValue(
        new ConflictException('bom_revision không còn DRAFT'),
      );

      await expect(service.approve('5', 'key-1')).rejects.toThrow(ConflictException);

      // All-or-nothing: transaction throw trước khi chạm tới planForm.updateMany, nên PlanForm
      // không bị kẹt nửa chừng (BomRevision lỗi nhưng PlanForm lỡ đã APPROVED) như bug cũ.
      expect(prisma.planForm.updateMany).not.toHaveBeenCalled();
    });

    it('rejects when another request already moved the plan form out of WAITING_BOSS_APPROVAL mid-transaction', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'WAITING_BOSS_APPROVAL' }));
      prisma.bomRevision.findFirst.mockResolvedValue(null);
      // updateMany's WHERE guard (id + status=WAITING_BOSS_APPROVAL) không khớp dòng nào nữa.
      prisma.planForm.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.approve('5', 'key-1')).rejects.toThrow(ConflictException);
      expect(prisma.planForm.findUniqueOrThrow).not.toHaveBeenCalled();
    });

    it('replays the cached result on retry with the same key instead of erroring, without re-running the transaction', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({ status: 'APPROVED', bossApproveIdempotencyKey: 'key-1' }),
      );

      const result = await service.approve('5', 'key-1');

      expect(result.status).toBe('APPROVED');
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('rejects a genuinely stale retry (different key, already approved) instead of silently no-op-ing', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({ status: 'APPROVED', bossApproveIdempotencyKey: 'key-1' }),
      );

      await expect(service.approve('5', 'key-2')).rejects.toThrow(ConflictException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('rejectByBoss', () => {
    it('E01: rewinds to IN_PROGRESS, clears both forwarded flags, resets review decisions (status null, không xoá dòng) but not quota data', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({
          status: 'WAITING_BOSS_APPROVAL',
          manhForwardedAt: new Date(),
          detailForwardedAt: new Date(),
        }),
      );
      prisma.planForm.findUniqueOrThrow.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      const result = await service.rejectByBoss('5', undefined, 'user-boss');

      expect(result.status).toBe('IN_PROGRESS');
      expect(prisma.planForm.updateMany).toHaveBeenCalledWith({
        where: { id: 5n, status: 'WAITING_BOSS_APPROVAL' },
        data: {
          status: 'IN_PROGRESS',
          manhForwardedAt: null,
          detailForwardedAt: null,
          bossRejectReason: null,
        },
      });
      // E01 (05/12): KHÔNG xoá dòng review (xoá làm Spec +1 / KHSX đếm sai) - đặt lại quyết định về chưa duyệt.
      expect(prisma.planFormManhReview.deleteMany).not.toHaveBeenCalled();
      expect(prisma.planFormDetailReview.deleteMany).not.toHaveBeenCalled();
      expect(prisma.planFormManhReview.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { planFormId: 5n },
          data: expect.objectContaining({ status: null }) as unknown,
        }),
      );
      expect(prisma.planFormDetailReview.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { planFormId: 5n },
          data: expect.objectContaining({ status: null }) as unknown,
        }),
      );
      // rewindToDetailReview không đụng BomRevision - dữ liệu định mức giữ nguyên.
      expect(bomRevisionsService.activateInTransaction).not.toHaveBeenCalled();
    });

    it('stores the boss rejection reason on the plan form when provided', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({
          status: 'WAITING_BOSS_APPROVAL',
          manhForwardedAt: new Date(),
          detailForwardedAt: new Date(),
        }),
      );
      prisma.planForm.findUniqueOrThrow.mockResolvedValue(
        planForm({ status: 'IN_PROGRESS', bossRejectReason: 'Sai quy cách sơn' }),
      );

      const result = await service.rejectByBoss('5', 'Sai quy cách sơn', 'user-boss');

      expect(result.bossRejectReason).toBe('Sai quy cách sơn');
      expect(prisma.planForm.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ bossRejectReason: 'Sai quy cách sơn' }) as unknown,
        }),
      );
    });

    it('việc 7: ghi lịch sử từ chối (kind SKU, lý do đã trim) cùng transaction', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'WAITING_BOSS_APPROVAL' }));
      prisma.planForm.updateMany.mockResolvedValue({ count: 1 });
      prisma.planForm.findUniqueOrThrow.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      await service.rejectByBoss('5', '  Sai màu  ', 'user-boss');

      expect(prisma.bossRejection.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            kind: 'SKU',
            planFormId: 5n,
            reason: 'Sai màu',
            rejectedById: 'user-boss',
          }) as unknown,
        }),
      );
    });

    it('việc 7: ghi lịch sử lỗi thì cả lần từ chối bị huỷ (lỗi nổi lên)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'WAITING_BOSS_APPROVAL' }));
      prisma.planForm.updateMany.mockResolvedValue({ count: 1 });
      prisma.bossRejection.create.mockRejectedValue(new Error('db down'));

      await expect(service.rejectByBoss('5', 'x', 'user-boss')).rejects.toThrow('db down');
      expect(notificationsService.emit).not.toHaveBeenCalled();
    });

    it('L5 16/11: Sếp duyệt chạy cùng lúc đã đưa SKU khỏi chờ duyệt (count 0) -> 409, không xoá quyết định nhánh', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'WAITING_BOSS_APPROVAL' }));
      prisma.planForm.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(service.rejectByBoss('5', 'x')).rejects.toThrow(ConflictException);
      expect(prisma.planFormManhReview.deleteMany).not.toHaveBeenCalled();
      expect(prisma.planFormDetailReview.deleteMany).not.toHaveBeenCalled();
      expect(prisma.planFormManhReview.updateMany).not.toHaveBeenCalled();
      expect(prisma.planFormDetailReview.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('lịch sử duyệt SKU (SkuHistory, 16/11/2026)', () => {
    const historyWrites = () =>
      prisma.auditLog.create.mock.calls
        .map((c) => auditLogCreateData(c))
        .filter((d) => d.tableName === 'SkuHistory');

    it('KHSX từ chối nhánh mảnh: ghi 1 dòng kèm lý do', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm());

      await service.reviewManhQuota('5', { status: 'REJECTED', reason: 'Thiếu Đinh' } as never);

      expect(historyWrites()).toEqual([
        expect.objectContaining({
          recordId: '5',
          newValue: { event: 'sku.parts_section_rejected', note: 'Định mức mảnh — Thiếu Đinh' },
        }),
      ]);
    });

    it('KHSX xác nhận nhánh cuối: ghi "xác nhận" rồi "gửi Sếp duyệt"', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({
          manhReviews: [{ group: 'SAT', status: 'APPROVED' }],
          detailForwardedAt: new Date(),
        }),
      );
      mockAfterForward(planForm({ status: 'WAITING_BOSS_APPROVAL' }));

      await service.approveParts('5');

      expect(historyWrites().map((d) => d.newValue.event)).toEqual([
        'sku.parts_approved',
        'sku.sent_for_boss_approval',
      ]);
    });

    it('Sếp duyệt ghi 1 dòng; gọi lại cùng idempotency key không ghi thêm', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'WAITING_BOSS_APPROVAL' }));
      prisma.bomRevision.findFirst.mockResolvedValue(null);
      prisma.planForm.updateMany.mockResolvedValue({ count: 1 });
      prisma.planForm.findUniqueOrThrow.mockResolvedValue(planForm({ status: 'APPROVED' }));
      await service.approve('5', 'key-1');
      expect(historyWrites().map((d) => d.newValue.event)).toEqual(['sku.boss_approved']);

      prisma.auditLog.create.mockClear();
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({ status: 'APPROVED', bossApproveIdempotencyKey: 'key-1' }),
      );
      await service.approve('5', 'key-1');
      expect(historyWrites()).toEqual([]);
    });

    it('Sếp từ chối ghi kèm lý do', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'WAITING_BOSS_APPROVAL' }));
      prisma.planForm.findUniqueOrThrow.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      await service.rejectByBoss('5', 'Sai quy cách sơn', 'user-boss');

      expect(historyWrites()).toEqual([
        expect.objectContaining({
          newValue: { event: 'sku.boss_rejected', note: 'Sai quy cách sơn' },
        }),
      ]);
    });

    it('lỗi ghi lịch sử không làm hỏng thao tác chính', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'WAITING_BOSS_APPROVAL' }));
      prisma.planForm.findUniqueOrThrow.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.auditLog.create.mockRejectedValue(new Error('db down'));

      await expect(service.rejectByBoss('5', undefined, 'user-boss')).resolves.toMatchObject({
        status: 'IN_PROGRESS',
      });
    });

    it('getHistory: chỉ đọc SkuHistory của đúng SKU, cũ trước, kèm tên người thực hiện', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm());
      prisma.auditLog.findMany.mockResolvedValue([
        {
          id: 'a1',
          userId: 'u-1',
          newValue: { event: 'sku.created', note: 'SKU-01' },
          createdAt: new Date('2026-11-16T01:00:00.000Z'),
        },
        {
          id: 'a2',
          userId: null,
          newValue: { event: 'sku.boss_approved', note: null },
          createdAt: new Date('2026-11-16T02:00:00.000Z'),
        },
      ]);
      prisma.user.findMany.mockResolvedValue([
        { id: 'u-1', firstName: 'A', lastName: 'Người mua', username: 'mua-a' },
      ]);

      const history = await service.getHistory('5');

      expect(prisma.auditLog.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { tableName: 'SkuHistory', recordId: '5' },
          orderBy: { createdAt: 'asc' },
        }),
      );
      expect(history).toEqual([
        {
          id: 'a1',
          event: 'sku.created',
          note: 'SKU-01',
          actorId: 'u-1',
          actorName: 'Người mua A',
          at: '2026-11-16T01:00:00.000Z',
        },
        {
          id: 'a2',
          event: 'sku.boss_approved',
          note: null,
          actorId: null,
          actorName: 'Hệ thống',
          at: '2026-11-16T02:00:00.000Z',
        },
      ]);
    });
  });

  describe('findOne - quota reconstruction (§3d regression guard)', () => {
    it('returns manhData: null for a brand-new PlanForm that never had quota entered (does not borrow another revision)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ origin: null }));
      prisma.bomRevision.findMany.mockResolvedValue([]); // chưa sở hữu revision nào

      const result = await service.findOne('5');

      expect(result.manhData).toBeNull();
      expect(result.detailQuota).toBeNull();
    });

    it('falls back to the product ACTIVE revision for a PRODUCTION_CONFIRM plan form with no quota of its own', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ origin: 'PRODUCTION_CONFIRM' }));
      prisma.bomRevision.findMany
        .mockResolvedValueOnce([]) // không sở hữu revision riêng (sourcePlanFormId)
        .mockResolvedValueOnce([{ id: 99n, mfgProductId: 2n, status: 'ACTIVE' }]); // ACTIVE của sản phẩm

      const result = await service.findOne('5');

      expect(result.manhData).toEqual({ pieces: [], wireOptions: [] });
      expect(result.detailQuota).toEqual({
        daySon: [],
        vatTuPhuKien: [],
        baoBiDongGoi: [],
        cushionOptions: [],
        woodFabricOptions: [],
      });
    });

    it('vải sofa (12/12/2026): tick CUSHION của vải khai ở mảnh gỗ tách sang woodFabricOptions, vải nệm ở Phụ kiện giữ ở cushionOptions', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ origin: 'PRODUCTION_CONFIRM' }));
      prisma.bomRevision.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 99n, mfgProductId: 2n, status: 'ACTIVE' }]);
      const mat = (id: bigint, code: string) => ({
        id,
        code,
        name: code,
        unit: 'm',
        detailKind: 'CUSHION',
        materialGroupId: SYSTEM_GROUP_IDS.OTHER,
        imageUrl: null,
      });
      prisma.pieceMaterialItem.findMany.mockResolvedValue([
        {
          bomRevisionId: 99n,
          pieceId: 1n,
          materialId: 71n,
          pieceMaterialKind: 'FABRIC',
          material: mat(71n, 'VAI-XAM'),
        },
      ]);
      prisma.bomAccessoryItem.findMany.mockResolvedValue([
        {
          bomRevisionId: 99n,
          materialId: 72n,
          kind: 'ACCESSORY',
          qtyPerUnit: { toNumber: () => 1 },
          spec: null,
          material: mat(72n, 'NEM-BE'),
        },
      ]);
      prisma.bomOption.findMany.mockResolvedValue([
        { bomRevisionId: 99n, kind: 'CUSHION', materialId: 71n, material: mat(71n, 'VAI-XAM') },
        { bomRevisionId: 99n, kind: 'CUSHION', materialId: 72n, material: mat(72n, 'NEM-BE') },
      ]);

      const result = await service.findOne('5');
      const dq = result.detailQuota as {
        cushionOptions: { materialCode: string }[];
        woodFabricOptions: { materialCode: string }[];
      };

      expect(dq.cushionOptions.map((o) => o.materialCode)).toEqual(['NEM-BE']);
      expect(dq.woodFabricOptions.map((o) => o.materialCode)).toEqual(['VAI-XAM']);
    });
  });

  // Phase 3a, mục 7.1 changelog 2026-09-25/26 - notification tại từng transition. Best-effort
  // (catch+log, xem SkusService.notifySku) nên các test này chỉ kiểm ĐÚNG type/entityId/actorId
  // được gọi, không kiểm nội dung title/message render (đã có ở notification-types.ts nếu cần) -
  // renderEmitCall style của cutting-proposals.service.spec.ts không cần thiết ở đây vì mỗi test
  // chỉ quan tâm request đúng type nào được emit/resolve, không phải nội dung chữ.
  describe('notifications (Phase 3a, mục 7.1)', () => {
    it('create() emits SKU_NEEDS_MANH_QUOTA + SKU_NEEDS_DETAIL_QUOTA cho SKU thường, loại trừ actor', async () => {
      prisma.mfgProduct.findUnique.mockResolvedValue(mfgProduct);
      prisma.planForm.create.mockResolvedValue(planForm());

      await service.create({ mfgProductId: '2' }, 'user-khsx');

      expect(notificationsService.emit).toHaveBeenCalledWith(
        'SKU_NEEDS_MANH_QUOTA',
        expect.objectContaining({ entityId: '5', actorId: 'user-khsx' }),
      );
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'SKU_NEEDS_DETAIL_QUOTA',
        expect.objectContaining({ entityId: '5', actorId: 'user-khsx' }),
      );
    });

    it('create() KHÔNG emit gì cho PlanForm origin=PRODUCTION_CONFIRM (ẩn khỏi mọi màn KHSX)', async () => {
      prisma.mfgProduct.findUnique.mockResolvedValue(mfgProduct);
      prisma.planForm.create.mockResolvedValue(planForm({ origin: 'PRODUCTION_CONFIRM' }));

      await service.create({ mfgProductId: '2' }, 'user-khsx');

      expect(notificationsService.emit).not.toHaveBeenCalled();
    });

    it('updateManhQuota() resolve SKU_NEEDS_MANH_QUOTA + SKU_MANH_QUOTA_REJECTED rồi emit SKU_MANH_QUOTA_SUBMITTED', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.piece.create.mockResolvedValue({ id: 20n });

      await service.updateManhQuota(
        '5',
        { pieces: [{ name: 'Manh tua', qtyPerUnit: 1, segments: [] }], enteredBy: 'NV Sat' },
        'user-spec-steel',
      );

      expect(notificationsService.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          entityType: 'SKU',
          entityId: '5',
          types: ['SKU_NEEDS_MANH_QUOTA', 'SKU_MANH_QUOTA_REJECTED'],
        }),
      );
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'SKU_MANH_QUOTA_SUBMITTED',
        expect.objectContaining({ entityId: '5', actorId: 'user-spec-steel' }),
      );
    });

    it('updateDetailQuota() resolve SKU_NEEDS_DETAIL_QUOTA + SKU_DETAIL_QUOTA_REJECTED rồi emit SKU_DETAIL_QUOTA_SUBMITTED', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'DRAFT' });
      prisma.planForm.update.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      await service.updateDetailQuota(
        '5',
        { detailLines: [], enteredBy: 'NV Chi Tiet' },
        'user-spec-detail',
      );

      expect(notificationsService.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          entityType: 'SKU',
          entityId: '5',
          types: ['SKU_NEEDS_DETAIL_QUOTA', 'SKU_DETAIL_QUOTA_REJECTED'],
        }),
      );
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'SKU_DETAIL_QUOTA_SUBMITTED',
        expect.objectContaining({ entityId: '5', actorId: 'user-spec-detail' }),
      );
    });

    it('reviewManhQuota() luôn resolve SKU_MANH_QUOTA_SUBMITTED, chỉ emit SKU_MANH_QUOTA_REJECTED khi REJECTED', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm());

      await service.reviewManhQuota('5', { status: ReviewDecision.APPROVED }, 'user-khsx');
      expect(notificationsService.resolve).toHaveBeenCalledWith(
        expect.objectContaining({ entityId: '5', types: ['SKU_MANH_QUOTA_SUBMITTED'] }),
      );
      expect(notificationsService.emit).not.toHaveBeenCalled();

      await service.reviewManhQuota(
        '5',
        { status: ReviewDecision.REJECTED, reason: 'Thiếu segment' },
        'user-khsx',
      );
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'SKU_MANH_QUOTA_REJECTED',
        expect.objectContaining({
          entityId: '5',
          actorId: 'user-khsx',
          params: expect.objectContaining({ reason: 'Thiếu segment' }) as unknown,
        }),
      );
    });

    it('reviewDetailQuota() luôn resolve SKU_DETAIL_QUOTA_SUBMITTED, chỉ emit SKU_DETAIL_QUOTA_REJECTED khi REJECTED', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm());

      await service.reviewDetailQuota(
        '5',
        { status: ReviewDecision.REJECTED, reason: 'Sai màu sơn' },
        'user-khsx',
      );

      expect(notificationsService.resolve).toHaveBeenCalledWith(
        expect.objectContaining({ entityId: '5', types: ['SKU_DETAIL_QUOTA_SUBMITTED'] }),
      );
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'SKU_DETAIL_QUOTA_REJECTED',
        expect.objectContaining({
          entityId: '5',
          params: expect.objectContaining({ reason: 'Sai màu sơn' }) as unknown,
        }),
      );
    });

    it('approveParts() KHÔNG emit SKU_SENT_TO_BOSS khi nhánh chi tiết chưa forward (chỉ 1/2 nhánh xong)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({ manhReviews: [{ group: 'SAT', status: 'APPROVED' }] }),
      );
      mockAfterForward(planForm({ manhForwardedAt: new Date() }));

      await service.approveParts('5', 'user-khsx');

      expect(notificationsService.emit).not.toHaveBeenCalled();
    });

    it('approveDetail() emit SKU_SENT_TO_BOSS đúng 1 lần khi nhánh chi tiết là nhánh forward SAU CÙNG', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({
          detailReviews: [{ group: 'DAY_SON', status: 'APPROVED' }],
          manhForwardedAt: new Date(), // nhánh mảnh đã forward từ trước
        }),
      );
      mockAfterForward(
        planForm({
          status: 'WAITING_BOSS_APPROVAL',
          manhForwardedAt: new Date(),
          detailForwardedAt: new Date(),
        }),
      );

      await service.approveDetail('5', 'user-khsx');

      expect(notificationsService.emit).toHaveBeenCalledTimes(1);
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'SKU_SENT_TO_BOSS',
        expect.objectContaining({ entityId: '5', actorId: 'user-khsx' }),
      );
    });

    it('approve() resolve SKU_SENT_TO_BOSS + SKU_REJECTED_BY_BOSS (E02) rồi emit SKU_APPROVED', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'WAITING_BOSS_APPROVAL' }));
      prisma.bomRevision.findFirst.mockResolvedValue(null);
      prisma.planForm.updateMany.mockResolvedValue({ count: 1 });
      prisma.planForm.findUniqueOrThrow.mockResolvedValue(planForm({ status: 'APPROVED' }));

      await service.approve('5', 'key-1', 'user-boss');

      // E02 (05/12): duyệt xong thì tin "Sếp từ chối" cũ cũng phải tự đóng.
      expect(notificationsService.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          entityId: '5',
          types: expect.arrayContaining(['SKU_SENT_TO_BOSS', 'SKU_REJECTED_BY_BOSS']) as unknown,
        }),
      );
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'SKU_APPROVED',
        expect.objectContaining({ entityId: '5', actorId: 'user-boss' }),
      );
    });

    it('approve() KHÔNG emit gì khi short-circuit theo idempotencyKey (retry của request đã commit)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({ status: 'APPROVED', bossApproveIdempotencyKey: 'key-1' }),
      );

      await service.approve('5', 'key-1', 'user-boss');

      expect(notificationsService.emit).not.toHaveBeenCalled();
      expect(notificationsService.resolve).not.toHaveBeenCalled();
    });

    it('rejectByBoss() resolve SKU_SENT_TO_BOSS rồi emit SKU_REJECTED_BY_BOSS kèm lý do', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({ status: 'WAITING_BOSS_APPROVAL', salesOrderId: 1n }),
      );
      prisma.planForm.findUniqueOrThrow.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      await service.rejectByBoss('5', 'Sai quy cách sơn', 'user-boss');

      expect(notificationsService.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          entityId: '5',
          types: expect.arrayContaining(['SKU_SENT_TO_BOSS']) as unknown,
        }),
      );
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'SKU_REJECTED_BY_BOSS',
        expect.objectContaining({
          entityId: '5',
          actorId: 'user-boss',
          params: expect.objectContaining({
            reason: 'Sai quy cách sơn',
            hasSalesOrder: true,
          }) as unknown,
        }),
      );
    });

    it('lỗi ghi notification (emit/resolve) không được làm hỏng request nghiệp vụ chính (best-effort)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'WAITING_BOSS_APPROVAL' }));
      prisma.bomRevision.findFirst.mockResolvedValue(null);
      prisma.planForm.updateMany.mockResolvedValue({ count: 1 });
      prisma.planForm.findUniqueOrThrow.mockResolvedValue(planForm({ status: 'APPROVED' }));
      notificationsService.resolve.mockRejectedValueOnce(new Error('DB down'));
      notificationsService.emit.mockRejectedValueOnce(new Error('DB down'));

      const result = await service.approve('5', 'key-1', 'user-boss');

      expect(result.status).toBe('APPROVED');
    });
  });

  describe('updateContainerLoad (Phần A – Đợt 1, YC9)', () => {
    const dec = (n: number) => ({ toNumber: () => n });
    const withBox = (o: Record<string, unknown> = {}) =>
      planForm({
        mfgProduct: {
          ...mfgProduct,
          boxLengthCm: null,
          boxWidthCm: null,
          boxHeightCm: null,
          boxesPerSet: 1,
          loadContManual: null,
          boxVolumeM3: null,
          loadContFormula: null,
          loadCont: null,
          containerLoadUpdatedAt: null,
          ...o,
        },
      });
    const updateData = () =>
      (
        prisma.mfgProduct.update.mock.calls[0] as [
          { where: unknown; data: Record<string, unknown> },
        ]
      )[0];
    // update trả lại dòng đã ghi (như Prisma) - service đổi dòng đó thành ContainerLoadDto.
    beforeEach(() => {
      prisma.mfgProduct.update.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: 2n, ...data }),
      );
    });

    it('tính và lưu boxVolumeM3/loadContFormula/loadCont (85 x 80 x 100 -> 100 bộ), ghi người sửa', async () => {
      prisma.planForm.findUnique.mockResolvedValue(withBox());
      const result = await service.updateContainerLoad(
        '5',
        { boxLengthCm: 85, boxWidthCm: 80, boxHeightCm: 100 },
        'user-9',
      );
      const { where, data } = updateData();
      expect(where).toEqual({ id: 2n });
      expect(data).toMatchObject({
        boxLengthCm: 85,
        boxWidthCm: 80,
        boxHeightCm: 100,
        boxesPerSet: 1,
        loadContManual: null,
        boxVolumeM3: 0.68,
        loadContFormula: 100,
        loadCont: 100,
        containerLoadUpdatedById: 'user-9',
      });
      expect(data.containerLoadUpdatedAt).toBeInstanceOf(Date);
      // Trả đúng khối ContainerLoad (hợp đồng FE), không trả cả SKU.
      expect(result).toMatchObject({
        boxLengthCm: 85,
        boxVolumeM3: 0.68,
        loadContFormula: 100,
        loadCont: 100,
        source: 'FORMULA',
      });
      expect(result).not.toHaveProperty('factoryCode');
    });

    it('undefined giữ giá trị cũ, null xoá', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        withBox({
          boxLengthCm: dec(85),
          boxWidthCm: dec(80),
          boxHeightCm: dec(100),
          loadContManual: 7,
        }),
      );
      await service.updateContainerLoad('5', { boxHeightCm: null, loadContManual: null }, 'u');
      expect(updateData().data).toMatchObject({
        boxLengthCm: 85,
        boxWidthCm: 80,
        boxHeightCm: null,
        loadContManual: null,
        boxVolumeM3: null,
        loadContFormula: null,
        loadCont: null,
      });
    });

    it('số nhập tay thắng công thức', async () => {
      prisma.planForm.findUnique.mockResolvedValue(withBox());
      await service.updateContainerLoad(
        '5',
        { boxLengthCm: 85, boxWidthCm: 80, boxHeightCm: 100, loadContManual: 90 },
        'u',
      );
      expect(updateData().data).toMatchObject({
        loadContFormula: 100,
        loadContManual: 90,
        loadCont: 90,
      });
    });

    it('số thùng/bộ chia thêm vào công thức; dùng thể tích cont trong SystemConfig', async () => {
      prisma.systemConfig.findUniqueOrThrow.mockResolvedValue({ containerVolumeM3: dec(34) });
      prisma.planForm.findUnique.mockResolvedValue(withBox());
      await service.updateContainerLoad(
        '5',
        { boxLengthCm: 85, boxWidthCm: 80, boxHeightCm: 100, boxesPerSet: 2 },
        'u',
      );
      expect(updateData().data).toMatchObject({
        boxesPerSet: 2,
        loadContFormula: 25,
        loadCont: 25,
      });
    });

    it('không chặn theo trạng thái PlanForm (đã gửi Sếp duyệt vẫn sửa được)', async () => {
      prisma.planForm.findUnique.mockResolvedValue({
        ...withBox(),
        status: 'WAITING_BOSS_APPROVAL',
      });
      await expect(
        service.updateContainerLoad('5', { boxesPerSet: 3 }, 'u'),
      ).resolves.toBeDefined();
      expect(prisma.mfgProduct.update).toHaveBeenCalledTimes(1);
    });

    it('404 khi không có PlanForm, không ghi gì', async () => {
      prisma.planForm.findUnique.mockResolvedValue(null);
      await expect(service.updateContainerLoad('5', { boxesPerSet: 2 }, 'u')).rejects.toThrow(
        NotFoundException,
      );
      expect(prisma.mfgProduct.update).not.toHaveBeenCalled();
    });

    it('không tự ghi AuditLog tay - audit extension của Prisma ghi khi mfgProduct.update (tránh 2 dòng)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(withBox());
      await service.updateContainerLoad(
        '5',
        { boxLengthCm: 85, boxWidthCm: 80, boxHeightCm: 100 },
        'u',
      );
      expect(prisma.mfgProduct.update).toHaveBeenCalledTimes(1);
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });
  });

  describe('isPieceWoven (2026-10-06 - B2 E2E)', () => {
    const isPieceWoven = (p: {
      materialLines: { group: string; materialId: string; qtyPerPiece: number }[];
    }): boolean =>
      (service as unknown as { isPieceWoven(q: unknown): boolean }).isPieceWoven({
        name: 'M',
        qtyPerUnit: 1,
        segments: [],
        ...p,
      });
    const line = (group: string, qtyPerPiece: number) => ({
      group,
      materialId: '1',
      qtyPerPiece,
    });

    it('mảnh có Dây và Đinh đều qty > 0 là có đan', () => {
      expect(isPieceWoven({ materialLines: [line('WIRE', 0.5), line('NAIL', 2)] })).toBe(true);
    });

    it('Dây qty 0 không được tính là có đan dù đã khai báo dòng', () => {
      expect(isPieceWoven({ materialLines: [line('WIRE', 0), line('NAIL', 2)] })).toBe(false);
    });

    it('Đinh qty 0 không được tính là có đan dù đã khai báo dòng', () => {
      expect(isPieceWoven({ materialLines: [line('WIRE', 0.5), line('NAIL', 0)] })).toBe(false);
    });

    it('mảnh không có Dây/Đinh (vd Pat) không đan', () => {
      expect(isPieceWoven({ materialLines: [] })).toBe(false);
    });
  });

  // 15/12/2026: tài khoản định mức "Mở lại để sửa" mã đã duyệt -> KHSX + Sếp duyệt lại; bản đang dùng chạy tiếp tới khi Sếp duyệt.
  describe('reopenForEdit / cancelReopen (sửa lại mã đã duyệt)', () => {
    const approvedBoth = {
      manhReviews: [{ group: 'SAT', status: 'APPROVED' }],
      detailReviews: [{ group: 'DAY_SON', status: 'APPROVED' }],
    };
    const t0 = new Date('2026-12-01T00:00:00Z');

    it('SKU đã duyệt: sao bản ACTIVE sang bản nháp, về IN_PROGRESS, chỉ nhánh mảnh bị mở (REJECTED + bỏ mốc forward)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({
          status: 'APPROVED',
          manhForwardedAt: t0,
          detailForwardedAt: t0,
          ...approvedBoth,
        }),
      );
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'ACTIVE' });
      prisma.planForm.findUniqueOrThrow.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      await service.reopenForEdit('5', 'manh');

      expect(prisma.planForm.updateMany).toHaveBeenCalledWith({
        where: { id: 5n, status: 'APPROVED' },
        data: { status: 'IN_PROGRESS', manhForwardedAt: null },
      });
      expect(bomRevisionsService.forkForAdminOverride).toHaveBeenCalledWith(prisma, 10n, 5n);
      expect(prisma.planFormManhReview.updateMany).toHaveBeenCalledWith({
        where: { planFormId: 5n },
        data: { status: 'REJECTED', reason: REOPEN_REASON, reviewedAt: expect.any(Date) as Date },
      });
      expect(prisma.planFormDetailReview.updateMany).not.toHaveBeenCalled();
      expect(prisma.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            newValue: { event: 'sku.reopened', note: 'Định mức mảnh' },
          }) as unknown,
        }),
      );
    });

    it('nhánh chưa ở trạng thái đã duyệt -> 409, không ghi gì', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({ status: 'APPROVED', manhReviews: [{ group: 'SAT', status: null }] }),
      );
      await expect(service.reopenForEdit('5', 'manh')).rejects.toThrow(ConflictException);
      expect(prisma.planForm.updateMany).not.toHaveBeenCalled();
      expect(bomRevisionsService.forkForAdminOverride).not.toHaveBeenCalled();
    });

    it('SKU mới chưa duyệt lần nào (không có bản đang dùng) -> 409, để KHSX từ chối nhánh như cũ', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({ status: 'IN_PROGRESS', ...approvedBoth }),
      );
      prisma.bomRevision.findFirst.mockImplementation((args: { where: { status?: string } }) =>
        Promise.resolve(args.where.status === 'DRAFT' ? { id: 11n } : null),
      );
      await expect(service.reopenForEdit('5', 'detail')).rejects.toThrow(ConflictException);
      expect(prisma.planForm.updateMany).not.toHaveBeenCalled();
    });

    it('SKU đã duyệt nhưng bản của nó không còn ACTIVE -> 409 (không sao bản RETIRED)', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({ status: 'APPROVED', ...approvedBoth }),
      );
      prisma.bomRevision.findFirst.mockResolvedValue({ id: 10n, status: 'RETIRED' });
      await expect(service.reopenForEdit('5', 'manh')).rejects.toThrow(ConflictException);
      expect(bomRevisionsService.forkForAdminOverride).not.toHaveBeenCalled();
    });

    it('trạng thái vừa bị thao tác khác đổi (count 0) -> 409, không sao bản', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({ status: 'APPROVED', ...approvedBoth }),
      );
      prisma.planForm.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(service.reopenForEdit('5', 'manh')).rejects.toThrow(ConflictException);
      expect(bomRevisionsService.forkForAdminOverride).not.toHaveBeenCalled();
    });

    it('đang sửa lại rồi (chờ Sếp) mà mở nốt nhánh chi tiết: không sao thêm bản, về IN_PROGRESS', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({ status: 'WAITING_BOSS_APPROVAL', ...approvedBoth }),
      );
      prisma.bomRevision.findFirst.mockImplementation((args: { where: { status?: string } }) =>
        Promise.resolve(args.where.status === 'DRAFT' ? { id: 11n } : { id: 10n }),
      );
      prisma.planForm.findUniqueOrThrow.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));

      await service.reopenForEdit('5', 'detail');

      expect(prisma.planForm.updateMany).toHaveBeenCalledWith({
        where: { id: 5n, status: 'WAITING_BOSS_APPROVAL' },
        data: { status: 'IN_PROGRESS', detailForwardedAt: null },
      });
      expect(bomRevisionsService.forkForAdminOverride).not.toHaveBeenCalled();
      expect(prisma.planFormDetailReview.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'REJECTED' }) as unknown,
        }),
      );
      expect(notificationsService.resolve).toHaveBeenCalled();
    });

    it('huỷ sửa lại: bỏ bản nháp, SKU về APPROVED, 2 nhánh về đã duyệt, giữ mốc forward cũ', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({
          status: 'IN_PROGRESS',
          manhForwardedAt: null,
          detailForwardedAt: t0,
          manhReviews: [{ group: 'SAT', status: 'REJECTED' }],
          detailReviews: [{ group: 'DAY_SON', status: 'APPROVED' }],
        }),
      );
      prisma.bomRevision.findFirst.mockImplementation((args: { where: { status?: string } }) =>
        Promise.resolve(args.where.status === 'DRAFT' ? { id: 11n } : { id: 10n }),
      );
      prisma.planForm.findUniqueOrThrow.mockResolvedValue(planForm({ status: 'APPROVED' }));

      await service.cancelReopen('5', 'user-spec', ['ADMIN']);

      expect(prisma.planForm.updateMany).toHaveBeenCalledWith({
        where: { id: 5n, status: 'IN_PROGRESS' },
        data: expect.objectContaining({
          status: 'APPROVED',
          manhForwardedAt: expect.any(Date) as Date,
          detailForwardedAt: t0,
        }) as unknown,
      });
      expect(bomRevisionsService.discardReopenDraft).toHaveBeenCalledWith(prisma, 5n, 2n);
      for (const m of [
        prisma.planFormManhReview.updateMany,
        prisma.planFormDetailReview.updateMany,
      ]) {
        expect(m).toHaveBeenCalledWith({
          where: { planFormId: 5n },
          data: { status: 'APPROVED', reason: null, reviewedAt: expect.any(Date) as Date },
        });
      }
    });

    it('huỷ trên SKU không đang sửa lại -> 409', async () => {
      prisma.planForm.findUnique.mockResolvedValue(
        planForm({ status: 'APPROVED', ...approvedBoth }),
      );
      await expect(service.cancelReopen('5', 'user-spec', ['ADMIN'])).rejects.toThrow(
        ConflictException,
      );
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      await expect(service.cancelReopen('5', 'user-spec', ['ADMIN'])).rejects.toThrow(
        ConflictException,
      );
      expect(bomRevisionsService.discardReopenDraft).not.toHaveBeenCalled();
    });

    it('findOne trả reopened=true khi SKU chưa APPROVED sở hữu bản nháp và sản phẩm còn bản ACTIVE', async () => {
      prisma.planForm.findUnique.mockResolvedValue(planForm({ status: 'IN_PROGRESS' }));
      prisma.bomRevision.findMany.mockImplementation((args: { where: { status?: string } }) =>
        Promise.resolve(
          args.where.status === 'ACTIVE'
            ? [{ mfgProductId: 2n }]
            : [{ id: 11n, sourcePlanFormId: 5n, status: 'DRAFT', mfgProductId: 2n }],
        ),
      );
      expect((await service.findOne('5')).reopened).toBe(true);

      prisma.bomRevision.findMany.mockImplementation((args: { where: { status?: string } }) =>
        Promise.resolve(
          args.where.status === 'ACTIVE'
            ? []
            : [{ id: 11n, sourcePlanFormId: 5n, status: 'DRAFT', mfgProductId: 2n }],
        ),
      );
      expect((await service.findOne('5')).reopened).toBe(false);
    });

    // 18/12/2026 (lỗi 1 đợt 2): bảng thay đổi so với bản đang dùng + tin rút bản sửa.
    describe('reopenDiff + tin SKU_REOPEN_CANCELLED', () => {
      const ACTIVE = 10n;
      const DRAFT = 11n;
      type W = { bomRevisionId?: bigint | { in: bigint[] }; status?: string };
      const forRevs = <T extends { bomRevisionId: bigint }>(rows: T[]) =>
        jest.fn((args?: { where?: W }) => {
          const w = args?.where?.bomRevisionId;
          const ids = w === undefined ? null : typeof w === 'bigint' ? [w] : w.in;
          return Promise.resolve(ids ? rows.filter((r) => ids.includes(r.bomRevisionId)) : rows);
        });
      const steel = (
        id: bigint,
        rev: bigint,
        segId: bigint,
        code: string,
        cut: number,
        qty: number,
        steps: string[],
      ) => ({
        id,
        bomRevisionId: rev,
        pieceId: 1n,
        segmentSpecId: segId,
        qtyPerPiece: qty,
        processSteps: steps,
        note: null,
        segmentSpec: {
          materialId: segId,
          cutLengthMm: cut,
          material: { code, name: `Sắt ${code}`, spec: null, unit: 'cây' },
        },
      });
      const piece = (id: bigint, rev: bigint) => ({
        id,
        bomRevisionId: rev,
        pieceId: 1n,
        qtyPerUnit: 1,
        needsHan: false,
        needsSon: false,
        needsGo: false,
        piece: { name: 'Khung' },
      });
      const accessory = (id: bigint, rev: bigint, qty: number) => ({
        id,
        bomRevisionId: rev,
        materialId: 31n,
        kind: 'PACKAGING',
        spec: null,
        qtyPerUnit: { toNumber: () => qty },
        material: {
          code: 'NHAN-KT',
          name: 'Nhãn khóa thùng',
          spec: null,
          unit: 'cái',
          detailKind: null,
          materialGroupId: 904n,
        },
      });

      /** PlanForm 5 đang sửa lại: bản ACTIVE 10 (không thuộc PF nào) + bản DRAFT 11 của PF 5. */
      const mockReopened = (status: string, extra: Record<string, unknown> = {}) => {
        prisma.planForm.findUnique.mockResolvedValue(planForm({ status, ...extra }));
        prisma.planForm.findUniqueOrThrow.mockResolvedValue(planForm({ status: 'APPROVED' }));
        prisma.bomRevision.findMany.mockImplementation(
          (args: { where: { status?: string; sourcePlanFormId?: unknown } }) =>
            Promise.resolve(
              args.where.status === 'ACTIVE'
                ? [{ mfgProductId: 2n }]
                : [{ id: DRAFT, sourcePlanFormId: 5n, status: 'DRAFT', mfgProductId: 2n }],
            ),
        );
        prisma.bomRevision.findFirst.mockImplementation((args: { where: { status?: string } }) =>
          Promise.resolve(args.where.status === 'DRAFT' ? { id: DRAFT } : { id: ACTIVE }),
        );
      };

      it('findOne nhánh MANH: dòng đổi số, dòng bỏ, dòng thêm (item đọc được, công đoạn đúng thứ tự)', async () => {
        mockReopened('IN_PROGRESS');
        prisma.bomPiece.findMany = forRevs([piece(1n, ACTIVE), piece(2n, DRAFT)]);
        prisma.pieceBom.findMany = forRevs([
          steel(1n, ACTIVE, 100n, 'SAT-002', 450, 4, ['DAP', 'CAT']),
          steel(2n, ACTIVE, 101n, 'SAT-003', 300, 2, []),
          steel(3n, DRAFT, 100n, 'SAT-002', 450, 6, ['CAT', 'DAP']),
          steel(4n, DRAFT, 102n, 'SAT-004', 200, 1, []),
        ]);

        const dto = await service.findOne('5');

        expect(dto.reopenDiff?.activeRevisionId).toBe('10');
        expect(dto.reopenDiff?.draftRevisionId).toBe('11');
        expect(dto.reopenDiff?.lines.map((l) => ({ ...l }))).toEqual([
          {
            branch: 'MANH',
            group: 'Khung',
            item: 'SAT-002 Sắt SAT-002 · 450 mm · Cắt + Dập',
            unit: 'cây',
            oldQty: 4,
            newQty: 6,
          },
          {
            branch: 'MANH',
            group: 'Khung',
            item: 'SAT-003 Sắt SAT-003 · 300 mm · Trơn',
            unit: 'cây',
            oldQty: 2,
            newQty: null,
          },
          {
            branch: 'MANH',
            group: 'Khung',
            item: 'SAT-004 Sắt SAT-004 · 200 mm · Trơn',
            unit: 'cây',
            oldQty: null,
            newQty: 1,
          },
        ]);
      });

      it('findOne nhánh DETAIL: dòng thêm (oldQty null) và dòng bỏ (newQty null); dòng giữ nguyên không có mặt', async () => {
        mockReopened('WAITING_BOSS_APPROVAL');
        const other = (id: bigint, rev: bigint, materialId: bigint) => ({
          ...accessory(id, rev, 3),
          materialId,
          kind: 'ACCESSORY',
          material: {
            ...accessory(id, rev, 3).material,
            code: `PK-${materialId}`,
            name: 'Phụ kiện',
          },
        });
        prisma.bomAccessoryItem.findMany = forRevs([
          accessory(1n, ACTIVE, 1),
          accessory(2n, DRAFT, 1), // giữ nguyên
          other(3n, ACTIVE, 40n), // bị bỏ
          other(4n, DRAFT, 41n), // mới thêm
        ]);

        const dto = await service.findOne('5');

        const lines = (dto.reopenDiff?.lines ?? []).map((l) => ({ ...l }));
        expect(lines).toEqual([
          {
            branch: 'DETAIL',
            group: 'Phụ kiện',
            item: 'PK-40 Phụ kiện',
            unit: 'cái',
            oldQty: 3,
            newQty: null,
          },
          {
            branch: 'DETAIL',
            group: 'Phụ kiện',
            item: 'PK-41 Phụ kiện',
            unit: 'cái',
            oldQty: null,
            newQty: 3,
          },
        ]);
      });

      it('huỷ lúc IN_PROGRESS có nhánh mảnh đã nộp KHSX -> chỉ báo KHSX (skipBoss), người bấm là actorId', async () => {
        mockReopened('IN_PROGRESS', {
          manhReviews: [{ group: 'SAT', status: null }],
          detailReviews: [{ group: 'DAY_SON', status: 'REJECTED' }],
        });

        await service.cancelReopen('5', 'user-spec', ['ADMIN']);

        expect(notificationsService.emit).toHaveBeenCalledWith('SKU_REOPEN_CANCELLED', {
          entityId: '5',
          actorId: 'user-spec',
          params: expect.objectContaining({
            factoryCode: 'SKU-01',
            trackLabel: 'Định mức mảnh',
            skipBoss: true,
          }) as unknown,
        });
      });

      it('huỷ khi chưa gửi ai (IN_PROGRESS, không nhánh nào chờ KHSX) -> không phát tin', async () => {
        mockReopened('IN_PROGRESS', {
          manhReviews: [{ group: 'SAT', status: 'REJECTED' }],
          detailReviews: [{ group: 'DAY_SON', status: 'APPROVED' }],
        });

        await service.cancelReopen('5', 'user-spec', ['ADMIN']);

        expect(notificationsService.emit).not.toHaveBeenCalled();
      });

      // Quản lý chốt 21/12/2026 (câu 7): mỗi người chỉ huỷ được bản sửa của phần mình.
      it('2 nhánh cùng đang sửa, định mức sắt huỷ -> chỉ nhánh mảnh về như đang dùng, chi tiết giữ nguyên', async () => {
        mockReopened('IN_PROGRESS', {
          manhReviews: [{ group: 'SAT', status: null }],
          detailReviews: [{ group: 'DAY_SON', status: 'REJECTED' }],
        });
        prisma.planForm.findUniqueOrThrow.mockResolvedValue(
          planForm({ status: 'IN_PROGRESS', manhForwardedAt: t0, detailForwardedAt: null }),
        );

        await service.cancelReopen('5', 'user-spec', ['SPEC_STEEL_STAFF']);

        expect(bomRevisionsService.restoreBranchFromActive).toHaveBeenCalledWith(
          prisma,
          5n,
          2n,
          'manh',
        );
        expect(bomRevisionsService.discardReopenDraft).not.toHaveBeenCalled();
        expect(prisma.planFormManhReview.updateMany).toHaveBeenCalledTimes(1);
        expect(prisma.planFormDetailReview.updateMany).not.toHaveBeenCalled();
        expect(prisma.planForm.update).not.toHaveBeenCalled();
        expect(notificationsService.emit).toHaveBeenCalledWith('SKU_REOPEN_CANCELLED', {
          entityId: '5',
          actorId: 'user-spec',
          params: expect.objectContaining({
            trackLabel: 'Định mức mảnh',
            otherTrackLabel: 'Định mức chi tiết',
            skipBoss: true,
          }) as unknown,
        });
      });

      it('nhánh kia đã được KHSX xác nhận xong -> đủ 2 nhánh, gửi Sếp luôn (không kẹt đang làm)', async () => {
        mockReopened('IN_PROGRESS', {
          manhReviews: [{ group: 'SAT', status: 'REJECTED' }],
          detailReviews: [{ group: 'DAY_SON', status: 'APPROVED' }],
          detailForwardedAt: t0,
        });
        prisma.bomAccessoryItem.findMany = forRevs([
          accessory(1n, ACTIVE, 1),
          accessory(2n, DRAFT, 2),
        ]);
        prisma.planForm.findUniqueOrThrow.mockResolvedValue(
          planForm({ status: 'IN_PROGRESS', manhForwardedAt: t0, detailForwardedAt: t0 }),
        );
        prisma.planForm.update.mockResolvedValue(planForm({ status: 'WAITING_BOSS_APPROVAL' }));

        await service.cancelReopen('5', 'user-spec', ['SPEC_STEEL_STAFF']);

        expect(prisma.planForm.update).toHaveBeenCalledWith(
          expect.objectContaining({ data: { status: 'WAITING_BOSS_APPROVAL' } }),
        );
        expect(notificationsService.emit).toHaveBeenCalledWith(
          'SKU_SENT_TO_BOSS',
          expect.objectContaining({ actorId: 'user-spec' }),
        );
      });

      it('chỉ phần chi tiết có bản sửa: định mức sắt huỷ -> 409; định mức chi tiết huỷ -> bỏ cả bản nháp', async () => {
        mockReopened('WAITING_BOSS_APPROVAL', {
          manhReviews: [{ group: 'SAT', status: 'APPROVED' }],
          detailReviews: [{ group: 'DAY_SON', status: 'APPROVED' }],
        });
        prisma.bomAccessoryItem.findMany = forRevs([
          accessory(1n, ACTIVE, 1),
          accessory(2n, DRAFT, 2),
        ]);

        await expect(service.cancelReopen('5', 'u', ['SPEC_STEEL_STAFF'])).rejects.toThrow(
          'Định mức mảnh của SKU SKU-01 không có bản sửa để huỷ',
        );
        expect(bomRevisionsService.discardReopenDraft).not.toHaveBeenCalled();

        await service.cancelReopen('5', 'u', ['SPEC_ACCESSORY_PACKAGING_STAFF']);
        expect(bomRevisionsService.discardReopenDraft).toHaveBeenCalledTimes(1);
        expect(bomRevisionsService.restoreBranchFromActive).not.toHaveBeenCalled();
      });

      it('chỉ đổi danh sách màu dây (không đổi dòng nào) vẫn tính là phần mảnh có bản sửa', async () => {
        mockReopened('WAITING_BOSS_APPROVAL', {
          manhReviews: [{ group: 'SAT', status: 'APPROVED' }],
          detailReviews: [{ group: 'DAY_SON', status: 'APPROVED' }],
        });
        const wire = (rev: bigint, materialId: bigint) => ({
          bomRevisionId: rev,
          kind: 'WIRE',
          materialId,
          material: {
            id: materialId,
            code: `DAY-${materialId}`,
            name: 'Dây',
            spec: null,
            unit: 'Kg',
          },
        });
        prisma.bomOption.findMany.mockResolvedValue([
          wire(ACTIVE, 1n),
          wire(DRAFT, 1n),
          wire(DRAFT, 2n),
        ]);
        await expect(
          service.cancelReopen('5', 'u', ['SPEC_ACCESSORY_PACKAGING_STAFF']),
        ).rejects.toThrow('Định mức chi tiết của SKU SKU-01 không có bản sửa');
        await service.cancelReopen('5', 'u', ['SPEC_STEEL_STAFF']);
        expect(bomRevisionsService.discardReopenDraft).toHaveBeenCalledTimes(1);
      });

      it('huỷ lúc chờ Sếp -> báo cả Giám đốc + KHSX (không skipBoss), nhãn nhánh suy từ bảng thay đổi', async () => {
        mockReopened('WAITING_BOSS_APPROVAL', {
          manhReviews: [{ group: 'SAT', status: 'APPROVED' }],
          detailReviews: [{ group: 'DAY_SON', status: 'APPROVED' }],
        });
        prisma.bomAccessoryItem.findMany = forRevs([
          accessory(1n, ACTIVE, 1),
          accessory(2n, DRAFT, 2),
        ]);

        await service.cancelReopen('5', 'user-spec', ['ADMIN']);

        const call = notificationsService.emit.mock.calls.find(
          (c: unknown[]) => c[0] === 'SKU_REOPEN_CANCELLED',
        ) as [string, { params: { trackLabel?: string; skipBoss?: boolean } }];
        expect(call[1].params.trackLabel).toBe('Định mức chi tiết');
        expect(call[1].params.skipBoss).toBeUndefined();
      });
    });
  });
});
