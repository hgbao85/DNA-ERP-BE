import { BadRequestException } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { Prisma } from '../../generated/prisma/client';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { BomRevisionsService } from '../bom-revisions/bom-revisions.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CloudinaryService } from '../uploads/cloudinary.service';
import { SkusService } from './skus.service';

/**
 * Gói màn Sếp - việc 6 (spec L11, AC-6.x): chỉ được GỬI SKU mới lên Giám đốc (nhánh xác nhận làm đủ 2 mốc forwarded)
 * khi SKU có số bộ / cont hợp lệ (nhập tay >= 1, hoặc đủ dài, rộng, cao thùng và thể tích cont tính ra >= 1).
 * Quyết định Q4: SKU ĐANG chờ Giám đốc mà trống số vẫn được Giám đốc duyệt (không chặn ở bước duyệt).
 */

const SKU_CODE = 'SKU-01';
const dec = (n: number) => new Prisma.Decimal(n);

const MSG_THIEU_SO =
  `SKU ${SKU_CODE} chưa có số bộ / cont. Nhập "Load cont nhập tay" hoặc đủ dài, rộng, cao thùng ` +
  `ở mục Thùng & load cont rồi bấm xác nhận lại.`;
const MSG_THIEU_THE_TICH_CONT =
  `SKU ${SKU_CODE} chưa tính được số bộ / cont vì phần mềm chưa có thể tích cont - nhờ Admin nhập ` +
  `thể tích cont ở Cấu hình hệ thống, hoặc nhập "Load cont nhập tay".`;
const MSG_THUNG_QUA_LON =
  `SKU ${SKU_CODE}: thùng × số thùng / bộ lớn hơn 1 cont nên số bộ / cont ra 0 - kiểm lại kích thước ` +
  `thùng hoặc nhập "Load cont nhập tay".`;
const MSG_TAY_DUOI_1 = `SKU ${SKU_CODE}: Load cont nhập tay phải từ 1 trở lên.`;

interface ProductState {
  id: bigint;
  factoryCode: string;
  name: string;
  boxLengthCm: Prisma.Decimal | null;
  boxWidthCm: Prisma.Decimal | null;
  boxHeightCm: Prisma.Decimal | null;
  boxesPerSet: number;
  loadContManual: number | null;
  loadContFormula: number | null;
  loadCont: number | null;
  boxVolumeM3: Prisma.Decimal | null;
}

/** Dữ liệu thùng của SKU (mặc định: trống hết). */
type BoxOverrides = Partial<
  Pick<ProductState, 'loadContManual' | 'loadCont' | 'loadContFormula' | 'boxesPerSet'>
> & { l?: number | null; w?: number | null; h?: number | null };

/** Prisma giả: chỉ khai các hàm spec này đụng tới bằng kiểu jest.Mock (không dùng any). */
interface MockPrisma {
  planForm: Record<'findUnique' | 'update' | 'updateMany' | 'findUniqueOrThrow', jest.Mock>;
  auditLog: Record<'create' | 'findMany', jest.Mock>;
  [model: string]: unknown;
}

