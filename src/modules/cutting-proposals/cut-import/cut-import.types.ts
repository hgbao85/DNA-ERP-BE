/**
 * Nhập bảng cắt từ tool ngoài (26/12/2026): ERP không tự tính cắt, thống kê Phôi tải file "LENH_CAT…" lên, ERP đọc và kiểm.
 * File này là khuôn dữ liệu chung: phần đọc / kiểm (hàm thuần cùng thư mục), API và giao diện (`services/cut-import-api.ts` ở FE)
 * phải khớp đúng các kiểu dưới đây. FE đọc file Excel thành lưới CHỮ (số cũng là chữ), mọi luật nằm ở BE.
 */

export const CUT_IMPORT_MAX_FILES = 10;
/** Tổng số sheet của mọi file trong 1 lần gửi. */
export const CUT_IMPORT_MAX_SHEETS = 40;
/** Mỗi sheet. */
export const CUT_IMPORT_MAX_ROWS = 500;
export const CUT_IMPORT_MAX_COLS = 200;
export const CUT_IMPORT_MAX_BYTES = 4 * 1024 * 1024;

/** Lệch chiều dài đoạn giữa file và định mức vẫn coi là cùng cỡ (mm), khi chỉ có đúng 1 cỡ gần đó. */
export const CUT_LENGTH_TOLERANCE_MM = 0.5;
/** Cây đặt riêng phải là bội số này (luật xưởng, cố định). */
export const CUT_CUSTOM_LENGTH_STEP_MM = 50;
export const CUT_STOCK_LENGTH_MIN_MM = 500;
export const CUT_STOCK_LENGTH_MAX_MM = 20000;

export type CutMachine = 'LASER' | 'TU_DONG' | 'GAT_GU';

// ---------- Gửi lên ----------

export interface CutImportFileInput {
  /** Khoá do FE đặt, duy nhất trong 1 lần gửi - bỏ bớt file thì chỗ đã sửa của file khác không bị lệch. */
  key: string;
  fileName: string;
  /** `rows[0]` là dòng 1 của sheet, `rows[0][0]` là ô A1. Ô trống = ''. */
  sheets: { name: string; rows: string[][] }[];
}

/** Bảng cắt này dành cho: các dòng SKU chờ lên lệnh, hoặc (nhập lại) lệnh gộp / lệnh của 1 SKU đã có. */
export type CutImportTarget =
  | {
      productionInvoiceItemIds: string[];
      quantities?: { productionInvoiceItemId: string; quantity: number }[];
    }
  | { productionInvoiceId: string }
  | { productionOrderId: string };

/** Chỗ người nhập sửa so với file. */
export interface CutImportEdits {
  /** Chữ loại sắt trong file -> vật tư người nhập chọn (khi file không ghi độ dày). */
  materialChoices?: Record<string, string>;
  /** `CutPatternRow.id` -> số cây. */
  bars?: Record<string, number>;
  /** Đổi dài cây: mọi kiểu của loại sắt đang ghi `fileLengthMm` trong file chuyển sang `stockLengthMm`. */
  lengths?: { materialId: string; fileLengthMm: number; stockLengthMm: number }[];
  /** Loại sắt có nhiều dài cây: dài nào là cây mua (số SAU khi sửa); các dài còn lại là cây lẻ kho Phôi. */
  purchaseLengths?: Record<string, number>;
  /** Lấy đoạn dư từ kho Phôi bù chỗ thiếu. */
  stockUse?: { segmentSpecId: string; qty: number }[];
  /** Đoạn V14 ngắn tool chừa ra: xưởng cắt tay từ phôi dư, không có trong file (quản lý chốt 29/12/2026). */
  manualCut?: { segmentSpecId: string; qty: number }[];
}

export interface CutImportMatchPayload {
  files: CutImportFileInput[];
}

export interface CutImportPreviewPayload {
  target: CutImportTarget;
  workshopId: string;
  files: CutImportFileInput[];
  edits?: CutImportEdits;
}

export interface CutImportSavePayload extends CutImportPreviewPayload {
  /** Mã của bản xem trước người nhập đang nhìn; số liệu đã đổi thì BE trả 409. */
  checkHash: string;
}

