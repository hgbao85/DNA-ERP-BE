import { DATA_HEALTH_CHECKS } from './data-health.checks';
import {
  DATA_HEALTH_AREAS,
  DataHealthAreaCode,
  DataHealthAreaView,
  computeDataHealthAreas,
} from './data-health.areas';

type Severity = 'HIGH' | 'MEDIUM' | 'LOW';
type Input = Parameters<typeof computeDataHealthAreas>[0][number];

/** Bảng mục 2 của thiết kế - nguồn sự thật cho AC1 (mỗi phép kiểm thuộc đúng 1 bước). Thứ tự theo A3 (22/12): Cắt sắt trước Sếp duyệt. */
const EXPECTED_AREAS: ReadonlyArray<{
  code: DataHealthAreaCode;
  label: string;
  kind: 'FLOW' | 'BRANCH' | 'SUPPORT';
  checks: string[];
}> = [
  {
    code: 'DINH_MUC',
    label: 'Định mức SKU',
    kind: 'FLOW',
    checks: [
      'YIELD_RECIPE_MISSING',
      'YIELD_RECIPE_NOT_SHARED_POOL',
      'PAT_TWO_KINDS',
      'SHARED_POOL_PIECE_NO_CONSUME_STAGE',
    ],
  },
  {
    code: 'DON_LENH',
    label: 'Đơn hàng và lệnh',
    kind: 'FLOW',
    checks: [
      'PI_STATUS_MISMATCH',
      'MILESTONE_ORDER',
      'APPROVED_SKU_NO_ORDER',
      'ACTIVE_SKU_NO_WORKSHOP_OR_FG_WAREHOUSE',
    ],
  },
  {
    code: 'CAT_SAT',
    label: 'Cắt sắt',
    kind: 'FLOW',
    checks: ['ACTIVE_SKU_NO_APPROVED_CUT', 'CUTTING_CALCULATING_STUCK'],
  },
  {
    code: 'SEP_DUYET',
    label: 'Sếp duyệt',
    kind: 'FLOW',
    checks: ['STALE_WAITING_BOSS', 'LEGACY_WAITING_QLSX'],
  },
  {
    code: 'MUA_HANG',
    label: 'Mua hàng',
    kind: 'FLOW',
    checks: [
      'MATERIAL_WITHOUT_BUYER',
      'PI_WITHOUT_PURCHASE',
      'FINISHED_PI_OPEN_PURCHASE',
      'CANCELLED_PI_UNBOUGHT_PURCHASE',
      'PURCHASE_LINE_MATERIAL_UNUSED',
      'MATERIAL_TWO_PURCHASE_SOURCES',
    ],
  },
  {
    code: 'TON_KHO',
    label: 'Tồn kho, giữ chỗ',
    kind: 'FLOW',
    checks: [
      'STOCK_LEDGER_MISMATCH',
      'NEGATIVE_STOCK',
      'RESERVED_OVER_STOCK',
      'FINISHED_PI_HOLDING',
      'RESERVATION_OVERCONSUMED',
    ],
  },
  {
    code: 'PHIEU_KHO',
    label: 'Phiếu xuất, chuyển kho',
    kind: 'FLOW',
    checks: ['STALE_DRAFT_SLIP', 'STALE_PENDING_TRANSFER', 'DRAFT_SLIP_DEAD_TARGET'],
  },
  {
    code: 'PHOI_HAN_SON',
    label: 'Phôi – Hàn – Sơn',
    kind: 'FLOW',
    checks: ['SHARED_POOL_NEGATIVE_STOCK', 'floor-reports-without-worker'],
  },
  {
    code: 'KCS',
    label: 'KCS',
    kind: 'FLOW',
    checks: ['STALE_AWAITING_QC', 'QC_REVIEW_ANOMALY'],
  },
  { code: 'DONG_GOI_GIAO', label: 'Đan, đóng gói, giao', kind: 'FLOW', checks: [] },
  { code: 'GO_SOFA', label: 'Gỗ / sofa', kind: 'BRANCH', checks: [] },
  { code: 'PHU_TAI', label: 'Phú Tài', kind: 'BRANCH', checks: [] },
  {
    code: 'NGUOI_MAY',
    label: 'Người và máy',
    kind: 'SUPPORT',
    checks: [
      'workers-without-workshop',
      'workstations-without-workshop',
      'fg-workers-without-warehouse',
    ],
  },
  { code: 'VIEC_NEN', label: 'Việc chạy nền', kind: 'SUPPORT', checks: ['JOB_FAILURE_UNRESOLVED'] },
];

