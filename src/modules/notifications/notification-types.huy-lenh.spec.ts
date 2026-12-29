import { NOTIFICATION_TYPES } from './notification-types';

/** 26/12/2026: chữ của tin theo đúng người làm / đúng nút làm bù. */
describe('notification-types - huỷ lệnh & người gửi', () => {
  const message = (
    type: 'PI_SENT_TO_BOSS' | 'NON_STEEL_PURCHASE_FAILED' | 'PRESOLVED_CUTTING_APPROVE_FAILED',
    params: object,
  ) =>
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

  it('ERP tính lại không thay được bảng đang dùng -> nêu lý do, không nói "chưa xuất sắt được"', () => {
    const text = message('PRESOLVED_CUTTING_APPROVE_FAILED', { oldPlanKeptReason: 'vượt ngưỡng' });
    expect(text).toContain('chưa dùng được: vượt ngưỡng. Lệnh vẫn dùng bảng cắt cũ');
    expect(text).not.toContain('chưa xuất sắt được');
    expect(message('PRESOLVED_CUTTING_APPROVE_FAILED', {})).toContain('chưa xuất sắt được');
    // Bảng nhập từ tool: không nói ERP / máy đã tính.
    const kept = { oldPlanKeptReason: 'đoạn dư vừa bị lấy', importedPlan: true };
    const reimported = message('PRESOLVED_CUTTING_APPROVE_FAILED', kept);
    expect(reimported).toContain('vừa nhập lại chưa dùng được: đoạn dư vừa bị lấy');
    expect(reimported).toContain('vẫn dùng bảng cắt cũ');
    const first = message('PRESOLVED_CUTTING_APPROVE_FAILED', { importedPlan: true });
    expect(first).toContain('Đã có bảng cắt nhập từ tool nhưng duyệt bị lỗi');
    expect(reimported + first).not.toMatch(/ERP tính|Máy tính/);
  });
});
