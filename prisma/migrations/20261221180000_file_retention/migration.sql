-- ADR 0104: when the stored file was removed (the row stays, so the history still says a file was there).
ALTER TABLE "work_item_attachments" ADD COLUMN "removedAt" TIMESTAMPTZ(3);
ALTER TABLE "issue_attachments" ADD COLUMN "removedAt" TIMESTAMPTZ(3);
