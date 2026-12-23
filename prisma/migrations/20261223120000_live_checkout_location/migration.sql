-- Automatic check-outs record the phone's live location: the server asks the
-- app for it with silent pushes and counts them here.
ALTER TABLE "Attendance" ADD COLUMN "liveLocationRequests" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Attendance" ADD COLUMN "liveLocationRequestedAt" TIMESTAMP(3);
