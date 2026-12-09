import { WorkshopScopeService } from '../../common/workshop-scope/workshop-scope.service';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { FloorStatsService } from './floor-stats.service';

/**
 * UB7 (QA, Gói 2 - thống kê nhập thay công nhân, 08/12/2026) - báo cáo QLSX `GET /floor/stats` và `GET /floor/my-stats`.
 * AC36 / Q9 / D9 (kế hoạch): đợt CẢ TỔ (isTeam) xếp dưới dòng "Cả tổ", KHÔNG dưới tên tài khoản thống kê đã nhập; "Sản lượng của tôi"
 * (my-stats) lọc theo NGƯỜI LÀM (workerId), không theo người mở đợt / người nhập. R12: đợt riêng (xưởng tắt) giữ nguyên.
 *
 * Mock trả sẵn dòng cho từng bảng; test nói về HÀNH VI báo cáo (dòng nào, dưới tên nào, số bao nhiêu).
 */
const TEAM_LABEL = 'Cả tổ';

describe('UB7 FloorStatsService Gói 2: đợt cả tổ + my-stats theo người làm', () => {
  let prisma: {
    qcReview: { findMany: jest.Mock };
    cutPatternSegment: { findMany: jest.Mock };
    stepBatchSegment: { findMany: jest.Mock };
    productionBatch: { findMany: jest.Mock };
    productionInvoiceItem: { findMany: jest.Mock };
    floorReport: { findMany: jest.Mock };
    pieceStepBatch: { findMany: jest.Mock };
    materialYieldStepBatch: { findMany: jest.Mock };
    workshop: { findMany: jest.Mock; findFirst: jest.Mock };
  };
  let service: FloorStatsService;

  const T = new Date('2026-12-08T03:00:00Z');
  const named = (id: string, last: string, first: string) => ({
    id,
    lastName: last,
    firstName: first,
    username: id,
  });
  const tkGop = named('tk-gop', 'Thống', 'Kê Gộp');
  const an = named('cn-an', 'Nguyễn', 'An');
  const spec = (id: number, mm: string) => ({
    segmentSpecId: BigInt(id),
    segmentSpec: { cutLengthMm: { toString: () => mm }, material: { name: 'Sắt phi 4' } },
  });

  const cutReview = (
    openedBy: ReturnType<typeof named>,
    isTeam: boolean,
    qty: number,
    failed = 0,
  ) => ({
    reviewedAt: T,
    segments: failed ? [{ segmentSpecId: 1n, failedQty: failed, shortQty: 0 }] : [],
    cutBundle: {
      isTeam,
      openedById: openedBy.id,
      openedBy: {
        firstName: openedBy.firstName,
        lastName: openedBy.lastName,
        username: openedBy.username,
      },
      segments: [{ ...spec(1, '441'), qty }],
    },
  });

  const reviews = (r: { cut?: unknown[]; step?: unknown[]; batch?: unknown[] }) =>
    prisma.qcReview.findMany.mockImplementation(({ where }: { where: Record<string, unknown> }) =>
      Promise.resolve(
        where.cutBundleId
          ? (r.cut ?? [])
          : where.stepBundleId
            ? (r.step ?? [])
            : where.productionBatchId
              ? (r.batch ?? [])
              : [],
      ),
    );

  /** Tìm đệ quy khoá `key` có giá trị `value` trong điều kiện where của Prisma. */
  const hasKeyValue = (node: unknown, key: string, value: unknown): boolean => {
    if (node === null || typeof node !== 'object') return false;
    if (Array.isArray(node)) return node.some((x) => hasKeyValue(x, key, value));
    const o = node as Record<string, unknown>;
    return Object.entries(o).some(
      ([k, v]) => (k === key && v === value) || hasKeyValue(v, key, value),
    );
  };
  const callsOf = (m: jest.Mock) => m.mock.calls as { where: unknown }[][];
  const allWheres = () =>
    [
      ...callsOf(prisma.qcReview.findMany),
      ...callsOf(prisma.cutPatternSegment.findMany),
      ...callsOf(prisma.stepBatchSegment.findMany),
      ...callsOf(prisma.productionBatch.findMany),
      ...callsOf(prisma.floorReport.findMany),
    ].map((c) => c[0].where);

  beforeEach(() => {
    prisma = {
      qcReview: { findMany: jest.fn().mockResolvedValue([]) },
      cutPatternSegment: { findMany: jest.fn().mockResolvedValue([]) },
      stepBatchSegment: { findMany: jest.fn().mockResolvedValue([]) },
      productionBatch: { findMany: jest.fn().mockResolvedValue([]) },
      productionInvoiceItem: { findMany: jest.fn().mockResolvedValue([]) },
      floorReport: { findMany: jest.fn().mockResolvedValue([]) },
      pieceStepBatch: { findMany: jest.fn().mockResolvedValue([]) },
      materialYieldStepBatch: { findMany: jest.fn().mockResolvedValue([]) },
      workshop: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    service = new FloorStatsService(
      prisma as unknown as PrismaServiceType,
      {
        getScope: jest
          .fn()
          .mockResolvedValue({ workshopId: null, workshopName: null, visibleWorkshopIds: null }),
      } as unknown as WorkshopScopeService,
    );
  });

  describe('Q9 / D9: báo cáo QLSX xếp đợt cả tổ dưới "Cả tổ"', () => {
    it('Q9: đợt cắt cả tổ do TK gộp mở -> dòng báo cáo ghi "Cả tổ", KHÔNG ghi tên TK gộp như một công nhân', async () => {
      reviews({ cut: [cutReview(tkGop, true, 10, 2)] });
      const r = await service.getStats({ from: '2026-12-08', to: '2026-12-08' });
      expect(r.rows).toHaveLength(1);
      expect(r.rows[0]).toMatchObject({ op: 'CAT', passed: 8, failed: 2, workerName: TEAM_LABEL });
      expect(r.rows[0].workerId).not.toBe('tk-gop');
      expect(JSON.stringify(r.rows)).not.toContain('Thống Kê Gộp');
    });

    it('Q9: công đoạn phụ cả tổ (KCS đã chấm) -> dòng "Cả tổ"', async () => {
      reviews({
        step: [
          {
            reviewedAt: T,
            segments: [{ segmentSpecId: 1n, failedQty: 1, shortQty: 0 }],
            stepBundle: {
              step: 'UON',
              isTeam: true,
              reportedById: null,
              reportedBy: null,
              batches: [{ segments: [{ ...spec(1, '441'), qty: 6 }] }],
            },
          },
        ],
      });
      const r = await service.getStats({ from: '2026-12-08', to: '2026-12-08' });
      expect(r.rows).toEqual([
        expect.objectContaining({ op: 'UON', passed: 5, failed: 1, workerName: TEAM_LABEL }),
      ]);
    });

    it('Q9: lô mảnh Hàn cả tổ do TK gộp mở -> dòng "Cả tổ", không phải tên TK gộp', async () => {
      reviews({
        batch: [
          {
            reviewedAt: T,
            failedQty: 1,
            productionBatch: {
              stage: 'HAN',
              isTeam: true,
              reportedQty: 9,
              reportedById: 'tk-gop',
              reportedBy: tkGop,
              piece: { name: 'Khung tựa' },
            },
          },
        ],
      });
      const r = await service.getStats({ from: '2026-12-08', to: '2026-12-08' });
      expect(r.rows).toEqual([
        expect.objectContaining({ op: 'HAN', passed: 9, failed: 1, workerName: TEAM_LABEL }),
      ]);
    });

    it('Q9: số "đã báo chưa chấm" của đợt cả tổ cũng xếp dưới "Cả tổ"', async () => {
      prisma.cutPatternSegment.findMany.mockResolvedValue([
        {
          qty: 6,
          cutBundle: {
            status: 'CUTTING',
            isTeam: true,
            openedById: 'tk-gop',
            openedBy: tkGop,
            steelIssue: { productionInvoiceId: 45n },
          },
        },
      ]);
      const r = await service.getStats({ from: '2026-12-08', to: '2026-12-08' });
      expect(r.pending).toHaveLength(1);
      expect(r.pending[0]).toMatchObject({ op: 'CAT', notSent: 6, workerName: TEAM_LABEL });
      expect(r.pending[0].workerId).not.toBe('tk-gop');
    });

    it('Q9 + R12: đợt RIÊNG của công nhân vẫn ghi đúng tên; cạnh đó đợt cả tổ là dòng "Cả tổ" riêng, không cộng lẫn', async () => {
      reviews({ cut: [cutReview(an, false, 20), cutReview(tkGop, true, 7)] });
      const r = await service.getStats({ from: '2026-12-08', to: '2026-12-08' });
      expect(r.rows).toHaveLength(2);
      const own = r.rows.find((x) => x.workerId === 'cn-an')!;
      expect(own).toMatchObject({ workerName: 'Nguyễn An', passed: 20 });
      const team = r.rows.find((x) => x.workerName === TEAM_LABEL)!;
      expect(team).toMatchObject({ passed: 7 });
    });
  });

  describe('AC36 / K8: my-stats theo NGƯỜI LÀM', () => {
    /** Dòng sổ giả: `at` = ngày lần báo; huỷ thì `reversalAt` = ngày của lần GỐC. */
    const rep = (o: {
      kind: 'CUT' | 'STEP' | 'PIECE';
      qty: number;
      at: string;
      step?: string;
      stage?: string;
      reversalAt?: string;
      reversalKind?: { step?: string; stage?: string };
    }) => ({
      kind: o.kind,
      createdAt: new Date(o.at),
      reversalOfId: o.reversalAt ? 1n : null,
      lines: [{ qty: o.qty }],
      stepBatch: o.step ? { step: o.step } : null,
      productionBatch: o.stage ? { stage: o.stage } : null,
      reversalOf: o.reversalAt
        ? {
            createdAt: new Date(o.reversalAt),
            stepBatch: o.reversalKind?.step ? { step: o.reversalKind.step } : null,
            productionBatch: o.reversalKind?.stage ? { stage: o.reversalKind.stage } : null,
          }
        : null,
    });
    /** Mô phỏng điều kiện kỳ của truy vấn: lần thường theo createdAt, dòng huỷ theo createdAt của lần gốc. */
    const sổ = (rows: ReturnType<typeof rep>[]) =>
      prisma.floorReport.findMany.mockImplementation(
        (a: {
          where: {
            OR: {
              reversalOfId: unknown;
              createdAt?: { gte: Date; lt: Date };
              reversalOf?: { is: { createdAt: { gte: Date; lt: Date } } };
            }[];
          };
        }) => {
          const [own, rev] = a.where.OR;
          const inR = (d: Date, r: { gte: Date; lt: Date }) => d >= r.gte && d < r.lt;
          return Promise.resolve(
            rows.filter((r) =>
              r.reversalOfId === null
                ? inR(r.createdAt, own.createdAt!)
                : inR(r.reversalOf!.createdAt, rev.reversalOf!.is.createdAt),
            ),
          );
        },
      );
    type Done = {
      kind: string;
      step: string | null;
      stage: string | null;
      unit: string;
      qty: number;
    }[];
    const doneOf = async (from: string, to: string) =>
      (
        (await service.getMyStats('cn-an', { from, to })) as unknown as {
          doneByKind: Done;
        }
      ).doneByKind;

    it('AC36: cắt 6 + Uốn 6 + mảnh Hàn 8 của cùng người -> 3 nhóm riêng (không cộng gộp khác đơn vị)', async () => {
      sổ([
        rep({ kind: 'CUT', qty: 6, at: '2026-12-08T03:00:00Z' }),
        rep({ kind: 'STEP', qty: 6, at: '2026-12-08T04:00:00Z', step: 'UON' }),
        rep({ kind: 'PIECE', qty: 8, at: '2026-12-08T05:00:00Z', stage: 'HAN' }),
      ]);
      const d = await doneOf('2026-12-08', '2026-12-08');
      expect(d).toHaveLength(3);
      expect(d.find((x) => x.kind === 'CUT')).toMatchObject({ qty: 6, unit: 'đoạn' });
      expect(d.find((x) => x.kind === 'STEP')).toMatchObject({ step: 'UON', qty: 6, unit: 'đoạn' });
      expect(d.find((x) => x.kind === 'PIECE')).toMatchObject({
        stage: 'HAN',
        qty: 8,
        unit: 'mảnh',
      });
    });

    it('AC36: lần gốc tháng 10 bị huỷ tháng 11 -> kỳ tháng 11 KHÔNG bị trừ (không có nhóm âm)', async () => {
      sổ([
        rep({ kind: 'CUT', qty: 6, at: '2026-10-10T03:00:00Z' }),
        rep({
          kind: 'CUT',
          qty: -6,
          at: '2026-11-05T03:00:00Z',
          reversalAt: '2026-10-10T03:00:00Z',
        }),
      ]);
      expect(await doneOf('2026-11-01', '2026-11-30')).toEqual([]);
    });

    it('AC36: cùng ca đó, kỳ tháng 10 -> lần gốc và dòng huỷ triệt tiêu về 0, nhóm bị bỏ', async () => {
      sổ([
        rep({ kind: 'CUT', qty: 6, at: '2026-10-10T03:00:00Z' }),
        rep({
          kind: 'CUT',
          qty: -6,
          at: '2026-11-05T03:00:00Z',
          reversalAt: '2026-10-10T03:00:00Z',
        }),
      ]);
      expect(await doneOf('2026-10-01', '2026-10-31')).toEqual([]);
    });

    it('AC36: huỷ một phần (6 -> huỷ 2) trong cùng kỳ gốc -> còn 4; Uốn huỷ lấy loại việc từ lần gốc', async () => {
      sổ([
        rep({ kind: 'STEP', qty: 6, at: '2026-12-02T03:00:00Z', step: 'UON' }),
        rep({
          kind: 'STEP',
          qty: -2,
          at: '2026-12-05T03:00:00Z',
          reversalAt: '2026-12-02T03:00:00Z',
          reversalKind: { step: 'UON' },
        }),
      ]);
      const d = await doneOf('2026-12-01', '2026-12-31');
      expect(d).toHaveLength(1);
      expect(d[0]).toMatchObject({ kind: 'STEP', step: 'UON', qty: 4 });
    });

    it('AC36: doneByKind chỉ đọc theo workerId của người đăng nhập (truy vấn sổ lọc workerId)', async () => {
      sổ([]);
      await doneOf('2026-12-08', '2026-12-08');
      const where = (
        prisma.floorReport.findMany.mock.calls as { where: Record<string, unknown> }[][]
      )[0][0].where;
      expect(where.workerId).toBe('cn-an');
      expect(where.reportedById).toBeUndefined();
    });

    it('AC36: my-stats của A1 lọc theo workerId = A1 (không chỉ theo người mở đợt / người nhập)', async () => {
      await service.getMyStats('cn-an', { from: '2026-12-08', to: '2026-12-08' });
      const wheres = allWheres();
      expect(wheres.length).toBeGreaterThan(0);
      expect(wheres.some((w) => hasKeyValue(w, 'workerId', 'cn-an'))).toBe(true);
    });

    it('AC36 (hồi quy): my-stats bỏ workerId do client gửi - luôn là người đăng nhập', async () => {
      await service.getMyStats('cn-an', {
        from: '2026-12-08',
        to: '2026-12-08',
        workerId: 'cn-khac',
      } as never);
      const wheres = allWheres();
      expect(wheres.some((w) => hasKeyValue(w, 'workerId', 'cn-khac'))).toBe(false);
      expect(wheres.some((w) => hasKeyValue(w, 'reportedById', 'cn-khac'))).toBe(false);
      expect(wheres.some((w) => hasKeyValue(w, 'openedById', 'cn-khac'))).toBe(false);
    });

    it('R12 (hồi quy): báo cáo QLSX không truyền người -> không có điều kiện workerId nào', async () => {
      await service.getStats({ from: '2026-12-08', to: '2026-12-08' });
      expect(allWheres().some((w) => hasKeyValue(w, 'workerId', 'cn-an'))).toBe(false);
    });
  });
});
