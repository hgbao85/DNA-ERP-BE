import { HttpException } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { BUSINESS_ROLES } from '../../common/constants/roles.constant';
import type { PrismaServiceType } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { CreateMaterialYieldStepBatchDto } from './dto/create-material-yield-step-batch.dto';
import { CreateSharedPoolStepBatchDto } from './dto/shared-pool-step.dto';
import { MaterialYieldRecipeIssuesService } from './material-yield-recipe-issues.service';
import { MaterialYieldRecipeProductionService } from './material-yield-recipe-production.service';
import { MaterialYieldRecipesService } from './material-yield-recipes.service';
import { loadMaterialYieldNeed } from './material-yield-need.util';
import { loadSharedPoolDemand, sharedPoolWarehouseId } from './shared-pool-demand.util';

jest.mock('./shared-pool-demand.util', () => ({
  loadSharedPoolDemand: jest.fn(),
  sharedPoolWarehouseId: jest.fn(),
}));
jest.mock('./material-yield-need.util', () => ({
  loadMaterialYieldNeed: jest.fn(),
  materialYieldNeedKey: (pi: bigint, recipe: bigint, step: string) => `${pi}:${recipe}:${step}`,
}));
jest.mock('../../common/utils/floor-gate.util', () => ({
  assertPiHasActiveFloor: jest.fn().mockResolvedValue(undefined),
  assertPiHasActiveFloorLocked: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../common/utils/advisory-lock.util', () => ({
  lockBusinessKey: jest.fn().mockResolvedValue(undefined),
}));

/**
 * UB11 (QA, gói 2, 08/12/2026) - chân nhôm theo lệnh + chốt / pat tồn chung có NGƯỜI LÀM: AC26, AC27, AC28, K1 (người làm
 * khác người nhập), D5-ngoại lệ "tài khoản tổ Phôi cũ vẫn dùng được", câu 400 "Chọn công nhân đã làm".
 * Dữ liệu giả có trạng thái (xưởng + công nhân thật theo id) để kiểm kết quả ghi, không chỉ lời gọi.
 * Lệnh PI 5 thuộc xưởng Phú An (bật); PI 6 thuộc xưởng Phước An (tắt).
 */
type Row = Record<string, unknown>;
const WA = 1n;
const WB = 2n;
const CHOOSE = 'Chọn công nhân đã làm';

const role = (name: string) => [{ role: { name } }];
function user(id: string, over: Row = {}): Row {
  return {
    id,
    username: id,
    firstName: id,
    lastName: 'Nguyễn',
    isActive: true,
    deletedAt: null,
    mfgRole: null,
    workshopId: null,
    workshop: null,
    statsStages: [],
    roles: role(BUSINESS_ROLES.WAREHOUSE_STAFF),
    ...over,
  };
}
const worker = (id: string, stage: string, ws: bigint | null, over: Row = {}) =>
  user(id, {
    mfgRole: stage,
    workshopId: ws,
    workshop: ws === WA ? { name: 'Xưởng Phú An' } : null,
    roles: role(BUSINESS_ROLES.FLOOR_WORKER),
    ...over,
  });

const USERS: Row[] = [
  user('tk-gop', { statsStages: ['PHOI', 'HAN'] }),
  user('phoi-staff', {
    mfgRole: 'PHOI',
    workshopId: WA,
    workshop: { name: 'Xưởng Phú An' },
    roles: role(BUSINESS_ROLES.PHOI_STAFF),
  }),
  worker('A1', 'PHOI', WA),
  worker('A3', 'PHOI', WA, { isActive: false }),
  worker('H1', 'HAN', WA),
  worker('B1', 'PHOI', WB),
  worker('N1', 'PHOI', null),
  user('qlsx', { roles: role(BUSINESS_ROLES.PRODUCTION_MANAGER) }),
];

const recipe = {
  id: 9n,
  outputMaterialId: 139n,
  processSteps: ['CAT', 'DAP'],
  sharedPoolSince: null as Date | null,
  outputMaterial: { id: 139n, code: 'CHAN-NHOM', name: 'Chân nhôm', warehouseId: 50n },
};
const poolRecipe = { ...recipe, sharedPoolSince: new Date('2026-12-07T00:00:00Z') };

