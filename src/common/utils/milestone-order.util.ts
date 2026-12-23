import type {
  DeadlineFieldKey,
  DeadlineValues,
} from '../../modules/production-invoices/deadline-changes/deadline-changes.types';
import {
  FINISHED_MATERIAL_DEADLINE_LABEL,
  MATERIAL_DEADLINE_LABEL,
  PROD_ITEM_STAGE_LABEL as STAGE_LABEL,
} from '../constants/prod-item-stage-label.constant';

/**
 * Phần A – Đợt 9 (YC2): cảnh báo THỨ TỰ MỐC của 1 dòng SKU - cùng thứ tự với phép kiểm `MILESTONE_ORDER` ở data-health.checks.ts
 * (Mua VT khung & đan → Bắt đầu Phôi → Phôi → Hàn → Sơn → Khung → Nhập đan → Chuyền kiểm → Bắt đầu đóng gói → Đóng gói → Hạn giao;
 * "Mua VT còn lại" phải trước Bắt đầu đóng gói). Hàm THUẦN, mốc null thì bỏ qua (so với mốc có trước đó gần nhất).
 * Nhãn lấy từ bảng chung `PROD_ITEM_STAGE_LABEL` (22/12/2026).
 */
const CHAIN: { key: DeadlineFieldKey | 'deliveryDeadline'; label: string }[] = [
  { key: 'materialDeadline', label: MATERIAL_DEADLINE_LABEL },
  { key: 'stage.PHOI_START', label: STAGE_LABEL.PHOI_START },
  { key: 'stage.FRAME_PHOI', label: STAGE_LABEL.FRAME_PHOI },
  { key: 'stage.FRAME_HAN', label: STAGE_LABEL.FRAME_HAN },
  // Phú Tài (14/12/2026): khung về trước khi Sơn. SKU không làm ở Phú Tài để trống.
  { key: 'stage.OUTSOURCE_FRAME', label: STAGE_LABEL.OUTSOURCE_FRAME },
  { key: 'stage.FRAME_SON', label: STAGE_LABEL.FRAME_SON },
  { key: 'stage.FRAME', label: STAGE_LABEL.FRAME },
  { key: 'stage.WEAVING', label: STAGE_LABEL.WEAVING },
  // Hàng gỗ/sofa (11/12/2026): lắp xong mới sang chuyền kiểm. SKU sắt để trống 2 mốc này.
  { key: 'stage.ASSEMBLY_START', label: STAGE_LABEL.ASSEMBLY_START },
  { key: 'stage.ASSEMBLY_DONE', label: STAGE_LABEL.ASSEMBLY_DONE },
  { key: 'stage.TRANSFER_CHECK', label: STAGE_LABEL.TRANSFER_CHECK },
  { key: 'stage.PACKAGING_START', label: STAGE_LABEL.PACKAGING_START },
  { key: 'stage.PACKAGING', label: STAGE_LABEL.PACKAGING },
  { key: 'deliveryDeadline', label: 'Hạn giao' },
];

/** 'YYYY-MM-DD' → 'DD/MM'. */
const dm = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;

export type MilestoneOrderValues = DeadlineValues & { deliveryDeadline?: string | null };

/**
 * Mốc ngược thứ tự → câu cảnh báo. 1 mốc sau sớm hơn → "Hàn (12/11) sớm hơn Phôi (13/11)". NHIỀU mốc sau cùng sớm hơn 1 mốc (vd dời Hàn
 * ra sau cả Sơn, Khung, Đóng gói...) → GỘP 1 câu "Hàn (07/12) muộn hơn các mốc sau nó: Sơn (09/11), Khung (09/11), …" (đánh giá Opus: trước
 * đó 1 lần dời ra 7 câu, khó đọc).
 */
export function milestoneOrderWarnings(values: MilestoneOrderValues): string[] {
  const out: string[] = [];
  let prev: { label: string; day: string } | null = null;
  let later: string[] = [];
  const flush = () => {
    if (prev && later.length === 1) out.push(`${later[0]} sớm hơn ${prev.label} (${dm(prev.day)})`);
    else if (prev && later.length > 1) {
      out.push(`${prev.label} (${dm(prev.day)}) muộn hơn các mốc sau nó: ${later.join(', ')}`);
    }
    later = [];
  };
  for (const step of CHAIN) {
    const day = values[step.key] ?? null;
    if (!day) continue;
    if (prev && day < prev.day) {
      later.push(`${step.label} (${dm(day)})`);
      continue;
    }
    // Chỉ nhích "mốc trước" khi không ngược thứ tự: mốc lệch không kéo cả dây chuyền thành cảnh báo dây chuyền.
    flush();
    prev = { label: step.label, day };
  }
  flush();
  const remaining = values.finishedMaterialDeadline ?? null;
  const before = values['stage.PACKAGING_START'] ?? values['stage.PACKAGING'] ?? null;
  if (remaining && before && remaining > before) {
    const beforeLabel = values['stage.PACKAGING_START']
      ? STAGE_LABEL.PACKAGING_START
      : STAGE_LABEL.PACKAGING;
    out.push(
      `${FINISHED_MATERIAL_DEADLINE_LABEL} (${dm(remaining)}) muộn hơn ${beforeLabel} (${dm(before)})`,
    );
  }
  return out;
}
