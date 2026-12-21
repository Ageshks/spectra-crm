-- Early check-in requests can cover a range of dates, and may have no start
-- time (special check-in: check in at any time, the day runs from it).
ALTER TABLE "EarlyStartRequest" ADD COLUMN "endDate" DATE;
UPDATE "EarlyStartRequest" SET "endDate" = "date";
ALTER TABLE "EarlyStartRequest" ALTER COLUMN "endDate" SET NOT NULL;
ALTER TABLE "EarlyStartRequest" ALTER COLUMN "startTime" DROP NOT NULL;

CREATE INDEX "EarlyStartRequest_employeeId_endDate_idx" ON "EarlyStartRequest"("employeeId", "endDate");
CREATE INDEX "EarlyStartRequest_managerId_endDate_idx" ON "EarlyStartRequest"("managerId", "endDate");
