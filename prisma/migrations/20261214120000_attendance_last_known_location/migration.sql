-- Check-out location for automatic check-outs: the staff member's last known
-- location that day, reported by the app while checked in.
ALTER TABLE "Attendance"
  ADD COLUMN "checkOutLocationSource" VARCHAR(20),
  ADD COLUMN "checkOutLocationAt" TIMESTAMP(3),
  ADD COLUMN "lastLatitude" DOUBLE PRECISION,
  ADD COLUMN "lastLongitude" DOUBLE PRECISION,
  ADD COLUMN "lastLocationAt" TIMESTAMP(3);

-- Existing manual check-outs with coordinates came from the device.
UPDATE "Attendance" SET "checkOutLocationSource" = 'DEVICE'
  WHERE "checkOutLatitude" IS NOT NULL AND "checkOutLocationSource" IS NULL;
