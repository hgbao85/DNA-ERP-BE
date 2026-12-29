-- Nhập bảng cắt từ tool ngoài (26/12/2026). Chỉ thêm cột có giá trị mặc định: chưa bật công tắc thì mọi luồng chạy như cũ.
CREATE TYPE "CutPlanSource" AS ENUM ('SOLVER', 'IMPORT');
CREATE TYPE "CutWasteMode" AS ENUM ('SMALL_ONLY', 'ALL');

ALTER TABLE "system_config"
  ADD COLUMN "cutPlanSource" "CutPlanSource" NOT NULL DEFAULT 'SOLVER',
  ADD COLUMN "cutWasteMode" "CutWasteMode" NOT NULL DEFAULT 'SMALL_ONLY',
  ADD COLUMN "cutWasteSmallMaxMm" INTEGER NOT NULL DEFAULT 60;

ALTER TABLE "cutting_proposals"
  ADD COLUMN "source" "CutPlanSource" NOT NULL DEFAULT 'SOLVER',
  ADD COLUMN "importInfo" JSONB;

ALTER TABLE "production_invoices"
  ADD COLUMN "cutReimportReason" TEXT,
  ADD COLUMN "cutReimportAt" TIMESTAMP(3);