function build() {
  const workshops: Row[] = [
    { id: WA, name: 'Xưởng Phú An', isActive: true, statsEntryEnabled: true },
    { id: WB, name: 'Phước An', isActive: true, statsEntryEnabled: false },
  ];
  const piWorkshop = new Map<string, bigint>([
    ['5', WA],
    ['6', WB],
  ]);
  const tx = {
    materialYieldStepBatch: {
      create: jest.fn(({ data }: { data: Row }) =>
        Promise.resolve({ id: 1n, reportedAt: new Date(), ...data }),
      ),
    },
    $executeRaw: jest.fn().mockResolvedValue(undefined),
    $queryRaw: jest.fn().mockResolvedValue([{ floorStage: 'ACTIVE' }]),
  };
  const prisma = {
    user: {
      findUnique: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(USERS.find((u) => u.id === where.id) ?? null),
      ),
    },
    workshop: {
      findUnique: jest.fn(({ where }: { where: { id: bigint } }) =>
        Promise.resolve(workshops.find((w) => w.id === where.id) ?? null),
      ),
      findFirst: jest.fn().mockResolvedValue({ id: WA }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    warehouse: { findUnique: jest.fn().mockResolvedValue(null) },
    productionInvoiceItem: {
      findMany: jest.fn(({ where }: { where: { productionInvoiceId: { in: bigint[] } } }) =>
        Promise.resolve(
          where.productionInvoiceId.in.map((id) => ({
            productionInvoiceId: id,
            workshopId: piWorkshop.get(id.toString()) ?? WA,
          })),
        ),
      ),
      findFirst: jest.fn().mockResolvedValue({ workshopId: WA }),
    },
    materialYieldStepBatch: { findUnique: jest.fn().mockResolvedValue(null) },
    auditLog: { create: jest.fn().mockResolvedValue(undefined) },
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation((cb: (t: unknown) => unknown) => cb(tx));
  const recipes = { findOneRowOrThrow: jest.fn().mockResolvedValue(recipe) };
  const issues = { sumReceived: jest.fn().mockResolvedValue(20) };
  (loadMaterialYieldNeed as jest.Mock).mockResolvedValue(
    new Map([['5:9:CAT', { required: 10, counted: 10 }]]),
  );
  (sharedPoolWarehouseId as jest.Mock).mockResolvedValue(70n);
  (loadSharedPoolDemand as jest.Mock).mockResolvedValue([]);
  const service = new MaterialYieldRecipeProductionService(
    prisma as unknown as PrismaServiceType,
    { postEntry: jest.fn() } as unknown as StockLedgerService,
    recipes as unknown as MaterialYieldRecipesService,
    issues as unknown as MaterialYieldRecipeIssuesService,
    { emit: jest.fn() } as unknown as NotificationsService,
    {
      isActive: jest.fn().mockReturnValue(false),
      get: jest.fn(),
      getId: jest.fn(),
    } as unknown as ClsService<AppClsStore>,
  );
  return { service, tx, prisma, recipes, issues };
}

type Ctx = ReturnType<typeof build>;

const stepDto = (over: Row = {}) =>
  ({ recipeId: '9', step: 'CAT', qty: 5, ...over }) as unknown as CreateMaterialYieldStepBatchDto;
const poolDto = (over: Row = {}) =>
  ({ recipeId: '9', step: 'CAT', qty: 20, ...over }) as unknown as CreateSharedPoolStepBatchDto;

async function failure(p: Promise<unknown>): Promise<HttpException> {
  try {
    await p;
  } catch (e) {
    if (e instanceof HttpException) return e;
    throw e;
  }
  throw new Error('Lẽ ra phải ném lỗi');
}
const written = (c: Ctx): Row =>
  (c.tx.materialYieldStepBatch.create.mock.calls[0] as [{ data: Row }])[0].data;

describe('UB11 chân nhôm theo lệnh (AC26 / AC28)', () => {
  let c: Ctx;
  beforeEach(() => {
    c = build();
  });
  const record = (pi: string, user: string, over: Row = {}, mfg: string | null = null) =>
    c.service.recordStepBatch(pi, stepDto(over), user, mfg, 'key-1');

  it('AC26: xưởng Phôi của lệnh BẬT, thiếu workerId -> 400 "Chọn công nhân đã làm", không ghi', async () => {
    const e = await failure(record('5', 'tk-gop'));
    expect([e.getStatus(), e.message]).toEqual([400, CHOOSE]);
    expect(c.tx.materialYieldStepBatch.create).not.toHaveBeenCalled();
  });

  it.each([
    ['H1 (tổ Hàn)', 'H1', /không thuộc tổ Phôi/u],
    ['B1 (xưởng Phước An)', 'B1', /không thuộc tổ Phôi/u],
    ['N1 (chưa gắn xưởng)', 'N1', /không thuộc tổ Phôi/u],
    ['A3 (đã khoá)', 'A3', /đã bị khoá/u],
    ['id không tồn tại', 'khong-co', /./u],
    ['id QLSX (không phải công nhân)', 'qlsx', /./u],
  ])('AC26: %s -> 400, không ghi', async (_n, workerId, msg) => {
    const e = await failure(record('5', 'tk-gop', { workerId }));
    expect(e.getStatus()).toBe(400);
    expect(e.message).toMatch(msg);
    expect(c.tx.materialYieldStepBatch.create).not.toHaveBeenCalled();
  });

  it('AC26: công nhân Phôi đúng xưởng -> ghi người làm = công nhân, người báo = tài khoản nhập (TK gộp không mfgRole qua được)', async () => {
    await record('5', 'tk-gop', { workerId: 'A1' });
    expect(written(c)).toMatchObject({
      workerId: 'A1',
      reportedById: 'tk-gop',
      qty: 5,
      step: 'CAT',
    });
  });

  it('AC26: báo vượt số cần vẫn cho (cần 10, đã tính 10, báo 500) và ghi người làm', async () => {
    await record('5', 'tk-gop', { workerId: 'A1', qty: 500 });
    expect(written(c)).toMatchObject({ qty: 500, workerId: 'A1' });
  });

  it('AC26: nguyên liệu chưa nhận -> giữ câu cũ, không ghi', async () => {
    c.issues.sumReceived.mockResolvedValue(0);
    const e = await failure(record('5', 'tk-gop', { workerId: 'A1' }));
    expect(e.getStatus()).toBe(400);
    expect(e.message).toContain('chưa được xác nhận nhận nguyên liệu');
    expect(c.tx.materialYieldStepBatch.create).not.toHaveBeenCalled();
  });

  it('AC28 (hồi quy luật cũ): tài khoản tổ Phôi cũ ở xưởng bật vẫn dùng được - thiếu workerId 400, có thì ghi', async () => {
    expect((await failure(record('5', 'phoi-staff', {}, 'PHOI'))).message).toBe(CHOOSE);
    await record('5', 'phoi-staff', { workerId: 'A1' }, 'PHOI');
    expect(written(c)).toMatchObject({ workerId: 'A1', reportedById: 'phoi-staff' });
  });

  it('AC28: lệnh của xưởng TẮT, không workerId -> ghi được, người làm = người nhập (cả TK gộp lẫn tổ Phôi cũ)', async () => {
    await record('6', 'tk-gop');
    expect(written(c)).toMatchObject({ workerId: 'tk-gop', reportedById: 'tk-gop' });
    c.tx.materialYieldStepBatch.create.mockClear();
    await record('6', 'phoi-staff', {}, 'PHOI');
    expect(written(c)).toMatchObject({ workerId: 'phoi-staff', reportedById: 'phoi-staff' });
  });
});

describe('UB11 chốt / pat tồn chung của xưởng (AC27 / AC28)', () => {
  let c: Ctx;
  beforeEach(() => {
    c = build();
    c.recipes.findOneRowOrThrow.mockResolvedValue(poolRecipe);
  });
  const record = (user: string, over: Row = {}) =>
    c.service.recordSharedPoolStepBatch(poolDto(over), user, null, 'key-2');

  it('AC27 (hồi quy): tài khoản không xưởng không gửi workshopId -> câu cũ, không ghi', async () => {
    const e = await failure(record('tk-gop'));
    expect([e.getStatus(), e.message]).toEqual([400, 'Chọn xưởng để báo cắt tồn chung']);
    expect(c.tx.materialYieldStepBatch.create).not.toHaveBeenCalled();
  });

  it('AC27: workshopId = xưởng BẬT, thiếu workerId -> 400 "Chọn công nhân đã làm", không ghi', async () => {
    const e = await failure(record('tk-gop', { workshopId: '1' }));
    expect([e.getStatus(), e.message]).toEqual([400, CHOOSE]);
    expect(c.tx.materialYieldStepBatch.create).not.toHaveBeenCalled();
  });

  it('AC27: workerId sai tổ / sai xưởng / đã khoá -> 400, không ghi', async () => {
    for (const workerId of ['H1', 'B1', 'N1', 'A3', 'khong-co']) {
      expect(await failure(record('tk-gop', { workshopId: '1', workerId }))).toBeInstanceOf(
        HttpException,
      );
    }
    expect(c.tx.materialYieldStepBatch.create).not.toHaveBeenCalled();
  });

  it('AC27: xưởng bật + công nhân Phôi đúng xưởng -> ghi kho tồn chung, không PI, người làm = công nhân, người báo = TK nhập', async () => {
    await record('tk-gop', { workshopId: '1', workerId: 'A1' });
    expect(written(c)).toMatchObject({
      warehouseId: 70n,
      workerId: 'A1',
      reportedById: 'tk-gop',
      qty: 20,
    });
    expect(written(c).productionInvoiceId == null).toBe(true);
  });

  it('AC27: xưởng TẮT (Phước An) -> không bắt workerId, người làm = người nhập', async () => {
    await record('tk-gop', { workshopId: '2' });
    expect(written(c)).toMatchObject({ workerId: 'tk-gop', reportedById: 'tk-gop' });
  });

  it('AC27: tài khoản gắn xưởng bật (tổ Phôi cũ) cũng phải chọn công nhân; chọn rồi thì ghi', async () => {
    expect((await failure(record('phoi-staff'))).message).toBe(CHOOSE);
    await record('phoi-staff', { workerId: 'A1' });
    expect(written(c)).toMatchObject({ workerId: 'A1', reportedById: 'phoi-staff' });
  });
});
