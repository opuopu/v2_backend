-- ADR 0096: the old team's people keep a project's thread after a team change until they leave it.
ALTER TYPE "WorkEventType" ADD VALUE 'THREAD_LEFT';

CREATE TABLE "project_followers" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "fromTeamId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "project_followers_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "project_followers_projectId_userId_key" ON "project_followers"("projectId", "userId");
CREATE INDEX "project_followers_userId_idx" ON "project_followers"("userId");
ALTER TABLE "project_followers" ADD CONSTRAINT "project_followers_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "project_followers" ADD CONSTRAINT "project_followers_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
