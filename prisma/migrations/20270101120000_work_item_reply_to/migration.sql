-- ADR 0153: a thread message may reply to another message of the same thread. Adds only; no data changes.
-- AlterTable
ALTER TABLE "work_items" ADD COLUMN "replyToId" UUID;

-- CreateIndex
CREATE INDEX "work_items_replyToId_idx" ON "work_items"("replyToId");

-- AddForeignKey
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_replyToId_fkey" FOREIGN KEY ("replyToId") REFERENCES "work_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;
