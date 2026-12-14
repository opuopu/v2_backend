-- ADR 0092: a meeting's recording is a link, added by Sales.
ALTER TABLE "update_meetings" ADD COLUMN "recordingLink" TEXT,
ADD COLUMN "recordingLinkById" UUID,
ADD COLUMN "recordingLinkAt" TIMESTAMPTZ(3);

-- AddForeignKey
ALTER TABLE "update_meetings" ADD CONSTRAINT "update_meetings_recordingLinkById_fkey" FOREIGN KEY ("recordingLinkById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
