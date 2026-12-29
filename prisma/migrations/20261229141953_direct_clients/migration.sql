-- CreateEnum
CREATE TYPE "dc_status" AS ENUM ('UNASSIGNED', 'ACTIVE', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "dc_reachability" AS ENUM ('UNKNOWN', 'WAITING', 'DELIVERED', 'VERIFIED', 'UNREACHABLE');

-- CreateEnum
CREATE TYPE "dc_side" AS ENUM ('OPERATION', 'SALES');

-- CreateEnum
CREATE TYPE "dc_member_source" AS ENUM ('AUTO', 'MANUAL');

-- CreateEnum
CREATE TYPE "dc_member_reason" AS ENUM ('OPS_MANAGER', 'TEAM_LEADER', 'SALES_LEADER', 'TEAM_MEMBER', 'OTHER_TEAM', 'SALES_MEMBER');

-- CreateEnum
CREATE TYPE "dc_direction" AS ENUM ('IN', 'OUT');

-- CreateEnum
CREATE TYPE "dc_message_kind" AS ENUM ('TEXT', 'FILE', 'TEMPLATE', 'AUTO_REPLY', 'SYSTEM');

-- CreateEnum
CREATE TYPE "dc_send_status" AS ENUM ('QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED');

-- CreateEnum
CREATE TYPE "dc_attachment_state" AS ENUM ('READY', 'PENDING', 'FAILED');

-- CreateTable
CREATE TABLE "dc_clients" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "whatsappNumber" TEXT NOT NULL,
    "countryCode" TEXT,
    "projectName" TEXT,
    "opsManagerId" UUID,
    "teamId" UUID,
    "salesTeamId" UUID,
    "status" "dc_status" NOT NULL DEFAULT 'ACTIVE',
    "reachability" "dc_reachability" NOT NULL DEFAULT 'UNKNOWN',
    "optedOut" BOOLEAN NOT NULL DEFAULT false,
    "waProfileName" TEXT,
    "createdById" UUID,
    "lastClientMessageAt" TIMESTAMPTZ(3),
    "lastOurReplyAt" TIMESTAMPTZ(3),
    "lastAutoReplyAt" TIMESTAMPTZ(3),
    "lastMessageId" BIGINT,
    "lastMessageAt" TIMESTAMPTZ(3),
    "archivedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "dc_clients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dc_members" (
    "id" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "side" "dc_side" NOT NULL,
    "source" "dc_member_source" NOT NULL,
    "reason" "dc_member_reason" NOT NULL,
    "lastReadMessageId" BIGINT,
    "unreadCount" INTEGER NOT NULL DEFAULT 0,
    "addedById" UUID,
    "joinedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leftAt" TIMESTAMPTZ(3),

    CONSTRAINT "dc_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dc_messages" (
    "id" BIGSERIAL NOT NULL,
    "clientId" UUID NOT NULL,
    "direction" "dc_direction" NOT NULL,
    "kind" "dc_message_kind" NOT NULL,
    "senderId" UUID,
    "body" TEXT,
    "replyToId" BIGINT,
    "waMessageId" TEXT,
    "contextWaId" TEXT,
    "sendStatus" "dc_send_status",
    "failCode" INTEGER,
    "failReason" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "templateName" TEXT,
    "templateLanguage" TEXT,
    "templateVars" JSONB,
    "clientKey" TEXT,
    "clientEditedAt" TIMESTAMPTZ(3),
    "originalBody" TEXT,
    "clientDeletedAt" TIMESTAMPTZ(3),
    "statusAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dc_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dc_attachments" (
    "id" UUID NOT NULL,
    "messageId" BIGINT NOT NULL,
    "storageKey" TEXT,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "waMediaId" TEXT,
    "state" "dc_attachment_state" NOT NULL DEFAULT 'READY',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dc_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dc_access" (
    "userId" UUID NOT NULL,
    "useChats" BOOLEAN NOT NULL,
    "manageClients" BOOLEAN NOT NULL,
    "automation" BOOLEAN NOT NULL,
    "updatedById" UUID,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "dc_access_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "dc_settings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "reminders" JSONB NOT NULL DEFAULT '[]',
    "autoReplyEnabled" BOOLEAN NOT NULL DEFAULT false,
    "autoReplyText" TEXT NOT NULL DEFAULT '',
    "restartTemplateId" UUID,
    "updatedById" UUID,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "dc_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dc_audit_logs" (
    "id" BIGSERIAL NOT NULL,
    "clientId" UUID,
    "action" TEXT NOT NULL,
    "actorId" UUID,
    "changes" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dc_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wa_config" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "accessTokenEnc" TEXT,
    "appSecretEnc" TEXT,
    "verifyTokenEnc" TEXT,
    "accessTokenLast4" TEXT,
    "appSecretLast4" TEXT,
    "verifyTokenLast4" TEXT,
    "phoneNumberId" TEXT,
    "wabaId" TEXT,
    "displayNumber" TEXT,
    "lastCheckAt" TIMESTAMPTZ(3),
    "lastCheckOk" BOOLEAN,
    "lastCheckError" TEXT,
    "updatedById" UUID,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "wa_config_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wa_templates" (
    "id" UUID NOT NULL,
    "metaId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "language" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "variables" JSONB NOT NULL DEFAULT '[]',
    "syncedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "wa_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wa_webhook_events" (
    "id" BIGSERIAL NOT NULL,
    "payload" JSONB NOT NULL,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,

    CONSTRAINT "wa_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "dc_clients_whatsappNumber_key" ON "dc_clients"("whatsappNumber");

-- CreateIndex
CREATE INDEX "dc_clients_status_idx" ON "dc_clients"("status");

-- CreateIndex
CREATE INDEX "dc_clients_opsManagerId_idx" ON "dc_clients"("opsManagerId");

-- CreateIndex
CREATE INDEX "dc_clients_teamId_idx" ON "dc_clients"("teamId");

-- CreateIndex
CREATE INDEX "dc_clients_salesTeamId_idx" ON "dc_clients"("salesTeamId");

-- CreateIndex
CREATE INDEX "dc_clients_lastMessageAt_idx" ON "dc_clients"("lastMessageAt" DESC);

-- CreateIndex
CREATE INDEX "dc_members_userId_leftAt_idx" ON "dc_members"("userId", "leftAt");

-- CreateIndex
CREATE UNIQUE INDEX "dc_members_clientId_userId_key" ON "dc_members"("clientId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "dc_messages_waMessageId_key" ON "dc_messages"("waMessageId");

-- CreateIndex
CREATE INDEX "dc_messages_clientId_id_idx" ON "dc_messages"("clientId", "id" DESC);

-- CreateIndex
CREATE INDEX "dc_messages_sendStatus_createdAt_idx" ON "dc_messages"("sendStatus", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "dc_messages_senderId_clientKey_key" ON "dc_messages"("senderId", "clientKey");

-- CreateIndex
CREATE INDEX "dc_attachments_messageId_idx" ON "dc_attachments"("messageId");

-- CreateIndex
CREATE INDEX "dc_audit_logs_clientId_id_idx" ON "dc_audit_logs"("clientId", "id");

-- CreateIndex
CREATE INDEX "dc_audit_logs_createdAt_idx" ON "dc_audit_logs"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "wa_templates_name_language_key" ON "wa_templates"("name", "language");

-- CreateIndex
CREATE INDEX "wa_webhook_events_processedAt_receivedAt_idx" ON "wa_webhook_events"("processedAt", "receivedAt");

-- AddForeignKey
ALTER TABLE "dc_clients" ADD CONSTRAINT "dc_clients_opsManagerId_fkey" FOREIGN KEY ("opsManagerId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_clients" ADD CONSTRAINT "dc_clients_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "org_units"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_clients" ADD CONSTRAINT "dc_clients_salesTeamId_fkey" FOREIGN KEY ("salesTeamId") REFERENCES "org_units"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_clients" ADD CONSTRAINT "dc_clients_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_members" ADD CONSTRAINT "dc_members_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "dc_clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_members" ADD CONSTRAINT "dc_members_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_members" ADD CONSTRAINT "dc_members_addedById_fkey" FOREIGN KEY ("addedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_messages" ADD CONSTRAINT "dc_messages_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "dc_clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_messages" ADD CONSTRAINT "dc_messages_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_messages" ADD CONSTRAINT "dc_messages_replyToId_fkey" FOREIGN KEY ("replyToId") REFERENCES "dc_messages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_attachments" ADD CONSTRAINT "dc_attachments_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "dc_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_access" ADD CONSTRAINT "dc_access_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_access" ADD CONSTRAINT "dc_access_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_settings" ADD CONSTRAINT "dc_settings_restartTemplateId_fkey" FOREIGN KEY ("restartTemplateId") REFERENCES "wa_templates"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_settings" ADD CONSTRAINT "dc_settings_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_audit_logs" ADD CONSTRAINT "dc_audit_logs_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "dc_clients"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dc_audit_logs" ADD CONSTRAINT "dc_audit_logs_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wa_config" ADD CONSTRAINT "wa_config_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
