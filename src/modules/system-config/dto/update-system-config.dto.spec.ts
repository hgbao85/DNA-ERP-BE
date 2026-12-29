import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateSystemConfigDto } from './update-system-config.dto';

/**
 * Cấu hình máy cắt (2026-10-23): khoá luật ở tầng DTO (ValidationPipe whitelist+transform, xem main.ts)
 * - đúng tiền lệ solver-override.dto.spec.ts. Các luật: máy thuộc enum; hệ số bó là 1-8 số nguyên > 1;
 * cắt tay 0-100; số cỡ đoạn/kiểu cắt 1-10; lưỡi 0-10 mm; tề đầu 0-100 mm.
 */
describe('UpdateSystemConfigDto - máy cắt', () => {
  const base = { companyName: 'DNA Steel' };
  const errorsOn = async (payload: Record<string, unknown>) =>
    (await validate(plainToInstance(UpdateSystemConfigDto, { ...base, ...payload }))).map(
      (e) => e.property,
    );

  it('không gửi trường máy cắt nào thì hợp lệ (giữ nguyên cấu hình hiện có)', async () => {
    expect(await errorsOn({})).toEqual([]);
  });

  it('nhận cấu hình MC Tự động đầy đủ hợp lệ', async () => {
    expect(
      await errorsOn({
        solverMachine: 'tu_dong',
        solverMctdBladeWidthMm: 2.5,
        solverMctdTrimStartMm: 0,
        solverBundleFactors: [14, 16, 18, 20],
        solverMaxManualCuts: 5,
        solverMaxSizesPerPattern: 5,
      }),
    ).toEqual([]);
  });

  it('solverMachine chỉ nhận laser | tu_dong', async () => {
    expect(await errorsOn({ solverMachine: 'laser' })).toEqual([]);
    expect(await errorsOn({ solverMachine: 'tu_dong' })).toEqual([]);
    expect(await errorsOn({ solverMachine: 'plasma' })).toContain('solverMachine');
  });

  describe('solverBundleFactors', () => {
    it('từ chối mảng rỗng và quá 8 phần tử', async () => {
      expect(await errorsOn({ solverBundleFactors: [] })).toContain('solverBundleFactors');
      expect(await errorsOn({ solverBundleFactors: [2, 3, 4, 5, 6, 7, 8, 9, 10] })).toContain(
        'solverBundleFactors',
      );
      expect(await errorsOn({ solverBundleFactors: [2, 3, 4, 5, 6, 7, 8, 9] })).toEqual([]);
    });

    it('từ chối hệ số trùng nhau và hệ số > 100', async () => {
      expect(await errorsOn({ solverBundleFactors: [14, 14] })).toContain('solverBundleFactors');
      expect(await errorsOn({ solverBundleFactors: [14, 101] })).toContain('solverBundleFactors');
      expect(await errorsOn({ solverBundleFactors: [2, 100] })).toEqual([]);
    });

    it('từ chối hệ số <= 1 (hệ số 1 là cây cắt tay, solver tự thêm) và số lẻ', async () => {
      expect(await errorsOn({ solverBundleFactors: [1, 14] })).toContain('solverBundleFactors');
      expect(await errorsOn({ solverBundleFactors: [0] })).toContain('solverBundleFactors');
      expect(await errorsOn({ solverBundleFactors: [14.5] })).toContain('solverBundleFactors');
    });
  });

  it('solverMaxManualCuts 0-100', async () => {
    expect(await errorsOn({ solverMaxManualCuts: 0 })).toEqual([]);
    expect(await errorsOn({ solverMaxManualCuts: 100 })).toEqual([]);
    expect(await errorsOn({ solverMaxManualCuts: -1 })).toContain('solverMaxManualCuts');
    expect(await errorsOn({ solverMaxManualCuts: 101 })).toContain('solverMaxManualCuts');
    expect(await errorsOn({ solverMaxManualCuts: 2.5 })).toContain('solverMaxManualCuts');
  });

  it('solverMaxSizesPerPattern 1-10', async () => {
    expect(await errorsOn({ solverMaxSizesPerPattern: 1 })).toEqual([]);
    expect(await errorsOn({ solverMaxSizesPerPattern: 10 })).toEqual([]);
    expect(await errorsOn({ solverMaxSizesPerPattern: 0 })).toContain('solverMaxSizesPerPattern');
    expect(await errorsOn({ solverMaxSizesPerPattern: 11 })).toContain('solverMaxSizesPerPattern');
  });

  it('solverLaserMinTailMm 0-1000, số nguyên', async () => {
    expect(await errorsOn({ solverLaserMinTailMm: 0 })).toEqual([]);
    expect(await errorsOn({ solverLaserMinTailMm: 100 })).toEqual([]);
    expect(await errorsOn({ solverLaserMinTailMm: 1000 })).toEqual([]);
    expect(await errorsOn({ solverLaserMinTailMm: -1 })).toContain('solverLaserMinTailMm');
    expect(await errorsOn({ solverLaserMinTailMm: 1001 })).toContain('solverLaserMinTailMm');
    expect(await errorsOn({ solverLaserMinTailMm: 10.5 })).toContain('solverLaserMinTailMm');
  });

  it('solverMaxSizesPerBarByWorkshop: object { mã xưởng: số nguyên 1-10 }, {} hợp lệ (bỏ hết luật)', async () => {
    const prop = 'solverMaxSizesPerBarByWorkshop';
    expect(await errorsOn({ [prop]: { PHUOC_AN: 2 } })).toEqual([]);
    expect(await errorsOn({ [prop]: { PHUOC_AN: 1, PHU_AN: 10 } })).toEqual([]);
    expect(await errorsOn({ [prop]: {} })).toEqual([]);
    expect(await errorsOn({ [prop]: { PHUOC_AN: 0 } })).toContain(prop);
    expect(await errorsOn({ [prop]: { PHUOC_AN: 11 } })).toContain(prop);
    expect(await errorsOn({ [prop]: { PHUOC_AN: 2.5 } })).toContain(prop);
    expect(await errorsOn({ [prop]: { PHUOC_AN: '2' } })).toContain(prop);
    expect(await errorsOn({ [prop]: { '': 2 } })).toContain(prop);
    expect(await errorsOn({ [prop]: [2] })).toContain(prop);
    expect(await errorsOn({ [prop]: 'PHUOC_AN=2' })).toContain(prop);
    expect(await errorsOn({ [prop]: null })).toEqual([]); // IsOptional bỏ qua null/undefined
  });

  it('solverMachineByWorkshop: object { mã xưởng: laser | tu_dong }, {} hợp lệ', async () => {
    const prop = 'solverMachineByWorkshop';
    expect(await errorsOn({ [prop]: { PHUOC_AN: 'tu_dong' } })).toEqual([]);
    expect(await errorsOn({ [prop]: { PHUOC_AN: 'tu_dong', PHU_AN: 'laser' } })).toEqual([]);
    expect(await errorsOn({ [prop]: { PHUOC_AN: 'tu_dong', PHU_AN: 'laser_tu_dong' } })).toEqual(
      [],
    );
    expect(await errorsOn({ [prop]: {} })).toEqual([]);
    expect(await errorsOn({ [prop]: { PHUOC_AN: 'plasma' } })).toContain(prop);
    expect(await errorsOn({ [prop]: { PHUOC_AN: 2 } })).toContain(prop);
    expect(await errorsOn({ [prop]: { '': 'laser' } })).toContain(prop);
    expect(await errorsOn({ [prop]: ['laser'] })).toContain(prop);
    expect(await errorsOn({ [prop]: 'laser' })).toContain(prop);
  });

  it('solverBundleFactorsBySpec: khoá V/H/FI, mảng 1-12 số nguyên 2-500 không trùng, {} hợp lệ', async () => {
    const prop = 'solverBundleFactorsBySpec';
    expect(await errorsOn({ [prop]: { V10: [60, 64], 'H13-26': [20], FI19: [30] } })).toEqual([]);
    expect(await errorsOn({ [prop]: { v10: [60], ' h10-20 ': [20] } })).toEqual([]); // viết thường/khoảng trắng được chuẩn hoá
    expect(await errorsOn({ [prop]: { 'FI12.5': [30] } })).toEqual([]);
    expect(await errorsOn({ [prop]: {} })).toEqual([]);
    expect(await errorsOn({ [prop]: { VUONG10: [60] } })).toContain(prop);
    expect(await errorsOn({ [prop]: { H10: [60] } })).toContain(prop);
    expect(await errorsOn({ [prop]: { V10: [] } })).toContain(prop);
    expect(await errorsOn({ [prop]: { V10: [1] } })).toContain(prop);
    expect(await errorsOn({ [prop]: { V10: [501] } })).toContain(prop);
    expect(await errorsOn({ [prop]: { V10: [60, 60] } })).toContain(prop);
    expect(await errorsOn({ [prop]: { V10: [60.5] } })).toContain(prop);
    expect(
      await errorsOn({ [prop]: { V10: Array.from({ length: 13 }, (_, i) => i + 2) } }),
    ).toContain(prop);
    expect(await errorsOn({ [prop]: { V10: 60 } })).toContain(prop);
    expect(await errorsOn({ [prop]: [60] })).toContain(prop);
  });

  it('lưỡi MC Tự động 0-10 mm (cho số lẻ), tề đầu 0-100 mm (số nguyên)', async () => {
    expect(await errorsOn({ solverMctdBladeWidthMm: 0 })).toEqual([]);
    expect(await errorsOn({ solverMctdBladeWidthMm: 10 })).toEqual([]);
    expect(await errorsOn({ solverMctdBladeWidthMm: -0.1 })).toContain('solverMctdBladeWidthMm');
    expect(await errorsOn({ solverMctdBladeWidthMm: 10.5 })).toContain('solverMctdBladeWidthMm');
    // Cột DB là Decimal(6,1): 2.55 sẽ bị làm tròn lặng lẽ -> chặn ở DTO.
    expect(await errorsOn({ solverMctdBladeWidthMm: 2.55 })).toContain('solverMctdBladeWidthMm');
    expect(await errorsOn({ solverMctdBladeWidthMm: 2.5 })).toEqual([]);
    expect(await errorsOn({ solverMctdTrimStartMm: 100 })).toEqual([]);
    expect(await errorsOn({ solverMctdTrimStartMm: 101 })).toContain('solverMctdTrimStartMm');
    expect(await errorsOn({ solverMctdTrimStartMm: -1 })).toContain('solverMctdTrimStartMm');
    expect(await errorsOn({ solverMctdTrimStartMm: 1.5 })).toContain('solverMctdTrimStartMm');
  });

  it('solverLengthStepMm phải là bội 50, báo lỗi tiếng Việt nhắc "bội 50"', async () => {
    for (const bad of [10, 25, 60]) {
      const errors = await validate(
        plainToInstance(UpdateSystemConfigDto, { ...base, solverLengthStepMm: bad }),
      );
      const own = errors.find((e) => e.property === 'solverLengthStepMm');
      expect(own).toBeDefined();
      expect(Object.values(own?.constraints ?? {}).join(' | ')).toContain('bội 50');
    }
    for (const good of [50, 100, 1000]) {
      expect(await errorsOn({ solverLengthStepMm: good })).toEqual([]);
    }
    expect(await errorsOn({})).toEqual([]);
  });

  // Phần A – Đợt 3 (YC10)
  it('capacityContPerDay 0,1-20, tối đa 2 số lẻ', async () => {
    expect(await errorsOn({ capacityContPerDay: 1.3 })).toEqual([]);
    expect(await errorsOn({ capacityContPerDay: 0.1 })).toEqual([]);
    expect(await errorsOn({ capacityContPerDay: 20 })).toEqual([]);
    expect(await errorsOn({ capacityContPerDay: 0.05 })).toContain('capacityContPerDay');
    expect(await errorsOn({ capacityContPerDay: 0 })).toContain('capacityContPerDay');
    expect(await errorsOn({ capacityContPerDay: 20.01 })).toContain('capacityContPerDay');
    expect(await errorsOn({ capacityContPerDay: 1.333 })).toContain('capacityContPerDay');
  });

  it('daysPerContPhuocAn là số nguyên 1-60', async () => {
    expect(await errorsOn({ daysPerContPhuocAn: 4 })).toEqual([]);
    expect(await errorsOn({ daysPerContPhuocAn: 1 })).toEqual([]);
    expect(await errorsOn({ daysPerContPhuocAn: 60 })).toEqual([]);
    expect(await errorsOn({ daysPerContPhuocAn: 0 })).toContain('daysPerContPhuocAn');
    expect(await errorsOn({ daysPerContPhuocAn: 61 })).toContain('daysPerContPhuocAn');
    expect(await errorsOn({ daysPerContPhuocAn: 2.5 })).toContain('daysPerContPhuocAn');
  });

  // Phần A – Đợt 4 (YC6)
  it('finishedMaterialEarliestArrivalDays là số nguyên 0-30', async () => {
    expect(await errorsOn({ finishedMaterialEarliestArrivalDays: 6 })).toEqual([]);
    expect(await errorsOn({ finishedMaterialEarliestArrivalDays: 30 })).toEqual([]);
    expect(await errorsOn({ finishedMaterialEarliestArrivalDays: -1 })).toContain(
      'finishedMaterialEarliestArrivalDays',
    );
    expect(await errorsOn({ finishedMaterialEarliestArrivalDays: 31 })).toContain(
      'finishedMaterialEarliestArrivalDays',
    );
    expect(await errorsOn({ finishedMaterialEarliestArrivalDays: 2.5 })).toContain(
      'finishedMaterialEarliestArrivalDays',
    );
  });

  it('materialEarliestArrivalDays là số nguyên 0-30', async () => {
    expect(await errorsOn({ materialEarliestArrivalDays: 4 })).toEqual([]);
    expect(await errorsOn({ materialEarliestArrivalDays: 0 })).toEqual([]);
    expect(await errorsOn({ materialEarliestArrivalDays: 30 })).toEqual([]);
    expect(await errorsOn({ materialEarliestArrivalDays: -1 })).toContain(
      'materialEarliestArrivalDays',
    );
    expect(await errorsOn({ materialEarliestArrivalDays: 31 })).toContain(
      'materialEarliestArrivalDays',
    );
    expect(await errorsOn({ materialEarliestArrivalDays: 2.5 })).toContain(
      'materialEarliestArrivalDays',
    );
  });
});

