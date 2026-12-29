import { BUSINESS_ROLES } from '../../src/common/constants/roles.constant';
import { BomRevisionStatus, CuttingProposalStatus } from '../../src/generated/prisma/client';
import { propose } from '../../src/modules/cutting-proposals/solver-ts';
import { ProposeRequest } from '../../src/modules/cutting-proposals/solver-ts/types';
import { CutAllocationFollowUpService } from '../../src/modules/floor/cut-allocation-follow-up.service';
import { CutSnapshotCache } from '../../src/modules/floor/cut-allocation-snapshot';
import { CutAllocationService } from '../../src/modules/floor/cut-allocation.service';
import { FloorAlertsService } from '../../src/modules/floor/floor-alerts.service';
import { WarehouseTransfersService } from '../../src/modules/warehouse-transfers/warehouse-transfers.service';
import {
  Batch,
  CutImportCtx,
  createCutImportCtx,
  dataOf,
  eventually,
  exactFiles,
  messageOf,
  Who,
} from './nhap-bang-cat.fixture';

/**
 * Lệnh lấy bảng cắt từ tool, các bước sau khi nhập (29/12/2026): mã hàng không có đoạn sắt, máy cắt và thủ kho trong lúc chờ nhập lại,
 * lệnh bị trả về, sắt đang trên phiếu chuyển, đổi xưởng giữa chừng. App thật qua DB test.
 */
jest.setTimeout(180_000);

const SLIP_URL = 'https://res.cloudinary.com/demo/image/upload/phieu.jpg';

interface PullAlerts {
  tryAutoPull(workshopId: bigint, machineIds: string[], cache: CutSnapshotCache): Promise<boolean>;
  reconcilePullSteelWorkshop(workshopId: bigint, cache: CutSnapshotCache): Promise<void>;
}

