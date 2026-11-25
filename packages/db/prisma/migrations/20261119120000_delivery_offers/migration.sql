-- CreateEnum
CREATE TYPE "DeliveryOfferStatus" AS ENUM ('OFFERED', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED');

-- CreateTable
CREATE TABLE "delivery_offers" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "riderId" TEXT NOT NULL,
    "status" "DeliveryOfferStatus" NOT NULL DEFAULT 'OFFERED',
    "round" INTEGER NOT NULL,
    "distanceKm" DOUBLE PRECISION,
    "etaToPickupMin" INTEGER,
    "score" DOUBLE PRECISION,
    "offeredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "respondedAt" TIMESTAMP(3),
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "delivery_offers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "delivery_offers_taskId_status_idx" ON "delivery_offers"("taskId", "status");

-- CreateIndex
CREATE INDEX "delivery_offers_riderId_status_idx" ON "delivery_offers"("riderId", "status");

-- CreateIndex
CREATE INDEX "delivery_offers_status_expiresAt_idx" ON "delivery_offers"("status", "expiresAt");

-- AddForeignKey
ALTER TABLE "delivery_offers" ADD CONSTRAINT "delivery_offers_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "delivery_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_offers" ADD CONSTRAINT "delivery_offers_riderId_fkey" FOREIGN KEY ("riderId") REFERENCES "riders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Auto-dispatch safety: at most one live offer per task and per rider (two servers can't double-offer).
CREATE UNIQUE INDEX "delivery_offers_one_live_per_task" ON "delivery_offers"("taskId") WHERE "status" = 'OFFERED';
CREATE UNIQUE INDEX "delivery_offers_one_live_per_rider" ON "delivery_offers"("riderId") WHERE "status" = 'OFFERED';
