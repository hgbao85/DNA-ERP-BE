import { NOTIFICATION_TYPES } from './notification-types';

/**
 * QA 09/12/2026 - bỏ quét QR của công nhân. AC55: tin "sắt đã xuất" khi CHƯA nhận không còn bảo công nhân quét
 * mã QR "Khu nhận sắt", mà nói thống kê xác nhận nhận ở Nhập sản lượng › Nhận sắt.
 */
interface RenderDef {
  title: (p: never) => string;
  message: (p: never) => string;
}
const def = (NOTIFICATION_TYPES as unknown as Record<string, RenderDef>).STEEL_ISSUE_TO_PHOI;
const title = (p: Record<string, unknown>) => def.title(p as never);
const message = (p: Record<string, unknown>) => def.message(p as never);
const base = { piCode: 'PI-1', materialCode: 'SAT-001', barCount: 4 };

describe('STEEL_ISSUE_TO_PHOI - bỏ quét QR (AC55)', () => {
  it('AC55: chưa nhận -> đúng câu "thống kê xác nhận nhận ở mục Nhập sản lượng › Nhận sắt"', () => {
    expect(title(base)).toBe(
      'PI-1: sắt đã xuất - thống kê xác nhận nhận ở mục Nhập sản lượng › Nhận sắt',
    );
  });

  it('AC55: chưa nhận -> tiêu đề và nội dung không còn "mã QR" / "Khu nhận sắt" / "quét"', () => {
    const t = title({ ...base, received: false });
    const m = message({
      ...base,
      lines: [{ materialName: 'Sắt hộp 6zem', materialCode: 'SAT-001', qty: 2, unitLabel: 'cây' }],
    });
    for (const s of [t, m]) {
      expect(s).not.toContain('mã QR');
      expect(s).not.toContain('Khu nhận sắt');
      expect(s.toLowerCase()).not.toContain('quét');
    }
  });

  it('AC55: đã nhận luôn (phiếu có chữ ký) -> vẫn "cắt được ngay", không nhắc nhận ở đâu', () => {
    const t = title({ ...base, received: true });
    expect(t).toBe('PI-1: sắt đã xuống xưởng - cắt được ngay');
    expect(t).not.toContain('Nhận sắt');
  });
});
