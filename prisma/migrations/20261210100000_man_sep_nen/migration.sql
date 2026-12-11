-- Gói màn Sếp (10/12/2026) nền: lịch sử Giám đốc từ chối (việc 7) + hàng chờ tin sáng Giám đốc (việc 4).
-- CreateTable
CREATE TABLE "boss_rejections" (
    "id" BIGSERIAL NOT NULL,
    "kind" TEXT NOT NULL,
    "planFormId" BIGINT,
    "mfgProductId" BIGINT,
    "productionInvoiceItemIds" BIGINT[] DEFAULT ARRAY[]::BIGINT[],
    "lenhDisplayCode" TEXT,
    "skusSnapshot" JSONB NOT NULL,
    "reason" TEXT,
    "rejectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "rejectedById" TEXT NOT NULL,

    CONSTRAINT "boss_rejections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "boss_digest_items" (
    "id" BIGSERIAL NOT NULL,
    "type" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "entityType" TEXT,
    "entityId" TEXT,
    "title" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "data" JSONB,
    "actorId" TEXT,
    "firstAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "count" INTEGER NOT NULL DEFAULT 1,
    "digestKey" TEXT,
    "digestedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "boss_digest_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "boss_digest_runs" (
    "dayKey" TEXT NOT NULL,
    "ranAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent" BOOLEAN NOT NULL DEFAULT false,
    "itemCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "boss_digest_runs_pkey" PRIMARY KEY ("dayKey")
);

-- CreateIndex
CREATE INDEX "boss_rejections_kind_rejectedAt_idx" ON "boss_rejections"("kind", "rejectedAt" DESC);

-- CreateIndex
CREATE INDEX "boss_digest_items_digestKey_idx" ON "boss_digest_items"("digestKey");

-- CreateIndex
CREATE INDEX "boss_digest_items_digestKey_createdAt_idx" ON "boss_digest_items"("digestKey", "createdAt");

-- AddForeignKey
ALTER TABLE "boss_rejections" ADD CONSTRAINT "boss_rejections_rejectedById_fkey" FOREIGN KEY ("rejectedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Mỗi (type, dedupeKey) chỉ có 1 mục CHƯA gom; mục đã gom (digestKey có giá trị) thì được trùng. Prisma không khai báo được index một phần.
CREATE UNIQUE INDEX "boss_digest_items_type_dedupeKey_pending_key" ON "boss_digest_items"("type", "dedupeKey") WHERE "digestKey" IS NULL;
