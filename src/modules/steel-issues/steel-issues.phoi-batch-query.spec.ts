import {
  CutBundleStatus,
  ProcessStep,
  ProductionOrderStatus,
  SteelIssueStatus,
} from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { SteelIssuesService } from './steel-issues.service';
import { PhoiStepProgressDto } from './dto/phoi-progress-response.dto';

/**
 * Gói 2.1 (hiệu năng, 23/12/2026): getPhoiProgressBatch KHÔNG được truy vấn lặp theo từng PI / từng công đoạn.
 * Đo trên bản sao DB: 80 PI = 451 truy vấn (~5 / PI). Bản đúng: tải gộp 1 lần cho cả lô.
 * - Ca "đếm" (loadPlanSurplus 1 lần, systemConfig tối đa 1 lần): đỏ trên code lặp từng PI.
 * - Ca "so sánh": kết quả từng PI trong lô == gọi riêng 1 PI (bảo vệ số liệu, xanh cả trước lẫn sau khi sửa).
 */

const decimal = (n: number) => ({ toNumber: () => n, toString: () => String(n) });

type Where = Record<string, unknown>;
type Args = { where?: Where } | undefined;

/** Lấy danh sách `{ in: [...] }` ở đường dẫn lồng; ném lỗi nếu where không đúng dạng lô (bản giả không nuốt truy vấn lạ). */
function inList(args: Args, path: string[], label: string): bigint[] {
  let cur: unknown = args?.where;
  for (const key of path) {
    if (cur === null || typeof cur !== 'object' || !(key in cur)) {
      throw new Error(
        `${label}: where thiếu '${path.join('.')}' (args=${JSON.stringify(args, replacer)})`,
      );
    }
    cur = (cur as Record<string, unknown>)[key];
  }
  const list = (cur as { in?: unknown } | null)?.in;
  if (!Array.isArray(list)) throw new Error(`${label}: '${path.join('.')}' phải là { in: [...] }`);
  return list as bigint[];
}
function replacer(_k: string, v: unknown): unknown {
  return typeof v === 'bigint' ? v.toString() : v;
}
const has = (list: bigint[], v: bigint) => list.some((x) => x === v);

const PI_IDS = [1n, 2n, 3n];
const orderIdOf = (pi: bigint) => 10n + pi;
const revOf = (pi: bigint) => 50n + pi;
const proposalOf = (pi: bigint) => 100n + pi;
const qtyOf = (pi: bigint) => Number(pi) * 10;
const SPEC = 30n;
const MATERIAL = 30n;