describe('SkusService - chặn gửi SKU lên Giám đốc khi thiếu số bộ / cont (QA việc 6)', () => {
  let service: SkusService;
  let product: ProductState;
  let containerVolumeM3: number;
  let notifEmit: jest.Mock;
  let prisma: MockPrisma;
  let writtenLoadCont: unknown[];

  const makeProduct = (o: BoxOverrides = {}): ProductState => ({
    id: 2n,
    factoryCode: SKU_CODE,
    name: 'Ghe A',
    boxLengthCm: o.l == null ? null : dec(o.l),
    boxWidthCm: o.w == null ? null : dec(o.w),
    boxHeightCm: o.h == null ? null : dec(o.h),
    boxesPerSet: o.boxesPerSet ?? 1,
    loadContManual: o.loadContManual ?? null,
    loadContFormula: o.loadContFormula ?? null,
    loadCont: o.loadCont ?? null,
    boxVolumeM3: null,
  });

  const planForm = (over: Record<string, unknown> = {}) => ({
    id: 5n,
    salesOrderId: 1n,
    mfgProductId: 2n,
    productionInvoiceId: null,
    status: 'IN_PROGRESS',
    note: null,
    origin: null,
    bossApproveIdempotencyKey: null,
    bossRejectReason: null,
    manhForwardedAt: null,
    detailForwardedAt: null,
    createdById: 'user-1',
    createdAt: new Date(),
    updatedAt: new Date(),
    mfgProduct: product,
    salesOrder: { customer: { name: 'Khach A' } },
    productionInvoice: null,
    manhReviews: [{ group: 'SAT', status: 'APPROVED' }],
    detailReviews: [{ group: 'DAY_SON', status: 'APPROVED' }],
    ...over,
  });

  /** Nhánh chi tiết là nhánh cuối (mảnh đã xác nhận trước). */
  const detailIsLast = () =>
    prisma.planForm.findUnique.mockImplementation(() =>
      Promise.resolve(planForm({ manhForwardedAt: new Date('2026-12-10T01:00:00Z') })),
    );
  /** Nhánh mảnh là nhánh cuối (chi tiết đã xác nhận trước). */
  const manhIsLast = () =>
    prisma.planForm.findUnique.mockImplementation(() =>
      Promise.resolve(planForm({ detailForwardedAt: new Date('2026-12-10T01:00:00Z') })),
    );

  beforeEach(() => {
    product = makeProduct();
    containerVolumeM3 = 68;
    writtenLoadCont = [];
    notifEmit = jest.fn().mockResolvedValue(undefined);
    const recordWrite = (args: { data?: { loadCont?: unknown } }) => {
      if (args?.data && 'loadCont' in args.data) writtenLoadCont.push(args.data.loadCont);
      return Promise.resolve(product);
    };
    const productModel = () => ({
      findUnique: jest.fn(() => Promise.resolve(product)),
      findUniqueOrThrow: jest.fn(() => Promise.resolve(product)),
      findFirst: jest.fn(() => Promise.resolve(product)),
      update: jest.fn(recordWrite),
      updateMany: jest.fn((a: { data?: { loadCont?: unknown } }) => {
        void recordWrite(a);
        return Promise.resolve({ count: 1 });
      }),
    });
    const configRow = () => ({ id: 1, containerVolumeM3: dec(containerVolumeM3) });
    prisma = {
      planForm: {
        findUnique: jest.fn(() => Promise.resolve(planForm())),
        update: jest.fn(() => Promise.resolve(planForm({ status: 'WAITING_BOSS_APPROVAL' }))),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        // sau khi ghi mốc nhánh này, đọc lại: cả 2 mốc đều có (nhánh kia đã forward từ trước)
        findUniqueOrThrow: jest.fn(() =>
          Promise.resolve(
            planForm({
              manhForwardedAt: new Date('2026-12-10T01:00:00Z'),
              detailForwardedAt: new Date('2026-12-10T01:05:00Z'),
            }),
          ),
        ),
      },
      mfgProduct: productModel(),
      systemConfig: {
        findUniqueOrThrow: jest.fn(() => Promise.resolve(configRow())),
        findUnique: jest.fn(() => Promise.resolve(configRow())),
        findFirst: jest.fn(() => Promise.resolve(configRow())),
      },
      bomRevision: { findFirst: jest.fn().mockResolvedValue(null) },
      auditLog: { create: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma))),
    };
    // tx dùng chung 1 đối tượng với prisma: model con (mfgProduct...) cũng có sẵn trên tx
    const cls = { isActive: jest.fn().mockReturnValue(false), get: jest.fn(), getId: jest.fn() };
    service = new SkusService(
      prisma as unknown as PrismaServiceType,
      {
        activateInTransaction: jest.fn(),
      } as unknown as BomRevisionsService,
      { deleteByUrl: jest.fn() } as unknown as CloudinaryService,
      {
        emit: notifEmit,
        resolve: jest.fn().mockResolvedValue(undefined),
      } as unknown as NotificationsService,
      cls as unknown as ClsService<AppClsStore>,
    );
    // Phần dựng response (đọc định mức) không thuộc việc 6 - chặn để test chỉ nhìn hành vi cổng.
    (
      service as unknown as { toResponseDtoWithQuota: (pf: { status: string }) => unknown }
    ).toResponseDtoWithQuota = (pf) => Promise.resolve({ status: pf.status });
  });

  const sentToBossEmitted = () =>
    notifEmit.mock.calls.some((c: unknown[]) => c[0] === 'SKU_SENT_TO_BOSS');

  /** Kỳ vọng: bị chặn với đúng câu, không gửi Giám đốc, không có ghi trạng thái chờ Giám đốc. */
  const expectBlocked = async (run: () => Promise<unknown>, message?: string) => {
    const err = await run().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(BadRequestException);
    if (message) expect((err as BadRequestException).message).toBe(message);
    expect(prisma.planForm.update).not.toHaveBeenCalled();
    expect(sentToBossEmitted()).toBe(false);
    // không ghi nhật ký "đã xác nhận nhánh" cho lần bị chặn
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  };

  describe('thiếu số bộ / cont -> 400 đúng câu', () => {
    it('AC-6.1: nhánh mảnh đã xong, chưa có số, thiếu kích thước -> approve-detail 400 đúng câu (mã SKU)', async () => {
      detailIsLast();
      await expectBlocked(() => service.approveDetail('5', 'khsx-1'), MSG_THIEU_SO);
    });

    it('AC-6.6b: nhánh chi tiết xong trước, chưa có số -> approve-parts 400 như AC-6.1', async () => {
      manhIsLast();
      await expectBlocked(() => service.approveParts('5', 'khsx-1'), MSG_THIEU_SO);
    });

    it('AC-6.4: chỉ có 2 kích thước (thiếu cao), "số thùng / bộ = 1" mặc định không tính là đã nhập -> 400 như AC-6.1', async () => {
      product = makeProduct({ l: 120, w: 80, h: null, boxesPerSet: 1 });
      detailIsLast();
      await expectBlocked(() => service.approveDetail('5', 'khsx-1'), MSG_THIEU_SO);
    });

    it('AC-6.1: chỉ có số thùng / bộ = 3, không kích thước, không nhập tay -> 400', async () => {
      product = makeProduct({ boxesPerSet: 3 });
      detailIsLast();
      await expectBlocked(() => service.approveDetail('5', 'khsx-1'), MSG_THIEU_SO);
    });

    it('AC-6.9: SKU từng bị Giám đốc từ chối rồi xoá trống số -> xác nhận lại nhánh cuối vẫn bị chặn', async () => {
      product = makeProduct({ loadCont: null, loadContManual: null });
      prisma.planForm.findUnique.mockImplementation(() =>
        Promise.resolve(
          planForm({
            bossRejectReason: 'Sai màu',
            manhForwardedAt: new Date('2026-12-10T01:00:00Z'),
          }),
        ),
      );
      await expectBlocked(() => service.approveDetail('5', 'khsx-1'), MSG_THIEU_SO);
    });
  });

  describe('số nhập tay không hợp lệ -> 400', () => {
    it('AC-6.12: nhập tay 0 (0,4 lưu thành 0) -> 400 "Load cont nhập tay phải từ 1 trở lên"', async () => {
      product = makeProduct({ loadContManual: 0, loadCont: 0 });
      detailIsLast();
      await expectBlocked(() => service.approveDetail('5', 'khsx-1'), MSG_TAY_DUOI_1);
    });

    it('AC-6.12: nhập tay âm -> 400, không gửi Giám đốc', async () => {
      product = makeProduct({ loadContManual: -5, loadCont: -5 });
      detailIsLast();
      await expectBlocked(() => service.approveDetail('5', 'khsx-1'));
    });
  });

  describe('công thức từ kích thước thùng', () => {
    it('AC-6.10: đủ 3 kích thước nhưng thể tích cont trong cấu hình trống -> 400 đúng câu nhờ Admin', async () => {
      product = makeProduct({ l: 120, w: 80, h: 60 });
      containerVolumeM3 = 0;
      detailIsLast();
      await expectBlocked(() => service.approveDetail('5', 'khsx-1'), MSG_THIEU_THE_TICH_CONT);
    });

    it('AC-6.11: thùng lớn hơn 1 cont (công thức ra 0), không nhập tay -> 400 đúng câu', async () => {
      product = makeProduct({ l: 1000, w: 1000, h: 1000 }); // 1000 m3 > cont 68 m3
      detailIsLast();
      await expectBlocked(() => service.approveDetail('5', 'khsx-1'), MSG_THUNG_QUA_LON);
    });

    it('AC-6.11: thùng nhỏ nhưng nhiều thùng / bộ làm cả bộ lớn hơn 1 cont -> 400', async () => {
      product = makeProduct({ l: 120, w: 80, h: 60, boxesPerSet: 200 }); // 0,576 m3 x 200 = 115 m3 > 68
      detailIsLast();
      await expectBlocked(() => service.approveDetail('5', 'khsx-1'), MSG_THUNG_QUA_LON);
    });
  });

  describe('có số hợp lệ -> qua, SKU sang chờ Giám đốc + báo Giám đốc', () => {
    it('AC-6.2: nhập tay 40 -> approve-detail qua, SKU_SENT_TO_BOSS 1 lần', async () => {
      product = makeProduct({ loadContManual: 40, loadCont: 40 });
      detailIsLast();
      const res = (await service.approveDetail('5', 'khsx-1')) as unknown as { status: string };
      expect(res.status).toBe('WAITING_BOSS_APPROVAL');
      expect(
        notifEmit.mock.calls.filter((c: unknown[]) => c[0] === 'SKU_SENT_TO_BOSS'),
      ).toHaveLength(1);
    });

    it('AC-6.3: dài 120 x rộng 80 x cao 60, không nhập tay, cont 68 m3 -> qua (cả 2 thứ tự nhánh)', async () => {
      product = makeProduct({ l: 120, w: 80, h: 60, loadCont: 118, loadContFormula: 118 });
      detailIsLast();
      await expect(service.approveDetail('5', 'khsx-1')).resolves.toBeDefined();
      expect(sentToBossEmitted()).toBe(true);

      notifEmit.mockClear();
      manhIsLast();
      await expect(service.approveParts('5', 'khsx-1')).resolves.toBeDefined();
      expect(sentToBossEmitted()).toBe(true);
    });

    it('AC-6.13: kích thước nhập LÚC CHƯA có thể tích cont (loadCont lưu null), nay cont có 68 m3 -> gửi được và ghi lại loadCont = 118', async () => {
      product = makeProduct({ l: 120, w: 80, h: 60, loadCont: null, loadContFormula: null });
      detailIsLast();
      await expect(service.approveDetail('5', 'khsx-1')).resolves.toBeDefined();
      expect(sentToBossEmitted()).toBe(true);
      expect(writtenLoadCont).toContain(118);
    });
  });

  describe('chỉ chặn ở nhánh làm đủ 2 mốc', () => {
    it('AC-6.5: SKU trống số, nhánh mảnh là nhánh ĐẦU (chi tiết chưa xong) -> xác nhận thành công, chưa gửi Giám đốc', async () => {
      // chưa nhánh nào forward: sau khi ghi mốc mảnh, chi tiết vẫn null
      prisma.planForm.findUniqueOrThrow.mockImplementation(() =>
        Promise.resolve(planForm({ manhForwardedAt: new Date('2026-12-10T01:00:00Z') })),
      );
      const res = (await service.approveParts('5', 'khsx-1')) as unknown as { status: string };
      expect(res.status).toBe('IN_PROGRESS');
      expect(sentToBossEmitted()).toBe(false);
    });

    it('AC-6.5: SKU trống số, nhánh chi tiết là nhánh ĐẦU -> xác nhận thành công', async () => {
      prisma.planForm.findUniqueOrThrow.mockImplementation(() =>
        Promise.resolve(planForm({ detailForwardedAt: new Date('2026-12-10T01:00:00Z') })),
      );
      await expect(service.approveDetail('5', 'khsx-1')).resolves.toBeDefined();
      expect(sentToBossEmitted()).toBe(false);
    });
  });

  describe('Q4: bước Giám đốc duyệt KHÔNG bị chặn vì thiếu số bộ / cont', () => {
    it('SKU đang chờ Giám đốc mà trống số bộ / cont -> Giám đốc duyệt vẫn được (APPROVED)', async () => {
      product = makeProduct(); // trống hết
      prisma.planForm.findUnique.mockImplementation(() =>
        Promise.resolve(planForm({ status: 'WAITING_BOSS_APPROVAL' })),
      );
      prisma.planForm.findUniqueOrThrow.mockImplementation(() =>
        Promise.resolve(planForm({ status: 'APPROVED' })),
      );
      const res = (await service.approve('5', 'key-1', 'boss-1')) as unknown as { status: string };
      expect(res.status).toBe('APPROVED');
      expect(prisma.planForm.updateMany).toHaveBeenCalledWith({
        where: { id: 5n, status: 'WAITING_BOSS_APPROVAL' },
        data: expect.objectContaining({ status: 'APPROVED' }) as unknown,
      });
    });
  });
});
