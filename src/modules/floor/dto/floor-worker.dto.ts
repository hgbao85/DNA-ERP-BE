import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

/** Tổ của công nhân - đúng 3 tổ có màn quét (không có KCS/Đan). */
export const FLOOR_WORKER_STAGES = ['PHOI', 'HAN', 'SON'] as const;
export type FloorWorkerStage = (typeof FLOOR_WORKER_STAGES)[number];

/**
 * Tổ của TÀI KHOẢN công nhân (24/11/2026, CK_DG_QR): 3 tổ trên + Chuyền kiểm, Đóng gói, KCS chuyền kiểm. Từ 09/12 (CK / ĐG) và
 * 16/12 (KCS chuyền kiểm) tạo / đổi được KHÔNG cần công tắc CK_DG_QR_ENABLED (FloorAdminService; CK / ĐG bắt kho thành phẩm).
 * FLOOR_WORKER_STAGES giữ nguyên cho mọi chỗ khác (tiến độ, thống kê, KCS).
 */
export const FLOOR_ACCOUNT_STAGES = [
  ...FLOOR_WORKER_STAGES,
  'CHUYEN_KIEM',
  'DONG_GOI',
  'KCS_CHUYEN_KIEM',
] as const;
export type FloorAccountStage = (typeof FLOOR_ACCOUNT_STAGES)[number];
export const CK_DG_ACCOUNT_STAGES: readonly FloorAccountStage[] = [
  'CHUYEN_KIEM',
  'DONG_GOI',
  'KCS_CHUYEN_KIEM',
];

export class CreateFloorWorkerDto {
  @ApiProperty({ description: 'Tên đăng nhập, vd phoi.tuan' })
  @IsString()
  @MinLength(3)
  @MaxLength(40)
  @Matches(/^[a-zA-Z0-9_.-]+$/, {
    message: 'Tên đăng nhập chỉ gồm chữ, số, dấu chấm, gạch dưới, gạch ngang',
  })
  username!: string;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  firstName!: string;

  @ApiProperty()
  @IsString()
  @MaxLength(60)
  lastName!: string;

  @ApiProperty({ enum: FLOOR_ACCOUNT_STAGES })
  @IsIn(FLOOR_ACCOUNT_STAGES)
  stage!: FloorAccountStage;

  /** Mật khẩu đăng nhập web do QLSX đặt (09/12/2026, bỏ quét QR / tự đặt PIN). */
  @ApiProperty({ description: 'Mật khẩu đăng nhập, tối thiểu 8 ký tự' })
  @IsString()
  @MinLength(8, { message: 'Mật khẩu tối thiểu 8 ký tự' })
  @MaxLength(100)
  password!: string;

  /** Kho thành phẩm (mã kho) của công nhân chuyền kiểm / đóng gói - bắt buộc với 2 tổ này, bỏ qua với tổ khác. */
  @ApiPropertyOptional({
    description: 'Mã kho thành phẩm - bắt buộc với tổ CHUYEN_KIEM / DONG_GOI',
  })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  fgWarehouseCode?: string;

  /**
   * Xưởng của công nhân (09/12/2026). QLSX gắn xưởng: bỏ trống = xưởng của mình, gửi xưởng khác -> 403. QLSX / Admin không gắn xưởng:
   * bắt buộc với tổ Phôi / Hàn / Sơn; Chuyền kiểm / Đóng gói / KCS chuyền kiểm tuỳ chọn.
   */
  @ApiPropertyOptional({
    description:
      'Id xưởng của công nhân - bắt buộc với tổ Phôi / Hàn / Sơn khi người tạo không gắn xưởng',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[1-9]\d*$/, { message: 'Mã xưởng phải là số nguyên dương' })
  workshopId?: string;
}

/** Body `POST /floor/workers/:id/reset-pin` - QLSX đặt mật khẩu mới cho công nhân. */
export class ResetFloorWorkerPasswordDto {
  @ApiProperty({ description: 'Mật khẩu mới, tối thiểu 8 ký tự' })
  @IsString()
  @MinLength(8, { message: 'Mật khẩu tối thiểu 8 ký tự' })
  @MaxLength(100)
  password!: string;
}

export class UpdateFloorWorkerDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  firstName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(60)
  lastName?: string;

  @ApiPropertyOptional({ enum: FLOOR_ACCOUNT_STAGES })
  @IsOptional()
  @IsIn(FLOOR_ACCOUNT_STAGES)
  stage?: FloorAccountStage;

  /** Kho thành phẩm (mã kho) của công nhân chuyền kiểm / đóng gói - bắt buộc với 2 tổ này, bỏ qua với tổ khác. */
  @ApiPropertyOptional({
    description: 'Mã kho thành phẩm - bắt buộc với tổ CHUYEN_KIEM / DONG_GOI',
  })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  fgWarehouseCode?: string;

  /** Đổi xưởng (09/12/2026): không gửi = giữ nguyên, null = bỏ xưởng (QLSX gắn xưởng không bỏ được). Đổi thật thì đăng xuất mọi máy. */
  @ApiPropertyOptional({ nullable: true, type: String })
  @IsOptional()
  @IsString()
  @Matches(/^[1-9]\d*$/, { message: 'Mã xưởng phải là số nguyên dương' })
  workshopId?: string | null;

  /** Khoá/mở tài khoản (nghỉ việc, mất máy) - khoá thì thu hồi luôn phiên đăng nhập. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
