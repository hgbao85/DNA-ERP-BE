import { PrismaServiceType } from '../../prisma/prisma.service';
import { DEFAULT_COUNTABLE_UNITS } from '../utils/countable-unit.util';
import { CountableUnitsService } from './countable-units.service';

describe('CountableUnitsService (P0-AC9)', () => {
  let prisma: { systemConfig: { findUnique: jest.Mock } };
  let service: CountableUnitsService;

  beforeEach(() => {
    prisma = {
      systemConfig: { findUnique: jest.fn().mockResolvedValue({ countableUnits: ['Cái', 'Gói'] }) },
    };
    service = new CountableUnitsService(prisma as unknown as PrismaServiceType);
  });

  it('P0-AC9: đọc system_config id 1 và nhớ 30 giây (lần 2 không đọc lại DB)', async () => {
    await expect(service.list()).resolves.toEqual(['Cái', 'Gói']);
    await expect(service.list()).resolves.toEqual(['Cái', 'Gói']);
    expect(prisma.systemConfig.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.systemConfig.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 1 } }),
    );
  });

  it('P0-AC9: Admin thêm "Chiếc" rồi invalidate thì list() trả danh sách mới ngay', async () => {
    await service.list();
    prisma.systemConfig.findUnique.mockResolvedValue({ countableUnits: ['Cái', 'Gói', 'Chiếc'] });
    service.invalidate();
    await expect(service.list()).resolves.toEqual(['Cái', 'Gói', 'Chiếc']);
  });

  it('P0-AC9: DB lỗi thoáng qua thì trả bản đã nhớ', async () => {
    jest.useFakeTimers();
    try {
      await service.list();
      jest.setSystemTime(Date.now() + 31_000); // hết hạn nhớ
      prisma.systemConfig.findUnique.mockRejectedValue(new Error('connection reset'));
      await expect(service.list()).resolves.toEqual(['Cái', 'Gói']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('chưa có bản nhớ mà DB lỗi thì trả DEFAULT_COUNTABLE_UNITS (không ném lỗi)', async () => {
    prisma.systemConfig.findUnique.mockRejectedValue(new Error('down'));
    await expect(service.list()).resolves.toEqual([...DEFAULT_COUNTABLE_UNITS]);
  });
});
