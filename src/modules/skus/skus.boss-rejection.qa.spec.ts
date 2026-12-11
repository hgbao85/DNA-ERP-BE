import { ConflictException } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { BomRevisionsService } from '../bom-revisions/bom-revisions.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CloudinaryService } from '../uploads/cloudinary.service';
import { SkusService } from './skus.service';

/**
 * Gói màn Sếp - việc 7 phần SKU (spec L12, AC-7.1, 7.3, 7.4, 7.7, 7.9): Giám đốc từ chối SKU mới thì ghi 1 dòng lịch sử
 * (`recordBossRejection`, kind 'SKU') TRONG transaction của lần từ chối; lý do trim, rỗng -> null; ghi lỗi thì cả lần từ chối
 * bị huỷ. Không ghi khi không phải Giám đốc từ chối (duyệt, SKU không còn chờ Giám đốc).
 */

const SKU_CODE = 'MY-313';

/** Prisma giả: chỉ khai các hàm spec này đụng tới bằng kiểu jest.Mock (không dùng any). */
interface MockPrisma {
  planForm: Record<'findUnique' | 'update' | 'updateMany' | 'findUniqueOrThrow', jest.Mock>;
  auditLog: Record<'create' | 'findMany', jest.Mock>;
  [model: string]: unknown;
}

