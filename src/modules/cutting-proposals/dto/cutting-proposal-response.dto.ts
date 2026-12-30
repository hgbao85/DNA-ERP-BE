import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Exclude, Expose, Type } from 'class-transformer';
import {
  CutPlanSource,
  CuttingProposalStatus,
  SolverMachine,
} from '../../../generated/prisma/client';

/**
 * Trạng thái RÚT GỌN cho màn Cắt sắt (3 nhãn, xem changelog 2026-08-15 mục 15) - dẫn xuất từ
 * `status` + `hasInfeasibleLine`/`hasOverThreshold` + `completedAt`, KHÔNG lưu ở DB (tính lại mỗi
 * lần map response, xem CuttingProposalsService.computeDisplayStatus). 5 trạng thái DB gốc
 * (CALCULATING/DRAFT/APPROVED/SUPERSEDED/FAILED) vẫn giữ nguyên - APPROVED còn dùng để chống
 * trừ-kho-2-lần (autoApproveBlockReason) và tra pattern cho Phôi, không được đổi.
 *
 * - CALCULATING: đang chờ solver, HOẶC vừa tính xong <60s và không có dấu hiệu bị chặn (đang
 *   hoàn tất tự-duyệt phía sau - gộp vào đây thay vì tách riêng để tránh nháy "Cần xử lý" rồi
 *   1-2s sau nhảy "Đạt").
 * - OK: đã tự-duyệt xong (status=APPROVED), mọi vật tư đều cắt được trong ngưỡng.
 * - NEEDS_ACTION: solver lỗi kỹ thuật (FAILED), HOẶC có vật tư không cắt được/vượt ngưỡng, HOẶC
 *   nhu cầu này đã có phương án khác được duyệt trước đó (đọc `displayReason` để biết đúng lý do).
 * - SUPERSEDED: bản cũ đã bị thay thế bởi lần "Tính lại" sau, HOẶC bản chưa duyệt của lệnh đã xong - ẩn mặc định ở FE.
 * - CANCELLED (30/11/2026): KHSX bấm "Huỷ lượt tính" - DB vẫn là FAILED + errorMessage = SOLVE_CANCELLED_MESSAGE
 *   (không có trạng thái DB riêng), hiện xám "Đã huỷ", KHÔNG tính là "cần xử lý".
 */
export type CuttingProposalDisplayStatus =
  'CALCULATING' | 'OK' | 'NEEDS_ACTION' | 'SUPERSEDED' | 'CANCELLED';

@Exclude()
export class CuttingProposalSegmentResponseDto {
  @Expose() @ApiProperty() segmentSpecId!: string;
  @Expose() @ApiProperty() cutLengthMm!: number;
  @Expose() @ApiProperty() countPerBar!: number;

  constructor(partial: Partial<CuttingProposalSegmentResponseDto>) {
    Object.assign(this, partial);
  }
}

/** Loại máy của cây theo "Quy tắc chia sắt cho máy cắt" (13/11/2026, Sếp chốt lại câu 7): TU_DONG =
 * cây không có
 * đoạn dập (máy tự động); LASER = cây có từ 1 đoạn dập (lỗ ô van) trở lên - máy tự động không cắt
 * cây có lỗ ô van.
 */
export type CuttingPatternMachineClass = 'TU_DONG' | 'LASER';

@Exclude()
export class CuttingPatternPunchedSegmentDto {
  @Expose() @ApiProperty({ description: 'Chiều dài đoạn cần dập (mm)' }) cutLengthMm!: number;
  @Expose()
  @ApiProperty({ description: 'Số đoạn dập cùng chiều dài trên 1 cây' })
  countPerBar!: number;

  constructor(partial: Partial<CuttingPatternPunchedSegmentDto>) {
    Object.assign(this, partial);
  }
}

