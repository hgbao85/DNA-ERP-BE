-- Lượt 6c (02/12/2026): 3 loại dịch chuyển mới vào ràng buộc ô đi / ô đến của lịch sử vị trí kho.
--  OPENING (đếm đầu kỳ) / ASSIGN (Sales gán hàng "chưa rõ PO"): hàng vào ô -> chỉ có ô đến.
--  UNASSIGN (sửa gán nhầm): hàng rời tồn có lệnh của ô về "chưa rõ PO" -> chỉ có ô đi.
ALTER TABLE "location_stock_movements" DROP CONSTRAINT "location_stock_movements_kind_chk";
ALTER TABLE "location_stock_movements" ADD CONSTRAINT "location_stock_movements_kind_chk" CHECK (
  ("kind"::text = 'PUTAWAY' AND "toLocationId" IS NOT NULL AND "fromLocationId" IS NULL)
  OR ("kind"::text = 'PUTAWAY_CANCEL' AND "fromLocationId" IS NOT NULL AND "toLocationId" IS NULL)
  OR ("kind"::text = 'MOVE' AND "fromLocationId" IS NOT NULL AND "toLocationId" IS NOT NULL AND "fromLocationId" <> "toLocationId")
  OR ("kind"::text = 'PICK' AND "fromLocationId" IS NOT NULL AND "toLocationId" IS NULL AND "containerId" IS NOT NULL AND "bookingId" IS NOT NULL)
  OR ("kind"::text = 'UNPICK' AND "toLocationId" IS NOT NULL AND "fromLocationId" IS NULL AND "containerId" IS NOT NULL AND "bookingId" IS NOT NULL)
  OR ("kind"::text IN ('OPENING', 'ASSIGN') AND "toLocationId" IS NOT NULL AND "fromLocationId" IS NULL)
  OR ("kind"::text = 'UNASSIGN' AND "fromLocationId" IS NOT NULL AND "toLocationId" IS NULL)
);
