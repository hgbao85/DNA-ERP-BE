import { ApiProperty } from '@nestjs/swagger';
import { Exclude, Expose } from 'class-transformer';
import { SolverMachine } from '../../../generated/prisma/client';

@Exclude()
export class SystemConfigResponseDto {
  @Expose() @ApiProperty() id!: number;
  @Expose() @ApiProperty() companyName!: string;
  @Expose() @ApiProperty({ nullable: true }) companyAddress!: string | null;
  @Expose() @ApiProperty({ nullable: true }) companyPhone!: string | null;
  @Expose() @ApiProperty({ nullable: true }) companyEmail!: string | null;
  @Expose() @ApiProperty({ nullable: true }) taxCode!: string | null;
  @Expose() @ApiProperty() defaultCurrency!: string;

  @Expose() @ApiProperty({ type: [Number] }) solverStockLengths!: number[];
  @Expose() @ApiProperty() solverTrimStartMm!: number;
  @Expose() @ApiProperty() solverBladeWidthMm!: number;
  @Expose() @ApiProperty() solverMaxWastePercentage!: number;
  @Expose() @ApiProperty() solverMaxSurplus!: number;
  @Expose() @ApiProperty() solverMinLengthMm!: number;
  @Expose() @ApiProperty() solverMaxLengthMm!: number;
  @Expose() @ApiProperty() solverLengthStepMm!: number;
  @Expose() @ApiProperty() solverTimeLimitSeconds!: number;

  /** Mặc định toàn hệ thống: có cho solver đặt cây ngoài chiều dài chuẩn không. Từng đợt đè lại
   *  được qua ProductionInvoice.solverAllowCustomLength (KHSX đề nghị ở "Tối ưu cắt sắt"). */
  @Expose() @ApiProperty() solverAllowCustomLength!: boolean;

  /** Máy cắt mặc định toàn hệ thống (laser | tu_dong). Từng đợt đè lại qua ProductionInvoice.solverMachine. */
  @Expose() @ApiProperty({ enum: SolverMachine }) solverMachine!: SolverMachine;
  /** Lưỡi cắt / tề đầu (mm) của MC Tự động - cặp riêng, MC Laser vẫn dùng solverBladeWidthMm/solverTrimStartMm. */
  @Expose() @ApiProperty() solverMctdBladeWidthMm!: number;
  @Expose() @ApiProperty() solverMctdTrimStartMm!: number;
  /** Hệ số bó của MC Tự động, vd [14,16,18,20]. */
  @Expose() @ApiProperty({ type: [Number] }) solverBundleFactors!: number[];
  @Expose() @ApiProperty() solverMaxManualCuts!: number;
  @Expose() @ApiProperty() solverMaxSizesPerPattern!: number;
  /**
   * Luật laze (13/11/2026): đoạn cuối cây (cắt từng cây) phải dài hơn số mm này, tính cả cùi; 0 =
   * tắt.
   */
  @Expose() @ApiProperty() solverLaserMinTailMm!: number;
  /**
   * Luật xưởng "tối đa N cỡ đoạn/cây": khoá = mã xưởng (Workshop.code), giá trị 1-10; xưởng không
   * có khoá = không có luật riêng.
   */
  @Expose()
  @ApiProperty({ type: 'object', additionalProperties: { type: 'number' } })
  solverMaxSizesPerBarByWorkshop!: Record<string, number>;
  /** Máy cắt bắt buộc theo xưởng: khoá = mã xưởng (Workshop.code), giá trị laser | tu_dong. */
  @Expose()
  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'string', enum: ['laser', 'tu_dong', 'laser_tu_dong'] },
  })
  solverMachineByWorkshop!: Record<string, 'laser' | 'tu_dong' | 'laser_tu_dong'>;
  /**
   * Bảng cắt lấy từ đâu theo xưởng: khoá = mã xưởng (Workshop.code), SOLVER = ERP tự tính, IMPORT =
   * nhập từ tool; xưởng không có khoá = SOLVER.
   */
  @Expose()
  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'string', enum: ['SOLVER', 'IMPORT'] },
  })
  cutPlanSourceByWorkshop!: Record<string, 'SOLVER' | 'IMPORT'>;
  /**
   * Số cây/bó của MC Tự động theo quy cách (V20, H13-26, FI19...); {} = dùng solverBundleFactors
   * chung.
   */
  @Expose()
  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'array', items: { type: 'number' } },
  })
  solverBundleFactorsBySpec!: Record<string, number[]>;
  /** Cửa sổ hạn giao (ngày) khi gợi ý gộp đơn giảm hao hụt - xem SystemConfig.solverMergeWindowDays. */
  @Expose() @ApiProperty() solverMergeWindowDays!: number;
  /** Trần số SKU mỗi đợt tính / lệnh gộp - xem SystemConfig.solverMergeMaxSkus. */
  @Expose() @ApiProperty() solverMergeMaxSkus!: number;

  /** Dung sai giao thừa khi nhận hàng mua về (% của buyQty) - xem SystemConfig trong schema. */
  @Expose() @ApiProperty() purchaseOverReceiptTolerancePercent!: number;

  /** Phần A – Đợt 2: tiền tố số LSX Admin khai (vd MY, GP); rỗng = nhận mọi tiền tố. */
  @Expose() @ApiProperty({ type: [String] }) lsxPrefixes!: string[];
  /** 22/12/2026: danh sách đơn vị đếm (vật tư thuộc danh sách thì số mua / nhận / xuất là số nguyên). */
  @Expose() @ApiProperty({ type: [String] }) countableUnits!: string[];

  /** Địa chỉ ERP in lên tem QR máy xưởng; null = dùng địa chỉ trình duyệt đang mở. */
  @Expose() @ApiProperty({ nullable: true, type: String }) floorPublicUrl!: string | null;

  /** Mạng công ty được phép đăng nhập (công nhân); rỗng = không giới hạn. */
  @Expose() @ApiProperty({ type: [String] }) floorAllowedIps!: string[];

  /** Thể tích 1 cont (m³) tính load cont của SKU - mặc định 68. */
  @Expose() @ApiProperty() containerVolumeM3!: number;

  // Phần A – Đợt 3 (YC10)
  /** Năng lực cont/ngày của xưởng Phú An và mỗi kho đóng gói - mặc định 1,3. */
  @Expose() @ApiProperty() capacityContPerDay!: number;

  /** Số ngày/cont ở Phôi, Hàn của xưởng Phước An - mặc định 4. */
  @Expose() @ApiProperty() daysPerContPhuocAn!: number;

  // Phần A – Đợt 4 (YC6)
  /** Số ngày vật tư được về sớm nhất trước hạn chót - mặc định 4. */
  @Expose() @ApiProperty() materialEarliestArrivalDays!: number;
  /** Như trên nhưng cho vật tư còn lại (đóng gói…) - mặc định 6. */
  @Expose() @ApiProperty() finishedMaterialEarliestArrivalDays!: number;

  @Expose() @ApiProperty() updatedAt!: Date;

  constructor(partial: Partial<SystemConfigResponseDto>) {
    Object.assign(this, partial);
  }
}
