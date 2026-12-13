-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "OpsStage" ADD VALUE 'QC_FAILED';
ALTER TYPE "OpsStage" ADD VALUE 'DELIVERED';
ALTER TYPE "OpsStage" ADD VALUE 'REVISION';

-- AlterEnum
ALTER TYPE "TicketType" ADD VALUE 'ESCALATION';