@Exclude()
export class CuttingPatternMachineGroupDto {
  @Expose()
  @ApiProperty({ description: 'Số cây của kiểu cắt thuộc nhóm này (tổng các nhóm = barCount)' })
  bars!: number;
  @Expose()
  @ApiProperty({
    enum: ['TU_DONG', 'LASER'],
    description: 'Loại máy của nhóm cây',
  })
  machineClass!: CuttingPatternMachineClass;
  @Expose()
  @ApiProperty({
    type: [CuttingPatternPunchedSegmentDto],
    description: 'Các đoạn dập trên cây (rỗng với TU_DONG)',
  })
  @Type(() => CuttingPatternPunchedSegmentDto)
  punchedSegments!: CuttingPatternPunchedSegmentDto[];

  constructor(partial: Partial<CuttingPatternMachineGroupDto>) {
    Object.assign(this, partial);
  }
}

/**
 * Xưởng của phương án + có được dùng laze không (xưởng bị khoá máy tự động như Phước An thì false).
 */
@Exclude()
export class CuttingProposalMachineContextDto {
  @Expose() @ApiPropertyOptional({ nullable: true }) workshopId!: string | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) workshopName!: string | null;
  @Expose()
  @ApiProperty({ description: 'false = xưởng không có máy laze (cấu hình khoá máy tự động)' })
  laserAllowed!: boolean;

  constructor(partial: Partial<CuttingProposalMachineContextDto>) {
    Object.assign(this, partial);
  }
}

@Exclude()
export class CuttingProposalPatternResponseDto {
  /// Id thật của CuttingProposalPattern - dùng cho CompleteCuttingDto.bundles[].proposalPatternId
  /// khi Phôi báo cắt xong theo đúng pattern đã duyệt (xem steel-issues module).
  @Expose() @ApiProperty() id!: string;
  @Expose() @ApiProperty() patternIndex!: number;
  @Expose() @ApiProperty() barCount!: number;
  @Expose() @ApiPropertyOptional({ nullable: true }) wastePerBarMm!: number | null;
  /// CS2 (20/11/2026): chiều dài cây (mm) của kiểu cắt này - cây lẻ đang có ở kho Phôi hoặc cây chiều dài mua. Phương án cũ
  /// chưa lưu theo kiểu cắt thì = bestStockLengthMm của dòng.
  @Expose() @ApiPropertyOptional({ nullable: true }) stockLengthMm!: number | null;
  /// CHỈ khi dòng cắt bằng MC Tự động (2026-10-23): số bó theo hệ số + số cây cắt tay, dạng
  /// { "<hệ số>": số bó, "1": số cây cắt tay } (vd {"16": 3, "14": 1, "1": 2}); barCount = Σ hệ số × số bó.
  /// null với MC Laser và với phương án tính trước khi có máy cắt.
  @Expose()
  @ApiPropertyOptional({ nullable: true, type: 'object', additionalProperties: { type: 'number' } })
  bundles!: Record<string, number> | null;
  @Expose()
  @ApiProperty({ type: [CuttingProposalSegmentResponseDto] })
  @Type(() => CuttingProposalSegmentResponseDto)
  segments!: CuttingProposalSegmentResponseDto[];
  /// Chia cây của kiểu cắt theo loại máy (13/11/2026) - CHỈ có ở GET /cutting-proposals/:id.
  /// null/thiếu =
  /// chưa phân loại được (lỗi nạp định mức, hoặc đường khác không tính).
  @Expose()
  @ApiPropertyOptional({ type: [CuttingPatternMachineGroupDto], nullable: true })
  @Type(() => CuttingPatternMachineGroupDto)
  machineGroups?: CuttingPatternMachineGroupDto[] | null;

  constructor(partial: Partial<CuttingProposalPatternResponseDto>) {
    Object.assign(this, partial);
  }
}

/**
 * 1 dòng bảng "TỔNG KẾT CẮT" của bản in hướng dẫn cắt (layout "In kết quả" của MC Laser):
 * mỗi cỡ đoạn cần bao nhiêu, phương án cắt ra được bao nhiêu, và đoạn đó là mảnh gì.
 *
 * Cột "Tồn kho" (= produced - demand) CÓ trong bản MC Laser nhưng Sếp chốt bỏ (2026-08-25) nên
 * không lưu, không trả - cần thì FE tự trừ.
 */
