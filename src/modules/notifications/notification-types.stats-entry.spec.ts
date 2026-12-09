import { BUSINESS_ROLES } from '../../common/constants/roles.constant';
import { NOTIFICATION_TYPES } from './notification-types';

/** Gói 2 (08/12/2026): tin QC_FAILED ở xưởng bật "thống kê nhập" - câu "thống kê nhập bù" + người nhận thêm thống kê của tổ. */
describe('QC_FAILED - xưởng bật thống kê nhập (gói 2)', () => {
  const def = NOTIFICATION_TYPES.QC_FAILED;
  const base = { piCode: 'PI-1', failedQty: 2, senderRole: BUSINESS_ROLES.PHOI_STAFF };

  it('xưởng tắt (không có statsEntry): câu cũ "quét mã QR báo bù", người nhận như cũ', () => {
    expect(def.message(base)).toContain('quét mã QR báo bù');
    expect(def.message({ ...base, stageLabel: 'Hàn', itemLabel: 'khung' })).toContain(
      'quét mã QR báo bù',
    );
    expect(def.recipients(base)).toEqual({
      roles: [BUSINESS_ROLES.PHOI_STAFF, BUSINESS_ROLES.PRODUCTION_MANAGER],
    });
  });

  it('xưởng bật, tin cũ không stageLabel: "Tổ làm bù … rồi thống kê nhập bù", không còn "quét mã"', () => {
    const msg = def.message({ ...base, statsEntry: true });
    expect(msg).toContain('Tổ làm bù 2 rồi thống kê nhập bù');
    expect(msg).not.toMatch(/quét mã/);
  });

  it('xưởng bật, tin mới có stageLabel (Hàn / Sơn / pat): câu thống kê nhập bù, giữ nguyên nhân', () => {
    const msg = def.message({
      ...base,
      senderRole: BUSINESS_ROLES.HAN_STAFF,
      stageLabel: 'Hàn',
      itemLabel: 'mảnh A',
      detail: 'Cong vênh',
      statsEntry: true,
    });
    expect(msg).toBe('Cong vênh. Tổ làm bù 2 rồi thống kê nhập bù; KCS tự chấm đợt mới.');
  });

  it('xưởng bật: vật tư TP vẫn báo bù ở Lệnh sản xuất', () => {
    const msg = def.message({
      ...base,
      stageLabel: 'Phôi',
      itemLabel: 'Vật tư chân',
      statsEntry: true,
    });
    expect(msg).toContain('Báo bù ở Lệnh sản xuất.');
  });

  it('có todo (Cắt / công đoạn phụ) thì todo thắng - qc-reviews đã chọn câu thống kê nhập sẵn', () => {
    const todo = 'Tổ cắt lại 2 đoạn 500mm rồi thống kê nhập cắt bù; KCS tự chấm đợt mới.';
    expect(def.message({ ...base, statsEntry: true, todo })).toBe(todo);
  });

  it('người nhận: thêm đích danh tài khoản thống kê của tổ (statsUserIds), vẫn giữ vai tổ + QLSX', () => {
    expect(def.recipients({ ...base, statsEntry: true, statsUserIds: ['tk1', 'tk2'] })).toEqual({
      roles: [BUSINESS_ROLES.PHOI_STAFF, BUSINESS_ROLES.PRODUCTION_MANAGER],
      userIds: ['tk1', 'tk2'],
    });
  });

  it('statsUserIds rỗng thì không thêm khoá userIds', () => {
    expect(def.recipients({ ...base, statsEntry: true, statsUserIds: [] })).toEqual({
      roles: [BUSINESS_ROLES.PHOI_STAFF, BUSINESS_ROLES.PRODUCTION_MANAGER],
    });
  });
});
