/**
 * Phần A – Đợt 9 (YC2): sửa kế hoạch (mốc) ở mọi giai đoạn + Excel + Sếp duyệt lại - HỢP ĐỒNG dữ liệu BE ⇄ FE (FE chép ở
 * `src/services/deadline-changes-api.ts`). Thiết kế: plan mục 5b.
 *
 * Luật (v8 YC2 2.1–2.4): chỉ sửa NGÀY MỐC (không số lượng, KHÔNG hạn giao với dòng đã duyệt); dòng SKU chưa APPROVED → ghi thẳng như cũ;
 * dòng APPROVED → yêu cầu trong 1 lô chờ Sếp duyệt lại (mốc cũ vẫn chạy tới khi Sếp duyệt); dòng có lệnh Kết thúc / PI huỷ → lỗi; mỗi dòng
 * tối đa 1 yêu cầu PENDING; chỉ KHSX (+ Admin) sửa / tải Excel; Sếp duyệt.
 *
 * Sếp trả lời 4 câu ngày 06/11 (file `docs/cau-hoi-sep-dot-9-sua-ke-hoach-2026-11-05.docx`) - phần 2:
 *  Q9-1 = B: dời 1 mốc SẢN XUẤT thì các mốc sản xuất SAU nó tự dời cùng số ngày (`resolveAutoShift` ở deadline-values.util.ts); 2 mốc Mua VT
 *        và hạn giao không tự dời; KHSX vẫn sửa tay lại từng mốc được.
 *  Q9-2 = B: thứ tự mốc ngược = LỖI, không cho lưu dòng đó (`ORDER_VIOLATION_BLOCKS = true`, cả dòng sửa thẳng).
 *  Q9-3 = ý kiến khác: Excel CHỈ gồm lệnh CHƯA BẮT ĐẦU SẢN XUẤT (chưa cắt phôi) - cả chưa duyệt lẫn đã duyệt mà chưa cắt. Lệnh đã bắt đầu
 *        (lệnh SX `floorStage` ≠ PENDING, QLSX đã bấm "Bắt đầu") KHÔNG được sửa mốc ở mọi đường (form, Excel, Sếp duyệt).
 *  Q9-4 = B: Sếp bỏ chọn từng yêu cầu trong lô (đã làm ở phần 1).
 *
 * Ngày luôn là ngày VN 'YYYY-MM-DD'.
 */
import {
  FINISHED_MATERIAL_DEADLINE_LABEL,
  MATERIAL_DEADLINE_LABEL,
  PROD_ITEM_STAGE_LABEL as STAGE_LABEL,
} from '../../../common/constants/prod-item-stage-label.constant';

/** Q9-2 (Sếp chọn B): true = thứ tự mốc ngược là LỖI (chặn dòng); false = chỉ cảnh báo. */
export const ORDER_VIOLATION_BLOCKS = true;

/**
 * File Kế hoạch SX của KHSX (Quản lý trả lời 9 câu ngày 09/12/2026, file `docs/cau-hoi-tai-file-ke-hoach-sx-2026-12-09.docx` ở repo FE).
 * CHỈ áp cho đường tải file Kế hoạch SX (`planFile`), form "Sửa thời hạn" và file Excel do phần mềm xuất giữ luật 06/11:
 *  Câu 5 = b: mốc sản xuất sau hạn giao KHÔNG chặn dòng, chỉ cảnh báo "Trễ hạn X ngày" (các cặp mốc khác ngược thứ tự vẫn chặn).
 *  Câu 9 = b: file quản lý đã ký coi như đã duyệt - dòng Sếp đã duyệt cũng đổi thẳng, không gom lô chờ Sếp duyệt lại; Sếp nhận thông báo
 *        PLAN_FILE_APPLIED (kèm danh sách lệnh trễ hạn).
 * Hai câu này đổi luật Sếp chốt 06/11 - Sếp đã đồng ý ngày 09/12/2026. Muốn quay về luật cũ thì tắt 2 công tắc dưới.
 */
export const PLAN_FILE_LATE_DELIVERY_WARNS = true;
export const PLAN_FILE_APPROVED_DIRECT = true;

/** Tuỳ chọn kiểm 1 lần lưu: `planFile` = dòng đến từ file Kế hoạch SX của KHSX (xem 2 công tắc trên). */
export interface DeadlineEvaluateOpts {
  planFile?: boolean;
}

