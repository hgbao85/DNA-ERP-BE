import { ProdItemStageType } from '../../generated/prisma/client';
import {
  checkMergeRules,
  mergeGroupKeyOf,
  mergeSkuCount,
  ownSteelDeadlineOf,
  skuLabel,
} from './merge-rules.util';

const item = (label: string, materialDeadline: string | null, frame: string | null = null) => ({
  label,
  materialDeadline: materialDeadline ? new Date(materialDeadline) : null,
  stages: frame ? [{ stageType: ProdItemStageType.FRAME, deadline: new Date(frame) }] : [],
});
const cfg = { windowDays: 3, maxSkus: 5 };

describe('merge-rules.util', () => {
  // 09/12/2026: các phần chưa gom của cùng 1 dòng đơn (tách khi tính ít hơn số bộ) tính 1 SKU trong luật gộp.
  it('2 phần cùng dòng đơn tính 1 SKU: 3 dòng (2 cùng dòng đơn) + tối đa 2 SKU vẫn qua', () => {
    const g = (label: string, key: string | null) => ({ ...item(label, null), groupKey: key });
    const two = { windowDays: 3, maxSkus: 2 };
    expect(checkMergeRules([g('A', '5'), g('A2', '5'), g('B', '6')], two)).toMatchObject({
      ok: true,
      count: 2,
    });
    const r = checkMergeRules([g('A', '5'), g('B', '6'), g('C', null)], two);
    expect(r).toMatchObject({ ok: false, count: 3 });
    expect(r.reason).toContain('Đợt gồm 3 SKU, tối đa 2 SKU');
    expect(mergeSkuCount([g('A', null), g('B', null)])).toBe(2);
  });

  it('mốc cần sắt = hạn mua hàng, không có thì hạn khung, không có cả hai = null', () => {
    expect(ownSteelDeadlineOf(item('A', '2026-11-12', '2026-11-20'))?.toISOString()).toContain(
      '2026-11-12',
    );
    expect(ownSteelDeadlineOf(item('A', null, '2026-11-20'))?.toISOString()).toContain(
      '2026-11-20',
    );
    expect(ownSteelDeadlineOf(item('A', null))).toBeNull();
  });

  // 24/11/2026 (nghiệp vụ): bỏ chặn 'chênh tối đa N ngày' - mốc cách xa vẫn gộp được, chỉ trả độ chênh để màn hiện / xếp ưu tiên.
  it('mốc cần sắt cách xa (ngày 1 với ngày 20) vẫn gộp được, chỉ trả độ chênh', () => {
    const r = checkMergeRules([item('A', '2026-11-01'), item('B', '2026-11-20')], cfg);
    expect(r).toMatchObject({ ok: true, spanDays: 19, reason: null });
    const inv = checkMergeRules([item('A', '2026-11-01'), item('B', '2026-11-20')], cfg, 'invoice');
    expect(inv).toMatchObject({ ok: true, spanDays: 19, reason: null });
  });

  it('SKU chưa có mốc không bị chặn và không làm sai khoảng cách', () => {
    const r = checkMergeRules(
      [item('A', '2026-11-12'), item('X', null), item('B', '2026-11-14')],
      cfg,
    ); // chênh 2 ngày = ngày 1 với ngày 3
    expect(r).toMatchObject({ ok: true, spanDays: 2 });
  });

  it('quá số SKU -> chặn ở đợt; lệnh gộp đang sửa hạn thì không kiểm số SKU', () => {
    const six = ['A', 'B', 'C', 'D', 'E', 'F'].map((l) => item(l, null));
    expect(checkMergeRules(six, cfg).reason).toContain('Đợt gồm 6 SKU, tối đa 5 SKU');
    expect(checkMergeRules(six.slice(0, 3), { windowDays: 3, maxSkus: 2 }).reason).toContain(
      'tối đa 2 SKU',
    );
    expect(checkMergeRules(six, cfg, 'invoice').ok).toBe(true);
  });

  it('nhãn câu báo kèm mã PO - nhiều đơn cùng SKU mới phân biệt được', () => {
    expect(skuLabel('GHE-J55', 'RP-633975')).toBe('GHE-J55 (RP-633975)');
    expect(skuLabel('GHE-J55', null)).toBe('GHE-J55');
  });
});

describe('mergeGroupKeyOf (10/12/2026: cùng mẫu khác màu tính 1 SKU, kể cả khác đơn / khác khách)', () => {
  it('khoá theo mẫu sản phẩm; thiếu mẫu thì theo dòng đơn; thiếu cả hai -> null', () => {
    expect(mergeGroupKeyOf({ mfgProductId: 9n, salesOrderItemId: 1n })).toBe('p9');
    expect(mergeGroupKeyOf({ mfgProductId: null, salesOrderItemId: 1n })).toBe('d1');
    expect(mergeGroupKeyOf({})).toBeNull();
  });

  it('GP-214 / GP-214-2 / GP-214-3 (3 dòng đơn, cùng mẫu) + 1 mẫu khác = 2 SKU, trần 2 vẫn qua', () => {
    const rows = [
      { mfgProductId: 9n, salesOrderItemId: 1n },
      { mfgProductId: 9n, salesOrderItemId: 2n },
      { mfgProductId: 9n, salesOrderItemId: 3n },
      { mfgProductId: 10n, salesOrderItemId: 4n },
    ].map((r, i) => ({
      materialDeadline: null,
      stages: [],
      label: `SKU${i}`,
      groupKey: mergeGroupKeyOf(r),
    }));
    expect(mergeSkuCount(rows)).toBe(2);
    const res = checkMergeRules(rows, { windowDays: 5, maxSkus: 2 });
    expect(res.ok).toBe(true);
    expect(res.count).toBe(2);
    expect(checkMergeRules(rows, { windowDays: 5, maxSkus: 1 }).ok).toBe(false);
  });
});
