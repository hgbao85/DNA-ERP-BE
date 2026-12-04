import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Exclude, Expose, Type } from 'class-transformer';
import { ContainerLoadDto } from '../../../common/dto/container-load.dto';
import {
  CuttingProposalStatus,
  ProdApprovalStatus,
  ProdItemStageType,
  ProductionOrderFloorStage,
} from '../../../generated/prisma/client';
import { MaterialChoiceRefDto } from '../../../common/utils/material-choice-ref.util';
import type { PendingDeadlineChangeRef } from '../deadline-changes/deadline-changes.types';

/** Phần A – Đợt 2: xưởng cơ khí gắn với dòng SKU. */
class ItemWorkshopDto {
  @Expose() @ApiProperty() id!: string;
  @Expose() @ApiProperty() code!: string;
  @Expose() @ApiProperty() name!: string;
}

class ItemStageDto {
  @Expose() @ApiProperty({ enum: ProdItemStageType }) stageType!: ProdItemStageType;
  @Expose() @ApiProperty() deadline!: Date;
}

@Exclude()
export class ProductionInvoiceItemResponseDto {
  @Expose() @ApiProperty() id!: string;
  /**
   * Null = "chưa gom vào PI nào" - trạng thái ban đầu lúc Sales tạo PO, và cũng là trạng thái SKU
   * quay về sau khi Sếp từ chối (rejectItem/rejectBatch, 2026-08-24) để hiện lại được ở "Tối ưu
   * cắt sắt" (xem CuttingProposalsService.loadBatchContext()).
   */
  @Expose() @ApiPropertyOptional({ nullable: true }) productionInvoiceId!: string | null;
  /**
   * PO gốc của riêng SKU này. PHẢI đọc ở đây chứ không phải ở PI cha: PI gộp chứa SKU của nhiều
   * PO khác nhau nên PI cha không có salesOrder (null) - đây là thứ duy nhất cho biết SKU thuộc
   * đơn hàng nào khi hiện cây PI → PO → SKU.
   */
  @Expose() @ApiPropertyOptional({ nullable: true }) salesOrderId!: string | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) salesOrderCode!: string | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) customerName!: string | null;
  @Expose() @ApiProperty() mfgProductId!: string;
  @Expose() @ApiProperty() factoryCode!: string;
  @Expose() @ApiProperty() productName!: string;
  /** Phần A – Đợt 1 (YC9): thùng + load cont của SKU. */
  @Expose()
  @Type(() => ContainerLoadDto)
  @ApiPropertyOptional({ type: ContainerLoadDto, nullable: true })
  containerLoad!: ContainerLoadDto | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) productVariantId!: string | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) colorCode!: string | null;
  /** Loại dây (mã SHT)/loại nệm Sales chọn cho dòng này - null khi SKU không có lựa chọn. */
  @Expose()
  @ApiPropertyOptional({ type: MaterialChoiceRefDto, nullable: true })
  wireMaterial!: MaterialChoiceRefDto | null;
  @Expose()
  @ApiPropertyOptional({ type: MaterialChoiceRefDto, nullable: true })
  cushionMaterial!: MaterialChoiceRefDto | null;
  @Expose() @ApiProperty() quantity!: number;
  @Expose() @ApiPropertyOptional({ nullable: true }) materialDeadline!: Date | null;
  /** "Mua VT còn lại" (2026-10-27) - null = KHSX chưa đặt, FE hiện đề xuất Bắt đầu đóng gói − 1 (04/12/2026; trước đây − 7). */
  @Expose() @ApiPropertyOptional({ nullable: true }) finishedMaterialDeadline!: Date | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) deliveryDeadline!: Date | null;
  @Expose()
  @ApiPropertyOptional({ enum: ProdApprovalStatus, nullable: true })
  prodApprovalStatus!: ProdApprovalStatus | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) requestedAt!: Date | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) requestedById!: string | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) warehouseCode!: string | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) warehouseName!: string | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) qlsxAt!: Date | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) qlsxById!: string | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) decidedAt!: Date | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) decidedById!: string | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) rejectReason!: string | null;
  /**
   * Trạng thái phương án cắt MỚI NHẤT của SKU này - null nếu chưa từng tính (chưa duyệt).
   * Chỉ findAll/findOne (production-invoices.service.ts) mới nạp; các hàm ghi khác (approveItem,
   * sendItemToQlsx...) để undefined, KHÔNG bắt buộc set null tường minh - FE chỉ cần hiện "đang
   * tính" khi có giá trị CALCULATING, im lặng bỏ qua field còn lại là đúng ý.
   */
  @Expose()
  @ApiPropertyOptional({ enum: CuttingProposalStatus, nullable: true })
  cuttingProposalStatus?: CuttingProposalStatus | null;
  @Expose() @ApiPropertyOptional({ nullable: true }) cuttingProposalRequestedAt?: Date | null;
  /**
   * ProductionOrder thật đã tạo cho SKU này - null nếu chưa duyệt HOẶC đã duyệt (APPROVED) nhưng
   * lệnh sản xuất tạo thất bại (race hiếm: BOM bị deactivate đúng khoảnh khắc giữa 2 lệnh, xem
   * ProductionInvoicesService.retryProductionOrder(), đính chính 2026-08-29). FE dùng để phát
   * hiện SKU "kẹt" (`prodApprovalStatus=APPROVED` mà `productionOrderId=null`) và hiện nút tạo lại
   * lệnh - không thể suy ra chỉ từ `prodApprovalStatus` vì cả 2 ca đều hiện "đã duyệt" như nhau.
   * Cùng idiom `cuttingProposalStatus` - chỉ findAll/findOne mới nạp, các hàm ghi khác để undefined.
   */
  @Expose() @ApiPropertyOptional({ nullable: true }) productionOrderId?: string | null;
  /** QLSX kiểm soát qua nút Bắt đầu/Kết thúc ở "Bảng thống kê" (2026-08-31) - null khi item chưa
   *  có ProductionOrder (chưa duyệt/kẹt). Cùng idiom `productionOrderId` - chỉ findAll/findOne
   *  mới nạp. */
  @Expose()
  @ApiPropertyOptional({ enum: ProductionOrderFloorStage, nullable: true })
  floorStage?: ProductionOrderFloorStage | null;
  /** true = ProductionOrder.bomRevisionId đã ghim KHÁC bản ACTIVE hiện tại của sản phẩm - QLSX
   *  bấm "Nạp lại định mức" (POST /production-orders/:id/resync-bom) để đổi sang bản mới. Cùng
   *  idiom `floorStage` - null khi item chưa có ProductionOrder, chỉ findAll/findOne mới nạp. Xem
   *  ProductionOrdersService.fetchActiveBomRevisionIds() - cùng phép so id, tính riêng ở đây
   *  (không gọi chéo sang ProductionOrdersService) vì PI-item và ProductionOrder là 2 module độc
   *  lập, tính lại 1 query nhỏ rẻ hơn thêm phụ thuộc module. */
  @Expose() @ApiPropertyOptional({ nullable: true }) bomOutOfDate?: boolean | null;
  @Expose() @ApiPropertyOptional({ type: [ItemStageDto] }) stages!: ItemStageDto[];
  /** Phần A – Đợt 2: số LSX nhà máy của dòng (vd MY-313), null = chưa nhập (lệnh cũ / KHSX chưa điền). */
  @Expose() @ApiPropertyOptional({ nullable: true }) lsxCode!: string | null;
  /** QLSX theo xưởng: xưởng của SKU (null = SKU cũ chưa có xưởng). */
  @Expose() @ApiPropertyOptional({ type: String, nullable: true }) workshopId!: string | null;
  @Expose() @ApiPropertyOptional({ type: String, nullable: true }) workshopName!: string | null;
  /** Phần A – Đợt 2: xưởng cơ khí QLSX chọn lúc gửi Sếp (đi cùng vòng đời warehouseCode), null = chưa chọn. */
  @Expose()
  @ApiPropertyOptional({ type: ItemWorkshopDto, nullable: true })
  @Type(() => ItemWorkshopDto)
  workshop!: ItemWorkshopDto | null;

  /** Huỷ lệnh theo SKU (23/11/2026): thời điểm Sếp duyệt huỷ dòng này (null = đang chạy). Dòng huỷ ở lại lệnh cũ làm lịch sử. */
  @Expose() @ApiPropertyOptional({ nullable: true }) cancelledAt?: Date | null;
  /** Đề nghị huỷ đang chờ Sếp (null = không có). Chỉ findAll/findOne nạp, nơi khác undefined. */
  @Expose()
  @ApiPropertyOptional({ nullable: true })
  pendingCancelRequest?: { id: string; reason: string; requestedAt: Date } | null;

  /**
   * Phần A – Đợt 9 (YC2): yêu cầu đổi mốc đang chờ Sếp duyệt lại của dòng (null = không có). Chỉ findAll/findOne nạp (và route sửa mốc
   * 1 SKU), nơi khác để undefined.
   */
  @Expose()
  @ApiPropertyOptional({ nullable: true })
  pendingDeadlineChange?: PendingDeadlineChangeRef | null;

  constructor(partial: Partial<ProductionInvoiceItemResponseDto>) {
    Object.assign(this, partial);
  }
}
