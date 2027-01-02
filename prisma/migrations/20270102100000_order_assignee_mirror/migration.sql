-- ADR 0155: keep order_assignees in step when something still writes the single orders."assigneeId" the old way.
-- Setting it adds that member; changing it from A to B swaps A for B; clearing it removes every member.
-- The assign code writes the rows first and then mirrors the earliest one into assigneeId, which this leaves as is.
CREATE OR REPLACE FUNCTION order_assignee_mirror() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."assigneeId" IS NOT DISTINCT FROM OLD."assigneeId" THEN
    RETURN NEW;
  END IF;
  IF NEW."assigneeId" IS NULL THEN
    DELETE FROM "order_assignees" WHERE "orderId" = NEW."id";
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."assigneeId" IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM "order_assignees" WHERE "orderId" = NEW."id" AND "userId" = NEW."assigneeId") THEN
    DELETE FROM "order_assignees" WHERE "orderId" = NEW."id" AND "userId" = OLD."assigneeId";
  END IF;
  INSERT INTO "order_assignees" ("id", "orderId", "userId", "assignedById", "assignedAt")
  VALUES (gen_random_uuid(), NEW."id", NEW."assigneeId", NULL, COALESCE(NEW."assignedAt", now()))
  ON CONFLICT ("orderId", "userId") DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "orders_assignee_mirror"
AFTER INSERT OR UPDATE OF "assigneeId" ON "orders"
FOR EACH ROW EXECUTE FUNCTION order_assignee_mirror();
