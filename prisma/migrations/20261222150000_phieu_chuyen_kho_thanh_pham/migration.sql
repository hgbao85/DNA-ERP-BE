-- Phiếu chuyển hàng đã đóng gói giữa 2 kho thành phẩm (22/12/2026): số phiếu, số gửi, lý do / người đóng phiếu, trạng thái đã huỷ.
-- Chỉ thêm cột (nullable) và 2 giá trị enum, không đổi dữ liệu, chạy lại được.
ALTER TYPE "CancelledGoodsReceiveStatus" ADD VALUE IF NOT EXISTS 'CANCELLED';
-- Lịch sử ô: hàng của SKU đã huỷ chuyển sang lệnh khác / kho khác.
ALTER TYPE "LocationMovementKind" ADD VALUE IF NOT EXISTS 'TRANSFER';
ALTER TABLE "cancelled_goods_transfers" ADD COLUMN IF NOT EXISTS "slipCode" TEXT;
ALTER TABLE "cancelled_goods_transfers" ADD COLUMN IF NOT EXISTS "sentQty" INTEGER;
ALTER TABLE "cancelled_goods_transfers" ADD COLUMN IF NOT EXISTS "closeReason" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "cancelled_goods_transfers_slipCode_key" ON "cancelled_goods_transfers"("slipCode");
-- Lịch sử ô: TRANSFER có đúng 1 đầu (ra khỏi ô của SKU đã huỷ, hoặc vào ô của lệnh nhận khi cùng kho). Các loại khác giữ nguyên luật.
ALTER TABLE "location_stock_movements" DROP CONSTRAINT IF EXISTS "location_stock_movements_kind_chk";
ALTER TABLE "location_stock_movements" ADD CONSTRAINT "location_stock_movements_kind_chk" CHECK (
  ("kind"::text = 'PUTAWAY' AND "toLocationId" IS NOT NULL AND "fromLocationId" IS NULL)
  OR ("kind"::text = 'PUTAWAY_CANCEL' AND "fromLocationId" IS NOT NULL AND "toLocationId" IS NULL)
  OR ("kind"::text = 'MOVE' AND "fromLocationId" IS NOT NULL AND "toLocationId" IS NOT NULL AND "fromLocationId" <> "toLocationId")
  OR ("kind"::text = 'PICK' AND "fromLocationId" IS NOT NULL AND "toLocationId" IS NULL AND "containerId" IS NOT NULL AND "bookingId" IS NOT NULL)
  OR ("kind"::text = 'UNPICK' AND "toLocationId" IS NOT NULL AND "fromLocationId" IS NULL AND "containerId" IS NOT NULL AND "bookingId" IS NOT NULL)
  OR ("kind"::text IN ('OPENING', 'ASSIGN') AND "toLocationId" IS NOT NULL AND "fromLocationId" IS NULL)
  OR ("kind"::text = 'UNASSIGN' AND "fromLocationId" IS NOT NULL AND "toLocationId" IS NULL)
  OR ("kind"::text = 'TRANSFER' AND ("fromLocationId" IS NULL) <> ("toLocationId" IS NULL))
);