/**
 * Các mốc sửa được, ĐÚNG thứ tự cột Excel / form (Phú An). Hạn giao KHÔNG nằm ở đây (2.4).
 * Nhãn lấy từ bảng chung `PROD_ITEM_STAGE_LABEL` (22/12/2026) - không gõ lại chữ ở đây.
 */
export const DEADLINE_FIELDS = [
  { key: 'materialDeadline', label: MATERIAL_DEADLINE_LABEL },
  { key: 'stage.PHOI_START', label: STAGE_LABEL.PHOI_START },
  { key: 'stage.FRAME_PHOI', label: STAGE_LABEL.FRAME_PHOI },
  { key: 'stage.FRAME_HAN', label: STAGE_LABEL.FRAME_HAN },
  // Phú Tài (14/12/2026, câu 3a): ngày xưởng gia công ngoài giao đủ khung về Kho Sơn Phú An. SKU không làm ở Phú Tài để trống.
  { key: 'stage.OUTSOURCE_FRAME', label: STAGE_LABEL.OUTSOURCE_FRAME },
  { key: 'stage.FRAME_SON', label: STAGE_LABEL.FRAME_SON },
  { key: 'stage.FRAME', label: STAGE_LABEL.FRAME },
  { key: 'stage.WEAVING', label: STAGE_LABEL.WEAVING },
  // Hàng gỗ/sofa (11/12/2026): lắp xong mới sang chuyền kiểm. SKU sắt để trống 2 mốc này.
  { key: 'stage.ASSEMBLY_START', label: STAGE_LABEL.ASSEMBLY_START },
  { key: 'stage.ASSEMBLY_DONE', label: STAGE_LABEL.ASSEMBLY_DONE },
  { key: 'stage.TRANSFER_CHECK', label: STAGE_LABEL.TRANSFER_CHECK },
  { key: 'finishedMaterialDeadline', label: FINISHED_MATERIAL_DEADLINE_LABEL },
  { key: 'stage.PACKAGING_START', label: STAGE_LABEL.PACKAGING_START },
  { key: 'stage.PACKAGING', label: STAGE_LABEL.PACKAGING },
] as const;

export type DeadlineFieldKey = (typeof DEADLINE_FIELDS)[number]['key'];
/** Giá trị mốc theo khoá - chỉ chứa khoá có mặt; null = chưa có mốc. */
export type DeadlineValues = Partial<Record<DeadlineFieldKey, string | null>>;

export interface DeadlineFieldChange {
  key: DeadlineFieldKey;
  label: string;
  from: string | null;
  to: string | null;
  /** Q9-1: true = mốc TỰ DỜI theo mốc sản xuất phía trước (không phải ô KHSX gõ). Chỉ bản xem trước Excel gắn; vắng = KHSX gõ. */
  auto?: boolean;
}

export type DeadlineChangeSource = 'MANUAL' | 'EXCEL';
/** Lô: PENDING còn yêu cầu chờ · DECIDED Sếp đã quyết hết (duyệt / từ chối từng yêu cầu) · CANCELLED KHSX huỷ hết. */
export type DeadlineChangeBatchStatus = 'PENDING' | 'DECIDED' | 'CANCELLED';
export type DeadlineChangeRequestStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';

export interface UserRef {
  id: string;
  name: string;
}

export interface DeadlineChangeRequestDto {
  id: string;
  itemId: string;
  piId: string;
  /** Mã lệnh của dòng SKU (số LSX, chưa có thì mã lệnh của PI) - không hiện mã PI. */
  lenhCode: string;
  skuCode: string;
  skuName: string | null;
  quantity: number;
  status: DeadlineChangeRequestStatus;
  oldValues: DeadlineValues;
  newValues: DeadlineValues;
  /** Chỉ các mốc thật sự đổi, theo thứ tự DEADLINE_FIELDS. */
  changes: DeadlineFieldChange[];
  /** Cảnh báo trên giá trị MỚI (vd thứ tự mốc ngược) - tính lúc đọc. */
  warnings: string[];
  /** Lý do khi REJECTED (= decisionNote của lô). */
  rejectReason: string | null;
  /**
   * Q9-3: yêu cầu PENDING mà Sếp KHÔNG duyệt được nữa (tính lúc đọc) - lệnh đã bắt đầu sản xuất (cắt phôi) / Kết thúc / huỷ. Có giá trị → FE
   * khoá ô chọn, chỉ từ chối được (BE `decide` cũng chặn). null = duyệt được (hoặc yêu cầu không còn PENDING).
   */
  blockedReason: string | null;
}

