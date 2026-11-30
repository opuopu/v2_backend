-- ADR 0033: My Work v2. Additive only.
-- CreateEnum
CREATE TYPE "IssueReason" AS ENUM ('LONG_NO_UPDATE', 'CLIENT_MAY_CANCEL', 'CLIENT_UNHAPPY', 'DEADLINE_AT_RISK', 'CUSTOM');

-- CreateEnum
CREATE TYPE "WorkItemKind" AS ENUM ('WORK_UPDATE', 'CLIENT_MESSAGE', 'CLIENT_WANTS_UPDATE', 'ASK_FEEDBACK', 'QUICK_UPDATE');

-- CreateEnum
CREATE TYPE "WorkItemStatus" AS ENUM ('NEW', 'ACKNOWLEDGED', 'DONE');

-- CreateEnum
CREATE TYPE "WorkEventType" AS ENUM ('POSTED', 'STATUS_CHANGED', 'TOOK_OVER', 'CANCELLED', 'KAM_STATUS', 'ISSUE_RAISED', 'ISSUE_STATUS', 'MEETING_SCHEDULED', 'MEETING_CHANGED', 'MEETING_CANCELLED');

-- AlterEnum
ALTER TYPE "ProjectStatus" ADD VALUE 'MAINTENANCE';

-- AlterTable
ALTER TABLE "issue_entries" ADD COLUMN     "reason" "IssueReason";

-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "workActivityAt" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "update_meetings" ADD COLUMN     "projectId" UUID,
ALTER COLUMN "updateId" DROP NOT NULL;

-- CreateTable
CREATE TABLE "work_items" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "kind" "WorkItemKind" NOT NULL,
    "fromSide" "UpdateSide" NOT NULL,
    "body" TEXT NOT NULL DEFAULT '',
    "readyToShare" BOOLEAN NOT NULL DEFAULT false,
    "status" "WorkItemStatus",
    "ownerId" UUID,
    "statusChangedAt" TIMESTAMPTZ(3),
    "firstOpenedAt" TIMESTAMPTZ(3),
    "firstOpenedById" UUID,
    "cancelledAt" TIMESTAMPTZ(3),
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_item_attachments" (
    "id" UUID NOT NULL,
    "itemId" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_item_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_events" (
    "id" BIGSERIAL NOT NULL,
    "projectId" UUID NOT NULL,
    "itemId" UUID,
    "type" "WorkEventType" NOT NULL,
    "actorId" UUID,
    "meta" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_project_reads" (
    "userId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "lastReadAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "work_project_reads_pkey" PRIMARY KEY ("userId","projectId")
);

-- CreateIndex
CREATE INDEX "work_items_projectId_createdAt_idx" ON "work_items"("projectId", "createdAt");

-- CreateIndex
CREATE INDEX "work_items_status_fromSide_createdAt_idx" ON "work_items"("status", "fromSide", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "work_item_attachments_key_key" ON "work_item_attachments"("key");

-- CreateIndex
CREATE INDEX "work_item_attachments_itemId_idx" ON "work_item_attachments"("itemId");

-- CreateIndex
CREATE INDEX "work_events_projectId_id_idx" ON "work_events"("projectId", "id");

-- CreateIndex
CREATE INDEX "work_events_itemId_id_idx" ON "work_events"("itemId", "id");

-- CreateIndex
CREATE INDEX "update_meetings_projectId_scheduledAt_idx" ON "update_meetings"("projectId", "scheduledAt");

-- AddForeignKey
ALTER TABLE "update_meetings" ADD CONSTRAINT "update_meetings_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_firstOpenedById_fkey" FOREIGN KEY ("firstOpenedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_item_attachments" ADD CONSTRAINT "work_item_attachments_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "work_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_events" ADD CONSTRAINT "work_events_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_events" ADD CONSTRAINT "work_events_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "work_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_events" ADD CONSTRAINT "work_events_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_project_reads" ADD CONSTRAINT "work_project_reads_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_project_reads" ADD CONSTRAINT "work_project_reads_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A quick update has no status; every other item has one.
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_status_by_kind" CHECK (("kind" = 'QUICK_UPDATE') = ("status" IS NULL));