// ---------- Đọc 1 file (nội bộ) ----------

export interface ParsedCutSegment {
  cutLengthMm: number;
  count: number;
  /** Ký hiệu trong ô tiêu đề cột: "A1", "B2'", "1A". */
  symbol: string | null;
  /** Tên bộ phận (đoạn sau gạch nối cuối cùng của ô tiêu đề), '' nếu không có. */
  name: string;
  /** Đoạn chốt: tiêu đề có chữ CHỐT, hoặc dài đúng 40 mm. Định mức có cỡ đó thì vẫn tính như đoạn thường. */
  pin: boolean;
  /** Đoạn cắt tay từ cùi / dư: tiêu đề có chữ TẬN DỤNG. Vẫn tính vào nhu cầu như đoạn thường. */
  salvage: boolean;
  /** Tiêu đề có chữ CẮT XÉO: hai đoạn cạnh nhau dùng chung một đường cắt chéo nên chiếm ít hơn chiều dài. */
  miter: boolean;
}

export interface ParsedCutPattern {
  /** Vị trí dòng trong sheet (từ 0), để đặt `CutPatternRow.id`. */
  rowIndex: number;
  patternNo: number;
  /** null = ô "Số cây" trống hoặc không phải số nguyên >= 0. */
  bars: number | null;
  /** Dư /cây ghi trong file; null = ô trống. */
  offcutMm: number | null;
  /** { "<cây/bó>": số bó, "1": số cây lẻ }; null = không có cột SỐ BÓ hoặc không đọc được. */
  bundles: Record<string, number> | null;
  note: string;
  segments: ParsedCutSegment[];
}

export type ParsedCutSheet =
  | { name: string; status: 'SKIPPED' | 'SHEET_BAD' | 'WELD_JOIN' }
  | {
      name: string;
      status: 'OK';
      machine: CutMachine;
      specText: string;
      stockLengthMm: number;
      kerfMm: number;
      trimMm: number;
      patterns: ParsedCutPattern[];
    };

export interface ParsedCutFile {
  key: string;
  fileName: string;
  sheets: ParsedCutSheet[];
  /** Không sheet nào là bảng lệnh cắt (kể cả bảng hỏng). */
  unreadable: boolean;
  /** Tên hàng, số bộ ở ô A2 (khử trùng). Người chạy tool gõ nên chỉ là gợi ý. */
  titles: { name: string; sets: number | null }[];
}

// ---------- Dữ liệu ERP đưa vào hàm kiểm ----------

export interface CutSteel {
  materialId: string;
  /** "Sắt vuông 6zem" */
  name: string;
  /** "15", "13x26", "Ø19" */
  spec: string | null;
}

export interface CutDemandRow {
  materialId: string;
  cutLengthMm: number;
  segmentSpecId: string;
  names: string[];
  need: number;
  /** Đoạn dư chưa ai giữ ở kho Phôi của xưởng đang chọn. */
  stockFree: number;
}

export interface CutCheckContext {
  /** Sắt phần mềm đang dùng. */
  steels: CutSteel[];
  /** Nhu cầu của các mã hàng đang chọn, mỗi (loại sắt, chiều dài) 1 dòng. */
  demand: CutDemandRow[];
  /** Cây chuẩn (mm) riêng theo loại sắt; thiếu khoá thì dùng `defaultStandardLengths`. */
  standardLengthsByMaterial: Record<string, number[]>;
  defaultStandardLengths: number[];
  /** Cây ở kho Phôi của xưởng đang chọn mà bảng này dùng được (mọi dài, kể cả cây chuẩn): chưa ai giữ, hoặc đang giữ cho chính lệnh. */
  oddBars: { materialId: string; stockLengthMm: number; free: number }[];
  /** Nhập lại: cây lệnh đã mua (đã ký chưa về, hoặc đã về đang giữ cho lệnh) theo từng dài. */
  boughtBars: { materialId: string; stockLengthMm: number; bars: number }[];
  bundleFactorsBySpec: Record<string, number[]>;
  /** Dùng khi `bundleFactorsBySpec` rỗng. Bảng có dữ liệu mà thiếu quy cách thì cắt lẻ hết. */
  defaultBundleFactors: number[];
  workshop: { name: string; hasLaser: boolean };
  /** Mã hàng (trong số đang chọn) đã có bảng cắt khác chờ tạo lệnh. */
  draftSkuCodes: string[];
}