describe('Nhập bảng cắt: vòng đời lệnh', () => {
  let c: CutImportCtx;
  let solve: jest.SpyInstance;
  let floorAlertsEnv: string | undefined;

  beforeAll(async () => {
    floorAlertsEnv = process.env.FLOOR_ALERTS;
    delete process.env.FLOOR_ALERTS;
    c = await createCutImportCtx('nbcvd');
    solve = jest
      .spyOn(c.solver, 'propose')
      .mockImplementation((body) => propose(body as ProposeRequest));
    // Thủ kho gắn kho Phôi xưởng A mới nhận tin giục xuất sắt.
    const wh = await c.prisma.warehouse.findUniqueOrThrow({ where: { id: c.wa.phoiWhId } });
    await c.prisma.user.update({
      where: { id: c.users.keeper },
      data: { warehouseScope: wh.code },
    });
  });

  beforeEach(() => c.resetConfig());

  afterAll(async () => {
    solve?.mockRestore();
    if (floorAlertsEnv !== undefined) process.env.FLOOR_ALERTS = floorAlertsEnv;
    if (!c) return;
    const transfer = { fromWarehouseId: c.wa.phoiWhId };
    await c.prisma.warehouseTransferReservation.deleteMany({ where: { transfer } });
    await c.prisma.warehouseTransferItem.deleteMany({ where: { transfer } });
    await c.prisma.warehouseTransfer.deleteMany({ where: transfer });
    await c.cleanup();
  });

  /** Mã hàng gỗ / nệm: định mức không có đoạn sắt nào. */
  const mkBatchWithoutSteel = async (qty: number): Promise<Batch> => {
    const b = await c.mkBatch({ qty });
    const id = b.skus[0].revId;
    const setStatus = (status: BomRevisionStatus) =>
      c.prisma.bomRevision.update({ where: { id }, data: { status } });
    await setStatus(BomRevisionStatus.DRAFT);
    await c.prisma.pieceBom.deleteMany({ where: { bomRevisionId: id } });
    await setStatus(BomRevisionStatus.ACTIVE);
    return b;
  };
  const together = (a: Batch, b: Batch): Batch => ({
    ...a,
    skus: [...a.skus, ...b.skus],
    itemIds: [...a.itemIds, ...b.itemIds],
  });
  const solveAtA = (b: Batch) =>
    c.http('qlsx', 'post', '/cutting-batch-solve').send({
      productionInvoiceItemIds: b.itemIds.map(String),
      workshopId: c.wa.id.toString(),
    });
  const plansOf = (piId: bigint) =>
    c.prisma.cuttingProposal.findMany({
      where: { productionInvoiceId: piId },
      orderBy: { id: 'asc' },
      select: { id: true, source: true, status: true, totalBarsAll: true },
    });
  const settled = async (read: () => Promise<{ status: CuttingProposalStatus }[]>) => {
    await eventually(async () => {
      expect((await read()).map((p) => p.status)).not.toContain(CuttingProposalStatus.CALCULATING);
    }, 60_000);
    await (c.cutting as unknown as { solveQueueTail: Promise<void> }).solveQueueTail;
  };
  const cancelSku = async (itemId: bigint) => {
    const order = await c.prisma.productionOrder.findUniqueOrThrow({
      where: { productionInvoiceItemId: itemId },
    });
    const request = await c.cancellation.request(
      { id: c.users.khsx, roles: [BUSINESS_ROLES.PRODUCTION_PLANNER] },
      { productionOrderId: order.id.toString(), reason: 'khách bỏ' },
    );
    await c.cancellation.decide({ id: c.users.boss, roles: [BUSINESS_ROLES.BOSS] }, request.id, {
      approve: true,
    });
  };
  const reimport = (b: Batch, piId: bigint, files = exactFiles(5)) =>
    c.payloadFor(b, files, { target: { productionInvoiceId: piId.toString() } });

  describe('mã hàng không có đoạn sắt nào ở xưởng nhập từ tool', () => {
    it('ERP lập phương án 0 cây, lên lệnh và Sếp duyệt được; mã có sắt vẫn phải nhập từ tool', async () => {
      const steel = await solveAtA(await c.mkBatch({ qty: 5 }));
      expect([steel.status, messageOf(steel)]).toEqual([
        409,
        expect.stringContaining('đang nhập bảng cắt từ tool') as string,
      ]);

      const wood = await mkBatchWithoutSteel(5);
      const res = await solveAtA(wood);
      expect([res.status, res.status < 300 ? '' : messageOf(res)]).toEqual([201, '']);
      const { id } = dataOf<{ id: string }>(res);
      await settled(async () => [await c.planOf(id)]);
      expect(await c.planOf(id)).toMatchObject({ status: 'DRAFT', totalBarsAll: 0 });

      const piId = await c.createInvoice(wood, id);
      await c.sendToBoss(piId);
      await c.bossApprove(wood, piId);
      expect(await c.markOf(piId)).toBeNull();
      expect(await plansOf(piId)).toMatchObject([{ status: 'APPROVED', totalBarsAll: 0 }]);
    });

    it('huỷ mã có sắt của lệnh gộp: thay bằng phương án 0 cây, bỏ dòng mua sắt, không bắt nhập lại', async () => {
      const steel = await c.mkBatch({ qty: 5 });
      const both = together(steel, await mkBatchWithoutSteel(5));
      const { piId } = await c.approvedInvoice(both, exactFiles(5));
      expect(await c.bought(steel.materialId)).toBe(5);

      await cancelSku(steel.itemIds[0]);
      await settled(() => plansOf(piId));
      await eventually(async () => expect(await c.bought(steel.materialId)).toBe(0));
      expect(await c.markOf(piId)).toBeNull();
      expect(await plansOf(piId)).toMatchObject([
        { source: 'IMPORT', status: 'SUPERSEDED' },
        { source: 'SOLVER', status: 'APPROVED', totalBarsAll: 0 },
      ]);
    });
  });

  describe('lệnh đang chờ nhập lại bảng cắt', () => {
    const alerts = () => c.app.get<PullAlerts>(FloorAlertsService, { strict: false });
    const reconcile = () => alerts().reconcilePullSteelWorkshop(c.wa.id, new CutSnapshotCache());
    const openPullNotice = async (piId: bigint) =>
      (await c.notices('CUT_PULL_STEEL_TO_ISSUE', piId))
        .filter((n) =>
          n.recipients.some((r) => r.userId === c.users.keeper && r.resolvedAt === null),
        )
        .map((n) => n.message);

    const running: { piId: bigint; machineId: bigint }[] = [];
    afterEach(async () => {
      for (const { piId: productionInvoiceId, machineId } of running.splice(0)) {
        await c.prisma.cutAllocationLog.deleteMany({ where: { productionInvoiceId } });
        await c.prisma.cutAllocation.deleteMany({ where: { productionInvoiceId } });
        await c.prisma.workstation.update({ where: { id: machineId }, data: { isActive: false } });
        await c.prisma.productionOrder.updateMany({
          where: { id: { in: await c.orderIdsOf(productionInvoiceId) } },
          data: { floorStage: 'FINISHED' },
        });
      }
    });

    /** Lệnh 2 mã, 10 cây, đang chạy ở xưởng, sắt còn trong kho Phôi; `pull` = một máy cắt rảnh tự kéo việc. */
    const onFloor = async () => {
      const b = await c.mkBatch({ skus: 2, qty: 5 });
      await c.opening({
        materialId: b.materialId,
        qty: 10,
        stockLengthMm: 6000,
        warehouseId: c.wa.phoiWhId,
      });
      const { piId } = await c.approvedInvoice(b);
      await c.prisma.productionOrder.updateMany({
        where: { id: { in: await c.orderIdsOf(piId) } },
        data: { floorStage: 'ACTIVE', floorStartedAt: new Date() },
      });
      const machine = await c.prisma.workstation.create({
        data: {
          code: c.w.code('NBCMC'),
          name: c.w.code('May tu dong'),
          stage: 'PHOI',
          kind: 'CUT',
          qrToken: c.w.code('NBCQR'),
          workshopId: c.wa.id,
          cutMachineType: 'tu_dong',
        },
      });
      running.push({ piId, machineId: machine.id });
      const pull = () =>
        alerts().tryAutoPull(c.wa.id, [machine.id.toString()], new CutSnapshotCache());
      return { b, piId, pull };
    };
    /** Bước báo thủ kho sau khi QLSX tự tay chia lệnh cho máy. */
    const allocatedByHand = async (piId: bigint) => {
      const gaps = await c.app
        .get(CutAllocationService, { strict: false })
        .steelGapsByPi(c.wa.id, new CutSnapshotCache());
      await c.app.get(CutAllocationFollowUpService, { strict: false }).afterAllocated({
        workshopId: c.wa.id,
        orders: [
          {
            productionInvoiceId: piId.toString(),
            piCode: 'LENH',
            steelGaps: gaps.get(piId.toString())!,
          },
        ],
        source: 'MANUAL',
      });
    };

    it('máy cắt rảnh không tự kéo lệnh; nhập xong mới kéo', async () => {
      const { b, piId, pull } = await onFloor();
      await cancelSku(b.itemIds[0]);
      expect(await c.markOf(piId)).not.toBeNull();
      expect(await pull()).toBe(false);

      await c.importOk(reimport(b, piId));
      expect(await pull()).toBe(true);
    });

    it('lệnh đã chia cho máy: tin giục thủ kho xuất sắt đóng lại; nhập xong mới giục theo bảng mới', async () => {
      const { b, piId, pull } = await onFloor();
      expect(await pull()).toBe(true);
      expect(await openPullNotice(piId)).toEqual([expect.stringContaining('10 cây')]);

      await cancelSku(b.itemIds[0]);
      expect(await openPullNotice(piId)).toEqual([]);
      await reconcile();
      await allocatedByHand(piId);
      expect(await openPullNotice(piId)).toEqual([]);

      await c.importOk(reimport(b, piId));
      expect(await pull()).toBe(true);
      await reconcile();
      expect(await openPullNotice(piId)).toEqual([expect.stringContaining('5 cây')]);
    });

    /** Lệnh ở xưởng A, sắt có sẵn trong kho A, vừa đổi sang xưởng B (cũng nhập từ tool). */
    const movedToB = async () => {
      const b = await c.mkBatch({ qty: 10 });
      await c.opening({
        materialId: b.materialId,
        qty: 10,
        stockLengthMm: 6000,
        warehouseId: c.wa.phoiWhId,
      });
      const { piId } = await c.approvedInvoice(b);
      await moveToB(piId);
      await c.prisma.productionInvoice.update({
        where: { id: piId },
        data: { cuttingRecheckRequired: false },
      });
      return { b, piId };
    };
    const moveToB = (piId: bigint) =>
      c.invoices.changeWorkshop(piId.toString(), c.wb.id.toString(), 'đổi xưởng', c.users.admin);

    it('sắt của lệnh đang trên phiếu chuyển sang xưởng mới: đợi kho nhận xong mới đổi bảng được', async () => {
      const transfers = c.app.get(WarehouseTransfersService, { strict: false });
      const { b, piId } = await movedToB();
      const slip = await transfers.createWorkshopMove(
        piId.toString(),
        c.wa.phoiWhId.toString(),
        'STEEL',
        null,
        c.users.admin,
      );
      await c.reimport.mark(piId, 'Định mức vừa đổi');
      const payload = {
        ...reimport(b, piId, exactFiles(10, 10, 5850)),
        workshopId: c.wb.id.toString(),
      };

      const waiting = await c.preview('statsB', payload);
      expect([waiting.status, messageOf(waiting)]).toEqual([
        409,
        expect.stringContaining(`phiếu kho ${slip.code} đang chờ ký`) as string,
      ]);

      await transfers.confirm(slip.id, { signedSlipUrls: [SLIP_URL] }, c.users.admin, null);
      await c.importOk(payload, 'statsB');
      expect(await c.markOf(piId)).toBeNull();
    });

    it('đổi xưởng đúng lúc đang duyệt bảng nhập lại: không dùng bảng của xưởng cũ, dấu còn để xưởng mới nhập', async () => {
      const b = await c.mkBatch({ qty: 10 });
      const { piId, planId } = await c.approvedInvoice(b);
      await c.reimport.mark(piId, 'Định mức vừa đổi');
      const payload = reimport(b, piId, exactFiles(10, 10, 5850));
      const { checkHash } = dataOf<{ checkHash: string }>(await c.preview('statsA', payload));
      // Bước tra cứu ngoài giao dịch của approve(), chạy sau khi bảng đã lưu.
      const lookup = c.cutting as unknown as {
        findConflictingStockLengthReason: (...args: unknown[]) => Promise<string | null>;
      };
      const real = lookup.findConflictingStockLengthReason.bind(c.cutting);
      const spy = jest
        .spyOn(lookup, 'findConflictingStockLengthReason')
        .mockImplementationOnce(async (...args) => {
          await moveToB(piId);
          return real(...args);
        });
      const res = await c.save('statsA', { ...payload, checkHash });
      spy.mockRestore();

      expect([res.status, messageOf(res)]).toEqual([
        409,
        expect.stringContaining('Lệnh vừa đổi sau khi nhập bảng cắt này') as string,
      ]);
      expect((await c.planOf(planId.toString())).status).toBe('APPROVED');
      expect((await c.buyLines(b.materialId)).map((l) => l.length)).not.toContain(5850);
      expect(await c.markOf(piId)).not.toBeNull();
    });
  });

  describe('lệnh lập từ bảng nhập bị trả về', () => {
    it.each<[string, string, (piId: bigint) => Promise<unknown>]>([
      [
        'KHSX trả lệnh',
        'KHSX trả lệnh: sai xưởng.',
        (piId) => c.invoices.returnUnsentByPlanner(piId.toString(), 'sai xưởng.', c.users.khsx),
      ],
      [
        'Sếp từ chối',
        'Sếp từ chối: chưa làm',
        async (piId) => {
          await c.sendToBoss(piId);
          await c.invoices.rejectBatch(piId.toString(), 'chưa làm', c.users.boss);
        },
      ],
    ])(
      '%s: người nhập nhận tin kèm lý do, bảng ghi "Bị trả lại"',
      async (_who, reason, giveBack) => {
        const b = await c.mkBatch({ skus: 2, qty: 5 });
        const { id } = await c.importOk(c.payloadFor(b, exactFiles(10)));
        await giveBack(await c.createInvoice(b, id));

        const history = dataOf<{ id: string; status: string; returnReason: string | null }[]>(
          await c.http('statsA', 'get', '/cutting-imports'),
        );
        expect(history.find((row) => row.id === id)).toMatchObject({
          status: 'RETURNED',
          returnReason: reason,
        });
        const [notice, ...more] = await c.notices('CUTTING_DRAFT_RETURNED', id);
        expect(more).toEqual([]);
        expect(notice.message).toBe(
          `Lý do: ${reason.replace(/\.$/, '')}. Vào "Nhập bảng cắt" nhập lại.`,
        );
        expect(notice.recipients.map((r) => [r.userId, r.resolvedAt])).toEqual([
          [c.users.statsA, null],
        ]);
      },
    );
  });

  it('xưởng về ERP tự tính: thống kê vẫn biết còn bảng treo để vào xoá', async () => {
    const statusOf = async (who: Who) =>
      dataOf<{ canImport: boolean; openCount: number }>(
        await c.http(who, 'get', '/cutting-imports/status'),
      );
    const [a, b] = [await statusOf('statsA'), await statusOf('statsB')];
    const { id } = await c.importOk(
      c.payloadFor(await c.mkBatch({ qty: 5 }), exactFiles(5)),
      'statsA',
    );
    await c.setSources({});
    expect(await statusOf('statsA')).toMatchObject({
      canImport: false,
      openCount: a.openCount + 1,
    });
    expect((await statusOf('statsB')).openCount).toBe(b.openCount);
    expect((await statusOf('khsx')).openCount).toBe(0);

    await c.http('statsA', 'delete', `/cutting-imports/${id}`);
    expect((await statusOf('statsA')).openCount).toBe(a.openCount);
  });
});
