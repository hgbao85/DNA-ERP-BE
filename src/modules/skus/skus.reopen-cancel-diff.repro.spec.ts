import { ClsService } from 'nestjs-cls';
import { Prisma } from '../../generated/prisma/client';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { BomRevisionsService } from '../bom-revisions/bom-revisions.service';
import { CloudinaryService } from '../uploads/cloudinary.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification-types';
import { BUSINESS_ROLES } from '../../common/constants/roles.constant';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { SkusService } from './skus.service';

/**
 * Test tái hiện lỗi 1 đợt 2 BE (18/12/2026), contract ở .claude/bao-cao/sua-loi-vua-1812/thiet-ke.md:
 * - L1-8: huỷ sửa lại lúc chờ Sếp -> tin SKU_REOPEN_CANCELLED (Giám đốc + KHSX, không gửi người bấm).
 * - L1-6: GET /skus/:id có reopenDiff (null khi không sửa lại).
 *
 * Mock BomRevision theo cách reconstructQuotaBatch đang đọc: bomRevision.findMany (sourcePlanFormId in [...] -> bản DRAFT của SKU;
 * status ACTIVE -> bản đang dùng) + findFirst cùng dữ liệu; các bảng dòng con lọc theo where.bomRevisionId (in / bằng) nên dev
 * đọc thêm bản ACTIVE (id 10) vẫn nhận đúng dòng. Dòng so sánh: bomAccessoryItem kind PACKAGING (Nhãn khoá thùng) qty 1 -> 2.
 */

const PF_ID = 5n;
const PRODUCT_ID = 2n;
const ACTIVE_REV = 10n;
const DRAFT_REV = 11n;

interface ReopenDiffLine {
  branch: string;
  group: string;
  item: string;
  unit: string | null;
  oldQty: number | null;
  newQty: number | null;
}
interface ReopenDiff {
  activeRevisionId: string | null;
  draftRevisionId: string | null;
  lines: ReopenDiffLine[];
}
type SkuWithDiff = { reopened: boolean; reopenDiff?: ReopenDiff | null };

type Where = {
  status?: string;
  sourcePlanFormId?: bigint | { in: bigint[] };
  bomRevisionId?: bigint | { in: bigint[] };
};
const revs = [
  { id: ACTIVE_REV, mfgProductId: PRODUCT_ID, status: 'ACTIVE', sourcePlanFormId: null },
  { id: DRAFT_REV, mfgProductId: PRODUCT_ID, status: 'DRAFT', sourcePlanFormId: PF_ID },
];
const matchRev = (where: Where | undefined) =>
  revs.filter((r) => {
    if (where?.status && r.status !== where.status) return false;
    const src = where?.sourcePlanFormId;
    if (src === undefined) return true;
    const ids = typeof src === 'bigint' ? [src] : src.in;
    return r.sourcePlanFormId != null && ids.includes(r.sourcePlanFormId);
  });

const label = {
  id: 77n,
  materialId: 31n,
  kind: 'PACKAGING',
  spec: null,
  material: {
    code: 'NHAN-KT',
    name: 'Nhãn khóa thùng',
    spec: null,
    unit: 'cái',
    detailKind: null,
    materialGroupId: 904n,
  },
};
const accessoryRows = [
  { ...label, id: 77n, bomRevisionId: ACTIVE_REV, qtyPerUnit: new Prisma.Decimal(1) },
  { ...label, id: 78n, bomRevisionId: DRAFT_REV, qtyPerUnit: new Prisma.Decimal(2) },
];
const childRows = <T extends { bomRevisionId: bigint }>(rows: T[]) =>
  jest.fn((args?: { where?: Where }) => {
    const w = args?.where?.bomRevisionId;
    const ids = w === undefined ? null : typeof w === 'bigint' ? [w] : w.in;
    return Promise.resolve(ids ? rows.filter((r) => ids.includes(r.bomRevisionId)) : rows);
  });

