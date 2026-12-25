-- Rà màn 23/12/2026: đoạn dư theo phương án cắt (loadPlanSurplus) lọc nhật ký giữ đoạn theo nguồn (refType + refId); chưa có chỉ mục nên quét cả bảng.
-- CreateIndex
CREATE INDEX IF NOT EXISTS "segment_reservation_logs_refType_refId_idx" ON "segment_reservation_logs"("refType", "refId");
