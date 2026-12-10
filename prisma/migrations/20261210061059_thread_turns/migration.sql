-- CreateEnum
CREATE TYPE "TurnClearHow" AS ENUM ('REPLY', 'NOTED', 'SENT_TO_CLIENT');

-- AlterEnum
ALTER TYPE "WorkEventType" ADD VALUE 'TURN_CLEARED';

-- CreateTable
CREATE TABLE "thread_turns" (
    "projectId" UUID NOT NULL,
    "side" "UpdateSide",
    "since" TIMESTAMPTZ(3),
    "latestItemId" UUID,
    "onItById" UUID,
    "onItUntil" TIMESTAMPTZ(3),
    "clearedAt" TIMESTAMPTZ(3),
    "clearedById" UUID,
    "clearedHow" "TurnClearHow",
    "holdOrderId" UUID,
    "remindedAt" TIMESTAMPTZ(3),
    "escalatedAt" TIMESTAMPTZ(3),
    "activityAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "thread_turns_pkey" PRIMARY KEY ("projectId")
);

-- CreateIndex
CREATE INDEX "thread_turns_side_since_idx" ON "thread_turns"("side", "since");

-- AddForeignKey
ALTER TABLE "thread_turns" ADD CONSTRAINT "thread_turns_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ADR 0070: backfill one turn per project from its latest post (Portal Bot bubbles and cancelled items left out).
-- An open project waits on the side that did not write the latest post, since the first post of that run; a closed
-- project, or a latest post the receiver already marked Done, is All clear.
WITH posts AS (
  SELECT "id", "projectId", "fromSide", "createdAt", "status",
         ROW_NUMBER() OVER (PARTITION BY "projectId" ORDER BY "createdAt" DESC, "id" DESC) AS rn
  FROM "work_items"
  WHERE "cancelledAt" IS NULL AND "kind" <> 'REQUEST_DELIVERY'
),
latest AS (
  SELECT * FROM posts WHERE rn = 1
),
run_start AS (
  SELECT l."projectId",
         COALESCE(
           (SELECT MIN(p."createdAt") FROM posts p
             WHERE p."projectId" = l."projectId" AND p."fromSide" = l."fromSide"
               AND p."createdAt" > COALESCE((SELECT MAX(o."createdAt") FROM posts o WHERE o."projectId" = l."projectId" AND o."fromSide" <> l."fromSide"), '-infinity'::timestamptz)),
           l."createdAt") AS since
  FROM latest l
)
INSERT INTO "thread_turns" ("projectId", "side", "since", "latestItemId", "clearedAt", "clearedHow", "activityAt", "updatedAt")
SELECT l."projectId",
       CASE WHEN pr."workOpen" AND l."status" IS DISTINCT FROM 'DONE'
            THEN (CASE WHEN l."fromSide" = 'SALES' THEN 'OPERATION' ELSE 'SALES' END)::"UpdateSide" END,
       CASE WHEN pr."workOpen" AND l."status" IS DISTINCT FROM 'DONE' THEN r.since END,
       l."id",
       CASE WHEN pr."workOpen" AND l."status" IS DISTINCT FROM 'DONE' THEN NULL ELSE l."createdAt" END,
       CASE WHEN pr."workOpen" AND l."status" IS DISTINCT FROM 'DONE' THEN NULL ELSE 'NOTED'::"TurnClearHow" END,
       l."createdAt",
       CURRENT_TIMESTAMP
FROM latest l
JOIN "projects" pr ON pr."id" = l."projectId"
JOIN run_start r ON r."projectId" = l."projectId";

-- Open Request info and Client wants update tickets become turn state: a thread with no waiting side takes the
-- ticket's side from its opening time.
UPDATE "thread_turns" t
SET "side" = x."ownerSide", "since" = x."openedAt", "clearedAt" = NULL, "clearedHow" = NULL, "updatedAt" = CURRENT_TIMESTAMP
FROM (
  SELECT DISTINCT ON ("projectId") "projectId", "ownerSide", "openedAt"
  FROM "tickets"
  WHERE "status" = 'OPEN' AND "type" IN ('REQUEST_INFO', 'CLIENT_WANTS_UPDATE')
  ORDER BY "projectId", "openedAt" ASC
) x
WHERE t."projectId" = x."projectId" AND t."side" IS NULL;

-- An order an open Request info put in Waiting on Sales stays there while the turn is on Sales; otherwise it goes
-- back to the stage it had before.
UPDATE "thread_turns" t
SET "holdOrderId" = x."orderId"
FROM (
  SELECT DISTINCT ON (tk."projectId") tk."projectId", tk."orderId"
  FROM "tickets" tk JOIN "orders" o ON o."id" = tk."orderId"
  WHERE tk."status" = 'OPEN' AND tk."type" = 'REQUEST_INFO' AND o."opsStage" = 'WAITING_ON_SALES'
  ORDER BY tk."projectId", tk."openedAt" DESC
) x
WHERE t."projectId" = x."projectId" AND t."side" = 'SALES';

UPDATE "orders" o
SET "opsStage" = COALESCE(o."stageBeforeWaiting", CASE WHEN o."lastLogAt" IS NULL THEN 'TODO' ELSE 'IN_PROGRESS' END::"OpsStage"),
    "stageBeforeWaiting" = NULL
WHERE o."opsStage" = 'WAITING_ON_SALES'
  AND o."id" IN (SELECT "orderId" FROM "tickets" WHERE "status" = 'OPEN' AND "type" = 'REQUEST_INFO' AND "orderId" IS NOT NULL)
  AND o."id" NOT IN (SELECT "holdOrderId" FROM "thread_turns" WHERE "holdOrderId" IS NOT NULL);

UPDATE "tickets"
SET "status" = 'CLOSED', "closedAt" = CURRENT_TIMESTAMP, "dueAt" = NULL
WHERE "status" = 'OPEN' AND "type" IN ('REQUEST_INFO', 'CLIENT_WANTS_UPDATE');
