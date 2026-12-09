import { steelReceiveExemptPiWhere } from '../../common/utils/floor-gate.util';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { ProductionBatchesService } from '../production-batches/production-batches.service';
import { SteelIssuesService } from '../steel-issues/steel-issues.service';
import { CutAllocationService } from './cut-allocation.service';
import { FloorScanService } from './floor-scan.service';
import type { FloorStageService } from './floor-stage.service';
import type { AuthenticatedUser } from '../../common/interfaces/jwt-payload.interface';
import type { PieceCapInfo, StageHandoverService } from '../stage-handover/stage-handover.service';

const worker = (mfgRole: string): AuthenticatedUser => ({
  id: 'cn-1',
  username: 'phoi.a',
  email: null,
  roles: ['FLOOR_WORKER'],
  permissions: [],
  mfgRole,
  warehouseScope: 'phoi-son-han',
});

const stagePi = (id: bigint, code: string, over: Partial<Record<string, unknown>> = {}) => ({
  productionInvoiceId: id,
  code,
  deadline: null,
  missingPieces: 0,
  ...over,
});

const laser = {
  id: 1n,
  code: 'LASER-01',
  name: 'Máy laser 1',
  stage: 'PHOI',
  kind: 'CUT',
  processStep: null,
  qrToken: 'tok',
  isActive: true,
};

/** Đối số đầu tiên của lần gọi đầu tiên của một jest.Mock - có kiểu rõ ràng để assert không phải dùng `any`. */
const firstArg = <T = unknown>(mock: jest.Mock): T => (mock.mock.calls as unknown[][])[0][0] as T;

/** Dòng PI mà mock `productionInvoiceItem.findMany` trả (mỗi test có thể đổi). */
let piItemRows: { productionInvoiceId: bigint; workshopId: bigint | null }[] = [];
const filterPiItems = (args: {
  where: { productionInvoiceId: { in: bigint[] }; workshopId?: { not: null } };
}) =>
  Promise.resolve(
    piItemRows.filter(
      (r) =>
        args.where.productionInvoiceId.in.includes(r.productionInvoiceId) &&
        (args.where.workshopId?.not !== null || r.workshopId !== null),
    ),
  );

