import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { AuthenticatedUser } from '../../common/interfaces/jwt-payload.interface';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { ProductionBatchesService } from '../production-batches/production-batches.service';
import { SteelIssuesService } from '../steel-issues/steel-issues.service';
import { PalletsService } from '../pallets/pallets.service';
import { CutAllocationService } from './cut-allocation.service';
import type { FloorActor } from './floor-actor';
import { FloorScanService } from './floor-scan.service';
import type { FloorStageService } from './floor-stage.service';

/**
 * UB2 (QA, Gói 2 - thống kê nhập thay công nhân, 08/12/2026) - màn quét của công nhân: chặn khi xưởng bật thống kê nhập (K4), khu nhận
 * sắt không chặn (K11), `my-mode`, "Sản lượng của tôi" theo người làm (K8), chọn lô sắt cho đợt cả tổ, nhập thay qua `reportForStats`.
 * AC3 (chặn đúng câu, TRƯỚC mọi lần ghi), AC5 (K4 máy / công nhân / xưởng mặc định, Q8), AC4 (my-mode), AC36 (my-output),
 * AC10 / AC17 (chọn lô sắt theo đợt cả tổ), AC16-Q12 (gửi lại cùng khoá trả kết quả cũ TRƯỚC khi kiểm công tắc).
 *
 * Khung giả lấy từ floor-scan.service.spec.ts. Công tắc xưởng + xưởng của công nhân đọc qua mock `workshop.findUnique` / `user.findUnique`
 * theo trạng thái trong test (đổi giữa các lần gọi được), nên test nói về hành vi chứ không về câu truy vấn.
 *
 * Kiểu "hợp đồng" (kế hoạch 2.2): `getMyMode`, `reportForStats` là hàm MỚI - ép kiểu MỘT chỗ (NewApi) để biên dịch trên nền;
 * tên hàm gom ở đây để sửa một lần nếu Lead đổi.
 */

const CHAN_MSG = (ten: string) =>
  `Xưởng ${ten} đã chuyển sang thống kê nhập sản lượng; công nhân chỉ xem số của mình`;

