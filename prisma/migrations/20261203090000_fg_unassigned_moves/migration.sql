-- CreateTable
CREATE TABLE "fg_unassigned_moves" (
    "id" BIGSERIAL NOT NULL,
    "fromLocationId" BIGINT NOT NULL,
    "toLocationId" BIGINT NOT NULL,
    "mfgProductId" BIGINT NOT NULL,
    "qty" INTEGER NOT NULL,
    "movedById" TEXT NOT NULL,
    "movedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "idempotencyKey" TEXT,

    CONSTRAINT "fg_unassigned_moves_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "fg_unassigned_moves_idempotencyKey_key" ON "fg_unassigned_moves"("idempotencyKey");

-- CreateIndex
CREATE INDEX "fg_unassigned_moves_fromLocationId_idx" ON "fg_unassigned_moves"("fromLocationId");

-- CreateIndex
CREATE INDEX "fg_unassigned_moves_toLocationId_idx" ON "fg_unassigned_moves"("toLocationId");

-- AddForeignKey
ALTER TABLE "fg_unassigned_moves" ADD CONSTRAINT "fg_unassigned_moves_fromLocationId_fkey" FOREIGN KEY ("fromLocationId") REFERENCES "warehouse_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_unassigned_moves" ADD CONSTRAINT "fg_unassigned_moves_toLocationId_fkey" FOREIGN KEY ("toLocationId") REFERENCES "warehouse_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_unassigned_moves" ADD CONSTRAINT "fg_unassigned_moves_mfgProductId_fkey" FOREIGN KEY ("mfgProductId") REFERENCES "mfg_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fg_unassigned_moves" ADD CONSTRAINT "fg_unassigned_moves_movedById_fkey" FOREIGN KEY ("movedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Số bộ dương, ô đi khác ô đến.
ALTER TABLE "fg_unassigned_moves" ADD CONSTRAINT "fg_unassigned_moves_qty_chk" CHECK ("qty" > 0);
ALTER TABLE "fg_unassigned_moves" ADD CONSTRAINT "fg_unassigned_moves_loc_chk" CHECK ("fromLocationId" <> "toLocationId");