describe('DATA_HEALTH_AREAS (AC1)', () => {
  it('đủ 14 bước đúng thứ tự, nhãn và loại theo thiết kế', () => {
    expect(DATA_HEALTH_AREAS.map((a) => [a.code, a.label, a.kind])).toEqual(
      EXPECTED_AREAS.map((a) => [a.code, a.label, a.kind]),
    );
    expect(DATA_HEALTH_AREAS).toHaveLength(14);
  });

  it('mọi phép kiểm có area thuộc 14 mã và KHỚP bảng gán; mỗi phép kiểm thuộc đúng 1 bước', () => {
    const expected = new Map<string, DataHealthAreaCode>();
    for (const a of EXPECTED_AREAS) for (const c of a.checks) expected.set(c, a.code);
    expect(expected.size).toBe(34);

    const codes = new Set<string>(DATA_HEALTH_AREAS.map((a) => a.code));
    const actual = new Map<string, string>(DATA_HEALTH_CHECKS.map((c) => [c.code, c.area]));
    // Không thừa, không thiếu phép kiểm so với bảng.
    expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort());
    for (const [code, area] of actual) {
      expect(codes.has(area)).toBe(true);
      expect({ code, area }).toEqual({ code, area: expected.get(code) });
    }
  });
});

describe('computeDataHealthAreas (AC2-AC8, luật màu mục 3)', () => {
  const make = (
    area: DataHealthAreaCode,
    severity: Severity,
    lastCount: number | null,
    findings: boolean[] = [],
  ): Input => ({ area, severity, lastCount, findings: findings.map((isNew) => ({ isNew })) });
  /** n dòng mở, không dòng nào mới. */
  const rows = (n: number, isNew = false): boolean[] => Array.from({ length: n }, () => isNew);
  const pick = (views: DataHealthAreaView[], code: DataHealthAreaCode): DataHealthAreaView => {
    const v = views.find((x) => x.code === code);
    if (!v) throw new Error(`thiếu bước ${code}`);
    return v;
  };

  it('luôn trả đủ 14 bước đúng thứ tự, kể cả khi không có phép kiểm nào', () => {
    const views = computeDataHealthAreas([], false);
    expect(views.map((v) => v.code)).toEqual(DATA_HEALTH_AREAS.map((a) => a.code));
    expect(views.map((v) => [v.label, v.kind])).toEqual(
      DATA_HEALTH_AREAS.map((a) => [a.label, a.kind]),
    );
  });

  it('AC2: có dòng mở ở phép kiểm HIGH -> RED', () => {
    const v = pick(computeDataHealthAreas([make('KCS', 'HIGH', 2, rows(2))], false), 'KCS');
    expect(v).toMatchObject({ status: 'RED', reason: null, openCount: 2, checkCount: 1 });
  });

  it('AC2: phép kiểm HIGH đang lỗi (-1) nhưng còn dòng mở cũ -> vẫn RED', () => {
    const v = pick(computeDataHealthAreas([make('KCS', 'HIGH', -1, rows(1))], false), 'KCS');
    expect(v).toMatchObject({ status: 'RED', failedCount: 1, openCount: 1 });
  });

  it('AC2: số liệu cũ mà có dòng HIGH -> vẫn RED, không bị xám', () => {
    const v = pick(computeDataHealthAreas([make('KCS', 'HIGH', 1, rows(1))], true), 'KCS');
    expect(v).toMatchObject({ status: 'RED', reason: null });
  });

  it('AC2: HIGH + phép kiểm khác lỗi / chưa chạy -> RED thắng vàng và xám', () => {
    const v = pick(
      computeDataHealthAreas(
        [
          make('TON_KHO', 'HIGH', 1, rows(1)),
          make('TON_KHO', 'LOW', -1),
          make('TON_KHO', 'LOW', null),
        ],
        true,
      ),
      'TON_KHO',
    );
    expect(v.status).toBe('RED');
  });

  it('phép kiểm HIGH nhưng 0 dòng mở -> không đỏ (GREEN khi đã chạy, còn mới)', () => {
    const v = pick(computeDataHealthAreas([make('KCS', 'HIGH', 0)], false), 'KCS');
    expect(v).toMatchObject({ status: 'GREEN', reason: null, openCount: 0 });
  });

  it('AC3: chỉ có dòng mở MEDIUM / LOW -> YELLOW, kể cả số liệu cũ', () => {
    const fresh = computeDataHealthAreas(
      [make('MUA_HANG', 'MEDIUM', 1, rows(1)), make('MUA_HANG', 'LOW', 2, rows(2))],
      false,
    );
    expect(pick(fresh, 'MUA_HANG')).toMatchObject({ status: 'YELLOW', reason: null, openCount: 3 });
    const stale = computeDataHealthAreas([make('MUA_HANG', 'LOW', 1, rows(1))], true);
    expect(pick(stale, 'MUA_HANG').status).toBe('YELLOW');
  });

  it('AC3: phép kiểm lỗi (-1) mà 0 dòng mở -> YELLOW, failedCount đúng, kể cả số liệu cũ', () => {
    const inputs = [make('VIEC_NEN', 'MEDIUM', -1)];
    expect(pick(computeDataHealthAreas(inputs, false), 'VIEC_NEN')).toMatchObject({
      status: 'YELLOW',
      reason: null,
      openCount: 0,
      failedCount: 1,
    });
    expect(pick(computeDataHealthAreas(inputs, true), 'VIEC_NEN').status).toBe('YELLOW');
  });

  it('AC3: vàng thắng xám - có dòng MEDIUM mà phép kiểm khác chưa chạy -> YELLOW', () => {
    const v = pick(
      computeDataHealthAreas(
        [make('PHIEU_KHO', 'MEDIUM', 1, rows(1)), make('PHIEU_KHO', 'LOW', null)],
        false,
      ),
      'PHIEU_KHO',
    );
    expect(v).toMatchObject({ status: 'YELLOW', reason: null, notRunCount: 1 });
  });

  it('AC4: bước không có phép kiểm -> GRAY / NO_CHECK, checkCount 0 (kể cả khi lần kiểm cũ)', () => {
    for (const stale of [false, true]) {
      const v = pick(computeDataHealthAreas([make('KCS', 'LOW', 0)], stale), 'GO_SOFA');
      expect(v).toMatchObject({
        status: 'GRAY',
        reason: 'NO_CHECK',
        checkCount: 0,
        openCount: 0,
        newCount: 0,
        failedCount: 0,
        notRunCount: 0,
      });
    }
  });

  it('AC5: 0 dòng mở, không lỗi, có phép kiểm chưa chạy (null) -> GRAY / NOT_RUN, notRunCount đúng', () => {
    const v = pick(
      computeDataHealthAreas(
        [
          make('NGUOI_MAY', 'LOW', null),
          make('NGUOI_MAY', 'LOW', null),
          make('NGUOI_MAY', 'LOW', 0),
        ],
        false,
      ),
      'NGUOI_MAY',
    );
    expect(v).toMatchObject({ status: 'GRAY', reason: 'NOT_RUN', notRunCount: 2, checkCount: 3 });
  });

  it('AC6: 0 dòng mở, đã chạy đủ, lần kiểm cũ -> GRAY / STALE; còn mới -> GREEN', () => {
    const inputs = [make('CAT_SAT', 'MEDIUM', 0), make('CAT_SAT', 'HIGH', 0)];
    expect(pick(computeDataHealthAreas(inputs, true), 'CAT_SAT')).toMatchObject({
      status: 'GRAY',
      reason: 'STALE',
    });
    expect(pick(computeDataHealthAreas(inputs, false), 'CAT_SAT')).toMatchObject({
      status: 'GREEN',
      reason: null,
    });
  });

  it('thứ tự reason khi trùng: NO_CHECK > NOT_RUN > STALE', () => {
    // NOT_RUN + stale -> NOT_RUN
    expect(
      pick(computeDataHealthAreas([make('DINH_MUC', 'LOW', null)], true), 'DINH_MUC').reason,
    ).toBe('NOT_RUN');
    // NO_CHECK + stale -> NO_CHECK
    expect(pick(computeDataHealthAreas([], true), 'PHU_TAI').reason).toBe('NO_CHECK');
  });

  it('AC7: dòng isNew không đổi màu so với dòng cũ cùng mức; newCount đếm đúng', () => {
    const old = pick(computeDataHealthAreas([make('KCS', 'HIGH', 2, rows(2))], false), 'KCS');
    const fresh = pick(
      computeDataHealthAreas([make('KCS', 'HIGH', 2, rows(2, true))], false),
      'KCS',
    );
    expect(fresh.status).toBe(old.status);
    expect(old.newCount).toBe(0);
    expect(fresh.newCount).toBe(2);

    const yellow = pick(
      computeDataHealthAreas([make('MUA_HANG', 'LOW', 3, [true, false, true])], false),
      'MUA_HANG',
    );
    expect(yellow).toMatchObject({ status: 'YELLOW', newCount: 2, openCount: 3 });
  });

  it('AC8: openCount đếm theo số dòng đang hiện, KHÔNG theo lastCount (chạm trần thì dòng mở có thể > lastCount)', () => {
    const v = pick(
      computeDataHealthAreas(
        [make('TON_KHO', 'MEDIUM', 500, rows(700)), make('TON_KHO', 'LOW', 9, rows(1))],
        false,
      ),
      'TON_KHO',
    );
    expect(v.openCount).toBe(701);
    // lastCount = -1 không làm openCount âm.
    const failed = pick(
      computeDataHealthAreas([make('TON_KHO', 'LOW', -1, rows(2))], false),
      'TON_KHO',
    );
    expect(failed.openCount).toBe(2);
  });

  it('AC8: tổng theo bước khớp tổng đầu vào; checkCount mỗi bước = số phép kiểm của bước', () => {
    const inputs = [
      make('KCS', 'HIGH', 2, [true, false]),
      make('KCS', 'LOW', 0),
      make('MUA_HANG', 'MEDIUM', 1, [true]),
      make('NGUOI_MAY', 'LOW', null),
      make('VIEC_NEN', 'MEDIUM', -1),
    ];
    const views = computeDataHealthAreas(inputs, false);
    expect(views.reduce((s, v) => s + v.openCount, 0)).toBe(3);
    expect(views.reduce((s, v) => s + v.newCount, 0)).toBe(2);
    expect(views.reduce((s, v) => s + v.checkCount, 0)).toBe(inputs.length);
    expect(pick(views, 'KCS').checkCount).toBe(2);
    expect(views.filter((v) => v.status === 'RED').map((v) => v.code)).toEqual(['KCS']);
  });
});