/** T1-3 (19/11/2026): chặn giá trị ngoài khoảng / sai dạng ở PUT /system-config. */
describe('UpdateSystemConfigDto - khoảng giá trị và liên hệ công ty', () => {
  const base = { companyName: 'DNA Steel' };
  const errorsOn = async (payload: Record<string, unknown>) =>
    (await validate(plainToInstance(UpdateSystemConfigDto, { ...base, ...payload }))).map(
      (e) => e.property,
    );

  it('solverMaxWastePercentage chỉ nhận 0,01-100', async () => {
    expect(await errorsOn({ solverMaxWastePercentage: 0.01 })).toEqual([]);
    expect(await errorsOn({ solverMaxWastePercentage: 100 })).toEqual([]);
    expect(await errorsOn({ solverMaxWastePercentage: 0 })).toContain('solverMaxWastePercentage');
    expect(await errorsOn({ solverMaxWastePercentage: 100.5 })).toContain(
      'solverMaxWastePercentage',
    );
    expect(await errorsOn({ solverMaxWastePercentage: 99999 })).toContain(
      'solverMaxWastePercentage',
    );
  });

  it('solverBladeWidthMm (lưỡi laze) chỉ nhận 0-10 mm', async () => {
    expect(await errorsOn({ solverBladeWidthMm: 0 })).toEqual([]);
    expect(await errorsOn({ solverBladeWidthMm: 10 })).toEqual([]);
    expect(await errorsOn({ solverBladeWidthMm: 10.1 })).toContain('solverBladeWidthMm');
    expect(await errorsOn({ solverBladeWidthMm: 5000 })).toContain('solverBladeWidthMm');
  });

  it('companyEmail: đúng dạng email, cho phép rỗng để xoá', async () => {
    expect(await errorsOn({ companyEmail: 'lienhe@congty.vn' })).toEqual([]);
    expect(await errorsOn({ companyEmail: '' })).toEqual([]);
    expect(await errorsOn({ companyEmail: 'khong-phai-email' })).toContain('companyEmail');
  });

  it('companyPhone: 8-40 ký tự gồm số, khoảng trắng, + . - ( ) / , (2 số); cho phép rỗng', async () => {
    expect(await errorsOn({ companyPhone: '+84 (28) 3822.1234' })).toEqual([]);
    expect(await errorsOn({ companyPhone: '' })).toEqual([]);
    expect(await errorsOn({ companyPhone: 'abc12345678' })).toContain('companyPhone');
    expect(await errorsOn({ companyPhone: '1234567' })).toContain('companyPhone');
    expect(await errorsOn({ companyPhone: '0912345678 / 0987654321' })).toEqual([]);
    expect(await errorsOn({ companyPhone: '0912345678, 0987654321' })).toEqual([]);
    expect(await errorsOn({ companyPhone: '1'.repeat(21) })).toEqual([]);
    expect(await errorsOn({ companyPhone: '1'.repeat(41) })).toContain('companyPhone');
  });

  it('câu lỗi là tiếng Việt', async () => {
    const errs = await validate(
      plainToInstance(UpdateSystemConfigDto, {
        ...base,
        companyEmail: 'x',
        companyPhone: 'x',
        solverBladeWidthMm: 99,
        solverMaxWastePercentage: 0,
      }),
    );
    const msgs = errs.flatMap((e) => Object.values(e.constraints ?? {}));
    expect(msgs.length).toBe(4);
    for (const m of msgs) expect(m).toMatch(/[ạảãàáâăêôơưđếềểễệốồổộớờởợứừửữựịỉĩ]|phải|không/);
  });
});

