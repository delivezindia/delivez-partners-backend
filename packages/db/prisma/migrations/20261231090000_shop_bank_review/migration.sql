-- Finance checks shop bank accounts whose name did not match well enough (penny drop pending).
ALTER TABLE "bank_accounts" ADD COLUMN "reviewNote" TEXT;
ALTER TABLE "bank_accounts" ADD COLUMN "reviewedById" TEXT;
ALTER TABLE "bank_accounts" ADD COLUMN "reviewedAt" TIMESTAMP(3);
