/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return -- mock prisma dạng jest.fn, gọi hàm private */
import { OrderCancellationService, orderCancelPiLockKey } from './order-cancellation.service';
import { buildCutImpactRows } from './order-cancellation.util';
import { PURCHASE_TX_OPTIONS } from '../purchase-tx-options';

/**
 * 2 lỗi Cao của huỷ lệnh đợt 1 (review IT 23/11, còn ở main 02016a3):
 *  1. Sếp duyệt huỷ 2 SKU của cùng lệnh gộp gần như cùng lúc -> lệnh thành DONE thay vì CANCELLED.
 *  2. SKU còn lại đã Kết thúc mà vẫn tính lại phương án / dòng mua sau khi đã nhả giữ chỗ.
 */
describe('OrderCancellationService - 2 lỗi Cao đợt 1', () => {
  const PHU_AN = 1n;
  const PHUOC_AN = 2n;
  /** Chỉ Phú An nhập bảng cắt từ tool, xưởng khác ERP tự tính. */
  const PHU_AN_IMPORTS = { cutPlanSourceByWorkshop: { PHU_AN: 'IMPORT' } };

  function make(overrides: Record<string, any> = {}) {
    const prisma: any = {
      productionInvoice: {
        findUnique: jest.fn().mockResolvedValue({ status: 'PRODUCING', isMerged: true }),
      },
      productionOrder: { count: jest.fn().mockResolvedValue(1) },
      purchaseProposalItem: { count: jest.fn().mockResolvedValue(0) },
      purchaseProposal: { findMany: jest.fn().mockResolvedValue([]) },
      cuttingProposal: {
        count: jest.fn().mockResolvedValue(1),
        findFirst: jest.fn().mockResolvedValue({ requestedAt: new Date('2026-12-01') }),
      },
      systemConfig: { findUnique: jest.fn().mockResolvedValue(null) },
      workshop: {
        findUnique: jest.fn(({ where }: { where: { id: bigint } }) =>
          Promise.resolve({ code: where.id === PHU_AN ? 'PHU_AN' : 'PHUOC_AN' }),
        ),
      },
      productionInvoiceItem: {
        findFirst: jest.fn().mockResolvedValue({ workshopId: PHU_AN }),
        findMany: jest
          .fn()
          .mockResolvedValue([
            { mfgProduct: { factoryCode: 'MA-A' } },
            { mfgProduct: { factoryCode: 'MA-B' } },
          ]),
      },
      steelIssue: { count: jest.fn().mockResolvedValue(0) },
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn({})),
      ...overrides,
    };
    const cuttingProposals: any = {
      releaseForInvoice: jest.fn().mockResolvedValue(undefined),
      invoiceNeedsCutSteel: jest.fn().mockResolvedValue(true),
      requestForInvoice: jest.fn().mockResolvedValue({ id: '900' }),
      approveCancellationReplan: jest.fn().mockResolvedValue({ approved: true }),
    };
    const productionOrders: any = {
      releaseReservationsIfPiFinished: jest.fn().mockResolvedValue(undefined),
    };
    const productionInvoices: any = {
      computeNonSteelPurchaseProposals: jest.fn().mockResolvedValue(undefined),
      lowerPurchasesAfterCancel: jest.fn().mockResolvedValue([]),
    };
    const segmentProduction: any = { recomputeAfterQc: jest.fn().mockResolvedValue(undefined) };
    const notifications: any = {
      emit: jest.fn(),
      resolve: jest.fn().mockResolvedValue(undefined),
    };
    const cutReimport: any = {
      mark: jest.fn().mockResolvedValue(undefined),
      clear: jest.fn().mockResolvedValue(undefined),
      closeNotice: jest.fn().mockResolvedValue(undefined),
    };
    const svc = new OrderCancellationService(
      prisma,
      {} as never,
      notifications as never,
      { publishEntityChanged: jest.fn() } as never,
      cuttingProposals,
      productionOrders,
      productionInvoices,
      segmentProduction,
      {} as never,
      undefined,
      undefined,
      cutReimport,
    );
    return {
      svc: svc as any,
      cutReimport,
      prisma,
      cuttingProposals,
      productionOrders,
      productionInvoices,
      notifications,
    };
  }
  const outcome = (over: Record<string, unknown> = {}) => ({
    orderId: 70n,
    itemId: 130n,
    productionInvoiceId: 89n,
    invoiceCancelled: false,
    steelIssued: false,
    signedLineCount: 0,
    replanNote: undefined as string | undefined,
    closedDeadlineBatchIds: [] as bigint[],
    ...over,
  });

  it('lỗi 1: duyệt huỷ khoá theo LỆNH (PI) trước rồi mới khoá dòng lệnh SX', async () => {
    const { svc } = make();
    const calls: string[] = [];
    const tx: any = {
      productionOrder: {
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValueOnce({ productionInvoiceItem: { productionInvoiceId: 89n } })
          // dừng sớm sau khi đã khoá (lệnh đã huỷ) - chỉ cần thứ tự khoá
          .mockResolvedValueOnce({
            status: 'CANCELLED',
            floorStage: 'FINISHED',
            productionInvoiceItem: {},
          }),
      },
      $executeRaw: jest.fn((strings: TemplateStringsArray, ...vals: unknown[]) => {
        const kind = strings.join('?').includes('production_invoices') ? 'pi-row' : 'advisory';
        calls.push(`${kind}:${String(vals[0])}`);
        return Promise.resolve(1);
      }),
      $queryRaw: jest.fn((strings: TemplateStringsArray) => {
        calls.push(strings.join('?').includes('production_orders') ? 'order-row' : 'other');
        return Promise.resolve([]);
      }),
    };
    await expect(svc.approveInTx(tx, { id: 'u1' }, 5n, 70n, undefined)).rejects.toThrow(
      'Lệnh này đã huỷ',
    );
    // 26/12/2026: khoá dòng lệnh TRƯỚC dòng lệnh SX - xếp hàng với lưu / duyệt bảng cắt, cùng thứ tự với xuất sắt.
    expect(calls).toEqual([`advisory:${orderCancelPiLockKey(89n)}`, 'pi-row:89', 'order-row']);
  });

  it('lỗi 1: lượt khác vừa huỷ hẳn cả lệnh -> đi nhánh "cả lệnh huỷ" (gỡ phương án chưa duyệt, đóng dòng mua), không tính lại', async () => {
    const { svc, prisma, cuttingProposals, productionInvoices } = make();
    prisma.productionInvoice.findUnique.mockResolvedValue({ status: 'CANCELLED', isMerged: true });
    svc.closePurchaseLinesOfCancelledInvoice = jest.fn().mockResolvedValue(2);
    const o = outcome();
    await svc.afterApproved(o, 'u1');
    expect(o.invoiceCancelled).toBe(true);
    expect(cuttingProposals.releaseForInvoice).toHaveBeenCalled();
    expect(svc.closePurchaseLinesOfCancelledInvoice).toHaveBeenCalledWith(89n);
    expect(o.signedLineCount).toBe(2);
    expect(o.replanNote).toMatch(/cả lệnh đã huỷ/);
    expect(cuttingProposals.requestForInvoice).not.toHaveBeenCalled();
    expect(productionInvoices.computeNonSteelPurchaseProposals).not.toHaveBeenCalled();
  });

  describe('lỗi C - dòng mua tồn chung khi huỷ cả lệnh', () => {
    const item = (over: Record<string, unknown>) => ({
      id: 1n,
      proposalId: 10n,
      status: 'NEW',
      buyQty: { toNumber: () => 36 },
      orderQty: null,
      receivedQty: { toNumber: () => 0 },
      supplierOrderId: null,
      sharedPool: false,
      ...over,
    });

    it('closePurchaseLinesOfCancelledInvoice: KHÔNG đóng / hạ dòng sharedPool (chưa ký lẫn đã ký); dòng thường vẫn đóng', async () => {
      const { svc, prisma } = make();
      const update = jest.fn();
      const findMany = jest
        .fn()
        .mockResolvedValue([
          item({ id: 1n, sharedPool: true }),
          item({ id: 2n, sharedPool: true, status: 'PURCHASING' }),
          item({ id: 3n }),
        ]);
      prisma.$transaction = jest.fn((fn: (tx: unknown) => unknown) =>
        fn({
          $executeRaw: jest.fn(),
          purchaseProposalItem: { findMany, update },
          purchaseProposal: { findMany: jest.fn().mockResolvedValue([]), update: jest.fn() },
        }),
      );
      await svc.closePurchaseLinesOfCancelledInvoice(89n);
      expect(
        (findMany.mock.calls[0] as [{ select: Record<string, boolean> }])[0].select,
      ).toMatchObject({
        sharedPool: true,
      });
      expect(update).toHaveBeenCalledTimes(1);
      expect(update.mock.calls[0][0].where).toEqual({ id: 3n });
    });

    it('khoá đợt mua của lệnh, rồi từng đề xuất theo id tăng, xong mới đọc dòng', async () => {
      const { svc, prisma } = make();
      const steps: string[] = [];
      prisma.$transaction = jest.fn((fn: (tx: unknown) => unknown) =>
        fn({
          $executeRaw: jest.fn((_s: TemplateStringsArray, key: string) => {
            steps.push(key);
            return Promise.resolve(1);
          }),
          purchaseProposal: {
            findMany: jest.fn().mockResolvedValue([{ id: 9n }, { id: 10n }]),
            update: jest.fn(),
          },
          purchaseProposalItem: {
            findMany: jest.fn(() => {
              steps.push('đọc dòng');
              return Promise.resolve([]);
            }),
          },
        }),
      );
      await svc.closePurchaseLinesOfCancelledInvoice(89n);
      expect(steps).toEqual([
        'purchase-proposal-merge:89',
        'purchase-proposal-mutate:9',
        'purchase-proposal-mutate:10',
        'đọc dòng',
      ]);
      // Phải chờ khoá của lượt duyệt đơn / tính lại nên 5 giây mặc định không đủ.
      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), PURCHASE_TX_OPTIONS);
    });

    it('huỷ cả lệnh -> chạy lại mua gộp tồn chung cho xưởng sau khi đóng dòng mua', async () => {
      const { svc, prisma } = make();
      prisma.productionInvoice.findUnique.mockResolvedValue({
        status: 'CANCELLED',
        isMerged: true,
      });
      svc.closePurchaseLinesOfCancelledInvoice = jest.fn().mockResolvedValue(0);
      const recompute = jest.fn().mockResolvedValue(undefined);
      svc.sharedPoolPurchase = { recomputeSharedPoolForCancelledInvoice: recompute };
      await svc.afterApproved(outcome(), 'u1');
      expect(recompute).toHaveBeenCalledWith(89n);
    });

    it('lượt chạy lại lỗi -> không làm hỏng huỷ lệnh, báo Admin bằng NON_STEEL_PURCHASE_FAILED, câu lỗi hệ thống không lộ tiếng Anh', async () => {
      const { svc, prisma, notifications } = make();
      prisma.productionInvoice.findUnique.mockResolvedValue({
        status: 'CANCELLED',
        isMerged: true,
        code: 'PI-9',
      });
      svc.sharedPoolPurchase = {
        recomputeSharedPoolForCancelledInvoice: jest
          .fn()
          .mockRejectedValue(new Error('Invalid prisma invocation')),
      };
      await expect(svc.recomputeSharedPoolAfterCancel(89n)).resolves.toBeUndefined();
      expect(notifications.emit).toHaveBeenCalledWith(
        'NON_STEEL_PURCHASE_FAILED',
        expect.objectContaining({
          dedupeKey: 'NON_STEEL_PURCHASE_FAILED:shared-pool',
          params: expect.objectContaining({
            piCode: 'PI-9',
            sharedPoolOnly: true,
            errorMessage: 'mua gộp tồn chung chốt/pat: lỗi hệ thống - xem log',
          }),
        }),
      );
    });
  });

  it('huỷ cả lệnh -> đóng 4 loại thông báo cần xử lý của lệnh (04/12/2026)', async () => {
    const { svc, prisma, notifications } = make();
    prisma.productionInvoice.findUnique.mockResolvedValue({ status: 'CANCELLED', isMerged: true });
    svc.closePurchaseLinesOfCancelledInvoice = jest.fn().mockResolvedValue(0);
    await svc.afterApproved(outcome(), 'u1');
    expect(notifications.resolve).toHaveBeenCalledWith({
      entityType: 'PURCHASE_PROPOSAL',
      entityId: '89',
      types: ['PURCHASE_DEMAND_DROPPED', 'PURCHASE_ORDER_QTY_RESET'],
    });
    expect(notifications.resolve).toHaveBeenCalledWith({
      entityType: 'PRODUCTION_INVOICE',
      entityId: '89',
      types: [
        'PURCHASE_RECEIVE_WAREHOUSE_CHANGED',
        'PO_CANCEL_REPLAN_KEPT',
        'CUTTING_SOLVE_INTERRUPTED',
        'PRESOLVED_CUTTING_APPROVE_FAILED',
      ],
    });
  });

  // E09 (05/12/2026): tin "n vật tư cần mua" / "sắp về" / "đã duyệt" gắn id ĐỀ XUẤT mua (không phải id lệnh) - lệnh huỷ phải đóng.
  it('E09: huỷ cả lệnh -> đóng PURCHASE_PROPOSAL_CREATED / READY_TO_RECEIVE / APPROVED theo id từng đề xuất mua của lệnh', async () => {
    const { svc, prisma, notifications } = make();
    prisma.productionInvoice.findUnique.mockResolvedValue({ status: 'CANCELLED', isMerged: true });
    prisma.purchaseProposal.findMany.mockResolvedValue([{ id: 501n }, { id: 502n }]);
    svc.closePurchaseLinesOfCancelledInvoice = jest.fn().mockResolvedValue(0);

    await svc.afterApproved(outcome(), 'u1');

    expect(prisma.purchaseProposal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { productionInvoiceId: 89n } }),
    );
    for (const id of ['501', '502']) {
      expect(notifications.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          entityType: 'PURCHASE_PROPOSAL',
          entityId: id,
          types: expect.arrayContaining(['PURCHASE_PROPOSAL_CREATED']),
        }),
      );
    }
  });

  it('huỷ cả lệnh: đóng thông báo lỗi không làm hỏng việc chính', async () => {
    const { svc, prisma, notifications } = make();
    prisma.productionInvoice.findUnique.mockResolvedValue({ status: 'CANCELLED', isMerged: true });
    svc.closePurchaseLinesOfCancelledInvoice = jest.fn().mockResolvedValue(3);
    notifications.resolve.mockRejectedValue(new Error('db'));
    const o = outcome();
    await expect(svc.afterApproved(o, 'u1')).resolves.toBeUndefined();
    expect(o.signedLineCount).toBe(3);
  });

  it('lỗi 2: mọi SKU còn lại đã Kết thúc -> nhả giữ chỗ, không tính lại phương án, dòng mua chỉ hạ phần SKU huỷ', async () => {
    const { svc, prisma, cuttingProposals, productionOrders, productionInvoices } = make();
    prisma.productionOrder.count.mockResolvedValue(0);
    const o = outcome();
    await svc.afterApproved(o, 'u1');
    expect(productionOrders.releaseReservationsIfPiFinished).toHaveBeenCalledWith(130n);
    expect(cuttingProposals.requestForInvoice).not.toHaveBeenCalled();
    expect(productionInvoices.computeNonSteelPurchaseProposals).not.toHaveBeenCalled();
    expect(productionInvoices.lowerPurchasesAfterCancel).toHaveBeenCalledWith(89n, 'huỷ lệnh 70');
    // Đếm dòng đã ký còn chờ NCC SAU khi hạ.
    expect(productionInvoices.lowerPurchasesAfterCancel.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.purchaseProposalItem.count.mock.invocationCallOrder[0],
    );
    expect(o.replanNote).toMatch(/đã Kết thúc.*chỉ hạ phần của SKU huỷ/);
    // đếm SKU chưa Kết thúc: bỏ lệnh đã huỷ và lệnh FINISHED
    expect(prisma.productionOrder.count).toHaveBeenCalledWith({
      where: {
        productionInvoiceItem: { productionInvoiceId: 89n },
        status: { not: 'CANCELLED' },
        floorStage: { not: 'FINISHED' },
      },
    });
  });

  it('mọi SKU còn lại đã Kết thúc, bước hạ dòng mua lỗi -> ghi chú không nói là đã hạ', async () => {
    for (const lower of [
      jest.fn().mockResolvedValue(['vật tư tiêu hao']),
      jest.fn().mockRejectedValue(new Error('db')),
    ]) {
      const { svc, prisma, productionInvoices } = make();
      prisma.productionOrder.count.mockResolvedValue(0);
      productionInvoices.lowerPurchasesAfterCancel = lower;
      const o = outcome();
      await svc.afterApproved(o, 'u1');
      expect(o.replanNote).toMatch(/chưa hạ xong dòng mua/);
      expect(o.replanNote).not.toMatch(/chỉ hạ phần/);
    }
  });

  it('còn SKU chạy, đã xuất sắt -> giữ phương án, vẫn tính lại dòng mua ngoài sắt', async () => {
    const { svc, cuttingProposals, productionInvoices } = make();
    const o = outcome({ steelIssued: true });
    await svc.afterApproved(o, 'u1');
    expect(cuttingProposals.requestForInvoice).not.toHaveBeenCalled();
    expect(productionInvoices.computeNonSteelPurchaseProposals).toHaveBeenCalledWith(
      89n,
      'huỷ lệnh 70',
      {
        lowerSignedOnDrop: true,
        dropUnneeded: true,
      },
    );
  });

  it('lỗi 1: lệnh bị huỷ hẳn ngay trước bước tính lại dòng mua -> bỏ bước đó', async () => {
    const { svc, prisma, productionInvoices } = make();
    prisma.productionInvoice.findUnique
      .mockResolvedValueOnce({ status: 'PRODUCING', isMerged: true }) // đầu afterApproved
      .mockResolvedValueOnce({ status: 'CANCELLED', isMerged: true }); // ngay trước khi tính mua
    await svc.afterApproved(outcome({ steelIssued: true }), 'u1');
    expect(productionInvoices.computeNonSteelPurchaseProposals).not.toHaveBeenCalled();
  });

  it('lỗi 1: phương án tính lại xong mà lệnh đã huỷ hẳn -> không duyệt thay, không tính mua', async () => {
    const { svc, prisma, cuttingProposals, productionInvoices } = make();
    let onComplete: (() => Promise<void>) | undefined;
    cuttingProposals.requestForInvoice.mockImplementation((_pi: bigint, opts: any) => {
      onComplete = opts.onComplete;
      return Promise.resolve({ id: '900' });
    });
    await svc.afterApproved(outcome(), 'u1');
    expect(cuttingProposals.requestForInvoice).toHaveBeenCalled();
    prisma.productionInvoice.findUnique.mockResolvedValue({ status: 'CANCELLED', isMerged: true });
    await onComplete!();
    expect(cuttingProposals.approveCancellationReplan).not.toHaveBeenCalled();
    expect(productionInvoices.computeNonSteelPurchaseProposals).not.toHaveBeenCalled();
  });

  describe('Phú An nhập bảng cắt từ tool, Phước An ERP tự tính', () => {
    const importMode = (workshopId = PHU_AN) => {
      const made = make();
      made.prisma.systemConfig.findUnique.mockResolvedValue(PHU_AN_IMPORTS);
      made.prisma.productionInvoiceItem.findFirst.mockResolvedValue({ workshopId });
      return made;
    };

    it('huỷ SKU lệnh Phước An: ERP tính lại, không đánh dấu', async () => {
      const { svc, cutReimport, cuttingProposals } = importMode(PHUOC_AN);
      const done = outcome();
      await svc.afterApproved(done, 'u1');
      expect(cuttingProposals.requestForInvoice).toHaveBeenCalledWith(89n, expect.anything());
      expect(cutReimport.mark).not.toHaveBeenCalled();
      expect(done.replanNote).toContain('Đang tính lại phương án cắt');
    });

    it('huỷ SKU lệnh Phú An: không tính lại, đánh dấu nêu các mã huỷ, mua ngoài sắt hạ ngay', async () => {
      const { svc, cutReimport, cuttingProposals, productionInvoices } = importMode();
      const done = outcome();
      await svc.afterApproved(done, 'u1');
      expect(cuttingProposals.requestForInvoice).not.toHaveBeenCalled();
      expect(cutReimport.mark).toHaveBeenCalledWith(89n, 'Vừa huỷ mã hàng MA-A, MA-B');
      expect(productionInvoices.computeNonSteelPurchaseProposals).toHaveBeenCalledWith(
        89n,
        'huỷ lệnh 70',
        { lowerSignedOnDrop: true, dropUnneeded: true },
      );
      expect(done.replanNote).toContain('Nhập bảng cắt');
    });

    it('đánh dấu lỗi: vẫn tính mua ngoài sắt, ghi chú nói chưa đánh dấu được', async () => {
      const { svc, cutReimport, productionInvoices } = importMode();
      cutReimport.mark.mockRejectedValue(new Error('x'));
      const done = outcome();
      await svc.afterApproved(done, 'u1');
      expect(productionInvoices.computeNonSteelPurchaseProposals).toHaveBeenCalled();
      expect(done.replanNote).toContain('chưa đánh dấu được');
    });

    it('thống kê Phôi đã nhập bảng mới trước khi bước này chạy tới: không đánh dấu lại', async () => {
      const { svc, prisma, cutReimport } = importMode();
      prisma.productionInvoiceItem.findMany.mockResolvedValue([]);
      const done = outcome();
      await svc.afterApproved(done, 'u1');
      expect(cutReimport.mark).not.toHaveBeenCalled();
      expect(done.replanNote).toContain('đã nhập bảng cắt mới');
    });

    it('lệnh đã xuất sắt: không đánh dấu', async () => {
      const { svc, cutReimport } = importMode();
      await svc.afterApproved(outcome({ steelIssued: true }), 'u1');
      expect(cutReimport.mark).not.toHaveBeenCalled();
    });

    it('lệnh huỷ hẳn: xoá dấu, đóng tin cần nhập lại', async () => {
      const { svc, cutReimport } = make();
      await svc.resolveNoticesOfCancelledInvoice(89n);
      expect(cutReimport.clear).toHaveBeenCalledWith(expect.anything(), 89n);
      expect(cutReimport.closeNotice).toHaveBeenCalledWith(89n);
    });
  });

  describe('26/12: tính lại phương án xong sau khi huỷ SKU (onComplete)', () => {
    /** Chạy tới lúc giao việc cho máy tính cắt, trả hàm chạy khi tính xong. Lúc huỷ còn SKU đang chạy. */
    async function start(made: ReturnType<typeof make>, unfinishedAfter: number) {
      // Tra mã lệnh cho tin giữ phương án cũ.
      made.prisma.productionInvoice.findMany = jest
        .fn()
        .mockResolvedValue([{ id: 89n, code: 'PI-89' }]);
      made.prisma.productionInvoiceItem.findMany.mockResolvedValue([]);
      made.prisma.productionOrder.count.mockResolvedValueOnce(1).mockResolvedValue(unfinishedAfter);
      let onComplete: (() => Promise<void>) | undefined;
      made.cuttingProposals.requestForInvoice.mockImplementation((_id: bigint, opts: any) => {
        onComplete = opts.onComplete;
        return Promise.resolve({ id: '900' });
      });
      await made.svc.afterApproved(outcome(), 'u1');
      made.productionOrders.releaseReservationsIfPiFinished.mockClear();
      return () => onComplete!();
    }

    it('S4: SKU còn lại Kết thúc trong lúc tính -> vẫn duyệt thay, chỉ hạ phần SKU huỷ, nhả giữ chỗ', async () => {
      const made = make();
      const done = await start(made, 0);
      await done();
      expect(made.cuttingProposals.approveCancellationReplan).toHaveBeenCalledWith(900n, 'u1');
      expect(made.productionInvoices.lowerPurchasesAfterCancel).toHaveBeenCalledWith(
        89n,
        'huỷ lệnh 70',
      );
      expect(made.productionInvoices.computeNonSteelPurchaseProposals).not.toHaveBeenCalled();
      expect(made.productionOrders.releaseReservationsIfPiFinished).toHaveBeenCalledWith(130n);
    });

    it('S4: bước sau duyệt thay lỗi -> vẫn nhả giữ chỗ', async () => {
      const made = make();
      made.productionInvoices.computeNonSteelPurchaseProposals.mockRejectedValue(new Error('x'));
      const done = await start(made, 1);
      await expect(done()).rejects.toThrow('x');
      expect(made.productionOrders.releaseReservationsIfPiFinished).toHaveBeenCalledWith(130n);
    });

    it('S-MISSED 4: xuất sắt trong lúc tính -> giữ phương án cũ, báo KHSX, vẫn tính lại dòng mua', async () => {
      const made = make();
      made.prisma.steelIssue.count.mockResolvedValue(1);
      const done = await start(made, 1);
      await done();
      expect(made.cuttingProposals.approveCancellationReplan).not.toHaveBeenCalled();
      expect(made.notifications.emit).toHaveBeenCalledWith(
        'PO_CANCEL_REPLAN_KEPT',
        expect.objectContaining({ entityId: '89' }),
      );
      expect(made.productionInvoices.computeNonSteelPurchaseProposals).toHaveBeenCalled();
    });

    it('thống kê đã nhập bảng khác trong lúc tính -> bảng đó đang dùng, không báo "giữ phương án cũ", không đánh dấu', async () => {
      const made = make();
      made.cuttingProposals.approveCancellationReplan.mockResolvedValue({
        approved: false,
        superseded: true,
      });
      const done = await start(made, 1);
      await done();
      const types = (made.notifications.emit.mock.calls as [string][]).map(([type]) => type);
      expect(types).not.toContain('PO_CANCEL_REPLAN_KEPT');
      expect(made.productionInvoices.computeNonSteelPurchaseProposals).toHaveBeenCalled();
    });

    it('bản tính lại không thay được mà xưởng vừa chuyển sang nhập từ tool -> đánh dấu cần nhập lại', async () => {
      const made = make();
      made.cuttingProposals.approveCancellationReplan.mockResolvedValue({
        approved: false,
        reason: 'vượt ngưỡng hao hụt',
      });
      const done = await start(made, 1);
      made.prisma.systemConfig.findUnique.mockResolvedValue(PHU_AN_IMPORTS);
      made.prisma.productionInvoiceItem.findMany.mockResolvedValue([
        { mfgProduct: { factoryCode: 'MA-A' } },
      ]);
      await done();
      expect(made.cutReimport.mark).toHaveBeenCalledWith(89n, 'Vừa huỷ mã hàng MA-A');
    });
  });

  it('H4: huỷ cả lệnh mà đóng dòng mua lỗi -> báo Admin, ghi chú không nói là đã đóng', async () => {
    const { svc, prisma, notifications } = make();
    prisma.productionInvoice.findUnique.mockResolvedValue({ status: 'CANCELLED', code: 'PI-89' });
    svc.closePurchaseLinesOfCancelledInvoice = jest.fn().mockRejectedValue(new Error('timeout'));
    const o = outcome({ invoiceCancelled: true });
    await svc.afterApproved(o, 'u1');
    expect(notifications.emit).toHaveBeenCalledWith('NON_STEEL_PURCHASE_FAILED', {
      entityId: '89',
      dedupeKey: 'NON_STEEL_PURCHASE_FAILED:89',
      params: { piCode: 'PI-89', count: 1, cancelledInvoice: true },
    });
    expect(o.replanNote).not.toMatch(/dòng mua của lệnh đã đóng/);
    // Tin vừa phát không bị bước "đóng thông báo của lệnh huỷ" đóng mất.
    for (const [arg] of notifications.resolve.mock.calls) {
      expect(arg.types).not.toContain('NON_STEEL_PURCHASE_FAILED');
    }
  });
});

