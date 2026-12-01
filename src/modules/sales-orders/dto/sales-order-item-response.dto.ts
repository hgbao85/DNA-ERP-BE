import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Exclude, Expose, Type } from 'class-transformer';
import { ContainerLoadDto } from '../../../common/dto/container-load.dto';
import { SalesOrderItemStatus } from '../../../generated/prisma/client';
import { MaterialChoiceRefDto } from '../../../common/utils/material-choice-ref.util';

/** 01/12/2026: một lần Sếp duyệt huỷ lệnh của dòng đơn (khác Sales huỷ dòng). */
@Exclude()
export class SalesOrderItemCancelHistoryDto {
  @Expose() @ApiProperty() requestId!: string;
  @Expose() @ApiProperty() lenhCode!: string;
  /** Lúc Sếp duyệt huỷ. */
  @Expose() @ApiProperty() cancelledAt!: Date;
  /** Lý do KHSX đề nghị huỷ. */
  @Expose() @ApiProperty() reason!: string;
  /** Ghi chú của Sếp khi duyệt. */
  @Expose() @ApiPropertyOptional({ nullable: true }) decisionNote!: string | null;
  @Expose() @ApiProperty() quantity!: number;
}

@Exclude()
export class SalesOrderItemResponseDto {
  @Expose() @ApiProperty() id!: string;
  @Expose() @ApiProperty() salesOrderId!: string;
  @Expose() @ApiProperty() mfgProductId!: string;
  @Expose() @ApiProperty() factoryCode!: string;
  @Expose() @ApiPropertyOptional({ nullable: true }) skuName!: string | null;
  /** Phần A – Đợt 1 (YC9): thùng + load cont của SKU. */
  @Expose()
  @Type(() => ContainerLoadDto)
  @ApiPropertyOptional({ type: ContainerLoadDto, nullable: true })
  containerLoad!: ContainerLoadDto | null;
  @Expose() @ApiProperty() totalQty!: number;
  @Expose() @ApiProperty() shippedQty!: number;
  @Expose() @ApiProperty({ enum: SalesOrderItemStatus }) status!: SalesOrderItemStatus;
  @Expose() @ApiPropertyOptional({ nullable: true }) deliveryDate!: Date | null;
  @Expose()
  @ApiPropertyOptional({ type: MaterialChoiceRefDto, nullable: true })
  wireMaterial!: MaterialChoiceRefDto | null;
  @Expose()
  @ApiPropertyOptional({ type: MaterialChoiceRefDto, nullable: true })
  cushionMaterial!: MaterialChoiceRefDto | null;
  /** Huỷ lệnh câu 2 (24/11/2026): Sales đã huỷ dòng (khách huỷ hẳn). */
  @Expose() @ApiPropertyOptional({ nullable: true }) cancelledAt!: Date | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) cancelReason!: string | null;
  /** 01/12/2026: các lần Sếp duyệt huỷ lệnh của dòng này, mới nhất đứng đầu; rỗng khi chưa từng huỷ. */
  @Expose()
  @Type(() => SalesOrderItemCancelHistoryDto)
  @ApiProperty({ type: SalesOrderItemCancelHistoryDto, isArray: true })
  cancelHistory: SalesOrderItemCancelHistoryDto[] = [];

  constructor(partial: Partial<SalesOrderItemResponseDto>) {
    Object.assign(this, partial);
  }
}
