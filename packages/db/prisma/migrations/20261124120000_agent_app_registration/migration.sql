-- Delivez Agent (Flutter) app registration: government ID, PAN and address proof documents;
-- the service module and hub ops assign when they approve a rider.
ALTER TYPE "RiderDocumentType" ADD VALUE IF NOT EXISTS 'GOV_ID';
ALTER TYPE "RiderDocumentType" ADD VALUE IF NOT EXISTS 'PAN';
ALTER TYPE "RiderDocumentType" ADD VALUE IF NOT EXISTS 'ADDRESS_PROOF';

ALTER TABLE "riders" ADD COLUMN "assignedModule" TEXT;
ALTER TABLE "riders" ADD COLUMN "hubName" TEXT;