function makePrisma(): {
  fake: PrismaServiceType;
  coverageProbeCalls: () => bigint[][];
  systemConfigCalls: () => number;
} {
  const orderRows = PI_IDS.map((pi) => ({
    id: orderIdOf(pi),
    bomRevisionId: revOf(pi),
    quantity: qtyOf(pi),
    floorStage: 'ACTIVE',
    status: ProductionOrderStatus.IN_PROGRESS,
    productionInvoiceItem: { productionInvoiceId: pi },
  }));
  const bomPieceRows = PI_IDS.map((pi) => ({
    bomRevisionId: revOf(pi),
    pieceId: 20n + pi,
    qtyPerUnit: 1,
  }));
  const pieceBomRows = PI_IDS.map((pi) => ({
    bomRevisionId: revOf(pi),
    pieceId: 20n + pi,
    qtyPerPiece: 4,
    processSteps: [ProcessStep.CAT, ProcessStep.UON],
    segmentSpecId: SPEC,
    segmentSpec: {
      id: SPEC,
      materialId: MATERIAL,
      cutLengthMm: decimal(745),
      material: { id: MATERIAL, code: 'ST-18', name: 'Sắt vuông 18x18', spec: null },
    },
  }));

  const probeCalls: bigint[][] = [];
  let configCalls = 0;

  const models = {
    productionInvoice: {
      findMany: jest.fn((args: Args) => {
        const ids = inList(args, ['id'], 'productionInvoice.findMany');
        return Promise.resolve(PI_IDS.filter((p) => has(ids, p)).map((id) => ({ id })));
      }),
    },
    steelReturn: {
      findMany: jest.fn((args: Args) => {
        inList(args, ['productionInvoiceId'], 'steelReturn.findMany');
        return Promise.resolve([]);
      }),
    },
    productionOrder: {
      findMany: jest.fn((args: Args) => {
        const ids = inList(
          args,
          ['productionInvoiceItem', 'productionInvoiceId'],
          'productionOrder.findMany',
        );
        return Promise.resolve(
          orderRows.filter((o) => has(ids, o.productionInvoiceItem.productionInvoiceId)),
        );
      }),
    },
    bomPiece: {
      findMany: jest.fn((args: Args) => {
        const ids = inList(args, ['bomRevisionId'], 'bomPiece.findMany');
        return Promise.resolve(bomPieceRows.filter((b) => has(ids, b.bomRevisionId)));
      }),
    },
    pieceBom: {
      findMany: jest.fn((args: Args) => {
        const ids = inList(args, ['bomRevisionId'], 'pieceBom.findMany');
        const specs = (args?.where?.segmentSpecId as { in?: bigint[] } | undefined)?.in;
        return Promise.resolve(
          pieceBomRows.filter(
            (b) => has(ids, b.bomRevisionId) && (!specs || has(specs, b.segmentSpecId)),
          ),
        );
      }),
    },
    steelIssue: {
      findMany: jest.fn((args: Args) => {
        const ids = inList(args, ['productionInvoiceId'], 'steelIssue.findMany');
        return Promise.resolve(
          PI_IDS.filter((p) => has(ids, p)).map((p) => ({
            productionInvoiceId: p,
            materialId: MATERIAL,
            barCount: 5,
            barLengthMm: 6000,
            status: SteelIssueStatus.RECEIVED,
            receivedBarCount: 5,
            reworkOfId: null,
          })),
        );
      }),
    },
    cutPatternSegment: {
      findMany: jest.fn((args: Args) => {
        const ids = inList(
          args,
          ['cutBundle', 'steelIssue', 'productionInvoiceId'],
          'cutPatternSegment',
        );
        return Promise.resolve(
          PI_IDS.filter((p) => has(ids, p)).map((p) => ({
            segmentSpecId: SPEC,
            qty: 5 * Number(p),
            cutBundle: {
              productionOrderId: orderIdOf(p),
              status: CutBundleStatus.QC_PASSED,
              steelIssue: { productionInvoiceId: p },
            },
          })),
        );
      }),
    },
    qcReviewSegment: {
      findMany: jest.fn(() => Promise.resolve([])),
    },
    stepBatchSegment: {
      findMany: jest.fn((args: Args) => {
        const ids = inList(args, ['stepBatch', 'productionInvoiceId'], 'stepBatchSegment.findMany');
        return Promise.resolve(
          PI_IDS.filter((p) => has(ids, p)).map((p) => ({
            segmentSpecId: SPEC,
            qty: 2 * Number(p),
            stepBatch: {
              productionOrderId: orderIdOf(p),
              step: ProcessStep.UON,
              productionInvoiceId: p,
              stepBundle: null,
            },
          })),
        );
      }),
    },
    cuttingProposalLine: { findMany: jest.fn(() => Promise.resolve([])) },
    stockReservation: {
      findMany: jest.fn((args: Args) => {
        inList(args, ['productionInvoiceId'], 'stockReservation.findMany');
        return Promise.resolve([]);
      }),
    },
    systemConfig: {
      findUnique: jest.fn((args: { where?: { id?: number } } | undefined) => {
        if (args?.where?.id !== 1) throw new Error('systemConfig.findUnique: phải tra id = 1');
        configCalls += 1;
        return Promise.resolve({
          solverTrimStartMm: 10,
          solverBladeWidthMm: decimal(1),
          solverMctdTrimStartMm: 0,
          solverMctdBladeWidthMm: decimal(2.5),
        });
      }),
    },
    // Phần trong loadPlanSurplus: mỗi PI có 1 phương án đã duyệt phủ đúng lệnh của nó, cắt dư 20 đoạn/cây x 10 cây.
    cuttingPlanCoverage: {
      findMany: jest.fn((args: Args) => {
        if (args?.where && 'productionOrderId' in args.where) {
          const ids = inList(args, ['productionOrderId'], 'cuttingPlanCoverage.findMany(dò)');
          probeCalls.push(ids);
          return Promise.resolve(
            PI_IDS.filter((p) => has(ids, orderIdOf(p))).map((p) => ({
              cuttingProposalId: proposalOf(p),
            })),
          );
        }
        const ids = inList(args, ['cuttingProposalId'], 'cuttingPlanCoverage.findMany(phủ)');
        return Promise.resolve(
          PI_IDS.filter((p) => has(ids, proposalOf(p))).map((p) => ({
            cuttingProposalId: proposalOf(p),
            productionOrder: {
              id: orderIdOf(p),
              bomRevisionId: revOf(p),
              quantity: qtyOf(p),
              status: ProductionOrderStatus.IN_PROGRESS,
            },
          })),
        );
      }),
    },
    cuttingProposalPatternSegment: {
      findMany: jest.fn((args: Args) => {
        const ids = inList(
          args,
          ['pattern', 'line', 'cuttingProposalId'],
          'cuttingProposalPatternSegment.findMany',
        );
        return Promise.resolve(
          PI_IDS.filter((p) => has(ids, proposalOf(p))).map((p) => ({
            segmentSpecId: SPEC,
            countPerBar: 20,
            pattern: { barCount: 10, line: { cuttingProposalId: proposalOf(p) } },
          })),
        );
      }),
    },
    segmentReservationLog: {
      findMany: jest.fn((args: Args) => {
        const refIds = (args?.where?.refId as { in?: string[] } | undefined)?.in;
        if (!Array.isArray(refIds))
          throw new Error('segmentReservationLog.findMany: thiếu refId.in');
        return Promise.resolve([]);
      }),
    },
  };

  // Bản giả ném lỗi khi gặp bảng / hàm không có trong danh sách (không nuốt lời gọi lạ).
  const bag: Record<string, unknown> = models;
  const strict = new Proxy(bag, {
    get(target, prop) {
      if (typeof prop === 'symbol' || prop in target) return target[prop as string];
      if (prop === 'then') return undefined;
      throw new Error(`prisma.${prop}: bảng không có trong bản giả - lời gọi lạ`);
    },
  });
  return {
    fake: strict as unknown as PrismaServiceType,
    coverageProbeCalls: () => probeCalls,
    systemConfigCalls: () => configCalls,
  };
}

