-- Rider attendance (punch in / breaks / punch out) and company vehicles assigned by ops.
-- CreateEnum
CREATE TYPE "FleetVehicleStatus" AS ENUM ('ACTIVE', 'IN_REPAIR', 'RETIRED');

-- CreateTable
CREATE TABLE "fleet_vehicles" (
    "id" TEXT NOT NULL,
    "registration" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "cityId" TEXT,
    "hubName" TEXT,
    "status" "FleetVehicleStatus" NOT NULL DEFAULT 'ACTIVE',
    "assignedRiderId" TEXT,
    "assignedAt" TIMESTAMP(3),
    "lastOdometerKm" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fleet_vehicles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rider_shifts" (
    "id" TEXT NOT NULL,
    "riderId" TEXT NOT NULL,
    "clientRef" TEXT,
    "punchInAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "punchInSelfieKey" TEXT NOT NULL,
    "punchInSelfieAt" TIMESTAMP(3) NOT NULL,
    "punchInLat" DOUBLE PRECISION NOT NULL,
    "punchInLng" DOUBLE PRECISION NOT NULL,
    "punchInAccuracyM" DOUBLE PRECISION,
    "punchInAddress" TEXT,
    "punchOutAt" TIMESTAMP(3),
    "punchOutSelfieKey" TEXT,
    "punchOutSelfieAt" TIMESTAMP(3),
    "punchOutLat" DOUBLE PRECISION,
    "punchOutLng" DOUBLE PRECISION,
    "punchOutAccuracyM" DOUBLE PRECISION,
    "punchOutAddress" TEXT,
    "endedBy" TEXT,
    "endNote" TEXT,
    "vehicleId" TEXT,
    "vehicleCheck" JSONB,
    "vehicleReturn" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "rider_shifts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rider_shift_breaks" (
    "id" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "rider_shift_breaks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "fleet_vehicles_registration_key" ON "fleet_vehicles"("registration");

-- CreateIndex
CREATE UNIQUE INDEX "fleet_vehicles_assignedRiderId_key" ON "fleet_vehicles"("assignedRiderId");

-- CreateIndex
CREATE INDEX "fleet_vehicles_cityId_status_idx" ON "fleet_vehicles"("cityId", "status");

-- CreateIndex
CREATE INDEX "rider_shifts_riderId_punchInAt_idx" ON "rider_shifts"("riderId", "punchInAt");

-- CreateIndex
CREATE INDEX "rider_shifts_punchInAt_idx" ON "rider_shifts"("punchInAt");

-- CreateIndex
CREATE UNIQUE INDEX "rider_shifts_riderId_clientRef_key" ON "rider_shifts"("riderId", "clientRef");

-- CreateIndex
CREATE INDEX "rider_shift_breaks_shiftId_idx" ON "rider_shift_breaks"("shiftId");

-- AddForeignKey
ALTER TABLE "fleet_vehicles" ADD CONSTRAINT "fleet_vehicles_assignedRiderId_fkey" FOREIGN KEY ("assignedRiderId") REFERENCES "riders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rider_shifts" ADD CONSTRAINT "rider_shifts_riderId_fkey" FOREIGN KEY ("riderId") REFERENCES "riders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rider_shifts" ADD CONSTRAINT "rider_shifts_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "fleet_vehicles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rider_shift_breaks" ADD CONSTRAINT "rider_shift_breaks_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "rider_shifts"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A rider has at most one open shift, and a shift at most one running break.
CREATE UNIQUE INDEX "rider_shifts_one_open_per_rider" ON "rider_shifts"("riderId") WHERE "punchOutAt" IS NULL;
CREATE UNIQUE INDEX "rider_shift_breaks_one_open_per_shift" ON "rider_shift_breaks"("shiftId") WHERE "endedAt" IS NULL;
