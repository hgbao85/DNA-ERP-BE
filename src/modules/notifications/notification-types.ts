import { MfgRole } from '../../generated/prisma/client';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../common/constants/roles.constant';
import { CUT_SCREEN_NAME } from '../cutting-proposals/cut-import/cut-plan-source.util';

/**
 * Tiêu chí chọn người nhận cho 1 lần `NotificationsService.emit()` -
 * `RecipientResolverService.resolve()` dịch tiêu chí này sang danh sách userId cụ thể. Nhiều tiêu
 * chí trong CÙNG 1 criteria là HỢP (OR) - vd `{ roles: [...], warehouseIds: [...] }` gộp cả 2 nhóm
 * lại, không phải AND.
 */
export interface RecipientCriteria {
  /** Role name (`Role.name`, khớp `BUSINESS_ROLES`) - user có role qua UserRole. */
  roles?: string[];
  /** `User.mfgRole` - vai trò sàn xưởng không có Role riêng (Phôi/Hàn/Sơn/KCS/Spec...). */
  mfgRoles?: MfgRole[];
  /** `User.warehouseScope` - báo đúng kho liên quan (vd theo `Material.warehouseId`). */
  warehouseIds?: string[];
  /** true = mỗi mã trong `warehouseIds` là GỐC của 1 nhóm kho (vd 'phoi-son-han' gồm cả 'phoi-son-han-han-pa'...) - báo mọi kho
   *  trong nhóm. Đợt 7: chia 9 kho thì thủ kho Hàn/Sơn/Phước An gắn mã kho riêng, thông báo "cho cả xưởng" phải tới họ. */
  warehouseFamilies?: boolean;
  /** Nếu có: nhóm `warehouseIds` CHỈ gồm user thuộc kho đó VÀ có 1 trong các role này (tránh báo cho Mua
   *  hàng/tổ sản xuất chỉ vì họ cũng có `warehouseScope`). */
  warehouseScopeRoles?: string[];
  /** Nếu có: loại khỏi nhóm `warehouseIds` user có 1 trong các role này. Cần vì Mua hàng cùng kho thường GIỮ CẢ
   *  role WAREHOUSE_STAFF (dữ liệu thật: muapsh/muatp/muavttp) nhưng bị khoá vào phân hệ `purchasing`, không mở
   *  được màn kho - báo họ chỉ tạo thông báo bấm không đi đâu. */
  warehouseScopeExcludeRoles?: string[];
  /** Loại KHỎI TOÀN BỘ kết quả những user có 1 trong các role này (áp sau khi gộp mọi nhóm). Dùng khi 1 nhóm role rộng
   *  (vd WAREHOUSE_STAFF) bị Mua hàng giữ chung nhưng họ không làm việc ở màn đích. */
  excludeRoles?: string[];
  /** Chỉ định đích danh (vd người đã tạo phiếu, để báo kết quả duyệt/từ chối cho đúng họ). */
  userIds?: string[];
  /** Mọi user active/chưa xoá - dùng cho ANNOUNCEMENT audience=ALL. */
  allActiveUsers?: boolean;
}

export type NotificationCategoryValue =
  'ANNOUNCEMENT' | 'ACTION_REQUIRED' | 'RESULT' | 'ALERT' | 'INFO';
export type NotificationSeverityValue = 'INFO' | 'SUCCESS' | 'WARNING' | 'CRITICAL';

/** FE dựng URL từ đây (BE không biết cấu trúc route FE - mục 6.2 changelog 2026-09-25). Index
 *  signature vì đây là dữ liệu lưu thẳng vào cột JSONB `Notification.link` (Prisma.InputJsonValue
 *  đòi hỏi kiểu object phải "trông giống JSON", không chấp nhận interface đóng). */
export interface NotificationLinkTarget {
  module: string;
  page: string;
  params?: Record<string, string | number | null>;
}

export interface NotificationLink {
  module: string;
  page: string;
  params?: Record<string, string | number | null>;
  /** Link thay thế khi người nhận KHÔNG mở được `module` chính (mỗi người chỉ vào 1 phân hệ, vd KHSX ở
   *  `production_plan` còn QLSX ở `production`): FE chọn cái đầu tiên mà người dùng mở được. */
  alternatives?: NotificationLinkTarget[];
  [key: string]: unknown;
}

export interface NotificationTypeDef<P> {
  category: NotificationCategoryValue;
  severity: NotificationSeverityValue;
  /** `Notification.entityType` - dùng để `resolve()` tự đóng ACTION_REQUIRED khi đối tượng rời
   *  trạng thái cần xử lý. */
  entityType: string;
  title: (params: P) => string;
  message: (params: P) => string;
  link?: (params: P) => NotificationLink | null;
  recipients: (params: P) => RecipientCriteria;
  /** Mặc định false: loại `actorId` (người gây ra sự kiện) khỏi người nhận - báo cho chính người
   *  vừa thao tác là thừa (nguyên tắc #2, mục 4 changelog 2026-09-25). */
  notifyActor?: boolean;
  /** Loại tin "để biết" của Giám đốc (gói màn Sếp 10/12/2026): `emit()` KHÔNG gửi lẻ cho tài khoản BOSS không có mfgRole
   *  (`findBossDigestRecipientIds`) mà ghi vào hàng chờ tin sáng (`enqueueBossDigestItem`); người nhận khác giữ nguyên. Tài
   *  khoản BOSS có mfgRole vẫn nhận tin lẻ. Chỉ dùng cho loại không phải chờ duyệt, không phải CRITICAL. */
  bossDigest?: boolean;
}

/** Báo vượt tồn đoạn của 1 đợt Hàn / Sơn (SEGMENT_OVERAGE_REPORTED). */
export interface SegmentOverageNotificationParams {
  piCode: string;
  pieceCode: string;
  stageLabel: string;
  shortageQty: number;
  extraQty: number;
  rework: boolean;
}

/** QLSX mở chặn giao nhận giữa tổ (STAGE_HANDOVER_OVERRIDE, 24/11/2026). */
export interface StageHandoverOverrideNotificationParams {
  piCode: string;
  stageLabel: string;
  /** Mảnh (SKU) hoặc loại sắt được mở - đã là tên hiển thị, vd "PB mảnh đan, SKU PB-SP1" / "sắt Sắt hộp 6zem" (không ngoặc, không mã SAT). */
  target: string;
  qty: number;
  /** 'mảnh' | 'mm' */
  unit: string;
  reason: string;
}

/** Đợt chuyền kiểm công nhân báo qua QR chờ KCS chuyền kiểm (TRANSFER_CHECK_BATCH_TO_KCS, 24/11/2026). */
export interface TransferCheckBatchNotificationParams {
  lenhCode: string;
  sku: string;
  pieceName: string;
  passedQty: number;
  defectQty: number;
}

/** Thủ kho Thành phẩm huỷ lần báo đóng gói (PACKING_REPORT_CANCELLED, 24/11/2026). */
export interface PackingReportCancelledNotificationParams {
  lenhCode: string;
  sku: string;
  qty: number;
  workerId: string;
  workerName: string;
  reason: string;
}

/** Công nhân Sơn báo thiếu 1 pallet (PALLET_SHORT_REPORTED, 24/11/2026). */
export interface PalletShortNotificationParams {
  palletCode: string;
  lenhCode: string;
  sku: string;
  pieceName: string;
  /** Số thủ kho Sơn đã xếp. */
  loadQty: number;
  /** Số công nhân báo Sơn xong. */
  paintedQty: number;
  reason: string;
  /** Kho Sơn của pallet (người nhận, không hiển thị). */
  warehouseCode: string;
}

/** Params cho type cắt sắt duy nhất còn lại - chỉ
 *  CuttingProposalsService.notifyProductionManagers() gọi tới. `entityId` truyền riêng ở lệnh gọi
 *  emit() (không phải field render). */
export interface CuttingProposalNotificationParams {
  poNumber: string;
  proposalId: string;
}

/** Params cho CUTTING_WASTE_DEFAULT_CHANGED - KHSX đổi ngưỡng hao hụt mặc định cắt sắt. */
export interface CuttingWasteDefaultChangedParams {
  actorName: string;
  previous: number;
  next: number;
  reason?: string;
}

/** Params cho 2 type "Solve trước" (CUTTING_SOLVE_DONE/CUTTING_SOLVE_FAILED) - báo đích danh người
 *  bấm Tính (`requestedById`), không báo theo role. `label` = mã SKU của tổ hợp đã tính. */
export interface CuttingSolveNotificationParams {
  label: string;
  proposalId: string;
  requestedById: string;
  /** Tóm tắt kết quả (DONE), vd "Tổng 387 cây, hao hụt 0.8%". */
  summary?: string;
  /** Lý do chưa dùng được (FAILED). */
  reason?: string;
  /** Báo kèm thêm các user này (FAILED của lượt tính lại theo xưởng: người bấm tính lại; 23/12/2026). */
  alsoNotifyIds?: string[];
  /** Bảng cắt nhập từ tool, không phải ERP tính (26/12/2026). */
  imported?: boolean;
}

/** Lệnh cần nhập lại bảng cắt (26/12/2026). */
export interface CutReimportNotificationParams {
  piCode: string;
  reason: string;
  /** Thống kê có tổ Phôi của xưởng đó. */
  statsUserIds?: string[];
}

// KHÔNG gắn `link` cho type cắt sắt dưới đây (sửa 2026-09-25, lần 2 - phát hiện qua câu hỏi
// "solve fail thì sao lại hiện thông báo bên màn QLSX" khi live-test): lúc đầu gắn
// `module: 'production', page: 'lenh-sx'` tưởng là "chỗ QLSX thấy PO này", nhưng đọc kỹ
// `CuttingProposalsController.requestProposal()` thì "lần tính đầu tiên tự động chạy ngầm KHI SẾP
// DUYỆT PI ITEM" - tức là bất kể tính xong/thất bại, PO/PI trong thông báo NÀY LUÔN ĐÃ RA KHỎI
// hàng đợi "Xử lý lệnh sản xuất" (lọc theo status WAITING_QLSX) TỪ TRƯỚC KHI cutting-proposal tồn
// tại - trỏ vào đó chỉ cho QLSX thấy 1 danh sách PI HOÀN TOÀN KHÔNG LIÊN QUAN. Tệ hơn: kể cả đúng
// màn cũng chưa có nút Duyệt/Từ chối cho riêng 1 CuttingProposal (duyệt tay vẫn chỉ gọi thẳng API,
// xem comment đầu cutting-proposals-api.ts bên FE - "chưa có UI"). Trỏ tới 1 màn không liên quan +
// không có hành động nào để làm GÂY HIỂU LẦM hơn là không có link - bỏ hẳn, để title/message (đã
// đủ thông tin: mã PO, lý do) tự đứng một mình. `proposalId` vẫn giữ trong `data` (không phải
// `link`) để dùng khi FE có màn chi tiết CuttingProposal thật.
const cuttingProposalRecipients = (): RecipientCriteria => ({
  roles: [BUSINESS_ROLES.PRODUCTION_MANAGER],
});

/** Params dùng chung cho 9 type SKU/định mức (Phase 3a, mục 7.1 changelog 2026-09-25) - chỉ
 *  SkusService gọi tới. `entityId` (planFormId) truyền riêng ở lệnh gọi emit(), không phải field
 *  render. `hasSalesOrder` chỉ SKU_APPROVED/SKU_REJECTED_BY_BOSS dùng (mở rộng recipients sang
 *  SALES_STAFF khi SKU có gắn đơn hàng - xem ghi chú tại 2 type đó). */
export interface SkuNotificationParams {
  factoryCode: string;
  productName: string;
  reason?: string;
  hasSalesOrder?: boolean;
  /** SKU_REOPEN_CANCELLED: nhánh bị huỷ sửa lại ("Định mức mảnh" / "Định mức chi tiết"); thiếu thì ghi chung "Định mức". */
  trackLabel?: string;
  /** SKU_REOPEN_CANCELLED: chỉ huỷ 1 nhánh, nhánh này (nhãn) vẫn còn bản sửa. */
  otherTrackLabel?: string;
  /** SKU_REOPEN_CANCELLED: true = chỉ báo KHSX (bản sửa mới ở bước KHSX duyệt, chưa tới Sếp). */
  skipBoss?: boolean;
}

const skuLabel = (p: SkuNotificationParams) => `${p.factoryCode} – ${p.productName}`;

// Link module 'production' page 'setup' PHỤC VỤ CẢ 2 role Spec (Sắt/Chi tiết) - MfgApp.tsx tự
// chọn đúng SpecSteelPage/SpecDetailQuotaPage theo user.mfgRole khi vào tab 'setup' (không cần
// phân biệt ở link). Chưa deep-link tới đúng SKU (SpecSteelPage/SpecDetailQuotaPage chưa đọc
// query param để mở đúng dòng) - mở đúng MÀN đã là cải thiện thật so với không có link nào (khác
// hẳn ca cắt sắt ở mục 12.6: màn ở đây CÓ hành động thật để làm - nhập định mức).
const specSetupLink = () => ({ module: 'production', page: 'setup' });
// Link module 'production_plan' page 'duyet-sku' (SKUReviewPage) - nơi KHSX duyệt/trả định mức
// và forward sang Sếp (approve-parts/approve-detail).
/** Người nhận thông báo trạng thái xưởng: các tổ làm theo lệnh (Phôi/Hàn/Sơn/KCS) + thủ kho 3 kho vật lý. Thủ kho xác định theo
 *  `warehouseScope` (không theo role WAREHOUSE_STAFF đơn thuần: dữ liệu demo cho cả khsx/sales giữ role này) và loại Mua hàng. */
const floorStageRecipients = (p?: { warehouseCodes?: string[] }): RecipientCriteria => ({
  roles: [
    BUSINESS_ROLES.PHOI_STAFF,
    BUSINESS_ROLES.HAN_STAFF,
    BUSINESS_ROLES.SON_STAFF,
    BUSINESS_ROLES.KCS_STAFF,
  ],
  // 05/12/2026 (E08): nơi phát truyền `warehouseCodes` (kho Phôi/Hàn/Sơn của xưởng lệnh + kho nhận thành phẩm) thì chỉ thủ kho các
  // kho đó nhận (mã kho đúng từng kho, không mở rộng theo nhóm); không có thì giữ như cũ (cả 3 nhóm kho).
  ...(p?.warehouseCodes?.length
    ? { warehouseIds: p.warehouseCodes, warehouseFamilies: false }
    : { warehouseIds: ['phoi-son-han', 'vat-tu-tp', 'thanh-pham'], warehouseFamilies: true }),
  warehouseScopeRoles: [BUSINESS_ROLES.WAREHOUSE_STAFF],
  warehouseScopeExcludeRoles: [BUSINESS_ROLES.PURCHASER],
  excludeRoles: [BUSINESS_ROLES.PURCHASER],
});

const khsxReviewLink = () => ({ module: 'production_plan', page: 'duyet-sku' });

const skuNeedsQuotaRecipients = (role: string) => (): RecipientCriteria => ({ roles: [role] });

/** Params dùng chung cho 6 type PI (mục 7.2, Phase 3a) - `entityId` (piId hoặc itemId, tuỳ type)
 *  truyền riêng ở lệnh gọi emit(). `count` = số SKU (item) liên quan tới đúng lần emit đó - với 2
 *  type ACTION_REQUIRED (`PI_SENT_TO_QLSX`/`PI_SENT_TO_BOSS`) đây là TỔNG số SKU đang chờ (cộng
 *  dồn qua dedupe, không phải số SKU của riêng lần gọi này) để khớp đúng nghĩa "n SKU chờ duyệt". */
export interface PiNotificationParams {
  /** PRESOLVED_CUTTING_APPROVE_FAILED: bảng mới không thay được bảng đang dùng, vì sao. Vắng = lệnh chưa có bảng nào. */
  oldPlanKeptReason?: string;
  /** PRESOLVED_CUTTING_APPROVE_FAILED: bảng mới do thống kê nhập từ tool, không phải ERP tính. */
  importedPlan?: boolean;
  piCode: string;
  count: number;
  reason?: string;
  errorMessage?: string;
  /** Lượt mua gộp tồn chung lỗi: làm bù bằng nút "Tính mua tồn chung", không phải "Tạo lại". */
  sharedPoolOnly?: boolean;
  /** 26/12/2026: lệnh đã huỷ mà chưa đóng xong dòng mua - làm bù bằng nút "Đóng nốt dòng mua". */
  cancelledInvoice?: boolean;
  /** 28/12/2026: xưởng của lệnh đang nhập bảng cắt từ tool - lệnh bị từ chối thì SKU chờ nhập lại bảng cắt. */
  imported?: boolean;
  /** 26/12/2026: lệnh do KHSX gửi thẳng Sếp (không qua QLSX). */
  sentByPlanner?: boolean;
  /** 05/12/2026 (E05): mã PI thật khi `piCode` đã là số LSX (lệnh bị xoá trước khi emit nên withLenhCode không tra được). */
  piRawCode?: string;
}

/** Mua gộp tồn chung là của cả xưởng: 1 tin chung, nút "Tính mua tồn chung" chạy xong thì đóng. */
export const SHARED_POOL_PURCHASE_FAILED_KEY = 'NON_STEEL_PURCHASE_FAILED:shared-pool';

const piLabel = (p: PiNotificationParams) => `${p.piCode}: ${p.count} SKU`;

/** Lý do người dùng gõ, đưa vào câu "Lý do: <...>." - bỏ dấu chấm / chấm than cuối để không ra "..". */
function reasonText(reason: string | null | undefined): string {
  const t = (reason ?? '').trim().replace(/[.!?…]+$/u, '');
  return t || 'không nêu lý do';
}

/** 05/12/2026 (E04): tên vật tư để hiện trong câu - có `materialName` thì dùng, tin cũ trong DB chỉ có mã thì giữ mã. */
function matName(p: { materialName?: string; materialCode?: string }): string {
  return p.materialName ?? p.materialCode ?? 'Vật tư';
}

/** 05/12/2026 (E04): " cây" / " kg"... (có dấu cách đầu) - `unitLabel` (đã tính đúng sắt cây) ưu tiên hơn `unit` cấu hình; rỗng khi không có. */
function unitSuffix(p: { unitLabel?: string; unit?: string }): string {
  const u = p.unitLabel ?? p.unit;
  return u ? ` ${u}` : '';
}

/** 05/12/2026 (E05): mã PI thật để dựng link focus. Tin mà nơi phát đã truyền sẵn số LSX vào `piCode` thì truyền thêm `piRawCode`. */
function rawPiCode(p: { piCode: string; piRawCode?: string }): string {
  return p.piRawCode ?? p.piCode;
}

/** Tên kho đứng sau chữ "Kho" trong câu: không thêm "Kho" nếu tên kho đã bắt đầu bằng "Kho" (như workshopLabel với "Xưởng"). */
export function khoLabel(name: string | null | undefined): string {
  const t = name?.trim();
  if (!t) return 'Kho';
  return /^kho(\s|$)/i.test(t) ? t : `Kho ${t}`;
}

/** Params dùng chung cho 4 type Đề xuất mua (mục 7.4, Phase 3a) - `entityId` = purchaseProposalId
 *  (chuỗi). `piCode` lấy từ `PurchaseProposal.productionInvoiceId` (khi có) - 3 nguồn tạo đề xuất
 *  (cắt sắt/PieceMaterialYield/tiêu hao) đều ghim field này (mục 7.4 changelog) nên đủ dùng, không
 *  cần dựng lại chuỗi `cuttingProposal -> productionOrder -> productionInvoiceItem` phức tạp như
 *  `PurchaseProposalsService.toResponseDto()` - fallback `#{id}` cho ca hiếm chưa ghim PI nào. */
export interface PurchaseProposalNotificationParams {
  piCode: string;
  count: number;
  materialCode?: string;
  qty?: number;
  unit?: string;
  /** Chỉ `PURCHASE_PROPOSAL_READY_TO_RECEIVE`: kho nhận hàng của các vật tư vừa được Sếp duyệt mua. */
  warehouseCodes?: string[];
  /** Chỉ `PURCHASE_PROPOSAL_CREATED`: người mua được giao các vật tư còn chờ (Material.buyerId). Vắng = báo mọi Mua hàng. */
  buyerIds?: string[];
  /** 05/12/2026 (E04): tên vật tư + đơn vị hiển thị (sắt cây = "cây"). Thiếu ở tin cũ thì dùng `materialCode` / `unit`. */
  materialName?: string;
  unitLabel?: string;
  /** 05/12/2026 (E03), chỉ `PURCHASE_PROPOSAL_ITEM_RECEIVED`: số dòng của lệnh đã nhận trong ngày (tin gộp theo lệnh + ngày). */
  linesToday?: number;
  /** 05/12/2026 (E05): mã PI thật khi `piCode` đã là số LSX (dùng cho link). */
  piRawCode?: string;
}

/** `PURCHASE_RECEIPT_REJECTED` (Đợt 5d). */
export interface PurchaseReceiptRejectedParams {
  materialCode: string;
  materialName?: string;
  unitLabel?: string;
  unit?: string;
  deliveredQty: number;
  reason: string;
  /** "Kim Phát – Số 52/2026" */
  orderCode?: string;
  buyerIds: string[];
}

/** Kho nhận vượt số còn lại của đơn (Đợt 5e, bản v8 4.12). */
export interface PurchaseOverReceivedParams {
  materialCode: string;
  materialName?: string;
  unitLabel?: string;
  unit?: string;
  receivedQty: number;
  overQty: number;
  reason: string;
  /** "Kim Phát – Số 52/2026" */
  orderCode?: string;
  buyerIds: string[];
}

/** Nhu cầu 1 vật tư giảm làm số cần mua tính lại thấp hơn số người mua đã nhập - phần mềm bỏ số người mua nhập, người mua nhập lại. */
export interface PurchaseOrderQtyResetParams {
  piCode: string;
  materialCode: string;
  materialName?: string;
  unitLabel?: string;
  unit?: string;
  /** Số mua người mua đã nhập (bị bỏ). */
  oldOrderQty: number;
  /** Số cần mua mới tính. */
  newBuyQty: number;
  /** Dòng đang "đã gửi chờ ký" (phiếu đã in): phiếu cần in lại. */
  slipPrinted: boolean;
  buyerIds: string[];
}

/** Nhu cầu 1 vật tư của lệnh tính lại GIẢM xuống dưới số đã có phiếu Giám đốc ký (nghiệp vụ chốt 07/11, câu 2b). */
export interface PurchaseDemandDroppedParams {
  piCode: string;
  materialCode: string;
  materialName?: string;
  unitLabel?: string;
  unit?: string;
  /** Nhu cầu mới sau khi tính lại. */
  neededQty: number;
  /** Số đã chốt mua (phiếu đã ký). */
  signedQty: number;
  /** Từng quy cách nệm, để lượt tính sau biết tin còn đúng không. */
  drops?: {
    spec?: string | null;
    neededQty: number;
    signedQty: number;
    lines?: { id: string; need: number }[];
  }[];
  buyerIds: string[];
}

/** Trạng thái xưởng của 1 lệnh sản xuất (ProductionOrder.floorStage) - QLSX Bắt đầu/Tạm dừng/Tiếp tục/Kết thúc. */
export interface FloorStageNotificationParams {
  piCode: string;
  poNumber: string;
  /** 05/12/2026 (E08): mã kho Phôi + Hàn + Sơn của xưởng lệnh + kho nhận thành phẩm - có thì chỉ thủ kho các kho này nhận
   *  (thiếu = như cũ: thủ kho mọi kho Phôi/Hàn/Sơn/vật tư TP/thành phẩm). */
  warehouseCodes?: string[];
  piRawCode?: string;
}

/** Mốc kế hoạch của 1 dòng SKU trong lệnh sản xuất bị đổi ("Sửa thời hạn"). Người nhận do service tính (theo mốc nào
 *  đổi) rồi truyền qua `roles`/`warehouseIds` - type không tự đoán được. */
export interface PiDeadlineChangedNotificationParams {
  piCode: string;
  factoryCode: string;
  /** Mỗi phần tử 1 mốc đổi, vd "Hàn: 10/10/2026 → 15/10/2026". */
  changes: string[];
  roles: string[];
  warehouseIds: string[];
  /** Phần A – Đợt 9: ghi chú đứng đầu nội dung, vd "Sếp đã duyệt". */
  note?: string;
  /** 05/12/2026 (E08): người mua CÓ vật tư trong lệnh. Có (không rỗng) thì thay cho cả vai Mua hàng ở `roles`. */
  buyerIds?: string[];
  piRawCode?: string;
}

// ─── Phần A – Đợt 9 (YC2): sửa kế hoạch (mốc) ở mọi giai đoạn + Sếp duyệt lại ──────────────────────────────────────────
/** KHSX gửi lô đổi mốc của lệnh đã duyệt chờ Sếp duyệt lại. `lenhCodes` = mã lệnh (số LSX) của các SKU trong lô. */
export interface DeadlineChangePendingNotificationParams {
  skuCount: number;
  lenhCodes: string[];
  requestedByName: string;
  source: 'MANUAL' | 'EXCEL';
}

/** Sếp quyết xong 1 lô - báo người gửi (KHSX). */
export interface DeadlineChangeDecidedNotificationParams {
  total: number;
  approved: number;
  rejected: number;
  /** Lý do từ chối (khi có yêu cầu bị từ chối). */
  reason?: string;
  requestedById: string;
}

// ─── Huỷ lệnh theo SKU - đợt 1 (23/11/2026) ────────────────────────────────────────────────────────────────────────────
/** KHSX đề nghị huỷ 1 SKU của lệnh đã duyệt - chờ Sếp. */
export interface PoCancelPendingNotificationParams {
  lenhCode: string;
  factoryCode: string;
  requestedByName: string;
  reason: string;
}

/** Sếp quyết đề nghị huỷ - báo KHSX người đề nghị. */
export interface PoCancelDecidedNotificationParams {
  lenhCode: string;
  factoryCode: string;
  approved: boolean;
  note?: string;
  requestedById: string;
}

/** SKU đã huỷ - báo QLSX (dừng xưởng) + KHSX + Mua hàng (dòng đã ký NCC: liên hệ bớt hoặc nhận về tồn chung). */
export interface PoCancelledNotificationParams {
  lenhCode: string;
  factoryCode: string;
  reason: string;
  /** Số dòng mua đã ký NCC của lệnh còn chờ hàng về (người mua phải liên hệ NCC). */
  signedLineCount: number;
}

/** 01/12/2026: Sếp duyệt huỷ lệnh - báo Sales (cả vai SALES_STAFF, đơn bán không lưu người tạo). */
export interface PoCancelledSalesNotificationParams {
  salesOrderCode: string;
  factoryCode: string;
  lenhCode: string;
  quantity: number;
  /** Lý do KHSX đề nghị huỷ. */
  reason: string;
  /** Ghi chú của Sếp khi duyệt (nếu có). */
  note?: string;
}

export interface PoCancelReplanKeptNotificationParams {
  lenhCode: string;
  reason: string;
}

/** Nghiệp vụ 28/11 (phương án a): thủ kho Phôi đếm thiếu cây tổ cắt trả về - phần chênh vẫn tính còn ở tổ, QLSX đi tìm. */
export interface SteelReturnShortNotificationParams {
  lenhCode: string;
  factoryCode: string;
  materialCode: string;
  materialName?: string;
  lengthMm: number;
  recordedBars: number;
  countedBars: number;
}

/** Phiếu chuyển hàng đã đóng gói giữa 2 kho thành phẩm (22/12/2026). */
export interface PackedTransferNotificationParams {
  slipCode: string;
  factoryCode: string;
  qty: number;
  targetLenhCode: string;
  fromWarehouseName: string;
  toWarehouseName: string;
}

