-- Vật tư xuất dùng chung (bánh đá, màng PE, băng keo, sơn dặm): thủ kho xuất theo nhu cầu, không gắn lệnh (Nhân chốt 26/12/2026).
ALTER TABLE "materials" ADD COLUMN "sharedIssue" BOOLEAN NOT NULL DEFAULT false;
