import { ConflictException, ForbiddenException } from '@nestjs/common';
import { buildContext, buildFile } from '../../../../test/fixtures/cut-grid.fixture';
import {
  CuttingProposalStatus,
  CutPlanSource,
  Prisma,
  ProductionInvoiceStatus,
  ProductionOrderFloorStage,
  ProductionOrderStatus,
} from '../../../generated/prisma/client';
import { CuttingProposalsService } from '../cutting-proposals.service';
import { checkCutImport } from './cut-check.util';
import {
  CutImportService,
  historyStatus,
  IMPORT_FORBIDDEN_MESSAGE,
  selectReimportRow,
  storedKey,
} from './cut-import.service';
import { ImportOutdatedException, ISSUED_MESSAGE } from './cut-plan-source.util';
import { loadReimportPlan, ReimportPlan } from './cut-reimport-plan.util';

const MARKED = new Date('2026-12-26T08:00:00Z');
const PHU_AN = 1n;
const PHUOC_AN = 2n;
const WORKSHOPS = [
  { id: PHU_AN, code: 'PHU_AN', name: 'Phú An', isActive: true },
  { id: PHUOC_AN, code: 'PHUOC_AN', name: 'Phước An', isActive: true },
];
const PHUOC_AN_SOLVER =
  'Xưởng Phước An đang để ERP tự tính cắt - bật "Nhập từ tool" cho xưởng này ở Cấu hình hệ thống';

/** Bảng cắt đủ đúng nhu cầu của `buildContext()`: 10 cây 6000, dư 284 mm mỗi cây = hao 4,73 %. */
const FILES = [buildFile('f1', [{ patterns: [{ counts: [5, 6], bars: 10, offcut: 284 }] }])];
const { checkHash } = checkCutImport({ files: FILES, context: buildContext() });

function statsUser(workshopId: bigint | null, stages: string[] = ['PHOI']) {
  const workshop = WORKSHOPS.find((w) => w.id === workshopId) ?? null;
  return { statsStages: stages, workshopId, workshop, roles: [] };
}