@Exclude()
export class CuttingProposalPieceSummaryResponseDto {
  @Expose() @ApiProperty() size!: number;
  @Expose() @ApiProperty() demand!: number;
  @Expose() @ApiProperty() produced!: number;
  /// Tên các mảnh dùng tới cỡ đoạn này (vd ["chân bàn"]) - nhiều tên khi cỡ đoạn dùng chung giữa
  /// các mảnh/SKU trong đợt cắt gộp. Rỗng nếu không tra được tên (dữ liệu backfill cũ).
  @Expose() @ApiProperty({ type: [String] }) names!: string[];
  /// Nghiệp vụ câu 14a (24/11/2026): số đoạn dư có sẵn trong kho Phôi đã dùng trước - `demand` là phần còn phải cắt.
  @Expose() @ApiPropertyOptional() fromStock?: number;
  /// Bảng nhập từ tool: số đoạn cắt tay từ phôi dư, không nằm trong kiểu cắt nào - `demand` vẫn gồm số này.
  @Expose() @ApiPropertyOptional() manualCut?: number;
}

/// Tổng kết cắt theo bó của 1 loại sắt (CHỈ khi machine = 'tu_dong'), camelCase.
@Exclude()
export class CuttingProposalBundleSummaryResponseDto {
  /// Các hệ số bó đã dùng (số cây/bó), vd [14,16,18,20].
  @Expose() @ApiProperty({ type: [Number] }) factors!: number[];
  /// Số bó (mỗi bó = 1 lần cắt máy).
  @Expose() @ApiProperty() totalBundles!: number;
  /// Số cây cắt tay (hệ số 1).
  @Expose() @ApiProperty() manualBars!: number;
  /// Số lần cắt = số bó + số cây cắt tay.
  @Expose() @ApiProperty() totalCuts!: number;
  /// Số cỡ đoạn tối đa trên 1 kiểu cắt đã áp.
  @Expose() @ApiProperty() maxSizesPerPattern!: number;
  /// Chế độ 2 máy (01/12/2026): số cây / số kiểu cắt chuyển sang MC Laser. Thiếu = dòng chỉ MC Tự động.
  @Expose() @ApiPropertyOptional() laserBars?: number;
  @Expose() @ApiPropertyOptional() laserPatterns?: number;
}

@Exclude()
export class LengthComparisonEntryResponseDto {
  @Expose() @ApiProperty() length!: number;
  @Expose() @ApiProperty() bars!: number;
  @Expose() @ApiProperty() wastePct!: number;
}

