CREATE TYPE "OfficeTaskStatus" AS ENUM ('STARTED', 'IN_PROGRESS', 'COMPLETED');

CREATE TABLE "OfficeTask" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "title" VARCHAR(180) NOT NULL,
    "description" TEXT,
    "assigneeId" UUID NOT NULL,
    "createdById" UUID NOT NULL,
    "dueDate" TIMESTAMP(3),
    "status" "OfficeTaskStatus" NOT NULL DEFAULT 'STARTED',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "OfficeTask_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "OfficeTask_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "OfficeTask_assigneeId_fkey" FOREIGN KEY ("assigneeId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "OfficeTask_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "OfficeTask_companyId_status_dueDate_idx" ON "OfficeTask"("companyId", "status", "dueDate");
CREATE INDEX "OfficeTask_assigneeId_status_idx" ON "OfficeTask"("assigneeId", "status");
