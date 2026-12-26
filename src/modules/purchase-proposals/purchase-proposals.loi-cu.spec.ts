import { ClsService } from 'nestjs-cls';
import { Prisma, PurchaseProposalStatus } from '../../generated/prisma/client';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PURCHASE_TX_OPTIONS } from '../production-invoices/purchase-tx-options';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { CloudinaryService } from '../uploads/cloudinary.service';
import { PurchaseProposalsService } from './purchase-proposals.service';

/** Các lỗi cũ (26/12/2026): H6, D10, E10, E17, S6 (thay file phiếu ký). */
const dec = (n: number) => new Prisma.Decimal(n);

type PreparedArg = Parameters<PurchaseProposalsService['applyBossApproveTx']>[1];
type ReceiptInput = Parameters<PurchaseProposalsService['applyItemReceipt']>[1];
type SavedArg = Parameters<PurchaseProposalsService['afterItemReceipt']>[2];

describe('PurchaseProposalsService - các lỗi cũ (26/12)', () => {
  /** Dòng còn chờ duyệt đọc trong lượt tin / lượt kiểm số 0. */
  let pending: { material: { buyerId: string | null } }[];
  let signing: { buyQty: Prisma.Decimal; orderQty: Prisma.Decimal | null; code: string }[];
  let prisma: {
    purchaseProposal: { findUnique: jest.Mock; update: jest.Mock };
    purchaseProposalItem: {
      findMany: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
      count: jest.Mock;
    };
    purchaseReceiptLog: { create: jest.Mock; findMany: jest.Mock };
    auditLog: { create: jest.Mock };
    $queryRaw: jest.Mock;
    $executeRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let reservations: { creditPool: jest.Mock; releaseIfProductionInvoiceFinished: jest.Mock };
  let notifications: {
    emit: jest.Mock;
    resolve: jest.Mock;
    resolveByDedupeKey: jest.Mock;
    updateOpenContent: jest.Mock;
    resolveByDedupeKeyExcept: jest.Mock;
    reopenByDedupeKey: jest.Mock;
  };
  let service: PurchaseProposalsService;

  const line = (over: Record<string, unknown> = {}) => ({
    proposal: { id: 300n, productionInvoiceId: 50n },
    item: {
      id: 400n,
      materialId: 30n,
      buyQty: dec(100),
      orderQty: null,
      spec: null,
      stockLengthMm: null,
      sharedPool: false,
      material: { code: 'VT-01', name: 'Vật tư', unit: 'Kg' },
      ...over,
    },
    warehouseId: 800n,
    warehouseCode: 'kho-a',
    lenhCode: 'MY-1',
  });

  const receive = (over: Record<string, unknown> = {}) =>
    service.applyItemReceipt(
      prisma as unknown as PrismaTx,
      {
        line: line(over),
        qty: 100,
        unitRateQty: 100,
        supplierUnitShare: 100,
        receiptId: 1n,
        supplierWarehouseId: 700n,
        userId: 'u1',
        idempotencyKey: 'k1',
      } as unknown as ReceiptInput,
    );

  beforeEach(() => {
    pending = [];
    signing = [];
    prisma = {
      purchaseProposal: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 300n, productionInvoice: { code: 'PI-2026-014' } }),
        update: jest.fn(),
      },
      purchaseProposalItem: {
        findMany: jest
          .fn()
          .mockImplementation((args: { select?: { buyQty?: boolean; material?: unknown } }) => {
            if (args.select?.buyQty) {
              return Promise.resolve(
                signing.map(({ code, ...r }) => ({ ...r, material: { code } })),
              );
            }
            if (args.select?.material) return Promise.resolve(pending);
            return Promise.resolve([{ status: PurchaseProposalStatus.PURCHASING }]);
          }),
        update: jest.fn().mockResolvedValue({ status: PurchaseProposalStatus.PURCHASED }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        count: jest.fn().mockImplementation(() => Promise.resolve(pending.length)),
      },
      purchaseReceiptLog: { create: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      auditLog: { create: jest.fn() },
      $queryRaw: jest.fn().mockResolvedValue([
        {
          receivedQty: dec(0),
          receivedQtyPurchaseUnit: null,
          status: PurchaseProposalStatus.PURCHASING,
        },
      ]),
      $executeRaw: jest.fn().mockResolvedValue(0),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
    };
    reservations = { creditPool: jest.fn(), releaseIfProductionInvoiceFinished: jest.fn() };
    notifications = {
      emit: jest.fn(),
      resolve: jest.fn(),
      resolveByDedupeKey: jest.fn(),
      updateOpenContent: jest.fn().mockResolvedValue(true),
      resolveByDedupeKeyExcept: jest.fn(),
      reopenByDedupeKey: jest.fn(),
    };
    service = new PurchaseProposalsService(
      prisma as unknown as PrismaServiceType,
      { postEntry: jest.fn() } as unknown as StockLedgerService,
      reservations as unknown as StockReservationsService,
      {
        isActive: () => false,
        get: jest.fn(),
        getId: jest.fn(),
      } as unknown as ClsService<AppClsStore>,
      { deleteByUrl: jest.fn() } as unknown as CloudinaryService,
      notifications as unknown as NotificationsService,
      {
        publishEntityChanged: jest.fn(),
        publishNotificationCreated: jest.fn(),
      } as unknown as RealtimeService,
    );
    jest.spyOn(service, 'findOne').mockResolvedValue({ piCode: 'PI-2026-014' } as never);
  });

  // Điều kiện "lệnh đã xong" kiểm ở stock-reservations.service.spec.ts (creditPool / releaseIfProductionInvoiceFinished).
  describe('H6 - hàng về: giữ cho lệnh và kiểm lại sau commit', () => {
    const after = (over: Record<string, unknown> = {}) =>
      service.afterItemReceipt(
        line(over) as never,
        100,
        { status: PurchaseProposalStatus.PURCHASING } as unknown as SavedArg,
        'u1',
      );

    it('dòng mua của lệnh: giữ cho lệnh, sau commit kiểm lại lệnh đã Kết thúc chưa', async () => {
      await receive();
      expect(reservations.creditPool).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ productionInvoiceId: 50n, qty: 100 }),
      );
      await after();
      expect(reservations.releaseIfProductionInvoiceFinished).toHaveBeenCalledWith(50n);
    });

    it('dòng mua gộp tồn chung: không giữ cho lệnh nào nên không có gì để nhả', async () => {
      await receive({ sharedPool: true });
      expect(prisma.purchaseReceiptLog.create).toHaveBeenCalled();
      expect(reservations.creditPool).not.toHaveBeenCalled();
      await after({ sharedPool: true });
      expect(reservations.releaseIfProductionInvoiceFinished).not.toHaveBeenCalled();
    });
  });

  describe('D10 - không ký dòng số mua 0', () => {
    const prepared = {
      proposal: { id: 300n },
      items: [{ id: 400n }],
    } as unknown as PreparedArg;
    const sign = () =>
      service.applyBossApproveTx(prisma as unknown as PrismaTx, prepared, 'u1', 'file', 9n);

    it('cần mua 0, không có số mua: từ chối, nêu mã vật tư, không ghi', async () => {
      signing = [{ buyQty: dec(0), orderQty: null, code: 'VT-00' }];
      await expect(sign()).rejects.toThrow(/VT-00.*Gỡ khỏi đơn/);
      // B4: nút gỡ không nằm "đầu dòng" ở mọi màn.
      await expect(sign()).rejects.toThrow(/bấm Gỡ khỏi đơn \(dấu X\) ở dòng đó rồi duyệt lại/);
      expect(prisma.purchaseProposalItem.updateMany).not.toHaveBeenCalled();
    });

    it('cần mua 0 nhưng người mua đặt 40: vẫn ký được', async () => {
      signing = [{ buyQty: dec(0), orderQty: dec(40), code: 'VT-00' }];
      await expect(sign()).resolves.toBeUndefined();
      expect(prisma.purchaseProposalItem.updateMany).toHaveBeenCalled();
    });
  });

  describe('E10 - tin "n vật tư cần mua" theo số còn chờ', () => {
    const approved = {
      proposal: { id: 300n, productionInvoiceId: 50n },
      items: [
        {
          id: 400n,
          materialId: 30n,
          sharedPool: true,
          buyQty: dec(5),
          orderQty: null,
          status: PurchaseProposalStatus.NEW,
          receiveWarehouseCode: null,
          material: { code: 'VT-01', warehouse: null },
        },
      ],
    } as unknown as PreparedArg;
    const key = 'PURCHASE_PROPOSAL_CREATED:300';

    it('còn dòng của người khác: sửa số trong tin (không emit lại), đóng phần người đã xong', async () => {
      pending = [{ material: { buyerId: 'buyer-b' } }];
      await service.finishBossApprove(approved, 'buyer-a', 'file');
      expect(notifications.updateOpenContent).toHaveBeenCalledWith(
        'PURCHASE_PROPOSAL_CREATED',
        key,
        { piCode: 'PI-2026-014', count: 1, buyerIds: ['buyer-b'] },
      );
      expect(notifications.resolveByDedupeKeyExcept).toHaveBeenCalledWith(
        'PURCHASE_PROPOSAL_CREATED',
        key,
        ['buyer-b'],
      );
      expect(notifications.emit).not.toHaveBeenCalledWith(
        'PURCHASE_PROPOSAL_CREATED',
        expect.anything(),
      );
    });

    it('còn vật tư chưa gán người mua: sửa số, không đóng tin của ai', async () => {
      pending = [{ material: { buyerId: null } }, { material: { buyerId: 'buyer-b' } }];
      await service.finishBossApprove(approved, 'buyer-a', 'file');
      expect(notifications.updateOpenContent).toHaveBeenCalledWith(
        'PURCHASE_PROPOSAL_CREATED',
        key,
        { piCode: 'PI-2026-014', count: 2 },
      );
      expect(notifications.resolveByDedupeKeyExcept).not.toHaveBeenCalled();
    });

    it('đóng dòng hết nhu cầu mà còn dòng chờ: cũng sửa số trong tin', async () => {
      pending = [{ material: { buyerId: 'buyer-b' } }];
      await service.afterUnneededLinesClosed([300n], 'u1');
      expect(notifications.updateOpenContent).toHaveBeenCalledWith(
        'PURCHASE_PROPOSAL_CREATED',
        key,
        expect.objectContaining({ count: 1 }),
      );
    });
  });

  it('E17 - tin "đã đủ hàng" gộp theo đề xuất (dedupeKey)', async () => {
    prisma.purchaseProposal.findUnique.mockResolvedValue({
      status: PurchaseProposalStatus.PURCHASED,
      productionInvoiceId: null,
      items: [],
      _count: { items: 2 },
    });
    Object.assign(prisma.purchaseProposalItem, {
      aggregate: jest.fn().mockResolvedValue({ _sum: { receivedQty: dec(5) } }),
    });
    await service.notifyIfFullyPurchased(300n, 'u1');
    expect(notifications.emit).toHaveBeenCalledWith(
      'PURCHASE_PROPOSAL_PURCHASED',
      expect.objectContaining({ dedupeKey: 'PURCHASE_PROPOSAL_PURCHASED:300' }),
    );
  });

  it('S6 - thay file phiếu ký chờ khoá như các thao tác mua hàng khác', async () => {
    jest.spyOn(service as never, 'findDetailOrThrow').mockResolvedValue({
      id: 300n,
      items: [{ id: 400n, approvedById: 'u1', approvalFileUrl: null, supplierOrderId: null }],
    } as never);
    jest.spyOn(service as never, 'toItemResponseDto').mockReturnValue({} as never);
    jest.spyOn(service as never, 'countableList').mockResolvedValue([] as never);
    await service.updateApprovalFile('300', '400', { approvalFileUrl: 'moi' }, 'u1', []);
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), PURCHASE_TX_OPTIONS);
  });
});
