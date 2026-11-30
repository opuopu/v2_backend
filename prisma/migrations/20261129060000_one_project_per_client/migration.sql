-- CreateEnum
CREATE TYPE "SyncTrigger" AS ENUM ('SCHEDULE', 'MANUAL', 'PROJECT');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "WorkEventType" ADD VALUE 'AMOUNT_ADDED';
ALTER TYPE "WorkEventType" ADD VALUE 'TEAM_ASSIGNED';
ALTER TYPE "WorkEventType" ADD VALUE 'TEAM_CHANGED';

-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "name" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "projectKey" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "totalValueCents" BIGINT,
ALTER COLUMN "orderNumber" DROP NOT NULL,
ALTER COLUMN "orderDate" DROP NOT NULL,
ALTER COLUMN "deliveredBy" DROP NOT NULL,
ALTER COLUMN "teamId" DROP NOT NULL,
ALTER COLUMN "serviceLineId" DROP NOT NULL;

-- CreateTable
CREATE TABLE "sync_runs" (
    "id" UUID NOT NULL,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "finishedAt" TIMESTAMPTZ(3),
    "trigger" "SyncTrigger" NOT NULL DEFAULT 'SCHEDULE',
    "userId" UUID,
    "ok" BOOLEAN NOT NULL DEFAULT false,
    "rowsRead" INTEGER NOT NULL DEFAULT 0,
    "created" INTEGER NOT NULL DEFAULT 0,
    "filled" INTEGER NOT NULL DEFAULT 0,
    "errors" INTEGER NOT NULL DEFAULT 0,
    "message" TEXT,

    CONSTRAINT "sync_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sync_runs_startedAt_idx" ON "sync_runs"("startedAt");

-- CreateIndex
CREATE INDEX "projects_projectKey_idx" ON "projects"("projectKey");

-- AddForeignKey
ALTER TABLE "sync_runs" ADD CONSTRAINT "sync_runs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Backfill: key and name for the projects that already exist (no total value is known for them).
UPDATE "projects"
SET "projectKey" = lower(trim("clientUserId")) || '|' || lower(trim("profileName")),
    "name" = "clientUserId" || ' | ' || "profileName" || ' | $ —'
WHERE "projectKey" = '';
