/**
 * Chia việc MC Laser / MC Tự động SAU khi giải (01/12/2026, quản lý chốt ý 3 tối 30/11 + 10 câu trả lời 01/12).
 *
 * Chế độ máy 'laser_tu_dong' (xưởng có đủ 2 máy - Phú An): bộ giải tính như MC Laser (cắt từng cây, theo
 * lưỡi / tề đầu MC Tự động - câu 7a) ra các kiểu cắt và số cây mỗi kiểu, rồi hàm này chia từng kiểu:
 * - Kiểu có hơn `maxSizesPerPattern` cỡ đoạn -> MC Laser (MC Tự động chỉ nhập được 5 kích thước).
 * - Còn lại chia số cây thành các bó đúng bảng cây/bó + phần lẻ cắt tay: ÍT CÂY CẮT TAY NHẤT, rồi mới
 *   ÍT BÓ NHẤT (câu 5a). Kiểu ít cây hơn bó nhỏ nhất = cắt tay toàn bộ (câu 6b).
 * - Tổng cây cắt tay của loại sắt (trong 1 lượt tính = 1 LSX, câu 3a) tối đa `maxManualBars` (câu 1a);
 *   vượt thì chuyển NGUYÊN kiểu có nhiều cây lẻ nhất sang MC Laser trước, lặp tới khi đủ.
 * Cây lẻ kho Phôi và cây mua cuối chia như kiểu thường (câu 8b). Kiểu có cỡ đoạn phải DẬP lỗ oval (`laserOnly`) -> MC Laser
 * nguyên kiểu (câu 2a), không tính vào trần cắt tay; đục lỗ (bước khoan) vẫn chia bó như thường.
 *
 * Kết quả: kiểu đi MC Tự động mang `bundles` ({ "<cây/bó>": số bó, "1": số cây cắt tay }); kiểu đi Laser
 * KHÔNG có `bundles`. Hàm thuần.
 */

export interface SplitPatternInput {
  counts: number[];
  bars: number;
}

export interface MachineSplitOptions {
  /** hệ số bó (cây/bó) > 1 */
  factors: number[];
  /** tổng cây cắt tay tối đa của loại sắt */
  maxManualBars: number;
  /** số cỡ đoạn tối đa MC Tự động nhập được trên 1 kiểu */
  maxSizesPerPattern: number;
  /** cùng thứ tự với `counts`: true = cỡ đoạn phải dập lỗ oval -> kiểu có cỡ này đi MC Laser */
  laserOnly?: boolean[];
}

export interface MachineSplitResult {
  /** cùng thứ tự với đầu vào; null = kiểu đi MC Laser */
  bundles: Array<Record<string, number> | null>;
  total_bundles: number;
  manual_bars: number;
  laser_bars: number;
  laser_patterns: number;
}

/**
 * Chia `n` cây thành bó: trả {bó theo hệ số, số cây lẻ} với số cây lẻ nhỏ nhất, rồi số bó nhỏ nhất;
 * hoà thì ưu tiên bó to (đọc lần lượt hệ số lớn trước).
 */
export function decomposeBars(
  n: number,
  factors: number[],
): { bundles: Record<string, number>; manual: number } {
  const fs = [...new Set(factors.map((f) => Math.trunc(f)).filter((f) => f > 1))].sort(
    (a, b) => b - a,
  );
  if (n <= 0 || fs.length === 0) return { bundles: {}, manual: Math.max(0, n) };
  // dp[x] = số bó ít nhất để ghép đúng x cây; pick[x] = hệ số dùng ở bước cuối.
  const dp = new Array<number>(n + 1).fill(Infinity);
  const pick = new Array<number>(n + 1).fill(0);
  dp[0] = 0;
  for (let x = 1; x <= n; x++) {
    for (const f of fs) {
      if (f <= x && dp[x - f] + 1 < dp[x]) {
        dp[x] = dp[x - f] + 1;
        pick[x] = f;
      }
    }
  }
  let x = n;
  while (x > 0 && dp[x] === Infinity) x--;
  // Cùng số bó: ưu tiên bó ĐỀU (1 cỡ bó, rồi 2 cỡ bó gần nhau nhất), hoà thì bó to - tổ cắt dễ xếp bó hơn
  // (vd 32 = 16 + 16 thay vì 18 + 14). Không ghép được bằng ≤ 2 cỡ bó thì lấy theo bảng dp.
  const k = dp[x];
  let best: { a: number; b: number; i: number } | null = null;
  for (const a of fs) {
    for (const b of fs) {
      if (b > a) continue;
      // i bó a + (k - i) bó b = x  ->  i = (x - k·b) / (a - b)
      let i: number;
      if (a === b) {
        if (a * k !== x) continue;
        i = k;
      } else {
        const num = x - k * b;
        if (num < 0 || num % (a - b) !== 0) continue;
        i = num / (a - b);
        if (i > k) continue;
      }
      if (!best || a - b < best.a - best.b || (a - b === best.a - best.b && a > best.a))
        best = { a, b, i };
    }
  }
  if (x > 0 && best) {
    const out: Record<string, number> = {};
    if (best.i > 0) out[String(best.a)] = best.i;
    if (k - best.i > 0) out[String(best.b)] = (out[String(best.b)] ?? 0) + (k - best.i);
    return { bundles: out, manual: n - x };
  }
  const bundles: Record<string, number> = {};
  for (let y = x; y > 0; y -= pick[y])
    bundles[String(pick[y])] = (bundles[String(pick[y])] ?? 0) + 1;
  return { bundles, manual: n - x };
}

export function splitPatternsByMachine(
  patterns: SplitPatternInput[],
  opts: MachineSplitOptions,
): MachineSplitResult {
  const cap = Math.max(0, Math.trunc(opts.maxManualBars));
  const plans = patterns.map((p) => {
    const sizes = p.counts.filter((c) => c > 0).length;
    if (p.bars <= 0 || sizes > opts.maxSizesPerPattern) return null;
    if (opts.laserOnly && p.counts.some((c, k) => c > 0 && opts.laserOnly![k])) return null;
    return decomposeBars(p.bars, opts.factors);
  });
  // Vượt trần cắt tay: chuyển kiểu nhiều cây lẻ nhất sang Laser (hoà: kiểu ít cây hơn trước - ít việc
  // Laser hơn; rồi kiểu đứng trước).
  let manual = plans.reduce((s, p) => s + (p ? p.manual : 0), 0);
  while (manual > cap) {
    let worst = -1;
    for (let i = 0; i < plans.length; i++) {
      const p = plans[i];
      if (!p || p.manual === 0) continue;
      if (
        worst < 0 ||
        p.manual > plans[worst]!.manual ||
        (p.manual === plans[worst]!.manual && patterns[i].bars < patterns[worst].bars)
      )
        worst = i;
    }
    if (worst < 0) break;
    manual -= plans[worst]!.manual;
    plans[worst] = null;
  }
  let totalBundles = 0;
  let laserBars = 0;
  let laserPatterns = 0;
  const bundles = plans.map((p, i) => {
    if (!p) {
      if (patterns[i].bars > 0) {
        laserBars += patterns[i].bars;
        laserPatterns++;
      }
      return null;
    }
    const out: Record<string, number> = { ...p.bundles };
    for (const cnt of Object.values(p.bundles)) totalBundles += cnt;
    if (p.manual > 0) out['1'] = p.manual;
    return out;
  });
  return {
    bundles,
    total_bundles: totalBundles,
    manual_bars: manual,
    laser_bars: laserBars,
    laser_patterns: laserPatterns,
  };
}
