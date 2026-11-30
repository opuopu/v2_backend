-- ADR 0037: real-time My Work notifications
ALTER TABLE "users" ADD COLUMN "notifySound" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "users" ADD COLUMN "notifyBrowser" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "work_items" ADD COLUMN "waitingAlertAt" TIMESTAMPTZ(3);

CREATE TABLE "app_settings" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "updatedById" UUID,
    CONSTRAINT "app_settings_pkey" PRIMARY KEY ("key")
);
