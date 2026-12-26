-- ADR 0128: an issue raised for a project that is not in the portal. Additive: one enum value, one column with a
-- default and one new table.
-- AlterEnum
ALTER TYPE "IssueActivityType" ADD VALUE 'MEMBERS_ASSIGNED';

-- AlterTable
ALTER TABLE "issue_entries" ADD COLUMN     "offPortal" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "issue_members" (
    "issueId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "assignedById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "issue_members_pkey" PRIMARY KEY ("issueId","userId")
);

-- CreateIndex
CREATE INDEX "issue_members_userId_idx" ON "issue_members"("userId");

-- AddForeignKey
ALTER TABLE "issue_members" ADD CONSTRAINT "issue_members_issueId_fkey" FOREIGN KEY ("issueId") REFERENCES "issue_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "issue_members" ADD CONSTRAINT "issue_members_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