describe('UpdateSystemConfigDto - bảng cắt lấy từ đâu theo xưởng', () => {
  const errorsOn = (value: unknown) =>
    validate(
      plainToInstance(UpdateSystemConfigDto, {
        companyName: 'DNA Steel',
        cutPlanSourceByWorkshop: value,
      }),
    );

  it('nhận SOLVER / IMPORT theo mã xưởng; {} hoặc không gửi cũng hợp lệ', async () => {
    expect(await errorsOn({ PHU_AN: 'IMPORT', PHUOC_AN: 'SOLVER' })).toEqual([]);
    expect(await errorsOn({})).toEqual([]);
    expect(await errorsOn(undefined)).toEqual([]);
  });

  it.each([
    ['giá trị lạ', { PHU_AN: 'TOOL' }],
    ['giá trị null', { PHU_AN: null }],
    ['khoá rỗng', { ' ': 'IMPORT' }],
    ['mảng', ['IMPORT']],
    ['chữ', 'IMPORT'],
    ['null', null],
  ])('chặn %s bằng câu nói đúng dạng cần gửi', async (_name, value) => {
    const errors = await errorsOn(value);
    expect(errors.map((e) => e.property)).toEqual(['cutPlanSourceByWorkshop']);
    expect(Object.values(errors[0].constraints ?? {})).toEqual([
      'cutPlanSourceByWorkshop phải là object { "<mã xưởng>": "SOLVER" | "IMPORT" }, khoá không được rỗng',
    ]);
  });
});
