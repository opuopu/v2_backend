-- ADR 0047: notification paging on (createdAt, id) per person, and the 90-day retention delete.

-- DropIndex
DROP INDEX "notifications_recipientId_id_idx";

-- CreateIndex
CREATE INDEX "notifications_recipientId_createdAt_id_idx" ON "notifications"("recipientId", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "notifications_createdAt_idx" ON "notifications"("createdAt");
