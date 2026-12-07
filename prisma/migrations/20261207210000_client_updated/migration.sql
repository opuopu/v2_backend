-- T-310 / ADR 0063: the "Client updated" log line and its audit action. Additive.

-- AlterEnum
ALTER TYPE "WorkEventType" ADD VALUE 'CLIENT_UPDATED';

-- AlterEnum
ALTER TYPE "AuditAction" ADD VALUE 'CLIENT_UPDATED';
