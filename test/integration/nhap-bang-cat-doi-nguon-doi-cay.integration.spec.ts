import { randomUUID } from 'node:crypto';
import { BUSINESS_ROLES } from '../../src/common/constants/roles.constant';
import {
  CutPlanSource,
  CuttingProposalStatus,
  IssueSlipLineKind,
  PurchaseProposalStatus,
} from '../../src/generated/prisma/client';
import { propose } from '../../src/modules/cutting-proposals/solver-ts';
import { ProposeRequest } from '../../src/modules/cutting-proposals/solver-ts/types';
import { IssueSlipsService } from '../../src/modules/issue-slips/issue-slips.service';
import { PurchaseProposalsService } from '../../src/modules/purchase-proposals/purchase-proposals.service';
import { PurchaseReceiptsService } from '../../src/modules/purchase-proposals/purchase-receipts.service';
import { SteelIssuesService } from '../../src/modules/steel-issues/steel-issues.service';
import {
  Batch,
  CutImportCtx,
  createCutImportCtx,
  cutFiles,
  cutSheet,
  dataOf,
  eventually,
  exactFiles,
  messageOf,
} from './nhap-bang-cat.fixture';
import { msg } from './p1-kcs.fixture';

/**
 * 29/12/2026 - các chỗ lệnh từng bị kẹt khi đổi nơi lấy bảng cắt hoặc đổi cỡ cây, trên Postgres TEST, gọi qua HTTP thật:
 * xưởng chuyển sang nhập từ tool mà lệnh còn phương án ERP lỗi; ERP tính xong muộn hơn bảng nhập; xuất sắt đúng lúc bảng đổi; xưởng về
 * ERP tự tính mà lệnh còn dấu; bảng mới dùng cây dài khác cây đã mua.
 */
jest.setTimeout(120_000);

const SLIP_URL = 'https://res.cloudinary.com/demo/image/upload/phieu.jpg';

