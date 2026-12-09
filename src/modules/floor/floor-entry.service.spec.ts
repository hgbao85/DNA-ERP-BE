import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { IdempotencyKeyReusedException } from '../../common/utils/idempotency.util';
import type { PrismaServiceType } from '../../prisma/prisma.service';
import type { MaterialYieldRecipeProductionService } from '../material-yield-recipes/material-yield-recipe-production.service';
import type { ProductionBatchesService } from '../production-batches/production-batches.service';
import {
  FloorEntryService,
  NOT_STATS_ACCOUNT_MESSAGE,
  StatsEntryKeyReusedException,
} from './floor-entry.service';
import type { FloorScanService } from './floor-scan.service';

const MISSING_KEY_MESSAGE = 'Thiếu mã chống gửi trùng - tải lại trang rồi nhập lại';

/** Gói 2 (08/12/2026): lối vào /floor/entry - quyền theo statsStages, xưởng bật, công nhân hợp lệ, nhập tay. */
describe('FloorEntryService', () => {
  type UserRow = Record<string, unknown>;

  const ROLE_ADMIN = [{ role: { name: 'ADMIN' } }];
  const ROLE_WORKER = [{ role: { name: 'FLOOR_WORKER' } }];

  const account = (over: UserRow = {}): UserRow => ({
    statsStages: ['PHOI', 'HAN'],
    workshopId: null,
    workshop: null,
    roles: [{ role: { name: 'WAREHOUSE_STAFF' } }],
    ...over,
  });
  const workerRow = (over: UserRow = {}): UserRow => ({
    id: 'w1',
    username: 'cn1',
    firstName: 'An',
    lastName: 'Nguyễn',
    isActive: true,
    deletedAt: null,
    mfgRole: 'PHOI',
    workshopId: 3n,
    roles: ROLE_WORKER,
    ...over,
  });

  let users: Map<string, UserRow>;
  let prisma: {
    user: { findUnique: jest.Mock; findMany: jest.Mock; count: jest.Mock };
    workshop: { findUnique: jest.Mock; findMany: jest.Mock; findFirst: jest.Mock };
    warehouse: { findUnique: jest.Mock };
    workstation: { findUnique: jest.Mock; findMany: jest.Mock };
    floorReport: { findUnique: jest.Mock; findMany: jest.Mock };
    productionOrder: { findUnique: jest.Mock };
    productionBatch: { findUnique: jest.Mock };
    productionInvoiceItem: { findMany: jest.Mock };
    productionInvoice: { findMany: jest.Mock };
  };
  let scan: { getContextForStats: jest.Mock; reportForStats: jest.Mock };
  let batches: Record<string, jest.Mock>;
  let yieldSvc: Record<string, jest.Mock>;
  let service: FloorEntryService;
  let workshopRow: { id: bigint; name: string; isActive: boolean; statsEntryEnabled: boolean };

  const machine = (over: UserRow = {}) => ({
    id: 11n,
    code: 'L1',
    name: 'Laser 1',
    stage: 'PHOI',
    kind: 'CUT',
    isActive: true,
    workshopId: 3n,
    processStep: null,
    cutMachineType: 'LASER',
    ...over,
  });

  beforeEach(() => {
    users = new Map<string, UserRow>([
      ['tk', account()],
      ['son', account({ statsStages: ['SON'] })],
      ['admin', account({ statsStages: [], roles: ROLE_ADMIN })],
      ['kho', account({ statsStages: [] })],
      ['w1', workerRow()],
    ]);
    workshopRow = { id: 3n, name: 'Xưởng Phú An', isActive: true, statsEntryEnabled: true };
    prisma = {
      user: {
        findUnique: jest.fn(({ where }: { where: { id: string } }) =>
          Promise.resolve(users.get(where.id) ?? null),
        ),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      workshop: {
        findUnique: jest.fn(() => Promise.resolve(workshopRow)),
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue({ id: 3n }),
      },
      warehouse: { findUnique: jest.fn().mockResolvedValue({ workshopId: 3n }) },
      workstation: { findUnique: jest.fn().mockResolvedValue(machine()), findMany: jest.fn() },
      floorReport: {
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      productionOrder: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ productionInvoiceItem: { productionInvoiceId: 7n } }),
      },
      productionBatch: {
        findUnique: jest.fn().mockResolvedValue({ stage: 'PHOI', productionOrderId: 8n }),
      },
      productionInvoiceItem: { findMany: jest.fn().mockResolvedValue([]) },
      productionInvoice: { findMany: jest.fn().mockResolvedValue([]) },
    };
    scan = {
      getContextForStats: jest.fn().mockResolvedValue({ ctx: true }),
      reportForStats: jest.fn().mockResolvedValue({ kind: 'CUT', floorReportId: '55' }),
    };
    batches = {
      recordPieceStepBatch: jest.fn().mockResolvedValue('piece'),
      submitPieceStep: jest.fn().mockResolvedValue('bundle'),
      recordProductionBatch: jest.fn().mockResolvedValue('batch'),
      create: jest.fn().mockResolvedValue('created'),
      finishProductionBatch: jest.fn().mockResolvedValue('finished'),
    };
    yieldSvc = {
      recordStepBatch: jest.fn().mockResolvedValue('y'),
      submitStep: jest.fn().mockResolvedValue('yb'),
      recordSharedPoolStepBatch: jest.fn().mockResolvedValue('sp'),
      submitSharedPoolStep: jest.fn().mockResolvedValue('spb'),
    };
    service = new FloorEntryService(
      prisma as unknown as PrismaServiceType,
      scan as unknown as FloorScanService,
      batches as unknown as ProductionBatchesService,
      yieldSvc as unknown as MaterialYieldRecipeProductionService,
    );
  });

  describe('quyền (đọc statsStages từ DB mỗi lần)', () => {
    it('không có statsStages, không phải Admin -> 403 câu hợp đồng', async () => {
      await expect(service.getScope('kho')).rejects.toThrow(
        new ForbiddenException(NOT_STATS_ACCOUNT_MESSAGE),
      );
      expect(NOT_STATS_ACCOUNT_MESSAGE).toBe(
        'Tài khoản này không được nhập sản lượng thay công nhân',
      );
    });

    it('tài khoản không có trong DB -> 403', async () => {
      await expect(service.getScope('ghost')).rejects.toThrow(ForbiddenException);
    });

    it('bỏ statsStages thì lần gọi kế tiếp bị 403 ngay (không nhớ đệm)', async () => {
      await expect(service.getScope('tk')).resolves.toBeDefined();
      users.set('tk', account({ statsStages: [] }));
      await expect(service.getScope('tk')).rejects.toThrow(ForbiddenException);
    });

    it('sai tổ -> 403 "Tài khoản không được nhập cho tổ Sơn" (máy / công nhân / danh sách)', async () => {
      const msg = 'Tài khoản không được nhập cho tổ Sơn';
      await expect(
        service.listWorkstations('tk', { workshopId: '3', stage: 'SON' }),
      ).rejects.toThrow(new ForbiddenException(msg));
      await expect(service.listWorkers('tk', { workshopId: '3', stage: 'SON' })).rejects.toThrow(
        msg,
      );
    });

    it('máy tổ Phôi mà tài khoản chỉ có Sơn -> 403 "…tổ Phôi"', async () => {
      await expect(
        service.report(
          'son',
          '11',
          { productionInvoiceId: '1', productionOrderId: '2', workerId: 'w1' },
          'k',
        ),
      ).rejects.toThrow('Tài khoản không được nhập cho tổ Phôi');
      expect(scan.reportForStats).not.toHaveBeenCalled();
    });

    it('công nhân FLOOR_WORKER có statsStages lỡ gán -> coi như không có, 403 câu cũ', async () => {
      users.set('w1', workerRow({ statsStages: ['PHOI'] }));
      await expect(service.getScope('w1')).rejects.toThrow(NOT_STATS_ACCOUNT_MESSAGE);
      await expect(
        service.manualSubmitPieceStep({ id: 'w1', warehouseScope: null }, '8', {} as never),
      ).rejects.toThrow(NOT_STATS_ACCOUNT_MESSAGE);
    });

    it('Admin vào được mọi tổ (Q14)', async () => {
      const scope = await service.getScope('admin');
      expect(scope.isAdmin).toBe(true);
      expect(scope.stages).toEqual(['PHOI', 'HAN', 'SON']);
    });
  });

  describe('scope', () => {
    it('trả tổ của tài khoản + xưởng đang hoạt động kèm công tắc', async () => {
      prisma.workshop.findMany.mockResolvedValue([
        { id: 3n, code: 'PA', name: 'Xưởng Phú An', statsEntryEnabled: true },
        { id: 4n, code: 'PHA', name: 'Xưởng Phước An', statsEntryEnabled: false },
      ]);
      const r = await service.getScope('tk');
      expect(r).toEqual({
        stages: ['PHOI', 'HAN'],
        isAdmin: false,
        workshops: [
          { id: '3', code: 'PA', name: 'Xưởng Phú An', statsEntryEnabled: true },
          { id: '4', code: 'PHA', name: 'Xưởng Phước An', statsEntryEnabled: false },
        ],
      });
      expect(prisma.workshop.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { isActive: true } }),
      );
    });

    it('tài khoản gắn xưởng thì chỉ thấy xưởng của mình', async () => {
      users.set('tk', account({ workshopId: 3n, workshop: { name: 'Xưởng Phú An' } }));
      await service.getScope('tk');
      expect(prisma.workshop.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { isActive: true, id: 3n } }),
      );
    });
  });

  describe('danh sách máy / công nhân', () => {
    it('máy: chỉ máy đang bật kind CUT / STEP / PIECE của tổ; xưởng mặc định gồm cả máy chưa gắn xưởng', async () => {
      prisma.workstation.findMany.mockResolvedValue([
        {
          id: 11n,
          code: 'L1',
          name: 'Laser 1',
          kind: 'CUT',
          stage: 'PHOI',
          processStep: null,
          cutMachineType: 'LASER',
        },
      ]);
      const r = await service.listWorkstations('tk', { workshopId: '3', stage: 'PHOI' });
      expect(r).toEqual([
        {
          id: '11',
          code: 'L1',
          name: 'Laser 1',
          kind: 'CUT',
          stage: 'PHOI',
          processStep: null,
          cutMachineType: 'LASER',
        },
      ]);
      expect(prisma.workstation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            isActive: true,
            stage: 'PHOI',
            kind: { in: ['CUT', 'STEP', 'PIECE'] },
            OR: [{ workshopId: 3n }, { workshopId: null }],
          },
        }),
      );
    });

    it('máy: xưởng không phải mặc định chỉ lấy máy gắn đúng xưởng', async () => {
      prisma.workstation.findMany.mockResolvedValue([]);
      await service.listWorkstations('tk', { workshopId: '9', stage: 'PHOI' });
      expect(prisma.workstation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ OR: [{ workshopId: 9n }] }) as object,
        }),
      );
    });

    it('công nhân: đúng xưởng + tổ, còn hoạt động, KHÔNG lọc lockedUntil / pinPending; xếp theo tên', async () => {
      prisma.user.findMany.mockResolvedValue([
        { id: 'a', username: 'u1', firstName: 'Bình', lastName: 'Lê' },
        { id: 'b', username: 'u2', firstName: 'An', lastName: 'Trần' },
      ]);
      const r = await service.listWorkers('tk', { workshopId: '3', stage: 'PHOI' });
      expect(r).toEqual([
        { id: 'b', fullName: 'Trần An', username: 'u2' },
        { id: 'a', fullName: 'Lê Bình', username: 'u1' },
      ]);
      const where = (prisma.user.findMany.mock.calls[0] as [{ where: UserRow }])[0].where;
      expect(where).toEqual({
        deletedAt: null,
        isActive: true,
        mfgRole: 'PHOI',
        workshopId: 3n,
        roles: { some: { role: { name: 'FLOOR_WORKER' } } },
      });
      expect(JSON.stringify(r)).not.toMatch(/password|pin/i);
    });

    it('xưởng không tồn tại -> 400', async () => {
      workshopRow.isActive = false;
      await expect(service.listWorkers('tk', { workshopId: '3', stage: 'PHOI' })).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('số công nhân chưa gắn xưởng (09/12)', () => {
    it('đếm công nhân đang hoạt động của tổ, chưa gắn xưởng', async () => {
      prisma.user.count.mockResolvedValue(4);
      await expect(service.countUnassignedWorkers('tk', { stage: 'PHOI' })).resolves.toEqual({
        count: 4,
      });
      expect(prisma.user.count).toHaveBeenCalledWith({
        where: {
          deletedAt: null,
          isActive: true,
          mfgRole: 'PHOI',
          workshopId: null,
          roles: { some: { role: { name: 'FLOOR_WORKER' } } },
        },
      });
    });

    it('sai tổ -> 403; tài khoản không phải thống kê -> 403; không đếm', async () => {
      await expect(service.countUnassignedWorkers('tk', { stage: 'SON' })).rejects.toThrow(
        new ForbiddenException('Tài khoản không được nhập cho tổ Sơn'),
      );
      await expect(service.countUnassignedWorkers('kho', { stage: 'PHOI' })).rejects.toThrow(
        ForbiddenException,
      );
      expect(prisma.user.count).not.toHaveBeenCalled();
    });
  });

  describe('ngữ cảnh máy', () => {
    it('xưởng chưa bật -> 400 "Xưởng … chưa bật thống kê nhập thay"', async () => {
      workshopRow.statsEntryEnabled = false;
      await expect(service.getContext('tk', '11', {})).rejects.toThrow(
        new BadRequestException('Xưởng Phú An chưa bật thống kê nhập thay'),
      );
      expect(scan.getContextForStats).not.toHaveBeenCalled();
    });

    it('xưởng bật: gọi getContextForStats với id máy, công nhân, lệnh', async () => {
      const r = await service.getContext('tk', '11', { workerId: 'w1', productionInvoiceId: '7' });
      expect(r).toEqual({ ctx: true });
      expect(scan.getContextForStats).toHaveBeenCalledWith(11n, { workerId: 'w1' }, '7');
    });

    it('máy khu nhận sắt không dùng để nhập -> 400', async () => {
      prisma.workstation.findUnique.mockResolvedValue(machine({ kind: 'STEEL_RECEIVE' }));
      await expect(service.getContext('tk', '11', {})).rejects.toThrow(BadRequestException);
    });

    it('máy đang tắt hoặc không có -> 404', async () => {
      prisma.workstation.findUnique.mockResolvedValue(machine({ isActive: false }));
      await expect(service.getContext('tk', '11', {})).rejects.toThrow('Máy này đang tắt');
      prisma.workstation.findUnique.mockResolvedValue(null);
      await expect(service.getContext('tk', '11', {})).rejects.toThrow(
        'Máy / điểm làm việc không tồn tại',
      );
    });
  });

  describe('POST reports', () => {
    const dto = { productionInvoiceId: '7', productionOrderId: '8', workerId: 'w1' };

    it('thiếu Idempotency-Key -> 400', async () => {
      await expect(service.report('tk', '11', dto, undefined)).rejects.toThrow(
        'Header Idempotency-Key là bắt buộc',
      );
    });

    it('thiếu workerId -> 400 "Chọn công nhân đã làm"', async () => {
      await expect(
        service.report('tk', '11', { ...dto, workerId: undefined }, 'k'),
      ).rejects.toThrow(new BadRequestException('Chọn công nhân đã làm'));
      expect(scan.reportForStats).not.toHaveBeenCalled();
    });

    it('thành công: gọi reportForStats với FloorActor viaStats và ghép entry', async () => {
      const r = await service.report('tk', '11', dto, ' key-1 ');
      expect(scan.reportForStats).toHaveBeenCalledWith(
        11n,
        { enteredById: 'tk', workerId: 'w1', viaStats: true },
        dto,
        'key-1',
      );
      expect(r).toEqual({
        kind: 'CUT',
        floorReportId: '55',
        entry: { floorReportId: '55', workerId: 'w1', workerName: 'Nguyễn An', enteredById: 'tk' },
      });
    });

    it('xưởng chưa bật -> 400, không gọi reportForStats', async () => {
      workshopRow.statsEntryEnabled = false;
      await expect(service.report('tk', '11', dto, 'k')).rejects.toThrow(
        'Xưởng Phú An chưa bật thống kê nhập thay',
      );
      expect(scan.reportForStats).not.toHaveBeenCalled();
    });

    it('Q12: khoá đã ghi thì trả kết quả cũ, không kiểm công tắc / công nhân', async () => {
      workshopRow.statsEntryEnabled = false;
      users.set('w1', workerRow({ isActive: false }));
      prisma.floorReport.findUnique.mockResolvedValue({ id: 55n });
      const r = await service.report('tk', '11', dto, 'k');
      expect(scan.reportForStats).toHaveBeenCalledTimes(1);
      expect(r.entry.workerName).toBe('Nguyễn An');
    });

    it('công nhân khác tổ -> 400 không thuộc tổ Phôi của xưởng', async () => {
      users.set('w1', workerRow({ mfgRole: 'HAN' }));
      await expect(service.report('tk', '11', dto, 'k')).rejects.toThrow(
        new BadRequestException('Công nhân Nguyễn An không thuộc tổ Phôi của xưởng Phú An'),
      );
    });

    it('công nhân xưởng khác hoặc chưa gắn xưởng -> 400 không thuộc', async () => {
      users.set('w1', workerRow({ workshopId: 4n }));
      await expect(service.report('tk', '11', dto, 'k')).rejects.toThrow('không thuộc tổ Phôi');
      users.set('w1', workerRow({ workshopId: null }));
      await expect(service.report('tk', '11', dto, 'k')).rejects.toThrow('không thuộc tổ Phôi');
    });

    it('công nhân bị khoá (isActive = false hoặc đã xoá) -> 400 "đã bị khoá"', async () => {
      users.set('w1', workerRow({ isActive: false }));
      await expect(service.report('tk', '11', dto, 'k')).rejects.toThrow(
        new BadRequestException('Công nhân Nguyễn An đã bị khoá'),
      );
      users.set('w1', workerRow({ deletedAt: new Date() }));
      await expect(service.report('tk', '11', dto, 'k')).rejects.toThrow('đã bị khoá');
    });

    it('lockedUntil còn hạn / pinPending vẫn nhập được', async () => {
      users.set('w1', workerRow({ lockedUntil: new Date(Date.now() + 1e6), pinPending: true }));
      await expect(service.report('tk', '11', dto, 'k')).resolves.toBeDefined();
    });

    it('id không phải công nhân (QLSX) hoặc không tồn tại -> 400, không 500', async () => {
      users.set('w1', workerRow({ roles: [{ role: { name: 'PRODUCTION_MANAGER' } }] }));
      await expect(service.report('tk', '11', dto, 'k')).rejects.toThrow(BadRequestException);
      await expect(service.report('tk', '11', { ...dto, workerId: 'nobody' }, 'k')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('khoá chống trùng dùng cho lần khác -> 422 câu của họ /floor/entry (Q3)', async () => {
      scan.reportForStats.mockRejectedValue(new IdempotencyKeyReusedException());
      await expect(service.report('tk', '11', dto, 'k')).rejects.toThrow(
        StatsEntryKeyReusedException,
      );
      await expect(service.report('tk', '11', dto, 'k')).rejects.toThrow(
        'Mã gửi này đã dùng cho một lần nhập khác',
      );
    });

    it('lỗi khác của đường báo (vd chặn vượt) giữ nguyên, không bị đổi câu', async () => {
      const err = new BadRequestException('lần này báo được tối đa 4');
      scan.reportForStats.mockRejectedValue(err);
      await expect(service.report('tk', '11', dto, 'k')).rejects.toBe(err);
    });
  });

  describe('lần nhập gần đây', () => {
    it('lọc đúng xưởng + tổ, bỏ dòng huỷ, limit mặc định 20', async () => {
      await service.recent('tk', { workshopId: '3', stage: 'PHOI' });
      const arg = (prisma.floorReport.findMany.mock.calls[0] as [Record<string, unknown>])[0];
      expect(arg.take).toBe(20);
      expect(arg.where).toEqual({
        reversalOfId: null,
        workstation: { stage: 'PHOI', OR: [{ workshopId: 3n }, { workshopId: null }] },
      });
    });

    it('dựng dòng: người làm, người nhập, máy, tổng số, tóm tắt', async () => {
      prisma.floorReport.findMany.mockResolvedValue([
        {
          id: 9n,
          kind: 'CUT',
          createdAt: new Date('2026-12-08T03:00:00Z'),
          productionInvoiceId: null,
          workstation: { code: 'L1', name: 'Laser 1' },
          worker: { firstName: 'An', lastName: 'Nguyễn', username: 'cn1' },
          reportedBy: { firstName: 'A', lastName: 'Thống Kê', username: 'tk' },
          lines: [{ qty: 6, segmentSpec: { cutLengthMm: 500 }, piece: null }],
          cutBundle: { productionOrder: { mfgProduct: { factoryCode: 'SKU-1' } } },
          stepBatch: null,
          productionBatch: null,
        },
      ]);
      const r = await service.recent('tk', { workshopId: '3', stage: 'PHOI', limit: 5 });
      expect(r).toEqual([
        {
          floorReportId: '9',
          createdAt: new Date('2026-12-08T03:00:00Z'),
          workerName: 'Nguyễn An',
          enteredByName: 'Thống Kê A',
          workstationName: 'Laser 1',
          lsxCode: null,
          skuCode: 'SKU-1',
          summary: 'Cắt: 500 mm × 6',
          qty: 6,
        },
      ]);
    });
  });

  describe('nhập tay Phôi (/floor/entry/manual/*)', () => {
    const pieceDto = { stage: 'PHOI', pieceId: '5', step: 'CAT', qty: 3, workerId: 'w1' } as never;

    it('TK Sơn (không có tổ Phôi) -> 403 "…tổ Phôi", không gọi service', async () => {
      await expect(
        service.manualRecordPieceStep({ id: 'son', warehouseScope: null }, '8', pieceDto, 'k'),
      ).rejects.toThrow('Tài khoản không được nhập cho tổ Phôi');
      expect(batches.recordPieceStepBatch).not.toHaveBeenCalled();
    });

    it('thủ kho thường (không statsStages) -> 403 câu hợp đồng', async () => {
      await expect(
        service.manualRecordPieceStep({ id: 'kho', warehouseScope: null }, '8', pieceDto, 'k'),
      ).rejects.toThrow(NOT_STATS_ACCOUNT_MESSAGE);
    });

    it('xưởng bật, thiếu workerId -> 400 "Chọn công nhân đã làm"', async () => {
      await expect(
        service.manualRecordPieceStep(
          { id: 'tk', warehouseScope: null },
          '8',
          { ...(pieceDto as object), workerId: undefined } as never,
          'k',
        ),
      ).rejects.toThrow(new BadRequestException('Chọn công nhân đã làm'));
      expect(batches.recordPieceStepBatch).not.toHaveBeenCalled();
    });

    it('xưởng bật: gọi hàm cũ với mfgRole null và actor cả tổ (tham số cuối)', async () => {
      await service.manualRecordPieceStep({ id: 'tk', warehouseScope: null }, '8', pieceDto, 'k');
      expect(batches.recordPieceStepBatch).toHaveBeenCalledWith('8', pieceDto, 'tk', null, 'k', {
        enteredById: 'tk',
        workerId: 'w1',
        viaStats: true,
      });
    });

    // Đổi kỳ vọng (V1, spec mục 6 / AC6): trước đây xưởng tắt vẫn nhập được (actor undefined); nay thống kê không nhập được ở xưởng tắt.
    it('xưởng tắt: 400 "Xưởng … chưa bật thống kê nhập thay", không gọi service', async () => {
      workshopRow.statsEntryEnabled = false;
      const u = { id: 'tk', warehouseScope: null };
      const msg = 'Xưởng Phú An chưa bật thống kê nhập thay';
      await expect(service.manualRecordPieceStep(u, '8', pieceDto, 'k')).rejects.toThrow(msg);
      await expect(service.manualSubmitPieceStep(u, '8', {} as never)).rejects.toThrow(msg);
      await expect(
        service.manualRecordProductionBatch(
          u,
          '8',
          { stage: 'PHOI', workerId: 'w1' } as never,
          'k',
        ),
      ).rejects.toThrow(msg);
      await expect(
        service.manualCreateProductionBatch(u, '8', { stage: 'PHOI' } as never, 'k'),
      ).rejects.toThrow(msg);
      await expect(service.manualFinishProductionBatch(u, '99')).rejects.toThrow(msg);
      await expect(
        service.manualRecordMaterialYieldStep(u, '7', { workerId: 'w1' } as never, 'k'),
      ).rejects.toThrow(msg);
      await expect(service.manualSubmitMaterialYieldStep(u, '7', {} as never)).rejects.toThrow(msg);
      await expect(
        service.manualRecordSharedPool(u, { workshopId: '3', workerId: 'w1' } as never, 'k'),
      ).rejects.toThrow(msg);
      await expect(service.manualSubmitSharedPool(u, { workshopId: '3' } as never)).rejects.toThrow(
        msg,
      );
      expect(batches.recordPieceStepBatch).not.toHaveBeenCalled();
      expect(yieldSvc.recordSharedPoolStepBatch).not.toHaveBeenCalled();
    });

    it('tài khoản gắn xưởng A nhập lệnh xưởng B -> 403, không gọi service', async () => {
      users.set('tk', account({ workshopId: 9n, workshop: { name: 'Xưởng A' } }));
      const u = { id: 'tk', warehouseScope: null };
      await expect(service.manualRecordPieceStep(u, '8', pieceDto, 'k')).rejects.toThrow(
        'Tài khoản chỉ được nhập cho Xưởng A',
      );
      await expect(service.manualSubmitMaterialYieldStep(u, '7', {} as never)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(
        service.manualRecordSharedPool(u, { workshopId: '3', workerId: 'w1' } as never, 'k'),
      ).rejects.toThrow(ForbiddenException);
      expect(batches.recordPieceStepBatch).not.toHaveBeenCalled();
    });

    it('chân nhôm / tồn chung thiếu workerId -> 400 "Chọn công nhân đã làm"', async () => {
      const u = { id: 'tk', warehouseScope: null };
      await expect(
        service.manualRecordMaterialYieldStep(u, '7', { recipeId: '9' } as never, 'k'),
      ).rejects.toThrow('Chọn công nhân đã làm');
      await expect(
        service.manualRecordSharedPool(u, { recipeId: '9', workshopId: '3' } as never, 'k'),
      ).rejects.toThrow('Chọn công nhân đã làm');
      expect(yieldSvc.recordStepBatch).not.toHaveBeenCalled();
    });

    it('kết thúc lô: lô không thuộc tổ Phôi -> 400 "Nhập tay ở màn này chỉ áp dụng cho tổ Phôi"', async () => {
      prisma.productionBatch.findUnique.mockResolvedValue({ stage: 'HAN', productionOrderId: 8n });
      await expect(
        service.manualFinishProductionBatch({ id: 'tk', warehouseScope: null }, '99'),
      ).rejects.toThrow('Nhập tay ở màn này chỉ áp dụng cho tổ Phôi');
      expect(batches.finishProductionBatch).not.toHaveBeenCalled();
    });

    it('piece-step: thiếu Idempotency-Key -> 400', async () => {
      await expect(
        service.manualRecordPieceStep({ id: 'tk', warehouseScope: null }, '8', pieceDto, undefined),
      ).rejects.toThrow(MISSING_KEY_MESSAGE);
    });

    it('Lưu đợt / chân nhôm / tồn chung: thiếu Idempotency-Key (hoặc chỉ khoảng trắng) -> 400, không ghi', async () => {
      const u = { id: 'tk', warehouseScope: null };
      for (const key of [undefined, '', '   ']) {
        await expect(
          service.manualRecordProductionBatch(
            u,
            '8',
            { stage: 'PHOI', pieceId: '5', qty: 2, workerId: 'w1' } as never,
            key,
          ),
        ).rejects.toThrow(new BadRequestException(MISSING_KEY_MESSAGE));
        await expect(
          service.manualRecordMaterialYieldStep(
            u,
            '7',
            { recipeId: '9', workerId: 'w1' } as never,
            key,
          ),
        ).rejects.toThrow(new BadRequestException(MISSING_KEY_MESSAGE));
        await expect(
          service.manualRecordSharedPool(
            u,
            { recipeId: '9', workshopId: '3', workerId: 'w1' } as never,
            key,
          ),
        ).rejects.toThrow(new BadRequestException(MISSING_KEY_MESSAGE));
      }
      expect(batches.recordProductionBatch).not.toHaveBeenCalled();
      expect(yieldSvc.recordStepBatch).not.toHaveBeenCalled();
      expect(yieldSvc.recordSharedPoolStepBatch).not.toHaveBeenCalled();
    });

    it('Lưu đợt: chỉ stage PHOI; có actor ở tham số cuối (sau ctx)', async () => {
      const dto = { stage: 'PHOI', pieceId: '5', qty: 2, workerId: 'w1' } as never;
      await service.manualRecordProductionBatch({ id: 'tk', warehouseScope: null }, '8', dto, 'k');
      expect(batches.recordProductionBatch).toHaveBeenCalledWith(
        '8',
        dto,
        'tk',
        null,
        'k',
        undefined,
        { enteredById: 'tk', workerId: 'w1', viaStats: true },
      );
      await expect(
        service.manualRecordProductionBatch(
          { id: 'tk', warehouseScope: null },
          '8',
          { stage: 'HAN', pieceId: '5', qty: 2 } as never,
          'k',
        ),
      ).rejects.toThrow('chỉ áp dụng cho tổ Phôi');
    });

    it('gửi KCS / kết thúc chỉ kiểm quyền, không cần công nhân', async () => {
      await service.manualSubmitPieceStep({ id: 'tk', warehouseScope: null }, '8', {
        pieceId: '5',
        step: 'CAT',
      } as never);
      expect(batches.submitPieceStep).toHaveBeenCalledWith(
        '8',
        { pieceId: '5', step: 'CAT' },
        'tk',
        null,
      );
      await service.manualFinishProductionBatch({ id: 'tk', warehouseScope: 'phoi' }, '99');
      expect(batches.finishProductionBatch).toHaveBeenCalledWith('99', 'tk', null, 'phoi');
    });

    it('chân nhôm / tồn chung: chuyển thẳng cho service Phôi với mfgRole null (service tự kiểm người làm)', async () => {
      const u = { id: 'admin', warehouseScope: null };
      await service.manualRecordMaterialYieldStep(
        u,
        '7',
        { recipeId: '9', workerId: 'w1' } as never,
        'k',
      );
      expect(yieldSvc.recordStepBatch).toHaveBeenCalledWith(
        '7',
        { recipeId: '9', workerId: 'w1' },
        'admin',
        null,
        'k',
      );
      await service.manualRecordSharedPool(
        u,
        { recipeId: '9', workshopId: '3', workerId: 'w1' } as never,
        'k2',
      );
      expect(yieldSvc.recordSharedPoolStepBatch).toHaveBeenCalledWith(
        { recipeId: '9', workshopId: '3', workerId: 'w1' },
        'admin',
        null,
        'k2',
      );
      await expect(
        service.manualSubmitSharedPool({ id: 'son', warehouseScope: null }, {} as never),
      ).rejects.toThrow('Tài khoản không được nhập cho tổ Phôi');
    });
  });
});