function makeService(fake: PrismaServiceType): SteelIssuesService {
  return new SteelIssuesService(
    fake,
    {} as unknown as StockLedgerService,
    {} as unknown as StockReservationsService,
    {} as unknown as NotificationsService,
    {} as unknown as RealtimeService,
  );
}

describe('SteelIssuesService.getPhoiProgressBatch - tải gộp, không lặp theo PI (Gói 2.1)', () => {
  const ids = PI_IDS.map(String);

  it('AC 2.1-a: lô 3 PI có công đoạn phụ -> dò phương án đã duyệt (loadPlanSurplus) đúng 1 lần cho mọi lệnh con của cả lô', async () => {
    const { fake, coverageProbeCalls } = makePrisma();
    const result = await makeService(fake).getPhoiProgressBatch(ids);

    expect(Object.keys(result).sort()).toEqual(ids);
    const calls = coverageProbeCalls();
    expect(calls).toHaveLength(1);
    expect([...calls[0]].sort()).toEqual(PI_IDS.map(orderIdOf).sort());
  });

  it('AC 2.1-b: lô 3 PI -> systemConfig.findUnique đúng 1 lần cho cả lô (cấu hình phải được đọc)', async () => {
    const { fake, systemConfigCalls } = makePrisma();
    await makeService(fake).getPhoiProgressBatch(ids);

    expect(systemConfigCalls()).toBe(1);
  });

  it('AC 2.1-c: kết quả từng PI trong lô == gọi riêng 1 PI (số liệu không đổi sau khi gộp)', async () => {
    const batch = await makeService(makePrisma().fake).getPhoiProgressBatch(ids);

    for (const id of ids) {
      const single = await makeService(makePrisma().fake).getPhoiProgressBatch([id]);
      expect(Object.keys(single)).toEqual([id]);
      expect(batch[id]).toEqual(single[id]);
    }
    // Phải có số thật để so (không so rỗng với rỗng): có công đoạn UON, có đoạn dư theo phương án.
    const first = batch['1'][0];
    expect(first.steps.map((s) => s.step)).toEqual([ProcessStep.UON]);
    expect(first.segments[0].required).toBeGreaterThan(0);
    expect(first.segments[0].byOrder[0].planSurplus).toBe(160);
    expect(batch['3'][0].segments[0].byOrder[0].planSurplus).toBe(80);
  });
});

