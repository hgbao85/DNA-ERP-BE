/**
 * Phản hồi `GET /production-invoices/:id/approval-preview` (việc 1 gói màn Sếp, API-1): vật tư ngoài sắt phải mua thêm NẾU Giám đốc
 * duyệt lệnh. Không có trường giá / tiền / nhà cung cấp (AC-1.5).
 */
export type ApprovalPreviewSource = 'TIEU_HAO' | 'VAT_TU_TP' | 'TON_CHUNG';

export interface ApprovalPreviewRowDto {
  materialId: string;
  materialCode: string;
  materialName: string;
  /** Quy cách riêng của dòng mua (nệm) hoặc quy cách của vật tư; null nếu không có. */
  spec: string | null;
  unit: string;
  warehouseName: string;
  source: ApprovalPreviewSource;
  /** Cần (chưa tính hao mua). */
  needQty: number;
  /** Có thể dùng (tồn khả dụng + phần lệnh đã xuất + hàng đang chuyển / đang về). */
  availableQty: number;
  /** Mua thêm nếu duyệt (> 0). */
  buyQty: number;
  /** Luôn true: số ước tính, tồn có thể đổi trước khi duyệt. */
  estimate: boolean;
  skuCodes: string[];
  /** Mã lệnh khác đang chờ Giám đốc duyệt cùng dùng vật tư này (chưa trừ trong số trên - mỗi lệnh tính riêng). */
  otherPendingLenhCodes: string[];
  /** Ghi chú hiển thị cho dòng (vd tồn chung: Cần / Có thể dùng là số của cả xưởng); null = không có. */
  note: string | null;
}

export interface ApprovalPreviewErrorDto {
  skuCode: string | null;
  source: ApprovalPreviewSource | null;
  message: string;
}

export interface ApprovalPreviewResponse {
  piId: string;
  /** Mã lệnh hiển thị (số LSX, đợt gộp nối " + "). */
  displayCode: string;
  computedAt: string;
  /** Có câu khi lệnh vừa đổi xưởng (cờ cần kiểm lại phương án cắt): vật tư tính theo xưởng hiện tại. */
  recheckWorkshopNote: string | null;
  nonSteel: {
    rows: ApprovalPreviewRowDto[];
    errors: ApprovalPreviewErrorDto[];
    allEnough: boolean;
  };
}
