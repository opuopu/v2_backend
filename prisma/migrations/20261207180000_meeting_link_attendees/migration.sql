-- ADR 0061 (T-308): a project meeting keeps its link and who joins; a Meeting item points at its meeting row. Additive.
-- AlterTable
ALTER TABLE "update_meetings" ADD COLUMN     "joinIds" UUID[] DEFAULT ARRAY[]::UUID[],
ADD COLUMN     "link" TEXT;

-- AlterTable
ALTER TABLE "work_items" ADD COLUMN     "meetingId" UUID;

-- AddForeignKey
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "update_meetings"("id") ON DELETE SET NULL ON UPDATE CASCADE;
