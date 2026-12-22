import { PrismaServiceType } from '../../prisma/prisma.service';
import { WorkshopScopeService } from '../../common/workshop-scope/workshop-scope.service';
import { listKcsPendingItems, type KcsPendingItem } from '../floor/kcs-pending.util';
import { WorkQueueService } from './work-queue.service';

// Số đỏ KCS đọc từ kcs-pending.util (P1): giả lập danh sách đợt, giữ nguyên hàm đếm thật.
jest.mock('../floor/kcs-pending.util', () => ({
  ...jest.requireActual<Record<string, unknown>>('../floor/kcs-pending.util'),
  listKcsPendingItems: jest.fn(),
}));
const listKcsPendingMock = listKcsPendingItems as jest.Mock;

const kcsItem = (over: Partial<KcsPendingItem>): KcsPendingItem => ({
  stage: 'PHOI',
  productionInvoiceId: 1n,
  kind: 'CUT',
  state: 'OPEN',
  waitingSince: new Date('2026-11-18T01:00:00Z'),
  blockedReason: null,
  ...over,
});

/** WorkshopScopeService thật, chỉ giả lập bảng users: 'qlsx-pa' = Phước An (id 2), 'qlsx-phu' = Phú An (id 1, sơn cho Phước An). */
const makeScope = () => {
  const users: Record<string, unknown> = {
    'qlsx-pa': { workshopId: 2n, workshop: { name: 'Xưởng Phước An', paintsFor: [] } },
    'qlsx-phu': { workshopId: 1n, workshop: { name: 'Xưởng Phú An', paintsFor: [{ id: 2n }] } },
  };
  return new WorkshopScopeService({
    user: {
      findUnique: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(users[where.id] ?? null),
      ),
    },
  } as never);
};

