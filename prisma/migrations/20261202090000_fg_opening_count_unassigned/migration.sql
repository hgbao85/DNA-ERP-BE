-- Lượt 6c (02/12/2026, Nhân 30/11 C17a + 02/12 câu 1-5): đếm đầu kỳ kho Thành phẩm theo ô, hàng "chưa rõ PO", Sales gán / sửa gán,
-- "đóng gói đầu kỳ" (packaging_records.isOpening), Sales phụ trách khách (sales_customers.salesOwnerId). Chỉ thêm bảng / cột / giá trị enum.
ALTER TYPE "LocationMovementKind" ADD VALUE 'OPENING';
ALTER TYPE "LocationMovementKind" ADD VALUE 'ASSIGN';
ALTER TYPE "LocationMovementKind" ADD VALUE 'UNASSIGN';

-- AlterTable
ALTER TABLE "packaging_records" ADD COLUMN     "isOpening" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "sales_customers" ADD COLUMN     "salesOwnerId" TEXT;

-- CreateTable
CREATE TABLE "fg_opening_counts" (
    "id" BIGSERIAL NOT NULL,
    "warehouseId" BIGINT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),
    "closedById" TEXT,

    CONSTRAINT "fg_opening_counts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fg_opening_lines" (
    "id" BIGSERIAL NOT NULL,
    "warehouseId" BIGINT NOT NULL,
    "locationId" BIGINT NOT NULL,
    "mfgProductId" BIGINT NOT NULL,
    "qty" INTEGER NOT NULL,
    "productionInvoiceItemId" BIGINT,
    "salesOrderItemId" BIGINT,
    "packagingRecordId" BIGINT,
    "countedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "idempotencyKey" TEXT,

    CONSTRAINT "fg_opening_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fg_unassigned_stocks" (
    "id" BIGSERIAL NOT NULL,
    "locationId" BIGINT NOT NULL,
    "mfgProductId" BIGINT NOT NULL,
    "qty" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fg_unassigned_stocks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fg_unassigned_assignments" (
    "id" BIGSERIAL NOT NULL,
    "locationId" BIGINT NOT NULL,
    "mfgProductId" BIGINT NOT NULL,
    "productionInvoiceItemId" BIGINT NOT NULL,
    "salesOrderItemId" BIGINT NOT NULL,
    "qty" INTEGER NOT NULL,
    "packagingRecordId" BIGINT,
    "assignedById" TEXT NOT NULL,
    "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revertedAt" TIMESTAMP(3),
    "revertedById" TEXT,
    "idempotencyKey" TEXT,

    CONSTRAINT "fg_unassigned_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "fg_opening_counts_warehouseId_key" ON "fg_opening_counts"("warehouseId");

-- CreateIndex
CREATE UNIQUE INDEX "fg_opening_lines_packagingRecordId_key" ON "fg_opening_lines"("packagingRecordId");

-- CreateIndex
CREATE UNIQUE INDEX "fg_opening_lines_idempotencyKey_key" ON "fg_opening_lines"("idempotencyKey");

-- CreateIndex
CREATE INDEX "fg_opening_lines_warehouseId_idx" ON "fg_opening_lines"("warehouseId");

-- CreateIndex
CREATE UNIQUE INDEX "fg_unassigned_stocks_locationId_mfgProductId_key" ON "fg_unassigned_stocks"("locationId", "mfgProductId");

-- CreateIndex
CREATE UNIQUE INDEX "fg_unassigned_assignments_packagingRecordId_key" ON "fg_unassigned_assignments"("packagingRecordId");

-- CreateIndex
CREATE UNIQUE INDEX "fg_unassigned_assignments_idempotencyKey_key" ON "fg_unassigned_assignments"("idempotencyKey");

-- CreateIndex
CREATE INDEX "fg_unassigned_assignments_salesOrderItemId_idx" ON "fg_unassigned_assignments"("salesOrderItemId");

-- CreateIndex
CREATE INDEX "fg_unassigned_assignments_productionInvoiceItemId_idx" ON "fg_unassigned_assignments"("productionInvoiceItemId");

-- AddForeignKey
ALTER TABLE "sales_customers" ADD CONSTRAINT "sales_customers_salesOwnerId_fkey" FOREIGN KEY ("salesOwnerId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_opening_counts" ADD CONSTRAINT "fg_opening_counts_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_opening_counts" ADD CONSTRAINT "fg_opening_counts_closedById_fkey" FOREIGN KEY ("closedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_opening_lines" ADD CONSTRAINT "fg_opening_lines_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_opening_lines" ADD CONSTRAINT "fg_opening_lines_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "warehouse_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_opening_lines" ADD CONSTRAINT "fg_opening_lines_mfgProductId_fkey" FOREIGN KEY ("mfgProductId") REFERENCES "mfg_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_opening_lines" ADD CONSTRAINT "fg_opening_lines_productionInvoiceItemId_fkey" FOREIGN KEY ("productionInvoiceItemId") REFERENCES "production_invoice_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_opening_lines" ADD CONSTRAINT "fg_opening_lines_salesOrderItemId_fkey" FOREIGN KEY ("salesOrderItemId") REFERENCES "sales_order_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_opening_lines" ADD CONSTRAINT "fg_opening_lines_packagingRecordId_fkey" FOREIGN KEY ("packagingRecordId") REFERENCES "packaging_records"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_opening_lines" ADD CONSTRAINT "fg_opening_lines_countedById_fkey" FOREIGN KEY ("countedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_unassigned_stocks" ADD CONSTRAINT "fg_unassigned_stocks_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "warehouse_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_unassigned_stocks" ADD CONSTRAINT "fg_unassigned_stocks_mfgProductId_fkey" FOREIGN KEY ("mfgProductId") REFERENCES "mfg_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_unassigned_assignments" ADD CONSTRAINT "fg_unassigned_assignments_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "warehouse_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_unassigned_assignments" ADD CONSTRAINT "fg_unassigned_assignments_mfgProductId_fkey" FOREIGN KEY ("mfgProductId") REFERENCES "mfg_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_unassigned_assignments" ADD CONSTRAINT "fg_unassigned_assignments_productionInvoiceItemId_fkey" FOREIGN KEY ("productionInvoiceItemId") REFERENCES "production_invoice_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_unassigned_assignments" ADD CONSTRAINT "fg_unassigned_assignments_salesOrderItemId_fkey" FOREIGN KEY ("salesOrderItemId") REFERENCES "sales_order_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_unassigned_assignments" ADD CONSTRAINT "fg_unassigned_assignments_packagingRecordId_fkey" FOREIGN KEY ("packagingRecordId") REFERENCES "packaging_records"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_unassigned_assignments" ADD CONSTRAINT "fg_unassigned_assignments_assignedById_fkey" FOREIGN KEY ("assignedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_unassigned_assignments" ADD CONSTRAINT "fg_unassigned_assignments_revertedById_fkey" FOREIGN KEY ("revertedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Số bộ phải dương (tồn "chưa rõ PO" về 0 thì xoá dòng).
ALTER TABLE "fg_opening_lines" ADD CONSTRAINT "fg_opening_lines_qty_chk" CHECK ("qty" > 0);
ALTER TABLE "fg_unassigned_stocks" ADD CONSTRAINT "fg_unassigned_stocks_qty_chk" CHECK ("qty" >= 0);
ALTER TABLE "fg_unassigned_assignments" ADD CONSTRAINT "fg_unassigned_assignments_qty_chk" CHECK ("qty" > 0);
