import { getHighs, Highs } from './highs-solver';
import {
  fillTailReserve,
  lpReducedCosts,
  optimizeMaterial,
  repackTailSurplus,
} from './optimize-material';
import { MAX_SIZES_PER_BAR } from './patterns';

describe('optimizeMaterial', () => {
  let highs: Highs;
  beforeAll(async () => {
    highs = await getHighs();
  });

  const TRIM = 10;
  const KERF = 1;

  it('ca tham chiếu h10-20 (2 cỡ): 325 cây, 0,1864 % (chỉ cùi), dư 16', () => {
    const r = optimizeMaterial(highs, [497, 355], [1600, 3200], [6000], TRIM, KERF, {
      maxWasteRatio: 0.01,
      timeLimit: 30,
      maxSurplus: 10,
    });
    expect(r.feasible).toBe(true);
    if (!r.feasible) return;
    expect(r.total_bars).toBe(325);
    // 13/11/2026: hao hụt chỉ tính cùi. Cùng phương án 325 cây, dư 16: cũ 6884 mm = 3250 (tề 325
    // cây × 10) + 3634 (cùi)
    // = 0,353 %; nay chỉ còn 3634 mm = 0,1864 %.
    expect(r.waste_pct).toBeCloseTo(0.186359, 5);
    expect(r.total_surplus_pieces).toBe(16);
    expect(r.total_purchased_mm).toBe(1_950_000);
    expect(r.total_waste_mm).toBe(3634);
    // Như Python: cờ = cap đã dùng để sinh pattern (4) dù 2 cỡ < cap nên cap không có tác dụng.
    expect(r.limited_sizes_per_bar).toBe(4);
    expect(r.patterns_truncated).toBe(false);
  });

  it('đoạn dài hơn cây dùng được -> feasible=false với lý do rõ', () => {
    const r = optimizeMaterial(highs, [6000], [1], [6000], TRIM, KERF);
    expect(r).toEqual({
      feasible: false,
      reason: 'Có đoạn 6000mm dài hơn thanh dùng được 5990mm.',
    });
  });

  it('không pattern nào đạt ngưỡng -> feasible=false, không timed_out', () => {
    // 1 cỡ 1000: tối đa 5 đoạn = 5005/6000 -> hao hụt 16,6 % > 1 %.
    const r = optimizeMaterial(highs, [1000], [50], [6000], TRIM, KERF, { maxWasteRatio: 0.01 });
    expect(r.feasible).toBe(false);
    if (r.feasible) return;
    expect(r.timed_out).toBeUndefined();
    expect(r.reason).toContain('Không có cách cắt nào ≤ 1.0% hao hụt/cây');
  });

  it('nhiều chiều dài cây, allowMix=true: được trộn 2 chiều dài trong cùng phương án', () => {
    // 2 cỡ 2994 (vừa khít 2 đoạn trên cây 6000) và 1994 (vừa khít 2 đoạn trên cây 4000).
    const r = optimizeMaterial(highs, [2994, 1994], [4, 4], [4000, 6000], TRIM, KERF, {
      maxWasteRatio: 0.01,
      timeLimit: 30,
      allowMix: true,
    });
    expect(r.feasible).toBe(true);
    if (!r.feasible) return;
    expect(r.bars_by_length).toEqual({ '4000': 2, '6000': 2 });
    expect(r.total_bars).toBe(4);
    expect(r.total_waste_mm).toBe(0); // vừa khít: cùi 0 (tề 10 mm × 4 cây không còn tính hao hụt, cũ = 40)
  });

  it('allowMix=false: chấm từng chiều dài riêng, chọn chiều dài ít hao hụt nhất', () => {
    const r = optimizeMaterial(highs, [2994], [4], [4000, 6000], TRIM, KERF, {
      maxWasteRatio: 1.0,
      timeLimit: 30,
      allowMix: false,
    });
    expect(r.feasible).toBe(true);
    if (!r.feasible) return;
    expect(Object.keys(r.bars_by_length)).toEqual(['6000']);
    expect(r.total_bars).toBe(2);
  });

  it('cap 4 cỡ/cây làm rỗng tập pattern -> sinh lại không giới hạn (lưới an toàn)', () => {
    // 5 cỡ, mỗi cỡ 1 đoạn, tổng 5985 + 5 lưỡi = 5990 = vừa khít cây; ngưỡng 1 % chỉ nhận pattern
    // dùng ≥ 5940 -> bắt buộc đủ 5 cỡ trên 1 cây, cap 4 không có pattern nào.
    const sizes = [1200, 1197, 1196, 1196, 1196];
    const r = optimizeMaterial(highs, sizes, [1, 1, 1, 1, 1], [6000], TRIM, KERF, {
      maxWasteRatio: 0.01,
      timeLimit: 30,
      maxSurplus: 0,
    });
    expect(r.feasible).toBe(true);
    if (!r.feasible) return;
    expect(r.limited_sizes_per_bar).toBeNull();
    expect(r.total_bars).toBe(1);
    expect(r.plan[0].counts).toEqual([1, 1, 1, 1, 1]);
    expect(MAX_SIZES_PER_BAR).toBe(4);
  });

  it('luật xưởng hardMaxSizesPerBar: trần CỨNG - liệt kê ra 0 kiểu thì vô nghiệm, KHÔNG tự bỏ giới hạn như cap 4 của laser (13/11/2026)', () => {
    // Cùng ca 5 cỡ phải đủ 5 cỡ trên 1 cây mới đạt 1 %: mặc định laser sinh lại không giới hạn;
    // trần cứng 4 thì báo vô nghiệm.
    const sizes = [1200, 1197, 1196, 1196, 1196];
    const r = optimizeMaterial(highs, sizes, [1, 1, 1, 1, 1], [6000], TRIM, KERF, {
      maxWasteRatio: 0.01,
      timeLimit: 30,
      maxSurplus: 0,
      hardMaxSizesPerBar: 4,
    });
    expect(r.feasible).toBe(false);
    if (r.feasible) return;
    expect(r.reason).toContain('luật xưởng: tối đa 4 cỡ');
  });

  it('luật xưởng hardMaxSizesPerBar = 2: mọi kiểu cắt ≤ 2 cỡ, limited_sizes_per_bar = 2', () => {
    const r = optimizeMaterial(highs, [1000, 800, 600], [30, 30, 30], [6000], TRIM, KERF, {
      maxWasteRatio: 0.05,
      timeLimit: 30,
      maxSurplus: 10,
      hardMaxSizesPerBar: 2,
    });
    expect(r.feasible).toBe(true);
    if (!r.feasible) return;
    expect(r.limited_sizes_per_bar).toBe(2);
    for (const row of r.plan) expect(row.counts.filter((c) => c > 0).length).toBeLessThanOrEqual(2);
  });

  it('hồi quy dữ liệu thật (proposal 2, loại 4): 4 cỡ nhu cầu lớn, không cắt kín -> 6000 vẫn khả thi, byN = direct', () => {
    // byN từng trả "vô nghiệm" vì danh sách N ứng viên (695..699) không chứa N tối ưu 701 -> optimize_one_material
    // đi vét cạn và chọn 5790 mm, lệch DEXUAT (6000 mm × 701 cây, 0,9399 %).
    const sizes = [615, 610, 500, 255];
    const demands = [2400, 2400, 1200, 2400];
    const byN = optimizeMaterial(highs, sizes, demands, [6000], TRIM, KERF, {
      maxWasteRatio: 0.01,
      timeLimit: 60,
      maxSurplus: 10,
      strategy: 'byN',
    });
    const direct = optimizeMaterial(highs, sizes, demands, [6000], TRIM, KERF, {
      maxWasteRatio: 0.01,
      timeLimit: 60,
      maxSurplus: 10,
      strategy: 'direct',
    });
    expect(byN.feasible && direct.feasible).toBe(true);
    if (!byN.feasible || !direct.feasible) return;
    expect(byN.total_bars).toBe(701);
    // 0,9399 % cũ gồm tề 701 × 10 mm (0,1667 %); chỉ tính cùi còn 0,7733 %.
    expect(byN.waste_pct).toBeCloseTo(0.7733, 3);
    expect(byN.total_waste_mm).toBe(direct.total_waste_mm);
    expect(byN.total_surplus_pieces).toBe(direct.total_surplus_pieces);
    expect(byN.stats.stage1_by_n?.some((s) => s.N === 0)).toBe(true); // đã quay về direct
  }, 120_000);

  it('loại sắt lớn (I5 V15 LSX 316, 27.300 đoạn, N=1794): ra đúng tối ưu trong 20 s nhờ làm tròn LP + phần dư', () => {
    // 2026-10-22: trước khi có roundingStart, HiGHS cần ~60 s mới ra nghiệm đầu tiên cho N=1794 -> hết 20 s
    // không có gì -> propose() chạy > 25 phút. OR-Tools: 1794 cây 0,1667 % (dư 14 ở 20 s/loại, dư 9 ở 120 s).
    const sizes = [850, 840, 665, 445, 436, 425, 415, 405, 375, 365, 145, 135];
    const demands = [650, 1300, 1300, 3900, 3900, 1300, 3250, 1300, 1300, 2600, 2600, 3900];
    // timeLimit 60 (27/11): máy rảnh ra tối ưu ~13-15 s, nhưng chạy chung cả bộ test (máy bận) có lần hết 20 s chưa có nghiệm
    // -> đỏ dù code đúng. Test kiểm đường làm tròn LP ra đúng tối ưu (via 'rounding' bên dưới), không kiểm tốc độ máy.
    const t0 = Date.now();
    const r = optimizeMaterial(highs, sizes, demands, [6000], TRIM, KERF, {
      maxWasteRatio: 0.01,
      timeLimit: 60,
      maxSurplus: 10,
    });
    expect(r.feasible).toBe(true);
    if (!r.feasible) return;
    expect(r.total_bars).toBe(1794);
    // 0,1667 % / 17940 mm cũ = đúng 1794 cây × tề 10 mm (cùi 0); chỉ tính cùi -> 0.
    expect(r.waste_pct).toBeCloseTo(0, 4);
    expect(r.total_waste_mm).toBe(0);
    expect(r.total_surplus_pieces).toBeLessThanOrEqual(14);
    expect(r.stats.stage1_status).toBe('optimal_by_bound');
    expect(r.stats.stage1_by_n?.[0]).toMatchObject({ N: 1794, via: 'rounding' });
    // Ngân sách mỗi tầng: tổng không được vượt 2 tầng (máy rảnh đo 13-15 s).
    expect(Date.now() - t0).toBeLessThan(130_000);
  }, 200_000);

  it('ngưỡng hao hụt 100 % (chế độ "Chấp nhận hao hụt cao hơn") KHÔNG làm mất phương án mà ngưỡng 1 % có (proposal 191, SAT-HOP-10X20)', () => {
    // 7 cỡ, tề 10: liệt kê ở ngưỡng ≥ 5 % chạm trần 100.000 kiểu theo thứ tự DFS (toàn kiểu nhiều đoạn đầu), 5.000 kiểu
    // ít phế nhất của tập cắt cụt đó KHÔNG đủ phủ nhu cầu -> trước đây báo "vô nghiệm tồn kho" ở 6000 dù ngưỡng 1 % ra
    // 41 cây 0,17 %. Nay gộp thêm tập ĐẦY ĐỦ ở ngưỡng thấp nhất còn liệt kê hết.
    const sizes = [470, 445, 20, 430, 425, 460, 190];
    const demands = [120, 120, 120, 120, 60, 60, 120];
    // timeLimit 60 (CI 26/11): máy rảnh giải ~5 s, CI chạy song song nhiều file nặng thì vượt 20 s -> "hết giờ chưa có nghiệm"
    // làm test đỏ dù code đúng. Test kiểm việc gộp tập kiểu cắt, không kiểm tốc độ.
    const base = { timeLimit: 60, maxSurplus: 10 };
    const wide = optimizeMaterial(highs, sizes, demands, [6000], TRIM, KERF, {
      ...base,
      maxWasteRatio: 1.0,
    });
    expect(wide.feasible ? 'ok' : wide.reason).toBe('ok');
    if (!wide.feasible) return;
    expect(wide.patterns_truncated).toBe(true); // vẫn báo thật: ở 100 % chưa liệt kê hết
    expect(wide.stats.enum_ratio_used).toBeDefined();
    expect(wide.stats.enum_ratio_used!).toBeLessThan(1);
    expect(wide.total_bars).toBe(41);
    expect(wide.waste_pct).toBeLessThan(0.5);
  }, 120_000);

  it('stats ghi chiến lược và trạng thái 2 tầng', () => {
    const r = optimizeMaterial(highs, [497], [100], [6000], TRIM, KERF, { maxWasteRatio: 0.05 });
    expect(r.feasible).toBe(true);
    if (!r.feasible) return;
    expect(r.stats.strategy).toBe('byN');
    expect(['optimal', 'optimal_by_bound']).toContain(r.stats.stage1_status);
    expect(r.stats.pattern_count).toBeGreaterThan(0);
    expect(r.machine).toBe('laser');
    expect(r.bundle_summary).toBeUndefined();
  });

  describe('MC Tự động (machine tu_dong, cắt theo bó)', () => {
    const BUNDLE = { factors: [14, 16, 18, 20], maxManualBars: 5 };

    it('ca h10-20: ra phương án theo bó - mỗi kiểu cắt = Σ hệ số × số bó, cắt tay ≤ 5, không thiếu', () => {
      // Lưỡi 1 mm như ca laser (lưỡi 2,5 mm thì không kiểu cắt nào đạt 1 % ở cây 6000 cho 2 cỡ này).
      const r = optimizeMaterial(highs, [497, 355], [1600, 3200], [6000], TRIM, KERF, {
        maxWasteRatio: 0.01,
        timeLimit: 30,
        maxSurplus: 10,
        bundle: BUNDLE,
      });
      expect(r.feasible).toBe(true);
      if (!r.feasible) return;
      expect(r.machine).toBe('tu_dong');
      expect(r.stats.strategy).toBe('direct');
      expect(r.limited_sizes_per_bar).toBe(5);
      let manual = 0;
      let bundles = 0;
      for (const row of r.plan) {
        expect(row.bundles).toBeDefined();
        let bars = 0;
        for (const [f, cnt] of Object.entries(row.bundles!)) {
          bars += Number(f) * cnt;
          if (f === '1') manual += cnt;
          else {
            expect(BUNDLE.factors).toContain(Number(f));
            bundles += cnt;
          }
        }
        expect(bars).toBe(row.bars);
      }
      expect(manual).toBeLessThanOrEqual(5);
      expect(r.bundle_summary).toEqual({
        factors: [20, 18, 16, 14],
        total_bundles: bundles,
        manual_bars: manual,
        total_cuts: bundles + manual,
        max_sizes_per_pattern: 5,
      });
      r.produced.forEach((v, k) => {
        expect(v).toBeGreaterThanOrEqual([1600, 3200][k]);
        expect(v).toBeLessThanOrEqual([1600, 3200][k] + 10);
      });
    });

    it('nhiều hơn 5 cỡ: mọi kiểu cắt ≤ 5 cỡ (giới hạn máy), KHÔNG rơi về không giới hạn', () => {
      const sizes = [1210, 980, 760, 640, 530, 420, 310];
      const demands = [40, 40, 40, 40, 40, 40, 40];
      const r = optimizeMaterial(highs, sizes, demands, [6000], TRIM, 2.5, {
        maxWasteRatio: 0.03,
        timeLimit: 30,
        maxSurplus: 10,
        bundle: { factors: [14, 16], maxManualBars: 20 },
      });
      expect(r.feasible).toBe(true);
      if (!r.feasible) return;
      for (const row of r.plan)
        expect(row.counts.filter((c) => c > 0).length).toBeLessThanOrEqual(5);
      expect(r.limited_sizes_per_bar).toBe(5);
    });

    it('loại sắt lớn (I5 V15, 12 cỡ, 27.300 đoạn, tề 0, lưỡi 2,5): RA phương án theo bó trong 20 s/lần giải nhờ đường thu hẹp', () => {
      // 2026-10-23: trước đây giải thẳng bài bó 25.000 cột -> 20 s KHÔNG có nghiệm (60 s mới ra 1805 cây), lệnh hết giờ
      // ở 3 chiều dài dò liên tiếp. Đường thu hẹp: bài không-bó (đường laser) ~4 s, bó trên 17 pattern ~6 s -> 1801 cây.
      const sizes = [850, 840, 665, 445, 436, 425, 415, 405, 375, 365, 145, 135];
      const demands = [650, 1300, 1300, 3900, 3900, 1300, 3250, 1300, 1300, 2600, 2600, 3900];
      // timeLimit 60 (27/11): cùng lý do ca I5 V15 laser ở trên - máy bận thì 20 s chưa kịp ra nghiệm dù code đúng.
      const t0 = Date.now();
      const r = optimizeMaterial(highs, sizes, demands, [6000], 0, 2.5, {
        maxWasteRatio: 0.01,
        timeLimit: 60,
        maxSurplus: 10,
        bundle: BUNDLE,
      });
      const secs = (Date.now() - t0) / 1000;
      expect(r.feasible).toBe(true);
      if (!r.feasible) return;
      expect(r.machine).toBe('tu_dong');
      expect(r.total_bars).toBeLessThanOrEqual(1805);
      expect(r.stats.bundle_narrow).toBeDefined();
      expect(r.stats.bundle_narrow!.relaxPatterns).toBeGreaterThan(0);
      let manual = 0;
      for (const row of r.plan) {
        let bars = 0;
        for (const [f, cnt] of Object.entries(row.bundles!)) {
          bars += Number(f) * cnt;
          if (f === '1') manual += cnt;
        }
        expect(bars).toBe(row.bars);
      }
      expect(manual).toBeLessThanOrEqual(5);
      r.produced.forEach((v, k) => {
        expect(v).toBeGreaterThanOrEqual(demands[k]);
        expect(v).toBeLessThanOrEqual(demands[k] + 10);
      });
      // Ngân sách mỗi tầng (không-bó + thu hẹp + đầy đủ nằm TRONG đó): máy rảnh đo ~30 s; trần 2 tầng.
      expect(secs).toBeLessThan(130);
    }, 200_000);

    it('bó không ghép được (cắt tay 0, hệ số 20, cần 20 cây lẻ) -> feasible=false, lý do nhắc bó', () => {
      // 1 cỡ 1000 ×100, ngưỡng 20 %: chỉ kiểu 5 đoạn/cây -> 20 cây; hệ số 14/16 + 0 tay: vô nghiệm.
      const r = optimizeMaterial(highs, [1000], [100], [6000], TRIM, KERF, {
        maxWasteRatio: 0.2,
        timeLimit: 30,
        maxSurplus: 10,
        bundle: { factors: [14, 16], maxManualBars: 0 },
      });
      expect(r.feasible).toBe(false);
      if (r.feasible) return;
      expect(r.timed_out).toBeFalsy();
      expect(r.reason).toContain('bó');
    });
  });

  describe('cây mua cuối cắt khúc thừa thành đoạn dư (nghiệp vụ câu 9-11, 24/11/2026)', () => {
    const opts = { maxWasteRatio: 0.01, timeLimit: 20, maxSurplus: 10 };

    it('150 đoạn 60 mm trên cây 6 m: tắt thì vô nghiệm (dư ≤ 10), bật thì 2 cây, cây cuối cắt hết khúc thừa thành đoạn dư', () => {
      const off = optimizeMaterial(highs, [60], [150], [6000], TRIM, KERF, opts);
      expect(off.feasible).toBe(false);
      const on = optimizeMaterial(highs, [60], [150], [6000], TRIM, KERF, {
        ...opts,
        lastBarFill: true,
      });
      expect(on.feasible).toBe(true);
      if (!on.feasible) return;
      expect(on.total_bars).toBe(2);
      // cây 5990 dùng được / 61 = 98 đoạn, cùi 12 mm mỗi cây
      expect(on.produced[0]).toBe(196);
      expect(on.total_surplus_pieces).toBe(46);
      expect(on.waste_pct).toBeLessThan(1);
      expect(on.stats?.last_bar_filled).toBe(true);
    });

    it('nhiều cỡ: cây mua cuối chọn cỡ cho cùi nhỏ nhất, không mua thêm cây', () => {
      const on = optimizeMaterial(highs, [1990, 900, 450], [5, 3, 1], [6000], TRIM, KERF, {
        ...opts,
        lastBarFill: true,
      });
      expect(on.feasible).toBe(true);
      if (!on.feasible) return;
      // nhu cầu 5·1991 + 3·901 + 451 = 13.109 mm -> tối thiểu 3 cây
      expect(on.total_bars).toBe(3);
      expect(on.waste_pct).toBeLessThan(1);
    });

    it('luật laze nhát cắt cuối 100 mm: cây mua cuối vẫn chừa cùi (đoạn cuối + cùi > 100)', () => {
      const r = optimizeMaterial(highs, [60, 45], [150, 20], [6000], TRIM, KERF, {
        ...opts,
        lastBarFill: true,
        laserMinTailMm: 100,
      });
      expect(r.feasible).toBe(true);
      if (!r.feasible) return;
      for (const p of r.plan) {
        const longest = Math.max(...p.counts.map((c, k) => (c > 0 ? [60, 45][k] : 0)));
        expect(longest + p.waste_per_bar).toBeGreaterThan(100);
      }
    });

    it('luật laze trên cây cuối đã có đoạn dài: không chừa cùi thừa (review IT 26/11 mục 1.4)', () => {
      // 1500 ×3 + 60 ×2 trên cây 6000: chừa cùi cho ca xấu nhất ra cùi 84 mm (1,40 %); 1500 + cùi 23 mm vẫn > 100 mm.
      const r = optimizeMaterial(highs, [1500, 60], [3, 2], [6000], TRIM, KERF, {
        ...opts,
        lastBarFill: true,
        laserMinTailMm: 100,
      });
      expect(r.feasible).toBe(true);
      if (!r.feasible) return;
      expect(r.total_bars).toBe(1);
      expect(r.waste_pct).toBeLessThan(1);
      const p = r.plan[0];
      expect(1500 + p.waste_per_bar).toBeGreaterThan(100);
    });

    it('lastBarOnly (lượt cây mua cuối): bỏ lần giải cắt thường, ra đúng nghiệm như lastBarFill', () => {
      const on = optimizeMaterial(highs, [60], [150], [6000], TRIM, KERF, {
        ...opts,
        lastBarFill: true,
      });
      const only = optimizeMaterial(highs, [60], [150], [6000], TRIM, KERF, {
        ...opts,
        lastBarFill: true,
        lastBarOnly: true,
      });
      expect(on.feasible && only.feasible).toBe(true);
      if (!on.feasible || !only.feasible) return;
      expect(only.total_bars).toBe(on.total_bars);
      expect(only.produced).toEqual(on.produced);
      expect(only.stats?.last_bar_filled).toBe(true);
    });

    it('cắt thường đã ra nghiệm thì giữ nguyên (không thêm cây mua cuối)', () => {
      const base = optimizeMaterial(highs, [497, 355], [160, 320], [6000], TRIM, KERF, opts);
      const on = optimizeMaterial(highs, [497, 355], [160, 320], [6000], TRIM, KERF, {
        ...opts,
        lastBarFill: true,
      });
      expect(base.feasible && on.feasible).toBe(true);
      if (!base.feasible || !on.feasible) return;
      expect(on.total_bars).toBe(base.total_bars);
      expect(on.produced).toEqual(base.produced);
      expect(on.stats?.last_bar_filled).toBeUndefined();
    });
  });

  describe('fillTailReserve', () => {
    it('lấp phần chừa thừa, giữ (đoạn dài nhất + cùi) > minTail, theo giới hạn từng cỡ', () => {
      // cây dùng được 100, đã có 1 đoạn 50 (giá 51); minTail 60 -> cùi phải ≥ 11 -> lấp tối đa 38: 3 đoạn 11 (giá 12) = 36
      expect(fillTailReserve([1, 0], [51, 12], [50, 11], 100, 60, [Infinity, 3])).toEqual([0, 3]);
      expect(fillTailReserve([1, 0], [51, 12], [50, 11], 100, 60, [Infinity, 2])).toEqual([0, 2]);
      // cây trống: không lấp
      expect(fillTailReserve([0, 0], [51, 12], [50, 11], 100, 60, [Infinity, 9])).toEqual([0, 0]);
    });
  });

  describe('repackTailSurplus (nghiệp vụ 26/11 câu 5 + 8)', () => {
    // cây dùng được 6000, cỡ 1000 (giá 1001) và 100 (giá 101); ngưỡng cùi 1 cây 60
    const base = {
      costS: [1001, 101],
      lenS: [1000, 100],
      usableS: 6000,
      allowedS: 60,
      minTailS: 0,
      maxSizes: null,
    };

    it('ưu tiên đoạn dài: còn trống 4898, ngưỡng cùi 100 -> 4 đoạn 1000 + 8 đoạn 100 (12 đoạn), không lấp toàn đoạn ngắn', () => {
      // giữ 1 + 1 cho nhu cầu; bộ giải lấp 47 đoạn 100 (cùi nhỏ nhất)
      const out = repackTailSurplus({
        ...base,
        allowedS: 100,
        tailCounts: [1, 48],
        surplusCounts: [0, 47],
      })!;
      expect(out).toEqual([5, 9]);
    });

    it('không cách nào đạt ngưỡng thì cùi nhỏ nhất', () => {
      const out = repackTailSurplus({
        ...base,
        allowedS: 0,
        tailCounts: [1, 1],
        surplusCounts: [0, 0],
      })!;
      expect(6000 - (out[0] * 1001 + out[1] * 101)).toBeLessThanOrEqual(100);
    });

    it('giới hạn số cỡ: chỉ dùng cỡ đã có trên cây khi hết chỗ', () => {
      const out = repackTailSurplus({
        ...base,
        maxSizes: 1,
        tailCounts: [0, 40],
        surplusCounts: [0, 39],
      })!;
      expect(out[0]).toBe(0);
    });
  });
});

// 30/11/2026: chọn kiểu cắt đưa vào IP theo bài nới lỏng khi tập liệt kê bị cắt cụt.
describe('lpReducedCosts', () => {
  let highs: Highs;
  beforeAll(async () => {
    highs = await getHighs();
  });
  const S = 60000;
  it('kiểu cần cho nghiệm ≈ 0; kiểu thừa (cùng cỡ, ít đoạn hơn) > 0', () => {
    const rc = lpReducedCosts(
      highs,
      [
        { S_s: S, counts: [10, 0] },
        { S_s: S, counts: [0, 5] },
        { S_s: S, counts: [4, 0] },
      ],
      [100, 50],
      10,
    );
    expect(rc).not.toBeNull();
    expect(Math.abs(rc![0])).toBeLessThan(1e-6);
    expect(Math.abs(rc![1])).toBeLessThan(1e-6);
    expect(rc![2]).toBeGreaterThan(0);
  });
  it('có cỡ không kiểu nào chứa -> null (về cách xếp cũ)', () => {
    expect(lpReducedCosts(highs, [{ S_s: S, counts: [10, 0] }], [100, 50], 10)).toBeNull();
  });
});
