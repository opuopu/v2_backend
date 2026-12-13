-- CreateTable
CREATE TABLE "issue_attachments" (
    "id" UUID NOT NULL,
    "issueId" UUID NOT NULL,
    "activityId" BIGINT,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "uploadedById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "issue_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "issue_attachments_key_key" ON "issue_attachments"("key");

-- CreateIndex
CREATE INDEX "issue_attachments_issueId_idx" ON "issue_attachments"("issueId");

-- AddForeignKey
ALTER TABLE "issue_attachments" ADD CONSTRAINT "issue_attachments_issueId_fkey" FOREIGN KEY ("issueId") REFERENCES "issue_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "issue_attachments" ADD CONSTRAINT "issue_attachments_activityId_fkey" FOREIGN KEY ("activityId") REFERENCES "issue_activities"("id") ON DELETE CASCADE ON UPDATE CASCADE;