// ───────────────────────────────────────────────────────────────────────────────────────────────
// Ca so sánh LÔ với đường 1 PI tự nạp đoạn dư (getPhoiProgress + getStepProgress), trên dữ liệu khó:
// 1 phương án duyệt phủ lệnh của CẢ 2 PI (lệnh chủ id nhỏ nhất nằm ở PI kia), có đoạn dư lấy từ kho (SURPLUS_IN / RELEASE) chia cho
// nhiều lệnh, 1 lệnh huỷ cắt tiếp (cutContinued) và 1 lệnh huỷ hẳn (CANCELLED, không cắt tiếp).
// ───────────────────────────────────────────────────────────────────────────────────────────────
const S_PROPOSAL = 200n;
const S_SPEC_STEPS = 'UON';
type SOrder = {
  id: bigint;
  pi: bigint;
  rev: bigint;
  quantity: number;
  status: ProductionOrderStatus;
  /** Có trong truy vấn lệnh của tiến độ Phôi (huỷ hẳn thì KHÔNG: NOT_CANCELLED_ORDER / CUT_CONTINUED_ORDER). */
  inProgressQuery: boolean;
};
const S_ORDERS: SOrder[] = [
  {
    id: 10n,
    pi: 2n,
    rev: 51n,
    quantity: 10,
    status: ProductionOrderStatus.IN_PROGRESS,
    inProgressQuery: true,
  },
  {
    id: 11n,
    pi: 1n,
    rev: 51n,
    quantity: 20,
    status: ProductionOrderStatus.IN_PROGRESS,
    inProgressQuery: true,
  },
  {
    id: 12n,
    pi: 1n,
    rev: 52n,
    quantity: 5,
    status: ProductionOrderStatus.IN_PROGRESS,
    inProgressQuery: true,
  },
  // huỷ + cho cắt tiếp: vẫn nạp (cutContinued)
  {
    id: 13n,
    pi: 2n,
    rev: 51n,
    quantity: 8,
    status: ProductionOrderStatus.CANCELLED,
    inProgressQuery: true,
  },
  // huỷ hẳn: không nạp ở tiến độ Phôi, nhưng vẫn là lệnh phủ của phương án
  {
    id: 14n,
    pi: 1n,
    rev: 51n,
    quantity: 6,
    status: ProductionOrderStatus.CANCELLED,
    inProgressQuery: false,
  },
];