describe('FloorScanService', () => {
  let prisma: {
    workstation: { findUnique: jest.Mock };
    warehouse: { findUnique: jest.Mock };
    workshop: { findFirst: jest.Mock; findUnique: jest.Mock };
    user: { findUnique: jest.Mock };
    productionOrder: { findMany: jest.Mock; findFirst: jest.Mock };
    productionInvoice: { findUniqueOrThrow: jest.Mock };
    productionBatch: { groupBy: jest.Mock };
    steelIssue: { findMany: jest.Mock; groupBy: jest.Mock; findUnique: jest.Mock };
    productionInvoiceItem: { findMany: jest.Mock };
    floorReport: { findMany: jest.Mock; findUnique: jest.Mock };
    pieceStepBatch: { findMany: jest.Mock };
    materialYieldStepBatch: { findMany: jest.Mock };
    bomPiece: { findMany: jest.Mock };
  };
  let steelIssues: {
    recordCutBatch: jest.Mock;
    recordStepBatch: jest.Mock;
    receive: jest.Mock;
    getPhoiProgress: jest.Mock;
    getStepProgress: jest.Mock;
  };
  let productionBatches: { recordProductionBatch: jest.Mock; getBatchPlanBatch: jest.Mock };
  let cutAllocation: { getMachineWork: jest.Mock; getWorkshopAllocationPis: jest.Mock };
  let stages: { listReportablePis: jest.Mock };
  let service: FloorScanService;

  const cutDto = {
    productionInvoiceId: '45',
    productionOrderId: '41',
    materialId: '7',
    segments: [{ segmentSpecId: '63', qty: 5 }],
  };

  beforeEach(() => {
    // Mặc định: PI 45 thuộc xưởng Phú An (id 1) - trùng xưởng mặc định của máy chưa gắn xưởng.
    piItemRows = [{ productionInvoiceId: 45n, workshopId: 1n }];
    prisma = {
      workstation: { findUnique: jest.fn().mockResolvedValue(laser) },
      // Máy chưa gắn xưởng -> xưởng mặc định = xưởng của kho gốc 'phoi-son-han' (Phú An, id 1).
      warehouse: { findUnique: jest.fn().mockResolvedValue({ workshopId: 1n }) },
      workshop: {
        findFirst: jest.fn().mockResolvedValue({ id: 1n }),
        // Gói 2: công tắc thống kê nhập của xưởng - mặc định TẮT (xưởng nào cũng vậy).
        findUnique: jest.fn().mockResolvedValue({ name: 'Phú An', statsEntryEnabled: false }),
      },
      // Gói 2: công nhân chưa gắn xưởng (chỉ xét xưởng của máy).
      user: { findUnique: jest.fn().mockResolvedValue({ workshopId: null }) },
      productionOrder: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
      productionInvoice: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 45n, code: 'PI-45' }),
      },
      productionBatch: { groupBy: jest.fn().mockResolvedValue([]) },
      steelIssue: {
        findMany: jest.fn().mockResolvedValue([]),
        groupBy: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue({ productionInvoiceId: 45n }),
      },
      // Mock tôn trọng điều kiện lọc (PI trong danh sách, có xưởng) để bắt lỗi truy vấn sai PI.
      productionInvoiceItem: { findMany: jest.fn().mockImplementation(filterPiItems) },
      pieceStepBatch: { findMany: jest.fn().mockResolvedValue([]) },
      materialYieldStepBatch: { findMany: jest.fn().mockResolvedValue([]) },
      floorReport: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
      },
      bomPiece: { findMany: jest.fn().mockResolvedValue([]) },
    };
    steelIssues = {
      recordCutBatch: jest.fn().mockResolvedValue({ id: '52' }),
      recordStepBatch: jest.fn().mockResolvedValue({ id: '9' }),
      receive: jest.fn(),
      getPhoiProgress: jest.fn().mockResolvedValue([]),
      getStepProgress: jest.fn().mockResolvedValue([]),
    };
    productionBatches = {
      recordProductionBatch: jest.fn().mockResolvedValue({ id: '106' }),
      getBatchPlanBatch: jest.fn().mockResolvedValue({}),
    };
    cutAllocation = {
      // Mặc định: lệnh 45 nằm trong bảng chia (máy cắt: dòng của chính máy; máy khác: mọi máy cắt cùng xưởng).
      getMachineWork: jest.fn().mockResolvedValue({
        rows: [
          {
            id: '1',
            seq: 1,
            productionInvoiceId: '45',
            piCode: 'PI-45',
            barCount: 10,
            barsDoneEst: 0,
          },
        ],
      }),
      getWorkshopAllocationPis: jest
        .fn()
        .mockResolvedValue([{ productionInvoiceId: '45', code: 'PI-45' }]),
    };
    // Mặc định: lệnh 45 là lệnh duy nhất tổ Hàn / Sơn làm được.
    stages = { listReportablePis: jest.fn().mockResolvedValue([stagePi(45n, 'PI-45')]) };
    service = new FloorScanService(
      prisma as unknown as PrismaServiceType,
      steelIssues as unknown as SteelIssuesService,
      productionBatches as unknown as ProductionBatchesService,
      cutAllocation as unknown as CutAllocationService,
      stages as unknown as FloorStageService,
    );
  });

  describe('xưởng của máy + tập lệnh Hàn / Sơn (D2, 23/11/2026)', () => {
    const hanMachine = { ...laser, id: 2n, stage: 'HAN', kind: 'PIECE' };

    it('máy chưa gắn xưởng: tập lệnh Hàn tính theo xưởng mặc định', async () => {
      prisma.workstation.findUnique.mockResolvedValue(hanMachine);
      await service.getContext('tok', worker('HAN'));
      expect(stages.listReportablePis).toHaveBeenCalledWith('HAN', 1n);
    });

    it('máy Sơn: gọi tập lệnh với xưởng của MÁY (tập lệnh tự lọc theo nơi sơn của lệnh)', async () => {
      prisma.workstation.findUnique.mockResolvedValue({
        ...laser,
        id: 8n,
        stage: 'SON',
        kind: 'PIECE',
        workshopId: 2n,
      });
      await service.getContext('tok', worker('SON'));
      expect(stages.listReportablePis).toHaveBeenCalledWith('SON', 2n);
      expect(prisma.warehouse.findUnique).not.toHaveBeenCalled();
    });

    it('Phôi: không gọi tập lệnh Hàn / Sơn, stagePis rỗng', async () => {
      const ctx = await service.getContext('tok', worker('PHOI'));
      expect(stages.listReportablePis).not.toHaveBeenCalled();
      expect(ctx).toMatchObject({ stagePis: [], runningPi: null, reworkPis: [] });
    });

    it('Hàn: lệnh ngoài tập -> 409 đúng câu D5 (không nhắc "Chuyển PI tiếp"), không gọi hàm báo', async () => {
      prisma.workstation.findUnique.mockResolvedValue(hanMachine);
      stages.listReportablePis.mockResolvedValue([]);
      const err = await service
        .report('tok', worker('HAN'), { ...cutDto, productionInvoiceId: '45' }, 'k')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as Error).message).toBe(
        'Lệnh này chưa làm được ở tổ Hàn của xưởng này (chưa có mảnh Phôi đạt KCS, hoặc đã đủ số / đã kết thúc). Tải lại màn để xem lệnh làm được.',
      );
      expect(stages.listReportablePis).toHaveBeenCalledWith('HAN', 1n, [45n]);
      expect(productionBatches.recordProductionBatch).not.toHaveBeenCalled();
    });

    it('Sơn: câu 409 nói "khung Hàn"', async () => {
      prisma.workstation.findUnique.mockResolvedValue({ ...hanMachine, stage: 'SON' });
      stages.listReportablePis.mockResolvedValue([]);
      await expect(
        service.report('tok', worker('SON'), { ...cutDto, productionInvoiceId: '45' }, 'k'),
      ).rejects.toThrow(/tổ Sơn .*chưa có khung Hàn đạt KCS/);
    });

    it('Phôi: lệnh ngoài bảng chia -> 409 "của xưởng này"', async () => {
      cutAllocation.getMachineWork.mockResolvedValue({ rows: [] });
      await expect(
        service.report('tok', worker('PHOI'), { ...cutDto, productionInvoiceId: '45' }, 'k'),
      ).rejects.toThrow(/của xưởng này/);
      expect(steelIssues.recordCutBatch).not.toHaveBeenCalled();
    });
  });

  describe('machineWork của máy cắt (đợt C0)', () => {
    const rows = [{ id: '5', seq: 1 }];

    it('máy CUT: có machineWork trong mọi trường hợp (có PI đang chạy / chưa có PI / xem PI bù lỗi)', async () => {
      cutAllocation.getMachineWork.mockResolvedValue({ rows });

      const withPi = await service.getContext('tok', worker('PHOI'));
      expect(withPi).toMatchObject({ machineWork: { rows } });
      expect(cutAllocation.getMachineWork).toHaveBeenCalledWith(1n);

      const noPi = await service.getContext('tok', worker('PHOI'));
      expect(noPi).toMatchObject({ pi: null, machineWork: { rows } });
    });

    it('máy không phải CUT: không có field machineWork', async () => {
      prisma.workstation.findUnique.mockResolvedValue({
        ...laser,
        id: 3n,
        kind: 'STEP',
        processStep: 'UON',
      });
      const ctx = await service.getContext('tok', worker('PHOI'));
      expect(ctx).not.toHaveProperty('machineWork');
      expect(cutAllocation.getMachineWork).not.toHaveBeenCalled();
    });

    it('dựng việc máy lỗi: chỉ log, trả rows rỗng, màn quét vẫn mở được', async () => {
      cutAllocation.getMachineWork.mockRejectedValue(new Error('boom'));
      const ctx = await service.getContext('tok', worker('PHOI'));
      expect(ctx).toMatchObject({ machineWork: { rows: [] } });
    });
  });

  describe('báo theo bảng chia máy cắt (đợt C2)', () => {
    const row = (
      id: string,
      seq: number,
      piId: string,
      code: string,
      barCount: number,
      done: number,
    ) => ({
      id,
      seq,
      productionInvoiceId: piId,
      piCode: code,
      barCount,
      barsDoneEst: done,
    });
    const stepMachine = { ...laser, id: 3n, kind: 'STEP', processStep: 'UON', workshopId: 1n };

    it('máy CUT: allocationPis = lệnh có dòng chia trên chính máy (theo seq), không trùng; machineWork giữ ước tiến độ', async () => {
      cutAllocation.getMachineWork.mockResolvedValue({
        rows: [
          row('9', 2, '60', 'PI-60', 4, 0),
          row('8', 1, '45', 'PI-45', 4, 4),
          row('7', 3, '60', 'PI-60', 2, 0),
        ],
        barsDoneEst: 4,
        barsLeftEst: 6,
        status: 'LOW',
      });
      const ctx = await service.getContext('tok', worker('PHOI'));
      expect(ctx).toMatchObject({
        allocationPis: [
          { productionInvoiceId: '45', code: 'PI-45' },
          { productionInvoiceId: '60', code: 'PI-60' },
        ],
        machineWork: { barsDoneEst: 4, barsLeftEst: 6, status: 'LOW' },
      });
    });

    it('máy CUT: mặc định chọn lệnh của dòng đầu tiên còn cây (dù không phải lệnh đang chạy)', async () => {
      cutAllocation.getMachineWork.mockResolvedValue({
        rows: [row('8', 1, '45', 'PI-45', 4, 4), row('9', 2, '60', 'PI-60', 4, 1)],
        barsDoneEst: 5,
        barsLeftEst: 3,
        status: 'LOW',
      });
      prisma.productionInvoice.findUniqueOrThrow.mockResolvedValue({ id: 60n, code: 'PI-60' });
      const ctx = (await service.getContext('tok', worker('PHOI'))) as { pi: { code: string } };
      expect(ctx.pi.code).toBe('PI-60');
      expect(
        firstArg<{ where: { id: bigint } }>(prisma.productionInvoice.findUniqueOrThrow).where.id,
      ).toBe(60n);
    });

    it('máy CUT: mọi dòng đã xong -> không chọn sẵn lệnh nào (pi null), allocationPis vẫn có lệnh', async () => {
      cutAllocation.getMachineWork.mockResolvedValue({
        rows: [row('8', 1, '60', 'PI-60', 4, 4)],
        barsDoneEst: 4,
        barsLeftEst: 0,
        status: 'IDLE',
      });
      const ctx = (await service.getContext('tok', worker('PHOI'))) as {
        pi: unknown;
        allocationPis: unknown[];
      };
      expect(ctx.pi).toBeNull();
      expect(ctx.allocationPis).toEqual([{ productionInvoiceId: '60', code: 'PI-60' }]);
    });

    it('máy STEP tổ Phôi: lấy lệnh của bảng chia theo xưởng của máy; mặc định = lệnh đầu bảng chia', async () => {
      prisma.workstation.findUnique.mockResolvedValue(stepMachine);
      cutAllocation.getWorkshopAllocationPis.mockResolvedValue([
        { productionInvoiceId: '60', code: 'PI-60' },
      ]);
      prisma.productionInvoice.findUniqueOrThrow.mockResolvedValue({ id: 60n, code: 'PI-60' });
      const ctx = (await service.getContext('tok', worker('PHOI'))) as {
        pi: { code: string };
        allocationPis: unknown[];
      };
      expect(cutAllocation.getWorkshopAllocationPis).toHaveBeenCalledWith(1n);
      expect(ctx.allocationPis).toEqual([{ productionInvoiceId: '60', code: 'PI-60' }]);
      expect(ctx.pi.code).toBe('PI-60');
    });

    it('máy STEP tổ Phôi: mặc định lấy lệnh đầu của bảng chia (lần 2)', async () => {
      prisma.workstation.findUnique.mockResolvedValue(stepMachine);
      cutAllocation.getWorkshopAllocationPis.mockResolvedValue([
        { productionInvoiceId: '60', code: 'PI-60' },
      ]);
      prisma.productionInvoice.findUniqueOrThrow.mockResolvedValue({ id: 60n, code: 'PI-60' });
      const ctx = (await service.getContext('tok', worker('PHOI'))) as { pi: { code: string } };
      expect(ctx.pi.code).toBe('PI-60');
    });

    it('máy tổ khác (Hàn): allocationPis rỗng và không gọi bảng chia', async () => {
      prisma.workstation.findUnique.mockResolvedValue({
        ...laser,
        id: 2n,
        stage: 'HAN',
        kind: 'PIECE',
      });
      const ctx = await service.getContext('tok', worker('HAN'));
      expect(ctx).toMatchObject({ allocationPis: [] });
      expect(cutAllocation.getWorkshopAllocationPis).not.toHaveBeenCalled();
      expect(cutAllocation.getMachineWork).not.toHaveBeenCalled();
    });

    it('báo được lệnh có dòng chia trên máy (không phải lệnh đang chạy)', async () => {
      cutAllocation.getMachineWork.mockResolvedValue({
        rows: [row('9', 1, '60', 'PI-60', 4, 0)],
        barsDoneEst: 0,
        barsLeftEst: 4,
        status: 'LOW',
      });
      prisma.steelIssue.findMany.mockResolvedValue([{ id: 7n, bundles: [] }]);
      await service.report('tok', worker('PHOI'), { ...cutDto, productionInvoiceId: '60' }, 'k');
      expect(steelIssues.recordCutBatch).toHaveBeenCalled();
    });

    it('báo lệnh ngoài hàng đợi và ngoài bảng chia -> 409, không gọi hàm báo', async () => {
      cutAllocation.getMachineWork.mockResolvedValue({
        rows: [row('9', 1, '60', 'PI-60', 4, 0)],
        barsDoneEst: 0,
        barsLeftEst: 4,
        status: 'LOW',
      });
      await expect(
        service.report('tok', worker('PHOI'), { ...cutDto, productionInvoiceId: '99' }, 'k'),
      ).rejects.toThrow(/của xưởng này/);
      expect(steelIssues.recordCutBatch).not.toHaveBeenCalled();
    });

    it('máy STEP tổ Phôi báo được lệnh của bảng chia xưởng', async () => {
      prisma.workstation.findUnique.mockResolvedValue(stepMachine);
      cutAllocation.getWorkshopAllocationPis.mockResolvedValue([
        { productionInvoiceId: '60', code: 'PI-60' },
      ]);
      await service.report('tok', worker('PHOI'), { ...cutDto, productionInvoiceId: '60' }, 'k');
      expect(steelIssues.recordStepBatch).toHaveBeenCalled();
    });
  });

  it('mã không tồn tại (tem cũ sau khi đổi mã QR) -> 404 "Mã QR không còn dùng"', async () => {
    prisma.workstation.findUnique.mockResolvedValue(null);
    await expect(service.getContext('tok', worker('PHOI'))).rejects.toThrow(NotFoundException);
    await expect(service.getContext('tok', worker('PHOI'))).rejects.toThrow(
      'Mã QR không còn dùng - báo QLSX in lại tem',
    );
  });

  it('máy đang tắt (isActive=false) -> 404 "Máy này đang tắt", không phải câu in lại tem', async () => {
    prisma.workstation.findUnique.mockResolvedValue({ ...laser, isActive: false });
    await expect(service.getContext('tok', worker('PHOI'))).rejects.toThrow(NotFoundException);
    await expect(service.getContext('tok', worker('PHOI'))).rejects.toThrow(
      'Máy này đang tắt - báo QLSX bật lại máy ở “Máy & tem QR”',
    );
  });

  it('công nhân tổ khác quét mã máy Phôi -> 403', async () => {
    await expect(service.getContext('tok', worker('HAN'))).rejects.toThrow(ForbiddenException);
  });

  it('báo bắt buộc có Idempotency-Key (điện thoại gửi lại khi mất sóng)', async () => {
    await expect(service.report('tok', worker('PHOI'), cutDto, undefined)).rejects.toThrow(
      BadRequestException,
    );
  });

  it('Phôi: lệnh không có trong bảng chia -> 409, không gọi hàm báo', async () => {
    await expect(
      service.report('tok', worker('PHOI'), { ...cutDto, productionInvoiceId: '99' }, 'k'),
    ).rejects.toThrow(ConflictException);
    expect(steelIssues.recordCutBatch).not.toHaveBeenCalled();
  });

  it('CUT: ưu tiên lần giao đang giữ đợt CUTTING của mình, ghi máy vào sổ', async () => {
    prisma.steelIssue.findMany.mockResolvedValue([
      { id: 40n, bundles: [] },
      { id: 43n, bundles: [{ id: 52n }] },
    ]);

    await service.report('tok', worker('PHOI'), cutDto, 'k-1');

    expect(steelIssues.recordCutBatch).toHaveBeenCalledWith(
      '43',
      { productionOrderId: '41', segments: cutDto.segments },
      'cn-1',
      'k-1',
      { workstationId: 1n },
      undefined,
    );
  });

  it('CUT: loại sắt chưa có lần giao nào đã nhận -> 409, nhắc quét mã khu nhận sắt', async () => {
    prisma.steelIssue.findMany.mockResolvedValue([]);
    await expect(service.report('tok', worker('PHOI'), cutDto, 'k')).rejects.toThrow(
      /khu nhận sắt/,
    );
  });

  it('PIECE (Hàn): báo số mảnh qua recordProductionBatch với stage của máy', async () => {
    prisma.workstation.findUnique.mockResolvedValue({
      ...laser,
      id: 2n,
      stage: 'HAN',
      kind: 'PIECE',
    });
    prisma.productionOrder.findFirst.mockResolvedValue({ id: 41n });

    await service.report(
      'tok',
      worker('HAN'),
      { productionInvoiceId: '45', productionOrderId: '41', pieceId: '73', qty: 4 },
      'k-h',
    );

    expect(productionBatches.recordProductionBatch).toHaveBeenCalledWith(
      '41',
      { pieceId: '73', qty: 4, stage: 'HAN' },
      'cn-1',
      'HAN',
      'k-h',
      { workstationId: 2n },
      undefined,
    );
  });

  it('mã khu nhận sắt không dùng để báo cắt; mã máy cắt không dùng để nhận sắt', async () => {
    prisma.workstation.findUnique.mockResolvedValue({ ...laser, kind: 'STEEL_RECEIVE' });
    await expect(service.report('tok', worker('PHOI'), cutDto, 'k')).rejects.toThrow(
      BadRequestException,
    );
    prisma.workstation.findUnique.mockResolvedValue(laser);
    await expect(service.receiveSteel('tok', worker('PHOI'), '43', 11)).rejects.toThrow(
      ForbiddenException,
    );
    expect(steelIssues.receive).not.toHaveBeenCalled();
  });

  // ─── báo: các nhánh còn lại ───────────────────────────────────────────────────

  describe('report() - nhánh công đoạn phụ, kiểm đầu vào, chọn lần giao sắt', () => {
    type ReportDto = Parameters<FloorScanService['report']>[2];
    const dtoOf = (o: object) => o as ReportDto;
    const stepWs = { ...laser, id: 3n, kind: 'STEP', processStep: 'UON' };
    const pieceWs = { ...laser, id: 2n, stage: 'HAN', kind: 'PIECE' };

    it('STEP: báo qua recordStepBatch với công đoạn của máy, ghi máy vào sổ, không đụng đợt cắt', async () => {
      prisma.workstation.findUnique.mockResolvedValue(stepWs);

      const res = await service.report('tok', worker('PHOI'), cutDto, 'k-s');

      expect(steelIssues.recordStepBatch).toHaveBeenCalledWith(
        '45',
        { materialId: '7', step: 'UON', productionOrderId: '41', segments: cutDto.segments },
        'cn-1',
        'k-s',
        { workstationId: 3n },
        undefined,
      );
      expect(res).toEqual({ kind: 'STEP', stepBatch: { id: '9' } });
      expect(steelIssues.recordCutBatch).not.toHaveBeenCalled();
    });

    it.each([
      ['thiếu loại sắt', { ...cutDto, materialId: undefined }],
      ['không có đoạn nào', { ...cutDto, segments: [] }],
      ['không gửi danh sách đoạn', { ...cutDto, segments: undefined }],
    ])('CUT: %s -> 400, không gọi hàm báo', async (_label, dto) => {
      await expect(service.report('tok', worker('PHOI'), dtoOf(dto), 'k')).rejects.toThrow(
        BadRequestException,
      );
      expect(steelIssues.recordCutBatch).not.toHaveBeenCalled();
    });

    it('STEP cũng bị chặn khi thiếu đoạn (cùng kiểm với CUT)', async () => {
      prisma.workstation.findUnique.mockResolvedValue(stepWs);
      await expect(
        service.report('tok', worker('PHOI'), dtoOf({ ...cutDto, segments: [] }), 'k'),
      ).rejects.toThrow(BadRequestException);
      expect(steelIssues.recordStepBatch).not.toHaveBeenCalled();
    });

    it.each([
      ['thiếu mảnh', { productionInvoiceId: '45', productionOrderId: '41', qty: 4 }],
      ['thiếu số mảnh', { productionInvoiceId: '45', productionOrderId: '41', pieceId: '73' }],
      [
        'số mảnh bằng 0',
        { productionInvoiceId: '45', productionOrderId: '41', pieceId: '73', qty: 0 },
      ],
    ])('PIECE: %s -> 400, không gọi hàm báo', async (_label, dto) => {
      prisma.workstation.findUnique.mockResolvedValue(pieceWs);
      await expect(service.report('tok', worker('HAN'), dtoOf(dto), 'k')).rejects.toThrow(
        BadRequestException,
      );
      expect(productionBatches.recordProductionBatch).not.toHaveBeenCalled();
    });

    it('PIECE: SKU không thuộc PI đang báo -> 400 "SKU không thuộc PI này", không gọi hàm báo', async () => {
      prisma.workstation.findUnique.mockResolvedValue(pieceWs);
      prisma.productionOrder.findFirst.mockResolvedValue(null);

      await expect(
        service.report(
          'tok',
          worker('HAN'),
          dtoOf({ productionInvoiceId: '45', productionOrderId: '41', pieceId: '73', qty: 4 }),
          'k',
        ),
      ).rejects.toThrow(/SKU không thuộc PI này/);
      expect(productionBatches.recordProductionBatch).not.toHaveBeenCalled();
      expect(prisma.productionOrder.findFirst).toHaveBeenCalledWith({
        where: { id: 41n, productionInvoiceItem: { productionInvoiceId: 45n } },
        select: { id: true },
      });
    });

    it('CUT: không lần giao nào đang giữ đợt CUTTING của mình -> chọn lần giao đã nhận sớm nhất (id nhỏ nhất)', async () => {
      prisma.steelIssue.findMany.mockResolvedValue([
        { id: 40n, bundles: [] },
        { id: 43n, bundles: [] },
      ]);

      await service.report('tok', worker('PHOI'), cutDto, 'k');

      expect(firstArg<string>(steelIssues.recordCutBatch)).toBe('40');
    });

    it('CUT: chỉ xét lần giao ĐÃ NHẬN của đúng PI + loại sắt; đợt đang cắt phải của SKU này và của mình hoặc chưa ai mở', async () => {
      prisma.steelIssue.findMany.mockResolvedValue([{ id: 40n, bundles: [] }]);

      await service.report('tok', worker('PHOI'), cutDto, 'k');

      expect(prisma.steelIssue.findMany).toHaveBeenCalledWith({
        where: { productionInvoiceId: 45n, materialId: 7n, status: { not: 'ISSUED' } },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          bundles: {
            where: {
              status: 'CUTTING',
              productionOrderId: 41n,
              // Gói 2: đường riêng không lấy đợt cả tổ.
              isTeam: false,
              OR: [{ openedById: 'cn-1' }, { openedById: null }],
            },
            select: { id: true },
          },
        },
      });
    });

    it('id PI/loại sắt/SKU không phải số -> bị chặn trước khi chạm DB (không báo nhầm bằng id rác)', async () => {
      await expect(
        service.report('tok', worker('PHOI'), dtoOf({ ...cutDto, materialId: 'abc' }), 'k'),
      ).rejects.toThrow();
      expect(prisma.steelIssue.findMany).not.toHaveBeenCalled();
      expect(steelIssues.recordCutBatch).not.toHaveBeenCalled();
    });
  });

  describe('receiveSteel()', () => {
    const MSG = 'Nhận sắt đã chuyển sang người thống kê làm ở mục Nhập sản lượng';

    it.each(['PHOI', 'HAN'])(
      '09/12: quét tem Khu nhận sắt (tổ %s) luôn 403 đúng câu, không nhận, không đọc máy',
      async (stage) => {
        prisma.workstation.findUnique.mockResolvedValue({ ...laser, kind: 'STEEL_RECEIVE' });
        await expect(service.receiveSteel('tok', worker(stage), '43', 11)).rejects.toThrow(
          new ForbiddenException(MSG),
        );
        expect(steelIssues.receive).not.toHaveBeenCalled();
        expect(prisma.workstation.findUnique).not.toHaveBeenCalled();
      },
    );
  });

  // ─── quét mã: dữ liệu màn hình công nhân ──────────────────────────────────────

  describe('getContext()', () => {
    const order = {
      id: 41n,
      poNumber: 'PO-1',
      quantity: 10,
      floorStage: 'ACTIVE',
      mfgProduct: { name: 'Khung A', factoryCode: 'SKU-A' },
    };
    const progress = (extra: object = {}) => [
      {
        materialId: '7',
        materialCode: 'S7',
        materialName: 'Sắt 7',
        segments: [
          {
            segmentSpecId: '63',
            cutLengthMm: 500,
            required: 20,
            baseRequired: 20,
            extraNeed: 0,
            done: 5,
            shortQty: 0,
            reportedQty: 5,
            maxNow: 15,
            physicalLeft: null,
            byOrder: [
              {
                productionOrderId: '41',
                required: 20,
                baseRequired: 20,
                extraNeed: 0,
                done: 5,
                shortQty: 0,
                reportedQty: 5,
                maxNow: 15,
                physicalLeft: null,
                ignored: 'x',
              },
            ],
            ...extra,
          },
        ],
      },
      { materialId: '8', materialCode: 'S8', materialName: 'Sắt 8', segments: [] },
    ];

    it('mã khu nhận sắt: trả danh sách đợt kho đã xuất chưa ai nhận (đã đổi kiểu số/tên), không trả PI', async () => {
      prisma.workstation.findUnique.mockResolvedValue({ ...laser, kind: 'STEEL_RECEIVE' });
      const issuedAt = new Date('2026-10-15T01:00:00Z');
      prisma.steelIssue.findMany.mockResolvedValue([
        {
          id: 43n,
          barCount: 10,
          barLengthMm: '6000',
          issuedAt,
          productionInvoice: { id: 45n, code: 'PI-45' },
          material: { code: 'S7', name: 'Sắt 7' },
          issuedBy: { firstName: 'An', lastName: 'Nguyễn', username: 'kho' },
        },
      ]);

      const res = await service.getContext('tok', worker('PHOI'));

      expect(res).toEqual({
        workstation: {
          id: '1',
          code: 'LASER-01',
          name: 'Máy laser 1',
          stage: 'PHOI',
          kind: 'STEEL_RECEIVE',
          processStep: null,
          cutMachineType: null,
          workshopName: null,
        },
        steelToReceive: [
          {
            steelIssueId: '43',
            productionInvoiceId: '45',
            piCode: 'PI-45',
            materialCode: 'S7',
            materialName: 'Sắt 7',
            barCount: 10,
            barLengthMm: 6000,
            issuedAt,
            issuedByName: 'Nguyễn An',
          },
        ],
      });
      expect(firstArg<{ where: unknown }>(prisma.steelIssue.findMany).where).toEqual({
        status: 'ISSUED',
        productionInvoice: {
          OR: [
            { items: { some: { productionOrder: { floorStage: 'ACTIVE' } } } },
            steelReceiveExemptPiWhere(),
          ],
        },
      });
    });

    describe('mã khu nhận sắt - tách theo xưởng', () => {
      const issueOf = (id: bigint, piId: bigint) => ({
        id,
        barCount: 10,
        barLengthMm: '6000',
        issuedAt: new Date('2026-10-15T01:00:00Z'),
        productionInvoice: { id: piId, code: `PI-${piId}` },
        material: { code: 'S7', name: 'Sắt 7' },
        issuedBy: null,
      });
      const ids = (res: unknown) =>
        (res as { steelToReceive: { steelIssueId: string }[] }).steelToReceive.map(
          (s) => s.steelIssueId,
        );

      beforeEach(() => {
        prisma.steelIssue.findMany.mockResolvedValue([issueOf(43n, 45n), issueOf(44n, 46n)]);
        piItemRows = [
          { productionInvoiceId: 45n, workshopId: 1n },
          { productionInvoiceId: 46n, workshopId: 2n },
        ];
      });

      it('máy gắn Phước An: chỉ thấy sắt của PI Phước An', async () => {
        prisma.workstation.findUnique.mockResolvedValue({
          ...laser,
          kind: 'STEEL_RECEIVE',
          workshopId: 2n,
        });
        expect(ids(await service.getContext('tok', worker('PHOI')))).toEqual(['44']);
      });

      it('máy chưa gắn xưởng: tính theo xưởng mặc định (Phú An)', async () => {
        prisma.workstation.findUnique.mockResolvedValue({ ...laser, kind: 'STEEL_RECEIVE' });
        expect(ids(await service.getContext('tok', worker('PHOI')))).toEqual(['43']);
      });

      it('PI chưa có xưởng: máy chưa gắn xưởng thấy lô; máy xưởng khác mặc định không thấy', async () => {
        piItemRows = [{ productionInvoiceId: 45n, workshopId: null }];
        prisma.steelIssue.findMany.mockResolvedValue([issueOf(43n, 45n)]);
        prisma.workstation.findUnique.mockResolvedValue({ ...laser, kind: 'STEEL_RECEIVE' });
        expect(ids(await service.getContext('tok', worker('PHOI')))).toEqual(['43']);
        prisma.workstation.findUnique.mockResolvedValue({
          ...laser,
          kind: 'STEEL_RECEIVE',
          workshopId: 2n,
        });
        expect(ids(await service.getContext('tok', worker('PHOI')))).toEqual([]);
      });
    });

    it('Hàn: ≥ 2 lệnh làm được -> trả stagePis theo thứ tự BE, không chọn sẵn (pi null)', async () => {
      prisma.workstation.findUnique.mockResolvedValue({
        ...laser,
        id: 2n,
        stage: 'HAN',
        kind: 'PIECE',
      });
      stages.listReportablePis.mockResolvedValue([
        stagePi(45n, 'PI-45', { deadline: new Date('2026-12-01T00:00:00Z'), missingPieces: 12 }),
        stagePi(46n, 'PI-46'),
      ]);

      const res = await service.getContext('tok', worker('HAN'));

      expect(res).toMatchObject({
        runningPi: null,
        reworkPis: [],
        stagePis: [
          {
            productionInvoiceId: '45',
            code: 'PI-45',
            deadline: '2026-12-01T00:00:00.000Z',
            missingPieces: 12,
          },
          { productionInvoiceId: '46', code: 'PI-46', deadline: null, missingPieces: 0 },
        ],
        pi: null,
      });
      expect(prisma.productionInvoice.findUniqueOrThrow).not.toHaveBeenCalled();
    });

    it('Hàn: đúng 1 lệnh làm được -> chọn sẵn lệnh đó', async () => {
      prisma.workstation.findUnique.mockResolvedValue({
        ...laser,
        id: 2n,
        stage: 'HAN',
        kind: 'PIECE',
      });
      const res = (await service.getContext('tok', worker('HAN'))) as { pi: { code: string } };
      expect(res.pi.code).toBe('PI-45');
    });

    it('Hàn: không còn lệnh nào làm được -> stagePis rỗng, pi null', async () => {
      prisma.workstation.findUnique.mockResolvedValue({
        ...laser,
        id: 2n,
        stage: 'HAN',
        kind: 'PIECE',
      });
      stages.listReportablePis.mockResolvedValue([]);
      const res = await service.getContext('tok', worker('HAN'));
      expect(res).toMatchObject({ stagePis: [], pi: null });
    });

    it('chọn PI không báo được (không chạy, không bù lỗi) -> 409 trước khi tải dữ liệu PI', async () => {
      await expect(service.getContext('tok', worker('PHOI'), '99')).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.productionInvoice.findUniqueOrThrow).not.toHaveBeenCalled();
    });

    it('PI đang chạy: tự chọn PI đó; máy CUT lấy tiến độ theo loại sắt và đánh dấu loại đã/chưa nhận sắt', async () => {
      prisma.productionOrder.findMany.mockResolvedValue([order]);
      steelIssues.getPhoiProgress.mockResolvedValue(progress());
      prisma.steelIssue.groupBy.mockResolvedValue([{ materialId: 7n }]);

      const res = await service.getContext('tok', worker('PHOI'));

      expect(steelIssues.getPhoiProgress).toHaveBeenCalledWith('45');
      expect(steelIssues.getStepProgress).not.toHaveBeenCalled();
      expect(res).toMatchObject({
        runningPi: null,
        reworkPis: [],
        pi: {
          productionInvoiceId: '45',
          code: 'PI-45',
          orders: [
            {
              productionOrderId: '41',
              poNumber: 'PO-1',
              sku: 'SKU-A',
              productName: 'Khung A',
              quantity: 10,
              floorStage: 'ACTIVE',
            },
          ],
          materials: [
            {
              materialId: '7',
              materialCode: 'S7',
              materialName: 'Sắt 7',
              hasReceivedSteel: true,
              segments: [
                {
                  segmentSpecId: '63',
                  cutLengthMm: 500,
                  required: 20,
                  done: 5,
                  failed: 0,
                  reportedQty: 5,
                  maxNow: 15,
                  byOrder: [
                    {
                      productionOrderId: '41',
                      required: 20,
                      done: 5,
                      failed: 0,
                      reportedQty: 5,
                      maxNow: 15,
                    },
                  ],
                },
              ],
            },
            { materialId: '8', hasReceivedSteel: false, segments: [] },
          ],
        },
      });
      // chỉ lọc lần giao ĐÃ NHẬN của PI này (ISSUED = kho xuất chưa ai nhận thì chưa tính)
      expect(prisma.steelIssue.groupBy).toHaveBeenCalledWith({
        by: ['materialId'],
        where: { productionInvoiceId: 45n, status: { not: 'ISSUED' } },
        _count: { _all: true },
      });
    });

    it('09/12: mỗi loại sắt có receiveState (NOT_ISSUED / TO_RECEIVE / RECEIVED) + toReceiveIssueIds lô đã xuất chờ nhận', async () => {
      prisma.productionOrder.findMany.mockResolvedValue([order]);
      steelIssues.getPhoiProgress.mockResolvedValue([
        ...progress(),
        { materialId: '9', materialCode: 'S9', materialName: 'Sắt 9', segments: [] },
      ]);
      // 7 đã nhận (một phần) + còn 1 lô chờ; 8 có lô xuất chưa nhận; 9 kho chưa xuất lô nào.
      prisma.steelIssue.groupBy.mockResolvedValue([{ materialId: 7n }]);
      prisma.steelIssue.findMany.mockResolvedValue([
        { id: 91n, materialId: 7n },
        { id: 90n, materialId: 8n },
        { id: 92n, materialId: 8n },
      ]);

      const res = await service.getContext('tok', worker('PHOI'));
      const mats = (res as { pi: { materials: Record<string, unknown>[] } }).pi.materials;

      expect(mats.map((m) => [m.materialId, m.receiveState, m.toReceiveIssueIds])).toEqual([
        ['7', 'RECEIVED', ['91']],
        ['8', 'TO_RECEIVE', ['90', '92']],
        ['9', 'NOT_ISSUED', []],
      ]);
      expect(mats.map((m) => m.hasReceivedSteel)).toEqual([true, false, false]);
      expect(prisma.steelIssue.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { productionInvoiceId: 45n, status: 'ISSUED' },
          select: { id: true, materialId: true },
        }),
      );
    });

    it('lỗi 2 (báo 28/11): SKU đã huỷ mà QLSX cho cắt tiếp trả cờ cutContinued - FE không báo nhầm "chưa cho làm"', async () => {
      prisma.productionOrder.findMany.mockResolvedValue([
        order,
        { ...order, id: 42n, floorStage: 'FINISHED', status: 'CANCELLED' },
      ]);
      steelIssues.getPhoiProgress.mockResolvedValue(progress());
      prisma.steelIssue.groupBy.mockResolvedValue([{ materialId: 7n }]);

      const res = await service.getContext('tok', worker('PHOI'));
      const orders = (res as { pi: { orders: Record<string, unknown>[] } }).pi.orders;
      expect(orders[0]).not.toHaveProperty('cutContinued');
      expect(orders[1]).toMatchObject({
        productionOrderId: '42',
        floorStage: 'FINISHED',
        cutContinued: true,
      });
    });

    it('máy công đoạn phụ (STEP): tiến độ lấy theo công đoạn của máy', async () => {
      prisma.workstation.findUnique.mockResolvedValue({
        ...laser,
        kind: 'STEP',
        processStep: 'DAP',
      });
      prisma.productionOrder.findMany.mockResolvedValue([order]);
      steelIssues.getStepProgress.mockResolvedValue(progress());

      await service.getContext('tok', worker('PHOI'));

      expect(steelIssues.getStepProgress).toHaveBeenCalledWith('45', 'DAP');
      expect(steelIssues.getPhoiProgress).not.toHaveBeenCalled();
    });

    describe('số được tính = thô - lỗi - thiếu (P1, 18/11/2026)', () => {
      type SegmentOut = {
        required: number;
        done: number;
        byOrder: Record<string, unknown>[];
      };
      /**
       * `done` ở đây là số của API tiến độ = thô - thiếu (vẫn gồm lỗi); `reportedQty` mặc định = done + thiếu (số thô).
       * Các trường mới của tiến độ (BE-2) mặc định như dòng chưa thiếu / chưa cắt lại.
       */
      const segOf = (
        required: number,
        done: number,
        failed?: number,
        extra: {
          shortQty?: number;
          baseRequired?: number;
          extraNeed?: number;
          maxNow?: number;
          physicalLeft?: number | null;
          planSurplus?: number;
        } = {},
      ) => [
        {
          materialId: '7',
          materialCode: 'S7',
          materialName: 'Sắt 7',
          segments: [
            {
              segmentSpecId: '63',
              cutLengthMm: 471,
              required,
              baseRequired: extra.baseRequired ?? required,
              extraNeed: extra.extraNeed ?? 0,
              done,
              ...(failed === undefined ? {} : { failed }),
              shortQty: extra.shortQty ?? 0,
              reportedQty: done + (extra.shortQty ?? 0),
              maxNow: extra.maxNow ?? 0,
              ...(extra.planSurplus === undefined ? {} : { planSurplus: extra.planSurplus }),
              physicalLeft: extra.physicalLeft ?? null,
              byOrder: [
                {
                  productionOrderId: '41',
                  required,
                  baseRequired: extra.baseRequired ?? required,
                  extraNeed: extra.extraNeed ?? 0,
                  done,
                  ...(failed === undefined ? {} : { failed }),
                  shortQty: extra.shortQty ?? 0,
                  reportedQty: done + (extra.shortQty ?? 0),
                  maxNow: extra.maxNow ?? 0,
                  ...(extra.planSurplus === undefined ? {} : { planSurplus: extra.planSurplus }),
                  physicalLeft: extra.physicalLeft ?? null,
                },
              ],
            },
          ],
        },
      ];
      const segmentOf = async () => {
        const res = (await service.getContext('tok', worker('PHOI'))) as unknown as {
          pi: { materials: { segments: SegmentOut[] }[] };
        };
        return res.pi.materials[0].segments[0];
      };
      beforeEach(() => {
        prisma.productionOrder.findMany.mockResolvedValue([order]);
        prisma.steelIssue.groupBy.mockResolvedValue([{ materialId: 7n }]);
      });

      it('AC1: đã báo 1180, KCS lỗi 12 -> done 1168, failed 12, reportedQty 1180 (segment lẫn byOrder)', async () => {
        steelIssues.getPhoiProgress.mockResolvedValue(segOf(1180, 1180, 12));
        const sg = await segmentOf();
        expect(sg).toMatchObject({ required: 1180, done: 1168, failed: 12, reportedQty: 1180 });
        expect(sg.byOrder[0]).toEqual({
          productionOrderId: '41',
          required: 1180,
          baseRequired: 1180,
          extraNeed: 0,
          done: 1168,
          failed: 12,
          shortQty: 0,
          reportedQty: 1180,
          maxNow: 0,
          planSurplus: 0,
          physicalLeft: null,
        });
      });

      it('01/12: trả planSurplus của tiến độ (cấp cỡ lẫn SKU), không có thì 0; maxNow giữ nguyên', async () => {
        steelIssues.getPhoiProgress.mockResolvedValue(
          segOf(20, 0, undefined, { maxNow: 21, planSurplus: 1 }),
        );
        const sg = await segmentOf();
        expect(sg).toMatchObject({ required: 20, maxNow: 21, planSurplus: 1 });
        expect(sg.byOrder[0]).toMatchObject({ required: 20, maxNow: 21, planSurplus: 1 });
      });

      it('P1 AC25: trả nguyên baseRequired / extraNeed / shortQty / maxNow / physicalLeft của tiến độ (cấp cỡ lẫn SKU), không tự tính lại', async () => {
        prisma.workstation.findUnique.mockResolvedValue({
          ...laser,
          kind: 'STEP',
          processStep: 'UON',
        });
        steelIssues.getStepProgress.mockResolvedValue(
          segOf(1183, 1177, 8, {
            baseRequired: 1180,
            extraNeed: 3,
            maxNow: 3,
            physicalLeft: 3,
          }),
        );
        const sg = await segmentOf();
        expect(sg).toMatchObject({
          required: 1183,
          baseRequired: 1180,
          extraNeed: 3,
          done: 1169,
          failed: 8,
          shortQty: 0,
          reportedQty: 1177,
          maxNow: 3,
          physicalLeft: 3,
        });
        expect(sg.byOrder[0]).toMatchObject({
          baseRequired: 1180,
          extraNeed: 3,
          maxNow: 3,
          physicalLeft: 3,
        });
      });

      it('P1 AC27: KCS ghi thiếu 5 + lỗi 3 -> reportedQty là số THÔ 120 (không lấy done), done = đã tính 112', async () => {
        // API tiến độ: done = thô - thiếu = 115; failed 3; reportedQty 120.
        steelIssues.getPhoiProgress.mockResolvedValue(segOf(1180, 115, 3, { shortQty: 5 }));
        const sg = await segmentOf();
        expect(sg).toMatchObject({ done: 112, failed: 3, shortQty: 5, reportedQty: 120 });
        expect(sg.byOrder[0]).toMatchObject({
          done: 112,
          failed: 3,
          shortQty: 5,
          reportedQty: 120,
        });
      });

      it('AC2: đã báo 1192 (gồm 12 cắt bù), lỗi 12 -> done 1180 (không vượt)', async () => {
        steelIssues.getPhoiProgress.mockResolvedValue(segOf(1180, 1192, 12));
        const sg = await segmentOf();
        expect(sg).toMatchObject({ done: 1180, failed: 12, reportedQty: 1192 });
        expect(sg.byOrder[0].done).toBe(1180);
      });

      it('AC3: báo vượt thật (1200, lỗi 12, cần 1180) -> done 1188 (vẫn lớn hơn cần 8)', async () => {
        steelIssues.getPhoiProgress.mockResolvedValue(segOf(1180, 1200, 12));
        const sg = await segmentOf();
        expect(sg.done).toBe(1188);
        expect(sg.done - sg.required).toBe(8);
      });

      it('AC4: máy công đoạn phụ (Uốn): đã báo 1180, lỗi 5 -> done 1175, failed 5', async () => {
        prisma.workstation.findUnique.mockResolvedValue({
          ...laser,
          kind: 'STEP',
          processStep: 'UON',
        });
        steelIssues.getStepProgress.mockResolvedValue(segOf(1180, 1180, 5));
        const sg = await segmentOf();
        expect(sg).toMatchObject({ done: 1175, failed: 5, reportedQty: 1180 });
        expect(sg.byOrder[0]).toMatchObject({ done: 1175, failed: 5 });
      });

      it('AC5: dữ liệu thiếu failed -> done = số thô, failed 0, không NaN', async () => {
        steelIssues.getPhoiProgress.mockResolvedValue(segOf(20, 5));
        const sg = await segmentOf();
        expect(sg).toMatchObject({ done: 5, failed: 0, reportedQty: 5 });
        expect(sg.byOrder[0]).toMatchObject({ done: 5, failed: 0, reportedQty: 5 });
      });

      it('lỗi lớn hơn đã báo -> done kẹp về 0, không âm', async () => {
        steelIssues.getPhoiProgress.mockResolvedValue(segOf(20, 3, 5));
        expect((await segmentOf()).done).toBe(0);
      });
    });

    it('máy PIECE (Hàn): kế hoạch mảnh cộng thêm số đã báo ở đợt chưa gửi KCS (openQty), mảnh chưa báo = 0', async () => {
      prisma.workstation.findUnique.mockResolvedValue({ ...laser, stage: 'HAN', kind: 'PIECE' });
      prisma.productionOrder.findMany.mockResolvedValue([order]);
      productionBatches.getBatchPlanBatch.mockResolvedValue({
        '41': {
          orderId: '41',
          items: [
            { pieceId: '73', required: 10, plannedQty: 10, passedQty: 2, awaitingQcQty: 1 },
            { pieceId: '74', required: 5, plannedQty: 5, passedQty: 0, awaitingQcQty: 0 },
            { pieceId: '75', required: 5, plannedQty: 5, passedQty: 5, awaitingQcQty: 3 },
          ],
        },
      });
      prisma.productionBatch.groupBy.mockResolvedValue([
        { productionOrderId: 41n, pieceId: 73n, _sum: { reportedQty: 6 } },
        { productionOrderId: 41n, pieceId: 74n, _sum: { reportedQty: null } },
      ]);

      const res = await service.getContext('tok', worker('HAN'));

      expect(productionBatches.getBatchPlanBatch).toHaveBeenCalledWith(['41'], 'HAN');
      expect(prisma.productionBatch.groupBy).toHaveBeenCalledWith({
        by: ['productionOrderId', 'pieceId'],
        where: { stage: 'HAN', status: 'OPEN', productionOrderId: { in: [41n] } },
        _sum: { reportedQty: true },
      });
      expect(res).toMatchObject({
        pi: {
          piecePlans: {
            '41': {
              items: [
                // maxNow = max(0, cần - đạt - chờ KCS - đang mở): 10-2-1-6 = 1; 5-0-0-0 = 5; vượt thì 0, không âm
                { pieceId: '73', required: 10, openQty: 6, maxNow: 1 },
                { pieceId: '74', required: 5, openQty: 0, maxNow: 5 },
                { pieceId: '75', required: 5, openQty: 0, maxNow: 0 },
              ],
            },
          },
        },
      });
      expect(steelIssues.getPhoiProgress).not.toHaveBeenCalled();
    });

    // Chạy thử 04/12: bật pallet Sơn thì mảnh có đan chỉ báo Sơn qua quét tem pallet (assertNotPalletPiece chặn báo tay) -
    // màn quét nhận cờ palletOnly để khoá ô nhập từ đầu. Cùng điều kiện: tổ Sơn + công tắc + isWoven theo ĐÚNG bản định mức của SKU.
    describe('palletOnly - mảnh có đan ở tổ Sơn', () => {
      const sonMachine = { ...laser, id: 3n, code: 'SON-01', stage: 'SON', kind: 'PIECE' };
      // 2 SKU cùng lệnh, khác bản định mức: mảnh 73 có đan ở bản 9 (SKU 41), không đan ở bản 10 (SKU 42).
      const orders = [
        { ...order, id: 41n, bomRevisionId: 9n },
        {
          ...order,
          id: 42n,
          bomRevisionId: 10n,
          mfgProduct: { name: 'Khung B', factoryCode: 'SKU-B' },
        },
      ];
      const plan = (orderId: string) => ({
        orderId,
        items: [
          { pieceId: '73', required: 10, plannedQty: 10, passedQty: 0, awaitingQcQty: 0 },
          { pieceId: '74', required: 10, plannedQty: 10, passedQty: 0, awaitingQcQty: 0 },
        ],
      });
      type PieceOut = {
        pieceId: string;
        palletOnly?: boolean;
        maxNow: number;
        handover?: { receivedLeft: number } | null;
      };
      const plansOf = async (svc: FloorScanService, stage = 'SON') => {
        const res = (await svc.getContext('tok', worker(stage))) as unknown as {
          pi: { piecePlans: Record<string, { items: PieceOut[] }> };
        };
        return res.pi.piecePlans;
      };
      const allItems = (plans: Record<string, { items: PieceOut[] }>) =>
        Object.values(plans).flatMap((p) => p.items);
      const savedFlag = process.env.PALLET_SON_ENABLED;

      beforeEach(() => {
        process.env.PALLET_SON_ENABLED = 'true';
        prisma.workstation.findUnique.mockResolvedValue(sonMachine);
        prisma.productionOrder.findMany.mockResolvedValue(orders);
        productionBatches.getBatchPlanBatch.mockResolvedValue({
          '41': plan('41'),
          '42': plan('42'),
        });
        prisma.bomPiece.findMany.mockResolvedValue([{ bomRevisionId: 9n, pieceId: 73n }]);
      });
      afterEach(() => {
        if (savedFlag === undefined) delete process.env.PALLET_SON_ENABLED;
        else process.env.PALLET_SON_ENABLED = savedFlag;
      });

      it('bật pallet Sơn: chỉ mảnh có đan theo bản định mức của SKU có palletOnly: true, số còn báo không đổi', async () => {
        const plans = await plansOf(service);

        expect(prisma.bomPiece.findMany).toHaveBeenCalledWith({
          where: { bomRevisionId: { in: [9n, 10n] }, isWoven: true },
          select: { bomRevisionId: true, pieceId: true },
        });
        expect(plans['41'].items[0]).toMatchObject({ pieceId: '73', palletOnly: true, maxNow: 10 });
        expect(plans['41'].items[1]).toMatchObject({ palletOnly: false });
        // Cùng mảnh 73 nhưng SKU 42 (bản 10) không đan -> báo tay như thường.
        expect(plans['42'].items[0]).toMatchObject({ palletOnly: false });
        expect(plans['42'].items[1]).toMatchObject({ palletOnly: false });
      });

      it('tắt công tắc pallet Sơn: không đọc định mức mảnh, mọi mảnh palletOnly = false (Q7e luôn trả boolean)', async () => {
        delete process.env.PALLET_SON_ENABLED;

        const plans = await plansOf(service);

        expect(prisma.bomPiece.findMany).not.toHaveBeenCalled();
        for (const it of allItems(plans)) expect(it).toMatchObject({ palletOnly: false });
      });

      it('tổ Hàn (công tắc bật): mảnh có đan vẫn báo tay, palletOnly = false', async () => {
        prisma.workstation.findUnique.mockResolvedValue({ ...sonMachine, stage: 'HAN' });

        const plans = await plansOf(service, 'HAN');

        expect(prisma.bomPiece.findMany).not.toHaveBeenCalled();
        for (const it of allItems(plans)) expect(it).toMatchObject({ palletOnly: false });
      });

      it('bật cả giao nhận giữa tổ: palletOnly vẫn đi kèm, cạnh số đã nhận (handover)', async () => {
        const cap: PieceCapInfo = {
          mode: 'FRAME',
          receivedQty: 4,
          usedQty: 1,
          receivedLeft: 3,
          overrideQty: 0,
        };
        const stageHandover = {
          receivedCapsForWorker: jest.fn().mockResolvedValue(
            new Map<string, PieceCapInfo>([
              ['41:73', cap],
              ['41:74', cap],
            ]),
          ),
        };
        const withHandover = new FloorScanService(
          prisma as unknown as PrismaServiceType,
          steelIssues as unknown as SteelIssuesService,
          productionBatches as unknown as ProductionBatchesService,
          cutAllocation as unknown as CutAllocationService,
          stages as unknown as FloorStageService,
          stageHandover as unknown as StageHandoverService,
        );

        const plans = await plansOf(withHandover);

        expect(plans['41'].items[0]).toMatchObject({
          pieceId: '73',
          palletOnly: true,
          maxNow: 3,
          handover: { receivedLeft: 3 },
        });
        expect(plans['41'].items[1]).toMatchObject({
          palletOnly: false,
          maxNow: 3,
          handover: { receivedLeft: 3 },
        });
      });
    });
  });

  // ─── "Sản lượng của tôi" ──────────────────────────────────────────────────────

  // Gói 2 (08/12/2026): công tắc thống kê nhập theo xưởng - chặn công nhân, my-mode, nhập thay.
  describe('Gói 2: thống kê nhập thay', () => {
    const LOCK = (name: string) =>
      `Xưởng ${name} đã chuyển sang thống kê nhập sản lượng; công nhân chỉ xem số của mình`;
    /** Xưởng 1 = Phú An, xưởng 2 = Phước An; `on` = id xưởng đang bật. */
    const shops = (on: bigint[]) =>
      prisma.workshop.findUnique.mockImplementation((a: { where: { id: bigint } }) =>
        Promise.resolve({
          name: a.where.id === 1n ? 'Phú An' : 'Phước An',
          statsEntryEnabled: on.includes(a.where.id),
        }),
      );
    const actor = { enteredById: 'tk-gop', workerId: 'cn-a1', viaStats: true };
    // Lô sắt đã nhận mặc định (pickCutTargetIssue) cho mọi ca báo cắt bên dưới.
    beforeEach(() => {
      prisma.steelIssue.findMany.mockResolvedValue([{ id: 40n, bundles: [] }]);
    });

    it('xưởng của MÁY bật: công nhân quét -> 403 đúng câu, không gọi hàm báo; GET ngữ cảnh cũng chặn', async () => {
      shops([1n]);
      const err = await service.report('tok', worker('PHOI'), cutDto, 'k').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as Error).message).toBe(LOCK('Phú An'));
      expect(steelIssues.recordCutBatch).not.toHaveBeenCalled();
      await expect(service.getContext('tok', worker('PHOI'))).rejects.toThrow(ForbiddenException);
    });

    it('xưởng của CÔNG NHÂN bật (máy xưởng khác tắt): vẫn chặn (K4)', async () => {
      shops([2n]);
      prisma.user.findUnique.mockResolvedValue({ workshopId: 2n });
      const err = await service.report('tok', worker('PHOI'), cutDto, 'k').catch((e: unknown) => e);
      expect((err as Error).message).toBe(LOCK('Phước An'));
    });

    it('công nhân chưa gắn xưởng: chỉ xét xưởng của máy (Q8) - máy xưởng tắt thì báo được', async () => {
      shops([2n]);
      prisma.user.findUnique.mockResolvedValue({ workshopId: null });
      await expect(service.report('tok', worker('PHOI'), cutDto, 'k')).resolves.toBeDefined();
    });

    it('Q12: gửi lại cùng khoá (đã có sổ) -> không chặn bằng công tắc, đi tiếp để trả kết quả cũ', async () => {
      shops([1n]);
      prisma.floorReport.findUnique.mockResolvedValue({ id: 9n });
      await expect(service.report('tok', worker('PHOI'), cutDto, 'k-cu')).resolves.toBeDefined();
      expect(steelIssues.recordCutBatch).toHaveBeenCalledTimes(1);
    });

    it('Khu nhận sắt (K11): xưởng bật vẫn mở ngữ cảnh, không chặn', async () => {
      shops([1n]);
      prisma.workstation.findUnique.mockResolvedValue({ ...laser, kind: 'STEEL_RECEIVE' });
      prisma.steelIssue.findMany.mockResolvedValue([]);
      await expect(service.getContext('tok', worker('PHOI'))).resolves.toHaveProperty(
        'steelToReceive',
      );
    });

    it('getMyMode: xưởng của công nhân bật -> canReport false + câu chặn; tắt / chưa gắn xưởng -> true', async () => {
      shops([1n]);
      prisma.user.findUnique.mockResolvedValue({ workshopId: 1n });
      await expect(service.getMyMode(worker('PHOI'))).resolves.toEqual({
        canReport: false,
        reason: LOCK('Phú An'),
        wsKind: null,
      });
      prisma.user.findUnique.mockResolvedValue({ workshopId: 2n });
      await expect(service.getMyMode(worker('PHOI'))).resolves.toEqual({
        canReport: true,
        reason: null,
        wsKind: null,
      });
      prisma.user.findUnique.mockResolvedValue({ workshopId: null });
      await expect(service.getMyMode(worker('PHOI'))).resolves.toEqual({
        canReport: true,
        reason: null,
        wsKind: null,
      });
    });

    it('getMyMode với ws: trả loại tem (Khu nhận sắt / máy), tem không có hoặc máy tắt -> null, không ném lỗi, không kiểm tổ', async () => {
      prisma.user.findUnique.mockResolvedValue({ workshopId: null });
      prisma.workstation.findUnique.mockResolvedValue({ kind: 'STEEL_RECEIVE', isActive: true });
      await expect(service.getMyMode(worker('HAN'), 'tok')).resolves.toMatchObject({
        wsKind: 'STEEL_RECEIVE',
      });
      expect(prisma.workstation.findUnique).toHaveBeenCalledWith({
        where: { qrToken: 'tok' },
        select: { kind: true, isActive: true, workshopId: true },
      });
      prisma.workstation.findUnique.mockResolvedValue({ kind: 'CUT', isActive: false });
      await expect(service.getMyMode(worker('PHOI'), 'tok')).resolves.toMatchObject({
        wsKind: null,
      });
      prisma.workstation.findUnique.mockResolvedValue(null);
      await expect(service.getMyMode(worker('PHOI'), 'sai')).resolves.toMatchObject({
        wsKind: null,
      });
    });

    it('getMyMode với ws (K4 chéo xưởng): tem máy thuộc xưởng BẬT -> canReport false dù công nhân xưởng tắt / chưa gắn xưởng; Khu nhận sắt không chặn', async () => {
      shops([1n]);
      prisma.workstation.findUnique.mockResolvedValue({
        kind: 'CUT',
        isActive: true,
        workshopId: 1n,
      });
      for (const wid of [2n, null]) {
        prisma.user.findUnique.mockResolvedValue({ workshopId: wid });
        await expect(service.getMyMode(worker('PHOI'), 'tok')).resolves.toEqual({
          canReport: false,
          reason: LOCK('Phú An'),
          wsKind: 'CUT',
        });
      }
      prisma.workstation.findUnique.mockResolvedValue({
        kind: 'STEEL_RECEIVE',
        isActive: true,
        workshopId: 1n,
      });
      prisma.user.findUnique.mockResolvedValue({ workshopId: null });
      await expect(service.getMyMode(worker('PHOI'), 'tok')).resolves.toEqual({
        canReport: true,
        reason: null,
        wsKind: 'STEEL_RECEIVE',
      });
    });

    it('reportForStats: xưởng của máy tắt -> 400 "chưa bật thống kê nhập thay", không gọi hàm báo', async () => {
      shops([]);
      const err = await service.reportForStats(1n, actor, cutDto, 'k-1').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as Error).message).toBe('Xưởng Phú An chưa bật thống kê nhập thay');
      expect(steelIssues.recordCutBatch).not.toHaveBeenCalled();
    });

    it('reportForStats (CUT): người nhập = actor.enteredById, actor viaStats vào hàm cắt; lô sắt ưu tiên đợt cả tổ; trả floorReportId', async () => {
      shops([1n]);
      prisma.steelIssue.findMany.mockResolvedValue([
        { id: 40n, bundles: [] },
        { id: 43n, bundles: [{ id: 52n }] },
      ]);
      prisma.floorReport.findUnique
        .mockResolvedValueOnce(null) // kiểm khoá trước khi chặn
        .mockResolvedValueOnce({ id: 777n }); // đọc lại để trả floorReportId

      const res = await service.reportForStats(1n, actor, cutDto, 'k-1');

      expect(res).toMatchObject({ kind: 'CUT', floorReportId: '777' });
      expect(steelIssues.recordCutBatch).toHaveBeenCalledWith(
        '43',
        { productionOrderId: '41', segments: cutDto.segments },
        'tk-gop',
        'k-1',
        { workstationId: 1n },
        actor,
      );
      // Lọc đợt cả tổ, không theo người mở.
      const arg = firstArg<{ select: { bundles: { where: Record<string, unknown> } } }>(
        prisma.steelIssue.findMany,
      );
      expect(arg.select.bundles.where).toMatchObject({ isTeam: true });
      expect(arg.select.bundles.where).not.toHaveProperty('OR');
    });

    it('reportForStats (PIECE Hàn): gọi recordProductionBatch với người nhập + actor, vai = tổ của máy', async () => {
      shops([1n]);
      prisma.workstation.findUnique.mockResolvedValue({
        ...laser,
        id: 2n,
        stage: 'HAN',
        kind: 'PIECE',
      });
      prisma.productionOrder.findFirst.mockResolvedValue({ id: 41n });
      const dto = { ...cutDto, pieceId: '73', qty: 4 };

      await service.reportForStats(2n, actor, dto, 'k-h');

      expect(productionBatches.recordProductionBatch).toHaveBeenCalledWith(
        '41',
        { pieceId: '73', qty: 4, stage: 'HAN' },
        'tk-gop',
        'HAN',
        'k-h',
        { workstationId: 2n },
        actor,
      );
    });

    it('reportForStats: gửi lại cùng khoá (đã có sổ) -> không kiểm công tắc, hàm báo tự so vân tay', async () => {
      shops([]);
      prisma.floorReport.findUnique.mockResolvedValue({ id: 5n });
      await expect(service.reportForStats(1n, actor, cutDto, 'k-cu')).resolves.toMatchObject({
        floorReportId: '5',
      });
    });

    it('getContextForStats: không kiểm tổ của tài khoản, xưởng tắt -> 400, bật -> cùng hình getContext', async () => {
      shops([]);
      await expect(service.getContextForStats(1n, {})).rejects.toThrow(
        'Xưởng Phú An chưa bật thống kê nhập thay',
      );
      shops([1n]);
      prisma.steelIssue.findMany.mockResolvedValue([]); // không có lô sắt chờ nhận
      await expect(service.getContextForStats(1n, { workerId: 'cn-a1' })).resolves.toMatchObject({
        workstation: { id: '1', stage: 'PHOI', kind: 'CUT' },
        runningPi: null,
        reworkPis: [],
      });
    });
  });

  describe('myOutput()', () => {
    const at = new Date('2026-10-15T01:00:00Z');
    const row = (o: object = {}) => ({
      id: 1n,
      kind: 'CUT',
      createdAt: at,
      productionInvoice: null,
      workstation: { code: 'LASER-01', name: 'Máy laser 1' },
      lines: [],
      reversedBy: null,
      cutBundle: null,
      stepBatch: null,
      productionBatch: null,
      ...o,
    });
    type Review = { failedQty: number; shortQty: number };
    const cutBundle = (status: string, qcReviews: Review[] = []) => ({
      status,
      qcReviews,
      steelIssue: { productionInvoice: { code: 'PI-45' } },
    });
    const stepBatch = (stepBundle: { status: string; qcReviews?: Review[] } | null) => ({
      step: 'UON',
      stepBundle: stepBundle ? { qcReviews: [], ...stepBundle } : null,
      productionInvoice: { code: 'PI-46' },
    });
    const prodBatch = (status: string, qcReviews: Review[] = []) => ({
      stage: 'HAN',
      status,
      qcReviews,
      productionOrder: { productionInvoiceItem: { productionInvoice: { code: 'PI-47' } } },
    });
    const one = async (o: object) => {
      prisma.floorReport.findMany.mockResolvedValue([row(o)]);
      const [r] = await service.myOutput('cn-1');
      return r;
    };

    it.each([
      ['đợt cắt đang mở (chưa gửi KCS)', 'OPEN', 'PI-45', { cutBundle: cutBundle('CUTTING') }],
      ['đợt cắt chờ KCS', 'AWAITING_QC', 'PI-45', { cutBundle: cutBundle('AWAITING_QC') }],
      ['đợt cắt KCS đã duyệt', 'QC_DONE', 'PI-45', { cutBundle: cutBundle('QC_PASSED') }],
      ['công đoạn phụ chưa vào đợt', 'OPEN', 'PI-46', { stepBatch: stepBatch(null) }],
      [
        'công đoạn phụ chờ KCS',
        'AWAITING_QC',
        'PI-46',
        { stepBatch: stepBatch({ status: 'AWAITING_QC' }) },
      ],
      [
        'công đoạn phụ KCS đã duyệt',
        'QC_DONE',
        'PI-46',
        { stepBatch: stepBatch({ status: 'QC_PASSED' }) },
      ],
      ['lô mảnh đang mở', 'OPEN', 'PI-47', { productionBatch: prodBatch('OPEN') }],
      ['lô mảnh chờ KCS', 'AWAITING_QC', 'PI-47', { productionBatch: prodBatch('AWAITING_QC') }],
      ['lô mảnh KCS đã duyệt', 'QC_DONE', 'PI-47', { productionBatch: prodBatch('QC_DONE') }],
      ['lần báo không còn gắn đợt nào (đợt đã bị xoá)', 'REMOVED', null, {}],
    ])('trạng thái: %s -> %s', async (_label, state, piCode, o) => {
      const r = await one(o);
      expect(r.state).toBe(state);
      expect(r.piCode).toBe(piCode);
    });

    it('P1 (19/11): batchKey = mã đợt KCS chấm (đợt cắt / nhóm công đoạn / lô mảnh), chưa gom thì null', async () => {
      expect((await one({ cutBundleId: 38n, cutBundle: cutBundle('QC_PASSED') })).batchKey).toBe(
        'CUT:38',
      );
      expect(
        (await one({ stepBatch: { ...stepBatch({ status: 'QC_PASSED' }), stepBundleId: 15n } }))
          .batchKey,
      ).toBe('STEP:15');
      expect((await one({ stepBatch: stepBatch(null) })).batchKey).toBeNull();
      expect(
        (await one({ productionBatchId: 93n, productionBatch: prodBatch('QC_DONE') })).batchKey,
      ).toBe('BATCH:93');
      expect((await one({})).batchKey).toBeNull();
    });

    describe('kcs { failedQty, shortQty } của đợt (P1 AC41)', () => {
      it('đợt cắt đã chấm: số lỗi / thiếu của cả đợt (cộng các phiếu chấm)', async () => {
        const r = await one({
          cutBundle: cutBundle('QC_PASSED', [
            { failedQty: 3, shortQty: 5 },
            { failedQty: 1, shortQty: 0 },
          ]),
        });
        expect(r.kcs).toEqual({ failedQty: 4, shortQty: 5 });
      });

      it('công đoạn phụ và lô mảnh đã chấm cũng có kcs', async () => {
        const step = await one({
          stepBatch: stepBatch({ status: 'QC_PASSED', qcReviews: [{ failedQty: 2, shortQty: 1 }] }),
        });
        expect(step.kcs).toEqual({ failedQty: 2, shortQty: 1 });
        const piece = await one({
          productionBatch: prodBatch('QC_DONE', [{ failedQty: 0, shortQty: 7 }]),
        });
        expect(piece.kcs).toEqual({ failedQty: 0, shortQty: 7 });
      });

      it('đợt đang mở hoặc đã chốt chờ chấm -> kcs null (kể cả khi có phiếu nháp)', async () => {
        expect((await one({ cutBundle: cutBundle('CUTTING') })).kcs).toBeNull();
        expect(
          (await one({ cutBundle: cutBundle('AWAITING_QC', [{ failedQty: 1, shortQty: 1 }]) })).kcs,
        ).toBeNull();
        expect((await one({ stepBatch: stepBatch(null) })).kcs).toBeNull();
        expect((await one({ stepBatch: stepBatch({ status: 'AWAITING_QC' }) })).kcs).toBeNull();
        expect((await one({ productionBatch: prodBatch('OPEN') })).kcs).toBeNull();
        expect((await one({ productionBatch: prodBatch('AWAITING_QC') })).kcs).toBeNull();
      });

      it('đợt đã chấm nhưng không có phiếu chấm (dữ liệu cũ) hoặc đợt đã bị xoá -> kcs null', async () => {
        expect((await one({ cutBundle: cutBundle('QC_PASSED') })).kcs).toBeNull();
        expect((await one({})).kcs).toBeNull();
      });
    });

    it('mã PI ghi trên chính lần báo được ưu tiên hơn mã PI suy ra từ đợt', async () => {
      const r = await one({
        productionInvoice: { code: 'PI-99' },
        cutBundle: cutBundle('CUTTING'),
      });
      expect(r.piCode).toBe('PI-99');
    });

    it('lô mảnh không có PI -> piCode null; công đoạn phụ trả kèm công đoạn', async () => {
      const noPi = await one({
        productionBatch: {
          ...prodBatch('OPEN'),
          productionOrder: { productionInvoiceItem: { productionInvoice: null } },
        },
      });
      expect(noPi.piCode).toBeNull();
      const step = await one({ stepBatch: stepBatch(null) });
      expect(step.step).toBe('UON');
    });

    it('các dòng: đoạn đổi cỡ sang số + mã sắt, mảnh giữ mã/tên; lần bị QLSX đảo kèm lý do + người đảo', async () => {
      const reversedAt = new Date('2026-10-15T02:00:00Z');
      const r = await one({
        lines: [
          { qty: 5, segmentSpec: { cutLengthMm: '650.5', material: { code: 'S7' } }, piece: null },
          { qty: 3, segmentSpec: null, piece: { code: 'M1', name: 'Mảnh 1' } },
        ],
        reversedBy: {
          reason: 'nhập nhầm số',
          createdAt: reversedAt,
          reportedBy: { firstName: 'Bình', lastName: 'Trần', username: 'qlsx' },
        },
      });
      expect(r.lines).toEqual([
        { qty: 5, segment: { cutLengthMm: 650.5, materialCode: 'S7' }, piece: null },
        { qty: 3, segment: null, piece: { code: 'M1', name: 'Mảnh 1' } },
      ]);
      expect(r.reversed).toEqual({ reason: 'nhập nhầm số', at: reversedAt, byName: 'Trần Bình' });
    });

    it('T-8: mỗi dòng có enteredById = id người nhập (reportedById)', async () => {
      expect((await one({ reportedById: 'tk-gop' })).enteredById).toBe('tk-gop');
    });

    it('T5 (Gói 2): isTeam lấy từ đợt của lần báo (cắt / công đoạn phụ / lô mảnh), mặc định false', async () => {
      expect((await one({ cutBundle: { ...cutBundle('CUTTING'), isTeam: true } })).isTeam).toBe(
        true,
      );
      expect((await one({ stepBatch: { ...stepBatch(null), isTeam: true } })).isTeam).toBe(true);
      expect((await one({ productionBatch: { ...prodBatch('OPEN'), isTeam: true } })).isTeam).toBe(
        true,
      );
      expect((await one({ cutBundle: cutBundle('CUTTING') })).isTeam).toBe(false);
      expect((await one({})).isTeam).toBe(false);
    });

    it('người đảo không có họ tên -> hiện tên đăng nhập; chưa bị đảo -> reversed: null', async () => {
      const named = await one({
        reversedBy: {
          reason: 'x',
          createdAt: at,
          reportedBy: { firstName: '', lastName: '', username: 'qlsx' },
        },
      });
      expect(named.reversed?.byName).toBe('qlsx');
      expect((await one({})).reversed).toBeNull();
    });

    it('chỉ lấy lần báo MÌNH LÀ NGƯỜI LÀM (workerId), bỏ các dòng đảo (reversalOfId), mới nhất trước, tối đa 500; id/kind/giờ/máy giữ nguyên', async () => {
      prisma.floorReport.findMany.mockResolvedValue([row({ id: 77n })]);

      const [r] = await service.myOutput(
        'cn-1',
        '2026-10-01T00:00:00.000Z',
        '2026-10-15T10:00:00.000Z',
      );

      const arg = firstArg<{ where: unknown; orderBy: unknown; take: unknown }>(
        prisma.floorReport.findMany,
      );
      // Gói 2 (K8): đọc theo NGƯỜI LÀM (workerId), không theo người nhập.
      expect(arg.where).toEqual({
        workerId: 'cn-1',
        reversalOfId: null,
        createdAt: {
          gte: new Date('2026-10-01T00:00:00.000Z'),
          lte: new Date('2026-10-15T10:00:00.000Z'),
        },
      });
      expect(arg.orderBy).toEqual({ createdAt: 'desc' });
      expect(arg.take).toBe(500);
      expect(r).toMatchObject({
        id: '77',
        kind: 'CUT',
        createdAt: at,
        workstation: { code: 'LASER-01', name: 'Máy laser 1' },
      });
    });

    it('không truyền from/to -> 7 ngày gần nhất tính đến bây giờ', async () => {
      const before = Date.now();
      await service.myOutput('cn-1');
      const { gte, lte } = firstArg<{ where: { createdAt: { gte: Date; lte: Date } } }>(
        prisma.floorReport.findMany,
      ).where.createdAt;
      expect(lte.getTime()).toBeGreaterThanOrEqual(before);
      expect(lte.getTime() - gte.getTime()).toBe(7 * 24 * 3600 * 1000);
    });

    describe('V2 (Gói 2 sửa): nhập tay mảnh / vật tư ra của chính mình', () => {
      const t1 = new Date('2026-10-15T03:00:00Z');
      const t2 = new Date('2026-10-15T02:00:00Z');
      const t3 = new Date('2026-10-15T01:30:00Z');
      const by = { firstName: 'A', lastName: 'Thống Kê', username: 'tk-a' };
      const psb = {
        id: 5n,
        step: 'CAT',
        qty: 12,
        reportedAt: t1,
        reportedById: 'tk-1',
        reportedBy: by,
        piece: { code: 'PAT-1', name: 'Pat cong' },
        pieceStepBundleId: 8n,
        pieceStepBundle: {
          status: 'QC_PASSED',
          qcReviews: [{ failedQty: 1, shortQty: 2 }],
        },
        productionOrder: { productionInvoiceItem: { productionInvoice: { code: 'PI-45' } } },
      };
      const myb = (o: object) => ({
        id: 6n,
        step: 'CAT',
        qty: 30,
        reportedAt: t2,
        reportedById: 'tk-1',
        reportedBy: by,
        materialYieldStepBundleId: null,
        materialYieldStepBundle: null,
        productionInvoiceId: 45n,
        warehouseId: null,
        productionInvoice: { code: 'PI-45' },
        recipe: { outputMaterial: { code: 'CN-1', name: 'Chân nhôm', unit: 'cái' } },
        ...o,
      });

      it('gộp 3 loại dòng của công nhân: pat theo lệnh, chân nhôm, chốt tồn chung', async () => {
        prisma.floorReport.findMany.mockResolvedValue([row({ id: 1n, createdAt: t3 })]);
        prisma.pieceStepBatch.findMany.mockResolvedValue([psb]);
        prisma.materialYieldStepBatch.findMany.mockResolvedValue([
          myb({}),
          myb({
            id: 7n,
            reportedAt: new Date('2026-10-15T01:00:00Z'),
            productionInvoiceId: null,
            warehouseId: 3n,
            productionInvoice: null,
            recipe: { outputMaterial: { code: 'CH-1', name: 'Chốt', unit: 'kg' } },
          }),
        ]);

        const out = await service.myOutput('cn-1', '2026-10-01T00:00:00Z', '2026-10-16T00:00:00Z');

        expect(out.map((r) => r.id)).toEqual(['PSB:5', 'MYB:6', '1', 'MYB:7']);
        expect(out[0]).toEqual({
          id: 'PSB:5',
          kind: 'PIECE_STEP',
          createdAt: t1,
          piCode: 'PI-45',
          step: 'CAT',
          workstation: null,
          state: 'QC_DONE',
          kcs: { failedQty: 1, shortQty: 2 },
          batchKey: 'PSBUNDLE:8',
          enteredByName: 'Thống Kê A',
          enteredById: 'tk-1',
          isTeam: false,
          reversed: null,
          lines: [{ qty: 12, segment: null, piece: { code: 'PAT-1', name: 'Pat cong' } }],
        });
        expect(out[1]).toMatchObject({
          kind: 'MATERIAL_YIELD',
          piCode: 'PI-45',
          state: 'OPEN',
          kcs: null,
          batchKey: null,
          lines: [
            {
              qty: 30,
              segment: null,
              piece: null,
              material: { code: 'CN-1', name: 'Chân nhôm', unit: 'cái' },
            },
          ],
        });
        expect(out[1]).not.toHaveProperty('pool');
        expect(out[3]).toMatchObject({ piCode: null, pool: 'TON_CHUNG' });
      });

      it('chỉ hỏi dòng của chính mình (workerId), cùng khoảng ngày, và tổng không quá 500', async () => {
        const many = (n: number) =>
          Array.from({ length: n }, (_, i) => ({ ...psb, id: BigInt(i + 1) }));
        prisma.floorReport.findMany.mockResolvedValue([]);
        prisma.pieceStepBatch.findMany.mockResolvedValue(many(400));
        prisma.materialYieldStepBatch.findMany.mockResolvedValue(
          many(400).map((p) => myb({ id: p.id })),
        );

        const out = await service.myOutput('cn-1', '2026-10-01T00:00:00Z', '2026-10-16T00:00:00Z');

        expect(out).toHaveLength(500);
        const range = {
          gte: new Date('2026-10-01T00:00:00Z'),
          lte: new Date('2026-10-16T00:00:00Z'),
        };
        expect(firstArg<{ where: unknown }>(prisma.pieceStepBatch.findMany).where).toEqual({
          workerId: 'cn-1',
          reportedAt: range,
        });
        expect(firstArg<{ where: unknown }>(prisma.materialYieldStepBatch.findMany).where).toEqual({
          workerId: 'cn-1',
          reportedAt: range,
        });
      });
    });

    it.each([
      ['from', 'không-phải-ngày', undefined],
      ['to', undefined, 'không-phải-ngày'],
    ])('%s không hợp lệ -> 400, không truy vấn', async (_label, from, to) => {
      await expect(service.myOutput('cn-1', from, to)).rejects.toThrow(BadRequestException);
      expect(prisma.floorReport.findMany).not.toHaveBeenCalled();
    });
  });
});
