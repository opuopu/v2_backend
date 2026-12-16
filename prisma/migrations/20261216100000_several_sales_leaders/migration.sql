-- ADR 0099: a team of the Sales department may have several leaders (HEAD). Every other unit still has at most one.
-- The old unique index could not tell the two apart, so a trigger takes its place. No data changes.
DROP INDEX IF EXISTS "memberships_one_head";

CREATE OR REPLACE FUNCTION memberships_one_head() RETURNS trigger AS $$
DECLARE
  sales_team boolean;
BEGIN
  IF NEW."position" <> 'HEAD' THEN
    RETURN NEW;
  END IF;
  -- One change of leader at a time per unit, so two writes at once cannot both pass the check below.
  PERFORM 1 FROM "org_units" WHERE "id" = NEW."unitId" FOR NO KEY UPDATE;
  WITH RECURSIVE up AS (
    SELECT "id", "parentId", "departmentKind", 0 AS hop FROM "org_units" WHERE "id" = NEW."unitId"
    UNION ALL
    SELECT o."id", o."parentId", o."departmentKind", up.hop + 1 FROM "org_units" o JOIN up ON o."id" = up."parentId" WHERE up.hop < 8
  )
  SELECT EXISTS (SELECT 1 FROM up WHERE up."departmentKind" = 'SALES')
     AND EXISTS (SELECT 1 FROM "org_units" WHERE "id" = NEW."unitId" AND "type" = 'TEAM')
    INTO sales_team;
  IF NOT sales_team AND EXISTS (
    SELECT 1 FROM "memberships" m WHERE m."unitId" = NEW."unitId" AND m."position" = 'HEAD' AND m."id" <> NEW."id"
  ) THEN
    RAISE EXCEPTION 'memberships_one_head: this unit already has a leader' USING ERRCODE = '23505', CONSTRAINT = 'memberships_one_head';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER memberships_one_head
  BEFORE INSERT OR UPDATE OF "position", "unitId" ON "memberships"
  FOR EACH ROW EXECUTE FUNCTION memberships_one_head();
