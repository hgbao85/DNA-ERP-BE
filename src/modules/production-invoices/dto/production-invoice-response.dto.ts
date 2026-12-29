import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Exclude, Expose, Type } from 'class-transformer';
import {
  CutPlanSource,
  ProductionInvoiceStatus,
  SolverMachine,
} from '../../../generated/prisma/client';
import { ProductionInvoiceItemResponseDto } from './production-invoice-item-response.dto';
import type { DeadlineSaveResult } from '../deadline-changes/deadline-changes.types';

@Exclude()
export class ProductionInvoiceResponseDto {
  @Expose() @ApiProperty() id!: string;
  @Expose() @ApiProperty() code!: string;
  /** Phần A – Đợt 2: mã lệnh hiển thị = các số LSX của dòng nối " + " (vd "MY-313 + MY-314"); chưa dòng nào có LSX thì = `code`. */
  @Expose() @ApiProperty() displayCode!: string;
  /** Phần A – Đợt 2: các số LSX khác nhau của PI, theo thứ tự dòng. */
  @Expose() @ApiProperty({ type: [String] }) lsxCodes!: string[];
  @Expose() @ApiPropertyOptional({ nullable: true }) salesOrderId!: string | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) salesOrderCode!: string | null;
  @Expose() @ApiProperty({ enum: ProductionInvoiceStatus }) status!: ProductionInvoiceStatus;
  /**
   * true = KHSX gộp nhiều SKU để cắt chung một đợt. FE dùng để đổi cách hiển thị (nhóm SKU theo
   * PO) và đổi cách duyệt (Sếp duyệt/từ chối CẢ CỤM, không duyệt lẻ từng SKU).
   */
  @Expose() @ApiProperty() isMerged!: boolean;
  @Expose() @ApiPropertyOptional({ nullable: true }) deadline!: Date | null;
  /** Thông số cắt KHSX đề nghị cho đợt này lúc gộp/cắt riêng ở "Tối ưu cắt sắt" (2026-09-14).
   *  FE hiện 3 field này lên màn Sếp duyệt lệnh sản xuất để Sếp biết mình đang chấp thuận cái gì -
   *  null hết = không xin gì đặc biệt, không hiện gì cả. */
  @Expose()
  @ApiPropertyOptional({
    nullable: true,
    description: 'Ngưỡng hao hụt đặc cách (%) xin cho đợt này',
  })
  solverMaxWastePctOverride!: number | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) solverAllowCustomLength!: boolean | null;
  /** Máy cắt KHSX chọn cho đợt này (2026-10-23): 'laser' | 'tu_dong'. null = theo mặc định công ty
   *  (SystemConfig.solverMachine). FE hiện lên màn Sếp duyệt cùng 2 trục ở trên. */
  @Expose()
  @ApiPropertyOptional({ nullable: true, enum: SolverMachine })
  solverMachine!: SolverMachine | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) solverOverrideReason!: string | null;
  /** Số giây solver được giải cho mỗi loại sắt, riêng cho đợt này (2026-09-22) - null = mặc định
   *  công ty (SystemConfig.solverTimeLimitSeconds). Không hiện lên màn Sếp duyệt (không phải quyết
   *  định nghiệp vụ), chỉ để đọc lại/debug. */
  @Expose() @ApiPropertyOptional({ nullable: true }) solverTimeLimitSecondsOverride!: number | null;
  /** Chiều dài cây (mm) KHSX chọn cho đợt này theo từng quy cách: { "<materialId>": <mm> }.
   *  null = mọi loại sắt dùng chiều dài chuẩn của công ty. FE hiện lại đúng lựa chọn đó ở
   *  header PI để Sếp biết đợt này cắt trên cây nào trước khi duyệt. */
  @Expose()
  @ApiPropertyOptional({ nullable: true, example: { '5': 5850 } })
  solverStockLengthsByMaterial!: Record<string, number> | null;
  /** Bằng chứng chụp lúc KHSX xin - loại sắt vướng nhất + ước tính hao hụt + ngưỡng thường. Để Sếp
   *  thấy con số xin là hợp lý hay thừa, ngay trên màn duyệt (solver chưa chạy nên chưa có số thật). */
  @Expose()
  @ApiPropertyOptional({ nullable: true })
  solverOverrideEvidence!: {
    materialCode: string;
    estimatedWastePct: number;
    normalThresholdPct: number;
    /** Cây mà estimatedWastePct được tính trên đó. Thiếu (bản ghi cũ) = cây chuẩn công ty. */
    stockLengthMm?: number | null;
  } | null;
  /**
   * Phương án cắt của PI (neo PI): luồng "Solve trước → tạo PI" (2026-09-30) có sẵn NGAY từ lúc tạo
   * PI nên QLSX/Sếp duyệt trên số THẬT (số cây, hao hụt); PI gộp theo luồng cũ chỉ có sau khi Sếp
   * duyệt. null = chưa có phương án nào neo PI. Chi tiết từng loại sắt: GET /cutting-proposals/:id.
   */
  @Expose()
  @ApiPropertyOptional({ nullable: true })
  cuttingPlan?: {
    proposalId: string;
    status: string;
    totalBars: number | null;
    wastePercentage: number | null;
    /** Có loại sắt vượt ngưỡng hao hụt - QLSX/Sếp phải thấy cảnh báo trước khi duyệt. */
    hasOverThreshold: boolean;
    /** Bảng nhập từ tool cắt thừa bao nhiêu đoạn so với định mức; phương án ERP tính luôn 0. */
    extraSegments: number;
    /** Máy cắt THỰC SỰ đã dùng ở lượt tính này ('laser' | 'tu_dong' | 'laser_tu_dong') - đã resolve, không bao giờ null
     *  (khác `solverMachine` của PI: null khi KHSX để theo mặc định công ty). */
    machine: SolverMachine | 'laser_tu_dong';
    /** 'SOLVER' = ERP tự tính, 'IMPORT' = bảng cắt nhập từ tool. */
    source: CutPlanSource;
  } | null;
  /**
   * Lệnh có bảng cắt không dùng được nữa. `source` = xưởng của lệnh HIỆN lấy bảng cắt từ đâu: 'IMPORT' thì thống kê Phôi nhập lại, 'SOLVER'
   * thì Admin bấm "Tạo lại" để ERP tính lại. null = không có, hoặc lệnh đã xuất sắt / huỷ / xong nên giữ bảng cũ. Chỉ findAll/findOne nạp.
   */
  @Expose()
  @ApiPropertyOptional({ nullable: true })
  cutReimport?: { reason: string; at: string; source: CutPlanSource } | null;
  /**
   * Phần A – Đợt 2: true = PI đã xuất sắt hoặc đã xuất vật tư cho xưởng (không đổi xưởng được nữa). Chỉ findAll/findOne nạp,
   * nơi khác để undefined.
   */
  @Expose() @ApiPropertyOptional() hasMaterialIssue?: boolean;
  /** QLSX theo xưởng: false = chỉ xem (vd lệnh Phước An ở QLSX Phú An); người không giới hạn luôn true. */
  @Expose() @ApiProperty() canManage!: boolean;
  /**
   * Phần A: true = lệnh đã đổi xưởng sau khi lệnh có phương án cắt APPROVED, KHSX chưa bấm "Đã kiểm" (người B chặn chuyển/xuất sắt
   * theo cờ này). `cuttingRecheckedByName` chỉ có ở findAll/findOne (nơi nạp quan hệ), nơi khác null.
   */
  @Expose() @ApiProperty() cuttingRecheckRequired!: boolean;
  @Expose() @ApiProperty({ nullable: true }) cuttingRecheckRequiredAt!: Date | null;
  @Expose() @ApiProperty({ nullable: true }) cuttingRecheckedAt!: Date | null;
  @Expose() @ApiProperty({ nullable: true }) cuttingRecheckedByName!: string | null;
  /**
   * Phần A – Đợt 9 (YC2): kết quả lần "Sửa thời hạn" vừa lưu - dòng ghi thẳng, lô chờ Sếp duyệt lại (dòng đã duyệt), dòng bị bỏ.
   * Chỉ route PATCH :id/items-deadlines trả; nơi khác để undefined.
   */
  @Expose() @ApiPropertyOptional() deadlineSave?: DeadlineSaveResult;
  @Expose() @ApiProperty() createdAt!: Date;
  @Expose() @ApiProperty() updatedAt!: Date;
  @Expose()
  @ApiProperty({ type: [ProductionInvoiceItemResponseDto] })
  @Type(() => ProductionInvoiceItemResponseDto)
  items!: ProductionInvoiceItemResponseDto[];

  constructor(partial: Partial<ProductionInvoiceResponseDto>) {
    Object.assign(this, partial);
  }
}
