-- Tổ gỗ (12/12/2026, anh Nhân trả lời 11-12/12): mảnh gỗ (bom_piece.needsGo) do tổ gỗ ở xưởng Phú An làm. Thủ kho Gỗ báo số làm
-- xong (lô production_batches stage GO, gửi KCS ngay), KCS chấm đạt thì ghi mảnh vào kho Gỗ Phú An, thủ kho Gỗ lập phiếu chuyển
-- mảnh sang kho Thành phẩm như mảnh sắt. Không tạo tài khoản - Admin gán thủ kho (warehouseScope = 'go-pa').

-- AlterEnum
ALTER TYPE "MfgStage" ADD VALUE IF NOT EXISTS 'GO';

-- AlterEnum
ALTER TYPE "WarehouseKind" ADD VALUE IF NOT EXISTS 'GO';

-- Kho Gỗ Phú An (mã 'go-pa', họ kho 'go'). Chạy lại không tạo trùng.
INSERT INTO "warehouses" ("code", "name", "isVirtual", "isActive", "kind", "workshopId")
SELECT 'go-pa', 'Kho Gỗ Phú An', false, true, 'GO'::"WarehouseKind", w."id"
FROM "workshops" w
WHERE w."code" = 'PHU_AN'
ON CONFLICT ("code") DO NOTHING;

-- Lý do lỗi mặc định cho KCS chấm mảnh gỗ (KCS vẫn tự thêm được lý do mới ở hộp chấm). Chạy lại không thêm trùng.
INSERT INTO "defect_reasons" ("label", "stageType")
SELECT v.label, 'GO'::"MfgStage"
FROM (VALUES
  ('Nứt / tách gỗ'),
  ('Cong vênh'),
  ('Sai kích thước'),
  ('Bề mặt xấu (xước, sần, chưa chà nhám)'),
  ('Mối ghép hở / lỏng'),
  ('Lỗi khác')
) AS v(label)
WHERE NOT EXISTS (
  SELECT 1 FROM "defect_reasons" d WHERE d."label" = v.label AND d."stageType" = 'GO'::"MfgStage"
);
