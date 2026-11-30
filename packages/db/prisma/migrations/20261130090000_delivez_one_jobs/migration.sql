-- Delivez One bookings handed to the rider fleet, and the status updates sent back.
CREATE TYPE "OneService" AS ENUM ('COURIER', 'FORGOT_SOMETHING', 'RETURN_PICKUP');

CREATE TABLE "one_jobs" (
    "id" TEXT NOT NULL,
    "service" "OneService" NOT NULL,
    "bookingId" TEXT NOT NULL,
    "bookingNumber" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "customerName" TEXT,
    "pickupName" TEXT NOT NULL,
    "pickupPhone" TEXT NOT NULL,
    "dropName" TEXT NOT NULL,
    "dropPhone" TEXT NOT NULL,
    "pickupCode" TEXT NOT NULL,
    "deliveryCode" TEXT NOT NULL,
    "details" JSONB NOT NULL,
    "instructions" TEXT,
    "pickedUpAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "one_jobs_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "one_jobs_taskId_key" ON "one_jobs"("taskId");
CREATE UNIQUE INDEX "one_jobs_service_bookingId_key" ON "one_jobs"("service", "bookingId");
ALTER TABLE "one_jobs" ADD CONSTRAINT "one_jobs_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "delivery_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "one_callbacks" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "one_callbacks_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "one_callbacks_status_nextAt_idx" ON "one_callbacks"("status", "nextAt");
ALTER TABLE "one_callbacks" ADD CONSTRAINT "one_callbacks_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "one_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
