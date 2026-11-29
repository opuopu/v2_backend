-- CreateEnum
CREATE TYPE "UpdateWaitingOn" AS ENUM ('OPERATION', 'SALES', 'DONE');

-- CreateEnum
CREATE TYPE "UpdateSide" AS ENUM ('OPERATION', 'SALES');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "UpdateActivityType" ADD VALUE 'ANSWERED';
ALTER TYPE "UpdateActivityType" ADD VALUE 'NEEDS_CHANGE';
ALTER TYPE "UpdateActivityType" ADD VALUE 'CANCELLED';
ALTER TYPE "UpdateActivityType" ADD VALUE 'SENT_UNDONE';

-- AlterTable
ALTER TABLE "update_sheet_entries" ADD COLUMN     "cancelledAt" TIMESTAMPTZ(3),
ADD COLUMN     "raisedBySide" "UpdateSide" NOT NULL DEFAULT 'OPERATION',
ADD COLUMN     "waitingOn" "UpdateWaitingOn" NOT NULL DEFAULT 'SALES';

-- CreateIndex
CREATE INDEX "update_sheet_entries_waitingOn_profileId_idx" ON "update_sheet_entries"("waitingOn", "profileId");

-- CreateIndex
CREATE INDEX "update_sheet_entries_waitingOn_teamId_idx" ON "update_sheet_entries"("waitingOn", "teamId");

-- Backfill (ADR 0026): entries already sent are done; the rest wait on Sales (the column default).
UPDATE "update_sheet_entries" SET "waitingOn" = 'DONE' WHERE "sentAt" IS NOT NULL OR "doneById" IS NOT NULL;
