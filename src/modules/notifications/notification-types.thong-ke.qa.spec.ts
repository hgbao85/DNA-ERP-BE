import { BUSINESS_ROLES } from '../../common/constants/roles.constant';
import { NOTIFICATION_TYPES, QcResultNotificationParams } from './notification-types';

/**
 * UB10a (QA, gói 2, 08/12/2026) - định nghĩa tin QC_FAILED ở xưởng bật "thống kê nhập thay" (AC31, K12, R7).
 * Test thuần, không DB. Tên 2 tham số mới (cờ xưởng bật, danh sách tài khoản thống kê) không có trong hợp đồng mục 4:
 * gom ở FLAG / USERS, đổi 1 chỗ nếu Dev đặt tên khác. Nghĩa: "xưởng bật" + "người nhận thêm".
 */
const FLAG = 'statsEntry';
const USERS = 'statsUserIds';

const base: QcResultNotificationParams = {
  piCode: 'PI-900',
  failedQty: 2,
  senderRole: BUSINESS_ROLES.HAN_STAFF,
  stageLabel: 'Hàn',
  itemLabel: 'khung',
  detail: 'Hàn lệch 2 mối',
};

const withStats = (
  p: Partial<QcResultNotificationParams> = {},
  users: string[] = ['tk-gop'],
): QcResultNotificationParams => {
  // Gán qua biến (không phải object literal trực tiếp) để biên dịch được cả trên nền chưa có 2 trường mới.
  const merged = { ...base, ...p, [FLAG]: true, [USERS]: users };
  return merged;
};

const def = NOTIFICATION_TYPES.QC_FAILED;

describe('UB10a QC_FAILED - câu việc cần làm theo công tắc thống kê nhập (AC31)', () => {
  it('AC31: Hàn / Sơn / pat (không truyền todo) ở xưởng bật: "thống kê nhập bù", không còn "quét mã"', () => {
    const msg = def.message(withStats());
    expect(msg).toMatch(/thống kê nhập/u);
    expect(msg).not.toMatch(/quét mã|QR/iu);
    expect(msg).toContain('KCS tự chấm đợt mới');
  });

  it('AC31: tin cũ (không có stageLabel) ở xưởng bật cũng đổi câu', () => {
    const msg = def.message(
      withStats({ stageLabel: undefined, itemLabel: undefined, detail: undefined }),
    );
    expect(msg).toMatch(/thống kê nhập/u);
    expect(msg).not.toMatch(/quét mã|QR/iu);
  });

  it('AC31: nguyên nhân (detail) vẫn đứng đầu câu, không mất', () => {
    expect(def.message(withStats())).toContain('Hàn lệch 2 mối');
  });

  it('R7 / hồi quy: xưởng tắt giữ y câu cũ "Công nhân làm bù N rồi quét mã QR báo bù"', () => {
    expect(def.message(base)).toBe(
      'Hàn lệch 2 mối. Công nhân làm bù 2 rồi quét mã QR báo bù; KCS tự chấm đợt mới.',
    );
    expect(
      def.message({ ...base, stageLabel: undefined, itemLabel: undefined, detail: undefined }),
    ).toContain('quét mã QR báo bù');
  });

  it('hồi quy: vật tư TP (không quét mã) vẫn "Báo bù ở Lệnh sản xuất." ở cả hai chế độ', () => {
    const vt = { itemLabel: 'Vật tư TP chân bàn' };
    expect(def.message({ ...base, ...vt })).toContain('Báo bù ở Lệnh sản xuất.');
    expect(def.message(withStats(vt))).toContain('Báo bù ở Lệnh sản xuất.');
  });

  it('todo do nơi gọi truyền (Cắt / công đoạn phụ) vẫn thắng câu mặc định', () => {
    const todo = 'Tổ cắt lại 3 đoạn 441mm rồi thống kê nhập cắt bù; KCS tự chấm đợt mới.';
    expect(def.message(withStats({ todo }))).toContain(todo);
    expect(def.message({ ...base, todo })).toContain(todo);
  });
});

describe('UB10a QC_FAILED - người nhận (K12, AC31)', () => {
  it('AC31: xưởng bật -> thêm đích danh các tài khoản thống kê của tổ; vẫn giữ tổ gửi + QLSX', () => {
    const rec = def.recipients(withStats({}, ['tk-gop', 'tk-gop-2']));
    expect(rec.userIds).toEqual(['tk-gop', 'tk-gop-2']);
    expect(rec.roles).toEqual([BUSINESS_ROLES.HAN_STAFF, BUSINESS_ROLES.PRODUCTION_MANAGER]);
  });

  it('R7 / hồi quy: xưởng tắt -> chỉ tổ gửi + QLSX, không chỉ định đích danh ai', () => {
    const rec = def.recipients(base);
    expect(rec.roles).toEqual([BUSINESS_ROLES.HAN_STAFF, BUSINESS_ROLES.PRODUCTION_MANAGER]);
    expect(rec.userIds ?? []).toEqual([]);
    expect(rec.allActiveUsers).toBeUndefined();
  });

  it('xưởng bật nhưng chưa có tài khoản thống kê nào -> không mở rộng ra mọi người (userIds rỗng / không có)', () => {
    const rec = def.recipients(withStats({}, []));
    expect(rec.userIds ?? []).toEqual([]);
    expect(rec.allActiveUsers).toBeUndefined();
    expect(rec.roles).toContain(BUSINESS_ROLES.PRODUCTION_MANAGER);
  });
});
