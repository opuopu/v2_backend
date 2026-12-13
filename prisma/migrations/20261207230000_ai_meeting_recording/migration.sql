-- T-316 / ADR 0063: meeting recordings, their action items as tasks, and the once-only missing recording reminder. Additive.

-- AlterTable
ALTER TABLE "update_meetings" ADD COLUMN     "recordingReminderAt" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "meeting_recordings" (
    "id" UUID NOT NULL,
    "meetingId" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "uploadedById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "meeting_recordings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meeting_tasks" (
    "id" UUID NOT NULL,
    "meetingId" UUID NOT NULL,
    "orderId" UUID,
    "assigneeId" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "doneAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "meeting_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "meeting_recordings_meetingId_key" ON "meeting_recordings"("meetingId");

-- CreateIndex
CREATE UNIQUE INDEX "meeting_recordings_key_key" ON "meeting_recordings"("key");

-- CreateIndex
CREATE INDEX "meeting_tasks_assigneeId_doneAt_idx" ON "meeting_tasks"("assigneeId", "doneAt");

-- CreateIndex
CREATE UNIQUE INDEX "meeting_tasks_meetingId_position_key" ON "meeting_tasks"("meetingId", "position");

-- AddForeignKey
ALTER TABLE "meeting_recordings" ADD CONSTRAINT "meeting_recordings_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "update_meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meeting_recordings" ADD CONSTRAINT "meeting_recordings_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meeting_tasks" ADD CONSTRAINT "meeting_tasks_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "update_meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meeting_tasks" ADD CONSTRAINT "meeting_tasks_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meeting_tasks" ADD CONSTRAINT "meeting_tasks_assigneeId_fkey" FOREIGN KEY ("assigneeId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

