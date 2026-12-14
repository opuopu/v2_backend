-- ADR 0085: per-person archive of a project's thread in My Work.
CREATE TABLE "thread_archives" (
    "userId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "thread_archives_pkey" PRIMARY KEY ("userId","projectId")
);

CREATE INDEX "thread_archives_projectId_idx" ON "thread_archives"("projectId");

ALTER TABLE "thread_archives" ADD CONSTRAINT "thread_archives_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "thread_archives" ADD CONSTRAINT "thread_archives_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ADR 0085: "Close project" is gone; Close now ends a ticket only. Projects closed the old way come back.
UPDATE "projects" SET "workOpen" = true WHERE "workOpen" = false;
