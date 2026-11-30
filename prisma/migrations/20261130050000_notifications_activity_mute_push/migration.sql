-- ADR 0043: web push switch, open Activity on login, Meetings / Issues seen times, mute per project.

-- AlterTable
ALTER TABLE "users" ADD COLUMN "notifyPush" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "openActivityOnLogin" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "meetingsSeenAt" TIMESTAMPTZ(3),
ADD COLUMN "issuesSeenAt" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "project_mutes" (
    "userId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "project_mutes_pkey" PRIMARY KEY ("userId","projectId")
);

-- CreateIndex
CREATE INDEX "project_mutes_projectId_idx" ON "project_mutes"("projectId");

-- AddForeignKey
ALTER TABLE "project_mutes" ADD CONSTRAINT "project_mutes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_mutes" ADD CONSTRAINT "project_mutes_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
