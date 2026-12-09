-- Gói 2 (08/12/2026): thống kê nhập sản lượng thay công nhân - bản 1/2: cột + cờ (sinh bằng prisma migrate diff).
-- statsStages: tổ được nhập thay của tài khoản; workshops.statsEntry*: công tắc theo xưởng; workerId: người làm (reportedById giữ = người nhập);
-- isTeam: đợt / lô cả tổ do thống kê nhập thay. Không đổi số, không đổi trạng thái.
-- AlterTable
ALTER TABLE "users" ADD COLUMN     "statsStages" "MfgStage"[] DEFAULT ARRAY[]::"MfgStage"[];

-- AlterTable
ALTER TABLE "workshops" ADD COLUMN     "statsEntryChangedAt" TIMESTAMP(3),
ADD COLUMN     "statsEntryChangedById" TEXT,
ADD COLUMN     "statsEntryEnabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "cut_bundles" ADD COLUMN     "isTeam" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "step_batches" ADD COLUMN     "isTeam" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "step_bundles" ADD COLUMN     "isTeam" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "floor_reports" ADD COLUMN     "workerId" TEXT;

-- AlterTable
ALTER TABLE "production_batches" ADD COLUMN     "isTeam" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "piece_step_batches" ADD COLUMN     "workerId" TEXT;

-- AlterTable
ALTER TABLE "material_yield_step_batches" ADD COLUMN     "workerId" TEXT;

-- AlterTable
ALTER TABLE "pallet_loads" ADD COLUMN     "paintedWorkerId" TEXT;

-- CreateIndex
CREATE INDEX "floor_reports_workerId_createdAt_idx" ON "floor_reports"("workerId", "createdAt");

-- AddForeignKey
ALTER TABLE "workshops" ADD CONSTRAINT "workshops_statsEntryChangedById_fkey" FOREIGN KEY ("statsEntryChangedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "floor_reports" ADD CONSTRAINT "floor_reports_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "piece_step_batches" ADD CONSTRAINT "piece_step_batches_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "material_yield_step_batches" ADD CONSTRAINT "material_yield_step_batches_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
