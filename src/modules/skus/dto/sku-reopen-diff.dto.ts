import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Exclude, Expose, Type } from 'class-transformer';
import { PieceMaterialKind } from '../../../generated/prisma/client';

/** 1 dòng khác biệt giữa bản định mức đang dùng (ACTIVE) và bản sửa (DRAFT). oldQty null = dòng mới thêm; newQty null = dòng bị bỏ. */
@Exclude()
export class ReopenDiffLineDto {
  @Expose() @ApiProperty({ enum: ['MANH', 'DETAIL'] }) branch!: 'MANH' | 'DETAIL';
  /** MANH: tên mảnh; DETAIL: nhóm (Sơn / Phụ kiện / Bao bì / Nệm). */
  @Expose() @ApiProperty() group!: string;
  /** Mô tả đọc được: mã + tên vật tư, kèm chiều dài / công đoạn với sắt. */
  @Expose() @ApiProperty() item!: string;
  @Expose()
  @ApiPropertyOptional({ enum: PieceMaterialKind, nullable: true })
  pieceMaterialKind?: PieceMaterialKind;
  @Expose() @ApiPropertyOptional({ nullable: true }) unit!: string | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) oldQty!: number | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) newQty!: number | null;

  constructor(partial: Partial<ReopenDiffLineDto>) {
    Object.assign(this, partial);
  }
}

/** Bảng thay đổi của SKU đang "Mở lại để sửa" so với bản đang dùng - chỉ có ở chi tiết SKU (GET /skus/:id). */
@Exclude()
export class ReopenDiffDto {
  @Expose() @ApiPropertyOptional({ nullable: true }) activeRevisionId!: string | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) draftRevisionId!: string | null;
  @Expose()
  @ApiProperty({ type: [ReopenDiffLineDto] })
  @Type(() => ReopenDiffLineDto)
  lines!: ReopenDiffLineDto[];

  constructor(partial: Partial<ReopenDiffDto>) {
    Object.assign(this, partial);
  }
}
