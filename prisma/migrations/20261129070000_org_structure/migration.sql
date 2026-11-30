-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "AuditAction" ADD VALUE 'PURGE';
ALTER TYPE "AuditAction" ADD VALUE 'RESET_PASSWORD';
ALTER TYPE "AuditAction" ADD VALUE 'LEAD_CHANGE';
ALTER TYPE "AuditAction" ADD VALUE 'PROFILE_ADD';
ALTER TYPE "AuditAction" ADD VALUE 'PROFILE_REMOVE';
ALTER TYPE "AuditAction" ADD VALUE 'PROFILE_MOVE';

-- AlterEnum
ALTER TYPE "Position" ADD VALUE 'MANAGER';

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "lastLoginAt" TIMESTAMPTZ(3),
ADD COLUMN     "mustChangePassword" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "purgedAt" TIMESTAMPTZ(3),
ADD COLUMN     "tempPasswordExpiresAt" TIMESTAMPTZ(3);

