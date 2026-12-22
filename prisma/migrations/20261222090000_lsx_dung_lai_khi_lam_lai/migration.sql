-- Số LSX dùng lại khi làm lại SKU đã huỷ (quản lý chốt 21/12/2026, câu 1): dòng đã huỷ giữ số để tra lịch sử, dòng làm lại mang cùng số.
-- Đổi unique toàn bảng thành unique chỉ trên dòng CHƯA huỷ. Không đổi dữ liệu, chạy lại được.
DROP INDEX IF EXISTS "production_invoice_items_lsxCode_key";
CREATE UNIQUE INDEX IF NOT EXISTS "production_invoice_items_lsxCode_live_key" ON "production_invoice_items"("lsxCode") WHERE "cancelledAt" IS NULL;
-- Tra số LSX (kiểm trùng, khớp file Kế hoạch SX) vẫn cần index thường trên cả dòng đã huỷ.
CREATE INDEX IF NOT EXISTS "production_invoice_items_lsxCode_idx" ON "production_invoice_items"("lsxCode");
