-- ADR 0140: undo 20261229141953_direct_clients. Drops only the objects that migration created (dc_* and wa_*).
-- Run by hand (psql -f down.sql), then delete the row for this migration from "_prisma_migrations".
-- destructive-migration-approved: rollback of the Direct Clients tables only; no existing table is touched

DROP TABLE IF EXISTS "dc_attachments";
DROP TABLE IF EXISTS "dc_messages";
DROP TABLE IF EXISTS "dc_members";
DROP TABLE IF EXISTS "dc_audit_logs";
DROP TABLE IF EXISTS "dc_access";
DROP TABLE IF EXISTS "dc_settings";
DROP TABLE IF EXISTS "dc_clients";
DROP TABLE IF EXISTS "wa_templates";
DROP TABLE IF EXISTS "wa_config";
DROP TABLE IF EXISTS "wa_webhook_events";

DROP TYPE IF EXISTS "dc_attachment_state";
DROP TYPE IF EXISTS "dc_send_status";
DROP TYPE IF EXISTS "dc_message_kind";
DROP TYPE IF EXISTS "dc_direction";
DROP TYPE IF EXISTS "dc_member_reason";
DROP TYPE IF EXISTS "dc_member_source";
DROP TYPE IF EXISTS "dc_side";
DROP TYPE IF EXISTS "dc_reachability";
DROP TYPE IF EXISTS "dc_status";
