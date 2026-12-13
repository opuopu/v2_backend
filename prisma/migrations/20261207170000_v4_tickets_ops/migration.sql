-- ADR 0060 / T-288: tickets and Ops. Additive only: two new enums, five new tables, two nullable columns.

-- CreateEnum
CREATE TYPE "TicketType" AS ENUM ('REQUEST_INFO', 'CLIENT_ISSUE', 'REQUEST_DELIVERY', 'CLIENT_WANTS_UPDATE', 'NEW_ORDER_UNASSIGNED', 'QC_WAITING', 'NO_DAILY_LOG', 'CLIENT_UPDATE_DUE');

-- CreateEnum
CREATE TYPE "TicketStatus" AS ENUM ('OPEN', 'CLOSED');

-- AlterTable
ALTER TABLE "profiles" ADD COLUMN     "defaultOpsTeamId" UUID;

-- AlterTable
ALTER TABLE "work_items" ADD COLUMN     "progress" INTEGER;

-- CreateTable
CREATE TABLE "tickets" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "orderId" UUID,
    "itemId" UUID,
    "type" "TicketType" NOT NULL,
    "ownerSide" "UpdateSide" NOT NULL,
    "profileId" UUID,
    "status" "TicketStatus" NOT NULL DEFAULT 'OPEN',
    "openedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "openedById" UUID,
    "dueAt" TIMESTAMPTZ(3),
    "closedAt" TIMESTAMPTZ(3),
    "closedById" UUID,

    CONSTRAINT "tickets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ticket_steps" (
    "id" UUID NOT NULL,
    "ticketId" UUID NOT NULL,
    "step" TEXT NOT NULL,
    "firedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "meta" JSONB,

    CONSTRAINT "ticket_steps_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "project_helpers" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "addedById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "project_helpers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lead_backups" (
    "id" UUID NOT NULL,
    "teamId" UUID NOT NULL,
    "leadId" UUID NOT NULL,
    "backupUserId" UUID NOT NULL,
    "awayFrom" DATE NOT NULL,
    "awayTo" DATE NOT NULL,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lead_backups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ops_off_days" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "day" DATE NOT NULL,
    "setById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ops_off_days_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "tickets_status_dueAt_idx" ON "tickets"("status", "dueAt");

-- CreateIndex
CREATE INDEX "tickets_profileId_status_idx" ON "tickets"("profileId", "status");

-- CreateIndex
CREATE INDEX "tickets_orderId_status_idx" ON "tickets"("orderId", "status");

-- CreateIndex
CREATE INDEX "tickets_projectId_status_idx" ON "tickets"("projectId", "status");

-- CreateIndex
CREATE INDEX "tickets_itemId_idx" ON "tickets"("itemId");

-- CreateIndex
CREATE UNIQUE INDEX "ticket_steps_ticketId_step_key" ON "ticket_steps"("ticketId", "step");

-- CreateIndex
CREATE INDEX "project_helpers_userId_idx" ON "project_helpers"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "project_helpers_projectId_userId_key" ON "project_helpers"("projectId", "userId");

-- CreateIndex
CREATE INDEX "lead_backups_teamId_awayFrom_awayTo_idx" ON "lead_backups"("teamId", "awayFrom", "awayTo");

-- CreateIndex
CREATE UNIQUE INDEX "ops_off_days_userId_day_key" ON "ops_off_days"("userId", "day");

-- CreateIndex
CREATE INDEX "profiles_defaultOpsTeamId_idx" ON "profiles"("defaultOpsTeamId");

-- AddForeignKey
ALTER TABLE "profiles" ADD CONSTRAINT "profiles_defaultOpsTeamId_fkey" FOREIGN KEY ("defaultOpsTeamId") REFERENCES "org_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "work_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_openedById_fkey" FOREIGN KEY ("openedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_closedById_fkey" FOREIGN KEY ("closedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_steps" ADD CONSTRAINT "ticket_steps_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_helpers" ADD CONSTRAINT "project_helpers_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_helpers" ADD CONSTRAINT "project_helpers_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_helpers" ADD CONSTRAINT "project_helpers_addedById_fkey" FOREIGN KEY ("addedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_backups" ADD CONSTRAINT "lead_backups_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "org_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_backups" ADD CONSTRAINT "lead_backups_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_backups" ADD CONSTRAINT "lead_backups_backupUserId_fkey" FOREIGN KEY ("backupUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_backups" ADD CONSTRAINT "lead_backups_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ops_off_days" ADD CONSTRAINT "ops_off_days_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ops_off_days" ADD CONSTRAINT "ops_off_days_setById_fkey" FOREIGN KEY ("setById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- One open system ticket per order and type (ADR 0060 §6; Prisma cannot express a partial index).
CREATE UNIQUE INDEX "tickets_one_open_system_per_order"
  ON "tickets" ("orderId", "type")
  WHERE "status" = 'OPEN'
    AND "type" IN ('NEW_ORDER_UNASSIGNED', 'QC_WAITING', 'NO_DAILY_LOG', 'CLIENT_UPDATE_DUE');
