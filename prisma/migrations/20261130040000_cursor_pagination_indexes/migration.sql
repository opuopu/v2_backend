-- ADR 0041: indexes for cursor pagination.

-- DropIndex
DROP INDEX "issue_entries_status_createdAt_idx";
DROP INDEX "update_meetings_scheduledAt_idx";
DROP INDEX "work_items_projectId_createdAt_idx";
DROP INDEX "work_items_status_fromSide_createdAt_idx";

-- CreateIndex
CREATE INDEX "projects_workOpen_workActivityAt_id_idx" ON "projects"("workOpen", "workActivityAt" DESC, "id");
CREATE INDEX "projects_status_workActivityAt_id_idx" ON "projects"("status", "workActivityAt" DESC, "id");
CREATE INDEX "issue_entries_status_createdAt_id_idx" ON "issue_entries"("status", "createdAt", "id");
CREATE INDEX "issue_entries_projectId_createdAt_id_idx" ON "issue_entries"("projectId", "createdAt", "id");
CREATE INDEX "update_meetings_scheduledAt_id_idx" ON "update_meetings"("scheduledAt", "id");
CREATE INDEX "work_items_projectId_createdAt_id_idx" ON "work_items"("projectId", "createdAt", "id");
CREATE INDEX "work_items_status_fromSide_createdAt_id_idx" ON "work_items"("status", "fromSide", "createdAt", "id");
