-- A shop can be paid more than once for the same period (two Vault settlement runs on one day, or money that
-- arrived late); each Vault payout is its own row (vaultPayoutId is unique). The old unique key dropped the second.
DROP INDEX "settlements_storeId_periodStart_periodEnd_key";

CREATE INDEX "settlements_storeId_periodEnd_idx" ON "settlements"("storeId", "periodEnd");
