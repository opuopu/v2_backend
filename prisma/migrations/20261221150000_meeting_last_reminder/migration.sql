-- ADR 0103: a second meeting reminder, 10 minutes before.
ALTER TABLE "update_meetings" ADD COLUMN "lastReminderSentAt" TIMESTAMPTZ(3);
