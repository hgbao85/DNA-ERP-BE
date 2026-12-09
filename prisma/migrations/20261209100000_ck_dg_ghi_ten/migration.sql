-- CK / ĐG ghi tên công nhân (09/12/2026): công tắc theo kho thành phẩm + người làm của lần chuyền kiểm / đóng gói.
-- Dữ liệu cũ để NULL (trước nay thủ kho nhập, không biết người làm).
-- AlterTable
ALTER TABLE "warehouses" ADD COLUMN     "statsEntryChangedAt" TIMESTAMP(3),
ADD COLUMN     "statsEntryChangedById" TEXT,
ADD COLUMN     "statsEntryEnabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "transfer_check_results" ADD COLUMN     "workerId" TEXT;

-- AlterTable
ALTER TABLE "packaging_records" ADD COLUMN     "workerId" TEXT;

-- CreateIndex
CREATE INDEX "transfer_check_results_workerId_checkedAt_idx" ON "transfer_check_results"("workerId", "checkedAt");

-- CreateIndex
CREATE INDEX "packaging_records_workerId_packedAt_idx" ON "packaging_records"("workerId", "packedAt");

-- AddForeignKey
ALTER TABLE "warehouses" ADD CONSTRAINT "warehouses_statsEntryChangedById_fkey" FOREIGN KEY ("statsEntryChangedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transfer_check_results" ADD CONSTRAINT "transfer_check_results_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "packaging_records" ADD CONSTRAINT "packaging_records_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
