-- ADR 0048: one unique key space for profile names and aliases, plus the rename and delete audit actions.

-- AlterEnum
ALTER TYPE "AuditAction" ADD VALUE 'PROFILE_RENAME';
ALTER TYPE "AuditAction" ADD VALUE 'PROFILE_DELETE';

-- The one SQL form of normaliseProfileName (src/lib/profileName.ts): trimmed, repeated spaces collapsed, lower case.
CREATE OR REPLACE FUNCTION profile_name_key(n TEXT) RETURNS TEXT
  LANGUAGE sql IMMUTABLE STRICT
  AS $$ SELECT lower(regexp_replace(regexp_replace(n, '^\s+|\s+$', '', 'g'), '\s+', ' ', 'g')) $$;

-- AlterTable
ALTER TABLE "profiles" ADD COLUMN "nameKey" TEXT NOT NULL DEFAULT '';
UPDATE "profiles" SET "nameKey" = profile_name_key("name");

-- Stop, never merge: two profiles with the same normalised name must be merged by hand first.
DO $$
DECLARE dup TEXT;
BEGIN
  SELECT string_agg(k, ', ') INTO dup FROM (
    SELECT "nameKey" AS k FROM "profiles" GROUP BY "nameKey" HAVING count(*) > 1
  ) d;
  IF dup IS NOT NULL THEN
    RAISE EXCEPTION 'Profiles share a normalised name; merge them before this migration: %', dup;
  END IF;
END $$;

-- CreateTable
CREATE TABLE "profile_names" (
    "id" UUID NOT NULL,
    "profileId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "profile_names_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "profile_names_key_key" ON "profile_names"("key");

-- CreateIndex
CREATE INDEX "profile_names_profileId_idx" ON "profile_names"("profileId");

-- CreateIndex
CREATE UNIQUE INDEX "profiles_nameKey_key" ON "profiles"("nameKey");

-- AddForeignKey
ALTER TABLE "profile_names" ADD CONSTRAINT "profile_names_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: each profile's current name.
INSERT INTO "profile_names" ("id", "profileId", "name", "key", "createdAt")
SELECT gen_random_uuid(), "id", "name", "nameKey", "createdAt" FROM "profiles";

-- Every insert and rename sets nameKey, whatever code path wrote the row.
CREATE OR REPLACE FUNCTION profiles_set_name_key() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  NEW."nameKey" := profile_name_key(NEW."name");
  RETURN NEW;
END $$;

CREATE TRIGGER profiles_set_name_key
  BEFORE INSERT OR UPDATE OF "name" ON "profiles"
  FOR EACH ROW EXECUTE FUNCTION profiles_set_name_key();

-- Every insert and rename records the name. A key held by another profile (as its name or an alias) is a
-- unique violation, so two people adding or renaming at once can never make a duplicate.
CREATE OR REPLACE FUNCTION profiles_record_name() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "profile_names" ("id", "profileId", "name", "key", "createdAt")
  VALUES (gen_random_uuid(), NEW."id", NEW."name", NEW."nameKey", now())
  ON CONFLICT ("key") DO NOTHING;
  IF NOT EXISTS (SELECT 1 FROM "profile_names" WHERE "key" = NEW."nameKey" AND "profileId" = NEW."id") THEN
    RAISE EXCEPTION 'A profile with this name already exists: %', NEW."name"
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'profile_names_key_key';
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER profiles_record_name
  AFTER INSERT OR UPDATE OF "name" ON "profiles"
  FOR EACH ROW EXECUTE FUNCTION profiles_record_name();
