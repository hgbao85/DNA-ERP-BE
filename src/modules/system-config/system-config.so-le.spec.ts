import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateSystemConfigDto } from './dto/update-system-config.dto';
import { SystemConfigService } from './system-config.service';

/**
 * Số lẻ hàng đếm (22/12) - P0-AC5: Admin lưu danh sách đơn vị đếm, getPlanningParams trả lại.
 * Hàm tạo SystemConfigService có thể thêm tham số (CountableUnitsService) nên dựng qua kiểu rộng.
 */
describe('SystemConfigService - đơn vị đếm (P0-AC5)', () => {
  let prisma: {
    systemConfig: { findUnique: jest.Mock; update: jest.Mock };
    mfgProduct: { findMany: jest.Mock; update: jest.Mock };
    workshop: { findMany: jest.Mock };
    $transaction: jest.Mock;
    user: { findUnique: jest.Mock };
  };
  let countable: { invalidate: jest.Mock; list: jest.Mock };
  let service: SystemConfigService;

  const mockDecimal = (n: number) => ({ toNumber: () => n });
  const seeded = {
    id: 1,
    companyName: 'DNA Steel',
    companyAddress: null,
    companyPhone: null,
    companyEmail: null,
    taxCode: null,
    defaultCurrency: 'VND',
    solverStockLengths: [6000],
    solverTrimStartMm: 10,
    solverBladeWidthMm: mockDecimal(3),
    solverMaxWastePercentage: mockDecimal(5),
    solverMaxSurplus: 2,
    solverMinLengthMm: 100,
    solverMaxLengthMm: 6000,
    solverLengthStepMm: 10,
    solverTimeLimitSeconds: 30,
    solverAllowCustomLength: true,
    solverMachine: 'laser',
    solverMctdBladeWidthMm: mockDecimal(2.5),
    solverMctdTrimStartMm: 0,
    solverBundleFactors: [14],
    solverMaxManualCuts: 5,
    solverMaxSizesPerPattern: 5,
    solverLaserMinTailMm: 100,
    solverMaxSizesPerBarByWorkshop: {},
    solverMachineByWorkshop: {},
    solverBundleFactorsBySpec: {},
    solverMergeWindowDays: 3,
    solverMergeMaxSkus: 5,
    purchaseOverReceiptTolerancePercent: mockDecimal(0),
    containerVolumeM3: mockDecimal(68),
    capacityContPerDay: mockDecimal(1.3),
    daysPerContPhuocAn: 4,
    materialEarliestArrivalDays: 4,
    finishedMaterialEarliestArrivalDays: 6,
    floorPublicUrl: null,
    floorAllowedIps: [],
    lsxPrefixes: [],
    countableUnits: ['Cái', 'Con'],
    updatedAt: new Date('2026-01-01'),
  };

  beforeEach(() => {
    prisma = {
      systemConfig: { findUnique: jest.fn(), update: jest.fn() },
      mfgProduct: { findMany: jest.fn().mockResolvedValue([]), update: jest.fn() },
      workshop: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma))),
      user: { findUnique: jest.fn().mockResolvedValue({ firstName: 'A', lastName: 'B' }) },
    };
    countable = { invalidate: jest.fn(), list: jest.fn() };
    const network = {
      invalidate: jest.fn(),
      isEnforced: jest.fn().mockResolvedValue(false),
      isAllowed: jest.fn().mockResolvedValue(true),
    };
    const notifications = { emit: jest.fn().mockResolvedValue(undefined) };
    const Ctor = SystemConfigService as unknown as new (...a: unknown[]) => SystemConfigService;
    service = new Ctor(prisma, notifications, network, countable);
  });

  it('P0-AC5: lưu ["Cái","cái ","Gói"," "] thì ghi ["Cái","Gói"] và báo cache đơn vị đếm làm mới', async () => {
    prisma.systemConfig.findUnique.mockResolvedValue(seeded);
    prisma.systemConfig.update.mockResolvedValue({ ...seeded, countableUnits: ['Cái', 'Gói'] });

    const r = await service.update({
      companyName: 'DNA Steel',
      countableUnits: ['Cái', 'cái ', 'Gói', ' '],
    });

    const calls = prisma.systemConfig.update.mock.calls as { data: Record<string, unknown> }[][];
    expect(calls[0][0].data.countableUnits).toEqual(['Cái', 'Gói']);
    expect(countable.invalidate).toHaveBeenCalledTimes(1);
    expect((r as unknown as { countableUnits: string[] }).countableUnits).toEqual(['Cái', 'Gói']);
  });

  it('P0-AC5: không gửi countableUnits thì KHÔNG đụng cột này và không xoá cache', async () => {
    prisma.systemConfig.findUnique.mockResolvedValue(seeded);
    prisma.systemConfig.update.mockResolvedValue(seeded);

    await service.update({ companyName: 'DNA Steel' });

    const calls = prisma.systemConfig.update.mock.calls as { data: Record<string, unknown> }[][];
    expect(calls[0][0].data).not.toHaveProperty('countableUnits');
    expect(countable.invalidate).not.toHaveBeenCalled();
  });

  it('P0-AC5: getPlanningParams trả đúng danh sách đã lưu (mọi người đăng nhập đọc được)', async () => {
    prisma.systemConfig.findUnique.mockResolvedValue({ ...seeded, countableUnits: ['Cái', 'Gói'] });
    await expect(service.getPlanningParams()).resolves.toMatchObject({
      countableUnits: ['Cái', 'Gói'],
    });
  });

  describe('DTO cập nhật cấu hình: giới hạn danh sách đơn vị đếm (tiếng Việt)', () => {
    const check = async (countableUnits: unknown) => {
      const dto = plainToInstance(UpdateSystemConfigDto, { companyName: 'DNA', countableUnits });
      const errors = await validate(dto);
      return errors.filter((e) => e.property === 'countableUnits');
    };

    it('danh sách hợp lệ (60 mục, mỗi mục 20 ký tự) qua', async () => {
      const sixty = Array.from({ length: 60 }, (_, i) => `D${i}`);
      expect(await check(sixty)).toHaveLength(0);
      expect(await check(['x'.repeat(20)])).toHaveLength(0);
    });

    it('61 mục bị từ chối kèm câu tiếng Việt nhắc "tối đa 60"', async () => {
      const errs = await check(Array.from({ length: 61 }, (_, i) => `D${i}`));
      expect(errs).toHaveLength(1);
      expect(JSON.stringify(errs[0].constraints)).toMatch(/60/);
    });

    it('mục dài 21 ký tự bị từ chối kèm câu tiếng Việt nhắc "20 ký tự"', async () => {
      const errs = await check(['x'.repeat(21)]);
      expect(errs).toHaveLength(1);
      expect(JSON.stringify(errs[0].constraints)).toMatch(/20 ký tự/);
    });

    it('không phải mảng bị từ chối', async () => {
      expect(await check('Cái')).toHaveLength(1);
    });
  });
});
