-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "kamStatusPending" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "kamTeamPending" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "kamTeamTabId" UUID;

-- Orders that already have a team count as written in the tab they were read from, so only new tabs are written.
UPDATE "orders" o SET "kamTeamTabId" = o."sourceId"
FROM "projects" p
WHERE p."id" = o."projectId" AND o."sourceId" IS NOT NULL AND (o."deliveredByTeamId" IS NOT NULL OR p."teamId" IS NOT NULL);
