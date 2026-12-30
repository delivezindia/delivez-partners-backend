-- A live shop changes its verified payout account: OTP-confirmed, takes effect after 48 hours unless cancelled.
ALTER TABLE "bank_accounts" ADD COLUMN "activatesAt" TIMESTAMP(3);
ALTER TABLE "bank_accounts" ADD COLUMN "activatedAt" TIMESTAMP(3);
ALTER TABLE "bank_accounts" ADD COLUMN "cancelledAt" TIMESTAMP(3);
CREATE INDEX "bank_accounts_activatesAt_idx" ON "bank_accounts"("activatesAt");
