import { ApiProperty } from '@nestjs/swagger';
import { IsInt, IsString, Max, Min } from 'class-validator';
import { ProductionBatchStatus, ProductionOrderFloorStage } from '../../../generated/prisma/client';

/** Tổ gỗ (12/12/2026): thủ kho Gỗ báo số mảnh gỗ tổ gỗ làm xong của 1 lệnh xưởng - gửi KCS ngay. */
export class ReportGoBatchDto {
  @ApiProperty()
  @IsString()
  pieceId!: string;

  @ApiProperty({ description: 'Số mảnh làm xong lần này' })
  @IsInt()
  @Min(1)
  @Max(100000)
  qty!: number;
}

/** 1 mảnh gỗ của 1 lệnh. Lô KCS chấm xong (QC_DONE) đã bị ghi đè reportedQty = số đạt, nên `reportedQty` = chờ KCS + đạt. */
export interface GoBatchPlanPieceDto {
  pieceId: string;
  pieceCode: string;
  pieceName: string;
  qtyPerUnit: number;
  /** qtyPerUnit × SL lệnh. */
  plannedQty: number;
  /** Đã báo còn tính (chờ KCS + đạt) - phần KCS chấm lỗi / thiếu được báo lại. */
  reportedQty: number;
  awaitingQcQty: number;
  passedQty: number;
  /** Σ lỗi KCS đã chấm (lịch sử, đã trừ khỏi số báo - tổ gỗ làm bù rồi báo lại). */
  failedQty: number;
  shortQty: number;
  /** Báo thêm được tối đa (= cần - đã báo còn tính). */
  remainingQty: number;
}

export interface GoBatchHistoryDto {
  id: string;
  pieceId: string;
  pieceName: string;
  status: ProductionBatchStatus;
  /** Chờ KCS: số báo; đã chấm: số đạt. */
  qty: number;
  failedQty: number;
  shortQty: number;
  reportedAt: string;
  reportedByName: string;
  reviewedAt: string | null;
  defectReason: string | null;
}

export interface GoBatchPlanOrderDto {
  productionOrderId: string;
  productionInvoiceId: string | null;
  piCode: string | null;
  salesOrderCode: string | null;
  sku: string;
  productName: string;
  orderQty: number;
  floorStage: ProductionOrderFloorStage;
  /** Lệnh đang chạy ở xưởng (QLSX đã "Bắt đầu", chưa tạm dừng / kết thúc) - mới báo được. */
  canReport: boolean;
  pieces: GoBatchPlanPieceDto[];
  /** 20 lần báo gần nhất của lệnh (mới nhất trước). */
  history: GoBatchHistoryDto[];
}
