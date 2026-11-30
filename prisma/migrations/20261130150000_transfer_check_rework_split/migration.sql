-- Lượt 5 (30/11/2026, Nhân chốt vòng 3 câu 3a + vòng 4): KCS chuyền kiểm chấm "làm lại" phải ghi rõ bao nhiêu lỗi khung, lỗi đan,
-- lỗi cả hai (tổng = kcsReworkQty). Chưa có phiếu trả hàng lỗi - chỉ ghi số để theo dõi. Đợt cũ đã chấm để NULL.
ALTER TABLE "transfer_check_batches" ADD COLUMN "kcsReworkFrameQty" INTEGER;
ALTER TABLE "transfer_check_batches" ADD COLUMN "kcsReworkWeaveQty" INTEGER;
ALTER TABLE "transfer_check_batches" ADD COLUMN "kcsReworkBothQty" INTEGER;

-- Cả 3 cùng NULL (đợt cũ / chưa chấm) hoặc cùng có, không âm và cộng lại đúng số làm lại.
ALTER TABLE "transfer_check_batches" ADD CONSTRAINT "transfer_check_batches_rework_split_chk" CHECK (
  ("kcsReworkFrameQty" IS NULL AND "kcsReworkWeaveQty" IS NULL AND "kcsReworkBothQty" IS NULL)
  OR (
    "kcsReworkFrameQty" >= 0 AND "kcsReworkWeaveQty" >= 0 AND "kcsReworkBothQty" >= 0
    AND "kcsReworkQty" IS NOT NULL
    AND "kcsReworkFrameQty" + "kcsReworkWeaveQty" + "kcsReworkBothQty" = "kcsReworkQty"
  )
);
