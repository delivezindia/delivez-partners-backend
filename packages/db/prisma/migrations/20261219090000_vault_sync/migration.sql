-- Delivez Vault: money events sent to finance, one row per fact, so each is sent once.
CREATE TABLE "vault_sync" (
    "key" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'RETRY',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "vaultStatus" TEXT,
    "lastError" TEXT,
    "payload" JSONB NOT NULL,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vault_sync_pkey" PRIMARY KEY ("key")
);

CREATE INDEX "vault_sync_status_nextAt_idx" ON "vault_sync"("status", "nextAt");
