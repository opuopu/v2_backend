-- ADR 0059: a work update is an Update, a Draft or a Delivery. Existing rows read UPDATE through the default.
CREATE TYPE "WorkUpdateType" AS ENUM ('UPDATE', 'DRAFT', 'DELIVERY');
ALTER TABLE "work_items" ADD COLUMN "updateType" "WorkUpdateType" NOT NULL DEFAULT 'UPDATE';
