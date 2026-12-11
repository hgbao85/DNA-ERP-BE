import { ClsService } from 'nestjs-cls';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { loadLenhDisplayCodes } from '../../common/utils/lenh-code.util';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { NotificationsService } from './notifications.service';
import { RecipientResolverService } from './recipient-resolver.service';

jest.mock('../../common/utils/lenh-code.util', () => ({
  loadLenhDisplayCodes: jest.fn(),
}));

/** E05 (05/12/2026): 3 loại tin còn hiện mã PI thay vì số LSX -> phải nằm trong LENH_CODE_TYPES (kiểm qua hành vi emit). */
describe('NotificationsService.emit - đổi mã PI sang số LSX (E05)', () => {
  let service: NotificationsService;
  let prisma: {
    productionInvoice: { findUnique: jest.Mock };
    notification: { create: jest.Mock; findFirst: jest.Mock };
    notificationRecipient: { createMany: jest.Mock };
    user: { findMany: jest.Mock };
  };

  beforeEach(() => {
    prisma = {
      productionInvoice: { findUnique: jest.fn().mockResolvedValue({ id: 7n }) },
      notification: {
        create: jest.fn().mockResolvedValue({ id: 'n1', createdAt: new Date('2026-12-05') }),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      notificationRecipient: { createMany: jest.fn() },
      // Gói màn Sếp (10/12): emit() tra người nhận tin sáng Giám đốc cho 5 loại "để biết" - không có Giám đốc thì không vào hàng chờ.
      user: { findMany: jest.fn().mockResolvedValue([]) },
    };
    (loadLenhDisplayCodes as jest.Mock).mockResolvedValue(new Map([['7', 'LSX-0007']]));
    service = new NotificationsService(
      prisma as unknown as PrismaServiceType,
      {
        resolve: jest.fn().mockResolvedValue(['u1']),
        dropQlsxOfOtherWorkshops: jest.fn((ids: string[]) => Promise.resolve(ids)),
      } as unknown as RecipientResolverService,
      { publishNotificationCreated: jest.fn() } as unknown as RealtimeService,
      {
        isActive: jest.fn(),
        get: jest.fn(),
        getId: jest.fn(),
      } as unknown as ClsService<AppClsStore>,
    );
  });

  const created = () =>
    (
      prisma.notification.create.mock.calls as [
        { data: { title: string; message: string; link: unknown } },
      ][]
    )[0][0].data;

  it('STAGE_HANDOVER_OVERRIDE: title có LSX-0007, không còn PI-, không có "(("', async () => {
    await service.emit('STAGE_HANDOVER_OVERRIDE', {
      entityId: '7',
      params: {
        piCode: 'PI-2026-007',
        stageLabel: 'Hàn',
        target: 'PB mảnh đan, SKU PB-SP1',
        qty: 3,
        unit: 'mảnh',
        reason: 'x',
      },
    });
    const { title, link } = created();
    expect(title).toContain('LSX-0007');
    expect(title).not.toContain('PI-2026-007');
    expect(title).not.toContain('((');
    // link vẫn dùng mã PI thật để mở đúng dòng
    expect(JSON.stringify(link)).toContain('PI_CODE:PI-2026-007');
  });

  it('WEAVING_ISSUE_TO_POINT: title hiện LSX-0007 thay vì mã PI', async () => {
    await service.emit('WEAVING_ISSUE_TO_POINT', {
      entityId: '7',
      params: {
        piCode: 'PI-2026-007',
        poNumber: 'PO-E2E-0512-1',
        pieceName: 'PB mảnh đan',
        weavingPointName: 'Điểm đan A',
        outstandingQty: 5,
        warehouseCodes: ['k1'],
      },
    });
    const { title, message } = created();
    expect(`${title} ${message}`).toContain('LSX-0007');
    expect(`${title} ${message}`).not.toContain('PI-2026-007');
  });

  it('BOOKING_SHORT: có piCode dạng PI- thì phải tra số LSX (type nằm trong danh sách đổi mã)', async () => {
    await service.emit('BOOKING_SHORT', {
      entityId: '7',
      params: {
        piCode: 'PI-2026-007',
        bookingId: '1',
        bookingNo: 'BK-1',
        customerName: 'Khách A',
        dueKind: 'lấy cont',
        dueDate: '10/12/2026',
        daysLeft: 3,
        shortLines: 1,
        shortQty: 2,
        lines: 'F1 (PO 1) thiếu 2 bộ',
        warehouseCode: 'tp',
      },
    });
    expect(prisma.productionInvoice.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { code: 'PI-2026-007' } }),
    );
    expect(loadLenhDisplayCodes).toHaveBeenCalled();
  });
});