export interface DeadlineChangeBatchDto {
  id: string;
  source: DeadlineChangeSource;
  status: DeadlineChangeBatchStatus;
  requestedBy: UserRef;
  requestedAt: string;
  decidedBy: UserRef | null;
  decidedAt: string | null;
  decisionNote: string | null;
  /** Ghi chú KHSX lúc gửi (vd tên file Excel). */
  note: string | null;
  counts: { total: number; pending: number; approved: number; rejected: number; cancelled: number };
  requests: DeadlineChangeRequestDto[];
}

/** 1 dòng nhập (form hoặc Excel): mốc mới của 1 dòng SKU. `expectedOld` (Excel) = giá trị lúc xuất file - khác hiện tại thì lỗi (V9-1). */
export interface DeadlineEntryInput {
  itemId: string;
  newValues: DeadlineValues;
  expectedOld?: DeadlineValues;
}

export type DeadlineEntryKind = 'APPLY' | 'NEEDS_APPROVAL' | 'NO_CHANGE' | 'ERROR';

export interface DeadlineEntryCheck {
  itemId: string;
  lenhCode: string;
  skuCode: string;
  kind: DeadlineEntryKind;
  changes: DeadlineFieldChange[];
  errors: string[];
  warnings: string[];
  /** Chỉ đường file Kế hoạch SX: dòng Sếp đã duyệt (đổi thẳng theo file đã ký, Câu 9). */
  approved?: boolean;
  /** Chỉ đường file Kế hoạch SX: số ngày mốc sản xuất cuối trễ sau hạn giao (Câu 5); vắng = không trễ. */
  lateDays?: number;
}

/** Kết quả 1 lần lưu (form "Sửa thời hạn" hoặc Xác nhận Excel). */
export interface DeadlineSaveResult {
  /** Dòng ghi thẳng (chưa duyệt). */
  applied: DeadlineEntryCheck[];
  /** Lô chờ Sếp duyệt lại cho các dòng đã duyệt (null = không có dòng nào). */
  batch: DeadlineChangeBatchDto | null;
  /** Dòng bị bỏ vì lỗi (chỉ Excel - form thì lỗi là 400 cả lần). */
  skipped: DeadlineEntryCheck[];
}

/** Sếp quyết 1 lô: yêu cầu có trong `approveRequestIds` → APPROVED (áp mốc), yêu cầu PENDING còn lại → REJECTED (cần `rejectReason`). */
export interface DecideDeadlineBatchInput {
  approveRequestIds: string[];
  rejectReason?: string;
}

/** Trạng thái đổi mốc đang chờ của 1 dòng SKU - gắn vào item trong response PI (`pendingDeadlineChange`). */
export interface PendingDeadlineChangeRef {
  requestId: string;
  batchId: string;
  requestedAt: string;
  changes: DeadlineFieldChange[];
}

/** Lịch sử đổi mốc của 1 dòng SKU (audit + các yêu cầu), mới nhất trước. */
export interface DeadlineHistoryEntry {
  at: string;
  by: UserRef | null;
  /** DIRECT sửa thẳng · REQUESTED gửi chờ Sếp · APPROVED Sếp duyệt (đã áp) · REJECTED Sếp từ chối · CANCELLED KHSX huỷ. */
  kind: 'DIRECT' | 'REQUESTED' | 'APPROVED' | 'REJECTED' | 'CANCELLED';
  source: DeadlineChangeSource | null;
  changes: DeadlineFieldChange[];
  note: string | null;
}

// ─── Excel (`/deadline-plan`) ─────────────────────────────────────────────────────────────────────

/** Q9-3: 'all' = mọi lệnh CHƯA BẮT ĐẦU sản xuất (chưa duyệt + đã duyệt chưa cắt) · 'approved' = chỉ phần đã duyệt chưa cắt. */
export type DeadlinePlanScope = 'all' | 'approved';

export interface DeadlineImportRow extends DeadlineEntryCheck {
  /** Số dòng trong file Excel (dòng tiêu đề = 1). */
  rowNumber: number;
}

export interface DeadlineImportPreview {
  fileName: string;
  /** Số dòng dữ liệu đọc được trong file. */
  totalRows: number;
  counts: { apply: number; needsApproval: number; noChange: number; error: number };
  /** Chỉ dòng có đổi hoặc có lỗi / cảnh báo (dòng NO_CHANGE không cảnh báo thì bỏ). */
  rows: DeadlineImportRow[];
  /** Gửi lại nguyên cho `POST /deadline-plan/commit` (BE kiểm lại hết). Chỉ gồm dòng APPLY + NEEDS_APPROVAL. */
  commitPayload: { fileName: string; items: DeadlineEntryInput[] };
}

