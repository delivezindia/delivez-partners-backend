-- A refund finance paid another way (bank transfer / UPI) after the gateway failed: how, its reference, and the bank it left.
ALTER TABLE "refunds" ADD COLUMN "manualMethod" TEXT;
ALTER TABLE "refunds" ADD COLUMN "manualRef" TEXT;
ALTER TABLE "refunds" ADD COLUMN "manualBank" TEXT;
