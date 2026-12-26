import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma, StockLedgerRefType } from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import {
  SEGMENT_STOCKTAKE_NOT_CONVERTED_MESSAGE,
  StockLedgerService,
} from './stock-ledger.service';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import { StockReservationsService } from './stock-reservations.service';
import { RealtimeService } from '../../realtime/realtime.service';
import {
  IdempotencyKeyInUseException,
  IdempotencyKeyReusedException,
} from '../../common/utils/idempotency.util';

describe('StockLedgerService', () => {
  let service: StockLedgerService;
  let reservations: { getReservedQty: jest.Mock };
  let realtimeStub: { publishEntityChanged: jest.Mock; publishNotificationCreated: jest.Mock };
  let prisma: {
    stockLedger: {
      findUnique: jest.Mock;
      create: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
    };
    warehouse: { findMany: jest.Mock; findUnique: jest.Mock };
    warehouseTransfer: { findMany: jest.Mock };
    productionBatch: { findMany: jest.Mock };
    material: { findUnique: jest.Mock };
    materialIssue: { findMany: jest.Mock };
    packagingIssue: { findMany: jest.Mock };
    materialYieldIssue: { findMany: jest.Mock };
    weavingIssueMaterial: { findMany: jest.Mock };
    steelIssue: { findMany: jest.Mock };
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  };

  const fromWh = { id: 1n, code: 'phoi-son-han', name: 'Phoi Son Han' };
  const toWh = { id: 2n, code: 'vat-tu-tp', name: 'Vat tu TP' };
  const material = { id: 10n, code: 'SAT-25', name: 'Sắt hộp 25x50', unit: 'cây' };

  const ledgerRow = (overrides: Record<string, unknown> = {}) => ({
    id: 100n,
    fromWarehouseId: 1n,
    toWarehouseId: 2n,
    materialId: 10n,
    segmentSpecId: null,
    pieceId: null,
    productVariantId: null,
    qty: { toNumber: () => 5 } as unknown as Prisma.Decimal,
    refType: StockLedgerRefType.ADJUST,
    refId: null,
    idempotencyKey: null,
    note: null,
    createdAt: new Date('2026-08-05T00:00:00Z'),
    createdById: 'user-1',
    stockLengthMm: 6000,
    fromWarehouse: fromWh,
    toWarehouse: toWh,
    material,
    segmentSpec: null,
    piece: null,
    productVariant: null,
    ...overrides,
  });

  beforeEach(() => {
    prisma = {
      stockLedger: {
        findUnique: jest.fn(),
        create: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
      },
      warehouse: {
        findMany: jest.fn().mockResolvedValue([fromWh, toWh]),
        findUnique: jest.fn().mockResolvedValue({ name: 'Kho Thành phẩm' }),
      },
      warehouseTransfer: { findMany: jest.fn().mockResolvedValue([]) },
      productionBatch: { findMany: jest.fn().mockResolvedValue([]) },
      material: { findUnique: jest.fn().mockResolvedValue(null) },
      materialIssue: { findMany: jest.fn().mockResolvedValue([]) },
      packagingIssue: { findMany: jest.fn().mockResolvedValue([]) },
      materialYieldIssue: { findMany: jest.fn().mockResolvedValue([]) },
      weavingIssueMaterial: { findMany: jest.fn().mockResolvedValue([]) },
      steelIssue: { findMany: jest.fn().mockResolvedValue([]) },
      $queryRaw: jest.fn().mockResolvedValue([{ qty: { toNumber: () => 100 } }]),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma))),
    };
    realtimeStub = { publishEntityChanged: jest.fn(), publishNotificationCreated: jest.fn() };
    reservations = { getReservedQty: jest.fn().mockResolvedValue(0) };
    service = new StockLedgerService(
      prisma as unknown as PrismaServiceType,
      realtimeStub as unknown as RealtimeService,
      reservations as unknown as StockReservationsService,
      { list: jest.fn().mockResolvedValue([]) } as unknown as CountableUnitsService,
    );
  });

  describe('postEntry - XOR 4 chân hàng', () => {
    it('rejects when no goods leg is set', async () => {
      await expect(
        service.postEntry({
          fromWarehouseId: 1n,
          toWarehouseId: 2n,
          qty: 5,
          refType: StockLedgerRefType.ADJUST,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.stockLedger.create).not.toHaveBeenCalled();
    });

    it('rejects when 2 goods legs are set at once', async () => {
      await expect(
        service.postEntry({
          fromWarehouseId: 1n,
          toWarehouseId: 2n,
          materialId: 10n,
          pieceId: 20n,
          qty: 5,
          refType: StockLedgerRefType.ADJUST,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it.each([
      ['materialId', { materialId: 10n }],
      ['segmentSpecId', { segmentSpecId: 11n }],
      ['pieceId', { pieceId: 12n }],
      ['productVariantId', { productVariantId: 13n }],
    ])('accepts exactly 1 leg set (%s)', async (_label, leg) => {
      prisma.stockLedger.create.mockResolvedValue(ledgerRow(leg));

      await expect(
        service.postEntry({
          fromWarehouseId: 1n,
          toWarehouseId: 2n,
          ...leg,
          qty: 5,
          refType: StockLedgerRefType.ADJUST,
        }),
      ).resolves.toBeDefined();
    });
  });

  describe('postEntry - business rules', () => {
    it('rejects fromWarehouseId === toWarehouseId', async () => {
      await expect(
        service.postEntry({
          fromWarehouseId: 1n,
          toWarehouseId: 1n,
          materialId: 10n,
          qty: 5,
          refType: StockLedgerRefType.ADJUST,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.stockLedger.create).not.toHaveBeenCalled();
    });

    it('rejects qty <= 0', async () => {
      await expect(
        service.postEntry({
          fromWarehouseId: 1n,
          toWarehouseId: 2n,
          materialId: 10n,
          qty: 0,
          refType: StockLedgerRefType.ADJUST,
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('postEntry - idempotency (POST /stock-ledger/adjust)', () => {
    it('creates a new row when the idempotency key has not been used', async () => {
      prisma.stockLedger.findUnique.mockResolvedValue(null);
      prisma.stockLedger.create.mockResolvedValue(ledgerRow());

      const result = await service.postEntry({
        fromWarehouseId: 1n,
        toWarehouseId: 2n,
        materialId: 10n,
        qty: 5,
        refType: StockLedgerRefType.ADJUST,
        idempotencyKey: 'key-1',
      });

      expect(prisma.stockLedger.create).toHaveBeenCalledTimes(1);
      expect(result.id).toBe('100');
    });

    it('returns the existing row without creating a duplicate when the key was already used', async () => {
      prisma.stockLedger.findUnique.mockResolvedValue(ledgerRow());

      const result = await service.postEntry({
        fromWarehouseId: 1n,
        toWarehouseId: 2n,
        materialId: 10n,
        qty: 5,
        refType: StockLedgerRefType.ADJUST,
        idempotencyKey: 'key-1',
      });

      expect(prisma.stockLedger.create).not.toHaveBeenCalled();
      expect(result.id).toBe('100');
    });

    it('resolves to the winning row when 2 requests race on the same key (P2002)', async () => {
      prisma.stockLedger.findUnique
        .mockResolvedValueOnce(null) // pre-check: chưa thấy
        .mockResolvedValueOnce(ledgerRow()); // fetch lại sau khi thua race
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '7.9.0',
      });
      prisma.stockLedger.create.mockRejectedValue(p2002);

      const result = await service.postEntry({
        fromWarehouseId: 1n,
        toWarehouseId: 2n,
        materialId: 10n,
        qty: 5,
        refType: StockLedgerRefType.ADJUST,
        idempotencyKey: 'key-1',
      });

      expect(result.id).toBe('100');
    });

    it('rethrows a P2002 with no idempotencyKey involved (not a replay, a real conflict)', async () => {
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '7.9.0',
      });
      prisma.stockLedger.create.mockRejectedValue(p2002);

      await expect(
        service.postEntry({
          fromWarehouseId: 1n,
          toWarehouseId: 2n,
          materialId: 10n,
          qty: 5,
          refType: StockLedgerRefType.ADJUST,
        }),
      ).rejects.toBe(p2002);
    });
  });

  describe('adjust', () => {
    // Rà soát 14/11 CK7: sửa tồn đối ứng kho ảo "Cân đối tồn kho" (OPENING_BALANCE) - chân 1 là kho ảo, chân 2 là kho thật.
    beforeEach(() => {
      prisma.warehouse.findMany.mockResolvedValue([
        { id: 1n, code: 'OPENING_BALANCE', name: 'Cân đối tồn kho', isVirtual: true },
        { ...toWh, isVirtual: false },
      ]);
    });

    it('rà soát 14/11 CK7: 2 chân đều là kho thật -> 400 (phải lập phiếu chuyển kho), không ghi sổ', async () => {
      prisma.warehouse.findMany.mockResolvedValue([
        { ...fromWh, isVirtual: false },
        { ...toWh, isVirtual: false },
      ]);
      await expect(
        service.adjust(
          { fromWarehouseId: '1', toWarehouseId: '2', materialId: '10', qty: 5, note: 'x' },
          'idem-ck7',
          'user-1',
          toWh.code,
        ),
      ).rejects.toThrow('lập phiếu chuyển kho');
      expect(prisma.stockLedger.create).not.toHaveBeenCalled();
    });

    it('posts an ADJUST entry carrying the caller and the idempotency key through', async () => {
      prisma.stockLedger.findUnique.mockResolvedValue(null);
      prisma.stockLedger.create.mockResolvedValue(ledgerRow());

      await service.adjust(
        { fromWarehouseId: '1', toWarehouseId: '2', materialId: '10', qty: 5, note: 'kiểm kê' },
        'idem-key-1',
        'user-1',
        null,
      );

      expect(prisma.stockLedger.create).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
          data: expect.objectContaining({
            refType: StockLedgerRefType.ADJUST,
            note: 'kiểm kê',
            idempotencyKey: 'idem-key-1',
            createdBy: { connect: { id: 'user-1' } },
          }),
        }),
      );
    });

    it('allows a scoped caller whose warehouseScope matches the real leg of the entry', async () => {
      prisma.stockLedger.findUnique.mockResolvedValue(null);
      prisma.stockLedger.create.mockResolvedValue(ledgerRow());

      await service.adjust(
        { fromWarehouseId: '1', toWarehouseId: '2', materialId: '10', qty: 5, note: 'kiểm kê' },
        'idem-key-2',
        'user-1',
        toWh.code,
      );

      expect(prisma.stockLedger.create).toHaveBeenCalled();
    });

    it('rejects a scoped caller whose warehouseScope touches neither leg of the entry', async () => {
      const call = service.adjust(
        { fromWarehouseId: '1', toWarehouseId: '2', materialId: '10', qty: 5, note: 'kiểm kê' },
        'idem-key-3',
        'user-1',
        'thanh-pham',
      );
      await expect(call).rejects.toThrow(ForbiddenException);
      await expect(call).rejects.toThrow("giới hạn ở kho 'Kho Thành phẩm'");
      expect(prisma.stockLedger.create).not.toHaveBeenCalled();
    });

    // Medium fix "Sửa nhanh tồn kho" - FE nhập số tuyệt đối rồi tự tính delta từ số cũ đã đọc
    // trước đó (client-side). Không khoá thì 2 người cùng thấy tồn=100 sửa gần như đồng thời cộng
    // dồn sai. expectedCurrentQty là optimistic-lock: FOR UPDATE stock_quant rồi so với tồn THẬT.
    describe('optimistic lock (expectedCurrentQty)', () => {
      it('K3 16/11: không truyền expectedCurrentQty vẫn mở transaction và khoá đúng ô tồn ở kho thật', async () => {
        prisma.stockLedger.findUnique.mockResolvedValue(null);
        prisma.stockLedger.create.mockResolvedValue(ledgerRow());

        await service.adjust(
          { fromWarehouseId: '1', toWarehouseId: '2', materialId: '10', qty: 5, note: 'kiểm kê' },
          'idem-key-4',
          'user-1',
          null,
        );

        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        // Lệnh đầu của transaction là try-lock khoá chống trùng (T3-9); khoá ô tồn là lệnh thứ 2.
        const sql = (
          (prisma.$queryRaw.mock.calls as unknown[][])[1][0] as TemplateStringsArray
        ).join('?');
        expect(sql).toContain('FOR UPDATE');
        expect(sql).toContain('"stockLengthMm" = ?');
        expect(sql).toContain('"spec" = ?');
        expect((prisma.$queryRaw.mock.calls as unknown[][])[1].slice(1)).toEqual([2n, 10n, 0, '']);
        expect(prisma.stockLedger.create).toHaveBeenCalled();
      });

      it('cho qua khi tồn thật KHỚP expectedCurrentQty', async () => {
        prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 100 } }]);
        prisma.stockLedger.findUnique.mockResolvedValue(null);
        prisma.stockLedger.create.mockResolvedValue(ledgerRow());

        await service.adjust(
          {
            fromWarehouseId: '3', // kho ảo opening-balance
            toWarehouseId: '2', // kho thật
            materialId: '10',
            qty: 10,
            note: 'kiểm kê',
            expectedWarehouseId: '2',
            expectedCurrentQty: 100,
          },
          'idem-key-5',
          'user-1',
          null,
        );

        expect(prisma.$transaction).toHaveBeenCalled();
        expect(prisma.stockLedger.create).toHaveBeenCalled();
      });

      it('CHẶN (409) khi tồn thật LỆCH expectedCurrentQty - người khác vừa sửa xong, không được cộng dồn sai', async () => {
        prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 95 } }]); // ai đó vừa trừ về 95
        prisma.stockLedger.findUnique.mockResolvedValue(null);

        await expect(
          service.adjust(
            {
              fromWarehouseId: '3',
              toWarehouseId: '2',
              materialId: '10',
              qty: 10,
              note: 'kiểm kê',
              expectedWarehouseId: '2',
              expectedCurrentQty: 100, // client vẫn thấy 100 (đã cũ)
            },
            'idem-key-6',
            'user-1',
            null,
          ),
        ).rejects.toThrow(ConflictException);
        expect(prisma.stockLedger.create).not.toHaveBeenCalled();
      });

      it('28/11 kiểm kê mảnh (thủ kho Sơn): so tồn đúng ô (kho, mảnh), khớp thì ghi, lệch thì 409 không ghi', async () => {
        prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 40 } }]);
        prisma.stockLedger.findUnique.mockResolvedValue(null);
        prisma.stockLedger.create.mockResolvedValue(ledgerRow());
        const call = (expected: number, key: string) =>
          service.adjust(
            {
              fromWarehouseId: '2',
              toWarehouseId: '1',
              pieceId: '77',
              qty: 4,
              note: 'Kiểm kê mảnh',
              expectedWarehouseId: '2',
              expectedCurrentQty: expected,
            },
            key,
            'user-1',
            toWh.code,
          );

        await call(40, 'idem-piece-1');
        const sql = (
          (prisma.$queryRaw.mock.calls as unknown[][])[1][0] as TemplateStringsArray
        ).join('?');
        expect(sql).toContain('"pieceId" = ?');
        expect((prisma.$queryRaw.mock.calls as unknown[][])[1].slice(1)).toEqual([2n, 77n]);
        expect(prisma.stockLedger.create).toHaveBeenCalledTimes(1);

        await expect(call(45, 'idem-piece-2')).rejects.toThrow(ConflictException);
        expect(prisma.stockLedger.create).toHaveBeenCalledTimes(1);
      });

      it('CHẶN (400) khi expectedWarehouseId không trùng fromWarehouseId hoặc toWarehouseId', async () => {
        await expect(
          service.adjust(
            {
              fromWarehouseId: '1',
              toWarehouseId: '2',
              materialId: '10',
              qty: 10,
              note: 'kiểm kê',
              expectedWarehouseId: '999',
              expectedCurrentQty: 100,
            },
            'idem-key-7',
            'user-1',
            null,
          ),
        ).rejects.toThrow(BadRequestException);
      });

      it('mặc định expectedWarehouseId = fromWarehouseId khi không truyền', async () => {
        prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 100 } }]);
        prisma.stockLedger.findUnique.mockResolvedValue(null);
        prisma.stockLedger.create.mockResolvedValue(ledgerRow());

        await service.adjust(
          {
            fromWarehouseId: '2',
            toWarehouseId: '3',
            materialId: '10',
            qty: 5,
            note: 'kiểm kê',
            expectedCurrentQty: 100,
          },
          'idem-key-8',
          'user-1',
          null,
        );

        expect(prisma.$queryRaw).toHaveBeenCalled();
        expect(prisma.stockLedger.create).toHaveBeenCalled();
      });
    });

    // T3-9 (20/11/2026): gửi lại cùng Idempotency-Key - so vân tay, khác thì 422; đua cùng khoá thì try-lock.
    describe('T3-9 - chống trùng theo Idempotency-Key', () => {
      const dto = {
        fromWarehouseId: '1',
        toWarehouseId: '2',
        materialId: '10',
        qty: 5,
        note: 'kiểm kê',
      };
      // Bút toán đã ghi bằng khoá K: ADJUST, user-1, kho 1 -> 2, vật tư 10, 5, chưa có cây / quy cách.
      const prevRow = (over: Record<string, unknown> = {}) =>
        ledgerRow({ qty: new Prisma.Decimal(5), stockLengthMm: 0, spec: '', ...over });
      const adjust = (over: Record<string, unknown> = {}, user = 'user-1') =>
        service.adjust({ ...dto, ...over }, 'K', user, null);
      const lockSql = () =>
        (prisma.$queryRaw.mock.calls as unknown[][]).map((c) =>
          (c[0] as TemplateStringsArray).join('?'),
        );

      it('gửi lại K cùng nội dung -> trả đúng bút toán cũ, không ghi lại, không phát realtime', async () => {
        prisma.stockLedger.findUnique.mockResolvedValue(prevRow());
        const res = await adjust();
        expect(res.id).toBe('100');
        expect(prisma.stockLedger.create).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(realtimeStub.publishEntityChanged).not.toHaveBeenCalled();
      });

      it('gửi lại K với ghi chú khác -> vẫn trả bút toán cũ (không so ghi chú)', async () => {
        prisma.stockLedger.findUnique.mockResolvedValue(prevRow());
        await expect(adjust({ note: 'ghi chú khác' })).resolves.toBeDefined();
      });

      it.each([
        ['khác số lượng', { qty: 6 }],
        ['khác vật tư', { materialId: '11' }],
        ['khác kho', { toWarehouseId: '3' }],
        ['khác chiều dài cây', { stockLengthMm: 6000 }],
        ['khác quy cách', { spec: 'dày 5cm' }],
      ])('gửi lại K nhưng %s -> 422, sổ không thêm bút toán', async (_l, over) => {
        const all = [
          { id: 1n, code: 'OPENING_BALANCE', name: 'Cân đối', isVirtual: true },
          { ...toWh, isVirtual: false },
          { id: 3n, code: 'kho-3', name: 'Kho 3', isVirtual: false },
        ];
        prisma.warehouse.findMany.mockImplementation((a: { where: { id: { in: bigint[] } } }) =>
          Promise.resolve(all.filter((w) => a.where.id.in.includes(w.id))),
        );
        prisma.stockLedger.findUnique.mockResolvedValue(prevRow());
        await expect(adjust(over)).rejects.toBeInstanceOf(IdempotencyKeyReusedException);
        expect(prisma.stockLedger.create).not.toHaveBeenCalled();
      });

      it('K đã nằm trên bút toán của người khác -> 422, không trả bút toán của họ', async () => {
        prisma.stockLedger.findUnique.mockResolvedValue(prevRow());
        await expect(adjust({}, 'user-2')).rejects.toBeInstanceOf(IdempotencyKeyReusedException);
      });

      it('K đã nằm trên bút toán không phải ADJUST -> 422', async () => {
        prisma.stockLedger.findUnique.mockResolvedValue(
          prevRow({ refType: StockLedgerRefType.WAREHOUSE_TRANSFER }),
        );
        await expect(adjust()).rejects.toBeInstanceOf(IdempotencyKeyReusedException);
      });

      it('câu đầu của transaction là try-lock khoá chống trùng (trước FOR UPDATE ô tồn)', async () => {
        prisma.stockLedger.findUnique.mockResolvedValue(null);
        prisma.stockLedger.create.mockResolvedValue(ledgerRow());
        await adjust();
        const sqls = lockSql();
        expect(sqls[0]).toContain('pg_try_advisory_xact_lock');
        expect((prisma.$queryRaw.mock.calls as unknown[][])[0].slice(1)).toEqual([
          'idem:stock_ledger',
          'K',
        ]);
        expect(sqls[1]).toContain('FOR UPDATE');
      });

      it('đua cùng K (try-lock thất bại) -> 409 IdempotencyKeyInUseException, không ghi', async () => {
        prisma.stockLedger.findUnique.mockResolvedValue(null);
        prisma.$queryRaw.mockResolvedValueOnce([{ ok: false }]);
        await expect(adjust()).rejects.toBeInstanceOf(IdempotencyKeyInUseException);
        expect(prisma.stockLedger.create).not.toHaveBeenCalled();
      });

      it('đọc lại trong transaction thấy bút toán vừa commit -> trả bút toán cũ, không ghi, không phát realtime', async () => {
        prisma.stockLedger.findUnique.mockResolvedValueOnce(null).mockResolvedValue(prevRow());
        const res = await adjust();
        expect(res.id).toBe('100');
        expect(prisma.stockLedger.create).not.toHaveBeenCalled();
        expect(lockSql().some((q) => q.includes('FOR UPDATE'))).toBe(false);
        expect(realtimeStub.publishEntityChanged).not.toHaveBeenCalled();
      });

      it('có expectedCurrentQty: gửi lại cùng K thì trả bút toán cũ, không bị 409 "tồn đã đổi"', async () => {
        prisma.stockLedger.findUnique.mockResolvedValueOnce(null).mockResolvedValue(prevRow());
        // Lệnh 1: try-lock; các lệnh sau (nếu có): tồn thật 999 khác expectedCurrentQty.
        prisma.$queryRaw
          .mockResolvedValueOnce([{ ok: true }])
          .mockResolvedValue([{ qty: { toNumber: () => 999 } }]);
        const res = await adjust({ expectedCurrentQty: 100 });
        expect(res.id).toBe('100');
        expect(prisma.stockLedger.create).not.toHaveBeenCalled();
        expect(realtimeStub.publishEntityChanged).not.toHaveBeenCalled();
      });

      it('có expectedCurrentQty: cũng lấy try-lock chống trùng trước FOR UPDATE', async () => {
        prisma.stockLedger.findUnique.mockResolvedValue(null);
        prisma.stockLedger.create.mockResolvedValue(ledgerRow());
        prisma.$queryRaw
          .mockResolvedValueOnce([{ ok: true }])
          .mockResolvedValue([{ qty: { toNumber: () => 100 } }]);
        await adjust({ expectedCurrentQty: 100 });
        const sqls = lockSql();
        expect(sqls[0]).toContain('pg_try_advisory_xact_lock');
        expect(sqls[1]).toContain('FOR UPDATE');
      });
    });

    describe('K3 16/11 - chặn âm + báo giữ chỗ', () => {
      // Giảm: kho thật (2) -> kho ảo (1).
      const down = (qty: number, extra: Record<string, unknown> = {}) =>
        service.adjust(
          {
            fromWarehouseId: '2',
            toWarehouseId: '1',
            materialId: '10',
            qty,
            note: 'kiểm kê',
            ...extra,
          },
          'idem-k3',
          'user-1',
          null,
        );

      beforeEach(() => {
        prisma.stockLedger.findUnique.mockResolvedValue(null);
        prisma.stockLedger.create.mockResolvedValue(ledgerRow());
        prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 25 } }]);
      });

      it('giảm làm tồn âm -> 400, không ghi sổ (kể cả không gửi expectedCurrentQty)', async () => {
        await expect(down(30)).rejects.toThrow(/tồn sẽ âm/);
        expect(prisma.stockLedger.create).not.toHaveBeenCalled();
      });

      it('giảm đúng bằng tồn -> được (về 0)', async () => {
        const res = await down(25);
        expect(prisma.stockLedger.create).toHaveBeenCalled();
        expect(res.reservationWarning).toBeNull();
      });

      it('tồn mới thấp hơn phần đang giữ cho lệnh -> vẫn ghi, trả cảnh báo nói rõ thiếu bao nhiêu', async () => {
        reservations.getReservedQty.mockResolvedValue(15);
        const res = await down(15, { expectedCurrentQty: 25 });
        expect(prisma.stockLedger.create).toHaveBeenCalled();
        expect(reservations.getReservedQty).toHaveBeenCalledWith(
          expect.anything(),
          2n,
          10n,
          0,
          undefined,
          '',
        );
        expect(res.reservationWarning).toMatch(
          /Tồn mới 10 thấp hơn phần đang giữ .*\(15\) - thiếu 5/,
        );
      });

      it('tăng tồn thì không kiểm âm / giữ chỗ', async () => {
        prisma.$queryRaw.mockResolvedValue([]);
        const res = await service.adjust(
          { fromWarehouseId: '1', toWarehouseId: '2', materialId: '10', qty: 5, note: 'nhập bù' },
          'idem-k3-up',
          'user-1',
          null,
        );
        expect(reservations.getReservedQty).not.toHaveBeenCalled();
        expect(res.reservationWarning).toBeNull();
      });

      it('gọi lại cùng Idempotency-Key -> trả bút toán cũ, không kiểm âm lại (tồn đã trừ theo chính bút toán đó)', async () => {
        // Bút toán cũ khớp vân tay của down(25): ADJUST, user-1, kho 2 -> 1, vật tư 10, 25 (T3-9 so vân tay trước khi trả).
        prisma.stockLedger.findUnique.mockResolvedValue(
          ledgerRow({
            idempotencyKey: 'idem-k3',
            fromWarehouseId: 2n,
            toWarehouseId: 1n,
            qty: new Prisma.Decimal(25),
            stockLengthMm: 0,
            spec: '',
          }),
        );
        prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 0 } }]);
        await expect(down(25)).resolves.toBeDefined();
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma.stockLedger.create).not.toHaveBeenCalled();
      });

      it('chân mảnh (pieceId): khoá theo pieceId ở kho thật, vẫn chặn âm', async () => {
        prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 2 } }]);
        await expect(
          service.adjust(
            { fromWarehouseId: '2', toWarehouseId: '1', pieceId: '77', qty: 3, note: 'x' },
            'idem-k3-p',
            'user-1',
            null,
          ),
        ).rejects.toThrow(/tồn sẽ âm/);
        const sql = (
          (prisma.$queryRaw.mock.calls as unknown[][])[1][0] as TemplateStringsArray
        ).join('?');
        expect(sql).toContain('"pieceId" = ?');
      });
    });

    describe('P3 - chân đoạn (segmentSpecId): chặn khi dữ liệu đoạn chưa chuyển đổi', () => {
      const segAdjust = () =>
        service.adjust(
          { fromWarehouseId: '1', toWarehouseId: '2', segmentSpecId: '11', qty: 3, note: 'x' },
          'idem-seg',
          'user-1',
          null,
        );
      const setup = (reservations: number, productions: number) => {
        const extra = {
          $executeRaw: jest.fn().mockResolvedValue(1),
          segmentReservation: { count: jest.fn().mockResolvedValue(reservations) },
          segmentProduction: { count: jest.fn().mockResolvedValue(productions) },
        };
        Object.assign(prisma, extra);
        prisma.stockLedger.findUnique.mockResolvedValue(null);
        prisma.stockLedger.create.mockResolvedValue(ledgerRow());
        prisma.$queryRaw.mockResolvedValue([]);
        return extra;
      };

      it('2 bảng đoạn theo lệnh cùng trống -> 409 câu chuyển đổi, không ghi sổ', async () => {
        setup(0, 0);
        const err = await segAdjust().catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ConflictException);
        expect((err as ConflictException).message).toBe(SEGMENT_STOCKTAKE_NOT_CONVERTED_MESSAGE);
        expect(prisma.stockLedger.create).not.toHaveBeenCalled();
      });

      it('có dòng ở 1 trong 2 bảng -> ghi bình thường, đếm sau khoá dùng chung chuyển đổi', async () => {
        const extra = setup(0, 1);
        await segAdjust();
        const calls = extra.$executeRaw.mock.calls as [TemplateStringsArray, string][];
        expect(calls[0][0].join('?')).toContain('pg_advisory_xact_lock_shared');
        expect(calls[0][1]).toBe('segment-legacy-conversion');
        expect(prisma.stockLedger.create).toHaveBeenCalled();
      });

      it('chân vật tư (materialId) không bị chặn kể cả khi 2 bảng đoạn trống', async () => {
        const extra = setup(0, 0);
        prisma.$queryRaw.mockResolvedValue([]);
        await service.adjust(
          { fromWarehouseId: '1', toWarehouseId: '2', materialId: '10', qty: 5, note: 'x' },
          'idem-mat',
          'user-1',
          null,
        );
        expect(extra.segmentReservation.count).not.toHaveBeenCalled();
        expect(prisma.stockLedger.create).toHaveBeenCalled();
      });
    });
  });

  describe('findAll', () => {
    it('filters by warehouseId on either leg (from OR to)', async () => {
      prisma.stockLedger.findMany.mockResolvedValue([ledgerRow()]);
      prisma.stockLedger.count.mockResolvedValue(1);

      await service.findAll({
        page: 1,
        limit: 20,
        sortOrder: 'desc' as never,
        warehouseId: '1',
      } as never);

      expect(prisma.stockLedger.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
          where: expect.objectContaining({
            OR: [{ fromWarehouseId: 1n }, { toWarehouseId: 1n }],
          }),
        }),
      );
    });

    it('T3-10: toDate dạng ngày thuần tính hết ngày đó theo giờ VN; fromDate thuần = 00:00 giờ VN', async () => {
      prisma.stockLedger.findMany.mockResolvedValue([]);
      prisma.stockLedger.count.mockResolvedValue(0);

      await service.findAll({
        page: 1,
        limit: 20,
        sortOrder: 'desc' as never,
        fromDate: '2026-11-19',
        toDate: '2026-11-19',
      } as never);

      const where = (
        prisma.stockLedger.findMany.mock.calls[0] as [
          { where: { createdAt: { gte: Date; lte: Date } } },
        ]
      )[0].where;
      expect(where.createdAt.gte.toISOString()).toBe('2026-11-18T17:00:00.000Z');
      expect(where.createdAt.lte.toISOString()).toBe('2026-11-19T16:59:59.999Z');
    });

    it('toDate có giờ cụ thể giữ nguyên', async () => {
      prisma.stockLedger.findMany.mockResolvedValue([]);
      prisma.stockLedger.count.mockResolvedValue(0);

      await service.findAll({
        page: 1,
        limit: 20,
        sortOrder: 'desc' as never,
        toDate: '2026-11-19T10:00:00.000Z',
      } as never);

      const where = (
        prisma.stockLedger.findMany.mock.calls[0] as [{ where: { createdAt: { lte: Date } } }]
      )[0].where;
      expect(where.createdAt.lte.toISOString()).toBe('2026-11-19T10:00:00.000Z');
    });

    it('K5 16/11: thủ kho chỉ đọc bút toán có 1 chân thuộc họ kho mình; tổng kho không lọc', async () => {
      prisma.stockLedger.findMany.mockResolvedValue([]);
      prisma.stockLedger.count.mockResolvedValue(0);
      const q = { page: 1, limit: 20, sortOrder: 'desc' as never } as never;

      await service.findAll(q, 'thanh-pham-1788485485362');
      await service.findAll(q, null);

      const where = (i: number) =>
        (prisma.stockLedger.findMany.mock.calls[i] as [{ where: Record<string, unknown> }])[0]
          .where;
      const fam = { OR: [{ code: 'thanh-pham' }, { code: { startsWith: 'thanh-pham-' } }] };
      expect(where(0).AND).toEqual([{ OR: [{ fromWarehouse: fam }, { toWarehouse: fam }] }]);
      expect(where(1).AND).toBeUndefined();
    });

    // 2026-09-12 (màn "Lịch sử kho"): tên/ĐVT vật tư, tên kho và chiều dài cây đã nằm sẵn trong
    // LEDGER_INCLUDE nhưng trước đây DTO không trả ra - màn lịch sử chỉ hiện được mã trần, không
    // biết "5" là 5 cây hay 5 kg, cũng không phân biệt được 2 lô cùng mã sắt khác chiều dài.
    it('trả kèm tên/ĐVT vật tư, tên 2 kho và chiều dài cây', async () => {
      prisma.stockLedger.findMany.mockResolvedValue([ledgerRow()]);
      prisma.stockLedger.count.mockResolvedValue(1);

      const result = await service.findAll({ page: 1, limit: 20, sortOrder: 'desc' } as never);

      expect(result.data[0]).toEqual(
        expect.objectContaining({
          materialCode: 'SAT-25',
          materialName: 'Sắt hộp 25x50',
          materialUnit: 'cây',
          fromWarehouseName: 'Phoi Son Han',
          toWarehouseName: 'Vat tu TP',
          stockLengthMm: 6000,
        }),
      );
    });

    // Cột "Chứng từ" ở màn Lịch sử kho: CHỈ WarehouseTransfer có `code` đọc được, nguồn khác chỉ có
    // id số nên refCode = null (FE hiện nhãn loại chứng từ thay thế).
    it('tra mã phiếu ("CK-2026-010") cho bút toán chuyển kho, 1 query cho cả trang', async () => {
      prisma.stockLedger.findMany.mockResolvedValue([
        ledgerRow({ refType: StockLedgerRefType.WAREHOUSE_TRANSFER, refId: '77' }),
        ledgerRow({ id: 101n, refType: StockLedgerRefType.WAREHOUSE_TRANSFER, refId: '77' }),
        ledgerRow({ id: 102n, refType: StockLedgerRefType.STEEL_ISSUE, refId: '5' }),
      ]);
      prisma.stockLedger.count.mockResolvedValue(3);
      prisma.warehouseTransfer.findMany.mockResolvedValue([{ id: 77n, code: 'CK-2026-010' }]);

      const result = await service.findAll({ page: 1, limit: 20, sortOrder: 'desc' } as never);

      expect(result.data[0].refCode).toBe('CK-2026-010');
      expect(result.data[1].refCode).toBe('CK-2026-010');
      // Xuất sắt không có mã phiếu -> null, và KHÔNG bị tra nhầm sang bảng chuyển kho.
      expect(result.data[2].refCode).toBeNull();
      expect(prisma.warehouseTransfer.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.warehouseTransfer.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: { in: [77n] } } }),
      );
    });

    // BUG đã sửa (2026-09-14, phát hiện qua test tay thật trên UI - Lịch sử kho hiện mã phiếu
    // chuyển kho "CK-2026-002" cho cả 2 dòng Xuất sắt/Tiêu hao đoạn sắt ngày 11/09, dù 2 dòng đó
    // không liên quan gì tới phiếu chuyển kho nào). Nguyên nhân: `transferCodeById` map key CHỈ LÀ
    // refId trần (không kèm refType), và lookup ở toResponseDto() trước đó KHÔNG kiểm tra
    // row.refType === WAREHOUSE_TRANSFER trước khi tra map - refId của STEEL_ISSUE/SEGMENT_CONSUME
    // TRÙNG SỐ với warehouse_transfers.id (khác bảng, trùng thuần ngẫu nhiên vì cả 2 đều
    // autoincrement riêng) sẽ bị gán NHẦM mã phiếu. Test trên (dòng ~433) tưởng đã che ca này nhưng
    // dùng refId khác nhau (77 vs 5) nên chưa từng thật sự trùng số - test dưới đây mới đúng là ca
    // lặp lại được bug.
    it('KHÔNG gán nhầm mã phiếu chuyển kho khi refId của STEEL_ISSUE trùng SỐ với id 1 WarehouseTransfer (khác bảng)', async () => {
      prisma.stockLedger.findMany.mockResolvedValue([
        ledgerRow({ refType: StockLedgerRefType.WAREHOUSE_TRANSFER, refId: '2' }),
        ledgerRow({ id: 101n, refType: StockLedgerRefType.STEEL_ISSUE, refId: '2' }),
        ledgerRow({ id: 102n, refType: StockLedgerRefType.SEGMENT_CONSUME, refId: '2' }),
      ]);
      prisma.stockLedger.count.mockResolvedValue(3);
      prisma.warehouseTransfer.findMany.mockResolvedValue([{ id: 2n, code: 'CK-2026-002' }]);

      const result = await service.findAll({ page: 1, limit: 20, sortOrder: 'desc' } as never);

      expect(result.data[0].refCode).toBe('CK-2026-002');
      expect(result.data[1].refCode).toBeNull();
      expect(result.data[2].refCode).toBeNull();
    });

    // "Đến: Tổ Phôi" thay vì chung chung "Xưởng sản xuất" - chỉ 2 refType có cột stage thật, các
    // loại khác tổ cố định theo nghiệp vụ nên FE tự suy (không query thừa).
    it('tra đúng tổ (stage) cho bút toán tiêu hao đoạn sắt và xuất vật tư tiêu hao', async () => {
      prisma.stockLedger.findMany.mockResolvedValue([
        ledgerRow({ refType: StockLedgerRefType.SEGMENT_CONSUME, refId: '9' }),
        ledgerRow({ id: 101n, refType: StockLedgerRefType.MATERIAL_ISSUE, refId: '4' }),
        ledgerRow({ id: 102n, refType: StockLedgerRefType.STEEL_ISSUE, refId: '5' }),
      ]);
      prisma.stockLedger.count.mockResolvedValue(3);
      prisma.productionBatch.findMany.mockResolvedValue([{ id: 9n, stage: 'HAN' }]);
      prisma.materialIssue.findMany.mockResolvedValue([{ id: 4n, stage: 'SON' }]);

      const result = await service.findAll({ page: 1, limit: 20, sortOrder: 'desc' } as never);

      expect(result.data[0].refStage).toBe('HAN');
      expect(result.data[1].refStage).toBe('SON');
      // Xuất sắt không có cột stage -> null (FE tự suy "Tổ Phôi").
      expect(result.data[2].refStage).toBeNull();
    });

    it('không query bảng chuyển kho khi trang không có bút toán chuyển kho nào', async () => {
      prisma.stockLedger.findMany.mockResolvedValue([ledgerRow()]);
      prisma.stockLedger.count.mockResolvedValue(1);

      const result = await service.findAll({ page: 1, limit: 20, sortOrder: 'desc' } as never);

      expect(result.data[0].refCode).toBeNull();
      expect(prisma.warehouseTransfer.findMany).not.toHaveBeenCalled();
    });

    // Cột "Mã đơn hàng (PO)" ở màn Lịch sử kho (2026-09-12, theo yêu cầu Sếp) - tra
    // productionOrder.productionInvoiceItem.salesOrder.orderCode cho refType đi qua 1 Lệnh sản
    // xuất cụ thể; STEEL_ISSUE đi thẳng productionInvoice.salesOrder (không qua ProductionOrder).
    it('tra mã đơn hàng (PO) cho bút toán gắn với 1 Lệnh sản xuất cụ thể', async () => {
      prisma.stockLedger.findMany.mockResolvedValue([
        ledgerRow({ refType: StockLedgerRefType.MATERIAL_ISSUE, refId: '4' }),
        ledgerRow({ id: 101n, refType: StockLedgerRefType.STEEL_ISSUE, refId: '5' }),
        ledgerRow({ id: 102n, refType: StockLedgerRefType.PURCHASE, refId: null }),
      ]);
      prisma.stockLedger.count.mockResolvedValue(3);
      prisma.materialIssue.findMany.mockResolvedValue([
        {
          id: 4n,
          productionOrder: { productionInvoiceItem: { salesOrder: { orderCode: 'PO-KH-014' } } },
        },
      ]);
      prisma.steelIssue.findMany.mockResolvedValue([
        { id: 5n, productionInvoice: { salesOrder: null } },
      ]);

      const result = await service.findAll({ page: 1, limit: 20, sortOrder: 'desc' } as never);

      expect(result.data[0].poCode).toBe('PO-KH-014');
      // PI gộp (salesOrder null ở productionInvoice) -> không tra được, trả null thay vì lỗi.
      expect(result.data[1].poCode).toBeNull();
      // refType không gắn Lệnh sản xuất nào (mua hàng) -> null, không query gì thêm cho nó.
      expect(result.data[2].poCode).toBeNull();
    });

    // Cột "Lệnh sản xuất" ở màn Lịch sử kho (2026-09-12, theo yêu cầu Sếp) - "Lệnh sản xuất" LÀ
    // ProductionInvoice/PI trong toàn hệ thống, KHÁC poCode (SalesOrder.orderCode) ở test trên.
    it('tra mã Lệnh sản xuất (PI code) cho bút toán gắn với 1 PI cụ thể', async () => {
      prisma.stockLedger.findMany.mockResolvedValue([
        ledgerRow({ refType: StockLedgerRefType.MATERIAL_ISSUE, refId: '4' }),
        ledgerRow({ id: 101n, refType: StockLedgerRefType.STEEL_ISSUE, refId: '5' }),
        ledgerRow({ id: 102n, refType: StockLedgerRefType.PURCHASE, refId: null }),
      ]);
      prisma.stockLedger.count.mockResolvedValue(3);
      prisma.materialIssue.findMany.mockResolvedValue([
        {
          id: 4n,
          productionOrder: {
            productionInvoiceItem: { productionInvoice: { code: 'PI-2026-005' } },
          },
        },
      ]);
      prisma.steelIssue.findMany.mockResolvedValue([
        { id: 5n, productionInvoice: { code: 'PI-2026-001' } },
      ]);

      const result = await service.findAll({ page: 1, limit: 20, sortOrder: 'desc' } as never);

      expect(result.data[0].piCode).toBe('PI-2026-005');
      expect(result.data[1].piCode).toBe('PI-2026-001');
      // refType không gắn Lệnh sản xuất nào (mua hàng) -> null.
      expect(result.data[2].piCode).toBeNull();
    });
  });
});
