import { ForbiddenException } from '@nestjs/common';
import { LEGACY_HAN_SON_REPORT_CLOSED_MESSAGE } from '../../common/constants/legacy-floor-report.constant';
import type { PrismaServiceType } from '../../prisma/prisma.service';
import { ProductionBatchesController } from './production-batches.controller';
import { ProductionBatchesService } from './production-batches.service';

describe('ProductionBatchesController - chặn Hàn / Sơn ở route báo cũ', () => {
  let service: Record<string, jest.Mock>;
  let controller: ProductionBatchesController;

  beforeEach(() => {
    service = {
      create: jest.fn().mockResolvedValue('ok'),
      recordProductionBatch: jest.fn().mockResolvedValue('ok'),
      finishProductionBatch: jest.fn().mockResolvedValue('ok'),
    };
    controller = new ProductionBatchesController(
      service as unknown as ProductionBatchesService,
      {} as unknown as PrismaServiceType,
    );
  });

  const dto = {} as never;
  const calls: Array<[string, (role: string | null) => unknown]> = [
    ['create', (role) => controller.create('1', dto, 'u1', role, null, 'k')],
    [
      'recordProductionBatch',
      (role) => controller.recordProductionBatch('1', dto, 'u1', role, 'k'),
    ],
    ['finishProductionBatch', (role) => controller.finishProductionBatch('1', 'u1', role, null)],
  ];

  describe.each(calls)('%s', (_name, call) => {
    it.each(['HAN', 'SON'])('chặn %s, không gọi service', (role) => {
      expect(() => call(role)).toThrow(ForbiddenException);
      expect(() => call(role)).toThrow(LEGACY_HAN_SON_REPORT_CLOSED_MESSAGE);
      for (const fn of Object.values(service)) expect(fn).not.toHaveBeenCalled();
    });

    it('PHOI đi tiếp xuống service', async () => {
      await call('PHOI');
      const total = Object.values(service).reduce((n, fn) => n + fn.mock.calls.length, 0);
      expect(total).toBe(1);
    });
  });
});

/** Gói 2 (08/12/2026): route nhập tay cũ thêm `workerId`; xưởng Phôi của lệnh bật thống kê nhập thì bắt chọn công nhân. */
describe('ProductionBatchesController - người làm của nhập tay Phôi (gói 2)', () => {
  let service: Record<string, jest.Mock>;
  let prisma: {
    productionOrder: { findUnique: jest.Mock };
    productionInvoiceItem: { findMany: jest.Mock };
    workshop: { findUnique: jest.Mock; findMany: jest.Mock };
    warehouse: { findUnique: jest.Mock };
    user: { findUnique: jest.Mock };
  };
  let controller: ProductionBatchesController;
  let statsOn: boolean;

  const worker = {
    id: 'w1',
    username: 'cn1',
    firstName: 'An',
    lastName: 'Nguyễn',
    isActive: true,
    deletedAt: null,
    mfgRole: 'PHOI',
    workshopId: 3n,
    roles: [{ role: { name: 'FLOOR_WORKER' } }],
  };

  beforeEach(() => {
    statsOn = true;
    service = {
      recordProductionBatch: jest.fn().mockResolvedValue('ok'),
      recordPieceStepBatch: jest.fn().mockResolvedValue('ok'),
    };
    prisma = {
      productionOrder: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ productionInvoiceItem: { productionInvoiceId: 7n } }),
      },
      productionInvoiceItem: {
        findMany: jest.fn().mockResolvedValue([{ productionInvoiceId: 7n, workshopId: 3n }]),
      },
      workshop: {
        findUnique: jest.fn(() =>
          Promise.resolve({ name: 'Xưởng Phú An', statsEntryEnabled: statsOn }),
        ),
        // Hàng đợi Phôi / Hàn tra xưởng gia công ngoài (Phú Tài 14/12/2026) - không có.
        findMany: jest.fn().mockResolvedValue([]),
      },
      warehouse: { findUnique: jest.fn().mockResolvedValue({ workshopId: 3n }) },
      user: { findUnique: jest.fn().mockResolvedValue(worker) },
    };
    controller = new ProductionBatchesController(
      service as unknown as ProductionBatchesService,
      prisma as unknown as PrismaServiceType,
    );
  });

  const record = { stage: 'PHOI', pieceId: '5', qty: 2 };
  const pieceStep = { stage: 'PHOI', pieceId: '5', step: 'CAT', qty: 2 };

  it('Lưu đợt, xưởng bật, thiếu workerId -> 400 "Chọn công nhân đã làm", không gọi service', async () => {
    await expect(
      controller.recordProductionBatch('8', record as never, 'u1', 'PHOI', 'k'),
    ).rejects.toThrow('Chọn công nhân đã làm');
    expect(service.recordProductionBatch).not.toHaveBeenCalled();
  });

  it('Lưu đợt, xưởng bật, có workerId hợp lệ -> truyền actor cả tổ ở tham số cuối', async () => {
    await controller.recordProductionBatch(
      '8',
      { ...record, workerId: 'w1' } as never,
      'u1',
      'PHOI',
      'k',
    );
    expect(service.recordProductionBatch).toHaveBeenCalledWith(
      '8',
      expect.objectContaining({ workerId: 'w1' }),
      'u1',
      'PHOI',
      'k',
      undefined,
      { enteredById: 'u1', workerId: 'w1', viaStats: true },
    );
  });

  it('xưởng tắt: không bắt workerId, actor undefined (như hôm nay)', async () => {
    statsOn = false;
    await controller.recordProductionBatch('8', record as never, 'u1', 'PHOI', 'k');
    const call = service.recordProductionBatch.mock.calls[0] as unknown[];
    expect(call[6]).toBeUndefined();
  });

  it('pat: xưởng bật, công nhân khác xưởng -> 400 không thuộc tổ Phôi', async () => {
    prisma.user.findUnique.mockResolvedValue({ ...worker, workshopId: 4n });
    await expect(
      controller.recordPieceStepBatch(
        '8',
        { ...pieceStep, workerId: 'w1' } as never,
        'u1',
        'PHOI',
        'k',
      ),
    ).rejects.toThrow('Công nhân Nguyễn An không thuộc tổ Phôi của xưởng Phú An');
    expect(service.recordPieceStepBatch).not.toHaveBeenCalled();
  });

  it('pat: xưởng bật, hợp lệ -> actor ở tham số cuối; thiếu Idempotency-Key vẫn 400 đồng bộ như cũ', async () => {
    await controller.recordPieceStepBatch(
      '8',
      { ...pieceStep, workerId: 'w1' } as never,
      'u1',
      'PHOI',
      'k',
    );
    expect(service.recordPieceStepBatch).toHaveBeenCalledWith(
      '8',
      expect.objectContaining({ workerId: 'w1' }),
      'u1',
      'PHOI',
      'k',
      { enteredById: 'u1', workerId: 'w1', viaStats: true },
    );
    expect(() =>
      controller.recordPieceStepBatch('8', pieceStep as never, 'u1', 'PHOI', undefined),
    ).toThrow('Header Idempotency-Key là bắt buộc');
  });
});