const deadlineChangeCodes = (codes: string[]) =>
  codes.slice(0, 3).join(', ') + (codes.length > 3 ? '…' : '');

/** KHSX áp file Kế hoạch SX đã ký (09/12/2026, Câu 5 + 9): đổi thẳng cả lệnh đã duyệt - báo Sếp, kèm lệnh trễ hạn giao. */
export interface PlanFileAppliedNotificationParams {
  fileName: string;
  actorName: string;
  lenhCount: number;
  skuCount: number;
  /** Lệnh có mốc sản xuất sau hạn giao, số ngày trễ nhiều nhất của lệnh. */
  late: { lenhCode: string; days: number }[];
}

const PLAN_FILE_LATE_SHOWN = 10;

/** Phase 3b, nhóm 7.5-i (Sắt → Phôi → KCS). */
export interface SteelIssueNotificationParams {
  piCode: string;
  materialCode: string;
  barCount: number;
  /** 05/12/2026 (E04): 1 phiếu xuất sắt = 1 tin. Có `lines` thì câu liệt kê từng loại sắt; thiếu thì dùng `materialCode` + `barCount`. */
  lines?: Array<{ materialName?: string; materialCode?: string; qty: number; unitLabel?: string }>;
  /** Mã phiếu xuất (XK-...) để đứng đầu câu. Tuỳ chọn. */
  slipCode?: string;
  materialName?: string;
  /** 07/12/2026: đợt xuất theo phiếu XK đã ghi nhận luôn (phiếu có chữ ký người nhận) - không còn bước quét Khu nhận sắt. */
  received?: boolean;
}

/** Phôi nhận sắt LỆCH số kho xuất (2026-10-12). */
export interface SteelIssueReceivedMismatchParams {
  piCode: string;
  materialCode: string;
  materialName?: string;
  barCount: number;
  receivedBarCount: number;
  receiverName: string;
  /** Thủ kho đã xuất đợt này - báo đích danh. */
  issuedById: string;
}

/** Tổ xưởng báo ĐỦ số cần của PI đang chạy (2026-10-13, QR tại máy mục 19) - nhắc QLSX kiểm các đợt chờ rồi "Chuyển PI tiếp". */
export interface FloorStageCompleteParams {
  stage: 'PHOI' | 'HAN' | 'SON';
  piCode: string;
}

/** Lệnh xong Phôi do hệ thống tự tính. */
export interface FloorPhoiDoneParams {
  piCode: string;
  /**
   * Mã lệnh được kéo lên chạy thay (hàng đợi Phôi của xưởng); null/thiếu = hàng đợi hết lệnh chờ.
   */
  nextPiCode?: string | null;
}

/** Máy cắt sắp hết / đã hết việc được chia. */
export interface CutMachineWorkParams {
  /** Id xưởng của máy (chuỗi số) - để QLSX xưởng khác không nhận (recipient-resolver). */
  workshopId: string;
  workshopName: string;
  machineName: string;
  /** Số cây ước còn lại (LOW); 0 khi IDLE. */
  barsLeft: number;
  /**
   * Công tắc máy rảnh tự kéo lệnh (CUT_AUTO_PULL) đang bật - đổi lời nhắc IDLE. Thiếu ở thông báo
   * cũ = false.
   */
  autoPull?: boolean;
}

/** Máy cắt rảnh tự kéo lệnh kế tiếp. */
export interface CutOrderPulledParams {
  piCode: string;
  /** Id xưởng (chuỗi số) - để QLSX xưởng khác không nhận (recipient-resolver). */
  workshopId: string;
  workshopName: string;
  /** Các máy rảnh đã nhận việc, nối bằng ", ". */
  machineNames: string;
  /** Vd "Sắt hộp 6zem 10x20: 12 cây (Laze 2 Phú An 12); …". */
  summary: string;
  /** Lệnh còn sắt trong kho chưa xuất xuống Phôi (đã báo thủ kho). */
  steelPending: boolean;
}

/** Lệnh vừa được máy rảnh kéo mà sắt còn trong kho: báo thủ kho xuất xuống Phôi. */
export interface CutPullSteelToIssueParams {
  piCode: string;
  workshopId: string;
  /** Vd "Sắt hộp 6zem 10x20: còn 12 cây"; nhiều loại nối "; ". */
  lines: string;
  /** Mã kho còn giữ sắt của lệnh - báo đúng thủ kho. */
  warehouseCodes: string[];
  /** Nguồn kích hoạt: 'AUTO_PULL' = máy cắt rảnh tự kéo lệnh; 'MANUAL' = QLSX chia tay (Chia luôn / Chia phần còn lại);
   *  'RECONCILE' = lượt nền đối soát thấy lệnh đã chia mà sắt chưa xuống Phôi, chưa có tin.
   *  Thiếu = coi như AUTO_PULL (tin cũ, câu cũ). */
  source?: 'AUTO_PULL' | 'MANUAL' | 'RECONCILE';
}

/** Có đợt công nhân đã báo nhưng QLSX chưa gửi KCS quá lâu (2026-10-13). */
export interface FloorBatchStaleParams {
  stage: 'PHOI' | 'HAN' | 'SON';
  /** Số đợt chờ quá ngưỡng tại lúc báo. */
  count: number;
  /** Ngưỡng (giờ). */
  hours: number;
  /** Xưởng của hàng đợi (id, chuỗi số). Thiếu = không suy ra được xưởng. */
  workshopId?: string;
  /** Tên xưởng để hiện ở tiêu đề (mỗi tổ x xưởng 1 tin). */
  workshopName?: string;
}

/** Đợt công nhân đã báo, KCS chưa chấm quá lâu (P1, 18/11/2026). Cùng dạng với FloorBatchStaleParams:
 *  không có xưởng thì BỎ khoá workshopId / workshopName, không ghi null. */
export type KcsBatchStaleParams = FloorBatchStaleParams;

/** SKU đóng gói đủ, chờ QLSX bấm "Kết thúc" (N1, 18/11/2026). */
export interface PiItemReadyToFinishParams {
  piCode: string;
  /** Id lệnh (chuỗi số) - cho link mở thẳng bảng SKU. */
  piId: string;
  /** Id SKU (chuỗi số) - cho focus PRODUCTION_INVOICE_ITEM:<id>. */
  itemId: string;
  factoryCode: string;
  productName?: string;
  quantity: number;
}

/** Lệnh của xưởng không có kho Sơn còn mảnh hàn xong (KCS đạt) chờ chuyển sang kho Sơn (N1, 18/11/2026). */
export interface PiecesToPaintPendingParams {
  piCode: string;
  piId: string;
  /** Tổng số mảnh còn chờ chuyển. */
  pendingQty: number;
  /** Mã kho Hàn của xưởng lệnh - người nhận = thủ kho các kho này. */
  weldWarehouseCodes: string[];
  weldWarehouseName: string;
  paintWarehouseName: string;
}

const FLOOR_STAGE_LABEL = { PHOI: 'Phôi', HAN: 'Hàn', SON: 'Sơn' } as const;

export interface QcSubmittedNotificationParams {
  piCode: string;
  /** Chỉ `BATCH_TO_KCS` dùng (KCS xem theo 3 tab riêng `kcs-phoi`/`kcs-han`/`kcs-son`, xem
   *  `MfgApp.tsx`) - `ProductionBatch.stage` CÓ THỂ là PHOI (Phôi tự báo sản lượng piece không qua
   *  CutBundle/bin-packing, khác hẳn `CUT_BUNDLE_TO_KCS` vốn luôn gắn 1 tab `kcs-phoi` cố định vì
   *  chỉ có đúng 1 nguồn - xem `ProductionBatchesService.assertMfgRoleMatchesStage()`). Bỏ trống
   *  cho `CUT_BUNDLE_TO_KCS` (không cần rẽ nhánh, luôn `kcs-phoi`). */
  stage?: 'PHOI' | 'HAN' | 'SON' | 'GO';
}

export interface QcResultNotificationParams {
  piCode: string;
  failedQty: number;
  /** Role (`BUSINESS_ROLES`) của tổ gửi - Phôi cho đợt cắt, Hàn/Sơn cho đợt sản xuất. */
  senderRole: string;
  /** 17/11/2026 (TUỲ CHỌN, chỉ đợt Phôi): lỗi cụ thể, vd "Cắt Sắt phi 10: 12 đoạn 471mm lỗi". Có thì thay phần
   *  "KCS chấm lỗi N" ở tiêu đề. Thiếu (Hàn / Sơn / pat / vật tư TP) thì giữ câu cũ. */
  detail?: string;
  /** 17/11/2026 (TUỲ CHỌN): việc QLSX phải làm tiếp. Có thì thay câu chung ở nội dung tin. */
  todo?: string;
  /** P1 (18/11/2026, TUỲ CHỌN): xưởng của lệnh (id, chuỗi số) để lọc tin theo xưởng QLSX. Thiếu = không suy ra được xưởng. */
  workshopId?: string;
  /** 05/12/2026 (E06, TUỲ CHỌN): công đoạn ("Phôi" / "Hàn" / "Sơn" / "Chuyền kiểm"), tên mảnh / đoạn / vật tư vừa chấm, số đạt / thiếu.
   *  Có `stageLabel` thì tiêu đề dùng câu mới; thiếu thì giữ câu cũ (tin cũ trong DB). */
  stageLabel?: string;
  itemLabel?: string;
  passedQty?: number;
  shortQty?: number;
  /** Gói 2 (08/12/2026, TUỲ CHỌN): xưởng của đợt đang bật "thống kê nhập sản lượng" - câu việc cần làm là "thống kê nhập bù" thay
   *  "công nhân quét mã QR báo bù". `statsUserIds` = tài khoản thống kê (User.statsStages chứa tổ đó, đúng xưởng) nhận thêm tin. */
  statsEntry?: boolean;
  statsUserIds?: string[];
  /** Tổ gỗ (12/12/2026, TUỲ CHỌN): mã kho của thủ kho nhận thêm tin (lô GO - thủ kho Gỗ là người báo lại / chuyển mảnh). */
  warehouseCodes?: string[];
}

/** KCS chấm đạt (P1, 18/11/2026). `note` (vd câu "KCS ghi thiếu N ... so với số báo") thay câu mặc định "Không có lỗi.". */
export interface QcPassedNotificationParams {
  piCode: string;
  workshopId?: string;
  note?: string;
  /** 05/12/2026 (E06, TUỲ CHỌN): xem QcResultNotificationParams. `passedToday` = số đợt đạt của lệnh + công đoạn trong ngày (tin gộp). */
  stageLabel?: string;
  itemLabel?: string;
  passedQty?: number;
  failedQty?: number;
  shortQty?: number;
  passedToday?: number;
  /** Tổ gỗ (12/12/2026, TUỲ CHỌN): xem QcResultNotificationParams.warehouseCodes. */
  warehouseCodes?: string[];
}

/** Phase 3b, nhóm 7.5-ii "Xuất vật tư tiêu hao / vật tư thành phẩm / bao bì" (xem changelog
 *  2026-09-25 mục 22). `unit` lấy từ `Material.unit` - hiện đúng đơn vị thật (kg/cái/mét...) thay
 *  vì hard-code "cây" như sắt (chỉ sắt luôn tính theo cây, các vật tư khác thì không). */
export interface MaterialIssueNotificationParams {
  piCode: string;
  materialCode: string;
  /** 05/12/2026 (E04): tên vật tư + đơn vị hiển thị; thiếu thì dùng `materialCode` / `unit`. */
  materialName?: string;
  unitLabel?: string;
  qty: number;
  unit: string;
  /** Chỉ `MATERIAL_ISSUE_TO_TEAM` dùng - quyết định tổ nhận (Hàn hay Sơn). */
  stage?: 'HAN' | 'SON';
}

/** Phase 3b, nhóm 7.5-iii "Chuyển kho ngoài đơn hàng" (xem changelog 2026-09-25 mục 23).
 *  `itemCount` = số dòng vật tư HOẶC mảnh trong phiếu (2 loại phiếu loại trừ nhau - 1 phiếu chỉ
 *  toàn `items` (vật tư) hoặc toàn `pieceItems` (mảnh), xem `WarehouseTransfersService.create()`/
 *  `createPieceTransfer()`). `reason` chỉ `WAREHOUSE_TRANSFER_REJECTED` dùng. */
export interface WarehouseTransferNotificationParams {
  code: string;
  fromWarehouseName: string;
  itemCount: number;
  reason?: string;
  /** 05/12/2026 (E06): lệnh + tóm tắt hàng + kho đích để câu nêu rõ chuyện gì. Thiếu = câu cũ. */
  piCode?: string;
  /** vd "8 PB mảnh không đan". */
  summary?: string;
  toWarehouseName?: string;
}

/** Phase 3b, nhóm 7.5-v "Chuyền kiểm có lỗi" (xem changelog 2026-09-25 mục 24). Recipient CHỈ
 *  QLSX (không phải "tổ gửi" Phôi/Hàn/Sơn như nhóm 7.5-i) - `TransferCheckResult` KHÔNG có FK nào
 *  xác định chắc chắn tổ nào đã làm ra mảnh đó (khác `CutBundle`/`ProductionBatch`), suy qua
 *  `BomPiece.needsHan/needsSon` chỉ là suy đoán gián tiếp, không đủ tin cậy để báo đích danh 1 tổ -
 *  đúng như bảng kế hoạch gốc mục 7.5 đã chốt từ đầu. */
export interface TransferCheckDefectNotificationParams {
  piCode: string;
  pieceName: string;
  defectCount: number;
  /** 05/12/2026 (E06): số mảnh lỗi + nhãn mảnh/SKU hiển thị. Thiếu = câu cũ (dùng `pieceName` / `defectCount`). */
  defectQty?: number;
  itemLabel?: string;
  /** Lý do của lỗi ĐẦU TIÊN trong lần kiểm này - đủ cho QLSX biết sơ bộ, không liệt kê hết mọi lý
   *  do (1 lần kiểm có thể có nhiều defect khác lý do nhau). */
  reason: string;
}

/** Phase 3b, nhóm 7.5-vi "Đóng gói xong → Sales" (xem changelog 2026-09-25 mục 25). Recipient là
 *  CẢ role `SALES_STAFF` (không chỉ định danh 1 người) - cùng lý do đã ghi ở mục 15.2:
 *  `SalesOrder` không có cột "người phụ trách"/người tạo, không nhắm được đích danh 1 Sales cụ thể. */
export interface PackagingCompleteNotificationParams {
  piCode: string;
  factoryCode: string;
  productName: string;
  salesOrderCode: string;
}

/** Phase 3b, nhóm 7.5-iv "Xuất/nhận đan" (xem changelog 2026-09-25 mục 26). `WeavingIssue`/
 *  `WeavingReceipt` là 2 sổ cộng dồn thuần, KHÔNG có FK nối 1 lần xuất với đúng 1 lần nhận (xem
 *  model trong schema.prisma) nên `entityId` (truyền riêng ở emit()) là khoá GHÉP
 *  `${productionOrderId}:${pieceId}:${weavingPointId}`, không phải id 1 dòng - mirror
 *  `PI_SENT_TO_QLSX` (dedupe theo tổng đang chờ, tự đóng khi tổng về đúng 0), không phải state
 *  machine 1-1. `outstandingQty` = TỔNG hiện đang treo tại đúng điểm đan này (đã xuất - đã nhận),
 *  tính lại mỗi lần xuất đan mới - giữ nguyên hạn chế đã chấp nhận ở mục 16.2 (không giảm số hiển
 *  thị khi nhận MỘT PHẦN, chỉ tự đóng khi nhận ĐỦ về 0). `warehouseCodes` không phải field hiển thị
 *  (dùng cho `recipients`) - xem lý do ở doc comment `WEAVING_ISSUE_TO_POINT` bên dưới. */
/** Điều phối đan (Đ2, 25/11/2026): tới ngày hẹn mà điểm đan chưa trả đủ (WEAVING_PROMISE_DUE). */
export interface WeavingPromiseDueParams {
  followUpId: string;
  weavingPointId: string;
  weavingPointName: string;
  poNumber: string;
  pieceName: string;
  promisedQty: number;
  /** dd/mm/yyyy */
  promisedDate: string;
  returnedSince: number;
  heldQty: number;
  /** Người ghi lời hẹn - người nhận nhắc. */
  createdById: string;
}

export interface WeavingIssueNotificationParams {
  poNumber: string;
  /** 05/12/2026 (E05): mã PI của lệnh (withLenhCode đổi sang số LSX) - có thì đứng đầu câu thay mã PO. */
  piCode?: string;
  /** 05/12/2026 (E08): kho nhận thành phẩm của lệnh - có thì CHỈ thủ kho kho này nhận. */
  warehouseCode?: string;
  pieceName: string;
  weavingPointName: string;
  outstandingQty: number;
}

/** Phiếu mảnh xuất đan vừa lập (nghiệp vụ 09/11/2026): kho giữ dây, gỗ, đinh, nút (kho Phụ kiện) lập phiếu vật tư kèm cho cùng
 *  điểm đan. `warehouseCodes` = kho của các vật tư cần cấp (người nhận), không hiển thị. */
export interface WeavingMaterialsNeededParams {
  slipCode: string;
  weavingPointName: string;
  pieceSummary: string;
}

/** Đổi xưởng (10/11/2026): dòng mua chưa về đổi kho nhận sang kho xưởng mới - người mua báo nhà cung cấp. */
export interface PurchaseReceiveWarehouseChangedParams {
  lenhCode: string;
  count: number;
  /** "VT-001 → Kho Phôi Phước An, ..." */
  summary: string;
  buyerIds: string[];
}

/** Đổi xưởng (10/11/2026): hàng đang giữ cho lệnh ở kho xưởng cũ cần lập phiếu chuyển sang kho xưởng mới. */
export interface WorkshopMoveNeededParams {
  lenhCode: string;
  fromWarehouseName: string;
  toWarehouseName: string;
  count: number;
  /** Số dòng sắt / vật tư khác (11/11/2026) - thiếu ở thông báo cũ thì coi như 0. */
  steelCount?: number;
  otherCount?: number;
  /** Phần sắt đang chờ KHSX "Đã kiểm" phương án cắt. */
  steelWaiting?: boolean;
  /** Phú Tài (14/12/2026): lệnh của xưởng gia công ngoài - hàng giữ ở kho xưởng cấp, không phải đổi xưởng. */
  outsourced?: boolean;
}

/** "Kiểm tra dữ liệu" (2026-10-28, DataHealthService) - lần chạy có dòng bất thường MỚI. */
export interface DataHealthNotificationParams {
  /** Tổng dòng mới trong ngày (cộng dồn các lần chạy gộp vào cùng thông báo). */
  newCount: number;
  totalOpen: number;
  /** "Tiêu đề phép kiểm: số dòng mới; ..." */
  breakdown: string;
  /** Số dòng mới theo tiêu đề phép kiểm - để lần chạy sau trong ngày cộng dồn (32.27). Thiếu ở thông báo cũ. */
  byCheck?: Record<string, number>;
  /** Phép kiểm lỗi ở lần chạy gần nhất (32.27, Q5). Thiếu ở thông báo cũ = 0. */
  failedCount?: number;
  /** Tiêu đề các phép kiểm lỗi, nối bằng "; ". */
  failed?: string;
}

/**
 * Tin sáng "vật tư cần về" (DailyJobsService, 2026-10-29, changelog 2026-09-25 mục 32.24) - 1 tin cho TỪNG người nhận (32.26).
 * Phần A – Đợt 4 (YC6): nguồn đổi sang MaterialsDueService; đếm theo 3 trạng thái của màn "Vật tư cần về".
 */
export interface MaterialsDigestNotificationParams {
  /** Số dòng mua (không lặp theo SKU) đã quá hạn chót mà chưa về đủ số chốt mua. */
  overdue: number;
  /** Số dòng mua có hạn chót là hôm nay. */
  deadlineToday: number;
  /** Số dòng mua đang trong khoảng được về [hạn chót − N, hạn chót) - chưa tới hạn chót. */
  inWindow: number;
  /** Vài câu tiêu biểu theo MÃ LỆNH: "MY-313 (quá hạn 2 ngày): Sơn ABC còn thiếu 20 kg; ...". */
  lines: string;
  /** NV mua nhận tin này (`Material.buyerId`) - tin của 1 NV mua thì đúng 1 phần tử, tin của thủ kho thì rỗng. */
  buyerIds: string[];
  /** Kho nhận nhận tin này (kho ghi đè trên dòng mua, không có thì kho của vật tư) - tin của thủ kho thì đúng 1 phần tử. */
  warehouseCodes: string[];
}

/** Tin sáng tổ Phôi (nghiệp vụ 4c, 03/12): các mảnh đang "Chưa có phôi" của bảng Đồng bộ Phôi – Hàn (không gồm "Chờ KCS"). */
export interface PhoiWaitingDigestNotificationParams {
  /** Số mảnh (dòng bảng) đang chưa có phôi, trong phạm vi người nhận. */
  pieceCount: number;
  /** Số lệnh có các mảnh đó. */
  orderCount: number;
  /** Mỗi lệnh 1 dòng (tối đa 5 lệnh), nối bằng xuống dòng. */
  lines: string;
  /** Người nhận (user tổ Phôi) - mỗi người 1 tin theo xưởng của mình. */
  recipientIds: string[];
}

/** Tin sáng Giám đốc không gửi được (báo Admin, 1 thông báo/ngày). */
export interface BossDigestFailedNotificationParams {
  /** Lý do ngắn, tiếng Việt. */
  reason: string;
}

/** Không ghi được hàng chờ tin sáng khi phát 1 tin "để biết" (báo Admin, 1 thông báo/ngày). */
export interface BossDigestQueueFailedNotificationParams {
  /** Loại tin "để biết" bị lỗi ghi hàng chờ (mã loại thô, chỉ để Admin tra). */
  failedType: string;
  /** Lý do ngắn, tiếng Việt. */
  reason: string;
}

/** Tin 7 giờ sáng của Giám đốc (gói màn Sếp, 10/12/2026). */
export interface BossDigestNotificationParams {
  /** Tóm tắt ngắn cho tiêu đề, vd "3 việc chờ duyệt, 1 lệnh trễ". */
  summary: string;
  /** Nội dung 4 phần (chờ duyệt / trễ hạn giao / vật tư tới hạn / để biết), nối bằng xuống dòng. */
  lines: string;
  /** Người nhận: kết quả `findBossDigestRecipientIds`. */
  recipientIds: string[];
}

/** Tin sáng tổ Phôi không gửi được (báo Admin, 1 thông báo/ngày). */
export interface PhoiDigestFailedNotificationParams {
  /** Lý do ngắn, tiếng Việt. */
  reason: string;
}

/** Tin sáng "vật tư sắp thiếu" (03/12) cho Mua hàng + Kế hoạch: các vật tư báo thiếu trong màn "Thiếu vật tư cả xưởng". 1 tin/ngày toàn hệ thống. */
export interface MaterialsShortageDigestNotificationParams {
  /** Số vật tư (dòng) sắp thiếu. */
  shortCount: number;
  /** Số vật tư thiếu mà có phần đã đặt, quá hạn nhập kho chưa về. */
  overdueOrderedCount: number;
  /** Số ngày nhìn trước. */
  horizonDays: number;
  /** Mỗi vật tư 1 câu (tối đa 5 câu), nối bằng "; ". */
  lines: string;
}

/** Tin sáng vật tư sắp thiếu không gửi được (báo Admin, 1 thông báo/ngày). */
export interface MaterialsShortageDigestFailedNotificationParams {
  /** Lý do ngắn, tiếng Việt. */
  reason: string;
}

/** Phần A – Đợt 4 (YC6, Sếp câu 1): có vật tư tới hạn chót / quá hạn chót mà chưa về đủ - báo KHSX + Sếp. 1 tin/ngày toàn hệ thống. */
export interface MaterialsDeadlineAlertNotificationParams {
  /** Số dòng mua có hạn chót là hôm nay. */
  deadlineToday: number;
  /** Số dòng mua đã quá hạn chót. */
  overdue: number;
  /** Tối đa 5 câu theo mã lệnh kèm người mua: "MY-313 · hạn chót hôm nay: Sơn ABC còn thiếu 20 kg (Lan)". */
  lines: string;
}

/** Tin sáng tiến độ cho KHSX + QLSX (DailyJobsService, 2026-10-29). */
export interface ProductionDigestNotificationParams {
  late: number;
  dueSoon: number;
  /** Lệnh đã tới/qua hạn Phôi mà QLSX chưa bấm "Bắt đầu". */
  notStarted: number;
  lines: string;
  // Phần A – Đợt 3 (YC10, V4-13): cảnh báo mốc neo + sản lượng ngày gộp vào tin sáng này (không thêm loại tin mới).
  /** Dòng đã tới M4 (bắt đầu Đóng gói) mà chưa đóng thùng nào. Thiếu ở tin cũ = 0. */
  packagingNotStarted?: number;
  /** Số (xưởng/kho × công đoạn) hôm qua làm chưa đủ 1 cont (hoặc chưa đủ phần còn lại) - v8 10.4, 10.15. Thiếu ở tin cũ = 0. */
  lowOutput?: number;
}

/** Hạn giao còn ≤ 2 ngày hoặc đã qua mà chưa đóng gói đủ (DailyJobsService, 2026-10-29). */
export interface DeliveryAtRiskNotificationParams {
  piCode: string;
  skuCode: string;
  /** dd/MM/yyyy */
  deliveryDate: string;
  daysLeft: number;
  packed: number;
  total: number;
}

// Phần A – Đợt 2: KHSX (hoặc Admin, từ 16/11/2026) đổi xưởng cơ khí của 1 lệnh (PI_WORKSHOP_CHANGED). `entityId` = piId.
export interface PiWorkshopChangedNotificationParams {
  piCode: string;
  /** Mã lệnh hiển thị (số LSX nối " + ", chưa có thì mã PI) - lenh-code.util.ts. */
  displayCode: string;
  /** Tên xưởng cũ (null nếu dòng chưa có xưởng). */
  fromWorkshop: string | null;
  toWorkshop: string;
  reason: string;
  /** Số dòng SKU được đổi. */
  count: number;
  /** Id xưởng (chuỗi số) liên quan: xưởng cũ + mới. RecipientResolver dùng để giữ QLSX xưởng cũ
   *  (thông báo phát SAU commit nên tra theo piCode chỉ thấy xưởng mới). */
  workshopIds?: string[];
  /** true khi lệnh có ÍT NHẤT 1 SKU đã duyệt lúc đổi xưởng ("Tổng hợp lệnh SX" hiện lệnh từ SKU đã duyệt đầu tiên); false = chưa
   *  SKU nào duyệt, mọi SKU còn chờ QLSX / chờ Sếp (link tới màn lệnh SX / chờ duyệt). Thiếu = như true. */
  approved?: boolean;
}

/** Câu thông báo đổi xưởng (trung lập: người bấm là KHSX hoặc Admin). */
export function buildPiWorkshopChangedMessage(p: PiWorkshopChangedNotificationParams): string {
  // Lý do người dùng gõ có thể đã có dấu chấm cuối -> bỏ để không thành "..".
  const reason = p.reason.trim().replace(/[.!?…]+$/u, '');
  return `Lệnh ${p.piCode} (${p.count} SKU) đã đổi xưởng cơ khí. Lý do: ${reason}.`;
}