/** 01/12/2026 (quản lý trả lời QA 30/11): hộp duyệt huỷ ghi số KCS đạt thật + dòng lỗi riêng; báo Sales khi Sếp duyệt huỷ. */
describe('OrderCancellationService - 01/12 hộp duyệt huỷ (KCS đạt thật) + báo Sales', () => {
  const spec = (id: string) => (id === '1' ? 'SAT-001 650 mm' : `Cỡ ${id}`);
  const newSvc = (prisma: any = {}, notifications: any = {}, realtime: any = {}) =>
    new OrderCancellationService(
      prisma,
      {} as never,
      notifications as never,
      realtime as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    ) as any;

  describe('buildCutImpactRows', () => {
    it('ca L-04: báo 5, KCS 4 đạt / 1 lỗi -> "(KCS đạt)" 4 và dòng lỗi riêng 1', () => {
      const rows = buildCutImpactRows(
        [{ segmentSpecId: '1', status: 'QC_PASSED', qty: 5 }],
        [{ segmentSpecId: '1', failedQty: 1, shortQty: 0 }],
        spec,
      );
      expect(rows).toEqual([
        { name: 'SAT-001 650 mm (KCS đạt)', qty: 4, kind: 'OK' },
        { name: 'SAT-001 650 mm - lỗi', qty: 1, kind: 'FAILED' },
      ]);
    });

    it('đợt đang cắt / chờ KCS giữ số báo; chỉ đợt QC_PASSED bị trừ lỗi', () => {
      const rows = buildCutImpactRows(
        [
          { segmentSpecId: '1', status: 'QC_PASSED', qty: 5 },
          { segmentSpecId: '1', status: 'AWAITING_QC', qty: 3 },
          { segmentSpecId: '1', status: 'CUTTING', qty: 2 },
        ],
        [{ segmentSpecId: '1', failedQty: 2, shortQty: 0 }],
        spec,
      );
      expect(rows).toContainEqual({ name: 'SAT-001 650 mm (KCS đạt)', qty: 3, kind: 'OK' });
      expect(rows).toContainEqual({ name: 'SAT-001 650 mm (chờ KCS)', qty: 3, kind: 'PENDING' });
      expect(rows).toContainEqual({ name: 'SAT-001 650 mm (đang cắt)', qty: 2, kind: 'PENDING' });
    });

    it('thiếu ghi dòng riêng và cũng trừ khỏi số đạt', () => {
      const rows = buildCutImpactRows(
        [{ segmentSpecId: '1', status: 'QC_PASSED', qty: 6 }],
        [{ segmentSpecId: '1', failedQty: 1, shortQty: 2 }],
        spec,
      );
      expect(rows).toEqual([
        { name: 'SAT-001 650 mm (KCS đạt)', qty: 3, kind: 'OK' },
        { name: 'SAT-001 650 mm - lỗi', qty: 1, kind: 'FAILED' },
        { name: 'SAT-001 650 mm - KCS ghi thiếu', qty: 2, kind: 'FAILED' },
      ]);
    });

    it('lỗi + thiếu bằng đúng số báo -> dòng "KCS đạt" bị bỏ (0), dòng lỗi còn; vượt thì không ra số âm', () => {
      const eq = buildCutImpactRows(
        [{ segmentSpecId: '1', status: 'QC_PASSED', qty: 3 }],
        [{ segmentSpecId: '1', failedQty: 2, shortQty: 1 }],
        spec,
      );
      expect(eq.map((r) => r.name)).toEqual([
        'SAT-001 650 mm - lỗi',
        'SAT-001 650 mm - KCS ghi thiếu',
      ]);
      const over = buildCutImpactRows(
        [{ segmentSpecId: '1', status: 'QC_PASSED', qty: 2 }],
        [{ segmentSpecId: '1', failedQty: 5, shortQty: 0 }],
        spec,
      );
      expect(over.every((r) => r.qty >= 0)).toBe(true);
      expect(over.find((r) => r.name.includes('KCS đạt'))).toBeUndefined();
    });

    it('snapshot cũ (không có cutFailed): giữ số báo, không tính bù', () => {
      const rows = buildCutImpactRows(
        [{ segmentSpecId: '1', status: 'QC_PASSED', qty: 5 }],
        undefined,
        spec,
      );
      expect(rows).toEqual([{ name: 'SAT-001 650 mm (KCS đạt)', qty: 5, kind: 'OK' }]);
    });
  });

  describe('impact() - dòng Cắt sắt', () => {
    it('đọc cutFailed trong snapshot: không tính lại, rows có dòng lỗi', async () => {
      const prisma: any = {
        productionOrderCancelRequest: {
          findUnique: jest.fn().mockResolvedValue({
            id: 5n,
            wipSnapshot: {
              takenAt: '2026-12-01T00:00:00.000Z',
              floorStage: 'CUT',
              floorStartedAt: null,
              cutSegments: [{ segmentSpecId: '1', status: 'QC_PASSED', qty: 5 }],
              cutFailed: [{ segmentSpecId: '1', failedQty: 1, shortQty: 0 }],
              pieceBatches: [],
              pieceStepQty: [],
              weavingIssued: [],
              weavingReceived: [],
              transferChecked: [],
              boxesPacked: 0,
              steelIssuedForInvoice: [],
            },
            productionOrder: {
              id: 70n,
              floorStage: 'CUT',
              floorStartedAt: null,
              productionInvoiceItemId: 130n,
              productionInvoiceItem: { productionInvoiceId: null, productionInvoice: null },
            },
          }),
        },
        purchaseProposalItem: { findMany: jest.fn().mockResolvedValue([]) },
        material: { findMany: jest.fn().mockResolvedValue([]) },
        piece: { findMany: jest.fn().mockResolvedValue([]) },
        segmentSpec: {
          findMany: jest
            .fn()
            .mockResolvedValue([{ id: 1n, cutLengthMm: 650, material: { code: 'SAT-001' } }]),
        },
        $transaction: jest.fn(),
      };
      const dto = await newSvc(prisma).impact('5');
      expect(prisma.$transaction).not.toHaveBeenCalled();
      const cut = dto.stages.find((s: any) => s.stage === 'CUT');
      expect(cut.rows).toEqual([
        { name: 'SAT-001 650 mm (KCS đạt)', qty: 4, kind: 'OK' },
        { name: 'SAT-001 650 mm - lỗi', qty: 1, kind: 'FAILED' },
      ]);
    });
  });

  describe('snapshotWip - cutFailed', () => {
    it('gom lỗi / thiếu theo cỡ của đợt cắt thuộc đúng lệnh; bỏ cỡ không lỗi', async () => {
      const gb = () => ({ groupBy: jest.fn().mockResolvedValue([]) });
      const tx: any = {
        cutPatternSegment: { findMany: jest.fn().mockResolvedValue([]) },
        qcReviewSegment: {
          groupBy: jest.fn().mockResolvedValue([
            { segmentSpecId: 1n, _sum: { failedQty: 1, shortQty: null } },
            { segmentSpecId: 2n, _sum: { failedQty: 0, shortQty: 0 } },
          ]),
        },
        productionBatch: gb(),
        pieceStepBatch: gb(),
        weavingIssue: gb(),
        weavingReceipt: gb(),
        transferCheckResult: gb(),
        packagingRecord: { aggregate: jest.fn().mockResolvedValue({ _sum: { boxesPacked: 0 } }) },
      };
      const snap = await newSvc().snapshotWip(
        tx,
        { id: 70n, floorStage: 'CUT', floorStartedAt: null, productionInvoiceItemId: 130n },
        null,
      );
      expect(snap.cutFailed).toEqual([{ segmentSpecId: '1', failedQty: 1, shortQty: 0 }]);
      expect(tx.qcReviewSegment.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { qcReview: { cutBundle: { productionOrderId: 70n } } },
        }),
      );
    });
  });

  describe('decide - báo Sales', () => {
    const baseRow = (over: Record<string, unknown> = {}) => ({
      id: 5n,
      status: 'PENDING',
      productionOrderId: 70n,
      reason: 'Khách đổi mẫu',
      requestedById: 'khsx1',
      productionOrder: {
        id: 70n,
        poNumber: 'PO-70',
        quantity: 12,
        productionInvoiceItem: {
          id: 130n,
          lsxCode: 'LSX-9',
          productionInvoice: { id: 89n, code: 'PI-89' },
          mfgProduct: { factoryCode: 'SKU-01' },
        },
      },
      ...over,
    });
    const makeDecide = (outcomeOver: Record<string, unknown> = {}) => {
      const notifications = { emit: jest.fn().mockResolvedValue(undefined), resolve: jest.fn() };
      const realtime = { publishEntityChanged: jest.fn() };
      const prisma: any = {
        productionOrderCancelRequest: {
          findUnique: jest.fn().mockResolvedValue(baseRow()),
          findUniqueOrThrow: jest.fn().mockResolvedValue(baseRow({ status: 'APPROVED' })),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        salesOrder: { findUnique: jest.fn().mockResolvedValue({ orderCode: 'DH-A-01' }) },
        $transaction: jest.fn().mockResolvedValue({
          orderId: 70n,
          itemId: 130n,
          productionInvoiceId: 89n,
          salesOrderId: 10n,
          salesOrderItemId: 20n,
          invoiceCancelled: false,
          steelIssued: false,
          signedLineCount: 0,
          replanNote: undefined,
          closedDeadlineBatchIds: [],
          ...outcomeOver,
        }),
      };
      const svc = newSvc(prisma, notifications, realtime);
      svc.afterApproved = jest.fn().mockResolvedValue(undefined);
      return { svc, prisma, notifications, realtime };
    };
    const salesEmits = (n: { emit: jest.Mock }) =>
      n.emit.mock.calls.filter((c) => c[0] === 'PO_CANCELLED_SALES');

    it('duyệt dòng gắn đơn bán -> emit PO_CANCELLED_SALES đúng params + dedupeKey, phát realtime SALES_ORDER', async () => {
      const { svc, notifications, realtime } = makeDecide();
      await svc.decide({ id: 'boss1' }, '5', { approve: true, note: 'OK làm lại' });
      const calls = salesEmits(notifications);
      expect(calls).toHaveLength(1);
      expect(calls[0][1]).toEqual({
        entityId: '70',
        actorId: 'boss1',
        dedupeKey: 'PO_CANCELLED_SALES:5',
        params: {
          salesOrderCode: 'DH-A-01',
          factoryCode: 'SKU-01',
          lenhCode: 'LSX-9',
          quantity: 12,
          reason: 'Khách đổi mẫu',
          note: 'OK làm lại',
        },
      });
      expect(realtime.publishEntityChanged).toHaveBeenCalledWith({
        entity: 'SALES_ORDER',
        entityId: 10n,
        action: 'UPDATED',
        actorId: 'boss1',
      });
    });

    it('dòng tạo tay (không gắn dòng đơn) -> không emit, không realtime SALES_ORDER', async () => {
      const { svc, notifications, realtime } = makeDecide({
        salesOrderId: null,
        salesOrderItemId: null,
      });
      await svc.decide({ id: 'boss1' }, '5', { approve: true });
      expect(salesEmits(notifications)).toHaveLength(0);
      expect(realtime.publishEntityChanged).not.toHaveBeenCalledWith(
        expect.objectContaining({ entity: 'SALES_ORDER' }),
      );
    });

    it('từ chối -> không emit PO_CANCELLED_SALES', async () => {
      const { svc, notifications } = makeDecide();
      await svc.decide({ id: 'boss1' }, '5', { approve: false, note: 'Chưa được' });
      expect(salesEmits(notifications)).toHaveLength(0);
    });

    it('emit lỗi -> việc duyệt huỷ vẫn xong', async () => {
      const { svc, notifications } = makeDecide();
      notifications.emit.mockImplementation((type: string) =>
        type === 'PO_CANCELLED_SALES' ? Promise.reject(new Error('boom')) : Promise.resolve(),
      );
      await expect(svc.decide({ id: 'boss1' }, '5', { approve: true })).resolves.toBeDefined();
    });
  });
});
