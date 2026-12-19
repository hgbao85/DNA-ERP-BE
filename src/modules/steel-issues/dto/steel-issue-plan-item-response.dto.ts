import { ApiProperty } from '@nestjs/swagger';
import { Exclude, Expose } from 'class-transformer';

/**
 * "Cần xuất bao nhiêu" theo LOẠI SẮT cho CẢ 1 PI (gộp mọi mảnh/SKU dùng chung vật tư trong PI,
 * xem changelog 2026-08-18-xuat-sat-po-pi-vat-tu.md mục 2) - nguồn ĐÚNG là kết quả phần mềm tính
 * cắt sắt đã duyệt (CuttingProposalLine.totalBars/bestStockLengthMm), KHÔNG phải định mức BOM (sửa
 * 2026-09-05: Mua hàng cũng mua theo đúng số này nên "Cần" phải khớp, số đoạn BOM không dùng ở đây
 * nữa). Không có bảng "kế hoạch xuất sắt" riêng.
 */
@Exclude()
export class SteelIssuePlanItemResponseDto {
  @Expose() @ApiProperty() materialId!: string;
  @Expose() @ApiProperty() materialCode!: string;
  @Expose() @ApiProperty() materialName!: string;
  /** Σ CuttingProposalLine.totalBars (đơn vị CÂY) của mọi dòng phương án cắt APPROVED còn phủ vật
   *  tư này trong PI. 0 nếu vật tư chỉ còn lịch sử đã xuất (phương án phủ nó đã bị tính lại). */
  @Expose() @ApiProperty() requiredBars!: number;
  /** Chiều dài cây (mm) mà mọi dòng phương án cắt đã duyệt cho vật tư này trong PI đã CHỐT dùng
   *  chung - DB-enforced bởi CuttingProposalsService.findConflictingStockLengthReason() lúc duyệt,
   *  nên không thể có 2 giá trị khác nhau. `null` nếu không còn dòng nào hiệu lực. */
  @Expose() @ApiProperty({ nullable: true }) bestStockLengthMm!: number | null;
  /** Σ barCount các đợt SteelIssue gốc (không tính rework) đã xuất cho vật tư này trong cả PI. */
  @Expose() @ApiProperty() issuedBarCount!: number;
  /// B4 Đợt 3c (mục 13.6 changelog) - phần CÒN được xuất theo giữ chỗ (quantity - consumedQty)
  /// của CuttingProposal đã duyệt cho vật tư này. `null` = phương án duyệt TRƯỚC
  /// STEEL_ISSUE_RESERVATION_CUTOVER (không giữ chỗ, cơ chế cũ) hoặc chưa có phương án nào -
  /// không phải 0, tránh hiểu nhầm "không được xuất gì" khi thật ra không bị giới hạn qua đường
  /// giữ chỗ (theo dõi bằng requiredBars/issuedBarCount như trước giờ).
  @Expose() @ApiProperty({ nullable: true }) remainingToIssue!: number | null;
  /** Rà soát 19/12/2026: số cây đang trên phiếu XK chờ ký - ĐÃ trừ khỏi remainingToIssue. */
  @Expose() @ApiProperty() pendingSlipBars!: number;
  /// Tồn vật lý thật trong kho (stock_quant) của vật tư này TẠI THỜI ĐIỂM xem màn hình - không
  /// phải số dành riêng cho lệnh này, chỉ để thủ kho biết kho có bao nhiêu trước khi xuất.
  /// `null` = vật tư chưa được gán Kho (Material.warehouseId trống).
  @Expose() @ApiProperty({ nullable: true }) physicalStockQty!: number | null;
  /** CS2 (20/11/2026): số cây theo TỪNG chiều dài cây của phương án (cây lẻ kho Phôi + cây chiều dài mua), tăng dần theo
   *  chiều dài; phương án 1 chiều dài thì 1 phần tử. physicalStockQty = tồn vật lý ô chiều dài đó ở kho Phôi của lệnh. */
  @Expose()
  @ApiProperty({
    type: 'array',
    items: {
      type: 'object',
      properties: {
        lengthMm: { type: 'number' },
        requiredBars: { type: 'number' },
        issuedBars: { type: 'number' },
        pendingBars: { type: 'number' },
        physicalStockQty: { type: 'number', nullable: true },
      },
    },
  })
  lengths!: Array<{
    lengthMm: number;
    requiredBars: number;
    issuedBars: number;
    /** Rà soát 19/12/2026: cây chiều dài này đang trên phiếu XK chờ ký. */
    pendingBars: number;
    physicalStockQty: number | null;
  }>;

  /** 01/12/2026: tồn kho Phôi (đúng kho xưởng làm lệnh) ở các chiều dài KHÁC chiều dài phương án,
   *  chỉ qty > 0, tăng dần theo lengthMm; rỗng nếu không có. Chỉ để thủ kho biết, KHÔNG dùng cho lệnh này. */
  @Expose()
  @ApiProperty({
    type: 'array',
    items: {
      type: 'object',
      properties: { lengthMm: { type: 'number' }, qty: { type: 'number' } },
    },
  })
  otherStock!: Array<{ lengthMm: number; qty: number }>;

  constructor(partial: Partial<SteelIssuePlanItemResponseDto>) {
    Object.assign(this, partial);
  }
}
