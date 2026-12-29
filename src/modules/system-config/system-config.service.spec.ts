import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import { NetworkAccessService } from '../../common/network/network-access.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SystemConfigService } from './system-config.service';

describe('SystemConfigService', () => {
  let service: SystemConfigService;
  let prisma: {
    systemConfig: { findUnique: jest.Mock; update: jest.Mock };
    mfgProduct: { findMany: jest.Mock; update: jest.Mock };
    workshop: { findMany: jest.Mock };
    $transaction: jest.Mock;
    user: { findUnique: jest.Mock };
  };
  let notifications: { emit: jest.Mock };
  let network: {
    invalidate: jest.Mock;
    isEnforced: jest.Mock;
    isAllowed: jest.Mock;
  };

  /** Mô phỏng `Prisma.Decimal` tối thiểu - đủ cho `.toNumber()` mà findOne()/update() gọi. */
  const mockDecimal = (n: number) => ({ toNumber: () => n });

  const seededConfig = {
    id: 1,
    companyName: 'DNA Steel',
    companyAddress: null,
    companyPhone: null,
    companyEmail: null,
    taxCode: null,
    defaultCurrency: 'VND',
    solverStockLengths: [6000, 5800],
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
    solverBundleFactors: [14, 16, 18, 20],
    solverMaxManualCuts: 5,
    solverMaxSizesPerPattern: 5,
    solverLaserMinTailMm: 100,
    solverMaxSizesPerBarByWorkshop: { PHUOC_AN: 2 },
    solverMachineByWorkshop: { PHUOC_AN: 'tu_dong' },
    cutPlanSourceByWorkshop: {},
    solverBundleFactorsBySpec: { V10: [60, 64], 'H10-20': [20] },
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
      workshop: {
        findMany: jest.fn().mockResolvedValue([{ code: 'PHUOC_AN' }, { code: 'PHU_AN' }]),
      },
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma))),
      user: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ firstName: 'A', lastName: 'KHSX', username: 'khsx' }),
      },
    };
    notifications = { emit: jest.fn().mockResolvedValue(undefined) };
    network = {
      invalidate: jest.fn(),
      isEnforced: jest.fn().mockResolvedValue(false),
      isAllowed: jest.fn().mockResolvedValue(true),
    };
    service = new SystemConfigService(
      prisma as unknown as PrismaServiceType,
      notifications as unknown as NotificationsService,
      network as unknown as NetworkAccessService,
      { invalidate: jest.fn(), list: jest.fn() } as unknown as CountableUnitsService,
    );
  });

  describe('findOne', () => {
    it('throws 404 when the singleton row has never been seeded', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(null);

      await expect(service.findOne()).rejects.toThrow(NotFoundException);
    });

    it('always reads the pinned singleton id, regardless of caller input', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);

      await service.findOne();

      expect(prisma.systemConfig.findUnique).toHaveBeenCalledWith({ where: { id: 1 } });
    });

    it('casts the JSON solverStockLengths column back into a number array', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);

      const result = await service.findOne();

      expect(result.solverStockLengths).toEqual([6000, 5800]);
    });

    it('passes solverAllowCustomLength through untouched (mặc định công ty cho đặt cây ngoài chuẩn)', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);

      const result = await service.findOne();

      expect(result.solverAllowCustomLength).toBe(true);
    });

    it('máy cắt (2026-10-23): Decimal lưỡi MCTĐ -> number, JSON hệ số bó -> mảng số, còn lại giữ nguyên', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);

      const result = await service.findOne();

      expect(result.solverMachine).toBe('laser');
      expect(result.solverMctdBladeWidthMm).toBe(2.5);
      expect(result.solverMctdTrimStartMm).toBe(0);
      expect(result.solverBundleFactors).toEqual([14, 16, 18, 20]);
      expect(result.solverMaxManualCuts).toBe(5);
      expect(result.solverMaxSizesPerPattern).toBe(5);
    });
  });

  describe('update', () => {
    it('throws 404 and never writes when the singleton has not been seeded yet (no upsert)', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(null);

      await expect(service.update({ companyName: 'DNA Steel' } as any)).rejects.toThrow(
        NotFoundException,
      );
      expect(prisma.systemConfig.update).not.toHaveBeenCalled();
    });

    it('always targets the pinned singleton id, ignoring any id the caller might smuggle in', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue({ ...seededConfig, companyName: 'DNA Steel 2' });

      await service.update({ id: 999, companyName: 'DNA Steel 2' } as any);

      expect(prisma.systemConfig.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 1 } }),
      );
    });

    // 2026-10-13: địa chỉ ERP in lên tem QR máy xưởng - Admin đặt ở đây, QLSX chỉ đọc (FloorAdminService.getSettings).
    it('floorPublicUrl: chuẩn hoá về scheme://host (dán cả /login cũng được) trước khi lưu', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue({
        ...seededConfig,
        floorPublicUrl: 'https://erpdna.vercel.app',
      });

      const r = await service.update({
        companyName: 'DNA Steel',
        floorPublicUrl: ' https://erpdna.vercel.app/login ',
      });

      expect(prisma.systemConfig.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ floorPublicUrl: 'https://erpdna.vercel.app' }) as unknown,
        }),
      );
      expect(r.floorPublicUrl).toBe('https://erpdna.vercel.app');
    });

    it('floorPublicUrl rỗng -> lưu null (xoá cài đặt); không gửi field -> KHÔNG đụng tới cột này', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue(seededConfig);

      await service.update({ companyName: 'DNA Steel', floorPublicUrl: '' });
      await service.update({ companyName: 'DNA Steel' });

      const calls = prisma.systemConfig.update.mock.calls as { data: Record<string, unknown> }[][];
      expect(calls[0][0].data.floorPublicUrl).toBeNull();
      expect('floorPublicUrl' in calls[1][0].data).toBe(false);
    });

    it('floorPublicUrl không hợp lệ (ftp://, nhúng mật khẩu) -> 400 và không ghi gì', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);

      await expect(
        service.update({ companyName: 'DNA Steel', floorPublicUrl: 'ftp://erp.congty.vn' }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.systemConfig.update).not.toHaveBeenCalled();
    });

    // 2026-10-13: mạng công ty được phép đăng nhập (công nhân) - Admin quản lý ở Cấu hình hệ thống.
    it('floorAllowedIps: chuẩn hoá + bỏ trùng trước khi lưu, rồi xoá bộ nhớ đệm để có hiệu lực ngay', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue({
        ...seededConfig,
        floorAllowedIps: ['203.0.113.5', '198.51.100.0/24'],
      });

      const r = await service.update({
        companyName: 'DNA Steel',
        floorAllowedIps: [' 203.0.113.5 ', '203.0.113.5', '198.51.100.0/24'],
      });

      const calls = prisma.systemConfig.update.mock.calls as { data: Record<string, unknown> }[][];
      expect(calls[0][0].data.floorAllowedIps).toEqual(['203.0.113.5', '198.51.100.0/24']);
      expect(network.invalidate).toHaveBeenCalledTimes(1);
      expect(r.floorAllowedIps).toEqual(['203.0.113.5', '198.51.100.0/24']);
    });

    it('floorAllowedIps rỗng = tắt giới hạn (lưu mảng rỗng); không gửi field = KHÔNG đụng và không xoá cache', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue(seededConfig);

      await service.update({ companyName: 'DNA Steel', floorAllowedIps: [] });
      await service.update({ companyName: 'DNA Steel' });

      const calls = prisma.systemConfig.update.mock.calls as { data: Record<string, unknown> }[][];
      expect(calls[0][0].data.floorAllowedIps).toEqual([]);
      expect('floorAllowedIps' in calls[1][0].data).toBe(false);
      expect(network.invalidate).toHaveBeenCalledTimes(1);
    });

    it('floorAllowedIps có dòng sai / dải quá rộng -> 400, không ghi gì, không xoá cache', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);

      await expect(
        service.update({ companyName: 'DNA Steel', floorAllowedIps: ['203.0.113.5', 'rác'] }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.update({ companyName: 'DNA Steel', floorAllowedIps: ['0.0.0.0/0'] }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.systemConfig.update).not.toHaveBeenCalled();
      expect(network.invalidate).not.toHaveBeenCalled();
    });

    it('getNetworkInfo: trả IP BE thấy, cờ IP nội bộ (chưa khai TRUST_PROXY_HOPS), trạng thái giới hạn', async () => {
      network.isEnforced.mockResolvedValue(true);
      network.isAllowed.mockResolvedValue(false);

      expect(await service.getNetworkInfo('10.0.0.5')).toEqual({
        ip: '10.0.0.5',
        isPrivate: true,
        enforced: true,
        allowed: false,
      });
      expect(await service.getNetworkInfo('203.0.113.5')).toEqual(
        expect.objectContaining({ isPrivate: false }),
      );
      expect((await service.getNetworkInfo(undefined)).ip).toBeNull();
    });

    it('lưu được solverAllowCustomLength = false (cấm đặt cây ngoài chuẩn cho toàn hệ thống)', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue({
        ...seededConfig,
        solverAllowCustomLength: false,
      });

      const result = await service.update({
        companyName: 'DNA Steel',
        solverAllowCustomLength: false,
      });

      expect(prisma.systemConfig.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ solverAllowCustomLength: false }) as unknown,
        }),
      );
      expect(result.solverAllowCustomLength).toBe(false);
    });

    it('lưu cấu hình máy cắt (đổi mặc định sang MC Tự động + tham số bó) và trả lại đã ép kiểu', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue({
        ...seededConfig,
        solverMachine: 'tu_dong',
        solverMctdBladeWidthMm: mockDecimal(3),
        solverMctdTrimStartMm: 5,
        solverBundleFactors: [10, 12],
        solverMaxManualCuts: 8,
        solverMaxSizesPerPattern: 4,
      });

      const result = await service.update({
        companyName: 'DNA Steel',
        solverMachine: 'tu_dong',
        solverMctdBladeWidthMm: 3,
        solverMctdTrimStartMm: 5,
        solverBundleFactors: [10, 12],
        solverMaxManualCuts: 8,
        solverMaxSizesPerPattern: 4,
      });

      expect(prisma.systemConfig.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            solverMachine: 'tu_dong',
            solverBundleFactors: [10, 12],
          }) as unknown,
        }),
      );
      expect(result.solverMachine).toBe('tu_dong');
      expect(result.solverMctdBladeWidthMm).toBe(3);
      expect(result.solverBundleFactors).toEqual([10, 12]);
      expect(result.solverMaxSizesPerPattern).toBe(4);
    });

    it('findOne + getCuttingDefaults trả solverLaserMinTailMm; update ghi giá trị mới (0 = tắt)', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      expect((await service.findOne()).solverLaserMinTailMm).toBe(100);
      expect((await service.getCuttingDefaults()).solverLaserMinTailMm).toBe(100);
      prisma.systemConfig.update.mockResolvedValue({ ...seededConfig, solverLaserMinTailMm: 0 });
      const result = await service.update({ companyName: 'DNA Steel', solverLaserMinTailMm: 0 });
      expect(prisma.systemConfig.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ solverLaserMinTailMm: 0 }) as unknown,
        }),
      );
      expect(result.solverLaserMinTailMm).toBe(0);
    });
  });
  describe('máy bắt buộc theo xưởng + số cây/bó theo quy cách (13/11/2026)', () => {
    it('findOne + getCuttingDefaults trả 2 trường mới; sai dạng -> {}', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      const one = await service.findOne();
      expect(one.solverMachineByWorkshop).toEqual({ PHUOC_AN: 'tu_dong' });
      expect(one.solverBundleFactorsBySpec).toEqual({ V10: [60, 64], 'H10-20': [20] });
      const defaults = await service.getCuttingDefaults();
      expect(defaults.solverMachineByWorkshop).toEqual({ PHUOC_AN: 'tu_dong' });
      expect(defaults.solverBundleFactorsBySpec).toEqual({ V10: [60, 64], 'H10-20': [20] });
      prisma.systemConfig.findUnique.mockResolvedValue({
        ...seededConfig,
        solverMachineByWorkshop: ['tu_dong'],
        solverBundleFactorsBySpec: 'x',
      });
      const bad = await service.findOne();
      expect(bad.solverMachineByWorkshop).toEqual({});
      expect(bad.solverBundleFactorsBySpec).toEqual({});
    });

    it('update lưu khoá máy (mã xưởng có thật) và bảng bó với khoá đã chuẩn hoá viết hoa', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue({
        ...seededConfig,
        solverMachineByWorkshop: { PHU_AN: 'laser' },
        solverBundleFactorsBySpec: { FI19: [30, 36] },
      });
      const r = await service.update({
        companyName: 'DNA Steel',
        solverMachineByWorkshop: { PHU_AN: 'laser' },
        solverBundleFactorsBySpec: { ' fi19 ': [30, 36] },
      });
      expect(prisma.systemConfig.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            solverMachineByWorkshop: { PHU_AN: 'laser' },
            solverBundleFactorsBySpec: { FI19: [30, 36] },
          }) as unknown,
        }),
      );
      expect(r.solverMachineByWorkshop).toEqual({ PHU_AN: 'laser' });
      expect(r.solverBundleFactorsBySpec).toEqual({ FI19: [30, 36] });
    });

    it('{} hợp lệ cho cả hai (không tra xưởng)', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.workshop.findMany.mockClear();
      prisma.systemConfig.update.mockResolvedValue({
        ...seededConfig,
        solverMachineByWorkshop: {},
        solverBundleFactorsBySpec: {},
      });
      const r = await service.update({
        companyName: 'DNA Steel',
        solverMachineByWorkshop: {},
        solverBundleFactorsBySpec: {},
      });
      expect(r.solverMachineByWorkshop).toEqual({});
      expect(r.solverBundleFactorsBySpec).toEqual({});
      expect(prisma.workshop.findMany).not.toHaveBeenCalled();
    });

    it('khoá máy theo mã xưởng không có -> 400 tiếng Việt, không ghi gì', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      await expect(
        service.update({
          companyName: 'DNA Steel',
          solverMachineByWorkshop: { PHUOC_AN: 'tu_dong', XUONG_MA: 'laser' },
        }),
      ).rejects.toThrow('Không có xưởng với mã: XUONG_MA');
      expect(prisma.systemConfig.update).not.toHaveBeenCalled();
    });

    it('khoá bảng bó sai dạng -> 400 nói rõ khoá nào sai', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      await expect(
        service.update({
          companyName: 'DNA Steel',
          solverBundleFactorsBySpec: { VUONG20: [10] },
        }),
      ).rejects.toThrow('Mã quy cách "VUONG20" không hợp lệ');
      expect(prisma.systemConfig.update).not.toHaveBeenCalled();
    });
  });
  describe('bảng cắt lấy từ đâu theo xưởng (29/12/2026)', () => {
    it('findOne trả theo mã xưởng, bỏ giá trị lạ; sai dạng -> {}', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue({
        ...seededConfig,
        cutPlanSourceByWorkshop: { PHU_AN: 'IMPORT', PHUOC_AN: 'SOLVER', PHU_TAI: 'TOOL' },
      });
      expect((await service.findOne()).cutPlanSourceByWorkshop).toEqual({
        PHU_AN: 'IMPORT',
        PHUOC_AN: 'SOLVER',
      });
      prisma.systemConfig.findUnique.mockResolvedValue({
        ...seededConfig,
        cutPlanSourceByWorkshop: ['IMPORT'],
      });
      expect((await service.findOne()).cutPlanSourceByWorkshop).toEqual({});
    });

    it('update lưu theo mã xưởng có thật và trả lại', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue({
        ...seededConfig,
        cutPlanSourceByWorkshop: { PHU_AN: 'IMPORT' },
      });
      const r = await service.update({
        companyName: 'DNA Steel',
        cutPlanSourceByWorkshop: { PHU_AN: 'IMPORT' },
      });
      expect(prisma.systemConfig.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { companyName: 'DNA Steel', cutPlanSourceByWorkshop: { PHU_AN: 'IMPORT' } },
      });
      expect(r.cutPlanSourceByWorkshop).toEqual({ PHU_AN: 'IMPORT' });
    });

    it('{} hợp lệ = mọi xưởng ERP tự tính (không tra xưởng)', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue({
        ...seededConfig,
        cutPlanSourceByWorkshop: {},
      });
      const r = await service.update({ companyName: 'DNA Steel', cutPlanSourceByWorkshop: {} });
      expect(r.cutPlanSourceByWorkshop).toEqual({});
      expect(prisma.workshop.findMany).not.toHaveBeenCalled();
    });

    it('mã xưởng không có -> 400 tiếng Việt, không ghi gì', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      await expect(
        service.update({
          companyName: 'DNA Steel',
          cutPlanSourceByWorkshop: { PHU_AN: 'IMPORT', XUONG_MA: 'IMPORT' },
        }),
      ).rejects.toThrow(
        new BadRequestException(
          'Không có xưởng với mã: XUONG_MA (nơi lấy bảng cắt phải khai theo mã xưởng đang có)',
        ),
      );
      expect(prisma.systemConfig.update).not.toHaveBeenCalled();
    });
  });
  describe('luật số cỡ đoạn/cây theo xưởng + dải chiều dài (13/11/2026)', () => {
    it('findOne + getCuttingDefaults trả solverMaxSizesPerBarByWorkshop (Json -> Record); sai dạng -> {}', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      expect((await service.findOne()).solverMaxSizesPerBarByWorkshop).toEqual({ PHUOC_AN: 2 });
      expect((await service.getCuttingDefaults()).solverMaxSizesPerBarByWorkshop).toEqual({
        PHUOC_AN: 2,
      });
      prisma.systemConfig.findUnique.mockResolvedValue({
        ...seededConfig,
        solverMaxSizesPerBarByWorkshop: [1, 2],
      });
      expect((await service.findOne()).solverMaxSizesPerBarByWorkshop).toEqual({});
    });

    it('update lưu luật xưởng (mã xưởng có thật) và trả lại; {} được phép (bỏ hết luật, không tra xưởng)', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue({
        ...seededConfig,
        solverMaxSizesPerBarByWorkshop: { PHUOC_AN: 3, PHU_AN: 4 },
      });
      const r = await service.update({
        companyName: 'DNA Steel',
        solverMaxSizesPerBarByWorkshop: { PHUOC_AN: 3, PHU_AN: 4 },
      });
      expect(prisma.systemConfig.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            solverMaxSizesPerBarByWorkshop: { PHUOC_AN: 3, PHU_AN: 4 },
          }) as unknown,
        }),
      );
      expect(r.solverMaxSizesPerBarByWorkshop).toEqual({ PHUOC_AN: 3, PHU_AN: 4 });

      prisma.workshop.findMany.mockClear();
      prisma.systemConfig.update.mockResolvedValue({
        ...seededConfig,
        solverMaxSizesPerBarByWorkshop: {},
      });
      const empty = await service.update({
        companyName: 'DNA Steel',
        solverMaxSizesPerBarByWorkshop: {},
      });
      expect(empty.solverMaxSizesPerBarByWorkshop).toEqual({});
      expect(prisma.workshop.findMany).not.toHaveBeenCalled();
    });

    it('mã xưởng không có trong bảng xưởng -> 400 tiếng Việt, không ghi gì', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      await expect(
        service.update({
          companyName: 'DNA Steel',
          solverMaxSizesPerBarByWorkshop: { PHUOC_AN: 2, XUONG_MA: 2 },
        }),
      ).rejects.toThrow('Không có xưởng với mã: XUONG_MA');
      expect(prisma.systemConfig.update).not.toHaveBeenCalled();
    });

    it('solverMinLengthMm > solverMaxLengthMm -> 400 (cả khi chỉ gửi 1 trong 2 so với giá trị đang lưu)', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig); // 100..6000
      await expect(
        service.update({
          companyName: 'DNA Steel',
          solverMinLengthMm: 7000,
          solverMaxLengthMm: 6500,
        }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.update({ companyName: 'DNA Steel', solverMinLengthMm: 6500 }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.systemConfig.update).not.toHaveBeenCalled();

      prisma.systemConfig.update.mockResolvedValue(seededConfig);
      await service.update({
        companyName: 'DNA Steel',
        solverMinLengthMm: 4000,
        solverMaxLengthMm: 6500,
      });
      expect(prisma.systemConfig.update).toHaveBeenCalledTimes(1);
    });
  });

  // ─── KHSX tự đổi ngưỡng hao hụt mặc định (2026-09-30) ──────────────────────────────────────
  describe('Phần A – Đợt 1 (YC9): thể tích cont', () => {
    const product = (id: bigint, over: Record<string, unknown> = {}) => ({
      id,
      boxLengthCm: mockDecimal(85),
      boxWidthCm: mockDecimal(80),
      boxHeightCm: mockDecimal(100),
      boxesPerSet: 1,
      loadContManual: null,
      ...over,
    });

    it('đổi thể tích cont -> tính lại load cont mọi MfgProduct có thùng/nhập tay, CÙNG transaction', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue({
        ...seededConfig,
        containerVolumeM3: mockDecimal(34),
      });
      prisma.mfgProduct.findMany.mockResolvedValue([
        product(1n),
        product(2n, { boxesPerSet: 2 }),
        product(3n, { boxLengthCm: null, boxWidthCm: null, boxHeightCm: null, loadContManual: 9 }),
      ]);

      const result = await service.update({ containerVolumeM3: 34 } as any);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(result.containerVolumeM3).toBe(34);
      const calls = prisma.mfgProduct.update.mock.calls as [
        { where: { id: bigint }; data: Record<string, unknown> },
      ][];
      expect(calls).toHaveLength(3);
      expect(calls[0][0]).toEqual({
        where: { id: 1n },
        data: { boxVolumeM3: 0.68, loadContFormula: 50, loadCont: 50 },
      });
      expect(calls[1][0].data).toEqual({ boxVolumeM3: 0.68, loadContFormula: 25, loadCont: 25 });
      // Chỉ có số nhập tay: công thức null, load cont = số nhập tay.
      expect(calls[2][0].data).toEqual({ boxVolumeM3: null, loadContFormula: null, loadCont: 9 });
    });

    it('chỉ chọn MfgProduct có ít nhất 1 cột thùng hoặc loadContManual', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue({
        ...seededConfig,
        containerVolumeM3: mockDecimal(34),
      });
      await service.update({ containerVolumeM3: 34 } as any);
      expect(prisma.mfgProduct.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            OR: [
              { boxLengthCm: { not: null } },
              { boxWidthCm: { not: null } },
              { boxHeightCm: { not: null } },
              { loadContManual: { not: null } },
            ],
          },
        }),
      );
    });

    it('KHÔNG tính lại khi thể tích cont không đổi (hoặc không gửi)', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue(seededConfig);

      await service.update({ containerVolumeM3: 68 } as any);
      await service.update({ companyName: 'DNA Steel 2' });

      expect(prisma.mfgProduct.findMany).not.toHaveBeenCalled();
      expect(prisma.mfgProduct.update).not.toHaveBeenCalled();
    });

    it('Phần A – Đợt 3: update + findOne trả capacityContPerDay dạng number, ghi 2 trường năng lực, KHÔNG tính lại load cont', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue({
        ...seededConfig,
        capacityContPerDay: mockDecimal(1.5),
        daysPerContPhuocAn: 5,
      });

      const result = await service.update({
        capacityContPerDay: 1.5,
        daysPerContPhuocAn: 5,
      } as any);

      expect(result.capacityContPerDay).toBe(1.5);
      expect(result.daysPerContPhuocAn).toBe(5);
      expect(prisma.systemConfig.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { capacityContPerDay: 1.5, daysPerContPhuocAn: 5 } }),
      );
      expect(prisma.mfgProduct.findMany).not.toHaveBeenCalled();
      await expect(service.findOne()).resolves.toMatchObject({
        capacityContPerDay: 1.3,
        daysPerContPhuocAn: 4,
      });
    });

    it('Phần A – Đợt 4: update + findOne trả materialEarliestArrivalDays', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue({
        ...seededConfig,
        materialEarliestArrivalDays: 0,
      });

      const result = await service.update({ materialEarliestArrivalDays: 0 } as any);

      expect(result.materialEarliestArrivalDays).toBe(0);
      expect(prisma.systemConfig.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { materialEarliestArrivalDays: 0 } }),
      );
      await expect(service.findOne()).resolves.toMatchObject({ materialEarliestArrivalDays: 4 });
    });

    it('getPlanningParams trả thể tích cont dạng number; 404 khi chưa seed', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      await expect(service.getPlanningParams()).resolves.toMatchObject({
        containerVolumeM3: 68,
        lsxPrefixes: [],
        // Phần A – Đợt 3: năng lực cont/ngày + số ngày/cont Phước An
        capacityContPerDay: 1.3,
        daysPerContPhuocAn: 4,
        // Phần A – Đợt 4 (YC6)
        materialEarliestArrivalDays: 4,
        finishedMaterialEarliestArrivalDays: 6,
      });
      expect(prisma.systemConfig.findUnique).toHaveBeenCalledWith({ where: { id: 1 } });
      // Phần A – Đợt 2: tiền tố số LSX cho ô chọn tiền tố (mọi người đăng nhập đọc được).
      prisma.systemConfig.findUnique.mockResolvedValue({
        ...seededConfig,
        lsxPrefixes: ['MY', 'GP'],
      });
      await expect(service.getPlanningParams()).resolves.toMatchObject({
        lsxPrefixes: ['MY', 'GP'],
      });

      prisma.systemConfig.findUnique.mockResolvedValue(null);
      await expect(service.getPlanningParams()).rejects.toThrow(NotFoundException);
    });
  });

  describe('cutting defaults (KHSX đổi ngưỡng hao hụt mặc định)', () => {
    it('getCuttingDefaults trả đúng số hiện tại, dạng number (không phải Decimal)', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue({
        ...seededConfig,
        solverMaxWastePercentage: mockDecimal(1.5),
      });

      const result = await service.getCuttingDefaults();

      expect(result.solverMaxWastePercentage).toBe(1.5);
    });

    it('getCuttingDefaults trả kèm máy cắt mặc định để KHSX (không có quyền đọc /system-config) hiện "Theo mặc định (MC …)"', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue({
        ...seededConfig,
        solverMachine: 'tu_dong',
      });

      const result = await service.getCuttingDefaults();

      expect(result.solverMachine).toBe('tu_dong');
    });

    it('getCuttingDefaults trả kèm thông số 2 máy cắt (KHSX chỉ XEM, Admin sửa) - Decimal ra number', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);

      const result = await service.getCuttingDefaults();

      expect(result).toMatchObject({
        solverStockLengths: [6000, 5800],
        solverMaxSurplus: 2,
        solverTrimStartMm: 10,
        solverBladeWidthMm: 3,
        solverMctdTrimStartMm: 0,
        solverMctdBladeWidthMm: 2.5,
        solverBundleFactors: [14, 16, 18, 20],
        solverMaxManualCuts: 5,
        solverMaxSizesPerPattern: 5,
        solverLaserMinTailMm: 100,
      });
    });

    it('CHỈ ghi đúng cột solverMaxWastePercentage - không đụng tham số solver/công ty nào khác', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig); // hiện tại 5
      prisma.systemConfig.update.mockResolvedValue({
        ...seededConfig,
        solverMaxWastePercentage: mockDecimal(1.5),
      });

      const result = await service.updateMaxWastePercentage(
        { solverMaxWastePercentage: 1.5 },
        'user-khsx',
      );

      expect(prisma.systemConfig.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { solverMaxWastePercentage: 1.5 },
      });
      expect(result.solverMaxWastePercentage).toBe(1.5);
      expect(result.previous).toBe(5);
    });

    it('báo Sếp + QLSX kèm số cũ/mới, người đổi và lý do', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue({
        ...seededConfig,
        solverMaxWastePercentage: mockDecimal(2),
      });

      await service.updateMaxWastePercentage(
        { solverMaxWastePercentage: 2, reason: 'Đơn Goplus gấp' },
        'user-khsx',
      );

      expect(notifications.emit).toHaveBeenCalledWith('CUTTING_WASTE_DEFAULT_CHANGED', {
        entityId: 'system-config',
        actorId: 'user-khsx',
        params: { actorName: 'KHSX A', previous: 5, next: 2, reason: 'Đơn Goplus gấp' },
      });
    });

    // E24 (05/12/2026): đổi ngưỡng hao hụt qua màn Cấu hình chung (PUT /system-config) cũng phải báo như hàm riêng của KHSX.
    it('E24: update() đổi solverMaxWastePercentage 5 -> 2 -> emit CUTTING_WASTE_DEFAULT_CHANGED kèm số cũ/mới', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig); // hiện tại 5
      prisma.systemConfig.update.mockResolvedValue({
        ...seededConfig,
        solverMaxWastePercentage: mockDecimal(2),
      });
      const update = service.update.bind(service) as (...a: unknown[]) => Promise<unknown>;

      await update({ solverMaxWastePercentage: 2 }, 'user-admin');

      expect(notifications.emit).toHaveBeenCalledWith(
        'CUTTING_WASTE_DEFAULT_CHANGED',
        expect.objectContaining({
          params: expect.objectContaining({ previous: 5, next: 2 }) as unknown,
        }),
      );
    });

    it('E24: update() KHÔNG đổi solverMaxWastePercentage (chỉ sửa tên công ty) -> không emit', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue({ ...seededConfig, companyName: 'X' });

      await service.update({ companyName: 'X' });

      expect(notifications.emit).not.toHaveBeenCalled();
    });

    it('giá trị KHÔNG đổi -> không ghi DB, không báo (tránh nhiễu audit/thông báo)', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig); // 5

      const result = await service.updateMaxWastePercentage(
        { solverMaxWastePercentage: 5 },
        'user-khsx',
      );

      expect(prisma.systemConfig.update).not.toHaveBeenCalled();
      expect(notifications.emit).not.toHaveBeenCalled();
      expect(result.solverMaxWastePercentage).toBe(5);
    });

    it('lỗi gửi thông báo KHÔNG làm hỏng việc đổi đã ghi (best-effort)', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue({
        ...seededConfig,
        solverMaxWastePercentage: mockDecimal(3),
      });
      notifications.emit.mockRejectedValue(new Error('db down'));

      await expect(
        service.updateMaxWastePercentage({ solverMaxWastePercentage: 3 }, 'user-khsx'),
      ).resolves.toMatchObject({ solverMaxWastePercentage: 3, previous: 5 });
    });

    it('báo 404 khi chưa seed cấu hình', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(null);

      await expect(
        service.updateMaxWastePercentage({ solverMaxWastePercentage: 3 }, 'user-khsx'),
      ).rejects.toThrow(NotFoundException);
      await expect(service.getCuttingDefaults()).rejects.toThrow(NotFoundException);
    });
  });

  // Phần A – Đợt 2: tiền tố số LSX Admin khai.
  describe('lsxPrefixes', () => {
    it('findOne trả lsxPrefixes', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue({
        ...seededConfig,
        lsxPrefixes: ['MY', 'GP'],
      });
      const r = await service.findOne();
      expect(r.lsxPrefixes).toEqual(['MY', 'GP']);
    });

    it('update chuẩn hoá (in hoa, bỏ trắng, bỏ trùng) trước khi lưu và trả lại', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue({ ...seededConfig, lsxPrefixes: ['MY', 'GP'] });

      const r = await service.update({
        companyName: 'DNA Steel',
        lsxPrefixes: ['my', ' gp', 'MY'],
      });

      const calls = prisma.systemConfig.update.mock.calls as { data: Record<string, unknown> }[][];
      expect(calls[0][0].data.lsxPrefixes).toEqual(['MY', 'GP']);
      expect(r.lsxPrefixes).toEqual(['MY', 'GP']);
    });

    it('mảng rỗng = mọi tiền tố (lưu mảng rỗng); không gửi field = KHÔNG đụng', async () => {
      prisma.systemConfig.findUnique.mockResolvedValue(seededConfig);
      prisma.systemConfig.update.mockResolvedValue(seededConfig);

      await service.update({ companyName: 'DNA Steel', lsxPrefixes: [] });
      await service.update({ companyName: 'DNA Steel' });

      const calls = prisma.systemConfig.update.mock.calls as { data: Record<string, unknown> }[][];
      expect(calls[0][0].data.lsxPrefixes).toEqual([]);
      expect('lsxPrefixes' in calls[1][0].data).toBe(false);
    });
  });
});
