import { BadRequestException, ConflictException, ForbiddenException, Logger } from '@nestjs/common';
import { PieceStepBundleStatus, StockLedgerRefType } from '../../generated/prisma/client';
import { PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { ClsService } from 'nestjs-cls';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { NotificationsService } from '../notifications/notifications.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { MaterialYieldRecipeIssuesService } from './material-yield-recipe-issues.service';
import { MaterialYieldRecipeProductionService } from './material-yield-recipe-production.service';
import { MaterialYieldRecipesService } from './material-yield-recipes.service';

describe('MaterialYieldRecipeProductionService', () => {
  let service: MaterialYieldRecipeProductionService;
  let prisma: {
    materialYieldStepBatch: { findUnique: jest.Mock };
    materialYieldStepBundle: { findMany: jest.Mock; count: jest.Mock; findUnique: jest.Mock };
    productionOrder: { findFirst: jest.Mock };
    auditLog: { create: jest.Mock };
    // Gói 2: tra xưởng Phôi của lệnh + công tắc thống kê nhập (mặc định tắt = như hôm nay).
    productionInvoiceItem: { findMany: jest.Mock };
    warehouse: { findUnique: jest.Mock };
    workshop: { findUnique: jest.Mock };
    user: { findUnique: jest.Mock };
    $transaction: jest.Mock;
  };
  let tx: {
    materialYieldStepBatch: {
      create: jest.Mock;
      findMany: jest.Mock;
      updateMany: jest.Mock;
      groupBy: jest.Mock;
    };
    materialYieldStepBundle: { create: jest.Mock };
    materialYieldRecipe: { findMany: jest.Mock; findUnique: jest.Mock };
    productionOrder: { findMany: jest.Mock };
    pieceMaterialItem: { findMany: jest.Mock };
    bomPiece: { findMany: jest.Mock };
    qcReview: { findMany: jest.Mock };
    productionInvoice: { findUnique: jest.Mock };
    warehouse: { findUniqueOrThrow: jest.Mock };
    $executeRaw: jest.Mock;
    $queryRaw: jest.Mock;
  };
  let stockLedgerService: { postEntry: jest.Mock };
  let materialYieldRecipesService: { findOneRowOrThrow: jest.Mock };
  let materialYieldRecipeIssuesService: { sumReceived: jest.Mock };
  let notifications: { emit: jest.Mock };

  const recipe = {
    id: 9n,
    processSteps: ['CAT', 'UON'],
    outputMaterial: { id: 139n, code: 'CHAN-NHOM-01', name: 'Chân nhôm', warehouseId: 50n },
  };

  const bundleRow = {
    id: 77n,
    productionInvoiceId: 5n,
    recipeId: 9n,
    step: 'UON',
    qty: 10,
    status: PieceStepBundleStatus.AWAITING_QC,
    submittedAt: new Date('2026-10-01T00:00:00Z'),
    submittedById: 'u1',
    productionInvoice: { code: 'PI-001' },
    recipe,
  };

  beforeEach(() => {
    tx = {
      materialYieldStepBatch: {
        create: jest.fn(),
        findMany: jest.fn(),
        // Mặc định gom được đúng số dòng đã đọc (2 dòng ở các test gom); test race tự override.
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      materialYieldStepBundle: { create: jest.fn() },
      // Số cần của PI 5: 1 SKU 240 bộ × 1 mảnh/bộ × 2 chân/mảnh = 480 (cùng công thức getMaterialYieldPlanBatch).
      materialYieldRecipe: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 9n, outputMaterialId: 139n, processSteps: ['CAT', 'UON'] }]),
        findUnique: jest.fn().mockResolvedValue({ outputMaterial: { code: 'CHAN-NHOM-01' } }),
      },
      productionOrder: {
        findMany: jest.fn().mockResolvedValue([
          {
            bomRevisionId: 5n,
            quantity: 240,
            productionInvoiceItem: { productionInvoiceId: 5n },
          },
        ]),
      },
      pieceMaterialItem: {
        findMany: jest.fn().mockResolvedValue([
          {
            bomRevisionId: 5n,
            pieceId: 40n,
            materialId: 139n,
            qtyPerPiece: { toNumber: () => 2 },
          },
        ]),
      },
      bomPiece: {
        findMany: jest.fn().mockResolvedValue([{ bomRevisionId: 5n, pieceId: 40n, qtyPerUnit: 1 }]),
      },
      qcReview: { findMany: jest.fn().mockResolvedValue([]) },
      productionInvoice: { findUnique: jest.fn().mockResolvedValue({ code: 'PI-001' }) },
      warehouse: { findUniqueOrThrow: jest.fn() },
      $executeRaw: jest.fn().mockResolvedValue(undefined),
      $queryRaw: jest.fn().mockResolvedValue([{ floorStage: 'ACTIVE' }]),
    };
    prisma = {
      materialYieldStepBatch: { findUnique: jest.fn() },
      materialYieldStepBundle: { findMany: jest.fn(), count: jest.fn(), findUnique: jest.fn() },
      productionOrder: { findFirst: jest.fn().mockResolvedValue({ id: 1n }) },
      auditLog: { create: jest.fn().mockResolvedValue(undefined) },
      productionInvoiceItem: { findMany: jest.fn().mockResolvedValue([]) },
      warehouse: { findUnique: jest.fn().mockResolvedValue({ workshopId: 1n }) },
      workshop: {
        findUnique: jest.fn().mockResolvedValue({ name: 'Xưởng A', statsEntryEnabled: false }),
      },
      user: { findUnique: jest.fn() },
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(tx)),
    };
    stockLedgerService = { postEntry: jest.fn().mockResolvedValue(undefined) };
    materialYieldRecipesService = { findOneRowOrThrow: jest.fn().mockResolvedValue(recipe) };
    materialYieldRecipeIssuesService = { sumReceived: jest.fn().mockResolvedValue(20) };
    notifications = { emit: jest.fn().mockResolvedValue(undefined) };

    service = new MaterialYieldRecipeProductionService(
      prisma as unknown as PrismaServiceType,
      stockLedgerService as unknown as StockLedgerService,
      materialYieldRecipesService as unknown as MaterialYieldRecipesService,
      materialYieldRecipeIssuesService as unknown as MaterialYieldRecipeIssuesService,
      notifications as unknown as NotificationsService,
      {
        isActive: jest.fn().mockReturnValue(false),
        get: jest.fn(),
        getId: jest.fn(),
      } as unknown as ClsService<AppClsStore>,
    );
  });

  describe('recordStepBatch', () => {
    const dto = { recipeId: '9', step: 'CAT' as const, qty: 5 };

    it('tạo batch khi recipe đã nhận nguyên liệu và step hợp lệ', async () => {
      tx.materialYieldStepBatch.create.mockResolvedValue({
        id: 1n,
        productionInvoiceId: 5n,
        recipeId: 9n,
        step: 'CAT',
        qty: 5,
        reportedAt: new Date(),
        reportedById: 'u1',
      });

      const result = await service.recordStepBatch('5', dto, 'u1', 'PHOI');

      expect(result.qty).toBe(5);
      expect(tx.materialYieldStepBatch.create).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
          data: expect.objectContaining({
            productionInvoiceId: 5n,
            recipeId: 9n,
            step: 'CAT',
            qty: 5,
          }),
        }),
      );
    });

    it('P1 [1]: transaction báo có maxWait 10s + timeout 20s (không dùng mặc định 5s)', async () => {
      tx.materialYieldStepBatch.create.mockResolvedValue({
        id: 1n,
        productionInvoiceId: 5n,
        recipeId: 9n,
        step: 'CAT',
        qty: 5,
        reportedAt: new Date(),
        reportedById: 'u1',
      });

      await service.recordStepBatch('5', dto, 'u1', 'PHOI');

      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        maxWait: 10_000,
        timeout: 20_000,
      });
    });

    describe('báo vượt số cần được phép (P1, quyết định 19/11, Câu 6)', () => {
      const created = {
        id: 1n,
        productionInvoiceId: 5n,
        recipeId: 9n,
        step: 'CAT',
        qty: 5,
        reportedAt: new Date(),
        reportedById: 'u1',
      };
      const stepSums = (qty: number) => [
        { productionInvoiceId: 5n, recipeId: 9n, step: 'CAT', _sum: { qty } },
      ];

      it('cần 480, đã tính 475: báo 6 vẫn tạo được + logger.log "Báo vượt chân nhôm"; báo 5 không log; khoá trước khi đọc', async () => {
        tx.materialYieldStepBatch.groupBy.mockResolvedValue(stepSums(480));
        tx.qcReview.findMany.mockResolvedValue([
          {
            failedQty: 3,
            shortQty: 2,
            materialYieldStepBundle: { productionInvoiceId: 5n, recipeId: 9n, step: 'CAT' },
          },
        ]);
        tx.materialYieldStepBatch.create.mockResolvedValue(created);
        const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

        await expect(
          service.recordStepBatch('5', { ...dto, qty: 6 }, 'u1', 'PHOI'),
        ).resolves.toBeDefined();
        expect(tx.materialYieldStepBatch.create).toHaveBeenCalledTimes(1);
        expect(log).toHaveBeenCalledWith(
          expect.stringContaining(
            'Báo vượt chân nhôm: PI 5, công thức 9, CAT, cần 480, đã tính 475, nhập 6 (cho phép, quyết định 19/11)',
          ),
        );

        log.mockClear();
        await expect(
          service.recordStepBatch('5', { ...dto, qty: 5 }, 'u1', 'PHOI'),
        ).resolves.toBeDefined();
        expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Báo vượt chân nhôm'));
        expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
          tx.materialYieldStepBatch.groupBy.mock.invocationCallOrder[0],
        );
        log.mockRestore();
      });

      it('đã đủ -> báo thêm 1 vẫn tạo được + có log', async () => {
        tx.materialYieldStepBatch.groupBy.mockResolvedValue(stepSums(480));
        tx.materialYieldStepBatch.create.mockResolvedValue(created);
        const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

        await expect(
          service.recordStepBatch('5', { ...dto, qty: 1 }, 'u1', 'PHOI'),
        ).resolves.toBeDefined();
        expect(log).toHaveBeenCalledWith(expect.stringContaining('Báo vượt chân nhôm'));
        log.mockRestore();
      });

      it('số cần 0 (PI không có dòng định mức chân nhôm) vẫn tạo được + có log', async () => {
        tx.pieceMaterialItem.findMany.mockResolvedValue([]);
        tx.materialYieldStepBatch.create.mockResolvedValue(created);
        const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

        await expect(service.recordStepBatch('5', dto, 'u1', 'PHOI')).resolves.toBeDefined();
        expect(tx.materialYieldStepBatch.create).toHaveBeenCalledTimes(1);
        expect(log).toHaveBeenCalledWith(expect.stringContaining('cần 0'));
        log.mockRestore();
      });
    });

    it('từ chối khi chưa nhận nguyên liệu (sumReceived <= 0)', async () => {
      materialYieldRecipeIssuesService.sumReceived.mockResolvedValue(0);
      await expect(service.recordStepBatch('5', dto, 'u1', 'PHOI')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('từ chối khi step không thuộc processSteps của recipe', async () => {
      await expect(
        service.recordStepBatch('5', { recipeId: '9', step: 'DAP' as const, qty: 5 }, 'u1', 'PHOI'),
      ).rejects.toThrow(BadRequestException);
    });

    it('từ chối khi mfgRole không phải PHOI', async () => {
      await expect(service.recordStepBatch('5', dto, 'u1', 'KCS')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('idempotencyKey trả lại batch cũ, không tạo mới', async () => {
      prisma.materialYieldStepBatch.findUnique.mockResolvedValue({
        id: 1n,
        productionInvoiceId: 5n,
        recipeId: 9n,
        step: 'CAT',
        qty: 5,
        reportedAt: new Date(),
        reportedById: 'u1',
      });
      const result = await service.recordStepBatch('5', dto, 'u1', 'PHOI', 'idem-1');
      expect(result.id).toBe('1');
      expect(tx.materialYieldStepBatch.create).not.toHaveBeenCalled();
    });

    describe('gửi lại cùng khoá từ đường nhập thay (có workerId) - T4', () => {
      const KEY_REUSED = 'Mã gửi này đã dùng cho một lần nhập khác';
      const stored = {
        id: 1n,
        productionInvoiceId: 5n,
        warehouseId: null,
        recipeId: 9n,
        step: 'CAT',
        qty: 5,
        reportedAt: new Date(),
        reportedById: 'tk',
        workerId: 'w1',
      };
      const call = (
        over: { recipeId?: string; step?: 'CAT' | 'UON'; qty?: number; workerId?: string },
        reporter = 'tk',
        piId = '5',
      ) => service.recordStepBatch(piId, { ...dto, workerId: 'w1', ...over }, reporter, null, 'k1');

      beforeEach(() => {
        prisma.materialYieldStepBatch.findUnique.mockResolvedValue(stored);
      });

      it('đúng người, đúng nội dung -> trả lại kết quả cũ, không ghi mới', async () => {
        const r = await call({});
        expect(r.id).toBe('1');
        expect(tx.materialYieldStepBatch.create).not.toHaveBeenCalled();
      });

      it('khác công nhân -> 422', async () => {
        await expect(call({ workerId: 'w2' })).rejects.toThrow(KEY_REUSED);
      });

      it('khác số lượng -> 422', async () => {
        await expect(call({ qty: 6 })).rejects.toThrow(KEY_REUSED);
      });

      it('khác công đoạn hoặc khác công thức -> 422', async () => {
        await expect(call({ step: 'UON' })).rejects.toThrow(KEY_REUSED);
        await expect(call({ recipeId: '10' })).rejects.toThrow(KEY_REUSED);
      });

      it('khác lệnh -> 422', async () => {
        await expect(call({}, 'tk', '6')).rejects.toThrow(KEY_REUSED);
      });

      it('khác người nhập -> 422', async () => {
        await expect(call({}, 'tk2')).rejects.toThrow(KEY_REUSED);
      });

      it('xưởng tắt lúc ghi (người làm = người nhập) mà gửi lại có workerId -> vẫn trả kết quả cũ', async () => {
        prisma.materialYieldStepBatch.findUnique.mockResolvedValue({ ...stored, workerId: 'tk' });
        const r = await call({});
        expect(r.id).toBe('1');
      });

      it('đường cũ không gửi workerId: khác số vẫn trả kết quả cũ như trước', async () => {
        const r = await service.recordStepBatch('5', { ...dto, qty: 99 }, 'tk', null, 'k1');
        expect(r.id).toBe('1');
      });
    });
  });

  describe('recordSharedPoolStepBatch - gửi lại cùng khoá (T4)', () => {
    const KEY_REUSED = 'Mã gửi này đã dùng cho một lần nhập khác';
    const dto = { recipeId: '9', step: 'CAT' as 'CAT' | 'UON', qty: 5, workerId: 'w1' };
    const stored = {
      id: 2n,
      productionInvoiceId: null,
      warehouseId: 70n,
      recipeId: 9n,
      step: 'CAT',
      qty: 5,
      reportedAt: new Date(),
      reportedById: 'tk',
      workerId: 'w1',
    };

    beforeEach(() => {
      prisma.materialYieldStepBatch.findUnique.mockResolvedValue(stored);
    });

    it('đúng người, đúng nội dung -> trả lại kết quả cũ', async () => {
      const r = await service.recordSharedPoolStepBatch(dto, 'tk', null, 'k2');
      expect(r.id).toBe('2');
    });

    it('khác công nhân -> 422', async () => {
      await expect(
        service.recordSharedPoolStepBatch({ ...dto, workerId: 'w2' }, 'tk', null, 'k2'),
      ).rejects.toThrow(KEY_REUSED);
    });

    it('khác số lượng / công thức / công đoạn / người nhập -> 422', async () => {
      await expect(
        service.recordSharedPoolStepBatch({ ...dto, qty: 6 }, 'tk', null, 'k2'),
      ).rejects.toThrow(KEY_REUSED);
      await expect(
        service.recordSharedPoolStepBatch({ ...dto, recipeId: '10' }, 'tk', null, 'k2'),
      ).rejects.toThrow(KEY_REUSED);
      await expect(
        service.recordSharedPoolStepBatch({ ...dto, step: 'UON' }, 'tk', null, 'k2'),
      ).rejects.toThrow(KEY_REUSED);
      await expect(service.recordSharedPoolStepBatch(dto, 'tk2', null, 'k2')).rejects.toThrow(
        KEY_REUSED,
      );
    });

    it('khoá đã dùng cho dòng theo lệnh (không phải tồn chung) -> 422', async () => {
      prisma.materialYieldStepBatch.findUnique.mockResolvedValue({
        ...stored,
        productionInvoiceId: 5n,
        warehouseId: null,
      });
      await expect(service.recordSharedPoolStepBatch(dto, 'tk', null, 'k2')).rejects.toThrow(
        KEY_REUSED,
      );
    });

    it('đường cũ không gửi workerId: khác số vẫn trả kết quả cũ', async () => {
      const r = await service.recordSharedPoolStepBatch(
        { recipeId: '9', step: 'CAT', qty: 99 },
        'tk',
        null,
        'k2',
      );
      expect(r.id).toBe('2');
    });
  });

  describe('submitStep', () => {
    beforeEach(() => {
      // Mặc định các test dưới gom 1 dòng (test 'gộp' tự đặt 2).
      tx.materialYieldStepBatch.updateMany.mockResolvedValue({ count: 1 });
    });

    it('P1 [1]: transaction gom có maxWait 10s + timeout 20s (không dùng mặc định 5s)', async () => {
      tx.materialYieldStepBatch.findMany.mockResolvedValue([{ id: 1n, qty: 3 }]);
      tx.materialYieldStepBundle.create.mockResolvedValue(bundleRow);

      await service.submitStep('5', { recipeId: '9', step: 'UON' }, 'u1', 'PHOI');

      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        maxWait: 10_000,
        timeout: 20_000,
      });
    });

    it('gộp các batch chưa gửi thành 1 bundle', async () => {
      tx.materialYieldStepBatch.updateMany.mockResolvedValue({ count: 2 });
      tx.materialYieldStepBatch.findMany.mockResolvedValue([
        { id: 1n, qty: 3 },
        { id: 2n, qty: 4 },
      ]);
      tx.materialYieldStepBundle.create.mockResolvedValue(bundleRow);

      const result = await service.submitStep('5', { recipeId: '9', step: 'UON' }, 'u1', 'PHOI');

      expect(tx.materialYieldStepBundle.create).toHaveBeenCalledWith(
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
        expect.objectContaining({ data: expect.objectContaining({ qty: 7 }) }),
      );
      // P1: updateMany thêm điều kiện "chưa gom" và so số dòng.
      expect(tx.materialYieldStepBatch.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [1n, 2n] }, materialYieldStepBundleId: null },
        data: { materialYieldStepBundleId: 77n },
      });
      expect(result.outputMaterialCode).toBe('CHAN-NHOM-01');
    });

    it('báo KCS (MATERIAL_YIELD_STEP_BUNDLE_TO_KCS) sau khi tạo bundle - nhánh chân nhôm từng im lặng (N-1)', async () => {
      tx.materialYieldStepBatch.findMany.mockResolvedValue([{ id: 1n, qty: 3 }]);
      tx.materialYieldStepBundle.create.mockResolvedValue(bundleRow);

      await service.submitStep('5', { recipeId: '9', step: 'UON' }, 'u1', 'PHOI');

      expect(notifications.emit).toHaveBeenCalledWith('MATERIAL_YIELD_STEP_BUNDLE_TO_KCS', {
        entityId: '77',
        params: { piCode: 'PI-001' },
      });
    });

    it('ghi audit khi Phôi gửi bundle sang KCS (P2 mục 31)', async () => {
      tx.materialYieldStepBatch.findMany.mockResolvedValue([{ id: 1n, qty: 3 }]);
      tx.materialYieldStepBundle.create.mockResolvedValue(bundleRow);

      await service.submitStep('5', { recipeId: '9', step: 'UON' }, 'u1', 'PHOI');

      expect(prisma.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          tableName: 'MaterialYieldStepBundle',
          recordId: '77',
        }) as unknown,
      });
    });

    it('lỗi phát thông báo KHÔNG làm hỏng việc gửi KCS đã commit', async () => {
      tx.materialYieldStepBatch.findMany.mockResolvedValue([{ id: 1n, qty: 3 }]);
      tx.materialYieldStepBundle.create.mockResolvedValue(bundleRow);
      notifications.emit.mockRejectedValue(new Error('boom'));

      await expect(
        service.submitStep('5', { recipeId: '9', step: 'UON' }, 'u1', 'PHOI'),
      ).resolves.toBeDefined();
    });

    it('P1: không còn lần báo nào chưa chấm (KCS vừa chốt) - 400 câu CHUNG có mã vật tư + công đoạn, không phải "chưa có gì mới"', async () => {
      tx.materialYieldStepBatch.findMany.mockResolvedValue([]);

      const err = await service
        .submitStep('5', { recipeId: '9', step: 'UON' }, 'u1', 'PHOI')
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as Error).message).toBe(
        'CHAN-NHOM-01 công đoạn Uốn: không còn lần báo nào chưa chấm (có thể vừa được chốt) - tải lại trang.',
      );
      expect(tx.materialYieldStepBundle.create).not.toHaveBeenCalled();
    });

    it('P1: updateMany gom được ít dòng hơn đã đọc (vừa bị bên khác gom) - 400 câu chung, rollback', async () => {
      tx.materialYieldStepBatch.findMany.mockResolvedValue([
        { id: 1n, qty: 3 },
        { id: 2n, qty: 4 },
      ]);
      tx.materialYieldStepBundle.create.mockResolvedValue(bundleRow);
      tx.materialYieldStepBatch.updateMany.mockResolvedValue({ count: 1 });

      await expect(
        service.submitStep('5', { recipeId: '9', step: 'UON' }, 'u1', 'PHOI'),
      ).rejects.toThrow('không còn lần báo nào chưa chấm (có thể vừa được chốt) - tải lại trang.');
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });

    it('P1: opts { notifyKcs: false, gateLabel } (KCS tự chốt) - KHÔNG phát MATERIAL_YIELD_STEP_BUNDLE_TO_KCS, vai PHOI qua phép kiểm vai', async () => {
      tx.materialYieldStepBatch.findMany.mockResolvedValue([{ id: 1n, qty: 3 }]);
      tx.materialYieldStepBundle.create.mockResolvedValue(bundleRow);

      const result = await service.submitStep(
        '5',
        { recipeId: '9', step: 'UON' },
        'kcs-1',
        'PHOI',
        { notifyKcs: false, gateLabel: 'chốt để chấm' },
      );

      expect(result.id).toBe('77');
      expect(notifications.emit).not.toHaveBeenCalled();
    });

    it('P1: opts.gateLabel cho cổng lệnh dừng (ngoài VÀ trong khoá); mặc định "gửi KCS công đoạn"', async () => {
      prisma.productionOrder.findFirst.mockResolvedValue(null);
      // 10/12/2026: cổng đọc thêm danh sách lệnh khi bị chặn (lệnh huỷ hết báo câu riêng).
      (prisma.productionOrder as unknown as { findMany?: jest.Mock }).findMany ??= jest
        .fn()
        .mockResolvedValue([]);
      await expect(
        service.submitStep('5', { recipeId: '9', step: 'UON' }, 'kcs-1', 'PHOI', {
          gateLabel: 'chốt để chấm',
        }),
      ).rejects.toThrow(ConflictException);
      await expect(
        service.submitStep('5', { recipeId: '9', step: 'UON' }, 'kcs-1', 'PHOI', {
          gateLabel: 'chốt để chấm',
        }),
      ).rejects.toThrow('chưa/không thể chốt để chấm');
      await expect(
        service.submitStep('5', { recipeId: '9', step: 'UON' }, 'u1', 'PHOI'),
      ).rejects.toThrow('chưa/không thể gửi KCS công đoạn');

      // Race: pre-check ACTIVE, FOR UPDATE trong khoá thấy PAUSED.
      prisma.productionOrder.findFirst.mockResolvedValue({ id: 1n });
      tx.$queryRaw.mockResolvedValue([{ floorStage: 'PAUSED' }]);
      await expect(
        service.submitStep('5', { recipeId: '9', step: 'UON' }, 'kcs-1', 'PHOI', {
          gateLabel: 'chốt để chấm',
        }),
      ).rejects.toThrow('chưa/không thể chốt để chấm');
      expect(tx.materialYieldStepBundle.create).not.toHaveBeenCalled();
    });
  });

  describe('findBundlesForInvoice', () => {
    it('trả về danh sách bundle đã map, sắp theo submittedAt desc', async () => {
      prisma.materialYieldStepBundle.findMany.mockResolvedValue([bundleRow]);
      const result = await service.findBundlesForInvoice('5');
      expect(prisma.materialYieldStepBundle.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { productionInvoiceId: 5n },
          orderBy: { submittedAt: 'desc' },
        }),
      );
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('77');
      expect(result[0].piCode).toBe('PI-001');
    });
  });

  describe('findAllBundles', () => {
    it('lọc theo status khi có truyền, phân trang đúng', async () => {
      prisma.materialYieldStepBundle.findMany.mockResolvedValue([bundleRow]);
      prisma.materialYieldStepBundle.count.mockResolvedValue(1);

      const result = await service.findAllBundles({
        status: PieceStepBundleStatus.AWAITING_QC,
        page: 1,
        limit: 20,
        skip: 0,
      } as never);

      expect(prisma.materialYieldStepBundle.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { status: PieceStepBundleStatus.AWAITING_QC } }),
      );
      expect(result.data).toHaveLength(1);
      expect(result.meta.total).toBe(1);
    });

    it('không lọc status khi không truyền', async () => {
      prisma.materialYieldStepBundle.findMany.mockResolvedValue([]);
      prisma.materialYieldStepBundle.count.mockResolvedValue(0);

      await service.findAllBundles({ page: 1, limit: 20, skip: 0 } as never);

      expect(prisma.materialYieldStepBundle.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: {} }),
      );
    });
  });

  describe('finalizeRecipeOutputIfLastStepComplete', () => {
    it('P1: tham số thứ 3 = lỗi + thiếu: bundle 50, lỗi 1 + thiếu 3 -> bút toán vào kho 46 (không phải 49)', async () => {
      tx.warehouse.findUniqueOrThrow.mockResolvedValue({ id: 1n, code: 'PRODUCTION' });
      await service.finalizeRecipeOutputIfLastStepComplete(
        tx as unknown as PrismaTx,
        { ...bundleRow, qty: 50 } as never,
        1 + 3,
        'kcs1',
      );

      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({ qty: 46 }),
        tx,
      );
    });

    it('credit StockLedger khi step vừa duyệt là công đoạn CUỐI và có qty đạt', async () => {
      tx.warehouse.findUniqueOrThrow.mockResolvedValue({ id: 1n, code: 'PRODUCTION' });
      await service.finalizeRecipeOutputIfLastStepComplete(
        tx as unknown as PrismaTx,
        bundleRow as never,
        2,
        'kcs1',
      );

      expect(tx.warehouse.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { code: 'PRODUCTION' },
      });
      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          toWarehouseId: 50n,
          materialId: 139n,
          qty: 8, // qty(10) - failedQty(2)
          refType: StockLedgerRefType.MATERIAL_YIELD_RECIPE_OUTPUT,
          refId: '77',
        }),
        tx,
      );
    });

    it('không làm gì nếu step vừa duyệt KHÔNG phải công đoạn cuối', async () => {
      await service.finalizeRecipeOutputIfLastStepComplete(
        tx as unknown as PrismaTx,
        { ...bundleRow, step: 'CAT' } as never,
        0,
        'kcs1',
      );
      expect(stockLedgerService.postEntry).not.toHaveBeenCalled();
    });

    it('không làm gì nếu toàn bộ qty đều fail (passedQty = 0)', async () => {
      await service.finalizeRecipeOutputIfLastStepComplete(
        tx as unknown as PrismaTx,
        bundleRow as never,
        10,
        'kcs1',
      );
      expect(stockLedgerService.postEntry).not.toHaveBeenCalled();
    });

    it('báo lỗi rõ ràng nếu outputMaterial chưa được gán kho', async () => {
      const noWarehouseBundle = {
        ...bundleRow,
        recipe: { ...recipe, outputMaterial: { ...recipe.outputMaterial, warehouseId: null } },
      };
      await expect(
        service.finalizeRecipeOutputIfLastStepComplete(
          tx as unknown as PrismaTx,
          noWarehouseBundle as never,
          0,
          'kcs1',
        ),
      ).rejects.toThrow(BadRequestException);
    });
  });
});
