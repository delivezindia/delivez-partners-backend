-- Delivez Vault: shop payouts read from finance. The Vault payout id makes each one stored once.
ALTER TABLE "settlements" ADD COLUMN "vaultPayoutId" INTEGER;

CREATE UNIQUE INDEX "settlements_vaultPayoutId_key" ON "settlements"("vaultPayoutId");
