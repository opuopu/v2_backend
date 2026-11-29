-- ADR 0031: client meetings on an update thread.
ALTER TYPE "UpdateActivityType" ADD VALUE 'MEETING_SCHEDULED';
ALTER TYPE "UpdateActivityType" ADD VALUE 'MEETING_CHANGED';
ALTER TYPE "UpdateActivityType" ADD VALUE 'MEETING_CANCELLED';

CREATE TABLE "update_meetings" (
    "id" UUID NOT NULL,
    "updateId" UUID NOT NULL,
    "scheduledAt" TIMESTAMPTZ(3) NOT NULL,
    "note" TEXT,
    "createdById" UUID NOT NULL,
    "cancelledAt" TIMESTAMPTZ(3),
    "reminderSentAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "update_meetings_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "update_meetings_scheduledAt_idx" ON "update_meetings"("scheduledAt");
CREATE INDEX "update_meetings_updateId_idx" ON "update_meetings"("updateId");

ALTER TABLE "update_meetings" ADD CONSTRAINT "update_meetings_updateId_fkey" FOREIGN KEY ("updateId") REFERENCES "update_sheet_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "update_meetings" ADD CONSTRAINT "update_meetings_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
