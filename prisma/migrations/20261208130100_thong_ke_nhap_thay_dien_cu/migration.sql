-- Gói 2 (08/12/2026): thống kê nhập sản lượng thay công nhân - bản 2/2: điền "người làm" cho dữ liệu cũ (chạy lại được).
-- Trước gói 2 mọi lần báo do chính người làm tự báo: người làm = người báo. Dòng huỷ (QLSX huỷ trước 23/11) lấy người làm của LẦN GỐC
-- (không phải người huỷ) để cộng theo người ra đúng. Không đổi số, không đổi trạng thái.

UPDATE "floor_reports"
SET "workerId" = "reportedById"
WHERE "workerId" IS NULL AND "reversalOfId" IS NULL;

UPDATE "floor_reports" r
SET "workerId" = o."workerId"
FROM "floor_reports" o
WHERE r."reversalOfId" = o."id" AND r."workerId" IS NULL;

UPDATE "piece_step_batches"
SET "workerId" = "reportedById"
WHERE "workerId" IS NULL;

UPDATE "material_yield_step_batches"
SET "workerId" = "reportedById"
WHERE "workerId" IS NULL;

UPDATE "pallet_loads"
SET "paintedWorkerId" = "paintedById"
WHERE "paintedWorkerId" IS NULL AND "paintedById" IS NOT NULL;