function makeScenarioPrisma(): { fake: PrismaServiceType; probeCalls: () => bigint[][] } {
  const probes: bigint[][] = [];
  const spec = {
    id: SPEC,
    materialId: MATERIAL,
    cutLengthMm: decimal(745),
    material: { id: MATERIAL, code: 'ST-18', name: 'Sắt vuông 18x18', spec: null },
  };
  const bomPieceRows = [
    { bomRevisionId: 51n, pieceId: 21n, qtyPerUnit: 1 },
    { bomRevisionId: 52n, pieceId: 22n, qtyPerUnit: 3 },
  ];
  const pieceBomRows = [
    {
      bomRevisionId: 51n,
      pieceId: 21n,
      qtyPerPiece: 4,
      processSteps: [ProcessStep.CAT, ProcessStep.UON],
      segmentSpecId: SPEC,
      segmentSpec: spec,
    },
    {
      bomRevisionId: 52n,
      pieceId: 22n,
      qtyPerPiece: 2,
      processSteps: [ProcessStep.CAT, ProcessStep.UON],
      segmentSpecId: SPEC,
      segmentSpec: spec,
    },
  ];
  const piOf = (id: bigint) => S_ORDERS.find((o) => o.id === id)!.pi;
  const pis = [1n, 2n];
  const cutRows = [
    { order: 11n, qty: 30 },
    { order: 12n, qty: 5 },
    { order: 14n, qty: 4 },
    { order: 10n, qty: 15 },
    { order: 13n, qty: 3 },
  ];
  const stepRows = [
    { order: 11n, qty: 12 },
    { order: 10n, qty: 6 },
  ];
  const piList = (args: Args, path: string[], label: string) => inList(args, path, label);

  const models = {
    productionInvoice: {
      findMany: jest.fn((args: Args) => {
        const ids = piList(args, ['id'], 'productionInvoice.findMany');
        return Promise.resolve(pis.filter((p) => has(ids, p)).map((id) => ({ id })));
      }),
      findUnique: jest.fn((args: { where?: { id?: bigint } }) => {
        const id = args.where?.id;
        if (id === undefined || !pis.includes(id)) return Promise.resolve(null);
        return Promise.resolve({ id });
      }),
    },
    steelReturn: {
      findMany: jest.fn((args: Args) => {
        piList(args, ['productionInvoiceId'], 'steelReturn.findMany');
        return Promise.resolve([]);
      }),
    },
    productionOrder: {
      findMany: jest.fn((args: Args) => {
        const ids = piList(
          args,
          ['productionInvoiceItem', 'productionInvoiceId'],
          'productionOrder.findMany',
        );
        return Promise.resolve(
          S_ORDERS.filter((o) => o.inProgressQuery && has(ids, o.pi)).map((o) => ({
            id: o.id,
            bomRevisionId: o.rev,
            quantity: o.quantity,
            floorStage: 'ACTIVE',
            status: o.status,
            productionInvoiceItem: { productionInvoiceId: o.pi },
          })),
        );
      }),
    },
    bomPiece: {
      findMany: jest.fn((args: Args) => {
        const ids = piList(args, ['bomRevisionId'], 'bomPiece.findMany');
        return Promise.resolve(bomPieceRows.filter((b) => has(ids, b.bomRevisionId)));
      }),
    },
    pieceBom: {
      findMany: jest.fn((args: Args) => {
        const ids = piList(args, ['bomRevisionId'], 'pieceBom.findMany');
        const specs = (args?.where?.segmentSpecId as { in?: bigint[] } | undefined)?.in;
        return Promise.resolve(
          pieceBomRows.filter(
            (b) => has(ids, b.bomRevisionId) && (!specs || has(specs, b.segmentSpecId)),
          ),
        );
      }),
    },
    steelIssue: {
      findMany: jest.fn((args: Args) => {
        const ids = piList(args, ['productionInvoiceId'], 'steelIssue.findMany');
        return Promise.resolve(
          pis
            .filter((p) => has(ids, p))
            .map((p) => ({
              productionInvoiceId: p,
              materialId: MATERIAL,
              barCount: 5,
              barLengthMm: 6000,
              status: SteelIssueStatus.RECEIVED,
              receivedBarCount: 5,
              reworkOfId: null,
            })),
        );
      }),
    },
    cutPatternSegment: {
      findMany: jest.fn((args: Args) => {
        const ids = piList(
          args,
          ['cutBundle', 'steelIssue', 'productionInvoiceId'],
          'cutPatternSegment',
        );
        return Promise.resolve(
          cutRows
            .filter((r) => has(ids, piOf(r.order)))
            .map((r) => ({
              segmentSpecId: SPEC,
              qty: r.qty,
              cutBundle: {
                productionOrderId: r.order,
                status: CutBundleStatus.QC_PASSED,
                steelIssue: { productionInvoiceId: piOf(r.order) },
              },
            })),
        );
      }),
    },
    qcReviewSegment: { findMany: jest.fn(() => Promise.resolve([])) },
    stepBatchSegment: {
      findMany: jest.fn((args: Args) => {
        const ids = piList(args, ['stepBatch', 'productionInvoiceId'], 'stepBatchSegment');
        return Promise.resolve(
          stepRows
            .filter((r) => has(ids, piOf(r.order)))
            .map((r) => ({
              segmentSpecId: SPEC,
              qty: r.qty,
              stepBatch: {
                productionOrderId: r.order,
                step: ProcessStep.UON,
                productionInvoiceId: piOf(r.order),
                stepBundle: null,
              },
            })),
        );
      }),
    },
    cuttingProposalLine: { findMany: jest.fn(() => Promise.resolve([])) },
    stockReservation: {
      findMany: jest.fn((args: Args) => {
        piList(args, ['productionInvoiceId'], 'stockReservation.findMany');
        return Promise.resolve([]);
      }),
    },
    systemConfig: {
      findUnique: jest.fn(() =>
        Promise.resolve({
          solverTrimStartMm: 10,
          solverBladeWidthMm: decimal(1),
          solverMctdTrimStartMm: 0,
          solverMctdBladeWidthMm: decimal(2.5),
        }),
      ),
    },
    cuttingPlanCoverage: {
      findMany: jest.fn((args: Args) => {
        if (args?.where && 'productionOrderId' in args.where) {
          const ids = piList(args, ['productionOrderId'], 'cuttingPlanCoverage(dò)');
          probes.push(ids);
          return Promise.resolve(
            S_ORDERS.filter((o) => has(ids, o.id)).map(() => ({ cuttingProposalId: S_PROPOSAL })),
          );
        }
        const ids = piList(args, ['cuttingProposalId'], 'cuttingPlanCoverage(phủ)');
        if (!has(ids, S_PROPOSAL)) return Promise.resolve([]);
        return Promise.resolve(
          S_ORDERS.map((o) => ({
            cuttingProposalId: S_PROPOSAL,
            productionOrder: {
              id: o.id,
              bomRevisionId: o.rev,
              quantity: o.quantity,
              status: o.status,
            },
          })),
        );
      }),
    },
    cuttingProposalPatternSegment: {
      findMany: jest.fn((args: Args) => {
        const ids = piList(args, ['pattern', 'line', 'cuttingProposalId'], 'patternSegment');
        if (!has(ids, S_PROPOSAL)) return Promise.resolve([]);
        // Làm ra 30 đoạn / cây x 10 cây = 300 đoạn.
        return Promise.resolve([
          {
            segmentSpecId: SPEC,
            countPerBar: 30,
            pattern: { barCount: 10, line: { cuttingProposalId: S_PROPOSAL } },
          },
        ]);
      }),
    },
    segmentReservationLog: {
      findMany: jest.fn((args: Args) => {
        const refIds = (args?.where?.refId as { in?: string[] } | undefined)?.in;
        if (!Array.isArray(refIds))
          throw new Error('segmentReservationLog.findMany: thiếu refId.in');
        if (!refIds.includes(S_PROPOSAL.toString())) return Promise.resolve([]);
        const reservation = { segmentSpecId: SPEC, segmentSteps: S_SPEC_STEPS };
        // Lấy 150 đoạn từ kho, nhả lại 10 -> giữ 140, chia cho lệnh 10 / 11 / 12 (các lệnh còn chạy dùng đúng cỡ + bộ công đoạn).
        return Promise.resolve([
          { refId: S_PROPOSAL.toString(), kind: 'SURPLUS_IN', qty: decimal(150), reservation },
          { refId: S_PROPOSAL.toString(), kind: 'RELEASE', qty: decimal(10), reservation },
        ]);
      }),
    },
  };

  const bag: Record<string, unknown> = models;
  const strict = new Proxy(bag, {
    get(target, prop) {
      if (typeof prop === 'symbol' || prop in target) return target[prop as string];
      if (prop === 'then') return undefined;
      throw new Error(`prisma.${prop}: bảng không có trong bản giả - lời gọi lạ`);
    },
  });
  return { fake: strict as unknown as PrismaServiceType, probeCalls: () => probes };
}

