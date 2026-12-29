-- Bảng cắt lấy từ đâu theo TỪNG XƯỞNG (29/12/2026, quản lý chốt: trước mắt chỉ xưởng Phú An chạy tool). Khoá = workshops.code.
ALTER TABLE "system_config" ADD COLUMN "cutPlanSourceByWorkshop" JSONB NOT NULL DEFAULT '{}';

-- Nơi đang bật công tắc chung thì chuyển sang riêng Phú An.
UPDATE "system_config" SET "cutPlanSourceByWorkshop" = '{"PHU_AN":"IMPORT"}' WHERE "cutPlanSource" = 'IMPORT';

-- Bảng nhập không so ngưỡng hao hụt nữa (quản lý chốt: thống kê nhập sao thì hệ thống lấy vậy).
ALTER TABLE "system_config"
  DROP COLUMN "cutPlanSource",
  DROP COLUMN "cutWasteMode",
  DROP COLUMN "cutWasteSmallMaxMm";

DROP TYPE "CutWasteMode";

UPDATE "cutting_proposals" SET "hasOverThreshold" = false WHERE "source" = 'IMPORT' AND "hasOverThreshold";
UPDATE "cutting_proposal_lines" AS l
SET "overThreshold" = NULL, "maxWastePctThreshold" = NULL
FROM "cutting_proposals" AS p
WHERE p."id" = l."cuttingProposalId" AND p."source" = 'IMPORT';