// ─── File Kế hoạch SX của KHSX (`/deadline-plan/plan-file`, 09/12/2026) ─────────────────────────────

/**
 * Nội dung file Kế hoạch SX do FE đọc (thư viện xlsx) rồi gửi lên: mỗi sheet là lưới chữ theo dòng (dòng 1 của file = `rows[0]`). FE đổi ô
 * kiểu ngày của Excel thành chữ `dd/mm/yyyy`. Lý do FE đọc: exceljs ở BE không mở được file quản lý gửi (ảnh chữ ký ghi không có tiền tố `xdr:`).
 */
export interface PlanFileInput {
  fileName: string;
  sheets: { name: string; rows: string[][] }[];
}

/** Cột lệch giữa file và phần mềm - chỉ báo, không đổi (Câu 4). */
export interface PlanFileMismatch {
  field: string;
  file: string;
  erp: string;
}

/** 1 dòng SKU trên phần mềm khớp với 1 dòng file. `kind` NO_CHANGE = ngày trong file trùng mốc hiện tại. */
export interface PlanFileItemResult extends DeadlineEntryCheck {
  /** Số LSX của dòng SKU trên phần mềm (`lsxCode`). */
  lsxCode: string;
}

/**
 * Kết quả 1 dòng file: APPLY có ít nhất 1 dòng SKU đổi · NO_CHANGE ngày trùng hết · ERROR lỗi của dòng file hoặc mọi dòng SKU khớp đều lỗi ·
 * NOT_FOUND không thấy lệnh trên phần mềm (Câu 7) · NO_DATES dòng không có ngày nào (vd GP-208).
 */
export type PlanFileRowKind = 'APPLY' | 'NO_CHANGE' | 'ERROR' | 'NOT_FOUND' | 'NO_DATES';

export interface PlanFileRow {
  sheet: string;
  /** Số dòng trong sheet (dòng đầu = 1, như Excel hiện). */
  rowNumber: number;
  /** Chữ ở cột Lệnh của file. */
  lenh: string;
  kind: PlanFileRowKind;
  items: PlanFileItemResult[];
  /** Lỗi của chính dòng file (ngày hỏng, đóng gói trước thu mảnh đủ, lệnh trùng dòng khác, không thấy lệnh). */
  errors: string[];
  /** Ghi chú: ô không có ngày giữ mốc cũ, tìm lệnh bằng mã đã bỏ phần trong ngoặc... */
  notes: string[];
  mismatches: PlanFileMismatch[];
  /** Ngày trong file đã quy ra 'YYYY-MM-DD' (để FE hiện), vắng = ô không có ngày. */
  fileDates: DeadlineValues;
  /** Trễ hạn giao nhiều nhất trong các dòng SKU khớp (ngày); null = không trễ. */
  lateDays: number | null;
}

export interface PlanFileSheetSummary {
  name: string;
  /** Số dòng lệnh đọc được (kể cả hàng gỗ). */
  dataRows: number;
  /** Lý do bỏ qua cả sheet / cột không thấy (null = đọc bình thường). */
  note: string | null;
}

export interface PlanFilePreview {
  fileName: string;
  sheets: PlanFileSheetSummary[];
  counts: {
    rows: number;
    apply: number;
    noChange: number;
    error: number;
    notFound: number;
    noDates: number;
    /** Dòng hàng gỗ bỏ qua (Câu 7.1). */
    wood: number;
    /** Dòng có trễ hạn giao (theo hạn trên phần mềm, Câu 5.1). */
    late: number;
    /** Số dòng SKU sẽ đổi khi Xác nhận. */
    skuApply: number;
  };
  /** Mã lệnh của dòng hàng gỗ đã bỏ qua. */
  woodLenh: string[];
  /** Mọi dòng lệnh trừ hàng gỗ, theo thứ tự sheet → dòng. */
  rows: PlanFileRow[];
  /** Gửi lại nguyên cho `POST /deadline-plan/plan-file/commit` (BE kiểm lại hết). Chỉ gồm dòng SKU APPLY. */
  commitPayload: { fileName: string; items: DeadlineEntryInput[] };
}
