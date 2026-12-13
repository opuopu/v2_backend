-- T-338 / ADR 0072: a message held for QC (PENDING or FAILED) has no status until QC passes.
ALTER TABLE "work_items" DROP CONSTRAINT "work_items_status_by_kind";
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_status_by_kind"
  CHECK (("kind" = 'QUICK_UPDATE' OR COALESCE("qcState" IN ('PENDING', 'FAILED'), false)) = ("status" IS NULL));
