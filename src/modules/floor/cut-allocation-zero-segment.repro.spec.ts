import type { WorkshopScopeService } from '../../common/workshop-scope/workshop-scope.service';
import type { PrismaServiceType } from '../../prisma/prisma.service';
import { CutAllocationService } from './cut-allocation.service';

/**
 * Lỗi Q3 (review QLSX 17/12/2026): bộ giải trả pieces_breakdown có phần tử count = 0, lưu nguyên vào
 * CuttingProposalPatternSegment.countPerBar = 0 -> bảng Chia máy cắt in "600×0" kèm nhãn bước của cỡ đó
 * (cả phiếu in).
 *
 * Hành vi mong muốn: dòng của bảng chia máy chỉ có đoạn thật sự cắt (countPerBar > 0).
 */
describe('Q3 - bảng Chia máy cắt không hiện đoạn có 0 cái/cây', () => {
  const unscoped = { workshopId: null, workshopName: null, visibleWorkshopIds: null };

  const build = (segments: Array<{ countPerBar: number; cutLengthMm: number }>) => {
    const proposal = {
      id: 70n,
      productionInvoiceId: 100n,
      productionOrder: null,
      productionInvoice: { items: [{ productionOrder: { bomRevisionId: 5n, quantity: 2 } }] },
      items: [],
      lines: [
        {
          id: 1n,
          materialId: 7n,
          totalBars: 10,
          bestStockLengthMm: 6000,
          machine: 'laser',
          pieceSummary: [
            { size: 425, demand: 20, produced: 20, names: ['chân'] },
            { size: 600, demand: 0, produced: 0, names: ['thanh ngang'] },
          ],
          material: { id: 7n, code: 'S1', name: 'Sắt hộp', spec: '25x50' },
          patterns: [
            {
              id: 200n,
              patternIndex: 0,
              barCount: 10,
              wastePerBarMm: 12.5,
              bundles: null,
              segments: segments.map((s) => ({
                countPerBar: s.countPerBar,
                segmentSpec: { cutLengthMm: s.cutLengthMm },
              })),
            },
          ],
        },
      ],
    };
    const allocation = {
      id: 1n,
      workshopId: 5n,
      workstationId: 1n,
      productionInvoiceId: 100n,
      cuttingProposalId: 70n,
      patternId: 200n,
      machineClass: 'LASER',
      barCount: 10,
      punchedSegments: null,
      seq: 1,
      isManual: false,
      updatedById: null,
    };
    const db = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      workshop: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 5n, code: 'PHU_AN', name: 'Phú An', isActive: true }),
      },
      systemConfig: { findUnique: jest.fn().mockResolvedValue({ solverMachineByWorkshop: {} }) },
      workstation: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 1n, code: 'L1', name: 'Laze 1', cutMachineType: 'laser' }]),
      },
      productionInvoice: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 100n,
            code: 'PI-100',
            deadline: new Date('2026-11-30T00:00:00+07:00'),
            items: [{ stages: [], bookingLines: [] }],
          },
        ]),
      },
      cuttingProposal: { findMany: jest.fn().mockResolvedValue([proposal]) },
      steelIssue: {
        groupBy: jest
          .fn()
          .mockResolvedValue([
            { productionInvoiceId: 100n, materialId: 7n, _sum: { barCount: 10 } },
          ]),
      },
      stockReservation: { findMany: jest.fn().mockResolvedValue([]) },
      productionOrder: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ productionInvoiceItem: { productionInvoiceId: 100n } }]),
      },
      productionInvoiceItem: { findMany: jest.fn().mockResolvedValue([]) },
      pieceBom: {
        findMany: jest.fn().mockResolvedValue([
          {
            bomRevisionId: 5n,
            pieceId: 1n,
            qtyPerPiece: 2,
            processSteps: ['UON', 'DAP'],
            segmentSpec: { materialId: 7n, cutLengthMm: { toNumber: () => 425 } },
          },
          {
            bomRevisionId: 5n,
            pieceId: 2n,
            qtyPerPiece: 1,
            processSteps: ['KHOAN'],
            segmentSpec: { materialId: 7n, cutLengthMm: { toNumber: () => 600 } },
          },
        ]),
      },
      bomPiece: {
        findMany: jest.fn().mockResolvedValue([
          { bomRevisionId: 5n, pieceId: 1n, qtyPerUnit: 1 },
          { bomRevisionId: 5n, pieceId: 2n, qtyPerUnit: 1 },
        ]),
      },
      cutAllocation: { findMany: jest.fn().mockResolvedValue([allocation]) },
    };
    return new CutAllocationService(
      db as unknown as PrismaServiceType,
      {
        getScope: jest.fn().mockResolvedValue(unscoped),
      } as unknown as WorkshopScopeService,
    );
  };

  it('Q3: kiểu cắt có đoạn 600 với countPerBar = 0 -> dòng bảng chia KHÔNG có đoạn 600 (chỉ còn 425)', async () => {
    const service = build([
      { countPerBar: 2, cutLengthMm: 425 },
      { countPerBar: 0, cutLengthMm: 600 },
    ]);

    const board = await service.getBoard('u1', '5');

    expect(board.rows).toHaveLength(1);
    expect(board.rows[0].segments.map((s) => s.cutLengthMm)).toEqual([425]);
    // Mọi đoạn hiện ra đều phải cắt được ít nhất 1 cái/cây.
    expect(board.rows[0].segments.every((s) => s.countPerBar > 0)).toBe(true);
    // Nhãn bước (khoan...) của cỡ 600 cũng không lọt lên dòng.
    expect(board.rows[0].segments.flatMap((s) => s.steps)).not.toContain('KHOAN');
  });

  it('Q3: kiểu cắt toàn đoạn thật (không có 0) giữ nguyên, xếp từ dài đến ngắn', async () => {
    const service = build([
      { countPerBar: 2, cutLengthMm: 425 },
      { countPerBar: 3, cutLengthMm: 600 },
    ]);

    const board = await service.getBoard('u1', '5');

    expect(board.rows[0].segments.map((s) => [s.cutLengthMm, s.countPerBar])).toEqual([
      [600, 3],
      [425, 2],
    ]);
  });
});
