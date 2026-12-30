-- Riders' payout accounts: entered in the rider app, checked by ops, then sent to Delivez Vault for rider payouts.
CREATE TABLE "rider_bank_accounts" (
    "id" TEXT NOT NULL,
    "riderId" TEXT NOT NULL,
    "accountHolderName" TEXT NOT NULL,
    "accountNumberEnc" TEXT NOT NULL,
    "accountNumberLast4" TEXT NOT NULL,
    "ifsc" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "reviewNote" TEXT,
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "rider_bank_accounts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "rider_bank_accounts_riderId_key" ON "rider_bank_accounts"("riderId");

CREATE INDEX "rider_bank_accounts_status_idx" ON "rider_bank_accounts"("status");

ALTER TABLE "rider_bank_accounts" ADD CONSTRAINT "rider_bank_accounts_riderId_fkey" FOREIGN KEY ("riderId") REFERENCES "riders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
