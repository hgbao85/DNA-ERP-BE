import { WorkshopScopeService } from '../../common/workshop-scope/workshop-scope.service';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { ProductionBatchesService } from '../production-batches/production-batches.service';
import { SteelIssuesService } from '../steel-issues/steel-issues.service';
import { FloorAdminService } from './floor-admin.service';

// M21: tạo / đổi công nhân sang tổ KCS chuyền kiểm được kể cả khi cờ CK_DG_QR_ENABLED tắt.
describe('FloorAdminService - tổ KCS chuyền kiểm khi cờ tắt (M21)', () => {
  const OLD_ENV = process.env.CK_DG_QR_ENABLED;
  const CHUA_BAT = /chưa bật/;
  let tx: { user: { update: jest.Mock }; refreshToken: { updateMany: jest.Mock } };
  let prisma: {
    role: { findUnique: jest.Mock };
    user: { findUnique: jest.Mock; findFirst: jest.Mock; findMany: jest.Mock; create: jest.Mock };
    warehouse: { findUnique: jest.Mock; findMany: jest.Mock };
    workshop: { findUnique: jest.Mock };
    $transaction: jest.Mock;
  };
  let service: FloorAdminService;

  const row = (o: Record<string, unknown> = {}) => ({
    id: 'u1',
    username: 'kcs.a',
    firstName: 'An',
    lastName: 'Nguyễn',
    mfgRole: 'KCS_CHUYEN_KIEM',
    isActive: true,
    createdAt: new Date(),
    pinPending: false,
    pinClaimExpiresAt: null,
    pinSetAt: new Date(),
    lockedUntil: null,
    warehouseScope: 'phoi-son-han',
    ...o,
  });
  const base = { username: 'kcs.a', firstName: 'An', lastName: 'Nguyễn', password: 'matkhau1' };

  beforeEach(() => {
    delete process.env.CK_DG_QR_ENABLED;
    tx = {
      user: { update: jest.fn((a: { data: object }) => Promise.resolve(row({ ...a.data }))) },
      refreshToken: { updateMany: jest.fn() },
    };
    prisma = {
      role: { findUnique: jest.fn().mockResolvedValue({ id: 'role-fw' }) },
      user: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn((a: { data: Record<string, unknown> }) =>
          Promise.resolve(row({ ...a.data, id: 'u2' })),
        ),
      },
      warehouse: {
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      workshop: { findUnique: jest.fn().mockResolvedValue({ id: 1n, isActive: true }) },
      $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
    };
    service = new FloorAdminService(
      prisma as unknown as PrismaServiceType,
      {} as SteelIssuesService,
      {} as ProductionBatchesService,
      new WorkshopScopeService(prisma as unknown as PrismaServiceType),
    );
  });

  afterAll(() => {
    if (OLD_ENV === undefined) delete process.env.CK_DG_QR_ENABLED;
    else process.env.CK_DG_QR_ENABLED = OLD_ENV;
  });

  it('M21: cờ TẮT, tạo công nhân tổ KCS_CHUYEN_KIEM không bị chặn câu "chưa bật"', async () => {
    await expect(
      service.createWorker({ ...base, stage: 'KCS_CHUYEN_KIEM' }),
    ).resolves.toBeDefined();
    expect(prisma.user.create).toHaveBeenCalled();
  });

  it('M21: cờ TẮT, đổi công nhân sang KCS_CHUYEN_KIEM không bị chặn câu "chưa bật"', async () => {
    prisma.user.findFirst.mockResolvedValue({
      id: 'u1',
      workshopId: null,
      mfgRole: 'PHOI',
      warehouseScope: 'phoi-son-han',
    });
    let err: unknown;
    try {
      await service.updateWorker('u1', { stage: 'KCS_CHUYEN_KIEM' });
    } catch (e) {
      err = e;
    }
    expect(String((err as Error | undefined)?.message ?? '')).not.toMatch(CHUA_BAT);
    expect(tx.user.update).toHaveBeenCalled();
  });
});
