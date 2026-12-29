import { ConfigService } from '@nestjs/config';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { AppConfig } from '../../config/configuration';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { SolverClientService } from './solver-client.service';
import {
  CHANGED_AFTER_IMPORT_MESSAGE,
  ImportOutdatedException,
  ISSUED_MESSAGE,
} from './cut-import/cut-plan-source.util';
import { CuttingProposalsController } from './cutting-proposals.controller';
import { CuttingProposalsService, proposalWorkshopIdOf } from './cutting-proposals.service';

/**
 * Bảng cắt lấy từ đâu chọn theo TỪNG XƯỞNG (quản lý chốt 29/12/2026): xưởng "nhập từ tool" thì ERP không tự tính cho xưởng đó, xưởng còn lại
 * giữ nguyên. Bảng nhập không so ngưỡng hao hụt; bấm "Tạo lại" là dùng được, kể cả khi lệnh đang có bảng khác.
 */
const WORKSHOPS = [
  { id: 1n, code: 'PHU_AN', name: 'Phú An', isActive: true },
  { id: 2n, code: 'PHUOC_AN', name: 'Phước An', isActive: true },
];
const REIMPORT_HINT = 'thống kê Phôi nhập lại bảng cắt ở mục "Nhập bảng cắt"';
const HIGH_WASTE = { purchase_plan: [{ material: '200', feasible: true, over_threshold: true }] };

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);

type StatusWhere = string | { in?: string[]; not?: string };
type ProposalWhere = { id?: bigint | { not: bigint }; status?: StatusWhere };

const statusMatches = (status: string, want?: StatusWhere): boolean => {
  if (want == null) return true;
  if (typeof want === 'string') return status === want;
  return want.in ? want.in.includes(status) : status !== want.not;
};

const PRODUCTION_ORDER = {
  id: 11n,
  poNumber: 'LSX-1',
  status: 'PENDING',
  floorStage: 'PENDING',
  createdAt: ago(60),
  bomRevisionId: 5n,
  quantity: 10,
};

/** Dòng SKU của lệnh, đã có lệnh sản xuất. */
const invoiceSku = (workshopId: bigint | null, over: Record<string, unknown> = {}) => ({
  workshopId,
  cancelledAt: null,
  prodApprovalStatus: 'APPROVED',
  mfgProduct: { factoryCode: 'SKU-1', name: 'Ghế' },
  salesOrder: null,
  productionOrder: PRODUCTION_ORDER,
  ...over,
});

/** Phương án đã tính xong, chưa lên lệnh. `workshopId` null = MC Tự động chưa chọn xưởng. */
const plan = (id: bigint, workshopId: string | null, over: Record<string, unknown> = {}) => ({
  id,
  source: 'SOLVER',
  status: 'DRAFT',
  productionOrderId: null as bigint | null,
  productionInvoiceId: null as bigint | null,
  productionOrder: null,
  productionInvoice: null,
  requestedBy: null,
  requestedById: 'qlsx',
  solverOptions: workshopId ? { workshopId } : null,
  hasInfeasibleLine: false,
  hasOverThreshold: false,
  errorMessage: null,
  requestedAt: ago(5),
  completedAt: ago(4),
  lines: [],
  items: [
    {
      productionInvoiceItemId: 20n,
      mfgProductId: 2n,
      bomRevisionId: 5n,
      quantity: 10,
      productionInvoiceItem: {
        mfgProduct: { factoryCode: 'SKU-1', name: 'Ghế' },
        salesOrder: null,
      },
    },
  ],
  ...over,
});

/** Phương án của lệnh đã có (lệnh 50, xưởng `workshopId`), không ghim SKU nào. */
const invoicePlan = (id: bigint, workshopId: bigint, over: Record<string, unknown> = {}) =>
  plan(id, null, {
    productionInvoiceId: 50n,
    productionInvoice: { code: 'PI-1', items: [invoiceSku(workshopId)] },
    items: [],
    ...over,
  });

