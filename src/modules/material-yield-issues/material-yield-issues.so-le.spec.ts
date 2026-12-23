import { PrismaServiceType } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { NotificationsService } from '../notifications/notifications.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { MaterialYieldIssuesService } from './material-yield-issues.service';

// Rà soát 23/12 - kế hoạch xuất: hàng đếm làm tròn lên PHẦN CÒN LẠI trước, rồi mới trừ phiếu chờ ký.
describe('MaterialYieldIssuesService - kế hoạch xuất hàng đếm (rà soát 23/12)', () => {
  let service: MaterialYieldIssuesService;
  let unit: string;
  let prisma: Record<string, Record<string, jest.Mock>>;

  const order = {
    id: 1n,
    poNumber: 'PO-31-1',
    bomRevisionId: 5n,
    quantity: 10,
    productionInvoiceItemId: 20n,
    productionInvoiceItem: { salesOrder: null, productionInvoice: { code: 'PI-31' } },
  };

  // piece 40: qtyPerUnit=2 -> plannedQty 20; qtyPerPiece 3 / piecesPerBar 12 -> định mức = ceil(5) = 5.
  const yieldRows = () => [
    {
      bomRevisionId: 5n,
      pieceId: 40n,
      materialId: 80n,
      piecesPerBar: 12,
      qtyPerPiece: 3,
      material: { id: 80n, code: 'VTTP-001', name: 'Thanh thử', unit, purchaseRoundUp: null },
    },
  ];

  const pending = (qty: number) =>
    prisma.issueSlipLine.groupBy.mockResolvedValue([
      {
        productionOrderId: 1n,
        materialId: 80n,
        stage: null,
        _sum: { qty: { toNumber: () => qty } },
      },
    ]);
  const issued = (qty: number) =>
    prisma.materialYieldIssue.findMany.mockResolvedValue([
      { materialId: 80n, issuedQty: { toNumber: () => qty } },
    ]);
  const remaining = async () => (await service.getIssuePlan('1'))[0].remainingToIssue;

  beforeEach(() => {
    unit = 'Cái';
    prisma = {
      issueSlipLine: { groupBy: jest.fn().mockResolvedValue([]) },
      materialYieldIssue: { findMany: jest.fn().mockResolvedValue([]) },
      productionOrder: { findUnique: jest.fn().mockResolvedValue(order) },
      pieceMaterialYield: { findMany: jest.fn(() => Promise.resolve(yieldRows())) },
      bomPiece: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 1n, bomRevisionId: 5n, pieceId: 40n, qtyPerUnit: 2 }]),
      },
    };
    service = new MaterialYieldIssuesService(
      prisma as unknown as PrismaServiceType,
      {} as StockLedgerService,
      {} as StockReservationsService,
      {} as NotificationsService,
      {} as RealtimeService,
      { isActive: jest.fn().mockReturnValue(false), get: jest.fn() } as never,
      { list: jest.fn().mockResolvedValue(['Cái', 'Cuộn']), invalidate: jest.fn() } as never,
    );
  });

  it('hàng đếm: còn 4,5 (đã xuất 0,5 của định mức 5), phiếu chờ ký 5 (= trần ceil) -> remainingToIssue 0', async () => {
    issued(0.5);
    pending(5);
    expect(await remaining()).toBe(0);
  });

  it('hàng đếm: còn 4,5, phiếu chờ ký 6 (vượt thật) -> -1', async () => {
    issued(0.5);
    pending(6);
    expect(await remaining()).toBe(-1);
  });

  it('hàng không đếm: định mức 5, đã xuất 0,5, phiếu chờ ký 1 -> 3,5 (giữ cách cũ)', async () => {
    unit = 'Kg';
    issued(0.5);
    pending(1);
    expect(await remaining()).toBe(3.5);
  });
});
