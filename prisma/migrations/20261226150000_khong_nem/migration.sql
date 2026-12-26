-- SKU bán được cả bản có nệm lẫn bản không nệm (Nhân chốt 26/12/2026 cho I62, I63: giữ 1 SKU, Sales chọn khi lên đơn).
-- 1) Dòng bao bì chỉ dùng cho 1 trong 2 bản (thùng có nệm / thùng không nệm). NULL = luôn dùng, như trước.
ALTER TABLE "bom_accessory_items" ADD COLUMN "withCushion" BOOLEAN;

-- 2) Lựa chọn "Không nệm": 1 dòng vật tư phân loại Vải nệm, chỉ để tick và chọn, không khai số lượng / không mua / không xuất.
INSERT INTO "materials" ("code", "name", "unit", "materialGroupId", "detailKind", "isActive", "createdAt", "updatedAt")
SELECT 'KHONG-NEM', 'Không nệm', 'Cái', g."id", 'CUSHION', true, NOW(), NOW()
FROM "material_groups" g
WHERE g."systemKey" = 'OTHER'
ORDER BY g."id"
LIMIT 1
ON CONFLICT ("code") DO NOTHING;
