-- Xưởng Phú Tài (14/12/2026, anh Nhân trả lời 10 câu file cau-hoi-nhan-phu-tai-2026-12-14.docx): xưởng GIA CÔNG NGOÀI cắt + hàn,
-- giao khung về Kho Sơn Phú An. 2 kho riêng (Phôi + Hàn) như Phước An; sắt mua về kho Phôi Phú An rồi chuyển sang bằng phiếu chuyển
-- kho của lệnh; que hàn xuất thẳng từ kho Hàn Phú An. Không tạo tài khoản - Admin tạo 1 tài khoản gắn xưởng Phú Tài.

-- AlterEnum: mốc "Phú Tài giao khung"
ALTER TYPE "ProdItemStageType" ADD VALUE IF NOT EXISTS 'OUTSOURCE_FRAME';

-- AlterTable
ALTER TABLE "workshops" ADD COLUMN IF NOT EXISTS "isOutsourced" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "workshops" ADD COLUMN IF NOT EXISTS "supplyWorkshopId" BIGINT;
DO $$ BEGIN
  ALTER TABLE "workshops" ADD CONSTRAINT "workshops_supplyWorkshopId_fkey" FOREIGN KEY ("supplyWorkshopId") REFERENCES "workshops"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Xưởng Phú Tài: sơn ở Phú An, vật tư Phú An cấp, tính năng lực theo ngày/cont (số ngày chờ anh Nhân). Chạy lại không tạo trùng.
INSERT INTO "workshops" ("code", "name", "capacityMode", "paintWorkshopId", "supplyWorkshopId", "isOutsourced", "sortOrder", "isActive", "statsEntryEnabled", "createdAt", "updatedAt")
SELECT 'PHU_TAI', 'Xưởng Phú Tài', 'DAYS_PER_CONT'::"WorkshopCapacityMode", pa."id", pa."id", true, 3, true, true, now(), now()
FROM "workshops" pa
WHERE pa."code" = 'PHU_AN'
ON CONFLICT ("code") DO NOTHING;

-- 2 kho của Phú Tài (giữ tiền tố 'phoi-son-han' như kho Phước An để mọi chỗ lọc theo họ kho vẫn chạy).
INSERT INTO "warehouses" ("code", "name", "isVirtual", "isActive", "kind", "workshopId")
SELECT v.code, v.name, false, true, v.kind::"WarehouseKind", w."id"
FROM (VALUES
  ('phoi-son-han-phoi-pt', 'Kho Phôi Phú Tài', 'PHOI'),
  ('phoi-son-han-han-pt', 'Kho Hàn Phú Tài', 'HAN')
) AS v(code, name, kind)
CROSS JOIN "workshops" w
WHERE w."code" = 'PHU_TAI'
ON CONFLICT ("code") DO NOTHING;
