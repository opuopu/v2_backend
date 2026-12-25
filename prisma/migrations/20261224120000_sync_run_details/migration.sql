-- ADR 0118: what a run imported (new threads, orders joined, skipped orders and why). Additive; old rows stay null.
ALTER TABLE "sync_runs" ADD COLUMN "details" JSONB;
