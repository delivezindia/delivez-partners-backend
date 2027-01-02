-- CreateTable
CREATE TABLE "app_errors" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "stack" TEXT,
    "where" TEXT,
    "release" TEXT,
    "count" INTEGER NOT NULL DEFAULT 1,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastCorrelationId" TEXT,
    "userAgent" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "resolvedBy" TEXT,

    CONSTRAINT "app_errors_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "app_errors_fingerprint_key" ON "app_errors"("fingerprint");

-- CreateIndex
CREATE INDEX "app_errors_resolvedAt_lastSeenAt_idx" ON "app_errors"("resolvedAt", "lastSeenAt");
