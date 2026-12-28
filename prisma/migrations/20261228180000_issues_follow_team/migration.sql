-- ADR 0130: issues follow their order to a new team. Data only: each issue on a project with a team and a service
-- line takes the project's team and line. Issues raised without a project (ADR 0128) keep theirs.
UPDATE "issue_entries" AS i
SET "teamId" = p."teamId",
    "serviceLineId" = p."serviceLineId",
    "updatedAt" = CURRENT_TIMESTAMP
FROM "projects" AS p
WHERE i."projectId" = p."id"
  AND i."offPortal" = false
  AND p."teamId" IS NOT NULL
  AND p."serviceLineId" IS NOT NULL
  AND (i."teamId" IS DISTINCT FROM p."teamId" OR i."serviceLineId" <> p."serviceLineId");