describe('getPhoiProgressBatch == đường 1 PI tự nạp đoạn dư (phương án phủ 2 PI, đoạn dư từ kho, lệnh huỷ)', () => {
  /** Đường 1 PI: getPhoiProgress (Cắt) + getStepProgress từng công đoạn phụ, ghép như getPhoiProgressBatch. */
  async function singlePath(service: SteelIssuesService, id: string) {
    const items = await service.getPhoiProgress(id);
    for (const it of await service.getStepProgress(id, ProcessStep.UON)) {
      const target = items.find((m) => m.materialId === it.materialId);
      if (target) {
        target.steps.push(
          new PhoiStepProgressDto({ step: ProcessStep.UON, segments: it.segments }),
        );
      }
    }
    return items;
  }

  it('AC 2.1-d: từng PI trong lô == đường 1 PI (toEqual cả object), dữ liệu có số khác 0', async () => {
    const { fake, probeCalls } = makeScenarioPrisma();
    const service = makeService(fake);
    const batch = await service.getPhoiProgressBatch(['1', '2']);
    // Lô: dò phương án đúng 1 lần cho cả 4 lệnh được nạp (lệnh 14 huỷ hẳn không được nạp).
    expect(probeCalls()).toHaveLength(1);
    expect([...probeCalls()[0]].sort()).toEqual([10n, 11n, 12n, 13n]);

    for (const id of ['1', '2']) {
      const single = await singlePath(makeService(makeScenarioPrisma().fake), id);
      expect(batch[id]).toEqual(single);
    }

    // Không so rỗng với rỗng: PI 2 giữ lệnh chủ id nhỏ nhất (10) nên hưởng đoạn dư; PI 1 nhận đoạn lấy từ kho chia cho lệnh 11 / 12.
    const orderOf = (pi: string, order: string) =>
      batch[pi][0].segments[0].byOrder.find((o) => o.productionOrderId === order)!;
    expect(orderOf('2', '10').planSurplus).toBe(234);
    expect(orderOf('1', '11').planSurplus).toBe(0);
    expect(orderOf('1', '11').required).toBeLessThan(orderOf('1', '11').baseRequired);
    expect(orderOf('1', '12').required).toBeLessThan(orderOf('1', '12').baseRequired);
    // Lệnh huỷ cắt tiếp mang cờ cutContinued; lệnh huỷ hẳn (14) hiện thành nhóm riêng nhưng KHÔNG cộng vào số của cỡ đoạn.
    expect(orderOf('2', '13').cutContinued).toBe(true);
    const seg1 = batch['1'][0].segments[0];
    expect(orderOf('1', '14').done).toBe(4);
    expect(seg1.done).toBe(
      seg1.byOrder.filter((o) => o.productionOrderId !== '14').reduce((s, o) => s + o.done, 0),
    );
    expect(batch['1'][0].steps.map((s) => s.step)).toEqual([ProcessStep.UON]);
  });
});