// Phần A – Đợt 3 (YC10, V4-5): xưởng được chọn/đổi (KHSX đổi xưởng; QLSX chỉ chọn lúc gửi Sếp khi SKU chưa có xưởng) khác xưởng
// KHSX đã dùng để đề xuất mốc (chưa có xưởng = dự kiến Phú An) mà số ngày Phôi/Hàn/Sơn khác đi -> báo KHSX đặt lại mốc. `entityId` = piId.
export interface PiTimelineReplanNotificationParams {
  piCode: string;
  /** Mã lệnh hiển thị (số LSX nối " + ", chưa có thì mã PI). */
  displayCode: string;
  /** Xưởng vừa chọn / đổi sang. */
  workshopName: string;
  /** Mỗi SKU 1 câu, vd "J55: Phôi cần 8 ngày ở Xưởng Phước An (mốc đang đặt theo Xưởng Phú An 2 ngày)". */
  lines: string[];
}

// Phần A: đổi xưởng lệnh đã có phương án cắt APPROVED -> báo KHSX kiểm lại. `entityId` = piId.
export interface PiCuttingRecheckNotificationParams {
  piCode: string;
  /** Mã lệnh hiển thị (số LSX nối " + ", chưa có thì mã PI). */
  displayCode: string;
  /** Xưởng cũ (null = chưa có xưởng). */
  fromWorkshop: string | null;
  /** Xưởng mới. */
  toWorkshop: string;
}

// Phần A – Đợt 10a (YC5): booking sắp đến hạn (lấy cont / CUT OFF) mà chưa đủ hàng. `entityId` = bookingId.
/** Đợt 10b (người B): booking Sales đã xác nhận -> kho thành phẩm gom hàng, đóng cont, xác nhận xuất. */
export interface BookingToShipNotificationParams {
  bookingId: string;
  bookingNo: string;
  customerName: string;
  warehouseCode: string;
  totalQty: number;
  /** dd/MM/yyyy hoặc '-' */
  pickupDate: string;
  cutOff: string;
}

/** Đợt 10b: kho thành phẩm đã xác nhận xuất 1 booking. */
export interface BookingShippedNotificationParams {
  bookingId: string;
  bookingNo: string;
  customerName: string;
  shippedQty: number;
  bookedQty: number;
  /** Người tạo booking (Sales). */
  createdById: string;
}

/** Lượt 6c (02/12/2026, quản lý câu 4a): thủ kho đếm đầu kỳ ra hàng "chưa rõ PO" - báo Sales vào gán. */
export interface FgUnassignedStockNotificationParams {
  warehouseName: string;
  locationCode: string;
  sku: string;
  qty: number;
  /** Sales phụ trách các khách đang có PO của SKU. */
  ownerIds: string[];
  /** true = có khách chưa khai Sales phụ trách / không tìm được ai -> báo cả nhóm Sales. */
  allSales: boolean;
}

export interface BookingShortNotificationParams {
  bookingId: string;
  bookingNo: string;
  customerName: string;
  /** Hạn đến từ ngày lấy cont hay từ CUT OFF. */
  dueKind: 'lấy cont' | 'CUT OFF';
  /** dd/MM/yyyy */
  dueDate: string;
  /** Số ngày còn lại tới hạn (âm = đã trễ). */
  daysLeft: number;
  shortLines: number;
  shortQty: number;
  /** Tối đa 5 dòng: "{factoryCode} (PO {orderCode}) thiếu {n} bộ" nối "; " + "; +k dòng khác". */
  lines: string;
  /** Kho thành phẩm gom hàng (để báo thủ kho đúng kho). */
  warehouseCode: string | null;
}

/** Tin sáng / cảnh báo tiến độ mở "Bảng mốc" trong "Tổng hợp lệnh SX" - mỗi vai trò vào 1 phân hệ khác nhau. FE chọn đích
 *  ĐẦU TIÊN người nhận mở được, mà Giám đốc mở được MỌI phân hệ -> `boss` phải đứng đầu, không thì Sếp rơi vào màn KHSX
 *  (review 32.26). KHSX/QLSX không mở được `boss` nên rơi xuống đúng phân hệ của mình. */
const MILESTONE_BOARD_LINK = {
  module: 'boss',
  page: 'thong-ke',
  params: { view: 'moc' },
  alternatives: [
    { module: 'production_plan', page: 'thongke', params: { view: 'moc' } },
    { module: 'production', page: 'ke-hoach', params: { view: 'moc' } },
  ],
};

/** Xưởng nhập từ tool thì SKU của lệnh bị từ chối không về màn của KHSX mà chờ thống kê Phôi nhập lại bảng cắt. */
const rejectedSkuNext = (p: PiNotificationParams, solverText: string) =>
  p.imported
    ? 'Thống kê Phôi nhập lại bảng cắt ở "Nhập bảng cắt", rồi KHSX tạo lệnh lại.'
    : solverText;

/** 4 tin gửi "người tính" của một lượt tính cắt (CUTTING_SOLVE_DONE / _FAILED, CUTTING_DRAFT_CANCELLED / _RETURNED): link chính
 *  là Tối ưu cắt sắt của QLSX. Người tính cũng có thể là KHSX hoặc Admin (bấm "Tính lại theo xưởng" thì thành người tính của lượt
 *  mới) - 2 vai này không mở được phân hệ Xưởng nên rơi xuống Kế hoạch SX › Tối ưu cắt sắt (22/12/2026, Admin làm thay). */
const cuttingSolverLink = () => ({
  module: 'production',
  page: 'toi-uu-cat-sat',
  alternatives: [{ module: 'production_plan', page: 'gom-cat', params: { tab: 'results' } }],
});

/** Màn "Nhập bảng cắt" có ở 3 phân hệ: Kho, Sản xuất, Quản trị (26/12/2026). */
const cutImportLink = (tab?: 'can-nhap-lai' | 'da-nhap') => {
  const params = tab ? { tab } : undefined;
  return {
    module: 'inbound_warehouse',
    page: 'nhap-bang-cat',
    params,
    alternatives: [
      { module: 'production', page: 'nhap-bang-cat', params },
      { module: 'admin', page: 'nhap-bang-cat', params },
    ],
  };
};

