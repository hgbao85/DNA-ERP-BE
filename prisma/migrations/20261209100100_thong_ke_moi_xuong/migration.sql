-- Bỏ quét QR của công nhân (09/12/2026): mọi xưởng chuyển sang thống kê nhập thay công nhân ngay.
-- Xưởng mới cũng bật sẵn. Chạy lại vô hại.
ALTER TABLE "workshops" ALTER COLUMN "statsEntryEnabled" SET DEFAULT true;
UPDATE "workshops" SET "statsEntryEnabled" = true, "statsEntryChangedAt" = COALESCE("statsEntryChangedAt", NOW()) WHERE "statsEntryEnabled" = false;
