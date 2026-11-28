-- Admin areas of work: Zone (region) → State → District → City → Area → PIN code, and area-manager roles.

ALTER TYPE "AdminRole" ADD VALUE 'ZONE_HEAD';
ALTER TYPE "AdminRole" ADD VALUE 'STATE_HEAD';
ALTER TYPE "AdminRole" ADD VALUE 'DISTRICT_MANAGER';
ALTER TYPE "AdminRole" ADD VALUE 'AREA_MANAGER';
ALTER TYPE "AdminRole" ADD VALUE 'PINCODE_EXECUTIVE';

CREATE TYPE "GeoLevel" AS ENUM ('NATIONAL', 'ZONE', 'STATE', 'DISTRICT', 'CITY', 'AREA', 'PINCODE');

CREATE TABLE "regions" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "regions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "regions_name_key" ON "regions"("name");

CREATE TABLE "geo_states" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "regionId" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "geo_states_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "geo_states_name_key" ON "geo_states"("name");
CREATE UNIQUE INDEX "geo_states_code_key" ON "geo_states"("code");
ALTER TABLE "geo_states" ADD CONSTRAINT "geo_states_regionId_fkey" FOREIGN KEY ("regionId") REFERENCES "regions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "districts" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "stateId" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "districts_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "districts_stateId_name_key" ON "districts"("stateId", "name");
ALTER TABLE "districts" ADD CONSTRAINT "districts_stateId_fkey" FOREIGN KEY ("stateId") REFERENCES "geo_states"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "cities" ADD COLUMN "districtId" TEXT;
ALTER TABLE "cities" ADD CONSTRAINT "cities_districtId_fkey" FOREIGN KEY ("districtId") REFERENCES "districts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "admin_users" ADD COLUMN "scopeLevel" "GeoLevel" NOT NULL DEFAULT 'NATIONAL',
ADD COLUMN "scopeIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "areaIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "pincodes" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- ---- Zones and India's states / union territories
INSERT INTO "regions" ("id", "name") VALUES
  (gen_random_uuid()::text, 'North'), (gen_random_uuid()::text, 'South'), (gen_random_uuid()::text, 'East'),
  (gen_random_uuid()::text, 'West'), (gen_random_uuid()::text, 'Central'), (gen_random_uuid()::text, 'North-East');

INSERT INTO "geo_states" ("id", "name", "code", "regionId")
SELECT gen_random_uuid()::text, s.name, s.code, r.id
FROM (VALUES
  ('Jammu and Kashmir', 'JK', 'North'), ('Ladakh', 'LA', 'North'), ('Himachal Pradesh', 'HP', 'North'), ('Punjab', 'PB', 'North'),
  ('Chandigarh', 'CH', 'North'), ('Haryana', 'HR', 'North'), ('Delhi', 'DL', 'North'), ('Uttarakhand', 'UK', 'North'),
  ('Uttar Pradesh', 'UP', 'North'), ('Rajasthan', 'RJ', 'North'),
  ('Karnataka', 'KA', 'South'), ('Kerala', 'KL', 'South'), ('Tamil Nadu', 'TN', 'South'), ('Andhra Pradesh', 'AP', 'South'),
  ('Telangana', 'TG', 'South'), ('Puducherry', 'PY', 'South'), ('Lakshadweep', 'LD', 'South'), ('Andaman and Nicobar Islands', 'AN', 'South'),
  ('West Bengal', 'WB', 'East'), ('Odisha', 'OD', 'East'), ('Bihar', 'BR', 'East'), ('Jharkhand', 'JH', 'East'),
  ('Maharashtra', 'MH', 'West'), ('Gujarat', 'GJ', 'West'), ('Goa', 'GA', 'West'), ('Dadra and Nagar Haveli and Daman and Diu', 'DH', 'West'),
  ('Madhya Pradesh', 'MP', 'Central'), ('Chhattisgarh', 'CG', 'Central'),
  ('Assam', 'AS', 'North-East'), ('Arunachal Pradesh', 'AR', 'North-East'), ('Manipur', 'MN', 'North-East'), ('Meghalaya', 'ML', 'North-East'),
  ('Mizoram', 'MZ', 'North-East'), ('Nagaland', 'NL', 'North-East'), ('Sikkim', 'SK', 'North-East'), ('Tripura', 'TR', 'North-East')
) AS s(name, code, region)
JOIN "regions" r ON r.name = s.region;

-- A state name on a city that is not in the list above (spelling) goes under Central until ops move it.
INSERT INTO "geo_states" ("id", "name", "code", "regionId")
SELECT gen_random_uuid()::text, c.state, 'X' || upper(substr(md5(c.state), 1, 4)), (SELECT id FROM "regions" WHERE name = 'Central')
FROM (SELECT DISTINCT state FROM "cities") c
WHERE NOT EXISTS (SELECT 1 FROM "geo_states" g WHERE lower(g.name) = lower(c.state));

-- ---- Each existing city gets a district of the same name (ops can rename / regroup later)
INSERT INTO "districts" ("id", "name", "stateId")
SELECT gen_random_uuid()::text, c.name, g.id
FROM (SELECT DISTINCT name, state FROM "cities") c
JOIN "geo_states" g ON lower(g.name) = lower(c.state)
ON CONFLICT ("stateId", "name") DO NOTHING;

UPDATE "cities" c SET "districtId" = d.id
FROM "districts" d JOIN "geo_states" g ON g.id = d."stateId"
WHERE d.name = c.name AND lower(g.name) = lower(c.state);

-- ---- Existing admins keep exactly what they had: their cities become a CITY-level area of work
UPDATE "admin_users" SET "scopeLevel" = 'CITY', "scopeIds" = "cityIds" WHERE cardinality("cityIds") > 0;