@Exclude()
export class CuttingProposalLineResponseDto {
  @Expose() @ApiProperty() materialId!: string;
  @Expose() @ApiProperty() materialCode!: string;
  @Expose() @ApiProperty() materialName!: string;
  @Expose() @ApiProperty({ type: String, nullable: true }) materialSpec!: string | null;
  @Expose() @ApiProperty() unit!: string;
  @Expose() @ApiProperty() feasible!: boolean;
  @Expose() @ApiPropertyOptional({ nullable: true }) bestStockLengthMm!: number | null;
  /// "fixed" = chiều dài chuẩn (SystemConfig.solverStockLengths). "scan" = chiều dài ĐẶT RIÊNG,
  /// solver vét cạn ra vì không cỡ chuẩn nào đạt ngưỡng hao hụt (2026-08-26, Sếp mở lại auto_scan
  /// cho ca không gộp được nữa - xem CuttingProposalsService lịch sử tại nơi gọi solver). null =
  /// dòng infeasible, hoặc phương án tính trước 2026-08-26. "stock" (13/11/2026) = chiều dài KHÔNG
  /// chuẩn nhưng đang
  /// có tồn ở kho Phôi - bộ giải thử cùng cây chuẩn và chọn vì ít hao hụt hơn; khi mua hàng coi như
  /// cây có chiều dài
  /// cụ thể (phần thiếu so với tồn mua đúng chiều dài đó).
  @Expose()
  @ApiPropertyOptional({ nullable: true, enum: ['fixed', 'scan', 'stock'] })
  lengthSource!: 'fixed' | 'scan' | 'stock' | null;
  /// Ghi chú khi xưởng có luật "tối đa N cỡ đoạn/cây" mà loại sắt này phải nới số cỡ (13/11/2026),
  /// vd "Xưởng Phước An
  /// tối đa 2 cỡ đoạn/cây: không đạt ngưỡng 1% nên nới lên 3 cỡ". null = không nới / không có luật.
  @Expose() @ApiPropertyOptional({ nullable: true, type: String }) sizesRelaxNote!: string | null;
  /// Máy cắt ĐÃ DÙNG để giải dòng này (2026-10-23): 'laser' | 'tu_dong'. null với dòng không khả thi và với
  /// phương án tính trước khi có máy cắt (đều là MC Laser).
  @Expose()
  @ApiPropertyOptional({ nullable: true, enum: SolverMachine })
  machine!: SolverMachine | null;
  /// Tổng kết theo bó - CHỈ khi machine = 'tu_dong', còn lại null.
  @Expose()
  @ApiPropertyOptional({ type: CuttingProposalBundleSummaryResponseDto, nullable: true })
  @Type(() => CuttingProposalBundleSummaryResponseDto)
  bundleSummary!: CuttingProposalBundleSummaryResponseDto | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) totalBars!: number | null;
  /// Hao hụt CHỈ TÍNH CÙI (khúc thừa cuối cây) từ 13/11/2026 - tề đầu, lưỡi cắt, đoạn dư không
  /// tính. Phương án cũ giữ số cũ.
  @Expose() @ApiPropertyOptional({ nullable: true }) totalWasteMm!: number | null;
  /// % hao hụt = Σ cùi ÷ Σ chiều dài cây mua (13/11/2026).
  @Expose() @ApiPropertyOptional({ nullable: true }) wastePercentage!: number | null;
  @Expose()
  @ApiPropertyOptional({ type: [LengthComparisonEntryResponseDto], nullable: true })
  lengthComparison!: { length: number; bars: number; wastePct: number }[] | null;
  /// Tổng kết theo cỡ đoạn cho bản in (xem CuttingProposalPieceSummaryResponseDto). null khi dòng
  /// không khả thi, hoặc phương án tính trước 2026-08-25 mà chưa chạy backfill - FE phải chịu
  /// được null (hiện "—" ở cột SL cần) chứ không được coi là lỗi.
  @Expose()
  @ApiPropertyOptional({ type: [CuttingProposalPieceSummaryResponseDto], nullable: true })
  @Type(() => CuttingProposalPieceSummaryResponseDto)
  pieceSummary!: CuttingProposalPieceSummaryResponseDto[] | null;
  /// Lý do KHÔNG cắt được, NGUYÊN VĂN từ solver - null khi feasible=true. Xem
  /// `displayReason` bên dưới cho câu đã dựng sẵn tiếng Việt (ưu tiên hiển thị cái đó).
  @Expose() @ApiPropertyOptional({ nullable: true }) reason!: string | null;
  /// "Tốt nhất có thể" nếu chấp nhận nới ngưỡng - chỉ có ở MỘT SỐ ca infeasible (không phải mọi
  /// ca). null khi feasible=true hoặc solver không tính được gợi ý này.
  @Expose() @ApiPropertyOptional({ nullable: true }) bestAchievable!: {
    length: number;
    waste_pct: number;
    bars: number;
  } | null;
  /// true = HiGHS hết time_limit_seconds mà CHƯA kết luận được - khác hẳn infeasible THẬT.
  @Expose() @ApiPropertyOptional({ nullable: true }) timedOut!: boolean | null;
  /// Ngưỡng hao hụt % đã áp dụng cho loại sắt này khi tính - có ở CẢ 2 nhánh feasible/infeasible.
  /// ĐÃ BAO GỒM ngưỡng đặc cách của đợt (nếu có), tức có thể cao hơn ngưỡng thường bên dưới.
  @Expose() @ApiPropertyOptional({ nullable: true }) maxWastePctThreshold!: number | null;
  /// Ngưỡng hao hụt THƯỜNG của loại sắt này (riêng của vật tư, hoặc mặc định hệ thống) - tức mức
  /// đáng lẽ phải đạt nếu đợt này không xin đặc cách. null = bảng nhập từ tool, không so ngưỡng.
  @Expose() @ApiPropertyOptional({ nullable: true }) normalWastePctThreshold!: number | null;
  /// true = dòng này CHỈ lọt được nhờ ngưỡng đặc cách của đợt (hao hụt thật đã vượt ngưỡng thường
  /// mà vẫn không bị chặn). Một con số đặc cách áp cho CẢ đợt có thể vô tình bao luôn loại sắt mà
  /// người xin không nghĩ tới - FE phải chỉ đích danh để thấy tiền sắt chi thêm ở đâu.
  @Expose() @ApiProperty() usedWasteOverride!: boolean;
  /// true = feasible NHƯNG vượt maxWastePctThreshold - null khi feasible=false.
  @Expose() @ApiPropertyOptional({ nullable: true }) overThreshold!: boolean | null;
  /// Thời gian giải THẬT của riêng loại sắt này (giây) - xem CuttingProposalResponseDto.
  /// totalSolveSeconds cho tổng cả đợt. null với phương án tính TRƯỚC khi có field này.
  @Expose() @ApiPropertyOptional({ nullable: true }) solveSeconds!: number | null;
  /// Câu tiếng Việt ĐÃ DỰNG SẴN cho dòng này (xem CuttingProposalsService.lineDisplayReason) -
  /// null khi dòng này không cần xử lý gì (feasible & không vượt ngưỡng). FE ưu tiên hiển thị
  /// field này thay vì tự ghép `reason`/`bestAchievable`/`timedOut` lại với nhau.
  @Expose() @ApiPropertyOptional({ nullable: true }) displayReason!: string | null;
  @Expose()
  @ApiProperty({ type: [CuttingProposalPatternResponseDto] })
  @Type(() => CuttingProposalPatternResponseDto)
  patterns!: CuttingProposalPatternResponseDto[];

  constructor(partial: Partial<CuttingProposalLineResponseDto>) {
    Object.assign(this, partial);
  }
}

