import { ApiPropertyOptional, ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { PROCESS_STEPS, ProcessStepValue } from '../../../common/constants/process-steps.constant';

/** 5 nhóm vật tư "phẳng theo mảnh" (không có khái niệm cắt) có thể xuất hiện trong 1 mảnh,
 *  cạnh Sắt (segments). Tag tường minh trên từng dòng vì 1 mảnh giờ nhận vật tư từ nhiều
 *  nhóm cùng lúc trong 1 payload duy nhất - không còn suy nhóm từ route như DAY/DINH cũ.
 *  FINISHED_COMPONENT (2026-10-01, vd chân nhôm) KHÁC 4 nhóm còn lại: không có MaterialGroup/
 *  systemKey riêng - nằm lồng trong nhóm Sắt qua Material.steelSubGroup=FINISHED_COMPONENT, xem
 *  SkusService.assertOrAssignSteelSubGroup. */
export const PIECE_MATERIAL_LINE_GROUPS = [
  'WIRE',
  'NAIL',
  'RIVET',
  'PLASTIC_BUTTON',
  'FINISHED_COMPONENT',
  /** Hàng gỗ/sofa (12/12/2026, quản lý câu 11b): gỗ / vải / mút khai THEO TỪNG MẢNH gỗ - vật tư nhóm "Vật tư khác" (OTHER).
   *  Chỉ dùng cho mảnh có needsGo=true. */
  'WOOD',
] as const;
export type PieceMaterialLineGroup = (typeof PIECE_MATERIAL_LINE_GROUPS)[number];

export const PIECE_MATERIAL_KINDS = ['WOOD', 'FABRIC', 'FOAM'] as const;
export type PieceMaterialKindValue = (typeof PIECE_MATERIAL_KINDS)[number];

/** Re-export từ common/constants - production-batches.service.ts (báo tiến độ công đoạn vật tư
 *  thành phẩm) cũng cần đúng danh sách/thứ tự này, và không được phụ thuộc ngược vào module skus. */
export { PROCESS_STEPS, ProcessStepValue };

/** 1 đoạn sắt cấu thành 1 mảnh (nhóm SAT) - resolve-or-create SegmentSpec theo (materialId, cutLengthMm). */
export class QuotaSegmentDto {
  @ApiProperty({ description: 'Material phải thuộc nhóm vật tư Sắt (systemKey=STEEL_BAR)' })
  @IsString()
  materialId!: string;

  /// Decimal(7,1) ở DB (2026-08-19) - dữ liệu thật có chiều dài lẻ 1 chữ số thập phân (vd
  /// 590.5mm), IsInt() cũ sẽ chặn nhầm giá trị hợp lệ.
  @ApiProperty({ description: 'vd 930 hoặc 590.5 (tối đa 1 chữ số thập phân)' })
  @IsNumber({ maxDecimalPlaces: 1 })
  @Min(1)
  cutLengthMm!: number;

  @ApiProperty()
  @IsInt()
  @Min(1)
  qtyPerPiece!: number;

  @ApiPropertyOptional({ description: 'Ghi chú riêng cho đoạn sắt này (vd "mạ kẽm")' })
  @IsOptional()
  @IsString()
  note?: string;

  @ApiPropertyOptional({
    enum: PROCESS_STEPS,
    isArray: true,
    description: 'Công đoạn phôi chi tiết của đoạn sắt này (cắt/uốn/dập/đục lỗ/tán) - đa chọn',
  })
  @IsOptional()
  @IsArray()
  @IsIn(PROCESS_STEPS, { each: true })
  processSteps?: ProcessStepValue[];
}

/** 1 dòng vật tư Dây/Đinh/Tán rút/Nút nhựa cấu thành 1 mảnh - resolve-or-assign nhóm vật tư
 *  của material theo `group` (xem PieceMaterialItem, KHÔNG dùng PieceBom/SegmentSpec vì đó
 *  là khái niệm "đoạn cắt" chỉ đúng cho Sắt). */
export class QuotaPieceMaterialLineDto {
  @ApiProperty({ enum: PIECE_MATERIAL_LINE_GROUPS })
  @IsIn(PIECE_MATERIAL_LINE_GROUPS)
  group!: PieceMaterialLineGroup;

  @ApiPropertyOptional({
    enum: PIECE_MATERIAL_KINDS,
    description: 'Bắt buộc khi group=WOOD.',
  })
  @IsOptional()
  @IsIn(PIECE_MATERIAL_KINDS)
  pieceMaterialKind?: PieceMaterialKindValue;

  @ApiProperty({ description: 'Material phải thuộc đúng nhóm vật tư khai báo ở `group`' })
  @IsString()
  materialId!: string;

  @ApiProperty()
  @IsNumber()
  @IsPositive()
  qtyPerPiece!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;

  @ApiPropertyOptional({ description: 'URL ảnh đính kèm (upload qua POST /uploads/image)' })
  @IsOptional()
  @IsString()
  photoUrl?: string;

  @ApiPropertyOptional({
    default: false,
    description:
      'CHỈ có ý nghĩa khi group=PLASTIC_BUTTON (Nút nhựa) hoặc FINISHED_COMPONENT (Vật tư thành phẩm) - đánh dấu dòng này "đi kèm mảnh khi xuất đan". Nhóm khác luôn bị ép về false, xem SkusService.replacePieces.',
  })
  @IsOptional()
  @IsBoolean()
  includeInWeaving?: boolean;
}

/** 1 dòng định mức "Sắt tự tính" (vd tấm sắt lá → "Pat", tỷ lệ cắt cố định) -
 *  PieceMaterialYield, KHÔNG dùng PieceBom/SegmentSpec (đó là "đoạn cắt" qua solver, chỉ đúng cho
 *  nhóm con Phần mềm) hay PieceMaterialItem (đó là tiêu hao phẳng, không có khái niệm "1 đơn vị
 *  ra N cái"). Material PHẢI thuộc nhóm Sắt + nhóm con SELF_CALC (2026-10-01, tự gán nếu material
 *  chưa có nhóm - xem SkusService.assertOrAssignSteelSubGroup; trước đây KHÔNG ràng buộc gì, lẫn
 *  được cả Phần mềm/Vật tư thành phẩm vào đây). KHÔNG ràng buộc needsHan (gỡ bỏ 2026-08-22) - áp
 *  dụng cho cả piece needsHan=false lẫn needsHan=true (vd "Pat" cắt xong vẫn phải báo Hàn riêng) -
 *  xem ProductionBatchesService.findPhoiEligibleBomPieces(). */
export class QuotaPieceMaterialYieldDto {
  @ApiProperty()
  @IsString()
  materialId!: string;

  @ApiProperty({
    description: 'Số vật tư thành phẩm cắt được từ 1 đơn vị material (vd 1 cây = 12 chân)',
  })
  @IsInt()
  @Min(1)
  piecesPerBar!: number;

  @ApiPropertyOptional({
    default: 1,
    description:
      'Số vật tư thành phẩm cần dùng cho 1 piece (mảnh) này - vd 1 "pat" gồm 3 miếng sắt lá. Độc lập với piecesPerBar (đó là tỷ lệ cắt cho Mua hàng, đây là tỷ lệ lắp ráp cho Sản xuất)',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  qtyPerPiece?: number;

  @ApiPropertyOptional({
    enum: PROCESS_STEPS,
    isArray: true,
    description:
      'Công đoạn phôi chi tiết của vật tư thành phẩm này (cắt/uốn/dập/đục lỗ/tán) - đa chọn',
  })
  @IsOptional()
  @IsArray()
  @IsIn(PROCESS_STEPS, { each: true })
  processSteps?: ProcessStepValue[];
}

/** 1 mảnh (nhóm SAT) - resolve-or-create Piece theo tên trong phạm vi sản phẩm. Chứa:
 *  Sắt nhóm con Phần mềm (`segments`, phân cấp đoạn cắt qua solver), Dây/Đinh/Tán rút/Nút nhựa/
 *  Vật tư thành phẩm (`materialLines`, phẳng theo mảnh, không có khái niệm cắt - Vật tư thành
 *  phẩm là nhóm con FINISHED_COMPONENT của Sắt, 2026-10-01), và Sắt nhóm con Tự tính
 *  (`materialYields`, định mức "1 đơn vị ra N cái", áp dụng bất kể needsHan). */
export class QuotaPieceDto {
  @ApiProperty({ description: 'Tên mảnh - resolve-or-create Piece theo tên (case-insensitive)' })
  @IsString()
  @MinLength(1)
  name!: string;

  @ApiProperty({ description: 'Số lượng mảnh này trên 1 SKU' })
  @IsInt()
  @Min(1)
  qtyPerUnit!: number;

  @ApiPropertyOptional({ default: true, description: 'Mảnh này có cần routing sang Hàn' })
  @IsOptional()
  @IsBoolean()
  needsHan?: boolean;

  @ApiPropertyOptional({ default: true, description: 'Mảnh này có cần routing sang Sơn' })
  @IsOptional()
  @IsBoolean()
  needsSon?: boolean;

  @ApiPropertyOptional({
    default: false,
    description:
      'Mảnh gỗ/sofa do tổ gỗ làm (11/12/2026) - không cắt sắt, không qua Phôi/Hàn/Sơn. true thì needsHan/needsSon bị bỏ qua (luôn false), segments phải rỗng',
  })
  @IsOptional()
  @IsBoolean()
  needsGo?: boolean;

  @ApiProperty({ type: [QuotaSegmentDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => QuotaSegmentDto)
  segments!: QuotaSegmentDto[];

  @ApiPropertyOptional({
    type: [QuotaPieceMaterialLineDto],
    description: 'Dây/Đinh/Tán rút/Nút nhựa của mảnh này',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => QuotaPieceMaterialLineDto)
  materialLines?: QuotaPieceMaterialLineDto[];

  @ApiPropertyOptional({
    type: [QuotaPieceMaterialYieldDto],
    description: 'Định mức "vật tư thành phẩm" (áp dụng bất kể needsHan)',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => QuotaPieceMaterialYieldDto)
  materialYields?: QuotaPieceMaterialYieldDto[];
}

/** 1 dòng vật tư phẳng - materialId chọn thẳng từ catalog Material có sẵn. Vẫn dùng làm shape
 *  tham số nội bộ của replaceConsumableLines/replaceAccessoryItems (xem skus.service.ts). */
export class QuotaMaterialLineDto {
  @ApiProperty()
  @IsString()
  materialId!: string;

  @ApiProperty()
  @IsNumber()
  @IsPositive()
  qtyPerUnit!: number;

  @ApiPropertyOptional({
    description:
      'Quy cách riêng của dòng trên SKU này - CHỈ nhận khi vật tư là nệm (detailKind=CUSHION), vật tư khác bị bỏ qua ' +
      '(quy cách của chúng luôn lấy từ Material.spec). Bỏ trống = không có quy cách riêng.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  spec?: string;

  @ApiPropertyOptional({ description: 'Xem QuotaDetailLineDto.withCushion', nullable: true })
  @IsOptional()
  @IsBoolean()
  withCushion?: boolean | null;
}

/** 3 nhóm định mức chi tiết - Sơn/Phụ kiện/Bao bì đều nhập/duyệt chung 1 lần (1 account, 1
 *  trang, 1 quyết định duyệt) dù lưu ở 2 bảng khác nhau (ConsumableBom cho Sơn, BomAccessoryItem
 *  cho Phụ kiện/Bao bì) - tag `group` tường minh trên từng dòng để service biết ghi vào bảng nào. */
export const DETAIL_LINE_GROUPS = ['DAY_SON', 'VAT_TU_PHU_KIEN', 'BAO_BI_DONG_GOI'] as const;
export type DetailLineGroup = (typeof DETAIL_LINE_GROUPS)[number];

export class QuotaDetailLineDto {
  @ApiProperty({ enum: DETAIL_LINE_GROUPS })
  @IsIn(DETAIL_LINE_GROUPS)
  group!: DetailLineGroup;

  @ApiProperty()
  @IsString()
  materialId!: string;

  @ApiProperty()
  @IsNumber()
  @IsPositive()
  qtyPerUnit!: number;

  @ApiPropertyOptional({
    description: 'Quy cách riêng theo SKU - chỉ áp dụng cho nệm, xem QuotaMaterialLineDto.spec',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  spec?: string;

  @ApiPropertyOptional({
    nullable: true,
    description:
      'Chỉ cho dòng Bao bì của SKU có tick "Không nệm": true = chỉ dùng khi đơn chọn có nệm, false = chỉ dùng khi đơn chọn ' +
      '"Không nệm". Bỏ trống / null = luôn dùng.',
  })
  @IsOptional()
  @IsBoolean()
  withCushion?: boolean | null;
}

/**
 * Body của POST /:id/manh-quota (luôn dùng `pieces` - mảnh giờ chứa cả 5 nhóm vật tư) và
 * /:id/detail-quota (luôn dùng `detailLines` - chi tiết giờ chứa cả 3 nhóm Sơn/Phụ kiện/Bao bì) -
 * service validate field nào bắt buộc theo endpoint, không polymorphic ở tầng DTO.
 */
export class UpdateQuotaDto {
  @ApiPropertyOptional({ type: [QuotaPieceDto], description: 'Dùng cho manh-quota' })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => QuotaPieceDto)
  pieces?: QuotaPieceDto[];

  @ApiPropertyOptional({
    type: [QuotaDetailLineDto],
    description: 'Dùng cho detail-quota (Sơn/Phụ kiện/Bao bì)',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => QuotaDetailLineDto)
  detailLines?: QuotaDetailLineDto[];

  @ApiPropertyOptional({
    type: [String],
    description:
      'Dùng cho manh-quota: id các loại dây (nhóm Dây) Sales được chọn khi lên đơn. Bỏ trống field = ' +
      'giữ nguyên; [] = xoá hết tick.',
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  wireOptions?: string[];

  @ApiPropertyOptional({
    type: [String],
    description:
      'Dùng cho detail-quota: id các loại nệm (Vật tư khác, phân loại Phụ kiện) Sales được chọn khi ' +
      'lên đơn. Bỏ trống field = giữ nguyên; [] = xoá hết tick.',
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  cushionOptions?: string[];

  @ApiProperty()
  @IsString()
  @MinLength(1)
  enteredBy!: string;
}
