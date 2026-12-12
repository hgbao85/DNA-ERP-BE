-- Phiếu xuất phụ kiện theo lệnh (12/12/2026): ốc vít, bulon của hàng sắt + gỗ / vải / mút mảnh gỗ, xuất qua phiếu XK.
-- AlterEnum
ALTER TYPE "StockLedgerRefType" ADD VALUE 'ACCESSORY_ISSUE';

-- AlterEnum
ALTER TYPE "IssueSlipLineKind" ADD VALUE 'ACCESSORY';

-- AlterTable
ALTER TABLE "issue_slip_lines" ADD COLUMN     "accessoryIssueId" BIGINT;

-- CreateTable
CREATE TABLE "accessory_issues" (
    "id" BIGSERIAL NOT NULL,
    "productionOrderId" BIGINT NOT NULL,
    "materialId" BIGINT NOT NULL,
    "issuedQty" DECIMAL(14,4) NOT NULL,
    "idempotencyKey" TEXT,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "issuedById" TEXT NOT NULL,
    "note" TEXT,

    CONSTRAINT "accessory_issues_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "accessory_issues_idempotencyKey_key" ON "accessory_issues"("idempotencyKey");

-- CreateIndex
CREATE INDEX "accessory_issues_productionOrderId_materialId_idx" ON "accessory_issues"("productionOrderId", "materialId");

-- CreateIndex
CREATE UNIQUE INDEX "issue_slip_lines_accessoryIssueId_key" ON "issue_slip_lines"("accessoryIssueId");

-- AddForeignKey
ALTER TABLE "accessory_issues" ADD CONSTRAINT "accessory_issues_productionOrderId_fkey" FOREIGN KEY ("productionOrderId") REFERENCES "production_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accessory_issues" ADD CONSTRAINT "accessory_issues_materialId_fkey" FOREIGN KEY ("materialId") REFERENCES "materials"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accessory_issues" ADD CONSTRAINT "accessory_issues_issuedById_fkey" FOREIGN KEY ("issuedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