const notificationTypeDefinitions = {
  // ─── 7.1 SKU/định mức (Phase 3a, 2026-09-26) ───────────────────────────────────────────────

  /** KHSX vừa tạo SKU mới (POST /skus) - luôn cần CẢ 2 nhánh mảnh/chi tiết, nên create() emit
   *  song song type này VÀ SKU_NEEDS_DETAIL_QUOTA. Tự đóng khi Spec Sắt nộp định mức lần đầu
   *  (updateManhQuota) - xem SkusService.resolveSkuQuotaNotifications(). */
  SKU_NEEDS_MANH_QUOTA: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'SKU',
    title: (p: SkuNotificationParams) => `SKU mới cần nhập định mức mảnh: ${skuLabel(p)}`,
    message: () => 'KHSX vừa tạo SKU này - vào nhập định mức mảnh (Sắt/Dây/Đinh/Tán rút/Nút nhựa).',
    link: specSetupLink,
    recipients: skuNeedsQuotaRecipients(BUSINESS_ROLES.SPEC_STEEL_STAFF),
  } satisfies NotificationTypeDef<SkuNotificationParams>,

  /** Cùng sự kiện trigger với SKU_NEEDS_MANH_QUOTA ở trên, khác người nhận (Spec chi tiết). */
  SKU_NEEDS_DETAIL_QUOTA: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'SKU',
    title: (p: SkuNotificationParams) => `SKU mới cần nhập định mức chi tiết: ${skuLabel(p)}`,
    message: () => 'KHSX vừa tạo SKU này - vào nhập định mức chi tiết (Sơn/Phụ kiện/Bao bì).',
    link: specSetupLink,
    recipients: skuNeedsQuotaRecipients(BUSINESS_ROLES.SPEC_ACCESSORY_PACKAGING_STAFF),
  } satisfies NotificationTypeDef<SkuNotificationParams>,

  /** Spec Sắt vừa nộp định mức mảnh (POST .../manh-quota, kể cả nộp lại sau khi bị trả) - báo
   *  KHSX vào duyệt (manh-quota/review) hoặc trả lại. Tự đóng khi KHSX ra quyết định (duyệt HAY
   *  từ chối đều tính - xem reviewManhQuota()), không đợi tới lúc approveParts(). */
  SKU_MANH_QUOTA_SUBMITTED: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'SKU',
    title: (p: SkuNotificationParams) => `${skuLabel(p)}: định mức mảnh đã nộp, cần review`,
    message: () => 'NV định mức mảnh vừa nộp - vào duyệt hoặc trả lại.',
    link: khsxReviewLink,
    recipients: skuNeedsQuotaRecipients(BUSINESS_ROLES.PRODUCTION_PLANNER),
  } satisfies NotificationTypeDef<SkuNotificationParams>,

  /** Tương tự SKU_MANH_QUOTA_SUBMITTED, cho nhánh chi tiết. */
  SKU_DETAIL_QUOTA_SUBMITTED: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'SKU',
    title: (p: SkuNotificationParams) => `${skuLabel(p)}: định mức chi tiết đã nộp, cần review`,
    message: () => 'NV định mức chi tiết vừa nộp - vào duyệt hoặc trả lại.',
    link: khsxReviewLink,
    recipients: skuNeedsQuotaRecipients(BUSINESS_ROLES.PRODUCTION_PLANNER),
  } satisfies NotificationTypeDef<SkuNotificationParams>,

  /** KHSX trả định mức mảnh về (manh-quota/review, status=REJECTED) kèm lý do - báo Spec Sắt sửa
   *  lại. Tự đóng khi Spec nộp lại (updateManhQuota gọi resolve() cho type này). */
  SKU_MANH_QUOTA_REJECTED: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'SKU',
    title: (p: SkuNotificationParams) => `${skuLabel(p)}: định mức mảnh bị trả lại`,
    // 05/12/2026 (E21): reasonText bỏ dấu chấm cuối của lý do - trước đây ra "..".
    message: (p: SkuNotificationParams) =>
      `KHSX trả lại: ${reasonText(p.reason)}. Sửa rồi nộp lại.`,
    link: specSetupLink,
    recipients: skuNeedsQuotaRecipients(BUSINESS_ROLES.SPEC_STEEL_STAFF),
  } satisfies NotificationTypeDef<SkuNotificationParams>,

  /** Tương tự SKU_MANH_QUOTA_REJECTED, cho nhánh chi tiết. */
  SKU_DETAIL_QUOTA_REJECTED: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'SKU',
    title: (p: SkuNotificationParams) => `${skuLabel(p)}: định mức chi tiết bị trả lại`,
    message: (p: SkuNotificationParams) =>
      `KHSX trả lại: ${reasonText(p.reason)}. Sửa rồi nộp lại.`,
    link: specSetupLink,
    recipients: skuNeedsQuotaRecipients(BUSINESS_ROLES.SPEC_ACCESSORY_PACKAGING_STAFF),
  } satisfies NotificationTypeDef<SkuNotificationParams>,

  /** KHSX đã xác nhận xong CẢ 2 nhánh (approve-parts + approve-detail, xem
   *  SkusService.advanceForwardedTrack) - báo Sếp vào duyệt cuối. Tự đóng khi Sếp duyệt hoặc từ
   *  chối (approve()/rejectByBoss() đều gọi resolve() cho type này). */
  SKU_SENT_TO_BOSS: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'SKU',
    title: (p: SkuNotificationParams) => `SKU chờ duyệt: ${skuLabel(p)}`,
    message: () => 'KHSX đã gửi - cả định mức mảnh và chi tiết đã xong.',
    link: () => ({ module: 'boss', page: 'cho-duyet' }),
    recipients: skuNeedsQuotaRecipients(BUSINESS_ROLES.BOSS),
  } satisfies NotificationTypeDef<SkuNotificationParams>,

  /** Huỷ "Mở lại để sửa" (POST .../reopen/cancel): việc duyệt bản sửa của KHSX / Sếp tự biến mất nên báo cho họ biết.
   *  Tin thông tin, không gửi người bấm. `skipBoss` = chỉ KHSX (bản sửa chưa tới Sếp). */
  SKU_REOPEN_CANCELLED: {
    category: 'INFO',
    severity: 'INFO',
    entityType: 'SKU',
    title: (p: SkuNotificationParams) => `Đã rút bản sửa định mức: ${p.factoryCode}`,
    message: (p: SkuNotificationParams) =>
      p.otherTrackLabel
        ? `${p.trackLabel ?? 'Định mức'} huỷ sửa lại, giữ như đang dùng. Bản sửa ${p.otherTrackLabel.toLowerCase()} vẫn còn, duyệt như thường.`
        : `${p.trackLabel ?? 'Định mức'} huỷ sửa lại - định mức đang dùng giữ nguyên, không cần duyệt nữa.`,
    // Sếp mở về Tổng hợp chờ duyệt; KHSX (không vào được phân hệ Sếp) mở về Kế hoạch SX › Duyệt SKU.
    link: () => ({
      module: 'boss',
      page: 'cho-duyet',
      alternatives: [{ module: 'production_plan', page: 'duyet-sku' }],
    }),
    recipients: (p: SkuNotificationParams) => ({
      roles: [...(p.skipBoss ? [] : [BUSINESS_ROLES.BOSS]), BUSINESS_ROLES.PRODUCTION_PLANNER],
    }),
  } satisfies NotificationTypeDef<SkuNotificationParams>,

  /** Sếp duyệt cuối (POST .../approve) - báo lại cho mọi bên đã góp tay (KHSX + 2 role Spec).
   *  Thêm SALES_STAFF khi SKU có gắn Sales Order (`hasSalesOrder`) - SalesOrder KHÔNG có cột
   *  người tạo (không có createdById, xem schema.prisma) nên không nhắm được đích danh "Sales đã
   *  tạo đơn", đành báo role rộng (khớp quyết định mục 9.4 "gửi tất cả người cùng vai trò"). */
  SKU_APPROVED: {
    category: 'RESULT',
    severity: 'SUCCESS',
    entityType: 'SKU',
    title: (p: SkuNotificationParams) => `SKU đã được duyệt: ${skuLabel(p)}`,
    message: () => 'Sếp đã duyệt - định mức chính thức có hiệu lực.',
    link: () => ({
      module: 'production_plan',
      page: 'planforms',
      alternatives: [
        { module: 'production', page: 'setup' },
        { module: 'sales', page: 'orders' },
      ],
    }),
    recipients: (p: SkuNotificationParams) => ({
      roles: [
        BUSINESS_ROLES.PRODUCTION_PLANNER,
        BUSINESS_ROLES.SPEC_STEEL_STAFF,
        BUSINESS_ROLES.SPEC_ACCESSORY_PACKAGING_STAFF,
        ...(p.hasSalesOrder ? [BUSINESS_ROLES.SALES_STAFF] : []),
      ],
    }),
  } satisfies NotificationTypeDef<SkuNotificationParams>,

  /** Sếp từ chối (POST .../reject-boss) kèm lý do - rewindToDetailReview() xoá quyết định duyệt
   *  CẢ 2 nhánh (không xoá dữ liệu định mức đã nhập) nên KHSX + Spec đều cần biết để làm lại. */
  SKU_REJECTED_BY_BOSS: {
    category: 'RESULT',
    severity: 'WARNING',
    entityType: 'SKU',
    title: (p: SkuNotificationParams) => `SKU bị Sếp từ chối: ${skuLabel(p)}`,
    message: (p: SkuNotificationParams) =>
      // 05/12/2026 (E01): Sếp từ chối thì quyết định duyệt của KHSX ở cả 2 nhánh bị đặt lại, số liệu định mức giữ nguyên.
      `Sếp từ chối: ${reasonText(p.reason)}. KHSX duyệt lại cả 2 nhánh định mức (số liệu đã nhập giữ nguyên).`,
    link: () => ({
      module: 'production_plan',
      page: 'duyet-sku',
      alternatives: [
        { module: 'production', page: 'setup' },
        { module: 'sales', page: 'orders' },
      ],
    }),
    recipients: (p: SkuNotificationParams) => ({
      roles: [
        BUSINESS_ROLES.PRODUCTION_PLANNER,
        BUSINESS_ROLES.SPEC_STEEL_STAFF,
        BUSINESS_ROLES.SPEC_ACCESSORY_PACKAGING_STAFF,
        ...(p.hasSalesOrder ? [BUSINESS_ROLES.SALES_STAFF] : []),
      ],
    }),
  } satisfies NotificationTypeDef<SkuNotificationParams>,

  // ─── 7.2 Lệnh sản xuất - PI (Phase 3a, 2026-09-26) ─────────────────────────────────────────

  PI_SENT_TO_QLSX: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'PRODUCTION_INVOICE',
    title: (p: PiNotificationParams) => `${piLabel(p)} chờ QLSX duyệt`,
    message: () => 'KHSX đã gửi - vào xử lý.',
    link: () => ({ module: 'production', page: 'lenh-sx' }),
    recipients: () => ({ roles: [BUSINESS_ROLES.PRODUCTION_MANAGER] }),
  } satisfies NotificationTypeDef<PiNotificationParams>,

  /** QLSX từ chối (lẻ hoặc cả phiếu) - PI có thể đã bị XOÁ ngay sau đó nếu hết SKU (xem
   *  rejectItemByQlsx/rejectBatchByQlsx trong service) - `entityId` vẫn giữ nguyên piId cũ, không
   *  sao vì đây là RESULT (không cần resolve() tra lại theo entityId nữa). SKU quay về "chưa gom"
   *  nên link trỏ đúng màn "Tối ưu cắt sắt" (GomDotCatPage) - nơi KHSX gộp/cắt riêng lại. */
  PI_REJECTED_BY_QLSX: {
    category: 'RESULT',
    severity: 'WARNING',
    entityType: 'PRODUCTION_INVOICE',
    title: (p: PiNotificationParams) => `${piLabel(p)} bị QLSX từ chối`,
    message: (p: PiNotificationParams) =>
      `Lý do: ${reasonText(p.reason)}. ${rejectedSkuNext(p, 'SKU đã quay về "Tối ưu cắt sắt" để gộp/cắt lại.')}`,
    link: () => ({ module: 'production_plan', page: 'gom-cat' }),
    recipients: () => ({ roles: [BUSINESS_ROLES.PRODUCTION_PLANNER] }),
  } satisfies NotificationTypeDef<PiNotificationParams>,

  PI_SENT_TO_BOSS: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'PRODUCTION_INVOICE',
    title: (p: PiNotificationParams) => `${piLabel(p)} chờ Sếp duyệt`,
    message: (p: PiNotificationParams) =>
      `${p.sentByPlanner ? 'KHSX' : 'QLSX'} đã gửi - vào xử lý.`,
    link: () => ({ module: 'boss', page: 'cho-duyet' }),
    recipients: () => ({ roles: [BUSINESS_ROLES.BOSS] }),
  } satisfies NotificationTypeDef<PiNotificationParams>,

  /** Recipients gồm CẢ KHSX lẫn QLSX - 2 role có module "nhà" KHÁC NHAU (production_plan vs
   *  production) và nhân viên thường bị khoá cứng vào module của mình (chỉ Giám đốc mới vượt rào
   *  đổi module tuỳ ý, xem app/page.tsx) - 1 `link` duy nhất KHÔNG THỂ đúng cho cả 2 phía cùng lúc,
   *  bên còn lại sẽ bị bật về module mặc định + toast (mục 6.2). Cố ý BỎ HẲN `link` ở 2 type
   *  RESULT này (khác PI_SENT_TO_QLSX/PI_SENT_TO_BOSS ở trên - mỗi type đó chỉ có 1 role, không bị
   *  vướng) - đúng tinh thần mục 12.6 "thà không có link còn hơn có link sai với 1 nửa người nhận". */
  PI_APPROVED_BY_BOSS: {
    category: 'RESULT',
    severity: 'SUCCESS',
    entityType: 'PRODUCTION_INVOICE',
    link: () => ({
      module: 'production',
      page: 'ke-hoach',
      alternatives: [{ module: 'production_plan', page: 'lenh-sx' }],
    }),
    title: (p: PiNotificationParams) => `${piLabel(p)} đã được Sếp duyệt`,
    // 05/12/2026 (E22): xưởng chỉ làm khi QLSX bấm Bắt đầu.
    message: () => 'Sếp đã duyệt lệnh. Chờ QLSX bấm Bắt đầu thì xưởng mới làm.',
    recipients: () => ({
      roles: [BUSINESS_ROLES.PRODUCTION_PLANNER, BUSINESS_ROLES.PRODUCTION_MANAGER],
    }),
  } satisfies NotificationTypeDef<PiNotificationParams>,

  PI_REJECTED_BY_BOSS: {
    category: 'RESULT',
    severity: 'WARNING',
    entityType: 'PRODUCTION_INVOICE',
    link: () => ({
      module: 'production',
      page: 'ke-hoach',
      alternatives: [{ module: 'production_plan', page: 'gom-cat' }],
    }),
    title: (p: PiNotificationParams) => `${piLabel(p)} bị Sếp từ chối`,
    message: (p: PiNotificationParams) =>
      `Lý do: ${reasonText(p.reason)}. ${rejectedSkuNext(p, 'SKU đã quay về "Tối ưu cắt sắt".')}`,
    recipients: () => ({
      roles: [BUSINESS_ROLES.PRODUCTION_PLANNER, BUSINESS_ROLES.PRODUCTION_MANAGER],
    }),
  } satisfies NotificationTypeDef<PiNotificationParams>,

  /** SKU đã duyệt nhưng tạo `ProductionOrder` thất bại (race hiếm - BOM bị deactivate đúng lúc,
   *  xem docstring `retryProductionOrder()`) - CHỈ báo ADMIN (2026-09-26, người dùng chốt), KHÔNG
   *  báo QLSX: khắc phục đi qua `POST .../retry-production-order` yêu cầu role ADMIN
   *  (`@RequireRole(DEFAULT_ROLES.ADMIN)`), nút "Tạo lại" ở Admin > Module nghiệp vụ > Lệnh sản xuất - báo QLSX 1 việc họ không tự làm được lặp lại đúng lỗi vừa sửa ở
   *  mục 14 (3 loại thông báo cắt sắt "không hành động được" đã bị bỏ). `severity=CRITICAL` nên
   *  Sếp cũng tự động nhận (mục 9.3) - đúng chủ đích, đây là sự cố kỹ thuật cần biết tới. Link tới
   *  Admin > Module nghiệp vụ > Lệnh sản xuất (như 2 loại cùng nhóm). `entityType` = item (không phải PI) vì đây là sự cố của
   *  riêng 1 SKU, PI có thể còn nhiều SKU khác vẫn ổn. */
  PI_PRODUCTION_ORDER_FAILED: {
    category: 'ALERT',
    severity: 'CRITICAL',
    entityType: 'PRODUCTION_INVOICE_ITEM',
    title: (p: PiNotificationParams) => `Tạo lệnh sản xuất thất bại: ${p.piCode}`,
    message: (p: PiNotificationParams) =>
      `Lỗi: ${p.errorMessage ?? 'không rõ'}. SKU đã duyệt nhưng CHƯA có lệnh sản xuất - Admin vào Lệnh sản xuất, ` +
      `bấm "Tạo lại" ở dòng lệnh này.`,
    link: () => ({
      module: 'admin',
      page: 'business-data',
      params: { tab: 'production-invoices' },
    }),
    recipients: () => ({ roles: [DEFAULT_ROLES.ADMIN] }),
  } satisfies NotificationTypeDef<PiNotificationParams>,

  /** Bước tự tạo dòng mua NGOÀI SẮT sau khi Giám đốc duyệt bị lỗi ở 1-3 khối (pat / vật tư tiêu hao / chân nhôm) - đề xuất
   *  số 2 của IT (13/11/2026). Trước đây chỉ ghi log máy chủ, IT phải chạy SQL tim-lenh-thieu-dong-mua-ngoai-sat.sql mới
   *  biết. CHỈ báo Admin (người bấm được "Tạo lại dòng mua ngoài sắt" ở Admin > Module nghiệp vụ > Lệnh sản xuất; `sharedPoolOnly` thì
   *  "Tính mua tồn chung" ở Admin > Danh mục hệ thống). WARNING
   *  (không CRITICAL) để không tự thêm Sếp - sự cố kỹ thuật, Admin tự khắc phục được. 1 thông báo/PI (dedupe), tự đóng khi
   *  lần tính lại sau chạy đủ 3 khối. `count` = số khối lỗi, `errorMessage` = tên các khối. */
  NON_STEEL_PURCHASE_FAILED: {
    category: 'ALERT',
    severity: 'WARNING',
    entityType: 'PRODUCTION_INVOICE',
    title: (p: PiNotificationParams) =>
      p.cancelledInvoice
        ? `${p.piCode}: lệnh đã huỷ chưa đóng xong dòng mua`
        : p.sharedPoolOnly
          ? `${p.piCode}: mua gộp tồn chung tính chưa xong`
          : `${p.piCode}: dòng mua ngoài sắt tính chưa xong`,
    message: (p: PiNotificationParams) =>
      p.cancelledInvoice
        ? 'Lệnh đã huỷ nhưng dòng mua chưa đóng xong, người mua có thể đặt nhầm. Vào Module nghiệp vụ > Lệnh sản xuất, bấm "Đóng nốt dòng mua" ở dòng lệnh này.'
        : p.sharedPoolOnly
          ? `Số mua chốt, pat của xưởng có thể còn thừa do bước "${p.errorMessage ?? 'không rõ'}" bị lỗi. Vào Danh mục hệ thống > Định mức vật tư thành phẩm, bấm "Tính mua tồn chung".`
          : `Số mua của lệnh có thể thiếu hoặc còn thừa, chưa xong ở: ${p.errorMessage ?? 'không rõ'}. Vào Module nghiệp vụ > Lệnh sản xuất, bấm "Tạo lại" ở dòng lệnh này.`,
    link: (p: PiNotificationParams) => ({
      module: 'admin',
      page: p.sharedPoolOnly ? 'master-data' : 'business-data',
      params: { tab: p.sharedPoolOnly ? 'material-yield-recipes' : 'production-invoices' },
    }),
    recipients: () => ({ roles: [DEFAULT_ROLES.ADMIN] }),
  } satisfies NotificationTypeDef<PiNotificationParams>,

  /** CS3 rà soát 18/11: Sếp duyệt xong (đã có lệnh SX) nhưng bước duyệt phương án cắt TÍNH TRƯỚC lỗi (vd transaction quá giờ khi
   *  chờ khoá lúc đang nhận hàng) - phương án còn DRAFT: không giữ chỗ sắt, không dòng mua sắt, Phôi bị chặn xuất sắt. Trước
   *  đây chỉ log. Báo Admin bấm "Tạo lại" (retryProductionOrder duyệt lại đúng phương án đó); tự đóng khi duyệt lại được. */
  PRESOLVED_CUTTING_APPROVE_FAILED: {
    category: 'ALERT',
    severity: 'WARNING',
    entityType: 'PRODUCTION_INVOICE',
    title: (p: PiNotificationParams) =>
      p.oldPlanKeptReason
        ? `${p.piCode}: chưa thay được bảng cắt cũ`
        : `${p.piCode}: phương án cắt chưa duyệt được`,
    message: (p: PiNotificationParams) => {
      if (p.oldPlanKeptReason) {
        return p.importedPlan
          ? `Bảng cắt vừa nhập lại chưa dùng được: ${p.oldPlanKeptReason}. Lệnh vẫn dùng bảng cắt cũ. ` +
              `Xử lý xong thì bấm "Tạo lại" ở Lệnh sản xuất, hoặc nhờ thống kê Phôi nhập lại bảng cắt.`
          : `ERP tính lại cắt nhưng chưa dùng được: ${p.oldPlanKeptReason}. Lệnh vẫn dùng bảng cắt cũ. ` +
              `Xử lý xong thì bấm "Tạo lại" lần nữa, hoặc đặt "Nhập từ tool" cho xưởng của lệnh ở Cấu hình hệ thống rồi nhập bảng cắt mới.`;
      }
      return (
        `${p.importedPlan ? 'Đã có bảng cắt nhập từ tool' : 'Máy tính xong phương án cắt sắt'} nhưng duyệt bị lỗi - ` +
        `chưa giữ chỗ / chưa tạo dòng mua sắt, Phôi chưa xuất sắt được. ` +
        `Vào Module nghiệp vụ > Lệnh sản xuất, bấm "Tạo lại" ở dòng lệnh này.`
      );
    },
    link: () => ({
      module: 'admin',
      page: 'business-data',
      params: { tab: 'production-invoices' },
    }),
    recipients: () => ({ roles: [DEFAULT_ROLES.ADMIN] }),
  } satisfies NotificationTypeDef<PiNotificationParams>,

  // ─── 7.4 Đề xuất mua hàng (Phase 3a, 2026-09-26) ───────────────────────────────────────────

  /** 1 trong 3 nguồn (cắt sắt/PieceMaterialYield/tiêu hao) vừa tìm-hoặc-tạo xong `PurchaseProposal`
   *  chung của 1 PI, VÀ rollup còn vật tư chưa PURCHASING/PURCHASED (xem
   *  `notifyPurchaseProposalCreated()` trong `purchase-proposal-notify.util.ts`). `dedupeKey` theo
   *  proposalId - tính lại nhiều lần (mỗi SKU mới trong PI được duyệt, hoặc "Tính lại") gộp vào 1
   *  dòng, `count` cập nhật theo tổng vật tư còn cần mua tại lần gọi gần nhất. */
  PURCHASE_PROPOSAL_CREATED: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'PURCHASE_PROPOSAL',
    title: (p: PurchaseProposalNotificationParams) => `${p.piCode}: ${p.count} vật tư cần mua`,
    message: () => 'Đề xuất mua mới - vào xem và xử lý.',
    link: () => ({ module: 'purchasing', page: 'lenh-mua-ncc' }),
    recipients: (p: PurchaseProposalNotificationParams) =>
      p.buyerIds?.length ? { userIds: p.buyerIds } : { roles: [BUSINESS_ROLES.PURCHASER] },
  } satisfies NotificationTypeDef<PurchaseProposalNotificationParams>,

  /** Mua hàng tải file duyệt ký tay xong (`bossApprove()`) - `count` = số vật tư vừa được ĐÚNG
   *  người mua này duyệt trong lần gọi này (bossApprove() duyệt riêng theo `Material.buyerId`,
   *  không phải luôn cả đề xuất - xem docstring service). */
  /** Mua hàng đã tải file Sếp duyệt -> kho ĐƯỢC PHÉP nhận hàng (P1 mục 31: trước đây chỉ QLSX được báo, thủ kho chỉ thấy khi tự
   *  mở "Nhập kho"). Gộp theo đề xuất (nhiều người mua duyệt từng phần), tự đóng khi đề xuất PURCHASED. Loại Mua hàng
   *  (họ giữ cả role thủ kho nhưng bị khoá vào phân hệ purchasing). */
  PURCHASE_PROPOSAL_READY_TO_RECEIVE: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'PURCHASE_PROPOSAL',
    title: (p: PurchaseProposalNotificationParams) => `${p.piCode}: hàng mua sắp về - chờ nhận kho`,
    message: () => 'Mua hàng đã có file Sếp duyệt - vào Nhập kho để ghi nhận khi hàng về.',
    link: () => ({ module: 'inbound_warehouse', page: 'nhap-kho' }),
    recipients: (p: PurchaseProposalNotificationParams) => ({
      warehouseIds: p.warehouseCodes ?? [],
      warehouseScopeRoles: [BUSINESS_ROLES.WAREHOUSE_STAFF],
      warehouseScopeExcludeRoles: [BUSINESS_ROLES.PURCHASER],
    }),
  } satisfies NotificationTypeDef<PurchaseProposalNotificationParams>,

  PURCHASE_PROPOSAL_APPROVED: {
    category: 'RESULT',
    severity: 'INFO',
    entityType: 'PURCHASE_PROPOSAL',
    title: (p: PurchaseProposalNotificationParams) => `${p.piCode}: đề xuất mua đã có Sếp duyệt`,
    message: () => 'Mua hàng đã tải file duyệt ký tay - đang đặt hàng.',
    link: (p: PurchaseProposalNotificationParams) => ({
      // QLSX theo dõi PI ở "Tổng hợp lệnh SX" (`ke-hoach`); màn `lenh-sx` chỉ liệt kê PI chờ QLSX duyệt nên không
      // có dòng để chỉ tới. `focus` theo MÃ PI vì danh sách đó không biết id đề xuất mua.
      module: 'production',
      page: 'ke-hoach',
      params: { focus: `PI_CODE:${rawPiCode(p)}` },
    }),
    recipients: () => ({ roles: [BUSINESS_ROLES.PRODUCTION_MANAGER] }),
  } satisfies NotificationTypeDef<PurchaseProposalNotificationParams>,

  /** Thủ kho xác nhận nhận 1 dòng hàng về (`receiveItem()`). Recipients gồm CẢ kho (theo
   *  `warehouseIds`) lẫn QLSX (`PRODUCTION_MANAGER`) - 2 module "nhà" khác nhau
   *  (`inbound_warehouse` vs `production`) nên KHÔNG gắn `link` (cùng lý do
   *  `PI_APPROVED_BY_BOSS`/`PI_REJECTED_BY_BOSS` ở mục 16.2 - 1 link không thể đúng cho cả 2 phía). */
  PURCHASE_PROPOSAL_ITEM_RECEIVED: {
    category: 'RESULT',
    severity: 'INFO',
    entityType: 'PURCHASE_PROPOSAL',
    link: (p: PurchaseProposalNotificationParams) => ({
      // QLSX theo dõi PI ở "Tổng hợp lệnh SX" (`ke-hoach`); màn `lenh-sx` chỉ liệt kê PI chờ QLSX duyệt nên không
      // có dòng để chỉ tới. `focus` theo MÃ PI vì danh sách đó không biết id đề xuất mua.
      module: 'production',
      page: 'ke-hoach',
      params: { focus: `PI_CODE:${rawPiCode(p)}` },
      alternatives: [{ module: 'inbound_warehouse', page: 'lich-su-kho' }],
    }),
    title: (p: PurchaseProposalNotificationParams) => `${p.piCode}: hàng về kho`,
    // 05/12/2026 (E03, E04): tên vật tư + đơn vị hiển thị; tin gộp theo lệnh + ngày nên nêu số dòng đã nhận trong ngày.
    message: (p: PurchaseProposalNotificationParams) =>
      `${matName(p)}: đã nhận ${p.qty ?? 0}${unitSuffix(p)}.` +
      ((p.linesToday ?? 0) > 1 ? ` Hôm nay đã nhận ${p.linesToday} dòng của lệnh này.` : ''),
    recipients: (p: PurchaseProposalNotificationParams & { warehouseCode?: string }) => ({
      ...(p.warehouseCode
        ? {
            warehouseIds: [p.warehouseCode],
            warehouseScopeRoles: [BUSINESS_ROLES.WAREHOUSE_STAFF],
            warehouseScopeExcludeRoles: [BUSINESS_ROLES.PURCHASER],
          }
        : {}),
      roles: [BUSINESS_ROLES.PRODUCTION_MANAGER],
    }),
  } satisfies NotificationTypeDef<PurchaseProposalNotificationParams & { warehouseCode?: string }>,

  /** Đề xuất đủ hàng - MỌI dòng đã PURCHASED (rollup, xem `recomputeProposalStatus`). Cùng lý do
   *  không có `link` như `PURCHASE_PROPOSAL_ITEM_RECEIVED` ở trên (2 role, 2 module khác nhau). */
  PURCHASE_PROPOSAL_PURCHASED: {
    category: 'RESULT',
    severity: 'SUCCESS',
    entityType: 'PURCHASE_PROPOSAL',
    link: (p: PurchaseProposalNotificationParams) => ({
      // QLSX theo dõi PI ở "Tổng hợp lệnh SX" (`ke-hoach`); màn `lenh-sx` chỉ liệt kê PI chờ QLSX duyệt nên không
      // có dòng để chỉ tới. `focus` theo MÃ PI vì danh sách đó không biết id đề xuất mua.
      module: 'production',
      page: 'ke-hoach',
      params: { focus: `PI_CODE:${rawPiCode(p)}` },
      alternatives: [{ module: 'purchasing', page: 'lenh-mua-ncc' }],
    }),
    title: (p: PurchaseProposalNotificationParams) => `${p.piCode}: đề xuất mua đã đủ hàng`,
    message: () => 'Mọi vật tư trong đề xuất đã nhận đủ.',
    recipients: () => ({
      roles: [BUSINESS_ROLES.PRODUCTION_MANAGER, BUSINESS_ROLES.PURCHASER],
    }),
  } satisfies NotificationTypeDef<PurchaseProposalNotificationParams>,

  /** Thủ kho "Từ chối nhận" 1 lần hàng về (Đợt 5d, bản v8 4.5) - không cộng tồn; người mua phụ trách vật tư làm việc
   *  lại với NCC. Không có người mua được gán (Material.buyerId) thì báo mọi Mua hàng. */
  PURCHASE_RECEIPT_REJECTED: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'PURCHASE_PROPOSAL',
    title: (p: PurchaseReceiptRejectedParams) =>
      `Kho từ chối nhận ${matName(p)}${p.orderCode ? ` - đơn ${p.orderCode}` : ''}`,
    message: (p: PurchaseReceiptRejectedParams) =>
      `Phiếu giao ${p.deliveredQty}${unitSuffix(p)}. Lý do: ${p.reason}`,
    link: () => ({ module: 'purchasing', page: 'don-dat-hang' }),
    recipients: (p: PurchaseReceiptRejectedParams) =>
      p.buyerIds.length > 0 ? { userIds: p.buyerIds } : { roles: [BUSINESS_ROLES.PURCHASER] },
  } satisfies NotificationTypeDef<PurchaseReceiptRejectedParams>,

  /** Kho nhận vượt số còn lại của đơn (Đợt 5e, bản v8 4.12) - phần vượt vào tồn chưa giữ, người mua phụ trách vật tư nắm
   *  để tính vào lần mua sau. Không có người mua được gán thì báo mọi Mua hàng. */
  PURCHASE_OVER_RECEIVED: {
    category: 'INFO',
    severity: 'WARNING',
    entityType: 'PURCHASE_PROPOSAL',
    title: (p: PurchaseOverReceivedParams) =>
      `Kho nhận vượt ${p.overQty}${unitSuffix(p)} ${matName(p)}${p.orderCode ? ` - đơn ${p.orderCode}` : ''}`,
    message: (p: PurchaseOverReceivedParams) =>
      `Thực nhận ${p.receivedQty}${unitSuffix(p)}, phần vượt vào tồn chưa giữ. Lý do: ${p.reason}`,
    link: () => ({ module: 'purchasing', page: 'nhan-vuot' }),
    recipients: (p: PurchaseOverReceivedParams) =>
      p.buyerIds.length > 0 ? { userIds: p.buyerIds } : { roles: [BUSINESS_ROLES.PURCHASER] },
  } satisfies NotificationTypeDef<PurchaseOverReceivedParams>,

  /** Tính lại làm nhu cầu 1 vật tư giảm dưới số đã có phiếu Giám đốc ký (nghiệp vụ chốt 07/11): phần mềm không tự sửa vì đơn
   *  có thể đã gửi NCC - báo người mua phụ trách + Giám đốc; người mua tự quyết làm phiếu thay thế hoặc nhận đủ (dư vào tồn tự
   *  do). Người A gọi `notifyPurchaseDemandDropped()` từ phần tính lại. Chưa gán người mua thì báo mọi Mua hàng. */
  PURCHASE_DEMAND_DROPPED: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    // Giám đốc nhận qua tin sáng (hàng chờ), người mua vẫn nhận tin lẻ + tự đóng như cũ.
    bossDigest: true,
    entityType: 'PURCHASE_PROPOSAL',
    title: (p: PurchaseDemandDroppedParams) =>
      `${p.piCode}: ${matName(p)} chỉ còn cần ${p.neededQty}${unitSuffix(p)}, đã ký mua ${p.signedQty}`,
    message: () =>
      'Phiếu đã có Giám đốc ký nên phần mềm không tự sửa. Nhà cung cấp chưa giao thì làm phiếu thay thế; đã giao hoặc giữ đơn thì nhận đủ - phần dư vào tồn tự do.',
    link: () => ({ module: 'purchasing', page: 'don-dat-hang' }),
    recipients: (p: PurchaseDemandDroppedParams) =>
      p.buyerIds.length > 0
        ? { userIds: p.buyerIds, roles: [BUSINESS_ROLES.BOSS] }
        : { roles: [BUSINESS_ROLES.PURCHASER, BUSINESS_ROLES.BOSS] },
  } satisfies NotificationTypeDef<PurchaseDemandDroppedParams>,

  /** Nhu cầu 1 vật tư giảm khi dòng mua CHƯA có Giám đốc ký (nghiệp vụ chốt 07/11): phần mềm bỏ số người mua đã tăng, quay về số
   *  mới tính và báo người mua nhập lại. Dòng đã in phiếu (chờ ký) thì phiếu cần in lại. Chưa gán người mua thì báo mọi Mua hàng. */
  PURCHASE_ORDER_QTY_RESET: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'PURCHASE_PROPOSAL',
    title: (p: PurchaseOrderQtyResetParams) =>
      `Số cần mua ${matName(p)} giảm còn ${p.newBuyQty}${unitSuffix(p)} - nhập lại số mua${p.slipPrinted ? ' - phiếu đã in, cần in lại' : ''}`,
    message: (p: PurchaseOrderQtyResetParams) =>
      `${p.piCode}: số mua bạn nhập trước đó (${p.oldOrderQty}) đã được bỏ vì nhu cầu giảm.${p.slipPrinted ? ' Phiếu đã in cần in lại.' : ''}`,
    link: () => ({ module: 'purchasing', page: 'don-dat-hang' }),
    recipients: (p: PurchaseOrderQtyResetParams) =>
      p.buyerIds.length > 0 ? { userIds: p.buyerIds } : { roles: [BUSINESS_ROLES.PURCHASER] },
  } satisfies NotificationTypeDef<PurchaseOrderQtyResetParams>,

  // ─── Phase 3b, nhóm 7.5-i "Sắt → Phôi → KCS" (xem changelog 2026-09-25 mục 19) ─────────────
  /** Kho xuất sắt cho PI - Phôi vào xác nhận đã nhận. Tự đóng khi Phôi `receive()`.
   *  `link` thêm ở mục 22.2 (2026-09-28) - lúc mục 19 làm, `MfgApp.tsx` CHƯA có `?p=` URL-sync nên
   *  cố ý bỏ trống (mục 19.2); nay đã có (mọi app shell, mục 20) nên nối vào đúng tab Phôi xác nhận
   *  nhận sắt/vật tư (trang DÙNG CHUNG cho cả sắt lẫn vật tư thành phẩm, xem
   *  `XacNhanNhanSatPage.tsx`). An toàn nối vì recipient CHỈ 1 role (PHOI_STAFF) - không rơi vào
   *  ca "2 role khác tab" đã né ở PI_APPROVED_BY_BOSS (mục 16.2)/QC_FAILED (giữ nguyên không link,
   *  xem dưới). */
  STEEL_ISSUE_TO_PHOI: {
    // Từ 16/11/2026 (đợt 1, bỏ màn thống kê tổ) sắt cây nhận bằng QR "Khu nhận sắt"; từ 09/12/2026 (bỏ quét QR của công nhân)
    // người thống kê xác nhận nhận ở "Nhập sản lượng › Nhận sắt". Tin để biết (cơ chế tự đóng khi nhận giữ nguyên).
    category: 'INFO',
    severity: 'INFO',
    entityType: 'STEEL_ISSUE',
    title: (p: SteelIssueNotificationParams) =>
      p.received
        ? `${p.piCode}: sắt đã xuống xưởng - cắt được ngay`
        : `${p.piCode}: sắt đã xuất - thống kê xác nhận nhận ở mục Nhập sản lượng › Nhận sắt`,
    // 05/12/2026 (E04): 1 phiếu xuất = 1 tin, liệt kê từng loại sắt bằng tên + "cây": "Phiếu XK-...: Sắt hộp 6zem 2 cây, Sắt phi 6 2 cây."
    message: (p: SteelIssueNotificationParams) =>
      p.lines?.length
        ? `${p.slipCode ? `Phiếu ${p.slipCode}: ` : ''}${p.lines
            .map((l) => `${matName(l)} ${l.qty} ${l.unitLabel ?? 'cây'}`)
            .join(', ')}.`
        : `${matName(p)}: ${p.barCount} cây.`,
    link: () => ({ module: 'production', page: 'phoi-xac-nhan-nhan-sat' }),
    recipients: () => ({ roles: [BUSINESS_ROLES.PHOI_STAFF] }),
  } satisfies NotificationTypeDef<SteelIssueNotificationParams>,

  /** Phôi nhận sắt lệch số kho xuất (2026-10-12, người nhận tự điền số thực nhận - changelog
   *  2026-10-08-ke-hoach-tem-qr-bo-sat-phoi.md mục 21). Báo thủ kho đã xuất (đích danh) + QLSX. Hệ
   *  thống KHÔNG tự sửa tồn kho - kho tự kiểm, giao bù hoặc điều chỉnh. Link: thủ kho -> Xuất sắt trong
   *  phôi; QLSX -> Tổng hợp lệnh SX (2 phân hệ khác nhau nên dùng alternatives). */
  STEEL_ISSUE_RECEIVED_MISMATCH: {
    category: 'ALERT',
    severity: 'WARNING',
    entityType: 'STEEL_ISSUE',
    title: (p: SteelIssueReceivedMismatchParams) =>
      `${p.piCode}: Phôi nhận ${p.receivedBarCount}/${p.barCount} cây ${matName(p)}`,
    message: (p: SteelIssueReceivedMismatchParams) =>
      `${p.receiverName} xác nhận nhận ${p.receivedBarCount} cây, kho xuất ${p.barCount} cây ` +
      `(${p.receivedBarCount < p.barCount ? 'thiếu' : 'thừa'} ${Math.abs(p.barCount - p.receivedBarCount)}). Kho kiểm lại.`,
    link: () => ({
      module: 'inbound_warehouse',
      page: 'xuat-sat',
      alternatives: [{ module: 'production', page: 'ke-hoach' }],
    }),
    recipients: (p: SteelIssueReceivedMismatchParams) => ({
      userIds: [p.issuedById],
      roles: [BUSINESS_ROLES.PRODUCTION_MANAGER],
    }),
  } satisfies NotificationTypeDef<SteelIssueReceivedMismatchParams>,

  /** Tổ báo đủ số cần của PI đang chạy -> QLSX kiểm đợt chờ + "Chuyển PI tiếp" (màn "Sản lượng xưởng"). ACTION_REQUIRED, tự đóng
   *  khi QLSX chuyển PI (FloorAlertsService). Chỉ là nhắc - KHÔNG chặn gì, không tự chuyển PI (còn đợt chờ KCS / cắt bù). */
  FLOOR_STAGE_COMPLETE: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'FLOOR_QUEUE_ENTRY',
    title: (p: FloorStageCompleteParams) =>
      `Tổ ${FLOOR_STAGE_LABEL[p.stage]} đã báo đủ số của ${p.piCode}`,
    message: (p: FloorStageCompleteParams) =>
      `KCS chấm hết các đợt đang chờ rồi bấm “Chuyển lệnh tiếp” cho tổ ${FLOOR_STAGE_LABEL[p.stage]} (${p.piCode}).`,
    link: () => ({ module: 'production', page: 'san-luong-xuong' }),
    recipients: () => ({ roles: [BUSINESS_ROLES.PRODUCTION_MANAGER] }),
  } satisfies NotificationTypeDef<FloorStageCompleteParams>,

  /** Lệnh xong Phôi - HỆ THỐNG TỰ TÍNH (mọi dòng tổ Phôi đã KCS đạt đủ), tự đóng dòng hàng đợi Phôi
   * và kéo lệnh kế lên chạy (14/11,
   *  câu 8). Chỉ báo tin - không cần ai bấm. Thay cho nhắc FLOOR_STAGE_COMPLETE ở tổ Phôi. */
  FLOOR_PHOI_DONE: {
    category: 'INFO',
    severity: 'INFO',
    entityType: 'FLOOR_QUEUE_ENTRY',
    title: (p: FloorPhoiDoneParams) => `Lệnh ${p.piCode} đã xong Phôi`,
    message: (p: FloorPhoiDoneParams) =>
      `Hệ thống tự tính: mọi đoạn của ${p.piCode} đã đủ công đoạn và KCS đạt.` +
      (p.nextPiCode
        ? ` Lệnh tiếp theo ${p.nextPiCode} đã được chạy ở tổ Phôi.`
        : ' Hàng đợi tổ Phôi không còn lệnh chờ.'),
    link: () => ({ module: 'production', page: 'san-luong-xuong' }),
    recipients: () => ({ roles: [BUSINESS_ROLES.PRODUCTION_MANAGER] }),
  } satisfies NotificationTypeDef<FloorPhoiDoneParams>,

  /** Máy cắt còn khoảng 20 cây việc được chia (ước từ số đoạn đã báo) -> KHSX / QLSX xưởng chuẩn bị
   * việc tiếp. Tự đóng khi máy
   *  được chia thêm việc hoặc hết việc (FloorAlertsService.checkCutMachines). */
  CUT_MACHINE_LOW_WORK: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'WORKSTATION',
    title: (p: CutMachineWorkParams) => `Máy ${p.machineName} còn khoảng ${p.barsLeft} cây việc`,
    message: (p: CutMachineWorkParams) =>
      `Máy ${p.machineName} (${p.workshopName}) sắp cắt hết việc được chia - chuẩn bị chia việc tiếp.`,
    link: () => ({
      module: 'production',
      page: 'san-luong-xuong',
      // KHSX không mở được "Sản lượng xưởng" (chỉ QLSX) - mở Thống kê kế hoạch.
      alternatives: [{ module: 'production_plan', page: 'thongke' }],
    }),
    recipients: () => ({
      roles: [BUSINESS_ROLES.PRODUCTION_PLANNER, BUSINESS_ROLES.PRODUCTION_MANAGER],
    }),
  } satisfies NotificationTypeDef<CutMachineWorkParams>,

  /** Máy cắt đã cắt đủ số cây được chia (máy rảnh, câu 2). Tự đóng khi máy có việc mới. Công tắc tự
   * kéo lệnh (CUT_AUTO_PULL) đang
   * bật mà máy vẫn rảnh nghĩa là không còn lệnh đủ sắt + đã Bắt đầu + máy cắt được (`autoPull` =
   * true đổi lời nhắc).
   */
  CUT_MACHINE_IDLE: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'WORKSTATION',
    title: (p: CutMachineWorkParams) => `Máy ${p.machineName} đã cắt hết việc được chia`,
    message: (p: CutMachineWorkParams) =>
      p.autoPull
        ? `Máy ${p.machineName} (${p.workshopName}) đã cắt đủ số cây được chia và hiện không còn lệnh nào đủ sắt, đã Bắt đầu, máy cắt được để hệ thống tự kéo - xem các lệnh đang chờ sắt / chưa Bắt đầu / chờ KHSX kiểm lại phương án cắt, hoặc chia tay cho máy.`
        : `Máy ${p.machineName} (${p.workshopName}) đã cắt đủ số cây được chia - chia thêm việc cho máy.`,
    link: () => ({
      module: 'production',
      page: 'san-luong-xuong',
      // KHSX không mở được "Sản lượng xưởng" (chỉ QLSX) - mở Thống kê kế hoạch.
      alternatives: [{ module: 'production_plan', page: 'thongke' }],
    }),
    recipients: () => ({
      roles: [BUSINESS_ROLES.PRODUCTION_PLANNER, BUSINESS_ROLES.PRODUCTION_MANAGER],
    }),
  } satisfies NotificationTypeDef<CutMachineWorkParams>,

  /** Máy cắt rảnh đã TỰ kéo lệnh kế tiếp và chia việc -> KHSX + QLSX xưởng biết; QLSX chỉnh lại ở
   * Chia máy cắt. Chỉ báo tin. */
  CUT_ORDER_PULLED: {
    category: 'INFO',
    severity: 'INFO',
    entityType: 'PRODUCTION_INVOICE',
    title: (p: CutOrderPulledParams) => `Máy rảnh kéo lệnh ${p.piCode}: ${p.machineNames}`,
    message: (p: CutOrderPulledParams) =>
      `${p.summary}.` +
      (p.steelPending ? ' Sắt còn trong kho - đã báo thủ kho xuất xuống Phôi.' : '') +
      ' Hệ thống tự chia, QLSX chỉnh lại được ở Chia máy cắt.',
    link: () => ({
      module: 'production',
      page: 'san-luong-xuong',
      // KHSX không mở được "Sản lượng xưởng" (chỉ QLSX) - mở Thống kê kế hoạch.
      alternatives: [{ module: 'production_plan', page: 'thongke' }],
    }),
    recipients: () => ({
      roles: [BUSINESS_ROLES.PRODUCTION_PLANNER, BUSINESS_ROLES.PRODUCTION_MANAGER],
    }),
  } satisfies NotificationTypeDef<CutOrderPulledParams>,

  /** Lệnh vừa được máy rảnh kéo lên cắt mà sắt còn trong kho -> thủ kho xuất xuống Phôi ngay. Tự
   * đóng khi đã xuất đủ
   *  (FloorAlertsService, theo CutAllocationService.steelGapsByPi). */
  CUT_PULL_STEEL_TO_ISSUE: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'PRODUCTION_INVOICE',
    title: (p: CutPullSteelToIssueParams) => `Xuất sắt lệnh ${p.piCode} xuống Phôi ngay`,
    message: (p: CutPullSteelToIssueParams) =>
      p.source === 'MANUAL'
        ? `QLSX vừa chia lệnh này cho máy cắt. Chưa xuất: ${p.lines}.`
        : p.source === 'RECONCILE'
          ? `Lệnh này đã chia cho máy cắt mà sắt chưa xuống Phôi. Chưa xuất: ${p.lines}.`
          : `Máy cắt rảnh vừa kéo lệnh này lên cắt. Chưa xuất: ${p.lines}.`,
    link: () => ({ module: 'inbound_warehouse', page: 'xuat-sat' }),
    recipients: (p: CutPullSteelToIssueParams) => ({
      warehouseIds: p.warehouseCodes,
      warehouseScopeRoles: [BUSINESS_ROLES.WAREHOUSE_STAFF],
      warehouseScopeExcludeRoles: [BUSINESS_ROLES.PURCHASER],
    }),
  } satisfies NotificationTypeDef<CutPullSteelToIssueParams>,

  /** Ngừng phát từ P1 (KCS tự chấm, không còn bước QLSX gửi KCS), giữ để hiện tin cũ. Tin cũ còn mở được đóng bằng
   *  migration 20261118100100 và lượt quét FloorAlertsService. */
  FLOOR_BATCH_STALE: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'FLOOR_STAGE',
    title: (p: FloorBatchStaleParams) =>
      `Tổ ${FLOOR_STAGE_LABEL[p.stage]}${p.workshopName ? ` · ${p.workshopName}` : ''}: ${p.count} đợt chờ gửi KCS quá ${p.hours} giờ`,
    message: (p: FloorBatchStaleParams) =>
      `Công nhân đã báo nhưng chưa gửi KCS quá ${p.hours} giờ - kiểm và gửi KCS (hoặc hủy lần báo sai).`,
    link: () => ({ module: 'production', page: 'san-luong-xuong' }),
    recipients: () => ({ roles: [BUSINESS_ROLES.PRODUCTION_MANAGER] }),
  } satisfies NotificationTypeDef<FloorBatchStaleParams>,

  /** P1 (18/11/2026): đợt công nhân đã báo mà KCS chưa chấm quá N giờ -> KCS vào màn KCS chấm. Từ 23/11/2026 CHỈ gửi KCS (QLSX
   *  không còn màn xem đợt chờ KCS). ACTION_REQUIRED, mỗi (tổ x xưởng) 1 tin, tự đóng khi hết đợt quá hạn (FloorAlertsService). */
  KCS_BATCH_STALE: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'FLOOR_STAGE',
    title: (p: KcsBatchStaleParams) =>
      `Tổ ${FLOOR_STAGE_LABEL[p.stage]}${p.workshopName ? ` · ${p.workshopName}` : ''}: ${p.count} đợt chờ KCS chấm quá ${p.hours} giờ`,
    message: (p: KcsBatchStaleParams) =>
      `Công nhân đã báo, KCS chưa chấm quá ${p.hours} giờ - vào màn KCS ${FLOOR_STAGE_LABEL[p.stage]} chấm các đợt này.`,
    link: (p: KcsBatchStaleParams) => ({
      module: 'production',
      page: p.stage === 'PHOI' ? 'kcs-phoi' : p.stage === 'HAN' ? 'kcs-han' : 'kcs-son',
    }),
    recipients: () => ({ roles: [BUSINESS_ROLES.KCS_STAFF] }),
  } satisfies NotificationTypeDef<KcsBatchStaleParams>,

  /** Phôi báo xong 1 đợt cắt - chờ KCS chấm. Tự đóng khi KCS `reviewCutBundle()`. `link` thêm ở
   *  mục 22.2 - cùng lý do STEEL_ISSUE_TO_PHOI, recipient chỉ KCS_STAFF nên an toàn nối. */
  /** QLSX Bắt đầu/Tạm dừng/Tiếp tục/Kết thúc lệnh (P1 mục 31 - trước đây KHÔNG báo gì: tổ xưởng chỉ biết khi thao tác bị chặn
   *  409 hoặc thấy PI biến mất khỏi danh sách, vì màn xưởng chỉ liệt kê PI có `floorStage = ACTIVE`). Tạm dừng là ALERT và
   *  tự đóng khi Tiếp tục/Kết thúc. Người nhận = mọi tổ làm việc theo lệnh (Phôi/Hàn/Sơn/KCS/thủ kho), loại Mua hàng. */
  PRODUCTION_ORDER_FLOOR_STARTED: {
    category: 'RESULT',
    severity: 'INFO',
    entityType: 'PRODUCTION_ORDER',
    title: (p: FloorStageNotificationParams) => `${p.piCode}: QLSX cho phép sản xuất`,
    message: () => 'Xưởng có thể bắt đầu làm.',
    link: (p: FloorStageNotificationParams) => ({
      module: 'production',
      page: 'phoi-lenh-sx',
      params: { focus: `PI_CODE:${rawPiCode(p)}` },
      alternatives: [{ module: 'inbound_warehouse', page: 'xuat-kho' }],
    }),
    recipients: floorStageRecipients,
  } satisfies NotificationTypeDef<FloorStageNotificationParams>,

  /** KHSX sửa mốc kế hoạch (thời hạn mua vật tư / giao hàng / từng công đoạn) của 1 SKU - báo đúng bộ phận có mốc đổi. */
  PI_ITEM_DEADLINE_CHANGED: {
    category: 'INFO',
    severity: 'INFO',
    entityType: 'PRODUCTION_INVOICE',
    title: (p: PiDeadlineChangedNotificationParams) => `${p.piCode}: đổi thời hạn ${p.factoryCode}`,
    message: (p: PiDeadlineChangedNotificationParams) =>
      (p.note ? `${p.note}: ` : '') + p.changes.join('; '),
    link: (p: PiDeadlineChangedNotificationParams) => ({
      module: 'production',
      page: 'phoi-lenh-sx',
      params: { focus: `PI_CODE:${rawPiCode(p)}` },
      alternatives: [
        { module: 'inbound_warehouse', page: 'xuat-kho' },
        { module: 'purchasing', page: 'lenh-mua-ncc' },
        { module: 'sales', page: 'orders' },
      ],
    }),
    recipients: (p: PiDeadlineChangedNotificationParams): RecipientCriteria => {
      // 05/12/2026 (E08): có `buyerIds` (người mua CÓ vật tư trong lệnh) thì báo đích danh họ thay cho cả vai Mua hàng.
      const buyers = p.buyerIds?.length ? p.buyerIds : null;
      const roles = buyers ? p.roles.filter((r) => r !== BUSINESS_ROLES.PURCHASER) : p.roles;
      return {
        roles,
        ...(buyers ? { userIds: buyers } : {}),
        warehouseIds: p.warehouseIds,
        warehouseFamilies: true,
        warehouseScopeRoles: [BUSINESS_ROLES.WAREHOUSE_STAFF],
        warehouseScopeExcludeRoles: [BUSINESS_ROLES.PURCHASER],
        // Mua hàng giữ cả role WAREHOUSE_STAFF: chỉ báo họ khi chính mốc mua vật tư đổi (nhóm kho đã loại Mua hàng qua
        // warehouseScopeExcludeRoles; người mua đúng vật tư vào qua userIds nên không bị excludeRoles loại).
        excludeRoles: p.roles.includes(BUSINESS_ROLES.PURCHASER) ? [] : [BUSINESS_ROLES.PURCHASER],
      };
    },
  } satisfies NotificationTypeDef<PiDeadlineChangedNotificationParams>,

  PRODUCTION_ORDER_FLOOR_PAUSED: {
    category: 'ALERT',
    severity: 'WARNING',
    entityType: 'PRODUCTION_ORDER',
    title: (p: FloorStageNotificationParams) => `${p.piCode}: lệnh bị TẠM DỪNG`,
    message: () => 'Chưa thao tác được cho tới khi QLSX bấm tiếp tục.',
    link: (p: FloorStageNotificationParams) => ({
      module: 'production',
      page: 'phoi-lenh-sx',
      params: { focus: `PI_CODE:${rawPiCode(p)}` },
      alternatives: [{ module: 'inbound_warehouse', page: 'xuat-kho' }],
    }),
    recipients: floorStageRecipients,
  } satisfies NotificationTypeDef<FloorStageNotificationParams>,

  PRODUCTION_ORDER_FLOOR_RESUMED: {
    category: 'RESULT',
    severity: 'INFO',
    entityType: 'PRODUCTION_ORDER',
    title: (p: FloorStageNotificationParams) => `${p.piCode}: QLSX cho tiếp tục sản xuất`,
    message: () => 'Lệnh đã mở lại, làm tiếp được.',
    link: (p: FloorStageNotificationParams) => ({
      module: 'production',
      page: 'phoi-lenh-sx',
      params: { focus: `PI_CODE:${rawPiCode(p)}` },
      alternatives: [{ module: 'inbound_warehouse', page: 'xuat-kho' }],
    }),
    recipients: floorStageRecipients,
  } satisfies NotificationTypeDef<FloorStageNotificationParams>,

  PRODUCTION_ORDER_FLOOR_FINISHED: {
    category: 'RESULT',
    severity: 'INFO',
    entityType: 'PRODUCTION_ORDER',
    title: (p: FloorStageNotificationParams) => `${p.piCode}: lệnh đã KẾT THÚC`,
    message: () => 'Không còn thao tác trên lệnh này.',
    link: (p: FloorStageNotificationParams) => ({
      module: 'production',
      page: 'phoi-lenh-sx',
      params: { focus: `PI_CODE:${rawPiCode(p)}` },
      alternatives: [{ module: 'inbound_warehouse', page: 'xuat-kho' }],
    }),
    recipients: floorStageRecipients,
  } satisfies NotificationTypeDef<FloorStageNotificationParams>,

  /** Nhánh "Vật tư thành phẩm không gắn mảnh" (chân nhôm - big-update): kho xuất NGUYÊN LIỆU (thanh nhôm) cho Phôi cắt
   *  ra thành phẩm. Trước 2026-10-09 nhánh này KHÔNG phát thông báo nào (N-1 báo cáo 07/10) - Phôi chỉ biết nếu tự
   *  vào màn. Tự đóng khi Phôi xác nhận nhận (MaterialYieldRecipeIssuesService.receive). */
  MATERIAL_YIELD_RECIPE_ISSUE_TO_PHOI: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'MATERIAL_YIELD_RECIPE_ISSUE',
    title: (p: MaterialIssueNotificationParams) =>
      `${p.piCode}: nguyên liệu thành phẩm đã xuất - vào xác nhận nhận`,
    message: (p: MaterialIssueNotificationParams) =>
      `${matName(p)}: ${p.qty} ${p.unitLabel ?? p.unit}.`,
    link: () => ({ module: 'production', page: 'phoi-xac-nhan-nhan-sat' }),
    recipients: () => ({ roles: [BUSINESS_ROLES.PHOI_STAFF] }),
  } satisfies NotificationTypeDef<MaterialIssueNotificationParams>,

  /** Phôi gửi KCS 1 công đoạn của vật tư thành phẩm không gắn mảnh (bundle chân nhôm). Tự đóng khi KCS duyệt
   *  (QcReviewsService.reviewMaterialYieldStep). Link vào tab con "VT không gắn mảnh" của KCS Phôi (`sub`). */
  MATERIAL_YIELD_STEP_BUNDLE_TO_KCS: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'MATERIAL_YIELD_STEP_BUNDLE',
    title: (p: QcSubmittedNotificationParams) => `${p.piCode}: Phôi gửi KCS vật tư không gắn mảnh`,
    message: () => 'Chờ KCS chấm.',
    link: () => ({ module: 'production', page: 'kcs-phoi', params: { sub: 'chan-nhom' } }),
    recipients: () => ({ roles: [BUSINESS_ROLES.KCS_STAFF] }),
  } satisfies NotificationTypeDef<QcSubmittedNotificationParams>,

  CUT_BUNDLE_TO_KCS: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'CUT_BUNDLE',
    title: (p: QcSubmittedNotificationParams) => `${p.piCode}: Phôi báo xong đợt cắt`,
    message: () => 'Chờ KCS chấm.',
    link: () => ({ module: 'production', page: 'kcs-phoi' }),
    recipients: () => ({ roles: [BUSINESS_ROLES.KCS_STAFF] }),
  } satisfies NotificationTypeDef<QcSubmittedNotificationParams>,

  /** Phôi/Hàn/Sơn báo xong 1 đợt sản xuất (`ProductionBatch`, khác `CutBundle` - piece không qua
   *  bin-packing) - chờ KCS chấm. Tự đóng khi KCS `reviewProductionBatch()`. `link` thêm ở mục
   *  22.2 - KHÁC CUT_BUNDLE_TO_KCS: KCS xem theo 3 TAB RIÊNG (`kcs-phoi`/`kcs-han`/`kcs-son`) nên
   *  phải rẽ theo `p.stage` (đã truyền từ `ProductionBatchesService.finishProductionBatch()`, biết
   *  chắc `batch.stage` tại chỗ gọi) - không thể trỏ cố định 1 page. */
  BATCH_TO_KCS: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'PRODUCTION_BATCH',
    title: (p: QcSubmittedNotificationParams) => `${p.piCode}: đợt sản xuất báo xong`,
    message: () => 'Chờ KCS chấm.',
    link: (p: QcSubmittedNotificationParams) => ({
      module: 'production',
      page:
        p.stage === 'SON'
          ? 'kcs-son'
          : p.stage === 'HAN'
            ? 'kcs-han'
            : p.stage === 'GO'
              ? 'kcs-go'
              : 'kcs-phoi',
    }),
    recipients: () => ({ roles: [BUSINESS_ROLES.KCS_STAFF] }),
  } satisfies NotificationTypeDef<QcSubmittedNotificationParams>,

  /** Hàn / Sơn báo vượt tồn đoạn (13/11/2026, nghiệp vụ trả lời ý 2 ngày 14/11: có báo vượt thì hệ thống báo QLSX). 1 thông báo
   *  / đợt báo (dedupeKey theo đợt). QLSX gắn xưởng khác tự bị bỏ (piCode trong params). Tự đóng khi QLSX đóng hết dòng sổ của đợt
   *  (SegmentOveragesService.resolve). */
  SEGMENT_OVERAGE_REPORTED: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'PRODUCTION_BATCH',
    title: (p: SegmentOverageNotificationParams) =>
      `${p.piCode}: ${p.stageLabel} báo vượt đoạn (${p.pieceCode})`,
    message: (p: SegmentOverageNotificationParams) =>
      [
        p.shortageQty > 0 ? `thiếu ${p.shortageQty} đoạn` : null,
        p.extraQty > 0 ? `${p.rework ? 'làm lại' : 'vượt lệnh'} lấy thêm ${p.extraQty} đoạn` : null,
      ]
        .filter(Boolean)
        .join(', ') + ' - vào Sổ báo vượt đoạn kiểm tra rồi đóng dòng (ghi lý do).',
    link: () => ({ module: 'production', page: 'so-bao-vuot-doan' }),
    recipients: () => ({ roles: [BUSINESS_ROLES.PRODUCTION_MANAGER] }),
  } satisfies NotificationTypeDef<SegmentOverageNotificationParams>,

  /** QLSX mở chặn giao nhận giữa tổ (24/11/2026, 3.3b: "QLSX mở chặn có lý do, ghi nhật ký, báo Sếp"): báo Sếp + QLSX.
   *  RESULT - chỉ để biết, không có việc phải làm tiếp. Không dedupe: mỗi lần mở chặn là 1 tin. */
  STAGE_HANDOVER_OVERRIDE: {
    category: 'RESULT',
    severity: 'WARNING',
    // Giám đốc nhận qua tin sáng (hàng chờ); QLSX vẫn nhận tin lẻ.
    bossDigest: true,
    entityType: 'PRODUCTION_INVOICE',
    title: (p: StageHandoverOverrideNotificationParams) =>
      // 05/12/2026 (E05): bỏ ngoặc lồng; `target` đã là tên hiển thị.
      `${p.piCode}: QLSX mở chặn tổ ${p.stageLabel} — ${p.target}`,
    message: (p: StageHandoverOverrideNotificationParams) =>
      `Cho báo thêm ${p.qty} ${p.unit} ngoài số hàng đã nhận - lý do: ${p.reason}`,
    // Màn theo dõi giao nhận của QLSX (FE làm ở đợt 2/4 của docs THIET-KE-GIAO-NHAN-GIUA-TO), mở đúng lệnh theo mã PI.
    link: (p: StageHandoverOverrideNotificationParams) => ({
      module: 'production',
      page: 'giao-nhan-giua-to',
      params: { focus: `PI_CODE:${rawPiCode(p)}` },
      // Giám đốc không có tab "Giao nhận giữa tổ" (chỉ QLSX) - đích thay thế là Tổng hợp lệnh SX.
      alternatives: [{ module: 'boss', page: 'thong-ke' }],
    }),
    recipients: () => ({ roles: [BUSINESS_ROLES.BOSS, BUSINESS_ROLES.PRODUCTION_MANAGER] }),
  } satisfies NotificationTypeDef<StageHandoverOverrideNotificationParams>,

  /** Pallet Sơn (24/11/2026, docs THIET-KE-PALLET-SON - "Báo thiếu + lý do bắt buộc -> báo QLSX, thống kê kho Sơn"): công
   *  nhân Sơn báo xong pallet ít hơn số thủ kho đã xếp. Báo QLSX + thủ kho của đúng kho Sơn. RESULT - để biết / kiểm lại, không tự
   *  đóng. Không dedupe: mỗi lần báo thiếu là 1 tin. */
  /** Công nhân chuyền kiểm báo 1 đợt qua QR (CK_DG_QR, 24/11/2026) - chờ KCS chuyền kiểm chấm. ACTION_REQUIRED, entityId = id đợt,
   *  tự đóng khi KCS chuyền kiểm chấm (CkDgQrService.gradeBatch). Người nhận: tài khoản mfgRole KCS_CHUYEN_KIEM (màn /floor). */
  TRANSFER_CHECK_BATCH_TO_KCS: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'TRANSFER_CHECK_BATCH',
    // KCS chuyền kiểm làm ở màn /floor (không có trung tâm thông báo, không thuộc phân hệ nào) - không có trang để trỏ.
    link: () => null,
    title: (p: TransferCheckBatchNotificationParams) =>
      `${p.lenhCode}: chuyền kiểm báo ${p.pieceName}`,
    message: (p: TransferCheckBatchNotificationParams) =>
      `${p.sku} · báo đạt ${p.passedQty}${p.defectQty > 0 ? `, lỗi ${p.defectQty}` : ''} - chờ KCS chuyền kiểm chấm.`,
    recipients: () => ({ mfgRoles: [MfgRole.KCS_CHUYEN_KIEM] }),
  } satisfies NotificationTypeDef<TransferCheckBatchNotificationParams>,

  /** Thủ kho Thành phẩm huỷ 1 lần công nhân đóng gói báo (D4, 24/11/2026) - báo QLSX + chính công nhân đã báo. */
  PACKING_REPORT_CANCELLED: {
    category: 'INFO',
    severity: 'WARNING',
    entityType: 'PACKING_REPORT',
    link: () => ({ module: 'production', page: 'ke-hoach' }),
    title: (p: PackingReportCancelledNotificationParams) =>
      `${p.lenhCode}: huỷ lần báo đóng gói ${p.qty} bộ`,
    message: (p: PackingReportCancelledNotificationParams) =>
      `${p.sku} · ${p.workerName} báo ${p.qty} bộ - thủ kho huỷ, lý do: ${p.reason}`,
    recipients: (p: PackingReportCancelledNotificationParams) => ({
      roles: [BUSINESS_ROLES.PRODUCTION_MANAGER],
      userIds: [p.workerId],
    }),
  } satisfies NotificationTypeDef<PackingReportCancelledNotificationParams>,

  PALLET_SHORT_REPORTED: {
    category: 'RESULT',
    severity: 'WARNING',
    entityType: 'PALLET',
    title: (p: PalletShortNotificationParams) =>
      `Pallet ${p.palletCode}: Sơn báo thiếu ${p.loadQty - p.paintedQty} mảnh`,
    message: (p: PalletShortNotificationParams) =>
      `${p.lenhCode} · ${p.sku} · ${p.pieceName}: xếp ${p.loadQty}, sơn xong ${p.paintedQty} - lý do: ${p.reason}`,
    // Thủ kho Sơn: Phân phối nội bộ (tab Pallet nằm trong đó); QLSX: Tổng hợp lệnh SX.
    link: () => ({
      module: 'inbound_warehouse',
      page: 'xuat-sat',
      params: { sub: 'pallet' },
      alternatives: [{ module: 'production', page: 'ke-hoach' }],
    }),
    recipients: (p: PalletShortNotificationParams) => ({
      roles: [BUSINESS_ROLES.PRODUCTION_MANAGER],
      warehouseIds: [p.warehouseCode],
      warehouseScopeRoles: [BUSINESS_ROLES.WAREHOUSE_STAFF],
      warehouseScopeExcludeRoles: [BUSINESS_ROLES.PURCHASER],
    }),
  } satisfies NotificationTypeDef<PalletShortNotificationParams>,

  /** KCS chấm có lỗi (failedQty > 0) - báo tổ gửi (Phôi/Hàn/Sơn tuỳ nguồn) + QLSX. Không tự đóng
   *  (RESULT, không có hành động tiếp theo nào khoá bởi type này).
   *  VẪN KHÔNG `link` dù `?p=` đã sẵn (mục 22.2, khác STEEL_ISSUE_TO_PHOI/CUT_BUNDLE_TO_KCS/
   *  BATCH_TO_KCS ở trên) - 2 role nhận (tổ gửi + QLSX) cần 2 tab HÀNH ĐỘNG khác nhau trong CÙNG
   *  module `production` (tổ gửi cần `phoi-lenh-sx` để sửa/báo bù, QLSX không nằm trong điều kiện
   *  hiện tab đó ở `MfgApp.tsx` nên sẽ thấy màn trống) - đúng lớp vấn đề đã né ở
   *  PI_APPROVED_BY_BOSS (mục 16.2), chỉ khác là cùng module thay vì khác module. */
  QC_FAILED: {
    category: 'RESULT',
    severity: 'WARNING',
    entityType: 'QC_REVIEW',
    // 05/12/2026 (E06): có `stageLabel` thì nêu công đoạn + số lỗi + mảnh/đoạn (+ thiếu); thiếu thì giữ 2 câu cũ.
    title: (p: QcResultNotificationParams) =>
      p.stageLabel
        ? `${p.piCode}: KCS ${p.stageLabel} chấm lỗi ${p.failedQty}${p.itemLabel ? ` ${p.itemLabel}` : ''}${
            (p.shortQty ?? 0) > 0 ? `, thiếu ${p.shortQty}` : ''
          }`
        : p.detail
          ? `${p.piCode}: KCS chấm lỗi - ${p.detail}`
          : `${p.piCode}: KCS chấm lỗi ${p.failedQty}`,
    // Áp cho mọi đợt KCS chấm (Phôi / Hàn / Sơn): tài khoản thống kê không còn tự báo bù, trừ Vật tư TP.
    // 17/11/2026: đợt Cắt / công đoạn phụ truyền todo (việc cụ thể cho QLSX); P1 (18/11): Hàn / Sơn / pat / chân nhôm
    // KHÔNG truyền todo nên dùng câu mặc định (công nhân báo bù, KCS tự chấm đợt mới).
    // 05/12/2026 (E06): tin mới (có `stageLabel`) nêu nguyên nhân (`detail`) và chỉ nhắc "Vật tư TP" khi đúng là vật tư TP.
    message: (p: QcResultNotificationParams) => {
      if (!p.stageLabel) {
        return (
          p.todo ??
          (p.statsEntry
            ? `Tổ làm bù ${p.failedQty} rồi thống kê nhập bù; KCS tự chấm đợt mới. Vật tư TP thì báo bù ở Lệnh sản xuất.`
            : `Công nhân làm bù ${p.failedQty} rồi quét mã QR báo bù; KCS tự chấm đợt mới. Vật tư TP thì báo bù ở Lệnh sản xuất.`)
        );
      }
      const cause = p.detail?.trim().replace(/[.!?…]+$/u, '');
      const next =
        p.todo ??
        (/^vật tư/iu.test(p.itemLabel ?? '')
          ? 'Báo bù ở Lệnh sản xuất.'
          : p.statsEntry
            ? `Tổ làm bù ${p.failedQty} rồi thống kê nhập bù; KCS tự chấm đợt mới.`
            : `Công nhân làm bù ${p.failedQty} rồi quét mã QR báo bù; KCS tự chấm đợt mới.`);
      return cause ? `${cause}. ${next}` : next;
    },
    // 05/12/2026: tổ gửi (Phôi / Hàn / Sơn) mở "Lệnh sản xuất". QLSX không có tab đó (cùng phân hệ nên `alternatives` không
    // cứu được) - FE rơi về tab mặc định của QLSX.
    link: () => ({ module: 'production', page: 'phoi-lenh-sx' }),
    recipients: (p: QcResultNotificationParams) => ({
      roles: [p.senderRole, BUSINESS_ROLES.PRODUCTION_MANAGER],
      // Gói 2: xưởng bật thống kê nhập thì tài khoản thống kê của tổ (đúng xưởng) nhận thêm tin để nhập bù.
      ...(p.statsUserIds?.length ? { userIds: p.statsUserIds } : {}),
      // Tổ gỗ: thủ kho Gỗ (đúng kho) nhận tin để báo lại phần lỗi.
      ...(p.warehouseCodes?.length
        ? { warehouseIds: p.warehouseCodes, warehouseFamilies: false }
        : {}),
    }),
  } satisfies NotificationTypeDef<QcResultNotificationParams>,

  /** KCS chấm đạt (failedQty = 0) - báo QLSX. Đơn giản hoá so với plan gốc mục 7.5 ("gộp theo
   *  PI/ngày"): mỗi lượt duyệt phát 1 thông báo riêng, KHÔNG gộp theo ngày - xem changelog 2026-09-25
   *  mục 19.2 lý do (dedupeKey theo ngày dựa trên "count đã đọc lại từ thông báo cũ" dễ vỡ, rủi ro
   *  cao hơn lợi ích của 1 type chỉ mang tính thông tin). Không `link` (khác 3 type trên) - dù chỉ
   *  1 role (QLSX) nên VỀ MẶT KỸ THUẬT nối được, nhưng không có tab nào "về đúng việc vừa xảy ra"
   *  cho QLSX (khác Phôi/KCS có tab thao tác trực tiếp) - trỏ về `ke-hoach` (dashboard mặc định)
   *  không thêm giá trị gì so với việc QLSX tự bấm vào module của mình.
   */
  QC_PASSED: {
    category: 'RESULT',
    severity: 'INFO',
    entityType: 'QC_REVIEW',
    link: () => ({ module: 'production', page: 'ke-hoach' }),
    // 05/12/2026 (E06): có `stageLabel` + `passedQty` thì nêu công đoạn / số đạt / mảnh; tin gộp theo (lệnh, công đoạn, ngày) nên
    // nêu số đợt đạt trong ngày. Thiếu tham số thì giữ câu cũ.
    title: (p: QcPassedNotificationParams) =>
      p.stageLabel && p.passedQty != null
        ? `${p.piCode}: KCS ${p.stageLabel} đạt ${p.passedQty}${p.itemLabel ? ` ${p.itemLabel}` : ''}`
        : `${p.piCode}: KCS duyệt đạt`,
    message: (p: QcPassedNotificationParams) =>
      (p.note ??
        ((p.shortQty ?? 0) > 0 ? `KCS ghi thiếu ${p.shortQty} so với số báo.` : 'Không có lỗi.')) +
      ((p.passedToday ?? 0) > 1 ? ` Hôm nay ${p.passedToday} đợt đạt.` : ''),
    // Tổ gỗ: thủ kho Gỗ (đúng kho) nhận thêm để lập phiếu chuyển mảnh đạt sang kho Thành phẩm.
    recipients: (p: QcPassedNotificationParams) => ({
      roles: [BUSINESS_ROLES.PRODUCTION_MANAGER],
      ...(p.warehouseCodes?.length
        ? { warehouseIds: p.warehouseCodes, warehouseFamilies: false }
        : {}),
    }),
  } satisfies NotificationTypeDef<QcPassedNotificationParams>,

  // ─── Phase 3b, nhóm 7.5-ii "Xuất vật tư tiêu hao / vật tư thành phẩm / bao bì" (2026-09-28,
  // xem changelog mục 22) ───────────────────────────────────────────────────────────────────────
  /** Kho xuất vật tư tiêu hao (CO₂, dây hàn, bột sơn...) cho Hàn/Sơn - tổ nhận vào xác nhận đã
   *  nhận. Tự đóng khi tổ nhận `MaterialIssuesService.receive()`. 1 type dùng chung 2 stage (mirror
   *  QC_FAILED) - `link` cố định 1 page vì `han-son-xac-nhan-vat-tu` (MfgApp.tsx) là tab DÙNG
   *  CHUNG cho cả Hàn lẫn Sơn, tự chọn đúng `stage` theo `user.mfgRole` của người xem, không theo
   *  URL - khác BATH_TO_KCS phải rẽ link vì KCS xem Hàn/Sơn ở 2 TAB RIÊNG. */
  MATERIAL_ISSUE_TO_TEAM: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'MATERIAL_ISSUE',
    title: (p: MaterialIssueNotificationParams) =>
      `${p.piCode}: vật tư đã xuất - vào xác nhận nhận`,
    message: (p: MaterialIssueNotificationParams) =>
      `${matName(p)}: ${p.qty} ${p.unitLabel ?? p.unit}.`,
    link: () => ({ module: 'production', page: 'han-son-xac-nhan-vat-tu' }),
    recipients: (p: MaterialIssueNotificationParams) => ({
      roles: [p.stage === 'SON' ? BUSINESS_ROLES.SON_STAFF : BUSINESS_ROLES.HAN_STAFF],
    }),
  } satisfies NotificationTypeDef<MaterialIssueNotificationParams>,

  /** Kho xuất vật tư thành phẩm (Sắt La → Pat, thanh nhôm → chân nhôm...) cho Phôi - vào xác nhận
   *  đã nhận. Tự đóng khi Phôi `MaterialYieldIssuesService.receive()`. Cùng trang với
   *  STEEL_ISSUE_TO_PHOI (`XacNhanNhanSatPage.tsx` xử lý CẢ 2 loại "xác nhận nhận" của Phôi). */
  MATERIAL_YIELD_ISSUE_TO_PHOI: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'MATERIAL_YIELD_ISSUE',
    title: (p: MaterialIssueNotificationParams) =>
      `${p.piCode}: vật tư đã xuất - vào xác nhận nhận`,
    message: (p: MaterialIssueNotificationParams) =>
      `${matName(p)}: ${p.qty} ${p.unitLabel ?? p.unit}.`,
    link: () => ({ module: 'production', page: 'phoi-xac-nhan-nhan-sat' }),
    recipients: () => ({ roles: [BUSINESS_ROLES.PHOI_STAFF] }),
  } satisfies NotificationTypeDef<MaterialIssueNotificationParams>,

  /** Kho xuất vật tư đóng gói (tem nhãn, màng PE, túi zip...) cho PO - báo QLSX theo dõi tiến độ.
   *  KHÔNG có bước "nhận hàng" (`PackagingIssuesService` không có `receive()` - cả kho nguồn lẫn
   *  kho đích đều là thủ kho, xem doc comment đầu service đó) nên KHÔNG tự đóng (INFO thuần, không
   *  phải ACTION_REQUIRED) - đã chốt với người dùng TRƯỚC khi code ở mục 19.1 lúc rà toàn bộ bảng
   *  7.5. Không `link` - không có màn nào cho QLSX xem riêng "các lần xuất đóng gói", trỏ về
   *  `ke-hoach` (dashboard mặc định) không thêm giá trị gì (cùng lý do QC_PASSED). */
  PACKAGING_ISSUE_CREATED: {
    category: 'INFO',
    severity: 'INFO',
    entityType: 'PACKAGING_ISSUE',
    link: () => ({ module: 'production', page: 'ke-hoach' }),
    title: (p: MaterialIssueNotificationParams) => `${p.piCode}: vật tư đóng gói đã xuất`,
    message: (p: MaterialIssueNotificationParams) =>
      `${matName(p)}: ${p.qty} ${p.unitLabel ?? p.unit}.`,
    recipients: () => ({ roles: [BUSINESS_ROLES.PRODUCTION_MANAGER] }),
  } satisfies NotificationTypeDef<MaterialIssueNotificationParams>,

  // ─── Phase 3b, nhóm 7.5-iii "Chuyển kho ngoài đơn hàng" (2026-09-28, xem changelog mục 23) ────
  /** Phiếu chuyển kho vừa tạo (vật tư hoặc mảnh - `WarehouseTransfersService.create()`/
   *  `createPieceTransfer()`) - báo kho ĐÍCH vào xác nhận/từ chối. Tự đóng khi kho đích
   *  `confirm()` HOẶC `reject()` (cả 2 đều đưa phiếu rời PENDING). `link` trỏ tới sub-tab "Nhập nội
   *  bộ" của `NhapKhoPage.tsx` qua `link.params.sub` - lần ĐẦU TIÊN 1 type thực sự dùng tới
   *  `NotificationLink.params` (trường đã có sẵn nhưng `NotificationCenter.tsx`/
   *  `MyNotificationsPage.tsx` trước đây KHÔNG hề đọc, xem mục 23.2) vì `NhapKhoPage` có 2 sub-tab
   *  hoàn toàn khác chức năng ("Nhập kho" mua hàng vs "Nhập nội bộ" chuyển kho) chọn bằng local
   *  state - chỉ trỏ `page:'nhap-kho'` sẽ luôn rơi vào sub-tab SAI (mặc định "Nhập kho"), đúng lớp
   *  "gây hiểu lầm hơn không link" đã né nhiều lần trước (mục 12.6) nếu không sửa. */
  WAREHOUSE_TRANSFER_CREATED: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'WAREHOUSE_TRANSFER',
    // 05/12/2026 (E06): có `piCode` / `summary` thì nêu lệnh, hàng, kho đi - kho đến; thiếu thì giữ câu cũ.
    title: (p: WarehouseTransferNotificationParams) =>
      p.piCode
        ? `${p.piCode}: phiếu chuyển ${p.code} chờ xác nhận nhận hàng`
        : `Phiếu ${p.code} chờ xác nhận nhận hàng`,
    message: (p: WarehouseTransferNotificationParams) =>
      p.summary
        ? `${p.summary}, từ ${p.fromWarehouseName}${p.toWarehouseName ? ` sang ${p.toWarehouseName}` : ''}.`
        : `Từ ${p.fromWarehouseName}: ${p.itemCount} dòng.`,
    link: () => ({ module: 'inbound_warehouse', page: 'nhap-kho', params: { sub: 'noi-bo' } }),
    recipients: (p: WarehouseTransferNotificationParams & { toWarehouseCode: string }) => ({
      warehouseIds: [p.toWarehouseCode],
      warehouseScopeRoles: [BUSINESS_ROLES.WAREHOUSE_STAFF],
      warehouseScopeExcludeRoles: [BUSINESS_ROLES.PURCHASER],
    }),
  } satisfies NotificationTypeDef<
    WarehouseTransferNotificationParams & { toWarehouseCode: string }
  >,

  /** Kho đích từ chối phiếu (kèm lý do) - báo NGƯỜI TẠO phiếu. Không tự đóng (RESULT, không có
   *  hành động tiếp theo nào khoá bởi type này). `link` trỏ "Lịch sử kho" (`lich-su-kho`, tự scope
   *  theo kho của người xem, không cần tham số) - nơi DUY NHẤT xem lại phiếu đã REJECTED (mục
   *  "Nhập nội bộ" chỉ hiện phiếu PENDING, xem doc comment `NhapNoiBoSection`). An toàn nối 1 page
   *  cố định vì mọi kho (vat-tu-tp/phoi-son-han/thanh-pham) đều thấy tab này. */
  WAREHOUSE_TRANSFER_REJECTED: {
    category: 'RESULT',
    severity: 'WARNING',
    entityType: 'WAREHOUSE_TRANSFER',
    title: (p: WarehouseTransferNotificationParams) =>
      p.piCode ? `${p.piCode}: phiếu chuyển ${p.code} bị từ chối` : `Phiếu ${p.code} bị từ chối`,
    message: (p: WarehouseTransferNotificationParams) =>
      p.summary
        ? `${p.summary}, từ ${p.fromWarehouseName}${p.toWarehouseName ? ` sang ${p.toWarehouseName}` : ''}. Lý do: ${reasonText(p.reason)}.`
        : `Lý do: ${p.reason}`,
    // 05/12/2026 (E27): "Lịch sử kho" không có dòng nào cho phiếu bị từ chối. Có `piCode` thì mở "Xuất theo đơn hàng" (nơi lập lại
    // phiếu chuyển) nháy đúng lệnh; tin cũ / không có lệnh giữ "Lịch sử kho".
    link: (p: WarehouseTransferNotificationParams) =>
      p.piCode
        ? {
            module: 'inbound_warehouse',
            page: 'xuat-kho',
            params: { focus: `PI_CODE:${p.piCode}` },
          }
        : { module: 'inbound_warehouse', page: 'lich-su-kho' },
    recipients: (p: WarehouseTransferNotificationParams & { createdById: string }) => ({
      userIds: [p.createdById],
    }),
  } satisfies NotificationTypeDef<WarehouseTransferNotificationParams & { createdById: string }>,

  // ─── Phase 3b, nhóm 7.5-v "Chuyền kiểm có lỗi" (2026-09-28, xem changelog mục 24) ──────────
  /** Thủ kho ghi nhận 1 lần "Chuyền kiểm" (`ProductionInvoicesService.recordTransferCheck()`) có
   *  kèm lỗi - báo QLSX. Không tự đóng (RESULT, không có hành động tiếp theo nào khoá bởi type
   *  này - khác `ACTION_REQUIRED`, mảnh lỗi được xử lý ngoài phần mềm). Không `link` - màn "Chuyền
   *  kiểm" (`KhoChuyenKiemPage.tsx`) thuộc module `inbound_warehouse` (thủ kho thao tác), QLSX
   *  không có tab này trong module `production` của mình - trỏ vào sẽ vô nghĩa/gây hiểu lầm, đúng
   *  tinh thần mục 12.6. */
  TRANSFER_CHECK_DEFECT_FOUND: {
    category: 'RESULT',
    severity: 'WARNING',
    entityType: 'TRANSFER_CHECK_RESULT',
    // 05/12/2026 (E06): link nháy đúng lệnh (focus theo mã PI).
    link: (p: TransferCheckDefectNotificationParams) => ({
      module: 'production',
      page: 'ke-hoach',
      params: { focus: `PI_CODE:${rawPiCode(p)}` },
    }),
    title: (p: TransferCheckDefectNotificationParams) =>
      p.defectQty != null
        ? `${p.piCode}: chuyền kiểm lỗi ${p.defectQty} ${p.itemLabel ?? p.pieceName}`
        : `${p.piCode}: ${p.pieceName} chuyền kiểm có lỗi`,
    message: (p: TransferCheckDefectNotificationParams) =>
      p.defectCount > 1 ? `${p.reason} (và ${p.defectCount - 1} lỗi khác).` : `${p.reason}.`,
    recipients: () => ({ roles: [BUSINESS_ROLES.PRODUCTION_MANAGER] }),
  } satisfies NotificationTypeDef<TransferCheckDefectNotificationParams>,

  // ─── Phase 3b, nhóm 7.5-vi "Đóng gói xong → Sales" (2026-09-28, xem changelog mục 25) ──────
  /** SKU vừa đóng gói ĐỦ số lượng (`ProductionInvoicesService.recordPackaging()`, khi
   *  `packedQty` đạt đúng `productionOrder.quantity`) - báo Sales dòng đơn đã sẵn sàng giao. Tự
   *  nhiên chỉ bắn ĐÚNG 1 LẦN cho mỗi item (nghiệp vụ đã chặn `packedQty` vượt `totalQty` ngay từ
   *  `recordPackaging()`, nên gọi lại sau khi đã đủ luôn bị 400 - không cần dedupe/guard thêm).
   *  Không tự đóng (RESULT, Sales tự `shipItem()` khi thật sự giao, không phải hành động khoá bởi
   *  type này). `link` trỏ `sales/orders` (`OrderManagementPage.tsx`) - an toàn nối vì recipient
   *  chỉ 1 role SALES_STAFF, không lẫn role khác cần tab riêng. */
  PI_ITEM_PACKAGING_COMPLETE: {
    category: 'RESULT',
    severity: 'SUCCESS',
    entityType: 'PRODUCTION_INVOICE_ITEM',
    title: (p: PackagingCompleteNotificationParams) =>
      `${p.piCode}: ${p.factoryCode} đã đóng gói xong`,
    message: (p: PackagingCompleteNotificationParams) => `Đơn ${p.salesOrderCode} sẵn sàng giao.`,
    // entityId là id dòng PI (ProductionInvoiceItem) - danh sách đơn hàng khoá theo ĐƠN BÁN nên nháy theo mã đơn.
    link: (p: PackagingCompleteNotificationParams) => ({
      module: 'sales',
      page: 'orders',
      params: { focus: `SALES_ORDER_CODE:${p.salesOrderCode}` },
    }),
    recipients: () => ({ roles: [BUSINESS_ROLES.SALES_STAFF] }),
  } satisfies NotificationTypeDef<PackagingCompleteNotificationParams>,

  /** SKU đóng gói đủ số lượng - nhắc QLSX bấm "Kết thúc" (N1, 18/11/2026). ACTION_REQUIRED, tự đóng khi Kết thúc SKU
   *  (entityType PRODUCTION_INVOICE_ITEM, entityId = id SKU). dedupeKey người gọi đưa: `pi-item-ready-to-finish:<id SKU>`.
   *  Người nhận: vai QLSX, lọc xưởng theo mã lệnh (recipient-resolver). */
  PI_ITEM_READY_TO_FINISH: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'PRODUCTION_INVOICE_ITEM',
    title: (p: PiItemReadyToFinishParams) =>
      `${p.piCode} · ${p.factoryCode}: đã đóng gói đủ - bấm Kết thúc`,
    message: (p: PiItemReadyToFinishParams) =>
      `Đã đóng gói đủ ${p.quantity} bộ. Bấm “Kết thúc” SKU này để nhả hàng còn giữ cho lệnh và ghi lệnh hoàn thành. Không hoàn tác được.`,
    link: (p: PiItemReadyToFinishParams) => ({
      module: 'production',
      page: 'ke-hoach',
      params: { pi: p.piId, focus: `PRODUCTION_INVOICE_ITEM:${p.itemId}` },
    }),
    recipients: () => ({ roles: [BUSINESS_ROLES.PRODUCTION_MANAGER] }),
  } satisfies NotificationTypeDef<PiItemReadyToFinishParams>,

  /** Mảnh hàn xong (KCS Hàn đạt) của lệnh Phước An (xưởng không có kho Sơn) chờ chuyển sang kho Sơn - nhắc thủ kho Hàn lập
   *  phiếu ở "Xuất theo đơn hàng" (N1, 18/11/2026). ACTION_REQUIRED, entityType PRODUCTION_INVOICE, entityId = id lệnh.
   *  dedupeKey người gọi đưa: `pieces-to-paint-pending:<id lệnh>`. Tự đóng khi đã lập đủ phiếu (người gọi resolve). */
  PIECES_TO_PAINT_PENDING: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'PRODUCTION_INVOICE',
    title: (p: PiecesToPaintPendingParams) =>
      `${p.piCode}: ${p.pendingQty} mảnh hàn xong chờ chuyển sang ${p.paintWarehouseName}`,
    message: (p: PiecesToPaintPendingParams) =>
      `Mảnh cần sơn đã qua KCS Hàn đang ở ${p.weldWarehouseName}. Lập phiếu chuyển ở “Xuất theo đơn hàng” khi xe chở sang. Tin tự đóng khi đã lập phiếu đủ.`,
    link: () => ({ module: 'inbound_warehouse', page: 'xuat-kho' }),
    recipients: (p: PiecesToPaintPendingParams) => ({
      warehouseIds: p.weldWarehouseCodes,
      warehouseScopeRoles: [BUSINESS_ROLES.WAREHOUSE_STAFF],
      warehouseScopeExcludeRoles: [BUSINESS_ROLES.PURCHASER],
    }),
  } satisfies NotificationTypeDef<PiecesToPaintPendingParams>,

  // ─── Cắt sắt (Phase 1, xem lịch sử ở changelog 2026-09-25/26) ──────────────────────────────
  /** Tính xong + tự duyệt ngay (Sếp chốt 2026-08-15: không cần QLSX bấm duyệt riêng).
   *
   *  2026-09-26 (người dùng chốt): đây là type CẮT SẮT DUY NHẤT còn báo QLSX - 3 nhánh
   *  "không thành công" (cần duyệt tay / auto-duyệt lỗi / solver lỗi) đã bị BỎ HẲN (không chỉ bỏ
   *  `link` như lần sửa trước), quay lại đúng flow cũ: chỉ báo khi tính xong VÀ tự duyệt OK, im
   *  lặng ở mọi nhánh còn lại (vẫn có `logger.error`/`logger.warn` trong
   *  `cutting-proposals.service.ts` cho ai đọc log server). Lý do: 3 nhánh kia luôn trỏ ý "còn
   *  việc cần QLSX làm" nhưng KHÔNG có màn nào cho QLSX làm việc đó (mục 12.6 changelog
   *  2026-09-25) - thông báo không hành động được coi là nhiễu hơn là hữu ích ở giai đoạn này. */
  CUTTING_PROPOSAL_AUTO_APPROVED: {
    category: 'RESULT',
    severity: 'SUCCESS',
    entityType: 'CUTTING_PROPOSAL',
    title: (p: CuttingProposalNotificationParams) =>
      `Đề xuất cắt sắt cho ${p.poNumber} đã tính xong và tự động duyệt`,
    message: () => 'Đã tự trừ tồn kho và chuyển đề xuất mua hàng (nếu thiếu vật tư) sang Mua hàng.',
    recipients: cuttingProposalRecipients,
  } satisfies NotificationTypeDef<CuttingProposalNotificationParams>,

  // ─── Ngưỡng hao hụt mặc định (2026-09-30) ───────────────────────────────────────────────────
  /** KHSX đổi ngưỡng hao hụt mặc định cắt sắt -> báo Sếp + QLSX để biết và can thiệp nếu không đồng ý
   *  (không cần Sếp duyệt trước - đã có AuditLog). KHÔNG gắn `link`: 2 role nhận thuộc 2 module "nhà"
   *  khác nhau, 1 link không đúng cho cả hai (cùng lý do PI_APPROVED_BY_BOSS). */
  CUTTING_WASTE_DEFAULT_CHANGED: {
    category: 'INFO',
    severity: 'WARNING',
    // Giám đốc nhận qua tin sáng (hàng chờ); QLSX vẫn nhận tin lẻ.
    bossDigest: true,
    entityType: 'SYSTEM_CONFIG',
    title: (p: CuttingWasteDefaultChangedParams) =>
      `Ngưỡng hao hụt mặc định đổi: ${p.previous}% → ${p.next}%`,
    message: (p: CuttingWasteDefaultChangedParams) =>
      `${p.actorName} (KHSX) đổi ngưỡng hao hụt mặc định cho cắt sắt${
        p.reason ? ` — lý do: ${p.reason}` : ''
      }. Áp cho loại sắt chưa có ngưỡng riêng, mọi lượt tính từ giờ.`,
    recipients: () => ({ roles: [BUSINESS_ROLES.BOSS, BUSINESS_ROLES.PRODUCTION_MANAGER] }),
  } satisfies NotificationTypeDef<CuttingWasteDefaultChangedParams>,

  // ─── Solve trước → tạo PI (2026-09-30) ─────────────────────────────────────────────────────
  /** Lượt tính cắt sắt KHSX bấm ở "Tối ưu cắt sắt" đã xong VÀ dùng được (mọi loại sắt cắt được,
   *  không vượt ngưỡng) - báo đích danh người bấm để họ quay lại tạo lệnh sản xuất. Khác
   *  CUTTING_PROPOSAL_AUTO_APPROVED (báo QLSX sau khi Sếp duyệt, luồng cũ). */
  CUTTING_SOLVE_DONE: {
    category: 'RESULT',
    severity: 'SUCCESS',
    entityType: 'CUTTING_PROPOSAL',
    title: (p: CuttingSolveNotificationParams) => `Đã tính xong phương án cắt: ${p.label}`,
    // Gói 1 (08/12/2026): QLSX tính, KHSX tạo lệnh - người bấm Tính (QLSX) chỉ cần biết đã xong; KHSX nhận CUTTING_DRAFT_READY.
    message: (p: CuttingSolveNotificationParams) =>
      `${p.summary ?? 'Phương án dùng được'} - đã chuyển KHSX tạo lệnh sản xuất.`,
    link: cuttingSolverLink,
    recipients: (p: CuttingSolveNotificationParams) => ({ userIds: [p.requestedById] }),
    notifyActor: true,
  } satisfies NotificationTypeDef<CuttingSolveNotificationParams>,

  /** Gói 1 đổi cách làm (Quản lý 08/12/2026): QLSX tính xong phương án dùng được -> báo mọi KHSX có phương án chờ tạo lệnh. */
  CUTTING_DRAFT_READY: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'CUTTING_PROPOSAL',
    title: (p: CuttingSolveNotificationParams) =>
      `${p.imported ? 'Bảng cắt' : 'Phương án cắt'} chờ tạo lệnh: ${p.label}`,
    message: (p: CuttingSolveNotificationParams) =>
      `${p.summary ?? 'QLSX đã tính xong'} - vào "${CUT_SCREEN_NAME}" tạo lệnh sản xuất, hoặc "Trả lại" kèm lý do nếu chưa ổn.`,
    link: () => ({ module: 'production_plan', page: 'gom-cat', params: { tab: 'results' } }),
    recipients: () => ({ roles: [BUSINESS_ROLES.PRODUCTION_PLANNER] }),
  } satisfies NotificationTypeDef<CuttingSolveNotificationParams>,

  /** Lượt tính xong nhưng CHƯA dùng được (có loại sắt không cắt được / vượt ngưỡng) hoặc solver
   *  lỗi/hết giờ - người tính (QLSX) phải chỉnh (gộp khác, xin đặc cách, cây riêng) rồi tính lại.
   *  23/12/2026: lượt "tính lại theo xưởng" báo QLSX đã tính phương án gốc, kèm người bấm tính lại (alsoNotifyIds). */
  CUTTING_SOLVE_FAILED: {
    category: 'ALERT',
    severity: 'WARNING',
    entityType: 'CUTTING_PROPOSAL',
    title: (p: CuttingSolveNotificationParams) => `Phương án cắt chưa dùng được: ${p.label}`,
    // 05/12/2026: lý do đã là câu trọn (có lời khuyên riêng, kết thúc bằng dấu câu) thì không nối thêm lời khuyên chung - trước đây ra
    // "... - tính lại. - chỉnh tổ hợp/thông số ... rồi tính lại.".
    message: (p: CuttingSolveNotificationParams) => {
      const reason = p.reason?.trim();
      if (!reason) {
        return 'Chưa tính ra phương án dùng được - chỉnh tổ hợp/thông số ở "Tối ưu cắt sắt" rồi tính lại.';
      }
      return /[.!?]$/.test(reason)
        ? reason
        : `${reason} - chỉnh tổ hợp/thông số ở "Tối ưu cắt sắt" rồi tính lại.`;
    },
    link: cuttingSolverLink,
    recipients: (p: CuttingSolveNotificationParams) => ({
      userIds: [p.requestedById, ...(p.alsoNotifyIds ?? [])],
    }),
    notifyActor: true,
  } satisfies NotificationTypeDef<CuttingSolveNotificationParams>,

  /** Nháp chưa tạo lệnh tự huỷ vì Sales huỷ dòng / đổi số bộ (Tính cắt nháp đợt 5) - báo đích danh người tính phương án gốc
   *  (QLSX; 23/12/2026) để tính lại nếu cần. */
  CUTTING_DRAFT_CANCELLED: {
    category: 'ALERT',
    severity: 'WARNING',
    entityType: 'CUTTING_PROPOSAL',
    title: (p: CuttingSolveNotificationParams) =>
      `${p.imported ? 'Bảng cắt đã nhập bị huỷ' : 'Nháp tính cắt đã huỷ'}: ${p.label}`,
    message: (p: CuttingSolveNotificationParams) =>
      p.imported
        ? `${p.reason ?? 'Đơn hàng vừa đổi'} - bảng cắt này không dùng được nữa. Vào "Nhập bảng cắt" nhập lại nếu còn cần.`
        : `${p.reason ?? 'Đơn hàng vừa đổi'} - nháp này không dùng được nữa nên đã tự huỷ. Vào "Tối ưu cắt sắt" tính lại nếu còn cần.`,
    link: (p: CuttingSolveNotificationParams) =>
      p.imported ? cutImportLink('da-nhap') : cuttingSolverLink(),
    recipients: (p: CuttingSolveNotificationParams) => ({ userIds: [p.requestedById] }),
    notifyActor: true,
  } satisfies NotificationTypeDef<CuttingSolveNotificationParams>,

  /** Gói 1 (Quản lý 08/12/2026, câu 2a): KHSX "Trả lại" phương án QLSX tính kèm lý do - báo QLSX đã tính phương án gốc (kể cả khi
   *  phương án là lượt tính lại theo xưởng của KHSX; 23/12/2026) để tính lại.
   *  22/12/2026: Admin làm thay cũng trả lại được - tiêu đề không ghi vai người trả. */
  CUTTING_DRAFT_RETURNED: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'CUTTING_PROPOSAL',
    title: (p: CuttingSolveNotificationParams) =>
      `${p.imported ? 'Bảng cắt' : 'Phương án cắt'} bị trả lại: ${p.label}`,
    message: (p: CuttingSolveNotificationParams) =>
      `Lý do: ${(p.reason ?? '(không ghi)').replace(/[.\s]+$/u, '')}. ${
        p.imported
          ? 'Vào "Nhập bảng cắt" nhập lại.'
          : 'Vào "Tối ưu cắt sắt" tính lại cho các SKU này.'
      }`,
    link: (p: CuttingSolveNotificationParams) =>
      p.imported ? cutImportLink('da-nhap') : cuttingSolverLink(),
    recipients: (p: CuttingSolveNotificationParams) => ({ userIds: [p.requestedById] }),
  } satisfies NotificationTypeDef<CuttingSolveNotificationParams>,

  /** Xưởng nhập bảng cắt từ tool (26/12/2026) mà lệnh đã có đổi mã hàng / định mức, hoặc chưa có bảng nào: thống kê Phôi của xưởng và
   *  Admin nhập lại. Tự đóng khi nhập xong, lệnh huỷ hoặc đã xuất sắt - xem CutReimportService. */
  CUT_REIMPORT_NEEDED: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'PRODUCTION_INVOICE',
    title: (p: CutReimportNotificationParams) => `${p.piCode}: cần nhập lại bảng cắt`,
    message: (p: CutReimportNotificationParams) =>
      `${p.reason}. Vào "Nhập bảng cắt", mục "Cần nhập lại".`,
    link: () => cutImportLink('can-nhap-lai'),
    recipients: (p: CutReimportNotificationParams) => ({
      roles: [DEFAULT_ROLES.ADMIN],
      userIds: p.statsUserIds ?? [],
    }),
    notifyActor: true,
  } satisfies NotificationTypeDef<CutReimportNotificationParams>,

  // ─── Phase 3b, nhóm 7.5-iv "Xuất/nhận đan" (2026-09-28, xem changelog mục 26) ──────────────
  /** Kho vật tư-TP xuất mảnh cho 1 điểm đan (`WeavingIssuesService.create()`) - báo kho thành phẩm
   *  biết có hàng đang treo tại điểm đan đó, chờ nhận về. Tự đóng khi kho thành phẩm nhận ĐỦ
   *  (`WeavingIssuesService.receive()`, outstanding về đúng 0). Không nhắm đích danh 1 kho vật lý cụ
   *  thể như `WAREHOUSE_TRANSFER_CREATED` (nơi `toWarehouseId` do người tạo phiếu CHỌN TAY) - ở đây
   *  `WeavingIssue`/`WeavingReceipt` không lưu warehouseId nào cả (chỉ có productionOrderId/pieceId/
   *  weavingPointId, xem schema.prisma) nên phải báo CẢ GIA ĐÌNH kho 'thanh-pham' (mọi thủ kho
   *  thuộc gia đình đó, dù có nhiều kho vật lý - `warehouseCodes` do call site tự liệt kê qua
   *  `resolveThanhPhamWarehouseCodes()`, không phải field hiển thị). */
  /**
   * Điều phối đan (Đ2, 25/11/2026): đầu ngày hẹn mà hàng về (kể từ lúc hẹn) chưa đủ số hẹn - nhắc mọi Điều phối đan + người ghi hẹn. Tự đóng
   * khi về đủ / điểm đan hết giữ hàng / có lời hẹn mới (WeavingFollowUpReminderService, WeavingCoordinationService.createFollowUp).
   */
  WEAVING_PROMISE_DUE: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'WEAVING_FOLLOW_UP',
    title: (p: WeavingPromiseDueParams) =>
      `Điểm đan ${p.weavingPointName} chưa trả đủ hẹn: ${p.pieceName} - ${p.poNumber}`,
    message: (p: WeavingPromiseDueParams) =>
      `Hẹn trả ${p.promisedQty} mảnh ngày ${p.promisedDate}, từ lúc hẹn mới về ${p.returnedSince}. Điểm đan đang giữ ${p.heldQty}.`,
    link: (p: WeavingPromiseDueParams) => ({
      module: 'weaving_coordination',
      page: 'theo-doi',
      params: { point: p.weavingPointId ?? null },
    }),
    // Câu 17 (chốt 25/11/2026): nhắc MỌI tài khoản Điều phối đan (trước chỉ người ghi hẹn - Admin ghi thì điều phối không nhận) + người ghi.
    recipients: (p: WeavingPromiseDueParams) => ({
      roles: [BUSINESS_ROLES.WEAVING_COORDINATOR],
      userIds: [p.createdById],
    }),
    notifyActor: true,
  } satisfies NotificationTypeDef<WeavingPromiseDueParams>,
  WEAVING_ISSUE_TO_POINT: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'WEAVING_ALLOCATION',
    // 05/12/2026 (E05): có `piCode` thì đứng đầu câu (withLenhCode đổi sang số LSX) thay mã PO.
    title: (p: WeavingIssueNotificationParams) =>
      `${p.piCode ?? p.poNumber}: ${p.pieceName} đang chờ nhận về từ điểm đan ${p.weavingPointName}`,
    message: (p: WeavingIssueNotificationParams) => `Đang treo: ${p.outstandingQty}.`,
    link: () => ({ module: 'inbound_warehouse', page: 'nhap-dan' }),
    // 05/12/2026 (E08): có `warehouseCode` (kho nhận thành phẩm của lệnh) thì CHỈ thủ kho kho đó nhận, không báo cả 3 kho thành phẩm.
    recipients: (p: WeavingIssueNotificationParams & { warehouseCodes: string[] }) => ({
      warehouseIds: p.warehouseCode ? [p.warehouseCode] : p.warehouseCodes,
      warehouseScopeRoles: [BUSINESS_ROLES.WAREHOUSE_STAFF],
      warehouseScopeExcludeRoles: [BUSINESS_ROLES.PURCHASER],
    }),
  } satisfies NotificationTypeDef<WeavingIssueNotificationParams & { warehouseCodes: string[] }>,
  PURCHASE_RECEIVE_WAREHOUSE_CHANGED: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'PRODUCTION_INVOICE',
    title: (p: PurchaseReceiveWarehouseChangedParams) =>
      `Lệnh ${p.lenhCode} đổi xưởng: ${p.count} dòng mua chưa về đổi nơi nhận - báo nhà cung cấp`,
    message: (p: PurchaseReceiveWarehouseChangedParams) => p.summary,
    link: () => ({ module: 'purchasing', page: 'don-dat-hang' }),
    recipients: (p: PurchaseReceiveWarehouseChangedParams) =>
      p.buyerIds.length > 0 ? { userIds: p.buyerIds } : { roles: [BUSINESS_ROLES.PURCHASER] },
  } satisfies NotificationTypeDef<PurchaseReceiveWarehouseChangedParams>,
  /** Tự đóng khi kho cũ không còn hàng giữ cho lệnh (WarehouseTransfersService.resolveWorkshopMoveIfDone). */
  WORKSHOP_MOVE_NEEDED: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'PRODUCTION_INVOICE',
    title: (p: WorkshopMoveNeededParams) =>
      p.outsourced
        ? `Lệnh ${p.lenhCode} làm ở xưởng gia công ngoài: chuyển ${p.count} dòng hàng đang giữ sang ${p.toWarehouseName}`
        : `Lệnh ${p.lenhCode} đổi xưởng: chuyển ${p.count} dòng hàng đang giữ sang ${p.toWarehouseName}`,
    message: (p: WorkshopMoveNeededParams) => {
      const parts: string[] = [`Từ ${p.fromWarehouseName}.`];
      if (p.otherCount)
        parts.push(`Vật tư khác (${p.otherCount} dòng): lập phiếu chuyển được ngay.`);
      if (p.steelCount)
        parts.push(
          p.steelWaiting
            ? `Sắt (${p.steelCount} dòng): chờ KHSX bấm "Đã kiểm" phương án cắt rồi mới lập phiếu.`
            : `Sắt (${p.steelCount} dòng): lập phiếu chuyển được ngay.`,
        );
      parts.push('Lập phiếu ở "Xuất theo đơn hàng".');
      return parts.join(' ');
    },
    link: (p: WorkshopMoveNeededParams & { warehouseCodes?: string[] }) => ({
      module: 'inbound_warehouse',
      page: 'xuat-kho',
      ...(p.warehouseCodes?.[0] ? { params: { kho: p.warehouseCodes[0] } } : {}),
    }),
    recipients: (p: WorkshopMoveNeededParams & { warehouseCodes: string[] }) => ({
      warehouseIds: p.warehouseCodes,
      warehouseScopeRoles: [BUSINESS_ROLES.WAREHOUSE_STAFF],
      warehouseScopeExcludeRoles: [BUSINESS_ROLES.PURCHASER],
    }),
  } satisfies NotificationTypeDef<WorkshopMoveNeededParams & { warehouseCodes: string[] }>,
  /** Tự đóng khi vật tư kèm của phiếu mảnh đã nằm đủ trên phiếu vật tư, hoặc phiếu mảnh bị huỷ (IssueSlipsService). */
  WEAVING_MATERIALS_NEEDED: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'ISSUE_SLIP',
    title: (p: WeavingMaterialsNeededParams) =>
      `Cấp vật tư kèm đan cho ${p.weavingPointName} (phiếu ${p.slipCode})`,
    message: (p: WeavingMaterialsNeededParams) => `Mảnh: ${p.pieceSummary}.`,
    link: () => ({ module: 'inbound_warehouse', page: 'xuat-dan' }),
    recipients: (p: WeavingMaterialsNeededParams & { warehouseCodes: string[] }) => ({
      warehouseIds: p.warehouseCodes,
      warehouseScopeRoles: [BUSINESS_ROLES.WAREHOUSE_STAFF],
      warehouseScopeExcludeRoles: [BUSINESS_ROLES.PURCHASER],
    }),
  } satisfies NotificationTypeDef<WeavingMaterialsNeededParams & { warehouseCodes: string[] }>,
  // Chỉ Admin, mức WARNING (Sếp không nhận - quy ước 9.3). 1 thông báo/ngày (dedupeKey theo ngày, xem DataHealthService.notify),
  // tự đóng khi không còn dòng bất thường nào mở. Link tới khối "Kiểm tra dữ liệu" ở trang Admin "Tình trạng hệ thống".
  DATA_HEALTH_NEW_FINDINGS: {
    category: 'ALERT',
    severity: 'WARNING',
    entityType: 'DATA_HEALTH',
    title: (p: DataHealthNotificationParams) =>
      'Kiểm tra dữ liệu: ' +
      [
        p.newCount > 0 ? `${p.newCount} bất thường mới` : null,
        p.failedCount ? `${p.failedCount} phép kiểm lỗi` : null,
      ]
        .filter(Boolean)
        .join(', '),
    message: (p: DataHealthNotificationParams) =>
      [
        p.breakdown || null,
        p.failedCount ? `Lỗi khi kiểm: ${p.failed}` : null,
        `Đang mở tổng ${p.totalOpen}`,
      ]
        .filter(Boolean)
        .join('. ') + '.',
    link: () => ({ module: 'admin', page: 'system-status' }),
    recipients: () => ({ roles: [DEFAULT_ROLES.ADMIN] }),
  } satisfies NotificationTypeDef<DataHealthNotificationParams>,

  // ─── Bảng mốc / tin sáng (2026-10-29, changelog 2026-09-25 mục 32.24) ─────────────────────────
  // 1 tin/ngày/người nhận sau 07:00 giờ VN (dedupeKey theo ngày + người nhận), tin hôm trước tự đóng khi có tin mới. Không có
  // gì để báo thì không gửi. Tin sáng chung ở đây Sếp KHÔNG nhận (quy ước 9.3) - chỉ nhận DELIVERY_AT_RISK và MATERIALS_DEADLINE_ALERT
  // (CRITICAL) + chờ duyệt gửi ngay; Giám đốc có tin sáng RIÊNG (MORNING_BOSS_DIGEST, 10/12/2026) do BossDigestService gửi, gom 5 loại
  // "để biết" (cờ `bossDigest`: PURCHASE_DEMAND_DROPPED, STAGE_HANDOVER_OVERRIDE, CUTTING_WASTE_DEFAULT_CHANGED, PI_WORKSHOP_CHANGED,
  // PLAN_FILE_APPLIED) - các loại đó không gửi lẻ cho Giám đốc nữa mà vào hàng chờ (xem NotificationsService.emit).
  /** Vật tư cần về (Phần A – Đợt 4: quá hạn / hạn chót hôm nay / trong hạn về) - mỗi NV mua 1 tin chỉ vật tư mình phụ trách, mỗi kho
   *  nhận 1 tin cho thủ kho kho đó. */
  MORNING_MATERIALS_DIGEST: {
    category: 'INFO',
    severity: 'WARNING',
    entityType: 'MORNING_DIGEST',
    title: (p: MaterialsDigestNotificationParams) =>
      'Vật tư cần về: ' +
      [
        p.overdue > 0 ? `${p.overdue} quá hạn` : null,
        p.deadlineToday > 0 ? `${p.deadlineToday} hạn chót hôm nay` : null,
        p.inWindow > 0 ? `${p.inWindow} trong hạn về` : null,
      ]
        .filter(Boolean)
        .join(', '),
    message: (p: MaterialsDigestNotificationParams) => p.lines,
    link: () => ({
      module: 'purchasing',
      page: 'vat-tu-can-ve',
      params: { view: 'today' },
      alternatives: [
        { module: 'inbound_warehouse', page: 'vat-tu-can-ve', params: { view: 'today' } },
      ],
    }),
    recipients: (p: MaterialsDigestNotificationParams): RecipientCriteria => ({
      userIds: p.buyerIds,
      warehouseIds: p.warehouseCodes,
      warehouseScopeRoles: [BUSINESS_ROLES.WAREHOUSE_STAFF],
      warehouseScopeExcludeRoles: [BUSINESS_ROLES.PURCHASER],
    }),
  } satisfies NotificationTypeDef<MaterialsDigestNotificationParams>,

  /** nghiệp vụ 4c (03/12): tin sáng riêng cho tổ Phôi - mảnh đang "Chưa có phôi" (không gồm "Chờ KCS", đó là việc của KCS).
   *  Mỗi người 1 tin theo xưởng của mình; dedupeKey theo ngày + người nhận. */
  MORNING_PHOI_WAITING_DIGEST: {
    category: 'INFO',
    severity: 'WARNING',
    entityType: 'MORNING_DIGEST',
    title: (p: PhoiWaitingDigestNotificationParams) =>
      `Chưa có phôi: ${p.pieceCount} mảnh ở ${p.orderCount} lệnh`,
    message: (p: PhoiWaitingDigestNotificationParams) => p.lines,
    link: () => ({
      module: 'production',
      page: 'dong-bo-phoi-han',
      params: { loc: 'chua-co-phoi' },
    }),
    recipients: (p: PhoiWaitingDigestNotificationParams): RecipientCriteria => ({
      userIds: p.recipientIds,
    }),
  } satisfies NotificationTypeDef<PhoiWaitingDigestNotificationParams>,

  /** Tin sáng tổ Phôi (nghiệp vụ 4c) không gửi được (vd không tải được số Hàn) - báo Admin, 1 thông báo/ngày, tự đóng khi tin gửi được.
   *  Máy tự thử lại mỗi giờ nên không có nút chạy lại. */
  MORNING_PHOI_DIGEST_FAILED: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'MORNING_DIGEST',
    title: () => 'Tin sáng tổ Phôi chưa gửi được',
    message: (p: PhoiDigestFailedNotificationParams) =>
      `Tin sáng tổ Phôi hôm nay chưa gửi được: ${p.reason}. Máy tự thử lại mỗi giờ.`,
    // Chỉ Admin nhận; Admin chỉ mở được phân hệ admin.
    link: () => ({ module: 'admin', page: 'system-status' }),
    recipients: () => ({ roles: [DEFAULT_ROLES.ADMIN] }),
  } satisfies NotificationTypeDef<PhoiDigestFailedNotificationParams>,

  /** Gói màn Sếp (10/12/2026): tin 7 giờ sáng của Giám đốc - việc chờ duyệt, lệnh trễ / sắp trễ hạn giao, vật tư tới hạn chót và các tin
   *  "để biết" đã gom. Người nhận = tài khoản BOSS không có mfgRole (`findBossDigestRecipientIds`). Mỗi người 1 tin / ngày
   *  (dedupeKey `MORNING_BOSS_DIGEST:<ngày>:<userId>`), tin hôm trước tự đóng khi có tin mới. Không gom được gì thì không gửi. */
  MORNING_BOSS_DIGEST: {
    category: 'INFO',
    severity: 'INFO',
    entityType: 'MORNING_DIGEST',
    title: (p: BossDigestNotificationParams) => `Tin sáng: ${p.summary}`,
    message: (p: BossDigestNotificationParams) => p.lines,
    link: () => ({ module: 'boss', page: 'xem-nhanh' }),
    recipients: (p: BossDigestNotificationParams): RecipientCriteria => ({
      userIds: p.recipientIds,
    }),
  } satisfies NotificationTypeDef<BossDigestNotificationParams>,

  /** Tin sáng Giám đốc không dựng / gửi được - báo Admin, 1 thông báo/ngày, tự đóng khi tin gửi được (hoặc Admin bấm gửi lại thành
   *  công). Máy tự thử lại sau 60 phút; Admin làm bù bằng nút "Gửi lại tin sáng" ở Tình trạng hệ thống. */
  MORNING_BOSS_DIGEST_FAILED: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'MORNING_DIGEST',
    title: () => 'Tin sáng Giám đốc chưa gửi được',
    message: (p: BossDigestFailedNotificationParams) =>
      `Tin sáng Giám đốc chưa gửi được: ${p.reason}. Máy tự thử lại sau 60 phút.`,
    link: () => ({ module: 'admin', page: 'system-status' }),
    recipients: () => ({ roles: [DEFAULT_ROLES.ADMIN] }),
  } satisfies NotificationTypeDef<BossDigestFailedNotificationParams>,

  /** Không ghi được hàng chờ tin sáng khi phát tin "để biết" - tin đó được gửi lẻ cho Giám đốc như cũ; báo Admin để sửa. 1 thông báo /
   *  ngày (dedupeKey theo ngày). Mức cảnh báo (không phải "cần xử lý"): không có bước nghiệp vụ nào để đóng, Admin đọc rồi xem log. */
  BOSS_DIGEST_QUEUE_FAILED: {
    category: 'ALERT',
    severity: 'WARNING',
    entityType: 'MORNING_DIGEST',
    title: () => 'Không ghi được hàng chờ tin sáng Giám đốc',
    message: (p: BossDigestQueueFailedNotificationParams) =>
      `Tin "${p.failedType}" không vào được hàng chờ tin sáng (${p.reason}); tin đó đã gửi lẻ cho Giám đốc. Xem log máy chủ.`,
    link: () => ({ module: 'admin', page: 'system-status' }),
    recipients: () => ({ roles: [DEFAULT_ROLES.ADMIN] }),
  } satisfies NotificationTypeDef<BossDigestQueueFailedNotificationParams>,

  /** Tin sáng 7h "vật tư sắp thiếu" (03/12) cho Kế hoạch + Mua hàng, lấy từ màn "Thiếu vật tư cả xưởng". 1 tin/ngày toàn hệ thống. */
  MORNING_SHORTAGE_DIGEST: {
    category: 'INFO',
    severity: 'WARNING',
    entityType: 'MORNING_DIGEST',
    title: (p: MaterialsShortageDigestNotificationParams) =>
      `Vật tư sắp thiếu trong ${p.horizonDays} ngày: ${p.shortCount} vật tư` +
      (p.overdueOrderedCount > 0
        ? `, ${p.overdueOrderedCount} vật tư đã đặt quá hạn nhập kho`
        : ''),
    message: (p: MaterialsShortageDigestNotificationParams) => p.lines,
    link: () => ({
      module: 'production_plan',
      page: 'vat-tu-can-ve',
      params: { tab: 'short' },
      alternatives: [{ module: 'purchasing', page: 'vat-tu-can-ve', params: { tab: 'short' } }],
    }),
    recipients: (): RecipientCriteria => ({
      roles: [BUSINESS_ROLES.PRODUCTION_PLANNER, BUSINESS_ROLES.PURCHASER],
    }),
  } satisfies NotificationTypeDef<MaterialsShortageDigestNotificationParams>,

  /** Tin sáng vật tư sắp thiếu không gửi được - báo Admin, 1 thông báo/ngày, tự đóng khi tin gửi được. Máy tự thử lại mỗi giờ. */
  MORNING_SHORTAGE_DIGEST_FAILED: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'MORNING_DIGEST',
    title: () => 'Tin sáng vật tư sắp thiếu chưa gửi được',
    message: (p: MaterialsShortageDigestFailedNotificationParams) =>
      `Tin sáng vật tư sắp thiếu hôm nay chưa gửi được: ${p.reason}. Máy tự thử lại mỗi giờ.`,
    // Chỉ Admin nhận; Admin chỉ mở được phân hệ admin.
    link: () => ({ module: 'admin', page: 'system-status' }),
    recipients: () => ({ roles: [DEFAULT_ROLES.ADMIN] }),
  } satisfies NotificationTypeDef<MaterialsShortageDigestFailedNotificationParams>,

  /** Phần A – Đợt 4 (YC6, Sếp câu 1): tới hạn chót mà vật tư chưa về đủ → báo KHSX + Sếp. CRITICAL nên NotificationsService tự thêm
   *  Sếp. 1 tin/ngày (dedupeKey theo ngày), tự đóng khi mọi dòng đó đã về đủ hoặc sang ngày mới. */
  MATERIALS_DEADLINE_ALERT: {
    category: 'ALERT',
    severity: 'CRITICAL',
    entityType: 'MATERIALS_DUE',
    title: (p: MaterialsDeadlineAlertNotificationParams) =>
      'Vật tư tới hạn chót chưa về đủ: ' +
      [
        p.deadlineToday > 0 ? `${p.deadlineToday} hạn chót hôm nay` : null,
        p.overdue > 0 ? `${p.overdue} quá hạn` : null,
      ]
        .filter(Boolean)
        .join(', '),
    message: (p: MaterialsDeadlineAlertNotificationParams) => p.lines,
    link: () => ({
      module: 'production_plan',
      page: 'vat-tu-can-ve',
      params: { view: 'all' },
      alternatives: [
        { module: 'purchasing', page: 'vat-tu-can-ve', params: { view: 'all' } },
        { module: 'inbound_warehouse', page: 'vat-tu-can-ve', params: { view: 'all' } },
      ],
    }),
    recipients: () => ({ roles: [BUSINESS_ROLES.PRODUCTION_PLANNER] }),
  } satisfies NotificationTypeDef<MaterialsDeadlineAlertNotificationParams>,

  /** Mốc sản xuất trễ / sắp tới hạn / tới ngày Phôi chưa Bắt đầu - báo KHSX + QLSX. */
  MORNING_PRODUCTION_DIGEST: {
    category: 'INFO',
    severity: 'WARNING',
    entityType: 'MORNING_DIGEST',
    title: (p: ProductionDigestNotificationParams) =>
      'Tiến độ hôm nay: ' +
      [
        p.late > 0 ? `${p.late} mốc trễ` : null,
        p.dueSoon > 0 ? `${p.dueSoon} mốc sắp tới hạn` : null,
        p.notStarted > 0 ? `${p.notStarted} lệnh chưa bắt đầu` : null,
        // Phần A – Đợt 3
        (p.packagingNotStarted ?? 0) > 0
          ? `${p.packagingNotStarted} lệnh chưa bắt đầu đóng gói`
          : null,
        (p.lowOutput ?? 0) > 0 ? `${p.lowOutput} công đoạn chưa đủ 1 cont hôm qua` : null,
      ]
        .filter(Boolean)
        .join(', '),
    message: (p: ProductionDigestNotificationParams) => p.lines,
    link: () => MILESTONE_BOARD_LINK,
    recipients: () => ({
      roles: [BUSINESS_ROLES.PRODUCTION_PLANNER, BUSINESS_ROLES.PRODUCTION_MANAGER],
    }),
  } satisfies NotificationTypeDef<ProductionDigestNotificationParams>,

  /** Hạn giao còn ≤ 2 ngày hoặc đã qua mà chưa đóng gói đủ. CRITICAL nên NotificationsService tự thêm Sếp. 1 thông báo mở/dòng
   *  SKU (dedupeKey theo dòng), tự đóng khi đã đóng gói đủ hoặc lệnh Kết thúc. */
  DELIVERY_AT_RISK: {
    category: 'ALERT',
    severity: 'CRITICAL',
    entityType: 'PRODUCTION_INVOICE_ITEM',
    title: (p: DeliveryAtRiskNotificationParams) =>
      `${p.piCode} · ${p.skuCode}: nguy cơ trễ hạn giao`,
    message: (p: DeliveryAtRiskNotificationParams) =>
      `Hạn giao ${p.deliveryDate} (${p.daysLeft < 0 ? `đã trễ ${-p.daysLeft} ngày` : p.daysLeft === 0 ? 'hôm nay' : `còn ${p.daysLeft} ngày`}), mới đóng gói ${p.packed}/${p.total}.`,
    link: () => MILESTONE_BOARD_LINK,
    recipients: () => ({
      roles: [BUSINESS_ROLES.PRODUCTION_PLANNER, BUSINESS_ROLES.PRODUCTION_MANAGER],
    }),
  } satisfies NotificationTypeDef<DeliveryAtRiskNotificationParams>,

  // ─── Phần A – Đợt 2 (YC12 12.3/12.5): đổi xưởng cơ khí của lệnh chờ QLSX / đã gửi Sếp / đã duyệt ───────────────────────
  /** KHSX (hoặc Admin) đổi xưởng (`ProductionInvoicesService.changeWorkshop`, từ 16/11/2026) - chỉ khi lệnh chưa xuất sắt/vật tư.
   *  Báo Sếp (v8 12.5) + KHSX (lập kế hoạch theo xưởng) + QLSX (hàng đợi tổ đổi theo). Link "Tổng hợp lệnh SX" theo lệnh: `boss`
   *  đứng đầu (Sếp mở được mọi phân hệ), KHSX / QLSX rơi xuống phân hệ của mình. Người đổi bị loại qua actorId lúc emit. */
  PI_WORKSHOP_CHANGED: {
    category: 'INFO',
    severity: 'WARNING',
    // Giám đốc nhận qua tin sáng (hàng chờ); KHSX + QLSX vẫn nhận tin lẻ.
    bossDigest: true,
    entityType: 'PRODUCTION_INVOICE',
    title: (p: PiWorkshopChangedNotificationParams) =>
      `${p.displayCode}: đổi xưởng ${p.fromWorkshop ?? '(chưa có)'} → ${p.toWorkshop}`,
    message: buildPiWorkshopChangedMessage,
    link: (p: PiWorkshopChangedNotificationParams) =>
      p.approved === false
        ? // Lệnh chưa duyệt hết: "Tổng hợp lệnh SX" không hiện -> tới màn chờ duyệt / lệnh SX (FE gắn focus theo entityId).
          {
            module: 'boss',
            page: 'cho-duyet',
            alternatives: [
              { module: 'production_plan', page: 'lenh-sx' },
              { module: 'production', page: 'lenh-sx' },
            ],
          }
        : {
            module: 'boss',
            page: 'thong-ke',
            params: { focus: `PI_CODE:${rawPiCode(p)}` },
            alternatives: [
              {
                module: 'production_plan',
                page: 'thongke',
                params: { focus: `PI_CODE:${rawPiCode(p)}` },
              },
              // QLSX: không còn thấy lệnh ở "Tổng hợp lệnh SX" (lọc theo xưởng) -> mở "Sản lượng xưởng" (mặc định tab Chia máy cắt, nơi lệnh đổi xưởng hiện / mất).
              { module: 'production', page: 'san-luong-xuong' },
            ],
          },
    recipients: () => ({
      roles: [
        BUSINESS_ROLES.BOSS,
        BUSINESS_ROLES.PRODUCTION_PLANNER,
        BUSINESS_ROLES.PRODUCTION_MANAGER,
      ],
    }),
  } satisfies NotificationTypeDef<PiWorkshopChangedNotificationParams>,

  // ─── Phần A – Đợt 3 (YC10, V4-5): xưởng QLSX chọn khác xưởng dùng để đề xuất mốc ────────────────────────────────────────
  /** Đổi xưởng (KHSX bấm; QLSX chỉ chọn xưởng lúc gửi Sếp khi SKU chưa có xưởng) mà số ngày Phôi-Hàn-Sơn theo xưởng mới khác số
   *  ngày đang đặt -> KHSX mở "Sửa thời hạn" đặt lại. Chỉ báo, không chặn (năng lực chỉ để cảnh báo - v8 10.12).
   *  `notifyActor`: KHSX tự đổi xưởng vẫn phải nhận nhắc việc này (mặc định người bấm bị loại khỏi người nhận). */
  PI_TIMELINE_NEEDS_REPLAN: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    notifyActor: true,
    entityType: 'PRODUCTION_INVOICE',
    title: (p: PiTimelineReplanNotificationParams) =>
      `${p.displayCode}: đặt lại mốc theo ${p.workshopName}`,
    message: (p: PiTimelineReplanNotificationParams) => p.lines.join('; '),
    link: (p: PiTimelineReplanNotificationParams) => ({
      module: 'production_plan',
      page: 'lenh-sx',
      params: { focus: `PI_CODE:${rawPiCode(p)}` },
    }),
    recipients: () => ({
      roles: [BUSINESS_ROLES.PRODUCTION_PLANNER],
    }),
  } satisfies NotificationTypeDef<PiTimelineReplanNotificationParams>,
  /** Đổi xưởng lệnh đã có phương án cắt APPROVED -> KHSX xem lại phương án rồi bấm "Đã kiểm". Tự đóng khi KHSX bấm "Đã kiểm".
   *  `notifyActor`: KHSX tự đổi xưởng vẫn phải nhận nhắc việc này (mặc định người bấm bị loại khỏi người nhận). */
  PI_CUTTING_RECHECK_REQUIRED: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    notifyActor: true,
    entityType: 'PRODUCTION_INVOICE',
    title: (p: PiCuttingRecheckNotificationParams) =>
      `${p.displayCode}: đổi xưởng → cần kiểm lại phương án cắt`,
    message: (p: PiCuttingRecheckNotificationParams) =>
      `Lệnh đổi xưởng ${p.fromWorkshop ?? '(chưa có)'} → ${p.toWorkshop}. Vào "${CUT_SCREEN_NAME}" xem lại phương án cắt rồi bấm "Đã kiểm" - chưa bấm thì Sếp chưa duyệt được và kho chưa được chuyển / xuất sắt cho lệnh này.`,
    link: (p: PiCuttingRecheckNotificationParams) => ({
      module: 'production_plan',
      page: 'gom-cat',
      params: { focus: `PI_CODE:${rawPiCode(p)}` },
    }),
    // 08/12/2026: IT chốt giữ KHSX kiểm (gói 1 từng chuyển sang QLSX xưởng mới).
    recipients: () => ({
      roles: [BUSINESS_ROLES.PRODUCTION_PLANNER],
    }),
  } satisfies NotificationTypeDef<PiCuttingRecheckNotificationParams>,
  // ─── Người B – Đợt 10b (YC5 5.5-5.7): kho thành phẩm xuất hàng theo booking ─────────────────────────────────────────────
  /** Sales xác nhận booking -> thủ kho thành phẩm của kho gom hàng biết có cont cần đóng. Tự đóng khi kho xác nhận xuất / booking huỷ. */
  BOOKING_TO_SHIP: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'BOOKING',
    title: (p: BookingToShipNotificationParams) =>
      `Booking ${p.bookingNo} (${p.customerName}): ${p.totalQty} bộ cần đóng cont`,
    message: (p: BookingToShipNotificationParams) =>
      `Lấy cont ${p.pickupDate} · CUT OFF ${p.cutOff}. Gom hàng về kho, đóng cont xong thì in phiếu xuất, cho ký và xác nhận ở "Xuất theo đơn hàng".`,
    link: (p: BookingToShipNotificationParams) => ({
      module: 'inbound_warehouse',
      page: 'xuat-kho',
      params: { focus: `BOOKING:${p.bookingId}` },
    }),
    recipients: (p: BookingToShipNotificationParams): RecipientCriteria => ({
      warehouseIds: [p.warehouseCode],
      warehouseScopeRoles: [BUSINESS_ROLES.WAREHOUSE_STAFF],
      warehouseScopeExcludeRoles: [BUSINESS_ROLES.PURCHASER],
    }),
  } satisfies NotificationTypeDef<BookingToShipNotificationParams>,

  /** Kho thành phẩm xác nhận đã xuất booking -> báo Sales tạo booking (số thực xuất, phần chưa xuất về lại "còn lại" của đơn).
   *  Xuất thiếu: báo thêm cả nhóm Sales + KHSX (lượt 6, 30/11/2026). */
  BOOKING_SHIPPED: {
    category: 'RESULT',
    severity: 'SUCCESS',
    entityType: 'BOOKING',
    title: (p: BookingShippedNotificationParams) =>
      `Booking ${p.bookingNo} (${p.customerName}) đã xuất ${p.shippedQty}/${p.bookedQty} bộ`,
    message: (p: BookingShippedNotificationParams) =>
      p.shippedQty < p.bookedQty
        ? `Thiếu ${p.bookedQty - p.shippedQty} bộ so với booking - phần này quay về "còn lại" của đơn, xếp vào booking sau.`
        : 'Đã xuất đủ số đã xếp.',
    link: (p: BookingShippedNotificationParams) => ({
      module: 'sales',
      page: 'bookings',
      params: { focus: `BOOKING:${p.bookingId}` },
      // KHSX không vào được màn Booking của Sales - mở Thống kê kế hoạch.
      alternatives: [{ module: 'production_plan', page: 'thongke' }],
    }),
    // Lượt 6 (Quản lý chốt 30/11/2026 câu 16): load xong mà thiếu thì báo thêm CẢ nhóm Sales + KHSX (thùng lẻ cần xếp booking sau /
    // lên kế hoạch bù); xuất đủ thì chỉ báo người tạo booking như cũ.
    recipients: (p: BookingShippedNotificationParams): RecipientCriteria => ({
      userIds: [p.createdById],
      ...(p.shippedQty < p.bookedQty
        ? { roles: [BUSINESS_ROLES.SALES_STAFF, BUSINESS_ROLES.PRODUCTION_PLANNER] }
        : {}),
    }),
  } satisfies NotificationTypeDef<BookingShippedNotificationParams>,
  FG_UNASSIGNED_STOCK: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'FG_UNASSIGNED_STOCK',
    title: (p: FgUnassignedStockNotificationParams) =>
      `${khoLabel(p.warehouseName)}: ${p.qty} bộ ${p.sku} "chưa rõ PO" ở ô ${p.locationCode}`,
    message: () =>
      'Thủ kho đếm đầu kỳ ra hàng chưa rõ thuộc PO nào - gán PO để load cont được (chưa gán thì không load).',
    link: () => ({ module: 'sales', page: 'hang-chua-ro-po' }),
    recipients: (p: FgUnassignedStockNotificationParams): RecipientCriteria => ({
      userIds: p.ownerIds,
      ...(p.allSales ? { roles: [BUSINESS_ROLES.SALES_STAFF] } : {}),
    }),
  } satisfies NotificationTypeDef<FgUnassignedStockNotificationParams>,

  // ─── Phần A – Đợt 10a (YC5 5.8): booking sắp đến hạn mà chưa đủ hàng ─────────────────────────────────────────────────────
  /** Booking có ngày hạn (lấy cont / CUT OFF) ≤ ngày mai mà "chưa đủ hàng" (= đã đóng gói − đã xuất). 1 thông báo mở/booking
   *  (dedupeKey theo booking), `BookingAlertsService` gửi lại khi sang ngày mới và tự đóng khi đủ hàng / booking huỷ / đã xuất. */
  BOOKING_SHORT: {
    category: 'ALERT',
    severity: 'WARNING',
    entityType: 'BOOKING',
    title: (p: BookingShortNotificationParams) =>
      `Booking ${p.bookingNo} (${p.customerName}): chưa đủ hàng`,
    message: (p: BookingShortNotificationParams) =>
      `${p.dueKind} ${p.dueDate} (${p.daysLeft < 0 ? `đã trễ ${-p.daysLeft} ngày` : p.daysLeft === 0 ? 'hôm nay' : 'ngày mai'}) - còn thiếu ${p.shortQty} bộ ở ${p.shortLines} dòng: ${p.lines}. "Chưa đủ hàng" = đã đóng gói − đã xuất của từng lệnh.`,
    link: (p: BookingShortNotificationParams) => ({
      module: 'sales',
      page: 'bookings',
      params: { focus: `BOOKING:${p.bookingId}` },
      alternatives: [
        { module: 'production_plan', page: 'thongke' },
        { module: 'inbound_warehouse', page: 'xuat-kho' },
      ],
    }),
    recipients: (p: BookingShortNotificationParams): RecipientCriteria => ({
      roles: [BUSINESS_ROLES.SALES_STAFF, BUSINESS_ROLES.PRODUCTION_PLANNER],
      warehouseIds: p.warehouseCode ? [p.warehouseCode] : [],
      warehouseScopeRoles: [BUSINESS_ROLES.WAREHOUSE_STAFF],
      warehouseScopeExcludeRoles: [BUSINESS_ROLES.PURCHASER],
    }),
  } satisfies NotificationTypeDef<BookingShortNotificationParams>,
  // ─── Phần A – Đợt 9 (YC2): đổi mốc lệnh đã duyệt ──────────────────────────────────────────────────────────────────────
  /** Lô đổi mốc chờ Sếp duyệt lại. ACTION_REQUIRED tới Sếp, tự đóng khi lô hết yêu cầu chờ (Sếp quyết xong / KHSX huỷ hết). */
  DEADLINE_CHANGE_PENDING: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'DEADLINE_CHANGE_BATCH',
    title: (p: DeadlineChangePendingNotificationParams) =>
      `Đổi mốc chờ duyệt: ${p.skuCount} SKU (${deadlineChangeCodes(p.lenhCodes)})`,
    message: (p: DeadlineChangePendingNotificationParams) =>
      `${p.requestedByName} gửi đổi mốc ${p.skuCount} SKU của lệnh đã duyệt${p.source === 'EXCEL' ? ' (từ file Excel)' : ''}. Mốc cũ vẫn chạy tới khi Sếp duyệt.`,
    link: () => ({ module: 'boss', page: 'cho-duyet', params: { filter: 'doi-moc' } }),
    recipients: () => ({ roles: [BUSINESS_ROLES.BOSS] }),
  } satisfies NotificationTypeDef<DeadlineChangePendingNotificationParams>,

  /** Sếp đã quyết lô đổi mốc - báo KHSX người gửi (đích danh). */
  DEADLINE_CHANGE_DECIDED: {
    category: 'RESULT',
    severity: 'INFO',
    entityType: 'DEADLINE_CHANGE_BATCH',
    title: (p: DeadlineChangeDecidedNotificationParams) =>
      p.approved > 0
        ? `Sếp đã duyệt đổi mốc ${p.approved}/${p.total} SKU`
        : `Sếp từ chối đổi mốc ${p.total} SKU`,
    message: (p: DeadlineChangeDecidedNotificationParams) =>
      p.rejected > 0
        ? `Từ chối ${p.rejected} SKU (giữ mốc cũ). Lý do: ${p.reason ?? '(không ghi)'}`
        : 'Mốc mới đã áp dụng.',
    link: () => ({ module: 'production_plan', page: 'lenh-sx' }),
    recipients: (p: DeadlineChangeDecidedNotificationParams) => ({ userIds: [p.requestedById] }),
  } satisfies NotificationTypeDef<DeadlineChangeDecidedNotificationParams>,

  /** KHSX áp file Kế hoạch SX đã ký - đổi thẳng mốc (kể cả lệnh Sếp đã duyệt, không chờ duyệt lại). Báo Sếp để thấy lệnh trễ hạn giao. */
  PLAN_FILE_APPLIED: {
    category: 'INFO',
    severity: 'WARNING',
    // Chỉ Giám đốc là người nhận: BOSS không mfgRole nhận qua tin sáng (hàng chờ), BOSS có mfgRole vẫn nhận tin lẻ.
    bossDigest: true,
    entityType: 'PLAN_FILE',
    title: (p: PlanFileAppliedNotificationParams) =>
      `Áp file Kế hoạch SX: ${p.lenhCount} lệnh đổi mốc` +
      (p.late.length > 0 ? `, ${p.late.length} lệnh trễ hạn giao` : ''),
    message: (p: PlanFileAppliedNotificationParams) => {
      const head = `${p.actorName} áp file "${p.fileName}" (đã ký duyệt): đổi thẳng mốc ${p.skuCount} SKU, không chờ duyệt lại.`;
      if (p.late.length === 0) return head;
      const shown = p.late
        .slice(0, PLAN_FILE_LATE_SHOWN)
        .map((l) => `${l.lenhCode} (${l.days} ngày)`)
        .join(', ');
      const more =
        p.late.length > PLAN_FILE_LATE_SHOWN
          ? ` và ${p.late.length - PLAN_FILE_LATE_SHOWN} lệnh khác`
          : '';
      return `${head} Trễ hạn giao: ${shown}${more}.`;
    },
    link: () => ({ module: 'boss', page: 'thong-ke' }),
    recipients: () => ({ roles: [BUSINESS_ROLES.BOSS] }),
  } satisfies NotificationTypeDef<PlanFileAppliedNotificationParams>,

  // ─── Huỷ lệnh theo SKU - đợt 1 (23/11/2026) ──────────────────────────────────────────────────────────────────────────
  /** Đề nghị huỷ 1 SKU chờ Sếp. Tự đóng khi Sếp quyết hoặc KHSX rút lại. */
  PO_CANCEL_PENDING: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'PRODUCTION_ORDER',
    title: (p: PoCancelPendingNotificationParams) =>
      `Đề nghị huỷ lệnh ${p.lenhCode} (${p.factoryCode})`,
    message: (p: PoCancelPendingNotificationParams) =>
      `${p.requestedByName} đề nghị huỷ SKU ${p.factoryCode} của lệnh ${p.lenhCode}. Lý do: ${p.reason}`,
    link: () => ({ module: 'boss', page: 'cho-duyet', params: { filter: 'huy-lenh' } }),
    recipients: () => ({ roles: [BUSINESS_ROLES.BOSS] }),
  } satisfies NotificationTypeDef<PoCancelPendingNotificationParams>,

  /** Sếp đã quyết đề nghị huỷ - báo KHSX người đề nghị (đích danh). */
  PO_CANCEL_DECIDED: {
    category: 'RESULT',
    severity: 'INFO',
    entityType: 'PRODUCTION_ORDER',
    title: (p: PoCancelDecidedNotificationParams) =>
      p.approved
        ? `Sếp đã duyệt huỷ lệnh ${p.lenhCode} (${p.factoryCode})`
        : `Sếp từ chối huỷ lệnh ${p.lenhCode} (${p.factoryCode})`,
    message: (p: PoCancelDecidedNotificationParams) =>
      p.approved
        ? `SKU ${p.factoryCode} đã về "chưa lên lệnh" - lên lệnh lại ở màn gom lệnh.${p.note ? ` Ghi chú: ${p.note}` : ''}`
        : `Lệnh vẫn chạy tiếp. Lý do: ${p.note ?? '(không ghi)'}`,
    link: () => ({ module: 'production_plan', page: 'lenh-sx' }),
    recipients: (p: PoCancelDecidedNotificationParams) => ({ userIds: [p.requestedById] }),
  } satisfies NotificationTypeDef<PoCancelDecidedNotificationParams>,

  /** SKU đã bị huỷ - xưởng dừng làm, Mua hàng xử lý dòng đã ký NCC (nghiệp vụ câu 3: bớt được thì Đóng phần thiếu, không bớt
   *  được thì nhận về tồn chung). */
  PO_CANCELLED: {
    category: 'INFO',
    severity: 'WARNING',
    entityType: 'PRODUCTION_ORDER',
    title: (p: PoCancelledNotificationParams) => `Lệnh ${p.lenhCode} (${p.factoryCode}) đã huỷ`,
    message: (p: PoCancelledNotificationParams) =>
      `Sếp đã duyệt huỷ SKU ${p.factoryCode}. Lý do: ${reasonText(p.reason)}. Xưởng dừng làm SKU này; KCS chấm nốt đợt đã báo, đoạn đã cắt vào dư kho Phôi, sắt đã xuất chưa cắt QLSX quyết ở "Sắt SKU đã huỷ", hàng đã đóng gói Kế hoạch SX chuyển sang đơn khác ở "Hàng SKU đã huỷ", khung đã đan vào tồn kho Thành phẩm cho lệnh sau cùng mảnh + màu dây tự lấy, mảnh hàn / sơn giữ tại kho công đoạn.` +
      (p.signedLineCount > 0
        ? ` Có ${p.signedLineCount} dòng mua đã ký NCC chưa về đủ: người mua liên hệ NCC - bớt được thì "Đóng phần thiếu", không bớt được thì nhận về tồn chung.`
        : ''),
    link: () => ({
      module: 'production_plan',
      page: 'lenh-sx',
      alternatives: [
        { module: 'production', page: 'ke-hoach' },
        { module: 'purchasing', page: 'don-dat-hang' },
      ],
    }),
    recipients: () => ({
      roles: [
        BUSINESS_ROLES.PRODUCTION_MANAGER,
        BUSINESS_ROLES.PRODUCTION_PLANNER,
        BUSINESS_ROLES.PURCHASER,
      ],
    }),
  } satisfies NotificationTypeDef<PoCancelledNotificationParams>,

  /** 01/12/2026 (quản lý trả lời QA 30/11): báo Sales khi Sếp duyệt huỷ lệnh của dòng đơn bán - entityId là id lệnh SX; dedupeKey
   *  người gọi đưa: `PO_CANCELLED_SALES:<id đề nghị>`. Gửi cả vai SALES_STAFF vì SalesOrder không lưu người tạo. */
  PO_CANCELLED_SALES: {
    category: 'RESULT',
    severity: 'WARNING',
    entityType: 'PRODUCTION_ORDER',
    title: (p: PoCancelledSalesNotificationParams) =>
      `Đơn ${p.salesOrderCode}: ${p.factoryCode} bị huỷ lệnh ${p.lenhCode}`,
    message: (p: PoCancelledSalesNotificationParams) =>
      `Sếp đã duyệt huỷ lệnh ${p.lenhCode} của SKU ${p.factoryCode} (${p.quantity} bộ). Lý do: ${reasonText(p.reason)}. Dòng đơn về "Lên kế hoạch", Kế hoạch SX sẽ lên lệnh lại; hạn giao của đơn giữ nguyên.` +
      (p.note ? ` Ghi chú của Sếp: ${p.note}` : ''),
    link: (p: PoCancelledSalesNotificationParams) => ({
      module: 'sales',
      page: 'orders',
      params: { focus: `SALES_ORDER_CODE:${p.salesOrderCode}` },
    }),
    recipients: () => ({ roles: [BUSINESS_ROLES.SALES_STAFF] }),
  } satisfies NotificationTypeDef<PoCancelledSalesNotificationParams>,

  /** Lệnh gộp huỷ 1 SKU: phương án cắt tính lại cho phần còn lại không dùng được (vượt ngưỡng / vô nghiệm / lỗi) -> đang GIỮ phương
   *  án cũ (cắt hết, phần SKU huỷ thành dư). KHSX tự quyết "Tính lại" (xin đặc cách) hay giữ. */
  PO_CANCEL_REPLAN_KEPT: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'PRODUCTION_INVOICE',
    title: (p: PoCancelReplanKeptNotificationParams) =>
      `Lệnh ${p.lenhCode}: giữ phương án cắt cũ sau khi huỷ SKU`,
    message: (p: PoCancelReplanKeptNotificationParams) =>
      `Phương án cắt tính lại cho các SKU còn lại không dùng được (${p.reason}). Đang giữ phương án cũ: tổ cắt cắt hết, phần của SKU huỷ thành dư. Muốn đổi thì làm lại phương án cắt của lệnh.`,
    link: () => ({ module: 'production_plan', page: 'lenh-sx' }),
    recipients: () => ({ roles: [BUSINESS_ROLES.PRODUCTION_PLANNER] }),
  } satisfies NotificationTypeDef<PoCancelReplanKeptNotificationParams>,

  /** Nghiệp vụ 28/11 (phương án a): thủ kho Phôi xác nhận ít cây hơn số QLSX ghi trả. Phần chênh vẫn tính còn ở tổ cắt; QLSX tìm thấy
   *  thì "Ghi trả thêm", không thấy thì "Xác nhận mất" ở "Sắt SKU đã huỷ" (xử lý xong thì thông báo tự đóng). */
  STEEL_RETURN_SHORT: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'STEEL_RETURN',
    title: (p: SteelReturnShortNotificationParams) =>
      `Lệnh ${p.lenhCode}: thiếu ${p.recordedBars - p.countedBars} cây sắt trả về`,
    message: (p: SteelReturnShortNotificationParams) =>
      `SKU ${p.factoryCode} đã huỷ: QLSX ghi trả ${p.recordedBars} cây ${matName(p)} ${p.lengthMm} mm, thủ kho Phôi đếm được ${p.countedBars} cây. ` +
      `${p.recordedBars - p.countedBars} cây chênh vẫn tính còn ở tổ cắt - tìm thấy thì "Ghi trả thêm", không thấy thì "Xác nhận mất" ở "Sắt SKU đã huỷ".`,
    link: () => ({ module: 'production', page: 'sat-sku-huy' }),
    recipients: () => ({ roles: [BUSINESS_ROLES.PRODUCTION_MANAGER] }),
  } satisfies NotificationTypeDef<SteelReturnShortNotificationParams>,

  /** Phiếu chuyển hàng đã đóng gói giữa 2 kho thành phẩm (22/12/2026): kho giao in phiếu + xuất hàng, kho nhận xác nhận. Tự đóng
   *  khi kho nhận xác nhận hoặc KHSX huỷ phiếu. */
  PACKED_TRANSFER_CREATED: {
    category: 'ACTION_REQUIRED',
    severity: 'INFO',
    entityType: 'CANCELLED_GOODS_TRANSFER',
    title: (p: PackedTransferNotificationParams) =>
      `Phiếu ${p.slipCode}: chuyển ${p.qty} bộ ${p.factoryCode} đã đóng gói`,
    message: (p: PackedTransferNotificationParams) =>
      `Từ ${p.fromWarehouseName} sang ${p.toWarehouseName}, cho lệnh ${p.targetLenhCode}. Kho giao in phiếu và xuất hàng, kho nhận đếm rồi xác nhận.`,
    link: () => ({ module: 'inbound_warehouse', page: 'nhap-kho', params: { sub: 'noi-bo' } }),
    recipients: (
      p: PackedTransferNotificationParams & { fromWarehouseCode: string; toWarehouseCode: string },
    ) => ({
      warehouseIds: [p.fromWarehouseCode, p.toWarehouseCode],
      warehouseScopeRoles: [BUSINESS_ROLES.WAREHOUSE_STAFF],
      warehouseScopeExcludeRoles: [BUSINESS_ROLES.PURCHASER],
    }),
  } satisfies NotificationTypeDef<
    PackedTransferNotificationParams & { fromWarehouseCode: string; toWarehouseCode: string }
  >,

  /** Kho nhận không nhận đủ: báo người lập phiếu (KHSX) - phần thiếu đã về lại kho giao. */
  PACKED_TRANSFER_SHORT: {
    category: 'RESULT',
    severity: 'WARNING',
    entityType: 'CANCELLED_GOODS_TRANSFER',
    title: (p: PackedTransferNotificationParams & { receivedQty: number }) =>
      `Phiếu ${p.slipCode}: kho nhận ${p.receivedQty}/${p.qty} bộ ${p.factoryCode}`,
    message: (p: PackedTransferNotificationParams & { receivedQty: number; reason: string }) =>
      `${p.qty - p.receivedQty} bộ không nhận tính về lại ${p.fromWarehouseName}. Lý do: ${reasonText(p.reason)}.`,
    link: () => ({ module: 'production_plan', page: 'hang-sku-huy' }),
    recipients: (p: PackedTransferNotificationParams & { createdById: string }) => ({
      userIds: [p.createdById],
    }),
  } satisfies NotificationTypeDef<
    PackedTransferNotificationParams & { receivedQty: number; reason: string; createdById: string }
  >,

  // ─── 04/12/2026: số mua sắt sai (tính lại sau khi Phôi đã xuất sắt; khởi động lại giữa lượt tính) ───
  /** Tính lại phương án cắt: nhu cầu mới của lệnh thấp hơn số cây Phôi ĐÃ xuất. Phần dư nằm ở tổ Phôi - phần mềm không tự tạo
   *  phiếu trả, không mua thêm. Báo Kế hoạch + thủ kho Phôi của kho đang tính; 1 tin / (lệnh, loại sắt) (dedupe). */
  STEEL_OVER_ISSUED: {
    category: 'ALERT',
    severity: 'WARNING',
    entityType: 'PRODUCTION_INVOICE',
    // Người Kế hoạch bấm duyệt cũng phải nhận tin này (mặc định loại người gây ra sự kiện).
    notifyActor: true,
    title: (p: SteelOverIssuedParams) => `${p.piCode}: ${matName(p)} đã xuất dư ${p.overQty} cây`,
    message: (p: SteelOverIssuedParams) =>
      `Phôi đã nhận ${p.issuedQty} cây, nhu cầu mới của lệnh chỉ còn ${p.neededQty} cây. ` +
      'Phần dư đang ở tổ Phôi - dùng cho lệnh khác hoặc trả kho theo cách xưởng đang làm. ' +
      'Phần mềm không tự tạo phiếu trả.',
    link: () => ({
      module: 'inbound_warehouse',
      page: 'xuat-sat',
      alternatives: [{ module: 'production_plan', page: 'lenh-sx' }],
    }),
    recipients: (p: SteelOverIssuedParams) => ({
      roles: [BUSINESS_ROLES.PRODUCTION_PLANNER],
      warehouseIds: p.warehouseCodes,
      warehouseScopeRoles: [BUSINESS_ROLES.WAREHOUSE_STAFF],
      warehouseScopeExcludeRoles: [BUSINESS_ROLES.PURCHASER],
    }),
  } satisfies NotificationTypeDef<SteelOverIssuedParams>,

  /** Máy chủ khởi động lại giữa lượt tính cắt sắt của 1 lệnh đã duyệt: phương án đánh FAILED, lệnh chưa có phương án cắt mới /
   *  dòng mua sắt. Báo Admin + Kế hoạch bấm Tính lại; tự đóng khi lệnh duyệt được phương án mới. 1 tin / lệnh (dedupe). */
  CUTTING_SOLVE_INTERRUPTED: {
    category: 'ACTION_REQUIRED',
    severity: 'WARNING',
    entityType: 'PRODUCTION_INVOICE',
    title: (p: PiNotificationParams) => `${p.piCode}: lượt tính cắt sắt bị ngắt`,
    message: (p: PiNotificationParams) =>
      `${p.piCode}: lượt tính cắt sắt bị ngắt do máy chủ khởi động lại - lệnh chưa có phương án cắt mới / dòng mua sắt. Admin bấm Tính lại.`,
    link: () => ({
      module: 'admin',
      page: 'business-data',
      params: { tab: 'cutting-proposals' },
      alternatives: [{ module: 'production_plan', page: 'lenh-sx' }],
    }),
    // Gói 1 (08/12/2026): QLSX là người tính (không còn KHSX); "Tính lại" lệnh thật chỉ Admin.
    recipients: () => ({ roles: [DEFAULT_ROLES.ADMIN, BUSINESS_ROLES.PRODUCTION_MANAGER] }),
  } satisfies NotificationTypeDef<PiNotificationParams>,
};

