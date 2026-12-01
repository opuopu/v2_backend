-- ADR 0051 (T-230): notification rows carry eventId, projectId and itemId as columns.

-- AlterTable
ALTER TABLE "notifications" ADD COLUMN "eventId" UUID,
ADD COLUMN "projectId" UUID,
ADD COLUMN "itemId" UUID;

-- Backfill projectId and itemId from the payload. Only well-formed uuids are copied; eventId stays null on old rows.
UPDATE "notifications"
SET "projectId" = CASE WHEN "payload"->>'projectId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN ("payload"->>'projectId')::uuid END,
    "itemId"    = CASE WHEN "payload"->>'itemId'    ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN ("payload"->>'itemId')::uuid END
WHERE "payload" ? 'projectId' OR "payload" ? 'itemId';

-- CreateIndex
CREATE UNIQUE INDEX "notifications_recipientId_eventId_key" ON "notifications"("recipientId", "eventId");

-- CreateIndex
CREATE INDEX "notifications_recipientId_projectId_readAt_idx" ON "notifications"("recipientId", "projectId", "readAt");