describe('SkusService - lịch sử Giám đốc từ chối SKU (QA việc 7)', () => {
  let service: SkusService;
  let notifEmit: jest.Mock;
  let bossRejectionCreate: jest.Mock;
  /** true khi đang bên trong callback của $transaction. */
  let inTx: boolean;
  /** Ghi nhận create của bossRejection được gọi trong hay ngoài transaction. */
  let createdInTx: boolean[];
  let prisma: MockPrisma;

  const planForm = (over: Record<string, unknown> = {}) => ({
    id: 5n,
    salesOrderId: 1n,
    mfgProductId: 2n,
    productionInvoiceId: null,
    status: 'WAITING_BOSS_APPROVAL',
    note: null,
    origin: null,
    bossApproveIdempotencyKey: null,
    bossRejectReason: null,
    manhForwardedAt: new Date('2026-12-10T01:00:00Z'),
    detailForwardedAt: new Date('2026-12-10T01:05:00Z'),
    createdById: 'user-1',
    createdAt: new Date(),
    updatedAt: new Date(),
    mfgProduct: { id: 2n, factoryCode: SKU_CODE, name: 'Ghe A' },
    salesOrder: { customer: { name: 'Khach A' } },
    productionInvoice: null,
    manhReviews: [],
    detailReviews: [],
    ...over,
  });

  beforeEach(() => {
    inTx = false;
    createdInTx = [];
    notifEmit = jest.fn().mockResolvedValue(undefined);
    bossRejectionCreate = jest.fn(() => {
      createdInTx.push(inTx);
      return Promise.resolve({ id: 1n });
    });
    prisma = {
      planForm: {
        findUnique: jest.fn(() => Promise.resolve(planForm())),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn(() => Promise.resolve(planForm({ status: 'IN_PROGRESS' }))),
      },
      planFormManhReview: { updateMany: jest.fn() },
      planFormDetailReview: { updateMany: jest.fn() },
      bomRevision: { findFirst: jest.fn().mockResolvedValue(null) },
      bossRejection: { create: bossRejectionCreate },
      auditLog: { create: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (cb: (tx: unknown) => unknown) => {
        inTx = true;
        try {
          return await cb(prisma);
        } finally {
          inTx = false;
        }
      }),
    };
    const cls = { isActive: jest.fn().mockReturnValue(false), get: jest.fn(), getId: jest.fn() };
    service = new SkusService(
      prisma as unknown as PrismaServiceType,
      { activateInTransaction: jest.fn() } as unknown as BomRevisionsService,
      { deleteByUrl: jest.fn() } as unknown as CloudinaryService,
      {
        emit: notifEmit,
        resolve: jest.fn().mockResolvedValue(undefined),
      } as unknown as NotificationsService,
      cls as unknown as ClsService<AppClsStore>,
    );
    (
      service as unknown as { toResponseDtoWithQuota: (pf: { status: string }) => unknown }
    ).toResponseDtoWithQuota = (pf) => Promise.resolve({ status: pf.status });
  });

  it('AC-7.1: Giám đốc từ chối SKU kèm lý do -> ghi đúng 1 dòng lịch sử kind SKU, trong transaction, có SKU + người bấm', async () => {
    await service.rejectByBoss('5', 'Sai màu', 'boss-1');

    expect(bossRejectionCreate).toHaveBeenCalledTimes(1);
    expect(createdInTx).toEqual([true]);
    const arg = (bossRejectionCreate.mock.calls as unknown[][])[0][0] as {
      data: Record<string, unknown>;
    };
    expect(arg.data).toMatchObject({
      kind: 'SKU',
      planFormId: 5n,
      mfgProductId: 2n,
      reason: 'Sai màu',
      rejectedById: 'boss-1',
    });
    expect(arg.data.skusSnapshot).toEqual([
      expect.objectContaining({ skuCode: SKU_CODE, skuName: 'Ghe A' }),
    ]);
  });

  it('AC-7.4: lý do có khoảng trắng 2 đầu -> lưu đã trim', async () => {
    await service.rejectByBoss('5', '   Sai màu   ', 'boss-1');
    const arg = (bossRejectionCreate.mock.calls as unknown[][])[0][0] as {
      data: { reason: unknown };
    };
    expect(arg.data.reason).toBe('Sai màu');
  });

  it.each([
    ['không ghi lý do (undefined)', undefined],
    ['chuỗi rỗng', ''],
    ['toàn dấu cách', '   '],
  ])('AC-7.4: %s -> vẫn ghi lịch sử, reason = null', async (_ten, reason) => {
    await service.rejectByBoss('5', reason, 'boss-1');
    expect(bossRejectionCreate).toHaveBeenCalledTimes(1);
    const arg = (bossRejectionCreate.mock.calls as unknown[][])[0][0] as {
      data: { reason: unknown };
    };
    expect(arg.data.reason).toBeNull();
  });

  it('AC-7.3: từ chối 2 lần -> 2 lần ghi riêng (lịch sử chỉ thêm, không ghi đè)', async () => {
    await service.rejectByBoss('5', 'Lần 1', 'boss-1');
    await service.rejectByBoss('5', 'Lần 2', 'boss-1');
    expect(bossRejectionCreate).toHaveBeenCalledTimes(2);
    const reasons = bossRejectionCreate.mock.calls.map(
      (c: unknown[]) => (c[0] as { data: { reason: unknown } }).data.reason,
    );
    expect(reasons).toEqual(['Lần 1', 'Lần 2']);
  });

  it('AC-7.7: ghi lịch sử lỗi -> cả lần từ chối bị huỷ (lỗi nổi lên), không gửi tin "Giám đốc từ chối"', async () => {
    bossRejectionCreate.mockRejectedValueOnce(new Error('insert lỗi'));
    await expect(service.rejectByBoss('5', 'Sai màu', 'boss-1')).rejects.toThrow('insert lỗi');
    expect(notifEmit.mock.calls.some((c: unknown[]) => c[0] === 'SKU_REJECTED_BY_BOSS')).toBe(
      false,
    );
  });

  it('AC-7.9: SKU không còn chờ Giám đốc (đang làm / đã duyệt) -> 409, không ghi lịch sử', async () => {
    prisma.planForm.findUnique.mockImplementation(() =>
      Promise.resolve(planForm({ status: 'IN_PROGRESS' })),
    );
    await expect(service.rejectByBoss('5', 'x', 'boss-1')).rejects.toThrow(ConflictException);
    expect(bossRejectionCreate).not.toHaveBeenCalled();
  });

  it('AC-7.9: Giám đốc duyệt chạy cùng lúc (count 0) -> 409, không ghi lịch sử', async () => {
    prisma.planForm.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(service.rejectByBoss('5', 'x', 'boss-1')).rejects.toThrow(ConflictException);
    expect(bossRejectionCreate).not.toHaveBeenCalled();
  });

  it('AC-7.9: Giám đốc DUYỆT SKU -> không ghi lịch sử từ chối', async () => {
    prisma.planForm.findUniqueOrThrow.mockImplementation(() =>
      Promise.resolve(planForm({ status: 'APPROVED' })),
    );
    await service.approve('5', 'key-1', 'boss-1');
    expect(bossRejectionCreate).not.toHaveBeenCalled();
  });
});
