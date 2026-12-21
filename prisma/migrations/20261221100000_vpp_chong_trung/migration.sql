-- Văn phòng phẩm nhập/xuất chống gửi trùng (21/12/2026, rà soát 18/12 mục T2): mạng chập chờn tự gửi lại hoặc bấm 2 lần thì
-- nhập kho bị cộng 2 lần. Thêm khoá Idempotency-Key trên bút toán (nullable - bút toán cũ để NULL). Chỉ thêm cột + index, chạy lại được.
ALTER TABLE "office_supply_ledger_entries" ADD COLUMN IF NOT EXISTS "idempotencyKey" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "office_supply_ledger_entries_idempotencyKey_key" ON "office_supply_ledger_entries"("idempotencyKey");
