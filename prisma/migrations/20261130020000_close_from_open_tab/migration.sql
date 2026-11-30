-- ADR 0038: close a project from the Open tab
ALTER TYPE "WorkEventType" ADD VALUE 'CLOSED';
ALTER TYPE "WorkEventType" ADD VALUE 'REOPENED';
ALTER TABLE "projects" ADD COLUMN "workOpen" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "projects" ADD COLUMN "workClosedAt" TIMESTAMPTZ(3);

-- Projects with something waiting start open, so the Open tab looks the same on day one.
UPDATE "projects" SET "workOpen" = true
WHERE "id" IN (
  SELECT DISTINCT "projectId" FROM "work_items"
  WHERE "status" IN ('NEW', 'ACKNOWLEDGED') AND "cancelledAt" IS NULL
);
