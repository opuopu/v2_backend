-- ADR 0060 / T-267: orders and the KAM mirror. Additive only: new enums, enum values, tables, nullable columns.

-- CreateEnum
CREATE TYPE "OpsStage" AS ENUM ('TODO', 'IN_PROGRESS', 'WAITING_ON_SALES', 'QC', 'DELIVERY_REQUESTED', 'DONE');

-- CreateEnum
CREATE TYPE "OrderPriority" AS ENUM ('LOW', 'MEDIUM', 'HIGH');

-- AlterEnum
ALTER TYPE "AuditAction" ADD VALUE 'ORDER_ADD';

-- AlterEnum
ALTER TYPE "AuditEntity" ADD VALUE 'ORDER';

-- AlterEnum (ADR 0060: used from T-270, never in this migration)
ALTER TYPE "WorkEventType" ADD VALUE 'ORDER_ADDED';
ALTER TYPE "WorkEventType" ADD VALUE 'ORDER_DATE_CHANGED';

-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "currentOrderId" UUID;

-- AlterTable
ALTER TABLE "update_meetings" ADD COLUMN     "orderId" UUID;

-- AlterTable
ALTER TABLE "work_events" ADD COLUMN     "orderId" UUID;

-- AlterTable
ALTER TABLE "work_items" ADD COLUMN     "orderId" UUID;

-- CreateTable
CREATE TABLE "orders" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "orderKey" TEXT NOT NULL,
    "orderNumber" TEXT,
    "startDate" DATE,
    "deadlineAt" TIMESTAMPTZ(3),
    "valueCents" BIGINT,
    "instructionUrl" TEXT,
    "deliveredBy" TEXT,
    "deliveredByTeamId" UUID,
    "kamStatus" "ProjectStatus" NOT NULL,
    "opsStage" "OpsStage" NOT NULL DEFAULT 'TODO',
    "stageBeforeWaiting" "OpsStage",
    "assigneeId" UUID,
    "assignedAt" TIMESTAMPTZ(3),
    "priority" "OrderPriority" NOT NULL DEFAULT 'MEDIUM',
    "internalDeadlineAt" TIMESTAMPTZ(3),
    "progress" INTEGER,
    "lastLogAt" TIMESTAMPTZ(3),
    "sourceId" UUID,
    "sheetRow" INTEGER,
    "lastSyncedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kam_rows" (
    "id" UUID NOT NULL,
    "sourceId" UUID NOT NULL,
    "sheetRow" INTEGER NOT NULL,
    "orderKey" TEXT NOT NULL,
    "clientUserId" TEXT NOT NULL,
    "profileName" TEXT NOT NULL,
    "projectKey" TEXT NOT NULL,
    "values" JSONB NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "lastSeenAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "kam_rows_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "orders_projectId_startDate_idx" ON "orders"("projectId", "startDate");

-- CreateIndex
CREATE INDEX "orders_assigneeId_opsStage_idx" ON "orders"("assigneeId", "opsStage");

-- CreateIndex
CREATE INDEX "orders_deliveredByTeamId_opsStage_idx" ON "orders"("deliveredByTeamId", "opsStage");

-- CreateIndex
CREATE INDEX "orders_kamStatus_idx" ON "orders"("kamStatus");

-- CreateIndex
CREATE INDEX "orders_deadlineAt_idx" ON "orders"("deadlineAt");

-- CreateIndex
CREATE UNIQUE INDEX "orders_projectId_orderKey_key" ON "orders"("projectId", "orderKey");

-- CreateIndex
CREATE INDEX "kam_rows_projectKey_idx" ON "kam_rows"("projectKey");

-- CreateIndex
CREATE INDEX "kam_rows_orderKey_idx" ON "kam_rows"("orderKey");

-- CreateIndex
CREATE INDEX "kam_rows_lastSeenAt_idx" ON "kam_rows"("lastSeenAt");

-- CreateIndex
CREATE INDEX "kam_rows_client_trgm" ON "kam_rows" USING GIN ("clientUserId" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "kam_rows_order_trgm" ON "kam_rows" USING GIN ("orderKey" gin_trgm_ops);

-- CreateIndex
CREATE UNIQUE INDEX "kam_rows_sourceId_sheetRow_key" ON "kam_rows"("sourceId", "sheetRow");

-- CreateIndex
CREATE INDEX "work_events_orderId_id_idx" ON "work_events"("orderId", "id");

-- CreateIndex
CREATE INDEX "work_items_orderId_createdAt_id_idx" ON "work_items"("orderId", "createdAt", "id");

-- AddForeignKey
ALTER TABLE "projects" ADD CONSTRAINT "projects_currentOrderId_fkey" FOREIGN KEY ("currentOrderId") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "update_meetings" ADD CONSTRAINT "update_meetings_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_events" ADD CONSTRAINT "work_events_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_deliveredByTeamId_fkey" FOREIGN KEY ("deliveredByTeamId") REFERENCES "org_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_assigneeId_fkey" FOREIGN KEY ("assigneeId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "sheet_sources"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kam_rows" ADD CONSTRAINT "kam_rows_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "sheet_sources"("id") ON DELETE CASCADE ON UPDATE CASCADE;

