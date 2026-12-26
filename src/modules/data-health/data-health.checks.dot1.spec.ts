import type { Prisma } from '../../generated/prisma/client';
import {
  DATA_HEALTH_CHECKS,
  ROW_LIMIT,
  type DataHealthCheck,
  type DataHealthSeverity,
} from './data-health.checks';

/** Đợt 1 (21/12) + vòng 3 (21/12): 13 phép kiểm việc treo / số liệu lệch / trạng thái lệch. */
const DOT1: Array<[string, DataHealthSeverity]> = [
  ['STALE_DRAFT_SLIP', 'MEDIUM'],
  ['STALE_PENDING_TRANSFER', 'MEDIUM'],
  ['STALE_AWAITING_QC', 'MEDIUM'],
  ['CUTTING_CALCULATING_STUCK', 'MEDIUM'],
  ['STALE_WAITING_BOSS', 'LOW'],
  ['LEGACY_WAITING_QLSX', 'LOW'],
  ['QC_REVIEW_ANOMALY', 'HIGH'],
  ['DRAFT_SLIP_DEAD_TARGET', 'MEDIUM'],
  ['CANCELLED_PI_UNBOUGHT_PURCHASE', 'MEDIUM'],
  ['PI_STATUS_MISMATCH', 'MEDIUM'],
  // Vòng 3 (AC-M-1): MEDIUM -> HIGH.
  ['ACTIVE_SKU_NO_APPROVED_CUT', 'HIGH'],
  ['ACTIVE_SKU_NO_WORKSHOP_OR_FG_WAREHOUSE', 'MEDIUM'],
  ['JOB_FAILURE_UNRESOLVED', 'HIGH'],
];

/**
 * Câu SQL của phép kiểm chạy bằng SQL. Biên dịch được cả với kiểu cũ (`sql` bắt buộc) lẫn kiểu mới (union `sql | load`).
 * Phép kiểm chạy bằng hàm thì ném lỗi.
 */
function sqlOf(c: DataHealthCheck): Prisma.Sql {
  const code = c.code;
  if ('sql' in c && c.sql) return c.sql;
  throw new Error(`${code} chạy bằng hàm, không có SQL`);
}
/** Phép kiểm có câu SQL (true) hay chạy bằng hàm (false). */
const hasSql = (c: DataHealthCheck): boolean => 'sql' in c && !!c.sql;
/** Hàm `load` của phép kiểm chạy bằng hàm (kiểu cũ không có `load` nên ép qua unknown). */
const loadOf = (c: DataHealthCheck) =>
  (c as unknown as { load?: (db: unknown, now: Date) => Promise<Record<string, unknown>[]> }).load;

