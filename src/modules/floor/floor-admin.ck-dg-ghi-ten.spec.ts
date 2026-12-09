import { BadRequestException } from '@nestjs/common';
import { MFG_FLOOR_WAREHOUSE_SCOPE } from '../../common/constants/role-permissions.constant';
import { WorkshopScopeService } from '../../common/workshop-scope/workshop-scope.service';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { ProductionBatchesService } from '../production-batches/production-batches.service';
import { SteelIssuesService } from '../steel-issues/steel-issues.service';
import { FloorAdminService } from './floor-admin.service';

const NEED_WH = 'Chọn kho thành phẩm cho công nhân chuyền kiểm / đóng gói';

/** CK / ĐG ghi tên (09/12/2026, K5): tài khoản công nhân tổ Chuyền kiểm / Đóng gói gắn kho thành phẩm. */
describe('FloorAdminService - công nhân chuyền kiểm / đóng gói gắn kho thành phẩm', () => {
  const OLD_ENV = process.env.CK_DG_QR_ENABLED;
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
    username: 'ck.a',
    firstName: 'An',
    lastName: 'Nguyễn',
    mfgRole: 'CHUYEN_KIEM',
    isActive: true,
    createdAt: new Date(),
    pinPending: false,
    pinClaimExpiresAt: null,
    pinSetAt: new Date(),
    lockedUntil: null,
    warehouseScope: 'kho-tp-1',
    ...o,
  });
  const goodWh = {
    code: 'kho-tp-1',
    name: 'Kho TP 1',
    kind: 'THANH_PHAM',
    isActive: true,
    deletedAt: null,
    isVirtual: false,
  };
  const dataOf = (m: jest.Mock) =>
    ((m.mock.calls as unknown[][])[0][0] as { data: Record<string, unknown> }).data;
  const base = { username: 'ck.a', firstName: 'An', lastName: 'Nguyễn', password: 'matkhau1' };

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
        findUnique: jest.fn().mockResolvedValue(goodWh),
        findMany: jest.fn().mockResolvedValue([{ code: 'kho-tp-1', name: 'Kho TP 1' }]),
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

  it.each(['CHUYEN_KIEM', 'DONG_GOI'] as const)(
    'tạo %s khi công tắc quét TẮT: lưu warehouseScope = mã kho, trả fgWarehouseCode / fgWarehouseName',
    async (stage) => {
      const w = await service.createWorker({ ...base, stage, fgWarehouseCode: 'kho-tp-1' });
      expect(dataOf(prisma.user.create).warehouseScope).toBe('kho-tp-1');
      expect(w.fgWarehouseCode).toBe('kho-tp-1');
      expect(w.fgWarehouseName).toBe('Kho TP 1');
    },
  );

  it('tạo CK / ĐG thiếu kho hoặc kho sai (không có, không phải THANH_PHAM, ảo, ngừng, đã xoá): 400 đúng câu', async () => {
    await expect(service.createWorker({ ...base, stage: 'CHUYEN_KIEM' })).rejects.toThrow(
      new BadRequestException(NEED_WH),
    );
    const bad = [
      null,
      { ...goodWh, kind: 'VAT_TU' },
      { ...goodWh, isVirtual: true },
      { ...goodWh, isActive: false },
      { ...goodWh, deletedAt: new Date() },
    ];
    for (const wh of bad) {
      prisma.warehouse.findUnique.mockResolvedValue(wh);
      await expect(
        service.createWorker({ ...base, stage: 'DONG_GOI', fgWarehouseCode: 'x' }),
      ).rejects.toThrow(new BadRequestException(NEED_WH));
    }
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('KCS chuyền kiểm vẫn bị chặn khi công tắc quét tắt', async () => {
    await expect(service.createWorker({ ...base, stage: 'KCS_CHUYEN_KIEM' })).rejects.toThrow(
      /chưa bật/,
    );
  });

  it('Phôi / Hàn / Sơn: giữ kho phoi-son-han, không trả kho thành phẩm', async () => {
    const w = await service.createWorker({
      ...base,
      stage: 'PHOI',
      workshopId: '1',
      fgWarehouseCode: 'kho-tp-1',
    });
    expect(dataOf(prisma.user.create).warehouseScope).toBe(MFG_FLOOR_WAREHOUSE_SCOPE);
    expect(prisma.warehouse.findUnique).not.toHaveBeenCalled();
    expect(w.fgWarehouseCode).toBeNull();
    expect(w.fgWarehouseName).toBeNull();
  });

  it('sửa: Phôi -> CK thiếu kho thì 400; có kho thì ghi scope', async () => {
    prisma.user.findFirst.mockResolvedValue({
      id: 'u1',
      workshopId: null,
      mfgRole: 'PHOI',
      warehouseScope: MFG_FLOOR_WAREHOUSE_SCOPE,
    });
    await expect(service.updateWorker('u1', { stage: 'CHUYEN_KIEM' })).rejects.toThrow(
      new BadRequestException(NEED_WH),
    );
    await service.updateWorker('u1', { stage: 'CHUYEN_KIEM', fgWarehouseCode: 'kho-tp-1' });
    expect(dataOf(tx.user.update).warehouseScope).toBe('kho-tp-1');
  });

  it('sửa: CK đã có kho, đổi tên không gửi kho thì giữ nguyên scope; đổi sang kho khác thì kiểm kho mới', async () => {
    prisma.user.findFirst.mockResolvedValue({
      id: 'u1',
      workshopId: null,
      mfgRole: 'CHUYEN_KIEM',
      warehouseScope: 'kho-tp-1',
    });
    await service.updateWorker('u1', { firstName: 'Bình' });
    expect(dataOf(tx.user.update).warehouseScope).toBeUndefined();
    expect(prisma.warehouse.findUnique).not.toHaveBeenCalled();
    tx.user.update.mockClear();
    prisma.warehouse.findUnique.mockResolvedValue({ ...goodWh, code: 'kho-tp-2' });
    await service.updateWorker('u1', { fgWarehouseCode: 'kho-tp-2' });
    expect(dataOf(tx.user.update).warehouseScope).toBe('kho-tp-2');
  });

  it('sửa: CK còn kho cũ phoi-son-han (dữ liệu cũ) mà không gửi kho thì 400', async () => {
    prisma.user.findFirst.mockResolvedValue({
      id: 'u1',
      workshopId: null,
      mfgRole: 'DONG_GOI',
      warehouseScope: MFG_FLOOR_WAREHOUSE_SCOPE,
    });
    await expect(service.updateWorker('u1', { firstName: 'Bình' })).rejects.toThrow(
      new BadRequestException(NEED_WH),
    );
  });

  it('sửa: CK / ĐG -> Hàn: scope về phoi-son-han, thu hồi phiên', async () => {
    prisma.user.findFirst.mockResolvedValue({
      id: 'u1',
      workshopId: null,
      mfgRole: 'CHUYEN_KIEM',
      warehouseScope: 'kho-tp-1',
    });
    const w = await service.updateWorker('u1', { stage: 'HAN' });
    expect(dataOf(tx.user.update).warehouseScope).toBe(MFG_FLOOR_WAREHOUSE_SCOPE);
    expect(tx.refreshToken.updateMany).toHaveBeenCalled();
    expect(w.fgWarehouseCode).toBeNull();
  });

  it('danh sách: công nhân CK / ĐG có tên kho; chỉ truy vấn kho khi có công nhân CK / ĐG', async () => {
    prisma.user.findMany.mockResolvedValue([row(), row({ id: 'u3', mfgRole: 'PHOI' })]);
    const list = await service.listWorkers();
    expect(list[0]).toMatchObject({ fgWarehouseCode: 'kho-tp-1', fgWarehouseName: 'Kho TP 1' });
    expect(list[1]).toMatchObject({ fgWarehouseCode: null, fgWarehouseName: null });
    prisma.warehouse.findMany.mockClear();
    prisma.user.findMany.mockResolvedValue([row({ mfgRole: 'PHOI' })]);
    await service.listWorkers();
    expect(prisma.warehouse.findMany).not.toHaveBeenCalled();
  });
});
