-- Hàng gỗ/sofa (11/12/2026): cờ mảnh do tổ gỗ làm, 2 mốc lắp ráp, báo số bộ lắp ráp xong.
-- AlterEnum
ALTER TYPE "ProdItemStageType" ADD VALUE 'ASSEMBLY_START';
ALTER TYPE "ProdItemStageType" ADD VALUE 'ASSEMBLY_DONE';

-- AlterTable
ALTER TABLE "bom_piece" ADD COLUMN "needsGo" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "assembly_records" (
    "id" BIGSERIAL NOT NULL,
    "productionInvoiceItemId" BIGINT NOT NULL,
    "setsAssembled" INTEGER NOT NULL,
    "note" TEXT,
    "reportedById" TEXT NOT NULL,
    "assembledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelledAt" TIMESTAMP(3),
    "cancelledById" TEXT,
    "cancelReason" TEXT,

    CONSTRAINT "assembly_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "assembly_records_productionInvoiceItemId_idx" ON "assembly_records"("productionInvoiceItemId");

-- CreateIndex
CREATE INDEX "assembly_records_assembledAt_idx" ON "assembly_records"("assembledAt");

-- AddForeignKey
ALTER TABLE "assembly_records" ADD CONSTRAINT "assembly_records_productionInvoiceItemId_fkey" FOREIGN KEY ("productionInvoiceItemId") REFERENCES "production_invoice_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assembly_records" ADD CONSTRAINT "assembly_records_reportedById_fkey" FOREIGN KEY ("reportedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
