-- ADR 0123: BDT's one-way Send update. Additive: a new table, two new enums and one new audit entity value.
-- CreateEnum
CREATE TYPE "BdtUpdateKind" AS ENUM ('UPDATE', 'DELIVERY');

-- CreateEnum
CREATE TYPE "BdtUpdateStatus" AS ENUM ('OPEN', 'SENT');

-- AlterEnum
ALTER TYPE "AuditEntity" ADD VALUE 'BDT_UPDATE';

-- CreateTable
CREATE TABLE "bdt_updates" (
    "id" UUID NOT NULL,
    "kind" "BdtUpdateKind" NOT NULL,
    "profileId" UUID NOT NULL,
    "clientName" TEXT NOT NULL,
    "orderRef" TEXT NOT NULL,
    "amountCents" BIGINT,
    "message" TEXT NOT NULL,
    "fileKey" TEXT,
    "fileName" TEXT,
    "fileContentType" TEXT,
    "fileSize" INTEGER,
    "createdById" UUID NOT NULL,
    "recipientId" UUID NOT NULL,
    "status" "BdtUpdateStatus" NOT NULL DEFAULT 'OPEN',
    "sentAt" TIMESTAMPTZ(3),
    "sentById" UUID,
    "proofKey" TEXT,
    "proofName" TEXT,
    "proofContentType" TEXT,
    "proofSize" INTEGER,
    "proofNote" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bdt_updates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "bdt_updates_recipientId_status_idx" ON "bdt_updates"("recipientId", "status");

-- CreateIndex
CREATE INDEX "bdt_updates_createdById_createdAt_idx" ON "bdt_updates"("createdById", "createdAt");

-- CreateIndex
CREATE INDEX "bdt_updates_profileId_status_idx" ON "bdt_updates"("profileId", "status");

-- CreateIndex
CREATE INDEX "bdt_updates_status_createdAt_idx" ON "bdt_updates"("status", "createdAt");

-- AddForeignKey
ALTER TABLE "bdt_updates" ADD CONSTRAINT "bdt_updates_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bdt_updates" ADD CONSTRAINT "bdt_updates_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bdt_updates" ADD CONSTRAINT "bdt_updates_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bdt_updates" ADD CONSTRAINT "bdt_updates_sentById_fkey" FOREIGN KEY ("sentById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