/** `sourceByWorkshop` mặc định: chỉ Phú An nhập từ tool. */
function build(sourceByWorkshop: Record<string, string> = { PHU_AN: 'IMPORT' }) {
  const prisma = {
    user: { findUnique: jest.fn().mockResolvedValue(statsUser(null)) },
    systemConfig: {
      findUnique: jest.fn().mockResolvedValue({ cutPlanSourceByWorkshop: sourceByWorkshop }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({
        solverMachineByWorkshop: { PHU_AN: 'tu_dong' },
        solverMergeMaxSkus: 3,
        solverMergeWindowDays: 7,
      }),
    },
    workshop: {
      findMany: jest.fn().mockResolvedValue(WORKSHOPS),
      findUnique: jest.fn(({ where }: { where: { id: bigint } }) =>
        Promise.resolve(WORKSHOPS.find((w) => w.id === where.id) ?? null),
      ),
    },
    cuttingProposal: {
      findUnique: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({ id: 20n }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    cuttingProposalItem: { findMany: jest.fn().mockResolvedValue([]) },
    productionInvoice: {
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue([{ id: 3n, code: 'PI-1' }]),
    },
    productionInvoiceItem: { findMany: jest.fn().mockResolvedValue([]) },
    bomRevision: { findMany: jest.fn().mockResolvedValue([]) },
    issueSlip: { findMany: jest.fn().mockResolvedValue([]) },
    warehouseTransfer: { findMany: jest.fn().mockResolvedValue([]) },
    $executeRaw: jest.fn().mockResolvedValue(1),
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation((run: (tx: unknown) => unknown) => run(prisma));
  const proposals = {
    loadWaitingItemsContext: jest.fn().mockResolvedValue(null),
    buildPerSetDemandByRevision: jest.fn().mockResolvedValue(new Map()),
    prepareBatchDraftInTx: jest.fn(),
    saveSuccessInTx: jest.fn().mockResolvedValue(true),
    publishImportSaved: jest.fn(),
    approve: jest.fn(),
    notifyAutoApproveFailed: jest.fn(),
    closeApproveFailedNotice: jest.fn(),
    discardBatchSolve: jest.fn(),
    findOne: jest.fn(),
  };
  const contexts = {
    loadSteels: jest.fn(),
    build: jest.fn().mockResolvedValue({
      context: buildContext(),
      segmentSpecLookup: new Map([
        ['m15:600', 1n],
        ['m15:450', 2n],
      ]),
      segmentNames: new Map(),
      standardLengths: [6000],
      stockCells: [],
      stockWarehouseId: null,
    }),
  };
  const cutReimport = { listOpen: jest.fn().mockResolvedValue([]), closeFinished: jest.fn() };
  const notifications = { emit: jest.fn() };
  const service = new CutImportService(
    prisma as never,
    proposals as never,
    contexts as never,
    cutReimport as never,
    notifications as never,
    { get: () => 30 } as never,
  );
  return { prisma, proposals, contexts, cutReimport, notifications, service };
}

/** Bảng nhập lại chưa duyệt được: neo lệnh, không có dòng SKU. */
const reimportRow = {
  id: 9n,
  status: CuttingProposalStatus.DRAFT,
  source: CutPlanSource.IMPORT,
  requestedAt: MARKED,
  requestedById: 'u1',
  productionOrderId: null,
  productionInvoiceId: 3n,
  solverOptions: { workshopId: '1' },
  _count: { items: 0 },
};

const invoiceOf = (over: Record<string, unknown> = {}) => ({
  id: 3n,
  code: 'PI-1',
  status: ProductionInvoiceStatus.PRODUCING,
  isMerged: true,
  cutReimportAt: MARKED,
  _count: { steelIssues: 0 },
  items: [
    {
      workshopId: PHU_AN,
      cancelledAt: null,
      prodApprovalStatus: 'APPROVED',
      mfgProduct: { factoryCode: 'SKU-1', name: null },
      productionOrder: {
        id: 11n,
        status: ProductionOrderStatus.RELEASED,
        floorStage: ProductionOrderFloorStage.PENDING,
        bomRevisionId: 5n,
        quantity: 10,
      },
    },
  ],
  ...over,
});

/** SKU chờ lên lệnh. */
const waitingItem = (id: bigint, workshopId: bigint | null) => ({
  id,
  workshopId,
  mfgProductId: id * 100n,
  salesOrderItemId: null,
  quantity: 10,
  materialDeadline: null,
  mfgProduct: { factoryCode: `SKU-${id}`, name: null },
  salesOrder: { orderCode: 'DH-1' },
});

describe('CutImportService - quyền', () => {
  it('không phải thống kê Phôi: 403; status vẫn trả nơi lấy bảng cắt của từng xưởng', async () => {
    const { prisma, cutReimport, service } = build();
    prisma.user.findUnique.mockResolvedValue(statsUser(null, []));

    await expect(service.list('u1')).rejects.toThrow(IMPORT_FORBIDDEN_MESSAGE);
    await expect(service.status('u1')).resolves.toEqual({
      workshops: [
        { id: '1', code: 'PHU_AN', name: 'Phú An', source: 'IMPORT' },
        { id: '2', code: 'PHUOC_AN', name: 'Phước An', source: 'SOLVER' },
      ],
      canImport: false,
      reimportCount: 0,
      openCount: 0,
    });
    expect(cutReimport.listOpen).not.toHaveBeenCalled();
  });

  it('thống kê gắn xưởng không xoá được bảng của xưởng khác', async () => {
    const { prisma, proposals, service } = build();
    prisma.user.findUnique.mockResolvedValue(statsUser(PHU_AN));
    prisma.cuttingProposal.findUnique.mockResolvedValue({
      ...reimportRow,
      productionInvoiceId: null,
      solverOptions: { workshopId: '2' },
    });

    await expect(service.remove('u1', '9')).rejects.toThrow(ForbiddenException);
    expect(proposals.discardBatchSolve).not.toHaveBeenCalled();
  });

  it('xem lại bảng đã nhập: đúng xưởng thì được, xưởng khác 403, phương án ERP tính 404', async () => {
    const { prisma, proposals, service } = build();
    prisma.user.findUnique.mockResolvedValue(statsUser(PHU_AN));
    proposals.findOne.mockResolvedValue({ id: '9' });
    prisma.cuttingProposal.findUnique.mockResolvedValue(reimportRow);
    await expect(service.detail('u1', '9')).resolves.toEqual({ id: '9' });

    prisma.cuttingProposal.findUnique.mockResolvedValue({
      ...reimportRow,
      solverOptions: { workshopId: '2' },
    });
    await expect(service.detail('u1', '9')).rejects.toThrow(ForbiddenException);

    prisma.cuttingProposal.findUnique.mockResolvedValue({
      ...reimportRow,
      source: CutPlanSource.SOLVER,
    });
    await expect(service.detail('u1', '9')).rejects.toThrow('Không tìm thấy bảng cắt');
    expect(proposals.findOne).toHaveBeenCalledTimes(1);
  });
});

describe('CutImportService - mỗi xưởng một nơi lấy bảng cắt', () => {
  it.each([
    ['mọi xưởng', true, null],
    ['gắn xưởng nhập từ tool', true, PHU_AN],
    ['gắn xưởng ERP tự tính', false, PHUOC_AN],
  ])('thống kê %s: canImport = %s', async (_name, canImport, workshopId) => {
    const { prisma, service } = build();
    prisma.user.findUnique.mockResolvedValue(statsUser(workshopId));
    await expect(service.status('u1')).resolves.toMatchObject({ canImport });
  });

  it('không xưởng nào nhập từ tool thì không ai nhập được', async () => {
    await expect(build({}).service.status('u1')).resolves.toMatchObject({ canImport: false });
  });

  it('màn nhập chỉ có xưởng nhập từ tool; mã hàng còn mang xưởng của lệnh cũ bị trả lại vẫn chọn được', async () => {
    const { proposals, service } = build();
    proposals.loadWaitingItemsContext.mockResolvedValue({
      items: [waitingItem(1n, PHU_AN), waitingItem(2n, PHUOC_AN), waitingItem(3n, null)],
      itemsWithoutBom: new Set(),
    });

    const options = await service.options('u1');
    expect(options.workshops).toEqual([{ id: '1', name: 'Phú An', hasLaser: false }]);
    expect(options.items.map((i) => i.skuCode)).toEqual(['SKU-1', 'SKU-2', 'SKU-3']);
  });

  it('thống kê gắn xưởng ERP tự tính: màn nhập trống', async () => {
    const { prisma, proposals, service } = build();
    prisma.user.findUnique.mockResolvedValue(statsUser(PHUOC_AN));
    proposals.loadWaitingItemsContext.mockResolvedValue({
      items: [waitingItem(1n, PHUOC_AN), waitingItem(3n, null)],
      itemsWithoutBom: new Set(),
    });
    await expect(service.options('u1')).resolves.toMatchObject({ workshops: [], items: [] });
  });

  it('tự tìm mã hàng: tìm cả mã còn mang xưởng của lệnh cũ bị trả lại', async () => {
    const { prisma, proposals, contexts, service } = build();
    proposals.loadWaitingItemsContext.mockResolvedValue({
      items: [waitingItem(2n, PHUOC_AN)],
      itemsWithoutBom: new Set(),
    });
    prisma.bomRevision.findMany.mockResolvedValue([{ id: 5n, mfgProductId: 200n }]);
    const perSet = new Map([
      [600, 5],
      [450, 6],
    ]);
    proposals.buildPerSetDemandByRevision.mockResolvedValue(
      new Map([[5n, new Map([[15n, perSet]])]]),
    );
    contexts.loadSteels.mockResolvedValue([
      { materialId: '15', name: 'Sắt vuông 6zem', spec: '15' },
    ]);

    await expect(service.match('u1', { files: FILES })).resolves.toMatchObject({
      groups: [{ items: [{ productionInvoiceItemId: '2', quantity: 10 }], by: 'SEGMENTS' }],
      autoPick: 0,
    });
  });

  it('tự tìm mã hàng khi không có xưởng nào nhập từ tool trong phạm vi: 409', async () => {
    const { prisma, service } = build();
    prisma.user.findUnique.mockResolvedValue(statsUser(PHUOC_AN));
    await expect(service.match('u1', { files: FILES })).rejects.toThrow(
      new ConflictException(PHUOC_AN_SOLVER),
    );
    await expect(build({}).service.match('u1', { files: FILES })).rejects.toThrow(
      'Các xưởng đều đang để ERP tự tính cắt',
    );
  });

  it.each([
    ['bảng mới', { productionInvoiceItemIds: ['1'] }],
    ['bảng nhập lại', { productionInvoiceId: '3' }],
  ])('%s cho xưởng đang để ERP tự tính: xem trước và lưu đều 409', async (_name, target) => {
    const { prisma, service } = build();
    prisma.productionInvoice.findUnique.mockResolvedValue(invoiceOf());
    const body = { target, workshopId: '2', files: FILES, checkHash };

    const expected = new ConflictException(PHUOC_AN_SOLVER);
    await expect(service.preview('u1', body)).rejects.toThrow(expected);
    await expect(service.save('u1', 'abc', body)).rejects.toThrow(expected);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('xưởng ngoài phạm vi tài khoản: 403, kể cả khi xưởng đó đang để ERP tự tính', async () => {
    const { prisma, service } = build();
    prisma.user.findUnique.mockResolvedValue(statsUser(PHU_AN));
    const body = { target: { productionInvoiceItemIds: ['1'] }, workshopId: '2', files: FILES };
    await expect(service.preview('u1', body)).rejects.toThrow(ForbiddenException);
  });
});

describe('CutImportService - gửi lại cùng mã', () => {
  it('mã gắn theo người, thiếu mã thì 400', () => {
    expect(storedKey('u1', ' abc ')).toBe('import:u1:abc');
    expect(storedKey('u2', 'abc')).not.toBe(storedKey('u1', 'abc'));
    expect(() => storedKey('u1', undefined)).toThrow('Idempotency-Key');
  });

  it('đã lưu với mã này thì trả đúng bảng đó, kể cả khi xưởng đã về ERP tự tính', async () => {
    const { prisma, service } = build({});
    prisma.cuttingProposal.findUnique.mockResolvedValue({
      id: 7n,
      status: CuttingProposalStatus.DRAFT,
      productionOrderId: null,
      productionInvoiceId: null,
      solverOptions: {},
      _count: { items: 1 },
    });

    await expect(service.save('u1', 'abc', {})).resolves.toEqual({ id: '7', status: 'WAITING' });
    expect(prisma.cuttingProposal.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { idempotencyKey: 'import:u1:abc' } }),
    );
  });
});

describe('CutImportService - lưu bảng cho lệnh mới', () => {
  it('bảng chờ tạo lệnh; tin báo chỉ có số cây và hao, hao cao cũng không nhắc ngưỡng', async () => {
    const { prisma, proposals, notifications, service } = build();
    prisma.productionInvoiceItem.findMany.mockResolvedValue([waitingItem(1n, PHUOC_AN)]);
    proposals.prepareBatchDraftInTx.mockResolvedValue({
      items: [{ id: 1n, mfgProductId: 100n, quantity: 10 }],
      activeByProduct: new Map([[100n, 5n]]),
    });

    await expect(
      service.save('u1', 'abc', {
        target: { productionInvoiceItemIds: ['1'] },
        workshopId: '1',
        files: FILES,
        checkHash,
      }),
    ).resolves.toEqual({ id: '20', status: 'WAITING' });

    expect(proposals.approve).not.toHaveBeenCalled();
    const [type, event] = notifications.emit.mock.calls[0] as [
      string,
      { params: Record<string, unknown> },
    ];
    expect(type).toBe('CUTTING_DRAFT_READY');
    expect(event.params).toMatchObject({
      label: 'SKU-1',
      summary: 'Tổng 10 cây, hao hụt 4.73%',
      imported: true,
    });
  });
});

describe('CutImportService - lưu bảng nhập lại', () => {
  /** Giữ bảng vừa lưu trong bộ nhớ, để bước duyệt lỗi và gửi lại đọc đúng trạng thái đang có. */
  function buildReimport(invoice = invoiceOf()) {
    const all = build();
    const { prisma, proposals, service } = all;
    const saved: { status?: string; idempotencyKey?: string | null } = {};
    prisma.productionInvoice.findUnique.mockResolvedValue(invoice);
    prisma.cuttingProposal.create.mockImplementation(
      ({ data }: { data: { idempotencyKey: string } }) => {
        Object.assign(saved, { status: 'DRAFT', idempotencyKey: data.idempotencyKey });
        return Promise.resolve({ id: 20n });
      },
    );
    prisma.cuttingProposal.findUnique.mockImplementation(
      ({ where }: { where: { id?: bigint; idempotencyKey?: string } }) =>
        Promise.resolve(
          saved.status && (where.id === 20n || where.idempotencyKey === saved.idempotencyKey)
            ? { ...reimportRow, id: 20n, status: saved.status }
            : null,
        ),
    );
    prisma.cuttingProposal.updateMany.mockImplementation(
      ({ where, data }: { where: { id?: bigint }; data: object }) => {
        if (where.id === 20n) Object.assign(saved, data);
        return Promise.resolve({ count: 1 });
      },
    );
    proposals.approve.mockImplementation(() => {
      saved.status = 'APPROVED';
      return Promise.resolve();
    });
    const save = () =>
      service.save('u1', 'abc', {
        target: { productionInvoiceId: '3' },
        workshopId: '1',
        files: FILES,
        checkHash,
      });
    return { ...all, saved, save };
  }

  it.each([0, 1])(
    'hao cao vẫn duyệt ngay, hạ cả dòng mua đã ký (lệnh đang có %d bảng được duyệt)',
    async (approvedBefore) => {
      const { prisma, proposals, notifications, saved, save } = buildReimport();
      prisma.cuttingProposal.count.mockResolvedValue(approvedBefore);

      await expect(save()).resolves.toEqual({ id: '20', status: 'ORDERED' });
      expect(proposals.approve.mock.calls).toEqual([['20', 'u1', { lowerSignedOnDrop: true }]]);
      expect(saved.status).toBe('APPROVED');
      expect(notifications.emit).not.toHaveBeenCalled();
    },
  );

  it('lưu hao để xem, không kèm ngưỡng nào', async () => {
    const { proposals, save } = buildReimport();
    await save();
    const [, id, request, response, , , defaultWastePct, context] = proposals.saveSuccessInTx.mock
      .calls[0] as unknown[];
    expect([id, request]).toEqual([20n, { source: 'IMPORT', machine: 'laser' }]);
    expect(response).toMatchObject({
      summary: { waste_percentage: 4.73, any_over_threshold: false },
    });
    expect(defaultWastePct).toBeNull();
    expect(context).toEqual({ standardLengths: [6000] });
  });

  it('khoá lệnh xong mới đọc lại lệnh, bỏ bảng nhập lại chưa duyệt được trước đó rồi mới tạo bảng', async () => {
    const { prisma, save } = buildReimport();
    await save();
    const orderOf = (mock: jest.Mock) => mock.mock.invocationCallOrder;
    const locks = prisma.$executeRaw.mock.calls as [TemplateStringsArray, ...unknown[]][];
    expect(locks.map(([sql]) => sql.join('?').trim())).toEqual([
      expect.stringContaining('pg_advisory_xact_lock'),
      expect.stringContaining('FOR NO KEY UPDATE'),
    ]);
    const steps = [
      ...orderOf(prisma.$executeRaw),
      orderOf(prisma.productionInvoice.findUnique)[1],
      orderOf(prisma.cuttingProposal.updateMany)[0],
      orderOf(prisma.cuttingProposal.create)[0],
    ];
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
    expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith({
      where: { productionInvoiceId: 3n, source: 'IMPORT', status: 'DRAFT', items: { none: {} } },
      data: { status: 'SUPERSEDED' },
    });
  });

  it('lệnh đã xuất sắt: 409, dọn dấu cần nhập lại, không lưu gì', async () => {
    const { prisma, cutReimport, save } = buildReimport(invoiceOf({ _count: { steelIssues: 1 } }));
    await expect(save()).rejects.toThrow(ISSUED_MESSAGE);
    expect(cutReimport.closeFinished).toHaveBeenCalledWith(3n);
    expect(prisma.cuttingProposal.create).not.toHaveBeenCalled();
  });

  it('thủ kho xuất sắt chen vào ngay trước lúc khoá lệnh: không lưu gì', async () => {
    const { prisma, save } = buildReimport();
    prisma.productionInvoice.findUnique
      .mockResolvedValueOnce(invoiceOf())
      .mockResolvedValue(invoiceOf({ _count: { steelIssues: 1 } }));
    await expect(save()).rejects.toThrow(ISSUED_MESSAGE);
    expect(prisma.cuttingProposal.create).not.toHaveBeenCalled();
  });

  it.each([
    ['đã lập từ trước', 0],
    ['vừa lập ngay trước lúc khoá lệnh', 1],
  ])('phiếu xuất kho chờ ký %s: 409 kèm mã phiếu, không lưu gì', async (_name, emptyReads) => {
    const { prisma, cutReimport, save } = buildReimport();
    prisma.issueSlip.findMany.mockResolvedValue([{ code: 'XK-261229-001' }]);
    if (emptyReads) prisma.issueSlip.findMany.mockResolvedValueOnce([]);
    await expect(save()).rejects.toThrow('phiếu kho XK-261229-001 đang chờ ký');
    expect(prisma.issueSlip.findMany).toHaveBeenCalledTimes(emptyReads + 1);
    expect(prisma.cuttingProposal.create).not.toHaveBeenCalled();
    expect(cutReimport.closeFinished).not.toHaveBeenCalled();
  });

  it('bấm Lưu lần nữa khi lượt đầu đang duyệt: chờ và nhận đúng kết quả của lượt đầu', async () => {
    const { proposals, saved, save } = buildReimport();
    let finishApprove = () => {};
    const approving = new Promise<void>((started) => {
      proposals.approve.mockImplementation(() => {
        started();
        return new Promise<void>((done) => {
          finishApprove = () => {
            saved.status = 'APPROVED';
            done();
          };
        });
      });
    });
    const first = save();
    await approving;
    const again = save();
    finishApprove();
    await expect(Promise.all([first, again])).resolves.toEqual([
      { id: '20', status: 'ORDERED' },
      { id: '20', status: 'ORDERED' },
    ]);
    expect(proposals.approve).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['lệnh vừa đổi', 'giữ dấu', invoiceOf(), 0],
    ['lệnh vừa xuất sắt', 'dọn dấu', invoiceOf({ _count: { steelIssues: 1 } }), 1],
  ])(
    '%s trong lúc duyệt: bỏ bảng và mã gửi lại, %s cần nhập lại',
    async (_name, _mark, invoiceAfter, closed) => {
      const { prisma, proposals, cutReimport, saved, save } = buildReimport();
      proposals.approve.mockImplementation(() => {
        prisma.productionInvoice.findUnique.mockResolvedValue(invoiceAfter);
        return Promise.reject(new ImportOutdatedException('Bảng đã cũ'));
      });
      await expect(save()).rejects.toThrow('Bảng đã cũ');
      expect(saved).toEqual({ status: 'SUPERSEDED', idempotencyKey: null });
      expect(cutReimport.closeFinished).toHaveBeenCalledTimes(closed);
      expect(proposals.notifyAutoApproveFailed).not.toHaveBeenCalled();
    },
  );

  it('người khác lưu bảng mới hơn trong lúc duyệt: báo bảng đã bị bỏ', async () => {
    const { proposals, saved, save } = buildReimport();
    proposals.approve.mockImplementation(() => {
      saved.status = 'SUPERSEDED';
      return Promise.reject(new ConflictException('chỉ DRAFT mới duyệt được'));
    });
    await expect(save()).rejects.toThrow('Bảng cắt vừa lưu đã bị bỏ');
    expect(saved.idempotencyKey).toBeNull();
    expect(proposals.notifyAutoApproveFailed).not.toHaveBeenCalled();
  });

  it.each([
    [
      'lỗi có câu rõ, lệnh đang có bảng cũ',
      'Đoạn dư vừa bị lệnh khác lấy. Sửa',
      new ConflictException('Đoạn dư vừa bị lệnh khác lấy'),
      1,
    ],
    [
      'lỗi hệ thống, lệnh chưa có bảng nào',
      'do lỗi hệ thống. Không cần nhập lại',
      new Error('mất kết nối'),
      0,
    ],
  ])(
    'duyệt bị %s: giữ bảng, báo Admin đúng tình trạng, gửi lại thì ra NOT_APPLIED',
    async (_n, message, error, approvedBefore) => {
      const { prisma, proposals, saved, save } = buildReimport();
      prisma.cuttingProposal.count.mockResolvedValue(approvedBefore);
      proposals.approve.mockRejectedValue(error);
      await expect(save()).rejects.toThrow(message);
      expect(saved.status).toBe('DRAFT');
      expect(proposals.notifyAutoApproveFailed).toHaveBeenCalledWith(20n, error, {
        oldPlanKept: approvedBefore > 0,
      });
      await expect(save()).resolves.toEqual({ id: '20', status: 'NOT_APPLIED' });
    },
  );
});

describe('CutImportService - bảng đã nhập', () => {
  const { DRAFT, APPROVED, SUPERSEDED } = CuttingProposalStatus;
  const anchored = { ...reimportRow, solverOptions: {} };
  const loose = { ...anchored, productionInvoiceId: null };

  it.each([
    ['WAITING', 'chưa neo lệnh', { ...loose, _count: { items: 1 } }],
    ['ORDERED', 'lệnh mới chờ Sếp duyệt', { ...anchored, _count: { items: 1 } }],
    ['ORDERED', 'đang dùng', { ...anchored, status: APPROVED }],
    ['NOT_APPLIED', 'nhập lại cho cả lệnh, chưa duyệt được', anchored],
    ['NOT_APPLIED', 'nhập lại cho 1 mã, chưa duyệt được', { ...loose, productionOrderId: 11n }],
    ['RETURNED', 'trả lại', { ...loose, status: SUPERSEDED, solverOptions: { returnReason: 'x' } }],
    ['REPLACED', 'đã có bảng khác thay', { ...anchored, status: SUPERSEDED }],
  ])('trạng thái %s: %s', (expected, _name, row) => {
    expect(historyStatus(row)).toBe(expected);
  });

  it('danh sách: hao lấy từ phương án đã lưu; chỉ xoá được bảng chưa dùng của mình', async () => {
    const { prisma, service } = build();
    const row = (id: bigint, over: object = {}) => ({
      ...reimportRow,
      id,
      requestedBy: { firstName: 'B', lastName: 'A', username: 'ab' },
      productionOrder: null,
      importInfo: { workshopName: 'Phú An', fileNames: ['a.xlsx'], items: [], extraSegments: 4 },
      totalBarsAll: 14,
      wastePercentage: new Prisma.Decimal('1.83'),
      ...over,
    });
    prisma.cuttingProposal.findMany.mockResolvedValue([
      row(1n, { productionInvoiceId: null }),
      row(2n),
      row(3n, { status: APPROVED }),
      row(4n, { status: SUPERSEDED, wastePercentage: null }),
      row(5n, { requestedById: 'u2' }),
    ]);

    const rows = await service.list('u1');
    expect(rows.map((r) => [r.id, r.status, r.wastePct, r.canDelete])).toEqual([
      ['1', 'WAITING', 1.83, true],
      ['2', 'NOT_APPLIED', 1.83, true],
      ['3', 'ORDERED', 1.83, false],
      ['4', 'REPLACED', 0, false],
      ['5', 'NOT_APPLIED', 1.83, false],
    ]);
    expect(rows[1]).toMatchObject({
      createdByName: 'A B',
      workshopName: 'Phú An',
      invoiceCode: 'PI-1',
      totalBars: 14,
      extraSegments: 4,
    });
  });

  it('xoá được bảng nhập lại chưa duyệt được (đóng tin báo kẹt), không xoá được bảng đã lên lệnh', async () => {
    const { prisma, proposals, service } = build();
    prisma.cuttingProposal.findUnique.mockResolvedValue(reimportRow);
    await service.remove('u1', '9');
    expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledWith({
      where: { id: 9n, status: DRAFT },
      data: { status: SUPERSEDED },
    });
    expect(proposals.closeApproveFailedNotice).toHaveBeenCalledWith(reimportRow);

    prisma.cuttingProposal.findUnique.mockResolvedValue({ ...reimportRow, _count: { items: 1 } });
    await expect(service.remove('u1', '9')).rejects.toThrow('đã lên lệnh');
    expect(prisma.cuttingProposal.updateMany).toHaveBeenCalledTimes(1);
    expect(proposals.closeApproveFailedNotice).toHaveBeenCalledTimes(1);
  });

  it('xoá bảng chờ KHSX tạo lệnh: thả mã hàng qua đường xoá chung, nói rõ là bảng nhập', async () => {
    const { prisma, proposals, service } = build();
    prisma.cuttingProposal.findUnique.mockResolvedValue({ ...loose, _count: { items: 1 } });
    await service.remove('u1', '9');
    expect(proposals.discardBatchSolve).toHaveBeenCalledWith('9', { imported: true });
  });

  it('bảng nhập lại chưa duyệt được không phải phương án tính trước của lệnh', async () => {
    const rows = [
      { id: 1n, status: APPROVED, requestedAt: MARKED, items: 2 },
      { id: 9n, status: DRAFT, requestedAt: new Date(), items: 0 },
    ];
    const findFirst = jest.fn(({ where }: { where: { items?: { some?: object } } }) =>
      Promise.resolve(
        [...rows].reverse().find((r) => (where.items?.some ? r.items > 0 : true)) ?? null,
      ),
    );
    const service = new CuttingProposalsService(
      { cuttingProposal: { findFirst } } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(service.findPreSolvedForInvoice(3n)).resolves.toMatchObject({ id: 1n });
  });
});

describe('phần cần nhập lại của lệnh', () => {
  const order = (id: bigint, extra: Record<string, unknown> = {}) => ({
    workshopId: PHU_AN,
    cancelledAt: null,
    mfgProduct: { factoryCode: `SKU-${id}`, name: null },
    productionOrder: {
      id,
      status: ProductionOrderStatus.RELEASED,
      floorStage: ProductionOrderFloorStage.PENDING,
      bomRevisionId: 5n,
      quantity: 10,
      ...extra,
    },
  });
  const proposal = (orderId: bigint | null, piId: bigint | null, requestedAt: string) => ({
    productionOrderId: orderId,
    productionInvoiceId: piId,
    status: CuttingProposalStatus.APPROVED,
    requestedAt: new Date(requestedAt),
    totalBarsAll: 8,
  });
  const invoice = (isMerged: boolean, extraItems: unknown[] = []) =>
    invoiceOf({
      status: ProductionInvoiceStatus.PLANNING,
      isMerged,
      items: [
        order(11n),
        order(12n),
        order(13n, { floorStage: ProductionOrderFloorStage.FINISHED }),
        ...extraItems,
      ],
    });
  const load = async (isMerged: boolean, proposals: unknown[], extraItems: unknown[] = []) => {
    const db = {
      productionInvoice: { findUnique: jest.fn().mockResolvedValue(invoice(isMerged, extraItems)) },
      cuttingProposal: { findMany: jest.fn().mockResolvedValue(proposals) },
      issueSlip: { findMany: jest.fn().mockResolvedValue([]) },
      warehouseTransfer: { findMany: jest.fn().mockResolvedValue([]) },
    };
    return (await loadReimportPlan(db as never, 3n)) as ReimportPlan;
  };

  it('lệnh gộp: 1 phần neo cả lệnh, bỏ lệnh đã Kết thúc', async () => {
    const plan = await load(true, []);
    expect(plan.rows).toHaveLength(1);
    expect(plan.rows[0].orders.map((o) => o.orderId)).toEqual([11n, 12n]);
    expect(selectReimportRow(plan, { productionInvoiceId: '3' })).toBe(plan.rows[0]);
    expect(() => selectReimportRow(plan, { productionOrderId: '11' })).toThrow('không nhập lại');
  });

  it('lệnh gộp còn mã đã duyệt chưa có lệnh sản xuất: chặn, vì bảng mới sẽ thiếu sắt của mã đó', async () => {
    const lost = { ...order(14n), productionOrder: null, prodApprovalStatus: 'APPROVED' };
    const merged = await load(true, [], [lost, { ...lost, cancelledAt: MARKED }]);
    expect(merged.skusWithoutOrder).toEqual(['SKU-14']);
    expect(() => selectReimportRow(merged, { productionInvoiceId: '3' })).toThrow(
      'SKU-14 đã duyệt nhưng chưa có lệnh sản xuất',
    );
    // Lệnh thường mỗi mã một bảng cắt riêng nên mã khác không vướng.
    const split = await load(false, [], [lost]);
    expect(selectReimportRow(split, { productionOrderId: '11' })).toBe(split.rows[0]);
  });

  it('lệnh thường: mỗi lệnh sản xuất 1 phần; bảng duyệt sau lúc đánh dấu là xong phần đó', async () => {
    const plan = await load(false, [
      proposal(11n, null, '2026-12-26T09:00:00Z'),
      proposal(12n, null, '2026-12-25T09:00:00Z'),
    ]);
    expect(plan.rows.map((r) => [r.done, r.currentBars])).toEqual([
      [true, 8],
      [false, 8],
    ]);
    expect(() => selectReimportRow(plan, { productionOrderId: '11' })).toThrow('đã có bảng cắt');
  });

  it('bảng nhập lại chưa duyệt được không tính là xong, số cây vẫn là của bảng đang dùng', async () => {
    const failed = {
      ...proposal(null, 3n, '2026-12-26T09:00:00Z'),
      status: CuttingProposalStatus.DRAFT,
      totalBarsAll: 12,
    };
    const old = proposal(null, 3n, '2026-12-25T09:00:00Z');
    expect((await load(true, [failed, old])).rows[0]).toMatchObject({
      done: false,
      currentBars: 8,
    });
  });

  it('còn phương án neo cả lệnh thì nhập lại theo cả lệnh', async () => {
    const plan = await load(false, [proposal(null, 3n, '2026-12-25T09:00:00Z')]);
    expect(plan.rows.map((r) => r.anchor.productionInvoiceId)).toEqual([3n]);
  });

  it('số đỏ và danh sách "Cần nhập lại" khớp nhau: chỉ phần chưa có bảng mới', async () => {
    const { prisma, cutReimport, service } = build();
    prisma.productionInvoice.findUnique.mockResolvedValue(invoice(false));
    prisma.cuttingProposal.findMany.mockResolvedValue([
      proposal(11n, null, '2026-12-26T09:00:00Z'),
      proposal(12n, null, '2026-12-25T09:00:00Z'),
    ]);
    cutReimport.listOpen.mockResolvedValue([
      { productionInvoiceId: 3n, code: 'L3', reason: 'đổi định mức', at: MARKED },
    ]);
    prisma.issueSlip.findMany.mockResolvedValue([{ code: 'XK-261229-001' }]);

    expect((await service.status('u1')).reimportCount).toBe(1);
    expect((await service.options('u1')).reimports).toEqual([
      {
        target: { productionOrderId: '12' },
        code: 'L3 · SKU-12',
        workshopId: '1',
        workshopName: 'Phú An',
        items: [{ skuCode: 'SKU-12', skuName: null, quantity: 10 }],
        reason: 'đổi định mức',
        at: MARKED.toISOString(),
        currentBars: 8,
        pendingSlips: ['XK-261229-001'],
      },
    ]);
  });
});
