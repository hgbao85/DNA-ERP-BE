import { NOTIFICATION_TYPES } from './notification-types';

// Phú Tài (14/12/2026): cùng thông báo "cần chuyển hàng của lệnh" với đổi xưởng, câu tiêu đề riêng cho lệnh xưởng gia công ngoài.
describe('WORKSHOP_MOVE_NEEDED - lệnh xưởng gia công ngoài', () => {
  const def = NOTIFICATION_TYPES.WORKSHOP_MOVE_NEEDED;
  const base = {
    lenhCode: 'PT-1317',
    fromWarehouseName: 'Kho Phôi Phú An',
    toWarehouseName: 'Kho Phôi Phú Tài',
    count: 3,
    steelCount: 3,
    otherCount: 0,
    steelWaiting: false,
  };

  it('outsourced -> tiêu đề "làm ở xưởng gia công ngoài", không nói đổi xưởng', () => {
    const title = def.title({ ...base, outsourced: true });
    expect(title).toBe(
      'Lệnh PT-1317 làm ở xưởng gia công ngoài: chuyển 3 dòng hàng đang giữ sang Kho Phôi Phú Tài',
    );
    expect(title).not.toContain('đổi xưởng');
    expect(def.message({ ...base, outsourced: true })).toBe(
      'Từ Kho Phôi Phú An. Sắt (3 dòng): lập phiếu chuyển được ngay. Lập phiếu ở "Xuất theo đơn hàng".',
    );
  });

  it('không có cờ (đổi xưởng, thông báo cũ) -> giữ câu cũ', () => {
    expect(def.title(base)).toBe(
      'Lệnh PT-1317 đổi xưởng: chuyển 3 dòng hàng đang giữ sang Kho Phôi Phú Tài',
    );
  });

  it('người nhận = thủ kho kho đang giữ hàng (không gửi người mua)', () => {
    expect(def.recipients({ ...base, outsourced: true, warehouseCodes: ['phoi-son-han'] })).toEqual(
      expect.objectContaining({ warehouseIds: ['phoi-son-han'] }),
    );
  });
});
