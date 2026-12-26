import { BadRequestException } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { BomRevisionsService } from '../bom-revisions/bom-revisions.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CloudinaryService } from '../uploads/cloudinary.service';
import { SkusService } from './skus.service';

/**
 * Lỗi C phần 1 - AC2 (vế 2): lưu định mức tick "đi kèm đan" cho vật tư ra ĐÃ theo tồn chung -> 400.
 * Câu lỗi (contract K3): `{mã vật tư} đã theo tồn chung - không tick "đi kèm đan" được (SKU {mã SKU})`.
 */
const STEEL_BAR_GROUP_ID = 901n;

interface RecipeRow {
  id: bigint;
  outputMaterialId: bigint;
  sharedPoolSince: Date | null;
}

describe('SkusService - tồn chung (QA lỗi C, AC2)', () => {
  let service: SkusService;
  let recipes: RecipeRow[];
  let createManyFn: jest.Mock;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- giả lập prisma nhiều bảng, đúng kiểu spec cũ (mock tối thiểu)
  let prisma: Record<string, any>;
  const mfgProduct = { id: 2n, factoryCode: 'SKU-01', name: 'Ghe A' };

  /** Lọc đúng như Prisma cho điều kiện sharedPoolSince (null / { not: null }) và outputMaterialId. */
  const matchRecipes = (args?: {
    where?: { sharedPoolSince?: unknown; outputMaterialId?: unknown };
  }): RecipeRow[] => {
    const w = args?.where ?? {};
    return recipes.filter((r) => {
      if (w.sharedPoolSince === null && r.sharedPoolSince !== null) return false;
      if (
        w.sharedPoolSince != null &&
        typeof w.sharedPoolSince === 'object' &&
        'not' in w.sharedPoolSince &&
        w.sharedPoolSince.not === null &&
        r.sharedPoolSince === null
      ) {
        return false;
      }
      const o = w.outputMaterialId;
      if (typeof o === 'bigint' && r.outputMaterialId !== o) return false;
      if (o != null && typeof o === 'object' && 'in' in o) {
        if (!(o as { in: bigint[] }).in.includes(r.outputMaterialId)) return false;
      }
      return true;
    });
  };

  const planForm = () => ({
    id: 5n,
    salesOrderId: 1n,
    mfgProductId: 2n,
    productionInvoiceId: null,
    status: 'IN_PROGRESS',
    note: null,
    origin: null,
    bossApproveIdempotencyKey: null,
    bossRejectReason: null,
    manhForwardedAt: null,
    detailForwardedAt: null,
    createdById: 'user-1',
    createdAt: new Date(),
    updatedAt: new Date(),
    mfgProduct,
    salesOrder: { customer: { name: 'Khach A' } },
    productionInvoice: null,
    manhReviews: [],
    detailReviews: [],
  });

  beforeEach(() => {
    recipes = [];
    const emptyModel = () => ({
      deleteMany: jest.fn(),
      createMany: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
    });
    prisma = {
      planForm: {
        findUnique: jest.fn().mockResolvedValue(planForm()),
        update: jest.fn().mockResolvedValue(planForm()),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue(planForm()),
        count: jest.fn().mockResolvedValue(0),
      },
      mfgProduct: { findUnique: jest.fn().mockResolvedValue(mfgProduct), update: jest.fn() },
      bomRevision: {
        findFirst: jest.fn().mockResolvedValue({ id: 10n, status: 'DRAFT' }),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      piece: {
        findMany: jest.fn().mockResolvedValue([{ id: 20n, name: 'Tay trai', code: 'TAY-TRAI' }]),
        create: jest.fn(),
        update: jest.fn(),
      },
      material: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 95n,
            code: 'NHOM-02',
            materialGroupId: STEEL_BAR_GROUP_ID,
            steelSubGroup: 'FINISHED_COMPONENT',
          },
        ]),
        update: jest.fn(),
      },
      materialGroup: {
        findUnique: jest.fn((a: { where: { systemKey?: string } }) =>
          Promise.resolve(
            a.where.systemKey === 'STEEL_BAR'
              ? { id: STEEL_BAR_GROUP_ID, name: 'STEEL_BAR', systemKey: 'STEEL_BAR' }
              : { id: 904n, name: a.where.systemKey, systemKey: a.where.systemKey },
          ),
        ),
        findMany: jest.fn().mockResolvedValue([]),
      },
      materialYieldRecipe: {
        findMany: jest.fn((a?: unknown) => Promise.resolve(matchRecipes(a as never))),
        findFirst: jest.fn((a?: unknown) => Promise.resolve(matchRecipes(a as never)[0] ?? null)),
        findUnique: jest.fn((a?: unknown) => Promise.resolve(matchRecipes(a as never)[0] ?? null)),
        count: jest.fn((a?: unknown) => Promise.resolve(matchRecipes(a as never).length)),
      },
      bomPiece: emptyModel(),
      pieceBom: emptyModel(),
      pieceMaterialItem: { ...emptyModel(), createMany: (createManyFn = jest.fn()) },
      pieceMaterialYield: emptyModel(),
      consumableBom: emptyModel(),
      bomAccessoryItem: emptyModel(),
      bomOption: emptyModel(),
      segmentSpec: { upsert: jest.fn() },
      planFormManhReview: { upsert: jest.fn(), deleteMany: jest.fn(), updateMany: jest.fn() },
      planFormDetailReview: { upsert: jest.fn(), deleteMany: jest.fn(), updateMany: jest.fn() },
      auditLog: { create: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma))),
      $executeRawUnsafe: jest.fn(),
      $queryRaw: jest.fn().mockResolvedValue([{ status: 'IN_PROGRESS' }]),
    };
    const cls = { isActive: jest.fn().mockReturnValue(false), get: jest.fn(), getId: jest.fn() };
    service = new SkusService(
      prisma as unknown as PrismaServiceType,
      {
        create: jest.fn(),
        activateInTransaction: jest.fn(),
        forkForAdminOverride: jest.fn().mockResolvedValue(11n),
        activateForAdminOverride: jest.fn(),
      } as unknown as BomRevisionsService,
      { deleteByUrl: jest.fn().mockResolvedValue(undefined) } as unknown as CloudinaryService,
      {
        emit: jest.fn().mockResolvedValue(undefined),
        resolve: jest.fn().mockResolvedValue(undefined),
      } as unknown as NotificationsService,
      cls as unknown as ClsService<AppClsStore>,
    );
  });

  const save = (includeInWeaving: boolean) =>
    service.updateManhQuota('5', {
      pieces: [
        {
          name: 'Tay trai',
          qtyPerUnit: 2,
          segments: [],
          materialLines: [
            { group: 'FINISHED_COMPONENT', materialId: '95', qtyPerPiece: 2, includeInWeaving },
          ],
        },
      ],
      enteredBy: 'NV Sat',
    });

  it('AC2: tick "đi kèm đan" cho vật tư ra đã theo tồn chung -> 400 nêu mã vật tư + mã SKU', async () => {
    recipes = [
      { id: 7n, outputMaterialId: 95n, sharedPoolSince: new Date('2026-12-07T01:00:00Z') },
    ];
    const err = await save(true).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(BadRequestException);
    const msg = (err as BadRequestException).message;
    expect(msg).toContain('NHOM-02');
    expect(msg).toContain('SKU-01');
    expect(msg).toContain('đã theo tồn chung');
    expect(msg).toContain('"đi kèm đan"');
    expect(createManyFn).not.toHaveBeenCalled();
  });

  it('AC2: vật tư ra đã bật tồn chung nhưng KHÔNG tick "đi kèm đan" -> vẫn lưu được', async () => {
    recipes = [
      { id: 7n, outputMaterialId: 95n, sharedPoolSince: new Date('2026-12-07T01:00:00Z') },
    ];
    await save(false);
    expect(createManyFn).toHaveBeenCalledWith({
      data: [expect.objectContaining({ materialId: 95n, includeInWeaving: false })],
    });
  });

  it('AC3: vật tư ra CHƯA bật tồn chung (chân nhôm) tick "đi kèm đan" -> lưu được như cũ', async () => {
    recipes = [{ id: 7n, outputMaterialId: 95n, sharedPoolSince: null }];
    await save(true);
    expect(createManyFn).toHaveBeenCalledWith({
      data: [expect.objectContaining({ materialId: 95n, includeInWeaving: true })],
    });
  });
});