@Exclude()
export class CuttingProposalPendingMaterialResponseDto {
  @Expose() @ApiProperty() materialId!: string;
  @Expose() @ApiProperty() materialCode!: string;
  @Expose() @ApiProperty() materialName!: string;

  constructor(partial: Partial<CuttingProposalPendingMaterialResponseDto>) {
    Object.assign(this, partial);
  }
}

/**
 * 1 SKU trong ảnh chụp đầu vào của lượt tính chạy TRƯỚC khi có PI (luồng "Solve trước → tạo PI",
 * 2026-09-30) - xem model CuttingProposalItem.
 */
@Exclude()
export class CuttingProposalItemResponseDto {
  @Expose() @ApiProperty() productionInvoiceItemId!: string;
  @Expose() @ApiProperty() mfgProductCode!: string;
  @Expose() @ApiPropertyOptional({ nullable: true }) mfgProductName!: string | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) salesOrderCode!: string | null;
  @Expose() @ApiProperty() quantity!: number;

  constructor(partial: Partial<CuttingProposalItemResponseDto>) {
    Object.assign(this, partial);
  }
}

/**
 * Phương án đã đủ điều kiện để tạo lệnh sản xuất (PI) chưa - chỉ có ở phương án tính TRƯỚC PI còn
 * DRAFT. `reason` = câu tiếng Việt vì sao chưa (vô nghiệm / vượt ngưỡng / lỗi thời so với định
 * mức hay số lượng hiện tại...), null khi ready.
 */
@Exclude()
export class CuttingProposalInvoiceReadinessDto {
  @Expose() @ApiProperty() ready!: boolean;
  @Expose() @ApiPropertyOptional({ nullable: true }) reason!: string | null;
  /** Cảnh báo KHÔNG chặn (vd có loại sắt vượt ngưỡng hao hụt) - ready vẫn true. */
  @Expose() @ApiPropertyOptional({ nullable: true }) warning?: string | null;

  constructor(partial: Partial<CuttingProposalInvoiceReadinessDto>) {
    Object.assign(this, partial);
  }
}

@Exclude()
export class CuttingProposalImportPinDto {
  @Expose() @ApiProperty() materialId!: string;
  @Expose() @ApiProperty() cutLengthMm!: number;
  @Expose() @ApiProperty() count!: number;
}

