import type { DataHealthSeverity } from './data-health.checks';

/**
 * Sơ đồ bước của luồng ERP cho màn "Kiểm tra dữ liệu" (22/12/2026). BE là nguồn - FE không giữ bảng gán.
 * Thứ tự trong mảng = thứ tự hiện. FLOW = luồng chính, BRANCH = nhánh, SUPPORT = dùng chung.
 * Chỉ import KIỂU từ data-health.checks (checks import file này) nên không vòng lúc chạy.
 */
export const DATA_HEALTH_AREAS = [
  { code: 'DINH_MUC', label: 'Định mức SKU', kind: 'FLOW' },
  { code: 'DON_LENH', label: 'Đơn hàng và lệnh', kind: 'FLOW' },
  // 22/12/2026 (mẫu A3): Cắt sắt đứng trước Sếp duyệt - QLSX tính phương án rồi mới Gửi Sếp.
  { code: 'CAT_SAT', label: 'Cắt sắt', kind: 'FLOW' },
  { code: 'SEP_DUYET', label: 'Sếp duyệt', kind: 'FLOW' },
  { code: 'MUA_HANG', label: 'Mua hàng', kind: 'FLOW' },
  { code: 'TON_KHO', label: 'Tồn kho, giữ chỗ', kind: 'FLOW' },
  { code: 'PHIEU_KHO', label: 'Phiếu xuất, chuyển kho', kind: 'FLOW' },
  { code: 'PHOI_HAN_SON', label: 'Phôi – Hàn – Sơn', kind: 'FLOW' },
  { code: 'KCS', label: 'KCS', kind: 'FLOW' },
  { code: 'DONG_GOI_GIAO', label: 'Đan, đóng gói, giao', kind: 'FLOW' },
  { code: 'GO_SOFA', label: 'Gỗ / sofa', kind: 'BRANCH' },
  { code: 'PHU_TAI', label: 'Phú Tài', kind: 'BRANCH' },
  { code: 'NGUOI_MAY', label: 'Người và máy', kind: 'SUPPORT' },
  { code: 'VIEC_NEN', label: 'Việc chạy nền', kind: 'SUPPORT' },
] as const;

export type DataHealthAreaCode = (typeof DATA_HEALTH_AREAS)[number]['code'];
export type DataHealthAreaKind = 'FLOW' | 'BRANCH' | 'SUPPORT';
export type DataHealthAreaStatus = 'RED' | 'YELLOW' | 'GREEN' | 'GRAY';
export type DataHealthAreaReason = 'NO_CHECK' | 'NOT_RUN' | 'STALE';

export interface DataHealthAreaView {
  code: DataHealthAreaCode;
  label: string;
  kind: DataHealthAreaKind;
  status: DataHealthAreaStatus;
  /** Chỉ khác null khi GRAY. */
  reason: DataHealthAreaReason | null;
  checkCount: number;
  openCount: number;
  newCount: number;
  failedCount: number;
  notRunCount: number;
  /** Xu hướng 7 ngày (cũ -> mới) số dòng đang mở; [] khi bước không có phép kiểm (22/12/2026). */
  trend: (number | null)[];
  /** Có ít nhất 1 phép kiểm của bước lần gần nhất chạm trần ROW_LIMIT - số dòng thật còn nhiều hơn (22/12/2026). */
  hasMore: boolean;
}

/** Đầu vào tối thiểu của mỗi phép kiểm (view đã dựng trong getReport). */
export interface DataHealthAreaInput {
  area: DataHealthAreaCode;
  severity: DataHealthSeverity;
  lastCount: number | null;
  findings: { isNew: boolean }[];
  /** Lần chạy gần nhất chạm trần ROW_LIMIT (không khai = false). */
  truncated?: boolean;
}

/**
 * Tính màu từng bước. Dòng ĐẦU TIÊN khớp: RED (dòng mở ở phép kiểm HIGH) > YELLOW (dòng mở khác, hoặc phép kiểm lỗi -1) >
 * GRAY (NO_CHECK > NOT_RUN > STALE) > GREEN. Dòng mới không đổi màu. `openCount` đếm theo dòng đang hiện, không theo lastCount.
 */
export function computeDataHealthAreas(
  checks: DataHealthAreaInput[],
  stale: boolean,
  trends: Record<string, (number | null)[]> = {},
): DataHealthAreaView[] {
  return DATA_HEALTH_AREAS.map((area) => {
    const mine = checks.filter((c) => c.area === area.code);
    const openCount = mine.reduce((s, c) => s + c.findings.length, 0);
    const newCount = mine.reduce((s, c) => s + c.findings.filter((f) => f.isNew).length, 0);
    const failedCount = mine.filter((c) => c.lastCount === -1).length;
    const notRunCount = mine.filter((c) => c.lastCount === null).length;
    const hasHigh = mine.some((c) => c.severity === 'HIGH' && c.findings.length > 0);

    let status: DataHealthAreaStatus;
    let reason: DataHealthAreaReason | null = null;
    if (hasHigh) status = 'RED';
    else if (openCount > 0 || failedCount > 0) status = 'YELLOW';
    else if (mine.length === 0) {
      status = 'GRAY';
      reason = 'NO_CHECK';
    } else if (notRunCount > 0) {
      status = 'GRAY';
      reason = 'NOT_RUN';
    } else if (stale) {
      status = 'GRAY';
      reason = 'STALE';
    } else status = 'GREEN';

    return {
      code: area.code,
      label: area.label,
      kind: area.kind,
      status,
      reason,
      checkCount: mine.length,
      openCount,
      newCount,
      failedCount,
      notRunCount,
      trend: mine.length === 0 ? [] : (trends[area.code] ?? []),
      hasMore: mine.some((c) => c.truncated === true),
    };
  });
}
