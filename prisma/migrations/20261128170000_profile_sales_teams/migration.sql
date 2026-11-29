-- ADR 0025: profiles and stations belong to a sales team. No shift.
-- Existing profiles start with no sales team, except those carried over from the old shift stations below.

-- New columns and tables
ALTER TABLE "profiles" ADD COLUMN "salesTeamId" UUID,
ADD COLUMN "stationId" UUID;

CREATE TABLE "profile_stations" (
    "id" UUID NOT NULL,
    "salesTeamId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "leaderId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "profile_stations_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "profile_station_members" (
    "id" UUID NOT NULL,
    "stationId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "profile_station_members_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "profiles_salesTeamId_idx" ON "profiles"("salesTeamId");
CREATE INDEX "profiles_stationId_idx" ON "profiles"("stationId");
CREATE UNIQUE INDEX "profile_stations_salesTeamId_name_key" ON "profile_stations"("salesTeamId", "name");
CREATE INDEX "profile_station_members_userId_idx" ON "profile_station_members"("userId");
CREATE UNIQUE INDEX "profile_station_members_stationId_userId_key" ON "profile_station_members"("stationId", "userId");

ALTER TABLE "profiles" ADD CONSTRAINT "profiles_salesTeamId_fkey" FOREIGN KEY ("salesTeamId") REFERENCES "org_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "profiles" ADD CONSTRAINT "profiles_stationId_fkey" FOREIGN KEY ("stationId") REFERENCES "profile_stations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "profile_stations" ADD CONSTRAINT "profile_stations_salesTeamId_fkey" FOREIGN KEY ("salesTeamId") REFERENCES "org_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "profile_stations" ADD CONSTRAINT "profile_stations_leaderId_fkey" FOREIGN KEY ("leaderId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "profile_station_members" ADD CONSTRAINT "profile_station_members_stationId_fkey" FOREIGN KEY ("stationId") REFERENCES "profile_stations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "profile_station_members" ADD CONSTRAINT "profile_station_members_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Carry over the old shift stations.
-- Each person's sales team: their earliest membership in a TEAM unit under the Sales department.
CREATE TEMP TABLE "_person_team" AS
WITH RECURSIVE "up" AS (
    SELECT u."id" AS "teamId", u."parentId", u."type", u."departmentKind", 0 AS "depth"
    FROM "org_units" u WHERE u."type" = 'TEAM'
    UNION ALL
    SELECT up."teamId", p."parentId", p."type", p."departmentKind", up."depth" + 1
    FROM "up" JOIN "org_units" p ON p."id" = up."parentId"
    WHERE up."depth" < 20
),
"sales_teams" AS (
    SELECT DISTINCT "teamId" FROM "up" WHERE "type" = 'DEPARTMENT' AND "departmentKind" = 'SALES'
)
SELECT DISTINCT ON (m."userId") m."userId" AS "userId", m."unitId" AS "teamId"
FROM "memberships" m JOIN "sales_teams" s ON s."teamId" = m."unitId"
ORDER BY m."userId", m."createdAt", m."id";

-- One permanent station per sales team and old station title; its leader is the first person assigned.
INSERT INTO "profile_stations" ("id", "salesTeamId", "name", "category", "leaderId", "createdAt", "updatedAt")
SELECT gen_random_uuid(), t."teamId", t."title", 'General', t."userId", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM (
    SELECT DISTINCT ON (pt."teamId", s."title") pt."teamId", s."title", a."userId"
    FROM "station_assignments" a
    JOIN "station_updates" s ON s."id" = a."stationId"
    JOIN "_person_team" pt ON pt."userId" = a."userId"
    ORDER BY pt."teamId", s."title", a."createdAt", a."id"
) t;

INSERT INTO "profile_station_members" ("id", "stationId", "userId", "createdAt")
SELECT gen_random_uuid(), ps."id", x."userId", CURRENT_TIMESTAMP
FROM (
    SELECT DISTINCT pt."teamId", s."title", a."userId"
    FROM "station_assignments" a
    JOIN "station_updates" s ON s."id" = a."stationId"
    JOIN "_person_team" pt ON pt."userId" = a."userId"
) x
JOIN "profile_stations" ps ON ps."salesTeamId" = x."teamId" AND ps."name" = x."title";

-- A profile goes to the team and station of its earliest assignment.
UPDATE "profiles" p
SET "salesTeamId" = y."teamId", "stationId" = y."stationId"
FROM (
    SELECT DISTINCT ON (ap."profileId") ap."profileId", pt."teamId", ps."id" AS "stationId"
    FROM "station_assignment_profiles" ap
    JOIN "station_assignments" a ON a."id" = ap."assignmentId"
    JOIN "station_updates" s ON s."id" = a."stationId"
    JOIN "_person_team" pt ON pt."userId" = a."userId"
    JOIN "profile_stations" ps ON ps."salesTeamId" = pt."teamId" AND ps."name" = s."title"
    ORDER BY ap."profileId", a."createdAt", a."id"
) y
WHERE p."id" = y."profileId";

DROP TABLE "_person_team";

-- Drop the shift stations
DROP TABLE "station_assignment_profiles";
DROP TABLE "station_assignments";
DROP TABLE "station_updates";
DROP TYPE "Shift";
