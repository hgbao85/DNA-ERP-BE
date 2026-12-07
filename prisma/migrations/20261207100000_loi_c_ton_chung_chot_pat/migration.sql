-- Lỗi C phần 1 (07/12/2026): chốt, pat theo tồn chung.
-- M1: công thức quy đổi bật tồn chung (NULL = theo lệnh như cũ).
ALTER TABLE "material_yield_recipes" ADD COLUMN "sharedPoolSince" TIMESTAMP(3);

-- M2: đợt báo / đợt gửi KCS của công thức tồn chung không gắn lệnh, gắn kho tồn chung của xưởng. Đúng 1 trong 2.
ALTER TABLE "material_yield_step_batches" ALTER COLUMN "productionInvoiceId" DROP NOT NULL;
ALTER TABLE "material_yield_step_batches" ADD COLUMN "warehouseId" BIGINT;
ALTER TABLE "material_yield_step_batches" ADD CONSTRAINT "material_yield_step_batches_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "material_yield_step_batches" ADD CONSTRAINT "material_yield_step_batches_pi_xor_warehouse" CHECK (("productionInvoiceId" IS NULL) <> ("warehouseId" IS NULL));
CREATE INDEX "material_yield_step_batches_warehouseId_recipeId_step_idx" ON "material_yield_step_batches"("warehouseId", "recipeId", "step");

ALTER TABLE "material_yield_step_bundles" ALTER COLUMN "productionInvoiceId" DROP NOT NULL;
ALTER TABLE "material_yield_step_bundles" ADD COLUMN "warehouseId" BIGINT;
ALTER TABLE "material_yield_step_bundles" ADD CONSTRAINT "material_yield_step_bundles_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "material_yield_step_bundles" ADD CONSTRAINT "material_yield_step_bundles_pi_xor_warehouse" CHECK (("productionInvoiceId" IS NULL) <> ("warehouseId" IS NULL));
CREATE INDEX "material_yield_step_bundles_warehouseId_recipeId_step_idx" ON "material_yield_step_bundles"("warehouseId", "recipeId", "step");

-- M4: dòng mua gộp cho tồn chung.
ALTER TABLE "purchase_proposal_items" ADD COLUMN "sharedPool" BOOLEAN NOT NULL DEFAULT false;