describe('WorkQueueService', () => {
  let service: WorkQueueService;
  let prisma: {
    planForm: { count: jest.Mock };
    productionInvoiceItem: { count: jest.Mock; findMany: jest.Mock };
    packagingRecord: { groupBy: jest.Mock };
    planFormManhReview: { count: jest.Mock };
    planFormDetailReview: { count: jest.Mock };
    purchaseProposalItem: { count: jest.Mock };
    purchaseProposal: { count: jest.Mock };
    warehouseTransfer: { count: jest.Mock };
    cancelledGoodsTransfer: { count: jest.Mock };
    steelIssue: { count: jest.Mock };
    materialYieldIssue: { count: jest.Mock };
    materialYieldRecipeIssue: { count: jest.Mock };
    cutBundle: { count: jest.Mock };
    stepBundle: { count: jest.Mock };
    pieceStepBundle: { count: jest.Mock };
    materialYieldStepBundle: { count: jest.Mock };
    productionBatch: { count: jest.Mock };
    deadlineChangeBatch: { count: jest.Mock }; // Phần A – Đợt 9
    productionOrderCancelRequest: { count: jest.Mock }; // Huỷ lệnh theo SKU 23/11
  };
  let cuttingProposalsService: { countNeedsAction: jest.Mock };
  let salesOrdersService: { countReadyToShip: jest.Mock };
  let materialsDueService: { countDueNow: jest.Mock }; // Phần A – Đợt 4
  let paintReminder: { countPendingOrders: jest.Mock; isPaintLegWeldWarehouse: jest.Mock };

  beforeEach(() => {
    listKcsPendingMock.mockReset().mockResolvedValue([]);
    prisma = {
      planForm: { count: jest.fn().mockResolvedValue(0) },
      productionInvoiceItem: {
        count: jest.fn().mockResolvedValue(0),
        findMany: jest.fn().mockResolvedValue([]),
      },
      packagingRecord: { groupBy: jest.fn().mockResolvedValue([]) },
      planFormManhReview: { count: jest.fn().mockResolvedValue(0) },
      planFormDetailReview: { count: jest.fn().mockResolvedValue(0) },
      purchaseProposalItem: { count: jest.fn().mockResolvedValue(0) },
      purchaseProposal: { count: jest.fn().mockResolvedValue(0) },
      warehouseTransfer: { count: jest.fn().mockResolvedValue(0) },
      cancelledGoodsTransfer: { count: jest.fn().mockResolvedValue(0) },
      steelIssue: { count: jest.fn().mockResolvedValue(0) },
      materialYieldIssue: { count: jest.fn().mockResolvedValue(0) },
      materialYieldRecipeIssue: { count: jest.fn().mockResolvedValue(0) },
      cutBundle: { count: jest.fn().mockResolvedValue(0) },
      stepBundle: { count: jest.fn().mockResolvedValue(0) },
      pieceStepBundle: { count: jest.fn().mockResolvedValue(0) },
      materialYieldStepBundle: { count: jest.fn().mockResolvedValue(0) },
      productionBatch: { count: jest.fn().mockResolvedValue(0) },
      deadlineChangeBatch: { count: jest.fn().mockResolvedValue(0) },
      productionOrderCancelRequest: { count: jest.fn().mockResolvedValue(0) },
    };
    cuttingProposalsService = { countNeedsAction: jest.fn().mockResolvedValue(0) };
    salesOrdersService = { countReadyToShip: jest.fn().mockResolvedValue(0) };
    materialsDueService = { countDueNow: jest.fn().mockResolvedValue(0) };
    paintReminder = {
      countPendingOrders: jest.fn().mockResolvedValue(0),
      isPaintLegWeldWarehouse: jest.fn().mockResolvedValue(false),
    };
    service = new WorkQueueService(
      prisma as unknown as PrismaServiceType,
      cuttingProposalsService as never,
      salesOrdersService as never,
      materialsDueService as never,
      makeScope(),
      paintReminder as never,
    );
  });

  it('không có role nào - trả về counts rỗng, không query gì', async () => {
    const result = await service.getWorkQueue({ roles: [], warehouseScope: null });

    expect(result.counts).toEqual({});
    expect(prisma.planForm.count).not.toHaveBeenCalled();
    expect(cuttingProposalsService.countNeedsAction).not.toHaveBeenCalled();
    expect(salesOrdersService.countReadyToShip).not.toHaveBeenCalled();
  });

  it('QLSX (PRODUCTION_MANAGER) - chỉ đếm PI WAITING_QLSX, không cộng cutting-proposal cần xử lý', async () => {
    prisma.productionInvoiceItem.count.mockResolvedValue(3);
    cuttingProposalsService.countNeedsAction.mockResolvedValue(2);

    const result = await service.getWorkQueue({
      roles: ['PRODUCTION_MANAGER'],
      warehouseScope: null,
    });

    expect(result.counts.qlsxProductionQueue).toBe(3);
    expect(cuttingProposalsService.countNeedsAction).not.toHaveBeenCalled();
    expect(result.counts).not.toHaveProperty('adminCuttingNeedsAction');
    expect(prisma.productionInvoiceItem.count).toHaveBeenCalledWith({
      where: { prodApprovalStatus: 'WAITING_QLSX' },
    });
  });

  it('Admin - có khoá adminCuttingNeedsAction = số phương án cắt cần xử lý', async () => {
    cuttingProposalsService.countNeedsAction.mockResolvedValue(4);

    const result = await service.getWorkQueue({ roles: ['ADMIN'], warehouseScope: null });

    expect(result.counts.adminCuttingNeedsAction).toBe(4);
    expect(result.counts).not.toHaveProperty('qlsxProductionQueue');
  });

  it('Sếp (BOSS) - trả riêng SKU chờ duyệt và PI WAITING_BOSS', async () => {
    prisma.planForm.count.mockResolvedValue(4);
    prisma.productionInvoiceItem.count.mockResolvedValue(7);

    const result = await service.getWorkQueue({ roles: ['BOSS'], warehouseScope: null });

    expect(result.counts.bossSkuApproval).toBe(4);
    expect(result.counts.bossProductionApproval).toBe(7);
    expect(prisma.planForm.count).toHaveBeenCalledWith({
      where: { status: 'WAITING_BOSS_APPROVAL' },
    });
    expect(prisma.productionInvoiceItem.count).toHaveBeenCalledWith({
      where: { prodApprovalStatus: 'WAITING_BOSS' },
    });
  });

  it('KHSX (PRODUCTION_PLANNER) - cộng định mức mảnh(SAT)+chi tiết(DAY_SON) chờ review, tách riêng PI REJECTED', async () => {
    prisma.planFormManhReview.count.mockResolvedValue(2);
    prisma.planFormDetailReview.count.mockResolvedValue(1);
    prisma.productionInvoiceItem.count.mockResolvedValue(5);

    const result = await service.getWorkQueue({
      roles: ['PRODUCTION_PLANNER'],
      warehouseScope: null,
    });

    expect(result.counts.khsxSkuReview).toBe(3);
    expect(result.counts.khsxProductionRejected).toBe(5);
    expect(prisma.planFormManhReview.count).toHaveBeenCalledWith({
      where: { group: 'SAT', status: null },
    });
    expect(prisma.planFormDetailReview.count).toHaveBeenCalledWith({
      where: { group: 'DAY_SON', status: null },
    });
    expect(prisma.productionInvoiceItem.count).toHaveBeenCalledWith({
      where: { prodApprovalStatus: 'REJECTED', productionInvoiceId: { not: null } },
    });
  });

  it('Spec Sắt (SPEC_STEEL_STAFF) - loại origin=PRODUCTION_CONFIRM, đếm chưa nộp HOẶC bị trả về', async () => {
    prisma.planForm.count.mockResolvedValue(6);

    const result = await service.getWorkQueue({
      roles: ['SPEC_STEEL_STAFF'],
      warehouseScope: null,
    });

    expect(result.counts.specSteelQuota).toBe(6);
    expect(prisma.planForm.count).toHaveBeenCalledWith({
      where: {
        AND: [
          { OR: [{ origin: null }, { origin: { not: 'PRODUCTION_CONFIRM' } }] },
          {
            OR: [
              { manhReviews: { none: { group: 'SAT' } } },
              { manhReviews: { some: { group: 'SAT', status: 'REJECTED' } } },
            ],
          },
        ],
      },
    });
  });

  it('Spec chi tiết - khoá specMissingLoadCont chỉ đếm SKU đã duyệt trống load cont mà có lệnh chưa xong / chưa huỷ', async () => {
    prisma.planForm.count.mockResolvedValue(9);

    const result = await service.getWorkQueue({
      roles: ['SPEC_ACCESSORY_PACKAGING_STAFF'],
      warehouseScope: null,
    });

    expect(result.counts.specMissingLoadCont).toBe(9);
    const where = prisma.planForm.count.mock.calls
      .map((c: unknown[]) => (c[0] as { where: Record<string, unknown> }).where)
      .find((w) => w.status === 'APPROVED') as {
      status: string;
      AND: Record<string, unknown>[];
    };
    expect(where).toBeDefined();
    expect(where.AND[1]).toEqual({
      OR: [{ mfgProduct: { loadCont: null } }, { mfgProduct: { loadCont: { lt: 1 } } }],
    });
    const items = (
      where.AND[2] as {
        mfgProduct: {
          productionInvoiceItems: { some: { cancelledAt: null; productionInvoice: unknown } };
        };
      }
    ).mfgProduct.productionInvoiceItems.some;
    expect(items.cancelledAt).toBeNull();
    expect(items.productionInvoice).toEqual({
      is: { status: { in: ['PLANNING', 'PRODUCING'] } },
    });
  });

  it('khoá specMissingLoadCont không có cho vai khác (vd Spec sắt)', async () => {
    const result = await service.getWorkQueue({
      roles: ['SPEC_STEEL_STAFF'],
      warehouseScope: null,
    });

    expect(result.counts.specMissingLoadCont).toBeUndefined();
  });

  it('Spec chi tiết (SPEC_ACCESSORY_PACKAGING_STAFF) - cùng logic cho group DAY_SON', async () => {
    prisma.planForm.count.mockResolvedValue(1);

    const result = await service.getWorkQueue({
      roles: ['SPEC_ACCESSORY_PACKAGING_STAFF'],
      warehouseScope: null,
    });

    expect(result.counts.specDetailQuota).toBe(1);
    expect(prisma.planForm.count).toHaveBeenCalledWith({
      where: {
        AND: [
          { OR: [{ origin: null }, { origin: { not: 'PRODUCTION_CONFIRM' } }] },
          {
            OR: [
              { detailReviews: { none: { group: 'DAY_SON' } } },
              { detailReviews: { some: { group: 'DAY_SON', status: 'REJECTED' } } },
            ],
          },
        ],
      },
    });
  });

  it('Mua hàng (PURCHASER) - đếm ĐỀ XUẤT chưa PURCHASED có dòng chờ của mình hoặc vật tư chưa gán người mua', async () => {
    prisma.purchaseProposal.count.mockResolvedValue(4);

    const result = await service.getWorkQueue({
      id: 'u1',
      roles: ['PURCHASER'],
      warehouseScope: null,
    });

    expect(result.counts.purchaserPending).toBe(4);
    expect(prisma.purchaseProposal.count).toHaveBeenCalledWith({
      where: {
        status: { not: 'PURCHASED' },
        items: {
          some: {
            status: { in: ['NEW', 'QUOTING', 'SUBMITTED', 'REJECTED'] },
            material: { is: { OR: [{ buyerId: 'u1' }, { buyerId: null }] } },
          },
        },
      },
    });
  });

  it('Mua hàng (PURCHASER) - không có user.id thì chỉ đếm vật tư chưa gán người mua', async () => {
    await service.getWorkQueue({ roles: ['PURCHASER'], warehouseScope: null });

    expect(prisma.purchaseProposal.count).toHaveBeenCalledWith({
      where: {
        status: { not: 'PURCHASED' },
        items: {
          some: {
            status: { in: ['NEW', 'QUOTING', 'SUBMITTED', 'REJECTED'] },
            material: { is: { buyerId: null } },
          },
        },
      },
    });
  });

  describe('Kho (WAREHOUSE_STAFF)', () => {
    it('warehouseScope null (tổng kho) - đếm mọi kho, không filter theo warehouse', async () => {
      prisma.warehouseTransfer.count.mockResolvedValue(1);
      // Phiếu chuyển hàng đã đóng gói giữa 2 kho thành phẩm cộng chung số việc (22/12/2026).
      prisma.cancelledGoodsTransfer.count.mockResolvedValue(1);
      prisma.purchaseProposalItem.count.mockResolvedValue(3);

      const result = await service.getWorkQueue({
        roles: ['WAREHOUSE_STAFF'],
        warehouseScope: null,
      });

      expect(result.counts.warehouseTransferPending).toBe(2);
      expect(result.counts.warehousePurchaseReceiving).toBe(3);
      expect(prisma.warehouseTransfer.count).toHaveBeenCalledWith({ where: { status: 'PENDING' } });
      expect(prisma.purchaseProposalItem.count).toHaveBeenCalledWith({
        where: { status: 'PURCHASING' },
      });
    });

    it('warehouseScope cụ thể - lọc phiếu chuyển theo toWarehouse.code, hàng mua theo receiveWarehouseCode HOẶC fallback Material.warehouse.code', async () => {
      prisma.warehouseTransfer.count.mockResolvedValue(1);
      prisma.purchaseProposalItem.count.mockResolvedValue(1);

      await service.getWorkQueue({ roles: ['WAREHOUSE_STAFF'], warehouseScope: 'thanh-pham' });

      expect(prisma.warehouseTransfer.count).toHaveBeenCalledWith({
        where: { status: 'PENDING', toWarehouse: { code: 'thanh-pham' } },
      });
      expect(prisma.purchaseProposalItem.count).toHaveBeenCalledWith({
        where: {
          status: 'PURCHASING',
          OR: [
            { receiveWarehouseCode: 'thanh-pham' },
            { receiveWarehouseCode: null, material: { warehouse: { code: 'thanh-pham' } } },
          ],
        },
      });
    });
  });

  it('Phôi (PHOI_STAFF) - đếm Sắt La + thanh nhôm ISSUED chờ nhận, KHÔNG đếm sắt cây', async () => {
    prisma.steelIssue.count.mockResolvedValue(9);
    prisma.materialYieldIssue.count.mockResolvedValue(3);
    prisma.materialYieldRecipeIssue.count.mockResolvedValue(1);

    const result = await service.getWorkQueue({ roles: ['PHOI_STAFF'], warehouseScope: null });

    expect(result.counts.phoiSteelReceiving).toBe(4);
    expect(prisma.materialYieldIssue.count).toHaveBeenCalledWith({ where: { status: 'ISSUED' } });
    expect(prisma.materialYieldRecipeIssue.count).toHaveBeenCalledWith({
      where: { status: 'ISSUED' },
    });
    expect(prisma.steelIssue.count).not.toHaveBeenCalled();
  });

  it('KCS (KCS_STAFF) - số đỏ = đợt đang mở + đã chốt của 5 loại theo tổ (AC10)', async () => {
    listKcsPendingMock.mockResolvedValue([
      kcsItem({ kind: 'CUT', state: 'OPEN' }),
      kcsItem({ kind: 'CUT', state: 'AWAITING_QC' }),
      kcsItem({ kind: 'STEP', state: 'OPEN' }),
      kcsItem({ kind: 'STEP', state: 'AWAITING_QC' }),
      kcsItem({ kind: 'PIECE_BATCH', state: 'OPEN' }),
      kcsItem({ kind: 'PIECE_STEP', state: 'OPEN' }),
      kcsItem({ kind: 'PIECE_STEP', state: 'AWAITING_QC' }),
      kcsItem({ kind: 'MATERIAL_YIELD', state: 'OPEN' }),
      kcsItem({ kind: 'MATERIAL_YIELD', state: 'AWAITING_QC' }),
      kcsItem({ stage: 'HAN', kind: 'PIECE_BATCH', state: 'OPEN' }),
      kcsItem({ stage: 'HAN', kind: 'PIECE_BATCH', state: 'AWAITING_QC' }),
      kcsItem({ stage: 'SON', kind: 'PIECE_BATCH', state: 'AWAITING_QC' }),
    ]);

    const result = await service.getWorkQueue({ roles: ['KCS_STAFF'], warehouseScope: null });

    expect(result.counts.kcsPhoi).toBe(9);
    expect(result.counts.kcsHan).toBe(2);
    expect(result.counts.kcsSon).toBe(1);
    // Không còn đếm thẳng các bảng AWAITING_QC.
    expect(prisma.cutBundle.count).not.toHaveBeenCalled();
    // Lô Phôi / Hàn / Sơn đi qua kcs-pending; bảng lô chỉ còn được đếm thẳng cho tab Gỗ (lô tổ gỗ AWAITING_QC).
    expect(prisma.productionBatch.count).toHaveBeenCalledTimes(1);
    expect(prisma.productionBatch.count).toHaveBeenCalledWith({
      where: { stage: 'GO', status: 'AWAITING_QC' },
    });
  });

  it('KCS - tab Gỗ: số đỏ = số lô tổ gỗ chờ chấm (12/12/2026)', async () => {
    prisma.productionBatch.count.mockResolvedValue(3);

    const result = await service.getWorkQueue({ roles: ['KCS_STAFF'], warehouseScope: null });

    expect(result.counts.kcsGo).toBe(3);
  });

  it('không phải KCS thì không có khoá kcsGo', async () => {
    const result = await service.getWorkQueue({ roles: ['SALES_STAFF'], warehouseScope: null });

    expect(result.counts).not.toHaveProperty('kcsGo');
    expect(prisma.productionBatch.count).not.toHaveBeenCalled();
  });

  it('KCS - dòng xám (lệnh dừng / chưa gắn SKU) không tính vào số đỏ (AC11)', async () => {
    listKcsPendingMock.mockResolvedValue([
      kcsItem({ kind: 'CUT', state: 'OPEN' }),
      kcsItem({ kind: 'CUT', state: 'AWAITING_QC', blockedReason: 'LENH_DUNG' }),
      kcsItem({ kind: 'STEP', state: 'OPEN', blockedReason: 'CHUA_GAN_SKU' }),
      kcsItem({ stage: 'HAN', kind: 'PIECE_BATCH', blockedReason: 'LENH_DUNG' }),
    ]);

    const result = await service.getWorkQueue({ roles: ['KCS_STAFF'], warehouseScope: null });

    expect(result.counts.kcsPhoi).toBe(1);
    expect(result.counts.kcsHan).toBe(0);
    expect(result.counts.kcsSon).toBe(0);
  });

  it('KCS chưa gắn xưởng: đếm đợt của mọi xưởng (AC12)', async () => {
    listKcsPendingMock.mockResolvedValue([
      kcsItem({ productionInvoiceId: 1n }),
      kcsItem({ productionInvoiceId: 2n }),
    ]);

    const result = await service.getWorkQueue({
      id: 'kcs-all',
      roles: ['KCS_STAFF'],
      warehouseScope: null,
    });

    expect(result.counts.kcsPhoi).toBe(2);
    expect(listKcsPendingMock).toHaveBeenCalledWith(prisma);
  });

  it('câu 10 (chốt 25/11/2026): KCS gắn xưởng Phước An chỉ đếm đợt xưởng mình', async () => {
    listKcsPendingMock.mockResolvedValue([
      kcsItem({ productionInvoiceId: 1n }),
      kcsItem({ productionInvoiceId: 2n }),
      kcsItem({ productionInvoiceId: 2n, stage: 'HAN' }),
    ]);
    // PI 1 ở Phước An (2), PI 2 ở Phú An (1).
    prisma.productionInvoiceItem.findMany.mockResolvedValue([
      { productionInvoiceId: 1n, workshopId: 2n },
      { productionInvoiceId: 2n, workshopId: 1n },
    ]);

    const result = await service.getWorkQueue({
      id: 'qlsx-pa',
      roles: ['KCS_STAFF'],
      warehouseScope: null,
    });

    expect(result.counts).toMatchObject({ kcsPhoi: 1, kcsHan: 0, kcsSon: 0 });
  });

  it('user không có vai KCS - không đọc kcs-pending', async () => {
    await service.getWorkQueue({ roles: ['SALES_STAFF'], warehouseScope: null });
    expect(listKcsPendingMock).not.toHaveBeenCalled();
  });

  it('Sales (SALES_STAFF) - uỷ quyền hẳn cho SalesOrdersService.countReadyToShip(), không tự lọc SalesOrderItem.status', async () => {
    salesOrdersService.countReadyToShip.mockResolvedValue(8);

    const result = await service.getWorkQueue({ roles: ['SALES_STAFF'], warehouseScope: null });

    expect(result.counts.salesReadyToShip).toBe(8);
    expect(salesOrdersService.countReadyToShip).toHaveBeenCalled();
  });

  it('user có nhiều role cùng lúc (vd account demo "sales": WAREHOUSE_STAFF + SALES_STAFF) - trả đủ mọi khoá liên quan', async () => {
    prisma.warehouseTransfer.count.mockResolvedValue(1);
    prisma.purchaseProposalItem.count.mockResolvedValue(2);
    salesOrdersService.countReadyToShip.mockResolvedValue(3);

    const result = await service.getWorkQueue({
      roles: ['WAREHOUSE_STAFF', 'SALES_STAFF'],
      warehouseScope: null,
    });

    expect(result.counts).toEqual({
      warehouseTransferPending: 1,
      warehousePurchaseReceiving: 2,
      salesReadyToShip: 3,
      materialsDueNow: 0,
    });
  });

  // ─── Phần A – Đợt 4 (YC6): badge Vật tư cần về ───
  describe('materialsDueNow', () => {
    it('người mua: tính theo vật tư mình (truyền id + role), khoá materialsDueNow', async () => {
      materialsDueService.countDueNow.mockResolvedValue(7);

      const result = await service.getWorkQueue({
        id: 'u-buyer',
        roles: ['PURCHASER'],
        warehouseScope: null,
      });

      expect(result.counts.materialsDueNow).toBe(7);
      expect(materialsDueService.countDueNow).toHaveBeenCalledWith({
        id: 'u-buyer',
        roles: ['PURCHASER'],
        warehouseScope: null,
      });
    });

    it('thủ kho: tính theo kho mình (truyền warehouseScope)', async () => {
      materialsDueService.countDueNow.mockResolvedValue(3);

      const result = await service.getWorkQueue({
        id: 'u-wh',
        roles: ['WAREHOUSE_STAFF'],
        warehouseScope: 'son',
      });

      expect(result.counts.materialsDueNow).toBe(3);
      expect(materialsDueService.countDueNow).toHaveBeenCalledWith(
        expect.objectContaining({ warehouseScope: 'son' }),
      );
    });

    it('KHSX / QLSX / Sếp: không có khoá materialsDueNow, không tính', async () => {
      const result = await service.getWorkQueue({
        id: 'u',
        roles: ['PRODUCTION_PLANNER', 'PRODUCTION_MANAGER', 'BOSS'],
        warehouseScope: null,
      });

      expect(result.counts).not.toHaveProperty('materialsDueNow');
      expect(materialsDueService.countDueNow).not.toHaveBeenCalled();
    });
  });

  // Phần A – Đợt 9 (YC2)
  describe('bossDeadlineChange', () => {
    it('Sếp: = số lô đổi mốc PENDING', async () => {
      prisma.deadlineChangeBatch.count.mockResolvedValue(3);
      const result = await service.getWorkQueue({ roles: ['BOSS'], warehouseScope: null });
      expect(result.counts.bossDeadlineChange).toBe(3);
      expect(prisma.deadlineChangeBatch.count).toHaveBeenCalledWith({
        where: { status: 'PENDING' },
      });
    });

    it('KHSX / QLSX: không có khoá bossDeadlineChange', async () => {
      const result = await service.getWorkQueue({
        roles: ['PRODUCTION_PLANNER', 'PRODUCTION_MANAGER'],
        warehouseScope: null,
      });
      expect(result.counts).not.toHaveProperty('bossDeadlineChange');
      expect(prisma.deadlineChangeBatch.count).not.toHaveBeenCalled();
    });
  });

  // Huỷ lệnh theo SKU (23/11/2026)
  describe('bossOrderCancel', () => {
    it('Sếp: = số đề nghị huỷ PENDING; vai khác không có khoá', async () => {
      prisma.productionOrderCancelRequest.count.mockResolvedValue(2);
      const boss = await service.getWorkQueue({ roles: ['BOSS'], warehouseScope: null });
      expect(boss.counts.bossOrderCancel).toBe(2);
      expect(prisma.productionOrderCancelRequest.count).toHaveBeenCalledWith({
        where: { status: 'PENDING' },
      });
      const khsx = await service.getWorkQueue({
        roles: ['PRODUCTION_PLANNER'],
        warehouseScope: null,
      });
      expect(khsx.counts).not.toHaveProperty('bossOrderCancel');
    });
  });

  // N1 (18/11/2026): số đỏ "Tổng hợp lệnh SX" đếm SKU đã đóng gói đủ mà chưa Kết thúc.
  describe('qlsxAwaitingFinish', () => {
    const item = (id: bigint, quantity: number) => ({ id, quantity });
    const packed = (id: bigint, sum: number | null) => ({
      productionInvoiceItemId: id,
      _sum: { boxesPacked: sum },
    });

    it('đếm SKU đủ (>=), bỏ SKU thiếu; quantity 0 và SKU FINISHED / đã huỷ bị loại ngay ở truy vấn', async () => {
      prisma.productionInvoiceItem.findMany.mockResolvedValue([
        item(1n, 10),
        item(2n, 10),
        item(3n, 5),
      ]);
      prisma.packagingRecord.groupBy.mockResolvedValue([
        packed(1n, 10), // đủ
        packed(2n, 9), // thiếu
        packed(3n, 5), // đủ
      ]);

      const result = await service.getWorkQueue({
        roles: ['PRODUCTION_MANAGER'],
        warehouseScope: null,
      });

      expect(result.counts.qlsxAwaitingFinish).toBe(2);
      const [args] = prisma.productionInvoiceItem.findMany.mock.calls[0] as [
        { where: Record<string, unknown> },
      ];
      const where = args.where;
      expect(where.quantity).toEqual({ gt: 0 });
      expect(where.productionOrder).toEqual({
        is: { floorStage: { not: 'FINISHED' }, status: { not: 'CANCELLED' } },
      });
      expect(where.productionInvoice).toEqual({ is: { status: { not: 'CANCELLED' } } });
      expect(where).not.toHaveProperty('OR');
    });

    it('không có SKU nào ứng viên -> 0, không gọi groupBy', async () => {
      const result = await service.getWorkQueue({
        roles: ['PRODUCTION_MANAGER'],
        warehouseScope: null,
      });

      expect(result.counts.qlsxAwaitingFinish).toBe(0);
      expect(prisma.packagingRecord.groupBy).not.toHaveBeenCalled();
    });

    it('QLSX gắn xưởng: chỉ đếm SKU xưởng mình + SKU chưa có xưởng', async () => {
      await service.getWorkQueue({
        id: 'qlsx-pa',
        roles: ['PRODUCTION_MANAGER'],
        warehouseScope: null,
      });

      const [args] = prisma.productionInvoiceItem.findMany.mock.calls[0] as [
        { where: Record<string, unknown> },
      ];
      const where = args.where;
      expect(where.OR).toEqual([{ workshopId: null }, { workshopId: 2n }]);
    });

    it('vai không phải QLSX: không có khoá', async () => {
      const result = await service.getWorkQueue({ roles: ['BOSS'], warehouseScope: null });

      expect(result.counts).not.toHaveProperty('qlsxAwaitingFinish');
      expect(prisma.productionInvoiceItem.findMany).not.toHaveBeenCalled();
    });
  });

  describe('warehouseToPaintPending', () => {
    it('thủ kho gắn kho Hàn của xưởng không có kho Sơn: = số lệnh còn mảnh chờ chuyển', async () => {
      paintReminder.countPendingOrders.mockResolvedValue(2);

      const result = await service.getWorkQueue({
        roles: ['WAREHOUSE_STAFF'],
        warehouseScope: 'han-pa',
      });

      expect(paintReminder.countPendingOrders).toHaveBeenCalledWith('han-pa');
      expect(result.counts.warehouseToPaintPending).toBe(2);
    });

    it('kho Hàn đó nhưng chưa có lệnh nào chờ: khoá = 0', async () => {
      paintReminder.isPaintLegWeldWarehouse.mockResolvedValue(true);

      const result = await service.getWorkQueue({
        roles: ['WAREHOUSE_STAFF'],
        warehouseScope: 'han-pa',
      });

      expect(result.counts.warehouseToPaintPending).toBe(0);
    });

    it('kho khác (kho Hàn Phú An, kho Sơn...): không có khoá', async () => {
      const result = await service.getWorkQueue({
        roles: ['WAREHOUSE_STAFF'],
        warehouseScope: 'phoi-son-han',
      });

      expect(result.counts).not.toHaveProperty('warehouseToPaintPending');
    });

    it('thủ kho tổng (không gắn kho): không có khoá, không tra', async () => {
      const result = await service.getWorkQueue({
        roles: ['WAREHOUSE_STAFF'],
        warehouseScope: null,
      });

      expect(result.counts).not.toHaveProperty('warehouseToPaintPending');
      expect(paintReminder.countPendingOrders).not.toHaveBeenCalled();
    });
  });

  describe('QLSX theo xưởng (2026-11-12)', () => {
    it('QLSX gắn xưởng: chỉ đếm lệnh chờ của xưởng mình + SKU chưa có xưởng', async () => {
      prisma.productionInvoiceItem.count.mockResolvedValue(2);
      cuttingProposalsService.countNeedsAction.mockResolvedValue(1);

      const result = await service.getWorkQueue({
        id: 'qlsx-pa',
        roles: ['PRODUCTION_MANAGER'],
        warehouseScope: null,
      });

      expect(result.counts.qlsxProductionQueue).toBe(2);
      expect(prisma.productionInvoiceItem.count).toHaveBeenCalledWith({
        where: {
          prodApprovalStatus: 'WAITING_QLSX',
          OR: [{ workshopId: null }, { workshopId: 2n }],
        },
      });
    });

    it('QLSX Phú An: không đếm lệnh Phước An (chỉ xem) - lọc theo xưởng của chính mình', async () => {
      await service.getWorkQueue({
        id: 'qlsx-phu',
        roles: ['PRODUCTION_MANAGER'],
        warehouseScope: null,
      });

      expect(prisma.productionInvoiceItem.count).toHaveBeenCalledWith({
        where: {
          prodApprovalStatus: 'WAITING_QLSX',
          OR: [{ workshopId: null }, { workshopId: 1n }],
        },
      });
    });

    it('QLSX chưa gắn xưởng: đếm như cũ, không lọc', async () => {
      await service.getWorkQueue({
        id: 'qlsx-chua-gan',
        roles: ['PRODUCTION_MANAGER'],
        warehouseScope: null,
      });

      expect(prisma.productionInvoiceItem.count).toHaveBeenCalledWith({
        where: { prodApprovalStatus: 'WAITING_QLSX' },
      });
    });

    it('Sếp / KHSX không bị lọc theo xưởng (số đỏ của Sếp vẫn đếm mọi lệnh)', async () => {
      await service.getWorkQueue({ id: 'qlsx-pa', roles: ['BOSS'], warehouseScope: null });

      expect(prisma.productionInvoiceItem.count).toHaveBeenCalledWith({
        where: { prodApprovalStatus: 'WAITING_BOSS' },
      });
    });
  });
});
