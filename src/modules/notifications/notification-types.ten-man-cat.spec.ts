import { NOTIFICATION_TYPES } from './notification-types';

/** 29/12/2026: có xưởng ERP tự tính, có xưởng nhập từ tool - tên màn giữ nguyên, chỉ việc phải làm tiếp là khác. */
describe('tin báo cắt sắt khi xưởng nhập bảng cắt từ tool', () => {
  const rejected = { piCode: 'MY-1', count: 1, reason: 'sai số' };
  const draft = { label: 'SKU-1', proposalId: '9', requestedById: 'u1' };

  it.each(['PI_REJECTED_BY_QLSX', 'PI_REJECTED_BY_BOSS'] as const)(
    '%s: ERP tự tính thì SKU về màn cắt, nhập từ tool thì chờ nhập lại bảng cắt',
    (t) => {
      expect(NOTIFICATION_TYPES[t].message(rejected)).toContain('SKU đã quay về "Tối ưu cắt sắt"');
      const imported = NOTIFICATION_TYPES[t].message({ ...rejected, imported: true });
      expect(imported).toBe(
        'Lý do: sai số. Thống kê Phôi nhập lại bảng cắt ở "Nhập bảng cắt", rồi KHSX tạo lệnh lại.',
      );
    },
  );

  it('CUTTING_DRAFT_READY: bảng nhập cũng tạo lệnh ở màn "Tối ưu cắt sắt"', () => {
    const { title, message } = NOTIFICATION_TYPES.CUTTING_DRAFT_READY;
    expect(title({ ...draft, imported: true })).toBe('Bảng cắt chờ tạo lệnh: SKU-1');
    for (const params of [draft, { ...draft, imported: true }]) {
      expect(message(params)).toContain('vào "Tối ưu cắt sắt" tạo lệnh');
    }
  });
});
