import {
  MfgStage,
  ProductionBatchStatus,
  ProductionOrderFloorStage,
} from '../../../generated/prisma/client';

/** Phú Tài (14/12/2026): 1 mảnh (khung) của 1 lệnh xưởng gia công ngoài. `stage` = HAN nếu mảnh qua hàn, PHOI nếu không. */
export interface OutsourcePlanPieceDto {
  pieceId: string;
  pieceCode: string;
  pieceName: string;
  stage: MfgStage;
  qtyPerUnit: number;
  plannedQty: number;
  /** Đã nhập còn tính (chờ KCS + đạt). */
  reportedQty: number;
  awaitingQcQty: number;
  passedQty: number;
  failedQty: number;
  shortQty: number;
  remainingQty: number;
}

export interface OutsourceBatchHistoryDto {
  id: string;
  pieceId: string;
  pieceName: string;
  stage: MfgStage;
  status: ProductionBatchStatus;
  qty: number;
  failedQty: number;
  shortQty: number;
  reportedAt: string;
  reportedByName: string;
  reviewedAt: string | null;
  defectReason: string | null;
}

export interface OutsourcePlanOrderDto {
  productionOrderId: string;
  productionInvoiceId: string | null;
  piCode: string | null;
  lsxCode: string | null;
  salesOrderCode: string | null;
  workshopName: string | null;
  sku: string;
  productName: string;
  orderQty: number;
  floorStage: ProductionOrderFloorStage;
  /** QLSX đã bấm Bắt đầu lệnh (cổng xưởng) thì mới nhập được. */
  canReport: boolean;
  /** Mốc "Phú Tài giao khung" (YYYY-MM-DD) - null = KHSX chưa đặt. */
  dueDate: string | null;
  pieces: OutsourcePlanPieceDto[];
  history: OutsourceBatchHistoryDto[];
}

export interface OutsourceCloseResultDto {
  productionInvoiceId: string;
  lines: {
    warehouseCode: string;
    materialCode: string;
    materialName: string;
    stockLengthMm: number;
    heldQty: number;
    writtenOffQty: number;
  }[];
}
