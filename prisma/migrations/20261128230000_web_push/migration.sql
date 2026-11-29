-- Web Push for closed-tab chat notifications (ADR 0029, T-148).
-- One row per browser: the browser it came from, and when it was last pushed to (rows unused 60 days are removed).
ALTER TABLE "push_subscriptions" ADD COLUMN "userAgent" TEXT;
ALTER TABLE "push_subscriptions" ADD COLUMN "lastUsedAt" TIMESTAMPTZ(3);

-- "Notify me for all group messages" (default off) and "Show message preview" (default on).
ALTER TABLE "users" ADD COLUMN "pushAllGroupMessages" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "users" ADD COLUMN "pushShowPreview" BOOLEAN NOT NULL DEFAULT true;
