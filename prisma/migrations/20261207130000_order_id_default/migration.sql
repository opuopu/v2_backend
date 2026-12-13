-- T-270 / ADR 0060 §2.5: every new work item, work event and project meeting stores the project's current order
-- when it is written. A row that names its own order keeps it; thread meetings (no project) stay without one.
-- Additive only: two functions and three triggers, no table or data change.

CREATE OR REPLACE FUNCTION set_current_order_id() RETURNS trigger AS $$
BEGIN
  IF NEW."orderId" IS NULL AND NEW."projectId" IS NOT NULL THEN
    SELECT p."currentOrderId" INTO NEW."orderId" FROM "projects" p WHERE p."id" = NEW."projectId";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER work_items_set_order_id
  BEFORE INSERT ON "work_items"
  FOR EACH ROW EXECUTE FUNCTION set_current_order_id();

CREATE TRIGGER work_events_set_order_id
  BEFORE INSERT ON "work_events"
  FOR EACH ROW EXECUTE FUNCTION set_current_order_id();

CREATE TRIGGER update_meetings_set_order_id
  BEFORE INSERT ON "update_meetings"
  FOR EACH ROW EXECUTE FUNCTION set_current_order_id();
