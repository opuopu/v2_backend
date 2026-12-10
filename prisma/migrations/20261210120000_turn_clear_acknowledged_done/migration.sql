-- ADR 0073: Acknowledged, Done and Clear replace On it and Noted. An old Noted becomes Done (both mean "marked, off
-- every list until the next message"). On it is no longer offered: its columns stay, running pauses end now.
BEGIN;
CREATE TYPE "TurnClearHow_new" AS ENUM ('REPLY', 'SENT_TO_CLIENT', 'ACKNOWLEDGED', 'DONE', 'CLEARED');
ALTER TABLE "thread_turns" ALTER COLUMN "clearedHow" TYPE "TurnClearHow_new"
  USING (CASE WHEN "clearedHow"::text = 'NOTED' THEN 'DONE' ELSE "clearedHow"::text END)::"TurnClearHow_new";
ALTER TYPE "TurnClearHow" RENAME TO "TurnClearHow_old";
ALTER TYPE "TurnClearHow_new" RENAME TO "TurnClearHow";
DROP TYPE "public"."TurnClearHow_old";
COMMIT;

UPDATE "thread_turns" SET "onItById" = NULL, "onItUntil" = NULL WHERE "onItById" IS NOT NULL OR "onItUntil" IS NOT NULL;
