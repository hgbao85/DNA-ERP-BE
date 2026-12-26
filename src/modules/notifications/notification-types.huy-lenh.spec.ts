import { NOTIFICATION_TYPES } from './notification-types';

/** 26/12/2026: chữ của tin theo đúng người làm / đúng nút làm bù. */
describe('notification-types - huỷ lệnh & người gửi', () => {
  const message = (type: 'PI_SENT_TO_BOSS' | 'NON_STEEL_PURCHASE_FAILED', params: object) =>
    (NOTIFICATION_TYPES[type].message as (p: object) => string)({
      piCode: 'PI-7',
      count: 1,
      ...params,
    });

  it('T3-21: KHSX gửi thẳng thì ghi KHSX, QLSX gửi thì ghi QLSX', () => {
    expect(message('PI_SENT_TO_BOSS', { sentByPlanner: true })).toBe('KHSX đã gửi - vào xử lý.');
    expect(message('PI_SENT_TO_BOSS', {})).toBe('QLSX đã gửi - vào xử lý.');
  });

  it('H4: lệnh đã huỷ chưa đóng xong dòng mua -> chỉ đúng nút "Đóng nốt dòng mua"', () => {
    const text = message('NON_STEEL_PURCHASE_FAILED', { cancelledInvoice: true });
    expect(text).toContain('Đóng nốt dòng mua');
    expect(text).not.toContain('Tạo lại');
  });
});