@Exclude()
export class CuttingProposalImportChangeDto {
  @Expose()
  @ApiProperty({ enum: ['BARS', 'LENGTH', 'STEEL', 'STOCK_USE', 'MANUAL_CUT'] })
  kind!: 'BARS' | 'LENGTH' | 'STEEL' | 'STOCK_USE' | 'MANUAL_CUT';
  @Expose() @ApiProperty() where!: string;
  @Expose() @ApiPropertyOptional({ nullable: true }) from!: string | null;
  @Expose() @ApiProperty() to!: string;
}

@Exclude()
export class CuttingProposalResponseDto {
  @Expose() @ApiProperty() id!: string;
  /// ERP tự tính (SOLVER) hay thống kê Phôi nhập bảng cắt (IMPORT).
  @Expose() @ApiProperty({ enum: CutPlanSource }) source!: CutPlanSource;
  /// Xưởng của phương án HIỆN lấy bảng cắt từ đâu (công tắc theo xưởng); chưa biết xưởng thì bằng `source`.
  @Expose() @ApiProperty({ enum: CutPlanSource }) cutSource!: CutPlanSource;
  /// Người nhập bảng cắt; null với phương án ERP tự tính.
  @Expose() @ApiPropertyOptional({ nullable: true }) importedByName!: string | null;
  @Expose() @ApiProperty({ type: [String] }) importFileNames!: string[];
  /// Bảng nhập cắt thừa bao nhiêu đoạn so với định mức; phương án ERP tính luôn 0.
  @Expose() @ApiProperty() importExtraSegments!: number;
  /// Đoạn chốt trong file (ERP không theo dõi) - CHỈ có ở chi tiết; rỗng khi không có.
  @Expose()
  @ApiPropertyOptional({ type: [CuttingProposalImportPinDto] })
  @Type(() => CuttingProposalImportPinDto)
  importPins?: CuttingProposalImportPinDto[];
  /// Chỗ người nhập đã sửa so với file (số cây, dài cây, loại sắt, lấy đoạn từ kho) - CHỈ có ở chi tiết.
  @Expose()
  @ApiPropertyOptional({ type: [CuttingProposalImportChangeDto] })
  @Type(() => CuttingProposalImportChangeDto)
  importChanges?: CuttingProposalImportChangeDto[];
  /** Neo vào ĐÚNG MỘT trong hai: 1 lệnh SX cắt riêng, hoặc cả 1 PI gộp cắt chung một đợt. */
  @Expose() @ApiPropertyOptional({ nullable: true }) productionOrderId!: string | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) productionInvoiceId!: string | null;
  /** Mã lệnh sản xuất NỘI BỘ, hoặc mã PI khi là phương án cấp nhóm - chỉ hệ thống dùng, KHÔNG
   *  hiển thị cho người dùng nữa (xem `salesOrderCode` bên dưới). */
  @Expose() @ApiProperty() poNumber!: string;
  /** Mã đơn hàng Sales gốc - đây mới là mã "PO" người dùng cần thấy. null khi SKU không gắn đơn
   *  Sales nào; có thể là danh sách nhiều mã nối bằng ", " khi là phương án cấp nhóm (nhiều đơn
   *  Sales trong cùng 1 đợt cắt). */
  @Expose() @ApiPropertyOptional({ nullable: true }) salesOrderCode!: string | null;
  /** Mã SKU, hoặc danh sách mã SKU (ngăn bởi dấu phẩy) khi là phương án cấp nhóm. */
  @Expose() @ApiProperty() mfgProductCode!: string;
  @Expose() @ApiPropertyOptional({ nullable: true }) mfgProductName!: string | null;
  @Expose() @ApiProperty({ enum: CuttingProposalStatus }) status!: CuttingProposalStatus;
  /// Trạng thái RÚT GỌN cho hiển thị - xem CuttingProposalDisplayStatus. Dùng field này để quyết
  /// định chip/màu trên FE, KHÔNG dùng `status` trực tiếp (5 giá trị DB không map 1-1 ra 3 chip).
  @Expose() @ApiProperty() displayStatus!: CuttingProposalDisplayStatus;
  /// Câu tiếng Việt ngắn gọn giải thích displayStatus=NEEDS_ACTION (list-level, không kéo lines[]
  /// nên chỉ đủ chi tiết để biết "cần mở ra xem" - lý do ĐẦY ĐỦ từng vật tư nằm ở
  /// lines[].displayReason, chỉ có khi gọi findOne() chi tiết). null ở mọi displayStatus khác.
  @Expose() @ApiPropertyOptional({ nullable: true }) displayReason!: string | null;
  /// (30/11/2026) Vị trí chờ trong hàng đợi giải (1 = chạy kế tiếp); null = đang chạy / không chờ.
  @Expose() @ApiPropertyOptional({ nullable: true }) queuePosition?: number | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) totalBarsAll!: number | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) totalWasteMm!: number | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) wastePercentage!: number | null;
  /// Tổng thời gian giải THẬT cộng dồn mọi loại sắt (giây) - hiện ở mức tổng quan/ngoài danh
  /// sách, tách bạch với lines[].solveSeconds riêng từng dòng (chỉ có ở gọi chi tiết findOne()).
  /// null với phương án tính TRƯỚC khi có field này.
  @Expose() @ApiPropertyOptional({ nullable: true }) totalSolveSeconds!: number | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) errorMessage!: string | null;
  @Expose() @ApiProperty() requestedAt!: Date;
  @Expose() @ApiPropertyOptional({ nullable: true }) completedAt!: Date | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) approvedAt!: Date | null;
  @Expose()
  @ApiPropertyOptional({ type: [CuttingProposalLineResponseDto] })
  @Type(() => CuttingProposalLineResponseDto)
  lines?: CuttingProposalLineResponseDto[];
  /// Danh sách loại sắt SẼ được giải, hiện NGAY khi displayStatus=CALCULATING (không cần đợi
  /// solver trả lời) - đọc từ `requestParams.bom` đã ghi sớm (xem runSolverAndSave). null/rỗng khi
  /// đã có `lines` thật (tính xong) hoặc phương án cũ tính trước khi có field này. FE dùng để hiện
  /// sẵn khung "đang tính" cho từng loại thay vì màn trắng trơn.
  @Expose()
  @ApiPropertyOptional({ type: [CuttingProposalPendingMaterialResponseDto], nullable: true })
  @Type(() => CuttingProposalPendingMaterialResponseDto)
  pendingMaterials?: CuttingProposalPendingMaterialResponseDto[] | null;
  /// Xưởng + laze có được dùng không (13/11/2026) - CHỈ có ở findOne; null khi không tính được.
  @Expose()
  @ApiPropertyOptional({ type: CuttingProposalMachineContextDto, nullable: true })
  @Type(() => CuttingProposalMachineContextDto)
  machineContext?: CuttingProposalMachineContextDto | null;

  /// true = phương án tính TRƯỚC khi có PI (luồng "Solve trước → tạo PI", 2026-09-30) - có ảnh
  /// chụp đầu vào ở `items`. false với phương án neo PO/PI theo luồng cũ.
  @Expose() @ApiProperty() preSolved!: boolean;
  @Expose()
  @ApiPropertyOptional({ type: [CuttingProposalItemResponseDto] })
  @Type(() => CuttingProposalItemResponseDto)
  items?: CuttingProposalItemResponseDto[];
  /// Thông số cắt KHSX chọn cho lượt tính (đặc cách %, cho phép cây riêng, chiều dài theo quy
  /// cách...) - chỉ có ở phương án tính trước PI.
  @Expose() @ApiPropertyOptional({ nullable: true }) solverOptions?: Record<string, unknown> | null;
  @Expose()
  @ApiPropertyOptional({ type: CuttingProposalInvoiceReadinessDto, nullable: true })
  @Type(() => CuttingProposalInvoiceReadinessDto)
  invoiceReadiness?: CuttingProposalInvoiceReadinessDto | null;

  constructor(partial: Partial<CuttingProposalResponseDto>) {
    Object.assign(this, partial);
  }
}
