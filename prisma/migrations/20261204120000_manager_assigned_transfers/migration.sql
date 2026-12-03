ALTER TABLE "WorkTransfer"
  ALTER COLUMN "toEmployeeId" DROP NOT NULL;

ALTER TABLE "WorkTransfer"
  DROP CONSTRAINT "WorkTransfer_toEmployeeId_fkey",
  ADD CONSTRAINT "WorkTransfer_toEmployeeId_fkey"
    FOREIGN KEY ("toEmployeeId") REFERENCES "Employee"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
