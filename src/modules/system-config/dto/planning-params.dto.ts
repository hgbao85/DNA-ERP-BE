import { ApiProperty } from '@nestjs/swagger';
import { Exclude, Expose } from 'class-transformer';

/** Tham số lập kế hoạch MỌI người đăng nhập được đọc (không cần quyền SYSTEM_CONFIG vốn chỉ Admin có). */
@Exclude()
export class PlanningParamsDto {
  /** Thể tích 1 cont (m³) - FE dùng xem trước load cont khi nhập kích thước thùng. */
  @Expose() @ApiProperty() containerVolumeM3!: number;
  /** Phần A – Đợt 2: tiền tố số LSX Admin khai (vd ["MY","GP"]); rỗng = mọi tiền tố đúng dạng. FE dùng cho ô chọn tiền tố. */
  @Expose() @ApiProperty({ type: [String] }) lsxPrefixes!: string[];
  /** 22/12/2026: danh sách đơn vị đếm (cái, tấm, gói...) - FE biết vật tư nào làm tròn / bắt số nguyên. */
  @Expose() @ApiProperty({ type: [String] }) countableUnits!: string[];

  // Phần A – Đợt 3 (YC10)
  /** Năng lực cont/ngày (Phú An + mỗi kho đóng gói) - FE tính mốc đề xuất. */
  @Expose() @ApiProperty() capacityContPerDay!: number;
  /** Số ngày/cont ở Phôi, Hàn của xưởng Phước An. */
  @Expose() @ApiProperty() daysPerContPhuocAn!: number;

  // Phần A – Đợt 4 (YC6)
  /** Số ngày vật tư được về sớm nhất trước hạn chót (N) - FE màn "Vật tư cần về". */
  @Expose() @ApiProperty() materialEarliestArrivalDays!: number;
  /** Số ngày vật tư còn lại (đóng gói…) được về sớm nhất trước hạn chót - mặc định 6. */
  @Expose() @ApiProperty() finishedMaterialEarliestArrivalDays!: number;

  constructor(partial: Partial<PlanningParamsDto>) {
    Object.assign(this, partial);
  }
}
