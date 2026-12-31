-- A failed refund keeps why it failed and, once ops retries it, which refund replaced it.
ALTER TABLE "refunds" ADD COLUMN "failReason" TEXT;
ALTER TABLE "refunds" ADD COLUMN "retriedAs" TEXT;
