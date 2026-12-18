import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Exclude, Expose, Type } from 'class-transformer';
import { ContainerLoadDto } from '../../../common/dto/container-load.dto';
import { PlanFormStatus } from '../../../generated/prisma/client';
import { ReopenDiffDto } from './sku-reopen-diff.dto';
import { SkuDetailReviewResponseDto, SkuManhReviewResponseDto } from './sku-review-response.dto';

@Exclude()
export class SkuResponseDto {
  @Expose() @ApiProperty() id!: string;
  @Expose() @ApiPropertyOptional({ nullable: true }) salesOrderId!: string | null;
  /** Mã PO thật (SalesOrder.orderCode, Sales tự nhập tay - 2026-09-10) — khác piCode (mã PI). */
  @Expose() @ApiPropertyOptional({ nullable: true }) salesOrderCode!: string | null;
  /** Hạn giao thật (SalesOrder.deliveryDate) — dùng cho cột "Hạn giao" ở Bảng thống kê. */
  @Expose() @ApiPropertyOptional({ nullable: true }) salesOrderDeliveryDate!: Date | null;
  @Expose() @ApiProperty() mfgProductId!: string;
  @Expose() @ApiProperty() factoryCode!: string;
  @Expose() @ApiProperty() productName!: string;
  /** Phần A – Đợt 1 (YC9): thùng + load cont của SKU. */
  @Expose()
  @Type(() => ContainerLoadDto)
  @ApiPropertyOptional({ type: ContainerLoadDto, nullable: true })
  containerLoad!: ContainerLoadDto | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) customerName!: string | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) imageUrl!: string | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) productionInvoiceId!: string | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) piCode!: string | null;
  @Expose() @ApiProperty({ enum: PlanFormStatus }) status!: PlanFormStatus;
  @Expose() @ApiPropertyOptional({ nullable: true }) note!: string | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) origin!: string | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) manhData!: unknown;
  @Expose() @ApiPropertyOptional({ nullable: true }) detailQuota!: unknown;
  /** Đang sửa lại mã đã duyệt (Mở lại để sửa) - bản định mức cũ vẫn đang dùng tới khi Sếp duyệt bản mới. */
  @Expose() @ApiProperty() reopened!: boolean;
  /** Chỉ có ở chi tiết (GET /skus/:id): null khi không sửa lại; khi sửa lại = các dòng thêm / bỏ / đổi số so với bản đang dùng. */
  @Expose()
  @Type(() => ReopenDiffDto)
  @ApiPropertyOptional({ type: ReopenDiffDto, nullable: true })
  reopenDiff?: ReopenDiffDto | null;
  /** Nháp tạm lưu (CHƯA gửi phê duyệt) - xem PlanForm.manhDraft. FE tự định hình shape. */
  @Expose() @ApiPropertyOptional({ nullable: true }) manhDraft!: unknown;
  @Expose() @ApiPropertyOptional({ nullable: true }) manhDraftSavedAt!: Date | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) manhDraftSavedBy!: string | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) detailDraft!: unknown;
  @Expose() @ApiPropertyOptional({ nullable: true }) detailDraftSavedAt!: Date | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) detailDraftSavedBy!: string | null;
  /** KHSX đã chốt xong nhánh mảnh/chi tiết chưa - null = chưa. 2 nhánh độc lập, xem PlanForm.status. */
  @Expose() @ApiPropertyOptional({ nullable: true }) manhForwardedAt!: Date | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) detailForwardedAt!: Date | null;
  /** Lý do Sếp từ chối ở lần gần nhất - null nếu chưa từng bị từ chối hoặc đã duyệt xong sau đó. */
  @Expose() @ApiPropertyOptional({ nullable: true }) bossRejectReason!: string | null;
  @Expose() @ApiProperty() createdById!: string;
  @Expose() @ApiProperty() createdAt!: Date;
  @Expose() @ApiProperty() updatedAt!: Date;
  @Expose()
  @ApiProperty({ type: [SkuManhReviewResponseDto] })
  @Type(() => SkuManhReviewResponseDto)
  manhReviews!: SkuManhReviewResponseDto[];
  @Expose()
  @ApiProperty({ type: [SkuDetailReviewResponseDto] })
  @Type(() => SkuDetailReviewResponseDto)
  detailReviews!: SkuDetailReviewResponseDto[];

  constructor(partial: Partial<SkuResponseDto>) {
    Object.assign(this, partial);
  }
}
