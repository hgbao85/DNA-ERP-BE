import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import {
  MfgStage,
  ReservationStatus,
  StockLedgerRefType,
  TransferStatus,
} from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { WarehouseTransfersService } from './warehouse-transfers.service';
import * as piLock from '../../common/utils/pi-workshop-lock.util';
import { WorkshopWarehouseResolver } from '../stock/workshop-warehouse.util';
import {
  IdempotencyKeyInUseException,
  IdempotencyKeyReusedException,
} from '../../common/utils/idempotency.util';
import { RealtimeService } from '../../realtime/realtime.service';

describe('WarehouseTransfersService', () => {
  let service: WarehouseTransfersService;
  let realtimeStub: { publishEntityChanged: jest.Mock; publishNotificationCreated: jest.Mock };
  let stockLedgerService: { postEntry: jest.Mock };
  let stockReservationsService: { getAvailableQty: jest.Mock; getSharedIssueQty: jest.Mock };
  let notificationsService: { emit: jest.Mock; resolve: jest.Mock };
  let workshopMove: {
    moveReservationsInTx: jest.Mock;
    getPlans: jest.Mock;
    notifyMovesNeeded: jest.Mock;
  };
  let prisma: {
    warehouse: { findUnique: jest.Mock };
    material: { findMany: jest.Mock };
    cancelledGoodsTransfer: { findMany: jest.Mock };
    warehouseTransfer: {
      create: jest.Mock;
      findUnique: jest.Mock;
      findUniqueOrThrow: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
    warehouseTransferReservation: {
      createMany: jest.Mock;
      updateMany: jest.Mock;
    };
    warehouseTransferPieceItem: { findMany: jest.Mock; update: jest.Mock; aggregate: jest.Mock };
    warehouseTransferItem: { update: jest.Mock; aggregate: jest.Mock; count: jest.Mock };
    workshop: { findUnique: jest.Mock };
    productionOrder: { findMany: jest.Mock };
    bomPiece: { findMany: jest.Mock };
    productionBatch: { findMany: jest.Mock };
    stockQuant: { findMany: jest.Mock };
    $queryRaw: jest.Mock;
    $executeRaw: jest.Mock;
    $transaction: jest.Mock;
  };

  const phoiSonHan = {
    id: 1n,
    code: 'phoi-son-han',
    name: 'Phoi Son Han',
    kind: 'PHOI',
    workshopId: 1n,
  };
  // Đợt 7 (9 kho): kho Hàn Phú An / Phôi Phước An.
  const hanPA = {
    id: 6n,
    code: 'phoi-son-han-han-pa',
    name: 'Kho Han PA',
    kind: 'HAN',
    workshopId: 1n,
  };
  const hanPHA = {
    id: 8n,
    code: 'phoi-son-han-han-pha',
    name: 'Kho Han PhA',
    kind: 'HAN',
    workshopId: 2n,
  };
  const sonPA = {
    id: 9n,
    code: 'phoi-son-han-son-pa',
    name: 'Kho Son PA',
    kind: 'SON',
    workshopId: 1n,
  };
  const phoiPHA = {
    id: 7n,
    code: 'phoi-son-han-phoi-pha',
    name: 'Kho Phoi PhA',
    kind: 'PHOI',
    workshopId: 2n,
  };
  const vatTuTp = { id: 2n, code: 'vat-tu-tp', name: 'Vat tu TP' };
  const thanhPham = { id: 3n, code: 'thanh-pham', name: 'Thanh pham' };
  // Kho phụ (2026-09-03) - xác nhận routing giờ so theo GIA ĐÌNH, không còn map cứng theo đúng 1
  // code cố định (isValidTransferRoute()).
  const vatTuTp2 = { id: 4n, code: 'vat-tu-tp-2', name: 'Vat tu TP 2' };
  // Kho ảo (2026-09-15) - điểm đối ứng bút toán kép, không phải kho vật lý.
  const openingBalance = {
    id: 5n,
    code: 'OPENING_BALANCE',
    name: 'Doi ung ton kho ban dau',
    isVirtual: true,
  };

  const transferRow = (overrides: Record<string, unknown> = {}) => ({
    id: 50n,
    code: 'CK-2026-001',
    fromWarehouseId: 1n,
    toWarehouseId: 2n,
    status: TransferStatus.PENDING,
    planFormId: null,
    rejectionReason: null,
    note: null,
    createdAt: new Date('2026-08-05T00:00:00Z'),
    confirmedAt: null,
    rejectedAt: null,
    fromWarehouse: phoiSonHan,
    toWarehouse: vatTuTp,
    createdById: 'user-creator',
    items: [
      {
        id: 500n,
        materialId: 10n,
        materialName: 'Sat 25',
        unit: 'kg',
        quantity: { toNumber: () => 30, valueOf: () => 30 }, // Prisma.Decimal thật có cả valueOf
        note: null,
      },
    ],
    pieceItems: [],
    ...overrides,
  });

  beforeEach(() => {
    prisma = {
      warehouse: { findUnique: jest.fn() },
      // CK11 14/11: tên + đơn vị dòng phiếu lấy từ danh mục vật tư (mặc định: mọi id hỏi tới đều có, đơn vị 'kg').
      material: {
        findMany: jest.fn((args: { where: { id: { in: bigint[] } } }) =>
          Promise.resolve(args.where.id.in.map((id) => ({ id, name: 'Sat 25', unit: 'kg' }))),
        ),
      },
      cancelledGoodsTransfer: { findMany: jest.fn().mockResolvedValue([]) },
      warehouseTransfer: {
        create: jest.fn(),
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      warehouseTransferReservation: {
        createMany: jest.fn(),
        updateMany: jest.fn(),
      },
      warehouseTransferPieceItem: {
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
        aggregate: jest.fn().mockResolvedValue({ _sum: { quantity: null } }),
      },
      warehouseTransferItem: {
        update: jest.fn(),
        aggregate: jest.fn().mockResolvedValue({ _sum: { quantity: null } }),
        count: jest.fn().mockResolvedValue(0),
      },
      // Mã xưởng cho số phiếu CK-<mã kho giao>-NNN.
      workshop: {
        findUnique: jest.fn(({ where }: { where: { id: bigint } }) =>
          Promise.resolve({ code: where.id === 2n ? 'PHUOC_AN' : 'PHU_AN' }),
        ),
      },
      productionOrder: { findMany: jest.fn().mockResolvedValue([]) },
      bomPiece: { findMany: jest.fn().mockResolvedValue([]) },
      productionBatch: { findMany: jest.fn().mockResolvedValue([]) },
      stockQuant: { findMany: jest.fn().mockResolvedValue([]) },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $executeRaw: jest.fn().mockResolvedValue(0),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma))),
    };
    stockLedgerService = { postEntry: jest.fn() };
    // Mặc định trả nguyên onHand (không giữ chỗ nào) - khớp hành vi cũ trước H1 fix cho các test
    // không quan tâm tới reservation.
    stockReservationsService = {
      getSharedIssueQty: jest.fn(),
      getAvailableQty: jest.fn((_tx, _warehouseId, _materialId, onHand: number) =>
        Promise.resolve(onHand),
      ),
    };
    notificationsService = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue(undefined),
    };
    realtimeStub = { publishEntityChanged: jest.fn(), publishNotificationCreated: jest.fn() };
    workshopMove = {
      moveReservationsInTx: jest.fn(),
      getPlans: jest.fn().mockResolvedValue([]),
      notifyMovesNeeded: jest.fn().mockResolvedValue(undefined),
    };
    service = new WarehouseTransfersService(
      prisma as unknown as PrismaServiceType,
      stockLedgerService as unknown as StockLedgerService,
      stockReservationsService as unknown as StockReservationsService,
      notificationsService as unknown as NotificationsService,
      realtimeStub as unknown as RealtimeService,
      workshopMove as never,
    );

    prisma.warehouse.findUnique.mockImplementation(
      ({ where }: { where: { id?: bigint; code?: string } }) => {
        const all = [
          phoiSonHan,
          vatTuTp,
          thanhPham,
          vatTuTp2,
          openingBalance,
          hanPA,
          phoiPHA,
          hanPHA,
          sonPA,
        ];
        if (where.id !== undefined)
          return Promise.resolve(all.find((w) => w.id === where.id) ?? null);
        return Promise.resolve(all.find((w) => w.code === where.code) ?? null);
      },
    );
  });

  describe('create', () => {
    // 19/11: kho gửi mẫu = kho Sơn PA (kho Phôi giờ chỉ được chuyển tự do sang kho Hàn cùng xưởng - xem test riêng).
    const dto = {
      fromWarehouseId: '9',
      toWarehouseId: '2',
      items: [{ materialId: '10', materialName: 'Sat 25', unit: 'kg', quantity: 50 }],
    };

    it('allows a route that used to skip a step in the chain (route restriction removed - chuyển kho tự do)', async () => {
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 100 }, stockLengthMm: 0 }]);
      prisma.warehouseTransfer.create.mockResolvedValue(
        transferRow({ toWarehouseId: 3n, toWarehouse: thanhPham }),
      );

      await expect(
        service.create(
          { ...dto, fromWarehouseId: '9', toWarehouseId: '3' },
          null,
          'user-1',
          'idem-key-1',
        ),
      ).resolves.toBeDefined();
      expect(prisma.warehouseTransfer.create).toHaveBeenCalled();
    });

    it('rejects when fromWarehouseId === toWarehouseId', async () => {
      await expect(
        service.create(
          { ...dto, fromWarehouseId: '1', toWarehouseId: '1' },
          null,
          'user-1',
          'idem-key-1',
        ),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.warehouseTransfer.create).not.toHaveBeenCalled();
    });

    it('2026-09-15: rejects when destination is phoi-son-han (quyết định nghiệp vụ - kho này không nhận chuyển kho tự do)', async () => {
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 100 }, stockLengthMm: 0 }]);

      await expect(
        service.create(
          { ...dto, fromWarehouseId: '2', toWarehouseId: '1' },
          null,
          'user-1',
          'idem-key-1',
        ),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.warehouseTransfer.create).not.toHaveBeenCalled();
    });

    it('19/11 (test toàn hệ thống): kho Phôi chuyển tự do sang Phụ kiện / Thành phẩm / Hàn khác xưởng -> chặn ở BE', async () => {
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 100 }, stockLengthMm: 0 }]);
      for (const [to, key] of [
        ['2', 'a'],
        ['3', 'b'],
        ['8', 'c'],
      ] as const) {
        await expect(
          service.create(
            { ...dto, fromWarehouseId: '1', toWarehouseId: to },
            null,
            'user-1',
            'idem-' + key,
          ),
        ).rejects.toThrow(
          /chỉ được chuyển kho tự do sang kho Hàn cùng xưởng|kho Phôi Sơn Hàn chỉ nhận/,
        );
      }
      expect(prisma.warehouseTransfer.create).not.toHaveBeenCalled();
    });

    it('Đợt 7: kho Phôi chuyển sang kho Hàn CÙNG XƯỞNG được (đá cắt); Hàn -> Phôi và Phôi -> Hàn xưởng khác vẫn chặn', async () => {
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 100 }, stockLengthMm: 0 }]);
      prisma.warehouseTransfer.create.mockResolvedValue(
        transferRow({ toWarehouseId: 6n, toWarehouse: hanPA }),
      );
      await expect(
        service.create(
          { ...dto, fromWarehouseId: '1', toWarehouseId: '6' },
          'phoi-son-han',
          'user-1',
          'idem-key-1',
        ),
      ).resolves.toBeDefined();
      expect(prisma.warehouseTransfer.create).toHaveBeenCalledTimes(1);

      await expect(
        service.create(
          { ...dto, fromWarehouseId: '6', toWarehouseId: '1' },
          null,
          'user-1',
          'idem-key-2',
        ),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.create(
          { ...dto, fromWarehouseId: '7', toWarehouseId: '6' },
          null,
          'user-1',
          'idem-key-3',
        ),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.warehouseTransfer.create).toHaveBeenCalledTimes(1);
    });

    it('2026-09-15: rejects khi kho đích là kho ẢO (OPENING_BALANCE) - phát hiện qua live-test, không phải kho vật lý', async () => {
      await expect(
        service.create(
          { ...dto, fromWarehouseId: '1', toWarehouseId: '5' },
          null,
          'user-1',
          'idem-key-1',
        ),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.warehouseTransfer.create).not.toHaveBeenCalled();
    });

    it('2026-09-15: rejects khi kho NGUỒN là kho ẢO (OPENING_BALANCE) - né chặn scope vì warehouseScope null (Admin)', async () => {
      await expect(
        service.create(
          { ...dto, fromWarehouseId: '5', toWarehouseId: '2' },
          null,
          'user-1',
          'idem-key-1',
        ),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.warehouseTransfer.create).not.toHaveBeenCalled();
    });

    it('2026-09-03: chấp nhận kho đích là kho PHỤ (vat-tu-tp-2) - đúng gia đình kế tiếp phoi-son-han, không còn đòi đúng 1 code cố định', async () => {
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 100 }, stockLengthMm: 0 }]);
      prisma.warehouseTransfer.create.mockResolvedValue(
        transferRow({ toWarehouseId: 4n, toWarehouse: vatTuTp2 }),
      );

      await expect(
        service.create({ ...dto, toWarehouseId: '4' }, null, 'user-1', 'idem-key-1'),
      ).resolves.toBeDefined();
      expect(prisma.warehouseTransfer.create).toHaveBeenCalled();
    });

    it('rejects when the caller is scoped to a different warehouse than fromWarehouseId', async () => {
      await expect(service.create(dto, 'vat-tu-tp', 'user-1', 'idem-key-1')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('CK11 14/11: tên + đơn vị dòng phiếu lấy từ danh mục vật tư, bỏ số client gửi', async () => {
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 100 }, stockLengthMm: 0 }]);
      prisma.warehouseTransfer.create.mockResolvedValue(transferRow());

      await service.create(
        { ...dto, items: [{ materialId: '10', materialName: 'Gõ sai', unit: 'tấn', quantity: 5 }] },
        null,
        'user-1',
        'idem-key-ck11',
      );

      expect(prisma.warehouseTransfer.create).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
          data: expect.objectContaining({
            items: { create: [expect.objectContaining({ materialName: 'Sat 25', unit: 'kg' })] },
          }),
        }),
      );
    });

    it('allows a caller scoped to the correct fromWarehouse', async () => {
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 100 }, stockLengthMm: 0 }]);
      prisma.warehouseTransfer.create.mockResolvedValue(transferRow());

      await expect(
        service.create(dto, 'phoi-son-han-son-pa', 'user-1', 'idem-key-1'),
      ).resolves.toBeDefined();
    });

    it('19/11: xin vượt khả dụng (onHand - giữ chỗ cả 2 loại, qua getAvailableQty) -> 400 báo rõ, KHÔNG âm thầm cắt bớt', async () => {
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 40 }, stockLengthMm: 0 }]);
      stockReservationsService.getAvailableQty.mockResolvedValue(25); // 40 onHand - 15 reserved
      prisma.warehouseTransfer.create.mockResolvedValue(transferRow());

      await expect(service.create(dto, null, 'user-1', 'idem-key-1')).rejects.toThrow(
        /xin 50 .*chỉ còn khả dụng 25/,
      );
      expect(prisma.warehouseTransfer.create).not.toHaveBeenCalled();
    });

    it('28/12: vật tư xuất dùng chung chuyển kho được dù tồn đang giữ hết cho lệnh', async () => {
      prisma.material.findMany.mockImplementation((args: { where: { id: { in: bigint[] } } }) =>
        Promise.resolve(
          args.where.id.in.map((id) => ({ id, name: 'Màng PE', unit: 'Cuộn', sharedIssue: true })),
        ),
      );
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 60 }, stockLengthMm: 0 }]);
      stockReservationsService.getAvailableQty.mockResolvedValue(0);
      stockReservationsService.getSharedIssueQty.mockResolvedValue(60);
      prisma.warehouseTransfer.create.mockResolvedValue(transferRow());

      await service.create(dto, null, 'user-1', 'idem-key-1');

      expect(prisma.warehouseTransfer.create).toHaveBeenCalled();
      expect(stockReservationsService.getAvailableQty).not.toHaveBeenCalled();
    });

    it('19/11: xin đúng bằng khả dụng -> lập phiếu đủ số', async () => {
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 40 }, stockLengthMm: 0 }]);
      stockReservationsService.getAvailableQty.mockResolvedValue(50);
      prisma.warehouseTransfer.create.mockResolvedValue(transferRow());

      await service.create(dto, null, 'user-1', 'idem-key-1');

      expect(prisma.warehouseTransfer.create).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
          data: expect.objectContaining({
            items: { create: [expect.objectContaining({ quantity: 50 })] },
          }),
        }),
      );
    });

    it('2026-09-15: gộp 2 dòng CÙNG materialId TRƯỚC khi tính khả dụng - không để tổng 2 dòng vượt tồn thật (phát hiện qua live-test)', async () => {
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 2788 }, stockLengthMm: 0 }]);
      stockReservationsService.getAvailableQty.mockResolvedValue(2788); // không ai giữ chỗ trước
      prisma.warehouseTransfer.create.mockResolvedValue(transferRow());

      // 2 dòng cùng materialId=10, mỗi dòng xin 2000 (tổng 4000, vượt xa tồn thật 2788) - trước fix
      // mỗi dòng tự clamp theo CÙNG 1 `available`=2788 (đọc độc lập, reservation dòng 1 chưa kịp ghi
      // khi tính dòng 2) nên CẢ 2 đều lọt qua với qty=2000, tổng 4000 > 2788.
      // 19/11: tổng 2 dòng gộp lại (4000) mới đem so khả dụng - vượt thì báo, không cắt.
      await expect(
        service.create(
          {
            ...dto,
            items: [
              { materialId: '10', materialName: 'Sat 25', unit: 'kg', quantity: 2000 },
              { materialId: '10', materialName: 'Sat 25', unit: 'kg', quantity: 2000 },
            ],
          },
          null,
          'user-1',
          'idem-key-1',
        ),
      ).rejects.toThrow(/xin 4000 .*chỉ còn khả dụng 2788/);

      // Chỉ tính khả dụng ĐÚNG 1 LẦN cho materialId 10 (đã gộp trước khi vào vòng lặp) - không phải
      // 2 lần độc lập như trước fix.
      expect(stockReservationsService.getAvailableQty).toHaveBeenCalledTimes(1);
      expect(prisma.warehouseTransfer.create).not.toHaveBeenCalled();
    });

    it('reads available stock through StockReservationsService.getAvailableQty (H1 fix) - never re-implements the sum locally', async () => {
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 100 }, stockLengthMm: 0 }]);
      prisma.warehouseTransfer.create.mockResolvedValue(transferRow());

      await service.create(dto, null, 'user-1', 'idem-key-1');

      // Bucket 0 tường minh (đính chính audit độc lập 09/09) - chuyển kho nội bộ luôn ngầm định
      // bucket 0, xem guard `nonZeroBucket` ngay phía trên trong create().
      expect(stockReservationsService.getAvailableQty).toHaveBeenCalledWith(
        prisma,
        9n,
        10n,
        100,
        0,
        undefined,
        '', // quy cách: dòng không chọn quy cách -> bucket '' (nệm có quy cách mới có giá trị)
      );
    });

    // 2026-10-23: tồn kho tách theo quy cách (nệm) - cùng 1 vật tư khác quy cách là 2 bucket riêng, mỗi bucket
    // khoá/tính khả dụng/giữ chỗ riêng, và lúc xác nhận lấy đúng bucket đã chọn.
    it('nệm khác quy cách trong cùng phiếu: mỗi quy cách tính khả dụng và giữ chỗ RIÊNG theo đúng bucket', async () => {
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 100 }, stockLengthMm: 0 }]);
      prisma.warehouseTransfer.create.mockResolvedValue(transferRow());

      await service.create(
        {
          ...dto,
          items: [
            {
              materialId: '10',
              materialName: 'Nệm',
              unit: 'cái',
              quantity: 3,
              spec: 'Đôi 870x450x50',
            },
            {
              materialId: '10',
              materialName: 'Nệm',
              unit: 'cái',
              quantity: 4,
              spec: 'Đơn 450x450x50',
            },
            {
              materialId: '10',
              materialName: 'Nệm',
              unit: 'cái',
              quantity: 2,
              spec: 'Đôi 870x450x50',
            },
          ],
        },
        null,
        'user-1',
        'idem-key-1',
      );

      // 2 bucket (dòng cùng quy cách được gộp: 3 + 2 = 5), mỗi bucket 1 lần tính khả dụng với đúng quy cách.
      expect(stockReservationsService.getAvailableQty).toHaveBeenCalledTimes(2);
      expect(stockReservationsService.getAvailableQty).toHaveBeenCalledWith(
        prisma,
        9n,
        10n,
        100,
        0,
        undefined,
        'Đôi 870x450x50',
      );
      expect(stockReservationsService.getAvailableQty).toHaveBeenCalledWith(
        prisma,
        9n,
        10n,
        100,
        0,
        undefined,
        'Đơn 450x450x50',
      );
      const [createArgs] = prisma.warehouseTransfer.create.mock.calls[0] as unknown as [
        { data: { items: { create: { quantity: number; spec: string }[] } } },
      ];
      expect(createArgs.data.items.create.map((i) => [i.spec, i.quantity])).toEqual([
        ['Đôi 870x450x50', 5],
        ['Đơn 450x450x50', 4],
      ]);
      expect(prisma.warehouseTransferReservation.createMany).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({ spec: 'Đôi 870x450x50', quantity: 5 }),
          expect.objectContaining({ spec: 'Đơn 450x450x50', quantity: 4 }),
        ],
      });
    });

    it('rejects with 400 when clamped availability is 0 for every item', async () => {
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 0 }, stockLengthMm: 0 }]);

      await expect(service.create(dto, null, 'user-1', 'idem-key-1')).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.warehouseTransfer.create).not.toHaveBeenCalled();
    });

    // Đính chính audit độc lập 09/09 (rà soát nốt nhánh fixbug-28-08): trước đây đọc `locked[0]` (1
    // dòng BẤT KỲ) làm "tồn hiện có" - nếu vật tư có ≥2 bucket stockLengthMm (bucket 0 lẫn 1 bucket
    // sắt khác), có thể tính available theo bucket SAI trong khi getAvailableQty() luôn ngầm định
    // bucket 0 - oversell đúng bucket 0 sẽ bị trừ thật lúc confirm().
    it('CHẶN (400) khi vật tư đã có tồn ở bucket chiều dài khác 0 - chuyển kho nội bộ chưa hỗ trợ chọn cỡ cây', async () => {
      prisma.$queryRaw.mockResolvedValue([
        { qty: { toNumber: () => 5 }, stockLengthMm: 0 },
        { qty: { toNumber: () => 100 }, stockLengthMm: 5900 },
      ]);

      await expect(service.create(dto, null, 'user-1', 'idem-key-1')).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.warehouseTransfer.create).not.toHaveBeenCalled();
    });

    it('CHO PHÉP khi bucket khác 0 tồn tại nhưng qty=0 (đã rút hết, không còn tồn thật ở đó)', async () => {
      prisma.$queryRaw.mockResolvedValue([
        { qty: { toNumber: () => 100 }, stockLengthMm: 0 },
        { qty: { toNumber: () => 0 }, stockLengthMm: 5900 },
      ]);
      prisma.warehouseTransfer.create.mockResolvedValue(transferRow());

      await expect(service.create(dto, null, 'user-1', 'idem-key-1')).resolves.toBeDefined();
    });

    // 09/09/2026 (audit toàn diện, mục Trung bình "phiếu ghi tự do"): materialId giờ bắt buộc ở
    // DTO (CreateWarehouseTransferItemDto) - đã xoá test cũ "trusts the requested quantity as-is
    // for items with no materialId", vì create() không còn nhánh nào chấp nhận thiếu materialId -
    // mọi dòng đều bắt buộc đi qua đúng kiểm tra tồn kho FOR UPDATE ở trên.

    // Vấn đề #7 audit 26/08 - trước đây create() không nhận userId nên không lưu được ai tạo phiếu.
    it('records the caller as createdById', async () => {
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 100 }, stockLengthMm: 0 }]);
      prisma.warehouseTransfer.create.mockResolvedValue(transferRow());

      await service.create(dto, null, 'user-1', 'idem-key-1');

      expect(prisma.warehouseTransfer.create).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
          data: expect.objectContaining({ createdById: 'user-1', idempotencyKey: 'idem-key-1' }),
        }),
      );
    });

    // Phase 3b, nhóm 7.5-iii, changelog 2026-09-25 mục 23.
    it('emit WAREHOUSE_TRANSFER_CREATED sau khi tạo - đúng code/kho nguồn/số dòng/kho đích', async () => {
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 100 }, stockLengthMm: 0 }]);
      prisma.warehouseTransfer.create.mockResolvedValue(transferRow());

      await service.create(dto, null, 'user-1', 'idem-key-1');

      expect(notificationsService.emit).toHaveBeenCalledWith('WAREHOUSE_TRANSFER_CREATED', {
        entityId: '50',
        actorId: 'user-creator',
        params: {
          code: 'CK-2026-001',
          fromWarehouseName: 'Phoi Son Han',
          itemCount: 1,
          toWarehouseCode: 'vat-tu-tp',
          // E06 (05/12): câu tin dùng tóm tắt hàng + tên kho đích (không có lệnh -> không có piCode).
          summary: '30 Sat 25',
          toWarehouseName: 'Vat tu TP',
        },
      });
    });

    // 20/11: phiếu đã lưu khớp ĐÚNG lần gửi (cùng người, 2 kho, vật tư, số) - quy ước chống trùng so nội dung.
    const sameAsDto = () =>
      transferRow({
        fromWarehouseId: 9n,
        toWarehouseId: 2n,
        createdById: 'user-1',
        items: [
          {
            id: 500n,
            materialId: 10n,
            materialName: 'Sat 25',
            unit: 'kg',
            spec: '',
            quantity: { toNumber: () => 50 },
            note: null,
          },
        ],
      });

    it('idempotency short-circuit - KHÔNG emit lại WAREHOUSE_TRANSFER_CREATED (chỉ notify đúng 1 lần lúc tạo thật)', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(sameAsDto());

      await service.create(dto, null, 'user-1', 'idem-key-1');

      expect(notificationsService.emit).not.toHaveBeenCalled();
    });

    // Vấn đề #11 audit 26/08 (phần còn thiếu) - cùng idiom material-issues/packaging-issues.
    it('20/11: cùng khoá nhưng khác nội dung (số lượng) / khác người -> 422, không lập phiếu', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(sameAsDto());
      await expect(
        service.create(
          { ...dto, items: [{ ...dto.items[0], quantity: 49 }] },
          null,
          'user-1',
          'idem-key-1',
        ),
      ).rejects.toThrow(IdempotencyKeyReusedException);
      await expect(service.create(dto, null, 'user-khac', 'idem-key-1')).rejects.toThrow(
        IdempotencyKeyReusedException,
      );
      expect(prisma.warehouseTransfer.create).not.toHaveBeenCalled();
    });

    it('20/11: lần gửi trước đang xử lý (try-lock khoá chống trùng thất bại) -> 409, không lập phiếu', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(null);
      prisma.$queryRaw.mockResolvedValueOnce([{ ok: false }]);
      await expect(service.create(dto, null, 'user-1', 'idem-key-1')).rejects.toThrow(
        IdempotencyKeyInUseException,
      );
      expect(prisma.warehouseTransfer.create).not.toHaveBeenCalled();
    });

    it('20/11: bản trùng chạy song song đã lập phiếu (đọc lại trong transaction thấy phiếu) -> trả phiếu đó, không lập thêm', async () => {
      prisma.warehouseTransfer.findUnique
        .mockResolvedValueOnce(null) // đọc nhanh ngoài transaction
        .mockResolvedValueOnce(sameAsDto()); // đọc lại sau try-lock
      prisma.$queryRaw.mockResolvedValueOnce([{ ok: true }]);
      const result = await service.create(dto, null, 'user-1', 'idem-key-1');
      expect(result.id).toBe('50');
      expect(prisma.warehouseTransfer.create).not.toHaveBeenCalled();
      expect(notificationsService.emit).not.toHaveBeenCalled();
    });

    it('idempotency short-circuit - returns the existing transfer, does not create a duplicate', async () => {
      const existing = sameAsDto();
      prisma.warehouseTransfer.findUnique.mockResolvedValue(existing);

      const result = await service.create(dto, null, 'user-1', 'idem-key-1');

      expect(prisma.warehouseTransfer.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { idempotencyKey: 'idem-key-1' } }),
      );
      expect(prisma.warehouseTransfer.create).not.toHaveBeenCalled();
      expect(result.id).toBe('50');
    });

    it('v8 4.8: số phiếu CK-<mã kho giao>-NNN, đếm liên tục theo kho giao', async () => {
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 100 }, stockLengthMm: 0 }]);
      // K6 16/11: lấy số lớn nhất của đúng dạng CK-PA.SON-<số>; mã của kho khác có cùng tiền tố (CK-PA.SON-X-...) bỏ qua.
      prisma.warehouseTransfer.findMany.mockResolvedValue([
        { code: 'CK-PA.SON-001' },
        { code: 'CK-PA.SON-004' },
        { code: 'CK-PA.SON-X-009' },
      ]);
      prisma.warehouseTransfer.create.mockResolvedValue(transferRow());

      await service.create(dto, null, 'user-1', 'idem-key-1');

      expect(prisma.warehouseTransfer.findMany).toHaveBeenCalledWith({
        where: { code: { startsWith: 'CK-PA.SON-' } },
        select: { code: true },
      });
      expect(prisma.warehouseTransfer.create).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
          data: expect.objectContaining({ code: 'CK-PA.SON-005' }),
        }),
      );
    });
  });

  describe('confirm', () => {
    const SIGNED = { signedSlipUrls: ['https://example.com/ck-ky.jpg'] };

    // Rà soát 14/11 CK4 (nhóm B 16/11): xác nhận khoá + kiểm tồn kho gửi - mặc định kho gửi đủ tồn.
    beforeEach(() => {
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 1000 } }]);
    });

    it('rà soát 14/11 CK4 (nghiệp vụ 16/11): kho gửi ít tồn hơn số nhận -> 409, không ghi sổ, không nhận thiếu', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(transferRow());
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 12 } }]);

      await expect(service.confirm('50', SIGNED, 'user-1', 'vat-tu-tp')).rejects.toThrow(
        'chỉ còn 12 Sat 25, phiếu CK-2026-001 ghi 30',
      );
      expect(stockLedgerService.postEntry).not.toHaveBeenCalled();
      expect(realtimeStub.publishEntityChanged).not.toHaveBeenCalled();
    });

    it('rà soát 14/11 CK4: nhận thiếu (hàng hư dọc đường) chỉ cần kho gửi đủ SỐ THỰC NHẬN', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(transferRow());
      prisma.warehouseTransfer.findUniqueOrThrow.mockResolvedValue(
        transferRow({ status: TransferStatus.CONFIRMED }),
      );
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 20 } }]);

      await service.confirm(
        '50',
        { ...SIGNED, items: [{ id: '500', receivedQty: 20 }] },
        'user-1',
        'vat-tu-tp',
      );

      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({ materialId: 10n, qty: 20 }),
        prisma,
      );
    });

    it('Nghiệp vụ 16/11 (c): nhận phiếu chuyển hàng của lệnh -> nhắc kho đích lập phiếu chuyển tiếp nếu lệnh đã đổi xưởng tiếp', async () => {
      const row = transferRow({ productionInvoiceId: 77n, fromWarehouseId: 1n, toWarehouseId: 7n });
      prisma.warehouseTransfer.findUnique.mockResolvedValue(row);
      prisma.warehouseTransfer.findUniqueOrThrow.mockResolvedValue({
        ...row,
        status: TransferStatus.CONFIRMED,
      });

      await service.confirm('50', SIGNED, 'user-1', null);

      expect(workshopMove.notifyMovesNeeded).toHaveBeenCalledWith(77n, 7n);
    });

    it('v8 4.1: không có ảnh phiếu đã ký -> 400, không ghi gì', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(transferRow());
      await expect(
        service.confirm('50', { signedSlipUrls: [' '] }, 'user-1', 'vat-tu-tp'),
      ).rejects.toThrow('Cần ảnh phiếu chuyển kho');
      expect(prisma.warehouseTransfer.updateMany).not.toHaveBeenCalled();
      expect(stockLedgerService.postEntry).not.toHaveBeenCalled();
    });

    it('v8 4.7: nhận thiếu -> dòng giữ số gửi ở sentQty, quantity = thực nhận, sổ kho chỉ ghi số thực nhận; lưu ảnh', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(transferRow());
      stockLedgerService.postEntry.mockResolvedValue({ id: '999' });
      prisma.warehouseTransfer.findUniqueOrThrow.mockResolvedValue(
        transferRow({ status: TransferStatus.CONFIRMED }),
      );

      await service.confirm(
        '50',
        { ...SIGNED, items: [{ id: '500', receivedQty: 20 }] },
        'user-1',
        'vat-tu-tp',
      );

      expect(prisma.warehouseTransferItem.update).toHaveBeenCalledWith({
        where: { id: 500n },
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
        data: { quantity: 20, sentQty: expect.anything() },
      });
      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({ materialId: 10n, qty: 20 }),
        prisma,
      );
      expect(prisma.warehouseTransfer.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
          data: expect.objectContaining({ signedSlipUrls: ['https://example.com/ck-ky.jpg'] }),
        }),
      );
    });

    it('v8 4.7: thực nhận lớn hơn số gửi -> 400; nhận 0 cả phiếu -> 400 (phải Từ chối)', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(transferRow());
      await expect(
        service.confirm(
          '50',
          { ...SIGNED, items: [{ id: '500', receivedQty: 31 }] },
          'user-1',
          null,
        ),
      ).rejects.toThrow('lớn hơn số gửi 30');
      await expect(
        service.confirm(
          '50',
          { ...SIGNED, items: [{ id: '500', receivedQty: 0 }] },
          'user-1',
          null,
        ),
      ).rejects.toThrow('Từ chối');
      expect(prisma.warehouseTransfer.updateMany).not.toHaveBeenCalled();
    });

    it('v8 4.7: mảnh nhận thiếu -> quantity mảnh = thực nhận (phần thiếu quay lại kế hoạch chuyển để lập phiếu bù)', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(
        transferRow({
          items: [],
          pieceItems: [
            {
              id: 700n,
              productionOrderId: 900n,
              pieceId: 30n,
              quantity: 12,
              note: null,
              piece: { code: 'M-01', name: 'Manh 01' },
            },
          ],
        }),
      );
      stockLedgerService.postEntry.mockResolvedValue({ id: '999' });
      prisma.warehouseTransfer.findUniqueOrThrow.mockResolvedValue(
        transferRow({ status: TransferStatus.CONFIRMED }),
      );

      await service.confirm(
        '50',
        { ...SIGNED, pieceItems: [{ id: '700', receivedQty: 9 }] },
        'user-1',
        'vat-tu-tp',
      );

      expect(prisma.warehouseTransferPieceItem.update).toHaveBeenCalledWith({
        where: { id: 700n },
        data: { quantity: 9, sentQty: 12 },
      });
      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({ pieceId: 30n, qty: 9 }),
        prisma,
      );
    });

    it('rejects with 409 when the transfer is not PENDING', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(
        transferRow({ status: TransferStatus.CONFIRMED }),
      );

      await expect(service.confirm('50', SIGNED, 'user-1', null)).rejects.toThrow(
        ConflictException,
      );
      expect(stockLedgerService.postEntry).not.toHaveBeenCalled();
    });

    it('rejects when the caller is not scoped to the destination warehouse', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(transferRow());

      await expect(service.confirm('50', SIGNED, 'user-1', 'phoi-son-han')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('posts exactly 1 ledger entry per material item with a deterministic idempotency key, then releases reservations', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(transferRow());
      stockLedgerService.postEntry.mockResolvedValue({ id: '999' });
      prisma.warehouseTransfer.findUniqueOrThrow.mockResolvedValue(
        transferRow({ status: TransferStatus.CONFIRMED, confirmedAt: new Date() }),
      );

      await service.confirm('50', SIGNED, 'user-1', 'vat-tu-tp');

      expect(stockLedgerService.postEntry).toHaveBeenCalledTimes(1);
      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          fromWarehouseId: 1n,
          toWarehouseId: 2n,
          materialId: 10n,
          qty: 30,
          refType: StockLedgerRefType.WAREHOUSE_TRANSFER,
          refId: '50',
          createdById: 'user-1',
          idempotencyKey: 'warehouse-transfer:50:item:500',
        }),
        prisma,
      );
      expect(prisma.warehouseTransferReservation.updateMany).toHaveBeenCalledWith({
        where: { transferId: 50n, status: ReservationStatus.ACTIVE },
        data: { status: ReservationStatus.RELEASED },
      });
      expect(prisma.warehouseTransfer.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 50n, status: TransferStatus.PENDING, toWarehouseId: 2n },
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
          data: expect.objectContaining({
            status: TransferStatus.CONFIRMED,
            confirmedById: 'user-1', // Vấn đề #7 audit 26/08
          }),
        }),
      );
    });

    it('phát realtime CONFIRMED chỉ SAU khi transaction commit', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(transferRow());
      stockLedgerService.postEntry.mockResolvedValue({ id: '999' });
      prisma.warehouseTransfer.findUniqueOrThrow.mockResolvedValue(
        transferRow({ status: TransferStatus.CONFIRMED, confirmedAt: new Date() }),
      );

      await service.confirm('50', SIGNED, 'user-1', 'vat-tu-tp');

      expect(realtimeStub.publishEntityChanged).toHaveBeenCalledTimes(1);
      expect(realtimeStub.publishEntityChanged).toHaveBeenCalledWith({
        entity: 'WAREHOUSE_TRANSFER',
        entityId: 50n,
        action: 'CONFIRMED',
        actorId: 'user-1',
      });
    });

    it('rollback (ghi ledger lỗi) -> KHÔNG phát realtime nào', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(transferRow());
      stockLedgerService.postEntry.mockRejectedValue(new Error('ledger down'));

      await expect(service.confirm('50', SIGNED, 'user-1', 'vat-tu-tp')).rejects.toThrow(
        'ledger down',
      );
      expect(realtimeStub.publishEntityChanged).not.toHaveBeenCalled();
    });

    // Phase 3b, nhóm 7.5-iii, changelog 2026-09-25 mục 23.
    it('resolve WAREHOUSE_TRANSFER_CREATED sau khi kho đích xác nhận', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(transferRow());
      prisma.warehouseTransfer.findUniqueOrThrow.mockResolvedValue(
        transferRow({ status: TransferStatus.CONFIRMED }),
      );

      await service.confirm('50', SIGNED, 'user-1', 'vat-tu-tp');

      expect(notificationsService.resolve).toHaveBeenCalledWith({
        entityType: 'WAREHOUSE_TRANSFER',
        entityId: '50',
        types: ['WAREHOUSE_TRANSFER_CREATED'],
      });
    });

    // materialId=null chỉ còn xảy ra với dòng "ghi tự do" tạo TRƯỚC 09/09/2026 (DTO tạo mới đã
    // bắt buộc field này từ ngày đó) - guard này giữ lại thuần vì lý do tương thích dữ liệu cũ.
    it('legacy: skips items with no materialId (dòng ghi tự do tạo trước 09/09/2026, không có gì để XOR vào ledger)', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(
        transferRow({
          items: [
            {
              id: 501n,
              materialId: null,
              materialName: 'Free text',
              unit: 'cai',
              quantity: { toNumber: () => 1 },
              note: null,
            },
          ],
        }),
      );
      prisma.warehouseTransfer.findUniqueOrThrow.mockResolvedValue(transferRow());

      await service.confirm('50', SIGNED, 'user-1', null);

      expect(stockLedgerService.postEntry).not.toHaveBeenCalled();
      expect(prisma.warehouseTransferReservation.updateMany).toHaveBeenCalled();
    });

    // Mục Trung bình, audit toàn diện 09/09/2026: 1 phiếu hỗn hợp (1 dòng thật + 1 dòng "ghi tự
    // do" tạo trước khi materialId bắt buộc) vẫn lên CONFIRMED cho CẢ phiếu dù dòng ghi tự do chưa
    // từng cộng/trừ tồn kho - status không phân biệt được dòng nào thật sự đã ghi ledger. DTO tạo
    // mới đã chặn việc tạo thêm dòng kiểu này (09/09/2026) - test này giữ lại để xác nhận hành vi
    // confirm() với dữ liệu CŨ còn sót lại vẫn đúng như mô tả (không tự "sửa" ngầm số liệu quá khứ).
    it('legacy: phiếu hỗn hợp lên CONFIRMED nguyên phiếu dù dòng ghi tự do (tạo trước 09/09) không ghi ledger', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(
        transferRow({
          items: [
            {
              id: 500n,
              materialId: 10n,
              materialName: 'Sat 25',
              unit: 'kg',
              quantity: { toNumber: () => 30 },
              note: null,
            },
            {
              id: 501n,
              materialId: null,
              materialName: 'Khung chua dan (ghi tu do)',
              unit: 'cai',
              quantity: { toNumber: () => 7 },
              note: null,
            },
          ],
        }),
      );
      prisma.warehouseTransfer.findUniqueOrThrow.mockResolvedValue(
        transferRow({ status: TransferStatus.CONFIRMED, confirmedAt: new Date() }),
      );

      const result = await service.confirm('50', SIGNED, 'user-1', 'vat-tu-tp');

      // Chỉ dòng có materialId được ghi vào ledger - dòng free-text không đụng tồn kho chút nào.
      expect(stockLedgerService.postEntry).toHaveBeenCalledTimes(1);
      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({ materialId: 10n }),
        prisma,
      );
      // Nhưng response trả về CẢ phiếu là CONFIRMED - không có tín hiệu nào cho biết dòng
      // free-text "chưa thực sự chuyển" trong kho, đúng như mô tả audit.
      expect(result.status).toBe(TransferStatus.CONFIRMED);
    });

    it('posts a ledger entry per piece item (pieceId leg, no materialId)', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(
        transferRow({
          items: [],
          pieceItems: [
            {
              id: 700n,
              productionOrderId: 900n,
              pieceId: 30n,
              quantity: 12,
              note: null,
              productionOrder: {
                poNumber: 'PO-31-1',
                productionInvoiceItem: { salesOrder: { orderCode: 'PO-31' } },
              },
              piece: { code: 'M-01', name: 'Manh 01' },
            },
          ],
        }),
      );
      stockLedgerService.postEntry.mockResolvedValue({ id: '999' });
      prisma.warehouseTransfer.findUniqueOrThrow.mockResolvedValue(
        transferRow({ status: TransferStatus.CONFIRMED }),
      );

      await service.confirm('50', SIGNED, 'user-1', 'vat-tu-tp');

      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          fromWarehouseId: 1n,
          toWarehouseId: 2n,
          pieceId: 30n,
          qty: 12,
          refType: StockLedgerRefType.WAREHOUSE_TRANSFER,
          refId: '50',
          idempotencyKey: 'warehouse-transfer:50:piece-item:700',
        }),
        prisma,
      );
    });

    it('rejects with 409 and posts no ledger entry when another request already confirmed/rejected the transfer inside the transaction (race guard)', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(transferRow());
      prisma.warehouseTransfer.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.confirm('50', SIGNED, 'user-1', 'vat-tu-tp')).rejects.toThrow(
        ConflictException,
      );
      expect(stockLedgerService.postEntry).not.toHaveBeenCalled();
      expect(prisma.warehouseTransferReservation.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('getPieceTransferPlan', () => {
    const order = {
      id: 900n,
      poNumber: 'PO-31-1',
      bomRevisionId: 80n,
      quantity: 100,
      mfgProduct: { name: 'San pham A' },
      productionInvoiceItem: { salesOrder: { orderCode: 'PO-31' } },
    };
    const manhPiece = { pieceId: 30n, piece: { code: 'M-01', name: 'Manh 01' } };
    const vatTuPiece = { pieceId: 31n, piece: { code: 'V-01', name: 'Vat tu 01' } };

    it('09/11: mảnh cần đan không vào kế hoạch chuyển kho (xuất đan thẳng từ kho Sơn); có kho TP của SKU', async () => {
      prisma.productionOrder.findMany.mockResolvedValue([
        {
          ...order,
          productionInvoiceItem: { ...order.productionInvoiceItem, warehouseCode: 'thanh-pham-2' },
        },
      ]);
      prisma.bomPiece.findMany.mockResolvedValue([
        { ...manhPiece, bomRevisionId: 80n, needsHan: true, needsSon: true, isWoven: true },
        { ...vatTuPiece, bomRevisionId: 80n, needsHan: true, needsSon: true, isWoven: false },
      ]);
      prisma.productionBatch.findMany.mockResolvedValue([]);

      const result = await service.getPieceTransferPlan(['900']);

      expect(result.map((r) => r.pieceId)).toEqual(['31']);
      expect(result[0].finishedWarehouseCode).toBe('thanh-pham-2');
    });

    it('sums ProductionBatch QC_DONE at the final stage (SON when needsSon) for needsHan=true pieces', async () => {
      prisma.productionOrder.findMany.mockResolvedValue([order]);
      prisma.bomPiece.findMany.mockResolvedValue([
        { ...manhPiece, bomRevisionId: 80n, needsHan: true, needsSon: true },
      ]);
      prisma.productionBatch.findMany.mockResolvedValue([
        { productionOrderId: 900n, pieceId: 30n, stage: MfgStage.SON, reportedQty: 20 },
        { productionOrderId: 900n, pieceId: 30n, stage: MfgStage.SON, reportedQty: 5 },
        // Bỏ qua - không phải mốc cuối (mảnh cần cả Hàn lẫn Sơn thì mốc cuối là SON, không phải HAN).
        { productionOrderId: 900n, pieceId: 30n, stage: MfgStage.HAN, reportedQty: 100 },
      ]);

      const result = await service.getPieceTransferPlan(['900']);

      expect(result).toEqual([
        expect.objectContaining({
          label: 'MANH',
          readyQty: 25,
          transferredQty: 0,
          suggestedQty: 25,
        }),
      ]);
    });

    // Khôi phục 21/08/2026 (trước đó bị loại khỏi kế hoạch từ 2026-08-19 tới 2026-08-20, xem
    // Critical C2) - needsHan=false ("vật tư thành phẩm", vd chân nhôm) xác nhận là nghiệp vụ
    // thật. Mốc "sẵn sàng" giờ đọc ProductionBatch(stage=PHOI, QC_DONE) - Phôi tự báo, không còn
    // dựa vào SteelIssue.pieceId (đã mất từ khi gộp theo PI).
    it('sums ProductionBatch QC_DONE at stage=PHOI for needsHan=false pieces ("vật tư thành phẩm")', async () => {
      prisma.productionOrder.findMany.mockResolvedValue([order]);
      prisma.bomPiece.findMany.mockResolvedValue([
        { ...vatTuPiece, bomRevisionId: 80n, needsHan: false, needsSon: false },
        { ...manhPiece, bomRevisionId: 80n, needsHan: true, needsSon: false },
      ]);
      prisma.productionBatch.findMany.mockResolvedValue([
        { productionOrderId: 900n, pieceId: 31n, stage: MfgStage.PHOI, reportedQty: 15 },
        { productionOrderId: 900n, pieceId: 30n, stage: MfgStage.HAN, reportedQty: 20 },
      ]);

      const result = await service.getPieceTransferPlan(['900']);

      expect(result).toEqual([
        expect.objectContaining({
          pieceCode: 'V-01',
          label: 'VAT_TU_THANH_PHAM',
          readyQty: 15,
          suggestedQty: 15,
        }),
        expect.objectContaining({
          pieceCode: 'M-01',
          label: 'MANH',
          readyQty: 20,
          suggestedQty: 20,
        }),
      ]);
    });

    it('needsHan=false piece chưa được Phôi báo cắt xong - vẫn xuất hiện trong kế hoạch với suggestedQty=0 (không còn bị loại khỏi kế hoạch)', async () => {
      prisma.productionOrder.findMany.mockResolvedValue([order]);
      prisma.bomPiece.findMany.mockResolvedValue([
        { ...vatTuPiece, bomRevisionId: 80n, needsHan: false, needsSon: false },
      ]);
      prisma.productionBatch.findMany.mockResolvedValue([]);

      const result = await service.getPieceTransferPlan(['900']);

      expect(result).toEqual([
        expect.objectContaining({
          pieceCode: 'V-01',
          label: 'VAT_TU_THANH_PHAM',
          readyQty: 0,
          suggestedQty: 0,
        }),
      ]);
    });

    it('subtracts pieces already in a PENDING or CONFIRMED transfer, not just CONFIRMED', async () => {
      prisma.productionOrder.findMany.mockResolvedValue([order]);
      prisma.bomPiece.findMany.mockResolvedValue([
        { ...manhPiece, bomRevisionId: 80n, needsHan: true, needsSon: false },
      ]);
      prisma.productionBatch.findMany.mockResolvedValue([
        { productionOrderId: 900n, pieceId: 30n, stage: MfgStage.HAN, reportedQty: 20 },
      ]);
      prisma.warehouseTransferPieceItem.findMany.mockResolvedValue([
        { productionOrderId: 900n, pieceId: 30n, quantity: 6 },
      ]);

      const result = await service.getPieceTransferPlan(['900']);

      expect(result).toEqual([
        expect.objectContaining({ readyQty: 20, transferredQty: 6, suggestedQty: 14 }),
      ]);
      expect(prisma.warehouseTransferPieceItem.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
          where: expect.objectContaining({
            transfer: {
              status: { in: [TransferStatus.PENDING, TransferStatus.CONFIRMED] },
              // Đợt 7: chỉ tính phiếu chuyển RA KHỎI nhóm Phôi-Hàn-Sơn.
              toWarehouse: { NOT: { code: { startsWith: 'phoi-son-han' } } },
            },
          }),
        }),
      );
    });

    it('mảnh gỗ (needsGo, 12/12/2026): sẵn sàng = lô tổ gỗ (GO) KCS đạt, nhãn MANH; không vào chặng sang Sơn', async () => {
      const goPiece = { pieceId: 34n, piece: { code: 'G-01', name: 'Chân gỗ' } };
      prisma.productionOrder.findMany.mockResolvedValue([order]);
      prisma.bomPiece.findMany.mockResolvedValue([
        { ...goPiece, bomRevisionId: 80n, needsHan: false, needsSon: false, needsGo: true },
      ]);
      prisma.productionBatch.findMany.mockResolvedValue([
        { productionOrderId: 900n, pieceId: 34n, stage: MfgStage.GO, reportedQty: 8 },
        // Lô Phôi của mảnh gỗ (không có thật) không được tính.
        { productionOrderId: 900n, pieceId: 34n, stage: MfgStage.PHOI, reportedQty: 50 },
      ]);
      prisma.warehouseTransferPieceItem.findMany.mockResolvedValue([
        { productionOrderId: 900n, pieceId: 34n, quantity: 3 },
      ]);

      const result = await service.getPieceTransferPlan(['900']);

      expect(result).toEqual([
        expect.objectContaining({
          pieceCode: 'G-01',
          label: 'MANH',
          readyQty: 8,
          transferredQty: 3,
          suggestedQty: 5,
        }),
      ]);
      expect(prisma.productionBatch.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
          where: expect.objectContaining({
            stage: { in: [MfgStage.PHOI, MfgStage.HAN, MfgStage.SON, MfgStage.GO] },
          }),
        }),
      );
      expect(await service.getPieceTransferPlan(['900'], undefined, 'TO_PAINT')).toEqual([]);
    });

    it('skips the invalid needsHan=false/needsSon=true combination', async () => {
      prisma.productionOrder.findMany.mockResolvedValue([order]);
      prisma.bomPiece.findMany.mockResolvedValue([
        { ...manhPiece, bomRevisionId: 80n, needsHan: false, needsSon: true },
      ]);

      const result = await service.getPieceTransferPlan(['900']);

      expect(result).toEqual([]);
    });

    describe('V13: theo tồn thật của kho người xem (warehouseScope)', () => {
      const scopedSetup = () => {
        prisma.productionOrder.findMany.mockResolvedValue([order]);
        prisma.bomPiece.findMany.mockResolvedValue([
          { ...manhPiece, bomRevisionId: 80n, needsHan: true, needsSon: false },
          { ...vatTuPiece, bomRevisionId: 80n, needsHan: true, needsSon: false },
        ]);
        prisma.productionBatch.findMany.mockResolvedValue([
          { productionOrderId: 900n, pieceId: 30n, stage: MfgStage.HAN, reportedQty: 20 },
          { productionOrderId: 900n, pieceId: 31n, stage: MfgStage.HAN, reportedQty: 20 },
        ]);
      };

      it('scope null: giữ nguyên, không đọc tồn kho', async () => {
        scopedSetup();
        const result = await service.getPieceTransferPlan(['900'], undefined, 'OUT', null);
        expect(result.map((r) => r.suggestedQty)).toEqual([20, 20]);
        expect(prisma.stockQuant.findMany).not.toHaveBeenCalled();
      });

      it('scope có giá trị: cắt theo tồn (kho, mảnh) trừ phiếu chuyển mảnh PENDING từ kho đó, bỏ dòng tồn <= 0', async () => {
        scopedSetup();
        // Mảnh 30 tồn 15 (2 dòng 10 + 5), đang nằm trong phiếu PENDING 4 -> còn 11. Mảnh 31 không có tồn -> bỏ dòng.
        prisma.stockQuant.findMany.mockResolvedValue([
          { pieceId: 30n, qty: { toNumber: () => 10 } },
          { pieceId: 30n, qty: { toNumber: () => 5 } },
        ]);
        prisma.warehouseTransferPieceItem.findMany.mockImplementation(
          (args: { where: { transfer: { fromWarehouseId?: bigint } } }) =>
            Promise.resolve(
              args.where.transfer.fromWarehouseId === 1n
                ? [{ productionOrderId: 900n, pieceId: 30n, quantity: 4 }]
                : [],
            ),
        );

        const result = await service.getPieceTransferPlan(
          ['900'],
          undefined,
          'OUT',
          'phoi-son-han',
        );

        expect(result.map((r) => [r.pieceId, r.suggestedQty])).toEqual([['30', 11]]);
        expect(prisma.stockQuant.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
            where: expect.objectContaining({ warehouseId: 1n }),
          }),
        );
      });

      it('tồn lớn hơn số đã qua KCS: giữ số nhỏ hơn (suggestedQty cũ)', async () => {
        scopedSetup();
        prisma.stockQuant.findMany.mockResolvedValue([
          { pieceId: 30n, qty: { toNumber: () => 500 } },
          { pieceId: 31n, qty: { toNumber: () => 3 } },
        ]);
        const result = await service.getPieceTransferPlan(
          ['900'],
          undefined,
          'OUT',
          'phoi-son-han',
        );
        expect(result.map((r) => [r.pieceId, r.suggestedQty])).toEqual([
          ['30', 20],
          ['31', 3],
        ]);
      });
    });
  });

  describe('createPieceTransfer', () => {
    // Nghiệp vụ 09/11/2026: mảnh không đan chuyển kho Phôi/Hàn/Sơn -> kho Thành phẩm của lệnh.
    const pieceDto = {
      fromWarehouseId: '1',
      toWarehouseId: '3',
      pieceItems: [{ productionOrderId: '900', pieceId: '30', quantity: 20 }],
    };

    beforeEach(() => {
      // Rà soát 14/11 "mảnh sang Sơn" (nhóm B 16/11): tồn mảnh ở kho gửi - mặc định đủ.
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 1000 } }]);
      prisma.productionOrder.findMany.mockResolvedValue([
        {
          id: 900n,
          poNumber: 'PO-31-1',
          bomRevisionId: 80n,
          quantity: 100,
          mfgProduct: { name: 'San pham A' },
          productionInvoiceItem: { salesOrder: { orderCode: 'PO-31' } },
        },
      ]);
      prisma.bomPiece.findMany.mockResolvedValue([
        {
          bomRevisionId: 80n,
          pieceId: 30n,
          needsHan: true,
          needsSon: false,
          piece: { code: 'M-01', name: 'Manh 01' },
        },
      ]);
      prisma.productionBatch.findMany.mockResolvedValue([
        { productionOrderId: 900n, pieceId: 30n, stage: MfgStage.HAN, reportedQty: 20 },
      ]);
    });

    it('rejects when the caller is scoped to a different warehouse than fromWarehouseId', async () => {
      await expect(
        service.createPieceTransfer(pieceDto, 'vat-tu-tp', 'user-1', 'idem-key-1'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects a route not in TRANSFER_ROUTES (09/11: mảnh không còn đi kho Phụ kiện)', async () => {
      await expect(
        service.createPieceTransfer(
          { ...pieceDto, fromWarehouseId: '1', toWarehouseId: '2' },
          null,
          'user-1',
          'idem-key-1',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('09/11: SKU đã chọn kho Thành phẩm khác -> 400 (phiếu phải về đúng kho TP của lệnh)', async () => {
      prisma.productionOrder.findMany.mockResolvedValue([
        { poNumber: 'PO-31-1', productionInvoiceItem: { warehouseCode: 'thanh-pham-2' } },
      ]);
      await expect(
        service.createPieceTransfer(pieceDto, 'phoi-son-han', 'user-1', 'idem-key-1'),
      ).rejects.toThrow(/giao về kho thanh-pham-2/);
      expect(prisma.warehouseTransfer.create).not.toHaveBeenCalled();
    });

    it('19/11: xin vượt số đã qua KCS (20 sẵn sàng, xin 50) -> 400 báo rõ, KHÔNG âm thầm cắt bớt', async () => {
      await expect(
        service.createPieceTransfer(
          { ...pieceDto, pieceItems: [{ productionOrderId: '900', pieceId: '30', quantity: 50 }] },
          'phoi-son-han',
          'user-1',
          'idem-key-1',
        ),
      ).rejects.toThrow('PO-31 · M-01 Manh 01: xin 50, chỉ còn 20 mảnh đã qua KCS chưa chuyển');
      expect(prisma.warehouseTransfer.create).not.toHaveBeenCalled();
    });

    it('xin đúng số đã qua KCS (20) -> lập phiếu 20', async () => {
      prisma.warehouseTransfer.create.mockResolvedValue(transferRow());

      await service.createPieceTransfer(pieceDto, 'phoi-son-han', 'user-1', 'idem-key-1');

      expect(prisma.warehouseTransfer.create).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
          data: expect.objectContaining({
            pieceItems: { create: [expect.objectContaining({ quantity: 20 })] },
          }),
        }),
      );
    });

    // Phase 3b, nhóm 7.5-iii, changelog 2026-09-25 mục 23.
    it('emit WAREHOUSE_TRANSFER_CREATED sau khi tạo phiếu mảnh (itemCount đếm pieceItems, không phải items)', async () => {
      prisma.warehouseTransfer.create.mockResolvedValue(
        transferRow({ items: [], pieceItems: [{ id: 900n }] }),
      );

      await service.createPieceTransfer(pieceDto, 'phoi-son-han', 'user-1', 'idem-key-1');

      const [, emitArg] = notificationsService.emit.mock.calls[0] as [
        string,
        { params: { itemCount: number } },
      ];
      expect(emitArg.params.itemCount).toBe(1);
    });

    it('Đợt 7: kho Hàn Phước An chuyển mảnh cần sơn sang kho Sơn Phú An - tính theo số KCS Hàn, chỉ trừ phiếu đã vào kho Sơn', async () => {
      prisma.bomPiece.findMany.mockResolvedValue([
        {
          bomRevisionId: 80n,
          pieceId: 30n,
          needsHan: true,
          needsSon: true,
          piece: { code: 'M-01', name: 'Manh 01' },
        },
      ]);
      prisma.warehouseTransfer.create.mockResolvedValue(transferRow());

      await service.createPieceTransfer(
        { ...pieceDto, fromWarehouseId: '8', toWarehouseId: '9' },
        'phoi-son-han-han-pha',
        'user-1',
        'idem-key-1',
      );

      expect(prisma.warehouseTransfer.create).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
          data: expect.objectContaining({
            pieceItems: { create: [expect.objectContaining({ quantity: 20 })] },
          }),
        }),
      );
      const [planArg] = prisma.warehouseTransferPieceItem.findMany.mock.calls[0] as [
        { where: { transfer: Record<string, unknown> } },
      ];
      expect(planArg.where.transfer.toWarehouse).toEqual({ kind: 'SON' });
    });

    it('Đợt 7: kho Hàn chuyển sang kho Sơn CÙNG xưởng -> 400 (trong cùng xưởng không lập phiếu)', async () => {
      await expect(
        service.createPieceTransfer(
          { ...pieceDto, fromWarehouseId: '6', toWarehouseId: '9' },
          null,
          'user-1',
          'idem-key-1',
        ),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.warehouseTransfer.create).not.toHaveBeenCalled();
    });

    it('20/11: gửi lại cùng khoá - cùng nội dung trả phiếu cũ; khác số mảnh -> 422; không lập phiếu thứ hai', async () => {
      const stored = transferRow({
        fromWarehouseId: 1n,
        toWarehouseId: 3n,
        createdById: 'user-1',
        items: [],
        pieceItems: [{ id: 700n, productionOrderId: 900n, pieceId: 30n, quantity: 20, note: null }],
      });
      prisma.warehouseTransfer.findUnique.mockResolvedValue(stored);
      const same = await service.createPieceTransfer(pieceDto, 'phoi-son-han', 'user-1', 'k-1');
      expect(same.id).toBe('50');
      await expect(
        service.createPieceTransfer(
          { ...pieceDto, pieceItems: [{ productionOrderId: '900', pieceId: '30', quantity: 19 }] },
          'phoi-son-han',
          'user-1',
          'k-1',
        ),
      ).rejects.toThrow(IdempotencyKeyReusedException);
      expect(prisma.warehouseTransfer.create).not.toHaveBeenCalled();
    });

    it('rejects with 400 when nothing is ready to transfer', async () => {
      prisma.productionBatch.findMany.mockResolvedValue([]);

      await expect(
        service.createPieceTransfer(pieceDto, null, 'user-1', 'idem-key-1'),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.warehouseTransfer.create).not.toHaveBeenCalled();
    });

    // Medium fix: piece không có StockQuant để FOR UPDATE - 2 request tạo phiếu đồng thời cho
    // cùng PO+piece trước đây có thể cùng đọc 1 suggestedQty rồi cùng tạo phiếu vượt số mảnh
    // thực đã qua KCS. Khoá advisory theo từng productionOrderId trong 1 $transaction chặn race
    // này (cùng idiom material-issues/packaging-issues/weaving-issues H2-H4).
    it('acquires an advisory lock per distinct productionOrderId, inside the transaction, before computing the plan', async () => {
      prisma.warehouseTransfer.create.mockResolvedValue(transferRow());
      prisma.productionOrder.findMany.mockResolvedValue([
        {
          id: 900n,
          poNumber: 'PO-31-1',
          bomRevisionId: 80n,
          quantity: 100,
          mfgProduct: { name: 'San pham A' },
          productionInvoiceItem: { salesOrder: { orderCode: 'PO-31' } },
        },
        {
          id: 901n,
          poNumber: 'PO-31-2',
          bomRevisionId: 80n,
          quantity: 50,
          mfgProduct: { name: 'San pham A' },
          productionInvoiceItem: { salesOrder: { orderCode: 'PO-31' } },
        },
      ]);
      prisma.productionBatch.findMany.mockResolvedValue([
        { productionOrderId: 900n, pieceId: 30n, stage: MfgStage.HAN, reportedQty: 20 },
        { productionOrderId: 901n, pieceId: 31n, stage: MfgStage.HAN, reportedQty: 5 },
      ]);
      prisma.bomPiece.findMany.mockResolvedValue([
        {
          bomRevisionId: 80n,
          pieceId: 30n,
          needsHan: true,
          needsSon: false,
          piece: { code: 'M-01', name: 'Manh 01' },
        },
        {
          bomRevisionId: 80n,
          pieceId: 31n,
          needsHan: true,
          needsSon: false,
          piece: { code: 'M-02', name: 'Manh 02' },
        },
      ]);

      await service.createPieceTransfer(
        {
          ...pieceDto,
          pieceItems: [
            { productionOrderId: '900', pieceId: '30', quantity: 20 },
            { productionOrderId: '901', pieceId: '31', quantity: 5 },
          ],
        },
        'phoi-son-han',
        'user-1',
        'idem-key-1',
      );

      expect(prisma.$transaction).toHaveBeenCalled();
      // 2 khoá theo productionOrderId + 1 khoá dùng chung với create() cho sequence mã phiếu
      // CK-{year}-xxx (15/09/2026, xem comment ở nextTransferCode()).
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(3);

      const lockKeys = prisma.$executeRaw.mock.calls.map(
        (call: [TemplateStringsArray, ...unknown[]]) => String(call[1]),
      );
      expect(lockKeys).toEqual([
        'piece-transfer:900',
        'piece-transfer:901',
        'warehouse-transfer-code:CK-PA.PHOI-',
      ]);
      // Khoá phải chạy TRƯỚC khi đọc plan (productionOrder.findMany) - không chỉ trước khi ghi.
      const lockCallOrder = prisma.$executeRaw.mock.invocationCallOrder[0];
      // Lần đọc lệnh CUỐI là đọc kế hoạch (lần đầu - ngoài transaction - chỉ đọc kho Thành phẩm của SKU, 09/11).
      const planReadCallOrder = prisma.productionOrder.findMany.mock.invocationCallOrder.at(-1)!;
      expect(lockCallOrder).toBeLessThan(planReadCallOrder);
    });
  });

  describe('rà soát 14/11 mảnh sang Sơn: phiếu chuyển mảnh không vượt tồn mảnh ở kho gửi', () => {
    beforeEach(() => {
      prisma.productionOrder.findMany.mockResolvedValue([
        {
          id: 900n,
          poNumber: 'PO-31-1',
          bomRevisionId: 80n,
          quantity: 100,
          mfgProduct: { name: 'San pham A' },
          productionInvoiceItem: { salesOrder: { orderCode: 'PO-31' } },
        },
      ]);
      prisma.bomPiece.findMany.mockResolvedValue([
        {
          bomRevisionId: 80n,
          pieceId: 30n,
          needsHan: true,
          needsSon: false,
          piece: { code: 'M-01', name: 'Manh 01' },
        },
      ]);
      prisma.productionBatch.findMany.mockResolvedValue([
        { productionOrderId: 900n, pieceId: 30n, stage: MfgStage.HAN, reportedQty: 20 },
      ]);
      // Prisma trả về dòng mảnh dạng MẢNG (include), không phải input `{ create: [...] }`.
      prisma.warehouseTransfer.create.mockImplementation(
        ({ data }: { data: { pieceItems: { create: Record<string, unknown>[] } } }) =>
          Promise.resolve({
            ...transferRow({ items: [] }), // phiếu mảnh không có dòng vật tư
            ...data,
            pieceItems: data.pieceItems.create.map((p) => ({
              ...p,
              piece: { name: 'PB mảnh đan' },
              productionOrder: {
                productionInvoiceItem: { productionInvoice: { code: 'PI-2026-900' } },
              },
            })),
          }),
      );
    });

    it('E06/E27: lập phiếu mảnh -> tin CREATED có piCode + summary "6 PB mảnh đan"; resolve tin REJECTED cũ của cùng lệnh + mảnh', async () => {
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 10 } }]);
      prisma.warehouseTransferPieceItem.aggregate.mockResolvedValue({ _sum: { quantity: 0 } });
      // lần 1: tra mã phiếu cuối ngày (chưa có); lần 2: phiếu mảnh bị từ chối cũ của cùng lệnh + mảnh.
      prisma.warehouseTransfer.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 41n }]);

      await service.createPieceTransfer(
        {
          fromWarehouseId: '1',
          toWarehouseId: '3',
          pieceItems: [{ productionOrderId: '900', pieceId: '30', quantity: 6 }],
        },
        null,
        'user-1',
      );

      expect(prisma.warehouseTransfer.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ status: 'REJECTED' }) as unknown,
        }),
      );
      expect(notificationsService.resolve).toHaveBeenCalledWith({
        entityType: 'WAREHOUSE_TRANSFER',
        entityId: '41',
        types: ['WAREHOUSE_TRANSFER_REJECTED'],
      });
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'WAREHOUSE_TRANSFER_CREATED',
        expect.objectContaining({
          params: expect.objectContaining({
            piCode: 'PI-2026-900',
            summary: '6 PB mảnh đan',
          }) as unknown,
        }),
      );
    });

    it('đã qua KCS 20 nhưng kho gửi còn 10 mảnh, phiếu chờ nhận khác giữ 4 -> xin 10 bị chặn (19/11: báo, không cắt), xin 6 lập được', async () => {
      prisma.$queryRaw.mockResolvedValue([{ qty: { toNumber: () => 10 } }]);
      prisma.warehouseTransferPieceItem.aggregate.mockResolvedValue({ _sum: { quantity: 4 } });
      const req = (quantity: number) =>
        service.createPieceTransfer(
          {
            fromWarehouseId: '1',
            toWarehouseId: '3',
            pieceItems: [{ productionOrderId: '900', pieceId: '30', quantity }],
          },
          null,
          'user-1',
        );

      await expect(req(10)).rejects.toThrow('xin 10, kho "Phoi Son Han" chỉ còn 6 mảnh');
      expect(prisma.warehouseTransfer.create).not.toHaveBeenCalled();
      await req(6);

      expect(prisma.warehouseTransfer.create).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
          data: expect.objectContaining({
            pieceItems: { create: [expect.objectContaining({ pieceId: 30n, quantity: 6 })] },
          }),
        }),
      );
    });

    it('kho gửi hết mảnh -> 400, không tạo phiếu', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await expect(
        service.createPieceTransfer(
          {
            fromWarehouseId: '1',
            toWarehouseId: '3',
            pieceItems: [{ productionOrderId: '900', pieceId: '30', quantity: 5 }],
          },
          null,
          'user-1',
        ),
      ).rejects.toThrow('kho "Phoi Son Han" chỉ còn 0 mảnh');
      expect(prisma.warehouseTransfer.create).not.toHaveBeenCalled();
    });
  });

  describe('Nghiệp vụ 16/11 câu 1: phiếu chuyển hàng của lệnh chưa nhận khi lệnh đổi xưởng tiếp', () => {
    // Phiếu Phú An (Phôi, xưởng 1) -> Phước An (Phôi, xưởng 2) đang chờ nhận.
    const moveRow = (o: Record<string, unknown> = {}) =>
      transferRow({
        productionInvoiceId: 77n,
        fromWarehouseId: 1n,
        toWarehouseId: 7n,
        fromWarehouse: phoiSonHan,
        toWarehouse: phoiPHA,
        ...o,
      });
    let lockSpy: jest.SpyInstance;
    let kindSpy: jest.SpyInstance;

    beforeEach(() => {
      lockSpy = jest
        .spyOn(piLock, 'lockPisForIssue')
        .mockResolvedValue(new Map([['77', { workshopId: 3n, cuttingRecheckRequired: false }]]));
      kindSpy = jest
        .spyOn(WorkshopWarehouseResolver.prototype, 'kindWarehouseOf')
        .mockResolvedValue({
          id: 70n,
          code: 'phoi-son-han-phoi-x3',
          kind: 'PHOI',
          workshopId: 3n,
        } as never);
      (prisma.warehouse as Record<string, jest.Mock>).findUniqueOrThrow = jest
        .fn()
        .mockResolvedValue({ id: 70n, name: 'Kho Phoi X3' });
    });

    afterEach(() => {
      lockSpy.mockRestore();
      kindSpy.mockRestore();
    });

    it('(a) kho GỬI huỷ phiếu: ghi như từ chối kèm "Kho gửi huỷ", nhắc lập lại nếu lệnh đã sang xưởng khác', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(moveRow());
      prisma.warehouseTransfer.findUniqueOrThrow.mockResolvedValue(
        moveRow({ status: TransferStatus.REJECTED }),
      );

      await service.cancelBySender('50', 'Xe quay về', 'phoi-son-han', 'user-1');

      expect(prisma.warehouseTransfer.updateMany).toHaveBeenCalledWith({
        where: { id: 50n, status: TransferStatus.PENDING },
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
        data: expect.objectContaining({
          status: TransferStatus.REJECTED,
          rejectionReason: 'Kho gửi huỷ phiếu: Xe quay về',
          rejectedById: 'user-1',
        }),
      });
      expect(stockLedgerService.postEntry).not.toHaveBeenCalled();
      expect(workshopMove.notifyMovesNeeded).toHaveBeenCalledWith(77n, 1n);
    });

    it('(a) chỉ kho gửi huỷ được; phiếu chuyển thường (không theo lệnh) không huỷ ở đây', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(moveRow());
      await expect(
        service.cancelBySender('50', 'x', 'phoi-son-han-phoi-pha', 'user-1'),
      ).rejects.toThrow(ForbiddenException);
      prisma.warehouseTransfer.findUnique.mockResolvedValue(transferRow());
      await expect(service.cancelBySender('50', 'x', null, 'user-1')).rejects.toThrow(
        'không phải phiếu chuyển hàng của lệnh',
      );
      expect(prisma.warehouseTransfer.updateMany).not.toHaveBeenCalled();
    });

    it('(b) đổi nơi nhận sang kho cùng loại của xưởng hiện tại của lệnh (khoá dòng lệnh), báo kho đích mới', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(moveRow());
      prisma.warehouseTransfer.findUniqueOrThrow.mockResolvedValue(moveRow({ toWarehouseId: 70n }));

      await service.changeDestination('50', 'phoi-son-han', 'user-1');

      expect(lockSpy).toHaveBeenCalledWith(prisma, [77n]);
      expect(kindSpy).toHaveBeenCalledWith('PHOI', 3n);
      expect(prisma.warehouseTransfer.updateMany).toHaveBeenCalledWith({
        where: { id: 50n, status: TransferStatus.PENDING, toWarehouseId: 7n },
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
        data: expect.objectContaining({ toWarehouseId: 70n }),
      });
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'WAREHOUSE_TRANSFER_CREATED',
        expect.anything(),
      );
    });

    it('(b) nơi nhận vẫn đúng xưởng -> 400; lệnh về lại xưởng của kho gửi -> 400 (phải huỷ phiếu)', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(moveRow());
      lockSpy.mockResolvedValue(
        new Map([['77', { workshopId: 2n, cuttingRecheckRequired: false }]]),
      );
      await expect(service.changeDestination('50', null, 'user-1')).rejects.toThrow(
        'vẫn đúng xưởng của lệnh',
      );

      lockSpy.mockResolvedValue(
        new Map([['77', { workshopId: 1n, cuttingRecheckRequired: false }]]),
      );
      kindSpy.mockResolvedValue({ id: 1n, code: 'phoi-son-han', kind: 'PHOI', workshopId: 1n });
      await expect(service.changeDestination('50', null, 'user-1')).rejects.toThrow('huỷ phiếu');
      expect(prisma.warehouseTransfer.updateMany).not.toHaveBeenCalled();
    });

    it('(b) phiếu có sắt mà KHSX chưa "Đã kiểm" phương án cắt -> 409', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(moveRow());
      lockSpy.mockResolvedValue(
        new Map([['77', { workshopId: 3n, cuttingRecheckRequired: true }]]),
      );
      prisma.warehouseTransferItem.count.mockResolvedValue(1);

      await expect(service.changeDestination('50', null, 'user-1')).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.warehouseTransfer.updateMany).not.toHaveBeenCalled();
    });

    it('danh sách phiếu: phiếu chờ nhận đi sai đích được đánh dấu destinationOutdated', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(
        moveRow({
          productionInvoice: { code: 'PI-1', items: [{ lsxCode: '313', workshopId: 3n }] },
        }),
      );
      const dto = await service.findOne('50', null);
      expect(dto.destinationOutdated).toBe(true);

      prisma.warehouseTransfer.findUnique.mockResolvedValue(
        moveRow({
          productionInvoice: { code: 'PI-1', items: [{ lsxCode: '313', workshopId: 2n }] },
        }),
      );
      expect((await service.findOne('50', null)).destinationOutdated).toBe(false);
    });
  });

  describe('reject', () => {
    it('CK12 14/11: kho nhận từ chối phiếu chuyển hàng của LỆNH -> nhắc lại "hàng cần chuyển" cho kho gửi', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(transferRow());
      prisma.warehouseTransfer.findUniqueOrThrow.mockResolvedValue(
        transferRow({
          status: TransferStatus.REJECTED,
          productionInvoiceId: 77n,
          fromWarehouseId: 1n,
        }),
      );

      await service.reject('50', 'sai hàng', 'vat-tu-tp', 'user-1');

      expect(workshopMove.notifyMovesNeeded).toHaveBeenCalledWith(77n, 1n);
    });

    it('phiếu chuyển thường (không gắn lệnh) bị từ chối: không nhắc đổi xưởng', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(transferRow());
      prisma.warehouseTransfer.findUniqueOrThrow.mockResolvedValue(
        transferRow({ status: TransferStatus.REJECTED }),
      );
      await service.reject('50', 'sai hàng', 'vat-tu-tp', 'user-1');
      expect(workshopMove.notifyMovesNeeded).not.toHaveBeenCalled();
    });

    it('rejects with 409 when the transfer is not PENDING', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(
        transferRow({ status: TransferStatus.REJECTED }),
      );

      await expect(service.reject('50', 'ly do', null, 'user-1')).rejects.toThrow(
        ConflictException,
      );
    });

    it('releases reservations and records the reason without touching the ledger', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(transferRow());
      prisma.warehouseTransfer.findUniqueOrThrow.mockResolvedValue(
        transferRow({ status: TransferStatus.REJECTED, rejectionReason: 'thieu hang' }),
      );

      await service.reject('50', 'thieu hang', 'vat-tu-tp', 'user-1');

      expect(stockLedgerService.postEntry).not.toHaveBeenCalled();
      expect(prisma.warehouseTransferReservation.updateMany).toHaveBeenCalledWith({
        where: { transferId: 50n, status: ReservationStatus.ACTIVE },
        data: { status: ReservationStatus.RELEASED },
      });
      expect(prisma.warehouseTransfer.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 50n, status: TransferStatus.PENDING, toWarehouseId: 2n },
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
          data: expect.objectContaining({
            status: TransferStatus.REJECTED,
            rejectionReason: 'thieu hang',
            rejectedById: 'user-1', // Vấn đề #7 audit 26/08
          }),
        }),
      );
    });

    // Phase 3b, nhóm 7.5-iii, changelog 2026-09-25 mục 23.
    it('resolve WAREHOUSE_TRANSFER_CREATED và emit WAREHOUSE_TRANSFER_REJECTED kèm lý do, đúng người tạo', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(transferRow());
      prisma.warehouseTransfer.findUniqueOrThrow.mockResolvedValue(
        transferRow({ status: TransferStatus.REJECTED, rejectionReason: 'thieu hang' }),
      );

      await service.reject('50', 'thieu hang', 'vat-tu-tp', 'user-1');

      expect(notificationsService.resolve).toHaveBeenCalledWith({
        entityType: 'WAREHOUSE_TRANSFER',
        entityId: '50',
        types: ['WAREHOUSE_TRANSFER_CREATED'],
      });
      expect(notificationsService.emit).toHaveBeenCalledWith('WAREHOUSE_TRANSFER_REJECTED', {
        entityId: '50',
        params: {
          code: 'CK-2026-001',
          fromWarehouseName: 'Phoi Son Han',
          itemCount: 1,
          reason: 'thieu hang',
          createdById: 'user-creator',
          summary: '30 Sat 25',
          toWarehouseName: 'Vat tu TP',
        },
      });
    });

    it('rejects with 409 when another request already confirmed/rejected the transfer inside the transaction (race guard)', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(transferRow());
      prisma.warehouseTransfer.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.reject('50', 'thieu hang', 'vat-tu-tp', 'user-1')).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.warehouseTransferReservation.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('findOne - warehouse scope', () => {
    it('rejects when the caller is scoped to a warehouse unrelated to this transfer', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(transferRow());

      await expect(service.findOne('50', 'thanh-pham')).rejects.toThrow(ForbiddenException);
    });

    it('allows a caller scoped to either the source or destination warehouse', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(transferRow());

      await expect(service.findOne('50', 'phoi-son-han')).resolves.toBeDefined();
      await expect(service.findOne('50', 'vat-tu-tp')).resolves.toBeDefined();
    });

    // 2026-09-12: trả tên đọc được thay vì để FE gọi GET /users (thủ kho không có USER:VIEW).
    it('trả kèm tên người tạo/xác nhận/từ chối khi relation có dữ liệu', async () => {
      prisma.warehouseTransfer.findUnique.mockResolvedValue(
        transferRow({
          createdBy: { firstName: 'A', lastName: 'Nguyễn Văn' },
          confirmedBy: { firstName: 'Hoa', lastName: 'Lê Thị' },
          rejectedBy: null,
        }),
      );

      const result = await service.findOne('50', null);

      expect(result.createdByName).toBe('Nguyễn Văn A');
      expect(result.confirmedByName).toBe('Lê Thị Hoa');
      expect(result.rejectedByName).toBeNull();
    });
  });
});
