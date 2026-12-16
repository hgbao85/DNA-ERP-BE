import { NOTIFICATION_TYPES } from './notification-types';

// M13: tin "cần chuyển hàng" phải mang mã kho nguồn trong link để màn Xuất theo đơn hàng nhắc đổi kho.
describe('WORKSHOP_MOVE_NEEDED - link mang kho nguồn (M13)', () => {
  const def = NOTIFICATION_TYPES.WORKSHOP_MOVE_NEEDED;
  const linkOf = def.link as unknown as (p: unknown) => unknown;
  const base = {
    lenhCode: 'PT-1317',
    fromWarehouseName: 'Kho Phôi Phú An',
    toWarehouseName: 'Kho Phôi Phú Tài',
    count: 3,
    steelCount: 3,
    otherCount: 0,
    steelWaiting: false,
  };

  it('M13: có warehouseCodes -> link kèm params.kho = kho nguồn đầu tiên', () => {
    expect(linkOf({ ...base, warehouseCodes: ['phoi-son-han'] })).toEqual({
      module: 'inbound_warehouse',
      page: 'xuat-kho',
      params: { kho: 'phoi-son-han' },
    });
  });

  it('M13: tin cũ không có warehouseCodes -> link không có params', () => {
    expect(linkOf({ ...base, warehouseCodes: [] })).toEqual({
      module: 'inbound_warehouse',
      page: 'xuat-kho',
    });
  });
});