describe('CuttingProposalsService - bảng cắt lấy từ đâu theo từng xưởng (29/12/2026)', () => {
  let service: CuttingProposalsService;
  let rows: ReturnType<typeof plan>[];
  /** Cấu hình hiện tại; mặc định chỉ Phú An nhập từ tool. */
  let sourceByWorkshop: Record<string, 'SOLVER' | 'IMPORT'>;
  let order: Record<string, unknown> | null;
  let invoice: Record<string, unknown>;
  let create: jest.Mock;
  let updateMany: jest.Mock;
  let readConfig: jest.Mock;
  let closeFinished: jest.Mock;
  /** Định mức của mã hàng có đoạn sắt phải cắt. */
  let hasSteel: boolean;

  const ALL_IMPORT = { PHU_AN: 'IMPORT', PHUOC_AN: 'IMPORT' } as const;

  beforeEach(() => {
    rows = [];
    sourceByWorkshop = { PHU_AN: 'IMPORT' };
    hasSteel = true;
    order = null;
    invoice = {
      code: 'PI-1',
      status: 'PRODUCING',
      isMerged: true,
      cutReimportAt: null,
      _count: { steelIssues: 0 },
      items: [invoiceSku(1n)],
    };
    create = jest
      .fn()
      .mockResolvedValue(plan(90n, null, { status: 'CALCULATING', requestedAt: new Date() }));
    updateMany = jest.fn().mockResolvedValue({ count: 1 });
    readConfig = jest.fn(() => Promise.resolve({ cutPlanSourceByWorkshop: sourceByWorkshop }));
    closeFinished = jest.fn().mockResolvedValue(undefined);

    const findRows = ({ where }: { where?: ProposalWhere }) => {
      const except = typeof where?.id === 'object' ? where.id.not : undefined;
      return rows.filter((r) => r.id !== except && statusMatches(r.status, where?.status));
    };
    const findRow = ({ where }: { where: { id: bigint } }) =>
      Promise.resolve(rows.find((r) => r.id === where.id) ?? null);
    const findWorkshop = ({ where }: { where: { id?: bigint; code?: string } }) =>
      Promise.resolve(WORKSHOPS.find((w) => w.id === where.id || w.code === where.code) ?? null);
    const prisma = {
      cuttingProposal: {
        findUnique: findRow,
        findUniqueOrThrow: findRow,
        findFirst: () => Promise.resolve(rows[0] ?? null),
        findMany: (args: { where?: ProposalWhere }) => Promise.resolve(findRows(args)),
        count: (args: { where?: ProposalWhere }) => Promise.resolve(findRows(args).length),
        create,
        updateMany,
      },
      cuttingProposalLine: { findMany: () => Promise.resolve([]) },
      cuttingProposalItem: { deleteMany: jest.fn() },
      systemConfig: {
        findUnique: readConfig,
        findUniqueOrThrow: () =>
          Promise.resolve({
            solverMachine: 'laser',
            solverMachineByWorkshop: {},
            solverBundleFactorsBySpec: {},
            solverMergeWindowDays: 5,
            solverMergeMaxSkus: 5,
            solverMaxWastePercentage: { toNumber: () => 1 },
          }),
      },
      workshop: {
        findUnique: findWorkshop,
        findUniqueOrThrow: findWorkshop,
        findMany: () => Promise.resolve(WORKSHOPS),
      },
      productionOrder: {
        findUnique: () => Promise.resolve(order),
        findMany: () => Promise.resolve([{ bomRevisionId: 5n }]),
        count: () => Promise.resolve(1),
      },
      productionInvoice: { findUnique: () => Promise.resolve(invoice) },
      productionInvoiceItem: {
        findMany: () =>
          Promise.resolve([
            {
              id: 20n,
              mfgProductId: 2n,
              quantity: 10,
              productionInvoiceId: null,
              prodApprovalStatus: null,
              materialDeadline: null,
              cancelledAt: null,
              stages: [],
              mfgProduct: { factoryCode: 'SKU-1' },
            },
          ]),
        count: ({ where }: { where: { cancelledAt?: unknown } }) =>
          Promise.resolve(where.cancelledAt ? 0 : 1),
      },
      bomRevision: { findMany: () => Promise.resolve([{ id: 5n, mfgProductId: 2n }]) },
      material: { findMany: () => Promise.resolve([{ id: 200n, code: 'SAT-1' }]) },
      issueSlip: { findMany: () => Promise.resolve([]) },
      warehouseTransfer: { findMany: () => Promise.resolve([]) },
      pieceBom: {
        findMany: () =>
          Promise.resolve(
            hasSteel
              ? [
                  {
                    bomRevisionId: 5n,
                    pieceId: 1n,
                    qtyPerPiece: 1,
                    segmentSpec: { materialId: 200n, cutLengthMm: { toNumber: () => 600 } },
                  },
                ]
              : [],
          ),
      },
      bomPiece: {
        findMany: () => Promise.resolve([{ bomRevisionId: 5n, pieceId: 1n, qtyPerUnit: 1 }]),
      },
      $executeRaw: () => Promise.resolve(0),
      $transaction: (cb: (tx: unknown) => unknown): unknown => cb(prisma),
    };
    service = new CuttingProposalsService(
      prisma as unknown as PrismaServiceType,
      {} as unknown as SolverClientService,
      { get: () => 300 } as unknown as ConfigService<AppConfig, true>,
      {} as unknown as StockReservationsService,
      {
        emit: jest.fn(),
        resolve: jest.fn().mockResolvedValue(undefined),
      } as unknown as NotificationsService,
      { publishEntityChanged: jest.fn() } as unknown as RealtimeService,
      undefined,
      { closeFinished } as never,
    );
    // Không chạy bộ giải thật ở nền.
    jest
      .spyOn(service as unknown as { enqueueSolverRun: () => Promise<void> }, 'enqueueSolverRun')
      .mockResolvedValue(undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  describe('xưởng của một phương án (proposalWorkshopIdOf)', () => {
    const none = { solverOptions: null, productionOrder: null, productionInvoice: null };

    it.each([
      [
        'lệnh cắt riêng: xưởng của SKU',
        { ...none, productionOrder: { productionInvoiceItem: { workshopId: 2n } } },
        2n,
      ],
      [
        'cả lệnh: dòng SKU đầu tiên có xưởng',
        {
          ...none,
          productionInvoice: {
            items: [{ workshopId: null }, { workshopId: 2n }, { workshopId: 1n }],
          },
        },
        2n,
      ],
      [
        'chưa lên lệnh: xưởng đã chọn lúc tính',
        { ...none, solverOptions: { workshopId: '2' } },
        2n,
      ],
      [
        'lệnh đã đổi xưởng: theo lệnh, không theo lúc tính',
        {
          ...none,
          solverOptions: { workshopId: '1' },
          productionInvoice: { items: [{ workshopId: 2n }] },
        },
        2n,
      ],
      ['chưa chọn xưởng', none, null],
    ])('%s', (_name, proposal, expected) => {
      expect(proposalWorkshopIdOf(proposal)).toBe(expected);
    });
  });

  describe('ERP không tự tính cho xưởng đang nhập từ tool', () => {
    const batch = (over: Record<string, unknown> = {}) =>
      service.requestForBatch({ productionInvoiceItemIds: ['20'], ...over }, 'qlsx');

    it.each([
      ['MC Laser', { solverMachine: 'laser' }],
      ['máy mặc định công ty có Laser', {}],
      ['chọn thẳng Phú An', { solverMachine: 'tu_dong', workshopId: '1' }],
    ])('tính đợt cho Phú An (%s): 409, không tạo phương án', async (_name, over) => {
      await expect(batch(over)).rejects.toThrow('Xưởng Phú An đang nhập bảng cắt từ tool');
      expect(create).not.toHaveBeenCalled();
    });

    it('tính đợt cho xưởng kia: vẫn tính', async () => {
      await batch({ workshopId: '2' });
      expect(create).toHaveBeenCalledTimes(1);
    });

    it('MC Tự động chưa chọn xưởng: vẫn tính khi còn xưởng ERP tự tính', async () => {
      await batch({ solverMachine: 'tu_dong' });
      expect(create).toHaveBeenCalledTimes(1);
    });

    it('MC Tự động chưa chọn xưởng mà mọi xưởng đều nhập: 409, không tạo phương án', async () => {
      sourceByWorkshop = ALL_IMPORT;
      await expect(batch({ solverMachine: 'tu_dong' })).rejects.toThrow(
        'Các xưởng đều đang nhập bảng cắt từ tool',
      );
      expect(create).not.toHaveBeenCalled();
    });

    it.each([
      [1n, 0],
      [2n, 1],
    ])('tính lại một lệnh sản xuất của xưởng %s: tạo %s phương án', async (workshopId, created) => {
      order = { ...PRODUCTION_ORDER, productionInvoiceItem: { workshopId } };
      const message = await service.requestForOrder(11n).then(
        () => null,
        (error: Error) => error.message,
      );
      expect(create).toHaveBeenCalledTimes(created);
      expect(message?.includes('Xưởng Phú An đang nhập') ?? false).toBe(created === 0);
    });

    it.each([
      [1n, 0],
      [2n, 1],
    ])('tính lại cả lệnh gộp của xưởng %s: tạo %s phương án', async (workshopId, created) => {
      invoice.items = [invoiceSku(workshopId)];
      const message = await service.requestForInvoice(50n).then(
        () => null,
        (error: Error) => error.message,
      );
      expect(create).toHaveBeenCalledTimes(created);
      expect(message?.includes('Xưởng Phú An đang nhập') ?? false).toBe(created === 0);
    });

    it('KHSX chọn xưởng đang nhập cho bản nháp: 409 chỉ sang "Trả lại", bản nháp giữ nguyên', async () => {
      rows = [plan(80n, null)];
      await expect(service.reworkForWorkshop('80', '1', 'khsx')).rejects.toThrow(
        'Xưởng Phú An đang nhập bảng cắt từ tool - bấm "Trả lại" để thống kê Phôi nhập cho xưởng này',
      );
      expect(create).not.toHaveBeenCalled();
      expect(updateMany).not.toHaveBeenCalled();
    });

    it.each<[string, () => Promise<unknown>]>([
      ['tính đợt', () => batch({ workshopId: '1' })],
      ['tính lại một lệnh sản xuất', () => service.requestForOrder(11n)],
      ['tính lại cả lệnh gộp', () => service.requestForInvoice(50n)],
      ['KHSX chọn xưởng cho bản nháp', () => service.reworkForWorkshop('80', '1', 'khsx')],
    ])('mã hàng không có đoạn sắt nào, %s: xưởng nhập từ tool vẫn tính', async (_name, run) => {
      hasSteel = false;
      order = { ...PRODUCTION_ORDER, productionInvoiceItem: { workshopId: 1n } };
      rows = [plan(80n, null)];
      await run();
      expect(create).toHaveBeenCalledTimes(1);
    });

    it('KHSX chọn xưởng kia cho bản nháp: tính lại như cũ', async () => {
      rows = [plan(80n, null)];
      await service.reworkForWorkshop('80', '2', 'khsx');
      expect(create).toHaveBeenCalledTimes(1);
    });
  });

  describe('4 đường gợi ý cắt', () => {
    const ROUTES = [
      'getBatchSuggestions',
      'getBatchCandidates',
      'previewBatch',
      'getBatchFixOptions',
    ] as const;
    const call = (route: (typeof ROUTES)[number]) => {
      const compute = jest.spyOn(service, route).mockResolvedValue([] as never);
      const result = new CuttingProposalsController(service)[route]({} as never, 'khsx');
      return { compute, result: result as Promise<unknown> };
    };

    it.each(ROUTES)('%s: mọi xưởng đều nhập thì 409, không tính gợi ý', async (route) => {
      sourceByWorkshop = ALL_IMPORT;
      const { compute, result } = call(route);
      await expect(result).rejects.toThrow('Các xưởng đều đang nhập bảng cắt từ tool');
      expect(compute).not.toHaveBeenCalled();
    });

    it.each(ROUTES)('%s: còn xưởng ERP tự tính thì vẫn trả gợi ý', async (route) => {
      const { compute, result } = call(route);
      await expect(result).resolves.toEqual([]);
      expect(compute).toHaveBeenCalledTimes(1);
    });
  });

  describe('câu chỉ đường theo xưởng của phương án', () => {
    const listAll = async () =>
      (await service.findAll({ page: 1, limit: 20, skip: 0 } as never)).data;

    it('mỗi thẻ theo xưởng của mình, chưa biết xưởng thì theo chính phương án; đọc cấu hình đúng 1 lần', async () => {
      rows = [
        plan(74n, '1', { requestedAt: ago(1) }),
        plan(73n, '2', { requestedAt: ago(2), source: 'IMPORT' }),
        plan(72n, null, { requestedAt: ago(3) }),
        plan(71n, null, { requestedAt: ago(4), source: 'IMPORT' }),
      ];

      const cards = await service.getBatchSolves();

      expect(cards.map((c) => [c.id, c.cutSource])).toEqual([
        ['74', 'IMPORT'],
        ['73', 'SOLVER'],
        ['72', 'SOLVER'],
        ['71', 'IMPORT'],
      ]);
      expect(readConfig).toHaveBeenCalledTimes(1);
    });

    it('danh sách phương án của các lệnh cũng chỉ đọc cấu hình 1 lần', async () => {
      rows = [invoicePlan(9n, 1n), invoicePlan(8n, 2n)];
      expect((await listAll()).map((p) => p.cutSource)).toEqual(['IMPORT', 'SOLVER']);
      expect(readConfig).toHaveBeenCalledTimes(1);
    });

    it('số bộ đã đổi: xưởng đang nhập thì nhập lại, xưởng ERP tự tính thì tính lại dù bảng từng được nhập', async () => {
      const stale = (row: ReturnType<typeof plan>) => ({
        ...row,
        items: [{ ...row.items[0], quantity: 7 }],
      });
      rows = [
        stale(plan(74n, '1', { requestedAt: ago(1) })),
        stale(plan(73n, '2', { requestedAt: ago(2), source: 'IMPORT' })),
      ];

      const [phuAn, phuocAn] = await service.getBatchSolves();

      expect(phuAn.invoiceReadiness?.reason).toContain(REIMPORT_HINT);
      expect(phuocAn.invoiceReadiness?.reason).toContain('kể từ lúc tính - tính lại.');
    });

    it('SKU huỷ sau khi có bảng cắt: câu theo xưởng của lệnh', async () => {
      const cancelled = (workshopId: bigint) => ({
        productionInvoice: {
          code: 'PI-1',
          items: [invoiceSku(workshopId), invoiceSku(workshopId, { cancelledAt: new Date() })],
        },
      });
      rows = [invoicePlan(9n, 1n, cancelled(1n)), invoicePlan(8n, 2n, cancelled(2n))];

      const [phuAn, phuocAn] = await listAll();

      expect(phuAn.displayReason).toContain(REIMPORT_HINT);
      expect(phuocAn.displayReason).toContain('bấm "Tính lại"');
    });

    it('đổi xưởng mà tồn không đủ: câu theo xưởng MỚI', async () => {
      rows = [plan(70n, '2')];
      jest
        .spyOn(
          service as unknown as { preSolvedStockShortReason: () => Promise<string> },
          'preSolvedStockShortReason',
        )
        .mockResolvedValue('thiếu 5 cây');

      await expect(service.assertPreSolvedStockStillAvailable(70n, 50n, 1n)).rejects.toThrow(
        REIMPORT_HINT,
      );
    });

    it('không đọc được cấu hình: vẫn xem được, coi như ERP tự tính', async () => {
      readConfig.mockRejectedValue(new Error('mất kết nối'));
      rows = [invoicePlan(9n, 1n)];
      expect((await listAll())[0].cutSource).toBe('SOLVER');
    });
  });

  describe('ERP tính chưa ra phương án dùng được rồi Admin gạt xưởng sang nhập từ tool', () => {
    const lacksPlan = () => service.lacksImportedPlan(50n, 'PI-1');
    const failed = { status: 'FAILED', errorMessage: 'Bộ giải quá giờ.' };
    const overThreshold = { hasOverThreshold: true, rawResponse: HIGH_WASTE };

    it.each([
      ['tính lỗi', [invoicePlan(9n, 1n, failed)]],
      ['vượt ngưỡng hao hụt', [invoicePlan(9n, 1n, overThreshold)]],
      ['đã bị bỏ', [invoicePlan(9n, 1n, { status: 'SUPERSEDED' })]],
      [
        'tính dở mà máy chủ tắt',
        [invoicePlan(9n, 1n, { status: 'CALCULATING', requestedAt: ago(600) })],
      ],
    ])('phương án %s: lệnh cần bảng cắt nhập từ tool', async (_name, plans) => {
      rows = plans;
      await expect(lacksPlan()).resolves.toBe(true);
    });

    it('lệnh đang có bảng được duyệt: thôi, dù còn bản nháp hỏng', async () => {
      rows = [invoicePlan(9n, 1n, overThreshold), invoicePlan(5n, 1n, { status: 'APPROVED' })];
      await expect(lacksPlan()).resolves.toBe(false);
    });

    it('lệnh đã có dấu: không đánh lại', async () => {
      invoice.cutReimportAt = ago(1);
      await expect(lacksPlan()).resolves.toBe(false);
    });

    it('lệnh đã xuất sắt: giữ nguyên', async () => {
      invoice._count = { steelIssues: 1 };
      await expect(lacksPlan()).resolves.toBe(false);
    });

    it('ERP đang tính: 409, đợi tính xong', async () => {
      rows = [invoicePlan(9n, 1n, { status: 'CALCULATING', requestedAt: new Date() })];
      await expect(lacksPlan()).rejects.toThrow('PI-1: phương án cắt đang được tính lại');
    });

    it.each([
      ['tính lỗi', failed, 'Bộ giải quá giờ'],
      ['vượt ngưỡng', overThreshold, 'Có vật tư cắt được nhưng vượt ngưỡng hao hụt - xem chi tiết'],
    ])(
      'màn Cắt sắt, phương án %s: xưởng nhập từ tool thì chỉ sang "Tạo lại"',
      async (_n, over, why) => {
        rows = [invoicePlan(9n, 1n, over), invoicePlan(8n, 2n, over)];
        const [phuAn, phuocAn] = (await service.findAll({ page: 1, limit: 20, skip: 0 } as never))
          .data;
        expect(phuAn.displayReason).toBe(
          `${why}. Cách làm tiếp: bấm "Tạo lại" ở Lệnh sản xuất để thống kê Phôi nhập bảng cắt`,
        );
        expect(phuocAn.displayReason).not.toContain('Tạo lại');
      },
    );

    it('phương án chưa lên lệnh: thống kê nhập thẳng, không có lệnh nào để "Tạo lại"', async () => {
      rows = [plan(74n, '1', failed)];
      const [shown] = (await service.findAll({ page: 1, limit: 20, skip: 0 } as never)).data;
      expect(shown.displayReason).toBe(
        'Bộ giải quá giờ. Cách làm tiếp: thống kê Phôi nhập ở mục "Nhập bảng cắt"',
      );
    });
  });

  describe('duyệt thay bằng bản ERP vừa tính lại', () => {
    let approve: jest.SpyInstance;
    const clean = { purchase_plan: [{ material: '200', feasible: true }] };
    const replan = () => service.approveCancellationReplan(9n, 'admin');
    const setStatus = (status: string) =>
      (rows = [invoicePlan(9n, 1n, { rawResponse: clean, status })]);

    beforeEach(() => {
      approve = jest.spyOn(service, 'approve').mockResolvedValue({} as never);
      setStatus('DRAFT');
    });

    it('duyệt thay và giữ bản cũ nếu lệnh đã xuất sắt', async () => {
      await expect(replan()).resolves.toEqual({ approved: true });
      expect(approve.mock.calls).toEqual([
        ['9', 'admin', { lowerSignedOnDrop: true, keepIfIssued: true }],
      ]);
    });

    it('thống kê đã nhập bảng khác trong lúc tính: thôi, không coi là lỗi', async () => {
      setStatus('SUPERSEDED');
      await expect(replan()).resolves.toMatchObject({ approved: false, superseded: true });
      expect(approve).not.toHaveBeenCalled();
    });

    it('bảng nhập được duyệt đúng lúc đang duyệt thay: cũng thôi', async () => {
      approve.mockImplementation(() => {
        setStatus('SUPERSEDED');
        return Promise.reject(new Error('chỉ DRAFT mới duyệt được'));
      });
      await expect(replan()).resolves.toMatchObject({ approved: false, superseded: true });
    });

    it('lỗi khác: ném ra cho nơi gọi báo', async () => {
      approve.mockRejectedValue(new Error('xung đột chiều dài cây'));
      await expect(replan()).rejects.toThrow('xung đột chiều dài cây');
    });
  });

  describe('bảng nhập lại cho lệnh đã có', () => {
    let approve: jest.SpyInstance;
    const reimported = (id: bigint, over: Record<string, unknown> = {}) =>
      invoicePlan(id, 1n, { source: 'IMPORT', rawResponse: HIGH_WASTE, ...over });
    const recreate = () => service.approveStuckAutoDraft(50n, 'admin');

    beforeEach(() => {
      approve = jest.spyOn(service, 'approve').mockResolvedValue({} as never);
      invoice.cutReimportAt = ago(30);
    });

    it('hao cao vẫn được duyệt thay bảng đang dùng', async () => {
      rows = [reimported(9n), invoicePlan(5n, 1n, { status: 'APPROVED', requestedAt: ago(90) })];
      await expect(recreate()).resolves.toBe(true);
      expect(approve.mock.calls).toEqual([['9', 'admin', { lowerSignedOnDrop: true }]]);
    });

    it('lệnh không còn bảng nào đang dùng: vẫn hạ dòng mua đã ký theo bảng đã bỏ', async () => {
      rows = [reimported(9n)];
      await expect(recreate()).resolves.toBe(true);
      expect(approve.mock.calls).toEqual([['9', 'admin', { lowerSignedOnDrop: true }]]);
    });

    it('hai bảng nhập còn nháp: chỉ dùng bảng mới nhất', async () => {
      rows = [reimported(9n), reimported(8n, { requestedAt: ago(10) })];
      await recreate();
      expect(approve).toHaveBeenCalledTimes(1);
      expect(approve).toHaveBeenCalledWith('9', 'admin', expect.anything());
    });

    it('lệnh đổi tiếp sau khi nhập: 409, bảng đang dùng giữ nguyên', async () => {
      rows = [reimported(9n)];
      invoice.cutReimportAt = ago(1);
      await expect(recreate()).rejects.toThrow(
        'Bảng cắt đã nhập chưa dùng được: lệnh vừa đổi sau khi nhập bảng cắt',
      );
      expect(approve).not.toHaveBeenCalled();
    });

    it('lệnh đã xuất sắt: bỏ bảng nhập lại còn nháp, giữ bảng đang dùng', async () => {
      rows = [reimported(9n)];
      invoice._count = { steelIssues: 1 };
      await expect(recreate()).resolves.toBe(false);
      expect(closeFinished).toHaveBeenCalledWith(50n);
      expect(approve).not.toHaveBeenCalled();
    });

    it('thủ kho xuất sắt đúng lúc duyệt: 409, dọn luôn bảng nháp và dấu', async () => {
      rows = [reimported(9n)];
      approve.mockImplementation(() => {
        invoice._count = { steelIssues: 1 };
        return Promise.reject(new ImportOutdatedException(ISSUED_MESSAGE));
      });
      await expect(recreate()).rejects.toThrow(ISSUED_MESSAGE);
      expect(closeFinished).toHaveBeenCalledWith(50n);
    });

    it('lệnh đổi tiếp đúng lúc duyệt: 409, dấu còn để nhập lại', async () => {
      rows = [reimported(9n)];
      approve.mockRejectedValue(new ImportOutdatedException(CHANGED_AFTER_IMPORT_MESSAGE));
      await expect(recreate()).rejects.toThrow(CHANGED_AFTER_IMPORT_MESSAGE);
      expect(closeFinished).not.toHaveBeenCalled();
    });

    it('bảng nhập hao cao còn nháp là còn kẹt, không phải bị từ chối', async () => {
      rows = [{ ...reimported(9n), _count: { items: 0 } } as never];
      await expect(service.hasStuckDraft(50n)).resolves.toBe(true);
      await expect(service.recalcRejectedReason(50n)).resolves.toBeNull();
    });

    it('phương án ERP tính hao cao vẫn bị từ chối', async () => {
      rows = [invoicePlan(9n, 2n, { rawResponse: HIGH_WASTE })];
      await expect(recreate()).resolves.toBe(false);
      expect(approve).not.toHaveBeenCalled();
      await expect(service.recalcRejectedReason(50n)).resolves.toContain('vượt ngưỡng hao hụt');
    });

    it('nhập xong mà chưa duyệt được: màn Cắt sắt chỉ sang "Tạo lại"', async () => {
      rows = [reimported(9n)];
      const [shown] = (await service.findAll({ page: 1, limit: 20, skip: 0 } as never)).data;
      expect(shown).toMatchObject({
        displayStatus: 'NEEDS_ACTION',
        displayReason: 'Bảng cắt đã nhập nhưng chưa duyệt được - bấm "Tạo lại" ở Lệnh sản xuất',
      });
    });
  });
});
