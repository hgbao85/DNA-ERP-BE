-- CreateEnum
CREATE TYPE "TransferCheckDefectHandling" AS ENUM ('FIX_IN_PLACE', 'REWORK');

-- CreateTable
CREATE TABLE "transfer_check_kcs_defects" (
    "id" BIGSERIAL NOT NULL,
    "productionInvoiceItemId" BIGINT NOT NULL,
    "pieceId" BIGINT NOT NULL,
    "qty" INTEGER NOT NULL,
    "frameQty" INTEGER NOT NULL DEFAULT 0,
    "weaveQty" INTEGER NOT NULL DEFAULT 0,
    "bothQty" INTEGER NOT NULL DEFAULT 0,
    "handling" "TransferCheckDefectHandling" NOT NULL,
    "defectReasonId" BIGINT NOT NULL,
    "photoUrls" TEXT[],
    "note" TEXT,
    "recordedById" TEXT NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelledAt" TIMESTAMP(3),
    "cancelledById" TEXT,
    "cancelReason" TEXT,

    CONSTRAINT "transfer_check_kcs_defects_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "transfer_check_kcs_defects_productionInvoiceItemId_pieceId_idx" ON "transfer_check_kcs_defects"("productionInvoiceItemId", "pieceId");

-- CreateIndex
CREATE INDEX "transfer_check_kcs_defects_recordedAt_idx" ON "transfer_check_kcs_defects"("recordedAt");

-- AddForeignKey
ALTER TABLE "transfer_check_kcs_defects" ADD CONSTRAINT "transfer_check_kcs_defects_productionInvoiceItemId_fkey" FOREIGN KEY ("productionInvoiceItemId") REFERENCES "production_invoice_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transfer_check_kcs_defects" ADD CONSTRAINT "transfer_check_kcs_defects_pieceId_fkey" FOREIGN KEY ("pieceId") REFERENCES "piece"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transfer_check_kcs_defects" ADD CONSTRAINT "transfer_check_kcs_defects_defectReasonId_fkey" FOREIGN KEY ("defectReasonId") REFERENCES "defect_reasons"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transfer_check_kcs_defects" ADD CONSTRAINT "transfer_check_kcs_defects_recordedById_fkey" FOREIGN KEY ("recordedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transfer_check_kcs_defects" ADD CONSTRAINT "transfer_check_kcs_defects_cancelledById_fkey" FOREIGN KEY ("cancelledById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