export interface CutCheckInput {
  files: CutImportFileInput[];
  edits?: CutImportEdits;
  context: CutCheckContext;
}

// ---------- Kết quả kiểm ----------

export type CutBlockCode =
  | 'FILE_UNREADABLE'
  | 'SHEET_BAD'
  | 'WELD_JOIN'
  | 'FILE_DUPLICATE'
  | 'PATTERN_BAD'
  | 'PATTERN_TOO_LONG'
  | 'STEEL_UNKNOWN'
  | 'STEEL_CHOOSE'
  | 'STEEL_MISSING'
  | 'SEGMENT_SHORT'
  | 'SEGMENT_UNKNOWN'
  | 'LENGTH_RANGE'
  | 'LENGTH_STEP'
  | 'ODD_BAR_SHORT'
  | 'WRONG_ITEM';

export type CutWarningCode =
  | 'STEEL_AUTO'
  | 'PLATE_SKIPPED'
  | 'BUNDLE'
  | 'LENGTH_CUSTOM'
  | 'LENGTH_BOUGHT'
  | 'LENGTH_ROUNDED'
  | 'NO_LASER'
  | 'SEGMENT_EXTRA'
  | 'PIN'
  | 'HAS_DRAFT'
  | 'STOCK_LEFT';

export interface CutIssue<Code extends string = CutBlockCode | CutWarningCode> {
  code: Code;
  /** Câu tiếng Việt hiện thẳng cho người dùng. */
  message: string;
  fileKey?: string;
  sheetName?: string;
  specText?: string;
  materialId?: string;
  cutLengthMm?: number;
  patternId?: string;
}

export interface CutFileSummary {
  key: string;
  fileName: string;
  unreadable: boolean;
  sheets: {
    name: string;
    status: 'OK' | 'SKIPPED' | 'SHEET_BAD' | 'WELD_JOIN';
    machine: CutMachine | null;
    specText: string | null;
    stockLengthMm: number | null;
    /** Tổng số cây ghi trong file. */
    bars: number;
  }[];
}

export interface CutPatternRow {
  /** `<key file>|<vị trí sheet>|<vị trí dòng>`; FE coi là chuỗi không cần hiểu. */
  id: string;
  fileKey: string;
  sheetName: string;
  patternNo: number;
  machine: CutMachine;
  stockLengthMm: number;
  /** Dài cây ghi trong file (khác `stockLengthMm` khi người nhập đã sửa). */
  fileLengthMm: number;
  bars: number;
  barsInFile: number;
  /** Âm = các đoạn không vừa cây. */
  offcutMm: number;
  /** Không vừa cây, hoặc số dư trong file không khớp dài cây. */
  bad: boolean;
  /** Máy laser = null. */
  bundles: Record<string, number> | null;
  note: string;
  counts: { columnKey: string; count: number }[];
}

export interface CutLine {
  materialId: string;
  /** "Sắt vuông 6zem · 15" */
  label: string;
  specTexts: string[];
  /** File không ghi độ dày và người nhập đã chọn: chữ trong file + các loại chọn được, để đổi lại. */
  chosen: { specText: string; materialIds: string[] } | null;
  purchaseLengthMm: number;
  /** Cây mua đứng đầu, rồi tới cây lẻ (nhiều cây trước). */
  lengths: {
    stockLengthMm: number;
    fileLengthsMm: number[];
    bars: number;
    fromStock: boolean;
    /** Chỉ có với cây lẻ. */
    stockFree: number | null;
  }[];
  bars: number;
  barsByMachine: Partial<Record<CutMachine, number>>;
  /** Mọi khúc thừa cuối cây so với tổng dài cây, 2 số lẻ. Chỉ để xem, không so ngưỡng. */
  wastePct: number;
  hasBadPattern: boolean;
  /** Mỗi chi tiết 1 cột như file Excel của tool; đoạn dài đứng trước, cùng dài thì theo ký hiệu. */
  columns: {
    key: string;
    symbol: string | null;
    name: string;
    cutLengthMm: number;
    pin: boolean;
    salvage: boolean;
  }[];
  patterns: CutPatternRow[];
}

