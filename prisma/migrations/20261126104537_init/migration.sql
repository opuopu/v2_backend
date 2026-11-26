-- CreateEnum
CREATE TYPE "SystemRole" AS ENUM ('SUPER_ADMIN', 'VIEWER', 'USER');

-- CreateEnum
CREATE TYPE "AccountStatus" AS ENUM ('INVITED', 'ACTIVE', 'BLOCKED');

-- CreateEnum
CREATE TYPE "UnitType" AS ENUM ('DEPARTMENT', 'SERVICE_LINE', 'TEAM');

-- CreateEnum
CREATE TYPE "DepartmentKind" AS ENUM ('SALES', 'OPERATION');

-- CreateEnum
CREATE TYPE "Position" AS ENUM ('HEAD', 'DEPUTY', 'MEMBER');

-- CreateEnum
CREATE TYPE "AuthTokenKind" AS ENUM ('INVITE', 'PASSWORD_RESET', 'EMAIL_CHANGE');

-- CreateEnum
CREATE TYPE "ToolPermission" AS ENUM ('UPDATE_SHEET_CREATE', 'UPDATE_SHEET_TL_CHECK', 'UPDATE_SHEET_DONE', 'ISSUE_CREATE', 'ISSUE_UPDATE', 'ANNOUNCEMENT_CREATE');

-- CreateEnum
CREATE TYPE "ProjectStatus" AS ENUM ('NRA', 'WIP', 'DELIVERED', 'REVISION', 'ISSUES', 'CANCELLED');

-- CreateEnum
CREATE TYPE "IssueStatus" AS ENUM ('OPEN', 'WIP', 'RESOLVED', 'CANCELLED', 'DISPUTE');

-- CreateEnum
CREATE TYPE "SyncIssueReason" AS ENUM ('DUPLICATE_ORDER_NUMBER', 'UNKNOWN_TEAM', 'UNKNOWN_EMPLOYEE', 'MISSING_REQUIRED_VALUE', 'BAD_VALUE');

-- CreateEnum
CREATE TYPE "Shift" AS ENUM ('MORNING', 'EVENING', 'NIGHT');

-- CreateEnum
CREATE TYPE "ConversationType" AS ENUM ('GROUP', 'DIRECT', 'PROJECT');

-- CreateEnum
CREATE TYPE "ChatRole" AS ENUM ('OWNER', 'ADMIN', 'MEMBER');

-- CreateEnum
CREATE TYPE "MessageType" AS ENUM ('TEXT', 'FILE', 'SYSTEM');

-- CreateEnum
CREATE TYPE "AiFeedback" AS ENUM ('HELPFUL', 'WRONG');

-- CreateEnum
CREATE TYPE "UpdateTo" AS ENUM ('ORDER_PAGE_UPDATE', 'INBOX_PAGE_UPDATE', 'DELIVERY', 'INBOX_AND_ORDER_PAGE_UPDATE', 'UPWORK_INBOX', 'REVIEW_RESPONSE', 'FIVERR_SUPPORT_REPLY', 'SPECIAL_ORDER_DELIVERY');

-- CreateEnum
CREATE TYPE "UpdateActivityType" AS ENUM ('COMMENT', 'ENTRY_CREATED', 'ENTRY_UPDATED', 'TL_CHECKED', 'TL_UNCHECKED', 'MARKED_AS_SENT', 'SALES_NOTE_ADDED', 'OP_COMMENT_ADDED');

-- CreateEnum
CREATE TYPE "RiskLevel" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL');

-- CreateEnum
CREATE TYPE "IssueActivityType" AS ENUM ('COMMENT', 'STATUS_CHANGE', 'TEAM_ASSIGNED', 'ISSUE_UPDATED', 'ISSUE_CREATED');

-- CreateEnum
CREATE TYPE "QueueStatus" AS ENUM ('REQUESTED', 'GIVEN');

-- CreateEnum
CREATE TYPE "ComplaintPriority" AS ENUM ('LOW', 'MEDIUM', 'HIGH');

-- CreateEnum
CREATE TYPE "ComplaintStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'RESOLVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "AuditEntity" AS ENUM ('USER', 'ORG_UNIT', 'MEMBERSHIP', 'DESIGNATION', 'TOOL_PERMISSION', 'PROFILE', 'PROJECT', 'SHEET_SOURCE', 'TEAM_ALIAS', 'PROJECT_ASSIGNEE', 'UPDATE_SHEET', 'ISSUE', 'QUEUE', 'COMPLAINT');