describe('DATA_HEALTH_CHECKS - đợt 1 (21/12)', () => {
  const byCode = (code: string) => DATA_HEALTH_CHECKS.find((c) => c.code === code)!;
  const sqlByCode = (code: string) => sqlOf(byCode(code)).sql;
  const sqlChecks = DATA_HEALTH_CHECKS.filter(hasSql);

  it('có đủ 13 mã, mã không trùng nhau', () => {
    expect(DOT1).toHaveLength(13);
    for (const [code] of DOT1) expect(byCode(code)).toBeDefined();
    const codes = DATA_HEALTH_CHECKS.map((c) => c.code);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it.each(DOT1)(
    '%s: mức %s đúng contract (AC-M-1 cho ACTIVE_SKU_NO_APPROVED_CUT)',
    (code, severity) => {
      expect(byCode(code).severity).toBe(severity);
    },
  );

  it.each(DOT1.map(([code]) => code))(
    '%s: chỉ đọc, có entity_key, giới hạn dòng, đủ cột khai',
    (code) => {
      const check = byCode(code);
      expect(check.columns.length).toBeGreaterThan(0);
      if (!hasSql(check)) return; // chạy bằng hàm (STALE_AWAITING_QC vòng 3): kiểm ở data-health.kcs.spec
      const sql = sqlOf(check).sql;
      expect(sql).toContain('AS entity_key');
      expect(sql).toContain('LIMIT');
      expect(sql).not.toMatch(/FOR UPDATE/i);
      for (const col of check.columns) expect(sql).toContain(` ${col.key}`);
    },
  );

  it.each(DOT1.map(([code]) => code))('%s: chữ hiện cho Admin không có tên bảng thô', (code) => {
    const check = byCode(code);
    const text = [
      check.title,
      check.description,
      check.hint,
      ...check.columns.map((c) => c.label),
    ].join(' ');
    expect(text).not.toMatch(
      /issue_slips|production_orders|production_invoice|warehouse_transfers|production_batches|cut_bundles|step_bundles|cutting_proposals|purchase_proposal|qc_reviews|notifications|STEEL_BAR|AWAITING_QC|DRAFT\b/,
    );
  });

  it('tên phép kiểm đúng bản thiết kế (AC-A1-1 / AC-A2-1: phiếu quá 2 ngày)', () => {
    expect(byCode('STALE_DRAFT_SLIP').title).toBe('Phiếu xuất kho chờ ký quá 2 ngày');
    expect(byCode('STALE_PENDING_TRANSFER').title).toBe('Phiếu chuyển kho chờ nhận quá 2 ngày');
    expect(byCode('JOB_FAILURE_UNRESOLVED').title).toBe(
      'Việc chạy nền bị lỗi chưa ai xử lý quá 1 ngày',
    );
    expect(byCode('DRAFT_SLIP_DEAD_TARGET').title).toBe(
      'Phiếu chờ ký của SKU / lệnh đã huỷ hoặc đã xong',
    );
  });

  it('AC-A1-1 / AC-A2-1: mô tả 2 thẻ phiếu ghi 2 ngày, không còn "3 ngày"', () => {
    for (const code of ['STALE_DRAFT_SLIP', 'STALE_PENDING_TRANSFER']) {
      expect(byCode(code).description).toContain('quá 2 ngày');
      expect(byCode(code).description).not.toContain('3 ngày');
    }
  });

  it('ngưỡng thời gian (phiếu 2 ngày, lượt tính 30 phút, chờ Sếp 3 ngày, lỗi nền 1 ngày)', () => {
    expect(sqlByCode('STALE_DRAFT_SLIP')).toContain(`interval '2 days'`);
    expect(sqlByCode('STALE_PENDING_TRANSFER')).toContain(`interval '2 days'`);
    expect(sqlByCode('STALE_DRAFT_SLIP')).not.toContain(`interval '3 days'`);
    expect(sqlByCode('STALE_PENDING_TRANSFER')).not.toContain(`interval '3 days'`);
    // Từ 22/12 lượt tính treo chạy bằng hàm (trừ lượt còn trong hàng đợi) - mốc 30 phút khoá ở data-health.gop-y-2212.spec.ts.
    expect(typeof loadOf(byCode('CUTTING_CALCULATING_STUCK'))).toBe('function');
    expect(sqlByCode('STALE_WAITING_BOSS')).toContain(`interval '3 days'`);
    expect(sqlByCode('JOB_FAILURE_UNRESOLVED')).toContain(`interval '1 day'`);
  });

  describe('STALE_AWAITING_QC - phép kiểm chạy bằng hàm, nguồn chung KCS (vòng 3, AC-A3)', () => {
    const c = () => byCode('STALE_AWAITING_QC');

    it('chạy bằng hàm `load`, không có câu SQL (kiểu union)', () => {
      expect(typeof loadOf(c())).toBe('function');
      expect(() => sqlOf(c())).toThrow('chạy bằng hàm');
    });

    it('tiêu đề "Đợt chờ KCS quá 24 giờ"; cột đúng thứ tự: Tổ, Xưởng, Lệnh, Số đợt chờ, Chờ từ', () => {
      expect(c().title).toBe('Đợt chờ KCS quá 24 giờ');
      expect(c().columns).toEqual([
        { key: 'to_sx', label: 'Tổ' },
        { key: 'xuong', label: 'Xưởng' },
        { key: 'lenh', label: 'Lệnh' },
        { key: 'so_dot', label: 'Số đợt chờ' },
        { key: 'cho_tu', label: 'Chờ từ' },
      ]);
    });

    it('mô tả + gợi ý viết theo nguồn mới (mục 1.8)', () => {
      const d = c().description;
      expect(d).toContain('quá 24 giờ');
      expect(d).toContain('gom theo tổ và lệnh');
      expect(d).toContain('tin nhắc KCS sau 4 giờ');
      expect(d).toContain('không tính đợt hiện xám ở màn KCS');
      expect(d).toContain('lần báo còn hiệu lực sớm nhất của nhóm');
      expect(c().hint).toContain('Nhắc KCS của tổ và xưởng ghi ở dòng đó');
      expect(c().hint).toContain('tab KCS "Gỗ"');
    });
  });

  describe('AC-H-1: câu gợi ý đúng vai / nút / màn đã tra (khoá cụm, không khoá cả câu)', () => {
    it('CUTTING_CALCULATING_STUCK: Admin ở tab "Cắt sắt"; QLSX ở "Tối ưu cắt sắt" > "Kết quả đã tính"', () => {
      const hint = byCode('CUTTING_CALCULATING_STUCK').hint;
      for (const part of [
        'chỉ Admin',
        'Module nghiệp vụ > tab "Cắt sắt"',
        'bấm "Tính lại"',
        '"Cần xử lý"',
        'nhờ QLSX',
        '"Tối ưu cắt sắt"',
        '"Kết quả đã tính"',
        '"Huỷ lượt tính"',
        '"Xóa lượt tính này"',
        'chờ thêm',
        'báo kỹ thuật kèm số lệnh',
      ]) {
        expect(hint).toContain(part);
      }
      expect(hint).not.toContain('KHSX bấm');
      expect(hint).not.toContain('QLSX bấm Tính lại');
    });

    // Vòng 2 (26/12/2026): gợi ý phải khớp nút thật trên màn Lệnh sản xuất.
    it('gợi ý khớp nút thật: tạo lại đúng SKU lỗi, đóng nốt lệnh đã huỷ, lệnh đã Kết thúc báo kỹ thuật', () => {
      expect(byCode('JOB_FAILURE_UNRESOLVED').hint).not.toContain('chưa có nút tạo lại');
      expect(byCode('JOB_FAILURE_UNRESOLVED').hint).toContain('chưa có lệnh sản xuất');
      for (const part of ['"Đóng nốt dòng mua"', 'đã Kết thúc', 'báo kỹ thuật']) {
        expect(byCode('FINISHED_PI_HOLDING').hint).toContain(part);
      }
      expect(byCode('PURCHASE_LINE_MATERIAL_UNUSED').hint).toContain('không có SKU huỷ');
    });

    it('JOB_FAILURE_UNRESOLVED: nút "Tạo lại" ở Lệnh sản xuất; tạo lệnh lỗi báo kỹ thuật kèm mã SKU', () => {
      const hint = byCode('JOB_FAILURE_UNRESOLVED').hint;
      for (const part of [
        'Module nghiệp vụ > Lệnh sản xuất',
        '"Tạo lại"',
        'mã SKU',
        'báo kỹ thuật',
        'Module nghiệp vụ > Cắt sắt',
        '"Đã xử lý"',
        '"Gửi lại tin sáng Giám đốc"',
        'mỗi giờ',
      ]) {
        expect(hint).toContain(part);
      }
    });

    it('ACTIVE_SKU_NO_APPROVED_CUT: Admin tính lại ở Cắt sắt; không có dòng thì báo kỹ thuật; không còn câu KHSX tạo lệnh', () => {
      const hint = byCode('ACTIVE_SKU_NO_APPROVED_CUT').hint;
      for (const part of [
        'Module nghiệp vụ > Cắt sắt',
        '"Cần xử lý"',
        '"Tính lại"',
        'báo kỹ thuật kèm số lệnh và SKU',
        'Tạm dừng',
        'Tổng hợp lệnh SX',
      ]) {
        expect(hint).toContain(part);
      }
      expect(hint).not.toContain('KHSX tạo lệnh và gửi Sếp duyệt');
    });

    it('DRAFT_SLIP_DEAD_TARGET: phiếu trộn dòng chết + dòng còn chạy -> huỷ phiếu, lập phiếu mới (1.11 câu 6)', () => {
      const hint = byCode('DRAFT_SLIP_DEAD_TARGET').hint;
      expect(hint).toContain('Thủ kho huỷ phiếu');
      expect(hint).toContain('phiếu này không xác nhận được nữa');
      expect(hint).toContain('lập phiếu mới');
    });
  });

  it('lượt tính treo: có loại lượt và người bấm tính (chạy bằng hàm từ 22/12)', () => {
    const c = byCode('CUTTING_CALCULATING_STUCK');
    expect(typeof loadOf(c)).toBe('function');
    const keys = c.columns.map((col) => col.key);
    expect(keys).toContain('loai_luot');
    expect(keys.some((k) => k.includes('nguoi'))).toBe(true);
  });

  it('chờ Sếp: bỏ SKU đã huỷ, 1 dòng / lệnh', () => {
    const sql = sqlByCode('STALE_WAITING_BOSS');
    expect(sql).toContain(`'pi-wait-boss:'`);
    expect(sql).toContain(`"cancelledAt" IS NULL`);
    expect(sql).toContain('GROUP BY i."productionInvoiceId"');
  });

  it('JOB_FAILURE_UNRESOLVED: đủ 7 loại tin, không có CUTTING_SOLVE_FAILED / BOSS_DIGEST_QUEUE_FAILED / QC_FAILED', () => {
    const check = byCode('JOB_FAILURE_UNRESOLVED');
    const sql = sqlOf(check).sql;
    for (const t of [
      'PI_PRODUCTION_ORDER_FAILED',
      'NON_STEEL_PURCHASE_FAILED',
      'PRESOLVED_CUTTING_APPROVE_FAILED',
      'CUTTING_SOLVE_INTERRUPTED',
      'MORNING_PHOI_DIGEST_FAILED',
      'MORNING_BOSS_DIGEST_FAILED',
      'MORNING_SHORTAGE_DIGEST_FAILED',
    ]) {
      expect(sql).toContain(`'${t}'`);
    }
    expect(sql).not.toContain('QC_FAILED');
    expect(sql).not.toContain('CUTTING_SOLVE_FAILED');
    expect(sql).not.toContain('BOSS_DIGEST_QUEUE_FAILED');
    expect(sql).toContain(`"resolvedAt" IS NOT NULL`);
    // Tin lỗi mua ngoài sắt của lệnh đã huỷ không còn nút Tạo lại: không bắt.
    expect(sql).toContain(`cpi.status = 'CANCELLED'`);
    expect(sql).toContain(
      `n.type IN ('NON_STEEL_PURCHASE_FAILED', 'PRESOLVED_CUTTING_APPROVE_FAILED')`,
    );
    expect(check.description).not.toContain('Đã xử lý');
  });

  // T3: loại tin chỉ nằm trong CASE (nhãn) mà không nằm trong danh sách IN thì phép kiểm không bao giờ bắt loại đó.
  it('T3 JOB_FAILURE_UNRESOLVED: đủ 7 loại tin NẰM TRONG danh sách `n.type IN (...)` (không chỉ trong CASE)', () => {
    const sql = sqlByCode('JOB_FAILURE_UNRESOLVED');
    const lists = [...sql.matchAll(/n\.type IN \(([^)]*)\)/g)].map((m) =>
      [...m[1].matchAll(/'([A-Z_]+)'/g)].map((x) => x[1]),
    );
    const main = lists.sort((a, b) => b.length - a.length)[0] ?? [];
    expect([...main].sort()).toEqual(
      [
        'CUTTING_SOLVE_INTERRUPTED',
        'MORNING_BOSS_DIGEST_FAILED',
        'MORNING_PHOI_DIGEST_FAILED',
        'MORNING_SHORTAGE_DIGEST_FAILED',
        'NON_STEEL_PURCHASE_FAILED',
        'PI_PRODUCTION_ORDER_FAILED',
        'PRESOLVED_CUTTING_APPROVE_FAILED',
      ].sort(),
    );
  });

  it('ACTIVE_SKU_NO_WORKSHOP_OR_FG_WAREHOUSE: cột hiện tên xưởng / kho', () => {
    const sql = sqlByCode('ACTIVE_SKU_NO_WORKSHOP_OR_FG_WAREHOUSE');
    expect(sql).toContain('"warehouseName"');
    expect(sql).toContain('ws.name');
    expect(sql).toContain('Chưa có');
    expect(byCode('ACTIVE_SKU_NO_WORKSHOP_OR_FG_WAREHOUSE').hint).toContain('Nút Đổi xưởng bị ẩn');
  });

  it('ACTIVE_SKU_NO_APPROVED_CUT: nhóm sắt cây, bỏ xưởng gia công ngoài, phương án đã duyệt', () => {
    const sql = sqlByCode('ACTIVE_SKU_NO_APPROVED_CUT');
    expect(sql).toContain('STEEL_BAR');
    expect(sql).toContain('isOutsourced');
    expect(sql).toContain(`cp.status = 'APPROVED'`);
    expect(sql).toContain(`('ACTIVE', 'PAUSED')`);
  });

  it('CANCELLED_PI_UNBOUGHT_PURCHASE: bỏ dòng tồn chung và dòng đã mua', () => {
    const sql = sqlByCode('CANCELLED_PI_UNBOUGHT_PURCHASE');
    expect(sql).toContain('sharedPool');
    expect(sql).toContain(`('NEW', 'QUOTING', 'SUBMITTED', 'REJECTED')`);
    expect(sql).toContain(`"buyQty" > 0`);
  });

  it('DRAFT_SLIP_DEAD_TARGET: 1 dòng / phiếu (gộp theo phiếu, không theo lệnh)', () => {
    const sql = sqlByCode('DRAFT_SLIP_DEAD_TARGET');
    expect(sql).toContain('GROUP BY s.id');
    expect(sql).toContain('string_agg(DISTINCT d.lenh');
    expect(sql).toContain(`'FINISHED'`);
    expect(sql).toContain(`('CANCELLED', 'DONE')`);
    // Chỉ bắt khi MỌI SKU chưa huỷ đã Kết thúc (không bắt SKU lẻ trong lệnh còn chạy).
    expect(sql).toContain('Mọi SKU của lệnh đã Kết thúc');
    expect(sql).toContain('IS DISTINCT FROM');
    // SKU đã huỷ: cổng cấp lệnh luôn chặn xác nhận. Không bắt SKU Kết thúc lẻ.
    expect(sql).toContain('SKU đã huỷ');
    expect(sql).toContain('i."cancelledAt" IS NOT NULL');
    expect(sql).not.toContain('SKU đã Kết thúc');
  });

  it('QC_REVIEW_ANOMALY: chấm nhiều lần hoặc đã chấm xong mà số đạt âm', () => {
    const sql = sqlByCode('QC_REVIEW_ANOMALY');
    expect(sql).toContain('count(q.id) > 1');
    expect(sql).toContain(`b.status = 'QC_DONE' AND b."reportedQty" < 0`);
  });

  it('PI_STATUS_MISMATCH: dòng chưa có lệnh sản xuất tính là chưa Kết thúc', () => {
    const sql = sqlByCode('PI_STATUS_MISMATCH');
    expect(sql).toContain('LEFT JOIN production_orders o');
    expect(sql).toContain(`coalesce(o."floorStage" <> 'FINISHED', true)`);
  });

  it('ngày ghi theo giờ Việt Nam', () => {
    expect(sqlByCode('STALE_DRAFT_SLIP')).toContain(`AT TIME ZONE 'Asia/Ho_Chi_Minh'`);
  });

  // Cột giờ lưu kiểu không múi giờ (giờ UTC): phải coi là UTC trước rồi mới đổi sang giờ VN.
  // `x AT TIME ZONE 'Asia/Ho_Chi_Minh'` thẳng trên cột này lệch 14 tiếng (bắt được khi thử màn Admin 21/12).
  it('mọi chỗ đổi sang giờ VN đều coi cột giờ là UTC trước (trừ now())', () => {
    for (const check of sqlChecks.filter((c) => DOT1.some(([code]) => code === c.code))) {
      const sql = sqlOf(check).sql;
      for (const m of sql.matchAll(/(\S+) AT TIME ZONE 'Asia\/Ho_Chi_Minh'/g)) {
        const ok = m[1].endsWith(`'UTC')`) || m[1].endsWith('now()');
        if (!ok) throw new Error(`${check.code}: đổi giờ VN thẳng trên ${m[1]}`);
      }
    }
  });

  // F8 / AC-T-1: `now() - interval` trần so với cột timestamp không múi giờ (lưu UTC) lệch 7 giờ khi phiên DB ở giờ VN.
  it("AC-T-1: mỗi now() là `now() AT TIME ZONE 'UTC'` (so cột), hoặc `(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date` (đếm ngày VN)", () => {
    const bad: string[] = [];
    for (const check of sqlChecks) {
      const sql = sqlOf(check).sql;
      for (const m of sql.matchAll(/now\(\)/gi)) {
        const after = sql.slice(m.index + m[0].length, m.index + m[0].length + 60);
        // Giờ VN chỉ được theo sau bởi `)::date`; mọi chỗ khác (so cột, interval) phải là UTC.
        const ok =
          /^ AT TIME ZONE 'UTC'(?!\w)/.test(after) ||
          /^ AT TIME ZONE 'Asia\/Ho_Chi_Minh'\)::date/.test(after);
        if (!ok) {
          bad.push(
            `${check.code}: ...${sql.slice(Math.max(0, m.index - 30), m.index + 40).replace(/\s+/g, ' ')}`,
          );
        }
      }
    }
    expect(bad).toEqual([]);
  });

  // AC-T-1b (xanh ngay: hiện không ai dùng; chặn lỗi cùng gốc sau này).
  it('AC-T-1b: không dùng CURRENT_DATE / current_timestamp / localtimestamp / clock_timestamp()... trần', () => {
    const bad: string[] = [];
    for (const check of sqlChecks) {
      const sql = sqlOf(check).sql;
      const m = sql.match(
        /\b(current_date|current_time|current_timestamp|localtimestamp|localtime|clock_timestamp\(\)|statement_timestamp\(\)|transaction_timestamp\(\))/i,
      );
      if (m) bad.push(`${check.code}: ${m[0]}`);
    }
    expect(bad).toEqual([]);
  });

  // T8 (xanh ngay: bổ sung): trần số dòng đi vào câu SQL qua tham số.
  it('T8: mọi phép kiểm SQL truyền ROW_LIMIT làm tham số LIMIT', () => {
    const bad = sqlChecks.filter((c) => !sqlOf(c).values.includes(ROW_LIMIT)).map((c) => c.code);
    expect(bad).toEqual([]);
  });
});
