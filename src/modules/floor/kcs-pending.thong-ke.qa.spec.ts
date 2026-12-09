import { countKcsByStage, listKcsPendingItems } from './kcs-pending.util';

/**
 * UB6 (QA, Gói 2 - thống kê nhập thay công nhân, 08/12/2026) - số đỏ KCS / "chờ lâu" đếm đúng MỘT nhóm cho công đoạn phụ CẢ TỔ.
 * AC18 (nhóm Uốn cả tổ là 1 nhóm dù 2 công nhân, 2 người nhập), R3 (đợt riêng và đợt cả tổ đếm đúng 1 lần mỗi nhóm).
 *
 * Dòng `step_batches` mới có cờ `isTeam` (Bước 0). Mock trả sẵn dòng; test nói về HÀNH VI: bao nhiêu nhóm, chờ từ lúc nào.
 */
const T = (h: number, m = 0) => new Date(Date.UTC(2026, 11, 8, h, m));

interface Fixture {
  stepBatch?: unknown[];
  stepBundle?: unknown[];
  activePis?: bigint[];
  orders?: { id: bigint; pi: bigint }[];
}

function makeDb(f: Fixture) {
  const rows = (x?: unknown[]) => ({ findMany: jest.fn().mockResolvedValue(x ?? []) });
  return {
    cutBundle: rows(),
    stepBatch: rows(f.stepBatch),
    stepBundle: rows(f.stepBundle),
    productionBatch: rows(),
    pieceStepBatch: rows(),
    pieceStepBundle: rows(),
    materialYieldStepBatch: rows(),
    materialYieldStepBundle: rows(),
    productionInvoice: rows((f.activePis ?? []).map((id) => ({ id }))),
    productionOrder: rows(
      (f.orders ?? []).map((o) => ({
        id: o.id,
        productionInvoiceItem: { productionInvoiceId: o.pi },
      })),
    ),
  };
}

const run = (f: Fixture) => listKcsPendingItems(makeDb(f) as never);

/** 1 lần nhập Uốn (PI 1, sắt 7, SKU 10). `reportedById` = người NHẬP; `isTeam` = đi vào nhóm cả tổ. */
const uon = (reportedById: string, isTeam: boolean, createdAt: Date, over: object = {}) => ({
  productionInvoiceId: 1n,
  materialId: 7n,
  step: 'UON',
  productionOrderId: 10n,
  reportedById,
  isTeam,
  createdAt,
  floorReports: [],
  ...over,
});

const world = { activePis: [1n], orders: [{ id: 10n, pi: 1n }] };

describe('UB6 kcs-pending: nhóm công đoạn phụ cả tổ (AC18, R3)', () => {
  it('AC18: 2 lần nhập Uốn cả tổ do 2 người nhập khác nhau (TK gộp + TK thứ hai) -> ĐÚNG 1 nhóm, số đỏ đếm 1', async () => {
    const items = await run({
      stepBatch: [uon('tk-gop', true, T(1)), uon('tkp2', true, T(2))],
      ...world,
    });
    const open = items.filter((i) => i.kind === 'STEP' && i.state === 'OPEN');
    expect(open).toHaveLength(1);
    expect(countKcsByStage(items).phoi).toBe(1);
  });

  it('AC18 (ca trộn): nhóm riêng của công nhân A1 (trước khi bật) + nhóm cả tổ cùng khoá -> 2 nhóm, không nuốt nhau', async () => {
    const items = await run({
      stepBatch: [
        uon('cn-a1', false, T(1)),
        uon('cn-a1', false, T(2)),
        uon('tk-gop', true, T(3)),
        uon('tkp2', true, T(4)),
      ],
      ...world,
    });
    expect(items.filter((i) => i.kind === 'STEP' && i.state === 'OPEN')).toHaveLength(2);
    expect(countKcsByStage(items).phoi).toBe(2);
  });

  it('AC18: nhóm cả tổ chờ từ lần nhập SỚM NHẤT của mọi người (chờ lâu tính 1 mốc cho cả nhóm)', async () => {
    const items = await run({
      stepBatch: [
        uon('tkp2', true, T(5), { floorReports: [{ createdAt: T(5, 10) }] }),
        uon('tk-gop', true, T(2), { floorReports: [{ createdAt: T(2, 30) }] }),
      ],
      ...world,
    });
    const open = items.filter((i) => i.kind === 'STEP' && i.state === 'OPEN');
    expect(open).toHaveLength(1);
    expect(open[0].waitingSince).toEqual(T(2, 30));
  });

  it('AC18 (hồi quy, giữ khi bỏ người khỏi khoá): nhóm cả tổ của SKU khác hoặc công đoạn khác là nhóm khác', async () => {
    const items = await run({
      stepBatch: [
        uon('tk-gop', true, T(1)),
        uon('tk-gop', true, T(1), { productionOrderId: 11n }),
        uon('tk-gop', true, T(1), { step: 'DAP' }),
      ],
      activePis: [1n],
      orders: [
        { id: 10n, pi: 1n },
        { id: 11n, pi: 1n },
      ],
    });
    expect(items.filter((i) => i.kind === 'STEP' && i.state === 'OPEN')).toHaveLength(3);
  });

  it('R3 (hồi quy): xưởng tắt - mỗi công nhân 1 nhóm riêng như cũ; cùng công nhân 2 lần vẫn 1 nhóm', async () => {
    const items = await run({
      stepBatch: [uon('cn-a1', false, T(1)), uon('cn-a1', false, T(2)), uon('cn-a2', false, T(2))],
      ...world,
    });
    expect(items.filter((i) => i.kind === 'STEP' && i.state === 'OPEN')).toHaveLength(2);
  });
});