export type CutSegmentStatus = 'OK' | 'SHORT' | 'EXTRA' | 'UNKNOWN' | 'PIN';

export interface CutSegmentRow {
  materialId: string;
  label: string;
  cutLengthMm: number;
  /** null với đoạn lạ / đoạn chốt. */
  segmentSpecId: string | null;
  names: string[];
  need: number;
  cut: number;
  /** Số đoạn lấy từ kho Phôi (đã áp `edits.stockUse`). */
  fromStock: number;
  stockFree: number;
  /** Số đoạn khai cắt tay từ phôi dư (đã áp `edits.manualCut`, không quá phần còn thiếu). */
  manualCut: number;
  /** Đoạn cắt xéo xếp lồng: số mm trung bình 1 đoạn chiếm trên cây, chưa kể mạch cắt. Không có = bằng chiều dài đoạn. */
  barMm?: number;
  /** Cỡ này khai cắt tay được: sắt V14, đoạn ngắn, file có loại sắt đó. */
  canCutByHand: boolean;
  /** cut + fromStock + manualCut - need. */
  delta: number;
  status: CutSegmentStatus;
}

export interface CutCheckResult {
  checkHash: string;
  canSave: boolean;
  files: CutFileSummary[];
  blocks: CutIssue<CutBlockCode>[];
  warnings: CutIssue<CutWarningCode>[];
  /** Nhiều cây đứng trước. */
  lines: CutLine[];
  /** Chỗ cần xử lý đứng trước: SHORT, UNKNOWN, EXTRA, PIN, OK. */
  segments: CutSegmentRow[];
  /** Chữ loại sắt trong file chưa ghép được với loại nào. */
  unresolved: { specText: string; candidates: { materialId: string; label: string }[] }[];
  summary: {
    bars: number;
    wastePct: number;
    hasBadPattern: boolean;
    /** Tổng đoạn thiếu; null khi chưa biết (còn loại sắt chưa ghép, hoặc nhầm mã hàng). */
    shortSegments: number | null;
  };
}

// ---------- Tự tìm mã hàng ----------

export interface CutMatchCandidate {
  productionInvoiceItemId: string;
  skuCode: string;
  skuName: string | null;
  /** Số bộ còn chờ lên lệnh. */
  quantity: number;
  /** Khoá đếm mã trong luật gộp (`mergeGroupKeyOf`): cùng mẫu khác màu / khác đơn tính 1. */
  mergeKey: string;
  /** Số đoạn cho 1 BỘ. */
  demandPerSet: { materialId: string; cutLengthMm: number; perSet: number }[];
}

export interface CutMatchInput {
  files: CutImportFileInput[];
  steels: CutSteel[];
  candidates: CutMatchCandidate[];
  /** Số mã tối đa 1 lệnh gộp (Cấu hình). */
  maxSkus: number;
}

export interface CutMatchGroup {
  items: { productionInvoiceItemId: string; quantity: number }[];
  /** SEGMENTS = khớp đúng số đoạn; NAME = theo tên hàng trong file. */
  by: 'SEGMENTS' | 'NAME';
}

export interface CutMatchResult {
  files: CutFileSummary[];
  /** Tối đa 10 nhóm. */
  groups: CutMatchGroup[];
  /** Vị trí nhóm đủ chắc để chọn sẵn; null = người nhập tự chọn. */
  autoPick: number | null;
}

export const CUT_MATCH_MAX_GROUPS = 10;

// ---------- API ngoài phần đọc / kiểm ----------

