-- CreateEnum
CREATE TYPE "EarlyStartStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'EARLY_START_REQUESTED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'EARLY_START_DECISION';

-- AlterTable
ALTER TABLE "Attendance" ADD COLUMN     "shiftStartMinutes" INTEGER;

-- CreateTable
CREATE TABLE "EarlyStartRequest" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "employeeId" UUID,
    "managerId" UUID,
    "date" DATE NOT NULL,
    "startTime" VARCHAR(5) NOT NULL,
    "reason" VARCHAR(500),
    "status" "EarlyStartStatus" NOT NULL DEFAULT 'PENDING',
    "decidedById" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EarlyStartRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EarlyStartRequest_companyId_status_date_idx" ON "EarlyStartRequest"("companyId", "status", "date");

-- CreateIndex
CREATE INDEX "EarlyStartRequest_employeeId_date_idx" ON "EarlyStartRequest"("employeeId", "date");

-- CreateIndex
CREATE INDEX "EarlyStartRequest_managerId_date_idx" ON "EarlyStartRequest"("managerId", "date");

-- AddForeignKey
ALTER TABLE "EarlyStartRequest" ADD CONSTRAINT "EarlyStartRequest_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EarlyStartRequest" ADD CONSTRAINT "EarlyStartRequest_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EarlyStartRequest" ADD CONSTRAINT "EarlyStartRequest_managerId_fkey" FOREIGN KEY ("managerId") REFERENCES "Manager"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EarlyStartRequest" ADD CONSTRAINT "EarlyStartRequest_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

