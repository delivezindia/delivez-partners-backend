-- Food delivery: how a COD customer paid the rider (CASH | UPI) and the UPI reference (UTR).
ALTER TABLE "delivery_tasks" ADD COLUMN "codMode" TEXT,
ADD COLUMN "codReference" TEXT;
