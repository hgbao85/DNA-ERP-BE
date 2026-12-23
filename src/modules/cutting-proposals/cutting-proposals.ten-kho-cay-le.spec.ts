import { ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { AppConfig } from '../../config/configuration';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { SolverClientService } from './solver-client.service';
import { CuttingProposalsService } from './cutting-proposals.service';

/**
 * Việc "Đổi xưởng rồi Đã kiểm" (22/12/2026, hướng a), phía phương án cắt:
 *  - câu 409 của cổng tồn nháp dùng TÊN kho (không mã kho, không số id kho);
 *  - hàm chỉ đọc preSolvedStockShortReasonFor để "Đã kiểm" hỏi trước tồn xưởng mới.
 * Dữ liệu giả: Xưởng Phú An (id 1) / Phước An (id 2) / Phú Tài (id 3, gia công ngoài, xưởng cấp = Phú An).
 */
type ShortReasonFn = (cuttingProposalId: bigint, invoiceId: bigint) => Promise<string | null>;

const WH_PHU_AN = { id: 800n, code: 'phoi-son-han', kind: 'PHOI', workshopId: 1n };
const WH_PHUOC_AN = { id: 810n, code: 'phoi-son-han-phoi-pha', kind: 'PHOI', workshopId: 2n };
const WH_NAMES: Record<string, string> = {
  '800': 'Kho Phôi Phú An',
  '810': 'Kho Phôi Phước An',
};
const WORKSHOPS: Record<string, Record<string, unknown>> = {
  '1': { id: 1n, name: 'Xưởng Phú An', isOutsourced: false, supplyWorkshopId: null },
  '2': { id: 2n, name: 'Xưởng Phước An', isOutsourced: false, supplyWorkshopId: null },
  '3': { id: 3n, name: 'Xưởng Phú Tài', isOutsourced: true, supplyWorkshopId: 1n },
};

// Dòng SAT-004: 10 cây, kiểu cắt dùng 5 cây lẻ 5850 mm + 5 cây chiều dài mua 6000 mm.
const LINE = {
  id: 300n,
  materialId: 200n,
  feasible: true,
  totalBars: 10,
  bestStockLengthMm: 6000,
};

describe('CuttingProposalsService - tên kho trong câu lỗi cổng tồn nháp + preSolvedStockShortReasonFor', () => {
  let service: CuttingProposalsService;
  let prisma: {
    cuttingProposal: {
      findUnique: jest.Mock;
      findMany: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
    cuttingProposalPattern: { findMany: jest.Mock };
    material: { findMany: jest.Mock };
    productionInvoiceItem: { findFirst: jest.Mock };
    workshop: { findUnique: jest.Mock; findMany: jest.Mock };
    warehouse: { findFirst: jest.Mock; findUnique: jest.Mock; findMany: jest.Mock };
    stockQuant: { findFirst: jest.Mock };
    segmentReservationLog: { findMany: jest.Mock };
    segmentSpec: { findMany: jest.Mock };
    $queryRaw: jest.Mock;
  };
  let stockReservationsService: { getAvailableQty: jest.Mock };
  let segmentStock: { readSurplusMany: jest.Mock };
  let stockQty: number;
  let namesAvailable: boolean;
  /** Xưởng của lệnh (id) - ProductionInvoiceItem.workshopId. */
  let invoiceWorkshopId: bigint | null;
  const prevSegmentEnv = process.env.SEGMENT_STOCK_ENABLED;

  const mockDecimal = (n: number) => ({ toNumber: () => n, valueOf: () => n });

  const build = (withSegmentStock = false) =>
    new CuttingProposalsService(
      prisma as unknown as PrismaServiceType,
      {} as unknown as SolverClientService,
      { get: jest.fn() } as unknown as ConfigService<AppConfig, true>,
      stockReservationsService as unknown as StockReservationsService,
      { emit: jest.fn(), resolve: jest.fn() } as unknown as NotificationsService,
      { publishEntityChanged: jest.fn() } as unknown as RealtimeService,
      withSegmentStock ? (segmentStock as never) : undefined,
    );

  // Hàm mới chưa có trong service: gọi lười qua ép kiểu để file vẫn biên dịch (code cũ đỏ vì "is not a function").
  const shortReasonFor =
    (svc: CuttingProposalsService): ShortReasonFn =>
    (cuttingProposalId, invoiceId) =>
      (
        svc as unknown as { preSolvedStockShortReasonFor: ShortReasonFn }
      ).preSolvedStockShortReasonFor(cuttingProposalId, invoiceId);

  beforeEach(() => {
    stockQty = 0;
    namesAvailable = true;
    invoiceWorkshopId = 2n; // lệnh đã đổi sang Xưởng Phước An
    prisma = {
      cuttingProposal: {
        findUnique: jest.fn().mockResolvedValue({ id: 70n, lines: [LINE], requestParams: null }),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      cuttingProposalPattern: {
        findMany: jest.fn().mockResolvedValue([
          { lineId: 300n, stockLengthMm: 5850, barCount: 5 },
          { lineId: 300n, stockLengthMm: 6000, barCount: 5 },
        ]),
      },
      material: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 200n, code: 'SAT-004', warehouse: { ...WH_PHU_AN } }]),
      },
      productionInvoiceItem: {
        findFirst: jest.fn(() =>
          Promise.resolve(invoiceWorkshopId == null ? null : { workshopId: invoiceWorkshopId }),
        ),
      },
      workshop: {
        findUnique: jest.fn(({ where }: { where: { id: bigint } }) =>
          Promise.resolve(WORKSHOPS[where.id.toString()] ?? null),
        ),
        findMany: jest.fn(({ where }: { where: { id: { in: bigint[] } } }) =>
          Promise.resolve(
            where.id.in
              .map((id) => WORKSHOPS[id.toString()])
              .filter((w): w is Record<string, unknown> => w != null),
          ),
        ),
      },
      warehouse: {
        // Kho Phôi theo xưởng (WorkshopWarehouseResolver.findKindOf).
        findFirst: jest.fn(({ where }: { where: { workshopId: bigint } }) =>
          Promise.resolve(
            where.workshopId === 2n ? WH_PHUOC_AN : where.workshopId === 1n ? WH_PHU_AN : null,
          ),
        ),
        findUnique: jest.fn().mockResolvedValue(null),
        // Tên kho (mới): truy vấn theo danh sách id.
        findMany: jest.fn(({ where }: { where: { id: { in: bigint[] } } }) =>
          Promise.resolve(
            namesAvailable
              ? where.id.in
                  .filter((id) => WH_NAMES[id.toString()] != null)
                  .map((id) => ({ id, name: WH_NAMES[id.toString()] }))
              : [],
          ),
        ),
      },
      stockQuant: {
        findFirst: jest.fn(() => Promise.resolve({ qty: mockDecimal(stockQty) })),
      },
      segmentReservationLog: { findMany: jest.fn().mockResolvedValue([]) },
      segmentSpec: { findMany: jest.fn().mockResolvedValue([]) },
      // Cổng có khoá: câu FOR UPDATE của stock_quant trả số tồn.
      $queryRaw: jest.fn(() => Promise.resolve([{ qty: mockDecimal(stockQty) }])),
    };
    stockReservationsService = {
      getAvailableQty: jest.fn((_tx: unknown, _w: unknown, _m: unknown, onHand: number) =>
        Promise.resolve(onHand),
      ),
    };
    segmentStock = { readSurplusMany: jest.fn().mockResolvedValue(new Map()) };
    service = build();
  });

  afterEach(() => {
    process.env.SEGMENT_STOCK_ENABLED = prevSegmentEnv;
  });

  const expectNoWarehouseCodeOrId = (message: string) => {
    expect(message).not.toContain('phoi-son-han');
    expect(message).not.toMatch(/kho phoi/);
  };

  describe('cổng chỉ đọc (assertPreSolvedStockStillAvailable)', () => {
    it('thiếu cây lẻ ở kho Phôi xưởng mới -> câu có "Kho Phôi Phước An", KHÔNG có mã kho / "kho phoi"', async () => {
      let error: unknown;
      try {
        await service.assertPreSolvedStockStillAvailable(70n, 7n);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(ConflictException);
      const message = (error as ConflictException).message;
      expect(message).toContain(
        'SAT-004 cây lẻ 5850 mm: nháp dùng 5 cây, Kho Phôi Phước An nay còn 0 cây chưa bị giữ',
      );
      expectNoWarehouseCodeOrId(message);
      // Phần đầu / đuôi của câu 409 giữ nguyên.
      expect(message).toContain('Tồn kho đã thay đổi từ lúc tính cắt nháp - ');
      expect(message).toContain('QLSX tính lại nháp với tồn mới.');
    });

    it('truyền xưởng QLSX chọn (tham số thứ 3) -> kiểm đúng kho Phôi xưởng đó và gọi tên kho đó', async () => {
      invoiceWorkshopId = 1n; // trong DB lệnh còn ở Phú An, nhưng QLSX đang gửi sang Phước An
      await expect(service.assertPreSolvedStockStillAvailable(70n, 7n, 2n)).rejects.toThrow(
        /Kho Phôi Phước An nay còn 0 cây chưa bị giữ/,
      );
    });

    it('đủ cây lẻ -> qua (xanh trên code cũ, chủ đích giữ hành vi)', async () => {
      stockQty = 5;
      await expect(service.assertPreSolvedStockStillAvailable(70n, 7n)).resolves.toBeUndefined();
    });

    it('kho không tra được tên -> không văng lỗi lạ, rơi về chữ cũ "kho <mã>" (xanh trên code cũ, giữ hành vi)', async () => {
      namesAvailable = false;
      await expect(service.assertPreSolvedStockStillAvailable(70n, 7n)).rejects.toThrow(
        /SAT-004 cây lẻ 5850 mm: nháp dùng 5 cây, kho phoi-son-han-phoi-pha nay còn 0 cây chưa bị giữ/,
      );
    });

    it('AC-a6 Phú Tài: lệnh ở xưởng gia công ngoài -> đọc tồn ở Kho Phôi Phú An (xưởng cấp); thiếu thì câu nêu "Kho Phôi Phú An"', async () => {
      invoiceWorkshopId = 3n;
      await expect(service.assertPreSolvedStockStillAvailable(70n, 7n)).rejects.toThrow(
        /SAT-004 cây lẻ 5850 mm: nháp dùng 5 cây, Kho Phôi Phú An nay còn 0 cây chưa bị giữ/,
      );
      expect(prisma.stockQuant.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ warehouseId: 800n, stockLengthMm: 5850 }) as unknown,
        }),
      );
    });
  });

  describe('cổng có khoá (assertPreSolvedOddBarsInTx)', () => {
    const tx = () => prisma as unknown as PrismaTx;

    it('thiếu cây lẻ -> câu có "Kho Phôi Phước An ... chưa thuộc lệnh nào", KHÔNG có mã kho; đuôi "vừa được Sếp duyệt" giữ nguyên', async () => {
      // Lệnh khác vừa được Sếp duyệt dùng chung 1 cây lẻ 5850 mm (chưa giữ chỗ).
      stockQty = 6;
      prisma.cuttingProposal.findMany.mockResolvedValueOnce([
        {
          id: 71n,
          productionInvoiceId: 51n,
          lines: [{ ...LINE, id: 301n, totalBars: 2 }],
        },
      ]);
      prisma.cuttingProposalPattern.findMany.mockImplementation(
        ({ where }: { where: { lineId: { in: bigint[] } } }) =>
          Promise.resolve(
            where.lineId.in.includes(301n)
              ? [{ lineId: 301n, stockLengthMm: 5850, barCount: 2 }]
              : [
                  { lineId: 300n, stockLengthMm: 5850, barCount: 5 },
                  { lineId: 300n, stockLengthMm: 6000, barCount: 5 },
                ],
          ),
      );

      let error: unknown;
      try {
        await service.assertPreSolvedOddBarsInTx(tx(), 70n, 7n);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(ConflictException);
      const message = (error as ConflictException).message;
      expect(message).toContain(
        'SAT-004 cây lẻ 5850 mm: nháp dùng 5 cây, Kho Phôi Phước An còn 4 cây chưa thuộc lệnh nào (2 cây vừa được Sếp duyệt cho lệnh khác)',
      );
      expectNoWarehouseCodeOrId(message);
      expect(message).toContain('Tồn kho đã thay đổi từ lúc tính cắt nháp - ');
      expect(message).toContain('Sếp từ chối lệnh này để QLSX tính lại nháp với tồn mới.');
    });

    it('thiếu cây lẻ, không lệnh nào đang chờ giữ -> câu có tên kho, không đuôi "vừa được Sếp duyệt"', async () => {
      stockQty = 1;
      await expect(service.assertPreSolvedOddBarsInTx(tx(), 70n, 7n)).rejects.toThrow(
        /nháp dùng 5 cây, Kho Phôi Phước An còn 1 cây chưa thuộc lệnh nào(?!.*vừa được Sếp duyệt)/,
      );
    });

    it('đủ cây lẻ -> qua (xanh trên code cũ, chủ đích giữ hành vi)', async () => {
      stockQty = 5;
      await expect(service.assertPreSolvedOddBarsInTx(tx(), 70n, 7n)).resolves.toBeUndefined();
    });
  });

  describe('preSolvedStockShortReasonFor (hàm chỉ đọc mới cho "Đã kiểm")', () => {
    it('thiếu cây lẻ ở xưởng hiện tại của lệnh -> trả chuỗi lý do có tên kho; không ghi gì', async () => {
      const reason = await shortReasonFor(service)(70n, 7n);

      expect(reason).toBe(
        'SAT-004 cây lẻ 5850 mm: nháp dùng 5 cây, Kho Phôi Phước An nay còn 0 cây chưa bị giữ',
      );
      expect(prisma.cuttingProposal.update).not.toHaveBeenCalled();
      expect(prisma.cuttingProposal.updateMany).not.toHaveBeenCalled();
      // Đọc đúng kho Phôi xưởng HIỆN TẠI của lệnh (Phước An), không phải kho Phú An mặc định của vật tư.
      expect(prisma.stockQuant.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ warehouseId: 810n, stockLengthMm: 5850 }) as unknown,
        }),
      );
    });

    it('đủ tồn -> null', async () => {
      stockQty = 5;
      await expect(shortReasonFor(service)(70n, 7n)).resolves.toBeNull();
    });

    it('chỉ dùng cây chiều dài mua (không cây lẻ) -> null dù kho trống (thiếu thì mua thêm)', async () => {
      prisma.cuttingProposalPattern.findMany.mockResolvedValue([
        { lineId: 300n, stockLengthMm: 6000, barCount: 10 },
      ]);
      await expect(shortReasonFor(service)(70n, 7n)).resolves.toBeNull();
    });

    it('AC-a6 Phú Tài: lệnh ở xưởng gia công ngoài (xưởng cấp Phú An) đủ tồn ở Kho Phôi Phú An -> null', async () => {
      invoiceWorkshopId = 3n;
      stockQty = 5;
      await expect(shortReasonFor(service)(70n, 7n)).resolves.toBeNull();
      expect(prisma.stockQuant.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ warehouseId: 800n }) as unknown,
        }),
      );
    });

    it('kho không có tên trong dữ liệu -> vẫn chạy, rơi về "kho <mã>", không văng lỗi', async () => {
      namesAvailable = false;
      await expect(shortReasonFor(service)(70n, 7n)).resolves.toBe(
        'SAT-004 cây lẻ 5850 mm: nháp dùng 5 cây, kho phoi-son-han-phoi-pha nay còn 0 cây chưa bị giữ',
      );
    });

    it('không có phương án (đã xoá) -> null', async () => {
      prisma.cuttingProposal.findUnique.mockResolvedValue(null);
      await expect(shortReasonFor(service)(70n, 7n)).resolves.toBeNull();
    });
  });

  describe('AC-a5: đoạn tồn nằm ở kho Phôi xưởng khác', () => {
    // Phương án tính ở Phú An dùng 2 đoạn tồn ở Kho Phôi Phú An (id 800); lệnh nay làm ở Phước An (kho Phôi id 810).
    const arrangeSegment = () => {
      process.env.SEGMENT_STOCK_ENABLED = 'true';
      service = build(true);
      prisma.cuttingProposal.findUnique.mockResolvedValue({
        id: 70n,
        lines: [],
        requestParams: {
          segment_stock_use: [
            { warehouse_id: '800', segment_spec_id: '100', segment_steps: '', qty: 2 },
          ],
        },
      });
    };

    it('câu nêu "Kho Phôi Phú An" (kho của đoạn tồn) và "Xưởng Phước An" (xưởng hiện tại), KHÔNG in số id kho', async () => {
      arrangeSegment();

      const reason = await shortReasonFor(service)(70n, 7n);

      expect(reason).not.toBeNull();
      expect(reason).toContain(
        'nháp dùng đoạn tồn ở Kho Phôi Phú An, lệnh nay làm ở Xưởng Phước An',
      );
      expect(reason).not.toMatch(/\b800\b/);
      expect(reason).not.toMatch(/\b810\b/);
      expect(reason).not.toMatch(/kho \d/);
      // Không đọc tồn đoạn ở kho khác xưởng.
      expect(segmentStock.readSurplusMany).not.toHaveBeenCalled();
    });

    it('qua cổng chỉ đọc: câu 409 cũng nêu tên kho + tên xưởng, không số id kho', async () => {
      arrangeSegment();

      let error: unknown;
      try {
        await service.assertPreSolvedStockStillAvailable(70n, 7n);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(ConflictException);
      const message = (error as ConflictException).message;
      expect(message).toContain('Kho Phôi Phú An');
      expect(message).toContain('Xưởng Phước An');
      expect(message).not.toMatch(/kho \d/);
    });

    it('không tra được tên kho / xưởng -> chữ chung "kho Phôi của xưởng khác" / "xưởng khác", vẫn không in id', async () => {
      arrangeSegment();
      namesAvailable = false;
      prisma.workshop.findUnique.mockResolvedValue(null);
      prisma.workshop.findMany.mockResolvedValue([]);

      const reason = await shortReasonFor(service)(70n, 7n);

      expect(reason).toContain(
        'nháp dùng đoạn tồn ở kho Phôi của xưởng khác, lệnh nay làm ở xưởng khác',
      );
      expect(reason).not.toMatch(/\b800\b/);
    });
  });
});
