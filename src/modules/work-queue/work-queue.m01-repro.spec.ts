import { PrismaServiceType } from '../../prisma/prisma.service';
import { WorkshopScopeService } from '../../common/workshop-scope/workshop-scope.service';
import { WorkQueueService } from './work-queue.service';

jest.mock('../floor/kcs-pending.util', () => ({
  ...jest.requireActual<Record<string, unknown>>('../floor/kcs-pending.util'),
  listKcsPendingItems: jest.fn().mockResolvedValue([]),
}));

// M01: số đỏ "Lệnh sản xuất mới" của KHSX chỉ đếm dòng REJECTED còn nằm trong lệnh (productionInvoiceId != null).
describe('WorkQueueService - khsxProductionRejected chỉ đếm dòng còn trong lệnh (M01)', () => {
  it('M01: count dùng where REJECTED + productionInvoiceId { not: null }', async () => {
    const zero = () => ({ count: jest.fn().mockResolvedValue(0) });
    const prisma = {
      planForm: zero(),
      productionInvoiceItem: {
        count: jest.fn().mockResolvedValue(0),
        findMany: jest.fn().mockResolvedValue([]),
      },
      packagingRecord: { groupBy: jest.fn().mockResolvedValue([]) },
      planFormManhReview: zero(),
      planFormDetailReview: zero(),
      purchaseProposalItem: zero(),
      purchaseProposal: zero(),
      warehouseTransfer: zero(),
      cancelledGoodsTransfer: zero(),
      steelIssue: zero(),
      materialYieldIssue: zero(),
      materialYieldRecipeIssue: zero(),
      cutBundle: zero(),
      stepBundle: zero(),
      pieceStepBundle: zero(),
      materialYieldStepBundle: zero(),
      productionBatch: zero(),
      deadlineChangeBatch: zero(),
      productionOrderCancelRequest: zero(),
    };
    const service = new WorkQueueService(
      prisma as unknown as PrismaServiceType,
      { countNeedsAction: jest.fn().mockResolvedValue(0) } as never,
      { countReadyToShip: jest.fn().mockResolvedValue(0) } as never,
      { countDueNow: jest.fn().mockResolvedValue(0) } as never,
      new WorkshopScopeService({ user: { findUnique: jest.fn() } } as never),
      {
        countPendingOrders: jest.fn().mockResolvedValue(0),
        isPaintLegWeldWarehouse: jest.fn().mockResolvedValue(false),
      } as never,
    );

    await service.getWorkQueue({ roles: ['PRODUCTION_PLANNER'], warehouseScope: null });

    expect(prisma.productionInvoiceItem.count).toHaveBeenCalledWith({
      where: { prodApprovalStatus: 'REJECTED', productionInvoiceId: { not: null } },
    });
  });
});
