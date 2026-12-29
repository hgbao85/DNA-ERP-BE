import { PrismaServiceType } from '../../prisma/prisma.service';
import { WorkshopMoveService } from './workshop-move.service';

const dec = (n: number) => ({ toNumber: () => n });

// Đổi xưởng (nghiệp vụ 09-10/11/2026, IT 10/11): đổi nơi nhận dòng mua chưa về, kế hoạch chuyển hàng đang giữ, chuyển giữ chỗ.
describe('WorkshopMoveService', () => {
  const phoiPA = {
    id: 1n,
    code: 'phoi-son-han',
    name: 'Kho Phôi Phú An',
    kind: 'PHOI',
    workshopId: 10n,
  };
  const hanPA = {
    id: 6n,
    code: 'phoi-son-han-han-pa',
    name: 'Kho Hàn Phú An',
    kind: 'HAN',
    workshopId: 10n,
  };
  const phoiPHA = {
    id: 7n,
    code: 'phoi-son-han-phoi-pha',
    name: 'Kho Phôi Phước An',
    kind: 'PHOI',
    workshopId: 20n,
  };
  const hanPHA = {
    id: 8n,
    code: 'phoi-son-han-han-pha',
    name: 'Kho Hàn Phước An',
    kind: 'HAN',
    workshopId: 20n,
  };
  const pk = {
    id: 2n,
    code: 'vat-tu-tp',
    name: 'Kho Phụ kiện',
    kind: 'PHU_KIEN',
    workshopId: null,
  };
  const all = [phoiPA, hanPA, phoiPHA, hanPHA, pk];

  let prisma: Record<string, Record<string, jest.Mock>>;
  let notifications: { emit: jest.Mock; resolve: jest.Mock };
  let segmentStock: { transferOrderHoldings: jest.Mock };
  let service: WorkshopMoveService;

  beforeEach(() => {
    prisma = {
      purchaseProposalItem: { findMany: jest.fn().mockResolvedValue([]), update: jest.fn() },
      warehouse: {
        findMany: jest.fn(({ where }: { where: { code: { in: string[] } } }) =>
          Promise.resolve(all.filter((w) => where.code.in.includes(w.code))),
        ),
        findFirst: jest.fn(({ where }: { where: { kind: string; workshopId?: bigint } }) =>
          Promise.resolve(
            all.find(
              (w) =>
                w.kind === where.kind &&
                (where.workshopId === undefined || w.workshopId === where.workshopId),
            ) ?? null,
          ),
        ),
        findUnique: jest.fn(({ where }: { where: { id?: bigint; code?: string } }) =>
          Promise.resolve(all.find((w) => w.id === where.id || w.code === where.code) ?? null),
        ),
      },
      productionInvoiceItem: {
        // Lệnh 500 nay ở Phước An.
        findFirst: jest.fn().mockResolvedValue({ workshopId: 20n }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      productionInvoice: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue({ cuttingRecheckRequired: false }),
      },
      stockReservation: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
        create: jest.fn(),
      },
      warehouseTransferItem: { findMany: jest.fn().mockResolvedValue([]) },
    };
    notifications = { emit: jest.fn().mockResolvedValue(undefined), resolve: jest.fn() };
    segmentStock = {
      transferOrderHoldings: jest
        .fn()
        .mockResolvedValue({ movedQty: 0, droppedQty: 0, reservationCount: 0 }),
    };
    service = new WorkshopMoveService(
      prisma as unknown as PrismaServiceType,
      notifications as never,
      segmentStock as never,
    );
  });

  it('afterWorkshopChanged: dòng mua chưa về ở kho Phôi/Hàn xưởng cũ đổi sang kho cùng loại xưởng mới; báo người mua sau commit', async () => {
    prisma.purchaseProposalItem.findMany.mockResolvedValue([
      // Sắt: kho mặc định Phôi PA -> Phôi PhA (ghi receiveWarehouseCode).
      {
        id: 1n,
        receiveWarehouseCode: null,
        material: { code: 'SAT-1', buyerId: 'b1', warehouseId: 1n, warehouse: phoiPA },
      },
      // Đang ghi đè Hàn PA (vật tư hàn) -> Hàn PhA.
      {
        id: 2n,
        receiveWarehouseCode: 'phoi-son-han-han-pa',
        material: { code: 'HAN-1', buyerId: 'b2', warehouseId: 6n, warehouse: hanPA },
      },
      // Kho Phụ kiện: không đổi.
      {
        id: 3n,
        receiveWarehouseCode: null,
        material: { code: 'PK-1', buyerId: 'b1', warehouseId: 2n, warehouse: pk },
      },
    ]);
    const notify = await service.afterWorkshopChanged(prisma as never, 500n, 20n, 'qlsx');
    expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
      where: { id: 1n },
      data: { receiveWarehouseCode: 'phoi-son-han-phoi-pha' },
    });
    expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
      where: { id: 2n },
      data: { receiveWarehouseCode: 'phoi-son-han-han-pha' },
    });
    expect(prisma.purchaseProposalItem.update).toHaveBeenCalledTimes(2);
    expect(notifications.emit).not.toHaveBeenCalled();
    await notify();
    expect(notifications.emit).toHaveBeenCalledWith(
      'PURCHASE_RECEIVE_WAREHOUSE_CHANGED',
      expect.objectContaining({
        // 1 thông báo / lệnh (04/12/2026): khoá để tự đóng khi lệnh hết dòng mua chưa về + để đổi xưởng lần 2 gộp vào tin đang mở.
        dedupeKey: 'PURCHASE_RECEIVE_WAREHOUSE_CHANGED:500',
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
        params: expect.objectContaining({ count: 2, buyerIds: ['b1', 'b2'] }),
      }),
    );
  });

  describe('tồn đoạn theo lệnh (13/11/2026)', () => {
    const env = process.env.SEGMENT_STOCK_ENABLED;
    afterEach(() => {
      if (env === undefined) delete process.env.SEGMENT_STOCK_ENABLED;
      else process.env.SEGMENT_STOCK_ENABLED = env;
    });

    it('bật công tắc: chuyển đoạn còn giữ của lệnh sang kho Phôi xưởng mới trong transaction đổi xưởng', async () => {
      process.env.SEGMENT_STOCK_ENABLED = 'true';
      await service.afterWorkshopChanged(prisma as never, 500n, 20n, 'qlsx');
      expect(segmentStock.transferOrderHoldings).toHaveBeenCalledWith(
        prisma,
        expect.objectContaining({
          productionInvoiceId: 500n,
          toWarehouseId: phoiPHA.id,
          actorId: 'qlsx',
        }),
      );
    });

    it('tắt công tắc: không đụng tồn đoạn', async () => {
      process.env.SEGMENT_STOCK_ENABLED = 'false';
      await service.afterWorkshopChanged(prisma as never, 500n, 20n, 'qlsx');
      expect(segmentStock.transferOrderHoldings).not.toHaveBeenCalled();
    });
  });

  it('lỗi C: dòng mua tồn chung (sharedPool) không bị chuyển kho theo lệnh - truy vấn loại sharedPool', async () => {
    await service.afterWorkshopChanged(prisma as never, 500n, 20n, 'qlsx');
    const args = (
      prisma.purchaseProposalItem.findMany.mock.calls[0] as [{ where: Record<string, unknown> }]
    )[0];
    expect(args.where).toMatchObject({ sharedPool: false });
  });

  it('afterWorkshopChanged: kho cũ có cả Sắt lẫn Vật tư khác -> 1 thông báo cho kho đó, đếm đủ dòng 2 nhóm (tổng duyệt 11/11)', async () => {
    prisma.purchaseProposalItem.findMany.mockResolvedValue([]);
    const plan = (part: 'STEEL' | 'OTHER', lines: number, recheckPending: boolean) => ({
      productionInvoiceId: '500',
      part,
      lenhCode: 'PBD-1',
      fromWarehouseId: '1',
      fromWarehouseCode: 'phoi-son-han',
      fromWarehouseName: 'Kho Phôi Phú An',
      toWarehouseId: '7',
      toWarehouseCode: 'phoi-son-han-phoi-pha',
      toWarehouseName: 'Kho Phôi Phước An',
      recheckPending,
      lines: Array.from({ length: lines }, (_, i) => ({
        materialId: String(i),
        materialCode: 'X',
        materialName: 'X',
        unit: 'cây',
        stockLengthMm: 0,
        spec: '',
        qty: 1,
      })),
    });
    jest
      .spyOn(service, 'getPlans')
      .mockResolvedValue([plan('STEEL', 2, true), plan('OTHER', 1, false)]);
    const notify = await service.afterWorkshopChanged(prisma as never, 500n, 20n, 'qlsx');
    await notify();
    const calls = (notifications.emit.mock.calls as unknown[][]).filter(
      (c) => c[0] === 'WORKSHOP_MOVE_NEEDED',
    );
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toEqual(
      expect.objectContaining({
        dedupeKey: 'WORKSHOP_MOVE_NEEDED:500:1',
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
        params: expect.objectContaining({
          count: 3,
          steelCount: 2,
          otherCount: 1,
          steelWaiting: true,
        }),
      }),
    );
  });

  describe('notifyOutsourceMovesNeeded (Phú Tài 14/12/2026)', () => {
    const ptPlan = {
      productionInvoiceId: '600',
      part: 'STEEL' as const,
      lenhCode: 'PT-1317',
      fromWarehouseId: '1',
      fromWarehouseCode: 'phoi-son-han',
      fromWarehouseName: 'Kho Phôi Phú An',
      toWarehouseId: '297',
      toWarehouseCode: 'phoi-son-han-phoi-pt',
      toWarehouseName: 'Kho Phôi Phú Tài',
      recheckPending: false,
      lines: [
        {
          materialId: '34',
          materialCode: 'SAT-002',
          materialName: 'X',
          unit: 'cây',
          stockLengthMm: 6000,
          spec: '',
          qty: 16,
        },
        {
          materialId: '35',
          materialCode: 'SAT-003',
          materialName: 'X',
          unit: 'cây',
          stockLengthMm: 6000,
          spec: '',
          qty: 2,
        },
      ],
    };

    it('lệnh xưởng gia công ngoài có sắt giữ ở kho Phôi xưởng cấp -> nhắc thủ kho kho đó, câu "xưởng gia công ngoài", không kèm người thao tác', async () => {
      prisma.productionInvoiceItem.findFirst.mockResolvedValue({ id: 9n });
      const getPlans = jest.spyOn(service, 'getPlans').mockResolvedValue([ptPlan]);
      await service.notifyOutsourceMovesNeeded(600n);
      expect(prisma.productionInvoiceItem.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { productionInvoiceId: 600n, cancelledAt: null, workshop: { isOutsourced: true } },
        }),
      );
      expect(getPlans).toHaveBeenCalledWith(prisma, { productionInvoiceId: 600n });
      expect(notifications.emit).toHaveBeenCalledTimes(1);
      expect(notifications.emit).toHaveBeenCalledWith(
        'WORKSHOP_MOVE_NEEDED',
        expect.objectContaining({
          actorId: null,
          entityId: '600:1',
          dedupeKey: 'WORKSHOP_MOVE_NEEDED:600:1',
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
          params: expect.objectContaining({
            outsourced: true,
            count: 2,
            steelCount: 2,
            toWarehouseName: 'Kho Phôi Phú Tài',
            warehouseCodes: ['phoi-son-han'],
          }),
        }),
      );
    });

    it('lệnh xưởng thường -> không đọc kế hoạch, không nhắc', async () => {
      prisma.productionInvoiceItem.findFirst.mockResolvedValue(null);
      const getPlans = jest.spyOn(service, 'getPlans');
      await service.notifyOutsourceMovesNeeded(600n);
      expect(getPlans).not.toHaveBeenCalled();
      expect(notifications.emit).not.toHaveBeenCalled();
    });

    it('lệnh xưởng ngoài nhưng chưa có hàng phải chuyển -> không nhắc; lỗi đọc DB chỉ log, không ném', async () => {
      prisma.productionInvoiceItem.findFirst.mockResolvedValue({ id: 9n });
      jest.spyOn(service, 'getPlans').mockResolvedValue([]);
      await service.notifyOutsourceMovesNeeded(600n);
      expect(notifications.emit).not.toHaveBeenCalled();
      prisma.productionInvoiceItem.findFirst.mockRejectedValue(new Error('db down'));
      await expect(service.notifyOutsourceMovesNeeded(600n)).resolves.toBeUndefined();
    });
  });

  it('afterWorkshopChanged: đổi về xưởng có kho mặc định của vật tư -> bỏ ghi đè (null)', async () => {
    prisma.purchaseProposalItem.findMany.mockResolvedValue([
      {
        id: 1n,
        receiveWarehouseCode: 'phoi-son-han-phoi-pha',
        material: { code: 'SAT-1', buyerId: null, warehouseId: 1n, warehouse: phoiPA },
      },
    ]);
    await service.afterWorkshopChanged(prisma as never, 500n, 10n, 'qlsx');
    expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith({
      where: { id: 1n },
      data: { receiveWarehouseCode: null },
    });
  });

  it('getPlans: hàng đang giữ ở kho Phôi xưởng cũ, gộp theo vật tư + chiều dài, trừ phần trên phiếu chờ nhận', async () => {
    const res = (len: number, q: number) => ({
      productionInvoiceId: 500n,
      materialId: 33n,
      quantity: dec(q),
      consumedQty: dec(0),
      stockLengthMm: len,
      spec: '',
      warehouse: phoiPA,
      material: {
        code: 'SAT-1',
        name: 'Sắt hộp',
        unit: 'cây',
        materialGroup: { systemKey: 'STEEL_BAR' },
      },
    });
    prisma.stockReservation.findMany.mockResolvedValue([res(6000, 10), res(6000, 5), res(5850, 4)]);
    prisma.warehouseTransferItem.findMany.mockResolvedValue([
      {
        materialId: 33n,
        quantity: dec(3),
        stockLengthMm: 6000,
        spec: '',
        transfer: { productionInvoiceId: 500n, fromWarehouseId: 1n },
      },
    ]);
    const [plan] = await service.getPlans();
    expect(plan).toEqual(
      expect.objectContaining({
        fromWarehouseCode: 'phoi-son-han',
        toWarehouseCode: 'phoi-son-han-phoi-pha',
        recheckPending: false,
      }),
    );
    expect(plan.lines.map((l) => `${l.stockLengthMm}:${l.qty}`)).toEqual(['6000:12', '5850:4']);
    // 28/12: vật tư xuất dùng chung không đi theo phiếu đổi xưởng (hàng giữ có thể đã xuất chung hết).
    expect(prisma.stockReservation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ material: { sharedIssue: false } }) as object,
      }),
    );
  });

  it('getPlans: KHSX chưa bấm "Đã kiểm" phương án cắt -> recheckPending', async () => {
    prisma.stockReservation.findMany.mockResolvedValue([
      {
        productionInvoiceId: 500n,
        materialId: 33n,
        quantity: dec(5),
        consumedQty: dec(0),
        stockLengthMm: 6000,
        spec: '',
        warehouse: phoiPA,
        material: {
          code: 'SAT-1',
          name: 'Sắt hộp',
          unit: 'cây',
          materialGroup: { systemKey: 'STEEL_BAR' },
        },
      },
    ]);
    prisma.productionInvoice.findUnique.mockResolvedValue({ cuttingRecheckRequired: true });
    const [plan] = await service.getPlans();
    expect(plan.recheckPending).toBe(true);
  });

  it('getPlans: chưa "Đã kiểm" -> chỉ phần sắt bị chặn, vật tư khác cùng kho tách phiếu riêng chuyển ngay', async () => {
    const row = (code: string, materialId: bigint, systemKey: string | null) => ({
      productionInvoiceId: 500n,
      materialId,
      quantity: dec(5),
      consumedQty: dec(0),
      stockLengthMm: systemKey === 'STEEL_BAR' ? 6000 : 0,
      spec: '',
      warehouse: phoiPA,
      material: { code, name: code, unit: 'cái', materialGroup: systemKey ? { systemKey } : null },
    });
    prisma.stockReservation.findMany.mockResolvedValue([
      row('SAT-1', 33n, 'STEEL_BAR'),
      row('QH-1', 44n, 'OTHER'),
    ]);
    prisma.productionInvoice.findUnique.mockResolvedValue({ cuttingRecheckRequired: true });
    const plans = await service.getPlans();
    expect(
      plans.map(
        (p) => `${p.part}:${p.recheckPending}:${p.lines.map((l) => l.materialCode).join(',')}`,
      ),
    ).toEqual(['STEEL:true:SAT-1', 'OTHER:false:QH-1']);
    const other = await service.getPlans(undefined, { part: 'OTHER' });
    expect(other.map((p) => p.part)).toEqual(['OTHER']);
  });

  it('getPlans: giữ chỗ đã đúng kho xưởng hiện tại -> không có gì phải chuyển', async () => {
    prisma.stockReservation.findMany.mockResolvedValue([
      {
        productionInvoiceId: 500n,
        materialId: 33n,
        quantity: dec(5),
        consumedQty: dec(0),
        stockLengthMm: 6000,
        spec: '',
        warehouse: phoiPHA,
        material: { code: 'S', name: 'S', unit: 'cây' },
      },
    ]);
    expect(await service.getPlans()).toEqual([]);
  });

  it('moveReservationsInTx: chuyển nguyên dòng giữ chỗ; nhận thiếu thì tách - phần thiếu vẫn giữ ở kho cũ', async () => {
    prisma.stockReservation.findMany.mockResolvedValue([
      {
        id: 1n,
        quantity: dec(10),
        consumedQty: dec(0),
        materialId: 33n,
        refType: 'PRODUCTION_INVOICE',
        refId: '500',
        productionInvoiceId: 500n,
        note: null,
        createdById: null,
        stockLengthMm: 6000,
        spec: '',
      },
      {
        id: 2n,
        quantity: dec(5),
        consumedQty: dec(0),
        materialId: 33n,
        refType: 'PRODUCTION_INVOICE',
        refId: '500',
        productionInvoiceId: 500n,
        note: null,
        createdById: null,
        stockLengthMm: 6000,
        spec: '',
      },
    ]);
    await service.moveReservationsInTx(
      prisma as never,
      { productionInvoiceId: 500n, fromWarehouseId: 1n, toWarehouseId: 7n },
      [{ materialId: 33n, stockLengthMm: 6000, spec: '', qty: 12 }],
    );
    expect(prisma.stockReservation.update).toHaveBeenCalledWith({
      where: { id: 1n },
      data: { warehouseId: 7n },
    });
    expect(prisma.stockReservation.update).toHaveBeenCalledWith({
      where: { id: 2n },
      data: { quantity: 3 },
    });
    expect(prisma.stockReservation.create).toHaveBeenCalledWith({
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
      data: expect.objectContaining({
        warehouseId: 7n,
        quantity: 2,
        stockLengthMm: 6000,
        productionInvoiceId: 500n,
      }),
    });
  });

  describe('giữ chỗ theo kho (nhóm B 16/11): dòng có đuôi kho trong khoá đổi đuôi khi sang kho mới', () => {
    const keyed = (o: Record<string, unknown> = {}) => ({
      id: 3n,
      quantity: dec(20),
      consumedQty: dec(0),
      materialId: 40n,
      refType: 'CONSUMABLE_MATERIAL_PURCHASE',
      refId: '500',
      productionInvoiceId: 500n,
      note: null,
      createdById: null,
      stockLengthMm: 0,
      spec: '',
      idempotencyKey: 'CONSUMABLE_MATERIAL_PURCHASE:500:material:40:wh:1',
      ...o,
    });

    it('nhận đủ, kho mới chưa có dòng cùng nguồn: chuyển nguyên dòng và đổi khoá sang kho mới', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([keyed()]);
      await service.moveReservationsInTx(
        prisma as never,
        { productionInvoiceId: 500n, fromWarehouseId: 1n, toWarehouseId: 7n },
        [{ materialId: 40n, stockLengthMm: 0, spec: '', qty: 20 }],
      );
      expect(prisma.stockReservation.findUnique).toHaveBeenCalledWith({
        where: { idempotencyKey: 'CONSUMABLE_MATERIAL_PURCHASE:500:material:40:wh:7' },
      });
      expect(prisma.stockReservation.update).toHaveBeenCalledWith({
        where: { id: 3n },
        data: {
          warehouseId: 7n,
          idempotencyKey: 'CONSUMABLE_MATERIAL_PURCHASE:500:material:40:wh:7',
        },
      });
    });

    it('kho mới đã có dòng cùng nguồn (vd hàng mua về kho mới trước): cộng vào dòng đó, co dòng ở kho cũ', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([keyed()]);
      prisma.stockReservation.findUnique.mockResolvedValue({
        id: 9n,
        status: 'ACTIVE',
        quantity: dec(5),
        consumedQty: dec(0),
      });
      await service.moveReservationsInTx(
        prisma as never,
        { productionInvoiceId: 500n, fromWarehouseId: 1n, toWarehouseId: 7n },
        [{ materialId: 40n, stockLengthMm: 0, spec: '', qty: 12 }],
      );
      expect(prisma.stockReservation.update).toHaveBeenCalledWith({
        where: { id: 9n },
        data: { quantity: 17, status: 'ACTIVE', releasedAt: null },
      });
      expect(prisma.stockReservation.update).toHaveBeenCalledWith({
        where: { id: 3n },
        data: { quantity: 8 },
      });
      expect(prisma.stockReservation.create).not.toHaveBeenCalled();
    });

    it('nhận 1 phần, kho mới chưa có dòng: tách phần nhận sang dòng mới mang khoá kho mới', async () => {
      prisma.stockReservation.findMany.mockResolvedValue([keyed()]);
      await service.moveReservationsInTx(
        prisma as never,
        { productionInvoiceId: 500n, fromWarehouseId: 1n, toWarehouseId: 7n },
        [{ materialId: 40n, stockLengthMm: 0, spec: '', qty: 15 }],
      );
      expect(prisma.stockReservation.update).toHaveBeenCalledWith({
        where: { id: 3n },
        data: { quantity: 5 },
      });
      expect(prisma.stockReservation.create).toHaveBeenCalledWith({
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
        data: expect.objectContaining({
          warehouseId: 7n,
          quantity: 15,
          idempotencyKey: 'CONSUMABLE_MATERIAL_PURCHASE:500:material:40:wh:7',
        }),
      });
    });
  });
});
