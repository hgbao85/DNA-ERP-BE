/**
 * Lỗi C phần 1 - hộp nhắc khi QLSX bấm "Bắt đầu" sớm (spec 6.10, R14, AC38–AC40; quản lý xưởng 05/12 câu 7 + 07/12 câu 6a).
 * `GET /production-orders/:id/floor-start-check` - chỉ đọc, không chặn bắt đầu.
 */
export class FloorStartCheckSteelHolderDto {
  /** Mã lệnh (LSX) đang giữ. */
  lenhCode!: string;
  qty!: number;
  /** Ngày cần của lệnh đang giữ = PHOI_START sớm nhất của lệnh đó (YYYY-MM-DD) hoặc null. */
  needDay!: string | null;
}

export class FloorStartCheckSteelDto {
  materialCode!: string;
  materialName!: string;
  stockLengthMm!: number;
  /** Số cây lệnh này còn chờ về (dòng mua chưa nhận khớp SKU - purchaseLineMatcher). */
  waitingQty!: number;
  /** Lệnh khác đang giữ cây ở ô đó, ngày cần muộn nhất trước. */
  heldFor!: FloorStartCheckSteelHolderDto[];
}

export class FloorStartCheckEarlierDto {
  /** Lệnh có PHOI_START sớm hơn còn chờ về đúng ô sắt mà lệnh này đang giữ. */
  lenhCode!: string;
  materialCode!: string;
  materialName!: string;
  stockLengthMm!: number;
  /** Số cây lệnh này đang giữ ở ô đó. */
  heldQty!: number;
  /** Số cây lệnh kia còn chờ về. */
  waitingQty!: number;
  phoiStart!: string;
}

export class FloorStartCheckPendingPurchaseDto {
  materialName!: string;
  /** Sắt cây (stockLengthMm > 0) = "cây"; vật tư khác = đơn vị của vật tư. */
  unit!: string;
  stockLengthMm!: number | null;
  /** Số còn chờ về = số đặt hiệu lực − đã nhận. */
  waitingQty!: number;
}

export class FloorStartCheckDto {
  /** PHOI_START kế hoạch của SKU (YYYY-MM-DD, ngày VN) hoặc null. */
  phoiStart!: string | null;
  /** PHOI_START − hôm nay (ngày VN); null khi không có PHOI_START. */
  daysEarly!: number | null;
  /** floorStage PENDING && có PHOI_START && daysEarly ≥ 4. */
  warn!: boolean;
  /** Chỉ sắt cây (R15); chốt, pat không có ở đây. Rỗng khi warn = false. */
  steel!: FloorStartCheckSteelDto[];
  heldForEarlier!: FloorStartCheckEarlierDto[];
  /** KHSX chưa bấm "Đã kiểm" phương án cắt sau khi đổi xưởng; false khi lệnh không PENDING. Chỉ cảnh báo, không chặn. */
  cuttingRecheckRequired!: boolean;
  /** Dòng mua của lệnh còn chờ về, gộp theo (vật tư, chiều dài), sắp theo tên; rỗng khi lệnh không PENDING. */
  pendingPurchase!: FloorStartCheckPendingPurchaseDto[];
}