-- CreateEnum
CREATE TYPE "AuditAction" AS ENUM ('CREATE', 'UPDATE', 'DELETE', 'RESTORE', 'STATUS_CHANGE', 'BLOCK', 'UNBLOCK', 'RESOLVE');

-- CreateEnum
CREATE TYPE "UpdateRequestStatus" AS ENUM ('OPEN', 'ANSWERED');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "legacyId" TEXT,
    "employeeId" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,
    "designationId" UUID,
    "email" TEXT NOT NULL,
    "passwordHash" TEXT,
    "emailVerifiedAt" TIMESTAMPTZ(3),
    "systemRole" "SystemRole" NOT NULL DEFAULT 'USER',
    "accountStatus" "AccountStatus" NOT NULL DEFAULT 'INVITED',
    "sessionVersion" INTEGER NOT NULL DEFAULT 0,
    "deletedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "org_units" (
    "id" UUID NOT NULL,
    "legacyId" TEXT,
    "name" TEXT NOT NULL,
    "type" "UnitType" NOT NULL,
    "departmentKind" "DepartmentKind",
    "parentId" UUID,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "org_units_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memberships" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "unitId" UUID NOT NULL,
    "position" "Position" NOT NULL DEFAULT 'MEMBER',
    "addedById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "memberships_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "designations" (
    "id" UUID NOT NULL,
    "legacyId" TEXT,
    "name" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "designations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth_tokens" (
    "id" UUID NOT NULL,
    "kind" "AuthTokenKind" NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "userId" UUID NOT NULL,
    "newEmail" TEXT,
    "unitId" UUID,
    "designationId" UUID,
    "position" "Position",
    "createdById" UUID,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "usedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "auth_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_tool_permissions" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "permission" "ToolPermission" NOT NULL,
    "grantedById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_tool_permissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "profiles" (
    "id" UUID NOT NULL,
    "legacyId" TEXT,
    "name" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sheet_sources" (
    "id" UUID NOT NULL,
    "month" DATE NOT NULL,
    "spreadsheetId" TEXT NOT NULL,
    "tabName" TEXT NOT NULL,
    "isCurrent" BOOLEAN NOT NULL DEFAULT false,
    "lastSyncAt" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "sheet_sources_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "team_aliases" (
    "id" UUID NOT NULL,
    "text" TEXT NOT NULL,
    "teamId" UUID NOT NULL,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "team_aliases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "projects" (
    "id" UUID NOT NULL,
    "orderNumber" TEXT NOT NULL,
    "sourceId" UUID NOT NULL,
    "sheetRow" INTEGER,
    "rowHash" TEXT NOT NULL,
    "salesPersonId" UUID NOT NULL,
    "salesTeamText" TEXT,
    "orderDate" DATE NOT NULL,
    "profileName" TEXT NOT NULL,
    "profileId" UUID,
    "clientUserId" TEXT NOT NULL,
    "orderLink" TEXT,
    "instructionUrl" TEXT,
    "category" TEXT,
    "deliveredBy" TEXT NOT NULL,
    "teamId" UUID NOT NULL,
    "serviceLineId" UUID NOT NULL,
    "status" "ProjectStatus" NOT NULL,
    "valueCents" BIGINT,
    "deadlineAt" TIMESTAMPTZ(3),
    "lastSyncedAt" TIMESTAMPTZ(3) NOT NULL,
    "notInSheetAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "projects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "project_assignees" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "assignedById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "project_assignees_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sync_issues" (
    "id" UUID NOT NULL,
    "sourceId" UUID NOT NULL,
    "sheetRow" INTEGER NOT NULL,
    "orderNumber" TEXT,
    "reason" "SyncIssueReason" NOT NULL,
    "detail" TEXT,
    "rawRow" JSONB NOT NULL,
    "firstSeenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMPTZ(3),

    CONSTRAINT "sync_issues_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "issue_entries" (
    "id" UUID NOT NULL,
    "legacyId" TEXT,
    "orderNumber" TEXT NOT NULL,
    "projectId" UUID,
    "sbu" TEXT,
    "profileName" TEXT,
    "clientName" TEXT NOT NULL,
    "category" TEXT,
    "screenshotUrl" TEXT,
    "instructionUrl" TEXT,
    "documentUrl" TEXT,
    "valueCents" BIGINT,
    "deadlineAt" TIMESTAMPTZ(3),
    "summary" TEXT NOT NULL,
    "pmAction" TEXT,
    "status" "IssueStatus" NOT NULL DEFAULT 'OPEN',
    "riskLevel" "RiskLevel" NOT NULL DEFAULT 'LOW',
    "serviceLineId" UUID NOT NULL,
    "teamId" UUID,
    "createdById" UUID NOT NULL,
    "statusChangedAt" TIMESTAMPTZ(3),
    "statusChangedById" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "issue_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "issue_activities" (
    "id" BIGSERIAL NOT NULL,
    "issueId" UUID NOT NULL,
    "type" "IssueActivityType" NOT NULL,
    "note" TEXT,
    "meta" JSONB,
    "actorId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "issue_activities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "saved_views" (
    "id" UUID NOT NULL,
    "ownerId" UUID NOT NULL,
    "page" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "definition" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "saved_views_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conversations" (
    "id" UUID NOT NULL,
    "type" "ConversationType" NOT NULL DEFAULT 'GROUP',
    "name" TEXT,
    "avatarKey" TEXT,
    "projectId" UUID,
    "createdById" UUID NOT NULL,
    "lastMessageId" BIGINT,
    "lastMessageAt" TIMESTAMPTZ(3),
    "isArchived" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conversation_members" (
    "id" UUID NOT NULL,
    "conversationId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "role" "ChatRole" NOT NULL DEFAULT 'MEMBER',
    "lastReadMessageId" BIGINT,
    "unreadCount" INTEGER NOT NULL DEFAULT 0,
    "mutedUntil" TIMESTAMPTZ(3),
    "addedById" UUID,
    "joinedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leftAt" TIMESTAMPTZ(3),

    CONSTRAINT "conversation_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "messages" (
    "id" BIGSERIAL NOT NULL,
    "conversationId" UUID NOT NULL,
    "senderId" UUID NOT NULL,
    "type" "MessageType" NOT NULL DEFAULT 'TEXT',
    "body" TEXT,
    "replyToId" BIGINT,
    "mentionIds" UUID[],
    "clientId" TEXT NOT NULL,
    "editedAt" TIMESTAMPTZ(3),
    "deletedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "message_attachments" (
    "id" UUID NOT NULL,
    "messageId" BIGINT NOT NULL,
    "fileKey" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "message_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_questions" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "projectId" UUID,
    "question" TEXT NOT NULL,
    "answer" TEXT,
    "sources" JSONB,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "latencyMs" INTEGER,
    "error" TEXT,
    "feedback" "AiFeedback",
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_questions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "update_sheet_entries" (
    "id" UUID NOT NULL,
    "legacyId" TEXT,
    "clientName" TEXT NOT NULL,
    "orderNumber" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "attachments" TEXT,
    "opsComment" TEXT,
    "salesComment" TEXT,
    "updateTo" "UpdateTo" NOT NULL,
    "reference" TEXT,
    "profileId" UUID NOT NULL,
    "teamId" UUID,
    "serviceLineId" UUID,
    "createdById" UUID NOT NULL,
    "editedAt" TIMESTAMPTZ(3),
    "tlCheckedById" UUID,
    "tlCheckedAt" TIMESTAMPTZ(3),
    "doneById" UUID,
    "sentAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "update_sheet_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "update_activities" (
    "id" BIGSERIAL NOT NULL,
    "entryId" UUID NOT NULL,
    "type" "UpdateActivityType" NOT NULL,
    "content" TEXT,
    "meta" JSONB,
    "actorId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "update_activities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "station_updates" (
    "id" UUID NOT NULL,
    "shift" "Shift" NOT NULL,
    "title" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "station_updates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "station_assignments" (
    "id" UUID NOT NULL,
    "stationId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "station_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "station_assignment_profiles" (
    "id" UUID NOT NULL,
    "assignmentId" UUID NOT NULL,
    "profileId" UUID NOT NULL,

    CONSTRAINT "station_assignment_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "queues" (
    "id" UUID NOT NULL,
    "queueKey" TEXT NOT NULL,
    "clientName" TEXT NOT NULL,
    "orderNumber" TEXT,
    "message" TEXT NOT NULL,
    "status" "QueueStatus" NOT NULL DEFAULT 'REQUESTED',
    "profileId" UUID NOT NULL,
    "serviceLineId" UUID,
    "requestedById" UUID NOT NULL,
    "assignedToId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "queues_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "queue_links" (
    "id" UUID NOT NULL,
    "queueId" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "queue_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "complaints" (
    "id" UUID NOT NULL,
    "legacyId" TEXT,
    "uniqueId" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "priority" "ComplaintPriority" NOT NULL,
    "status" "ComplaintStatus" NOT NULL DEFAULT 'OPEN',
    "supportingDocs" TEXT[],
    "creatorId" UUID NOT NULL,
    "resolvedById" UUID,
    "resolvedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "complaints_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "complaint_managers" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "complaint_managers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" BIGSERIAL NOT NULL,
    "entity" "AuditEntity" NOT NULL,
    "entityId" TEXT NOT NULL,
    "action" "AuditAction" NOT NULL,
    "actorId" UUID,
    "changes" JSONB,
    "meta" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" BIGSERIAL NOT NULL,
    "recipientId" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "readAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "update_requests" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "requesterId" UUID NOT NULL,
    "status" "UpdateRequestStatus" NOT NULL DEFAULT 'OPEN',
    "reply" TEXT,
    "repliedById" UUID,
    "repliedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "update_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "push_subscriptions" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "endpoint" TEXT NOT NULL,
    "p256dh" TEXT NOT NULL,
    "auth" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "push_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "announcements" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "announcements_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_legacyId_key" ON "users"("legacyId");

-- CreateIndex
CREATE UNIQUE INDEX "users_employeeId_key" ON "users"("employeeId");

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE INDEX "users_accountStatus_idx" ON "users"("accountStatus");

-- CreateIndex
CREATE UNIQUE INDEX "org_units_legacyId_key" ON "org_units"("legacyId");

-- CreateIndex
CREATE UNIQUE INDEX "org_units_departmentKind_key" ON "org_units"("departmentKind");

-- CreateIndex
CREATE INDEX "org_units_type_idx" ON "org_units"("type");

-- CreateIndex
CREATE UNIQUE INDEX "org_units_parentId_name_key" ON "org_units"("parentId", "name");

-- CreateIndex
CREATE INDEX "memberships_unitId_position_idx" ON "memberships"("unitId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "memberships_userId_unitId_key" ON "memberships"("userId", "unitId");

-- CreateIndex
CREATE UNIQUE INDEX "designations_legacyId_key" ON "designations"("legacyId");

-- CreateIndex
CREATE UNIQUE INDEX "designations_name_key" ON "designations"("name");

-- CreateIndex
CREATE UNIQUE INDEX "auth_tokens_tokenHash_key" ON "auth_tokens"("tokenHash");

-- CreateIndex
CREATE INDEX "auth_tokens_userId_kind_idx" ON "auth_tokens"("userId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "user_tool_permissions_userId_permission_key" ON "user_tool_permissions"("userId", "permission");

-- CreateIndex
CREATE UNIQUE INDEX "profiles_legacyId_key" ON "profiles"("legacyId");

-- CreateIndex
CREATE UNIQUE INDEX "profiles_name_key" ON "profiles"("name");

-- CreateIndex
CREATE UNIQUE INDEX "sheet_sources_month_key" ON "sheet_sources"("month");

-- CreateIndex
CREATE UNIQUE INDEX "team_aliases_text_key" ON "team_aliases"("text");

-- CreateIndex
CREATE INDEX "team_aliases_teamId_idx" ON "team_aliases"("teamId");

-- CreateIndex
CREATE UNIQUE INDEX "projects_orderNumber_key" ON "projects"("orderNumber");

-- CreateIndex
CREATE INDEX "projects_sourceId_status_idx" ON "projects"("sourceId", "status");

-- CreateIndex
CREATE INDEX "projects_teamId_status_idx" ON "projects"("teamId", "status");

-- CreateIndex
CREATE INDEX "projects_serviceLineId_status_idx" ON "projects"("serviceLineId", "status");

-- CreateIndex
CREATE INDEX "projects_salesPersonId_idx" ON "projects"("salesPersonId");

-- CreateIndex
CREATE INDEX "projects_deadlineAt_idx" ON "projects"("deadlineAt");

-- CreateIndex
CREATE INDEX "project_assignees_userId_idx" ON "project_assignees"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "project_assignees_projectId_userId_key" ON "project_assignees"("projectId", "userId");

-- CreateIndex
CREATE INDEX "sync_issues_sourceId_resolvedAt_idx" ON "sync_issues"("sourceId", "resolvedAt");

-- CreateIndex
CREATE UNIQUE INDEX "sync_issues_sourceId_sheetRow_reason_key" ON "sync_issues"("sourceId", "sheetRow", "reason");

-- CreateIndex
CREATE UNIQUE INDEX "issue_entries_legacyId_key" ON "issue_entries"("legacyId");

-- CreateIndex
CREATE INDEX "issue_entries_status_createdAt_idx" ON "issue_entries"("status", "createdAt");

-- CreateIndex
CREATE INDEX "issue_entries_serviceLineId_status_idx" ON "issue_entries"("serviceLineId", "status");

-- CreateIndex
CREATE INDEX "issue_entries_teamId_status_idx" ON "issue_entries"("teamId", "status");

-- CreateIndex
CREATE INDEX "issue_entries_projectId_idx" ON "issue_entries"("projectId");

-- CreateIndex
CREATE INDEX "issue_entries_orderNumber_idx" ON "issue_entries"("orderNumber");

-- CreateIndex
CREATE INDEX "issue_activities_issueId_id_idx" ON "issue_activities"("issueId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "saved_views_ownerId_page_name_key" ON "saved_views"("ownerId", "page", "name");

-- CreateIndex
CREATE UNIQUE INDEX "conversations_projectId_key" ON "conversations"("projectId");

-- CreateIndex
CREATE INDEX "conversation_members_userId_leftAt_idx" ON "conversation_members"("userId", "leftAt");

-- CreateIndex
CREATE UNIQUE INDEX "conversation_members_conversationId_userId_key" ON "conversation_members"("conversationId", "userId");

-- CreateIndex
CREATE INDEX "messages_conversationId_id_idx" ON "messages"("conversationId", "id" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "messages_senderId_clientId_key" ON "messages"("senderId", "clientId");

-- CreateIndex
CREATE INDEX "message_attachments_messageId_idx" ON "message_attachments"("messageId");

-- CreateIndex
CREATE INDEX "ai_questions_userId_createdAt_idx" ON "ai_questions"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "ai_questions_projectId_idx" ON "ai_questions"("projectId");

-- CreateIndex
CREATE UNIQUE INDEX "update_sheet_entries_legacyId_key" ON "update_sheet_entries"("legacyId");

-- CreateIndex
CREATE INDEX "update_sheet_entries_createdAt_idx" ON "update_sheet_entries"("createdAt");

-- CreateIndex
CREATE INDEX "update_sheet_entries_profileId_createdAt_idx" ON "update_sheet_entries"("profileId", "createdAt");

-- CreateIndex
CREATE INDEX "update_sheet_entries_orderNumber_idx" ON "update_sheet_entries"("orderNumber");

-- CreateIndex
CREATE INDEX "update_activities_entryId_id_idx" ON "update_activities"("entryId", "id");

-- CreateIndex
CREATE INDEX "station_assignments_userId_idx" ON "station_assignments"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "station_assignments_stationId_userId_key" ON "station_assignments"("stationId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "station_assignment_profiles_assignmentId_profileId_key" ON "station_assignment_profiles"("assignmentId", "profileId");

-- CreateIndex
CREATE UNIQUE INDEX "queues_queueKey_key" ON "queues"("queueKey");

-- CreateIndex
CREATE INDEX "queues_status_updatedAt_idx" ON "queues"("status", "updatedAt");

-- CreateIndex
CREATE INDEX "queues_requestedById_idx" ON "queues"("requestedById");

-- CreateIndex
CREATE INDEX "queues_assignedToId_idx" ON "queues"("assignedToId");

-- CreateIndex
CREATE INDEX "queue_links_queueId_idx" ON "queue_links"("queueId");

-- CreateIndex
CREATE UNIQUE INDEX "complaints_legacyId_key" ON "complaints"("legacyId");

-- CreateIndex
CREATE UNIQUE INDEX "complaints_uniqueId_key" ON "complaints"("uniqueId");

-- CreateIndex
CREATE INDEX "complaints_creatorId_createdAt_idx" ON "complaints"("creatorId", "createdAt");

-- CreateIndex
CREATE INDEX "complaints_status_createdAt_idx" ON "complaints"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "complaint_managers_userId_key" ON "complaint_managers"("userId");

-- CreateIndex
CREATE INDEX "audit_logs_entity_entityId_id_idx" ON "audit_logs"("entity", "entityId", "id");

-- CreateIndex
CREATE INDEX "audit_logs_actorId_id_idx" ON "audit_logs"("actorId", "id");

-- CreateIndex
CREATE INDEX "audit_logs_createdAt_idx" ON "audit_logs"("createdAt");

-- CreateIndex
CREATE INDEX "notifications_recipientId_readAt_idx" ON "notifications"("recipientId", "readAt");

-- CreateIndex
CREATE INDEX "notifications_recipientId_id_idx" ON "notifications"("recipientId", "id" DESC);

-- CreateIndex
CREATE INDEX "update_requests_projectId_status_idx" ON "update_requests"("projectId", "status");

-- CreateIndex
CREATE INDEX "update_requests_requesterId_idx" ON "update_requests"("requesterId");

-- CreateIndex
CREATE UNIQUE INDEX "push_subscriptions_endpoint_key" ON "push_subscriptions"("endpoint");

-- CreateIndex
CREATE INDEX "push_subscriptions_userId_idx" ON "push_subscriptions"("userId");

-- CreateIndex
CREATE INDEX "announcements_createdAt_idx" ON "announcements"("createdAt");

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_designationId_fkey" FOREIGN KEY ("designationId") REFERENCES "designations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_units" ADD CONSTRAINT "org_units_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "org_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "org_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_addedById_fkey" FOREIGN KEY ("addedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "designations" ADD CONSTRAINT "designations_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auth_tokens" ADD CONSTRAINT "auth_tokens_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auth_tokens" ADD CONSTRAINT "auth_tokens_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "org_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auth_tokens" ADD CONSTRAINT "auth_tokens_designationId_fkey" FOREIGN KEY ("designationId") REFERENCES "designations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auth_tokens" ADD CONSTRAINT "auth_tokens_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_tool_permissions" ADD CONSTRAINT "user_tool_permissions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_tool_permissions" ADD CONSTRAINT "user_tool_permissions_grantedById_fkey" FOREIGN KEY ("grantedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sheet_sources" ADD CONSTRAINT "sheet_sources_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "team_aliases" ADD CONSTRAINT "team_aliases_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "org_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "team_aliases" ADD CONSTRAINT "team_aliases_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "projects" ADD CONSTRAINT "projects_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "sheet_sources"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "projects" ADD CONSTRAINT "projects_salesPersonId_fkey" FOREIGN KEY ("salesPersonId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "projects" ADD CONSTRAINT "projects_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "projects" ADD CONSTRAINT "projects_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "org_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "projects" ADD CONSTRAINT "projects_serviceLineId_fkey" FOREIGN KEY ("serviceLineId") REFERENCES "org_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_assignees" ADD CONSTRAINT "project_assignees_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_assignees" ADD CONSTRAINT "project_assignees_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_assignees" ADD CONSTRAINT "project_assignees_assignedById_fkey" FOREIGN KEY ("assignedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sync_issues" ADD CONSTRAINT "sync_issues_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "sheet_sources"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "issue_entries" ADD CONSTRAINT "issue_entries_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "issue_entries" ADD CONSTRAINT "issue_entries_serviceLineId_fkey" FOREIGN KEY ("serviceLineId") REFERENCES "org_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "issue_entries" ADD CONSTRAINT "issue_entries_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "org_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "issue_entries" ADD CONSTRAINT "issue_entries_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "issue_entries" ADD CONSTRAINT "issue_entries_statusChangedById_fkey" FOREIGN KEY ("statusChangedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "issue_activities" ADD CONSTRAINT "issue_activities_issueId_fkey" FOREIGN KEY ("issueId") REFERENCES "issue_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "issue_activities" ADD CONSTRAINT "issue_activities_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "saved_views" ADD CONSTRAINT "saved_views_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversation_members" ADD CONSTRAINT "conversation_members_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversation_members" ADD CONSTRAINT "conversation_members_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversation_members" ADD CONSTRAINT "conversation_members_addedById_fkey" FOREIGN KEY ("addedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "conversations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_replyToId_fkey" FOREIGN KEY ("replyToId") REFERENCES "messages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "message_attachments" ADD CONSTRAINT "message_attachments_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_questions" ADD CONSTRAINT "ai_questions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_questions" ADD CONSTRAINT "ai_questions_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "update_sheet_entries" ADD CONSTRAINT "update_sheet_entries_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "update_sheet_entries" ADD CONSTRAINT "update_sheet_entries_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "org_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "update_sheet_entries" ADD CONSTRAINT "update_sheet_entries_serviceLineId_fkey" FOREIGN KEY ("serviceLineId") REFERENCES "org_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "update_sheet_entries" ADD CONSTRAINT "update_sheet_entries_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "update_sheet_entries" ADD CONSTRAINT "update_sheet_entries_tlCheckedById_fkey" FOREIGN KEY ("tlCheckedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "update_sheet_entries" ADD CONSTRAINT "update_sheet_entries_doneById_fkey" FOREIGN KEY ("doneById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "update_activities" ADD CONSTRAINT "update_activities_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "update_sheet_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "update_activities" ADD CONSTRAINT "update_activities_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "station_assignments" ADD CONSTRAINT "station_assignments_stationId_fkey" FOREIGN KEY ("stationId") REFERENCES "station_updates"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "station_assignments" ADD CONSTRAINT "station_assignments_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "station_assignment_profiles" ADD CONSTRAINT "station_assignment_profiles_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "station_assignments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "station_assignment_profiles" ADD CONSTRAINT "station_assignment_profiles_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "queues" ADD CONSTRAINT "queues_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "queues" ADD CONSTRAINT "queues_serviceLineId_fkey" FOREIGN KEY ("serviceLineId") REFERENCES "org_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "queues" ADD CONSTRAINT "queues_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "queues" ADD CONSTRAINT "queues_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "queue_links" ADD CONSTRAINT "queue_links_queueId_fkey" FOREIGN KEY ("queueId") REFERENCES "queues"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaints" ADD CONSTRAINT "complaints_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaints" ADD CONSTRAINT "complaints_resolvedById_fkey" FOREIGN KEY ("resolvedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaint_managers" ADD CONSTRAINT "complaint_managers_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "update_requests" ADD CONSTRAINT "update_requests_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "update_requests" ADD CONSTRAINT "update_requests_requesterId_fkey" FOREIGN KEY ("requesterId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "update_requests" ADD CONSTRAINT "update_requests_repliedById_fkey" FOREIGN KEY ("repliedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "announcements" ADD CONSTRAINT "announcements_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Raw SQL constraints and indexes (docs/04-architecture/data-model.md, Constraints and indexes)
-- Search
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX users_name_trgm      ON users USING gin ("fullName" gin_trgm_ops);
CREATE INDEX users_empid_trgm     ON users USING gin ("employeeId" gin_trgm_ops);
CREATE INDEX projects_order_trgm  ON projects USING gin ("orderNumber" gin_trgm_ops);
CREATE INDEX projects_client_trgm ON projects USING gin ("clientUserId" gin_trgm_ops);
CREATE INDEX issues_client_trgm   ON issue_entries USING gin ("clientName" gin_trgm_ops);

-- Org tree
CREATE UNIQUE INDEX memberships_one_head ON memberships ("unitId") WHERE position = 'HEAD';
ALTER TABLE org_units ADD CONSTRAINT org_units_root_is_department
  CHECK ((type = 'DEPARTMENT') = ("parentId" IS NULL));
ALTER TABLE org_units ADD CONSTRAINT org_units_kind_on_departments
  CHECK (("departmentKind" IS NOT NULL) = (type = 'DEPARTMENT'));

-- Clean keys
ALTER TABLE users        ADD CONSTRAINT users_email_lower   CHECK (email = lower(email));
ALTER TABLE team_aliases ADD CONSTRAINT team_alias_clean    CHECK (text = lower(btrim(text)));
ALTER TABLE projects     ADD CONSTRAINT projects_order_trim CHECK ("orderNumber" = btrim("orderNumber"));

-- One current sheet tab
CREATE UNIQUE INDEX sheet_sources_one_current ON sheet_sources ("isCurrent") WHERE "isCurrent";

-- Money is never negative
ALTER TABLE projects      ADD CONSTRAINT projects_value_nonneg CHECK ("valueCents" IS NULL OR "valueCents" >= 0);
ALTER TABLE issue_entries ADD CONSTRAINT issues_value_nonneg   CHECK ("valueCents" IS NULL OR "valueCents" >= 0);

-- Chat limits
ALTER TABLE messages            ADD CONSTRAINT messages_body_len CHECK (body IS NULL OR char_length(body) <= 4000);
ALTER TABLE message_attachments ADD CONSTRAINT attachments_size  CHECK ("sizeBytes" BETWEEN 1 AND 26214400);