export interface CutImportStatusDto {
  /** Xưởng đang dùng và nơi lấy bảng cắt của từng xưởng. */
  workshops: { id: string; code: string; name: string; source: 'SOLVER' | 'IMPORT' }[];
  /** Có quyền nhập, và có xưởng trong phạm vi đang nhập bảng cắt từ tool. */
  canImport: boolean;
  /** Số bảng cắt còn phải nhập lại mà tài khoản này nhập được. */
  reimportCount: number;
  /** Số bảng đã nhập còn treo mà tài khoản này thấy: xưởng về ERP tự tính thì vẫn phải mở màn để xem, xoá được. */
  openCount: number;
}

export interface CutImportItemOption {
  productionInvoiceItemId: string;
  skuCode: string;
  skuName: string | null;
  orderCode: string | null;
  /** Số bộ còn chờ lên lệnh. */
  quantity: number;
  /** yyyy-mm-dd. */
  steelNeedDate: string | null;
  /** Có thì không chọn được, vd "Chưa có định mức". */
  blockedReason: string | null;
  hasDraft: boolean;
  mergeKey: string;
}

export interface CutImportReimportOption {
  target: { productionInvoiceId: string } | { productionOrderId: string };
  /** Mã lệnh hiện cho người dùng (số LSX nhà máy nếu có). */
  code: string;
  workshopId: string;
  workshopName: string;
  items: { skuCode: string; skuName: string | null; quantity: number }[];
  reason: string;
  /** ISO. */
  at: string;
  /** Số cây của bảng đang dùng, để người nhập so; null khi lệnh chưa có bảng nào được duyệt. */
  currentBars: number | null;
  /** Phiếu xuất kho đang chờ ký có sắt của lệnh: thủ kho xác nhận hoặc huỷ xong mới nhập lại được. */
  pendingSlips: string[];
}

export interface CutImportOptionsDto {
  /** Chỉ xưởng đang nhập bảng cắt từ tool, trong phạm vi tài khoản. */
  workshops: { id: string; name: string; hasLaser: boolean }[];
  items: CutImportItemOption[];
  reimports: CutImportReimportOption[];
  maxSkus: number;
}

/**
 * WAITING = chờ tạo lệnh; ORDERED = đã lên lệnh / đang dùng; RETURNED = KHSX trả lại; NOT_APPLIED = bảng nhập lại đã lưu nhưng chưa
 * duyệt được (lỗi lúc giữ sắt…), Admin bấm "Tạo lại"; REPLACED = không còn dùng (có bảng khác thay, hoặc đã xoá).
 */
export type CutImportHistoryStatus =
  'WAITING' | 'ORDERED' | 'RETURNED' | 'NOT_APPLIED' | 'REPLACED';

export interface CutImportHistoryRow {
  id: string;
  /** ISO. */
  createdAt: string;
  createdByName: string;
  workshopName: string;
  items: { skuCode: string; skuName: string | null; quantity: number }[];
  fileNames: string[];
  totalBars: number;
  wastePct: number;
  /** Số đoạn cắt thừa so với định mức. */
  extraSegments: number;
  status: CutImportHistoryStatus;
  invoiceCode: string | null;
  returnReason: string | null;
  canDelete: boolean;
}

export interface CutImportSaveResult {
  id: string;
  status: CutImportHistoryStatus;
}

/** Lưu ở `CuttingProposal.importInfo`. */
export interface CutImportInfo {
  fileNames: string[];
  /** Chỗ người nhập đã sửa so với file. */
  changes: {
    kind: 'BARS' | 'LENGTH' | 'STEEL' | 'STOCK_USE' | 'MANUAL_CUT';
    /** Loại sắt, kèm sheet + số kiểu khi sửa số cây. */
    where: string;
    from: string | null;
    to: string;
  }[];
  /** Đoạn chốt trong file: ERP không theo dõi, chỉ ghi chú cho tổ cắt. */
  pins: { materialId: string; cutLengthMm: number; count: number }[];
  /** Số đoạn cắt thừa so với định mức; bảng lưu trước 28/12/2026 không có. */
  extraSegments?: number;
}

/** Số đoạn cắt thừa ghi ở `importInfo` của phương án; phương án ERP tính, bảng cũ = 0. */
export function extraSegmentsOf(importInfo: unknown): number {
  return (importInfo as Pick<CutImportInfo, 'extraSegments'> | null)?.extraSegments ?? 0;
}