/** STEEL_OVER_ISSUED (04/12/2026): số cây Phôi đã xuất vượt nhu cầu mới của lệnh. `warehouseCodes` = kho đang tính (người nhận, không hiển thị). */
export interface SteelOverIssuedParams {
  piCode: string;
  materialCode: string;
  materialName?: string;
  issuedQty: number;
  neededQty: number;
  overQty: number;
  warehouseCodes: string[];
}

/** Danh mục loại thông báo - 1 nguồn duy nhất cho text/link/mức độ/người nhận (mục 5.2 changelog
 *  2026-09-25). Thêm type mới ở Phase 3 thì thêm 1 khoá vào đây, KHÔNG rải rác ở service khác. */
// Mỗi type có 1 shape params khác nhau (P riêng qua `satisfies` ở từng entry phía trên) - map tổng
// hợp buộc phải xoá kiểu cụ thể đó để giữ được 1 Record đồng nhất; NotificationsService.emit()
// nhận params: Record<string, unknown> nên không có chỗ nào thực sự dựa vào P cụ thể ở đây (`any`
// ở đây chỉ là warn theo eslint.config.mjs, không phải error - không cần eslint-disable).
export const NOTIFICATION_TYPES: Record<
  string,
  NotificationTypeDef<any>
> = notificationTypeDefinitions;

export type NotificationType = keyof typeof notificationTypeDefinitions;