describe('SkusService - huỷ sửa lại: tin rút bản sửa + bảng thay đổi (lỗi 1 đợt 2)', () => {
  let service: SkusService;
  let notifications: { emit: jest.Mock; resolve: jest.Mock };
  let planFormRow: Record<string, unknown>;
  let prisma: Record<string, unknown>;

  const t0 = new Date('2026-12-01T00:00:00Z');
  const pfRow = (overrides: Record<string, unknown> = {}) => ({
    id: PF_ID,
    salesOrderId: 1n,
    mfgProductId: PRODUCT_ID,
    productionInvoiceId: null,
    status: 'WAITING_BOSS_APPROVAL',
    note: null,
    origin: null,
    bossApproveIdempotencyKey: null,
    bossRejectReason: null,
    manhForwardedAt: t0,
    detailForwardedAt: t0,
    createdById: 'user-1',
    createdAt: t0,
    updatedAt: t0,
    mfgProduct: { id: PRODUCT_ID, factoryCode: 'SKU-01', name: 'Ghe A' },
    salesOrder: { customer: { name: 'Khach A' } },
    productionInvoice: null,
    manhReviews: [{ group: 'SAT', status: 'APPROVED' }],
    detailReviews: [{ group: 'DAY_SON', status: 'APPROVED' }],
    ...overrides,
  });
  const empty = () => ({ findMany: jest.fn().mockResolvedValue([]) });

  beforeEach(() => {
    planFormRow = pfRow();
    const review = { updateMany: jest.fn() };
    prisma = {
      planForm: {
        findUnique: jest.fn(() => Promise.resolve(planFormRow)),
        findUniqueOrThrow: jest.fn(() => Promise.resolve(pfRow({ status: 'APPROVED' }))),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      planFormManhReview: review,
      planFormDetailReview: review,
      bomRevision: {
        findMany: jest.fn((a?: { where?: Where }) => Promise.resolve(matchRev(a?.where))),
        findFirst: jest.fn((a?: { where?: Where }) =>
          Promise.resolve(matchRev(a?.where)[0] ?? null),
        ),
      },
      materialGroup: { findMany: jest.fn().mockResolvedValue([]) },
      bomPiece: empty(),
      pieceBom: empty(),
      pieceMaterialItem: empty(),
      pieceMaterialYield: empty(),
      consumableBom: empty(),
      bomOption: empty(),
      bomAccessoryItem: { findMany: childRows(accessoryRows) },
      auditLog: { create: jest.fn() },
    };
    prisma.$transaction = jest.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma)));
    notifications = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue(undefined),
    };
    const bomRevisions = { discardReopenDraft: jest.fn() };
    const cls = { isActive: jest.fn().mockReturnValue(false), get: jest.fn(), getId: jest.fn() };
    service = new SkusService(
      prisma as unknown as PrismaServiceType,
      bomRevisions as unknown as BomRevisionsService,
      { deleteByUrl: jest.fn() } as unknown as CloudinaryService,
      notifications as unknown as NotificationsService,
      cls as unknown as ClsService<AppClsStore>,
    );
  });

  // L1-8 (Người bấm có thể được truyền vào làm tham số thứ 2; ép kiểu để test không vướng chữ ký hiện tại.)
  const cancelAs = (actorId: string) =>
    (service.cancelReopen as (id: string, actorUserId?: string) => Promise<unknown>).call(
      service,
      '5',
      actorId,
    );

  it('L1-8: huỷ sửa lại lúc chờ Sếp -> phát tin SKU_REOPEN_CANCELLED, loại trừ người bấm', async () => {
    await cancelAs('user-spec');

    expect(notifications.emit).toHaveBeenCalledWith(
      'SKU_REOPEN_CANCELLED',
      expect.objectContaining({ entityId: '5', actorId: 'user-spec' }),
    );
  });

  it('L1-8: loại tin SKU_REOPEN_CANCELLED báo Giám đốc + KHSX, là tin thông tin, không gửi người bấm', () => {
    const def = NOTIFICATION_TYPES['SKU_REOPEN_CANCELLED'] as
      (typeof NOTIFICATION_TYPES)[string] | undefined;
    expect(def).toBeDefined();
    expect(def!.category).not.toBe('ACTION_REQUIRED');
    expect(def!.notifyActor).not.toBe(true);
    const params = { factoryCode: 'SKU-01', productName: 'Ghe A', hasSalesOrder: false };
    expect(def!.recipients(params).roles).toEqual(
      expect.arrayContaining([BUSINESS_ROLES.BOSS, BUSINESS_ROLES.PRODUCTION_PLANNER]),
    );
    expect(def!.title(params)).toBe('Đã rút bản sửa định mức: SKU-01');
  });

  it('L1-6: SKU đang sửa lại, bản sửa đổi Nhãn khóa thùng 1 -> 2: findOne trả reopenDiff đúng 1 dòng DETAIL', async () => {
    planFormRow = pfRow({ status: 'IN_PROGRESS' });

    const dto = (await service.findOne('5')) as unknown as SkuWithDiff;

    expect(dto.reopened).toBe(true);
    expect(dto.reopenDiff).toBeDefined();
    expect(dto.reopenDiff?.activeRevisionId).toBe(ACTIVE_REV.toString());
    expect(dto.reopenDiff?.draftRevisionId).toBe(DRAFT_REV.toString());
    expect(dto.reopenDiff?.lines).toHaveLength(1);
    expect(dto.reopenDiff?.lines[0]).toEqual(
      expect.objectContaining({ branch: 'DETAIL', oldQty: 1, newQty: 2 }),
    );
    expect(dto.reopenDiff?.lines[0].item).toContain('NHAN-KT');
  });

  it('L1-6: SKU không sửa lại (APPROVED, không có bản nháp) -> reopenDiff === null', async () => {
    planFormRow = pfRow({ status: 'APPROVED' });
    (prisma.bomRevision as { findMany: jest.Mock }).findMany.mockImplementation(
      (a?: { where?: Where }) =>
        Promise.resolve(matchRev(a?.where).filter((r) => r.status === 'ACTIVE')),
    );

    const dto = (await service.findOne('5')) as unknown as SkuWithDiff;

    expect(dto.reopened).toBe(false);
    expect(dto.reopenDiff).toBeNull();
  });
});
