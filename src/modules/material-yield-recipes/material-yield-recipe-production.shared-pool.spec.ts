import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { PieceStepBundleStatus, StockLedgerRefType } from '../../generated/prisma/client';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { MaterialYieldRecipeIssuesService } from './material-yield-recipe-issues.service';
import {
  MaterialYieldRecipeProductionService,
  MaterialYieldStepBundleRow,
} from './material-yield-recipe-production.service';
import { MaterialYieldRecipesService } from './material-yield-recipes.service';
import { loadSharedPoolDemand, sharedPoolWarehouseId } from './shared-pool-demand.util';

jest.mock('./shared-pool-demand.util', () => ({
  loadSharedPoolDemand: jest.fn(),
  sharedPoolWarehouseId: jest.fn(),
}));

/**
 * Lỗi C phần 1 (07/12/2026) - Phôi báo cắt chốt / pat theo TỒN CHUNG của xưởng: luật xưởng (K4), câu lỗi tiếng Việt (K3),
 * đợt không gắn PI (warehouseId = kho tồn chung), KCS đạt công đoạn cuối vào kho tồn chung của xưởng.
 */
describe('MaterialYieldRecipeProductionService - tồn chung của xưởng', () => {
  let service: MaterialYieldRecipeProductionService;
  let prisma: {
    user: { findUnique: jest.Mock };
    workshop: { findUnique: jest.Mock };
    stockQuant: { aggregate: jest.Mock };
    materialYieldRecipe: { findMany: jest.Mock };
    materialYieldStepBatch: { findUnique: jest.Mock; groupBy: jest.Mock };
    materialYieldStepBundle: { findMany: jest.Mock };
    productionOrder: { findFirst: jest.Mock };
    auditLog: { create: jest.Mock };
    $transaction: jest.Mock;
  };
  let tx: {
    materialYieldStepBatch: { create: jest.Mock; findMany: jest.Mock; updateMany: jest.Mock };
    materialYieldStepBundle: { create: jest.Mock };
    materialYieldRecipe: { findUnique: jest.Mock };
    warehouse: { findUniqueOrThrow: jest.Mock; findFirst: jest.Mock };
    productionInvoiceItem: { findFirst: jest.Mock };
    $executeRaw: jest.Mock;
  };
  let stockLedgerService: { postEntry: jest.Mock };
  let recipesService: { findOneRowOrThrow: jest.Mock };
  let issuesService: { sumReceived: jest.Mock };
  let notifications: { emit: jest.Mock };

  const poolRecipe = {
    id: 9n,
    outputMaterialId: 139n,
    processSteps: ['CAT', 'DAP'],
    sharedPoolSince: new Date('2026-12-07T00:00:00Z'),
    outputMaterial: { id: 139n, code: 'CHOT-FI6', name: 'Chốt Fi6', warehouseId: 50n },
  };
  const orderRecipe = { ...poolRecipe, sharedPoolSince: null };

  /** Tài khoản có xưởng 3 "Phú An". */
  const accountOfWorkshop3 = () =>
    prisma.user.findUnique.mockResolvedValue({ workshopId: 3n, workshop: { name: 'Phú An' } });
  /** Tài khoản không gắn xưởng. */
  const accountWithoutWorkshop = () =>
    prisma.user.findUnique.mockResolvedValue({ workshopId: null, workshop: null });

  beforeEach(() => {
    jest.clearAllMocks();
    tx = {
      materialYieldStepBatch: {
        create: jest.fn(),
        findMany: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
      materialYieldStepBundle: { create: jest.fn() },
      materialYieldRecipe: {
        findUnique: jest.fn().mockResolvedValue({ outputMaterial: { code: 'CHOT-FI6' } }),
      },
      warehouse: { findUniqueOrThrow: jest.fn(), findFirst: jest.fn() },
      productionInvoiceItem: { findFirst: jest.fn() },
      $executeRaw: jest.fn().mockResolvedValue(undefined),
    };
    prisma = {
      user: { findUnique: jest.fn() },
      workshop: { findUnique: jest.fn() },
      stockQuant: { aggregate: jest.fn() },
      materialYieldRecipe: { findMany: jest.fn() },
      materialYieldStepBatch: { findUnique: jest.fn(), groupBy: jest.fn() },
      materialYieldStepBundle: { findMany: jest.fn() },
      productionOrder: { findFirst: jest.fn().mockResolvedValue({ id: 1n }) },
      auditLog: { create: jest.fn().mockResolvedValue(undefined) },
      $transaction: jest.fn((cb: (t: unknown) => unknown) => cb(tx)),
    };
    stockLedgerService = { postEntry: jest.fn().mockResolvedValue(undefined) };
    recipesService = { findOneRowOrThrow: jest.fn().mockResolvedValue(poolRecipe) };
    issuesService = { sumReceived: jest.fn().mockResolvedValue(0) };
    notifications = { emit: jest.fn().mockResolvedValue(undefined) };
    (sharedPoolWarehouseId as jest.Mock).mockResolvedValue(70n);
    (loadSharedPoolDemand as jest.Mock).mockResolvedValue([]);

    service = new MaterialYieldRecipeProductionService(
      prisma as unknown as PrismaServiceType,
      stockLedgerService as unknown as StockLedgerService,
      recipesService as unknown as MaterialYieldRecipesService,
      issuesService as unknown as MaterialYieldRecipeIssuesService,
      notifications as unknown as NotificationsService,
      {
        isActive: jest.fn().mockReturnValue(false),
        get: jest.fn(),
        getId: jest.fn(),
      } as unknown as ClsService<AppClsStore>,
    );
  });

  describe('báo theo lệnh cho công thức đã bật', () => {
    it('recordStepBatch -> 400 câu "đã theo tồn chung", không ghi gì', async () => {
      recipesService.findOneRowOrThrow.mockResolvedValue(poolRecipe);
      await expect(
        service.recordStepBatch('5', { recipeId: '9', step: 'CAT', qty: 5 }, 'u1', 'PHOI'),
      ).rejects.toThrow(
        'Chốt Fi6 đã theo tồn chung - báo cắt ở khối "Chốt, pat - tồn chung", không chọn lệnh',
      );
      expect(tx.materialYieldStepBatch.create).not.toHaveBeenCalled();
    });
  });

  describe('recordSharedPoolStepBatch', () => {
    const dto = { recipeId: '9', step: 'CAT' as const, qty: 20 };

    it('công thức chưa bật tồn chung -> 400 "chưa bật tồn chung - báo cắt theo lệnh"', async () => {
      recipesService.findOneRowOrThrow.mockResolvedValue(orderRecipe);
      accountOfWorkshop3();
      await expect(service.recordSharedPoolStepBatch(dto, 'u1', 'PHOI')).rejects.toThrow(
        'Chốt Fi6 chưa bật tồn chung - báo cắt theo lệnh',
      );
      expect(tx.materialYieldStepBatch.create).not.toHaveBeenCalled();
    });

    it('công đoạn không có trong công thức -> 400', async () => {
      accountOfWorkshop3();
      await expect(
        service.recordSharedPoolStepBatch({ ...dto, step: 'UON' }, 'u1', 'PHOI'),
      ).rejects.toThrow(BadRequestException);
    });

    it('vai không phải Phôi -> 403', async () => {
      await expect(service.recordSharedPoolStepBatch(dto, 'u1', 'HAN')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('K4: tài khoản có xưởng gửi xưởng khác -> 403 "Bạn chỉ báo cắt cho Xưởng Phú An"', async () => {
      accountOfWorkshop3();
      await expect(
        service.recordSharedPoolStepBatch({ ...dto, workshopId: '4' }, 'u1', 'PHOI'),
      ).rejects.toThrow(new ForbiddenException('Bạn chỉ báo cắt cho Xưởng Phú An'));
      expect(tx.materialYieldStepBatch.create).not.toHaveBeenCalled();
    });

    it('K4: tài khoản không có xưởng, thiếu workshopId -> 400 "Chọn xưởng để báo cắt tồn chung"', async () => {
      accountWithoutWorkshop();
      await expect(service.recordSharedPoolStepBatch(dto, 'u1', 'PHOI')).rejects.toThrow(
        new BadRequestException('Chọn xưởng để báo cắt tồn chung'),
      );
    });

    it('K4: tài khoản không có xưởng, xưởng đã ngừng -> 400', async () => {
      accountWithoutWorkshop();
      prisma.workshop.findUnique.mockResolvedValue({ id: 4n, name: 'Cũ', isActive: false });
      await expect(
        service.recordSharedPoolStepBatch({ ...dto, workshopId: '4' }, 'u1', 'PHOI'),
      ).rejects.toThrow(BadRequestException);
    });

    it('ghi đợt tồn chung: không PI, warehouseId = kho tồn chung của xưởng, KHÔNG chặn "chưa nhận nguyên liệu" (L8), khoá theo kho', async () => {
      accountOfWorkshop3();
      tx.materialYieldStepBatch.create.mockResolvedValue({
        id: 1n,
        productionInvoiceId: null,
        warehouseId: 70n,
        recipeId: 9n,
        step: 'CAT',
        qty: 20,
        reportedAt: new Date(),
        reportedById: 'u1',
      });

      const result = await service.recordSharedPoolStepBatch(dto, 'u1', 'PHOI', 'key-1');

      expect(sharedPoolWarehouseId).toHaveBeenCalledWith(prisma, 139n, 3n);
      expect(issuesService.sumReceived).not.toHaveBeenCalled();
      expect(tx.materialYieldStepBatch.create).toHaveBeenCalledWith({
        data: {
          warehouseId: 70n,
          recipeId: 9n,
          step: 'CAT',
          qty: 20,
          reportedById: 'u1',
          workerId: 'u1',
          idempotencyKey: 'key-1',
        },
      });
      expect(tx.$executeRaw).toHaveBeenCalled();
      expect(result.productionInvoiceId).toBeNull();
      expect(result.warehouseId).toBe('70');
    });

    it('báo vượt số cần (L9, số cần 0) vẫn ghi được - không gọi nhu cầu theo lệnh', async () => {
      accountOfWorkshop3();
      (loadSharedPoolDemand as jest.Mock).mockResolvedValue([]);
      tx.materialYieldStepBatch.create.mockResolvedValue({
        id: 2n,
        productionInvoiceId: null,
        warehouseId: 70n,
        recipeId: 9n,
        step: 'CAT',
        qty: 20,
        reportedAt: new Date(),
        reportedById: 'u1',
      });
      await expect(service.recordSharedPoolStepBatch(dto, 'u1', 'PHOI')).resolves.toBeDefined();
    });

    describe('Gói 2: xưởng bật thống kê nhập thay', () => {
      const created = {
        id: 3n,
        productionInvoiceId: null,
        warehouseId: 70n,
        recipeId: 9n,
        step: 'CAT',
        qty: 20,
        reportedAt: new Date(),
        reportedById: 'tk',
        workerId: 'w1',
      };
      const worker = (over: Record<string, unknown> = {}) => ({
        id: 'w1',
        username: 'cn1',
        firstName: 'An',
        lastName: 'Nguyễn',
        isActive: true,
        deletedAt: null,
        mfgRole: 'PHOI',
        workshopId: 3n,
        roles: [{ role: { name: 'FLOOR_WORKER' } }],
        ...over,
      });
      /** Tài khoản thống kê (không xưởng) gửi xưởng 3; xưởng 3 bật; user.findUnique trả theo id. */
      const statsOn = (workerRow: unknown) => {
        prisma.user.findUnique.mockImplementation(({ where }: { where: { id: string } }) =>
          Promise.resolve(
            where.id === 'tk' ? { workshopId: null, workshop: null } : (workerRow as object),
          ),
        );
        prisma.workshop.findUnique.mockResolvedValue({
          id: 3n,
          name: 'Phú An',
          isActive: true,
          statsEntryEnabled: true,
        });
        tx.materialYieldStepBatch.create.mockResolvedValue(created);
      };

      it('thiếu workerId -> 400 "Chọn công nhân đã làm", không ghi', async () => {
        statsOn(worker());
        await expect(
          service.recordSharedPoolStepBatch({ ...dto, workshopId: '3' }, 'tk', null),
        ).rejects.toThrow(new BadRequestException('Chọn công nhân đã làm'));
        expect(tx.materialYieldStepBatch.create).not.toHaveBeenCalled();
      });

      it('công nhân đúng xưởng + tổ Phôi -> ghi workerId = công nhân, reportedById = người nhập', async () => {
        statsOn(worker());
        await service.recordSharedPoolStepBatch(
          { ...dto, workshopId: '3', workerId: 'w1' },
          'tk',
          null,
          'k2',
        );
        expect(tx.materialYieldStepBatch.create).toHaveBeenCalledWith({
          data: expect.objectContaining({ reportedById: 'tk', workerId: 'w1' }) as object,
        });
      });

      it('công nhân tổ Hàn -> 400 "không thuộc tổ Phôi của xưởng Phú An"', async () => {
        statsOn(worker({ mfgRole: 'HAN' }));
        await expect(
          service.recordSharedPoolStepBatch(
            { ...dto, workshopId: '3', workerId: 'w1' },
            'tk',
            null,
          ),
        ).rejects.toThrow('Công nhân Nguyễn An không thuộc tổ Phôi của xưởng Phú An');
      });

      it('công nhân chưa gắn xưởng -> 400 không thuộc xưởng', async () => {
        statsOn(worker({ workshopId: null }));
        await expect(
          service.recordSharedPoolStepBatch(
            { ...dto, workshopId: '3', workerId: 'w1' },
            'tk',
            null,
          ),
        ).rejects.toThrow('không thuộc tổ Phôi của xưởng Phú An');
      });

      it('công nhân đã khoá (isActive = false) -> 400 "đã bị khoá"', async () => {
        statsOn(worker({ isActive: false }));
        await expect(
          service.recordSharedPoolStepBatch(
            { ...dto, workshopId: '3', workerId: 'w1' },
            'tk',
            null,
          ),
        ).rejects.toThrow(new BadRequestException('Công nhân Nguyễn An đã bị khoá'));
      });

      it('khoá đăng nhập tạm (lockedUntil) / chưa đặt PIN vẫn chọn được', async () => {
        statsOn(worker({ lockedUntil: new Date(Date.now() + 3600_000), pinPending: true }));
        await expect(
          service.recordSharedPoolStepBatch(
            { ...dto, workshopId: '3', workerId: 'w1' },
            'tk',
            null,
          ),
        ).resolves.toBeDefined();
      });

      it('không phải FLOOR_WORKER (vd QLSX) -> 400, không 500', async () => {
        statsOn(worker({ roles: [{ role: { name: 'PRODUCTION_MANAGER' } }] }));
        await expect(
          service.recordSharedPoolStepBatch(
            { ...dto, workshopId: '3', workerId: 'w1' },
            'tk',
            null,
          ),
        ).rejects.toThrow(BadRequestException);
      });

      it('xưởng tắt: bỏ qua workerId gửi lên, người làm = người nhập', async () => {
        statsOn(worker());
        prisma.workshop.findUnique.mockResolvedValue({
          id: 3n,
          name: 'Phú An',
          isActive: true,
          statsEntryEnabled: false,
        });
        await service.recordSharedPoolStepBatch(
          { ...dto, workshopId: '3', workerId: 'w1' },
          'tk',
          null,
        );
        expect(tx.materialYieldStepBatch.create).toHaveBeenCalledWith({
          data: expect.objectContaining({ reportedById: 'tk', workerId: 'tk' }) as object,
        });
      });
    });

    it('gửi lại cùng Idempotency-Key -> trả lần đã ghi, không ghi lần 2', async () => {
      prisma.materialYieldStepBatch.findUnique.mockResolvedValue({
        id: 1n,
        productionInvoiceId: null,
        warehouseId: 70n,
        recipeId: 9n,
        step: 'CAT',
        qty: 20,
        reportedAt: new Date(),
        reportedById: 'u1',
      });
      const result = await service.recordSharedPoolStepBatch(dto, 'u1', 'PHOI', 'key-1');
      expect(result.id).toBe('1');
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('submitSharedPoolStep (gửi KCS)', () => {
    it('gom các lần báo chưa gom của (kho, công thức, công đoạn) thành đợt không PI, báo KCS ghi "Tồn chung <xưởng>"', async () => {
      accountOfWorkshop3();
      tx.materialYieldStepBatch.findMany.mockResolvedValue([
        { id: 1n, qty: 20 },
        { id: 2n, qty: 5 },
      ]);
      tx.materialYieldStepBundle.create.mockResolvedValue({
        id: 88n,
        productionInvoiceId: null,
        warehouseId: 70n,
        productionInvoice: null,
        warehouse: { id: 70n, workshopId: 3n, workshop: { name: 'Phú An' } },
        recipeId: 9n,
        recipe: poolRecipe,
        step: 'CAT',
        qty: 25,
        status: PieceStepBundleStatus.AWAITING_QC,
        submittedAt: new Date(),
        submittedById: 'u1',
      });

      const result = await service.submitSharedPoolStep(
        { recipeId: '9', step: 'CAT' },
        'u1',
        'PHOI',
      );

      expect(tx.materialYieldStepBatch.findMany).toHaveBeenCalledWith({
        where: { warehouseId: 70n, recipeId: 9n, step: 'CAT', materialYieldStepBundleId: null },
      });
      expect(tx.materialYieldStepBundle.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { warehouseId: 70n, recipeId: 9n, step: 'CAT', qty: 25, submittedById: 'u1' },
        }),
      );
      expect(result.productionInvoiceId).toBeNull();
      expect(result.piCode).toBeNull();
      expect(result.workshopName).toBe('Phú An');
      expect(notifications.emit).toHaveBeenCalledWith('MATERIAL_YIELD_STEP_BUNDLE_TO_KCS', {
        entityId: '88',
        params: { piCode: 'Tồn chung Xưởng Phú An' },
      });
    });

    it('không còn lần báo nào chưa gom -> 400 câu chung', async () => {
      accountOfWorkshop3();
      tx.materialYieldStepBatch.findMany.mockResolvedValue([]);
      await expect(
        service.submitSharedPoolStep({ recipeId: '9', step: 'CAT' }, 'u1', 'PHOI'),
      ).rejects.toThrow(/không còn lần báo nào chưa chấm/);
    });

    it('KCS tự chốt nhóm theo kho (notifyKcs false) -> không phát tin KCS', async () => {
      tx.materialYieldStepBatch.findMany.mockResolvedValue([{ id: 1n, qty: 4 }]);
      tx.materialYieldStepBatch.updateMany.mockResolvedValue({ count: 1 });
      tx.materialYieldStepBundle.create.mockResolvedValue({
        id: 89n,
        productionInvoiceId: null,
        warehouseId: 70n,
        productionInvoice: null,
        warehouse: null,
        recipeId: 9n,
        recipe: poolRecipe,
        step: 'CAT',
        qty: 4,
        status: PieceStepBundleStatus.AWAITING_QC,
        submittedAt: new Date(),
        submittedById: 'kcs',
      });

      await service.submitSharedPoolStepByWarehouse(
        70n,
        { recipeId: '9', step: 'CAT' },
        'kcs',
        'PHOI',
        { notifyKcs: false },
      );

      expect(notifications.emit).not.toHaveBeenCalled();
    });
  });

  describe('finalizeRecipeOutputIfLastStepComplete', () => {
    const baseBundle = {
      id: 88n,
      recipeId: 9n,
      step: 'DAP',
      qty: 25,
      recipe: poolRecipe,
    };

    beforeEach(() => {
      tx.warehouse.findUniqueOrThrow.mockResolvedValue({ id: 1n, code: 'PRODUCTION' });
    });

    it('đợt tồn chung: đạt công đoạn cuối -> ghi vào kho tồn chung của đợt (bundle.warehouseId), không phải kho mặc định của vật tư', async () => {
      const bundle = {
        ...baseBundle,
        productionInvoiceId: null,
        warehouseId: 70n,
      } as unknown as MaterialYieldStepBundleRow;

      await service.finalizeRecipeOutputIfLastStepComplete(
        tx as unknown as PrismaTx,
        bundle,
        5,
        'kcs',
      );

      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          fromWarehouseId: 1n,
          toWarehouseId: 70n,
          materialId: 139n,
          qty: 20,
          refType: StockLedgerRefType.MATERIAL_YIELD_RECIPE_OUTPUT,
          idempotencyKey: 'material-yield-recipe-output:88',
        }),
        tx,
      );
    });

    it('đợt tồn chung: công đoạn không phải cuối -> không ghi kho', async () => {
      const bundle = {
        ...baseBundle,
        step: 'CAT',
        productionInvoiceId: null,
        warehouseId: 70n,
      } as unknown as MaterialYieldStepBundleRow;
      await service.finalizeRecipeOutputIfLastStepComplete(
        tx as unknown as PrismaTx,
        bundle,
        0,
        'kcs',
      );
      expect(stockLedgerService.postEntry).not.toHaveBeenCalled();
    });

    it('4b-18: đợt theo lệnh của xưởng khác kho mặc định -> vào kho vật tư ra CỦA XƯỞNG của lệnh', async () => {
      // Kho mặc định (id 50) là kho Phôi của xưởng 1; lệnh làm ở xưởng 2 -> kho Phôi của xưởng 2 (id 61).
      const bundle = {
        ...baseBundle,
        productionInvoiceId: 900n,
        warehouseId: null,
        recipe: {
          ...poolRecipe,
          outputMaterial: {
            ...poolRecipe.outputMaterial,
            warehouse: { id: 50n, code: 'phoi-pa', kind: 'PHOI', workshopId: 1n },
          },
        },
      } as unknown as MaterialYieldStepBundleRow;
      tx.productionInvoiceItem.findFirst.mockResolvedValue({ workshopId: 2n });
      tx.warehouse.findFirst.mockResolvedValue({
        id: 61n,
        code: 'phoi-wa',
        kind: 'PHOI',
        workshopId: 2n,
      });

      await service.finalizeRecipeOutputIfLastStepComplete(
        tx as unknown as PrismaTx,
        bundle,
        0,
        'kcs',
      );

      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({ toWarehouseId: 61n, qty: 25 }),
        tx,
      );
    });

    it('đợt theo lệnh cùng xưởng với kho mặc định -> giữ kho mặc định', async () => {
      const bundle = {
        ...baseBundle,
        productionInvoiceId: 900n,
        warehouseId: null,
        recipe: {
          ...poolRecipe,
          outputMaterial: {
            ...poolRecipe.outputMaterial,
            warehouse: { id: 50n, code: 'phoi-pa', kind: 'PHOI', workshopId: 1n },
          },
        },
      } as unknown as MaterialYieldStepBundleRow;
      tx.productionInvoiceItem.findFirst.mockResolvedValue({ workshopId: 1n });

      await service.finalizeRecipeOutputIfLastStepComplete(
        tx as unknown as PrismaTx,
        bundle,
        0,
        'kcs',
      );

      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({ toWarehouseId: 50n }),
        tx,
      );
    });
  });

  describe('getSharedPoolSummary', () => {
    it('trả tồn (có thể âm), nhu cầu còn lại, và từng công đoạn: đã báo / chờ KCS / đã đạt', async () => {
      accountOfWorkshop3();
      prisma.materialYieldRecipe.findMany.mockResolvedValue([
        {
          ...poolRecipe,
          outputMaterial: { ...poolRecipe.outputMaterial, unit: 'kg' },
          inputMaterial: { code: 'SAT-006' },
        },
      ]);
      (loadSharedPoolDemand as jest.Mock).mockResolvedValue([
        { outputMaterialId: 139n, remaining: 60 },
        { outputMaterialId: 139n, remaining: 15.5 },
      ]);
      prisma.stockQuant.aggregate.mockResolvedValue({ _sum: { qty: { toNumber: () => -12 } } });
      // Đã báo: CAT 100, DAP 40. Chưa gửi KCS: CAT 10.
      prisma.materialYieldStepBatch.groupBy
        .mockResolvedValueOnce([
          { step: 'CAT', _sum: { qty: 100 } },
          { step: 'DAP', _sum: { qty: 40 } },
        ])
        .mockResolvedValueOnce([{ step: 'CAT', _sum: { qty: 10 } }]);
      prisma.materialYieldStepBundle.findMany.mockResolvedValue([
        // CAT: 1 đợt chờ chấm 30; 1 đã đạt 60 (lỗi 2 + thiếu 3 -> đạt 55).
        { step: 'CAT', qty: 30, status: 'AWAITING_QC', qcReviews: [] },
        {
          step: 'CAT',
          qty: 60,
          status: 'QC_PASSED',
          qcReviews: [{ failedQty: 2, shortQty: 3 }],
        },
        { step: 'DAP', qty: 40, status: 'QC_PASSED', qcReviews: [{ failedQty: 0, shortQty: 0 }] },
      ]);

      const rows = await service.getSharedPoolSummary('u1');

      expect(loadSharedPoolDemand).toHaveBeenCalledWith(prisma, {
        workshopIds: [3n],
        outputMaterialIds: [139n],
      });
      expect(rows).toEqual([
        {
          recipeId: '9',
          outputMaterialCode: 'CHOT-FI6',
          outputMaterialName: 'Chốt Fi6',
          unit: 'kg',
          inputMaterialCode: 'SAT-006',
          workshopId: '3',
          workshopName: 'Phú An',
          stock: -12,
          demand: 75.5,
          steps: [
            { step: 'CAT', reported: 100, pendingKcs: 40, passed: 55 },
            { step: 'DAP', reported: 40, pendingKcs: 0, passed: 40 },
          ],
        },
      ]);
    });

    it('T5: xem tồn chung xưởng khác -> 403 "Bạn chỉ xem tồn chung của Xưởng Phú An"', async () => {
      accountOfWorkshop3();
      await expect(service.getSharedPoolSummary('u1', '4')).rejects.toThrow(
        new ForbiddenException('Bạn chỉ xem tồn chung của Xưởng Phú An'),
      );
    });

    it('T5: gửi KCS xưởng khác -> 403 "Bạn chỉ gửi KCS cho Xưởng Phú An"', async () => {
      accountOfWorkshop3();
      await expect(
        service.submitSharedPoolStep({ recipeId: '9', step: 'CAT', workshopId: '4' }, 'u1', 'PHOI'),
      ).rejects.toThrow(new ForbiddenException('Bạn chỉ gửi KCS cho Xưởng Phú An'));
    });

    it('tài khoản không có xưởng, thiếu workshopId -> 400', async () => {
      accountWithoutWorkshop();
      await expect(service.getSharedPoolSummary('u1')).rejects.toThrow(BadRequestException);
    });

    it('không có công thức nào bật -> mảng rỗng', async () => {
      accountOfWorkshop3();
      prisma.materialYieldRecipe.findMany.mockResolvedValue([]);
      await expect(service.getSharedPoolSummary('u1')).resolves.toEqual([]);
    });
  });
});