const worker = (mfgRole: string, id = 'cn-1'): AuthenticatedUser => ({
  id,
  username: id,
  email: null,
  roles: ['FLOOR_WORKER'],
  permissions: [],
  mfgRole,
  warehouseScope: 'phoi-son-han',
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
  workshopId: 1n as bigint | null,
};

const cutDto = {
  productionInvoiceId: '45',
  productionOrderId: '41',
  materialId: '7',
  segments: [{ segmentSpecId: '63', qty: 5 }],
};

interface NewApi {
  getMyMode(
    user: AuthenticatedUser,
  ): Promise<{ canReport: boolean; reason: string | null; wsKind: string | null }>;
  reportForStats(
    workstationId: bigint,
    actor: FloorActor,
    dto: typeof cutDto,
    idempotencyKey: string,
  ): Promise<unknown>;
}

interface BundleFixture {
  id: bigint;
  status: string;
  orderId: bigint;
  isTeam: boolean;
  openedById: string | null;
}

describe('UB2 FloorScanService Gói 2: chặn công nhân, my-mode, my-output, lô sắt đợt cả tổ', () => {
  /** Xưởng và công tắc: id -> { name, enabled }. Xưởng mặc định (máy chưa gắn xưởng) = 1n. */
  let shops: Map<bigint, { name: string; enabled: boolean }>;
  /** Xưởng của công nhân đang gọi (null = chưa gắn xưởng). */
  let userWorkshop: bigint | null;
  let existingReportKey: boolean;

  let prisma: {
    workstation: { findUnique: jest.Mock };
    warehouse: { findUnique: jest.Mock };
    workshop: { findFirst: jest.Mock; findUnique: jest.Mock };
    user: { findUnique: jest.Mock };
    pallet: { findUnique: jest.Mock };
    productionOrder: {
      findMany: jest.Mock;
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      findUniqueOrThrow: jest.Mock;
    };
    productionInvoice: { findUniqueOrThrow: jest.Mock };
    productionBatch: { groupBy: jest.Mock };
    steelIssue: { findMany: jest.Mock; groupBy: jest.Mock; findUnique: jest.Mock };
    productionInvoiceItem: { findMany: jest.Mock; findUniqueOrThrow: jest.Mock };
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
  let pallets: {
    assertEnabled: jest.Mock;
    preparePaint: jest.Mock;
    workerView: jest.Mock;
    markPaintedInTx: jest.Mock;
    notifyShort: jest.Mock;
  };
  let service: FloorScanService;
  const api = () => service as unknown as NewApi;

  const build = (): FloorScanService =>
    new FloorScanService(
      prisma as unknown as PrismaServiceType,
      steelIssues as unknown as SteelIssuesService,
      productionBatches as unknown as ProductionBatchesService,
      cutAllocation as unknown as CutAllocationService,
      stages as unknown as FloorStageService,
      undefined,
      pallets as unknown as PalletsService,
    );

  beforeEach(() => {
    shops = new Map([
      [1n, { name: 'Phú An', enabled: false }],
      [2n, { name: 'Phước An', enabled: false }],
    ]);
    userWorkshop = 2n;
    existingReportKey = false;
    prisma = {
      workstation: { findUnique: jest.fn().mockResolvedValue(laser) },
      warehouse: { findUnique: jest.fn().mockResolvedValue({ workshopId: 1n }) },
      workshop: {
        findFirst: jest.fn().mockResolvedValue({ id: 1n }),
        findUnique: jest.fn().mockImplementation((a: { where: { id: bigint } }) => {
          const s = shops.get(a.where.id);
          return Promise.resolve(
            s ? { id: a.where.id, name: s.name, statsEntryEnabled: s.enabled } : null,
          );
        }),
      },
      user: {
        findUnique: jest.fn().mockImplementation((a: { where: { id: string } }) =>
          Promise.resolve({
            id: a.where.id,
            workshopId: userWorkshop,
            isActive: true,
            deletedAt: null,
            lockedUntil: null,
            mfgRole: 'PHOI',
            firstName: 'A',
            lastName: 'Họ',
            username: a.where.id,
          }),
        ),
      },
      pallet: { findUnique: jest.fn().mockResolvedValue({ warehouse: { workshopId: 1n } }) },
      productionOrder: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        // QA 19/12: báo pallet kiểm SKU đang chạy - mặc định đang chạy.
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ floorStage: 'ACTIVE', productionInvoiceItemId: 21n }),
      },
      productionInvoice: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 45n, code: 'PI-45' }),
      },
      productionBatch: { groupBy: jest.fn().mockResolvedValue([]) },
      steelIssue: {
        findMany: jest.fn().mockResolvedValue([]),
        groupBy: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue({ productionInvoiceId: 45n }),
      },
      productionInvoiceItem: {
        findMany: jest.fn().mockResolvedValue([{ productionInvoiceId: 45n, workshopId: 1n }]),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          lsxCode: 'GP-190',
          mfgProduct: { factoryCode: 'PB-SP1' },
          productionInvoice: { code: 'PI-45' },
        }),
      },
      pieceStepBatch: { findMany: jest.fn().mockResolvedValue([]) },
      materialYieldStepBatch: { findMany: jest.fn().mockResolvedValue([]) },
      floorReport: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest
          .fn()
          .mockImplementation(() =>
            Promise.resolve(existingReportKey ? { id: 9n, lines: [], reportedById: 'cn-1' } : null),
          ),
      },
      bomPiece: { findMany: jest.fn().mockResolvedValue([]) },
    };
    steelIssues = {
      recordCutBatch: jest.fn().mockResolvedValue({ id: '52' }),
      recordStepBatch: jest.fn().mockResolvedValue({ id: '9' }),
      receive: jest.fn().mockResolvedValue({ id: '1' }),
      getPhoiProgress: jest.fn().mockResolvedValue([]),
      getStepProgress: jest.fn().mockResolvedValue([]),
    };
    productionBatches = {
      recordProductionBatch: jest.fn().mockResolvedValue({ id: '106' }),
      getBatchPlanBatch: jest.fn().mockResolvedValue({}),
    };
    cutAllocation = {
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
    stages = { listReportablePis: jest.fn().mockResolvedValue([]) };
    pallets = {
      assertEnabled: jest.fn(),
      preparePaint: jest.fn().mockResolvedValue({ replay: true }),
      workerView: jest.fn().mockResolvedValue({}),
      markPaintedInTx: jest.fn(),
      notifyShort: jest.fn(),
    };
    steelIssues.getPhoiProgress.mockResolvedValue([]);
    // Lô sắt đã nhận để pickCutTargetIssue không báo "chưa nhận" (các ca chọn lô tự ghi đè).
    prisma.steelIssue.findMany.mockResolvedValue([{ id: 10n, bundles: [] }]);
    service = build();
  });

  const noWrite = () => {
    expect(steelIssues.recordCutBatch).not.toHaveBeenCalled();
    expect(steelIssues.recordStepBatch).not.toHaveBeenCalled();
    expect(productionBatches.recordProductionBatch).not.toHaveBeenCalled();
  };

  describe('AC3 / AC5: chặn công nhân khi xưởng bật (K4), chặn TRƯỚC mọi lần ghi', () => {
    it('AC3: xưởng của MÁY bật, công nhân ở xưởng tắt -> 403 đúng câu hợp đồng, không gọi hàm ghi nào', async () => {
      shops.get(1n)!.enabled = true;
      const err = await service
        .report('tok', worker('PHOI'), cutDto, 'k-1')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as Error).message).toBe(CHAN_MSG('Phú An'));
      noWrite();
    });

    it('AC5: xưởng của CÔNG NHÂN bật, máy ở xưởng tắt -> 403 (câu nói đúng xưởng của công nhân), không ghi', async () => {
      userWorkshop = 1n;
      shops.get(1n)!.enabled = true;
      prisma.workstation.findUnique.mockResolvedValue({ ...laser, workshopId: 2n });
      const err = await service
        .report('tok', worker('PHOI'), cutDto, 'k-1')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as Error).message).toBe(CHAN_MSG('Phú An'));
      noWrite();
    });

    it('AC5 (hồi quy): máy và công nhân đều ở xưởng tắt -> báo như cũ, gọi đúng 1 hàm ghi', async () => {
      prisma.workstation.findUnique.mockResolvedValue({ ...laser, workshopId: 2n });
      await expect(service.report('tok', worker('PHOI'), cutDto, 'k-1')).resolves.toMatchObject({
        kind: 'CUT',
      });
      expect(steelIssues.recordCutBatch).toHaveBeenCalledTimes(1);
    });

    it('AC2 (hồi quy): xưởng KHÁC bật không ảnh hưởng - công nhân + máy ở Phước An (tắt), Phú An bật -> vẫn báo được', async () => {
      shops.get(1n)!.enabled = true;
      prisma.workstation.findUnique.mockResolvedValue({ ...laser, workshopId: 2n });
      await expect(service.report('tok', worker('PHOI'), cutDto, 'k-1')).resolves.toBeDefined();
      expect(steelIssues.recordCutBatch).toHaveBeenCalledTimes(1);
    });

    it('Q8 (hồi quy): công nhân CHƯA gắn xưởng + máy ở xưởng tắt -> báo được (không coi NULL là xưởng mặc định bật)', async () => {
      userWorkshop = null;
      shops.get(1n)!.enabled = true; // xưởng mặc định bật nhưng máy ở xưởng 2 (tắt)
      prisma.workstation.findUnique.mockResolvedValue({ ...laser, workshopId: 2n });
      await expect(service.report('tok', worker('PHOI'), cutDto, 'k-1')).resolves.toBeDefined();
      expect(steelIssues.recordCutBatch).toHaveBeenCalledTimes(1);
    });

    it('Q8: công nhân chưa gắn xưởng + máy ở xưởng BẬT -> vẫn bị chặn (theo xưởng của máy)', async () => {
      userWorkshop = null;
      shops.get(2n)!.enabled = true;
      prisma.workstation.findUnique.mockResolvedValue({ ...laser, workshopId: 2n });
      await expect(service.report('tok', worker('PHOI'), cutDto, 'k-1')).rejects.toThrow(
        ForbiddenException,
      );
      noWrite();
    });

    it('Q8: MÁY chưa gắn xưởng tính theo xưởng mặc định - mặc định bật thì chặn, mặc định tắt thì báo được', async () => {
      userWorkshop = null;
      prisma.workstation.findUnique.mockResolvedValue({ ...laser, workshopId: null });
      shops.get(1n)!.enabled = true;
      await expect(service.report('tok', worker('PHOI'), cutDto, 'k-1')).rejects.toThrow(
        ForbiddenException,
      );
      noWrite();
      shops.get(1n)!.enabled = false;
      await expect(service.report('tok', worker('PHOI'), cutDto, 'k-2')).resolves.toBeDefined();
    });

    it('AC3: mở ngữ cảnh máy (GET quét) ở xưởng bật cũng bị chặn 403', async () => {
      shops.get(1n)!.enabled = true;
      await expect(service.getContext('tok', worker('PHOI'))).rejects.toThrow(ForbiddenException);
    });

    it('AC3: tem pallet - "Sơn xong" qua máy và qua pallet trực tiếp ở xưởng bật -> 403, không chuẩn bị / ghi pallet', async () => {
      shops.get(1n)!.enabled = true;
      prisma.workstation.findUnique.mockResolvedValue({
        ...laser,
        stage: 'SON',
        kind: 'PIECE',
        workshopId: 1n,
      });
      const dto = { qty: 1 } as never;
      await expect(service.paintPallet('tok', 'pal', worker('SON'), dto, 'k-p1')).rejects.toThrow(
        ForbiddenException,
      );
      await expect(service.paintPalletDirect('pal', worker('SON'), dto, 'k-p2')).rejects.toThrow(
        ForbiddenException,
      );
      expect(pallets.preparePaint).not.toHaveBeenCalled();
      expect(productionBatches.recordProductionBatch).not.toHaveBeenCalled();
    });

    it('K11 (hồi quy): khu nhận sắt ở xưởng bật vẫn mở ngữ cảnh xem được; nhận sắt qua tem đóng (403, 09/12)', async () => {
      shops.get(1n)!.enabled = true;
      prisma.workstation.findUnique.mockResolvedValue({ ...laser, kind: 'STEEL_RECEIVE' });
      prisma.steelIssue.findMany.mockResolvedValue([]);
      await expect(service.getContext('tok', worker('PHOI'))).resolves.toHaveProperty(
        'steelToReceive',
      );
      // 09/12/2026: nhận sắt qua tem đã đóng - người thống kê nhận ở mục Nhập sản lượng.
      await expect(service.receiveSteel('tok', worker('PHOI'), '10', 3)).rejects.toThrow(
        'Nhận sắt đã chuyển sang người thống kê làm ở mục Nhập sản lượng',
      );
      expect(steelIssues.receive).not.toHaveBeenCalled();
    });

    it('Q12 (hồi quy, giữ khi thêm chặn): gửi lại cùng khoá sau khi xưởng bật -> KHÔNG 403, đi tiếp vào hàm ghi để trả kết quả cũ (hàm ghi tự so vân tay)', async () => {
      shops.get(1n)!.enabled = true;
      existingReportKey = true;
      await expect(service.report('tok', worker('PHOI'), cutDto, 'k-cu')).resolves.toBeDefined();
      expect(steelIssues.recordCutBatch).toHaveBeenCalledTimes(1);
    });
  });

  describe('AC4: GET /floor/my-mode', () => {
    it('AC4: công nhân ở xưởng bật -> { canReport: false, reason: câu chặn }', async () => {
      userWorkshop = 1n;
      shops.get(1n)!.enabled = true;
      await expect(api().getMyMode(worker('PHOI'))).resolves.toEqual({
        canReport: false,
        reason: CHAN_MSG('Phú An'),
        wsKind: null,
      });
    });

    it('AC4: công nhân ở xưởng tắt -> { canReport: true, reason: null }', async () => {
      userWorkshop = 2n;
      shops.get(1n)!.enabled = true;
      await expect(api().getMyMode(worker('PHOI'))).resolves.toEqual({
        canReport: true,
        reason: null,
        wsKind: null,
      });
    });

    it('Q8: công nhân chưa gắn xưởng -> báo được (chỉ bị chặn lúc quét máy của xưởng bật)', async () => {
      userWorkshop = null;
      shops.get(1n)!.enabled = true;
      await expect(api().getMyMode(worker('PHOI'))).resolves.toEqual({
        canReport: true,
        reason: null,
        wsKind: null,
      });
    });
  });

  describe('AC36 / K8: "Sản lượng của tôi" đọc theo NGƯỜI LÀM', () => {
    it('AC36: truy vấn lọc theo workerId của người đăng nhập, không theo người nhập (reportedById)', async () => {
      await service.myOutput('cn-a1');
      const where = (
        prisma.floorReport.findMany.mock.calls as { where: Record<string, unknown> }[][]
      )[0][0].where;
      expect(where.workerId).toBe('cn-a1');
      expect(where.reportedById).toBeUndefined();
      expect(where.reversalOfId).toBeNull();
    });

    it('AC36: lần do TK gộp nhập thay cho A1 hiện trong số của A1 và ghi "nhập bởi" tên người nhập', async () => {
      prisma.floorReport.findMany.mockResolvedValue([
        {
          id: 5n,
          kind: 'CUT',
          createdAt: new Date('2026-12-08T03:00:00Z'),
          reportedById: 'tk-gop',
          workerId: 'cn-a1',
          reportedBy: { firstName: 'Gop', lastName: 'TK', username: 'tk-gop' },
          worker: { firstName: 'An', lastName: 'Họ', username: 'cn-a1' },
          workstation: { code: 'L1', name: 'Laser 1' },
          productionInvoice: { code: 'PI-45' },
          lines: [],
          reversedBy: null,
          cutBundleId: 52n,
          cutBundle: {
            status: 'CUTTING',
            qcReviews: [],
            steelIssue: { productionInvoice: { code: 'PI-45' } },
          },
          stepBatch: null,
          productionBatch: null,
        },
      ]);
      const rows = await service.myOutput('cn-a1');
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows[0])).toContain('TK Gop');
    });
  });

  describe('AC36: myOutput cờ isTeam', () => {
    const row = (isTeam: boolean) => ({
      id: 5n,
      kind: 'CUT',
      createdAt: new Date('2026-12-08T03:00:00Z'),
      reportedById: 'tk-gop',
      workerId: 'cn-a1',
      reportedBy: { firstName: 'Gop', lastName: 'TK', username: 'tk-gop' },
      workstation: null,
      productionInvoice: { code: 'PI-45' },
      lines: [],
      reversedBy: null,
      cutBundleId: 52n,
      cutBundle: {
        isTeam,
        status: 'CUTTING',
        qcReviews: [],
        steelIssue: { productionInvoice: { code: 'PI-45' } },
      },
      stepBatch: null,
      productionBatch: null,
    });

    it('AC36: lần thuộc đợt cả tổ có isTeam = true, lần thuộc đợt riêng có isTeam = false', async () => {
      prisma.floorReport.findMany.mockResolvedValue([row(true), { ...row(false), id: 6n }]);
      const rows = (await service.myOutput('cn-a1')) as unknown as { isTeam: boolean }[];
      expect(rows.map((r) => r.isTeam)).toEqual([true, false]);
    });
  });

  describe('AC10 / AC17: chọn lô sắt khi nhập thay (đợt cả tổ)', () => {
    /** Mô phỏng điều kiện Prisma của `bundles` trong pickCutTargetIssue trên dữ liệu cho sẵn. */
    const issuesWith = (list: { id: bigint; bundles: BundleFixture[] }[]) =>
      prisma.steelIssue.findMany.mockImplementation(
        (a: {
          select: {
            bundles: {
              where: {
                status: string;
                productionOrderId: bigint;
                isTeam?: boolean;
                OR?: { openedById: string | null }[];
              };
            };
          };
        }) => {
          const w = a.select.bundles.where;
          return Promise.resolve(
            list.map((i) => ({
              id: i.id,
              bundles: i.bundles
                .filter(
                  (b) =>
                    b.status === w.status &&
                    b.orderId === w.productionOrderId &&
                    (w.isTeam === undefined || b.isTeam === w.isTeam) &&
                    (w.OR === undefined || w.OR.some((c) => c.openedById === b.openedById)),
                )
                .map((b) => ({ id: b.id })),
            })),
          );
        },
      );
    const bundle = (id: bigint, isTeam: boolean, openedById: string | null): BundleFixture => ({
      id,
      status: 'CUTTING',
      orderId: 41n,
      isTeam,
      openedById,
    });
    const actor: FloorActor = { enteredById: 'tk-gop', workerId: 'cn-a1', viaStats: true };

    beforeEach(() => {
      shops.get(1n)!.enabled = true;
    });

    it('AC10: nhập thay gọi hàm cắt với người nhập = TK gộp và actor (người làm A1, viaStats) - số vào đợt cả tổ', async () => {
      await api().reportForStats(1n, actor, cutDto, 'k-st');
      expect(steelIssues.recordCutBatch).toHaveBeenCalledTimes(1);
      const call = steelIssues.recordCutBatch.mock.calls[0] as unknown[];
      expect(call[2]).toBe('tk-gop');
      expect(call[call.length - 1]).toMatchObject({
        enteredById: 'tk-gop',
        workerId: 'cn-a1',
        viaStats: true,
      });
    });

    it('AC17: có lô sắt 11 đang giữ đợt CẢ TỔ (lô 10 chỉ có đợt riêng của A1) -> nhập thay chọn lô 11 để cộng dồn đúng đợt cả tổ', async () => {
      issuesWith([
        { id: 10n, bundles: [bundle(1n, false, 'cn-a1')] },
        { id: 11n, bundles: [bundle(2n, true, 'tk-gop')] },
      ]);
      await api().reportForStats(1n, actor, cutDto, 'k-st');
      expect((steelIssues.recordCutBatch.mock.calls as unknown[][])[0][0]).toBe('11');
    });

    it('AC22: lô 10 giữ đợt cả tổ, lô 11 giữ đợt RIÊNG của A1 -> công nhân tự báo (xưởng tắt lại) chọn lô 11, không chọn theo đợt cả tổ', async () => {
      shops.get(1n)!.enabled = false;
      issuesWith([
        { id: 10n, bundles: [bundle(1n, true, 'cn-1')] },
        { id: 11n, bundles: [bundle(2n, false, 'cn-1')] },
      ]);
      await service.report('tok', worker('PHOI'), cutDto, 'k-tb');
      expect((steelIssues.recordCutBatch.mock.calls as unknown[][])[0][0]).toBe('11');
    });
  });

  describe('AC6: nhập thay vào máy của xưởng chưa bật', () => {
    it('AC6: xưởng tắt -> 400 "Xưởng {tên} chưa bật thống kê nhập thay", không ghi', async () => {
      const actor: FloorActor = { enteredById: 'tk-gop', workerId: 'cn-a1', viaStats: true };
      const err = await api()
        .reportForStats(1n, actor, cutDto, 'k-st')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as Error).message).toBe('Xưởng Phú An chưa bật thống kê nhập thay');
      noWrite();
    });
  });

  describe('C1 (rà soát 18/12/2026): thống kê báo "Sơn xong" pallet thay công nhân', () => {
    const son = { ...laser, id: 12n, stage: 'SON', kind: 'PIECE', workshopId: 1n };
    const actor: FloorActor = { enteredById: 'tk-1', workerId: 'cn-son', viaStats: true };
    const prepared = {
      qty: 12,
      short: false,
      reason: null,
      palletId: 1n,
      palletCode: 'P-01',
      loadId: 5n,
      loadQty: 12,
      productionInvoiceId: 45n,
      productionOrderId: 41n,
      pieceId: 334n,
      warehouseCode: 'phoi-son-han-son-pa',
    };
    beforeEach(() => {
      shops.get(1n)!.enabled = true;
      prisma.workstation.findUnique.mockResolvedValue(son);
      prisma.pallet.findUnique.mockResolvedValue({
        qrToken: 'pal',
        code: 'P-01',
        warehouse: { workshopId: 1n },
      });
      pallets.preparePaint.mockResolvedValue({ replay: false, prepared });
      stages.listReportablePis.mockResolvedValue([{ productionInvoiceId: 45n }]);
    });

    it('xưởng bật thống kê: KHÔNG 403 như công nhân; ghi đợt Sơn cả tổ, người nhập = thống kê, người làm = công nhân', async () => {
      await expect(
        service.paintPalletForStats(12n, '1', actor, { qty: 12 }, 'k-tk'),
      ).resolves.toHaveProperty('short', false);
      expect(pallets.preparePaint).toHaveBeenCalledWith('pal', { qty: 12 }, 'k-tk');
      const call = productionBatches.recordProductionBatch.mock.calls[0] as [
        string,
        unknown,
        string,
        unknown,
        string,
        {
          workstationId: bigint;
          afterWriteInTx: (
            tx: unknown,
            w: { productionBatchId: bigint; floorReportId: bigint },
          ) => Promise<void>;
        },
        FloorActor,
      ];
      expect(call[0]).toBe('41');
      expect(call[1]).toEqual({ pieceId: '334', qty: 12, stage: 'SON' });
      expect(call[2]).toBe('tk-1');
      expect(call[5]).toMatchObject({ workstationId: 12n });
      expect(call[6]).toEqual({ enteredById: 'tk-1', workerId: 'cn-son', viaStats: true });
      const tx = { palletLoad: { update: jest.fn() } };
      await call[5].afterWriteInTx(tx, { productionBatchId: 106n, floorReportId: 9n });
      expect(pallets.markPaintedInTx).toHaveBeenCalledWith(tx, prepared, {
        productionBatchId: 106n,
        floorReportId: 9n,
        userId: 'tk-1',
      });
      expect(tx.palletLoad.update).toHaveBeenCalledWith({
        where: { id: 5n },
        data: { paintedWorkerId: 'cn-son' },
      });
    });

    it('pallet ở kho Sơn của xưởng khác -> 409, không chuẩn bị / ghi', async () => {
      prisma.pallet.findUnique.mockResolvedValue({
        qrToken: 'pal',
        code: 'P-01',
        warehouse: { workshopId: 2n },
      });
      await expect(service.paintPalletForStats(12n, '1', actor, {}, 'k-x')).rejects.toThrow(
        'nằm ở kho Sơn của xưởng khác',
      );
      expect(pallets.preparePaint).not.toHaveBeenCalled();
      expect(productionBatches.recordProductionBatch).not.toHaveBeenCalled();
    });

    it('điểm không phải điểm báo mảnh Sơn -> 400', async () => {
      prisma.workstation.findUnique.mockResolvedValue({ ...son, stage: 'HAN' });
      await expect(service.paintPalletForStats(12n, '1', actor, {}, 'k-h')).rejects.toThrow(
        BadRequestException,
      );
      expect(productionBatches.recordProductionBatch).not.toHaveBeenCalled();
    });

    it('lệnh chưa báo Sơn được ở xưởng này -> 409, không ghi', async () => {
      stages.listReportablePis.mockResolvedValue([]);
      await expect(service.paintPalletForStats(12n, '1', actor, {}, 'k-n')).rejects.toThrow(
        'khung Hàn',
      );
      expect(productionBatches.recordProductionBatch).not.toHaveBeenCalled();
    });

    it('QA 19/12: SKU đang tạm dừng -> câu chặn nói rõ SKU + LSX đang tạm dừng (không rơi vào câu chung)', async () => {
      prisma.productionOrder.findUniqueOrThrow.mockResolvedValue({
        floorStage: 'PAUSED',
        productionInvoiceItemId: 21n,
      });
      await expect(service.paintPalletForStats(12n, '1', actor, {}, 'k-p')).rejects.toThrow(
        'SKU PB-SP1 của lệnh GP-190 đang tạm dừng',
      );
      expect(productionBatches.recordProductionBatch).not.toHaveBeenCalled();
    });

    it('QA 19/12: gửi lại cùng khoá một lần "Báo thiếu" -> trả short: true theo số đã ghi trên pallet', async () => {
      pallets.preparePaint.mockResolvedValue({ replay: true });
      pallets.workerView.mockResolvedValue({
        enabled: true,
        pallet: { load: { qty: 12, paintedQty: 9 } },
      });
      await expect(
        service.paintPalletForStats(12n, '1', actor, { qty: 9, shortReason: 'thiếu' }, 'k-r'),
      ).resolves.toMatchObject({ short: true, productionBatch: null });
      expect(productionBatches.recordProductionBatch).not.toHaveBeenCalled();
    });
  });
});
