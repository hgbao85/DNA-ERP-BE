import { ApiProperty } from '@nestjs/swagger';
import { Exclude, Expose } from 'class-transformer';

/** "Cần xuất bao nhiêu" theo material - mirror MaterialIssuePlanItemResponseDto, nguồn định mức là
 *  PieceMaterialYield thay vì ConsumableBom (không có field `stage` - luôn PHÔI). 1 material có
 *  thể dùng cho NHIỀU piece trong cùng order (vd cùng thanh nhôm cho cả "chân nhôm" và mảnh khác) -
 *  requiredQty gộp Σ qua mọi piece dùng material này. */
@Exclude()
export class MaterialYieldIssuePlanItemResponseDto {
  @Expose() @ApiProperty() materialId!: string;
  @Expose() @ApiProperty() materialCode!: string;
  @Expose() @ApiProperty() materialName!: string;
  /** ĐVT của vật tư (13/11/2026 - phiếu xuất đang lập trước để trống cột ĐVT). */
  @Expose() @ApiProperty() unit!: string;
  /** Σ ceil(plannedQty(piece) × qtyPerPiece / piecesPerBar) qua mọi PieceMaterialYield dùng
   *  material này trong revision - cùng công thức PieceMaterialYieldPurchaseService dùng để tính
   *  đề xuất mua, chỉ khác đơn vị đích (đây tính "cần xuất kho", không phải "cần mua thêm"). */
  @Expose() @ApiProperty() requiredQty!: number;
  /** Σ MaterialYieldIssue.issuedQty cho đúng (productionOrder, material) này. */
  @Expose() @ApiProperty() issuedQty!: number;
  /** requiredQty - issuedQty. Cap dùng bởi MaterialYieldIssuesService.create(). */
  @Expose() @ApiProperty() remainingToIssue!: number;
  /** Rà soát 18/12/2026: số đang nằm trên phiếu XK chờ ký - ĐÃ trừ khỏi remainingToIssue (còn lập phiếu được). */
  @Expose() @ApiProperty() pendingSlipQty!: number;
  /** Vật tư tính theo đơn vị đếm (22/12/2026): remainingToIssue đã làm tròn lên, ô xuất chỉ nhận số nguyên. */
  @Expose() @ApiProperty() countable!: boolean;

  constructor(partial: Partial<MaterialYieldIssuePlanItemResponseDto>) {
    Object.assign(this, partial);
  }
}