describe('Đổi nơi lấy bảng cắt, đổi cỡ cây (integration, HTTP + real Postgres)', () => {
  let c: CutImportCtx;
  let solve: jest.SpyInstance;
  let issues: SteelIssuesService;

  beforeAll(async () => {
    c = await createCutImportCtx('nbd');
    issues = c.app.get(SteelIssuesService, { strict: false });
    solve = jest
      .spyOn(c.solver, 'propose')
      .mockImplementation((body) => propose(body as ProposeRequest));
  }, 180_000);

  beforeEach(async () => {
    await c.resetConfig();
    solve.mockClear();
  });

  afterAll(async () => {
    solve?.mockRestore();
    if (c) await c.cleanup();
  }, 120_000);

  const retry = (piId: bigint, b: Batch) =>
    c.http(
      'admin',
      'post',
      `/production-invoices/${piId}/items/${b.itemIds[0]}/retry-production-order`,
    );
  const retryOk = async (piId: bigint, b: Batch) => {
    const res = await retry(piId, b);
    expect([res.status, res.status < 300 ? '' : messageOf(res)]).toEqual([expect.toBeOk(), '']);
  };
  /** Mọi lượt ERP đang tính của lệnh chạy xong hẳn (kể cả bước duyệt thay sau khi tính). */
  const solved = async (piId: bigint) => {
    await eventually(async () => {
      expect((await plansOfInvoice(piId)).map((p) => p.status)).not.toContain(
        CuttingProposalStatus.CALCULATING,
      );
    }, 60_000);
    await (c.cutting as unknown as { solveQueueTail: Promise<void> }).solveQueueTail;
  };
  const plansOfInvoice = async (piId: bigint) =>
    c.prisma.cuttingProposal.findMany({
      where: {
        OR: [
          { productionInvoiceId: piId },
          { productionOrderId: { in: await c.orderIdsOf(piId) } },
        ],
      },
      orderBy: { id: 'asc' },
    });
  const approvedOf = async (piId: bigint) =>
    (await plansOfInvoice(piId))
      .filter((p) => p.status === CuttingProposalStatus.APPROVED)
      .map((p) => ({ id: p.id.toString(), source: p.source }));
  const openNotices = async (type: string, piId: bigint) =>
    (await c.notices(type, piId)).flatMap((n) => n.recipients).filter((r) => !r.resolvedAt).length;
  const activateFloor = async (piId: bigint) => {
    await c.prisma.productionOrder.updateMany({
      where: { id: { in: await c.orderIdsOf(piId) } },
      data: { floorStage: 'ACTIVE', floorStartedAt: new Date() },
    });
  };
  const issue = (piId: bigint, materialId: bigint, barLengthMm: number, barCount: number) =>
    issues
      .create(
        piId.toString(),
        { materialId: materialId.toString(), barLengthMm, barCount },
        c.users.keeper,
        null,
      )
      .then(
        () => 'ok',
        (e: unknown) => msg(e),
      );
  /** Xem trước rồi lưu bảng nhập lại cho cả lệnh; `beforeSave` chạy giữa hai bước. */
  const reimport = async (b: Batch, piId: bigint, files: ReturnType<typeof cutFiles>) => {
    const payload = c.payloadFor(b, files, { target: { productionInvoiceId: piId.toString() } });
    const seen = await c.preview('statsA', payload);
    expect(seen.status).toEqual(expect.toBeOk());
    const { checkHash, warnings } = dataOf<{
      checkHash: string;
      warnings: { code: string; message: string }[];
    }>(seen);
    const save = () => c.save('statsA', { ...payload, checkHash });
    return { warnings, save };
  };
  const erpTakesBack = async () => {
    await c.setSources({});
    await c.setConfig({ solverMaxWastePercentage: 30 });
  };

  /** Lệnh gộp 2 mã đã duyệt, xưởng đã Bắt đầu, kho Phôi có sẵn 20 cây 6.000. */
  const readyToIssue = async () => {
    const b = await c.mkBatch({ skus: 2, qty: 10 });
    await c.opening({
      materialId: b.materialId,
      qty: 20,
      stockLengthMm: 6000,
      warehouseId: c.wa.phoiWhId,
    });
    const { piId, planId } = await c.approvedInvoice(b);
    await activateFloor(piId);
    return { b, piId, planId };
  };

  /** Thủ kho lập phiếu xuất kho 4 cây 6.000 cho lệnh, để chờ ký. */
  const pendingSlip = async (piId: bigint, materialId: bigint) =>
    (await c.app.get(IssueSlipsService, { strict: false }).create(
      {
        recipientName: 'Người nhận thử',
        lines: [
          {
            kind: IssueSlipLineKind.STEEL,
            productionInvoiceId: piId.toString(),
            materialId: materialId.toString(),
            barLengthMm: 6000,
            qty: 4,
          },
        ],
      },
      c.users.keeper,
      null,
    )) as { id: string; code: string };
  const cancelSlip = (id: string) =>
    c.app.get(IssueSlipsService, { strict: false }).cancel(id, 'thử', c.users.keeper, null);
  /** Lượt duyệt kế tiếp lỗi hệ thống: bảng nhập lại đã lưu nhưng "Chưa dùng được". */
  const saveWithFailedApproval = async (save: () => PromiseLike<{ status: number }>) => {
    const spy = jest.spyOn(c.cutting, 'approve').mockRejectedValueOnce(new Error('lỗi giả lập'));
    try {
      expect((await save()).status).toBe(409);
    } finally {
      spy.mockRestore();
    }
  };
  const draftOf = async (piId: bigint) =>
    (await plansOfInvoice(piId)).find((p) => p.status === CuttingProposalStatus.DRAFT)!;
  /** Giữ lượt giải kế tiếp lại cho tới khi gọi hàm trả về. */
  const holdSolver = () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    solve.mockImplementationOnce(async (body: unknown) => {
      await gate;
      return propose(body as ProposeRequest);
    });
    return () => release();
  };
  const solverCalled = () =>
    eventually(() => {
      expect(solve).toHaveBeenCalledTimes(1);
      return Promise.resolve();
    }, 20_000);

  // ===================================================================================
  describe('Xưởng chuyển sang nhập từ tool mà lệnh còn phương án ERP chưa dùng được', () => {
    it.each([
      ['lệnh cắt riêng, tính lỗi', false, true],
      ['lệnh gộp, tính lỗi', true, true],
      ['lệnh cắt riêng, vượt ngưỡng hao hụt', false, false],
      ['lệnh gộp, vượt ngưỡng hao hụt', true, false],
    ])(
      '%s: "Tạo lại" đưa vào "Cần nhập lại", nhập xong thì lệnh chạy tiếp',
      async (_name, merged, fails) => {
        await c.setSources({});
        const b = await c.mkBatch({ skus: merged ? 2 : 1, qty: 10 });
        const piId = await c.orphanInvoice(b, merged);
        const [orderId] = await c.orderIdsOf(piId);
        if (fails) solve.mockImplementationOnce(() => Promise.reject(new Error('bộ giải quá giờ')));
        else await c.setConfig({ solverMaxWastePercentage: 0.01 });
        const url = merged
          ? `/production-invoices/${piId}/cutting-proposals`
          : `/production-orders/${orderId}/cutting-proposals`;
        await c.http('admin', 'post', url).set('Idempotency-Key', randomUUID());
        await solved(piId);
        const [stuck] = await plansOfInvoice(piId);
        expect(stuck.status).toBe(
          fails ? CuttingProposalStatus.FAILED : CuttingProposalStatus.DRAFT,
        );

        await c.resetConfig();
        await retryOk(piId, b);

        expect(await c.markOf(piId)).not.toBeNull();
        const target = merged
          ? { productionInvoiceId: piId.toString() }
          : { productionOrderId: orderId.toString() };
        const options = await c.http('statsA', 'get', '/cutting-imports/options');
        expect(
          dataOf<{ reimports: { target: object }[] }>(options).reimports.map((r) => r.target),
        ).toContainEqual(target);

        const saved = await c.importOk(c.payloadFor(b, exactFiles(merged ? 20 : 10), { target }));

        expect(saved.status).toBe('ORDERED');
        expect(await approvedOf(piId)).toEqual([{ id: saved.id, source: CutPlanSource.IMPORT }]);
        expect((await c.planOf(stuck.id)).status).not.toBe(CuttingProposalStatus.DRAFT);
        expect(await c.bought(b.materialId)).toBe(merged ? 20 : 10);
        expect(await c.markOf(piId)).toBeNull();
        await eventually(async () => {
          expect(await openNotices('CUT_REIMPORT_NEEDED', piId)).toBe(0);
        });
      },
    );
  });

  // ===================================================================================
  describe('Hai việc chen nhau', () => {
    it('ERP đang tính lại thì thống kê nhập bảng: bảng nhập được dùng, kết quả ERP tới sau bị bỏ', async () => {
      const b = await c.mkBatch({ skus: 2, qty: 10 });
      const { piId } = await c.approvedInvoice(b);
      await c.reimport.mark(piId, 'Định mức đổi');
      await erpTakesBack();
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      solve.mockImplementationOnce(async (body: unknown) => {
        await gate;
        return propose(body as ProposeRequest);
      });
      try {
        await retryOk(piId, b);
        await eventually(() => {
          expect(solve).toHaveBeenCalledTimes(1);
          return Promise.resolve();
        }, 20_000);
        await c.resetConfig();
        const { save } = await reimport(b, piId, exactFiles(20, 72));
        expect((await save()).status).toEqual(expect.toBeOk());
      } finally {
        release();
      }
      await solved(piId);

      const [current] = await approvedOf(piId);
      expect(await approvedOf(piId)).toEqual([{ ...current, source: CutPlanSource.IMPORT }]);
      expect(await c.buyLines(b.materialId)).toEqual([{ buy: 20, length: 6000 }]);
      expect(await c.markOf(piId)).toBeNull();
    });

    it.each([
      ['đổi sang cây 5.850', false],
      ['vẫn cây 6.000, chỉ cần 10 cây vì huỷ 1 mã', true],
    ])(
      'thủ kho đã mở phiếu xuất thì bảng mới (%s) được duyệt: phiếu bị chặn, không xuất theo bảng cũ',
      async (_name, cancelOne) => {
        const { b, piId, planId } = await readyToIssue();
        if (cancelOne) {
          const orderId = (await c.orderIdsOf(piId))[1];
          const req = await c.cancellation.request(
            { id: c.users.khsx, roles: [BUSINESS_ROLES.PRODUCTION_PLANNER] },
            { productionOrderId: orderId.toString(), reason: 'thu huy' },
          );
          await c.cancellation.decide({ id: c.users.boss, roles: [BUSINESS_ROLES.BOSS] }, req.id, {
            approve: true,
          });
          await eventually(async () => expect(await c.markOf(piId)).not.toBeNull());
        } else {
          await c.reimport.mark(piId, 'Đổi cây');
        }
        const { save } = await reimport(
          b,
          piId,
          cancelOne ? exactFiles(10) : exactFiles(20, 10, 5850),
        );
        const original = issues.prepareIssue.bind(issues);
        let saved: number | undefined;
        const spy = jest.spyOn(issues, 'prepareIssue').mockImplementationOnce(async (...args) => {
          const prepared = await original(...args);
          saved = (await save()).status;
          return prepared;
        });
        let result: string;
        try {
          result = await issue(piId, b.materialId, 6000, 15);
        } finally {
          spy.mockRestore();
        }

        expect(saved).toEqual(expect.toBeOk());
        expect(result).toContain('Phương án cắt của lệnh vừa đổi trong lúc xuất');
        expect(await c.prisma.steelIssue.count({ where: { productionInvoiceId: piId } })).toBe(0);
        expect((await c.planOf(planId)).status).toBe(CuttingProposalStatus.SUPERSEDED);
      },
    );

    it('ERP tính lại xong, thủ kho xuất ngay trước lúc duyệt thay: giữ bảng đã xuất, dấu mất', async () => {
      const { b, piId, planId } = await readyToIssue();
      await c.reimport.mark(piId, 'Định mức đổi');
      await erpTakesBack();
      const original = c.cutting.approveCancellationReplan.bind(c.cutting);
      let issued: string | undefined;
      const spy = jest
        .spyOn(c.cutting, 'approveCancellationReplan')
        .mockImplementationOnce(async (...args) => {
          issued = await issue(piId, b.materialId, 6000, 4);
          return original(...args);
        });
      try {
        await retryOk(piId, b);
        await solved(piId);
        await eventually(() => {
          expect(issued).toBe('ok');
          return Promise.resolve();
        }, 20_000);
        await eventually(async () => expect(await c.markOf(piId)).toBeNull(), 20_000);
      } finally {
        spy.mockRestore();
      }

      expect(await approvedOf(piId)).toEqual([
        { id: planId.toString(), source: CutPlanSource.IMPORT },
      ]);
    });
  });

  // ===================================================================================
  describe('Xưởng về ERP tự tính mà lệnh còn cần nhập lại', () => {
    const erpReplaced = async (piId: bigint, old: (bigint | string)[]) => {
      await solved(piId);
      await eventually(async () => {
        expect((await approvedOf(piId)).map((p) => p.source)).toEqual([CutPlanSource.SOLVER]);
      }, 20_000);
      for (const id of old) {
        expect((await c.planOf(id)).status).toBe(CuttingProposalStatus.SUPERSEDED);
      }
      expect(await c.markOf(piId)).toBeNull();
    };

    it('lệnh 1 mã: Admin "Tạo lại" thì ERP tính lại và thay bảng nhập cũ', async () => {
      const b = await c.mkBatch({ qty: 10 });
      const { piId, planId } = await c.approvedInvoice(b);
      await c.reimport.mark(piId, 'Định mức đổi');
      await erpTakesBack();

      await retryOk(piId, b);

      await erpReplaced(piId, [planId]);
      expect(await c.bought(b.materialId)).toBe(10);
    });

    it('lệnh gộp còn bảng nhập lại "Chưa dùng được" vì cây lẻ bị lấy mất: "Tạo lại" thì ERP tính, bảng hỏng bị bỏ', async () => {
      const b = await c.mkBatch({ skus: 2, qty: 10 });
      const { piId, planId } = await c.approvedInvoice(b);
      const odd = { materialId: b.materialId, qty: 5, stockLengthMm: 1200 };
      await c.opening({ ...odd, warehouseId: c.wa.phoiWhId });
      await c.reimport.mark(piId, 'Định mức đổi');
      const { save } = await reimport(
        b,
        piId,
        cutFiles(
          cutSheet([
            { a: 5, b: 6, bars: 19 },
            { a: 0, b: 1, bars: 1, offcut: 5000 },
          ]),
          cutSheet([{ a: 1, b: 1, bars: 5 }], 1200),
        ),
      );
      const original = c.cutting.approve.bind(c.cutting);
      const spy = jest.spyOn(c.cutting, 'approve').mockImplementationOnce(async (...args) => {
        await c.opening({ ...odd, warehouseId: c.wa.phoiWhId, out: true });
        return original(...args);
      });
      try {
        expect((await save()).status).toBe(409);
      } finally {
        spy.mockRestore();
      }
      const waiting = (await plansOfInvoice(piId)).find(
        (p) => p.status === CuttingProposalStatus.DRAFT,
      );
      expect(waiting).toBeDefined();
      await erpTakesBack();

      await retryOk(piId, b);

      await erpReplaced(piId, [planId, waiting!.id]);
      expect(await c.bought(b.materialId)).toBe(20);
    });
  });

  // ===================================================================================
  describe('Bảng nhập lại dùng dài cây, số cây khác lúc mua', () => {
    let receiptNo = 0;
    const linesOf = async (piId: bigint, materialId: bigint) =>
      (
        await c.prisma.purchaseProposalItem.findMany({
          where: { materialId, proposal: { productionInvoiceId: piId } },
          orderBy: { id: 'asc' },
        })
      ).map((x) => ({
        id: x.id,
        length: x.stockLengthMm,
        need: x.buyQty.toNumber(),
        ordered: x.orderQty?.toNumber() ?? null,
        status: x.status,
      }));
    /** Giám đốc ký các dòng mua sắt chưa ký của lệnh; trả id các dòng. */
    const sign = async (piId: bigint, materialId: bigint) => {
      const items = await c.prisma.purchaseProposalItem.findMany({
        where: {
          materialId,
          proposal: { productionInvoiceId: piId },
          status: PurchaseProposalStatus.NEW,
        },
      });
      const ids = items.map((i) => i.id);
      await c.app
        .get(PurchaseProposalsService, { strict: false })
        .bossApprove(
          items[0].proposalId.toString(),
          c.users.admin,
          [],
          { approvalFileUrl: SLIP_URL },
          ids,
        );
      return ids;
    };
    const receive = async (itemId: bigint, qty: number) => {
      const receipts = c.app.get(PurchaseReceiptsService, { strict: false });
      const slip = await receipts.reserveSlipCode(c.users.admin);
      receiptNo += 1;
      await receipts.receive(
        {
          slipCode: slip.code,
          itemIds: [itemId.toString()],
          unitRateQty: qty,
          deliveredQty: qty,
          supplierSlipUrls: [SLIP_URL],
          receiptSlipUrls: [SLIP_URL],
          weighSlipUrls: [SLIP_URL],
        },
        c.users.admin,
        `nbd-${receiptNo}-${randomUUID()}`,
        null,
      );
    };
    const held = async (materialId: bigint) => (await c.holds(materialId)).filter((h) => h.qty > 0);
    const signedOrder = async () => {
      const b = await c.mkBatch({ qty: 10 });
      const { piId } = await c.approvedInvoice(b);
      await activateFloor(piId);
      const [oldId] = await sign(piId, b.materialId);
      await c.reimport.mark(piId, 'Đổi cây');
      return { b, piId, oldId };
    };

    it('đã ký 10 cây 6.000, mới về 4, bảng mới cây 5.850: mua đủ 10 cây 5.850, cây cũ thành tồn chung, xuất đủ', async () => {
      const { b, piId, oldId } = await signedOrder();
      await c.prisma.material.update({
        where: { id: b.materialId },
        data: { buyerId: c.users.keeper },
      });
      await receive(oldId, 4);
      const { warnings, save } = await reimport(b, piId, exactFiles(10, 10, 5850));
      expect(warnings.find((w) => w.code === 'LENGTH_BOUGHT')?.message).toContain(
        'lệnh này đã mua 10 cây 6.000 mm, bảng này dùng cây 5.850 mm',
      );

      expect((await save()).status).toEqual(expect.toBeOk());

      expect(await linesOf(piId, b.materialId)).toEqual([
        expect.objectContaining({ id: oldId, length: 6000, need: 4, ordered: 10 }),
        expect.objectContaining({ length: 5850, need: 10, status: PurchaseProposalStatus.NEW }),
      ]);
      expect(await held(b.materialId)).toEqual([]);
      await eventually(async () => {
        const [notice] = await c.notices('PURCHASE_DEMAND_DROPPED', piId);
        expect(notice?.title).toMatch(/chỉ còn cần 4.*đã ký mua 10/);
      });

      await receive(oldId, 6);
      expect(await held(b.materialId)).toEqual([]);
      const [newId] = await sign(piId, b.materialId);
      await receive(newId, 10);
      expect(await held(b.materialId)).toEqual([{ qty: 10, length: 5850 }]);
      expect(await issue(piId, b.materialId, 5850, 10)).toBe('ok');
    });

    it('đổi sang 5.850 rồi quay lại 6.000 trước khi hàng về: dùng lại đơn đã ký, không mua hai lần', async () => {
      const { b, piId, oldId } = await signedOrder();
      const first = await reimport(b, piId, exactFiles(10, 10, 5850));
      expect((await first.save()).status).toEqual(expect.toBeOk());
      await c.reimport.mark(piId, 'Quay lại cây cũ');
      const second = await reimport(b, piId, exactFiles(10));
      expect(second.warnings.map((w) => w.code)).not.toContain('LENGTH_BOUGHT');

      expect((await second.save()).status).toEqual(expect.toBeOk());

      const buying = (await linesOf(piId, b.materialId)).filter((l) => l.need > 0);
      expect(buying).toEqual([
        expect.objectContaining({ id: oldId, length: 6000, need: 10, ordered: 10 }),
      ]);
      await receive(oldId, 10);
      expect(await held(b.materialId)).toEqual([{ qty: 10, length: 6000 }]);
      expect(await issue(piId, b.materialId, 6000, 10)).toBe('ok');
    });

    it('bảng cũ đã bị bỏ từ trước, lệnh không còn bảng nào: nhập cây 5.850 vẫn hạ dòng 6.000 đã ký và báo người mua', async () => {
      const { b, piId, oldId } = await signedOrder();
      await c.prisma.material.update({
        where: { id: b.materialId },
        data: { buyerId: c.users.keeper },
      });
      await c.prisma.cuttingProposal.updateMany({
        where: { productionInvoiceId: piId },
        data: { status: CuttingProposalStatus.SUPERSEDED },
      });
      const [orderId] = await c.orderIdsOf(piId);

      await c.importOk(
        c.payloadFor(b, exactFiles(10, 10, 5850), {
          target: { productionOrderId: orderId.toString() },
        }),
      );

      expect(await linesOf(piId, b.materialId)).toEqual([
        expect.objectContaining({ id: oldId, length: 6000, need: 0, ordered: 10 }),
        expect.objectContaining({ length: 5850, need: 10, status: PurchaseProposalStatus.NEW }),
      ]);
      await eventually(async () => {
        const [notice] = await c.notices('PURCHASE_DEMAND_DROPPED', piId);
        expect(notice?.title).toMatch(/chỉ còn cần 0.*đã ký mua 10/);
      });
    });

    /** Bảng gồm `n6000` cây 6.000 và `n5850` cây 5.850, cùng một kiểu cắt. */
    const mixed = (n6000: number, n5850: number) =>
      cutFiles(
        cutSheet([{ a: 5, b: 6, bars: n6000 }]),
        cutSheet([{ a: 5, b: 6, bars: n5850 }], 5850),
      );
    /** Xem trước bảng nhập lại, người nhập chọn cây MUA là 5.850. */
    const lookBuying5850 = async (b: Batch, piId: bigint, files: ReturnType<typeof cutFiles>) => {
      const payload = c.payloadFor(b, files, {
        target: { productionInvoiceId: piId.toString() },
        edits: { purchaseLengths: { [b.materialId.toString()]: 5850 } },
      });
      const res = await c.preview('statsA', payload);
      expect(res.status).toEqual(expect.toBeOk());
      const data = dataOf<{
        checkHash: string;
        canSave: boolean;
        blocks: { code: string; message: string }[];
        warnings: { code: string; message: string }[];
        lines: { lengths: { stockLengthMm: number; stockFree: number | null }[] }[];
      }>(res);
      const save = () => c.save('statsA', { ...payload, checkHash: data.checkHash });
      return { ...data, save };
    };
    const heldBars = async (materialId: bigint, length: number) =>
      (await held(materialId)).filter((h) => h.length === length).reduce((n, h) => n + h.qty, 0);

    it('P2a: 10 cây 6.000 đã về đủ, bảng mới dùng 5 cây đó + mua 5 cây 5.850: lưu được, xuất đủ cả hai cỡ', async () => {
      const { b, piId, oldId } = await signedOrder();
      await receive(oldId, 10);

      const look = await lookBuying5850(b, piId, mixed(5, 5));

      expect(look.blocks).toEqual([]);
      expect(look.lines[0].lengths.find((l) => l.stockLengthMm === 6000)?.stockFree).toBe(10);
      const note = look.warnings.find((w) => w.code === 'LENGTH_BOUGHT')?.message;
      expect(note).toContain('đã mua 10 cây 6.000 mm');
      expect(note).toContain('chỉ dùng 5 cây');
      expect((await look.save()).status).toEqual(expect.toBeOk());
      expect(await heldBars(b.materialId, 6000)).toBe(5);
      expect((await linesOf(piId, b.materialId)).filter((l) => l.length === 5850)).toEqual([
        expect.objectContaining({ need: 5 }),
      ]);
      expect(await issue(piId, b.materialId, 6000, 5)).toBe('ok');
      const [newId] = await sign(piId, b.materialId);
      await receive(newId, 5);
      expect(await issue(piId, b.materialId, 5850, 5)).toBe('ok');
    });

    it('P2b: mới về 4 trong 10: bảng cần 5 cây 6.000 bị chặn, bảng cần 4 cây thì lưu được và mua 6 cây 5.850', async () => {
      const { b, piId, oldId } = await signedOrder();
      await receive(oldId, 4);

      const five = await lookBuying5850(b, piId, mixed(5, 5));

      expect(five.blocks.find((x) => x.code === 'ODD_BAR_SHORT')?.message).toContain(
        'cần 5 cây, kho Phôi còn 4',
      );
      const four = await lookBuying5850(b, piId, mixed(4, 6));
      expect(four.blocks).toEqual([]);
      expect((await four.save()).status).toEqual(expect.toBeOk());
      expect(await heldBars(b.materialId, 6000)).toBe(4);
      expect(await linesOf(piId, b.materialId)).toEqual([
        expect.objectContaining({ id: oldId, length: 6000, need: 4 }),
        expect.objectContaining({ length: 5850, need: 6 }),
      ]);
    });

    it('P2c: bảng dùng hết 10 cây 6.000 đã mua rồi mới thêm cây 5.850: không nhắc cây đã mua', async () => {
      const { b, piId, oldId } = await signedOrder();
      await receive(oldId, 10);

      const look = await lookBuying5850(b, piId, mixed(10, 2));

      expect(look.warnings.map((w) => w.code)).not.toContain('LENGTH_BOUGHT');
      expect(look.blocks).toEqual([]);
      expect((await look.save()).status).toEqual(expect.toBeOk());
      expect(await heldBars(b.materialId, 6000)).toBe(10);
    });

    it('P2d: lệnh chỉ dùng được cây đang giữ cho chính nó, không thấy cây giữ cho lệnh khác', async () => {
      const pair = await c.mkBatch({ skus: 2, qty: 10 });
      const only = (i: number): Batch => ({
        ...pair,
        skus: [pair.skus[i]],
        itemIds: [pair.itemIds[i]],
      });
      const [a, b] = [only(0), only(1)];
      const { piId: piA } = await c.approvedInvoice(a);
      const { piId: piB } = await c.approvedInvoice(b);
      const [itemA] = await sign(piA, pair.materialId);
      await receive(itemA, 10);
      await c.reimport.mark(piB, 'Đổi cây');
      const short = async () =>
        (await lookBuying5850(b, piB, mixed(5, 5))).blocks.find((x) => x.code === 'ODD_BAR_SHORT')
          ?.message;
      expect(await short()).toContain('cần 5 cây, kho Phôi còn 0');

      const [itemB] = await sign(piB, pair.materialId);
      await receive(itemB, 3);

      expect(await short()).toContain('cần 5 cây, kho Phôi còn 3');
    });

    it('bảng mới ít cây hơn số đã về: lệnh giữ đúng số cần, không xuất được quá bảng, lệnh khác dùng được cây thừa', async () => {
      const pair = await c.mkBatch({ skus: 2, qty: 10 });
      const only = (i: number): Batch => ({
        ...pair,
        skus: [pair.skus[i]],
        itemIds: [pair.itemIds[i]],
      });
      const [a, b] = [only(0), only(1)];
      const twelve = cutFiles(
        cutSheet([
          { a: 5, b: 6, bars: 8 },
          { a: 5, bars: 2 },
          { b: 6, bars: 2 },
        ]),
      );
      const { piId } = await c.approvedInvoice(a, twelve);
      await activateFloor(piId);
      const [line] = await sign(piId, a.materialId);
      await receive(line, 12);
      expect(await held(a.materialId)).toEqual([{ qty: 12, length: 6000 }]);
      await c.reimport.mark(piId, 'Bớt cây');

      expect((await (await reimport(a, piId, exactFiles(10))).save()).status).toEqual(
        expect.toBeOk(),
      );

      expect(await held(a.materialId)).toEqual([{ qty: 10, length: 6000 }]);
      expect(await issue(piId, a.materialId, 6000, 11)).toContain('10');
      const { piId: otherPi } = await c.approvedInvoice(b);
      expect(
        (await linesOf(otherPi, b.materialId)).map((l) => ({ length: l.length, need: l.need })),
      ).toEqual([{ length: 6000, need: 8 }]);
      expect(await issue(piId, a.materialId, 6000, 10)).toBe('ok');
    });

    it('huỷ mã dùng riêng một loại sắt đã về đủ rồi nhập lại: lệnh không còn giữ loại sắt đó', async () => {
      const [a, b] = [await c.mkBatch({ qty: 10 }), await c.mkBatch({ qty: 10 })];
      await c.prisma.material.update({ where: { id: b.materialId }, data: { spec: '20' } });
      const both: Batch = {
        ...a,
        skus: [...a.skus, ...b.skus],
        itemIds: [...a.itemIds, ...b.itemIds],
      };
      const row = [{ a: 5, b: 6, bars: 10 }];
      const { piId } = await c.approvedInvoice(
        both,
        cutFiles(cutSheet(row), { ...cutSheet(row), name: 'V20x0.6 6000', spec: 'V20x0.6' }),
      );
      const [line] = await sign(piId, b.materialId);
      await receive(line, 10);
      expect(await held(b.materialId)).toEqual([{ qty: 10, length: 6000 }]);
      const req = await c.cancellation.request(
        { id: c.users.khsx, roles: [BUSINESS_ROLES.PRODUCTION_PLANNER] },
        { productionOrderId: (await c.orderIdsOf(piId))[1].toString(), reason: 'thử huỷ' },
      );
      await c.cancellation.decide({ id: c.users.boss, roles: [BUSINESS_ROLES.BOSS] }, req.id, {
        approve: true,
      });
      await eventually(async () => expect(await c.markOf(piId)).not.toBeNull());

      expect((await (await reimport(both, piId, exactFiles(10))).save()).status).toEqual(
        expect.toBeOk(),
      );

      expect(await held(b.materialId)).toEqual([]);
    });
  });

  // ===================================================================================
  describe('Phiếu xuất sắt đang chờ ký', () => {
    const rowsOf = async () =>
      dataOf<{
        reimports: { target: { productionInvoiceId?: string }; pendingSlips?: string[] }[];
      }>(await c.http('statsA', 'get', '/cutting-imports/options')).reimports;
    const pendingOf = async (piId: bigint) =>
      (await rowsOf()).find((r) => r.target.productionInvoiceId === piId.toString())?.pendingSlips;
    const refused = (res: Parameters<typeof messageOf>[0], code: string) => {
      expect([res.status, messageOf(res)]).toEqual([409, expect.stringContaining(code)]);
    };

    it('P3a: chưa xem trước hay lưu bảng nhập lại được, danh sách nêu mã phiếu; huỷ phiếu rồi thì được', async () => {
      const { b, piId } = await readyToIssue();
      const other = await readyToIssue();
      await c.reimport.mark(piId, 'Đổi cây');
      await c.reimport.mark(other.piId, 'Đổi cây');
      const payload = c.payloadFor(b, exactFiles(20, 72), {
        target: { productionInvoiceId: piId.toString() },
      });
      const before = dataOf<{ checkHash: string }>(await c.preview('statsA', payload));
      const slip = await pendingSlip(piId, b.materialId);
      const plans = (await plansOfInvoice(piId)).length;

      const seen = await c.preview('statsA', payload);
      refused(seen, slip.code);
      expect(messageOf(seen)).toMatch(/xác nhận hoặc huỷ phiếu/i);
      const saved = await c.save('statsA', { ...payload, checkHash: before.checkHash });
      refused(saved, slip.code);
      expect((await plansOfInvoice(piId)).length).toBe(plans);
      expect(await c.markOf(piId)).not.toBeNull();
      expect(await pendingOf(piId)).toEqual([slip.code]);
      expect(await pendingOf(other.piId)).toEqual([]);

      await cancelSlip(slip.id);
      const { save } = await reimport(b, piId, exactFiles(20, 72));
      expect((await save()).status).toEqual(expect.toBeOk());
    });

    it('P3a: phiếu được xác nhận thì báo đã xuất sắt và bỏ dấu', async () => {
      const { b, piId } = await readyToIssue();
      await c.reimport.mark(piId, 'Đổi cây');
      const slip = await pendingSlip(piId, b.materialId);
      await c.app
        .get(IssueSlipsService, { strict: false })
        .confirm(slip.id, [SLIP_URL], c.users.keeper, null, randomUUID());

      const seen = await c.preview(
        'statsA',
        c.payloadFor(b, exactFiles(20, 72), {
          target: { productionInvoiceId: piId.toString() },
        }),
      );

      expect([seen.status, messageOf(seen)]).toEqual([409, expect.stringContaining('đã xuất sắt')]);
      expect(await c.markOf(piId)).toBeNull();
    });

    it('P3b: bảng nhập lại "Chưa dùng được", "Tạo lại" bị chặn tới khi huỷ phiếu', async () => {
      const { b, piId, planId } = await readyToIssue();
      await c.reimport.mark(piId, 'Định mức đổi');
      const { save } = await reimport(b, piId, exactFiles(20, 72));
      await saveWithFailedApproval(save);
      const draft = await draftOf(piId);
      const slip = await pendingSlip(piId, b.materialId);

      const res = await retry(piId, b);

      refused(res, slip.code);
      expect(await approvedOf(piId)).toEqual([
        { id: planId.toString(), source: CutPlanSource.IMPORT },
      ]);
      expect((await c.planOf(draft.id)).status).toBe(CuttingProposalStatus.DRAFT);
      await cancelSlip(slip.id);
      await retryOk(piId, b);
      expect(await approvedOf(piId)).toEqual([
        { id: draft.id.toString(), source: CutPlanSource.IMPORT },
      ]);
    });

    it('P3c: xưởng ERP tự tính, "Tạo lại" bị chặn ngay, không gọi bộ giải', async () => {
      const { b, piId } = await readyToIssue();
      await c.reimport.mark(piId, 'Định mức đổi');
      const slip = await pendingSlip(piId, b.materialId);
      await erpTakesBack();

      const res = await retry(piId, b);
      await solved(piId);

      refused(res, slip.code);
      expect(solve).not.toHaveBeenCalled();
    });

    it('P3d: phiếu lập trong lúc ERP đang tính: giữ bảng cũ, còn dấu, Admin được báo mã phiếu', async () => {
      const { b, piId, planId } = await readyToIssue();
      await c.reimport.mark(piId, 'Định mức đổi');
      await erpTakesBack();
      const release = holdSolver();
      let code = '';
      try {
        await retryOk(piId, b);
        await solverCalled();
        code = (await pendingSlip(piId, b.materialId)).code;
      } finally {
        release();
      }
      await solved(piId);

      expect(await approvedOf(piId)).toEqual([
        { id: planId.toString(), source: CutPlanSource.IMPORT },
      ]);
      expect(await c.markOf(piId)).not.toBeNull();
      await eventually(async () => {
        const [notice] = await c.notices('PRESOLVED_CUTTING_APPROVE_FAILED', piId);
        expect(notice?.message).toContain(code);
      });
    });
  });

  // ===================================================================================
  describe('Tin cho Admin khi bảng cắt không thay được', () => {
    const FAILED = 'PRESOLVED_CUTTING_APPROVE_FAILED';
    /** Lệnh đang dùng bảng cũ, bảng nhập lại duyệt lỗi. */
    const failedReimport = async () => {
      const ready = await readyToIssue();
      await c.reimport.mark(ready.piId, 'Định mức đổi');
      const { save } = await reimport(ready.b, ready.piId, exactFiles(20, 72));
      await saveWithFailedApproval(save);
      return ready;
    };

    it('P5a: lệnh đang dùng bảng cũ thì tin nói chưa thay được bảng cũ, không nói ERP tính', async () => {
      const { piId } = await failedReimport();

      const [notice] = await c.notices(FAILED, piId);

      expect(notice.title).toContain('chưa thay được bảng cắt cũ');
      expect(notice.message).toMatch(/vẫn dùng bảng cắt cũ/i);
      expect(notice.message).not.toContain('ERP tính lại');
      expect(notice.message).not.toContain('Máy tính xong');
    });

    it('P5b: lệnh chưa có bảng nào được duyệt thì tin nói về bảng nhập từ tool, không nói máy tính', async () => {
      const b = await c.mkBatch({ qty: 10 });
      const piId = await c.orphanInvoice(b, false);
      const [orderId] = await c.orderIdsOf(piId);
      await c.reimport.mark(piId, 'Định mức đổi');
      const payload = c.payloadFor(b, exactFiles(10), {
        target: { productionOrderId: orderId.toString() },
      });
      const { checkHash } = dataOf<{ checkHash: string }>(await c.preview('statsA', payload));

      await saveWithFailedApproval(() => c.save('statsA', { ...payload, checkHash }));

      const [notice] = await c.notices(FAILED, piId);
      expect(notice.message).not.toContain('Máy tính xong');
      expect(notice.message).toMatch(/nhập từ tool|bảng cắt đã nhập/i);
    });

    it('P5c: lệnh xuất sắt theo bảng cũ rồi thì tin đóng', async () => {
      const { b, piId } = await failedReimport();
      expect(await openNotices(FAILED, piId)).toBeGreaterThan(0);
      expect(await issue(piId, b.materialId, 6000, 4)).toBe('ok');

      const res = await c.http('statsA', 'get', '/cutting-imports/status');

      expect(res.status).toEqual(expect.toBeOk());
      expect(await c.markOf(piId)).toBeNull();
      await eventually(async () => expect(await openNotices(FAILED, piId)).toBe(0));
    });

    it.each([
      ['trong lúc đang tính', false],
      ['ngay trước lúc duyệt thay', true],
    ])('P5d: ERP tính lại mà thủ kho đã xuất %s: không báo Admin', async (_name, atApproval) => {
      const { b, piId, planId } = await readyToIssue();
      await c.reimport.mark(piId, 'Định mức đổi');
      await erpTakesBack();
      let issued: string | undefined;
      const cut = async () => {
        issued = await issue(piId, b.materialId, 6000, 4);
      };
      const original = c.cutting.approveCancellationReplan.bind(c.cutting);
      const spy = jest.spyOn(c.cutting, 'approveCancellationReplan');
      if (atApproval) {
        spy.mockImplementationOnce(async (...args) => {
          await cut();
          return original(...args);
        });
      }
      const release = holdSolver();
      try {
        try {
          await retryOk(piId, b);
          await solverCalled();
          if (!atApproval) await cut();
        } finally {
          release();
        }
        await solved(piId);
        await eventually(async () => expect(await c.markOf(piId)).toBeNull(), 20_000);
      } finally {
        spy.mockRestore();
      }

      expect(issued).toBe('ok');
      expect(await approvedOf(piId)).toEqual([
        { id: planId.toString(), source: CutPlanSource.IMPORT },
      ]);
      expect(await c.notices(FAILED, piId)).toEqual([]);
    });
  });

  // ===================================================================================
  describe('Xoá bảng và bấm Lưu hai lần', () => {
    it('P7: QLSX không xoá được bảng nhập qua đường phương án ERP, người nhập xoá ở "Nhập bảng cắt"', async () => {
      const b = await c.mkBatch({ qty: 10 });
      const saved = await c.importOk(c.payloadFor(b, exactFiles(10)));

      const res = await c.http('qlsx', 'delete', `/cutting-batch-solves/${saved.id}`);

      expect([res.status, messageOf(res)]).toEqual([409, expect.stringContaining('Nhập bảng cắt')]);
      expect((await c.planOf(saved.id)).status).toBe(CuttingProposalStatus.DRAFT);
      const own = await c.http('statsA', 'delete', `/cutting-imports/${saved.id}`);
      expect(own.status).toBeLessThan(300);
    });

    it.each([
      ['duyệt được', false],
      ['duyệt lỗi', true],
    ])(
      'P8: bấm Lưu lần 2 khi lượt đầu đang duyệt (%s): hai lượt nhận cùng một kết quả',
      async (_name, fails) => {
        const b = await c.mkBatch({ qty: 10 });
        const { piId } = await c.approvedInvoice(b);
        await c.reimport.mark(piId, 'Định mức đổi');
        const payload = c.payloadFor(b, exactFiles(10, 72), {
          target: { productionInvoiceId: piId.toString() },
        });
        const { checkHash } = dataOf<{ checkHash: string }>(await c.preview('statsA', payload));
        const key = randomUUID();
        const send = () => c.save('statsA', { ...payload, checkHash }, key).then((r) => r);
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const original = c.cutting.approve.bind(c.cutting);
        const spy = jest.spyOn(c.cutting, 'approve').mockImplementationOnce(async (...args) => {
          await gate;
          if (fails) throw new Error('lỗi giả lập');
          return original(...args);
        });
        let timer: NodeJS.Timeout | undefined;
        let first: ReturnType<typeof send>;
        let second: ReturnType<typeof send>;
        try {
          first = send();
          await eventually(() => {
            expect(spy).toHaveBeenCalled();
            return Promise.resolve();
          });
          second = send();
          // Lượt 2 trả lời sớm thì thả ngay; lượt 2 đứng chờ lượt 1 thì thả sau hạn này.
          await Promise.race([second, new Promise((r) => (timer = setTimeout(r, 3000)))]);
        } finally {
          clearTimeout(timer);
          release();
        }
        const [r1, r2] = await Promise.all([first, second]);
        spy.mockRestore();

        const outcome = (r: typeof r1) =>
          r.status < 300
            ? { http: r.status, ...dataOf<{ id: string; status: string }>(r) }
            : { http: r.status, message: messageOf(r) };
        expect(outcome(r1)).toMatchObject(
          fails
            ? { http: 409, message: expect.stringContaining('chưa duyệt được') as string }
            : { status: 'ORDERED' },
        );
        expect(outcome(r2)).toEqual(outcome(r1));
      },
    );
  });
});
